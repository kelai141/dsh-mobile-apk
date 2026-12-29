package com.dsharnessmobile.shell

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Regression check for VdisplayController.status(): records, selectedAlias, generation,
 * and ownerSessionId must be snapshotted atomically under a single synchronized(lock) block.
 */
class VdisplayStatusSnapshotLockTest {
  @Test
  fun vdisplayStatusSnapshotsRecordsAndSelectedAliasUnderOneLock() {
    val src = listOf(
      File("src/main/java/com/dsharnessmobile/shell/VdisplayController.kt"),
      File("app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt"),
    ).first { it.isFile }.readText()
    val statusBody = src.substringAfter("fun status(context: Context): JSONObject")
      .substringBefore("private fun viewerStatus()")
    // Remove comments and JSON keys so only actual field reads are checked.
    val code = statusBody.replace(Regex("""(?s)/\*.*?\*/|//[^\n]*|"[^"\n]*""""), "")
    val lock = Regex("""synchronized\s*\(lock\)\s*\{""").findAll(code).single()
    var depth = 1
    val start = lock.range.last + 1
    val end = (start until code.length).first { index ->
      when (code[index]) {
        '{' -> depth++
        '}' -> depth--
      }
      depth == 0
    }
    val snapshot = code.substring(start, end)
    for (assignment in listOf(
      "active = records.values.toList()", "selectedAlias = first.alias", "selected = selectedAlias",
      "currentGeneration = generation", "currentOwnerSession = ownerSessionId",
    )) {
      assertTrue("Missing from the shared lock: $assignment", snapshot.contains(assignment))
    }
    assertFalse(
      "status() must not access snapshot fields outside the shared lock",
      Regex("""\b(records|selectedAlias|generation|ownerSessionId)\b""")
        .containsMatchIn(code.removeRange(start, end)),
    )
  }
}
