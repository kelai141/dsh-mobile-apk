package com.dsharnessmobile.shell

import android.content.Context
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.util.DisplayMetrics
import android.view.WindowManager
import android.util.Log
import android.view.Display
import android.view.Surface
import org.json.JSONArray
import org.json.JSONObject

/**
 * App-owned PUBLIC VirtualDisplay lifecycle with a live display registry.
 *
 * The display is created in the ordinary app process so its output surface remains app-owned. The
 * Shizuku UserService is still required before creation because it is the only supported transport
 * for later cross-display launch/input/task actions. No virtual alias ever maps to display 0.
 *
 * 0.14.0 batch: the controller now owns a realtime [screenRegistry] (DisplayManager truth plus
 * stable product aliases), a controller-owned [selectedAlias], and independent per-viewer bounds
 * records. A viewer Surface is never silently attached to two viewers: the first viewer that binds
 * a target owns it until it releases, and a second viewer gets `viewer-target-occupied`.
 */
object VdisplayController {
  private const val TAG = "dsh-vdisplay"
  private const val FLAG_PUBLIC = 1 shl 0
  /** 非系统应用创建虚拟屏的**必备** flag（缺它会被当作镜像而索要投屏权限）。见 create() 注释。 */
  private const val FLAG_OWN_CONTENT_ONLY = 1 shl 3
  private const val FLAG_SUPPORTS_TOUCH = 1 shl 6
  private const val FLAG_DESTROY_CONTENT_ON_REMOVAL = 1 shl 8
  private const val DEFAULT_WIDTH = 480
  private const val DEFAULT_HEIGHT = 800
  /** 本版上限 1 屏（0.14.0 用户拍板）；多屏设计保留（MAX 提高即可放开）。 */
  private const val MAX_VIRTUAL_DISPLAYS = 1
  private const val MIN_EDGE = 64
  private const val MAX_EDGE = 4096

  /**
   * 跨屏拉起的落点回读命令（**固定字面量**：不含任何模型可控文本，故可经 `sh -c` 执行）。
   *
   * 为什么必须服务端过滤（2026-09-19 设备实测）：直接 `dumpsys activity activities` 有 42 KB，
   * 会被 `ShizukuUserService` 的 16 KiB stdout 上限截断；而 display 段按号**递增**排列
   * ⇒ 截断掉的恰好是虚拟屏那一段，回读会得出「没落在虚拟屏」的**反向错误结论**。
   * 过滤后实测 1,969 B（保留 `Display #<n>` 分组锚点与 `ActivityRecord` 行）。
   */
  private const val ACTIVITY_DISPLAY_PROBE =
    "dumpsys activity activities | grep -E '^ *Display #|^ *Display: mDisplayId=|^ActivityTaskSupervisor|ActivityRecord'"
  private const val SHELL_PATH_PREFIX = "export PATH=/system/bin:/system/xbin:\$PATH; "
  private val SU_PRE_DISPATCH_REFUSALS = setOf(
    "no-su", "root-not-granted", "requesting", "empty-command", "root-grant-required",
    "root-lease-evidence-unavailable", "authorize-denied",
  )
  /** 随内容旋转：游戏等强制横屏应用在虚拟屏上真横屏运行（VIRTUAL_DISPLAY_FLAG_ROTATES_WITH_CONTENT）。 */
  private const val FLAG_ROTATES_WITH_CONTENT = 1 shl 7

  /** One owned VirtualDisplay plus its fallback output and viewer ownership. */
  private class Record(
    val alias: String,
    val display: VirtualDisplay,
    val allocationId: Long,
    val reader: ImageReader,
    val thread: HandlerThread,
    val width: Int,
    val height: Int,
    val densityDpi: Int,
    var viewerId: String? = null,
    var viewerSurface: Surface? = null,
    /** 归属会话（0.14.0 按会话隔离：每块屏只服务创建它的会话）。 */
    val owner: String? = null,
    /** 最近一次被本会话使用（创建/选择/启动/取树）的时间戳，供空闲回收判定。 */
    val usage: IdleUse = IdleUse(allocationId, android.os.SystemClock.elapsedRealtime()),
    val managed: Boolean = false,
    val launches: SettingsLaunchGuard = SettingsLaunchGuard(),
    val cuaStarter: com.dsharnessmobile.shell.nativecontrol.CuaStarterProgress =
      com.dsharnessmobile.shell.nativecontrol.CuaStarterProgress(false),
  )

  private val lock = Any()
  private val records = LinkedHashMap<String, Record>()
  private var lastAllocationId = 0L
  // 序号不再是单调计数器：分配时扫描最小空闲号（见 create 内的分配逻辑）。
  /** 会话归属（0.14.0）：建屏时绑定发起会话；非归属会话的生命周期操作一律拒绝。 */
  private var ownerSessionId: String? = null
  /** Controller-owned presentation target; only an owned virtual alias can be selected. */
  private var selectedAlias: String? = null

  /**
   * 空闲回收（0.14.0 用户要求：「对话数分钟不运行且虚拟屏无操作则 kill 掉，否则一直占用资源」）。
   *
   * 为什么必须有：虚拟屏是**真实系统资源**——一块 VirtualDisplay 会持有一个 display、一个
   * ImageReader、一个 HandlerThread，并在系统里长期占位。此前**没有任何回收路径**：
   * 只有显式 vdDestroy 或设置页强制销毁才会释放。对话被关闭/AI 不再操作后，它们会一直挂着。
   *
   * 判定口径：以「最后一次被本会话使用」为基准（创建/选择/启动/取树都会刷新）。
   * 阈值取 10 分钟——足够长，不会打断正常的多轮操作；足够短，不会让废弃会话长期占资源。
   */
  private const val IDLE_RECLAIM_MS = 10 * 60 * 1000L

  /** Registry lock guards all accesses. Keep allocation identity even when Android reuses a display ID. */
  internal class IdleUse(private val allocationId: Long, var lastUsedAt: Long) {
    fun renew(expectedAllocationId: Long, now: Long) {
      if (allocationId == expectedAllocationId) lastUsedAt = now
    }

    fun expired(now: Long): Boolean = now - lastUsedAt >= IDLE_RECLAIM_MS
  }

  /** 刷新某块屏（或全部）的使用时间；由所有会「用到屏」的操作调用。 */
  private fun touch(alias: String?) = synchronized(lock) {
    val now = android.os.SystemClock.elapsedRealtime()
    if (alias == null) records.values.forEach { it.usage.lastUsedAt = now }
    else records[alias]?.usage?.lastUsedAt = now
  }

  // Capture identity before dispatch. A delayed receipt must not keep a
  // replacement display alive even if Android reuses the display ID.
  internal fun nativeUseReceipt(alias: String, displayId: Int): (() -> Unit)? = synchronized(lock) {
    val record = records[alias] ?: return@synchronized null
    if (record.display.display?.displayId != displayId) return@synchronized null
    val allocation = record.allocationId
    val refresh: () -> Unit = {
      synchronized(lock) {
        records[alias]?.usage?.renew(allocation, android.os.SystemClock.elapsedRealtime())
      }
    }
    refresh
  }

  /**
   * 回收空闲虚拟屏。返回被回收的别名列表（供调用方记日志/回报）。
   *
   * 由宿主（MainActivity 的周期任务）调用；也可在每次控制 op 入口顺手调用（低成本）。
   */
  fun reclaimIdle(context: Context): List<String> = synchronized(lock) {
    val now = android.os.SystemClock.elapsedRealtime()
    val stale = records.values.filter { it.usage.expired(now) }.map { it.alias }
    for (alias in stale) {
      val record = records.remove(alias) ?: continue
      runCatching { record.display.release() }
      runCatching { record.reader.close() }
      runCatching { record.thread.quitSafely() }
      record.viewerId?.let { viewerBounds.remove(it) }
      Log.i(TAG, "reclaimed idle alias=$alias (idle ${(now - record.usage.lastUsedAt) / 1000}s)")
    }
    if (stale.isNotEmpty()) {
      if (selectedAlias != null && !records.containsKey(selectedAlias)) selectedAlias = records.keys.firstOrNull()
      if (records.isEmpty()) ownerSessionId = null
      generation += 1
      lastCode = "vdisplay-reclaimed"
      lastGuidance = "已回收空闲虚拟屏：${stale.joinToString(", ")}（${IDLE_RECLAIM_MS / 60000} 分钟未使用）。"
    }
    stale
  }
  /** Independent bounds record per viewer id (no shared global geometry). */
  private val viewerBounds = LinkedHashMap<String, JSONObject>()
  private var generation = 0L
  private var lastCode = "vdisplay-idle"
  private var lastGuidance = "虚拟屏尚未创建。"

  /** Android display id of one owned virtual display (VirtualDisplay.getDisplay().getDisplayId()). */
  private val Record.displayId: Int get() = this.display.display.displayId

  private fun ops(): JSONArray = JSONArray(listOf("vdCreate", "vdDestroy", "vdLaunch", "vdMoveTask", "vdInfo"))

  /** Owned record for one alias, or null. */
  private fun recordOf(alias: String?): Record? = synchronized(lock) {
    if (alias == null) return null
    records[alias]
  }

  /** Android display id for one owned virtual alias, or null when the alias is unknown/not owned. */
  fun displayIdForAlias(alias: String?): Int? = synchronized(lock) {
    if (alias == null) return null
    // #671：按别名取屏 = 本会话正在使用这块屏（a11y 操作/launch 落点），刷新空闲计时——
    // 旧实现 touch() 全仓零调用，空闲回收退化为「建屏后 10 分钟必回收」。
    touch(alias)
    records[alias]?.displayId
  }

  /** Owned alias for one virtual Android display id, or null. Never maps display 0. */
  fun aliasForDisplayId(displayId: Int): String? = synchronized(lock) {
    if (displayId == Display.DEFAULT_DISPLAY) return null
    val hit = records.values.firstOrNull { it.displayId == displayId }?.alias
    hit?.let { touch(it) }
    hit
  }

  /** Owned virtual aliases ordered by allocation (the model-facing `virtual-N` set). */
  fun activeAliases(): List<String> = synchronized(lock) { records.keys.toList() }

  internal data class NativeDisplayAllocation(val alias: String, val display: Display, val allocationId: Long)

