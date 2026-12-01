package com.dsharnessmobile.shell

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.lang.ref.WeakReference
import kotlin.math.floor
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * APK 内本地文档的唯一出口（issue #262 免责门：免责声明文档通道）。
 *
 * ── 为什么不直接复用 [ExternalLinks]（issue 原文）────────────────────────────────
 * ExternalLinks 的 `classify` 只允许 https（把明文/任意 scheme 交给系统是它的红线），
 * 而免责声明必须满足三点：**离线可用**（无网也能读）、**随版本**（内容随 APK 走）、
 * **内容不可被远端替换**（免责文本不能被任何运行期下发改写）。APK assets 是唯一同时
 * 满足三点的落点。故新开一条**同形**通道：页面只传 key，登记表在壳侧——
 * 「能在页面里执行脚本的东西」拿不到任意路径/URL，只有登记过的文档可开。
 *
 * 与 [ExternalLinks] 的判据差异（有意为之）：这里验的是「登记表内 + assets 里真的存在」，
 * 不存在即 `missing-asset`（打包漏了文档，fail-closed 报出来，而不是白屏）。
 *
 * ── 交互门禁（强制阅读）─────────────────────────────────────────────────────────
 * 弹窗内置原生阅读门禁：必须同时满足「滚动到底部」与「倒计时 5 秒结束」才解锁「确定」按钮；
 * 点击「确定」时由壳侧直接落盘 [RootGrant.setConsent]，关闭/返回键随时可取消且不记录同意。
 */
object LocalDocs {

  /** 免责声明：AI root 权限的危险性与责任边界（issue #262 用户指定必须存在）。 */
  const val ROOT_DISCLAIMER = "root-disclaimer"

  /** 确认按钮解锁前的最短阅读倒计时（秒）。 */
  internal const val DISCLAIMER_WAIT_SECONDS = 5

  /** 底部判定容差（dp），避免不同 DPI 下 WebView 子像素取整导致滑到底仍差 1~2px。 */
  internal const val DISCLAIMER_BOTTOM_SLOP_DP = 16

  /** key → assets 内文档路径。唯一真源；页面只能点名，不能传路径。 */
  private val TARGETS: Map<String, String> = mapOf(
    ROOT_DISCLAIMER to "docs/root-disclaimer.html",
  )

  /** 仅主线程读写：防止连点叠出多个免责声明弹窗。 */
  private var activeDialog: WeakReference<AlertDialog>? = null

  /** 已登记 key 一览（供门禁与测试枚举）。 */
  fun keys(): List<String> = TARGETS.keys.sorted()

  /**
   * 纯判据：key → 登记路径或拒绝。
   * @param targets 覆盖表（默认 [TARGETS]；仅供测试注入）。
   */
  internal fun classify(key: String, targets: Map<String, String> = TARGETS): LocalDocVerdict {
    val path = targets[key] ?: return LocalDocVerdict.UnknownKey
    return LocalDocVerdict.Openable(path)
  }

  /** 读文档全文（对话框 WebView 直接渲染，不落盘、不出应用）。 */
  fun read(context: Context, key: String): String? {
    val verdict = classify(key)
    if (verdict !is LocalDocVerdict.Openable) return null
    return runCatching {
      context.assets.open(verdict.path).bufferedReader(Charsets.UTF_8).use { it.readText() }
    }.getOrNull()
  }

