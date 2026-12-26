import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { pruneHoistedDuplicates, pruneRetiredWebSeed } from './lib/profile-seed.mjs'
import { pruneReviewedPackages } from './lib/snapshot-slim.mjs'

const stage = JSON.parse(readFileSync(new URL('./snapshot-config/slim.json', import.meta.url))).retiredWebSeed
const retired = ['dsh-attachment-formats/lib/index.js', 'pdfjs-dist/package.json', 'LICENSE', 'lib/client.js']
const preserved = ['@napi-rs/canvas/package.json', 'third-party-plugin/package.json', '.pnpm/lock.yaml']

test('实际注入器保留 Android 运行时、未知文件和 PAX 元数据，遇损坏的 XZ 不发布', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  for (const script of ['test_android_snapshot_desktop_payload.py', 'test_android_snapshot_archive.py', 'test-inject-retirement.py']) {
    execFileSync(python, [fileURLToPath(new URL(script, import.meta.url))], { stdio: 'pipe' })
  }
})

function sdkFixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-reviewed-package-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const name = '@sample/sdk'
  const version = '1.0.0'
  const dir = join(root, 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules', name)
  const contents = {
    'package.json': JSON.stringify({ name, version, main: './index.js',
      imports: { '#type': { types: './src/type.cts', default: './index.js' } }, ...overrides }),
    'LICENSE': 'keep license', 'README.md': 'keep docs',
    'src/index.ts': 'source', 'index.js': 'module.exports = 1',
    'index.d.cts': 'declare', 'index.d.mts': 'declare',
    'src/no-build.ts': 'source only', 'src/type.cts': 'declared import',
    'src/v4/tests/feature.test.ts': 'test', 'src/locale/en.ts': 'locale',
  }
  const hash = createHash('sha256')
  for (const rel of Object.keys(contents).sort()) {
    const path = join(dir, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents[rel])
    hash.update(rel + '\0').update(createHash('sha256').update(contents[rel]).digest())
  }
  const rule = { name, version, sha256: hash.digest('hex'), sources: true, tests: true }
  return { root, dir, rule, contents }
}

test('已核验的包只剥离声明、已编译的源码和选定测试，不动缺失编译件、嵌套包或其他运行时', t => {
  const { root, dir, rule, contents } = sdkFixture(t)
  const nested = join(dir, 'node_modules/other/index.d.mts')
  mkdirSync(dirname(nested), { recursive: true })
  writeFileSync(nested, 'nested')
  assert.deepEqual(pruneReviewedPackages(root, [rule]), { removed: 4, retainedPackages: [] })
  const deleted = new Set(['index.d.mts', 'index.d.cts', 'src/index.ts', 'src/v4/tests/feature.test.ts'])
  for (const [rel, content] of Object.entries(contents)) {
    if (deleted.has(rel)) assert.ok(!existsSync(join(dir, rel)), rel)
    else assert.equal(readFileSync(join(dir, rel), 'utf8'), content, rel)
  }
  assert.equal(readFileSync(nested, 'utf8'), 'nested')
  assert.equal(pruneReviewedPackages(root, [rule]).removed, 0)
})

test('白名单内的同版本包内容漂移、有链接或来源导出时不裁剪', t => {
  const { root, dir, rule, contents } = sdkFixture(t)
  const keep = () => {
    assert.deepEqual(pruneReviewedPackages(root, [rule]), { removed: 0, retainedPackages: [rule.name] })
    assert.ok(existsSync(join(dir, 'src/index.ts')))
  }
  writeFileSync(join(dir, 'index.js'), 'changed')
  keep()
  writeFileSync(join(dir, 'index.js'), contents['index.js'])
  const other = join(root, 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'other.d.mts'), 'protected')
  symlinkSync(other, join(dir, 'untrusted'), process.platform === 'win32' ? 'junction' : 'dir')
  keep()
  assert.equal(readFileSync(join(other, 'other.d.mts'), 'utf8'), 'protected')
  const exported = sdkFixture(t, { exports: { './src/*': './src/*' } })
  assert.throws(() => pruneReviewedPackages(exported.root, [exported.rule]), /exposes source/)
  assert.ok(existsSync(join(exported.dir, 'src/index.ts')))
  for (const name of ['../outside', '@deepseek-ai/dsh-cua', '@bad/..', 'name/sub']) {
    assert.throws(() => pruneReviewedPackages(root, [{ ...rule, name }]), /Invalid reviewed/)
  }
})

