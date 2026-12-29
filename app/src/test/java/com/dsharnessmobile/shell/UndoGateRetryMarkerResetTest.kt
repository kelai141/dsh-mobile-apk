package com.dsharnessmobile.shell

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class UndoGateRetryMarkerResetTest {
  @get:Rule
  val folder = TemporaryFolder()

  @Test
  fun probeFailureReachesExecuteAfterRetryWindowExpiresInsteadOfRearmingForever() {
    val dir = folder.newFolder("undo-expired")
    val identity = UndoGate.RetryIdentity("install-fp", "patch-digest")
    val doneAt = 1_700_000_000_000L
    File(dir, ".undo-auto-done").writeText(
      JSONObject()
        .put("schema", 2)
        .put("at", doneAt)
        .put("installFingerprint", identity.installFingerprint)
        .put("patchDigest", identity.patchDigest)
        .toString(),
    )

    val notes = UndoGate.GateNotes()
    val log = mutableListOf<String>()
    val start = doneAt + UndoGate.RETRY_WINDOW_MS
    fun probe(clock: Long) = UndoGate.onProbeFailureIn(
      dir = dir,
      consecutiveFailures = UndoGate.TRIGGER_CONSEC_FAILURES,
      evidence = UndoGate.RollbackEvidence.NONE,
      identity = identity,
      nowMs = clock,
      notes = notes,
      note = { log.add(it) },
    )

    assertFalse("First tick after window expiry must arm", probe(start))
    assertFalse("Expired retry marker must be removed so subsequent ticks do not re-delete arm", File(dir, ".undo-auto-done").exists())
    assertEquals(start, UndoGate.decodeMarker(File(dir, ".undo-auto-armed").readText(), start))
    assertFalse("Tick inside watch window must wait without deleting armed marker", probe(start + 5_000L))
    assertEquals(start, UndoGate.decodeMarker(File(dir, ".undo-auto-armed").readText(), start + 5_000L))
    assertTrue("Tick at watch boundary must execute", probe(start + UndoGate.WATCH_MS))
    assertEquals(start + UndoGate.WATCH_MS, UndoGate.decodeMarker(File(dir, ".undo-auto-attempt").readText(), start + UndoGate.WATCH_MS))
  }

  @Test
  fun probeFailureReachesExecuteAfterIdentityChangeInsteadOfRearmingForever() {
    val dir = folder.newFolder("undo-mismatch")
    val oldIdentity = UndoGate.RetryIdentity("install-fp", "patch-old")
    val newIdentity = UndoGate.RetryIdentity("install-fp", "patch-new")
    val doneAt = 1_700_000_000_000L
    File(dir, ".undo-auto-done").writeText(
      JSONObject()
        .put("schema", 2)
        .put("at", doneAt)
        .put("installFingerprint", oldIdentity.installFingerprint)
        .put("patchDigest", oldIdentity.patchDigest)
        .toString(),
    )

    val notes = UndoGate.GateNotes()
    val start = doneAt + 60_000L
    fun probe(clock: Long) = UndoGate.onProbeFailureIn(
      dir = dir,
      consecutiveFailures = UndoGate.TRIGGER_CONSEC_FAILURES,
      evidence = UndoGate.RollbackEvidence.NONE,
      identity = newIdentity,
      nowMs = clock,
      notes = notes,
    )

    assertFalse(probe(start))
    assertFalse(File(dir, ".undo-auto-done").exists())
    assertFalse(probe(start + 5_000L))
    assertTrue(probe(start + UndoGate.WATCH_MS))
  }
}
