/**
 * 九键条的**落点与布局接线**（自有注入层，不动上游任何文件）。
 *
 * ## 为什么是 DOM 注入而不是 slot
 *
 * 上游把侧边栏面板做成**一个 key 一个 slot 条目**（sidebar.right.pane.tab 是 keyed，
 * ui-sidebar-right/src/client/index.ts:190），且**没有任何 pane 底部槽**（0.14.2 方案 §1 枚举：
 * 该域只有 pane.tab / pane.tab.title / tab.menu.item / tab.guide / tab.guide.entry）。
 * 想加「终端 tab 内、终端下方」的一排键，slot 面做不到：同 key 再注册会**顶掉**终端的 body。
 *
 * 因此采用**受管 DOM 注入**：把键条作为 [data-sidebar-terminal]（上游 .root）的**最后一个子元素**
 * 插入。这一步同时白拿「不遮挡」的硬约束：
 *   - 上游 .root 是 display:flex; flex-direction:column; height:100%; min-height:0；
 *   - 上游 .screen 是 flex:1; min-height:0（terminal.module.css）；
 *   - 键条自己 flex:none。
 *   => 终端底边不超过键条顶边 是**布局不变量**，不是靠调数值凑出来的（防形态 B）。
 *
 * ## 为什么需要 MutationObserver
 *
 * .root 的 React 子节点列表会随状态变化（status / error / empty 分支增删），React 重建子列表时
 * 可能把我们手动插入的节点摘掉。因此注入是**幂等 + 自愈**的：观察 .root 的子列表，发现键条不在
 * 末尾就重新挂回。这与本插件既有的 watchStageVisibility（同仓 client/index.ts）是同一套
 * 「DOM 是外部真源、用观察者收敛」的做法。
 *
 * ## 三条不遮挡不等式怎么落地（判据 §3.6）
 *
 *   1. terminal.bottom <= keybar.top   -- 由「键条在流内、是 .root 最后一个 flex:none 子项」保证；
 *   2. keybar.bottom   <= imeTop       -- 由键条的 padding-bottom = IME inset 保证；
 *   3. terminal.bottom <= imeTop       -- 由 (1)+(2) 传递保证。
 *
 * 本模拟器壳侧 IME 高度**恒为 0**（0.14.2 方案 §2.4 实测），所以必须自行兜 visualViewport：
 * 同时监听 resize **与** scroll（keyboard-boundary.ts 的既有结论：只监听 resize 会漏掉
 * offsetTop 变化）。
 */

/** 上游终端根节点的选择器（布局宿主；键条与让开 IME 的留白都挂在它上面）。 */
export const TERMINAL_ROOT_SELECTOR = '[data-sidebar-terminal]'
/** 键条的 DOM 标记（CDP 断言与自愈观察都用它定位）。 */
export const KEYBAR_ATTR = 'data-terminal-keybar'
/** 提示面的 DOM 标记（不支持组合 / 唤起失败）。 */
export const KEYBAR_NOTICE_ATTR = 'data-terminal-keybar-notice'
/** 键条 CSS 注入的一次性 style 元素 id。 */
export const KEYBAR_STYLE_ID = 'dsh-terminal-keybar-style'
/** 键条的 CSS 变量名（底部留白，由 JS 写入）。 */
export const KEYBAR_INSET_VAR = '--dsh-terminal-keybar-inset'

