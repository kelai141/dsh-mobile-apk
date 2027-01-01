package com.dsharnessmobile.shell.nativecontrol

import com.dsharnessmobile.shell.ScreenScope
import com.dsharnessmobile.shell.ScreenTargets
import org.json.JSONObject

/** Before Android 11, only Accessibility's default-display windows can be
 * attributed to a screen. A connected shell is not a CUA reader there. */
internal class CuaPlatform(apiLevel: Int) {
  val realAccessibilityOnly = apiLevel < 30

  // Never widen virtual-only into real. "All" keeps its stored preference,
  // while discovery and native dispatch see only the usable subset.
  fun effectiveScope(scope: ScreenScope, shell: Boolean): ScreenScope =
    if ((realAccessibilityOnly || !shell) && scope == ScreenScope.ALL) ScreenScope.REAL_ONLY else scope

  fun status(enabled: Boolean, revision: String, scope: ScreenScope, accessibility: Boolean, shell: Boolean): CuaRuntimeStatus {
    val effective = effectiveScope(scope, shell)
    val realOnly = realAccessibilityOnly || !shell
    val ready = !realOnly || accessibility && effective.allows(ScreenTargets.REAL)
    return CuaRuntimeStatus(enabled, ready, revision, effective, realOnly)
  }
}

/** Discovery is not authorization. The actual gate still checks Rust, the display and the lease. */
internal data class CuaRuntimeStatus(
  val enabled: Boolean, val connectorReady: Boolean, val revision: String,
  val scope: ScreenScope = ScreenScope.VIRTUAL_ONLY,
  private val realAccessibilityOnly: Boolean = false,
) {
  fun admits(value: String?) = enabled && connectorReady && value != null && revision == value
  fun allows(screen: String) = enabled && connectorReady &&
    (screen == ScreenTargets.REAL || screen == ScreenTargets.VIRTUAL) && scope.allows(screen)
  fun admits(value: String?, screen: String) = admits(value) && allows(screen)
  fun admits(value: String?, screen: String, reader: String?) =
    admits(value, screen) && (!realAccessibilityOnly || reader == "a11y")
  fun response() = JSONObject().put("protocolVersion", 1).put("ok", true).put("executed", "no")
    .put("screenId", JSONObject.NULL).put("code", "cua-status").put("enabled", enabled)
    .put("connectorReady", connectorReady).put("revision", revision)
}

/** One existing, already authorized connection only. A failed read publishes loss, never a cached success. */
internal fun refreshBoundCua(
  facts: NativeShizukuFacts, token: LinkToken, current: () -> Boolean,
  running: () -> Boolean?, granted: () -> Boolean?, bound: () -> Boolean, protocol: () -> Boolean,
  uid: () -> Int?, windows: () -> Map<Int, DisplayCapabilities>,
) {
  if (!current()) return
  val live = running()
  if (!current()) return
  facts.onLink(token, if (live == true) true else null, live)
  if (live != true) return
  val permission = granted()
  if (!current()) return
  facts.onGranted(token, permission)
  if (permission != true) return
  val connected = bound()
  if (!current()) return
  facts.onBound(token, connected)
  if (!connected) return
  val healthy = protocol()
  if (!current()) return
  facts.onProbe(token, healthy, token.takenAtMs)
  if (!healthy) return
  val identity = uid()
  if (!current()) return
  facts.onServerUid(token, identity)
  if (identity != 2000 || !facts.sameShellConnection(token)) return
  val measured = windows()
  if (current() && facts.sameShellConnection(token)) facts.onDisplayCapabilities(token, measured)
}

/** Shared cold-start/reconnect predicate: neither a saved preference nor an installed manager grants access. */
internal fun cuaCanBegin(allowed: Boolean, systemGranted: Boolean, bound: Boolean, pending: Boolean, retryDue: Boolean) =
  allowed && systemGranted && !bound && !pending && retryDue

/** Report each measured control independently. A missing tree cannot rule out a screenshot. */
internal fun a11yOperations(managed: Boolean, gestures: Boolean, screenshots: Boolean,
  global: Boolean, tree: Boolean): List<String> = buildSet {
  if (gestures) addAll(listOf("click", "longClick", "scroll", "swipe"))
  if (screenshots) addAll(listOf("screenshot", "readRegion"))
  if (global) add("global")
  if (tree) addAll(listOf("snapshot", "click", "longClick", "scroll", "setText", "nodeText"))
}.toList()

