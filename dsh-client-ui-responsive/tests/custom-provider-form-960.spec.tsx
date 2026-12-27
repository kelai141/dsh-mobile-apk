// custom-provider-form-960.spec.tsx — issue #960 的两条 UI 判据，打在**真实 DOM 测量**上。
//
// 为什么不用源码文本断言：本 issue 的三条缺陷都是「DOM 看着对了、逻辑没生效」。
// 源码里有没有某个字符串，与用户看到的行数、标签是否撞名，是两件事。这里一律读渲染结果。
//
//   B：第一次打开就应有可编辑的模型行；0.3 的行默认是摘要，展开后才能填 ID。
//      区分「没有模型行」和「已有行但 ID 没填」，不能只藏提示语。
//   C：同屏每个模型目录区的 aria-label 必须互不相同；隐藏面板不得留在无障碍树里。
//
// 每条判据都配负控：把实现改回缺陷形态，同一条判据必须真的变红。负控不红的判据没有鉴别力。
//
// 被测对象是**上游原始字节**（补丁夹具，与快照引擎树逐字节同源）施加本仓补丁后的产物。
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @vitest-environment jsdom
import { afterAll, describe, expect, it, vi } from 'vitest'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import * as ReactDOM from 'react-dom'
import * as jsx from 'react/jsx-runtime'
import * as legacyPrimitives from '@deepseek-ai/dsh-client-ui-primitives'
import * as store from '@deepseek-ai/dsh-client-store'
import { patchCustomFirstModelRow } from '../../scripts/patches/data/custom-first-model-row-960.mjs'
import { patchModelCatalogSectionLabels } from '../../scripts/patches/data/model-catalog-section-labels-960.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const BASELINE = JSON.parse(readFileSync(join(REPO, 'scripts', 'contract.json'), 'utf8')).baseline
const UPSTREAM = join(REPO, 'scripts', 'patches', 'tests', 'fixtures',
  'dsh-client-ui-settings-models-' + BASELINE, 'lib', 'client.js')

// 当前合同的原始产物必须在场，不能靠跳过整个表单回归放行。
const upstream = readFileSync(UPSTREAM, 'utf8')
const rc4 = BASELINE === '0.4.0-rc.1'
const validatesOnSubmit = rc4 || ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.4', '0.3.0-rc.5'].includes(BASELINE)

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
afterAll(() => vi.unstubAllGlobals())

// 0.4 控件根入口是 Host 插件，浏览器控件由 /client 的分块工厂提供。
// 使用测试树中同版的发布包，未知依赖和缺失 chunk 均须失败。
const resolve = createRequire(import.meta.url).resolve
function loadBundle(source: string, deps: Record<string, unknown> = {}): any {
  const modules = new Map<string, unknown>(Object.entries({
    react: React,
    'react/jsx-runtime': jsx,
    'react-dom': ReactDOM,
    '@deepseek-ai/dsh-client-store': store,
    ...deps,
  }))
  const req = (id: string) => {
    if (!modules.has(id)) throw new Error('未注册的客户端依赖：' + id)
    return modules.get(id)
  }
  let entry: any
  const load = (mod: any) => {
    if (mod.chunk) modules.set('./' + mod.chunk, mod.factory(req))
    else entry = mod
  }
  const previous = Object.getOwnPropertyDescriptor(window, '__ModuleLoader__')
  Object.defineProperty(window, '__ModuleLoader__', { value: { load }, configurable: true })
  try {
    new Function('window', 'require', source)(window, req)
    return entry.factory(req)
  } finally {
    if (previous) Object.defineProperty(window, '__ModuleLoader__', previous)
    else Reflect.deleteProperty(window, '__ModuleLoader__')
  }
}

