import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

test('single checkout: run actual IMPLS and reject incomplete or duplicate registrations', t => {
  const temp = mkdtempSync(join(tmpdir(), 'apk-patches-'))
  const root = join(temp, 'scripts')
  mkdirSync(root)
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  for (const name of ['patches', 'check-patch-registry.mjs', 'contract.json', 'snapshot-config']) {
    cpSync(join(here, name), join(root, name), { recursive: true, filter: s => basename(s) !== 'fixtures' })
  }
  const manifest = join(root, 'patches', 'registry.json')
  const registry = JSON.parse(readFileSync(manifest, 'utf8'))
  const run = patches => {
    writeFileSync(manifest, JSON.stringify({ ...registry, patches }))
    return spawnSync(process.execPath, [join(root, 'check-patch-registry.mjs')], { encoding: 'utf8' })
  }
  const { patches } = registry
  const good = run(patches)
  assert.equal(good.status, 0, good.stderr)
  assert.match(good.stdout, /SKIP=0/)
  for (const bad of [[], [...patches, patches[0]], patches.slice(1), [...patches, { id: 'unimplemented' }]]) {
    const result = run(bad)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /empty or invalid|duplicate patch ID|IMPLS/)
  }
})
