import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { performance } from 'node:perf_hooks'
import { crc32 } from 'node:zlib'
import { PassThrough, Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

export const startup = {
  platform: 'android', appLevelAccessibility: false, systemInput: false,
  keyboard: [], browser: false, coordinateSpace: 'screenshot-pixels',
  methods: ['getCapabilities', 'getApp', 'listWindows', 'getState', 'screenshot', 'invoke', 'setValue'],
}
export const managedStartup = {
  ...startup, keyboard: ['app','window'],
  methods: [...startup.methods, 'launchApp', 'pressKey', 'typeText', 'paste', 'click', 'scroll', 'drag'],
}
const packageSelector = /^(?:(real|virtual-1):)?([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+)$/
const snapshotHelp = '界面快照不可用。请使用截图点击或其他方式。请先核实目标屏截图能力，不要重复执行操作。 / UI snapshot unavailable. Check screenshot support, then use screenshot-based clicks or another method. Do not replay actions.'
// RC1 CuaCoordinates.parameters already checks the screenshot and converts both
// pixel and thousandth coordinates into fractional logical window positions.
function position(value, logical) {
  requireFact(Number.isFinite(value) && value >= 0 && value < logical, 'ANDROID_INVALID_POINT')
  return Math.floor(value)
}
class Refusal extends Error {}
class CaptureUnavailable extends Refusal {
  constructor(screenId, reader) {
    super('SCREENSHOT_UNAVAILABLE')
    this.guidance = captureHelp(screenId, reader)
  }
}
function requireFact(value, code = 'UNSUPPORTED') {
  if (!value) throw new Refusal(code)
}
// Only static, recognized receipt codes may cross the model boundary. Never
// infer an empty screen from no-active-window, an absent capability or timeout.
function snapshotRefusal(code) {
  if (code === 'display-window-list-empty') return 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY'
  if (['no-active-window', 'no-window-on-display', 'window-root-unavailable'].includes(code)) return 'ANDROID_TREE_UNAVAILABLE'
  if (['shizuku-tree-unavailable', 'windows-api-failed', 'a11y-offline'].includes(code)) return 'ANDROID_READER_UNAVAILABLE'
  if (code === 'shizuku-tree-deadline') return 'ANDROID_TREE_TIMEOUT'
  if (code === 'shizuku-tree-unconfirmed') return 'ANDROID_TREE_UNCONFIRMED'
  if (['screen-not-ready', 'stale-target', 'shizuku-tree-stale', 'shizuku-tree-target-unregistered'].includes(code)) return 'STALE_TARGET'
  if (['session-permission-denied', 'session-permission-revoked'].includes(code)) return 'ANDROID_SESSION_PERMISSION_DENIED'
  return 'ANDROID_REFUSED'
}
function captureRefusal(code, reader) {
  if (['session-permission-denied', 'session-permission-revoked'].includes(code)) return 'ANDROID_SESSION_PERMISSION_DENIED'
  if (['invalid-display', 'shizuku-frame-target-unregistered', 'stale-target'].includes(code)) return 'STALE_TARGET'
  if (reader === 'shizuku' && code === 'shizuku-frame-unavailable') return 'ANDROID_VIRTUAL_FRAME_UNAVAILABLE'
  if (reader === 'a11y') {
    if (code === 'secure-window') return 'ANDROID_SECURE_WINDOW'
    if (code === 'capture-throttled') return 'ANDROID_CAPTURE_THROTTLED'
    if (['capture-unavailable', 'screenshot-unavailable'].includes(code)) return 'ANDROID_CAPTURE_ACCESS_UNAVAILABLE'
  }
  return 'ANDROID_REFUSED'
}
const virtualMenu = '手机控制 → 虚拟屏设置 → 窗口与应用 / Phone control → Virtual screen settings → Windows and apps'
const restoreGuidance = '用 getApp("virtual-1:包名") 授权并启动应用。也可在原生菜单恢复起始页。 / Select the package on virtual-1 to launch once, or restore the starter in ' + virtualMenu
const captureGuidance = '所选通道尚未核实该屏截图能力，不能据此判定缺少录屏授权。本次未截图。 / The selected reader has not verified capture on this display. This does not prove missing recording consent. No capture was attempted.'
function captureHelp(screenId, reader) {
  if (screenId !== 'virtual-1') return captureGuidance
  const step = reader === 'shizuku'
    ? '检查 Shizuku shell 的截图工具和唯一显示标识。 / Check shell screencap support and a unique SurfaceFlinger token.'
    : '检查无障碍服务的截图能力。 / Check Accessibility screenshot support.'
  return captureGuidance + ' ' + step + ' ' + virtualMenu + ' → 检查读树与截图 / Check tree and screenshots'
}
const token = value => typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn
const positive = value => Number.isSafeInteger(value) && value > 0

function isolatedTarget(facts, screenId) {
  requireFact(facts.ok !== true || (facts.protocolVersion === 1 && facts.code === 'capabilities'),
    'ANDROID_BACKEND_MISMATCH')
  const rows = facts.screens?.filter(row => row?.screenId === screenId)
  requireFact(facts.ok === true && facts.scope === 'virtual-only' && rows?.length === 1 &&
    token(facts.epoch) && token(facts.revision) && Array.isArray(facts.operations) &&
    facts.operations.includes('snapshot'), 'ANDROID_SCOPE_UNAVAILABLE')
  const { displayId, width, height, generation, rotation } = rows[0]
  requireFact(positive(displayId) && positive(width) && positive(height) && token(generation) &&
    Number.isInteger(rotation) && rotation >= 0 && rotation <= 3, 'ANDROID_TARGET_UNAVAILABLE')
  const a11y = facts.channels?.a11y
  // A global operation can originate from another display. Require the exact
  // channel's measured operation on this allocation, in addition to the union.
  const measured = (ch, op) => ch?.displaySupport?.state === 'known' &&
    ch.displaySupport.values?.[displayId] === true &&
    ch.supportedOps?.state === 'known' && Array.isArray(ch.supportedOps.ops) && ch.supportedOps.ops.includes(op) &&
    Array.isArray(ch.displayOperations?.[displayId]) && ch.displayOperations[displayId].includes(op) &&
    facts.operations.includes(op)
  const accessibility = a11y?.enabled === 'yes' && a11y.online === 'yes' && measured(a11y, 'snapshot')
  const shell = facts.channels?.shizuku
  // Only a known-offline A11y may yield to this read-only Shizuku path.
  // Its click/setText flags also cover coordinate or focused-editor input;
  // neither proves a CUA node action. A uid 0 service is never a substitute.
  const shellTree = (a11y?.enabled === 'no' || a11y?.online === 'no') &&
    ['installed', 'running', 'granted', 'bound', 'functionalReady'].every(key => shell?.[key] === 'yes') &&
    shell?.serverUid?.kind === 'shell2000' && measured(shell, 'snapshot')
  requireFact(accessibility || shellTree, 'ACCESSIBILITY_UNAVAILABLE')
  return { epoch: facts.epoch, revision: facts.revision, generation, displayId, width, height, rotation,
    reader: accessibility ? 'a11y' : 'shizuku', invoke: accessibility && measured(a11y, 'click'),
    setValue: accessibility && measured(a11y, 'setText'), recording: accessibility && measured(a11y, 'screenshot') }
}

function managedScreens(scope) {
  switch (scope) {
    case 'real-only': return ['real']
    case 'virtual-only': return ['virtual-1']
    case 'all': return ['virtual-1', 'real']
    default: return []
  }
}

function targetScreen(facts, screenId) {
  if (facts.ok !== true) {
    requireFact(!['session-permission-denied', 'session-permission-revoked'].includes(facts.code),
      'ANDROID_SESSION_PERMISSION_DENIED')
    throw new Refusal('ANDROID_BRIDGE_UNAVAILABLE')
  }
  requireFact(facts.protocolVersion === 1 && facts.code === 'capabilities', 'ANDROID_BACKEND_MISMATCH')
  requireFact(managedScreens(facts.scope).includes(screenId), 'ANDROID_SCOPE_UNAVAILABLE')
  requireFact(token(facts.epoch) && token(facts.revision) && Array.isArray(facts.screens) &&
    Array.isArray(facts.operations), 'ANDROID_BACKEND_MISMATCH')
  const rows = facts.screens.filter(row => row?.screenId === screenId)
  requireFact(rows.length !== 0, screenId === 'real' ? 'ANDROID_REAL_SCREEN_MISSING' : 'ANDROID_VIRTUAL_SCREEN_MISSING')
  requireFact(rows.length === 1, 'ANDROID_TARGET_UNAVAILABLE')
  const { displayId, width, height, generation, rotation } = rows[0]
  requireFact((screenId === 'real' ? displayId === 0 : positive(displayId)) &&
    !facts.screens.some(row => row !== rows[0] && row?.displayId === displayId) &&
    positive(width) && positive(height) && token(generation) &&
    Number.isInteger(rotation) && rotation >= 0 && rotation <= 3, 'ANDROID_TARGET_UNAVAILABLE')
  return rows[0]
}

function target(facts, screenId, onAllocation) {
  const { displayId, width, height, generation, rotation } = targetScreen(facts, screenId)
  // An observed exact, valid allocation resolves a lost *preparation* receipt,
  // independently of whether any connector has a readable window on it.
  if (screenId === 'virtual-1') onAllocation?.(facts, displayId)
  const a11y = facts.channels?.a11y
  const shell = facts.channels?.shizuku
  const shellReady = ['installed', 'running', 'granted', 'bound', 'functionalReady'].every(key => shell?.[key] === 'yes') &&
    shell?.serverUid?.kind === 'shell2000'
  if (screenId === 'virtual-1' && !facts.operations.includes('snapshot') &&
      !(a11y?.enabled === 'yes' && a11y.online === 'yes') && !shellReady) throw new Refusal('ANDROID_READER_UNAVAILABLE')
  // The exact display's measured operations, not global connection flags or
  // operation unions from another display, decide its actual native adapter.
  const measured = (ch, op) => ch?.displaySupport?.state === 'known' &&
    ch.displaySupport.values?.[displayId] === true &&
    ch.supportedOps?.state === 'known' && Array.isArray(ch.supportedOps.ops) && ch.supportedOps.ops.includes(op) &&
    Array.isArray(ch.displayOperations?.[displayId]) && ch.displayOperations[displayId].includes(op) &&
    facts.operations.includes(op)
  const a11yYes = op => a11y?.enabled === 'yes' && a11y.online === 'yes' && measured(a11y, op)
  // Match the existing Rust A11yPreferred decision: an explicitly unsupported
  // reader on this display may yield to measured Shizuku, but unknown facts
  // must never silently fall back to another backend or display.
  const a11yNoFor = op => a11y?.enabled === 'no' || a11y?.online === 'no' ||
    (a11y?.displaySupport?.state === 'known' && a11y.displaySupport.values?.[displayId] === false) ||
    (a11y?.displaySupport?.state === 'known' && Array.isArray(a11y.displayOperations?.[displayId]) &&
      !a11y.displayOperations[displayId].includes(op)) ||
    (a11y?.supportedOps?.state === 'known' && Array.isArray(a11y.supportedOps.ops) &&
      !a11y.supportedOps.ops.includes(op))
  const a11yPreferred = op => a11yYes(op) ? 'a11y' : a11yNoFor(op) && shellReady && measured(shell, op) ? 'shizuku' : null
  const shellOnly = op => shellReady && measured(shell, op) ? 'shizuku' : null
  const accessibility = a11yYes('snapshot')
  const shellTree = a11yNoFor('snapshot') && shellReady && measured(shell, 'snapshot')
  const capture = a11yPreferred('screenshot')
  const launch = screenId === 'real' ? (a11yYes('launchApp') ? 'a11y' : shellOnly('launchApp')) : shellOnly('vdLaunchApp')
  const swipe = a11yPreferred('swipe')
  // Rust routes coordinate click/longClick/scroll via A11yPreferred too; do not
  // bind them to Shizuku while A11y still claims or has unknown state for them.
  const motion = swipe === 'a11y' ? 'a11y'
    : swipe === 'shizuku' && ['click', 'longClick', 'scroll'].every(a11yNoFor) ? 'shizuku' : null
  const keys = screenId === 'real' ? a11yPreferred('global') : shellOnly('keyEvent')
  const treeRead = accessibility || shellTree
  requireFact(treeRead || capture || launch, 'ANDROID_TREE_UNAVAILABLE')
  // Managed shell facts publish exact-allocation node (bit4) and capture
  // (bit8) probes, never infer node support from coordinates/focused text.
  // A native execute binds this chosen reader as well as both revisions.
  const shellNode = shellTree && measured(shell, 'nodeText')
  return { epoch: facts.epoch, revision: facts.revision, scope: facts.scope, generation, displayId, width, height, rotation,
    reader: accessibility ? 'a11y' : shellTree ? 'shizuku' : capture || launch,
    treeRead, capture, launch, motion, keys,
    invoke: accessibility ? measured(a11y, 'click') : shellNode && measured(shell, 'click'),
    setValue: accessibility ? measured(a11y, 'setText') : shellNode && measured(shell, 'setText'),
    // The optional shell transaction is separate from node editing and never
    // guaranteed by the display-wide operation union. Focus is checked live.
    focusedText: accessibility ? measured(a11y, 'setText') : shellNode && a11yNoFor('setText') &&
      measured(shell, 'setText') && facts.cuaShellInsertion?.[screenId] === displayId,
    recording: !!capture }
}

// One managed allocation request per live session at a time; a lost receipt
// cannot be replayed even after a CUA transport/handle is replaced. A later
// real observation of the target is evidence instead of a second creation.
const preparing = new WeakMap(), uncertain = new WeakSet(), uncertainStarter = new WeakMap()
const starterToken = (value, displayId) => {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,9}:[1-9][0-9]{0,18}$/.test(value)) return undefined
  const [id, allocation] = value.split(':')
  return Number(id) === displayId && Number(id) <= 2147483647 &&
    BigInt(allocation) <= 9223372036854775807n ? value : undefined
}
async function prepareOnce(bridge, session, signal, permit, starter) {
  requireFact(!uncertain.has(session) &&
    (starter === undefined || uncertainStarter.get(session) !== starter), 'ANDROID_VIRTUAL_PREPARATION_UNKNOWN')
  requireFact(typeof bridge.nativeControlPrepareVirtual === 'function', 'ANDROID_VIRTUAL_SCREEN_MISSING')
  let pending = preparing.get(session)
  if (!pending) {
    const request = Promise.resolve().then(() => bridge.nativeControlPrepareVirtual(session, signal, permit, starter))
      .catch(() => ({ok:false,executed:'unknown'})).then(receipt => {
        if (receipt.executed === 'unknown') {
          if (starter === undefined) uncertain.add(session)
          else uncertainStarter.set(session, starter)
        }
        return receipt
      }).finally(() => preparing.delete(session))
    pending = {request,starter}
    preparing.set(session, pending)
  }
  requireFact(starter === pending.starter, 'ANDROID_VIRTUAL_PREPARATION_REFUSED')
  const result = await pending.request
  if (result.executed === 'unknown') throw new Refusal('ANDROID_VIRTUAL_PREPARATION_UNKNOWN')
  if (result.ok !== true) {
    // Another request may have claimed this exact starter since discovery.
    // Reread metadata only. Never submit the claim again or assume it succeeded.
    if (starter && result.executed === 'no' && result.code === 'cua-starter-not-pending') return
    if (['cua-starter-presentation-flag-missing','cua-starter-invalid-display'].includes(result.code))
      throw new Refusal('ANDROID_VIRTUAL_PRESENTATION_UNAVAILABLE')
    if (result.code === 'cua-starter-not-shown') throw new Refusal('ANDROID_VIRTUAL_STARTER_NOT_SHOWN')
  }
  requireFact(result.ok === true && result.screenId === 'virtual-1' &&
    (result.executed === 'yes' || result.executed === 'no'), 'ANDROID_VIRTUAL_PREPARATION_REFUSED')
}