internal fun managedReaderOperations(measured: List<String>): List<String> {
  val nodes = "snapshot" in measured && "nodeText" in measured
  return measured.distinct().filter { operation ->
    when (operation) {
      "snapshot", "screenshot", "swipe", "global", "keyEvent", "launchApp", "vdLaunchApp" -> true
      "click", "longClick", "scroll" -> nodes || "swipe" in measured
      "nodeText", "setText" -> nodes
      else -> false
    }
  }
}

/** 64 advertises the optional insertion transaction, not a current focus or a legacy text probe. */
internal fun cuaPassiveDisplayBits(raw: Int): Int {
  if (raw < 0) return 0
  val allowed = raw and (2 or 4 or 8 or 16 or 32)
  if (allowed and 2 == 0) return allowed and 4.inv()
  return if (allowed and 4 != 0) allowed or (raw and 64) else allowed
}

/** One metadata observation after losing an already verified real window. The
 * delay and queue time share an absolute budget. No new thread or repeating job. */
internal class CuaRealRecheck(
  private val now: () -> Long,
  private val defer: (Long, Runnable) -> Unit,
) {
  private val pending = java.util.concurrent.atomic.AtomicBoolean()

  fun enqueue(running: () -> Boolean, task: (Long, () -> Boolean) -> Unit) {
    if (!running() || !pending.compareAndSet(false, true)) return
    val delay = 250L
    val deadline = now() + delay + 2_250L
    val current = { running() && now() < deadline }
    try {
      defer(delay, Runnable {
        try {
          if (current()) task(deadline, current)
        } finally { pending.set(false) }
      })
    } catch (_: java.util.concurrent.RejectedExecutionException) {
      pending.set(false)
    }
  }
}

/** Check the same owner and live grant around the one passive RPC. Recheck
 * cheap local conditions after authorization, which can itself block on Binder. */
internal fun recheckCuaReal(
  facts: NativeShizukuFacts, loss: NativeShizukuFacts.RealLoss, ticket: LinkToken,
  current: () -> Boolean, authorized: () -> Boolean, probe: () -> Int,
) {
  fun valid() = facts.canRecoverReal(loss, ticket) && current()
  fun admitted() = valid() && authorized() && valid()
  if (!admitted()) return
  val bits = probe()
  if (admitted()) facts.onCuaRealCapabilities(ticket, bits, loss)
}

/** Old v6 transactions may lack the newer handshake. Only a known unimplemented method
 * may fall back to its narrower window observation; other failures remain unavailable. */
internal fun probeCuaPassiveCapabilities(
  modern: () -> Int, legacy: () -> Boolean, unimplemented: (Exception) -> Boolean
): Int = try {
  cuaPassiveDisplayBits(modern())
} catch (failure: Exception) {
  if (unimplemented(failure) && runCatching(legacy).getOrDefault(false)) 2 else 0
}

/** One bounded metadata convergence for an observed owned display and an exact consent/connection. */
internal data class PreparedCuaTarget(
  val displayId: Int, val allocationId: Long, val consent: Long, val generation: Long, val epoch: Long,
  val readinessEpoch: Long = 0L,
)

/** Deduplicate concurrent initial readiness requests. A late old target cannot replace a new allocation. */
internal class PreparedCuaObservation {
  private var latest: PreparedCuaTarget? = null
  private var running = false
  @Synchronized fun begin(target: PreparedCuaTarget): Boolean {
    if (target.displayId <= 0 || target.allocationId <= 0) return false
    val previous = latest
    if (previous != null && ((previous == target && running) ||
        target.allocationId < previous.allocationId || target.consent < previous.consent ||
        target.generation < previous.generation || target.epoch < previous.epoch ||
        target.readinessEpoch < previous.readinessEpoch)) return false
    latest = target
    running = true
    return true
  }
  @Synchronized fun current(target: PreparedCuaTarget) = running && latest == target
  @Synchronized fun finish(target: PreparedCuaTarget) {
    // Keep the high-water mark. Only the completed attempt may release its own
    // slot, so stale workers cannot cancel a newer allocation's observation.
    if (latest === target) running = false
  }
}

/** Do not wait for the 10s steady heartbeat after showing a new window. This loop is
 * metadata-only, never reopens the starter, grants permission, or dispatches input.
 * Its absolute deadline applies to every retry; late evidence cannot escape. */
