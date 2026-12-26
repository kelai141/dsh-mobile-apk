// Local, input-only 0.3 rehearsal. No default workflow, release or signing path.
import { candidateFramework, candidateLock, candidateRepo, code94Identity, rc1, stageCandidatePeers } from './harness-candidate.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { overlayForAbi } from '../lib/overlay-abi.mjs'

const root = resolve(import.meta.dirname, '../..')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = path => sha(readFileSync(path))
const production = candidateLock(read(join(root, 'scripts/contract.json')).baseline)
const lock = candidateLock(process.env.DSH_CANDIDATE_VERSION ?? production.version)
const { version, commit } = lock
const tag = 'dsh-v' + version
const previous = production.version
const upstreamRepo = candidateRepo(version)
const koffiBinary = abi => '@koromix/koffi-android-' + (abi === 'arm64' ? 'arm64' : 'x64')
const pi = '@earendil-works/pi-ai'
const patch = 'scripts/patches/upstream/pi-ai-1.9.0.patch'
const sourcePath = 'patches/@earendil-works__pi-ai@1.9.0.patch'

function reviewedEntries(current, id, delta, oldRepo) {
  let entries = structuredClone(current)
  for (const row of entries) if (row.file) row.file = row.file.replace(oldRepo + '/', 'upstream/')
  const productionHash = id === 'slot' ? production.slots.sha256 : production.rows.sha256
  assert.equal(sha(JSON.stringify(entries)), productionHash, id + ' production inventory drift')
  if (id === 'slot' && version === rc1.version) entries = entries.filter(row => row.slot !== 'plugins.item.control')
  assert.equal(sha(JSON.stringify(entries)), delta.sha256, id + ' inventory drift')
  for (const row of entries) if (row.file) row.file = row.file.replace(/^upstream\//, upstreamRepo + '/')
  return { capturedFrom: tag, capturedReason: id === 'slot'
    ? 'Use the official slot declarations; no new Android override or replacement.'
    : 'Inherit official row defaults; retain the explicit Android patch. Session uses session-store; native/PTC use tool-registry.',
    total: entries.length, entries }
}

export function candidateContract(contract) {
  const c = structuredClone(contract)
  assert.equal(c.baseline, previous)
  assert.equal(c.upstream.commit, production.commit)
  assert(c.inserted.some(x => x.id === 'android-ui-responsive'), 'requires the Android responsive row rename')
  const deltas = c.runtimeCompat.metadataDeltas.filter(x => x.pkg === 'dshmarketplace-plugin')
  assert.equal(deltas.length, 1)
  const [d] = deltas
  assert.equal(d.packageVersion, '0.1.7')
  assert.equal(d.publishedTarballSha256, '881c21ec33a4a91ad65c61676540faab4122440e3f9685f69939533a6dbbc0c1')
  assert.equal(d.targetSourceCommit, c.upstream.commit, 'production marketplace delta must match the production commit')
  assert.deepEqual(d.fields, ['native-command', 'tools'].map(name => ({
    section: 'peerDependencies', name: '@deepseek-ai/dsh-' + name, from: '^0.1.0-rc.6', to: previous,
  })))
  d.targetSourceCommit = commit
  for (const field of d.fields) field.to = version
  Object.assign(c.upstreamRows, reviewedEntries(c.upstreamRows.entries, 'key', lock.rows, c.upstreamRepo))
  const slots = c.clientSlots.upstreamUniverse
  Object.assign(slots, reviewedEntries(slots.entries, 'slot', lock.slots, c.upstreamRepo))
  Object.assign(c, { baseline: version, ...candidateFramework(version), upstreamRepo })
  c.upstream = { tag, describe: tag, commit, rootVersion: version, packageManager: 'pnpm@11.28.5',
    enginesNode: '^24.22.3 || >=26.13.1', adaptationSourceRepo: upstreamRepo }
  return c
}

// Keep the committed developer toolchain and lockfiles. Only the exact, reviewed
// build-time pins can differ; runtime peer exceptions remain independently checked.
export function registerBuildPins(gaps, manifests) {
  for (const [repo, expected] of Object.entries(lock.devPins)) {
    const pkg = manifests[repo]
    const pins = Object.entries(pkg.devDependencies ?? {}).filter(([k]) => k.startsWith('@deepseek-ai/'))
      .map(([k, v]) => 'devDependencies:' + k + '@' + v).sort()
    assert.deepEqual(pins, expected, 'build pins drifted: ' + repo)
    const entry = gaps.find(x => x.repo === repo)
    assert(entry, 'missing reviewed dual peers: ' + repo)
    assert.deepEqual(entry.accepted.filter(x => x.startsWith('devDependencies:')).sort(), expected, 'unreviewed build pins: ' + repo)
    if (repo === 'dsh-client-ui-responsive') {
      assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '^4.1.0')
      assert(entry.accepted.includes('peerDependencies:@deepseek-ai/cordis@^4.1.0'))
    }
  }
}

