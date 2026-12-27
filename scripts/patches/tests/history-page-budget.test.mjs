import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { historyPageBudget as patch } from '../data/history-page-budget.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const source = readFileSync(versionedFixture('dsh-api-session-controller', 'lib', 'index.js'), 'utf8')
const patched = patch.apply(source)
const window = { maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }

// Execute the shipped validator, pager, wire conversion and observation reader.
// Only the branded number constructors and append predicate are external imports.
function controller(bundle) {
  function part(from, until) {
    const start = bundle.indexOf(from)
    const end = bundle.indexOf(until, start)
    assert.ok(start >= 0 && end > start, from)
    return bundle.slice(start, end)
  }
  const code = [
    part('const MESSAGE_TYPES =', '//#region lib/types/history/listener.js'),
    part('function history(observation, request)', '//#region lib/types/state/listener.js'),
    '({ history, projections, resolveHistoryRequest })',
  ].join('\n')
  return runInNewContext(code, {
    Buffer,
    RemoteError: class extends Error {},
    SessionSeq: value => value,
    SessionLogOffset: value => value,
    isAppendSurfaceEvent: event => event.surfaceOp === 'append',
  })
}

const old = controller(source)
const current = controller(patched)
function log() {
  const events = []
  const add = (type, data = {}, meta = {}) => {
    if (['user/message', 'assistant/message', 'tool/result'].includes(type)) meta = { surfaceOp: 'append', ...meta }
    events.push({ type, seq: events.length, time: 1, data, ...meta })
  }
  function toolBatch(turn, step, count) {
    const ids = Array.from({ length: count }, (_, i) => 'call-' + step + '-' + i)
    add('assistant/message', { turn, step, message: { content: ids.map(id => ({ type: 'tool-call', id })) } })
    for (const callId of ids) add('tool/call', { turn, step, callId })
    for (const callId of [...ids].reverse()) add('tool/result', { turn, step, message: { source: { callId } } })
  }
  const observe = () => ({
    events, cursor: events.length - 1,
    projections: { asOfSeq: events.length - 1, values: { revision: 3 } },
  })
  return { events, add, toolBatch, observe }
}

function page(api, observation, request = window) {
  return api.history(observation, api.resolveHistoryRequest(request))
}

function replay(fixture, request = window, onOpen = () => {}) {
  const opening = fixture.observe()
  const throughSeq = request.throughSeq ?? opening.cursor
  let beforeSeq = Math.min(request.beforeSeq ?? throughSeq + 1, throughSeq + 1)
  const end = beforeSeq
  const pages = []
  do {
    const next = page(current, fixture.observe(), { ...request, throughSeq, beforeSeq })
    assert.equal(next.cursor, throughSeq)
    assert.ok(next.records.length > 0 || beforeSeq === 0)
    const first = beforeSeq - next.records.length
    for (const [offset, record] of next.records.entries()) {
      assert.equal(record.type, 'event')
      assert.equal(record.event, fixture.events[first + offset], 'entries remain ordered and unmodified')
    }
    assert.equal(next.hasMore, first > 0)
    pages.push(next)
    if (pages.length === 1) onOpen()
    beforeSeq = first
  } while (beforeSeq > 0)
  assert.equal(pages.reduce((n, item) => n + item.records.length, 0), end)
  return pages
}

test('real controller anchors apply exactly once and reject drift or partial patches', () => {
  assert.equal(patch.check(source), false)
  assert.equal(patch.check(patched), true)
  assert.equal(patch.apply(patched), patched)
  const anchor = 'function paginate(events, beforeSeq, maxMessages, throughSeq, turnWindow) {'
  assert.throws(() => patch.apply(source.replace(anchor, '')), /anchor mismatch/)
  assert.throws(() => patch.apply(source + anchor), /anchor mismatch/)
  for (const input of [source, patched]) {
    const drifted = input.replaceAll('MESSAGE_TYPES', 'MESSAGE_TYPES$1')
    assert.notEqual(drifted, input)
    assert.equal(patch.check(drifted), false)
    assert.throws(() => patch.apply(drifted), /bindings drift|partial patch/)
  }
  const partial = patched.replace(/dshMobileHistoryCut\(events, cut, end[^)]*\)/, 'cut')
  assert.equal(patch.check(partial), false)
  assert.throws(() => patch.apply(partial), /partial patch/)
  assert.equal(patched.slice(patched.indexOf('function entryFor(')), source.slice(source.indexOf('function entryFor(')))
})

