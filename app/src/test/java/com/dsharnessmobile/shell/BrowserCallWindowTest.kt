package com.dsharnessmobile.shell

import java.util.concurrent.FutureTask
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BrowserCallWindowTest {
  @Test fun waitingForTheHostLooperConsumesTheRemoteBudget() {
    var now = 0L
    assertEquals(1_500L, BrowserCallWindow.sync(2_000) { now }.remaining())
    now = 1_850
    val request = BrowserCallWindow.sync(2_000) { now }
    assertEquals(50L, request.remaining())
    now += 50
    assertTrue(request.expired())
    assertTrue(runCatching { request.remaining() }.exceptionOrNull() is java.util.concurrent.TimeoutException)
    assertTrue(BrowserCallWindow.sync(2_000) { 2_001L }.expired())
  }

  @Test fun clearingDoesNotBlockItsOwnCallbackAndFailureIsNotSuccess() {
    for (expected in listOf(true, false)) {
      val queue = LinkedBlockingQueue<Runnable>()
      val request = BrowserCallWindow(5_000) { 0L }
      val reply = FutureTask {
        request.awaitClear({ queue.offer(it) }) { done -> queue.put(Runnable { done(expected) }) }
      }
      Thread(reply).apply { isDaemon = true }.start()
      checkNotNull(queue.poll(2, TimeUnit.SECONDS)).run()
      assertFalse(reply.isDone)
      checkNotNull(queue.poll(2, TimeUnit.SECONDS)).run()
      assertEquals(expected, reply.get(2, TimeUnit.SECONDS))
      assertTrue(request.expired())
    }
  }

  @Test fun expiredWorkCannotRunOnALateLooperAndMissingCallbacksFail() {
    lateinit var posted: Runnable
    var started = false
    assertFalse(BrowserCallWindow(0) { 0L }.awaitClear({ posted = it; true }) { started = true })
    posted.run()
    assertFalse(started)
    assertFalse(BrowserCallWindow(1) { 0L }.awaitClear({ it.run(); true }) { started = true })
    assertTrue(started)
    assertFalse(BrowserCallWindow(100) { 0L }.awaitClear({ false }) { it(true) })
  }
}
