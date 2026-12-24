import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { performance } from 'node:perf_hooks'
import { crc32 } from 'node:zlib'
import { PassThrough, Writable } from 'node:stream'

export const startup = {
  platform: 'android', appLevelAccessibility: false, systemInput: false,
  keyboard: [], browser: false, coordinateSpace: 'screenshot-pixels',
  methods: ['getCapabilities', 'getApp', 'listWindows', 'getState', 'screenshot', 'invoke', 'setValue'],
}
class Refusal extends Error {}
function requireFact(value, code = 'UNSUPPORTED') {
  if (!value) throw new Refusal(code)
}
const token = value => typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn
const positive = value => Number.isSafeInteger(value) && value > 0

function target(facts, screenId) {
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

function sessionDispatcher(screenId, bridge, owner) {
  let handle, lease, snapshot, nodes, ready = false
  const invalidate = () => { ready = false; handle = lease = snapshot = nodes = undefined }
  const readTarget = async (session, signal) => {
    try {
      const next = target(await bridge.nativeControlCapabilities(session, signal), screenId)
      if (ready && ready !== next.reader) invalidate()
      return next
    }
    catch (error) { if (!signal.aborted) invalidate(); throw error }
  }
  return async ({ method, params }, { session, trace }, signal) => {
    requireFact(startup.methods.includes(method))
    const capabilityStart = performance.now()
    let current
    try { current = await readTarget(session, signal) }
    finally { if (method === 'invoke') trace?.('first-capabilities', capabilityStart) }
    signal.throwIfAborted()
    if (method === 'getCapabilities') {
      ready = current.reader
      return { permissions: { accessibility: current.reader === 'a11y', screenRecording: current.recording }, sessionLocked: null }
    }
    requireFact(ready, 'HANDSHAKE_REQUIRED')
    const identity = JSON.stringify([screenId, current])
    const name = 'Android virtual display ' + screenId + ' (all visible apps)'
    if (method === 'getApp') {
      requireFact(params.selector === screenId, 'APP_ACCESS_DENIED')
      lease = identity
      handle = randomUUID()
      snapshot = nodes = undefined
      return { appHandle: handle, name, running: true, authorization: {
        id: createHash('sha256').update('android-virtual:' + identity).digest('hex'), name, persistable: false,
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
      const expected = { ...current, invalidateOnPreflightLoss: invalidate, ...(op === 'click' && trace ? { trace } : {}) }
      const result = await bridge.nativeControlExecute(op, screenId, args, session, signal, expected)
      if (op === 'screenshot' && result.code === 'png-budget-exceeded') throw new Refusal('ANDROID_IMAGE_TOO_LARGE')
      requireFact(result.ok === true && result.executed === 'yes' && result.screenId === screenId,
        result.executed === 'no' ? 'ANDROID_REFUSED' : 'OUTCOME_UNKNOWN')
      return result
    }
    if (method === 'screenshot') {
      requireFact(current.recording, 'SCREENSHOT_UNAVAILABLE')
      const result = await execute('screenshot', { format: 'png' })
      signal.throwIfAborted()
      const after = await readTarget(session, signal)
      signal.throwIfAborted()
      requireFact(owner().session === session && lease === JSON.stringify([screenId, after]), 'STALE_TARGET')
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
      message: 'Android CUA requires the RC2 provider, private v1 bridge, authorized virtual display and a verified tree channel. Refresh state; never replay actions.',
    } }))
  } })
  return { stdin, stdout, done: done.promise, waitForClose: () => done.promise,
    close() { stopped.abort(); stdout.end(); done.resolve() } }
}
