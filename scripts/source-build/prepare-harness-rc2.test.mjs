import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { stage } from '../../plugins/dsh-android-phone-control/cua-rc2/stage.mjs'
import { code95Identity, localCuaIdentity, localCuaStage, current, stageCandidatePeers } from './harness-candidate.mjs'
import { prepareVendorPeers } from './prepare-vendor-peers.mjs'

const { candidateContract } = await import('./prepare-harness-rc1.mjs')
const root = join(import.meta.dirname, '../..')
const load = path => JSON.parse(readFileSync(join(root, path)))
const contract = () => candidateContract(load('scripts/contract.json'))
const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rc2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const rc1 = load('scripts/source-build/harness-rc1.json')
const rc5 = load('scripts/source-build/harness-rc5.json')

test('staged mobile peer and lock roots agree; no production development dependency changes', t => {
  const dir = temp(t)
  const repos = Object.keys(current.devPins)
  const all = [...repos, 'plugins/dsh-session-delete']
  for (const repo of all) {
    mkdirSync(join(dir, repo), { recursive: true })
    for (const file of ['package.json', 'package-lock.json']) copyFileSync(join(root, repo, file), join(dir, repo, file))
  }
  const gaps = load('scripts/contract-pin-gaps.json').gaps
  stageCandidatePeers(dir, gaps, repos, current.version)
  for (const repo of all) {
    const manifest = JSON.parse(readFileSync(join(dir, repo, 'package.json')))
    const lock = JSON.parse(readFileSync(join(dir, repo, 'package-lock.json')))
    assert.deepEqual(manifest.peerDependencies, lock.packages[''].peerDependencies)
    assert.deepEqual(manifest.devDependencies, load(repo + '/package.json').devDependencies)
    assert(Object.values(manifest.peerDependencies).includes(current.version))
  }
  stageCandidatePeers(dir, gaps, repos, current.version)
  assert.throws(() => stageCandidatePeers(dir, gaps, repos, rc5.version), /unsupported candidate/)
  const file = join(dir, repos[0], 'package.json')
  const pkg = JSON.parse(readFileSync(file))
  const manifestLock = join(dir, repos[0], 'package-lock.json')
  const pin = JSON.parse(readFileSync(manifestLock))
  const peer = Object.keys(pkg.peerDependencies).find(name => name.startsWith('@deepseek-ai/dsh-'))
  pkg.peerDependencies[peer] = pin.packages[''].peerDependencies[peer] = '*'
  writeFileSync(file, JSON.stringify(pkg))
  writeFileSync(manifestLock, JSON.stringify(pin))
  assert.throws(() => stageCandidatePeers(dir, gaps, repos, current.version), /unexpected DSH peers/)
})

test('Vendor manifests match reviewed bytes; never permit a mixed commit', t => {
  const dir = temp(t)
  mkdirSync(join(dir, 'scripts'))
  const c = contract()
  const stage = () => writeFileSync(join(dir, 'scripts/contract.json'), JSON.stringify(c))
  for (const name of Object.keys(current.vendorManifests)) {
    mkdirSync(join(dir, 'vendor', name), { recursive: true })
    const path = join('vendor', name, 'package.json')
    copyFileSync(join(root, path), join(dir, path))
  }
  stage()
  assert.deepEqual(prepareVendorPeers(dir), [])
  for (const [name, digest] of Object.entries(current.vendorManifests)) {
    assert.equal(createHash('sha256').update(readFileSync(join(dir, 'vendor', name, 'package.json'))).digest('hex'), digest)
  }
  c.upstream.commit = rc1.commit
  stage()
  assert.throws(() => prepareVendorPeers(dir), /exact staged/)
})

