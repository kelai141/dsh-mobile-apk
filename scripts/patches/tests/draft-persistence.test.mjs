import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext, Script } from 'node:vm'
import { versionedFixture } from './lib/fixture.mjs'
import { resolveEnginePatchTarget } from '../resolve-engine-patch-target.mjs'
import {
  DRAFT_PERSISTENCE_MARKER, DRAFT_PERSISTENCE_LIFECYCLE_MARKER,
  hasDraftPersistence, patchDraftPersistence, hasDraftPersistenceLifecycle, patchDraftPersistenceLifecycle,
} from '../data/draft-persistence.mjs'

const registry = JSON.parse(readFileSync(new URL('../registry.json', import.meta.url), 'utf8'))
const rule = registry.patches.find(patch => patch.id === 'draft-persistence')
const assets = versionedFixture('dsh-web-frontend', 'dist', 'assets')
const entries = new Map(readdirSync(assets).filter(name => name.endsWith('.js')).map(name => [
  rule.targetDiscovery.directory + '/' + name, readFileSync(assets + '/' + name, 'utf8'),
]))
const web = entries.get(resolveEnginePatchTarget(rule, entries))
const conversation = readFileSync(versionedFixture('dsh-client-ui-conversation', 'lib', 'client.js'), 'utf8')
const patched = patchDraftPersistence(web)
const hooked = patchDraftPersistenceLifecycle(conversation)

function slice(source, start, end) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, 'missing real fixture section ' + start)
  return source.slice(from, to)
}

