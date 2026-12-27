// Public defaults come from the Android project. Fixed verification packages
// retain their own names and installation codes across public preview bumps.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { resolveVersionSuffix } from '../resolve-version-suffix.mjs'

const profiles = JSON.parse(readFileSync(new URL('./shell-test-profiles.json', import.meta.url)))
const gradleFile = new URL('../../app/build.gradle.kts', import.meta.url)

export function parseGradleDefaultVersionCode(text) {
  return /providers\.gradleProperty\("versionCode"\)\.getOrElse\("([1-9][0-9]*)"\)/.exec(text)?.[1] ?? null
}

export function parseGradleBaseVersionName(text) {
  const value = /versionName\s*=\s*"([^"]+)"/.exec(text)?.[1]
  return /^\d+\.\d+\.\d+(?:-[A-Za-z0-9][A-Za-z0-9.-]*)?$/.test(value) ? value : null
}

export function shellIdentity(suffix = '', code = '', gradle = readFileSync(gradleFile, 'utf8')) {
  const name = parseGradleBaseVersionName(gradle)
  const base = Number(parseGradleDefaultVersionCode(gradle))
  assert(name && base > 90 && name !== '0.15.0-preview-2', 'missing or retired Gradle identity')
  assert(!['-2', '-3'].includes(suffix), 'retired or repeated preview suffix')
  if (Object.hasOwn(profiles, suffix)) {
    const profile = profiles[suffix]
    assert(!code || String(code) === String(profile.versionCode), 'wrong versionCode for ' + suffix)
    return { ...profile }
  }
  const versionName = resolveVersionSuffix(name, '', suffix).version
  const versionCode = code ? Number(code) : base + (suffix ? 1 : 0)
  assert((!code || String(versionCode) === String(code)) && Number.isSafeInteger(versionCode)
    && versionCode <= 2100000000 && (suffix ? versionCode > base : versionCode === base),
  'versionCode must match the public version or exceed it for a new test build')
  return { versionName, versionCode }
}

export function checkReleaseSource(source, env = process.env) {
  const identity = shellIdentity()
  const tag = 'refs/tags/v' + identity.versionName
  const repo = 'kelai141/dsh-mobile-apk'
  assert(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === repo
    && env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === tag
    && env.GITHUB_WORKFLOW_REF === repo + '/.github/workflows/release.yml@' + tag
    && /^[a-f0-9]{40}$/.test(source) && source === env.GITHUB_SHA && source === env.GITHUB_WORKFLOW_SHA,
  'release requires the exact upstream tag, workflow and checkout')
  assert(!Object.keys(env).some(key => /^DSH_RC2_(?:CUA|PREVIEW)/.test(key) && env[key] === 'true'),
    'release cannot mix candidate switches')
  // The identity job runs before staging. The APK verifier invokes this again
  // after the tagged preview has staged the same managed provider on both ABIs.
  if (env.ORG_GRADLE_PROJECT_phoneControlCua === 'true') {
    assert(identity.versionName === '0.15.0-preview-3' && identity.versionCode === 95
      && env.DSH_PREVIEW_3 === 'true' && env.DSH_CUA_EXPECTED_SCREEN === 'virtual-1'
      && env.DSH_CUA_EXPECTED_TIMINGS === 'false', 'invalid managed preview configuration')
  }
  return identity
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { values } = parseArgs({ options: { suffix: { type: 'string' }, code: { type: 'string' },
    release: { type: 'string' } } })
  const result = values.release === undefined ? shellIdentity(values.suffix, values.code) : checkReleaseSource(values.release)
  console.log(JSON.stringify(result))
}