function publishedPrimitives() {
  for (const dependency of ['@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-store']) {
    const { version } = JSON.parse(readFileSync(resolve(dependency + '/package.json'), 'utf8'))
    if (version !== BASELINE) throw new Error(`${dependency} 必须与表单夹具版本一致，预期 ${BASELINE}，实际 ${version}`)
  }
  return loadBundle(readFileSync(resolve('@deepseek-ai/dsh-client-ui-primitives/client'), 'utf8'))
}
const primitives = rc4
  ? publishedPrimitives()
  : { ...legacyPrimitives, IconDragDotsFillRegular: legacyPrimitives.IconDragHandleOutlineRegular }

/** 设置 schema 替身：只回答卡片真正问的那几件事。 */
const schema = {
  getPath: () => undefined,
  setPath: (value: any) => value,
  hasPath: () => false,
  rehydrate: (value: any) => value,
  nodeAtPath: (_root: any, path: string[]) => {
    if (path.includes('api')) return { type: 'union', list: [{ value: 'openai-completions' }] }
    if (path.includes('reasoningEfforts')) return undefined
    if (path.includes('models')) return { type: 'array', meta: { default: [] } }
    return { type: 'object', dict: {} }
  },
}

/** 按原生 setter 写值再派发 input，React 的受控输入才会真的更新。 */
function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

interface Section {
  label: string
  inAccessibilityTree: boolean
}

interface Measured {
  modelInputs: number
  hints: string[]
  sections: Section[]
  modelIds: string[]
  createEnabled: boolean
  createdModels?: any[]
}

/**
 * 渲染「设置 → 模型 → 添加提供商 → 自定义模型 API」，把 issue 里的判据量出来。
 *
 * 目录型 provider 与自定义卡片同属 llm-pi-ai，与 issue 里的形状一致：切换页签时
 * 目录面板只是 hidden，节点仍挂在 DOM 里——三个同名 section 就是这么来的。
 * @param source 待测的 settings-models bundle
 * @param flow 初始校验、从空列表重试或搜索并重新打开候选对话框
 */
