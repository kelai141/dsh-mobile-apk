package com.dsharnessmobile.shell

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EngineLaunchGuardTest {
  private val lock = Any()
  private val starting = AtomicBoolean()
  private val refreshing = AtomicBoolean()
  private fun launch(block: () -> EngineStartOutcome) =
    runSingleEngineLaunch(lock, starting, refreshing, block)

  @Test fun watchdogLaunchCannotConsumeADeferredRefresh() {
    var clock = 0L
    var owned = false
    val events = mutableListOf<String>()
    val wait = StartupSnapshotWait({ true }, 10L, 1L, { clock }, { clock += it })
    launch {
      assertTrue(starting.get())
      events += "watchdog"
      owned = true
      EngineStartOutcome.STARTED
    }
    fun replacement() = snapshotReplacementDecision(false, owned) { false }
    assertEquals(StartupRecovery.BUSY, replacement())
    assertTrue(wait.retry())
    assertEquals(StartupRecovery.READY, wait.recover { StartupRecovery.READY })
    assertEquals(AlreadyRunningSnapshotDecision.STOP_THEN_REFRESH, alreadyRunningSnapshotDecision(false))
    if (owned) { events += "stop"; owned = false }
    if (replacement() == StartupRecovery.READY) events += "swap"
    assertEquals(listOf("watchdog", "stop", "swap"), events)
    assertEquals(StartupRecovery.BLOCKED, snapshotReplacementDecision(true, true) { false })
    assertEquals(StartupRecovery.BLOCKED, snapshotReplacementDecision(false, false) { true })
  }

  @Test fun bothDeferralsReenterRecoveryBeforeASecondProbeOrLaunch() {
    val path = "src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt"
    val flow = listOf(java.io.File(path), java.io.File("app", path)).first { it.isFile }.readText()
      .substringAfter("private fun launchStartupWorker(").substringBefore("val pollBudgetMs")
    val loop = flow.indexOf("admission@ while")
    assertTrue(flow.indexOf("val snapshotWait = StartupSnapshotWait(") in 0 until loop)
    val recover = flow.indexOf("snapshotWait.recover { activity.engineManager.recoverInterruptedRefresh() }")
    assertTrue(recover in loop until flow.indexOf("activity.engineManager.probeAvailability()"))
    for (guard in listOf("!ok && activity.engineManager.lastRefreshDeferred",
      "startOutcome == EngineStartOutcome.DEFERRED_REFRESHING")) {
      val body = flow.substringAfter("if ($guard) {", "").substringBefore("}")
      assertTrue(body.contains("if (!snapshotWait.retry()) snapshotWaitExpired()"))
      assertTrue(body.contains("continue@admission"))
    }
  }

  @Test fun busyRecoveryAndLaunchShareOneDeadlineEvenAcrossSuccessfulRechecks() {
    var clock = 0L
    val waits = mutableListOf<Long>()
    val wait = StartupSnapshotWait({ true }, 5L, 2L, { clock }, { waits += it; clock += it })
    var attempts = 0
    assertEquals(StartupRecovery.READY, wait.recover {
      if (++attempts == 1) StartupRecovery.BUSY else StartupRecovery.READY
    })
    assertTrue(wait.retry())
    assertEquals(StartupRecovery.BUSY, wait.recover { attempts++; StartupRecovery.BUSY })
    assertFalse(wait.retry())
    assertEquals(3, attempts)
    assertEquals(listOf(2L, 2L, 1L), waits)
  }

  @Test fun obsoleteRecoveryAndObsoleteWakeCannotContinueOrRunASecondAttempt() {
    var current = true
    var attempts = 0
    val wait = StartupSnapshotWait({ current }, 5L, 1L, { 0L }, { current = false })
    assertEquals(StartupRecovery.BUSY, wait.recover { attempts++; StartupRecovery.BUSY })
    assertEquals(1, attempts)
    current = true
    assertEquals(StartupRecovery.BUSY, wait.recover { current = false; StartupRecovery.READY })
    assertFalse(wait.retry())
    current = true
    assertEquals(StartupRecovery.BLOCKED, wait.recover { StartupRecovery.BLOCKED })
    assertTrue(current)
  }

  @Test fun failedPreflightAndRefusedStartBothReleaseTheGuard() {
    assertTrue(runCatching { launch { error("probe failed") } }.isFailure)
    assertFalse(starting.get())
    assertEquals(EngineStartOutcome.REFUSED, launch { EngineStartOutcome.REFUSED })
    assertFalse(starting.get())
    refreshing.set(true)
    assertEquals(EngineStartOutcome.DEFERRED_REFRESHING, launch { error("live tree in use") })
    assertFalse(starting.get())
  }

  @Test fun anotherManagerCannotReleaseAnInFlightLaunch() {
    val entered = CountDownLatch(1)
    val resume = CountDownLatch(1)
    val result = AtomicReference<EngineStartOutcome>()
    val owner = Thread {
      result.set(launch {
        entered.countDown()
        check(resume.await(5, TimeUnit.SECONDS))
        EngineStartOutcome.REFUSED
      })
    }
    owner.start()
    try {
      assertTrue(entered.await(5, TimeUnit.SECONDS))
      repeat(2) {
        assertEquals(EngineStartOutcome.STARTED, launch { error("duplicate spawn") })
        assertTrue(starting.get())
      }
    } finally {
      resume.countDown()
      owner.join(5_000)
    }
    assertEquals(EngineStartOutcome.REFUSED, result.get())
    assertFalse(starting.get())
  }
}
