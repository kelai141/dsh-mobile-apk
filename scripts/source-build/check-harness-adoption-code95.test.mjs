import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { adoptionCheck, compareDevicePair } from './check-harness-adoption.mjs'
import { ABIS, BASE, EVIDENCE, NEXT, OLD, PLAN, checkDevices, checkProof, checkSource, cliSources, committedEvidence, enginePatches, hash,
  metadata, prHead, root, verifyBuilds, versionName } from './check-harness-adoption-code95.mjs'
import { sanitizeDevice } from './check-harness-adoption-collect.mjs'

const read = file => readFileSync(join(root, file))
const json = file => JSON.parse(read(file))
// Full clones can read the original bytes. Isolated candidate builds have
// only HEAD and differ in these two engine fields.
function originalPlan() {
  const reconstructed = read('scripts/plugin-test-samples.json').toString()
    .replace(NEXT, OLD).replace('"baseline": "0.4.0-rc.1"', '"baseline": "0.3.0-rc.2"')
  if (hash(reconstructed) === PLAN) return Buffer.from(reconstructed)
  return execFileSync('git', ['show', BASE + ':scripts/plugin-test-samples.json'], { cwd: root })
}
const planBytes = originalPlan()
const plan = JSON.parse(planBytes)
const baseline = { commit: OLD, version: '0.3.0-rc.2', packageManager: 'pnpm@11.28.5', enginesNode: plan.engine.nodeFloor }
const candidate = { ...baseline, commit: NEXT, version: '0.4.0-rc.1' }
const audit = { schemaVersion: 1, decision: 'requires-validation', baseline, candidate }
const pin = json('scripts/source-build/harness-040rc1.json')
const android = json('scripts/source-build/android-node-candidate.json')
const inventory = json('scripts/snapshot-config/engine-overlay.json')
const dsh = 'node_modules/@deepseek-ai/dsh-'
const terminal = 'client-ui-tool/lib/client.js'
const ctx = { pin, android, inventory, patchPaths: enginePatches(json('scripts/patches/registry.json')), nodeVersion: '24.24.0', contract: hash(read('scripts/contract.json')),
  overlay: hash(read('scripts/snapshot-config/engine-overlay.json')), verifierSha256: hash(read('scripts/source-build/verify-rc1-apk.py')),
  licenses: { 'assets/licenses/example.txt': hash('license') } }
const gitId = label => hash(label).slice(0, 40)
const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), 'adoption-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

function bundle(side, abi = 'x86_64') {
  const old = side === 'baseline'
  const identity = old ? baseline : candidate
  return {
    schema: 1, side, label: 'synthetic unit test ' + side,
    upstream: { repo: 'deepseek-harness', commit: identity.commit, baseline: identity.version },
    apk: { abi, versionCode: old ? 90 : 95, versionName: old ? '0.15.0-preview-2' : versionName,
      apkSha256: hash(abi + side), snapshotFingerprint: hash('snapshot-' + abi + side) },
    environment: { emulator: true, androidApi: 35, devicePrimaryAbi: abi, testPlanSha256: PLAN,
      deviceModel: 'fixture', webviewVersion: '130.0', androidBuild: 'test' },
    samples: plan.samples.map(({ id, plugin, cases }) => ({
      id, plugin, config: { patchSha256: hash('patch'), settingsSha256: hash('settings') },
      cases: cases.map(item => ({ id: item.id, kind: item.kind, status: 'pass', evidence: ['sha256:' + hash(side + id + item.id)] })),
    })),
  }
}

