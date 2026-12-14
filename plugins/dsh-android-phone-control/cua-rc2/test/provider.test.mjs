import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCuaApi } from '@deepseek-ai/dsh-cua/api'
import { createPhoneControlBridge } from '../../lib/native-bridge.js'
import { installVirtualProvider } from '../index.mjs'

const screenId = 'virtual-1'
const ref = 'e11:g21:s5:n1'
function app(t, answer = 'Allow for this session') {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = { id: 'sample' }, agent = { id: session.id, session, ctx }
  const screen = { screenId, generation: '21', width: 360, height: 800, displayId: 2, rotation: 0 }
  const state = { ops: [], approved: 0, mode: 'danger-full-access', scope: 'virtual-only', reads: 0, text: '',
    available: ['snapshot', 'click', 'setText'] }
  const client = {
    async capabilities() {
      if (++state.reads === state.rotateAt) screen.generation = '22'
      return { ok: true, response: {
        ok: true, protocolVersion: 1, code: 'capabilities', epoch: '11', scope: state.scope, screens: [{ ...screen }], operations: ['snapshot', 'click', 'setText'],
        channels: { a11y: { enabled: 'yes', online: 'yes', displaySupport: { state: 'known', values: { 2: true } },
          displayOperations: { 2: state.available } } },
      } }
    },
    async execute(req) {
      state.ops.push(req)
      const response = { screenId, ok: true, executed: 'yes' }
      if (req.operation === 'snapshot') response.tree = {
        screenId, generation: '21', displayId: 2, epoch: '11', logicalWidth: 360, logicalHeight: 800,
        snapshotId: '5', complete: true, nodeCount: 1, nodeDefaults: { visible: true, enabled: true },
        nodes: [{ ref, role: 'input', clickable: true, editable: true, readOnly: false, text: state.text }],
      }
      else if (state.ambiguous) return { ok: false, executed: 'unknown' }
      else if (req.operation === 'setText') state.text = req.args.text
      return { ok: true, executed: 'yes', response }
    },
  }
  const bridge = createPhoneControlBridge(ctx, {
    client, sessions: new Map([[session.id, session]]), sandboxPolicy: { resolve: () => ({ mode: state.mode }) },
  })
  const registrations = new Map()
  ctx.provide('agents', new Map([[agent.id, agent]]))
  ctx.provide('tools', { register(tool) {
    registrations.set(tool.name, tool)
    return () => registrations.delete(tool.name)
  } })
  ctx.provide('computerUse', { get providerName() { return state.provider }, register(name) { state.provider = name; return () => { state.provider = undefined } } })
  ctx.provide('systemPrompt', { getSectionOrder: () => 1, section: () => () => {} })
  ctx.provide('userQuestions', { async ask({questions}) {
    state.approved++
    assert.match(questions[0].question, /virtual-1/)
    return { answers: [{ id: questions[0].id, selected: [answer] }] }
  } })
  installVirtualProvider(ctx, screenId, bridge)
  assert.equal(state.provider, 'dsh-cua')
  assert.deepEqual([...registrations.keys()], ['cua'])
  assert.ok(ctx.get('cuaAccess'))
  const tool = registrations.get('cua')
  const exec = { name: 'cua', agent, signal: new AbortController().signal }
  const send = request => ctx.waterfall('tools/execute', exec, () => tool.execute(request, exec))
  const api = createCuaApi(send)
  const select = async () => {
    const selected = await api.getApp(screenId)
    return selected.getWindow((await selected.getWindows())[0].windowId)
  }
  return { api, state, select, screen, send, ctx, bridge }
}

test('real RC2 tool and native bridge with a fixture socket client: inspect, invoke, replace and observe', async t => {
  const { api, state, select } = app(t)
  const caps = await api.getCapabilities()
  assert.equal(caps.platform, 'android')
  assert.equal(caps.systemInput, false)
  assert.equal(caps.methods.includes('screenshot'), false)
  const window = await select()
  assert.equal(state.approved, 1)
  const [node] = JSON.parse(await window.getAccessibilityTree())
  assert.equal(node.elementId, ref)
  assert.deepEqual(await window.invoke(ref), { dispatched: true })
  await assert.rejects(window.invoke(ref), /STALE_SNAPSHOT/)
  await window.getAccessibilityTree()
  await window.setValue(ref, '安卓')
  assert.match(await window.getAccessibilityTree(), /安卓/)
  assert.deepEqual(state.ops.map(item => item.operation), ['snapshot', 'click', 'snapshot', 'setText', 'snapshot'])
  assert.deepEqual(state.ops[3].args, { ref, text: '安卓', clear: true })
  assert.ok(state.ops.every(r => r.epoch === '11' && r.generation === '21' && r.screenId === screenId))
})

test('declined authorization and wrong selector never execute', async t => {
  const { api, state, select } = app(t, 'Deny')
  await assert.rejects(api.getApp('real'), /APP_ACCESS_DENIED/)
  await assert.rejects(select(), /DENIED/)
  assert.equal(state.ops.length, 0)
  assert.equal(state.approved, 1)
})

test('recreation between provider check and bridge dispatch never retargets action', async t => {
  const { state, select } = app(t)
  const win = await select()
  await win.getAccessibilityTree()
  state.rotateAt = state.reads + 2
  await assert.rejects(win.invoke(ref), /ANDROID_REFUSED/)
  await assert.rejects(win.invoke(ref), /STALE_TARGET/)
  assert.equal(state.ops.length, 1)
})

test('outcome unknown consumes the snapshot; revocation blocks even reads', async t => {
  const { select, state } = app(t)
  const win = await select()
  await win.getAccessibilityTree()
  state.ambiguous = true
  await assert.rejects(win.invoke(ref), /OUTCOME_UNKNOWN/)
  await assert.rejects(win.invoke(ref), /STALE_SNAPSHOT/)
  state.mode = 'read-only'
  await assert.rejects(win.getAccessibilityTree(), /ANDROID_SCOPE_UNAVAILABLE/)
  assert.deepEqual(state.ops.map(item => item.operation), ['snapshot', 'click'])
})

test('startup refuses another provider, physical targets, missing handshake and wrong display capabilities', async t => {
  const { ctx, bridge, state, send, api } = app(t)
  assert.throws(() => installVirtualProvider(ctx, 'real', bridge), /explicit virtual/)
  assert.throws(() => installVirtualProvider(ctx, screenId, bridge), /Conflicting/)
  await assert.rejects(send({ method: 'getApp', params: { selector: screenId } }), /HANDSHAKE_REQUIRED/)
  state.available = ['snapshot']
  await assert.rejects(api.getCapabilities(), /ACCESSIBILITY_UNAVAILABLE/)
  assert.equal(state.ops.length, 0)
  assert.equal(state.approved, 0)
})
