package com.dsharnessmobile.shell

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The delayed runtime prune must re-read the live generation and keep deletion under the transaction lock. */
class RuntimePruneWiringTest {

  private fun source(): String = listOf(
    File("src/main/java/com/dsharnessmobile/shell/EngineManager.kt"),
    File("app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt"),
  ).firstOrNull { it.isFile }?.readText()
    ?: error("EngineManager.kt not found from " + File(".").absolutePath)

  private fun balancedBlock(source: String, marker: String): String {
    val open = source.indexOf('{', source.indexOf(marker))
    assertTrue("missing block for " + marker, open >= 0)
    var depth = 0
    for (index in open until source.length) {
      when (source[index]) {
        '{' -> depth += 1
        '}' -> {
          depth -= 1
          if (depth == 0) return source.substring(open, index + 1)
        }
      }
    }
    error("unbalanced block for " + marker)
  }

  @Test
  fun delayedPruneReadsCurrentFingerprintAfterSleepInsideTheTransactionLock() {
    val function = balancedBlock(source(), "private fun scheduleBackgroundRuntimeBudgetPrune()")
    val sleepAt = function.indexOf("Thread.sleep(20_000L)")
    val lockAt = function.indexOf("synchronized(transactionStateLock)")
    assertTrue("the delay must precede synchronization", sleepAt >= 0 && lockAt > sleepAt)
    assertFalse(
      "a fingerprint captured before the delay could protect an obsolete generation",
      function.substring(0, sleepAt).contains("liveFingerprint()"),
    )

    val decision = function.substringAfter("fun currentGeneration()").substringBefore("val activeGen =")
    assertTrue(decision.contains("CompileCachePolicy.delayedRuntimePruneGeneration("))
    assertTrue(decision.contains("factoryTransactionActive = snapshotRefreshing.get()"))
    assertTrue(decision.contains("onlineUpdateActive = onlineUpdateActive.get()"))
    assertTrue(decision.contains("currentFingerprint = liveFingerprint()"))
    assertTrue(function.contains("synchronized(transactionStateLock) { currentGeneration() }"))
    val guarded = balancedBlock(function.substringAfter("fun whileCurrent("), "synchronized(transactionStateLock)")
    assertTrue(guarded.indexOf("currentGeneration() != activeGen") in 1 until guarded.indexOf("action()"))
    assertFalse(guarded.contains("pruneStaleGenerations"))
    assertFalse(guarded.contains("pruneCompileCacheDir"))
    assertTrue(function.contains("pruneStaleGenerations(cacheRoot, activeGen, ::whileCurrent)"))
    assertTrue(function.contains("pruneCompileCacheDir(File(cacheRoot, activeGen), whileCurrent = ::whileCurrent)"))
  }
}
