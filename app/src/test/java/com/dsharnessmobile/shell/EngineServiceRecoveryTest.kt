package com.dsharnessmobile.shell

import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class EngineServiceRecoveryTest {
  @Before fun before() = WatchdogV2.reset()
  @After fun after() = WatchdogV2.reset()

  private fun plan(
    state: WatchdogV2.ProbeState,
    units: Int = 1,
    userRequest: Boolean = false,
    owned: Boolean = true,
    generation: String? = null,
  ) = WatchdogV2.planTick(
    state = state, now = 200_000, nextRestartAllowedAt = 0, engineReady = true,
    engineProcessAlive = state != WatchdogV2.ProbeState.DEAD, bootAgeMs = 150_000,
    restartDeadConfirmations = 2, logSignature = null, logTail = "", portOwnedByApp = owned,
    slowProbe = state == WatchdogV2.ProbeState.DEGRADED_HTTP,
    feedProbe = {}, consumeMarkers = {}, refreshWake = {}, undoReady = { false },
    units = units, userRequestedSlowRestart = userRequest, sampleGeneration = generation,
  )

  @Test fun slowTimeoutOpensAnExplicitChoiceAndOnlyOccasionallyExtendsTheProbe() {
    val slow = WatchdogV2.ProbeState.DEGRADED_HTTP
    repeat(17) { assertFalse(plan(slow).force) }
    assertEquals(WatchdogV2.TickAction.REVIEW, plan(slow).action)
    assertTrue(WatchdogV2.tripped())
    assertEquals(5_000, WatchdogV2.probeTimeoutMs(90_000, timedOut = true))
    assertEquals(2_500, WatchdogV2.probeTimeoutMs(149_999, timedOut = true))
    assertEquals(5_000, WatchdogV2.probeTimeoutMs(150_000, timedOut = true))
    repeat(6) { assertEquals(WatchdogV2.TickAction.REVIEW, plan(slow).action) }
    assertEquals(WatchdogV2.TickAction.HOLD, plan(slow, userRequest = true, owned = false).action)
    val explicit = plan(slow, userRequest = true)
    assertEquals(WatchdogV2.TickAction.RESTART, explicit.action)
    assertTrue(explicit.force)
    assertEquals(WatchdogV2.TickAction.IDLE, plan(WatchdogV2.ProbeState.HEALTHY, userRequest = true).action)
    assertEquals(2_500, WatchdogV2.probeTimeoutMs(300_000, timedOut = true))
    assertFalse(plan(slow, userRequest = true).force)
  }

  @Test fun staleNotificationCannotRestartAReplacementOrASubsequentlyHealthyChild() {
    val alert = SlowEngineAlert()
    val stale = alert.update("old")
    alert.request(stale)
    assertFalse(alert.takeRequest("new"))
    val current = alert.update("new")
    alert.request(stale)
    assertFalse(alert.takeRequest("new"))
    alert.request(current)
    assertTrue(alert.takeRequest("new"))
    assertFalse(alert.takeRequest("new"))
    alert.request(current)
    assertNull(alert.update(null))
    alert.update("new")
    alert.request(current)
    assertFalse(alert.takeRequest("new"))
  }

  @Test fun aSingleDeadObservationNeverSpendsTwoConfirmations() {
    for (gap in listOf(5_000L, 20_000L, 25_000L, 25_001L, 300_000L)) {
      plan(WatchdogV2.ProbeState.HEALTHY)
      val units = WatchdogV2.tickAccounting(gap).units
      assertEquals(WatchdogV2.TickAction.HOLD, plan(WatchdogV2.ProbeState.DEAD, units).action)
      assertEquals(1, WatchdogV2.consecutiveDeadSamples)
      assertEquals(units, WatchdogV2.consecutiveFailures)
      assertEquals(WatchdogV2.TickAction.RESTART, plan(WatchdogV2.ProbeState.DEAD).action)
    }
  }

  @Test fun readySignalsDuringAndAfterExtractionInstallOnlyOneWatchdog() {
    val startup = ServiceStartupRequests()
    assertTrue(startup.request())
    assertFalse(startup.unavailable())
    assertTrue(startup.request())
    repeat(20) { assertFalse(startup.request()) }
    assertTrue(startup.unavailable())
    assertFalse(startup.request())
    startup.installed()
    repeat(20) { assertFalse(startup.request()) }
    assertFalse(startup.unavailable())
  }

  @Test fun aReplacementNeedsItsOwnDeathSamplesButCannotResetCrashLoopBackoff() {
    val dead = WatchdogV2.ProbeState.DEAD
    assertEquals(WatchdogV2.TickAction.HOLD, plan(dead, units = 4, generation = "first").action)
    assertEquals(WatchdogV2.TickAction.RESTART, plan(dead, generation = "first").action)
    val backoff = WatchdogV2.nextDelayMs()
    assertEquals(WatchdogV2.TickAction.HOLD, plan(dead, units = 4, generation = "replacement").action)
    assertEquals(1, WatchdogV2.consecutiveDeadSamples)
    assertEquals(9, WatchdogV2.consecutiveFailures)
    assertTrue(WatchdogV2.nextDelayMs() >= backoff)
    assertEquals(WatchdogV2.TickAction.RESTART, plan(dead, generation = "replacement").action)
    assertEquals(WatchdogV2.TickAction.HOLD, plan(dead, generation = "another").action)
    assertEquals(WatchdogV2.TickAction.HOLD, plan(dead, generation = "another").action)
    assertEquals(2, WatchdogV2.consecutiveDeadSamples)
    assertTrue(WatchdogV2.tripped())
  }

  @Test fun blockedNotificationDrainCannotGrowAQueueOrStarveTheOtherWorker() {
    val queue = WatchdogWorkQueue()
    val entered = CountDownLatch(1)
    val other = CountDownLatch(1)
    val cancelled = CountDownLatch(1)
    try {
      assertTrue(queue.submit(WatchdogJob.NOTIFY) {
        entered.countDown()
        try { CountDownLatch(1).await(5, TimeUnit.SECONDS) }
        catch (_: InterruptedException) { cancelled.countDown() }
      })
      assertTrue(entered.await(5, TimeUnit.SECONDS))
      repeat(100) { assertFalse(queue.submit(WatchdogJob.NOTIFY) { error("duplicate") }) }
      assertTrue(queue.submit(WatchdogJob.LINUX) { other.countDown() })
      assertTrue(other.await(5, TimeUnit.SECONDS))
    } finally { queue.close() }
    assertTrue(cancelled.await(5, TimeUnit.SECONDS))
    assertFalse(queue.submit(WatchdogJob.LINUX) { error("retired epoch") })
  }

  @Test fun notificationTickSerializesBothReadersAndCoalescesOverlappingTicks() {
    val queue = WatchdogWorkQueue()
    val started = CountDownLatch(1)
    val resume = CountDownLatch(1)
    val finished = CountDownLatch(1)
    val events = java.util.concurrent.ConcurrentLinkedQueue<String>()
    val caller = Thread.currentThread()
    fun tick() = queue.submit(WatchdogJob.NOTIFY) {
      drainWatchdogNotifications(
        drain = {
          events.add(if (Thread.currentThread() === caller) "caller" else "draining")
          started.countDown()
          if (resume.await(5, TimeUnit.SECONDS)) events.add("new-channel-active")
        },
        allowMarkers = { true },
        consumeMarkers = {
          events.add("markers")
          if ("new-channel-active" !in events) events.add("duplicate-fallback")
          finished.countDown()
        },
      )
    }
    try {
      assertTrue(tick())
      assertTrue(started.await(5, TimeUnit.SECONDS))
      repeat(100) { assertFalse(tick()) }
      assertEquals(listOf("draining"), events.toList())
      resume.countDown()
      assertTrue(finished.await(5, TimeUnit.SECONDS))
      assertEquals(listOf("draining", "new-channel-active", "markers"), events.toList())
    } finally {
      resume.countDown()
      queue.close()
    }
  }

  @Test fun retiringDuringDrainSkipsMarkersButAnOldEngineStillGetsFallback() {
    for (retire in listOf(true, false)) {
      var current = true
      var markers = 0
      drainWatchdogNotifications(
        drain = { current = !retire },
        allowMarkers = { current },
        consumeMarkers = { markers++ },
      )
      assertEquals(if (retire) 0 else 1, markers)
    }
  }

  @Test fun serviceOnlyStartupBindsAuthBeforeAnyWorkerAndForegroundCanRearmIt() {
    fun source(name: String): String {
      val path = "src/main/java/com/dsharnessmobile/shell/$name.kt"
      return listOf(File(path), File("app", path)).first { it.isFile }.readText()
    }
    val service = source("EngineService")
    val auth = service.indexOf("EngineAuth.initContext(applicationContext)")
    assertTrue(service.indexOf("startForeground(NOTIFICATION_ID") in 0 until auth)
    assertTrue(auth in 0 until service.indexOf("NotifyStore.start(this)"))
    assertTrue(service.contains("epoch.slowAlert.takeRequest(child)"))
    assertTrue(service.contains("sampleGeneration = generation,"))
    assertTrue(service.contains("generation == EngineManager.sharedEngineInstanceToken"))
    assertTrue(service.contains("PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_CANCEL_CURRENT"))
    assertTrue(source("EngineStartFlow").substringAfter("fun startEngineService()").contains("it.requestWatchdog()"))
  }
}
