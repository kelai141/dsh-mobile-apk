import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { channel } from '../virtual.mjs'
import { createPhoneControlBridge } from '../../lib/native-bridge.js'

function isolated(t) {
  const ops = ['snapshot', 'click', 'setText']
  const measured = { supportedOps: { state: 'known', ops },
    displaySupport: { state: 'known', values: { 2: true } }, displayOperations: { 2: ops } }
  const state = { reads: 0, ops: [], a11y: true, once: null, refusal: false }
  const current = () => ({ ok: true, code: 'capabilities', protocolVersion: 1, epoch: '1', revision: '8',
    scope: 'virtual-only', operations: ops, screens: [{ screenId: 'virtual-1', displayId: 2,
      width: 440, height: 820, rotation: 0, generation: '5' }], channels: {
      a11y: { ...measured, enabled: 'yes', online: state.a11y ? 'yes' : 'no' },
      shizuku: { ...measured, installed: 'yes', granted: 'yes', running: 'yes', bound: 'yes',
        functionalReady: 'yes', serverUid: { kind: 'shell2000' } },
    } })
  const client = {
    async capabilities() {
      state.reads++
      if (state.abortAt === state.reads) state.turn.abort()
      if (state.reads === state.once) return { ok: false, error: { code: 'timeout' } }
      const response = current()
      if (state.reads === state.missingAt) response.screens = []
      return { ok: true, response }
    },
    async execute(req) {
      assert.equal(req.screenId, 'virtual-1')
      assert.equal(req.operation, 'snapshot')
      assert.equal(req.expectedRevision, '8')
      state.ops.push(req.operation)
      if (state.refusal) return { response: { ok: false, executed: 'no', code: 'tree-too-large' } }
      return { response: { ok: true, executed: 'yes', screenId: req.screenId, tree: {
        screenId: req.screenId, displayId: 2, epoch: '1', generation: '5', logicalWidth: 440,
        logicalHeight: 820, snapshotId: '9', complete: true, nodeCount: 0, nodes: [],
      } } }
    },
  }
  const session = { id: 'fixture' }, agent = { session }
  const bridge = createPhoneControlBridge({ get() {} }, { client, sessions: new Map([[session.id, session]]),
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) } })
  state.turn = new AbortController()
  const backend = channel('virtual-1', bridge, () => ({ session, agent, signal: state.turn.signal }))
  t.after(() => backend.close())
  let i = 0
  const call = async (method, params = {}) => {
    const result = once(backend.stdout, 'data')
    backend.stdin.write(JSON.stringify({ id: ++i, method, params }) + '\n')
    const reply = JSON.parse((await result)[0].toString())
    if (reply.error) throw new Error(reply.error.code)
    return reply.result
  }
  const select = () => call('getApp', { selector: 'virtual-1' })
  const read = handle => call('getState', { appHandle: handle, windowId: handle, maxDepth: 25, maxElements: 2000 })
  return { state, call, select, read }
}

test('reader change in either pre-handshake or direct-select path does not reuse old access', async t => {
  const { state, call, select, read } = isolated(t)
  assert.equal((await call('getCapabilities')).permissions.accessibility, true)
  const a11y = (await select()).appHandle
  state.a11y = false
  await assert.rejects(select(), /HANDSHAKE_REQUIRED/)
  assert.equal((await call('getCapabilities')).permissions.accessibility, false)
  await assert.rejects(read(a11y), /STALE_TARGET/)
  await read((await select()).appHandle)
  state.a11y = true
  assert.equal((await call('getCapabilities')).permissions.accessibility, true)
  await assert.rejects(read(a11y), /STALE_TARGET/)
  assert.deepEqual(state.ops, ['snapshot'])
})

test('transient failure exclusively in second capability sample requires re-handshake and re-selection', async t => {
  const { state, call, select, read } = isolated(t)
  state.a11y = false
  await call('getCapabilities')
  const old = (await select()).appHandle
  state.once = state.reads + 2
  await assert.rejects(read(old), /ANDROID_REFUSED/)
  assert.equal(state.reads, state.once)
  assert.deepEqual(state.ops, [])
  await assert.rejects(read(old), /HANDSHAKE_REQUIRED/)
  await call('getCapabilities')
  await assert.rejects(read(old), /STALE_TARGET/)
  await read((await select()).appHandle)
  assert.deepEqual(state.ops, ['snapshot'])
})

test('a missing second sample screen invalidates the selection unless that read was cancelled', async t => {
  for (const cancelled of [false,true]) {
    const { state, call, select, read } = isolated(t)
    await call('getCapabilities')
    const handle = (await select()).appHandle
    state.missingAt = state.reads + 2
    if (cancelled) state.abortAt = state.missingAt
    await assert.rejects(read(handle))
    assert.deepEqual(state.ops,[])
    state.turn = new AbortController()
    if (cancelled) {
      await read(handle)
      assert.deepEqual(state.ops,['snapshot'])
    } else {
      await assert.rejects(read(handle), /HANDSHAKE_REQUIRED/)
      assert.deepEqual(state.ops,[])
    }
  }
})

test('ordinary native rejection after dispatch does not pretend preflight was lost', async t => {
  const { state, call, select, read } = isolated(t)
  await call('getCapabilities')
  const current = (await select()).appHandle
  state.refusal = true
  await assert.rejects(read(current), /ANDROID_REFUSED/)
  state.refusal = false
  await read(current)
  assert.deepEqual(state.ops, ['snapshot', 'snapshot'])
})

test('cancelled capability reads preserve the selection, but never dispatch the cancelled operation', async t => {
  for (const sample of [1, 2]) {
    const { state, call, select, read } = isolated(t)
    await call('getCapabilities')
    const handle = (await select()).appHandle
    state.abortAt = state.reads + sample
    await assert.rejects(read(handle))
    assert.deepEqual(state.ops, [])
    state.turn = new AbortController()
    await read(handle)
    assert.deepEqual(state.ops, ['snapshot'])
  }
})
