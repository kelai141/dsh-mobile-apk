import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import ts from 'typescript'
import * as linuxEnvPlugin from '../lib/index.js'
import { createLinuxPluginHost, registerLinuxEnvironmentRoutes, checkLinuxEnvironmentOnStartup, normalizeLinuxStatus, cordisScope } from '../lib/linux-environment.js'

// Cordis 4.0.5 erases its exported const enum from JS; compile that declaration for these fixtures.
const fiberSource = await readFile(new URL(import.meta.resolve('@deepseek-ai/cordis/src/fiber.ts')), 'utf8')
const { outputText } = ts.transpileModule(fiberSource.match(/export const enum FiberState \{[^}]+\}/)[0], {
  compilerOptions: { module: ts.ModuleKind.ESNext },
})
const { FiberState } = await import(`data:text/javascript,${encodeURIComponent(outputText)}`)

const TOKEN = 'a'.repeat(32)
function makeBootstrap(overrides = {}) {
  const calls = []
  const state = { autoUpdateEnabled: false, currentMobileVersion: '0.14.9', installedLinuxVersion: null, operation: 'idle', ...overrides }
  const bootstrap = {
    calls, state, statusCalls: 0,
    // overrides 同时可以替换行为（status 抛错等），不只是状态字段。
    status: async () => {
      bootstrap.statusCalls += 1
      return typeof overrides.status === 'function' ? overrides.status() : { ...state }
    },
    checkForUpdates: async options => { calls.push(['check', options]); state.latestReleaseVersion = '1.2.0'; state.updateAvailable = true },
    install: overrides.install ?? (async options => { calls.push(['install', options]); state.installedLinuxVersion = '1.2.0' }),
    reinstall: async (...args) => { calls.push(['reinstall', ...args]) },
    uninstall: async (...args) => { calls.push(['uninstall', ...args]); state.installedLinuxVersion = null },
    setAutoUpdateEnabled: async enabled => { calls.push(['autoUpdate', enabled]); state.autoUpdateEnabled = enabled },
  }
  return bootstrap
}
/**
 * The bootstrap aborts an install with "The installed runtime plugin did not provide a runtime
 * manager" unless `hostResult.manager` (or `.service`) satisfies its own `install`/`uninstall`
 * check, so every activation in these tests has to hand one back.
 */
const makeManager = () => ({ install: async () => {}, uninstall: async () => {} })

function harness(bootstrap = makeBootstrap(), manifest = null) {  const routes = new Map()
  const disposers = []
  registerLinuxEnvironmentRoutes({
    webServer: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path) } },
    effect: register => { disposers.push(register()) },
    auth: () => ({ token: () => TOKEN }), bootstrap: () => bootstrap,
    manifest: () => manifest,
  })
  return {
    bootstrap, routes,
    dispose: () => disposers.forEach(fn => fn()),
    async call(action, { method = action === 'status' || action === 'manifest' ? 'GET' : 'POST', body = { confirmed: true }, token = TOKEN, host = '127.0.0.1:4145' } = {}) {
      const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
      req.method = method
      req.headers = { host, 'x-dsh-control-token': token }
      const res = { code: 0, headers: {}, body: '', writeHead(code, headers) { this.code = code; this.headers = headers }, end(body = '') { this.body = body } }
      await routes.get('/api/android/linux-environment/' + action).handler(req, res)
      return { ...res, payload: res.body ? JSON.parse(res.body) : undefined }
    },
  }
}

test('all eight routes authenticate before any bootstrap action and enforce HTTP methods', async () => {
  const h = harness()
  assert.equal(h.routes.size, 9)
  for (const path of h.routes.keys()) {
    const action = path.split('/').at(-1)
    assert.equal((await h.call(action, { token: '' })).code, 401)
    assert.equal((await h.call(action, { host: 'evil.example' })).code, 403)
    const readOnly = action === 'status' || action === 'manifest'
    const response = await h.call(action, { method: readOnly ? 'POST' : 'GET' })
    assert.equal(response.code, 405)
    assert.equal(response.headers.allow, readOnly ? 'GET' : 'POST')
  }
  assert.deepEqual(h.bootstrap.calls, [])
  h.dispose()
  assert.equal(h.routes.size, 0)
})

