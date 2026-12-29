package com.dsharnessmobile.shell.nativecontrol

/**
 * A managed insertion has one text permit. Android may put the caret at the end
 * after ACTION_SET_TEXT, so a single separate revalidation can restore only the
 * caret on the same node. Neither authorization can be replayed.
 */
internal class FocusedEditPermit(
  private val write: () -> Boolean,
  private val revalidate: () -> Boolean,
) : () -> Boolean {
  private enum class Stage { CHECK_TEXT, WRITE_TEXT, CHECK_CARET, WRITE_CARET, CLOSED }
  private var stage = Stage.CHECK_TEXT

  @Synchronized private fun advance(from: Stage, next: Stage, check: () -> Boolean): Boolean {
    if (stage != from) return false
    stage = Stage.CLOSED
    if (!check()) return false
    stage = next
    return true
  }

  override fun invoke() = advance(Stage.CHECK_TEXT, Stage.WRITE_TEXT, write)
  fun confirmText() = advance(Stage.WRITE_TEXT, Stage.CHECK_CARET, revalidate)
  fun caret() = advance(Stage.CHECK_CARET, Stage.WRITE_CARET, revalidate)
  fun confirmCaret() = advance(Stage.WRITE_CARET, Stage.CLOSED, revalidate)
  @Synchronized fun close() { stage = Stage.CLOSED }
}

/** No editor contents leave the Android process that owns the node. */
internal object FocusedTextEdit {
  data class Selection(val text: String, val start: Int, val end: Int, val canSelect: Boolean)
  data class Result(val code: String, val executed: String)

  private fun String.boundary(index: Int) = index in 0..length &&
    !(index in 1 until length && this[index - 1].isHighSurrogate() && this[index].isLowSurrogate())

  // read() re-resolves the input focus on the same display and requires the
  // original window and node identity each time. A missing selection is not EOF.
  fun insert(
    text: String,
    read: () -> Selection?,
    authorize: () -> Boolean,
    confirmText: () -> Boolean,
    write: (String) -> Boolean,
    authorizeCaret: () -> Boolean,
    confirmCaret: () -> Boolean,
    select: (Int) -> Boolean,
  ): Result {
    fun no(code: String) = Result(code, "no")
    fun unknown() = Result("focused-set-text-unconfirmed", "unknown")
    var dispatched = false
    try {
      if (text.isEmpty() || text.toByteArray().size > 8192) return no("invalid-text")
      val first = read() ?: return no("focused-editor-unavailable")
      val from = minOf(first.start, first.end)
      val to = maxOf(first.start, first.end)
      if (!first.text.boundary(from) || !first.text.boundary(to) || (to < first.text.length && !first.canSelect))
        return no("focused-selection-unavailable")
      val value = first.text.replaceRange(from, to, text)
      if (value.toByteArray().size > 8192) return no("invalid-text")
      val caret = from + text.length
      if (!authorize()) return no("authorize-denied")
      if (read() != first) return no("focused-editor-changed")
      // Android focus reads cross Binder. A revocation or timeout during
      // either final refresh must stop the action before performAction.
      if (!confirmText()) return no("authorize-denied")
      dispatched = true
      if (!write(value)) return unknown()
      val after = read() ?: return unknown()
      if (after.text != value) return unknown()
      if (after.start != caret || after.end != caret) {
        // Only correct Android's default move to the end. A different selection
        // can mean the user has already moved it; never overwrite that change.
        if (after.start != value.length || after.end != value.length || !after.canSelect ||
          !authorizeCaret() || read() != after || !confirmCaret() || !select(caret)) return unknown()
        val confirmed = read() ?: return unknown()
        if (confirmed.text != value || confirmed.start != caret || confirmed.end != caret) return unknown()
      }
      return Result("focused-set-text-confirmed", "yes")
    } catch (_: Exception) {
      return if (dispatched) unknown() else no("focused-editor-unavailable")
    }
  }
}
