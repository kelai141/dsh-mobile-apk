package com.dsharnessmobile.shell

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.view.MotionEvent
import android.view.SurfaceControlViewHost
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject

/**
 * BrowserHost 的兼容档执行位（tier-2，process-suffix）：持有 :browser 渲染进程的
 * 绑定连接、每个 tab 的 SurfacePackage、宿主 SurfaceView 与手动输入转发。
 *
 * 生命周期：MULTI_PROFILE 缺位且 API>=30 时由 BrowserHost 创建，由开页请求触发绑定；
 * 绑定后在后台握手，后续建页请求随配置同步最新的已确认引擎端口。进程死亡走 onServiceDisconnected → 状态退回 unbound，由 BrowserHost 决定重连。
 *
 * 输入（spike 实锤：原生 child-surface 转发不生效）：宿主 SurfaceView 的触摸经
 * [forwardMotion] 将 SurfaceView 的局部坐标缩放为远端投影坐标，再跨 Binder 重放。
 *
 * 线程模型：触摸转发 [forwardMotion] 是 oneway（issue #540）——宿主 SurfaceView 的触摸
 * 回调只做一次非阻塞 Binder 投递就返回，**不再有 UI 线程上的同步 Binder 往返**；触摸回调
 * 恒返回「已消费」，投递是否真被远端处理不可知（合帧与重放由渲染进程负责）。其余原语
 * （evaluateJs/dispatchTap/dispatchKey/capture/tabState）仍同步执行，因为它们需要回执。
 * 回调到达 binder 线程后立即转存，派发统一走构造时给定的 listener（由 BrowserHost 指定
 * 线程语义）。
 */
