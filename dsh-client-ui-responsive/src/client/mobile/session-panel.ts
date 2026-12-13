import { sessionHeaderMenu } from './header-popups.ts'
import { visibleViewport } from '../composer-popup-guard.ts'

/**
 * DSH 0.3.0-rc.1 owns both components, their shared visibility and all row
 * actions. Position its *actual* button over the right end of the tab row.
 * Never reparent React nodes or maintain a second copy of the Session state.
 */
const TOGGLE = '[data-slot="conversation.session.header.utilities"] button[data-session-panel-toggle]'
const ENVIRONMENT_TRIGGER = '[data-session-panel-section="environment"] button[data-context-menu-trigger]'
const ENVIRONMENT = `${ENVIRONMENT_TRIGGER}[aria-expanded="true"]`
export const SESSION_PANEL_TRIGGERS = `${TOGGLE}, ${ENVIRONMENT_TRIGGER}`
const SEAT = '[data-composer-seat]'
const LAYOUT_PARTS = '[data-chat-aside], [data-composer-seat], [data-composer-card]'
const TABS = '[data-conversation-tabs]'
const EDGE = 8
const GAP = 4
const HEIGHT = 44

function attr(node: HTMLElement, name: string, value: string): void {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value)
}

function px(node: HTMLElement, name: string, value: number): void {
  // A header hairline can put the sticky slot on a half pixel.
  const text = value + 'px'
  if (node.style.getPropertyValue(name) !== text) node.style.setProperty(name, text)
}

/** The closed indicator and open card must make the same directional choice. */
export function panelPlacement(
  button: Pick<DOMRect, 'top' | 'right' | 'bottom'>,
  bounds: Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left'>,
  desiredHeight = 280,
) {
  const width = Math.max(0, Math.min(360, Math.min(button.right, bounds.right) - bounds.left))
  const left = Math.max(bounds.left, Math.min(button.right, bounds.right) - width)
  const above = Math.max(0, Math.min(button.top - GAP, bounds.bottom) - bounds.top)
  const below = Math.max(0, bounds.bottom - Math.max(button.bottom + GAP, bounds.top))
  const up = below < desiredHeight && above > below
  return {
    up, width, left, height: up ? above : below,
    edge: up ? bounds.top + above : bounds.bottom - below,
  }
}

function bounds() {
  const style = getComputedStyle(document.documentElement)
  const inset = (side: string): number => parseFloat(style.getPropertyValue('--dsh-android-system-' + side)) || 0
  const view = visibleViewport() ?? { top: 0, height: window.innerHeight }
  const visual = window.visualViewport
  const x = visual?.offsetLeft ?? 0
  return {
    top: Math.max(view.top, inset('top')) + EDGE,
    bottom: Math.min(view.top + view.height, window.innerHeight - inset('bottom')) - EDGE,
    left: Math.max(x, inset('left')) + EDGE,
    right: Math.min(x + (visual?.width ?? window.innerWidth), window.innerWidth - inset('right')) - EDGE,
  }
}

/**
 * The public sessionPanelActivities service is registration-only. Read the
 * toggle's own per-session island, never the section totals (which include
 * finished work). In rc.1 each numeric part publishes --digits and the keyed
 * icon slot, even when the upstream open state collapses it. If that contract
 * changes, leave the native glyph/island alone instead of guessing a count.
 */
function fitIsland(toggle: HTMLElement, available: number): void {
  let total = 0
  const parts: HTMLElement[] = []
  for (const icon of toggle.querySelectorAll('[data-slot="conversation.session.panel.activity.icon"]')) {
    const part = icon.parentElement?.parentElement?.parentElement
    const number = part?.querySelector<HTMLElement>('[style*="--digits"]')
    if (!part || part.parentElement !== toggle || !number) continue
    const count = Number(number.textContent)
    part.toggleAttribute('data-dsh-running-part', count > 0)
    if (count > 0) {
      parts.push(part)
      total += count
    }
  }
  toggle.toggleAttribute('data-dsh-counted', total > 0)
  // Compact parts stay in the DOM out of flow and measurable on resize.
  const natural = parts.reduce((width, part) => width + part.getBoundingClientRect().width, 0)
  // Button padding (8), triangle (8) and its gap (4) stay on the right.
  if (total && natural + 20 > available) attr(toggle, 'data-dsh-running-total', String(total))
  else toggle.removeAttribute('data-dsh-running-total')
}

