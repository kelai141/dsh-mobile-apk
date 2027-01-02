package com.dsharnessmobile.shell

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.JsResult
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.NotificationCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import kotlin.math.ceil

/**
 * Shell activity: WebView over the local dsh engine + engine guide fallback.
 *
 * 职责收窄（拆分重构）：本类只保留 WebView 宿主/生命周期/桥接线/insets 核心；
 * 引导页渲染→GuidePageRenderer、启动流/监控→EngineStartFlow、下载落盘→DownloadSaver、
 * 配置导入导出/文件选择→ConfigTransfer、路径打开→PathOpen、来件接线→FileIncoming、
 * 文件选择/SAF→DirectoryPickerController/MediaPickController、窗口 UI chrome→WebUiChrome。
 */
class MainActivity : ComponentActivity() {

  /**
   * Resolve shell resources in the selected UI language before any view exists.
   * Following the system keeps the untouched base context.
   */
  override fun attachBaseContext(newBase: Context) {
    super.attachBaseContext(AppLanguage.wrap(newBase))
  }

  internal lateinit var webView: WebView
    private set
  /** Lazily-created untrusted BrowserHost surface, geometrically owned by the Files sidebar stage. */
  private lateinit var browserHost: BrowserHost
  /** Native SurfaceView output for the VirtualDisplay Files-sidebar stage. */
  private lateinit var vdisplayHost: VdisplayHost
  /** 虚拟屏空闲回收定时器（前台期间每 [VDISPLAY_REAP_INTERVAL_MS] 扫一次；退后台停掉）。 */
  private var vdisplayReaper: android.os.Handler? = null
  internal lateinit var guideView: LinearLayout
    private set
  /** True only after WebView reported a load error for the local engine origin. */
  @Volatile
  internal var enginePageFailed = false
  /** 返回策略：页面层栈信号缓存（JS 经 dshBackBridge 主动推送；onPageStarted 复位、
   *  onPageFinished 拉平）。返回回调只读它，绝不 evaluateJavascript 现问页面。 */
  internal val backGateState = BackGateState()
  /** System insets in CSS px, cached until the engine page is ready to receive them. */
  private var webSystemBottomInset = 0
  private var webSystemTopInset = 0
  private var webImeBottomInset = 0
  private var webImeLayoutInset = 0
  private var lastWebInsetsScript: String? = null
  /** apk #182-2：横屏 + 侧边挖孔（short edge = 左右）时页面需要左右 inset 才能避让。 */
  private var webSystemLeftInset = 0
  private var fullScreenDisplay = false
  private var webSystemRightInset = 0
  /** Coalesces inset updates queued on the same UI turn. */
  private var webInsetsPushScheduled = false
  /** 目录选择桥鉴权 token（进程级共享：MainActivity 重建/看门狗重启不更换，
   *  与引擎 env 的 DSH_PICK_TOKEN 始终一致；C1 修复）。 */
  private val pickToken: String = EngineManager.ensurePickToken()

  /** 跨类 ::isInitialized 形式（EngineStartFlow 监控/冻结看门狗用；语义等价原 lambda 内检查）。 */
  internal val pageRecovery = ForegroundPageRecoveryPolicy()
  internal val legacyWebDocument = LegacyWebDocumentPresence()
  private var pendingWebPresentation = false
  /**
   * 非前台期间收到插件装配失败契约行时挂起的前台呈现（CONTRACT §4），由 [onResume] 消费。
   *
   * 语义与 [pendingWebPresentation] 完全同款、方向相反：那条是「该显示 WebUI 但此刻没前台」，
   * 这条是「该显示错误页但此刻没前台」。挂起而不是原地切相位，是因为非前台时切 UI 既看不见、
   * 又会在真正回前台时被 onResume 的既有路径覆盖——用户就永远不会知道界面死在一棵坏插件树上。
   */
  @Volatile private var pendingClientPluginFailurePresentation = false
  private var pendingAuthRejectedUrl: String? = null
  private var pendingEngineCookie: String? = null
  private var initialAuthRecoveryDeadline = 0L
  @Volatile private var initialAuthRecoveryPending = false
  private val initialAuthRecoveryInFlight = java.util.concurrent.atomic.AtomicBoolean(false)
  /**
   * issue #1914：同步 `CookieManager.setCookie` 是 Chromium IPC，WebView 服务繁忙时会把
   * 主线程按住数秒（系统采样落在 `loadConfirmedEnginePage` 的这一行）。鉴权 cookie 的写入
   * 与随后的导航统一交给 [EngineCookieInjection]：写入在工作线程，导航回主线程，且只认最新一次。
   */
  private val engineCookieInjection by lazy {
    EngineCookieInjection(
      inject = { cookie ->
        val startedAt = android.os.SystemClock.elapsedRealtime()
        android.webkit.CookieManager.getInstance().setCookie(EngineProbe.ENGINE_URL, cookie)
        // 设备层证据：这条耗时出现在工作线程，主线程不再被它按住。
        Log.i("dsh-engine-auth", "cookie injection took " + (android.os.SystemClock.elapsedRealtime() - startedAt) + "ms (off main)")
      },
      runOnMain = { action -> runOnUiThread(action) },
    )
  }
  internal val pageUiActive: Boolean get() = pageRecovery.foreground && !pageRecovery.rendererGone && !isFinishing && !isDestroyed
  // Overlay RPC is allowed while backgrounded, never before readiness or after renderer/activity teardown.
  private var overlayDocumentReady = false
  private var photoDocumentFinished = false
  internal val photoReceiptReady: Boolean get() = webViewReady && pageUiActive && photoDocumentFinished &&
    !enginePageFailed && !userClosedEngine && isEngineSource(trustedTopFrameUrl)
  private val overlayPageReady: Boolean get() = webViewReady && overlayDocumentReady && !pageRecovery.rendererGone && !isFinishing && !isDestroyed
  internal val webViewReady: Boolean get() = ::webView.isInitialized && !pageRecovery.rendererGone
  internal val guideViewReady: Boolean get() = ::guideView.isInitialized

  internal val guideRenderer by lazy {
    GuidePageRenderer(this).also {
      // 状态点脉冲是常驻 INFINITE 动画；订阅动效开关，用户跑起来之后关动画也能停。
      it.startMotionWatch()
    }
  }
  /**
   * 更新动作唯一推进者（引导页按钮与设置页那一行**共用这一份状态**）。
   *
   * applier 单独成属性：若在 apkUpdate 的初始化器里直接 new 一个引用 apkUpdate 的对象字面量，
   * Kotlin 会判成自引用递归（编译期就红）。两个 lazy 的求值都在首次访问（onResume/页面就绪）时，
   * 彼此不构成构造期依赖。
   */
  private val apkUpdateLazy: ApkUpdateController by lazy { ApkUpdateController(this) }
  /** 已构造的控制器引用（仅用于 onDestroy 释放）：lazy 没有 isInitialized，故自己留一份可空引用。 */
  @Volatile private var apkUpdateRef: ApkUpdateController? = null
  internal val apkUpdate: ApkUpdateController get() = apkUpdateLazy.also { apkUpdateRef = it }

  private var attachmentDownloads: AttachmentDownloads? = null
  internal val engineFlow by lazy { EngineStartFlow(this) }
  internal val engineManager by lazy { EngineManager(this, pickToken) }
  private val downloadSaver by lazy { DownloadSaver(this, engineManager.dshDataDir) }
  // 文件选择/SAF 与媒体选择控制器：字段初始化即注册 ActivityResult（必须在 STARTED 前；
  // 与拆分前 MainActivity 字段初始化时序一致）。
  internal val dirPickerController = DirectoryPickerController(this)
  internal val mediaPickerController = MediaPickController(this)
  /** 启动页视频的系统选择器与有界拷贝（注册必须在 STARTED 之前）。 */
  internal val splashImportController = SplashImportController(this)
  /** 原生拍照（权限 launcher + 相机 ActivityResult 必须在 STARTED 之前注册）。 */
  internal val photoCaptureController = PhotoCaptureController(this)

  /** 开屏视频覆盖层；在 onCreate 建好 root 之后初始化。 */
  private var splashOverlay: SplashOverlay? = null
  /** 覆盖层所在的根视图；超时兜底的 post/removeCallbacks 都挂在它上面。 */
  private var splashRoot: View? = null
  private var splashTimeout: Runnable? = null
  /** 本次 Activity 是否已经播过开屏视频（一次冷启动只播一次）。 */
  private var splashPlayed = false
  /** 窗口/页面 UI chrome（沉浸式/字体/剪贴板/常亮/主题推送）。 */
  private val uiChrome = WebUiChrome(this)

  /**
   * 启动时播放开屏视频。
   *
   * `force` 只由「启动引擎」按钮使用：一次冷启动最多自动播一次，用户手动再启动时可以重播。
   * 视频只是装饰——任何一步不满足（未配置、正在播放、页面已就绪）都静默返回，不改变启动流程。
   */
  private fun maybePlaySplash(force: Boolean) {
    if (!force && splashPlayed) return
    val overlay = splashOverlay ?: return
    val path = SplashStore.filePath(this) ?: return
    if (overlay.isActive) return
    if (guideRenderer.lastGuidePhase == GuidePhase.Error) return
    if (!overlay.play(path)) return
    splashPlayed = true
    scheduleSplashTimeout()
    // 页面尚未显示时 guideView 在根视图里是可见的；视频盖在它上面不改变任何布局。
    LogCollector.log("dsh-splash", "video started path=" + java.io.File(path).name)
  }

  /** 页面自报就绪是唯一的「引擎加载完成」信号；淡出必须真实移除视图。 */
  private fun onSplashPageReady() {
    finishSplash("page-ready")
  }

  private fun finishSplash(reason: String, animate: Boolean = true) {
    splashTimeout?.let { task -> splashRoot?.removeCallbacks(task) }
    splashTimeout = null
    val overlay = splashOverlay ?: return
    if (!overlay.isActive) return
    overlay.dismiss(animate)
    LogCollector.log("dsh-splash", "video finished: " + reason)
  }

  /**
   * 上限兜底：页面迟迟不报就绪（或引擎死掉）时，视频不能无限盖住启动页。
   * 90 秒与引擎启动预算同源；超过它仍无 ready 就按失败处理。
   */
  private fun scheduleSplashTimeout() {
    splashTimeout?.let { task -> splashRoot?.removeCallbacks(task) }
    val task = Runnable {
      finishSplash("timeout", animate = false)
    }
    splashTimeout = task
    splashRoot?.postDelayed(task, SPLASH_TIMEOUT_MS)
  }

  /** 崩溃标记：记录未捕获异常摘要，下次启动测试界面提示（不吞异常）。 */
  internal var crashInfo: String? = null
  /** 用户主动关闭后，前台监控与任何尚未结束的启动线程不得重新展示 WebUI。 */
  @Volatile
  internal var userClosedEngine = false