  /** Snapshot of the shell's own allocations. A facts read must not renew the idle lease. */
  internal fun nativeDisplayAllocations(): List<NativeDisplayAllocation> = synchronized(lock) {
    records.values.mapNotNull { record ->
      val display = record.display.display
      if (display.isValid && display.displayId != Display.DEFAULT_DISPLAY) {
        NativeDisplayAllocation(record.alias, display, record.allocationId)
      } else null
    }
  }

  /**
   * 某虚拟屏的**内容尺寸**（虚拟屏自己的像素宽高）。
   *
   * 为什么宿主侧需要它：虚拟屏按等比例缩放创建（默认 0.5 → 约为真实屏的一半），其宽高比与
   * 侧栏舞台的宽高比**通常不同**（实测 360x640 对 434x682）。把 SurfaceView 直接撑满舞台会
   * 让内容只渲染在自己那部分、右侧/下方留出黑边（用户报「未自动拉伸适配」+「黑边」）。
   * 正确做法 = 按**内容宽高比**在舞台内等比放大并居中（letterbox 反向：能填满就填满，
   * 不拉伸变形）。
   */
  fun contentSizeForAlias(alias: String?): Pair<Int, Int>? {
    // 锁内只做 record 选择（Display 活值查询可能触碰 binder，绝不放 controller 锁内）。
    // 兜底顺序（0.14.0 设备实锤修正）：`alias` 来自**页面**上报的 `snap.selected`，在面板刚打开、
    // 状态还没拉到、或该屏刚被销毁时会为空/失效。此前直接返回 null，宿主侧 `applyStageBounds()`
    // 便退回「按舞台宽高比」拉伸 → 用户看到的「自适应缩放不对 / 黑边」。
    //
    // 内容宽高比与「谁被选中」无关，只与「哪块屏存在」有关，所以这里按
    // 指定别名 → 当前选中 → 唯一活跃屏 依次退化；只要本机还有虚拟屏，就能给出正确的宽高比。
    val record = synchronized(lock) {
      val hit = (alias?.let { records[it] })
        ?: records[selectedAlias]
        ?: records.values.firstOrNull()
        ?: return null
      // #671：宿主正在渲染这块屏的内容 = 使用中，刷新空闲计时。
      touch(hit.alias)
      hit
    }
    return liveOrSnapshotSize(record)
  }

  private fun selectedRecord(): Record? = synchronized(lock) { records[selectedAlias] }

  /**
   * Realtime display registry: every DisplayManager display with a stable product alias.
   *
   * `real` is the physical default display (id 0). Owned virtual displays get `virtual-N` aliases;
   * any other display (external/HDMI/overlay) gets `display-<id>`. Only owned virtual displays are
   * selectable presentation sources; the real screen is explicitly not mirrorable.
   */
  fun screens(context: Context): JSONArray {
    val manager = context.applicationContext.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
    val aliasRecord = synchronized(lock) { records.values.toList() }
    val out = JSONArray()
    for (display in manager.displays) {
      val id = display.displayId
      val owned = aliasRecord.firstOrNull { it.displayId == id }
      val alias = when {
        id == Display.DEFAULT_DISPLAY -> "real"
        owned != null -> owned.alias
        else -> "display-$id"
      }
      val kind = when {
        id == Display.DEFAULT_DISPLAY -> "physical"
        owned != null -> "virtual"
        (display.flags and Display.FLAG_PRESENTATION) != 0 -> "presentation"
        else -> "unknown"
      }
      val selectable = owned != null
      val reason = when {
        id == Display.DEFAULT_DISPLAY -> "真实屏幕是用户前台画面，不允许镜像或作为查看器目标。"
        owned != null -> UserCopy.APP_NAME + " 创建的虚拟屏，可作为查看器目标。"
        else -> "非 " + UserCopy.APP_NAME + " 创建的显示器没有受控输出 Surface，不能作为查看器目标。"
      }
      val metrics = DisplayMetrics()
      @Suppress("DEPRECATION")
      display.getRealMetrics(metrics)
      val viewerId = owned?.viewerId
      val state = runCatching { display.state }.getOrDefault(Display.STATE_UNKNOWN)
      out.put(
        JSONObject()
          .put("alias", alias)
          .put("displayId", id)
          .put("kind", kind)
          .put("label", if (id == Display.DEFAULT_DISPLAY) "真实屏幕" else "虚拟屏幕 " + alias.removePrefix("virtual-"))
          .put("state", when (state) {
            Display.STATE_ON -> "on"
            Display.STATE_OFF -> "off"
            Display.STATE_DOZE, Display.STATE_DOZE_SUSPEND -> "doze"
            else -> "unknown"
          })
          .put("width", metrics.widthPixels)
          .put("height", metrics.heightPixels)
          .put("densityDpi", metrics.densityDpi)
          .put("selectable", selectable)
          .put("reason", reason)
          .put("generation", synchronized(lock) { generation }),
      )
      if (viewerId != null) out.getJSONObject(out.length() - 1).put("viewerId", viewerId)
    }
    return out
  }

  /** Current public state for the Files-sidebar panel and controller responses. */
  fun status(context: Context): JSONObject {
    val appContext = context.applicationContext
    // 读路径解耦（0.14.0 缺陷修复）：设置页「刷新 Shizuku 状态」与面板轮询都走这里。
    // 若已授权但 UserService 尚未绑定，触发一次**后台**绑定并立即返回当前状态——下一次
    // 轮询（2s）即收敛为 ready。绝不在此阻塞等待（本函数在 UI/控制队列高频路径上）。
    val managed = BuildConfig.PHONE_CONTROL_CUA
    val privileged = if (managed) JSONObject() else {
      ShizukuTransport.kickBind(appContext)
      ShizukuTransport.status(appContext)
    }
    val active = synchronized(lock) { records.values.toList() }
    val selected = synchronized(lock) { selectedAlias }
    val out = JSONObject()
      .put("enabled", true)
      .put("ops", ops())
      .put("transports", JSONArray(listOf("shizuku")))
      .put("generation", synchronized(lock) { generation })
      .put("screens", screens(context))
      .put("selected", selected ?: JSONObject.NULL)
      .put("ownerSessionId", ownerSessionId ?: "")
      .put("viewers", viewerStatus())
    val first = active.firstOrNull { it.alias == selected } ?: active.firstOrNull()
    if (first != null) {
      if (selected == null || records[selected] == null) {
        synchronized(lock) { selectedAlias = first.alias }
        out.put("selected", first.alias)
      }
      return out.put("ok", true).put("state", "active").put("code", "vdisplay-active")
        .put("displayId", first.displayId)
        .put("aliases", JSONArray(active.map { it.alias }))
        .put("guidance", "虚拟屏幕 ${first.alias.removePrefix("virtual-")} 已激活（Android displayId=${first.displayId}）。")
    }
    if (managed) {
      val state = PhoneControlCua.status(appContext)
      val canPrepare = state.allows(ScreenTargets.VIRTUAL)
      return out.put("ok", canPrepare).put("state", if (canPrepare) "ready" else "blocked")
        .put("code", if (canPrepare) "vdisplay-ready" else "cua-unavailable")
        .put("guidance", managedVdisplayGuidance(
          state, PhoneControlCua.platform.realAccessibilityOnly, UiText.isEnglish(context),
        ))
    }
    if (privileged.optBoolean("ok")) {
      val shizukuIsRoot = privileged.optInt("uid", -1) == RootGrant.ROOT_UID
      if (shizukuIsRoot && !RootGrant.isGranted(appContext)) {
        return out.put("ok", false).put("state", "blocked").put("code", "root-grant-required")
          .put(
            "guidance",
            UiText.t(
              context,
              "Shizuku 正以 root（uid 0）运行，但「AI root 权限」未授权。请在设置页「手机控制」开启 AI root 权限，或改用无线调试（uid 2000）启动 Shizuku。",
              "Shizuku is running as root (uid 0), but AI root access is not enabled. Enable AI root access in Settings > Phone Control, or restart Shizuku via wireless debugging (uid 2000).",
            ),
          )
      }
      if (shizukuIsRoot) {
        return out.put("ok", true).put("state", "ready").put("code", "vdisplay-ready")
          .put("transports", JSONArray(listOf("shizuku", "root")))
          .put("guidance", UiText.t(context, "Shizuku（uid 0）与 AI root 权限已就绪；AI 可创建 1 块虚拟屏。", "Shizuku (uid 0) and AI root access are ready; the AI can create 1 virtual screen."))
      }
      return out.put("ok", true).put("state", "ready").put("code", "vdisplay-ready")
        .put("guidance", UiText.t(context, "Shizuku 已授权且 shell UserService 已就绪；AI 可创建 1 块虚拟屏。", "Shizuku is granted and the shell UserService is ready; the AI can create 1 virtual screen."))
    }
    if (directSuReady(appContext)) {
      return out.put("ok", true).put("state", "ready").put("code", "vdisplay-ready")
        .put("transports", JSONArray(listOf("root")))
        .put("guidance", UiText.t(context, "Root 通道已授权就绪；AI 可创建 1 块虚拟屏。", "The root channel is authorized and ready; the AI can create 1 virtual screen."))
    }
    return out.put("ok", false).put("state", "blocked")
      .put("code", privileged.optString("code", lastCode))
      .put("guidance", privileged.optString("guidance", lastGuidance))
  }

  /** Viewer ownership + independent bounds records, for the panel and for arbitration tests. */
  private fun viewerStatus(): JSONArray {
    val out = JSONArray()
    synchronized(lock) {
      for ((viewerId, bounds) in viewerBounds) {
        val owner = records.values.firstOrNull { it.viewerId == viewerId }
        out.put(
          JSONObject()
            .put("viewerId", viewerId)
            .put("target", owner?.alias ?: JSONObject.NULL)
            .put("presenting", owner != null && owner.viewerSurface != null)
            .put("bounds", bounds),
        )
      }
    }
    return out
  }

  /**
   * One Surface can only be owned by a single viewer at a time.
   *
   * The arbitration is a pure function so it can be unit-tested without an Android display:
   * a free target attaches, the same viewer may re-attach idempotently, and any other viewer is
   * refused with `viewer-target-occupied` instead of silently stealing or sharing the surface.
   */
  internal object ViewerArbitration {
    /** Verdict for one bind request. */
    enum class Verdict { ATTACH, OCCUPIED }

