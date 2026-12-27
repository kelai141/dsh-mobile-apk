import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { chatNavigationReuse as patch } from '../data/chat-navigation-reuse.mjs'
import { chatTailMetrics } from '../data/chat-tail-metrics.mjs'
import { patchReasoningUi } from '../data/reasoning-envelope-1304.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const source = readFileSync(versionedFixture('dsh-client-ui-chat', 'lib', 'client.js'), 'utf8')
const patched = patch.apply(source)

// Use the shipped builder, node store, location, navigation and legacy indices.
// Only the subscriber dispatcher and the incoming conversation data are fixtures.
function mount(bundle) {
  function part(from, to) {
    const start = bundle.indexOf(from)
    const end = bundle.indexOf(to, start)
    assert.ok(start >= 0 && end > start, from)
    return bundle.slice(start, end)
  }
  const Builder = runInNewContext(
    part('const DEPTH=', 'function markdownLabels(') +
    part('function locationCoordinates(', 'function chatNode(') +
    part('function isVisibleChatNode(', 'const chatViewDefinition=') +
    'ChatSnapshotBuilder', {
      _deepseek_ai_dsh_client_store: { notifySubscribers(listeners) { for (const listener of listeners) listener() } },
    })
  return new Builder()
}
function timeline(order, step = 0) {
  const turns = new Map(order.map(turn => [turn, {
    turn, start: { seq: turn * 10, time: turn * 1000 }, status: 'running', steps: new Map(),
  }]))
  const tail = turns.get(order.at(-1))
  if (step && tail) tail.steps.set(step, { step, start: { seq: tail.start.seq + step, time: tail.start.time + step } })
  return { turnOrder: order, turns }
}
function user(t, turn, key = 'u' + turn) {
  const seq = turn * 10 + 1
  return {
    key, kind: 'user', anchorSeq: seq, visibility: 'visible', groupTree: 'input',
    data: { seq, content: [{ type: 'text', text: 'Question ' + turn }] },
    location: { kind: 'turn', turn: t.turns.get(turn) },
  }
}
function reply(t, turn, step = 0, text = 'Answer ' + turn) {
  const point = t.turns.get(turn)
  return {
    key: 'a' + turn, kind: 'assistant-step', anchorSeq: turn * 10 + 2,
    visibility: 'visible', groupTree: 'process',
    data: { turn, step, status: 'running', blocks: [{ kind: 'text', text }] },
    location: step ? { kind: 'step', turn: point, step: point.steps.get(step) } : { kind: 'turn', turn: point },
  }
}

function measure(builder) {
  const counts = { reads: 0, rebuilds: 0, touches: 0, updates: [] }
  const { navigation, locations } = builder
  let inNavigation = false
  for (const name of ['rebuild', 'touch', 'reconcileTurns']) {
    const fn = navigation[name]
    if (!fn) continue
    navigation[name] = function (...args) {
      if (name === 'rebuild') counts.rebuilds++
      if (name === 'touch') counts.touches++
      inNavigation = true
      try { return fn.apply(this, args) } finally { inNavigation = false }
    }
  }
  const read = locations.getTurn
  locations.getTurn = function (turn) {
    if (inNavigation) counts.reads++
    return read.call(this, turn)
  }
  return counts
}

function comparePair() {
  const before = mount(source)
  const after = mount(patched)
  const counts = [before, after].map(measure)
  function run(input, operation = 'apply') {
    const views = [before, after].map(builder => {
      const previous = builder.navigation.items()
      const snapshot = builder[operation](input)
      builder.publish()
      const { order, navigation, locations, legacy } = snapshot
      for (const item of navigation.items()) assert.equal(navigation.byTurn.get(item.turn), item)
      return structuredClone({
        order, items: navigation.items(), byTurn: navigation.byTurn,
        sameList: previous === navigation.items(),
        retained: navigation.items().map(item => previous.includes(item)),
        turns: locations.turns, steps: locations.steps, positions: locations.positions,
        changedTurnOrders: builder.groupInput().changedTurnOrders, legacy,
      })
    })
    assert.deepEqual(views[1], views[0])
  }
  return { before, after, counts, run }
}