/**
 * 计算键条需要承担的**底部留白**（纯函数，可单测）。
 *
 * ## 判据不是「键盘多高」，而是「键条自然落点还在可视底边之下多少」
 *
 * 键条是终端根的最后一个 flex:none 子项，跟随终端所在面板的底边。
 * 面板可能已经因软键盘缩小，或者只占分栏的一部分，所以用根节点实际底边与可视底边比较。
 *
 *   shortfall = max(0, 终端根底边 - 可见区域底边)
 *
 * 这个量是**自足**的：它不猜键盘多高，只描述「还差多少没让开」。
 *
 * ## 为什么不能再叠加壳侧 IME 变量（0.14.2-fx-1 真机缺陷实修）
 *
 * 用户原话：「九个终端控制键仍旧会额外上抬，上抬距离还恰好是比键盘高一个键盘」。
 *
 * 真因是**同一个键盘被计了两次**。壳侧 edge-to-edge 下做的是两件事
 * （MainActivity.kt:276-279）：把 IME inset 施加到 WebView 自身的**布局尺寸**
 * （webView.setPadding(0,0,0,ime)，注释写明这是 #197 机制①的根治——让布局视口真的变短，
 * 浏览器就没有可平移的余地），**同时**把同一个高度推成 CSS 变量 --dsh-android-ime-bottom。
 *
 * 旧实现用「布局视口高 - 视觉视口高」当键盘高度，再与壳侧变量取 max。吸收态下两者都等于同一个
 * 键盘高度，但布局视口**已经**因此变短了——键条的自然底边早就到了键盘顶，再加一份留白就是多抬一个键盘。
 *
 * 设备实测（CDP，360 CSS 宽，键盘 300，键条高 53）：
 *   基线               innerH=800 vvH=800 ime=0px   -> 键条 top=747（底 800，正确）
 *   吸收态（壳侧真实） innerH=500 vvH=500 ime=300px -> 键条 top=147（**应 447**，多抬 300）
 *   还原               innerH=800 vvH=800 ime=0px   -> 键条 top=747
 *
 * 新判据在同一组读数上给出 shortfall = 0；非吸收态（布局视口不随键盘变短的内核）仍得到
 * shortfall = 布局高 - 可视高，形态 A/C 的防线不变。
 *
 * ## 壳侧 IME 变量的残余职责：视觉视口整个读不到时的兜底
 *
 * 正常路径一律走 visualViewport（浏览器自己算的）；只有它 height 为 0（不可用）时才退回壳侧变量，
 * 避免「两条通道都没有」时把键条留在键盘底下。
 *
 * ## 系统条 / 安全区仍独立计入
 *
 * 壳侧只把 **IME** 吸收进了 WebView 布局尺寸（setPadding 的第四个参数就是 ime），系统手势条与安全区
 * 没进布局尺寸，所以它们照旧独立取 max。
 *
 * @param input - 原始读数（像素；未知给 0）。
 * @returns 底部留白像素（非负）。
 */
export function computeBottomInset(input: {
  readonly safeAreaBottom: number
  readonly shellSystemBottom: number
  readonly shellImeBottom: number
  readonly visualViewportHeight: number
  /** 视觉视口相对布局视口的纵向偏移（浏览器把内容平移进可视区时的量）。 */
  readonly visualViewportOffsetTop: number
  readonly layoutViewportHeight: number
  /** 终端根在布局视口坐标中的底边；无几何数据时用布局视口底边。 */
  readonly terminalBottom?: number
}): number {
  const finite = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0)
  const safe = finite(input.safeAreaBottom)
  const system = finite(input.shellSystemBottom)
  const layout = finite(input.layoutViewportHeight)
  const terminal = finite(input.terminalBottom ?? 0) || layout
  const viewportHeight = finite(input.visualViewportHeight)
  const viewportTop = finite(input.visualViewportOffsetTop)
  // 视觉视口可用时，壳侧 IME 变量不参与：它描述的高度已经在布局尺寸里生效过了（见上方实测）。
  const imeFallback = viewportHeight > 0 ? 0 : finite(input.shellImeBottom)
  // 还差多少没让开：布局视口底边 与 视觉视口底边 之差（为负即已让开，按 0）。
  //
  // 视觉视口不可用（height 为 0）时**没有**这条判据：此时 layout - 0 会退化成「整个布局视口高」，
  // 那不是留白而是把内容顶到屏幕外。该分支一律交给上面的壳侧兜底，不再自己算。
  const systemBottom = layout - Math.max(safe, system, imeFallback)
  const visualBottom = viewportHeight > 0 ? viewportHeight + viewportTop : Infinity
  return Math.max(0, terminal - Math.min(systemBottom, visualBottom))
}

