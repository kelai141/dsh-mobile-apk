package com.dsharnessmobile.shell

import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * 悬浮球 v2（PRD-overlay-v2，rev5 定稿）。v1 四问题 + 状态建模错误全部结构性修复：
 *
 * - 收起 = 纯白球黑鲸（34dp，与应用图标同源 ic_launcher_foreground.png，bbox 裁剪居中），
 *   状态 = 环绕低饱和光环（空闲微白 / 工作中蓝 / 离线红），球体不随状态变色（纯黑白）；
 * - 展开 = 上下两区合成一个圆角矩形（radius 30dp）：上区状态行（白球徽标 + 官方
 *   Deep diving 扫光（ShimmerTextView，无图标）+ 工具 ×N 徽标 + 运行时钟 + 箭头），
 *   下区输入行（输入框 + 品牌蓝圆发送（IconSendOutline16 白箭头）+ 红圆停止白方块 rx=3）；
 * - 引擎维（EngineProbe，应用级）与会话维（live 流，对话级）双维解耦——P7 纠正；
 * - 发送：session.prompt mode=steer（运行中插话）/queue（空闲）；目标会话 = 展开态顶部
 *   下拉选择器（session.list 投影，第一项恒为「新会话」，空目标自动 session.create）；
 *   停止：session.cancel，仅工作中可用（P4 修复）；
 * - 动效：展开/收起 = 200ms 渐显；**无贴边 spring 吸附**（0.14.1 块I 拍板：松手即停在手指位置，
 *   只做四向钳制，距屏幕四边恒留 BALL_EDGE_MARGIN_DP；旧「吸附 Spatial 380/0.8」已删除）。
 * - 回归修复（2026-09-02 模拟器实测）：①展开弹输入法禁止系统 pan 抬高窗口
 *   （SOFT_INPUT_ADJUST_NOTHING—球+面板不再整体上跳）；②busy 会话感知（仅当前目标
 *   会话的 tool_call/turn_end 驱动，其它会话/陈旧行不置忙，杜绝 Deep diving 卡死）；
 *   ③目标会话选择器（#3）；④send 目标稳定 + session.create 回包不截断解析（#4）。
 *
 * 生命周期：OverlayController 起停（开关持久化 + 权限引导）；onDestroy 移除窗口并清零避让帧。
 *
 * 拆分布局（2026-09-05，纯搬移零行为变更，同包顶层协作类 + 构造注入服务引用，无静态单例）：
 * 光环维 → OverlayHalo（四态 drawable/setHalo/syncHalo/deriveHalo）；面板维 → OverlayPanel
 * （buildUnit 构建/渲染/状态模板/待答卡/应答）；live 流 → OverlayLiveFeed（FileObserver 事件
 * 分发 + F7 自动化避让）；主题 → OverlayTheme（色板/明暗）；隐藏态 → OverlayRecall（贴边召回条，
 * 0.14.9-preview 块J）。本文件保留：生命周期、三窗口 WindowManager 参数（隐藏态的第四个窗口
 * ——召回条——由 OverlayRecall 懒建）、拖动/钳制、隐藏/召回、探活与发送编排。
 */
class OverlayService : Service() {

  /** Debug-only read-only evidence; never a bridge/tool or release data surface. */
  override fun dump(fd: java.io.FileDescriptor, writer: java.io.PrintWriter, args: Array<out String>) {
    if (BuildConfig.DEBUG) writer.println("DSH_OVERLAY_V2_DUMP=" + (v2?.snapshotDiagnostics() ?: JSONObject().put("schemaVersion", 1).put("available", false)).toString())
  }

  internal lateinit var wm: WindowManager
  internal val main = Handler(Looper.getMainLooper())
  private var rootView: FrameLayout? = null      // 窗口根（球 + 展开区）
  private var ballView: View? = null             // 白球黑鲸（拖动手柄）
  internal var haloView: View? = null            // 环绕低饱和光环
  internal var rootParams: WindowManager.LayoutParams? = null
  // 双窗口（0.13.2 修复「互吞」）：光环独立成 FLAG_NOT_TOUCHABLE 纯视觉窗口，
  // 触摸命中区 = 球窗口（rootView），不再是 halo 大矩形（否则球周围 ~2940dp²
  // 空白+四角全是触摸黑洞，吞掉下层 WebView 手势——NOT_TOUCH_MODAL 只放行窗口外触摸）。
  internal var haloParams: WindowManager.LayoutParams? = null
  private var panelParams: WindowManager.LayoutParams? = null   // 展开面板独立窗口（键盘可原生顶起）
  internal var expanded = false

  // ── 球窗口尺寸（与球参数分离，供 clamping / halo 同步复用）──
  // 用 by lazy：Service 构造期 resources 尚为 null，字段初值若在构造时取会 NPE；
  // 首次访问（onCreate 后）才求值。
  internal val ballSizeDp by lazy { (34 * resources.displayMetrics.density).toInt() }
  /**
   * 贴边最小边距（dp）——**单一具名常量**（0.14.1 块I）：
   * 它同时是 ① 拖动钳制 `clampBallPos` 的四向最小边距；② 光环窗尺寸 `haloSizeDp` 的推导项。
   * 二者本是一个数（`app/src/test/.../OverlayHaloInvariantTest` 锁死整数恒等式
   * `haloSizeDp / 2 == ballSizeDp / 2 + edgeMarginPx`）——分散成两个字面量就会漂移，
   * 而 `edgeMarginPx < (8*density)` 会让光环窗左缘为负 → WMS 整窗平移 → 历史「偏心」回归。
   * **不得改小**：见 haloSizeDp 注释的定量推导。
   */
  internal val edgeMarginPx by lazy { (BALL_EDGE_MARGIN_DP * resources.displayMetrics.density).toInt() }
  // 光环窗口 = 2×(贴边 margin 8dp + 球半径 17dp) = 50dp：贴边时窗口恰好内切屏幕（x=0 对齐屏缘），
  // WMS 不再 clamp。旧 64dp 窗贴边越界 7dp 被 WMS 整窗平移回屏（dumpsys 实锤：请求 x=-14 → frame x=0），
  // 渐变中心内移 7dp =「吸边后球/光环不同心」（2026-09-05 用户实测）。渐变半径 24dp ≤ 25dp 半窗，视觉不变。
  internal val haloSizeDp by lazy { ballSizeDp + 2 * edgeMarginPx }

  // ── 引擎维/会话维状态（协作类经 internal 共享） ──────────────────
  internal var activeSessionId = ""              // 展开态目标会话（空 = 新会话）
  /** 用户是否显式钉住目标会话（0.13.5）：钉住后不自动跟随；面板关闭时解除。 */
  internal var userPinnedSession = false
  internal var engineRunning = false             // 引擎维（应用级）
  internal var sessionBusy = false               // 会话维（工作中）
  internal var toolCount = 0                     // 当前轮次工具调用数
  internal var turnStartedAt = 0L                // 运行时钟锚点
  // 乐观忙态置位时刻（0=无）：发送成功/应答提交后、live 事件（turn_start/tool_call）到来前的
  // 空窗补偿——live 流只有轮次中后段事件，此空窗内壳侧原本完全失聪（面板显示「空闲」，2026-09-05 实测回归）。
  internal var optimisticBusyAt = 0L
  /** 未确认的文本提交保留原 requestId/目标；未知结果不能解锁成一次新的发送。 */
  private var pendingTextSend: PendingOverlayTextSend? = null
  private var rpcLifecycleClosed = false
  internal var currentToolName = ""              // 当前运行工具（模板化显示：工具类型+概览）
  internal var currentToolSummary = ""           // 工具参数概览（args 提炼一行）
  internal var pendingKind = ""                  // 待用户处理态：question / approval / 空（updateBallOnly 派生）