test('退役附件裁剪仅操作摘要匹配的出厂 Web profile 路径', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-attachment-seed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const webModules = join(root, 'home', '.dsh', 'profiles', 'web', 'node_modules')
  const headlessModules = join(root, 'home', '.dsh', 'profiles', 'headless', 'node_modules')
  const keep = [...preserved.map((file) => join(webModules, file)), ...retired.map((file) => join(headlessModules, file))]
  const remove = retired.map((file) => join(webModules, file))
  for (const file of [...keep, ...remove]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'fixture')
  }

  const baseArchive = join(root, 'base-dsh.tar.xz')
  const bytes = Buffer.from('audited fixture')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  writeFileSync(baseArchive, 'different fixture')
  assert.equal(pruneRetiredWebSeed(root, baseArchive, { ...stage, sha256 }), null)
  for (const file of [...keep, ...remove]) assert.ok(existsSync(file), file)

  writeFileSync(baseArchive, bytes)
  assert.equal(pruneRetiredWebSeed(root, baseArchive, { ...stage, sha256 }), remove.length)
  for (const file of keep) assert.equal(readFileSync(file, 'utf8'), 'fixture', file)
  for (const file of remove) assert.ok(!existsSync(file), file)
})

test('hoistedDedup 仅移除版本一致的冗余嵌套 zod 并保留 Inspector 按需裁剪', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-hoisted-dedup-'))
  try {
    const slim = JSON.parse(readFileSync(new URL('./snapshot-config/slim.json', import.meta.url), 'utf8'))
    const overlay = JSON.parse(readFileSync(new URL('./snapshot-config/engine-overlay.json', import.meta.url), 'utf8'))
    assert.equal(overlay.vendorTop.zod, '4.6.6')
    for (const host of slim.hoistedDedup[0].hosts) {
      assert.equal(overlay.nested?.[host]?.zod, undefined, `${host} must not re-pin nested zod@4.6.6`)
    }
    assert.ok(
      slim.treeDelete.some((e) => e.path.endsWith('/dsh-experimental-inspector/lib/devtools')),
      'slim.json must strip optional inspector devtools static bundle from default snapshot',
    )

    const engineNm = join(root, 'usr', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules')
    mkdirSync(join(engineNm, 'zod'), { recursive: true })
    writeFileSync(join(engineNm, 'zod', 'package.json'), JSON.stringify({ name: 'zod', version: '4.6.6' }))
    writeFileSync(join(engineNm, 'zod', 'index.js'), 'module.exports = { version: "4.6.6" }')

    for (const host of slim.hoistedDedup[0].hosts) {
      const nestedZod = join(engineNm, ...host.split('/'), 'node_modules', 'zod')
      mkdirSync(nestedZod, { recursive: true })
      writeFileSync(join(nestedZod, 'package.json'), JSON.stringify({ name: 'zod', version: '4.6.6' }))
    }
    // Mismatched version is preserved cleanly.
    const mismatchHost = join(engineNm, '@deepseek-ai', 'dsh-other', 'node_modules', 'zod')
    mkdirSync(mismatchHost, { recursive: true })
    writeFileSync(join(mismatchHost, 'package.json'), JSON.stringify({ name: 'zod', version: '3.25.0' }))

    const removed = pruneHoistedDuplicates(root, slim.hoistedDedup)
    assert.equal(removed, 4)
    for (const host of slim.hoistedDedup[0].hosts) {
      assert.equal(existsSync(join(engineNm, ...host.split('/'), 'node_modules', 'zod')), false)
    }
    assert.equal(existsSync(mismatchHost), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Web 种子只删已审计的 pnpm 实体、链接和相应索引；重复裁剪不变', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-web-seed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const modules = join(root, 'home/.dsh/profiles/web/node_modules')
  const { name, id, store } = stage.pnpm
  const target = '.pnpm/' + store + '/node_modules/' + name
  const link = join(modules, name)
  const payload = join(modules, target, 'lib/index.js')
  const keep = [
    join(modules, name + '-extra/lib/index.js'),
    join(modules, '.pnpm', store + '-other/node_modules', name, 'lib/index.js'),
    join(modules, '.pnpm/dsh-find-plugin@0.3.6/node_modules/dsh-find-plugin/package.json'),
    join(root, 'home/.dsh/profiles/headless/node_modules', name, 'index.js'),
    join(root, 'user/home/.dsh/profiles/web/node_modules', name, 'index.js'),
  ]
  for (const path of [payload, ...keep]) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'fixture')
  }
  symlinkSync(target, link, 'dir')
  const other = name + '-extra'
  const mapPath = join(modules, '.package-map.json')
  const lockPath = join(modules, '.pnpm/lock.yaml')
  const pkg = { url: './.pnpm/other', dependencies: { [other]: other + '@1' } }
  const deps = { [other]: other + '@1' }
  writeFileSync(mapPath, JSON.stringify({ packages: {
    '.': { dependencies: { ...deps, [name]: id } },
    [id]: { url: './' + target },
    [other + '@1']: pkg,
  } }))
  const lock = 'importers:\n  .:\n    dependencies:\n      ' + other + ': {}\n' +
    '      ' + name + ':\n        specifier: github:fixture\n        version: 1\n' +
    'packages:\n  ' + id + ':\n    resolution: {}\n    version: 1\n\n' +
    '  other: {}\nsnapshots:\n  ' + id + ': {}\n\n  other: {}\n'
  const expected = 'importers:\n  .:\n    dependencies:\n      ' + other + ': {}\npackages:\n  other: {}\nsnapshots:\n  other: {}\n'
  const hash = data => createHash('sha256').update(data).digest('hex')
  const seed = { ...stage, sha256: hash('base'), pnpm: { ...stage.pnpm, lockBefore: hash(lock), lockAfter: hash(expected) } }
  const archive = join(root, 'base-dsh.tar.xz')
  writeFileSync(archive, 'base')
  writeFileSync(lockPath, lock + '# unreviewed')
  assert.equal(pruneRetiredWebSeed(root, archive, stage), null)
  assert.throws(() => pruneRetiredWebSeed(root, archive, seed), /Unexpected pnpm seed lock/)
  assert.equal(readFileSync(link + '/lib/index.js', 'utf8'), 'fixture')
  writeFileSync(lockPath, lock)
  for (const count of [2, 0]) {
    assert.equal(pruneRetiredWebSeed(root, archive, seed), count)
    assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined)
    assert.equal(existsSync(join(modules, '.pnpm', store)), false)
    assert.equal(readFileSync(lockPath, 'utf8'), expected)
    assert.deepEqual(JSON.parse(readFileSync(mapPath)), { packages: {
      '.': { dependencies: deps }, [other + '@1']: pkg,
    } })
    for (const path of keep) assert.equal(readFileSync(path, 'utf8'), 'fixture')
  }
  symlinkSync(name + '-extra', link, 'dir')
  assert.throws(() => pruneRetiredWebSeed(root, archive, seed), /Unexpected retired pnpm seed layout/)
  assert.equal(readFileSync(link + '/lib/index.js', 'utf8'), 'fixture')
})
