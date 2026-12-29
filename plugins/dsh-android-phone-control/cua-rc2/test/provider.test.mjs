import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCuaApi } from '@deepseek-ai/dsh-cua/api'
import { createPhoneControlBridge } from '../../lib/native-bridge.js'
import { installVirtualProvider } from '../index.mjs'

const screenId = 'virtual-1'
const ref = 'e11:g21:s5:n1'
function app(t, answer = 'Allow for this session', traceTimings = false, lifecycle) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = { id: 'sample', header: { origin: 'user' } }, agent = { id: session.id, session, ctx }
  const screen = { screenId, generation: '21', width: 360, height: 800, displayId: 2, rotation: 0 }
  const state = { ops: [], approved: 0, notices: 0, mode: 'danger-full-access', scope: 'virtual-only', reads: 0, text: '',
    revision: '7', a11yOnline: 'yes', available: ['snapshot', 'click', 'setText'], questions: [], preparations:0 }
  const client = {
    async capabilities() {
      if (++state.reads === state.rotateAt) screen.generation = '22'
      if (state.reads === state.bumpAt) state.revision = '8'
      if (state.reads === state.changeScopeAt) state.scope = 'virtual-only'
      const screens = state.withoutVirtual ? [] : [{...screen}]
      if (state.real) screens.push({...state.real})
      const response = {
        ok: true, protocolVersion: 1, code: 'capabilities', epoch: '11', revision: state.revision, scope: state.scope, screens,
        operations: [...new Set(['snapshot','click','setText','screenshot',...(state.shizuku?.supportedOps?.ops ?? [])])],
        channels: { shizuku: state.shizuku, a11y: { enabled: 'yes', online: state.a11yOnline,
          supportedOps: { state: 'known', ops: state.available }, displaySupport: { state: 'known', values: { 2: true, 0: !!state.real } },
          displayOperations: { 2: state.available, 0: state.realOps ?? state.available } } },
      }
      if (state.reads === state.editAt) state.editFacts(response)
      return { ok:true, response }
    },
    async cuaPrepareVirtual() {
      state.preparations++
      state.withoutVirtual = false
      return { response:{ok:true,code:'cua-virtual-created',screenId:'virtual-1',executed:'yes'} }
    },
    async execute(req) {
      state.ops.push(req)
      const screenId = req.screenId
      const response = { screenId, ok: true, executed: 'yes' }
      if (req.operation === 'screenshot') {
        assert.deepEqual(req.args, { format: 'png' })
        if (state.tooLarge) return { response: { code: 'png-budget-exceeded', ok: false, executed: 'yes' } }
        if (state.nativeFixture) {
          const out = execFileSync('cargo', ['test', '--locked', '--offline', '--test', 'vision_runtime',
            'export_synthetic_cua_receipt', '--', '--ignored', '--nocapture'], {
            cwd: resolve(import.meta.dirname, '../../../../native/phone-control-core'),
            env: { ...process.env, CUA_FIXTURE_CALL_ID: req.callId }, encoding: 'utf8',
          })
          const { meta, pixels } = JSON.parse(out.split('CUA_FIXTURE ')[1].split('\n')[0])
          state.nativeBytes = Buffer.from(pixels)
          Object.assign(response, { callId: req.callId, code: 'screenshot-captured',
            image: { ...meta, data: state.nativeBytes.toString('base64') }, data: { image: meta } })
          return { response, ok: true, executed: 'yes' }
        }
        const bytes = makePng()
        const sha256 = digest(bytes)
        const meta = { screenId, epoch: '11', generation: '21', width: 360, height: 800,
          pixelWidth: 360, pixelHeight: 800, mediaType: 'image/png', bytes: bytes.length, sha256,
          region: { x1: 0, y1: 0, x2: 360, y2: 800 },
          imageId: digest([req.callId, '11', '21', sha256].join(':')) }
        Object.assign(response, { callId: req.callId, code: 'screenshot-captured',
          image: { ...structuredClone(meta), data: bytes.toString('base64') }, data: { image: meta } })
        state.edit?.(response)
      }
      else if (req.operation === 'snapshot') response.tree = {
        screenId, generation: '21', displayId: screenId === 'real' ? 0 : 2, epoch: '11', logicalWidth: 360, logicalHeight: 800,
        snapshotId: '5', complete: true, nodeCount: 1, nodeDefaults: { visible: true, enabled: true },
        nodes: [{ ref, role: 'input', clickable: true, editable: true, readOnly: false, text: state.text }],
        ...state.snapshot,
      }
      else if (state.ambiguous) return { ok: false, executed: 'unknown' }
      else if (req.operation === 'setText') {
        state.text = req.args.text
        if (!req.args.ref) response.code = 'focused-set-text-confirmed'
      }
      return { ok: true, executed: 'yes', response }
    },
  }
  const bridge = createPhoneControlBridge(ctx, {
    client, sessions: new Map([[session.id, session]]), sandboxPolicy: { resolve: () => ({ mode: state.mode }) },
    ...(lifecycle ? {cuaRevision:'101'} : {}),
  })
  const registrations = new Map()
  ctx.provide('agents', new Map([[agent.id, agent]]))
  ctx.provide('sessions', new Map([[session.id, session]]))
  ctx.provide('sandboxPolicy', {resolve:()=>({ mode:state.mode })})
  ctx.provide('tools', { guard:()=>()=>{}, register(tool) {
    registrations.set(tool.name, tool)
    return () => registrations.delete(tool.name)
  } })
  ctx.provide('computerUse', { get providerName() { return state.provider }, register(name) { state.provider = name; return () => { state.provider = undefined } } })
  ctx.provide('systemPrompt', { getSectionOrder: () => 1, section: section => { state.guidance = section.text({ agent, scope: agent }); return () => {} } })
  ctx.provide('userQuestions', { async ask({questions}) {
    if (questions[0].id === 'cua-first-use') {
      assert.deepEqual(questions[0].options.map(o => o.label), ['Got it'])
      state.notices++
      return { answers: [{ id: questions[0].id, selected: ['Got it'] }] }
    }
    state.approved++
    state.questions.push(questions[0].question)
    assert.match(questions[0].question, /virtual-1|real screen/)
    return { answers: [{ id: questions[0].id, selected: [answer] }] }
  } })
  installVirtualProvider(ctx, screenId, bridge, traceTimings, lifecycle)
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
  return { api, state, select, screen, send, ctx, bridge, session, tool }
}

