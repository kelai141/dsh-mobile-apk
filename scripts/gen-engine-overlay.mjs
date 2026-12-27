#!/usr/bin/env node
// Regenerate the APK's first-party package inventory from its pinned Harness checkout.
// See docs/adapt/engine-overlay-generator.md for the separately reviewed sections.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = resolve(root, 'scripts/snapshot-config/engine-overlay.json')
const cache = resolve(root, '.deploy-tmp/engine-overlay-versions.json')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
function save(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = file + '.' + process.pid + '.tmp'
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
  renameSync(temp, file)
}

const excluded = new Set(['agent-loop-testkit', 'client-test-runtime', 'llm-mock-server',
  'llm-replay', 'loader-smoke', 'session-snapshot'].map(id => '@deepseek-ai/dsh-' + id))
const helper = '@deepseek-ai/dsh-ssh-helper-runtime'

function inventory(contract, version) {
  const cwd = resolve(root, contract.upstreamRepo)
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trimEnd()
  const target = contract.upstream
  if (git('rev-parse', 'HEAD') !== target.commit || git('describe', '--tags') !== target.describe ||
      git('rev-parse', '--show-prefix') !== '' || target.rootVersion !== version) {
    throw Error('上游提交、标签或版本与 contract.json 不符')
  }
  // Read committed blobs, not an old extraction or an ignored workspace package.
  // Product apps supply runtime dependencies too, but are not entries in the
  // packages/ publication map shared with source-build.
  const products = new Map([['apps/cli/package.json', '@deepseek-ai/dsh'], ['apps/web/package.json', '@deepseek-ai/dsh-web-frontend']])
  const paths = git('ls-tree', '-r', '--name-only', 'HEAD', '--', 'package.json', 'packages', ...products.keys())
    .split('\n').filter(p => p === 'package.json' || products.has(p) || (/^packages\/.+\/package\.json$/.test(p) &&
      !/\/(tests|node_modules)\//.test(p)))
  const blobs = execFileSync('git', ['cat-file', '--batch'], {
    cwd, input: paths.map(p => 'HEAD:' + p + '\n').join(''), maxBuffer: 16 * 1024 * 1024,
  })
  let offset = 0
  const names = new Set(), refs = new Set()
  for (const path of paths) {
    const end = blobs.indexOf(10, offset)
    const header = blobs.toString('utf8', offset, end).match(/^[a-f0-9]+ blob (\d+)$/)
    if (!header) throw Error('缺少清单：' + path)
    offset = end + 1 + Number(header[1])
    const pkg = JSON.parse(blobs.toString('utf8', end + 1, offset))
    offset += 1 // git cat-file separates records with a newline
    if (path === 'package.json') {
      if (pkg.version !== version) throw Error('上游根包版本不符')
      continue
    }
    if (products.has(path)) {
      if (pkg.name !== products.get(path) || pkg.version !== version || pkg.private) throw Error('上游产品包身份不符：' + path)
      products.delete(path)
    } else {
      if (!pkg.name?.startsWith('@deepseek-ai/')) continue
      if (pkg.version !== version || names.has(pkg.name)) throw Error('上游包版本不符或包名重复：' + pkg.name)
      if (pkg.name === helper && !pkg.private) throw Error('SSH helper 不再私有，需复核')
      names.add(pkg.name)
    }
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) refs.add(name)
  }
  if (products.size) throw Error('缺少上游产品包：' + [...products.keys()].join(', '))
  if (refs.has(helper)) throw Error('SSH helper 已被运行时引用，需复核')
  const candidates = [...names].filter(name => name !== helper && !excluded.has(name)).sort()
  if (!candidates.length) throw Error('没有可登记的上游包')
  return { candidates, refs }
}

async function published(name, version, mirrors) {
  // Only npm can establish absence. Even then, check every remaining mirror
  // for an exact positive before moving a package to keepUnpublished.
  let absentAtNpm = false
  for (const mirror of mirrors) {
    try {
      const url = mirror.replace(/\/$/, '') + '/' + encodeURIComponent(name)
      const authoritative = new URL(url).origin === 'https://registry.npmjs.org'
      const response = await fetch(url, {
        redirect: 'error',
        headers: { accept: 'application/vnd.npm.install-v1+json' }, signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) {
        await response.body?.cancel()
        if (response.status === 404 && authoritative) absentAtNpm = true
        continue
      }
      const meta = await response.json()
      if (meta.name !== name || !meta.versions || typeof meta.versions !== 'object' || Array.isArray(meta.versions)) continue
      if (!Object.hasOwn(meta.versions, version)) {
        if (authoritative) absentAtNpm = true
        continue
      }
      const record = meta.versions[version]
      if (record.version === version && (!record.name || record.name === name) &&
          new URL(record.dist.tarball).protocol === 'https:') return true
    } catch { /* Try the next registry. An unavailable registry does not mean unpublished. */ }
  }
  if (absentAtNpm) return false
  throw Error('无法核实 npm 发布信息：' + name + '@' + version)
}

async function publicationMap(names, version, offline) {
  const results = {}
  if (offline) {
    const saved = json(cache)
    for (const name of names) {
      const key = name + '@' + version
      if (typeof saved[key] !== 'boolean') throw Error('缺少离线发布记录：' + key)
      results[key] = saved[key]
    }
    return results
  }
  const mirrors = json(resolve(root, 'scripts/snapshot-config/preinstall.json')).npmMirrors
  const queue = names.values()
  const errors = []
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (const name of queue) {
      const key = name + '@' + version
      try { results[key] = await published(name, version, mirrors) }
      catch (error) { errors.push(error.message) }
    }
  }))
  if (errors.length) throw Error(errors.join('\n'))
  // Network completion order must not affect the reviewed publication-map digest.
  save(cache, Object.fromEntries(names.map(name => {
    const key = name + '@' + version
    return [key, results[key]]
  })))
  return results
}

