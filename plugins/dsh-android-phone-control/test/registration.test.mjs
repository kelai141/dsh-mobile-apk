import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerPhoneControlTools } from '../lib/index.js'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

function harness(nativeControlExecute) {
  const registrations = []
  const conditions = new Map()
  const calls = []
  const session = { id: 'test-session' }
  const signal = new AbortController().signal
  const ctx = {
    androidPrivilege: {
      async nativeControlCapabilities(...args) {
        calls.push(['capabilities', ...args])
        return { ok: true, code: 'capabilities', scope: 'virtual-only',
          screens: [{ screenId: 'virtual-1', width: 600 }], diagnostic: 'private' }
      },
      async nativeControlExecute(...args) {
        calls.push(args)
        return nativeControlExecute(...args)
      },
      execAdbShell() { assert.fail('legacy shell executed') },
      controlExec() { assert.fail('legacy control queue executed') },
    },
    tools: { register(tool, options) { registrations.push(tool); conditions.set(tool.name, options?.when) } },
  }
  registerPhoneControlTools(ctx, ctx.androidPrivilege)
  const exec = { agent: { session }, signal }
  const execute = async (name, args) => {
    const tool = registrations.find(tool => tool.name === name)
    const result = await tool.execute(args, exec)
    assert.deepEqual(validateJsonSchemaValue(tool.output.schema, result, 'value') ?? [], [])
    assert.ok((validateJsonSchemaValue(tool.output.schema, {...result, undeclaredLegacyRoute: 'adb'}, 'value') ?? []).length > 0)
    return result
  }
  return { registrations, conditions, calls, session, signal, execute, bridge: ctx.androidPrivilege }
}

test('DSH 注册一套手机工具，输入只转发一次原生 setText 并回传失败事实', async () => {
  const h = harness(async (_op, screenId) => ({
    ok: false, code: 'stale-snapshot', executed: 'no', screenId, diagnostic: 'not for the model',
  }))
  const names = h.registrations.map(tool => tool.name)
  assert.ok(!names.some(name => /cuaStatus|cua_status|cuaPrepareVirtual|cua_prepare_virtual/i.test(name)))
  assert.equal(names.length, new Set(names).size)
  assert.deepEqual(names.filter(name => name.includes('input')), ['android_ui_input'])
  assert.ok(!names.includes('android_act_input'))
  const environment = h.registrations.find(tool => tool.name === 'android_env_prepare')
  assert.ok(environment)
  assert.deepEqual(Object.keys(environment.parameters.properties), ['restore'])
  assert.equal(typeof h.conditions.get('android_env_prepare'), 'function')
  const input = { ref: 'native-ref', text: '中文和表情🙂', clear: false }
  const result = await h.execute('android_ui_input', { screenId: 'virtual-1', ...input })
  assert.deepEqual(h.calls, [['setText', 'virtual-1', input, h.session, h.signal]])
  assert.deepEqual(result, { ok: false, code: 'stale-snapshot', executed: 'no', screenId: 'virtual-1' })
})

test('屏幕与节点观察使用宿主回执，不推断权限或改写节点引用', async () => {
  const tree = { nodes: [{ ref: 'native-ref', editable: true }] }
  const h = harness(async (_op, screenId) => ({ ok: true, code: 'snapshot', executed: 'yes', screenId, tree }))
  assert.deepEqual(await h.execute('android_screen_list', {}), {
    ok: true, code: 'capabilities', scope: 'virtual-only', screens: [{ screenId: 'virtual-1', width: 600 }],
  })
  assert.deepEqual(await h.execute('android_ui_dump', { screenId: 'virtual-1' }), {
    ok: true, code: 'snapshot', executed: 'yes', screenId: 'virtual-1', tree,
  })
  assert.deepEqual(h.calls, [
    ['capabilities', h.session, h.signal], ['snapshot', 'virtual-1', {}, h.session, h.signal],
  ])
})

test('缺少原生桥时不会注册任何工具', () => {
  assert.throws(() => registerPhoneControlTools({ tools: { register() { assert.fail('tool registered without native bridge') } } }, undefined), /native shell bridge/)
})

