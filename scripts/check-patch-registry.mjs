// Exercise the real runner: its --list path loads every implementation and
// compares Object.keys(IMPLS) with the registry before producing any output.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
if (process.argv.includes('--self-test')) {
  const result = spawnSync(process.execPath, ['--test', join(here, 'check-patch-registry.test.mjs')], { stdio: 'inherit' })
  process.exit(result.status === 0 ? 0 : 1)
}

const folder = join(here, 'patches')
const registry = JSON.parse(readFileSync(join(folder, 'registry.json'), 'utf8'))
const ids = registry.patches.map(p => p.id)
assert.ok(ids.length && ids.every(id => typeof id === 'string' && /^\S+$/.test(id)), 'empty or invalid patch IDs')
assert.equal(new Set(ids).size, ids.length, 'duplicate patch ID')
const result = spawnSync(process.execPath, [join(folder, 'apply-patches.mjs'), dirname(here), '--scope', 'all', '--list'], { encoding: 'utf8' })
if (result.status !== 0) throw new Error(result.error?.message || result.stderr || 'patch runner failed')
const listed = result.stdout.trim().split(/\r?\n/).map(line => line.split(/\s+/)[0])
assert.deepEqual(listed, ids, 'patch runner did not enumerate the full registry')
console.log('CHECK-PATCH-REGISTRY PASSED (' + ids.length + ' patch IDs, SKIP=0)')
