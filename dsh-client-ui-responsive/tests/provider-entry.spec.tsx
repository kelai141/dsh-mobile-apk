// @vitest-environment jsdom
// Models 页自定义 provider 入口兜底（settings.models.footer 座位）的判据。
//
// 全部打在**产物语义**上（同 #960 的纪律）：分类函数读真实 DOM（按钮全串文案、disabled、
// 面板 id 后缀、title 标记、hidden/aria-hidden 可达性），组件用真计时器量静置窗行为；
// 表单判据打在**远端操作面的调用形状**上——发现请求、写入 profile、凭据引用逐字段对齐
// 上游 CustomProviderCard 的 createOnce，负例（清单拿不到 / ID 已存在 / 冲突 / 拒绝 /
// 密钥失败）各自独立变红。
// 措辞判据守住「双语齐备、不出现机器码/内部 key/枚举值、说明文案非错误样式、无 emoji」。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import * as React from 'react'
import { createRoot, type Root } from 'react-dom/client'

import {
  ADD_ACTION_LABELS,
  CUSTOM_API_PROTOCOL,
  CUSTOM_SETTINGS_NS,
  CUSTOM_UNAVAILABLE_TITLES,
  CustomProviderEntry,
  LOCALE_NS,
  SECTION_INTRO_LABELS,
  classifyCustomProviderEntry,
  connectProviderOperations,
  deriveKeyRef,
  disconnectProviderOperations,
  getProviderOperations,
  openRestoredAddAction,
  type ProviderOperationScope,
  type RemoteCallResult,
} from '../src/client/models/provider-entry.tsx'
import { zh as entryZh, en as entryEn } from '../src/client/models/provider-entry.locales.ts'

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const clientSource = readFileSync(join(process.cwd(), 'src', 'client', 'index.ts'), 'utf8')
/** 剥注释：断言只能被真实代码满足，不能被注释里的同一串文字满足。 */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })
/** 把挂起的 promise 链与轮询 tick 一并推进到稳态。 */
const flush = async (): Promise<void> => {
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 0) }) })
}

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

const renderEntry = async (host: HTMLElement, options: {
  pollMs?: number, settleMs?: number, lang?: 'zh' | 'en',
} = {}): Promise<Root> => {
  const dict = options.lang === 'en' ? entryEn : entryZh
  const root = createRoot(host)
  await act(async () => {
    root.render(<CustomProviderEntry t={key => dict[key]} pollMs={options.pollMs} settleMs={options.settleMs} />)
  })
  mounted.push({ root, host })
  return root
}

/** 挂起中的组件实例：用例中途失败也必须在 afterEach 里卸载，否则残留实例会截走全局 id 查询。 */
const mounted: Array<{ root: Root, host: HTMLElement }> = []

const unmountEntry = async (root: Root, host: HTMLElement): Promise<void> => {
  await act(async () => { root.unmount() })
  host.remove()
  const index = mounted.findIndex(entry => entry.root === root)
  if (index >= 0) mounted.splice(index, 1)
}

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    try {
      await act(async () => { entry.root.unmount() })
    } catch {
      // 已卸载的实例不再处理。
    }
    entry.host.remove()
  }
  document.body.innerHTML = ''
})

const buttonByLabel = (scope: ParentNode, label: string): HTMLButtonElement => {
  const button = [...scope.querySelectorAll('button')]
    .find(candidate => (candidate.textContent ?? '').trim() === label)
  if (button === undefined) throw new Error('missing button: ' + label)
  return button
}

/** React 受控输入的原生 setter 填值（同 custom-provider-form-960.spec 的手法）。 */
const typeValue = async (input: HTMLInputElement, value: string): Promise<void> => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const inputById = (host: HTMLElement, id: string): HTMLInputElement => {
  const input = host.querySelector(`#${id}`)
  if (!(input instanceof HTMLInputElement)) throw new Error('missing input: ' + id)
  return input
}

