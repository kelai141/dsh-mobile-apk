import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

function matches(bytes, entry) {
  return bytes.length === entry.size && createHash('sha256').update(bytes).digest('hex') === entry.sha256
}

function validateEntry(name, entry) {
  const validName = typeof name === 'string' && /^[a-z0-9][a-z0-9+.-]*$/.test(name)
  const validSize = Number.isSafeInteger(entry?.size) && entry.size > 0
  const validPath = /^[\w+.:~/-]+\.deb$/.test(entry?.filename) &&
    entry.filename.split('/').every(part => part && part !== '.' && part !== '..')
  if (!validName || !validSize || !validPath || !entry.version || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
    throw new Error(`Invalid Termux index entry for ${name}`)
  }
}

function publish(directory, file, bytes) {
  const temp = mkdtempSync(join(directory, '.download-'))
  try {
    const staged = join(temp, 'package.deb')
    writeFileSync(staged, bytes, { flag: 'wx' })
    renameSync(staged, file)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

class MissingDeb extends Error {}

// Check the selected cache entries and reserve BFS order before downloading.
export async function prepareTermuxPackages(directory, names, index, download) {
  mkdirSync(directory, { recursive: true })
  const paths = new Map()
  const pending = []
  for (const name of names) {
    const entry = index.get(name)
    validateEntry(name, entry)
    const file = join(directory, name + '.deb')
    const cached = lstatSync(file, { throwIfNoEntry: false })
    if (cached && !cached.isFile()) throw new Error(`Expected a regular Termux cache file for ${name}`)
    if (cached?.size !== entry.size || !matches(readFileSync(file), entry)) {
      pending.push({ name, file, entry })
    }
    paths.set(name, file)
  }
  let next = 0
  const errors = []
  async function worker() {
    while (!errors.length && next < pending.length) {
      const { name, file, entry } = pending[next++]
      let bytes
      try {
        bytes = await download(entry.filename)
      } catch (cause) {
        throw new Error(`Failed to download Termux package ${name}`, { cause })
      }
      if (!matches(bytes, entry)) throw new Error(`Termux size or SHA-256 mismatch for ${name}`)
      if (!errors.length) publish(directory, file, bytes)
    }
  }
  // Drain every in-flight worker before another pass can reuse these cache paths.
  // A concurrent digest, I/O or network failure must outrank a missing .deb.
  const workers = Array.from({ length: Math.min(4, pending.length) }, () => worker().catch(e => errors.push(e)))
  await Promise.all(workers)
  if (errors.length) throw errors.find(e => !(e.cause instanceof MissingDeb)) ?? errors[0]
  return paths
}

async function fetchFrom(mirrors, path, request, log, { index = false, refresh = false } = {}) {
  let missing = false
  const failures = []
  for (const mirror of mirrors) {
    let response
    try {
      response = await request(`${mirror}/${path}`, {
        signal: AbortSignal.timeout(index ? 20000 : 60000), redirect: 'error',
        ...(refresh && { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } }),
      })
    } catch (error) {
      failures.push(`${mirror}: ${error.message}`)
      log(failures.at(-1))
      continue
    }
    if (response.ok) {
      // A successful HTTP response commits us to this body. Corruption is fatal.
      return { mirror, bytes: Buffer.from(await response.arrayBuffer()) }
    }
    await response.body?.cancel()
    if (response.status === 404 || response.status === 410) missing = true
    failures.push(`${mirror}: HTTP ${response.status}`)
    log(failures.at(-1))
  }
  const Failure = !index && missing ? MissingDeb : Error
  throw new Failure(`Termux mirrors exhausted for ${path}: ${failures.join(', ')}`)
}

function resolveIndex(text, arch, targets) {
  const packages = new Map()
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue
    const fields = new Map()
    let key
    for (const line of block.split(/\r?\n/)) {
      if (!line) continue
      if (/^[ \t]/.test(line) && key) {
        if (key === 'Depends') fields.set(key, fields.get(key) + ' ' + line.trim())
        continue
      }
      const match = /^([\w-]+): *(.*)$/.exec(line)
      if (!match || fields.has(match[1])) throw new Error('Malformed Termux index stanza')
      key = match[1]
      fields.set(key, match[2].trim())
    }
    const name = fields.get('Package')
    const entry = {
      block, version: fields.get('Version'), filename: fields.get('Filename'),
      sha256: fields.get('SHA256')?.toLowerCase(), size: Number(fields.get('Size')),
      arch: fields.get('Architecture'), maintainer: fields.get('Maintainer'), description: fields.get('Description'),
      depends: (fields.get('Depends') ?? '').split(',').map(s => s.trim().split(' ')[0]).filter(s => s && !s.includes('|')),
    }
    validateEntry(name, entry)
    if (!/^\d+$/.test(fields.get('Size')) || ![arch, 'all'].includes(entry.arch)) {
      throw new Error(`Invalid Termux index size or architecture for ${name}`)
    }
    // Multiple versions can coexist. Match prepare-termux-signed-repo.py: last stanza wins.
    packages.set(name, entry)
  }
  const needed = new Map()
  const queue = [...targets]
  for (const name of queue) {
    if (needed.has(name)) continue
    const pkg = packages.get(name)
    if (!pkg) throw new Error(`Termux index missing required package ${name}`)
    needed.set(name, pkg)
    queue.push(...pkg.depends)
  }
  if (!needed.size) throw new Error('Empty Termux package selection')
  return needed
}

export async function prepareTermuxRepository({ directory, arch, mirrors, targets, request = fetch, log = () => {} }) {
  const path = `dists/stable/main/binary-${arch}/Packages.gz`
  let candidates = [...new Set(mirrors)]
  for (const refresh of [false, true]) {
    const url = refresh ? `${path}?refresh=${Date.now()}` : path
    const { mirror, bytes } = await fetchFrom(candidates, url, request, log, { index: true, refresh })
    const indexText = new TextDecoder('utf-8', { fatal: true }).decode(gunzipSync(bytes))
    const needed = resolveIndex(indexText, arch, targets)
    const others = candidates.filter(m => m !== mirror)
    const preferred = [mirror, ...others]
    log(`Termux ${arch}: ${needed.size} packages from ${mirror}`)
    let verifiedDebs
    try {
      verifiedDebs = await prepareTermuxPackages(directory, needed.keys(), needed,
        async filename => (await fetchFrom(preferred, filename, request, log)).bytes)
    } catch (error) {
      if (refresh || !(error.cause instanceof MissingDeb)) throw error
      log(`${error.cause.message}. Refreshing the complete Termux index once.`)
      candidates = [...others, mirror]
      continue
    }
    // Derive both dpkg files exclusively from the verified pass, in stable name order.
    const installed = [...verifiedDebs.keys()].sort()
    const status = installed.map(name => {
      const p = needed.get(name)
      return `Package: ${name}\nVersion: ${p.version}\nArchitecture: ${p.arch}\nMaintainer: ${p.maintainer || 'Termux'}\nDescription: ${p.description || ''}\nStatus: install ok installed\n`
    }).join('\n')
    const available = installed.map(name => needed.get(name).block).join('\n\n') + '\n'
    return { indexText, verifiedDebs, status, available }
  }
}