    /** @return ATTACH when [requestingViewerId] may own the target; OCCUPIED for a foreign owner. */
    fun decide(ownerViewerId: String?, requestingViewerId: String): Verdict =
      if (ownerViewerId == null || ownerViewerId == requestingViewerId) Verdict.ATTACH else Verdict.OCCUPIED
  }

  /** Create one non-mirrored public display on a user gesture or controller operation. */
  fun create(
    context: Context,
    args: JSONObject? = null,
    authorize: (() -> Boolean)? = null,
    backend: String? = null,
    appOwnedCua: Boolean = false,
    autoStarter: Boolean = false,
  ): JSONObject {
    val appContext = context.applicationContext
    if (appOwnedCua && (!BuildConfig.PHONE_CONTROL_CUA || authorize == null || !authorize())) return nativeDenied()
    val session = args?.optString("session", "")?.takeIf { it.isNotBlank() }
    // 0.14.0 用户口径修正：**隔离「可见性/操作」，但共享「物理资源」**。
    //
    // 为什么不是「每会话一块屏」：虚拟屏是**全局稀缺资源**（本版上限 MAX_VIRTUAL_DISPLAYS = 1，
    // 一块 VirtualDisplay 在系统里真实占位）。若按会话各持一块，第 2 个会话必然撞上限。
    // 我自己上一版就犯了这个错：幂等判断写成「本会话是否已有屏」，于是
    //   面板先建屏(owner=null) → 模型再建(owner=X) 被算作「本会话没有屏」→ 尝试建第 2 块 → 报上限。
    //
    // 正确的隔离边界：
    //   - 资源：**全局唯一**（上限就是上限，谁建都算同一块）；
    //   - 归属：只用于「呈现给谁看」（面板按会话显示），**不再用于拒绝操作**；
    //   - 销毁：任何会话都能关（用户明确要求，否则创建者消失后没人能关）。
    //
    // 因此幂等判断回到「本机是否已有屏」——存在即复用，无论它当初由谁创建。
    fun prepared(reused: Boolean): JSONObject {
      val slot = nativeDisplayAllocations().singleOrNull { it.alias == "virtual-1" }
        ?: return JSONObject().put("ok", false).put("code", "cua-virtual-target-missing").put("executed", "no")
      return JSONObject().put("ok", true).put("state", "active").put("screenId", slot.alias)
        .put("code", if (reused) "cua-virtual-reused" else "cua-virtual-created")
        .put("executed", if (reused) "no" else "yes")
        .put("starterAllocation", starterToken(slot.display.displayId, slot.allocationId))
    }
    val existing = synchronized(lock) { records.size }
    if (existing > 0) return if (authorize == null || authorize()) {
      if (appOwnedCua) prepared(true) else status(appContext)
    } else nativeDenied()
    // Managed phone control uses public own-content-only DisplayManager. No Shizuku/su call
    // is involved in allocating this app's own surface; legacy privileged paths stay unchanged.
    if (!appOwnedCua) when (backend) {
      "root" -> {
        if (!RootGrant.isGranted(appContext)) {
          return status(appContext).put("ok", false).put("executed", "no")
            .put("code", "root-grant-required")
            .put("guidance", "AI root 权限未开启或当前版本的免责确认已失效。")
        }
        if (!directSuReady(appContext)) {
          val bound = ShizukuTransport.ensureBound(appContext)
          if (!bound.optBoolean("ok")) return status(appContext).put("ok", false).put("executed", "no")
            .put("code", bound.optString("code", "shizuku-not-ready"))
            .put("guidance", bound.optString("guidance", "Shizuku 未就绪。"))
        }
      }
      "shizuku" -> {
        val bound = ShizukuTransport.ensureBound(appContext)
        if (!bound.optBoolean("ok")) return status(appContext).put("ok", false).put("executed", "no")
          .put("code", bound.optString("code", "shizuku-not-ready"))
          .put("guidance", bound.optString("guidance", "Shizuku 未就绪。"))
      }
      else -> {
        if (!directSuReady(appContext)) {
          val bound = ShizukuTransport.ensureBound(appContext)
          if (!bound.optBoolean("ok")) return status(appContext).put("ok", false).put("executed", "no")
            .put("code", bound.optString("code", "shizuku-not-ready"))
            .put("guidance", bound.optString("guidance", "Shizuku 未就绪。"))
          if (bound.optInt("uid", -1) == RootGrant.ROOT_UID && !RootGrant.isGranted(appContext)) {
            return status(appContext).put("ok", false).put("executed", "no")
              .put("code", "root-grant-required")
          }
        }
      }
    }

    // #520：旧版此处曾有 `existing >= MAX_VIRTUAL_DISPLAYS → vdisplay-limit` 分支，但它被上面的
    // 幂等复用早退（existing > 0 即 return）挡成死代码——MAX=1 时上限语义由「存在即复用」表达，
    // vdisplay-limit 错误码永不返回。刻意删除而非保留：未来把 MAX 调大时，放行面在这里补回
    // 上限分支并同步幂等早退条件（复用仅应发生在「未达上限」时），而不是让两个入口互相矛盾。
    val real = DisplayMetrics()
    @Suppress("DEPRECATION")
    (appContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager).defaultDisplay.getRealMetrics(real)
    val scale = (args?.optDouble("scale", VdisplayPrefs.scale(appContext)) ?: VdisplayPrefs.scale(appContext))
      .coerceIn(0.4, 1.0)
    val width = (args?.optInt("width", 0) ?: 0).takeIf { it > 0 }?.coerceIn(MIN_EDGE, MAX_EDGE)
      ?: Math.round(real.widthPixels * scale).toInt().coerceIn(MIN_EDGE, MAX_EDGE)
    val height = (args?.optInt("height", 0) ?: 0).takeIf { it > 0 }?.coerceIn(MIN_EDGE, MAX_EDGE)
      ?: Math.round(real.heightPixels * scale).toInt().coerceIn(MIN_EDGE, MAX_EDGE)

    synchronized(lock) {
      // UI and socket preparations may race. Never create a second screen or silently choose another.
      if (records.isNotEmpty()) return if (authorize == null || authorize()) {
        if (appOwnedCua) prepared(true) else status(appContext)
      } else nativeDenied()
      var nextReader: ImageReader? = null
      var nextThread: HandlerThread? = null
      var attemptedCreate = false
      var nextDisplay: VirtualDisplay? = null
      try {
        val dpi = (args?.optInt("densityDpi", 0) ?: 0).takeIf { it > 0 }?.coerceIn(120, 640)
          ?: Math.round(real.densityDpi * scale).toInt().coerceIn(120, 640)
        nextThread = HandlerThread("dsh-vdisplay-reader").also { it.start() }
        nextReader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
        nextReader.setOnImageAvailableListener({ source ->
          // This is not a pixel transport. Drain and close frames so the owned output surface stays
          // healthy while the visual viewer surface is attached separately.
          runCatching { source.acquireLatestImage()?.close() }
        }, Handler(nextThread.looper))
        // flags 组合（0.14.0 模拟器两轮实锤，两个方向都踩过，**不要再改**）：
        //
        //   ✅ `PUBLIC | OWN_CONTENT_ONLY | SUPPORTS_TOUCH | DESTROY_CONTENT_ON_REMOVAL | ROTATES_WITH_CONTENT`
        //   ❌ 去掉 OWN_CONTENT_ONLY → 创建直接抛：
        //        SecurityException: Requires ADD_MIRROR_DISPLAY, CAPTURE_VIDEO_OUTPUT or
        //        CAPTURE_SECURE_VIDEO_OUTPUT permission, or an appropriate MediaProjection token
        //        ... please use the flag VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY.
        //      即：不带该 flag，系统按「屏幕共享/镜像」处理，而镜像需要投屏权限（我们没有）。
        //      该 flag 是**非系统应用创建虚拟屏的必备条件**，故必须保留。
        //
        // DisplayManager 请求 flags 与 DisplayInfo 的结果不是同一命名空间；是否为
        // private 只能看返回 Display.FLAG_PRIVATE，不能以 dumpsys 未列 FLAG_PUBLIC 推断。
        // Android 15 对 PUBLIC 加 AUTO_MIRROR，再由 OWN_CONTENT_ONLY 清掉 AUTO_MIRROR；
        // 保留原非镜像路径，托管模式仅增加公开 presentation category。
        //
        // 这条结论的直接后果见 launchApp()。**2026-09-19 判定性实测更正**：原文写「private 屏上
        // **无法把第三方应用拉进来**（SafeActivityOptions.checkPermissions 拒；已验证 uid 2000 与
        // uid 10053 两条路都被拒）」——该结论在 MuMu x86_64 / API 35 上**不成立**：第三方应用
        // `com.endday.game` 经 `am start --display 2` 成功落在 display 2（普通 adb shell uid 2000
        // 与壳侧 UserService 两条路都试过）。故按实测改写为：**本机型成立、其它 ROM 待复核**；
        // 判定落点不靠这条前提，而由 launchApp 的落点回读（displaysRunning）如实回报。
        val flags = (FLAG_PUBLIC or FLAG_OWN_CONTENT_ONLY or FLAG_SUPPORTS_TOUCH or
          FLAG_DESTROY_CONTENT_ON_REMOVAL or FLAG_ROTATES_WITH_CONTENT) or
          // Android's public Presentation API requires the target Display.FLAG_PRESENTATION.
          // This is a display category, not permission to mirror, trust or capture another display.
          (if (appOwnedCua) DisplayManager.VIRTUAL_DISPLAY_FLAG_PRESENTATION else 0)
        val manager = appContext.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager
        // 序号分配（0.14.0 用户实报修正）：**复用已释放的序号**，而不是单调递增。
        //
        // 旧实现每建一块就 `nextAliasIndex += 1` 且从不回收，于是反复建/销毁会得到
        // virtual-1 → virtual-2 → virtual-3 …（实测复现）。三步后果：
        //   1) 序号无限膨胀，模型看到的别名与「本机有几块屏」脱节；
        //   2) 上限只有 1 块时，界面显示「虚拟屏 3」却切不回之前那块，用户无法理解；
        //   3) 与用户对「编号 = 当前屏幕的标识」的直觉冲突。
        //
        // 现在从 1 起找**最小的未占用序号**（被销毁的号立刻可复用），因此稳定表现为：
        // 没有屏时新建恒为 virtual-1；有 1 块时第二块才是 virtual-2（但上限 1，见 MAX_）。
        val alias = run {
          var candidate = 1
          while (records.containsKey("virtual-$candidate")) candidate += 1
          "virtual-$candidate"
        }
        if (authorize != null && !authorize()) {
          nextReader.close(); nextThread.quitSafely()
          return nativeDenied()
        }
        attemptedCreate = true
        val created = manager.createVirtualDisplay(
          "DSH $alias",
          width,
          height,
          dpi,
          nextReader.surface,
          flags,
        ) ?: throw IllegalStateException("DisplayManager returned null VirtualDisplay")
        nextDisplay = created
        if (appOwnedCua && (created.display.displayId <= 0 || !created.display.isValid || authorize?.invoke() != true)) {
          created.release(); nextReader.close(); nextThread.quitSafely()
          return JSONObject().put("ok", false).put("code", "cua-virtual-authorization-changed").put("executed", "unknown")
        }
        records[alias] = Record(alias, created, ++lastAllocationId, nextReader, nextThread, width, height, dpi,
          owner = session, managed = appOwnedCua, cuaStarter = com.dsharnessmobile.shell.nativecontrol.CuaStarterProgress(appOwnedCua && autoStarter))
        if (selectedAlias == null) selectedAlias = alias
        if (ownerSessionId == null && session != null) ownerSessionId = session
        generation += 1
        lastCode = "vdisplay-active"
        lastGuidance = "$alias 已创建。"
        Log.i(TAG, "created alias=$alias displayId=${created.display.displayId} size=${width}x$height dpi=$dpi generation=$generation")
        return if (appOwnedCua) prepared(false) else status(appContext)
      } catch (t: Throwable) {
        if (appOwnedCua) runCatching { nextDisplay?.release() }
        runCatching { nextReader?.close() }
        runCatching { nextThread?.quitSafely() }
        lastCode = if (t is SecurityException) "vd-denied-flags" else "vd-create-failed"
        lastGuidance = t.javaClass.simpleName + ": " + (t.message ?: "")
        Log.w(TAG, "create failed $lastGuidance")
        if (appOwnedCua) return JSONObject().put("ok", false)
          .put("code", if (t is SecurityException) "cua-virtual-android-denied" else "cua-virtual-create-failed")
          .put("executed", if (t is SecurityException || !attemptedCreate) "no" else "unknown")
        return status(appContext).put("code", lastCode).put("guidance", lastGuidance)
      }
    }
  }