/** 一个矩形（视口坐标，与 getBoundingClientRect 同基准）。 */
export interface Rect {
  readonly top: number
  readonly bottom: number
}

/** 遮挡违例。 */
export interface OcclusionViolation {
  readonly rule: 1 | 2 | 3
  readonly detail: string
}

/** 三条不遮挡不等式的输入。 */
export interface OcclusionInput {
  readonly terminal: Rect
  readonly keybar: Rect
  readonly imeTop: number
}

/**
 * 判定三条不遮挡不等式（纯函数，供 CDP 层断言复用，见判据 §3.6）。
 *
 * 反证（测试覆盖）：任一条单独越界都必须被抓到；三者全好时返回空数组。
 *
 * @param rects - 终端可视底边 / 键条顶底边 / IME 顶边（视口坐标）。
 * @param epsilon - 浮点容忍（默认 0.5px；子像素舍入不应判红）。
 * @returns 违例列表，空 = 三条全部成立。
 */
export function checkOcclusion(rects: OcclusionInput, epsilon = 0.5): readonly OcclusionViolation[] {
  const violations: OcclusionViolation[] = []
  if (rects.terminal.bottom > rects.keybar.top + epsilon) {
    violations.push({ rule: 1, detail: 'terminal.bottom=' + rects.terminal.bottom + ' > keybar.top=' + rects.keybar.top })
  }
  if (rects.keybar.bottom > rects.imeTop + epsilon) {
    violations.push({ rule: 2, detail: 'keybar.bottom=' + rects.keybar.bottom + ' > imeTop=' + rects.imeTop })
  }
  if (rects.terminal.bottom > rects.imeTop + epsilon) {
    violations.push({ rule: 3, detail: 'terminal.bottom=' + rects.terminal.bottom + ' > imeTop=' + rects.imeTop })
  }
  return violations
}

/**
 * 键条样式。**底部留白是唯一的动态量**，由 JS 写 KEYBAR_INSET_VAR 驱动；
 * 其余是静态布局（流内、flex:none、横向均分九键）。
 *
 * 硬约束映射（0.14.2 真机缺陷实修后）：
 *  - flex:none                    -> 键条不参与伸缩，占据自己的高度（不叠加，防形态 B）；
 *  - 根节点 padding-bottom:inset   -> 键条底边让开 IME/手势条（防形态 A）；
 *  - display:flex + 子项 flex:1 1 0 -> 九键均分（方案 §2.5 的「均分收缩」，不换两行）。
 *
 * ## 为什么让开的空白由**终端根节点**承担，而不由键条自己承担（真机缺陷实修）
 *
 * 缺陷现场：键盘弹出时，键条在真机上被撑成一整片灰（用户原话「拉伸过度了」）。
 * 真因是让开键盘的那块空间此前由**键条自己的 padding-bottom** 承担，而 background 与
 * border-top 挂在同一个元素上 —— 于是「留给键盘的空白」被涂成了键条底色。设备读数
 * （1260x2800，dpr 3.5 = 360x800 CSS）：键条应有高 52 CSS，实测绘制高约 214 CSS。
 *
 * 活体实测（把 --dsh-android-ime-bottom 从 0 调到 298）：键条绘制高 53 -> 351（一比一增长），
 * 按钮高恒 40；同时 keybar.bottom(800) > imeTop(502) —— 键条画到键盘底下去了（rule 2 违例）。
 *
 * 修法：把 inset 挪到**键条的祖先**（终端根节点的 padding-bottom）。padding 属于承载者自己的
 * 盒子，而根节点**没有背景**（上游 terminal.module.css 的 .root 无 background），于是那块空白
 * 露出页面底色，键条自身恒为 40+6+6=52。
 * 为什么不给键条自己改 margin-bottom：提示面（KEYBAR_NOTICE_ATTR）是键条的**后继兄弟**，
 * 键条的 margin 会把提示面一起推到底部（等于让 IME 盖住提示）；由根节点承担 padding 时，
 * 提示面仍在键盘之上。根节点是 height:100% + box-sizing:border-box，故 padding-bottom 只压缩
 * 内容盒（.screen 是 flex:1，随之变矮），不改变根节点自身占位 —— rule 1/2/3 三条同时成立。
 */