  // ── 身份域切分（P0-1） ────────────────────────────────────────────────
  // 旧实现把 api-session/status 的 **agentId** 写进 activeSessionId（会话域），而源码注释与
  // docs/AGENTS/EXECUTION-MAP.md:292 都写明两者不是一回事：页面/会话列表给出真实 sessionId 之后，
  // 那个错误映射会把「发送」导向别的会话、让待答卡与完成位永不出现。现在两个域各一个字段，
  // **禁止互相赋值**：
  //  - currentAgentId：只服务忙态/待答归属匹配（来源 = $events api-session/status）；
  //  - currentSessionId：只服务 RPC 的 sessionId 字段（来源 = 页面宿主 API / session/list）；
  //  - activeSessionId 保留为「本次发送目标」（页面权威写入或用户在选择器里显式选择）。
  internal var currentAgentId = ""
  internal var currentSessionId = ""
  /** v2（entry_ui_v2）窗口编排层；开关关闭时为 null，一切走旧三窗实现。 */
  internal var v2: OverlayV2? = null
  /** 回滚仅拆UI；同一V2保留草稿、宿主票据、未知锁和live模型直到Service真正销毁。 */
  private var cachedV2: OverlayV2? = null
  private val legacyDrafts = HashMap<String, String>()
  private val legacyDraftBaselines = HashMap<String, String>()
  private var legacyDraftSessionId = ""
  /** 新会话目标工作区（v2 工作区药丸写入；null = 沿用 tempWorkspaceId()）。 */
  internal var targetWorkspaceIdOverride: String? = null
  /** live 事件转发口（v2 注册；null = 只有旧消费逻辑）。 */
  internal var liveSink: ((LiveEvent) -> Unit)? = null
  private val languagePrefs by lazy { getSharedPreferences(AppLanguage.PREFS, Context.MODE_PRIVATE) }
  private val languageListener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
    if (key == AppLanguage.KEY_MODE) main.post { if (!rpcLifecycleClosed) cachedV2?.onLanguageChanged() }
  }
  private val displayPrefs by lazy { OverlayV2.prefs(this) }
  private val displayListener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
    if (key == OverlayV2.KEY_ENTRY_UI_V2) main.post { switchOverlayUi() }
    else if (key == OverlayV2.KEY_ENTRY_STYLE) main.post { v2?.onEntryStyleChanged() }
  }

  /** 只重建 UI，不触及 watcher / mux / Agent；也是运行时开关的原子回滚路径。 */
  private fun switchOverlayUi() {
    if (rpcLifecycleClosed) return
    val useV2 = OverlayV2.enabled(this)
    if (useV2 && v2 != null) return
    if (!useV2 && v2 == null && rootView != null) return
    val wasHidden = hidden
    if (v2 == null) captureLegacyDraft()
    val suspendedDraft = v2?.suspendUi()
    v2 = null
    hidePanel()
    report.hideReport()
    recall.hide()
    removeWindow(rootView); rootView = null; rootParams = null
    removeWindow(haloView); haloView = null; haloParams = null
    if (useV2) {
      val existing = cachedV2
      val overlay = existing ?: OverlayV2(this).also { cachedV2 = it }
      v2 = overlay
      liveSink = overlay::onLiveEvent
      if (existing == null) overlay.start()
      val current = overlay.exportDraftSnapshot()
      val legacy = legacyDrafts[activeSessionId]
      if (legacy != null && shouldImportLegacyOverlayDraft(current.text, legacy, legacyDraftBaselines[activeSessionId])) {
        overlay.restoreDraftSnapshot(current.copy(text = legacy, selectionStart = legacy.length, selectionEnd = legacy.length))
      } else if (legacy != null && legacy != legacyDraftBaselines[activeSessionId] && legacy != current.text) {
        flashStatus(t("两份草稿均已保留，未覆盖当前输入", "Both drafts kept; current input was not overwritten"))
      }
      if (existing != null) overlay.resumeUi()
      overlay.onPendingChanged()
      overlay.onEngineRunning(engineRunning)
      if (wasHidden) overlay.hideEntry()
    } else {
      hidden = false
      buildRoot()
      if (panel.unitView == null) panel.buildUnit()
      legacyDraftSessionId = activeSessionId
      if (suspendedDraft != null && suspendedDraft.sessionId == activeSessionId) {
        val legacy = legacyDrafts[activeSessionId]
        val baseline = legacyDraftBaselines[activeSessionId]
        if (legacy == null || legacy == baseline || legacy == suspendedDraft.text) {
          legacyDrafts[activeSessionId] = suspendedDraft.text
          legacyDraftBaselines[activeSessionId] = suspendedDraft.text
        }
      }
      panel.inputBox?.setText(legacyDrafts[activeSessionId].orEmpty())
      if (wasHidden) hideBall()
      else if (suspendedDraft?.composerVisible == true) showPanel()
    }
  }

  private fun captureLegacyDraft() {
    if (v2 == null && panel.inputBox != null) legacyDrafts[legacyDraftSessionId] = panel.inputBox?.text?.toString().orEmpty()
  }

  // ── 协作类（同包顶层类，构造注入服务引用；均不在构造期解引用服务状态） ──
  private val halo = OverlayHalo(this)
  internal val panel = OverlayPanel(this)
  private val live = OverlayLiveFeed(this)

  // ── 块H（0.14.1）完成态卡片 + 报告栏 ──────────────────────────────
  /** 完成位（会话维、带消费标记）。**必须放在服务级字段**：面板收起态要能存活
   *  （hidePanel 会 removeView(unitView)，放视图状态里必丢）——详档 §3.2 判定 2。 */
  internal val completion = CompletionNotice()
  /** 报告栏（独立顶层窗口，不复用 unit 面板）。 */
  internal val report = OverlayReport(this)
  /** 隐藏态协作类（0.14.9-preview 块J）：球/光环离屏时贴在屏幕边缘的召回条。 */
  internal val recall = OverlayRecall(this)
  /**
   * 隐藏态（0.14.9-preview 块J）：球窗与光环窗已从 WindowManager 移除，屏上只剩召回条。
   *
   * **刻意不落盘**（无 prefs 键）：隐藏是「我现在不想看到它」的临时动作，服务重启/进程重建
   * 即回位；要长期不可见请用设置页开关（那条路径才持久化）。理由与反证见
   * docs/0.14.9-preview-OVERLAY-BALL-HIDE.md §4「明确不做」。
   */
  internal var hidden = false
  /** 面板是否被用户手势占用（长按状态行期间）——自动收起守卫，同族于 hasDraft()。 */
  internal var panelOccupied = false

  /** 块H-A1：本次展开期要显示的完成态文案（"" = 回常态）。
   *  **带会话比对**（详档 §3.2「目标会话切换清除」）：完成位归属别的会话则不呈现。 */
  internal fun completionLabel(): String = completion.activeLabelFor(activeSessionId)

  /** 块H-A1：目标会话切换（详档 §3.2 复位时机）——完成位归属别的会话即清除。 */
  internal fun onTargetSessionChanged(newSessionId: String) {
    if (v2 == null && legacyDraftSessionId != newSessionId) {
      captureLegacyDraft()
      legacyDraftSessionId = newSessionId
      panel.inputBox?.setText(legacyDrafts[newSessionId].orEmpty())
    }
    cachedV2?.onSessionChanged()
    if (completion.onTargetSessionChanged(newSessionId)) {
      // 文案已失效：面板展开态需立即重绘回常态（否则残留文案要等下一次事件才消失）。
      if (expanded) updateBallOnly()
    }
  }

  /** 块H-A1：新一轮开始（api-session/status running=true 或任一 tool_call）——完成位立即回常态。 */
  internal fun onTurnStart() = completion.onTurnStart()

  /** 块H-A1：轮次结束（.live.ndjson turn_end）——带 ok/kind 的**语义标签**（更精确）。 */
  internal fun onTurnEnd(sessionId: String, label: String) = completion.onTurnEnd(sessionId, label)

  /** 块H-A1：权威完成信号（api-session/status running=false）——**不覆盖**已有语义标签。 */
  internal fun onAuthoritativeIdle(key: String) = completion.onAuthoritativeIdle(key, COMPLETION_DEFAULT_LABEL)

  // 职责外移后的委托入口（调用点保持原形态）
  internal fun setHalo(h: Halo) = halo.setHalo(h)
  internal fun deriveHalo(): Halo = halo.deriveHalo()
  private fun syncHalo() = halo.syncHalo()
  internal fun updateBallOnly() = panel.updateBallOnly()

  override fun onBind(intent: Intent?): IBinder? = null

  /** 明暗切换 + 旋转/分辨率变化：换肤，并重算窗口坐标（治旋转/分屏后球出屏消失）。 */
  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    // v2：转屏/分屏/折叠后所有 v2 窗口按新几何重算（旧实现只重定位球与面板，卡片/药丸/输入不会动）。
    cachedV2?.onConfigurationChanged()
    if (expanded) panel.applyThemeColors()
    // P5-3：空闲态光环按主题取色，而 haloView 的 drawable 是手工构造的（不随 uiMode 自动更新）
    // ——不在此重刷就会出现「切到深色后空闲光环仍是浅色主题的灰」。
    halo.refreshTheme()
    // 块J：召回条的底色同源色板（切深浅色不能让它留在旧主题的灰）。
    recall.refreshTheme()
    // 旋转后旧的 x/y 可能超出新屏幕（竖屏拖到 y≈1400，转横屏 1600×900 后 y>900 → 球出屏消失）。
    val p = rootParams ?: return
    clampBallPos(p)
    if (hidden) {
      // 隐藏态：球/光环不在 WindowManager 里，updateViewLayout/syncHalo 对它们只会抛异常
      // （被各处的 try 吞掉，但那是噪声不是路径）。这里唯一的真活是让条在新屏幕重新贴边——
      // 竖屏贴右缘的条转到横屏后 x 会小于新屏宽，整条悬在屏中间 = 召回条不再是「贴边拉手」。
      recall.reposition(p.x, p.y, ballSizeDp)
      return
    }
    try { rootView?.let { wm.updateViewLayout(it, p) } } catch (_: Exception) {}
    syncHalo()
    // 展开中的面板要按新屏幕重算窗口宽度（只重定位不改宽 = 竖屏宽带到横屏、或横屏宽溢出竖屏）。
    if (expanded) {
      val pp = panelParams
      val u = panel.unitView
      if (pp != null && u != null) {
        pp.width = panelWindowWidth()
        try { wm.updateViewLayout(u, pp) } catch (_: Exception) {}
      }
    }
    positionPanel()
    emitFrame()
  }

  override fun onCreate() {
    super.onCreate()
    instance = this
    TaskLiveNotification.refreshAll(this)
    wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
    // 窗口集合二选一：开关开 = v2 接管（入口/卡片/药丸/输入区），关 = 旧三窗（回滚第一手段）。
    // 两套窗口不得同时存在：同屏 overlay 窗口数直接决定残窗风险（implementation-plan §14）。
    displayPrefs.registerOnSharedPreferenceChangeListener(displayListener)
    languagePrefs.registerOnSharedPreferenceChangeListener(languageListener)
    switchOverlayUi()
    live.startWatcher()
    scheduleProbe()
    panel.startMux()
    // 常驻 INFINITE 动画（光环呼吸 / 待答呼吸 / 状态行扫光）订阅动效开关：
    // 用户可能在动画跑起来之后才去系统设置关动画，订阅后能立刻停。
    halo.startMotionWatch()
    panel.startMotionWatch()
  }

  /**
   * 只认显式启动。引擎没开、用户把任务从最近任务里划掉时，Activity 与 EngineService
   * 可能都不在进程里（EngineService 只在引擎启动流里起），没人替悬浮球执行生命周期清理；
   * 系统按默认 START_STICKY 把本服务重建，新的服务实例会重新建窗 —— 现场就是「球消失一下
   * 又冒出来」。重建投递没有原始 Intent（intent == null），此时自停，不留下无人认领的窗口。
   *
   * 注意：不能据此宣称「onCreate 一次都没跑」—— 系统重建服务时函数返回前已经走过一次
   * onCreate，窗口可能有极短一瞬。这里收紧的是服务与窗口不再存活。
   */
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent == null) {
      stopSelf()
      return START_NOT_STICKY
    }
    return START_NOT_STICKY
  }

  /**
   * 划掉**主任务** = 主动关闭：自停，由 onDestroy 统一撤窗（三条路径都走同一个收口）。
   * 引擎没开时 Activity/EngineService 可能都不在进程里，不能指望它们替本服务收尾。
   *
   * 但不能只看「有任务被移除」就自停：取件代理（[OverlayAttachProxyActivity]）用独立
   * taskAffinity 起一个只存在一两秒的透明任务，picker 一关它就消失，系统随后回调本服务。
   * 现场实测：点「文件」取件后浮窗连球带窗全部消失，草稿同时被清空——取件把悬浮窗整个拆了。
   * 所以这里只认包内**主任务**（MAIN/LAUNCHER）的移除，代理任务或系统取件的任务消失时保持浮窗。
   */
  override fun onTaskRemoved(rootIntent: Intent?) {
    super.onTaskRemoved(rootIntent)
    if (!isMainTaskIntent(rootIntent)) return
    stopSelf()
  }

  override fun onDestroy() {
    probeExecutor.shutdownNow()
    rpcLifecycleClosed = true
    pendingTextSend?.releaseCallbacks()
    pendingTextSend = null
    if (instance === this) { instance = null; TaskLiveNotification.refreshAll(this) }
    // 动效开关订阅必须在窗口拆除前注销，否则 ContentObserver 会持有已销毁的 View。
    halo.stopMotionWatch()
    panel.stopMotionWatch()
    live.stopWatcher()
    displayPrefs.unregisterOnSharedPreferenceChangeListener(displayListener)
    languagePrefs.unregisterOnSharedPreferenceChangeListener(languageListener)
    liveSink = null
    // v2 窗口必须逐槽收口（入口/卡片/药丸/输入区共 4 个窗口；漏一个就是「服务没了、屏上还留着窗」）。
    cachedV2?.destroy()
    cachedV2 = null
    v2 = null
    legacyDrafts.clear()
    legacyDraftBaselines.clear()
    panel.destroy()
    // 块H-A2：报告栏是独立顶层窗口，必须在此收口（纪律同 panel.closePicker/unitView）。
    report.hideReport()
    // 块J：召回条同样是独立顶层窗口，必须在此收口（同上纪律）——漏了就是「服务没了、
    // 屏上还留一条谁也不认领的拉手」的残窗（FX-212.1 的同形缺陷）。
    recall.hide()
    // 避让帧清零（页面恢复全宽）
    frameConsumer?.invoke("var b=document.body||document.documentElement;b.style.paddingRight='0px';b.style.paddingBottom='0px';true;")
    removeWindow(rootView); rootView = null
    removeWindow(haloView); haloView = null
    removeWindow(panel.unitView); panel.unitView = null
    main.removeCallbacksAndMessages(null)
    super.onDestroy()
  }

  // ── 窗口构建 ──────────────────────────────────────────────────────

  private fun buildRoot() {
    val dp = resources.displayMetrics.density
    val ballSize = ballSizeDp
    val haloSize = haloSizeDp

    // 白球：白底圆 + 黑鲸鱼（ic_launcher_foreground.png，bbox 裁剪 x[102..328] y[130..300] 居中，撑 76%）
    val icon = resources.getDrawable(R.drawable.ic_launcher_foreground, null)
    val whale = ImageView(this).apply {
      setImageDrawable(icon)
      scaleType = ImageView.ScaleType.MATRIX
      // 432 画布中内容 bbox (102,130)-(328,300)，裁剪后居中；内容宽 227/高 171，
      // 目标 = 球径 76% 留衬线（34dp 球 → 图标 ~26×19.6dp）
    }
    val ball = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(Color.WHITE) }
      addView(whale, LinearLayout.LayoutParams((26 * dp).toInt(), (20 * dp).toInt()))
    }
    // 应用裁剪矩阵：内容 bbox → 目标大小，居中
    val srcW = 227f; val srcH = 171f
    val dstW = (26 * dp).toFloat(); val dstH = (20 * dp).toFloat()
    val sx = dstW / srcW; val sy = dstH / srcH
    val scale = minOf(sx, sy)
    val dx = (dstW - srcW * scale) / 2f - 102f * scale
    val dy = (dstH - srcH * scale) / 2f - 130f * scale
    whale.imageMatrix = android.graphics.Matrix().apply { setScale(scale, scale); postTranslate(dx, dy) }
    ballView = ball

    // 球窗口 = 球尺寸（整个窗口就是可触摸的球，无空白吞区 → 「互吞」根治）。
    val root = FrameLayout(this).apply { addView(ball, FrameLayout.LayoutParams(ballSize, ballSize)) }
    val params = WindowManager.LayoutParams(
      ballSize, ballSize,
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      // #1 修复：展开弹输入法时禁止系统 pan/抬高整个 overlay 窗口（球+面板一起跳）。
      softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
      // 初始右上角贴边：球右缘留 12dp 缝（窗口=球尺寸）。
      x = (resources.displayMetrics.widthPixels - ballSize - (12 * dp).toInt()).coerceAtLeast(0)
      y = (resources.displayMetrics.heightPixels / 3)
    }
    rootParams = params

    // 光环独立窗口：FLAG_NOT_TOUCHABLE（不参与触摸命中 → 触摸穿透到其下层 WebView，
    // 光环本身不再吞任何手势）。视觉光晕中心 = 球窗口中心；渐变半径 24dp（haloGlowPx）——
    // 球贴边时球心距屏边 25dp > 24dp，光晕圆完整在屏内（治「吸附后光圈与球错位」）。
    // F8 z 序修复（2026-09-05 真机实测）：光环窗必须先于球窗 addView——同 TYPE_APPLICATION_OVERLAY
    // 窗口 z 序按添加顺序、后加者在上，旧顺序辉光整窗盖住球面（「不是一圈氛围光而是整个球变红」）。
    // z 序约定：状态切换只走 setHalo()/syncHalo()（换 drawable/updateViewLayout，不改 z 序），
    // 三窗口生命周期内禁止 remove/re-add 重排。**唯一例外**是隐藏/召回这一对（块J，0.14.9-preview）：
    // hideBall 移除球+光环、recallBall 按同一顺序（先光环后球）重新 add——例外被写死在一个函数里，
    // 顺序在 recallBall 内有注释与契约测试守着，不是「谁想重排都可以」。
    val halo = View(this).apply { background = this@OverlayService.halo.newHaloDrawable(Halo.IDLE) }
    haloView = halo
    val haloP = WindowManager.LayoutParams(
      haloSize, haloSize,
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      // 光环窗口同样禁系统 IME pan（默认 adjust=pan 会在键盘弹出时搬动光环窗口 → 错位）。
      softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
      // 中心对齐球窗口中心：halo.x = ball.x + ball/2 - halo/2
      x = params.x + ballSize / 2 - haloSize / 2
      y = params.y + ballSize / 2 - haloSize / 2
    }
    haloParams = haloP
    try { wm.addView(halo, haloP) } catch (_: Exception) {}

    wm.addView(root, params)
    rootView = root
    attachBallTouch(ball)
    // 键盘顶起面板：由独立面板窗口的系统 ADJUST_PAN 原生实现（showPanel 注释）。
    // 球窗口收不到 IME insets（与键盘零相交的窗口系统不派发，实测 bottom=0 visible=false），
    // 旧自监听方案已废。
    emitFrame()
  }

  // ── 展开/收起（200ms 渐显；无 spring 动画——0.14.1 块I 起贴边 spring 亦已删除） ──

  /** Notification tap only wakes an already enabled panel; never launch the app or request permission. */
  internal fun openTaskPanel() {
    if (!OverlayController.isEnabled(this)) return
    if (hidden) recallBall()
    val current = v2
    if (current != null) current.showCard() else showPanel()
  }

  private fun togglePanel() {
    if (expanded) hidePanel() else showPanel()
  }

  /**
   * 面板窗口宽度：屏宽减去悬浮球与两侧留白，封顶 400dp。
   *
   * 必须是**每次都要重算的函数**而不是 showPanel() 里的一次性局部量：本服务的两个 Activity 都声明了
   * `configChanges="orientation|screenSize|screenLayout"`（不重建），所以「转屏时还开着的面板」
   * 没有任何人替它换宽度——竖屏开的 354dp 面板转到横屏仍是 354dp（白送 2/3 屏幕不用），
   * 横屏开的 400dp 面板转到竖屏则直接超出可用宽（`displayMetrics.widthPixels - 球 - 边距`）。
   */
  private fun panelWindowWidth(): Int {
    val dp = resources.displayMetrics.density
    return (resources.displayMetrics.widthPixels - ballSizeDp - (64 * dp).toInt()).coerceAtMost((400 * dp).toInt())
  }

  private fun showPanel() {
    if (expanded) return
    val dp = resources.displayMetrics.density
    if (panel.unitView == null) panel.buildUnit()
    val unit = panel.unitView ?: return
    expanded = true
    // 块H-A1「首次打开」：消费完成位——本次展开期常驻显示 A1 文案，下次收起再打开即回常态
    // （详档 §3.2 判定 1：用户口径是「首次打开」，永久常驻会让「首次」二字失去意义）。
    completion.consume()
    // 面板独立窗口（2026-09-03 键盘顶起重构）：IME insets 只随「与键盘相交的窗口」派发——
    // 球窗口贴顶时与键盘零相交（实测 ime bottom=0 visible=false），自监听原理性收不到。
    // 改面板独立窗口：focusable + ADJUST_PAN（默认），系统原生把面板整体顶到键盘上方、
    // 收起自动回位（v1「球+面板一起上跳」因两者分离而根治）；球窗口恒 NOT_FOCUSABLE 不动。
    // 面板宽度显式给窗口（WRAP_CONTENT + 子级 weight 会塌陷成最小宽）：见 panelWindowWidth()。
    val panelW = panelWindowWidth()
    val pp = WindowManager.LayoutParams(
      panelW, ViewGroup.LayoutParams.WRAP_CONTENT,
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
      // NOT_TOUCH_MODAL：面板矩形外的触摸照常穿透（球/WebView 不受阻）；可聚焦才能弹输入法。
      WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      // 键盘顶起：系统原生 pan——面板窗口整体抬到键盘上方，键盘收起自动回位。
      softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_PAN
    }
    panelParams = pp
    positionPanel()
    panel.refreshSessionPicker()
    unit.visibility = View.VISIBLE
    // P0-2：addView 失败必须回执 + 回滚 expanded——旧实现把异常吞掉，而 expanded 已经是 true，
    // 结果就是「点球没反应」且后续所有状态机都以为面板开着。
    if (!addOverlayWindow(unit, pp)) {
      expanded = false
      panelParams = null
      unit.visibility = View.GONE
      flashStatus(t("面板打开失败，请检查悬浮窗权限", "Could not open the panel; check overlay permission"))
      return
    }
    unit.post { positionPanel() }   // 首帧拿到真实宽高后再精确对位一次
    unit.alpha = 0f
    unit.animate().alpha(1f).setDuration(200).start()
    renderPanelOnly()
    if (sessionBusy) panel.statusText?.let { ShimmerTextView::class.java.cast(it).setShimmering(true) }
    emitFrame()
  }

  /** 面板窗口贴球对位：优先放球右侧；放不下翻到球左侧；y 贴球顶、超高时收进屏内。 */
  private fun positionPanel() {
    val p = rootParams ?: return
    val pp = panelParams ?: return
    val u = panel.unitView ?: return
    val dp = resources.displayMetrics.density
    val w = resources.displayMetrics.widthPixels
    val h = resources.displayMetrics.heightPixels
    val uw = if (u.width > 0) u.width else pp.width.coerceAtLeast(1)
    val uh = if (u.height > 0) u.height else (300 * dp).toInt()
    val gap = (4 * dp).toInt()
    val right = p.x + ballSizeDp + gap
    pp.x = if (right + uw <= w - gap) right else (p.x - uw - gap).coerceAtLeast(gap)
    pp.y = p.y.coerceIn(gap, (h - uh - gap).coerceAtLeast(gap))
    if (u.parent != null) try { wm.updateViewLayout(u, pp) } catch (_: Exception) {}
  }

  internal fun hidePanel() {
    if (!expanded) return
    expanded = false
    // 0.13.5：关闭面板解除「钉住」——下次展开重新跟随正在工作的会话
    userPinnedSession = false
    // FX-212.1（B4）：会话选择器是**独立顶层窗口**（OverlayPanel.pickerWindow，0.13.8 G2 起
    // 不再挂在面板窗口里），收起面板必须一并收口。旧实现只 removeView(unitView)：展开面板 →
    // 点会话行 → 不选任何条 → 收起后选择器窗口留在屏上（dumpsys window 可见该 type=2038 窗口）。
    // 收口放在 unitView 早退之前，避免「面板视图缺失但选择器仍在」时漏收。
    // 注：onDestroy 路径（覆盖层随进程终止的回收时机）按 U-1 真机结论暂不改，只登记。
    panel.closePicker()
    // 块H-A2：报告栏同样在 unitView 早退之前收口（FX-212.1 纪律——防「面板视图缺失但子窗口仍在」）。
    report.hideReport()
    panelOccupied = false
    // 块H-A1：结束本次完成态展示（完成位已在 showPanel 消费时清空，故下次打开回常态）。
    completion.onPanelHidden()
    val unit = panel.unitView ?: return
    unit.visibility = View.GONE
    try { if (unit.parent != null) wm.removeView(unit) } catch (_: Exception) {}
    panelParams = null
    panel.statusText?.let { ShimmerTextView::class.java.cast(it).setShimmering(false) }
    emitFrame()
  }

  // ── 隐藏 / 召回（0.14.9-preview 块J）────────────────────────────────

  /**
   * 进入隐藏态（面板顶部行「隐藏」入口 → 本函数）：**球和光环从屏上消失**，只留一条贴边召回条。
   *
   * 三步，顺序有讲究：
   *  ① `hidePanel()`——面板是 focusable 窗口，先收（用户按的按钮就在面板上，收了面板才谈得上
   *     「球消失」；hidePanel 幂等，未展开时是空操作）；
   *  ② 球窗、光环窗 `removeView`——**移除而不是 alpha/visibility**（理由见 OverlayRecall 类注释，
   *     一句话：留在 WindowManager 里的不可见窗口照样吃触摸）；
   *  ③ 按球的最后位置把召回条贴到最近的水平边缘（球被移除前先把 x/y 读出来，否则不知道贴哪边）。
   *
   * 服务**不停**：探活 / MuxClient / live 流照常跑（召回时状态是最新的，不需要重建），
   * engineRunning 等字段也照常维护——这也是「隐藏」与设置页开关（停服务）的本质区别。
   * 幂等：已在隐藏态时直接返回，重复触发不会在屏上留第二条。
   */
  internal fun hideBall() {
    if (hidden) return
    // v2：入口的隐藏/召回由 v2 自己收口（v1 的球/光环窗口在 v2 下根本不存在）。
    if (v2 != null) {
      v2?.hideEntry()
      return
    }
    val p = rootParams
    hidePanel()
    hidden = true
    removeWindow(rootView)
    removeWindow(haloView)
    recall.show(p?.x ?: 0, p?.y ?: 0, ballSizeDp)
    emitFrame()
  }

  /**
   * 退出隐藏态（点召回条 → 本函数）：收条 → 球窗/光环窗按 **F8 z 序**重新入窗 → 复位光环。
   *
   * z 序是本函数唯一容易写错的地方：同 TYPE_APPLICATION_OVERLAY 的窗口按 addView 顺序叠，
   * **后加者在上**。光环必须先 add、球后 add（buildRoot 的既有顺序），否则辉光整窗盖住球面
   * ——那是 2026-09-05 真机实测过的回归（「不是一圈氛围光而是整个球变红」）。
   *
   * 球落在**条所在的那条边**（不是条的原 x——条贴边、球有自己的 edgeMargin），落点由纯函数
   * `recallBallPlacement` 给出，与 clampBallPos 同边界，保证召回后还能正常拖动。
   */
  internal fun recallBall() {
    if (!hidden) return
    if (v2 != null) {
      v2?.restoreEntry()
      return
    }
    hidden = false
    val spot = recall.ballPlacementForRecall(ballSizeDp, edgeMarginPx)
    recall.hide()
    val rp = rootParams
    if (rp != null && spot != null) {
      rp.x = spot[0]
      rp.y = spot[1]
      clampBallPos(rp)
    }
    haloView?.let { h -> haloParams?.let { hp -> try { wm.addView(h, hp) } catch (_: Exception) {} } }
    rootView?.let { r -> rp?.let { params -> try { wm.addView(r, params) } catch (_: Exception) {} } }
    syncHalo()
    setHalo(deriveHalo())
    emitFrame()
  }

  // ── 拖动 / 四向钳制（0.14.1 块I：不再吸附边缘） ────────────────────

  private fun attachBallTouch(ball: View) {
    val touchSlop = android.view.ViewConfiguration.get(this).scaledTouchSlop
    var downX = 0f; var downY = 0f
    var startX = 0; var startY = 0
    var moved = false
    // 球窗口 = 球尺寸，无 halo 偏移（inset = 0）。MOVE 每帧更新球窗口 + 同步光环窗口
    // （halo 是独立 NOT_TOUCHABLE 窗口，若 MOVE 只 translation 跟手、halo 不跟 → 光圈不跟随；
    //  实测「光圈不随图标运动」即此）。每帧 updateViewLayout 对 34dp 小窗可接受。
    ball.setOnTouchListener { v, ev ->
      val p = rootParams ?: return@setOnTouchListener false
      when (ev.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          downX = ev.rawX; downY = ev.rawY
          startX = p.x; startY = p.y
          moved = false
          true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = ev.rawX - downX; val dy = ev.rawY - downY
          if (!moved && (Math.abs(dx) > touchSlop || Math.abs(dy) > touchSlop)) moved = true
          if (moved) {
            p.x = (startX + dx).toInt()
            p.y = (startY + dy).toInt()
            clampBallPos(p)
            try { wm.updateViewLayout(v.parent as View, p) } catch (_: Exception) {}
            syncHalo()
            positionPanel()
          }
          true
        }
        MotionEvent.ACTION_UP -> {
          if (!moved) { togglePanel(); return@setOnTouchListener true }
          p.x = (startX + (ev.rawX - downX)).toInt()
          p.y = (startY + (ev.rawY - downY)).toInt()
          clampBallPos(p)
          try { wm.updateViewLayout(v.parent as View, p) } catch (_: Exception) {}
          syncHalo()
          positionPanel()
          // 0.14.1 块I：松手停在手指处——吸附动画（springSnapToEdge）已删除，
          // 唯一的边界约束是上面 clampBallPos 的四向 edgeMarginPx。
          emitFrame()
          true
        }
        MotionEvent.ACTION_CANCEL -> { moved = false; true }
        else -> false
      }
    }
  }

  /** 把**窗口**坐标 clamp 到屏幕内（治「拖出屏消失」；四向，含上下界）。
   *  窗口宽/高在运行期恒为球尺寸（0.14.1 块I 更正：展开面板自 0.13.3 起是**独立窗口**
   *  ——`showPanel()` 自建 `WindowManager.LayoutParams` 并 `wm.addView(unit, pp)`，
   *  `rootParams.width/height` 全文件再无赋值；旧注释称「展开态窗口=球+面板 ~836px」已过期）。
   *  仍按 `p.width/p.height` 取界而非硬编码球径——保留对「窗口尺寸将来变大」的鲁棒性。 */
  private fun clampBallPos(p: WindowManager.LayoutParams) {
    val w = resources.displayMetrics.widthPixels
    val h = resources.displayMetrics.heightPixels
    val margin = edgeMarginPx
    val winW = if (p.width > 0) p.width else ballSizeDp
    val winH = if (p.height > 0) p.height else (rootView?.height ?: ballSizeDp)
    p.x = p.x.coerceIn(margin, (w - winW - margin).coerceAtLeast(margin))
    p.y = p.y.coerceIn(margin, (h - winH - margin).coerceAtLeast(margin))
  }

  // ── 乐观忙态（发送/应答空窗补偿） ─────────────────────────────────

  /** 乐观置忙：发送成功/应答提交后立即亮工作态，补 live 事件到来前的空窗；
   *  45s 内无任何目标会话 live 事件则由探活 tick 回退空闲（轮次未真正启动的兜底）。 */
  internal fun markBusyOptimistic() {
    if (!sessionBusy) { sessionBusy = true; turnStartedAt = System.currentTimeMillis() }
    optimisticBusyAt = System.currentTimeMillis()
    updateBallOnly()
  }

  /** issue #133：完成后自动收起面板（默认开，可在 overlay_display prefs 关掉）。 */
  internal fun autoCollapseOnDone(): Boolean = try {
    getSharedPreferences("overlay_display", MODE_PRIVATE).getBoolean("auto_collapse_on_done", true)
  } catch (_: Exception) {
    true
  }

  /** 探活 tick 调用：乐观忙态超时未获 live 事件确认则回退。返回 true 表示发生了回退。 */  private fun optimisticBusyExpired(): Boolean {
    if (optimisticBusyAt == 0L) return false
    if (System.currentTimeMillis() - optimisticBusyAt <= 45_000L) return false
    optimisticBusyAt = 0L
    sessionBusy = false
    return true
  }

  // ── 官方忙态锚点（0.13.3 D6/W3） ─────────────────────────────────

  /**
   * 临时工作区 workspaceId（0.13.5）：读 `home/.dsh/storages/workspace.json`，取 title=临时工作区 的条目
   * （读不到则退回第一个工作区；再读不到返回 null → 走引擎默认）。用途：悬浮球「新会话」必须落临时工作区，
   * 否则在侧边栏显示为「未分组」（用户 2026-09-10 实测点名）。
   */
  internal fun tempWorkspaceId(): String? {
    return try {
      val file = java.io.File(filesDir, "home/.dsh/storages/workspace.json")
      if (!file.isFile) return null
      val tables = JSONObject(file.readText()).optJSONObject("tables")?.optJSONObject("workspaces") ?: return null
      var fallback: String? = null
      for (key in tables.keys()) {
        val entry = tables.optJSONObject(key) ?: continue
        if (fallback == null) fallback = key
        if (entry.optString("title") == "临时工作区") return key
      }
      fallback
    } catch (_: Throwable) {
      null
    }
  }

  /**
   * api-session/status emit（$events 流，args=[agentId, running]）——引擎 agent 运行态
   * 官方信号，取代旧 bridge turn_start 专门行（0.1.4 起退役）。running=true 即确认
   * 乐观忙态（optimisticBusyAt 清零）；running=false 等价 turn_end 回空闲。
   * 会话感知与 live 流一致：无目标会话=全部接受，有目标=仅该会话。
   */
  internal fun matchesTargetAgent(agentId: String): Boolean =
    activeSessionId.isEmpty() || agentId == activeSessionId ||
      (currentAgentId.isNotEmpty() && agentId == currentAgentId)

  internal fun applyAgentStatus(agentId: String, running: Boolean) {
    // P0-1：agentId 只进 agent 域，**不再写 activeSessionId**（旧代码把两者当同一个东西；
    // 评审依据见 docs/AGENTS/EXECUTION-MAP.md:292 与 investigation.md §4 的缺陷表）。
    // status 的 id 只能用于匹配，不可写入会话发送目标。已选 A 时绝不接受 B 的忙态。
    val targeted = matchesTargetAgent(agentId)
    if (targeted && agentId.isNotEmpty()) currentAgentId = agentId
    // 忙态归属：单引擎模型下 agent 事件就是本机唯一在跑的对话；会话域已知时要求能对上，
    // 避免别的会话陈旧行把状态点亮后卡死（#2 的原始诉求）。
    // 0.13.8 G1-5（缺陷 B-5）：pending 清理与「渲染谁」解耦——running=false 对该 agentId
    // 无条件清 pending（否则目标一换，过期卡片永生）；targeted 只影响下面的忙态渲染。
    if (!running) {
      panel.dropPendingFor(agentId)
    }
    if (!targeted) return
    cachedV2?.onAgentStatus(agentId, running)
    if (running) {
      optimisticBusyAt = 0L
      if (!sessionBusy) { sessionBusy = true; turnStartedAt = System.currentTimeMillis() }
      // 块H-A1：新一轮开始 → 清除旧完成位（否则 A 轮完成后 B 轮进行中仍显示「已完成」）。
      onTurnStart()
      setHalo(Halo.WORKING)
    } else {
      optimisticBusyAt = 0L
      sessionBusy = false
      toolCount = 0
      currentToolName = ""; currentToolSummary = ""
      // issue #133：会话完成 → 该会话的待答/待审批项已过期，先清掉（否则球停在琥珀
      // 「等待你的回答…」）；再按设置把已展开的过期面板自动收起。
      val dropped = panel.dropPendingFor(agentId)
      // 块H-A1：**权威完成信号**置位完成位（详档 §3.1 首选）。必须在自动收起之前置位：
      // 自动收起是默认路径，用户此刻还没看到面板，完成位要能存活到下次点球重开。
      // 注意：本处的键沿用既有 targeted 逻辑用的 agentId（源码明文警告 agentId != sessionId，
      // 该映射未确证——详见文件头与 docs 的登记；此处仅保持与既有会话感知一致，不新造映射）。
      onAuthoritativeIdle(activeSessionId.ifEmpty { agentId })
      // 面板此刻已展开 = 用户「已经看到了」→ 直接消费并展示（否则 autoCollapseOnDone 关闭时
      // 展开态会永远不显示完成文案：consume 只挂在 showPanel 上）。
      if (expanded) completion.consume()
      setHalo(deriveHalo())
      if (expanded && autoCollapseOnDone() && !panel.hasDraft() && !panelOccupied) {
        main.postDelayed({
          if (expanded && !sessionBusy && pendingKind.isEmpty() && !panelOccupied) {
            hidePanel()
            if (dropped) flashStatus(t("已完成", "Done"))
          }
        }, 900)
      } else if (dropped && expanded) {
        flashStatus(t("已完成", "Done"))
      }
    }
    if (expanded) panel.updateBallOnly() else updateBallOnly()
  }

  // ── 引擎探活（引擎维，应用级） ────────────────────────────────────

  private val probeExecutor = Executors.newSingleThreadScheduledExecutor { task ->
    Thread(task, "dsh-overlay-engine-probe")
  }

  private fun scheduleProbe() {
    // Keep the periodic worker off the UI thread, including subsequent probe scheduling.
    probeExecutor.scheduleWithFixedDelay({ probeEngine() }, 0, 10, TimeUnit.SECONDS)
  }

  private fun probeEngine() {
    val running = EngineProbe.check().optBoolean("running", false)
    main.post {
      if (instance !== this) return@post
      engineRunning = running
      // 引擎从离线恢复在线时状态行必须自己改回去（2026-10-29 真机缺陷）：探活 tick 只在
      // `!running` 分支里直接改文案，恢复在线时**没有任何人**把它改回来 —— 面板开着、引擎已经起来，
      // 状态行仍写着「引擎离线」，只有关掉重开面板才变（用户会以为引擎挂了去重启）。
      // 走分支链刷新：完成态/待答态/忙态的让位规则全在 updateBallOnly() 里，不能在这里另写判断。
      if (expanded && running) panel.updateBallOnly()
      // 乐观忙态 45s 未获 live 事件确认 → 回退空闲（轮次未真正启动，如引擎拒绝/会话异常）
      if (optimisticBusyExpired() && expanded) updateBallOnly()
      // 必须走 deriveHalo()：此 tick 每 10s 一次，自带判定会漏 PENDING 把待答光环盖回白色
      setHalo(deriveHalo())
      cachedV2?.onEngineRunning(running)
      if (expanded && !running) {
        // 块H-A1：完成态分支在 updateBallOnly 的分支链里**优先于** else 常态分支（详档 §5.1），
        // 而本处是绕过分支链的直接赋值——两者必须同口径，否则完成文案会被每 10s 的探活
        // tick 覆写成「引擎离线」。故有完成文案时交由分支链负责（详档 §6.3 回归面）。
        // S2-14（本批修）：**待答态同样要排除**。旧判据只看完成文案，于是球处在
        // 「等待你的回答…」（question/approval 待处理）时，只要引擎此刻探活失败，
        // 这句最要紧的话就被 tick 覆写成「引擎离线」——用户正要作答的提示被抹掉。
        // 判据统一：有更具体的话要说（完成态 / 待答态）时，本处一律让位给分支链。
        if (completionLabel().isEmpty() && pendingKind.isEmpty()) {
          panel.statusText?.let { ShimmerTextView::class.java.cast(it).setShimmering(false); it.setTextColor(0xFFE04848.toInt()); it.text = UiText.t(this@OverlayService, "引擎离线", "Engine offline") }
        }
      }
    }
  }

  // ── 停止 / 发送（P4 修复 + 插话） ─────────────────────────────────

  internal fun postRpc(method: String, payload: JSONObject, onResult: (Int, String) -> Unit) {
    Thread {
      var code = -1; var body = ""
      try {
        // 0.13.3 W9 对账：0.1.2-rc.1 网关 wire = POST /api/<ns>/<method>（斜杠式端点）+
        // payload = {args:{<wire 参数名>:<值>}}（Typert 描述符强校验，缺 args 即
        // "Remote payload must contain exactly one plain-object args field"）。
        // 调用方传的 payload = 参数值对象（session/list={_request:{…}}、其余={request:{…}}）。
        val rpcId = "overlay-" + java.util.UUID.randomUUID().toString()
        val envelope = JSONObject()
          .put("type", "client-request")
          .put("rpcId", rpcId)
          .put("method", method)
          .put("payload", JSONObject().put("args", payload))
        code = -1
        // 0.13.3 W2: one cookie round-trip — on 401 refresh the cookie and retry once.
        for (attempt in 0..1) {
          val conn = URL(EngineEndpoint.url + "/api/" + method).openConnection(java.net.Proxy.NO_PROXY) as HttpURLConnection
          conn.requestMethod = "POST"
          conn.doOutput = true
          conn.connectTimeout = 3000
          conn.readTimeout = 8000
          conn.setRequestProperty("content-type", "application/json")
          EngineAuth.attach(applicationContext, conn)
          conn.outputStream.use { it.write(envelope.toString().toByteArray(Charsets.UTF_8)) }
          code = conn.responseCode
          if (code == 401 && attempt == 0) {
            conn.disconnect()
            EngineAuth.handleUnauthorized(applicationContext)
            continue
          }
          body = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() } ?: ""
          conn.disconnect()
          break
        }
        if (code == 200 && !overlayRpcReplyMatches(body, rpcId)) code = -1
      } catch (e: Exception) {
        code = -1; body = e.message ?: "网络异常"
      }
      main.post { if (!rpcLifecycleClosed) onResult(code, body) }
    }.start()
  }

  /** 停止当前轮次：仅工作中可用（无轮次时按钮已置灰，不再静默 return——P4/P0-6）。 */
  internal fun requestStop() {
    // 注释此前就写着「不再静默 return」，而代码里这一行一直在静默返回（P0-6 复核发现：
    // 注释说的修法与代码不一致）。按钮现已按忙态真正禁用，此支只剩「渲染与点击之间的竞态」，
    // 仍要给出可见回执——用户视角里「点了没反应」正是这样产生的。
    if (!sessionBusy) { flashStatus(t("当前没有正在运行的任务", "Nothing is running right now")); return }
    if (!engineRunning) { flashStatus(t("引擎离线，无法停止", "Engine is offline; cannot stop")); return }
    if (activeSessionId.isEmpty()) { flashStatus(t("无活动会话", "No active session")); return }
    postRpc("session/cancel", JSONObject().put("request", JSONObject().put("sessionId", activeSessionId))) { code, body ->
      val reply = parseOverlayRpcAdmission(code, body, "session/cancel")
      when (reply.state) {
        OverlayRpcAdmissionState.ACCEPTED -> flashStatus(t("停止请求已受理", "Stop request accepted"))
        OverlayRpcAdmissionState.UNKNOWN -> flashStatus(t("停止结果未确认，请查看任务状态", "Stop outcome unknown; check task state"))
        OverlayRpcAdmissionState.REJECTED -> flashStatus(t("停止失败：", "Stop failed: ") + reply.reason)
      }
    }
  }

  /** 发送/插话：steer（工作中打断当前轮）/ queue（空闲新轮次）；目标会话 = 选择器当前项（空 = 新会话自动 create）。 */
  internal fun requestSend() {
    sendTextFromOverlay(panel.inputBox?.text?.toString()?.trim().orEmpty())
  }

  /**
   * 发送一条文本（旧面板输入框与 v2 输入区共用的唯一发送实现）。
   *
   * 为什么把文本作为参数：v2 的输入区不在 OverlayPanel 里（panel.inputBox 为 null），
   * 发送链路必须只依赖「文本 + 当前目标会话」；否则就要给 v2 复制一份两百行发送逻辑，
   * 那正是两份真源的开始（#1042 幂等键 / #1043 失败回填两条修法都挂在同一条链上）。
   */
  internal fun sendTextFromOverlay(
    text: String,
    onResult: ((Boolean) -> Unit)? = null,
    onUnknown: ((String) -> Unit)? = null,
    onCreated: ((String) -> Unit)? = null,
  ) {
    if (pendingTextSend != null) {
      val message = t("上一条发送结果未确认，草稿已保留；不会重复发送", "Previous send outcome unknown; draft kept, not resending")
      flashStatus(message)
      onUnknown?.invoke(message)
      recheckTextSendOutcome()
      return
    }
    if (v2 == null) {
      val cachedDraft = cachedV2?.exportDraftSnapshot()
      if (cachedDraft?.sendPending == true || cachedDraft?.commandPending == true) {
        OverlayPageHost.recheckPendingActions()
        val message = t("原悬浮操作尚未确认，草稿已保留；不会重复提交", "Original overlay action is unresolved; draft kept, not resubmitting")
        flashStatus(message)
        onUnknown?.invoke(message)
        return
      }
    }
    if (text.isEmpty()) { onResult?.invoke(false); return }
    if (!engineRunning) { flashStatus(t("引擎离线", "Engine offline")); onResult?.invoke(false); return }
    // 草稿仅在明确受理后清空；HTTP200/超时本身都不是消息已受理的证据。
    val steer = sessionBusy   // 发送前的忙态决定模式与提示语（成功回调里已被乐观置忙覆盖）
    // #1042：requestId 是**幂等键**，一次用户发送只生成一次，create 与随后的 prompt 复用同一个。
    // 所以它必须留在这里、在 send 之外定好——挪进 send 里"顺便"再生成一次，就变成两次发送语义：
    // create 成功后的 prompt 重试不再幂等（引擎可能记成两条请求）。判据见 requestIdIsFixedOncePerSend。
    val requestId = "overlay-" + System.currentTimeMillis() + "-" + (0..999).random()
    val content = org.json.JSONArray().put(JSONObject().put("type", "text").put("text", text))
    val initialTarget = payloadSessionId(activeSessionId)
    var targetSessionId = initialTarget
    val pending = PendingOverlayTextSend(requestId, text, onResult, onUnknown)
    pendingTextSend = pending
    val send = Runnable {
      if (pendingTextSend !== pending || rpcLifecycleClosed) return@Runnable
      pending.sessionId = targetSessionId
      pending.phase = "session/prompt"
      // #1042：payload 在**真正发送的那一刻**才组装。sessionId 尤其必须此刻取——
      // 「目标=新会话」时 activeSessionId 要等 session/create 成功后才被赋值（见下方 create 分支），
      // 请求发起前就固化会把空串发出去（wire 上先是 create 成功、接着 prompt 却带 sessionId:""，
      // 用户看到「发送失败」而列表里多出一个空会话）。
      // 0.1.2-rc.1 SessionPromptRequest：requestId 必填（幂等键）+ sessionId/mode/content
      val payload = JSONObject()
        .put("requestId", requestId)
        .put("sessionId", payloadSessionId(targetSessionId))
        .put("mode", if (steer) "steer" else "queue")
        .put("content", content)
      postRpc("session/prompt", JSONObject().put("request", payload)) { code, body ->
        if (pendingTextSend !== pending) return@postRpc
        val reply = parseOverlayRpcAdmission(code, body, "session/prompt")
        if (reply.state == OverlayRpcAdmissionState.ACCEPTED) {
          // 发送成功：立即亮工作态（乐观忙态）——live 事件（turn_start/tool_call）到来前
          // 原本显示「空闲」，实测被用户点名（2026-09-05）；45s 无 live 确认由探活兜底回退。
          if (activeSessionId == targetSessionId) markBusyOptimistic()
          if (activeSessionId == targetSessionId && panel.inputBox?.text?.toString()?.trim() == text) panel.inputBox?.setText("")
          flashStatus(if (steer) t("已插话", "Interjected") else t("已发送", "Sent"))
          finishTextSend(pending, true)
        } else if (reply.state == OverlayRpcAdmissionState.UNKNOWN) {
          reportTextSendUnknown(pending)
        } else {
          // 发送失败：只在用户没动过输入框时回填（避免「以为发出去了」——#4；避免覆盖新输入——#1043）
          if (pending.onResult == null) restoreAfterFailure(text, t("发送失败：", "Send failed: ") + reply.reason)
          else flashStatus(t("发送失败，草稿已保留：", "Send failed; draft kept: ") + reply.reason)
          finishTextSend(pending, false)
        }
      }
    }
    if (payloadSessionId(activeSessionId).isEmpty()) {
      // 目标=「新会话」：先 create 再 prompt（用户拍板项：自动建会话为默认）。
      // 0.13.5：显式带 workspaceId=临时工作区（否则新会话落「未分组」，用户实测点名）。
      val createReq = JSONObject()
      // v2 工作区药丸选定的目标工作区优先（语义 = 新会话落在这个工作区；design.md §6.3）。
      (targetWorkspaceIdOverride ?: tempWorkspaceId())?.let { createReq.put("workspaceId", it) }
      pending.phase = "session/create"
      postRpc("session/create", JSONObject().put("request", createReq)) { code, body ->
        if (pendingTextSend !== pending) return@postRpc
        val reply = parseOverlayRpcAdmission(code, body, "session/create")
        if (code == 200) {
          val sid = reply.sessionId
          if (reply.state == OverlayRpcAdmissionState.ACCEPTED && sid.isNotEmpty()) {
            targetSessionId = sid
            // create等待期间用户可能选了B；请求仍发到本次创建的A，不能改投B或覆盖选择。
            if (activeSessionId == initialTarget) {
              onCreated?.invoke(sid) // Migrate this exact in-flight UI draft before target observers run.
              activeSessionId = sid
              currentSessionId = sid
              currentAgentId = ""
              userPinnedSession = false
              onTargetSessionChanged(sid)
              panel.refreshSessionPicker()
            }
            // 此刻 activeSessionId 已是 sid，send 里的 sessionId 才取得到（#1042 的落点）。
            send.run()
          } else if (reply.state == OverlayRpcAdmissionState.UNKNOWN) {
            reportTextSendUnknown(pending)
          } else {
            if (pending.onResult == null) restoreAfterFailure(text, t("建会话失败：", "Could not create session: ") + reply.reason)
            else flashStatus(t("建会话失败，草稿已保留", "Could not create session; draft kept"))
            finishTextSend(pending, false)
          }
        } else if (reply.state == OverlayRpcAdmissionState.UNKNOWN) {
          reportTextSendUnknown(pending)
        } else {
          if (pending.onResult == null) restoreAfterFailure(text, t("建会话失败：", "Could not create session: ") + reply.reason)
          else flashStatus(t("建会话失败，草稿已保留：", "Could not create session; draft kept: ") + reply.reason)
          finishTextSend(pending, false)
        }
      }
    } else {
      send.run()
    }
  }

  /** 只读核对原会话的精确 requestId；查不到不代表拒绝，不自动重发 prompt。 */
  internal fun recheckTextSendOutcome() {
    val pending = pendingTextSend ?: return
    if (!pending.unknown || pending.rechecking || rpcLifecycleClosed) return
    if (pending.sessionId.isBlank()) { reportTextSendUnknown(pending); return }
    pending.rechecking = true
    val request = JSONObject().put("sessionId", pending.sessionId)
    postRpc("session/state", JSONObject().put("request", request)) { code, body ->
      if (pendingTextSend !== pending) return@postRpc
      if (overlayPromptReceiptObserved(code, body, pending.requestId, "session/state")) {
        acceptRecheckedTextSend(pending)
        return@postRpc
      }
      // queue 仅含尚未消费项；durable user/message 仍可证明同一次提交曾被受理。
      val eventsRequest = JSONObject()
        .put("address", JSONObject().put("kind", "session").put("sessionId", pending.sessionId))
        .put("maxMessages", 100)
      postRpc("session/events", JSONObject().put("request", eventsRequest)) { eventCode, eventBody ->
        if (pendingTextSend === pending) {
          pending.rechecking = false
          if (overlayPromptReceiptObserved(eventCode, eventBody, pending.requestId, "session/events")) {
            acceptRecheckedTextSend(pending)
          } else reportTextSendUnknown(pending)
        }
      }
    }
  }

  private fun acceptRecheckedTextSend(pending: PendingOverlayTextSend) {
    if (pendingTextSend !== pending) return
    // 受理证据不证明此刻仍忙，不得重启已结束任务的乐观忙态。
    if (activeSessionId == pending.sessionId && panel.inputBox?.text?.toString()?.trim() == pending.text) panel.inputBox?.setText("")
    flashStatus(t("已确认原消息已受理，未重复发送", "Original message acceptance confirmed; not resent"))
    finishTextSend(pending, true)
  }

  private fun reportTextSendUnknown(pending: PendingOverlayTextSend) {
    pending.unknown = true
    val message = if (pending.phase == "session/create") {
      t("建会话结果未确认，草稿已保留；请在主界面核对，不会重复建会话", "Session creation outcome unknown; draft kept. Check the main app; not creating again")
    } else {
      t("发送结果未确认，草稿已保留；再次发送只查询原结果", "Send outcome unknown; draft kept. Send again only checks the original outcome")
    }
    flashStatus(message)
    pending.onUnknown?.invoke(message)
  }

  private fun finishTextSend(pending: PendingOverlayTextSend, accepted: Boolean) {
    if (pendingTextSend !== pending) return
    pendingTextSend = null
    val callback = pending.onResult
    pending.releaseCallbacks()
    callback?.invoke(accepted)
  }

  /**
   * #1043：失败回填——**只在用户没动过输入框时**把原文放回去。
   *
   * 为什么必须判：`postRpc` 的 connectTimeout 3000 / readTimeout 8000，失败回包最晚 8 秒后才到；
   * 这 8 秒里用户完全可能已经重新输入，旧实现的无条件 `setText(text)` 会把新内容整段覆盖。
   * 判据落在纯函数 [failureBackfillPlan] 上（JVM 可测），本函数只负责执行与落地：
   *  - 可回填：写回原文 + 状态行说明；
   *  - 不可回填：**不碰输入框**，原文落剪贴板（可找回）+ 状态行说明（含原文与去向）。
   */
  private fun restoreAfterFailure(text: String, reason: String) {
    val plan = failureBackfillPlan(
      current = panel.inputBox?.text?.toString() ?: "",
      sent = text,
      reason = reason,
    )
    if (!plan.shouldRestore) {
      // 只有「拒绝回填」这一支才动剪贴板：用户没动过输入框时改剪贴板属于谁也没让它做的副作用。
      copyFailedSend(plan.original)
    } else {
      panel.inputBox?.setText(plan.restoreText)
    }
    flashStatus(plan.reason)
  }

  /** #1043：被拒绝回填时的原文兜底——剪贴板 + 日志各留一份，保证「不覆盖」不等于「弄丢了」。 */
  private fun copyFailedSend(text: String) {
    try {
      val cm = getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
      cm.setPrimaryClip(android.content.ClipData.newPlainText("dsh-overlay-failed-send", text))
    } catch (e: Exception) {
      LogCollector.log("dsh-overlay", "failed-send clipboard write failed: " + (e.message ?: e.javaClass.simpleName))
    }
    // 剪贴板可能被系统拒绝/被其它应用改写：日志里再留一份全文，用户仍能从日志页找回。
    LogCollector.log("dsh-overlay", "send failed; original text kept in log: " + text)
  }

  /** 仅从严格成功的 create wire 回包取身份；HTTP 失败由调用方先排除。 */
  internal fun extractSessionId(body: String): String =
    parseOverlayRpcAdmission(200, body, "session/create").sessionId

  /** 面板状态行短暂提示（发送/停止结果）。 */
  // 面板状态行文案走双语（与 OverlayPanel 同一入口；切英文后这些提示此前仍是中文）。
  private fun t(zh: String, en: String): String = UiText.t(this, zh, en)

  internal fun flashStatus(msg: String) {
    // v2 没有旧面板状态行：状态提示改走 Toast（卡片/输入区都可能不可见，Toast 总是可见）。
    if (v2 != null) {
      main.post {
        try {
          android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_SHORT).show()
        } catch (_: Throwable) {
        }
      }
      return
    }
    main.post {
      val st = panel.statusText ?: return@post
      if (expanded) {
        st.setTextColor(0xFF8AB4F8.toInt())
        st.text = msg
        main.postDelayed({ if (expanded) updateBallOnly() }, 2500)
      }
    }
  }

  // ── 块H-A2/A3：报告栏入口与跳转应用 ───────────────────────────────

  /**
   * 块H-A2：长按状态行 → 开/关报告栏。返回本次是否显示了报告栏（长按手势已消费）。
   * 报告栏是独立顶层窗口（OverlayReport），**不自动收起 unit 面板**——用户可对照原文
   * （详档 §4.1 末条：两者不得同时抢占，但 unit 收起时报告栏一并收口，见 hidePanel）。
   */
  internal fun toggleReportBar(): Boolean = report.toggleReport()

  /**
   * 块H-A3：三击状态行 → 回到 DSH 主界面。
   *
   * 参照 NotifyCenter.kt:605-606 的既有先例：`Intent(app, MainActivity::class.java)` +
   * `FLAG_ACTIVITY_NEW_TASK or FLAG_ACTIVITY_SINGLE_TOP`。
   * **SINGLE_TOP 是「已在前台时不重建 Activity」的关键**：Activity 已在栈顶时该 flag 让系统
   * 复用现有实例（只回调 onNewIntent），不会新建实例导致 WebView 重新加载
   * （详档 §6.2 反证 4 要求：不得使温热启动口径回归）。MainActivity 未声明 launchMode
   * （默认 standard），故该 flag 必须显式带上。
   *
   * 从非前台 Service 发起 startActivity 存在 Android 10+ 背景启动限制（详档 §7 未确证项 3）；
   * 本 Service 持有 SYSTEM_ALERT_WINDOW 权限（悬浮球开关的前置条件），属前台服务豁免之外
   * 的常见豁免面，但**未经真机多 ROM 复核**——失败时静默（不崩、不重复尝试）。
   */
  internal fun jumpToApp() {
    try {
      val intent = Intent(this, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
      }
      startActivity(intent)
    } catch (e: Exception) {
      // S2-2：失败不得只写日志（用户按了三下，什么都没发生）。面板此刻必然是展开态
      // （该手势挂在展开面板的状态行上），故 flashStatus 一定可见。
      LogCollector.log("dsh-overlay", "jump to app failed: " + (e.message ?: e.javaClass.simpleName))
      flashStatus(t("跳转失败，请手动切到 DSH", "Could not switch; open DSH manually"))
    }
  }

  /**
   * 面板因自动化（`android_*` 工具）执行而被自动收起时的可见说明（S2-13）。
   *
   * 为什么用 Toast 而不是状态行：此刻面板**已经收起**，状态行没人看得到（这正是旧实现
   * 「不给说明」的根因——它想说也没地方说）。Toast 不依赖任何窗口存活，正是这个场景的合适原语。
   * 文案要回答三个问题：谁收的（自动化在执行）、为什么（面板会挡住被控应用）、怎么回来（点球）。
   */
  internal fun notifyAutoCollapsedForAutomation() {
    main.post {
      try {
        android.widget.Toast.makeText(
          this,
          "自动化执行中，已临时收起面板（面板会挡住被控应用）。工具跑完后点球可再打开。",
          android.widget.Toast.LENGTH_LONG,
        ).show()
      } catch (_: Exception) {
        // Toast 在某些 ROM 的后台限制下会失败——失败不静默：留日志（这条提示是尽力而为的告知，
        // 不影响自动化本身）。
        LogCollector.log("dsh-overlay", "auto-collapse toast failed (automation hint dropped)")
      }
    }
  }

  /** 面板已展开时刷新（状态行/徽标/时钟）。 */
  internal fun renderPanelOnly() {
    if (!expanded) return
    updateBallOnly()
  }

  /**
   * 统一 addView 包装（P0-2）：失败记日志并返回 false，由调用方回滚自己的状态。
   *
   * 旧实现在面板与球窗上各写了一遍 `try { wm.addView(...) } catch (_: Exception) {}`：
   * 异常被吞掉而状态已经前进，用户看到的是「点了没反应」，日志里什么都没有。
   * v2 的窗口全部经过 OverlayWindows（同一个纪律），这里补上旧路径的同款回执。
   */
  internal fun addOverlayWindow(view: View, params: WindowManager.LayoutParams): Boolean = try {
    wm.addView(view, params)
    true
  } catch (t: Throwable) {
    LogCollector.log("dsh-overlay", "addWindow failed: " + t.javaClass.simpleName + " " + (t.message ?: ""))
    false
  }

  /**
   * 本体（MainActivity）前台态变化：v2 入口随之隐藏/恢复，服务与后台 Agent 一点不受影响（R3）。
   * 为什么入口必须消失：本体在前台时用户就在看主界面，悬浮入口是纯遮挡，而且会挡住标题栏按钮。
   */
  internal fun onHostForegroundChanged(foreground: Boolean) {
    if (foreground && v2 != null) {
      hidePanel()
      report.hideReport()
      recall.hide()
    }
    cachedV2?.onHostForeground(foreground)
  }

  /** 页面宿主给出的**权威**会话 id（P0-1：只进会话域，绝不与 agentId 互写）。 */
  internal fun adoptPageSession(sessionId: String) {
    val sid = sessionId.trim()
    currentSessionId = sid
    if (sid == activeSessionId) return
    activeSessionId = sid
    currentAgentId = ""
    sessionBusy = false
    userPinnedSession = false
    onTargetSessionChanged(sid)
    if (expanded) panel.refreshSessionPicker()
    cachedV2?.onSessionChanged()
  }

  /** 用户在 v2 会话列表里显式选择目标会话（页面不可用时的降级路径）。 */
  internal fun setTargetSession(sessionId: String) {
    val sid = sessionId.trim()
    if (sid.isEmpty()) return
    currentSessionId = sid
    activeSessionId = sid
    currentAgentId = ""
    sessionBusy = false
    userPinnedSession = true
    onTargetSessionChanged(sid)
    if (expanded) panel.refreshSessionPicker()
    cachedV2?.onSessionChanged()
  }

  /**
   * v2 卡片上的「回答」入口：把用户带到既有的提问/审批卡片。
   *
   * 为什么复用旧面板：提问的选项语义（单选/多选/custom 文本/多问分页/跳过）已经在 OverlayPanel
   * 里完整实现并有一整套单测（OverlayPendingCardTest）；在 v2 里重写一套只会得到第二份真源，
   * 而「答错一次工具就会被拒」的代价远高于复用一张老卡片。面板此时没有球可依附（v2 没有球窗），
   * 因此按屏幕居中摆放；收起仍走既有 hidePanel()。
   */
  internal fun showPendingPanelFromOverlay() {
    if (expanded) return
    if (panel.unitView == null) panel.buildUnit()
    val unit = panel.unitView ?: return
    val dm = resources.displayMetrics
    val width = panelWindowWidth()
    val pp = WindowManager.LayoutParams(
      width, ViewGroup.LayoutParams.WRAP_CONTENT,
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
      WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
      PixelFormat.TRANSLUCENT,
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_PAN
      x = ((dm.widthPixels - width) / 2).coerceAtLeast(0)
      y = (dm.heightPixels / 4)
    }
    panelParams = pp
    expanded = true
    completion.consume()
    unit.visibility = View.VISIBLE
    if (!addOverlayWindow(unit, pp)) {
      expanded = false
      panelParams = null
      unit.visibility = View.GONE
      flashStatus(t("无法打开作答卡片", "Could not open the answer card"))
      return
    }
    panel.updateBallOnly()
    v2?.onDataChanged()
  }

  /** 页面避让帧。0.13.2「互吞/挤开」修复：不再向 body 注入 paddingRight/Bottom——
   *  原实现球贴边时注入 44dp padding 挤开 WebView 内容，正是「悬浮球把 WebView 挤开一条缝」的
   *  观感来源。悬浮球已是独立 overlay 窗口（34dp 小球），不注入 padding，页面保持全宽。 */
  private var lastRight = 0
  private var lastBottom = 0

  private fun emitFrame() {
    lastRight = 0
    lastBottom = 0
    val js = "var b=document.body||document.documentElement;b.style.paddingRight='0px';b.style.paddingBottom='0px';true;"
    frameConsumer?.invoke(js)
  }

  /** 页面加载完成后重放最后一帧（启动期页面未就绪时首帧注入会落空）。 */
  fun replayFrame() {
    if (rootParams == null) return
    val js = "var b=document.body||document.documentElement;b.style.paddingRight='" + lastRight + "px';b.style.paddingBottom='" + lastBottom + "px';true;"
    frameConsumer?.invoke(js)
  }

  private fun removeWindow(v: View?) {
    try { if (v != null) wm.removeView(v) } catch (_: Exception) {}
  }

  companion object {
    internal fun isMainTaskIntent(intent: Intent?): Boolean =
      isMainTaskSignal(intent?.action, intent?.categories, intent?.component?.className)

    /**
     * 主任务可由桌面入口启动，也可由显式指向 MainActivity 的 Intent 启动。
     *
     * 抽成不碰 Intent 的纯函数，是因为 Robolectric 的 Intent 桩不记录 categories，
     * 直接在桩上断言会让这条关键回归无法真正判红。
     */
    internal fun isMainTaskSignal(action: String?, categories: Collection<String>?, componentClassName: String? = null): Boolean {
      if (componentClassName != null) return componentClassName == MainActivity::class.java.name
      if (action != Intent.ACTION_MAIN) return false
      return categories?.contains(Intent.CATEGORY_LAUNCHER) == true
    }

    /**
     * 球距屏幕四边的最小边距（dp，0.14.1 块I 新增的唯一具名常量）。
     * 与 `edgeMarginPx`（运行期 px）同源；**同时**参与 haloSizeDp 的推导——
     * 改小它会让 `haloSizeDp / 2 - ballSizeDp / 2 != 该值`，贴边时光环窗请求 x 为负、
     * 被 WMS 整窗平移回屏（历史「吸边后光环偏心」根因）。测试见 OverlayHaloInvariantTest。
     */
    internal const val BALL_EDGE_MARGIN_DP = 8

    /**
     * 块H-A1 完成态默认语义标签（权威信号只给 running:boolean，不含结果原因时的兜底）。
     * 带语义的更精确标签由 OverlayLiveFeed 的 turn_end 提供，并**优先**（见 CompletionNotice）。
     */
    internal const val COMPLETION_DEFAULT_LABEL = "已完成"

    /** 当前活跃服务实例（replayFrame 等外部入口用）。 */
    @Volatile
    var instance: OverlayService? = null
      private set

    /**
     * 页面避让帧消费者（MainActivity 注册/注销）：把球的贴边避让量以 JS
     * 注入引擎 WebView（body padding）。
     */
    @Volatile
    var frameConsumer: ((String) -> Unit)? = null
  }
}

