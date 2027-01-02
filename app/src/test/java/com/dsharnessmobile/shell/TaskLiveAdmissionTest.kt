package com.dsharnessmobile.shell

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TaskLiveAdmissionTest {
  @After fun clearLaunch() { EngineEndpoint.invalidate() }

  @Test fun confirmedFreshRestartAdmitsGenuineRowsEvenAfterWallClockRollback() {
    val scope = LiveTaskScope()
    fun active(stopped: Boolean = false) = scope.active(EngineEndpoint.notifyLaunch, stopped)
    EngineEndpoint.beginBinding("a")
    EngineEndpoint.markGeneration(1000L)
    assertTrue(EngineEndpoint.publishReportedPort(4145, 1000L, "a"))
    assertEquals("a", active())
    scope.retire(EngineEndpoint.notifyLaunch)
    scope.retire(null) // No binding at a later observation must not clear A's tombstone.
    assertNull(active(stopped = true))
    assertNull(active()) // Resetting the stop preference alone cannot resuscitate A.
    EngineEndpoint.beginBinding("b")
    EngineEndpoint.markGeneration(500L)
    assertNull(active())
    assertFalse(EngineEndpoint.publishReportedPort(4145, 500L, "a")) // stale proof, even with B's timestamp
    assertTrue(EngineEndpoint.publishReportedPort(4145, 500L, "b"))
    val current = requireNotNull(active())
    val lateA = LiveRun("s", "same-id", "a", 4, start = 1200L)
    val genuineB = LiveRun("s", "same-id", "b", 4, start = 510L)
    assertTrue(scope.owns(current, genuineB.launch))
    assertFalse(scope.owns(current, lateA.launch))
    assertFalse(scope.owns(current, null)) // Legacy card without a proven writer must retire.
    assertFalse(genuineB.matches(lateA.session, lateA.id, lateA.launch))
    assertFalse(genuineB.matches("s", "previous-run", "b"))
    assertTrue(genuineB.matches("s", "same-id", "b"))
    EngineEndpoint.invalidate()
    assertNull(active())
    assertTrue(EngineEndpoint.adoptConfirmedPort(4145))
    assertNull(active()) // A browser mirror has a port, not a managed journal writer.
  }

  @Test fun anExplicitStopCanRetireAnEngineStillBinding() {
    val scope = LiveTaskScope()
    EngineEndpoint.beginBinding("starting")
    scope.retire(EngineEndpoint.notifyLaunch)
    EngineEndpoint.markGeneration(1000L)
    assertTrue(EngineEndpoint.publishReportedPort(4145, 1000L, "starting"))
    assertNull(scope.active(EngineEndpoint.notifyLaunch, stopped = false))
  }

  @Test fun aRealChildExitRetiresItsCardsWithoutASuccessorAndClosesItsJournalGate() {
    val scope = LiveTaskScope()
    val a = EngineEndpoint.NotifyLaunch("a", confirmed = true)
    val command = if (System.getProperty("os.name", "").startsWith("Windows")) "java.exe" else "java"
    val child = ProcessBuilder(File(System.getProperty("java.home"), "bin/$command").absolutePath, "-version")
      .redirectErrorStream(true).start()
    val exited = requireNotNull(awaitManagedLiveExit(child, a.id))
    assertEquals("a", exited)
    assertTrue(scope.recordExit(exited, null, a.id))
    assertEquals("a", scope.exitedCards(null, a.id))
    assertNull(scope.active(a, stopped = false)) // Even a stale confirmed endpoint cannot re-arm A.
  }

  @Test fun transientMissingEndpointOrFailedWaitDoesNotRetireTheCard() {
    val scope = LiveTaskScope()
    val a = EngineEndpoint.NotifyLaunch("a", confirmed = true)
    fun child(failure: RuntimeException) = object : Process() {
      override fun getOutputStream() = ByteArrayOutputStream()
      override fun getInputStream() = ByteArrayInputStream(byteArrayOf())
      override fun getErrorStream() = ByteArrayInputStream(byteArrayOf())
      override fun waitFor(): Int = throw failure
      override fun exitValue(): Int = error("No exit proof")
      override fun destroy() = Unit
    }
    assertNull(scope.exitedCards(null, a.id))
    assertNull(scope.exitedCards(a.copy(confirmed = false), a.id))
    assertNull(awaitManagedLiveExit(child(IllegalStateException("wait failed")), a.id))
    assertNull(scope.exitedCards(null, a.id))
    assertEquals(a.id, scope.active(a, stopped = false))
  }

  @Test fun delayedOldExitCannotCancelASuccessorEvenWithTheSameConversationAndRunId() {
    val scope = LiveTaskScope()
    val a = EngineEndpoint.NotifyLaunch("a", confirmed = true)
    val b = EngineEndpoint.NotifyLaunch("b", confirmed = true)
    val newCard = LiveRun("chat", "run", b.id, 1, 100L)
    assertFalse(scope.recordExit(a.id, b, newCard.launch))
    assertNull(scope.exitedCards(b, newCard.launch))
    assertEquals(b.id, scope.active(b, stopped = false))
    assertFalse(newCard.matches("chat", "run", a.id))
  }

  @Test fun anExitObservedWhileSuccessorBindsRemainsPendingUntilNoSuccessorIsKnown() {
    val scope = LiveTaskScope()
    val a = "a"
    val b = EngineEndpoint.NotifyLaunch("b", confirmed = false)
    assertTrue(scope.recordExit(a, b, a))
    assertNull(scope.exitedCards(b, a))
    assertEquals(a, scope.exitedCards(null, a))
    assertTrue(scope.recordExit(b.id, b, a))
    assertEquals(a, scope.exitedCards(b, a))
  }
}