test('ordinary turns, jumps, exact cuts, empty pages and validation retain upstream semantics', () => {
  const fixture = log()
  assert.equal(JSON.stringify(page(current, fixture.observe())), JSON.stringify(page(old, fixture.observe())))
  for (let turn = 0; turn < 120; turn++) {
    for (const type of ['turn/start', 'user/message', 'assistant/message', 'turn/end']) fixture.add(type, { turn })
  }
  const observation = fixture.observe()
  for (const request of [
    window, {}, { ...window, beforeSeq: 0 }, { ...window, throughSeq: -1 },
    { ...window, turnWindow: { minMessages: 200, minTurns: 2 } },
    { ...window, beforeSeq: 120, throughSeq: 98 },
    { maxMessages: 3, turnWindow: { minMessages: 2, minTurns: 3 } },
  ]) assert.equal(JSON.stringify(page(current, observation, request)), JSON.stringify(page(old, observation, request)))
  assert.equal(current.projections(observation).values, observation.projections.values)
  assert.throws(() => page(current, observation, { ...window, throughSeq: observation.cursor + 1 }))
  assert.throws(() => page(current, observation, { ...window, maxMessages: 0 }))
})

test('a pinned running turn keeps its start and remains stoppable across both soft limits', () => {
  const bundle = readFileSync(versionedFixture('dsh-client-ui-conversation', 'lib', 'client.js'), 'utf8')
  const { ConversationLocationIndex, ConversationNodeAssembler } = runInNewContext(
    bundle.slice(bundle.indexOf('var MutableLocationDataSource=class'), bundle.indexOf('function isLocationBoundary(')) +
    ';({ConversationLocationIndex, ConversationNodeAssembler})',
  )
  for (const budget of ['bytes', 'records']) {
    const fixture = log()
    fixture.add('turn/start', { turn: 1 })
    fixture.add('turn/end', { turn: 1 })
    fixture.add('turn/start', { turn: 2 })
    fixture.add('user/message', { turn: 2 })
    fixture.add('step/start', { turn: 2, step: 1 })
    fixture.toolBatch(2, 1, budget === 'records' ? 520 : 1)
    if (budget === 'bytes') fixture.events.at(-1).data.message.content = [{ type: 'text', text: 'x'.repeat(530_000) }]
    fixture.add('step/end', { turn: 2, step: 1 })
    fixture.add('step/start', { turn: 2, step: 2 })
    fixture.toolBatch(2, 2, 1)
    const throughSeq = fixture.observe().cursor
    const opening = page(current, fixture.observe())
    fixture.add('turn/end', { turn: 2 })
    const pages = replay(fixture, { ...window, throughSeq })
    assert.deepEqual(pages[0], opening)
    assert.equal(opening.records[0].event.seq, 2)
    assert.equal(pages.length, 2)
    const locationIndex = new ConversationLocationIndex()
    locationIndex.rebuild(opening.records)
    assert.equal(ConversationNodeAssembler.prototype.openTurn.call({ locationIndex }), 2)
    assert.ok(page(current, fixture.observe()).records[0].event.seq > 2, 'closed turns can split again')
  }
})

