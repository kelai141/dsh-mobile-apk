import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { candidateLock, rc1, rc2, rc4, stageCandidatePeers } from './harness-candidate.mjs'
import { prepareVendorPeers } from './prepare-vendor-peers.mjs'
import { rc1RoutePolicy } from './rc1-route-policy.mjs'

process.env.DSH_CANDIDATE_VERSION = rc4.version
const { candidateContract } = await import('./prepare-harness-rc1.mjs')
const root = join(import.meta.dirname, '../..')
const read = path => JSON.parse(readFileSync(join(root, path)))
const contract = () => candidateContract(read('scripts/contract.json'))

test('RC4 pins a separate checkout, dependency closure and route review', () => {
  const c = contract()
  const lock = candidateLock(c.baseline)
  assert.equal(c.upstreamRepo, '.deploy-tmp/harness-030rc4')
  assert.equal(c.cordis, '4.2.1')
  assert.equal(c.schemastery, '3.20.1')
  assert.equal(lock.components['@deepseek-ai/cordis-plugin-loader'], '1.2.1')
  assert.equal(lock.vendor['@deepseek-ai/cosmokit'], '1.10.1')
  assert.equal(lock.components['node-addon-require-builtin'], rc1.components['node-addon-require-builtin'])
  assert.equal(lock.vendor.undici, rc1.vendor.undici)
  assert.equal(c.upstream.tag, 'dsh-v0.3.0-rc.4')
  assert.equal(c.upstream.commit, '22a53e17f6b4c38096bfa655da76c46f2f9887b3')
  assert.equal(c.upstreamRows.total, 229)
  assert.equal(c.clientSlots.upstreamUniverse.total, 130)
  assert.equal(lock.stale['@deepseek-ai/dsh-cua-bundle'], rc1.version)
  assert.deepEqual(lock.nodeBases, rc1.nodeBases)
  assert.equal(lock.cuaPatchSha256, rc2.cuaPatchSha256)
  assert.notEqual(lock.assetsSha256.arm64, lock.assetsSha256.x86_64)
  for (const other of [rc1, rc2]) {
    for (const key of ['lockSha256', 'packagesSha256', 'publicationMapSha256']) {
      assert.notEqual(lock[key], other[key])
    }
    for (const abi of ['arm64', 'x86_64']) assert.notEqual(lock.assetsSha256[abi], other.assetsSha256[abi])
  }
  assert.throws(() => candidateLock('0.3.0-rc.3'), /unsupported candidate/)
  const policy = read('scripts/api-route-auth-policy.json')
  assert.equal(rc1RoutePolicy(policy, c).upstreamRoutes.length, 29)
  c.upstream.commit = rc2.commit
  assert.throws(() => rc1RoutePolicy(policy, c), assert.AssertionError)
  assert.deepEqual(candidateLock(rc1.version), rc1)
})

test('RC4 stages exact mobile and vendor peers and rejects an RC2 checkout', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rc4-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function copy(path) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    copyFileSync(join(root, path), join(dir, path))
  }
  const repos = Object.keys(rc1.devPins)
  const all = [...repos, 'plugins/dsh-session-delete']
  for (const repo of all) {
    copy(repo + '/package.json')
    copy(repo + '/package-lock.json')
  }
  const gaps = read('scripts/contract-pin-gaps.json').gaps
  stageCandidatePeers(dir, gaps, repos, rc4.version)
  for (const repo of all) {
    const pkg = JSON.parse(readFileSync(join(dir, repo, 'package.json')))
    const lock = JSON.parse(readFileSync(join(dir, repo, 'package-lock.json')))
    assert.deepEqual(pkg.peerDependencies, lock.packages[''].peerDependencies)
    assert.deepEqual(pkg.devDependencies, read(repo + '/package.json').devDependencies)
    for (const [name, spec] of Object.entries({
      '@deepseek-ai/cordis': '4.1.0 || 4.2.1', '@deepseek-ai/schemastery': '3.19.0 || 3.20.1',
    })) {
      if (!pkg.peerDependencies[name] || repo === 'dsh-client-ui-responsive') continue
      assert.equal(pkg.peerDependencies[name], spec)
      assert(gaps.find(g => g.repo === repo).accepted.includes('peerDependencies:' + name + '@' + spec))
    }
    assert(Object.values(pkg.peerDependencies).includes('0.2.2-rc.3 || 0.3.0-rc.4'))
  }
  assert.throws(() => stageCandidatePeers(dir, gaps, repos, rc2.version), /unexpected DSH peers/)
  const c = contract()
  const vendors = Object.keys(rc4.vendorManifests)
  for (const name of vendors) copy('vendor/' + name + '/package.json')
  mkdirSync(join(dir, 'scripts'))
  const write = () => writeFileSync(join(dir, 'scripts/contract.json'), JSON.stringify(c))
  write()
  assert.deepEqual(prepareVendorPeers(dir), vendors)
  for (const name of vendors) {
    const bytes = readFileSync(join(dir, 'vendor', name, 'package.json'))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), rc4.vendorManifests[name])
  }
  c.cordis = '4.2.0'
  write()
  assert.throws(() => prepareVendorPeers(dir), /exact staged/)
  c.cordis = '4.2.1'
  c.upstream.commit = rc2.commit
  write()
  assert.throws(() => prepareVendorPeers(dir), /exact staged/)
})

test('RC4 is opt-in on main and excluded from preview-2, Android CUA and normal uploads', () => {
  const workflow = readFileSync(join(root, '.github/workflows/build-apk.yml'), 'utf8').replaceAll('\r\n', '\n')
  assert.match(workflow, /harness_rc4:\s+description:[^\n]+\s+type: boolean\s+default: false/)
  assert.match(workflow, /DSH_CANDIDATE_VERSION: .*inputs.harness_rc4 && '0.3.0-rc.4' \|\| inputs.harness_rc2/)
  assert.match(workflow, /DSH_RC2_PREVIEW_2: .*&& !inputs.harness_rc4 &&/)
  const guard = workflow.split('\n').find(line => line.includes('if: ${{ (inputs.harness_rc4 || inputs.harness_rc5) &&'))
  for (const condition of ["github.event_name != 'workflow_dispatch'", "github.ref != 'refs/heads/main'",
    'inputs.harness_rc4 && inputs.harness_rc5', 'inputs.harness_rc1', 'inputs.harness_rc2',
    'inputs.node_candidate', 'inputs.source_audit',
    "inputs.suffix != '-test2'", "inputs.version_code != '87'", "inputs.android_cua_screen != ''",
    'inputs.android_cua_timings']) assert(guard.includes(condition), condition)
  assert.match(workflow, /上传 APK 产物[^\n]+\n +if: .* !inputs.harness_rc1 && !inputs.harness_rc2 && !inputs.harness_rc4 /)
  assert.match(workflow, /if: .*inputs.harness_rc1 \|\| inputs.harness_rc2 \|\| inputs.harness_rc4 .*\n +id: rc1/)
})
