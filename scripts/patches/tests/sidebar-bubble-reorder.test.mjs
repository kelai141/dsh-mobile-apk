/** Exercise the injected owner operation against the exact current published artifact. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { Script } from 'node:vm'
import { lowerBrowserRuntime } from '../../lib/browser-runtime-compat.mjs'
import { FIXTURE_ENGINE, fixturePath, versionedFixture } from './lib/fixture.mjs'
import { SIDEBAR_REORDER_MARKER, hasSidebarReorder, patchSidebarReorder } from '../data/sidebar-bubble-reorder.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const source = readFileSync(versionedFixture('dsh-client-ui-sidebar-right', 'lib', 'client.js'), 'utf8')
const patched = patchSidebarReorder(source)
// 注入点的缩进随命中形态走：紧凑单行形态的 focus 没有行首缩进，注入的方法也就落在列 0。
// 因此取方法体时不能写死 \t\t\t，必须按 marker 行的实际缩进回取（0.2.2-rc.3 起 client bundle 被压成单行）。
const method = patched.match(/\n([\t ]*)\/\/ dsh-mobile sidebar bubble reorder \(B1\)\n\1reorderIn\(sessionId, tabId, beforeId\) \{[\s\S]+?\n\1\}/)?.[0]
assert.ok(method, 'the patched artifact contains the owner operation')

// Run the registered bundle, then take the complete owner and its TabDomain from
// the factory. Keep React and other unrelated UI dependencies out of bare Node.
function ownerFromBundle(bundle) {
  const modules = []
  new Script(bundle).runInNewContext({ window: { __ModuleLoader__: { load: spec => modules.push(spec) } } })
  assert.equal(modules.length, 1)
  assert.equal(modules[0].id, '@deepseek-ai/dsh-client-ui-sidebar-right')
  const factory = modules[0].factory.toString()
  const start = factory.search(/\bvar TabDomain\s*=\s*class\s*\{/)
  const owner = factory.search(/\bvar SidebarRightController\s*=\s*class\s*\{/)
  const end = factory.slice(owner).search(/\};\s*var /)
  assert.ok(start >= 0 && owner > start && end > 0, 'review the sidebar controller boundaries')
  return new Script(factory.slice(start, owner + end + 2) + '\nSidebarRightController').runInNewContext()
}
const Controller = ownerFromBundle(patched)
function fixture(Owner = Controller) {
  let mounted = 's'
  const tabs = Object.fromEntries(['a', 'b', 'c', 'd'].map(id => [id, { id, contentId: id, draft: 'draft-' + id }]))
  const p = { id: 'p', kind: 'pane', host: 'dock', tabs: ['a', 'b', 'c'], activeTabId: 'b' }
  const q = { id: 'q', kind: 'pane', host: 'dock', tabs: ['d'], activeTabId: 'd' }
  const layout = { expanded: true, tabs, nodes: { p, q }, activePaneId: 'p' }
  const calls = []
  const actions = {
    placeTab(session, tab, paneId, index) {
      calls.push(['place', session, tab, paneId, index])
      const pane = layout.nodes[paneId], at = pane.tabs.indexOf(tab)
      pane.tabs.splice(at, 1); pane.tabs.splice(index > at ? index - 1 : index, 0, tab)
      pane.activeTabId = tab; layout.activePaneId = paneId
    },
    focusTab(session, tab, ...options) {
      calls.push(['focus', session, tab, ...options])
      const pane = Object.values(layout.nodes).find(node => node.tabs.includes(tab))
      pane.activeTabId = tab; layout.activePaneId = pane.id
    },
  }
  const onScreen = { getSnapshot: () => mounted }
  const adopted = new Map([['s', { store: { actions, getSnapshot: () => ({ bySession: { s: { layout } } }) } }]])
  const controller = new Owner(undefined, undefined, undefined, { onScreen, adopted })
  return { controller, layout, p, q, tabs, calls, setMounted: value => { mounted = value } }
}
test('B1 patches one current artifact, parses, remains idempotent and rejects damaged anchors', () => {
  assert.ok(hasSidebarReorder(patched))
  assert.equal(patchSidebarReorder(patched), patched)
  new Script(patched)
  assert.ok(Controller.toString().includes(Controller.prototype.focus.toString() + method))
  // 紧凑形态里 focus 方法体不带空格：改坏那一处调用，锚点必须彻底失配（0 处）。
  const focus = 'actions.focusTab(sessionId,tabId,options?.reveal===true)}'
  assert.ok(patched.includes(focus))
  assert.throws(() => patchSidebarReorder(source.replace(focus, 'actions.changedFocus(sessionId,tabId)}')), /expected one/)
  assert.throws(() => patchSidebarReorder(source + source), /expected one/)
  assert.throws(() => patchSidebarReorder(patched.replace('store.actions.placeTab(sessionId, tabId, pane.id, index);', 'store.actions.placeTab(sessionId, tabId, pane.id, 0);')), /incompatible existing/)
  assert.equal(patched.split(SIDEBAR_REORDER_MARKER).length - 1, 1)
})
test('reordering commits native placement and preserves the current page and every resource record', () => {
  const f = fixture(), a = f.tabs.a, b = f.tabs.b
  assert.equal(f.controller.reorderIn('s', 'a', undefined), true)
  assert.deepEqual(f.p.tabs, ['b', 'c', 'a'])
  assert.equal(f.p.activeTabId, 'b')
  assert.equal(f.layout.activePaneId, 'p')
  assert.equal(f.tabs.a, a); assert.equal(f.tabs.b, b); assert.equal(f.tabs.a.draft, 'draft-a')
  assert.deepEqual(f.calls, [['place', 's', 'a', 'p', 3], ['focus', 's', 'b']])
})
test('moving before a neighbor uses the existing strip insertion index', () => {
  const f = fixture()
  assert.equal(f.controller.reorderIn('s', 'c', 'a'), true)
  assert.deepEqual(f.p.tabs, ['c', 'a', 'b'])
  assert.equal(f.p.activeTabId, 'b')
})
test('a reorder retains the active pane when it is another pane', () => {
  const f = fixture(); f.layout.activePaneId = 'q'
  assert.equal(f.controller.reorderIn('s', 'c', 'a'), true)
  assert.equal(f.layout.activePaneId, 'q'); assert.equal(f.q.activeTabId, 'd')
})
test('stale sessions, missing tabs, cross-pane targets, floats and collapsed panels never mutate', () => {
  for (const arrange of [f => f.setMounted('other'), f => { f.layout.expanded = false }, f => { f.p.host = 'float' }]) {
    const f = fixture(); arrange(f)
    assert.equal(f.controller.reorderIn('s', 'c', 'a'), false); assert.deepEqual(f.calls, [])
  }
  for (const [tab, before] of [['missing', 'a'], ['a', 'missing'], ['a', 'd'], ['a', 'a'], ['a', 'b'], ['c', undefined]]) {
    const f = fixture(); assert.equal(f.controller.reorderIn('s', tab, before), false); assert.deepEqual(f.calls, [])
  }
  const f = fixture(); f.controller.adopted.clear()
  assert.equal(f.controller.reorderIn('s', 'c', 'a'), false)
})

// The published bundle is required. A separately captured Android input also
// participates as soon as it is registered for B1 on this engine.
test('every current B1 capture is authentic and moves the active tab without refocusing it', () => {
  const { fixtures } = JSON.parse(readFileSync(fixturePath('manifest.json'), 'utf8'))
  const captures = Object.entries(fixtures).filter(([, entry]) =>
    entry.engine === FIXTURE_ENGINE && entry.patchIds?.includes('sidebar-bubble-reorder-B1'))
  assert.ok(captures.some(([name]) => name === 'dsh-client-ui-sidebar-right-' + FIXTURE_ENGINE))
  for (const [name, entry] of captures) {
    const bytes = readFileSync(fixturePath(name, 'lib', 'client.js'))
    assert.equal(entry.package, '@deepseek-ai/dsh-client-ui-sidebar-right@' + FIXTURE_ENGINE)
    assert.equal(sha256(bytes), entry.fileSha256['lib/client.js'], name)
    const input = bytes.toString('utf8')
    const result = patchSidebarReorder(input)
    assert.ok(hasSidebarReorder(result))
    assert.equal(patchSidebarReorder(result), result)
    const Owner = ownerFromBundle(result)
    const focus = Owner.prototype.focus.toString()
    const damaged = input.replace(focus, focus.replace('actions.focusTab(', 'actions.changedFocus('))
    assert.notEqual(damaged, input)
    assert.throws(() => patchSidebarReorder(damaged), /expected one.*found 0/)
    const f = fixture(Owner)
    assert.equal(f.controller.reorderIn('s', 'c', 'a'), true)
    assert.deepEqual(f.p.tabs, ['c', 'a', 'b'])
    assert.equal(f.p.activeTabId, 'b')
    assert.equal(f.controller.reorderIn('s', 'b', 'c'), true)
    assert.deepEqual(f.p.tabs, ['b', 'c', 'a'])
    assert.equal(f.p.activeTabId, 'b')
    assert.deepEqual(f.calls, [['place', 's', 'c', 'p', 0], ['focus', 's', 'b'], ['place', 's', 'b', 'p', 0]])
  }
})

// The snapshot gate runs esbuild separately. Exercise the real pre-transform
// runtime guard here so node --test needs neither esbuild nor a generated file.
test('the current sidebar keeps native focus and B1 on the same owner after the browser runtime guard', () => {
  const Original = ownerFromBundle(source)
  assert.equal(Original.prototype.reorderIn, undefined)
  const guarded = lowerBrowserRuntime('lib/client.js', patched)
  assert.notEqual(guarded, patched)
  assert.ok(guarded.includes('panelRef.current.getAnimations?.({subtree:true}) ?? []'))
  assert.equal(lowerBrowserRuntime('lib/client.js', guarded), guarded)
  assert.ok(hasSidebarReorder(guarded))
  assert.equal(patchSidebarReorder(guarded), guarded)
  const Owner = ownerFromBundle(guarded)
  assert.equal(Owner.prototype.focus.toString(), Original.prototype.focus.toString())
  const f = fixture(Owner)
  f.controller.focus('a', { reveal: true })
  f.controller.focus('missing', { reveal: true })
  assert.equal(f.controller.reorderIn('s', 'c', 'a'), true)
  assert.deepEqual(f.p.tabs, ['c', 'a', 'b'])
  assert.equal(f.p.activeTabId, 'a')
  assert.deepEqual(f.calls, [['focus', 's', 'a', true], ['place', 's', 'c', 'p', 0], ['focus', 's', 'a']])
})

// Historical Android capture only. See f0a3d705, sidebar-right-mobile 0.2.0-rc.2,
// lib/client.js lines 6154–6159 and the adjacent capture.json / evidence.txt.
// Keep the six original lines verbatim, including the anchor's indentation.
test('the historical Android focus anchor accepts exactly one B1 and commits the same native action', () => {
  const focus = `      focus(tabId2) {
        var _a2;
        const { sessionId, actions } = this.require();
        if (((_a2 = this.mountedSurface()) == null ? void 0 : _a2.layout.tabs[tabId2]) === void 0) return;
        actions.focusTab(sessionId, tabId2);
      }`
  assert.equal(sha256(focus),
    'e3f79b6683d83fcb99ab0520a27d19305c19a9457a2f464893b75224dad97ece')
  const mobile = 'class CapturedFocus {\n' + focus + '\n}'
  const result = patchSidebarReorder(mobile)
  assert.ok(hasSidebarReorder(result))
  assert.equal(patchSidebarReorder(result), result)
  assert.equal(result.split(SIDEBAR_REORDER_MARKER).length - 1, 1)
  const captured = new Script(result + '\nCapturedFocus.prototype').runInNewContext()
  const f = fixture()
  assert.equal(captured.reorderIn.call(f.controller, 's', 'c', 'a'), true)
  assert.deepEqual(f.p.tabs, ['c', 'a', 'b'])
  assert.equal(f.p.activeTabId, 'b')
  assert.deepEqual(f.calls, [['place', 's', 'c', 'p', 0], ['focus', 's', 'b']])
  const damaged = mobile.replace('actions.focusTab(sessionId, tabId2);', 'actions.changedFocus(sessionId, tabId2);')
  assert.notEqual(damaged, mobile)
  assert.throws(() => patchSidebarReorder(damaged), /expected one.*found 0/)
  assert.throws(() => patchSidebarReorder(source + '\n' + mobile), /expected one.*found 2/)
})

test('B1 runs through the registered engine runner and rejects unknown bytes without writing', () => {
  const stage = mkdtempSync(join(tmpdir(), 'sidebar-reorder-'))
  const target = join(stage, 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js')
  const runner = fileURLToPath(new URL('../apply-patches.mjs', import.meta.url))
  const run = mode => spawnSync(process.execPath, [runner, stage, mode, '--scope', 'engine', '--only', 'sidebar-bubble-reorder-B1'], { encoding: 'utf8' })
  try {
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, source)
    let result = run('--apply')
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(readFileSync(target, 'utf8'), patched)
    assert.equal(run('--check').status, 0)
    assert.equal(run('--apply').status, 0)
    assert.equal(readFileSync(target, 'utf8'), patched)
    const damaged = source.replace('actions.focusTab(sessionId,tabId,options?.reveal===true)}', 'actions.unknown(sessionId,tabId)}')
    assert.notEqual(damaged, source)
    writeFileSync(target, damaged); result = run('--apply')
    assert.notEqual(result.status, 0, 'unknown input must fail the actual runner')
    assert.equal(readFileSync(target, 'utf8'), damaged, 'failed patch cannot write a partial method')
  } finally { rmSync(stage, { recursive: true, force: true }) }
})
