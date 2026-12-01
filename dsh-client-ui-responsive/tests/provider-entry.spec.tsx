// Models 页自定义 provider 入口兜底（settings.models.footer 座位）的判据。
//
// 全部打在**产物语义**上（同 #960 的纪律）：分类函数读真实 DOM（按钮全串文案、disabled、
// 面板 id 后缀、title 标记、hidden/aria-hidden 可达性），组件用真计时器量静置窗行为。
// 每类状态都有正例与负例；措辞判据守住「双语齐备、不出现机器码/内部 key/枚举值、
// 非错误样式」三条仓规。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'
import { createRoot } from 'react-dom/client'

import {
  ADD_ACTION_LABELS,
  CUSTOM_UNAVAILABLE_TITLES,
  CustomProviderEntry,
  LOCALE_NS,
  SECTION_INTRO_LABELS,
  classifyCustomProviderEntry,
  openRestoredAddAction,
} from '../src/client/models/provider-entry.tsx'
import { zh as entryZh, en as entryEn } from '../src/client/models/provider-entry.locales.ts'

// @vitest-environment jsdom
const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })

const clientSource = readFileSync(join(process.cwd(), 'src', 'client', 'index.ts'), 'utf8')
/** 剥注释：断言只能被真实代码满足，不能被注释里的同一串文字满足。 */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/** 合成一段 Models 页 DOM：仅造分类函数真正消费的那几件事。 */
function section(props: {
  add?: { disabled?: boolean, ariaDisabled?: boolean, hidden?: boolean, label?: string }
  intro?: boolean
  introLabel?: string
  catalogPanel?: boolean
  customPanel?: boolean
  customTitle?: string
}): HTMLElement {
  const root = document.createElement('div')
  if (props.intro !== false) {
    const intro = document.createElement('p')
    intro.textContent = props.introLabel ?? SECTION_INTRO_LABELS[1]
    root.appendChild(intro)
  }
  if (props.catalogPanel === true) {
    const panel = document.createElement('div')
    panel.id = 'add-xxx-catalog-panel'
    root.appendChild(panel)
  }
  if (props.customPanel === true) {
    const panel = document.createElement('div')
    panel.id = 'add-xxx-custom-panel'
    root.appendChild(panel)
  }
  if (props.customTitle !== undefined) {
    const tab = document.createElement('button')
    tab.setAttribute('title', props.customTitle)
    root.appendChild(tab)
  }
  if (props.add !== undefined) {
    const button = document.createElement('button')
    button.textContent = props.add.label ?? ADD_ACTION_LABELS[1]
    if (props.add.disabled === true) button.disabled = true
    if (props.add.ariaDisabled === true) button.setAttribute('aria-disabled', 'true')
    if (props.add.hidden === true) {
      const drawer = document.createElement('div')
      drawer.setAttribute('hidden', '')
      drawer.appendChild(button)
      root.appendChild(drawer)
    } else {
      root.appendChild(button)
    }
  }
  document.body.appendChild(root)
  return root
}

const renderEntry = async (host: HTMLElement, props: { pollMs?: number, settleMs?: number }): Promise<any> => {
  const root = createRoot(host)
  await React.act(async () => {
    root.render(<CustomProviderEntry t={(key) => entryZh[key]} pollMs={props.pollMs} settleMs={props.settleMs} />)
  })
  return root
}