test('raw CUA instructions name the registered screenshot method', t => {
  const { state } = app(t)
  assert.match(state.guidance, /call screenshot with appHandle and windowId/)
  assert.doesNotMatch(state.guidance, /getScreenshot/)
})

function managedApp(t, answer) {
  const fixture = app(t, answer, false, { active:true, async check() { return true } })
  fixture.state.real = { ...fixture.screen, screenId:'real', displayId:0 }
  fixture.state.scope = 'real-only'
  // The Harness helper exposes only its cross-platform fields. Android-specific
  // capability metadata is present on the raw registered tool.
  fixture.capabilities = () => fixture.send({method:'getCapabilities',params:{}})
  return fixture
}

test('managed text inserts on the selected screen without a tree, clipboard or implicit second edit', async t => {
  const { api, state, capabilities } = managedApp(t)
  state.scope = 'all'
  state.realOps = ['snapshot', 'click']
  const caps = (await capabilities()).android
  assert.equal(caps.typeText, true)
  assert.equal(caps.paste, true)
  assert.equal(caps.clipboardAccess, 'none')
  assert.equal(caps.pasteFormat, 'text')
  const virtual = await api.getApp('virtual-1')
  const win = await virtual.getWindow((await virtual.getWindows())[0].windowId)
  await win.typeText('中文\n第一行')
  await win.paste('第二行', {format:'text'})
  await assert.rejects(win.paste('<b>no</b>', {format:'html'}), /ANDROID_INVALID_TEXT/)
  await assert.rejects(win.typeText('字'.repeat(3000)), /ANDROID_INVALID_TEXT/)
  assert.deepEqual(state.ops.map(op => [op.operation,op.screenId,op.cuaReader,op.args]),[
    ['setText','virtual-1','a11y',{text:'中文\n第一行',clear:false}],
    ['setText','virtual-1','a11y',{text:'第二行',clear:false}],
  ])
  const real = await api.getApp('real')
  assert.equal((await capabilities()).android.typeText,false)
  await assert.rejects(real.typeText('no'), /ANDROID_FOCUS_UNAVAILABLE/)
  await assert.rejects(win.typeText('no'), /STALE_TARGET|HANDSHAKE_REQUIRED|APP_ACCESS_DENIED/)
  assert.equal(state.ops.length,2)
})

