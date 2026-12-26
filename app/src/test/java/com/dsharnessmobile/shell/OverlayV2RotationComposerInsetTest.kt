package com.dsharnessmobile.shell

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression test ensuring OverlayV2.onConfigurationChanged preserves the composer's 12dp bottom gap.
 */
class OverlayV2RotationComposerInsetTest {

  @Test
  fun configurationChangeUsesComposerBottomPxNotRawNavBarPx() {
    val v2 = listOf(
      File("src/main/java/com/dsharnessmobile/shell/OverlayV2.kt"),
      File("app/src/main/java/com/dsharnessmobile/shell/OverlayV2.kt"),
    ).first { it.isFile }.readText()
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
