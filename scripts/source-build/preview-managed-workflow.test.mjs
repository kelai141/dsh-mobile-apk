import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { shellIdentity } from './shell-identity.mjs'

const workflow = name => readFileSync(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const build = workflow('build-apk')
const release = workflow('release')
const preview = release.split('\n  preview-build:\n')[1].split('\n  sign:\n')[0]
const assemble = preview.split('\n  preview-assemble:\n')[1]

function inOrder(text, clauses) {
  let start = 0
  for (const clause of clauses) {
    const index = text.indexOf(clause, start)
    assert.ok(index >= 0, 'missing or out of order: ' + clause)
    start = index + clause.length
  }
}

test('only the tagged release caller can request the public dual-ABI profile', () => {
  assert.deepEqual(shellIdentity(), { versionName: '0.15.0-preview-3', versionCode: 95 })
  assert.match(preview, /needs: \[identity\]\s+if: inputs.version == '0\.15\.0-preview-3'\s+uses: \.\/\.github\/workflows\/build-apk.yml\s+with:\s+abi: both\s+preview_3: true\s+suffix: ''\s+version_code: ''\s+harness_040rc1: true\s+preview-assemble:/)
  assert.doesNotMatch(preview, /-cua-local95|DSH_RC2_|continue-on-error/)
  assert.doesNotMatch(build.split('  workflow_dispatch:')[1].split('\nconcurrency:')[0], /preview_3/)
  const gate = build.match(/^      DSH_PREVIEW_3: (.+)$/m)[1]
  for (const predicate of [
    'inputs.preview_3', "github.event_name == 'workflow_dispatch'", "github.repository == 'kelai141/dsh-mobile-apk'",
    "github.ref == 'refs/tags/v0.15.0-preview-3'",
    "github.workflow_ref == format('{0}/.github/workflows/release.yml@{1}', github.repository, github.ref)",
    'github.workflow_sha == github.sha', 'inputs.harness_040rc1', '!inputs.source_audit', '!inputs.node_candidate',
    "inputs.abi == 'both'", "inputs.suffix == ''", "inputs.version_code == ''", "inputs.android_cua_screen == ''",
    '!inputs.android_cua_timings', ...[91, 92, 93].map(code => `inputs.cua${code}_expected_sha == ''`),
  ]) assert.ok(gate.includes(predicate), predicate)
  assert.doesNotMatch(gate, /\|\|/)
  assert.match(build, /inputs\.preview_3 .*env\.DSH_PREVIEW_3 != 'true'.*\n +run: exit 1/)
  assert.match(build, /inputs\.suffix == '-cua-local95'.*\n +run: exit 1/)
  inOrder(build, [
    'shell-identity.mjs --release', 'prepare-harness-rc1.mjs --abi',
    "inputs.harness_040rc1 && (env.DSH_PREVIEW_3 == 'true' || inputs.android_cua_screen != ''",
    'stage.mjs" --out', ':app:testDebugUnitTest', 'build-snapshot-013.mjs "$ABI"',
    'build-apk.mjs --abi "$ABI" --suffix "$SUFFIX"', 'DSH_CUA_EXPECTED_SCREEN:',
    "env.DSH_PREVIEW_3 == 'true'", "&& 'virtual-1' || inputs.android_cua_screen",
    'DSH_CUA_EXPECTED_TIMINGS: ${{ inputs.android_cua_timings }}',
    'verify-rc1-apk.py', 'name: preview-3-input-',
  ])
})

test('stage passes the protected managed environment before Gradle, preserving existing test selectors', () => {
  // Run only the option selection. Capture GITHUB_ENV and stage argv in memory.
  const options = build.match(/          opts=\(\)\n[^]*?\/cua-rc2\/stage\.mjs"[^\n]+/)[0]
  assert.match(options, />> "\$GITHUB_ENV"/)
  const bash = process.platform === 'win32'
    ? resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe')
    : '/bin/bash'
  const script = 'node() { shift 3; printf "%s\\n" "$@"; }\n' + options.replace('>> "$GITHUB_ENV"', '>&1')
  function stage(env, valid = true) {
    const result = spawnSync(bash, ['--noprofile', '--norc', '-eu', '-c', script], {
      encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_WORKSPACE: '/src',
        plugin: 'plugins/dsh-android-phone-control', DSH_PREVIEW_3: 'false', DSH_RC2_CUA92: 'false', DSH_RC2_CUA93: 'false',
        CUA_SCREEN: '', CUA_TIMINGS: 'false', ...env },
    })
    assert.ifError(result.error)
    assert.equal(result.status, valid ? 0 : 1, result.stderr)
    return result.stdout.trim().split(/\r?\n/)
  }
  const managed = ['ORG_GRADLE_PROJECT_phoneControlCua=true', '--screen', 'virtual-1', '--managed']
  assert.deepEqual(stage({ DSH_PREVIEW_3: 'true' }), [
    'DSH_PREVIEW_3=true', 'DSH_CUA_EXPECTED_SCREEN=virtual-1', 'DSH_CUA_EXPECTED_TIMINGS=false', ...managed,
  ])
  for (const selector of ['DSH_RC2_CUA92', 'DSH_RC2_CUA93']) assert.deepEqual(stage({ [selector]: 'true' }), managed)
  assert.deepEqual(stage({ CUA_SCREEN: 'virtual-1' }), ['--screen', 'virtual-1'])
  assert.deepEqual(stage({ CUA_SCREEN: 'virtual-4', CUA_TIMINGS: 'true' }), ['--screen', 'virtual-4', '--trace-timings'])
  stage({ DSH_PREVIEW_3: 'true', CUA_SCREEN: 'virtual-1' }, false)
  stage({ DSH_PREVIEW_3: 'true', CUA_TIMINGS: 'true' }, false)
})

test('signing inputs require both managed APKs with release identity, no test dispatch and verified native metadata', () => {
  assert.match(release, /run: bash scripts\/source-build\/check-release-adoption\.sh/)
  assert.match(assemble, /needs: \[preview-build\][^]*?shell-identity\.mjs --release [^\n]+[^]*?check-release-tag\.sh [^\n]+[^]*?for abi in arm64 x86_64; do/)
  for (const guard of [
    '.source == $sha', '.abi == $abi', '.apkSha256 == $hash', '.versionCode == $code', '.versionName == $ver',
    '.version == $pin[0].version', '.commit == $pin[0].commit', '.lock == $pin[0].lockSha256',
    '.assets == $pin[0].assetsSha256[$abi]', '(has("dispatch") | not)', '.stage == "apk-not-device-tested"',
    '.managedAndroidFlag == true', '.engine.androidCua.mode == "managed-rc2"',
    '.engine.androidCua.screenId == "virtual-1"', '.engine.androidCua.traceTimings == false',
  ]) assert.ok(assemble.includes(guard), guard)
  inOrder(assemble, [
    'check-snapshot-pin.py --abi "$abi" --apk "$apk"', 'unzip -p "$apk" assets/snapshot.tar.xz',
    'verifier["check_manifest"](badging, preview3=True)', 'verifier["check_managed_manifest"](tree)',
    'return check_snapshot(abi, proof, tar)', 'require(check_preview("arm64") == check_preview("x86_64")',
    'uses: actions/upload-artifact',
  ])
  assert.match(release, /needs\.preview-assemble\.result == 'success' && needs\.release\.result == 'skipped'/)
})

test('the signing step checks actual provider bytes, both profiles, replay and capture with the APK verifier fixture', () => {
  const check = assemble.match(/          def check_snapshot\([^]*?(?=\n          def check_preview\()/)[0].replace(/^          /gm, '')
  const script = String.raw`
import test_verify_rc1_apk as fixtures
from copy import deepcopy
verifier = fixtures.verifier
require = verifier["require"]
${check}
fixture = fixtures.CuaInventoryTest()
args = dict(target="virtual-1", packaged="virtual-1", timings=False, managed=True, packaged_managed=True)
engine = fixture.check(**args)

# Reuse the verifier's in-memory tar generator and feed its bytes to the workflow.
def collect(tar, abi, version, expected, *args, **kwargs):
    replay = {path: dict(replayed=value, stage=value, embedded=value) for path, value in expected.items()}
    replay[verifier["LOOP"]].update(upstream="1"*64, patched=expected[verifier["LOOP"]])
    proof = dict(version=version, engine=deepcopy(engine), engineAssetReplay=replay)
    mutate(proof)
    return check_snapshot(abi, proof, tar)

fixtures.check_engine = collect
mutate = lambda proof: None
cua, loop = fixture.check(**args)
fixture.assertEqual(cua, engine["androidCua"])
fixture.assertEqual(loop["embedded"], engine[verifier["LOOP"]])
for bad in (dict(stale_runtime="lib/native-client.js"), dict(omit="lib/android-cua-production.mjs"),
            dict(bad_capture="late"), dict(wrong_row=True), dict(bad_peer=True)):
    with fixture.assertRaises(ValueError):
        fixture.check(**args, **bad)
for mutate in (lambda p: p["engine"]["androidCua"]["compiled"].pop("lib/virtual.mjs"),
               lambda p: p["engine"]["androidCua"]["compiled"].update({"lib/native-bridge.js": "0"*64}),
               lambda p: p["engine"]["androidCua"]["profiles"].pop("home/.dsh/profiles/web/cordis.patch.yml"),
               lambda p: p["engineAssetReplay"][verifier["LOOP"]].update(patched="1"*64),
               lambda p: p["engineAssetReplay"][verifier["LOOP"]].update(stage="0"*64)):
    with fixture.assertRaises(ValueError):
        fixture.check(**args)
`
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', script], { cwd: import.meta.dirname })
})