export const KEYBAR_CSS: string = [
  // Keep Chromium from taking the gesture before the terminal sees touchmove.
  TERMINAL_ROOT_SELECTOR, ' .xterm,', TERMINAL_ROOT_SELECTOR, ' .xterm *{touch-action:none!important}',
  // 让开 IME / 手势条：由**终端根节点**承担（它无背景，故露出页面底色而非键条底色）。
  TERMINAL_ROOT_SELECTOR, '{padding-bottom:var(', KEYBAR_INSET_VAR, ',0px)}',
  '[', KEYBAR_ATTR, ']{display:flex;flex:none;flex-direction:row;align-items:stretch;gap:4px;',
  'padding:6px 8px;',
  'box-sizing:border-box;border-top:1px solid var(--dsw-alias-border-l4);',
  // 0.14.2 rc.2 追版实修：此处原用一个上游 ui-theme 里**不存在**的 bg 令牌（死 token 门禁实测报出），
  // 不存在的令牌会让整条声明失效 -> 深色主题下白底白字。现取上游现存的 bg-layer-2（与下方 button 同源）。
  // 注：本注释刻意不写回那个已删令牌的字面量——该门禁扫的是全文引用，写进注释同样判红。
  'background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
  '[', KEYBAR_ATTR, '] button{flex:1 1 0;min-width:0;min-height:40px;padding:0 2px;',
  'border:1px solid var(--dsw-alias-border-l4);border-radius:8px;',
  'background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);',
  'font:var(--dsw-font-markdown-small);white-space:nowrap;overflow:hidden}',
  '[', KEYBAR_ATTR, '] button[data-latched="true"]{border-color:var(--dsw-alias-brand-primary);',
  'color:var(--dsw-alias-brand-primary)}',
  '[', KEYBAR_NOTICE_ATTR, ']{flex:none;margin:0;padding:4px 8px;',
  'font:var(--dsw-font-markdown-small);color:var(--dsw-alias-label-secondary);',
  'background:var(--dsw-alias-bg-layer-2);border-top:1px solid var(--dsw-alias-border-l4)}',
].join('')

/**
 * xterm 的宿主元素：上游把它交给 FitAddon 的那个 node。
 *
 * 上游事实（引擎树 dsh-client-ui-sidebar-terminal/lib/client.terminal.js）：
 *   `const observer = new ResizeObserver(measure); observer.observe(node)`
 *   `measure = () => { ...; fitScreen(xterm, addon, state, model) }`
 * 也就是**重排是以 node 的尺寸变化为唯一触发源**，没有对外暴露的 fit()/resize() 入口
 * （terminal / fit addon 都只活在 React 闭包里，`xterm.open(node)` 之后无从外部取得）。
 * 因此本插件要通知终端重排，唯一可行的最小手段是**让 node 的尺寸可观测地变一次**。
 *
 * 为什么取 .xterm 本身而不是 [data-sidebar-terminal]：ResizeObserver 观察的正是
 * `.xterm` 那个 node（上游 `.screen` 里 `.xterm{height:100%}`），观察 root 会漏掉
 * 「root 尺寸没变、但内容盒变矮」的情形（root 的 padding-bottom 就是这种）。
 *
 * @param root - 终端根节点。
 * @returns 宿主 node；结构不符时返回 null（调用方必须容忍）。
 */
