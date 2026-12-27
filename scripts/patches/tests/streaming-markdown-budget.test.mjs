import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { streamingMarkdownBudget as patch } from '../data/streaming-markdown-budget.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const source = readFileSync(versionedFixture('dsh-client-ui-primitives', 'lib', 'client.js'), 'utf8')
const patched = patch.apply(source)

function part(bundle, start, end) {
  const a = bundle.indexOf(start), b = bundle.indexOf(end, a)
  assert.ok(a >= 0 && b > a, start)
  return bundle.slice(a, b)
}

// Use the published GFM parser and incremental state machine. Only the DOM
// entity decoder, React commit loop, clock and leaf element creation are fakes.
const parser = runInNewContext(
  part(source, 'var __create=Object.create', 'var __copyProps=') +
  'const require_rolldown_runtime={n:__exportAll};' +
  part(source, 'const UNSTABLE_TAIL_BLOCKS=', 'const DIFF_FENCE_LANGUAGES=') +
  ';({IncrementalMarkdownParser,parseGfm,parseGfmWithMath})',
  { document: { compatMode: 'CSS1Compat', createElement: () => ({ set innerHTML(v) { this.textContent = v } }) } },
)

function mount(bundle) {
  const timers = new Map()
  let now = 1, seq = 0, slot = 0, render, props, tree, cleanup
  let parsed = 0, calls = 0, settledSource
  const hooks = []
  const changed = (a, b) => !a || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]))
  const react = {
    memo: component => component,
    useRef(initial) { return hooks[slot++] ??= { current: initial } },
    useMemo(factory, deps) {
      const i = slot++
      if (changed(hooks[i]?.deps, deps)) hooks[i] = { deps, value: factory() }
      return hooks[i].value
    },
    useReducer(reducer, initial) {
      const i = slot++
      hooks[i] ??= initial
      return [hooks[i], () => { hooks[i] = reducer(hooks[i]); render() }]
    },
    useEffect(start, deps) {
      const i = slot++
      if (!changed(hooks[i], deps)) return
      cleanup?.()
      cleanup = start()
      hooks[i] = deps
    },
  }
  const Markdown = runInNewContext(
    part(bundle, 'var StreamingRenderer=class', 'var WebBlock_module_css_default') + ';MarkdownText',
    {
      react, react_jsx_runtime: { jsx: (_, value) => value },
      performance: { now: () => now },
      setTimeout(fn, delta) { timers.set(++seq, { fn, due: now + delta }); return seq },
      clearTimeout: id => timers.delete(id),
      clsx: () => '', MarkdownText_module_css_default: {},
      IncrementalMarkdownParser: parser.IncrementalMarkdownParser,
      parseGfm(text) { calls++; parsed += text.length; return parser.parseGfm(text) },
      renderSettled(text, labels, mentions, images, omitHtml, textInteractionSource) {
        settledSource = textInteractionSource
        return parser.parseGfmWithMath(text).children
      },
      createReferenceTargets: () => ({ definitions: new Map(), footnotes: new Map() }),
      collectReferenceTargets: () => {},
      renderBlocks: blocks => blocks.map(b => b.node),
      renderFootnoteSection: () => null,
    },
  )
  render = () => { slot = 0; tree = Markdown(props) }
  const labels = {}
  return {
    show(text, streaming = true, options = {}) {
      props = { text, streaming, labels, ...options }
      render()
      assert.ok(timers.size <= 1)
      return tree.children
    },
    advance(delta) {
      now += delta
      for (const [id, value] of [...timers]) {
        if (value.due > now) continue
        timers.delete(id)
        value.fn()
      }
    },
    get stats() { return { parsed, calls, timers: timers.size } },
    get children() { return tree.children },
    get source() { return { attr: tree['data-text-interaction-source'], settledSource } },
    unmount() { cleanup?.() },
  }
}

test('patch repeats without a second timer and rejects an incomplete or drifted parser', () => {
  assert.equal(patch.apply(patched), patched)
  assert.ok(patch.check(patched))
  assert.equal(patch.check(source), false)
  for (const broken of [
    source.replace('this.parser.update(text)', 'this.parser.replay(text)'),
    source + 'render(text){if(text===this.lastText)return this.lastRendered;',
    patched.replace('this.nextFrame=active>=', 'this.nextFrame=lost>='),
  ]) assert.throws(() => patch.apply(broken))
})

test('rapid appends to one heavy block show the last version at a fixed deadline', () => {
  const m = mount(patched)
  const large = 'a'.repeat(2048)
  const first = m.show(large)
  for (let i = 1; i <= 63; i++) {
    m.advance(1)
    assert.equal(m.show(large + 'b'.repeat(i)), first)
  }
  assert.deepEqual(m.stats, { parsed: 2048, calls: 1, timers: 1 })
  m.advance(1)
  assert.equal(m.stats.timers, 0)
  assert.equal(m.children[0].children[0].value, large + 'b'.repeat(63))
})