// Android produces RGB8, non-interlaced, with the PNG encoder in the
// trusted vision core. Validate the receipt and bounded container before
// handing the *same* capture to the official decoder/attachment store.
function screenshot(result, current, screenId, windowId, bounds) {
  const check = ok => requireFact(ok, 'ANDROID_IMAGE_INVALID')
  check(result.code === 'screenshot-captured' && !result.replayed && typeof result.callId === 'string' &&
    result.image && typeof result.image === 'object')
  const { data, ...meta } = result.image
  check(isDeepStrictEqual(meta, result.data?.image) &&
    meta.epoch === current.epoch && meta.generation === current.generation && meta.screenId === screenId &&
    meta.width === current.width && meta.height === current.height &&
    isDeepStrictEqual(meta.region, { x1: 0, y1: 0, x2: current.width, y2: current.height }) &&
    meta.mediaType === 'image/png' && positive(meta.bytes) && meta.bytes <= 1024 * 1024 &&
    typeof data === 'string' && data.length === 4 * Math.ceil(meta.bytes / 3))
  const bytes = Buffer.from(data, 'base64')
  const digest = createHash('sha256').update(bytes).digest('hex')
  check(bytes.length === meta.bytes && meta.sha256 === digest &&
    createHash('sha256').update([result.callId, current.epoch, current.generation, digest].join(':')).digest('hex') === meta.imageId)
  const { pixelWidth, pixelHeight } = meta
  const long = Math.max(current.width, current.height)
  const scaled = side => long <= 1600 ? side : Math.max(1, Math.floor((side * 1600 + Math.floor(long / 2)) / long))
  check(pixelWidth === scaled(current.width) &&
    pixelHeight === scaled(current.height) &&
    bytes.length >= 57 && bytes.readBigUInt64BE() === 0x89504e470d0a1a0an &&
    bytes.readUInt32BE(8) === 13 && bytes.toString('latin1', 12, 16) === 'IHDR' &&
    bytes.readUInt32BE(16) === pixelWidth && bytes.readUInt32BE(20) === pixelHeight &&
    bytes.readUInt8(24) === 8 && bytes.readUInt32BE(25) === 0x02000000)
  let idat = false, ended = false
  for (let pos = 8; pos < bytes.length;) {
    check(pos + 12 <= bytes.length && !ended)
    const size = bytes.readUInt32BE(pos)
    const end = pos + 8 + size
    check(end + 4 <= bytes.length && crc32(bytes.subarray(pos + 4, end)) === bytes.readUInt32BE(end))
    const tag = bytes.toString('latin1', pos + 4, pos + 8)
    if (tag === 'IDAT') idat ||= size > 0
    else if (tag === 'IEND') { check(size === 0); ended = true }
    else check(pos === 8 && tag === 'IHDR')
    pos = end + 4
  }
  check(ended && idat)
  return { mimeType: meta.mediaType, data, pixelWidth, pixelHeight, windowId, bounds, coordinateSpace: 'window-pixels' }
}

