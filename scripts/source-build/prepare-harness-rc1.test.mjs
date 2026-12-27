import assert from 'node:assert/strict'
import { checkNodePin } from './check-build-pin.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { candidateLock, candidateRepo, candidates, current } from './harness-candidate.mjs'
const { candidateContract, registerBuildPins, updateOverlay } = await import('./prepare-harness-rc1.mjs')

const root = join(import.meta.dirname, '../..')
const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'))
const contract = () => read('scripts/contract.json')
const lock = current

test('candidate does not modify the production policy or marketplace source', () => {
  const before = contract()
  const c = candidateContract(before)
  assert.deepEqual(before, contract())
  assert.equal(c.baseline, '0.4.0-rc.1')
  assert.equal(c.upstream.commit, 'a27af8b2726eccfcbdbffc1c79b5100248bb81bc')
  assert.equal(c.upstream.tag, 'dsh-v0.4.0-rc.1')
  assert.equal(c.upstreamRepo, '.deploy-tmp/harness-040rc1')
  assert.deepEqual(candidates, [current])
  assert.deepEqual(candidateLock(c.baseline), lock)
  assert.deepEqual(c, before)
  assert.equal(c.cordis, '4.3.0')
  assert.equal(c.schemastery, '3.21.0')
  assert.equal(c.clientSlots.upstreamUniverse.entries.find(s => s.slot === 'plugins.item.control').kind, 'keyed')
  assert.equal(c.upstreamRows.total, 236)
  assert.equal(c.clientSlots.upstreamUniverse.total, 140)
  assert.equal(c.upstreamRows.entries.find(x => x.key === 'session').name, '@deepseek-ai/dsh-session-store')
  const delta = c.runtimeCompat.metadataDeltas[0]
  assert.equal(delta.publishedTarballSha256, before.runtimeCompat.metadataDeltas[0].publishedTarballSha256)
  assert.equal(delta.targetSourceCommit, c.upstream.commit)
  assert(delta.fields.every(x => x.to === c.baseline))
})

