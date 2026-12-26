import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkCua94Dispatch } from './check-cua94-dispatch.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
export const rc1 = read(join(import.meta.dirname, 'harness-rc1.json'))
export const rc2 = read(join(import.meta.dirname, 'harness-rc2.json'))
export const rc4 = read(join(import.meta.dirname, 'harness-rc4.json'))
export const rc5 = read(join(import.meta.dirname, 'harness-rc5.json'))
export const candidates = [rc1, rc2, rc4, rc5]

const code94 = { versionCode: 94, versionName: '0.15.0-preview-cua-local94' }

// The local switch is never a GitHub Actions opt-in.
export function localCuaIdentity(abi, version, env = process.env) {
  if (env.DSH_RC2_CUA_LOCAL !== 'true') return null
  assert(version === rc2.version && ['arm64', 'x86_64'].includes(abi)
    && env.GITHUB_ACTIONS !== 'true' && env.DSH_RC2_CUA94 !== 'true'
    && !['DSH_RC2_PREVIEW_2', 'DSH_RC2_CUA91', 'DSH_RC2_CUA92', 'DSH_RC2_CUA93'].some(key => env[key] === 'true'),
    'invalid local managed CUA target')
  return { ...code94 }
}

export function code94Identity(abi, version, source, env = process.env) {
  if (env.DSH_RC2_CUA94 !== 'true') return localCuaIdentity(abi, version, env)
  checkCua94Dispatch(abi, source, env)
  assert.equal(version, rc2.version, 'CUA94 requires RC2')
  return { ...code94 }
}

export function localCuaStage(root, abi, env = process.env) {
  if (env.DSH_RC2_CUA_LOCAL !== 'true' && env.DSH_RC2_CUA94 !== 'true') return false
  const proof = read(join(root, '.deploy-tmp/rc1-inputs.json'))
  const local = code94Identity(abi, env.DSH_CANDIDATE_VERSION, proof.source, env)
  const plugin = read(join(root, 'plugins/dsh-android-phone-control/package.json'))
  assert(proof.stage === 'inputs-only' && proof.abi === abi && proof.version === rc2.version && proof.commit === rc2.commit
    && proof.versionCode === local.versionCode && proof.versionName === local.versionName
    && plugin.main === 'lib/android-cua-production.mjs' && plugin.exports?.['.'] === './' + plugin.main,
    'expected isolated local managed CUA project after staging')
  return true
}

export function candidateFramework(version) {
  const pin = candidates.find(pin => pin.version === version)
  assert(pin, 'unsupported candidate version')
  return pin.framework ?? { cordis: '4.2.0', schemastery: '3.20.0' }
}

export function candidateRepo(version) {
  assert(candidates.some(pin => pin.version === version), 'unsupported candidate version')
  return '.deploy-tmp/harness-' + version.replace(/[.-]/g, '')
}

// Share the reviewed Node bases, patch, licenses and dependency overrides.
// Never infer a version from a floating tag, installed package or newest release.
export function candidateLock(version) {
  if (version === rc1.version) return structuredClone(rc1)
  const delta = candidates.find(pin => pin.version === version)
  assert(delta, 'unsupported candidate version')
  const lock = structuredClone({ ...rc1, ...delta })
  lock.components = { ...rc1.components, ...delta.components }
  lock.vendor = { ...rc1.vendor, ...delta.vendor }
  lock.stale['@deepseek-ai/dsh-cua-bundle'] = '0.3.0-rc.1'
  lock.slots.upsert.push({
    slot: 'plugins.item.control', kind: 'keyed', scope: 'root',
    file: 'upstream/packages/client/ui-plugin-manager/src/client/slot-contract.ts',
  })
  lock.slots.sha256 = delta.slotsSha256
  return lock
}

// Only in the temporary checkout. Keep the development compiler, dependency
// graph and RC1/production manifests untouched. Reject drift rather than
// regenerating any lockfile with npm.
export function stageCandidatePeers(root, gaps, repos, version) {
  assert(candidates.some(pin => pin.version === version), 'unsupported staged peer version')
  const oldRange = '0.2.2-rc.3 || ' + rc2.version
  const next = '0.2.2-rc.3 || ' + version
  const { cordis, schemastery } = candidateFramework(version)
  const framework = {
    '@deepseek-ai/cordis': ['4.1.0 || 4.2.0', '4.1.0 || ' + cordis],
    '@deepseek-ai/schemastery': ['3.19.0 || 3.20.0', '3.19.0 || ' + schemastery],
  }
  function ranges(name, range) {
    if (/^@deepseek-ai\/dsh(?:-|$)/.test(name)) return [oldRange, next]
    if (name === '@deepseek-ai/cordis' && range === '^4.1.0') return
    if (Object.hasOwn(framework, name)) return framework[name]
  }
  const changes = []
  for (const repo of [...repos, 'plugins/dsh-session-delete']) {
    const path = join(root, repo, 'package.json')
    const lockPath = join(root, repo, 'package-lock.json')
    const manifest = read(path)
    const lock = read(lockPath)
    const gap = gaps.find(g => g.repo === repo)
    const peers = manifest.peerDependencies
    assert.deepEqual(lock.packages[''].peerDependencies, peers, 'peer lock drift: ' + repo)
    for (const [name, range] of Object.entries(peers)) {
      const change = ranges(name, range)
      if (!change) continue
      const [source, after] = change
      const staged = gap?.runtimePeers?.[name]
      if (staged) assert.equal(staged.to, source, 'unexpected runtime peer: ' + repo)
      const before = staged?.from ?? source
      assert.equal(range, before, 'unexpected DSH peers: ' + repo + ' ' + name)
      if (repo === 'plugins/dsh-session-delete' && name === '@deepseek-ai/dsh') {
        assert.equal(manifest.peerDependenciesMeta[name]?.optional, true)
        peers[name] = lock.packages[''].peerDependencies[name] = next
        continue
      }
      const key = 'peerDependencies:' + name + '@'
      const index = gap.accepted.indexOf(key + before)
      assert(index >= 0, 'unreviewed peer: ' + repo + ' ' + name)
      gap.accepted[index] = key + after
      peers[name] = lock.packages[''].peerDependencies[name] = after
    }
    for (const [key, record] of Object.entries(lock.packages)) {
      if (!key.startsWith('../')) continue
      for (const [name, range] of Object.entries(record.peerDependencies ?? {})) {
        const change = ranges(name, range)
        if (change && range === change[0]) record.peerDependencies[name] = change[1]
      }
    }
    // The isolated copy already carries the target peer in both manifests.
    if (gap) delete gap.runtimePeers
    changes.push([path, manifest], [lockPath, lock])
  }
  for (const [path, value] of changes) writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}