  /**
   * 打开文档：应用内定制 AlertDialog + WebView 渲染 assets 全文，并强制「滚到底 + 5 秒倒计时」后解锁确定。
   *
   * 不经系统浏览器（assets 不是外部可寻址的 URL，也不该把免责内容拷出去）；
   * 不 loadDataWithBaseURL 任意输入——内容只来自登记表的 assets 路径。
   */
  fun open(activity: Activity, key: String): String {
    val verdict = classify(key)
    if (verdict is LocalDocVerdict.UnknownKey) return answer(false, "unknown-key")
    val html = read(activity, key)
      ?: return answer(false, "missing-asset")
    val assetPath = (verdict as LocalDocVerdict.Openable).path

    // ── 线程纪律（2026-09-30 用户实测闪退的修法，坑 226）──────────────────────────
    // 本方法由 `@JavascriptInterface` 从 **JavaBridge 线程**调用；WebView 与 AlertDialog
    // 都是 UI 对象，**必须在主线程创建/显示**。旧实现在 JavaBridge 线程直接构造 WebView
    // 并 show()：bridge 回包能带回 IllegalStateException（被本函数的 catch 抓到），但随后
    // WebView 在错误线程上启动渲染 → **原生层崩溃、进程直接消失**（用户看到的「点进去闪退」）。
    // 因此这里把整段 UI 组装 marshal 到主线程，并用短闩等真实结果——
    // 不阻塞超过 1.5s（bridge 是同步调用，UI 路径纪律同 `kickBind`：绝不长时间阻塞），
    // 超时如实回 `ui-thread-timeout`，**绝不谎报已打开**。
    val latch = java.util.concurrent.CountDownLatch(1)
    // 2026-09-30 复核补：超时后**已排队的 UI 任务不得再弹**——否则用户先看到「界面正忙，请重试」，
    // 紧接着弹窗又冒出来；再点一次就叠第二个弹窗（超时标记让它直接返回）。
    val abandoned = java.util.concurrent.atomic.AtomicBoolean(false)
    var failure: String? = null
    activity.runOnUiThread {
      if (abandoned.get()) {
        latch.countDown()
        return@runOnUiThread
      }
      if (activeDialog?.get()?.isShowing == true) {
        latch.countDown()
        return@runOnUiThread
      }
      var view: WebView? = null
      val handler = Handler(Looper.getMainLooper())
      try {
        val english = UiText.isEnglish(activity)
        val copy = localDocDialogCopy(english)
        val dm = activity.resources.displayMetrics
        val density = dm.density.takeIf { it > 0f } ?: 1f
        fun dp(v: Int): Int = (v * density).roundToInt()
        fun color(res: Int): Int = activity.getColor(res)
        fun dim(res: Int): Float = activity.resources.getDimension(res)

        view = WebView(activity).apply {
          // 静态文档，不需要 JS；关掉可缩小攻击面（内容来自 APK assets，仍按最小能力开）。
          settings.javaScriptEnabled = false
          // 与卡片底色对齐，避免深色主题下 WebView 默认白底闪屏。
          setBackgroundColor(color(R.color.ds_surface))
          isVerticalScrollBarEnabled = true
          isScrollbarFadingEnabled = false
          overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
        }
        val webView = view

        var gateState = DisclaimerGateState()
        var pageReady = false
        val bottomSlopPx = dp(DISCLAIMER_BOTTOM_SLOP_DP)
        val enableOnConfirm = key == ROOT_DISCLAIMER &&
          !RootGrant.isGranted(activity) &&
          (RootAccess.isGranted(activity) || RootGrant.channelUidNow(activity) == RootGrant.ROOT_UID)

        val root = LinearLayout(activity).apply {
          orientation = LinearLayout.VERTICAL
          background = DsUi.roundRect(
            color(R.color.ds_surface),
            dim(R.dimen.ds_radius_card),
            color(R.color.ds_border),
            dp(1),
          )
          clipToPadding = false
        }

        // ── 头部：警示徽章 + 标题 + 副标题 ───────────────────────────────────────
        val header = LinearLayout(activity).apply {
          orientation = LinearLayout.HORIZONTAL
          gravity = Gravity.CENTER_VERTICAL
          setPadding(dp(18), dp(16), dp(18), dp(14))
        }
        val badge = TextView(activity).apply {
          text = "!"
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
          setTypeface(Typeface.DEFAULT_BOLD)
          setTextColor(color(R.color.ds_danger))
          gravity = Gravity.CENTER
          background = DsUi.roundRect(color(R.color.ds_danger_soft), dp(10).toFloat())
        }
        header.addView(badge, LinearLayout.LayoutParams(dp(34), dp(34)).apply {
          marginEnd = dp(12)
        })
        val titleCol = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        titleCol.addView(TextView(activity).apply {
          text = copy.title
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
          setTypeface(Typeface.DEFAULT_BOLD)
          setTextColor(color(R.color.ds_text_primary))
        })
        titleCol.addView(TextView(activity).apply {
          text = copy.subtitle
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
          setTextColor(color(R.color.ds_text_secondary))
          setPadding(0, dp(2), 0, 0)
        })
        header.addView(titleCol, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        root.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        // 顶部分割线
        root.addView(View(activity).apply {
          setBackgroundColor(color(R.color.ds_hairline))
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1).coerceAtLeast(1)))

        // ── 正文 WebView（限高确保小屏/大屏均在弹窗内稳定滚动）──────────────────
        val webHeight = (dm.heightPixels * 0.52f).roundToInt().coerceIn(dp(220), dp(460))
        root.addView(webView, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, webHeight))

        // 底部分割线
        root.addView(View(activity).apply {
          setBackgroundColor(color(R.color.ds_hairline))
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1).coerceAtLeast(1)))

        // ── 阅读门禁状态条（滚到底 + 5 秒倒计时实时可见）─────────────────────────
        val statusBar = LinearLayout(activity).apply {
          orientation = LinearLayout.HORIZONTAL
          gravity = Gravity.CENTER_VERTICAL
          setPadding(dp(12), dp(8), dp(12), dp(8))
          background = DsUi.roundRect(color(R.color.ds_surface_muted), dp(10).toFloat())
        }
        val scrollChip = TextView(activity).apply {
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
          maxLines = 1
          ellipsize = TextUtils.TruncateAt.END
        }
        val timerChip = TextView(activity).apply {
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
          gravity = Gravity.END
          maxLines = 1
        }
        statusBar.addView(scrollChip, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        statusBar.addView(timerChip, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
          marginStart = dp(10)
        })
        root.addView(statusBar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
          setMargins(dp(16), dp(12), dp(16), 0)
        })

