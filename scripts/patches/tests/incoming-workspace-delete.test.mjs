import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
function hostProbe(src, env) {
  const helper = src.includes('function dshMobileIsIncomingWorkspace(')
    ? slice(src, 'function dshMobileIsIncomingWorkspace(', 'function workspaceView(') : ''
  const views = slice(src, 'function workspaceView(', '/** Owns Workspace domain observation')
  const del = slice(src, '\n\tdelete(request) {', '\n\t/**')
  const regs = new Map(rows.map(r => [r.id, r])), touched = []
  const identity = x => x
  const notFound = id => new Error('workspace not found: ' + id)
  const api = runInNewContext(helper + views + '\n({ view: workspaceView, changed: changedWorkspaceView, cmd: {' + del + '}})', {
    process: { env }, workspaceRecord: { parse: identity }, WorkspaceId: identity, brandString: identity,
    RemoteError: class extends Error { constructor(code, msg) { super(msg); this.code = code } },
    workspaceNotFound: notFound,
  })
  api.cmd.ctx = { workspaceRegistry: { delete: id => { touched.push(id); return regs.delete(id) } } }
  api.cmd.enqueue = fn => Promise.resolve().then(fn)
  api.cmd.requireWorkspace = id => { if (!regs.has(id)) throw notFound(id); return regs.get(id) }
  return { ...api, regs, touched }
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

test('ordinary hosts without the Android folder identity keep their upstream behavior', async () => {
  const api = hostProbe(host.apply(hostSrc), {})
  const views = rows.map(api.view)
  assert.ok(views.every(x => !Object.hasOwn(x, 'dshMobileKeepWorkspace')))
  assert.equal(provider(menu.apply(uiSrc), views, true).resolve({ workspaceId: 'builtin' })[0].id, 'delete')
  assert.equal((await api.cmd.delete({ workspaceId: 'builtin' })).deleted, true)
})

test('patches apply exactly once and fail closed on upstream drift', () => {
  for (const [p, s, anchor] of [[host, hostSrc, 'path: record.path,'], [menu, uiSrc, 'id:`workspace.delete`,target:`workspace`']]) {
    assert.equal(p.check(s), false)
    const out = p.apply(s)
    assert.ok(p.check(out))
    assert.equal(p.apply(out), out)
    assert.throws(() => p.apply(out + s), /partial patch/)
    assert.throws(() => p.apply(s + s), /anchor mismatch/)
    assert.throws(() => p.apply(s.replace(anchor, '/* drift */')), /anchor mismatch/)
  }
})