async function measure(source: string, flow: 'manual' | 'adopt' | 'search' = 'manual'): Promise<Measured> {
  const bundle = loadBundle(source, {
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
    '@deepseek-ai/dsh-client-ui-primitives/client': primitives,
  })
  let section: any
  const ctx: any = {
    effect: (fn: any) => { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) },
    locale: { register: () => () => {}, bind: () => (key: string) => key },
    remote: { $on: () => () => {}, llm: {}, credentials: {}, settings: {}, session: {} },
    on: () => () => {},
    get: () => undefined,
    inject: (names: string[], fn: (scope: unknown) => void) => {
      expect(names).toEqual(['modelDirectories'])
      fn(ctx)
    },
    modelDirectories: { catalogState: store.createSnapshotStore({ status: 'ready', value: { groups: [], failures: [] } }) },
    settingsSchema: {},
    configForms: { describe: () => ({}), get: () => ({}) },
    slots: {
      inject: (_name: string, fn: any) => fn(),
      register: (declaration: any, component: any) => { if (declaration.id === 'models') section = component; return () => {} },
    },
  }
  bundle.apply(ctx, { credentialOnboarding: { get: () => false, subscribe: () => () => {} } })

  const namespaces = new Map<string, any>()
  namespaces.set('llm-deepseek', { ns: 'llm-deepseek', schema: {}, value: {}, user: {}, base: {}, revision: 1 })
  namespaces.set('llm-pi-ai', { ns: 'llm-pi-ai', schema: {}, value: {}, user: {}, base: {}, revision: 1 })
  const rows = [
    { entry: { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: ['providers', 'deepseek-official'], active: true, declared: true }, configured: false, removable: false, credential: void 0 },
    { entry: { provider: 'amazon-bedrock', displayName: 'Amazon Bedrock', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'amazon-bedrock'], active: false, declared: false }, configured: false, removable: false, credential: void 0 },
  ]
  for (const row of rows) Object.assign(row, { adapterNs: row.entry.settingsNs })
  const snapshot = { status: 'ready', error: null, rows, namespaces, writable: true, credentialError: null }
  const storeFace = { getSnapshot: () => snapshot, subscribe: () => () => {}, update: () => {} }
  let createdModels: any[] | undefined
  const endpoint = { id: 'endpoint-model', name: 'Endpoint model' }
  const answer = { kind: 'found', models: [endpoint, { id: 'alt', name: 'Other' }, endpoint] }
  let respond!: (value: typeof answer) => void
  const discoverModels = vi.fn(async () => ({ kind: 'found', models: [endpoint] }))
    .mockResolvedValueOnce({ kind: 'found', models: [] })
  if (flow === 'search') {
    discoverModels.mockImplementationOnce(() => new Promise(resolve => { respond = resolve }))
    discoverModels.mockResolvedValueOnce(answer)
  }
  const writeSettings = vi.fn(async (_namespace: string, ops: any[]) => {
    createdModels = ops[0].value.models
    return { kind: 'written' }
  })
  const props = {
    controller: { store: storeFace, load: () => {} },
    useSnapshot: (select: any) => select(snapshot),
    operations: { discoverModels, writeSettings },
    schema,
    t: (key: string) => key,
    renderSlot: () => null,
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await React.act(async () => { root.render(React.createElement(section, props)) })
  const button = (scope: ParentNode, label: string) => {
    const matches = [...scope.querySelectorAll('button')].filter(el => el.textContent === label && !el.closest('[hidden], [aria-hidden="true"]'))
    expect(matches, label).toHaveLength(1)
    return matches[0]!
  }
  const click = async (target: HTMLButtonElement) => {
    expect(target.disabled).toBe(false)
    await React.act(async () => { target.click() })
  }
  await click(button(host, 'add'))
  await click(button(host, 'addCustom'))
  const panel = host.querySelector<HTMLElement>('[role="tabpanel"][id$="-custom-panel"]:not([hidden])')!
  expect(panel).toBeTruthy()
  const input = (label: string) => {
    const target = panel.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    expect(target, label).toBeTruthy()
    expect(target.disabled).toBe(false)
    return target
  }
  await React.act(async () => { type(input('customRoute'), 'd1api') })
  await React.act(async () => { type(input('baseUrl'), 'https://provider.invalid/v1') })
  if (flow !== 'manual') {
    await click(button(panel, 'fetchModels'))
    expect(panel.textContent).toContain('fetchEmpty')
    expect(createdModels).toBeUndefined()
    await click(button(panel, 'fetchModels'))
    if (flow === 'search') {
      expect(discoverModels).toHaveBeenLastCalledWith('llm-pi-ai', {
        baseURL: 'https://provider.invalid/v1', api: 'openai-completions',
      })
      const busy = button(panel, 'fetching')
      expect(busy.disabled).toBe(true)
      await React.act(async () => { busy.click() })
      expect(discoverModels).toHaveBeenCalledTimes(2)
      await React.act(async () => { respond(answer) })
      const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
      const search = () => dialog().querySelector<HTMLInputElement>('input[type="search"]')!
      const picked = () => [...dialog().querySelectorAll<HTMLInputElement>('li input[type="checkbox"]')]
        .map(box => box.checked)
      expect(picked()).toEqual([true, true])
      await React.act(async () => { type(search(), 'no-such-model') })
      expect(dialog().textContent).toContain('fetchNoMatches')
      await click(button(dialog(), 'cancel'))
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      await click(button(panel, 'fetchModels'))
      expect(discoverModels).toHaveBeenCalledTimes(3)
      expect(search().value).toBe('')
      expect(picked()).toEqual([true, true])
      await React.act(async () => { type(search(), 'Other') })
      expect(picked()).toEqual([true])
      await click(button(dialog(), 'fetchDeselectAll'))
      await React.act(async () => { type(search(), '') })
      expect(picked()).toEqual([true, false])
    }
    await click(button(document, 'fetchAdopt'))
    expect(panel.textContent).not.toContain('fetchEmpty')
  }
  // 0.3 默认显示摘要。只点开已经存在的行，绝不点「添加模型」补行。
  if (validatesOnSubmit) {
    for (const toggle of panel.querySelectorAll<HTMLButtonElement>('button[aria-label^="modelAdvanced "][aria-expanded="false"]')) {
      await click(toggle)
    }
  }
  const modelIds = [...panel.querySelectorAll<HTMLInputElement>('input[aria-label^="modelId "]')]
    .filter(el => !el.disabled && !el.closest('[hidden], [aria-hidden="true"]')).map(el => el.value)
  const createButton = button(panel, 'create')
  const createEnabled = !createButton.disabled
  // 0.2 提前禁用无效提交，0.3 点击后才报告缺失项。先读行，再点击，以免创建成功后表单被移除。
  if (createEnabled) await click(createButton)
  if (flow === 'search') {
    expect(writeSettings).toHaveBeenCalledTimes(1)
    expect(writeSettings).toHaveBeenCalledWith('llm-pi-ai', [{
      op: 'set', path: ['providers', 'd1api'],
      value: expect.objectContaining({ api: 'openai-completions', baseURL: 'https://provider.invalid/v1' }),
    }], 1)
  }
  const measured: Measured = {
    modelInputs: modelIds.length,
    modelIds,
    createEnabled,
    createdModels,
    hints: [...panel.querySelectorAll('p, span')].map(el => el.textContent ?? '')
      .filter(text => /customNeedsModels|customNeedsBaseUrl|modelIdRequired/.test(text)),
    // 0.3 折叠区还包含高级设置等无关 section。只数模型目录，仍包含隐藏面板和未打补丁的目录。
    sections: [...host.querySelectorAll('section[aria-label="models"], section[data-dsh-model-catalog]')].map(node => ({
      label: node.getAttribute('aria-label') ?? '',
      inAccessibilityTree: node.closest('[hidden], [aria-hidden="true"]') === null,
    })),
  }
  await React.act(async () => { root.unmount() })
  host.remove()
  return measured
}

