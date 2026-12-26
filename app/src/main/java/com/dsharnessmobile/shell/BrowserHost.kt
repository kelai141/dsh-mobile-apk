package com.dsharnessmobile.shell

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.net.http.SslError
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.ScriptHandler
import androidx.webkit.UserAgentMetadata
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * A lazily-created untrusted browsing surface over the trusted DSH WebView.
 *
 * Browser pages never receive `androidBridge`. The trusted DSH sidebar reports its CSS stage rect
 * through its bridge; this owner maps that rect into the root FrameLayout and overlays only that
 * stage. Main-thread ownership keeps lifecycle, layout, and renderer callbacks serialized.
 *
 * 0.14.0 batch: the host now also carries the model-facing control surface. All page reads and
 * actions go through DOM/ARIA snapshot refs: a snapshot records `{tabId, pageGeneration, refs}`,
 * and every action re-validates the generation and the ref before it can dispatch input. Stale
 * refs and stale pages are rejected instead of guessed. Hit testing, touch dispatch, CDP bounds,
 * and screenshots share the same untransformed letterbox rectangle.
 */
internal class BrowserHost(
  private val activity: Activity,
  private val root: FrameLayout,
  private val dshWebView: WebView,
  // Trusted native configuration only; never derived from webpage/bridge URL arguments.
  private val allowAnonymousEngineAccess: Boolean = false,
) {
  private data class StageBounds(
    val left: Double,
    val top: Double,
    val width: Double,
    val height: Double,
    val viewportWidth: Double,
    val viewportHeight: Double,
    val visible: Boolean,
  )
  private data class RequestedViewport(val id: String, val width: Int, val height: Int)

  companion object {
    /** 锚点标签页 id（首个页面恒定用它，保证旧调用与设备脚本的期望值不变）。 */
    const val TAB_ID = "tab-1"
    private const val ROOT_TAB_ID = TAB_ID
    /** 非会话调用（旧调用/设备脚本）的工作台键：与任何真实会话隔离，保持改造前的可用性。 */
    private const val ANONYMOUS_SESSION = "__anonymous__"
    private const val MAX_TABS = 8
    /**
     * 请求级过滤写进 logcat 的**条数上限**（审查 S-4）。
     *
     * 为什么必须有上限：被拦请求的数量由**页面**决定 —— 一个恶意/失控页面可以刷出成千上万条回环
     * 探测请求，没有上限就是把 logcat 与诊断文件交给它写。超出后只累加计数
     * （`status().blockedRequests`），行为仍如实可观测。
     */
    private const val BLOCKED_REQUEST_LOG_LIMIT = 20
    private const val SNAPSHOT_MAX_NODES = 400
    /**
     * 截图回执里的交付说明。必须与实现一致：文件落在 `files/` 下，**不**是工具层读完即删，
     * 而是由 [ShotCachePolicy] 按 TTL 与上限清理（issue #672）。
     */
    private const val SHOT_NOTE = "截图落在应用私有目录的引擎可读路径；同目录历史截图按 1 小时 TTL 与数量/总量上限自动清理。"
    /** 无活动标签页时的只读占位（避免把“没有页面”误判成“有页面”） */
    private val ORPHAN_GENERATION = AtomicLong(0)
    private val ORPHAN_REFS = HashSet<String>()
  }

  /**
   * Derive the two independent facts once: a browser can work without identity isolation.
   * Shared by status(), nativeReply(), caps() and tabSummaries() so the wire cannot drift.
   */
  private fun browserStatus(workspace: Workspace? = currentWorkspace): BrowserStatus {
    val surfacePresent = workspace?.tabs?.values?.any { it.view != null || it.remoteCreated } == true
    val surfaceCreatable = BrowserHostProfile.supported() || remote != null
    val profileAttached = remote?.ready ?: (workspace?.profile?.isAssigned == true)
    return BrowserStatusSemantics.derive(
      tier = isolation.tier(),
      profileError = workspace?.profileError.orEmpty(),
      surfacePresent = surfacePresent,
      surfaceCreatable = surfaceCreatable,
      profileAttached = profileAttached,
    )
  }

  /**
   * `browser_state.profileIsolation` 的唯一判据（issue #1575）。
   *
   * 与 `profileEstablished` 分开：后者进 `browserAvailable` 派生链，语义是「已拿到隔离身份」；
   * 这里回答的是**向模型与用户声明隔离程度**。PROCESS_SUFFIX 的 KDoc 明写它隔离的是
   * 「浏览器 vs 引擎」，全 app 共享一个浏览器档案——把它报成 isolated 是假话：会话 A 在某站
   * 登录后，会话 B 的 browser_open 直接带着 A 的 cookie/登录态。
   */
  private fun profileIsolationOf(tier: BrowserIsolationTier, status: BrowserStatus): String =
    BrowserStatusSemantics.isolationWire(tier, status)

  /** Complete per-session native authority; polling never changes selected workspace or visibility. */
  private fun tabSummaries(workspace: Workspace = requireWorkspace()): JSONArray {
    val density = dshWebView.resources.displayMetrics.density.coerceAtLeast(0.5f)
    val status = browserStatus(workspace)
    val out = JSONArray()
    for (tab in workspace.tabs.values) {
      out.put(JSONObject()
        .put("session", workspace.sessionKey).put("tabId", tab.id)
        .apply { tab.uiTabId?.let { put("uiTabId", it) } }
        .put("url", tab.url).put("title", tab.title.take(1024))
        .put("pageGeneration", tab.generation.get()).put("loadState", tab.loadState)
        .put("canGoBack", if (tab.view != null) tab.view!!.canGoBack() else tab.remoteCanGoBack)
        .put("canGoForward", if (tab.view != null) tab.view!!.canGoForward() else tab.remoteCanGoForward)
        .put("identityId", tab.identityId)
        .put("viewportWidth", tab.requestedViewport?.width ?: (dshWebView.width / density).toInt())
        .put("viewportHeight", tab.requestedViewport?.height ?: (dshWebView.height / density).toInt())
        .put("profileAvailable", status.profileEstablished)
        .put("isolationAvailable", status.isolationAvailable)
        .put("profileReason", status.profileReason)
        .put("reason", tab.reason).put("active", tab.id == workspace.activeTabId))
    }
    return out
  }

  /** 取用或新建一个标签页；id 为空时落在锚点页（单页签调用语义与改造前一致）。 */
  private fun ensureTab(id: String?): Tab {
    val wanted = id?.takeIf { it.isNotBlank() } ?: activeTabId ?: run {
      var candidate: String
      do { candidate = "tab-" + nextTabSeq++ } while (tabs.containsKey(candidate))
      candidate
    }
    tabs[wanted]?.let { return it }
    val created = Tab(wanted, requireWorkspace())
    tabs[wanted] = created
    if (activeTabId == null) activeTabId = wanted
    return created
  }

  private val main = Handler(Looper.getMainLooper())
  private var mainDeadline = Long.MAX_VALUE // Only accessed on the main looper.

  // ── 兼容档（process-suffix，WebView<114）执行位 ──────────────────────────
  /** evaluateJs 序号 → 回调（tier-2；回调统一回主线程再派发）。 */
  private val pendingJs = HashMap<Int, PendingJsEntry>()
  private var jsDiscardCount = 0L
  private var lastJsDiscardReason = ""

  private val rendererListener = object : RemoteRendererHost.Listener {
    override fun onRendererEvent(tabId: String, event: JSONObject) {
      applyRendererEvent(tabId, event)
    }

    override fun onRendererJsResult(tabId: String, seq: Int, result: JSONObject) {
      deliverJsResult(tabId, seq, result)
    }
  }

  // SurfaceControlViewHost requires Android 11. Multi-profile WebViews use the local renderer.
  private val remote: RemoteRendererHost? =
    if (!BrowserHostProfile.supported() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      RemoteRendererHost(activity, allowAnonymousEngineAccess, rendererListener)
    } else null

  private val remoteTabs = HashMap<String, Tab>()
  private var nextRemoteId = 0L
  private var pendingBackTab: Tab? = null

  /** Tier selection describes device capability. The attached profile is reported separately. */
  private val isolation = BrowserIsolation(
    multiProfileSupported = { BrowserHostProfile.supported() },
    processSuffixSupported = { remote != null },
  )

  private val rendererRequests = AtomicInteger()
  private var destroyed = false

  private fun <T> withRendererRequest(openPage: Boolean, unavailable: () -> T, block: () -> T): T {
    val renderer = remote ?: return block()
    if (!openPage) return block()
    rendererRequests.incrementAndGet()
    try {
      val started = onMain {
        if (destroyed) false else {
          renderer.connect()
          true
        }
      } == true
      if (!started || (!renderer.ready && (Looper.myLooper() == Looper.getMainLooper() || !renderer.awaitBound()))) {
        return unavailable()
      }
      return block()
    } finally {
      rendererRequests.decrementAndGet()
      main.post { disconnectIdleRenderer() }
    }
  }

  private fun hasRendererWork(): Boolean = rendererRequests.get() != 0 || pendingJs.isNotEmpty() ||
    workspaces.values.any { workspace -> workspace.tabs.values.any { it.remoteRetained || it.pendingUiUrl != null } }

  private fun disconnectIdleRenderer() {
    if (!hasRendererWork()) remote?.disconnect()
  }

  private fun remoteTabId(workspace: Workspace, tab: Tab): String {
    check(tab.owner === workspace)
    return tab.remoteId.orEmpty()
  }

  private fun registerRemoteTab(tab: Tab): String {
    val id = "${tab.owner.sessionKey}/${tab.id}/${++nextRemoteId}"
    tab.remoteId = id
    remoteTabs[id] = tab
    checkNotNull(remote).expectProjection(id)
    return id
  }

  private fun forgetRemoteTab(tab: Tab): String? {
    val id = tab.remoteId ?: return null
    tab.remoteId = null
    tab.remoteCreated = false
    tab.remoteSize = null
    remoteTabs.remove(id)
    remote?.forgetProjection(id)
    return id
  }

  private fun retireRemoteTab(tab: Tab) {
    if (pendingBackTab === tab) pendingBackTab = null
    clearOpenTimeout(tab)
    tab.pendingUiUrl = null
    tab.remoteRetained = false
    val id = forgetRemoteTab(tab) ?: return
    traceOpen("host.tab.retired", id)
    runCatching { remote?.renderer?.retireTab(id) }
  }

  private fun tabByRemoteId(remoteId: String): Tab? = remoteTabs[remoteId]

  private fun traceOpen(stage: String, id: String) {
    if (BuildConfig.DEBUG) android.util.Log.i("BrowserOpenMeasure", "${android.os.SystemClock.elapsedRealtimeNanos()} $stage $id")
  }

  private fun queueUiOpen(tab: Tab, url: String) {
    if (tab.pendingUiUrl == url) return
    if (tab.pendingUiUrl != null) retireRemoteTab(tab)
    tab.owner.profileError = ""
    tab.pendingUiUrl = url
    pendingBackTab = tab
    invalidateNavigation(tab)
    tab.url = url
    traceOpen("ui.open.accepted", "${tab.owner.sessionKey}/${tab.id} ui=${tab.uiTabId}")
    val renderer = checkNotNull(remote)
    if (renderer.ready) dispatchUiOpen(tab) else {
      renderer.connect()
      if (tab.pendingUiUrl != null && tab.remoteId == null) {
        setOpenTimeout(tab, 12_000L, "browser-renderer-unavailable")
      }
    }
  }

  private fun dispatchUiOpen(tab: Tab) {
    val url = tab.pendingUiUrl ?: return
    if (tab.remoteId != null) return
    val renderer = checkNotNull(remote)
    val token = root.windowToken
    val api = renderer.renderer
    if (token == null || api == null) {
      finishUiOpen(tab, "browser-renderer-unavailable")
      return
    }
    val id = registerRemoteTab(tab)
    val size = remoteSizeFor(tab)
    tab.remoteSize = size
    renderer.setProjectionSize(id, size.first, size.second)
    traceOpen("ui.open.dispatched", id)
    val sent = runCatching {
      api.openTab(id, token, remoteConfig(tab, size, url))
    }.isSuccess
    if (!sent) {
      finishUiOpen(tab, "browser-renderer-unavailable")
      return
    }
    setOpenTimeout(tab, 10_000L, "browser-main-thread-timeout")
  }

  private fun clearOpenTimeout(tab: Tab) {
    tab.openTimeout?.let { main.removeCallbacks(it) }
    tab.openTimeout = null
  }

  private fun setOpenTimeout(tab: Tab, delayMs: Long, reason: String) {
    clearOpenTimeout(tab)
    val timeout = Runnable { finishUiOpen(tab, reason) }
    tab.openTimeout = timeout
    main.postDelayed(timeout, delayMs)
  }

  private fun finishUiOpen(tab: Tab, reason: String) {
    if (tab.pendingUiUrl == null) return
    clearOpenTimeout(tab)
    val id = tab.remoteId.orEmpty()
    if (reason.isEmpty()) {
      tab.pendingUiUrl = null
      if (pendingBackTab === tab) pendingBackTab = null
      tab.remoteCreated = true
      tab.remoteRetained = true
      tab.appliedViewport = tab.requestedViewport
      traceOpen("ui.open.committed", id)
    } else {
      val retained = tab.remoteRetained
      retireRemoteTab(tab)
      tab.remoteRetained = retained
      tab.loadState = "error"
      tab.reason = reason
      traceOpen("ui.open.failed $reason", id)
      disconnectIdleRenderer()
    }
    applyStageBounds()
  }

  /** Android Back exits a first open. Existing tabs remain available when the panel collapses. */
  fun cancelPendingUiOpen() {
    val active = activeTab()
    val tab = active?.takeIf { it.pendingUiUrl != null && !it.remoteRetained }
      ?: pendingBackTab?.takeIf { !it.remoteRetained && currentWorkspace?.stageVisible != true }
      ?: return
    cancelUiOpen(tab)
  }

  private fun cancelUiOpen(tab: Tab) {
    if (tab.pendingUiUrl == null) return
    traceOpen("ui.open.cancelled", tab.remoteId ?: "${tab.owner.sessionKey}/${tab.id}")
    val previous = currentWorkspace
    try {
      currentWorkspace = tab.owner
      closeTabOp(JSONObject().put("tabId", tab.id))
    } finally {
      currentWorkspace = previous
      applyStageBounds()
    }
  }

  private fun restoreSelectedRemoteTab() {
    val workspace = currentWorkspace ?: return
    if (!workspace.requestedVisible || remote?.ready != true) return
    val tab = activeTab()?.takeIf {
      it.remoteRetained && !it.remoteCreated && it.pendingUiUrl == null && it.reason == "renderer-disconnected" &&
        it.url != "about:blank"
    } ?: return
    queueUiOpen(tab, tab.url)
  }

  private fun remoteSizeFor(tab: Tab): Pair<Int, Int> = tab.owner.lastStageSize
    ?: (dshWebView.width.coerceAtLeast(320) to dshWebView.height.coerceAtLeast(480))

  private fun remoteConfig(tab: Tab, size: Pair<Int, Int>, initialUrl: String?, untilMs: Long? = null): String = JSONObject()
    .put("enginePort", EngineEndpoint.port)
    .apply { if (untilMs != null) put("untilMs", untilMs) }
    .put("widthPx", size.first).put("heightPx", size.second)
    .put("identityId", tab.identityId).put("ua", tab.identityUa)
    .put("viewportCssWidth", tab.requestedViewport?.width ?: 0)
    .apply { if (initialUrl != null) put("initialUrl", initialUrl) }
    .toString()

  /** 远端页面事件 → 本地 Tab 状态（主线程；generation 采用远端计数器的单调值）。 */
  private fun applyRendererEvent(remoteId: String, event: JSONObject) {
    if (destroyed) return
    val type = event.optString("type")
    if (remoteId.isEmpty()) {
      if (type == "rendererConnected") {
        traceOpen("bind.ready", "")
        for (workspace in workspaces.values.toList()) {
          if (workspace.profileError == "browser-renderer-unavailable") workspace.profileError = ""
          workspace.tabs.values.toList().filter { it.pendingUiUrl != null }.forEach(::dispatchUiOpen)
        }
        lastError = ""
        restoreSelectedRemoteTab()
      } else {
        traceOpen("bind.lost", "")
        remoteTabs.values.toList().forEach { tab ->
          forgetRemoteTab(tab)
          if (tab.remoteRetained) tab.reason = "renderer-disconnected"
          tab.generation.incrementAndGet()
          synchronized(tab.refs) { tab.refs.clear() }
        }
        for (workspace in workspaces.values.toList()) {
          if (workspace.profileError.isEmpty() && workspace.tabs.values.any { it.remoteRetained }) {
            workspace.profileError = "browser-renderer-unavailable"
          }
          workspace.tabs.values.toList()
            .filter { it.pendingUiUrl != null }
            .forEach { finishUiOpen(it, "browser-renderer-unavailable") }
        }
        drainPendingJs("renderer-disconnected")
        lastError = "browser-renderer-unavailable"
        if (event.optBoolean("recoverable")) {
          remote?.scheduleReconnect { !destroyed && hasRendererWork() }
        }
      }
      applyStageBounds()
      return
    }
    val tab = tabByRemoteId(remoteId) ?: return
    when (type) {
      "projectionReady" -> {
        traceOpen("host.projection.registered", remoteId)
        if (tab.remoteCreated && currentWorkspace === tab.owner) applyStageBounds()
      }
      "uiOpenResult" -> finishUiOpen(tab, when {
        !event.optBoolean("ok") -> event.optString("reason", "tab-create-failed")
        remote?.hasProjection(remoteId) != true -> "browser-projection-unavailable"
        else -> ""
      })
      "projectionResized" -> {
        traceOpen("host.relayout.reply", "$remoteId ok=${event.optBoolean("ok")}")
        val width = event.optInt("width")
        val height = event.optInt("height")
        if (event.optBoolean("ok")) {
          remote?.setProjectionSize(remoteId, width, height)
        } else if (tab.remoteSize == (width to height)) {
          // The last requested size was not applied. Accept the next genuine geometry update.
          tab.remoteSize = null
        }
      }
      "viewportMeasured" -> {
        if (event.has("pageWidth")) tab.pageWidth = event.optInt("pageWidth")
        if (event.has("pageHeight")) tab.pageHeight = event.optInt("pageHeight")
        if (event.has("pageDevicePixelRatio")) tab.pageDevicePixelRatio = event.optDouble("pageDevicePixelRatio")
      }
      "pageStarted" -> {
        tab.generation.set(maxOf(event.optLong("generation", 0L), tab.generation.get() + 1))
        synchronized(tab.refs) { tab.refs.clear() }
        tab.errorPageUrl = null
        tab.url = event.optString("url", tab.url)
        tab.title = ""
        tab.loadState = "loading"
        tab.reason = ""
      }
      "pageFinished" -> {
        tab.url = event.optString("url", tab.url)
        if (tab.loadState == "loading") tab.loadState = "loaded"
        tab.title = event.optString("title", tab.title)
        tab.pageWidth = event.optInt("pageWidth", tab.pageWidth)
        tab.pageHeight = event.optInt("pageHeight", tab.pageHeight)
        if (event.has("pageDevicePixelRatio")) tab.pageDevicePixelRatio = event.optDouble("pageDevicePixelRatio", tab.pageDevicePixelRatio)
        measureRemotePage(tab)
        tab.remoteCanGoBack = event.optBoolean("canGoBack", tab.remoteCanGoBack)
        tab.remoteCanGoForward = event.optBoolean("canGoForward", tab.remoteCanGoForward)
      }
      "title" -> tab.title = event.optString("title", tab.title)
      "loadError" -> {
        tab.errorPageUrl = event.optString("url")
        tab.url = event.optString("url", tab.url)
        tab.loadState = "error"
        tab.reason = event.optString("reason", "load-error")
      }
      "sslError" -> {
        tab.loadState = "error"
        tab.reason = event.optString("reason", "ssl-error-cancelled")
      }
      "scroll" -> {
        tab.scrollY = event.optInt("y", tab.scrollY)
        tab.scrollDirection = event.optInt("direction", tab.scrollDirection)
      }
      "renderGone" -> {
        tab.generation.incrementAndGet()
        tab.snapshotGeneration = -1L
        synchronized(tab.refs) { tab.refs.clear() }
        forgetRemoteTab(tab)
        tab.loadState = "error"
        tab.reason = event.optString("reason", "renderer-crashed")
      }
    }
  }

  /**
   * 一个浏览器标签页的**全部页面级状态**（0.14.0 多页签）。
   *
   * 为什么要把这些字段从宿主搬进来：此前宿主只有一份 url/title/loadState/generation/refs，
   * 结构上只能有一个页面——但工具面早就承诺了 browser_list_tabs / browser_follow_tab /
   * browser_close_tab，模型因此「以为」能同时控多个网页（用户实测：开三个站点只有一页生效）。
   * 每个 tab 一份状态后，工具承诺与原生能力才对齐。
   */
  private inner class Tab(val id: String, val owner: Workspace) {
    var uiTabId: String? = null
    var loggedBounds: StageBounds? = null
    var reason = ""
    var requestedViewport: RequestedViewport? = null
    var appliedViewport: RequestedViewport? = null
    var identityId = "android-real"
    var identityUa = ""
    var uaChApplied = false
    var identityScriptHandler: ScriptHandler? = null
    val docStartHandlers = mutableListOf<ScriptHandler>()
    var view: WebView? = null
    /** tier-2（process-suffix）：远端渲染器里该页的执行位是否已建立。 */
    var remoteCreated = false
    var remoteRetained = false
    var remoteId: String? = null
    var remoteSize: Pair<Int, Int>? = null
    var pendingUiUrl: String? = null
    var openTimeout: Runnable? = null
    var remoteCanGoBack = false
    var remoteCanGoForward = false
    var url = "about:blank"
    var title = ""
    var loadState = "idle"
    val generation = AtomicLong(0)
    /** 最近一次被接受的 snapshot 的 ref 集；动作只接受这些。 */
    val refs = HashSet<String>()
    var snapshotGeneration = -1L
    var scrollY = 0
    var scrollDirection = 0
    var pageWidth = 0
    var pageHeight = 0
    var pageDevicePixelRatio = 0.0
    var errorPageUrl: String? = null
    /**
     * 被**请求级过滤**拦下的子资源计数（审查 S-4）。
     *
     * 为什么要有这个计数：拦截动作发生在 `shouldInterceptRequest`（后台线程），既不改页面状态、
     * 也不产生 onReceivedError —— 如果只写 logcat，模型与面板都无从知道「页面少了东西」，
     * 现场排查只能靠人捞日志。计数进 `status()` 后可被 `browser_state` 直接看到。
     * 计数用 AtomicInteger：该方法在 WebView 的 IO 线程池上并发调用。
     */
    val blockedRequests = AtomicInteger(0)
  }

  /**
   * 一个会话的浏览器工作台（0.14.0 用户口径：**按会话隔离，互不占用**）。
   *
   * 为什么必须是「每会话一份」：上游侧栏面板是**每会话**的（`openTab(kind)` 落在当前会话），
   * 而此前壳侧只有**全局单实例** tabs + 一把单向归属锁（`ownerSessionId`）。两者模型不匹配，
   * 直接后果就是用户实测到的：A 对话开过浏览器后，B 对话打开面板只能看到「由会话 A 使用中」，
   * 而且**只有 A 能解锁**（会话 A 一旦被删除，工作台永久锁死、只能重启 App）。
   *
   * 正确模型：切到别的对话就看不到、也碰不到别人的页面；各自独立开页、独立计代次、
   * 独立可见性。成本是每个**有活动页面的**会话各持一个 WebView —— 这正是浏览器该有的语义。
   */
  private inner class Workspace(val sessionKey: String) {
    val profile = BrowserHostProfile(sessionKey, allowAnonymousEngineAccess)
    var profileError = ""
    /** 本会话的标签页，插入序即 UI 顺序；锚点固定为 [ROOT_TAB_ID]。 */
    val tabs = LinkedHashMap<String, Tab>()
    var activeTabId: String? = null
    /** Model focus is independent from the trusted foreground occurrence. Main-thread only. */
    var modelTabId: String? = null
    var nextTabSeq = 1
    /** 本会话是否已向原生舞台下发过可见性（面板收起/未挂载时为 false）。 */
    var requestedVisible = false
    var stageVisible = false
    var stageBounds: StageBounds? = null
    /**
     * 最近一次可信 bounds 下推的 `uptimeMillis`（`0` = 从未下推）。
     *
     * 「记忆态」与「在场态」必须分开：`stageVisible` 只说明**上一次下推**说了什么，
     * 它无法回答「现在还有没有发布者」。用户实报「收起侧边栏浏览器不卸载」正是这个缺口
     * （见 [BrowserOverlayPolicy] 的 KDoc）——所以绘制判据加上了这个时间戳做保鲜。
     */
    var boundsAt = 0L
    var lastStageSize: Pair<Int, Int>? = null
  }

  /** 全部会话工作台（键 = 会话 id；[ANONYMOUS_SESSION] 为非会话调用）。 */
  private val workspaces = LinkedHashMap<String, Workspace>()

  /** 当前正在被操作/呈现的工作台。null = 尚无任何会话建立工作台。 */
  private var currentWorkspace: Workspace? = null

  /** 取用（必要时创建）某会话的工作台。 */
  private fun workspaceFor(session: String?): Workspace {
    val key = session?.takeIf { it.isNotBlank() } ?: ANONYMOUS_SESSION
    workspaces[key]?.let { return it }
    val created = Workspace(key)
    workspaces[key] = created
    return created
  }

  /** Foreground selection is owned exclusively by trusted UI work on the main thread. */
  private fun switchTo(workspace: Workspace) {
    check(Looper.myLooper() == Looper.getMainLooper())
    currentWorkspace = workspace
    evictOverCap(workspace)
  }

  /**
   * 清空并移除某会话的工作台（销毁它自己的 WebView；不影响其它会话）。
   * 匿名工作台例外：它永远保留在表里（旧调用/设备脚本会反复复用同一份状态，
   * 若被移除则每次调用都会新建，页面凭空丢失）。
   */
  private fun dropWorkspace(workspace: Workspace) {
    for (tab in workspace.tabs.values) {
      tab.generation.incrementAndGet()
      releaseTabScripts(tab)
      synchronized(tab.refs) { tab.refs.clear() }
      tab.view?.let { browser ->
        root.removeView(browser)
        browser.destroy()
      }
      tab.view = null
      retireRemoteTab(tab)
      tab.snapshotGeneration = -1L
    }
    if (remote == null) try { workspace.profile.dispose() } catch (_: Throwable) {
      workspace.profileError = "browser-profile-dispose-failed"
      lastError = workspace.profileError
    }
    workspace.tabs.clear()
    workspace.activeTabId = null
    workspace.modelTabId = null
    workspace.nextTabSeq = 1
    workspace.requestedVisible = false
    workspace.stageVisible = false
    workspace.stageBounds = null
    if (workspace.sessionKey != ANONYMOUS_SESSION) workspaces.remove(workspace.sessionKey)
    if (currentWorkspace === workspace) currentWorkspace = null
    applyVisibility()
    disconnectIdleRenderer()
  }

  /**
   * 取当前工作台；若尚未选定（旧调用/设备脚本先到），落到匿名工作台并**设为当前**。
   *
   * 为什么要保证「读到就一定被设为当前」：早先写成 `workspaceFor(key)` 的读侧副作用会在 map 里
   * 新建一个工作台却不切换 currentWorkspace，于是「tab 建在 A、activeTabId 读自 null」——
   * 状态分裂、页面永远不显示。读侧不得产生「半生效」的写。
   */
  private fun requireWorkspace(): Workspace {
    currentWorkspace?.let { return it }
    val anon = workspaces[ANONYMOUS_SESSION] ?: Workspace(ANONYMOUS_SESSION).also { workspaces[ANONYMOUS_SESSION] = it }
    currentWorkspace = anon
    return anon
  }

  /** 当前工作台的标签页表（页面级状态代理的目标）。 */
  private val tabs: LinkedHashMap<String, Tab>
    get() = requireWorkspace().tabs

  private var activeTabId: String?
    get() = currentWorkspace?.activeTabId
    set(value) { currentWorkspace?.activeTabId = value }
  /** 页 id 序号按会话独立递增（各会话的 tab-N 互不干扰）。 */
  private var nextTabSeq: Int
    get() = currentWorkspace?.nextTabSeq ?: 1
    set(value) { currentWorkspace?.nextTabSeq = value }
  private fun activeTab(): Tab? = currentWorkspace?.activeTabId?.let { currentWorkspace?.tabs?.get(it) }
  private fun tabOrNull(id: String?): Tab? = id?.let { currentWorkspace?.tabs?.get(it) }

  /** 页面级字段一律代理到**活动标签页**：单页签时代码路径与改造前逐字等价。 */
  private var view: WebView?
    get() = activeTab()?.view
    set(value) { activeTab()?.view = value }

  // 可见性三件套按会话隔离：A 对话把面板收起来，不该影响 B 对话的显示状态。
  private var requestedVisible: Boolean
    get() = currentWorkspace?.requestedVisible ?: false
    set(value) { currentWorkspace?.requestedVisible = value }
  private var stageVisible: Boolean
    get() = currentWorkspace?.stageVisible ?: false
    set(value) { currentWorkspace?.stageVisible = value }
  private var stageBounds: StageBounds?
    get() = currentWorkspace?.stageBounds
    set(value) { currentWorkspace?.stageBounds = value }
  /**
   * 最近一次**可见舞台**的物理像素尺寸（宽, 高）。
   *
   * 用途：舞台被收起（`bounds.visible=false`）时，仍要按这个尺寸给 WebView 排版，
   * 否则页面布局盒塌成 0×0（`innerWidth/innerHeight = 0`），模型侧 snapshot/click 全线失效。
   * 「收起」只是不显示，不是「页面不存在」。
   */
  private var lastStageSize: Pair<Int, Int>?
    get() = currentWorkspace?.lastStageSize
    set(value) { currentWorkspace?.lastStageSize = value }
  /** Device viewport is default; named presets letterbox inside the trusted stage without transforms. */
  private var requestedViewport: RequestedViewport?
    get() = activeTab()?.requestedViewport
    set(value) { activeTab()?.requestedViewport = value }
  private var lastError = ""
  /** Identity and viewport belong to one tab, never to global selection or another Session. */
  private var identityId: String
    get() = activeTab()?.identityId ?: "android-real"
    set(value) { activeTab()?.identityId = value }
  private var identityUa: String
    get() = activeTab()?.identityUa.orEmpty()
    set(value) { activeTab()?.identityUa = value }
  private var identityScriptHandler: ScriptHandler?
    get() = activeTab()?.identityScriptHandler
    set(value) { activeTab()?.identityScriptHandler = value }
  private val docStartHandlers: MutableList<ScriptHandler>
    get() = activeTab()?.docStartHandlers ?: mutableListOf()
  /** recycleView 内部重建时抑制再次重建。 */
  private var recycling = false
  /** 当前已注入脚本的预设；预设变化需要重建脚本并重载页面。 */
  private var appliedViewport: RequestedViewport?
    get() = activeTab()?.appliedViewport
    set(value) { activeTab()?.appliedViewport = value }
  /**
   * 当前**呈现面**（侧栏）声明的会话。
   *
   * 只用于「这次 bounds 下推属于谁」——决定哪个 Workstation 的页面该显示、以及不带 session 的
   * 旧调用该落到哪个工作台。**不再是归属锁**：0.14.0 改为按会话隔离后，没有任何会话能「占用」
   * 或「锁死」别人的工作台。
   */
  private var viewerSessionId: String? = null

  private val title: String get() = activeTab()?.title ?: ""
  private val url: String get() = activeTab()?.url ?: "about:blank"
  private val loadState: String get() = activeTab()?.loadState ?: "idle"
  private val generation: AtomicLong get() = activeTab()?.generation ?: ORPHAN_GENERATION
  private val lastRefs: HashSet<String> get() = activeTab()?.refs ?: ORPHAN_REFS
  private var lastSnapshotGeneration: Long
    get() = activeTab()?.snapshotGeneration ?: -1L
    set(value) { activeTab()?.snapshotGeneration = value }
  private var pageWidth: Int
    get() = activeTab()?.pageWidth ?: 0
    set(value) { activeTab()?.pageWidth = value }
  private var pageHeight: Int
    get() = activeTab()?.pageHeight ?: 0
    set(value) { activeTab()?.pageHeight = value }
  private var pageDevicePixelRatio: Double
    get() = activeTab()?.pageDevicePixelRatio ?: 0.0
    set(value) { activeTab()?.pageDevicePixelRatio = value }
  private var scrollY: Int
    get() = activeTab()?.scrollY ?: 0
    set(value) { activeTab()?.scrollY = value }
  private var scrollDirection: Int
    get() = activeTab()?.scrollDirection ?: 0
    set(value) { activeTab()?.scrollDirection = value }
  private var errorPageUrl: String?
    get() = activeTab()?.errorPageUrl
    set(value) { activeTab()?.errorPageUrl = value }
  private val rootLayoutListener = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
    applyStageBounds()
  }

  init {
    root.addOnLayoutChangeListener(rootLayoutListener)
  }

  /** BrowserHost is ready once the owner has a root; no second WebView exists until show/open. */
  fun statusJson(): String = onMain { status().toString() } ?: unavailable("main-thread-timeout")

  /** Trusted UI command vocabulary only: no page JavaScript, shell, or arbitrary native dispatch. */
  fun command(raw: String): String {
    if (raw.length > 20_480) return commandUnavailable("", "browser-command-too-large")
    val args = try { JSONObject(raw) } catch (_: Throwable) {
      return commandUnavailable("", "browser-command-invalid")
    }
    val session = args.opt("session") as? String ?: ""
    if (!validUiId(session, 2048)) return commandUnavailable(session, "browser-session-invalid")
    val action = args.opt("action") as? String ?: ""
    if (action !in setOf("open", "back", "forward", "reload", "select", "close", "status", "tabs")) {
      return commandUnavailable(session, "browser-command-unknown")
    }
    for (key in listOf("tabId", "uiTabId")) {
      if (args.has(key) && !validUiId(args.opt(key) as? String ?: "", 256)) {
        return commandUnavailable(session, "browser-tab-id-invalid")
      }
    }
    if (action == "open" && !validPageAddress(args.opt("url") as? String)) {
      return commandUnavailable(session, "unsupported-url")
    }
    if (action == "open") traceOpen("ui.bridge.received", "$session/${args.optString("uiTabId")}")
    return commandOnMain(args, session, action)
  }

  private fun commandOnMain(args: JSONObject, session: String, action: String): String = onMain {
    if (action == "open") traceOpen("ui.bridge.main", "$session/${args.optString("uiTabId")}")
    if (destroyed) return@onMain commandUnavailable(session, "browser-host-destroyed")
    val workspace = workspaceFor(session)
    val requestedId = args.optString("tabId", "").takeIf { it.isNotEmpty() }
    val uiId = args.optString("uiTabId", "").takeIf { it.isNotEmpty() }
    var tab = requestedId?.let { workspace.tabs[it] }
      ?: if (requestedId == null && uiId != null) workspace.tabs.values.firstOrNull { it.uiTabId == uiId } else null
    if (action == "tabs" || action == "status") {
      return@onMain nativeReply(workspace, tab).toString()
    }
    if (requestedId != null && tab == null && (action != "open" || uiId == null)) {
      return@onMain nativeReply(workspace, reason = "tab-not-found").toString()
    }
    if (tab == null && action == "open" && uiId != null) tab = workspace.tabs.values.firstOrNull { it.uiTabId == uiId }
    if (uiId != null && workspace.tabs.values.any { it.uiTabId == uiId && it !== tab }) {
      return@onMain nativeReply(workspace, tab, "browser-ui-tab-conflict").toString()
    }
    // Only select may explicitly rebind a retained native tab after the trusted layout inventory
    // has proved that its previous occurrence is absent. Other actions cannot hijack a binding.
    if (tab?.uiTabId != null && uiId != null && tab.uiTabId != uiId && action != "select") {
      return@onMain nativeReply(workspace, tab, "browser-ui-tab-mismatch").toString()
    }
    val previous = currentWorkspace
    val previousTab = workspace.activeTabId
    currentWorkspace = workspace
    try {
      if (action == "open" && tab == null) {
        if (workspace.tabs.size >= MAX_TABS) return@onMain nativeReply(workspace, reason = "tab-limit").toString()
        var id: String
        do { id = "tab-" + workspace.nextTabSeq++ } while (workspace.tabs.containsKey(id))
        tab = ensureTab(id)
      }
      val target = tab ?: return@onMain nativeReply(workspace, reason = "tab-not-found").toString()
      if (uiId != null) target.uiTabId = uiId
      if (action == "close") {
        val closed = closeTabOp(JSONObject().put("tabId", target.id))
        return@onMain nativeReply(workspace, reason = if (closed.optBoolean("ok")) "" else closed.optString("reason", "browser-close-failed"))
          .put("closedTabId", target.id).toString()
      }
      if (action == "select") return@onMain nativeReply(workspace, target).toString()
      workspace.activeTabId = target.id
      if (action == "open") {
        val address = args.opt("url") as? String
        if (address == null || address.length > 16_384) return@onMain nativeReply(workspace, target, "unsupported-url").toString()
        if (remote != null && !target.remoteCreated) {
          val normalized = normalizeForWorkspace(workspace, address)
            ?: return@onMain nativeReply(workspace, target, "unsupported-url").toString()
          queueUiOpen(target, normalized)
          return@onMain nativeReply(workspace, target).toString()
        }
        traceOpen("ui.warm.navigate", target.remoteId.orEmpty())
        val problem = navigateSurface(target, address) { normalized ->
          invalidateNavigation(target)
          target.url = normalized
        }
        if (problem != null) return@onMain nativeReply(workspace, target, problem).toString()
      } else {
        ensureSurface(target)
          ?: return@onMain nativeReply(workspace, target, workspace.profileError.ifEmpty { "browser-not-created" }).toString()
        when (action) {
          "back" -> if (goBackTab(target)) invalidateNavigation(target)
          "forward" -> if (goForwardTab(target)) invalidateNavigation(target)
          "reload" -> { invalidateNavigation(target); reloadTab(target) }
        }
      }
      nativeReply(workspace, target).toString()
    } finally {
      // Only a trusted stage publication can select a different tab for the visible occurrence.
      if (action != "close" && previousTab != null) workspace.activeTabId = previousTab
      currentWorkspace = previous
      applyStageBounds()
      applyVisibility()
    }
  } ?: commandUnavailable("", "main-thread-timeout")

  private fun validUiId(value: String, limit: Int): Boolean =
    value.isNotBlank() && value.length <= limit && value.none { it.code < 32 || it.code == 127 }

  private fun commandUnavailable(session: String, reason: String): String = JSONObject()
    .put("ok", false).put("available", false).put("browserAvailable", false).put("isolationAvailable", false)
    .put("statusLevel", BrowserStatusLevel.ERROR.wire).put("session", session)
    .put("profileAvailable", false).put("profileReason", reason).put("reason", reason).toString()

  private fun nativeReply(workspace: Workspace, tab: Tab? = null, reason: String = ""): JSONObject {
    val status = browserStatus(workspace)
    return JSONObject().put("ok", status.browserAvailable && reason.isEmpty()).put("available", status.browserAvailable)
      .put("browserAvailable", status.browserAvailable)
      .put("isolationAvailable", status.isolationAvailable)
      .put("statusLevel", status.level.wire)
      .put("session", workspace.sessionKey).put("ownerSessionId", workspace.sessionKey)
      .put("profileAvailable", status.profileEstablished).put("profileReason", status.profileReason)
      .put("reason", reason.ifEmpty { if (!status.browserAvailable) status.reason else tab?.reason.orEmpty() })
      .put("tabs", tabSummaries(workspace)).put("activeTabId", workspace.activeTabId ?: "")
      .apply { tab?.let { put("tabId", it.id) } }
  }

  private fun invalidateNavigation(tab: Tab) {
    tab.reason = ""
    tab.loadState = "loading"
    tab.generation.incrementAndGet()
    tab.snapshotGeneration = -1L
    synchronized(tab.refs) { tab.refs.clear() }
  }


  /**
   * Show the browser workbench, creating the untrusted WebView on first use.
   * 0.14.0：入参兼容裸 URL（旧调用/设备脚本）与 JSON `{url?, session?}`（可信面板带会话）。
   */
  fun show(rawUrl: String?): String {
    val payload = showPayload(rawUrl)
    if (payload.first != null && !validPageAddress(payload.first)) return unavailable("unsupported-url")
    return withRendererRequest(true, { unavailable("browser-renderer-unavailable") }) { showOnMain(payload) }
  }

  private fun showOnMain(payload: Pair<String?, String?>): String = onMain {
    switchTo(workspaceFor(payload.second ?: viewerSessionId))
    applyStageBounds()
    val shownTab = ensureTab(null)
    ensureSurface(shownTab) ?: return@onMain rejected(lastError)
    val target = normalizeUrl(payload.first)
    if (payload.first?.isNotEmpty() == true && target == null) {
      lastError = "unsupported-url"
      return@onMain rejected(lastError)
    }
    requestedVisible = true
    if (target != null && target != url) loadInto(shownTab, target)
    applyVisibility()
    status().toString()
  } ?: unavailable("main-thread-timeout")

  /** 解析 show 入参：裸 URL 或 `{url, session}`。 */
  private fun showPayload(raw: String?): Pair<String?, String?> {
    val text = raw?.trim().orEmpty()
    if (!text.startsWith("{")) return text.takeIf { it.isNotEmpty() } to null
    return try {
      val value = JSONObject(text)
      value.optString("url", "").takeIf { it.isNotBlank() } to
        value.optString("session", "").takeIf { it.isNotBlank() }
    } catch (_: Throwable) {
      null to null
    }
  }

  // 归属锁（bindOwner/requireOwner）已在 0.14.0 移除：按会话隔离后不再存在「工作台被某会话占用」
  // 这种状态。历史原因（用户实测「切到别的对话只能看到『由会话 A 使用中』且只有 A 能解锁、
  // A 被删就永久锁死）见 Workspace 的注释。

  /** Hide the browser surface without destroying its tab state. */
  fun hide(): String = onMain {
    cancelPendingUiOpen()
    requestedVisible = false
    // 停画必须把两半都撤掉：只清 requestedVisible 会让 stageVisible 留成 true，
    // 于是下一次 show()/switchTo 回到本工作台时**不需要任何在场 UI** 就又画出来
    // （用户实报「收起侧边栏浏览器不卸载」的幽灵态由此而来）。见 [BrowserOverlayPolicy]。
    stageVisible = false
    applyVisibility()
    status().toString()
  } ?: unavailable("main-thread-timeout")

  /** Reload the current page only when a BrowserHost tab exists. */
  fun reload(): String = onMain {
    val reloadTarget = activeTab()
    if (!surfaceReady(reloadTarget)) {
      lastError = "browser-not-created"
      return@onMain rejected(lastError)
    }
    reloadTab(reloadTarget!!)
    status().toString()
  } ?: unavailable("main-thread-timeout")

  /** Navigate only in a verified nonDefault profile; protected engine and unsafe URLs stay denied. */
  fun navigate(rawUrl: String): String {
    if (!validPageAddress(rawUrl)) return unavailable("unsupported-url")
    return withRendererRequest(true, { unavailable("browser-renderer-unavailable") }) { navigateOnMain(rawUrl) }
  }

  private fun navigateOnMain(rawUrl: String): String = onMain {
    val navTab = ensureTab(null)
    ensureSurface(navTab) ?: return@onMain rejected(lastError)
    val target = normalizeUrl(rawUrl)
    if (target == null) {
      lastError = "unsupported-url"
      return@onMain rejected(lastError)
    }
    requestedVisible = true
    loadInto(navTab, target)
    applyVisibility()
    status().toString()
  } ?: unavailable("main-thread-timeout")

  /**
   * Update native overlay geometry from one trusted DSH sidebar stage.
   * @param raw JSON `{left,top,width,height,viewportWidth,viewportHeight,visible}` in CSS px.
   */
  fun setStageBounds(raw: String): String = onMain {
    try {
      val value = JSONObject(raw)
      val session = value.optString("session", "").takeIf { it.isNotBlank() }
      val tabId = value.optString("tabId", "").takeIf { it.isNotBlank() }
      val visible = value.optBoolean("visible", false)
      if (session != null && tabId != null) {
        val workspace = workspaces[session]
          ?: return@onMain commandUnavailable(session, "browser-session-not-found")
        val tab = workspace.tabs[tabId]
          ?: return@onMain nativeReply(workspace, reason = "tab-not-found").toString()
        val uiId = value.optString("uiTabId", "").takeIf { it.isNotBlank() }
        if (uiId != null && tab.uiTabId != uiId) return@onMain nativeReply(workspace, tab, "browser-ui-tab-mismatch").toString()
        if (!visible) {
          // Stale detach/HMR from A must not hide the currently visible occurrence B.
          if (workspace.activeTabId == tabId) {
            workspace.stageVisible = false
            workspace.requestedVisible = false
            applyVisibility()
          }
          return@onMain nativeReply(workspace, tab).toString()
        }
        workspace.activeTabId = tabId
        if (pendingBackTab?.owner !== workspace) pendingBackTab = null
        viewerSessionId = session
        switchTo(workspace)
        workspace.requestedVisible = true
      } else if (session != null) {
        viewerSessionId = session
        switchTo(workspaceFor(session))
      }
      stageBounds = StageBounds(
        left = value.optDouble("left", 0.0), top = value.optDouble("top", 0.0),
        width = value.optDouble("width", 0.0), height = value.optDouble("height", 0.0),
        viewportWidth = value.optDouble("viewportWidth", 0.0), viewportHeight = value.optDouble("viewportHeight", 0.0),
        visible = visible,
      )
      val workspace = currentWorkspace
      val target = tabId?.let { workspace?.tabs?.get(it) }
      if (BuildConfig.DEBUG && target != null && target.loggedBounds != stageBounds) {
        target.loggedBounds = stageBounds
        traceOpen("host.stage.bounds", "$session/$tabId visible=$visible bounds=$stageBounds")
      }
      workspace?.boundsAt = SystemClock.uptimeMillis()
      if (lastError == "invalid-stage-bounds") lastError = ""
      restoreSelectedRemoteTab()
      applyStageBounds()
      if (session != null && tabId != null) nativeReply(requireWorkspace(), activeTab()).toString() else status().toString()
    } catch (_: Throwable) { rejected("invalid-stage-bounds") }
  } ?: unavailable("main-thread-timeout")

  /** Viewport and identity target a captured Session/tab, never whichever page happens to have focus. */
  private fun withUiTarget(args: JSONObject, apply: () -> JSONObject): JSONObject {
    if (!args.has("session") && !args.has("tabId") && !args.has("uiTabId")) {
      ensureTab(null) // Legacy/model pre-open identity and viewport remain remembered on their own tab.
      return apply()
    }
    val session = args.optString("session", "")
    val workspace = workspaces[session] ?: return JSONObject(commandUnavailable(session, "browser-session-not-found"))
    val tab = workspace.tabs[args.optString("tabId", "")]
      ?: return nativeReply(workspace, reason = "tab-not-found")
    val uiId = args.optString("uiTabId", "").takeIf { it.isNotBlank() }
    if (uiId != null && tab.uiTabId != uiId) return nativeReply(workspace, tab, "browser-ui-tab-mismatch")
    val previous = currentWorkspace
    val previousTab = workspace.activeTabId
    currentWorkspace = workspace
    workspace.activeTabId = tab.id
    try {
      val settled = apply()
      return nativeReply(workspace, tab, if (settled.optBoolean("ok")) "" else settled.optString("reason", "browser-setting-failed"))
    } finally {
      workspace.activeTabId = previousTab
      currentWorkspace = previous
      applyStageBounds()
      applyVisibility()
    }
  }

  fun setViewport(raw: String): String = onMain {
    try {
      val value = JSONObject(raw)
      withUiTarget(value) {
        val id = value.optString("id", "").take(48)
        val width = value.optInt("width", 0)
        val height = value.optInt("height", 0)
        if (id != "device" && (width !in 240..3840 || height !in 240..3840)) {
          return@withUiTarget JSONObject().put("ok", false).put("reason", "invalid-viewport")
        }
        val next = if (id == "device") null else RequestedViewport(id.ifBlank { "$width x $height" }, width, height)
        val changed = next != appliedViewport
        requestedViewport = next
        if (changed && surfaceReady(activeTab())) recycleView() else applyStageBounds()
        status()
      }.toString()
    } catch (_: Throwable) { rejected("invalid-viewport") }
  } ?: unavailable("main-thread-timeout")

  // ── model-facing control surface ──────────────────────────────────────────

  /**
   * Dispatch one registered shell control op. Called from the control queue thread; every WebView
   * touch/JS call is marshalled to the main thread with a bounded wait.
   */
  fun controlOp(op: String, args: JSONObject, deadlineNanos: Long? = null, beforeDispatch: (() -> Boolean)? = null): JSONObject {
    if (op == "browserOpen") openConfigProblem(args)?.let { return rejectControl(it) }
    // Capture Session and tab on the sole UI owner. No global selection survives a main slice.
    val nativeDenied = java.util.concurrent.atomic.AtomicBoolean(false)
    val target = onMain {
      if (beforeDispatch != null && !beforeDispatch()) {
        nativeDenied.set(true)
        return@onMain null
      }
      val session = args.optString("session", "").takeIf { it.isNotBlank() } ?: viewerSessionId
      val workspace = workspaceFor(session)
      val id = args.optString("tabId", "").takeIf { it.isNotBlank() }
        ?: workspace.modelTabId ?: workspace.activeTabId
      ControlTarget(workspace, id?.let { workspace.tabs[it] }, deadlineNanos)
    } ?: return if (nativeDenied.get()) JSONObject().put("ok", false)
      .put("reason", "native-authorization-denied") else controlTimeout()
    if (args.optString("tabId", "").isNotBlank() && target.tab == null && op != "browserOpen") {
      return targetFailure(target, "tab-not-found")
    }
    return when (op) {
      "browserCaps" -> controlOnMain(target) { caps() }
      "browserState" -> controlOnMain(target) { status() }
      "browserTabs" -> controlOnMain(target) { listTabsOp() }
      "browserFollowTab" -> controlOnMain(target) {
        followTabOp(args).also { if (it.optBoolean("ok")) target.workspace.modelTabId = activeTabId }
      }
      "browserCloseTab" -> controlOnMain(target) { closeTabOp(args) }
      "browserShow" -> {
        val address = args.optString("url", "")
        if (address.isNotBlank() && !validPageAddress(address)) return targetFailure(target, "unsupported-url")
        withRendererRequest(true, { targetFailure(target, "browser-renderer-unavailable") }) {
          showControlPage(args, target)
        }
      }
      "browserHide" -> controlOnMain(target) { controlJson(hide()) }
      "browserClose" -> controlOnMain(target) {
        dropWorkspace(target.workspace)
        targetFailure(target, target.workspace.profileError).put("ok", target.workspace.profileError.isEmpty())
          .put("created", false).put("visible", false).put("tabs", JSONArray())
      }
      "browserOpen" -> navigateOp(args, target)
      "browserViewport" -> viewportOp(args, target)
      "browserSetUa" -> identityOp(args, target)
      "browserJs" -> browserJsOp(args, target)
      "browserInput" -> inputOp(args, target)
      "browserShot" -> shotOp(args, target)
      else -> targetFailure(target, "unknown-op").put("__error", "未知浏览器操作 $op")
    }
  }

  private fun showControlPage(args: JSONObject, target: ControlTarget): JSONObject = controlOnMain(target) {
    val raw = args.optString("url", "")
    val normalized = if (raw.isBlank()) null else normalizeUrl(raw)
      ?: return@controlOnMain targetFailure(target, "unsupported-url")
    val tab = target.tab ?: ensureTab(null)
    val wasReady = surfaceReady(tab)
    ensureSurface(tab) ?: return@controlOnMain status().put("ok", false)
    target.workspace.modelTabId = tab.id
    if (normalized != null || (!wasReady && tab.url != "about:blank")) {
      invalidateNavigation(tab)
      loadInto(tab, normalized ?: tab.url)
    }
    status()
  }

  private inner class ControlTarget(
    val workspace: Workspace,
    val tab: Tab?,
    val deadlineNanos: Long? = null,
  ) {
    fun expired(): Boolean = deadlineNanos?.let { System.nanoTime() - it >= 0L } == true
  }

  /** Main-thread slice only. Never keep this temporary selection while awaiting JS/navigation. */
  private fun <T> withModelTarget(target: ControlTarget, block: () -> T): T {
    val workspace = target.workspace
    val foreground = currentWorkspace
    val foregroundTab = workspace.activeTabId
    val foregroundError = lastError
    currentWorkspace = workspace
    workspace.activeTabId = target.tab?.id
    lastError = workspace.profileError.ifEmpty { target.tab?.reason.orEmpty() }
    try {
      return block()
    } finally {
      workspace.activeTabId = foregroundTab?.takeIf { workspace.tabs.containsKey(it) }
      if (foregroundTab != null && workspace.activeTabId == null) {
        workspace.stageVisible = false
        workspace.requestedVisible = false
      }
      currentWorkspace = foreground?.takeIf { workspaces[it.sessionKey] === it }
      lastError = foregroundError
      applyStageBounds()
      applyVisibility()
    }
  }

  private fun targetFailure(target: ControlTarget, reason: String): JSONObject = rejectControl(reason)
    .put("session", target.workspace.sessionKey).put("tabId", target.tab?.id ?: "")
    .also { reply ->
      when (reason) {
        "browser-not-created" -> reply.put("guidance", "浏览器工位未建立。先用 browser_open 打开目标页。")
        "tab-closed", "tab-not-found", "browser-session-closed", "stale-page-generation", "stale-browser-view",
        "browser-js-reply-tab-mismatch" ->
          reply.put("guidance", "页面或页面代次已变化。确认目标标签，再重新获取快照。")
        "browser-renderer-unavailable", "browser-js-dispatch-failed", "browser-js-queue-reclaimed" ->
          reply.put("guidance", "浏览器渲染通道未完成请求。请检查工位状态，避免重复提交输入。")
      }
    }

  /** Called only on main, including every asynchronous completion before reading or dispatching. */
  private fun targetProblem(target: ControlTarget, browser: WebView? = null): String? = when {
    target.expired() -> "browser-execution-deadline"
    workspaces[target.workspace.sessionKey] !== target.workspace -> "browser-session-closed"
    target.tab != null && target.workspace.tabs[target.tab.id] !== target.tab -> "tab-closed"
    browser != null && target.tab?.view !== browser -> "stale-browser-view"
    else -> null
  }

  private fun controlOnMain(target: ControlTarget, block: () -> JSONObject): JSONObject = onMain {
    targetProblem(target)?.let { return@onMain targetFailure(target, it) }
    withModelTarget(target, block)
  } ?: controlTimeout()


  /**
   * 0.14.0：app 退后台时不暂停隔离 WebView——页面是 AI 的工作空间，收起/切后台仍须继续运行
   * （不暂停 JS 定时器）；Activity 销毁仍走 [destroy]。
   */
  fun onActivityPaused() {
    Unit
  }

  /** Resume only this isolated WebView after the owning Activity returns. */
  fun onActivityResumed() {
    onMain {
      view?.onResume()
      val workspace = currentWorkspace
      if (workspace != null && BrowserOverlayPolicy.visible(
          isCurrent = true,
          requestedVisible = workspace.requestedVisible,
          stageVisible = workspace.stageVisible,
          boundsAgeMs = BrowserOverlayPolicy.boundsAge(workspace.boundsAt, SystemClock.uptimeMillis()),
          ttlMs = BrowserOverlayPolicy.STAGE_BOUNDS_TTL_MS,
        )) {
        // Reapply only a live UI lease; foregrounding must never revive a detached stage.
        applyStageBounds()
        view?.requestLayout()
        view?.invalidate()
      } else {
        applyVisibility()
      }
      Unit
    }
  }

  /** Destroy the current page and its renderer; the workbench object stays reusable for a fresh open. */
  fun close(): String = onMain {
    cancelPendingUiOpen()
    disposeView()
    status().toString()
  } ?: unavailable("main-thread-timeout")

  /** Dispose the isolated renderer with the owning Activity. */
  fun destroy() {
    onMain {
      destroyed = true
      stageBounds = null
      // 看门狗随 Activity 一起退场（否则它持有的 root/View 引用会泄漏到下一次 attach）。
      root.removeCallbacks(boundsWatchdog)
      root.removeOnLayoutChangeListener(rootLayoutListener)
      // Activity disposal owns every workspace, not just the currently visible session.
      for (workspace in workspaces.values.toList()) dropWorkspace(workspace)
      remote?.let { rh ->
        rh.disconnect()
      }
      workspaces.clear(); drainPendingJs("destroy")
      currentWorkspace = null
      Unit
    }
  }

  private fun disposeView() {
    // 审查 N-2：看门狗此前只在 destroy() 摘表，disposeView()（close/关最后一页走到）不摘 ⇒
    // browserClose 之后仍每 500ms 唤醒主线程空转。这里补摘（幂等：removeCallbacks 对未挂表是空操作）。
    root.removeCallbacks(boundsWatchdog)
    // browserClose 的语义 = 关闭**当前会话**的工作台（销毁它的全部页面与 renderer）。
    // 复用 dropWorkspace，避免「同一件事两份实现」——早先这里是 dropWorkspace 的重复副本，
    // 改一处漏一处是这类状态的经典回归源。
    // 若此刻还没有任何工作台（从未开过页面），直接返回即可——没有东西需要销毁。
    val closingWorkspace = currentWorkspace
    closingWorkspace?.let { dropWorkspace(it) }
    // Per-tab identity/viewport disappear with the closed workspace, not with its neighbour.
    if (viewerSessionId == closingWorkspace?.sessionKey) viewerSessionId = null
    lastError = closingWorkspace?.profileError.orEmpty()
    if (workspaces.values.any { it.stageVisible || it.requestedVisible }) {
      root.postDelayed(boundsWatchdog, BrowserOverlayPolicy.STAGE_BOUNDS_WATCHDOG_MS)
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun ensureView(): WebView? = ensureViewFor(ensureTab(null))

  /** 为指定标签页创建（或取用）它自己的隔离 WebView；一个 tab 一个 renderer。 */
  @SuppressLint("SetJavaScriptEnabled")
  private fun ensureViewFor(tab: Tab, initialRemoteUrl: String? = null): WebView? {
    activeTabId = tab.id
    val existing = tab.view
    val workspace = requireWorkspace()
    if (existing != null) {
      if (workspace.profileError.isEmpty() && workspace.profile.isAssigned) return existing
      lastError = workspace.profileError.ifEmpty { "browser-profile-not-ready" }
      return null
    }
    val rh = remote
    if (rh != null) {
      // tier-2：执行位在 :browser 渲染进程；进程边界即隔离，不存在 profile API 面。
      if (tab.remoteCreated && workspace.profileError.isEmpty()) return null
      if (!rh.ready) {
        workspace.profileError = "browser-renderer-unavailable"
        lastError = workspace.profileError
        tab.loadState = "error"
        return null
      }
      if (tab.pendingUiUrl != null) return null
      val size = remoteSizeFor(tab)
      val id = registerRemoteTab(tab)
      val request = BrowserCallWindow.sync(mainDeadline, SystemClock::elapsedRealtime)
      val result = if (request.expired()) null else runCatching {
        rh.renderer?.ensureTab(id, root.windowToken, remoteConfig(tab, size, initialRemoteUrl, request.expiresAt))
      }.getOrNull()?.let { runCatching { JSONObject(it) }.getOrNull() }
      if (request.expired() || result == null || !result.optBoolean("ok")) {
        forgetRemoteTab(tab)
        runCatching { rh.renderer?.retireTab(id) }
        workspace.profileError = result?.optString("reason")?.takeIf { it.isNotEmpty() } ?: "browser-renderer-unavailable"
        lastError = workspace.profileError
        tab.loadState = "error"
        return null
      }
      rh.setProjectionSize(id, size.first, size.second)
      tab.remoteSize = size
      tab.remoteCreated = true
      tab.remoteRetained = true
      tab.appliedViewport = tab.requestedViewport
      workspace.profileError = ""
      return null
    }
    val sessionProfile = workspace.profile
    if (!BrowserHostProfile.supported()) {
      workspace.profileError = "browser-profile-unsupported"
      lastError = workspace.profileError
      tab.loadState = "error"
      return null
    }
    // provider 会话中更新/被移除时，WebView() 构造本身会抛——走既有错误通道如实报，
    // 不让浏览器面板的一次打开把壳侧整个崩掉（与 MainActivity 构造守护同一类故障）。
    val created = try {
      WebView(activity)
    } catch (_: Throwable) {
      workspace.profileError = "webview-provider-unavailable"
      lastError = workspace.profileError
      tab.loadState = "error"
      return null
    }
    // FIRST operation on this WebView: assign and verify its session's nonDefault profile.
    // No settings, JS evaluation, bridge, load or root attachment may precede this boundary.
    try {
      sessionProfile.attach(created)
      workspace.profileError = ""
    } catch (failure: BrowserHostProfile.Failure) {
      workspace.profileError = failure.reason
      lastError = failure.reason
      tab.loadState = "error"
      try { created.destroy() } catch (_: Throwable) { /* Never use the failed view. */ }
      return null
    }
    created.apply {
      id = View.generateViewId()
      visibility = View.GONE
      setBackgroundColor(Color.TRANSPARENT)
      // 隔离 WebView 吃「baseline + isolation」两档：版本敏感设置的真源在 WebViewShim。
      // （settings.apply{} 是既有线序钉：profile attach 必须先于任何 settings 配置。）
      settings.apply {
        WebViewShim.applyBaseline(this)
        WebViewShim.applyIsolation(this)
      }
      // 滚动观察（页面真实滚动位置，不注入任何脚本）：驱动可信面板的控件避让与横屏锁定。
      // 回调一律写**本 tab** 的状态（闭包捕获 tab），绝不写「当前活动页」——否则后台页的
      // 加载/滚动事件会把前台页的状态覆盖掉（多页签下的典型错乱）。
      setOnScrollChangeListener { _, _, y, _, oldY ->
        tab.scrollY = y
        val delta = y - oldY
        if (delta > 0) tab.scrollDirection = 1 else if (delta < 0) tab.scrollDirection = -1
      }
      webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
          if (tab.view !== view) return true
          val raw = request.url.toString()
          val target = sessionProfile.normalize(raw)
          if (target == null) {
            tab.reason = "unsupported-url"
            return true
          }
          // Rebuild main-frame GETs too, so canonical policy and the actual load stay identical.
          if (request.isForMainFrame && request.method == "GET" && target != raw) {
            view.loadUrl(target)
            return true
          }
          return false
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
          handler.cancel()
          if (tab.view !== view) return
          // No certificate bypass, even for ordinary loopback HTTPS.
          tab.loadState = "error"
          tab.reason = "ssl-error-cancelled"
        }

        /** Requests use the captured owning profile, never the currently selected workspace. */
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
          val url = request.url?.toString().orEmpty()
          val reason = sessionProfile.blockedRequestReason(url)
          if (reason == null) return null
          val count = tab.blockedRequests.incrementAndGet()
          // 前若干条进 logcat（稳定 tag，便于现场 `logcat | grep dsh-browser` 定性）；
          // 之后的只计数——攻击者可控的页面可以刷出成千上万条，日志面不能被它撑爆。
          if (count <= BLOCKED_REQUEST_LOG_LIMIT) {
            android.util.Log.w("dsh-browser", "blocked subresource ($reason): $url")
          }
          return WebResourceResponse(
            "text/plain",
            "utf-8",
            403,
            "Blocked",
            emptyMap(),
            ByteArrayInputStream(ByteArray(0)),
          )
        }

        override fun onPageStarted(view: WebView, startedUrl: String, favicon: android.graphics.Bitmap?) {
          if (tab.view !== view) return
          // 内置错误页守卫（0.14.0 设备实锤的真缺陷）：错误页用 loadDataWithBaseURL(null, ...) 载入，
          // 其文档 URL 是 **about:blank**，**不是** data: ——所以只判 data: 的旧守卫会漏掉它：
          // 错误页的 started/finished 事件随即把 loadState 从 error 覆盖成 loaded、把 url 改成
          // about:blank、并清空 lastError，只剩 title 还留着 ERR_*。
          // 后果：模型拿到 {loadState:loaded, url:about:blank, reason:""}，**无法判断页面已失败**。
          // 判据改为「本 tab 正处于内置错误页」：错误页自身及其 about:blank 事件一律不改状态；
          // 只有真正的新导航（http(s)）才清掉错误标记并推进状态。
          if (tab.errorPageUrl != null && !startedUrl.startsWith("http")) return
          if (startedUrl.startsWith("data:")) return
          tab.generation.incrementAndGet()
          synchronized(tab.refs) { tab.refs.clear() }
          tab.errorPageUrl = null
          tab.url = startedUrl
          tab.title = ""
          tab.loadState = "loading"
          tab.reason = ""
        }

        override fun onPageFinished(view: WebView, finishedUrl: String) {
          if (tab.view !== view) return
          // 同 onPageStarted：内置错误页的完成事件不得覆盖 error 态（其 URL 是 about:blank）。
          if (tab.errorPageUrl != null && !finishedUrl.startsWith("http")) return
          if (finishedUrl.startsWith("data:")) return
          tab.url = finishedUrl
          if (tab.loadState == "loading") tab.loadState = "loaded"
          measurePage(view, tab)
        }

        /**
         * 主帧网络类失败 → 浏览器风格错误页（标题 + 主机 + 原因 + ERR_* + 刷新），
         * 在隔离 WebView 内以 data 页呈现；重试链接是绝对 http(s) URL，不依赖任何桥。
         */
        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
          if (tab.view !== view || !request.isForMainFrame) return
          val failing = request.url.toString()
          tab.errorPageUrl = failing
          tab.url = failing
          tab.loadState = "error"
          tab.reason = "load-error:" + error.errorCode
          val html = errorPageHtml(failing, error.errorCode, error.description?.toString() ?: "")
          view.loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
          if (tab.view !== view) return true
          tab.generation.incrementAndGet()
          tab.snapshotGeneration = -1L
          releaseTabScripts(tab)
          tab.reason = if (detail.didCrash()) "renderer-crashed" else "renderer-killed"
          root.removeView(view)
          view.destroy()
          if (tab.view === view) tab.view = null
          synchronized(tab.refs) { tab.refs.clear() }
          return true
        }
      }
      webChromeClient = object : JsConfirmChromeClient(activity) {
        override fun onReceivedTitle(view: WebView, pageTitle: String?) {
          if (tab.view !== view) return
          tab.title = pageTitle ?: ""
        }
      }
    }
    root.addView(created, FrameLayout.LayoutParams(1, 1))
    tab.view = created
    applyIdentityToView(created)
    appliedViewport = requestedViewport
    // 覆盖层在场之后才需要看门狗：它守的是「发布者已经不在场」这件事（见 boundsWatchdog）。
    root.removeCallbacks(boundsWatchdog)
    root.postDelayed(boundsWatchdog, BrowserOverlayPolicy.STAGE_BOUNDS_WATCHDOG_MS)
    applyStageBounds()
    return created
  }

  /** Recalculate the native overlay after either trusted bounds or the root geometry changes. */
  private fun applyStageBounds() {
    val bounds = stageBounds
    val cssWidth = bounds?.viewportWidth ?: 0.0
    val cssHeight = bounds?.viewportHeight ?: 0.0
    if (bounds == null || !bounds.visible || cssWidth <= 0.0 || cssHeight <= 0.0 ||
      bounds.width <= 1.0 || bounds.height <= 1.0 || root.width <= 0 || root.height <= 0 ||
      dshWebView.width <= 0 || dshWebView.height <= 0
    ) {
      // **没有可用舞台 ≠ 页面可以不排版**（0.14.0 模拟器实锤的严重缺陷）。
      //
      // 缺陷形态：侧栏收起时前端把 bounds.visible 置 false，本函数原来直接 return——WebView 保持
      // 上一次的尺寸甚至 GONE，于是**页面自身布局盒变成 0×0**：
      //   document.body.getBoundingClientRect() → width=1100 height=0
      //   window.innerWidth/innerHeight          → 0 / 0
      //   window.visualViewport                  → 0×0
      // 后果不是「画面不好看」，而是**模型侧读页面全线残废**：真实站点（B 站）191 个可交互元素里
      // 绝大多数被 `r.width < 1 || r.height < 1` 判掉，browser_snapshot 只回 1 个节点，
      // browser_click/browser_type 因此无从下手。实测 7 次 snapshot 全部拿不到搜索框。
      //
      // 语义依据（用户口径）：UI 是给用户看的，**AI 的工作面必须独立于 UI 是否可见**。
      // 人把侧栏收起来，不该让 AI 的浏览器瞎掉。
      //
      // 修法：舞台不可见时，仍按**上一次已知的舞台尺寸**（或该档位 CSS 视口）给 WebView 一个
      // 非退化的排版尺寸，只把「绘制」关掉（INVISIBLE）——页面继续有真实布局盒，原生层不再覆盖 UI。
      stageVisible = false
      layoutDetached()
      applyVisibility()
      return
    }
    val scaleX = dshWebView.width.toDouble() / cssWidth
    val scaleY = dshWebView.height.toDouble() / cssHeight
    val left = (bounds.left * scaleX).toInt().coerceIn(0, (root.width - 1).coerceAtLeast(0))
    val top = (bounds.top * scaleY).toInt().coerceIn(0, (root.height - 1).coerceAtLeast(0))
    val stageWidth = (bounds.width * scaleX).toInt().coerceIn(1, (root.width - left).coerceAtLeast(1))
    val stageHeight = (bounds.height * scaleY).toInt().coerceIn(1, (root.height - top).coerceAtLeast(1))
    val desired = requestedViewport
    // 分辨率预设 = CSS 视口（SPEC §1.2）：通过覆盖隔离 WebView 的 density 只缩放一次。
    //   fitScale     = min(stageW/(cssW*baseDensity), stageH/(cssH*baseDensity), 1)
    //   视口脚本注入 `width=<cssW>`（document-start），WebView 自动把该宽度适配到物理宽
    //   k = min(stageW/cssW, stageH/cssH, baseDensity)（每 CSS px 物理像素数，封顶原生 density）
    //   物理矩形 = cssW*k × cssH*k（居中 letterbox，不拉伸）
    //   ⇒ window.innerWidth == cssW、window.innerHeight == cssH、dpr == k
    // 分辨率变化由调用方注入脚本后重载；舞台变化只改 k/居中，不重载、不重建。
    val baseDensity = dshWebView.resources.displayMetrics.density.coerceAtLeast(0.5f)
    val pageCssWidth = desired?.width?.toDouble() ?: stageWidth.toDouble()
    val pageCssHeight = desired?.height?.toDouble() ?: stageHeight.toDouble()
    val factor = if (desired == null) 1.0 else minOf(
      stageWidth.toDouble() / pageCssWidth,
      stageHeight.toDouble() / pageCssHeight,
      baseDensity.toDouble(),
    ).coerceAtLeast(0.05)
    val width = if (desired == null) stageWidth else Math.round(pageCssWidth * factor).toInt()
    val height = if (desired == null) stageHeight else Math.round(pageCssHeight * factor).toInt()
    val positionedLeft = left + (stageWidth - width) / 2
    val positionedTop = top + (stageHeight - height) / 2
    // 记下这块「用户刚见过」的舞台尺寸，供收起态排版兜底（见 lastStageSize 说明）。
    lastStageSize = width.coerceAtLeast(1) to height.coerceAtLeast(1)
    val existing = view?.layoutParams as? FrameLayout.LayoutParams
    if (existing == null || existing.width != width || existing.height != height ||
      existing.leftMargin != positionedLeft || existing.topMargin != positionedTop
    ) {
      view?.layoutParams = FrameLayout.LayoutParams(width.coerceAtLeast(1), height.coerceAtLeast(1)).apply {
        leftMargin = positionedLeft
        topMargin = positionedTop
      }
    }
    val rh = remote
    val tab = activeTab()
    val remoteId = tab?.remoteId
    if (rh != null && tab != null && tab.remoteCreated && remoteId != null) {
      rh.layoutTab(remoteId, root, dshWebView, FrameLayout.LayoutParams(width, height).apply {
        leftMargin = positionedLeft
        topMargin = positionedTop
      })
      resizeRemoteTab(tab, width, height)
    }
    stageVisible = true
    applyVisibility()
    // A repeated live lease can be the only signal after a renderer/surface stops drawing.
    // Invalidate the visible native surface without forcing a layout pass on every renewal.
    if (stageVisible) view?.invalidate()
  }

  /**
   * tier-2 页面视口实测：与 [measurePage] 同口径（innerWidth/innerHeight/dpr），经远端
   * evaluateJs 回执。远端 onPageFinished 事件里那次实测可能与视口脚本的重排竞争（读到
   * 旧布局，2026-10-24 实测 1043x420 vs 390x845），故事件落账后再补测。重布局的视口补测
   * 在渲染进程内执行。只回填仍登记在册的同一个 tab，重建/关闭后的迟到回执作废。
   */
  private fun measureRemotePage(tab: Tab, settleChase: Int = 2) {
    if (tab.view != null) return
    traceOpen("host.measure.begin", tab.remoteId.orEmpty())
    evaluateOnTab(tab, "(function(){return JSON.stringify({w:window.innerWidth||0,h:window.innerHeight||0,dpr:window.devicePixelRatio||0})})()") { raw ->
      if (workspaces[tab.owner.sessionKey] !== tab.owner || tab.owner.tabs[tab.id] !== tab) return@evaluateOnTab
      val value = decodeJsObject(raw)
      if (value != null) {
        tab.pageWidth = value.optInt("w", tab.pageWidth)
        tab.pageHeight = value.optInt("h", tab.pageHeight)
        tab.pageDevicePixelRatio = value.optDouble("dpr", tab.pageDevicePixelRatio)
      }
      // 视口脚本重排可能晚于本次探测（实测 776x1680 → 稳态 390x845）：有界追测直到稳定。
      if (settleChase > 0) main.postDelayed({
        if (tabOrNull(tab.id) === tab && tab.view == null) measureRemotePage(tab, settleChase - 1)
      }, 600)
    }
    traceOpen("host.measure.posted", tab.remoteId.orEmpty())
  }

  /** 读取页面自报视口（诊断 + 设备断言）；失败保留上一次值。 */
  private fun measurePage(browser: WebView, tab: Tab) {
    val measuredGeneration = tab.generation.get()
    browser.evaluateJavascript(
      "(function(){return JSON.stringify({w:window.innerWidth||0,h:window.innerHeight||0,dpr:window.devicePixelRatio||0})})()",
    ) { raw ->
      if (tab.view !== browser || tab.generation.get() != measuredGeneration) return@evaluateJavascript
      val value = decodeJsObject(raw) ?: return@evaluateJavascript
      tab.pageWidth = value.optInt("w", tab.pageWidth)
      tab.pageHeight = value.optInt("h", tab.pageHeight)
      tab.pageDevicePixelRatio = value.optDouble("dpr", tab.pageDevicePixelRatio)
    }
  }

  /**
   * 原生覆盖层可见性：**只看当前工作台自己的意愿与舞台是否在场**。
   *
   * 原先还有一条 foreignViewer 判定（「呈现面会话 ≠ 归属会话就不显示」）——那是归属锁的配套，
   * 随按会话隔离一并移除：现在切到哪个会话就显示哪个会话的工作台，别的会话的页面根本不在场上。
   */
  private fun applyVisibility() {
    // **关键**：必须遍历**全部工作台**，把非当前会话的页面一律 GONE。
    // 只处理当前工作台的 `view` 是不够的——别的会话的 WebView 仍然 attach 在 root 上且可见，
    // 那正是用户要求消除的「跨对话互相看见」。切到哪个会话，就只有那个会话的页面在场。
    val current = currentWorkspace
    val now = SystemClock.uptimeMillis()
    for (workspace in workspaces.values) {
      // 判据 = 当前位置 ∧ 调用方意愿 ∧ 最近一次舞台判定 ∧ **发布者仍在场**（保鲜期）。
      // 前三项都是粘滞记忆态，只有第四项能把「组件已经卸载、没人再来下推」这件事反映出来；
      // 缺了它就会出现没有任何 UI 所有者、用户收起侧栏也撤不掉的幽灵覆盖层（用户实报）。
      val visible = BrowserOverlayPolicy.visible(
        isCurrent = workspace === current,
        requestedVisible = workspace.requestedVisible,
        stageVisible = workspace.stageVisible,
        boundsAgeMs = BrowserOverlayPolicy.boundsAge(workspace.boundsAt, now),
        ttlMs = BrowserOverlayPolicy.STAGE_BOUNDS_TTL_MS,
      )
      for (tab in workspace.tabs.values) {
        // **INVISIBLE 而不是 GONE**（0.14.0 模拟器实锤）：
        // GONE 的 View 不参与布局 → WebView 内页面拿不到布局盒（innerWidth/innerHeight = 0），
        // 模型侧的 snapshot/click/type 全部失效；INVISIBLE **保留布局**、只是不绘制。
        // 两者对用户的观感完全一致（都不会盖在聊天界面上），但对 AI 的可读性是「全有 vs 全无」。
        tab.view?.visibility = if (visible && tab.id == workspace.activeTabId) View.VISIBLE else View.INVISIBLE
      }
    }
    val rh = remote ?: return
    // tier-2：可见性 = 挂载哪个 tab 的投影包 + 输入焦点归属；SurfaceView 自身 INVISIBLE 即不打洞。
    val currentWs = currentWorkspace
    var visibleTab: Tab? = null
    if (currentWs != null) {
      val visibleNow = BrowserOverlayPolicy.visible(
        isCurrent = true,
        requestedVisible = currentWs.requestedVisible,
        stageVisible = currentWs.stageVisible,
        boundsAgeMs = BrowserOverlayPolicy.boundsAge(currentWs.boundsAt, now),
        ttlMs = BrowserOverlayPolicy.STAGE_BOUNDS_TTL_MS,
      )
      if (visibleNow) visibleTab = currentWs.activeTabId?.let { currentWs.tabs[it] }
    }
    if (visibleTab != null && surfaceReady(visibleTab)) {
      val rid = remoteTabId(visibleTab.owner, visibleTab)
      rh.showTab(rid)
    } else {
      rh.hideSurface()
    }
  }

  /**
   * 保鲜看门狗：记忆态说自己可见、但保鲜期内没有任何新下推时，**立刻停画**。
   *
   * 为什么必须是个"主动"的定时器：`applyVisibility()` 只在有事件时被调用，而"发布者消失"
   * 本身不产生任何事件（组件卸载、工具进程被回收、页面崩掉、别的会话抢走当前工作台……）。
   * 没有这个看门狗，粘滞的 `stageVisible` 可以永久把 WebView 留在屏幕上——
   * 那正是用户 2026-09-19 实报「收起侧边栏浏览器不卸载」的存活条件。
   *
   * 代价：每 [BrowserOverlayPolicy.STAGE_BOUNDS_WATCHDOG_MS] 一次主线程空转（绝大多数拍
   * `stageVisible` 为 false 或保鲜期内，直接跳过），相比"永久盖住聊天界面"可以忽略。
   */
  private val boundsWatchdog = object : Runnable {
    override fun run() {
      val workspace = currentWorkspace
      if (workspace != null) {
        val age = BrowserOverlayPolicy.boundsAge(workspace.boundsAt, SystemClock.uptimeMillis())
        if (BrowserOverlayPolicy.shouldDropStaleStage(
            stageVisible = workspace.stageVisible,
            boundsAgeMs = age,
            ttlMs = BrowserOverlayPolicy.STAGE_BOUNDS_TTL_MS,
          )
        ) {
          // 停画但**保留排版**：AI 的工作面独立于 UI 是否可见（0.14.0 既有口径）。
          workspace.stageVisible = false
          applyVisibility()
        }
      }
      // 审查 N-2：没有工作台（或没有可见工作台）时不再自续 —— 看门狗守的是「发布者已不在场」，
      // 而「一个页面都没有」不产生任何停画决策；继续每 500ms 唤醒主线程只是纯开销。
      val stillNeeded = workspaces.values.any { it.stageVisible || it.requestedVisible }
      if (stillNeeded) root.postDelayed(this, BrowserOverlayPolicy.STAGE_BOUNDS_WATCHDOG_MS)
    }
  }

  /**
   * 舞台不可见时给当前工作台的 WebView 一个**非退化的排版尺寸**，保证页面布局盒真实存在。
   *
   * 尺寸取值优先级：① 上一次已知的舞台尺寸（用户刚见过的那块，最贴合其预期）；
   * ② 该会话请求的分辨率档（若设过）；③ 兜底用原生 WebView 自身的可用宽高。
   * 这是「后台工作面」的物理矩形，与「可见舞台」解耦——它不进 UI，也不参与点击坐标换算
   * （后者始终由阶段 bounds 下推的真实舞台决定）。
   */
  private fun layoutDetached() {
    val browser = view
    // 尺寸优先级（越靠前越贴合「用户/AI 预期的那块画布」）：
    //   ① 用户刚见过的舞台尺寸；② 显式请求的分辨率档（browser_set_viewport 的物理像素）；
    //   ③ 主 UI WebView 的可用尺寸（= 手机可用视口，最合理的通用兜底）；④ 640x960 常量兜底。
    //
    // **为什么必须有兜底**（0.14.0 模拟器实锤的 P0）：WebView 建页时是按
    // `root.addView(created, FrameLayout.LayoutParams(1, 1))` 挂上去的，只有
    // `applyStageBounds()` 走到「舞台可见」那一支才会被改成真实矩形。模型在**用户侧栏收起**时
    // 调 browser_open（这是常态——AI 干活时人未必看着），舞台永远不可见 → 页面停在 1×1 →
    // `window.innerWidth/innerHeight = 0`、`document.documentElement` 矩形 0×0，
    // 于是真实站点里 `getBoundingClientRect()` 全为 0，browser_snapshot 只回 1 个节点，
    // browser_click/type 无从下手。实测 B 站页面 191 个可交互元素全部被 `r.width < 1` 判掉。
    val preset = requestedViewport
    val stage = lastStageSize
    val uiW = dshWebView.width.coerceAtLeast(1)
    val uiH = dshWebView.height.coerceAtLeast(1)
    val w = (stage?.first ?: preset?.width ?: uiW.coerceAtLeast(320)).coerceAtLeast(1)
    val h = (stage?.second ?: preset?.height ?: uiH.coerceAtLeast(480)).coerceAtLeast(1)
    if (remote != null) {
      activeTab()?.let { resizeRemoteTab(it, w, h) }
      return
    }
    if (browser == null) return
    val lp = browser.layoutParams as? FrameLayout.LayoutParams
    if (lp != null && lp.width == w && lp.height == h) return
    browser.layoutParams = FrameLayout.LayoutParams(w, h)
  }

  private fun resizeRemoteTab(tab: Tab, width: Int, height: Int) {
    val id = tab.remoteId ?: return
    if (!tab.remoteCreated || tab.remoteSize == (width to height)) return
    val renderer = remote ?: return
    val api = renderer.renderer ?: return
    if (runCatching { api.relayout(id, width, height) }.isSuccess) {
      tab.remoteSize = width to height
      traceOpen("host.relayout.sent", "$id ${width}x$height")
    }
  }

  private fun status(): JSONObject {
    val density = dshWebView.resources.displayMetrics.density.coerceAtLeast(0.5f)
    val workspace = currentWorkspace
    val isolationTier = isolation.tier()
    val status = browserStatus(workspace)
    return JSONObject()
      // ok/available 只回答「浏览器能不能用」；隔离是另一个事实（isolationAvailable）。
      .put("ok", status.browserAvailable)
      .put("available", status.browserAvailable)
      .put("browserAvailable", status.browserAvailable)
      .put("isolationAvailable", status.isolationAvailable)
      .put("statusLevel", status.level.wire)
      .put("isolationTier", isolationTier.wire)
      .put("profileAvailable", status.profileEstablished)
      .put("profileReason", status.profileReason)
      .put("session", workspace?.sessionKey ?: "")
      .put("multiProfileSupported", BrowserHostProfile.supported())
      // #1575：tier-2 下 remote != null 恒成立 ⇒ profileEstablished=true，但 PROCESS_SUFFIX 隔离的是
      // 「浏览器 vs 引擎」，不是「会话 vs 会话」（全 app 共享一个浏览器档案）。旧实现在这里一律报
      // isolated，于是会话 B 的 browser_open 带着会话 A 的 cookie，browser_state 却对 B 回 isolated。
      .put("profileIsolation", profileIsolationOf(isolationTier, status))
      .put("profileName", workspace?.profile?.takeIf { it.isAssigned }?.name ?: if (remote != null) BrowserProcessService.SUFFIX else "")
      .put("jsDiscardCount", jsDiscardCount)
      .put("lastJsDiscardReason", lastJsDiscardReason)
      .put("created", view != null || activeTab()?.remoteCreated == true)
      .put("visible", view?.visibility == View.VISIBLE || (view == null && remote?.isShowing(activeTab()?.remoteId) == true))
      .put("url", url)
      .put("title", title)
      .put("loadState", loadState)
      .put("pageGeneration", generation.get())
      .put("canGoBack", activeTab()?.let { if (it.view != null) it.view!!.canGoBack() else it.remoteCanGoBack } == true)
      .put("canGoForward", activeTab()?.let { if (it.view != null) it.view!!.canGoForward() else it.remoteCanGoForward } == true)
      .put("identityId", identityId)
      // 会话标识改为「当前工作台的会话」：每个会话各有自己的页面与代次，不再是全局归属。
      .put("ownerSessionId", workspace?.sessionKey ?: "")
      .put("scrollY", scrollY)
      .put("scrollDirection", scrollDirection)
      .put("atTop", scrollY <= 0)
      .put("viewportId", requestedViewport?.id ?: "device")
      .put("viewportWidth", requestedViewport?.width ?: (dshWebView.width / density).toInt())
      .put("viewportHeight", requestedViewport?.height ?: (dshWebView.height / density).toInt())
      .put("pageWidth", pageWidth)
      .put("pageHeight", pageHeight)
      .put("pageDevicePixelRatio", pageDevicePixelRatio)
      .put("tabId", activeTabId ?: "")
      .put("tabs", tabSummaries())
      .put("tabCount", tabs.size)
      // 请求级过滤计数（审查 S-4）：非 0 表示本页有子资源被拒（模型/面板据此知道「页面少了东西」）。
      .put("blockedRequests", activeTab()?.blockedRequests?.get() ?: 0)
      .put("serviceWorkerBlockedRequests", workspace?.profile?.serviceWorkerBlockedRequests?.get() ?: 0)
      // 隔离原因只留在 profileReason；只有浏览器本体故障才进 reason（不被降级提示污染）。
      .put("reason", activeTab()?.reason?.takeIf { it.isNotEmpty() } ?: status.reason)
  }

  private fun rejected(reason: String): String = status().put("ok", false).put("reason", reason).toString()

  private fun unavailable(reason: String): String = JSONObject()
    .put("ok", false)
    .put("available", false)
    .put("browserAvailable", false)
    .put("isolationAvailable", false)
    .put("statusLevel", BrowserStatusLevel.ERROR.wire)
    .put("created", false)
    .put("visible", false)
    .put("url", "about:blank")
    .put("title", "")
    .put("pageGeneration", generation.get())
    .put("canGoBack", false)
    .put("canGoForward", false)
    .put("reason", reason)
    .toString()

  /** Isolation is established before this helper can admit any address. */
  private fun normalizeUrl(raw: String?): String? = currentWorkspace?.let { normalizeForWorkspace(it, raw) }

  /** 浏览器风格错误页（无脚本、无桥；重试链接为绝对 http(s) URL）。真源在 BrowserTabResources。 */
  private fun errorPageHtml(failedUrl: String, code: Int, description: String): String =
    BrowserTabResources.errorPageHtml(failedUrl, code, description)

  // ── capability + navigation ops ───────────────────────────────────────────

  private fun caps(): JSONObject {
    val versionText = WebViewShim.providerVersionName()
    val chromiumVersion = WebViewShim.chromiumVersionFromUserAgent(dshWebView.settings.userAgentString.orEmpty())
    val major = WebViewShim.majorOf(chromiumVersion).takeIf { it > 0 } ?: -1
    val metrics = dshWebView.resources.displayMetrics
    val documentStart = WebViewShim.supports(WebViewFeature.DOCUMENT_START_SCRIPT)
    val uaCh = WebViewShim.supports(WebViewFeature.USER_AGENT_METADATA)
    val multiProfile = BrowserHostProfile.supported()
    val isolationTier = isolation.tier()
    val status = browserStatus()
    return JSONObject()
      .put("ok", status.browserAvailable)
      .put("available", status.browserAvailable)
      .put("browserAvailable", status.browserAvailable)
      .put("isolationAvailable", status.isolationAvailable)
      .put("statusLevel", status.level.wire)
      .put("isolationTier", isolationTier.wire)
      .put("multiProfileSupported", multiProfile)
      .put("profileAvailable", status.profileEstablished)
      .put("profileReason", status.profileReason)
      // #1575：caps 与 status 共用同一判据（同一份 profileIsolationOf），否则两处口径又会漂移。
      .put("profileIsolation", profileIsolationOf(isolationTier, status))
      .put("profileIsolationRequired", true)
      .put("defaultProfileFallback", false)
      .put("completeBrowsingDataClearAvailable", false)
      .put("reason", status.reason)
      .put("webviewMajor", major)
      .put("webviewVersion", versionText)
      .put("uaChAvailable", uaCh)
      .put("androidxWebkitCompiled", true)
      .put("androidxWebkitAvailable", documentStart || uaCh)
      .put("documentStartScript", documentStart)
      .put("densityOverrideSupported", false)
      .put("screenWidth", metrics.widthPixels)
      .put("screenHeight", metrics.heightPixels)
      .put("densityDpi", metrics.densityDpi)
      .put("rendererProcesses", if (remote?.ready == true) 1 else 0)
      .put("browserWebViewAvailable", status.browserAvailable)
      .put("cdpEnabled", false)
      .put("viewportId", requestedViewport?.id ?: "device")
      .put("surface", "browser")
  }

  /** Validate all private open options before creating/configuring a tab or loading any URL. */
  private fun openConfigProblem(args: JSONObject): String? {
    if (args.has("viewportConfig")) {
      val config = args.optJSONObject("viewportConfig") ?: return "invalid-viewport"
      val preset = config.opt("preset") as? String ?: return "invalid-viewport"
      if (preset.isBlank() || preset.length > 48) return "invalid-viewport"
      val width = (config.opt("width") as? Number)?.toDouble() ?: return "invalid-viewport"
      val height = (config.opt("height") as? Number)?.toDouble() ?: return "invalid-viewport"
      if (!width.isFinite() || !height.isFinite() || width != width.toInt().toDouble() || height != height.toInt().toDouble()) return "invalid-viewport"
      if (preset != "device" && (width.toInt() !in 240..3840 || height.toInt() !in 240..3840)) {
        return "invalid-viewport"
      }
    }
    if (args.has("identityConfig")) {
      val config = args.optJSONObject("identityConfig") ?: return "invalid-identity"
      val profile = config.opt("profile") as? String ?: return "invalid-identity"
      if (profile !in setOf("android-real", "linux-desktop", "windows-desktop")) return "invalid-identity"
      if (config.has("ua") && (config.opt("ua") !is String || config.optString("ua").length > 512)) return "invalid-identity"
    }
    return null
  }

  private fun navigateOp(args: JSONObject, captured: ControlTarget): JSONObject {
    openConfigProblem(args)?.let { return targetFailure(captured, it) }
    val raw = args.optString("url", "")
    if (!validPageAddress(raw)) return targetFailure(captured, "unsupported-url")
    return withRendererRequest(true, { targetFailure(captured, "browser-renderer-unavailable") }) {
      openControlPage(args, raw, captured)
    }
  }

  private fun validPageAddress(raw: String?): Boolean = raw != null && raw.length <= 16_384 &&
    BrowserHostNavigationPolicy.normalize(raw, isolatedProfile = true, allowAnonymousEngineAccess = allowAnonymousEngineAccess) != null

  private fun openControlPage(args: JSONObject, raw: String, captured: ControlTarget): JSONObject {
    val requestedTabId = args.optString("tabId", "").takeIf { it.isNotBlank() }
    val wantsNewTab = args.optBoolean("newTab", false)
    var navigationTarget: ControlTarget? = null
    val started = controlOnMain(captured) {
      val workspace = captured.workspace
      // issue #1318：同 URL 的新开请求先按 workspace 口径规范化再查存活标签，命中就复用。
      // 判定逻辑在 BrowserTabReuse（纯函数，JVM 单测钉住两个方向）；这里只负责接线。
      val reusable = BrowserTabReuse.reusableTabId(
        wantsNewTab = wantsNewTab,
        requestedTabId = requestedTabId,
        targetUrl = raw.takeIf { it.isNotBlank() }?.let { BrowserHostNavigationPolicy.normalize(
          it, isolatedProfile = true, allowAnonymousEngineAccess = allowAnonymousEngineAccess,
        ) },
        existingTabs = tabs.values.map { it.id to it.url },
      )
      if (reusable != null) {
        activeTabId = reusable
        workspace.modelTabId = reusable
        navigationTarget = ControlTarget(workspace, ensureTab(reusable))
      }
      val newTab = reusable == null && ((wantsNewTab && requestedTabId == null) ||
        (requestedTabId != null && !tabs.containsKey(requestedTabId)))
      if (newTab && tabs.size >= MAX_TABS) {
        return@controlOnMain targetFailure(captured, "tab-limit")
          .put("guidance", "同时打开的页面已达上限（$MAX_TABS）；先 browser_close_tab 关掉不再需要的页。")
          .put("tabs", tabSummaries())
      }
      val tab = if (wantsNewTab && requestedTabId == null) {
        var candidate: String
        do { candidate = "tab-" + nextTabSeq++ } while (tabs.containsKey(candidate))
        ensureTab(candidate)
      } else ensureTab(requestedTabId)
      activeTabId = tab.id
      navigationTarget = ControlTarget(workspace, tab)
      val cold = tab.view == null
      val viewport = args.optJSONObject("viewportConfig")
      val identity = args.optJSONObject("identityConfig")
      val nextViewport = if (viewport == null) tab.requestedViewport else {
        val preset = viewport.optString("preset")
        if (preset == "device") null else RequestedViewport(preset, viewport.optInt("width"), viewport.optInt("height"))
      }
      val nextIdentity = identity?.optString("profile") ?: tab.identityId
      val nextUa = if (identity == null) tab.identityUa else identityUaFor(nextIdentity, identity.optString("ua", ""))
      val reconfigure = nextViewport != tab.requestedViewport || nextIdentity != tab.identityId || nextUa != tab.identityUa
      tab.requestedViewport = nextViewport
      tab.identityId = nextIdentity
      tab.identityUa = nextUa
      // Rebuild at most once. Never replay the previous URL/form before the requested navigation.
      if (reconfigure && surfaceReady(tab)) recycleView(reloadPreviousUrl = false)
      var before = 0L
      val problem = navigateSurface(tab, raw) { normalized ->
        workspace.modelTabId = tab.id
        invalidateNavigation(tab)
        tab.url = normalized
        before = tab.generation.get()
      }
      if (problem != null) return@controlOnMain status().put("ok", false).put("reason", problem)
      JSONObject().put("__go", true).put("__before", before).put("__cold", cold)
    }
    if (!started.optBoolean("__go", false)) return started
    val target = navigationTarget ?: return controlTimeout()
    val tab = target.tab ?: return targetFailure(target, "tab-not-found")
    // Only captured atomic generation is read off-main; callbacks/status use this same Session/tab.
    awaitNavigation(tab, started.optLong("__before", 0L), if (started.optBoolean("__cold", false)) 10_000L else 2_500L)
    return controlOnMain(target) { status() }
  }

  /**
   * 等一次导航「开始」（页代次前进），供 browser_open 返回**导航后**的状态。
   *
   * 为什么必须有：loadUrl() 立即返回，而 onPageStarted/onPageFinished 是异步回调——紧接着调
   * status() 读到的还是上一页（新页则是 about:blank + 代次 0）。设备实测：模型因此以为
   * 「导航还没完成」，甚至去猜「工具默认先开空白页」（Agent 原话），可能触发重复导航。
   *
   * 只等「代次前进」，**不等整页加载完**：慢站点不应拖住控制队列；常规上限 2.5s、冷启动新页 10s，
   * 如实返回（loadState 仍为 loading，模型可自行决定要不要继续 browser_wait）。
   */
  private fun awaitNavigation(tab: Tab, before: Long, budgetMs: Long = 2_500L) {
    val deadline = SystemClock.elapsedRealtime() + budgetMs
    while (SystemClock.elapsedRealtime() < deadline) {
      if (tab.generation.get() > before) return
      try { Thread.sleep(40) } catch (_: InterruptedException) { return }
    }
  }

  private fun viewportOp(args: JSONObject, target: ControlTarget): JSONObject {
    val route = args.optString("route", "S2")
    val preset = args.optString("preset", "").take(48)
    if (preset == "device") {
      return controlOnMain(target) {
        val tab = ensureTab(null)
        target.workspace.modelTabId = tab.id
        val changed = requestedViewport != null
        requestedViewport = null
        if (changed && surfaceReady(activeTab())) recycleView() else applyStageBounds()
        status().put("route", route).put("width", 0).put("height", 0)
      }
    }
    val width = args.optInt("width", 0)
    val height = args.optInt("height", 0)
    if (width !in 240..3840 || height !in 240..3840) {
      return JSONObject().put("ok", false).put("reason", "invalid-viewport")
    }
    val id = preset.ifBlank { "$width x $height" }
    return controlOnMain(target) {
      val tab = ensureTab(null)
      target.workspace.modelTabId = tab.id
      val next = RequestedViewport(id, width, height)
      val changed = next != appliedViewport
      requestedViewport = next
      if (changed && view != null) recycleView() else applyStageBounds()
      status().put("route", route).put("width", width).put("height", height)
    }
  }

  private fun identityOp(args: JSONObject, target: ControlTarget): JSONObject = controlOnMain(target) {
    identityApply(args).also { if (it.optBoolean("ok")) target.workspace.modelTabId = activeTabId }
  }

  /** Apply one identity profile; shared by the control op and the trusted panel's PC/mobile toggle. */
  fun identity(raw: String): String = onMain {
    try {
      val args = JSONObject(raw)
      withUiTarget(args) { identityApply(args) }.toString()
    } catch (_: Throwable) { rejected("invalid-identity") }
  } ?: unavailable("main-thread-timeout")

  private fun identityApply(args: JSONObject): JSONObject {
    ensureTab(null)
    val profile = args.optString("profile", "android-real").take(32)
    val ua = args.optString("ua", "").take(512)
    // 身份/视口记在目标 tab，仍支持先设身份再建 WebView；不能串到其它 tab/Session。
    //
    // 缺陷形态（用户 2026-09-17 实报）：`browser_open { identity: "linux-desktop" }` 恒失败
    // `browser-not-created`。真因是这里的 `view ?:` 前置守卫——它排在状态赋值**之前**，
    // 于是「还没有页面」时不但不重建，连身份都没记下；而 browser_open 的正常流程恰恰是
    // **先设身份/视口、再开页**，第一个人用这个参数必然撞上。
    //
    // 正确语义：没有页面时**先记下状态**（建页时由 ensureViewFor → applyIdentityToView 与
    // requestedViewport 统一应用），只有「需要重建现有页面」时才要求 view 在场。
    // 这样既修好首个调用的失败，也避免「先建页再设身份」带来的多余重载。
    // PC / 手机切换 = 身份 + 该模式记忆分辨率 + 一次重载（SPEC §1.2）。
    val width = args.optInt("width", 0)
    val height = args.optInt("height", 0)
    val preset = args.optString("preset", "").take(48)
    if (width in 240..3840 && height in 240..3840) {
      requestedViewport = RequestedViewport(preset.ifBlank { "$width x $height" }, width, height)
    } else if (preset == "device") {
      requestedViewport = null
    }
    val nextUa = identityUaFor(profile, ua)
    val changed = profile != identityId || nextUa != identityUa || requestedViewport != appliedViewport
    identityId = profile
    identityUa = nextUa
    if (activeTab()?.let { surfaceReady(it) } != true) {
      // 页面尚未建立：状态已记下，建页时按此应用（不报错、不假装已应用脚本）。
      return identityResult(profile, false, false)
    }
    if (changed) {
      // document-start 脚本只在新建 WebView 时注册（当前实现无法可靠替换），故重建一次。
      recycleView()
    } else {
      applyStageBounds()
    }
    if (!currentWorkspace?.profileError.isNullOrEmpty()) return status().put("ok", false)
    val reloaded = url != "about:blank"
    return identityResult(profile, identityScriptHandler != null || (remote != null && activeTab()?.remoteCreated == true), reloaded)
  }

  private fun identityUaFor(profile: String, ua: String): String = if (profile == "android-real") "" else ua.ifBlank {
    WebSettings.getDefaultUserAgent(activity)
      .replace(Regex("\\(Linux; Android[^)]*\\)"),
        if (profile == "windows-desktop") "(Windows NT 10.0; Win64; x64)" else "(X11; Linux x86_64)")
      .replace("; wv", "").replace(" Version/4.0", "").replace(" Mobile", "")
  }

  private fun identityResult(profile: String, scriptApplied: Boolean, reloaded: Boolean): JSONObject {
    val uaChApplied = activeTab()?.uaChApplied == true && profile != "android-real"
    return JSONObject().put("ok", true).put("profile", profile).put("applied", true)
      .put("uaChApplied", uaChApplied).put("scriptApplied", scriptApplied)
      .put("viewportId", requestedViewport?.id ?: "device").put("reloaded", reloaded)
      .put("degraded", if (uaChApplied) "" else
        "ua-ch-unavailable：本机 WebView 不支持 UA-CH 覆写；已应用 UA 串 + document-start 身份脚本（platform/触摸/屏幕，指纹可检出）。")
  }

  /** 组合 document-start 注入：视口宽度（预设生效时）+ 桌面身份覆盖；安卓档/无预设时对应段为空。 */
  private fun releaseTabScripts(tab: Tab) {
    tab.docStartHandlers.forEach { try { it.remove() } catch (_: Throwable) { /* View may already be gone. */ } }
    tab.docStartHandlers.clear()
    tab.identityScriptHandler = null
  }

  private fun applyDocumentStartScript(browser: WebView) {
    activeTab()?.let { releaseTabScripts(it) }
    if (!WebViewShim.supports(WebViewFeature.DOCUMENT_START_SCRIPT)) return
    val preset = requestedViewport
    if (preset != null) addDocStart(browser, BrowserTabResources.viewportScript(preset.width))
    if (identityId != "android-real") identityScriptHandler = addDocStart(browser,
      BrowserTabResources.IDENTITY_JS.replace("Linux x86_64", if (identityId == "windows-desktop") "Win32" else "Linux x86_64"))
  }

  private fun addDocStart(browser: WebView, script: String): ScriptHandler? = try {
    WebViewCompat.addDocumentStartJavaScript(browser, script, setOf("*")).also { docStartHandlers.add(it) }
  } catch (_: Throwable) {
    null
  }

  /**
   * 销毁并按当前预设/身份重建隔离 WebView 后重放 URL。
   * document-start 脚本无法可靠替换（旧脚本会继续生效），故视口或身份变化一律重建。
   */
  private fun recycleView(reloadPreviousUrl: Boolean = true) {
    val rh = remote
    if (rh != null) {
      // tier-2：recycle = 销毁远端页 → 按新身份/视口重建 → 重放 URL（doc-start 脚本不可替换）。
      val tab = activeTab() ?: return
      val reloadTarget = url.takeIf { reloadPreviousUrl && it != "about:blank" }
      forgetRemoteTab(tab)?.let { id -> runCatching { rh.renderer?.destroyTab(id) } }
      tab.generation.incrementAndGet()
      tab.snapshotGeneration = -1L
      synchronized(tab.refs) { tab.refs.clear() }
      tab.loadState = "idle"
      ensureViewFor(tab)
      if (tab.remoteCreated) applyStageBounds()
      if (reloadTarget != null && requireWorkspace().profileError.isEmpty()) {
        normalizeUrl(reloadTarget)?.let { loadInto(tab, it) }
      }
      applyVisibility()
      return
    }
    val browser = view ?: return
    val reloadTarget = url.takeIf { reloadPreviousUrl && it != "about:blank" }
    recycling = true
    try {
      // 重建当前**活动**标签页自己的 WebView；其它页不受影响（多页签）。
      val tab = activeTab()
      tab?.let { releaseTabScripts(it) }
      root.removeView(browser)
      browser.destroy()
      tab?.view = null
      tab?.let {
        synchronized(it.refs) { it.refs.clear() }
        it.snapshotGeneration = -1L
        it.generation.incrementAndGet()
        it.loadState = "idle"
        val next = ensureViewFor(it)
        if (next != null && reloadTarget != null) normalizeUrl(reloadTarget)?.let { next.loadUrl(it) }
      }
    } finally {
      recycling = false
    }
    applyVisibility()
  }

  /** 把当前身份（UA 串 / UA-CH / document-start 脚本）套用到指定 WebView，供每次创建与切换复用。 */
  private fun applyIdentityToView(browser: WebView) {
    browser.settings.userAgentString = if (identityId == "android-real" || identityUa.isBlank()) null else identityUa
    activeTab()?.uaChApplied = BrowserTabResources.applyUserAgentMetadata(browser.settings, identityId)
    applyDocumentStartScript(browser)
  }

  // ── 多页签 ops（0.14.0：AI 用工具直接管多网页，UI 只是给人看的视图）────────

  /** 列出全部标签页 + 当前活动页。 */
  private fun listTabsOp(): JSONObject = JSONObject()
    .put("ok", true)
    .put("tabs", tabSummaries())
    .put("activeTabId", activeTabId ?: "")
    .put("tabCount", tabs.size)

  /** 切换活动标签页（不新建、不销毁）。 */
  private fun followTabOp(args: JSONObject): JSONObject {
    val id = args.optString("tabId", "")
    val tab = tabOrNull(id)
      ?: return JSONObject().put("ok", false).put("reason", "tab-not-found")
        .put("tabId", id)
        .put("tabs", tabSummaries())
    activeTabId = tab.id
    applyStageBounds()
    applyVisibility()
    return JSONObject().put("ok", true)
      .put("activeTabId", tab.id)
      .put("url", tab.url)
      .put("tabs", tabSummaries())
  }

  /**
   * 关闭指定标签页并同步销毁它的 WebView（一个 tab 一个 renderer —— 不关就是不销毁，
   * 这是「多页共存」与「省资源」的取舍点）。关掉活动页时自动切到相邻页。
   */
  private fun closeTabOp(args: JSONObject): JSONObject {
    val id = args.optString("tabId", "").ifBlank { activeTabId ?: "" }
    val workspace = requireWorkspace()
    val tab = tabOrNull(id)
      ?: return JSONObject().put("ok", false).put("reason", "tab-not-found").put("tabId", id)
    tab.generation.incrementAndGet()
    tab.snapshotGeneration = -1L
    synchronized(tab.refs) { tab.refs.clear() }
    releaseTabScripts(tab)
    // 最后一个页面：与 browserClose 等价（清空并保持宿主可复用），不残留半个状态。
    tab.view?.let { browser ->
      root.removeView(browser)
      browser.destroy()
    }
    tab.view = null
    retireRemoteTab(tab)
    tabs.remove(tab.id)
    if (workspace.modelTabId == tab.id) workspace.modelTabId = tabs.keys.firstOrNull()
    if (tabs.isEmpty()) {
      try { workspace.profile.dispose() } catch (_: Throwable) {
        workspace.profileError = "browser-profile-dispose-failed"
        lastError = workspace.profileError
        return status().put("ok", false).put("reason", lastError)
      }
      // Never reuse a closed native id while retained UI occurrences may still refer to it.
      activeTabId = null
      requestedVisible = false
      stageVisible = false
      applyVisibility()
      disconnectIdleRenderer()
      return JSONObject().put("ok", true).put("closedTabId", tab.id)
        .put("activeTabId", "").put("tabs", JSONArray())
    }
    if (activeTabId == tab.id) {
      activeTabId = tabs.keys.firstOrNull()
      applyStageBounds()
    }
    applyVisibility()
    return JSONObject().put("ok", true)
      .put("closedTabId", tab.id)
      .put("activeTabId", activeTabId ?: "")
      .put("tabs", tabSummaries())
  }

  // ── DOM snapshot ref discipline ───────────────────────────────────────────

  private fun pageReply(target: ControlTarget): JSONObject = JSONObject()
    .put("session", target.workspace.sessionKey).put("tabId", target.tab?.id ?: "")
    .put("url", target.tab?.url ?: "about:blank").put("title", target.tab?.title ?: "")
    .put("loadState", target.tab?.loadState ?: "idle").put("reason", target.tab?.reason.orEmpty())
    .put("pageGeneration", target.tab?.generation?.get() ?: 0L)

  private fun browserJsOp(args: JSONObject, target: ControlTarget): JSONObject {
    if (args.optBoolean("snapshot", false)) return snapshotOp(target)
    val expr = args.optString("expr", "")
    if (expr.isBlank()) return targetFailure(target, "expr-required")
    if (expr.length > 60_000) return targetFailure(target, "expr-too-long")
    return awaitMain(target, 8_000) { done ->
      targetProblem(target)?.let { done(targetFailure(target, it)); return@awaitMain }
      val tab = target.tab
      if (tab == null || !surfaceReady(tab)) { done(targetFailure(target, "browser-not-created")); return@awaitMain }
      // #1611：与 snapshotOp/textOp 同一判据——表达式自身触发导航或页面 meta-refresh 落在
      // 8 秒窗口内时，旧文档的返回值会以新文档身份交付（pageReply 现读 url/loadState/pageGeneration）。
      val startedGeneration = tab.generation.get()
      evaluateOnTab(tab, expr, { done(targetFailure(target, it)) }) { raw ->
        val value = decodeJs(raw)
        done(BrowserJsReplyGuard.settle(
          problem = targetProblem(target, tab.view),
          startedGeneration = startedGeneration,
          currentGeneration = tab.generation.get(),
          value = when (value) {
            null -> ""
            is String -> value
            else -> value.toString()
          },
          pageReply = { pageReply(target) },
          reject = { reason -> targetFailure(target, reason) },
        ))
      }
    }
  }

  private fun snapshotOp(target: ControlTarget): JSONObject = awaitMain(target, 8_000) { done ->
    targetProblem(target)?.let { done(targetFailure(target, it)); return@awaitMain }
    val tab = target.tab
    if (tab == null || !surfaceReady(tab)) { done(targetFailure(target, "browser-not-created")); return@awaitMain }
    val startedGeneration = tab.generation.get()
    evaluateOnTab(tab, SNAPSHOT_JS, { done(targetFailure(target, it)) }) { raw ->
      val problem = targetProblem(target, tab.view)
      if (problem != null) {
        done(targetFailure(target, problem)); return@evaluateOnTab
      }
      if (tab.generation.get() != startedGeneration) {
        done(targetFailure(target, "stale-page-generation")); return@evaluateOnTab
      }
      try {
        val payload = decodeJsObject(raw) ?: throw IllegalStateException("snapshot-unparsable")
        val nodes = payload.optJSONArray("nodes") ?: JSONArray()
        val refs = HashSet<String>()
        for (i in 0 until nodes.length()) {
          val ref = nodes.getJSONObject(i).optString("ref", "")
          if (ref.isNotEmpty()) refs.add(ref)
        }
        synchronized(tab.refs) { tab.refs.clear(); tab.refs.addAll(refs) }
        tab.snapshotGeneration = startedGeneration
        done(pageReply(target).put("ok", true).put("surface", "browser")
          .put("pageGeneration", startedGeneration)
          .put("url", payload.optString("url", tab.url)).put("title", payload.optString("title", tab.title))
          .put("viewport", payload.optJSONObject("viewport") ?: JSONObject())
          .put("nodes", nodes).put("nodeCount", nodes.length()).put("truncated", payload.optBoolean("truncated", false)))
      } catch (t: Throwable) {
        done(targetFailure(target, "snapshot-failed").put("detail", t.javaClass.simpleName + ": " + (t.message ?: "")))
      }
    }
  }

  /** Main-thread ref validation on the captured tab, both before JS and before native tap dispatch. */
  private fun resolveRef(args: JSONObject, target: ControlTarget): JSONObject? {
    targetProblem(target)?.let { return targetFailure(target, it) }
    val tab = target.tab ?: return targetFailure(target, "browser-not-created")
    if (args.has("tabId") && args.optString("tabId") != tab.id) return targetFailure(target, "stale-tab")
    val ref = args.optString("ref", "")
    if (ref.isEmpty()) return targetFailure(target, "ref-required")
    if (!Regex("^bx\\d{1,5}$").matches(ref)) return targetFailure(target, "invalid-ref")
    val pageGeneration = args.optLong("pageGeneration", -1L)
    if (tab.snapshotGeneration < 0L) return targetFailure(target, "snapshot-required")
    if (pageGeneration != tab.snapshotGeneration || pageGeneration != tab.generation.get()) {
      return targetFailure(target, "stale-page-generation")
        .put("snapshotGeneration", tab.snapshotGeneration).put("currentGeneration", tab.generation.get())
    }
    if (!synchronized(tab.refs) { ref in tab.refs }) return targetFailure(target, "stale-ref")
    return null
  }

  private fun inputOp(args: JSONObject, target: ControlTarget): JSONObject = when (args.optString("kind", "")) {
    "tap" -> tapOp(args, target)
    "text" -> textOp(args, target)
    "key" -> keyOp(args, target)
    else -> targetFailure(target, "unsupported-input-kind")
      .put("guidance", "支持 kind=tap|text|key；滚动/等待等请走 browserJs 的固定脚本。")
  }

  private fun tapOp(args: JSONObject, target: ControlTarget): JSONObject {
    val ref = args.optString("ref")
    val localDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8)
    return awaitMain(target, 8_000) { done ->
      resolveRef(args, target)?.let { done(it); return@awaitMain }
      val tab = target.tab!!
      if (!surfaceReady(tab)) { done(targetFailure(target, "browser-not-created")); return@awaitMain }
      val startedGeneration = tab.generation.get()
      evaluateOnTab(tab, RESOLVE_REF_JS.replace("__REF__", ref), { done(targetFailure(target, it)) }) { raw ->
        val problem = targetProblem(target, tab.view)
        if (System.nanoTime() - localDeadline >= 0L) return@evaluateOnTab
        val earlyReject = problem?.let { targetFailure(target, it) } ?: resolveRef(args, target)
        if (earlyReject != null) { done(earlyReject); return@evaluateOnTab }
        val payload = decodeJsObject(raw)
        if (payload == null || !payload.optBoolean("found")) {
          done(targetFailure(target, "stale-ref").put("ref", ref)); return@evaluateOnTab
        }
        if (payload.optBoolean("disabled", false)) {
          done(targetFailure(target, "element-disabled").put("ref", ref)); return@evaluateOnTab
        }
        val vw = payload.optDouble("vw", 0.0)
        val vh = payload.optDouble("vh", 0.0)
        val viewW = tabViewportSize(tab).first
        val viewH = tabViewportSize(tab).second
        if (vw <= 0.0 || vh <= 0.0 || viewW <= 0 || viewH <= 0) {
          done(targetFailure(target, "viewport-unavailable")); return@evaluateOnTab
        }
        val viewX = (payload.optDouble("x") * viewW / vw).toFloat()
        val viewY = (payload.optDouble("y") * viewH / vh).toFloat()
        tapOnTab(tab, viewX, viewY)
        main.postDelayed({
          val problem = targetProblem(target, tab.view)
          if (problem != null) done(targetFailure(target, problem)) else {
            done(pageReply(target).put("ok", true).put("ref", ref)
              .put("changed", tab.generation.get() != startedGeneration))
          }
        }, 220)
      }
    }
  }

  private fun textOp(args: JSONObject, target: ControlTarget): JSONObject {
    val ref = args.optString("ref")
    val script = TYPE_JS.replace("__REF__", ref)
      .replace("__REPLACE__", if (args.optBoolean("replace", true)) "true" else "false")
      .replace("__TEXT__", jsString(args.optString("text", "")))
    return awaitMain(target, 8_000) { done ->
      resolveRef(args, target)?.let { done(it); return@awaitMain }
      val tab = target.tab!!
      if (!surfaceReady(tab)) { done(targetFailure(target, "browser-not-created")); return@awaitMain }
      val startedGeneration = tab.generation.get()
      evaluateOnTab(tab, script, { done(targetFailure(target, it)) }) { raw ->
        val problem = targetProblem(target, tab.view)
        if (problem != null) { done(targetFailure(target, problem)); return@evaluateOnTab }
        if (tab.generation.get() != startedGeneration) {
          done(targetFailure(target, "stale-page-generation")); return@evaluateOnTab
        }
        val payload = decodeJsObject(raw)
        if (payload == null || !payload.optBoolean("found")) done(targetFailure(target, "stale-ref").put("ref", ref))
        else done(pageReply(target).put("ok", true).put("ref", ref).put("value", payload.optString("value", "")))
      }
    }
  }

  private fun keyOp(args: JSONObject, target: ControlTarget): JSONObject {
    val rawKey = args.optString("key", "").trim()
    if (rawKey.isEmpty()) return targetFailure(target, "key-required")
    val keyCode = KEY_CODES[rawKey.lowercase()] ?: return if (rawKey.length == 1) {
      textOp(JSONObject().put("ref", args.optString("ref", ""))
        .put("pageGeneration", args.optLong("pageGeneration", -1L)).put("text", rawKey).put("replace", false), target)
    } else targetFailure(target, "unsupported-key")
      .put("guidance", "支持 Enter/Tab/Escape/Backspace/Delete/方向键/PageUp/PageDown/Home/End，或单个可打印字符。")
    return controlOnMain(target) {
      val tab = target.tab ?: return@controlOnMain targetFailure(target, "browser-not-created")
      if (!surfaceReady(tab)) return@controlOnMain targetFailure(target, "browser-not-created")
      if (args.has("pageGeneration") && args.optLong("pageGeneration", -1L) != tab.generation.get()) {
        return@controlOnMain targetFailure(target, "stale-page-generation")
      }
      // Explicit dispatch does not take focus from another Session's trusted editor/stage.
      keyOnTab(tab, keyCode)
      status().put("ok", true).put("key", rawKey)
    }
  }

  private fun shotOp(args: JSONObject, target: ControlTarget): JSONObject = controlOnMain(target) {
    val tab = target.tab ?: return@controlOnMain targetFailure(target, "browser-not-created")
    if (!surfaceReady(tab)) return@controlOnMain targetFailure(target, "browser-not-created")
    val rh = remote
    if (rh != null) {
      // tier-2：渲染进程 draw → PNG → 应用私有目录（与 tier-1 同一交付语义）。
      val png = rh.capturePng(remoteTabId(tab.owner, tab), 1600, 2400)
        ?: return@controlOnMain targetFailure(target, "shot-failed:renderer")
      val dir = shotDir()
      val file = File.createTempFile("browser-shot-", ".png", dir)
      FileOutputStream(file).use { it.write(png) }
      if (!ShotCachePolicy.prunePublished(dir, file)) {
        return@controlOnMain targetFailure(target, "shot-failed:cache-limit")
      }
      // PNG IHDR 宽高（字节 16..23 大端）——不做整图解码。
      val w = if (png.size > 24) ((png[16].toInt() and 0xff) shl 24 or ((png[17].toInt() and 0xff) shl 16)
        or ((png[18].toInt() and 0xff) shl 8) or (png[19].toInt() and 0xff)) else 0
      val h = if (png.size > 24) ((png[20].toInt() and 0xff) shl 24 or ((png[21].toInt() and 0xff) shl 16)
        or ((png[22].toInt() and 0xff) shl 8) or (png[23].toInt() and 0xff)) else 0
      return@controlOnMain pageReply(target).put("ok", true).put("path", file.absolutePath).put("bytes", file.length())
        .put("width", w).put("height", h).put("health", "ok")
        .apply { if (!args.optBoolean("inline", false)) put("note", SHOT_NOTE) }
    }
    val browser = tab.view ?: return@controlOnMain targetFailure(target, "browser-not-created")
    try {
      if (browser.width <= 0 || browser.height <= 0) return@controlOnMain targetFailure(target, "viewport-unavailable")
      val bitmap = Bitmap.createBitmap(browser.width, browser.height, Bitmap.Config.ARGB_8888)
      try {
        browser.draw(Canvas(bitmap))
        val dir = shotDir()
        val file = File.createTempFile("browser-shot-", ".png", dir)
        FileOutputStream(file).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        if (!ShotCachePolicy.prunePublished(dir, file)) {
          return@controlOnMain targetFailure(target, "shot-failed:cache-limit")
        }
        pageReply(target).put("ok", true).put("path", file.absolutePath).put("bytes", file.length())
          .put("width", bitmap.width).put("height", bitmap.height).put("health", "ok")
          .apply { if (!args.optBoolean("inline", false)) put("note", SHOT_NOTE) }
      } finally { bitmap.recycle() }
    } catch (t: Throwable) { targetFailure(target, "shot-failed:" + t.javaClass.simpleName) }
  }

  /**
   * 截图落点。`files/` 下的文件不会被系统当缓存回收，历史 PNG 只能由壳侧自己清
   * （issue #672）：每次取目录前先按 TTL 与数量/总量上限修剪一遍。
   */
  private fun shotDir(): File {
    val dir = File(File(activity.filesDir, "home/tmp"), "dsh-tmp").apply { mkdirs() }
    ShotCachePolicy.prune(dir)
    return dir
  }

  // ── async plumbing ────────────────────────────────────────────────────────

  /** Run a block on the main thread and wait for its callback to complete (bounded). */
  private fun awaitMain(target: ControlTarget, timeoutMs: Long, block: (done: (JSONObject) -> Unit) -> Unit): JSONObject {
    val latch = CountDownLatch(1)
    val result = AtomicReference<JSONObject>()
    val started = AtomicBoolean(false)
    val now = System.nanoTime()
    val waitNanos = TimeUnit.MILLISECONDS.toNanos(timeoutMs)
      .coerceAtMost(target.deadlineNanos?.minus(now) ?: Long.MAX_VALUE)
    val deadline = now + waitNanos
    main.post {
      if (System.nanoTime() >= deadline) return@post
      started.set(true)
      try {
        block { value ->
          result.set(value)
          latch.countDown()
        }
      } catch (t: Throwable) {
        result.set(rejectControl("browser-op-failed").put("detail", t.javaClass.simpleName + ": " + (t.message ?: "")))
        latch.countDown()
      }
    }
    return if (latch.await((deadline - System.nanoTime()).coerceAtLeast(0L), TimeUnit.NANOSECONDS)) result.get()
    else if (target.expired()) targetFailure(target, "browser-execution-deadline")
    else if (started.get()) controlTimeout("browser-js-reply-timeout", "浏览器未收到 JS 回执。请检查渲染通道，避免重复提交输入。")
    else controlTimeout()
  }

  private fun controlTimeout(
    reason: String = "browser-main-thread-timeout",
    guidance: String = "浏览器主线程未及时返回。请检查应用运行状态。",
  ): JSONObject = rejectControl(reason).put("guidance", guidance)

  private fun rejectControl(reason: String): JSONObject = JSONObject().put("ok", false).put("reason", reason)

  private fun controlJson(raw: String?): JSONObject = try {
    JSONObject(raw ?: "")
  } catch (_: Throwable) {
    JSONObject().put("ok", false).put("reason", "browser-host-offline")
  }

  private fun decodeJs(raw: String?): Any? {
    val text = raw ?: return null
    return try {
      JSONTokener(text).nextValue()
    } catch (_: Throwable) {
      null
    }
  }

  private fun decodeJsObject(raw: String?): JSONObject? = when (val value = decodeJs(raw)) {
    is JSONObject -> value
    is String -> try { JSONObject(value) } catch (_: Throwable) { null }
    else -> null
  }

  // ── tier 分派的视图原语（tier-1 = 本地 WebView；tier-2 = :browser 渲染进程）────

  private fun surfaceReady(tab: Tab?): Boolean =
    tab != null && (tab.view != null || (remote != null && tab.remoteCreated))

  /** 与 ensureViewFor 同语义，但 tier-2 以「远端执行位已建立」为成功判据。 */
  private fun ensureSurface(tab: Tab, initialRemoteUrl: String? = null): Tab? {
    val browser = ensureViewFor(tab, initialRemoteUrl)
    if (browser != null) return tab
    return if (remote != null && tab.remoteCreated && requireWorkspace().profileError.isEmpty()) tab else null
  }

  /** New remote tabs create their projection and dispatch the first URL in one renderer main task. */
  private fun navigateSurface(tab: Tab, raw: String, recordNavigation: (String) -> Unit): String? {
    val workspace = tab.owner
    val needsRemoteTab = remote != null && !tab.remoteCreated
    // In-process tabs must attach the owning profile before normalization can allow a URL.
    if (!needsRemoteTab && ensureSurface(tab) == null) return workspace.profileError.ifEmpty { "browser-not-created" }
    val normalized = normalizeForWorkspace(workspace, raw) ?: return "unsupported-url"
    if (needsRemoteTab && ensureSurface(tab, normalized) == null) return workspace.profileError.ifEmpty { "browser-not-created" }
    // Renderer callbacks are posted to this host main thread, after the current command returns.
    recordNavigation(normalized)
    if (!needsRemoteTab) loadInto(tab, normalized)
    return null
  }

  private fun loadInto(tab: Tab, url: String) {
    tab.view?.let { it.loadUrl(url); return }
    val rh = remote ?: return
    runCatching { rh.renderer?.loadUrl(remoteTabId(tab.owner, tab), url) }
  }

  private fun reloadTab(tab: Tab) {
    tab.view?.let { it.reload(); return }
    runCatching { remote?.renderer?.reload(remoteTabId(tab.owner, tab)) }
  }

  /** 渲染器 AIDL 的 JSON 回执（{ok:bool,...}）→ Boolean；异常/断线按 false。 */
  private fun remoteCallOk(call: () -> String?): Boolean = runCatching {
    call()?.let { JSONObject(it).optBoolean("ok") } == true
  }.getOrDefault(false)

  private fun goBackTab(tab: Tab): Boolean {
    val browser = tab.view
    if (browser != null) {
      if (!browser.canGoBack()) return false
      browser.goBack()
      return true
    }
    if (!tab.remoteCanGoBack) return false
    return remoteCallOk { remote?.renderer?.goBack(remoteTabId(tab.owner, tab)) }
  }

  private fun goForwardTab(tab: Tab): Boolean {
    val browser = tab.view
    if (browser != null) {
      if (!browser.canGoForward()) return false
      browser.goForward()
      return true
    }
    if (!tab.remoteCanGoForward) return false
    return remoteCallOk { remote?.renderer?.goForward(remoteTabId(tab.owner, tab)) }
  }

  /** tier-1 直接走 WebView 回调（主线程）；tier-2 经渲染进程序号回执（统一回主线程）。 */
  private fun evaluateOnTab(
    tab: Tab,
    script: String,
    onFailure: (String) -> Unit = {},
    callback: (String?) -> Unit,
  ) {
    val browser = tab.view
    if (browser != null) {
      browser.evaluateJavascript(script) { raw -> callback(raw) }
      return
    }
    val rh = remote ?: run { onFailure("browser-renderer-unavailable"); return }
    val seq = rh.nextSeq()
    if (PendingJsDrain.shouldReclaim(pendingJs.size)) drainPendingJs("cap")
    val entry = PendingJsEntry(remoteTabId(tab.owner, tab), tab.generation.get(),
      owner = tab, onFailure = onFailure, callback = callback)
    pendingJs[seq] = entry
    if (!rh.evaluateJs(entry.remoteTabId, script, seq)) {
      pendingJs.remove(seq)?.onFailure?.invoke("browser-js-dispatch-failed")
    }
  }

  private fun tabViewportSize(tab: Tab): Pair<Int, Int> =
    tab.view?.let { it.width to it.height }
      ?: (remote?.projectionSizes[remoteTabId(tab.owner, tab)] ?: (0 to 0))

  private fun tapOnTab(tab: Tab, x: Float, y: Float) {
    tab.view?.let { dispatchTap(it, x, y); return }
    runCatching { remote?.dispatchTap(remoteTabId(tab.owner, tab), x, y) }
  }

  private fun keyOnTab(tab: Tab, keyCode: Int) {
    tab.view?.let { dispatchKey(it, keyCode); return }
    runCatching { remote?.dispatchKey(remoteTabId(tab.owner, tab), keyCode) }
  }

  /** tier-1 走 profile（带 isAssigned 闸门）；tier-2 直接走策略——隔离由进程边界保证。 */
  private fun normalizeForWorkspace(workspace: Workspace, raw: String?): String? =
    if (remote != null) {
      BrowserHostNavigationPolicy.normalize(raw, isolatedProfile = true, allowAnonymousEngineAccess = allowAnonymousEngineAccess)
    } else workspace.profile.normalize(raw)

  private fun dispatchTap(browser: WebView, x: Float, y: Float) {
    val downAt = SystemClock.uptimeMillis()
    val down = MotionEvent.obtain(downAt, downAt, MotionEvent.ACTION_DOWN, x, y, 0)
    val up = MotionEvent.obtain(downAt, downAt + 48, MotionEvent.ACTION_UP, x, y, 0)
    try {
      browser.dispatchTouchEvent(down)
      browser.dispatchTouchEvent(up)
    } finally {
      down.recycle()
      up.recycle()
    }
  }

  private fun dispatchKey(browser: WebView, keyCode: Int) {
    val downAt = SystemClock.uptimeMillis()
    browser.dispatchKeyEvent(KeyEvent(downAt, downAt, KeyEvent.ACTION_DOWN, keyCode, 0))
    browser.dispatchKeyEvent(KeyEvent(downAt, downAt + 32, KeyEvent.ACTION_UP, keyCode, 0))
  }

  private fun <T> onMain(block: () -> T): T? {
    if (Looper.myLooper() == Looper.getMainLooper()) return block()
    val deadline = SystemClock.elapsedRealtime() + 2_000L
    val task = FutureTask(Callable {
      val previous = mainDeadline
      mainDeadline = deadline
      try {
        if (SystemClock.elapsedRealtime() >= deadline) null else block()
      } finally {
        mainDeadline = previous
      }
    })
    if (!main.post(task)) return null
    return try {
      task.get((deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0L), TimeUnit.MILLISECONDS)
    } catch (_: InterruptedException) {
      task.cancel(false)
      Thread.currentThread().interrupt()
      null
    } catch (_: java.util.concurrent.TimeoutException) {
      task.cancel(false)
      null
    } catch (failure: java.util.concurrent.ExecutionException) {
      throw failure.cause ?: failure
    }
  }

  /** Fixed scripts run inside the untrusted page; they never expose a bridge and never mutate it. */
  private val SNAPSHOT_JS = """
    (function(){
      var MAX = $SNAPSHOT_MAX_NODES;
      var old = document.querySelectorAll('[data-dsh-bx]');
      for (var i = 0; i < old.length; i++) old[i].removeAttribute('data-dsh-bx');
      // 选择器口径（0.14.0 模拟器实测，勿轻易扩大）：
      // 本选择器**只收语义化可交互元素**。我一度加过「cursor:pointer / 可滚动容器」的补充扫描，
      // 想解决移动端 B 站（m.bilibili.com）内容区全是非语义 <div> 的问题——实测**零收益**：
      // 该站 1339 个元素里 cursor:pointer 的为 0（点击全靠 JS 事件委托，样式上不体现），
      // 却要为此对全部 div/span/li 逐个 getComputedStyle（数百毫秒）。已回退。
      //
      // 移动端非语义站点的正确解法是**换身份档**（站点自己会返回语义化桌面标记）：
      // 实测同一页面 linux-desktop 档 => 135 个可交互节点（含 bx18 link "影视飓风"），
      // 而默认移动档只有 1-2 个。见 browser_open 的 identity 参数说明。
      var sel = 'a[href],button,input,select,textarea,[role],[onclick],[tabindex],[contenteditable="true"]';
      var all = document.querySelectorAll(sel);
      var nodes = [];
      for (var j = 0; j < all.length && nodes.length < MAX; j++) {
        var el = all[j];
        var r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        var style = window.getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none') continue;
        var tag = el.tagName;
        var role = el.getAttribute('role') || (tag === 'A' ? 'link' : tag === 'BUTTON' ? 'button' : tag === 'SELECT' ? 'combobox' : (tag === 'INPUT' || tag === 'TEXTAREA') ? ((el.type === 'submit' || el.type === 'button' || el.type === 'checkbox' || el.type === 'radio') ? el.type : 'textbox') : (el.getAttribute('onclick') ? 'clickable' : (el.getAttribute('tabindex') ? 'focusable' : 'text')));
        var name = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || el.innerText || el.value || '';
        name = String(name).replace(/\s+/g, ' ').trim();
        if (name.length > 120) name = name.slice(0, 120);
        var ref = 'bx' + (nodes.length + 1);
        el.setAttribute('data-dsh-bx', ref);
        var inView = r.bottom > 0 && r.top < (window.innerHeight || 0) && r.right > 0 && r.left < (window.innerWidth || 0);
        nodes.push({ref: ref, role: role, name: name, bounds: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], inView: inView, disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true')});
      }
      return JSON.stringify({url: location.href, title: document.title, viewport: {width: window.innerWidth, height: window.innerHeight, scale: 1}, nodes: nodes, truncated: all.length > MAX});
    })()
  """.trimIndent()

  private val RESOLVE_REF_JS = """
    (function(){
      var el = document.querySelector('[data-dsh-bx="__REF__"]');
      if (!el) return JSON.stringify({found: false});
      el.scrollIntoView({block: 'center', inline: 'center'});
      var r = el.getBoundingClientRect();
      return JSON.stringify({found: true, x: r.left + r.width / 2, y: r.top + r.height / 2, vw: window.innerWidth || 1, vh: window.innerHeight || 1, disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'), inView: r.bottom > 0 && r.top < (window.innerHeight || 0) && r.right > 0 && r.left < (window.innerWidth || 0)});
    })()
  """.trimIndent()

  private val TYPE_JS = """
    (function(){
      var el = document.querySelector('[data-dsh-bx="__REF__"]');
      if (!el) return JSON.stringify({found: false});
      el.focus();
      if (__REPLACE__ && typeof el.select === 'function') { try { el.select(); } catch (e) {} }
      var inserted = false;
      try { inserted = document.execCommand('insertText', false, __TEXT__); } catch (e) { inserted = false; }
      if (!inserted) {
        if (el.isContentEditable) {
          inserted = true;
        } else {
          var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          var setter = Object.getOwnPropertyDescriptor(proto, 'value');
          if (setter && setter.set) setter.set.call(el, __TEXT__); else el.value = __TEXT__;
          el.dispatchEvent(new Event('input', {bubbles: true}));
          el.dispatchEvent(new Event('change', {bubbles: true}));
          inserted = true;
        }
      }
      var value = el.isContentEditable ? el.innerText : el.value;
      return JSON.stringify({found: true, inserted: inserted, value: String(value === null || value === undefined ? '' : value).slice(0, 200)});
    })()
  """.trimIndent()

  private val KEY_CODES = mapOf(
    "enter" to KeyEvent.KEYCODE_ENTER,
    "tab" to KeyEvent.KEYCODE_TAB,
    "escape" to KeyEvent.KEYCODE_ESCAPE,
    "esc" to KeyEvent.KEYCODE_ESCAPE,
    "backspace" to KeyEvent.KEYCODE_DEL,
    "delete" to KeyEvent.KEYCODE_FORWARD_DEL,
    "arrowup" to KeyEvent.KEYCODE_DPAD_UP,
    "up" to KeyEvent.KEYCODE_DPAD_UP,
    "arrowdown" to KeyEvent.KEYCODE_DPAD_DOWN,
    "down" to KeyEvent.KEYCODE_DPAD_DOWN,
    "arrowleft" to KeyEvent.KEYCODE_DPAD_LEFT,
    "left" to KeyEvent.KEYCODE_DPAD_LEFT,
    "arrowright" to KeyEvent.KEYCODE_DPAD_RIGHT,
    "right" to KeyEvent.KEYCODE_DPAD_RIGHT,
    "pageup" to KeyEvent.KEYCODE_PAGE_UP,
    "pagedown" to KeyEvent.KEYCODE_PAGE_DOWN,
    "home" to KeyEvent.KEYCODE_MOVE_HOME,
    "end" to KeyEvent.KEYCODE_MOVE_END,
    "space" to KeyEvent.KEYCODE_SPACE,
  )

  /** Match the renderer's remote id and the owning page generation before delivering a value. */
  private fun deliverJsResult(tabId: String, seq: Int, result: JSONObject) {
    val entry = pendingJs.remove(seq) ?: return
    main.post { disconnectIdleRenderer() }
    val live = tabByRemoteId(entry.remoteTabId)?.takeIf { it === entry.owner }?.generation?.get()
    val reason = when (PendingJsDispatch.decide(entry, tabId, live)) {
      PendingJsDispatch.Decision.DELIVER -> {
        entry.callback(result.optString("value"))
        return
      }
      PendingJsDispatch.Decision.DISCARD_TAB_GONE ->
        if (tabId == entry.remoteTabId) "tab-closed" else "browser-js-reply-tab-mismatch"
      PendingJsDispatch.Decision.DISCARD_STALE_GENERATION -> "stale-page-generation"
    }
    jsDiscardCount++
    lastJsDiscardReason = reason
    android.util.Log.w("dsh-browser", "js result discarded: reason=$reason seq=$seq")
    entry.onFailure(reason)
  }

  private fun drainPendingJs(reason: String) {
    if (pendingJs.isEmpty()) return
    val drained = pendingJs.values.toList()
    pendingJs.clear()
    val failure = when (reason) {
      "cap" -> "browser-js-queue-reclaimed"
      "destroy" -> "browser-session-closed"
      else -> "browser-renderer-unavailable"
    }
    android.util.Log.w("dsh-browser", "pending js drained: reason=$reason count=" + drained.size)
    for (entry in drained) entry.onFailure(failure)
  }

  /** 会话键 → 最近使用时刻（毫秒）。issue #1364：切换淘汰的依据。 */
  private val workspaceLastUsedAt = HashMap<String, Long>()

  /**
   * 切换时**只淘汰超上限**的工作台（issue #1364，按维护者裁定重定时机）。
   *
   * 为什么不在切换时清空非当前工作台：那是用户可感知的退化——切走再切回来页面就重建，
   * 后台浏览状态（滚动位置、表单、正在播放的媒体）全丢。现在保留 current + 最近使用的
   * [WorkspaceReclaim.RECENT_KEEP] 个，只有当第 [WorkspaceReclaim.MAX_LIVE] 个存活工作区出现时
   * 才淘汰最久未用的那个。上限依据见 [WorkspaceReclaim] 的类注释。
   *
   * **顺序：先删引用，再销毁**（维护者要求）——先从 `workspaces` 摘键，此后新调用会新建，
   * 不会被半销毁的工作台接住；再 `dropWorkspace`（内部 remove 幂等；profile dispose 失败只 warn）。
   *
   * @param keep 当前工作台（永不淘汰）。
   */
  private fun evictOverCap(keep: Workspace?) {
    val now = System.currentTimeMillis()
    keep?.let { workspaceLastUsedAt[it.sessionKey] = now }
    val victims = WorkspaceReclaim.evictPlan(
      workspaces.keys.toList(), keep?.sessionKey, ANONYMOUS_SESSION, workspaceLastUsedAt,
    )
    for (key in victims) {
      val workspace = workspaces[key] ?: continue
      val lastUsed = workspaceLastUsedAt.remove(key) ?: now
      workspaces.remove(key)
      android.util.Log.w(
        "dsh-browser",
        "workspace evicted: reason=cap key=" + key + " age=" + (now - lastUsed) + "ms",
      )
      dropWorkspace(workspace)
    }
  }

  /**
   * 会话被删除时**立即**回收它的工作台（issue #1364 的主回收点）。
   *
   * 删除是唯一能确定「这个页面再也不会被用到」的时刻，所以这里不做任何延迟或额度判断。
   * 其余工作台**不受影响**（判据里有这条）。
   *
   * 注：壳侧目前**没有**会话删除的信号源——session 生命周期归引擎/页面侧，现有的
   * `/api/android/` 路由里也没有会话事件。本方法是那个信号出现时要调的入口
   * （`BrowserHostHolder.dropSessionWorkspace`），
   * 在信号接上之前，驻留由 [evictOverCap] 的上限兜住（最坏 4 个）。
   *
   * @param session 被删除的会话 id。
   */
  /**
   * 按**可信会话列表**对账回收（issue #1364 的便宜路）。
   *
   * 数据源已经存在：`OverlayPanel.refreshSessionPicker()` 就在调 `session/list` RPC，拿到的
   * `items[].sessionId` 就是当前真实存在的会话集。所以**不需要新路由、不需要跨仓**。
   *
   * 刻意不做的两件事：
   * - **不动** `ANONYMOUS_SESSION`（非会话调用）；
   * - **空列表不动手**：空列表几乎一定是「读取失败 / 会话引擎还没起来」，此时大清理会把用户
   *   正在看的页面全删掉。宁可这轮不回收，也不误删。
   *
   * @param liveSessionIds 本次列表里出现的 sessionId 集合（空集合 = 不做回收）。
   */
  internal fun reconcileWorkspaces(liveSessionIds: Set<String>) {
    val plan = WorkspaceReclaim.reconcilePlan(workspaces.keys.toList(), liveSessionIds, ANONYMOUS_SESSION)
    if (plan.isEmpty()) return
    val now = System.currentTimeMillis()
    for (key in plan) {
      val workspace = workspaces[key] ?: continue
      val lastUsed = workspaceLastUsedAt.remove(key) ?: now
      workspaces.remove(key) // 先删引用
      android.util.Log.w(
        "dsh-browser",
        "workspace dropped: reason=session-list-reconcile key=" + key + " age=" + (now - lastUsed) + "ms",
      )
      dropWorkspace(workspace) // 再销毁
    }
  }

  internal fun dropWorkspaceForSession(session: String?) {
    val key = session?.takeIf { it.isNotBlank() } ?: return
    val workspace = workspaces[key] ?: return
    val now = System.currentTimeMillis()
    val lastUsed = workspaceLastUsedAt.remove(key) ?: now
    workspaces.remove(key) // 先删引用
    android.util.Log.w(
      "dsh-browser",
      "workspace dropped: reason=session-delete key=" + key + " age=" + (now - lastUsed) + "ms",
    )
    dropWorkspace(workspace) // 再销毁
  }
}

