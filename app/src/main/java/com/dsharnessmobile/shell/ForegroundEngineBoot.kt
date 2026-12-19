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
  sameLiveChild: () -> Boolean,
  probeReady: () -> Boolean,
  progress: (elapsed: Long, late: Boolean) -> Unit,
): ForegroundBootResult {
  val started = now()
  var reportedLate = false
  while (current()) {
    val elapsed = now() - started
    val late = elapsed >= budgetMs
    if (late && (elapsed >= budgetMs + SLOW_ENGINE_OBSERVATION_MS || !sameLiveChild())) {
      return ForegroundBootResult.TIMEOUT
    }
    val ready = probeReady()
    if (!current()) return ForegroundBootResult.OBSOLETE
    if (ready) return ForegroundBootResult.READY
    if (!mayContinue()) return ForegroundBootResult.DEAD
    if (!late || !reportedLate) progress(elapsed, late)
    if (late) reportedLate = true
    val limit = if (late) budgetMs + SLOW_ENGINE_OBSERVATION_MS else budgetMs
    val remaining = limit - (now() - started)
    if (remaining > 0) sleep(minOf(stepMs, remaining))
  }
  return ForegroundBootResult.OBSOLETE
}
