// @vitest-environment jsdom
// 「手机控制」设置分区：屏幕范围 / 虚拟屏档位 / 浮窗开关 / 强制销毁三连点（0.14.0）；
// Shizuku 引导重做（0.14.1 用户定例）：状态源 + 两入口 + 教程外链 + 无障碍受限设置解锁。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { toggleOf } from './toggle.ts'
import {
  PhoneControlSection,
  settleLinkCall,
  settleUnlockCall,
  shizukuStateLabel,
  shizukuStepHint,
  rootGrantStateLabel,
  canToggleRootGrant,
  rootGrantChannelHint,
  rootAccessStateLabel,
  canRequestRoot,
  rootGrantTerminal,
  ROOT_GRANT_PENDING_TIMEOUT_MS,
  ROOT_GRANT_NOT_ROOT_TEXT,
  describeOwnershipRepair,
  parseRootReply,
  readRootGrant,
  readRootAccess,
  readShizuku,
} from '../src/client/dev-section/phone-control.tsx'
import { describeCallReason } from '../src/client/user-copy.ts'
import { DEV_SECTION_CSS } from '../src/client/dev-section/dev-section.css.ts'
import { PHONE_CONTROL_CSS } from '../src/client/dev-section/phone-control.css.ts'

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

type Scope = 'virtual-only' | 'real-only' | 'all'

let root: Root | undefined
let host: HTMLElement | undefined
let originalBridgeDescriptor: PropertyDescriptor | undefined

async function render(bridge: Record<string, unknown>): Promise<HTMLElement> {
  // Some cases remount with a second native state; retire only this fixture's root first.
  await unmount()
  window.androidBridge = bridge as never
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => { root!.render(<PhoneControlSection {...({ close: () => {} } as never)} />) })
  return host
}

async function unmount(): Promise<void> {
  if (root !== undefined) {
    await act(async () => { root!.unmount() })
    root = undefined
  }
  host?.remove()
  host = undefined
}

/** Enter a secondary view through the same row a person taps. */
async function enter(el: HTMLElement, title: string): Promise<void> {
  const row = [...el.querySelectorAll('button.dsh-pc-row')]
    .find((item) => item.textContent?.startsWith(title))
  expect(row, '入口行「' + title + '」必须在场').toBeTruthy()
  await act(async () => { (row as HTMLButtonElement).click() })
}

async function renderView(bridge: Record<string, unknown>, title: string): Promise<HTMLElement> {
  const el = await render(bridge)
  await enter(el, title)
  return el
}

function renderRoot(bridge: Record<string, unknown>): Promise<HTMLElement> {
  return renderView(bridge, 'Root 权限')
}

function renderShizuku(bridge: Record<string, unknown>): Promise<HTMLElement> {
  return renderView(bridge, 'Shizuku 授权')
}

function renderVdisplay(bridge: Record<string, unknown>): Promise<HTMLElement> {
  return renderView(bridge, '虚拟屏设置')
}

function renderA11y(bridge: Record<string, unknown>): Promise<HTMLElement> {
  return renderView(bridge, '无障碍通道')
}

/** 壳侧 shizukuStatus() 的样本（字段名与 ShizukuTransport.status 一致）。 */
function shizukuJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ok: true,
    installed: true,
    running: true,
    granted: true,
    bound: true,
    binding: false,
    code: 'shizuku-ready',
    guidance: 'Shizuku shell UserService 已就绪（uid=2000）。',
    ...over,
  })
}

function buttonByText(el: HTMLElement, text: string): HTMLButtonElement {
  const found = [...el.querySelectorAll('button')].find((item) => item.textContent === text)
  expect(found, '按钮「' + text + '」必须在场').toBeTruthy()
  return found as HTMLButtonElement
}

/** 不带断言的查询（查"某按钮**不该**在场"时必须用它——`buttonByText` 自带"必须在场"断言 ✗）。 */
function queryButtonByText(el: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...el.querySelectorAll('button')].find((item) => item.textContent === text) as HTMLButtonElement | undefined
}

function detailLine(el: HTMLElement, marker: string): string {
  const found = [...el.querySelectorAll('.dsh-screen-control-detail')]
    .map((node) => node.textContent ?? '')
    .find((text) => text.includes(marker))
  expect(found, '明细行「' + marker + '」必须在场').toBeTruthy()
  return found as string
}

beforeEach(() => {
  originalBridgeDescriptor = Object.getOwnPropertyDescriptor(window, 'androidBridge')
  delete window.androidBridge
})

afterEach(async () => {
  await unmount()
  // Restore only the bridge this fixture replaced; never erase unrelated native UI globals.
  if (originalBridgeDescriptor === undefined) delete window.androidBridge
  else Object.defineProperty(window, 'androidBridge', originalBridgeDescriptor)
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.documentElement.lang = 'zh'
})