test('mutations require bounded explicit confirmation; manual check never installs', async () => {
  const h = harness()
  for (const action of ['install', 'reinstall', 'uninstall', 'auto-update-on', 'auto-update-off']) {
    for (const body of [{}, { confirmed: 'true' }, '{', 'x'.repeat(1025)]) assert.equal((await h.call(action, { body })).code, 400)
  }
  assert.deepEqual(h.bootstrap.calls, [])
  const response = await h.call('check', { body: {} })
  assert.equal(response.code, 200)
  assert.equal(response.payload.availableVersion, '1.2.0')
  assert.deepEqual(h.bootstrap.calls, [['check', { source: 'manual' }]])
  assert.equal(response.payload.installed, false)
  await h.call('auto-update-on')
  assert.equal(h.bootstrap.state.autoUpdateEnabled, true)
  assert.equal(h.bootstrap.calls.length, 2, 'enabling auto update must not check or install')
  await h.call('install')
  // The host must never pick a runtime id itself: bootstrap resolves process.arch when omitted.
  assert.deepEqual(h.bootstrap.calls.at(-1), ['install', { confirmed: true, activate: true }])
  await h.call('install', { body: { confirmed: true, runtimeId: 'debian-minimal-x64' } })
  assert.deepEqual(h.bootstrap.calls.at(-1), ['install', { runtimeId: 'debian-minimal-x64', confirmed: true, activate: true }])
  // A hostile id must not reach the bootstrap.
  await h.call('install', { body: { confirmed: true, runtimeId: '../escape' } })
  assert.deepEqual(h.bootstrap.calls.at(-1), ['install', { confirmed: true, activate: true }])
  await h.call('reinstall')
  assert.deepEqual(h.bootstrap.calls.at(-1), ['reinstall', { confirmed: true, activate: true }])
  await h.call('uninstall')
  assert.deepEqual(h.bootstrap.calls.at(-1), ['uninstall', { confirmed: true }])
})

