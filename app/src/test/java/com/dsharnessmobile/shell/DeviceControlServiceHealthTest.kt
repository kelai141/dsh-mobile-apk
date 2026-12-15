package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure JVM tests verifying issue #1958 accessibility disconnect/unbind/disabled health classification. */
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
    assertTrue(snapshot.hintZh.contains("尚无成功连接记录"))
    assertTrue(snapshot.hintEn.contains("No successful connection"))
  }

  @Test
  fun `prior connect without subsequent teardown reports unknown cause`() {
    val noReason = DeviceControlService.classifyHealth(
      systemEnabled = true,
      instanceConnected = false,
      lastConnectedAtMs = 5_000L,
      lastDisconnectedAtMs = 0L,
      lastDisconnectReason = null,
    )
    assertEquals(DeviceControlService.HEALTH_UNKNOWN_DISCONNECT, noReason.state)
    assertTrue(noReason.hintZh.contains("原因未知"))
    assertTrue(noReason.hintEn.contains("cause is unknown"))

    val staleDisconnect = DeviceControlService.classifyHealth(
      systemEnabled = true,
      instanceConnected = false,
      lastConnectedAtMs = 5_000L,
      lastDisconnectedAtMs = 4_000L,
      lastDisconnectReason = "unbind",
    )
    assertEquals(DeviceControlService.HEALTH_UNKNOWN_DISCONNECT, staleDisconnect.state)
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
    assertTrue(snapshot.hintZh.contains("已解绑"))
    assertTrue(snapshot.hintEn.contains("was unbound"))
    assertNotEquals(DeviceControlService.HEALTH_UNKNOWN_DISCONNECT, snapshot.state)
  }

  @Test
  fun `unreadable switch does not imply enabled or disabled`() {
    val state = DeviceControlService.classifyHealth(null, false, 10L, 11L, "unbind")
    assertEquals(DeviceControlService.HEALTH_UNKNOWN_SWITCH, state.state)
    assertTrue(state.hintZh.contains("无法读取系统开关"))
  }

  @Test
  fun `destroy is recorded but unknown reasons are not treated as evidence`() {
    val destroyed = DeviceControlService.classifyHealth(true, false, 10L, 11L, "destroy")
    assertTrue(destroyed.hintZh.contains("已销毁"))
    for (reason in listOf(null, "", "unexpected")) {
      val state = DeviceControlService.classifyHealth(true, false, 10L, 11L, reason)
      assertEquals(DeviceControlService.HEALTH_UNKNOWN_DISCONNECT, state.state)
    }
  }
}