test('a managed focus edit is one setText mutation under live session and scope checks', async t => {
  const {api,state,capabilities} = managedApp(t)
  state.mode = 'read-only'
  await capabilities()
  const denied = await api.getApp('real')
  await assert.rejects(denied.paste('no'), /ANDROID_ACTION_APPROVAL_DENIED/)
  assert.equal(state.ops.length,0)
  state.mode = 'workspace-write'
  await capabilities()
  const real = await api.getApp('real')
  state.ambiguous = true
  await assert.rejects(real.typeText('只执行一次'), /OUTCOME_UNKNOWN/)
  assert.equal(state.ops.length,1)
  assert.equal(state.ops[0].screenId, 'real')
  state.changeScopeAt = state.reads + 2
  await assert.rejects(real.typeText('never sent'), /STALE_TARGET/)
  assert.equal(state.ops.length,1)
})

test('managed real-only permits exact display 0 actions with official consent, never virtual preparation', async t => {
  const {api,state,capabilities} = managedApp(t)
  state.withoutVirtual = true
  const caps = await capabilities()
  assert.equal(caps.android.screenId,'real')
  assert.deepEqual(caps.android.screens,['real'])
  await assert.rejects(api.getApp('virtual-1'),/APP_ACCESS_DENIED/)
  const target = await api.getApp('real')
  assert.equal(state.approved,1)
  assert.match(state.questions[0],/real screen/)
  const [row] = await target.getWindows()
  const window = await target.getWindow(row.windowId)
  await window.getAccessibilityTree()
  await window.invoke(ref)
  await window.getAccessibilityTree()
  await window.setValue(ref,'real-text')
  assert.match(await window.getAccessibilityTree(),/real-text/)
  assert.equal(state.preparations,0)
  assert.deepEqual(state.ops.map(op=>op.operation),['snapshot','click','snapshot','setText','snapshot'])
  assert.ok(state.ops.every(op=>op.screenId === 'real' && op.cuaRevision === '101' && op.cuaReader === 'a11y'))
  state.changeScopeAt = state.reads + 2
  await assert.rejects(window.invoke(ref),/ANDROID_REFUSED/)
  assert.equal(state.ops.length,5,'a preflight scope change cannot retarget an action')
  state.scope = 'real-only'
  await assert.rejects(window.getAccessibilityTree(),/HANDSHAKE_REQUIRED|STALE_TARGET/)
  assert.equal(state.ops.length,5)
})