  /** Explicitly remove one display; DESTROY_CONTENT_ON_REMOVAL prevents third-party task migration. */
  fun destroy(context: Context, args: JSONObject? = null, authorize: (() -> Boolean)? = null): JSONObject = synchronized(lock) {
    val session = args?.optString("session", "")?.takeIf { it.isNotBlank() }
    // 销毁权限（用户明确要求）：**任何会话都能销毁**（模型与人都能关掉）。
    //
    // 为什么不能按归属收窄：虚拟屏是**有上限的稀缺系统资源**（当前上限 1 块）。若只允许创建者
    // 销毁，那么「创建它的那个对话被关闭/切走」之后，这块屏就**永远没人能关**——只能靠用户去设置页
    // 强制销毁。隔离的目的是「各会话看不到、不阻塞」，不是「把资源锁死」。
    //
    // 选择顺序：显式 target → 本会话自己的屏 → 当前选中 → 任意一块（保证只要存在就能关掉）。
    val requested = args?.optString("target", "").orEmpty().ifBlank { selectedAlias }
    if (authorize != null && (requested == null || !records.containsKey(requested)))
      return nativeDenied().put("code", "screen-not-found")
    val alias = requested?.takeIf { records.containsKey(it) }
      ?: records.values.firstOrNull { it.owner == session }?.alias
      ?: records.keys.firstOrNull()
      ?: return status(context.applicationContext)
    if (authorize != null && !authorize()) return nativeDenied()
    val record = records.remove(alias) ?: return status(context.applicationContext)
    runCatching { record.display.release() }
    runCatching { record.reader.close() }
    runCatching { record.thread.quitSafely() }
    record.viewerId?.let { viewerBounds.remove(it) }
    if (selectedAlias == alias) selectedAlias = records.keys.firstOrNull()
    if (records.isEmpty()) ownerSessionId = null
    generation += 1
    lastCode = "vdisplay-destroyed"
    lastGuidance = "$alias 已销毁；不会回退或迁移到真实屏幕。"
    Log.i(TAG, "destroyed alias=$alias generation=$generation remaining=${records.size}")
    status(context.applicationContext)
  }

  /**
   * Rust-authorized vd* entry point.
   *
   * The caller has already verified the committed Rust plan and passes its bound [screenId]. Unlike
   * [destroy] / [launchApp], an explicit alias is never replaced by the selected screen: a missing
   * alias is reported as such. [allowSelectFallback] is only for read-only vdInfo.
   *
   * @param op one of the supported virtual-display operations.
   * @param args validated Rust arguments (geometry or package).
   * @param screenId the alias bound by the Rust plan.
   * @param allowSelectFallback true only for vdInfo, which may report the selected screen when the
   *   planned alias no longer exists.
   */
  internal fun executeAuthorized(
    context: Context,
    op: String,
    args: JSONObject,
    screenId: String,
    allowSelectFallback: Boolean = false,
    authorize: (() -> Boolean)? = null,
    backend: String? = null,
  ): JSONObject {
    val appContext = context.applicationContext
    val alias = screenId.trim()
    if (alias.isEmpty() || alias == ScreenTargets.REAL) {
      return JSONObject().put("ok", false).put("code", "invalid-screen")
        .put("guidance", "Rust 计划没有绑定可执行的虚拟屏别名。")
    }
    val explicit = recordOf(alias)
    if (allowSelectFallback && op == "vdInfo" && explicit == null) {
      return status(appContext).put("screenId", alias)
    }
    if (explicit == null && op !in setOf("vdCreate", "vdInfo")) {
      return JSONObject().put("ok", false).put("code", "screen-not-found")
        .put("screenId", alias)
        .put("guidance", "目标虚拟屏 " + alias + " 不存在；不会改用当前选中屏幕。")
    }
    return when (op) {
      "vdCreate" -> {
        val existing = activeAliases()
        val creatable = (existing.isEmpty() && alias == "virtual-1") || existing == listOf(alias)
        if (!creatable) {
          JSONObject().put("ok", false).put("code", "vdisplay-alias-mismatch")
            .put("screenId", alias).put("aliases", JSONArray(existing))
            .put("guidance", "可创建的虚拟屏别名与本计划的 " + alias + " 不一致；未创建第二块屏。")
        } else {
          val created = create(appContext, args, authorize, backend)
          if (created.optString("executed") == "no") return created
          if (created.optJSONArray("aliases")?.let { array ->
              (0 until array.length()).any { array.optString(it) == alias }
            } == true || activeAliases() == listOf(alias)) {
            // Reuse preserves the existing alias; a fresh allocation is checked against the plan.
            if (existing == listOf(alias)) created.put("alias", alias)
            created
          }
          else JSONObject().put("ok", false).put("code", "vdisplay-alias-mismatch")
            .put("screenId", alias).put("guidance", "创建结果没有登记计划绑定的 " + alias + "。")
        }
      }
      "vdDestroy" -> destroy(appContext, JSONObject().put("target", alias), authorize)
      "vdLaunch" -> launchSettingsProbe(appContext, JSONObject(args.toString()).put("target", alias), authorize, backend)
      "vdLaunchApp" -> launchApp(appContext, args.optString("pkg", ""), alias, authorize, backend)
      "vdInfo" -> if (authorize == null || authorize()) status(appContext) else nativeDenied()
      else -> JSONObject().put("ok", false).put("code", "platform-adapter-unavailable")
        .put("screenId", alias)
    }.also { result ->
      // The adapter and dispatcher bind the receipt to the plan; nothing here may rewrite it.
      result.put("screenId", alias)
    }
  }

  private fun nativeDenied(): JSONObject = JSONObject().put("ok", false)
    .put("code", "authorize-denied").put("executed", "no")

  /** 单引号安全转义，用于把固定 argv 安全拼给 `su -c`。 */
  internal fun shellQuote(raw: String): String = "'" + raw.replace("'", "'\\''") + "'"

  /** 纯函数传输选择：显式 `shizuku` 计划绝不升级 root；显式 `root` 计划优先直连 su，否则走 uid 0 Shizuku。 */
  internal fun resolveTransport(backend: String?, directSuReady: Boolean, shizukuOk: Boolean): String = when (backend) {
    "shizuku" -> "shizuku"
    "root" -> if (directSuReady) "su" else "shizuku-root"
    else -> if (!shizukuOk && directSuReady) "su" else "shizuku"
  }

  private fun directSuReady(context: Context): Boolean =
    RootGrant.isGranted(context) && RootAccess.isGranted(context) && RootAccess.suPath() != null

  private fun runPrivilegedShell(context: Context, command: String, timeoutMs: Int, backend: String?): JSONObject {
    val transport = resolveTransport(backend, directSuReady(context), ShizukuTransport.status(context).optBoolean("ok"))
    return when (transport) {
      "su" -> RootAccess.execRoot(context, SHELL_PATH_PREFIX + command, timeoutMs)
      "shizuku-root" -> ShizukuTransport.runShell(context, command, timeoutMs, expectedUid = RootGrant.ROOT_UID)
      else -> ShizukuTransport.runShell(
        context, command, timeoutMs,
        expectedUid = if (backend == "shizuku") 2000 else null,
      )
    }
  }

  private fun runPrivilegedArgv(
    context: Context,
    argv: Array<String>,
    backend: String?,
    authorize: (() -> Boolean)? = null,
  ): JSONObject {
    val transport = resolveTransport(backend, directSuReady(context), ShizukuTransport.status(context).optBoolean("ok"))
    return when (transport) {
      "su" -> {
        val permitted = java.util.concurrent.atomic.AtomicBoolean(false)
        val gate: () -> Boolean = {
          val ok = authorize?.invoke() ?: true
          permitted.set(ok)
          ok
        }
        val command = SHELL_PATH_PREFIX + argv.joinToString(" ") { shellQuote(it) }
        val result = RootAccess.execRoot(context, command, 8_000, gate)
        val complete = permitted.get() && RootAccess.suAcknowledgement(result) && !result.optBoolean("noReplay")
        val preDispatchRefused = !result.has("exitCode") && result.optString("code") in SU_PRE_DISPATCH_REFUSALS
        val executed = when {
          complete -> "yes"
          !permitted.get() || preDispatchRefused -> "no"
          else -> "unknown"
        }
        result.put("ok", complete && result.optBoolean("ok")).put("executed", executed)
      }
      "shizuku-root" -> ShizukuTransport.runController(
        context, argv, authorize = authorize, expectedUid = RootGrant.ROOT_UID,
      )
      else -> ShizukuTransport.runController(
        context, argv, authorize = authorize,
        expectedUid = if (backend == "shizuku") 2000 else null,
      )
    }
  }