        // ── 底部操作栏：取消（关闭） + 确定（受门禁约束）─────────────────────────
        val actions = LinearLayout(activity).apply {
          orientation = LinearLayout.HORIZONTAL
          gravity = Gravity.CENTER_VERTICAL
          setPadding(dp(16), dp(12), dp(16), dp(16))
        }
        val btnRadius = dim(R.dimen.ds_radius_pill)
        val closeBtn = TextView(activity).apply {
          text = copy.close
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
          setTypeface(Typeface.DEFAULT_BOLD)
          setTextColor(color(R.color.ds_text_primary))
          gravity = Gravity.CENTER
          minHeight = dp(44)
          setPadding(dp(16), dp(10), dp(16), dp(10))
          background = DsUi.ripple(
            DsUi.roundRect(color(R.color.ds_button_surface), btnRadius),
            color(R.color.ds_accent_soft),
          )
          DsUi.bindPressScale(this, 0.97f)
        }
        val confirmBtn = TextView(activity).apply {
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
          setTypeface(Typeface.DEFAULT_BOLD)
          gravity = Gravity.CENTER
          minHeight = dp(44)
          setPadding(dp(16), dp(10), dp(16), dp(10))
          maxLines = 1
          ellipsize = TextUtils.TruncateAt.END
          DsUi.bindPressScale(this, 0.97f)
        }
        actions.addView(closeBtn, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
          marginEnd = dp(10)
        })
        actions.addView(confirmBtn, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.45f))
        root.addView(actions, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        fun renderGate() {
          val okColor = color(R.color.ds_ok)
          val pendingColor = color(R.color.ds_text_secondary)
          scrollChip.text = disclaimerScrollStatusText(gateState, english)
          scrollChip.setTextColor(if (gateState.reachedBottom) okColor else pendingColor)
          timerChip.text = disclaimerTimerStatusText(gateState, english)
          timerChip.setTextColor(if (gateState.remainingSeconds <= 0) okColor else pendingColor)

          confirmBtn.text = disclaimerConfirmButtonText(gateState, english, enableOnConfirm)
          val ready = gateState.canConfirm
          confirmBtn.isEnabled = ready
          confirmBtn.isClickable = ready
          confirmBtn.alpha = if (ready) 1f else 0.72f
          if (ready) {
            confirmBtn.setTextColor(color(R.color.ds_text_on_accent))
            confirmBtn.background = DsUi.ripple(
              DsUi.roundRect(color(R.color.ds_accent), btnRadius),
              color(R.color.ds_accent_soft),
            )
          } else {
            confirmBtn.setTextColor(color(R.color.ds_text_tertiary))
            confirmBtn.background = DsUi.roundRect(
              color(R.color.ds_surface_muted),
              btnRadius,
              color(R.color.ds_border),
              dp(1),
            )
          }
        }

        fun checkScrollBottom() {
          if (gateState.reachedBottom || !pageReady) return
          val viewportH = webView.height
          @Suppress("DEPRECATION")
          val scale = webView.scale.takeIf { it > 0f } ?: density
          val contentCssH = webView.contentHeight
          if (viewportH <= 0 || contentCssH <= 0) return
          val contentPx = floor(contentCssH * scale).toInt()
          val atBottom = !webView.canScrollVertically(1) ||
            isScrolledToBottom(webView.scrollY, viewportH, contentPx, bottomSlopPx)
          if (atBottom) {
            gateState = gateState.onReachedBottom()
            renderGate()
          }
        }

        webView.webViewClient = object : WebViewClient() {
          override fun onPageFinished(v: WebView?, url: String?) {
            pageReady = true
            // 等一帧排版落地后再检：如果整篇文档一屏能放下，不会把平板用户卡死。
            webView.post { checkScrollBottom() }
          }
        }
        webView.setOnScrollChangeListener { _, _, _, _, _ -> checkScrollBottom() }
        webView.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
          if (pageReady) checkScrollBottom()
        }

        webView.loadDataWithBaseURL(
          /* baseUrl = */ "file:///android_asset/" + assetPath,
          /* data = */ html,
          /* mimeType = */ "text/html",
          /* encoding = */ "utf-8",
          /* historyUrl = */ null,
        )

        renderGate()

        val dialog = AlertDialog.Builder(activity)
          .setView(root)
          .create()
        dialog.setCancelable(true)
        dialog.setCanceledOnTouchOutside(false)

        val tick = object : Runnable {
          override fun run() {
            if (!dialog.isShowing) return
            if (gateState.remainingSeconds > 0) {
              gateState = gateState.onTick()
              renderGate()
            }
            if (gateState.remainingSeconds > 0) {
              handler.postDelayed(this, 1000L)
            }
          }
        }

        closeBtn.setOnClickListener { dialog.dismiss() }
        confirmBtn.setOnClickListener {
          if (!gateState.canConfirm) return@setOnClickListener
          if (key == ROOT_DISCLAIMER) {
            RootGrant.setConsent(activity, true)
            if (enableOnConfirm) RootGrant.setGranted(activity, true)
          }
          dialog.dismiss()
        }

        // 关闭即清理倒计时并销毁 WebView：弹窗持有的 WebView 与 Handler 不清理会泄漏。
        dialog.setOnDismissListener {
          handler.removeCallbacksAndMessages(null)
          if (activeDialog?.get() === dialog) activeDialog = null
          runCatching { webView.destroy() }
        }
        dialog.show()
        activeDialog = WeakReference(dialog)
        dialog.window?.apply {
          setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
          val maxWidth = min(dm.widthPixels - dp(28), dp(480))
          setLayout(maxWidth, ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        handler.postDelayed(tick, 1000L)
      } catch (t: Throwable) {
        // 连 Throwable 一起抓：UI 组装期可能抛 Error（如资源/主题类），
        // 抓不住就会再次变成进程级闪退——本函数的存在意义就是不让它闪退。
        failure = t.javaClass.simpleName
        handler.removeCallbacksAndMessages(null)
        // show() 失败时 dismiss 监听永远不会触发 ⇒ 在这里销毁，否则 WebView 泄漏。
        runCatching { view?.destroy() }
      } finally {
        latch.countDown()
      }
    }
    val posted = latch.await(1500, java.util.concurrent.TimeUnit.MILLISECONDS)
    if (!posted) abandoned.set(true)
    return when {
      !posted -> answer(false, "ui-thread-timeout")
      failure != null -> answer(false, failure)
      else -> answer(true, null)
    }
  }

  private fun answer(ok: Boolean, reason: String?): String {
    val out = JSONObject().put("ok", ok)
    if (reason != null) out.put("reason", reason)
    return out.toString()
  }
}

