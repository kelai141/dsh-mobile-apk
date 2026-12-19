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
    if (observedToken == null) observedToken = liveToken
    if (late && (elapsed >= budgetMs + SLOW_ENGINE_OBSERVATION_MS ||
        observedToken == null || liveToken != observedToken)) {
      return ForegroundBootResult.TIMEOUT
    }
    val ready = probeReady()
    if (!current()) return ForegroundBootResult.OBSOLETE
    if (ready) {
      if (late && liveChildToken() != observedToken) return ForegroundBootResult.TIMEOUT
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
