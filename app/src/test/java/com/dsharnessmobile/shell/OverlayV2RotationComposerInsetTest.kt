package com.dsharnessmobile.shell

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression test ensuring OverlayV2.onConfigurationChanged preserves the composer's 12dp bottom gap.
 */
class OverlayV2RotationComposerInsetTest {

  private val v2 = listOf(
      File("src/main/java/com/dsharnessmobile/shell/OverlayV2.kt"),
      File("app/src/main/java/com/dsharnessmobile/shell/OverlayV2.kt"),
    ).first { it.isFile }.readText()

  @Test
  fun failedConfigurationAndPickerUpdatesLeavePositionRetryable() {
    val config = v2.substringAfter("internal fun onConfigurationChanged()").substringBefore("private fun scheduleRender()")
    val picker = v2.substringAfter("private fun syncComposerWithPicker(").substringBefore("private fun chipRowTop(")
    val failure = "if (!windows.update(OverlayWindows.Slot.COMPOSER, lp))"
    for (block in listOf(config.substringAfter("composerParams?.let { lp ->"), picker)) {
      val saved = block.indexOf("val previousY = lp.y")
      val assigned = block.indexOf("lp.y = ", saved)
      val submitted = block.indexOf(failure)
      assertTrue(saved >= 0 && assigned > saved && submitted > assigned)
      assertTrue(block.indexOf("lp.y = previousY") > submitted)
    }
    assertTrue(config.substringAfter(failure).contains("syncChipWindows()"))
    assertTrue(picker.contains("target != lp.y || lp.softInputMode != mode"))
    assertTrue(picker.substringAfter(failure).contains("lp.softInputMode = previousMode"))
  }

  @Test
  fun configurationChangeUsesComposerBottomPxNotRawNavBarPx() {
    val config = v2.substringAfter("internal fun onConfigurationChanged()").substringBefore("private fun scheduleRender()")
    val composerBlock = config.substringAfter("composerParams?.let { lp ->").substringBefore("windows.update(OverlayWindows.Slot.COMPOSER, lp)")
    assertTrue(
      "rotation must keep the 12dp bottom gap via OverlayWindowFrames.composerBottomPx(s)",
      composerBlock.contains("lp.y = OverlayWindowFrames.composerBottomPx(s)"),
    )
    assertFalse(
      "rotation must not drop the 12dp bottom gap by assigning raw s.navBarPx",
      composerBlock.contains("lp.y = s.navBarPx"),
    )
  }
}
