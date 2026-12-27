import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { checkBaseInputs } from './build-snapshot-inputs.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFileSync(join(import.meta.dirname, name))
const json = name => JSON.parse(read(name))
const write = (file, data) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data))
}
function stage(t, abi) {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-inputs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const baseDir = join(root, '.deploy-tmp', abi === 'x86_64' ? 'x64-base' : 'arm64-base')
  const baseTar = join(baseDir, 'base-usr.tar.xz')
  const baseDsh = join(baseDir, 'base-dsh.tar.xz')
  const scripts = join(root, 'scripts')
  write(baseTar, 'pinned')
  return { root, abi, baseDir, baseTar, baseDsh, scripts, config: join(scripts, 'snapshot-config') }
}

test('local inputs must match both staged archives even when a source sidecar exists', async t => {
  const f = stage(t, 'x86_64')
  // Use a tiny isolated checkout. No changes to repository locks or LFS files.
  for (const name of ['build-snapshot-inputs.mjs', 'lib/overlay-abi.mjs',
    'source-build/harness-candidate.mjs', 'source-build/check-build-pin.mjs',
    'source-build/check-cua95-dispatch.mjs', 'source-build/restore-overlay-pins.mjs']) {
    const dest = join(f.scripts, name)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(import.meta.dirname, name), dest)
  }
  const harness = json('source-build/harness-040rc1.json')
  const runtime = json('snapshot-config/snapshot-runtime.json')
  const android = json('source-build/android-node-candidate.json')
  harness.nodeBases.x86_64 = digest('pinned')
  Object.assign(runtime.baseTarballs.x86_64, { bytes: 6, sha256: digest('pinned') })
  android.runtime.x86_64['usr/bin/node'] = digest('current')
  write(join(f.scripts, 'source-build/harness-040rc1.json'), harness)
  write(join(f.scripts, 'source-build/android-node-candidate.json'), android)
  write(join(f.config, 'snapshot-runtime.json'), runtime)
  write(join(f.config, 'slim.json'), { retiredWebSeed: { sha256: digest('home') } })
  const checks = await import(pathToFileURL(join(f.scripts, 'build-snapshot-inputs.mjs')))
  await assert.rejects(checks.checkBaseInputs(f), /base-dsh/)
  write(f.baseDsh, 'home')
  assert.deepEqual(await checks.checkBaseInputs(f), { baseTar: f.baseTar, baseDsh: f.baseDsh })
  write(f.baseDsh, 'junk')
  await assert.rejects(checks.checkBaseInputs(f), /SHA-256 mismatch.*base-dsh/)
  write(f.baseDsh, 'home')
  write(f.baseTar, 'stale!')
  write(f.baseTar + '.provenance.json', { baseTarSha256: digest('stale!') })
  await assert.rejects(checks.checkBaseInputs(f), /SHA-256 mismatch.*base-usr/)
  write(f.baseTar, 'short')
  await assert.rejects(checks.checkBaseInputs(f), /wrong size or ABI/)
  const node = join(f.root, 'usr/bin/node')
  write(node, 'current')
  await checks.checkStagedNode(f.root, f.abi)
  write(node, 'changed')
  await assert.rejects(checks.checkStagedNode(f.root, f.abi), /SHA-256 mismatch.*node/)
})

test('the source bootstrap requires a verified reduced overlay, pinned Node plan and matching provenance', async t => {
  // Model the source workflow with metadata only. No network or cross-build.
  const f = stage(t, 'arm64')
  const original = read('snapshot-config/engine-overlay.json')
  const reduced = JSON.parse(original)
  const omitted = Object.entries(reduced.packages)
    .filter(([name]) => name.startsWith('@deepseek-ai/')).map(([name, version]) => ({ name, version }))
  for (const { name } of omitted) delete reduced.packages[name]
  const extras = { 'partial-json': '0.1.7' }
  const source = join(f.root, '.deploy-tmp/source-build')
  write(join(source, 'engine-overlay.original.json'), original)
  write(join(source, 'source-build-policy.json'), {
    sourceOnlyVendorTop: { baseOverlaySha256: digest(original), packages: extras },
    omittedLegacyKeepUnpublished: reduced.keepUnpublished,
    omittedFirstPartyPackageOverlays: omitted,
    firstPartySourceInjection: { packageCount: omitted.length },
  })
  reduced.keepUnpublished = []
  Object.assign(reduced.vendorTop, extras)
  write(join(f.config, 'engine-overlay.json'), reduced)
  write(join(f.config, 'snapshot-runtime.json'), read('snapshot-config/snapshot-runtime.json'))
  write(join(f.config, 'preinstall.json'), { targets: ['nodejs-lts'], requiredTargets: ['nodejs-lts'] })
  const pin = json('source-build/harness-040rc1.json')
  const android = json('source-build/android-node-candidate.json')
  const proof = {
    termuxBootstrap: { url: android.bootstrap, sha256: android.bootstrapSha256 },
    deepSeekHarnessRuntime: { package: '@deepseek-ai/dsh@' + pin.version, sourceCommit: pin.commit },
    profileTemplates: { deepseekHarnessCommit: pin.commit, profiles: ['web', 'headless'] },
    baseTarSha256: digest('pinned'),
  }
  const sidecar = f.baseTar + '.provenance.json'
  write(sidecar, proof)
  assert.deepEqual(await checkBaseInputs(f), { baseTar: f.baseTar, baseDsh: null, sourceOverlay: reduced })
  write(f.baseDsh, 'foreign home')
  await assert.rejects(checkBaseInputs(f), /wrong size or ABI/)
  rmSync(f.baseDsh)
  write(sidecar, { ...proof, baseTarSha256: digest('different') })
  await assert.rejects(checkBaseInputs(f), /SHA-256 mismatch/)
  write(sidecar, { ...proof, termuxBootstrap: { ...proof.termuxBootstrap, sha256: 'wrong' } })
  await assert.rejects(checkBaseInputs(f), /wrong/)
  write(sidecar, proof)
  write(join(f.config, 'preinstall.json'), { targets: ['nodejs-lts'] })
  await assert.rejects(checkBaseInputs(f), /must install/)
  write(join(f.config, 'engine-overlay.json'), original)
  await assert.rejects(checkBaseInputs(f), /must not be replaced/)
})