// ── 发送链路纯判据（JVM 可测；不实例化 Android Service） ──────────────────

/** 一次未确认文本提交；只存字符串/回调，不持有输入 View，销毁时必须释放回调。 */
private class PendingOverlayTextSend(
  val requestId: String,
  val text: String,
  var onResult: ((Boolean) -> Unit)?,
  var onUnknown: ((String) -> Unit)?,
) {
  var sessionId = ""
  var phase = ""
  var unknown = false
  var rechecking = false
  fun releaseCallbacks() { onResult = null; onUnknown = null }
}

/** 只合并旧面板用户确实修改过的草稿；两端都改过则保留两份，不覆盖当前V2输入。 */
internal fun shouldImportLegacyOverlayDraft(current: String, legacy: String, baseline: String?): Boolean =
  legacy != baseline && (current.isEmpty() || baseline == null && current == legacy || current == baseline)

internal enum class OverlayRpcAdmissionState { ACCEPTED, REJECTED, UNKNOWN }

/** rpcSucceeded 只标识 wire result.ok=true；create 的身份仍须单独通过非空字符串校验。 */
internal data class OverlayRpcAdmission(
  val state: OverlayRpcAdmissionState,
  val reason: String = "",
  val sessionId: String = "",
  val rpcSucceeded: Boolean = false,
)

