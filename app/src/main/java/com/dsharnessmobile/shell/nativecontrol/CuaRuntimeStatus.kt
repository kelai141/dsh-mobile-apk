package com.dsharnessmobile.shell.nativecontrol

import org.json.JSONObject

/** Discovery is not authorization. The actual gate still checks Rust, the display and the lease. */
internal data class CuaRuntimeStatus(val enabled: Boolean, val connectorReady: Boolean, val revision: String) {
  fun admits(value: String?) = enabled && connectorReady && value != null && revision == value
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

/** A managed CUA target binds all package operations to one verified tree reader. */
internal fun a11yOperations(managedVirtual: Boolean, gestures: Boolean, screenshots: Boolean,
  global: Boolean, tree: Boolean): List<String> = buildList {
  if (!managedVirtual && gestures) addAll(listOf("click", "longClick", "scroll", "swipe"))
  // No valid A11y tree = shell may own the entire bound target. A free-standing A11y
  // screenshot would win Rust's A11yPreferred selection and violate the shell reader.
  if (screenshots && (!managedVirtual || tree)) addAll(listOf("screenshot", "readRegion"))
  if (global && (!managedVirtual || tree)) add("global")
  if (tree) addAll(listOf("snapshot", "click", "longClick", "scroll", "setText", "nodeText"))
}

/** Managed heartbeat cannot advertise editor/coordinate input. Node actions need the same rooted tree. */
internal fun cuaPassiveDisplayBits(raw: Int): Int {
  if (raw < 0) return 0
  val allowed = raw and (2 or 4 or 8)
  return if (allowed and 2 == 0) allowed and 4.inv() else allowed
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

/** Exact owned allocation's starter lifecycle. A call reaching show() is never retried. */
internal class CuaStarterProgress(private val automatic: Boolean) {
  private var attempts = 0
  private var inFlight: Int? = null
  private var enteredShow = false
  fun pending() = automatic && !enteredShow && inFlight == null && attempts < 2
  fun claim(): Int? {
    if (!pending()) return null
    attempts++
    return attempts.also { inFlight = it }
  }
  fun enterShow(attempt: Int): Boolean {
    if (inFlight != attempt || enteredShow) return false
    enteredShow = true
    return true
  }
  fun finish(attempt: Int) {
    if (inFlight == attempt) inFlight = null
  }
}
