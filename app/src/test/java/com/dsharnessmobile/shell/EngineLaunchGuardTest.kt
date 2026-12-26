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