describe('PhoneControlSection（手机控制设置页）', () => {
  it('只展示当前通道事实，双路、单路、失联和恢复都不能启用实验工具或代用户授权', async () => {
    let accessibility = true
    let readyState = 'ready'
    const write = vi.fn()
    const el = await render({
      a11yStatus: () => JSON.stringify({ enabled: accessibility, systemEnabled: true }),
      shizukuStatus: () => shizukuJson({ readyState }),
      getScreenScope: () => 'virtual-only',
      setScreenScope: write,
      requestShizukuPermission: write,
      openAccessibilitySettings: write,
    })
    for (const [connected, probe] of [
      [true, 'ready'], [true, 'not-ready'], [false, 'not-ready'],
      [false, 'unknown'], [false, 'ready'], [true, 'ready'],
    ] as const) {
      accessibility = connected
      readyState = probe
      await act(async () => { window.dispatchEvent(new Event('focus')) })
      const [a11y, shizuku] = el.querySelectorAll('.dsh-pc-row')
      expect(a11y.textContent).toContain(connected ? '已连接' : '已允许，未连接')
      expect(a11y.textContent?.includes('服务已绑定。读树、操作和截图以目标屏实测为准')).toBe(connected)
      expect(shizuku.textContent?.includes('通道就绪')).toBe(probe === 'ready')
      if (probe !== 'ready') expect(shizuku.textContent).not.toContain('已就绪')
      const gate = el.querySelector<HTMLButtonElement>('[data-dsh-cua-gate] [role="switch"]')!
      expect(gate.disabled).toBe(true)
      expect(gate.getAttribute('aria-label')).toBe('实验性手机操控')
      expect(gate.getAttribute('aria-checked')).toBe('false')
      gate.click()
    }
    expect(write).not.toHaveBeenCalled()
  })

  it('单一总开关写后回读，不更改范围或授权；断连保留选择', async () => {
    let enabled = false
    let shell = true
    const changeScope = vi.fn(), grant = vi.fn()
    const state = () => JSON.stringify({ managed: true, enabled, connectorReady: shell, accessibility: false, shell })
    const write = vi.fn((next: boolean) => { enabled = next; return state() })
    const el = await render({ getPhoneControlStatus: state, setPhoneControlStatus: write,
      getScreenScope: () => 'virtual-only', setScreenScope: changeScope, requestShizukuPermission: grant,
      vdisplayStatus: () => JSON.stringify({ state: 'active', displayId: 4 }) })
    const gate = el.querySelector<HTMLButtonElement>('[data-dsh-cua-gate] [role="switch"]')!
    expect(gate.disabled).toBe(false)
    expect(gate.getAttribute('aria-label')).toBe('手机控制开关')
    expect(write).not.toHaveBeenCalled()
    await act(async () => { gate.click() })
    expect(write).toHaveBeenCalledTimes(1)
    expect(gate.getAttribute('aria-checked')).toBe('true')
    expect(el.textContent).toContain('节点操作与截图以当前虚拟屏实测能力为准')
    shell = false
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(gate.getAttribute('aria-checked')).toBe('true')
    expect(el.textContent).toContain('当前不加载 CUA')
    expect(changeScope).not.toHaveBeenCalled()
    expect(grant).not.toHaveBeenCalled()
    await act(async () => { gate.click() })
    expect(gate.getAttribute('aria-checked')).toBe('false')
  })

  it('后续回读只清已证实的操作错误，不遮蔽随后断连或范围提示', async () => {
    let enabled = false, shell = true
    let scope = 'virtual-only'
    const state = () => JSON.stringify({ managed: true, enabled, connectorReady: shell, accessibility: false, shell })
    const el = await render({ getPhoneControlStatus: state, setPhoneControlStatus: state, getScreenScope: () => scope })
    const gate = el.querySelector<HTMLButtonElement>('[data-dsh-cua-gate] [role="switch"]')!
    await act(async () => { gate.click() })
    expect(el.textContent).toContain('未能确认开关状态')
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(el.textContent).toContain('未能确认开关状态')
    enabled = true; shell = false
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(el.textContent).not.toContain('未能确认开关状态')
    expect(el.textContent).toContain('当前不加载 CUA')
    scope = 'all'
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(el.textContent).toContain('当前范围不加载 CUA')
    // A subsequent transition back to the previous value must not resurrect the old error.
    enabled = false
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(el.textContent).not.toContain('未能确认开关状态')
  })

  it('壳拒绝写入时不开启；用户明确点击创建后才调用建屏接口', async () => {
    let enabled = false, active = false
    const state = () => JSON.stringify({ managed: true, enabled, connectorReady: true, accessibility: false, shell: true })
    const display = () => JSON.stringify({ state: active ? 'active' : 'ready', ok: true })
    const create = vi.fn(() => { active = true; return display() })
    const openPage = vi.fn(() => JSON.stringify({requested: true}))
    const el = await render({ getPhoneControlStatus: state, setPhoneControlStatus: state, getScreenScope: () => 'virtual-only',
      vdisplayStatus: display, vdisplayCreate: create, vdisplayReviewPage: openPage })
    const gate = el.querySelector<HTMLButtonElement>('[data-dsh-cua-gate] [role="switch"]')!
    await act(async () => { gate.click() })
    expect(gate.getAttribute('aria-checked')).toBe('false')
    expect(el.textContent).toContain('未能确认开关状态')
    enabled = true
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await enter(el, '虚拟屏设置')
    expect(create).not.toHaveBeenCalled()
    const button = [...el.querySelectorAll('button')].find(b => b.textContent === '创建虚拟屏')
    expect(button).toBeTruthy()
    await act(async () => { button!.click() })
    expect(create).toHaveBeenCalledTimes(1)
    expect(openPage).not.toHaveBeenCalled()
    const sample = [...el.querySelectorAll('button')].find(b => b.textContent === '窗口与应用')
    expect(sample).toBeTruthy()
    await act(async () => { sample!.click() })
    expect(openPage).toHaveBeenCalledTimes(1)
    expect(openPage).toHaveBeenCalledWith()
    expect(el.textContent).toContain('重新选择 virtual-1')
    expect(el.textContent).toContain('已请求打开原生菜单')
    expect(el.textContent).not.toContain('创建虚拟屏')
  })

  it.each([
    { lang: 'zh', panel: '虚拟屏设置', open: '窗口与应用', requested: '已请求打开原生菜单',
      destroy: '强制销毁虚拟屏', destroyed: '已强制销毁全部虚拟屏', ready: '可创建',
      create: '创建虚拟屏', denied: 'Android 拒绝创建虚拟屏' },
    { lang: 'en', panel: 'Virtual screen settings', open: 'Windows and apps', requested: 'Native menu requested',
      destroy: 'Force destroy virtual screens', destroyed: 'All virtual screens were destroyed', ready: 'Ready',
      create: 'Create virtual screen', denied: 'Android refused virtual screen creation' },
  ])('销毁虚拟屏后以当前状态替换测试页提示，保留后续建屏失败原因（$lang）', async (copy) => {
    document.documentElement.lang = copy.lang
    let state = 'active'
    const status = () => JSON.stringify({ managed: true, enabled: true, connectorReady: true, accessibility: true,
      shell: false, supportsReal: true, scope: 'virtual-only' })
    const forceDestroyVdisplay = vi.fn(() => { state = 'ready'; return JSON.stringify({ ok: true }) })
    const el = await renderView({
      getPhoneControlStatus: status, setPhoneControlStatus: status, getScreenScope: () => 'virtual-only',
      vdisplayStatus: () => JSON.stringify(state === 'active' ? { state, displayId: 7 } : { state }),
      vdisplayCreate: () => {
        state = 'blocked'
        return JSON.stringify({ ok: false, code: 'cua-virtual-android-denied' })
      },
      vdisplayReviewPage: () => JSON.stringify({ requested: true }), forceDestroyVdisplay,
    }, copy.panel)
    await act(async () => { buttonByText(el, copy.open).click() })
    expect(el.querySelector('[role="status"]')?.textContent).toContain(copy.requested)
    const button = buttonByText(el, copy.destroy)
    for (let i = 0; i < 3; i++) await act(async () => { button.click() })
    expect(forceDestroyVdisplay).toHaveBeenCalledTimes(1)
    expect(el.textContent).toContain(copy.destroyed)
    expect(el.querySelector('[role="status"]')?.textContent).toBe(copy.ready)
    await act(async () => { buttonByText(el, copy.create).click() })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(el.querySelector('[role="status"]')?.textContent).toContain(copy.denied)
  })

  it('销毁虚拟屏失败显示真实原因，换屏后再回到原编号不复述旧的测试页提示', async () => {
    let displayId = 7, requested = true
    const status = () => JSON.stringify({ managed: true, enabled: true, connectorReady: true, accessibility: false,
      shell: true, supportsReal: true, scope: 'all' })
    const el = await renderVdisplay({
      getPhoneControlStatus: status, setPhoneControlStatus: status, getScreenScope: () => 'all',
      vdisplayStatus: () => JSON.stringify({ state: 'active', displayId }),
      vdisplayReviewPage: () => JSON.stringify({ requested }),
      forceDestroyVdisplay: () => JSON.stringify({ ok: false, code: 'vdisplay-destroy-failed' }),
    })
    await act(async () => { buttonByText(el, '窗口与应用').click() })
    const button = buttonByText(el, '强制销毁虚拟屏')
    for (let i = 0; i < 3; i++) await act(async () => { button.click() })
    expect(el.querySelector('[data-code="vdisplay-destroy-failed"]')?.textContent).toContain('销毁失败')
    expect(el.textContent).toContain('已请求打开原生菜单')
    for (const id of [8, 7]) {
      displayId = id
      await act(async () => { window.dispatchEvent(new Event('focus')) })
      expect(el.querySelector('[role="status"]')?.textContent).toBe('已激活')
    }
    requested = false
    await act(async () => { buttonByText(el, '窗口与应用').click() })
    expect(el.textContent).toContain('未能打开原生菜单')
  })

  it.each(['real-only', 'all'] as const)('旧托管壳未声明双屏能力时，不在范围 %s 下暗示已可控制', async (scope) => {
    const setScreenScope = vi.fn()
    const status = () => JSON.stringify({ managed: true, enabled: true, connectorReady: false, accessibility: false, shell: true })
    const el = await render({ getPhoneControlStatus: status, setPhoneControlStatus: status, getScreenScope: () => scope, setScreenScope })
    expect(el.textContent).toContain('当前范围不加载 CUA')
    expect(el.textContent).toContain('CUA 不会读取或控制任何屏幕')
    expect(el.textContent).not.toContain('都可被模型读取和控制')
    await enter(el, '高级设置与诊断')
    expect(el.textContent).toContain('选择其他范围会停止 CUA，不会开放真实屏幕')
    expect(setScreenScope).not.toHaveBeenCalled()
  })

  it.each(['virtual-only', 'real-only', 'all'] as const)('Android 10 及以下不会把仅 Shizuku 连接当作 CUA 通道，范围 %s', async scope => {
    const status = () => JSON.stringify({managed:true, enabled:true, connectorReady:false, accessibility:false,
      shell:true, supportsReal:true, realAccessibilityOnly:true, scope})
    const setScope = vi.fn()
    const create = vi.fn()
    const el = await render({getPhoneControlStatus:status, setPhoneControlStatus:status, getScreenScope:()=>scope,
      setScreenScope:setScope, vdisplayStatus:()=>JSON.stringify({state:'ready'}), vdisplayCreate:create})
    expect(el.textContent).toContain(scope === 'virtual-only' ? '请选择「仅真实屏幕」并开启无障碍' : '请开启无障碍')
    if (scope !== 'virtual-only') expect(el.textContent).not.toContain('请选择「仅真实屏幕」')
    expect(el.textContent).toContain('Android 11 或更高版本')
    expect(el.textContent).not.toContain('会自动连接')
    expect(el.textContent).not.toContain('分别申请访问两种屏幕')
    expect(el.textContent).toContain(scope === 'virtual-only' ? 'CUA 不会加载' : '只能申请访问真实屏幕')
    await enter(el, '虚拟屏设置')
    expect(el.textContent).toContain('Android 10 及以下')
    expect(el.textContent).not.toContain('创建虚拟屏')
    expect(create).not.toHaveBeenCalled()
    expect(setScope).not.toHaveBeenCalled()
  })

  it('旧系统全部开放只展示真实屏幕授权，不在已有虚拟屏上提供测试页或自动切换范围', async () => {
    const status = () => JSON.stringify({managed:true, enabled:true, connectorReady:true, accessibility:true,
      shell:false, supportsReal:true, realAccessibilityOnly:true, scope:'all'})
    const open = vi.fn()
    const setScope = vi.fn()
    const el = await render({getPhoneControlStatus:status,setPhoneControlStatus:status,getScreenScope:()=>'all',
      setScreenScope:setScope, vdisplayStatus:()=>JSON.stringify({state:'active',ok:true}),vdisplayReviewPage:open})
    expect(el.textContent).toContain('Android 10 及以下仅支持真实屏幕')
    expect(el.textContent).toContain('不支持 CUA 截图')
    expect(el.textContent).toContain('只能申请访问真实屏幕')
    expect(el.textContent).not.toContain('分别选择并获准访问')
    await enter(el, '虚拟屏设置')
    expect(el.textContent).not.toContain('窗口与应用')
    expect(open).not.toHaveBeenCalled()
    expect(setScope).not.toHaveBeenCalled()
  })

  it('old Android explains how to enable real screen access without changing the selected scope', async () => {
    document.documentElement.lang = 'en'
    const status = () => JSON.stringify({managed:true,enabled:true,connectorReady:false,accessibility:true,
      shell:false,supportsReal:true,realAccessibilityOnly:true,scope:'virtual-only'})
    const el = await render({getPhoneControlStatus:status,setPhoneControlStatus:status,getScreenScope:()=>'virtual-only'})
    expect(el.textContent).toContain('Select Real only and enable Accessibility')
    expect(el.textContent).toContain('CUA stays unavailable')
    await enter(el,'Advanced and diagnostics')
    expect(el.textContent).toContain('CUA virtual screens require Android 11 or later')
  })

  it('双屏托管壳按实际范围提示单屏授权，切换后只在允许虚拟屏时提供创建入口', async () => {
    let scope: Scope = 'real-only'
    const status = () => JSON.stringify({managed:true, enabled:true, connectorReady:true, accessibility:true,
      shell:false, supportsReal:true, scope})
    const create = vi.fn(() => JSON.stringify({ok:true,state:'active'}))
    const setScope = vi.fn((value: string) => { scope = value as Scope; return scope })
    const el = await render({getPhoneControlStatus:status,setPhoneControlStatus:status,
      getScreenScope:()=>scope,setScreenScope:setScope,vdisplayStatus:()=>JSON.stringify({state:'ready',ok:true}),vdisplayCreate:create})
    expect(el.textContent).toContain('会话需获准访问真实屏幕')
    expect(el.textContent).toContain('所有可见应用')
    expect(el.textContent).not.toContain('当前范围不加载 CUA')
    const all = [...el.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b=>b.textContent==='全部开放')!
    await act(async()=>{ all.click() })
    expect(setScope).toHaveBeenCalledWith('all')
    expect(el.textContent).toContain('分别选择并获准访问')
    await enter(el, '虚拟屏设置')
    const button = [...el.querySelectorAll('button')].find(b=>b.textContent==='创建虚拟屏')!
    expect(button).toBeTruthy()
    expect(create).not.toHaveBeenCalled()
    scope = 'real-only'
    await act(async()=>{ button.click() })
    expect(create).not.toHaveBeenCalled()
    expect(el.textContent).not.toContain('创建虚拟屏')
  })

  it('仅有无障碍且系统当前报告不能建屏时，不谎报已准备且不自动申请权限', async () => {
    const state = () => JSON.stringify({managed: true, enabled: true, connectorReady: true, accessibility: true, shell: false})
    const create = vi.fn()
    const el = await render({getPhoneControlStatus: state, setPhoneControlStatus: state, getScreenScope: () => 'virtual-only',
      vdisplayStatus: () => JSON.stringify({state: 'blocked'}), vdisplayCreate: create})
    expect(el.textContent).toContain('可由应用尝试创建虚拟屏，实际能力取决于系统')
    await enter(el, '虚拟屏设置')
    expect(el.textContent).not.toContain('创建虚拟屏')
    expect(create).not.toHaveBeenCalled()
  })

  it('探测失败后不复述上一次就绪提示', async () => {
    const el = await renderShizuku({ shizukuStatus: () => shizukuJson({ readyState: 'not-ready' }) })
    expect(el.textContent).toContain('用户服务不应答')
    expect(el.textContent).not.toContain('UserService 已就绪')
  })

  it('首屏顺序固定：实验开关、屏幕范围、无障碍、Shizuku、虚拟屏、高级、Root', async () => {
    const el = await render({
      getScreenScope: () => 'virtual-only',
      getVdisplayScale: () => 0.75,
      getVdisplayFloatEnabled: () => true,
      shizukuStatus: () => shizukuJson(),
      a11yStatus: () => JSON.stringify({ enabled: true }),
      rootGrantState: () => rootGrantJson(),
    })
    const rows = [...el.querySelectorAll('button.dsh-pc-row')].map((node) => node.textContent ?? '')
    expect(rows).toHaveLength(5)
    expect(rows[0]).toContain('无障碍通道')
    expect(rows[1]).toContain('Shizuku 授权')
    expect(rows[2]).toContain('虚拟屏设置')
    expect(rows[3]).toContain('高级设置与诊断')
    expect(rows[4]).toContain('Root 权限')
    // 屏幕范围是首屏第一块，横向三段顺序固定。
    const segment = el.querySelector('.dsh-pc-segment')!
    const options = [...segment.querySelectorAll('button')].map((node) => node.textContent)
    expect(options).toEqual(['仅虚拟屏幕', '仅真实屏幕', '全部开放'])
    expect(el.querySelector('[data-plugin="dev-phone-control"] > .dsh-pc-screen')).toBeTruthy()
    expect(el.querySelector('.dsh-screen-control-card')).toBeNull()
  })

  it('首屏是平背景细分隔行，不再把动作铺成按钮墙或嵌套大卡片', async () => {
    const el = await render({
      getScreenScope: () => 'virtual-only',
      getVdisplayScale: () => 0.75,
      getVdisplayFloatEnabled: () => true,
      shizukuStatus: () => shizukuJson(),
      a11yStatus: () => JSON.stringify({ enabled: true }),
      rootGrantState: () => rootGrantJson(),
    })
    expect(el.querySelectorAll('[data-plugin="dev-phone-control"] section')).toHaveLength(0)
    expect(el.querySelectorAll('button[role="radio"]')).toHaveLength(3)
    expect(el.querySelectorAll('button.dsh-dev-btn')).toHaveLength(0)
    expect(el.querySelectorAll('.dsh-pc-row')).toHaveLength(5)
  })

  it('开放屏幕范围：壳值优先，切换后写壳桥并回读', async () => {
    const state: { scope: Scope } = { scope: 'virtual-only' }
    const setScreenScope = vi.fn((scope: Scope) => { state.scope = scope })
    const getScreenScope = vi.fn(() => state.scope)
    const el = await render({ getScreenScope, setScreenScope })
    const segment = el.querySelector('[role="radiogroup"][aria-label="屏幕访问范围"]')!
    expect(segment).toBeTruthy()
    expect(segment.querySelector('[aria-checked="true"]')!.textContent).toBe('仅虚拟屏幕')
    expect(el.textContent).toContain('仅虚拟屏幕对模型开放')
    await act(async () => { (buttonByText(el, '全部开放') as HTMLButtonElement).click() })
    expect(setScreenScope).toHaveBeenCalledWith('all')
    expect(getScreenScope).toHaveBeenCalled()
    expect(segment.querySelector('[aria-checked="true"]')!.textContent).toBe('全部开放')
    expect(el.textContent).toContain('虚拟屏幕与真实屏幕都可被模型读取和控制')
  })

  /**
   * issue #1629：桥缺席时**不得**用安全默认值冒充事实。
   *
   * 旧实现把 `virtual-only` / `0.75` / `true` 当成「读到的值」显示：桌面宿主或旧壳（没有
   * getScreenScope/setScreenScope）上，页面把「仅虚拟屏幕/75%/浮窗开」当事实；用户改成
   * 「全部开放」后 setScope 静默 no-op，紧接着的 refreshScope 把值弹回且无回执。
   * 用户按一个假值做隐私决策。
   *
   * 判据是**行为**：三面都置灰 + 各有一行 data-code 的「状态不可读」；写调用不得发出。
   */
  it('桥缺席时三面如实报不可读：置灰 + 说明行，且不得把占位值当事实写回壳侧', async () => {
    const el = await render({})
    const radios = [...el.querySelectorAll<HTMLButtonElement>('button[role="radio"]')]
    expect(radios).toHaveLength(3)
    expect(radios.every((item) => item.disabled), '屏幕范围不可读时必须置灰').toBe(true)
    expect(el.querySelector('[data-code="screen-scope-unreadable"]'), '必须有一行说明为什么不可读').toBeTruthy()
    expect(el.textContent).toContain('检测中')
    expect(el.textContent).not.toContain('仅虚拟屏幕对模型开放')

    const vdisplay = await renderVdisplay({})
    const scaleSelect = vdisplay.querySelector('select[aria-label="虚拟屏分辨率档位"]') as HTMLSelectElement
    expect(scaleSelect.disabled, '档位不可读时必须置灰').toBe(true)
    expect(toggleOf(vdisplay, '虚拟屏浮窗（退后台自动显示）').disabled, '浮窗开关不可读时必须置灰').toBe(true)
    expect(vdisplay.querySelector('[data-code="vdisplay-scale-unreadable"]')).toBeTruthy()
    expect(vdisplay.querySelector('[data-code="vdisplay-float-unreadable"]')).toBeTruthy()
    expect(vdisplay.textContent).toContain('状态不可读')
  })

  /** 负控对照：桥在时同一批控件必须可读可写（否则上一条可以靠「永远置灰」蒙混过关）。 */
  it('桥在时三面可读可写（上一条不得靠永久置灰过关）', async () => {
    const state: { scope: Scope } = { scope: 'all' }
    const el = await render({
      getScreenScope: () => state.scope,
      setScreenScope: (next: Scope) => { state.scope = next },
      getVdisplayScale: () => 1,
      setVdisplayScale: () => {},
      getVdisplayFloatEnabled: () => false,
      setVdisplayFloatEnabled: () => {},
    })
    const scope = el.querySelector('button[role="radio"][aria-checked="true"]') as HTMLButtonElement
    expect(scope.disabled).toBe(false)
    expect(scope.textContent).toBe('全部开放')
    expect(el.querySelector('[data-code="screen-scope-unreadable"]')).toBeNull()
    const vdisplay = await renderVdisplay({
      getVdisplayScale: () => 1,
      getVdisplayFloatEnabled: () => false,
    })
    expect((vdisplay.querySelector('select[aria-label="虚拟屏分辨率档位"]') as HTMLSelectElement).disabled).toBe(false)
    expect(toggleOf(vdisplay, '虚拟屏浮窗（退后台自动显示）').disabled).toBe(false)
  })

  it('虚拟屏档位：读壳值并写壳桥（0.5 / 0.75 / 1）', async () => {
    let scale = 0.5
    const getVdisplayScale = vi.fn(() => scale)
    const setVdisplayScale = vi.fn((value: number) => { scale = value })
    const el = await renderVdisplay({ getVdisplayScale, setVdisplayScale })
    const select = el.querySelector('select[aria-label="虚拟屏分辨率档位"]') as HTMLSelectElement
    expect(select.value).toBe('0.5')
    await act(async () => {
      select.value = '1'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(setVdisplayScale).toHaveBeenCalledWith(1)
    expect((el.querySelector('select[aria-label="虚拟屏分辨率档位"]') as HTMLSelectElement).value).toBe('1')
  })

  it('虚拟屏浮窗：默认开，关闭写壳桥并回读', async () => {
    let enabled = true
    const getVdisplayFloatEnabled = vi.fn(() => enabled)
    const setVdisplayFloatEnabled = vi.fn((next: boolean) => { enabled = next })
    const el = await renderVdisplay({ getVdisplayFloatEnabled, setVdisplayFloatEnabled })
    const toggle = toggleOf(el, '虚拟屏浮窗（退后台自动显示）')
    expect(toggle.checked).toBe(true)
    await act(async () => { toggle.click() })
    expect(setVdisplayFloatEnabled).toHaveBeenCalledWith(false)
    expect(toggleOf(el, '虚拟屏浮窗（退后台自动显示）').checked).toBe(false)
  })

  // P5-6：与通知设置里的「悬浮球」去混淆——两处都叫「浮」，必须各说各是什么，
  // 且其中一处要点名另一处，否则用户在两个设置页之间对不上号。
  it('P5-6：浮窗命名必须点名「悬浮球」以示区分', async () => {
    const el = await renderVdisplay({ getVdisplayFloatEnabled: () => true })
    const text = el.textContent ?? ''
    expect(text).toContain('虚拟屏浮窗')
    expect(text, '必须点名通知设置里的「悬浮球」是另一个东西').toContain('悬浮球')
    expect(text, '必须说清它显示的是什么').toContain('虚拟屏画面')
  })

  it('强制销毁：前两次点击只确认，第三次才调用壳桥', async () => {
    const forceDestroyVdisplay = vi.fn(() => JSON.stringify({ ok: true, code: 'vdisplay-destroyed' }))
    const el = await renderVdisplay({ forceDestroyVdisplay })
    const button = buttonByText(el, '强制销毁虚拟屏')
    await act(async () => { button.click() })
    expect(forceDestroyVdisplay).not.toHaveBeenCalled()
    expect(button.textContent).toContain('1/3')
    await act(async () => { button.click() })
    expect(forceDestroyVdisplay).not.toHaveBeenCalled()
    expect(button.textContent).toContain('2/3')
    await act(async () => { button.click() })
    expect(forceDestroyVdisplay).toHaveBeenCalledTimes(1)
    expect(el.textContent).toContain('已强制销毁全部虚拟屏')
  })

  // P5-5：破坏性按钮必须与同页普通按钮**看得出区别**，且进入确认态后必须能退出。
  // 反证：把 className 的 danger 分支删掉、或删掉「取消」按钮，本组用例即判红。
  it('P5-5：确认态必须带危险样式，未进入确认态不得带', async () => {
    const el = await renderVdisplay({ forceDestroyVdisplay: () => JSON.stringify({ ok: true }) })
    const button = buttonByText(el, '强制销毁虚拟屏')
    expect(button.className, '未确认时是普通按钮').not.toContain('dsh-dev-danger')
    expect(button.getAttribute('data-armed')).toBe('false')
    await act(async () => { button.click() })
    expect(button.className, '进入确认态必须换成危险样式').toContain('dsh-dev-danger')
    expect(button.getAttribute('data-armed')).toBe('true')
    expect(button.getAttribute('data-stage')).toBe('1')
  })

  it('P5-5：确认态必须给取消途径，取消后不得调用壳桥', async () => {
    const forceDestroyVdisplay = vi.fn(() => JSON.stringify({ ok: true }))
    const el = await renderVdisplay({ forceDestroyVdisplay })
    const button = buttonByText(el, '强制销毁虚拟屏')
    await act(async () => { button.click() })
    const cancel = buttonByText(el, '取消')
    await act(async () => { cancel.click() })
    expect(forceDestroyVdisplay, '取消后一次都不该调用').not.toHaveBeenCalled()
    expect(button.className, '取消后回到普通样式').not.toContain('dsh-dev-danger')
    expect(button.textContent).toBe('强制销毁虚拟屏')
    // 取消是真的撤臂：再点一下只回到 1/3，而不是直接执行。
    await act(async () => { button.click() })
    expect(forceDestroyVdisplay).not.toHaveBeenCalled()
    expect(button.textContent).toContain('1/3')
  })

  // ── Shizuku 区块：状态源（0.14.1 缺陷本体）────────────────────

  it('Shizuku 状态读的是 shizukuStatus()，不是 vdisplayStatus()', async () => {
    const shizukuStatus = vi.fn(() => shizukuJson())
    const vdisplayStatus = vi.fn(() => JSON.stringify({
      ok: true, state: 'active', code: 'vdisplay-active', guidance: '虚拟屏幕 1 已激活（Android displayId=1）。', displayId: 1,
    }))
    const el = await renderShizuku({ shizukuStatus, vdisplayStatus })
    expect(shizukuStatus).toHaveBeenCalled()
    expect(el.textContent).toContain('通道就绪')
    expect(detailLine(el, 'Shizuku 特权通道'), 'Shizuku 行不得出现虚拟屏的状态码').not.toContain('vdisplay-active')
    expect((el.querySelector('[data-plugin="dev-phone-control"]') as HTMLElement).dataset.displayId).toBe('1')
    expect(el.textContent).not.toContain('Android displayId =')
  })

  it('虚拟屏 guidance 与 Shizuku guidance 相同时只显示一次（设备实测到过逐字重复）', async () => {
    const same = '未检测到 Shizuku；虚拟屏需要用户安装、启动并授权 Shizuku。'
    const el = await renderShizuku({
      shizukuStatus: () => shizukuJson({ installed: false, running: false, granted: false, bound: false, guidance: same }),
    })
    const hits = el.textContent!.split(same).length - 1
    expect(hits, '同一句话不得在页面上出现两次').toBe(1)
  })

  it('反证：只提供 vdisplayStatus 时 Shizuku 区报「状态不可读」，不冒充未安装/就绪', async () => {
    const vdisplayStatus = vi.fn(() => JSON.stringify({
      ok: true, state: 'ready', code: 'vdisplay-ready', guidance: 'Shizuku 已授权且 shell UserService 已就绪；可创建虚拟屏幕 1。',
    }))
    const el = await renderShizuku({ vdisplayStatus })
    expect(detailLine(el, 'Shizuku 特权通道')).toContain('状态不可读')
    expect(el.textContent).not.toContain('通道就绪')
    expect(queryButtonByText(el, '打开 Shizuku')).toBeUndefined()
    expect(queryButtonByText(el, '下载 Shizuku')).toBeUndefined()
    expect(queryButtonByText(el, '请求 Shizuku 授权')).toBeUndefined()
  })

  // ── Shizuku 区块：两个入口（用户定例：左下载右跳转，未装不可跳）──

  it('未安装时「打开 Shizuku」不可点；已安装时可点并拉起 Shizuku', async () => {
    const absent = await renderShizuku({
      shizukuStatus: () => shizukuJson({ installed: false, running: false, granted: false, bound: false, code: 'shizuku-absent' }),
    })
    expect(absent.textContent).toContain('未安装')
    expect(queryButtonByText(absent, '打开 Shizuku')).toBeUndefined()
    expect(buttonByText(absent, '下载 Shizuku').disabled).toBe(false)
    await unmount()

    const openShizukuManager = vi.fn(() => JSON.stringify({ ok: true }))
    const installed = await renderShizuku({
      shizukuStatus: () => shizukuJson({ running: false, granted: false, bound: false, code: 'shizuku-not-running' }),
      openShizukuManager,
    })
    const jump = buttonByText(installed, '打开 Shizuku')
    expect(jump.disabled).toBe(false)
    await act(async () => { jump.click() })
    expect(openShizukuManager).toHaveBeenCalledTimes(1)
    expect(installed.textContent).toContain('已打开 Shizuku')
  })

  it('「下载 Shizuku」走外链通道 key=shizuku-download（两入口共用一条通道）', async () => {
    const openExternalLink = vi.fn(() => JSON.stringify({ ok: true }))
    const el = await renderShizuku({
      shizukuStatus: () => shizukuJson({ installed: false, running: false, granted: false, bound: false }),
      openExternalLink,
    })
    await act(async () => { buttonByText(el, '下载 Shizuku').click() })
    expect(openExternalLink).toHaveBeenCalledWith('shizuku-download')
    expect(el.textContent).toContain('已打开 Shizuku 发布页')
  })

  // ── Shizuku 区块：重置链接（0.14.2 P1，用户现场「重启 App 也不行」）──────────

  it('「重置链接」与「刷新状态」同一行，并且真的调壳桥 resetShizukuConnection', async () => {
    const resetShizukuConnection = vi.fn(() => shizukuJson({ bound: false, binding: false, code: 'shizuku-user-service-reset' }))
    const el = await renderShizuku({ shizukuStatus: () => shizukuJson(), resetShizukuConnection })
    const reset = buttonByText(el, '重置链接')
    const refresh = buttonByText(el, '刷新状态')
    // 同一行：两者父节点相同（「与刷新状态并列，都是非破坏性」）。
    expect(reset.parentElement).toBe(refresh.parentElement)
    await act(async () => { reset.click() })
    expect(resetShizukuConnection).toHaveBeenCalledTimes(1)
    // 即时回执必须说清「做了什么 + 现在什么态 + 谁来收敛」（三态诚实，不过度承诺）。
    // 成功回执用壳侧可读事实收口，不写死「正在重建」这类无法验证的承诺。
    expect(el.textContent).toContain('通道就绪')
  })

  it('重置成功立即回读一次状态（不靠等下一拍轮询）', async () => {
    const resetShizukuConnection = vi.fn(() => shizukuJson({ bound: false, code: 'shizuku-user-service-reset' }))
    const shizukuStatus = vi.fn(() => shizukuJson())
    const el = await renderShizuku({ shizukuStatus, resetShizukuConnection })
    const before = shizukuStatus.mock.calls.length
    await act(async () => { buttonByText(el, '重置链接').click() })
    expect(shizukuStatus.mock.calls.length).toBeGreaterThan(before)
  })

  it('重置失败如实报原因与下一步，不静默也不把机器码印进正文（P3-1/P3-6）', async () => {
    const resetShizukuConnection = vi.fn(() => JSON.stringify({ ok: false, reason: 'not-installed' }))
    const el = await renderShizuku({ shizukuStatus: () => shizukuJson(), resetShizukuConnection })
    await act(async () => { buttonByText(el, '重置链接').click() })
    expect(el.textContent).toContain('重置 Shizuku 连接失败')
    expect(el.textContent).not.toContain('not-installed')
  })

  it('反证：壳桥抛错时必须给人话，不得冒泡也不得静默', async () => {
    const resetShizukuConnection = vi.fn(() => { throw new Error('bridge down') })
    const el = await renderShizuku({ shizukuStatus: () => shizukuJson(), resetShizukuConnection })
    await act(async () => { buttonByText(el, '重置链接').click() })
    // 抛错 => raw 为 undefined => settleLinkCall 走失败支（原因未登记 -> 兜底人话）。
    expect(el.textContent).toContain('重置 Shizuku 连接失败')
  })

  it('反证：旧壳没有 resetShizukuConnection 时按钮必须在场且点了给人话（不得点了没反应）', async () => {
    const el = await renderShizuku({ shizukuStatus: () => shizukuJson() })
    const reset = buttonByText(el, '重置链接')
    await act(async () => { reset.click() })
    expect(el.textContent).toContain('重置 Shizuku 连接失败')
  })

  // ── issue #471：连续启动失败必须暴露真实原因（联发科 ROM + Shizuku 13.6.0）──────────

  it('用户服务连续启动失败：状态词升级为「启动失败」，诊断日志可展开', async () => {
    const logs = [
      'E/AndroidRuntime: FATAL EXCEPTION: main',
      'E/AndroidRuntime: Process: com.dsharnessmobile.shell:dsh-vdisplay, PID: 2',
      'E/AndroidRuntime: at android.app.LoadedApk.makeApplicationInner(LoadedApk.java:1500)',
    ].join('\n')
    const el = await renderShizuku({
      shizukuStatus: () => shizukuJson({
        bound: false,
        binding: false,
        startFailed: true,
        connectFailures: 3,
        retryAfterMs: 60_000,
        code: 'shizuku-user-service-start-failed',
        guidance: 'Shizuku 用户服务连续 3 次启动即崩溃：系统 ROM 在 LoadedApk.makeApplicationInner 处抛出 NullPointerException。',
        diagnostics: logs,
      }),
    })
    expect(detailLine(el, 'Shizuku 特权通道')).toContain('用户服务启动失败')
    const details = el.querySelector('details.dsh-dev-diag')
    expect(details, '诊断日志必须是可展开的 <details>，不能默认铺满页面').toBeTruthy()
    expect(details?.querySelector('summary')?.textContent).toContain('诊断日志')
    expect(details?.querySelector('pre')?.textContent).toContain('makeApplicationInner')
  })

  it('通道正常时不显示诊断日志块（避免无噪声页面多出一节）', async () => {
    const el = await renderShizuku({ shizukuStatus: () => shizukuJson() })
    expect(el.querySelector('details.dsh-dev-diag')).toBeNull()
  })

  it('反证：重置不得新开定时器（新增常驻轮询与 T1 的 CPU 前科同族）', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const el = await renderShizuku({
      shizukuStatus: () => shizukuJson(),
      resetShizukuConnection: vi.fn(() => shizukuJson({ bound: false })),
    })
    const baselineIntervals = setIntervalSpy.mock.calls.length
    const baselineTimeouts = setTimeoutSpy.mock.calls.length
    await act(async () => { buttonByText(el, '重置链接').click() })
    expect(setIntervalSpy.mock.calls.length, '重置不得新增常驻轮询').toBe(baselineIntervals)
    expect(setTimeoutSpy.mock.calls.length, '重置不得新增定时器').toBe(baselineTimeouts)
  })

  it('反证：重置成功也不能写成「一定能修好」这类过度承诺', async () => {
    const el = await renderShizuku({
      shizukuStatus: () => shizukuJson(),
      resetShizukuConnection: vi.fn(() => shizukuJson({ bound: false })),
    })
    await act(async () => { buttonByText(el, '重置链接').click() })
    const text = el.textContent ?? ''
    for (const overPromise of ['一定能', '必定', '保证修好', '一定修好']) {
      expect(text, '不得出现过度承诺词: ' + overPromise).not.toContain(overPromise)
    }
  })
  it('「点击查看教程」是外链 key=shizuku-tutorial，且样式为蓝字下划线', async () => {
    const openExternalLink = vi.fn(() => JSON.stringify({ ok: true }))
    const el = await renderShizuku({ shizukuStatus: () => shizukuJson(), openExternalLink })
    const link = buttonByText(el, '点击查看教程')
    expect(link.className).toContain('dsh-dev-link')
    await act(async () => { link.click() })
    expect(openExternalLink).toHaveBeenCalledWith('shizuku-tutorial')
    expect(el.textContent).toContain('已用浏览器打开视频教程')
    // 样式契约：用户定例「标蓝 + 下划线」，CSS 在 dev-section.css.ts 里——断其在场。
    expect(DEV_SECTION_CSS).toMatch(/\.dsh-dev-link\s*\{[^}]*text-decoration:\s*underline/)
    expect(DEV_SECTION_CSS).toMatch(/\.dsh-dev-link\s*\{[^}]*color:\s*#4d6bfe/i)
    // 三个范围的 selector 必须等分一行（用户定例：横向三段）。
    expect(PHONE_CONTROL_CSS).toMatch(/\.dsh-pc-segment\s*\{[^}]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/)
  })

  it('外链失败给人话与下一步，不把机器码抛给用户', async () => {
    const openExternalLink = vi.fn(() => JSON.stringify({ ok: false, reason: 'no-handler' }))
    const el = await renderShizuku({
      shizukuStatus: () => shizukuJson({ installed: false, running: false, granted: false, bound: false }),
      openExternalLink,
    })
    await act(async () => { buttonByText(el, '下载 Shizuku').click() })
    expect(el.textContent).toContain('设备上没有能打开它的应用')
    expect(el.textContent, '机器码不得上屏').not.toContain('no-handler')
    expect(el.textContent).not.toContain('no-handler')
  })

  // ── 无障碍：受限设置解锁入口（0.14.1 把无调用点的能力接上）────

  it('旧桥只说明受限设置可能适用时，仍出现「解锁受限设置」并显示结果', async () => {
    const a11yStatus = vi.fn(() => JSON.stringify({
      enabled: false,
      label: 'DSH 设备控制',
      restrictedSettingsApplies: true,
      hint: '未开启：到 系统设置 → 无障碍 → 已下载的服务 里开启「DSH 设备控制」',
    }))
    const unlockRestrictedSettings = vi.fn(() => JSON.stringify({ ok: true, message: '已解锁受限设置（Shizuku 特权 shell）' }))
    const el = await renderA11y({ a11yStatus, unlockRestrictedSettings })
    expect(el.textContent).toContain('仅当系统明确提示')
    expect(el.textContent).toContain('受限设置')
    const unlock = buttonByText(el, '解锁受限设置')
    await act(async () => { unlock.click() })
    expect(unlockRestrictedSettings).toHaveBeenCalledTimes(1)
    expect(el.textContent).toContain('已解锁受限设置')
  })

  it('系统已允许但服务未连接时，不引导用户解锁受限设置', async () => {
    const state = { enabled: false, systemEnabled: true, restrictedSettingsApplies: true }
    const el = await render({ a11yStatus: () => JSON.stringify(state) })
    expect(el.textContent).toContain('已允许，未连接')
    await enter(el, '无障碍通道')
    expect(el.textContent).toContain('已允许，未连接')
    expect(el.textContent).toContain('重新连接')
    expect(el.textContent).not.toContain('受限设置')
    expect(el.textContent).not.toContain('服务已绑定。读树、操作和截图以目标屏实测为准')
  })

  it.each([
    ['enabled-unbound-never-connected', '尚无成功连接记录。'],
    ['enabled-unbound-no-disconnect-record', '上次连接后没有完整的断开记录，原因未知。'],
    ['enabled-unbound-disconnected', '上次连接已解绑。'],
  ])('保留原生诊断 %s，不用通用提示覆盖', async (healthState, hintZh) => {
    const el = await renderA11y({
      a11yStatus: () => JSON.stringify({
        enabled: false, systemEnabled: true, restrictedSettingsApplies: true,
        healthState, hintZh, hintEn: 'Disconnected.', hint: 'generic',
      }),
    })
    expect(el.textContent).toContain(hintZh)
    expect(el.textContent).not.toContain('generic')
    expect(el.textContent).not.toContain('受限设置')
  })

  it.each([
    ['zh', '无障碍通道', '无障碍设置与诊断', '系统报告崩溃', '系统将本服务列为已崩溃。', '受限设置拒绝'],
    ['en', 'Accessibility channel', 'Accessibility settings and diagnostics', 'Crash reported', 'Android listed this service as crashed.', 'Restricted settings denied'],
  ])('只接受匹配的诊断并保留显式操作（%s）', async (lang, panel, action, crashed, hint, denied) => {
    document.documentElement.lang = lang
    const state = { enabled: false, systemEnabled: true, healthState: 'enabled-unbound-crashed', hint,
      hintZh: '系统将本服务列为已崩溃。', hintEn: 'Android listed this service as crashed.' }
    const openA11ySettings = vi.fn(), unlockRestrictedSettings = vi.fn()
    const el = await renderView({ a11yStatus: () => JSON.stringify(state), openA11ySettings, unlockRestrictedSettings }, panel)
    expect(el.textContent).toContain(crashed)
    expect(el.textContent).toContain(hint)
    expect(el.querySelector('[data-failure="crashed"]')).not.toBeNull()
    expect(el.textContent?.split(lang === 'en' ? '3 seconds' : '3 秒')).toHaveLength(2)
    expect(openA11ySettings).not.toHaveBeenCalled()
    await act(async () => { buttonByText(el, action).click() })
    expect(openA11ySettings).toHaveBeenCalledWith()
    state.enabled = true
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(el.textContent).not.toContain(crashed)
    expect(el.textContent).not.toContain(hint)
    state.enabled = false
    state.healthState = 'restricted-settings-denied'
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(el.textContent).not.toContain(denied)
    state.systemEnabled = false
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(el.textContent).toContain(denied)
    expect(unlockRestrictedSettings).not.toHaveBeenCalled()
  })

  it('证据不完整时保留旧版重新连接指引', async () => {
    const el = await renderA11y({
      a11yStatus: () => JSON.stringify({
        enabled: false, systemEnabled: true, healthState: 'enabled-unbound-disconnected', hintZh: '  ', hintEn: 'Offline',
      }),
    })
    expect(el.textContent).toContain('重新连接')
  })

  it('读不到系统开关时不推断限制或提示特权操作', async () => {
    const el = await renderA11y({
      a11yStatus: () => JSON.stringify({ enabled: false, systemEnabled: null, restrictedSettingsApplies: true }),
    })
    expect(el.textContent).toContain('无法读取系统开关')
    expect(el.textContent).not.toContain('受限设置')
  })

  it('无障碍已开启时不显示解锁按钮（不给用户一个不必要的特权动作）', async () => {
    const a11yStatus = vi.fn(() => JSON.stringify({ enabled: true, restrictedSettingsApplies: true, hint: '无障碍服务已开启' }))
    const el = await renderA11y({ a11yStatus })
    expect(el.textContent).toContain('服务已绑定。读树、操作和截图以目标屏实测为准')
    expect([...el.querySelectorAll('button')].some((item) => item.textContent === '解锁受限设置')).toBe(false)
  })

  it('无障碍状态读不到时如实报「状态不可读」，不冒充「未开启」', async () => {
    const el = await renderA11y({})
    expect(el.textContent).toContain('状态不可读')
    expect(el.textContent).not.toContain('未开启：到 系统设置')
  })
  it('主/次设置页根容器都带 data-native-control-protected，模型 DOM 动作改不了用户专属权限', async () => {
    // 壳侧 NativeAppWebViewExecution 用 el.closest('[data-native-control-protected]') 拒绝动作；
    // 标记一旦漏在某一页，该页的权限控件就能被模型点掉，这是安全边界而不是样式细节。
    const bridge = {
      getScreenScope: () => 'virtual-only',
      getVdisplayScale: () => 0.75,
      getVdisplayFloatEnabled: () => true,
      shizukuStatus: () => shizukuJson(),
      a11yStatus: () => JSON.stringify({ enabled: true }),
      rootGrantState: () => rootGrantJson(),
    }
    const home = await render(bridge)
    const homeRoot = home.querySelector('[data-plugin="dev-phone-control"]')
    expect(homeRoot, '首屏根容器必须在场').toBeTruthy()
    expect(homeRoot!.hasAttribute('data-native-control-protected')).toBe(true)
    // 每个次页（无障碍/Shizuku/虚拟屏/高级/Root）的根容器同样要带标记。
    for (const title of ['无障碍通道', 'Shizuku 授权', '虚拟屏设置', '高级设置与诊断', 'Root 权限']) {
      const el = await renderView(bridge, title)
      const rootNode = el.querySelector('[data-plugin="dev-phone-control"]')
      expect(rootNode, title + ' 的根容器必须在场').toBeTruthy()
      expect(rootNode!.hasAttribute('data-native-control-protected'), title + ' 缺保护标记').toBe(true)
      await unmount()
    }
  })
+  it('原生控制审计只在高级诊断展开时读一次，首屏不读', async () => {
    const nativeControlDiagnostics = vi.fn(() => JSON.stringify({ ok: true, exchanges: 3, elapsedUs: 1200, audit: [] }))
    const bridge = {
      getScreenScope: () => 'virtual-only',
      getVdisplayScale: () => 0.75,
      getVdisplayFloatEnabled: () => true,
      shizukuStatus: () => shizukuJson(),
      a11yStatus: () => JSON.stringify({ enabled: true }),
      rootGrantState: () => rootGrantJson(),
      nativeControlDiagnostics,
    }
    const home = await render(bridge)
    expect(nativeControlDiagnostics).not.toHaveBeenCalled()
    expect(home.textContent).not.toContain('原生控制审计')
    const advanced = await renderView(bridge, '高级设置与诊断')
    expect(nativeControlDiagnostics).not.toHaveBeenCalled()
    const summary = [...advanced.querySelectorAll('summary')]
      .find((node) => node.textContent?.includes('原生控制审计'))
    expect(summary, '高级诊断里必须有原生审计的展开入口').toBeTruthy()
    const details = summary!.parentElement as HTMLDetailsElement
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')) })
    expect(nativeControlDiagnostics).toHaveBeenCalledTimes(1)
    expect(details.querySelector('pre')?.textContent).toContain('"exchanges":3')
  })

  it('原生诊断不可读时明说不可读，不渲染空白审计', async () => {
    const bridge = {
      getScreenScope: () => 'virtual-only',
      getVdisplayScale: () => 0.75,
      getVdisplayFloatEnabled: () => true,
      shizukuStatus: () => shizukuJson(),
      a11yStatus: () => JSON.stringify({ enabled: true }),
      rootGrantState: () => rootGrantJson(),
      nativeControlDiagnostics: () => { throw new Error('bridge gone') },
    }
    const advanced = await renderView(bridge, '高级设置与诊断')
    const summary = [...advanced.querySelectorAll('summary')]
      .find((node) => node.textContent?.includes('原生控制审计'))!
    const details = summary.parentElement as HTMLDetailsElement
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')) })
    expect(details.querySelector('pre')?.textContent).toContain('不可读')
  })
+  it('属主维护按当前 operationId 领结果：不匹配时不把历史结果当本次', async () => {
    const rootOwnershipResult = vi.fn((id?: string) => id === 'op-current'
      ? JSON.stringify({
        ok: true, code: 'ownership-verified', operationId: 'op-current',
        result: { ok: true, code: 'ownership-verified', scanned: 3, changed: 1 },
        state: { running: false, startedAt: 20, completedAt: 30, operationId: 'op-current' },
      })
      : JSON.stringify({ ok: false, code: 'operation-id-mismatch', reason: 'operation-id-mismatch' }))
    const bridge = {
      getScreenScope: () => 'virtual-only',
      getVdisplayScale: () => 0.75,
      getVdisplayFloatEnabled: () => true,
      shizukuStatus: () => shizukuJson(),
      a11yStatus: () => JSON.stringify({ enabled: true }),
      rootGrantState: () => rootGrantJson({
        ownership: { running: true, startedAt: 20, completedAt: 0, operationId: 'op-current', operation: 'ownership-repair' },
      }),
      rootOwnershipResult,
    }
    await renderView(bridge, 'Root 权限')
    expect(rootOwnershipResult).toHaveBeenCalled()
    expect(rootOwnershipResult.mock.calls.every(([id]) => id === 'op-current'), '轮询必须按当前 ID 读').toBe(true)
  })

  it('operationId 不符时渲染自己的状态，不冒充本次结果', async () => {
    const bridge = {
      getScreenScope: () => 'virtual-only',
      getVdisplayScale: () => 0.75,
      getVdisplayFloatEnabled: () => true,
      shizukuStatus: () => shizukuJson(),
      a11yStatus: () => JSON.stringify({ enabled: true }),
      rootGrantState: () => rootGrantJson({
        ownership: { running: true, startedAt: 20, completedAt: 0, operationId: 'op-current', operation: 'ownership-repair' },
      }),
      rootOwnershipResult: () => JSON.stringify({ ok: false, code: 'operation-id-mismatch', reason: 'operation-id-mismatch' }),
    }
    const el = await renderView(bridge, 'Root 权限')
    expect(el.textContent).toContain('进行中')
    expect(el.textContent).not.toContain('维护完成')
  })
})

describe('手机控制纯函数（文案口径）', () => {
  const ready = {
    readable: true, installed: true, running: true, granted: true, bound: true, binding: false, guidance: '',
  }

  it('shizukuStateLabel 走真实推进顺序，各态互不相同', () => {
    expect(shizukuStateLabel({ ...ready, readable: false })).toBe('状态不可读')
    expect(shizukuStateLabel({ ...ready, installed: false })).toBe('未安装')
    expect(shizukuStateLabel({ ...ready, running: false })).toBe('已安装，Shizuku 未启动')
    expect(shizukuStateLabel({ ...ready, granted: false })).toBe('已启动，尚未授权')
    expect(shizukuStateLabel({ ...ready, bound: false, binding: true })).toBe('已授权，通道建立中')
    expect(shizukuStateLabel({ ...ready, bound: false, binding: false })).toBe('已授权，通道未建立')
    expect(shizukuStateLabel(ready)).toBe('通道就绪')
  })

  it('连续启动失败是独立状态词：不得被「通道未建立」盖住，正在建立时优先', () => {
    expect(shizukuStateLabel({ ...ready, bound: false, binding: false, startFailed: true }))
      .toBe('已授权，用户服务启动失败')
    // 新一次尝试在飞时，事实是「正在建立」，不能拿先前的失败链下定论。
    expect(shizukuStateLabel({ ...ready, bound: false, binding: true, startFailed: true }))
      .toBe('已授权，通道建立中')
  })

  it('启动失败的兜底引导给出降级版本与 ADB 通道', () => {
    const text = shizukuStepHint({ ...ready, bound: false, startFailed: true })
    expect(text).toContain('13.5.4')
    expect(text).toContain('ADB')
    expect(text).toContain('诊断日志')
  })

  it('readShizuku 解析失败计数/退避/诊断；坏值回落安全默认', () => {
    window.androidBridge = {
      shizukuStatus: () => shizukuJson({
        bound: false, startFailed: true, connectFailures: 3, retryAfterMs: 60_000, diagnostics: 'stack',
      }),
    } as never
    const parsed = readShizuku()
    expect(parsed.startFailed).toBe(true)
    expect(parsed.connectFailures).toBe(3)
    expect(parsed.retryAfterMs).toBe(60_000)
    expect(parsed.diagnostics).toBe('stack')

    window.androidBridge = {
      shizukuStatus: () => shizukuJson({
        startFailed: 'true', connectFailures: '3', retryAfterMs: '60000', diagnostics: 42,
      }),
    } as never
    const bad = readShizuku()
    expect(bad.startFailed).toBe(false)
    expect(bad.connectFailures).toBe(0)
    expect(bad.retryAfterMs).toBe(0)
    expect(bad.diagnostics).toBe('')
  })

  it('每一态都给出「下一步做什么」，没有只报状态的死句', () => {
    for (const state of [
      { ...ready, readable: false },
      { ...ready, installed: false },
      { ...ready, running: false },
      { ...ready, granted: false },
      { ...ready, bound: false },
      ready,
    ]) {
      expect(shizukuStepHint(state).length).toBeGreaterThan(8)
    }
  })

  it('失败原因一律经唯一真源翻成人话（P3-1）', () => {
    // 本文件原有的局部表 LINK_REASON_LABEL 已删除——断言改指向唯一真源，避免又长出第二张表。
    expect(describeCallReason('unknown-key')).toContain('没有在本版登记')
    expect(describeCallReason('not-installed')).toContain('下载 Shizuku')
  })

  it('未知原因不得原样带出机器码（旧断言把缺陷当契约，已按 P3-1 反向）', () => {
    const text = describeCallReason('something-new')
    expect(text).not.toContain('something-new')
    expect(text.length).toBeGreaterThan(8)
  })

  it('settleLinkCall / settleUnlockCall：只有 ok 才算成功，失败必带原因', () => {
    expect(settleLinkCall(JSON.stringify({ ok: true }), '成功', '失败')).toEqual({ ok: true, text: '成功' })
    const refused = settleLinkCall(JSON.stringify({ ok: false, reason: 'insecure-url' }), '成功', '打开失败')
    expect(refused.ok).toBe(false)
    expect(refused.text).toContain('https')
    // 桥缺席（undefined）不得当成成功——静默成功正是本轮在清的缺陷形态。
    expect(settleLinkCall(undefined, '成功', '打开失败').ok).toBe(false)
    expect(settleUnlockCall(JSON.stringify({ ok: true, message: '已解锁' }))).toEqual({ ok: true, text: '已解锁' })
    expect(settleUnlockCall(JSON.stringify({ ok: false, message: '解锁失败（权限不足）' })).text).toContain('权限不足')
  })
})

/** 壳侧 rootGrantState() 的样本（字段与 RootGrant.state 一致）。 */
function rootGrantJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ok: true,
    granted: false,
    consentValid: false,
    consentVersionCode: 0,
    currentVersionCode: 100,
    channelUid: 0,
    channelRoot: true,
    canToggle: true,
    rootGranted: false,
    rootState: 'unknown',
    ownership: { running: false, startedAt: 0, completedAt: 0, overdue: false },
    honesty: '本开关是策略门与知情同意门，不是技术沙箱。',
    ...over,
  })
}