export class MobileSessionPanel {
  private button: HTMLElement | null = null
  private row: HTMLElement | null = null
  private owner: HTMLElement | null = null
  private title: HTMLElement | null = null
  private shield: HTMLElement | null = null
  private card: HTMLElement | null = null
  private composer: HTMLElement | null = null
  private environmentMenu: HTMLElement | null = null
  private widePanel: HTMLElement | null = null
  private menuChanges?: MutationObserver
  private pendingRow: HTMLElement | null = null
  private resize?: ResizeObserver
  private changes?: MutationObserver

  constructor(private readonly schedule: () => void) {}

  /** Avoid a layout read on every new message/token in the transcript. */
  ignoresContentChange(record: MutationRecord): boolean {
    if (!this.button?.isConnected || !this.row?.isConnected || !(record.target instanceof Element)) return false
    return !!record.target.closest('[data-conversation-scroll]') &&
      !record.target.closest('[data-chat-aside]') &&
      ![...record.addedNodes, ...record.removedNodes].some(node =>
        node instanceof Element && (node.matches(LAYOUT_PARTS) || node.querySelector(LAYOUT_PARTS)))
  }

  private openWidePanel(): HTMLElement | null {
    if (globalThis.CSS?.supports?.('top', 'anchor(bottom)')) return null
    for (const toggle of document.querySelectorAll(`${TOGGLE}[aria-expanded="true"][aria-controls]`)) {
      const id = toggle.getAttribute('aria-controls')
      const panel = id ? document.getElementById(id) : null
      // Avoid layout reads on transcript updates while the menu is closed.
      if (panel?.matches('aside[data-session-panel]') && panel.querySelector(ENVIRONMENT)
        && panel.getBoundingClientRect().width > 0) return panel
    }
    return null
  }

  /** On wider layouts the upstream panel stays in place. Only its body portal
   * needs a fallback on WebViews without CSS anchor positioning. */
  syncWideMenu(): void {
    if (this.button) this.restore()
    const panel = this.openWidePanel()
    if (this.widePanel !== panel) {
      this.restore()
      this.widePanel = panel
      if (panel) {
        panel.addEventListener('scroll', this.schedule, true)
        if (typeof ResizeObserver !== 'undefined') {
          this.resize = new ResizeObserver(this.schedule)
          this.resize.observe(panel)
        }
      }
    }
    if (panel) this.positionEnvironmentMenu(panel, bounds(), false)
  }

