package com.dsharnessmobile.shell.nativecontrol

import com.dsharnessmobile.shell.VdisplayController.IdleUse
import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class NativeUseReceiptTest {
  @Test fun refreshesOnlySuccessfulCompletedOperations() {
    var uses = 0
    for (executed in listOf("no", "unknown", "yes")) {
      for (ok in listOf(false, true)) {
        val receipt = JSONObject().put("ok", ok).put("executed", executed)
        val before = uses
        assertSame(receipt, recordNativeUse(receipt) { uses++ })
        assertEquals(if (ok && executed == "yes") 1 else 0, uses - before)
        assertSame(receipt, recordNativeUse(receipt, null))
      }
    }
    recordNativeUse(JSONObject()) { uses++ }
    assertEquals(1, uses)
  }

  @Test fun successfulUseRenewsTheFullIdleWindow() {
    val usage = IdleUse(7L, 0L)
    val receipt = JSONObject().put("ok", true).put("executed", "yes")
    assertFalse(usage.expired(588_000L))
    recordNativeUse(receipt) { usage.renew(7L, 588_000L) }
    assertFalse(usage.expired(630_000L)) // Reaper tick 42 seconds after the last capture.
    assertFalse(usage.expired(1_187_999L))
    assertTrue(usage.expired(1_188_000L))
  }

  @Test fun idleDeniedAndUnknownDoNotExtendTheDeadline() {
    val usage = IdleUse(7L, 0L)
    assertFalse(usage.expired(599_999L))
    for (executed in listOf("no", "unknown", "yes")) {
      val receipt = JSONObject().put("ok", false).put("executed", executed)
      recordNativeUse(receipt) { usage.renew(7L, 599_999L) }
    }
    assertTrue(usage.expired(600_000L))
  }

  @Test fun delayedSuccessDoesNotRenewReplacementAtTheSameAlias() {
    val replacement = IdleUse(8L, 30_000L)
    val receipt = JSONObject().put("ok", true).put("executed", "yes")
    recordNativeUse(receipt) { replacement.renew(7L, 610_000L) }
    assertTrue(replacement.expired(630_000L))
  }
}
