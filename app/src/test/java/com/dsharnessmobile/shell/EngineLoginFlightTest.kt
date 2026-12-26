package com.dsharnessmobile.shell

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EngineLoginFlightTest {
  @Test fun supersededWriterCannotRestoreRejectedPreferencesAfterAForcedRefresh() {
    val writes = EngineCookieWrites()
    val saved = mutableListOf<String>()
    val old = writes.begin()
    writes.invalidate { saved.add("clear") }
    writes.publish(old) { saved.add("rejected") }
    val newer = writes.begin()
    writes.publish(newer) { saved.add("fresh") }
    writes.publish(old) { saved.add("stale") }
    assertEquals(listOf("clear", "fresh"), saved)
  }

  @Test fun sharedExchangeHasIndependentWaitsAndSurvivesAnInterruptedFollower() {
    val flight = EngineLoginFlight(now = { System.nanoTime() / 1_000_000 })
    val calls = AtomicInteger()
    val writes = AtomicInteger()
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val joined = CountDownLatch(1)
    fun login(waitMs: Long, current: () -> Boolean = { true }) =
      flight.await(1, "local", current, waitMs, acquire = {
        calls.incrementAndGet()
        entered.countDown()
        check(release.await(5, TimeUnit.SECONDS))
        "result"
      }, publish = { writes.incrementAndGet() })
    val owner = AtomicReference<String?>()
    val waiter = AtomicReference<String?>()
    val first = Thread { owner.set(login(5_000)) }
    val second = Thread { waiter.set(login(5_000) { joined.countDown(); true }) }
    val interrupted = AtomicBoolean()
    val waiting = CountDownLatch(1)
    val third = Thread {
      val value = login(5_000) { waiting.countDown(); true }
      interrupted.set(value == null && Thread.currentThread().isInterrupted)
    }
    try {
      first.start()
      assertTrue(entered.await(5, TimeUnit.SECONDS))
      second.start()
      assertTrue(joined.await(5, TimeUnit.SECONDS))
      third.start()
      assertTrue(waiting.await(5, TimeUnit.SECONDS))
      third.interrupt()
      third.join(1_000)
      assertTrue(interrupted.get())
      assertNull(login(10))
      assertEquals(1, calls.get())
    } finally {
      release.countDown()
      first.join(5_000)
      second.join(5_000)
      third.join(5_000)
    }
    assertEquals("result", owner.get())
    assertEquals("result", waiter.get())
    assertEquals(1, writes.get())
  }

  @Test fun forcedRefreshDoesNotJoinTheResultAlreadyVisibleToARejectedRequest() {
    val flight = EngineLoginFlight(now = { 0L })
    val visible = CountDownLatch(1)
    val finish = CountDownLatch(1)
    val cache = AtomicReference<String?>()
    val first = Thread {
      flight.await(1, "local", { true }, acquire = { "first" }, publish = {
        cache.set(it)
        visible.countDown()
        finish.await(5, TimeUnit.SECONDS)
      })
    }
    try {
      first.start()
      assertTrue(visible.await(5, TimeUnit.SECONDS))
      assertEquals("first", cache.get())
      assertEquals("next", flight.await(1, "local", { true }, 1_000, { "next" }, cache::set, force = true))
    } finally {
      finish.countDown()
      first.join(5_000)
    }
    assertEquals("next", cache.get())
  }

  @Test fun changingGenerationDoesNotWaitForOrPublishTheOldResult() {
    val finished = CountDownLatch(2)
    val flight = EngineLoginFlight(now = { 0L }, executor = { task ->
      Thread { try { task.run() } finally { finished.countDown() } }.apply { isDaemon = true }.start()
    })
    val generation = AtomicLong(1)
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val staleWrite = AtomicBoolean()
    val oldResult = AtomicReference<String?>("not complete")
    val old = Thread {
      oldResult.set(flight.await(1, "local", { generation.get() == 1L }, acquire = {
        entered.countDown()
        check(release.await(5, TimeUnit.SECONDS))
        "old"
      }, publish = { staleWrite.set(true) }))
    }
    try {
      old.start()
      assertTrue(entered.await(5, TimeUnit.SECONDS))
      generation.incrementAndGet()
      assertEquals("new", flight.await(2, "local", { generation.get() == 2L }, 1_000, { "new" }, {}))
    } finally {
      release.countDown()
      old.join(5_000)
    }
    assertTrue(finished.await(5, TimeUnit.SECONDS))
    assertNull(oldResult.get())
    assertFalse(staleWrite.get())
  }

  @Test fun expiredWorkAndSaturatedWorkersCannotPublishOrBlockLaterRequests() {
    val clock = AtomicLong()
    val reject = AtomicBoolean(true)
    val flight = EngineLoginFlight(now = { clock.get() }, executor = { task ->
      if (reject.getAndSet(false)) throw java.util.concurrent.RejectedExecutionException()
      task.run()
    })
    val writes = mutableListOf<String>()
    fun login(duration: Long) = flight.await(1, "local", { true }, acquire = {
      clock.addAndGet(duration)
      "value"
    }, publish = { writes += it })
    assertNull(login(1))
    assertNull(login(8_500))
    assertTrue(writes.isEmpty())
    assertEquals("value", login(5))
    assertEquals(listOf("value"), writes)
  }
}