  /** True only for an actual 0.3 button on a phone, with its own tab row. */
  sync(header: HTMLElement | null): boolean {
    const button = header?.querySelector<HTMLElement>(TOGGLE)
    const tabs = header?.querySelector<HTMLElement>(TABS)
    const row = tabs?.parentElement
    const title = button?.closest<HTMLElement>('[data-slot="conversation.session.header"] > div')
    if (!button || !tabs || !row || !title) {
      this.restore()
      return false
    }
    if (button !== this.button || row !== this.row || title !== this.title) {
      this.restore()
      this.button = button
      this.row = row
      this.title = title
      this.owner = title.closest('[data-phase="active"]')
      this.owner?.setAttribute('data-dsh-panel-owner', '')
      // rc.1 can start its glow on WebView 83, but cannot resize its path.
      button.toggleAttribute('data-dsh-css-glow', typeof KeyframeEffect === 'undefined' ||
        typeof KeyframeEffect.prototype.setKeyframes !== 'function')
      attr(title, 'data-dsh-panel-title', '')
      attr(row, 'data-dsh-panel-tabs', '')
      attr(button, 'data-dsh-panel-side', 'down')
      button.addEventListener('mousedown', this.keepFocus)
      if (typeof ResizeObserver !== 'undefined') {
        this.resize = new ResizeObserver(this.schedule)
        for (const el of [row, tabs, title, button]) this.resize.observe(el)
      }
      this.changes = new MutationObserver(this.schedule)
      this.changes.observe(button, { attributes: true, attributeFilter: ['aria-expanded', 'aria-controls', 'data-running'] })
      this.changes.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
    }

    const box = row.getBoundingClientRect()
    const parent = title.getBoundingClientRect()
    const viewport = bounds()
    // The seat includes attachments and send controls, not just the editor.
    // Use the active conversation's own footer, never a neighbouring split.
    const seat = this.owner?.querySelector<HTMLElement>(SEAT)
      ?? this.owner?.querySelector<HTMLElement>('[data-composer-card]') ?? null
    if (seat !== this.composer) {
      if (this.composer) this.resize?.unobserve(this.composer)
      this.composer = seat
      if (seat) this.resize?.observe(seat)
    }
    const footer = seat?.getBoundingClientRect()
    const hasFooter = footer && footer.width > 0 && footer.height > 0 &&
      footer.top < viewport.bottom && footer.bottom > viewport.top &&
      footer.left < box.right && footer.right > box.left
    if (hasFooter) viewport.bottom = Math.min(viewport.bottom, footer.top - EDGE)
    const right = Math.min(box.right + 12, viewport.right)
    const top = box.top + (box.height - HEIGHT) / 2
    let occupied = box.left
    for (const child of row.children) occupied = Math.max(occupied, child.getBoundingClientRect().right)
    fitIsland(button, right - occupied - EDGE)
    px(button, '--dsh-toggle-right', parent.right - right)
    px(button, '--dsh-toggle-top', top - parent.top)
    const placement = panelPlacement({ top, right, bottom: top + HEIGHT }, viewport)
    attr(button, 'data-dsh-panel-side', placement.up ? 'up' : 'down')

    const id = button.getAttribute('aria-controls')
    const panel = id ? document.getElementById(id) : null
    if (panel?.matches('aside[data-session-panel="overlay"]')) {
      if (this.card !== panel) {
        this.releaseCard()
        this.card = panel
        attr(panel, 'data-dsh-phone-panel', '')
        panel.addEventListener('click', this.onPanelClick, true)
        panel.addEventListener('scroll', this.cancelReveal)
        if (!globalThis.CSS?.supports?.('top', 'anchor(bottom)')) {
          this.menuChanges = new MutationObserver(this.schedule)
          this.menuChanges.observe(panel, { subtree: true, attributes: true, attributeFilter: ['aria-expanded', 'aria-controls'] })
        }
        this.shield = panel.closest('[data-chat-aside]')
      }
      // No usable row fits while the keyboard and attachments fill the view.
      // Keep the same mounted panel and restore automatically when room returns.
      const paused = placement.height < HEIGHT
      panel.toggleAttribute('data-dsh-panel-paused', paused)
      panel.toggleAttribute('data-dsh-panel-narrow', placement.width < 280)
      // WebViews with layout containment resolve fixed descendants against
      // the chat frame. Keep the query containers and use the sticky slot's
      // padding box as the shared origin for the card and its outside taps.
      const scroll = this.shield?.closest('[data-conversation-scroll]')
      const origin = scroll && this.shield
        ? this.shield.getBoundingClientRect()
        : { left: 0, top: 0, bottom: window.innerHeight }
      if (this.shield) {
        const limit = Math.min(scroll?.getBoundingClientRect().bottom ?? window.innerHeight,
          hasFooter ? footer.top : window.innerHeight)
        attr(this.shield, 'data-dsh-panel-shield', scroll ? 'scroll' : '')
        px(this.shield, '--dsh-shield-bottom', paused ? origin.bottom - origin.top : origin.bottom - limit)
        const trigger = button.getBoundingClientRect()
        px(this.shield, '--dsh-shield-toggle-l', trigger.left - origin.left)
        px(this.shield, '--dsh-shield-toggle-r', trigger.right - origin.left)
        px(this.shield, '--dsh-shield-toggle-t', trigger.top - origin.top)
        px(this.shield, '--dsh-shield-toggle-b', trigger.bottom - origin.top)
      }
      px(panel, '--dsh-panel-width', placement.width)
      if (!paused) px(panel, '--dsh-panel-height', placement.height)
      px(panel, '--dsh-panel-left', placement.left - origin.left)
      const vertical = placement.up ? 'bottom' : 'top'
      panel.style.removeProperty('--dsh-panel-' + (placement.up ? 'top' : 'bottom'))
      px(panel, '--dsh-panel-' + vertical, placement.up ? origin.bottom - placement.edge : placement.edge - origin.top)
      if (!paused && this.pendingRow) this.revealDetail(panel, this.pendingRow)
      if (this.menuChanges) this.positionEnvironmentMenu(panel, viewport, paused)
    } else if (this.card) this.releaseCard()
    return true
  }

  /** This portal lives under body, not the panel's sticky positioning context.
   * Only the expanded Environment button's own aria-controls target may move. */
  private positionEnvironmentMenu(panel: HTMLElement, viewport: ReturnType<typeof bounds>, paused: boolean): void {
    const trigger = panel.querySelector<HTMLElement>(ENVIRONMENT)
    const menu = sessionHeaderMenu(trigger)
    if (menu !== this.environmentMenu) this.releaseEnvironmentMenu()
    if (!trigger || !menu || menu.parentElement !== document.body) return
    if (!this.environmentMenu) {
      this.environmentMenu = menu
      this.resize?.observe(menu)
      attr(menu, 'data-dsh-env-menu', '')
    }
    const anchor = trigger.getBoundingClientRect()
    const placement = panelPlacement(anchor, viewport, menu.scrollHeight)
    const space = Math.max(0, viewport.right - viewport.left)
    menu.toggleAttribute('data-dsh-env-paused', paused || !placement.height || !space)
    const width = Math.min(menu.offsetWidth, space)
    px(menu, '--dsh-env-max-width', space)
    px(menu, '--dsh-env-left', Math.max(viewport.left, Math.min(anchor.right, viewport.right) - width))
    px(menu, '--dsh-env-height', placement.height)
    menu.style.removeProperty(placement.up ? '--dsh-env-top' : '--dsh-env-bottom')
    px(menu, placement.up ? '--dsh-env-bottom' : '--dsh-env-top',
      placement.up ? window.innerHeight - placement.edge : placement.edge)
  }

