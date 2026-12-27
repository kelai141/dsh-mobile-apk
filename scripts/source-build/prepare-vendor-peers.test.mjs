import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { prepareVendorPeers } from './prepare-vendor-peers.mjs'
import { current } from './harness-candidate.mjs'

const source = resolve(import.meta.dirname, '../..')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const names = ['dshmarketplace-plugin', 'dsh-plugin-subscriptions']
const production = read(join(source, 'scripts/contract.json')).baseline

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
  return { root, path, contract, manifests }
}

test('the exact current vendor pair is verified without rewriting either manifest', t => {
  const { root, manifests, contract } = fixture(t)
  const before = manifests.map(path => readFileSync(path))
  assert.equal(contract.baseline, current.version)
  assert.deepEqual(prepareVendorPeers(root), [])
  assert.deepEqual(manifests.map(path => readFileSync(path)), before)
  for (const manifest of manifests.map(read)) {
    for (const [key, spec] of Object.entries(manifest.peerDependencies)) {
      const expected = { '@deepseek-ai/cordis': '4.3.0', '@deepseek-ai/schemastery': '3.21.0', undici: '>=8.11.2' }
      assert.equal(spec, expected[key] ?? current.version)
    }
  }
})

test('reject target or vendor drift before writing even the first package', t => {
  const { root, manifests, contract, path } = fixture(t)
  contract.upstream.commit = 'f'.repeat(40)
  write(path, contract)
  assert.throws(() => prepareVendorPeers(root), /exact staged/)
  contract.upstream.commit = current.commit
  write(path, contract)
  const first = readFileSync(manifests[0])
  const original = read(manifests[1])
  write(manifests[1], { ...original, version: '0.10.0' })
  assert.throws(() => prepareVendorPeers(root), /identity/)
  original.peerDependencies['@deepseek-ai/dsh-llm'] = '*'
  write(manifests[1], original)
  assert.throws(() => prepareVendorPeers(root), /peer set/)
  assert.deepEqual(readFileSync(manifests[0]), first)
})

test('real DSH host registration and disposal: ' + production, { skip: !process.env.DSH_VENDOR_BASE }, t => {
  const { root, contract } = fixture(t, true)
  assert.equal(contract.baseline, current.version)
  prepareVendorPeers(root)
  symlinkSync(resolve(process.env.DSH_VENDOR_BASE, 'node_modules'), join(root, 'node_modules'), 'junction')
  cpSync(join(import.meta.dirname, 'vendor-host-probe.mjs'), join(root, 'probe.mjs'))
  execFileSync(process.execPath, ['probe.mjs', production], {
    cwd: root, stdio: 'inherit', timeout: 30_000,
    env: { HOME: root, USERPROFILE: root, DSH_HOME: root, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  })
})
