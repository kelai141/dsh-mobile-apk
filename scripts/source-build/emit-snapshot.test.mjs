import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

test('standalone export checks the private copy and publishes only the matching Node and ABI', async t => {
  const root = mkdtempSync(join(tmpdir(), 'export-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, 'scripts')
  const work = join(scripts, 'source-build')
  mkdirSync(work, { recursive: true })
  const module = join(work, 'emit-snapshot.mjs')
  copyFileSync(join(import.meta.dirname, 'emit-snapshot.mjs'), module)
  copyFileSync(join(import.meta.dirname, 'android-node-candidate.json'), join(work, 'android-node-candidate.json'))
  // Stub only the scanner's CLI contract. The generator's tests cover real XZ/ELF parsing.
  writeFileSync(join(scripts, 'build-hard-manifest.mjs'), [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "import { createHash } from 'node:crypto'",
    "import assert from 'node:assert/strict'",
    "const [, , flag, archive, target, abi, outFlag, proof] = process.argv",
    "assert.deepEqual([flag, target, abi, outFlag], ['--snapshot', '--abi', 'x86_64', '--out'])",
    "assert(archive.includes('.snapshot-export-'))",
    "const pin = JSON.parse(readFileSync(new URL('./source-build/android-node-candidate.json', import.meta.url)))",
    "const bytes = readFileSync(archive)",
    "const mode = bytes.toString()",
    "if (mode === 'rejected') process.exit(1)",
    "const androidNode = { abi, sha256: pin.runtime[abi]['usr/bin/node'] }",
    "if (mode === 'wrong-abi') androidNode.abi = 'arm64'",
    "if (mode === 'stale') androidNode.sha256 = '0'.repeat(64)",
    "const fingerprint = createHash('sha256').update(bytes).digest('hex')",
    "writeFileSync(proof, JSON.stringify({ schema: 2, complete: true, fingerprint, androidNode: mode === 'legacy' ? undefined : androidNode }))",
  ].join('\n'))
  const { emitVerifiedSnapshot } = await import(pathToFileURL(module))
  const src = join(root, 'input')
  const dest = join(root, 'output')
  const sidecar = dest + '.sha256'
  const digest = createHash('sha256').update('valid').digest('hex')
  writeFileSync(src, 'stale')
  assert.throws(() => emitVerifiedSnapshot(src, dest, 'x86_64'), /Android Node/)
  assert(!existsSync(dest) && !existsSync(sidecar))
  writeFileSync(src, 'valid')
  assert.equal(emitVerifiedSnapshot(src, dest, 'x86_64'), digest)
  for (const mode of ['stale', 'wrong-abi', 'legacy', 'rejected']) {
    writeFileSync(src, mode)
    assert.throws(() => emitVerifiedSnapshot(src, dest, 'x86_64'))
    assert.equal(readFileSync(dest, 'utf8'), 'valid')
    assert.equal(readFileSync(sidecar, 'utf8'), digest)
    assert(!readdirSync(root).some(name => name.startsWith('.snapshot-export-')))
  }
  const builder = readFileSync(join(import.meta.dirname, '../build-apk.mjs'), 'utf8')
  assert.match(builder, /if \(EMIT_SNAPSHOT\) \{[^}]*emitVerifiedSnapshot\(snapIn, emitPath, ABI\)[^}]*EMIT_SNAPSHOT OK/)
})
