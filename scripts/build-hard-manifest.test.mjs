import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const generator = join(root, 'scripts', 'build-hard-manifest.mjs')
const factoryName = '@vendor/factory'
const factoryPatches = [['patches/a.yml', 'first patch\n'], ['patches/b.yml', 'second patch\n']]

function fixture(profileText = '', { profile = { dsh: { profile: { bundles: [factoryName] } } }, bundlePackage = { name: factoryName, version: '1.2.3', dsh: { bundle: { patch: factoryPatches.map(([path]) => path) } } }, patchFiles = Object.fromEntries(factoryPatches), profileBundlePackage = null, installBundleSymlink = false, drift = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hard-manifest-'))
  const archive = join(dir, 'snapshot.tar.xz')
  const output = join(dir, 'manifest.json')
  const py = String.raw`import io,sys,tarfile,json
texts={
 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml': b"- insert:\n  - id: base-entry\n    name: '@vendor/dsh-base'\n",
 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml': b"- insert:\n  - id: web-entry\n    name: '@vendor/dsh-web-app'\n",
 'home/.dsh/profiles/web/cordis.patch.yml': sys.argv[2].encode(),
 'home/.dsh/profiles/web/package.json': json.dumps(json.loads(sys.argv[3])).encode(),
}
if sys.argv[4] != 'null':
  texts['usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@vendor/factory/package.json']=json.dumps(json.loads(sys.argv[4])).encode()
if sys.argv[6] != 'null':
  texts['home/.dsh/profiles/web/node_modules/@vendor/factory/package.json']=json.dumps(json.loads(sys.argv[6])).encode()
for path,text in json.loads(sys.argv[5]).items():
  base = 'usr/lib/node_modules/@deepseek-ai/dsh' if sys.argv[4] != 'null' else 'home/.dsh/profiles/web'
  texts[base+'/node_modules/@vendor/factory/'+path]=text.encode()
from pathlib import Path
overlay=json.loads(Path(sys.argv[8]).read_text(encoding='utf-8'))
engine='usr/lib/node_modules/@deepseek-ai/dsh/'
packages={name:version for name,version in overlay['packages'].items() if name.startswith('@deepseek-ai/')}
packages.update(overlay['pins'])
packages['@deepseek-ai/dsh']=overlay['engineVersion']
for name,version in packages.items():
  path=engine+('' if name=='@deepseek-ai/dsh' else 'node_modules/'+name+'/')+'package.json'
  if sys.argv[9]=='missing' and name=='@deepseek-ai/dsh-agent-loop': continue
  if name==sys.argv[9]: version='0.4.0'
  texts[path]=json.dumps(dict(name=name,version=version)).encode()
if sys.argv[9]=='nested':
  texts[engine+'node_modules/a/node_modules/@deepseek-ai/dsh-tools/package.json']=b'{"name":"@deepseek-ai/dsh-tools","version":"0.3.0-rc.2"}'
with tarfile.open(sys.argv[1],'w:xz') as archive:
  for path,text in reversed(list(texts.items())):
    item=tarfile.TarInfo(path)
    item.size=len(text)
    archive.addfile(item,io.BytesIO(text))
    if sys.argv[9]=='duplicate' and path==engine+'package.json': archive.addfile(item,io.BytesIO(text))
  if sys.argv[7] == 'true':
    item=tarfile.TarInfo('usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@vendor/factory')
    item.type=tarfile.SYMTYPE
    item.linkname='../../../../profile-copy'
    archive.addfile(item)`
  const made = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', py, archive, profileText, JSON.stringify(profile), JSON.stringify(bundlePackage), JSON.stringify(patchFiles), JSON.stringify(profileBundlePackage), String(installBundleSymlink), join(root, 'scripts/snapshot-config/engine-overlay.json'), drift], { encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  return { dir, archive, output }
}

function bundleHash(files) {
  const hash = createHash('sha256').update('DSHBNDL1', 'ascii')
  for (const [path, content] of files) {
    const pathBytes = Buffer.from(path, 'utf8')
    const bytes = Buffer.from(content, 'utf8')
    const pathLen = Buffer.alloc(4); pathLen.writeUInt32BE(pathBytes.length)
    const contentLen = Buffer.alloc(8); contentLen.writeBigUInt64BE(BigInt(bytes.length))
    hash.update(pathLen).update(pathBytes).update(contentLen).update(bytes)
  }
  return hash.digest('hex')
}

test('hard manifest binds exact inserts and selected factory bundle patches to final snapshot', () => {
  const f = fixture("- insert:\n  - id: factory-one\n    name: '@vendor/factory'\n    config:\n      name: display-only\n- insert:\n  - id: factory-two\n    name: local-hard\n")
  try {
    const run = spawnSync(process.execPath, [generator, '--snapshot', f.archive, '--out', f.output], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const manifest = JSON.parse(readFileSync(f.output, 'utf8'))
    assert.equal(manifest.schema, 2)
    assert.equal(manifest.complete, true)
    const pin = JSON.parse(readFileSync(join(root, 'scripts/source-build/harness-040rc1.json'), 'utf8'))
    assert.deepEqual(manifest.harness, { version: pin.version, commit: pin.commit,
      lockSha256: pin.lockSha256, packagesSha256: pin.packagesSha256 })
    assert.equal(manifest.fingerprint.length, 64)
    assert.deepEqual(manifest.entries, [
      { id: 'base-entry', name: '@vendor/dsh-base' },
      { id: 'web-entry', name: '@vendor/dsh-web-app' },
      { id: 'factory-one', name: '@vendor/factory' },
      { id: 'factory-two', name: 'local-hard' },
    ])
    assert.deepEqual(manifest.profileEntries, [
      { id: 'factory-one', name: '@vendor/factory' },
      { id: 'factory-two', name: 'local-hard' },
    ])
    assert.deepEqual(manifest.names, ['@vendor/dsh-base', '@vendor/dsh-web-app', '@vendor/factory', 'local-hard'])
    assert.deepEqual(manifest.factoryBundles, [{ name: factoryName, version: '1.2.3', patchSha256: bundleHash(factoryPatches) }])
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('storage inventory rounds files independently and counts implicit parents and links once', () => {
  const read = fixture => {
    const run = spawnSync(process.execPath, [generator, '--snapshot', fixture.archive, '--out', fixture.output], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const manifest = JSON.parse(readFileSync(fixture.output, 'utf8'))
    assert.equal(manifest.fingerprint, createHash('sha256').update(readFileSync(fixture.archive)).digest('hex'))
    return manifest.snapshotStorage
  }
  const base = fixture()
  const extra = fixture('', { patchFiles: {
    ...Object.fromEntries(factoryPatches), 'other/tiny': 'x', 'other/full': 'y'.repeat(4096),
    'other/over': 'z'.repeat(4097), 'other/empty': '',
  } })
  const linked = fixture('', { installBundleSymlink: true })
  try {
    const before = read(base)
    const after = read(extra)
    assert.equal(after.entries - before.entries, 5)
    assert.equal(after.dataBytes - before.dataBytes, 8194)
    assert.equal(after.allocatedBytes['4096'] - before.allocatedBytes['4096'], 5 * 4096)
    assert.equal(after.allocatedBytes['16384'] - before.allocatedBytes['16384'], 4 * 16384)
    assert.equal(read(linked).allocatedBytes['4096'] - before.allocatedBytes['4096'], 4096)
  } finally {
    for (const f of [base, extra, linked]) rmSync(f.dir, { recursive: true, force: true })
  }
})

test('a patch outside the streaming metadata cache still uses the declared content and order', () => {
  const files = [['custom/without-extension', 'custom patch\n'], ...factoryPatches]
  const f = fixture('', {
    bundlePackage: { name: factoryName, version: '1.2.3', dsh: { bundle: { patch: files.map(([name]) => name) } } },
    patchFiles: Object.fromEntries(files),
  })
  try {
    const run = spawnSync(process.execPath, [generator, '--snapshot', f.archive, '--out', f.output], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const manifest = JSON.parse(readFileSync(f.output, 'utf8'))
    assert.equal(manifest.factoryBundles[0].patchSha256, bundleHash(files))
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('factory digest uses a golden, ordered, path-and-content-bound encoding', () => {
  const expected = bundleHash(factoryPatches)
  assert.equal(expected, 'bdcb30e4206cb3058c8f762907fa3044b95374d9dcc988c353e824e54f0db709')
  assert.notEqual(bundleHash([...factoryPatches].reverse()), expected)
  assert.notEqual(bundleHash([[factoryPatches[0][0], 'changed\n'], factoryPatches[1]]), expected)
  assert.notEqual(bundleHash([['renamed/a.yml', factoryPatches[0][1]], factoryPatches[1]]), expected)
})

test('factory ownership rejects same-name metadata mismatch and missing patch bytes', () => {
  for (const options of [
    { bundlePackage: { name: '@vendor/impostor', version: '1.2.3', dsh: { bundle: { patch: 'patches/a.yml' } } } },
    { bundlePackage: { name: factoryName, version: '1.2.3', dsh: { bundle: { patch: 'patches/missing.yml' } } } },
  ]) {
    const f = fixture('', options)
    try {
      const run = spawnSync(process.execPath, [generator, '--snapshot', f.archive, '--out', f.output], { encoding: 'utf8' })
      assert.notEqual(run.status, 0)
      assert.match(run.stderr, /identity mismatch|patch file missing/)
    } finally { rmSync(f.dir, { recursive: true, force: true }) }
  }
})

test('bundle identity follows Harness install-first resolution when profile has an impostor duplicate', () => {
  const f = fixture('', { profileBundlePackage: { name: factoryName, version: '999.0.0', dsh: { bundle: { patch: 'wrong.yml' } } } })
  try {
    const run = spawnSync(process.execPath, [generator, '--snapshot', f.archive, '--out', f.output], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const manifest = JSON.parse(readFileSync(f.output, 'utf8'))
    assert.deepEqual(manifest.factoryBundles, [{ name: factoryName, version: '1.2.3', patchSha256: bundleHash(factoryPatches) }])
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('an unresolved install symlink cannot silently fall back to a profile duplicate', () => {
  const f = fixture('', {
    bundlePackage: null,
    profileBundlePackage: { name: factoryName, version: '999.0.0', dsh: { bundle: { patch: 'patch.yml' } } },
    installBundleSymlink: true,
  })
  try {
    const run = spawnSync(process.execPath, [generator, '--snapshot', f.archive, '--out', f.output], { encoding: 'utf8' })
    assert.notEqual(run.status, 0)
    assert.match(run.stderr, /crosses archive symlink/)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('an explicitly empty factory selection is preserved as known empty', () => {
  const f = fixture('', { profile: { dsh: { profile: { bundles: [] } } } })
  try {
    const run = spawnSync(process.execPath, [generator, '--snapshot', f.archive, '--out', f.output], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(JSON.parse(readFileSync(f.output, 'utf8')).factoryBundles, [])
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('hard manifest refuses a product insert that lacks exact id identity', () => {
  const f = fixture("- insert:\n  - name: '@vendor/factory'\n")
  try {
    const run = spawnSync(process.execPath, [generator, '--snapshot', f.archive, '--out', f.output], { encoding: 'utf8' })
    assert.notEqual(run.status, 0)
    assert.match(run.stderr, /no exact id/)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

// Use the same CLI as the build and final delivery steps, not an imported comparator.
function checkBoth(f, manifest, error) {
  const assets = join(f.dir, 'app', 'src', 'main', 'assets')
  mkdirSync(assets, { recursive: true })
  copyFileSync(f.archive, join(assets, 'snapshot.tar.xz'))
  writeFileSync(join(assets, 'snapshot.sha256'), manifest.fingerprint + '\n')
  writeFileSync(join(assets, 'plugin-hard-manifest.json'), JSON.stringify(manifest))
  const apk = join(f.dir, 'fixture.apk')
  const zip = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c',
    'import pathlib,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w") as z:\n  for p in pathlib.Path(sys.argv[2]).iterdir(): z.write(p,"assets/"+p.name)',
    apk, assets], { encoding: 'utf8' })
  assert.equal(zip.status, 0, zip.stderr)
  for (const args of [['--root', f.dir, '--require'], ['--apk', apk, '--sha256', manifest.fingerprint]]) {
    const run = spawnSync(process.execPath, [join(root, 'scripts/check-snapshot-fingerprint.mjs'), ...args], { encoding: 'utf8' })
    assert.equal(run.status, error ? 1 : 0, args[0] + ': ' + run.stderr + run.stdout)
    if (error) assert.match(run.stderr, error)
  }
}

test('root and APK require exact nonempty factory inventory, version and framed digest (#1947)', () => {
  const f = fixture("- insert:\n  - id: factory-one\n    name: '@vendor/factory'\n", {
    profileBundlePackage: { name: factoryName, version: '999', dsh: { bundle: { patch: 'wrong.yml' } } },
  })
  try {
    const run = spawnSync(process.execPath, [generator, '--snapshot', f.archive, '--out', f.output], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    const manifest = JSON.parse(readFileSync(f.output, 'utf8'))
    checkBoth(f, manifest)
    const [row] = manifest.factoryBundles
    for (const [factoryBundles, error] of [
      [undefined, /factoryBundles 缺失/], [[], /factoryBundles 缺失/],
      [[row, row], /factoryBundles 重复/],
      [[row, { ...row, name: 'extra' }], /inventory differs/],
      [[{ ...row, version: '2' }], /version mismatch/],
      [[{ ...row, patchSha256: bundleHash([...factoryPatches].reverse()) }], /patchSha256 mismatch/],
    ]) checkBoth(f, { ...manifest, factoryBundles }, error)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('archive profile and winning package are checked independently of the generator', () => {
  const pkg = { name: factoryName, version: '1.2.3', dsh: { bundle: { patch: factoryPatches.map(([path]) => path) } } }
  const fallback = { bundlePackage: null, profileBundlePackage: pkg }
  const selection = (...bundles) => ({ dsh: { profile: { bundles } } })
  for (const [options, error] of [
    [fallback, null],
    [{ ...fallback, installBundleSymlink: true }, /archive link/],
    [{ profile: selection(factoryName, factoryName) }, /duplicate profile/],
    [{ profile: selection(factoryName, 'extra') }, /inventory differs/],
    [{ profile: { ...selection(factoryName), 'dsh.profile.bundles': [] } }, /conflicting legacy/],
    [{ bundlePackage: { ...pkg, name: 'impostor' }, profileBundlePackage: pkg }, /package name mismatch/],
    [{ bundlePackage: { ...pkg, dsh: { bundle: { patch: '../outside.yml' } } } }, /unsafe patch path/],
  ]) {
    const f = fixture('', options)
    try {
      const entries = [{ name: factoryName, id: 'a' }]
      checkBoth(f, {
        schema: 2, complete: true, entries, profileEntries: entries,
        fingerprint: createHash('sha256').update(readFileSync(f.archive)).digest('hex'),
        factoryBundles: [{ name: factoryName, version: pkg.version, patchSha256: bundleHash(factoryPatches) }],
      }, error)
    } finally { rmSync(f.dir, { recursive: true, force: true }) }
  }
})

test('final archive rejects a stable release, stale dependency, hidden copy, missing or duplicate identity', () => {
  for (const drift of ['@deepseek-ai/dsh', '@deepseek-ai/dsh-agent-loop', '@deepseek-ai/cordis', '@earendil-works/pi-ai',
    'nested', 'missing', 'duplicate']) {
    const f = fixture('', { drift })
    try {
      const run = spawnSync(process.execPath, [generator, '--snapshot', f.archive, '--out', f.output], { encoding: 'utf8' })
      assert.notEqual(run.status, 0, drift)
      assert.match(run.stderr, /Harness baseline: (wrong package in|missing package metadata|invalid or duplicate metadata)/, drift)
    } finally { rmSync(f.dir, { recursive: true, force: true }) }
  }
})