/**
 * Process-wide handle for the Activity-owned BrowserHost instance.
 *
 * The accessibility control service carries the model-facing `browser*` ops in the existing queue,
 * but the untrusted WebView itself is owned by the Activity. The holder lets the service route an
 * op to the live instance without moving WebView ownership; absence is explicit, never guessed.
 */
internal object BrowserHostHolder {
  @Volatile
  var host: BrowserHost? = null

  /** Route one control op to the live BrowserHost; absent host is a structured fail-closed answer. */
  /**
   * 会话被删除时回收它的隔离工作台（issue #1364 的主回收点）。
   *
   * 现在**没有调用方**：壳侧收不到会话删除信号（session 生命周期在引擎/页面侧）。
   * 已具备可信信号时应在这里接上——在那之前，驻留由切换淘汰的上限兜住（最坏 4 个）。
   *
   * @param session 被删除的会话 id。
   */
  fun dropSessionWorkspace(session: String?) {
    host?.dropWorkspaceForSession(session)
  }

  /**
   * 按可信会话列表对账回收（issue #1364 便宜路：复用 `session/list` RPC，无新路由）。
   *
   * @param liveSessionIds 当前真实存在的 sessionId 集合；空集合时不做任何回收。
   */
  fun reconcileSessionWorkspaces(liveSessionIds: Set<String>) {
    host?.reconcileWorkspaces(liveSessionIds)
  }

  fun control(op: String, args: JSONObject): JSONObject {
    val current = host ?: return JSONObject()
      .put("__error", "浏览器工作台尚未创建：请先在右侧栏「AI 浏览器」中打开页面。")
      .put("reason", "browser-host-unavailable")
    return current.controlOp(op, args)
  }
}