function fixture(abi) {
  const arm = abi === 'arm64'
  const arch = arm ? 'arm64' : 'x64'
  const jni = 'lib/' + (arm ? 'arm64-v8a' : abi) + '/'
  const b = pin.bionilux
  const libraries = Object.fromEntries(['libdsh_phone_control_core.so', 'libdsh_linux_xz.so', 'libdsh_rootfs_verify.so']
    .map(name => [jni + name, hash(abi + name)]))
  libraries[jni + 'libbionilux-loader.so'] = b.sha256[arm ? 'bionilux-loader-aarch64.so' : 'bionilux-loader-x86_64.so']
  const apk = bundle('candidate', abi).apk
  const runtime = android.runtime[abi]
  const compiled = Object.fromEntries(['package.json', 'lib/android-cua-production.mjs', 'lib/android-cua.mjs',
    'lib/virtual.mjs', 'lib/native-bridge.js', 'lib/native-client.js', 'cordis.patch.yml'].map(key => [key, hash(key)]))
  const profiles = Object.fromEntries(['web', 'headless'].map(key =>
    ['home/.dsh/profiles/' + key + '/cordis.patch.yml', compiled['cordis.patch.yml']]))
  const engine = { 'package.json': pin.version, androidCua: { mode: 'managed-rc2', screenId: 'virtual-1',
    traceTimings: false, profiles, compiled } }
  const packages = { ...pin.vendor, '@earendil-works/pi-ai': pin.piAi,
    ['@koromix/koffi-android-' + arch]: pin.vendor.koffi }
  for (const [name, spec] of Object.entries(inventory.packages)) {
    if (name.startsWith('@deepseek-ai/') && name !== '@deepseek-ai/node-addon-system') packages[name] = spec
  }
  for (const [name, value] of Object.entries(packages)) engine['node_modules/' + name + '/package.json'] = value
  const webFile = [...ctx.patchPaths].find(path => path.startsWith(dsh + 'web-frontend/dist/assets/') && path.endsWith('.js'))
  const webKey = webFile.slice((dsh + 'web-frontend/dist/').length)
  const upstreamAssets = { base: pin.basePatchSha256, 'web-app': pin.webPatchSha256,
    'cua.patch.yml': pin.cuaPatchSha256, 'presets/chat.patch.yml': pin.chatPatchSha256,
    'tool-bash/lib/index.js': pin.bashToolSha256, ...pin.terminalAssets, [webKey]: hash('web') }
  const upstreamPaths = { base: dsh + 'base/cordis.patch.yml', 'web-app': dsh + 'web-app/cordis.patch.yml' }
  for (const key of ['cua.patch.yml', 'presets/chat.patch.yml']) upstreamPaths[key] = dsh + 'web-app/' + key
  for (const key of ['tool-bash/lib/index.js', ...Object.keys(pin.terminalAssets)]) upstreamPaths[key] = dsh + key
  for (const suffix of ['', '.react', '.react-dom', '.react-dom-client', '.react-jsx-runtime', '.react-virtual', '.rolldown-runtime']) {
    const file = 'lib/client' + suffix + '.js'
    upstreamAssets['package/' + file] = hash('published-' + file)
    upstreamPaths['package/' + file] = dsh + 'client-ui-react/' + file
  }
  upstreamPaths[webKey] = webFile
  const raw = Object.fromEntries(Object.entries(upstreamPaths).map(([key, path]) => [path, upstreamAssets[key]]))
  const overrides = Object.fromEntries(Object.entries(pin.runtimeAssets).map(([name, value]) => [dsh + name + '/lib/index.js', value]))
  const engineAssetReplay = {}
  const loop = dsh + 'agent-loop/lib/index.js'
  for (const path of new Set([loop, dsh + 'web-frontend/dist/index.html', ...Object.keys(raw), ...ctx.patchPaths])) {
    const upstream = raw[path] ?? hash('original-' + path)
    const patched = overrides[path] ?? (ctx.patchPaths.has(path) || path === loop ? hash('patched-' + path) : upstream)
    const lower = [webFile, dsh + terminal, dsh + 'client-ui-react/lib/client.react-dom-client.js'].includes(path)
    const embedded = engine[path] = lower ? hash('chrome83-' + path) : patched
    engineAssetReplay[path] = { upstream, patched, replayed: embedded, stage: embedded, embedded }
  }
  for (const [path, { npm, android }] of Object.entries(cliSources)) {
    engine[path] = android
    engineAssetReplay[path] = { upstream: npm, patched: npm, replayed: android, stage: android, embedded: android }
  }
  engine['node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm'] = hash('wasm')
  engine['node_modules/@koromix/koffi-android-' + arch + '/android_' + arch + '/koffi.node'] = hash(abi + 'koffi')
  const proof = {
    source: gitId('source'), abi, stage: 'apk-not-device-tested', versionCode: 95, versionName,
    version: pin.version, commit: pin.commit, contract: ctx.contract, overlay: ctx.overlay, lock: pin.lockSha256,
    bases: structuredClone(pin.nodeBases), assets: pin.assetsSha256[abi], nodeVersion: ctx.nodeVersion,
    minSdk: 28, managedAndroidFlag: true, apkSha256: apk.apkSha256,
    node: { abi, version: ctx.nodeVersion, apkSha256: apk.apkSha256, runtime: structuredClone(runtime),
      dependencies: Object.keys(runtime).sort(), baseSha256: pin.nodeBases[abi], candidateSha256: pin.nodeBases[abi] },
    native: { libraries, bioniluxTag: b.tag, bioniluxSource: b.source, manifestSha256: b.sha256['linux-release.json'] },
    licenseAssets: { ...ctx.licenses, 'assets/licenses/THIRD_PARTY_NOTICES.md': hash('notices') },
    engine, upstreamAssets, upstreamPaths, engineAssetReplay,
  }
  const measured = { apkBytes: 175000000, snapshotBytes: 160000000, snapshotSha256: apk.snapshotFingerprint }
  return { proof, measured }
}

