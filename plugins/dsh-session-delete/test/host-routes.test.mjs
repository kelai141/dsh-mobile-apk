// 直接驱动 host 的三条路由：鉴权、方法、请求体上限、错误码映射。
// 这些分支此前只靠 curl 手工验证，回归没有覆盖。
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, removeSession } from '../lib/index.js'
import { findQuarantinedDirs, quarantineStoredSession, sessionsRoot } from '../lib/session-delete.js'

// apply() 注册路由前会对 DSH_HOME 跑一次 graveyard 清扫（best-effort）。
// 测试进程必须把它钉在临时目录上：否则开发机上真实 ~/.dsh/sessions 里若有
// .deleting-* 残留，跑一遍测试就会动真实数据——测试不拥有那个目录。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-session-delete-test-home-'))

/**
 * 收集注册的路由并提供一个可注入依赖的 ctx。
 *
 * issue #1595：假 webServer 必须照抄真 WebServer 的两条行为，否则这条用例永远看不见缺陷：
 * ① 同名 (kind, path) 重复注册会 throw；② register 返回 disposer，服务本身不按 fiber 回收。
 * `ctx.effect(fn)` 记录 fn 返回的 disposer；`unload()` 模拟 fiber 卸载（HMR / 禁用→启用）。
 */
function makeHost(overrides = {}) {
  // 路由表挂在 **webServer 服务**上（与真 WebServer 同形）：HMR 时 ctx 换新、服务不换。
  const routes = overrides.sharedRoutes ?? new Map()
  const disposers = []
  const ctx = {
    webServer: {
      routes,
      register: (route) => {
        if (routes.has(route.path)) throw new Error('webserver: duplicate exact route "' + route.path + '"')
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'connection') return { requestRejection: overrides.requestRejection ?? (() => undefined) }
      if (name === 'sessions') return overrides.sessions
      if (name === 'workspaceRegistry') return overrides.registry
      return undefined
    },
    waterfall: overrides.waterfall,
  }
  apply(ctx)
  return {
    routes,
    ctx,
    disposers,
    /** 卸载这次 apply 装上的东西（路由 + 词典），等价于 fiber dispose。 */
    unload() { while (disposers.length > 0) disposers.pop()() },
  }
}

/** 假请求：body 为 Buffer 或超长串。 */
function request(method, body) {
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  return {
    method,
    url: '/api/session-delete',
    async *[Symbol.asyncIterator]() {
      if (payload !== '') yield Buffer.from(payload)
    },
  }
}

/** 假响应：记录状态与 JSON。 */
function response() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers ?? {} },
    end(chunk) { out.body = chunk ?? '' },
  }
}

async function call(routes, path, req, peer) {
  const res = response()
  await routes.get(path).handler(req, res, peer)
  return { status: res.out.status, json: res.out.body === '' ? null : JSON.parse(res.out.body), headers: res.out.headers }
}

test('workspace deletion needs explicit scope, then delegates once without detaching by hand', async (t) => {
  const root = 'session-22222222-2222-4222-8222-222222222250'
  const child = 'session-22222222-2222-4222-8222-222222222251'
  const subagent = '22222222-2222-4222-8222-222222222254'
  const calls = []
  const host = makeHost({
    registry: { async deleteSession(id) { calls.push(id); return [root, child, subagent] } },
    sessions: { get() { return { detach() { calls.push('detach') } } } },
    waterfall: async () => [],
  })
  t.after(host.unload)
  const send = (scope) => call(host.routes, '/api/session-delete', request('POST', { sessionId: root, scope }))
  assert.equal((await send(undefined)).status, 409)
  assert.equal((await send('single')).status, 409)
  const direct = await call(host.routes, '/api/session-delete', request('POST', { sessionId: subagent, scope: 'conversation-tree' }))
  assert.equal(direct.json.error, 'invalid-id')
  assert.deepEqual(calls, [])
  const cache = join(process.env.DSH_HOME, 'storages', 'session_projcache', 'sessions')
  await mkdir(cache, { recursive: true })
  const unrelated = root + '.json.tmp'
  for (const key of [root + '.json', child + '.json', child + '.json.bak.prev', subagent + '.json', subagent + '.json.bak.prev', unrelated]) {
    await writeFile(join(cache, key), 'projection')
  }
  const result = await send('conversation-tree')
  assert.equal(result.status, 200)
  assert.deepEqual(await readdir(cache), [unrelated])
  assert.equal(result.json.deletedCount, 3)
  assert.deepEqual(calls, [root])
})

