/**
 * 手机竖屏设置中心的容器层：**设置首页（分类）→ 二级页（可操作设置）→ 三级页（分区自己的下级页）**
 * （0.14.7-B 两级；0.15.0 补第三级）。
 *
 * 为什么落在容器层：设置外壳是上游只读 checkout（`ui-settings-general/SettingsRoot`），而竖屏此前是
 * 「横向标签行 + 内容同屏」——宽标签会被裁掉（设备实测「手机控…」被截断），且一级分类与二级内容同屏
 * 互相挤占高度。上游 `settings.section` 注册项只投影 `id / order / label`
 * （`shell-contract.ts` 的 `SettingsSectionRow`），且这三个字段**一个也不在 DOM 上**：nav 行按钮里只有
 * `navIcon(row.id)` 与本行 label。因此分层只能由本容器实现，且**列表本身仍由上游按注册顺序渲染**——
 * 本模块不建列表、不排序、不隐藏任何注册项，只做三件事（全部可逆）：
 *   1. 在面板上写 `data-dsh-settings-level`，由 `mobile-settings.css.ts` 决定「看列表」还是「看内容」；
 *   2. 追加一个返回控件（首页 = 关设置，二级页 = 回首页）与二级页标题；
 *   3. 给我方自有分区的一级行补一行短说明（D4）。图标与 label 一律沿用上游既有渲染（上游
 *      `navIcon` 已对未知 id 降级通用齿轮）；未知/第三方 id 不加说明、不改文案（D5 降级）。
 *
 * 身份问题（为什么按 label 匹配）：DOM 里能看见的只有 label 文本。我方自有分区在 `index.ts` 里注册的
 * 是固定中文字面量（不经 locale），故以该字面量为键是当下唯一可用的身份通道；`settings-nav.spec.ts`
 * 直接读 `index.ts` 断言「表键 ⊇ 我方注册的 label」，两边漂移会当场变红（新增分区必须同时补表）。
 *
 * 未保存修改：分层只切 CSS 与属性，React 组件树从不卸载（首页隐藏的只是内容列的 `display`），
 * 故二级页里正在编辑的值、滚动位置与展开态在「返回首页 → 再进入」之间原样保留。
 *
 * 只作用于手机形态：`html[data-dsh-mobile-form]` 缺席时本模块不写任何东西，横屏布局与行为不变。
 */

import { forwardControlClick } from './activation-guard.ts'
import { popSectionLayer, SETTINGS_BACK_EVENT } from './back-stack.ts'

/** 手机形态标记（`mobile/form-marker.ts` 写在 `<html>` 上，判据同上游 768px 断点）。 */
const MOBILE_FORM_ATTR = 'data-dsh-mobile-form'
/** 设置面板：面板自身没有稳定钩子，`form-marker` 按 nav/content 结构写在它上面。 */
const PANEL_SELECTOR = '[data-dsh-settings-dialog]'
/** 层级：由本模块写在面板上，CSS 据此切换「列表」与「内容」。 */
const LEVEL_ATTR = 'data-dsh-settings-level'
const LEVEL_HOME = 'home'
const LEVEL_DETAIL = 'detail'
/**
 * 三级页：分区**自己**还有一层下级页（「手机控制 → 无障碍通道 / Shizuku 授权 …」）。
 *
 * 真因（用户实报 B：第三层按系统返回直接跳回设置首页）：分层模型原先只有 home/detail 两级，
 * 分区内部的下级页在 DOM 上完全不可见 ⇒ 用户进到第三层时本模块仍认为自己在 detail，
 * 系统返回（= 点蒙层）走 goBack 的 detail 分支 ⇒ 直接退到设置首页，中间那一层被跳过。
 *
 * 判据不做成「再猜一层」：分区**自己**把下级层登记到 DOM 上（data-dsh-settings-sublayer +
 * data-dsh-settings-sublayer-title + 自己的返回控件 data-dsh-settings-sublayer-back），
 * 本模块只读这三个事实。分区没登记 = 它就停在二级页，行为与改动前一致（零回归面）。
 */
/** 三级页深度：0 = 停在二级页，1 = 分区内部还有一层（系统返回先弹这一层）。 */
const SUBDEPTH_ATTR = 'data-dsh-settings-depth'
/** 分区登记下级层的三个钩子（由分区自己渲染，见 dev-section/phone-control.tsx 的 subhead）。 */
const SUBLAYER_ATTR = 'data-dsh-settings-sublayer'
const SUBLAYER_TITLE_ATTR = 'data-dsh-settings-sublayer-title'
const SUBLAYER_BACK_ATTR = 'data-dsh-settings-sublayer-back'
/** 返回控件（首页 = 关设置，二级页 = 回首页）。 */
const BACK_ATTR = 'data-dsh-settings-back'
/** 「刚打开、用户还没动」的临时标记：只用于压掉默认选中行的背景。 */
const FRESH_ATTR = 'data-dsh-settings-fresh'
/** 顶部条：返回控件 +（二级页才显示的）分区标题 + 右侧占位。 */
const BAR_ATTR = 'data-dsh-settings-bar'
const BAR_TITLE_ATTR = 'data-dsh-settings-bar-title'
/** 一级行的短说明（只给我方自有分区）。 */
const DESC_ATTR = 'data-dsh-settings-nav-desc'
/** 一级行末端箭头：装饰元素，全部行都有（布局优化，不含任何文案）。 */
const CHEVRON_ATTR = 'data-dsh-settings-nav-chevron'
/** 一级行归属：`own` = 我方自有分区（带短说明），`other` = 上游/第三方（保持上游渲染）。 */
const ROW_ATTR = 'data-dsh-settings-nav'
/** 我方自有分区行的图标（替换上游对未知 id 的通用齿轮降级）；上游/第三方行没有这个节点。 */
const ICON_ATTR = 'data-dsh-settings-nav-icon'
/** 上游图标壳（0.2.2 起图标被包进 button > span > span[data-slot] > svg）。
 *
 * 样式表要靠它把壳归到 grid 的 icon 格。不能写成 span:has(svg)：本机 WebView 是
 * Chromium 97，:has() 要 105 才支持，且选择器列表里一项不支持就整条规则失效 ——
 * 图标壳会落进 `> nav button > span { grid-area: label }`，压在标题上。故由本模块打属性。 */