/** 壳侧 rootAccessState() 的样本（字段与 RootAccess.state 一致）。 */
function rootAccessJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ok: true,
    suExists: true,
    suPath: '/system/bin/su',
    state: 'unknown',
    uid: -1,
    granted: false,
    requesting: false,
    manager: { package: 'me.weishu.kernelsu', label: 'KernelSU', installed: true },
    guidance: '尚未检测——点「检测 root 授权」会尝试取一次 root 身份（多数管理器不会自动弹授权框，需你在管理器里允许）。',
    ...over,
  })
}

describe('AI root 权限开关（issue #262 方案 A）', () => {
  const grantedInput = (el: HTMLElement) => toggleOf(el, '授权 AI 使用 root')
  const disclaimerRow = (el: HTMLElement) => {
    const found = [...el.querySelectorAll<HTMLButtonElement>('button.dsh-pc-row')]
      .find((btn) => btn.querySelector('.dsh-gs-title')?.textContent?.trim() === 'AI root 权限免责声明')
    expect(found, '免责声明入口行必须在场').toBeTruthy()
    return found as HTMLButtonElement
  }

  it('两条 root 路径均不可用：AI 开关置灰，但免责声明入口仍可打开', async () => {
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({ channelUid: -1, channelRoot: false, canToggle: false }),
    })
    expect(grantedInput(el).disabled).toBe(true)
    expect(disclaimerRow(el).disabled).toBe(false)
    const red = el.querySelector('.dsh-dev-error[data-code="not-root-channel"]')
    expect(red, '红字必须在场').toBeTruthy()
    expect(red!.textContent).toBe(ROOT_GRANT_NOT_ROOT_TEXT)
    expect(ROOT_GRANT_NOT_ROOT_TEXT).toBe('无法在未 root 的设备上赋予该权限')
  })

  it('Shizuku 以 ADB 启动（uid 2000）：置灰 + 引导「以 root 启动」（不是未 root 红字）', async () => {
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({ channelUid: 2000, channelRoot: false, canToggle: false }),
    })
    expect(grantedInput(el).disabled).toBe(true)
    const hint = el.querySelector('[data-code="shizuku-shell-identity"]')
    expect(hint, 'shell 身份引导必须在场').toBeTruthy()
    expect(hint!.textContent).toContain('以 root 启动')
    expect(el.querySelector('.dsh-dev-error[data-code="not-root-channel"]')).toBe(null)
  })

  it('root 通道 + 未确认：无弹窗桥时置灰；有弹窗桥时点开关直接弹出免责声明且不直接写 granted', async () => {
    const elNoDialog = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({ consentValid: false }),
    })
    expect(grantedInput(elNoDialog).disabled).toBe(true)
    expect(grantedInput(elNoDialog).checked).toBe(false)
    expect(elNoDialog.querySelector('.dsh-dev-error[data-code="not-root-channel"]')).toBe(null)

    const openRootDisclaimer = vi.fn(() => JSON.stringify({ ok: true }))
    const setRootGranted = vi.fn()
    const elWithDialog = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({ consentValid: false }),
      openRootDisclaimer,
      setRootGranted,
    })
    expect(grantedInput(elWithDialog).disabled).toBe(false)
    await act(async () => { grantedInput(elWithDialog).click() })
    expect(openRootDisclaimer).toHaveBeenCalledTimes(1)
    expect(setRootGranted).not.toHaveBeenCalled()
    expect(elWithDialog.textContent).toContain('滚动到底部并等待 5 秒')
  })

  it('root 通道 + 已确认：开关可点，切换走桥并回读', async () => {
    const state = { granted: false, consent: true }
    const setRootGranted = vi.fn((on: boolean) => {
      state.granted = on
      return rootGrantJson({ granted: on, consentValid: state.consent })
    })
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({
        granted: state.granted,
        consentValid: state.consent,
      }),
      setRootGranted,
    })
    expect(grantedInput(el).disabled).toBe(false)
    // jsdom + React：checkbox 的 onChange 由 click 派发（change 只对 select 生效）。
    await act(async () => { grantedInput(el).click() })
    expect(setRootGranted).toHaveBeenCalledWith(true)
    expect(grantedInput(el).checked).toBe(true)
    expect(el.textContent).toContain('已开启 AI root 权限')
  })

  it('已授权态：开关显示为已开启', async () => {
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({ granted: true, consentValid: true }),
    })
    expect(grantedInput(el).checked).toBe(true)
    expect(grantedInput(el).disabled).toBe(false)
  })

  it('撤销免责同意写后回读并连带关闭 AI 开关', async () => {
    const state = { consent: true, granted: true }
    const rootGrantState = vi.fn(() => rootGrantJson({ granted: state.granted, consentValid: state.consent }))
    const setRootConsent = vi.fn((on: boolean) => {
      state.consent = on
      if (!on) state.granted = false
      return rootGrantState()
    })
    const setRootGranted = vi.fn()
    const el = await renderRoot({ rootGrantState, setRootConsent, setRootGranted })
    expect(grantedInput(el).checked).toBe(true)
    await act(async () => { buttonByText(el, '撤销免责同意').click() })
    expect(setRootConsent).toHaveBeenLastCalledWith(false)
    expect(grantedInput(el).checked).toBe(false)
    expect(el.textContent).toContain('已撤销同意，并同时关闭了 AI root 权限')
    expect(el.textContent).not.toContain('撤销同意失败')
    expect(queryButtonByText(el, '撤销免责同意')).toBeUndefined()
  })

  it('root 消失后仍能关闭持有的 AI 开关，也能撤销已记录同意', async () => {
    const state = { consent: true, granted: true }
    const rootGrantState = () => rootGrantJson({
      channelUid: -1, channelRoot: false, rootGranted: false,
      consentValid: state.consent, granted: state.granted,
    })
    const setRootGranted = vi.fn((on: boolean) => { state.granted = on; return rootGrantState() })
    const setRootConsent = vi.fn((on: boolean) => {
      state.consent = on
      if (!on) state.granted = false
      return rootGrantState()
    })
    const el = await renderRoot({ rootGrantState, setRootGranted, setRootConsent })
    expect(grantedInput(el).disabled).toBe(false)
    await act(async () => { grantedInput(el).click() })
    expect(setRootGranted).toHaveBeenCalledWith(false)
    expect(grantedInput(el).disabled).toBe(true)
    await act(async () => { buttonByText(el, '撤销免责同意').click() })
    expect(setRootConsent).toHaveBeenCalledWith(false)
    expect(queryButtonByText(el, '撤销免责同意')).toBeUndefined()
  })

  it.each([-1, 2000])('应用 su 已授权可替代 Shizuku root（uid=%s），未确认时点开关拉起免责声明', async (channelUid) => {
    const openRootDisclaimer = vi.fn(() => JSON.stringify({ ok: true }))
    const setRootGranted = vi.fn()
    const rootGrantState = () => rootGrantJson({ channelUid, channelRoot: false,
      rootGranted: true, rootState: 'granted', consentValid: false })
    const el = await renderRoot({ rootGrantState, openRootDisclaimer, setRootGranted })
    expect(grantedInput(el).disabled).toBe(false)
    expect(el.textContent).toContain('应用 su root')
    expect(el.querySelector('[data-code="not-root-channel"]')).toBeNull()
    expect(el.querySelector('[data-code="shizuku-shell-identity"]')).toBeNull()
    await act(async () => { grantedInput(el).click() })
    expect(openRootDisclaimer).toHaveBeenCalledTimes(1)
    expect(setRootGranted).not.toHaveBeenCalled()
    expect(grantedInput(el).checked).toBe(false)
  })

  it('应用 su 与 Shizuku root 同时存在时，可用通道优先展示「应用 su root」（与执行优先级一致）', async () => {
    const elBoth = await renderRoot({
      rootGrantState: () => rootGrantJson({ channelUid: 0, channelRoot: true, rootGranted: true }),
    })
    expect(elBoth.textContent).toContain('可用通道：应用 su root')
    expect(elBoth.textContent).not.toContain('可用通道：Shizuku root')

    const elShizukuOnly = await renderRoot({
      rootGrantState: () => rootGrantJson({ channelUid: 0, channelRoot: true, rootGranted: false }),
    })
    expect(elShizukuOnly.textContent).toContain('可用通道：Shizuku root')
  })

  // ── 2026-09-30 用户实测缺陷的回归钉（撤销同意显示「失败：原因未在本版登记」）──
  // 真因：壳侧 setConsent 回包缺 ok 字段 ⇒ settleLinkCall 判失败；拒收码又不在
  // CALL_REASON 表 ⇒ describeCallReason 落兜底。两条桩各自钉一面：
  it('结算只认 ok===true：壳侧回包缺 ok 时如实报失败（不假装成功）', () => {
    const parsed = JSON.parse(rootGrantJson({ consentValid: true, consentVersionCode: 100 })) as Record<string, unknown>
    delete parsed.ok
    const settled = settleLinkCall(JSON.stringify(parsed), '已撤销同意', '撤销同意失败')
    expect(settled.ok).toBe(false)
    expect(settled.text).toContain('撤销同意失败')
  })

  it('勾选/撤销的成功回执与拒收翻译都走真源（不再出现「未在本版登记」）', () => {
    // 成功形状（壳侧 setConsent 修后）：state + ok:true
    const ok = settleLinkCall(rootGrantJson({ ok: true, consentValid: true }), '已记录「已阅读」', '记录失败')
    expect(ok.ok).toBe(true)
    expect(ok.text).toBe('已记录「已阅读」')
    // 拒收形状（setRootGranted 未确认就开）：ok:false + reason=consent-required → 人话翻译
    const refused = settleLinkCall(
      rootGrantJson({ ok: false, reason: 'consent-required' }),
      '已开启', '开启 AI root 权限失败',
    )
    expect(refused.ok).toBe(false)
    expect(refused.text).toContain('免责声明')
    expect(refused.text).not.toContain('未在本版登记')
    // 非 root 通道拒收同理
    const notRoot = settleLinkCall(
      rootGrantJson({ ok: false, reason: 'not-root-channel', channelRoot: false }),
      '已开启', '开启 AI root 权限失败',
    )
    expect(notRoot.text).toContain('root 身份')
    expect(notRoot.text).not.toContain('未在本版登记')
  })

  it('免责声明入口行点开走本地文档通道', async () => {
    const openRootDisclaimer = vi.fn(() => JSON.stringify({ ok: true }))
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson(),
      openRootDisclaimer,
    })
    await act(async () => { disclaimerRow(el).click() })
    expect(openRootDisclaimer).toHaveBeenCalled()
  })

  it('未确认免责声明时拨开授权开关拉起原生弹窗，已开启时拨关直接关闭（不弹窗）', async () => {
    const state = { consent: false, granted: false }
    const rootGrantState = vi.fn(() => rootGrantJson({ granted: state.granted, consentValid: state.consent }))
    const openRootDisclaimer = vi.fn(() => JSON.stringify({ ok: true }))
    const setRootGranted = vi.fn((on: boolean) => {
      state.granted = on
      return rootGrantState()
    })
    const el = await renderRoot({ rootGrantState, openRootDisclaimer, setRootGranted })
    await act(async () => { grantedInput(el).click() })
    expect(openRootDisclaimer).toHaveBeenCalledTimes(1)
    expect(setRootGranted).not.toHaveBeenCalled()
    expect(el.textContent).toContain('滚动到底部并等待 5 秒')

    state.consent = true
    state.granted = true
    const el2 = await renderRoot({ rootGrantState, openRootDisclaimer, setRootGranted })
    await act(async () => { grantedInput(el2).click() })
    expect(setRootGranted).toHaveBeenCalledWith(false)
    expect(openRootDisclaimer).toHaveBeenCalledTimes(1)
  })

  it('状态不可读：开关置灰且不冒充任何状态（fail-closed 呈现）', async () => {
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      // 壳桥缺席 → readRootGrant 回落 ROOT_GRANT_UNREADABLE
    })
    expect(grantedInput(el).disabled).toBe(true)
    expect(el.textContent).toContain('状态不可读')
  })
})