test('reinstall uses the prepared rootfs candidate and preserves the pending install options', async () => {
  const root = await mkdtemp(join(tmpdir(), 'linux-reinstall-candidate-'))
  const directory = join(root, 'runtime')
  const candidate = '12345678-1234-4123-8123-123456781234'
  const runtimeId = 'debian-minimal'
  const manifest = { runtimes: [{ id: runtimeId, rootfsCandidateHandoff: true }] }
  const installOptions = { preserveGuestHome: true, pendingInstallId: 'offline-reinstall' }
  const calls = []
  const manager = {
    ...makeManager(),
    reinstall: () => calls.push(['legacy']),
    installFromRootfsCandidate: (...args) => calls.push(args),
  }
  const host = createLinuxPluginHost({ root, activate: () => ({ state: 2, dispose() {}, manager }) })
  try {
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), 'export function apply() {}')
    const bootstrap = makeBootstrap()
    bootstrap.reinstall = async () => {
      const result = await host.install({ directory, config: { manifest, runtimeId } })
      await result.manager.reinstall(manifest, runtimeId, installOptions)
    }
    const h = harness(bootstrap)
    assert.equal((await h.call('reinstall', { body: { confirmed: true, rootfsCandidate: '../bad' } })).code, 400)
    assert.equal((await h.call('uninstall', { body: { confirmed: true, rootfsCandidate: candidate } })).code, 400)
    assert.deepEqual(calls, [])
    assert.equal((await h.call('reinstall', { body: { confirmed: true, rootfsCandidate: candidate } })).code, 200)
    assert.deepEqual(calls, [[manifest, runtimeId, candidate, installOptions]])
    assert.equal((await h.call('reinstall')).code, 200)
    assert.deepEqual(calls.at(-1), ['legacy'])
  } finally {
    await host.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test('manifest route returns only the persisted manifest and never triggers a check', async () => {
  const manifest = { schemaVersion: 1, version: '1.2.0', runtimes: [{ id: 'debian-minimal', architecture: 'arm64' }] }
  const h = harness(makeBootstrap(), manifest)
  const response = await h.call('manifest')
  assert.equal(response.code, 200)
  assert.deepEqual(response.payload, { manifest })
  assert.deepEqual(h.bootstrap.calls, [])
  const empty = await harness(makeBootstrap()).call('manifest')
  assert.deepEqual(empty.payload, { manifest: null })
})

test('manifest route forwards pinnedOnly when x-dsh-manifest-scope is pinned', async () => {
  const seen = []
  const routes = {}
  registerLinuxEnvironmentRoutes({
    webServer: { register: r => { routes[r.path] = r.handler; return () => {} } },
    effect: fn => fn(),
    auth: () => ({ token: () => TOKEN }),
    bootstrap: () => makeBootstrap(),
    manifest: (opts) => {
      seen.push(opts)
      return opts?.pinnedOnly ? { version: '1.2.0' } : { version: '1.3.0' }
    },
  })
  const handler = routes['/api/android/linux-environment/manifest']
  const callWithHeaders = async (headers) => {
    let statusCode = 0
    let body = ''
    await handler({
      method: 'GET',
      headers: { host: '127.0.0.1:4145', 'x-dsh-control-token': TOKEN, ...headers },
      async *[Symbol.asyncIterator]() {},
    }, { writeHead: (c) => { statusCode = c }, end: (d) => { body = String(d ?? '') } })
    return { statusCode, payload: JSON.parse(body) }
  }
  const latest = await callWithHeaders({})
  assert.equal(latest.statusCode, 200)
  assert.deepEqual(latest.payload, { manifest: { version: '1.3.0' } })
  const pinned = await callWithHeaders({ 'x-dsh-manifest-scope': 'pinned' })
  assert.equal(pinned.statusCode, 200)
  assert.deepEqual(pinned.payload, { manifest: { version: '1.2.0' } })
  assert.deepEqual(seen, [undefined, { pinnedOnly: true }])
})

test('missing bootstrap is explicit 503, blocked downgrade is visible, status is read-only', async () => {
  assert.equal((await harness(undefined).call('status')).code, 200)
  const absent = harness(null)
  assert.equal((await absent.call('status')).code, 503)
  assert.equal((await absent.call('install')).code, 503)
  const h = harness(makeBootstrap({ updateBlocked: true, updateAvailable: true, latestReleaseVersion: '2.0.0' }))
  const response = await h.call('status')
  assert.equal(response.payload.availableVersion, undefined)
  assert.match(response.payload.error, /低于已安装版本/)
  assert.deepEqual(h.bootstrap.calls, [])
})

test('operations serialize and expose busy status without concurrent mutation', async () => {
  const bootstrap = makeBootstrap()
  let finish
  bootstrap.install = () => new Promise(resolve => { finish = resolve })
  const h = harness(bootstrap)
  const first = h.call('install')
  while (!finish) await new Promise(resolve => setImmediate(resolve))
  assert.equal((await h.call('uninstall')).code, 409)
  assert.equal((await h.call('status')).payload.busy, true)
  finish()
  assert.equal((await first).code, 200)
})

test('startup checks depend on opt-in and installation, regardless of the Mobile version', async () => {
  for (const state of [
    {},
    { installedLinuxVersion: '1', installedSystemMobileVersion: '0.14.8' },
    { autoUpdateEnabled: true },
    { autoUpdateEnabled: true, installedLinuxVersion: '1', operation: 'installing' },
  ]) {
    const bootstrap = makeBootstrap(state)
    await checkLinuxEnvironmentOnStartup(bootstrap)
    assert.deepEqual(bootstrap.calls, [])
  }
  const bootstrap = makeBootstrap({ autoUpdateEnabled: true, installedLinuxVersion: '1', installedSystemMobileVersion: '0.14.9' })
  await checkLinuxEnvironmentOnStartup(bootstrap)
  assert.deepEqual(bootstrap.calls, [['check', { source: 'automatic' }]])
})

test('pluginHost uses real Cordis activation, awaits initialization and disposes on uninstall', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-'))
  const ctx = new Context()
  try {
    const directory = join(dir, 'plugins', 'runtime', '1.0.0')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'package.json'), '{"type":"module"}')
    await writeFile(join(directory, 'lib', 'index.js'), 'export async function apply(ctx) { await Promise.resolve(); ctx.provide("testLinuxRuntime", {active:true}); ctx.provide("linuxRuntimeManager", { install: async () => {}, uninstall: async () => {} }) }')
    const host = createLinuxPluginHost({ root: join(dir, 'plugins'), activate: (plugin, config) => cordisScope(ctx.plugin(plugin, config)) })
    await host.install({ directory })
    assert.equal(ctx.get('testLinuxRuntime').active, true)
    await host.install({ directory })
    await host.uninstall()
    assert.equal(ctx.get('testLinuxRuntime'), undefined)
    await host.uninstall()
    await assert.rejects(host.install({ directory: dir }), /not present in the injection directory/)
    await assert.rejects(host.install({ directory, entry: '../../../outside.js' }))
  } finally { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('pluginHost rejects pending or failed Cordis activation and cleans partial services', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-failed-'))
  const ctx = new Context()
  try {
    const directory = join(dir, 'runtime')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), '')
    let fail = true
    const host = createLinuxPluginHost({
      root: dir, activate: (plugin, config) => cordisScope(ctx.plugin(plugin, config)),
      importModule: async () => fail ? {
        async apply(scope) { scope.provide('partialLinuxRuntime', true); throw new Error('startup failure') },
      } : { inject: ['absentLinuxDependency'], apply() { throw new Error('must not run') } },
    })
    await assert.rejects(host.install({ directory }), /startup failure/)
    assert.equal(ctx.get('partialLinuxRuntime'), undefined)
    fail = false
    await assert.rejects(host.install({ directory }), /did not become active/)
    await host.uninstall()
  } finally { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('pluginHost reports external Cordis disposal and replaces the cached manager', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-disposed-'))
  const ctx = new Context()
  try {
    const directory = join(dir, 'runtime')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), 'export function apply(ctx) { ctx.provide("linuxRuntimeManager", { install: async () => {}, uninstall: async () => {} }) }')
    let fiber
    let activations = 0
    const host = createLinuxPluginHost({ root: dir, activate: (plugin, config) => {
      activations += 1
      fiber = ctx.plugin(plugin, config)
      return cordisScope(fiber)
    } })
    const first = await host.install({ directory })
    assert.equal((await host.install({ directory })).manager, first.manager)
    assert.equal(activations, 1)
    await fiber.dispose()
    assert.equal(fiber.state, FiberState.DISPOSED)
    for (const query of [{ directory }, {}]) {
      assert.deepEqual(await host.isInjected(query), { injected: true, active: false, directory })
    }
    assert.notEqual((await host.install({ directory })).manager, first.manager)
    assert.equal(activations, 2)
    await host.uninstall()
  } finally { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('pluginHost only reuses scopes with ACTIVE or absent state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-state-'))
  try {
    const directory = join(dir, 'runtime')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), '')
    for (const state of [undefined, ...Object.values(FiberState).filter(value => typeof value === 'number')]) {
      let scope
      let activations = 0
      const host = createLinuxPluginHost({
        root: dir, importModule: async () => ({ apply() {} }),
        activate: () => {
          activations += 1
          return scope = { state: FiberState.ACTIVE, dispose() {}, manager: makeManager() }
        },
      })
      const first = await host.install({ directory })
      scope.state = state
      const active = state === undefined || state === FiberState.ACTIVE
      for (const query of [{ directory }, {}]) {
        assert.deepEqual(await host.isInjected(query), { injected: true, active, directory })
      }
      const next = await host.install({ directory })
      assert.equal(next.manager === first.manager, active)
      assert.equal(activations, active ? 1 : 2)
      await host.uninstall()
      if (!active) {
        const inactive = createLinuxPluginHost({
          root: dir, importModule: async () => ({ apply() {} }),
          activate: () => ({ state, dispose() {}, manager: makeManager() }),
        })
        await assert.rejects(inactive.install({ directory }), /did not become active/)
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('pluginHost forgets failed disposals and recovers after uninstall or rollback rejection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-dispose-error-'))
  try {
    const directory = join(dir, 'runtime')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), '')
    for (const rollback of [false, true]) {
      for (const asyncDispose of [false, true]) {
        const error = Object.assign(new Error('busy runtime'), { code: 'EBUSY' })
        let activations = 0
        let disposals = 0
        const host = createLinuxPluginHost({
          root: dir, importModule: async () => ({ apply() {} }),
          activate: () => {
            activations += 1
            return {
              state: FiberState.ACTIVE, manager: makeManager(),
              dispose() {
                disposals += 1
                this.state = FiberState.DISPOSED
                if (disposals > 1) return
                if (asyncDispose) return Promise.reject(error)
                throw error
              },
            }
          },
        })
        const first = await host.install({ directory })
        await assert.rejects(rollback ? first.rollback() : host.uninstall(), caught => caught === error)
        assert.deepEqual(await host.isInjected({ directory }), { injected: true, active: false, directory })
        assert.deepEqual(await host.isInjected({}), { injected: false, active: false })
        await host.uninstall()
        assert.equal(disposals, 1)
        const next = await host.install({ directory })
        assert.notEqual(next.manager, first.manager)
        assert.equal(activations, 2)
        await next.rollback()
        await next.rollback()
        await host.uninstall()
        assert.equal(disposals, 2)
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('isInjected reads injection membership without creating or repairing anything', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-inject-'))
  const root = join(dir, 'plugins')
  try {
    const host = args => createLinuxPluginHost({ root, activate: () => ({ dispose() {} }), importModule: async () => ({ apply() {} }), ...args })
    assert.deepEqual(await createLinuxPluginHost({ root: undefined, activate: () => ({ dispose() {} }) }).isInjected({ name: 'runtime' }), { injected: false, active: false })
    assert.deepEqual(await host().isInjected({ name: 'runtime' }), { injected: false, active: false })
    assert.equal(existsSync(root), false, 'probing must not create the injection root')
    const flat = join(root, 'runtime')
    await mkdir(join(flat, 'lib'), { recursive: true })
    await writeFile(join(flat, 'lib', 'index.js'), 'export function apply() {}')
    assert.deepEqual(await host().isInjected({ name: 'runtime' }), { injected: true, active: false, directory: flat })
    // Versioned layout prefers the newest verified directory.
    const versioned = join(root, 'linux-runtime', '1.0.0')
    await mkdir(join(versioned, 'lib'), { recursive: true })
    await writeFile(join(versioned, 'lib', 'index.js'), 'export function apply() {}')
    assert.deepEqual(await host().isInjected({ runtimeId: 'linux-runtime' }), { injected: true, active: false, directory: versioned })
    for (const name of ['../escape', 'a/b', '', '.']) {
      assert.equal((await host().isInjected({ name })).injected, false, name)
    }
    await rm(flat, { recursive: true, force: true })
    assert.deepEqual(await host().isInjected({ name: 'runtime' }), { injected: false, active: false })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('manual removal is never resurrected: activation and reinstall both fail closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-removed-'))
  const root = join(dir, 'plugins')
  try {
    const directory = join(root, 'linux-runtime', '2.0.0')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), 'export function apply(ctx) { ctx.provide("runtimeInjectedMarker", true); ctx.provide("linuxRuntimeManager", { install: async () => {}, uninstall: async () => {} }) }')
    const ctx = new Context()
    const host = createLinuxPluginHost({ root, activate: (plugin, config) => cordisScope(ctx.plugin(plugin, config)) })
    await host.install({ directory })
    assert.deepEqual(await host.isInjected({ runtimeId: 'linux-runtime' }), { injected: true, active: true, directory })
    await rm(join(root, 'linux-runtime'), { recursive: true, force: true })
    assert.deepEqual(await host.isInjected({ runtimeId: 'linux-runtime' }), { injected: false, active: false })
    await assert.rejects(host.install({ directory }), /not present in the injection directory/)
    assert.deepEqual(await host.isInjected({ runtimeId: 'linux-runtime' }), { injected: false, active: false })
    assert.equal(ctx.get('runtimeInjectedMarker'), true, 'the running scope is untouched by failed reinstalls')
    await host.uninstall()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('normalizer accepts the finalized Bionilux status shape and the earlier proposal', () => {
  const finalized = normalizeLinuxStatus({
    installed: true, version: '1.2.0', mobileVersion: '0.14.9', autoUpdate: true, availableVersion: '1.3.0',
    updateAvailable: true, busy: false, operation: 'idle', runtime: 'debian-minimal', injectionActivated: true,
    enabled: true, pluginReleaseUrls: { bootstrap: 'https://github.com/kelai141/dsh-bionilux/releases/tag/v1', runtime: 'https://github.com/kelai141/dsh-bionilux/releases/tag/v1' },
    lastCheckAt: '2026-10-16T10:00:00Z',
  })
  assert.deepEqual(finalized, {
    installed: true, version: '1.2.0', mobileVersion: '0.14.9', installedSystemMobileVersion: undefined,
    autoUpdate: true, availableVersion: '1.3.0', busy: false,
    runtime: { id: 'debian-minimal', label: 'Debian minimal' },
    plugins: { bootstrap: { releaseUrl: 'https://github.com/kelai141/dsh-bionilux/releases/tag/v1' }, runtime: { releaseUrl: 'https://github.com/kelai141/dsh-bionilux/releases/tag/v1' } },
    injectionActivated: true, enabled: true, lastCheckAt: '2026-10-16T10:00:00Z', error: undefined,
    // The settings UI renders these; dropping them made architecture/runtimes invisible.
    architecture: undefined, defaultRuntimeId: undefined, runtimeId: undefined, runtimes: undefined,
    updateAvailable: true, updateBlocked: undefined, latestReleaseVersion: undefined, operation: 'idle',
  })
  // Full passthrough: the UI needs architecture, the arch-scoped runtime list and update flags.
  const full = normalizeLinuxStatus({
    installed: true, version: '1.2.0', mobileVersion: '0.14.9', architecture: 'x64', defaultRuntimeId: 'debian-minimal-x64',
    runtimeId: 'debian-minimal-x64', runtimes: [{ id: 'debian-minimal-x64', architecture: 'x64', installed: true }],
    updateAvailable: false, updateBlocked: true, latestReleaseVersion: '1.3.0', operation: 'idle',
  })
  assert.equal(full.architecture, 'x64')
  assert.equal(full.defaultRuntimeId, 'debian-minimal-x64')
  assert.equal(full.runtimeId, 'debian-minimal-x64')
  assert.deepEqual(full.runtimes, [{ id: 'debian-minimal-x64', architecture: 'x64', installed: true }])
  assert.equal(full.updateAvailable, false)
  assert.equal(full.updateBlocked, true)
  assert.equal(full.latestReleaseVersion, '1.3.0')
  assert.equal(full.operation, 'idle')
  // Earlier proposed names still normalize; a blocked update hides the candidate but stays visible as an error.
  const legacy = normalizeLinuxStatus({
    installedLinuxVersion: '0.9.0', currentMobileVersion: '0.14.8', autoUpdateEnabled: true,
    updateAvailable: true, updateBlocked: true, latestReleaseVersion: '2.0.0', runtimeId: 'debian-minimal',
    plugins: { bootstrap: { releaseUrl: 'https://github.com/kelai141/dsh-bionilux/releases/tag/v1' } },
  })
  assert.equal(legacy.installed, true)
  assert.equal(legacy.availableVersion, undefined)
  assert.match(legacy.error, /低于已安装版本/)
  assert.equal(legacy.mobileVersion, '0.14.8')
  assert.equal(legacy.autoUpdate, true)
  assert.deepEqual(normalizeLinuxStatus({}).mobileVersion, 'unknown', 'an absent version must not render blank')
})

test('install returns the manager the bootstrap requires, and fails closed without one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-result-'))
  const root = join(dir, 'plugins')
  try {
    const directory = join(root, 'runtime')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), 'export function apply() {}')
    const manager = makeManager()
    // The host may see the manager either as the scope's own value or through the service the
    // runtime plugin publishes; `resolveManager` accepts hostResult.manager first.
    const host = createLinuxPluginHost({ root, activate: () => ({ state: 2, dispose() {}, manager }) })
    const first = await host.install({ directory, enable: true, config: {} })
    assert.equal(first.directory, directory)
    assert.equal(first.active, true)
    assert.equal(first.manager, manager, 'hostResult.manager must carry the runtime manager')
    assert.equal(typeof first.rollback, 'function', 'rollback is optional but we always offer it')
    const again = await host.install({ directory })
    assert.equal(again.manager, manager, 'repeat activation is idempotent')
    assert.deepEqual(await host.isInjected({ directory }), { injected: true, active: true, directory })
    const outside = join(dir, 'elsewhere')
    assert.deepEqual(await host.isInjected({ directory: outside }), { injected: false, active: false })
    await assert.rejects(host.install({ directory: outside, enable: true }), /not present in the injection directory/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('activation without a runtime manager is refused instead of reported as installed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-nomanager-'))
  const root = join(dir, 'plugins')
  try {
    const directory = join(root, 'runtime')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), 'export function apply() {}')
    // A service that is not a manager (no install/uninstall) must not pass either.
    const host = createLinuxPluginHost({ root, activate: () => ({ state: 2, dispose() {}, get: () => ({ install: async () => {} }) }) })
    await assert.rejects(
      host.install({ directory, enable: true }),
      /The installed runtime plugin did not provide a runtime manager/,
    )
    assert.deepEqual(await host.isInjected({ directory }), { injected: true, active: false, directory })
    // The published service shape wins when it carries the manager inside it.
    const manager = makeManager()
    const published = createLinuxPluginHost({ root, activate: () => ({ state: 2, dispose() {}, get: () => ({ service: { manager } }) }) })
    assert.equal((await published.install({ directory, enable: true })).manager, manager)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('rollback releases the scope so a failed install leaves nothing active', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-rollback-'))
  const root = join(dir, 'plugins')
  try {
    const directory = join(root, 'runtime')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), 'export function apply() {}')
    let disposed = 0
    const host = createLinuxPluginHost({
      root, activate: () => ({ state: 2, dispose: () => { disposed += 1 }, manager: makeManager() }),
    })
    const result = await host.install({ directory, enable: true })
    assert.deepEqual(await host.isInjected({ directory }), { injected: true, active: true, directory })
    await result.rollback()
    assert.equal(disposed, 1)
    assert.deepEqual(await host.isInjected({ directory }), { injected: true, active: false, directory })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('automatic checks stay off when the runtime injection was removed or the system disabled', async () => {
  for (const state of [
    { installed: true, autoUpdate: true, mobileVersion: '0.14.9', installedSystemMobileVersion: '0.14.8', injectionActivated: false },
    { installed: true, autoUpdate: true, mobileVersion: '0.14.9', installedSystemMobileVersion: '0.14.8', enabled: false },
  ]) {
    const bootstrap = makeBootstrap(state)
    await checkLinuxEnvironmentOnStartup(bootstrap)
    assert.deepEqual(bootstrap.calls, [], JSON.stringify(state))
  }
  const allowed = makeBootstrap({ installed: true, autoUpdate: true, mobileVersion: '0.14.9', installedSystemMobileVersion: '0.14.8', injectionActivated: true })
  await checkLinuxEnvironmentOnStartup(allowed)
  assert.deepEqual(allowed.calls, [['check', { source: 'automatic' }]])
})