const ICON_CELL_ATTR = 'data-dsh-settings-nav-icon-cell'
/** 上游 nav 的两段结构（标题 + 列表）。面板没有稳定 class，只能按结构取，同 `form-marker`。
 *
 * 0.2.2 改了结构：`SettingsRoot.tsx` 里标题从 nav 内部搬到面板上（`<div className={css.navTitle}>`），
 * nav 里只剩一个列表 div。旧口径 `:scope > nav > div:nth-child(2)` 因此恒为 null，
 * `syncRows` / 一级/二级切换 / 返回条全部静默失效——真机表现就是「设置系统完全用不了」。
 * 改为按「哪个 div 里有 button」认列表、按 `aria-labelledby` 认标题，两种结构都成立。 */
const NAV_LIST_LEGACY_SELECTOR = ':scope > nav > div:nth-child(2)'

/** 列表容器标记：CSS 无法表达「含 button 的 div」，由本模块认出来后打上属性供样式引用。 */
const NAV_LIST_ATTR = 'data-dsh-settings-nav-list'
/** 标题容器标记：同上（0.2.2 起标题是面板的直接子节点，0.1.x 在 nav 里）。 */
const NAV_TITLE_ATTR = 'data-dsh-settings-nav-title'

/** 取 nav 里的列表容器：优先找含 button 的 div（新旧结构都成立），退化到旧序号口径。 */
function resolveNavList(panel: HTMLElement): HTMLElement | null {
  const nav = panel.querySelector<HTMLElement>(':scope > nav')
  let found: HTMLElement | null = null
  if (nav !== null) {
    for (const child of nav.children) {
      if (child.tagName === 'DIV' && child.querySelector('button') !== null) { found = child as HTMLElement; break }
    }
  }
  found ??= panel.querySelector<HTMLElement>(NAV_LIST_LEGACY_SELECTOR)
  if (found !== null && !found.hasAttribute(NAV_LIST_ATTR)) found.setAttribute(NAV_LIST_ATTR, '')
  return found
}

/** 取设置外壳自己的标题（`settings.header` 插槽）：按 `aria-labelledby` 认，0.1.x 再退化到 nav 首段。 */
function resolveNavTitle(panel: HTMLElement): HTMLElement | null {
  let found: HTMLElement | null = null
  const labelled = panel.getAttribute('aria-labelledby')
  if (labelled !== null && labelled !== '') {
    const byId = [...panel.children].find(child => child.id === labelled)
    if (byId instanceof HTMLElement) found = byId
  }
  if (found === null) {
    const nav = panel.querySelector<HTMLElement>(':scope > nav')
    const first = nav?.children[0]
    if (first instanceof HTMLElement && first.tagName === 'DIV' && first.querySelector('button') === null) found = first
  }
  if (found !== null && !found.hasAttribute(NAV_TITLE_ATTR)) found.setAttribute(NAV_TITLE_ATTR, '')
  return found
}
/** 上游把 `aria-current="true"` 只写在当前选中的一级行上（`SettingsRoot.tsx`）。 */
const ACTIVE_ROW_SELECTOR = 'nav button[aria-current="true"]'

/**
 * 「订阅」与「账号与余额」的分区名（issue #1288 第 3、7 条）。
 *
 * 身份通道同本模块其余表：DOM 里能看见的只有 label 文本。两个分区都由**第三方插件**
 * 注册——「账号与余额」来自上游只读的 settings-account 插件（且**只在已登录
 * `status === "credential-stored"` 时**才注册），「订阅」来自 vendored 的
 * dsh-plugin-subscriptions。所以这里做的是**装配**（把 A 的分区入口放进 B 的二级页），
 * 不是上游能力；上游改版时这两张表就是失效判据（见 syncSubscriptionsEntry 的降级分支）。
 */
const ACCOUNT_LABELS: readonly string[] = ['账号与余额', 'Account & balance']
const SUBSCRIPTIONS_LABELS: readonly string[] = ['订阅', 'Subscriptions']
/** 注入到「账号与余额」二级页里的那一行（本模块自己的节点，收回时删掉即可）。 */
const ACCOUNT_EXTRA_ATTR = 'data-dsh-settings-account-extra'
/** 首页被本模块隐藏的「订阅」行（只加一个属性，收回时去掉即复原）。 */
const HOME_HIDDEN_ATTR = 'data-dsh-settings-nav-hidden'

/**
 * 我方自有分区的「一行短说明」（D4），键 = `index.ts` 里注册的 label 字面量。
 *
 * 只登记我方自有一级分区；上游「通用设置 / 模型 / 内置插件 / 快照…」与第三方插件行一律不加说明、
 * 不改文案（D5）。表里少一个键 = 那一行按第三方处理（只保留上游 icon + label + 箭头），不是坏值。
 */
const OWN_SECTION_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
  ['开发者选项', '控制台、日志与更新'],
  ['手机控制', '屏幕、虚拟屏与特权通道'],
  ['通知', '任务提醒与授权请求'],
  ['模型能力', '补齐第三方模型的思考档位'],
  ['应用更新', '检查新版本并下载安装包'],
  ['手机存储', '把手机文件夹接进内置运行环境'],
  ['可选资源', '下载和管理 Linux 工作环境'],
  ['关于', '应用与引擎版本'],
])

/** English descriptions for the same own sections; the keys stay the registered labels. */
const OWN_SECTION_DESCRIPTIONS_EN: ReadonlyMap<string, string> = new Map([
  ['开发者选项', 'Console, logs, and updates'],
  ['手机控制', 'Screen, virtual displays, and privileged channels'],
  ['通知', 'Task alerts and approval requests'],
  ['模型能力', 'Thinking levels for third-party models'],
  ['应用更新', 'Check for a new version and download the installer'],
  ['手机存储', 'Bridge a phone folder into the harness'],
  ['Optional resources', 'Download and manage the Linux workspace'],
  ['关于', 'App and engine versions'],
])

/**
 * 我方自有分区的图标，键同上表。
 *
 * 为什么需要它：上游 `navIcon(id)` 只认识 5 个内置 id，我方 id（`android-dev` 等）不认识 →
 * 我方分区全落到同一个通用齿轮，用户无法凭图标区分分类。
 *
 * 为什么是内联几何而不是 import：上游图标是 React 组件
 * （`IconCodeOutlineMedium: (props) => JSX.Element`），而本模块是纯 DOM 容器——
 * `createRoot` + `flushSync` 只为取三份静态标记既拖进 react-dom 运行时，又让
 * `@types/react-dom` 成为新依赖（本包只有 `@types/react`）。这里直接沿用上游
 * `IconCodeOutlineArtwork` 等同一份 `d`/viewBox 数据（上游 16x16、stroke 1.3 的中档图标），
 * 因此外观与上游图标逐像素一致，且不引入任何依赖、不新增 SVG 资产文件。
 *
 * 边界：**只装饰本表登记的 label**。上游内置 id 与第三方/未知行一律不碰——上游不认识
 * 的 id 继续用上游自己的齿轮降级，本表绝不按「凡是齿轮就替换」去猜。
 */