function receipts(change = () => {}) {
  const files = new Map()
  for (const abi of ABIS) {
    const { proof, measured } = fixture(abi)
    change(proof, measured, abi)
    for (const [name, bytes] of Object.entries(metadata(proof, measured, ctx))) files.set(abi + '/apk-proof/' + name, bytes)
  }
  return files
}

function deviceCheck(pair, builds) {
  const result = compareDevicePair('x86_64', pair, plan, PLAN, audit)
  checkDevices(pair, builds)
  return result
}

test('Code 95 device pair uses the original 49 cases and both independent ABI build proofs', () => {
  assert.equal(hash(planBytes), PLAN)
  const chrome = fixture('x86_64').proof
  assert.notEqual(chrome.upstreamAssets[terminal], chrome.engine[dsh + terminal])
  checkProof(chrome, 'x86_64', ctx)
  const files = receipts()
  const builds = verifyBuilds(name => files.get(name), ctx)
  assert.deepEqual(builds.map(build => build.abi), ABIS)
  const pair = [bundle('baseline'), bundle('candidate')]
  const result = deviceCheck(pair, builds)
  assert.equal(result.cases.length, 49)
  assert(result.cases.every(item => item.outcome === 'pass'))
  for (const side of pair) {
    const first = side.samples[0].cases[0]
    for (const bad of ['unmeasured', 'blocked', 'external', 'skipped']) {
      first.status = bad
      assert.throws(() => deviceCheck(pair, builds))
    }
    first.status = 'pass'
    const evidence = first.evidence
    for (const bad of [[], ['fixture.log'], ['sha256:' + '0'.repeat(64)]]) {
      first.evidence = bad
      assert.throws(() => deviceCheck(pair, builds))
    }
    first.evidence = evidence
  }
  for (const change of [
    right => right.samples[0].cases.pop(),
    right => { right.samples[0].cases[0].skipped = true },
    right => { right.environment.devicePrimaryAbi = 'arm64' },
    right => { right.apk.abi = 'arm64' },
    right => { right.environment.emulator = false },
    right => { right.environment.testPlanSha256 = hash('wrong') },
    right => { right.apk.apkSha256 = builds[1].apkSha256 },
    right => { right.apk.snapshotFingerprint = builds[1].snapshotSha256 },
    right => { right.apk.versionCode = 96 },
    right => { right.apk.versionName = '0.15.0-preview-3' },
    right => { right.samples[0].plugin.artifactSha256 = hash('different plugin') },
  ]) {
    const copy = structuredClone(pair)
    change(copy[1])
    assert.throws(() => deviceCheck(copy, builds), String(change))
  }
})

