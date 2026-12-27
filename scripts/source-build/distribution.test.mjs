import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkReleaseSource, shellIdentity } from './shell-identity.mjs'
import { releaseNotes } from './release-notes.mjs'
import { checkBioniluxInputs } from './prepare-bionilux.mjs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const workflow = name => read('../../.github/workflows/' + name + '.yml')
const published = { versionName: '0.15.0-preview-3', versionCode: 95 }

test('preview and managed test share code 95 with distinct names and selectors', () => {
  assert.deepEqual(shellIdentity(), published)
  assert.deepEqual(shellIdentity('-DEV-FAST'), { versionName: published.versionName + '-DEV-FAST', versionCode: 96 })
  assert.deepEqual(shellIdentity('', '95'), published)
  assert.equal(shellIdentity('-cua-local95').versionCode, published.versionCode)
  assert.notEqual(shellIdentity('-cua-local95').versionName, published.versionName)
  for (const [suffix, code] of [['-test2', 87], ['-cua-test91', 91], ['-cua-test92', 92],
    ['-cua-test93', 93], ['-cua-local95', 95]]) {
    const expected = { versionName: '0.15.0-preview' + suffix, versionCode: code }
    assert.deepEqual(shellIdentity(suffix), expected)
    assert.deepEqual(shellIdentity(suffix, String(code)), expected)
    assert.throws(() => shellIdentity(suffix, '96'))
  }
  for (const [suffix, code] of [['-2', 90], ['-2', 97], ['-3', 96], ['-3', 97], ['', 96],
    ['', 90], ['', 97], ['-test2', 95], ['-new', 90], ['-new', 95], ['-new', 94], ['-new', '1e3']]) {
    assert.throws(() => shellIdentity(suffix, code))
  }
})

test('release cannot inherit a test, branch, fork, previous tag, different workflow or mixed SHA', () => {
  const repo = 'kelai141/dsh-mobile-apk'
  const ref = 'refs/tags/v' + published.versionName
  const source = '1'.repeat(40)
  const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: repo,
    GITHUB_SHA: source, GITHUB_WORKFLOW_SHA: source, GITHUB_REF: ref,
    GITHUB_WORKFLOW_REF: repo + '/.github/workflows/release.yml@' + ref }
  assert.deepEqual(checkReleaseSource(source, env), published)
  const staged = { ...env, DSH_PREVIEW_3: 'true', ORG_GRADLE_PROJECT_phoneControlCua: 'true',
    DSH_CUA_EXPECTED_SCREEN: 'virtual-1', DSH_CUA_EXPECTED_TIMINGS: 'false' }
  assert.deepEqual(checkReleaseSource(source, staged), published)
  for (const drift of [{ DSH_PREVIEW_3: 'false' }, { DSH_CUA_EXPECTED_SCREEN: '' },
    { DSH_CUA_EXPECTED_SCREEN: 'real' }, { DSH_CUA_EXPECTED_SCREEN: 'virtual-2' },
    { DSH_CUA_EXPECTED_TIMINGS: 'true' }, { DSH_CUA_EXPECTED_TIMINGS: undefined },
    { DSH_RC2_CUA_LOCAL: 'true' }, { DSH_RC2_CUA95: 'true' }, { GITHUB_REF: 'refs/heads/main' },
    { GITHUB_WORKFLOW_SHA: '2'.repeat(40) }]) {
    assert.throws(() => checkReleaseSource(source, { ...staged, ...drift }))
  }
  for (const drift of [{ GITHUB_REF: 'refs/heads/main' }, { GITHUB_REF: 'refs/heads/test' },
    { GITHUB_REF: 'refs/tags/v0.15.0-preview-2' }, { GITHUB_EVENT_NAME: 'push' }, { GITHUB_REPOSITORY: 'fork/mobile' },
    { GITHUB_WORKFLOW_REF: repo + '/.github/workflows/build-apk.yml@' + ref }, { GITHUB_SHA: '2'.repeat(40) },
    { GITHUB_WORKFLOW_SHA: '2'.repeat(40) }, { DSH_RC2_CUA_LOCAL: 'true' }, { DSH_RC2_CUA95: 'true' },
    { DSH_RC2_PREVIEW_2: 'true' }, { ORG_GRADLE_PROJECT_phoneControlCua: 'true' }]) {
    assert.throws(() => checkReleaseSource(source, { ...env, ...drift }))
  }
})