async function main() {
  const { values: { engine, write, offline } } = parseArgs({ options: {
    engine: { type: 'string' }, write: { type: 'boolean' }, offline: { type: 'boolean' },
  } })
  const contract = json(resolve(root, 'scripts/contract.json'))
  if (!engine || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/.test(engine) || engine !== contract.baseline) {
    throw Error('--engine 必须是 contract.baseline 对应的精确版本')
  }
  const original = json(manifest)
  const { candidates, refs } = inventory(contract, engine)
  const versions = await publicationMap(candidates, engine, offline)
  const packages = { ...original.packages }
  const keep = new Set(original.keepUnpublished)
  const firstParty = new Set([...candidates, '@deepseek-ai/dsh-web-frontend'])
  for (const entry of keep) {
    const name = entry.split(' ')[0]
    if (!/^@deepseek-ai\/dsh(?:-|$)/.test(name)) continue
    if (!firstParty.has(name)) {
      if (refs.has(name)) throw Error('上游仍引用旧基座包，需复核：' + name)
      throw Error('旧 DSH 包已不在上游，核对引用后移入 slim.engineStalePackages：' + name)
    }
    // A previous release cannot be used to satisfy a missing candidate.
    keep.delete(entry)
  }
  for (const name of Object.keys(packages)) {
    if (!name.startsWith('@deepseek-ai/dsh-') || firstParty.has(name)) continue
    if (refs.has(name)) throw Error('上游仍引用已移出的包，需复核：' + name)
    delete packages[name]
  }
  const missing = candidates.filter(name => !versions[name + '@' + engine])
  if (missing.length) throw Error('目标版本未发布，禁止沿用基座 DSH 包：' + missing.map(name => name + '@' + engine).join(', '))
  for (const name of candidates) packages[name] = engine
  packages['@deepseek-ai/dsh-web-frontend'] = engine
  for (const name of ['cordis', 'schemastery']) {
    if (!contract[name]) throw Error('缺少合同钉版：' + name)
    packages['@deepseek-ai/' + name] = contract[name]
  }
  const next = {
    ...original, engineVersion: engine, rootPackage: { name: '@deepseek-ai/dsh', version: engine },
    packages: Object.fromEntries(Object.keys(packages).sort().map(k => [k, packages[k]])),
    keepUnpublished: [...keep].sort(), generatedBy: 'scripts/gen-engine-overlay.mjs --engine ' + engine,
  }
  for (const name of new Set([...Object.keys(original.packages), ...Object.keys(packages)])) {
    if (original.packages[name] !== packages[name]) console.log(name, original.packages[name] ?? '-', '->', packages[name] ?? '-')
  }
  console.log('上游候选：' + candidates.length + '，登记：' + Object.keys(packages).length + '，保留：' + keep.size)
  for (const entry of keep) if (!original.keepUnpublished.includes(entry)) console.log('保留项 +', entry)
  for (const entry of original.keepUnpublished) if (!keep.has(entry)) console.log('保留项 -', entry)
  if (JSON.stringify(original) === JSON.stringify(next)) console.log('登记表无变化')
  else if (write) { save(manifest, next); console.log('已更新 engine-overlay.json') }
  else console.log('预览，未写入登记表。复核后加 --write。')
}

main().catch(error => { console.error('GEN-ENGINE-OVERLAY FAILED: ' + error.message); process.exitCode = 1 })
