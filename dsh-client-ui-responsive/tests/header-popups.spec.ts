// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HeaderPopups } from '../src/client/mobile/header-popups.ts'

const MARKER = 'data-dsh-header-popup'

function flush(): Promise<void> {
  return new Promise(resolve => { requestAnimationFrame(() => { requestAnimationFrame(() => resolve()) }) })
}

function mountMenu(): { fold: HTMLDivElement; trigger: HTMLButtonElement; list: HTMLUListElement } {
  const fold = document.createElement('div')
  fold.setAttribute('data-dsh-topbar-fold', 'open')
  const trigger = document.createElement('button')
  trigger.setAttribute('aria-expanded', 'true')
  const list = document.createElement('ul')
  list.setAttribute('aria-label', '后台任务')
  list.style.setProperty('left', '7px')
  fold.append(trigger, list)
  document.body.append(fold)
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
    x: 460, y: 120, top: 120, bottom: 148, left: 460, right: 500,
    width: 40, height: 28, toJSON: () => ({}),
  } as DOMRect)
  return { fold, trigger, list }
}

describe('手机顶栏内的后台任务浮窗', () => {
  let popup: HeaderPopups | undefined

  afterEach(() => {
    popup?.detach()
    popup = undefined
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('将绝对定位任务菜单提升为屏幕内 fixed 浮窗并保留触发器语义', async () => {
    const { list } = mountMenu()
    popup = new HeaderPopups()
    popup.attach()
    await flush()

    expect(list.getAttribute(MARKER)).not.toBeNull()
    expect(list.style.getPropertyValue('position')).toBe('fixed')
    expect(list.style.getPropertyPriority('position')).toBe('important')
    expect(list.style.getPropertyValue('left')).toBe('460px') // follows the trigger while staying inside the viewport
    expect(list.style.getPropertyValue('top')).toBe('153px')
    expect(list.style.getPropertyValue('max-height')).toBeTruthy()
  })

  it('恢复菜单节点原有的内联定位样式', async () => {
    const { fold, trigger, list } = mountMenu()
    popup = new HeaderPopups()
    popup.attach()
    await flush()
    fold.remove()
    await flush()

    expect(list.hasAttribute(MARKER)).toBe(false)
    expect(list.style.getPropertyValue('left')).toBe('7px')
    expect(list.style.getPropertyValue('position')).toBe('')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
  })

  it('detach 后忽略已经排队的 animation frame', () => {
    const { list } = mountMenu()
    let pending: FrameRequestCallback | undefined
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      pending = callback
      return 41
    })
    popup = new HeaderPopups()
    popup.attach()
    popup.detach()
    pending?.(0)

    expect(list.getAttribute(MARKER)).toBeNull()
    expect(list.style.getPropertyValue('position')).toBe('')
  })

  it('keeps session and turn statistic dialogs anchored during message scroll', async () => {
    const scroller = document.createElement('div')
    const owner = document.createElement('span')
    owner.style.anchorName = '--dsh-stat-fixture'
    const trigger = document.createElement('button')
    trigger.setAttribute('aria-haspopup', 'dialog')
    trigger.setAttribute('aria-expanded', 'true')
    owner.append(trigger)
    scroller.append(owner)
    const panel = document.createElement('div')
    panel.setAttribute('role', 'dialog')
    panel.style.positionAnchor = '--dsh-stat-fixture'
    const unrelated = document.createElement('div')
    unrelated.setAttribute('role', 'dialog')
    document.body.append(scroller, panel, unrelated)
    const anchorRect = vi.spyOn(trigger, 'getBoundingClientRect')
      .mockReturnValue({ left: 30, top: 550, bottom: 574 } as DOMRect)
    const viewport = Object.assign(new EventTarget(), { width: 420, height: 600, offsetTop: 0, offsetLeft: 0 })
    vi.stubGlobal('visualViewport', viewport)
    popup = new HeaderPopups()
    try {
      popup.attach()
      await flush()
      const initialBottom = panel.style.bottom
      expect(initialBottom).toBe(window.innerHeight - 545 + 'px')
      scroller.dispatchEvent(new Event('scroll'))
      await flush()
      expect(panel.style.bottom).toBe(initialBottom)
      anchorRect.mockReturnValue({ left: 30, top: 460, bottom: 484 } as DOMRect)
      scroller.dispatchEvent(new Event('scroll'))
      await flush()
      expect(panel.style.bottom).toBe(window.innerHeight - 455 + 'px')
      expect(unrelated.style.bottom).toBe('')
      panel.remove()
      await flush()
      expect(panel.style.bottom).toBe('')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('bounds the portaled subagent catalog to the visible viewport and tracks IME changes', async () => {
    const anchor = document.createElement('div')
    anchor.setAttribute('data-subagent-action', '')
    const trigger = document.createElement('button')
    trigger.setAttribute('aria-expanded', 'true')
    anchor.append(trigger)
    const panel = document.createElement('div')
    panel.setAttribute('data-subagent-panel', '')
    document.body.append(anchor, panel)
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 390, top: 80, bottom: 108,
    } as DOMRect)
    const viewport = Object.assign(new EventTarget(), { width: 420, height: 600, offsetTop: 0, offsetLeft: 0 })
    vi.stubGlobal('visualViewport', viewport)
    popup = new HeaderPopups()
    popup.attach()
    try {
      await flush()
      expect(panel.style.top).toBe('113px')
      expect(panel.style.left).toBe('48px')
      expect(panel.style.maxHeight).toBe('475px')
      expect(panel.style.height).toBe('')

      viewport.height = 300
      viewport.dispatchEvent(new Event('resize'))
      await flush()
      expect(panel.style.maxHeight).toBe('175px')

      vi.mocked(trigger.getBoundingClientRect).mockReturnValue({ left: 390, top: 248, bottom: 276 } as DOMRect)
      viewport.dispatchEvent(new Event('scroll'))
      await flush()
      expect(panel.style.top).toBe('auto')
      expect(panel.style.bottom).toBe(`${window.innerHeight - 243}px`)
      expect(panel.style.maxHeight).toBe('231px')

      popup.detach()
      expect(panel.style.maxHeight).toBe('')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('触发器贴近视口底部时向上翻转且菜单不越出可视高度', async () => {
    const { trigger, list } = mountMenu()
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      x: 460, y: 550, top: 550, bottom: 578, left: 460, right: 500,
      width: 40, height: 28, toJSON: () => ({}),
    } as DOMRect)
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, top: 0, bottom: 500, left: 0, right: 500,
      width: 500, height: 500, toJSON: () => ({}),
    } as DOMRect)
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 500 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 })
    popup = new HeaderPopups()
    popup.attach()
    await flush()

    const top = Number.parseFloat(list.style.getPropertyValue('top'))
    const height = Number.parseFloat(list.style.getPropertyValue('max-height'))
    expect(top).toBe(12)
    expect(top).toBeLessThan(550)
    expect(top + height).toBeLessThanOrEqual(588)
  })

  it('忽略不属于后台任务的列表', async () => {
    const { fold, list } = mountMenu()
    list.setAttribute('aria-label', 'Agent Team')
    popup = new HeaderPopups()
    popup.attach()
    await flush()

    expect(fold.hasAttribute('data-dsh-header-popup')).toBe(false)
    expect(list.getAttribute(MARKER)).toBeNull()
  })

  it('旧 WebView 将会话菜单定位在右上角触发器下方', async () => {
    document.body.innerHTML = `
      <button class="hash_headerMenuButton" data-context-menu-trigger
        aria-expanded="true" aria-controls="session-header-menu"></button>
      <div data-context-menu role="menu"></div>
      <div id="session-header-menu" data-context-menu role="menu"></div>`
    const trigger = document.querySelector('button')!
    const menu = document.getElementById('session-header-menu')!
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 524, right: 552, top: 11, bottom: 39,
    } as DOMRect)
    popup = new HeaderPopups()
    popup.attach()
    await flush()
    expect(menu.style.top).toBe('44px')
    expect(menu.style.left).toBe('312px')
    expect(document.querySelector<HTMLElement>('[role="menu"]')?.style.top).toBe('')
    trigger.setAttribute('aria-expanded', 'false')
    await flush()
    expect(menu.style.top).toBe('')
    expect(menu.style.left).toBe('')
  })
})

