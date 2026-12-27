import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { stage } from '../../plugins/dsh-android-phone-control/cua-rc2/stage.mjs'
import { current } from './harness-candidate.mjs'
import { localPreviewIdentity, previewCuaStage } from './preview-cua-stage.mjs'

const env = {
  DSH_LOCAL_PREVIEW_3: 'true', DSH_CANDIDATE_VERSION: current.version, ORG_GRADLE_PROJECT_phoneControlCua: 'true',
  DSH_CUA_EXPECTED_SCREEN: 'virtual-1', DSH_CUA_EXPECTED_TIMINGS: 'false',
}

test('local preview requires a separate selector and cannot mix hosted, release or test inputs', () => {
  assert.equal(localPreviewIdentity('unused', '', {}), null)
  for (const key of ['GITHUB_ACTIONS', 'GITHUB_WORKFLOW_REF', 'GITHUB_SHA', 'GITHUB_RUN_ID', 'DSH_PREVIEW_3',
    'DSH_RC2_PREVIEW_2', 'DSH_RC2_CUA_LOCAL', 'DSH_RC2_CUA95', 'DSH_RC2_CUA91', 'DSH_RC2_CUA_OTHER',
    'DSH_CUA95_EXPECTED_SHA', 'DSH_CUA95_ABI', 'ORG_GRADLE_PROJECT_versionCode', 'ORG_GRADLE_PROJECT_versionNameSuffix']) {
    assert.throws(() => localPreviewIdentity('unused', '', { ...env, [key]: 'true' }), /cannot mix/, key)
  }
  for (const key of Object.keys(env).filter(key => key !== 'DSH_LOCAL_PREVIEW_3')) {
    assert.throws(() => localPreviewIdentity('unused', '', { ...env, [key]: 'wrong' }), /configuration/, key)
  }
})

for (const abi of ['arm64', 'x86_64']) {
  test('local preview binds clean source, staged provider, RC inputs and ABI for ' + abi, t => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-local-preview-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
    const plugin = 'plugins/dsh-android-phone-control/'
    const profile = 'scripts/profile-web.cordis.patch.yml'
    const overlay = 'scripts/snapshot-config/engine-overlay.json'
    const contract = 'scripts/contract.json'
    const digest = name => createHash('sha256').update(readFileSync(join(root, name))).digest('hex')
    const files = ['package.json', 'tsconfig.json', 'src/index.ts', 'cua-rc2/index.mjs',
      'cua-rc2/virtual.mjs', 'cua-rc2/production.mjs'].map(name => plugin + name)
    for (const name of [...files, profile, contract, overlay]) {
      mkdirSync(dirname(join(root, name)), { recursive: true })
      cpSync(new URL('../../' + name, import.meta.url), join(root, name))
    }
    git('init', '-q')
    git('config', 'core.autocrlf', 'false')
    git('add', '.')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture', '--no-gpg-sign')
    const source = git('rev-parse', 'HEAD')
    const prepare = () => localPreviewIdentity(root, source, env, { clean: true })
    const identity = prepare()
    assert.deepEqual(identity, { versionName: '0.15.0-preview-3', versionCode: 95 })
    const receipt = { ...identity, localPreview: true, source, abi, stage: 'inputs-only', commit: current.commit,
      version: current.version, lock: current.lockSha256, assets: current.assetsSha256[abi], bases: current.nodeBases,
      overlay: digest(overlay), contract: digest(contract) }
    mkdirSync(join(root, '.deploy-tmp'))
    const put = patch => writeFileSync(join(root, '.deploy-tmp/rc1-inputs.json'), JSON.stringify({ ...receipt, ...patch }))
    const check = (flags = env) => previewCuaStage(root, abi, flags)
    put({})
    assert.throws(prepare, /clean committed inputs/)
    assert.throws(() => check(), /provider entry/)
    stage(root, 'virtual-1', false, true)
    assert.equal(check(), true)
    for (const flags of [{}, { DSH_PREVIEW_3: 'true' }, { DSH_RC2_CUA_LOCAL: 'true' }, { DSH_RC2_CUA95: 'true' }]) {
      assert.throws(() => check(flags), /mismatched local preview/)
    }
    for (const drift of [{ source: 'f'.repeat(40) }, { localPreview: undefined }, { localPreview: 1 }, { dispatch: {} },
      { stage: 'apk-not-device-tested' }, { versionCode: 96 }, { versionName: '0.15.0-preview-cua-local95' },
      { abi: abi === 'arm64' ? 'x86_64' : 'arm64' }, { commit: '' }, { version: '0.4.0' }, { lock: '' },
      { bases: {} }, { assets: '' }, { overlay: '' }, { contract: '' }]) {
      put(drift)
      assert.throws(() => check(), JSON.stringify(drift))
    }
    put({})
    const path = join(root, profile)
    const staged = readFileSync(path, 'utf8')
    for (const invalid of [staged.replace('managed-rc2', 'virtual-rc2'), staged + '\n        screenId: virtual-2\n',
      staged + '\n        traceTimings: true\n', staged.replace('id: ui-cua\n  disabled: true', 'id: ui-cua\n  disabled: false')]) {
      writeFileSync(path, invalid)
      assert.throws(() => check(), /virtual-1/)
    }
  })
}
