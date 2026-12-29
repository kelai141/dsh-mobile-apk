import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { collectGlobalAttachmentReferences, sweepOrphanAttachments } from '../lib/index.js'

const SHA_LIVE = '1'.repeat(64)
const SHA_QUARANTINE = '2'.repeat(64)
const SHA_DRAFT = '3'.repeat(64)
const SHA_EXPORT = '4'.repeat(64)
const SHA_INCOMING = '5'.repeat(64)
const SHA_ORPHAN_OLD = '6'.repeat(64)
const SHA_ORPHAN_RECENT = '7'.repeat(64)

async function createAttachmentFixture(now) {
  const home = await mkdtemp(path.join(tmpdir(), 'dsh-attach-gc-'))
  const oldTime = new Date(now - 48 * 60 * 60 * 1000)
  const freshTime = new Date(now - 10 * 60 * 1000)

  const putObject = async (bucket, sha, bytes, mtime, isAliasDir = false) => {
    const dir = path.join(home, 'attachments', 'v1', bucket, sha.slice(0, 2))
    await mkdir(dir, { recursive: true })
    if (isAliasDir) {
      const aliasDir = path.join(dir, sha)
      await mkdir(aliasDir, { recursive: true })
      const metaFile = path.join(aliasDir, 'report.pdf.dsh-alias.json')
      await writeFile(metaFile, JSON.stringify({ sha256: sha }))
      await utimes(metaFile, mtime, mtime)
      await utimes(aliasDir, mtime, mtime)
      return aliasDir
    }
    const target = path.join(dir, sha)
    await writeFile(target, bytes)
    await utimes(target, mtime, mtime)
    return target
  }

  // Referenced objects across all durability classes
  const pLive = await putObject('objects', SHA_LIVE, 'live-img', oldTime)
  const pQuarantine = await putObject('file-objects', SHA_QUARANTINE, 'quarantined-file', oldTime)
  const pDraft = await putObject('objects', SHA_DRAFT, 'draft-img', oldTime)
  const pExport = await putObject('file-objects', SHA_EXPORT, 'exported-file', oldTime)
  const pIncoming = await putObject('file-objects', SHA_INCOMING, 'incoming-file', oldTime)
  // Unreferenced expired orphan & recent orphan inside cooling window
  const pOrphanObj = await putObject('file-objects', SHA_ORPHAN_OLD, 'orphan-bytes', oldTime)
  const pOrphanAlias = await putObject('files', SHA_ORPHAN_OLD, '', oldTime, true)
  const pRecentObj = await putObject('objects', SHA_ORPHAN_RECENT, 'recent-orphan', freshTime)

  // Write reference sources
  const liveSessionDir = path.join(home, 'sessions', '--ws--', 'session-11111111-1111-4111-8111-111111111111')
  await mkdir(liveSessionDir, { recursive: true })
  await writeFile(
    path.join(liveSessionDir, 'session.v4.jsonl.zstd'),
    zstdCompressSync(Buffer.from(JSON.stringify({ type: 'attachment', id: `sha256:${SHA_LIVE}` }) + '\n')),
  )

  const corruptDir = path.join(home, 'sessions', '.corrupt', 'session-22222222-2222-4222-8222-222222222222')
  await mkdir(corruptDir, { recursive: true })
  await writeFile(path.join(corruptDir, 'session.jsonl'), `{"ref":"sha256:${SHA_QUARANTINE}"}\n`)

  await mkdir(path.join(home, 'drafts'), { recursive: true })
  await writeFile(path.join(home, 'drafts', 'composer.json'), `{"id":"sha256:${SHA_DRAFT}"}`)

  await mkdir(path.join(home, 'exports'), { recursive: true })
  await writeFile(path.join(home, 'exports', 'bundle.json'), `{"id":"sha256:${SHA_EXPORT}"}`)

  const incomingDir = path.join(home, 'workspaces', 'incoming')
  await mkdir(incomingDir, { recursive: true })
  await writeFile(path.join(incomingDir, '.pending-notify.ndjson'), `external\t/tmp/x.pdf\tsha256:${SHA_INCOMING}\n`)

  return { home, pLive, pQuarantine, pDraft, pExport, pIncoming, pOrphanObj, pOrphanAlias, pRecentObj }
}

test('collectGlobalAttachmentReferences captures live, quarantined, draft, export, and incoming digests', async (t) => {
  const now = 1_750_000_000_000
  const f = await createAttachmentFixture(now)
  t.after(() => rm(f.home, { recursive: true, force: true }))

  const census = await collectGlobalAttachmentReferences(f.home)
  assert.equal(census.complete, true)
  for (const sha of [SHA_LIVE, SHA_QUARANTINE, SHA_DRAFT, SHA_EXPORT, SHA_INCOMING]) {
    assert.equal(census.refs.has(sha), true, `expected ${sha} to be referenced`)
  }
  assert.equal(census.refs.has(SHA_ORPHAN_OLD), false)
})

