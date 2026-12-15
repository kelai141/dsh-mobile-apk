/**
 * Mobile settings-panel adaptation (issue #1; 2026-09-03 rework, 2026-09-10 de-fork;
 * 2026-10-11 layering for 0.14.7-B).
 *
 * Upstream SettingsRoot draws a fixed overlay with an 800px two-column panel
 * (nav + options). On the phone form it must reflow to a single column and fill
 * the viewport (user requirement: 设置页全屏显示). The panel uses flex directly
 * because older WebViews discard upstream's range-syntax media query. 0.14.7-B splits it
 * into two levels: 设置首页（分类列表）→ 二级页（可操作设置）. The level is published as
 * `data-dsh-settings-level` on the panel by mobile/settings-nav.ts; this sheet only reads it.
 *
 * The panel renders inside the sidebar subtree, whose CSS-Module class names are
 * hashed and unreachable from here — and its own markup carries no stable
 * attribute. The mobile marker therefore tags the panel
 * (`data-dsh-settings-dialog`, written from its nav/content structure) and this
 * sheet keys on that tag plus the phone-form flag: pure attribute selectors,
 * effective on old kernels too (no `:has()`).
 *
 * Contents are always mounted: switching levels only toggles `display`, so a
 * half-edited section keeps its values, its scroll position and its open rows.
 */