describe('workspace picker portal', () => {
  let popups: HeaderPopups

  function mountPicker(search: boolean, nativeAnchors = false) {
    vi.stubGlobal('CSS', { supports: () => nativeAnchors })
    vi.stubGlobal('innerWidth', 393)
    vi.stubGlobal('innerHeight', 851)
    document.documentElement.style.setProperty('--dsh-android-system-top', '50px')
    document.documentElement.style.setProperty('--dsh-android-navbar-bottom', '48px')
    document.body.innerHTML = `
      <div data-composer-seat>
        <button aria-haspopup="menu" aria-expanded="true"></button>
        <div data-slot="conversation.hero.workspace"></div>
        <div data-composer-card></div>
      </div>
      <div data-anchor-side="bottom" data-anchor-align="start" style="--dsh-menu-visible-rows: 6"
        ${search ? 'data-menu-popup' : 'role="menu"'}>
        ${search ? '<input role="searchbox"><div role="menu"></div>' : ''}
      </div>`
    const trigger = document.querySelector('button')!
    const panel = document.querySelector<HTMLElement>('[data-anchor-side]')!
    Object.defineProperty(panel, 'offsetWidth', { value: 144 })
    const rect = vi.spyOn(trigger, 'getBoundingClientRect')
      .mockReturnValue({ left: 20, top: 404, bottom: 432 } as DOMRect)
    popups = new HeaderPopups()
    popups.attach()
    return { trigger, panel, rect }
  }

  afterEach(() => {
    popups.detach()
    document.body.innerHTML = ''
    document.documentElement.removeAttribute('data-dsh-ime')
    for (const name of ['system-top', 'navbar-bottom', 'page-ime-overlap', 'ime-bottom']) {
      document.documentElement.style.removeProperty('--dsh-android-' + name)
    }
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each([true, false])('anchors the entire card including search (%s) and releases it on close', async search => {
    const { trigger, panel } = mountPicker(search)
    await flush()
    expect(panel.hasAttribute('data-dsh-workspace-picker')).toBe(true)
    expect(panel.style.getPropertyValue('--dsh-workspace-available-width')).toBe('369px')
    expect(panel.style.left).toBe('20px')
    expect(panel.style.top).toBe('437px')
    expect(panel.style.bottom).toBe('auto')
    expect(panel.style.maxHeight).toBe('354px')
    expect(panel.style.width).toBe('')
    trigger.setAttribute('aria-expanded', 'false')
    await flush()
    expect(panel.hasAttribute('data-dsh-workspace-picker')).toBe(false)
    expect(panel.style.getPropertyValue('--dsh-workspace-available-width')).toBe('')
    expect(panel.style.top).toBe('')
    expect(panel.style.maxHeight).toBe('')
    expect(panel.style.getPropertyValue('--dsh-menu-visible-rows')).toBe('6')
  })

  it('tracks a moving trigger when the keyboard covers a fixed viewport', async () => {
    const { panel, rect } = mountPicker(true)
    await flush()
    document.documentElement.style.setProperty('--dsh-android-page-ime-overlap', '330px')
    rect.mockReturnValue({ left: 310, top: 302, bottom: 330 } as DOMRect)
    window.dispatchEvent(new Event('dsh-page-ime-change'))
    await flush()
    expect(panel.style.left).toBe('237px')
    expect(panel.style.top).toBe('auto')
    expect(panel.style.bottom).toBe('554px')
    expect(panel.style.maxHeight).toBe('235px')
    popups.detach()
    expect(panel.style.left).toBe('')
    expect(panel.style.bottom).toBe('')
    expect(panel.hasAttribute('data-dsh-workspace-picker')).toBe(false)
  })

  it('keeps search above the keyboard in a letterboxed landscape WebView', async () => {
    const { panel, rect } = mountPicker(true)
    vi.stubGlobal('innerWidth', 1024)
    vi.stubGlobal('innerHeight', 678)
    const style = document.documentElement.style
    style.setProperty('--dsh-android-system-top', '0px')
    style.setProperty('--dsh-android-ime-bottom', '364px')
    style.setProperty('--dsh-android-page-ime-overlap', '273px')
    rect.mockReturnValue({ left: 300, top: 168, bottom: 196 } as DOMRect)
    await flush()
    expect(panel.style.top).toBe('auto')
    expect(panel.style.bottom).toBe('515px')
    expect(panel.style.maxHeight).toBe('151px')
    style.setProperty('--dsh-android-page-ime-overlap', '0px')
    window.dispatchEvent(new Event('dsh-page-ime-change'))
    await flush()
    expect(panel.style.top).toBe('201px')
    expect(panel.style.bottom).toBe('auto')
  })

  it('follows the last composer resize after the page overlap is already zero', async () => {
    const { panel, rect } = mountPicker(true)
    const root = document.documentElement
    root.setAttribute('data-dsh-ime', '')
    root.style.setProperty('--dsh-android-page-ime-overlap', '0px')
    rect.mockReturnValue({ left: 20, top: 311, bottom: 339 } as DOMRect)
    await flush()
    expect(panel.style.top).toBe('344px')
    rect.mockReturnValue({ left: 20, top: 287, bottom: 315 } as DOMRect)
    root.removeAttribute('data-dsh-ime')
    await flush()
    expect(panel.style.top).toBe('320px')
  })

  it('leaves native CSS anchors and unrelated menus in place', async () => {
    const { panel, rect } = mountPicker(true, true)
    await flush()
    expect(rect).not.toHaveBeenCalled()
    expect(panel.style.top).toBe('')
    expect(panel.hasAttribute('data-dsh-workspace-picker')).toBe(false)
  })

  it('ignores competing portals and context menus', async () => {
    const { panel } = mountPicker(false)
    const other = panel.cloneNode(true) as HTMLElement
    document.body.append(other)
    await flush()
    expect(panel.style.top).toBe('')
    expect(other.style.top).toBe('')
    other.setAttribute('data-context-menu', '')
    window.dispatchEvent(new Event('resize'))
    await flush()
    expect(panel.style.top).toBe('437px')
    expect(other.style.top).toBe('')
  })
})
