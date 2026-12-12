package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Test

class FullScreenDisplayTest {
  @Test fun onlyTheCameraReservationIsOptional() {
    assertEquals(0, FullScreenDisplay.edge(0, 0, false))
    assertEquals(126, FullScreenDisplay.edge(0, 126, false))
    assertEquals(0, FullScreenDisplay.edge(0, 126, true))
    assertEquals(64, FullScreenDisplay.edge(64, 126, true))
    assertEquals(144, FullScreenDisplay.edge(144, 126, false))
  }
}
