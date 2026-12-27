package com.dsharnessmobile.shell

/** Per-Activity observation; the socket reads one immutable snapshot, the UI thread alone writes it. */
internal class LegacyWebDocumentPresence {
  private enum class Phase { AWAITING_START, LOADING, COMMITTED }
  private data class Frame(val phase: Phase, val presented: Boolean, val token: Any = Any())
  @Volatile private var frame = Frame(Phase.AWAITING_START, false)

  var presented: Boolean
    get() = frame.presented
    set(value) { if (frame.presented != value) frame = Frame(frame.phase, value) }

  // A native request revokes authority before WebView can asynchronously deliver onPageStarted.
  // An old commit arriving in this interval cannot re-open the previous document.
  fun navigationRequested() { frame = Frame(Phase.AWAITING_START, frame.presented) }
  fun navigationStarted() { frame = Frame(Phase.LOADING, frame.presented) }
  fun committed(trusted: Boolean) {
    if (frame.phase == Phase.LOADING && trusted) frame = Frame(Phase.COMMITTED, frame.presented)
  }

  /** Existing content may be usable on resume, but work queued before a pause must not resume with it. */
  fun invalidatePendingCalls() { frame = Frame(frame.phase, frame.presented) }

  fun ticket(foreground: Boolean, unavailable: Boolean): Any? =
    frame.let { if (foreground && !unavailable && it.presented && it.phase == Phase.COMMITTED) it.token else null }

  fun state(foreground: Boolean, unavailable: Boolean): String = when {
    unavailable -> "document-unavailable"
    !foreground -> "background"
    ticket(foreground, unavailable) == null -> "document-unavailable"
    else -> "foreground-document"
  }
}