export const MOBILE_SETTINGS_CSS: string = `
  /* WebView 83 drops inset:0. The fixed portal then starts after the app
     (y = viewport height), in both single-column and two-column layouts.
     Restore only the upstream overlay and mask offsets, not the panel size. */
  @supports not (inset: 0) {
    [data-dsh-settings-overlay] {
      top: 0;
      right: 0;
      bottom: 0;
      left: 0;
    }
    [data-dsh-settings-overlay] > [aria-hidden='true'] {
      top: var(--dsh-frame-chrome-top, 0px);
      right: 0;
      bottom: 0;
      left: 0;
    }
  }

  /* 选择器必须带 [role="dialog"][aria-modal="true"] —— 这不是审美，是**优先级必需**。
   *
   * vendored 订阅插件注入了一条全局规则。**定位方式刻意不写行号**（行号每加一句注释就漂）：
   *   document.querySelector('style[data-plugin="dsh-plugin-subscriptions"]')
   * 它注入的是：
   *   div[role="dialog"][aria-modal="true"]:has(> nav) { padding-top: 14px }
   * 给**任何带 nav 的 dialog** 加 14px，我们的设置面板也命中。优先级对比：
   *   它   div + [role] + [aria-modal] + :has(>nav)            = (0,2,2)
   *   原来 html + [data-dsh-mobile-form] + [data-dsh-settings-dialog] = (0,2,1)  → 输给它
   * 于是面板 padding-top 被压成 14px 而不是真实的 inset（实测 24px），顶部条就被状态栏遮住。
   *
   * 用户报的是「一级正常、二级异常」——那是**线上基线**（0972fc24）的形状：那时一级页顶部条是
   * absolute + top:inset，不吃面板 padding，所以只有二级页坏。本 PR 已把两级统一成正常流
   * （见下方 bar 规则），所以**修复态下两级都吃面板 padding**：这条优先级对两级同时生效，
   * 不再是「只有二级页」的成因了。
   *
   * 本处是**第二道防线**：根因侧已在 vendored 插件里把规则收窄成
   * html:not([data-dsh-mobile-form]) …（桌面形态才加那 14px），两层各自独立充分；
   * 保留本处是为了插件某次追版又退回裸选择器时宿主仍压不回去。
   * 不用 !important，也不用 :has()（本包要在老内核上生效）。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][role='dialog'][aria-modal='true'] {
    position: relative;
    box-sizing: border-box;
    width: 100vw;
    max-width: none;
    /* The panel is centred by its fixed overlay, so shrinking the height would
       move its header back under the status bar. Keep the full height and inset
       the content instead: border-box keeps the total box at 100vh. */
    /* ── 状态栏遮挡标题栏的根因（issue #1288 第 2 条）─────────────────────────
     * 实测排除的三条错误假说（都验证过不是它）：
     *   · 「WebView 没吃 insets」——insets 是好的。壳侧把 max(bars.top, cutout.top) 折算成
     *     CSS px 写到 --dsh-android-system-top（MainActivity.pushWebInsets），
     *     --dsh-mobile-top-inset 取它（mobile-form.css.ts）。设备实测（关闭沉浸式、
     *     状态栏 36px / density 1.5）：--dsh-android-system-top = 24px ✓。
     *   · 「行高/padding 不够」——把 inset 加到 24px 之后 bar.top 仍是 12，不是 24。
     *   · 「position:absolute 少算了一份 inset」——把顶部条还原成 absolute 后 bar.top
     *     依然是 24，判据不变红；负控当场否掉了这个假说。
     *
     * 真因：**面板被 overlay 的 align-items:center 居中**。
     * 上游 SettingsRoot 的蒙层是 position:fixed; display:flex; align-items:center;
     * justify-content:center 的居中容器。本面板在手机形态下是 height:100vh +
     * padding-top:inset；box-sizing 一旦不是 border-box（或视口高度与 100vh 有偏差，
     * 例如键盘/浏览器 UI 让可视高度略小），面板就比视口**高一点点**，居中于是把
     * 上溢量的一半顶出视口顶：实测面板 top=-12、bar.top=12、标题 top=26 —— 正好
     * 是用户截图里「标题与返回箭头只看得见下半截」。
     * 这也解释了为什么不是每一页都同样严重：溢出量随页面内容与视口高度变化。
     *
     * 修法（一条根因，改在公共容器上，不逐页打补丁）：
     *   ① 整屏面板不参与居中：align-self:flex-start + margin:0。它本来就该占满视口，
     *      「居中」对它没有任何语义，只会把溢出量分到两端。
     *   ② 面板用 box-sizing:border-box（下方已声明），100vh 含 padding，不再溢出。
     *   ③ 顶部条回到 flex 正常流（见下方 bar 规则），inset 只由面板的 padding-top 消费一次。
     * 判据：标题与返回箭头的 rect.top ≥ 状态栏底部（--dsh-mobile-top-inset 的实测值）。 */
    align-self: flex-start;
    margin: 0;
    height: 100vh;
    max-height: none;
    padding-top: var(--dsh-mobile-top-inset, 0px);
    padding-left: var(--dsh-mobile-left-inset, 0px);
    padding-right: var(--dsh-mobile-right-inset, 0px);
    background: var(--dsw-alias-bg-layer-2);
    border-radius: 0;
    display: flex;
    flex-direction: column;
  }

  /* 顶部条：**两级共用这一套规则**（issue #1288 第 2 条）。
   *
   * 这两条（首页 absolute、二级页 relative）原来不一致，看着像「有的页切、有的页不切」，
   * 但把首页还原成 absolute 后 bar.top 仍是 24——所以它**不是**切字的成因（见面板规则里
   * 的实测记录，真因是 overlay 居中）。这里统一成正常流仍然值得：
   *   · 顶部条作为面板的第一个 flex 项、flex:none —— 永远不参与滚动，也不会被顶出视口；
   *   · inset 只由面板的 padding-top 消费一次，避免两处各算一份的隐患。
   * 判据：标题/返回箭头的 rect.top ≥ 状态栏底部（= --dsh-mobile-top-inset 的实测值）。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog] > [data-dsh-settings-bar] {
    position: relative;
    top: auto;
    left: auto;
    right: auto;
    z-index: 2;
    display: flex;
    align-items: center;
    /* 标题已改为绝对居中（见下方 bar-title 规则），这里让返回键与右侧占位各贴一边，
       否则标题脱离文档流后两者会并排挤在左侧。 */
    justify-content: space-between;
    gap: 8px;
    flex: none;
    box-sizing: border-box;
    min-height: 52px;
    padding: 0 8px;
    /* 压住下方滚动经过的列表行（首页时列表从标题条底下滚过）。 */
    background: var(--dsw-alias-bg-layer-2);
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='detail'] > [data-dsh-settings-bar] {
    border-bottom: 1px solid var(--dsw-alias-border-l1);
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog] [data-dsh-settings-bar-title] {
    position: absolute;
    top: 50%;
    left: 0;
    right: 0;
    transform: translateY(-50%);
    width: max-content;
    max-width: calc(100% - 112px);
    /* 老内核兼容：不用 margin-inline（Chrome 87+），用两条物理边。 */
    margin-left: auto;
    margin-right: auto;
    flex: none;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    text-align: center;
    font-size: 17px;
    font-weight: 600;
    line-height: 24px;
    color: var(--dsw-alias-label-primary);
  }

  /* 右侧占位：让标题在视觉上真正居中（与返回控件等高）。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog] [data-dsh-settings-bar-spacer] {
    flex: none;
    width: 40px;
    height: 40px;
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog] [data-dsh-settings-back],
  html[data-dsh-mobile-form] [data-dsh-main-panel-head] [data-dsh-main-panel-back] {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--dsw-alias-label-primary);
    cursor: pointer;
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog] [data-dsh-settings-back]:hover,
  html[data-dsh-mobile-form] [data-dsh-main-panel-head] [data-dsh-main-panel-back]:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog] [data-dsh-settings-back]:focus-visible,
  html[data-dsh-mobile-form] [data-dsh-main-panel-head] [data-dsh-main-panel-back]:focus-visible {
    outline: 2px solid var(--dsw-alias-link);
    outline-offset: 2px;
  }

  /* ── 首页：整屏是本方分类列表 ────────────────────────────────────── */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='home'] > nav {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    box-sizing: border-box;
    width: 100%;
    height: auto;
    gap: 0;
    /* 标题条已回到正常流（见 bar 规则），列表不再需要为绝对定位预留 56px。 */
    padding: 8px 12px 16px;
    /* ── 一级列表独立可滚（issue #1288 第 1 条）─────────────────────────────
     * 三件事缺一不可，缺任何一件都会「看起来能滚、实际不动」：
     *   · flex: 1 + min-height: 0 —— flex 子项默认 min-height: auto 会被内容撑开，
     *     那样 overflow-y:auto 永远不产生滚动（scrollHeight === clientHeight）；
     *   · overflow-y: auto —— 滚动发生在这个列表里，而不是被面板裁掉；
     *   · overscroll-behavior: contain —— 滚到底不要传染给外层（否则整页跟着弹）。
     * 注意列表内容仍是上游注册顺序渲染的子节点，这一层只负责滚动。 */
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    border: none;
  }

  /* 标题行的文案仍由上游渲染（本模块把它抄进标题条），这里只是不重复显示。
   *
   * 必须按属性认，不能按 div:first-child：0.2.2 把标题搬到了面板上（css.navTitle），
   * nav 里只剩列表这一个 div —— 于是 div:first-child 命中的正是列表本身，
   * 整份一级列表被 display:none 藏掉。真机表现就是「面板只剩一行字，什么都点不了」。
   * 属性由 settings-nav.ts 的 resolveNavTitle/resolveNavList 打上，新旧结构都成立。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='home'] > nav > [data-dsh-settings-nav-title],
  /* 0.2.2 把标题从 nav 内搬到了面板直接子级（css.navTitle）。旧规则只盖住 nav 内那一份，
     于是上游标题和我们自己那条返回条上的标题同时出现 —— 真机表现是「上下两个 Settings」。
     两份都盖掉：我方返回条（[data-dsh-settings-bar]）是唯一该显示标题的地方，
     它同时承载二级页的返回控件，删不得。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > [data-dsh-settings-nav-title] {
    display: none;
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='home'] > nav > [data-dsh-settings-nav-list] {
    display: flex;
    flex-direction: column;
    gap: 2px;
    overflow: visible;
  }

  /* 首页只留「nav（一级列表）+ 我方标题条」，其余直接子 div 一律不显示。
   *
   * 0.2.2 把面板拆成 navTitle / nav / header / options 四个直接子节点，
   * 旧规则 div:last-child { display:none } 只盖住 options，header 露在外面 ——
   * header 里是上游的 settings.action 槽 + 关闭叉号，于是首页出现
   * 「我方返回条 + 上游叉号」两个退出控件（用户实报）。
   * 用 :not([data-dsh-settings-bar]) 保住我方标题条，其余 div 全收掉；
   * 关闭整体设置仍可走：我方返回条（首页时它就是关闭）或系统返回。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='home'] > div:not([data-dsh-settings-bar]) {
    display: none;
  }

  /* ── 一级行：上游图标 + 标题 +（我方自有分区的）一行短说明 + 箭头 ── */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    grid-template-areas: 'icon label chevron';
    /* 行间隙归零、说明自带 2px 上边距：两种行的行盒高度只由内容决定，
       图标跨两行时的中线才有确定值（真正解决下沉的是下面那条 other 行规则）。 */
    /* 统一尺度（4px 基数）：图文间距 12、上下留白 12、两侧留白 16。 */
    gap: 0 12px;
    align-items: center;
    /* 行按内容高度整体居中，不被 min-height 拉伸。 */
    align-content: center;
    box-sizing: border-box;
    width: 100%;
    height: auto;
    min-height: 48px;
    padding: 9px 16px;
    border-radius: var(--dsw-radius-md);
  }

  /* 默认跨两行、在整块里居中（与上游 navIcon 的观感一致）。
     只有「无说明」的行改成只占第一行，见下面 other 行那条规则。
   *
   * 0.2.2 把图标包进了 span（SettingsRoot.tsx 的 span.navIcon），不再直接是 > svg。
   * 旧选择器因此不匹配，图标 span 落到下面那条 > nav button > span { grid-area: label }，
   * 和标题叠在同一格 —— 真机表现是「图标压在文字上」。故补 span:has(> svg) 这一路，
   * 两种结构都归到 icon 格。
  *
  * 但 span:has(svg) 在老内核上是死路：本机 WebView 是 Chromium 97（设置页实测日志
  * webview_version=97.0.4692.98），:has() 从 Chromium 105 才支持，而且选择器列表里
  * 只要有一项不被支持，整条规则（连前面的 > svg 一支）都会被丢弃 —— 图标照样叠在标题上。
  * 因此改由 settings-nav.ts 给图标壳打 data-dsh-settings-nav-icon-cell，样式只认属性，
  * 新旧内核走同一套选择器。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button > svg,
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button > span[data-dsh-settings-nav-icon-cell] {
    grid-area: icon;
    align-self: center;
    /* 图标略小于文字行盒（文字 15/20 → 图标 20） */
    width: 20px;
    height: 20px;
    flex: none;
  }

  /* 自有分区的图标：上游对我方 id 只给通用齿轮，故换成本分区自己的图标（见 settings-nav.ts）。
     每行只留一个可见图标 —— 上游那个被加标记后不占空间，收回时去掉标记即原样复原。 */
  /* 没有灰字说明的行（上游/第三方分区）：图标只占第一行并与标题居中。
     这正是第一版整体上移的效果，但只作用在无说明行上——有说明的行仍跨两行、
     在「标题+说明」整块居中，不会被顶高（用户两轮实报的口径）。
     判据用 settings-nav.ts 打的行标记：own = 我方分区（都带说明），other = 其余。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button[data-dsh-settings-nav='other'] > svg,
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button[data-dsh-settings-nav='other'] > span[data-dsh-settings-nav-icon-cell] {
    grid-row: 1;
  }

  /* 上游把首图标包在 span.navIcon > span > svg 里（0.14.11 真机 CDP 实测）。
     旧的「> svg」直接子节点选择器因此从未命中，上游通用齿轮与我方分区图标叠在同一格。
     这里按后代选择器命中，三种结构（直接子 svg / 包一层 span）都能隐藏。
     不限定标签：标记打在要隐藏的那个节点上（可能是 svg，也可能是包住它的 span），
     与 settings-nav.ts 的 upstream 取值保持同一口径。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button [data-dsh-settings-nav-icon-hidden] {
    display: none;
  }

  /* 不设 color：上游 navIcon 也只给 flex: none，颜色继承行本身——这里跟着继承，
     否则我方三个分类的图标会比上游分类的图标暗一档，同一张列表里两套观感。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button > svg[data-dsh-settings-nav-icon] {
    grid-area: icon;
    align-self: center;
    flex: none;
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button > span {
    grid-area: label;
    min-width: 0;
    font-size: 15px;
    line-height: 20px;
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button > span[data-dsh-settings-nav-desc] {
    display: none;
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > nav button > span[data-dsh-settings-nav-chevron] {
    grid-area: chevron;
    align-self: center;
    display: inline-flex;
    color: var(--dsw-alias-label-tertiary);
  }

  /* 刚打开设置时不要把上游默认选中的第一行画成「已选中」（用户反馈）。
     只压背景，不动 aria-current；用户第一次触碰时由设置导航撤掉这个标记。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-fresh] nav button[aria-current] {
    background: transparent;
  }

  /* ── 二级页：整屏是所选分区的内容 ────────────────────────────────── */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='detail'] > nav {
    display: none;
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='detail'] > div:last-child {
    flex: 1;
    min-height: 0;
  }

  /* 内容列的表头（上游「打开配置文件」+ 关闭）收窄内边距，标题条已承担分区名。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='detail'] > div:last-child > div:first-child {
    height: auto;
    padding: 4px 16px 8px;
  }

  /* 二级页只留返回，不要关闭（0.15.0 用户定例）：我们的标题条已经有「‹ 返回」，
     上游表头那个「×」是第二个退出控件，并排时既挤又容易误触。
     关闭整体设置仍可走：返回上一级后关闭，或系统返回（back-stack 逐级 detail -> home -> 关闭）。

     上游 0.2.2 起表头从内容列搬成了面板的直接子节点（面板子节点为
     标题条 / navTitle / nav / header / options 五个），旧选择器指向「内容列第一行」，
     里面没有 ×，恒不命中 —— 于是二级页一直露着那个 ×，还和标题条抢同一行。
     新选择器按「倒数第二个 div」认表头；旧那条保留作上游把表头挪回内容列时的兜底。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='detail'] > div:nth-last-child(2),
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='detail'] > div:last-child > div:first-child > button:last-of-type {
    display: none;
  }

  /* 二级页内容列：两侧留白与一级行一致（16），底部留 24 作为组间间距。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > div:last-child > div:nth-child(2) {
    padding: 0 16px 24px;
  }

  /* 手机形态下隐藏二级页占宽的经典滚动条轨道，避免折叠块（如文件属主维护）展开跨过一屏高度时
     突发右侧滚动条把整页内容挤窄导致全部段落重新断行。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='detail'] > div:last-child,
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > div:last-child > div:nth-child(2) {
    scrollbar-width: none;
  }
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level='detail'] > div:last-child::-webkit-scrollbar,
  html[data-dsh-mobile-form] [data-dsh-settings-dialog][data-dsh-settings-level] > div:last-child > div:nth-child(2)::-webkit-scrollbar {
    display: none;
  }

  /* ── 无分层模块时的回退：保持旧行为（横向标签行）──────────────────
   * 分层属性由 settings-nav.ts 写；它缺席（模块未装配 / attach 抛错）时退回 0.14.6
   * 的单列加横向标签行，面板仍可用——横向标签会被裁切是这条回退路本身的固有代价，
   * 正常装配下不会走到这里。 */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog]:not([data-dsh-settings-level]) > nav {
    width: 100%;
    height: auto;
    flex: none;
    flex-direction: row;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    overflow-x: auto;
    border-right: none;
    border-bottom: 1px solid var(--dsw-alias-border-l1);
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog]:not([data-dsh-settings-level]) > nav > [data-dsh-settings-nav-title] {
    flex: none;
    padding: 0;
    white-space: nowrap;
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog]:not([data-dsh-settings-level]) > nav > [data-dsh-settings-nav-list] {
    flex-direction: row;
    gap: 4px;
    flex: 1;
    min-width: 0;
    overflow-x: auto;
  }

  html[data-dsh-mobile-form] [data-dsh-settings-dialog]:not([data-dsh-settings-level]) > nav > [data-dsh-settings-nav-list] > button {
    /* Review 2026-08-18: the original rule was an unclosed empty block since #2 and never
       applied. Completed by container semantics: the nav button container is
       flex-direction: row + overflow-x: auto, so buttons need flex: none to avoid being
       compressed and to scroll horizontally with the container. */
    flex: none;
  }

  /* Content column: flex:1 but min-height:auto would hold the options scroll area's
     full content height and overflow the panel; allow it to shrink so the options
     area scrolls inside. */
  html[data-dsh-mobile-form] [data-dsh-settings-dialog] > div:last-child {
    min-height: 0;
  }
`