  private val notificationPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      // S1-11：结果如实回执——用户拒绝后下一次「该提醒而没提醒」的原因就是这一下。
      if (!granted) {
        Toast.makeText(
          this,
          getString(R.string.ds_notify_denied_note),
          Toast.LENGTH_LONG,
        ).show()
      }
    }

  /** 本次会话是否已经为通知权限弹过一次（S1-11：不重复弹、且只在真需要时弹）。 */
  private var notifPermissionAsked = false

  /** Bounded internal 401 recovery; it is only armed after an ownership probe. */
  private var engineAuthReloadAttempts = 0
  private val engineAuthRecoveryInFlight = java.util.concurrent.atomic.AtomicBoolean(false)

  companion object {
    private const val TAG = "dsh-shell"

    /**
     * showTestNotification 用的通知渠道 ID。
     *
     * **ID 必须是 `dsh`**：它是历史构建已经建在系统里的渠道，改 ID 等于新建一个渠道并丢掉
     * 用户对该渠道做过的一切设置（重要性/静音/角标）。S1-11 修的是**展示名**——旧实现把
     * 名称也写成 `dsh`，于是系统通知设置里出现一条叫「dsh」的渠道，用户看不出它属于哪个
     * 应用的哪类通知；现在名称/说明走 strings.xml（见 ds_notify_channel_name/desc）。
     */
    private const val NOTIF_CHANNEL_ID = "dsh"

    /**
     * Bounded internal recovery: an owned main-frame 401 gets at most three self-healing reloads.
     *
     * 为什么有上限：cookie 永远换不出来时（例如签名密钥被清）无限重载 = 页面反复闪，
     * 用户既看不懂也无从脱身。3 次足够覆盖「token 行刚到、cookie 尚未就绪」的正常竞态。
     */
    private const val ENGINE_AUTH_RELOAD_MAX = 3

    /**
     * §2.3（0.14.1 块C）：主 WebView 背景色（中性深灰）。未设时为默认白，白屏与「正常空页」
     * 视觉不可区分；此色与引导页深色系一致，使「没渲染出来」一眼可辨且不闪白。
     */
    private const val MAIN_WEBVIEW_BACKGROUND = 0xFF1E1E1E.toInt()

    /**
     * #242（0.14.2）：露出 WebView 与首帧提交之间的兜底时限与淡入时长。
     * 时限存在的意义不是美化——页面若永不提交（引擎死掉 / 加载失败），必须仍然把那块
     * 诊断深色底显形给用户看，否则「有界等待」会退化成「停在引导页毫无反馈」。
     */
    private const val WEB_REVEAL_FALLBACK_MS = 1200L
    private const val WEB_REVEAL_FADE_MS = 140L

    /** 开屏视频最长覆盖时间：与引擎启动预算同量级，超时后照常露出启动页。 */
    private const val SPLASH_TIMEOUT_MS = 90_000L

    /**
     * §2.4：ES2022 类静态块（`static{}`）需要 Chromium 94+；低于此值的产物会在**解析期**整体
     * 不执行——用户看到纯白、无报错、引擎却健康（详档 §1.2 的 A 档实测）。
     * 本常量是诊断字段 `syntax_floor_ok` 的判据门槛，与 `check-browser-syntax-floor.mjs` 的
     * 「chrome87 降级」目标口径不同：**这里是「当前内核能不能解析已发布产物」**，取 94。
     * **可见性 = internal**（0.14.1 §2.4 收口）：`EngineManager.buildDiagnosticsText()` 的
     * `syntax_floor_ok:` 字段必须与本处同源（同一个数字），故跨类引用；`private` 会编译不过。
     * 单一来源：两处引用同一常量，禁止任何一方再写字面量 94。
     */
    internal const val WEBVIEW_SYNTAX_FLOOR_MAJOR = 94
    /** 虚拟屏空闲回收扫描间隔（判定阈值在 VdisplayController.IDLE_RECLAIM_MS = 10 分钟）。 */
    private const val VDISPLAY_REAP_INTERVAL_MS = 2 * 60 * 1000L
    /**
     * #682：修复助手「返回并重试」的一次性进程内标志（[RepairActivity] 置位，onCreate/onNewIntent
     * 消费一次）。取代旧的 `ACTION_RETRY_ENGINE` intent action：MainActivity 是 **exported** 的
     * launcher Activity，外部应用可以构造显式组件 intent 冒充该 action，清掉持久修复闸门与快照
     * 刷新账本——`RepairState` 的契约「explicit user retry is the only way past the persistent
     * gate」由此被绕过。进程内静态标志外部应用摸不到；进程死亡时标志随之消失（该次重试退化为
     * 普通启动，无副作用）。
     */
    @Volatile
    internal var pendingSelfRetry: Boolean = false

    /** #120：显式拒绝哨兵路径前缀（引擎侧识别为拒绝而非取消，见 host-web-compat）。
     *  协议：`__dsh_pick_refused__:<reason>`，reason = permission-denied | android-10。 */
    const val PICK_REFUSED_PREFIX = "__dsh_pick_refused__:"

    /**
     * #128 L1：控制面（无障碍服务）读取/操作**自有 WebView** 的 DOM 需要拿到实例。
     * 只在 Activity 存活期间非空；控制服务拿到 null 即回「页面不在场」。
     */
    @Volatile
    internal var webViewRef: WebView? = null
    @Volatile private var legacyWebOwner: java.lang.ref.WeakReference<MainActivity>? = null

    internal fun legacyWebDocumentTicket(): Any? {
      val owner = legacyWebOwner?.get() ?: return null
      val ticket = owner.legacyWebDocument.ticket(owner.pageRecovery.foreground,
        owner.pageRecovery.rendererGone || owner.enginePageFailed)
      return if (owner.webView === webViewRef) ticket else null
    }

    /** Socket threads only read published mirrors; never query WebView or wait for its UI thread. */
    internal fun legacyWebDocumentState(): String {
      val owner = legacyWebOwner?.get() ?: return "host-unavailable"
      val state = owner.legacyWebDocument.state(owner.pageRecovery.foreground,
        owner.pageRecovery.rendererGone || owner.enginePageFailed)
      return if (owner.webView === webViewRef) state else "host-unavailable"
    }

    /** Actual Chromium version parsed from the main WebView UA; empty means unknown. */
    @Volatile
    internal var observedChromiumVersion: String = ""

    /** #242：引擎文档首帧是否已提交（`onPageCommitVisible`）；新文档在 `onPageStarted` 复位。 */
    @Volatile internal var webFrameCommitted = false

    /** #242：是否有一次「露出 WebView」正在等首帧（决定淡入还是已显形）。 */
    @Volatile private var webRevealPending = false
  }

  // —— 引擎流 / 引导页委托（原位一行委托到协作类；引擎启动与引导页状态渲染
  //    的调用面保持不变：onCreate/onResume/监控/WebViewClient/引导按钮共用入口）。 ——

  /** 引擎启动流（委托 EngineStartFlow.start）；entry 只进探针日志、不参与判据（两次 caller 都是 main，须显式声明入口）。 */
  internal fun startEngineFlow(splash: Boolean = false, entry: StartEntryPoint = StartEntryPoint.UNSPECIFIED) {
    if (isFinishing || isDestroyed) return
    // 冷启自动尝试（0.14.10）：门若是上一进程落的残留，允许本进程一次自动越过；本进程内仍有界。
    if (startupEntryDecision(RepairState.required(this), explicitUserRetry = RepairState.coldStartAutoAttemptAvailable(this)) ==
      StartupEntryDecision.BLOCKED_FOR_REPAIR) {
      showGuide()
      applyRepairRequiredGuide()
      return
    }
    // CONTRACT §4：显式启动出口（用户点「重试」/错误页的「安全模式启动」）先解除插件失败 latch，
    // 否则刚被 latch 挡下的 showWeb 会让这一次显式启动看不到任何结果。
    engineFlow.clearClientPluginTreeFailureLatch()
    // Automatic callers already exclude userClosedEngine. Only the explicit
    // start outlet may clear a saved/persisted user shutdown.
    if (userClosedEngine) {
      userClosedEngine = false
      EngineService.setUserShutdown(this, false)
    }
    if (EngineService.userShutdown) return
    // 显式点「启动引擎」时重播开屏视频；自动入口只在冷启动播一次（见 onCreate）。
    if (splash) maybePlaySplash(force = true)
    if (pageRecovery.rendererGone) {
      pageRecovery.userReloadRequested()
      recoverPageIfPending()
    } else {
      engineFlow.start(entry)
    }
  }

  /**
   * Explicit user retry: the only startup entry that clears the durable native-repair gate.
   * Automatic callers (onCreate/onResume/monitor) keep using [startEngineFlow], so external
   * repairs are usable without opening the assistant and the automatic retry budget stays bounded.
   */
  internal fun retryEngineExplicitly() {
    if (isFinishing || isDestroyed) return
    if (!RepairState.beginUserRetry(this)) {
      applyGuidePhase(GuidePhase.Error, UiText.t(this,
        "无法保存重试状态，请重试。", "Could not save retry state. Please try again."))
      return
    }
    engineFlow.engineRetryCount = 0
    engineManager.clearRefreshLedger()
    startEngineFlow(splash = true, entry = StartEntryPoint.GUIDE_BUTTON)
  }

  /**
   * 消费一次性重试标志（#682；仅主线程 onCreate/onNewIntent 调用）。读后即清，
   * 同一次 intent 不会被两处重复触发；置位方只有 [RepairActivity]（进程内）。
   */
  private fun consumePendingSelfRetry(): Boolean {
    val pending = pendingSelfRetry
    pendingSelfRetry = false
    return pending
  }

  private fun applyRepairRequiredGuide() {
    applyGuidePhase(
      GuidePhase.Error,
      UiText.t(this, "引擎仍无法启动", "The engine still will not start"),
      UiText.t(this,
        "自动重试已用完。可先重试引擎；若仍有问题，再打开修复助手读取诊断。",
        "Automatic retries are used up. Retry the engine first; open the repair assistant only if it still fails."),
    )
  }

  /** 引导页状态渲染（委托 GuidePageRenderer；EngineStartFlow/前台监控经此驱动）。 */
  internal fun applyGuidePhase(phase: GuidePhase, title: String, hint: String? = null) =
    guideRenderer.applyGuidePhase(phase, title, hint).also {
      // 只要用户此刻需要用启动页上的按钮（失败、关闭、恢复中、空闲），视频就必须让开——
      // 它盖住的正是重试、修复助手与控制台入口。加载中的相位（Starting/Extracting/Updating）
      // 继续播放，直到页面自报就绪。
      val userNeedsGuide = phase == GuidePhase.Error || phase == GuidePhase.Closed ||
        phase == GuidePhase.Recovering || phase == GuidePhase.Idle || phase == GuidePhase.Info
      if (userNeedsGuide) finishSplash("phase-" + phase.name)
    }

  /** 回退测试界面（委托 GuidePageRenderer）。 */
  internal fun showGuide() {
    if (pageRecovery.rendererGone) {
      if (guideViewReady) guideView.visibility = View.VISIBLE
      return
    }
    // 引擎设置页改语言只落偏好、不重建本 Activity；启动页再次出现前补一次重建，
    // 否则原生文案一直是旧语言，直到下次冷启动。
    if (refreshUiLanguageIfChanged()) return
    guideRenderer.showGuide()
  }

  /**
   * 界面语言偏好与当前原生视图树不一致时重建 Activity。
   *
   * 两条改语言入口：壳侧管理中心的语言行会自己 recreate()；引擎设置页走桥
   * `setUiLanguage`，只写偏好与 profile。启动页重新出现时在 UI 线程重建一次，
   * 让标题、按钮、管理中心与启动页管理页都换成新语言。
   * @return true 表示已发起重建，调用方不得再操作旧视图。
   */
  private fun refreshUiLanguageIfChanged(): Boolean {
    if (isFinishing || isDestroyed) return false
    val mode = AppLanguage.mode(this)
    if (mode == appliedUiLanguage) return false
    appliedUiLanguage = mode
    recreate()
    return true
  }

  /** 当前原生视图树构建时使用的界面语言（见 refreshUiLanguageIfChanged）。 */
  private var appliedUiLanguage: String = AppLanguage.MODE_SYSTEM

  private val engineDocument = EngineDocumentGeneration()
  private var pendingPresentationEngine = 0L
  private var pendingPresentationOwner: String? = null
  private var notifyManualReload = false

  /** Normal focus, reconnects and settings changes alone never discard the document. */
  internal fun needsEnginePresentation(confirmed: Long): Boolean =
    engineDocument.needsPresentation(confirmed)

  /** 恢复 WebUI（委托 GuidePageRenderer）。 */
  internal fun showWeb() = showWeb(pendingPresentationEngine, pendingPresentationOwner)

  internal fun showWeb(confirmed: Long, observedOwner: String?) {
    if (userClosedEngine || EngineService.userShutdown || isFinishing || isDestroyed || !webViewReady) return
    if (engineManager.snapshotFingerprintProblem() != null) return
    // 插件装配失败 latch（CONTRACT §4）：latch 期内**不得**把坏页面推回前台。
    //
    // 为什么必须挡在这里（而不是复用 enginePageFailed）：latch 说明「页面装不上插件」这件事
    // 本轮已定性；而 enginePageFailed 那条路会 claimLoadErrorRetry() 然后 reloadEnginePage()，
    // 正是 CONTRACT §0 点名的**重载环**（页面每次渲染完毕就再次发 ready → 又回到同一页）。
    // 用户显式动作（重试/安全模式）会先 clear latch，出口仍然存在。
    // 位置：放在既有早退之后、展示之前——不改变任何既有早退的判据。
    if (engineFlow.clientPluginTreeFailedLatch) return
    if (!engineDocument.matches(confirmed, EngineEndpoint.confirmedGeneration)) return
    if (!pageUiActive) {
      pendingPresentationEngine = confirmed; pendingPresentationOwner = observedOwner
      pendingWebPresentation = true
      return
    }
    // Only our newly automatic replacement navigation requires proof from both ends
    // of the HTTP observation. Ordinary first boot and explicit recovery keep their contracts.
    fun observedChildStillOwnsGeneration() = engineDocument.matchesOwner(
      confirmed, observedOwner, EngineManager.liveOwnedBootToken(), EngineEndpoint.confirmedGeneration,
    )
    pendingWebPresentation = false
    if (pageRecovery.reloadPending) {
      recoverPageIfPending(confirmed)
    } else if (enginePageFailed) {
      if (!pageRecovery.claimLoadErrorRetry()) {
        applyGuidePhase(
          GuidePhase.Error,
          UiText.t(this, "页面加载失败", "Page failed to load"),
          UiText.t(this, "前台自动重试后仍未恢复；可手动刷新界面或打开日志排查，不会循环重载。", "Automatic retry in the foreground did not recover it. Refresh manually or open the log; the page will not reload in a loop."),
        )
        return
      }
      pageRecovery.requestReload()
      recoverPageIfPending(confirmed)
    } else {
      val current = runCatching { webView.url }.getOrNull()
      if (current.isNullOrBlank() || current == "about:blank" || !EngineProbe.isEngineOrigin(current)) {
        if (engineDocument.needsBootstrapRetry(confirmed)) {
          if (!observedChildStillOwnsGeneration()) return
          loadConfirmedEnginePage(confirmed, retryOwnerValid = ::observedChildStillOwnsGeneration)
        } else loadConfirmedEnginePage(confirmed)
      } else if (engineDocument.needsRefresh(confirmed) && observedChildStillOwnsGeneration()) {
        // Never stamp a newer endpoint that was not the subject of this HTTP observation.
        legacyWebDocument.navigationRequested()
        webView.reload()
        engineDocument.navigated(confirmed)
      }
    }
    guideRenderer.showWeb()
    engineFlow.startFreezeWatchdog()
  }

  /**
   * 呈现「客户端插件装配失败」错误页（CONTRACT §4 步骤 4 的壳侧落点）。
   *
   * 前台：立刻切引导页 Error 相位（Error 相位的主按钮本来就是「安全模式启动」，无需改动）。
   * 非前台：只挂起 [pendingClientPluginFailurePresentation]，由 onResume 消费——理由见该字段注释。
   *
   * 幂等：latch 已清（用户显式重试/安全模式已放行）时直接返回，不把人按回错误页。
   */
  internal fun presentClientPluginFailure() {
    if (isDestroyed || isFinishing) return
    if (!engineFlow.clientPluginTreeFailedLatch) return
    if (!pageUiActive) { pendingClientPluginFailurePresentation = true; return }
    pendingClientPluginFailurePresentation = false
    showGuide()
    applyGuidePhase(
      GuidePhase.Error,
      getString(R.string.ds_client_plugin_fail_title),
      getString(R.string.ds_client_plugin_fail_hint, clientPluginFailureReason()),
    )
  }

  /** Failed plugin ids in the active language; the hint template owns the surrounding sentence. */
  private fun clientPluginFailureReason(): String {
    val ids = engineFlow.clientPluginFailureIds
    if (ids.isEmpty()) return UiText.t(this, "未点名具体条目", "unnamed entries")
    return UiText.t(this, "条目 " + ids.joinToString(","), "entries " + ids.joinToString(","))
  }

  /** Automatic page refreshes coalesce while paused and never issue background navigation. */
  internal fun reloadEnginePage() {
    if (userClosedEngine || isFinishing || isDestroyed) return
    pageRecovery.requestReload()
    recoverPageIfPending()
  }

  /** Authenticated bootstrap and explicit recovery share a dispatch-time engine identity. */
  private fun loadConfirmedEnginePage(
    generation: Long = EngineEndpoint.confirmedGeneration,
    ticket: ForegroundPageRecoveryPolicy.ReloadTicket? = null,
    retryOwnerValid: (() -> Boolean)? = null,
  ) {
    fun finish(dispatched: Boolean) {
      if (ticket != null) pageRecovery.finishReload(ticket, dispatched)
    }
    if (!webViewReady || !engineDocument.matches(generation, EngineEndpoint.confirmedGeneration)) {
      finish(false)
      return
    }
    if (ticket == null && pageRecovery.reloadPending) { recoverPageIfPending(generation); return }
    if (ticket == null && !engineDocument.startingBootstrap(generation)) return
    val target = EngineProbe.ENGINE_URL
    val reloadCurrent = ticket != null && EngineProbe.isEngineOrigin(webView.url.orEmpty())
    if (!reloadCurrent) {
      installBridgeOriginGuard()
      applyEngineWebViewCachePolicy()
    }
    val pendingCookie = if (ticket == null) null else pendingEngineCookie
    val cookie = pendingCookie ?: if (!reloadCurrent) EngineAuth.cookie(this) else null
    val initialUrl = if (cookie == null && !reloadCurrent) {
      EngineAuth.tokenFromLog(this)?.let { target + "/?token=" + it } ?: target
    } else target
    fun navigate() {
      var issued = false
      try {
        if (!webViewReady || userClosedEngine || EngineService.userShutdown || pageRecovery.rendererGone || isFinishing || isDestroyed ||
          !engineDocument.matches(generation, EngineEndpoint.confirmedGeneration) || retryOwnerValid?.invoke() == false) return
        if (ticket != null && (!pageRecovery.mayDispatch(ticket, generation) ||
          pendingCookie != pendingEngineCookie || reloadCurrent != EngineProbe.isEngineOrigin(webView.url.orEmpty()))) return
        if (ticket == null && pageRecovery.reloadPending) return
        legacyWebDocument.navigationRequested()
        if (reloadCurrent) {
          // This is the existing explicit/error recovery cache policy, not a generation-only refresh.
          clearEngineWebViewCache("page-recovery-reload")
          webView.reload()
        } else webView.loadUrl(initialUrl)
        issued = true
        engineDocument.navigated(generation)
        if (ticket != null) {
          pendingEngineCookie = null
          enginePageFailed = false
          if (notifyManualReload) {
            notifyManualReload = false
            showTestNotification(UiText.t(this, "已发起界面刷新", "Refreshing Web UI"),
              UiText.t(this, "已向 WebView 发送重新加载请求", "A reload request was sent to the WebView"))
          }
        }
        if (!reloadCurrent && cookie == null) {
          initialAuthRecoveryPending = true
          webView.post { startInitialEngineAuthRecovery() }
        }
      } catch (e: Exception) {
        Log.w(TAG, "engine page navigation failed", e)
      } finally {
        if (ticket == null) engineDocument.bootstrapFinished(generation)
        finish(issued)
      }
    }
    if (cookie != null) {
      engineCookieInjection.injectThen(cookie) { failure ->
        if (failure != null) Log.w(TAG, "engine cookie injection failed", failure)
        navigate()
      }
    } else navigate()
  }

  internal fun retryFailedEnginePage(epoch: Long, probedEngine: Long) {
    if (!engineDocument.matches(probedEngine, EngineEndpoint.confirmedGeneration)) return
    if (enginePageFailed && pageRecovery.claimLoadErrorRetry(epoch)) {
      pageRecovery.requestReload()
      recoverPageIfPending(probedEngine)
    }
  }

  private fun recoverPageIfPending(expected: Long = EngineEndpoint.confirmedGeneration): Boolean {
    if (isFinishing || isDestroyed) return false
    if (pageRecovery.reloadPending) {
      if (!userClosedEngine && webViewReady) {
        pageRecovery.prepareReload(expected)?.let { loadConfirmedEnginePage(expected, it) }
      }
      return false
    }
    return when (pageRecovery.takeRecovery()) {
      ForegroundPageRecoveryPolicy.Recovery.NONE, ForegroundPageRecoveryPolicy.Recovery.RELOAD -> false
      ForegroundPageRecoveryPolicy.Recovery.NATIVE_ERROR -> {
        showGuide()
        applyGuidePhase(
          GuidePhase.Error,
          UiText.t(this, "页面渲染失败", "Page failed to render"),
          UiText.t(this, "自动重建已尝试一次；请在此手动重试或查看日志，不会循环重建页面。", "An automatic rebuild was tried once. Retry here or check the log; the page will not be rebuilt in a loop."),
        )
        true // onResume must not access the dead WebView after exposing the native recovery outlet.
      }
      ForegroundPageRecoveryPolicy.Recovery.RECREATE -> {
        // BrowserHost/VdisplayHost also retain this WebView; a new Activity rebinds all owners once.
        pageRecovery.pause()
        engineFlow.stopMonitoring()
        recreate()
        true
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    OverlayHostVisibility.install(application)
    // 性能审计 #6：冷启动细分段基准。开发者调试开关关闭时本行只读一次已缓存的布尔值，
    // 不取时刻、不碰磁盘（见 BootPhaseTrace 头注「有界性」）。
    //
    // issue #1338：这一行与下面两处 mark() 曾被 9fe627a8（perf(overlay) 动效开关）在
    // 同一批提交里静默删掉——markBootBase 只剩声明、全仓无调用者，onCreate 与
    // webViewConstruct 两个阶段不再产生记录，剩下两个阶段的 at= 全部重新基准。
    // BootPhaseTraceTest 当时仍绿（它只断言常量存在，不断言调用点），所以补了
    // BootPhaseCallSiteTest 把「每个阶段常量必须有调用点」变成可判的。
    BootPhaseTrace.markBootBase(this)
    // 本实例的原生视图树是按创建时的界面语言构建的；桥在运行期改语言后靠
    // refreshUiLanguageIfChanged() 在启动页再次出现前重建。
    photoCaptureController.restoreNow(); appliedUiLanguage = AppLanguage.mode(this) // P0：恢复必须在这里（super.onCreate 之后），不能放控制器 init——那时未 attachBaseContext，cacheDir 为 null ⇒ getCacheDir() NPE。相机结果只经 onNewIntent/onActivityResult 投递，都在 onCreate 之后，时序不变。
    // 0.14.9：「打开应用后自动启动」是用户的显式意图，冷启动时优先于上一次的持久化停机标记。
    // 旧行为把「划过任务卡/手动停止」留下的 userShutdown 一路带到下次打开，开关明明开着却
    // 停在启动页——看起来就是开关失效。同一次会话内的停止仍由 savedInstanceState 保留，
    // 只有真正的冷启动（savedInstanceState == null）才按开关清除持久标记。
    // issue #945：覆盖安装后先把**上一版的**起动意图归一，再读开关。
    // 顺序不能反：若先读 `autoStart`，残留的 false 会直接决定下面的分支，归一等于没做。
    StartupPrefsNormalizer.resetOnUpgrade(this)
    val autoStartOnOpen = SplashStore.autoStart(this)
    userClosedEngine = if (savedInstanceState == null && autoStartOnOpen) {
      EngineService.setUserShutdown(this, false)
      false
    } else {
      (savedInstanceState?.getBoolean("dsh.engine-user-closed", false) ?: false) ||
        EngineService.userShutdown || EngineService.isUserShutdownPersisted(this)
    }
    if (userClosedEngine) EngineService.userShutdown = true
    pageRecovery.restoreRecreationBudget(savedInstanceState?.getBoolean("dsh.renderer-recreation-attempted", false) ?: false)
    // 0.13.3 W2：引擎鉴权模块绑定应用上下文（EngineProbe 等 object 调用方的 cookie 来源）。
    EngineAuth.initContext(this)
    // 崩溃标记：进程级未捕获异常写入 filesDir/.crashed（下次启动测试界面
    // 提示），随后交回默认 handler——只记录，不吞异常、不阻止崩溃。
    installCrashMarker()
    // 启动即 TTL 清扫临时工作区（issue #60 F5.1：7 天过期文件自动回收）
    //
    // 性能审计 2026-11-02 #5：**移出主线程**。
    //
    // 原实现直接在 onCreate 同步跑：sweepWorkspace 会 listFiles() 整个来件临时工作区，
    // 再对 `.sessions` 下**每个 json 各做一次 readText + JSONObject 解析**，最后逐条 stat。
    // 这是本 Activity 唯一一处「随用户来件量增长」的主线程冷启成本，且上界无硬限
    // （TTL 是 7 天，重度用户可以让 .sessions 累积数百条）。
    //
    // 为什么挪走是**零行为变化**：它的语义只是「删掉 7 天前的过期临时文件」，早两秒晚两秒
    // 对用户没有任何可观测差异。与 processIncomingIntent 的顺序也不构成正确性问题——
    // 新来件 age=0，永远不在 TTL 删除集里（sweepWorkspace 只删 lastModified < now - TTL 的项）。
    // 异常仍按原样吞掉（清扫失败不得影响启动）。
    Thread({
      try { FileIncoming.sweepExpired(this) } catch (_: Throwable) {}
    }, "dsh-incoming-ttl-sweep").apply { isDaemon = true }.start()
    // S1-11：**冷启动不再弹通知权限**。旧实现在 onCreate 里直接 launch：应用刚打开、用户还
  // 不知道这是干什么的，系统弹窗先来了——没有前置说明，拒绝了也没有任何后果提示，而
  // 后果其实很重（引擎提问/授权请求没有超时，通知被丢 = 任务永久挂起）。
    // 现在的口径：**到真的要用通知时才请求**，并且先给一句「为什么」（见 ensureNotificationPermission），
    // 一次会话最多弹一次。
    noteNotificationPermissionState()
    val crashFile = File(filesDir, ".crashed")
    if (crashFile.exists()) {
      crashInfo = try { crashFile.readText() } catch (_: Exception) { null }
      crashFile.delete()
    }
    // 开发者日志开关已开（上次会话）：进程启动即恢复收集。
    if (DevLogPrefs.isEnabled(this)) {
      LogCollector.start(this)
      LogCollector.log("dsh-shell", "app onCreate (dev log on)")
    }
    // 沉浸式：内容延伸到系统栏区域（状态栏常态收起，边缘滑动临时呼出）。
    WindowCompat.setDecorFitsSystemWindows(window, false)
    if (Build.VERSION.SDK_INT >= 30) {
      window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING)
    }
    // 0.13.7fx-1（真机反馈）：只做 edge-to-edge 还不够——有挖孔/刘海的机器上，系统默认把窗口内容
    // 拦在挖孔下方，最顶部（原状态栏位置）留出一条窗口底色，用户看到「最顶部的黑带」。
    // 允许内容画进短边挖孔区，内容避让交给推给页面的 --dsh-android-system-top。
    if (android.os.Build.VERSION.SDK_INT >= 28) {
      window.attributes = window.attributes.apply {
        layoutInDisplayCutoutMode =
          android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }
    uiChrome.applyImmersive(uiChrome.immersivePrefs())
    val root = FrameLayout(this)
    // provider 缺失或升级窗口期内 WebView 构造本身会抛（无 GMS 精简 ROM / WebView 被停用 /
    // provider 热更新中——低端与老设备实测情形）。旧路径在 onCreate 直接炸：无诊断、无引导页，
    // 系统层面表现为「点开即崩」。改为如实落 boot-diag + 一句话告知 + finish 干净退出；
    // 早退后各 lateinit 面由 ::isInitialized 闸门挡住，onDestroy 不碰未建对象。
    // （赋值保持 `webView = WebView(this)` 字面形态——ForegroundPageRecoveryWiringTest 线序钉。）
    val webViewConstructStartMs = android.os.SystemClock.elapsedRealtime()
    try {
      webView = WebView(this)
      // 性能审计 #6：WebView 构造耗时（Chromium provider 首次加载 native 库的成本）。
      BootPhaseTrace.mark(
        this,
        BootPhaseTrace.WEBVIEW_CONSTRUCT,
        "ms=" + (android.os.SystemClock.elapsedRealtime() - webViewConstructStartMs),
      )
    } catch (t: Throwable) {
      LogCollector.writeBootDiag(
        this,
        "webview-construct",
        "webview_provider_available=${WebViewShim.providerAvailable()}" +
          " error=${t.javaClass.simpleName}: ${t.message}",
      )
      Toast.makeText(this, R.string.ds_webview_provider_missing, Toast.LENGTH_LONG).show()
      finish()
      return
    }
    webView.apply {
      id = View.generateViewId()
      visibility = View.GONE
      // §2.3（0.14.1 块C）：未设背景色时默认白，白屏在视觉上与「正常空页」不可区分——渲染失败
      // 就看不出来。设中性深色，使「没渲染出来」一眼可辨（与引导页同色系，避免闪白）。
      setBackgroundColor(MAIN_WEBVIEW_BACKGROUND)
    }
    webViewRef = webView
    legacyWebOwner = java.lang.ref.WeakReference(this)
    root.addView(webView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    guideView = guideRenderer.buildGuideView()
    guideRenderer.management.restore(savedInstanceState?.getString("dsh.guide-page"))
    root.addView(guideView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    setContentView(root)
    // 性能审计 #6：onCreate 主线程段到此结束（setContentView 返回即首帧内容已提交视图树）。
    BootPhaseTrace.mark(this, BootPhaseTrace.ON_CREATE)
    // 开屏视频是最上层视图：加在 guideView 之后、任何宿主视图之前。
    splashRoot = root
    splashOverlay = SplashOverlay(root) { code ->
      LogCollector.log("dsh-splash", "video stopped: " + code)
      finishSplash("failure-" + code, animate = false)
    }
    // 0.14.1 用户反馈：公共导出目录（Documents/dshdata）的供给必须在**不依赖引擎状态**的地方触发。
    // 旧实现只从 startEngine()/shellEnv() 进入，而 startEngine() 在「引擎已可连或进程还活着」时
    // 早退、onResume 的探活发现引擎活着也不再走启动流程 → 授权之后没有任何东西会再跑一次建目录，
    // 用户看到的就是「Documents 下一直没有 dshdata」。
    provisionPublicRepoAndRefreshChip(PublicRepoProvision.TRIGGER_ON_CREATE)
    browserHost = BrowserHost(this, root, webView)
    vdisplayHost = VdisplayHost(root, webView)
    // The accessibility control service carries the model-facing browser* ops; it reaches this
    // Activity-owned isolated WebView only through the process-wide holder.
    BrowserHostHolder.host = browserHost
    val imeLayout = MainWebImeLayout(window, root)
    val imeType = WindowInsetsCompat.Type.ime()
    val imeAnimations = mutableSetOf<WindowInsetsAnimationCompat>()
    var lastImeBottom = 0
    fun updateWebIme(bottom: Int) {
      lastImeBottom = bottom
      val density = resources.displayMetrics.density
      val cssBottom = pxToCssPx(bottom, density)
      val cssOverlap = pxToCssPx(imeLayout.overlap(bottom), density)
      if (webImeBottomInset == cssBottom && webImeLayoutInset == cssOverlap) return
      webImeBottomInset = cssBottom
      webImeLayoutInset = cssOverlap
      scheduleWebInsetsPush()
    }
    root.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
      if (left != oldLeft || top != oldTop || right != oldRight || bottom != oldBottom) {
        imeLayout.refreshWindowBounds()
        updateWebIme(lastImeBottom)
      }
    }
    // The DOM frame handles the overlap. Keep Chromium from applying it a second time.
    ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
      ViewCompat.onApplyWindowInsets(view, WindowInsetsCompat.Builder(insets)
        .setInsets(imeType, androidx.core.graphics.Insets.NONE)
        .setVisible(imeType, false)
        .build())
    }
    ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
      imeLayout.refreshWindowBounds()
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      val cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
      val mandatoryGestures = insets.getInsets(WindowInsetsCompat.Type.mandatorySystemGestures()).bottom
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      val density = resources.displayMetrics.density
      fullScreenDisplay = FullScreenDisplay.enabled(this)
      fun edge(bar: Int, camera: Int) =
        pxToCssPx(FullScreenDisplay.edge(bar, camera, fullScreenDisplay), density)
      webSystemTopInset = edge(bars.top, cutout.top)
      applyBottomInset(bars.bottom, mandatoryGestures, density)
      // #182-2：左右同样取系统栏与挖孔的较大者（横屏且侧边挖孔时 cutout.left/right > 0）。
      webSystemLeftInset = edge(bars.left, cutout.left)
      webSystemRightInset = edge(bars.right, cutout.right)
      // Commit the destination once. Forwarding intermediate animation insets
      // invalidates the entire document style while a long chat is on screen.
      updateWebIme(ime)
      scheduleWebInsetsPush()
      if (guideViewReady) {
        val gutter = resources.getDimensionPixelSize(R.dimen.ds_guide_gutter)
        guideView.setPadding(
          gutter,
          gutter + bars.top,
          gutter,
          gutter + maxOf(bars.bottom, ime),
        )
      }
      insets
    }
    ViewCompat.setWindowInsetsAnimationCallback(
      root,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        override fun onPrepare(animation: WindowInsetsAnimationCompat) {
          if (animation.typeMask and imeType != 0) imeAnimations.add(animation)
        }

        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>,
        ): WindowInsetsCompat = insets

        override fun onEnd(animation: WindowInsetsAnimationCompat) {
          if (!imeAnimations.remove(animation) || imeAnimations.isNotEmpty()) return
          val settled = ViewCompat.getRootWindowInsets(root) ?: return
          val ime = settled.getInsets(imeType).bottom
          imeLayout.refreshWindowBounds()
          updateWebIme(ime)
        }
      },
    )
    ViewCompat.requestApplyInsets(root)
    configureWebView()
    // §2.4（0.14.1 块C）：内核版本必须在**首启路径**上落盘，不只进诊断包——老设备白屏时
    // 页面根本跑不起来，用户拿不到版本就无法自助；落 boot-diag.log 后 `run-as cat` 即可取。
    reportWebViewVersion("onCreate")
    // #682 收口：外部可达的特权 action 已全部移除——重试改为进程内一次性标志
    // （见 pendingSelfRetry）；ACTION_UPDATE 的 adb 触发入口直接删除（runUpdate 定义
    // 保留在 EngineStartFlow，但不再有任何外部 intent 入口——导出的 launcher Activity
    // 无法区分「adb 联调」与「任意第三方应用」，两者走的是同一条显式组件 intent）。
    if (consumePendingSelfRetry()) {
      retryEngineExplicitly()
    } else {
      // 来件接线（VIEW/SEND 外部来件）已迁至 FileIncoming.processIncomingIntent：
      // 校验净化→后台拷贝临时工作区→待发清单投递引擎侧插件；拒绝/失败经 showTestNotification 提示。
      // 0.13.8 #174：startEngineFlow 提前——引擎启动是异步的，先拉起缩短
      // 「拷完 POST 早于引擎 listen」的竞态窗口（投递另有待发清单 + 引擎就绪钩子兜底）。
      // 「打开应用后自动启动」关闭时停在启动页；手动点「启动引擎」仍会拉起引擎。
      if (!userClosedEngine) {
        if (guideRenderer.resumeSafeModePreparation()) {
          // The recreated guide owns the pending explicit Safe Mode action.
        } else if (SplashStore.autoStart(this)) {
          maybePlaySplash(force = false)
          startEngineFlow(entry = StartEntryPoint.ON_CREATE)
        } else {
          // 关闭自动启动后必须显式停在启动页：webView 初始为 GONE，而 guideView
          // 自带 GONE，什么都不做的话用户会看到一片空白（没有可点的「启动引擎」）。
          showGuide()
        }
      }
      handleIncomingIntent(intent)
      // P0-1：冷启动路径的通知落点（热路径在 onNewIntent）。放在 startEngineFlow 之后：
      // 落点要等页面把会话列表装起来，故这里只登记，真正的投递由页面就绪/onNewIntent 触发。
      consumeNotifyRoute(intent)
    }
  }

  /**
   * 通知点击的**落点**（0.14.1 批 4 / P0-1）。
   *
   * 缺陷形态：`NotifyCenter.contentIntent` 一直在写 `dsh.notify.*` extras，而**全仓没有读取者**、
   * `MainActivity` 也没有 `onNewIntent` ⇒ 整族通知是单向公告板：点进去只是把应用拉到前台，
   * 停在原页面——不打开对应会话、不定位那条待答问题。同一处还把 sessionId 与 agentId 写进
   * 同一个 key（已拆成 [NotifyCenter.EXTRA_TARGET_SESSION] / [NotifyCenter.EXTRA_TARGET_AGENT]）。
   *
   * 落点由**页面**执行（`window.__dshOpenSession`，页面才有会话视图与切换能力）；壳侧只负责
   * 把 id 送进去、并在送不进去时**说话**（不静默）。
   */
  private var pendingNotifySession: String? = null
  private var notifyIntentRevision = 0L

  // A click/foreground transition is not proof a particular chat was displayed. Query the
  // authoritative visible-main-view marker after navigation; never clear other chats' reminders.
  private val observeLiveReport = { runOnUiThread { checkViewedReport() } }
  private var viewedReportProbe = 0L
  private fun canCheckViewedReport(): Boolean =
    pageUiActive && webViewReady && hasWindowFocus() && webView.visibility == View.VISIBLE &&
      isEngineSource(trustedTopFrameUrl) && phoneSettings?.showing != true

  private fun checkViewedReport() {
    val probe = ++viewedReportProbe
    if (!canCheckViewedReport()) return
    val generation = pageRecovery.generation
    val route = notifyIntentRevision
    webView.evaluateJavascript("typeof window.__dshVisibleReportSession === 'function' ? window.__dshVisibleReportSession() : null") { raw ->
      if (probe != viewedReportProbe || route != notifyIntentRevision ||
        !pageRecovery.accepts(generation) || !canCheckViewedReport()) return@evaluateJavascript
      val id = runCatching { org.json.JSONTokener(raw ?: "null").nextValue() as? String }.getOrNull()
      if (!id.isNullOrBlank()) TaskLiveNotification.viewed(this, id)
    }
  }
  // 落点重试：冷启动时页面往往还没装好会话视图，__dshOpenSession 会先回 false。
  // 旧实现拿到 false 就一次性放弃并弹失败提示 ⇒ 用户点通知冷启动**经常落空**。
  private var notifyRouteAttempts = 0
  private val NOTIFY_ROUTE_MAX_ATTEMPTS = 12
  private val NOTIFY_ROUTE_RETRY_MS = 800L

  private fun consumeNotifyRoute(intent: Intent?) {
    // 交互类通知（提问 / 审批）只带 EXTRA_TARGET_AGENT，旧实现只读 session 键 ⇒ 点开不落点。
    // 解析规则抽在 NotifyCenter.resolveNotifyTarget（纯函数，可离线判定）。
    val session = NotifyCenter.resolveNotifyTarget(
      intent?.getStringExtra(NotifyCenter.EXTRA_TARGET_SESSION),
      intent?.getStringExtra(NotifyCenter.EXTRA_TARGET_AGENT),
    ) ?: return
    notifyIntentRevision++
    pendingNotifySession = session
    notifyRouteAttempts = 0
    deliverNotifyRoute()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    // SINGLE_TOP：应用已在前台时点击通知走这里（此前**没有这个覆写**，intent 直接丢掉）。
    setIntent(intent)
    if (consumePendingSelfRetry()) {
      retryEngineExplicitly()
      return
    }
    // issue #1605：来件（VIEW/SEND）同样必须走这条路径。
    // 旧实现只在 onCreate 调 FileIncoming.processIncomingIntent，于是「应用已在前台时分享文件」
    // （发送方常带 FLAG_ACTIVITY_SINGLE_TOP/CLEAR_TOP）拿到的是 onNewIntent —— 文件既不拷贝也不提示，
    // 用户以为分享成功了。冷启动与热路径现在共用同一个入口，两条路径不可能再分叉。
    handleIncomingIntent(intent)
    consumeNotifyRoute(intent)
    consumeOAuthReturn(intent)
  }

  /**
   * 订阅登录回跳（0.14.11）：把授权页上的「返回 DeepCode」落到实处。
   *
   * 缺陷形态（真机 2026-11-07）：回调页用 intent:// 自动跳转，manifest 里没有该 scheme，
   * 系统弹「打开方式」且列表里没有本应用；用户点按钮时同样落到选择器。
   * scheme 补齐后这个 Intent 直达本 Activity（singleTop ⇒ onNewIntent），这里只做两件
   * 用户可感知的事：把应用拉回前台（系统已做，这里兜底）并提示结果仍由插件轮询给出，
   * 避免「回到应用但页面看起来没动静」。URI 不携带 code/state，兑换仍在引擎侧完成。
   */
  private fun consumeOAuthReturn(intent: Intent?) {
    val data = intent?.data ?: return
    if (!OAuthReturnLink.matches(data)) return
    try {
      android.widget.Toast.makeText(
        this,
        UiText.t(this, "已返回 DeepCode，正在完成账号连接…", "Back in DeepCode. Finishing the account connection…"),
        Toast.LENGTH_SHORT,
      ).show()
    } catch (_: Throwable) {
    }
  }

  /**
   * 外部来件的**唯一**处理入口（issue #1605）：冷启动（[onCreate]）与热重启（[onNewIntent]）同调。
   *
   * null 安全：`processIncomingIntent` 自己在没有可用 uri 时什么都不做（返回而不抛），
   * 这里只负责把通知回调接上（拒绝/失败必须说话，见该函数的契约）。
   */
  private fun handleIncomingIntent(intent: Intent?) {
    if (intent?.data?.scheme != "com.dsharnessmobile.shell") FileIncoming.processIncomingIntent(this, intent) { title, text -> showTestNotification(title, text) }
  }

  /** 把待投递的通知落点交给页面；页面未就绪则留到 onPageFinished 再送一次。 */
  internal fun deliverNotifyRoute() {
    val session = pendingNotifySession ?: return
    if (!pageUiActive || !webViewReady || webView.visibility != android.view.View.VISIBLE) return
    pendingNotifySession = null
    val script = "(() => { try { return (typeof window.__dshOpenSession === 'function') && window.__dshOpenSession(" +
      jsString(session) + ") === true } catch (e) { return false } })()"
    try {
      val generation = pageRecovery.generation
      val revision = notifyIntentRevision
      webView.evaluateJavascript(script) { raw ->
        if (revision != notifyIntentRevision) return@evaluateJavascript
        if (!pageRecovery.accepts(generation)) { pendingNotifySession = session; return@evaluateJavascript }
        if (raw?.trim() != "true") {
          // 冷启动竞态：页面还没装好会话视图时 __dshOpenSession 会先回 false。
          // 有界重试（最多 12 次 / 约 10s）后再判失败——只有真删除/真不可开才弹失败提示。
          if (notifyRouteAttempts < NOTIFY_ROUTE_MAX_ATTEMPTS) {
            notifyRouteAttempts += 1
            pendingNotifySession = session
            webView.postDelayed({ deliverNotifyRoute() }, NOTIFY_ROUTE_RETRY_MS)
            return@evaluateJavascript
          }
          notifyRouteFailed()
        }
      }
    } catch (t: Throwable) {
      Log.w("dsh-notify", "notify route failed: " + t.message)
      notifyRouteFailed()
    }
  }

  private fun notifyRouteFailed() {
    runOnUiThread {
      if (!pageUiActive) return@runOnUiThread
      try {
        Toast.makeText(
          this,
          UiText.t(this, "无法打开对应的会话（可能已被删除）——请从会话列表手动选择", "Could not open that session (it may have been deleted). Pick it from the session list."),
          Toast.LENGTH_LONG,
        ).show()
      } catch (_: Throwable) {
      }
    }
  }

  /** 任务移除清理见 EngineService.onTaskRemoved（生命周期礼仪 F5.3：让位+尽力清理，不反弹）。 */

  /** 首启向导已移除（决策 2026-08-23）：初始页（GuideChrome 运行时状态/解压进度/崩溃/日志）
   *  已足够承载首启信息；配置项（共享目录/镜像/ADB 授权）经设置面与「工具与环境」页承托。 */

  override fun onResume() {
    super.onResume()
    pageRecovery.resume()
    TaskLiveNotification.onReportPosted = observeLiveReport
    if (!RepairState.active && RepairState.required(this)) {
      if (RepairState.coldStartAttemptInFlight()) {
        // Resume passive observation of the one already authorized attempt. Do not spawn or reset retries.
        engineFlow.startMonitor()
        return
      }
      showGuide()
      applyRepairRequiredGuide()
      return
    }
    if (recoverPageIfPending()) {
      if (!userClosedEngine) engineFlow.startEngineService() // Native fallback/recreation does not disable task protection.
      return // A dead renderer is never reused, even by a liveness callback.
    }
    if (pendingWebPresentation) showWeb()
    photoCaptureController.flushDeferredReceipt()
    // CONTRACT §4：非前台挂起的插件装配失败呈现，回前台时消费一次（与上一条同款）。
    // latch 仍为真才呈现——若期间用户已显式重试/进了安全模式（latch 已清），这里就不该再
    // 把人按回错误页；那时后续的启动路径会给出新的相位。
    if (pendingClientPluginFailurePresentation) {
      pendingClientPluginFailurePresentation = false
      if (engineFlow.clientPluginTreeFailedLatch) {
        showGuide()
        applyGuidePhase(
          GuidePhase.Error,
          getString(R.string.ds_client_plugin_fail_title),
          getString(R.string.ds_client_plugin_fail_hint, clientPluginFailureReason()),
        )
      }
    }
    pendingAuthRejectedUrl?.let { url ->
      pendingAuthRejectedUrl = null
      scheduleEngineAuthRecovery(url)
    }
    if (initialAuthRecoveryPending) startInitialEngineAuthRecovery()
    if (::browserHost.isInitialized) browserHost.onActivityResumed()
    // 0.14.0：内置 adb 退役——原 ST-01「回前台同步 All Files Access 偏好」随 ADB 授权面一并移除
    // （特权面改由 Shizuku 承载，不再有需要回前台收敛的门1 prefs）。
    // ST-11：开发者日志回前台补启——EngineService 退出时采集器可能已停而偏好仍为开，
    // 「开关事实 = 偏好 && 在跑」由 DevLogControl 保证（幂等；偏好关时 no-op）。
    DevLogControl.ensureStarted(this)
    // 0.14.1 批 3（P3-2）：渠道**展示名**随用词更新同步（幂等；未变则零写入）。
    // 为什么挂在 onResume 而不是只在创建渠道时：`channelFor` 在 channelsInitialized 之后只读
    // prefs 映射、不再走创建分支，改名代码写在创建路径里对老装机等于没写（设备实测撞到）。
    try {
      NotifyCenter.syncChannelNames(this)
    } catch (_: Throwable) {
      // 名称同步失败不得影响启动（渠道本身仍可用，只是可能显示旧词）。
    }
    // 「打开应用后自动启动」关闭时，只保留对**已在运行**引擎的监控，不再自动拉起。
    val autoStart = SplashStore.autoStart(this)
    // 前台引擎监控：引擎被杀/崩溃时自动回退测试界面，恢复后回 WebUI。
    if (!userClosedEngine) {
      engineFlow.startMonitor()
    }
    // 2026-08-24 修复（真机实锤：通知链路不消费的根因）：startEngineService（foreground service
    // + WatchdogV2 tick）此前只在 startEngineFlow 首次轮询成功时挂载——**引擎先跑、app 后启动
    // （后台恢复/热启动）时服务从未启动 → watchdog 缺失 → 通知消费（task-done 标记）/自动回退
    // /唤醒锁全链路失效**。onResume 幂等确保服务启动（已在跑则 no-op）。
    if (!userClosedEngine && autoStart) {
      engineFlow.startEngineService()
    }
    // 悬浮球页面避让帧消费者（OverlayService → WebView body padding；先于
    // ensureStarted 注册——startService 的 onCreate 同步 emit 首帧，注册晚了会丢帧）。
    OverlayService.frameConsumer = { js ->
      runOnUiThread {
        try {
          if (pageUiActive && webViewReady) webView.evaluateJavascript(js, null)
        } catch (_: Exception) {
        }
      }
    }
    // v2 页面宿主 API 求值器（design.md §6.2 N3/N4）：原生按需单次求值 window.__dshOverlayHost.*，
    // 取会话/工作区/命令真源。只在主线程、只在页面就绪时求值；未就绪回 null，调用方走降级分支。
    OverlayPageHost.readiness = { overlayPageReady }
    OverlayPageHost.evaluator = { expr, callback ->
      runOnUiThread {
        try {
          if (overlayPageReady) {
            webView.evaluateJavascript(expr) { raw -> callback(raw) }
          } else {
            callback(null)
          }
        } catch (_: Exception) {
          callback(null)
        }
      }
    }
    OverlayAttachmentBus.recheckPending()
    // 本体回到前台：悬浮入口隐藏（服务与后台 Agent 不停，overlay v2 的 onHostForeground 收口）。
    // 0.13.2 W7 + ST-02：悬浮球开关已开且权限在场时补启。权限缺失时 OverlayController 把偏好
    // 回落 false，本行随即短路——不再每次回前台弹系统页。
    // S2-17：另外结算「用户已经表达过开启意图、刚去系统页授了权」这一笔——旧实现里这条路径
    // 是死路（偏好已回落 → 短路 → 球不出现、开关自己变回关闭、零解释）。
    OverlayController.ensureStarted(this)
    OverlayController.settlePendingEnable(this)
    // 0.14.0：ADB 端口预取与 server 预热随内置 adb 退役（Shizuku UserService 自身常驻，无需预热）。
    // Back from the directory picker / Termux: re-route if the engine came up.
    // 仅当 WebView 未展示（引导页/首次启动）时才探测并重路由；相册/文件选择器
    // 返回时 WebView 已可见，探测超时会误触发 showWeb→reload，导致 JS 状态丢失。
    guideRenderer.refreshGuideMeta()
    // 授权返回后的**自愈点**（0.14.1 用户反馈）：从「所有文件访问」页回来时引擎通常还在跑，
    // 于是启动流程不会重跑、建目录也不会重试——这里补一次，只在还没成功过时才做。
    provisionPublicRepoAndRefreshChip(PublicRepoProvision.TRIGGER_ON_RESUME)
    // FX-210.5：探活不得在主线程（onResume 每次回前台都跑；cookie 取不到 + 3080 半死时
    // 单次同步 HTTP 为秒级）。后台探活 + 主线程分流，失败原因结构化落盘。
    if (!userClosedEngine && autoStart && !guideRenderer.preparingSafeMode && webView.visibility != View.VISIBLE) {
      probeEngineOffMainThread { running ->
        if (!running && !userClosedEngine && SplashStore.autoStart(this) && webView.visibility != View.VISIBLE) startEngineFlow(entry = StartEntryPoint.ON_RESUME)
      }
    }
    // 主题补推：从系统设置/SAF 返回时系统主题可能已变（兜底桥时序覆盖）。
    if (::webView.isInitialized) {
      pushSystemDark(webView)
      pushWebInsets()
      if (isEngineSource(webView.url ?: "")) {
        deliverNotifyRoute()
        deliverRecoveryNotice()
      }
    }
    // M3：从系统授权页返回——上次 pick 因缺权限挂起时按授权结果续启/结算（迁至 DirectoryPickerController）。
    dirPickerController.settlePendingOnResume()
    // 0.13.8 批 H：从「安装未知应用」授权页返回——已授权则续继 APK 更新包的安装。
    // 0.14.6：结算动作搬进唯一状态机（引导页与设置页走同一条闭环，不会再出现某入口卡在「等授权」）。
    apkUpdate.settleAfterResume()
  }

  /**
   * 公共导出目录供给 + 刷新存储 chip（0.14.1 用户反馈）。
   *
   * 两条与旧实现的关键差别：
   *  1. **触发点与引擎解耦**：旧实现挂在 `startEngine()` 的早退点后面（引擎活着就整段跳过），
   *     这里由 Activity 生命周期触发，`onResume` 因而成为「授权返回后自愈」的闭环。
   *  2. **只在还没成功过时才做**（[PublicRepoProvision.needsRetry]）：成功即幂等跳过，
   *     不因为「每次回前台」而反复做文件系统操作。
   *
   * 文件系统操作放后台线程（失败路径可能带 IO 异常），完成后回主线程刷 chip。
   */
  internal fun provisionPublicRepoAndRefreshChip(trigger: String) {
    if (!PublicRepoProvision.needsRetry(engineManager.publicRepoStatus())) return
    Thread(
      {
        engineManager.provisionPublicRepo(trigger)
        runOnUiThread { guideRenderer.refreshGuideMeta() }
      },
      "dsh-public-repo",
    ).start()
  }

  /**
   * FX-210.5：引擎探活的后台入口。EngineProbe.check 是同步 HTTP（connect+read 各 800ms，
   * 半死引擎下为秒级下限），主线程调用会直接冻结 onResume/首帧；失败态以结构化原因落盘
   * （reason/latencyMs，不含任何令牌）。
   */
  private fun probeEngineOffMainThread(onResult: (Boolean) -> Unit) {
    if (userClosedEngine || EngineService.userShutdown || isFinishing || isDestroyed) return
    val generation = pageRecovery.generation
    Thread {
      val probe = try {
        EngineProbe.check()
      } catch (t: Throwable) {
        org.json.JSONObject().put("running", false).put("error", t.javaClass.simpleName)
      }
      if (!pageRecovery.accepts(generation) || userClosedEngine || EngineService.userShutdown || isFinishing || isDestroyed) return@Thread
      val running = probe.optBoolean("running", false)
      if (!running) {
        LogCollector.log(
          "dsh-engine-probe",
          "probe miss: reason=" + probe.optString("error").ifBlank { "unknown" } +
            " latencyMs=" + probe.optLong("latencyMs", -1L),
        )
      }
      runOnUiThread {
        try {
          if (pageRecovery.accepts(generation) && !userClosedEngine && !EngineService.userShutdown && !isFinishing && !isDestroyed) onResult(running)
        } catch (_: Throwable) {
        }
      }
    }.apply { isDaemon = true; name = "engine-probe" }.start()
  }

  /** 窗口重新获得焦点时重应用沉浸式（系统栏 flag 会随焦点变化被重置）。
   *  ST-10：读与都用 ShellState.ImmersiveMode 单一真源，本类不再自带私有副本。 */
  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) {
      ImmersiveMode.apply(this, ImmersiveMode.isEnabled(this))
      checkViewedReport()
    } else {
      viewedReportProbe++
    }
  }

  private var phoneSettings: PhoneSettingsPanel? = null

  internal fun showPhoneSettings(open: (PhoneSettingsPanel) -> Unit) = runOnUiThread {
    if (!pageUiActive || !hasWindowFocus()) return@runOnUiThread
    viewedReportProbe++
    phoneSettings?.close()
    val panel = PhoneSettingsPanel(this) { dismissed ->
      // The old window's asynchronous dismiss may run after its replacement opens.
      if (phoneSettings === dismissed) {
        phoneSettings = null
        checkViewedReport()
      }
    }
    phoneSettings = panel
    open(panel)
    if (!panel.showing && phoneSettings === panel) phoneSettings = null
  }

  override fun onPause() {
    if (TaskLiveNotification.onReportPosted === observeLiveReport) TaskLiveNotification.onReportPosted = null
    viewedReportProbe++
    phoneSettings.also { phoneSettings = null }?.close()
    // 本体退到后台：悬浮入口恢复（v2 只动窗口，服务与 Agent 不受影响）。
    // 退后台不继续解码视频（省电、避免后台播放）；回前台且仍在等引擎时续播。
    splashOverlay?.pause()
    pageRecovery.pause()
    legacyWebDocument.invalidatePendingCalls()
    engineFlow.stopMonitoring() // Only Activity page probes/heartbeats; EngineService task watchdog remains running.
    // BrowserHost owns its independent background policy; do not pause global WebView timers.
    if (::browserHost.isInitialized) browserHost.onActivityPaused()
    super.onPause()
  }

  override fun onStart() {
    super.onStart()
    splashOverlay?.resume()
    if (::vdisplayHost.isInitialized) vdisplayHost.reattach()
    startVdisplayReaper()
  }

  /**
   * 虚拟屏空闲回收兜底（0.14.0 用户要求：「对话数分钟不运行且虚拟屏无操作则 kill 掉，
   * 否则会一直占用资源」）。
   *
   * 为什么需要周期任务而不是只在 vd op 入口回收：面板关掉、AI 也不再调用之后，
   * 就没有任何 vd op 会进来了——那条路永远不触发，屏会一直挂着。这里每 2 分钟扫一次，
   * 由 [VdisplayController.reclaimIdle] 判定（阈值 10 分钟未使用）。
   *
   * 成本：仅比较时间戳；无屏时是一次空列表遍历。
   */
  private fun startVdisplayReaper() {
    if (vdisplayReaper != null) return
    val handler = android.os.Handler(android.os.Looper.getMainLooper())
    val task = object : Runnable {
      override fun run() {
        try {
          VdisplayController.reclaimIdle(applicationContext)
        } catch (_: Throwable) {
          // 回收是尽力而为：任何异常都不得影响界面（资源会在下次回收窗口再试）。
        }
        // 冻结态兜底供能（0.14.10）：页面轮询不在前台/未挂载时，reaper 兼任限频重试触发；
        // reaper 本就不触碰几何，重算走 applyStageBounds 同一幂等入口。
        if (::vdisplayHost.isInitialized) vdisplayHost.recheck()
        handler.postDelayed(this, VDISPLAY_REAP_INTERVAL_MS)
      }
    }
    handler.postDelayed(task, VDISPLAY_REAP_INTERVAL_MS)
    vdisplayReaper = handler
  }

  override fun onStop() {
    // 退后台：停止回收定时器（进程存活期间由 vd op 入口路径兜底，避免后台空转）。
    vdisplayReaper?.removeCallbacksAndMessages(null)
    vdisplayReaper = null
    if (::vdisplayHost.isInitialized) vdisplayHost.detachForBackground()
    super.onStop()
  }

  override fun onSaveInstanceState(outState: Bundle) {
    outState.putString("dsh.guide-page", guideRenderer.management.savedPage)
    outState.putBoolean("dsh.engine-user-closed", userClosedEngine)
    outState.putBoolean("dsh.renderer-recreation-attempted", pageRecovery.rendererRecreationAttempted)
    super.onSaveInstanceState(outState)
  }

  override fun onDestroy() {
    CuaReviewPage.close(this); attachmentDownloads?.close()
    // 视频必须与播放器一起在这里终结；否则 Activity 重建后播放器仍在后台解码。
    finishSplash("destroy", animate = false)
    splashOverlay = null
    splashRoot = null
    engineFlow.destroy() // Invalidate and cancel startup callers before destroying their page owners.
    // 0.14.6：解除更新状态机的超时定时器并把进行中相位收敛为可解释终态
    // （否则重新打开应用会看到一个永远不会动的「更新中」）。
    apkUpdateRef?.release()
    pageRecovery.pause()
    // #128 L1：控制面不再持有已销毁 Activity 的 WebView。
    if (::webView.isInitialized && webViewRef === webView) webViewRef = null
    // 悬浮球避让帧消费者清除（Service 侧持有引用，避免 Activity 泄漏）
    OverlayService.frameConsumer = null
    // v2 页面宿主求值器同理：持着本 Activity 的 WebView，不清就是一条泄漏引用。
    OverlayPageHost.evaluator = null
    OverlayPageHost.readiness = null
    dirPickerController.cancelTtl()
    guideRenderer.cancelPulse()
    // 兜底释放：Activity 销毁时清掉可能仍持有的屏幕常亮锁。
    try {
      if (screenWakeLock != null) {
        screenWakeLock?.release()
        screenWakeLock = null
      }
    } catch (_: Exception) {
    }
    // Tear down native stage owners before their trusted geometry source is destroyed.
    if (::vdisplayHost.isInitialized) vdisplayHost.destroy()
    if (::browserHost.isInitialized) {
      browserHost.destroy()
      if (BrowserHostHolder.host === browserHost) BrowserHostHolder.host = null
    }
    if (webViewReady) {
      themeRetryRunnable?.let { webView.removeCallbacks(it) }
      webView.destroy()
    }
    super.onDestroy()
    // EngineService owns the child lifecycle. An Activity can be recreated by
    // rotation, OEM memory policy, or a WebView transition without meaning that
    // the user asked to interrupt an active agent turn.
  }

  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    pushSystemDark(webView)
    pushWebInsets()
  }

  private var pendingBack: Any? = null
  private var backHistoryPending = false
  private var legacyBackProof: LegacyBackProof? = null

  private fun checkLegacyHistory(view: WebView, proof: LegacyBackProof) {
    if (view !== webView || legacyBackProof !== proof || !legacyWebDocument.waitingFor(proof) ||
      pageRecovery.rendererGone || enginePageFailed || view.copyBackForwardList().currentIndex != proof.expectedIndex ||
      !isEngineSource(view.url ?: "")) return
    view.evaluateJavascript(proof.observed()) { witnessed ->
      if (view === webView && legacyBackProof === proof && !pageRecovery.rendererGone && !enginePageFailed &&
        view.copyBackForwardList().currentIndex == proof.expectedIndex && isEngineSource(view.url ?: "")) {
        legacyWebDocument.sameDocumentHistory(proof, witnessed == "true")
        if (!legacyWebDocument.waitingFor(proof)) legacyBackProof = null
      }
    }
  }

  private fun resetBackDocument() {
    legacyBackProof = null
    pendingBack = null
    backHistoryPending = false
    backGateState.onPageStarted()
  }

  private fun beginBackRequest(view: WebView): Any {
    val request = Any()
    pendingBack = request
    view.postDelayed({
      if (pendingBack === request) {
        pendingBack = null
        backHistoryPending = false
        if (BuildConfig.DEBUG) Log.w(BackGate.TAG, "source=android result=timeout")
      }
    }, 1500)
    return request
  }

  /** Android buttons and committed predictive gestures share this dispatcher. */
  private fun installBackGate() {
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackStarted(backEvent: androidx.activity.BackEventCompat) {
        // 开屏视频在播时，返回手势只用于关视频，不把管理页的返回动画卷进来。
        if (splashOverlay?.isActive == true) return
        if (guideViewReady && guideView.visibility == View.VISIBLE) guideRenderer.management.beginBack()
      }
      override fun handleOnBackProgressed(backEvent: androidx.activity.BackEventCompat) {
        if (splashOverlay?.isActive == true || !guideViewReady || guideView.visibility != View.VISIBLE) return
        guideRenderer.management.progressBack(backEvent.progress)
      }
      override fun handleOnBackCancelled() {
        if (guideViewReady && guideView.visibility == View.VISIBLE) guideRenderer.management.cancelBack()
      }
      override fun handleOnBackPressed() {
        // 0.14.9：开屏视频播放时，系统返回（手势或按键）先关闭视频并消费本次返回。
        if (splashOverlay?.isActive == true) {
          finishSplash("back")
          return
        }
        if (guideViewReady && guideView.visibility == View.VISIBLE && guideRenderer.management.back()) return
        if (guideViewReady && guideView.visibility == View.VISIBLE) {
          dispatchActivityBack()
          return
        }
        if (!webViewReady || webView.visibility != View.VISIBLE || pageRecovery.rendererGone) {
          dispatchActivityBack()
          return
        }
        if (pendingBack != null) return
        val view = webView
        if (!isEngineSource(trustedTopFrameUrl)) {
          applyBackDecision(view, BackGate.decide(view.canGoBack(), "\"unavailable\""))
          return
        }
        if (::browserHost.isInitialized) browserHost.cancelPendingUiOpen()
        // Keep one in-flight press per document. Repeated key events during the same
        // renderer turn cannot close a second surface or dispatch two history steps.
        val request = beginBackRequest(view)
        val source = legacyWebDocumentTicket()
        val index = view.copyBackForwardList().currentIndex - 1
        val proof = if (source != null && index >= 0) LegacyBackProof(index) else null
        view.evaluateJavascript(proof?.decide(BackGate.DISPATCH_SCRIPT) ?: BackGate.DISPATCH_SCRIPT) { result ->
          if (pendingBack !== request) return@evaluateJavascript
          pendingBack = null
          if (!pageUiActive || view !== webView || view.visibility != View.VISIBLE ||
            (guideViewReady && guideView.visibility == View.VISIBLE) || splashOverlay?.isActive == true
          ) return@evaluateJavascript
          val decision = BackGate.decide(view.canGoBack(), result, backGateState.pageStackAvailable)
          if (BuildConfig.DEBUG) Log.i(BackGate.TAG, "source=android pageResult=$result decision=${decision.name}")
          applyBackDecision(view, decision, proof?.takeIf { source === legacyWebDocumentTicket() })
        }
      }

      private fun applyBackDecision(view: WebView, decision: BackDecision, proof: LegacyBackProof? = null) {
        when (decision) {
          BackDecision.CONSUME -> Unit
          BackDecision.GO_BACK_HISTORY -> {
            backHistoryPending = true
            beginBackRequest(view)
            legacyBackProof = proof
            legacyWebDocument.historyRequested(proof)
            view.goBack()
            // Some WebViews notify visited history before dispatching the DOM event. One later
            // observation is safe; it never navigates or resends the original operation.
            if (proof != null) view.postDelayed({ checkLegacyHistory(view, proof) }, 1500)
          }
          BackDecision.FINISH_ACTIVITY -> dispatchActivityBack()
        }
      }

      private fun dispatchActivityBack() {
        isEnabled = false
        try {
          onBackPressedDispatcher.onBackPressed()
        } finally {
          isEnabled = true
        }
      }
    })
  }

  /**
   * onPageFinished 后拉平层栈缓存：注入插件可能晚于首帧挂载，桥上推的初始信号会漏。
   * @param view - 已就绪的 WebView。
   */
  private fun pullBackGateState(view: WebView) {
    try {
      val generation = pageRecovery.generation
      view.evaluateJavascript(BackGate.READ_DEPTH_SCRIPT) { raw ->
        if (!pageRecovery.accepts(generation) || view !== webView) return@evaluateJavascript
        backGateState.onPageFinished(BackGate.parseDepth(raw))
      }
    } catch (t: Throwable) {
      Log.w(BackGate.TAG, "page stack pull failed: " + t.message)
    }
  }

  /**
   * Install the document-start locale bootstrap for dsh.
   *
   * dsh resolves its locale from __DSH_LOCALE__ inside the WebView. Without it the
   * page falls back to the browser language and the settings page can show a
   * language the shell never applied. The script reads the shell preference on
   * every document, so the reload after a switch is enough to converge.
   */
  /**
   * 安装内核能力垫片（见 [WebViewPolyfill]）。
   *
   * 与 locale bootstrap 同一机制（document-start），但**必须排在它之前**：
   * 垫片是页面能不能跑起来的前提，其它注入都建立在「页面活着」之上。
   *
   * 不支持 document-start 的内核由 host-web-compat 在页面入口补 URL 静态方法。
   */
  private fun installWebViewPolyfills() {
    try {
      if (!WebViewShim.supports(WebViewFeature.DOCUMENT_START_SCRIPT)) {
        Log.i(WebViewPolyfill.TAG, "No document-start support; using index URL fallback")
        return
      }
      WebViewCompat.addDocumentStartJavaScript(webView, WebViewPolyfill.SCRIPT, setOf("*"))
    } catch (t: Throwable) {
      Log.w(WebViewPolyfill.TAG, "Document-start failed; using index URL fallback: " + t.message)
    }
  }

  private fun installLocaleBootstrap() {
    try {
      val script = AppLanguage.bootstrapScript(AppLanguage.mode(this), AppLanguage.systemLanguages(this))
      WebViewCompat.addDocumentStartJavaScript(webView, script, setOf("*"))
    } catch (t: Throwable) {
      Log.w(TAG, "locale bootstrap could not be installed: " + t.message)
    }
  }

  /**
   * #686 第二层：安装桥帧来源守卫（见 [BridgeOriginGuard]）。
   *
   * 第一层是 [AndroidBridge.checkTrustedFrame]：每个桥方法入口校验**顶层帧 URL** 是否为引擎
   * origin。它关死了「顶层被劫持出引擎 origin」，但按定义读不到「调用者来自哪个子帧」——
   * 引擎 origin 顶层之下的跨源子帧仍够得到桥面（该缺口在 AndroidBridge 里如实登记）。
   *
   * 本层补的就是那个缺口：document-start 脚本让**每个文档自己**读 location.origin 与
   * 「是否为顶层帧」，非放行帧把 window.androidBridge 整体封死。两层互补，缺一不可：
   * 第一层挡顶层劫持，第二层挡子帧越权。
   *
   * 时序：唯一调用点在 loadConfirmedEnginePage()（:494），紧随其后就是 webView.loadUrl()（:502/:505）；
   * addJavascriptInterface 更早在 configureWebView()（:1527），两者同在主线程串行，故守卫必先于任何文档解析。
   *
   * 内核不支持 DOCUMENT_START_SCRIPT 时**必须发出可见告警**（不是静默跳过）：
   * 老内核上第二层不存在，只剩第一层，属已知风险，PR 里单独登记。
   */
  private fun installBridgeOriginGuard() {
    bridgeOriginGuardReady = false
    // 端口未确定就**不注册**，并报可见告警：不回退通配（http://127.0.0.1:* 会让本机任何
    // 其他端口的页面拿到桥，风险面比现状更大），也不用未确定的值（会把合法主帧误封）。
    if (!EngineEndpoint.confirmed || EngineEndpoint.port <= 0) {
      Log.w(TAG, "WARNING: bridge frame origin guard NOT installed (engine port not confirmed yet); cross-origin subframes can still reach window.androidBridge (#686)")
      try {
        LogCollector.writeBootDiag(this, "bridge-guard-port-unconfirmed", "EngineEndpoint.port=" + EngineEndpoint.port + " confirmed=" + EngineEndpoint.confirmed)
      } catch (t: Throwable) {
        Log.w(TAG, "bridge guard port diag failed: " + t.message)
      }
      return
    }
    // 精确 origin：只用 EngineEndpoint 的持久化值（EngineProbe.ENGINE_URL 派生于它）。
    val origins = listOf(EngineProbe.ENGINE_URL)
    bridgeOriginGuardReady = BridgeOriginGuard.install(webView, origins)
    attachmentDownloads = (attachmentDownloads ?: AttachmentDownloads(applicationContext)).also { downloads ->
      downloads.install(webView, EngineProbe.ENGINE_URL) { source ->
        isEngineSource(source) && isEngineSource(trustedTopFrameUrl)
      }
    }
    if (!bridgeOriginGuardReady) {
      // 可见告警：老内核降级。写日志 + 落启动诊断，运营侧能查到，不静默。
      Log.w(TAG, "WARNING: bridge frame origin guard NOT installed (kernel lacks DOCUMENT_START_SCRIPT); cross-origin subframes can still reach window.androidBridge (#686)")
      try {
        LogCollector.writeBootDiag(this, "bridge-guard-unsupported", "DOCUMENT_START_SCRIPT unavailable")
      } catch (t: Throwable) {
        Log.w(TAG, "bridge guard fallback diag failed: " + t.message)
      }
    }
  }

  /**
   * #686：顶层帧 URL 的**主线程镜像**，供 JavaBridge 线程上的桥面来源门禁判读。
   *
   * 为什么不直接读 `webView.url`：`@JavascriptInterface` 入口跑在 **JavaBridge 线程**，
   * 而 `WebView.getUrl()` 是 WebView 方法——仓内四处约定（`BackGate.kt` 类注释、
   * `docs/AGENTS/gotchas.md` 坑 226、`docs/AGENTS/ANDROID-API-USAGE.md` 的
   * 「@JavascriptInterface 跑在 JavaBridge 线程」一行、`docs/AGENTS/BRIDGE-API.md` 开头）
   * 都要求 WebView 方法切回主线程。桥面每个入口都要过这道门禁，把一个不确定性乘 77 次
   * 不值得；改成一个字段读，语义不变且不存在线程争议。
   *
   * 写入方只有主线程回调：`onPageStarted` / `onPageFinished` / `shouldOverrideUrlLoading`
   * （同源放行那一支）。与 [enginePageFailed] / `webFrameCommitted` 同形（都是 `@Volatile` 镜像）。
   * 初值空串 = 还没开始导航 ⇒ 门禁按 fail-closed 拒（首帧前一律拒是 #686 的既定姿态）。
   *
   * 刻意声明在本类**靠后的位置**（在所有被 `EXECUTION-MAP.md` 引用的行号之后）：
   * 这个文件的锚点密集（54 个），往前插字段会整体平移行号、把全部锚点判漂移。
   */
  @Volatile
  internal var trustedTopFrameUrl: String = ""
  private var bridgeOriginGuardReady = false

  private fun configureWebView() {
    // WebView 远程调试（debug 构建）：真机/模拟器 CDP 自动化验证 UI 行为。
    // AGP 8 默认不生成 BuildConfig，用 debuggable 标志判断。
    val debuggable = (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
    if (debuggable) android.webkit.WebView.setWebContentsDebuggingEnabled(true)
    // 版本敏感设置全部走 WebViewShim（单面真源）；引擎页吃共享 baseline 档。
    // 0.13.3：textZoom 持久化退役（D6 收益省略）——上游 ui-theme fontSize 原生管内容字号。
    WebViewShim.applyBaseline(webView.settings, appOwnsTheme = true)
    // 内核能力垫片必须最先注入：引擎 bundle 在模块求值期就会调用 URL.canParse，
    // 晚一步整块 entry 就崩（设备实测 WebView 110 + "URL.canParse is not a function"）。
    installWebViewPolyfills()
    // Locale bootstrap: dsh reads its preference through __DSH_LOCALE__ inside
    // the page. Inject it before the first load so the engine UI and the shell
    // agree on the language from the first frame.
    installLocaleBootstrap()
    webView.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url.toString()
        if (request.url.scheme == "blob") {
          return !BridgeOriginGuard.allowsEnginePreview(url, EngineProbe.ENGINE_URL, request.isForMainFrame, bridgeOriginGuardReady)
        }
        // 会话日志导出（issue apk#6 + 403 修复）：浏览器导航带 Origin:null /
        // sec-fetch-site 标记，会被 dsh 的 /api browser-trust fence 拒绝
        // （403 forbidden，防 DNS rebinding/跨站）。改为 app 内下载：
        // HttpURLConnection 无浏览器标记 → fence 放行（MuMu 实测验证）。
        // issue #919 壳侧一半：引擎插件在真下载前先发 HEAD 预检。旧判据只认 GET ⇒ HEAD 落到下面
        // 的 isEngineSource 分支交给 WebView 自己导航 ⇒ 插件拿到的是导航结果而不是导出通道 ⇒
        // 进错误分支，而那个错误弹窗被 Web 侧 CSS 隐藏 ⇒ 用户看到「什么也没发生」。
        // HEAD 必须拦，但**不得**触发下载（一次导出只该落一份文件），只回状态码。
        if (isSessionExport(url, request.method)) {
          if (isSessionExportPreflight(request.method)) {
            downloadSaver.probeSessionExport(url)
          } else {
            downloadSaver.downloadToDownloads(url, null)
          }
          return true
        }
        // 只允许引擎同源页面留在 WebView（特权桥 + 下载能力仅对引擎可信）；
        // 外部链接交给系统浏览器，防止不可信页面获得桥能力（社工/通知轰炸/任意下载）。
        val targetEngine = EngineEndpoint.confirmedGeneration
        if (isEngineSource(url)) {
          if (!request.isForMainFrame || view !== webView) return false
          if (engineDocument.isFragmentNavigation(view.url, url)) return false
          if (!engineDocument.matches(targetEngine, EngineEndpoint.confirmedGeneration)) return true
          legacyWebDocument.navigationRequested()
          trustedTopFrameUrl = url
          view.loadUrl(url)
          engineDocument.navigated(targetEngine)
          return true
        }
        downloadSaver.openInExternalBrowser(request.url)
        return true
      }

      override fun onReceivedError(view: WebView, errorCode: Int, description: String, failingUrl: String) {
        if (isEngineSource(failingUrl)) {
          enginePageFailed = true
          clearEngineWebViewCache("received-error")
          showGuide()
        }
      }

      /**
       * §2.3（0.14.1 块C）：HTTP 层失败（4xx/5xx）此前**零实现**——`onReceivedError` 只覆盖
       * 传输层失败（DNS/拒绝连接），服务端返回 500 时它**不触发**，于是「引擎活着但页面 500」
       * 与「正常空页」在诊断上不可区分。这里把状态码落到启动诊断面（`source=http-error`）。
       * 只在引擎同源时置位：外部跳转不该污染引擎页面健康度。
       */
      override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
        super.onReceivedHttpError(view, request, errorResponse)
        if (!isEngineSource(request.url.toString())) return
        try {
          LogCollector.writeBootDiag(
            this@MainActivity,
            "http-error",
            "url=${request.url} status=${errorResponse.statusCode} reason=${errorResponse.reasonPhrase ?: ""}"
          )
        } catch (t: Throwable) {
          Log.w(TAG, "http error diag failed: " + (t.message ?: t.javaClass.simpleName))
        }
        // Automatic recovery is intentionally narrower than diagnostics: only a main-frame 401 from
        // the exact local origin may proceed, and ownership is proved asynchronously before cookies change.
        // 403 is diagnostic-only: it must never clear, refresh, or reload authentication state.
        if (errorResponse.statusCode == 401 && request.isForMainFrame && isEngineSource(request.url.toString())) {
          scheduleEngineAuthRecovery(request.url.toString())
        }
      }

      /**
       * §2.3：TLS 失败此前零实现。引擎走 `http://127.0.0.1` 不走 TLS，故本回调只在用户被跳到
       * 外部 https 页面时触发；**不得**为「让页面能开」而放行（`super` 保持默认拒绝语义），
       * 只落诊断（`source=ssl-error`）以免静默白屏。
       */
      override fun onReceivedSslError(view: WebView, handler: android.webkit.SslErrorHandler, error: android.net.http.SslError) {
        try {
          LogCollector.writeBootDiag(
            this@MainActivity,
            "ssl-error",
            "url=${error.url} primary=${error.primaryError}"
          )
        } catch (t: Throwable) {
          Log.w(TAG, "ssl error diag failed: " + (t.message ?: t.javaClass.simpleName))
        }
        // 保持上游默认行为（取消），不放行：安全敏感面不得为诊断而弱化。
        handler.cancel()
      }

      /**
       * §2.3：渲染进程被杀（低内存/OOM/厂商治理）此前主 WebView **零实现**（仅隔离
       * `BrowserHost.kt:634` 有）。不处理则 Activity 留在一个永不响应的 WebView 上——用户看到
       * 「卡死」而不是「崩了」。这里落诊断并释放该 WebView；后台只登记一次待恢复，
       * 前台经 Activity 重建重新绑定主页面、BrowserHost 与 VdisplayHost，不重启引擎。
       * @returns true = 已消费（WebView 不再被使用）。
       */
      override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
        if (pageRecovery.rendererGone) return true // Duplicate callbacks must not destroy or recreate twice.
        try {
          LogCollector.writeBootDiag(
            this@MainActivity,
            "render-gone",
            "didCrash=${detail.didCrash()} rendererPriorityAtExit=${detail.rendererPriorityAtExit()}"
          )
        } catch (t: Throwable) {
          Log.w(TAG, "render gone diag failed: " + (t.message ?: t.javaClass.simpleName))
        }
        enginePageFailed = true
        pageRecovery.rendererLost()
        engineFlow.stopMonitoring()
        if (webViewRef === view) webViewRef = null
        themeRetryRunnable?.let { view.removeCallbacks(it) }
        resetBackDocument()
        clearWebViewHint()
        webFrameCommitted = false
        webRevealPending = false
        (view.parent as? ViewGroup)?.removeView(view)
        try { view.destroy() } catch (t: Throwable) { Log.w(TAG, "destroy after render-gone failed", t) }
        // A background/OEM non-crash eviction is normal: record it, recover quietly on resume.
        // Foreground crashes and foreground eviction also recreate once, without engine restart.
        recoverPageIfPending()
        return true
      }

      /**
       * A failed navigation fires onReceivedError and *then* onPageFinished, so the
       * error state must be cleared when the next load starts — clearing it in
       * onPageFinished would erase the evidence of the error page that is still on
       * screen, and showWeb() would then never reload it (measured 2026-09-08: after
       * a multi-minute snapshot refresh the WebView stayed on ERR_CONNECTION_REFUSED).
       */
      override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
        super.onPageStarted(view, url, favicon)
        if (view === webView) {
          legacyWebDocument.navigationStarted()
          // #686：只有当前 WebView 的主线程回调可以更新桥面门禁的 URL 镜像。
          trustedTopFrameUrl = url
          photoDocumentFinished = false
        }
        dirPickerController.onDocumentChanged()
        attachmentDownloads?.reset()
        clearWebViewHint()
        if (isEngineSource(url)) enginePageFailed = false
        resetBackDocument()
        // 新文档＝还没有任何像素：露出请求若已发生，回到「透明等首帧」状态（#242）。
        overlayDocumentReady = false
        if (isEngineSource(url)) webFrameCommitted = false
      }

      /**
       * #242：`showWeb()` 露出 WebView 时，页面可能一帧都还没画——而它的背景色是**故意**的
       * 中性深色（§2.3：白底会让「渲染失败」伪装成「正常空页」）。此前两者之间没有任何同步点，
       * 于是每次冷启动/引擎重启都闪一下诊断底色。这里只登记「首帧已提交」，
       * 怎么用它见 [revealWebView]；**背景色本身不动**，可诊断性是它存在的全部理由。
       */
      override fun onPageCommitVisible(view: WebView, url: String?) {
        super.onPageCommitVisible(view, url)
        if (view === webView) legacyWebDocument.committed(
          url == trustedTopFrameUrl && isEngineSource(url ?: "") && !enginePageFailed)
        if (isEngineSource(url ?: "")) {
          webFrameCommitted = true
          onWebFrameCommitted()
        }
      }

      override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
        super.doUpdateVisitedHistory(view, url, isReload)
        if (view === webView) legacyBackProof?.let { checkLegacyHistory(view, it) }
        if (view === webView && backHistoryPending) {
          backHistoryPending = false
          pendingBack = null
        }
      }

      override fun onPageFinished(view: WebView, url: String) {
        super.onPageFinished(view, url)
        // #686：主线程镜像顶层帧 URL（与 onPageStarted 同写者，保证门禁看到的是当前文档）。
        if (view === webView) {
          trustedTopFrameUrl = url
          photoDocumentFinished = isEngineSource(url) && !enginePageFailed
        }
        if (!pageUiActive || view !== webView) return // Resume replays theme/insets/routes; do not restart background page probes.
        // 层栈缓存拉平（插件可能晚于首帧挂载，初始上行信号会漏）。
        if (isEngineSource(url)) pullBackGateState(view)
        pushSystemDark(view)
        pushWebInsets(view)
        // 悬浮球避让帧补放（启动期首帧注入若因页面未就绪落空，此处重放）
        if (isEngineSource(url)) OverlayService.instance?.replayFrame()
        if (isEngineSource(url) && !userClosedEngine) engineFlow.startFreezeWatchdog()
        // P0-1：冷启动时点的通知，落点要等这一帧之后页面才有会话视图（文档级就绪 ≠ 会话列表就绪，
        // 故页面侧的回执为 false 时会给出可见提示，而不是静默失败）。
        if (isEngineSource(url)) deliverNotifyRoute()
        // issue #1007：进程死亡后恢复出来的拍照在途状态若已判丢失，回执要等到页面就绪才送得出去。
        if (isEngineSource(url)) photoCaptureController.flushDeferredReceipt()
        // 0.14.2-fx-2 缺口：恢复期「拒绝回滚」的提示要在**页面就绪后**注入（引导页会被 showWeb 盖掉）。
        // 挂在这里的两个理由：① 文档级就绪；② 页面**重载**后补注不丢（进程内存里留着文案）。
        if (isEngineSource(url)) deliverRecoveryNotice()
      }
    }
    // WebView 下载：会话日志导出与其余引擎源下载统一走 DownloadSaver（app 内
    // 下载优先 Documents/dshdata/exports，未授权回退 MediaStore.Downloads）。
    webView.setDownloadListener { url, _userAgent, contentDisposition, _mimeType, _contentLength ->
      downloadSaver.downloadToDownloads(url, contentDisposition)
    }
    webView.webChromeClient = object : JsConfirmChromeClient(this@MainActivity) {
      /**
       * 块L L-2：页面控制台消费者（跨层契约的壳侧一半）。
       *
       * 页面侧 `dsh-host-web-compat` 早已用 `console.error('[dsh-boot-stall] dsh-boot-diag …')`
       * 发布诊断行（并自述「壳侧 onConsoleMessage 抓这一条」），但全壳此前**零实现**，
       * 于是 `files/boot-diag.log` 的 `source=page-console` 恒 0 行、`pageSideRuntime` 恒
       * `unavailable`——那是**永远不可得**而不是「当前不可得」。本方法补上这一半。
       *
       * 三个自有前缀（契约与页面侧逐字对应，改动须两侧同步，见 LogCollector 的常量），
       * 分支顺序即契约（ready → stall → client-fail → render-error）：
       *  - `[dsh-boot-ready]`：页面首次渲染成功（L-1 的判据真源）→ 停止本 epoch 的 stall 计时；
       *  - `[dsh-boot-stall]`：页面自报卡住（带 §6.2 四字段）→ 落 `source=page-console`；
       *  - `[dsh-boot-failed]`：页面判定插件装配**终局失败**（CONTRACT §1）→ 落诊断并交给
       *    失败面编排（落 boot-fail + 退到错误页 + 有界回滚），本支**消费**该行。
       *
       * 返回 `true` = 已消费，不再走默认 console 行为。**只拦我们自己的前缀**，其余一律
       * 返回 false 交给默认处理（不改变第三方页面的既有日志行为，也不吞掉真正的页面报错）。
       */
      override fun onConsoleMessage(message: ConsoleMessage): Boolean {
        val text = message?.message() ?: return false
        return try {
          when {
            text == "[dsh-visible-session-changed]" && isEngineSource(trustedTopFrameUrl) && isEngineSource(message.sourceId()) -> {
              checkViewedReport()
              true
            }
            text == "[dsh-overlay-state-changed]" && isEngineSource(trustedTopFrameUrl) && isEngineSource(message.sourceId()) -> {
              runOnUiThread { OverlayService.instance?.v2?.onPageStateInvalidated() }
              true
            }
            LogCollector.isPageReadyMessage(text) -> {
              overlayDocumentReady = true
              checkViewedReport()
              OverlayService.instance?.v2?.onPageStateInvalidated()
              pageRecovery.pageReady()
              engineFlow.onPageReadyReported(text)
              onSplashPageReady()
              true
            }
            LogCollector.isPageStallMessage(text) -> {
              engineFlow.onPageStallReported(text)
              true
            }
            // 客户端插件装配失败（CONTRACT §3）：页面注入层判定「终局失败」后发布的契约行。
            // 顺序即契约——ready → stall → **client-fail** → render-error；本支必须排在
            // render-error 之前，否则这条 ERROR 级别的契约行会被当成普通页面报错落进
            // console-error（只见诊断、不触发失败面编排）。
            //
            // 返回 true = 已消费：这是我们自己的契约行，不再走默认 console 行为
            // （否则 logcat 里会出现一条与产品语义无关的「页面报错」噪声）。
            LogCollector.isClientPluginTreeFailureMessage(text) -> {
              LogCollector.writeBootDiag(this@MainActivity, "page-console", text.replace('\n', ' '))
              engineFlow.onClientPluginTreeFailed(text)
              true
            }
            isRenderErrorMessage(message) -> {
              LogCollector.writeBootDiag(
                this@MainActivity,
                "console-error",
                "level=${message.messageLevel()} url=${message.sourceId()}:${message.lineNumber()} text=${text.take(400)}"
              )
              if (webViewEntryFailure == null && webViewReady && text.startsWith("Uncaught SyntaxError:")) {
                webViewEntryFailure = WebViewShim.EntrySyntaxFailure.detect(currentWebViewMajor(), trustedTopFrameUrl, message.sourceId().orEmpty(), text)
              }
              false
            }
            else -> false
          }
        } catch (t: Throwable) {
          // 诊断通路不得成为故障源；未消费则交回默认处理。
          Log.w(TAG, "page console route failed: " + (t.message ?: t.javaClass.simpleName))
          false
        }
      }

      override fun onShowFileChooser(
        webView: WebView, filePathCallback: ValueCallback<Array<Uri>>, fileChooserParams: FileChooserParams,
      ): Boolean {
        if (!isEngineSource(trustedTopFrameUrl)) return false
        // 旧系统可直接浏览公共目录；相册和系统文件选择器仍由控制器分流。
        return mediaPickerController.handleFileChooser(filePathCallback, fileChooserParams)
      }

      override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult): Boolean {
        // L6：不静默放大社工面——超长消息截断记录；页面确认仍自动放行
        // （移动 WebView 无原生 alert UI，confirm 阻塞会挂死页面）。
        if (message.length > 200) {
          Log.w(TAG, "js alert truncated (" + message.length + " chars): " + message.take(200))
        } else {
          Log.d(TAG, "js alert: " + message)
        }
        result.confirm()
        return true
      }
    }
    webView.addJavascriptInterface(
      AndroidBridge(
        // #686：桥面来源门禁——与导航闸门同一判据，守「顶层帧必须是引擎 origin」。
        // isTrustedTopFrame 默认 false（fail-closed），这里必须在构造时显式放行引擎页。
        // 只读主线程镜像字段，不在这里调用任何 WebView 方法（本 lambda 跑在 JavaBridge 线程）。
        isTrustedTopFrame = { isEngineSource(trustedTopFrameUrl) },
        onPickRequest = { callbackId -> dirPickerController.pickDirectoryWithPermissionCheck(callbackId) },
        onKeepScreen = { enable -> keepScreenOn(enable) },
        onNotify = { title, text -> NotifyCenter.notify(this, "task", title, text) },
        // 0.14.1 批 4：通知设置页的系统深链（此前 `appSettingsIntent`/`channelSettingsIntent`
        // 在页面侧零调用点——「系统已降级，应用无法调回」这句用户永远看不到）。
        // 返回 boolean：该 ROM 没有对应设置页时页面必须如实提示，不能假装拉起过。
        onOpenNotifyAppSettings = {
          try {
            startActivity(NotifyCenter.appSettingsIntent(this))
            true
          } catch (t: Throwable) {
            Log.w("dsh-notify", "app notification settings unavailable: " + t.message)
            false
          }
        },
        onOpenNotifyChannelSettings = { channelId ->
          try {
            startActivity(NotifyCenter.channelSettingsIntent(this, channelId))
            true
          } catch (t: Throwable) {
            Log.w("dsh-notify", "channel settings unavailable: " + t.message)
            false
          }
        },
        onAllFilesAccessRequest = { runOnUiThread { dirPickerController.requestStorageGrant() } },

        onExportConfig = { engineManager.exportConfig() },
        onImportConfig = { engineManager.importConfig() },
        onGetSystemDark = {
          (resources.configuration.uiMode and
            android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES
        },
        // ST-10：桥 setter 走 ShellState.ImmersiveMode（偏好 + 应用成对，单一真源）。
        onDismissWebIme = {
          runOnUiThread {
            if (pageUiActive && webView.visibility == View.VISIBLE && isEngineSource(trustedTopFrameUrl) &&
              (!guideViewReady || guideView.visibility != View.VISIBLE)
            ) hideSoftInput()
          }
        },
        onSetImmersiveRequest = { enable -> ImmersiveMode.setEnabled(this, enable) },
        onGetFullScreenDisplay = { FullScreenDisplay.enabled(this) },
        onSetFullScreenDisplay = { enable -> FullScreenDisplay.set(this, enable) },
        // UI language: the shell preference is the truth source; the setter also
        // mirrors it into the dsh profile patch so the engine UI follows.
        onGetUiLanguage = { AppLanguage.mode(this) },
        onSetUiLanguage = { mode ->
          val stored = AppLanguage.setMode(this, mode)
          AppLanguage.syncDshLocale(this)
          // 渠道展示名只在创建那一刻取一次：语言一变就必须重建，否则系统设置里的类别名不跟语言走
          //（真机缺陷 2026-10-29：切英文后仍显示「授权请求 / 工作汇报 / 后台动态」）。
          runCatching { NotifyCenter.syncChannelNames(this) }
          // 常驻浮层面板的固定文案也只在创建时读过 t(...)，不重设就永远停在上一次的语言
          //（真机缺陷 2026-10-29：切英文后「隐藏 / 查看汇报」仍是中文）。
          runCatching { OverlayService.instance?.panel?.applyLanguage() }
          runCatching { OverlayService.instance?.v2?.onLanguageChanged() }
          stored
        },
        onSettingsPathRequest = { engineManager.settingsDocumentPath() },
        onExportSettingsDocument = { engineManager.settingsDocumentExport() },
        onCopyTextRequest = { text -> copyTextNative(text) },
        // 0.14.6：设置页「检查更新」——动作与引导页按钮共用同一状态机（ApkUpdateController）。
        onApkUpdate = { action -> apkUpdate.handleBridgeAction(action) },
        // 原生拍照：只受理并立即返回，最终回执经 window.__dshBridge.onPhotoCaptured 推回页面
        // （相机是外部 Activity，取景时间不可预知，同步桥会把 JS 线程堵到用户按快门）。
        onCapturePhoto = { action -> photoCaptureController.handleBridgeAction(action) },
        pickToken = pickToken,
        onRestartEngine = { engineFlow.restart() },  // S3-15：返回 Boolean，页面据此如实反馈
        onShutdownToGuide = { engineFlow.shutdownToGuide() },
        onReloadWebUI = {
          runOnUiThread {
            notifyManualReload = !pageRecovery.rendererGone
            pageRecovery.userReloadRequested()
            recoverPageIfPending()
          }
        },
        onOpenConsole = { startActivity(Intent(this, ConsoleActivity::class.java)) },
        onGetDevLogEnabled = { DevLogControl.isEnabled(this) },
        onSetDevLogEnabled = { enabled ->
          // ST-10/ST-11：偏好与采集器成对动作走 ShellState.DevLogControl（单一真源）。
          DevLogControl.setEnabled(this, enabled)
          if (enabled) {
            LogCollector.log("dsh-shell", "dev log enabled by user")
            showTestNotification(
              "开发者日志已开启",
              "运行日志按天写入 " + LogCollector.currentDir(this).absolutePath +
                "（共享存储，其他应用可读；启动令牌已自动脱敏，日志仍含命令与模型内容）",
            )
          } else {
            LogCollector.log("dsh-shell", "dev log disabled by user")
            showTestNotification("开发者日志已关闭", "日志收集已停止")
          }
        },
        onOpenNativePath = { path -> FileIncoming.openWithExternalReader(this, path) },
        // 0.13.7：上游 0.1.5「在外部应用打开」的 Android 落点——系统选择器（MT 管理器 / 系统文件管理）。
        onOpenPathChooser = { path, mode -> PathOpen.openChooser(this, path, mode) },
        // 0.15.0：文件「外部打开 / 转发」到别的应用——chooser 聚合 ACTION_VIEW + ACTION_SEND，
        // 两条接收面并列出候选（只发一条会漏掉另一半应用）。
        onOpenFileExternal = { path, mime, kind ->
          FileExternalBridge.openOrShare(this, path, mime, kind, UiText.isEnglish(this))
        },
        // 0.14.0：内置 adb 退役——原 ADB 授权面（shell / 状态 / 允许开关 / 配对 / 端口发现）
        // 的四个桥方法已从 AndroidBridge 移除；特权执行改由 Shizuku UserService（设置页「手机控制」）。
        // 0.13.2 W7：悬浮球开关（控制器处理 overlay 权限引导；onResume 补启已授权的开关）。
        onGetOverlayEnabled = { OverlayController.isEnabled(this) },
        onSetOverlayEnabled = { enable -> OverlayController.setEnabled(this, enable) },
        // Settings own explicit shape selection; keep the existing preference and rollout flag.
        onGetOverlayEntryStyle = { OverlayV2.entryStyle(this) },
        onSetOverlayEntryStyle = { requested ->
          if (requested == OverlayV2.STYLE_BALL || requested == OverlayV2.STYLE_STRIP) {
            OverlayV2.prefs(this).edit().putString(OverlayV2.KEY_ENTRY_STYLE, requested).apply()
            // JavascriptInterface callbacks are not on the UI thread; only v2 owns its windows.
            runOnUiThread { OverlayService.instance?.v2?.onEntryStyleChanged() }
          }
          OverlayV2.entryStyle(this)
        },
        // 0.14：开放屏幕范围由用户设置面独占写入；默认 virtual-only，模型工具只读并由壳侧执行面强制。
        onGetPhoneControlStatus = { PhoneControlCua.settings(this) },
        onSetPhoneControlStatus = { enabled -> PhoneControlCua.set(this, enabled) },
        onGetScreenScope = { ScreenScopePrefs.current(this).wire },
        onSetScreenScope = { raw -> PhoneControlCua.setScope(this, raw) },
        onIncomingWorkspacePath = { FileIncoming.tmpWorkspace(this).absolutePath },
        onBrowserHostStatus = { browserHost.statusJson() },
        onBrowserHostCommand = { payload -> browserHost.command(payload) },
        onBrowserHostShow = { target -> browserHost.show(target) },
        onBrowserHostHide = { browserHost.hide() },
        onBrowserHostReload = { browserHost.reload() },
        onBrowserHostBounds = { bounds -> browserHost.setStageBounds(bounds) },
        onBrowserHostViewport = { viewport -> browserHost.setViewport(viewport) },
        onBrowserHostClose = { browserHost.close() },
        onBrowserHostIdentity = { payload -> browserHost.identity(payload) },
        onVdisplayStatus = { VdisplayController.status(this).toString() },
        onVdisplayReviewPage = {
          val target = SettingsTarget.capture(applicationContext)
          if (target != null) showPhoneSettings { it.virtual(target) }
          org.json.JSONObject().put("requested", target != null).toString()
        },
        onVdisplayCreate = {
          if (BuildConfig.PHONE_CONTROL_CUA) {
            val receipt = PhoneControlCua.prepareVirtual(this, PhoneControlCua.status(this).revision, autoStarter = true) { false }
            // Trusted UI previously received the full virtual-screen registry, not the socket's
            // narrow CUA receipt. Keep that contract while never turning a refusal into success.
            val state = VdisplayController.status(this)
            if (!receipt.optBoolean("ok")) state.put("ok", false).put("code", receipt.optString("code"))
              .put("executed", receipt.optString("executed", "unknown"))
            state.toString()
          } else VdisplayController.create(this).toString()
        },
        onVdisplayDestroy = { VdisplayController.destroy(this).toString() },
        onVdisplayBounds = { bounds -> vdisplayHost.setStageBounds(bounds) },
        onVdisplaySelect = { alias -> VdisplayController.select(this, alias).toString() },
        onGetVdisplayScale = { VdisplayPrefs.scale(this) },
        onSetVdisplayScale = { value -> VdisplayPrefs.setScale(this, value); VdisplayPrefs.scale(this) },
        onForceDestroyVdisplay = { forceDestroyVdisplayAndClearUi() },
        // 0.13.5 W4：无障碍控制通道（状态 + 系统设置引导 + Android 13 受限设置一键解锁）。
        onA11yStatus = { DeviceControlService.statusJson(this) },
        onOpenA11ySettings = { showPhoneSettings { it.accessibility(::openAccessibilitySettings) } },
        // 0.14.0：Android 13+ 侧载应用「受限设置」解锁改走 Shizuku shell（appops）——内置 adb 已退役。
        onUnlockRestrictedSettings = { unlockRestrictedSettingsViaShizuku() },
        // 0.14.1 设置页「手机控制」：Shizuku 引导三件套（用户 2026-09-22 定例）。
        // 外链只收 key（下载页 / 视频教程共用这一条通道），URL 表在壳侧 ExternalLinks。
        onOpenExternalLink = { key -> ExternalLinks.open(this, key) },
        onOpenShizukuManager = { ExternalLinks.openShizukuManager(this) },
        onShizukuStatus = {
          // 读路径自带自愈（与 vdisplayStatus 同口径）：已装 + 已运行 + 已授权而未绑定时发起一次
          // **后台**绑定并立即返回当前状态，下一次 2s 轮询即收敛。缺了这一步，设置页无论刷新多少次
          // 都不会建连——0.14.0 设备实锤「会一直卡在这」。绝不在此阻塞等待（UI 轮询路径）。
          ShizukuTransport.kickBind(this)
          ShizukuTransport.status(this).toString()
        },
        // 0.14.2 P1：设置页「手机控制」的「重置链接」。重置必须在**用户显式点击**时发生
        // （它会强制移除 Shizuku 侧 UserService），故不做任何自动触发；resetConnection 内部
        // 绝不同步等待新绑定（UI 路径），重置后的收敛交给既有 2s 轮询 + kickBind。
        onResetShizukuConnection = { ShizukuTransport.resetConnection(this).toString() },
        // issue #262 免责门：免责声明走 APK 内 assets（LocalDocs 通道），页面不传路径。
        onOpenRootDisclaimer = { LocalDocs.open(this, LocalDocs.ROOT_DISCLAIMER) },
        // 2026-09-30：Shizuku 授权的**显式请求**入口（必须 UI 线程 + 前台 Activity，
        // 后台自动请求落不到用户眼前 ⇒ 管理器列表里根本没有本应用、状态恒 denied）。
        onRequestShizukuPermission = { ShizukuTransport.requestPermission(this).toString() },
      ),
      "androidBridge",
    )
    // Startup ownership repair is owned by EngineStartFlow/EngineService before transaction recovery.
    // 返回策略（计划 §5.1 方案 1）：页面 → 壳的层栈上行接口。独立接口对象，只暴露
    // setAvailable/getBackAvailable 两个方法（授权面窄于 androidBridge 的 34 个方法）；
    // addJavascriptInterface 的方法调用是同步的——正是「同步决策」需要的形态。
    webView.addJavascriptInterface(BackGateBridge(backGateState), "dshBackBridge")
    installBackGate()
    // 0.13.3 W2：引擎 /api 全前缀走浏览器鉴权（401）。WebView 首屏先换好 cookie：
    // Kotlin 侧 P0（engine.log token 交换）/P1（credentials 密钥自 mint）拿到 cookie 后
    // 注入 CookieManager——同源 XHR/WS 自动携带；交换失败时回退带 token 的 URL 让引擎
    // 303+Set-Cookie 自愈（官方交换路径）。
    // FX-210.5：此处只取**零网络**的本地缓存 cookie（预置 cookie 有效即用）；同步 refresh
    // 含最长 8s 的 HTTP 且持 EngineAuth 锁（排队可达 ~16s），原先在 onCreate 主线程同步调用
    // 会冻结首帧——已迁到下面的后台重试线程（首个尝试立即执行）。
    // The saved port is only a preference. Navigation waits for this process's child to
    // publish its current-generation port; otherwise a foreign listener could receive the
    // WebView's cookie or token before the engine is confirmed.
    if (EngineEndpoint.confirmed && EngineEndpoint.port > 0) {
      loadConfirmedEnginePage()
    } else {
      initialAuthRecoveryPending = false
    }
  }

  /** Stop the startup-cookie retry loop while paused; one pending refresh resumes in the foreground. */
  private fun startInitialEngineAuthRecovery() {
    if (!pageUiActive || userClosedEngine) return
    if (!initialAuthRecoveryPending || !initialAuthRecoveryInFlight.compareAndSet(false, true)) return
    initialAuthRecoveryPending = false
    if (initialAuthRecoveryDeadline == 0L) initialAuthRecoveryDeadline = System.currentTimeMillis() + 120_000L
    val deadline = initialAuthRecoveryDeadline
    val generation = pageRecovery.generation
    Thread {
      try {
        while (System.currentTimeMillis() < deadline) {
          if (!pageRecovery.accepts(generation) || userClosedEngine || isFinishing || isDestroyed) {
            initialAuthRecoveryPending = !userClosedEngine && !isFinishing && !isDestroyed
            return@Thread
          }
          val cookie = try { EngineAuth.refresh(this) } catch (_: Throwable) { null }
          if (cookie != null) {
            runOnUiThread {
              if (isFinishing || isDestroyed) return@runOnUiThread
              pendingEngineCookie = cookie
              reloadEnginePage() // Paused completions only arm one foreground navigation.
            }
            return@Thread
          }
          try { Thread.sleep(5_000) } catch (_: InterruptedException) { return@Thread }
        }
      } finally {
        initialAuthRecoveryInFlight.set(false)
        // Cover pause→resume while a previous HTTP request was still settling.
        if (initialAuthRecoveryPending && pageUiActive) runOnUiThread { startInitialEngineAuthRecovery() }
      }
    }.apply { isDaemon = true; name = "engine-auth-reload" }.start()
  }

  private fun scheduleEngineAuthRecovery(rejectedUrl: String) {
    if (userClosedEngine || isFinishing || isDestroyed) return
    if (!pageUiActive) { pendingAuthRejectedUrl = rejectedUrl; return }
    if (engineAuthReloadAttempts >= ENGINE_AUTH_RELOAD_MAX || !engineAuthRecoveryInFlight.compareAndSet(false, true)) return
    Thread {
      try {
        val availability = engineManager.probeAvailability()
        if (EngineProbe.shouldAutoRecoverAuth(401, true, rejectedUrl, availability)) {
          runOnUiThread { onEngineAuthRejected(rejectedUrl) }
        } else {
          LogCollector.log(TAG, "401 recovery refused: engine ownership not proven")
        }
      } finally {
        engineAuthRecoveryInFlight.set(false)
      }
    }.apply { isDaemon = true; name = "engine-auth-ownership-probe" }.start()
  }

  /**
   * Bounded internal recovery after ownership-gated main-frame 401. 403 never reaches this method.
   * @param url rejected exact local-engine URL (for diagnostics only).
   */
  private fun onEngineAuthRejected(url: String) {
    if (userClosedEngine || isFinishing || isDestroyed) return
    if (!pageUiActive) { pendingAuthRejectedUrl = url; return }
    val attempt = engineAuthReloadAttempts + 1
    engineAuthReloadAttempts = attempt
    LogCollector.log(TAG, "engine page rejected auth (attempt " + attempt + "): " + url)
    if (attempt > ENGINE_AUTH_RELOAD_MAX) {
      // 退回原生引导页：这是「手动自救出口」。文案如实说明发生了什么、能做什么。
      // 同时把「修复指令 + 报错原文」放进剪贴板（与安全模式按钮同一交付口径），
      // 因为这条路径的用户同样需要一段可直接粘贴给模型的东西——否则他只有一块卡住的屏。
      val prompt = buildSafeModePrompt(
        stage = "engine-auth-401",
        detail = "引擎主页面被 401 拒绝，所有权门控的自动认证重载 " + ENGINE_AUTH_RELOAD_MAX + " 次后仍未恢复（cookie 无法换出）。",
        logTail = runCatching { PluginMounts.readEngineLogTail(this, 4_000) }.getOrDefault(""),
        safeModeActive = false,
      )
      SafeMode.copyToClipboard(this, prompt)
      runOnUiThread {
        try {
          if (!isFinishing && !isDestroyed) {
            showGuide()
            applyGuidePhase(
              GuidePhase.Error,
              "引擎认证失败",
              "自动认证重试已用尽，可打开控制台排查；不会清理或重启未归属的引擎进程。"
            )
          }
        } catch (t: Throwable) {
          Log.w(TAG, "auth fallback to guide failed: " + (t.message ?: t.javaClass.simpleName))
        }
      }
      return
    }
    Thread {
      // refresh 内含同步 HTTP（最长 8s）且持 EngineAuth 锁——绝不在主线程调用。
      val cookie = try { EngineAuth.handleUnauthorized(this) } catch (_: Throwable) { null }
      if (cookie == null) return@Thread
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        pendingEngineCookie = cookie
        reloadEnginePage()
      }
    }.apply { isDaemon = true; name = "engine-auth-selfheal" }.start()
  }

  /** 0.13.3：textZoom 桥与持久化退役（D6）——上游 ui-theme fontSize 原生覆盖字体调节。 */

  /**
   * 原生剪贴板写入（WebView 的 Clipboard API 在 Android 上被拒
   * NotAllowedError: Write permission denied，页面回退到本桥）。
   */
  internal fun copyTextNative(text: String): Boolean {
    return try {
      val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
      cm.setPrimaryClip(ClipData.newPlainText("dsh", text))
      Log.i("dsh-image", "copyTextNative ok, len=" + text.length)
      true
    } catch (e: Exception) {
      Log.e("dsh-image", "copyTextNative failed: " + e.message)
      false
    }
  }

  /** M7：主题延迟重推 Runnable 引用（onDestroy 取消用）。 */
  private var themeRetryRunnable: Runnable? = null

  /** 系统深色状态推送：某些厂商 WebView 的 prefers-color-scheme 不跟随
   *  uiMode（vivo/Android 16 实测），UI 插件经 matchMedia hook 消费此桥值
   *  （window.__dshThemeBridge.setDark）驱动上游 system 主题。
   *  推送时机加固（2026-08-16）：兜底桥（ui-responsive client bundle 内的
   *  ThemeBridge）可能晚于 onPageFinished 才安装——单次推送会静默落空
   *  （`window.__dshThemeBridge &&` 短路），主题不跟随。延迟 800ms 再推
   *  一次覆盖该时序；onResume 亦补推（覆盖从系统设置/SAF 返回后主题变化）。
   *  Runnable 体内 try/catch + onDestroy removeCallbacks（M7：防销毁后
   *  迟到的 evaluateJavascript 抛主线程异常）。 */
  /**
   * #242：引导页切到 Web 面。露出时机与「首帧已提交」对齐，但**永远立刻露出**——
   * 未提交时以 alpha=0 露出（加载继续、触摸可达），首帧到达再淡入；若 [WEB_REVEAL_FALLBACK_MS]
   * 内都没到（引擎死了 / 导航失败），也必须把诊断深色底显形，绝不让用户停在毫无反馈的界面上。
   */
  internal fun revealWebView() {
    val wv = webView
    wv.visibility = View.VISIBLE
    legacyWebDocument.presented = true
    if (webFrameCommitted) {
      webRevealPending = false
      wv.alpha = 1f
      return
    }
    if (webRevealPending) return       // 已有一次露出在等首帧，别重复挂兜底
    webRevealPending = true
    wv.alpha = 0f
    wv.postDelayed({
      if (!webViewReady || wv !== webView || !webRevealPending) return@postDelayed
      webRevealPending = false
      wv.alpha = 1f
      LogCollector.log("dsh-web-reveal", "首帧在 ${WEB_REVEAL_FALLBACK_MS}ms 内未提交，按诊断底色直接显形")
    }, WEB_REVEAL_FALLBACK_MS)
  }

  /** 首帧提交：若有一次等待中的露出就淡入；常态（引擎页在引导期就已画好）这里什么都不做。 */
  private fun onWebFrameCommitted() {
    if (!webRevealPending) return
    webRevealPending = false
    webView.animate().alpha(1f).setDuration(WEB_REVEAL_FADE_MS).start()
  }

  private fun pushSystemDark(view: android.webkit.WebView) {
    if (!pageUiActive || view !== webView) return
    val generation = pageRecovery.generation
    val dark = (resources.configuration.uiMode and
      android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
      android.content.res.Configuration.UI_MODE_NIGHT_YES
    try {
      view.evaluateJavascript(
        "window.__dshThemeBridge && window.__dshThemeBridge.setDark(" + dark + ")", null,
      )
      themeRetryRunnable?.let { view.removeCallbacks(it) }
      val runnable = Runnable {
        if (!pageRecovery.accepts(generation) || view !== webView) return@Runnable
        try {
          view.evaluateJavascript(
            "window.__dshThemeBridge && window.__dshThemeBridge.setDark(" + dark + ")", null,
          )
        } catch (_: Exception) {
          // 页面/WebView 已销毁：重推失败无害。
        }
      }
      themeRetryRunnable = runnable
      view.postDelayed(runnable, 800)
    } catch (_: Exception) {
      // 页面未就绪：onPageFinished 会再推一次。
    }
  }

  /**
   * 注入「运行时更新被拒绝」提示到引擎 WebUI（0.14.2-fx-2 缺口）。
   *
   * 为什么不是引导页：恢复期拒绝**不阻断启动**（引擎可能照常起），随后 `showWeb()` 会把
   * 引导页 `GONE` ⇒ 写在引导页上的提示会被立刻隐藏（等于没修）。所以注入到页面 DOM。
   *
   * 三条语义（与 `SnapshotRecoveryNotice.deliver` 同一套判据）：
   *   · 一次性**跨轮次**：文件标记在**注入成功后**才删 ⇒ 以后的启动不再唠叨；注入失败则不删，下次补发。
   *   · 本轮**持续**：文案留在进程内存，`onPageFinished`（含用户刷新/页面重载）后重新注入。
   *   · 注入失败只记 trace，不抛、不阻塞页面。
   */
  private fun deliverRecoveryNotice() {
    if (!pageUiActive || !webViewReady) return
    // 本轮已注入过：直接重注内存里的文案（页面重载场景），不再碰文件标记。
    val remembered = SnapshotRecoveryNotice.inProcessText
    if (remembered != null) {
      injectRecoveryNotice(remembered)
      return
    }
    val raw = SnapshotRecoveryNotice.pending(filesDir)
    SnapshotRecoveryNotice.deliver(
      pending = raw,
      inject = { text ->
        val (title, body) = SnapshotRecoveryNotice.splitMarker(text)
        injectRecoveryNoticeSync(title, body)
      },
      consumeOnSuccess = { SnapshotRecoveryNotice.consume(filesDir) },
    )
  }

  /** 同步注入（evaluateJavascript 本身是异步的；这里返回「已派发」，回调里补记 trace）。 */
  private fun injectRecoveryNoticeSync(title: String, body: String): Boolean = try {
    webView.evaluateJavascript(SnapshotRecoveryNotice.injectionScript(title, body), null)
    true
  } catch (t: Throwable) {
    Log.w(TAG, "recovery notice injection failed: " + t.javaClass.simpleName)
    false
  }

  /**
   * 用内存文案重注（页面重载后不丢）。
   *
   * 内存里存的是**标记原文**（`标题\n正文`），所以这里同样走 splitMarker ——
   * 否则重载后标题行会被当成正文再显示一遍（叠字）。
   */
  private fun injectRecoveryNotice(text: String) {
    val (title, body) = SnapshotRecoveryNotice.splitMarker(text)
    injectRecoveryNoticeSync(title, body)
  }

  /**
   * 真正盖住页面的系统栏高度（navigationBars，不含手势热区）；输入卡与抽屉只认这条。
   * 与 [webSystemBottomInset] 成对写入，见 [applyBottomInset]（issue #783 缺陷 A）。
   */
  private var webNavBarBottomInset = 0

  /** 底部两条通道一起落进缓存字段：system 是含手势热区的保守值，navBar 只算系统栏。 */
  private fun applyBottomInset(barsBottomPx: Int, gestureBottomPx: Int, density: Float) {
    val channels = BottomInsetPolicy.channels(barsBottomPx, gestureBottomPx, density)
    webSystemBottomInset = channels.system
    webNavBarBottomInset = channels.navBar
  }

  /**
   * Project edge-to-edge bottom insets into the WebView's CSS coordinate space.
   * The native API reports physical pixels, while WebView CSS uses density-scaled
   * pixels; the cached values survive engine-page reloads and are re-sent from
   * onPageFinished.
   *
   * 底部有两条通道（issue #783 缺陷 A 起）：--dsh-android-system-bottom 是保守值
   * （系统栏与手势热区取大），--dsh-android-navbar-bottom 是真正盖住页面的系统栏高度。
   * 手势热区不是遮挡物，交互面（输入卡、抽屉）只消费后者，否则手势模式下会凭空
   * 留出一条纯背景带。IME 原始高度与页面剩余遮挡量分别发布。WebView 的布局尺寸保持稳定。
   */
  private fun scheduleWebInsetsPush() {
    if (!pageUiActive || !webViewReady || webInsetsPushScheduled) return
    webInsetsPushScheduled = true
    webView.post {
      webInsetsPushScheduled = false
      pushWebInsets(force = false)
    }
  }

  private fun pushWebInsets(view: WebView = webView, force: Boolean = true) {
    if (!pageUiActive || view !== webView) return
    try {
      val insetsScript =
        "(function(){var root=document.documentElement;if(!root)return;var top='" + webSystemTopInset +
          "px';var system='" + webSystemBottomInset +
          "px';var navbar='" + webNavBarBottomInset +
          "px';var ime='" + webImeBottomInset +
          "px';var overlap='" + webImeLayoutInset +
          "px';var target=" + (if (Build.VERSION.SDK_INT >= 30) "overlap" else "null") +
          ";var left='" + webSystemLeftInset +
          "px';var right='" + webSystemRightInset +
          "px';var style=root.style;function set(name,value){" +
          "if(style.getPropertyValue(name)!==value)style.setProperty(name,value);}" +
          "set('--dsh-android-system-top',top);set('--dsh-android-system-bottom',system);" +
          "set('--dsh-android-navbar-bottom',navbar);set('--dsh-android-ime-bottom',ime);" +
          "set('--dsh-android-system-left',left);set('--dsh-android-system-right',right);" +
          "root.toggleAttribute('data-dsh-full-screen-display'," + fullScreenDisplay + ");" +
          "root.toggleAttribute('data-dsh-ime',parseFloat(ime)>0);" +
          "var changed=style.getPropertyValue('--dsh-android-page-ime-overlap')!==overlap;" +
          "set('--dsh-android-page-ime-overlap',overlap);" +
          "if(target!==null&&style.getPropertyValue('--dsh-android-page-ime-target')!==target){" +
          "set('--dsh-android-page-ime-duration','0ms');set('--dsh-android-page-ime-target',target);" +
          "root.setAttribute('data-dsh-ime-transition','');changed=true;}" +
          "if(changed){" +
          "window.dispatchEvent(new Event('dsh-page-ime-change'));}" +
          "})()"
      // A new document or a foreground restore must receive the current state
      // even when the physical window has not changed since the last dispatch.
      if (!force && lastWebInsetsScript == insetsScript) return
      view.evaluateJavascript(insetsScript, null)
      lastWebInsetsScript = insetsScript
    } catch (_: Exception) {
      // onPageFinished republishes the current insets after navigation.
    }
  }

  /** Convert physical Android pixels to whole CSS pixels without under-padding. */
  private fun pxToCssPx(physicalPx: Int, density: Float): Int {
    if (physicalPx <= 0 || density <= 0f) return 0
    return ceil(physicalPx.toDouble() / density.toDouble()).toInt()
  }

  /** 屏幕常亮 WakeLock（JS 桥 keepScreenOn）。单例字段持有 + 成对
   *  acquire/release：旧实现每次调用 newWakeLock，新实例 isHeld 恒 false，
   *  关闭路径永不 release（Review 2026-08-18 实锤的锁泄漏）。 */
  private var screenWakeLock: PowerManager.WakeLock? = null

  /**
   * 0.13.5 W4：跳系统无障碍设置页（用户手动开启「DSH 设备控制」）。
   * Android 13+ 侧载应用可能因受限设置而看不到开关——由设置页的「一键解锁」按钮先 appops 解锁。
   */
  private fun openAccessibilitySettings() {
    val candidates = listOf(
      Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS),
      Intent(android.provider.Settings.ACTION_SETTINGS),
    )
    for (intent in candidates) {
      try {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        startActivity(intent)
        return
      } catch (t: Throwable) {
        Log.w(TAG, "openAccessibilitySettings failed: " + t.message)
      }
    }
    Toast.makeText(
      this,
      UiText.t(
        this,
        "无法打开系统设置，请手动前往 系统设置 → 无障碍",
        "Could not open system settings. Open Settings > Accessibility manually.",
      ),
      Toast.LENGTH_LONG,
    ).show()
  }

  private fun keepScreenOn(enable: Boolean) {
    try {
      val power = getSystemService(Context.POWER_SERVICE) as PowerManager
      if (enable && screenWakeLock == null) {
        screenWakeLock = power.newWakeLock(
          PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ON_AFTER_RELEASE,
          "dsh:screen",
        ).apply { acquire() }
      } else if (!enable && screenWakeLock != null) {
        screenWakeLock?.release()
        screenWakeLock = null
      }
    } catch (t: Throwable) {
      Log.e(TAG, "keepScreenOn failed: " + t.message)
    }
  }

  /** 首启注册通知权限（issue #80 实锤 2026-08-24）：Android 13+ POST_NOTIFICATIONS 默认拒绝，
   *  不主动请求则引擎任务完成/授权请求等 NotifyCenter 通知全部静默丢弃。仅在未授予时请求一次
   *  （用户拒绝后不重复打扰；showTestNotification 仍会在用户主动触发时二次请求）。 */
  /**
   * 冷启动只**记录**通知权限现状，不弹窗（S1-11）。
   *
   * 记录本身有用：通知设置页与自检面据此显示「未授予（任务完成不会提醒）」，用户能看到事实，
   * 而不是在首屏被一个没有上下文的系统弹窗拦住。
   */
  private fun noteNotificationPermissionState() {
    if (Build.VERSION.SDK_INT < 33) return
    val granted =
      checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
    if (!granted) {
      LogCollector.log(TAG, "notification permission not granted at cold start (no prompt; will ask at need)")
    }
  }

  /**
   * 需要发通知时才请求权限（S1-11），并**先说明为什么**（S1-12 的另一半）。
   *
   * @return 当前是否可用（已授予=可直接发；未授予=调用方必须自己把内容展示出来）。
   */
  private fun ensureNotificationPermission(rationale: String): Boolean {
    if (Build.VERSION.SDK_INT < 33) return true
    if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return true
    if (!notifPermissionAsked) {
      notifPermissionAsked = true
      // 前置说明：这句话本身就是「为什么要授权」，不再让用户对着一个光秃秃的系统弹窗猜。
      Toast.makeText(this, rationale, Toast.LENGTH_LONG).show()
      try {
        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
      } catch (_: Throwable) {
        // Activity 未就绪：忽略（下次真需要时再试）。
      }
    }
    return false
  }

  internal fun showTestNotification(title: String, text: String) {
    // S1-12：**权限缺失不得吞掉内容**。旧实现 launch 之后就 return —— 内容消失得无影无踪，
    // 而调用点都是「引擎重启中」「会话日志已导出」「导出失败」这类用户必须知道的事。
    // 现在：内容先在应用内以 Toast 落地（这是真正的「不丢」），再顺带说明为什么需要通知权限。
    if (!ensureNotificationPermission(getString(R.string.ds_notify_permission_rationale))) {
      Toast.makeText(this, title + "：" + text, Toast.LENGTH_LONG).show()
      return
    }
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= 26) {
      // S1-11：渠道名此前与 ID 同为 `dsh`，在系统通知设置里就显示成一个「dsh」——用户看不懂
      // 这是哪个应用的哪一类通知。ID 保持 `dsh`（既有渠道不可改名换 ID，否则历史设置丢失），
      // 只把**展示名与说明**写成人话（系统在重建渠道时会更新名称）。
      manager.createNotificationChannel(
        NotificationChannel(
          NOTIF_CHANNEL_ID,
          getString(R.string.ds_notify_channel_name),
          NotificationManager.IMPORTANCE_DEFAULT,
        ).apply { description = getString(R.string.ds_notify_channel_desc) },
      )
    }
    val pending = android.app.PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java), android.app.PendingIntent.FLAG_IMMUTABLE,
    )
    manager.notify(
      1,
      NotificationCompat.Builder(this, NOTIF_CHANNEL_ID)
        .setSmallIcon(android.R.drawable.stat_notify_chat)
        .setContentTitle(title)
        .setContentText(text)
        .setContentIntent(pending)
        .setAutoCancel(true)
        .build(),
    )
  }

  /** 导出结果回传 WebView：UI 插件经 window.__dshExportResult 弹软件内结果框。 */
  internal fun pushExportResult(ok: Boolean, detail: String) {
    val title = if (ok) "导出成功" else "导出失败"
    val payload = "{\"ok\":" + ok + ",\"title\":" + jsString(title) + ",\"detail\":" + jsString(detail) + "}"
    webView.post {
      webView.evaluateJavascript(
        "window.__dshExportResult && window.__dshExportResult(" + payload + ")", null,
      )
    }
  }

  /** Dismiss the soft keyboard for a shell or WebUI transition. */
  internal fun hideSoftInput() {
    try {
      WindowInsetsControllerCompat(window, window.decorView).hide(WindowInsetsCompat.Type.ime())
    } catch (_: Exception) {
      // The input connection may already be gone while a WebView bridge call is settling.
    }
  }

  /** Android 10（API 29）共享目录 raw 写解锁（docs/ANDROID10-SAF-ROUTING.md 方案 B）：
   *  SAF 授权只给本进程 DocumentFile 通路，引擎（bash/node）raw path 仍被 scoped
   *  storage FUSE 拦截——经 Shizuku 特权 shell（uid 2000 持 MANAGE_APP_OPS_MODES）跑
   *  appop LEGACY_STORAGE allow，随做 /sdcard 写探测验证生效性。异步执行；Shizuku 未就绪 /
   *  ROM 不认 appop 时仅记日志（storageMode 降级 saf-only 由 Phase 5 真机验证定案）。
   *  仅 API 29 调用（picker 回调处守卫）。 */
  internal fun unlockLegacyStorageApi29() {
    if (android.os.Build.VERSION.SDK_INT != 29) return
    Thread {
      try {
        // issue #1234：`--user 0` 同样是「写死 user 0」——多用户设备上要操作的是**当前用户**的那个
        // 实例（uid / 100000 = Android 用户号，user 10 的 app uid 形如 10xxxxx）。
        val currentUser = android.os.Process.myUid() / 100000
        val out = ShizukuTransport.runShell(
          this,
          "appops set --user $currentUser $packageName LEGACY_STORAGE allow" +
            " && appops get --user $currentUser $packageName LEGACY_STORAGE",
        )
        LogCollector.log("dsh-saf", "appop LEGACY_STORAGE: " + out.toString().take(300))
        // issue #1234：探测根必须是**当前用户**的共享存储（user 10 → /storage/emulated/10）。
        // Environment 拿不到时退回 user 0 拼写（保持旧行为，不放大失败面）。
        val sharedStorageRoot = try {
          android.os.Environment.getExternalStorageDirectory()?.absolutePath
        } catch (_: Throwable) {
          null
        } ?: WorkspacePickGate.SHARED_STORAGE_ROOT
        val probe = ShizukuTransport.runShell(
          this,
          // issue #1234：探测根必须是**当前用户**的共享存储（user 10 → /storage/emulated/10）。
          // 原先写死 /storage/emulated/0，多用户设备上探的是 user 0 的那份 ⇒ 必然失败 ⇒ 上层
          // 据此判「存储不可用」。这里用运行期真源拼同一句探测。
          "touch " + sharedStorageRoot + "/.dsh-write-probe && rm -f " + sharedStorageRoot
            + "/.dsh-write-probe && echo PROBE_OK",
        )
        LogCollector.log("dsh-saf", "raw 写探测: " + probe.toString().take(200))
      } catch (t: Throwable) {
        LogCollector.log("dsh-saf", "appop 解锁失败: " + t.message)
      }
    }.start()
  }

  /**
   * Android 13+ 侧载应用「受限设置」一键解锁（设置页「无障碍 → 一键解锁」）：
   * 经 Shizuku 特权 shell 跑 `appops set … ACCESS_RESTRICTED_SETTINGS allow`（0.14.0 内置 adb 退役后
   * 的唯一执行面）。返回与旧实现同形的 JSON 文本 {ok, message}。
   */
  private fun unlockRestrictedSettingsViaShizuku(): String {
    val result = ShizukuTransport.runShell(
      this,
      "appops set --user 0 $packageName ACCESS_RESTRICTED_SETTINGS allow",
    )
    val ok = result.optBoolean("ok")
    val message = if (ok) {
      "已解锁受限设置（Shizuku 特权 shell）"
    } else {
      result.optString("guidance").ifBlank { result.optString("error").ifBlank { "解锁失败" } }
    }
    return org.json.JSONObject().put("ok", ok).put("message", message).toString()
  }

  /**
   * §2.4（0.14.1 块C）：主 WebView 内核版本回读 + 落盘诊断。
   *
   * 为什么必须做（详档 §2.4 原话）：`docs/WHITE-SCREEN-MI8-MIUI125-2026-09-17.md:268-270` 把
   * 「WebView 内核版本」列为定位闭环所必需的**第 1 项**，而此前该值既不进诊断包、也不进日志、
   * 主 WebView 也不读——**用户拿不到，维护方就要不到**。老设备白屏的真因是内核版本（`<94` 不支持
   * ES2022 类静态块），拿不到版本就无法判定，用户必须装 adb 才能给出。
   *
   * 读法由 `WebViewShim` 单面承载（provider 包 + 主版本号正则的唯一实现）；
   * 落盘走既有 `LogCollector.writeBootDiag`（唯一写者纪律：壳侧自有文件，不写 engine.log）。
   * @returns 形如 `"110.0.5481.154.1"`；读不到时返回空串（显式空，不抛）。
   */
  internal fun currentWebViewVersionName(): String = WebViewShim.providerVersionName()

  /** Chromium 主版本号来自实际 WebView UA；读不到记 0，不用厂商 provider 版本冒充。 */
  internal fun currentWebViewMajor(): Int =
    WebViewShim.majorOf(WebViewShim.chromiumVersionFromUserAgent(webView.settings.userAgentString.orEmpty()))

  /**
   * §2.4：把内核版本落到启动诊断面。**判据**：`files/boot-diag.log` 出现
   * `source=webview-version` 行同时保留 provider 包版本与 UA 中的 Chromium 版本。
   * 失败绝不抛出（诊断通路不得成为故障源）。
   */
  private fun reportWebViewVersion(source: String) {
    try {
      val version = currentWebViewVersionName()
      val chromiumVersion = WebViewShim.chromiumVersionFromUserAgent(webView.settings.userAgentString.orEmpty())
      observedChromiumVersion = chromiumVersion
      val major = currentWebViewMajor()
      // ES2022 类静态块需 Chromium 94+；vendor package version 不是该 Chromium 版本。
      val floorOk = WebViewShim.syntaxFloorStatus(chromiumVersion, WEBVIEW_SYNTAX_FLOOR_MAJOR)
      LogCollector.writeBootDiag(
        this,
        "webview-version",
        "from=$source webview_package=${WebViewShim.providerPackageName()}"
          + " webview_provider_available=${WebViewShim.providerAvailable()}"
          + " webview_provider_version=$version webview_version=$chromiumVersion webview_major=${major.takeIf { it > 0 } ?: -1}"
          + " syntax_floor_ok=$floorOk"
      )
    } catch (t: Throwable) {
      Log.w(TAG, "webview version report failed: " + (t.message ?: t.javaClass.simpleName))
    }
  }

  /**
   * §2.3：控制台错误判据——**结果性**而非「文本在场」式：按 ConsoleMessage 的级别取
   * `ERROR`（含页面抛出的 SyntaxError / ReferenceError 等），并排除我们自己的两个前缀
   * （它们由上面两条分支消费，绝不能重复落盘）。
   *
   * 为什么用级别而不是匹配 "SyntaxError" 文本：白屏时页面可能连错误对象都构造不出来，
   * 也可能由不同内核给出不同措辞；级别是平台给出的结果信号，措辞会变、级别不会。
   * @param message - 平台回调给出的控制台消息。
   * @returns true = 应作为渲染错误落诊断。
   */
  internal fun isRenderErrorMessage(message: ConsoleMessage): Boolean {
    val text = message.message() ?: return false
    // 排除集 = 三个自有前缀（CONTRACT §3）：它们各有专门分支消费，绝不能重复落成
    // console-error——契约行本身是 ERROR 级别，漏排就会在诊断面留下一条语义错误的记录。
    if (LogCollector.isPageReadyMessage(text) || LogCollector.isPageStallMessage(text) ||
      LogCollector.isClientPluginTreeFailureMessage(text)
    ) return false
    return message.messageLevel() == ConsoleMessage.MessageLevel.ERROR
  }

  internal var webViewEntryFailure: WebViewShim.EntrySyntaxFailure? = null
    private set
  private var webViewUpdateHint: android.widget.TextView? = null

  private fun clearWebViewHint() {
    webViewEntryFailure = null
    webViewUpdateHint?.let { (it.parent as? ViewGroup)?.removeView(it) }
    webViewUpdateHint = null
  }

  /** A native, non-interactive label leaves the DOM, renderer and retry budgets untouched. */
  internal fun updateWebViewHint(entry: WebViewShim.EntrySyntaxFailure, probe: RenderProbe) {
    if (entry !== webViewEntryFailure || !pageUiActive || !webViewReady) return
    if (enginePageFailed || userClosedEngine || webView.visibility != View.VISIBLE) return clearWebViewHint()
    when (entry.observe(trustedTopFrameUrl, probe)) {
      WebViewShim.EntrySyntaxFailure.Hint.WAIT -> return
      WebViewShim.EntrySyntaxFailure.Hint.CLEAR -> return clearWebViewHint()
      WebViewShim.EntrySyntaxFailure.Hint.SHOW -> if (webViewUpdateHint != null) return
    }
    val root = webView.parent as? FrameLayout ?: return
    val pad = (20 * resources.displayMetrics.density).toInt()
    val label = android.widget.TextView(this).apply {
      text = UiText.t(this@MainActivity,
        "当前 WebView 版本过旧，无法显示界面。请更新 Android System WebView 或提供 WebView 的浏览器，然后重新打开应用。",
        "This WebView is too old to display the app. Update Android System WebView or the browser that provides it, then reopen the app.")
      textSize = 16f
      setTextColor(android.graphics.Color.WHITE)
      background = DsUi.roundRect(MAIN_WEBVIEW_BACKGROUND, pad * 0.7f)
      setPadding(pad, pad, pad, pad)
      accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
    }
    // Keep the native guide and other shell surfaces above the label.
    root.addView(label, root.indexOfChild(webView) + 1, FrameLayout.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, android.view.Gravity.CENTER
    ).apply { setMargins(pad, pad, pad, pad) })
    webViewUpdateHint = label
  }

  /** 进程级崩溃标记：记录未捕获异常摘要，交回默认 handler（不吞异常）。 */
  private fun installCrashMarker() {
    val default = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
      try {
        val text = java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US)
          .format(java.util.Date()) + " " + throwable.javaClass.name + ": " + (throwable.message ?: "")
        File(filesDir, ".crashed").writeText(text)
        LogCollector.log("dsh-shell", "uncaught crash: $text")
      } catch (_: Exception) {
      }
      default?.uncaughtException(thread, throwable)
    }
  }

  /** 开发者日志开关持久化（私有 SharedPreferences；默认关）。 */
  object DevLogPrefs {
    private const val PREFS = "dsh_prefs"
    private const val KEY_DEV_LOG = "dev_log_enabled"

    fun isEnabled(context: Context): Boolean =
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_DEV_LOG, false)

    fun setEnabled(context: Context, enabled: Boolean) {
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        .edit().putBoolean(KEY_DEV_LOG, enabled).apply()
    }
  }

  /** 强制销毁全部虚拟屏并同步收起侧栏画面。 */
  private fun forceDestroyVdisplayAndClearUi(): String {
    val reply = VdisplayController.forceDestroy(this)
    runOnUiThread {
      vdisplayHost.clearPresentation()
    }
    return reply.toString()
  }

  private fun applyEngineWebViewCachePolicy() {
    if (!webViewReady) return
    if (observedChromiumVersion.isEmpty()) {
      observedChromiumVersion = WebViewShim.chromiumVersionFromUserAgent(
        runCatching { webView.settings.userAgentString.orEmpty() }.getOrDefault(""),
      )
    }
    val safeMode = SafeMode.isActive(engineManager)
    val mode = WebViewShim.applyEngineHttpCachePolicy(webView.settings, observedChromiumVersion, safeMode)
    LogCollector.log(
      TAG,
      "engine webview cacheMode=" + (if (mode == android.webkit.WebSettings.LOAD_DEFAULT) "LOAD_DEFAULT" else "LOAD_NO_CACHE") +
        " chromium=" + observedChromiumVersion.ifEmpty { "unknown" } + " safeMode=" + safeMode,
    )
  }

  internal fun clearEngineWebViewCache(reason: String) {
    if (!webViewReady || isDestroyed) return
    runOnUiThread {
      if (!webViewReady || isDestroyed) return@runOnUiThread
      runCatching { webView.clearCache(true) }
        .onSuccess { LogCollector.log(TAG, "cleared engine webview cache: reason=" + reason) }
        .onFailure { Log.w(TAG, "clear engine webview cache failed: " + (it.message ?: it.javaClass.simpleName)) }
    }
  }

  internal fun notifyLegacyStorageResult() {
    if (::webView.isInitialized && isEngineSource(trustedTopFrameUrl)) {
      webView.evaluateJavascript("window.dispatchEvent(new Event('dsh-legacy-storage-result'))", null)
    }
  }
}