test('all screens remain separately authorized, switch invalidates old handle, and discovery never allocates', async t => {
  const {api,state,capabilities} = managedApp(t)
  state.scope = 'all'
  state.withoutVirtual = true
  const caps = await capabilities()
  assert.deepEqual(caps.android.screens,['virtual-1','real'])
  assert.equal(state.preparations,0)
  const physical = await api.getApp('real')
  const [real] = await physical.getWindows()
  const realWindow = await physical.getWindow(real.windowId)
  await realWindow.getAccessibilityTree()
  assert.equal((await capabilities()).android.screenId,'real')
  assert.equal(state.preparations,0)
  const virtual = await api.getApp('virtual-1')
  assert.equal(state.preparations,1)
  assert.equal(state.notices,1, 'first-use acknowledgement is separate from either screen grant')
  assert.equal(state.approved,2)
  assert.match(state.questions[0],/real screen/)
  assert.match(state.questions[1],/virtual-1/)
  await assert.rejects(realWindow.invoke(ref),/STALE_TARGET|HANDSHAKE_REQUIRED/)
  const [row] = await virtual.getWindows()
  const window = await virtual.getWindow(row.windowId)
  await window.getAccessibilityTree()
  await window.invoke(ref)
  assert.deepEqual(state.ops.map(op=>op.screenId),['real','virtual-1','virtual-1'])
  await assert.rejects(api.getApp('virtual-2'),/APP_ACCESS_DENIED/)
  assert.equal(state.preparations,1)
})

for (const failure of ['incomplete', '2001-node']) {
  test(`switching from virtual to real: rejecting the ${failure} tree invalidates old refs until a fresh read`, async t => {
    const { api, state, select, capabilities, send } = managedApp(t)
    state.scope = 'all'
    const virtual = await select()
    await virtual.getAccessibilityTree()
    const real = await api.getApp('real')
    const [{ windowId }] = await real.getWindows()
    const win = await real.getWindow(windowId)
    const tree = (snapshotId, nodeCount = 1) => ({
      snapshotId, nodeCount, nodes: Array.from({ length: nodeCount }, (_, i) => ({
        ref: `e11:g21:s${snapshotId}:n${i + 1}`, role: 'button', clickable: true,
      })),
    })
    state.snapshot = tree('6')
    const [old] = JSON.parse(await win.getAccessibilityTree())
    assert.equal(old.invoke, true)
    state.snapshot = failure === 'incomplete'
      ? { ...tree('7'), complete: false, stopReason: 'time-budget' } : tree('7', 2001)
    // A failed read discards prior references. Reusing one must report a distinct error.
    await assert.rejects(win.getAccessibilityTree(), { code: 'ANDROID_TREE_UNAVAILABLE' })
    state.snapshot = tree('8')
    await assert.rejects(win.invoke(old.elementId), /Read getAccessibilityTree before using this surface/)
    // The helper cleared its cache. Check the provider independently with the previous binding.
    await assert.rejects(send({ method: 'invoke', params: {
      appHandle: windowId, windowId, snapshotId: '6', elementId: old.elementId,
    } }), { code: 'STALE_SNAPSHOT' })
    assert.equal((await capabilities()).android.screenId, 'real')
    const [fresh] = JSON.parse(await win.getAccessibilityTree())
    assert.equal(fresh.elementId, 'e11:g21:s8:n1')
    assert.deepEqual(await win.invoke(fresh.elementId), { dispatched: true })
    assert.deepEqual(state.ops.map(op => `${op.screenId}/${op.operation}`), [
      'virtual-1/snapshot', 'real/snapshot', 'real/snapshot', 'real/snapshot', 'real/click',
    ])
    assert.equal(state.ops.at(-1).args.ref, fresh.elementId)
    assert.equal(state.preparations, 0)
  })
}

