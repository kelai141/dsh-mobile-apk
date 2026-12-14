import { createHash, randomUUID } from 'node:crypto'
import { PassThrough, Writable } from 'node:stream'

export const startup = {
  platform: 'android', appLevelAccessibility: false, systemInput: false,
  keyboard: [], browser: false, coordinateSpace: 'screenshot-pixels',
  methods: ['getCapabilities', 'getApp', 'listWindows', 'getState', 'invoke', 'setValue'],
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
  const required = ['snapshot', 'click', 'setText']
  requireFact(facts.ok === true && facts.scope === 'virtual-only' && rows?.length === 1 &&
    token(facts.epoch) && Array.isArray(facts.operations) &&
    required.every(op => facts.operations.includes(op)), 'ANDROID_SCOPE_UNAVAILABLE')
  const { displayId, width, height, generation, rotation } = rows[0]
  requireFact(positive(displayId) && positive(width) && positive(height) && token(generation) &&
    Number.isInteger(rotation) && rotation >= 0 && rotation <= 3, 'ANDROID_TARGET_UNAVAILABLE')
  const a11y = facts.channels?.a11y
  const ops = a11y?.displayOperations?.[displayId]
  requireFact(a11y?.enabled === 'yes' && a11y.online === 'yes' && a11y.displaySupport?.state === 'known' &&
    a11y.displaySupport.values?.[displayId] === true && Array.isArray(ops) &&
    required.every(op => ops.includes(op)), 'ACCESSIBILITY_UNAVAILABLE')
  return { epoch: facts.epoch, generation, displayId, width, height, rotation }
}

function sessionDispatcher(screenId, bridge, owner) {
  let handle, lease, snapshot, nodes, ready = false
  return async ({ method, params }, { session }, signal) => {
    requireFact(startup.methods.includes(method))
    const current = target(await bridge.nativeControlCapabilities(session, signal), screenId)
    signal.throwIfAborted()
    if (method === 'getCapabilities') {
      ready = true
      return { permissions: { accessibility: true, screenRecording: false }, sessionLocked: null }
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
      const result = await bridge.nativeControlExecute(op, screenId, args, session, signal, current)
      requireFact(result.ok === true && result.executed === 'yes' && result.screenId === screenId,
        result.executed === 'no' ? 'ANDROID_REFUSED' : 'OUTCOME_UNKNOWN')
      return result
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
        refs.set(n.ref, { invoke: n.clickable === true, setValue: n.editable === true && n.readOnly === false })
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
      return dispatch({ method, params }, call, AbortSignal.any([call.signal, stopped.signal]))
    }).then(result => reply({ result }), error => reply({ error: {
      code: error instanceof Refusal ? error.message : 'OUTCOME_UNKNOWN',
      message: 'Android CUA requires the RC2 provider, private v1 bridge, authorized virtual display and accessibility. Refresh state; never replay actions.',
    } }))
  } })
  return { stdin, stdout, done: done.promise, waitForClose: () => done.promise,
    close() { stopped.abort(); stdout.end(); done.resolve() } }
}
