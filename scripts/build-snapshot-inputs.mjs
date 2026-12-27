// Check the exact files consumed by build-snapshot-013, before clearing the stage.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { checkNodePin } from './source-build/check-build-pin.mjs'
import { current } from './source-build/harness-candidate.mjs'
import { verifySourceOverlay } from './source-build/restore-overlay-pins.mjs'

const read = file => JSON.parse(readFileSync(file, 'utf8'))
const android = read(join(import.meta.dirname, 'source-build/android-node-candidate.json'))

async function checkDigest(file, expected) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  assert.equal(hash.digest('hex'), expected, 'SHA-256 mismatch: ' + file)
}

export async function checkBaseInputs({ root, abi, baseDir }) {
  const config = name => read(join(root, 'scripts/snapshot-config', name))
  const runtime = config('snapshot-runtime.json')
  const baseTar = join(baseDir, 'base-usr.tar.xz')
  const baseDsh = join(baseDir, 'base-dsh.tar.xz')
  assert(Object.hasOwn(current.nodeBases, abi), 'unknown snapshot ABI')
  checkNodePin(runtime, android)
  const proofFile = baseTar + '.provenance.json'
  if (!existsSync(proofFile) || existsSync(baseDsh)) {
    const record = runtime.baseTarballs[abi]
    assert.equal(statSync(baseTar).size, record.bytes, 'wrong size or ABI: ' + baseTar)
    await checkDigest(baseTar, record.sha256)
    await checkDigest(baseDsh, config('slim.json').retiredWebSeed.sha256)
    return { baseTar, baseDsh }
  }

  // Source CI embeds its own profiles in the bootstrap. A stale provenance
  // sidecar alone must never turn an ordinary build into a source build.
  assert.equal(abi, 'arm64', 'unsupported source bootstrap ABI')
  const source = join(root, '.deploy-tmp/source-build')
  const sourceOverlay = config('engine-overlay.json')
  verifySourceOverlay(readFileSync(join(source, 'engine-overlay.original.json')), sourceOverlay,
    read(join(source, 'source-build-policy.json')))
  const plan = config('preinstall.json')
  assert(plan.targets.includes('nodejs-lts') && plan.requiredTargets?.includes('nodejs-lts'),
    'source bootstrap must install the pinned nodejs-lts')
  const proof = read(proofFile)
  assert.equal(proof.termuxBootstrap.url, android.bootstrap)
  assert.equal(proof.termuxBootstrap.sha256, android.bootstrapSha256)
  assert.equal(proof.profileTemplates.deepseekHarnessCommit, current.commit)
  assert.deepEqual(proof.profileTemplates.profiles, ['web', 'headless'])
  assert.equal(proof.deepSeekHarnessRuntime.package, '@deepseek-ai/dsh@' + current.version)
  assert.equal(proof.deepSeekHarnessRuntime.sourceCommit, current.commit)
  await checkDigest(baseTar, proof.baseTarSha256)
  return { baseTar, baseDsh: null, sourceOverlay }
}

// Source-built bases receive Node from the signed Termux repository later.
// Check the resulting executable after all overlays and before compression.
export async function checkStagedNode(stage, abi) {
  const file = join(stage, 'usr/bin/node')
  assert(lstatSync(file).isFile(), 'invalid staged executable: ' + file)
  await checkDigest(file, android.runtime[abi]['usr/bin/node'])
}
