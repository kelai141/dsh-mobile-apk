import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { conversationPartialStop as patch } from '../data/conversation-partial-stop.mjs'
import { historyPageBudget } from '../data/history-page-budget.mjs'
import { versionedFixture } from './lib/fixture.mjs'

function part(text, start, finish) {
  const first = text.indexOf(start)
  const last = text.indexOf(finish, first)
  assert.ok(first >= 0 && last > first)
  return text.slice(first, last)
}

const raw = readFileSync(versionedFixture('dsh-client-ui-conversation', 'lib', 'client.js'), 'utf8')
const source = patch.apply(raw)
const pager = historyPageBudget.apply(readFileSync(versionedFixture('dsh-api-session-controller', 'lib', 'index.js'), 'utf8'))
const paginate = runInNewContext(
  part(pager, 'const MESSAGE_TYPES =', '//#region lib/types/history/listener.js') + '\npaginate',
  { Buffer, SessionLogOffset: n => n, isAppendSurfaceEvent: e => e.surfaceOp === 'append' },
)
function client(bundle) {
  return runInNewContext(
    part(bundle, 'var MutableLocationDataSource=class', 'function isLocationBoundary(') +
    part(bundle, 'var StopSequence=class', 'const inject=') +
    ';({ ConversationNodeAssembler, ConversationLocationIndex, installStopShortcut })',
    { clearTimeout, setTimeout, performance },
  )
}
const live = client(source)

function history(count, turn = 2) {
  const events = []
  const add = (type, data) => events.push({ type, data, time: 1, seq: events.length, surfaceOp: 'append' })
  add('turn/start', { turn: 1 })
  add('turn/end', { turn: 1 })
  add('turn/start', { turn })
  for (let step = 1; step <= count; step++) add('assistant/message', { turn, step, message: { content: [] } })
  const page = (before, cursor = events.length - 1) => paginate(events, before, 500, cursor, { minTurns: 2, minMessages: 50 })
  return { add, page, events }
}
function openTurn(page, api = live) {
  const locationIndex = new api.ConversationLocationIndex()
  const entries = page.events.map(event => ({ type: 'event', event }))
  locationIndex.rebuild(entries)
  return api.ConversationNodeAssembler.prototype.openTurn.call({
    locationIndex, hasMore: page.hasMore, inputs: new Map(entries.map(entry => [entry.event.seq, entry])),
  })
}

test('the unmodified RC loses the current turn at the cap, the client recovers without extending the page', () => {
  const old = client(raw)
  for (const count of [499, 500, 501, 5000]) {
    const { page, events, add } = history(count)
    const cursor = events.length - 1
    const opening = page()
    assert.equal(openTurn(opening, old), count < 500 ? 2 : undefined)
    assert.equal(openTurn(opening), 2)
    if (count >= 500) {
      assert.equal(opening.events.length, 500)
      assert.equal(openTurn({ ...opening, hasMore: false }), undefined)
      const older = page(opening.events[0].seq)
      assert.equal(older.events.at(-1).seq + 1, opening.events[0].seq)
      assert.equal(openTurn({ ...older, events: [...older.events, ...opening.events] }), 2)
    }
    add('turn/end', { turn: 2 })
    assert.equal(openTurn(page()), undefined)
    assert.equal(openTurn(page(undefined, cursor)), 2)
  }
})

test('partial, ambiguous and stale inputs never suffice to cancel', () => {
  assert.equal(patch.check(source), true)
  assert.equal(patch.apply(source), source)
  assert.throws(() => patch.apply(source.replace('this.inputs.size>=500', 'true')))
  assert.throws(() => patch.apply(raw.replace('!session.running', 'false')))
  const partial = history(500).page()
  assert.equal(openTurn({ ...partial, events: partial.events.slice(1) }), undefined)
  partial.events[0].data.turn = 1
  assert.equal(openTurn(partial), undefined)
  assert.equal(openTurn(history(501, 0).page()), undefined)
})

test('two Escapes still require the same running turn, binding and region with no pending approval', () => {
  const watchers = new Set()
  const store = getSnapshot => ({ getSnapshot, subscribe: fn => { watchers.add(fn); return () => watchers.delete(fn) } })
  let running = true, pending = false, turn = openTurn(history(501).page())
  const session = store(() => ({ running, removed: false, subagent: null }))
  let binding = { session }
  const region = {}
  const occurrence = { dataset: { conversationSession: 'test' }, contains: el => el === region }
  const target = { closest: selector => selector === '[data-conversation-session]' ? occurrence
    : selector === '[data-conversation-region]' ? region : null }
  const stops = []
  let fire
  const dispose = live.installStopShortcut(
    { stopSequenceMs: 5000, observeFixedInput(fn) { fire = fn; return () => {} } },
    { binding: () => binding }, () => store(() => turn),
    { pendingInteractions: store(() => new Map(pending ? [['test', {}]] : [])) },
    id => stops.push(id),
  )
  const press = () => fire({ gesture: { code: 'Escape' }, context: { modal: null, target }, consume() {} })
  const refresh = () => { for (const fn of [...watchers]) fn() }
  try {
    running = false; press(); press()
    running = true; pending = true; press(); press()
    pending = false; press()
    binding = { session }; refresh(); press()
    turn = openTurn(history(501, 3).page()); refresh(); press()
    assert.deepEqual(stops, [])
    press()
    assert.deepEqual(stops, ['test'])
  } finally { dispose() }
  assert.equal(watchers.size, 0)
})
