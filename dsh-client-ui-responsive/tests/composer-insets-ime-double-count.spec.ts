// issue #783：输入框下方「大面积无意义留白」。
//
// 真因不是 padding 缺失，而是**同一个键盘高度被算了两次**：
//   ① 页面外框已经按剩余 IME 遮挡缩短；
//   ② 这里又用 `--dsh-android-ime-bottom` 给 composer seat 加了一份等高 padding。
// 于是键盘弹起时输入卡下方多出一条与键盘等高的纯色空带，且 seat 被撑高后
// `--dsh-composer-height` 跟着变大，把「回到底部」浮层又往上顶。
//
// 判据打在**实际生成的 CSS 文本**上（不是源码切片）：从模块导出取真值，断言表达式组成。
//
// 注意：这只覆盖「键盘弹起时两侧各算一次」这一半。默认（无键盘）状态下输入卡下方仍有
// 空带与「回到底部」按钮压正文，真因分别是手势热区被当成遮挡高度、以及底部预留落在
// ResizeObserver 观察的 seat 自身上——行为判据见 composer-insets-seat-height.spec.ts 与
// mobile-drawer-bottom-inset.spec.ts（issue #783 复查）。
import { expect, it } from 'vitest'
import { COMPOSER_INSETS_CSS } from '../src/client/composer-insets.css'

it('composer 底部 padding 不叠加键盘高度', () => {
  expect(COMPOSER_INSETS_CSS).not.toMatch(/padding-bottom:[^;]*--dsh-android-ime-bottom/)
  expect(COMPOSER_INSETS_CSS).toMatch(/padding-bottom:\s*max\(0px,[^;]*- var\(--dsh-composer-ime-overlap, 0px\)/)
  expect(COMPOSER_INSETS_CSS).toMatch(/html\[data-dsh-ime\][^{]+\{\s*--dsh-composer-ime-overlap: var\(--dsh-android-ime-bottom, 0px\)/)
})

it('只按剩余 IME 遮挡缩短页面外框，旧壳没有遮挡变量时保持原高', () => {
  expect(COMPOSER_INSETS_CSS).toContain('--dsh-visible-ime-overlap: var(--dsh-android-page-ime-overlap, 0px)')
  expect(COMPOSER_INSETS_CSS).toMatch(/\[data-dsh-frame\]\s*\{\s*height: max\(0px, calc\(100% - var\(--dsh-visible-ime-overlap, 0px\)\)\)/)
})

it('页面直接采用目标遮挡，缺失时回退到实际遮挡，不平移和裁剪历史', () => {
  expect(COMPOSER_INSETS_CSS).toContain('--dsh-visible-ime-overlap: var(--dsh-android-page-ime-target, var(--dsh-android-page-ime-overlap, 0px))')
  expect(COMPOSER_INSETS_CSS).not.toContain('data-dsh-ime-motion')
  expect(COMPOSER_INSETS_CSS).not.toContain('--dsh-page-ime-layout')
})

it('WebView 83 能解析键盘开合两态的外框与设置页规则，并固定焦点输入区', () => {
  for (const target of ['[data-dsh-frame]', '[data-dsh-settings-dialog]']) {
    expect(COMPOSER_INSETS_CSS).toContain(`html[data-dsh-ime] ${target},\nhtml[data-dsh-ime-transition] ${target} {`)
  }
  expect(COMPOSER_INSETS_CSS).toMatch(/@supports not selector\(:where\(\*\)\)\s*\{[\s\S]*?html\[data-dsh-ime\] \[data-conversation-scroll\] > \[data-composer-seat\]:focus-within\s*\{\s*position: sticky;\s*top: 0;\s*bottom: 0;/)
})

it('欢迎区的上下留白按同一比例随可视区收放', () => {
  const scrollport = "html [data-conversation-content][data-content-phase='hero'] > [data-conversation-scroll]"
  expect(COMPOSER_INSETS_CSS).toContain(`${scrollport}::before,\n${scrollport}::after {`)
  expect(COMPOSER_INSETS_CSS).toMatch(/::after\s*\{[^}]*flex: 1 0 0px;/)
  expect(COMPOSER_INSETS_CSS).not.toMatch(/flex:[^;]*--dsh-android-ime-bottom/)
})

it('系统手势条 / 安全区仍然保留（防过度修正）', () => {
  expect(COMPOSER_INSETS_CSS).toContain('env(safe-area-inset-bottom')
  expect(COMPOSER_INSETS_CSS).toContain('--dsh-android-system-bottom')
})

it('表达式仍是一条可解析的 max(...)，无空参数', () => {
  const m = /padding-bottom:\s*max\(([\s\S]*?)\);/.exec(COMPOSER_INSETS_CSS)
  expect(m, '必须仍是一条 max(...) 表达式').not.toBeNull()
  expect(m[1]).not.toMatch(/,\s*,/)
})

it('旧内核在键盘关闭时仍为长会话正文分配实际高度，并将确认框保留在视口内', () => {
  expect(COMPOSER_INSETS_CSS).toContain("[data-slot='conversation.session'] > [class$='_viewArea'] {\n    flex: 1 0 auto;")
  expect(COMPOSER_INSETS_CSS).toContain("[data-content-phase='active'] [data-conversation-scroll] > [data-composer-seat],")
  expect(COMPOSER_INSETS_CSS).toContain("body > div[role='presentation'][class$='_root'],")
  expect(COMPOSER_INSETS_CSS).toMatch(/\[class\$='_mask'\]\s*\{\s*top: 0;\s*right: 0;\s*bottom: 0;\s*left: 0;/)
})
