import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { stage } from '../../plugins/dsh-android-phone-control/cua-rc2/stage.mjs'
import { candidateLock, code94Identity, localCuaIdentity, localCuaStage, rc1, rc2, rc5, stageCandidatePeers } from './harness-candidate.mjs'
import { rc1RoutePolicy } from './rc1-route-policy.mjs'
import { prepareVendorPeers } from './prepare-vendor-peers.mjs'

process.env.DSH_CANDIDATE_VERSION = rc2.version
const { candidateContract } = await import('./prepare-harness-rc1.mjs')
const root = join(import.meta.dirname, '../..')
const load = path => JSON.parse(readFileSync(join(root, path)))
const contract = () => candidateContract(load('scripts/contract.json'))
const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rc2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('RC2 and RC1 select distinct locked packages; no unknown or mixed targets', () => {
  const c = contract()
  const lock = candidateLock(c.baseline)
  assert.equal(c.baseline, '0.3.0-rc.2')
  assert.equal(c.upstream.tag, 'dsh-v0.3.0-rc.2')
  assert.equal(c.upstream.commit, '3c8592f5417a5cb74e52832ac656260f3a3b58ee')
  assert.equal(lock.stale['@deepseek-ai/dsh-cua-bundle'], rc1.version)
  assert.equal(c.upstreamRows.total, 229)
  assert.equal(c.clientSlots.upstreamUniverse.total, 130)
  assert.equal(c.clientSlots.upstreamUniverse.entries.find(s => s.slot === 'plugins.item.control').kind, 'keyed')
  assert.deepEqual(load('scripts/contract.json'), c)
  assert.deepEqual(candidateLock(rc1.version), rc1)
  assert.throws(() => candidateLock('latest'), /unsupported candidate/)
  for (const hash of [lock.lockSha256, lock.packagesSha256, lock.publicationMapSha256,
    lock.assetsSha256.arm64, lock.assetsSha256.x86_64]) assert.match(hash, /^[a-f0-9]{64}$/)
  assert.notEqual(lock.assetsSha256.arm64, lock.assetsSha256.x86_64)
  for (const abi of ['arm64', 'x86_64']) {
    assert.notEqual(lock.assetsSha256[abi], rc1.assetsSha256[abi])
    assert.equal(lock.nodeBases[abi], rc1.nodeBases[abi])
  }
  const policy = load('scripts/api-route-auth-policy.json')
  assert.equal(rc1RoutePolicy(policy, c).upstreamRoutes.length, 29)
  c.upstream.commit = rc1.commit
  assert.throws(() => rc1RoutePolicy(policy, c), assert.AssertionError)
})

test('staged mobile peer and lock roots agree; no production development dependency changes', t => {
  const dir = temp(t)
  const repos = Object.keys(rc1.devPins)
  const all = [...repos, 'plugins/dsh-session-delete']
  for (const repo of all) {
    mkdirSync(join(dir, repo), { recursive: true })
    for (const file of ['package.json', 'package-lock.json']) copyFileSync(join(root, repo, file), join(dir, repo, file))
  }
  const gaps = load('scripts/contract-pin-gaps.json').gaps
  stageCandidatePeers(dir, gaps, repos, rc2.version)
  for (const repo of all) {
    const manifest = JSON.parse(readFileSync(join(dir, repo, 'package.json')))
    const lock = JSON.parse(readFileSync(join(dir, repo, 'package-lock.json')))
    assert.deepEqual(manifest.peerDependencies, lock.packages[''].peerDependencies)
    assert.deepEqual(manifest.devDependencies, load(repo + '/package.json').devDependencies)
    assert(Object.values(manifest.peerDependencies).includes('0.2.2-rc.3 || 0.3.0-rc.2'))
  }
  stageCandidatePeers(dir, gaps, repos, rc2.version)
  const file = join(dir, repos[0], 'package.json')
  const pkg = JSON.parse(readFileSync(file))
  const manifestLock = join(dir, repos[0], 'package-lock.json')
  const pin = JSON.parse(readFileSync(manifestLock))
  const peer = Object.keys(pkg.peerDependencies).find(name => name.startsWith('@deepseek-ai/dsh-'))
  pkg.peerDependencies[peer] = pin.packages[''].peerDependencies[peer] = '*'
  writeFileSync(file, JSON.stringify(pkg))
  writeFileSync(manifestLock, JSON.stringify(pin))
  assert.throws(() => stageCandidatePeers(dir, gaps, repos, rc2.version), /unexpected DSH peers/)
})

