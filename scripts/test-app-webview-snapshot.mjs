import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeAppWebViewExecution.kt', import.meta.url), 'utf8')
const snapshot = source.split('WEB_SNAPSHOT_JS = """')[1].split('"""')[0]

test('large snapshots materialize only 120 labels and keep late viewport hits first', () => {
  let reads = 0
  const elements = Array.from({ length: 10000 }, (_, index) => ({
    tagName: 'BUTTON', nodeType: 1, id: 'b' + index,
    getAttribute: () => null,
    get innerText() { reads++; return 'button ' + index },
    getBoundingClientRect() {
      const top = index < 9998 ? -100 : 10
      return { top, bottom: top + 30, left: 0, right: 80, width: 80, height: 30 }
    },
  }))
  const root = { querySelectorAll: () => elements }
  const context = {
    document: { body: root }, window: {}, location: { href: 'about:blank' },
    innerHeight: 800, innerWidth: 400, scrollY: 0, crypto: globalThis.crypto,
    getComputedStyle: el => ({ display: el === elements[0] ? 'none' : 'block' }),
  }
  const read = () => JSON.parse(vm.runInNewContext(snapshot.replace('__ROOT__', 'null'), context))
  const result = read()
  assert.equal(result.total, 9999)
  assert.equal(reads, 120)
  assert.equal(result.nodes.length, 120)
  assert.deepEqual(result.nodes.slice(0, 3).map(n => n.sel), ['#b9998', '#b9999', '#b1'])
  assert.equal(result.nodes.at(-1).text, 'button 118')
  const ref = result.nodes[0].ref
  assert.equal(context.window.__dshWebRefs.map[ref], elements[9998])
  read()
  assert.equal(context.window.__dshWebRefs.map[ref], undefined)
})

test('shared DOM calls compare their original ticket before visual submission and before delivering a result', () => {
  const first = source.indexOf('val requestedDocument = MainActivity.legacyWebDocumentTicket()')
  const guard = 'MainActivity.legacyWebDocumentTicket() !== requestedDocument'
  const beforePaint = source.indexOf(guard, first)
  const visual = source.indexOf('web.postVisualStateCallback(', beforePaint)
  const gate = source.indexOf('if (!authorize())', visual)
  const submitted = source.indexOf('web.evaluateJavascript(script)', gate)
  const delivery = source.indexOf(guard, submitted)
  const lost = source.indexOf('failure("webview-document-unavailable", if (snapshot) "yes" else "unknown")', delivery)
  const receipt = source.indexOf('JSONObject(decoded)', lost)
  assert.ok(first >= 0 && first < beforePaint && beforePaint < visual && visual < gate &&
    gate < submitted && submitted < delivery && delivery < lost && lost < receipt)
  assert.match(source.slice(visual, gate), /onComplete\(requestId: Long\) = dispatch\(web\)/)
})

test('native navigation revokes document readiness before WebView may deliver onPageStarted', () => {
  const read = file => readFileSync(new URL('../app/src/main/java/com/dsharnessmobile/shell/' + file, import.meta.url), 'utf8')
  const activity = read('MainActivity.kt')
  for (const entry of [
    ['if (engineDocument.needsRefresh(confirmed)', 'webView.reload()'],
    ['fun navigate() {', 'webView.reload()'],
    ['fun navigate() {', 'webView.loadUrl(initialUrl)'],
    ['val targetEngine = EngineEndpoint.confirmedGeneration', 'view.loadUrl(url)'],
  ]) {
    const start = activity.indexOf(entry[0])
    const navigation = activity.indexOf(entry[1], start)
    assert.ok(start >= 0 && navigation > start && activity.slice(start, navigation).includes('legacyWebDocument.navigationRequested()'), entry[1])
  }
  assert.match(activity, /historyRequested\(proof\)\s+view\.goBack\(\)/)
  assert.match(read('GuidePageRenderer.kt'), /navigationRequested\(\)\s+activity\.webView\.reload\(\)/)
  assert.match(activity, /override fun onPageStarted[^]*?legacyWebDocument\.navigationStarted\(\)/)
  assert.match(activity, /pageRecovery\.pause\(\)\s+legacyWebDocument\.invalidatePendingCalls\(\)/)
})

test('native back witnesses an actual traversal in the original Document, not merely a matching URL', () => {
  const src = readFileSync(new URL('../app/src/main/java/com/dsharnessmobile/shell/LegacyWebDocumentPresence.kt', import.meta.url), 'utf8')
  const arm = src.split('fun decide(script: String): String = """')[1].split('"""')[0]
  const check = src.split('fun observed(): String = """')[1].split('"""')[0]
  const make = () => {
    const listeners = new Map()
    return {document:{}, location:{href:'https://same.test/#route'}, window:{addEventListener(k, fn) {
      assert.ok(!listeners.has(k), 'listeners must not accumulate between back operations'); listeners.set(k, fn)
    }}, listeners}
  }
  for (const event of ['popstate','hashchange']) {
    const a = make(), b = make()
    const run = (ctx, text, nonce) => vm.runInNewContext(text.replaceAll('$marker',nonce).replace('$script',"'root'"), ctx)
    assert.equal(run(a, arm, 'a'), 'root')
    assert.equal(run(a, check, 'a'), false)
    a.listeners.get(event)({isTrusted:false}); assert.equal(run(a, check, 'a'), false)
    a.listeners.get(event)({isTrusted:true}); assert.equal(run(a, check, 'a'), true)
    assert.equal(run(b, check, 'a'), false, 'fresh Document at identical URL must not pass')
    run(a, arm, 'b')
    assert.equal(run(a, check, 'a'), false); assert.equal(run(a, check, 'b'), false)
    a.listeners.get(event)({isTrusted:true}); assert.equal(run(a, check, 'b'), true)
  }
})