/** 免责声明强制阅读门禁状态（纯数据，JVM 可直测）。 */
internal data class DisclaimerGateState(
  val reachedBottom: Boolean = false,
  val remainingSeconds: Int = LocalDocs.DISCLAIMER_WAIT_SECONDS,
) {
  /** 仅当「已滚到底部」且「倒计时归零」两者同时满足时允许确定。 */
  val canConfirm: Boolean get() = reachedBottom && remainingSeconds <= 0

  /** 滚到底部为粘性标记：读完后再往上回看条款不丢失资格。 */
  fun onReachedBottom(): DisclaimerGateState = if (reachedBottom) this else copy(reachedBottom = true)

  /** 每秒递减一次，下界为 0。 */
  fun onTick(): DisclaimerGateState =
    if (remainingSeconds <= 0) this else copy(remainingSeconds = remainingSeconds - 1)
}

/**
 * 判定滚动位置是否已达文档底部（纯函数，JVM 可直测）。
 *
 * 视口或内容高度未就绪（`<= 0`）时 fail-closed 返回 `false`；
 * 整篇文档一屏可完整放下（`contentHeightPx <= viewportHeight`）时直接返回 `true`。
 */
internal fun isScrolledToBottom(
  scrollY: Int,
  viewportHeight: Int,
  contentHeightPx: Int,
  slopPx: Int = 0,
): Boolean {
  if (viewportHeight <= 0 || contentHeightPx <= 0) return false
  val safeScrollY = scrollY.coerceAtLeast(0).toLong()
  val safeSlop = slopPx.coerceAtLeast(0).toLong()
  return safeScrollY + viewportHeight.toLong() + safeSlop >= contentHeightPx.toLong()
}

