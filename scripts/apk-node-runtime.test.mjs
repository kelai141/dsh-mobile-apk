import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const debug = fileURLToPath(new URL('./build-apk-debug.mjs', import.meta.url))
const release = fileURLToPath(new URL('./build-apk.mjs', import.meta.url))

function run(t, node, args, fakeLinker = true, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'apk runtime '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mock = join(dir, 'linker.cjs')
  writeFileSync(mock, "process.execPath = '/apex/com.android.runtime/bin/linker64'\n")
  const env = { ...process.env, ...overrides, NODE_BIN: node, NODE_OPTIONS: fakeLinker ? '--require=' + JSON.stringify(mock) : '' }
  delete env.NODE_TEST_CONTEXT
  return spawnSync(process.execPath, args, { env, timeout: 30000, encoding: 'utf8' })
}

test('the linker workaround reaches the real debug self-test and isolated test workers', t => {
  const result = run(t, process.execPath, [debug, '--self-test'])
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /SELF-TEST OK build-apk-debug/)
})

test('a linker or a relative NODE_BIN cannot stand in for Node', t => {
  for (const value of ['/system/bin/linker64', './node']) {
    const result = run(t, value, [release, '--dry-run'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /NODE_BIN/)
  }
})

test('an ordinary host ignores unrelated NODE_BIN settings', t => {
  const result = run(t, '/system/bin/linker64', [release, '--dry-run'], false)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /DRY_RUN OK/)
})

test('dev-fast launches the snapshot gate with Node, not the Android linker', t => {
  const root = mkdtempSync(join(tmpdir(), 'dev-fast runtime '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // An isolated tree with a snapshot but no overlay must reach the actual
  // package checker and report its missing prerequisite before invoking Gradle.
  for (const file of [
    'build-apk-dev-fast.mjs', 'check-snapshot-packages.mjs', 'check-native-linux-loader.mjs',
    'lib/apk-node-runtime.cjs', 'lib/bionilux-debug-native.mjs', 'lib/shell.mjs',
  ]) {
    const dest = join(root, 'scripts', file)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(dirname(debug), file), dest)
  }
  const assets = join(root, 'app', 'src', 'main', 'assets')
  mkdirSync(assets, { recursive: true })
  writeFileSync(join(assets, 'snapshot.tar.xz'), '')
  const result = run(t, process.execPath, [join(root, 'scripts', 'build-apk-dev-fast.mjs')])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /前置缺失: overlay/)
  assert.match(result.stderr, /snapshot package check could not run/)
})

test('direct shared engine CLI launches both gate commands instead of the linker', t => {
  const root = mkdtempSync(join(tmpdir(), 'apk-engine-runtime-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const gate = join(root, 'trace-gate.cjs')
  writeFileSync(gate, 'console.log("fixture gate reached: " + process.argv[2])')
  const entry = join(dirname(debug), 'build-apk-engine.mjs')
  const apk = join(root, 'fixture.apk')
  const result = run(t, process.execPath, [
    entry, 'verify', '--apk', apk, '--signature-gate', gate, '--form-gate', gate,
  ])
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal((result.stdout.match(/fixture gate reached: --apk/g) ?? []).length, 2)
  assert.equal((result.stdout.match(/fixture gate reached: --self-test/g) ?? []).length, 2)
})

test('snapshot build launches the post-strip gate through the same Node runtime', { skip: process.platform !== 'linux' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-runtime-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, 'scripts')
  const source = dirname(debug)
  mkdirSync(scripts)
  for (const dir of ['lib', 'patches', 'snapshot-config', 'source-build']) {
    cpSync(join(source, dir), join(scripts, dir), { recursive: true })
  }
  for (const file of ['build-snapshot-013.mjs', 'build-snapshot-inputs.mjs', 'check-strip-noop.mjs']) {
    copyFileSync(join(source, file), join(scripts, file))
  }
  // Intentionally stop right after the real strip gate, before any network I/O.
  writeFileSync(join(scripts, 'snapshot-config', 'engine-overlay.json'), 'fixture: stop before overlay')
  const seed = join(root, 'seed')
  for (const profile of ['web', 'headless']) {
    const dir = join(seed, 'home', '.dsh', 'profiles', profile)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{"dsh":{"profile":{"bundles":["fixture"]}}}')
  }
  mkdirSync(join(seed, 'usr'))
  const base = join(root, '.deploy-tmp', 'arm64-base')
  mkdirSync(base, { recursive: true })
  // Pin both synthetic inputs in the isolated checkout. The real strip gate
  // must see one retired file in the seed and prove it was removed.
  writeFileSync(join(seed, 'home/.dsh/.anonymous-user-id'), 'fixture')
  const pack = (file, tree) => {
    const path = join(base, file)
    const tar = spawnSync('tar', ['-cJf', path, '-C', seed, tree], { encoding: 'utf8' })
    assert.equal(tar.status, 0, tar.stderr)
    const bytes = readFileSync(path)
    return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  const usr = pack('base-usr.tar.xz', 'usr')
  const home = pack('base-dsh.tar.xz', 'home')
  const pin = (file, update) => {
    const path = join(scripts, file)
    const data = JSON.parse(readFileSync(path))
    update(data)
    writeFileSync(path, JSON.stringify(data))
  }
  pin('source-build/harness-040rc1.json', lock => { lock.nodeBases.arm64 = usr.sha256 })
  pin('snapshot-config/snapshot-runtime.json', spec => Object.assign(spec.baseTarballs.arm64, usr))
  pin('snapshot-config/slim.json', spec => { spec.retiredWebSeed.sha256 = home.sha256 })
  const result = run(t, process.execPath, [join(scripts, 'build-snapshot-013.mjs'), 'arm64'], true, {
    DSH_SNAPSHOT_STAGE: '',
    WSL_DISTRO_NAME: '',
    DSH_RC2_CUA_LOCAL: '',
    DSH_RC2_CUA95: '',
  })
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stdout, /CHECK-STRIP-NOOP PASSED/)
  assert.match(result.stderr, /SyntaxError/)
})
