/**
 * Chromium geometry check. Uses the actual RC stylesheet modules and control-row
 * observer on a small DOM fixture, without a running engine or an Android device.
 * See docs/adapt/mobile-chat-040.md for the isolated dependency list.
 */
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const [fixtureRoot, evidence, executablePath] = process.argv.slice(2)
if (!fixtureRoot || !evidence)
  throw new Error('Usage: node mobile-chat-040.browser.mjs <fixture-root> <evidence> [chromium]')
const output = path.resolve(evidence)
fs.mkdirSync(output, { recursive: true })
const requirePkg = createRequire(path.resolve(fixtureRoot, 'package.json'))
const { chromium } = requirePkg('playwright-core')
const { buildSync, transformSync } = requirePkg('esbuild')
const sources = fileURLToPath(new URL('../src/client/', import.meta.url))
function rcPackage(name) {
  const pkg = path.resolve(fixtureRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-' + name)
  assert.equal(requirePkg(path.join(pkg, 'package.json')).version, '0.4.0-rc.1', name)
  return pkg
}
// Read only the generated CSS literals. Asset URLs are immaterial to layout.
const css = {}
for (const name of [
  'theme',
  'conversation',
  'chat',
  'model-selection',
  'trajectory',
  'attachment',
  'permission-presets',
  'plan',
  'input-trigger',
  'primitives',
]) {
  const pkg = rcPackage(name)
  const js = fs.readFileSync(pkg + '/lib/client.js', 'utf8')
  for (const [, file, text] of js
    .replace(/\x60\+context\.asset\(\x60[^\x60]*\x60\)\+\x60/g, 'data:,')
    .matchAll(/"src\/(?:[^"]*\/)?([^"\/]+\.css)":\{text:context=>\x60([^\x60]*)\x60/g)) {
    if (name === 'primitives' && file !== 'MenuSurface.module.css') continue
    css[file] = text.replace(/\$\{context[^}]*\}/g, '')
  }
}
const cn = (file, local) => {
  const match = css[file + '.module.css'].match(new RegExp('\\.([\\w-]+_' + local + ')(?![\\w-])'))
  assert.ok(match, 'missing ' + file + '.' + local)
  return match[1]
}
const classes = {
  c: 'ConversationRoot',
  v: 'ChatView',
  i: 'InputBar',
  m: 'ModelSelect',
  a: 'MessageItem',
  p: 'PermissionSelect',
  h: 'AttachmentRail',
  r: 'ComposerAttachments',
  t: 'TrajectoryTable',
  z: 'views',
  b: 'MenuView',
  s: 'MenuSurface',
}
const applyClasses = (s) =>
  s.replace(/#([cvimatzphrbs])\.(\w+)/g, (_, prefix, local) => cn(classes[prefix], local))
const createRow = (n) =>
  applyClasses(`
<div class="#v.flowItem" data-chat-flow-kind="user" data-chat-flow-key="u${n}"><div data-slot="conversation.chat.node">
<div class="#a.userRow"><div class="#a.userStack" style="background:var(--dsw-alias-bg-layer-1,#eee);padding:8px 14px;border-radius:12px">第 ${n} 轮，继续阅读</div>
<div class="${cn('MessageIconActions', 'actions')}">12:30　复制</div></div>
</div></div>
<div class="#v.flowItem" data-chat-flow-kind="turn-process" data-chat-flow-key="p${n}">已完成思考</div>
<div class="#v.flowItem" data-chat-group-part="response" data-chat-flow-kind="assistant" data-chat-flow-key="a${n}">消息内容采用系统字号，保留段落、代码和表格的阅读空间。<br>历史加载时保持阅读位置。</div>`)
const html =
  applyClasses(`<!doctype html><html lang="zh"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
${Object.values(css).join('\n')}
html,body,[data-dsh-frame]{height:100%;margin:0;width:100%}
[data-dsh-frame]{display:grid;grid-template-rows:minmax(0,1fr);color:var(--dsw-alias-label-primary)}
[data-dsh-frame]>.centerCol{min-height:0;min-width:0}
[data-slot],[data-slot-factory]{display:contents}
[data-chat-flow] {font-size: var(--dsh-content-font-size,15px);line-height:24px}

</style></head><body>
<div id="frame" data-dsh-frame data-sidebar-collapsed><div class="centerCol">
<div class="#c.root" data-phase="active"><div data-slot="conversation.header">
<header class="#c.header" data-window-drag><div data-conversation-header-leading></div>
<div data-slot="conversation.session.header"><div class="#c.titleRow">长会话阅读</div><div class="#c.tabs"><div class="#c.viewTabs" data-conversation-tabs><div class="#c.tab">对话</div><div class="#c.tab">轨迹</div></div></div></div></header></div>
<div data-slot-factory="conversation.content"><div class="#c.body" data-conversation-content data-content-phase="active" data-conversation-session="test" data-conversation-variant="main" style="--dsh-conversation-column-width:360px">
<div data-slot="conversation.hero.frame"><div class="#c.scrollBody" data-conversation-scroll data-conversation-overscroll="none">
<div data-slot="conversation.session"><div class="#c.viewArea"><div data-slot="conversation.view">
<div class="#v.frame"><div class="#v.asideSlot" data-chat-aside></div><div class="#v.root">
<div tabindex="-1" class="#v.scroll"><div class="#v.column" data-chat-flow>
<div data-chat-history="idle" class="#v.older"><button>加载更早的消息</button></div>
<div data-slot="conversation.chat.flow">${Array.from({ length: 48 }, (_, idx) => createRow(idx + 1)).join('')}</div></div><div data-chat-turn-spacer class="#v.turnSpacer"></div></div></div>
<div class="#v.toBottomSlot" id="jump"><button class="#v.toBottom" aria-label="回到底部">↓</button></div></div></div></div></div>
<div data-composer-seat class="#c.composerSeat"><div data-slot="conversation.composer">
<div class="#c.composerStack"><div data-slot="conversation.composer.bar"><div class="#i.root">
<div data-composer-card class="#i.card">
<div class="#i.overlayAnchor" data-composer-overlay></div>
<div class="#i.attachments"><div data-slot="conversation.input.attachments"></div></div>
<div class="#i.scroll" data-input-scroll><div class="#i.grow"><div class="#i.input" data-composer-input contenteditable="true"><p>下一步</p></div></div></div>
<div class="#i.row" id="toolbar">
<div class="#i.tools"><button aria-haspopup="listbox" class="#i.add">+</button>
<div class="#i.modes"><div data-slot="conversation.input.permission"><button class="#p.trigger" aria-label="权限"><span class="#p.triggerIcon">◈</span><span class="#p.triggerLabel">只读模式</span><span>⌄</span></button></div></div></div>
<div class="#i.trailing"><div class="#i.standardControls"><div class="#i.model"><div data-slot="conversation.input.model">
<div class="#m.root"><button class="#m.trigger" aria-haspopup="menu" aria-label="选择模型"><span class="#m.triggerIcon">M</span><span class="#m.triggerLabel">DeepSeek 超长模型名称示例 V4</span><span>⌄</span></button></div></div></div></div>
<button class="#i.primary" aria-label="发送">↑</button></div></div></div>
<div class="#i.dock" data-composer-dock>32% · 8,020 tokens</div>
</div></div></div></div></div>
</div></div></div></div></div></div></div></body></html>`)
const pluginCode = buildSync({
  stdin: {
    contents: `
import {ReferenceMenuEnhancer, REFERENCE_BAR_CSS} from './mobile/reference-menu.ts'
import {installChatScrollbar} from './mobile/chat-scrollbar.ts'
import {CHAT_SCROLLBAR_CSS} from './mobile/chat-scrollbar.css.ts'
import {MOBILE_CHAT_CSS} from './mobile/mobile-chat.css.ts'
import {MOBILE_FORM_CSS} from './mobile/mobile-form.css.ts'
import {COMPOSER_INSETS_CSS} from './composer-insets.css.ts'
import {COMPOSER_ROW_CSS} from './composer-row.css.ts'
import {COMPOSER_MENU_CSS} from './composer-menu.css.ts'
import {ComposerPopupGuard} from './composer-popup-guard.ts'
import {TO_BOTTOM_GUTTER_CSS} from './to-bottom-gutter.css.ts'
import {TrajectoryPanelsObserver} from './trajectory-panels-observer.ts'
import {TRAJECTORY_DETAILS_CSS} from './trajectory-details.css.ts'
import {classifyDeviceForm} from './mobile/form-marker.ts'
window.mountPlugin=()=>{
 const style=document.createElement('style')
 style.id='plugin-css'
 style.textContent=[MOBILE_FORM_CSS,COMPOSER_INSETS_CSS,COMPOSER_ROW_CSS,COMPOSER_MENU_CSS,TO_BOTTOM_GUTTER_CSS,TRAJECTORY_DETAILS_CSS,MOBILE_CHAT_CSS,CHAT_SCROLLBAR_CSS,REFERENCE_BAR_CSS].join(' ')
 document.head.append(style)
 const sync=()=>{
 const form=classifyDeviceForm(innerWidth,innerHeight)
 document.documentElement.setAttribute('data-dsh-device-form',form)
 document.documentElement.toggleAttribute('data-dsh-mobile-form',innerWidth<=767)
 }
 window.addEventListener('resize',sync)
 sync()
 installChatScrollbar()
 new ComposerPopupGuard().attach()
 new ReferenceMenuEnhancer().attach()
 new TrajectoryPanelsObserver().attach()
}
`,
    resolveDir: sources,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  target: 'chrome83',
}).outputFiles[0].text
const rowJs = transformSync(
  fs.readFileSync(rcPackage('conversation') + '/src/client/skeleton/control-row-layout.ts', 'utf8'),
  { loader: 'ts', format: 'iife', globalName: 'control', target: 'chrome83' },
).code

async function run() {
  const browser = await chromium.launch({ executablePath, headless: true })
  const errors = [],
    measures = []
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })
    page.on('pageerror', (e) => errors.push(e.message))
    await page.setContent(html)
    await page.addScriptTag({ content: rowJs })
    await page.addScriptTag({ content: pluginCode })
    await page.evaluate(() => {
      window.q = (s) => document.querySelector(s)
      const sc = q('[data-conversation-scroll]'),
        seat = q('[data-composer-seat]')
      window.sc = sc
      const sizes = new ResizeObserver(() => {
        sc.style.setProperty('--dsh-composer-height', seat.offsetHeight + 'px')
        sc.style.setProperty('--dsh-conversation-viewport-height', sc.clientHeight + 'px')
      })
      sizes.observe(sc)
      sizes.observe(seat)
      control.observeControlRow(q('#toolbar'))
      window.framesDone = (n = 4) =>
        new Promise((resolve) => {
          const tick = () => (--n === 0 ? resolve() : requestAnimationFrame(tick))
          requestAnimationFrame(tick)
        })
      window.snap = () => {
        const r = (s) => q(s).getBoundingClientRect(),
          read = r('[data-chat-flow]'),
          card = r('[data-composer-card]'),
          box = sc.getBoundingClientRect()
        const buttons = Array.from(document.querySelectorAll('#toolbar button'), (n) => {
          const b = n.getBoundingClientRect()
          return [b.x, b.y, b.width, b.height].map(Math.round)
        })
        const bar = q('[data-dsh-chat-track] > div')?.getBoundingClientRect()
        const btn = r('#jump button')
        const hit = (button) => {
          const b = button.getBoundingClientRect()
          return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest('button') === button
        }
        const rail = q('[data-slot="conversation.input.attachments"] > [class$="_rail"]')
        return {
          width: innerWidth,
          height: innerHeight,
          top: box.top,
          pageBottom: box.bottom,
          visible: seat.getBoundingClientRect().top - box.top,
          textWidth: read.width,
          textLeft: read.left,
          cardWidth: card.width,
          cardLeft: card.x,
          seat: seat.offsetHeight,
          seatBackground: getComputedStyle(seat).backgroundColor,
          footer: seat.getBoundingClientRect().bottom,
          rowHeight: r('#toolbar').height,
          buttons,
          clearance: seat.getBoundingClientRect().top - btn.bottom,
          returnHeight: btn.height,
          returnTop: btn.top,
          returnBottom: btn.bottom,
          returnHit: hit(q('#jump button')),
          railWidth: rail?.getBoundingClientRect().width ?? 0,
          attachmentHit: rail ? hit(rail.querySelector('button')) : false,
          controlsHit: Array.from(document.querySelectorAll('#toolbar button')).every(hit),
          controlRowFits: q('#toolbar').clientWidth >= q('#toolbar').scrollWidth,
          scrollHeight: sc.scrollHeight,
          gap: getComputedStyle(q('[data-chat-flow-kind="turn-process"]')).marginTop,
          thumb: bar ? [bar.x, bar.y, bar.width, bar.height] : null,
          overflow: sc.scrollWidth - sc.clientWidth,
          opacity: q('[data-dsh-chat-track]') ? getComputedStyle(q('[data-dsh-chat-track]')).opacity : null,
          active: document.activeElement === q('[data-composer-input]'),
        }
      }
      return framesDone()
    })
    const snapshot = async (name) => {
      const s = await page.evaluate(async () => {
        await framesDone()
        return snap()
      })
      measures.push({ name, ...s })
      console.log(name, JSON.stringify(s))
      await page.screenshot({ path: path.join(output, name + '.png') })
      return s
    }
    const base = await snapshot('base')
    await page.evaluate(() => {
      mountPlugin()
      sc.scrollTop = 600
    })
    const portrait = await snapshot('portrait')
    await page.evaluate(async () => {
      sc.scrollTop = 850
      await framesDone()
    })
    const before = await page.evaluate(() => snap())
    await page.evaluate(
      (rows) => {
        sc.style.overflowAnchor = 'none'
        const prev = sc.scrollHeight
        q('[data-slot="conversation.chat.flow"]').insertAdjacentHTML('afterbegin', rows)
        sc.scrollTop += sc.scrollHeight - prev
      },
      Array.from({ length: 120 }, (_, i) => createRow(-i)).join(''),
    )
    await page.evaluate(() => framesDone(2))
    const animated = await page.evaluate(() =>
      q('[data-dsh-chat-track] > div')
        .getAnimations()
        .map((a) => a.transitionProperty),
    )
    console.log('preload-animations', animated)
    await page.evaluate(async () => {
      await Promise.all(
        q('[data-dsh-chat-track] > div')
          .getAnimations()
          .map((a) => a.finished),
      )
    })
    const preloaded = await snapshot('preloaded')
    await page.waitForFunction(
      () =>
        getComputedStyle(q('[data-dsh-chat-track]')).opacity === '0' &&
        !q('[data-dsh-chat-track]').hasAttribute('data-visible'),
    )
    const idle = await snapshot('idle')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.evaluate(() => {
      sc.scrollTop = 0
    })
    const top = await snapshot('top')
    assert.equal(await page.evaluate(() => q('[data-dsh-chat-track]').getAnimations({ subtree: true }).length), 0)
    await page.evaluate(() => {
      sc.scrollTop = sc.scrollHeight
    })
    const bottom = await snapshot('bottom')
    await page.evaluate(() => {
      sc.scrollTop = 600
      q('[data-composer-input]').focus({ preventScroll: true })
      document.documentElement.style.setProperty('--dsh-android-page-ime-overlap', '300px')
      document.documentElement.style.setProperty('--dsh-android-ime-bottom', '300px')
      document.documentElement.setAttribute('data-dsh-ime', '')
    })
    const ime = await snapshot('ime')
    await page.evaluate(
      (markup) => {
        q('[data-composer-overlay]').innerHTML = markup
      },
      applyClasses(
        '<div class="#s.surface #b.menu" data-trigger-menu data-menu-material="translucent" style="max-height:198px">' +
          '<div class="#s.material" aria-hidden="true"></div><div role="listbox" class="#b.viewport">' +
          Array.from(
            { length: 12 },
            (_, i) =>
              '<button class="#b.item" type="button" role="option" id="dsh-slash-option-reference-' +
              i +
              '">' +
              '<span class="#b.itemName">index.ts</span><span class="#b.itemDescription">folder-' +
              i +
              '</span></button>',
          ).join('') +
          '</div></div>',
      ),
    )
    await page.waitForSelector('[data-dsh-ref-check]', { state: 'visible' })
    const box = page.locator('[data-dsh-ref-check]').first()
    // Touch just outside the drawn 18px square, still inside the 44px target.
    const square = await box.boundingBox()
    await page.touchscreen.tap(square.x - 8, square.y + 9)
    await page.waitForSelector('[data-dsh-ref-add]', { state: 'visible', timeout: 3000 })
    const reference = await page.evaluate(async () => {
      await framesDone()
      const add = q('[data-dsh-ref-add]'),
        rect = add.getBoundingClientRect()
      const viewport = q('[data-trigger-menu] [role="listbox"]')
      return {
        checked: q('[data-dsh-ref-check]').getAttribute('aria-checked'),
        material: getComputedStyle(q('[data-trigger-menu] > [aria-hidden="true"]')).backgroundColor,
        overscroll: getComputedStyle(viewport).overscrollBehaviorY,
        buttonHeight: rect.height,
        buttonHit: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === add,
        rowHeight: q('[data-dsh-ref-key]').getBoundingClientRect().height,
        canScroll: viewport.scrollHeight > viewport.clientHeight && viewport.clientHeight >= 44,
        noOverlap: rect.bottom <= q('[data-composer-card]').getBoundingClientRect().top,
      }
    })
    await page.screenshot({ path: path.join(output, 'reference.png') })
    reference.darkMaterial = await page.evaluate(async () => {
      document.body.setAttribute('data-ds-dark-theme', '')
      await framesDone()
      return getComputedStyle(q('[data-trigger-menu] > [aria-hidden="true"]')).backgroundColor
    })
    await page.screenshot({ path: path.join(output, 'reference-dark.png') })
    // Drop the plugin's size-query path. Geometry alone still describes an
    // invisible menu when overflow clips it, so use a real hit test.
    reference.withoutContainerQueries = await page.evaluate(async () => {
      const style = q('#plugin-css')
      const sheet = style.sheet
      const original = style.textContent
      let removed = 0
      for (let i = sheet.cssRules.length - 1; i >= 0; --i) {
        const rule = sheet.cssRules[i]
        if (
          rule instanceof CSSContainerRule ||
          (rule instanceof CSSSupportsRule && rule.conditionText.includes('1cqh'))
        ) {
          sheet.deleteRule(i)
          removed++
        }
      }
      await framesDone()
      const add = q('[data-dsh-ref-add]')
      const r = add.getBoundingClientRect()
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === add
      q('[data-composer-overlay]').replaceChildren()
      await framesDone()
      const restored = getComputedStyle(q('[data-composer-seat]')).overflowY === 'auto'
      style.textContent = original
      return { removed, hit, restored }
    })
    await page.evaluate(() => {
      document.body.removeAttribute('data-ds-dark-theme')
      q('[data-composer-overlay]').replaceChildren()
    })
    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-dsh-ime')
      document.documentElement.style.setProperty('--dsh-android-navbar-bottom', '26px')
    })
    const navbar = await snapshot('navbar')
    await page.setViewportSize({ width: 812, height: 375 })
    const landscape = await snapshot('landscape')
    await page.evaluate(
      (content) => {
        q('[data-slot="conversation.input.attachments"]').innerHTML = content
        document.documentElement.style.setProperty('--dsh-android-page-ime-overlap', '143px')
        document.documentElement.style.setProperty('--dsh-android-ime-bottom', '143px')
        document.documentElement.setAttribute('data-dsh-ime', '')
      },
      applyClasses(
        '<div class="#r.rail"><div class="#h.root"><div class="#h.rail">' +
          '<div class="#h.item"><div class="#r.imageItem"><button class="#r.thumbnail">附件</button><button class="#r.remove">×</button></div></div>'.repeat(
            8,
          ) +
          '</div></div></div>',
      ),
    )
    const landscapeIme = await snapshot('landscape-ime')
    // Simulate missing CSS features on a current Chromium. Change the sheets
    // themselves so negative @supports branches run and hit tests see clipping.
    await page.evaluate(() => {
      const originals = new Map()
      for (const style of document.querySelectorAll('style')) {
        originals.set(style, style.textContent)
        style.textContent = style.textContent
          .replace(/@container /g, '@unsupported-container ')
          .replace(/1cqh/g, '1unsupported')
          .replace(/:(has|where|is)\(/g, ':unsupported(')
      }
      window.restoreSheets = () => {
        for (const [style, text] of originals) style.textContent = text
      }
    })
    const legacyIme = await snapshot('landscape-ime-no-container')
    await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
    const legacyDark = await snapshot('dark-ime-no-container')
    await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))
    await page.setViewportSize({ width: 480, height: 375 })
    const legacyNarrow = await snapshot('narrow-ime-no-container')
    await page.evaluate(() => q('[data-slot="conversation.input.attachments"]').replaceChildren())
    const legacyEmpty = await snapshot('empty-ime-no-container')
    await page.setViewportSize({ width: 812, height: 375 })
    await page.evaluate(() => document.documentElement.removeAttribute('data-dsh-ime'))
    const legacyClosed = await snapshot('closed-ime-no-container')
    await page.evaluate(() => {
      restoreSheets()
      document.documentElement.style.setProperty('--dsh-android-navbar-bottom', '0px')
      document.body.style.setProperty('--dsh-content-font-size', '20px')
      document.body.style.setProperty('--dsh-content-font-delta', '6px')
    })
    await page.setViewportSize({ width: 320, height: 640 })
    const narrow = await snapshot('large-text')
    await page.setViewportSize({ width: 1366, height: 768 })
    const desktop = await snapshot('desktop')
    await page.setViewportSize({ width: 360, height: 800 })
    await page.evaluate(
      (markup) => {
        sc.removeAttribute('data-conversation-overscroll')
        q('[data-slot="conversation.view"]').innerHTML = markup
      },
      applyClasses(`<div class="#z.root"><div class="#z.ledger"><div class="#t.split"><div data-trajectory-scroll class="#t.tablePane"></div>
  <aside class="#t.details" aria-label="事件详情"><div class="#t.detailsResizeHandle" role="separator" aria-controls="trajectory-detail-panel"></div>
  <div class="#t.detailsHeader">事件详情<button class="#t.close">×</button></div><div role="tablist" aria-label="事件详情">概览</div></aside></div></div></div>`),
    )
    const detail = await page.evaluate(async () => {
      await framesDone()
      const pane = q('aside').getBoundingClientRect()
      return {
        top: pane.top,
        bottom: pane.bottom,
        width: pane.width,
        height: pane.height,
        atFooter: !!document.elementFromPoint(100, 740).closest('aside'),
        track: !!q('[data-dsh-chat-track]'),
      }
    })
    console.log('detail', detail, 'errors', errors)
    await page.screenshot({ path: path.join(output, 'trajectory.png') })
    fs.writeFileSync(
      path.join(output, 'browser.json'),
      JSON.stringify({ version: browser.version(), measures, animated, reference, detail, errors }, null, 2),
    )
    assert.deepEqual(errors, [])
    assert.equal(portrait.gap, '10px')
    assert.equal(desktop.gap, base.gap)
    assert.equal(reference.checked, 'true')
    assert.equal(reference.overscroll, 'contain')
    assert.ok(reference.withoutContainerQueries.removed > 0)
    assert.ok(reference.withoutContainerQueries.hit, 'trigger clipped without container queries')
    assert.ok(reference.withoutContainerQueries.restored, 'seat still unclipped after closing menu')
    assert.match(reference.material, /^rgb\(/)
    assert.match(reference.darkMaterial, /^rgb\(/)
    assert.notEqual(reference.material, reference.darkMaterial)
    assert.ok(
      reference.buttonHeight >= 44 &&
        reference.rowHeight >= 44 &&
        reference.buttonHit &&
        reference.canScroll &&
        reference.noOverlap,
      JSON.stringify(reference),
    )
    assert.ok(portrait.textWidth > base.textWidth && portrait.seat < base.seat && portrait.visible > base.visible)
    for (const s of [portrait, landscape, ime, narrow]) {
      assert.ok(
        s.buttons.every(
          ([x, y, w, h]) => w >= 44 && h >= 44 && x >= s.cardLeft - 1 && x + w <= s.cardWidth + s.cardLeft + 1,
        ),
      )
      assert.ok(s.buttons.every(([x, y, w, h], i) => !i || x >= s.buttons[i - 1][0] + s.buttons[i - 1][2] - 1))
      assert.ok(s.controlRowFits && s.returnHeight >= 44 && s.clearance >= 8 && s.overflow <= 1)
    }
    assert.ok(
      preloaded.thumb[3] < before.thumb[3] && animated.includes('height') && animated.includes('transform'),
    )
    assert.equal(idle.opacity, '0')
    assert.ok(Math.abs(top.thumb[1] - top.top - 4) < 0.5)
    assert.ok(Math.abs(bottom.thumb[1] + bottom.thumb[3] - bottom.top - bottom.visible + 4) < 0.5)
    assert.ok(ime.active && ime.footer <= 500 && ime.footer > 490)
    assert.equal(navbar.seat - portrait.seat, 26)
    assert.match(legacyIme.seatBackground, /^rgb\(/)
    assert.match(legacyDark.seatBackground, /^rgb\(/)
    assert.notEqual(legacyIme.seatBackground, legacyDark.seatBackground)
    for (const s of [landscapeIme, legacyIme, legacyDark, legacyNarrow, legacyEmpty]) {
      assert.ok(s.active && s.footer <= 232 && s.visible >= 28)
      assert.ok(s.returnTop >= s.top && s.returnBottom <= s.footer && s.returnHit)
      assert.ok(s.controlsHit && s.controlRowFits && s.overflow <= 1)
      if (s !== legacyEmpty) assert.ok(s.attachmentHit && s.railWidth <= s.cardWidth * 0.32 + 1)
      assert.ok(s.buttons.every(([x, y, w, h]) => y + h <= s.footer && y >= s.top && h >= 44))
    }
    assert.ok(legacyEmpty.buttons[0][0] - legacyEmpty.cardLeft <= 10, 'empty rail reserved a column')
    assert.equal(legacyClosed.cardLeft, landscape.cardLeft, 'return lane remained after keyboard closed')
    assert.equal(desktop.thumb, null)
    assert.deepEqual(detail, { top: 0, bottom: 800, width: 360, height: 800, atFooter: true, track: false })
    console.log('BROWSER PASS')
  } finally {
    await browser.close()
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