  /**
   * Select the controller-owned presentation target. The real screen is not mirrorable and is
   * rejected with `screen-not-selectable`; an unknown alias is `screen-not-found`.
   */
  fun select(context: Context, alias: String?): JSONObject {
    val normalized = alias?.trim().orEmpty()
    val record = recordOf(normalized)
      ?: return status(context.applicationContext).put("ok", false)
        .put("code", if (normalized == ScreenTargets.REAL) "screen-not-selectable" else "screen-not-found")
        .put("guidance", if (normalized == ScreenTargets.REAL) {
          "真实屏幕不允许镜像，不能作为查看器目标。"
        } else {
          UiText.t(
            context,
            "没有名为 $normalized 的 " + UserCopy.APP_NAME + " 虚拟屏；先让 AI 创建虚拟屏。",
            "No " + UserCopy.APP_NAME + " virtual screen named $normalized; ask the AI to create one first.",
          )
        })
    synchronized(lock) {
      selectedAlias = record.alias
      generation += 1
    }
    Log.i(TAG, "selected target=${record.alias}")
    return status(context.applicationContext)
  }

  /**
   * Attach one viewer Surface to a target with viewer arbitration.
   *
   * A display's output Surface can only be owned by one viewer at a time. A second viewer binding
   * the same target gets `viewer-target-occupied` instead of silently sharing/replacing the surface.
   */
  fun attachViewerSurface(context: Context, viewerId: String, alias: String?, surface: Surface): JSONObject {
    val id = viewerId.trim().ifBlank { "files-sidebar" }
    val requested = alias?.trim().orEmpty().ifBlank { synchronized(lock) { selectedAlias } }
    val record = recordOf(requested)
      ?: return status(context.applicationContext).put("ok", false)
        .put("code", if (requested == ScreenTargets.REAL) "screen-not-selectable" else "screen-not-found")
        .put("viewerId", id)
        .put("guidance", "既没有目标虚拟屏，也没有可回退的真实屏。先创建并选择虚拟屏。")
    synchronized(lock) {
      val owner = record.viewerId
      if (ViewerArbitration.decide(owner, id) == ViewerArbitration.Verdict.OCCUPIED) {
        return status(context.applicationContext).put("ok", false)
          .put("code", "viewer-target-occupied")
          .put("viewerId", id)
          .put("owner", owner)
          .put("target", record.alias)
          .put("guidance", "虚拟屏 ${record.alias} 正由查看器 $owner 显示；同一 Surface 不能同时挂到两个查看器。")
      }
      // D4（0.14.11）：旧写法先落归属再 setSurface，并把 setSurface 的失败 runCatching 吞掉；
      // 而 presenting 由 viewerSurface 非空推出 ⇒ 黑屏也报「已挂」。现在先请求输出面，
      // 成功才落归属；失败回结构化原因、不占用目标（下一次打开查看器还能正常绑）。
      val applied = runCatching { record.display.setSurface(surface) }.isSuccess
      if (!applied) {
        return status(context.applicationContext).put("ok", false)
          .put("code", "attach-surface-failed")
          .put("viewerId", id)
          .put("target", record.alias)
          .put("guidance", "虚拟屏 " + record.alias + " 的输出面切换失败（Surface 已失效或被系统拒绝）；画面不会显示，请重新打开查看器。")
      }
      record.viewerId = id
      record.viewerSurface = surface
      selectedAlias = record.alias
      generation += 1
    }
    Log.i(TAG, "viewer=$id attached to ${record.alias} displayId=${record.displayId}")
    return status(context.applicationContext)
  }

  /** Release one viewer's ownership and fall back to the owned ImageReader output. */
  fun releaseViewerSurface(context: Context, viewerId: String, surface: Surface? = null): JSONObject {
    val id = viewerId.trim().ifBlank { "files-sidebar" }
    synchronized(lock) {
      for (record in records.values) {
        if (record.viewerId != id) continue
        if (surface != null && record.viewerSurface !== surface) continue
        record.viewerId = null
        record.viewerSurface = null
        runCatching { record.display.setSurface(record.reader.surface) }
      }
      generation += 1
    }
    Log.i(TAG, "viewer=$id released")
    return status(context.applicationContext)
  }

  /** Store one viewer's independent geometry record (diagnostics + multi-window arbitration). */
  fun setViewerBounds(viewerId: String, bounds: JSONObject) {
    val id = viewerId.trim().ifBlank { "files-sidebar" }
    synchronized(lock) { viewerBounds[id] = bounds }
  }

  /**
   * Fixed display-scoped input proof. A successful result means the shell UserService accepted a
   * low-level key injection targeted at the dynamic virtual display rather than display 0.
   */
  fun sendBackProbe(context: Context, args: JSONObject? = null): JSONObject {
    val target = args?.optString("target", "").orEmpty().ifBlank { null }
    val record = selectedRecord() ?: recordOf(target)
      ?: return status(context.applicationContext).put("ok", false).put("code", "screen-not-ready")
        .put("guidance", "虚拟屏幕尚未创建，无法测试跨屏输入。")
    val id = record.displayId
    val result = ShizukuTransport.runController(
      context.applicationContext,
      arrayOf("/system/bin/input", "-d", id.toString(), "keyevent", "4"),
    )
    val out = status(context.applicationContext)
    out.put("input", result)
    return if (result.optBoolean("ok")) {
      out.put("guidance", "Shizuku 已向 ${record.alias} 注入返回键（displayId=$id）；真实屏未作为回退目标。")
    } else {
      out.put("ok", false).put("code", "vd-input-failed")
        .put("guidance", "虚拟屏输入失败：" + result.optString("stdout", result.optString("guidance", "")))
    }
  }

  /**
   * Minimal fixed-action proof: launch Android Settings onto the selected virtual display through
   * the shell UserService. This command contains no model/user supplied shell text.
   */
  fun launchSettingsProbe(
    context: Context,
    args: JSONObject? = null,
    authorize: (() -> Boolean)? = null,
    backend: String? = null,
  ): JSONObject {
    requireOwner("vdLaunch", args?.optString("session", "")?.takeIf { it.isNotBlank() })?.let { return it }
    val target = args?.optString("target", "").orEmpty().ifBlank { null }
    if (authorize != null) return launchApp(context, "com.android.settings", target, authorize, backend)
    val record = (if (target != null) recordOf(target) else selectedRecord())
      ?: return status(context.applicationContext).put("ok", false).put("code", "screen-not-ready")
        .put("guidance", "虚拟屏幕尚未创建，无法拉起测试应用。")
    touch(record.alias) // #671：往这块屏送任务 = 使用中。
    val id = record.displayId
    val result = runPrivilegedArgv(
      context.applicationContext,
      arrayOf("am", "start", "--display", id.toString(), "-a", "android.settings.SETTINGS"),
      backend = backend,
      authorize = authorize,
    )
    val out = status(context.applicationContext)
    out.put("launch", result)
    if (result.optBoolean("ok")) {
      out.put("guidance", "Android 设置已由 Shizuku 拉起到 ${record.alias}（displayId=$id）。")
    } else {
      out.put("ok", false).put("code", "vd-launch-failed")
        .put("guidance", "虚拟屏已创建，但 shell 拉起测试应用失败：" + result.optString("stdout", result.optString("guidance", "")))
    }
    return out
  }

  /**
   * 向指定屏幕注入输入（坐标 / 按键 / 文本）——虚拟屏「坐标模式」的真实执行面。
   *
   * 为什么必须有（0.14.0 用户实报）：`android_ui_click` 的 guidance 明确告诉模型「纯 Shizuku 下
   * 只能坐标操作，用 nx/ny 或 x/y」，但**真实执行面只有 `/system/bin/input`（无屏幕维度）**；
   * 于是 virtual-only 范围下那条路被范围门正确拒掉，模型收到的却是「请改用坐标」——**指引指向
   * 一条不存在的路**。提示与能力不一致，比直接拒绝更糟。
   *
   * 本函数补上 `input -d <displayId>` 这一段（displayId 来自原生注册表，绝不为 0）。
   *
   * 载荷约束：verb 只接受白名单枚举；坐标/键码为 Int；文本按 UTF-8 作为**单个 argv 元素**传递
   * （不经 shell 解析，因此无需转义，也不存在中文被误解码的问题）。
   *
   * @param verb - tap / swipe / keyevent / text。
   * @param args - tap{x,y} / swipe{x,y,x2,y2,duration} / keyevent{keycode} / text{text}。
   * @param target - 虚拟屏别名；缺省取当前选中/第一块。
   * @returns 结果对象（ok/code/guidance/screenId/displayId）。
   */
  fun input(context: Context, verb: String, args: JSONObject, target: String? = null): JSONObject {
    val appContext = context.applicationContext
    // An explicit target is authoritative; never redirect its input to the selected display.
    val record = (if (target != null) recordOf(target) else selectedRecord())
      ?: return status(appContext).put("ok", false).put("code", "screen-not-ready")
        .put("guidance", "虚拟屏幕尚未创建，无法向其注入输入；可先 android_vdisplay_create。")
    val scope = ScreenScopePrefs.current(appContext)
    val denial = scope.inputDenial(record.alias)
    if (denial != null) {
      return JSONObject()
        .put("ok", false).put("code", denial).put("reason", denial)
        .put("scope", scope.wire).put("screenId", record.alias).put("displayId", record.displayId)
        .put("guidance", "当前屏幕范围为 ${scope.wire}，拒绝向 ${record.alias} 注入输入。")
    }
    val id = record.displayId
    val argv = ArrayList<String>(12)
    argv += arrayOf("/system/bin/input", "-d", id.toString())
    when (verb) {
      "tap" -> argv += arrayOf("tap", args.optInt("x", -1).toString(), args.optInt("y", -1).toString())
      "swipe" -> {
        val duration = args.optInt("duration", 300).coerceIn(1, 20_000)
        argv += arrayOf(
          "swipe",
          args.optInt("x", -1).toString(), args.optInt("y", -1).toString(),
          args.optInt("x2", -1).toString(), args.optInt("y2", -1).toString(),
          duration.toString(),
        )
      }
      "keyevent" -> argv += arrayOf("keyevent", args.optInt("keycode", -1).toString())
      "text" -> {
        val text = args.optString("text", "")
        if (text.isEmpty() || text.length > 500) {
          return JSONObject().put("ok", false).put("code", "invalid-text")
            .put("guidance", "text 长度需为 1-500。")
        }
        argv += arrayOf("text", text)
      }
      else -> return JSONObject().put("ok", false).put("code", "unknown-input-verb")
        .put("guidance", "verb 必须是 tap / swipe / keyevent / text。")
    }
    val result = ShizukuTransport.runController(appContext, argv.toTypedArray())
    val out = JSONObject()
      .put("displayId", id)
      .put("screenId", record.alias)
      .put("generation", synchronized(lock) { generation })
    return if (result.optBoolean("ok")) {
      out.put("ok", true).put("code", "vd-input-ok").put("verb", verb)
        .put("guidance", "已在 ${record.alias}（displayId=$id）注入 $verb；真实屏前台不受影响。")
    } else {
      out.put("ok", false).put("code", "vd-input-failed").put("verb", verb)
        .put("guidance", "虚拟屏输入失败：" + result.optString("stdout", result.optString("error", "")))
    }
  }

