import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { PassThrough, Writable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { apply, Config, CuaConfig, installCua } from '@deepseek-ai/dsh-cua'
import { NativeScreenshotResult } from '@deepseek-ai/dsh-cua/protocol'
import { createCuaApi } from '@deepseek-ai/dsh-cua/api'
import { registerPhoneControlTools } from '../../plugins/dsh-android-phone-control/lib/index.js'

const capabilities = {
  platform: 'android', permissions: { accessibility: true, screenRecording: true },
  appLevelAccessibility: false, systemInput: false, keyboard: ['window'],
  sessionLocked: null, coordinateSpace: 'screenshot-pixels', browser: false,
  methods: ['getCapabilities', 'getApp', 'listWindows', 'getState', 'click', 'typeText', 'screenshot'],
}

// Real Cordis + official provider lifecycle. Only the host registries and JSONL peer are fixtures.
async function mount(enabled = true) {
  const ctx = new Context()
  const agent = { ctx, id: 'fixture', session: { id: 'fixture' } }
  ctx.provide('agents', new Map([[agent.id, agent]]))
  const providers = new Set(), tools = new Map()
  ctx.provide('computerUse', { register(name) { providers.add(name); return () => providers.delete(name) } })
  ctx.provide('tools', { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } })
  ctx.provide('systemPrompt', { getSectionOrder: () => 1, section: () => () => {} })
  const settings = Config({ enabled })
  apply(ctx, settings)
  if (!enabled) {
    assert.equal(ctx.get('cuaEnabled'), true, 'RC2 marker exists even when disabled')
    assert.equal(settings.enabled.get(), false)
    assert.equal(tools.has('cua'), false)
    await ctx.fiber.dispose()
    throw Error('official CUA disabled')
  }
  if (!settings.enabled.get() || ctx.get('cuaEnabled') !== true) throw Error('official CUA disabled')
  installCua(ctx, CuaConfig({ agentPreset: false, blockSystemInput: true }), {
    helperPath: 'fixture:memory', capabilities, getGuidance: () => 'Fixture only.',
    permissionParameters: () => ({}),
    createChannel() {
      const stdout = new PassThrough()
      const done = Promise.withResolvers()
      const stdin = new Writable({ write(bytes, _, cb) {
        const { id, method } = JSON.parse(bytes)
        const reply = method === 'getCapabilities' ? { result: capabilities }
          : { error: { code: 'UNSUPPORTED', message: 'Registration probe only' } }
        stdout.write(JSON.stringify({ id, ...reply }) + '\n')
        cb()
      } })
      return { stdout, stdin, done: done.promise, close: done.resolve, waitForClose: () => done.promise }
    },
  })
  assert.ok(ctx.get('cuaAccess'))
  assert.ok(providers.has('dsh-cua'))
  const probe = createCuaApi(request => tools.get('cua').execute(request, {
    agent, signal: new AbortController().signal,
  }))
  assert.deepEqual(await probe.getCapabilities(), capabilities)
  return { check() {
    assert.ok(settings.enabled.get() && ctx.get('cuaEnabled') && tools.has('cua') && providers.has('dsh-cua') && ctx.get('cuaAccess'))
  }, close: () => ctx.fiber.dispose() }
}

test('official plugin, provider, tool and JSONL capability handshake; disabled rejects', async () => {
  await assert.rejects(mount(false), /disabled/)
  const host = await mount()
  host.check()
  await host.close()
})

// Reuse the plugin's valid 2x3 JPEG. No private device, files, shell or network.
const jpeg = readFileSync(new URL('../../plugins/dsh-android-phone-control/test/native-image-delivery.test.mjs', import.meta.url), 'utf8')
  .match(/const JPEG_BASE64 = '([^']+)'/)[1]
const bytes = Buffer.from(jpeg, 'base64')
const digest = createHash('sha256').update(bytes).digest('hex')
const screenId = 'virtual-1'
const session = { id: 'test-session' }
const execution = { agent: { session, options: { provider: 'p', model: 'm' } }, signal: new AbortController().signal }

