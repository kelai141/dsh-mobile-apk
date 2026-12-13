import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { candidateContract, registerBuildPins, updateOverlay } from './prepare-harness-rc1.mjs'

const root = join(import.meta.dirname, '../..')
const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'))
const contract = () => read('scripts/contract.json')
const lock = read('scripts/source-build/harness-rc1.json')

test('candidate does not modify the production policy or marketplace source', () => {
  const before = contract()
  const c = candidateContract(before)
  assert.deepEqual(before, contract())
  assert.equal(c.baseline, '0.3.0-rc.1')
  assert.equal(c.upstreamRows.total, 229)
  assert.equal(c.clientSlots.upstreamUniverse.total, 129)
  assert.equal(c.upstreamRows.entries.find(x => x.key === 'session').name, '@deepseek-ai/dsh-session-store')
  const delta = c.runtimeCompat.metadataDeltas[0]
  assert.equal(delta.publishedTarballSha256, before.runtimeCompat.metadataDeltas[0].publishedTarballSha256)
  assert.equal(delta.targetSourceCommit, c.upstream.commit)
  assert(delta.fields.every(x => x.to === c.baseline))
})

test('reject stale inputs, changed marketplace bytes and unreviewed profile changes', () => {
  for (const mutate of [
    c => { c.runtimeCompat.metadataDeltas[0].targetSourceCommit = '0'.repeat(40) },
    c => { c.runtimeCompat.metadataDeltas[0].publishedTarballSha256 = '1'.repeat(64) },
    c => { c.runtimeCompat.metadataDeltas[0].fields[0].from = '*' },
    c => { c.upstreamRows.entries[0].name = 'unreviewed' },
    c => { c.clientSlots.upstreamUniverse.entries[0].scope = 'unreviewed' },
    c => { c.inserted = c.inserted.filter(x => x.id !== 'android-ui-responsive') },
  ]) {
    const c = contract()
    mutate(c)
    assert.throws(() => candidateContract(c), assert.AssertionError)
  }
})

test('developer pins are exact and never learned from the current manifests', () => {
  const manifests = Object.fromEntries(Object.keys(lock.devPins).map(repo => [repo, read(repo + '/package.json')]))
  const gaps = () => read('scripts/contract-pin-gaps.json').gaps
  registerBuildPins(gaps(), manifests)
  manifests['dsh-client-ui-responsive'].devDependencies['@deepseek-ai/cordis'] = '*'
  assert.throws(() => registerBuildPins(gaps(), manifests), /build pins drifted/)
})

test('production package inventory, wrong ABI or old runtime cannot stand in for RC1', () => {
  const old = read('scripts/snapshot-config/engine-overlay.json')
  assert.throws(() => updateOverlay(old, 'arm64'), /inventory drift/)
  assert.throws(() => updateOverlay(old, 'arm'), /invalid ABI/)
  assert.notEqual(lock.assetsSha256.arm64, lock.assetsSha256.x86_64)
  const runtime = read('scripts/snapshot-config/snapshot-runtime.json')
  for (const abi of ['arm64', 'x86_64']) assert.notEqual(runtime.baseTarballs[abi].sha256, lock.nodeBases[abi])
})

test('preview pins stay on the isolated path and can never upload to the normal artifact', () => {
  const workflow = readFileSync(join(root, '.github/workflows/build-apk.yml'), 'utf8')
  assert.match(workflow, /harness_rc1:\s+description:[^\n]+\s+type: boolean\s+default: false/)
  assert.match(workflow, /inputs.harness_rc1 && \(github.ref != 'refs\/heads\/main' .*inputs.suffix != '-test2' .*inputs.version_code != '87'/)
  assert.match(workflow, /name: dsh-mobile-apk-\$\{\{ matrix.abi \}\}-preview-test2/)
  assert.match(workflow, /上传 APK 产物[^\n]+\n +if: \$\{\{ !inputs.harness_rc1 \}\}/)
  assert.match(readFileSync(join(root, 'app/build.gradle.kts'), 'utf8'), /^    minSdk = 26$/m)
})

test('SQLite historical captures retire only when the identical targets have RC1 tarball evidence', async () => {
  const { retireOldSqlite } = await import('./sync-rc1-runtime.mjs')
  const names = ['dsh-storage-sqlite', 'dsh-session-query-sqlite']
  const fixtures = read('scripts/patches/tests/fixtures/manifest.json').fixtures
  for (const name of names) {
    const prev = fixtures[name + '-0.2.2-rc.3']
    fixtures[name + '-' + lock.version] = {
      source: 'engine-tgz', package: '@deepseek-ai/' + name + '@' + lock.version,
      targets: prev.targets, patchIds: prev.patchIds,
    }
  }
  const key = names[1] + '-' + lock.version
  for (const mutate of [
    f => { delete f[key] },
    f => { f[key].source = 'synthetic' },
    f => { f[key].package = '@deepseek-ai/' + names[1] + '@0.2.2-rc.3' },
    f => { f[key].targets = {} },
    f => { f[key].patchIds = [] },
  ]) {
    const changed = structuredClone(fixtures)
    mutate(changed)
    assert.throws(() => retireOldSqlite(changed), assert.AssertionError)
  }
  retireOldSqlite(fixtures)
  for (const name of names) assert.equal(fixtures[name + '-0.2.2-rc.3'].source, 'superseded')
})
