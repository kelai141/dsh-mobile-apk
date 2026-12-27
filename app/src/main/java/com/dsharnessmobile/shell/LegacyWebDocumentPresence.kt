package com.dsharnessmobile.shell

/** Per-Activity main-thread observations. Never retain a URL, DOM or reference to a View. */
internal class LegacyWebDocumentPresence {
  @Volatile var presented = false
  @Volatile var committed = false

  fun state(foreground: Boolean, unavailable: Boolean): String = when {
    unavailable -> "document-unavailable"
    !foreground -> "background"
    !presented || !committed -> "document-unavailable"
    else -> "foreground-document"
  }
}
