import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { chatTailMetrics as patch } from '../data/chat-tail-metrics.mjs'
import { patchReasoningUi } from '../data/reasoning-envelope-1304.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const source = readFileSync(versionedFixture('dsh-client-ui-chat', 'lib', 'client.js'), 'utf8')
const patched = patch.apply(source)

// Run the shipped viewport, reading state machine and scroll policy rather
// than a reimplementation. Supply only DOM geometry, fold state and a clock.
function mount(bundle, spacer = null, folding = false) {
  function part(from, to) {
    const start = bundle.indexOf(from)
    const end = bundle.indexOf(to, start)
    assert.ok(start >= 0 && end > start, from)
    return bundle.slice(start, end)
  }
  const { ChatReading, ChatViewport, ScrollFollow } = runInNewContext(
    part('function scrollMetrics(element){', 'function useScrollFollow(') +
    part('const SCROLL_SAMPLE_INTERVAL_MS=', 'function useChatReading(') +
    part('var ChatViewport=class{', 'function useChatViewport(') +
    '({ChatReading,ChatViewport,ScrollFollow})', {
      createFlowMotion: () => ({ foldActive: () => folding }),
      window: { setTimeout: () => 1, clearTimeout() {} },
    })
  const reads = { clientHeight: 0, scrollHeight: 0 }
  const scroller = {
    scrollTop: 0, content: 1000,
    get clientHeight() { reads.clientHeight++; return 200 },
    get scrollHeight() { reads.scrollHeight++; return this.content + (parseFloat(spacer?.style.height) || 0) },
    scrollTo(options) { this.target = options.top },
  }
  const viewport = new ChatViewport()
  viewport.elements = { scroller, spacer }
  viewport.turns = [{ turn: 240 }]
  viewport.capturePosition = () => ({ key: 'top' })
  viewport.readVisibleTurn = () => 1
  const reading = new ChatReading(viewport, { save() {} },
    { initialized: true, followingTail: true, activeTurn: 240 }, () => {}, new ScrollFollow(true, 24))
  return { scroller, reads, viewport, reading }
}

test('reuses geometry only within a single tail update, with or without an empty spacer', () => {
  for (const spacer of [null, { style: { height: '' } }]) {
    for (const bundle of [source, patched]) {
      const { scroller, reading, reads } = mount(bundle, spacer)
      for (let i = 0; i < 161; i++) {
        scroller.content++
        reading.onResize()
        assert.equal(scroller.scrollTop, scroller.content - 200)
      }
      const count = bundle === source ? 322 : 161
      assert.deepEqual(reads, { clientHeight: count, scrollHeight: count })
    }
  }
})

test('pending and scrolled-back readers keep their place until explicit follow', () => {
  const { scroller, viewport, reading } = mount(patched)
  reading.followTail()
  scroller.scrollTop = 123
  reading.onScroll(viewport.readScroll())
  scroller.content += 80
  reading.onResize()
  assert.equal(scroller.scrollTop, 123)
  reading.onScrollEnd()
  assert.equal(reading.followingTail, false)
  scroller.content += 80
  reading.onResize()
  assert.equal(scroller.scrollTop, 123)
  reading.followTail()
  assert.equal(scroller.scrollTop, 960)
})

test('reclaims and remeasures nonempty spacers unless a fold is in progress', () => {
  for (const folding of [false, true]) {
    const spacer = { style: { height: '80px' } }
    const { scroller, reading, viewport } = mount(patched, spacer, folding)
    reading.followTail()
    assert.equal(scroller.scrollTop, folding ? 880 : 800)
    assert.equal(spacer.style.height, folding ? '80px' : '')
    assert.equal(viewport.observation.landing.turn, 240)
  }
})

test('smooth navigation still animates and detached viewports do not read geometry', () => {
  const { scroller, reading, viewport, reads } = mount(patched)
  viewport.elements = null
  reading.followTail()
  assert.equal(reads.clientHeight, 0)
  viewport.elements = { scroller, spacer: null }
  reading.followTail('smooth')
  assert.equal(scroller.target, 800)
  assert.equal(scroller.scrollTop, 0)
})

test('is idempotent, composes with reasoning UI and rejects drift or partial patches', () => {
  assert.ok(!patch.check(source) && patch.check(patched))
  assert.equal(patch.apply(patched), patched)
  assert.equal(patch.apply(patchReasoningUi(source)), patchReasoningUi(patched))
  for (const changed of [source + source, source.replace('if(current===0||this.motion.foldActive()', 'if(!current||this.motion.foldActive()'),
    patched.replace('let current=metrics;', 'let current=null;')]) {
    assert.ok(!patch.check(changed))
    assert.throws(() => patch.apply(changed), /chat-tail-metrics/)
  }
})
