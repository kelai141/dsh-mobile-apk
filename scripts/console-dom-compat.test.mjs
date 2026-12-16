import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const html = readFileSync(new URL('../app/src/main/assets/console.html', import.meta.url), 'utf8')
const beforeXterm = html.split('<script src="xterm/xterm.js">')[0]
const shim = beforeXterm.match(/<script id="console-dom-compat">([\s\S]*?)<\/script>/)?.[1]

test('console installs row replacement before xterm on WebView 83', () => {
  assert.ok(shim)
  class Element {
    children = ['old']
    set textContent(value) { assert.equal(value, ''); this.children = [] }
    append(...nodes) { this.children.push(...nodes) }
  }
  runInNewContext(shim, { Element })
  const row = new Element()
  const span = {}
  row.replaceChildren(span, 'text')
  assert.deepEqual(row.children, [span, 'text'])
  row.replaceChildren()
  assert.deepEqual(row.children, [])
  assert.equal(Object.keys(Element.prototype).includes('replaceChildren'), false)
})

test('modern console keeps the native implementation', () => {
  class Element { replaceChildren() {} }
  const native = Element.prototype.replaceChildren
  runInNewContext(shim, { Element })
  assert.equal(Element.prototype.replaceChildren, native)
})
