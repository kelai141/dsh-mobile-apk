// Only inside the isolated RC checkout, after capture and patch verification.
import { candidateLock } from './harness-candidate.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const lock = candidateLock(process.env.DSH_CANDIDATE_VERSION ?? read('scripts/contract.json').baseline)

export function retireOldSqlite(fixtures) {
  for (const name of ['dsh-storage-sqlite', 'dsh-session-query-sqlite']) {
    const prev = fixtures[name + '-0.2.2-rc.3']
    const current = fixtures[name + '-' + lock.version]
    assert(['runtime-capture', 'superseded'].includes(prev.source))
    assert.equal(current?.source, 'engine-tgz', 'missing current SQLite capture: ' + name)
    assert.equal(current.package, '@deepseek-ai/' + name + '@' + lock.version)
    assert.deepEqual(current.targets, prev.targets)
    assert.deepEqual(current.patchIds, prev.patchIds)
    prev.source = 'superseded'
    prev.reason = 'Same SQLite target and patch now tested against its current published tarball.'
  }
}

function sync(abi) {
  assert(Object.hasOwn(lock.nodeBases, abi))
  const proof = read('.deploy-tmp/rc1-inputs.json')
  assert.equal(proof.abi, abi)
  assert.equal(proof.commit, lock.commit)
  assert.equal(read('scripts/contract.json').baseline, lock.version)
  assert.equal(sha(readFileSync(join(root, 'scripts/contract.json'))), proof.contract)
  const manifest = 'scripts/patches/tests/fixtures/manifest.json'
  const capture = read(manifest)
  retireOldSqlite(capture.fixtures)
  const stage = join(root, '.deploy-tmp/snapshot-013', abi, 'stage/root/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai')
  const changes = Object.entries(lock.runtimeAssets).map(([name, digest]) => {
    const bytes = readFileSync(join(stage, 'dsh-' + name, 'lib/index.js'))
    assert.equal(sha(bytes), digest, 'unreviewed runtime asset: ' + name)
    return [join(root, 'app/src/main/assets/patched', name + '-index.js'), bytes]
  })
  // Only now replace the APK overrides; the existing snapshot-vs-asset gate
  // independently compares the resulting bytes and runs its behavior tests.
  writeFileSync(join(root, manifest), JSON.stringify(capture, null, 2) + '\n')
  for (const [path, bytes] of changes) writeFileSync(path, bytes)
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) sync(process.argv[2])
