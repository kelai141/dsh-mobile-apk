import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { versionedFixture } from './lib/fixture.mjs'
import { incomingWorkspaceHost as host, incomingWorkspaceMenu as menu } from '../data/incoming-workspace-delete.mjs'

const source = (pkg, file) => readFileSync(versionedFixture(pkg, 'lib', file), 'utf8')
const hostSrc = source('dsh-api-workspace-controller', 'index.js')
const uiSrc = source('dsh-client-ui-workspace', 'client.js')
const incoming = '/private/app/home/.dsh/workspaces/incoming'
const rows = [
  { id: 'builtin', path: incoming, title: 'Already renamed', sessionIds: ['s1'] },
  { id: 'ordinary', path: '/external/workspaces/incoming', title: '临时工作区', sessionIds: ['s2'] },
]
const slice = (s, start, end) => {
  const a = s.indexOf(start), b = s.indexOf(end, a + start.length)
  assert.ok(a >= 0 && b > a, start)
  return s.slice(a, b)
}

// Use the projection, serialized deletion method, and menu provider from the
// shipped JS, not a reimplementation of their contract.
function hostProbe(src, env, records = rows, dshMobileRealpathSync = realpathSync) {
  const helper = src.includes('function dshMobileIsIncomingWorkspace(')
    ? slice(src, 'function dshMobileIsIncomingWorkspace(', 'function workspaceView(') : ''
  const views = slice(src, 'function workspaceView(', '/** Owns Workspace domain observation')
  const del = slice(src, '\n\tdelete(request) {', '\n\t/**')
  // Workspace records no longer own paths. Keep the environment independently mutable.
  const directories = new Map(records.map(r => ['env-' + r.id, r.path]))
  const entity = ({ path, ...row }) => ({ ...row, defaultEnvironmentId: 'env-' + row.id })
  const environments = {
    mainDirectory: id => { assert.ok(directories.has(id)); return directories.get(id) },
    require: () => ({ updatedAt: '2026-01-01T00:00:00Z' }),
  }
  const regs = new Map(records.map(r => [r.id, entity(r)])), touched = []
  const identity = x => x
  const notFound = id => new Error('workspace not found: ' + id)
  const api = runInNewContext(helper + views + '\n({ view: workspaceView, changed: changedWorkspaceView, cmd: {' + del + '}})', {
    process: { env }, dshMobileRealpathSync, workspaceRecord: { parse: identity }, WorkspaceId: identity, brandString: identity,
    RemoteError: class extends Error { constructor(code, msg) { super(msg); this.code = code } },
    workspaceNotFound: notFound,
  })
  api.cmd.ctx = { workspaceRegistry: { environments, delete: id => { touched.push(id); return regs.delete(id) } } }
  api.cmd.enqueue = fn => Promise.resolve().then(fn)
  api.cmd.requireWorkspace = id => { if (!regs.has(id)) throw notFound(id); return regs.get(id) }
  return {
    cmd: api.cmd, regs, touched, directories,
    view: row => api.view(entity(row), environments),
    changed: (id, row) => api.changed(id, entity(row), environments),
  }
}

function provider(src, views, allowed) {
  const registration = slice(src, '{id:`workspace.delete`,target:`workspace`', '}),`workspace: delete menu action`') + '}'
  return runInNewContext('(' + registration + ')', {
    workspaces: { list: { getSnapshot: () => ({ items: views }) } },
    ctx: { remoteAccess: { source: () => ({ getSnapshot: () => allowed }) }, locale: { bind: () => key => key } },
    NS: 'workspace', requestWorkspaceAction() {},
  })
}

test('unpatched owner menu exposes deletion and the command removes the temporary registration', async () => {
  const api = hostProbe(hostSrc, {})
  const views = rows.map(api.view)
  assert.equal(provider(uiSrc, views, true).resolve({ workspaceId: 'builtin' })[0].id, 'delete')
  assert.equal((await api.cmd.delete({ workspaceId: 'builtin' })).deleted, true)
  assert.deepEqual(api.touched, ['builtin'])
})

