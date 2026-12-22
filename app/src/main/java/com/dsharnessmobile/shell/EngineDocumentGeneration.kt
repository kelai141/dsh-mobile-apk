package com.dsharnessmobile.shell

/** UI-thread ledger for this WebView only. A listener port is not a document identity. */
internal class EngineDocumentGeneration {
  private var lastNavigation = 0L
  private var bootstrapAttempt = 0L
  private var preparingBootstrap = false

  // UI-thread only: a generation change may discard the first cookie callback before
  // any loadUrl. Preserve the attempt until an actual navigation replaces it.
  fun startingBootstrap(generation: Long): Boolean {
    if (preparingBootstrap && bootstrapAttempt == generation) return false
    bootstrapAttempt = generation
    preparingBootstrap = true
    return true
  }
  fun bootstrapFinished(generation: Long) {
    if (bootstrapAttempt == generation) preparingBootstrap = false
  }
  fun needsBootstrapRetry(confirmed: Long): Boolean =
    bootstrapAttempt > 0 && confirmed > 0 && bootstrapAttempt != confirmed

  fun needsPresentation(confirmed: Long): Boolean =
    if (bootstrapAttempt > 0) needsBootstrapRetry(confirmed) else needsRefresh(confirmed)

  fun matchesOwner(expectedGeneration: Long, observedOwner: String?, liveOwner: String?, current: Long): Boolean =
    observedOwner != null && observedOwner == liveOwner && matches(expectedGeneration, current)

  fun needsRefresh(confirmed: Long): Boolean =
    lastNavigation > 0L && confirmed > 0L && confirmed != lastNavigation

  fun matches(expected: Long, current: Long): Boolean = expected > 0 && expected == current

  /** Fragment links stay in the current document. pushState/replaceState have no navigation callback. */
  fun isFragmentNavigation(from: String?, to: String): Boolean =
    from != null && '#' in to && from.substringBefore('#') == to.substringBefore('#')

  /** Call only when navigation was issued, not while a cookie or endpoint is pending. */
  fun navigated(generation: Long) {
    if (generation > 0L) {
      lastNavigation = generation
      bootstrapAttempt = 0L
      preparingBootstrap = false
    }
  }
}
