const MODAL = '[role="dialog"][aria-modal="true"]'

function containsModal(node: Node): boolean {
  return node instanceof Element && (node.matches(MODAL) ||
    (node.childElementCount > 0 && node.querySelector(MODAL) !== null))
}

/**
 * Chat's turn navigator and back-to-bottom action are siblings of the
 * transcript. Trajectory recycles rows in a separate scrollport. None owns
 * shell seats. Keep matching by target so replacing a View still reconciles.
 */
export function isTranscriptMutation(record: MutationRecord): boolean {
  const target = record.target
  if (!(target instanceof Element)) return false
  if (target.closest('[data-chat-flow], [data-trajectory-scroll]')) return true
  const rail = target.closest('nav[aria-label]')
  if (rail?.parentElement?.nextElementSibling?.hasAttribute('data-chat-aside')) return true
  if (record.type !== 'childList' || !target.matches('[class$="_frame"]')) return false
  const first = target.firstElementChild
  if (!first?.hasAttribute('data-chat-aside') && !first?.nextElementSibling?.hasAttribute('data-chat-aside')) return false
  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (const node of nodes) {
      if (!(node instanceof Element) || !node.matches('[class$="_toBottomSlot"], [class$="_slot"]')) return false
    }
  }
  return target.closest('[data-conversation-scroll]') !== null
}

function editorTextOnly(record: MutationRecord): boolean {
  if (record.type !== 'childList' || !(record.target instanceof Element) ||
      !record.target.closest('[data-composer-seat] [contenteditable]:not([contenteditable="false"])')) return false
  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (const node of nodes) if (node.nodeType !== Node.TEXT_NODE) return false
  }
  return true
}

export function isShellMutation(record: MutationRecord, watchDialogs = false): boolean {
  if (!isTranscriptMutation(record)) return !editorTextOnly(record)
  if (!watchDialogs) return false
  if (record.target instanceof Element && record.target.closest(MODAL)) return true
  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (const node of nodes) if (containsModal(node)) return true
  }
  return false
}

export function affectsShell(records: MutationRecord[], watchDialogs = false): boolean {
  return records.some(record => isShellMutation(record, watchDialogs))
}
