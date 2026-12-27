import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const contract = JSON.parse(readFileSync(new URL('./contract.json', import.meta.url), 'utf8'))

test('source capture follows the contract package manager and rejects stale identities', () => {
  const root = mkdtempSync(join(tmpdir(), 'rc3-anchor-identity-'))
  try {
    const scripts = join(root, 'scripts')
    mkdirSync(join(scripts, 'snapshot-config'), { recursive: true })
    mkdirSync(join(scripts, 'patches'))
    copyFileSync(new URL('./patches/resolve-engine-patch-target.mjs', import.meta.url), join(scripts, 'patches', 'resolve-engine-patch-target.mjs'))
    copyFileSync(new URL('./probe-engine-anchors.mjs', import.meta.url), join(scripts, 'probe-engine-anchors.mjs'))
    writeFileSync(join(scripts, 'contract.json'), JSON.stringify(contract))
    writeFileSync(join(scripts, 'snapshot-config', 'engine-overlay.json'), JSON.stringify({
      engineVersion: contract.baseline, rootPackage: { version: contract.baseline },
    }))
    const manifest = {
      commit: contract.upstream.commit,
      packageManager: contract.upstream.packageManager,
      lockfileSha256: 'a'.repeat(64),
    }
    const input = join(root, 'source.json')
    const run = (data) => {
      writeFileSync(input, JSON.stringify(data))
      return spawnSync(process.execPath, [join(scripts, 'probe-engine-anchors.mjs'), '--source-manifest', input, '--clean'], { encoding: 'utf8' })
    }
    assert.equal(run(manifest).status, 0)
    for (const delta of [
      { packageManager: 'pnpm@0.0.1' },
      { commit: '0'.repeat(40) },
      { lockfileSha256: 'not-a-lock-hash' },
    ]) {
      const result = run({ ...manifest, ...delta })
      assert.equal(result.status, 2)
      assert.match(result.stderr, /source-build manifest/)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('capture discovers exactly one reviewed frontend owner even if the asset hash changes', t => {
  const root = mkdtempSync(join(tmpdir(), 'draft-owner-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, 'scripts')
  const cache = join(root, '.deploy-tmp', 'engine-overlay')
  const assets = join(root, 'package', 'dist', 'assets')
  const registry = JSON.parse(readFileSync(new URL('./patches/registry.json', import.meta.url), 'utf8'))
  const draft = registry.patches.find(patch => patch.id === 'draft-persistence')
  const version = contract.baseline
  const name = '@deepseek-ai/dsh-web-frontend'
  for (const dir of [cache, assets, join(scripts, 'patches'), join(scripts, 'snapshot-config')]) mkdirSync(dir, { recursive: true })
  for (const file of ['patches/resolve-engine-patch-target.mjs', 'probe-engine-anchors.mjs', 'contract.json']) {
    copyFileSync(new URL('./' + file, import.meta.url), join(scripts, file))
  }
  writeFileSync(join(scripts, 'patches', 'registry.json'), JSON.stringify({ patches: [draft] }))
  writeFileSync(join(scripts, 'snapshot-config', 'engine-overlay.json'), JSON.stringify({
    engineVersion: version, rootPackage: { name: '@deepseek-ai/dsh', version }, packages: { [name]: version },
  }))
  writeFileSync(join(root, 'package', 'package.json'), JSON.stringify({ name, version }))
  const entry = 'index-next-hash.js'
  const anchors = draft.targetDiscovery.contains.join('\n')
  const run = () => {
    const tarball = join(cache, 'deepseek-ai-dsh-web-frontend-' + version + '.tgz')
    const tar = spawnSync('tar', ['-czf', tarball, '-C', root, 'package'], { encoding: 'utf8' })
    assert.equal(tar.status, 0, tar.stderr)
    return spawnSync(process.execPath, [join(scripts, 'probe-engine-anchors.mjs'), '--fixtures', '--capture-only'], { encoding: 'utf8' })
  }
  writeFileSync(join(assets, 'index-decoy.js'), draft.targetDiscovery.contains[0])
  const missing = run()
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /expected one reviewed owner chunk.*got 0/)
  writeFileSync(join(assets, entry), anchors)
  const success = run()
  assert.equal(success.status, 0, success.stderr)
  const manifest = join(scripts, 'patches', 'tests', 'fixtures', 'manifest.json')
  const captured = readFileSync(manifest, 'utf8')
  assert.deepEqual(JSON.parse(captured).capture.discoveredTargets[draft.id], [draft.targetDiscovery.directory + '/' + entry])
  writeFileSync(join(assets, 'index-duplicate.js'), anchors)
  const duplicate = run()
  assert.equal(duplicate.status, 2)
  assert.match(duplicate.stderr, /expected one reviewed owner chunk.*got 2/)
  assert.equal(readFileSync(manifest, 'utf8'), captured)
})