  /**
   * 把任意应用拉起到指定屏幕（模型面 `android_app_launch { screenId }` 的落点）。
   *
   * 为什么必须单独有这一条（0.14.0 用户实报）：`android_app_launch` 走的是引擎侧特权 shell 的
   * `monkey -p <pkg>`——那条命令**没有屏幕维度**，永远落在真实屏上。于是「在虚拟屏里开个应用」
   * 这件事在工具面根本无法表达：模型只能看着一块空虚拟屏。
   *
   * 权限主体（关键）：**必须由壳侧自己发起**。`monkey` 没有屏幕维度；`am start --display` 虽然正确，
   * 但 uid 2000（Shizuku shell）不是这块 VirtualDisplay 的 owner，会被 SafeActivityOptions 拒绝。
   * 壳侧持有该屏，用 `ActivityOptions.setLaunchDisplayId` 直接拉起即可。
   *
   * 载荷约束：包名按 Android 包名文法**白名单校验**；displayId 取自原生注册表（Int）。
   *
   * @param pkg - 目标包名（须匹配 Android 包名文法）。
   * @param target - 虚拟屏别名；缺省取当前选中/第一块。
   * @returns 结果对象（ok/code/guidance/screenId/displayId）。
   */
  fun launchApp(
    context: Context,
    pkg: String,
    target: String? = null,
    authorize: (() -> Boolean)? = null,
    backend: String? = null,
  ): JSONObject {
    val appContext = context.applicationContext
    if (!Regex("^[a-zA-Z][\\w.]*$").matches(pkg)) {
      return JSONObject().put("ok", false).put("code", "invalid-package")
        .put("guidance", "包名不合法：$pkg（须为 Android 包名文法，如 com.example.app）。")
    }
    val record = (if (target != null) recordOf(target) else selectedRecord())
      ?: return status(appContext).put("ok", false).put("code", "screen-not-ready")
        .put("guidance", "虚拟屏幕尚未创建，无法在其上拉起应用；可先 android_vdisplay_create。")
    touch(record.alias) // #671：往这块屏送任务 = 使用中。
    val id = record.displayId
    if (authorize != null) {
      val before = runPrivilegedShell(appContext, ACTIVITY_DISPLAY_PROBE, 8_000, backend)
      if (!before.optBoolean("ok")) return JSONObject().put("ok", false)
        .put("code", "vd-launch-state-unavailable").put("executed", "no").put("screenId", record.alias)
      val priorDisplays = displaysRunning(pkg, before.optString("stdout"))
      if (priorDisplays.any { it != id }) return JSONObject().put("ok", false)
        .put("code", "vd-launch-denied").put("executed", "no").put("screenId", record.alias)
        .put("landedDisplayIds", JSONArray(priorDisplays.toList()))
        .put("guidance", "$pkg 已在其他屏幕（displayId=${priorDisplays.joinToString(",")}）存在任务，拒绝在 ${record.alias} 重复拉起以避免抢回真实屏。")
    }
    // 拉起路径（0.14.0 模拟器逐条实测，**四条路只有最后一条成立**）：
    //
    //   ① `monkey -p <pkg> --display <id>`            → Error: Unknown option: --display（monkey 无屏幕维度）
    //   ② `am start --display <id>` 经 Shizuku(uid 2000) → SecurityException: Permission Denial ... uid=2000
    //   ③ 进程内 `ActivityOptions.setLaunchDisplayId`   → SecurityException: Permission Denial ... uid=10053
    //      （owner 本人也拒；SafeActivityOptions.checkPermissions 依据的是 START_ACTIVITIES_FROM_BACKGROUND
    //       等特权，普通应用没有）
    //   ④ ✅ `am start --display <id> -n <component>` 经**特权 shell 通道**（Shizuku UserService 或独立授权 Root）
    //      → 实测成功：Settings 成为该 display 上的 task，a11y 也能看到它的窗口。
    //
    // 注意 ① 与 ④ 的区别不是「命令」而是**经由谁来执行**：同一台设备、同一个 uid=2000，
    // 经 UserService 的 binder 调用（`runController`）走的是特权路径，直接 adb shell 拼字符串则被拒。
    // 因此这里用 `runPrivilegedArgv`（固定 argv / 逐参数单引号包裹，包名已白名单校验，模型可控内容不进 shell 文本）。
    // 先解析 launcher 组件，再拉起——两步都是固定 argv。
    val resolved = runPrivilegedArgv(
      appContext,
      arrayOf("cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.LAUNCHER", pkg),
      backend = backend,
    )
    val component = resolved.optString("stdout", "")
      .lineSequence().map { it.trim() }.lastOrNull { it.contains("/") } ?: ""
    if (!resolved.optBoolean("ok") || component.isEmpty() || !component.startsWith("$pkg/")) {
      return status(appContext).put("ok", false).put("code", "vd-launch-unresolved")
        .put("displayId", id).put("screenId", record.alias)
        .put("guidance", "无法解析 " + pkg + " 的启动组件（可能未安装或无 launcher 入口）：" + component)
    }
    val result = runPrivilegedArgv(
      appContext,
      arrayOf("am", "start", "--display", id.toString(), "-n", component),
      backend = backend,
      authorize = authorize,
    )
    if (result.optString("executed") == "no") return result.put("screenId", record.alias)
    val amTail = result.optString("stdout", result.optString("error", "")).trim().takeLast(400)
    val out = status(appContext).put("displayId", id).put("screenId", record.alias)
    if (!result.optBoolean("ok")) {
      return out.put("ok", false).put("code", "vd-launch-failed")
        .put("guidance", "虚拟屏已创建，但跨屏拉起失败（am 退出码非 0）：" + amTail)
    }
    // ── 落点回读（C1；0.14.1 设备实测缺陷）──────────────────────────────────────
    //
    // **退出码 0 不等于落在目标屏。** 2026-09-19 设备实测：目标包已在真实屏有 task 时，
    // `am start --display 2` 依旧回 0，同时打印
    //   Warning: Activity not started, intent has been delivered to currently running top-most instance.
    // 修复前本函数在这条路径上无条件报「已拉起到 virtual-N；真实屏前台不变」——**假成功**，
    // 用户的「在虚拟屏里启动软件却跳到真实屏」正是它。判据改为**设备事实**：按 displayId 分组
    // 读回该包的 ActivityRecord（见 [displaysRunning]）。
    //
    // 三态如实回报（与 A1 的同一条纪律：不确定就说不知道，不得说成功）：
    //   - 包在目标屏  → ok=true  vd-launched
    //   - 包只在别的屏 → ok=false vd-launch-denied（带 landedDisplayIds）
    //   - 读不到       → ok=true  vd-launched-unverified（明写「不构成落点证明」并给出复核手段）
    val probe = runPrivilegedShell(appContext, ACTIVITY_DISPLAY_PROBE, 15_000, backend)
    if (!probe.optBoolean("ok")) {
      return out.put("ok", true).put("code", "vd-launched-unverified")
        .put("guidance", "已请求把 " + pkg + " 拉起到 " + record.alias + "（displayId=" + id + "），但**落点回读不可用**"
          + "（" + probe.optString("code", probe.optString("error", "dumpsys 调用失败")) + "）——本次不构成落点证明。"
          + "请用 android_ui_dump { screenId=\"" + record.alias + "\" } 复核该屏内容。" + amTail)
    }
    val landed = displaysRunning(pkg, probe.optString("stdout", ""))
    out.put("landedDisplayIds", org.json.JSONArray(landed.toList()))
    if (landed.isEmpty()) {
      return out.put("ok", true).put("code", "vd-launched-unverified")
        .put("guidance", "已请求把 " + pkg + " 拉起到 " + record.alias + "（displayId=" + id + "），但回读里找不到该包的任何 "
          + "ActivityRecord（应用可能已崩溃/退出）——本次不构成落点证明，请用 android_ui_dump 复核该屏内容。" + amTail)
    }
    if (!landed.contains(id)) {
      return out.put("ok", false).put("code", "vd-launch-denied")
        .put("guidance", "拉起未落在虚拟屏：" + pkg + " 实际出现在 displayId=" + landed.joinToString(",")
          + "（目标是 " + id + "）。可能原因：该应用已在真实屏有任务并被系统带到前台（am 仍回退出码 0）。"
          + "可先 android_ui_global home 回到桌面，或改用该应用在虚拟屏内的启动入口重试。" + amTail)
    }
    out.put("ok", true).put("code", "vd-launched")
      .put("guidance", "已把 " + pkg + " 拉起到 " + record.alias + "（displayId=" + id + "，组件 " + component
        + "）；落点已回读确认，真实屏前台不变。")
    return out
  }