export function terminalResizeTarget(root: HTMLElement): HTMLElement | null {
  const direct = root.querySelector<HTMLElement>('.xterm')
  if (direct !== null) return direct
  // 退一步：上游把 xterm 挂在 .screen 里（.screen > .xterm）；结构变化时按「第一个子元素」兜底。
  // 刻意不用 `instanceof HTMLElement`：本模块会被 jsdom 等宿主加载，那里的构造器来自各自 window，
  // 与 Node 全局不是同一个（实测 `ReferenceError: HTMLElement is not defined`）。
  const first = root.firstElementChild
  return first === null || first === undefined ? null : (first as HTMLElement)
}

/**
 * 通知终端重排一次（幂等、无副作用残留）。
 *
 * ## 为什么用「尺寸抖动」而不是派发事件
 *
 * 上游没有任何自定义重排事件；它只听 ResizeObserver。派发 `resize` 到 window 是骗自己：
 * ResizeObserver 不理会构造事件。另一种写法是读一次然后写回同一个值 —— 浏览器不会为
 * 「值没变」的赋值产生尺寸变化，观察者同样不触发。所以必须真的改一次尺寸再改回去。
 *
 * ## 两次写入顺序（缺一不可）
 *
 * 1. 先写成**当前同一尺寸**是无效的（见上），因此用 +1px/-1px 的整数抖动；
 * 2. 必须**同步**在同一个任务里写两次还是**分帧**写？—— 必须分帧：ResizeObserver 的回调
 *    在布局之后、绘制之前批量投递，同一任务内两次写入会被合并成一次「没有净变化」的观察。
 *    这里用 rAF 安排回写，并在回写前校验节点仍在文档里、且没有被别人改过高度。
 *
 * ## 失效条件（如实登记）
 *
 * - 宿主 node 的高度不是由自身 style 决定（例如被 flex 撑满且 inline height 会被忽略）：
 *   此时写 inline 高度会短暂生效但仍会触发一次观察，通常仍能工作；若上游改用
 *   `contain: size` 或把 node 换成 canvas-only 布局，抖动不再改变尺寸 → 本通知失效。
 * - 页面处于 `display:none` / 尺寸为 0（终端 tab 在后台）：不做抖动（见下），
 *   因为 0 尺寸本来就不会产生有意义的重排；切回前台时上游自己的观察者会重新触发。
 * - 上游若将来暴露真正的 `fit()` 入口，应改为直接调用它，届时本函数退化为兜底。
 *
 * @param root - 终端根节点。
 * @param schedule - 帧调度器（默认 rAF；测试可注入）。
 * @returns 是否真的安排了抖动。
 */
export function nudgeTerminalRefit(
  root: HTMLElement,
  schedule: (run: () => void) => void = defaultSchedule,
): boolean {
  const node = terminalResizeTarget(root)
  if (node === null) return false
  const view = node.ownerDocument?.defaultView ?? null
  const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
  // 尺寸为 0（后台 tab / 未布局）：抖动没有意义，也会把 0 写进 inline 高度污染下次布局。
  if (rect !== null && (rect.width === 0 || rect.height === 0)) return false
  const previous = node.style.height
  const base = rect !== null && rect.height > 0 ? rect.height : 0
  if (base <= 0) return false
  // 抖动 1px：足够产生两次不同的观察记录，又不会让用户看见。取整避免子像素被浏览器合并。
  const nudged = Math.max(1, Math.round(base) - 1)
  node.style.height = nudged + 'px'
  schedule(() => {
    // 回写前确认：节点还在文档里、且高度仍是我们写的那一个（别人没接管）。
    if (!node.isConnected) return
    if (node.style.height !== nudged + 'px') return
    if (previous === '') node.style.removeProperty('height')
    else node.style.height = previous
    // 让浏览器在回写后再走一次布局；某些内核要读一次几何才 flush。
    void (view === null ? undefined : node.getBoundingClientRect())
  })
  return true
}

/** 默认帧调度：优先 rAF，没有 rAF 的宿主（旧内核 / jsdom 精简档）退化为宏任务。 */
function defaultSchedule(run: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { run() })
  else setTimeout(run, 0)
}
