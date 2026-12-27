/**
 * The RC translates the panel and its tablist identically. The virtual table
 * pane's next sibling is the actual details surface, in every locale. Only
 * watch direct changes to the split and discover newly mounted panes. Never
 * query the table, its recycled rows, or a streaming message's parent.
 */
const PANE = '[data-trajectory-scroll]'
const RAISED = 'data-dsh-trajectory-details'

interface Panel {
  ledger: Element
  root: Element
}

export class TrajectoryPanelsObserver {
  private readonly panes = new Map<Element, Panel>()
  private readonly observer = new MutationObserver(records => {
    for (const [pane, panel] of this.panes) {
      if (!pane.isConnected || panel.ledger.parentElement !== panel.root || !panel.ledger.contains(pane)) {
        this.release(panel)
        this.panes.delete(pane)
      }
    }
    for (const record of records) {
      if (!(record.target instanceof Element) ||
          record.target.closest('[data-chat-flow], [data-trajectory-scroll], [data-composer-seat]')) continue
      const first = record.target.firstElementChild
      if (first && this.panes.has(first)) this.sync(first)
      for (const node of record.addedNodes) {
        if (node instanceof Element && node.isConnected) this.discover(node)
      }
    }
  })

  attach(): void {
    this.observer.observe(document.body, { childList: true, subtree: true })
    this.discover(document.body)
  }

  detach(): void {
    this.observer.disconnect()
    for (const panel of this.panes.values()) this.release(panel)
    this.panes.clear()
  }

  private discover(node: Element): void {
    if (node.matches(PANE)) this.sync(node)
    else if (node.childElementCount) {
      for (const pane of node.querySelectorAll(PANE)) this.sync(pane)
    }
  }

  private sync(pane: Element): void {
    const ledger = pane.parentElement?.parentElement
    const root = ledger?.parentElement
    if (!root || !ledger?.matches('[class$="_ledger"]')) return
    this.panes.set(pane, { ledger, root })
    const shown = !!pane.nextElementSibling?.matches('aside[aria-label]')
    ledger.toggleAttribute(RAISED, shown)
    root.toggleAttribute(RAISED, shown)
  }

  private release({ ledger, root }: Panel): void {
    ledger.removeAttribute(RAISED)
    root.removeAttribute(RAISED)
  }
}