test('自有页面引用复用唯一输入工具，失败命令仍保留已执行的 stderr', async () => {
  const h = harness(async () => ({ok: false, code: 'shell-completed', executed: 'yes',
    data: {stdout: '', stderr: 'missing file', exitCode: 1}}))
  const result = await h.execute('android_ui_input', {screenId: 'app', ref: 'wabc123_7', text: '中文', clear: true})
  assert.deepEqual(h.calls, [['webAction', '', {action: 'setText', ref: 'wabc123_7', text: '中文', clear: true}, h.session, h.signal]])
  assert.equal(result.data.stderr, 'missing file')
  assert.equal(result.executed, 'yes')
})

test('status shows candidate routes and counts without attaching native diagnostics', async () => {
  const h = harness(async () => assert.fail('capabilities must not probe by executing'))
  const ledger = { count: 3, limit: 65536, workingCount: 2, workingLimit: 512, byteLimit: 1048576, retireCompleted: true, byPhase: { unknown: 1, prepared: 2 },
    byOperation: { shExec: 2, private: 1 }, command: 'private' }
  h.bridge.nativeControlCapabilities = async () => ({ ok: true, code: 'capabilities', ledger,
    availability: { kind: 'policy-snapshot', observedAtMs: 123, webViewHost: 'background',
      plannedBackends: { snapshot: ['shizuku', 'private'], private: ['shizuku'] } } })
  const { diagnostics } = await h.execute('android_privilege_status', {})
  assert.deepEqual(diagnostics.plannedBackends, { snapshot: ['shizuku'] })
  assert.equal(diagnostics.webViewHost, 'background')
  assert.equal(diagnostics.ledger.byOperation.shExec, 2)
  assert.equal(diagnostics.ledger.other, 1)
  assert.equal(diagnostics.ledger.workingCount, 2)
  assert.equal(diagnostics.ledger.workingLimit, 512)
  assert.equal(diagnostics.ledger.byteLimit, 1048576)
  assert.ok(!JSON.stringify(diagnostics).includes('private'))
  const full = harness(async () => ({ ok: false, code: 'capacity-exhausted', executed: 'unknown', ledger }))
  const response = await full.execute('android_shell_exec', { command: 'true' })
  assert.equal(response.diagnostics.ledger.byPhase.unknown, 1)
  assert.ok(!JSON.stringify(response).includes('private'))
})

test('capacity errors show the byte reserve without forwarding unrelated fields', async () => {
  for (const reservedBytes of [0, 43008, -1]) {
    const ledger = { count: 20, limit: 65536, retireCompleted: true, snapshotBytes: 8192, reservedBytes, payload: 'private' }
    const h = harness(async () => ({ ok: false, code: 'capacity-exhausted', executed: 'unknown', ledger }))
    const result = await h.execute('android_shell_exec', { command: 'true' })
    assert.equal(result.diagnostics.ledger.reservedBytes, reservedBytes < 0 ? undefined : reservedBytes)
    assert.equal(result.diagnostics.ledger.snapshotBytes, reservedBytes < 0 ? undefined : 8192)
    assert.equal(result.diagnostics.hint.includes('当前没有已预留'), reservedBytes === 0)
    assert.ok(!JSON.stringify(result).includes('private'))
    assert.equal(h.calls.length, 1)
  }
})

test('uncertain requests report the blocking UUID but do not dispatch another call', async () => {
  for (const callId of ['00000000-0000-4000-8000-000000000001', 'private']) {
    const h = harness(async () => ({ ok: false, code: 'operation-unknown', executed: 'unknown',
      ledger: { count: 512, limit: 65536, workingCount: 0, workingLimit: 512, byteLimit: 1048576,
        byPhase: { unknown: 512 }, retireCompleted: true, snapshotBytes: 1, reservedBytes: 0, private: true },
      blockingCall: { callId, operation: 'shExec', admittedAtMs: 123, args: 'private',
        cause: callId === 'private' ? 'private' : 'restart' }, detail: 'private' }))
    const response = await h.execute('android_shell_exec', { command: 'true' })
    assert.equal(response.diagnostics.ledger.workingCount, 0)
    assert.equal(response.diagnostics.ledger.byPhase.unknown, 512)
    assert.ok(!('reservedBytes' in response.diagnostics.ledger))
    assert.equal(response.diagnostics.blockingCallId, callId === 'private' ? undefined : callId)
    assert.equal(response.diagnostics.reason, callId === 'private' ? undefined : '进程重启时没有拿到确定结果。')
    assert.equal(response.diagnostics.admittedAtMs, 123)
    assert.equal(response.diagnostics.operation, 'shExec')
    assert.equal(response.executed, 'unknown')
    assert.equal(h.calls.length, 1)
    assert.ok(!JSON.stringify(response).includes('private'))
  }
})

