import { shellIdentity, checkReleaseSource } from './shell-identity.mjs'
import { localPreviewIdentity } from './preview-cua-stage.mjs'
// Prepare the pinned production inputs in a new checkout. No APK or signing.
import { candidateLock, candidateRepo, code95Identity, current, stageCandidatePeers } from './harness-candidate.mjs'
import { candidateContract, checkBuildPin, checkOverlay, checkSourcePin } from './check-build-pin.mjs'
export { candidateContract, checkOverlay as updateOverlay }
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const root = resolve(import.meta.dirname, '../..')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = path => sha(readFileSync(path))
const lock = candidateLock(process.env.DSH_CANDIDATE_VERSION ?? current.version)
const { version, commit } = lock
const tag = 'dsh-v' + version
const upstreamRepo = candidateRepo(version)

export function registerBuildPins(gaps, manifests) {
  assert.deepEqual(gaps, [], 'unreviewed build pin exceptions')
  for (const [repo, expected] of Object.entries(lock.devPins)) {
    const pkg = manifests[repo]
    const pins = Object.entries(pkg.devDependencies ?? {}).filter(([k]) => k.startsWith('@deepseek-ai/'))
      .map(([k, v]) => 'devDependencies:' + k + '@' + v).sort()
    assert.deepEqual(pins, expected, 'build pins drifted: ' + repo)
  }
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
    requiredBy: '@deepseek-ai/dsh@' + version, requiredRangeAtRecord: lock.enginesNode,
    nodeVersion: '24.24.0', nodeMajor: 24, nodeModuleVersion: 137, baseTarballs: records,
    evidence: ['android_node_candidate.py signed packages and reviewed whole-archive hashes. Not device execution.'] })
}