test('canonical identity survives rename, initial listing and incremental refresh; ordinary same-title stays deletable', async () => {
  const api = hostProbe(host.apply(hostSrc), { DSH_MOBILE_INCOMING_WORKSPACE: incoming })
  for (const views of [rows.map(api.view), rows.map(r => api.changed(r.id, r))]) {
    assert.equal(views[0].dshMobileKeepWorkspace, true)
    assert.ok(!Object.hasOwn(views[1], 'dshMobileKeepWorkspace'))
    const ownerMenu = provider(menu.apply(uiSrc), views, true)
    assert.equal(ownerMenu.resolve({ workspaceId: 'builtin' }).length, 0)
    assert.equal(ownerMenu.resolve({ workspaceId: 'ordinary' })[0].id, 'delete')
    assert.equal(provider(menu.apply(uiSrc), views, false).resolve({ workspaceId: 'ordinary' }).length, 0)
  }
  // Bypass the menu entirely, as an old client or stale confirmation would.
  await assert.rejects(api.cmd.delete({ workspaceId: 'builtin' }), e => e.code === 'gateway/bad-request')
  assert.deepEqual(api.touched, [])
  assert.deepEqual(api.regs.get('builtin').sessionIds, ['s1'])
  assert.equal((await api.cmd.delete({ workspaceId: 'ordinary' })).deleted, true)
  assert.deepEqual(api.touched, ['ordinary'])
  await assert.rejects(api.cmd.delete({ workspaceId: 'missing' }), /not found/)
})

test('serialized delete rechecks the current environment instead of trusting a stale projection', async () => {
  const api = hostProbe(host.apply(hostSrc), { DSH_MOBILE_INCOMING_WORKSPACE: incoming })
  assert.equal(api.view(rows[1]).dshMobileKeepWorkspace, undefined)
  api.directories.set('env-ordinary', incoming)
  assert.equal(api.changed('ordinary', rows[1]).dshMobileKeepWorkspace, true)
  await assert.rejects(api.cmd.delete({ workspaceId: 'ordinary' }), e => e.code === 'gateway/bad-request')
  assert.deepEqual(api.touched, [])
})

test('legacy private path aliases retain their workspace and sessions; unrelated directories do not', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-incoming-alias-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const suffix = ['files', 'home', '.dsh', 'workspaces', 'incoming']
  const rootCanonical = join(root, 'data', 'com.dsharnessmobile')
  const rootAlias = join(root, 'user', '0', 'com.dsharnessmobile')
  const canonical = join(rootCanonical, ...suffix)
  const alias = join(rootAlias, ...suffix)
  const unrelated = join(root, 'other', 'com.dsharnessmobile', ...suffix)
  mkdirSync(canonical, { recursive: true })
  mkdirSync(unrelated, { recursive: true })
  mkdirSync(join(root, 'user', '0'), { recursive: true })
  symlinkSync(rootCanonical, rootAlias, 'dir')
  const canonicalPath = realpathSync.native(canonical)
  assert.notEqual(alias, canonicalPath)
  assert.equal(realpathSync.native(alias), canonicalPath)

  const legacy = { id: 'legacy', path: alias, title: 'Renamed in an old build', sessionIds: ['original-session'] }
  const builtin = { id: 'builtin', path: canonicalPath, title: '临时工作区', sessionIds: [] }
  const regular = { id: 'ordinary', path: unrelated, title: '临时工作区', sessionIds: [] }
  const records = [legacy, builtin, regular]

  // The shell can expose either private spelling. Menu projection and the
  // serialized delete command must use the same directory identity test.
  for (const launchPath of [canonicalPath, alias]) {
    const api = hostProbe(host.apply(hostSrc), { DSH_MOBILE_INCOMING_WORKSPACE: launchPath }, records)
    for (const views of [records.map(api.view), records.map(r => api.changed(r.id, r))]) {
      assert.deepEqual(views.map(w => w.dshMobileKeepWorkspace), [true, true, undefined])
      const owner = provider(menu.apply(uiSrc), views, true)
      assert.equal(owner.resolve({ workspaceId: 'legacy' }).length, 0)
      assert.equal(owner.resolve({ workspaceId: 'builtin' }).length, 0)
      assert.equal(owner.resolve({ workspaceId: 'ordinary' })[0].id, 'delete')
    }
    await assert.rejects(api.cmd.delete({ workspaceId: 'legacy' }), e => e.code === 'gateway/bad-request')
    await assert.rejects(api.cmd.delete({ workspaceId: 'builtin' }), e => e.code === 'gateway/bad-request')
    assert.deepEqual(api.touched, [])
    assert.deepEqual(api.regs.get('legacy').sessionIds, ['original-session'])
    assert.equal((await api.cmd.delete({ workspaceId: 'ordinary' })).deleted, true)
  }

  // Do not permanently remember an alias; the current target wins.
  const live = hostProbe(host.apply(hostSrc), { DSH_MOBILE_INCOMING_WORKSPACE: canonicalPath }, records)
  assert.equal(live.view(legacy).dshMobileKeepWorkspace, true)
  unlinkSync(rootAlias)
  const broken = live.changed(legacy.id, legacy)
  assert.equal(broken.dshMobileKeepWorkspace, undefined, 'missing alias must not break workspace observation')
  symlinkSync(join(root, 'other', 'com.dsharnessmobile'), rootAlias, 'dir')
  assert.equal(live.changed(legacy.id, legacy).dshMobileKeepWorkspace, undefined)
  assert.equal((await live.cmd.delete({ workspaceId: 'legacy' })).deleted, true)
})

