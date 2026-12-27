// Check the exact staged copy. A failed check must never publish an archive
// or sidecar, nor destroy the last successful export.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const generator = join(import.meta.dirname, '..', 'build-hard-manifest.mjs')
const read = file => JSON.parse(readFileSync(file, 'utf8'))

export function emitVerifiedSnapshot(input, destination, abi) {
  assert(['arm64', 'x86_64'].includes(abi), 'invalid export ABI')
  const parent = dirname(destination)
  mkdirSync(parent, { recursive: true })
  const temp = mkdtempSync(join(parent, '.snapshot-export-'))
  try {
    const archive = join(temp, 'snapshot.tar.xz')
    const proof = join(temp, 'hard.json')
    copyFileSync(input, archive)
    execFileSync(process.execPath, [generator, '--snapshot', archive, '--abi', abi, '--out', proof],
      { stdio: 'pipe' })
    const manifest = read(proof)
    const android = read(join(import.meta.dirname, 'android-node-candidate.json'))
    const expected = android.runtime[abi]['usr/bin/node']
    assert.match(expected, /^[0-9a-f]{64}$/)
    assert.deepEqual(manifest.androidNode, { abi, sha256: expected }, 'unverified Android Node or export ABI')
    assert.equal(manifest.schema, 2)
    assert.equal(manifest.complete, true)
    assert.match(manifest.fingerprint, /^[0-9a-f]{64}$/)
    writeFileSync(archive + '.sha256', manifest.fingerprint, 'ascii')
    renameSync(archive, destination)
    renameSync(archive + '.sha256', destination + '.sha256')
    return manifest.fingerprint
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
