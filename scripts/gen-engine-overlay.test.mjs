import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const engine = '1.2.3-rc.4'
const pkg = '@deepseek-ai/dsh-example'
const orphan = '@deepseek-ai/dsh-legacy'
const helper = '@deepseek-ai/dsh-ssh-helper-runtime'
const script = 'scripts/gen-engine-overlay.mjs'
const manifest = 'scripts/snapshot-config/engine-overlay.json'
const cache = '.deploy-tmp/engine-overlay-versions.json'

function fixture(t, extra = {}, cli = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'apk-engine-overlay-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const save = (path, json) => writeFileSync(join(cwd, path), JSON.stringify(json))
  const read = () => readFileSync(join(cwd, manifest), 'utf8')
  const upstream = join(cwd, 'upstream')
  for (const dir of ['scripts/snapshot-config', '.deploy-tmp', 'upstream/packages/ui/example', 'upstream/packages/helper', 'upstream/apps/cli', 'upstream/apps/web']) {
    mkdirSync(join(cwd, dir), { recursive: true })
  }
  cpSync(new URL('./gen-engine-overlay.mjs', import.meta.url), join(cwd, script))
  save('upstream/package.json', { version: engine })
  save('upstream/apps/cli/package.json', { name: '@deepseek-ai/dsh', version: engine, ...cli })
  save('upstream/apps/web/package.json', { name: '@deepseek-ai/dsh-web-frontend', version: engine })
  save('upstream/packages/ui/example/package.json', { name: pkg, version: engine, ...extra })
  save('upstream/packages/helper/package.json', { name: helper, version: engine, private: true })
  const git = (...args) => execFileSync('git', args, { cwd: upstream, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture')
  git('tag', '--no-sign', 'v' + engine)
  const contract = {
    baseline: engine, upstreamRepo: 'upstream', cordis: '4.1.0', schemastery: '3.19.0',
    upstream: { describe: 'v' + engine, commit: git('rev-parse', 'HEAD'), rootVersion: engine },
  }
  save('scripts/contract.json', contract)
  const before = {
    engineVersion: '1.0.0', packages: { [orphan]: '1.0.0', got: '14.6.6' },
    keepUnpublished: [pkg + ' (1.0.0)', 'legacy (2.0.0)'],
    pins: { untouched: '1.0.0' }, assemblyInventory: { reviewed: true }, nested: { a: { b: '1' } },
  }
  save(manifest, before)
  save(cache, { [pkg + '@' + engine]: true })
  const run = (version = engine, ...args) => spawnSync(process.execPath, [script, '--offline', '--engine', version, ...args], { cwd, encoding: 'utf8' })
  return { cwd, save, read, run, before, contract }
}

test('APK-only preview and write use committed packages, preserve manual policy, and converge', t => {
  const { run, read, before, save } = fixture(t)
  save('upstream/packages/ui/example/package.json', { name: 'local-edit', version: '9.9.9' })
  const original = read()
  const preview = run()
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /dsh-example/)
  assert.equal(read(), original)
  const result = run(engine, '--write')
  assert.equal(result.status, 0, result.stderr)
  const updated = JSON.parse(read())
  assert.equal(updated.rootPackage.version, engine)
  assert.equal(updated.packages[pkg], engine)
  assert.equal(updated.packages[orphan], undefined)
  assert.equal(updated.packages[helper], undefined)
  assert.equal(updated.packages['@deepseek-ai/cordis'], '4.1.0')
  assert.equal(updated.packages['@deepseek-ai/schemastery'], '3.19.0')
  assert.equal(updated.packages['@deepseek-ai/dsh-web-frontend'], engine)
  assert.equal(updated.packages.got, '14.6.6')
  assert.deepEqual(updated.keepUnpublished, ['legacy (2.0.0)'])
  for (const key of ['pins', 'assemblyInventory', 'nested']) assert.deepEqual(updated[key], before[key])
  assert.match(run(engine, '--write').stdout, /登记表无变化/)
})

test('missing offline evidence never turns into an unpublished package or a network lookup', t => {
  const { save, read, run } = fixture(t)
  const original = read()
  save(cache, {})
  const missing = run(engine, '--write')
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /缺少离线发布记录/)
  assert.equal(read(), original)
  save(cache, { [pkg + '@' + engine]: false })
  const result = run(engine, '--write')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /目标版本未发布/)
  assert.equal(read(), original)
})

