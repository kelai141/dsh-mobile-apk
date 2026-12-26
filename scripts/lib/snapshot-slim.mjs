// Operate only on the staged engine. A different build or an unexpected
// link keeps its original files, even with the same package/version.
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

function inspectPackage(stageRoot, name) {
  let dir = stageRoot
  for (const segment of ['usr', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', ...name.split('/')]) {
    dir = join(dir, segment)
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null
  }
  const files = new Map()
  function walk(prefix) {
    for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue // separately resolved packages
      const rel = prefix + entry.name
      if (entry.isDirectory()) {
        if (!walk(rel + '/')) return false
      } else if (entry.isFile()) {
        files.set(rel, join(dir, rel))
      } else return false
    }
    return true
  }
  if (!walk('') || !files.has('package.json')) return null
  const hash = createHash('sha256')
  for (const rel of [...files.keys()].sort()) {
    const body = readFileSync(files.get(rel))
    hash.update(rel).update('\0').update(createHash('sha256').update(body).digest())
  }
  return { files, sha256: hash.digest('hex') }
}

function developmentOnly(rel, files, rule) {
  if (/\.d\.[cm]ts$/.test(rel)) return true // ESM/CJS counterparts to the existing .d.ts policy
  if (rule.tests && /^src\/.+\/tests\/.+\.test\.ts$/.test(rel)) return true
  if (!rule.sources || !/^src\/.+\.m?ts$/.test(rel)) return false
  const stem = rel.slice(4, rel.lastIndexOf('.'))
  return ['.js', '.mjs', '.cjs'].some(ext => files.has(stem + ext))
}

function exposesSource(value) {
  if (typeof value === 'string') return /(^|\/)src\//.test(value)
  // OpenAI's X.509 import has a types-only .cts target, which stays in src.
  return value && typeof value === 'object' &&
    Object.entries(value).some(([key, child]) => key !== 'types' && exposesSource(child))
}

export function pruneReviewedPackages(stageRoot, rules = []) {
  const result = { removed: 0, retainedPackages: [] }
  for (const rule of rules) {
    const { name, version, sha256 } = rule
    if (typeof name !== 'string' || !/^(?:@[a-z0-9_-]+\/)?[a-z0-9_-][a-z0-9_.-]*$/.test(name) ||
        name.startsWith('@deepseek-ai/') || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error('Invalid reviewed engine package: ' + name)
    }
    const pkg = inspectPackage(stageRoot, name)
    if (pkg?.sha256 !== sha256) {
      result.retainedPackages.push(name)
      continue
    }
    const manifest = JSON.parse(readFileSync(pkg.files.get('package.json'), 'utf8'))
    if (manifest.name !== name || manifest.version !== version) {
      throw new Error('Reviewed engine package identity mismatch: ' + name)
    }
    if (rule.sources && ['main', 'module', 'bin', 'browser', 'imports', 'exports']
      .some(key => exposesSource(manifest[key]))) {
      throw new Error('Reviewed SDK exposes source paths: ' + name)
    }
    for (const [rel, path] of pkg.files) {
      if (!developmentOnly(rel, pkg.files, rule)) continue
      unlinkSync(path)
      result.removed++
    }
  }
  return result
}