test('managed real display rejects wrong IDs, inaccessible targets and missing physical screen without fallback', async t => {
  const {api,state,capabilities} = managedApp(t)
  state.real.displayId=2
  await assert.rejects(api.getApp('real'),/ANDROID_TARGET_UNAVAILABLE/)
  state.real.displayId=0
  state.realOps=[]
  const {android} = await capabilities()
  assert.equal(android.screenId, 'real')
  assert.equal(android.reader, null)
  assert.equal(android.treeRead, false)
  assert.equal(android.reason, 'ANDROID_TREE_UNAVAILABLE')
  await assert.rejects(api.getApp('real'), { code: 'ANDROID_TREE_UNAVAILABLE' })
  state.real=undefined
  await assert.rejects(api.getApp('real'),/ANDROID_REAL_SCREEN_MISSING/)
  state.scope='unknown'
  await assert.rejects(api.getCapabilities(),/ANDROID_SCOPE_UNAVAILABLE/)
  assert.equal(state.preparations,0)
  assert.equal(state.approved,0)
  assert.deepEqual(state.ops,[])
})

test('missing or ambiguous real target and reader loss during preflight invalidate the handle without dispatch', async t => {
  for (const editFacts of [
    facts => { facts.screens = [] },
    facts => { delete facts.screens[0].generation },
    facts => { facts.epoch = '' },
    facts => { facts.screens.push({...facts.screens[0]}) },
    facts => { facts.screens.push({...facts.screens[0],screenId:'virtual-1'}) },
    facts => { facts.channels.a11y.online = 'no' },
    facts => { facts.channels.a11y.displayOperations[0] = [] },
  ]) {
    const {api,state} = managedApp(t)
    state.withoutVirtual = true
    const app = await api.getApp('real')
    const [row] = await app.getWindows()
    const window = await app.getWindow(row.windowId)
    state.editAt = state.reads + 2
    state.editFacts = editFacts
    await assert.rejects(window.getAccessibilityTree(), { code: 'STALE_TARGET' })
    assert.equal(state.reads, state.editAt)
    await assert.rejects(window.getAccessibilityTree(), /HANDSHAKE_REQUIRED|STALE_TARGET/)
    assert.equal(state.reads, state.editAt, 'a stale handle must not look up the default screen')
    assert.deepEqual(state.ops,[])
    const selected = await api.getApp('real')
    const [next] = await selected.getWindows()
    await (await selected.getWindow(next.windowId)).getAccessibilityTree()
    assert.deepEqual(state.ops.map(r => r.screenId), ['real'])
  }
})

test('real screen shell-only node capabilities are measured on display 0; user refusal blocks the native call', async t => {
  const {api,state,capabilities} = managedApp(t,'Deny')
  state.a11yOnline='no'
  const ops = ['snapshot','click','setText','nodeText','screenshot']
  state.shizuku = {installed:'yes', running:'yes', granted:'yes', bound:'yes', functionalReady:'yes',
    serverUid:{kind:'shell2000'}, displaySupport:{state:'known', values:{0:true,2:true}},
    supportedOps:{state:'known',ops}, displayOperations:{2:ops,0:['snapshot']}}
  const read = await capabilities()
  assert.equal(read.android.reader,'shizuku')
  assert.equal(read.android.nodeClick,false)
  assert.equal(read.android.screenRecording,false)
  state.shizuku.displayOperations[0]=ops
  const full = await capabilities()
  assert.equal(full.android.nodeClick,true)
  assert.equal(full.android.screenRecording,true)
  await assert.rejects(api.getApp('real'),/APP_ACCESS_DENIED/)
  assert.equal(state.approved,1)
  assert.deepEqual(state.ops,[])
})