describe('AI root 权限纯函数（文案与判据口径）', () => {
  const base = {
    readable: true, granted: false, consentValid: false, channelUid: 0, channelRoot: true,
    rootGranted: false, rootState: 'unknown', honesty: '',
  }

  it('rootGrantStateLabel 各态互不相同，顺序即判据顺序', () => {
    expect(rootGrantStateLabel({ ...base, readable: false })).toBe('状态不可读')
    expect(rootGrantStateLabel({ ...base, channelRoot: false })).toBe('没有可用 root 通道')
    expect(rootGrantStateLabel(base)).toBe('未授权')
    expect(rootGrantStateLabel({ ...base, granted: true })).toBe('已授权（AI 可用 root）')
    expect(rootGrantStateLabel({ ...base, channelRoot: false, rootGranted: true })).toBe('未授权')
    expect(rootGrantStateLabel({ ...base, channelRoot: false, rootGranted: true, granted: true })).toBe('已授权（AI 可用 root）')
  })

  it('canToggleRootGrant 接受任一 root 路径，但读不到或仅有状态词不能获得资格', () => {
    expect(canToggleRootGrant(base)).toBe(true)
    expect(canToggleRootGrant({ ...base, readable: false })).toBe(false)
    expect(canToggleRootGrant({ ...base, channelRoot: false, channelUid: 2000 })).toBe(false)
    expect(canToggleRootGrant({ ...base, channelRoot: false, channelUid: -1, rootGranted: true })).toBe(true)
    expect(canToggleRootGrant({ ...base, channelRoot: false, channelUid: 2000, rootGranted: true })).toBe(true)
    expect(canToggleRootGrant({ ...base, readable: false, rootGranted: true })).toBe(false)
    expect(canToggleRootGrant({ ...base, channelRoot: false, rootState: 'granted' })).toBe(false)
  })

  // issue #262 对账补（2026-09-30）：非 root 通道要**按通道身份分流**引导——
  // uid 2000 = Shizuku 以 ADB 启动（设备可能已 root）⇒ 引导「在 Shizuku 内以 root 启动」；
  // 其它 = 真未 root ⇒ 用户指定红字（逐字）。
  it('rootGrantChannelHint 按通道身份分流（2000 → 引导重启为 root；其它 → 指定红字）', () => {
    expect(rootGrantChannelHint({ ...base, channelRoot: true }).kind).toBe('none')
    const shell = rootGrantChannelHint({ ...base, channelRoot: false, channelUid: 2000 })
    expect(shell.kind).toBe('shell-identity')
    expect(shell.text).toContain('以 root 启动')
    expect(shell.text).not.toContain(ROOT_GRANT_NOT_ROOT_TEXT)
    const notRoot = rootGrantChannelHint({ ...base, channelRoot: false, channelUid: -1 })
    expect(notRoot.kind).toBe('not-root')
    expect(notRoot.text).toBe(ROOT_GRANT_NOT_ROOT_TEXT)
    expect(rootGrantChannelHint({ ...base, readable: false, channelRoot: false }).kind).toBe('none')
  })
})

