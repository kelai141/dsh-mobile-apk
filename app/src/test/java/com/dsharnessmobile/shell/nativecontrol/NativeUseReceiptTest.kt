package com.dsharnessmobile.shell.nativecontrol

import org.json.JSONObject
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
}