test('registry deletion preserves the active guard and never bypasses a refused or uncertain operation', async (t) => {
  const sessionId = 'session-22222222-2222-4222-8222-222222222252'
  const dir = join(sessionsRoot(process.env.DSH_HOME), 'safe', sessionId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'keep'), 'still here')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const calls = []
  let active = true
  let errorName
  const host = makeHost({
    registry: { async deleteSession(id) { calls.push(id); throw Object.assign(new Error('private cause'), { name: errorName }) } },
    waterfall: async () => active ? [{ kind: 'running' }] : [],
  })
  t.after(host.unload)
  const send = () => call(host.routes, '/api/session-delete', request('POST', { sessionId, scope: 'conversation-tree' }))
  assert.equal((await send()).json.error, 'session-active')
  assert.deepEqual(calls, [])
  active = false
  for (const [name, status] of [
    ['WorkspaceUnknownSessionError', 409], ['WorkspaceSessionDeleteOriginError', 409],
    ['WorkspaceSessionDeleteUnsupportedError', 409], ['WorkspaceSessionReleaseTimeoutError', 409],
    ['SessionAlreadyOwnedError', 409], ['WorkspaceSessionDeleteFailedError', 500], ['Error', 500],
  ]) {
    errorName = name
    const result = await send()
    assert.equal(result.status, status, name)
    if (name === 'SessionAlreadyOwnedError') assert.equal(result.json.error, 'writer-busy')
    if (name === 'WorkspaceSessionReleaseTimeoutError') assert.equal(result.json.error, 'release-timeout')
    assert.doesNotMatch(result.json.message, /private cause/)
    assert.deepEqual(await readdir(dir), ['keep'])
  }
  assert.equal(calls.length, 7)
})

test('tree deletion fails closed if the registry is missing, idempotent only for a known missing root', async (t) => {
  const sessionId = 'session-22222222-2222-4222-8222-222222222253'
  for (const registry of [undefined, { async deleteSession() { throw Object.assign(new Error(), { name: 'WorkspaceUnknownSessionError' }) } }]) {
    const host = makeHost({ registry, waterfall: async () => [] })
    t.after(host.unload)
    const result = await call(host.routes, '/api/session-delete', request('POST', { sessionId, scope: 'conversation-tree' }))
    assert.equal(result.status, registry ? 404 : 409)
    assert.equal(result.json.error, registry ? 'not-found' : 'delete-conflict')
  }
})

test('version, trace and delete accept only live owner peers', async () => {
  const { routes } = makeHost({ requestRejection: () => 401 })
  const owner = { principal: { kind: 'owner' }, signal: { aborted: false } }
  for (const path of ['/api/session-delete-version', '/api/session-delete-trace', '/api/session-delete']) {
    assert.equal((await call(routes, path, request('GET'), owner)).status, path.endsWith('version') ? 200 : 405)
    for (const peer of [{}, { ...owner, principal: { kind: 'guest' } }, { ...owner, signal: { aborted: true } }]) {
      assert.equal((await call(routes, path, request('POST'), peer)).status, 403)
    }
    assert.equal((await call(routes, path, request('GET'))).status, 401)
  }
})

test('rejects unauthenticated requests with 401 before doing anything', async () => {
  const { routes } = makeHost({ requestRejection: () => 401 })
  const res = await call(routes, '/api/session-delete', request('POST', { sessionId: 'session-11111111-1111-4111-8111-111111111111' }))
  assert.equal(res.status, 401)
  assert.equal(res.json.error, 'unauthorized')
})

test('answers 405 for non-POST methods', async () => {
  const { routes } = makeHost()
  const res = await call(routes, '/api/session-delete', request('GET'))
  assert.equal(res.status, 405)
  assert.equal(res.json.error, 'method-not-allowed')
})

test('rejects a malformed id with 400', async () => {
  const { routes } = makeHost()
  const res = await call(routes, '/api/session-delete', request('POST', { sessionId: '../etc/passwd' }))
  assert.equal(res.status, 400)
  assert.equal(res.json.error, 'invalid-id')
})

test('rejects an oversized body with 400 invalid-body', async () => {
  const { routes } = makeHost()
  const res = await call(routes, '/api/session-delete', request('POST', 'x'.repeat(9000)))
  assert.equal(res.status, 400)
  assert.equal(res.json.error, 'invalid-body')
})