/** 判据 B：提示语与可填行数必须一致。 */
function hintMatchesRows(measured: Measured): boolean {
  const claimsNoModels = measured.hints.includes('customNeedsModels')
  return claimsNoModels === (measured.modelInputs === 0)
}

/**
 * 判据 C：同屏渲染出的每个目录区 label 互不相同，且都不为空。
 *
 * 数的是**全部**已渲染 section，不是只数可见的：issue 里就是
 * `document.querySelectorAll('section[aria-label="模型目录"]')` 一次命中三个。
 * 隐藏面板留在 DOM 里正是缺陷的一半，把它滤掉会让判据自己失效。
 */
function labelsAreUnique(measured: Measured): boolean {
  const labels = measured.sections.map((section) => section.label)
  return labels.length > 0 && labels.every((label) => label.length > 0) && new Set(labels).size === labels.length
}

/**
 * 负控的「改坏」操作要跨发布形态稳定。
 *
 * 0.2.2-rc.2 起上游把客户端 bundle 压成**紧凑单行**（换行与缩进被抹掉，标识符未改名），
 * 于是按多行 + 空格书写的 replace 目标在新夹具上 0 命中 —— 负控会静默退化成「什么都没改」，
 * 而 `expect(negative).not.toBe(...)` 会因此判红。这里两份形态都留，命中哪份用哪份；
 * 两份都不命中就直接抛错，绝不静默返回原串（否则负控变成假绿）。
 */
function mutateOnce(source: string, variants: readonly string[], replacement: string, label: string): string {
  for (const variant of variants) {
    if (source.includes(variant)) return source.replace(variant, replacement)
  }
  throw new Error(label + '：两种发布形态都没命中，负控目标已漂移（期望其中之一在场）：'
    + variants.map((v) => JSON.stringify(v.slice(0, 60))).join(' | '))
}