/** 免责声明对话框文案（#1011 ③ 扩展：保留 title/close 原有字段与双语契约）。纯数据，可脱离 Android 单测。 */
internal data class LocalDocDialogCopy(
  val title: String,
  val close: String,
  val subtitle: String,
  val confirm: String,
  val confirmAndEnable: String,
  val scrollPending: String,
  val scrollDone: String,
  val timerDone: String,
)

/**
 * 对话框文案（#1011 ③）：标题、关闭键与阅读门禁文案统一走双语真源。
 * 纯函数入口，JVM 单测能同时断言中英两档。
 */
internal fun localDocDialogCopy(english: Boolean): LocalDocDialogCopy = LocalDocDialogCopy(
  title = UiText.t(english, "免责声明", "Disclaimer"),
  close = UiText.t(english, "关闭", "Close"),
  subtitle = UiText.t(english, "AI root 权限风险告知", "AI root access risk notice"),
  confirm = UiText.t(english, "确定", "Confirm"),
  confirmAndEnable = UiText.t(english, "同意并开启", "Agree & enable"),
  scrollPending = UiText.t(english, "请先滑到底部", "Scroll to bottom"),
  scrollDone = UiText.t(english, "已读到底部", "Scrolled to bottom"),
  timerDone = UiText.t(english, "倒计时完成", "Timer done"),
)

/** 主按钮动态文案：清晰反馈缺少哪个前置条件（滚动 / 倒计时 / 就绪）。 */
internal fun disclaimerConfirmButtonText(
  state: DisclaimerGateState,
  english: Boolean,
  enableOnConfirm: Boolean = false,
): String {
  val copy = localDocDialogCopy(english)
  val secs = state.remainingSeconds.coerceAtLeast(0)
  val readyLabel = if (enableOnConfirm) copy.confirmAndEnable else copy.confirm
  return when {
    !state.reachedBottom && secs > 0 -> "${copy.scrollPending} (${secs}s)"
    !state.reachedBottom -> copy.scrollPending
    secs > 0 -> "$readyLabel (${secs}s)"
    else -> readyLabel
  }
}

/** 状态条左侧：滚动进度状态词。 */
internal fun disclaimerScrollStatusText(state: DisclaimerGateState, english: Boolean): String {
  val copy = localDocDialogCopy(english)
  return if (state.reachedBottom) {
    UiText.t(english, "✓ ${copy.scrollDone}", "✓ ${copy.scrollDone}")
  } else {
    UiText.t(english, "↓ ${copy.scrollPending}", "↓ ${copy.scrollPending}")
  }
}

/** 状态条右侧：5 秒倒计时状态词。 */
internal fun disclaimerTimerStatusText(state: DisclaimerGateState, english: Boolean): String {
  val copy = localDocDialogCopy(english)
  val secs = state.remainingSeconds.coerceAtLeast(0)
  return if (secs <= 0) {
    "✓ ${copy.timerDone}"
  } else {
    UiText.t(english, "等待 ${secs}s", "Wait ${secs}s")
  }
}

/** [LocalDocs.classify] 的判据结果。纯数据，可脱离 Android 单测。 */
internal sealed class LocalDocVerdict {
  /** 已登记，assets 路径可用。 */
  data class Openable(val path: String) : LocalDocVerdict()

  /** 未登记的 key（含空串）。 */
  data object UnknownKey : LocalDocVerdict()
}