test('maps an unknown activity probe to 409 activity-unknown', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-routes-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { routes } = makeHost({ sessions: { get: () => undefined } }) // 无 waterfall ⇒ 未知
    const res = await call(routes, '/api/session-delete', request('POST', { sessionId: 'session-22222222-2222-4222-8222-222222222222' }))
    assert.equal(res.status, 409)
    assert.equal(res.json.error, 'activity-unknown')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('maps a missing session to 404 not-found', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-routes-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { routes } = makeHost({ sessions: { get: () => undefined }, waterfall: async () => [] })
    const res = await call(routes, '/api/session-delete', request('POST', { sessionId: 'session-33333333-3333-4333-8333-333333333333' }))
    assert.equal(res.status, 404)
    assert.equal(res.json.error, 'not-found')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('the version route answers the build stamp without auth bypass', async () => {
  const { routes } = makeHost({ requestRejection: () => 403 })
  const res = await call(routes, '/api/session-delete-version', request('GET'))
  assert.equal(res.status, 403)
})

test('removeSession is exported for direct use and validates the id', async () => {
  await assert.rejects(removeSession({ get: () => undefined }, 'nope'), (e) => e.code === 'invalid-id')
})

/** 造一个 live 会话目录（含 session.lock / 日志文件）。 */
async function makeSession(home, id) {
  const dir = join(home, 'sessions', '--workspace--', id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.lock'), '')
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'x')
  return dir
}

/** 可卸载的假 sessions 服务。 */
function liveSessions(id) {
  const state = { live: true }
  return {
    state,
    get: () => (state.live ? { id, header: { id } } : undefined),
    liveEntryFor: () => ({ detach: () => { state.live = false } }),
  }
}

test('a successful route call unloads the session and removes the directory', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-routes-ok-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const id = 'session-55555555-5555-4555-8555-555555555555'
  try {
    const dir = await makeSession(home, id)
    const sessions = liveSessions(id)
    const { routes } = makeHost({ sessions, waterfall: async () => [], registry: {} })
    const res = await call(routes, '/api/session-delete', request('POST', { sessionId: id }))
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(sessions.state.live, false, 'the session must be unloaded')
    assert.deepEqual(await readdir(join(home, 'sessions', '--workspace--')), [], 'the directory must be gone')
    assert.equal(dir.includes(id), true)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('the trace route accepts POST and rejects other methods', async () => {
  const { routes } = makeHost()
  const ok = await call(routes, '/api/session-delete-trace', request('POST', { event: 'x' }))
  assert.equal(ok.status, 200)
  const bad = await call(routes, '/api/session-delete-trace', request('GET'))
  assert.equal(bad.status, 405)
})

test('the version route returns a stamp', async () => {
  const { routes } = makeHost()
  const res = await call(routes, '/api/session-delete-version', request('GET'))
  assert.equal(res.status, 200)
  assert.equal(typeof res.json.stamp, 'string')
  assert.notEqual(res.json.stamp, '')
})

// issue #983：已隔离的会话再点一次「隔离」，宿主必须把隔离件路径**带回客户端**——
// 它是「文件仍在、可恢复」的唯一证据。修复前 failureOf() 只返回 { status, code, message }，
// 细节落在 error.details.paths 上从不外带，于是回包里没有 paths，客户端只能渲染空路径横幅。
test('already-quarantined 的回包带 paths（issue #983）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-routes-quarantined-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const id = 'session-99999999-9999-4999-8999-999999999999'
  try {
    const dir = await makeSession(home, id)
    const first = await quarantineStoredSession({ home, sessionId: id })
    assert.equal(first.quarantinedTo.startsWith(dir), false, '隔离件必须在 .corrupt 下，不在原位')
    const { routes } = makeHost({ sessions: { get: () => undefined }, waterfall: async () => [], registry: {} })
    const res = await call(routes, '/api/session-delete', request('POST', { sessionId: id, action: 'quarantine' }))
    assert.equal(res.status, 409)
    assert.equal(res.json.error, 'already-quarantined')
    assert.equal(Array.isArray(res.json.paths), true, '回包必须带 paths 数组')
    assert.deepEqual(res.json.paths, [first.quarantinedTo], 'paths 必须就是隔离件路径')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

// issue #983：paths 只给 already-quarantined。别的错误码乱塞字段会把内部细节漏给前端，
// 也会让客户端误以为「有路径 = 已隔离」。
test('其他错误码的回包不带 paths 字段（issue #983）', async () => {
  const { routes } = makeHost({ sessions: { get: () => undefined }, waterfall: async () => [] })
  const res = await call(routes, '/api/session-delete', request('POST', { sessionId: 'session-cccccccc-cccc-4ccc-8ccc-cccccccccccc' }))
  assert.equal(res.status, 404)
  assert.equal(res.json.error, 'not-found')
  assert.equal(Object.prototype.hasOwnProperty.call(res.json, 'paths'), false, 'not-found 不得携带 paths')
})

test('a missing registry root only permits finishing its own earlier quarantine', async (t) => {
  const sessionId = 'session-22222222-2222-4222-8222-222222222254'
  const home = process.env.DSH_HOME
  await makeSession(home, sessionId)
  await quarantineStoredSession({ home, sessionId })
  const registry = { async deleteSession() { throw Object.assign(new Error(), { name: 'WorkspaceUnknownSessionError' }) } }
  const host = makeHost({ registry, waterfall: async () => [] })
  t.after(host.unload)
  const send = () => call(host.routes, '/api/session-delete', request('POST', { sessionId, scope: 'conversation-tree' }))
  assert.equal((await send()).status, 200)
  assert.deepEqual(await findQuarantinedDirs(sessionsRoot(home), sessionId), [])
  assert.equal((await send()).status, 404)
})

test('#1587: POST permanent delete succeeds only after quarantined files are removed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-route-quarantine-delete-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const id = 'session-77777777-7777-4777-8777-777777777777'
  try {
    await makeSession(home, id)
    await quarantineStoredSession({ home, sessionId: id })
    const { routes } = makeHost({ sessions: { get: () => undefined }, waterfall: async () => [] })
    const res = await call(routes, '/api/session-delete', request('POST', { sessionId: id }))
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.deepEqual(await findQuarantinedDirs(sessionsRoot(home), id), [])
    const retry = await call(routes, '/api/session-delete', request('POST', { sessionId: id }))
    assert.equal(retry.status, 404)
    assert.equal(retry.json.error, 'not-found')
  } finally {
    process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('#1587: unreadable quarantine is 500, never the client success-shaped 404/not-found', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-route-quarantine-failure-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const root = join(home, 'sessions', 'workspace')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, '.corrupt'), 'controlled malformed quarantine')
    const { routes } = makeHost({ sessions: { get: () => undefined }, waterfall: async () => [] })
    const res = await call(routes, '/api/session-delete', request('POST', {
      sessionId: 'session-77777777-7777-4777-8777-777777777777',
    }))
    assert.equal(res.status, 500)
    assert.equal(res.json.error, 'delete-failed')
  } finally {
    process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

// issue #1595：三条 exact 路由必须走 ctx.effect。
//
// 缺陷形态：register 是裸调用且丢弃 disposer，而 WebServer 不按 fiber 回收路由。
// HMR 重载 / 设置页「禁用→启用」之后，旧 handler 仍留在 exact 表里；新实例 apply()
// 走到 registration 抛 `duplicate exact route` —— 整个插件装载失败（前面装好的
// 槽位与词典被回滚），而旧 handler 继续用已 dispose 的 svc/ctx 回 200。
//
// 判据不看源码（不 grep 'ctx.effect'），而是按 HMR 的真实时序跑一遍重载：
//   apply(旧 fiber) -> dispose(旧 fiber) -> apply(新 fiber)
// 路由表挂在 webServer 服务上、跨 fiber 存活，所以`旧 fiber 的 routes 没被 effect 撤掉` => 第二遍抓名。
// 修前红：卸载后三条路由仍在（size 3），第二遍 apply 抛 duplicate exact route。
test('#1595: fiber 卸载后路由被回收，重载的 apply 不撞 duplicate route', () => {
  const first = makeHost()
  assert.deepEqual([...first.routes.keys()].sort(), [
    '/api/session-delete',
    '/api/session-delete-trace',
    '/api/session-delete-version',
  ])
  first.unload()
  assert.deepEqual([...first.routes.keys()], [], 'fiber 卸载后三条路由必须撤掉（register 必须挂 effect）')
  const second = makeHost({ sharedRoutes: first.routes })
  assert.equal(second.routes.size, 3, '重载后的新实例必须重新装回三条路由')
})