test('step boundaries read only affected turns and retain both the array and untouched item identities', () => {
  const order = Array.from({ length: 500 }, (_, i) => i + 1)
  const first = timeline(order)
  const nodes = order.flatMap(turn => [user(first, turn), reply(first, turn)])
  const scenarios = [source, patched].map(bundle => {
    const builder = mount(bundle)
    builder.replace({ nodes, timeline: first })
    builder.publish()
    const counts = measure(builder)
    for (const node of nodes) {
      builder.store.source(node.key).subscribe(() => counts.updates.push(node.key))
    }
    const items = builder.navigation.items()
    const byTurn = builder.navigation.byTurn
    const turn = order.at(-1)
    for (let step = 1; step <= 14; step++) {
      const next = timeline(step % 2 ? order : [...order], step)
      builder.apply({ upserts: [user(next, turn), reply(next, turn, step)], timeline: next, changedTurns: [turn] })
      builder.publish()
      assert.equal(builder.navigation.items(), items)
      if (bundle === patched) assert.equal(builder.navigation.byTurn, byTurn)
      assert.equal(builder.navigation.byTurn.get(turn), items.at(-1))
      assert.deepEqual([...builder.locations.getStep(turn, step)], ['a' + turn])
    }
    return counts
  })
  const [original, optimized] = scenarios
  assert.equal(original.rebuilds, 14)
  assert.equal(original.reads, 14 * order.length)
  assert.equal(optimized.rebuilds, 0)
  assert.equal(optimized.reads, 14)
  assert.deepEqual(optimized.updates, original.updates)
  assert.equal(optimized.updates.length, 28)
})

test('stable order handles first and last visible nodes, moves, preview changes and unloaded turns', () => {
  const { before, after, counts, run } = comparePair()
  const order = [1, 2, 3, 4]
  const t = timeline(order)
  const nodes = [user(t, 1), reply(t, 1), user(t, 2), reply(t, 2), user(t, 3)]
  run({ nodes, timeline: t }, 'replace')
  const update = (...upserts) => run({ upserts, timeline: t })
  update({ ...reply(t, 4), key: 'a2' })
  update({ ...user(t, 2), visibility: 'hidden' })
  update(user(t, 4))
  update({ ...user(t, 4), visibility: 'hidden' }, { ...reply(t, 4), key: 'a2', visibility: 'hidden' })
  update({ ...user(t, 2), anchorSeq: 5 }, { ...reply(t, 2, 0, 'edited'), key: 'a2' })
  update({ ...user(t, 3), location: { kind: 'outside' } })
  update(user(timeline([5]), 5))
  update(user(t, 1), reply(t, 1, 0, 'streamed'))
  run({ timeline: timeline([...order]), upserts: [reply(t, 1, 0, 'new text')], changedTurns: [1] })
  assert.equal(counts[1].rebuilds, 1)
  assert.equal(counts[1].touches, counts[0].touches)
  assert.equal(counts[1].touches, 1)
  assert.equal(after.navigation.byTurn.has(5), false)
  assert.equal(after.navigation.byTurn.get(1).response, before.navigation.byTurn.get(1).response)
})

test('a changed order or replay always rebuilds the full navigation', () => {
  const { counts, run } = comparePair()
  const t = timeline([1, 2, 3])
  const nodes = t.turnOrder.map(turn => user(t, turn))
  run({ nodes, timeline: t }, 'replace')
  for (const order of [[2, 1, 3], [2, 1], [2, 1, 4], [2, 1, 3]]) {
    run({ timeline: timeline(order), upserts: [] })
  }
  run({ nodes: [user(t, 1)], timeline: t }, 'replace')
  assert.equal(counts[0].rebuilds, 6)
  assert.equal(counts[1].rebuilds, 6)
})

test('composes with other chat changes and refuses duplicate, partial and drifted inputs', () => {
  assert.equal(patch.check(source), false)
  assert.equal(patch.check(patched), true)
  assert.equal(patch.apply(patched), patched)
  for (const transform of [patchReasoningUi, chatTailMetrics.apply]) {
    assert.equal(patch.apply(transform(source)), transform(patched))
  }
  for (const changed of [
    source + source,
    source.replace('if(structural||input.timeline!==this.timeline)', 'if(structural)'),
    source.replace('if(!positions.has(key)&&position.turn!==void 0)', 'if(!positions.has(key))'),
    source.replace('left.anchorKey===right.anchorKey&&left.prompt', 'left.prompt'),
    patched.replace('const dirty=turnsOf(upserts)', 'const dirty=turnsOf(contentOnly)'),
    patched.replace('if(edits.size===0)return;', 'return;'),
  ]) {
    assert.equal(patch.check(changed), false)
    assert.throws(() => patch.apply(changed), /chat-navigation-reuse/)
  }
})