test('registration at the canonical target of a symlinked incoming directory stays protected', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-incoming-leaf-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const parent = join(root, 'home', '.dsh', 'workspaces')
  const launchPath = join(parent, 'incoming'), target = join(root, 'inbox-target')
  mkdirSync(parent, { recursive: true })
  mkdirSync(target)
  symlinkSync(target, launchPath, 'dir')
  const record = { ...rows[0], path: realpathSync.native(launchPath) }
  const otherPath = join(root, 'other')
  mkdirSync(otherPath)
  const other = { ...rows[1], path: realpathSync.native(otherPath) }
  const api = hostProbe(host.apply(hostSrc), { DSH_MOBILE_INCOMING_WORKSPACE: launchPath }, [record, other])
  for (const views of [[record, other].map(api.view), [record, other].map(r => api.changed(r.id, r))]) {
    const owner = provider(menu.apply(uiSrc), views, true)
    assert.equal(owner.resolve({ workspaceId: record.id }).length, 0)
    assert.equal(owner.resolve({ workspaceId: other.id })[0].id, 'delete')
  }
  await assert.rejects(api.cmd.delete({ workspaceId: record.id }), e => e.code === 'gateway/bad-request')
  assert.deepEqual(api.touched, [])
  assert.deepEqual(api.regs.get(record.id).sessionIds, ['s1'])
  assert.equal((await api.cmd.delete({ workspaceId: other.id })).deleted, true)
  unlinkSync(launchPath)
  symlinkSync(otherPath, launchPath, 'dir')
  assert.equal(api.changed(record.id, record).dshMobileKeepWorkspace, undefined)
})

test('resolution failure does not hide unrelated or unknown directories, or break exact-path protection', async () => {
  const launchPath = '/missing/app/files/home/.dsh/workspaces/incoming'
  const unresolved = '/also-missing/app/files/home/.dsh/workspaces/incoming'
  const records = [
    { ...rows[0], path: launchPath },
    { ...rows[1], path: unresolved },
    { ...rows[1], id: 'irrelevant', path: '/ordinary/projects/work' },
  ]
  const calls = []
  const fsProbe = { native(p) { calls.push(p); throw Object.assign(new Error('resolution failure'), { code: 'EACCES' }) } }
  const api = hostProbe(host.apply(hostSrc), { DSH_MOBILE_INCOMING_WORKSPACE: launchPath }, records, fsProbe)
  assert.equal(api.view(records[0]).dshMobileKeepWorkspace, true)
  assert.equal(api.view(records[1]).dshMobileKeepWorkspace, undefined)
  assert.equal(api.view(records[2]).dshMobileKeepWorkspace, undefined)
  assert.ok(calls.length > 0)
  assert.ok(calls.every(path => path === launchPath || path === unresolved))
  await assert.rejects(api.cmd.delete({ workspaceId: 'builtin' }), e => e.code === 'gateway/bad-request')
  assert.equal((await api.cmd.delete({ workspaceId: 'ordinary' })).deleted, true)
  assert.equal((await api.cmd.delete({ workspaceId: 'irrelevant' })).deleted, true)
})

test('ordinary hosts without the Android folder identity keep their upstream behavior', async () => {
  const api = hostProbe(host.apply(hostSrc), {})
  const views = rows.map(api.view)
  assert.ok(views.every(x => !Object.hasOwn(x, 'dshMobileKeepWorkspace')))
  assert.equal(provider(menu.apply(uiSrc), views, true).resolve({ workspaceId: 'builtin' })[0].id, 'delete')
  assert.equal((await api.cmd.delete({ workspaceId: 'builtin' })).deleted, true)
})

test('patches apply exactly once and fail closed on upstream drift', () => {
  for (const [p, s, anchor] of [[host, hostSrc, 'path: environments.mainDirectory(record.defaultEnvironmentId),'], [menu, uiSrc, 'id:`workspace.delete`,target:`workspace`']]) {
    assert.equal(p.check(s), false)
    const out = p.apply(s)
    assert.ok(p.check(out))
    assert.equal(p.apply(out), out)
    assert.throws(() => p.apply(out + s), /partial patch/)
    assert.throws(() => p.apply(s + s), /anchor mismatch/)
    assert.throws(() => p.apply(s.replace(anchor, '/* drift */')), /anchor mismatch/)
  }
})