test('rejects an unpinned target or a mismatched upstream commit before writing', t => {
  const { run, save, read, contract } = fixture(t)
  const original = read()
  for (const invalid of ['latest', '^1.2.3', '1.2.3']) assert.notEqual(run(invalid, '--write').status, 0)
  contract.upstream.commit = '0'.repeat(40)
  save('scripts/contract.json', contract)
  assert.match(run(engine, '--write').stderr, /上游提交/)
  assert.equal(read(), original)
})

for (const [name, extra, error] of [
  ['a mixed package version', { version: '1.0.0' }, /版本不符/],
  ['a removed but still referenced package', { dependencies: { [orphan]: '*' } }, /仍引用/],
  ['a newly mounted private helper', { optionalDependencies: { [helper]: '*' } }, /SSH helper/],
]) {
  test('refuses ' + name, t => {
    const { run, read } = fixture(t, extra)
    const original = read()
    const result = run(engine, '--write')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, error)
    assert.equal(read(), original)
  })
}

test('network errors and invalid metadata are not evidence of a missing release', t => {
  const { cwd, save, read } = fixture(t)
  save('scripts/snapshot-config/preinstall.json', { npmMirrors: ['https://fixture.invalid'] })
  const original = read()
  for (const stub of ['throw Error("offline")', 'return Response.json({})']) {
    writeFileSync(join(cwd, 'registry.mjs'), 'globalThis.fetch = async () => { ' + stub + ' }')
    const result = spawnSync(process.execPath, ['--import', './registry.mjs', script, '--engine', engine, '--write'],
      { cwd, encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /无法核实 npm 发布信息/)
    assert.equal(read(), original)
  }
})

for (const [name, mirrors, replies, expected] of [
  ['stale mirror 404, then npm', ['mirror', 'npm'], ['404', 'found'], true],
  ['mirror lacks version, then npm', ['mirror', 'npm'], ['missing', 'found'], true],
  ['npm lacks version, then mirror', ['npm', 'mirror'], ['missing', 'found'], true],
  ['unavailable npm and stale mirror', ['npm', 'mirror'], ['offline', '404'], null],
  ['missing version on a mirror only', ['mirror'], ['missing'], null],
  ['confirmed npm 404', ['npm', 'mirror'], ['404', 'offline'], false],
  ['invalid version identity', ['npm', 'mirror'], ['wrong', '404'], null],
]) {
  test('registry evidence: ' + name, t => {
    const { cwd, save, read } = fixture(t)
    const original = read()
    const npmMirrors = mirrors.map(id => id === 'npm' ? 'https://registry.npmjs.org' : 'https://mirror.invalid')
    save('scripts/snapshot-config/preinstall.json', { npmMirrors })
    writeFileSync(join(cwd, 'registry.mjs'), `
      const replies = ${JSON.stringify(replies)}
      const pkg = ${JSON.stringify(pkg)}, version = ${JSON.stringify(engine)}
      globalThis.fetch = async () => {
        const reply = replies.shift()
        if (reply === 'offline') throw Error('offline')
        if (reply === '404') return new Response(null, { status: 404 })
        const record = { version: reply === 'wrong' ? '2.0.0' : version, dist: { tarball: 'https://test.invalid/pkg.tgz' } }
        return Response.json({ name: pkg, versions: reply === 'missing' ? {} : { [version]: record } })
      }
    `)
    const result = spawnSync(process.execPath, ['--import', './registry.mjs', script, '--engine', engine, '--write'],
      { cwd, encoding: 'utf8' })
    if (expected === null) {
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /无法核实 npm 发布信息/)
      assert.equal(read(), original)
    } else if (expected === false) {
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /目标版本未发布/)
      assert.equal(read(), original)
      assert.equal(JSON.parse(readFileSync(join(cwd, cache)))[pkg + '@' + engine], false)
    } else {
      assert.equal(result.status, 0, result.stderr)
      assert.equal(JSON.parse(read()).packages[pkg], engine)
    }
  })
}

test('old DSH keep entries require explicit review, including CLI-only references', t => {
  for (const referenced of [false, true]) {
    const { save, before, run, read } = fixture(t, {}, referenced ? { dependencies: { [orphan]: '1.0.0' } } : {})
    before.keepUnpublished.push(orphan + ' (1.0.0)')
    save(manifest, before)
    const original = read()
    const result = run(engine, '--write')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, referenced ? /上游仍引用旧基座包/ : /slim\.engineStalePackages/)
    assert.equal(read(), original)
  }
})

test('a different CLI version cannot be hidden by a matching workspace root', t => {
  const { run, read } = fixture(t, {}, { version: '1.2.3' })
  const original = read()
  const result = run(engine, '--write')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /上游产品包身份不符/)
  assert.equal(read(), original)
})