test('release inputs must match the current Bionilux lock, including loader order', () => {
  const { bionilux: pin } = JSON.parse(read('./harness-040rc1.json'))
  const loaders = ['bionilux-loader-aarch64.so', 'bionilux-loader-x86_64.so'].map(key => pin.sha256[key])
  const inputs = { tag: pin.tag, manifestSha: pin.sha256['linux-release.json'], loaderSha: loaders.join(' ') }
  checkBioniluxInputs(inputs)
  for (const drift of [{ tag: 'v0.10.10' }, { manifestSha: '0'.repeat(64) },
    { loaderSha: loaders.reverse().join(' ') }, { loaderSha: loaders[0] }]) {
    assert.throws(() => checkBioniluxInputs({ ...inputs, ...drift }))
  }
})

test('only the tagged release workflow can collect signing inputs, debug uploads are artifacts only', () => {
  const release = workflow('release')
  const candidate = workflow('build-apk')
  assert.match(release, /preview-build:[^]*?needs: \[identity\][^]*?abi: both\s+preview_3: true\s+suffix: ''\s+version_code: ''\s+harness_040rc1: true/)
  assert.match(release, /\.versionCode == \$code and \.versionName == \$ver/)
  assert.doesNotMatch(release, /preview-2|version_code: '90'|harness_rc2/)
  assert.match(candidate, /DSH_PREVIEW_3: .*github\.ref == 'refs\/tags\/v0\.15\.0-preview-3'.*inputs\.abi == 'both'.*inputs\.suffix == ''.*inputs\.version_code == ''/)
  for (const name of ['build-apk', 'build-apk-source', 'release', 'build-apk-debug-x86_64', 'build-apk-debug-arm64']) {
    const yaml = workflow(name)
    assert.match(yaml, /prepare-bionilux\.mjs --github-env/)
    assert.match(yaml, /check-snapshot-pin\.py --abi .* --apk/)
    if (name.startsWith('build-apk-debug-')) {
      assert.match(yaml, /actions\/upload-artifact/)
      assert.doesNotMatch(yaml, /publish:|contents: write|gh release upload|v0\.10\.10/)
    }
  }
})

test('both release paths require the full original two-device adoption result', () => {
  const release = workflow('release')
  const identity = release.split('  identity:\n')[1].split('  snapshot:\n')[0]
  assert.match(identity, /fetch-depth: 0/)
  assert.match(identity, /run: bash scripts\/source-build\/check-release-adoption\.sh/)
  assert.doesNotMatch(identity, /continue-on-error|if:|\|\| true/)
  for (const job of ['snapshot','preview-build']) {
    assert.ok(release.includes('  ' + job + ':\n    needs: [identity]'))
  }
  const gate = read('./check-release-adoption.sh')
  assert.match(gate, /set -euo pipefail/)
  assert.match(gate, /for abi in arm64 x86_64/)
  assert.match(gate, /git show "\$previous:scripts\/plugin-test-samples\.json"/)
  assert.match(gate, /check-harness-adoption\.mjs/)
  assert.match(gate, /assert\.equal\(state, "validated"\)/)
  assert.match(gate, /assert\.deepEqual\(results\.map.*"arm64", "x86_64"/)
})

test('both draft jobs preserve supplied Markdown and template empty or blank notes', () => {
  const yaml = workflow('release')
  assert.equal(yaml.split('node scripts/source-build/release-notes.mjs "$ver" > ').length - 1, 2)
  assert.doesNotMatch(yaml, /test -n "\$RELEASE_NOTES"/)
  const { versionName } = published
  for (const input of [undefined, '', '  \n\t\r\n']) {
    const template = releaseNotes(versionName, input)
    assert.ok(template.startsWith('# v' + versionName + ' 发布说明\n'))
    assert.match(template, /更新内容[\s\S]+待填写/)
  }
  const supplied = '  # 变更说明\r\n\n- $shell\n- **保留格式**  \n'
  assert.equal(releaseNotes(versionName, supplied), supplied)
  assert.throws(() => releaseNotes('', supplied), /版本/)
})