/** 官方 Connection server-response 外壳；不用 optBoolean，字符串 "true" 不是成功。 */
internal fun overlayRpcReplyMatches(body: String, requestId: String): Boolean = try {
  val reply = JSONObject(body)
  reply.opt("type") == "server-response" && reply.opt("rpcId") == requestId
} catch (_: Exception) { false }

private fun overlayRpcResult(body: String): JSONObject? = try {
  val envelope = JSONObject(body)
  if (envelope.opt("type") != "server-response" || (envelope.opt("rpcId") as? String).isNullOrBlank()) null
  else envelope.optJSONObject("result")
} catch (_: Exception) { null }

/**
 * HTTP200只是载体成功；prompt/cancel还必须有原生Boolean accepted=true。
 * -1、损坏/截断/错误类型成功回包都不能证明未受理，故保持 UNKNOWN 而非触发重发。
 * 官方来源：dsh-client-connection RpcResult 与 session-controller SessionPrompt/Cancel/CreateValue。
 */
internal fun parseOverlayRpcAdmission(code: Int, body: String, method: String): OverlayRpcAdmission {
  if (code == -1) return OverlayRpcAdmission(OverlayRpcAdmissionState.UNKNOWN, "Transport outcome unknown")
  if (code != 200) return OverlayRpcAdmission(OverlayRpcAdmissionState.REJECTED, "HTTP " + code)
  val result = overlayRpcResult(body)
    ?: return OverlayRpcAdmission(OverlayRpcAdmissionState.UNKNOWN, "Invalid RPC envelope")
  val ok = result.opt("ok")
  if (ok == false) {
    val error = result.optJSONObject("error")
    val errorCode = error?.opt("code") as? String
    val message = error?.opt("message") as? String
    val reason = listOfNotNull(errorCode?.takeIf { it.isNotBlank() }, message?.takeIf { it.isNotBlank() })
      .joinToString(": ").take(240).ifBlank { "RPC rejected" }
    return OverlayRpcAdmission(OverlayRpcAdmissionState.REJECTED, reason)
  }
  if (ok != true) return OverlayRpcAdmission(OverlayRpcAdmissionState.UNKNOWN, "Missing Boolean result.ok")
  val value = result.optJSONObject("value")
  if (method == "session/create") {
    val sessionId = (value?.opt("sessionId") as? String)?.trim().orEmpty()
    return if (sessionId.isNotEmpty()) OverlayRpcAdmission(OverlayRpcAdmissionState.ACCEPTED, sessionId = sessionId, rpcSucceeded = true)
    else OverlayRpcAdmission(OverlayRpcAdmissionState.UNKNOWN, "Missing session identity", rpcSucceeded = true)
  }
  if (method != "session/prompt" && method != "session/cancel") {
    return OverlayRpcAdmission(OverlayRpcAdmissionState.UNKNOWN, "Unsupported admission method")
  }
  return when (value?.opt("accepted")) {
    true -> OverlayRpcAdmission(OverlayRpcAdmissionState.ACCEPTED, rpcSucceeded = true)
    false -> OverlayRpcAdmission(OverlayRpcAdmissionState.REJECTED, "Request not accepted", rpcSucceeded = true)
    else -> OverlayRpcAdmission(OverlayRpcAdmissionState.UNKNOWN, "Missing Boolean acceptance", rpcSucceeded = true)
  }
}