test('no start marker or a prepend ending mid-turn still allows message cuts', () => {
  for (const prepend of [false, true]) {
    const fixture = log()
    if (prepend) fixture.add('turn/start', { turn: 1 })
    fixture.add('user/message', { turn: 1 })
    for (let i = 0; i < 1100; i++) fixture.add('hook/result')
    fixture.add('assistant/message', { turn: 1 })
    const beforeSeq = fixture.events.length
    if (prepend) fixture.add('turn/end', { turn: 1 })
    const pages = replay(fixture, { ...window, beforeSeq })
    assert.equal(pages[0].records.length, 1)
    assert.equal(pages.length, 2)
  }
})

test('ten thousand tool events do not monopolize the opening frame or change the pinned replay', () => {
  const fixture = log()
  fixture.add('turn/start')
  fixture.add('user/message')
  for (let i = 0; i < 10_000; i++) fixture.add('tool/result', { text: 'k'.repeat(128) })
  fixture.add('assistant/message')
  fixture.add('turn/end')
  const observation = fixture.observe()
  assert.equal(page(old, observation).records.length, 10_004)
  assert.equal(page(current, observation, { maxMessages: 500 }).records.length, 10_004)
  const initial = page(current, observation)
  assert.equal(initial.records.length, 2)
  assert.equal(initial.cursor, 10_003)
  assert.equal(initial.hasMore, true)
  const pages = replay(fixture, window, () => fixture.add('turn/start'))
  assert.equal(pages.length, 2)
  assert.equal(pages[0].cursor, initial.cursor)
  assert.equal(pages[0].records[0].event, initial.records[0].event)
  assert.equal(pages[1].records.length, 10_002)
  assert.equal(page(current, fixture.observe()).cursor, 10_004)
})

test('parallel tool calls and out-of-order results stay with their assistant across a page cut', () => {
  const fixture = log()
  fixture.add('turn/start')
  fixture.add('user/message')
  fixture.toolBatch(1, 1, 300)
  fixture.toolBatch(1, 2, 300)
  fixture.add('assistant/message')
  fixture.add('turn/end')
  const pages = replay(fixture)
  assert.equal(pages.length, 2)
  for (const [index, part] of pages.entries()) {
    assert.ok(part.records.length <= 1024)
    const batch = part.records.filter(({ event }) => event.data.step === 2 - index)
    assert.equal(batch.length, 601)
    assert.equal(batch[0].event.type, 'assistant/message')
    assert.equal(batch.at(-1).event.type, 'tool/result')
  }
})

test('an indivisible oversized group can advance and transitive sources cannot be separated', () => {
  const fixture = log()
  fixture.add('turn/start')
  fixture.add('user/message')
  fixture.toolBatch(1, 1, 700)
  fixture.add('turn/end')
  const pages = replay(fixture)
  assert.equal(pages[0].records.length, 1402)
  assert.equal(pages[0].records[0].event.seq, 2)
  assert.equal(pages[1].records.length, 2)
  const linked = log()
  linked.add('turn/start')
  linked.add('user/message')
  for (let i = 0; i < 1100; i++) linked.add('hook/result')
  linked.add('user/message', {}, { sourceEventSeqs: [1] })
  linked.add('user/message', {}, { sourceEventSeqs: [1102] })
  assert.equal(replay(linked).length, 1)
})

test('the UTF-8 records budget prefers whole turns and preserves the projection cursor', () => {
  const fixture = log()
  for (let turn = 0; turn < 5; turn++) {
    fixture.add('turn/start', { turn })
    fixture.add('user/message', { turn })
    fixture.add('assistant/message', { turn, text: '中'.repeat(60_000) })
    fixture.add('turn/end', { turn })
  }
  const pages = replay(fixture)
  assert.deepEqual(pages.map(item => item.records.length), [8, 8, 4])
  for (const part of pages) {
    assert.equal(part.records[0].event.type, 'turn/start')
    assert.equal(part.cursor, fixture.observe().projections.asOfSeq)
    assert.ok(Buffer.byteLength(JSON.stringify(part.records)) <= 512 * 1024)
  }
})
