// Models 页自定义 provider 入口的兜底挂载点（挂上游**官方扩展位** `settings.models.footer`）。
//
// 真因（0.2.1-rc.3 与 0.2.2-rc.3 产物一致，夹具逐字节同源）：
//   Models 页的添加入口由一组运行期状态的**合取**决定——
//     customOffered = 描述视图里自定义命名空间在场
//     customEnabled = 协议枚举非空
//     按钮禁用     = 文档不可写 || 数据未就绪 || 目录与自定义双双无路
//   任何一条不满足时，provider 卡片照常显示，而自定义添加路径（API 地址 / API 密钥 /
//   模型列表）整个消失——页面上没有任何解释，也没有恢复入口。
//
// 修法（不改上游）：
//   healthy   → 什么都不渲染（上游流程健康时零足迹，不与上游按钮并存）；
//   disabled / withheld / absent → 渲染双语兜底卡片：
//     · 「重新检测」——入口恢复时替用户点开上游自己的添加卡，健康流程零重复；
//     · 手动创建表单（供应商 ID / API 地址 / API 密钥 / 模型 ID + 获取模型列表），
//       写入走上游同一组 remote 操作（settings.mutate + credentials.set，profile 形状与
//       上游 CustomProviderCard 的 createOnce 逐字段一致），取数走上游同一个发现通道
//       （custom-endpoint-discovery-960 打过端点优先补丁，baseURL 在场即按端点拉取）。
//   unknown   → 锚点未命中（未知语言/上游改版）：不渲染，绝不误报。
//
// 定位纪律：只匹配上游**自身发布面**——按钮/段落的全串文案（引擎自带字典，七种语言全收）
// 与添加面板的 DOM id 后缀（模板串生成，非哈希类名）。未知语言一律 fail-soft 为 unknown。
// 措辞纪律：界面不出现机器码、内部 key 与枚举值——命名空间与协议值只作写入目标，
// 绝不上屏；远端返回的原始报文一律不透传，只给可执行的下一步。
import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactElement } from 'react'
import { zh, en, NS } from './provider-entry.locales.ts'

// 类型声明：镜像上游 `ui-settings-models/src/client/slot-contract.ts` 的 footer 座位契约
// （同 provider-hint.tsx 的同形合并纪律：本插件不依赖设置页包，类型在构建期擦除，
// 不影响运行期分发）。
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'settings.models.footer': { kind: 'list'; scope: 'root'; owner: { children?: never } }
  }
}

export { NS as LOCALE_NS, zh, en }

export type ProviderEntryKey = keyof typeof zh

/** 添加按钮的全串文案（上游 ui-settings-models 自带字典，rc.1 与 rc.3 一致）。 */
export const ADD_ACTION_LABELS: readonly string[] = [
  '添加模型提供商',
  'Add model provider',
  'Agregar proveedor de modelo',
  'Ajouter un fournisseur de modèles',
  'Modellanbieter hinzufügen',
  'Добавить поставщика моделей',
  'Adicionar provedor de modelo',
]

/** 页面引言段的全串文案：判定「section 在场但添加按钮缺席」。 */
export const SECTION_INTRO_LABELS: readonly string[] = [
  '填入各提供商的 API 密钥即可使用其模型。',
  'Enter your API keys to use models from the following providers.',
  'Ingrese sus claves API para usar modelos de los siguientes proveedores.',
  'Entrez vos clés API pour utiliser les modèles des fournisseurs suivants.',
  'Geben Sie Ihre API-Schlüssel ein, um Modelle der folgenden Anbieter zu verwenden.',
  'Введите ключи API, чтобы использовать модели следующих поставщиков.',
  'Insira suas chaves API para usar modelos dos seguintes fornecedores.',
]

/** 自定义页签被禁用时的 title 标记（协议枚举为空的上游原文）。 */
export const CUSTOM_UNAVAILABLE_TITLES: readonly string[] = [
  '没有可用的 API 协议。',
  'No API protocol is available to declare.',
  'No hay ningún protocolo API disponible para declarar.',
  "Aucun protocole API n'est disponible à déclarer.",
  'Es ist kein API-Protokoll zur Deklaration verfügbar.',
  'Протокол API недоступен для объявления.',
  'Nenhum protocolo API está disponível para declaração.',
]