test('按键复用唯一输入工具，反向滑动原样交给原生目标', async () => {
  const h = harness(async (_op, screenId) => ({ok: true, code: 'accepted', executed: 'yes', screenId}))
  await h.execute('android_ui_input', {screenId: 'virtual-1', key: 'enter'})
  await h.execute('android_ui_swipe', {screenId: 'real', x1: 900, y1: 600, x2: 100, y2: 90, durationMs: 500})
  assert.deepEqual(h.calls, [
    ['keyEvent', 'virtual-1', {key: 'enter'}, h.session, h.signal],
    ['swipe', 'real', {x1: 900, y1: 600, x2: 100, y2: 90, durationMs: 500}, h.session, h.signal],
  ])
  assert.deepEqual(h.registrations.filter(tool => tool.name.includes('input')).map(tool => tool.name), ['android_ui_input'])
})

test('Root、Shizuku 与应用 shell 各自依赖原生公布的能力', async () => {
  const h = harness(async () => ({ok: true, code: 'shell-completed', executed: 'yes'}))
  let operations = ['shExec']
  h.bridge.nativeControlCapabilities = async () => ({ok: true, operations})
  const available = async () => {
    const step = {agent: {session: h.session}, signal: h.signal}
    return Promise.all(['android_shell_exec', 'android_root_exec', 'android_termux_channel_exec']
      .map(name => h.conditions.get(name)(step)))
  }
  assert.deepEqual(await available(), [true, false, false])
  operations = ['rootExec', 'termuxExec']
  assert.deepEqual(await available(), [false, true, true])
  await h.execute('android_root_exec', {command: 'id'})
  assert.deepEqual(h.calls[0], ['rootExec', '', {command: 'id'}, h.session, h.signal])
  assert.deepEqual(h.registrations.filter(tool => tool.name.includes('input')).map(tool => tool.name), ['android_ui_input'])
})

test('专属工具按每轮原生能力动态进入模型列表，撤权后下一轮消失', async () => {
  const h = harness(async () => assert.fail('visibility must not execute'))
  let operations = ['vdCreate', 'vdDestroy', 'vdInfo', 'vdLaunchApp']
  let queries = 0
  h.bridge.nativeControlCapabilities = async () => {
    queries++
    return { ok: true, operations }
  }
  const visible = async () => {
    const step = { agent: { session: h.session }, signal: h.signal }
    const result = []
    for (const tool of h.registrations) {
      const condition = h.conditions.get(tool.name)
      if (!condition || await condition(step)) result.push(tool.name)
    }
    return result
  }
  assert.ok((await visible()).includes('android_vdisplay_create'))
  assert.equal(queries, 1)
  operations = []
  const after = await visible()
  assert.equal(queries, 2)
  assert.ok(!after.includes('android_vdisplay_create') && !after.includes('android_app_launch'))
  assert.deepEqual(after.filter(name => name.includes('input')), ['android_ui_input'])
  assert.deepEqual(h.calls, [])
})

test('receipt diagnostics expose only known invariant names, not native error text or payloads', async () => {
  for (const [native, reason] of [
    ['receipt-screen-id-invalid', 'receipt-screen-id-invalid'],
    ['receipt-data-too-large', 'receipt-data-too-large'],
    ['receipt-ok-without-executed', 'receipt-ok-without-executed'],
    ['overlong-private-value'.repeat(1000), 'receipt-schema'],
    [undefined, 'receipt-schema'],
  ]) {
    const h = harness(async () => ({ ok: false, code: 'invalid-receipt', executed: 'unknown',
      detail: native, diagnostic: 'private', data: { stdout: 'private' } }))
    const result = await h.execute('android_web_dump', {})
    assert.equal(result.code, 'invalid-receipt')
    assert.equal(result.reason, reason)
    assert.ok(result.detail.length > 0 && result.detail.length <= 150)
    assert.equal(JSON.stringify(result).includes('private'), false)
    assert.equal(result.executed, 'unknown')
    assert.equal(result.screenId, null)
  }
})