async function main() {
  const { values: opt } = parseArgs({ options: Object.fromEntries(
    ['out', 'upstream', 'assets', 'bases', 'abi', 'publication-map'].map(k => [k, { type: 'string' }])) })
  for (const k of ['out', 'upstream', 'assets', 'bases', 'abi']) assert(opt[k], 'missing --' + k)
  const out = join(realpathSync(dirname(resolve(opt.out))), resolve(opt.out).split(sep).pop())
  assert(!existsSync(out) && !out.startsWith(root + sep), '--out must be a new directory outside the repository')
  checkBuildPin()
  assert.notEqual(process.env.DSH_RC2_PREVIEW_2, 'true', 'retired preview-2 switch')
  assert.notEqual(process.env.DSH_RC2_CUA94, 'true', 'obsolete CUA94 switch')
  assert(Object.hasOwn(lock.nodeBases, opt.abi), 'invalid ABI')
  const source = git(root, 'rev-parse', 'HEAD')
  const localPreview = localPreviewIdentity(root, source, process.env, { clean: true })
  const test95 = localPreview ? null : code95Identity(opt.abi, version, source)
  const upstream = join(out, upstreamRepo)
  const scripts = join(out, 'scripts')
  const node = (...args) => run(out, process.execPath, ...args)
  run(root, 'git', 'clone', '--no-hardlinks', '--no-checkout', root, out)
  run(out, 'git', '-c', 'core.autocrlf=false', 'checkout', '--detach', source)
  run(out, 'git', 'remote', 'remove', 'origin')
  for (const file of ['harness-040rc1.json', 'harness-candidate.mjs', 'check-build-pin.mjs', 'check-cua95-dispatch.mjs',
    'shell-identity.mjs', 'shell-test-profiles.json', 'preview-cua-stage.mjs']) {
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
  checkSourcePin(upstream, lock)
  const { rc1RoutePolicy, checkRc1Dispatch } = await import(pathToFileURL(join(scripts, 'source-build/rc1-route-policy.mjs')))
  const routes = join(scripts, 'api-route-auth-policy.json')
  rc1RoutePolicy(read(routes), c)
  checkRc1Dispatch(upstream, readFileSync(join(scripts, 'profile-web.cordis.patch.yml'), 'utf8'), version)
  // Fail before spending either ABI build on an unsupported route surface.
  node('scripts/check-api-route-auth.mjs', '--require')
  node('scripts/source-build/rc1-route-negative.mjs')
  const { prepareVendorPeers } = await import(pathToFileURL(join(scripts, 'source-build/prepare-vendor-peers.mjs')))
  node('scripts/check-vendor-provenance.mjs')
  assert.deepEqual(prepareVendorPeers(out), [])
  for (const [pkg, expected] of Object.entries(lock.vendorManifests)) {
    assert.equal(digest(join(out, 'vendor', pkg, 'package.json')), expected, 'vendor manifest drift: ' + pkg)
  }
  if (opt['publication-map']) {
    assert.equal(digest(opt['publication-map']), lock.publicationMapSha256)
    copyFileSync(opt['publication-map'], join(out, '.deploy-tmp/engine-overlay-versions.json'))
  }
  node('scripts/gen-engine-overlay.mjs', '--engine', version, '--write', ...(opt['publication-map'] ? ['--offline'] : []))
  const overlay = join(scripts, 'snapshot-config/engine-overlay.json')
  assert.equal(digest(join(out, '.deploy-tmp/engine-overlay-versions.json')), lock.publicationMapSha256,
    'published package inventory drift')
  // Keep the reviewed dual-ABI manifest intact for fixture provenance.
  checkOverlay(read(overlay), opt.abi)
  node('scripts/source-build/check-build-pin.mjs')
  stageBases(out, realpathSync(opt.bases), scripts)
  node('scripts/check-snapshot-node-floor.mjs', '--full', '--require')
  run(out, process.platform === 'win32' ? 'python' : 'python3', 'scripts/source-build/check-rc1-assets.py', resolve(opt.assets), opt.abi)
  const registry = join(scripts, 'patches/registry.json')
  const patches = read(registry)
  const errors = patches.fixtureCompanions.filter(x => x.package === '@deepseek-ai/dsh-error')
  assert.equal(errors.length, 1)
  assert.deepEqual(errors[0].files, ['lib/index.js', 'package.json'])
  assert.deepEqual(errors[0].patchIds, ['atomic-stale-lock-F4'])
  const config = readFileSync(join(out, 'app/build.gradle.kts'), 'utf8')
  assert.equal(config.match(/^    minSdk = 28$/gm)?.length, 1)
  const preview3 = process.env.DSH_PREVIEW_3 === 'true'
  if (preview3) checkReleaseSource(source)
  const cua91 = process.env.DSH_RC2_CUA91 === 'true'
  if (cua91) assert(!preview3 && opt.abi === 'arm64' &&
    source === process.env.DSH_CUA91_EXPECTED_SHA && source === process.env.GITHUB_SHA, 'invalid official CUA91 target')
  const cua92 = process.env.DSH_RC2_CUA92 === 'true'
  if (cua92) assert(!preview3 && !cua91 && opt.abi === 'arm64' &&
    source === process.env.DSH_CUA92_EXPECTED_SHA && source === process.env.GITHUB_SHA, 'invalid managed CUA92 target')
  const cua93 = process.env.DSH_RC2_CUA93 === 'true'
  if (cua93) assert(!preview3 && !cua91 && !cua92 && opt.abi === 'arm64' &&
    source === process.env.DSH_CUA93_EXPECTED_SHA && source === process.env.GITHUB_SHA, 'invalid managed CUA93 target')
  const suffix = cua93 ? '-cua-test93' : cua92 ? '-cua-test92' : cua91 ? '-cua-test91' : (preview3 || localPreview) ? '' : '-test2'
  const identity = test95 ?? shellIdentity(suffix, '', config)
  if (preview3 || localPreview) assert.deepEqual(identity, shellIdentity(), 'preview Gradle identity changed')
  const summary = { stage: 'inputs-only', ...identity, source, version, commit, overlay: digest(overlay),
    contract: digest(contractPath), lock: lock.lockSha256, bases: lock.nodeBases, assets: lock.assetsSha256[opt.abi], abi: opt.abi }
  if (localPreview) summary.localPreview = true
  write(join(out, '.deploy-tmp/rc1-inputs.json'), summary)
  console.log(summary)
  console.log('Inputs only. Plugin builds, full contract, snapshot, APK provenance and device gates still required.')
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await main()
