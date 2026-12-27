// One PR exception. Release and any other upgrade still require both device pairs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { candidateContract, checkNodePin, checkOverlay } from './check-build-pin.mjs'

export const BASE = '5912e91d7366981874942e4d0bf0599a3b02e689'
export const OLD = '3c8592f5417a5cb74e52832ac656260f3a3b58ee'
export const NEXT = 'a27af8b2726eccfcbdbffc1c79b5100248bb81bc'
export const PLAN = 'a905064eb345675778c8d231faa63923b12d63ead34530e8053e7a4838e0ac0c'
export const EVIDENCE = 'docs/adapt/harness-evidence'
export const ABIS = ['x86_64', 'arm64']
export const versionName = '0.15.0-preview-cua-local95'
export const apkName = abi => 'dsh-mobile-apk-v' + versionName + '-' + abi + '.apk'
export const hash = bytes => createHash('sha256').update(bytes).digest('hex')
// The published CLI includes these two TypeScript entry points. The snapshot
// replaces only their /usr/bin/env shebang with the Android runtime path.
export const cliSources = {
  'src/bin.ts': {
    npm: '19904398fb12e9299597b3ea78111b5d43987983c39859280fd65142c0e81ac5',
    android: '2794849d31f738ac4f3d888a12fa3ad814e50cf00f361dc2381f5ebd2eb3c21b',
  },
  'src/installed-bin.ts': {
    npm: 'e37d9ccfc2df8b2023b2f4543f96673f43afa7c61688fe302b859ccc65ccbfc4',
    android: '8bf8600aa059b480bd22124e100f6062c2022677ae947ced707d81512e3ae864',
  },
}
const verifier = 'scripts/source-build/verify-rc1-apk.py'
const fullCommit = /^[0-9a-f]{40}$/
const sha = /^[a-f0-9]{64}$/
const data = value => Buffer.from(JSON.stringify(value, null, 2) + '\n')
export const root = resolve(import.meta.dirname, '../..')
const git = (cwd, ...args) => execFileSync('git', ['--no-replace-objects', ...args], { cwd, maxBuffer: 16 * 1024 * 1024 })
const blob = (cwd, ref, path) => git(cwd, 'show', ref + ':' + path)
const keys = (record, expected, label) => {
  assert(record && typeof record === 'object' && !Array.isArray(record), 'missing ' + label)
  assert.deepEqual(Object.keys(record).sort(), [...expected].sort(), 'unexpected or missing ' + label + ' fields')
}
function digest(value, label) {
  assert(typeof value === 'string' && sha.test(value) && !/^(.)\1+$/.test(value), 'invalid SHA-256: ' + label)
  return value
}

export function checkSource(source, head, cwd = root, base = BASE) {
  assert(fullCommit.test(source) && fullCommit.test(head), 'invalid build source or PR head')
  git(cwd, 'merge-base', '--is-ancestor', base, source)
  git(cwd, 'merge-base', '--is-ancestor', source, head)
  // Compare committed trees, including modes and deletions, never the synthetic PR merge.
  const changed = git(cwd, 'diff', '--no-renames', '--no-ext-diff', '--ignore-submodules=none',
    '--name-only', '-z', source, head, '--', '.', ':(top,exclude)' + EVIDENCE + '/**')
  assert.equal(changed.length, 0, 'build source differs from PR HEAD outside ' + EVIDENCE)
}

export function inputs(head, cwd = root) {
  const get = name => blob(cwd, head, name)
  const json = name => JSON.parse(get(name))
  const profile = json('scripts/source-build/shell-test-profiles.json')['-cua-local95']
  assert.deepEqual(profile, { versionName, versionCode: 95 }, 'missing fixed Code 95 test identity')
  const pin = json('scripts/source-build/harness-040rc1.json')
  const android = json('scripts/source-build/android-node-candidate.json')
  const runtime = json('scripts/snapshot-config/snapshot-runtime.json')
  const contract = get('scripts/contract.json')
  const overlay = get('scripts/snapshot-config/engine-overlay.json')
  const inventory = JSON.parse(overlay)
  assert.equal(pin.commit, NEXT)
  assert.equal(pin.version, '0.4.0-rc.1')
  assert.equal(pin.lockSha256, '88b40220178458517c960c51cecaa731983d906430e1f2ea82c61036cf7425e0')
  candidateContract(JSON.parse(contract))
  checkNodePin(runtime, android)
  for (const abi of ABIS) checkOverlay(inventory, abi)
  const licenses = git(cwd, 'ls-tree', '--name-only', '-r', head, '--', 'LICENSES').toString()
    .split('\n').filter(name => name.endsWith('.txt'))
  assert(licenses.length, 'missing license inputs')
  return {
    pin, android, inventory, patchPaths: enginePatches(json('scripts/patches/registry.json')), nodeVersion: runtime.nodeVersion, verifierSha256: hash(get(verifier)),
    contract: hash(contract), overlay: hash(overlay),
    licenses: Object.fromEntries(licenses.map(path => ['assets/licenses/' + path.slice('LICENSES/'.length), hash(get(path))])),
  }
}

