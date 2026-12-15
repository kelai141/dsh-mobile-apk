import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareTermuxPackages } from './lib/termux-packages.mjs'

const current = Buffer.from('current')
const stale = Buffer.from('earlier')
const entry = {
  version: '1.0',
  filename: 'pool/example_1.0_all.deb',
  size: current.length,
  sha256: createHash('sha256').update(current).digest('hex'),
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'termux-deb-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'example.deb')
  const index = new Map([['example', entry]])
  const prepare = download => prepareTermuxPackages(dir, index.keys(), index, download)
  return { dir, file, index, prepare }
}

test('verified bytes survive a cold fetch and a subsequent offline hit', async t => {
  const { dir, file, prepare } = fixture(t)
  const paths = await prepare(async path => {
    assert.equal(path, entry.filename)
    return current
  })
  assert.equal(paths.get('example'), file)
  assert.deepEqual(readFileSync(file), current)
  assert.deepEqual(await prepare(assert.fail), paths)
  assert.deepEqual(readdirSync(dir), ['example.deb'])
})

test('both same-length changes and truncated files require a verified replacement', async t => {
  const { file, prepare } = fixture(t)
  for (const previous of [stale, current.subarray(0, 2)]) {
    writeFileSync(file, previous)
    let requests = 0
    const paths = await prepare(async () => {
      requests++
      assert.deepEqual(readFileSync(file), previous)
      return current
    })
    assert.equal(requests, 1)
    assert.deepEqual(readFileSync(paths.get('example')), current)
  }
})

test('a failed refresh cannot admit an old file or publish the rejected bytes', async t => {
  const { dir, file, prepare } = fixture(t)
  const previous = Buffer.from('old')
  writeFileSync(file, previous)
  const offline = new Error('offline')
  await assert.rejects(prepare(async () => { throw offline }), {
    message: /Failed to download Termux package example/,
    cause: offline,
  })
  for (const response of [stale, Buffer.alloc(0)]) {
    await assert.rejects(prepare(async () => response), /SHA-256 mismatch for example/)
  }
  assert.deepEqual(readFileSync(file), previous)
  assert.deepEqual(readdirSync(dir), ['example.deb'])
})

test('incorrect length is rejected even when the digest matches', async t => {
  const { index, prepare } = fixture(t)
  index.set('example', { ...entry, size: entry.size + 1 })
  await assert.rejects(prepare(async () => current), /size or SHA-256 mismatch/)
})

test('the set is unavailable if any required index entry is incomplete', async t => {
  const { index, prepare } = fixture(t)
  for (const gap of [{ sha256: '' }, { sha256: 'x'.repeat(64) }, { size: 0 }, { size: NaN }, { filename: '' }, { version: '' }]) {
    index.set('second', { ...entry, ...gap })
    await assert.rejects(prepare(async () => current), /Invalid Termux index entry for second/)
  }
})

test('a cache directory in place of a package is never used or replaced', async t => {
  const { file, prepare } = fixture(t)
  mkdirSync(file)
  await assert.rejects(prepare(assert.fail), /regular Termux cache file/)
  assert.deepEqual(readdirSync(file), [])
})

test('an invalid package name cannot escape the cache directory', async t => {
  const { dir, index, prepare } = fixture(t)
  index.clear()
  index.set('../other', entry)
  await assert.rejects(prepare(assert.fail), /Invalid Termux index entry/)
  assert.deepEqual(readdirSync(dir), [])
})
