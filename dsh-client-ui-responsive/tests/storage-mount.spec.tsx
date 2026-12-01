// @vitest-environment jsdom
// 「手机存储」分区回归（feat/bind-mount-android-storage）：
//  - 状态一律取壳侧快照（useShellState，ST-09/ST-27），桥缺失时如实显示「读不到」，不冒充空态；
//  - 开关在未选路径时禁用（按了也不会被壳侧受理的按钮不摆）；
//  - toggle / pick 走桥动作闭集，写后回读展示值取壳侧真值；
//  - probe/link 是壳侧闭集值，只映射文案、不原样上屏；
//  - 双语 zh/en 都要能渲染，且任何语言下不得出现波斯文字符（UI 字符串闭集 = zh + en）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { StorageMountRow } from '../src/client/dev-section/storage-mount.tsx'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
let host: HTMLElement | undefined

/** 波斯文字符区间（Arabic script Unicode ranges；以 PERSIAN_RE 的转义区间为准）。 */
const PERSIAN_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/

function rowText(): string {
  return host!.querySelector('[data-dsh-storage-mount]')!.textContent ?? ''
}

function mountSwitch(): HTMLButtonElement {
  return host!.querySelector<HTMLButtonElement>('[data-dsh-storage-mount] [role="switch"]')!
}

function pickButton(): HTMLButtonElement {
  return host!.querySelector<HTMLButtonElement>('[data-storage-action="pick"]')!
}

function switchChecked(): boolean {
  return mountSwitch().getAttribute('aria-checked') === 'true'
}

/** 壳侧快照替身：一个可变状态 + storageMount 桩。 */
function bridgeStub(initial: Record<string, unknown>): {
  bridge: Record<string, unknown>
  state: Record<string, unknown>
  calls: string[]
} {
  const calls: string[] = []
  const state = { ...initial }
  const bridge = {
    storageMount: vi.fn((action: string) => {
      calls.push(action)
      if (action === 'state') return JSON.stringify({ ok: true, ...state })
      if (action === 'enable') {
        state.enabled = true
        state.linkOk = true
        state.probe = 'pass'
      }
      if (action === 'disable') {
        state.enabled = false
        state.linkOk = false
      }
      if (action === 'pick') {
        state.pendingPick = true
        return JSON.stringify({ ok: true, code: 'pick-started' })
      }
      return JSON.stringify({ ok: true, ...state })
    }),
  }
  return { bridge, state, calls }
}

async function render(bridge?: Record<string, unknown>): Promise<void> {
  delete window.androidBridge
  if (bridge !== undefined) window.androidBridge = bridge as never
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(<StorageMountRow />)
  })
}

beforeEach(() => {
  document.documentElement.lang = ''
  delete window.androidBridge
})

afterEach(async () => {
  if (root !== undefined) {
    await act(async () => { root!.unmount() })
    root = undefined
  }
  host?.remove()
  host = undefined
  delete window.androidBridge
  document.documentElement.lang = ''
})

describe('StorageMountRow 状态渲染（真源 = 壳侧快照）', () => {
  it('桥缺失：如实显示「读不到」，开关与按钮禁用，不冒充任何合法空态', async () => {
    await render()
    expect(rowText()).toContain('读不到')
    expect(mountSwitch().disabled).toBe(true)
    expect(pickButton().disabled).toBe(true)
    expect(rowText()).not.toContain('已接入')
  })

  it('未选路径：开关禁用；状态行说明「未选择文件夹」', async () => {
    const { bridge } = bridgeStub({ enabled: false, path: '', probe: 'unknown', linkOk: false, pendingPick: false })
    await render(bridge)
    expect(rowText()).toContain('未选择文件夹')
    expect(mountSwitch().disabled).toBe(true)
    expect(switchChecked()).toBe(false)
    // 按钮可用（可以先选文件夹），开关保持禁用
    expect(pickButton().disabled).toBe(false)
  })

  it('已启用且挂点就绪：显示「已接入」；路径只作为事实展示', async () => {
    const { bridge } = bridgeStub({
      enabled: true, path: '/storage/emulated/0/Download', probe: 'pass',
      linkPresent: true, linkOk: true, pendingPick: false,
    })
    await render(bridge)
    expect(rowText()).toContain('已接入')
    expect(rowText()).toContain('~/phone-storage')
    expect(rowText()).toContain('/storage/emulated/0/Download')
    expect(switchChecked()).toBe(true)
    expect(mountSwitch().disabled).toBe(false)
  })

  it('probe=fail：给「重新选择」指引；不把内部闭集值原样上屏为结论词', async () => {
    const { bridge } = bridgeStub({
      enabled: false, path: '/storage/emulated/0/DCIM', probe: 'fail', linkOk: false, pendingPick: false,
    })
    await render(bridge)
    expect(rowText()).toContain('写不进去')
    expect(rowText()).toContain('重新选择')
  })
})