describe('issue #960 自定义 provider 表单', () => {
  const patched = (): string => patchModelCatalogSectionLabels(patchCustomFirstModelRow(upstream))

  it('B: 初态就有可填的模型行，提示语与行数一致', async () => {
    const broken = await measure(upstream)
    // 缺陷形态：提示说「至少需要一个模型」，却一行都填不了。
    expect(broken.modelInputs).toBe(0)
    expect(broken.hints).toContain('customNeedsModels')
    expect(hintMatchesRows(broken)).toBe(true)

    const fixed = await measure(patched())
    expect(fixed.modelIds).toEqual([''])
    expect(fixed.createEnabled).toBe(validatesOnSubmit)
    expect(fixed.createdModels).toBeUndefined()
    expect(fixed.hints.join(' ')).toContain('modelIdRequired')
    expect(hintMatchesRows(fixed)).toBe(true)
  })

  it('B 负控：把初值退回空数组，同一条判据立刻变红', async () => {
    const negative = patched().replace('useState)([{ id: "" }])', 'useState)([])')
    expect(negative).not.toBe(patched())
    const measured = await measure(negative)
    // 负控必须把缺陷原样复现：零行 + 提示在。
    expect(measured.createdModels).toBeUndefined()
    expect(measured.modelInputs).toBe(0)
    expect(measured.hints).toContain('customNeedsModels')
  })

  it('B: 获取并采纳模型后移除空占位，直接创建提供商', async () => {
    const fixed = await measure(patched(), 'adopt')
    expect(fixed.modelIds).toEqual(['endpoint-model'])
    expect(fixed.createEnabled).toBe(true)
    expect(fixed.createdModels?.map(model => model.id)).toEqual(['endpoint-model'])
  })

  it('端点迟到时禁止重复请求，候选去重，取消再开清空搜索，批量选择只影响可见行', async () => {
    const fixed = await measure(patched(), 'search')
    expect(fixed.modelIds).toEqual(['endpoint-model'])
    expect(fixed.createdModels?.map(model => model.id)).toEqual(['endpoint-model'])
  })

  it('B 负控：只在提交时过滤，空占位仍会阻止创建', async () => {
    const negative = mutateOnce(patched(), [
      // rc.1 及更早（多行 + 空格）
      'if (id.trim().length === 0 || listed.has(id) && !isPicked(id))',
      // rc.2 起（紧凑单行，无空格）
      'if(id.trim().length===0||listed.has(id)&&!isPicked(id))',
    ], 'if (listed.has(id) && !isPicked(id))', 'B 负控')
    expect(negative).not.toBe(patched())
    const broken = await measure(negative, 'adopt')
    expect(broken.modelIds).toEqual(['', 'endpoint-model'])
    expect(broken.createEnabled).toBe(validatesOnSubmit)
    expect(broken.hints.join(' ')).toContain('modelIdRequired')
    expect(broken.createdModels).toBeUndefined()
  })

  it('C: 无障碍树里每个目录区的 label 互不相同', async () => {
    const broken = await measure(upstream)
    // 缺陷形态：同屏两个同名目录区（issue 里是三个），且隐藏面板留在无障碍树里。
    const brokenLabels = broken.sections.map((section) => section.label)
    expect(new Set(brokenLabels).size).toBeLessThan(brokenLabels.length)
    expect(labelsAreUnique(broken)).toBe(false)

    const fixed = await measure(patched())
    expect(fixed.sections).toHaveLength(2)
    expect(labelsAreUnique(fixed)).toBe(true)
    // 隐藏面板必须已经移出无障碍树。
    expect(fixed.sections.filter(section => section.inAccessibilityTree)).toHaveLength(1)
  })

  it('C 负控：把 label 退回共用词条，唯一性判据立刻变红', async () => {
    const negative = mutateOnce(patched(), [
      // rc.1 及更早（多行 + 空格）
      '"aria-label": t("models") + " · " + (probe.provider === void 0 ? t("customTag") : probe.provider),',
      // rc.2 起（紧凑单行，模板串）
      '"aria-label":t(`models`) + " · " + (probe.provider === void 0 ? t(`customTag`) : probe.provider),',
      '"aria-label":t(`models`)+" · "+(probe.provider===void 0?t(`customTag`):probe.provider),',
    ], '"aria-label": t("models"),', 'C 负控')
    expect(negative).not.toBe(patched())
    expect(labelsAreUnique(await measure(negative))).toBe(false)
  })
})