export function updateOverlay(m, abi) {
  assert(Object.hasOwn(lock.nodeBases, abi), "invalid ABI")
  assert.equal(sha(JSON.stringify(m.packages)), lock.packagesSha256, 'generated npm inventory drift')
  assert.equal(m.rootPackage.version, version)
  assert.equal(m.pins[pi], '1.9.0')
  assert.equal(m.requiredUpstreamPatches.length, 1)
  assert.equal(m.requiredUpstreamPatches[0].package, pi)
  const { vendorTop } = overlayForAbi(m, abi)
  delete m.vendorByAbi
  m.vendorTop = vendorTop
  Object.assign(m.packages, lock.components)
  Object.assign(m.vendorTop, lock.vendor, { koffi: '3.2.1', [koffiBinary(abi)]: '3.2.1' })
  Object.assign(m.nested, lock.nested)
  m.extraPresent = m.extraPresent.filter(name => name !== '@img/sharp-wasm32')
  m.pins[pi] = '1.9.0'
  Object.assign(m.requiredUpstreamPatches[0], { version: '1.9.0', sourceCommit: commit, sourcePath,
    patchSha256: lock.patchSha256, patch, patchBytes: 1946, reason: 'Apply the upstream pi-ai 1.9.0 streaming patch to the npm payload.' })
  m.assemblyInventory.sourceCommit = commit
  m.comment = ['Isolated ' + tag + ' candidate. See scripts/source-build/harness-candidate.mjs.']
  m.vendorTopNote = 'Pinned for ' + tag + '; never update by resolving latest.'
}

function run(cwd, command, ...args) {
  execFileSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' } })
}
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

export function stageBases(out, bases, scripts) {
  const path = join(scripts, 'snapshot-config/snapshot-runtime.json')
  const runtime = read(path)
  const node = read(join(scripts, 'source-build/android-node-candidate.json'))
  assert.equal(node.packages['nodejs-lts'].version, '24.24.0-1')
  const records = {}
  for (const [abi, expected] of Object.entries(lock.nodeBases)) {
    const report = read(join(bases, abi + '.json'))
    assert.equal(report.abi, abi)
    assert.equal(report.version, '24.24.0')
    assert.equal(report.baseSha256, runtime.baseTarballs[abi].sha256)
    assert.deepEqual(report.runtime, node.runtime[abi], abi + ': wrong Node or libraries')
    assert.equal(report.candidateSha256, expected)
    const file = 'base/base-usr-' + abi + '.tar.xz'
    const dest = join(out, file)
    copyFileSync(join(bases, 'staged-' + abi + '.tar.xz'), dest)
    assert.equal(digest(dest), expected, abi + ': wrong candidate base')
    const staged = join(out, '.deploy-tmp', abi === 'arm64' ? 'arm64-base' : 'x64-base')
    mkdirSync(staged, { recursive: true })
    copyFileSync(dest, join(staged, 'base-usr.tar.xz'))
    copyFileSync(join(bases, abi + '.json'), join(staged, 'node-candidate.json'))
    records[abi] = { file, bytes: statSync(dest).size, sha256: expected }
  }
  write(path, { checkedOn: new Date().toISOString().slice(0, 10),
    requiredBy: '@deepseek-ai/dsh@' + version, requiredRangeAtRecord: '^24.22.3 || >=26.13.1',
    nodeVersion: '24.24.0', nodeMajor: 24, nodeModuleVersion: 137, baseTarballs: records,
    evidence: ['android_node_candidate.py signed packages and reviewed whole-archive hashes. Not device execution.'] })
}

