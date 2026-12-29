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
    val beforeOut = statusBody.substringBefore("val out = JSONObject()")
    val afterOut = statusBody.substringAfter("val out = JSONObject()")
    assertTrue(
      "status() must snapshot records, selectedAlias, generation, and ownerSessionId inside synchronized(lock)",
      beforeOut.contains("synchronized(lock)") &&
        beforeOut.contains("selectedAlias = first.alias") &&
        beforeOut.contains("currentGeneration = generation") &&
        beforeOut.contains("currentOwnerSession = ownerSessionId"),
    )
    assertFalse(
      "status() must not access records outside synchronized(lock)",
      afterOut.contains("records["),
    )
    assertFalse(
      "status() must not read raw ownerSessionId outside synchronized(lock)",
      afterOut.contains(".put(\"ownerSessionId\", ownerSessionId"),
    )
  }
}