test('real Harness tool and native bridge with a fixture socket client: inspect, invoke, replace and observe', async t => {
  const { api, state, select } = app(t)
  const caps = await api.getCapabilities()
  assert.equal(caps.platform, 'android')
  assert.equal(caps.systemInput, false)
  assert.equal(caps.permissions.screenRecording, false)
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

test('opt-in click timing observes both reads, the existing native receipt and tool return', async t => {
  const rows = []
  t.mock.method(console, 'info', line => rows.push(JSON.parse(line.split('DSH_CUA_TIMING ')[1])))
  const { state, select } = app(t, 'Allow for this session', true)
  const window = await select()
  await window.getAccessibilityTree()
  rows.length = 0
  const reads = state.reads
  await window.invoke(ref)
  assert.equal(state.reads, reads + 2)
  const click = state.ops.find(op => op.operation === 'click')
  assert.ok(click)
  assert.deepEqual(rows.map(row => row.phase), [
    'tool-entry-authorization', 'first-capabilities', 'bridge-preflight', 'dispatch-receipt', 'tool-return',
  ])
  assert.equal(new Set(rows.map(row => row.testId)).size, 1)
  assert.equal(rows[3].nativeCallId, click.callId)
  assert.ok(rows.every(row => Number.isFinite(row.atMs) && Number.isFinite(row.ms) && row.ms >= 0))
  for (const row of rows) assert.ok(Object.keys(row).every(key =>
    ['testId', 'nativeCallId', 'phase', 'atMs', 'ms'].includes(key)))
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
  state.available = ['click', 'setText']
  await assert.rejects(api.getCapabilities(), /ACCESSIBILITY_UNAVAILABLE/)
  assert.equal(state.ops.length, 0)
  assert.equal(state.approved, 0)
})

function shellTree() {
  const ops = ['snapshot', 'click', 'setText', 'screenshot']
  return { installed: 'yes', running: 'yes', granted: 'yes', bound: 'yes', functionalReady: 'yes',
    serverUid: { kind: 'shell2000' }, supportedOps: { state: 'known', ops },
    displaySupport: { state: 'known', values: { 2: true } }, displayOperations: { 2: ops } }
}

test('A11y can expose a partially actionable tree rather than require all three operations', async t => {
  const { state, select } = app(t)
  state.available = ['snapshot', 'setText']
  const win = await select()
  const [row] = JSON.parse(await win.getAccessibilityTree())
  assert.equal(row.invoke, false)
  assert.equal(row.setValue, true)
  await assert.rejects(win.invoke(ref), /STALE_SNAPSHOT/)
  await win.setValue(ref, 'only text')
  assert.deepEqual(state.ops.map(row => row.operation), ['snapshot', 'setText'])
})

test('verified virtual Shizuku tree works read-only, with normal Harness session approval', async t => {
  const { state, select, api } = app(t)
  state.a11yOnline = 'no'
  state.shizuku = shellTree()
  assert.equal((await api.getCapabilities()).permissions.screenRecording, false)
  const win = await select()
  assert.equal(state.approved, 1)
  const [row] = JSON.parse(await win.getAccessibilityTree())
  assert.equal(row.elementId, ref)
  assert.equal(row.invoke, false)
  assert.equal(row.setValue, false)
  await assert.rejects(win.invoke(ref), /STALE_SNAPSHOT/)
  await assert.rejects(win.setValue(ref, 'no'), /STALE_SNAPSHOT/)
  assert.deepEqual(state.ops.map(row => row.operation), ['snapshot'])
})

test('neither grants, global/other-display support, uid 0 nor unknown A11y admit a shell tree', async t => {
  const { state, api } = app(t)
  state.a11yOnline = 'no'
  for (const patch of [null, { functionalReady: 'unknown' }, { granted: 'no' }, { serverUid: { kind: 'root0' } },
    { supportedOps: { state: 'unknown' } }, { displaySupport: { state: 'unknown' } },
    { displayOperations: { 2: ['click', 'screenshot'], 3: ['snapshot'] } }]) {
    state.shizuku = patch && { ...shellTree(), ...patch }
    await assert.rejects(api.getCapabilities(), /ACCESSIBILITY_UNAVAILABLE/)
  }
  state.a11yOnline = 'unknown'; state.shizuku = shellTree()
  await assert.rejects(api.getCapabilities(), /ACCESSIBILITY_UNAVAILABLE/)
  assert.equal(state.approved, 0)
  assert.equal(state.ops.length, 0)
})

test('observed loss invalidates a handle; reconnect requires a fresh handshake and selection', async t => {
  const { state, select, api } = app(t)
  const win = await select()
  await win.getAccessibilityTree()
  state.a11yOnline = 'no'
  await assert.rejects(win.invoke(ref), /ACCESSIBILITY_UNAVAILABLE/)
  state.a11yOnline = 'yes'
  await api.getCapabilities()
  await assert.rejects(win.invoke(ref), /STALE_TARGET/)
  assert.deepEqual(state.ops.map(row => row.operation), ['snapshot'])
  const replacement = await select()
  await replacement.getAccessibilityTree()
})

test('a changed policy revision between capability samples refuses before the native dispatch', async t => {
  const { state, select } = app(t)
  const win = await select()
  await win.getAccessibilityTree()
  state.bumpAt = state.reads + 2
  await assert.rejects(win.invoke(ref), /ANDROID_REFUSED/)
  await assert.rejects(win.invoke(ref), /STALE_TARGET/)
  assert.deepEqual(state.ops.map(row => row.operation), ['snapshot'])
})

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function makePng() {
  function chunk(tag, payload) {
    const data = Buffer.alloc(payload.length + 12)
    data.writeUInt32BE(payload.length)
    data.write(tag, 4)
    payload.copy(data, 8)
    data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4)
    return data
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(360)
  header.writeUInt32BE(800, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(800 * (1 + 360 * 3)))), chunk('IEND', Buffer.alloc(0))])
}

