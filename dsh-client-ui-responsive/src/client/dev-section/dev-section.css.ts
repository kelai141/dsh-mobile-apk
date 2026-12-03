/**
 * Developer-options settings-page styles: reuse --dsw-* semantic tokens (auto light/dark), buttons in
 * a wrapping row layout; on narrow screens (mobile form) buttons become a two-column grid.
 * Injection matches mobile-settings.css.ts (style tag + data-plugin attribute; this page's root
 * selector uses [data-plugin='dev-section'] against class-hash churn).
 */
export const DEV_SECTION_CSS: string = `
[data-plugin='dev-section'] {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 0 12px;
}

/* 上游行骨架（2026-10-24）：通知 / 手机控制 / 开发者选项三个分区与「通用设置」同规——
   左标题 14/20 + 说明 12/18 + 右侧控件，上下 16px、行间 0.5px 分隔线，控件一律取上游
   ui-primitives（Switch / Button）。此前这三页是自绘的 36px 描边按钮 + 16px 原生勾选框，
   与同页上游行并排就是用户反馈的「有些 UI 很突兀」。 */
[data-plugin='dev-section'],
[data-plugin='dev-notify-settings'],
[data-plugin='dev-phone-control'],
[data-plugin='dev-apk-update'] {
  display: flex;
  flex-direction: column;
}

[data-plugin='dev-section'] .dsh-gs-row,
[data-plugin='dev-notify-settings'] .dsh-gs-row,
[data-plugin='dev-phone-control'] .dsh-gs-row,
[data-plugin='dev-apk-update'] .dsh-gs-row {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  /* 与通用设置同一行规：padding 16 0 / gap 24 / 0.5px 分隔线。
     此前这里是 8px，同一套 .dsh-gs-row 在两处密度不同（通用设置更松、这三页更挤），
     与「对齐上游」的目标相反；tests/row-skeleton-parity.spec.ts 盯着这条不再漂。 */
  padding: 16px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}

/* 动作按钮多的行（运行时 / 配置文件）：文字整行在上、按钮组在下。
   横排时右侧四个按钮会把左侧说明挤成一条窄柱（真机 360dp 实测），
   与上游 AppearanceRow「标题在上、控件在下」同规。 */
.dsh-gs-row.dsh-gs-stacked {
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
}
.dsh-gs-stacked > .dsh-gs-control {
  justify-content: flex-start;
}

/* 行内文字列与控件的样式自带一份，不依赖「通用设置」那张表。
   为什么必须自带：这三页的行用的是通用设置的 .dsh-gs-* 类，而那张表属于
   general-settings.css.ts——在只有本包、没有该表的构建里（例如 0.14.9 基线），
   .dsh-gs-title / .dsh-gs-desc 会完全没有样式，标题与灰色说明会长得一模一样。
   作用域限死在本页三个根下，不会污染其它分区。 */
.dsh-apk-update-details > summary {
  list-style: none;
  font-size: 14px;
  line-height: 20px;
  cursor: pointer;
}

.dsh-apk-update-details > summary::-webkit-details-marker { display: none; }
.dsh-apk-update-details > summary > svg { flex: none; color: var(--dsw-alias-label-secondary); }
.dsh-apk-update-details[open] > summary > svg { transform: rotate(90deg); }
.dsh-apk-update-notes { display: grid; gap: 8px; padding-block: 8px 12px; }
.dsh-apk-update-notes > p { margin: 0; }
.dsh-apk-update-notes > button { justify-self: start; }

@media (max-width: 390px) {
  [data-plugin='dev-apk-update'] .dsh-gs-row[data-apk-state] {
    flex-wrap: wrap;
  }
}

[data-plugin='dev-section'] .dsh-gs-text,
[data-plugin='dev-notify-settings'] .dsh-gs-text,
[data-plugin='dev-phone-control'] .dsh-gs-text,
[data-plugin='dev-apk-update'] .dsh-gs-text {
  min-width: 0;
}

[data-plugin='dev-section'] .dsh-gs-title,
[data-plugin='dev-notify-settings'] .dsh-gs-title,
[data-plugin='dev-phone-control'] .dsh-gs-title,
[data-plugin='dev-apk-update'] .dsh-gs-title {
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 20px;
}

[data-plugin='dev-section'] .dsh-gs-desc,
[data-plugin='dev-notify-settings'] .dsh-gs-desc,
[data-plugin='dev-phone-control'] .dsh-gs-desc,
[data-plugin='dev-apk-update'] .dsh-gs-desc {
  margin-top: 4px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  /* 长路径（Documents/dshdata/...）没有空格，不设断行点会顶穿文字列、压到按钮上。 */
  overflow-wrap: anywhere;
}

[data-plugin='dev-section'] .dsh-gs-control,
[data-plugin='dev-notify-settings'] .dsh-gs-control,
[data-plugin='dev-phone-control'] .dsh-gs-control,
[data-plugin='dev-apk-update'] .dsh-gs-control {
  display: flex;
  flex: none;
  align-items: center;
}

/* 一行放多个动作按钮（通知页的三个按钮）：按内容取宽、禁止换行。
   之前写成三等分 + 允许换行，中文标签被挤成「系统通知设 / 置」两行，
   还会顶到上一行的开关上。 */
.dsh-dev-actions {
  flex-wrap: nowrap;
  gap: 8px;
}
.dsh-dev-actions > button {
  flex: 0 0 auto;
  white-space: nowrap;
}

/* 破坏性动作：沿用上游 Button 的形状，只把文字/描边染成错误语义色。 */
.dsh-gs-control .dsh-danger,
.dsh-dev-modal-actions .dsh-danger {
  color: var(--dsw-alias-state-error-primary);
  border-color: var(--dsw-alias-state-error-primary);
}

/* 行内按钮组：多个动作同排时留 8px 间距，不换行。 */
.dsh-gs-control.dsh-gs-actions {
  gap: 8px;
  flex-wrap: nowrap;
}

.dsh-dev-note {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  /* 设备绝对路径（设置页会显示导出/缓存目录）是不可断的长串：手机宽度下会把内容列撑到横向溢出。
     取 anywhere 而不是 break-word——只有前者会把 min-content 一起算进去，flex 列里才真正收窄。 */
  overflow-wrap: anywhere;
}

.dsh-dev-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}

/* 并列半行宽按钮行（0.14.1 Shizuku 引导：左「下载」右「打开」）。
 * 两侧等宽平分（flex: 1 1 0），窄屏 media query 里的 calc(50% - 5px) 被这条的
 * 更高优先级覆盖——用户定例是「无论宽窄都并列半行」。
 * 高度单列抬高到 44px：这两个按钮是「跳出去办一件事」，比本页其余按钮更需要点得准。 */
.dsh-dev-split > .dsh-dev-btn {
  flex: 1 1 0;
  min-height: 44px;
  text-align: center;
}

/* 文字链（0.14.1：蓝色下划线的「点击查看教程」）。
 * 用 button 而非 a[href]：跳转由壳侧发起（外部浏览器），页面不导航；
 * button 天然可键盘聚焦、可回车触发，且不会出现「点了页面自己跳走」。
 * 颜色写显式品牌蓝，**不取 --dsw-alias-brand-primary**——该 token 深色主题下实测近白
 * （与 reference-menu.ts 同一处理），会变成白底白字。 */
.dsh-dev-link {
  min-height: 40px;
  padding: 8px 2px;
  border: none;
  background: none;
  color: #4d6bfe;
  font-size: 13px;
  line-height: 20px;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

/* 原生按钮对齐上游 Button(.sm/.outline)：28px 高、12/18 字号、0.5px 描边、透明底。
   没有逐个换成 <Button> 的，是手机控制页里带 data-* / 三连点确认的那些按钮——
   行为不变，只把外观拉到与上游同一条线上。 */
.dsh-dev-btn {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}

.dsh-dev-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}

.dsh-dev-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsh-dev-danger {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
}

.dsh-dev-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.45);
  padding: calc(20px + var(--dsh-mobile-top-inset, 0px)) 20px 20px;
}

.dsh-dev-modal {
  width: 100%;
  max-width: 360px;
  padding: 18px 20px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent);
}

.dsh-dev-modal-title {
  margin: 0 0 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsh-dev-modal-desc {
  margin: 0 0 16px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsh-dev-modal-actions {
  display: flex;
  gap: 12px;
  justify-content: flex-end;
}

/* 原生勾选行（标签 + 16px checkbox）。
 * 本包自己的三页已全部换成上游 Switch，但**旧版通用设置**（0.14.9 的 GeneralSettings，
 * 沉浸式状态栏那一行）仍用 dsh-dev-row + dsh-dev-switch 两个类；那条路径的样式就来自本表。
 * 在它被下一个 APK 换代之前，这两条规则不能删——删了那一行的勾选框会失去尺寸与间距。 */
.dsh-dev-switch {
  font-size: 14px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
}

.dsh-dev-switch input {
  width: 16px;
  height: 16px;
  margin: 0;
}

.dsh-screen-scope-row {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 16px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh-screen-scope-row > span {
  display: grid;
  gap: 4px;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 20px;
}
.dsh-screen-scope-row > span strong {
  font-weight: 400;
}
.dsh-screen-scope-row small {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dsh-screen-scope-row select {
  min-height: 32px;
  max-width: min(100%, 190px);
  padding: 0 26px 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
}

.dsh-screen-control-card {
  display: grid;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-screen-control-header {
  display: flex;
  gap: 10px;
  justify-content: space-between;
  align-items: flex-start;
}
.dsh-screen-control-header > span:first-child {
  display: grid;
  gap: 4px;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
}
.dsh-screen-control-header small {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dsh-screen-control-state {
  flex: 0 0 auto;
  padding: 3px 8px;
  border: 1px solid var(--dsw-alias-border-l4);
  border-radius: 999px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dsh-screen-control-state[data-state='ready'],
.dsh-screen-control-state[data-state='active'] {
  border-color: var(--dsw-alias-link);
  color: var(--dsw-alias-link);
}
.dsh-screen-control-detail {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dsh-screen-control-detail strong { color: var(--dsw-alias-label-primary); }

.dsh-root-access-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  min-width: 0;
  padding: 14px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-root-access-card p { margin: 0; overflow-wrap: anywhere; }
.dsh-root-access-card .dsh-screen-control-state { max-width: 45%; text-align: center; }
.dsh-root-step { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; padding: 16px 0; }
.dsh-root-step + .dsh-root-step { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dsh-root-step > .dsh-screen-control-detail { justify-content: space-between; align-items: baseline; gap: 6px 12px; }
.dsh-root-step > .dsh-screen-control-detail strong { font-size: 14px; font-weight: 600; line-height: 20px; }
[data-plugin='dev-phone-control'] .dsh-root-doc-row { border-bottom: 0; padding: 8px 0; }
[data-plugin='dev-phone-control'] .dsh-root-doc-row .dsh-gs-desc { margin-top: 0; }
.dsh-root-consent-foot { display: flex; justify-content: flex-end; margin-top: -2px; }
.dsh-root-access-card .dsh-dev-btn { min-height: 44px; width: 100%; }
.dsh-root-access-card .dsh-dev-link { min-height: 44px; justify-self: start; text-align: left; }
.dsh-root-maintenance { display: block; min-width: 0; padding: 10px 0 4px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dsh-root-maintenance summary { min-height: 40px; display: flex; align-items: center; justify-content: space-between; gap: 8px; cursor: pointer; list-style: none; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-root-maintenance summary::-webkit-details-marker { display: none; }
.dsh-root-maintenance summary::after { content: '›'; color: var(--dsw-alias-label-tertiary); font-size: 18px; font-weight: 400; line-height: 18px; transition: transform 0.15s ease; }
.dsh-root-maintenance[open] summary::after { transform: rotate(90deg); }
.dsh-root-maintenance[open] { padding-bottom: 12px; }
.dsh-root-maintenance > :not(summary) { margin-top: 10px; }
.dsh-root-access-card button:focus-visible,
.dsh-root-access-card input:focus-visible,
.dsh-root-maintenance summary:focus-visible { outline: 2px solid #4d6bfe; outline-offset: 3px; }
@media (min-width: 640px) {
  .dsh-root-access-card .dsh-dev-btn { width: auto; justify-self: start; min-width: 160px; }
}

.dsh-dev-error {
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 18px;
}

.dsh-dev-label {
  font-size: 14px;
  color: var(--dsw-alias-label-primary);
  min-width: 64px;
}

.dsh-dev-value {
  font-size: 13px;
  color: var(--dsw-alias-label-secondary);
  min-width: 44px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.dsh-dev-row input[type='range'] {
  flex: 1;
  min-width: 120px;
}

.dsh-dev-hint {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  /* 同上：导出路径、缓存目录等长串必须能断行（设备实测 412px 下无此规则会横向溢出）。 */
  overflow-wrap: anywhere;
}

/* issue #471：启动失败诊断（可展开的子进程堆栈）。 */
.dsh-dev-diag {
  margin: 2px 0 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-dev-diag summary {
  min-height: 32px;
  display: flex;
  align-items: center;
  cursor: pointer;
}
.dsh-dev-diag pre {
  margin: 6px 0 0;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
  max-height: 220px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 11px;
  line-height: 1.45;
}

.dsh-dev-warn {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
  /* 错误文案会带回壳侧原文（可能含路径），同样需要断行。 */
  overflow-wrap: anywhere;
}

/* 0.14.1 块 E：运行时缓存清理块（清单行 + 跳过明细折叠）。标签一律为
 * $DSH_HOME/$DSH_FILES_DIR 形态，绝不出现应用私有目录的绝对路径。 */
.dsh-dev-cache {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2);
}

.dsh-dev-cache-list {
  margin: 0;
  padding-left: 18px;
  max-height: 180px;
  overflow: auto;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  word-break: break-all;
}

/* 0.14.1 块J FIX-4：通知设置块（前台抑制 + 五类分类开关）。 */
.dsh-notify-group > h3 {
  margin: 18px 0 0;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-weight: 600;
  line-height: 18px;
}

.dsh-notify-diagnostics > summary {
  cursor: pointer;
  list-style: none;
}

.dsh-notify-diagnostics > summary::-webkit-details-marker {
  display: none;
}

.dsh-notify-diagnostics[open] > summary > svg {
  transform: rotate(90deg);
}

/* #43 深色兜底（2026-08-18 首修 / 2026-09-25 二次修）。
 *
 * 首修把这一块挂在 @media (prefers-color-scheme: dark)：本机实测三个 prefers-color-scheme
 * 查询（dark/light/no-preference）全为 false，所以那块兜底从未生效。主题真源是
 * body[data-ds-dark-theme]（壳侧另写 html[data-ds-theme-source]='dark'），上游
 * design-platform.css 自己的深色令牌表也挂这个选择器 —— 故本节改挂同一选择器。
 *
 * 上方基础规则已全部改用本代存在的自适应令牌（label-primary / label-secondary /
 * bg-layer-2 / border-l3 / button-elevated-fill / state-error-primary），亮暗两套取值由上游
 * 按主题各自定义。因此本节在正常宿主下不改变任何取值，只在整张令牌表缺席的宿主
 * （非 Android WebView、无 dsh 主题表）里兜住深色：回退值一律取深色，绝不再退回
 * #fff/#ccc 这类亮色硬编码，否则就是 #43 的白底白字复发。 */
body[data-ds-dark-theme] .dsh-dev-btn,
body[data-ds-dark-theme] .dsh-dev-modal {
  background: var(--dsw-alias-bg-layer-2, #26262b);
  border-color: var(--dsw-alias-border-l3, #3a3a42);
}
body[data-ds-dark-theme] .dsh-dev-warn,
body[data-ds-dark-theme] .dsh-dev-danger,
body[data-ds-dark-theme] .dsh-dev-error {
  border-color: var(--dsw-alias-state-error-primary, #f25a5a);
  color: var(--dsw-alias-state-error-primary, #f25a5a);
}

@media (max-width: 639px) {
  .dsh-dev-btn {
    flex: 1 1 calc(50% - 5px);
    text-align: center;
  }
}

/* Keep the result heading and its controls together as the column narrows. */
.dsh-dev-notify-check {
  display: grid;
  gap: 12px;
  padding-block: 12px 4px;
}

.dsh-notify-check-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}

.dsh-notify-check-copy {
  flex: 1 1 112px;
}

.dsh-notify-check-copy h4 {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
}

.dsh-notify-check-copy > p {
  margin-block-start: 2px;
}

.dsh-notify-check-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  max-width: 100%;
}

.dsh-notify-check-actions > button {
  min-height: 40px;
}

.dsh-notify-channels {
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsh-notify-channels li + li {
  border-block-start: 0.5px solid var(--dsw-alias-border-l2);
}

.dsh-dev-check-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto 14px;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 40px;
  padding: 8px 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  text-align: start;
}

button.dsh-dev-check-row {
  cursor: pointer;
}

button.dsh-dev-check-row:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, currentColor);
  outline-offset: -2px;
}

.dsh-dev-check-row > svg,
.dsh-notify-channel-status {
  color: var(--dsw-alias-label-secondary);
}

.dsh-notify-channel-status {
  font-size: 12px;
  text-align: end;
}
`