describe('应用级 Root 授权面（2026-09-30 主人定例）', () => {
  it('各态状态词与判据（含 no-su / requesting / denied / timeout）', () => {
    const base = {
      readable: true, suExists: true, state: 'unknown', uid: -1, granted: false,
      requesting: false, managerLabel: 'KernelSU', managerInstalled: true, guidance: '',
    }
    expect(rootAccessStateLabel({ ...base, readable: false })).toBe('状态不可读')
    expect(rootAccessStateLabel(base)).toBe('未检测')
    expect(rootAccessStateLabel({ ...base, state: 'granted', uid: 0, granted: true })).toBe('已授权（uid 0）')
    expect(rootAccessStateLabel({ ...base, state: 'requesting', requesting: true })).toBe('正在检测授权…')
    expect(rootAccessStateLabel({ ...base, state: 'denied' })).toBe('已拒绝')
    expect(rootAccessStateLabel({ ...base, state: 'timeout' })).toBe('检测超时，请在管理器确认后重试')
    expect(rootAccessStateLabel({ ...base, state: 'no-su', suExists: false })).toContain('su')
  })

  it('请求按钮判据：有 su 且无请求在飞才可点', () => {
    const base = {
      readable: true, suExists: true, state: 'unknown', uid: -1, granted: false,
      requesting: false, managerLabel: '', managerInstalled: true, guidance: '',
    }
    expect(canRequestRoot(base)).toBe(true)
    expect(canRequestRoot({ ...base, suExists: false })).toBe(false)
    expect(canRequestRoot({ ...base, requesting: true })).toBe(false)
    expect(canRequestRoot({ ...base, readable: false })).toBe(false)
  })

  it('页面渲染：应用授权检测与折叠维护入口在场，不承诺管理器自动弹窗', async () => {
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({ rootGranted: false, rootState: 'unknown' }),
      rootAccessState: () => rootAccessJson(),
    })
    expect(detailLine(el, '1. 应用 root 授权')).toContain('未检测')
    expect(el.textContent).toContain('未检测')
    expect(el.textContent).toContain('KernelSU')
    expect(buttonByText(el, '检测 root 授权')).toBeTruthy()
    expect(buttonByText(el, '修复文件属主')).toBeTruthy()
    expect(queryButtonByText(el, '打开 Root 管理器')).toBeUndefined()
    expect(el.textContent).toContain('尚未检测')
  })

  it('检测授权走桥；无 su 时按钮禁用', async () => {
    const requestRootAccess = vi.fn(() => JSON.stringify({ ok: true, code: 'request-started' }))
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson(),
      rootAccessState: () => rootAccessJson({ state: 'denied' }),
      requestRootAccess,
    })
    await act(async () => { buttonByText(el, '检测 root 授权').click() })
    expect(requestRootAccess).toHaveBeenCalled()

    const el2 = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson(),
      rootAccessState: () => rootAccessJson({
        state: 'no-su', suExists: false,
        manager: { package: '', label: '', installed: false },
      }),
    })
    expect(buttonByText(el2, '检测 root 授权').disabled).toBe(true)
    expect(el2.textContent).toContain('本机没有可用的 su')
    expect(el2.textContent).not.toContain('Root 管理器：')
  })

  /**
   * issue #1592：「授权 AI 使用 root」在 no-su 态**连关都关不掉**。
   *
   * 缺陷形态：开关的 disabled 判据是 `!readable || state === 'no-su' || (!granted && …)`——
   * `no-su` 这一项没和「当前是否已开启」绑定。壳侧 RootAccess.state() 的判据是
   * `su == null && state != requesting → no-su`，而 granted 是 SharedPreferences 持久化的，两者独立。
   * 已 root 设备上开启 AI root → 卸载 root / 加进 Magisk DenyList → 回设置页：开关 ON 但灰、
   * 点不动，无法从本页收回已生效的 root 授权。
   *
   * 已授权时可以收回。开启时单独验证 Root Shizuku 和无可用通道两种情形。
   */
  it('no-su 且已开启：开关必须可点（收回授权不依赖 su）', async () => {
    const rootGrantOff = vi.fn()
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({ granted: true, consentValid: true, channelRoot: false, rootGranted: false }),
      rootAccessState: () => rootAccessJson({ state: 'no-su', suExists: false }),
      setRootGranted: rootGrantOff,
    })
    const toggle = toggleOf(el, '授权 AI 使用 root')
    expect(toggle.checked, '已开启的授权必须显示为开').toBe(true)
    expect(toggle.disabled, 'no-su 只约束「开」，不约束「关」').toBe(false)
    // 红字改成「可关闭」口径：不得再说「重试也不会成功」（此时用户要做的是关掉它）。
    const hint = el.querySelector('[data-code="root-no-su"]')
    expect(hint, 'no-su 仍要解释为什么读不到 su').toBeTruthy()
    expect(hint!.textContent).toContain('关闭')
    expect(hint!.textContent).not.toContain('重试也不会成功')
    await act(async () => { toggle.click() })
    expect(rootGrantOff, '关掉必须真的调用壳侧写接口').toHaveBeenCalledWith(false)
  })

  it('没有 Root 通道且未开启：开关置灰并解释 su 不可用', async () => {
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({ granted: false, consentValid: true, channelRoot: false, rootGranted: false }),
      rootAccessState: () => rootAccessJson({ state: 'no-su', suExists: false }),
    })
    expect(toggleOf(el, '授权 AI 使用 root').disabled).toBe(true)
    const hint = el.querySelector('[data-code="root-no-su"]')
    expect(hint!.textContent).toContain('重试也不会成功')
  })

  it.each([false, true])('Root Shizuku 可独立使用，免责声明已确认=%s', async (consentValid) => {
    const setRootGranted = vi.fn(() => rootGrantJson({ granted: true, consentValid, channelUid: 0, channelRoot: true, rootGranted: false }))
    const requestRootAccess = vi.fn()
    const el = await renderRoot({
      shizukuStatus: () => shizukuJson(),
      rootGrantState: () => rootGrantJson({ granted: false, consentValid, channelUid: 0, channelRoot: true, rootGranted: false }),
      rootAccessState: () => rootAccessJson({ state: 'no-su', suExists: false }),
      setRootGranted,
      requestRootAccess,
    })
    const toggle = toggleOf(el, '授权 AI 使用 root')
    expect(toggle.disabled).toBe(!consentValid)
    expect(el.querySelector('[data-code="root-no-su"]')).toBeNull()
    await act(async () => { toggle.click() })
    expect(setRootGranted.mock.calls).toEqual(consentValid ? [[true]] : [])
    expect(requestRootAccess).not.toHaveBeenCalled()
  })

  it('Root 设置分为应用授权、AI 免责开关、折叠维护三组，互不混淆', async () => {
    const el = await renderRoot({ rootGrantState: () => rootGrantJson(), rootAccessState: () => rootAccessJson() })
    const card = el.querySelector('section[aria-label="Root 权限设置"]')!
    const groups = [...card.children].filter((node) => node.matches('.dsh-root-step, details.dsh-root-maintenance'))
    expect(groups).toHaveLength(3)
    expect(groups[0]!.textContent).toContain('1. 应用 root 授权')
    expect(groups[0]!.querySelector('input')).toBeNull()
    expect(groups[1]!.textContent).toContain('2. AI root 权限')
    expect(groups[1]!.querySelectorAll('button[role="switch"]')).toHaveLength(1)
    const maintenance = groups[2] as HTMLDetailsElement
    expect(maintenance.open).toBe(false)
    expect(maintenance.querySelector('summary')!.textContent).toBe('文件属主维护')
    expect(maintenance.textContent).toContain('不改变 AI 授权')
    expect(maintenance.querySelector('input')).toBeNull()
  })
})

