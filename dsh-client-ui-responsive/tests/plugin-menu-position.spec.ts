// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installPluginMenuPosition } from '../src/client/plugin-menu-position.ts'
import { PLUGIN_SETTINGS_CSS } from '../src/client/plugin-settings.css.ts'

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }
}

describe('Android plugin select positioning', () => {
  let trigger: HTMLButtonElement
  let menu: HTMLElement
  let dispose: () => void

  function open(): Promise<void> {
    trigger.click()
    return new Promise(resolve => requestAnimationFrame(() => resolve()))
  }

  beforeEach(() => {
    vi.stubGlobal('CSS', { supports: () => false })
    vi.stubGlobal('innerHeight', 640)
    document.body.innerHTML = `
      <section data-plugin-item-detail="web-search">
        <button id="plugin-config-web-search-billing" aria-haspopup="menu" aria-expanded="false">Plan</button>
      </section>
      <div role="menu" data-anchor-side="bottom" data-match-anchor-width></div>
    `
    trigger = document.querySelector('button')!
    menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    menu.setAttribute('data-anchor-side', 'bottom')
    menu.setAttribute('data-match-anchor-width', '')
    Object.defineProperty(menu, 'scrollHeight', { value: 150 })
    trigger.addEventListener('click', () => {
      trigger.setAttribute('aria-expanded', 'true')
      document.body.append(menu)
    })
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(rect(44, 100, 260, 34))
  })

  afterEach(() => {
    dispose()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  })

  function settingsMenu(width: number) {
    trigger.removeAttribute('id')
    trigger.parentElement!.setAttribute('data-shortcut-modal', 'settings')
    menu.removeAttribute('data-match-anchor-width')
    menu.dataset.anchorAlign = 'end'
    Object.defineProperty(menu, 'offsetWidth', {
      get: () => menu.hasAttribute('data-dsh-plugin-select-menu')
        ? parseFloat(menu.style.getPropertyValue('--dsh-select-width')) || 80
        : width,
    })
  }

  it('places the account menu above More at its natural width', async () => {
    trigger.removeAttribute('id')
    trigger.dataset.signedOut = 'true'
    menu.removeAttribute('data-match-anchor-width')
    menu.dataset.anchorSide = 'top'
    menu.dataset.anchorAlign = 'start'
    Object.defineProperty(menu, 'offsetWidth', { value: 124 })
    vi.mocked(trigger.getBoundingClientRect).mockReturnValue(rect(8, 320, 264, 32))
    dispose = installPluginMenuPosition()
    await open()
    expect(menu.style.getPropertyValue('--dsh-select-left')).toBe('12px')
    expect(menu.style.getPropertyValue('--dsh-select-bottom')).toBe('324px')
    expect(menu.style.getPropertyValue('--dsh-select-width')).toBe('124px')
  })

  it.each([[82, 144], [166, 152]])('aligns the settings or preset menu to the end of a %ipx button', async (buttonWidth, width) => {
    settingsMenu(width)
    vi.mocked(trigger.getBoundingClientRect).mockReturnValue(rect(366 - buttonWidth, 100, buttonWidth, 36))
    dispose = installPluginMenuPosition()
    await open()
    expect(menu.style.getPropertyValue('--dsh-select-left')).toBe((366 - width) + 'px')
    expect(menu.style.getPropertyValue('--dsh-select-top')).toBe('140px')
    expect(menu.style.getPropertyValue('--dsh-select-width')).toBe(width + 'px')
    vi.mocked(trigger.getBoundingClientRect).mockReturnValue(rect(210, 540, buttonWidth, 36))
    window.dispatchEvent(new Event('scroll'))
    await new Promise(resolve => requestAnimationFrame(resolve))
    expect(menu.style.getPropertyValue('--dsh-select-bottom')).toBe('104px')
    expect(menu.style.getPropertyValue('--dsh-select-top')).toBe('auto')
  })

  it('uses WebView 83 selectors and ignores nested portals on both sides', async () => {
    settingsMenu(144)
    const queries = vi.spyOn(document.body, 'querySelectorAll')
    trigger.addEventListener('click', () => {
      for (const side of ['top', 'bottom']) {
        const nested = menu.cloneNode() as HTMLElement
        nested.dataset.anchorSide = side
        trigger.parentElement!.append(nested)
      }
    })
    dispose = installPluginMenuPosition()
    await open()
    expect(queries.mock.calls.flat().join(' ')).not.toContain(':is(')
    expect(menu.hasAttribute('data-dsh-plugin-select-menu')).toBe(true)
  })

  it('leaves native anchor placement and material untouched for settings', async () => {
    vi.stubGlobal('CSS', { supports: () => true })
    settingsMenu(144)
    dispose = installPluginMenuPosition()
    await open()
    expect(menu.hasAttribute('data-dsh-plugin-select-menu')).toBe(false)
    expect(menu.style.length).toBe(0)
  })

  it('places only the menu opened by the form trigger under the field', async () => {
    dispose = installPluginMenuPosition()
    await open()
    expect(menu.hasAttribute('data-dsh-plugin-select-menu')).toBe(true)
    expect(menu.style.getPropertyValue('--dsh-select-left')).toBe('44px')
    expect(menu.style.getPropertyValue('--dsh-select-width')).toBe('260px')
    expect(menu.style.getPropertyValue('--dsh-select-top')).toBe('138px')
    expect(document.querySelectorAll('[data-dsh-plugin-select-menu]')).toHaveLength(1)
  })

  it('fits above a bottom field and releases its styles when closed', async () => {
    vi.mocked(trigger.getBoundingClientRect).mockReturnValue(rect(44, 550, 260, 34))
    dispose = installPluginMenuPosition()
    await open()
    expect(menu.style.getPropertyValue('--dsh-select-top')).toBe('auto')
    expect(menu.style.getPropertyValue('--dsh-select-bottom')).toBe('94px')
    trigger.setAttribute('aria-expanded', 'false')
    await Promise.resolve()
    await new Promise(resolve => requestAnimationFrame(() => resolve()))
    expect(menu.hasAttribute('data-dsh-plugin-select-menu')).toBe(false)
    expect(menu.style.length).toBe(0)
  })

  it('aligns the add menu to the end of its split control', async () => {
    const panel = document.createElement('div')
    panel.setAttribute('data-plugin-panel', '')
    panel.innerHTML = '<div data-plugin-toolbar><span role="group"></span></div>'
    document.body.append(panel)
    const group = panel.querySelector('[role="group"]')!
    vi.spyOn(group, 'getBoundingClientRect').mockReturnValue(rect(248, 48, 120, 32))
    group.append(trigger)
    menu.className = 'sample_addMenu'
    menu.removeAttribute('data-match-anchor-width')
    dispose = installPluginMenuPosition()
    await open()
    expect(menu.style.getPropertyValue('--dsh-select-left')).toBe('48px')
    expect(menu.style.getPropertyValue('--dsh-select-width')).toBe('320px')
    expect(menu.style.getPropertyValue('--dsh-select-top')).toBe('84px')
  })

  it('marks the select material without writing fallback geometry when CSS anchors are supported', async () => {
    vi.stubGlobal('CSS', { supports: () => true })
    dispose = installPluginMenuPosition()
    await open()
    expect(menu.hasAttribute('data-dsh-plugin-select-menu')).toBe(true)
    expect(menu.style.length).toBe(0)

    dispose()
    expect(menu.hasAttribute('data-dsh-plugin-select-menu')).toBe(false)
  })

  it('uses physical edges instead of inset shorthand in the legacy anchor fallback for WebView 83', () => {
    const fallback = PLUGIN_SETTINGS_CSS.split('@supports not (top: anchor(bottom))')[1] ?? ''
    const rule = /body > \[role="menu"\]\[data-anchor-side\]\[data-dsh-plugin-select-menu\]\s*\{([^}]+)\}/.exec(fallback)
    expect(rule).not.toBeNull()
    const body = rule![1]
    expect(body).not.toMatch(/\binset\s*:/)
    expect(body).toContain('top: var(--dsh-select-top)')
    expect(body).toContain('right: auto')
    expect(body).toContain('bottom: var(--dsh-select-bottom)')
    expect(body).toContain('left: var(--dsh-select-left)')
  })
})

