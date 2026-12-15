import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { deleteStoredSession, findGraveyardDirs, sweepGraveyards } from '../src/session-delete.js'

const ID = 'session-12345678-1234-4abc-8def-1234567890ab'
const LOG = 'session.v4.jsonl.zstd'

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-graveyard-identity-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'sessions')
  const workspace = join(root, '--project--')
  async function store(name, id, file = LOG) {
    const dir = join(workspace, name)
    await mkdir(dir, { recursive: true })
    const line = JSON.stringify({ version: 4, id, createdAt: 1000, cwd: '/project', isSeeded: false }) + '\n'
    const data = file.endsWith('.zstd') ? zstdCompressSync(Buffer.from(line)) : Buffer.from(line)
    const path = join(dir, file)
    await writeFile(path, data)
    return { dir, async check() { assert.deepEqual(await readFile(path), data) } }
  }
  return { home, root, store }
}

test('startup only sweeps complete deletion names belonging to the original session', async t => {
  const { home, store } = await fixture(t)
  const kept = []
  for (const name of ['notes.deleting-x', ID + '.real.deleting-abc', ID + '.deleting-abc.backup',
    ID + '.deleting-', ID + '.deleting-abc', ID + '.deleting-1.deleting-2']) {
    kept.push(await store(name, name))
  }
  const staged = await store(ID + '.deleting-a.deleting-b', ID)
  assert.deepEqual(await sweepGraveyards(home), [staged.dir])
  for (const session of kept) await session.check()
})

test('deleting the original session leaves unrelated dotted ids and removes a genuine retry', async t => {
  const { home, root, store } = await fixture(t)
  const original = await store(ID, ID)
  const dotted = await store(ID + '.deleting-abc', ID + '.deleting-abc', 'session.jsonl')
  const extra = await store(ID + '.other.deleting-a', ID)
  const retry = await store(ID + '.deleting-a.deleting-b', ID, 'session.v4.jsonl')
  assert.deepEqual(await findGraveyardDirs(root, ID), [retry.dir])
  await deleteStoredSession({ home, sessionId: ID })
  for (const { dir } of [original, retry]) await assert.rejects(stat(dir), { code: 'ENOENT' })
  assert.deepEqual(await findGraveyardDirs(root, ID), [])
  await dotted.check()
  await extra.check()
})

test('no generation with conflicting ownership is discarded during a sweep or a retry', async t => {
  const { home, root, store } = await fixture(t)
  const name = ID + '.deleting-abc'
  const previous = await store(name, name, 'session.v3.jsonl')
  const latest = await store(name, ID)
  assert.deepEqual(await sweepGraveyards(home), [])
  assert.deepEqual(await findGraveyardDirs(root, ID), [])
  await previous.check()
  await latest.check()
})

test('unreadable or incomplete identity evidence cannot authorize cleanup', async t => {
  const { home, store } = await fixture(t)
  const corrupt = await store(ID + '.deleting-abc', ID)
  const path = join(corrupt.dir, LOG)
  await writeFile(path, 'truncated')
  const missing = await store(ID + '.deleting-def', undefined, 'session.v4.jsonl')
  assert.deepEqual(await sweepGraveyards(home), [])
  await assert.rejects(deleteStoredSession({ home, sessionId: ID }), { code: 'delete-failed' })
  assert.equal(await readFile(path, 'utf8'), 'truncated')
  await missing.check()
})