function ownershipStatus(over: Partial<Parameters<typeof describeOwnershipRepair>[0]> = {}): Parameters<typeof describeOwnershipRepair>[0] {
  return { readable: true, running: false, overdue: false, startedAt: 10, completedAt: 20, result: undefined, ...over }
}

const completedRepair = {
  ok: true, checked: 42, healed: 3, failures: 0, remaining: 0,
  truncated: false, deadlineExceeded: false, unverifiedMutations: 0,
}

describe('Root 桥回执形状与失败呈现', () => {
  it.each([undefined, '', '{', 'null', '[]', '[{"ok":true}]', 'true', '"granted"', '42'])
    ('非对象或坏 JSON 不能获得 root 状态资格：%s', (raw) => {
      expect(parseRootReply(raw)).toBeUndefined()
      window.androidBridge = {
        rootGrantState: () => raw, rootAccessState: () => raw, shizukuStatus: () => raw,
      } as never
      expect(readRootGrant().readable).toBe(false)
      expect(readRootAccess().readable).toBe(false)
      expect(readShizuku().readable).toBe(false)
      expect(settleLinkCall(raw, '已完成', '操作失败').ok).toBe(false)
    })

  it.each(['{}', '{"granted":"true","state":4,"installed":"true"}'])
    ('必需字段缺失或类型错误不能冒充可读：%s', (raw) => {
      window.androidBridge = {
        rootGrantState: () => raw, rootAccessState: () => raw, shizukuStatus: () => raw,
      } as never
      expect(readRootGrant().readable).toBe(false)
      expect(readRootAccess().readable).toBe(false)
      expect(readShizuku().readable).toBe(false)
    })

  it.each([
    { label: 'null', ownership: null }, { label: '数组', ownership: [] },
    { label: '字符串', ownership: 'running' }, { label: '非布尔 running', ownership: { running: 'true' } },
    { label: '缺 running', ownership: { startedAt: 10 } },
  ])('坏 ownership $label 不能制造维护完成', ({ ownership }) => {
    window.androidBridge = { rootGrantState: () => rootGrantJson({ ownership }) } as never
    const parsed = readRootGrant()
    expect(parsed.readable).toBe(true)
    expect(parsed.ownership?.readable).toBe(false)
    expect(describeOwnershipRepair(parsed.ownership!)).toBeUndefined()
  })

  it('坏 root 状态在页面上不可读，授权开关不可点，文档入口仍保留', async () => {
    const el = await renderRoot({ rootGrantState: () => '[{"granted":true}]', rootAccessState: () => 'null' })
    expect(detailLine(el, '2. AI root 权限')).toContain('状态不可读')
    expect(toggleOf(el, '授权 AI 使用 root').disabled).toBe(true)
    const docRow = [...el.querySelectorAll<HTMLButtonElement>('button.dsh-pc-row')]
      .find((btn) => btn.querySelector('.dsh-gs-title')?.textContent?.trim() === 'AI root 权限免责声明')
    expect(docRow).toBeTruthy()
    expect(docRow!.disabled).toBe(false)
  })

  it.each([
    { label: '缺 ok', raw: '{"consentValid":true}' },
    { label: '非布尔 ok', raw: '{"ok":"true"}' },
    { label: '坏 JSON', raw: '{' },
    { label: '未知拒绝码', raw: '{"ok":false,"reason":"future-native-private-code"}' },
    { label: '拒收', raw: '{"ok":false,"reason":"consent-required"}' },
  ])('撤销同意写入 $label 不谎报成功也不泄漏机器码', async ({ raw }) => {
    const el = await renderRoot({ rootGrantState: () => rootGrantJson({ consentValid: true }), setRootConsent: () => raw })
    await act(async () => { buttonByText(el, '撤销免责同意').click() })
    const receipt = el.querySelector('.dsh-root-step [role="status"]')!
    expect(receipt.className).toContain('dsh-dev-error')
    expect(receipt.textContent).toContain('撤销同意失败')
    expect(receipt.textContent).not.toContain('future-native-private-code')
    expect(receipt.textContent).not.toContain('已撤销同意')
  })

  it('request-started 是等待而非已开启；当前同意失效后不得自动续开', async () => {
    // Keep the scheduler's deadlines and timeout advancement on the same clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    let consentValid = true
    let rootGranted = false
    const setRootGranted = vi.fn(() => rootGrantJson({ ok: false, code: 'request-started', requesting: true }))
    const el = await renderRoot({
      rootGrantState: () => rootGrantJson({ consentValid, rootGranted }),
      rootAccessState: () => rootAccessJson({ state: rootGranted ? 'granted' : 'requesting', granted: rootGranted, requesting: !rootGranted }),
      setRootGranted,
    })
    await act(async () => { toggleOf(el, '授权 AI 使用 root').click() })
    expect(el.textContent).toContain('正在检测 root 授权')
    expect(el.textContent).not.toContain('开启 AI root 权限失败')
    expect(el.textContent).not.toContain('已开启 AI root 权限：')
    consentValid = false
    await act(async () => { vi.advanceTimersByTime(2_000) })
    rootGranted = true
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(setRootGranted).toHaveBeenCalledTimes(1)
    expect(toggleOf(el, '授权 AI 使用 root').checked).toBe(false)
  })

  it('检测应用 root 成功只更新事实面，不自动开启 AI 策略门', async () => {
    // Keep the scheduler's deadlines and timeout advancement on the same clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    let rootGranted = false
    const setRootGranted = vi.fn()
    const requestRootAccess = vi.fn(() => JSON.stringify({ ok: true, code: 'request-started' }))
    const el = await renderRoot({
      rootGrantState: () => rootGrantJson({ channelRoot: false, channelUid: -1, rootGranted, consentValid: true }),
      rootAccessState: () => rootAccessJson({ state: rootGranted ? 'granted' : 'unknown', granted: rootGranted }),
      requestRootAccess, setRootGranted,
    })
    await act(async () => { buttonByText(el, '检测 root 授权').click() })
    expect(el.textContent).toContain('检测成功不代表 AI root 开关已开启')
    rootGranted = true
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(detailLine(el, '1. 应用 root 授权')).toContain('已授权（uid 0）')
    expect(setRootGranted).not.toHaveBeenCalled()
    expect(toggleOf(el, '授权 AI 使用 root').checked).toBe(false)
  })
})

