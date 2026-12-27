// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { TopBarFold } from '../src/client/mobile/top-bar-fold.ts'
import { BackStackSignal } from '../src/client/mobile/back-stack.ts'
import { panelPlacement } from '../src/client/mobile/session-panel.ts'
import { SESSION_PANEL_CSS } from '../src/client/mobile/session-panel.css.ts'

it('anchors the official animated toggle on the right on old WebViews', () => {
  expect(SESSION_PANEL_CSS).toContain('left: auto;\n  right: var(--dsh-toggle-right)')
  for (const edge of ['left', 'right']) {
    expect(SESSION_PANEL_CSS).toContain(`border-${edge}: 4px solid transparent`)
  }
  expect(SESSION_PANEL_CSS).toContain('-webkit-mask-composite: xor')
  expect(SESSION_PANEL_CSS).toContain('padding-top: 100%')
  expect(SESSION_PANEL_CSS).toContain('(prefers-reduced-motion: no-preference)')
  expect(SESSION_PANEL_CSS).not.toMatch(/\[data-dsh-running-part\] > span\s*\{[^}]*transition: none/)
})

it('keeps the overlay anchored after scrolling a long transcript on WebView 83', () => {
  const legacy = SESSION_PANEL_CSS.split('@supports not (inset: 0)')[1]
  expect(legacy).toMatch(/\[data-conversation-scroll\] \[data-chat-aside\]\s*\{\s*position: sticky;\s*top: 0;\s*height: 0;/)
  expect(legacy).toContain('bottom: var(--dsh-shield-bottom, 0px)')
  expect(legacy).toContain('top: var(--dsh-panel-top, auto)')
  expect(legacy).toContain('bottom: var(--dsh-panel-bottom, auto)')
  expect(legacy).toContain('left: var(--dsh-panel-left)')
})

const fold = new TopBarFold()
const back = new BackStackSignal({ toggleSidebar: vi.fn(), activePanelId: () => null, leaveMainPanel: vi.fn() })
const frame = async (): Promise<void> => {
  await Promise.resolve()
  await new Promise(resolve => requestAnimationFrame(resolve))
}

afterEach(() => {
  fold.detach()
  back.detach()
  document.body.replaceChildren()
  document.documentElement.removeAttribute('data-dsh-mobile-form')
  document.documentElement.removeAttribute('data-dsh-device-form')
  document.documentElement.style.removeProperty('--dsh-android-page-ime-target')
})

function header() {
  document.documentElement.setAttribute('data-dsh-mobile-form', '')
  document.body.innerHTML = `
    <div data-phase="active"><header>
      <div data-slot="conversation.session.header">
        <div>
          <div data-slot="conversation.session.header.actions"><button data-undo-header>Snapshot</button></div>
          <div data-slot="conversation.session.header.utilities">
            <button data-session-panel-toggle aria-expanded="false"><span>List</span></button>
          </div>
          <button data-context-menu-trigger>...</button>
        </div>
        <div id="row"><div data-conversation-tabs>Conversation / Trajectory</div></div>
      </div>
    </header><textarea>Draft</textarea></div>`
  const button = document.querySelector<HTMLButtonElement>('[data-session-panel-toggle]')!
  const row = document.getElementById('row')!
  row.getBoundingClientRect = () => new DOMRect(0, 50, 360, 44)
  row.children[0].getBoundingClientRect = () => new DOMRect(0, 50, 180, 44)
  fold.attach()
  return { button, row }
}

it('keeps the same official toggle, actions, and disclosure across task changes, rotation and Back', async () => {
  const { button } = header()
  const parent = button.parentElement
  const onToggle = vi.fn(() => {
    const active = button.getAttribute('aria-expanded') === 'true'
    button.setAttribute('aria-expanded', String(!active))
    if (active) {
      button.removeAttribute('aria-controls')
      document.getElementById('sample')!.remove()
    } else {
      button.setAttribute('aria-controls', 'sample')
      document.body.insertAdjacentHTML('beforeend',
        '<aside data-session-panel="overlay" id="sample"><span data-session-panel-section="jobs">6</span></aside>')
    }
  })
  button.addEventListener('click', onToggle)
  back.attach()
  await frame()
  expect(button.dataset.dshPanelSide).toBe('down')
  expect(button.hasAttribute('data-dsh-css-glow')).toBe(true)
  expect(document.querySelector('[data-dsh-topbar-fold-arrow]')).toBeNull()
  expect(document.querySelectorAll('[data-context-menu-trigger], [data-undo-header]')).toHaveLength(2)
  button.click()
  await frame()
  const card = document.getElementById('sample')!
  expect(card.hasAttribute('data-dsh-phone-panel')).toBe(true)
  document.documentElement.removeAttribute('data-dsh-mobile-form')
  document.documentElement.setAttribute('data-dsh-device-form', 'phone-landscape')
  document.documentElement.style.setProperty('--dsh-android-page-ime-target', (innerHeight - 300) + 'px')
  await frame()
  expect(card.style.getPropertyValue('--dsh-panel-height')).toBe('194px')
  expect(button.parentElement).toBe(parent)
  expect(document.querySelectorAll('[data-session-panel-toggle]')).toHaveLength(1)
  expect(window.__dshBack?.()).toBe(true)
  expect(onToggle).toHaveBeenCalledTimes(2)
  expect(document.querySelector('textarea')?.value).toBe('Draft')
  expect(card.isConnected).toBe(false)
  fold.detach()
  expect(document.querySelector('[data-dsh-panel-side], [data-dsh-panel-tabs], [data-dsh-panel-owner]')).toBeNull()
})

it('positions an overlay and its hit area relative to the sticky chat slot', async () => {
  const { button, row } = header()
  document.body.insertAdjacentHTML('beforeend',
    '<div data-conversation-scroll><div data-chat-aside><aside data-session-panel="overlay" id="panel"></aside></div></div>')
  const panel = document.getElementById('panel')!
  const slot = panel.parentElement!
  const scroll = slot.parentElement!
  scroll.getBoundingClientRect = () => new DOMRect(12, 94.5, 520, 620)
  slot.getBoundingClientRect = () => new DOMRect(12, 94.5, 520, 0)
  row.getBoundingClientRect = () => new DOMRect(20, 50, 492, 44)
  button.getBoundingClientRect = () => new DOMRect(480, 50, 44, 44)
  button.setAttribute('aria-controls', panel.id)
  button.setAttribute('aria-expanded', 'true')
  await frame()

  const offset = (name: string) => parseFloat(panel.style.getPropertyValue('--dsh-panel-' + name))
  expect(slot.getBoundingClientRect().top + offset('top')).toBe(98)
  expect(slot.getBoundingClientRect().left + offset('left') + offset('width')).toBe(524)
  expect(slot.style.getPropertyValue('--dsh-shield-bottom')).toBe('-620px')
  const seat = document.createElement('div')
  seat.setAttribute('data-composer-seat', '')
  button.closest('[data-phase]')!.append(seat)
  let seatTop = 492
  seat.getBoundingClientRect = () => new DOMRect(12, seatTop, 520, 100)
  await frame()
  expect(slot.getBoundingClientRect().bottom - parseFloat(slot.style.getPropertyValue('--dsh-shield-bottom'))).toBe(seatTop)
  seatTop = 134
  window.dispatchEvent(new Event('resize'))
  await frame()
  expect(panel.hasAttribute('data-dsh-panel-paused')).toBe(true)
  expect(slot.style.getPropertyValue('--dsh-shield-bottom')).toBe('0px')
  seat.remove()
  expect(slot.style.getPropertyValue('--dsh-shield-toggle-l')).toBe('468px')
  expect(slot.dataset.dshPanelShield).toBe('scroll')

  row.getBoundingClientRect = () => new DOMRect(20, innerHeight - 90, 492, 44)
  window.dispatchEvent(new Event('resize'))
  await frame()
  expect(slot.getBoundingClientRect().bottom - offset('bottom')).toBe(innerHeight - 94)
  expect(panel.style.getPropertyValue('--dsh-panel-top')).toBe('')
  fold.detach()
  expect(slot.hasAttribute('data-dsh-panel-shield')).toBe(false)
  expect(slot.style.getPropertyValue('--dsh-shield-bottom')).toBe('')
  expect(panel.style.getPropertyValue('--dsh-panel-bottom')).toBe('')
})

it('uses only the official running counts, collapsing by actual remaining width', async () => {
  const { button, row } = header()
  for (const n of [1, 2, 0]) {
    const part = document.createElement('span')
    part.innerHTML = `<span><span><span data-slot="conversation.session.panel.activity.icon"></span></span>
      <span>Group</span><span style="--digits:1">${n || ''}</span></span>`
    part.getBoundingClientRect = () => new DOMRect(0, 0, 48, 30)
    button.append(part)
  }
  await frame()
  expect(button.querySelectorAll('[data-dsh-running-part]')).toHaveLength(2)
  expect(button.dataset.dshRunningTotal).toBeUndefined()
  row.getBoundingClientRect = () => new DOMRect(0, 50, 260, 44)
  window.dispatchEvent(new Event('resize'))
  await frame()
  expect(button.dataset.dshRunningTotal).toBe('3')
  for (const count of button.querySelectorAll('[style]')) count.textContent = ''
  await frame()
  expect(button.dataset.dshRunningTotal).toBeUndefined()
  expect(button.hasAttribute('data-dsh-counted')).toBe(false)
})

it('places against visible bounds, preferring down unless room is short and above is better', () => {
  const viewport = { top: 24, bottom: 492, left: 22, right: 302 }
  expect(panelPlacement({ top: 330, bottom: 374, right: 350 }, viewport))
    .toEqual({ up: true, width: 280, left: 22, height: 302, edge: 326 })
  expect(panelPlacement({ top: 64, bottom: 108, right: 350 }, viewport).up).toBe(false)
  expect(panelPlacement({ top: 236, bottom: 280, right: 350 }, viewport).up).toBe(false)
  expect(panelPlacement({ top: 424, bottom: 468, right: 350 }, { ...viewport, bottom: 800 }).up).toBe(false)
})

it('retains a third-party header action and closes its secondary popup first', async () => {
  const { button } = header()
  const action = document.querySelector<HTMLButtonElement>('[data-undo-header]')!
  const popup = document.createElement('div')
  popup.id = 'third-party-popup'
  action.setAttribute('aria-controls', popup.id)
  action.addEventListener('click', () => {
    if (popup.isConnected) popup.remove()
    else document.body.append(popup)
    action.setAttribute('aria-expanded', String(popup.isConnected))
  })
  back.attach()
  await frame()
  button.setAttribute('aria-expanded', 'true')
  action.click()
  await frame()
  expect(popup.isConnected).toBe(true)
  expect(window.__dshBack?.()).toBe(true)
  expect(popup.isConnected).toBe(false)
  expect(button.getAttribute('aria-expanded')).toBe('true')
})

it.each([
  ['short preview', 64, false, 58],
  ['output taller than card', 500, false, 106],
  ['user scrolled while waiting', 64, true, 0],
] as const)('reveals the first asynchronous detail within the card only: %s', async (_, height, scroll, offset) => {
  const { button, row } = header()
  row.getBoundingClientRect = () => new DOMRect(0, 50, 238, 44)
  const card = document.createElement('aside')
  card.id = 'jobs'
  card.dataset.sessionPanel = 'overlay'
  card.innerHTML = `<ul><li data-activity-item="job31">
    <span><div data-activity-row="job31" data-expanded="false">
      <button aria-expanded="false"><span>Last job</span></button>
    </div></span></li></ul>`
  const item = card.querySelector('li')!
  const line = card.querySelector<HTMLElement>('[data-activity-row]')!
  const action = card.querySelector('button')!
  card.getBoundingClientRect = () => new DOMRect(0, 100, 220, 160)
  line.getBoundingClientRect = () => new DOMRect(0, 210, 198, 36)
  button.setAttribute('aria-controls', card.id)
  button.setAttribute('aria-expanded', 'true')
  document.body.append(card)
  await frame()
  expect(card.hasAttribute('data-dsh-panel-narrow')).toBe(true)
  const content = document.createElement('div')
  content.dataset.activityContent = 'job31'
  action.addEventListener('click', () => {
    line.dataset.expanded = 'true'
    action.setAttribute('aria-expanded', 'true')
    item.append(content)
  })
  action.querySelector('span')!.click()
  await frame()
  expect(card.scrollTop).toBe(0)
  if (scroll) card.dispatchEvent(new Event('scroll'))
  content.getBoundingClientRect = () => new DOMRect(0, 250, 198, height)
  content.textContent = 'First output'
  await frame()
  expect(card.scrollTop).toBe(offset)
  content.append('...more output')
  await frame()
  expect(card.scrollTop).toBe(offset)
  fold.detach()
  expect(card.hasAttribute('data-dsh-panel-narrow')).toBe(false)
})

it('returns from a nested context menu without also dismissing the Session panel', async () => {
  const { button } = header()
  button.setAttribute('aria-expanded', 'true')
  button.setAttribute('aria-controls', 'panel')
  const panel = document.createElement('aside')
  panel.id = 'panel'
  panel.dataset.sessionPanel = 'overlay'
  document.body.append(panel)
  back.attach()
  await frame()
  const menu = document.createElement('div')
  menu.setAttribute('role', 'menu')
  menu.setAttribute('data-context-menu', '')
  document.body.append(menu)
  await frame()
  document.addEventListener('pointerdown', event => {
    if (!menu.contains(event.target as Node)) menu.remove()
    if (!panel.contains(event.target as Node)) panel.remove()
  }, { once: true })
  expect(window.__dshBack?.()).toBe(true)
  expect(menu.isConnected).toBe(false)
  expect(panel.isConnected).toBe(true)
})

it('keeps the composer usable, suspending only while no full control fits', async () => {
  const { button } = header()
  button.setAttribute('aria-controls', 'panel')
  button.setAttribute('aria-expanded', 'true')
  document.querySelector('[data-phase="active"]')!.insertAdjacentHTML('beforeend',
    '<div data-chat-aside><aside data-session-panel="overlay" id="panel"></aside></div>' +
    '<div data-composer-seat><div data-composer-card></div></div>')
  const seat = document.querySelector<HTMLElement>('[data-composer-seat]')!
  const panel = document.getElementById('panel')!
  const shield = panel.parentElement!
  let top = 430
  seat.getBoundingClientRect = () => new DOMRect(0, top, 360, innerHeight - top)
  await frame()
  expect(panel.style.getPropertyValue('--dsh-panel-height')).toBe('324px')
  expect(shield.style.getPropertyValue('--dsh-shield-bottom')).toBe((innerHeight - top) + 'px')
  panel.scrollTop = 105
  top = 140
  window.dispatchEvent(new Event('resize'))
  await frame()
  expect(panel.hasAttribute('data-dsh-panel-paused')).toBe(true)
  expect(shield.style.getPropertyValue('--dsh-shield-bottom')).toBe(innerHeight + 'px')
  top = 430
  document.documentElement.style.setProperty('--dsh-android-page-ime-target', (innerHeight - 300) + 'px')
  await frame()
  expect(panel.hasAttribute('data-dsh-panel-paused')).toBe(false)
  expect(panel.style.getPropertyValue('--dsh-panel-height')).toBe('194px')
  expect(panel.scrollTop).toBe(105)
  fold.detach()
  expect(shield.style.getPropertyValue('--dsh-shield-bottom')).toBe('')
})

it('opens above when the composer occupies most of the lower side', async () => {
  const { button, row } = header()
  row.getBoundingClientRect = () => new DOMRect(0, 310, 360, 44)
  const card = document.createElement('section')
  card.setAttribute('data-composer-card', '')
  card.getBoundingClientRect = () => new DOMRect(0, 430, 360, 180)
  document.querySelector('[data-phase="active"]')!.append(card)
  await frame()
  expect(button.dataset.dshPanelSide).toBe('up')
  card.remove()
  await frame()
  expect(button.dataset.dshPanelSide).toBe('down')
})

function openEnvironment() {
  const { button } = header()
  button.setAttribute('aria-controls', 'panel')
  button.setAttribute('aria-expanded', 'true')
  document.body.insertAdjacentHTML('beforeend', `
    <aside id="panel" data-session-panel="overlay">
      <section data-session-panel-section="environment">
        <button data-context-menu-trigger aria-expanded="true" aria-haspopup="menu" aria-controls="env"></button>
      </section>
    </aside>
    <div role="menu" data-context-menu id="other"></div>
    <div role="menu" data-context-menu id="env" style="bottom:12px"></div>`)
  const menu = document.getElementById('env')!
  const trigger = document.querySelector<HTMLElement>('aside button')!
  trigger.getBoundingClientRect = () => new DOMRect(490, 228.5, 24, 24)
  Object.defineProperty(menu, 'offsetWidth', { value: 144 })
  Object.defineProperty(menu, 'scrollHeight', { value: 76 })
  return { menu, trigger, read: (name: string) => menu.style.getPropertyValue('--dsh-env-' + name) }
}

function openTabletSession() {
  const { menu, trigger } = openEnvironment()
  document.getElementById('other')!.remove()
  document.documentElement.removeAttribute('data-dsh-mobile-form')
  document.documentElement.setAttribute('data-dsh-device-form', 'desktop-landscape')
  const panel = document.getElementById('panel')!
  const toggle = document.querySelector<HTMLButtonElement>('[data-session-panel-toggle]')!
  toggle.addEventListener('click', () => {
    toggle.setAttribute('aria-expanded', 'false')
    panel.remove()
  })
  return { menu, trigger, panel, toggle }
}

it('backs out of a tablet Session portal, then its overlay, without losing the draft', async () => {
  const { menu, panel } = openTabletSession()
  back.attach()
  await frame()
  expect(panel.hasAttribute('data-dsh-phone-panel')).toBe(false)
  document.addEventListener('pointerdown', event => {
    if (!menu.contains(event.target as Node)) menu.remove()
    if (!panel.contains(event.target as Node)) panel.remove()
  }, { once: true })
  expect(window.__dshBack?.()).toBe(true)
  expect(menu.isConnected).toBe(false)
  expect(panel.isConnected).toBe(true)
  await frame()
  expect(back.currentKinds()).toEqual(['header-options'])
  expect(window.__dshBack?.()).toBe(true)
  expect(panel.isConnected).toBe(false)
  expect(window.__dshBack?.()).toBe(false)
  expect(document.querySelector('textarea')?.value).toBe('Draft')
})

it('keeps an open portal above its owner when the tablet header reconnects', async () => {
  const { toggle } = openTabletSession()
  toggle.removeAttribute('aria-controls')
  back.attach()
  await frame()
  expect(back.currentKinds()).toEqual(['context-menu'])
  toggle.setAttribute('aria-controls', 'panel')
  await frame()
  expect(back.currentKinds()).toEqual(['header-options', 'context-menu'])
})

it('tracks only the presented overlay linked to an expanded tablet toggle', async () => {
  const { menu, panel, toggle } = openTabletSession()
  menu.remove()
  toggle.setAttribute('aria-expanded', 'false')
  back.attach()
  await frame()
  expect(back.currentKinds()).toEqual([])
  toggle.setAttribute('aria-expanded', 'true')
  await frame()
  expect(back.currentKinds()).toEqual(['header-options'])
  toggle.setAttribute('aria-controls', 'other')
  await frame()
  expect(back.currentKinds()).toEqual([])
  toggle.setAttribute('aria-controls', 'panel')
  await frame()
  expect(back.currentKinds()).toEqual(['header-options'])
  panel.dataset.sessionPanel = 'docked'
  await frame()
  expect(back.currentKinds()).toEqual([])
  panel.dataset.sessionPanel = 'overlay'
  panel.setAttribute('inert', '')
  expect(window.__dshBack?.()).toBe(false)
  panel.removeAttribute('inert')
  toggle.hidden = true
  expect(window.__dshBack?.()).toBe(false)
  expect(panel.isConnected).toBe(true)
})

it('does not dismiss an unrelated portal through a tablet overlay', async () => {
  const { trigger } = openTabletSession()
  trigger.setAttribute('aria-controls', 'elsewhere')
  back.attach()
  await frame()
  let target: EventTarget | null = null
  document.addEventListener('pointerdown', event => { target = event.target }, { once: true })
  expect(window.__dshBack?.()).toBe(true)
  expect(target).toBe(document.body)
})

it('positions only the Environment portal with physical edges when inset is unavailable', () => {
  const selector = 'body > [role="menu"][data-context-menu][data-dsh-env-menu]'
  const declarations = SESSION_PANEL_CSS.split(selector + ' {')[1].split('}')[0]
  expect(declarations).toContain('top: var(--dsh-env-top, auto);')
  expect(declarations).toContain('bottom: var(--dsh-env-bottom, auto);')
  expect(declarations).toContain('left: var(--dsh-env-left);')
  expect(declarations).toContain('right: auto;')
})

it('follows only the open Environment button, flips above the composer and releases the portal', async () => {
  const { menu, trigger, read } = openEnvironment()
  await frame()
  expect(read('left')).toBe('370px')
  expect(read('top')).toBe('256.5px')
  expect(document.getElementById('other')!.hasAttribute('data-dsh-env-menu')).toBe(false)
  const seat = document.createElement('div')
  seat.setAttribute('data-composer-seat', '')
  seat.getBoundingClientRect = () => new DOMRect(0, 295, 540, 150)
  document.querySelector('[data-phase]')!.append(seat)
  await frame()
  expect(read('top')).toBe('')
  expect(read('bottom')).toBe((innerHeight - 224.5) + 'px')
  trigger.getBoundingClientRect = () => new DOMRect(50, 160, 24, 24)
  trigger.closest('aside')!.dispatchEvent(new Event('scroll'))
  await frame()
  expect(read('left')).toBe('8px')
  expect(read('top')).toBe('188px')
  trigger.setAttribute('aria-expanded', 'false')
  await frame()
  expect(menu.hasAttribute('data-dsh-env-menu')).toBe(false)
  expect(read('left')).toBe('')
  trigger.setAttribute('aria-expanded', 'true')
  await frame()
  expect(menu.hasAttribute('data-dsh-env-menu')).toBe(true)
  fold.detach()
  expect(read('top')).toBe('')
  expect(menu.style.bottom).toBe('12px')
})

it('leaves anchor-aware browsers and unrelated context menus alone', async () => {
  vi.stubGlobal('CSS', { supports: () => true })
  try {
    const { menu, trigger } = openEnvironment()
    await frame()
    expect(menu.hasAttribute('data-dsh-env-menu')).toBe(false)
    trigger.closest('section')!.dataset.sessionPanelSection = 'context'
    vi.stubGlobal('CSS', { supports: () => false })
    window.dispatchEvent(new Event('resize'))
    await frame()
    expect(menu.hasAttribute('data-dsh-env-menu')).toBe(false)
  } finally { vi.unstubAllGlobals() }
})

it('respects the side inset and releases a still-mounted menu on leaving phone layout', async () => {
  const { menu, trigger, read } = openEnvironment()
  trigger.getBoundingClientRect = () => new DOMRect(innerWidth - 32, 100, 24, 24)
  const root = document.documentElement
  root.style.setProperty('--dsh-android-system-right', '36px')
  try {
    await frame()
    expect(read('left')).toBe(innerWidth - 36 - 8 - 144 + 'px')
    root.removeAttribute('data-dsh-mobile-form')
    root.setAttribute('data-dsh-device-form', 'desktop-landscape')
    await frame()
    expect(menu.hasAttribute('data-dsh-env-menu')).toBe(false)
    expect(read('left')).toBe('')
    expect(menu.style.bottom).toBe('12px')
  } finally { root.style.removeProperty('--dsh-android-system-right') }
})

function wideEnvironment() {
  const fixture = openEnvironment()
  const root = document.documentElement
  root.removeAttribute('data-dsh-mobile-form')
  root.setAttribute('data-dsh-device-form', 'desktop-landscape')
  const panel = document.getElementById('panel')!
  panel.getBoundingClientRect = () => new DOMRect(665, 88, 280, 74)
  fixture.trigger.getBoundingClientRect = () => new DOMRect(911, 124, 24, 24)
  return { ...fixture, panel }
}

it('anchors the wide Environment menu without applying phone layout to the session panel', async () => {
  const { panel, menu, trigger, read } = wideEnvironment()
  await frame()
  expect(read('left')).toBe('791px')
  expect(read('top')).toBe('152px')
  expect(menu.parentElement).toBe(document.body)
  expect(panel.hasAttribute('data-dsh-phone-panel')).toBe(false)
  expect(panel.style.cssText).toBe('')
  expect(document.querySelector('[data-dsh-panel-owner]')).toBeNull()
  expect(document.getElementById('other')!.style.cssText).toBe('')

  trigger.getBoundingClientRect = () => new DOMRect(790, innerHeight - 44, 24, 24)
  panel.dispatchEvent(new Event('scroll'))
  await frame()
  expect(read('left')).toBe('670px')
  expect(read('bottom')).toBe('48px')

  trigger.setAttribute('aria-expanded', 'false')
  await frame()
  expect(menu.hasAttribute('data-dsh-env-menu')).toBe(false)
  expect(menu.style.bottom).toBe('12px')
  trigger.setAttribute('aria-expanded', 'true')
  await frame()
  expect(read('bottom')).toBe('48px')
  panel.remove()
  await frame()
  expect(read('bottom')).toBe('')
  expect(menu.style.bottom).toBe('12px')
})

it('ignores an unlinked wide panel and releases its menu on detach', async () => {
  const { menu, read } = wideEnvironment()
  const toggle = document.querySelector('[data-session-panel-toggle]')!
  toggle.setAttribute('aria-controls', 'other')
  await frame()
  expect(menu.hasAttribute('data-dsh-env-menu')).toBe(false)
  toggle.setAttribute('aria-controls', 'panel')
  await frame()
  expect(read('left')).toBe('791px')
  fold.detach()
  expect(menu.hasAttribute('data-dsh-env-menu')).toBe(false)
  expect(read('left')).toBe('')
  expect(menu.style.bottom).toBe('12px')
})

it('leaves wide panels unmeasured with native anchors or a closed Environment menu', async () => {
  const { panel, menu, trigger } = wideEnvironment()
  const rect = vi.spyOn(panel, 'getBoundingClientRect')
  vi.stubGlobal('CSS', { supports: () => true })
  try {
    await frame()
    expect(menu.hasAttribute('data-dsh-env-menu')).toBe(false)
    trigger.setAttribute('aria-expanded', 'false')
    vi.stubGlobal('CSS', { supports: () => false })
    await frame()
    expect(rect).not.toHaveBeenCalled()
    trigger.setAttribute('aria-expanded', 'true')
    await frame()
    expect(menu.hasAttribute('data-dsh-env-menu')).toBe(true)
  } finally {
    rect.mockRestore()
    vi.unstubAllGlobals()
  }
})
