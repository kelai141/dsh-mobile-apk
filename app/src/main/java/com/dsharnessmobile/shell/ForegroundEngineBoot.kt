package com.dsharnessmobile.shell

internal fun isReadyEngineHttp(status: Int): Boolean = status == 200 || status == 303

internal enum class ForegroundBootResult { READY, DEAD, TIMEOUT, OBSOLETE }

/** The normal boot budget remains unchanged. A live, owned child gets one bounded,
 * non-destructive observation window rather than losing its cache or retry quota at 90 s. */
internal const val SLOW_ENGINE_OBSERVATION_MS = 30_000L

internal fun awaitForegroundEngineBoot(
  budgetMs: Long,
  stepMs: Long,
  now: () -> Long,
  sleep: (Long) -> Unit,
  current: () -> Boolean,
  mayContinue: () -> Boolean,
  liveChildToken: () -> String?,
  probeReady: () -> Boolean,
  progress: (elapsed: Long, late: Boolean) -> Unit,
  onObserveChild: (token: String, deadline: Long) -> Unit = { _, _ -> },
): ForegroundBootResult {
  val started = now()
  var observedToken: String? = null
  var reportedLate = false
  while (current()) {
    val elapsed = now() - started
    val late = elapsed >= budgetMs
    val liveToken = liveChildToken()
    // A concurrent service start can publish its handle after this loop began.
    // Pin the first actually live instance, never give that instance's grace to a replacement.
    if (observedToken == null && liveToken != null) {
      observedToken = liveToken
      onObserveChild(liveToken, started + budgetMs + SLOW_ENGINE_OBSERVATION_MS)
    }
    if (late && (elapsed >= budgetMs + SLOW_ENGINE_OBSERVATION_MS ||
        observedToken == null || liveToken != observedToken)) {
      return ForegroundBootResult.TIMEOUT
    }
    val ready = probeReady()
    if (!current()) return ForegroundBootResult.OBSOLETE
    if (ready) {
      val receivedAt = now() - started
      if (receivedAt >= budgetMs + SLOW_ENGINE_OBSERVATION_MS ||
          (late && liveChildToken() != observedToken)) return ForegroundBootResult.TIMEOUT
      return ForegroundBootResult.READY
    }
    if (!mayContinue()) return ForegroundBootResult.DEAD
    if (!late || !reportedLate) progress(elapsed, late)
    if (late) reportedLate = true
    val limit = if (late) budgetMs + SLOW_ENGINE_OBSERVATION_MS else budgetMs
    val remaining = limit - (now() - started)
    if (remaining > 0) sleep(minOf(stepMs, remaining))
  }
  return ForegroundBootResult.OBSOLETE
}

/** Foreground startup may protect only its live child, within both the caller's wait
 * and that child's original boot+grace deadline. Re-entry cannot renew the latter. */
internal class ForegroundBootWatchdogWindow {
  private class Window(val owner: Any, val token: String, val untilMs: Long, val current: () -> Boolean)
  private val active = java.util.concurrent.atomic.AtomicReference<Window?>()

  fun observe(owner: Any, token: String, untilMs: Long, childDeadlineMs: Long, current: () -> Boolean) {
    active.set(Window(owner, token, minOf(untilMs, childDeadlineMs), current))
  }

  fun close(owner: Any) {
    val window = active.get()
    if (window?.owner === owner) active.compareAndSet(window, null)
  }

  fun holds(liveToken: String?, nowMs: Long): Boolean {
    val window = active.get() ?: return false
    return window.token == liveToken && nowMs < window.untilMs && window.current()
  }
}