const dsh = 'node_modules/@deepseek-ai/dsh-'
const loop = dsh + 'agent-loop/lib/index.js'

export function enginePatches(registry) {
  return new Set(registry.patches.filter(p => p.scope === 'engine').flatMap(p => [p.target, ...(p.additionalTargets ?? [])])
    .map(path => path.replace(/^usr\/lib\/node_modules\/@deepseek-ai\/dsh\//, '')))
}

function checkEngine({ engine, upstreamAssets: assets, upstreamPaths, engineAssetReplay: replay }, abi,
  { pin, inventory, patchPaths }) {
  const fixed = { base: pin.basePatchSha256, 'web-app': pin.webPatchSha256,
    'cua.patch.yml': pin.cuaPatchSha256, 'presets/chat.patch.yml': pin.chatPatchSha256,
    'tool-bash/lib/index.js': pin.bashToolSha256, ...pin.terminalAssets }
  for (const [key, expected] of Object.entries(fixed)) assert.equal(assets[key], expected, 'upstream ' + key)
  const react = ['', '.react', '.react-dom', '.react-dom-client', '.react-jsx-runtime', '.react-virtual', '.rolldown-runtime']
    .map(suffix => 'package/lib/client' + suffix + '.js')
  const web = Object.keys(assets).filter(key => /^assets\/[\w.-]+\.(?:js|css)$/.test(key))
  assert(web.some(name => name.endsWith('.js')), 'missing web entry')
  keys(assets, [...Object.keys(fixed), ...react, ...web], 'upstreamAssets')
  // npm inputs and browser output can differ after Chrome 83 lowering.
  // Bind every upstream key to its own engine file and every replay to its
  // stage and embedded bytes, including files outside upstreamAssets.
  const paths = { base: dsh + 'base/cordis.patch.yml', 'web-app': dsh + 'web-app/cordis.patch.yml',
    'cua.patch.yml': dsh + 'web-app/cua.patch.yml', 'presets/chat.patch.yml': dsh + 'web-app/presets/chat.patch.yml' }
  for (const key of ['tool-bash/lib/index.js', ...Object.keys(pin.terminalAssets)]) paths[key] = dsh + key
  for (const key of react) paths[key] = dsh + 'client-ui-react/' + key.slice('package/'.length)
  for (const key of web) paths[key] = dsh + 'web-frontend/dist/' + key
  assert.deepEqual(upstreamPaths, paths, 'wrong upstream asset paths')
  for (const [key, path] of Object.entries(paths)) {
    const row = replay[path]
    assert.equal(row?.upstream, digest(assets[key], key), 'wrong npm input ' + key)
    const webEntry = key.startsWith('assets/') && key.endsWith('.js')
    const lower = webEntry || key === 'client-ui-tool/lib/client.js' || key === 'package/lib/client.react-dom-client.js'
    assert.equal(row.upstream !== row.patched, webEntry, 'unexpected RC patch ' + key)
    assert.equal(row.patched !== row.replayed, lower, 'unexpected Chrome 83 conversion ' + key)
  }
  for (const path of [loop, dsh + 'web-frontend/dist/index.html', ...Object.keys(cliSources), ...patchPaths]) {
    assert(Object.hasOwn(replay, path), 'missing replay ' + path)
  }
  for (const [path, row] of Object.entries(replay)) {
    assert(/^[\w@.+-]+(?:\/[\w@.+-]+)*$/.test(path) && !path.split('/').some(x => x === '.' || x === '..')
      && (path.startsWith(dsh) || path.startsWith('lib/') || Object.hasOwn(cliSources, path) || patchPaths.has(path)), 'invalid replay path')
    const upstream = digest(row.upstream, path)
    const patched = digest(row.patched, path)
    const embedded = digest(engine[path], path)
    assert.deepEqual(row, { upstream, patched, replayed: embedded, stage: embedded, embedded }, 'replay mismatch ' + path)
    if (Object.hasOwn(cliSources, path)) {
      assert.equal(upstream, cliSources[path].npm, 'wrong CLI source ' + path)
      assert.equal(embedded, cliSources[path].android, 'wrong Android shebang replay ' + path)
    }
    if (path === loop) assert.notEqual(patched, upstream, 'missing managed capture patch')
    else if (!patchPaths.has(path)) assert.equal(patched, upstream, 'unexpected patch ' + path)
  }
  for (const [kind, expected] of Object.entries(pin.runtimeAssets)) {
    assert.equal(engine[dsh + kind + '/lib/index.js'], expected, 'wrong runtime override ' + kind)
  }
  const files = [...Object.keys(replay), 'node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm']
  const arch = abi === 'arm64' ? 'arm64' : 'x64'
  const koffi = '@koromix/koffi-android-' + arch
  files.push('node_modules/' + koffi + '/android_' + arch + '/koffi.node')
  const expected = { 'package.json': pin.version }
  for (const [name, version] of Object.entries(inventory.packages)) {
    if (/^@deepseek-ai\/(?:dsh(?:-|$)|cordis(?:-plugin-|$)|schemastery$)/.test(name)) {
      expected['node_modules/' + name + '/package.json'] = version
    }
  }
  for (const [name, version] of Object.entries({ ...pin.vendor, [koffi]: pin.vendor.koffi, '@earendil-works/pi-ai': pin.piAi })) {
    expected['node_modules/' + name + '/package.json'] = version
  }
  keys(engine, [...Object.keys(expected), ...files, 'androidCua'], 'engine')
  for (const [key, value] of Object.entries(expected)) assert.equal(engine[key], value, 'wrong embedded ' + key)
  for (const key of files) digest(engine[key], key)
  const cua = engine.androidCua
  keys(cua.compiled, ['package.json', 'lib/android-cua-production.mjs', 'lib/android-cua.mjs',
    'lib/virtual.mjs', 'lib/native-bridge.js', 'lib/native-client.js', 'cordis.patch.yml'], 'managed runtime')
  for (const [key, value] of Object.entries(cua.compiled)) digest(value, key)
  const profile = cua.compiled['cordis.patch.yml']
  assert.deepEqual(cua, { mode: 'managed-rc2', screenId: 'virtual-1', traceTimings: false, compiled: cua.compiled,
    profiles: { 'home/.dsh/profiles/web/cordis.patch.yml': profile, 'home/.dsh/profiles/headless/cordis.patch.yml': profile } },
  'wrong managed CUA configuration')
}

// Validate all allowed fields before retaining the verifier output. Unknown
// fields (including hosted dispatch, paths and signing data) cannot be copied.
export function checkProof(proof, abi, ctx) {
  const { pin, android, nodeVersion } = ctx
  assert(ABIS.includes(abi) && typeof proof.source === 'string' && fullCommit.test(proof.source), 'invalid ABI or source')
  const fixed = { stage: 'apk-not-device-tested', abi, versionCode: 95, versionName, managedAndroidFlag: true,
    version: pin.version, commit: pin.commit, contract: ctx.contract, overlay: ctx.overlay, lock: pin.lockSha256,
    bases: pin.nodeBases, assets: pin.assetsSha256[abi], nodeVersion, minSdk: 28 }
  keys(proof, [...Object.keys(fixed), 'source', 'apkSha256', 'node', 'engine', 'native', 'licenseAssets', 'upstreamAssets',
    'upstreamPaths', 'engineAssetReplay'], 'rc1-proof')
  for (const [key, value] of Object.entries(fixed)) assert.deepEqual(proof[key], value, abi + ' wrong ' + key)
  const apkSha256 = digest(proof.apkSha256, 'APK')
  const { dependencies } = proof.node
  const runtime = android.runtime[abi]
  assert(Array.isArray(dependencies) && dependencies.every(path => typeof path === 'string'
    && /^(?:usr\/bin\/node|usr\/lib\/[\w.+-]+\.so(?:\.[\w.+-]+)?)$/.test(path))
    && Object.keys(runtime).every(path => dependencies.includes(path)), 'invalid Android Node dependencies')
  assert.deepEqual(proof.node, { abi, version: nodeVersion, runtime, apkSha256, dependencies: [...new Set(dependencies)].sort(),
    baseSha256: pin.nodeBases[abi], candidateSha256: pin.nodeBases[abi] }, 'wrong Node or APK proof')
  const jni = 'lib/' + (abi === 'arm64' ? 'arm64-v8a' : abi) + '/'
  const libs = proof.native.libraries
  keys(libs, ['libdsh_phone_control_core.so', 'libdsh_linux_xz.so', 'libdsh_rootfs_verify.so', 'libbionilux-loader.so']
    .map(name => jni + name), 'native libraries')
  for (const [name, value] of Object.entries(libs)) digest(value, name)
  const b = pin.bionilux
  assert.equal(libs[jni + 'libbionilux-loader.so'], b.sha256['bionilux-loader-' + (abi === 'arm64' ? 'aarch64' : abi) + '.so'])
  assert.deepEqual(proof.native, { libraries: libs, bioniluxTag: b.tag, bioniluxSource: b.source,
    manifestSha256: b.sha256['linux-release.json'] }, 'wrong Bionilux inputs')
  const notice = 'assets/licenses/THIRD_PARTY_NOTICES.md'
  assert.deepEqual(proof.licenseAssets, { ...ctx.licenses, [notice]: digest(proof.licenseAssets[notice], notice) }, 'wrong licenses')
  checkEngine(proof, abi, ctx)
}

export function metadata(proof, measured, ctx) {
  const { abi, source, apkSha256 } = proof
  const { apkBytes, snapshotBytes, snapshotSha256 } = measured
  assert(Number.isSafeInteger(apkBytes) && Number.isSafeInteger(snapshotBytes) && apkBytes > snapshotBytes
    && snapshotBytes > 0, 'invalid APK/snapshot sizes')
  digest(snapshotSha256, 'snapshot')
  assert.notEqual(apkSha256, snapshotSha256, 'APK and snapshot cannot be identical')
  const receipt = { schema: 1, source, abi, producer: verifier, producerSha256: ctx.verifierSha256,
    apkFile: apkName(abi), apkSha256, apkBytes, snapshotEntry: 'assets/snapshot.tar.xz', snapshotSha256, snapshotBytes }
  const files = { 'rc1-proof.json': data(proof), 'artifact.json': data(receipt) }
  const lines = [apkSha256 + '  ' + receipt.apkFile, snapshotSha256 + '  ' + receipt.snapshotEntry,
    ...Object.entries(files).map(([path, bytes]) => hash(bytes) + '  ' + path)]
  return { ...files, SHA256SUMS: Buffer.from(lines.join('\n') + '\n') }
}

export function verifyBuilds(read, ctx) {
  const builds = ABIS.map(abi => {
    const file = name => read(abi + '/apk-proof/' + name)
    const proof = JSON.parse(file('rc1-proof.json'))
    checkProof(proof, abi, ctx)
    const artifact = JSON.parse(file('artifact.json'))
    for (const [name, bytes] of Object.entries(metadata(proof, artifact, ctx))) {
      assert(file(name).equals(bytes), abi + ' inconsistent or noncanonical ' + name)
    }
    return { proof, artifact }
  })
  const [x, arm] = builds
  assert.equal(x.proof.source, arm.proof.source, 'different build sources')
  for (const key of ['apkSha256', 'snapshotSha256']) assert.notEqual(x.artifact[key], arm.artifact[key], 'reused ' + key)
  const nativeHashes = new Set(Object.values(x.proof.native.libraries))
  assert(!Object.values(arm.proof.native.libraries).some(value => nativeHashes.has(value)), 'reused ABI-specific native library')
  assert.notEqual(x.proof.engine['node_modules/@koromix/koffi-android-x64/android_x64/koffi.node'],
    arm.proof.engine['node_modules/@koromix/koffi-android-arm64/android_arm64/koffi.node'], 'reused Koffi native file')
  assert.deepEqual(x.proof.upstreamAssets, arm.proof.upstreamAssets, 'upstream assets differ')
  assert.deepEqual(x.proof.engineAssetReplay, arm.proof.engineAssetReplay, 'engine replay differs between ABIs')
  assert.deepEqual(x.proof.engine.androidCua, arm.proof.engine.androidCua, 'managed CUA differs')
  return builds.map(b => b.artifact)
}

export function checkDevices(pair, builds) {
  const [before, after] = pair
  const [x86, arm] = builds
  assert.equal(x86.abi, 'x86_64')
  assert.equal(arm.abi, 'arm64')
  assert.equal(after.apk.versionCode, 95, 'wrong measured Code 95')
  assert.equal(after.apk.versionName, versionName, 'wrong measured versionName')
  assert.equal(after.apk.apkSha256, x86.apkSha256, 'measured APK does not match x86_64 proof')
  assert.equal(after.apk.snapshotFingerprint, x86.snapshotSha256, 'measured snapshot does not match x86_64 proof')
  for (const build of builds) {
    assert.notEqual(before.apk.apkSha256.toLowerCase(), build.apkSha256, 'baseline reuses a candidate APK')
    assert.notEqual(before.apk.snapshotFingerprint.toLowerCase(), build.snapshotSha256, 'baseline reuses a candidate snapshot')
  }
  for (const bundle of pair) {
    digest(bundle.apk.apkSha256, 'measured APK')
    digest(bundle.apk.snapshotFingerprint, 'measured snapshot')
    for (const { config } of bundle.samples) {
      digest(config.patchSha256, 'patch')
      digest(config.settingsSha256, 'settings')
    }
    assert(bundle.environment.androidApi >= 28, 'Code 95 requires API 28')
    const cases = bundle.samples.flatMap(sample => sample.cases)
    assert.equal(cases.length, 49, 'expected 49 real measurements per side')
    for (const item of cases) {
      assert(['pass', 'fail'].includes(item.status) && !item.skipped, 'not measured: ' + item.id)
      assert(Array.isArray(item.evidence) && item.evidence.length, 'missing device evidence for ' + item.id)
      for (const ref of item.evidence) {
        assert(typeof ref === 'string' && ref.startsWith('sha256:'), 'use a device evidence digest: ' + item.id)
        digest(ref.slice(7), 'evidence for ' + item.id)
      }
    }
  }
}

export function prHead(env) {
  assert(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'pull_request', 'Code 95 exception is PR-only')
  const { pull_request: pr } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH))
  assert.equal(pr.base.repo.full_name, 'kelai141/dsh-mobile-apk')
  assert.equal(pr.base.ref, 'main')
  assert.equal(pr.base.sha, BASE, 'wrong PR base')
  assert(fullCommit.test(pr.head.sha), 'invalid PR head')
  return pr.head.sha
}

// Resolve all evidence from the PR commit. The workflow checks out that exact
// commit, but the Actions GITHUB_SHA by itself would name a synthetic merge.
export function prEvidence(paths) {
  const head = prHead(process.env)
  assert.equal(resolve(paths['evidence-root']), resolve(root, EVIDENCE), 'wrong PR evidence root')
  const base = blob(root, BASE, 'scripts/contract.json')
  const plan = blob(root, BASE, 'scripts/plugin-test-samples.json')
  assert(base.equals(readFileSync(paths['base-contract'])), 'base contract differs from PR base')
  assert(blob(root, head, 'scripts/contract.json').equals(readFileSync(paths['head-contract'])), 'contract differs from PR head')
  assert(hash(plan) === PLAN && plan.equals(readFileSync(paths.plan)), 'wrong original plan bytes')
  const nextPlan = JSON.parse(plan)
  Object.assign(nextPlan.engine, { commit: NEXT, baseline: '0.4.0-rc.1' })
  assert.deepEqual(JSON.parse(blob(root, head, 'scripts/plugin-test-samples.json')), nextPlan, 'candidate sample plan drift')
  const ctx = inputs(head)
  assert.equal(hash(blob(paths.repo, NEXT, 'pnpm-lock.yaml')), ctx.pin.lockSha256, 'official upstream lock drift')
  return committedEvidence(head, ctx)
}

export function committedEvidence(head, ctx, cwd = root, base = BASE) {
  assert(fullCommit.test(head), 'invalid PR head')
  assert.equal(git(cwd, 'rev-parse', 'HEAD').toString().trim(), head, 'checkout must be the real PR HEAD')
  const prefix = EVIDENCE + '/' + NEXT + '/'
  const entries = git(cwd, 'ls-tree', '-rz', head, '--', prefix).toString().split('\0').filter(Boolean)
  const files = new Map()
  for (const entry of entries) {
    const [meta, path, ...extra] = entry.split('\t')
    assert(!extra.length, 'invalid evidence path')
    assert(meta.startsWith('100644 blob ') && path.startsWith(prefix), 'evidence must be regular files')
    const name = path.slice(prefix.length)
    assert(/^(?:(?:x86_64|arm64)\/apk-proof\/(?:artifact\.json|rc1-proof\.json|SHA256SUMS)|x86_64\/(?:baseline|candidate)\.json)$/.test(name),
      'unexpected evidence file; keep raw materials outside Git')
    files.set(name, blob(cwd, head, path))
  }
  const read = name => {
    assert(files.has(name), 'missing committed evidence: ' + name)
    return files.get(name)
  }
  const builds = verifyBuilds(read, ctx)
  assert.notEqual(builds[0].source, head, 'evidence must follow the build commit')
  checkSource(builds[0].source, head, cwd, base)
  return { builds, pair: ['baseline', 'candidate'].map(side => JSON.parse(read('x86_64/' + side + '.json'))) }
}
