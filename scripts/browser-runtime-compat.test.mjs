import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { lowerBrowserRuntime as lower } from './lib/browser-runtime-compat.mjs'

const bundle = 'lib/client.js'

test('chat retains hidden ancestors, first match, list.item and native query semantics', () => {
  const src = '({id:"@deepseek-ai/dsh-client-ui-chat",factory:require=>{' +
    'const list=require();return [list.querySelectorAll(`[data-chat-anchor-key]:not([hidden]):not([hidden] *)`),' +
    'list.querySelector(`[data-chat-paging-anchor]:not(:empty):not([hidden]):not([hidden] *)`)]}})'
  const hidden = { closest: () => ({}) }
  const visible = { closest: () => null }
  const list = {
    querySelectorAll(selector) {
      if (selector.includes(':not([hidden] *)')) throw new SyntaxError('unsupported selector')
      assert.match(selector, /:not\(\[hidden\]\)$/)
      return [hidden, visible]
    },
  }
  assert.throws(() => runInNewContext(src).factory(() => list), SyntaxError)
  const out = lower(bundle, src)
  assert.equal(lower(bundle, out), out)
  const [rows, first] = runInNewContext(out).factory(() => list)
  assert.equal(rows.length, 1)
  assert.equal(rows.item(0), visible)
  assert.equal(rows.item(1), null)
  assert.equal(first, visible)
  const native = { querySelectorAll: () => list, querySelector: () => hidden }
  assert.deepEqual([...runInNewContext(out, { CSS: { supports: () => true } }).factory(() => native)], [list, hidden])
  assert.equal(lower('lib/index.js', src), src)
})

test('fullscreen right sidebar keeps native transitions, with no wait on legacy WebView', () => {
  const src = '"@deepseek-ai/dsh-client-ui-sidebar-right"; panelRef.current.getAnimations({subtree:true}).filter(a=>a.active)'
  const call = (source, current) => runInNewContext(source, { panelRef: { current } })
  assert.throws(() => call(src, {}), /getAnimations/)
  const out = lower(bundle, src)
  assert.equal(call(out, {}).length, 0)
  const active = { active: true }
  assert.deepEqual(call(out, { getAnimations: opts => opts.subtree ? [active, {}] : [] }), [active])
  assert.equal(lower(bundle, out), out)
})

test('actual subscriptions portal uses native hook when present, clamps and cleans up otherwise', () => {
  const src = readFileSync(new URL('../vendor/dsh-plugin-subscriptions/lib/client.js', import.meta.url), 'utf8')
  const out = lower(bundle, src)
  assert.notEqual(out, src)
  assert.equal(lower(bundle, out), out)
  const run = (text, primitives) => {
    const start = text.indexOf('const pos = (')
    const end = text.indexOf('(0, __deepseek_ai_dsh_client_ui_primitives.useDismissOnOutsidePointer)', start)
    assert.ok(start > 0 && end > start)
    const listeners = new Map()
    let position, dispose, disconnected = false
    const context = {
      __deepseek_ai_dsh_client_ui_primitives: primitives,
      open: true, rootRef: { current: { getBoundingClientRect: () => ({ left: 327, top: 640, bottom: 666 }) } },
      panelRef: { current: { scrollHeight: 900, offsetHeight: 340, clientHeight: 340, offsetWidth: 300 } },
      PANEL_GAP: 8, PANEL_MARGIN: 12,
      react: { useState: () => [null, p => { position = p }], useLayoutEffect: cb => { dispose = cb() } },
      ResizeObserver: class { observe() {} disconnect() { disconnected = true } },
      window: { innerWidth: 360, innerHeight: 740,
        addEventListener: (event, cb) => listeners.set(event, cb),
        removeEventListener: (event, cb) => { if (listeners.get(event) === cb) listeners.delete(event) } },
    }
    const result = runInNewContext(text.slice(start, end) + 'pos', context)
    if (dispose) {
      assert.equal(listeners.size, 2)
      dispose()
      assert.equal(listeners.size, 0)
      assert.ok(disconnected)
    }
    return result ?? position
  }
  assert.throws(() => run(src, {}), /useAnchoredPosition/)
  assert.equal(run(out, { useAnchoredPosition: () => 'upstream' }), 'upstream')
  assert.deepEqual({ ...run(out, {}) }, { left: 48, top: 72, maxHeight: 560, minWidth: 300, maxWidth: 336 })
})