  private releaseEnvironmentMenu(): void {
    const menu = this.environmentMenu
    if (!menu) return
    this.resize?.unobserve(menu)
    menu.removeAttribute('data-dsh-env-menu')
    menu.removeAttribute('data-dsh-env-paused')
    for (const name of ['left', 'max-width', 'height', 'top', 'bottom']) menu.style.removeProperty('--dsh-env-' + name)
    this.environmentMenu = null
  }

  private readonly keepFocus = (event: MouseEvent): void => { event.preventDefault() }

  private readonly onPanelClick = (event: MouseEvent): void => {
    const button = event.target instanceof Element ? event.target.closest('button[aria-expanded="false"]') : null
    this.pendingRow = button?.closest<HTMLElement>('[data-activity-row][data-expanded="false"]') ?? null
  }

  private readonly cancelReveal = (): void => {
    this.pendingRow = null
    if (this.environmentMenu) this.schedule()
  }

  /** The jobs slot may be empty until its first snapshot arrives. React's
   * insertion already schedules sync; reveal once, never follow later output.
   * Do not use scrollIntoView: the transcript is an ancestor of the panel. */
  private revealDetail(panel: HTMLElement, row: HTMLElement): void {
    const detail = row.closest('[data-activity-item]')?.querySelector(':scope > [data-activity-content]')
    if (!panel.contains(row) || row.dataset.expanded !== 'true' || !detail) {
      this.cancelReveal()
      return
    }
    const content = detail.getBoundingClientRect()
    if (!content.height) return
    this.cancelReveal()
    const bounds = panel.getBoundingClientRect()
    const delta = Math.min(content.bottom - bounds.bottom + GAP, row.getBoundingClientRect().top - bounds.top - GAP)
    if (delta > 0) panel.scrollTop += delta
  }

  private releaseCard(): void {
    this.menuChanges?.disconnect()
    this.menuChanges = undefined
    this.releaseEnvironmentMenu()
    this.cancelReveal()
    this.card?.removeEventListener('click', this.onPanelClick, true)
    this.card?.removeEventListener('scroll', this.cancelReveal)
    this.card?.removeAttribute('data-dsh-panel-paused')
    this.card?.removeAttribute('data-dsh-panel-narrow')
    this.shield?.style.removeProperty('--dsh-shield-bottom')
    this.shield?.removeAttribute('data-dsh-panel-shield')
    for (const side of ['l', 'r', 't', 'b']) this.shield?.style.removeProperty('--dsh-shield-toggle-' + side)
    this.shield = null
    this.card?.removeAttribute('data-dsh-phone-panel')
    for (const name of ['left', 'width', 'height', 'top', 'bottom']) this.card?.style.removeProperty('--dsh-panel-' + name)
    this.card = null
  }

  restore(): void {
    if (!this.button && !this.widePanel) return
    this.widePanel?.removeEventListener('scroll', this.schedule, true)
    this.widePanel = null
    this.releaseCard()
    this.resize?.disconnect()
    this.resize = undefined
    if (!this.button) return
    this.composer = null
    this.changes?.disconnect()
    this.button.removeEventListener('mousedown', this.keepFocus)
    for (const name of ['data-dsh-panel-side', 'data-dsh-running-total', 'data-dsh-counted', 'data-dsh-css-glow']) this.button.removeAttribute(name)
    for (const part of this.button.querySelectorAll('[data-dsh-running-part]')) part.removeAttribute('data-dsh-running-part')
    this.button.style.removeProperty('--dsh-toggle-right')
    this.button.style.removeProperty('--dsh-toggle-top')
    this.row?.removeAttribute('data-dsh-panel-tabs')
    this.owner?.removeAttribute('data-dsh-panel-owner')
    this.owner = null
    this.title?.removeAttribute('data-dsh-panel-title')
    this.button = this.row = this.title = null
  }
}