test('only the two published CLI sources may be rewritten for Android', () => {
  const files = ['src/bin.ts', 'src/installed-bin.ts']
  assert.deepEqual(Object.keys(cliSources), files)
  for (const abi of ABIS) {
    const { proof } = fixture(abi)
    checkProof(proof, abi, ctx)
    for (const path of files) {
      const missing = structuredClone(proof)
      delete missing.engine[path]
      delete missing.engineAssetReplay[path]
      assert.throws(() => checkProof(missing, abi, ctx), /missing replay/)
      const wrongSource = structuredClone(proof)
      const fake = hash('different CLI input')
      Object.assign(wrongSource.engineAssetReplay[path], { upstream: fake, patched: fake })
      assert.throws(() => checkProof(wrongSource, abi, ctx), /wrong CLI source/)
      const wrongTarget = structuredClone(proof)
      wrongTarget.engine[path] = fake
      Object.assign(wrongTarget.engineAssetReplay[path], { replayed: fake, stage: fake, embedded: fake })
      assert.throws(() => checkProof(wrongTarget, abi, ctx), /wrong Android shebang/)
    }
    const extra = 'src/extra.ts'
    proof.engine[extra] = proof.engine[files[0]]
    proof.engineAssetReplay[extra] = proof.engineAssetReplay[files[0]]
    assert.throws(() => checkProof(proof, abi, ctx), /invalid replay path/)
  }
})

test('no PR flag means two real device pairs even for this exact base and target', () => {
  const common = { baseline, candidate, planBytes, audit, readPair: abi => [bundle('baseline', abi), bundle('candidate', abi)] }
  assert.equal(adoptionCheck(common).state, 'validated')
  assert.throws(() => adoptionCheck({ ...common, readPair(abi) {
    const pair = common.readPair(abi)
    if (abi === 'arm64') pair[1].samples[0].cases[0].skipped = true
    return pair
  } }), /must not skip/)
  assert.throws(() => adoptionCheck({ ...common, readPair(abi) {
    if (abi === 'arm64') throw new Error('no arm64 device evidence')
    return common.readPair(abi)
  } }), /no arm64 device evidence/)
  for (const commit of [OLD, gitId('later')]) {
    assert.throws(() => adoptionCheck({ ...common, code95Pr: {}, candidate: { ...candidate, commit } }), /not available/)
  }
  assert.throws(() => adoptionCheck({ ...common, code95Pr: {}, planBytes: Buffer.concat([planBytes, Buffer.from(' ')]) }), /original stable plan/)
})

