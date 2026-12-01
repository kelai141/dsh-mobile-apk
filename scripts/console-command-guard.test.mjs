import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

// 危险命令确认开关（feat/dangerous-command-approval）的页面侧回归：
//  - 旧壳（桥上没有 getDangerousCommandApproval / setDangerousCommandApproval）时按钮整体隐藏；
//  - 开关真源在壳侧：展示值一律「写后回读」，不乐观置位；
//  - 双语：zh 直接渲染，en 经 __dshGuardSyncLang 切换；MAP 收录两条精确文案（applyLang 不回改）。

const html = readFileSync(new URL('../app/src/main/assets/console.html', import.meta.url), 'utf8')
const START = html.indexOf('// 危险命令确认开关')
const END = html.indexOf('window.__dshGuardSyncLang = function', START)
assert.ok(START >= 0 && END > START, 'guard toggle block must remain discoverable')
const END_FULL = html.indexOf('})();', END)
assert.ok(END_FULL > END, 'guard toggle IIFE must be closed')
const block = html.slice(START, END_FULL + '})();'.length)

function stubElement() {
  const listeners = new Map()
  return {
    textContent: '',
    style: { display: 'none' },
    addEventListener: (name, cb) => listeners.set(name, cb),
    click: () => listeners.get('click')?.(),
  }
}

/** 按壳侧桥形态执行守卫块，返回按钮桩与桥调用记录。 */
function runGuardBlock(bridge) {
  const btn = stubElement()
  const calls = []
  const document = { getElementById: (id) => (id === 'guardBtn' ? btn : null) }
  const window = {
    consoleBridge: bridge === undefined
      ? undefined
      : {
          getDangerousCommandApproval: bridge.get === undefined ? undefined : () => { calls.push(['get']); return bridge.get() },
          setDangerousCommandApproval: bridge.set === undefined ? undefined : (v) => { calls.push(['set', v]); return bridge.set(v) },
        },
  }
  vm.runInNewContext(block, { document, window })
  return { btn, calls, window }
}

const ZH_ON = '危险命令确认：开'
const ZH_OFF = '危险命令确认：关'
const EN_ON = 'Command guard: on'
const EN_OFF = 'Command guard: off'

test('old shells without the bridge methods keep the toggle hidden', () => {
  const { btn } = runGuardBlock({ get: () => true, set: () => true })
  // 对照组缺失：两个方法任一缺席都算旧壳——这里分别验 get 缺席与全部缺席。
  const { btn: noGet } = runGuardBlock({ set: () => true })
  const { btn: none } = runGuardBlock(undefined)
  assert.equal(btn.style.display, '', 'modern shell shows the toggle (display cleared)')
  assert.equal(noGet.style.display, 'none', 'missing getter means old shell: hidden')
  assert.equal(none.style.display, 'none', 'missing bridge means old shell: hidden')
})

test('initial render follows the shell truth (on and off)', () => {
  const on = runGuardBlock({ get: () => true, set: () => true })
  assert.equal(on.btn.textContent, ZH_ON)
  const off = runGuardBlock({ get: () => false, set: () => true })
  assert.equal(off.btn.textContent, ZH_OFF)
})

test('click sends the flipped value and renders the read-back truth', () => {
  let state = true
  const { btn, calls } = runGuardBlock({ get: () => state, set: (v) => { state = v; return state } })
  btn.click()
  // 点击先读当前态（get），再发翻转值（set）——读回真值渲染。
  assert.deepEqual(calls.filter(([op]) => op === 'set'), [['set', false]], 'click must send the flipped value, not the current one')
  assert.equal(btn.textContent, ZH_OFF)
  assert.equal(state, false)
  btn.click()
  assert.equal(btn.textContent, ZH_ON)
})

test('write-then-read-back mismatch renders the shell truth (no optimistic flip)', () => {
  // 壳侧拒绝翻转（永远回 true）：按钮必须如实停在「开」，不得假装已关。
  const { btn, calls } = runGuardBlock({ get: () => true, set: () => true })
  btn.click()
  assert.deepEqual(calls.filter(([op]) => op === 'set'), [['set', false]])
  assert.equal(btn.textContent, ZH_ON)
})

test('language sync flips the label in both directions', () => {
  let state = true
  const { btn, window: w } = runGuardBlock({ get: () => state, set: (v) => { state = v; return state } })
  w.__dshGuardSyncLang(true)
  assert.equal(btn.textContent, EN_ON)
  btn.click()
  assert.equal(btn.textContent, EN_OFF)
  w.__dshGuardSyncLang(false)
  assert.equal(btn.textContent, ZH_OFF)
})

test('bilingual map covers both labels (applyLang must not rewrite the en label back)', () => {
  // applyLang 按 MAP 精确相等替换 zh 文本；en 文本不得出现在 MAP 的键里，否则会被换回中文。
  const mapStart = html.indexOf('var MAP = {')
  const mapEnd = html.indexOf('var EN = false;', mapStart)
  assert.ok(mapStart >= 0 && mapEnd > mapStart)
  const map = html.slice(mapStart, mapEnd)
  assert.ok(map.includes(`'${ZH_ON}': '${EN_ON}'`), 'zh-on must map to en-on')
  assert.ok(map.includes(`'${ZH_OFF}': '${EN_OFF}'`), 'zh-off must map to en-off')
  assert.ok(!map.includes(`'${EN_ON}':`), 'en label must not be a MAP key (observer would translate it back)')
  assert.ok(!map.includes(`'${EN_OFF}':`), 'en label must not be a MAP key (observer would translate it back)')
})

test('no Persian strings and no raw enum values in the guard UI copy', () => {
  const persianRe = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/
  for (const label of [ZH_ON, ZH_OFF, EN_ON, EN_OFF]) {
    assert.equal(persianRe.test(label), false)
    assert.ok(!/^(get|set|is|has|read)[A-Z]/.test(label), 'labels must not expose accessor names')
  }
})