function fixture() {
  const state = {
    allowed: true, epoch: 1, generation: 1, width: 2, height: 3,
    focused: false, text: '', ambiguous: false, writes: 0, saves: 0, ops: [],
  }
  const tools = new Map()
  const services = {
    llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
    attachments: {
      imageLimits: { mediaTypes: ['image/jpeg'], maxImageBytes: 1048576 },
      async saveImage({ data, mediaType }) {
        assert.equal(mediaType, 'image/jpeg')
        assert.deepEqual(Buffer.from(data.buffer, data.byteOffset, data.length), bytes)
        state.saves++
        return { attachmentId: 'fixture-' + state.saves, mediaType, bytes: data.length, width: 2, height: 3 }
      },
    },
  }
  const bridge = {
    async nativeControlCapabilities() { return { ok: state.allowed, scope: 'virtual-only', screens: state.allowed ? [{screenId}] : [] } },
    async nativeControlExecute(op, target, args, owner, signal) {
      assert.equal(owner, session)
      signal.throwIfAborted()
      state.ops.push(op)
      const accept = { ok: true, executed: 'yes', screenId, code: op }
      const refuse = (code, executed = 'no') => ({ ok: false, executed, screenId, code })
      if (!state.allowed || target !== screenId) return refuse('scope-denied')
      if (op === 'snapshot') return { ...accept, tree: { nodes: [{ ref: 'input', focused: state.focused, text: state.text }] } }
      if (op === 'screenshot') return { ...accept, image: {
        imageId: 'a'.repeat(64), sha256: digest, mediaType: 'image/jpeg', data: jpeg, bytes: bytes.length,
        screenId, epoch: String(state.epoch), generation: String(state.generation),
        width: 2, height: 3, region: { x1: 0, y1: 0, x2: 2, y2: 3 },
      } }
      if (op === 'click') {
        if (!Number.isInteger(args.x) || !Number.isInteger(args.y) || args.x < 0 || args.y < 0 ||
            args.x >= state.width || args.y >= state.height) return refuse('bounds')
        state.focused = true
      } else if (op === 'setText') {
        if (!state.focused || args.ref !== 'input' || args.clear !== false) return refuse('focus')
        state.text += args.text
      } else assert.fail(op)
      state.writes++
      return state.ambiguous ? refuse('outcome-unknown', 'unknown') : accept
    },
  }
  registerPhoneControlTools({ tools: { register(t) { tools.set(t.name, t) } }, get: name => services[name] }, bridge)
  async function run(name, args = {}) {
    const result = await tools.get('android_' + name).execute({ screenId, ...args }, execution)
    if (!result.ok) throw Error(result.error?.code ?? result.code)
    return result
  }
  const dump = async () => (await run('ui_dump')).tree.nodes[0]
  const legacy = {
    capture: async () => (await run('screenshot')).image,
    click: (x, y) => run('ui_click', { x, y }),
    async type(text) {
      const node = await dump()
      if (!node.focused) throw Error('focus')
      return run('ui_input', { text, ref: node.ref, clear: false })
    },
    observe: async () => (await dump()).text,
  }
  return { state, legacy }
}

// Object binding experiment, NOT the official provider's desktop image admission path.
// The virtual target is leased per fixture; never map an old handle to a new display.
async function bind(host, { state, legacy }) {
  const lease = () => [state.epoch, state.generation, state.width, state.height].join(':')
  const appHandle = 'test-app', windowId = lease()
  const windows = [{ windowId, title: 'Test', appName: 'Test', isOnScreen: true, onCurrentSpace: null,
    bounds: { x: 0, y: 0, width: state.width, height: state.height } }]
  let observed = false
  const api = createCuaApi(async ({ method, params: p }) => {
    host.check()
    if (!state.allowed) throw Error('scope-denied')
    if (lease() !== windowId) throw Error('stale-target')
    if (method === 'getCapabilities') return capabilities
    if (method === 'getApp' && p.selector === 'Test') return { appHandle, running: true, name: 'Test' }
    if (p.appHandle !== appHandle) throw Error('scope-denied')
    if (method === 'listWindows') return windows
    if (p.windowId !== windowId) throw Error('wrong-target')
    if (method === 'screenshot') {
      const image = await legacy.capture()
      if (lease() !== windowId || image.width !== state.width || image.height !== state.height) throw Error('stale-target')
      observed = true
      return { ...image, path: 'fixture:' + image.attachmentId }
    }
    if (method === 'getState') return { appHandle, windowId, windows, snapshotId: 'snapshot',
      truncated: false, tree: await legacy.observe() }
    if (!observed) throw Error('capture-required')
    if (method === 'click' && p.mouseButton === 'left' && p.clickCount === 1 &&
        p.relative === undefined && p.modifiers === undefined && p.holdMs === undefined && p.elementId === undefined) {
      await legacy.click(p.x, p.y)
    } else if (method === 'typeText') await legacy.type(p.text)
    else throw Error('unsupported')
    return { dispatched: true }
  })
  const app = await api.getApp('Test')
  const win = await app.getWindow((await app.getWindows())[0].windowId)
  return {
    capture: () => win.getScreenshot(), click: (x, y) => win.click([x, y]),
    type: text => win.typeText(text), observe: () => win.getAccessibilityTree(), app,
  }
}