describe('自定义 provider 入口分类（DOM 事实）', () => {
  it('healthy：添加按钮在场且可用 → 不渲染卡片', () => {
    const root = section({ add: {} })
    expect(classifyCustomProviderEntry(root)).toBe('healthy')
    root.remove()
  })

  it('healthy：添加卡打开、两块面板都在且自定义页签可用', () => {
    const root = section({ add: {}, catalogPanel: true, customPanel: true })
    expect(classifyCustomProviderEntry(root)).toBe('healthy')
    root.remove()
  })

  it('disabled：按钮被禁用（不可写/未就绪/双双无路）→ 判 disabled', () => {
    for (const mutate of [{ disabled: true }, { ariaDisabled: true }] as const) {
      const root = section({ add: mutate })
      expect(classifyCustomProviderEntry(root)).toBe('disabled')
      root.remove()
    }
  })

  it('withheld：添加卡打开但只有目录面板（自定义模式被扣住）', () => {
    const root = section({ add: {}, catalogPanel: true })
    expect(classifyCustomProviderEntry(root)).toBe('withheld')
    root.remove()
  })

  it('withheld：两块面板都在但自定义页签带「协议枚举为空」的 title 标记', () => {
    const root = section({ add: {}, catalogPanel: true, customPanel: true, customTitle: CUSTOM_UNAVAILABLE_TITLES[1] })
    expect(classifyCustomProviderEntry(root)).toBe('withheld')
    root.remove()
  })

  it('absent：引言段在场而添加按钮缺席（静置窗之外才算，见组件用例）', () => {
    const root = section({})
    expect(classifyCustomProviderEntry(root)).toBe('absent')
    root.remove()
  })

  it('隐藏面板里的同名按钮不参与判定（不可达即不存在）', () => {
    const root = section({ add: { hidden: true } })
    expect(classifyCustomProviderEntry(root)).toBe('absent')
    root.remove()
    const hiddenIntro = section({ introLabel: SECTION_INTRO_LABELS[1] })
    hiddenIntro.querySelector('p')!.setAttribute('hidden', '')
    expect(classifyCustomProviderEntry(hiddenIntro)).toBe('unknown')
    hiddenIntro.remove()
  })

  it('上游搭载的七种语言都能命中添加按钮与引言段（en/zh/es/fr/de/ru/pt）', () => {
    const root = section({ introLabel: SECTION_INTRO_LABELS[0] })
    for (const label of ADD_ACTION_LABELS) {
      const button = document.createElement('button')
      button.textContent = label
      root.appendChild(button)
      expect(classifyCustomProviderEntry(root), label).toBe('healthy')
      button.remove()
    }
    root.remove()
    for (const intro of SECTION_INTRO_LABELS) {
      const probe = section({ introLabel: intro })
      expect(classifyCustomProviderEntry(probe), intro).toBe('absent')
      probe.remove()
    }
  })

  it('unknown：锚点未命中（未知语言/未挂载）→ fail-soft，绝不误报', () => {
    const foreign = section({ add: { label: 'Proveedor personalizado' }, introLabel: 'Texto desconocido' })
    expect(classifyCustomProviderEntry(foreign)).toBe('unknown')
    foreign.remove()
    expect(classifyCustomProviderEntry(document.createElement('div'))).toBe('unknown')
  })
})

describe('恢复动作：替用户点开上游自己的添加卡', () => {
  it('按钮可用时点击并返回 true', () => {
    const root = section({ add: {} })
    const button = [...root.querySelectorAll('button')].at(-1)!
    let clicks = 0
    button.addEventListener('click', () => { clicks += 1 })
    expect(openRestoredAddAction(root)).toBe(true)
    expect(clicks).toBe(1)
    root.remove()
  })

  it('按钮不可用时返回 false 且不点击', () => {
    const root = section({ add: { disabled: true } })
    const button = [...root.querySelectorAll('button')].at(-1)!
    let clicks = 0
    button.addEventListener('click', () => { clicks += 1 })
    expect(openRestoredAddAction(root)).toBe(false)
    expect(clicks).toBe(0)
    root.remove()
  })
})

describe('组件行为（真计时器）', () => {
  it('healthy → 隐藏占位，无可见卡片', async () => {
    const upstreamRoot = section({ add: {} })
    const host = document.createElement('div')
    document.body.appendChild(host)
    await renderEntry(host, { pollMs: 10 })
    const node = host.querySelector('[data-dsh-custom-provider-entry]')
    expect(node?.getAttribute('data-dsh-custom-provider-state')).toBe('healthy')
    expect(node!.hasAttribute('hidden')).toBe(true)
    host.remove()
    upstreamRoot.remove()
    document.body.querySelector('[data-dsh-custom-provider-entry]')?.remove()
  })

  it('disabled → 卡片上屏：双语标题在场，带重新检测按钮', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    await renderEntry(host, { pollMs: 10 })
    const card = host.querySelector('[data-dsh-custom-provider-entry]')
    expect(card?.getAttribute('data-dsh-custom-provider-state')).toBe('disabled')
    expect(card?.textContent).toContain('自定义模型 API 入口暂不可用')
    expect(card?.textContent).toContain('重新检测')
    host.remove()
    upstreamRoot.remove()
    document.body.querySelector('[data-dsh-custom-provider-entry]')?.remove()
  })

  it('absent 受静置窗保护：窗口内不闪卡片，稳定超过窗口才上屏', async () => {
    const upstreamRoot = section({})
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await React.act(async () => {
      root.render(<CustomProviderEntry t={(key) => entryZh[key]} pollMs={20} settleMs={120} />)
    })
    await sleep(60)
    const early = host.querySelector('[data-dsh-custom-provider-entry]')
    expect(early?.getAttribute('data-dsh-custom-provider-state')).not.toBe('absent')
    await sleep(200)
    const settled = host.querySelector('[data-dsh-custom-provider-entry]')
    expect(settled?.getAttribute('data-dsh-custom-provider-state')).toBe('absent')
    await React.act(async () => { root.unmount() })
    host.remove()
    upstreamRoot.remove()
    document.body.querySelector('[data-dsh-custom-provider-entry]')?.remove()
  })

  it('恢复路径：点击重新检测会点开恢复的上游按钮，入口回到 healthy', async () => {
    const root = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const mounted = createRoot(host)
    await React.act(async () => {
      mounted.render(<CustomProviderEntry t={(key) => entryZh[key]} pollMs={20} />)
    })
    const retry = [...host.querySelectorAll('button')].find(button => button.textContent === '重新检测')
    expect(retry).toBeDefined()
    const upstream = [...root.querySelectorAll('button')].at(-1)!
    let clicks = 0
    upstream.addEventListener('click', () => { clicks += 1 })
    upstream.disabled = false
    await React.act(async () => { retry!.click() })
    expect(clicks).toBe(1)
    await sleep(80)
    expect(host.querySelector('[data-dsh-custom-provider-entry]')?.getAttribute('data-dsh-custom-provider-state')).toBe('healthy')
    await React.act(async () => { mounted.unmount() })
    host.remove()
    root.remove()
  })
})