describe('文件属主维护异步结算（rootGrant.ownership）', () => {
  it('提交只表示进行中，单飞禁重复；2s root 轮询才呈现真实结算', async () => {
    // Keep the scheduler's deadlines and timeout advancement on the same clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    let ownership: Record<string, unknown> = { running: false, startedAt: 0, completedAt: 0 }
    const rootGrantState = vi.fn(() => rootGrantJson({ ownership }))
    const repairRootOwnership = vi.fn(() => {
      ownership = { running: true, startedAt: 10, completedAt: 0, overdue: false }
      return JSON.stringify({ ok: true, code: 'repair-started', ...ownership })
    })
    const setRootGranted = vi.fn()
    const setRootConsent = vi.fn()
    const el = await renderRoot({ rootGrantState, repairRootOwnership, setRootGranted, setRootConsent })
    const before = rootGrantState.mock.calls.length
    await act(async () => { buttonByText(el, '修复文件属主').click() })
    expect(rootGrantState.mock.calls.length).toBeGreaterThan(before)
    expect(buttonByText(el, '属主维护进行中').disabled).toBe(true)
    expect(el.textContent).toContain('结果会自动刷新')
    expect(el.textContent).not.toContain('文件属主维护完成')
    await act(async () => { buttonByText(el, '属主维护进行中').click() })
    expect(repairRootOwnership).toHaveBeenCalledTimes(1)
    ownership = { running: false, startedAt: 10, completedAt: 20, result: completedRepair }
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(el.textContent).toContain('文件属主维护完成（检查 42 项 / 修复 3 项 / 失败 0 项）')
    expect(el.textContent).toContain('未进行 SELinux 重标记')
    expect(buttonByText(el, '修复文件属主').disabled).toBe(false)
    expect(setRootGranted).not.toHaveBeenCalled()
    expect(setRootConsent).not.toHaveBeenCalled()
  })

  it('已有后台维护由 rootGrant 读面恢复，不依赖本页点击或 rootAccess.ownership', async () => {
    const el = await renderRoot({
      rootGrantState: () => rootGrantJson({ ownership: { running: true, startedAt: 10, completedAt: 0, overdue: true } }),
      rootAccessState: () => rootAccessJson({ ownership: { running: false, startedAt: 10, completedAt: 20, result: completedRepair } }),
    })
    expect(buttonByText(el, '属主维护进行中').disabled).toBe(true)
    const receipt = el.querySelector('.dsh-root-maintenance [role="status"]')!
    expect(receipt.className).toContain('dsh-dev-error')
    expect(receipt.textContent).toContain('特权工作结果仍不明，已暂停新派发和维护')
    expect(el.textContent).not.toContain('文件属主维护完成')
  })

  it('作业在提交回包前已完成时，仍只按完整原生 result 结算', async () => {
    const repairRootOwnership = vi.fn(() => JSON.stringify({
      ok: true, code: 'repair-started', running: false, startedAt: 10, completedAt: 20, result: completedRepair,
    }))
    const el = await renderRoot({ rootGrantState: () => rootGrantJson(), repairRootOwnership })
    await act(async () => { buttonByText(el, '修复文件属主').click() })
    expect(el.textContent).toContain('文件属主维护完成（检查 42 项 / 修复 3 项 / 失败 0 项）')
    expect(el.textContent).not.toContain('启动文件属主维护失败')
  })

  it('有历史成功记录时，本次失败的红字仍必须出现（issue #1376）', async () => {
    // Keep the scheduler's deadlines and timeout advancement on the same clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    // 设备上以前成功修过一次：轮询里**永远**有一条旧的 completed 记录。
    // 只按「现在是不是 completed」判自愈，会把刚出现的红字在下一个 tick 立刻抹掉。
    let ownership: Record<string, unknown> = { running: false, startedAt: 10, completedAt: 20, result: completedRepair }
    const rootGrantState = vi.fn(() => rootGrantJson({ ownership }))
    // 第一次点击被壳侧拒绝（例如 root 未授权）→ 红字
    const repairRootOwnership = vi.fn(() => JSON.stringify({ ok: false, code: 'denied', reason: 'root-missing' }))
    const el = await renderRoot({ rootGrantState, repairRootOwnership, setRootGranted: vi.fn(), setRootConsent: vi.fn() })
    await act(async () => { buttonByText(el, '修复文件属主').click() })
    expect(el.textContent).toContain('启动文件属主维护失败')
    // 旧记录原样再来一次（没有推进）：红字必须留着。
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(el.textContent).toContain('启动文件属主维护失败')
    // 真正推进：新的 startedAt 且 running —— 这时才允许清除。
    ownership = { running: true, startedAt: 30, completedAt: 0, overdue: false }
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(el.textContent).not.toContain('启动文件属主维护失败')
    expect(buttonByText(el, '属主维护进行中').disabled).toBe(true)
    // 再刷成 completed：仍不得回退到失败文案
    ownership = { running: false, startedAt: 30, completedAt: 40, result: completedRepair }
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(el.textContent).not.toContain('启动文件属主维护失败')
    expect(el.textContent).toContain('文件属主维护完成')
  })

  it('ownership 不可读时点失败，历史成功记录不得清掉红字（issue #1518）', async () => {
    // Keep the scheduler's deadlines and timeout advancement on the same clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    // 壳侧回包形态不符 ⇒ ownership 不可读（readable=false）。此时基线无从谈起。
    let ownership: Record<string, unknown> = { startedAt: 10 }
    const rootGrantState = vi.fn(() => rootGrantJson({ ownership }))
    const repairRootOwnership = vi.fn(() => JSON.stringify({ ok: false, code: 'denied', reason: 'root-missing' }))
    const el = await renderRoot({ rootGrantState, repairRootOwnership, setRootGranted: vi.fn(), setRootConsent: vi.fn() })
    expect(readRootGrant().ownership?.readable).toBe(false)
    await act(async () => { buttonByText(el, '修复文件属主').click() })
    expect(el.textContent).toContain('启动文件属主维护失败')
    // 轮询读到一条**历史**成功记录（startedAt=10 / completedAt=20）。本次没有新 run：
    // 旧判据 base={0,0} ⇒ 10 > 0 成立 ⇒ 红字被清，失败被历史成功掩盖。
    ownership = { running: false, startedAt: 10, completedAt: 20, result: completedRepair }
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(el.textContent).toContain('启动文件属主维护失败')
  })

  it('不可读基线下仍要能自愈：轮询读到活的 running 必须清红字（#1376 不得被 #1518 修法关掉）', async () => {
    // Keep the scheduler's deadlines and timeout advancement on the same clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    // 与上一条同一个起点（点击时不可读 ⇒ 没有可比基线），区别在于轮询随后读到**真的在跑**。
    // 「不可读就不记基线」如果实现成「没有基线就永不清除」，等于用关掉自愈来修 #1518——
    // 那会把 #1376 打回原形（红字永不消失）。这条判据守的就是这个反方向。
    let ownership: Record<string, unknown> = { startedAt: 10 }
    const rootGrantState = vi.fn(() => rootGrantJson({ ownership }))
    const repairRootOwnership = vi.fn(() => JSON.stringify({ ok: false, code: 'denied', reason: 'root-missing' }))
    const el = await renderRoot({ rootGrantState, repairRootOwnership, setRootGranted: vi.fn(), setRootConsent: vi.fn() })
    await act(async () => { buttonByText(el, '修复文件属主').click() })
    expect(el.textContent).toContain('启动文件属主维护失败')
    // 轮询读到活的 running（不是历史 completed）：这是「真的有一次新 run」的活证据。
    ownership = { running: true, startedAt: 30, completedAt: 0, overdue: false }
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(el.textContent).not.toContain('启动文件属主维护失败')
    expect(buttonByText(el, '属主维护进行中').disabled).toBe(true)
  })

  it('repair-running 回执沿用同一个单飞作业，不宣称已修复', async () => {
    const pending = { running: true, startedAt: 10, completedAt: 0, overdue: false }
    const repairRootOwnership = vi.fn(() => JSON.stringify({ ok: true, code: 'repair-running', ...pending }))
    const el = await renderRoot({ rootGrantState: () => rootGrantJson(), repairRootOwnership })
    await act(async () => { buttonByText(el, '修复文件属主').click() })
    expect(buttonByText(el, '属主维护进行中').disabled).toBe(true)
    expect(el.textContent).toContain('结果会自动刷新')
    expect(el.textContent).not.toContain('文件属主维护完成')
    expect(repairRootOwnership).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: '旧同步计数回包', raw: JSON.stringify(completedRepair) },
    { label: '坏 JSON', raw: '{' },
    { label: '数组', raw: '[{"ok":true,"code":"repair-started"}]' },
    { label: '未知提交码', raw: '{"ok":true,"code":"future-repair-code"}' },
    { label: '未确认配置', raw: '{"ok":false,"reason":"shizuku-configuration-required"}' },
    { label: '确认码但无作业状态', raw: '{"ok":true,"code":"repair-started"}' },
    { label: 'running 类型错误', raw: '{"ok":true,"code":"repair-running","running":"true","startedAt":10}' },
    { label: '无开始时间', raw: '{"ok":true,"code":"repair-started","running":true,"startedAt":0}' },
    { label: '停止但无结算', raw: '{"ok":true,"code":"repair-started","running":false,"startedAt":10,"completedAt":20}' },
  ])('$label 不能当作完成维护', async ({ raw }) => {
    const repairRootOwnership = vi.fn(() => raw)
    const el = await renderRoot({ rootGrantState: () => rootGrantJson(), repairRootOwnership })
    await act(async () => { buttonByText(el, '修复文件属主').click() })
    const receipt = el.querySelector('.dsh-root-maintenance [role="status"]')!
    expect(receipt.className).toContain('dsh-dev-error')
    expect(receipt.textContent).toContain('启动文件属主维护失败')
    expect(receipt.textContent).not.toContain('future-repair-code')
    expect(el.textContent).not.toContain('文件属主维护完成')
  })

  it.each([
    { label: '结算缺席', result: undefined },
    { label: '条目失败', result: { ...completedRepair, ok: false, failures: 2, reason: 'repair-item-failed' } },
    { label: '截断', result: { ...completedRepair, truncated: true, reason: 'repair-truncated' } },
    { label: '截止时间耗尽', result: { ...completedRepair, deadlineExceeded: true, reason: 'repair-deadline' } },
    { label: '变更未验证', result: { ...completedRepair, unverifiedMutations: 1, reason: 'repair-unverified' } },
    { label: '非布尔成功', result: { ...completedRepair, ok: 'true' } },
    { label: '缺检查计数', result: { ...completedRepair, checked: undefined } },
    { label: '负修复计数', result: { ...completedRepair, healed: -1 } },
    { label: '小数计数', result: { ...completedRepair, checked: 1.5 } },
    { label: '仍有残留', result: { ...completedRepair, remaining: 1 } },
    { label: '缺截断标记', result: { ...completedRepair, truncated: undefined } },
    { label: '缺截止时间标记', result: { ...completedRepair, deadlineExceeded: undefined } },
    { label: '未知跳过原因', result: { ...completedRepair, ok: false, skipped: 'future-native-skip' } },
    { label: '未知失败', result: { ok: false, code: 'private-unregistered-native-error' } },
  ])('$label 在 root 读回后如实呈现未完成', async ({ result }) => {
    const el = await renderRoot({ rootGrantState: () => rootGrantJson({
      ownership: { running: false, startedAt: 10, completedAt: 20, result },
    }) })
    const receipt = el.querySelector('.dsh-root-maintenance [role="status"]')!
    expect(receipt.className).toContain('dsh-dev-error')
    expect(receipt.textContent).toMatch(/未完成|结果不可读/)
    expect(receipt.textContent).not.toContain('private-unregistered-native-error')
    expect(el.textContent).not.toContain('文件属主维护完成')
  })

  it('未开始/不可读无成功回执；进行中、未知、跳过与验证完成明确区分', () => {
    expect(describeOwnershipRepair(ownershipStatus({ readable: false }))).toBeUndefined()
    expect(describeOwnershipRepair(ownershipStatus({ startedAt: 0 }))).toBeUndefined()
    expect(describeOwnershipRepair(ownershipStatus({ running: true }))?.ok).toBeUndefined()
    expect(describeOwnershipRepair(ownershipStatus({ running: true, overdue: true }))?.ok).toBe(false)
    expect(describeOwnershipRepair(ownershipStatus())?.ok).toBe(false)
    const skipped = describeOwnershipRepair(ownershipStatus({ result: { ok: true, skipped: 'no-root-path' } }))!
    expect(skipped.text).toContain('未执行属主变更')
    expect(skipped.text).not.toContain('维护完成')
    expect(describeOwnershipRepair(ownershipStatus({ result: completedRepair }))?.ok).toBe(true)
    const malformed = describeOwnershipRepair(ownershipStatus({ result: { ok: false, checked: -1, healed: Number.NaN, failures: '0' } }))!
    expect(malformed.ok).toBe(false)
    expect(malformed.text).toContain('检查 未知 项 / 修复 未知 项 / 失败 未知 项')
  })
})

