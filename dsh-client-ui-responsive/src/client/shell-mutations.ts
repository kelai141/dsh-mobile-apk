/**
 * Chat rows change on every streamed tool result. Shell controls live outside
 * the flow, including the composer, portals and the session switch boundary.
 * Check the mutation target (not the added row) so mounting a conversation
 * and mixed batches still reconcile. Inline dialogs also need modal handling.
 */
export function affectsShell(records: MutationRecord[], watchDialogs = false): boolean {
  return records.some(record => {
    const target = record.target
    if (!(target instanceof Element)) return true
    if (!target.closest('[data-chat-flow]')) {
      // Native editing and IMEs replace text nodes under the editor. A text-only
      // change there cannot mount a portal, toolbar or dialog. Keep checking the
      // rest of the batch, including structural changes inside the same editor.
      if (record.type !== 'childList' ||
          !target.closest('[data-composer-seat] [contenteditable]:not([contenteditable="false"])')) return true
      for (const nodes of [record.addedNodes, record.removedNodes]) {
        for (const node of nodes) if (node.nodeType !== Node.TEXT_NODE) return true
      }
      return false
    }
    if (!watchDialogs) return false
    const modal = '[role="dialog"][aria-modal="true"]'
    if (target.closest(modal)) return true
    const hasModal = (node: Node): boolean =>
      node instanceof Element && (node.matches(modal) || node.querySelector(modal) !== null)
    return Array.from(record.addedNodes).some(hasModal) || Array.from(record.removedNodes).some(hasModal)
  })
}