test('uninstall accepts the documented argument object and still releases the scope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-uninstall-'))
  const root = join(dir, 'plugins')
  const ctx = new Context()
  try {
    const directory = join(root, 'runtime')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), 'export function apply(ctx) { ctx.provide("uninstallProbe", true); ctx.provide("linuxRuntimeManager", { install: async () => {}, uninstall: async () => {} }) }')
    const host = createLinuxPluginHost({ root, activate: (plugin, config) => cordisScope(ctx.plugin(plugin, config)) })
    await host.install({ directory })
    // The bootstrap calls uninstall({runtimeId, directory, rollback}); extra fields are not the host's to own.
    await host.uninstall({ runtimeId: 'debian-minimal', directory, rollback: () => {} })
    assert.equal(ctx.get('uninstallProbe'), undefined)
    assert.deepEqual(await host.isInjected({ runtimeId: 'debian-minimal' }), { injected: false, active: false })
    await host.uninstall()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('pluginHost rejects activation with no Android filesDir and a non-Cordis bundle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linux-host-invalid-'))
  try {
    const directory = join(dir, 'runtime')
    await mkdir(join(directory, 'lib'), { recursive: true })
    await writeFile(join(directory, 'lib', 'index.js'), '')
    const activate = () => { throw new Error('must not activate') }
    await assert.rejects(createLinuxPluginHost({ root: undefined, activate }).install({ directory }), /DSH_FILES_DIR/)
    await assert.rejects(createLinuxPluginHost({ root: dir, activate, importModule: async () => ({}) }).install({ directory }), /Cordis apply/)  } finally { await rm(dir, { recursive: true, force: true }) }
})
// 兜底文案不得吞掉真因：安装失败时 UI 只能显示宿主给的 error 文本，而日志在不可调试包上
// 根本拿不到（vivo V2425A 现场实测：run-as 被拒、logcat 只放行系统 tag）。此前 handler 是
// 一条不带绑定变量的 `catch {`，真正的 cause（Cordis 的 Invalid effect、runtime verify()
// 的断言）被整个丢弃，用户与排查者都只剩一句「请检查环境状态与日志」。
//
// 反证：本用例的 fake bootstrap 抛的是一个只有这里有、生产文案里绝不可能出现的串；如果哪天
// 有人把 detail 去掉，这个断言必然红，而不是继续以「文案还在」的样子绿着。
test('安装失败必须把真因回给调用方（detail），不得只留一句兜底文案', async () => {
  const boom = 'verify() failed: bionilux backend is not executable on aarch64 (probe exit 127)'
  const bootstrap = makeBootstrap({ install: async () => { throw new Error(boom) } })
  const h = harness(bootstrap)
  const response = await h.call('install')
  assert.equal(response.code, 500)
  assert.equal(typeof response.payload.error, 'string')
  assert.equal(response.payload.detail, boom, 'detail 必须是真因原文')
  assert.equal(response.payload.reason, 'linux-environment-op-failed')
  h.dispose()
})

