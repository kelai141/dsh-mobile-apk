import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import net from 'node:net'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { Duplex } from 'node:stream'
import { parse } from 'yaml'
import { Context } from '@deepseek-ai/cordis'
import { stage } from '../stage.mjs'

const here = resolve(import.meta.dirname, '..')
const phone = resolve(here, '..')
const sourceProfile = resolve(phone, '../../scripts/profile-web.cordis.patch.yml')
const commit = '3c8592f5417a5cb74e52832ac656260f3a3b58ee'
const version = '0.3.0-rc.2'
const read = file => readFileSync(file, 'utf8')

function temporary(t, parent) {
  const path = mkdtempSync(join(parent, '.virtual-cua-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function build(t, traceTimings = false) {
  const root = temporary(t, here)
  const plugin = join(root, 'plugins/dsh-android-phone-control')
  for (const path of ['scripts', '.deploy-tmp', 'plugins/dsh-android-phone-control/src', 'plugins/dsh-android-phone-control/cua-rc2']) {
    mkdirSync(join(root, path), { recursive: true })
  }
  const legacy = read(join(phone, 'src/index.ts'))
  for (const p of ['package.json', 'tsconfig.json', 'src/index.ts', 'src/native-bridge.ts', 'src/native-client.ts',
    'src/native-image-delivery.ts', 'src/status-diagnostics.ts',
    'cua-rc2/index.mjs', 'cua-rc2/virtual.mjs']) copyFileSync(join(phone, p), join(plugin, p))
  const profile = join(root, 'scripts/profile-web.cordis.patch.yml')
  copyFileSync(sourceProfile, profile)
  writeFileSync(join(root, 'scripts/contract.json'), JSON.stringify({ baseline: version, upstream: { commit } }))
  const inputs = join(root, '.deploy-tmp/rc1-inputs.json')
  writeFileSync(inputs, JSON.stringify({ stage: 'inputs-only', version: '0.3.0-rc.1', commit }))
  assert.throws(() => stage(root, 'virtual-1'), /wrong RC2 stage/)
  assert.equal(read(profile), read(sourceProfile))
  writeFileSync(inputs, JSON.stringify({ stage: 'inputs-only', version, commit }))
  assert.throws(() => stage(root, 'real'), /virtual-N/)
  stage(root, 'virtual-1', traceTimings)
  assert.throws(() => stage(root, 'virtual-1'), /already staged/)
  const patches = parse(read(profile))
  for (const id of ['ui-cua', 'cua-runtime']) assert.equal(patches.find(p => p.id === id).disabled, true)
  const rows = patches.flatMap(p => p.insert ?? []).filter(p => p.id === 'android-phone-control')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, JSON.parse(read(join(plugin, 'package.json'))).name)
  execFileSync(process.execPath, [join(phone, 'node_modules/typescript/bin/tsc'), '-p', plugin], { stdio: 'inherit' })
  assert.equal(read(join(plugin, 'src/index.ts')), legacy)
  const pkg = JSON.parse(read(join(plugin, 'package.json')))
  const entry = createRequire(join(plugin, 'package.json')).resolve(pkg.name)
  assert.equal(entry, join(plugin, 'lib', 'android-cua.mjs'))
  assert.equal(join(plugin, pkg.main), entry)
  return { config: rows[0].config, lib: join(plugin, 'lib'), entry }
}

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
