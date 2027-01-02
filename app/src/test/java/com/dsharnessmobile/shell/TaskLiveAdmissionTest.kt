package com.dsharnessmobile.shell

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TaskLiveAdmissionTest {
  @Test fun delayedStartDoesNotReopenCardWhileStoppingOrRearming() {
    // Even a row written late by a stopped host, after the shutdown timestamp, is old.
    assertFalse(liveTaskAllowed(ts = 130L, generation = 100L, shutdownAt = 120L, stopped = true))
    assertFalse(liveTaskAllowed(ts = 130L, generation = 100L, shutdownAt = 120L, stopped = false))
    assertFalse(liveTaskAllowed(ts = 130L, generation = 0L, shutdownAt = 120L, stopped = false))
    assertFalse(liveTaskAllowed(ts = 130L, generation = 1L, shutdownAt = 120L, stopped = false))
  }

  @Test fun confirmedFreshRestartOnlyAcceptsItsOwnRows() {
    assertFalse(liveTaskAllowed(ts = 130L, generation = 140L, shutdownAt = 120L, stopped = false))
    assertFalse(liveTaskAllowed(ts = 145L, generation = 140L, shutdownAt = 120L, stopped = true))
    assertTrue(liveTaskAllowed(ts = 145L, generation = 140L, shutdownAt = 120L, stopped = false))
  }
}
