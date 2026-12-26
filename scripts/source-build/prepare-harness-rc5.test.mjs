import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { candidateLock, rc1, rc2, rc4, rc5, stageCandidatePeers } from './harness-candidate.mjs'
import { prepareVendorPeers } from './prepare-vendor-peers.mjs'
import { rc1RoutePolicy } from './rc1-route-policy.mjs'

process.env.DSH_CANDIDATE_VERSION = rc5.version
const { candidateContract } = await import('./prepare-harness-rc1.mjs')
const root = join(import.meta.dirname, '../..')
const read = path => JSON.parse(readFileSync(join(root, path)))
const contract = () => candidateContract(read('scripts/contract.json'))

test('RC5 pins the published terminal assets and keeps the reviewed Android footprint', () => {
  const c = contract()
  const lock = candidateLock(c.baseline)
  assert.equal(c.upstreamRepo, '.deploy-tmp/harness-030rc5')
  assert.equal(c.upstream.tag, 'dsh-v0.3.0-rc.5')
  assert.equal(c.upstream.commit, '42235f1263a2e7bd2e07617d27f498dcbb77a261')
  assert.equal(c.upstreamRows.total, 229)
  assert.equal(c.clientSlots.upstreamUniverse.total, 130)
  const previous = candidateLock(rc4.version)
  for (const key of ['framework', 'components', 'vendor', 'nodeBases', 'patchSha256', 'lockSha256',
    'slots', 'basePatchSha256', 'cuaPatchSha256', 'chatPatchSha256', 'bashToolSha256']) {
    assert.deepEqual(lock[key], previous[key], key)
  }
  assert.deepEqual(Object.keys(lock.terminalAssets).sort(), ['client-ui-tool/lib/client.js', 'tool-pwsh/lib/index.js'])
  for (const hash of Object.values(lock.terminalAssets)) assert.match(hash, /^[a-f0-9]{64}$/)
  assert.notEqual(lock.assetsSha256.arm64, lock.assetsSha256.x86_64)
  for (const other of [rc1, rc2, rc4]) {
    for (const key of ['packagesSha256', 'publicationMapSha256']) assert.notEqual(lock[key], other[key])
    for (const abi of ['arm64', 'x86_64']) assert.notEqual(lock.assetsSha256[abi], other.assetsSha256[abi])
  }
  const policy = read('scripts/api-route-auth-policy.json')
  assert.equal(rc1RoutePolicy(policy, c).upstreamRoutes.length, 29)
  c.upstream.commit = rc4.commit
  assert.throws(() => rc1RoutePolicy(policy, c), assert.AssertionError)
})

test('RC5 stages project and vendor peers together without accepting RC4 inputs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rc5-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function copy(path) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    copyFileSync(join(root, path), join(dir, path))
  }
  const repos = Object.keys(rc1.devPins)
  const projects = [...repos, 'plugins/dsh-session-delete']
  for (const repo of projects) {
    copy(repo + '/package.json')
    copy(repo + '/package-lock.json')
  }
  const gaps = read('scripts/contract-pin-gaps.json').gaps
  stageCandidatePeers(dir, gaps, repos, rc5.version)
  for (const repo of projects) {
    const manifest = JSON.parse(readFileSync(join(dir, repo, 'package.json')))
    const lock = JSON.parse(readFileSync(join(dir, repo, 'package-lock.json')))
    assert.deepEqual(manifest.peerDependencies, lock.packages[''].peerDependencies)
    assert.deepEqual(manifest.devDependencies, read(repo + '/package.json').devDependencies)
    const peers = Object.entries(manifest.peerDependencies).filter(([name]) => name.startsWith('@deepseek-ai/dsh'))
    assert(peers.length > 0)
    for (const [, range] of peers) assert.equal(range, '0.2.2-rc.3 || 0.3.0-rc.5')
  }
  assert.throws(() => stageCandidatePeers(dir, gaps, repos, rc4.version), /unexpected DSH peers/)
  const c = contract()
  const vendors = Object.keys(rc5.vendorManifests)
  for (const name of vendors) copy('vendor/' + name + '/package.json')
  mkdirSync(join(dir, 'scripts'))
  const write = () => writeFileSync(join(dir, 'scripts/contract.json'), JSON.stringify(c))
  write()
  assert.deepEqual(prepareVendorPeers(dir), vendors)
  for (const name of vendors) {
    const bytes = readFileSync(join(dir, 'vendor', name, 'package.json'))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), rc5.vendorManifests[name])
  }
  c.upstream.commit = rc4.commit
  write()
  assert.throws(() => prepareVendorPeers(dir), /exact staged/)
})

test('RC5 is mutually exclusive and cannot use the standard, preview or CUA outputs', () => {
  const workflow = readFileSync(join(root, '.github/workflows/build-apk.yml'), 'utf8').replaceAll('\r\n', '\n')
  assert.match(workflow, /harness_rc5:\s+description:[^\n]+\s+type: boolean\s+default: false/)
  assert.match(workflow, /DSH_CANDIDATE_VERSION: .*inputs.harness_rc5 && '0.3.0-rc.5' \|\| inputs.harness_rc4/)
  const lines = workflow.split('\n')
  const guard = lines.find(line => line.includes('(inputs.harness_rc4 || inputs.harness_rc5) &&'))
  for (const condition of ['inputs.harness_rc4 && inputs.harness_rc5', "github.event_name != 'workflow_dispatch'",
    "github.ref != 'refs/heads/main'", 'inputs.harness_rc1', 'inputs.harness_rc2', 'inputs.node_candidate',
    'inputs.source_audit', "inputs.suffix != '-test2'", "inputs.version_code != '87'",
    "inputs.android_cua_screen != ''", 'inputs.android_cua_timings']) assert(guard.includes(condition), condition)
  for (const name of ['DSH_RC2_PREVIEW_2', 'DSH_RC2_CUA91', 'DSH_RC2_CUA92', 'DSH_RC2_CUA93']) {
    assert(lines.find(line => line.trim().startsWith(name + ':')).includes('!inputs.harness_rc5'))
  }
  assert.match(workflow, /上传 APK 产物[^\n]+\n +if: .* !inputs.harness_rc4 && !inputs.harness_rc5 /)
  assert.match(workflow, /if: .*inputs.harness_rc2 \|\| inputs.harness_rc4 \|\| inputs.harness_rc5 .*\n +id: rc1/)
})