internal class RemoteRendererHost(
  context: Context,
  private val allowAnonymousEngineAccess: Boolean,
  private val listener: Listener,
) {

  interface Listener {
    /** 页面事件（JSON，type=pageStarted|pageFinished|title|loadError|sslError|renderGone|scroll）。 */
    fun onRendererEvent(tabId: String, event: JSONObject)

    /** evaluateJs 结果（seq 对应请求序号）。 */
    fun onRendererJsResult(tabId: String, seq: Int, result: JSONObject)
  }

  companion object {
    private const val BIND_TIMEOUT_S = 12L
  }

  private val appContext = context.applicationContext
  private val main = Handler(Looper.getMainLooper())
  @Volatile var renderer: IBrowserRenderer? = null
    private set
  private var connection: ServiceConnection? = null

  /**
   * 绑定就绪闸门。M-r1（2026-10-25 审计）：**每次 connect 重建**——CountDownLatch 是一次性的，
   * 旧实现首个实例 countDown 之后永远敞开，此后 disconnect→connect 的 awaitBound 会立即
   * 返回 true（哪怕新一次 bindService 失败），把「没绑上」谎报成「绑上了」。
   */
  @Volatile private var bindLatch = CountDownLatch(1)

  // Main-thread ownership. A package is handed to exactly one SurfaceView, once.
  private class Projection {
    var pendingPackage: SurfaceControlViewHost.SurfacePackage? = null
    var view: SurfaceView? = null
    var installed = false
    var holderGeneration = 0
  }
  private val projections = HashMap<String, Projection>()
  private var callback: IBrowserRendererCallback? = null

  /** tabId → 投影尺寸（px），输入坐标换算用。 */
  val projectionSizes = ConcurrentHashMap<String, Pair<Int, Int>>()

  private val jsSeq = AtomicInteger(1)

  private var displayedTab: String? = null

  val ready: Boolean get() = renderer != null

  private fun trace(stage: String, id: String = "") {
    if (BuildConfig.DEBUG) android.util.Log.i("BrowserOpenMeasure", "${android.os.SystemClock.elapsedRealtimeNanos()} $stage $id")
  }

  // ── 绑定与握手 ────────────────────────────────────────────────────────

  fun connect() {
    if (connection != null) return
    trace("bind.begin")
    bindLatch = CountDownLatch(1)
    val conn = object : ServiceConnection {
      private var connected = false

      override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
        if (connection !== this) return
        trace("host.bind.connected", "connection=${System.identityHashCode(this)}")
        val api = IBrowserRenderer.Stub.asInterface(service)
        val receiver = newCallback()
        callback = receiver
        val config = startConfig()
        val owner = this
        val latch = bindLatch
        Thread({
          val verified = runCatching {
            api?.also {
              val result = JSONObject(it.start(receiver, config))
              trace("host.handshake.reply", "connection=${System.identityHashCode(owner)} service=${result.optInt("measureService")}")
              check(result.optBoolean("suffixApplied"))
            }
          }.getOrNull()
          main.post {
            if (connection !== owner || callback !== receiver || bindLatch !== latch) return@post
            renderer = verified
            latch.countDown()
            if (ready) {
              connected = true
              listener.onRendererEvent("", JSONObject().put("type", "rendererConnected"))
            } else loseConnection(owner, connected)
          }
        }, "dsh-browser-handshake").apply { isDaemon = true }.start()
      }

      override fun onServiceDisconnected(name: ComponentName?) {
        if (connection !== this) return
        val recoverable = ready
        resetRenderer()
        // Give Android the chance to reconnect the current binding first.
        bindLatch = CountDownLatch(1)
        reportDisconnect(recoverable)
      }

      override fun onBindingDied(name: ComponentName?) = loseConnection(this, connected)
      override fun onNullBinding(name: ComponentName?) = loseConnection(this)
    }
    connection = conn
    val ok = runCatching {
      appContext.bindService(Intent(appContext, BrowserProcessService::class.java), conn, Context.BIND_AUTO_CREATE)
    }.getOrDefault(false)
    if (!ok) loseConnection(conn)
  }

  private fun loseConnection(conn: ServiceConnection, recoverable: Boolean = false) {
    if (connection !== conn) return
    disconnect()
    reportDisconnect(recoverable)
  }

  private fun reportDisconnect(recoverable: Boolean) {
    listener.onRendererEvent("", JSONObject().put("type", "rendererDisconnected").put("recoverable", recoverable))
  }

  fun scheduleReconnect(hasWork: () -> Boolean) {
    val lostConnection = connection
    val lostLatch = bindLatch
    main.postDelayed({
      if (connection === lostConnection && bindLatch === lostLatch && !ready && hasWork()) {
        disconnect()
        connect()
      }
    }, 5_000L)
  }

  private fun startConfig(): String = JSONObject()
    .put("allowAnonymousEngineAccess", allowAnonymousEngineAccess)
    .put("enginePort", EngineEndpoint.port)
    .toString()

  fun awaitBound(timeoutS: Long = BIND_TIMEOUT_S): Boolean {
    val latch = bindLatch
    return try {
      latch.await(timeoutS, TimeUnit.SECONDS) && bindLatch === latch && ready
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      false
    }
  }

  fun disconnect() {
    val old = connection
    connection = null
    resetRenderer()
    old?.let {
      trace("host.bind.retired", "connection=${System.identityHashCode(it)}")
      runCatching { appContext.unbindService(it) }
    }
  }

  fun isShowing(tabId: String?): Boolean =
    tabId != null && displayedTab == tabId && projections[tabId]?.view?.visibility == View.VISIBLE

  private fun resetRenderer() {
    renderer = null
    callback = null
    bindLatch.countDown()
    for (id in projections.keys.toList()) forgetProjection(id)
  }

  private fun newCallback() = object : IBrowserRendererCallback.Stub() {
    override fun onSurfacePackage(tabId: String?, pkg: SurfaceControlViewHost.SurfacePackage?) {
      if (pkg == null) return
      trace("host.package.binder", "$tabId callback=${System.identityHashCode(this)}")
      main.post {
        val projection = if (callback === this) projections[tabId] else null
        if (projection == null || projection.installed || projection.pendingPackage != null) {
          trace("host.package.discarded", "$tabId current=${callback === this}")
          pkg.release()
        } else {
          projection.pendingPackage = pkg
          listener.onRendererEvent(tabId!!, JSONObject().put("type", "projectionReady"))
        }
      }
    }

    override fun onEvent(tabId: String?, eventJson: String?) {
      if (tabId == null || eventJson == null) return
      main.post {
        if (callback === this && projections.containsKey(tabId)) listener.onRendererEvent(tabId, JSONObject(eventJson))
      }
    }

    override fun onJsResult(tabId: String?, seq: Int, resultJson: String?) {
      if (tabId == null || seq == 0 || resultJson == null) return
      main.post {
        if (callback === this) listener.onRendererJsResult(tabId, seq, JSONObject(resultJson))
      }
    }
  }

  fun expectProjection(tabId: String) {
    check(projections.put(tabId, Projection()) == null)
  }

  fun forgetProjection(tabId: String) {
    if (displayedTab == tabId) hideSurface()
    val projection = projections.remove(tabId)
    projection?.pendingPackage?.release()
    val surface = projection?.view
    (surface?.parent as? ViewGroup)?.removeView(surface)
    projectionSizes.remove(tabId)
  }

  fun hasProjection(tabId: String): Boolean =
    projections[tabId]?.let { it.installed || it.pendingPackage != null } == true

  /** Each remote page keeps one SurfaceView so Android 11/12 never replaces an installed child. */
  fun layoutTab(tabId: String, root: ViewGroup, chrome: View, bounds: FrameLayout.LayoutParams) {
    val projection = projections[tabId] ?: return
    if (!hasProjection(tabId)) return
    val existing = projection.view
    if (existing != null) {
      val old = existing.layoutParams as FrameLayout.LayoutParams
      if (old.width != bounds.width || old.height != bounds.height ||
        old.leftMargin != bounds.leftMargin || old.topMargin != bounds.topMargin
      ) existing.layoutParams = bounds
      return
    }
    val surface = SurfaceView(appContext).apply {
      visibility = View.INVISIBLE
      setOnTouchListener { _, event -> forwardMotion(tabId, this, event) }
    }
    projection.view = surface
    trace("host.surface.request", "$tabId surface=${System.identityHashCode(surface)} ${bounds.width}x${bounds.height}")
    surface.holder.addCallback(object : SurfaceHolder.Callback {
      override fun surfaceCreated(holder: SurfaceHolder) {
        projection.holderGeneration++
        trace("host.holder.created", "$tabId surface=${System.identityHashCode(surface)} generation=${projection.holderGeneration}")
        attachPackage(tabId, projection, surface)
      }
      override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        attachPackage(tabId, projection, surface)
      }
      override fun surfaceDestroyed(holder: SurfaceHolder) {
        trace("host.holder.destroyed", "$tabId surface=${System.identityHashCode(surface)} generation=${projection.holderGeneration}")
      }
    })
    root.addView(surface, root.indexOfChild(chrome) + 1, bounds)
  }

  fun showTab(tabId: String) {
    if (displayedTab != tabId) hideSurface()
    if (displayedTab != tabId) trace("host.surface.show", tabId)
    displayedTab = tabId
    val projection = projections[tabId] ?: return
    projection.view?.let { surface ->
      surface.visibility = View.VISIBLE
      attachPackage(tabId, projection, surface)
    }
  }

  private fun attachPackage(tabId: String, projection: Projection, surface: SurfaceView) {
    if (displayedTab != tabId || projection.view !== surface || !surface.holder.surface.isValid) return
    val pkg = projection.pendingPackage ?: return
    surface.setChildSurfacePackage(pkg)
    // The framework now owns this package, including reparenting on holder recreation.
    projection.pendingPackage = null
    projection.installed = true
    trace("host.package.attached", "$tabId surface=${System.identityHashCode(surface)} generation=${projection.holderGeneration}")
  }

  fun hideSurface() {
    displayedTab?.let {
      trace("host.surface.hide", it)
      projections[it]?.view?.visibility = View.INVISIBLE
    }
    displayedTab = null
  }

  fun setProjectionSize(tabId: String, widthPx: Int, heightPx: Int) {
    projectionSizes[tabId] = widthPx to heightPx
  }

  // ── 输入转发 ────────────────────────────────────────────────────────

  private fun forwardMotion(tabId: String, surface: SurfaceView, event: MotionEvent): Boolean {
    if (displayedTab != tabId || projections[tabId]?.installed != true) return false
    val api = renderer ?: return false
    val size = projectionSizes[tabId] ?: return false
    if (surface.width <= 0 || surface.height <= 0) return false
    // Android's ViewGroup has already transformed the event into the child's coordinates.
    val x = event.x * size.first / surface.width
    val y = event.y * size.second / surface.height
    runCatching {
      api.forwardMotion(tabId, event.actionMasked, event.downTime, event.eventTime,
        x, y, event.pressure, event.size, event.metaState)
    }
    return true
  }

  // ── 原语透传（BrowserHost 在主线程调用）──────────────────────────────

  fun nextSeq(): Int = jsSeq.incrementAndGet()

  fun evaluateJs(tabId: String, script: String, seq: Int): Boolean =
    runCatching { renderer?.evaluateJs(tabId, script, seq) == true }.getOrDefault(false)

  fun dispatchTap(tabId: String, x: Float, y: Float): Boolean =
    runCatching { renderer?.dispatchTap(tabId, x, y) == true }.getOrDefault(false)

  fun dispatchKey(tabId: String, keyCode: Int): Boolean =
    runCatching { renderer?.dispatchKey(tabId, keyCode) == true }.getOrDefault(false)

  /**
   * 截图 → 字节（自建管道、读远端 PNG；失败回 null）。
   *
   * 读端必须与 `capture` 的 binder 调用**并发**跑（issue #607 修）：远端在调用内同步
   * `bitmap.compress` 写管道，而管道缓冲只有 64KiB——「先等 capture 返回、再开始读」会让
   * 远端写阻塞在半途、宿主等 binder 永不读，双端互等（宿主主线程随即 ANR）。
   *
   * 每个出口（成功 / 回执失败 / 异常 / join 超时 / 被中断）都必须把读线程和两个文件描述符
   * 一起收干净：远端在回执失败或超时放弃后**仍可能持有写端**，直接 return 会把它留成孤儿
   * 读线程，每失败一次积一个线程加一对 fd。取消有界与轮询细节见 [CapturePipeDrain]。
   */
  fun capturePng(tabId: String, maxWidth: Int, maxHeight: Int): ByteArray? = runCatching {
    val api = renderer ?: return@runCatching null
    val pipe = android.os.ParcelFileDescriptor.createPipe()
    val readerStream = android.os.ParcelFileDescriptor.AutoCloseInputStream(pipe[0])
    // 空闲排空（30s）是失败/超时路径的保险丝：接不到任何新字节就放弃读线程，
    // 不顺带拒绝「回执为真但 PNG 为 0 字节」这种正常情形。
    val drained = CapturePipeDrain.drain(
      read = { buffer, cancelled ->
        val poll = android.system.StructPollfd().apply {
          fd = pipe[0].fileDescriptor
          events = (android.system.OsConstants.POLLIN or android.system.OsConstants.POLLHUP).toShort()
        }
        var idleMs = 0L
        while (!cancelled.get()) {
          val ready = android.system.Os.poll(arrayOf(poll), CapturePipeDrain.POLL_INTERVAL_MS)
          if (ready < 0) throw java.io.IOException("capture pipe poll failed")
          if (ready > 0 || cancelled.get()) break
          idleMs += CapturePipeDrain.POLL_INTERVAL_MS.toLong()
          if (idleMs >= CapturePipeDrain.DEFAULT_JOIN_TIMEOUT_MS) throw java.io.IOException("capture pipe idle timeout")
        }
        if (cancelled.get()) return@drain CapturePipeDrain.EOF
        val errors = android.system.OsConstants.POLLERR or android.system.OsConstants.POLLNVAL
        if (poll.revents.toInt() and errors != 0) throw java.io.IOException("capture pipe failed")
        readerStream.read(buffer)
      },
      // 宿主自己的写端：capture 一返回就得关，否则读端永远等不到 EOF。
      closeWriter = { runCatching { pipe[1].close() } },
      // 收尾时再关一次写端（幂等）并放掉读端，打断轮询中的读线程。
      closeReader = {
        runCatching { pipe[1].close() }
        runCatching { readerStream.close() }
      },
      startCapture = { api.capture(tabId, pipe[1], maxWidth, maxHeight) },
    )
    // 空载荷判据来自 #582 的既有语义（回执为真却拿到 0 字节按失败处理），本 PR 只做线程与
    // 描述符回收，**没有**改这个语义——下面这条 takeIf 在 #582 之前就在线上了。
    drained?.takeIf { it.isNotEmpty() }
  }.getOrNull()

  /** tab 状态快照（JSON；远端不可达回 null）。 */
  fun tabState(tabId: String): JSONObject? = runCatching {
    renderer?.tabState(tabId)?.let { JSONObject(it) }
  }.getOrNull()
}