test('状态读取失败同样要留真因（detail）', async () => {
  const boom = 'state file is not readable: EACCES'
  const bootstrap = makeBootstrap({ status: async () => { throw new Error(boom) } })
  const h = harness(bootstrap)
  const response = await h.call('status')
  assert.equal(response.code, 500)
  assert.equal(response.payload.detail, boom)
  assert.equal(response.payload.reason, 'linux-environment-status-failed')
  h.dispose()
})

test('normalizeLinuxStatus preserves checkError without marking a healthy runtime as failed', () => {
  const normalized = normalizeLinuxStatus({
    installed: true,
    version: '0.10.7',
    enabled: true,
    injectionActivated: true,
    checkError: 'GitHub request failed (403)',
  })
  assert.equal(normalized.checkError, 'GitHub request failed (403)')
  assert.equal(normalized.error, undefined)
})


test('requests Node preparation only after an install failure with successful rollback', async () => {
  for (const [extra, expected] of [[{}, 409], [{ rollbackError: 'failed' }, 500], [{ assetRollbackError: 'failed' }, 500]]) {
    const error = Object.assign(new Error('Node missing'), { code: 'LINUX_NODE_STAGE_REQUIRED' }, extra)
    const h = harness(makeBootstrap({ install: async () => { throw error } }))
    const response = await h.call('install')
    assert.equal(response.code, expected)
    assert.equal(response.payload.reason, expected === 409 ? 'linux-node-stage-required' : 'linux-environment-op-failed')
  }
})

