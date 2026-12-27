import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkCua95Dispatch } from './check-cua95-dispatch.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
// Historical JSON files are evidence only. No build reads or inherits their values.
export const rc0401 = read(join(import.meta.dirname, 'harness-040rc1.json'))
export const current = rc0401
export const candidates = [current]

// Engine-only source checks need no Android project or test package metadata.
function code95() {
  const profile = read(join(import.meta.dirname, 'shell-test-profiles.json'))['-cua-local95']
  assert(profile?.versionCode === 95, 'missing managed CUA95 identity')
  return profile
}

// The local switch is never a GitHub Actions opt-in.
export function localCuaIdentity(abi, version, env = process.env) {
  if (env.DSH_RC2_CUA_LOCAL !== 'true') return null
  assert(version === current.version && (env.DSH_CANDIDATE_VERSION ?? version) === version
    && ['arm64', 'x86_64'].includes(abi)
    && env.GITHUB_ACTIONS !== 'true' && env.DSH_RC2_CUA95 !== 'true'
    && !['DSH_RC2_PREVIEW_2', 'DSH_PREVIEW_3', 'DSH_RC2_CUA91', 'DSH_RC2_CUA92', 'DSH_RC2_CUA93', 'DSH_RC2_CUA94'].some(key => env[key] === 'true'),
    'invalid local managed CUA target')
  return code95()
}

export function code95Identity(abi, version, source, env = process.env) {
  if (env.DSH_RC2_CUA95 !== 'true') return localCuaIdentity(abi, version, env)
  checkCua95Dispatch(abi, source, env)
  assert.equal(version, current.version, 'CUA95 requires the current Harness pin')
  assert.equal(env.DSH_CANDIDATE_VERSION ?? version, version, 'mixed CUA95 candidate version')
  return code95()
}

export function localCuaStage(root, abi, env = process.env) {
  if (env.DSH_RC2_CUA_LOCAL !== 'true' && env.DSH_RC2_CUA95 !== 'true') return false
  const proof = read(join(root, '.deploy-tmp/rc1-inputs.json'))
  const local = code95Identity(abi, env.DSH_CANDIDATE_VERSION, proof.source, env)
  const plugin = read(join(root, 'plugins/dsh-android-phone-control/package.json'))
  assert(proof.stage === 'inputs-only' && proof.abi === abi && proof.version === current.version && proof.commit === current.commit
    && proof.versionCode === local.versionCode && proof.versionName === local.versionName
    && plugin.main === 'lib/android-cua-production.mjs' && plugin.exports?.['.'] === './' + plugin.main,
    'expected isolated local managed CUA project after staging')
  return true
}

export function candidateLock(version) {
  assert.equal(version, current.version, 'unsupported candidate version')
  return structuredClone(current)
}

export function candidateFramework(version) {
  return candidateLock(version).framework
}

export function candidateRepo(version) {
  return '.deploy-tmp/harness-' + candidateLock(version).version.replace(/[.-]/g, '')
}

// The committed compiler and runtime peers now agree. Check the reviewed
// declarations and npm lock roots as-is, never retarget a stale checkout.
export function stageCandidatePeers(root, gaps, repos, version) {
  const { framework, devPins } = candidateLock(version)
  assert.deepEqual(gaps, [], 'unreviewed runtime peer exceptions')
  assert.deepEqual(repos.slice().sort(), Object.keys(devPins).sort(), 'incomplete peer inventory')
  for (const repo of [...repos, 'plugins/dsh-session-delete']) {
    const manifest = read(join(root, repo, 'package.json'))
    const lock = read(join(root, repo, 'package-lock.json'))
    const peers = manifest.peerDependencies
    assert.deepEqual(lock.packages[''].peerDependencies, peers, 'peer lock drift: ' + repo)
    assert.deepEqual(lock.packages[''].devDependencies, manifest.devDependencies, 'development lock drift: ' + repo)
    assert(Object.keys(peers).some(name => /^@deepseek-ai\/dsh(?:-|$)/.test(name)), 'missing DSH peer: ' + repo)
    if (repo === 'plugins/dsh-session-delete') assert.equal(manifest.peerDependenciesMeta['@deepseek-ai/dsh']?.optional, true)
    for (const [key, record] of Object.entries(lock.packages)) {
      if (key && !key.startsWith('../')) continue
      for (const [name, range] of Object.entries(record.peerDependencies ?? {})) {
        if (!name.startsWith('@deepseek-ai/')) continue
        const expected = /^@deepseek-ai\/dsh(?:-|$)/.test(name) ? version : framework[name.slice('@deepseek-ai/'.length)]
        assert.equal(range, expected, 'unexpected DSH peers: ' + repo + ' ' + name)
      }
    }
  }
}