async function main() {
  const { values: opt } = parseArgs({ options: Object.fromEntries(
    ['out', 'upstream', 'assets', 'bases', 'abi', 'publication-map'].map(k => [k, { type: 'string' }])) })
  for (const k of ['out', 'upstream', 'assets', 'bases', 'abi']) assert(opt[k], 'missing --' + k)
  const out = join(realpathSync(dirname(resolve(opt.out))), resolve(opt.out).split(sep).pop())
  assert(!existsSync(out) && !out.startsWith(root + sep), '--out must be a new directory outside the repository')
  const source = git(root, 'rev-parse', 'HEAD')
  const local = code94Identity(opt.abi, version, source)
  const upstream = join(out, upstreamRepo)
  const scripts = join(out, 'scripts')
  const node = (...args) => run(out, process.execPath, ...args)
  run(root, 'git', 'clone', '--no-hardlinks', '--no-checkout', root, out)
  run(out, 'git', 'checkout', '--detach', source)
  run(out, 'git', 'remote', 'remove', 'origin')
  for (const file of ['harness-rc1.json', 'harness-rc2.json', 'harness-rc4.json', 'harness-rc5.json',
    'harness-candidate.mjs', 'check-cua94-dispatch.mjs']) {
    assert.equal(digest(join(scripts, 'source-build', file)), digest(join(import.meta.dirname, file)))
  }
  assert.equal(digest(join(scripts, 'source-build/prepare-harness-rc1.mjs')), digest(import.meta.filename))
  const contractPath = join(scripts, 'contract.json')
  const c = candidateContract(read(contractPath))
  const gapsPath = join(scripts, 'contract-pin-gaps.json')
  const gaps = read(gapsPath)
  stageCandidatePeers(out, gaps.gaps, Object.keys(lock.devPins), version)
  registerBuildPins(gaps.gaps, Object.fromEntries(Object.keys(lock.devPins).map(repo => [repo, read(join(out, repo, 'package.json'))])))
  node('scripts/source-build/check-package-lock-roots.mjs')
  run(out, 'git', 'clone', '--no-local', '--depth=1', '--branch', tag, realpathSync(opt.upstream), upstream)
  assert.equal(git(upstream, 'rev-parse', 'HEAD'), commit)
  assert.equal(digest(join(upstream, 'pnpm-lock.yaml')), lock.lockSha256)
  assert.equal(digest(join(upstream, sourcePath)), lock.patchSha256)
  assert.equal(digest(join(out, patch)), lock.patchSha256)
  const pkg = read(join(upstream, 'package.json'))
  assert.equal(pkg.version, version)
  assert.equal(pkg.engines.node, c.upstream.enginesNode)
  assert.equal(pkg.packageManager, c.upstream.packageManager)
  write(contractPath, c)
  const { rc1RoutePolicy } = await import(pathToFileURL(join(scripts, 'source-build/rc1-route-policy.mjs')))
  const routes = join(scripts, 'api-route-auth-policy.json')
  write(routes, rc1RoutePolicy(read(routes), c))
  // Fail before spending either ABI build on an unsupported route surface.
  node('scripts/check-api-route-auth.mjs', '--require')
  node('scripts/source-build/rc1-route-negative.mjs')
  write(gapsPath, gaps)
  const { prepareVendorPeers } = await import(pathToFileURL(join(scripts, 'source-build/prepare-vendor-peers.mjs')))
  node('scripts/check-vendor-provenance.mjs')
  const provenance = join(scripts, 'vendor-provenance.json')
  const records = read(provenance)
  const approved = lock.vendorManifests ?? {
    'dshmarketplace-plugin': 'c2adfaba63a67b03c28d974eb2d69eef7c0cee0800706cd799d607cb43e701a5',
    'dsh-plugin-subscriptions': 'c06092676b8ecdee2499819fb517df9e54d2a1aa00d8d7ec2e8f99d5db2547ea',
  }
  assert.deepEqual(prepareVendorPeers(out), version === previous ? [] : Object.keys(approved))
  for (const [pkg, expected] of Object.entries(approved)) {
    const dir = 'vendor/' + pkg
    const path = join(out, dir, 'package.json')
    const record = records.manifests[dir].files['package.json']
    assert.equal(digest(path), expected)
    assert.equal(record.bytes, statSync(path).size)
    record.sha256 = expected
    if (dir === records.vendorDir) records.files['package.json'] = record
  }
  write(provenance, records)
  node('scripts/check-vendor-provenance.mjs')
  const docs = join(out, 'docs/UPSTREAM-CONTRACT.md')
  writeFileSync(docs, '> Isolated ' + tag + ' candidate; original production notes below. See scripts/contract.json.\n\n' + readFileSync(docs, 'utf8'))
  if (opt['publication-map']) {
    assert.equal(digest(opt['publication-map']), lock.publicationMapSha256)
    copyFileSync(opt['publication-map'], join(out, '.deploy-tmp/engine-overlay-versions.json'))
  }
  node('scripts/gen-engine-overlay.mjs', '--engine', version, '--write', ...(opt['publication-map'] ? ['--offline'] : []))
  const overlay = join(scripts, 'snapshot-config/engine-overlay.json')
  const m = read(overlay)
  updateOverlay(m, opt.abi)
  write(overlay, m)
  const slimPath = join(scripts, 'snapshot-config/slim.json')
  const slim = read(slimPath)
  // An explicit rollback preview can restore an upstream package retired by RC2.
  // Any unrelated reintroduction still has to fail the stale-package gate.
  slim.engineStalePackages = slim.engineStalePackages.filter(({ name }) =>
    !(Object.hasOwn(production.stale, name) && !Object.hasOwn(lock.stale, name) && m.packages[name] === version))
  for (const [name, lastSeenVersion] of Object.entries(lock.stale)) {
    assert(!m.packages[name] && !m.vendorTop[name] && !m.pins[name], 'retired package is now required: ' + name)
    const existing = slim.engineStalePackages.find(item => item.name === name)
    if (existing) {
      assert.equal(existing.lastSeenVersion, lastSeenVersion)
      continue
    }
    slim.engineStalePackages.push({ name, lastSeenVersion, reason: name === '@deepseek-ai/dsh-cua-bundle'
      ? 'Retired in RC2; its desktop-only patch is now owned by web-app.'
      : 'Unreachable in both candidate base closures after DSH settings and AWS changes.' })
  }
  write(slimPath, slim)
  const licenses = join(scripts, 'snapshot-config/engine-overlay-licenses.json')
  const l = read(licenses)
  Object.assign(l.licenses, lock.licenses, { koffi: 'MIT', [koffiBinary(opt.abi)]: 'MIT' })
  write(licenses, l)
  stageBases(out, realpathSync(opt.bases), scripts)
  node('scripts/check-snapshot-node-floor.mjs', '--full', '--require')
  run(out, 'python3', 'scripts/source-build/check-rc1-assets.py', resolve(opt.assets), opt.abi)
  const registry = join(scripts, 'patches/registry.json')
  const patches = read(registry)
  const errors = patches.fixtureCompanions.filter(x => x.package === '@deepseek-ai/dsh-error')
  assert.equal(errors.length, 1)
  assert.deepEqual(errors[0].files, ['lib/index.js', 'package.json'])
  assert.deepEqual(errors[0].patchIds, ['atomic-stale-lock-F4'])
  const config = readFileSync(join(out, 'app/build.gradle.kts'), 'utf8')
  assert.equal(config.match(/^    minSdk = 28$/gm)?.length, 1)
  const preview2 = process.env.DSH_RC2_PREVIEW_2 === 'true'
  if (preview2) assert(version === '0.3.0-rc.2' && ['arm64', 'x86_64'].includes(opt.abi), 'invalid preview-2 target')
  const cua91 = process.env.DSH_RC2_CUA91 === 'true'
  if (cua91) assert(!preview2 && version === '0.3.0-rc.2' && opt.abi === 'arm64' &&
    source === process.env.DSH_CUA91_EXPECTED_SHA && source === process.env.GITHUB_SHA, 'invalid official CUA91 target')
  const cua92 = process.env.DSH_RC2_CUA92 === 'true'
  if (cua92) assert(!preview2 && !cua91 && version === '0.3.0-rc.2' && opt.abi === 'arm64' &&
    source === process.env.DSH_CUA92_EXPECTED_SHA && source === process.env.GITHUB_SHA, 'invalid managed CUA92 target')
  const cua93 = process.env.DSH_RC2_CUA93 === 'true'
  if (cua93) assert(!preview2 && !cua91 && !cua92 && version === '0.3.0-rc.2' && opt.abi === 'arm64' &&
    source === process.env.DSH_CUA93_EXPECTED_SHA && source === process.env.GITHUB_SHA, 'invalid managed CUA93 target')
  const identity = local ?? { versionCode: cua93 ? 93 : cua92 ? 92 : cua91 ? 91 : preview2 ? 90 : 87,
    versionName: cua93 ? '0.15.0-preview-cua-test93' : cua92 ? '0.15.0-preview-cua-test92' : cua91 ? '0.15.0-preview-cua-test91' : preview2 ? '0.15.0-preview-2' : '0.15.0-preview-test2',
  }
  const summary = { stage: 'inputs-only', ...identity, source, version, commit, overlay: digest(overlay),
    contract: digest(contractPath), lock: lock.lockSha256, bases: lock.nodeBases, assets: lock.assetsSha256[opt.abi], abi: opt.abi }
  write(join(out, '.deploy-tmp/rc1-inputs.json'), summary)
  console.log(summary)
  console.log('Inputs only. Plugin builds, full contract, snapshot, APK provenance and device gates still required.')
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await main()
