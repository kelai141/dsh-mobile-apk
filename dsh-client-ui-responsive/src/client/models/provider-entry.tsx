// Models 页自定义 provider 入口的兜底挂载点（挂上游**官方扩展位** `settings.models.footer`）。
//
// 真因（0.2.1-rc.3 与 0.2.2-rc.3 产物一致，夹具逐字节同源）：
//   ModelsSection 的添加入口由一组运行期状态的**合取**决定——
//     customOffered = namespaces.get('llm-pi-ai') 在场
//     customEnabled = 协议枚举非空
//     按钮禁用     = 文档不可写 || 数据未就绪 || 目录与自定义双双无路
//   任何一条不满足时，provider 卡片照常显示，而自定义添加路径（API 地址 / API 密钥 /
//   模型列表）整个消失——页面上没有任何解释，也没有恢复入口。引擎侧历史事故
//   （settings.yaml 导入互踩、快照刷新半态引擎剪掉 pi-ai 段）都打在这个面上。
//
// 修法（不改上游）：在官方 footer 座位上常驻一个观察者——
//   healthy   → 什么都不渲染（上游流程健康时零足迹，不与上游按钮并存）；
//   disabled  → 添加按钮在场但被禁用：渲染兜底卡片；
//   withheld  → 添加卡已打开、只有目录面板（或自定义页签被禁用）：渲染兜底卡片；
//   absent    → 连添加按钮都没有且稳定超过静置窗（区分加载中）：渲染兜底卡片；
//   unknown   → 锚点未命中（未知语言/上游改版）：不渲染，绝不误报。
// 卡片提供「重新检测」：入口一旦恢复，直接替用户点开上游自己的添加卡，流程零重复。
//
// 定位纪律：只匹配上游**自身发布面**——按钮/段落的全串文案（引擎自带字典，七种语言全收，
// 与 provider-hint 的 both() 同一纪律但补齐了上游实际搭载的语言）与添加面板的 DOM id
// 后缀（`-catalog-panel` / `-custom-panel`，模板串生成，非哈希类名）。未知语言一律
// fail-soft 为 unknown，宁可不显示，不可误报。
import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { zh, en, NS } from './provider-entry.locales.ts'

// 类型声明：镜像上游 `ui-settings-models/src/client/slot-contract.ts` 的 footer 座位契约
// （同 provider-hint.tsx 的同形合并纪律：本插件不依赖设置页包，类型在构建期擦除，
// 不影响运行期分发；上游原文 `owner: ModelsFooterOwnerProps` 即空 props）。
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
  // 添加卡打开时的面板构成：只有目录面板 = 自定义模式被扣住（pi-ai 缺席的深态）。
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

/** 组件 props：`t` 由座位声明的 locale 命名空间注入（同 provider-hint 的座位形态）。 */
export interface ProviderEntryProps {
  t: (key: ProviderEntryKey) => string
  /** 测试接缝：轮询周期。 */
  pollMs?: number
  /** 测试接缝：缺席静置窗。 */
  settleMs?: number
}

/**
 * footer 座位组件：healthy/unknown 时不渲染，其余状态渲染兜底卡片。
 * @param props 座位注入的翻译函数与测试接缝
 * @returns 兜底卡片或 null
 */
export function CustomProviderEntry(props: ProviderEntryProps): ReactElement {
  const t = props.t
  const pollMs = props.pollMs ?? POLL_MS
  const settleMs = props.settleMs ?? ABSENT_SETTLE_MS
  const [state, setState] = useState<ProviderEntryState>('unknown')
  const absentSinceRef = useRef<number | null>(null)
  const evaluateRef = useRef<() => void>(() => {})

  useEffect(() => {
    const evaluate = (): void => {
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

  if (state === 'healthy' || state === 'unknown') {
    return <div data-dsh-custom-provider-entry='' data-dsh-custom-provider-state={state} hidden />
  }
  return (
    <div
      data-dsh-custom-provider-entry=''
      data-dsh-custom-provider-state={state}
      role='status'
      aria-live='polite'
      style={{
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
      }}
    >
      <div style={{ fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)' }}>{t('entry.title')}</div>
      <div>{t('entry.body')}</div>
      <div>
        <button
          type='button'
          onClick={retry}
          style={{
            height: '32px',
            padding: '0 12px',
            fontSize: '12px',
            borderRadius: '6px',
            border: '0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.4))',
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
          }}
        >
          {t('entry.retry')}
        </button>
      </div>
    </div>
  )
}
