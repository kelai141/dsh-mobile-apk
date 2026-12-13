import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  authorizeMobileRoute,
  mobileRouteConnection,
  authorizePublicReadOnlyRoute,
  sendMobileRouteRejection,
} from '../lib/route-auth.js'

const token = 'mobile-route-token-123'
const localHeaders = { host: '127.0.0.1:4145' }
const request = (headers) => ({ headers })

function response() {
  return {
    code: 0,
    headers: {},
    body: undefined,
    writeHead(code, headers) { this.code = code; this.headers = headers },
    end(body) { this.body = body },
  }
}

test('connection owns configured authorities and browser-session acceptance', () => {
  const dynamicAuthority = request({ host: 'dsh.example.test:9443' })
  const accepted = authorizeMobileRoute(dynamicAuthority, {
    token: () => undefined,
    connection: { requestRejection: () => undefined },
  })
  assert.equal(accepted, undefined)
})

test('connection 403 cannot be bypassed by a valid control token', () => {
  const rejected = authorizeMobileRoute(
    request({ host: 'attacker.invalid', 'x-dsh-control-token': token }),
    { token: () => token, connection: { requestRejection: () => 403 } },
  )
  assert.deepEqual(rejected, { code: 403, body: '' })
})

test('connection 401 accepts the current control token but rejects a bad token', () => {
  const options = { token: () => token, connection: { requestRejection: () => 401 } }
  assert.equal(authorizeMobileRoute(request({ ...localHeaders, 'x-dsh-control-token': token }), options), undefined)
  assert.deepEqual(authorizeMobileRoute(request({ ...localHeaders, 'x-dsh-control-token': 'wrong-token' }), options), {
    code: 401,
    body: JSON.stringify({ ok: false, error: 'unauthorized' }),
  })
})

test('connection-free fallback is loopback-only and requires a token', () => {
  const options = { token: () => token }
  assert.equal(authorizeMobileRoute(request({ ...localHeaders, 'x-dsh-control-token': token }), options), undefined)
  assert.deepEqual(authorizeMobileRoute(request({ ...localHeaders }), options)?.code, 401)
  assert.deepEqual(authorizeMobileRoute(request({ host: 'attacker.invalid', 'x-dsh-control-token': token }), options), { code: 403, body: '' })
  assert.deepEqual(authorizeMobileRoute(request({ ...localHeaders, origin: 'https://attacker.invalid', 'x-dsh-control-token': token }), options), { code: 403, body: '' })
})

test('rejection writer produces no-store 401 JSON and empty 403 responses', () => {
  const unauthorized = response()
  sendMobileRouteRejection(unauthorized, { code: 401, body: JSON.stringify({ ok: false, error: 'unauthorized' }) })
  assert.equal(unauthorized.code, 401)
  assert.equal(unauthorized.headers['cache-control'], 'no-store')
  assert.equal(unauthorized.headers['content-type'], 'application/json; charset=utf-8')
  assert.match(unauthorized.body, /unauthorized/)

  const forbidden = response()
  sendMobileRouteRejection(forbidden, { code: 403, body: '' })
  assert.equal(forbidden.code, 403)
  assert.equal(forbidden.headers['cache-control'], 'no-store')
  assert.equal(forbidden.body, undefined)
})

test('0.3 mobile routes require a live admitted owner, even with a matching shell token', () => {
  const req = request({ ...localHeaders, 'x-dsh-control-token': token })
  const signal = new AbortController()
  const owner = { principal: { kind: 'owner' }, signal: signal.signal }
  const admit = result => authorizeMobileRoute(req, { token: () => token, connection: { admit: () => result } })
  assert.equal(admit({ peer: owner }), undefined)
  assert.equal(admit({ rejection: 401 })?.code, 401)
  for (const invalid of [null, undefined, {}, { peer: {} }, { peer: { principal: { kind: 'guest' }, signal: signal.signal } },
    { rejection: 403 }, { rejection: 503 }, { rejection: 401, peer: owner }]) {
    assert.ok(admit(invalid))
  }
  signal.abort()
  assert.equal(admit({ peer: owner })?.code, 403)
  assert.ok(authorizeMobileRoute(req, { token: () => token, connection: { admit() { throw Error('offline') } } }))
  assert.equal(authorizePublicReadOnlyRoute(req, { connection: { admit: () => ({ rejection: 403 }) } })?.code, 403)
})

test('0.2 connection exposing both methods still honors requestRejection', () => {
  const req = request({ ...localHeaders, 'x-dsh-control-token': token })
  const connection = { requestRejection: () => 403, admit: () => ({ rejection: 401 }) }
  assert.equal(authorizeMobileRoute(req, { token: () => token, connection })?.code, 403)
  connection.requestRejection = () => 401
  assert.equal(authorizeMobileRoute(req, { token: () => token, connection }), undefined)
})

test('a Cordis plugin calls admit inside the injected authentication scope, including late providers', async () => {
  const ctx = new Context()
  try {
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    class Connection extends Service {
      constructor(root) { super(root, 'connection') }
      admit(req) { return this.authentication.authenticate(req) }
    }
    class Auth extends Service {
      constructor(root) { super(root, 'connection.authentication') }
      authenticate(req) { return req.headers.cookie === 'session' ? { peer: owner } : { rejection: 401 } }
    }
    let read, direct
    await ctx.plugin({ name: 'route-test', apply(scope) {
      read = mobileRouteConnection(scope)
      direct = () => scope.get('connection')
    } })
    assert.equal(read(), undefined)
    await ctx.plugin({ name: 'connection-test', apply(scope) { new Connection(scope) } })
    const req = request({ ...localHeaders, cookie: 'session' })
    const options = read => ({ token: () => token, connection: read() })
    assert.ok(authorizeMobileRoute(req, options(read)))
    await ctx.plugin({ name: 'auth-test', apply(scope) { new Auth(scope) } })
    // A root-only probe passes even though an unscoped plugin fails.
    assert.equal(ctx.get('connection').admit(req).peer, owner)
    assert.throws(() => direct().admit(req), /without inject/)
    assert.equal(authorizeMobileRoute(req, options(read)), undefined)
    assert.equal(authorizeMobileRoute(request(localHeaders), options(read))?.code, 401)
  } finally {
    await ctx.fiber.dispose()
  }
})