/** 精确 requestId 的正面证据；找不到/截断/无权查询均不能证明拒绝。 */
internal fun overlayPromptReceiptObserved(code: Int, body: String, requestId: String, method: String): Boolean {
  if (code != 200 || requestId.isBlank()) return false
  val result = overlayRpcResult(body) ?: return false
  if (result.opt("ok") != true) return false
  val value = result.optJSONObject("value") ?: return false
  if (method == "session/state") {
    val queue = value.optJSONArray("queue") ?: return false
    for (index in 0 until queue.length()) {
      if (queue.optJSONObject(index)?.opt("rpcId") == requestId) return true
    }
  } else if (method == "session/events") {
    val records = value.optJSONArray("records") ?: return false
    for (index in 0 until records.length()) {
      val record = records.optJSONObject(index) ?: continue
      if (record.opt("type") != "event") continue
      val event = record.optJSONObject("event") ?: continue
      if (event.opt("type") != "user/message") continue
      val source = event.optJSONObject("data")?.optJSONObject("source") ?: continue
      if (source.opt("kind") == "user" && source.opt("rpcId") == requestId) return true
    }
  }
  return false
}
//
// 为什么是顶层纯函数而不是 OverlayService 的成员：本服务的两处判定要在 JVM 单测里跑，
// 而 Service 实例化不了（Looper/WindowManager 都要真实运行环境）。抽成无副作用的纯函数后，
// 判据直接可测，也不必为此新增 .kt 文件（避免动 EXECUTION-MAP 的覆盖账本）。

