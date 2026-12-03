package com.dsharnessmobile.shell

import java.util.concurrent.atomic.AtomicInteger

/**
 * 引擎页导航前的鉴权 cookie 注入：**绝不在主线程调用同步 CookieManager**。
 *
 * ## 缺陷形态（issue #1914，API 35 x86_64 模拟器 / v0.15.0-preview）
 *
 * 回焦点后点左上角侧栏，系统连续报「输入分发超时」。系统采样落在
 * `MainActivity.loadConfirmedEnginePage` 的 `Chromium setCookie`（v0.15.0-preview
 * 第 512 行）。该调用是同步的 Chromium IPC：WebView 服务冷启动或繁忙时，
 * 它会把主线程按住数秒。主线程被按住期间，焦点事件与 WebView 的触摸分发都只能排队，
 * 于是先出现 FocusEvent 超时，用户点侧栏又出现触摸分发超时。
 *
 * ## 修法
 *
 * 把「写 cookie」放到工作线程，写完再回主线程导航；导航只认**最新一次**请求。
 * 同一时刻只允许最新请求落地，避免页面加载/恢复路径重叠时后到的旧 cookie 把新导航顶掉。
 *
 * 这不是把同步调用藏起来：注入与导航的先后关系、失败后仍照常导航（与旧行为一致，
 * 由引擎 401/令牌回退路径自愈）都在这里定死，并有单测覆盖。
 */
internal class EngineCookieInjection(
  /** 可能阻塞的同步写入；只在工作线程调用。 */
  private val inject: (String) -> Unit,
  /** 工作线程调度；测试可替换。 */
  private val runAwayFromMain: (Runnable) -> Unit = { action ->
    Thread(action, "engine-cookie-inject").apply { isDaemon = true }.start()
  },
  /** 主线程调度；测试可替换。 */
  private val runOnMain: (Runnable) -> Unit,
) {
  private val generation = AtomicInteger(0)

  /**
   * 注入 [cookie]，成功后回主线程调用 [onApplied]。
   *
   * 失败也调用 [onApplied]（携带异常）：旧实现 catch 后照样导航，让引擎自己的
   * 401/令牌回退自愈；这里保持同一语义，只是不再阻塞主线程。
   * 期间又来了新请求时，旧请求的回调被丢弃——导航只认最新一次。
   */
  fun injectThen(cookie: String, onApplied: (Throwable?) -> Unit) {
    val ticket = generation.incrementAndGet()
    runAwayFromMain {
      val failure = try {
        inject(cookie)
        null
      } catch (t: Throwable) {
        t
      }
      runOnMain {
        if (generation.get() != ticket) return@runOnMain
        onApplied(failure)
      }
    }
  }

  /** 作废尚未落地的回调（Activity 销毁、用户关闭引擎等）。 */
  fun cancel() {
    generation.incrementAndGet()
  }
}
