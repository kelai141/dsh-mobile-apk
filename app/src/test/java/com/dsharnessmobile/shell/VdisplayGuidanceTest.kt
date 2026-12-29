package com.dsharnessmobile.shell

import com.dsharnessmobile.shell.nativecontrol.CuaPlatform
import com.dsharnessmobile.shell.nativecontrol.CuaRuntimeStatus
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VdisplayGuidanceTest {
  private fun checkCopy(api: Int, state: CuaRuntimeStatus, zh: String, en: String) {
    for (english in listOf(false, true)) {
      val copy = managedVdisplayGuidance(state, CuaPlatform(api).realAccessibilityOnly, english)
      if (api >= 30 && state.enabled && !state.connectorReady && state.scope != ScreenScope.REAL_ONLY) {
        assertFalse(copy, copy.contains(if (english) "Accessibility" else "无障碍"))
        assertFalse(copy, copy.contains(if (english) "create" else "创建"))
      } else {
        assertTrue(copy, copy.contains(if (english) "model" else "模型"))
      }
      assertTrue(copy, copy.contains(if (english) en else zh))
      assertFalse(copy, listOf("点创建", "点击创建", "新建屏幕", "点击新建", "tap", "click", "button")
        .any { copy.contains(it, ignoreCase = true) })
    }
  }

  @Test fun offAndDisconnectedExplainHowToEnableOnDemandCreation() {
    // The disabled status carries no scope or connector facts.
    checkCopy(35, CuaRuntimeStatus(false, false, "1"), "开启手机控制", "Enable phone control")
    for (accessibility in listOf(false, true)) {
      val disconnected = CuaPlatform(35).status(true, "1", ScreenScope.VIRTUAL_ONLY, accessibility, shell = false)
      assertFalse(disconnected.connectorReady)
      checkCopy(35, disconnected, "连接已授权的 Shizuku", "Connect an authorized Shizuku")
    }
  }

  @Test fun readyAndRealOnlyFollowScreenSelection() {
    fun ready(scope: ScreenScope) = CuaPlatform(30).status(true, "2", scope, accessibility = false, shell = true)
    checkCopy(30, ready(ScreenScope.VIRTUAL_ONLY), "按需请求", "as needed")
    checkCopy(30, ready(ScreenScope.ALL), "明确选择虚拟屏", "when the model selects it")
    checkCopy(30, ready(ScreenScope.REAL_ONLY), "无法创建虚拟屏", "Real only")
    val accessibilityOnly = CuaPlatform(30).status(true, "2", ScreenScope.ALL, accessibility = true, shell = false)
    assertTrue(accessibilityOnly.connectorReady)
    assertFalse(accessibilityOnly.allows("virtual-1"))
    checkCopy(30, accessibilityOnly, "无法创建虚拟屏", "Real only")
  }

  @Test fun oldAndroidDoesNotOfferVirtualCreationEvenWhenOffOrAllScreensIsSaved() {
    for (api in 28..29) {
      checkCopy(api, CuaRuntimeStatus(false, false, "3"), "Android 11", "Android 11")
      for (scope in ScreenScope.entries) {
        val state = CuaPlatform(api).status(true, "3", scope, accessibility = true, shell = true)
        checkCopy(api, state, "无障碍", "Accessibility")
      }
    }
  }
}
