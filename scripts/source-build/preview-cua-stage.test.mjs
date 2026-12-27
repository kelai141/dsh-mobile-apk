import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { stage } from '../../plugins/dsh-android-phone-control/cua-rc2/stage.mjs'
import { current } from './harness-candidate.mjs'
import { previewCuaStage } from './preview-cua-stage.mjs'
import { shellIdentity } from './shell-identity.mjs'

const repo = 'kelai141/dsh-mobile-apk'
const source = 'b'.repeat(40)
const tag = 'refs/tags/v0.15.0-preview-3'
const releaseEnv = {
  GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF: tag, GITHUB_WORKFLOW_REF: repo + '/.github/workflows/release.yml@' + tag,
  GITHUB_SHA: source, GITHUB_WORKFLOW_SHA: source, DSH_PREVIEW_3: 'true',
  ORG_GRADLE_PROJECT_phoneControlCua: 'true', DSH_CUA_EXPECTED_SCREEN: 'virtual-1',
  DSH_CUA_EXPECTED_TIMINGS: 'false',
}

test('ordinary builds never select preview staging', () => {
  assert.equal(previewCuaStage('unused', 'arm64', {}), false)
  assert.equal(previewCuaStage('unused', 'x86_64', { DSH_RC2_CUA_LOCAL: 'true' }), false)
})

for (const abi of ['x86_64', 'arm64']) {
  test('public preview binds the staged managed provider and the correct inputs for ' + abi, t => {
    const root = mkdtempSync(join(tmpdir(), 'preview-cua-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const plugin = 'plugins/dsh-android-phone-control/'
    const profile = 'scripts/profile-web.cordis.patch.yml'
    const copy = name => {
      mkdirSync(dirname(join(root, name)), { recursive: true })
      cpSync(new URL('../../' + name, import.meta.url), join(root, name))
    }
    for (const file of ['package.json', 'tsconfig.json', 'src/index.ts', 'cua-rc2/index.mjs',
      'cua-rc2/virtual.mjs', 'cua-rc2/production.mjs']) copy(plugin + file)
    copy(profile)
    copy('scripts/contract.json')
    mkdirSync(join(root, '.deploy-tmp'))
    const input = { stage: 'inputs-only', abi, source, version: current.version, commit: current.commit,
      lock: current.lockSha256, ...shellIdentity() }
    const put = patch => writeFileSync(join(root, '.deploy-tmp/rc1-inputs.json'), JSON.stringify({ ...input, ...patch }))
    put({})
    const check = (flags = {}) => previewCuaStage(root, abi, { ...releaseEnv, ...flags })
    assert.throws(() => check(), /provider entry/)
    stage(root, 'virtual-1', false, true)
    assert.equal(check(), true)
    for (const flags of [{ ORG_GRADLE_PROJECT_phoneControlCua: 'false' }, { DSH_CUA_EXPECTED_TIMINGS: 'true' },
      { DSH_CUA_EXPECTED_SCREEN: 'virtual-2' }, { DSH_RC2_CUA_LOCAL: 'true' }, { GITHUB_REF: 'refs/heads/main' }]) {
      assert.throws(() => check(flags))
    }
    for (const patch of [{ source: 'a'.repeat(40) }, { stage: 'unverified' }, { versionCode: 94 },
      { versionName: '0.15.0-preview-cua-local95' }, { version: '0.4.0' }, { lock: '0'.repeat(64) },
      { commit: '0'.repeat(40) }, { abi: abi === 'x86_64' ? 'arm64' : 'x86_64' }]) {
      put(patch)
      assert.throws(() => check())
    }
    put({})
    const file = join(root, profile)
    const staged = readFileSync(file, 'utf8')
    for (const invalid of [staged.replace('managed-rc2', 'virtual-rc2'), staged.replace('virtual-1', 'virtual-2'),
      staged + '\n        traceTimings: true\n', staged + '\n        androidCuaProfile: managed-rc2\n']) {
      writeFileSync(file, invalid)
      assert.throws(() => check(), /virtual-1/)
    }
  })
}
