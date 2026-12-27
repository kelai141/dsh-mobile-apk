import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const debug = fileURLToPath(new URL('./build-apk-debug.mjs', import.meta.url))
const release = fileURLToPath(new URL('./build-apk.mjs', import.meta.url))

function run(t, node, args, fakeLinker = true) {
  const dir = mkdtempSync(join(tmpdir(), 'apk runtime '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mock = join(dir, 'linker.cjs')
  writeFileSync(mock, "process.execPath = '/apex/com.android.runtime/bin/linker64'\n")
  const env = { ...process.env, NODE_BIN: node, NODE_OPTIONS: fakeLinker ? '--require=' + JSON.stringify(mock) : '' }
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