test('reject stale inputs, changed marketplace bytes and unreviewed profile changes', () => {
  for (const mutate of [
    c => { c.upstream.commit = '0'.repeat(40) },
    c => { c.upstream.rootVersion = '0.4.0' },
    c => { c.upstreamRepo = '.deploy-tmp/harness-030rc2' },
    c => { c.cordis = '4.2.0' },
    c => { c.upstream.packageManager = 'pnpm@latest' },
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

test('both native selections verify the committed overlay without changing it', () => {
  const overlay = () => read('scripts/snapshot-config/engine-overlay.json')
  const runtime = read('scripts/snapshot-config/snapshot-runtime.json')
  const original = overlay()
  for (const abi of ['arm64', 'x86_64']) {
    updateOverlay(original, abi)
    assert.deepEqual(original, overlay())
    assert.equal(runtime.baseTarballs[abi].sha256, lock.nodeBases[abi])
    assert.match(lock.assetsSha256[abi], /^[0-9a-f]{64}$/)
  }
  assert.notEqual(lock.assetsSha256.arm64, lock.assetsSha256.x86_64)
  assert.throws(() => updateOverlay(original, 'arm'), /invalid ABI/)
  for (const change of [
    m => { m.packages['@deepseek-ai/dsh-agent-loop'] = '0.3.0-rc.2' },
    m => { m.requiredUpstreamPatches[0].sourceCommit = '0'.repeat(40) },
    m => { m.pins['@earendil-works/pi-ai'] = '1.9.0' },
    m => { m.vendorTop['@deepseek-ai/cosmokit'] = '1.10.1' },
    m => { m.vendorTop['@deepseek-ai/dsh-cua'] = '0.4.0' },
    m => { m.vendorByAbi.arm64 = m.vendorByAbi.x86_64 },
    m => { m.vendorByAbi.x86_64.unreviewed = '1.0.0' },
    m => { m.nested.unreviewed = { dependency: '1.0.0' } },
    m => { m.assemblyInventory.rows.extra = 1 },
  ]) {
    const m = overlay()
    change(m)
    assert.throws(() => updateOverlay(m, 'arm64'))
  }
})

test('Node headers, runtime version, ABI and both Android bases stay locked together', () => {
  const runtime = read('scripts/snapshot-config/snapshot-runtime.json')
  const node = read('scripts/source-build/android-node-candidate.json')
  checkNodePin(runtime, node)
  for (const patch of [
    { nodeVersion: '24.18.0' }, { nodeMajor: 22 }, { nodeModuleVersion: 136 },
    { baseTarballs: { ...runtime.baseTarballs, arm64: runtime.baseTarballs.x86_64 } },
  ]) assert.throws(() => checkNodePin({ ...runtime, ...patch }, node), assert.AssertionError)
  node.packages['nodejs-lts'].version = '24.18.0-1'
  assert.throws(() => checkNodePin(runtime, node), /unreviewed Android Node/)
})

test('archived records are readable but never eligible in any build channel', () => {
  for (const code of [1, 2, 4, 5]) {
    const archived = read('scripts/source-build/harness-rc' + code + '.json')
    assert.equal(archived.version, '0.3.0-rc.' + code)
    assert.notEqual(archived.commit, lock.commit)
    for (const abi of ['arm64', 'x86_64']) assert.notEqual(archived.assetsSha256[abi], lock.assetsSha256[abi])
    for (const key of ['packagesSha256', 'publicationMapSha256']) assert.notEqual(archived[key], lock[key])
    assert.throws(() => candidateLock(archived.version), /unsupported candidate/)
    assert.throws(() => candidateRepo(archived.version), /unsupported candidate/)
  }
  for (const invalid of ['latest', '', undefined, '0.4.0', '0.4.0-rc.2', '0.3.0-rc.3']) {
    assert.throws(() => candidateLock(invalid), /unsupported candidate/)
  }
})

test('the isolated channel is main-only, disjoint from normal, preview and CUA artifacts', () => {
  const yaml = name => readFileSync(join(root, '.github/workflows', name + '.yml'), 'utf8').replaceAll('\r\n', '\n')
  const workflow = yaml('build-apk')
  assert.match(workflow, /harness_040rc1:\s+description:[^\n]+\s+type: boolean\s+default: false/)
  assert.match(workflow, /inputs\.harness_040rc1 && \(github.ref != 'refs\/heads\/main' \|\| inputs.node_candidate \|\| inputs.source_audit \|\| inputs.suffix != '-test2' \|\| inputs.version_code != '87'/)
  assert.match(workflow, /--branch "dsh-v\$DSH_CANDIDATE_VERSION"/)
  assert.match(workflow, /name: dsh-mobile-apk-\$\{\{ matrix.abi \}\}-preview-test2/)
  assert.match(workflow, /上传 APK 产物[^\n]+\n +if: \$\{\{ !inputs.harness_040rc1 \}\}/)
  for (const key of ['DSH_RC2_PREVIEW_2', 'DSH_RC2_CUA91', 'DSH_RC2_CUA92', 'DSH_RC2_CUA93']) {
    const guard = workflow.split('\n').find(line => line.trimStart().startsWith(key + ':'))
    for (const criterion of ['inputs.harness_040rc1', '!inputs.node_candidate', '!inputs.source_audit']) assert(guard.includes(criterion))
  }
  for (const name of ['build-apk', 'build-apk-debug-arm64', 'build-apk-debug-x86_64', 'build-apk-source', 'release',
    'candidate-040rc1-managed-cua95']) {
    assert.match(yaml(name), /node scripts\/source-build\/check-build-pin.mjs/)
    assert.doesNotMatch(yaml(name), /harness_rc\d|harness-rc\d+\.json|0\.3\.0-rc\./)
  }
  for (const name of ['candidate-rc2-cua-arm64', 'candidate-rc2-managed-cua-arm64', 'candidate-rc2-managed-cua93-arm64', 'release']) {
    assert.match(yaml(name), /uses: \.\/\.github\/workflows\/build-apk\.yml[^]*harness_040rc1: true/)
  }
  for (const name of ['build-apk', 'build-apk-debug-arm64', 'build-apk-debug-x86_64', 'build-apk-source', 'release']) {
    assert.match(yaml(name), /check-snapshot-pin\.py --abi .* --apk /)
  }
  for (const abi of ['arm64', 'x86_64']) {
    const debug = yaml('build-apk-debug-' + abi)
    assert.match(debug, /snapshot_source:[^\n]*\n[^\n]*\n\s+type: choice\s+options: \[tree, release\]\s+default: tree/)
    assert.match(debug, /if \[\[ "\$INPUT_SNAPSHOT_SOURCE" == "release" \]\]; then[^]*args\+=\(--from-release/)
    assert.match(debug, /check-snapshot-pin\.py --abi \S+ --apk "\$APK"[^]*actions\/upload-artifact/)
  }
  assert.match(yaml('release'), /\.version == \$pin\[0\]\.version and \.commit == \$pin\[0\]\.commit/)
  assert.match(readFileSync(join(root, 'app/build.gradle.kts'), 'utf8'), /^    minSdk = 28$/m)
})

test('SQLite evidence is current and historical records remain read-only', async () => {
  const { checkSqliteFixtures } = await import('./sync-rc1-runtime.mjs')
  const names = ['dsh-storage-sqlite', 'dsh-session-query-sqlite']
  const fixtures = read('scripts/patches/tests/fixtures/manifest.json').fixtures
  const before = structuredClone(fixtures)
  const key = names[1] + '-' + lock.version
  for (const mutate of [
    f => { delete f[key] },
    f => { f[names[0] + '-0.3.0-rc.2'].source = 'engine-tgz' },
    f => { f[key].source = 'synthetic' },
    f => { f[key].package = '@deepseek-ai/' + names[1] + '@0.2.2-rc.3' },
    f => { f[key].targets = {} },
    f => { f[key].patchIds = [] },
  ]) {
    const changed = structuredClone(fixtures)
    mutate(changed)
    assert.throws(() => checkSqliteFixtures(changed), assert.AssertionError)
  }
  checkSqliteFixtures(fixtures)
  assert.deepEqual(fixtures, before)
})

test('the same reviewed route inventory covers production and RC1 without policy mutation', async () => {
  const { rc1RoutePolicy, checkRc1Dispatch } = await import('./rc1-route-policy.mjs')
  const prod = read('scripts/api-route-auth-policy.json')
  const c = candidateContract(contract())
  const { upstreamRoutes, ...mobile } = rc1RoutePolicy(prod, c)
  assert.deepEqual(prod, read('scripts/api-route-auth-policy.json'))
  assert.deepEqual({ ...mobile, upstreamRoutes: prod.upstreamRoutes }, prod)
  assert.equal(upstreamRoutes.length, 29)
  const row = key => upstreamRoutes.find(r => r.expression === key)
  for (const key of ['API_PATH', 'channel', 'REMOTE_STREAM_MUX_PATH']) {
    assert.equal(row(key).authCallMarker, "auth: 'required'")
  }
  for (const key of ['ACCOUNT_PATH', 'UPLOAD_PATH']) {
    assert.equal(row(key).guardedBy, 'packages/client/connection/src/index.ts :: web :: API_PATH')
    assert.match(row(key).registrationMarker, /methods: \['POST'\]/)
  }
  assert.equal(row('CONNECT_PATH').bundleRowId, 'authentication-token')
  assert.equal(row('INSPECTOR_STALL_PROFILE_PATH').verdict, 'not-mounted')
  assert.equal(row("'/pairing/client.js'").verdict, 'public')
  assert.equal(row("'/'").verdict, 'protected')
  assert.match(row('`/pairing/${operation').authMarker, /requests\.poll/)
  assert.deepEqual(rc1RoutePolicy(prod, contract()), prod)
  const mixed = contract()
  mixed.upstream.commit = '0'.repeat(40)
  assert.throws(() => rc1RoutePolicy(prod, mixed), assert.AssertionError)
  assert.throws(() => rc1RoutePolicy({ ...prod, upstreamRoutes: prod.upstreamRoutes.slice(1) }, c), /Re-review/)
  assert.throws(() => checkRc1Dispatch(import.meta.dirname, ''), { code: 'ENOENT' })
})