async function setupShot(t, { supported = true, modal = true, resized = false, lifecycle, real = false } = {}) {
  const { state, session, ctx, send, api, tool } = real ? managedApp(t) : app(t, undefined, false, lifecycle)
  if (supported) state.available.push('screenshot')
  session.requestHeader = () => ({ config: { provider: 'fixture', model: 'vision' } })
  ctx.provide('llm', {
    async resolveModelInfo() { return { inputModalities: modal ? ['image'] : ['text'] } },
    imageRequestTarget() { return {} },
  })
  const ref = { id: 'original', mediaType: 'image/png', width: 360, height: 800 }
  const saved = []
  ctx.provide('attachments', {
    isAttachmentError() { return false },
    async saveImages(images) {
      assert.equal(images.length, 1)
      assert.equal(images[0].mediaType, 'image/png')
      assert.deepEqual(Buffer.from(images[0].data), state.nativeBytes ?? makePng())
      saved.push(images[0])
      return [ref]
    },
    async readImageRequest(image) {
      assert.equal(image.id, ref.id)
      if (resized) return { width: 180, height: 400, data: Buffer.from('normalized'), mediaType: 'image/jpeg' }
      return { ...ref, data: saved[0].data }
    },
    async saveImage(image) {
      saved.push(image)
      return { id: 'normalized', mediaType: image.mediaType, width: 180, height: 400 }
    },
  })
  const caps = await api.getCapabilities()
  assert.equal(caps.permissions.screenRecording, supported)
  assert.equal(caps.methods.includes('screenshot'), true)
  const { appHandle } = await send({ method: 'getApp', params: { selector: real ? 'real' : screenId } })
  const [window] = await send({ method: 'listWindows', params: { appHandle } })
  const request = { method: 'screenshot', params: { appHandle, windowId: window.windowId } }
  return { state, saved, capture: () => send(request), render: result => tool.output.render(request, result) }
}

test('managed real screen PNG uses display 0 only and reaches the official image store once', async t => {
  const {capture,saved,state} = await setupShot(t,{real:true})
  const result = await capture()
  assert.equal(result.data, makePng().toString('base64'))
  assert.equal(saved.length,1)
  assert.deepEqual(state.ops.map(op=>[op.screenId,op.operation]),[['real','screenshot']])
})

