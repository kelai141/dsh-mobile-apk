import { visibleViewport } from '../composer-popup-guard.ts'

/**
 * DSH 0.3.0-rc.1 owns both components, their shared visibility and all row
 * actions. Position its *actual* button over the right end of the tab row.
 * Never reparent React nodes or maintain a second copy of the Session state.
 */
const TOGGLE = '[data-slot="conversation.session.header.utilities"] button[data-session-panel-toggle]'
const TABS = '[data-conversation-tabs]'
const EDGE = 8
const GAP = 4
const HEIGHT = 44

function attr(node: HTMLElement, name: string, value: string): void {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value)
}

function px(node: HTMLElement, name: string, value: number): void {
  const text = Math.round(value) + 'px'
  if (node.style.getPropertyValue(name) !== text) node.style.setProperty(name, text)
}

/** The closed indicator and open card must make the same directional choice. */
export function panelPlacement(
  button: Pick<DOMRect, 'top' | 'right' | 'bottom'>,
  bounds: Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left'>,
) {
  const width = Math.max(0, Math.min(360, Math.min(button.right, bounds.right) - bounds.left))
  const left = Math.max(bounds.left, Math.min(button.right, bounds.right) - width)
  const above = Math.max(0, Math.min(button.top - GAP, bounds.bottom) - bounds.top)
  const below = Math.max(0, bounds.bottom - Math.max(button.bottom + GAP, bounds.top))
  const up = below < 280 && above > below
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
  if (total && natural + 16 > available) attr(toggle, 'data-dsh-running-total', String(total))
  else toggle.removeAttribute('data-dsh-running-total')
}

export class MobileSessionPanel {
  private button: HTMLElement | null = null
  private row: HTMLElement | null = null
  private owner: HTMLElement | null = null
  private title: HTMLElement | null = null
  private shield: HTMLElement | null = null
  private card: HTMLElement | null = null
  private resize?: ResizeObserver
  private changes?: MutationObserver

  constructor(private readonly schedule: () => void) {}

  /** Avoid a layout read on every new message/token in the transcript. */
  ignoresContentChange(record: MutationRecord): boolean {
    if (!this.button?.isConnected || !this.row?.isConnected || !(record.target instanceof Element)) return false
    return !!record.target.closest('[data-conversation-scroll]') &&
      !record.target.closest('[data-chat-aside]') &&
      ![...record.addedNodes, ...record.removedNodes].some(node =>
        node instanceof Element && (node.matches('[data-chat-aside]') || node.querySelector('[data-chat-aside]')))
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
        this.shield = panel.closest('[data-chat-aside]')
        this.shield?.setAttribute('data-dsh-panel-shield', '')
      }
      if (this.shield) {
        const trigger = button.getBoundingClientRect()
        px(this.shield, '--dsh-shield-toggle-l', trigger.left)
        px(this.shield, '--dsh-shield-toggle-r', trigger.right)
        px(this.shield, '--dsh-shield-toggle-t', trigger.top)
        px(this.shield, '--dsh-shield-toggle-b', trigger.bottom)
      }
      px(panel, '--dsh-panel-width', placement.width)
      px(panel, '--dsh-panel-height', placement.height)
      px(panel, '--dsh-panel-left', placement.left)
      const vertical = placement.up ? 'bottom' : 'top'
      panel.style.removeProperty('--dsh-panel-' + (placement.up ? 'top' : 'bottom'))
      px(panel, '--dsh-panel-' + vertical, placement.up ? window.innerHeight - placement.edge : placement.edge)
    } else if (this.card && !this.card.isConnected) this.releaseCard()
    return true
  }

  private readonly keepFocus = (event: MouseEvent): void => { event.preventDefault() }

  private releaseCard(): void {
    this.shield?.removeAttribute('data-dsh-panel-shield')
    for (const side of ['l', 'r', 't', 'b']) this.shield?.style.removeProperty('--dsh-shield-toggle-' + side)
    this.shield = null
    this.card?.removeAttribute('data-dsh-phone-panel')
    for (const name of ['left', 'width', 'height', 'top', 'bottom']) this.card?.style.removeProperty('--dsh-panel-' + name)
    this.card = null
  }

  restore(): void {
    if (!this.button) return
    this.releaseCard()
    this.resize?.disconnect()
    this.changes?.disconnect()
    this.button.removeEventListener('mousedown', this.keepFocus)
    for (const name of ['data-dsh-panel-side', 'data-dsh-running-total', 'data-dsh-counted']) this.button.removeAttribute(name)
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