/**
 * #1042：这次 prompt 该带哪个 sessionId。
 *
 * 「目标=新会话」时 activeSessionId 在 session/create 成功之前是空串——payload 若在那之前构建，
 * 发出去的就是 `sessionId: ""`。故取值必须是**发送时刻**的字段快照（本函数每次现读），
 * 而不是请求发起前的固化值。
 *
 * 空白一律归一成 ""（走 create 分支）：把 "   " 当合法 id 会让 create 被跳过、prompt 带空白 id。
 */
internal fun payloadSessionId(activeSessionId: String): String = activeSessionId.trim()

/**
 * #1043：失败时要不要把原文回填进输入框。
 *
 * @property shouldRestore true = 写回 [restoreText]；false = **不碰输入框**（[restoreText] 恒为 ""）。
 * @property restoreText 要写回的内容（仅在 shouldRestore 时有意义）。
 * @property original 本次没能发出去的原文——被拒绝回填时由调用方落到剪贴板/日志。
 * @property originalElsewhere 原文是否已另外保存（文案里要如实声明，否则用户不知道该去哪找）。
 * @property reason 状态行文案：已经带上了原文与去向。
 *
 * 判据只有一条：**用户没动过**（当前为空、或仍等于本次原文）才回填。
 * 反过来若一律不回填，原文就随失败一起消失——那比覆盖更糟，故本函数保留「照旧回填」这一支。
 */
internal data class BackfillPlan(
  val shouldRestore: Boolean,
  val restoreText: String,
  val original: String,
  val originalElsewhere: Boolean,
  val reason: String,
)

/**
 * 纯判据实现（见 [BackfillPlan]）。`current` 是**当前**输入框内容，`sent` 是本次发出的原文。
 *
 * 被拒绝回填时，[BackfillPlan.reason] 必须把原文与去向都写进去：面板收起时状态行看不见，
 * 剪贴板是唯一能跨「面板收起/服务重启」存活的载体，文案里不写清楚就等于没保存。
 */
internal fun failureBackfillPlan(current: String, sent: String, reason: String): BackfillPlan {
  val untouched = current.isBlank() || current.trim() == sent.trim()
  if (untouched) {
    return BackfillPlan(
      shouldRestore = true,
      restoreText = sent,
      original = sent,
      originalElsewhere = false,
      reason = reason,
    )
  }
  return BackfillPlan(
    shouldRestore = false,
    restoreText = "",
    original = sent,
    originalElsewhere = true,
    reason = reason + "；" + sent + " 已复制到剪贴板 / copied to clipboard",
  )
}