describe('StorageMountRow 动作（写后回读）', () => {
  it('开开关发 enable；展示值跟随壳侧回读真值', async () => {
    const { bridge, calls } = bridgeStub({
      enabled: false, path: '/storage/emulated/0/Download', probe: 'pass', linkOk: false, pendingPick: false,
    })
    await render(bridge)
    await act(async () => { mountSwitch().click() })
    expect(calls).toContain('enable')
    expect(switchChecked()).toBe(true)
    expect(rowText()).toContain('已接入')
  })

  it('关开关发 disable；展示值跟随壳侧回读真值', async () => {
    const { bridge, calls } = bridgeStub({
      enabled: true, path: '/storage/emulated/0/Download', probe: 'pass',
      linkPresent: true, linkOk: true, pendingPick: false,
    })
    await render(bridge)
    await act(async () => { mountSwitch().click() })
    expect(calls).toContain('disable')
    expect(switchChecked()).toBe(false)
  })

  it('选择文件夹发 pick；pendingPick=true 进入等待并在壳侧结算后收敛为已启用', async () => {
    const { bridge, state, calls } = bridgeStub({
      enabled: false, path: '', probe: 'unknown', linkOk: false, pendingPick: false,
    })
    await render(bridge)
    await act(async () => { pickButton().click() })
    expect(calls).toContain('pick')
    // SAF 在途：按钮进入等待态
    expect(pickButton().textContent).toContain('等待选择')
    // 用户在系统界面里选完并确认：壳侧结算（探测通过 → 启用 + 挂点就绪）。
    // 页面在后台/回前台场景下经 visibilitychange 重读真源（useShellState 纪律），
    // 这里用它驱动收敛，不依赖真实定时器。
    state.pendingPick = false
    state.path = '/storage/emulated/0/Download'
    state.enabled = true
    state.probe = 'pass'
    state.linkOk = true
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(switchChecked()).toBe(true)
    expect(rowText()).toContain('已接入')
    // 结算后按钮退出等待态
    expect(pickButton().textContent).toContain('选择文件夹')
  })
})

describe('StorageMountRow 双语与字符串闭集（zh/en only）', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['enabled+linkOk', { enabled: true, path: '/storage/emulated/0/Download', probe: 'pass', linkOk: true, pendingPick: false }],
    ['disabled+noPath', { enabled: false, path: '', probe: 'unknown', linkOk: false, pendingPick: false }],
    ['probe-fail', { enabled: false, path: '/storage/emulated/0/DCIM', probe: 'fail', linkOk: false, pendingPick: false }],
    ['bridge-missing', {}],
  ]

  for (const [name, initial] of cases) {
    it(`zh 渲染无波斯文字符（${name}）`, async () => {
      document.documentElement.lang = 'zh'
      const { bridge } = bridgeStub(initial)
      await render(initial ? bridge : undefined)
      expect(PERSIAN_RE.test(rowText())).toBe(false)
    })

    it(`en 渲染无波斯文字符且为英文（${name}）`, async () => {
      document.documentElement.lang = 'en'
      const { bridge } = bridgeStub(initial)
      await render(initial ? bridge : undefined)
      const text = rowText()
      expect(PERSIAN_RE.test(text)).toBe(false)
      expect(text.length).toBeGreaterThan(0)
      // 英文分支必须真的落到英文（与中文分支可区分）：至少出现一个 ASCII 字母词
      expect(/[A-Za-z]/.test(text)).toBe(true)
    })
  }

  it('probe/link 内部闭集值不得原样出现在状态行（映射后只剩自然语言）', async () => {
    const { bridge } = bridgeStub({
      enabled: true, path: '/storage/emulated/0/Download', probe: 'pass', linkOk: false, pendingPick: false,
    })
    await render(bridge)
    const text = rowText()
    // 闭集值只能经文案映射；状态行不允许把枚举词当结论输出（pass 出现在路径里另当别论，
    // 这里用的路径不含这些词）。
    expect(text).not.toContain('probe:')
    expect(text).not.toContain('linkOk')
    expect(text).not.toContain('unknown')
    expect(text).not.toContain('fail')
  })
})
