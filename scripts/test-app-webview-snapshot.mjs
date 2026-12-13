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
