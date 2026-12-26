import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { overlayForAbi } from './lib/overlay-abi.mjs'
import { candidateLock, rc2 } from './source-build/harness-candidate.mjs'

const read = file => JSON.parse(readFileSync(new URL('./' + file, import.meta.url), 'utf8'))
const overlay = read('snapshot-config/engine-overlay.json')

test('production fixtures identify the complete default overlay before ABI selection', () => {
  const manifest = read('patches/tests/fixtures/manifest.json')
  const input = manifest.capture.sourceManifestSha256
    ? '../.deploy-tmp/source-build/engine-overlay.original.json'
    : './snapshot-config/engine-overlay.json'
  const bytes = readFileSync(new URL(input, import.meta.url))
  assert.equal(manifest.capture.overlaySha256, createHash('sha256').update(bytes).digest('hex'))
})

test('both production ABIs select only their own binary, without mutating the default', () => {
  const contract = read('contract.json')
  const runtime = read('snapshot-config/snapshot-runtime.json')
  assert.equal(contract.baseline, rc2.version)
  assert.equal(contract.upstream.commit, rc2.commit)
  assert.equal(overlay.engineVersion, contract.baseline)
  assert.equal(runtime.requiredBy, '@deepseek-ai/dsh@' + contract.baseline)
  for (const [abi, arch] of [['arm64', 'arm64'], ['x86_64', 'x64']]) {
    const resolved = overlayForAbi(overlay, abi)
    const binary = '@koromix/koffi-android-' + arch
    assert.deepEqual(Object.keys(resolved.vendorTop).filter(k => k.startsWith('@koromix/koffi-android-')), [binary])
    assert.equal(resolved.vendorTop[binary], '3.2.1')
    assert.equal(runtime.baseTarballs[abi].sha256, candidateLock(rc2.version).nodeBases[abi])
    assert.deepEqual(overlayForAbi(resolved, abi), resolved)
  }
  assert.deepEqual(overlay, read('snapshot-config/engine-overlay.json'))
})

test('missing, mixed, stale and unknown native selections fail closed', () => {
  for (const abi of [undefined, 'x64', 'aarch64', 'arm']) assert.throws(() => overlayForAbi(overlay, abi), /--abi/)
  for (const mutate of [
    copy => { delete copy.vendorByAbi.arm64 },
    copy => { copy.vendorByAbi.arm64 = copy.vendorByAbi.x86_64 },
    copy => { copy.vendorTop.koffi = '0' },
    copy => { Object.assign(copy.vendorTop, copy.vendorByAbi.x86_64) },
  ]) {
    const copy = structuredClone(overlay)
    mutate(copy)
    assert.throws(() => overlayForAbi(copy, 'arm64'))
  }
})
