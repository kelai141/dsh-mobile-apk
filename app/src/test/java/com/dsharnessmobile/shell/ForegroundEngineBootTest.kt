package com.dsharnessmobile.shell

import java.net.ServerSocket
import java.net.InetAddress
import kotlin.concurrent.thread
import java.io.File
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import org.junit.Assert.*
import org.junit.Test

class ForegroundEngineBootTest {
  private class Boot {
    var ms = 0L
    var current = true
    var liveToken: String? = "first"
    var mayContinue = true
    val slowMessages = mutableListOf<Long>()
    fun run(probe: () -> Boolean) = awaitForegroundEngineBoot(90_000, 500, { ms }, { ms += it },
      { current }, { mayContinue }, { liveToken }, probe, { elapsed, late -> if (late) slowMessages += elapsed })
  }

  @Test fun lateOwnedLoopbackHttpIsRequiredBeforeReady() {
    val b = Boot()
    val server = ServerSocket(0, 2, InetAddress.getByName("127.0.0.1"))
    val worker = thread(isDaemon = true) {
      for (status in listOf("503 Service Unavailable", "200 OK")) server.accept().use { socket ->
        socket.soTimeout = 1000
        val reader = socket.getInputStream().bufferedReader()
        while (!reader.readLine().isNullOrEmpty()) { /* consume headers */ }
        socket.getOutputStream().write("HTTP/1.1 $status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
      }
    }
    try {
      val url = URL("http://127.0.0.1:" + server.localPort + "/")
      val statuses = mutableListOf<Int>()
      val result = b.run {
        // The child exists for the entire observation, long before it reports its bound port.
        if (b.ms < 95_000) false else {
          val conn = url.openConnection(Proxy.NO_PROXY) as HttpURLConnection
          try {
            conn.connectTimeout = 1000; conn.readTimeout = 1000
            val status = conn.responseCode
            statuses += status
            isReadyEngineHttp(status)
          } finally { conn.disconnect() }
        }
      }
      assertEquals(ForegroundBootResult.READY, result)
      assertEquals(listOf(503, 200), statuses)
      assertEquals(95_500L, b.ms)
      assertEquals(listOf(90_000L), b.slowMessages)
    } finally { server.close(); worker.join(2000) }
  }

  @Test fun liveButHungChildHasFiniteGrace() {
    val b = Boot()
    assertEquals(ForegroundBootResult.TIMEOUT, b.run { false })
    assertEquals(120_000L, b.ms)
    assertEquals(listOf(90_000L), b.slowMessages)
  }
  @Test fun anHttpReplyAfterTheHardDeadlineDoesNotAuthorizeReadiness() {
    val b = Boot()
    assertEquals(ForegroundBootResult.TIMEOUT, b.run {
      if (b.ms < 119_500L) false else { b.ms += 800L; true }
    })
    assertEquals(120_300L, b.ms)
  }
  @Test fun anotherOrUnknownChildHasNoGrace() {
    val b = Boot(); b.liveToken = null
    assertEquals(ForegroundBootResult.TIMEOUT, b.run { false })
    assertEquals(90_000L, b.ms)
    assertTrue(b.slowMessages.isEmpty())
  }
  @Test fun replacedChildCannotInheritGrace() {
    val b = Boot()
    assertEquals(ForegroundBootResult.TIMEOUT, b.run { if (b.ms == 91_000L) b.liveToken = "replacement"; false })
    assertEquals(91_500L, b.ms)
  }
  @Test fun serviceOwnedChildCanPublishAfterThePollStarts() {
    val b = Boot(); b.liveToken = null
    assertEquals(ForegroundBootResult.READY, b.run {
      if (b.ms == 87_500L) b.liveToken = "service-child"
      b.ms == 95_500L
    })
    assertEquals(95_500L, b.ms)
    assertEquals(listOf(90_000L), b.slowMessages)
  }
  @Test fun childPublishedInTheFinalStandardPollCanUseGrace() {
    val b = Boot(); b.liveToken = null
    assertEquals(ForegroundBootResult.READY, b.run {
      if (b.ms == 89_500L) b.liveToken = "service-child"
      b.ms == 95_500L
    })
    assertEquals(95_500L, b.ms)
  }
  @Test fun deadOrReplacedChildCannotCompleteAnInFlightGraceProbe() {
    for (after in listOf(null, "replacement")) {
      val b = Boot()
      assertEquals(ForegroundBootResult.TIMEOUT, b.run {
        if (b.ms < 95_500L) false else { b.liveToken = after; true }
      })
      assertEquals(95_500L, b.ms)
    }
  }
  @Test fun noOwnedChildAtTheGraceBoundaryMeansTimeout() {
    val b = Boot(); b.liveToken = null
    assertEquals(ForegroundBootResult.TIMEOUT, b.run { b.ms > 90_000L })
    assertEquals(90_000L, b.ms)
  }
  @Test fun deathDoesNotSpendTheBudgetAndStaleFlowCannotPublish() {
    val b = Boot(); b.mayContinue = false
    assertEquals(ForegroundBootResult.DEAD, b.run { false })
    assertEquals(0L, b.ms)
    assertEquals(ForegroundBootResult.OBSOLETE, Boot().let { s -> s.run { s.current = false; true } })
  }
  @Test fun nonReadyHttpIsNeverTreatedAsStartupSuccess() {
    listOf(-1, 0, 204, 301, 401, 403, 500).forEach { assertFalse(isReadyEngineHttp(it)) }
    listOf(200, 303).forEach { assertTrue(isReadyEngineHttp(it)) }
  }
  @Test fun foregroundReentryJoinsRealProbeWithoutRespawnPurgeOrEarlyNavigation() {
    val path = "src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt"
    val src = listOf(File("app", path), File(path)).first { it.isFile }.readText()
      .lineSequence().filterNot { it.trimStart().startsWith("//") }.joinToString("\n")
    val attach = src.substringAfter("if (engineAlreadyRunning) {").substringBefore("if (!isCurrentEngineFlow(generation)) return@Thread")
    assertFalse(attach.contains("markFirstHttp(")); assertFalse(attach.contains("markListen(")); assertFalse(attach.contains("showWeb("))
    assertTrue(attach.contains("OBSERVE_FRESH -> observeExisting = true"))
    val common = src.substringAfter("val startOutcome = if (observeExisting) EngineStartOutcome.STARTED else activity.engineManager.startEngine()")
    val ordered = listOf("awaitForegroundEngineBoot(", "val before = EngineEndpoint.confirmedGeneration",
      "EngineProbe.check()", "before != EngineEndpoint.confirmedGeneration", "isReadyEngineHttp(",
      "poll == ForegroundBootResult.READY", "if (booted)", "markFirstHttp(", "activity.showWeb(readyEngine, readyOwner)")
    var at = -1
    ordered.forEach { key -> val next = common.indexOf(key, at + 1); assertTrue("Missing or out of order: " + key, next > at); at = next }
    assertTrue(src.contains("!activity.engineManager.trackedChildAlive() && CompileCachePolicy.shouldPurgeOnRetry"))
  }

  @Test fun onlyAColdStartFlushesFilesAfterReadinessWithoutChangingTheExistingQueue() {
    val flow = shellSource("EngineStartFlow.kt")
    val probe = flow.substringAfter("probeReady = probeReady@{").substringBefore("progress = {")
    assertFalse(probe.contains("FileIncoming"))
    val ready = flow.substringAfter("if (booted) {").substringBefore("} else {")
    val show = ready.indexOf("activity.showWeb(readyEngine, readyOwner)")
    val flush = ready.indexOf("FileIncoming.flushPendingAsync(activity)")
    val cold = ready.indexOf("if (!observeExisting) {")
    assertTrue(ready.indexOf("markFirstHttp(") in 0 until show)
    assertTrue(show in 0 until cold)
    assertTrue(cold in 0 until flush)
    assertTrue(ready.substring(cold, flush).contains("isCurrentEngineFlow(generation)"))
    assertFalse(ready.contains("FileIncoming.flushPending("))
    val files = shellSource("FileIncoming.kt")
    assertTrue(files.substringAfter("fun flushPendingAsync(context: Context)").substringBefore("\n  }")
      .contains("retryDelivery("))
    assertTrue(shellSource("EngineService.kt").contains("FileIncoming.cleanupTmpAsync(this)"))
    assertFalse(files.contains("flushAfterEngineReady"))
  }

  @Test fun graceReadsOnlyTheCurrentLiveSharedHandleAndToken() {
    val flow = shellSource("EngineStartFlow.kt")
    assertTrue(flow.contains("liveChildToken = { EngineManager.liveOwnedBootToken() }"))
    val manager = shellSource("EngineManager.kt")
    val helper = manager.substringAfter("internal fun liveOwnedBootToken()").substringBefore("private const val STOP_LEDGER_NAME")
    assertTrue(helper.contains("val child = sharedEngineProcess ?: return null"))
    assertTrue(helper.contains("child.isAlive && child === sharedEngineProcess && token == sharedEngineInstanceToken"))
    assertFalse(helper.contains("portReachable"))
  }

  @Test fun oldWatchdogCanForceAtNinetySecondsButOnlyActiveSameChildIsProtected() {
    WatchdogV2.reset()
    try {
      fun tick(age: Long, live: Boolean = true, observed: () -> Boolean = { false }) = WatchdogV2.planTick(
        state = WatchdogV2.ProbeState.DEAD, now = age, nextRestartAllowedAt = 0L,
        engineReady = true, engineProcessAlive = live, bootAgeMs = age, restartDeadConfirmations = 2,
        portOwnedByApp = live, slowProbe = false, feedProbe = {}, consumeMarkers = {}, refreshWake = {},
        undoReady = { false }, logSignature = null, logTail = "", observedBoot = observed,
      )
      // engineReady in this caller means only that the runtime's node exists.
      assertEquals(WatchdogV2.TickAction.HOLD, tick(85_000L).action)
      val atOldLimit = tick(90_000L)
      assertEquals(WatchdogV2.TickAction.RESTART, atOldLimit.action)
      assertTrue(atOldLimit.force)
      val window = ForegroundBootWatchdogWindow()
      val owner = Any()
      var current = true
      assertFalse(window.holds("child", 90_000L))
      window.observe(owner, "child", 240_000L, 120_000L) { current }
      assertTrue(window.holds("child", 90_000L))
      // Do not silently exhaust the circuit while an eligible restart is being deferred.
      val priorCount = WatchdogV2.effectiveFailureCount()
      for (at in 95_000L..119_999L step 5_000L) {
        assertEquals(WatchdogV2.TickAction.HOLD, tick(at, observed = { window.holds("child", at) }).action)
        assertEquals(priorCount, WatchdogV2.effectiveFailureCount())
      }
      assertEquals(WatchdogV2.TickAction.RESTART, tick(120_000L, observed = { window.holds("child", 120_000L) }).action)
      assertTrue(window.holds("child", 119_999L))
      assertFalse(window.holds("child", 120_000L))
      assertFalse(window.holds("replacement", 95_000L))
      assertFalse(window.holds(null, 95_000L))
      val deathPlan = tick(95_000L, live = false)
      assertEquals(WatchdogV2.TickAction.RESTART, deathPlan.action)
      assertFalse(deathPlan.force)
      current = false
      assertFalse(window.holds("child", 95_000L))
      window.observe(owner, "child", 96_000L, 120_000L) { true }
      assertFalse(window.holds("child", 96_000L))
      val nextOwner = Any()
      window.observe(nextOwner, "child", 110_000L, 120_000L) { true }
      window.close(owner)
      assertTrue(window.holds("child", 97_000L))
      window.close(nextOwner)
      assertFalse(window.holds("child", 97_000L))
    } finally { WatchdogV2.reset() }
  }

  @Test fun actualWatchdogChecksProtectionBeforeDiagnosticsAndAgainAtReplacement() {
    val service = shellSource("EngineService.kt")
    val restart = service.substringAfter("WatchdogV2.TickAction.RESTART -> {")
    assertTrue(restart.contains("isEpochCurrent(epoch) && !EngineManager.watchdogBootObserved()"))
    val guard = restart.indexOf("if (!mayRestart()) return")
    assertTrue(guard in 0 until restart.indexOf("mirrorDiagnosticsToShared("))
    assertTrue(restart.contains("watchdogMayRestart = mayRestart"))
    val manager = shellSource("EngineManager.kt")
    val spawn = manager.substringAfter("fun startEngine(")
    assertTrue(spawn.substringBefore("AppLanguage.syncDshLocale").contains("!watchdogMayRestart()"))
    val replacing = spawn.substringAfter("if (!reapOlderGenerations(ownedLiveToken))").substringBefore("when (killExistingEngine())")
    assertTrue(replacing.contains("!watchdogMayRestart()"))
    assertTrue(manager.contains("spawnedAt + START_COOLDOWN_MS + SLOW_ENGINE_OBSERVATION_MS"))
    assertTrue(manager.contains("foregroundBootWatchdog.holds(liveOwnedBootToken()"))
    val probe = manager.substringAfter("fun onEngineProbe(").substringBefore("private fun rollbackToOld()")
    assertTrue(probe.indexOf("!watchdogBootObserved()") in 0 until probe.indexOf("if (rollbackToOld())"))
    val stop = manager.substringAfter("internal fun stopEngineBlocking(").substringBefore("private fun acquireStartGuardForStop")
    assertFalse(stop.contains("watchdogBootObserved"))
    val flow = shellSource("EngineStartFlow.kt")
    assertTrue(flow.contains("EngineManager.observeForegroundBoot(token, child, deadline)"))
    assertTrue(flow.contains("isCurrentEngineFlow(generation) && activity.pageUiActive"))
    assertTrue(flow.contains("EngineManager.closeForegroundBoot(token)"))
  }

  private fun shellSource(name: String): String {
    val path = "src/main/java/com/dsharnessmobile/shell/$name"
    return listOf(File("app", path), File(path)).first { it.isFile }.readText()
  }
}