  /**
   * 从 `dumpsys activity activities` 的输出里解析「某包当前出现在哪些 display」。
   *
   * 纯函数（无 IO、无全局态）⇒ 直接单测（含真实设备输出样本）。
   *
   * 输出形态（API 35 / MuMu x86_64 实测，按屏分组、`Display #<n>` 是分组锚点）：
   * ```
   * Display #0 (activities from top to bottom):
   *     topResumedActivity=ActivityRecord{... u0 com.x/.MainActivity t123}
   * Display #2 (activities from top to bottom):
   *     topResumedActivity=ActivityRecord{... u0 com.y/.MainActivity t494}
   * ```
   * 判据刻意收窄到 `ActivityRecord{` 行 + `包名/` 精确前缀：Task 行里的 `A=10051:com.x`
   * 是 **affinity** 不是落点，拿它判会得出错误结论。解析不出任何分组时返回空集——
   * 调用方据此报「回读不可用」，**绝不据此判成功**（空集与「不在目标屏」是两件事，见 [launchApp]）。
   */
  internal fun displaysRunning(pkg: String, activitiesDump: String): Set<Int> {
    val out = LinkedHashSet<Int>()
    if (pkg.isBlank()) return out
    val header = Regex("""^\s*Display #([0-9]+)""")
    val supervisorHeader = Regex("""^\s*Display:\s*mDisplayId=([0-9]+)""")
    val sectionBoundary = Regex("""^ActivityTaskSupervisor\b""")
    val member = Regex("""(^|[\s:])""" + Regex.escape(pkg) + """/""")
    var current = -1
    for (line in activitiesDump.lineSequence()) {
      val hit = header.find(line) ?: supervisorHeader.find(line)
      if (hit != null) {
        current = hit.groupValues[1].toIntOrNull() ?: -1
        continue
      }
      if (sectionBoundary.containsMatchIn(line)) {
        current = -1
        continue
      }
      if (current < 0 || !line.contains("ActivityRecord{")) continue
      if (member.containsMatchIn(line)) out += current
    }
    return out
  }

  /** 归属校验（不含绑定）：非归属会话的生命周期操作一律拒绝；旧调用（不带会话）放行。 */
  private fun requireOwner(op: String, session: String?): JSONObject? {
    val current = ownerSessionId ?: return null
    if (session == null || session == current) return null
    return JSONObject().put("ok", false).put("code", "vdisplay-session-busy").put("op", op)
      .put("ownerSessionId", current)
      .put("guidance", "虚拟屏正由另一个会话使用；请回到该会话，或由用户在设置页强制销毁。")
  }

  /**
   * 该 viewer 是否**仍然**持有一块屏的 Surface（0.14.11，D5 / PR #833）。
   *
   * 宿主只在 releaseViewerSurface / surfaceDestroyed 时复位自己的 attached；屏被
   * destroy / 空闲回收 / 强制销毁时 records 会被清掉，宿主的 attached 却留成 true ⇒
   * applyStageBounds 的 if (!attached) 永远不成立，新建的屏再也挂不上（侧栏永久旧帧）。
   * 宿主据此每帧自查真源，把「屏不在了」变成已知事实，而不是等轮询间接发现。
   */
  internal fun holdsViewerSurface(viewerId: String): Boolean {
    val id = viewerId.trim().ifBlank { "files-sidebar" }
    synchronized(lock) { return records.values.any { it.viewerId == id && it.viewerSurface != null } }
  }

  /** 当前选中（或第一块）虚拟屏的分辨率；无屏返回 null（浮窗按此保持宽高比）。 */
  internal fun activeSize(): Pair<Int, Int>? {
    // 锁内只做 record 选择，活值查询放锁外（与 contentSizeForAlias 同一纪律）。
    val record = synchronized(lock) { records[selectedAlias] ?: records.values.firstOrNull() }
      ?: return null
    return liveOrSnapshotSize(record)
  }

  /**
   * 活值优先的内容尺寸：Display 活值 → 建屏快照兜底，经 [VdisplayLetterbox.chooseLiveOrSnapshot] 决策。
   *
   * 为什么必须活值（0.14.10 issue ① 设备锤定）：虚拟屏带 FLAG_ROTATES_WITH_CONTENT，建屏后
   * 方向可随内容翻转（dumpsys 实测 mCurrentLayerStackRect 由 675x1200 翻成 1200x675），而
   * Record.width/height 是建屏瞬间的快照、全仓无任何回写路径——按快照算的 frame 与活内容
   * 渲染方向相反时画面整体拉伸。读取与 screens() 同一模式（Display 缓存读 +
   * @Suppress(DEPRECATION)）；查询异常/非法时回退快照。
   */
  private fun liveOrSnapshotSize(record: Record): Pair<Int, Int> {
    val metrics = DisplayMetrics()
    val live: Pair<Int, Int>? = runCatching {
      @Suppress("DEPRECATION")
      record.display.display.getRealMetrics(metrics)
      metrics.widthPixels to metrics.heightPixels
    }.getOrNull()
    return VdisplayLetterbox.chooseLiveOrSnapshot(live?.first, live?.second, record.width, record.height)
  }

  /** 设置页「强制销毁」：无视会话归属销毁全部虚拟屏，并清理系统叠加显示设备（overlay_display_devices）。 */
  fun forceDestroy(context: Context): JSONObject {
    val appContext = context.applicationContext
    val destroyedCount = synchronized(lock) {
      val aliases = records.keys.toList()
      for (alias in aliases) {
        val record = records.remove(alias) ?: continue
        runCatching { record.display.surface = null }
        runCatching { record.display.release() }
        runCatching { record.reader.close() }
        runCatching { record.thread.quitSafely() }
        record.viewerId?.let { viewerBounds.remove(it) }
      }
      selectedAlias = null
      ownerSessionId = null
      generation += 1
      lastCode = "vdisplay-destroyed"
      lastGuidance = "已强制销毁全部虚拟屏（无归属限制）。"
      Log.i(TAG, "force-destroyed ${aliases.size} display(s) generation=$generation")
      aliases.size
    }
    val overlay = clearSystemOverlayDisplays(appContext)
    val out = status(appContext)
      .put("destroyedCount", destroyedCount)
      .put("overlayCleared", overlay.cleared)
    if (overlay.remained) {
      return out.put("ok", false)
        .put("code", "overlay-display-clear-failed")
        .put(
          "guidance",
          UiText.t(
            appContext,
            "已清理应用内虚拟屏，但系统「模拟辅助显示设备」（overlay_display_devices）仍在运行且当前无特权通道可关闭；请在系统「开发者选项 → 模拟辅助显示设备」选「无」，或授权 Root / Shizuku 后重试。",
            "App virtual displays were destroyed, but Android's developer overlay display (overlay_display_devices) is still active and could not be cleared without root or Shizuku. Set Developer options > Simulate secondary displays to None, or grant root/Shizuku and retry.",
          ),
        )
    }
    return out.put("ok", true)
      .put("code", "vdisplay-destroyed")
      .put(
        "guidance",
        if (overlay.cleared) {
          UiText.t(appContext, "已强制销毁全部虚拟屏（含系统叠加显示设备）。", "All virtual displays (including system overlay displays) were destroyed.")
        } else {
          lastGuidance
        },
      )
  }

  internal data class OverlayClearResult(val hadOverlay: Boolean, val cleared: Boolean, val remained: Boolean)

  /** 判断 `settings global overlay_display_devices` 是否处于激活态（非空且非 null/none）。 */
  internal fun isOverlayDisplaySettingActive(raw: String?): Boolean {
    val trimmed = raw?.trim().orEmpty()
    return trimmed.isNotEmpty() &&
      !trimmed.equals("null", ignoreCase = true) &&
      !trimmed.equals("none", ignoreCase = true)
  }

  /** 若存在系统叠加虚拟屏（如 `叠加视图 #1`），在用户触发强制销毁时通过可用特权通道一并关闭。 */
  private fun clearSystemOverlayDisplays(appContext: Context): OverlayClearResult {
    val before = runCatching {
      android.provider.Settings.Global.getString(appContext.contentResolver, "overlay_display_devices")
    }.getOrNull()
    if (!isOverlayDisplaySettingActive(before)) {
      return OverlayClearResult(hadOverlay = false, cleared = false, remained = false)
    }
    val attempted = when {
      RootAccess.isGranted(appContext) && RootAccess.suPath() != null -> {
        RootAccess.execRoot(appContext, SHELL_PATH_PREFIX + "/system/bin/settings delete global overlay_display_devices", 8_000)
        true
      }
      ShizukuTransport.status(appContext).optBoolean("ok") -> {
        ShizukuTransport.runController(appContext, arrayOf("/system/bin/settings", "delete", "global", "overlay_display_devices"))
        true
      }
      else -> false
    }
    val after = runCatching {
      android.provider.Settings.Global.getString(appContext.contentResolver, "overlay_display_devices")
    }.getOrNull()
    val cleared = attempted && !isOverlayDisplaySettingActive(after)
    if (cleared) Log.i(TAG, "cleared system overlay_display_devices (was=$before)")
    else Log.w(TAG, "system overlay_display_devices remained active (before=$before after=$after attempted=$attempted)")
    return OverlayClearResult(hadOverlay = true, cleared = cleared, remained = isOverlayDisplaySettingActive(after))
  }

  /**
   * 独立授权 Root 通道下的固定按键派发（`input -d <displayId> keyevent <code>`）。
   * 仅接受 [com.dsharnessmobile.shell.nativecontrol.NativeShizukuMotion.keycodeFor] 的 11 个键名，
   * 优先直连 su，不依赖 Shizuku。
   */
  internal fun keyEventViaRoot(
    context: Context,
    displayId: Int,
    screenId: String,
    key: String,
    authorize: (() -> Boolean)? = null,
  ): JSONObject {
    val appContext = context.applicationContext
    if (!RootGrant.isGranted(appContext)) {
      return JSONObject().put("ok", false).put("code", "root-grant-required")
        .put("executed", "no").put("screenId", screenId)
    }
    val validTarget = (displayId == Display.DEFAULT_DISPLAY && screenId == ScreenTargets.REAL) ||
      (displayId > 0 && displayIdForAlias(screenId) == displayId)
    if (!validTarget) {
      return JSONObject().put("ok", false).put("code", "invalid-display")
        .put("executed", "no").put("screenId", screenId)
    }
    val code = com.dsharnessmobile.shell.nativecontrol.NativeShizukuMotion.keycodeFor(key)
      ?: return JSONObject().put("ok", false).put("code", "invalid-key")
        .put("executed", "no").put("screenId", screenId)
    val result = runPrivilegedArgv(
      appContext,
      arrayOf("/system/bin/input", "-d", displayId.toString(), "keyevent", code.toString()),
      backend = "root",
      authorize = authorize,
    )
    if (result.optString("executed") == "no") return result.put("screenId", screenId)
    return if (result.optBoolean("ok") && result.optString("stdout", "").isBlank()) {
      JSONObject().put("ok", true).put("code", "key-event-accepted").put("executed", "yes").put("screenId", screenId)
    } else {
      JSONObject().put("ok", false).put("code", "motion-unconfirmed").put("executed", "unknown").put("screenId", screenId)
    }
  }

