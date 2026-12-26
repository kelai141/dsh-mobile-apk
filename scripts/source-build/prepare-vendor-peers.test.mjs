import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { prepareVendorPeers } from './prepare-vendor-peers.mjs'
import { candidateFramework, rc4, rc5 } from './harness-candidate.mjs'

const source = resolve(import.meta.dirname, '../..')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const names = ['dshmarketplace-plugin', 'dsh-plugin-subscriptions']
const production = '0.2.2-rc.3'
const candidate = '0.3.0-rc.1'
const target = 'bb6cdc38265d7e445b9ae6e18ff025cc918a9b87'

function fixture(t, full = false) {
  const root = mkdtempSync(join(tmpdir(), 'vendor-host-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  const path = join(root, 'scripts/contract.json')
  const contract = read(join(source, 'scripts/contract.json'))
  const delta = contract.runtimeCompat.metadataDeltas.find(d => d.pkg === names[0])
  assert.equal(delta.targetSourceCommit, contract.upstream.commit)
  for (const field of delta.fields) assert.equal(field.to, contract.baseline)
  const manifests = names.map(name => {
    const relative = join('vendor', name, full ? '' : 'package.json')
    cpSync(join(source, relative), join(root, relative), { recursive: true, filter: p => !p.endsWith('node_modules') })
    return join(root, 'vendor', name, 'package.json')
  })
  write(path, contract)
  function stage({ version, commit } = { version: candidate, commit: target }) {
    Object.assign(contract, { baseline: version, ...candidateFramework(version) })
    Object.assign(contract.upstream, { rootVersion: version, tag: 'dsh-v' + version, commit })
    delta.targetSourceCommit = commit
    for (const field of delta.fields) field.to = version
    write(path, contract)
  }
  return { root, path, contract, manifests, stage }
}

test('exact peers only: production untouched, staged conversion idempotent', t => {
  const { root, manifests, stage, contract } = fixture(t)
  const before = manifests.map(read)
  const isProduction = contract.baseline === production
  if (isProduction) assert.throws(() => prepareVendorPeers(root), /exact staged/)
  stage()
  assert.deepEqual(prepareVendorPeers(root), isProduction ? names : [])
  assert.deepEqual(prepareVendorPeers(root), [])
  const after = manifests.map(read)
  for (const [index, manifest] of after.entries()) {
    for (const [key, spec] of Object.entries(manifest.peerDependencies)) {
      const expected = { '@deepseek-ai/cordis': '4.2.0', '@deepseek-ai/schemastery': '3.20.0', undici: '>=8.11.2' }
      assert.equal(spec, expected[key] ?? candidate)
    }
    assert.deepEqual({ ...manifest, peerDependencies: before[index].peerDependencies }, before[index])
  }
})

test('reject target or vendor drift before writing even the first package', t => {
  const { root, stage, manifests, contract, path } = fixture(t)
  stage()
  contract.upstream.commit = 'f'.repeat(40)
  write(path, contract)
  assert.throws(() => prepareVendorPeers(root), /exact staged/)
  stage()
  const first = readFileSync(manifests[0])
  const original = read(manifests[1])
  write(manifests[1], { ...original, version: '0.10.0' })
  assert.throws(() => prepareVendorPeers(root), /identity/)
  original.peerDependencies['@deepseek-ai/dsh-llm'] = '*'
  write(manifests[1], original)
  assert.throws(() => prepareVendorPeers(root), /peer set/)
  assert.deepEqual(readFileSync(manifests[0]), first)
})

for (const [version, env] of [
  [production, 'DSH_VENDOR_BASE'], [candidate, 'DSH_VENDOR_CANDIDATE'], [rc4.version, 'DSH_VENDOR_RC4'],
  [rc5.version, 'DSH_VENDOR_RC5'],
]) {
  test('real DSH host registration and disposal: ' + version, { skip: !process.env[env] }, t => {
    const { root, stage, contract, manifests } = fixture(t, true)
    assert.equal(contract.baseline, production, 'run both host probes from the production tree')
    if (version !== production) {
      for (const manifest of manifests) cpSync(manifest, manifest + '.before')
      stage([rc4, rc5].find(pin => pin.version === version))
      prepareVendorPeers(root)
    }
    symlinkSync(resolve(process.env[env], 'node_modules'), join(root, 'node_modules'), 'junction')
    cpSync(join(import.meta.dirname, 'vendor-host-probe.mjs'), join(root, 'probe.mjs'))
    execFileSync(process.execPath, ['probe.mjs', version], {
      cwd: root, stdio: 'inherit', timeout: 30_000,
      env: { HOME: root, USERPROFILE: root, DSH_HOME: root, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    })
  })
}