async function flushMicrotasks() {
  for (let i = 0; i < 3; i += 1) await new Promise(resolve => setImmediate(resolve))
}

async function mountHostWithBootstrap(bootstrap) {
  const previousFilesDir = process.env.DSH_FILES_DIR
  delete process.env.DSH_FILES_DIR
  const ctx = new Context()
  const registeredTools = new Map()
  const routes = new Map()
  ctx.provide('tools', {
    register(tool) {
      registeredTools.set(tool.name, tool)
      return () => registeredTools.delete(tool.name)
    },
  })
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  ctx.provide('sandboxPolicy', { defaultMode: 'workspace-write', resolve: () => undefined })
  ctx.provide('sessions', {})
  ctx.provide('connection', { requestRejection: () => undefined })
  const fiber = ctx.plugin(linuxEnvPlugin, {})
  await fiber
  if (bootstrap !== undefined) ctx.provide('linuxBootstrap', bootstrap)
  await flushMicrotasks()
  return {
    ctx,
    registeredTools,
    routes,
    async callRoute(action, { method = action === 'status' || action === 'manifest' ? 'GET' : 'POST', body = {} } = {}) {
      const req = Readable.from([Buffer.from(JSON.stringify(body))])
      req.method = method
      req.headers = { host: '127.0.0.1:4145' }
      const res = { code: 0, headers: {}, body: '', writeHead(code, headers) { this.code = code; this.headers = headers }, end(data = '') { this.body = data } }
      await routes.get('/api/android/linux-environment/' + action).handler(req, res)
      return { ...res, payload: res.body ? JSON.parse(res.body) : undefined }
    },
    async cleanup() {
      await ctx.fiber.dispose()
      if (previousFilesDir === undefined) delete process.env.DSH_FILES_DIR
      else process.env.DSH_FILES_DIR = previousFilesDir
    },
  }
}