// Execute the actual WebView store manifest with its Zustand and Immer implementations.
// Only skip the unrelated application bootstrap, DOM and React tree.
function storeModule(source) {
  const start = /,[\w$]+=\{\},[\w$]+=[\w$]+=>\{let [\w$]+;const [\w$]+=new Set,[\w$]+=\(/.exec(source)
  const end = /,[\w$]+=Object\.freeze\(Object\.defineProperty\(\{__proto__:null,__\$dsh_client_module_manifest:([\w$]+),createSnapshotStore:/.exec(source)
  assert.ok(start && end && end.index > start.index)
  const module = source.slice(start.index + 1, end.index)
  assert.match(module, /@deepseek-ai\/dsh-client-store/)
  return 'const ' + module + ';const _deepseek_ai_dsh_client_store=' + end[1] + '.factory();'
}

function inputModule(source) {
  const effects = slice(source, 'const unbindDraftPersistence=bindDraftPersistence(actions.setDraft);', '},[inputActions])')
  const release = slice(source, 'const drafts=shell.dispose();', 'this.shells.delete(binding);')
  const signal = source.includes(DRAFT_PERSISTENCE_LIFECYCLE_MARKER) ?
    '/* ' + DRAFT_PERSISTENCE_LIFECYCLE_MARKER + ' */' : 'function readConversationDraft(sessionId){'
  return [
    slice(source, 'function snapshotDraft(', 'function restoredViewRequest('),
    // This probe only observes ordering of the real localStorage read, not zod schema validation.
    'const parseStoredDraft = value => value;',
    slice(source, signal, 'function readConversationViewPreference('),
    'const frozen = () => false; class Input {',
    slice(source, 'get draftSnapshot(){', 'requestDraftInitialization('),
    slice(source, 'submit(mode=', 'arbitrate(key,composing)'),
    slice(source, 'dispose(){if(this.disposed)return[];const retained=', 'bindFilePicker(picker){'),
    slice(source, 'compose(){const core=this.core.state;', '};function analyticsPreset('),
    '}',
    'function mount(shell,actions){const bindDraftPersistence=shell.bindDraftPersistence.bind(shell);',
    'const inputActions={persistDraft:()=>shell.persistCurrentDraft()};' + effects + '}',
    'function dispose(shell){' + release + '}',
    '({Input,mount,dispose,readConversationDraft,conversation:createConversationStore(),store:_deepseek_ai_dsh_client_store})',
  ].join('\n')
}

function runtime(usePatch = true, globals = {}) {
  const data = new Map()
  const timers = new Map()
  const window = new EventTarget()
  const document = Object.assign(new EventTarget(), { hidden: false })
  const counts = { writes: 0, units: 0, errors: 0 }
  let clock = 0
  let nextId = 0
  const api = runInNewContext(storeModule(usePatch ? patched : web) + '\n' + inputModule(usePatch ? hooked : conversation), {
    window, document, Event, ...globals,
    console: { error() { counts.errors++ } },
    localStorage: {
      getItem: name => data.get(name) ?? null,
      removeItem: name => data.delete(name),
      setItem(name, value) {
        if (counts.full) throw new Error('quota')
        counts.writes++
        counts.units += value.length
        data.set(name, value)
      },
    },
    setTimeout(fn, delay) { timers.set(++nextId, { fn, due: clock + delay }); return nextId },
    clearTimeout(id) { timers.delete(id) },
  })
  function advance(ms) {
    clock += ms
    for (const [id, job] of [...timers]) if (job.due <= clock) {
      timers.delete(id)
      job.fn()
    }
  }
  function input(session, text = '') {
    const store = api.conversation.create(session)
    let view
    const calls = { ui: 0, selectors: 0 }
    const piece = Object.assign(new api.Input(), {
      rev: 0, core: { state: { phase: 'idle' } }, attachmentIds: [],
      deps: { inbox: { getSnapshot: () => ({ 'next-turn': [] }) } },
      state: { set(next) { view = next; calls.ui++ }, getSnapshot: () => view },
      projection: { clipboardText: text, occurrences: [], quotes: [] },
      dispatchRun() {}, cancelCommandRestore() {}, unregister() {},
    })
    const unmount = api.mount(piece, store.actions)
    store.subscribe(() => { calls.selectors++ })
    function edit(value) {
      piece.projection.clipboardText = value
      piece.rev++
      piece.publish()
    }
    return { store, piece, calls, edit, unmount }
  }
  const saved = key => JSON.parse(data.get('dsh.conversation.' + key) ?? 'null')
  return { api, input, data, advance, saved, timers, document, window, counts }
}

test('both real RC2 targets patch exactly once and reject incomplete or ambiguous sources', () => {
  for (const [source, output, marker, apply, check] of [
    [web, patched, DRAFT_PERSISTENCE_MARKER, patchDraftPersistence, hasDraftPersistence],
    [conversation, hooked, DRAFT_PERSISTENCE_LIFECYCLE_MARKER, patchDraftPersistenceLifecycle, hasDraftPersistenceLifecycle],
  ]) {
    assert.equal(check(source), false)
    assert.equal(check(output), true)
    assert.equal(apply(output), output)
    assert.throws(() => apply(source + source))
    assert.throws(() => apply(source + marker))
    assert.throws(() => apply(output.replace(marker, 'drift')))
  }
  assert.throws(() => patchDraftPersistence(web.replace('rehydration failed:', 'drift')))
  assert.throws(() => patchDraftPersistenceLifecycle(conversation.replace('bindDraftPersistence(actions.setDraft)', 'drift')))
  const renamed = web.replace(/\bKk\b/g, 'otherAttach')
  assert.ok(hasDraftPersistence(patchDraftPersistence(renamed)))
  new Script(hooked)
})

test('256 revisions of a long real draft preserve synchronous inputs and selectors and serialize once', () => {
  for (const usePatch of [false, true]) {
    const r = runtime(usePatch)
    const item = r.input('large')
    let text = '中'.repeat(131072)
    r.counts.writes = r.counts.units = 0
    for (let i = 0; i < 256; i++) {
      text += '文'
      item.edit(text)
      assert.equal(item.piece.snapshot.draft, text)
      assert.equal(item.store.getSnapshot().draft.text, text)
    }
    for (let i = 0; i < 256; i++) item.piece.publish()
    assert.deepEqual(item.calls, { ui: 512, selectors: 256 })
    assert.equal(r.counts.writes, usePatch ? 0 : 256)
    assert.equal(r.timers.size, usePatch ? 1 : 0)
    r.advance(200)
    assert.equal(r.counts.writes, usePatch ? 1 : 256)
    if (!usePatch) assert.equal(r.counts.units, 33604736)
    else assert.ok(r.counts.units < 132000)
    assert.equal(r.saved('large').draft.text, text)
    assert.equal(r.counts.errors, 0)
  }
})

test('first dirty edit bounds the wait, non-draft mutations, view selectors and other stores stay synchronous', () => {
  const r = runtime()
  const item = r.input('active')
  item.edit('one')
  r.advance(175)
  item.edit('two')
  r.advance(25)
  assert.equal(r.saved('active').draft.text, 'two')
  item.edit('three')
  item.store.actions.openView('details', { kind: 'file' })
  assert.equal(r.saved('active').view, 'details')
  assert.equal(r.saved('active').draft.text, 'three')
  assert.equal(r.saved('active').viewRequest.focus.kind, 'file')
  assert.equal(r.timers.size, 0)
  const other = r.api.store.createSnapshotStore({ draft: '' }, { persist: { name: 'dsh.conversationOther' } })
  other.set({ draft: 'one' })
  assert.equal(JSON.parse(r.data.get('dsh.conversationOther')).draft, 'one')
  other.set({ draft: 'two' })
  assert.equal(JSON.parse(r.data.get('dsh.conversationOther')).draft, 'two')
  assert.equal(r.timers.size, 0)
})

test('send, clear, deletion and late timers never resurrect stale content', () => {
  const r = runtime()
  const item = r.input('send')
  item.edit('first')
  const stale = [...r.timers.values()][0].fn
  item.piece.dispatchRun = () => assert.equal(r.saved('send').draft.text, 'first')
  item.piece.submit()
  item.edit('second')
  item.edit('')
  assert.equal(r.saved('send').draft.text, '')
  stale()
  r.advance(500)
  assert.equal(r.saved('send').draft.text, '')
  item.edit('deleted')
  item.store.clearPersisted()
  item.unmount()
  stale()
  r.advance(500)
  assert.equal(r.saved('send'), null)
})

test('session reads, unmount, disposal and hidden lifecycle flush the latest revision', () => {
  const r = runtime()
  const first = r.input('a')
  first.edit('before-switch')
  assert.equal(r.api.readConversationDraft('a').text, 'before-switch')
  first.edit('unmount')
  first.unmount()
  assert.equal(r.saved('a').draft.text, 'unmount')
  const second = r.input('b')
  second.edit('hidden')
  r.document.hidden = true
  r.document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(r.saved('b').draft.text, 'hidden')
  second.edit('while-hidden')
  assert.equal(r.saved('b').draft.text, 'while-hidden')
  r.document.hidden = false
  second.edit('pagehide')
  r.window.dispatchEvent(new Event('pagehide'))
  assert.equal(r.saved('b').draft.text, 'pagehide')
  second.edit('disposed')
  r.api.dispose(second.piece)
  assert.equal(r.saved('b').draft.text, 'disposed')
  assert.equal(r.saved('a').draft.text, 'unmount')
  assert.equal(r.timers.size, 0)
})

test('new owner hydrates prior edits, old timers, writers and clearPersisted cannot clobber it', () => {
  const r = runtime()
  const first = r.input('shared')
  first.edit('prior')
  const stale = [...r.timers.values()][0].fn
  const reopened = r.api.conversation.create('shared')
  assert.equal(reopened.getSnapshot().draft.text, 'prior')
  reopened.actions.setDraft('latest')
  stale()
  first.store.actions.setDraft('obsolete')
  first.store.clearPersisted()
  r.advance(200)
  assert.equal(r.saved('shared').draft, 'latest')
  r.counts.full = true
  reopened.actions.setDraft('over quota')
  r.advance(200)
  assert.equal(r.counts.errors, 1)
  assert.equal(reopened.getSnapshot().draft, 'over quota')
  assert.equal(r.saved('shared').draft, 'latest')
})

function observeDraftKeys(FinalizationRegistry) {
  const maps = new Set()
  class ObservedMap extends Map {
    set(key, value) {
      if (typeof key === 'string' && key.startsWith('dsh.conversation.')) maps.add(this)
      return super.set(key, value)
    }
  }
  const retained = () => [...maps].reduce((count, map) => count + map.size, 0)
  return { ...runtime(true, { Map: ObservedMap, FinalizationRegistry }), retained }
}

test('cleared owners are released immediately and obsolete writers cannot reclaim the key', () => {
  const r = observeDraftKeys(undefined)
  for (let i = 0; i < 100; i++) {
    const item = r.input('released-' + i)
    assert.equal(r.retained(), 1)
    item.edit('pending')
    item.store.clearPersisted()
    item.unmount()
    r.api.dispose(item.piece)
    item.store.actions.setDraft('obsolete')
    item.store.actions.setView('old view')
    assert.equal(r.retained(), 0)
  }
  r.advance(500)
  assert.equal(r.timers.size, 0)
  assert.equal(r.data.size, 0)
})

test('late collection cannot retire a replacement or erase persisted state', () => {
  const callbacks = new Map()
  class Registry {
    constructor(release) { this.release = release }
    register(_writer, held, token) { callbacks.set(token, () => this.release(held)) }
    unregister(token) { return callbacks.delete(token) }
  }
  const r = observeDraftKeys(Registry)
  const first = r.input('shared')
  first.edit('old')
  const [late] = callbacks.values()
  const second = r.input('shared')
  assert.equal(callbacks.size, 1)
  second.edit('new')
  late()
  first.store.clearPersisted()
  r.advance(200)
  assert.equal(r.saved('shared').draft.text, 'new')
  second.unmount()
  r.api.dispose(second.piece)
  const [collect] = callbacks.values()
  assert.equal(r.retained(), 1)
  collect()
  assert.equal(r.retained(), 0)
  assert.equal(r.api.conversation.create('shared').getSnapshot().draft.text, 'new')
})

test('remounting the same input publishes its current value without reviving a cleared draft', () => {
  const r = runtime()
  const item = r.input('repeat')
  item.edit('first')
  item.unmount()
  item.edit('second')
  assert.equal(r.saved('repeat').draft.text, 'first')
  const stop = r.api.mount(item.piece, item.store.actions)
  assert.equal(item.store.getSnapshot().draft.text, 'second')
  r.document.dispatchEvent(new Event('freeze'))
  assert.equal(r.saved('repeat').draft.text, 'second')
  item.edit('')
  stop()
  r.window.dispatchEvent(new Event('pagehide'))
  r.advance(1000)
  assert.equal(r.saved('repeat').draft.text, '')
  assert.equal(r.timers.size, 0)
})
