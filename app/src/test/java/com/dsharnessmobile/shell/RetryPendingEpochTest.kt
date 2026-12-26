package com.dsharnessmobile.shell

import java.io.File
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * #1356 回归：陈旧的重试 runnable 不得跨世代清掉 `retryPending`。
 *
 * 缺陷形态：`postDelayed` 的回调里先 `RepairState.retryPending = false`、后判世代——陈旧回调
 * 执行时会把**新一代**的闩清掉（新一代正在等自己的重试窗口），期间看门狗会去重启引擎。
 */
class RetryPendingEpochTest {

  @After fun clear() = RepairState.resetProcessStateForTest()

  @Test fun refreshErrorIsPresentedBeforeTheWorkerCopiesDiagnostics() {
    val flow = File("src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt").readText()
      .substringAfter("private fun reportSnapshotRefreshFailure(").substringBefore("private val foregroundServiceStartQueued")
    val worker = Regex("""(?m)^ +Thread \{""").find(flow)?.range?.first ?: error("missing background worker")
    val copy = flow.indexOf("mirrorDiagnosticsToShared(")
    assertTrue(flow.indexOf("activity.showGuide()") in 0 until worker)
    assertTrue(worker in 0 until copy)
    assertTrue(flow.indexOf("if (!isCurrentEngineFlow(generation))", copy) in copy until flow.indexOf("replaceFailureHint("))
  }

  @Test fun waitUsesOnlyElapsedTimeAndClampsTheLastSleep() {
    var elapsed = 1_000L
    var wall = 5_000L
    val waits = mutableListOf<Long>()
    assertFalse(awaitSnapshotTransactionSettled(
      budgetMs = 1_025, pollStepMs = 1_000, now = { elapsed },
      sleep = { waits += it; elapsed += it; wall += if (waits.size == 1) -60_000 else 120_000 },
      transactionActive = { true },
    ))
    assertTrue(wall > 5_000)
    assertTrue(waits == listOf(1_000L, 25L))
  }

  @Test fun destroyedActivityReleasesOnlyItsOwnRetry() {
    val first = StartupFlowOwnership()
    val owner = first.begin()!!
    first.finish(owner)
    val stale = RepairState.reserveRetry(owner)!!
    first.invalidate(destroy = true)
    assertFalse(RepairState.retryPending)
    // Activity generations may have the same numeric value.
    val next = StartupFlowOwnership().begin()!!
    val current = RepairState.reserveRetry(next)!!
    owner.cancel()
    assertFalse(RepairState.finishRetry(stale))
    assertTrue(RepairState.ownsRetry(current))
    assertTrue(RepairState.finishRetry(current))
  }

  @Test fun aLaterStartCancelsAQueuedRetryEvenIfTheRunnableNeverFires() {
    val flow = StartupFlowOwnership()
    val owner = flow.begin()!!
    flow.finish(owner)
    val stale = RepairState.reserveRetry(owner)!!
    assertTrue(RepairState.retryPending)
    val next = flow.begin()!!
    assertFalse(RepairState.retryPending)
    val current = RepairState.reserveRetry(next)!!
    assertFalse(RepairState.finishRetry(stale))
    assertTrue(RepairState.finishRetry(current))
  }

  @Test fun setupFailureAndCancelledLaunchReleaseOwnershipBeforeAnotherStart() {
    val flow = StartupFlowOwnership()
    val first = flow.begin()!!
    assertTrue(runCatching { flow.launchWorker(first) { error("view setup failed") } }.isFailure)
    assertFalse(flow.running)
    val second = flow.begin()!!
    flow.launchWorker(second) { false }
    assertFalse(flow.running)
    val third = flow.begin()!!
    flow.launchWorker(third) { true }
    assertTrue(flow.running)
    flow.finish(third)
    assertFalse(flow.running)
  }
}
