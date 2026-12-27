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
  const unknown = source.indexOf('failure("webview-document-unavailable", "unknown")', delivery)
  const receipt = source.indexOf('JSONObject(decoded)', unknown)
  assert.ok(first >= 0 && first < beforePaint && beforePaint < visual && visual < gate &&
    gate < submitted && submitted < delivery && delivery < unknown && unknown < receipt)
  assert.match(source.slice(visual, gate), /onComplete\(requestId: Long\) = dispatch\(web\)/)
})

test('native navigation revokes document readiness before WebView may deliver onPageStarted', () => {
  const read = file => readFileSync(new URL('../app/src/main/java/com/dsharnessmobile/shell/' + file, import.meta.url), 'utf8')
  const activity = read('MainActivity.kt')
  for (const entry of [
    ['if (engineDocument.needsRefresh(confirmed)', 'webView.reload()'],
    ['fun navigate() {', 'webView.reload()'],
    ['fun navigate() {', 'webView.loadUrl(initialUrl)'],
    ['BackDecision.GO_BACK_HISTORY -> {', 'view.goBack()'],
    ['val targetEngine = EngineEndpoint.confirmedGeneration', 'view.loadUrl(url)'],
  ]) {
    const start = activity.indexOf(entry[0])
    const navigation = activity.indexOf(entry[1], start)
    assert.ok(start >= 0 && navigation > start && activity.slice(start, navigation).includes('legacyWebDocument.navigationRequested()'), entry[1])
  }
  assert.match(read('GuidePageRenderer.kt'), /navigationRequested\(\)\s+activity\.webView\.reload\(\)/)
  assert.match(activity, /override fun onPageStarted[^]*?legacyWebDocument\.navigationStarted\(\)/)
  assert.match(activity, /pageRecovery\.pause\(\)\s+legacyWebDocument\.invalidatePendingCalls\(\)/)
})
