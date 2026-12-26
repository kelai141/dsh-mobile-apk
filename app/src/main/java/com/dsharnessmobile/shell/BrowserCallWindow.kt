package com.dsharnessmobile.shell

import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** Deadline shared by both processes. Android elapsedRealtime has the same origin across processes. */
internal class BrowserCallWindow(val expiresAt: Long, private val now: () -> Long) {
  @Volatile private var cancelled = false

  fun expired(): Boolean = cancelled || now() >= expiresAt

  fun remaining(): Long = (expiresAt - now()).takeIf { !cancelled && it > 0 }
    ?: throw TimeoutException("Browser request expired")

  fun cancel() { cancelled = true }

  /** Called from the Binder thread. The WebView thread only starts the work and posts its result. */
  fun awaitClear(post: (Runnable) -> Boolean, start: ((Boolean) -> Unit) -> Unit): Boolean {
    val result = CompletableFuture<Boolean>()
    val task = Runnable {
      if (expired()) return@Runnable
      try {
        start { if (!expired()) result.complete(it) }
      } catch (_: Exception) {
        result.complete(false)
      }
    }
    return try {
      post(task) && result.get(remaining(), TimeUnit.MILLISECONDS)
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      false
    } catch (_: TimeoutException) {
      false
    } finally {
      cancel()
    }
  }

  companion object {
    // Leave time inside the host's two-second budget for dispatch and returning the result.
    const val SYNC_MS = 1_500L

    fun sync(hostDeadline: Long, now: () -> Long): BrowserCallWindow =
      BrowserCallWindow(minOf(hostDeadline - 100L, now() + SYNC_MS), now)
  }
}
