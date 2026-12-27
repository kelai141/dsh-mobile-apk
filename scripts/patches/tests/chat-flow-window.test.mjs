import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext, Script } from 'node:vm'
import { androidQuotePlacement } from '../data/android-quote-placement.mjs'
import { chatFlowWindow as patch } from '../data/chat-flow-window.mjs'
import { chatNavigationReuse } from '../data/chat-navigation-reuse.mjs'
import { chatTailMetrics } from '../data/chat-tail-metrics.mjs'
import { patchReasoningUi } from '../data/reasoning-envelope-1304.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const source = readFileSync(versionedFixture('dsh-client-ui-chat', 'lib', 'client.js'), 'utf8')
const before = [androidQuotePlacement, chatTailMetrics, chatNavigationReuse]
  .reduce((text, step) => step.apply(text), patchReasoningUi(source))
const bundle = patch.apply(before)

function part(start, end) {
  const from = bundle.indexOf(start)
  const to = bundle.indexOf(end, from)
  assert.ok(from !== -1 && to > from, start)
  return bundle.slice(from, to)
}

test('the real published flow composes with the other Chat patches and rejects drift and partial copies', () => {
  for (const text of [source, before]) {
    assert.equal(patch.check(text), false)
    const applied = patch.apply(text)
    assert.doesNotThrow(() => new Script(applied))
    assert.ok(patch.check(applied))
    assert.equal(patch.apply(applied), applied)
  }
  for (const other of [androidQuotePlacement, chatTailMetrics, chatNavigationReuse]) assert.ok(other.check(bundle))
  for (const damaged of [
    before.replace('const rows=entries.map(', 'const rows=unknown.map('),
    before + 'const tail=entries.at(-1);',
    before.replace('this.onBusyTurn(jump.turn)', 'differentJump()'),
    before + '/* dsh-mobile chat flow window */',
    bundle.replace('ReactDOM.flushSync(update)', 'update()'),
    bundle.replace('onNavigate:dshJump', 'onNavigate:scroll.navigateToTurn'),
    bundle.replace('dshViewport:dshWindow', 'dshViewport:undefined'),
  ]) {
    assert.equal(patch.check(damaged), false)
    assert.throws(() => patch.apply(damaged), /chat-flow-window/)
  }
})

// Run the injected hook and the published group/Node turn accessor. The
// synthetic scrollport supplies geometry only. No test renderer or npm install.
function seat(turn, suffix = 'q', status = 'closed') {
  const key = turn + ':' + suffix
  return { key, kind: 'node', location: { kind: 'step', turn: { turn, status } } }
}
function history(first, last) {
  return Array.from({ length: last - first + 1 }, (_, i) => [seat(first + i), seat(first + i, 'a')]).flat()
}

