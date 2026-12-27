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
class Refusal extends Error {}
function requireFact(value, code = 'UNSUPPORTED') {
  if (!value) throw new Refusal(code)
}
// Only static, recognized receipt codes may cross the model boundary. Never
// infer an empty screen from no-active-window, an absent capability or timeout.
function snapshotRefusal(code) {
  if (code === 'display-window-list-empty') return 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY'
  if (['no-active-window', 'no-window-on-display', 'window-root-unavailable'].includes(code)) return 'ANDROID_TREE_UNAVAILABLE'
  if (code === 'shizuku-tree-unavailable') return 'ANDROID_READER_UNAVAILABLE'
  if (['screen-not-ready', 'stale-target', 'shizuku-tree-stale', 'shizuku-tree-target-unregistered'].includes(code)) return 'STALE_TARGET'
  if (['session-permission-denied', 'session-permission-revoked'].includes(code)) return 'ANDROID_SESSION_PERMISSION_DENIED'
  return 'ANDROID_REFUSED'
}
const captureGuidance = 'The selected reader has not verified screenshot support on this display. Tree access is independent; this does not prove a missing recording permission. No capture was attempted.'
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
  requireFact(facts.operations.includes('snapshot'), 'ANDROID_TREE_UNAVAILABLE')
  const a11y = facts.channels?.a11y
  // The exact display's measured operations, not global connection flags or
  // operation unions from another display, decide its actual native adapter.
  const measured = (ch, op) => ch?.displaySupport?.state === 'known' &&
    ch.displaySupport.values?.[displayId] === true &&
    ch.supportedOps?.state === 'known' && Array.isArray(ch.supportedOps.ops) && ch.supportedOps.ops.includes(op) &&
    Array.isArray(ch.displayOperations?.[displayId]) && ch.displayOperations[displayId].includes(op) &&
    facts.operations.includes(op)
  const accessibility = a11y?.enabled === 'yes' && a11y.online === 'yes' && measured(a11y, 'snapshot')
  const shell = facts.channels?.shizuku
  // Match the existing Rust A11yPreferred decision: an explicitly unsupported
  // reader on this display may yield to measured Shizuku, but unknown facts
  // must never silently fall back to another backend or display.
  const a11yNo = a11y?.enabled === 'no' || a11y?.online === 'no' ||
    (a11y?.displaySupport?.state === 'known' && a11y.displaySupport.values?.[displayId] === false) ||
    (a11y?.displaySupport?.state === 'known' && Array.isArray(a11y.displayOperations?.[displayId]) &&
      !a11y.displayOperations[displayId].includes('snapshot')) ||
    (a11y?.supportedOps?.state === 'known' && Array.isArray(a11y.supportedOps.ops) &&
      !a11y.supportedOps.ops.includes('snapshot'))
  const shellTree = a11yNo &&
    ['installed', 'running', 'granted', 'bound', 'functionalReady'].every(key => shell?.[key] === 'yes') &&
    shell?.serverUid?.kind === 'shell2000' && measured(shell, 'snapshot')
  requireFact(accessibility || shellTree, 'ANDROID_READER_UNAVAILABLE')
  // Managed shell facts publish exact-allocation node (bit4) and capture
  // (bit8) probes, never infer node support from coordinates/focused text.
  // A native execute binds this chosen reader as well as both revisions.
  const shellNode = shellTree && measured(shell, 'nodeText')
  return { epoch: facts.epoch, revision: facts.revision, scope: facts.scope, generation, displayId, width, height, rotation,
    reader: accessibility ? 'a11y' : 'shizuku',
    invoke: accessibility ? measured(a11y, 'click') : shellNode && measured(shell, 'click'),
    setValue: accessibility ? measured(a11y, 'setText') : shellNode && measured(shell, 'setText'),
    recording: accessibility ? measured(a11y, 'screenshot') : shellTree && measured(shell, 'screenshot') }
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
  let handle, lease, snapshot, nodes, selected, ready = false, policyIdentity
  const invalidate = () => { ready = false; handle = lease = snapshot = nodes = selected = policyIdentity = undefined }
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
          if (request.method === 'getApp') requireFact(screens.includes(request.screenId), 'APP_ACCESS_DENIED')
        }
        return target(facts, request.screenId, (verified, displayId) => {
          const generation = verified.screens.find(row => row?.screenId === request.screenId).generation
          const allocation = JSON.stringify([verified.epoch, generation, displayId])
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
    requireFact(startup.methods.includes(method))
    // A stale handle is never a request to inspect the default virtual screen.
    if (permission && method !== 'getApp' && method !== 'getCapabilities') {
      requireFact(ready && selected, 'HANDSHAKE_REQUIRED')
      requireFact(params.appHandle === handle, 'STALE_TARGET')
    }
    const request = { method, screenId: permission && method === 'getApp' ? params.selector : selected ?? defaultScreen }
    if (permission && method === 'getApp') requireFact(request.screenId === 'real' || request.screenId === 'virtual-1', 'APP_ACCESS_DENIED')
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
          android:{screenId,scope,screens:managedScreens(scope),reader:null,treeRead:false,nodeClick:false,nodeText:false,screenRecording:false,
            sessionMode:permission.mode,actionApprovalRequired:permission.mode==='read-only',
            reason:error.message,
            guidance:screenId === 'real'
              ? 'No readable window was verified on the real screen. Check the selected Android screen and connector.'
              : error.message === 'ANDROID_VIRTUAL_SCREEN_MISSING'
                ? 'Select getApp("virtual-1") to prepare the virtual display, or getApp("real") only if the real screen is intended.'
                : 'No readable window was verified on virtual-1; this does not prove the display is empty. Check the connector or manually open Phone Control > Virtual Screen Settings > Open test page, then select virtual-1 again.'}}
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
        ...(permission ? {android:{screenId, scope, screens:managedScreens(scope), reader:current.reader, treeRead:true, nodeClick:current.invoke,
          nodeText:current.setValue, screenRecording:current.recording, ...(current.recording ? {} : {screenshotGuidance:captureGuidance}), sessionMode:permission.mode,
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
      requireFact(params.selector === screenId, 'APP_ACCESS_DENIED')
      selected = screenId
      lease = identity
      handle = randomUUID()
      snapshot = nodes = undefined
      return { appHandle: handle, name, running: true, authorization: {
        id: createHash('sha256').update((screenId === 'real' ? 'android-real:' : 'android-virtual:') +
          JSON.stringify([screenId, current])).digest('hex'), name, persistable: false,
      } }
    }
    requireFact(lease === identity && params.appHandle === handle, 'STALE_TARGET')
    const windows = [{ windowId: handle, appName: name, title: screenId, onCurrentSpace: null,
      isOnScreen: true, bounds: { x: 0, y: 0, width: current.width, height: current.height } }]
    if (method === 'listWindows') return windows
    requireFact(params.windowId === handle, 'STALE_TARGET')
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
      const result = await bridge.nativeControlExecute(op, screenId, args, session, signal, expected)
      if (op === 'screenshot' && result.code === 'png-budget-exceeded') throw new Refusal('ANDROID_IMAGE_TOO_LARGE')
      if (permission && screenId === 'virtual-1' && op === 'snapshot' && result.screenId === screenId &&
          result.ok === false && result.executed === 'no' && !result.replayed) {
        const code = snapshotRefusal(result.code)
        if (code === 'ANDROID_VIRTUAL_WINDOW_LIST_EMPTY') {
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
        throw new Refusal(code)
      }
      requireFact(result.ok === true && result.executed === 'yes' && result.screenId === screenId,
        result.executed === 'no' ? 'ANDROID_REFUSED' : 'OUTCOME_UNKNOWN')
      return result
    }
    if (method === 'screenshot') {
      requireFact(current.recording, 'SCREENSHOT_UNAVAILABLE')
      const result = await execute('screenshot', { format: 'png' })
      signal.throwIfAborted()
      const after = await readTarget(call, signal, request)
      signal.throwIfAborted()
      requireFact(owner().session === session && lease === JSON.stringify([screenId, after, permission?.identity]), 'STALE_TARGET')
      return screenshot(result, current, screenId, handle, windows[0].bounds)
    }
    if (method === 'getState') {
      snapshot = nodes = undefined
      requireFact(!params.includeMenus && !params.showDiff && !params.details &&
        params.maxElements === 2000 && params.maxDepth === 25)
      const { tree } = await execute('snapshot', {})
      requireFact(tree?.screenId === screenId && tree.epoch === current.epoch &&
        tree.generation === current.generation && tree.displayId === current.displayId &&
        tree.logicalWidth === current.width && tree.logicalHeight === current.height &&
        token(tree.snapshotId) && tree.complete === true && Array.isArray(tree.nodes) &&
        tree.nodes.length === tree.nodeCount && tree.nodes.length <= params.maxElements, 'STALE_SNAPSHOT')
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

// RC2 emits one JSONL frame per write. No subprocess or shared transport.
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
        ANDROID_SESSION_PERMISSION_DENIED: 'The live DSH session or its permission changed or is unavailable. Check the current session permission mode.',
        ANDROID_SCOPE_UNAVAILABLE: 'This screen is outside the current Android phone-control scope. Check the selected scope and obtain a fresh handle. Never switch screens automatically.',
        ANDROID_REAL_SCREEN_MISSING: 'The real Android screen is unavailable. No virtual screen was used.',
        ANDROID_VIRTUAL_SCREEN_MISSING: 'The authorized virtual-1 display has not been allocated or has disappeared.',
        ANDROID_VIRTUAL_PREPARATION_UNKNOWN: 'Virtual-screen preparation was not confirmed. Refresh the actual status in Phone Control > Virtual Display Settings. If the existing virtual-1 is empty, the user can manually open its test page. Do not retry the unknown allocation or replay any action.',
        ANDROID_VIRTUAL_PREPARATION_REFUSED: 'Android refused to prepare the virtual screen. Verify phone control and an authorized connector.',
        ANDROID_VIRTUAL_PRESENTATION_UNAVAILABLE: 'Android did not permit the starter window on this owned virtual display. Check the virtual-screen settings; there is no real-screen fallback.',
        ANDROID_VIRTUAL_STARTER_NOT_SHOWN: 'The virtual display may exist but the starter window was not shown. Check the virtual-screen settings; only a newly verified pending allocation can resume.',
        SCREENSHOT_UNAVAILABLE: captureGuidance,
        ANDROID_VIRTUAL_WINDOW_LIST_EMPTY: 'Android reported zero accessibility windows on this virtual display. To provide a window on the same virtual-1, manually open Phone Control > Virtual Screen Settings > Open test page, then get a fresh handle. No app was opened automatically.',
        STALE_TARGET: 'The selected target or its binding changed. Refresh capabilities and select the same intended screen again; do not replay actions.',
        ANDROID_TREE_UNAVAILABLE: 'No readable window was verified on the selected Android screen. Check the connector and the intended screen. Do not switch targets automatically.',
        ANDROID_READER_UNAVAILABLE: 'Neither connector has a verified tree reader on this Android screen. Check channel readiness and refresh state.',
        ANDROID_BRIDGE_UNAVAILABLE: 'The Android private native bridge did not return current capabilities.',
        ANDROID_ACTION_APPROVAL_DENIED: 'The read-only session requires official approval for this one external node edit. No action was dispatched; do not repeat automatically.',
      })[error instanceof Refusal ? error.message : 'OUTCOME_UNKNOWN'] ??
        'The authorized Android target, handle or operation is unavailable. Refresh state; never replay actions.',
    } }))
  } })
  return { stdin, stdout, done: done.promise, waitForClose: () => done.promise,
    close() { stopped.abort(); stdout.end(); done.resolve() } }
}