/**
 * issue #1377：root 授权等待的**终态收敛**。
 *
 * 判据要钉住「三种终态可辨」，而不是只验「pending 被关掉」——后者在三种状态下表现完全一样，
 * 那正是缺陷（文案一直停在「正在检测 root 授权」）。
 */
describe('root 授权终态（issue #1377）', () => {
  it('已拒绝：可重试，且文案指明去 Root 管理器改', () => {
    const terminal = rootGrantTerminal('denied')
    expect(terminal?.code).toBe('root-denied')
    expect(terminal?.retryable).toBe(true)
    expect(terminal?.text).toContain('拒绝')
    expect(terminal?.text).toContain('Root 管理器')
  })

  it('超时：可重试，文案明写「再点一次」', () => {
    const terminal = rootGrantTerminal('timeout')
    expect(terminal?.code).toBe('root-grant-timeout')
    expect(terminal?.retryable).toBe(true)
    expect(terminal?.text).toContain('超时')
    expect(terminal?.text).toContain('重试')
  })

  it('本机没有 su：不可重试，且必须说明原因（不是只写「不可用」）', () => {
    const terminal = rootGrantTerminal('no-su')
    expect(terminal?.code).toBe('root-no-su')
    // 这一态重试永远不会成功——与 denied 必须分开，否则用户会反复点。
    expect(terminal?.retryable).toBe(false)
    expect(terminal?.text).toContain('没有 su')
    expect(terminal?.text).toContain('不是权限问题')
  })

  it('非终态不产生文案（不得把 granted/requesting 画成失败）', () => {
    expect(rootGrantTerminal('granted')).toBeNull()
    expect(rootGrantTerminal('requesting')).toBeNull()
    expect(rootGrantTerminal('unknown')).toBeNull()
    expect(rootGrantTerminal('')).toBeNull()
  })

  /**
   * issue #1593：旧用例只断言「超时常量有限」——**常量有限不等于等待有上界**。
   *
   * 判据必须落在**时间推进后的真实状态**上：点开关 → 壳侧回 request-started（进入 pending）
   * → 推到超时点 → 文案必须等于 rootGrantTerminal('timeout').text（终态可辨），
   * → 再推进 2s → setRootGranted 调用次数不再增长（等待已收口，不会无限续开）。
   *
   * 负控（实跑过）：删掉 phone-control.tsx 里那个 setTimeout 后，本用例在「超时文案」处变红。
   */
  it('等待有上界：推进到超时点后落到 timeout 终态文案，且不再续开', async () => {
    // Keep the scheduler's deadlines and timeout advancement on the same clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const setRootGranted = vi.fn(() => rootGrantJson({ ok: false, code: 'request-started', requesting: true }))
    const el = await render({
      rootGrantState: () => rootGrantJson({ consentValid: true, rootGranted: false }),
      rootAccessState: () => rootAccessJson({ state: 'requesting', granted: false, requesting: true }),
      setRootGranted,
    })
    // #1730 之后 root 授权面收进了「Root 权限」二级页（主列表只留入口行）。
    // 旧用例直接在主列表上找开关 —— 找不到时 toggleOf 抛「找不到开关」，
    // 看起来像开关没渲染，实际是**没进那一页**。先走用户真实路径进页，再点开关。
    await enter(el, 'Root 权限')
    await act(async () => { toggleOf(el, '授权 AI 使用 root').click() })
    // 前置：确实进了 pending（否则下面的超时断言会因「压根没等」而假绿）。
    expect(setRootGranted).toHaveBeenCalledTimes(1)
    expect(el.textContent).toContain('正在检测 root 授权')

    // 差一拍：还没到超时点，文案必须仍停在「正在检测」（证明上界不是靠立刻收口凑出来的）。
    await act(async () => { vi.advanceTimersByTime(ROOT_GRANT_PENDING_TIMEOUT_MS - 1) })
    expect(el.textContent).toContain('正在检测 root 授权')

    // 到点：必须收敛到 timeout 终态，而不是回到「未授权」或继续挂着。
    await act(async () => { vi.advanceTimersByTime(1) })
    const timeoutText = rootGrantTerminal('timeout')!.text
    expect(el.textContent).toContain(timeoutText)
    expect(el.textContent).not.toContain('正在检测 root 授权')
    // 终态是可重试的，但**不能被等待逻辑自己重放**——开关回到关闭。
    expect(toggleOf(el, '授权 AI 使用 root').checked).toBe(false)

    // 再推进 2s（多个轮询拍）：收口后不得再发起新的开启请求。
    await act(async () => { vi.advanceTimersByTime(2_000) })
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(setRootGranted).toHaveBeenCalledTimes(1)
  })
})

describe('手机控制页即时语言与首屏收敛', () => {
  const readyBridge = () => ({
    getScreenScope: () => 'virtual-only',
    getVdisplayScale: () => 0.75,
    getVdisplayFloatEnabled: () => true,
    shizukuStatus: () => shizukuJson(),
    a11yStatus: () => JSON.stringify({ enabled: true }),
    rootGrantState: () => rootGrantJson(),
    rootAccessState: () => rootAccessJson(),
  })

  it('切换 <html lang> 后无需重挂载即换成英文，再切回中文', async () => {
    document.documentElement.lang = 'zh'
    const el = await render(readyBridge())
    expect(el.textContent).toContain('屏幕访问范围')
    // MutationObserver 回调不在 React 事件批里；让 effect 的观察在同一瞬间生效。
    await act(async () => {
      document.documentElement.lang = 'en'
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(el.textContent).toContain('Screen access')
    expect(el.textContent).toContain('Accessibility channel')
    expect(el.textContent).not.toContain('屏幕访问范围')
    await act(async () => {
      document.documentElement.lang = 'zh'
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(el.textContent).toContain('屏幕访问范围')
  })

  it('首屏不铺按钮墙：只有实验开关、三段 selector 与五行导航，动作都收进次级视图', async () => {
    const el = await render(readyBridge())
    const buttons = [...el.querySelectorAll('button')]
    expect(buttons).toHaveLength(9)
    expect(el.querySelectorAll('[data-dsh-cua-gate] [role="switch"]:disabled')).toHaveLength(1)
    expect(el.querySelectorAll('.dsh-pc-segment button')).toHaveLength(3)
    expect(el.querySelectorAll('button.dsh-pc-row')).toHaveLength(5)
    expect(el.querySelectorAll('details')).toHaveLength(0)
    expect(el.textContent).not.toContain('解锁受限设置')
    expect(el.textContent).not.toContain('修复文件属主')
    expect(el.textContent).not.toContain('请求 Shizuku 授权')
    // 每段范围说明只有一句。
    expect(el.querySelectorAll('.dsh-pc-scope-line')).toHaveLength(1)
  })

  it('Root 行在首屏最后，未 Root 时只给一行本机不可用与授权详情入口', async () => {
    const el = await render({
      ...readyBridge(),
      rootGrantState: () => rootGrantJson({ channelUid: -1, channelRoot: false, rootGranted: false }),
      rootAccessState: () => rootAccessJson({ state: 'no-su', suExists: false }),
    })
    const rows = [...el.querySelectorAll('button.dsh-pc-row')]
    expect(rows[rows.length - 1]!.textContent).toContain('Root 权限')
    expect(rows[rows.length - 1]!.textContent).toContain('本机不可用')
    expect(el.textContent).not.toContain('无法在未 root 的设备上赋予该权限')
    await enter(el, 'Root 权限')
    expect(el.textContent).toContain('无法在未 root 的设备上赋予该权限')
  })

  it.each([true, false])('按 requested=%s 区分请求派发和实际授权', async (requested) => {
    const status = { installed: true, running: true, granted: false, bound: false }
    const requestShizukuPermission = vi.fn(() => JSON.stringify({ ...status, requested }))
    const el = await renderShizuku({
      shizukuStatus: () => shizukuJson(status),
      requestShizukuPermission,
    })
    const button = [...el.querySelectorAll('button')].find(b => b.textContent === '请求 Shizuku 授权')!
    await act(async () => { button.click() })
    expect(requestShizukuPermission).toHaveBeenCalledTimes(1)
    expect(el.textContent).toContain(requested ? '已发起 Shizuku 授权请求' : '未能发起 Shizuku 授权请求')
    expect(el.textContent).not.toContain('请求 Shizuku 授权失败')
    expect(el.textContent).not.toContain('通道已就绪')
  })

  it('Shizuku 依据 installed/running/granted 只给一个显式入口，绝不自动请求', async () => {
    const requestShizukuPermission = vi.fn(() => JSON.stringify({ ok: true }))
    const states = [
      { over: { installed: false, running: false, granted: false, bound: false }, label: '下载 Shizuku' },
      { over: { installed: true, running: false, granted: false, bound: false }, label: '打开 Shizuku' },
      { over: { installed: true, running: true, granted: false, bound: false }, label: '请求 Shizuku 授权' },
    ] as const
    for (const state of states) {
      const el = await renderShizuku({
        shizukuStatus: () => shizukuJson(state.over),
        requestShizukuPermission,
      })
      const actions = [...el.querySelectorAll('button')]
        .map((node) => node.textContent)
        .filter((text) => ['下载 Shizuku', '打开 Shizuku', '请求 Shizuku 授权'].includes(text ?? ''))
      expect(actions).toEqual([state.label])
      expect(requestShizukuPermission).not.toHaveBeenCalled()
      await unmount()
    }
  })
})

/**
 * 整行可点（用户实报 C：「手机控制」列表里右侧状态文案 + 箭头那块点不动）。
 *
 * 缺陷形态：一行原本是 `div.dsh-pc-row` 里放 `button.dsh-pc-row-main`（只装左侧标题/说明）
 * 加一个纯展示的 `span.dsh-pc-side`（状态 + 箭头）。**可点区域就是那个 button 的盒子**，
 * 右半截从布局上就不在命中面里 —— 不是被谁挡住，也从来不是控件。
 *
 * 判据不能只看「点文字能进」：那在缺陷态下也成立。必须**点在右侧那块**并断言进了二级页，
 * 且断言「页面里装行的元素本身就是一个按钮」（可点面 = 整行，而不是行里的一块）。
 */
describe('整行可点（用户实报 C：右侧状态与箭头那块点不动）', () => {
  const liveBridge = () => ({
    getScreenScope: () => 'virtual-only',
    getVdisplayScale: () => 0.75,
    getVdisplayFloatEnabled: () => true,
    shizukuStatus: () => shizukuJson(),
    a11yStatus: () => JSON.stringify({ enabled: true }),
    rootGrantState: () => rootGrantJson(),
    rootAccessState: () => rootAccessJson(),
  })
  it('每一行本身就是一个按钮：整行都是命中面，不是行里嵌的一块', async () => {
    const el = await render(liveBridge())
    const rows = [...el.querySelectorAll<HTMLElement>('.dsh-pc-row')]
    expect(rows.length).toBe(5)
    for (const row of rows) {
      expect(row.tagName, '整行必须是 button（否则右半截不在命中面）').toBe('BUTTON')
      // 右侧状态/箭头必须仍在这一行内部（视觉不变），而不是被挪到行外的兄弟节点。
      expect(row.querySelector('.dsh-pc-side'), '状态与箭头必须仍是行的子节点').not.toBeNull()
      // 行内不得再有第二个 button：那种「左按钮 + 右补一个 click」的修法会留下中间一段点不动，
      // 并且同一行出现两个语义、两个焦点。
      expect(row.querySelectorAll('button'), '行内不得再嵌按钮').toHaveLength(0)
    }
  })

  it('点右侧（状态 + 箭头）也能进入二级页', async () => {
    const el = await render(liveBridge())
    const row = [...el.querySelectorAll<HTMLButtonElement>('button.dsh-pc-row')]
      .find((item) => item.textContent?.startsWith('无障碍通道'))!
    expect(row, '入口行必须在场').toBeTruthy()
    const side = row.querySelector<HTMLElement>('.dsh-pc-side')
    expect(side, '状态区必须在场（缺陷就在这块）').not.toBeNull()
    // 真实点击派发在**状态区**上：命中面若只覆盖左侧，这里什么都不会发生。
    await act(async () => { side!.click() })
    expect(el.textContent, '点右侧必须进入「无障碍通道」页')
      .toContain('服务已绑定。读树、操作和截图以目标屏实测为准。')
    expect(el.querySelectorAll('button.dsh-pc-row'), '进入二级页后首页行必须退场').toHaveLength(0)
  })
})

/**
 * 下级页登记（用户实报 A/B 的页面侧那一半）。
 *
 * 「手机控制」的每个下级页必须把「我是一层下级」这件事登记到 DOM 上，设置中心的分层容器
 * （mobile/settings-nav.ts）才看得见第三层：标题交给容器读、返回由容器接管。
 */
describe('下级页向下级层登记（手机控制 -> 无障碍 / Shizuku / 虚拟屏 / 高级 / Root）', () => {
  const liveBridge = () => ({
    getScreenScope: () => 'virtual-only',
    getVdisplayScale: () => 0.75,
    getVdisplayFloatEnabled: () => true,
    shizukuStatus: () => shizukuJson(),
    a11yStatus: () => JSON.stringify({ enabled: true }),
    rootGrantState: () => rootGrantJson(),
    rootAccessState: () => rootAccessJson(),
  })
  for (const title of ['无障碍通道', 'Shizuku 授权', '虚拟屏设置', '高级设置与诊断', 'Root 权限']) {
    it('进入「' + title + '」后登记下级层与它的标题', async () => {
      const el = await render(liveBridge())
      await enter(el, title)
      const node = el.querySelector<HTMLElement>('[data-dsh-settings-sublayer]')
      expect(node, '下级页必须自我登记（否则第三层对分层容器不可见）').not.toBeNull()
      expect(node!.getAttribute('data-dsh-settings-sublayer-title')).toBe(title)
      // 返回控件由分区自己渲染、由分层容器接管点击（容器读这个属性找它）。
      expect(node!.querySelector('[data-dsh-settings-sublayer-back]'),
        '下级页必须登记自己的返回控件').not.toBeNull()
    })
  }

  it('反证：停在「手机控制」首页时不登记下级层（不会被多算一层）', async () => {
    const el = await render(liveBridge())
    expect(el.querySelector('[data-dsh-settings-sublayer]')).toBeNull()
  })
})