test('checkLinuxEnvironmentOnStartup enforces autoUpdate=false even with autoStart present and reuses initialStatus', async () => {
  for (const state of [
    { installed: true, version: '1.2.0', autoUpdate: false, autoStart: true, enabled: true, injectionActivated: true, operation: 'idle' },
    { installed: true, version: '1.2.0', autoUpdate: false, autoStart: false, enabled: false, injectionActivated: false, operation: 'idle' },
    { installed: true, version: '1.2.0', autoUpdateEnabled: false, autoStart: true, enabled: true, injectionActivated: true, operation: 'idle' },
    { installed: true, version: '1.2.0', autoUpdate: true, autoStart: true, enabled: true, injectionActivated: false, operation: 'idle' },
    { installed: true, version: '1.2.0', autoUpdate: true, autoStart: true, enabled: false, injectionActivated: true, operation: 'idle' },
  ]) {
    const bootstrap = makeBootstrap(state)
    await checkLinuxEnvironmentOnStartup(bootstrap)
    assert.deepEqual(bootstrap.calls, [], JSON.stringify(state))
    assert.equal(bootstrap.statusCalls, 1)
  }

  const enabled = makeBootstrap({
    installed: true, version: '1.2.0', autoUpdate: true, autoStart: true, enabled: true, injectionActivated: true, operation: 'idle',
  })
  await checkLinuxEnvironmentOnStartup(enabled, { ...enabled.state })
  assert.equal(enabled.statusCalls, 0, 'passing initialStatus must avoid an extra status() call')
  assert.deepEqual(enabled.calls, [['check', { source: 'startup' }]])
})