test('missing documents, stale sums, wrong ABI, foreign builds and rehashed forged claims fail', () => {
  const files = receipts()
  for (const path of files.keys()) {
    assert.throws(() => verifyBuilds(key => path === key ? undefined : files.get(key), ctx))
    assert.throws(() => verifyBuilds(key => path === key ? Buffer.concat([files.get(key), Buffer.from(' ')]) : files.get(key), ctx))
  }
  for (const mutate of [
    proof => { proof.stage = 'inputs-only' },
    proof => { proof.dispatch = { expectedSha: proof.source } },
    proof => { proof.source = gitId('different source') },
    proof => { proof.commit = OLD },
    proof => { proof.version = '0.4.0' },
    proof => { proof.versionCode = 96 },
    proof => { proof.versionName = '0.15.0-preview-3' },
    proof => { proof.abi = 'x86_64' },
    proof => { proof.managedAndroidFlag = false },
    proof => { proof.minSdk = 27 },
    proof => { proof.contract = hash('wrong contract') },
    proof => { proof.lock = hash('wrong lock') },
    proof => { proof.overlay = hash('wrong overlay') },
    proof => { proof.assets = pin.assetsSha256.x86_64 },
    proof => { proof.bases.arm64 = pin.nodeBases.x86_64 },
    proof => { proof.node.abi = 'x86_64' },
    proof => { proof.node.apkSha256 = hash('unbound') },
    proof => { proof.node.runtime['usr/bin/node'] = android.runtime.x86_64['usr/bin/node'] },
    proof => { proof.node.dependencies.pop() },
    proof => { proof.engine.androidCua.mode = 'virtual-rc2' },
    proof => { delete proof.engine.androidCua.compiled['lib/native-client.js'] },
    proof => { proof.engine['package.json'] = '0.4.0' },
    proof => { delete proof.engine['node_modules/@deepseek-ai/dsh-agent-loop/package.json'] },
    proof => { proof.upstreamAssets['cua.patch.yml'] = hash('stale') },
    proof => {
      const raw = proof.engine[dsh + terminal] = pin.terminalAssets[terminal]
      Object.assign(proof.engineAssetReplay[dsh + terminal], { replayed: raw, stage: raw, embedded: raw })
      checkProof(proof, 'arm64', ctx)
    },
    proof => { delete proof.engineAssetReplay },
    proof => { delete proof.upstreamPaths },
    proof => { proof.upstreamPaths[terminal] = dsh + 'tool-pwsh/lib/index.js' },
    proof => { proof.engine[dsh + terminal] = pin.terminalAssets[terminal] },
    proof => { delete proof.engineAssetReplay[dsh + 'agent-loop/lib/index.js'] },
    ...['upstream', 'patched', 'replayed', 'stage', 'embedded'].map(key => proof => {
      proof.engineAssetReplay[dsh + terminal][key] = hash('unbound ' + key)
    }),
    proof => {
      const fake = hash('different transformed arm file')
      proof.engine[dsh + terminal] = fake
      Object.assign(proof.engineAssetReplay[dsh + terminal], { replayed: fake, stage: fake, embedded: fake })
    },
    proof => { proof.native.libraries['lib/arm64-v8a/libbionilux-loader.so'] = hash('old') },
    proof => { proof.native.libraries['lib/arm64-v8a/libdsh_linux_xz.so'] = hash('x86_64libdsh_linux_xz.so') },
    proof => { proof.licenseAssets = {} },
    proof => { proof.privatePath = '/home/person' },
    (proof, m) => { m.snapshotBytes = 0 },
    (proof, m) => { m.apkBytes = m.snapshotBytes },
    (proof, m) => { m.snapshotSha256 = hash('snapshot-x86_64candidate') },
    proof => { proof.apkSha256 = proof.node.apkSha256 = hash('x86_64candidate') },
  ]) assert.throws(() => {
    const bad = receipts((proof, m, abi) => { if (abi === 'arm64') mutate(proof, m) })
    verifyBuilds(name => bad.get(name), ctx)
  }, String(mutate))
  assert.throws(() => checkProof(fixture('x86_64').proof, 'arm64', ctx))
})

test('only the real PR head and the approved repository and source baseline qualify', t => {
  const path = join(temp(t), 'event.json')
  const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: path,
    GITHUB_SHA: gitId('synthetic merge') }
  const pr = { base: { repo: { full_name: 'kelai141/dsh-mobile-apk' }, ref: 'main', sha: BASE }, head: { sha: gitId('real PR head') } }
  const save = value => writeFileSync(path, JSON.stringify({ pull_request: value }))
  save(pr)
  assert.equal(prHead(env), pr.head.sha)
  for (const event of ['workflow_dispatch', 'push', 'pull_request_target']) {
    assert.throws(() => prHead({ ...env, GITHUB_EVENT_NAME: event }), /PR-only/)
  }
  for (const base of [{ sha: gitId('different base') }, { ref: 'dev' }, { repo: { full_name: 'fork/other' } }]) {
    save({ ...pr, base: { ...pr.base, ...base } })
    assert.throws(() => prHead(env))
  }
  const workflow = read('.github/workflows/harness-adoption.yml').toString()
  assert(workflow.includes('ref: ' + '$' + '{{ github.event.pull_request.head.sha }}'))
  assert(workflow.includes('test "$(git rev-parse HEAD)" = "$HEAD_COMMIT"'))
  assert.match(workflow, /fetch-depth: 0/)
  for (const constant of [BASE, OLD, NEXT]) assert(workflow.includes(constant))
  assert.match(workflow, /args\+=\(--code95-pr\)/)
})