describe('措辞与登记契约', () => {
  it('中英字典键集一致（双语齐备，缺一边即红）', () => {
    expect(Object.keys(entryZh).sort()).toEqual(Object.keys(entryEn).sort())
    for (const key of Object.keys(entryZh)) {
      expect(String(entryZh[key as keyof typeof entryZh]).length, key).toBeGreaterThan(3)
      expect(String(entryEn[key as keyof typeof entryEn]).length, key).toBeGreaterThan(3)
    }
  })

  it('不上屏机器码、内部 key 与枚举值；非错误样式', () => {
    const zhText = Object.values(entryZh).join(' ')
    const enText = Object.values(entryEn).join(' ').toLowerCase()
    for (const bad of ['llm-pi-ai', 'llm-deepseek', 'settingsNs', 'openai-completions', 'openai-responses', 'anthropic-messages', 'gemini', 'writable', 'piAi']) {
      expect(zhText.toLowerCase()).not.toContain(bad)
      expect(enText).not.toContain(bad)
    }
    for (const bad of ['失败', '错误']) expect(zhText).not.toContain(bad)
    for (const bad of ['error', 'failed', 'failure']) expect(enText).not.toContain(bad)
  })

  it('文案不含 emoji（仓铁律）', () => {
    const all = [...Object.values(entryZh), ...Object.values(entryEn)].join('')
    expect(all).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u)
  })

  it('index.ts：footer 座位与 locale 命名空间一起登记（#979 教训的回归闸）', () => {
    const source = code(clientSource)
    expect(LOCALE_NS).toBe('android-custom-provider-entry')
    expect(source).toContain("import { CustomProviderEntry, LOCALE_NS as providerEntryNS, zh as providerEntryZh, en as providerEntryEn } from './models/provider-entry.tsx'")
    expect(source).toContain("ctx.slots.inject('settings.models.footer'")
    expect(source).toContain("id: 'android-custom-provider-entry'")
    expect(source).toContain('locale: providerEntryNS,')
    const register = /scope\.locale\.register\(providerEntryNS, \{ zh: providerEntryZh, en: providerEntryEn \}\)/.exec(source)
    expect(register, 'locale 注册必须带上两份字典').toBeTruthy()
    const importLine = /^.*import \{[^}]*providerEntryZh[^}]*\}.*$/m.exec(source)!
    const withoutImport = source.replace(importLine[0], '')
    for (const name of ['providerEntryZh', 'providerEntryEn']) {
      expect(withoutImport, '字典除 import 外必须有使用点: ' + name).toContain(name)
    }
  })

  it('座位挂的是官方 footer 扩展位：provider-card / sign-in / footer 三座位声明与上游契约对齐', () => {
    // 上游 slot-contract.ts 只发布这三个座位；footer 是「provider 行与添加控件之后」的
    // 列表位——兜底卡片放这里不会插入上游的流程面。
    const source = code(clientSource)
    expect(source).toContain("'settings.models.provider-card'")
    expect(source).toContain("'settings.models.footer'")
  })
})