/** 添加面板的 DOM id 后缀（上游模板串生成，非哈希类名）。 */
const CATALOG_PANEL_SUFFIX = '-catalog-panel'
const CUSTOM_PANEL_SUFFIX = '-custom-panel'

/**
 * 分类结果。
 * - `unknown`：锚点未命中（未知语言、上游改版、页面未挂载）——不渲染任何东西。
 */
export type ProviderEntryState = 'healthy' | 'disabled' | 'withheld' | 'absent' | 'unknown'

/** 轮询周期与「添加按钮缺席」的静置窗（默认值即可用性/加载的实测分界，测试可注入缩短）。 */
export const POLL_MS = 400
export const ABSENT_SETTLE_MS = 2500

/** 节点参与命中/无障碍判定：不在 hidden 面板里，也不在 aria-hidden 子树里。 */
function reachable(node: Element): boolean {
  if (node.closest('[hidden]') !== null) return false
  if (node.getAttribute('aria-hidden') === 'true') return false
  return node.closest('[aria-hidden="true"]') === null
}

/**
 * 按 DOM 事实对 Models 页的自定义 provider 入口分类。
 * @param scope 查询范围（运行期为 document；测试注入局部子树）
 * @returns 当前入口状态
 */
export function classifyCustomProviderEntry(scope: ParentNode): ProviderEntryState {
  const buttons = [...scope.querySelectorAll('button')]
  const add = buttons.find(button =>
    ADD_ACTION_LABELS.includes((button.textContent ?? '').trim()) && reachable(button))
  if (add === undefined) {
    // 引言段在场而按钮缺席：加载中与「彻底无入口」同形，交给静置窗分辨。
    const sectionPresent = [...scope.querySelectorAll('p')]
      .some(paragraph => SECTION_INTRO_LABELS.includes((paragraph.textContent ?? '').trim()) && reachable(paragraph))
    return sectionPresent ? 'absent' : 'unknown'
  }
  if (add.disabled || add.getAttribute('aria-disabled') === 'true') return 'disabled'
  // 添加卡打开时的面板构成：只有目录面板 = 自定义模式被扣住（自定义命名空间缺席的深态）。
  const catalogPanel = scope.querySelector(`[id$='${CATALOG_PANEL_SUFFIX}']`)
  const customPanel = scope.querySelector(`[id$='${CUSTOM_PANEL_SUFFIX}']`)
  if ((catalogPanel !== null || customPanel !== null) && customPanel === null) return 'withheld'
  // 两块面板都在但自定义页签被禁用（协议枚举为空）：读上游自己的 title 标记。
  if (customPanel !== null
    && buttons.some(button => CUSTOM_UNAVAILABLE_TITLES.includes((button.getAttribute('title') ?? '').trim()))) {
    return 'withheld'
  }
  return 'healthy'
}

/** 卡片上「重新检测」的行为：入口恢复时替用户点开上游自己的添加卡。 */
export function openRestoredAddAction(scope: ParentNode): boolean {
  const buttons = [...scope.querySelectorAll('button')]
  const add = buttons.find(button =>
    ADD_ACTION_LABELS.includes((button.textContent ?? '').trim())
    && !button.disabled
    && button.getAttribute('aria-disabled') !== 'true'
    && reachable(button))
  if (add === undefined) return false
  add.click()
  return true
}

// ---------------------------------------------------------------------------
// 上游校验与派生规则的镜像（仅做客户端预检，语义与上游 CustomProviderCard 一致）。
// 这些常量只服务于写入与预检，**绝不上屏**。
// ---------------------------------------------------------------------------

/** 供应商 ID 规则（上游 ROUTE_PATTERN）。 */
export const ROUTE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** 自定义 provider 的设置命名空间（上游 CustomProviderCard 的 NS）。 */
export const CUSTOM_SETTINGS_NS = 'llm-pi-ai'