test('missing WebView gives a bounded reason for both shared tools, not a shell failure', async () => {
  const h = harness(async op => ({ ok: false, code: op === 'shExec' ? 'shell-command-denied' : 'webview-unavailable',
    executed: 'no', detail: 'private' }))
  for (const result of [await h.execute('android_web_dump', {}),
    await h.execute('android_ui_click', { screenId: 'app', ref: 'wabc123_1' })]) {
    assert.equal(result.reason, 'webview-unavailable')
    assert.ok(!result.detail.includes('private'))
  }
  const shell = await h.execute('android_shell_exec', { command: 'true' })
  assert.equal(shell.code, 'shell-command-denied')
  assert.ok(!Object.hasOwn(shell, 'detail'))
})

test('宿主工具列表按 Agent 隔离；撤权后旧定义也不能向原生端下发操作', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { ToolRuntime } = await import('@deepseek-ai/dsh-tools')
  const { createPhoneControlBridge } = await import('../lib/native-bridge.js')
  const pipeline = await import('@deepseek-ai/dsh-tools/pipeline')
  const ctx = new Context()
  const agent = { session: { id: 'active' } }
  const other = { session: { id: 'other' } }
  const signal = new AbortController().signal
  const name = 'android_vdisplay_status'
  let mode = 'workspace-write'
  let operations = ['vdInfo']
  let reads = 0
  let actions = 0
  let hold
  const client = {
    async capabilities() {
      reads++
      const response = { ok: true, epoch: '1', operations }
      if (hold) await hold
      return { ok: true, response }
    },
    async execute() {
      actions++
      return { ok: true, response: { ok: true, executed: 'yes' } }
    },
  }
  ctx.provide('agents', { list: () => [agent, other] })
  ctx.provide('sessions', { get: id => id === 'active' ? agent.session : other.session })
  ctx.provide('sandboxPolicy', { resolve: ({session}) => ({ mode: session === agent.session ? mode : 'workspace-write' }) })
  ctx.provide('systemPrompt', { tools() {} })
  const tools = new ToolRuntime(ctx)
  const modern = typeof tools.setRoot === 'function'
  if (modern) tools.setRoot(new pipeline.NativeToolRegistry())
  try {
    registerPhoneControlTools(ctx, createPhoneControlBridge(ctx, { client }))
    const visible = async agent => {
      if (modern) {
        await ctx.serial('agent/created', { agent, signal })
        return pipeline.ToolStep.capture(tools, agent).declarations.find(t => t.name === name)
      }
      const step = await tools.resolve({ agent, signal })
      try { return tools.executable(name, agent, step) } finally { step.dispose() }
    }
    assert.equal(await visible(agent), undefined)
    assert.equal(reads, 0)
    mode = 'danger-full-access'
    const active = await visible(agent)
    assert.equal(active.name, name)
    assert.equal(reads, 1)
    assert.equal(await visible(other), undefined)
    const snapshot = modern && pipeline.ToolStep.capture(tools, agent)
    const executeStep = async () => {
      const batch = await tools.execute({
        agent, signal, toolStep: snapshot,
        calls: [{ type: 'tool-call', id: 'observe', name, arguments: '{"screenId":"virtual-1"}' }],
      })
      return batch.results[0].result
    }
    const call = () => active.execute({ screenId: 'virtual-1' }, { agent, signal })
    assert.equal((modern ? (await executeStep()).value : await call()).executed, 'yes')
    operations = []
    assert.equal((await call()).executed, 'no')
    assert.equal(await visible(agent), undefined)
    operations = ['vdInfo']
    if (modern) {
      assert.equal((await executeStep()).isError, true)
      await ctx.waterfall('agent/pre-step', { agent, signal }, async () => ({ kind: 'enter' }))
      assert.equal(tools.get(name, agent), active)
      let release
      hold = new Promise(resolve => { release = resolve })
      const previous = ctx.serial('agent/created', { agent, signal })
      await new Promise(resolve => setImmediate(resolve))
      mode = 'workspace-write'
      ctx.emit('session/event', agent.session, { type: 'sandbox/mode' })
      assert.equal(tools.get(name, agent), undefined)
      release()
      await previous
      assert.equal(tools.get(name, agent), undefined)
    } else mode = 'workspace-write'
    assert.equal((await call()).executed, 'no')
    assert.equal((await active.execute({ screenId: 'virtual-1' }, { signal })).executed, 'no')
    assert.equal(actions, 1)
  } finally {
    await ctx.fiber.dispose()
  }
})
