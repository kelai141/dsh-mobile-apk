import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
