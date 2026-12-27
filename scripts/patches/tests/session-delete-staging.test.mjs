import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { sessionDeleteStaging as patch } from '../data/session-delete-staging.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const source = readFileSync(versionedFixture('dsh-session-persistence-jsonl', 'lib', 'index.js'), 'utf8')
const patched = patch.apply(source)
const id = 'session-39f90c6d-340b-4e33-b292-acc7dc39b861'
const filename = 'session.v4.jsonl.zstd'

// Exercise the shipped directory encoder, root scan and identity check. Enter
// readGenerationHeader just after decoding a supported header.
function storage(bundle, root) {
  function part(from, to) {
    const start = bundle.indexOf(from)
    const end = bundle.indexOf(to, start)
    assert.ok(start >= 0 && end > start, from)
    return bundle.slice(start, end)
  }
  const paths = part('function encodeSegment(raw)', 'function generationLogPath(')
  const artifact = part('function generationLogPath(', '\n}') + '\n}'
  const read = part('const header = this.currentHeader(result.header);', '\n\t}')
  const methods = part('async assertStoredIdentity(', 'async listSessionDirs(')
  return runInNewContext(paths + artifact + `
    new class {
      root = root
      currentHeader(header) { return header }
      async admit(selected, result, expectedId, signal) { ${read} }
      ${methods}
    }
  `, {
    root, join, dirname, readdir, realpath,
    isENOENT: error => error.code === 'ENOENT',
    generationLogFilename: version => `session.v${version}.jsonl.zstd`,
  })
}

async function createRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'session-list-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('root scan excludes timestamped delete bins and upstream mkdir staging directories and leaves their files intact', async t => {
  const root = await createRoot(t)
  const bins = ['.trash-20261120-164353-delete', '.trash-1734211000000-delete', '.dsh-mkdir-012345']
  const visible = ['--project--', '_no-cwd', '.trash-notes-delete', '.trash-20261120-164353-restore']
  for (const name of [...bins, ...visible]) {
    await mkdir(join(root, name))
    await writeFile(join(root, name, 'data'), name)
  }
  const projects = await storage(patched, root).listProjectDirs()
  assert.deepEqual(Array.from(projects, path => basename(path)).sort(), visible.sort())
  for (const name of bins) assert.equal(await readFile(join(root, name, 'data'), 'utf8'), name)
})

test('a renamed session is omitted only from discovery, including a repeated delete', async t => {
  const root = await createRoot(t)
  const store = storage(patched, root)
  const result = { header: { id, cwd: 'project' }, status: 'current' }
  for (const suffix of ['.deleting-mj000aaa', '.deleting-a.deleting-b']) {
    const selected = { sourcePath: join(root, '--project--', id + suffix, filename), sourceVersion: 4 }
    await assert.rejects(storage(source, root).admit(selected, result), /corrupt session log/)
    assert.equal(await store.admit(selected, result), undefined)
    await assert.rejects(store.admit(selected, result, id), /corrupt session log/)
  }
})

test('legitimate ids remain visible and unrelated path mismatches still fail', async t => {
  const root = await createRoot(t)
  const store = storage(patched, root)
  const result = { header: { id, cwd: 'project' }, status: 'current' }
  for (const sessionId of [id, id + '.deleting-abc', 'notes.deleting-x']) {
    const header = { ...result.header, id: sessionId }
    const sourcePath = join(root, '--project--', sessionId, filename)
    const listed = await store.admit({ sourcePath, sourceVersion: 4 }, { ...result, header })
    assert.equal(listed.header.id, sessionId)
  }
  for (const [project, dir] of [
    ['--other--', id + '.deleting-abc'],
    ['--project--', id + '.deleting-'],
    ['--project--', id + '.deleting-abc.backup'],
    ['--project--', id.replace('39f9', '49f9') + '.deleting-abc'],
  ]) {
    const selected = { sourcePath: join(root, project, dir, filename), sourceVersion: 4 }
    await assert.rejects(store.admit(selected, result), /corrupt session log/)
  }
})

test('patch is idempotent and rejects drift, ambiguity and partial edits', () => {
  assert.equal(patch.check(source), false)
  assert.equal(patch.check(patched), true)
  assert.equal(patch.apply(patched), patched)
  for (const site of ['return entries.filter((e) => e.isDirectory()', 'await this.assertStoredIdentity(selected.sourcePath']) {
    assert.throws(() => patch.apply(source.replace(site, 'changed')), /anchor/)
  }
  assert.throws(() => patch.apply(source + source), /anchor/)
  const broken = patched.replace('expectedId === void 0 && dshMobileIsDeleteStage', 'dshMobileIsDeleteStage')
  assert.equal(patch.check(broken), false)
  assert.throws(() => patch.apply(broken), /partial/)
})