function mount(initial, { saved, groups = new Map(), pending = null } = {}) {
  let entries = initial, rows, release, reads = 0, selected = new Set()
  let cursor = 0, expanded
  const states = []
  const memos = []
  const listeners = new Map()
  const frames = new Set()
  const options = {
    busyTurn: pending, initialized: !saved,
    store: { read: () => saved && { anchorKey: saved } },
    host: {}, groups: { groupSource: key => ({ getSnapshot: () => groups.get(key) }) },
  }
  let nodes = new Map()
  const store = { get(key) { reads++; return nodes.get(key) } }
  const events = {
    addEventListener(name, fn) { assert.ok(!listeners.has(name)); listeners.set(name, fn) },
    removeEventListener(name, fn) { assert.equal(listeners.get(name), fn); listeners.delete(name) },
  }
  const doc = {
    ...events, activeElement: null,
    getSelection: () => ({ rangeCount: 1, isCollapsed: !selected.size,
      getRangeAt: () => ({ intersectsNode: row => selected.has(Number(row.dataset.chatTurn)) }) }),
  }
  const port = { ...events, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }) }
  const flow = { children: [], querySelectorAll: selector => selector.includes('data-dsh-gap')
    ? flow.children.filter(el => el.gap)
    : expanded === undefined || !selector.includes('aria-expanded') ? []
    : [{ closest: () => ({ dataset: { chatTurn: String(expanded) } }) }] }
  options.columnRef = { current: { closest: () => port, contains: () => true, querySelector: selector => selector.includes('data-slot') ? flow : null, ownerDocument: doc } }
  const React = {
    useState(init) { return [states[cursor++] ??= init()] },
    useReducer(reducer, start) {
      const i = cursor++
      return [states[i] ??= start, () => { states[i] = reducer(states[i]); render() }]
    },
    useMemo(make, deps) {
      const i = cursor++
      if (!memos[i] || deps.some((d, j) => d !== memos[i].deps[j])) memos[i] = { deps, value: make() }
      return memos[i].value
    },
    useLayoutEffect(setup) { release?.(); release = setup() },
  }
  const useWindow = runInNewContext(
    part('function turnOf$1(node)', 'const ChatNodeSeat=') +
    part('function mobileChatWindow(', 'const useMobileChatWindow=') +
    'mobileChatWindow(React, ReactDOM, turnOf$1)', {
      React, ReactDOM: { flushSync: update => update() },
      getComputedStyle: () => ({ marginTop: '0px' }),
      requestAnimationFrame(fn) { frames.add(fn); return fn },
      cancelAnimationFrame(fn) { frames.delete(fn) },
      ResizeObserver: class { observe() {} disconnect() {} },
    })
  function render(next = entries) {
    cursor = 0
    entries = next
    nodes = new Map(entries.filter(e => e.kind === 'node').map(e => [e.key, e]))
    rows = useWindow(entries, store, options)
    let y = 0
    const previous = new Map(flow.children.map(el => [el.entry, el]))
    flow.children = Array.from(rows, entry => {
      const gap = entry.kind === 'dsh-gap'
      const turn = entry.location?.turn?.turn ?? groups.get(entry.key)?.data.turn
      const top = y
      const height = gap ? entry.height : 200
      y += height
      const row = previous.get(entry) ?? { entry, gap, dataset: { chatTurn: turn },
        hasAttribute: () => turn !== undefined, contains: el => el === turn }
      row.isConnected = true
      row.getBoundingClientRect = () => ({ top: top - port.scrollTop, bottom: top + height - port.scrollTop, height })
      previous.delete(entry)
      return row
    })
    for (const row of previous.values()) row.isConnected = false
    return rows
  }
  render()
  return {
    render, port, doc, options, get reads() { return reads }, get rows() { return rows },
    turns: () => new Set(flow.children.filter(row => !row.gap).map(r => r.dataset.chatTurn)),
    scroll(top) { port.scrollTop = top; listeners.get('scroll')?.() },
    move(top) { this.scroll(top); this.settle() },
    visible() { return flow.children.filter(row => {
      const rect = row.getBoundingClientRect()
      return rect.bottom > 0 && rect.top < 600
    }) },
    expand(turn) { expanded = turn },
    select(...turns) { selected = new Set(turns); listeners.get('selectionchange')?.() },
    settle() { for (const cb of [...frames]) { frames.delete(cb); cb() } },
    close() { release?.(); assert.equal(listeners.size, 0); assert.equal(frames.size, 0); assert.equal(options.host.show, undefined) },
  }
}

test('small flows remain untouched and content-only deltas do not reindex settled turns', () => {
  const small = history(0, 3)
  const fixture = mount(small)
  assert.equal(fixture.rows, small)
  const full = Object.freeze(history(1, 5000))
  fixture.render(full)
  const indexed = fixture.reads
  const rows = fixture.rows
  assert.equal(rows.filter(e => e.kind === 'dsh-gap').length, 1)
  assert.ok(rows.length <= 24)
  assert.equal(rows.at(-1), full.at(-1))
  for (let i = 0; i < 32; i++) {
    assert.equal(fixture.render(), rows)
    assert.equal(fixture.reads, indexed)
  }
  fixture.close()
})

test('window travels both ways across the entire history and reuses measured height without clipping', () => {
  const entries = history(1, 175)
  const fixture = mount(entries)
  assert.equal(fixture.rows[0].height, 171 * 480)
  const visited = new Set()
  for (let i = 0; i < 2; i++) {
    const direction = i ? 1 : -1
    for (let turn = i ? 1 : 175; turn > 0 && turn <= 175; turn += direction) {
      fixture.options.host.show(turn)
      fixture.settle()
      const actual = fixture.rows.filter(e => e.location?.turn.turn === turn)
      assert.equal(actual.length, 2)
      assert.equal(actual[0], entries[(turn - 1) * 2])
      assert.equal(actual[1], entries[turn * 2 - 1])
      assert.ok(fixture.turns().size <= 10)
      assert.ok(fixture.turns().has(175))
      visited.add(turn)
    }
  }
  assert.equal(visited.size, 175)
  for (const gap of fixture.rows.filter(row => row.kind === 'dsh-gap')) {
    assert.equal(gap.height, gap.turns.length * 400)
  }
  fixture.close()
})

