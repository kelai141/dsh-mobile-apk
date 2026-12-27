// All APK channels use the committed contract. An explicit version is an
// assertion, never a way to select a different build or mutate that contract.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { candidateLock, candidateRepo, current } from './harness-candidate.mjs'
import { overlayForAbi } from '../lib/overlay-abi.mjs'

const root = resolve(import.meta.dirname, '../..')
const read = file => JSON.parse(readFileSync(join(root, file), 'utf8'))
const sha = value => createHash('sha256').update(value).digest('hex')

export function candidateContract(contract) {
  const { version, commit, packageManager, enginesNode, framework, rows, slots } = candidateLock(contract.baseline)
  const repo = candidateRepo(version)
  const tag = 'dsh-v' + version
  assert.equal(contract.upstreamRepo, repo)
  assert.deepEqual(contract.upstream, {
    tag, describe: tag, commit, rootVersion: version, packageManager, enginesNode, adaptationSourceRepo: repo,
  }, 'Harness identity or toolchain drift')
  for (const [key, pin] of Object.entries(framework)) assert.equal(contract[key], pin, key + ' version drift')
  for (const [inventory, pin] of [[contract.upstreamRows, rows], [contract.clientSlots.upstreamUniverse, slots]]) {
    assert.equal(inventory.capturedFrom, tag)
    assert.equal(inventory.total, pin.total)
    assert.equal(inventory.entries.length, pin.total)
    const entries = structuredClone(inventory.entries)
    for (const entry of entries) if (entry.file) {
      assert(entry.file.startsWith(repo + '/'), 'unexpected Harness source path')
      entry.file = 'upstream/' + entry.file.slice(repo.length + 1)
    }
    assert.equal(sha(JSON.stringify(entries)), pin.sha256, 'Harness inventory drift')
  }
  assert(contract.inserted.some(x => x.id === 'android-ui-responsive'), 'missing Android responsive row')
  const deltas = contract.runtimeCompat.metadataDeltas.filter(x => x.pkg === 'dshmarketplace-plugin')
  assert.equal(deltas.length, 1)
  const [delta] = deltas
  assert.equal(delta.packageVersion, '0.1.7')
  assert.equal(delta.publishedTarballSha256, '881c21ec33a4a91ad65c61676540faab4122440e3f9685f69939533a6dbbc0c1')
  assert.equal(delta.targetSourceCommit, commit)
  assert.deepEqual(delta.fields, ['native-command', 'tools'].map(name => ({
    section: 'peerDependencies', name: '@deepseek-ai/dsh-' + name, from: '^0.1.0-rc.6', to: version,
  })))
  return structuredClone(contract)
}

export function checkOverlay(m, abi) {
  const { version, commit, piAi, patchSha256, patchBytes } = current
  assert(Object.hasOwn(current.nodeBases, abi), 'invalid ABI')
  assert.equal(m.engineVersion, version)
  assert.deepEqual(m.rootPackage, { name: '@deepseek-ai/dsh', version })
  assert.equal(sha(JSON.stringify(m.packages)), current.packagesSha256, 'generated npm inventory drift')
  const assembly = [m.pins, m.vendorTop, m.vendorByAbi, m.nested, m.assemblyInventory]
  assert.equal(sha(JSON.stringify(assembly)), current.assemblySha256, 'generated assembly drift')
  assert.equal(m.assemblyInventory.sourceCommit, commit)
  assert.equal(m.pins['@earendil-works/pi-ai'], piAi)
  assert.equal(m.requiredUpstreamPatches.length, 1)
  const [patch] = m.requiredUpstreamPatches
  for (const [key, value] of Object.entries({
    package: '@earendil-works/pi-ai', version: piAi, sourceCommit: commit, patchSha256, patchBytes,
    patch: 'scripts/patches/upstream/pi-ai-' + piAi + '.patch',
    sourcePath: 'patches/@earendil-works__pi-ai@' + piAi + '.patch',
  })) assert.equal(patch[key], value, 'upstream patch drift: ' + key)
  for (const [name, value] of Object.entries(current.components)) assert.equal(m.packages[name], value, name)
  for (const [name, value] of Object.entries(current.vendor)) assert.equal(m.vendorTop[name], value, name)
  const { vendorTop } = overlayForAbi(m, abi)
  const binary = '@koromix/koffi-android-' + (abi === 'arm64' ? 'arm64' : 'x64')
  assert.deepEqual(Object.keys(vendorTop).filter(name => name.startsWith('@koromix/koffi-android-')), [binary])
  assert.equal(vendorTop[binary], current.vendor.koffi)
  for (const table of [m.packages, vendorTop, m.pins, ...Object.values(m.nested)]) {
    for (const [name, spec] of Object.entries(table)) {
      if (/^@deepseek-ai\/dsh(?:-|$)/.test(name)) assert.equal(spec, version, 'mixed DSH package: ' + name)
    }
  }
}

export function checkNodePin(runtime, node) {
  assert.equal(node.packages['nodejs-lts'].version, '24.24.0-1', 'unreviewed Android Node build')
  assert.equal(runtime.nodeVersion, '24.24.0', 'wrong Android Node version')
  assert.equal(runtime.nodeMajor, 24)
  assert.equal(runtime.nodeModuleVersion, 137)
  for (const [abi, digest] of Object.entries(current.nodeBases)) {
    assert.equal(runtime.baseTarballs[abi].sha256, digest, 'Android Node base drift: ' + abi)
  }
}

export function checkBuildPin() {
  assert(process.env.DSH_RC2_CUA94 !== 'true', 'retired CUA94 build')
  const contract = candidateContract(read('scripts/contract.json'))
  const lock = candidateLock(process.env.DSH_CANDIDATE_VERSION ?? contract.baseline)
  const overlay = read('scripts/snapshot-config/engine-overlay.json')
  const runtime = read('scripts/snapshot-config/snapshot-runtime.json')
  assert.equal(runtime.requiredBy, '@deepseek-ai/dsh@' + lock.version)
  assert.equal(runtime.requiredRangeAtRecord, lock.enginesNode)
  checkNodePin(runtime, read('scripts/source-build/android-node-candidate.json'))
  for (const abi of Object.keys(lock.nodeBases)) checkOverlay(overlay, abi)
  assert.equal(sha(readFileSync(join(root, overlay.requiredUpstreamPatches[0].patch))), lock.patchSha256)
  return lock
}

export function checkSourcePin(dir, lock = current) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  assert.equal(git('rev-parse', 'HEAD'), lock.commit, 'unexpected Harness commit')
  assert.equal(git('rev-parse', 'refs/tags/dsh-v' + lock.version + '^{commit}'), lock.commit, 'wrong Harness tag')
  assert.equal(sha(readFileSync(join(dir, 'pnpm-lock.yaml'))), lock.lockSha256, 'unreviewed pnpm lock')
  const patch = 'patches/@earendil-works__pi-ai@' + lock.piAi + '.patch'
  assert.equal(sha(readFileSync(join(dir, patch))), lock.patchSha256, 'unreviewed pi-ai patch')
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.equal(pkg.version, lock.version)
  assert.equal(pkg.packageManager, lock.packageManager)
  assert.equal(pkg.engines.node, lock.enginesNode)
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const lock = checkBuildPin()
  if (process.argv[2] === '--upstream') checkSourcePin(resolve(process.argv[3]), lock)
  console.log(process.argv[2] === '--version' ? lock.version : 'Harness ' + lock.version + ' @ ' + lock.commit)
}
