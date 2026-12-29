package com.dsharnessmobile.shell

import android.view.View
import android.view.WindowManager
import java.lang.reflect.Proxy
import java.util.IdentityHashMap
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression test for OverlayWindows.yieldInteraction() local LayoutParams revert on WMS failure.
 */
class OverlayWindowsYieldRollbackTest {

  private data class Frame(val flags: Int, val alpha: Float)

  private fun params(flags: Int, alpha: Float) = WindowManager.LayoutParams().apply {
    this.flags = flags
    this.alpha = alpha
    x = 10; y = 20; width = 300; height = 80
  }

  @Test
  fun failedYieldRestoresFailedSlotsLocalParamsEvenWhenRollbackUpdateAlsoFails() {
    val applied = IdentityHashMap<View, Frame>()
    val card = View(null)
    val composer = View(null)
    var failComposerUpdates = 2 // 1st fails yield, 2nd fails immediate rollback

    val wm = Proxy.newProxyInstance(
      WindowManager::class.java.classLoader,
      arrayOf(WindowManager::class.java),
    ) { proxy, method, args ->
      when (method.name) {
        "addView" -> {
          val v = args!![0] as View
          val p = args[1] as WindowManager.LayoutParams
          applied[v] = Frame(p.flags, p.alpha)
          null
        }
        "updateViewLayout" -> {
          val v = args!![0] as View
          val p = args[1] as WindowManager.LayoutParams
          if (v === composer && failComposerUpdates > 0) {
            failComposerUpdates--
            throw IllegalStateException("simulated WMS failure")
          }
          applied[v] = Frame(p.flags, p.alpha)
          null
        }
        "removeView", "removeViewImmediate" -> {
          applied.remove(args!![0] as View)
          null
        }
        "hashCode" -> System.identityHashCode(proxy)
        "equals" -> proxy === args!![0]
        "toString" -> "FakeWM"
        else -> error("unexpected call: ${method.name}")
      }
    } as WindowManager

    val holder = OverlayWindows(wm) { }
    val origCardFlags = WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
    val origComposerFlags = WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
    assertTrue(holder.add(OverlayWindows.Slot.CARD, card, params(origCardFlags, 0.9f)))
    assertTrue(holder.add(OverlayWindows.Slot.COMPOSER, composer, params(origComposerFlags, 1.0f)))

    assertNull("yield must return null on WMS update failure", holder.yieldInteraction())

    // Even before any deferred retry succeeds, the composer slot's local LayoutParams must NOT
    // retain the aborted yielded flags (NOT_FOCUSABLE | NOT_TOUCHABLE) and alpha=0f.
    val composerParams = holder.params(OverlayWindows.Slot.COMPOSER)!!
    assertEquals("failed slot's local flags must be reverted immediately", origComposerFlags, composerParams.flags)
    assertEquals("failed slot's local alpha must be reverted immediately", 1.0f, composerParams.alpha, 0f)
    assertEquals("WMS never applied yielded state to composer", Frame(origComposerFlags, 1.0f), applied[composer])
  }
}
