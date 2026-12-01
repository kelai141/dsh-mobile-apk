package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * 本地文档通道（issue #262 免责门：免责声明走 APK 内 assets）的判据回归。
 *
 * 与 [ExternalLinksTest] 同形：页面只能点名 key，登记表在壳侧；
 * 差异是有意为之——这里不存在 https 判据（assets 不是外链），判据是「登记在册」。
 */
class LocalDocsTest {

  @Test
  fun `disclaimer key is registered`() {
    val keys = LocalDocs.keys()
    assertTrue("免责声明入口必须在册", keys.contains(LocalDocs.ROOT_DISCLAIMER))
  }

  @Test
  fun `registered key resolves to an asset path`() {
    val verdict = LocalDocs.classify(LocalDocs.ROOT_DISCLAIMER)
    assertTrue(verdict is LocalDocVerdict.Openable)
    assertTrue(
      "登记值必须是 APK assets 内路径",
      (verdict as LocalDocVerdict.Openable).path.startsWith("docs/"),
    )
  }

  @Test
  fun `unknown keys are refused`() {
    assertEquals(LocalDocVerdict.UnknownKey, LocalDocs.classify(""))
    assertEquals(LocalDocVerdict.UnknownKey, LocalDocs.classify("shizuku-download"))
    // 与 ExternalLinks 不同名：外链 key 不得在本通道撞名（页面传错通道时 fail-closed）。
    assertEquals(LocalDocVerdict.UnknownKey, LocalDocs.classify("https://evil.example/doc.html"))
  }

  @Test
  fun `verdicts are distinguishable`() {
    val openable: LocalDocVerdict = LocalDocVerdict.Openable("docs/x.html")
    val unknown: LocalDocVerdict = LocalDocVerdict.UnknownKey
    assertNotEquals(openable, unknown)
  }

  /**
   * 线程纪律契约（2026-09-30 用户实测「点免责声明闪退」的回归钉）。
   *
   * `open()` 由 JavaBridge 线程调用，WebView/AlertDialog 必须在**主线程**创建——
   * 旧实现直接在该线程 `WebView(activity)` + `show()`，bridge 回包带回
   * IllegalStateException 后**进程仍然原生崩溃**（用户看到的闪退）。
   * 判据：open() 体内必须出现 runOnUiThread，且 WebView 构造出现在它之后。
   */
  @Test
  fun `open marshals webview and dialog to the main thread`() {
    val source = listOf(
      File("src/main/java/com/dsharnessmobile/shell/LocalDocs.kt"),
      File("app/src/main/java/com/dsharnessmobile/shell/LocalDocs.kt"),
    ).firstOrNull { it.isFile }
      ?: throw AssertionError("找不到 LocalDocs.kt")
    val text = source.readText()
    val body = Regex("fun open\\([\\s\\S]*?\\n  \\}")
      .find(text)?.value ?: throw AssertionError("找不到 open 函数体")
    val postedAt = body.indexOf("runOnUiThread")
    val webviewAt = body.indexOf("WebView(activity)")
    assertTrue("open() 必须把 UI 组装 marshal 到主线程（runOnUiThread）", postedAt >= 0)
    assertTrue("WebView 必须在 runOnUiThread 之内创建（顺序钉死）", webviewAt > postedAt)
    assertTrue("AlertDialog 必须在 runOnUiThread 之内创建", body.indexOf("AlertDialog.Builder") > postedAt)
    assertTrue("UI 组装必须抓 Throwable（Error 也要拦住，否则又是进程级闪退）", body.contains("catch (t: Throwable)"))
    assertTrue("必须监听滚动到底部", body.contains("setOnScrollChangeListener"))
    assertTrue("必须启动 5 秒倒计时", body.contains("postDelayed(tick, 1000L)"))
    assertTrue("关闭时必须清理 Handler 倒计时防泄漏", body.contains("removeCallbacksAndMessages(null)"))
    assertTrue("确定后必须由壳侧落盘同意", body.contains("RootGrant.setConsent(activity, true)"))
    assertTrue("点弹窗外部不得误关闭", body.contains("setCanceledOnTouchOutside(false)"))
  }

