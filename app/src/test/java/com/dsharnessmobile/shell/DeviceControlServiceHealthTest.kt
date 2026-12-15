package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure JVM tests verifying issue #1958 accessibility crash/unbind/disabled health classification. */
class DeviceControlServiceHealthTest {

  @Test
  fun `connected service reports connected state and bilingual guidance`() {
    val snapshot = DeviceControlService.classifyHealth(
      systemEnabled = true,
      instanceConnected = true,
      lastConnectedAtMs = 1_000L,
      lastDisconnectedAtMs = 0L,
      lastDisconnectReason = null,
    )
    assertEquals(DeviceControlService.HEALTH_CONNECTED, snapshot.state)
    assertTrue(snapshot.hintZh.contains("已开启"))
    assertTrue(snapshot.hintEn.contains("is on"))
  }

  @Test
  fun `disabled system switch reports disabled state`() {
    val snapshot = DeviceControlService.classifyHealth(
      systemEnabled = false,
      instanceConnected = false,
      lastConnectedAtMs = 1_000L,
      lastDisconnectedAtMs = 2_000L,
      lastDisconnectReason = "unbind",
    )
    assertEquals(DeviceControlService.HEALTH_DISABLED, snapshot.state)
    assertTrue(snapshot.hintZh.contains("未开启"))
    assertTrue(snapshot.hintEn.contains("is off"))
  }

  @Test
  fun `enabled system switch with no prior connect reports never-connected state`() {
    val snapshot = DeviceControlService.classifyHealth(
      systemEnabled = true,
      instanceConnected = false,
      lastConnectedAtMs = 0L,
      lastDisconnectedAtMs = 0L,
      lastDisconnectReason = null,
    )
    assertEquals(DeviceControlService.HEALTH_NEVER_CONNECTED, snapshot.state)
    assertTrue(snapshot.hintZh.contains("从未绑定"))
    assertTrue(snapshot.hintEn.contains("never bound"))
    assertFalse(snapshot.hintZh.contains("受限设置"))
    assertFalse(snapshot.hintEn.contains("restricted settings", ignoreCase = true))
  }

  @Test
  fun `prior connect without subsequent teardown reports crashed state`() {
    val noReason = DeviceControlService.classifyHealth(
      systemEnabled = true,
      instanceConnected = false,
      lastConnectedAtMs = 5_000L,
      lastDisconnectedAtMs = 0L,
      lastDisconnectReason = null,
    )
    assertEquals(DeviceControlService.HEALTH_CRASHED, noReason.state)
    assertTrue(noReason.hintZh.contains("异常终止"))
    assertTrue(noReason.hintEn.contains("terminated unexpectedly"))
    assertTrue(noReason.hintZh.contains("没有正常解绑记录"))
    assertTrue(noReason.hintZh.contains("可能"))
    assertTrue(noReason.hintEn.contains("No clean disconnect was recorded"))
    assertTrue(noReason.hintEn.contains("may have terminated"))

    val staleDisconnect = DeviceControlService.classifyHealth(
      systemEnabled = true,
      instanceConnected = false,
      lastConnectedAtMs = 5_000L,
      lastDisconnectedAtMs = 4_000L,
      lastDisconnectReason = "unbind",
    )
    assertEquals(DeviceControlService.HEALTH_CRASHED, staleDisconnect.state)
  }

  @Test
  fun `clean unbind after last connect reports disconnected state with reason`() {
    val snapshot = DeviceControlService.classifyHealth(
      systemEnabled = true,
      instanceConnected = false,
      lastConnectedAtMs = 5_000L,
      lastDisconnectedAtMs = 6_000L,
      lastDisconnectReason = "unbind",
    )
    assertEquals(DeviceControlService.HEALTH_DISCONNECTED, snapshot.state)
    assertTrue(snapshot.hintZh.contains("原因=unbind"))
    assertTrue(snapshot.hintEn.contains("reason=unbind"))
    assertNotEquals(DeviceControlService.HEALTH_CRASHED, snapshot.state)
  }
}
