// The tagged release and the local preview share a provider, never their source authority.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { current } from './harness-candidate.mjs'
import { checkReleaseSource, shellIdentity } from './shell-identity.mjs'

// Source preparation runs on an untouched commit. Staging intentionally changes
// the isolated project, so later checks bind its HEAD and the prepared receipts.
export function localPreviewIdentity(root, source, env = process.env, { clean = false } = {}) {
  if (env.DSH_LOCAL_PREVIEW_3 !== 'true') return null
  const conflicts = /^(DSH_RC2_|DSH_CUA\d|DSH_PREVIEW_3$|GITHUB_(WORKFLOW_REF|RUN_ID|SHA)$)/
  assert(!Object.keys(env).some(key => conflicts.test(key) && env[key])
    && env.GITHUB_ACTIONS !== 'true' && !env.ORG_GRADLE_PROJECT_versionCode && !env.ORG_GRADLE_PROJECT_versionNameSuffix,
  'local preview cannot mix Actions, release, test or version overrides')
  assert(env.DSH_CANDIDATE_VERSION === current.version && env.ORG_GRADLE_PROJECT_phoneControlCua === 'true'
    && env.DSH_CUA_EXPECTED_SCREEN === 'virtual-1' && env.DSH_CUA_EXPECTED_TIMINGS === 'false',
  'invalid local preview configuration')
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: root, encoding: 'utf8' }).trim()
  assert(/^[a-f0-9]{40}$/.test(source) && source === git('rev-parse', 'HEAD'), 'wrong local preview source')
  if (clean) assert.equal(git('status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none'), '',
    'local preview requires clean committed inputs')
  const identity = shellIdentity()
  assert.deepEqual(identity, { versionName: '0.15.0-preview-3', versionCode: 95 }, 'wrong local preview identity')
  return identity
}

export function previewCuaStage(root, abi, env = process.env) {
  const local = env.DSH_LOCAL_PREVIEW_3 === 'true'
  const tagged = env.DSH_PREVIEW_3 === 'true'
  const receipt = '.deploy-tmp/rc1-inputs.json'
  if (!local && !tagged && !existsSync(join(root, receipt))) return false
  const read = name => readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n')
  const input = JSON.parse(read(receipt))
  assert(local ? input.localPreview === true : !Object.hasOwn(input, 'localPreview'), 'mismatched local preview receipt')
  if (!local && !tagged) return false
  const identity = local ? localPreviewIdentity(root, input.source, env) : checkReleaseSource(input.source, env)
  if (local) {
    const digest = path => createHash('sha256').update(readFileSync(join(root, path))).digest('hex')
    assert.deepEqual(input.bases, current.nodeBases, 'wrong local preview Node inputs')
    assert(input.assets === current.assetsSha256[abi] && input.contract === digest('scripts/contract.json')
      && input.overlay === digest('scripts/snapshot-config/engine-overlay.json')
      && !Object.hasOwn(input, 'dispatch'), 'wrong local preview inputs')
  }
  assert(env.ORG_GRADLE_PROJECT_phoneControlCua === 'true', 'preview requires the managed native flag')
  assert(['arm64', 'x86_64'].includes(abi) && input.abi === abi && input.stage === 'inputs-only'
    && input.version === current.version && input.commit === current.commit && input.lock === current.lockSha256
    && input.versionName === identity.versionName && input.versionCode === identity.versionCode,
  'preview requires its matching ABI, source, lock and public identity')
  const phone = JSON.parse(read('plugins/dsh-android-phone-control/package.json'))
  assert(phone.main === 'lib/android-cua-production.mjs' && phone.exports?.['.'] === './' + phone.main,
    'preview requires the managed phone provider entry')
  const profile = read('scripts/profile-web.cordis.patch.yml')
  assert(profile.split('androidCuaProfile:').length === 2
    && profile.split('screenId:').length === 2
    && profile.includes("    - id: android-phone-control\n      name: '@dsh-android/dsh-android-phone-control'\n" +
      '      config:\n        androidCuaProfile: managed-rc2\n        screenId: virtual-1\n')
    && ['ui-cua', 'cua-runtime'].every(id => profile.includes(`- id: ${id}\n  disabled: true\n`))
    && !/^\s*traceTimings:/m.test(profile), 'preview requires virtual-1 without timing traces')
  return true
}
