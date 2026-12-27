// 手动浏览器回归，依赖从独立测试目录解析。运行方法见 docs/adapt/model-list-040.md。
// 使用 npm 发布包的 ModelSelect、MenuSurface、目录 store 和渲染器的 DocumentPortal。
// 只替换宿主、会话及槽注入，不读取用户数据，不发起网络请求。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [dependencies, executable, legacy] = process.argv.slice(2)
const require = createRequire(resolve(dependencies, 'package.json'))
const { chromium } = require(legacy === '--legacy' ? 'pw110' : 'playwright-core')
const { buildSync } = require('esbuild')
const client = resolve(dirname(fileURLToPath(import.meta.url)), '../src/client')
for (const name of ['ui-primitives', 'ui-model-selection', 'ui-renderer', 'store']) {
  assert.equal(require('@deepseek-ai/dsh-client-' + name + '/package.json').version, '0.4.0-rc.1')
}

const bootstrap = buildSync({
  stdin: {
    resolveDir: resolve(dependencies), loader: 'tsx',
    contents: `
      import * as React from 'react'
      import * as dom from 'react-dom'
      import * as jsx from 'react/jsx-runtime'
      import { createRoot } from 'react-dom/client'
      import * as store from '@deepseek-ai/dsh-client-store'
      import { createDocumentPortal } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-portal.tsx'
      import { ComposerPopupGuard } from 'ui/composer-popup-guard.ts'
      import { COMPOSER_MENU_CSS } from 'ui/composer-menu.css.ts'
      import { installModelMenu } from 'ui/models/model-menu.ts'

      // 对齐壳层已有的 WebView 兼容能力。
      if (!Array.prototype.toSorted) Array.prototype.toSorted = function (cmp) { return this.slice().sort(cmp) }
      window.androidBridge = {}
      function style(text) {
        const el = document.createElement('style')
        el.textContent = text
        document.head.append(el)
      }
      const modules = {
        react: React, 'react/jsx-runtime': jsx, 'react-dom': dom,
        '@deepseek-ai/dsh-client-store': store, '@deepseek-ai/cordis': { Service: class {} },
      }
      window.__ModuleLoader__ = { load(mod) {
        modules[mod.chunk ? './' + mod.chunk : mod.id + '/client'] = mod.factory(id => {
          if (!modules[id]) throw new Error('缺失客户端依赖 ' + id)
          return modules[id]
        })
        for (const css of Object.values(mod.meta?.().stylesheets ?? {})) style(css.text({ asset: () => '' }))
      }}
      window.mount = (fixed, count) => {
        if (innerWidth < 500) document.documentElement.setAttribute('data-dsh-mobile-form', '')
        style(COMPOSER_MENU_CSS)
        new ComposerPopupGuard().attach()
        if (fixed) installModelMenu()
        const Portal = createDocumentPortal(document)
        const models = Array.from({ length: count }, (_, i) => ({ id: 'm' + i, name: 'Model ' + i }))
        const directory = store.createSnapshotStore({
          current: { provider: 'demo', model: 'm' + (count - 2) },
          groups: [{ id: 'demo', name: 'Demo', models }],
          status: 'ready', failures: [], error: null, pending: null,
        })
        let Seat
        modules['@deepseek-ai/dsh-client-ui-model-selection/client'].apply({
          effect: fn => fn(), locale: { register() {}, bind: () => key => key }, plugin() {},
          inject(names, fn) { if (names.includes('slots')) fn(this) },
          slots: { inject: (_, fn) => fn(), register: (_, component) => { Seat = component } },
        })
        const root = createRoot(document.querySelector('main'))
        dom.flushSync(() => root.render(
          <div data-composer-card="" style={{ position:'fixed', bottom:24, left:12, right:12, height:62, padding:8, boxSizing:'border-box' }}>
            <Seat available locked={false} directory={directory} load={() => {}} select={async selection => {
              window.chosen = selection
              return { ok:true }
            }} t={key => key} resolveText={text => text} useProjection={() => false}
              renderSlot={(_, owner, options) => options?.fallback ?? null}
              useMobile={() => true} useDocumentPortal={() => Portal}/>
          </div>
        ))
      }
    `,
  },
  alias: { ui: client }, target: 'chrome110', bundle: true, write: false, jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text
const bundles = ['ui-primitives', 'ui-model-selection'].map(name =>
  readFileSync(require.resolve('@deepseek-ai/dsh-client-' + name + '/client'), 'utf8'))

async function exercise({ fixed, count }) {
  window.mount(fixed, count)
  const tick = () => new Promise(requestAnimationFrame)
  const trigger = document.querySelector('button[aria-haspopup="menu"]')
  const menu = () => document.getElementById(trigger.getAttribute('aria-controls'))
  const visible = (bottom = innerHeight) => {
    const card = menu().getBoundingClientRect()
    const list = menu().querySelector('.scrollable').getBoundingClientRect()
    const row = menu().querySelector('[aria-checked="true"]').getBoundingClientRect()
    return card.left >= 0 && card.right <= innerWidth && card.top >= 52 && card.bottom <= bottom
      && row.height > 0 && row.top >= list.top + 22 && row.bottom <= list.bottom
  }
  const samples = []
  for (let i = 0; i < 9; i++) {
    trigger.click()
    await tick()
    await tick()
    const drill = menu().querySelector('[role="menuitem"]')
    const start = performance.now()
    drill.click()
    await Promise.resolve()
    const first = visible()
    const ms = performance.now() - start
    await tick()
    await tick()
    if (i >= 2) samples.push({ first, settled: visible(), ms: Number(ms.toFixed(1)) })
    if (i !== 8) {
      trigger.click()
      await tick()
    }
  }
  if (fixed) {
    const ime = innerWidth < 500 ? 310 : 184
    document.documentElement.style.setProperty('--dsh-android-page-ime-target', ime + 'px')
    await tick()
    await tick()
    await tick()
    if (!visible(innerHeight - ime)) throw new Error('模拟键盘遮住当前行')
    const search = menu().querySelector('[role="searchbox"]')
    if (document.activeElement === search) throw new Error('手机打开菜单不应主动唤起键盘')
    search.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'm42')
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    const match = menu().querySelector('[data-model-id="m42"]')
    match.closest('button').click()
    await tick()
    if (window.chosen?.model !== 'm42' || menu()) throw new Error('选中或关闭失败')
  }
  return samples
}

const browser = await chromium.launch({ headless: true, executablePath: resolve(executable) })
try {
  const page = await browser.newPage({ isMobile: true, hasTouch: true })
  await page.route('**/*', route => route.abort())
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  for (const [width, height] of [[390, 820], [820, 390]]) {
    for (const count of [81, 500]) {
      for (const fixed of [false, true]) {
        await page.goto('about:blank')
        await page.setViewportSize({ width, height })
        await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}header{height:52px}main{height:100vh}</style><header><div data-conversation-header-leading></div></header><main></main>')
        await page.addScriptTag({ content: [bootstrap, ...bundles].join(';\n') })
        const samples = await page.evaluate(exercise, { fixed, count })
        const times = samples.map(s => s.ms).sort((a, b) => a - b)
        const first = samples.filter(s => s.first).length
        const settled = samples.filter(s => s.settled).length
        console.log(JSON.stringify({ version: browser.version(), width, height, count, fixed, first, settled, medianMs: times[3], times }))
        assert.deepEqual(errors, [])
        // 共享机器耗时有噪声，几何逐次断言，耗时保留原始分布。
        if (fixed) assert.deepEqual([first, settled], [7, 7])
      }
    }
  }
} finally {
  await browser.close()
}