  @Test
  fun `disclaimer gate requires both scrolling to bottom and 5s countdown`() {
    var s = DisclaimerGateState()
    assertEquals(5, LocalDocs.DISCLAIMER_WAIT_SECONDS)
    assertFalse("初始态不得可确定", s.canConfirm)
    assertFalse("仅滚到底部但倒计时未完不得可确定", s.onReachedBottom().canConfirm)

    // 先等满 5 秒但未滚动到底部：仍不可确定。
    repeat(5) { s = s.onTick() }
    assertEquals(0, s.remainingSeconds)
    assertFalse("倒计时归零但未滚到底部不得可确定", s.canConfirm)
    // 再多 tick 不得变成负数。
    assertEquals(0, s.onTick().remainingSeconds)

    // 补齐滚到底部后解锁确定。
    s = s.onReachedBottom()
    assertTrue("滚到底部且倒计时归零后必须可确定", s.canConfirm)

    // 反序：先滚到底部，逐秒递减到第 5 秒才解锁。
    var s2 = DisclaimerGateState().onReachedBottom()
    repeat(4) {
      s2 = s2.onTick()
      assertFalse("倒计时未满 5 秒不得提前解锁", s2.canConfirm)
    }
    s2 = s2.onTick()
    assertTrue("第 5 秒结束且已到底部必须解锁", s2.canConfirm)
  }

  @Test
  fun `isScrolledToBottom fails closed before layout and honors bottom slop`() {
    assertFalse("视口未就绪 fail-closed", isScrolledToBottom(0, 0, 1000, 16))
    assertFalse("内容未就绪 fail-closed", isScrolledToBottom(0, 500, 0, 16))
    assertFalse("未滑到底部", isScrolledToBottom(0, 500, 1200, 16))
    assertFalse("差 1px 仍未到底部", isScrolledToBottom(683, 500, 1200, 16))
    assertTrue("进入底部容差即判到底部", isScrolledToBottom(684, 500, 1200, 16))
    assertTrue("一屏能放下的短文档排版完成后不卡死", isScrolledToBottom(0, 600, 480, 0))
    assertFalse("负数 scrollY 按 0 处理", isScrolledToBottom(-50, 500, 1200, 16))
  }

  @Test
  fun `disclaimer confirm button and status labels reflect gate state bilingually`() {
    val bothPending = DisclaimerGateState(reachedBottom = false, remainingSeconds = 5)
    assertEquals("请先滑到底部 (5s)", disclaimerConfirmButtonText(bothPending, english = false))
    assertEquals("Scroll to bottom (5s)", disclaimerConfirmButtonText(bothPending, english = true))

    val scrollOnly = DisclaimerGateState(reachedBottom = false, remainingSeconds = 0)
    assertEquals("请先滑到底部", disclaimerConfirmButtonText(scrollOnly, english = false))
    assertEquals("Scroll to bottom", disclaimerConfirmButtonText(scrollOnly, english = true))

    val timerOnly = DisclaimerGateState(reachedBottom = true, remainingSeconds = 3)
    assertEquals("确定 (3s)", disclaimerConfirmButtonText(timerOnly, english = false))
    assertEquals("Confirm (3s)", disclaimerConfirmButtonText(timerOnly, english = true))

    val ready = DisclaimerGateState(reachedBottom = true, remainingSeconds = 0)
    assertEquals("确定", disclaimerConfirmButtonText(ready, english = false))
    assertEquals("Confirm", disclaimerConfirmButtonText(ready, english = true))
    assertEquals("同意并开启", disclaimerConfirmButtonText(ready, english = false, enableOnConfirm = true))
    assertEquals("Agree & enable", disclaimerConfirmButtonText(ready, english = true, enableOnConfirm = true))
    assertEquals("同意并开启 (3s)", disclaimerConfirmButtonText(timerOnly, english = false, enableOnConfirm = true))
    assertEquals("Agree & enable (3s)", disclaimerConfirmButtonText(timerOnly, english = true, enableOnConfirm = true))
    assertTrue(disclaimerScrollStatusText(ready, english = false).contains("已读到底部"))
    assertTrue(disclaimerTimerStatusText(ready, english = false).contains("倒计时完成"))
    assertTrue(disclaimerScrollStatusText(ready, english = true).contains("Scrolled"))
    assertTrue(disclaimerTimerStatusText(ready, english = true).contains("Timer done"))
  }
}