/** 本兜底表单面向的协议：OpenAI 兼容 chat completions（上游协议枚举成员之一）。 */
export const CUSTOM_API_PROTOCOL = 'openai-completions'

/** 凭据引用派生（上游 deriveKeyRef：大写 + 非 A-Z0-9 归下划线 + `_API_KEY`）。 */
export function deriveKeyRef(route: string): string {
  return `${route.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

/** Base URL 预检（上游 isHttpUrl：http / https 才算可用）。 */
export function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// 远端操作面：连接上游设置页使用的同一组 remote 服务。
// 上游 settings-models 插件自身的 inject 集合即含 `remote.llm` / `remote.settings` /
// `remote.credentials`，本插件以同样方式取用；连接失败只意味着表单缺席，
// 观察卡片与「重新检测」不受影响。
// ---------------------------------------------------------------------------

/** remote 调用的宽松结果形状（只取本插件用得到的字段）。 */
export interface RemoteCallResult {
  ok: boolean
  value?: unknown
  error?: { code?: string, message?: string }
}

/** `ctx.inject(['remote.llm', 'remote.settings', 'remote.credentials'])` 交给本模块的范围。 */
export interface ProviderOperationScope {
  remote: {
    llm: {
      listProviders(): Promise<RemoteCallResult>
      discoverModels(settingsNs: string, request: Record<string, unknown>): Promise<RemoteCallResult>
    }
    settings: {
      mutate(ns: string, ops: unknown[], expectedRevision?: unknown): Promise<RemoteCallResult>
    }
    credentials: {
      set(ref: string, value: string): Promise<RemoteCallResult>
    }
  }
}

/** 发现结果里的模型条目：形状由上游发现通道决定，这里按不透明对象透传。 */
export interface ProviderModelEntry { id?: unknown, [extra: string]: unknown }

export interface ProviderDiscoveryRequest {
  baseURL: string
  apiKey?: string
}

export type ProviderDiscoveryAnswer = { kind: 'found', models: ProviderModelEntry[] } | { kind: 'refused' }

/**
 * 兜底表单依赖的四个操作，全部经上游 remote 通道落地：
 * - `listRoutes`：现有自定义供应商 ID（防覆盖）。失败返回 `undefined`（未知 ⇒ 拒绝写入）。
 * - `discover`：按端点拉取模型列表（baseURL 在场即端点优先）。
 * - `write`：写入 profile（形状与上游 createOnce 一致）。
 * - `storeKey`：写入凭据（上游 storeCredential 同通道）。
 */
export interface ProviderOperations {
  listRoutes(): Promise<string[] | undefined>
  discover(request: ProviderDiscoveryRequest): Promise<ProviderDiscoveryAnswer>
  write(route: string, profile: Record<string, unknown>): Promise<'written' | 'conflict' | 'refused'>
  storeKey(ref: string, value: string): Promise<'stored' | 'refused'>
}

let connectedOperations: ProviderOperations | undefined

/** 把 remote 服务范围接进本模块（index.ts 在注入回调里调用一次）。 */
export function connectProviderOperations(scope: ProviderOperationScope): void {
  connectedOperations = {
    listRoutes: async () => {
      const response = await scope.remote.llm.listProviders()
      if (!response.ok || !Array.isArray(response.value)) return undefined
      const routes: string[] = []
      for (const entry of response.value) {
        if (typeof entry !== 'object' || entry === null) continue
        const record = entry as { provider?: unknown, settingsNs?: unknown, settingsPath?: unknown }
        const isCustom = record.settingsNs === CUSTOM_SETTINGS_NS
          || (Array.isArray(record.settingsPath) && record.settingsPath[0] === 'providers')
        if (isCustom && typeof record.provider === 'string') routes.push(record.provider)
      }
      return routes
    },
    discover: async request => {
      const payload: Record<string, unknown> = { baseURL: request.baseURL, api: CUSTOM_API_PROTOCOL }
      if (request.apiKey !== undefined && request.apiKey.length > 0) payload.apiKey = request.apiKey
      const response = await scope.remote.llm.discoverModels(CUSTOM_SETTINGS_NS, payload)
      if (!response.ok || !Array.isArray(response.value)) return { kind: 'refused' }
      return { kind: 'found', models: response.value as ProviderModelEntry[] }
    },
    write: async (route, profile) => {
      const response = await scope.remote.settings.mutate(
        CUSTOM_SETTINGS_NS,
        [{ op: 'set', path: ['providers', route], value: profile }],
        undefined,
      )
      if (!response.ok) return response.error?.code === 'settings/conflict' ? 'conflict' : 'refused'
      return 'written'
    },
    storeKey: async (ref, value) => {
      const response = await scope.remote.credentials.set(ref, value)
      return response.ok ? 'stored' : 'refused'
    },
  }
}

/** 当前已连接的远端操作面；未连接时返回 `undefined`（表单缺席，卡片仍在）。 */
export function getProviderOperations(): ProviderOperations | undefined {
  return connectedOperations
}

/**
 * 断开远端操作面（插件重载时的复位动作，也让判据能把「未连接」当成一等状态来钉）。
 * 断开后表单缺席，观察卡片与「重新检测」不受影响。
 */
export function disconnectProviderOperations(): void {
  connectedOperations = undefined
}

// ---------------------------------------------------------------------------
// 组件
// ---------------------------------------------------------------------------

/** 组件 props：`t` 由座位声明的 locale 命名空间注入（同 provider-hint 的座位形态）。 */
export interface ProviderEntryProps {
  t: (key: ProviderEntryKey) => string
  /** 测试接缝：轮询周期。 */
  pollMs?: number
  /** 测试接缝：缺席静置窗。 */
  settleMs?: number
}

const CARD_STYLE: CSSProperties = {
  margin: '8px 0 0',
  padding: '10px 12px',
  borderRadius: '8px',
  border: '1px dashed var(--dsw-alias-border-l3, rgba(127,127,127,0.35))',
  background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))',
  color: 'var(--dsw-alias-label-secondary, inherit)',
  fontSize: '12px',
  lineHeight: '1.5',
  display: 'flex',
  flexDirection: 'column',
  gap: '8px',
}

const TITLE_STYLE: CSSProperties = { fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)' }

const INPUT_STYLE: CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  height: '36px',
  padding: '0 8px',
  fontSize: '12px',
  borderRadius: '6px',
  border: '0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.4))',
  background: 'transparent',
  color: 'inherit',
}

const BUTTON_STYLE: CSSProperties = {
  height: '32px',
  padding: '0 12px',
  fontSize: '12px',
  borderRadius: '6px',
  border: '0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.4))',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
}

const PRIMARY_BUTTON_STYLE: CSSProperties = {
  ...BUTTON_STYLE,
  borderColor: 'var(--dsw-alias-border-l4, rgba(127,127,127,0.6))',
  fontWeight: 600,
}

const HINT_STYLE: CSSProperties = { color: 'var(--dsw-alias-label-tertiary, inherit)' }

const FIELD_STYLE: CSSProperties = { display: 'flex', flexDirection: 'column', gap: '4px' }

const ROW_STYLE: CSSProperties = { display: 'flex', flexDirection: 'row', gap: '8px', alignItems: 'center' }

const CANDIDATE_BOX_STYLE: CSSProperties = {
  maxHeight: '160px',
  overflowY: 'auto',
  border: '0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.4))',
  borderRadius: '6px',
  padding: '4px 6px',
  display: 'flex',
  flexDirection: 'column',
  gap: '2px',
}

const CHIP_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  padding: '2px 6px',
  borderRadius: '999px',
  border: '0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.4))',
}

const modelIdOf = (model: ProviderModelEntry): string =>
  typeof model.id === 'string' ? model.id : ''

/**
 * footer 座位组件：healthy/unknown 时不渲染，其余状态渲染兜底卡片。
 * 卡片包含说明、「重新检测」，以及远端操作面可用时的手动创建表单。
 * @param props 座位注入的翻译函数与测试接缝
 * @returns 兜底卡片或隐藏占位
 */
export function CustomProviderEntry(props: ProviderEntryProps): ReactElement {
  const t = props.t
  const pollMs = props.pollMs ?? POLL_MS
  const settleMs = props.settleMs ?? ABSENT_SETTLE_MS
  const [state, setState] = useState<ProviderEntryState>('unknown')
  const absentSinceRef = useRef<number | null>(null)
  const evaluateRef = useRef<() => void>(() => {})
  const [ops, setOps] = useState<ProviderOperations | undefined>(getProviderOperations())

  // 表单本地状态（仅在上游入口确实不可达时才出现在页面上）。
  const [route, setRoute] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [modelDraft, setModelDraft] = useState('')
  const [models, setModels] = useState<ProviderModelEntry[]>([])
  const [candidates, setCandidates] = useState<ProviderModelEntry[] | undefined>(undefined)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [fetching, setFetching] = useState(false)
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState(false)
  const [notice, setNotice] = useState<ProviderEntryKey | undefined>(undefined)
  const [formMessage, setFormMessage] = useState<ProviderEntryKey | undefined>(undefined)

  useEffect(() => {
    const evaluate = (): void => {
      const current = getProviderOperations()
      setOps(previous => (previous === undefined && current !== undefined ? current : previous))
      const raw = classifyCustomProviderEntry(document)
      if (raw === 'absent') {
        // 缺席必须稳定超过静置窗才算数：加载中的同形绝不闪卡片。
        if (absentSinceRef.current === null) absentSinceRef.current = Date.now()
        setState(Date.now() - absentSinceRef.current >= settleMs ? 'absent' : 'unknown')
        return
      }
      absentSinceRef.current = null
      setState(raw)
    }
    evaluateRef.current = evaluate
    evaluate()
    const timer = window.setInterval(evaluate, pollMs)
    return () => { window.clearInterval(timer) }
  }, [pollMs, settleMs])

  const retry = (): void => {
    // 先按「按钮恢复」重试（顺带把上游流程替用户点开），再落回即时重分类。
    if (!openRestoredAddAction(document)) evaluateRef.current()
  }

  const addManualModel = (): void => {
    const value = modelDraft.trim()
    if (value.length === 0) return
    if (models.some(model => modelIdOf(model) === value)) {
      setNotice('form.modelId.duplicate')
      return
    }
    setModels(previous => [...previous, { id: value }])
    setModelDraft('')
    setNotice(undefined)
  }

  const removeModel = (index: number): void => {
    if (models.length <= 1) {
      setNotice('models.keepOne')
      return
    }
    setModels(previous => previous.filter((_, position) => position !== index))
    setNotice(undefined)
  }

  const fetchModels = (): void => {
    if (ops === undefined || fetching) return
    const url = baseUrl.trim()
    if (!isHttpUrl(url)) return
    const key = apiKey.trim()
    setFetching(true)
    setNotice(undefined)
    setCandidates(undefined)
    setPicked(new Set())
    const request: ProviderDiscoveryRequest = { baseURL: url, ...(key.length > 0 ? { apiKey: key } : {}) }
    ops.discover(request).then(answer => {
      if (answer.kind === 'found') {
        setCandidates(answer.models)
        setPicked(new Set(answer.models.map((_, index) => index)))
        if (answer.models.length === 0) setNotice('fetch.empty')
      } else {
        setNotice('fetch.failed')
      }
    }).catch(() => {
      setNotice('fetch.failed')
    }).finally(() => {
      setFetching(false)
    })
  }

  const toggleCandidate = (index: number): void => {
    setPicked(previous => {
      const next = new Set(previous)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const adoptCandidates = (): void => {
    if (candidates === undefined) return
    const chosen = candidates.filter((_, index) => picked.has(index))
    const merged = [...models]
    for (const model of chosen) {
      const id = modelIdOf(model)
      if (id.length === 0) continue
      if (merged.some(existing => modelIdOf(existing) === id)) continue
      merged.push(model)
    }
    if (merged.length === 0) {
      setNotice('fetch.empty')
      return
    }
    setModels(merged)
    setCandidates(undefined)
    setPicked(new Set())
    setNotice(undefined)
  }

  const createProvider = (): void => {
    if (ops === undefined || creating || created) return
    const finalRoute = route.trim()
    const url = baseUrl.trim()
    if (!ROUTE_PATTERN.test(finalRoute) || !isHttpUrl(url) || models.length === 0) return
    setCreating(true)
    setFormMessage(undefined)
    ops.listRoutes().then(routes => {
      if (routes === undefined) {
        // 现有供应商清单拿不到：宁可拒绝写入，也不冒覆盖风险。
        setFormMessage('create.failed')
        return
      }
      if (routes.includes(finalRoute)) {
        setFormMessage('form.route.taken')
        return
      }
      const key = apiKey.trim()
      const keyRef = deriveKeyRef(finalRoute)
      // profile 形状与上游 createOnce 逐字段一致：displayName 缺省省略、
      // 有密钥才带 apiKeyEnv、模型条目按上游习惯逐条浅拷贝。
      const profile: Record<string, unknown> = {
        ...(key.length > 0 ? { apiKeyEnv: keyRef } : {}),
        api: CUSTOM_API_PROTOCOL,
        baseURL: url,
        models: models.map(model => ({ ...model })),
      }
      return ops.write(finalRoute, profile).then(written => {
        if (written !== 'written') {
          setFormMessage(written === 'conflict' ? 'create.conflict' : 'create.failed')
          return
        }
        if (key.length === 0) {
          setCreated(true)
          return
        }
        return ops.storeKey(keyRef, key).then(stored => {
          if (stored !== 'stored') setFormMessage('create.keyFailed')
          else setCreated(true)
        })
      })
    }).catch(() => {
      setFormMessage('create.failed')
    }).finally(() => {
      setCreating(false)
    })
  }

  if (state === 'healthy' || state === 'unknown') {
    return <div data-dsh-custom-provider-entry='' data-dsh-custom-provider-state={state} hidden />
  }

  const routeTrimmed = route.trim()
  const routeInvalid = routeTrimmed.length > 0 && !ROUTE_PATTERN.test(routeTrimmed)
  const url = baseUrl.trim()
  const urlInvalid = url.length > 0 && !isHttpUrl(url)
  const canFetch = !fetching && url.length > 0 && !urlInvalid
  const pickedCount = [...picked].filter(index => index < (candidates?.length ?? 0)).length
  const canCreate = !creating && !created
    && routeTrimmed.length > 0 && !routeInvalid
    && url.length > 0 && !urlInvalid
    && models.length > 0

  return (
    <div
      data-dsh-custom-provider-entry=''
      data-dsh-custom-provider-state={state}
      role='status'
      aria-live='polite'
      style={CARD_STYLE}
    >
      <div style={TITLE_STYLE}>{t('entry.title')}</div>
      <div>{t('entry.body')}</div>
      <div>
        <button type='button' onClick={retry} style={BUTTON_STYLE}>{t('entry.retry')}</button>
      </div>
      {created
        ? <div data-dsh-custom-provider-created=''>{t('create.done')}</div>
        : (ops !== undefined && (
          <form
            data-dsh-custom-provider-form=''
            style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
            onSubmit={event => {
              event.preventDefault()
              createProvider()
            }}
          >
            <div style={TITLE_STYLE}>{t('form.title')}</div>
            <div style={FIELD_STYLE}>
              <label htmlFor='dsh-custom-provider-route'>{t('form.route.label')}</label>
              <input
                id='dsh-custom-provider-route'
                type='text'
                value={route}
                placeholder={t('form.route.placeholder')}
                autoComplete='off'
                spellCheck={false}
                onChange={event => { setRoute(event.target.value) }}
                style={INPUT_STYLE}
              />
              {routeInvalid
                ? <div style={HINT_STYLE}>{t('form.route.invalid')}</div>
                : <div style={HINT_STYLE}>{t('form.route.hint')}</div>}
            </div>
            <div style={FIELD_STYLE}>
              <label htmlFor='dsh-custom-provider-baseurl'>{t('form.baseUrl.label')}</label>
              <input
                id='dsh-custom-provider-baseurl'
                type='text'
                inputMode='url'
                value={baseUrl}
                placeholder={t('form.baseUrl.placeholder')}
                autoComplete='off'
                spellCheck={false}
                onChange={event => { setBaseUrl(event.target.value) }}
                style={INPUT_STYLE}
              />
              {urlInvalid ? <div style={HINT_STYLE}>{t('form.baseUrl.invalid')}</div> : null}
            </div>
            <div style={FIELD_STYLE}>
              <label htmlFor='dsh-custom-provider-key'>{t('form.apiKey.label')}</label>
              <input
                id='dsh-custom-provider-key'
                type='password'
                value={apiKey}
                autoComplete='off'
                onChange={event => { setApiKey(event.target.value) }}
                style={INPUT_STYLE}
              />
              <div style={HINT_STYLE}>{t('form.apiKey.hint')}</div>
            </div>
            <div style={FIELD_STYLE}>
              <label htmlFor='dsh-custom-provider-model'>{t('form.modelId.label')}</label>
              <div style={ROW_STYLE}>
                <input
                  id='dsh-custom-provider-model'
                  type='text'
                  value={modelDraft}
                  placeholder={t('form.modelId.placeholder')}
                  autoComplete='off'
                  spellCheck={false}
                  onChange={event => { setModelDraft(event.target.value) }}
                  style={{ ...INPUT_STYLE, flex: 1 }}
                />
                <button type='button' onClick={addManualModel} style={BUTTON_STYLE}>{t('form.modelId.add')}</button>
              </div>
            </div>
            <div style={ROW_STYLE}>
              <button type='button' onClick={fetchModels} disabled={!canFetch} style={BUTTON_STYLE}>
                {fetching ? t('fetch.loading') : t('fetch.action')}
              </button>
              <span style={HINT_STYLE}>{t('fetch.hint')}</span>
            </div>
            {candidates !== undefined && candidates.length > 0
              ? (
                <div data-dsh-custom-provider-candidates='' style={CANDIDATE_BOX_STYLE}>
                  {candidates.map((model, index) => (
                    <label key={`${index}`} style={ROW_STYLE}>
                      <input
                        type='checkbox'
                        checked={picked.has(index)}
                        onChange={() => { toggleCandidate(index) }}
                      />
                      <span>{modelIdOf(model)}</span>
                    </label>
                  ))}
                </div>
              )
              : null}
            {candidates !== undefined && candidates.length > 0
              ? (
                <div>
                  <button
                    type='button'
                    onClick={adoptCandidates}
                    disabled={pickedCount === 0}
                    style={BUTTON_STYLE}
                  >
                    {t('fetch.adopt')}
                  </button>
                </div>
              )
              : null}
            {models.length > 0
              ? (
                <div style={FIELD_STYLE}>
                  <div style={HINT_STYLE}>{t('models.title')}</div>
                  <div style={ROW_STYLE}>
                    {models.map((model, index) => (
                      <span key={`${index}`} style={CHIP_STYLE}>
                        {modelIdOf(model)}
                        <button
                          type='button'
                          aria-label={`${t('models.remove')} ${modelIdOf(model)}`}
                          onClick={() => { removeModel(index) }}
                          style={{ ...BUTTON_STYLE, height: '24px', padding: '0 8px' }}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )
              : null}
            {notice !== undefined ? <div style={HINT_STYLE}>{t(notice)}</div> : null}
            <div>
              <button type='submit' disabled={!canCreate} style={PRIMARY_BUTTON_STYLE}>
                {creating ? t('create.loading') : t('create.action')}
              </button>
            </div>
            {formMessage !== undefined ? <div style={HINT_STYLE}>{t(formMessage)}</div> : null}
          </form>
        ))}
    </div>
  )
}
