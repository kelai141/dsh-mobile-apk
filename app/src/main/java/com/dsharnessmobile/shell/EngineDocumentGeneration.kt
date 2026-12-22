package com.dsharnessmobile.shell

/** UI-thread ledger for this WebView only. A listener port is not a document identity. */
internal class EngineDocumentGeneration {
  private var lastNavigation = 0L

  fun needsRefresh(confirmed: Long): Boolean =
    lastNavigation > 0L && confirmed > 0L && confirmed != lastNavigation

  fun matches(expected: Long, current: Long): Boolean = expected > 0 && expected == current

  /** Fragment links stay in the current document. pushState/replaceState have no navigation callback. */
  fun isFragmentNavigation(from: String?, to: String): Boolean =
    from != null && '#' in to && from.substringBefore('#') == to.substringBefore('#')

  /** Call only when navigation was issued, not while a cookie or endpoint is pending. */
  fun navigated(generation: Long) {
    if (generation > 0L) lastNavigation = generation
  }
}
