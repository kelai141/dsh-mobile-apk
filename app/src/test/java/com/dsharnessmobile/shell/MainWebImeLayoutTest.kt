package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import java.io.File

class MainWebImeLayoutTest {
  @Test fun fullHeightWindowConsumesTheDestinationInset() {
    assertEquals(80, remainingImeOverlap(800, 720, 80))
    assertEquals(300, remainingImeOverlap(800, 500, 300))
  }

  @Test fun alreadyResizedWindowConsumesOnlyRemainingOverlap() {
    assertEquals(40, remainingImeOverlap(540, 500, 300))
    assertEquals(0, remainingImeOverlap(500, 500, 300))
    assertEquals(0, remainingImeOverlap(475, 500, 300))
  }

  @Test fun partialLayoutAndReversalOnlyConsumeTheUncoveredPortion() {
    assertEquals(listOf(0, 300, 100, 0, 0), listOf(
      remainingImeOverlap(800, 800, 0),
      remainingImeOverlap(800, 500, 300),
      remainingImeOverlap(600, 500, 300),
      remainingImeOverlap(600, 600, 0),
      remainingImeOverlap(800, 800, 0),
    ))
  }

  @Test fun webInsetsUseDestinationAndSettledValuesWithoutForwardingAnimationFrames() {
    val src = File("src/main/java/com/dsharnessmobile/shell/MainActivity.kt").readText()
    val listener = src.substringAfter("ViewCompat.setOnApplyWindowInsetsListener(root)")
      .substringBefore("ViewCompat.requestApplyInsets(root)")
    assertTrue(listener.substringBefore("override fun onProgress(").contains("updateWebIme(ime)"))
    val progress = listener.substringAfter("override fun onProgress(").substringBefore("override fun onEnd(")
    assertTrue(progress.contains("WindowInsetsCompat = insets"))
    assertFalse(progress.contains("scheduleWebInsetsPush"))
    assertFalse(progress.contains("updateWebIme("))
    val end = listener.substringAfter("override fun onEnd(")
    assertTrue(end.contains("imeAnimations.isNotEmpty()"))
    assertTrue(end.contains("updateWebIme(ime)"))
    assertTrue(src.contains("pushWebInsets(force = false)"))
    assertTrue(src.contains("if (!force && lastWebInsetsScript == insetsScript) return"))
    assertTrue(src.contains("pushWebInsets(view)"))
  }

  @Test fun hidingImeClearsTheMargin() {
    assertEquals(0, remainingImeOverlap(800, 500, 0))
  }
}
