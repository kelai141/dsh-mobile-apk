package com.dsharnessmobile.shell

import java.util.ArrayDeque
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * issue #1914：鉴权 cookie 的同步写入不得落在主线程。
 *
 * 复现设备是 API 35 x86_64 模拟器上的 v0.15.0-preview；系统采样落在
 * `loadConfirmedEnginePage` 的 `Chromium setCookie`。这里的用例钉住三件事：
 *
 * 1. 注入发生在调用线程之外（工作线程）；
 * 2. 导航一定在注入返回之后，且回到主线程执行；
 * 3. 重叠请求只让最新一次导航，旧请求不能把新页面顶掉。
 */
class EngineCookieInjectionTest {
  /** 可手动驱动的主线程队列：真实 Activity 里是 runOnUiThread。 */
  private class MainQueue {
    val tasks = ArrayDeque<Runnable>()
    fun drain() {
      while (tasks.isNotEmpty()) tasks.removeFirst().run()
    }
  }

  private class WorkerQueue {
    val tasks = ArrayDeque<Runnable>()
    fun runNext(): Boolean {
      val next = tasks.pollFirst() ?: return false
      next.run()
      return true
    }
  }

  @Test
  fun defaultWorkerRunsInjectionOffTheCallingThread() {
    val posted = CountDownLatch(1)
    var injectThread: String? = null
    val main = MainQueue()
    val injection = EngineCookieInjection(
      inject = {
        injectThread = Thread.currentThread().name
      },
      runOnMain = {
        main.tasks.addLast(it)
        // Publish the queue write, not just the earlier injection.
        posted.countDown()
      },
    )

    val callerThread = Thread.currentThread().name
    injection.injectThen("cookie") {}

    assertTrue("注入后的导航回调必须在 2 秒内入队", posted.await(2, TimeUnit.SECONDS))
    assertNotNull("必须先执行注入", injectThread)
    assertNotEquals("同步 CookieManager 绝不能在调用线程（主线程）执行", callerThread, injectThread)
    assertEquals("回调必须投递到主线程队列，而不是在工作线程直接导航", 1, main.tasks.size)
  }

  @Test
  fun navigationRunsOnMainThreadOnlyAfterInjectionReturns() {
    val order = mutableListOf<String>()
    val worker = WorkerQueue()
    val main = MainQueue()
    val injection = EngineCookieInjection(
      inject = { order += "inject" },
      runAwayFromMain = { worker.tasks.addLast(it) },
      runOnMain = { main.tasks.addLast(it) },
    )

    injection.injectThen("cookie") { order += "navigate" }
    assertEquals("调用 injectThen 不得同步写入", emptyList<String>(), order)

    assertTrue(worker.runNext())
    assertEquals("注入完成前不得导航", listOf("inject"), order)
    assertEquals(1, main.tasks.size)

    main.drain()
    assertEquals(listOf("inject", "navigate"), order)
  }

  @Test
  fun overlappingRequestsOnlyNavigateTheLatestOne() {
    val worker = WorkerQueue()
    val main = MainQueue()
    val navigated = mutableListOf<String>()
    val injection = EngineCookieInjection(
      inject = { cookie -> Thread.sleep(if (cookie == "old") 50 else 0) },
      runAwayFromMain = { worker.tasks.addLast(it) },
      runOnMain = { main.tasks.addLast(it) },
    )

    injection.injectThen("old") { navigated += "old" }
    injection.injectThen("new") { navigated += "new" }

    // 先让旧请求完成（回调先入主线程队列），再让新请求完成。
    assertTrue(worker.runNext())
    assertTrue(worker.runNext())
    main.drain()

    assertEquals("旧请求的回调必须被丢弃，否则会把新导航顶掉", listOf("new"), navigated)
  }

  @Test
  fun cancelDropsPendingNavigation() {
    val worker = WorkerQueue()
    val main = MainQueue()
    var navigated = false
    val injection = EngineCookieInjection(
      inject = {},
      runAwayFromMain = { worker.tasks.addLast(it) },
      runOnMain = { main.tasks.addLast(it) },
    )

    injection.injectThen("cookie") { navigated = true }
    assertTrue(worker.runNext())
    injection.cancel()
    main.drain()

    assertTrue("cancel 之后旧回调不得导航", !navigated)
  }

  @Test
  fun injectionFailureIsReportedButNavigationStillHappens() {
    val worker = WorkerQueue()
    val main = MainQueue()
    var failure: Throwable? = null
    var navigated = false
    val injection = EngineCookieInjection(
      inject = { throw IllegalStateException("cookie store unavailable") },
      runAwayFromMain = { worker.tasks.addLast(it) },
      runOnMain = { main.tasks.addLast(it) },
    )

    injection.injectThen("cookie") { error ->
      failure = error
      navigated = true
    }
    assertTrue(worker.runNext())
    main.drain()

    assertNotNull("注入失败必须如实上报", failure)
    assertTrue("失败仍照常导航（旧行为，交给引擎 401 回退自愈）", navigated)
  }

  @Test
  fun nullFailureOnSuccess() {
    val worker = WorkerQueue()
    val main = MainQueue()
    var failure: Throwable? = IllegalStateException("unset")
    val injection = EngineCookieInjection(
      inject = {},
      runAwayFromMain = { worker.tasks.addLast(it) },
      runOnMain = { main.tasks.addLast(it) },
    )

    injection.injectThen("cookie") { error -> failure = error }
    assertTrue(worker.runNext())
    main.drain()

    assertNull(failure)
  }
}