function sessionDispatcher(defaultScreen, bridge, owner) {
  let handle, lease, snapshot, nodes, selected, pkg, ready = false, policyIdentity
  const invalidate = () => { ready = false; handle = lease = snapshot = nodes = selected = pkg = policyIdentity = undefined }
  const readTarget = async (call, signal, request) => {
    const { session, permission } = call
    try {
      let pendingStarter, resuming
      const read = async (readSignal = signal) => {
        pendingStarter = undefined
        const facts = await bridge.nativeControlCapabilities(session, readSignal, permission?.permit)
        if (!permission) return isolatedTarget(facts, defaultScreen)
        if (facts.ok === true) {
          if (request.scope !== undefined) requireFact(request.scope === facts.scope, 'ANDROID_SCOPE_UNAVAILABLE')
          request.scope = facts.scope
          const screens = managedScreens(facts.scope)
          requireFact(screens.length, 'ANDROID_SCOPE_UNAVAILABLE')
          // Only discovery may infer the single permitted screen. All other
          // calls retain their exact selector, including after a scope change.
          if (request.method === 'getCapabilities' && !selected && !resuming)
            request.screenId = screens[0]
          if (request.method === 'getApp') {
            if (request.pkg && !request.screenId && screens.length === 1) request.screenId = screens[0]
            requireFact(screens.includes(request.screenId), 'APP_ACCESS_DENIED')
          }
        }
        return target(facts, request.screenId, (verified, displayId) => {
          const generation = verified.screens.find(row => row?.screenId === request.screenId).generation
          const allocation = JSON.stringify([verified.epoch, generation, displayId])
          // The post-capture sample may describe a replacement with no reader.
          // Reject the new allocation before inspecting its channel properties.
          const expected = request.captured
          requireFact(!expected || expected.epoch === verified.epoch && expected.generation === generation &&
            expected.displayId === displayId, 'STALE_TARGET')
          requireFact(!resuming || resuming === allocation, 'STALE_TARGET')
          uncertain.delete(session)
          pendingStarter = starterToken(verified.cuaStarterPending, displayId)
          if (pendingStarter) resuming = allocation
          // Temporary absence may mean an in-flight show. Only a different
          // exact token can supersede a previously uncertain starter receipt.
          if (pendingStarter && pendingStarter !== uncertainStarter.get(session)) uncertainStarter.delete(session)
        })
      }
      let next
      try { next = await read() }
      catch (error) {
        const missing = error.message === 'ANDROID_VIRTUAL_SCREEN_MISSING'
        const pending = ['ANDROID_TREE_UNAVAILABLE','ANDROID_READER_UNAVAILABLE'].includes(error.message) && pendingStarter
        // In "all", discovery alone must not allocate a virtual screen for
        // somebody intending to use the physical one. Selection is explicit.
        const allowPrepare = permission && request.screenId === 'virtual-1' &&
          (request.method === 'getApp' || request.method === 'getCapabilities' && request.scope === 'virtual-only')
        if (!allowPrepare || (!missing && !pending)) throw error
        signal.throwIfAborted()
        // The optional pending token only resumes this allocation whose
        // native starter was definitely never shown. It cannot create a
        // replacement display or reopen a user-closed window.
        await prepareOnce(bridge, session, signal, permission.permit, pending || undefined)
        // Only fresh preparation gets a settling window. Android runs a
        // short per-allocation metadata refresh after the starter attaches;
        // these reads observe its measured facts (not another preparation).
        // No ordinary tool step or existing empty screen waits for discovery.
        const settling = AbortSignal.any([signal, AbortSignal.timeout(4000)])
        let lastTransient
        for (;;) {
          signal.throwIfAborted()
          if (settling.aborted) throw lastTransient ?? new Refusal('ANDROID_BRIDGE_UNAVAILABLE')
          try {
            next = await read(settling)
            settling.throwIfAborted()
            break
          } catch (nextError) {
            signal.throwIfAborted()
            if (settling.aborted) throw lastTransient ?? new Refusal('ANDROID_BRIDGE_UNAVAILABLE')
            if (!['ANDROID_TREE_UNAVAILABLE','ANDROID_READER_UNAVAILABLE','ANDROID_VIRTUAL_SCREEN_MISSING'].includes(nextError.message)) throw nextError
            lastTransient = nextError
            await sleep(150, undefined, { signal: settling }).catch(error => {
              signal.throwIfAborted()
              throw settling.aborted ? lastTransient : error
            })
          }
        }
      }
      if (ready && (ready !== next.reader || policyIdentity !== permission?.identity ||
          selected && selected !== request.screenId || permission && lease && lease !== JSON.stringify([request.screenId, next, permission.identity]))) invalidate()
      return next
    }
    catch (error) { if (!signal.aborted) invalidate(); throw error }
  }
  return async ({ method, params }, call, signal) => {
    const { session, trace, permission } = call
    requireFact((permission ? managedStartup : startup).methods.includes(method))
    // A stale handle is never a request to inspect the default virtual screen.
    if (permission && method !== 'getApp' && method !== 'getCapabilities') {
      requireFact(ready && selected, 'HANDSHAKE_REQUIRED')
      requireFact(params.appHandle === handle, 'STALE_TARGET')
    }
    const request = { method, screenId: permission && method === 'getApp' ? params.selector : selected ?? defaultScreen }
    if (permission && method === 'getApp' && !['real','virtual-1'].includes(request.screenId)) {
      const match = typeof params.selector === 'string' && params.selector.length <= 270 && packageSelector.exec(params.selector)
      requireFact(match && match[2].length <= 255, 'APP_ACCESS_DENIED')
      request.screenId = match[1]
      request.pkg = match[2]
    }
    const capabilityStart = performance.now()
    let current
    try { current = await readTarget(call, signal, request) }
    catch (error) {
      // An existing allocation with no verified readable window is not a
      // failed DSH/Android permission grant. Do not reopen an app the owner
      // closed, claim a tree or automatically prepare another display.
      if (permission && method === 'getCapabilities' && !signal.aborted &&
          error instanceof Refusal && (['ANDROID_TREE_UNAVAILABLE','ANDROID_READER_UNAVAILABLE','ANDROID_REAL_SCREEN_MISSING'].includes(error.message) ||
            request.scope === 'all' && error.message === 'ANDROID_VIRTUAL_SCREEN_MISSING')) {
        const { screenId, scope } = request
        return {permissions:{accessibility:false, screenRecording:false},sessionLocked:null,
          android:{screenId,scope,screens:managedScreens(scope),reader:null,treeRead:false,nodeClick:false,nodeText:false,typeText:false,paste:false,screenRecording:false,
            sessionMode:permission.mode,actionApprovalRequired:permission.mode==='read-only',
            reason:error.message,
            guidance:screenId === 'real'
              ? 'No readable window was verified on the real screen. Check the selected Android screen and connector.'
              : error.message === 'ANDROID_VIRTUAL_SCREEN_MISSING'
                ? 'Select getApp("virtual-1") to prepare the virtual display, or getApp("real") only if the real screen is intended.'
                : error.message === 'ANDROID_READER_UNAVAILABLE'
                  ? '未核实此屏的读取通道。检查无障碍绑定或已授权的 Shizuku shell，刷新状态。 / No verified reader. Check Accessibility binding or the authorized Shizuku shell, then refresh. This does not establish an empty screen.'
                  : '无法确认 virtual-1 是否为空。 / No readable window was verified on virtual-1. ' + restoreGuidance}}
      }
      throw error
    }
    finally { if (method === 'invoke') trace?.('first-capabilities', capabilityStart) }
    signal.throwIfAborted()
    const { screenId, scope } = request
    if (method === 'getCapabilities') {
      ready = current.reader
      policyIdentity = permission?.identity
      return { permissions: { accessibility: current.reader === 'a11y', screenRecording: current.recording }, sessionLocked: null,
        ...(permission ? {android:{screenId, scope, screens:managedScreens(scope), reader:current.reader, treeRead:current.treeRead, nodeClick:current.invoke,
          ...(current.treeRead ? {} : {snapshotGuidance:snapshotHelp}), coordinateInput:!!current.motion,
          launchApp:!!current.launch, navigationKeys:current.keys ? screenId === 'real' ? ['home','back','recents'] : ['back'] : [],
          typeText:current.focusedText, paste:current.focusedText, ...(current.focusedText ? {pasteFormat:'text', clipboardAccess:'none'} : {}),
          nodeText:current.setValue, screenRecording:current.recording, ...(current.recording ? {} : {screenshotGuidance:captureHelp(screenId, current.reader)}), sessionMode:permission.mode,
          actionApprovalRequired:permission.mode === 'read-only'}} : {}) }
    }
    // Managed direct select is its own verified handshake; official CUA still
    // authorizes the application after the backend returns the selection.
    if (permission && method === 'getApp') {
      ready = current.reader; policyIdentity = permission.identity
    }
    requireFact(ready, 'HANDSHAKE_REQUIRED')
    const identity = JSON.stringify([screenId, current, permission?.identity])
    const name = screenId === 'real' ? 'Android 真实屏幕（所有可见应用） / real screen (all visible apps)'
      : 'Android virtual display ' + screenId + ' (all visible apps)'
    if (method === 'getApp') {
      requireFact(request.pkg || params.selector === screenId, 'APP_ACCESS_DENIED')
      pkg = request.pkg
      selected = screenId
      lease = identity
      handle = randomUUID()
      snapshot = nodes = undefined
      const title = pkg ? '启动 / Launch ' + pkg + ' · ' + name : name
      return { appHandle: handle, name: title, running: !pkg, authorization: {
        id: createHash('sha256').update((screenId === 'real' ? 'android-real:' : 'android-virtual:') +
          JSON.stringify([screenId, current, pkg])).digest('hex'), name: title, persistable: false,
      } }
    }
    requireFact(lease === identity && params.appHandle === handle, 'STALE_TARGET')
    const windows = [{ windowId: handle, appName: name, title: screenId, onCurrentSpace: null,
      isOnScreen: true, bounds: { x: 0, y: 0, width: current.width, height: current.height } }]
    if (method === 'listWindows') return windows
    requireFact(params.windowId === handle ||
      params.windowId === undefined && ['pressKey','launchApp','typeText','paste'].includes(method), 'STALE_TARGET')
    const execute = async (op, args) => {
      signal.throwIfAborted()
      requireFact(owner().session === session, 'SESSION_CHANGED')
      if (permission) requireFact(await permission.authorize(op, signal, screenId), 'ANDROID_ACTION_APPROVAL_DENIED')
      signal.throwIfAborted()
      const expected = { ...current, ...(permission ? {
        permit: permission.permit,
        // Re-use this IPC sample. A vanished reader or ambiguous display
        // breaks the selection even if the same tuple reappears later.
        matchesReader(facts) {
          try { return isDeepStrictEqual(target(facts, screenId), current) }
          catch { return false }
        },
      } : {}), invalidateOnPreflightLoss: invalidate, ...(op === 'click' && trace ? { trace } : {}) }
      if (permission) {
        if (op === 'vdLaunchApp' || op === 'launchApp') expected.reader = current.launch
        else if (op === 'global' || op === 'keyEvent') expected.reader = current.keys
        else if (op === 'screenshot') expected.reader = current.capture
        else if (!args.ref && ['click','longClick','scroll','swipe'].includes(op)) expected.reader = current.motion
        requireFact(expected.reader, 'ANDROID_UNSUPPORTED_INPUT')
      }
      const result = await bridge.nativeControlExecute(op, screenId, args, session, signal, expected)
      if (op === 'setText' && !args.ref) {
        if (result.replayed || result.executed === 'unknown' || result.code === 'operation-unknown' ||
            result.executed === 'yes' && result.code !== 'focused-set-text-confirmed')
          throw new Refusal('OUTCOME_UNKNOWN')
        if (result.executed === 'no') {
          if (['focused-editor-unavailable','focused-editor-changed','focused-selection-unavailable'].includes(result.code))
            throw new Refusal('ANDROID_FOCUS_UNAVAILABLE')
          if (['stale-target','screen-not-ready','cua-unavailable','cua-target-mismatch','cua-reader-mismatch'].includes(result.code))
            throw new Refusal('STALE_TARGET')
          if (['session-permission-denied','session-permission-revoked','authorize-denied'].includes(result.code))
            throw new Refusal('ANDROID_SESSION_PERMISSION_DENIED')
          if (result.code === 'invalid-text') throw new Refusal('ANDROID_INVALID_TEXT')
        }
      }
      if (op === 'screenshot' && result.executed === 'yes' && !result.replayed && result.code === 'png-budget-exceeded') throw new Refusal('ANDROID_IMAGE_TOO_LARGE')
      if (permission && screenId === 'real' && op === 'snapshot' && result.screenId === 'real' &&
          result.ok === false && result.executed === 'no' && !result.replayed) {
        const code = snapshotRefusal(result.code)
        if (code === 'STALE_TARGET' || code === 'ANDROID_SESSION_PERMISSION_DENIED') invalidate()
        throw new Refusal(code === 'ANDROID_REFUSED' || code === 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY' ? 'ANDROID_TREE_UNAVAILABLE' : code)
      }
      if (permission && screenId === 'virtual-1' && (op === 'snapshot' || op === 'screenshot') &&
          result.screenId === screenId && result.ok === false && result.executed === 'no' && !result.replayed) {
        const code = op === 'snapshot' ? snapshotRefusal(result.code) : captureRefusal(result.code, current.capture)
        if (code === 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY' ||
            op === 'screenshot' && !['ANDROID_REFUSED', 'STALE_TARGET', 'ANDROID_SESSION_PERMISSION_DENIED'].includes(code)) {
          // A refusal carries only the alias. Check the allocation once, without
          // preparing a screen or requiring a reader after its last window closed.
          signal.throwIfAborted()
          try {
            const facts = await bridge.nativeControlCapabilities(session, signal, permission.permit)
            signal.throwIfAborted()
            const row = targetScreen(facts, screenId)
            requireFact(owner().session === session && handle === params.appHandle && lease === identity &&
              facts.scope === scope && facts.epoch === current.epoch && row.generation === current.generation &&
              row.displayId === current.displayId, 'STALE_TARGET')
          } catch (error) {
            if (!signal.aborted && handle === params.appHandle) invalidate()
            if (signal.aborted || error instanceof Refusal && ['ANDROID_SESSION_PERMISSION_DENIED',
              'ANDROID_BRIDGE_UNAVAILABLE', 'ANDROID_SCOPE_UNAVAILABLE'].includes(error.message)) throw error
            throw new Refusal('STALE_TARGET')
          }
        }
        // A closed window cannot regain its old handle if the user supplies a new
        // one between two samples of the same display allocation.
        if (['ANDROID_VIRTUAL_WINDOW_LIST_EMPTY', 'STALE_TARGET', 'ANDROID_SESSION_PERMISSION_DENIED'].includes(code) &&
            handle === params.appHandle && lease === identity) invalidate()
        throw new Refusal(code)
      }
      requireFact(result.ok === true && result.executed === 'yes' && result.screenId === screenId,
        result.executed === 'no' ? 'ANDROID_REFUSED' : 'OUTCOME_UNKNOWN')
      return result
    }
    if (method === 'screenshot') {
      if (!current.recording) throw new CaptureUnavailable(screenId, current.reader)
      const result = await execute('screenshot', { format: 'png' })
      signal.throwIfAborted()
      const after = await readTarget(call, signal, { ...request, captured: current })
      signal.throwIfAborted()
      requireFact(owner().session === session && lease === JSON.stringify([screenId, after, permission?.identity]), 'STALE_TARGET')
      const frame = screenshot(result, current, screenId, handle, windows[0].bounds)
      return frame
    }
    if (permission && (method === 'typeText' || method === 'paste')) {
      requireFact(current.focusedText, 'ANDROID_FOCUS_UNAVAILABLE')
      requireFact(typeof params.text === 'string' && params.text.length > 0 && params.text.isWellFormed() &&
        Buffer.byteLength(params.text) <= 8192 && (params.format === undefined || method === 'paste' && params.format === 'text'),
        'ANDROID_INVALID_TEXT')
      // One native edit for either method. Never read/write a system clipboard,
      // reuse an old tree or send editor contents across the bridge.
      snapshot = nodes = undefined
      await execute('setText', {text:params.text, clear:false})
      return {dispatched:true}
    }
    if (permission && ['launchApp', 'pressKey', 'click', 'drag', 'scroll'].includes(method)) {
      requireFact(!params.modifiers?.length && (!params.mouseButton || params.mouseButton === 'left') &&
        (params.clickCount ?? 1) === 1, 'ANDROID_UNSUPPORTED_INPUT')
      const point = (x, y) => [position(x, current.width), position(y, current.height)]
      let op, args
      if (method === 'launchApp') {
        requireFact(pkg, 'ANDROID_PACKAGE_REQUIRED')
        op = screenId === 'real' ? 'launchApp' : 'vdLaunchApp'
        args = {pkg}
      } else if (method === 'pressKey') {
        const key = String(params.key).toLowerCase()
        const action = ['recent','app_switch','appswitch'].includes(key) ? 'recents' : key
        requireFact(action === 'back' || screenId === 'real' && ['home','recents'].includes(action), 'ANDROID_UNSUPPORTED_INPUT')
        op = screenId === 'real' ? 'global' : 'keyEvent'
        args = op === 'global' ? {action} : {key:action}
      } else if (method === 'click') {
        requireFact(params.holdMs == null || Number.isFinite(params.holdMs) && params.holdMs >= 0 && params.holdMs <= 2000, 'ANDROID_UNSUPPORTED_INPUT')
        op = params.holdMs > 0 ? 'longClick' : 'click'
        if (params.elementId !== undefined) {
          requireFact(snapshot && params.snapshotId === snapshot && nodes?.get(params.elementId)?.invoke, 'STALE_SNAPSHOT')
          args = {ref:params.elementId}
        } else {
          const [x,y] = point(params.x,params.y)
          args = {x,y}
        }
      } else if (method === 'drag') {
        const [x1,y1] = point(params.fromX,params.fromY)
        const [x2,y2] = point(params.toX,params.toY)
        requireFact(x1 !== x2 || y1 !== y2, 'ANDROID_INVALID_POINT')
        op = 'swipe'
        args = {x1,y1,x2,y2,durationMs:300}
      } else {
        const [x,y] = point(params.x,params.y)
        const {deltaLinesX:dx,deltaLinesY:dy} = params
        requireFact(Number.isFinite(dx) && Number.isFinite(dy) && (!!dx !== !!dy), 'ANDROID_UNSUPPORTED_INPUT')
        op = 'scroll'
        args = {x,y,direction:dy ? (dy>0?'up':'down') : (dx>0?'left':'right'),
          fraction:Math.min(1,Math.max(0.1,Math.abs(dx || dy)/10))}
      }
      snapshot = nodes = undefined
      await execute(op, args)
      // RC1 getApp calls launchApp once after access.select for a stopped app.
      // That reply must satisfy AppResult and preserve the authorized handle.
      if (method === 'launchApp') return {appHandle:handle,name:pkg + ' · ' + name,bundleId:pkg,running:true,dispatched:true}
      return {dispatched:true}
    }
    if (method === 'getState') {
      snapshot = nodes = undefined
      requireFact(!params.includeMenus && !params.showDiff && !params.details &&
        params.maxElements === 2000 && params.maxDepth === 25)
      requireFact(!permission || current.treeRead, 'ANDROID_TREE_UNAVAILABLE')
      const { tree } = await execute('snapshot', {})
      requireFact(tree?.screenId === screenId && tree.epoch === current.epoch &&
        tree.generation === current.generation && tree.displayId === current.displayId &&
        tree.logicalWidth === current.width && tree.logicalHeight === current.height &&
        token(tree.snapshotId) && tree.complete === true && Array.isArray(tree.nodes) &&
        tree.nodes.length === tree.nodeCount && tree.nodes.length <= params.maxElements, 'ANDROID_TREE_UNAVAILABLE')
      const visible = tree.nodes.filter(n => (n.visible ?? tree.nodeDefaults?.visible) === true &&
        (n.enabled ?? tree.nodeDefaults?.enabled) === true && !n.invalidated)
      const refs = new Map()
      const rows = visible.map(n => {
        requireFact(typeof n.ref === 'string' && n.ref.startsWith('e' + current.epoch + ':g' + current.generation +
          ':s' + tree.snapshotId + ':n') && !refs.has(n.ref), 'STALE_SNAPSHOT')
        refs.set(n.ref, { invoke: current.invoke && n.clickable === true,
          setValue: current.setValue && n.editable === true && n.readOnly === false })
        return { elementId: n.ref, role: n.role, text: n.text, description: n.description, ...refs.get(n.ref) }
      })
      snapshot = tree.snapshotId
      nodes = refs
      return { appHandle: handle, windowId: handle, windows, snapshotId: snapshot, tree: JSON.stringify(rows), truncated: false }
    }
    requireFact(snapshot && params.snapshotId === snapshot && nodes?.get(params.elementId)?.[method] === true,
      'STALE_SNAPSHOT')
    const ref = params.elementId
    snapshot = nodes = undefined // one-shot, including ambiguous outcomes
    if (method === 'invoke') await execute('click', { ref })
    else {
      requireFact(method === 'setValue' && typeof params.value === 'string')
      await execute('setText', { ref, text: params.value, clear: true })
    }
    return { dispatched: true }
  }
}

// The official provider emits one JSONL frame per write. No subprocess or shared transport.
export function channel(screenId, bridge, owner) {
  const { agent, session } = owner()
  const dispatch = sessionDispatcher(screenId, bridge, owner)
  const stdout = new PassThrough()
  const stopped = new AbortController()
  const done = Promise.withResolvers()
  const stdin = new Writable({ write(chunk, _, finish) {
    const { id, method, params } = JSON.parse(chunk.toString())
    const reply = payload => {
      if (!stopped.signal.aborted) stdout.write(JSON.stringify({ id, ...payload }) + '\n')
      finish()
    }
    Promise.resolve().then(() => {
      const call = owner()
      requireFact(call.agent === agent && call.session === session, 'SESSION_CHANGED')
      const signal = AbortSignal.any([call.signal, stopped.signal])
      return dispatch({ method, params }, call, signal).then(async result => {
        // The official runtime may persist screenshots before it returns from
        // tool.execute. Check immediately before crossing that boundary as
        // well as at Android dispatch and final tool result delivery.
        if ((method === 'screenshot' || method === 'getState') && call.verifyDelivery)
          requireFact(await call.verifyDelivery(signal), 'ANDROID_DELIVERY_REVOKED')
        return result
      })
    }).then(result => reply({ result }), error => reply({ error: {
      code: error instanceof Refusal ? error.message : 'OUTCOME_UNKNOWN',
      message: ({
        ANDROID_SESSION_PERMISSION_DENIED: '会话授权已变化或不可用，请核实当前权限。 / The live DSH session or its permission changed or is unavailable. Check the current session permission mode.',
        ANDROID_SCOPE_UNAVAILABLE: '当前范围不含所选屏幕，请检查授权。 / This screen is outside the current Android phone-control scope. Check the selected scope and obtain a fresh handle. Never switch screens automatically.',
        ANDROID_REAL_SCREEN_MISSING: 'The real Android screen is unavailable. No virtual screen was used.',
        ANDROID_VIRTUAL_SCREEN_MISSING: 'The authorized virtual-1 display has not been allocated or has disappeared.',
        ANDROID_VIRTUAL_PREPARATION_UNKNOWN: 'Virtual-screen preparation was not confirmed. Refresh the actual status in Phone Control > Virtual Display Settings. If the existing virtual-1 is empty, the user can manually open its test page. Do not retry the unknown allocation or replay any action.',
        ANDROID_VIRTUAL_PREPARATION_REFUSED: 'Android refused to prepare the virtual screen. Verify phone control and an authorized connector.',
        ANDROID_VIRTUAL_PRESENTATION_UNAVAILABLE: 'Android did not permit the starter window on this owned virtual display. Check the virtual-screen settings; there is no real-screen fallback.',
        ANDROID_VIRTUAL_STARTER_NOT_SHOWN: 'The virtual display may exist but the starter window was not shown. Check the virtual-screen settings; only a newly verified pending allocation can resume.',
        SCREENSHOT_UNAVAILABLE: error instanceof CaptureUnavailable ? error.guidance : captureGuidance,
        ANDROID_IMAGE_INVALID: '截图数据或目标校验未通过，已丢弃。请核对目标屏和句柄。 / Image or target verification failed. Frame discarded. Check the display and handle.',
        ANDROID_IMAGE_TOO_LARGE: '截图超过传输限制。请检查目标屏分辨率，勿自动重试。 / Capture exceeds the transfer limit. Check display resolution. Do not retry automatically.',
        HANDSHAKE_REQUIRED: '当前没有有效的选屏句柄。请刷新能力并明确重新选择原目标屏。 / No active handle. Refresh capabilities and explicitly reselect the intended screen.',
        OUTCOME_UNKNOWN: '操作结果未知。请核对目标屏，勿重放。 / Outcome unknown. Check the target display without replaying the operation.',
        ANDROID_VIRTUAL_WINDOW_LIST_EMPTY: '本次系统返回空窗口列表。 / Android reported zero accessibility windows on this virtual display. ' + restoreGuidance,
        ANDROID_TREE_TIMEOUT: snapshotHelp + ' 读树超时，无法确认窗口状态。 / Tree read timed out. Refresh channel status. No empty window list was confirmed.',
        ANDROID_TREE_UNCONFIRMED: snapshotHelp + '未收到可核实的读树结果。 / No verified tree reply. Check channel health. Do not replay actions.',
        ANDROID_VIRTUAL_FRAME_UNAVAILABLE: 'Shizuku 未返回目标屏图像。请检查显示标识和通道。 / No Shizuku frame was returned. Check capture prerequisites in ' + virtualMenu,
        ANDROID_SECURE_WINDOW: '系统禁止截取受保护窗口。 / Android blocked capture of a secure window. Do not bypass this restriction.',
        ANDROID_CAPTURE_THROTTLED: '系统限制了截图频率。 / Android rate-limited capture. Do not retry automatically.',
        ANDROID_CAPTURE_ACCESS_UNAVAILABLE: '请核实无障碍服务的截图权限。 / Check Accessibility screenshot access for this display.',
        STALE_SNAPSHOT: snapshotHelp,
        ANDROID_INVALID_POINT: '坐标超出截图范围。 / Point outside the screenshot.',
        ANDROID_SCREENSHOT_REQUIRED: '请先截取当前屏幕再按像素点击。 / Take a fresh screenshot before using pixel coordinates.',
        ANDROID_PACKAGE_REQUIRED: '请先用屏幕和包名选择应用。 / Select getApp("real:com.example.app") or getApp("virtual-1:com.example.app") first.',
        ANDROID_UNSUPPORTED_INPUT: '目标屏不支持此按键或手势。 / This key or gesture is unsupported on the selected display.',
        ANDROID_FOCUS_UNAVAILABLE: '请在已授权屏幕聚焦可由无障碍服务读取光标的普通文本框。未输入，不会切屏或使用剪贴板。 / Focus a non-password editor with a readable selection on the authorized screen. No input or clipboard access.',
        ANDROID_INVALID_TEXT: '仅支持非空纯文本，编辑后内容最多 8192 字节。未读取或修改剪贴板。 / Non-empty plain text only, up to 8192 UTF-8 bytes after editing. Clipboard untouched.',
        STALE_TARGET: '目标或绑定已变化，请重新选屏，勿重放操作。 / The selected target or its binding changed. Refresh capabilities and select the same intended screen again; do not replay actions.',
        ANDROID_TREE_UNAVAILABLE: snapshotHelp + ' 未核实可读窗口，请检查目标屏和通道。 / No readable window was verified on the selected Android screen. Check the connector and the intended screen. Do not switch targets automatically.',
        ANDROID_READER_UNAVAILABLE: snapshotHelp + ' 读取通道未就绪，请核实连接状态。 / Neither connector has a verified tree reader on this Android screen. Check channel readiness and refresh state.',
        ANDROID_BRIDGE_UNAVAILABLE: '未能读取最新能力，请检查原生连接。 / The Android private native bridge did not return current capabilities.',
        ANDROID_ACTION_APPROVAL_DENIED: 'The read-only session requires official approval for this one external node edit. No action was dispatched; do not repeat automatically.',
      })[error instanceof Refusal ? error.message : 'OUTCOME_UNKNOWN'] ??
        'The authorized Android target, handle or operation is unavailable. Refresh state; never replay actions.',
    } }))
  } })
  return { stdin, stdout, done: done.promise, waitForClose: () => done.promise,
    close() { stopped.abort(); stdout.end(); done.resolve() } }
}
