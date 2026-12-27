// The protected preview keeps its release identity when using the managed phone provider.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { current } from './harness-candidate.mjs'
import { checkReleaseSource } from './shell-identity.mjs'

export function previewCuaStage(root, abi, env = process.env) {
  if (env.DSH_PREVIEW_3 !== 'true') return false
  const read = name => readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n')
  const input = JSON.parse(read('.deploy-tmp/rc1-inputs.json'))
  const release = checkReleaseSource(input.source, env)
  assert(env.ORG_GRADLE_PROJECT_phoneControlCua === 'true', 'preview requires the managed native flag')
  assert(['arm64', 'x86_64'].includes(abi) && input.abi === abi && input.stage === 'inputs-only'
    && input.version === current.version && input.commit === current.commit && input.lock === current.lockSha256
    && input.versionName === release.versionName && input.versionCode === release.versionCode,
  'preview requires its matching ABI, source, lock and public identity')
  const phone = JSON.parse(read('plugins/dsh-android-phone-control/package.json'))
  assert(phone.main === 'lib/android-cua-production.mjs' && phone.exports?.['.'] === './' + phone.main,
    'preview requires the managed phone provider entry')
  const profile = read('scripts/profile-web.cordis.patch.yml')
  assert(profile.split('androidCuaProfile:').length === 2
    && profile.includes('        androidCuaProfile: managed-rc2\n        screenId: virtual-1\n')
    && !/^\s*traceTimings:/m.test(profile), 'preview requires virtual-1 without timing traces')
  return true
}
