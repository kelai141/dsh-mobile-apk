import { SessionLogDialogObserver, supportsHasSelector } from '../session-log-dialog-observer.ts'
import { SHELL_OUTCOME_ATTR } from '../session-log-dialog.css.ts'

/**
 * Touch arbitration needs a synchronous answer, even if a modal was just
 * inserted. Index only dialogs, never search an existing mutation target
 * (often the entire transcript). Reuse the same change set for the legacy
 * export fallback and leave its visibility policy in SessionLogDialogObserver.
 */
export class MobileDialogs {
  private readonly dialogs = new Set<Element>()
  private readonly observer = new MutationObserver(records => this.update(records))
  private fallback?: SessionLogDialogObserver

  attach(): void {
    if (!supportsHasSelector()) {
      this.fallback = new SessionLogDialogObserver()
      this.observer.observe(document.documentElement, { attributes: true, attributeFilter: [SHELL_OUTCOME_ATTR] })
      this.fallback.sync()
    }
    for (const dialog of document.querySelectorAll('[role="dialog"]')) this.dialogs.add(dialog)
    this.observer.observe(document.body, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: this.fallback ? ['role', 'aria-label'] : ['role'],
    })
  }

  detach(): void {
    this.observer.disconnect()
    this.dialogs.clear()
    this.fallback?.detach()
    this.fallback = undefined
  }

  current(): ReadonlySet<Element> {
    const pending = this.observer.takeRecords()
    if (pending.length) this.update(pending)
    return this.dialogs
  }

  private update(records: MutationRecord[]): void {
    let changed = false
    for (const dialog of this.dialogs) {
      if (!dialog.isConnected || !dialog.matches('[role="dialog"]')) {
        this.dialogs.delete(dialog)
        changed = true
      }
    }
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target === document.documentElement) changed = true
        else if (record.target instanceof Element && record.target.matches('[role="dialog"]') && record.target.isConnected) {
          this.dialogs.add(record.target)
          changed = true
        }
        continue
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof Element) || !node.isConnected) continue
        if (node.matches('[role="dialog"]')) {
          this.dialogs.add(node)
          changed = true
        }
        if (node.childElementCount === 0) continue
        for (const dialog of node.querySelectorAll('[role="dialog"]')) {
          this.dialogs.add(dialog)
          changed = true
        }
      }
    }
    if (changed) this.fallback?.sync()
  }
}