function testRepo(t) {
  const cwd = temp(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-q')
  return { cwd, git }
}

test('a later evidence commit may only change the evidence directory', t => {
  const { cwd, git } = testRepo(t)
  const commit = (file, text) => {
    writeFileSync(join(cwd, file), text)
    git('add', '--', file)
    git('commit', '-qm', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  const base = commit('app.txt', 'before')
  const source = commit('app.txt', 'built')
  mkdirSync(join(cwd, EVIDENCE), { recursive: true })
  const head = commit(EVIDENCE + '/evidence.json', '{}')
  checkSource(source, head, cwd, base)
  assert.throws(() => checkSource(head, source, cwd, base))
  const wrong = commit('app.txt', 'not built')
  assert.throws(() => checkSource(source, wrong, cwd, base), /outside/)
  const sibling = commit('docs/adapt/harness-evidence-other.txt', 'not evidence')
  assert.throws(() => checkSource(wrong, sibling, cwd, base), /outside/)
})

test('PR HEAD reads all eight committed records from the same build and ignores uncommitted substitutes', t => {
  const { cwd, git } = testRepo(t)
  const commit = () => {
    git('add', '-A')
    git('commit', '-qm', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  writeFileSync(join(cwd, 'app.txt'), 'old')
  const base = commit()
  writeFileSync(join(cwd, 'app.txt'), 'new')
  const source = commit()
  const evidence = join(cwd, EVIDENCE, NEXT)
  const files = receipts(proof => { proof.source = source })
  for (const [name, bytes] of files) {
    mkdirSync(dirname(join(evidence, name)), { recursive: true })
    writeFileSync(join(evidence, name), bytes)
  }
  const dir = join(evidence, 'x86_64')
  for (const side of ['baseline', 'candidate']) {
    writeFileSync(join(dir, side + '.json'), JSON.stringify(bundle(side)))
    writeFileSync(join(dir, side + '.json'), JSON.stringify(sanitizeDevice(dir, side)))
  }
  const head = commit()
  const path = join(temp(t), 'event.json')
  writeFileSync(path, JSON.stringify({ pull_request: {
    base: { sha: BASE, ref: 'main', repo: { full_name: 'kelai141/dsh-mobile-apk' } }, head: { sha: head },
  } }))
  const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: path,
    GITHUB_SHA: gitId('merge') }
  writeFileSync(join(dir, 'candidate.json'), '{}')
  const { pair, builds } = committedEvidence(prHead(env), ctx, cwd, base)
  assert.equal(deviceCheck(pair, builds).counts.pass, 49)
  assert.equal(builds[0].source, source)
  assert.throws(() => committedEvidence(env.GITHUB_SHA, ctx, cwd, base), /real PR HEAD/)
  git('restore', '--', '.')
  const armProof = 'arm64/apk-proof/rc1-proof.json'
  rmSync(join(evidence, armProof))
  const incomplete = commit()
  writeFileSync(join(evidence, armProof), files.get(armProof))
  assert.throws(() => committedEvidence(incomplete, ctx, cwd, base), /missing committed evidence/)
  writeFileSync(join(evidence, 'raw.apk'), 'prohibited fixture')
  const raw = commit()
  assert.throws(() => committedEvidence(raw, ctx, cwd, base), /unexpected evidence file/)
})

test('collector hashes local device records and drops raw detail and personal paths', t => {
  const dir = temp(t)
  const b = bundle('candidate')
  b.label = '/home/user/local'
  const item = b.samples[0].cases[0]
  item.evidence = ['result.log']
  item.detail = 'do not publish'
  const save = () => writeFileSync(join(dir, 'candidate.json'), JSON.stringify(b))
  save()
  assert.throws(() => sanitizeDevice(dir, 'candidate'), /ENOENT/)
  writeFileSync(join(dir, 'result.log'), 'observed')
  const clean = sanitizeDevice(dir, 'candidate')
  assert.deepEqual(clean.samples[0].cases[0].evidence, ['sha256:' + hash('observed')])
  assert.doesNotMatch(JSON.stringify(clean), /home\/user|result\.log|do not publish/)
  item.skipped = true
  save()
  assert.throws(() => sanitizeDevice(dir, 'candidate'), /not measured/)
})
