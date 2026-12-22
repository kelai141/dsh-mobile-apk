package com.dsharnessmobile.shell

import java.io.File
import org.junit.Assert.*
import org.junit.Test

class EngineDocumentGenerationTest {
  @Test fun sameOriginRebindIsWiredToNavigationNotToEveryForegroundOrTcpReconnect() {
    fun source(name: String) = listOf("src/main/java", "app/src/main/java")
      .map { File(it, "com/dsharnessmobile/shell/$name.kt") }.first { it.isFile }.readText()
    val show = source("MainActivity").substringAfter("internal fun showWeb()").substringBefore("guideRenderer.showWeb()")
    val rebind = show.substringAfter("else if (!enginePageFailed && engineDocument.needsRefresh(confirmed))")
    assertNotEquals(show, rebind)
    assertTrue(show.indexOf("if (!pageUiActive)") in 0 until show.indexOf("engineDocument.needsRefresh("))
    assertTrue(rebind.indexOf("webView.reload()") in 0 until rebind.indexOf("engineDocument.navigated(confirmed)"))
    assertFalse(rebind.contains("clearCache"))
    val probe = source("EngineStartFlow").substringAfter("if (httpAlive) {").substringBefore("activity.showWeb()")
    assertTrue(probe.contains("probedEngine == EngineEndpoint.confirmedGeneration"))
    assertTrue(probe.contains("activity.documentFromPreviousEngine(probedEngine)"))
  }

  @Test fun samePortThreeGenerationsEachRemountExactlyOnce() {
    val page = EngineDocumentGeneration()
    assertFalse(page.needsRefresh(101)) // first navigation uses the authenticated bootstrap
    page.navigated(101)
    val issued = mutableListOf<Long>()
    for (generation in listOf(101L, 0L, 202L, 202L, 0L, 303L, 303L)) {
      if (page.needsRefresh(generation)) {
        issued.add(generation)
        page.navigated(generation)
      }
    }
    assertEquals(listOf(202L, 303L), issued)
  }

  @Test fun deferredAndUnconfirmedObservationsDoNotConsumeNewGeneration() {
    val page = EngineDocumentGeneration()
    page.navigated(8)
    assertFalse(page.needsRefresh(0))
    page.navigated(0)
    assertTrue(page.needsRefresh(9)) // no navigation while backgrounded
    assertTrue(page.needsRefresh(10)) // superseded before resuming
    page.navigated(10)
    assertFalse(page.needsRefresh(10))
  }
}