test('RC2 vendor deltas match reviewed bytes; never permit a mixed commit', t => {
  const dir = temp(t)
  mkdirSync(join(dir, 'scripts'))
  const c = contract()
  const stage = () => writeFileSync(join(dir, 'scripts/contract.json'), JSON.stringify(c))
  for (const name of Object.keys(rc2.vendorManifests)) {
    mkdirSync(join(dir, 'vendor', name), { recursive: true })
    const path = join('vendor', name, 'package.json')
    copyFileSync(join(root, path), join(dir, path))
  }
  stage()
  assert.deepEqual(prepareVendorPeers(dir), [])
  for (const [name, digest] of Object.entries(rc2.vendorManifests)) {
    assert.equal(createHash('sha256').update(readFileSync(join(dir, 'vendor', name, 'package.json'))).digest('hex'), digest)
  }
  c.upstream.commit = rc1.commit
  stage()
  assert.throws(() => prepareVendorPeers(dir), /exact staged/)
})

test('Isolated RC2 preview is opt-in, main only, not combinable with other candidates or release paths', () => {
  const workflow = readFileSync(join(root, '.github/workflows/build-apk.yml'), 'utf8')
  assert.match(workflow, /harness_rc2:\s+description:[^\n]+\s+type: boolean\s+default: false/)
  assert.match(workflow, /inputs.harness_rc2 && \(github.ref != 'refs\/heads\/main' \|\| inputs.harness_rc1 .*inputs.suffix != '-test2' .*inputs.version_code != '87'/)
  assert.match(workflow, /DSH_CANDIDATE_VERSION: .*inputs.harness_rc1 && '0.3.0-rc.1' \|\| '0.3.0-rc.2'/)
  assert.match(workflow, /--branch "dsh-v\$DSH_CANDIDATE_VERSION"/)
  assert.match(workflow, /上传 APK 产物[^\n]+\n +if: .* !inputs.harness_rc1 && !inputs.harness_rc2 /)
})

test('local managed CUA is opt-in and binds both ABIs to the isolated RC2 profile', t => {
  const dir = temp(t)
  const inputs = join(dir, '.deploy-tmp/rc1-inputs.json')
  const manifest = join(dir, 'plugins/dsh-android-phone-control/package.json')
  for (const file of [inputs, manifest]) mkdirSync(dirname(file), { recursive: true })
  const env = { DSH_RC2_CUA_LOCAL: 'true', DSH_CANDIDATE_VERSION: rc2.version }
  assert.equal(localCuaStage(dir, 'arm64', {}), false)
  for (const key of ['GITHUB_ACTIONS', 'DSH_RC2_PREVIEW_2', 'DSH_RC2_CUA91', 'DSH_RC2_CUA92', 'DSH_RC2_CUA93']) {
    assert.throws(() => localCuaIdentity('arm64', rc2.version, { ...env, [key]: 'true' }), /invalid local/)
  }
  assert.throws(() => localCuaIdentity('arm64', rc1.version, env), /invalid local/)
  assert.throws(() => localCuaIdentity('x64', rc2.version, env), /invalid local/)
  for (const abi of ['arm64', 'x86_64']) {
    const identity = localCuaIdentity(abi, rc2.version, env)
    assert.deepEqual(identity, { versionCode: 94, versionName: '0.15.0-preview-cua-local94' })
    const proof = { ...identity, stage: 'inputs-only', version: rc2.version, commit: rc2.commit, abi }
    const pkg = { main: 'lib/android-cua-production.mjs', exports: { '.': './lib/android-cua-production.mjs' } }
    writeFileSync(inputs, JSON.stringify(proof))
    writeFileSync(manifest, JSON.stringify(pkg))
    assert.equal(localCuaStage(dir, abi, env), true)
    for (const drift of [{ abi: 'mixed' }, { versionCode: 93 }, { versionName: '0.15.0-preview-cua-test93' },
      { commit: rc1.commit }, { stage: 'apk-not-device-tested' }]) {
      writeFileSync(inputs, JSON.stringify({ ...proof, ...drift }))
      assert.throws(() => localCuaStage(dir, abi, env), /expected isolated/)
    }
    writeFileSync(inputs, JSON.stringify(proof))
    for (const drift of [{ main: 'lib/index.js' }, { exports: { '.': './lib/index.js' } }]) {
      writeFileSync(manifest, JSON.stringify({ ...pkg, ...drift }))
      assert.throws(() => localCuaStage(dir, abi, env), /expected isolated/)
    }
  }
})

test('CUA94 dispatch pins the upstream workflow, checkout, input, engine, ABI and staged proof', t => {
  const dir = temp(t)
  const inputs = join(dir, '.deploy-tmp/rc1-inputs.json')
  const manifest = join(dir, 'plugins/dsh-android-phone-control/package.json')
  for (const file of [inputs, manifest]) mkdirSync(dirname(file), { recursive: true })
  const main = 'lib/android-cua-production.mjs'
  writeFileSync(manifest, JSON.stringify({ main, exports: { '.': './' + main } }))
  const source = 'a'.repeat(40), other = 'b'.repeat(40)
  for (const abi of ['arm64', 'x86_64']) {
    const env = {
      GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'kelai141/dsh-mobile-apk', GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main', GITHUB_SHA: source, GITHUB_WORKFLOW_SHA: source,
      GITHUB_WORKFLOW_REF: 'kelai141/dsh-mobile-apk/.github/workflows/candidate-rc2-managed-cua94.yml@refs/heads/main',
      DSH_RC2_CUA94: 'true', DSH_CUA94_ABI: abi, DSH_CUA94_EXPECTED_SHA: source, DSH_CANDIDATE_VERSION: rc2.version,
    }
    const identity = code94Identity(abi, rc2.version, source, env)
    assert.deepEqual(identity, localCuaIdentity(abi, rc2.version, { DSH_RC2_CUA_LOCAL: 'true' }))
    const proof = { ...identity, stage: 'inputs-only', source, abi, version: rc2.version, commit: rc2.commit }
    writeFileSync(inputs, JSON.stringify(proof))
    assert.equal(localCuaStage(dir, abi, env), true)
    writeFileSync(inputs, JSON.stringify({ ...proof, source: other }))
    assert.throws(() => localCuaStage(dir, abi, env), /expected_sha/)
    assert.throws(() => code94Identity(abi, rc1.version, source, env), /requires RC2/)
    assert.throws(() => code94Identity(abi, rc5.version, source, { ...env, DSH_CANDIDATE_VERSION: rc5.version }), /requires RC2/)
    assert.throws(() => localCuaIdentity(abi, rc5.version, { DSH_RC2_CUA_LOCAL: 'true' }), /invalid local managed CUA/)
    assert.throws(() => code94Identity('both', rc2.version, source, { ...env, DSH_CUA94_ABI: 'both' }), /ABI/)
    assert.throws(() => code94Identity(abi, rc2.version, 'a'.repeat(39), {
      ...env, GITHUB_SHA: 'a'.repeat(39), GITHUB_WORKFLOW_SHA: 'a'.repeat(39), DSH_CUA94_EXPECTED_SHA: 'a'.repeat(39),
    }), /expected_sha/)
    for (const patch of [
      { GITHUB_ACTIONS: '' }, { GITHUB_REPOSITORY: 'fork/dsh-mobile-apk' }, { GITHUB_EVENT_NAME: 'push' },
      { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/tags/main' }, { GITHUB_WORKFLOW_REF: 'other' },
      { GITHUB_SHA: other }, { GITHUB_WORKFLOW_SHA: other }, { DSH_CUA94_EXPECTED_SHA: '' },
      { DSH_CUA94_EXPECTED_SHA: other }, { DSH_CUA94_ABI: abi === 'arm64' ? 'x86_64' : 'arm64' },
      { DSH_RC2_CUA_LOCAL: 'true' }, { DSH_RC2_PREVIEW_2: 'true' }, { DSH_RC2_CUA91: 'true' },
      { DSH_RC2_CUA92: 'true' }, { DSH_RC2_CUA93: 'true' }, { DSH_CUA93_EXPECTED_SHA: source },
    ]) assert.throws(() => code94Identity(abi, rc2.version, source, { ...env, ...patch }), /CUA94/)
  }
})

test('CUA94 has only manual dual-ABI artifact delivery, with provenance checked before LFS', () => {
  const workflow = readFileSync(join(root, '.github/workflows/candidate-rc2-managed-cua94.yml'), 'utf8').replaceAll('\r\n', '\n')
  assert.match(workflow, /\non:\n  workflow_dispatch:\n    inputs:\n      expected_sha:\n[^\n]+\n        type: string\n        required: true\n\npermissions:\n  contents: read\n\njobs:/)
  assert.doesNotMatch(workflow, /: write|secrets\.|gh release (?:create|upload)|workflow_call|DSH_RC2_CUA_LOCAL/)
  assert.match(workflow, /github\.repository == 'kelai141\/dsh-mobile-apk' && !github\.event\.repository\.fork && github\.ref == 'refs\/heads\/main'/)
  assert.match(workflow, /abi: \[arm64, x86_64\]/)
  assert.match(workflow, /DSH_CUA94_EXPECTED_SHA: \$\{\{ inputs\.expected_sha \}\}/)
  assert.match(workflow, /persist-credentials: false\s+lfs: false[^]*check-cua94-dispatch\.mjs[^]*refs\/remotes\/origin\/main[^]*git lfs pull/)
  assert.match(workflow, /build-managed-cua-local\.sh[^]*--abi "\$DSH_CUA94_ABI"[^]*upload-artifact@v4[^]*\/\*\.apk[^]*\/SHA256SUMS[^]*\/rc1-proof\.json[^]*if-no-files-found: error/)
})

test('RC2 CUA gate builds the parent and primes the offline Rust fixture outside the staging tree', () => {
  const workflow = readFileSync(join(root, '.github/workflows/build-apk.yml'), 'utf8')
  const gate = workflow.split('plugin=plugins/dsh-android-phone-control')[1].split('opts=()')[0]
  assert.match(gate, /cp -R --parents "\$plugin" native\/phone-control-core scripts\/profile-web.cordis.patch.yml/)
  assert.match(gate, /\(\s+cd "\$test_root"[^]*install-project-dependencies\.mjs[^]*npm --prefix "\$plugin" run build[^]*cargo fetch --locked[^]*cd "\$plugin\/cua-rc2"\s+npm ci --ignore-scripts\s+CUA_NATIVE_FIXTURE=1 npm test\s+\)\s*$/)
})

test('execution map covers the default, managed and both isolated Android CUA timing modes', t => {
  // Use the same checker and stage as build-apk.yml, before staging the engine or running Gradle.
  // Copy tracked inputs only: no LFS bases, installed dependencies or compiled lib.
  const dir = temp(t)
  const paths = execFileSync('git', ['ls-files', '-z', '--', '.', ':!base', ':!keystore'], { cwd: root, encoding: 'utf8' })
  for (const path of paths.split('\0').filter(Boolean)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    copyFileSync(join(root, path), join(dir, path))
  }
  const check = () => execFileSync(process.execPath, ['scripts/check-code-map.mjs'], { cwd: dir, stdio: 'inherit' })
  const phone = 'plugins/dsh-android-phone-control/'
  const profile = 'scripts/profile-web.cordis.patch.yml'
  const c = contract()
  mkdirSync(join(dir, '.deploy-tmp'), { recursive: true })
  writeFileSync(join(dir, 'scripts/contract.json'), JSON.stringify(c))
  writeFileSync(join(dir, '.deploy-tmp/rc1-inputs.json'),
    JSON.stringify({ stage: 'inputs-only', version: c.baseline, commit: c.upstream.commit }))
  const generated = ['src/android-cua.mjs', 'src/virtual.mjs'].map(name => join(dir, phone, name))
  assert(generated.every(file => !existsSync(file)))
  check()
  for (const [timings, managed] of [[false, false], [true, false], [false, true]]) {
    stage(dir, 'virtual-1', timings, managed)
    assert(generated.every(file => existsSync(file)))
    const entry = join(dir, phone, 'src/android-cua-production.mjs')
    assert.equal(existsSync(entry), managed)
    check()
    if (managed) rmSync(entry)
    for (const file of generated) rmSync(file)
    for (const path of [profile, phone + 'package.json', phone + 'tsconfig.json']) copyFileSync(join(root, path), join(dir, path))
  }
})