test('local managed CUA is opt-in and binds both ABIs to the isolated managed profile', t => {
  const dir = temp(t)
  const inputs = join(dir, '.deploy-tmp/rc1-inputs.json')
  const manifest = join(dir, 'plugins/dsh-android-phone-control/package.json')
  for (const file of [inputs, manifest]) mkdirSync(dirname(file), { recursive: true })
  const env = { DSH_RC2_CUA_LOCAL: 'true', DSH_CANDIDATE_VERSION: current.version }
  assert.equal(localCuaStage(dir, 'arm64', {}), false)
  for (const key of ['GITHUB_ACTIONS', 'DSH_RC2_PREVIEW_2', 'DSH_PREVIEW_3', 'DSH_RC2_CUA91', 'DSH_RC2_CUA92', 'DSH_RC2_CUA93', 'DSH_RC2_CUA94']) {
    assert.throws(() => localCuaIdentity('arm64', current.version, { ...env, [key]: 'true' }), /invalid local/)
  }
  assert.throws(() => localCuaIdentity('arm64', rc1.version, env), /invalid local/)
  assert.throws(() => localCuaIdentity('x64', current.version, env), /invalid local/)
  for (const abi of ['arm64', 'x86_64']) {
    const identity = localCuaIdentity(abi, current.version, env)
    assert.deepEqual(identity, { versionCode: 95, versionName: '0.15.0-preview-cua-local95' })
    const proof = { ...identity, stage: 'inputs-only', version: current.version, commit: current.commit, abi }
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

test('CUA95 dispatch pins the upstream workflow, checkout, input, engine, ABI and staged proof', t => {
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
      GITHUB_WORKFLOW_REF: 'kelai141/dsh-mobile-apk/.github/workflows/candidate-040rc1-managed-cua95.yml@refs/heads/main',
      DSH_RC2_CUA95: 'true', DSH_CUA95_ABI: abi, DSH_CUA95_EXPECTED_SHA: source, DSH_CANDIDATE_VERSION: current.version,
    }
    const identity = code95Identity(abi, current.version, source, env)
    assert.throws(() => code95Identity(abi, current.version, source, { ...env, DSH_CANDIDATE_VERSION: rc1.version }), /mixed CUA95/)
    assert.throws(() => localCuaIdentity(abi, current.version, { DSH_RC2_CUA_LOCAL: 'true', DSH_CANDIDATE_VERSION: '0.4.0' }))
    assert.deepEqual(identity, localCuaIdentity(abi, current.version, { DSH_RC2_CUA_LOCAL: 'true' }))
    const proof = { ...identity, stage: 'inputs-only', source, abi, version: current.version, commit: current.commit }
    writeFileSync(inputs, JSON.stringify(proof))
    assert.equal(localCuaStage(dir, abi, env), true)
    writeFileSync(inputs, JSON.stringify({ ...proof, source: other }))
    assert.throws(() => localCuaStage(dir, abi, env), /expected_sha/)
    assert.throws(() => code95Identity(abi, rc1.version, source, env), /requires the current Harness pin/)
    assert.throws(() => code95Identity(abi, rc5.version, source, { ...env, DSH_CANDIDATE_VERSION: rc5.version }), /requires the current Harness pin/)
    assert.throws(() => localCuaIdentity(abi, rc5.version, { DSH_RC2_CUA_LOCAL: 'true' }), /invalid local managed CUA/)
    assert.throws(() => code95Identity('both', current.version, source, { ...env, DSH_CUA95_ABI: 'both' }), /ABI/)
    assert.throws(() => code95Identity(abi, current.version, 'a'.repeat(39), {
      ...env, GITHUB_SHA: 'a'.repeat(39), GITHUB_WORKFLOW_SHA: 'a'.repeat(39), DSH_CUA95_EXPECTED_SHA: 'a'.repeat(39),
    }), /expected_sha/)
    for (const patch of [
      { GITHUB_ACTIONS: '' }, { GITHUB_REPOSITORY: 'fork/dsh-mobile-apk' }, { GITHUB_EVENT_NAME: 'push' },
      { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/tags/main' }, { GITHUB_WORKFLOW_REF: 'other' },
      { GITHUB_SHA: other }, { GITHUB_WORKFLOW_SHA: other }, { DSH_CUA95_EXPECTED_SHA: '' },
      { DSH_CUA95_EXPECTED_SHA: other }, { DSH_CUA95_ABI: abi === 'arm64' ? 'x86_64' : 'arm64' },
      { DSH_RC2_CUA_LOCAL: 'true' }, { DSH_RC2_PREVIEW_2: 'true' }, { DSH_PREVIEW_3: 'true' }, { DSH_RC2_CUA91: 'true' },
      { DSH_RC2_CUA92: 'true' }, { DSH_RC2_CUA93: 'true' }, { DSH_CUA93_EXPECTED_SHA: source },
      { DSH_RC2_CUA94: 'true' }, { DSH_CUA94_EXPECTED_SHA: source },
    ]) assert.throws(() => code95Identity(abi, current.version, source, { ...env, ...patch }), /CUA95/)
  }
})

test('CUA95 has only manual dual-ABI artifact delivery, with provenance checked before LFS', () => {
  const workflow = readFileSync(join(root, '.github/workflows/candidate-040rc1-managed-cua95.yml'), 'utf8').replaceAll('\r\n', '\n')
  assert.match(workflow, /\non:\n  workflow_dispatch:\n    inputs:\n      expected_sha:\n[^\n]+\n        type: string\n        required: true\n\npermissions:\n  contents: read\n\njobs:/)
  assert.doesNotMatch(workflow, /: write|secrets\.|gh release (?:create|upload)|workflow_call|DSH_RC2_CUA_LOCAL/)
  assert.match(workflow, /github\.repository == 'kelai141\/dsh-mobile-apk' && !github\.event\.repository\.fork && github\.ref == 'refs\/heads\/main'/)
  assert.match(workflow, /abi: \[arm64, x86_64\]/)
  assert.match(workflow, /DSH_CUA95_EXPECTED_SHA: \$\{\{ inputs\.expected_sha \}\}/)
  assert.match(workflow, /persist-credentials: false\s+lfs: false[^]*check-cua95-dispatch\.mjs[^]*refs\/remotes\/origin\/main[^]*git lfs pull/)
  assert.match(workflow, /build-managed-cua-local\.sh[^]*--abi "\$DSH_CUA95_ABI"[^]*upload-artifact@v4[^]*\/\*\.apk[^]*\/SHA256SUMS[^]*\/rc1-proof\.json[^]*if-no-files-found: error/)
})

test('CUA gate builds the parent and primes the offline Rust fixture outside the staging tree', () => {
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