const buttonByAriaLabel = (host: HTMLElement, label: string): HTMLButtonElement => {
  const button = host.querySelector(`button[aria-label="${label}"]`)
  if (!(button instanceof HTMLButtonElement)) throw new Error('missing button(aria): ' + label)
  return button
}

interface RemoteCalls {
  list: unknown[][]
  discover: unknown[][]
  mutate: unknown[][]
  set: unknown[][]
}

const makeScope = (options: {
  listProviders?: () => Promise<RemoteCallResult>
  discover?: () => Promise<RemoteCallResult>
  mutate?: () => Promise<RemoteCallResult>
  storeKey?: () => Promise<RemoteCallResult>
} = {}): { calls: RemoteCalls, scope: ProviderOperationScope } => {
  const calls: RemoteCalls = { list: [], discover: [], mutate: [], set: [] }
  const fallback = (custom: (() => Promise<RemoteCallResult>) | undefined, value: unknown) =>
    custom ?? (async () => ({ ok: true, value }) as RemoteCallResult)
  const scope: ProviderOperationScope = {
    remote: {
      llm: {
        listProviders: async (...args: unknown[]) => {
          calls.list.push(args)
          return await fallback(options.listProviders, [])()
        },
        discoverModels: async (...args: unknown[]) => {
          calls.discover.push(args)
          return await fallback(options.discover, [{ id: 'endpoint-model' }])()
        },
      },
      settings: {
        mutate: async (...args: unknown[]) => {
          calls.mutate.push(args)
          return await fallback(options.mutate, {})()
        },
      },
      credentials: {
        set: async (...args: unknown[]) => {
          calls.set.push(args)
          return await fallback(options.storeKey, {})()
        },
      },
    },
  }
  return { calls, scope }
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(inner => { resolve = inner })
  return { promise, resolve }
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
    const root = await renderEntry(host, { pollMs: 10 })
    const node = host.querySelector('[data-dsh-custom-provider-entry]')
    expect(node?.getAttribute('data-dsh-custom-provider-state')).toBe('healthy')
    expect(node!.hasAttribute('hidden')).toBe(true)
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('disabled → 卡片上屏：双语标题在场，带重新检测按钮', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = await renderEntry(host, { pollMs: 10 })
    const card = host.querySelector('[data-dsh-custom-provider-entry]')
    expect(card?.getAttribute('data-dsh-custom-provider-state')).toBe('disabled')
    expect(card?.textContent).toContain('自定义模型 API 入口暂不可用')
    expect(card?.textContent).toContain('重新检测')
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('英文界面 → 卡片文案切到英文', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = await renderEntry(host, { pollMs: 10, lang: 'en' })
    const card = host.querySelector('[data-dsh-custom-provider-entry]')
    expect(card?.textContent).toContain('Custom model API entry is unavailable right now')
    expect(card?.textContent).toContain('Check again')
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('absent 受静置窗保护：窗口内不闪卡片，稳定超过窗口才上屏', async () => {
    const upstreamRoot = section({})
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = await renderEntry(host, { pollMs: 20, settleMs: 120 })
    await sleep(60)
    const early = host.querySelector('[data-dsh-custom-provider-entry]')
    expect(early?.getAttribute('data-dsh-custom-provider-state')).not.toBe('absent')
    await sleep(200)
    const settled = host.querySelector('[data-dsh-custom-provider-entry]')
    expect(settled?.getAttribute('data-dsh-custom-provider-state')).toBe('absent')
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('恢复路径：点击重新检测会点开恢复的上游按钮，入口回到 healthy', async () => {
    const root = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const mounted = await renderEntry(host, { pollMs: 20 })
    const retry = [...host.querySelectorAll('button')].find(button => button.textContent === '重新检测')
    expect(retry).toBeDefined()
    const upstream = [...root.querySelectorAll('button')].at(-1)!
    let clicks = 0
    upstream.addEventListener('click', () => { clicks += 1 })
    upstream.disabled = false
    await act(async () => { retry!.click() })
    expect(clicks).toBe(1)
    await sleep(80)
    expect(host.querySelector('[data-dsh-custom-provider-entry]')?.getAttribute('data-dsh-custom-provider-state')).toBe('healthy')
    await unmountEntry(mounted, host)
    root.remove()
  })
})

describe('兜底表单：远端操作面', () => {
  beforeEach(() => {
    disconnectProviderOperations()
  })

  it('未连接远端操作面 → 说明与重新检测在场，表单缺席', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = await renderEntry(host, { pollMs: 10 })
    expect(getProviderOperations()).toBeUndefined()
    expect(host.querySelector('[data-dsh-custom-provider-entry]')).toBeDefined()
    expect(host.querySelector('[data-dsh-custom-provider-form]')).toBeNull()
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('连接后表单出现；迟到连接靠轮询拾取', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = await renderEntry(host, { pollMs: 10 })
    expect(host.querySelector('[data-dsh-custom-provider-form]')).toBeNull()
    const { scope } = makeScope()
    connectProviderOperations(scope)
    await sleep(30)
    await flush()
    expect(host.querySelector('[data-dsh-custom-provider-form]')).toBeDefined()
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('fetch 成功 → 候选清单可勾选，采纳后进入已选模型；创建前远端零写入', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { calls, scope } = makeScope()
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    const fetchButton = buttonByLabel(host, '获取模型列表')
    expect(fetchButton.disabled).toBe(false)
    await act(async () => { fetchButton.click() })
    await flush()
    const candidates = host.querySelector('[data-dsh-custom-provider-candidates]')
    expect(candidates?.textContent).toContain('endpoint-model')
    expect(calls.mutate.length).toBe(0)
    expect(calls.set.length).toBe(0)
    await act(async () => { buttonByLabel(host, '使用选中的模型').click() })
    await flush()
    expect(host.querySelector('[data-dsh-custom-provider-candidates]')).toBeNull()
    expect(host.textContent).toContain('endpoint-model')
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('fetch 请求形状：发现通道按端点优先，无密钥不带 apiKey，带密钥时透传', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { calls, scope } = makeScope()
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await act(async () => { buttonByLabel(host, '获取模型列表').click() })
    await flush()
    expect(calls.discover.length).toBe(1)
    const [ns, request] = calls.discover[0]!
    expect(ns).toBe(CUSTOM_SETTINGS_NS)
    expect(request).toEqual({ baseURL: 'https://api.example.com/v1', api: CUSTOM_API_PROTOCOL })
    expect(CUSTOM_API_PROTOCOL).toBe('openai-completions')
    await typeValue(inputById(host, 'dsh-custom-provider-key'), 'sk-test')
    await act(async () => { buttonByLabel(host, '获取模型列表').click() })
    await flush()
    const [, withKey] = calls.discover[1]! as [string, Record<string, unknown>]
    expect(withKey.apiKey).toBe('sk-test')
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('fetch 被拒绝 → 可执行的双语提示，不透传原始报文', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { scope } = makeScope({ discover: async () => ({ ok: false, error: { code: 'boom-123', message: 'INTERNAL TRACE xyz' } }) })
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await act(async () => { buttonByLabel(host, '获取模型列表').click() })
    await flush()
    expect(host.textContent).toContain('获取失败。请检查 API 地址与密钥后重试。')
    expect(host.textContent).not.toContain('INTERNAL TRACE')
    expect(host.textContent).not.toContain('boom-123')
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('fetch 空清单 → 空提示且不出候选框', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { scope } = makeScope({ discover: async () => ({ ok: true, value: [] }) })
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await act(async () => { buttonByLabel(host, '获取模型列表').click() })
    await flush()
    expect(host.textContent).toContain('端点没有返回任何模型。')
    expect(host.querySelector('[data-dsh-custom-provider-candidates]')).toBeNull()
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('fetch 进行中按钮禁用（deferred 控住节奏）', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const gate = deferred<RemoteCallResult>()
    const { scope } = makeScope({ discover: () => gate.promise })
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    const fetchButton = buttonByLabel(host, '获取模型列表')
    await act(async () => { fetchButton.click() })
    await flush()
    const busy = buttonByLabel(host, '正在获取模型列表…')
    expect(busy.disabled).toBe(true)
    gate.resolve({ ok: true, value: [{ id: 'endpoint-model' }] })
    await flush()
    expect(buttonByLabel(host, '获取模型列表').disabled).toBe(false)
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('手动添加模型：去重提示与最后一个不可移除', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { scope } = makeScope()
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    expect(host.textContent).toContain('model-x')
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    expect(host.textContent).toContain('这个模型已经在列表里。')
    await act(async () => { buttonByAriaLabel(host, '移除 model-x').click() })
    await flush()
    expect(host.textContent).toContain('至少保留一个模型才能创建。')
    expect(host.textContent).toContain('model-x')
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('校验门：非法 ID / 非法地址 / 无模型 → 创建禁用', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { scope } = makeScope()
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    const create = () => buttonByLabel(host, '创建提供商')
    expect(create().disabled).toBe(true)
    await typeValue(inputById(host, 'dsh-custom-provider-route'), 'Bad_ID')
    await flush()
    expect(host.textContent).toContain('需以小写字母开头，之后可使用小写字母、数字和短横线。')
    expect(create().disabled).toBe(true)
    await typeValue(inputById(host, 'dsh-custom-provider-route'), 'my-gateway')
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'ftp://nope.example')
    await flush()
    expect(host.textContent).toContain('请输入以 http:// 或 https:// 开头的完整地址。')
    expect(buttonByLabel(host, '获取模型列表').disabled).toBe(true)
    expect(create().disabled).toBe(true)
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    expect(create().disabled).toBe(false)
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('创建成功（无密钥）：写入形状与上游 createOnce 逐字段一致，凭据零调用', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { calls, scope } = makeScope()
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-route'), 'my-gateway')
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    await act(async () => { buttonByLabel(host, '创建提供商').click() })
    await flush()
    expect(calls.mutate.length).toBe(1)
    const [ns, ops, revision] = calls.mutate[0]!
    expect(ns).toBe('llm-pi-ai')
    expect(ops).toEqual([{
      op: 'set',
      path: ['providers', 'my-gateway'],
      value: {
        api: 'openai-completions',
        baseURL: 'https://api.example.com/v1',
        models: [{ id: 'model-x' }],
      },
    }])
    expect(revision).toBeUndefined()
    expect(calls.set.length).toBe(0)
    expect(host.textContent).toContain('提供商已创建。重新打开「设置 → 模型」即可看到它的卡片。')
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('创建成功（有密钥）：profile 带 apiKeyEnv，凭据按派生引用写入', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { calls, scope } = makeScope()
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-route'), 'my-gateway')
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await typeValue(inputById(host, 'dsh-custom-provider-key'), 'sk-test')
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    await act(async () => { buttonByLabel(host, '创建提供商').click() })
    await flush()
    expect(deriveKeyRef('my-gateway')).toBe('MY_GATEWAY_API_KEY')
    const [, ops] = calls.mutate[0]! as [string, Array<{ value: Record<string, unknown> }>]
    expect(ops[0]!.value.apiKeyEnv).toBe('MY_GATEWAY_API_KEY')
    expect(calls.set.length).toBe(1)
    const [ref, secret] = calls.set[0]!
    expect(ref).toBe('MY_GATEWAY_API_KEY')
    expect(secret).toBe('sk-test')
    expect(host.textContent).toContain('提供商已创建')
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('ID 已存在 → 拒绝覆盖，不发起写入', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { calls, scope } = makeScope({
      listProviders: async () => ({
        ok: true,
        value: [
          { provider: 'other-gateway', settingsNs: 'llm-deepseek', settingsPath: ['apiKey'] },
          { provider: 'my-gateway', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'my-gateway'] },
        ],
      }),
    })
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-route'), 'my-gateway')
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    await act(async () => { buttonByLabel(host, '创建提供商').click() })
    await flush()
    expect(host.textContent).toContain('已有提供商使用了这个 ID，请换一个。')
    expect(calls.mutate.length).toBe(0)
    expect(calls.set.length).toBe(0)
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('现有清单拿不到 → 宁可拒绝写入也不冒覆盖风险', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { calls, scope } = makeScope({ listProviders: async () => ({ ok: false, error: { code: 'down' } }) })
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-route'), 'my-gateway')
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    await act(async () => { buttonByLabel(host, '创建提供商').click() })
    await flush()
    expect(host.textContent).toContain('当前无法写入提供商设置，请稍后重试。')
    expect(calls.mutate.length).toBe(0)
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('写入冲突 → 提示重试，不透传错误码', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { calls, scope } = makeScope({ mutate: async () => ({ ok: false, error: { code: 'settings/conflict' } }) })
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-route'), 'my-gateway')
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    await act(async () => { buttonByLabel(host, '创建提供商').click() })
    await flush()
    expect(host.textContent).toContain('设置刚刚被其他操作更新，请重试。')
    expect(host.textContent).not.toContain('settings/conflict')
    expect(calls.set.length).toBe(0)
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('写入被拒绝 → 如实提示失败，凭据零调用', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { calls, scope } = makeScope({ mutate: async () => ({ ok: false, error: { code: 'refused' } }) })
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-route'), 'my-gateway')
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    await act(async () => { buttonByLabel(host, '创建提供商').click() })
    await flush()
    expect(host.textContent).toContain('当前无法写入提供商设置，请稍后重试。')
    expect(calls.set.length).toBe(0)
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('密钥写入失败 → 提示提供商已保存但密钥未落，不显示创建成功', async () => {
    const upstreamRoot = section({ add: { disabled: true } })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const { calls, scope } = makeScope({ storeKey: async () => ({ ok: false, error: { code: 'refused' } }) })
    connectProviderOperations(scope)
    const root = await renderEntry(host, { pollMs: 10 })
    await typeValue(inputById(host, 'dsh-custom-provider-route'), 'my-gateway')
    await typeValue(inputById(host, 'dsh-custom-provider-baseurl'), 'https://api.example.com/v1')
    await typeValue(inputById(host, 'dsh-custom-provider-key'), 'sk-test')
    await typeValue(inputById(host, 'dsh-custom-provider-model'), 'model-x')
    await act(async () => { buttonByLabel(host, '添加').click() })
    await flush()
    await act(async () => { buttonByLabel(host, '创建提供商').click() })
    await flush()
    expect(host.textContent).toContain('提供商已保存，但密钥写入失败。之后可在该提供商卡片上重新填写密钥。')
    expect(host.textContent).not.toContain('提供商已创建。')
    expect(calls.mutate.length).toBe(1)
    expect(calls.set.length).toBe(1)
    await unmountEntry(root, host)
    upstreamRoot.remove()
  })

  it('listRoutes 过滤语义：只收自定义命名空间与 providers 路径下的 ID', async () => {
    disconnectProviderOperations()
    const { scope } = makeScope({
      listProviders: async () => ({
        ok: true,
        value: [
          { provider: 'deepseek-official', settingsNs: 'llm-deepseek', settingsPath: ['apiKey'] },
          { provider: 'pi-one', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'pi-one'] },
          { provider: 'pi-two', settingsNs: 'llm-anthropic', settingsPath: ['providers', 'pi-two'] },
          'not-an-entry',
        ],
      }),
    })
    connectProviderOperations(scope)
    const ops = getProviderOperations()
    expect(ops).toBeDefined()
    expect(await ops!.listRoutes()).toEqual(['pi-one', 'pi-two'])
    disconnectProviderOperations()
  })
})

describe('措辞与登记契约', () => {
  it('中英字典键集一致（双语齐备，缺一边即红）', () => {
    expect(Object.keys(entryZh).sort()).toEqual(Object.keys(entryEn).sort())
    for (const key of Object.keys(entryZh)) {
      expect(String(entryZh[key as keyof typeof entryZh]).length, key).toBeGreaterThan(1)
      expect(String(entryEn[key as keyof typeof entryEn]).length, key).toBeGreaterThan(1)
    }
  })

  it('不上屏机器码、内部 key 与枚举值（全部文案一起查）', () => {
    const zhText = Object.values(entryZh).join(' ').toLowerCase()
    const enText = Object.values(entryEn).join(' ').toLowerCase()
    for (const bad of ['llm-pi-ai', 'llm-deepseek', 'settingsNs', 'openai-completions', 'openai-responses', 'anthropic-messages', 'gemini', 'writable', 'piai', 'apikeyenv', '_api_key', 'settings/conflict']) {
      expect(zhText, bad).not.toContain(bad)
      expect(enText, bad).not.toContain(bad)
    }
  })

  it('说明文案非错误样式（entry.* 不用「失败 / 错误 / error / failed」）；表单反馈如实描述', () => {
    for (const key of ['entry.title', 'entry.body', 'entry.retry'] as const) {
      expect(entryZh[key]).not.toContain('失败')
      expect(entryZh[key]).not.toContain('错误')
      const en = entryEn[key].toLowerCase()
      expect(en).not.toContain('error')
      expect(en).not.toContain('failed')
      expect(en).not.toContain('failure')
    }
    expect(entryZh['fetch.failed']).toContain('获取失败')
    expect(entryEn['fetch.failed']).toContain('Fetch failed')
  })

  it('文案不含 emoji（仓铁律）', () => {
    const all = [...Object.values(entryZh), ...Object.values(entryEn)].join('')
    expect(all).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u)
  })

  it('index.ts：footer 座位、locale 命名空间与远端操作面一起登记（#979 教训的回归闸）', () => {
    const source = code(clientSource)
    expect(LOCALE_NS).toBe('android-custom-provider-entry')
    expect(source).toContain("import { CustomProviderEntry, LOCALE_NS as providerEntryNS, zh as providerEntryZh, en as providerEntryEn, connectProviderOperations, type ProviderOperationScope } from './models/provider-entry.tsx'")
    expect(source).toContain("ctx.slots.inject('settings.models.footer'")
    expect(source).toContain("id: 'android-custom-provider-entry'")
    expect(source).toContain('locale: providerEntryNS,')
    const register = /scope\.locale\.register\(providerEntryNS, \{ zh: providerEntryZh, en: providerEntryEn \}\)/.exec(source)
    expect(register, 'locale 注册必须带上两份字典').toBeTruthy()
    expect(source).toContain("ctx.inject(['remote.llm', 'remote.settings', 'remote.credentials'] as never")
    expect(source).toContain('connectProviderOperations(scope as unknown as ProviderOperationScope)')
    const importLine = /^.*import \{[^}]*providerEntryZh[^}]*\}.*$/m.exec(source)!
    const withoutImport = source.replace(importLine[0], '')
    for (const name of ['providerEntryZh', 'providerEntryEn', 'connectProviderOperations']) {
      expect(withoutImport, '除 import 外必须有使用点: ' + name).toContain(name)
    }
  })

  it('座位挂的是官方 footer 扩展位：provider-card 与 footer 两个上游座位声明并存', () => {
    const source = code(clientSource)
    expect(source).toContain("'settings.models.provider-card'")
    expect(source).toContain("'settings.models.footer'")
  })
})
