import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pruneHoistedDuplicates, pruneRetiredWebSeed } from './lib/profile-seed.mjs'

const stage = JSON.parse(readFileSync(new URL('./snapshot-config/slim.json', import.meta.url))).retiredWebSeed
const retired = ['dsh-attachment-formats/lib/index.js', 'pdfjs-dist/package.json', 'LICENSE', 'lib/client.js']
const preserved = ['@napi-rs/canvas/package.json', 'third-party-plugin/package.json', '.pnpm/lock.yaml']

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