test('rewriting or retracting a queued suffix bypasses the deadline and resets append detection', () => {
  for (const size of [2048, 8192]) {
    const m = mount(patched)
    const prefix = 'a'.repeat(size)
    const first = m.show(prefix)
    assert.equal(m.show(prefix + 'abcdef'), first)
    m.advance(3)
    assert.equal(m.show(prefix + 'XY')[0].children[0].value, prefix + 'XY')
    assert.equal(m.stats.timers, 0)
    const second = m.children
    assert.equal(m.show(prefix + 'XYZ123'), second)
    assert.equal(m.show(prefix + 'XYZ')[0].children[0].value, prefix + 'XYZ')
    assert.equal(m.stats.timers, 0)
    const third = m.children
    assert.equal(m.show(prefix + 'XYZ456'), third)
    assert.equal(m.show(prefix + 'XYZ'), third)
    assert.equal(m.stats.timers, 0)
    assert.equal(m.show(prefix + 'XYZ7'), third)
    m.advance(120)
    assert.equal(m.children[0].children[0].value, prefix + 'XYZ7')
    assert.equal(m.stats.timers, 0)
  }
})

test('only the active tail counts, including lists and tables with no stable prefix', () => {
  for (const content of [
    '- item **emphasis**\n'.repeat(180),
    '| a | b |\n| - | - |\n' + '| 1 | 2 |\n'.repeat(220),
    '长段'.repeat(1100),
  ]) {
    const m = mount(patched)
    m.show(content)
    const n = m.stats.calls
    for (let i = 1; i <= 12; i++) m.show(content + 'x'.repeat(i))
    assert.equal(m.stats.calls, n, content.slice(0, 12))
    m.advance(120)
    const original = mount(source)
    const final = content + 'x'.repeat(12)
    original.show(content)
    assert.deepEqual([...m.children], [...original.show(final)])
    assert.equal(m.stats.timers, 0)
  }
  const m = mount(patched)
  const paragraphs = 'ordinary paragraph\n\n'.repeat(200)
  m.show(paragraphs)
  m.show(paragraphs + 'short')
  assert.equal(m.stats.calls, 2)
  assert.equal(m.stats.timers, 0)
})

test('settle, nonappend replacement, localization and unmount do not replay an old tail', () => {
  const m = mount(patched)
  const long = 'a'.repeat(8192)
  m.show(long)
  m.show(long + '1')
  assert.equal(m.stats.timers, 1)
  m.advance(100)
  assert.equal(m.stats.calls, 1)
  const final = long + '2\n\n$y=x$'
  assert.deepEqual(m.show(final, false), mount(source).show(final, false))
  assert.equal(m.stats.timers, 0)
  m.show(long)
  m.show(long + ' delayed')
  assert.equal(m.show('other session')[0].children[0].value, 'other session')
  assert.equal(m.stats.timers, 0)
  m.show(long)
  m.show(long + '1')
  m.show(long + '2', true, { labels: { copy: '复制' } })
  assert.equal(m.children[0].children[0].value, long + '2')
  assert.equal(m.stats.timers, 0)
  m.show(long)
  m.show(long + '3')
  m.unmount()
  const before = m.stats
  m.advance(500)
  assert.deepEqual(m.stats, before)
  assert.equal(m.stats.timers, 0)
  assert.ok(patched.includes('copyKatexAsTex(event.nativeEvent,event.currentTarget)'))
})

test('settling a queued tail forwards quote-source ownership, even for a props-only change', () => {
  const m = mount(patched)
  const text = 'important '.repeat(1000)
  m.show(text)
  m.show(text + 'final')
  assert.equal(m.stats.timers, 1)
  m.show(text + 'final', false, { textInteractionSource: true })
  assert.equal(m.stats.timers, 0)
  assert.deepEqual(m.source, { attr: '', settledSource: true })
  m.show(text + 'final', false, { textInteractionSource: false })
  m.advance(125)
  assert.deepEqual(m.source, { attr: undefined, settledSource: false })
})

test('already incremental open code fences and short messages stay immediate', () => {
  const m = mount(patched)
  const code = '~~~js\n' + 'let v = 1;\n'.repeat(320)
  m.show(code)
  m.show(code + 'const tail = 2;')
  assert.ok(m.children[0].value.endsWith('const tail = 2;'))
  assert.equal(m.stats.timers, 0)
  const short = mount(patched)
  for (const text of ['x', 'xy', 'xyz']) assert.equal(short.show(text)[0].children[0].value, text)
  assert.equal(short.stats.calls, 3)
})

test('a 16 KiB stream keeps the final upstream tree and bounds total parser input', () => {
  for (const gap of [8, 16]) {
    const before = mount(source)
    const after = mount(patched)
    let text = ''
    for (let i = 0; i < 256; i++) {
      text += 'a'.repeat(64)
      for (const renderer of [before, after]) {
        renderer.show(text)
        renderer.advance(gap)
      }
    }
    before.advance(121)
    after.advance(121)
    assert.equal(after.stats.timers, 0)
    // The renderers live in separate VM realms. Compare their parser nodes in local arrays.
    assert.deepEqual([...after.children], [...before.children])
    assert.ok(after.stats.parsed * 4 < before.stats.parsed, 'large tail re-parsed too often')
    assert.deepEqual([...after.show(text, false)], [...before.show(text, false)])
    for (const renderer of [before, after]) renderer.unmount()
  }
})