describe('Android plugin select material', () => {
  it('uses solid charcoal only on the background of a dark plugin select menu', () => {
    const rule = /^(body\[data-ds-dark-theme\][^{]+)\{([^}]+)\}/m.exec(PLUGIN_SETTINGS_CSS)
    expect(rule).not.toBeNull()
    const [, selector, declarations] = rule!
    expect(declarations).toContain('background-color: #303136')
    expect(declarations).toContain('backdrop-filter: none')

    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    menu.setAttribute('data-menu-material', 'translucent')
    menu.setAttribute('data-match-anchor-width', '')
    menu.innerHTML = '<div aria-hidden="true"></div><button role="menuitem">Automatic</button>'
    const [background, option] = menu.children
    document.body.append(menu)
    try {
      document.body.setAttribute('data-ds-dark-theme', '')
      expect(background.matches(selector)).toBe(false)

      menu.setAttribute('data-dsh-plugin-select-menu', '')
      expect(background.matches(selector)).toBe(true)
      expect(option.matches(selector)).toBe(false)

      document.body.removeAttribute('data-ds-dark-theme')
      expect(background.matches(selector)).toBe(false)

      document.body.setAttribute('data-ds-dark-theme', '')
      menu.removeAttribute('data-match-anchor-width')
      expect(background.matches(selector)).toBe(false)
    } finally {
      document.body.removeAttribute('data-ds-dark-theme')
      menu.remove()
    }
  })
})