async function sequence(client) {
  assert.equal((await client.capture()).attachmentId, 'fixture-1')
  await client.click(1, 2)
  await client.type('测试🙂')
  assert.equal(await client.observe(), '测试🙂')
}

test('same JPEG, tap, focus read, type, observe; no second attachment save', async t => {
  const host = await mount()
  t.after(host.close)
  for (const variant of ['legacy', 'object']) {
    const times = []
    const start = process.memoryUsage().rss
    for (let i = 0; i < 110; i++) {
      const f = fixture()
      const client = variant === 'legacy' ? f.legacy : await bind(host, f)
      const then = performance.now()
      await sequence(client)
      if (i >= 10) times.push(performance.now() - then)
      assert.deepEqual(f.state.ops, ['screenshot', 'click', 'snapshot', 'setText', 'snapshot'])
      assert.equal(f.state.saves, 1)
      assert.equal(f.state.writes, 2)
    }
    times.sort((a,b) => a-b)
    t.diagnostic(JSON.stringify({ variant, jpegBytes: bytes.length, encodedChars: jpeg.length, n: times.length,
      medianMs: times[49], p95Ms: times[94], processRssDelta: process.memoryUsage().rss - start }))
  }
})

test('bounds, stale leases, wrong target, revocation, ambiguous write with no replay', async t => {
  const host = await mount()
  t.after(host.close)
  for (const variant of ['legacy', 'object']) {
    const f = fixture()
    const client = variant === 'legacy' ? f.legacy : await bind(host, f)
    await client.capture()
    await assert.rejects(client.click(2, 1), /bounds/)
    await assert.rejects(client.click(0, 3), /bounds/)
    assert.equal(f.state.writes, 0)
    f.state.ambiguous = true
    await assert.rejects(client.click(1, 1), /outcome-unknown/)
    assert.equal(f.state.writes, 1)
    f.state.allowed = false
    await assert.rejects(client.click(1, 1), /scope-denied/)
    await assert.rejects(client.capture())
    assert.equal(f.state.writes, 1)
    assert.equal(f.state.saves, 1)
  }
  for (const change of [{ epoch: 2 }, { generation: 2 }, { width: 3, height: 2 }]) {
    const f = fixture()
    const client = await bind(host, f)
    await assert.rejects(client.click(1, 1), /capture-required/)
    await client.capture()
    await assert.rejects((await client.app.getWindow('another-screen')).click([1,1]), /wrong-target/)
    Object.assign(f.state, change)
    await assert.rejects(client.click(1, 1), /stale-target/)
    assert.equal(f.state.writes, 0)
  }
})

test('RC2 native provider rejects Android JPEG even with a valid window and size', () => {
  const result = NativeScreenshotResult.safeParse({
    mimeType: 'image/jpeg', data: jpeg, pixelWidth: 2, pixelHeight: 3, windowId: 'fixture',
    bounds: { x: 0, y: 0, width: 2, height: 3 }, coordinateSpace: 'window-pixels',
  })
  assert.equal(result.success, false)
  assert.deepEqual(result.error.issues.map(issue => issue.path), [['mimeType']])
  assert.deepEqual(NativeScreenshotResult.shape.mimeType.value, 'image/png')
})
