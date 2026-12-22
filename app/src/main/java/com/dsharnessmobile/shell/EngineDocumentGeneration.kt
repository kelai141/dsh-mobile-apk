package com.dsharnessmobile.shell

/** UI-thread ledger for this WebView only. A listener port is not a document identity. */
internal class EngineDocumentGeneration {
  private var lastNavigation = 0L

  fun needsRefresh(confirmed: Long): Boolean =
    lastNavigation > 0L && confirmed > 0L && confirmed != lastNavigation

  /** Call only when navigation was issued, not while a cookie or endpoint is pending. */
  fun navigated(generation: Long) {
    if (generation > 0L) lastNavigation = generation
  }
}