test('official screenshot admission and tool renderer share one authorized PNG', async t => {
  const { capture, render, saved, state } = await setupShot(t)
  const result = await capture()
  assert.equal(result.coordinateSpace, 'screenshot-pixels')
  assert.equal(result.data, makePng().toString('base64'))
  assert.equal(saved.length, 1)
  assert.equal(state.ops.length, 1)
  const [metadata, preview] = render(result)
  assert.equal(metadata.text.includes(result.data), false)
  assert.deepEqual(preview, { type: 'image', attachment: result.attachment })
})

test('official model normalization returns its own final dimensions and one rendered attachment', async t => {
  const { capture, render, saved, state } = await setupShot(t, { resized: true })
  const result = await capture()
  assert.equal(saved.length, 2)
  assert.equal(state.ops.length, 1)
  assert.equal(result.pixelWidth, 180)
  assert.equal(result.pixelHeight, 400)
  assert.equal(result.mimeType, 'image/jpeg')
  assert.equal(render(result)[1].attachment.id, 'normalized')
})

test('missing capture permission or vision modality never dispatches', async t => {
  for (const flags of [{ supported: false }, { modal: false }]) {
    const { capture, saved, state } = await setupShot(t, flags)
    await assert.rejects(capture(), /SCREENSHOT_UNAVAILABLE|MODEL_DOES_NOT_SUPPORT_IMAGES|declare image input/)
    assert.equal(state.ops.length, 0)
    assert.equal(saved.length, 0)
  }
})

test('recreation during capture or oversize refuses delivery and never recaptures', async t => {
  for (const mode of ['recreate', 'oversize']) {
    const { capture, saved, state } = await setupShot(t)
    if (mode === 'recreate') state.rotateAt = state.reads + 3
    else state.tooLarge = true
    await assert.rejects(capture(), /STALE_TARGET|ANDROID_IMAGE_TOO_LARGE/)
    assert.equal(state.ops.length, 1)
    assert.equal(saved.length, 0)
  }
})

test('image receipt, data, region and digest are bound before image admission', async t => {
  const { capture, saved, state } = await setupShot(t)
  for (const edit of [
    r => { r.image.data = 'AAAA' },
    r => { r.image.region.x2-- },
    r => { r.image.sha256 = r.data.image.sha256 = 'a'.repeat(64) },
    r => { r.image.pixelHeight = r.data.image.pixelHeight = 4 },
    r => { r.image.mediaType = r.data.image.mediaType = 'image/jpeg' },
    r => { r.replayed = true },
    r => {
      const bytes = Buffer.from(r.image.data, 'base64')
      bytes[30] ^= 1 // corrupt CRC but synchronize both outer hashes
      r.image.data = bytes.toString('base64')
      r.image.sha256 = r.data.image.sha256 = digest(bytes)
      r.image.imageId = r.data.image.imageId = digest([r.callId, '11', '21', r.image.sha256].join(':'))
    },
  ]) {
    state.edit = edit
    await assert.rejects(capture(), /ANDROID_IMAGE_INVALID/)
  }
  assert.equal(saved.length, 0)
  assert.equal(state.ops.length, 7)
})

test('native Rust RGB and cache receipt round-trip through the Harness provider', {
  skip: process.env.CUA_NATIVE_FIXTURE !== '1',
}, async t => {
  const { capture, render, saved, state } = await setupShot(t)
  state.nativeFixture = true
  const result = await capture()
  assert.equal(state.ops.length, 1)
  assert.equal(saved.length, 1)
  assert.equal(result.data, state.nativeBytes.toString('base64'))
  assert.equal(render(result)[1].attachment.id, 'original')
})

test('managed capture revoked in flight never enters the official attachment store or retries', async t => {
  const lease={active:true, allowed:true, async check(){return this.allowed}}
  const {capture,saved,state}=await setupShot(t,{lifecycle:lease})
  state.edit=()=>{lease.allowed=false}
  await assert.rejects(capture(),/ANDROID_DELIVERY_REVOKED/)
  assert.equal(saved.length,0)
  assert.equal(state.ops.length,1)
})
