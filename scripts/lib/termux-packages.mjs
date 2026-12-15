import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function matches(bytes, entry) {
  return bytes.length === entry.size && createHash('sha256').update(bytes).digest('hex') === entry.sha256
}

function validateEntry(name, entry) {
  const validName = /^[a-z0-9][a-z0-9+.-]*$/.test(name)
  const validSize = Number.isSafeInteger(entry?.size) && entry.size > 0
  if (!validName || !validSize || !entry.filename || !entry.version || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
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

// Resolve the full set before extraction. A stale path can survive a failed
// download, so only paths returned by this pass are eligible for installation.
export async function prepareTermuxPackages(directory, names, index, download) {
  mkdirSync(directory, { recursive: true })
  const verified = new Map()
  for (const name of names) {
    const entry = index.get(name)
    validateEntry(name, entry)
    const file = join(directory, name + '.deb')
    const cached = lstatSync(file, { throwIfNoEntry: false })
    if (cached && !cached.isFile()) throw new Error(`Expected a regular Termux cache file for ${name}`)
    if (cached?.size !== entry.size || !matches(readFileSync(file), entry)) {
      let bytes
      try {
        bytes = await download(entry.filename)
      } catch (cause) {
        throw new Error(`Failed to download Termux package ${name}`, { cause })
      }
      if (!matches(bytes, entry)) throw new Error(`Termux size or SHA-256 mismatch for ${name}`)
      publish(directory, file, bytes)
    }
    verified.set(name, file)
  }
  return verified
}
