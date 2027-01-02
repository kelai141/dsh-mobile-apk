package com.dsharnessmobile.shell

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
}