  /**
   * 独立授权 Root 通道下的真实屏应用启动（display 0），优先直连 su，不依赖 Shizuku。
   * 解析 launcher 组件 → `am start --display 0 -n <component>` → 回读 ActivityRecord 落点。
   */
  internal fun launchRealAppViaRoot(
    context: Context,
    pkg: String,
    authorize: (() -> Boolean)? = null,
  ): JSONObject {
    val appContext = context.applicationContext
    if (!RootGrant.isGranted(appContext)) {
      return JSONObject().put("ok", false).put("code", "root-grant-required")
        .put("executed", "no").put("screenId", ScreenTargets.REAL)
    }
    if (!com.dsharnessmobile.shell.nativecontrol.NativeShizukuMotion.validPackage(pkg)) {
      return JSONObject().put("ok", false).put("code", "invalid-package")
        .put("executed", "no").put("screenId", ScreenTargets.REAL)
    }
    val resolved = runPrivilegedArgv(
      appContext,
      arrayOf("/system/bin/cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.LAUNCHER", pkg),
      backend = "root",
    )
    val component = if (resolved.optBoolean("ok")) {
      com.dsharnessmobile.shell.nativecontrol.NativeShizukuMotion.parseComponent(pkg, resolved.optString("stdout", ""))
    } else null
    if (component == null) {
      return JSONObject().put("ok", false).put("code", "launch-unresolved")
        .put("executed", "no").put("screenId", ScreenTargets.REAL)
    }
    val started = runPrivilegedArgv(
      appContext,
      arrayOf("/system/bin/am", "start", "--display", "0", "-n", component),
      backend = "root",
      authorize = authorize,
    )
    if (started.optString("executed") == "no") return started.put("screenId", ScreenTargets.REAL)
    if (!started.optBoolean("ok") ||
      com.dsharnessmobile.shell.nativecontrol.NativeShizukuMotion.reportsError(started.optString("stdout", ""))
    ) {
      return JSONObject().put("ok", false).put("code", "launch-unconfirmed")
        .put("executed", "unknown").put("screenId", ScreenTargets.REAL)
    }
    val probe = runPrivilegedShell(appContext, ACTIVITY_DISPLAY_PROBE, 15_000, backend = "root")
    if (!probe.optBoolean("ok")) {
      return JSONObject().put("ok", false).put("code", "launch-readback-unavailable")
        .put("executed", "unknown").put("screenId", ScreenTargets.REAL)
    }
    val landed = displaysRunning(pkg, probe.optString("stdout", ""))
    return when {
      landed.contains(Display.DEFAULT_DISPLAY) -> JSONObject().put("ok", true).put("code", "launch-confirmed")
        .put("executed", "yes").put("screenId", ScreenTargets.REAL)
      landed.isNotEmpty() -> JSONObject().put("ok", false).put("code", "launch-wrong-display")
        .put("executed", "unknown").put("screenId", ScreenTargets.REAL)
      else -> JSONObject().put("ok", false).put("code", "launch-unverified")
        .put("executed", "unknown").put("screenId", ScreenTargets.REAL)
    }
  }
  /** Verify a passive observation against the same allocation, without renewing its idle lease. */
  private fun starterToken(id: Int, allocation: Long) = "$id:$allocation"

  /** Caller owns lock; compare both identity parts and actual current display without touching idle. */
  private fun starterRecord(token: String): Record? {
    val record = records["virtual-1"] ?: return null
    val display = record.display.display ?: return null
    return record.takeIf { display.isValid && display.displayId > 0 &&
      starterToken(display.displayId, record.allocationId) == token }
  }

  internal fun cuaStarterPending(id: Int, allocation: Long): String? = synchronized(lock) {
    val token = starterToken(id, allocation)
    token.takeIf { starterRecord(token)?.cuaStarter?.pending() == true }
  }

  internal data class StarterAttempt(val token: String, val attempt: Int, val display: Display)

  internal fun claimCuaStarter(token: String): StarterAttempt? = synchronized(lock) {
    val record = starterRecord(token) ?: return@synchronized null
    val attempt = record.cuaStarter.claim() ?: return@synchronized null
    StarterAttempt(token, attempt, record.display.display)
  }

  /** Settings never adopt a legacy/session-owned display or silently resolve a recycled alias. */
  internal fun settingsDisplay(): NativeDisplayAllocation? = synchronized(lock) {
    val record = records[ScreenTargets.VIRTUAL] ?: return@synchronized null
    val display = record.display.display ?: return@synchronized null
    if (!record.managed || record.owner != null || selectedAlias != record.alias ||
      display.displayId <= 0 || !display.isValid) return@synchronized null
    NativeDisplayAllocation(record.alias, display, record.allocationId)
  }

  private fun settingsRecord(token: String) = starterRecord(token)?.takeIf {
    it.managed && it.owner == null && selectedAlias == it.alias
  }

  internal fun claimSettingsStarter(token: String): StarterAttempt? = synchronized(lock) {
    val record = settingsRecord(token) ?: return@synchronized null
    if (record.launches.busy) return@synchronized null
    val attempt = record.cuaStarter.claimFromSettings() ?: return@synchronized null
    StarterAttempt(token, attempt, record.display.display)
  }

  internal fun confirmCuaStarter(claim: StarterAttempt) = synchronized(lock) {
    starterRecord(claim.token)?.cuaStarter?.confirmShown(claim.attempt)
  }

  internal fun dismissedCuaStarter(claim: StarterAttempt) = synchronized(lock) {
    starterRecord(claim.token)?.cuaStarter?.dismissed(claim.attempt)
  }

  internal fun beginSettingsLaunch(token: String, pkg: String): Boolean = synchronized(lock) {
    val record = settingsRecord(token) ?: return@synchronized false
    record.cuaStarter.reserveAppLaunch() && record.launches.begin(pkg)
  }

  internal fun finishSettingsLaunch(token: String, pkg: String, unknown: Boolean) = synchronized(lock) {
    settingsRecord(token)?.launches?.finish(pkg, unknown)
  }

  internal fun enterCuaStarterShow(claim: StarterAttempt): Boolean = synchronized(lock) {
    starterRecord(claim.token)?.cuaStarter?.enterShow(claim.attempt) == true
  }

  /** Read-only exact identity check for the actual Presentation before/after show. */
  internal fun isCuaStarterCurrent(claim: StarterAttempt): Boolean = synchronized(lock) {
    starterRecord(claim.token) != null
  }

  internal fun finishCuaStarter(claim: StarterAttempt) = synchronized(lock) {
    starterRecord(claim.token)?.cuaStarter?.finish(claim.attempt)
  }

  internal fun isNativeDisplayAllocationCurrent(alias: String, displayId: Int, allocationId: Long): Boolean = synchronized(lock) {
    val record = records[alias] ?: return@synchronized false
    val display = record.display.display ?: return@synchronized false
    displayId > 0 && display.isValid && display.displayId == displayId && record.allocationId == allocationId
  }


}

/** 虚拟屏分辨率档位（0.5 / 0.75 / 1.0，默认 0.75；densityDpi 同比例缩放）与退后台浮窗开关。
 *  均由设置页「手机控制」写入。 */
internal object VdisplayPrefs {
  private const val PREFS = "dsh-vdisplay"
  private const val KEY_SCALE = "resolutionScale"
  private const val KEY_FLOAT = "floatEnabled"

  fun scale(context: Context): Double {
    val stored = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .getFloat(KEY_SCALE, 0.75f)
    return stored.toDouble().coerceIn(0.4, 1.0)
  }

  fun setScale(context: Context, value: Double) {
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .edit().putFloat(KEY_SCALE, value.coerceIn(0.4, 1.0).toFloat()).apply()
  }

  fun floatEnabled(context: Context): Boolean =
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .getBoolean(KEY_FLOAT, true)

  fun setFloatEnabled(context: Context, enabled: Boolean) {
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .edit().putBoolean(KEY_FLOAT, enabled).apply()
  }
}

/** Only for a missing managed display. While off, the status intentionally omits scope and grants. */
internal fun managedVdisplayGuidance(
  state: com.dsharnessmobile.shell.nativecontrol.CuaRuntimeStatus,
  realAccessibilityOnly: Boolean,
  english: Boolean,
): String = when {
  realAccessibilityOnly -> UiText.t(english,
    "虚拟屏需要 Android 11 或更高版本。此设备上，模型只能通过无障碍申请访问真实屏幕。",
    "Virtual screens require Android 11 or later. Here the model can only request real screen access through Accessibility.")
  !state.enabled -> UiText.t(english,
    "开启手机控制、允许虚拟屏并连接已授权的通道后，模型可按需请求创建虚拟屏。",
    "Enable phone control, allow virtual screens and connect an authorized channel. The model can then request a virtual screen as needed.")
  state.scope == ScreenScope.REAL_ONLY -> UiText.t(english,
    "「仅真实屏幕」下模型无法创建虚拟屏。如需使用，请在「手机控制」选择「仅虚拟屏幕」。",
    "Real only prevents the model from creating a virtual screen. To use one, choose Virtual only in Phone control.")
  !state.connectorReady -> UiText.t(english,
    "连接已授权的无障碍或 Shizuku 通道后，模型可按需请求创建虚拟屏。",
    "Connect an authorized Accessibility or Shizuku channel so the model can request a virtual screen as needed.")
  state.scope == ScreenScope.ALL -> UiText.t(english,
    "模型明确选择虚拟屏后，应用可在系统允许时按需创建。",
    "If Android allows it, the app can create a virtual screen when the model selects it.")
  else -> UiText.t(english,
    "模型可按需请求应用创建虚拟屏，能否创建取决于系统。",
    "The model can ask the app to create a virtual screen as needed if Android allows it.")
}
