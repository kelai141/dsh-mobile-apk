/**
 * Chat rows change on every streamed tool result. Shell controls live outside
 * the flow, including the composer, portals and the session switch boundary.
 * Check the mutation target (not the added row) so mounting a conversation
 * and mixed batches still reconcile. Inline dialogs also need modal handling.
 */
export function affectsShell(records: MutationRecord[], watchDialogs = false): boolean {
  return records.some(record => {
    const target = record.target
    if (!(target instanceof Element) || !target.closest('[data-chat-flow]')) return true
    if (!watchDialogs) return false
    const modal = '[role="dialog"][aria-modal="true"]'
    if (target.closest(modal)) return true
    const hasModal = (node: Node): boolean =>
      node instanceof Element && (node.matches(modal) || node.querySelector(modal) !== null)
    return Array.from(record.addedNodes).some(hasModal) || Array.from(record.removedNodes).some(hasModal)
  })
}
