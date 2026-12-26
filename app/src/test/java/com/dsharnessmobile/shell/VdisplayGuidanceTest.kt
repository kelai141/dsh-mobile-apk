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
      assertTrue(copy, copy.contains(if (english) "model" else "模型"))
      assertTrue(copy, copy.contains(if (english) en else zh))
      assertFalse(copy, listOf("点创建", "点击创建", "新建屏幕", "点击新建", "tap", "click", "button")
        .any { copy.contains(it, ignoreCase = true) })
    }
  }

  @Test fun offAndDisconnectedExplainHowToEnableOnDemandCreation() {
    // The disabled status carries no scope or connector facts.
    checkCopy(35, CuaRuntimeStatus(false, false, "1"), "开启手机控制", "Enable phone control")
    checkCopy(35, CuaRuntimeStatus(true, false, "1"), "已授权的无障碍或 Shizuku", "authorized Accessibility or Shizuku")
  }

  @Test fun readyAndRealOnlyFollowScreenSelection() {
    fun ready(scope: ScreenScope) = CuaPlatform(30).status(true, "2", scope, accessibility = true, shell = false)
    checkCopy(30, ready(ScreenScope.VIRTUAL_ONLY), "按需请求", "as needed")
    checkCopy(30, ready(ScreenScope.ALL), "明确选择虚拟屏", "when the model selects it")
    checkCopy(30, ready(ScreenScope.REAL_ONLY), "无法创建虚拟屏", "Real only")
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