test('sweepOrphanAttachments is dry-run by default and only deletes expired unreferenced objects when apply=true', async (t) => {
  const now = 1_750_000_000_000
  const f = await createAttachmentFixture(now)
  t.after(() => rm(f.home, { recursive: true, force: true }))

  const dry = await sweepOrphanAttachments({ home: f.home, now })
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.deleted.length, 0)
  assert.equal(dry.candidates.length, 2)
  assert.equal(existsSync(f.pOrphanObj), true)
  assert.equal(existsSync(f.pOrphanAlias), true)

  const applied = await sweepOrphanAttachments({ home: f.home, now, apply: true })
  assert.equal(applied.ok, true)
  assert.equal(applied.dryRun, false)
  assert.equal(applied.deleted.length, 2)
  assert.equal(existsSync(f.pOrphanObj), false)
  assert.equal(existsSync(f.pOrphanAlias), false)

  // Every referenced asset & recent unreferenced asset inside cooling window stays untouched.
  for (const keep of [f.pLive, f.pQuarantine, f.pDraft, f.pExport, f.pIncoming, f.pRecentObj]) {
    assert.equal(existsSync(keep), true, `must keep ${keep}`)
  }
})

test('sweepOrphanAttachments fails closed and deletes nothing when any reference source is corrupt or unreadable', async (t) => {
  const now = 1_750_000_000_000
  const f = await createAttachmentFixture(now)
  t.after(() => rm(f.home, { recursive: true, force: true }))

  // Corrupt a zstd session file so reference census is incomplete.
  const brokenSession = path.join(f.home, 'sessions', '--ws--', 'session-bad.v4.jsonl.zstd')
  await writeFile(brokenSession, Buffer.from('not-valid-zstd-payload'))

  const res = await sweepOrphanAttachments({ home: f.home, now, apply: true })
  assert.equal(res.ok, false)
  assert.equal(res.aborted, 'incomplete-reference-scan')
  assert.equal(res.deleted.length, 0)
  assert.ok(res.incompleteReasons.length >= 1)
  assert.equal(existsSync(f.pOrphanObj), true, 'incomplete census must never delete any file')
})

test('sweepOrphanAttachments skips candidates touched between pass 1 and pass 2 (concurrent re-upload TOCTOU)', async (t) => {
  const now = 1_750_000_000_000
  const f = await createAttachmentFixture(now)
  t.after(() => rm(f.home, { recursive: true, force: true }))

  // Add a second untouched expired orphan so we verify normal deletion still works
  // while the concurrently re-uploaded/touched candidate is preserved.
  const shaUntouched = '8'.repeat(64)
  const untouchedDir = path.join(f.home, 'attachments', 'v1', 'objects', shaUntouched.slice(0, 2))
  await mkdir(untouchedDir, { recursive: true })
  const pUntouched = path.join(untouchedDir, shaUntouched)
  await writeFile(pUntouched, 'still-orphan')
  const oldTime = new Date(now - 48 * 60 * 60 * 1000)
  await utimes(pUntouched, oldTime, oldTime)

  const seenPaths = new Set()
  let touched = false
  const res = await sweepOrphanAttachments({
    home: f.home,
    now,
    apply: true,
    readSource: async (filePath) => {
      // First repeated read marks the start of pass 2: simulate a concurrent CAS
      // write/touch on SHA_ORPHAN_OLD before its session log reference is flushed.
      if (!touched && seenPaths.has(filePath)) {
        touched = true
        const fresh = new Date(now - 5 * 60 * 1000)
        await utimes(f.pOrphanObj, fresh, fresh)
        await utimes(path.join(f.pOrphanAlias, 'report.pdf.dsh-alias.json'), fresh, fresh)
      }
      seenPaths.add(filePath)
      const raw = await readFile(filePath)
      return filePath.endsWith('.zstd') ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8')
    },
  })
  assert.equal(touched, true, 'test hook must trigger between pass 1 and pass 2')
  assert.equal(res.ok, true)
  assert.equal(existsSync(f.pOrphanObj), true, 're-uploaded file-object must not be deleted')
  assert.equal(existsSync(f.pOrphanAlias), true, 're-uploaded alias directory must not be deleted')
  assert.equal(existsSync(pUntouched), false, 'untouched expired orphan must still be deleted')
  assert.deepEqual(res.deleted.map((entry) => entry.sha), [shaUntouched])
})