test('startup handoff invokes bootstrap.status() once and respects autoUpdate=false, autoUpdate=true, and not-installed', async () => {
  // 1. 已安装 + autoUpdate=false：启动期 status() 仅 1 次，0 次 source: 'startup' 检测；UI / 手动检查仍正常工作
  {
    const bootstrap = makeBootstrap({
      installed: true, version: '1.2.0', autoUpdate: false, autoStart: true, enabled: true, injectionActivated: true, operation: 'idle',
    })
    const host = await mountHostWithBootstrap(bootstrap)
    try {
      assert.equal(bootstrap.statusCalls, 1)
      assert.deepEqual(bootstrap.calls, [])
      assert.equal(typeof host.ctx.get('linuxPluginHost')?.install, 'function')

      const statusRes = await host.callRoute('status')
      assert.equal(statusRes.code, 200)
      assert.equal(statusRes.payload.installed, true)
      assert.equal(statusRes.payload.autoUpdate, false)
      assert.equal(bootstrap.statusCalls, 2, 'opening UI status route still queries live bootstrap status')

      const checkRes = await host.callRoute('check')
      assert.equal(checkRes.code, 200)
      assert.deepEqual(bootstrap.calls, [['check', { source: 'manual' }]])
      assert.equal(checkRes.payload.availableVersion, '1.2.0')
      assert.equal(checkRes.payload.updateAvailable, true)
      assert.equal(checkRes.payload.autoUpdate, false)
      assert.equal(bootstrap.statusCalls, 3)

      const toolResult = await host.registeredTools.get('linux_environment_status').execute({})
      assert.equal(toolResult.phase, 'ready')
      assert.equal(toolResult.ready, true)
      assert.equal(bootstrap.statusCalls, 4, 'runtime status tool refresh still queries live bootstrap status')
    } finally {
      await host.cleanup()
    }
  }

  // 2. 已安装 + autoUpdate=true：启动期 status() 仅 1 次，且正常触发 source: 'startup' 检查
  {
    const bootstrap = makeBootstrap({
      installed: true, version: '1.2.0', autoUpdate: true, autoStart: true, enabled: true, injectionActivated: true, operation: 'idle',
    })
    const host = await mountHostWithBootstrap(bootstrap)
    try {
      assert.equal(bootstrap.statusCalls, 1)
      assert.deepEqual(bootstrap.calls, [['check', { source: 'startup' }]])
      const toolResult = await host.registeredTools.get('linux_environment_status').execute({})
      assert.equal(toolResult.phase, 'ready')
      assert.equal(toolResult.ready, true)
      assert.equal(bootstrap.statusCalls, 2)
    } finally {
      await host.cleanup()
    }
  }

  // 3. 未安装（无论 autoUpdate 开关）：启动期 status() 仅 1 次，0 次检查
  for (const autoUpdate of [false, true]) {
    const bootstrap = makeBootstrap({
      installed: false, autoUpdate, autoStart: true, enabled: false, injectionActivated: false, operation: 'idle',
    })
    const host = await mountHostWithBootstrap(bootstrap)
    try {
      assert.equal(bootstrap.statusCalls, 1)
      assert.deepEqual(bootstrap.calls, [])
      const toolResult = await host.registeredTools.get('linux_environment_status').execute({})
      assert.equal(toolResult.phase, 'not-installed')
      assert.equal(toolResult.ready, false)
    } finally {
      await host.cleanup()
    }
  }
})

test('startup check is skipped if the plugin shuts down before initial status resolves', async () => {
  let resolveStatus
  const bootstrap = makeBootstrap({
    installed: true, version: '1.2.0', autoUpdate: true, autoStart: true, enabled: true, injectionActivated: true, operation: 'idle',
    status: () => new Promise(resolve => { resolveStatus = resolve }),
  })
  const host = await mountHostWithBootstrap(undefined)
  try {
    host.ctx.provide('linuxBootstrap', bootstrap)
    while (!resolveStatus) await new Promise(resolve => setImmediate(resolve))
    assert.equal(bootstrap.statusCalls, 1)
    await host.ctx.fiber.dispose()
    resolveStatus({ ...bootstrap.state })
    await flushMicrotasks()
    assert.deepEqual(bootstrap.calls, [])
  } finally {
    await host.cleanup()
  }
})
