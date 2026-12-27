package com.dsharnessmobile.shell

import org.junit.Assert.*
import org.junit.Test

class LegacyWebDocumentPresenceTest {
  private fun LegacyWebDocumentPresence.ready() { presented = true; navigationStarted(); committed(true) }

  @Test fun requiresCurrentOwnersForegroundVisibleCommittedDocument() {
    val previous = LegacyWebDocumentPresence().apply { ready() }
    val page = LegacyWebDocumentPresence()
    assertEquals("document-unavailable", page.state(true, false))
    page.presented = true
    assertEquals("document-unavailable", page.state(true, false))
    page.navigationStarted(); page.committed(false)
    assertEquals("document-unavailable", page.state(true, false))
    page.committed(true)
    assertEquals("foreground-document", page.state(true, false))
    assertNotSame(previous.ticket(true, false), page.ticket(true, false))
    assertEquals("background", page.state(false, false))
    assertEquals("document-unavailable", page.state(true, true))
    val exposed = page.ticket(true, false)
    page.presented = false
    assertEquals("document-unavailable", page.state(true, false))
    page.presented = true
    assertNotSame(exposed, page.ticket(true, false))
    val resumed = page.ticket(true, false)
    page.invalidatePendingCalls()
    assertNotSame(resumed, page.ticket(true, false))
  }

  @Test fun oldVisualAndJavascriptCallbacksCannotCrossSameViewSameUrlReload() {
    val page = LegacyWebDocumentPresence().apply { ready() }
    val visualForA = page.ticket(true, false)
    val evaluationForA = page.ticket(true, false)
    assertNotNull(visualForA)
    assertSame(visualForA, evaluationForA)
    page.navigationRequested()
    assertNull(page.ticket(true, false))
    page.committed(true) // an old callback before onPageStarted cannot restore A
    assertNull(page.ticket(true, false))
    page.navigationStarted()
    assertNull(page.ticket(true, false))
    page.committed(true) // same Activity, WebView and URL; B now really is ready
    val current = page.ticket(true, false)
    assertNotNull(current)
    assertNotSame(visualForA, current)
    assertNotSame(evaluationForA, current)
    page.navigationStarted() // renderer-originated navigation with no native request
    assertNull(page.ticket(true, false))
    page.committed(true)
    assertNotSame(current, page.ticket(true, false))
  }

  @Test fun genuineSameDocumentHistoryRestoresFreshTicketButReloadOrAnotherTraverseNeverDoes() {
    val page = LegacyWebDocumentPresence().apply { ready() }
    val old = page.ticket(true, false)
    val proof = LegacyBackProof(0)
    page.historyRequested(proof)
    page.committed(true) // a late callback cannot accept history
    page.sameDocumentHistory(proof, false)
    page.sameDocumentHistory(LegacyBackProof(0), true)
    assertNull(page.ticket(true, false))
    page.invalidatePendingCalls() // pause/resume must not resurrect old calls
    page.sameDocumentHistory(proof, true)
    assertNotNull(page.ticket(true, false))
    assertNotSame(old, page.ticket(true, false))
    val replacement = LegacyBackProof(0)
    page.historyRequested(replacement)
    page.navigationStarted() // cross-document back or reload, possibly the exact same URL
    page.sameDocumentHistory(replacement, true)
    assertNull(page.ticket(true, false))
    page.committed(true)
    assertNotNull(page.ticket(true, false))
  }
}