const OWN_SECTION_ICONS: ReadonlyMap<string, SectionIcon> = new Map([
  // IconCodeOutlineMedium：对应「控制台、日志与更新」。
  ['开发者选项', {
    viewBox: '0 0 16 16',
    paths: [
      'M6.27612 1.5L4.52612 14.5',
      'M11.4739 1.5L9.72388 14.5',
      'M2.39868 5.5H14.0681',
      'M1.93188 10.5H13.6013',
    ],
  }],
  // IconFullscreenOutlineMedium：对应「屏幕、虚拟屏与特权通道」。
  ['手机控制', {
    viewBox: '0 0 16 16',
    paths: [
      'M2.33154 9.40576V13.1685C2.3318 13.4444 2.55556 13.6685 2.83154 13.6685H6.49463V14.6685H2.83154C2.00328 14.6685 1.3318 13.9967 1.33154 13.1685V9.40576H2.33154ZM13.1685 1.33154C13.9964 1.33199 14.6683 2.00352 14.6685 2.83154V6.40576H13.6685V2.83154C13.6683 2.5558 13.4441 2.33199 13.1685 2.33154H9.49463V1.33154H13.1685Z',
      'M9.4292 6.57077L13.914 2.08594',
      'M6.57077 9.4292L2.08594 13.914',
    ],
    // 上游此图标首段是填充路径（`fill: currentColor`），其余为描边。
    filledFirstPath: true,
  }],
  // IconAlarmClockOutlineMedium：对应「任务提醒与授权请求」。
  ['通知', {
    viewBox: '0 0 17 17',
    paths: [
      'M4.09372 11.9895L3.11865 14.0387',
      'M12.1392 11.9895L13.1143 14.0387',
      'M8.11646 4.78442V8.03442L10.6165 9.53442',
      'M8.11646 13.4094C11.154 13.4094 13.6165 10.947 13.6165 7.90942C13.6165 4.87186 11.154 2.40942 8.11646 2.40942C5.07889 2.40942 2.61646 4.87186 2.61646 7.90942C2.61646 10.947 5.07889 13.4094 8.11646 13.4094Z',
      'M1.75952 4.74323C2.30657 3.65639 3.12646 2.73047 4.12926 2.05542',
      'M14.3345 4.74323C13.7874 3.65639 12.9675 2.73047 11.9647 2.05542',
    ],
  }],
  // IconSparkleMedium：对应「补齐第三方模型的思考档位」。选它而不是 IconThinkOutlineMedium，
  // 是因为本模块的 `sectionIcon` 只支持「**首段**填充、其余描边」，而 Think 图标的填充段在第三段
  // （其中心圆点 `fill: currentColor`），表达不了；Sparkle 三段全为描边，与本模块能力相符。
  ['模型能力', {
    viewBox: '0 0 16 16',
    paths: [
      'M5.875 3C5.875 6.33333 7.54167 8 10.875 8C7.54167 8 5.875 9.66667 5.875 13C5.875 9.66667 4.20833 8 0.875 8C4.20833 8 5.875 6.33333 5.875 3Z',
      'M12.375 1.55823C12.375 3.39156 13.2917 4.30823 15.125 4.30823C13.2917 4.30823 12.375 5.22489 12.375 7.05823C12.375 5.22489 11.4583 4.30823 9.625 4.30823C11.4583 4.30823 12.375 3.39156 12.375 1.55823Z',
      'M12.375 10.4418C12.375 11.7751 13.0417 12.4418 14.375 12.4418C13.0417 12.4418 12.375 13.1084 12.375 14.4418C12.375 13.1084 11.7083 12.4418 10.375 12.4418C11.7083 12.4418 12.375 11.7751 12.375 10.4418Z',
    ],
  }],
  // IconDownloadOutlineMedium：对应「检查新版本并下载安装包」。
  // 另一个候选是 IconRefreshOutlineMedium（回环箭头，语义上更贴「重新检查」），但本分区的用户动作
  // 是**把一个新安装包取下来**，不是刷新当前内容；下载图标（向下箭头 + 托盘）表达的正是这件事。
  // 三段全为描边，与 `sectionIcon` 只能表达「首段填充」的能力相符（填充段错位的坑见上一条）。
  ['应用更新', {
    viewBox: '0 0 16 16',
    paths: [
      'M8 1.95317V10.0469',
      'M4.25 6.29688L8 10.0469L11.75 6.29688',
      'M1.5 10.0469V13.158C1.5 13.3937 1.60536 13.6198 1.79289 13.7865C1.98043 13.9532 2.23478 14.0469 2.5 14.0469H13.5C13.7652 14.0469 14.0196 13.9532 14.2071 13.7865C14.3946 13.6198 14.5 13.3937 14.5 13.158V10.0469',
    ],
  }],
  // IconFolderOutlineMedium 同源几何：对应「把手机文件夹接进内置运行环境」。
  // 三段全为描边，与 `sectionIcon` 只能表达「首段填充」的能力相符。
  ['手机存储', {
    viewBox: '0 0 16 16',
    paths: [
      'M1.5 4.5C1.5 3.39543 2.39543 2.5 3.5 2.5H6.17157C6.43669 2.5 6.69097 2.60536 6.87868 2.79289L8.20711 4.12132C8.39482 4.30903 8.6491 4.41432 8.91421 4.41432H12.5C13.6046 4.41432 14.5 5.30975 14.5 6.41432V11.5C14.5 12.6046 13.6046 13.5 12.5 13.5H3.5C2.39543 13.5 1.5 12.6046 1.5 11.5V4.5Z',
      'M1.5 6.91432H14.5',
    ],
  }],
])

/** 一个内联图标的几何定义：viewBox、各 `path` 的 `d`，以及首段是否走上游的填充路径。 */
interface SectionIcon {
  viewBox: string
  paths: readonly string[]
  filledFirstPath?: boolean
}

/**
 * 画一个自有分区图标：几何取自上游 artwork（见 `OWN_SECTION_ICONS`），描边宽度同上游中档图标 1.3。
 *
 * @param icon - 该分区的 viewBox 与 path 数据。
 * @returns 一个 `aria-hidden` 的 `svg`（名称由上游 label 承担，图标不进可访问名）。
 */
function sectionIcon(icon: SectionIcon): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', icon.viewBox)
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  // 上游图标带 `className`（css.navIcon，仅 flex: none）；这里由样式表按属性定位，不需要类名。
  svg.setAttribute('stroke-width', '1.3')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  icon.paths.forEach((d, index) => {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', d)
    if (icon.filledFirstPath === true && index === 0) path.setAttribute('fill', 'currentColor')
    else path.setAttribute('stroke', 'currentColor')
    svg.appendChild(path)
  })
  return svg
}

