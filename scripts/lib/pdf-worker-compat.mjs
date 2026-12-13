// PDF.js 6.3.289 is bundled as a JS *string*. The host syntax pass cannot see
// it; the WebView's tapIndex polyfills do not reach a module Worker's realm.
import { createHash } from 'node:crypto'
import { BROWSER_TARGET } from './browser-syntax-target.mjs'

const upstream = '8ab0e5e30031b4a06ecfddd5ae9562f0227f830ee7ec9ed1a968b134243d2386'
// Pinned alongside the input: detect a missed, partial or double transform.
const lowered = 'cf4322d8de26e7ab3db74b0ef18d4a48ad44e5eb2ea1ab7bd5e9d9e91f65d30b'
const digest = text => createHash('sha256').update(text).digest('hex')

// Serialized only into this PDF Worker's source. Never install in the page.
export function installWorkerBuiltins() {
  function missing(target, key, value) {
    if (typeof target[key] !== 'function') {
      Object.defineProperty(target, key, { value, configurable: true, writable: true })
    }
  }
  missing(Promise, 'try', function (fn, ...args) {
    return new this(resolve => resolve(fn(...args)))
  })
  missing(Promise, 'withResolvers', function () {
    let resolve, reject
    const promise = new this((r, j) => { resolve = r; reject = j })
    return { promise, resolve, reject }
  })
  missing(Array.prototype, 'at', function (index) {
    const n = Math.trunc(+index) || 0
    const i = n < 0 ? this.length + n : n
    return i < 0 || i >= this.length ? undefined : this[i]
  })
  missing(Uint8Array.prototype, 'toHex', function () {
    let result = ''
    for (const b of this) result += b.toString(16).padStart(2, '0')
    return result
  })
  missing(String.prototype, 'replaceAll', function (search, replacement) {
    // PDF.js uses global regexps (including mappings) and literal strings.
    if (search instanceof RegExp) {
      if (!search.global) throw new TypeError('replaceAll requires a global regexp')
      return this.replace(search, replacement)
    }
    const literal = String(search).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    return this.replace(new RegExp(literal, 'g'), replacement)
  })
}

// Factory-local, so other DSH modules continue to use the unmodified Map.
export function pdfMap(Native) {
  if (typeof Native.prototype.getOrInsertComputed === 'function') return Native
  return class extends Native {
    getOrInsertComputed(key, compute) {
      if (typeof compute !== 'function') throw new TypeError('expected a function')
      if (this.has(key)) return this.get(key)
      const value = compute(key === 0 ? 0 : key)
      this.set(key, value)
      return value
    }
  }
}

// compileSystemFontInfo and compileFontInfo own their scratch buffer. Neither
// its views nor the buffer escape except via this final return, after the
// original bounds checks. No consumer relies on a detached input buffer.
export function finishFont(buffer, size) {
  if (typeof buffer.transferToFixedLength === 'function') return buffer.transferToFixedLength(size)
  if (size === buffer.byteLength) return buffer
  if (size < 0 || size > buffer.byteLength) throw new RangeError('invalid font size')
  return buffer.slice(0, size)
}

export async function lowerPdfPreview(rel, text, ts, esbuild) {
  if (!/(^|\/)@deepseek-ai\/dsh-client-ui-sidebar-documentpreview\/lib\/client\.pdf\.js$/.test(rel)) return text
  const file = ts.createSourceFile(rel, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS)
  const workers = []
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.text === '_dsh_pdf_worker_default') workers.push(node)
    ts.forEachChild(node, visit)
  }
  visit(file)
  const node = workers[0]
  const body = node?.parent.parent.parent
  if (workers.length !== 1 || !node.initializer || !ts.isStringLiteralLike(node.initializer) ||
      !ts.isBlock(body) || !ts.isArrowFunction(body.parent) || body.parent.parent.name?.text !== 'factory') {
    throw new Error('PDF.js worker factory changed: ' + rel)
  }
  const literal = node.initializer
  const source = literal.text
  const hash = digest(source)
  if (hash === lowered && body.statements.some(s => ts.isVariableStatement(s) &&
      s.declarationList.declarations.some(d => d.name.text === 'Map'))) return text
  if (hash !== upstream) throw new Error('Review changed PDF.js Worker in ' + rel + ': ' + hash)

  // The one Iterator reference installs .join on %IteratorPrototype%. Use
  // the real intrinsic on engines without an Iterator global; do not fake one.
  const code = source
    .replaceAll('Iterator.prototype.join', '(globalThis.Iterator?.prototype || Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()))).join')
    .replaceAll('return o.transferToFixedLength(c)', 'return finishFont(o,c)')
  const license = source.slice(0, source.indexOf('const e='))
  const result = await esbuild.transform('(' + installWorkerBuiltins + ')();\n' + finishFont + '\n' + code, {
    target: BROWSER_TARGET, format: 'esm', minify: true, legalComments: 'none',
  })
  const worker = license + result.code
  if (digest(worker) !== lowered) throw new Error('Unexpected lowered PDF.js Worker digest: ' + digest(worker))
  const offset = body.getStart(file) + 1
  return text.slice(0, offset) + 'const Map = (' + pdfMap + ')(globalThis.Map);\n'
    + text.slice(offset, literal.getStart(file)) + JSON.stringify(worker) + text.slice(literal.end)
}