internal const val CUA_FIRST_WINDOW_BUDGET_MS = 3_500L
internal fun refreshPreparedCuaReadiness(
  now: () -> Long, current: () -> Boolean, pause: (Long) -> Unit, probe: (Long) -> Boolean,
  finish: Long = now() + CUA_FIRST_WINDOW_BUDGET_MS,
): Boolean {
  // Fast negative probes must still cover a window first exposed after 2–3s.
  // Keep the same absolute budget for slow Binder calls and queued work.
  for (delay in longArrayOf(0L, 150L, 400L, 800L, 800L, 800L, 400L)) {
    if (!current() || finish - now() <= delay) return false
    if (delay > 0) pause(delay)
    if (!current() || now() >= finish) return false
    val deadline = minOf(finish, now() + 2_250L)
    if (probe(deadline) && current() && now() < deadline) return true
  }
  return false
}

/** The generic prepare handler retains its combined cancellation/lease check.
 * The actual PhoneControl handler independently checks live consent, and can
 * poll only this raw peer signal while waiting for the UI thread. */
internal class CuaPrepareCancellation(private val peer: () -> Boolean, private val current: () -> Boolean) : () -> Boolean {
  override fun invoke() = peer() || !current()
  fun peerGone() = peer()
}

/** First-window UI work shares one absolute budget with display allocation.
 * The private bridge waits 6s, leaving 1s for its verdict and response. */
internal const val CUA_PREPARE_BUDGET_MS = 5_000L
internal class CuaPrepareDeadline(private val now: () -> Long) {
  private val start = now()
  private val finish = start + CUA_PREPARE_BUDGET_MS
  fun remainingMs(): Long = (finish - now()).coerceAtLeast(0)
  fun elapsedMs(): Long = (now() - start).coerceAtLeast(0)
  fun permits(check: () -> Boolean): Boolean = remainingMs() > 0 && check() && remainingMs() > 0
}

internal data class CuaStarterOutcome(val executed: String, val code: String)

/** Exactly one terminal decision between the main-thread Presentation and its socket waiter.
 * Never hold this lock across Android/Binder calls. A timeout/cancellation closes the result;
 * a late show must be dismissed, and cannot upgrade an unknown receipt to success. */
internal class CuaStarterTerminal(private val budget: CuaPrepareDeadline) {
  private var closed = false
  private var entered = false
  private var outcome = CuaStarterOutcome("no", "cua-starter-not-shown")

  @Synchronized fun isOpen() = !closed && budget.remainingMs() > 0
  @Synchronized fun enterShow(): Boolean {
    if (!isOpen() || entered) return false
    entered = true
    outcome = CuaStarterOutcome("unknown", "cua-starter-unconfirmed")
    return true
  }
  @Synchronized fun completeShown(current: Boolean): Boolean {
    if (!entered || !current || !isOpen()) return false
    outcome = CuaStarterOutcome("yes", "cua-starter-shown")
    closed = true
    return true
  }
  @Synchronized fun rejectKnown(code: String): Boolean {
    if (!isOpen()) return false
    outcome = CuaStarterOutcome("no", code)
    closed = true
    return true
  }
  @Synchronized fun close(): CuaStarterOutcome {
    closed = true
    return outcome
  }
}

/** Exact owned allocation's starter lifecycle. An unconfirmed show blocks replay. */
internal class CuaStarterProgress(private val automatic: Boolean) {
  private var attempts = 0
  private var inFlight: Int? = null
  private var automaticClosed = false
  private var entered: Int? = null
  private var shown: Int? = null
  fun pending() = automatic && !automaticClosed && inFlight == null && attempts < 2
  fun claim(): Int? = if (pending()) begin() else null

  // Native settings alone may initiate a *new* show after a confirmed dismissal.
  // A lost show receipt has no matching dismissal and can never be replayed.
  fun claimFromSettings(): Int? {
    if (inFlight != null || entered != null) return null
    automaticClosed = true
    return begin()
  }
  fun reserveAppLaunch(): Boolean {
    if (inFlight != null || entered != null && shown == null) return false
    automaticClosed = true
    return true
  }
  private fun begin(): Int {
    attempts++
    return attempts.also { inFlight = it }
  }
  fun enterShow(attempt: Int): Boolean {
    if (inFlight != attempt || entered != null) return false
    automaticClosed = true
    entered = attempt
    return true
  }
  fun confirmShown(attempt: Int) {
    if (entered == attempt) shown = attempt
  }
  fun dismissed(attempt: Int) {
    if (shown != attempt) return
    shown = null
    entered = null
  }
  fun finish(attempt: Int, outcome: CuaStarterOutcome? = null) {
    if (attempt != attempts) return
    if (outcome?.executed == "no" && (outcome.code == "cua-starter-invalid-display" ||
        outcome.code == "cua-starter-presentation-flag-missing")) {
      automaticClosed = true
      if (entered == attempt && shown == null) entered = null
    }
    if (inFlight == attempt) inFlight = null
  }
}