/** 画一个描边箭头；自带 SVG，不把图标库拉进插件。 */
export function strokeArrow(d: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 18 18')
  svg.setAttribute('width', '18')
  svg.setAttribute('height', '18')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', d)
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.6')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

/** 一级行的文本：跳过上游 0.2.2 的装饰图标和本模块注入的说明、箭头。 */
function rowLabel(button: Element): string {
  const label = [...button.querySelectorAll(':scope > span')].find(
    node => node.getAttribute('aria-hidden') !== 'true' && !node.hasAttribute(DESC_ATTR) && !node.hasAttribute(CHEVRON_ATTR),
  )
  return (label?.textContent ?? '').trim()
}

/** 上游把点击事件派发到的原生路径：点蒙层即关闭（`SettingsRoot` 的 mask.onClick）。 */
function maskOf(panel: Element): HTMLElement | null {
  return panel.parentElement?.querySelector<HTMLElement>(':scope > [aria-hidden="true"]') ?? null
}

/**
 * 当前分区是否登记了一层下级页，以及它的标题。
 *
 * @param panel - 设置面板（下级层节点在面板内的内容列里）。
 * @returns 标题非空时表示有下级层；没有则 null。
 */
function resolveSublayer(panel: HTMLElement): string | null {
  const node = panel.querySelector<HTMLElement>('[' + SUBLAYER_ATTR + ']')
  if (node === null) return null
  const title = (node.getAttribute(SUBLAYER_TITLE_ATTR) ?? '').trim()
  return title === '' ? null : title
}

/** 派发一次真实点击（带 mousedown：蒙层的关闭路径两种事件都有订阅者）。 */
function dispatchClick(target: Element): void {
  target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
}

/**
 * 手机竖屏设置中心的分层导航（挂在 `html` 级 observer 上的 reconcile 循环）。
 *
 * `attach` 起观察并把已有面板归位到首页；`detach` 收回全部注入物（属性、顶部条、说明行、箭头），
 * 保证热卸载后 DOM 回到上游原样。
 */
export class MobileSettingsNav {
  private observer: MutationObserver | null = null
  private attached = false
  private scheduled = false
  private detailTimer: ReturnType<typeof setTimeout> | undefined
  /** 当前追踪的面板；换面板（React 重建）时复位到首页。 */
  private panel: HTMLElement | null = null
  private level: string = LEVEL_HOME
  /**
   * 当前是否停在分区的下级层（= 三级页）。
   *
   * 与 [level] 分开存：**进入**下级层是分区自己的点击决定的（本模块看不见那次点击的内部 state），
   * 只能从 DOM 事实推出来；而 [level] 还要表达 home/detail 的返回语义。
   */
  private inSublayer = false
  /** 当前二级页对应的分区名（上游 aria-current 的事实）。 */
  private currentLabel: string | null = null
  /** 上一个二级页分区名：返回键据此回到「上一页」而不是一路退回列表。 */
  private readonly sectionHistory: string[] = []
  /**
   * 当前详情页是否已经「落定」：`aria-current` 追上了用户点的那一行。
   *
   * 刚进详情页时上游的 `aria-current` 还停在默认的第一行（通用设置），要等它挪到目标行。
   * 这段过渡期如果照常记账，就会把「通用设置」误记成上一页——表现为**从任何二级页返回
   * 都跳到通用设置**（用户反馈）。
   */
  private settled = false
  /** 面板刚打开、用户还没动过：此时压掉上游默认选中行的背景（不改 aria-current）。 */
  private freshPanel = false
  /** 刚进入二级页时先上屏的标题（等上游把 `aria-current` 挪到目标行后即可撤下）。 */
  private pendingTitle: string | null = null
  /** 同步完成后要落焦点的目标：`'back'` = 返回控件，`'row'` = 当前一级行。 */
  private focusTarget: 'back' | 'row' | null = null

  /** 开始观察并归位当前面板；重复调用无副作用。 */
  attach(): void {
    if (this.attached) return
    this.attached = true
    document.addEventListener('click', this.onClick, true)
    document.addEventListener('keydown', this.onKeyDown, true)
    document.addEventListener(SETTINGS_BACK_EVENT, this.onBackRequest)
    try {
      this.observer = new MutationObserver(() => { this.schedule() })
      // childList 覆盖面板与 nav 行的出现/重建；`aria-current` 是「当前分区」这一上游事实的
      // 唯一 DOM 落点，二级页标题与返回层级都要读它，故一并观察（属性过滤挡住流式 class/style 噪声）。
      this.observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [MOBILE_FORM_ATTR, 'aria-current'],
      })
      this.sync()
    } catch (error) {
      // 手机运行时护栏：这只是导航便利层，绝不能把插件主体拖下水。
      console.warn('[dsh-settings-nav] attach failed; the settings panel keeps its own layout', error)
    }
  }

  /** 撤掉观察与本模块写下的全部 DOM 事实。 */
  detach(): void {
    if (!this.attached) return
    this.attached = false
    clearTimeout(this.detailTimer)
    document.removeEventListener('click', this.onClick, true)
    document.removeEventListener('keydown', this.onKeyDown, true)
    document.removeEventListener(SETTINGS_BACK_EVENT, this.onBackRequest)
    this.observer?.disconnect()
    this.observer = null
    this.scheduled = false
    this.release(this.panel)
    // 面板可能已被上游整棵摘掉（不在文档里），兜一次文档级扫尾，确保不留孤儿节点。
    for (const node of document.querySelectorAll('[' + BAR_ATTR + ']')) node.remove()
    for (const node of document.querySelectorAll('[' + DESC_ATTR + '], [' + CHEVRON_ATTR + '], [' + ICON_ATTR + ']')) node.remove()
    for (const node of document.querySelectorAll('[' + ICON_ATTR + '-hidden]')) node.removeAttribute(ICON_ATTR + '-hidden')
    for (const node of document.querySelectorAll('[' + ICON_CELL_ATTR + ']')) node.removeAttribute(ICON_CELL_ATTR)
    for (const node of document.querySelectorAll('[' + ROW_ATTR + ']')) node.removeAttribute(ROW_ATTR)
    this.panel = null
    this.level = LEVEL_HOME
    this.inSublayer = false
    this.pendingTitle = null
    this.focusTarget = null
  }

  /**
   * 首页里点返回 = 关设置；二级页里点返回 = 回首页。
   *
   * 捕获阶段先在 document 上接手，点击不再往下走（本控件与上游导航无关，不需要它的 onSelect）。
   */
  private readonly onClick = (event: MouseEvent): void => {
    try {
      if (!document.documentElement.hasAttribute(MOBILE_FORM_ATTR)) return
      const target = event.target
      if (!(target instanceof Element)) return
      const panel = document.querySelector<HTMLElement>(PANEL_SELECTOR)
      if (panel === null) return

      if (target.closest('[' + BACK_ATTR + ']') !== null) {
        event.preventDefault()
        event.stopPropagation()
        if (window.__dshNavigationBack?.('control') === 'root' || window.__dshNavigationBack === undefined) {
          this.goBack(panel)
        }
        return
      }

      // 分区自己登记的下级层返回控件：点它等价于弹这一层（分区自己实现，本模块只让出事件）。
      // 不 preventDefault：那是分区自己的 onClick，本模块只负责不把它当成「一级行点击」。
      if (target.closest('[' + SUBLAYER_BACK_ATTR + ']') !== null) return

      // 一级分类：进入二级页。这里**不能**拦事件——真正切分区的仍是上游 onSelect。
      // 任何一次触碰都算「用户动过了」：撤掉 fresh，恢复上游的选中外观。
      if (this.freshPanel) {
        this.freshPanel = false
        document.querySelector('[data-dsh-settings-dialog]')?.removeAttribute(FRESH_ATTR)
      }

      const button = target.closest('nav button')
      if (this.level === LEVEL_HOME && button !== null && resolveNavList(panel)?.contains(button)) {
        // 浏览器派发真实点击时，捕获和冒泡监听器之间也可能清空微任务。
        // 把整个层级切换放到下一任务，避免 observer 提前隐藏 nav 或移动焦点。
        clearTimeout(this.detailTimer)
        this.detailTimer = setTimeout(() => {
          if (this.panel !== panel || this.level !== LEVEL_HOME || !panel.contains(button)
            || !panel.isConnected || !document.documentElement.hasAttribute(MOBILE_FORM_ATTR)) return
          this.enterDetail(button)
        }, 0)
        return
      }

      // 蒙层关闭请求：手机形态下面板占满视口，人点不到蒙层，所以走到这里的只有程序化关闭，
      // 而系统返回的 dialog 层正是「点蒙层」（`back-stack.ts` 的 closeDialog）。
      //
      // 二级页里先降一级而不是把设置整个关掉，于是 Android 返回天然逐级：detail -> home -> 关闭。
      // 这里不依赖 back-stack 是否另加 settings-level 层：若将来加了，那一层会直接点我们的返回键，
      // 走的也是同一个 backToHome，不存在两处各降一级。
      if (this.level === LEVEL_DETAIL && this.isSettingsMask(target, panel)) {
        event.preventDefault()
        event.stopPropagation()
        // 系统返回在 dialog 层表现为「点蒙层」——同样要走 goBack，
        // 否则「通用 → 关于 → 系统返回」会一次退到列表（用户反馈）。
        this.goBack(panel)
      }
    } catch (error) {
      console.warn('[dsh-settings-nav] click handling failed; the panel keeps upstream behavior', error)
    }
  }

  private readonly onBackRequest = (event: Event): void => {
    const panel = event.target
    if (!(panel instanceof HTMLElement) || !panel.matches(PANEL_SELECTOR) ||
      !document.documentElement.hasAttribute(MOBILE_FORM_ATTR)) return
    event.preventDefault()
    this.goBack(panel)
  }

  /**
   * Escape 在二级页里按「上一页」回退（没有上一页才回首页）。
   *
   * 上游 `useModalLayer` 把 Escape 接成「关设置」；二级页里那会一次退两级。捕获阶段先拦下，
   * 首页则原样放行给上游（它才是设置的关闭路径）。系统返回若走键盘通道也走这条路。
   */
  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || this.level !== LEVEL_DETAIL) return
    // A targeted Escape dispatched to another popup belongs to that popup.
    if (!event.isTrusted && window.__dshNavigationBack !== undefined) return
    const panel = document.querySelector<HTMLElement>(PANEL_SELECTOR)
    if (panel === null) return
    event.preventDefault()
    event.stopPropagation()
    if (window.__dshNavigationBack?.('control') === 'root' || window.__dshNavigationBack === undefined) {
      this.goBack(panel)
    }
  }

  /** 返回键：三级页先弹回二级页；二级页先回「上一页」，没有再回首页；首页关设置。 */
  private goBack(panel: HTMLElement): void {
    // 三级页的判据是 [inSublayer]（由分区登记的 DOM 事实推出），不是 [level]：
    // level 只表达首页/二级页两级，第三层是**二级页内部**再往下的一层。
    if (this.level === LEVEL_DETAIL && resolveSublayer(panel) !== null) {
      this.popSublayer(panel)
      return
    }
    if (this.level === LEVEL_DETAIL) {
      // 分区之间也能跳（如「通用 → 关于」），返回应回到跳转前那一页而不是直接回列表。
      for (let previous = this.sectionHistory.pop(); previous !== undefined; previous = this.sectionHistory.pop()) {
        const row = [...panel.querySelectorAll('nav button')].find(button => rowLabel(button) === previous)
        if (row !== undefined) {
          // 先把记账改成目标分区再点：否则这次「从 B 切回 A」会被记成新的历史，导致
          // 再按一次返回又跳回 B（往返循环，永远回不到列表）。
          this.currentLabel = previous
          this.settled = true
          this.pendingTitle = previous
          forwardControlClick(row as HTMLElement)
          return
        }
      }
      this.backToHome(panel)
      return
    }
    const mask = maskOf(panel)
    if (mask !== null) dispatchClick(mask)
    else panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  }

  /**
   * 弹回分区自己的下级层：在分区登记的那层上派发一个可取消事件，由分区自己退。
   *
   * 为什么不是「点分区那个返回控件」：手机形态下那个控件正是被样式表藏掉的那个
   * （一屏两个返回箭头，必须去掉一个），而全局激活护栏（activation-guard）会拦掉
   * 落在隐藏控件上的程序化点击——于是「点它」在真机上什么都不会发生（设备实测：
   * 系统返回后仍停在第三层，dsh-back 日志显示已派发到页面栈）。壳侧不能靠伪造点击去
   * 操作一个自己藏起来的控件，所以契约改成事件：分区监听、自己退、默认行为被取消即完成。
   *
   * 控件点击保留为兜底：分区只登记了控件而没监听事件时仍能退一层。两者都够不到时退回
   * 二级页——总比把返回吞掉好：吞掉会让「返回键没反应」。
   */
  private popSublayer(panel: HTMLElement): void {
    const layer = panel.querySelector<HTMLElement>('[' + SUBLAYER_ATTR + ']')
    if (layer !== null && popSectionLayer(layer)) return
    this.inSublayer = false
    this.focusTarget = 'back'
    this.sync()
  }

  /** 是否点在设置面板的蒙层上（蒙层是面板的兄弟节点，本模块按下标定位它）。 */
  private isSettingsMask(target: Element, panel: HTMLElement): boolean {
    const mask = maskOf(panel)
    return mask !== null && (target === mask || mask.contains(target))
  }

  private enterDetail(button: Element): void {
    const label = rowLabel(button) || null
    this.pendingTitle = label
    // 从列表进入：当前分区就是这一行，历史清空。
    // 不这么做的话，关闭设置再打开时会带着上一次的分区名，第一次切换就记出假历史，
    // 返回键会跳到用户根本没去过的分区。
    this.currentLabel = label
    this.sectionHistory.length = 0
    this.settled = false
    this.level = LEVEL_DETAIL
    this.focusTarget = 'back'
    this.sync()
  }

  private backToHome(panel: HTMLElement): void {
    this.level = LEVEL_HOME
    this.pendingTitle = null
    this.sectionHistory.length = 0
    this.settled = false
    this.focusTarget = 'row'
    this.sync()
  }

  private schedule(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (this.attached) this.sync()
    })
  }

  /**
   * 把 DOM 收敛到「当前面板 + 当前层级 + 当前注册结果」。
   *
   * 幂等：每次全量重算但只写变化的部分；面板消失或手机形态关闭时把注入物全部收回。
   */
  private sync(): void {
    try {
      const mobileForm = document.documentElement.hasAttribute(MOBILE_FORM_ATTR)
      const panel = mobileForm ? document.querySelector<HTMLElement>(PANEL_SELECTOR) : null
      if (panel === null) {
        this.teardown()
        return
      }
      if (panel !== this.panel) {
        // 新面板（首次打开或 React 重建）：旧面板先收干净（它可能已被摘出文档），
        // 新面板一律从首页开始，不沿用上一次的层级。
        this.release(this.panel)
        this.panel = panel
        this.level = LEVEL_HOME
        this.pendingTitle = null
        this.freshPanel = true
      }
      // 三级页的事实由分区自己登记（见 SUBLAYER_ATTR）：detail 之下还有一层时，深度写在面板上。
      //
      // 为什么深度不复用 data-dsh-settings-level：那张属性驱动整张样式表（列表/内容两套布局），
      // 再加一个取值要把每一条 detail 规则都改成 :is(detail, sub)，收益为零、回归面却是一整屏。
      // 第三层是**二级页内部**再往下的一层，单独一个深度属性既准确又不动布局。
      // 判据只读 DOM，不猜分区内部 state —— 分区没登记就没有第三层，与改动前完全一致。
      const sublayerTitle = this.level === LEVEL_DETAIL ? resolveSublayer(panel) : null
      this.inSublayer = sublayerTitle !== null
      if (panel.getAttribute(LEVEL_ATTR) !== this.level) panel.setAttribute(LEVEL_ATTR, this.level)
      const depth = this.inSublayer ? '1' : '0'
      if (panel.getAttribute(SUBDEPTH_ATTR) !== depth) panel.setAttribute(SUBDEPTH_ATTR, depth)
      // 刚打开时上游默认把第一行标成 aria-current，看着像「已经选中了通用设置」（用户反馈）。
      // 只压**外观**：给面板打 fresh 标记，用户第一次触碰就撤掉；aria-current 一律不动
      // ——返回时的焦点定位与标题跟随都依赖它，之前删标记的做法把这两件事弄坏了。
      if (this.freshPanel) panel.setAttribute(FRESH_ATTR, '')
      else panel.removeAttribute(FRESH_ATTR)
      const bar = this.ensureBar(panel)
      this.syncRows(panel)
      this.syncSubscriptionsEntry(panel)
      this.syncTitle(panel, bar)
      this.applyFocus(panel)
    } catch (error) {
      console.warn('[dsh-settings-nav] sync failed; the settings panel keeps upstream layout', error)
    }
  }

  /** 收回注入物（面板消失 / 退出手机形态 / 卸载）。 */
  private teardown(): void {
    this.release(this.panel)
    this.panel = null
    this.level = LEVEL_HOME
    this.inSublayer = false
    this.pendingTitle = null
    this.focusTarget = null
  }

  /**
   * 把一块面板还原成上游原样：层级属性、顶部条、说明行、箭头、行为标记全部撤掉。
   * @param panel - 要还原的面板；null 时无事可做。
   */
  private release(panel: HTMLElement | null): void {
    if (panel === null) return
    panel.removeAttribute(LEVEL_ATTR)
    panel.removeAttribute(SUBDEPTH_ATTR)
    for (const node of panel.querySelectorAll('[' + BAR_ATTR + '], [' + DESC_ATTR + '], [' + CHEVRON_ATTR + '], [' + ICON_ATTR + ']')) {
      node.remove()
    }
    // 上游图标只是被标记隐藏，收回时去掉标记即原样恢复。
    for (const node of panel.querySelectorAll('[' + ICON_ATTR + '-hidden]')) node.removeAttribute(ICON_ATTR + '-hidden')
    // 图标壳只是被打上定位属性，收回时去掉即恢复上游原样。
    for (const node of panel.querySelectorAll('[' + ICON_CELL_ATTR + ']')) node.removeAttribute(ICON_CELL_ATTR)
    for (const node of panel.querySelectorAll('[' + ROW_ATTR + ']')) node.removeAttribute(ROW_ATTR)
    for (const node of panel.querySelectorAll('[' + ACCOUNT_EXTRA_ATTR + ']')) node.remove()
    for (const node of panel.querySelectorAll('[' + HOME_HIDDEN_ATTR + ']')) node.removeAttribute(HOME_HIDDEN_ATTR)
  }

  /** 顶部条：返回控件 + 分区标题 + 右侧等高占位（标题因此真正居中）。 */
  private ensureBar(panel: HTMLElement): HTMLElement {
    const existing = panel.querySelector<HTMLElement>(':scope > [' + BAR_ATTR + ']')
    if (existing !== null) return existing
    const bar = document.createElement('div')
    bar.setAttribute(BAR_ATTR, '')

    const back = document.createElement('button')
    back.type = 'button'
    back.setAttribute(BACK_ATTR, '')
    back.setAttribute('aria-label', '返回')
    back.appendChild(strokeArrow('M11 4 6 9l5 5'))
    bar.appendChild(back)

    const title = document.createElement('span')
    title.setAttribute(BAR_TITLE_ATTR, '')
    bar.appendChild(title)

    const spacer = document.createElement('span')
    spacer.setAttribute('data-dsh-settings-bar-spacer', '')
    spacer.setAttribute('aria-hidden', 'true')
    bar.appendChild(spacer)

    // 面板的第一个子节点：首页时它绝对定位成返回浮标，二级页时它是一行真正的标题栏。
    panel.insertBefore(bar, panel.firstChild)
    return bar
  }

  /** 逐行补齐装饰：箭头给所有行，短说明只给我方自有分区。 */
  private syncRows(panel: HTMLElement): void {
    const list = resolveNavList(panel)
    if (list === null) return
    const rows = [...list.querySelectorAll<HTMLButtonElement>(':scope > button')]
    for (const row of rows) {
      if (row.querySelector(':scope > [' + CHEVRON_ATTR + ']') === null) {
        const chevron = document.createElement('span')
        chevron.setAttribute(CHEVRON_ATTR, '')
        chevron.setAttribute('aria-hidden', 'true')
        chevron.appendChild(strokeArrow('M7 4l5 5-5 5'))
        row.appendChild(chevron)
      }
      const label = rowLabel(row)
      const description = (document.documentElement.lang.toLowerCase().startsWith('en')
        ? OWN_SECTION_DESCRIPTIONS_EN
        : OWN_SECTION_DESCRIPTIONS).get(label)
      const existing = row.querySelector<HTMLElement>(':scope > [' + DESC_ATTR + ']')
      if (description === undefined) {
        // 未知 / 上游 / 第三方 id：只有上游本来的 icon + label 与我们的箭头，一个字都不加。
        existing?.remove()
        // 上游图标原样留用（含它自己对这些 id 的降级）；我方图标若曾装饰过则收回。
        this.syncRowIcon(row, label)
        row.setAttribute(ROW_ATTR, 'other')
        continue
      }
      row.setAttribute(ROW_ATTR, 'own')
      this.syncRowIcon(row, label)
      if (existing === null) {
        const span = document.createElement('span')
        span.setAttribute(DESC_ATTR, '')
        // 说明只是标题的补充：读屏用户听到的正是上游注册名，不该再被读一遍同义短句。
        span.setAttribute('aria-hidden', 'true')
        span.textContent = description
        row.appendChild(span)
      } else if (existing.textContent !== description) {
        existing.textContent = description
      }
    }
  }

  /**
   * 把「订阅」归到「账号与余额」二级页里（issue #1288 第 3、7 条）。
   *
   * 做法（两步，都可逆，都不改上游注册项本身）：
   *   1. 首页：把「订阅」这一行**隐藏**（只加 `data-dsh-settings-nav-hidden`，不删节点）——
   *      删了它这个分区就再也点不动了，而它仍是唯一的真实分区；
   *   2. 「账号与余额」的二级页里：往内容列顶部**注入一个可点的入口行**，点它就去点
   *      第 1 步隐藏的那个真实行 —— 所以进到订阅页之后的一切都是上游原样行为，
   *      本模块没有重实现任何订阅界面。
   *
   * 降级判据（上游改版/未登录时的失效面，必须**安静降级**、不许乱塞也不许报错）：
   *   · 找不到「订阅」行 → 什么都不做（既没隐藏也没注入）；
   *   · 找不到「账号与余额」行 → 什么都不做，**尤其不能隐藏订阅行**：
   *     该分区由上游 settings-account 插件**只在已登录时**注册，未登录时若隐藏了订阅行，
   *     订阅就彻底点不到了（这是本条最危险的失败模式）；
   *   · 当前不在账号与余额的二级页 → 移除注入行（切到别的分区不留孤儿）。
   */
  private syncSubscriptionsEntry(panel: HTMLElement): void {
    const list = resolveNavList(panel)
    if (list === null) return
    const rows = [...list.querySelectorAll<HTMLButtonElement>(':scope > button')]
    const find = (labels: readonly string[]): HTMLButtonElement | undefined =>
      rows.find(row => labels.includes(rowLabel(row)))
    const accountRow = find(ACCOUNT_LABELS)
    const subsRow = find(SUBSCRIPTIONS_LABELS)

    // 内容列（二级页）：注入行的宿主。取不到就什么都不做。
    const content = panel.querySelector<HTMLElement>(':scope > div:last-child > div:nth-child(2)')
    const existing = content?.querySelector<HTMLElement>(':scope > [' + ACCOUNT_EXTRA_ATTR + ']') ?? null
    const onAccountDetail = this.level === LEVEL_DETAIL
      && this.currentLabel !== null
      && ACCOUNT_LABELS.includes(this.currentLabel)

    // 只有两个分区都在场、且确实在账号二级页时才装配；其余情形一律复原。
    const shouldPlace = accountRow !== undefined && subsRow !== undefined && content !== null && onAccountDetail
    if (!shouldPlace) {
      existing?.remove()
      // 复原：首页行重新可见（未登录时账号分区缺席，绝不能把订阅藏起来）。
      subsRow?.removeAttribute(HOME_HIDDEN_ATTR)
      return
    }

    subsRow.setAttribute(HOME_HIDDEN_ATTR, '')
    if (existing !== null) return

    const entry = document.createElement('button')
    entry.type = 'button'
    entry.setAttribute(ACCOUNT_EXTRA_ATTR, '')
    // 复用一级行的观感：图标位留白 + 标签 + 箭头，让它在二级页里像「一个分区入口」
    // 而不是一条普通按钮。样式全部来自本包的语义属性（无内联字面量）。
    entry.style.cssText = 'display:flex;align-items:center;gap:12px;width:100%;box-sizing:border-box;'
      + 'min-height:52px;padding:12px 4px;background:transparent;border:none;cursor:pointer;'
      + 'color:var(--dsw-alias-label-primary);font-size:15px;line-height:20px;text-align:left'
    const label = document.createElement('span')
    label.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
    label.textContent = rowLabel(subsRow)
    const chevron = document.createElement('span')
    chevron.setAttribute('aria-hidden', 'true')
    chevron.style.cssText = 'flex:none;display:inline-flex;color:var(--dsw-alias-label-tertiary)'
    chevron.appendChild(strokeArrow('M7 4l5 5-5 5'))
    entry.append(label, chevron)
    // 点注入行 = 点上游那个真实的订阅行（section 切换仍由上游 onSelect 完成）。
    entry.addEventListener('click', () => { forwardControlClick(subsRow) })
    content.insertBefore(entry, content.firstChild)
  }

  /**
   * 给我方自有分区行换成该分区自己的图标（上游对未知 id 一律给通用齿轮，三个分类会长得一模一样）。
   *
   * 只影响本表登记的行：上游内置 id 与第三方/未知行不进这里，它们的图标仍是上游渲染。
   * 做法是「隐藏上游 svg + 插入我方 svg」，保证每一行**只有一个可见图标**；
   * 收回时把上游 svg 原样放回（不改上游节点本身，只加/去一个本模块的属性）。
   *
   * @param row - 一级行按钮。
   * @param label - 该行的上游注册名（本表的键）。
   */
  private syncRowIcon(row: HTMLButtonElement, label: string): void {
    const icon = OWN_SECTION_ICONS.get(label)
    // 判据必须是「整行里第一个带我方标记的 svg」，不能只看按钮的直接子节点：
    // 我方图标一旦落进上游的图标壳（span.navIcon > span），`:scope >` 就找不到它，
    // 下一次同步会把它当成上游齿轮加隐藏标记 —— 真机 2026-11-07 实锤：
    // 四个自有分区最后显示的是上游默认齿轮，我方图标被自己藏掉了。
    const injected = row.querySelector<SVGSVGElement>('[' + ICON_ATTR + ']')
    // The 0.2.2 icon slot is a display:contents child of the icon cell.
    // Hide the cell, including its grid footprint, and never match our SVG.
    const iconSvg = 'svg:not([' + ICON_ATTR + '])'
    const iconCell = [...row.querySelectorAll(':scope > span[aria-hidden="true"]:not([' + CHEVRON_ATTR + '])')]
      .find(cell => cell.querySelector(':scope > ' + iconSvg + ', :scope > [data-slot="settings.section.icon"] ' + iconSvg))
    // 图标壳的属性是给样式表定位用的：老内核没有 :has()，认不出「装着 svg 的 span」。
    // 每次同步重算，结构变化时就地纠正（多打的那个去掉，命中那个打上）。
    for (const span of row.querySelectorAll<HTMLElement>(':scope > span[' + ICON_CELL_ATTR + ']')) {
      if (span !== iconCell) span.removeAttribute(ICON_CELL_ATTR)
    }
    if (iconCell !== undefined && !iconCell.hasAttribute(ICON_CELL_ATTR)) iconCell.setAttribute(ICON_CELL_ATTR, '')
    const upstream = iconCell
      ?? row.querySelector(':scope > svg:not([' + ICON_ATTR + '])')
    if (icon === undefined) {
      injected?.remove()
      upstream?.removeAttribute(ICON_ATTR + '-hidden')
      return
    }
    // 上游那个齿轮对本行已无意义：留一个隐藏标记而不是删除，收回时是原样的上游节点。
    if (upstream !== null && !upstream.hasAttribute(ICON_ATTR + '-hidden')) {
      upstream.setAttribute(ICON_ATTR + '-hidden', '')
    }
    if (injected === null) {
      const svg = sectionIcon(icon)
      svg.setAttribute(ICON_ATTR, '')
      // 直接放在按钮里（与样式表的 `> svg[data-dsh-settings-nav-icon]` 对应，
      // 由 grid-area: icon 定位到图标格）；上游齿轮已被隐藏，同格不会再出现第二个图标。
      row.prepend(svg)
    }
  }

  /**
   * 顶部条标题：首页用设置外壳自己的标题，二级页用当前分区名。
   *
   * 两段文案都取自 DOM 里上游已经渲染的文本（首页 = `nav > div:first-child`，即
   * `settings.header` 插槽；二级页 = `aria-current` 那一行），本模块不新造任何一个分区名。
   *
   * 只在真的变了才写：给 textContent 赋同一个值仍会产生 childList 变更记录，
   * 而本模块自己就在监听 childList —— 无脑赋值会把 reconcile 变成自激循环。
   */
  private syncTitle(panel: HTMLElement, bar: HTMLElement): void {
    const title = bar.querySelector<HTMLElement>('[' + BAR_TITLE_ATTR + ']')
    if (title === null) return
    if (this.level === LEVEL_HOME) {
      // 首页：外壳标题（「设置」）。上游对 active 的兜底选择会选中第一行，用它当标题是错的。
      this.pendingTitle = null
      this.writeTitle(title, resolveNavTitle(panel)?.textContent ?? '')
      return
    }
    if (this.inSublayer) {
      // 三级页：标题取分区登记的那一层名字（「无障碍通道」…）。
      // 上游这里没有任何一层可读（分区内部页不是上游注册项），所以只能读分区的登记。
      this.pendingTitle = null
      this.writeTitle(title, resolveSublayer(panel) ?? '')
      return
    }
    const activeLabel = rowLabel(panel.querySelector(ACTIVE_ROW_SELECTOR) ?? panel.ownerDocument.createElement('span'))
    // 记录分区切换：详情页里从 A 换到 B 时把 A 记成「上一页」，返回键据此回到 A。
    if (activeLabel !== '') {
      // 过渡期（aria-current 还在默认第一行）只等不记，否则每个分区都会把
      // 「通用设置」误记成上一页。
      if (!this.settled) {
        if (activeLabel === this.currentLabel) this.settled = true
      } else if (activeLabel !== this.currentLabel) {
        if (this.currentLabel !== null) this.sectionHistory.push(this.currentLabel)
        this.currentLabel = activeLabel
      }
    }
    if (this.pendingTitle !== null) {
      this.writeTitle(title, this.pendingTitle)
      // 上游把 aria-current 挪到目标行后即可交回常规路径（期间语言切换也由它接手）。
      if (activeLabel === this.pendingTitle) this.pendingTitle = null
      return
    }
    this.writeTitle(title, activeLabel)
  }

  /** 只在文本真的变了才写回（见 syncTitle 的观测循环说明）。 */
  private writeTitle(title: HTMLElement, text: string): void {
    if (text !== '' && title.textContent !== text) title.textContent = text
  }

  /** 层级切换后把焦点放到真正是「当前页」的控件上（二级页 = 返回，首页 = 当前一级行）。 */
  private applyFocus(panel: HTMLElement): void {
    const target = this.focusTarget
    this.focusTarget = null
    if (target === 'back') {
      panel.querySelector<HTMLElement>('[' + BACK_ATTR + ']')?.focus()
      return
    }
    if (target === 'row') {
      const visible = (row: HTMLElement): boolean => {
        if (row.hasAttribute('disabled') || row.closest('[hidden], [inert]') !== null) return false
        for (let node: HTMLElement | null = row; node !== null && node !== panel; node = node.parentElement) {
          const style = window.getComputedStyle(node)
          if (style.display === 'none' || style.visibility === 'hidden') return false
        }
        return true
      }
      const active = panel.querySelector<HTMLElement>(ACTIVE_ROW_SELECTOR)
      const row = active !== null && visible(active) ? active
        : [...panel.querySelectorAll<HTMLElement>('nav button')].find(visible)
      row?.focus()
    }
  }
}
