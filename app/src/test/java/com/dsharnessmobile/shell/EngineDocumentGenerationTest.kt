package com.dsharnessmobile.shell

import java.io.File
import org.junit.Assert.*
import org.junit.Test

class EngineDocumentGenerationTest {
  @Test fun sameOriginRebindIsWiredToNavigationNotToEveryForegroundOrTcpReconnect() {
    fun source(name: String) = listOf("src/main/java", "app/src/main/java")
      .map { File(it, "com/dsharnessmobile/shell/$name.kt") }.first { it.isFile }.readText()
    val main = source("MainActivity")
    val show = main.substringAfter("internal fun showWeb(confirmed: Long)").substringBefore("guideRenderer.showWeb()")
    val rebind = show.substringAfter("else if (engineDocument.needsRefresh(confirmed)")
    assertNotEquals(show, rebind)
    assertTrue(show.indexOf("if (!pageUiActive)") in 0 until show.indexOf("engineDocument.needsRefresh("))
    assertTrue(rebind.indexOf("engineDocument.matches(confirmed, EngineEndpoint.confirmedGeneration)") in 0 until rebind.indexOf("webView.reload()"))
    assertTrue(rebind.indexOf("webView.reload()") in 0 until rebind.indexOf("engineDocument.navigated(confirmed)"))
    assertFalse(rebind.contains("clearCache"))
    assertFalse(show.contains("val confirmed = EngineEndpoint.confirmedGeneration"))
    val probe = source("EngineStartFlow").substringAfter("if (httpAlive) {").substringBefore("} else if (activity.enginePageFailed")
    assertTrue(probe.contains("activity.showWeb(probedEngine)"))
    val nav = main.substringAfter("val targetEngine = EngineEndpoint.confirmedGeneration").substringBefore("downloadSaver.openInExternalBrowser")
    assertTrue(nav.indexOf("!request.isForMainFrame") in 0 until nav.indexOf("view.loadUrl(url)"))
    assertTrue(nav.indexOf("isFragmentNavigation(view.url, url)") in 0 until nav.indexOf("view.loadUrl(url)"))
    assertTrue(nav.indexOf("view.loadUrl(url)") in 0 until nav.indexOf("engineDocument.navigated(targetEngine)"))
    val callback = main.substringAfter("fun navigate() {").substringBefore("} catch (e: Exception)")
    val dispatch = callback.indexOf("webView.reload()")
    assertTrue(callback.indexOf("mayDispatch(ticket, generation)") in 0 until dispatch)
    assertTrue(dispatch in 0 until callback.indexOf("enginePageFailed = false"))
    assertTrue(dispatch in 0 until callback.indexOf("showTestNotification("))
    assertFalse(main.substringAfter("onReloadWebUI = {").substringBefore("onOpenConsole").contains("showTestNotification("))
  }

  @Test fun staleHttpSampleNeverMarksTheReplacementReady() {
    val page = EngineDocumentGeneration()
    page.navigated(10)
    for (observed in listOf(0L, 10L, 11L)) assertFalse(page.matches(observed, 12L))
    assertTrue(page.needsRefresh(12))
    assertTrue(page.matches(12, 12))
    page.navigated(12)
    assertFalse(page.needsRefresh(12))
  }

  @Test fun mainFrameNavigationCountsButFragmentAndFocusAreNotDocumentChanges() {
    val page = EngineDocumentGeneration()
    val url = "http://127.0.0.1:4145/session/a"
    page.navigated(8)
    for (hash in listOf("#tools", "#details")) {
      assertTrue(page.isFragmentNavigation(url + "#overview", url + hash))
      assertTrue(page.needsRefresh(9)) // old document, even at its new scroll position
    }
    assertFalse(page.isFragmentNavigation(url, url + "?tab=tool#tools"))
    assertFalse(page.isFragmentNavigation(url, url))
    page.navigated(9) // actual main-frame loadUrl before the next HTTP tick
    repeat(3) { assertFalse(page.needsRefresh(9)) }
  }

  @Test fun delayedCookieRaceOnlyDispatchesAndNotifiesForNewConfirmedEngine() {
    val workers = java.util.ArrayDeque<Runnable>()
    val main = java.util.ArrayDeque<Runnable>()
    val cookies = EngineCookieInjection({}, workers::addLast, main::addLast)
    val page = EngineDocumentGeneration().apply { navigated(1) }
    val recovery = ForegroundPageRecoveryPolicy().apply { resume(); userReloadRequested() }
    val actual = mutableListOf<Long>()
    var errorPage = true
    var notices = 0
    var engine = 2L
    fun queue() {
      val t = recovery.prepareReload(engine) ?: return
      cookies.injectThen("test-cookie") {
        val ready = recovery.mayDispatch(t, engine)
        if (ready) {
          actual.add(t.engineGeneration)
          page.navigated(t.engineGeneration)
          errorPage = false
          notices++
        }
        recovery.finishReload(t, ready)
      }
    }
    queue(); queue()
    assertEquals(1, workers.size)
    workers.removeFirst().run()
    engine = 0
    main.removeFirst().run()
    assertTrue(errorPage); assertEquals(0, notices); assertTrue(recovery.reloadPending)
    engine = 3; queue()
    workers.removeFirst().run(); main.removeFirst().run()
    assertEquals(listOf(3L), actual); assertEquals(1, notices); assertFalse(errorPage)
    assertFalse(page.needsRefresh(3)); assertFalse(recovery.reloadPending)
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