test('paging keeps the seam, pending jump resolves in the same render and replacement drops old keys', () => {
  const fixture = mount(history(76, 100))
  fixture.move(0)
  assert.ok(fixture.turns().has(76))
  fixture.render(history(51, 100))
  for (const turn of [75, 76, 77, 100]) assert.ok(fixture.turns().has(turn))
  fixture.move(23 * 480)
  assert.ok(fixture.turns().has(74))
  fixture.options.busyTurn = 22
  fixture.render(history(1, 100))
  assert.ok(fixture.turns().has(22))
  fixture.options.busyTurn = null
  const replay = history(82, 91)
  assert.equal(fixture.render(replay), replay)
  fixture.close()
})

test('open turns, split answers, group members, fragmented rows and restored anchors retain identity', () => {
  const group = { kind: 'group', key: 'process' }
  const groups = new Map([['process', { data: { turn: 20 }, members: [{ key: 'inner' }] }]])
  const reply = { ...seat(20, 'answer'), groupPart: 'response' }
  const sessionRow = { key: 'notice', kind: 'node', location: { kind: 'session' } }
  const mixed = [seat(1, 'q', 'open'), seat(3), sessionRow, seat(3, 'a'), ...history(4, 19), group, reply, ...history(21, 100)]
  for (const saved of ['inner', 'group:process', '20:answer', '["20:answer","reasoning"]']) {
    const fixture = mount(mixed, { saved, groups })
    for (const item of [mixed[0], mixed[1], mixed[2], mixed[3], group, reply]) assert.ok(fixture.rows.includes(item))
    fixture.close()
  }
})

test('focus and selection pin only their own turns, leaving distant turns evictable', () => {
  const fixture = mount(history(1, 180))
  fixture.move(0)
  fixture.doc.activeElement = { closest: () => ({ dataset: { chatTurn: '1' } }) }
  fixture.select(2)
  fixture.move(40000)
  for (let n = 10; n < 170; n += 5) {
    fixture.options.host.show(n)
    fixture.settle()
    assert.ok(fixture.turns().has(1))
    assert.ok(fixture.turns().has(2))
    assert.ok(fixture.turns().size <= 10)
  }
  fixture.select()
  fixture.doc.activeElement = null
  fixture.move(90000)
  for (let n = 15; n <= 45; n += 5) fixture.options.host.show(n)
  assert.ok(!fixture.turns().has(1) && !fixture.turns().has(2))
  fixture.close()
})

test('anchor capture avoids a full stack lookup only for a usable foreground chat row', () => {
  const area = { top: 12, left: 0, right: 400, bottom: 750 }
  const scroller = { scrollTop: 79, getBoundingClientRect: () => area }
  function row(key, kind = 'user') {
    return {
      dataset: { chatAnchorKey: key, chatFlowKind: kind },
      closest() { return this },
      getBoundingClientRect: () => ({ top: 7 }),
    }
  }
  const chat = row('message')
  const overlay = row('other')
  const process = row('fold', 'turn-process')
  const list = { getBoundingClientRect: () => area, contains: el => el !== overlay }
  let calls = 0
  const document = { elementsFromPoint(x, y) {
    calls++
    assert.equal(x, 200)
    assert.equal(y, 13)
    return [overlay, process, chat]
  } }
  const view = runInNewContext(
    part('var ChatViewport=class{', 'function useChatViewport(') + 'new ChatViewport()',
    { createFlowMotion: () => ({}), document })
  view.elements = { list, scroller }
  for (const hit of [chat, overlay, process, null, undefined]) {
    document.elementFromPoint = hit === undefined ? undefined : () => hit
    const before = calls
    assert.deepEqual({ ...view.capturePosition() }, { anchorKey: 'message', anchorTop: -5, scrollTop: 79 })
    assert.equal(calls - before, hit === chat ? 0 : 1)
  }
})

test('fast movement mounts real content immediately, then fills the stationary viewport through both edges', () => {
  const fixture = mount(history(1, 175))
  fixture.move(0)
  for (const top of [12000, 27400, 55250, 31100, 10200]) {
    fixture.scroll(top)
    assert.ok(fixture.visible().some(r => !r.gap), 'no blank viewport while moving')
  }
  fixture.settle()
  assert.ok(fixture.visible().every(r => !r.gap))
  fixture.scroll(0)
  assert.ok(fixture.turns().has(1), 'manual loading must see the first row synchronously')
  fixture.close()
})

test('an expanded control pins its turn only while it remains open', () => {
  const fixture = mount(history(1, 150))
  fixture.move(0)
  fixture.expand(1)
  fixture.move(30000)
  for (const n of [20, 45, 80]) fixture.options.host.show(n)
  assert.ok(fixture.turns().has(1))
  fixture.expand(undefined)
  for (const n of [105, 120, 135]) fixture.options.host.show(n)
  assert.ok(!fixture.turns().has(1))
  fixture.close()
})
