import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { Duplex } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'

import { build, here, temporary } from './stage-fixture.mjs'

test('explicit RC2 stage compiles and starts only the official virtual provider, without implicit grants', async t => {
  const { config, lib, entry } = build(t)
  const missing = temporary(t, tmpdir())
  writeFileSync(join(missing, 'package.json'), '{"type":"module"}')
  for (const file of ['android-cua.mjs', 'virtual.mjs', 'native-bridge.js', 'native-client.js']) {
    copyFileSync(join(lib, file), join(missing, file))
  }
  // Leave the registry resolvable; this negative control must specifically
  // detect absence of the official CUA implementation, not a different peer.
  mkdirSync(join(missing, 'node_modules/@deepseek-ai'), { recursive: true })
  symlinkSync(join(here, 'node_modules/@deepseek-ai/dsh-computer-use'),
    join(missing, 'node_modules/@deepseek-ai/dsh-computer-use'), 'junction')
  await assert.rejects(import(pathToFileURL(join(missing, 'android-cua.mjs'))), /Cannot find package '@deepseek-ai\/dsh-cua'/)
  const provider = await import(pathToFileURL(entry))
  assert.throws(() => provider.apply({}, {}), /missing isolated/)
  // The mock transport never touches disk. Supply an Android path on every host.
  const dir = '/data/user/0/org.dsh.fixture/files'
  const old = process.env.DSH_FILES_DIR
  process.env.DSH_FILES_DIR = dir
  t.after(() => { if (old === undefined) delete process.env.DSH_FILES_DIR; else process.env.DSH_FILES_DIR = old })

  let good = false, reads = 0
  // Exercise the real private-client framing without requiring Android or a
  // Unix socket listener. Only replace the transport inside this test process.
  const connect = t.mock.method(net, 'createConnection', ({ path }) => {
    assert.equal(path, `${dir}/.native-control/control-v1.sock`)
    const socket = new Duplex({ read() {}, write(buf, _, done) {
      assert.equal(buf.readUInt32BE(0), buf.length - 4)
      const request = JSON.parse(buf.subarray(4))
      assert.equal(request.protocolVersion, 1)
      assert.equal(request.method, 'capabilities')
      reads++
      const ops = ['snapshot', 'click', 'setText']
      const response = Buffer.from(JSON.stringify({
        ok: true, protocolVersion: 1, executed: 'no', screenId: null, code: good ? 'capabilities' : 'wrong-backend',
        scope: 'virtual-only', epoch: '1', revision: '7', operations: ops,
        screens: [{ screenId: 'virtual-1', displayId: 8, width: 400, height: 800, rotation: 0, generation: '1' }],
        channels: { a11y: { enabled: 'yes', online: 'yes', supportedOps: { state: 'known', ops }, displaySupport: { state: 'known', values: { 8: true } },
          displayOperations: { 8: ops } } },
      }))
      const header = Buffer.alloc(4)
      header.writeUInt32BE(response.length)
      socket.push(Buffer.concat([header, response]))
      socket.push(null)
      done()
    } })
    queueMicrotask(() => socket.emit('connect'))
    return socket
  })
  syncBuiltinESMExports()
  t.after(() => { connect.mock.restore(); syncBuiltinESMExports() })
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = { id: 'isolated' }, agent = { id: session.id, session, ctx }
  let raw
  ctx.provide('agents', new Map([[agent.id, agent]]))
  ctx.provide('sessions', new Map([[session.id, session]]))
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
  ctx.provide('tools', { register(tool) {
    assert.equal(tool.name, 'cua')
    assert.equal(raw, undefined)
    raw = tool
    return () => { raw = undefined }
  } })
  ctx.provide('systemPrompt', { getSectionOrder: () => 1, section: () => () => {} })
  for (let i = 0; i < 2; i++) {
    const fiber = await ctx.plugin(provider, config)
    assert.equal(ctx.get('computerUse').providerName, 'dsh-cua')
    const exec = { agent, name: 'cua', signal: new AbortController().signal }
    const handshake = () => ctx.waterfall('tools/execute', exec,
      () => raw.execute({ method: 'getCapabilities', params: {} }, exec))
    good = false
    await assert.rejects(handshake(), /ANDROID_BACKEND_MISMATCH/)
    good = true
    assert.equal((await handshake()).platform, 'android')
    await fiber.dispose()
    assert.equal(raw, undefined)
    assert.equal(ctx.get('computerUse'), undefined)
  }
  assert.equal(reads, 4)
  ctx.provide('cuaEnabled', true)
  assert.throws(() => provider.apply(ctx, config), /Conflicting/)
})

test('explicit stage trace flag is present only on the CUA fixture profile', t => {
  const { config } = build(t, true)
  assert.equal(config.traceTimings, true)
})
