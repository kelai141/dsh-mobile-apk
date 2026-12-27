package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Test

class LegacyWebDocumentPresenceTest {
  @Test fun requiresCurrentOwnersForegroundVisibleCommittedDocument() {
    val previous = LegacyWebDocumentPresence()
    previous.presented = true
    previous.committed = true
    val page = LegacyWebDocumentPresence()
    assertEquals("document-unavailable", page.state(true, false))
    page.presented = true
    assertEquals("document-unavailable", page.state(true, false))
    page.committed = true
    assertEquals("foreground-document", page.state(true, false))
    assertEquals("background", page.state(false, false))
    assertEquals("document-unavailable", page.state(true, true))
    page.presented = false
    assertEquals("document-unavailable", page.state(true, false))
    page.presented = true
    page.committed = false // navigation; an old Activity committing cannot change it
    previous.committed = true
    assertEquals("document-unavailable", page.state(true, false))
  }
}
