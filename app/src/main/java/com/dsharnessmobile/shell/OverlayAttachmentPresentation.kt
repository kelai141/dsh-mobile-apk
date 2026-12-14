package com.dsharnessmobile.shell

// The first host call wakes the hidden consumer and returns the previous GET's cached state.
internal fun overlayReceiptDelay(attempt: Int): Long = when (attempt) {
  0 -> 0L
  1 -> 250L
  2 -> 500L
  3 -> 1000L
  4 -> 2000L
  else -> 5000L
}

/** Both inputs belong to the same session. Only the visual placeholder is replaced.
 * FileIncoming stages a unique basename which becomes the draft File.name. Never merge
 * real drafts or use this match as a receipt or permission to send. */
internal fun overlayPlaceholders(
  drafts: List<OverlayPageHost.PageAttachment>,
  requests: List<OverlayAttachmentBus.Receipt>,
): List<OverlayAttachmentBus.Receipt> {
  val remaining = drafts.toMutableList()
  return requests.filter { request ->
    if (request.error != "attachment-pending" || request.path.isBlank()) return@filter false
    val name = request.path.substringAfterLast('/')
    val index = remaining.indexOfFirst { it.name == name && it.id.isNotBlank() && it.id !in request.existingDraftIds }
    if (index >= 0) remaining.removeAt(index)
    index < 0
  }
}
