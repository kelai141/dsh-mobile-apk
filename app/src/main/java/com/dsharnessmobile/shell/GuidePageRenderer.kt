package com.dsharnessmobile.shell

import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.view.View
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import java.io.File

/** 引导页（启动/测试界面）纯代码 UI：GuidePhase 状态机驱动视图渲染 + WebUI/引导页切换（自 MainActivity 拆出）。 */

internal enum class GuidePhase { Idle, Starting, Stopping, Extracting, Updating, Recovering, Undoing, Error, Closed, Info }

// Drift is a diagnostic fallback, not a refusal: manual repair must remain possible.
internal fun startupDiagnosticCode(code: String?, drift: List<String>): String? =
  code ?: EngineManager.REFUSAL_FACTORY_BUNDLE_DRIFT.takeIf { drift.isNotEmpty() }

internal val EngineManager.startupDiagnosticCode: String?
  get() = startupDiagnosticCode(lastStartRefusalCode, lastHardBundleDriftWarnings)

/** Stable user copy comes only from a structured failure code, never raw paths or exception text. */
internal fun startupFailureHintResource(code: String?): Int = when (code) {
  EngineManager.REFUSAL_PORT_FOREIGN -> R.string.ds_start_port_foreign
  EngineManager.REFUSAL_PRIVATE_STORAGE_DENIED -> R.string.ds_start_private_denied
  EngineManager.REFUSAL_STORAGE_FULL -> R.string.ds_start_storage_full
  EngineManager.REFUSAL_FACTORY_BUNDLE_DRIFT -> R.string.ds_start_factory_bundle_drift
  EngineManager.REFUSAL_RUNTIME_UNAVAILABLE,
  EngineManager.REFUSAL_LIVE_RUNTIME_INCOMPLETE,
  EngineManager.REFUSAL_HARD_BUNDLE_SELECTION -> R.string.ds_start_runtime_unavailable
  else -> R.string.ds_start_unknown
}

internal fun startupFailureHint(context: android.content.Context, code: String?): String =
  context.getString(startupFailureHintResource(code))

internal fun startupFailureUsesRetry(code: String?): Boolean =
  code == EngineManager.REFUSAL_PORT_FOREIGN

internal fun startupFailureAllowsOwnershipRepair(code: String?): Boolean =
  code != EngineManager.REFUSAL_PORT_FOREIGN &&
    code != EngineManager.REFUSAL_PRIVATE_STORAGE_DENIED &&
    code != EngineManager.REFUSAL_STORAGE_FULL

// ── 状态副文案的仲裁（S1-2；顶层纯逻辑，JVM 可测）──────────────────────────
//
// 缺陷现场：五个来源（相位默认句 / 流程进度 / 旁路回执 / 下载提示 / 日志回执）各自直接写
// `chrome.statusHint.text`，彼此没有优先级——同一时刻显示哪一句取决于调用时序。
// 于是「正在更新运行时 686MB」会被一行旁路回执顶掉（设备实测：首启解压期间点「检查更新」）。

/** 副文案的来源与优先级（数字越大越"硬"，只有更高或同级能顶掉它）。 */
internal enum class HintSource(val priority: Int) {
  /** 相位驱动的文案（启动/解压/回滚…）。 */
  PHASE(30),

  /** 流程内进度/阶段（下载百分比、解压阶段名）。 */
  FLOW(20),

  /** 旁路动作的回执（检查更新结果、复制日志回执、探测中…）。 */
  SIDE(10),
}

/**
 * 是否接受这次写入。
 * @param current 当前文案的来源（null = 还没有人写过）。
 * @param currentSticky 当前文案是否**不可打断**（相位锁定期内写的才置位）。
 * @param incoming 本次写入的来源。
 *
 * 规则：不可打断的文案只能被**同级或更高**优先级顶掉（即另一条相位文案）；否则一律拒绝。
 * 非锁定期一切照常（后写者赢）——这样「点检查更新，然后它回报结果」这条正常路径不受影响。
 */
internal fun hintAccepted(current: HintSource?, currentSticky: Boolean, incoming: HintSource): Boolean =
  !currentSticky || incoming.priority >= (current?.priority ?: 0)

// ── S1-4 → 0.14.2 P2：进度**不再印任何数字**（用户口径，逐条落地）────────────────
//
// 缺陷现场（真机读数）：「已写入 1157 MB / 约 700 MB（99%）」——分子大于分母还报 99%。
// 真因不是「四舍五入错了」，而是**分母本身是编造的**：旧实现拿
// `RUNTIME_UNCOMPRESSED_APPROX_BYTES = 700MB` 当总量，而真实解压是**增量的**（既包含本次解压的
// 新字节，也包含磁盘上已有的旧数据），所以任何固定分母都是在凭空造事实。分子一旦超过这个假
// 分母，百分比就必然自相矛盾。
//
// 用户口径：「不如改成不显示数字，只画一个进度条，然后底下小字就只显示：正在解压，正在处理
// 残留数据，正在准备运行时这种车轱辘话」。即：
//   - 数字（「已写入 N MB」/「约 700 MB」/「x%」）**全部下线**；
//   - 进度条保留，但走**不确定态**（循环动画），不宣称任何比例；
//   - 底下小字只显示**阶段车轱辘话**——句子里没有数字，因此不可能再出现自相矛盾。
//
// 因此 RUNTIME_UNCOMPRESSED_APPROX_BYTES / runtimeProgressPercent / runtimeProgressLabel
// 三条**一并下线**（编造的分母 + 它的两个派生输出）。这里保留的是它们的位置与理由，
// 免得下次有人看到「少了个进度百分比」又把它加回来。

/**
 * 启动页「底下小字」的阶段车轱辘话（0.14.2 P2，纯数据 JVM 可测）。
 *
 * 三条覆盖解压期的三类阶段：解压本体 / 上次更新留下的残留清理 / 运行时收尾。
 * **刻意不含任何数字与百分比**——这正是本轮缺陷的修法：只要句子里没有数字，
 * 就不可能再出现「分子大于分母还报 99%」这种自相矛盾的火星读数。
 */
internal val RUNTIME_STAGE_PHRASES: List<String> = listOf(
  "正在解压运行时…",
  "正在处理残留数据…",
  "正在准备运行时…",
)

/**
 * 每句阶段文案的**停留时长**（0.14.2 FX1-A）。
 *
 * 取值依据（1.3s 而不是更快/更慢）：
 *  - 用户现场是「一直在闪」——旧实现按**回调次数**换句，而解压每 1MB 回调一次
 *    （SnapshotExtractor），2.5GB 完整解压约 2500 次回调、单次间隔 ~30ms 量级，
 *    于是同一句话停留不到一帧地被打断，观感就是闪烁；
 *  - 心理学上的「还在动」判据：约 1s 以上的稳定停留才被读成「一句完整的话」，
 *    低于 ~0.5s 只被读成「画面在抖」；故下限取 1.2s；
 *  - 上限取 1.5s：再久，长时间解压时用户会怀疑界面冻住，失去「轮换」的意义。
 * 1.3s 落在该区间中部，且与既有 2s 状态轮询（useShellState pollMs）不成整数倍，
 * 避免两个周期叠成肉眼可见的拍频。该值未经多机型校准，调整只改这一处。
 */
internal const val STAGE_ROTATE_INTERVAL_MS = 1_300L

/**
 * 按 [tick] 确定地取一条阶段文案（纯函数 JVM 可测）。
 *
 * 为什么需要轮换：解压是长时间单一相位，一句不动的文案会让用户以为界面冻住了；轮换车轱辘话
 * 只表达「还在动」，不表达「动了多少」——后者正是我们**没有**可信数据的东西。
 *
 * @param tick 轮换序号（调用方按进度回调递增；负数也接受，按模归一）。
 * @returns [RUNTIME_STAGE_PHRASES] 中确定的一条。
 */
internal fun runtimeStagePhrase(tick: Int): String {
  val n = RUNTIME_STAGE_PHRASES.size
  return RUNTIME_STAGE_PHRASES[((tick % n) + n) % n]
}

/**
 * 阶段文案的**时间**轮换闸门（0.14.2 FX1-A，纯逻辑 JVM 可测）。
 *
 * ── 为什么必须有这一层（缺陷本体）────────────────────────────────────────────
 * 旧实现把「轮换」挂在了**回调次数**上：`EngineStartFlow` 每次 `onProgress` 就 `tick++`，
 * 而 `SnapshotExtractor` 每解压 1MB 回调一次 ⇒ 2.5GB 完整解压约 2500 次回调，
 * 单次间隔 ~30ms；文案于是以毫秒级频率换句，用户读到的就是「一直在闪」。
 * 这是「用事件次数冒充时间」的形态：事件频率由数据量决定，与人的阅读节奏毫无关系。
 *
 * 本类把判据改成**时间**：同一时间窗内无论来多少次回调，都拒绝换句（返回 false）。
 * 于是文案的更换节奏由 [intervalMs] 决定，与回调频率彻底解耦——数据量再大也不会更闪。
 *
 * ── 并发与边界语义（都已在 `GuideAndConsoleBatch6Test` 里逐条判红）────────────
 *  - 全部字段由 `lock` 保护：`onProgress` 经 `runOnUiThread` 到主线程，但 `onStage` 与
 *    相位切换也可能从别处触发，复合操作（判窗+计时+自增）必须原子；
 *  - **首次调用必定返回 true**（用户要立刻看到一句，而不是先空 1.3s）——用 `started` 标记
 *    而不是拿 0 当「没有上次」，因为 0 是合法时钟值（`SystemClock.elapsedRealtime()` 从 0 起）；
 *  - **时钟回拨**（nowMs < 上次锚点）不得让闸门永久卡死（那会变成新的「界面冻住」），
 *    也不得因抖动而连续换句（那是闪的复发）：处理为「重新锚定到当前时刻、本次不换句」；
 *  - 序号自增**按模回绕**，不依赖 Int 溢出（2^31 次 × 1.3s ≈ 88 年才溢出，但回绕成本为零）。
 *
 * @param intervalMs 每句的停留时长；调用方传 [STAGE_ROTATE_INTERVAL_MS]。<=0 视为「每调必换」
 *   （测试与极端配置的确定性语义，不做特判）。
 */
internal class RuntimeStageRotation(private val intervalMs: Long) {

  private val lock = Any()
  private var stageIndex = 0
  private var anchorMs = 0L
  private var started = false

  /** 当前该显示的那一句（未开始时为第一句）。 */
  fun currentPhrase(): String = synchronized(lock) { runtimeStagePhrase(stageIndex) }

  /** 已推进到的轮换序号（反证用：证明「同一时间窗内它没有动」）。 */
  val index: Int get() = synchronized(lock) { stageIndex }

  /**
   * 到了下一个时间窗就前进一句并返回 true；**同一时间窗内一律返回 false**（文案不得变）。
   *
   * @param nowMs 单调时钟毫秒（生产传 `SystemClock.elapsedRealtime()`；测试直接给值）。
   * @returns true = 调用方应把文案更新为 [currentPhrase]；false = 文案**保持原样**（不闪的判据）。
   */
  fun advanceIfDue(nowMs: Long): Boolean = synchronized(lock) {
    if (!started) {
      started = true
      anchorMs = nowMs
      return true
    }
    if (nowMs < anchorMs) {
      // 时钟回拨：重新锚定，本次不换句。既不卡死（下次仍按新锚点判窗），也不抖动。
      anchorMs = nowMs
      return false
    }
    if (nowMs - anchorMs < intervalMs) return false
    anchorMs = nowMs
    stageIndex = (stageIndex + 1) % RUNTIME_STAGE_PHRASES.size
    true
  }

  /** 相位切换/流程重跑时复位，使下一次调用重新显示第一句并重新起算时间窗。 */
  fun reset() = synchronized(lock) {
    stageIndex = 0
    anchorMs = 0L
    started = false
    Unit
  }
}

/**
 * 文案是否**不含**任何数字与百分比（0.14.2 P2 的用户口径判据，纯函数 JVM 可测）。
 *
 * 抽成函数而不是在测试里写正则：这样生产侧的「文案纪律」与测试侧是同一个判据，
 * 将来新增阶段句时也能被同一条断言守住。
 *
 * @param text 待检文案。
 * @returns true = 句中不含任何 ASCII 数字，也不含百分号。
 */
internal fun stagePhraseHasNoNumbers(text: String): Boolean =
  text.none { it in '0'..'9' } && !text.contains('%')

/**
 * 自动回撤不可用时给用户看的一句话（S1-6，纯函数 JVM 可测）。
 *
 * 缺陷现场：`EngineStartFlow` 直接 `result.summary.take(120)` 当副文案，而 summary 是 UndoGate 的
 * **内部判定句**——「插件清单已变化但点名不出失败插件：不做整份回滚（避免连用户其它插件一起回退）」。
 * 用户既看不懂这是好事还是坏事，也读不出「我现在该做什么」。
 * 按可判定的关键词归类到五条用户口径；原始 summary 仍照旧落盘、可复制（诊断信息不丢）。
 */
internal fun undoUnavailableHint(summary: String): String = when {
  summary.contains("超时") -> "读取快照清单超时（状态未知，不等于没有快照）——稍后会自动重试；仍失败请打开控制台看 engine.log。"
  summary.contains("未部署") -> "急救工具未就绪，暂时无法自动回撤——重装应用可恢复该工具；期间请打开控制台排查。"
  summary.contains("无快照可回滚") -> "没有可用的回滚点（本次安装还没建立健康快照）——重启应用会自动重试启动。"
  summary.contains("点名不出") || summary.contains("不做整份回滚") ->
    "检测到插件清单有变化但定位不到具体是哪个插件，因此**没有**做整份回滚（以免连你自己装的插件一起回退）——请打开控制台检查插件。"
  else -> "自动回撤没能完成——请打开控制台查看 engine.log 后再试。"
}

internal class GuidePageRenderer(private val activity: MainActivity) {

  internal val management by lazy { GuideManagementController(activity, this) }
  private val preparation by lazy { androidx.lifecycle.ViewModelProvider(activity)[SafeModePreparation::class.java] }
  internal val preparingSafeMode get() = preparation.pending != null

  /** Join a user-initiated prepare that outlived the old guide, without running the patch twice. */
  internal fun resumeSafeModePreparation(): Boolean {
    val state = preparation
    val request = state.pending ?: return false
    activity.showGuide()
    applyGuidePhase(GuidePhase.Recovering, UiText.t(activity, "正在准备安全模式", "Preparing Safe Mode"))
    request.thenAccept { ready ->
      activity.runOnUiThread {
        if (activity.isFinishing || activity.isDestroyed || activity.isChangingConfigurations ||
          state.pending !== request) return@runOnUiThread
        state.pending = null
        if (lastGuidePhase != GuidePhase.Recovering || activity.userClosedEngine || EngineService.userShutdown) return@runOnUiThread
        if (ready && !RepairState.required(activity)) {
          activity.clearEngineWebViewCache("safe-mode-enter")
          applyGuidePhase(GuidePhase.Error, UiText.t(activity, "安全模式已就绪，正在重启", "Safe Mode ready. Restarting."))
          activity.engineFlow.restartOwnedEngineForSafeMode()
        } else {
          applyGuidePhase(GuidePhase.Error, UiText.t(activity, "安全模式准备中断，请重试。", "Safe Mode preparation interrupted. Please retry."))
        }
      }
    }
    return true
  }

  lateinit var chrome: GuideChrome
  private lateinit var engineStatus: TextView
  /** 引擎启动流写入解压进度（EngineStartFlow）。 */
  lateinit var progressText: TextView
  private lateinit var progressBar: ProgressBar
  private lateinit var crashBanner: TextView
  private lateinit var logSummary: TextView
  /** 测试界面三段式结构块：入场 stagger 动画按块依次淡入。 */
  private lateinit var brandBlock: View
  private lateinit var cardBlock: View
  private lateinit var actionBlock: View
  @Volatile var lastGuidePhase: GuidePhase = GuidePhase.Idle
    private set
  private var statusPulse: ObjectAnimator? = null

  // —— S1-2：状态副文案的仲裁状态（唯一写入口 pushHint 维护） ——
  private var startupRetryAction = false
  private var startupOwnershipRepairAllowed = true
  private var hintSource: HintSource? = null
  private var hintSticky = false

  // —— APK 自更新：状态机**不在本类**（0.14.6 单一真源重构）——
  // 旧实现把 apkPending/apkReadyToInstall/apkBusy 三个私有字段与全部推进逻辑放在本渲染器里，
  // 状态只通过改引导页按钮文案表达；健康态 showWeb() 把本视图藏起来后状态随之不可达 ——
  // 这正是「健康态没有更新入口」的代码级成因，也意味着任何新入口另起一套状态就会与引导页打架。
  // 现在唯一状态是 [ApkUpdateController]（Activity 作用域），引导页按钮与设置页那一行读**同一份**。
  private val apkUpdate: ApkUpdateController get() = activity.apkUpdate

  /** 失败相位自愈的防重入标记（相位可能被多次应用；同一时刻只跑一次）。 */
  private var ownershipRepairRunning = false

  /**
   * 失败相位的一次性属主自愈（2026-09-30，主人一问「root 属主会导致无法启动，你在设置里弄真有用吗」）。
   *
   * 纪律：①**自动**跑，不等用户点任何按钮（启动挂了的用户进不到设置页）；②防重入；
   * ③结果**如实**写进提示行——修好了说清修了几条并给出下一步；一条没修到就**不加噪音**
   * （无污染/无 root 路径时沉默，避免把「一切正常」渲染成「出事了」）。
   */
  private fun autoRepairOwnershipOnFailure() {
    if (ownershipRepairRunning) return
    ownershipRepairRunning = true
    Thread({
      val result = runCatching { ShizukuTransport.autoHealOwnership(activity.applicationContext) }.getOrNull()
      activity.runOnUiThread {
        ownershipRepairRunning = false
        val healed = result?.optInt("healed") ?: 0
        val failures = result?.optInt("failures") ?: 0
        val skipped = result?.optString("skipped") ?: ""
        val text = when {
          result == null -> ""
          skipped.isNotEmpty() -> ""
          result.optString("reason") == "repair-result-unknown" ->
            UiText.t(activity, "属主维护结果仍不明，请稍候。", "Ownership maintenance is still unresolved; please wait.")
          !result.optBoolean("ok") -> UiText.t(activity,
            "属主维护未完成（修复 $healed / 失败 $failures），请导出日志后重试。",
            "Ownership maintenance incomplete (fixed $healed, failed $failures). Export the log and retry.")
          healed > 0 -> UiText.t(activity,
            "已自动修复 $healed 个属主条目，请重试启动。",
            "Fixed $healed ownership entries automatically; retry startup.")
          else -> ""
        }
        if (text.isNotEmpty() && lastGuidePhase == GuidePhase.Error && startupOwnershipRepairAllowed)
          pushHint(text, HintSource.PHASE, sticky = true)
      }
    }, "dsh-root-owner-repair-guide").start()
  }

  /**
   * 租约挡住启动时的**产品级出口**（2026-10-02 复审：没有它用户只能重启设备）。
   *
   * 语义边界：用户点了「清除隔离并重试」＝用户自己判定那条 root 通道已经不存在；我们只丢掉隔离
   * 标记，**不改动任何文件属主**，也不放行任何特权派发面（那仍受 AI 门与通道身份约束）。维护正在
   * 运行时拒绝清除（会把在飞 worker 的 finish 变成 lease-clear-failed），并如实说明原因。
   */
  private fun confirmClearMaintenanceLease(pending: org.json.JSONObject?) {
    val ctx = activity.applicationContext
    val unproven = pending?.optBoolean("dispatched") == true || pending?.optBoolean("unknown") == true
    val terminationNote = if (unproven) {
      UiText.t(activity,
        "\n\n注意：这条记录可能仍有已派发的特权工作。若之后出现异常，请重启设备。",
        "\n\nNote: this record may still have dispatched privileged work. Restart the device if problems follow.")
    } else {
      ""
    }
    runCatching {
      android.app.AlertDialog.Builder(activity)
        .setTitle(UiText.t(activity, "维护隔离尚未结算", "Maintenance lease not settled"))
        .setMessage(
          (pending?.optString("guidance").orEmpty().ifBlank {
            UiText.t(activity, "已有特权工作尚未结算，暂不修改运行时。",
              "Privileged work is not settled; the runtime stays untouched.")
          }) +
            UiText.t(activity,
              "\n\n若那条 root 通道确实已不存在，可清除隔离后重试；这不会改动文件属主。",
              "\n\nIf that root channel is gone, clear the lease and retry; file ownership is untouched.") +
            terminationNote,
        )
        .setPositiveButton("清除隔离并重试") { _, _ ->
          val result = ShizukuTransport.forceClearMaintenanceLease(ctx)
          if (result.optBoolean("ok")) {
            val unproven = result.optBoolean("terminationUnproven")
            pushHint(
              if (unproven) UiText.t(activity,
                "已清除隔离，正在重试（可能有已派发工作；若异常请重启设备）。",
                "Lease cleared; retrying (dispatched work may remain; restart the device if needed).")
              else UiText.t(activity, "已清除隔离，正在重试启动。", "Lease cleared; retrying startup."),
              HintSource.PHASE, sticky = unproven,
            )
            activity.engineFlow.engineRetryCount = 0
            activity.engineManager.clearRefreshLedger()
            // Explicit start: replay the launch video even if the automatic path already
            // played it once in this Activity.
            activity.startEngineFlow(splash = true, entry = StartEntryPoint.GUIDE_BUTTON)
          } else {
            pushHint(
              result.optString("guidance").ifBlank {
                UiText.t(activity, "清除未成功，请重试或重启设备。", "Clear failed; retry or restart the device.")
              },
              HintSource.PHASE, sticky = true,
            )
          }
        }
        .setNegativeButton(UiText.t(activity, "取消", "Cancel"), null)
        .show()
    }.onFailure {
      applyGuideHint(UiText.t(activity, "无法弹出确认框：", "Could not open the dialog: ") + it.javaClass.simpleName)
    }
  }

  fun buildGuideView(): LinearLayout {
    // 0.14.6：更新入口与设置页共用**同一状态机**——注册渲染回调（注册即按当前状态渲染一次）。
    // 旧实现的更新状态是本类的私有字段，视图一被 showWeb() 藏起来状态就不可达，这正是
    // 「健康态没有入口」的代码级成因；现在状态在 Activity 作用域的 ApkUpdateController 里。
    activity.apkUpdate.observe { renderApkUpdate() }
    chrome = buildGuideChrome(
      activity,
      GuideCallbacks(
        onStartEngine = {
          val pending = RootMaintenanceLease.outstanding(activity.applicationContext)
          if (pending != null || RootExecutionFence.maintenanceActive) {
            confirmClearMaintenanceLease(pending)
          } else {
          // The primary button is always the user's explicit retry. It clears the durable
          // native-repair gate once, then starts for real. The assistant is a separate,
          // always-visible secondary action, so an external repair never needs the assistant.
          activity.retryEngineExplicitly()
          }
        },
        onOpenConsole = { activity.startActivity(Intent(activity, ConsoleActivity::class.java)) },
        onCheckUpdate = { onCheckButton() }, // 读的是 Activity 作用域的唯一状态机
        // 下载按钮与检查按钮各自硬绑定一个动作：由渲染层按状态决定哪一枚该露、该禁用，
        // 而不是让一枚按钮去猜「这一次点击是检查还是下载」——那个推断正是误清载荷的来源。
        onDownloadUpdate = { activity.apkUpdate.onDownloadPressed() },
        onGrantStorage = { activity.dirPickerController.requestStorageGrant() },
        onCopyLog = { copyGuideLog() },
        // 功能 B（0.14.6）：故障诊断包分享。入口可见性由 refreshGuideMeta 按证据点亮。
        onShareLog = { shareGuideLog() },
        onManagement = { management.toggle() },
        onSafeMode = { enterSafeMode() },
        onRepairAssistant = {
          RepairState.requireRepair(activity)
          activity.startActivity(Intent(activity, RepairActivity::class.java))
        },
      ),
    )
    engineStatus = chrome.engineStatus
    progressText = chrome.progressText
    progressBar = chrome.progressBar
    crashBanner = chrome.crashBanner
    logSummary = chrome.logSummary
    brandBlock = chrome.brandBlock
    cardBlock = chrome.cardBlock
    actionBlock = chrome.actionBlock
    chrome.versionLabel.text = "v" + BuildConfig.VERSION_NAME
    refreshGuideMeta()
    management.build()
    // 注册时那次回调发生在 chrome 建好之前（状态行/下载按钮还没挂进管理中心），等于空跑一次；
    // 界面装配完成后补渲染一次，首屏才是当前真实状态，而不是「文本空着、按钮全隐」。
    renderApkUpdate()
    return chrome.root
  }

  /** 测试界面入场：品牌区/状态卡/操作区依次淡入上移。仅在界面从隐藏变为可见时播放。 */
  private fun animateGuideReveal() {
    val rise = 16 * activity.resources.displayMetrics.density
    val items = listOf(brandBlock, cardBlock, actionBlock)
    items.forEachIndexed { i, v ->
      v.animate().cancel()
      v.alpha = 0f
      v.translationY = rise
      v.animate()
        .alpha(1f).translationY(0f)
        .setStartDelay(i * 80L).setDuration(480L)
        .setInterpolator(DsUi.ease).start()
    }
  }

  fun applyGuidePhase(phase: GuidePhase, title: String, hint: String? = null) {
    lastGuidePhase = phase
    // Error keeps the explicit retry as the primary action. The repair assistant is offered
    // alongside it and receives the current diagnostics; a foreign listener is a device-level
    // conflict that neither action can clear, so its copy keeps telling the user to close it.
    startupRetryAction = phase == GuidePhase.Error
    startupOwnershipRepairAllowed = startupFailureAllowsOwnershipRepair(activity.engineManager.lastStartRefusalCode)
    engineStatus.text = title
    (engineStatus.parent as View).visibility = if (phase == GuidePhase.Idle || phase == GuidePhase.Info) View.GONE else View.VISIBLE
    val resolvedHint = hint ?: defaultHint(phase)
    // S1-2：相位文案走仲裁漏斗（不可打断相位期间，旁路回执不得顶掉它）。
    pushHint(resolvedHint, HintSource.PHASE, sticky = phaseLocked(phase) || (phase == GuidePhase.Error && !startupOwnershipRepairAllowed))

    // 2026-09-30（主人一问换来：「root 属主会导致无法启动，你在设置里弄真有用吗」）：
    // **失败相位自动属主自愈**——启动已经挂了的时候用户就停在这一页，此时自动跑一次有界自愈
    // （su 优先），并把结果如实写进提示行。修复不依赖用户找到任何按钮（启动挂了的用户
    // 根本进不到设置页，那里的按钮形同虚设）。
    if (phase == GuidePhase.Error && startupOwnershipRepairAllowed &&
      !RepairState.required(activity)) autoRepairOwnershipOnFailure()

    val busy = phase == GuidePhase.Starting || phase == GuidePhase.Stopping ||
      phase == GuidePhase.Extracting ||
      phase == GuidePhase.Updating ||
      phase == GuidePhase.Recovering ||
      phase == GuidePhase.Undoing
    val lockPrimary = phase == GuidePhase.Starting || phase == GuidePhase.Stopping ||
      phase == GuidePhase.Extracting ||
      phase == GuidePhase.Updating ||
      phase == GuidePhase.Undoing ||
      // S1-3：**自动恢复期间也必须锁**。旧实现在 Recovering 时让主按钮可点且写着「重试」，
      // 而此刻看门狗正在自动重试——用户点它只会打断正在进行的恢复，且手册里那句「重试」
      // 与自动流程在同一屏上互相打架（点了之后仍回到「正在自动恢复」）。
      phase == GuidePhase.Recovering
    // 2026-10-03（复审第 3 点）：**维护隔离未结算**时，等待相位必须给用户一条明示出口——
    // 否则「清租约」只有代码里的入口、屏上点不到，卡住的用户仍然只能重启设备 ✗。
    // 此时点主按钮不会打断自动恢复：它弹的是**可取消的确认框**（见 confirmClearMaintenanceLease）。
    val leasePending = phase == GuidePhase.Recovering &&
      RootMaintenanceLease.outstanding(activity.applicationContext) != null
    val locked = lockPrimary && !leasePending
    chrome.primaryButton.isEnabled = !locked
    chrome.primaryButton.alpha = if (locked) 0.55f else 1f
    chrome.primaryButton.text = when {
      leasePending -> activity.getString(R.string.ds_clear_isolation)
      phase == GuidePhase.Stopping -> UiText.t(activity, "正在关闭", "Stopping")
      phase == GuidePhase.Closed -> activity.getString(R.string.ds_restart)
      startupRetryAction -> activity.getString(R.string.ds_start_retry)
      phase == GuidePhase.Recovering -> activity.getString(R.string.ds_recovering)
      phase == GuidePhase.Starting || phase == GuidePhase.Extracting -> activity.getString(R.string.ds_starting)
      phase == GuidePhase.Updating -> activity.getString(R.string.ds_updating)
      phase == GuidePhase.Undoing -> activity.getString(R.string.ds_undoing)
      // 其余（Idle / Info）＝尚未启动或中性事实陈述，主按钮是「启动引擎」
      else -> activity.getString(R.string.ds_start_engine)
    }
    // The assistant button shares primaryRow with the retry button in Error phase; never hide
    // primaryRow itself, and clear marginStart when hidden so primaryButton fills up to gear.
    val showRepair = phase == GuidePhase.Error
    chrome.repairButton.visibility = if (showRepair) View.VISIBLE else View.GONE
    (chrome.repairButton.layoutParams as? LinearLayout.LayoutParams)?.let { lp ->
      val gap = if (showRepair) activity.resources.getDimensionPixelSize(R.dimen.ds_space_8) else 0
      if (lp.marginStart != gap) {
        lp.marginStart = gap
        chrome.repairButton.layoutParams = lp
      }
    }
    chrome.safeModeButton.visibility = if (phase == GuidePhase.Error && runCatching {
      val tail = PluginMounts.readEngineLogTail(activity, 32_000)
      startupPluginFailure(tail)
    }.getOrDefault(false)) View.VISIBLE else View.GONE

    val showProgress = busy
    progressBar.visibility = if (showProgress) View.VISIBLE else View.GONE
    // 0.14.2 P2：进度条**恒为不确定态**。旧实现会在流程给出「同口径的 done/total」时切确定档，
    // 但那个 total 是编造常数（见上方 P2 说明），于是进度条宣称的比例也是编造的。
    // 现在只保留循环动画：它如实表达「还在动」，不表达「动了多少百分比」。
    progressBar.isIndeterminate = true
    if (phase != GuidePhase.Extracting) progressText.visibility = View.GONE

    val dotColor = when (phase) {
      GuidePhase.Error, GuidePhase.Closed -> activity.getColor(R.color.ds_danger)
      // 黑白稿里「进行中」统一为墨色脉冲，色相只留给真正的故障信号。
      GuidePhase.Starting, GuidePhase.Stopping, GuidePhase.Extracting, GuidePhase.Updating,
      GuidePhase.Recovering, GuidePhase.Undoing -> activity.getColor(R.color.ds_accent)
      // Info = 中性事实陈述（本版没有这项能力、无需处理），既不是故障（红）也不是进行中（墨）。
      GuidePhase.Idle, GuidePhase.Info -> activity.getColor(R.color.ds_text_tertiary)
    }
    chrome.statusDot.background = DsUi.oval(dotColor)
    setStatusPulse(busy)
    refreshGuideMeta()
  }


  /**
   * 缺陷 D（fx-2）：点「安全模式启动」——进入安全模式 + 把修复 prompt 塞进剪贴板。
   *
   * 顺序是按用户价值排的，不是随手写的：
   *  ① 先取失败现场（boot-fail.log 尾巴），因为**它可能被后续启动轮转掉**；
   *  ② 进安全模式（摘第三方插件条目、保留我们自己的；事务纪律见 [SafeMode.enter]）；
   *  ③ 组装 prompt（含①的原文 + 「保留自有插件」「先定位真因」两条约束）并写剪贴板；
   *  ④ 如实回执：成功/失败都要说清哪一步没成，**不承诺一定能修复**。
   *
   * ④ 回执给用户看一小会儿，随后**真的以 safe 状态重启引擎**（用户口径：点一下就以 safe 状态运行）。
   *
   * 为什么回执与重启之间留一小段延时：安全模式改的是装配清单，引擎**重启后才生效**，
   * 所以必须重启；但若立刻重启，`Starting` 相位会立刻用相位文案覆盖掉回执，
   * 用户就看不到「prompt 已复制 / 复制失败」这个结果——而那正是本按钮的主要交付物之一。
   * 用 `chrome.root.postDelayed`（View 自带的 Handler）而不是自建 Handler：
   * View 的延时任务随视图 detach 自动失效，**不存在 Activity 泄漏面**；
   * 回调里再判一次 `lastGuidePhase == Error`，避免用户在延时窗口内又点了别的东西后仍被强制重启。
   *
   * 重启前清快照刷新账本与重试计数：与既有「手动重试」同口径——用户显式要求「以 safe 状态运行」，
   * 就该真的发起一次启动尝试，而不是被上一次失败的降级闸门挡住。
   */
  private fun enterSafeMode() {
    if (lastGuidePhase != GuidePhase.Error || preparingSafeMode) return
    val flow = activity.engineFlow
    val token = flow.beginSafeModeWork()
    if (token == null) {
      applyGuideHint(UiText.t(activity, "请先完成当前启动或修复，再尝试安全模式。", "Finish the current startup or repair before trying safe mode."))
      return
    }
    val state = preparation
    val request = java.util.concurrent.CompletableFuture<Boolean>()
    state.pending = request
    fun current() = flow.safeModeCurrent(token) && lastGuidePhase == GuidePhase.Error
    fun failed(detail: String) = activity.runOnUiThread {
      if (state.pending === request && !activity.isChangingConfigurations && !activity.isDestroyed) state.pending = null
      if (current()) applyGuideHint(activity.getString(R.string.ds_safe_failed, detail))
    }
    try {
      val worker = Thread {
        try {
          if (!current()) return@Thread
          if (RootMaintenanceLease.outstanding(activity.applicationContext) != null || RootExecutionFence.maintenanceActive ||
            EngineManager.snapshotRefreshing.get() || EngineManager.onlineUpdateActive.get()) {
            failed(UiText.t(activity, "运行时维护尚未完成，请稍后重试。", "Runtime maintenance is still in progress. Try again later."))
            return@Thread
          }
          val engine = activity.engineManager
          val hardManifest = PluginMounts.ensureHard(activity, PluginMounts.currentFingerprint(activity))
          val (stage, logTail) = SafeMode.readFailureContext(activity)
          if (!current()) return@Thread
          val result = SafeMode.enter(
            patch = SafeMode.patchFile(engine),
            homePatch = SafeMode.homePatchFile(engine),
            autoDir = SafeMode.autoDir(engine),
            id = SafeMode.newId(),
            hardManifestAvailable = hardManifest != null,
            hardEntries = hardManifest?.entries,
            factoryBundles = hardManifest?.factoryBundles,
          )
          if (!result.ok) {
            failed(result.message)
            return@Thread
          }
          request.complete(true)
          val prompt = buildSafeModePrompt(stage = stage, detail = result.message, logTail = logTail, safeModeActive = true)
          // Only the explicit request after an incomplete live runtime may spend this repair attempt.
          // Complete it before the restart reads the fingerprint.
          if (current() && engine.lastStartRefusalCode == EngineManager.REFUSAL_LIVE_RUNTIME_INCOMPLETE) {
            maybeRecoverFromIncompleteLiveRuntime(
              activity,
              confirmedMissing = engine.lastStartRefusalConfirmed,
              userForced = true,
            ) { current() }
          }
          activity.runOnUiThread {
            if (!current() || state.pending !== request) return@runOnUiThread
            activity.clearEngineWebViewCache("safe-mode-enter")
            val copied = SafeMode.copyToClipboard(activity, prompt)
            applyGuideHint(
              if (copied) activity.getString(R.string.ds_safe_entered)
              else activity.getString(R.string.ds_safe_prompt_copy_failed),
            )
            chrome.root.postDelayed({
              if (state.pending !== request || activity.isDestroyed || activity.isChangingConfigurations) return@postDelayed
              state.pending = null
              if (current()) activity.engineFlow.restartOwnedEngineForSafeMode()
            }, SAFE_RESTART_DELAY_MS)
          }
        } catch (t: Throwable) {
          failed(t.javaClass.simpleName)
        } finally {
          token.detach(Thread.currentThread())
          flow.finishSafeModeWork(token)
          request.complete(false)
          activity.runOnUiThread {
            if (!current() && state.pending === request && !activity.isChangingConfigurations && !activity.isDestroyed) state.pending = null
          }
        }
      }.apply { isDaemon = true; name = "dsh-safe-mode-prepare" }
      token.attach(worker)
      worker.start()
    } catch (t: Throwable) {
      flow.finishSafeModeWork(token)
      request.complete(false)
      failed(t.javaClass.simpleName)
    }
  }

  private companion object {
    /** 回执可见时长：足够读完一句「修复指令已复制到剪贴板」，又不至于让用户以为按钮没反应。 */
    const val SAFE_RESTART_DELAY_MS = 1_500L
  }

  /** 只更新副标题（不动相位/状态点/主按钮）。
   *
   *  用途：**不可打断的相位**（首启解压 / 启动 / 回滚）进行中，旁路动作（如「检查更新」）的结果
   *  不该抢占状态行——否则「正在更新运行时 686MB」会被一行「本版不提供在线更新」顶掉，
   *  用户以为解压被取消了（设备实测：首启解压期间点「检查更新」正是这个现象）。 */
  fun applyGuideHint(text: String) = pushHint(text, HintSource.SIDE)

  internal fun replaceFailureHint(expected: String, text: String) {
    if (lastGuidePhase == GuidePhase.Error && chrome.statusHint.text.toString() == expected) {
      pushHint(text, HintSource.PHASE, sticky = hintSticky)
    }
  }

  /** 流程内进度/阶段文案（优先级高于旁路回执、低于相位文案）。 */
  fun applyFlowHint(text: String) = pushHint(text, HintSource.FLOW)

  /**
   * 状态副文案的**唯一写入口**（S1-2）。
   *
   * 缺陷现场：全仓有 5 个来源直接写 `chrome.statusHint.text`（相位默认句、流程进度、旁路回执、
   * 下载提示、日志回执），彼此没有优先级——最终显示哪一句**取决于调用时序**（哪个线程先跑完）。
   * 表现是「同一时刻显示哪句话说不清」，而且不可打断的相位句会被旁路回执顶掉。
   * 修法：全部经此漏斗，按 [HintSource] 的优先级仲裁（见 [hintAccepted]）。
   */
  private fun pushHint(text: String, source: HintSource, sticky: Boolean = false) {
    if (!hintAccepted(hintSource, hintSticky, source)) return
    hintSource = source
    hintSticky = sticky
    chrome.statusHint.text = text
    chrome.statusHint.visibility = if (text.isBlank()) View.GONE else View.VISIBLE
  }

  /** 当前相位是否为**不可打断**（旁路动作只能写 hint，不得改相位）。 */
  fun phaseLocked(): Boolean = phaseLocked(lastGuidePhase)

  private fun phaseLocked(phase: GuidePhase): Boolean = phase == GuidePhase.Starting || phase == GuidePhase.Stopping ||
    phase == GuidePhase.Extracting ||
    phase == GuidePhase.Undoing

  /**
   * 0.14.2 FX1-A：阶段文案的轮换闸门（时间驱动）。
   *
   * 为什么放在这里而不是 EngineStartFlow：轮换是**视图**的节奏问题，闸门与它控制的那个
   * `progressText` 放同一处，才不会出现「两个调用点各带自己的计时」。
   */
  private val stageRotation = RuntimeStageRotation(STAGE_ROTATE_INTERVAL_MS)

  /**
   * 0.14.2 P2：进度回调的**唯一**写入口——只写阶段车轱辘话，不写数字、不切确定档。
   *
   * 旧实现这里有两个方法（一个切确定档、一个拼「已写入 N MB / 约 700 MB（x%）」文案），
   * 两者共用一个编造的分母。现在收敛成一个只表达「在动」的入口：
   * 进度条恒为不确定态，文案只按 [RUNTIME_STAGE_PHRASES] 轮换。
   *
   * 0.14.2 FX1-A：轮换改由**时间**驱动（[RuntimeStageRotation]）。旧实现在此直接按调用次数
   * 取句，而调用频率 = 解压进度回调频率（每 1MB 一次，2.5GB 约 2500 次、间隔 ~30ms）
   * ⇒ 文案以毫秒级频率换句，用户读到的是「一直在闪」。现在同一时间窗内重复调用**只刷新可见性、
   * 不换句子**（进度条的不确定动画仍在动，所以「还在动」这个信息没丢）。
   *
   * @param nowMs 单调时钟毫秒（调用方传 `SystemClock.elapsedRealtime()`；测试可直接给值）。
   */
  fun showRuntimeStage(nowMs: Long) {
    progressBar.isIndeterminate = true
    progressText.visibility = View.VISIBLE
    if (!stageRotation.advanceIfDue(nowMs)) return
    progressText.text = localizedStagePhrase(stageRotation.currentPhrase())
  }

  /** Stage phrases stay a single list for the rotation test; the copy is translated here. */
  private fun localizedStagePhrase(zh: String): String = when (zh) {
    RUNTIME_STAGE_PHRASES[0] -> UiText.t(activity, zh, "Extracting the runtime…")
    RUNTIME_STAGE_PHRASES[1] -> UiText.t(activity, zh, "Clearing leftover data…")
    else -> UiText.t(activity, zh, "Preparing the runtime…")
  }

  /** 相位切走/流程重跑时复位轮换，使下一次重新显示第一句并重新起算时间窗。 */
  fun resetRuntimeStageRotation() = stageRotation.reset()

  /** Show the first stage phrase right away; used when the extraction phase starts. */
  fun showInitialRuntimeStage() {
    stageRotation.reset()
    progressText.text = localizedStagePhrase(stageRotation.currentPhrase())
  }

  private fun defaultHint(phase: GuidePhase): String = when (phase) {
    GuidePhase.Stopping -> UiText.t(activity, "正在释放 Linux 终端和后台任务，文件会保留。", "Releasing Linux terminals and background tasks; files are kept.")
    GuidePhase.Starting -> UiText.t(activity, "首次启动会解压运行时，请保持前台。", "First start unpacks the runtime; stay in the app.")
    GuidePhase.Extracting -> extractHintBody()
    // 0.14.6：这句只允许出现在**引擎快照更新**相位。APK 自更新路径不再把相位设成 Updating
    // （更新动作只占用次级提示/次级按钮，不占用主按钮与状态行），故此处不会误导成「在更新应用」。
    GuidePhase.Updating -> UiText.t(activity, "正在检查运行时更新。", "Checking for a runtime update.")
    GuidePhase.Recovering -> UiText.t(activity, "正在自动恢复引擎，通常几秒。", "Recovering the engine; usually a few seconds.")
    GuidePhase.Undoing -> UiText.t(activity, "正在回滚到上个良好快照。", "Rolling back to the last good snapshot.")
    // 缺陷 D（fx-2）：失败页的默认副文案要说清「这个按钮现在做什么」——
    // 旧文案只提「重试」，而按钮此刻已被改成安全模式入口（文案与事实必须对齐）。
    GuidePhase.Error -> startupFailureHint(activity, activity.engineManager.startupDiagnosticCode)
    GuidePhase.Closed -> UiText.t(activity, "引擎已停止，不会自动恢复。", "Engine stopped; it will not restart by itself.")
    GuidePhase.Idle -> UiText.t(activity, "引擎就绪后将进入 ", "When ready, the app opens ") + UserCopy.APP_NAME + UiText.t(activity, "。", ".")
    GuidePhase.Info -> UiText.t(activity, "运行时随 APK 一起更新。", "The runtime updates with the APK.")
  }

  /**
   * 解压相位文案（0.14.2 P2）：不再印任何体量数字。
   *
   * 旧实现写的是「正在写入内嵌 Termux 环境，约 700MB，需数分钟，请勿关闭应用。」——那个 700MB
   * 就是被下线的编造常数。真实解压量是增量的（含磁盘上已有数据），界面无从知道总量，
   * 所以这里只给「别关应用」这个用户真正需要知道的事。
   */
  private fun extractHintBody(): String =
    UiText.t(
      activity,
      "正在解压运行时，需数分钟，请勿关闭。",
      "Unpacking the runtime; this takes a few minutes. Keep the app open.",
    )

  /** 动效开关订阅的注销句柄；当前是否应脉冲由 [statusPulseWanted] 记住。 */
  private var motionUnsubscribe: (() -> Unit)? = null
  private var statusPulseWanted = false

  /**
   * 状态点脉冲。
   *
   * 本处是全仓**唯一**原先未受 [DsUi.animationsEnabled] 约束的 INFINITE 动画：系统关动画时
   * 它照旧每帧重绘一个 alpha。现在两件事都补上：
   *  1. 启动前判开关（animationsEnabled == false 直接设终态）；
   *  2. 订阅开关翻转 —— 脉冲跑起来之后用户去系统设置关动画，也立刻停。
   */
  private fun setStatusPulse(on: Boolean) {
    statusPulseWanted = on
    if (on && DsUi.animationsEnabled(activity)) {
      val anim = statusPulse ?: ObjectAnimator.ofFloat(chrome.statusDot, View.ALPHA, 1f, 0.28f).apply {
        duration = 900
        repeatMode = ValueAnimator.REVERSE
        repeatCount = ValueAnimator.INFINITE
        interpolator = DsUi.ease
        statusPulse = this
      }
      if (!anim.isStarted) anim.start()
    } else {
      statusPulse?.cancel()
      statusPulse = null
      chrome.statusDot.alpha = 1f
    }
  }

  /** 引导页就绪后调用一次，订阅动效开关翻转；重复调用安全。 */
  fun startMotionWatch() {
    if (motionUnsubscribe != null) return
    motionUnsubscribe = DsUi.registerMotionListener(activity) { setStatusPulse(statusPulseWanted) }
  }

  fun stopMotionWatch() {
    motionUnsubscribe?.invoke()
    motionUnsubscribe = null
  }

  /** 取消状态点脉冲动画（onDestroy 兜底，自 MainActivity.onDestroy 迁入）。 */
  fun cancelPulse() {
    stopMotionWatch()
    statusPulse?.cancel()
    statusPulse = null
    statusPulseWanted = false
    management.destroy()
  }

  fun refreshGuideMeta() {
    if (!::chrome.isInitialized) return
    management.refreshStorage()
    val runtimeReady = try { activity.engineManager.engineReady } catch (_: Exception) { false }
    chrome.runtimeChip.text = if (runtimeReady) {
      activity.getString(R.string.ds_runtime_ready)
    } else {
      activity.getString(R.string.ds_runtime_pending)
    }
    // 0.14.1 用户反馈：chip 判据从「SDK 版本 或 isExternalStorageManager」改为
    // **公共目录供给的真实结果**（EngineManager 落盘的状态）。
    // 旧判据写的是 `SDK_INT < 30 || isExternalStorageManager()` → API<30 一律显示「存储已授权」，
    // 而那条路上既没有 All Files Access 这个权限模型、运行时 WRITE 也没在任何启动路径上请求过，
    // 于是**界面说正常、Documents/dshdata 却建不出来**，用户既看不到问题也没有授权入口。
    // 「尚未探测」同样不得显示为已就绪（坑 161 同族：状态与事实必须对齐）。
    val presentation = PublicRepoProvision.presentation(activity.engineManager.publicRepoStatus())
    val chip = chrome.storageChip
    when (presentation) {
      PublicRepoPresentation.READY -> {
        chip.text = activity.getString(R.string.ds_storage_granted)
        chip.contentDescription = activity.getString(R.string.ds_storage_granted_cd)
      }
      PublicRepoPresentation.PENDING -> {
        // S1-9：还没探过 —— 不劝授权、更不说就绪，只给一个「立刻探一次」的动作。
        chip.text = activity.getString(R.string.ds_storage_pending)
        chip.contentDescription = activity.getString(R.string.ds_storage_pending_cd)
      }
      PublicRepoPresentation.NEEDS_GRANT -> {
        chip.text = activity.getString(R.string.ds_storage_needed)
        chip.contentDescription = activity.getString(R.string.ds_storage_needed)
      }
      PublicRepoPresentation.WRITE_FAILED -> {
        // 授权看起来够却写不进去：不能只说「去授权」（用户授权了也没用），要说出是写入失败。
        // 具体原因落在那行供给记录里（EngineManager.publicRepoLastAttempt），并可复制反馈。
        chip.text = activity.getString(R.string.ds_storage_write_failed)
        chip.contentDescription = activity.getString(R.string.ds_storage_write_failed_cd)
      }
    }
    // S1-7/S1-8/S1-9：观感与动作都由状态决定（旧实现是固定观感 + 固定动作）。
    val action = storageChipAction(presentation)
    styleStorageChip(
      activity, chip,
      actionable = action != StorageChipAction.NONE,
      danger = presentation == PublicRepoPresentation.WRITE_FAILED,
    )
    chip.setOnClickListener(
      if (action == StorageChipAction.NONE) null
      else { _ -> runStorageChipAction(action) },
    )
    // 功能 B（0.14.6）B1/B3：分享入口的可见性判据。
    //
    // 为什么**不是**「有 Error 相位才有」：功能 D 的现场（引擎起来了、otel 条目没激活）根本不
    // 会进 Error 相位，而它的 engine.log 正是最需要分享的那一份；反过来，日志缺失的失败
    // （engine.log absent）恰恰最需要诊断包。故判据取「任一类可诊断证据成立」：
    //   boot-fail.log 非空 / boot-diag.log 非空 / 当前相位为 Error 或 Closed。
    // 常态（Idle/Info/Starting 且无失败记录）不显示——不在正常启动页上多摆一个入口。
    chrome.shareLog.visibility = if (LogShare.shouldOffer(activity.filesDir, phaseIsFailed())) {
      View.VISIBLE
    } else {
      View.GONE
    }
  }

  /** 当前相位是否属于「已出事」（分享入口的证据之一）。 */
  private fun phaseIsFailed(): Boolean =
    lastGuidePhase == GuidePhase.Error || lastGuidePhase == GuidePhase.Closed

  /** 存储 chip 的状态相关动作（S1-8/S1-9）：不再一律弹授权页。 */
  private fun runStorageChipAction(action: StorageChipAction) {
    when (action) {
      StorageChipAction.NONE -> Unit
      StorageChipAction.PROBE_AGAIN -> {
        pushHint(activity.getString(R.string.ds_storage_probing), HintSource.SIDE)
        activity.provisionPublicRepoAndRefreshChip(PublicRepoProvision.TRIGGER_ON_RESUME)
      }
      StorageChipAction.REQUEST_GRANT -> activity.dirPickerController.requestStorageGrant()
      StorageChipAction.COPY_FAILURE_DETAIL -> {
        // 写入失败时用户唯一有用的一步：把失败原文拿走（去反馈/自行排查）。
        // 旧实现这一下走的是「请求授权」——授权本来就够，点了当然什么都不变。
        val detail = activity.engineManager.publicRepoLastAttempt()
        if (detail.isBlank()) {
          toast(activity.getString(R.string.ds_storage_no_detail))
        } else {
          activity.copyTextNative(detail)
          toast(activity.getString(R.string.ds_storage_detail_copied))
        }
      }
    }
  }

  /** 更新块「检查更新」按钮：只发检查（用户拍板：不自动检查，只在点击时查）。
   *  下载 / 续继安装归另一枚按钮——拆开之后「检查」不会再顺手把已确认的新版丢掉。 */
  private fun onCheckButton() {
    activity.apkUpdate.onCheckPressed()
  }

  /**
   * 状态行：版本号 / 进度 / 失败原文都写这里，不再借按钮文案或提示行承载。
   *
   * 控件构建期是 GONE（它由管理中心认领后才进视图树），这里每次渲染都显式点亮：
   * 状态行在任何状态下都有话要说（没有更新动作时也要如实说「尚未检查」）。
   */
  private fun setApkStatus(text: String) {
    chrome.apkStatus.visibility = View.VISIBLE
    chrome.apkStatus.text = text
  }

  /**
   * 次入口（文字链接）：label 为 null 表示本状态没有次要动作，整枚隐藏。
   *
   * 与 [setDownloadButton] 同一条判据：没有目标也没有动作的入口必须消失，否则用户点了没反应，
   * 只会以为功能坏了。
   */
  private fun setSecondaryLink(label: String?, enabled: Boolean) {
    val link = chrome.apkSecondaryLink
    if (label == null) {
      link.visibility = View.GONE
      return
    }
    link.visibility = View.VISIBLE
    link.text = label
    link.contentDescription = label
    link.isEnabled = enabled
    link.alpha = if (enabled) 1f else 0.55f
  }

  /** 检查按钮：文案与可点性分开设，状态表逐行对照时不会串。 */
  private fun setCheckButton(label: String, enabled: Boolean) {
    // 固定高按钮 + 长版本号（v0.13.7fx-1）会换行截断（device 实测）——单行 + 省略号
    chrome.updateButton.maxLines = 1
    chrome.updateButton.ellipsize = android.text.TextUtils.TruncateAt.END
    chrome.updateButton.text = label
    chrome.updateButton.isEnabled = enabled
    chrome.updateButton.alpha = if (enabled) 1f else 0.55f
  }

  /**
   * 下载按钮：label 为 null 表示本状态没有可下载或可续继的东西，整枚隐藏。
   *
   * 为什么隐藏而不是留着禁用：在「尚未检查」「已是最新」这些态里它既没有目标也没有动作，
   * 留一枚点了必然没反应的按钮，只会让用户以为功能坏了。
   */
  private fun setDownloadButton(label: String?, enabled: Boolean) {
    val button = chrome.apkDownload
    if (label == null) {
      button.visibility = View.GONE
      return
    }
    button.visibility = View.VISIBLE
    button.maxLines = 1
    button.ellipsize = android.text.TextUtils.TruncateAt.END
    button.text = label
    // 无障碍描述随文案复位：否则「发现新版」那句会一直挂在这枚按钮上，跨状态后描述与事实不符。
    button.contentDescription = label
    button.isEnabled = enabled
    button.alpha = if (enabled) 1f else 0.55f
  }

  private fun sizeText(bytes: Long): String =
    if (bytes <= 0) "" else "%.1f MB".format(bytes / 1048576.0)

  /**
   * 更新块的**唯一渲染点**：状态来自 [ApkUpdateController]，本类不再持有任何更新状态。
   *
   * 三个控件各管各的事，取代旧形态「一枚按钮承载检查 / 确认下载 / 续继安装三种语义」：
   *  - 状态行写版本号、进度或失败原文（长版本号不再挤进固定高按钮，真机截断问题随之消失）；
   *  - 检查按钮只发检查，下载按钮只发下载 / 续继安装，二者由 [GuideChrome] 各自绑定回调。
   *
   * **结构性保证**（用户硬判据：「更新失败不影响正常启动，启动页下方按钮是启动而不是别的」）：
   * 本渲染只碰更新块内的这三枚控件——相位与主按钮的锁态、文案、可点性一概不参与，「更新中」
   * 这一相位在 APK 路径上根本不会出现（旧实现占用相位 => 主按钮变「更新中」且被锁 => 用户
   * 更新失败后连启动都点不到，这正是用户截图里的形态）。
   */
  internal fun renderApkUpdate() {
    if (!::chrome.isInitialized) return
    val s = activity.apkUpdate.stateName()
    val tag = activity.apkUpdate.tag()
    val check = activity.getString(R.string.ds_check_update)
    val size = sizeText(activity.apkUpdate.sizeBytes())
    when (s) {
      ApkUpdateState.STATE_IDLE -> {
        setApkStatus(activity.getString(R.string.ds_apk_not_checked))
        setCheckButton(check, enabled = true)
        setDownloadButton(null, enabled = false)
      }
      ApkUpdateState.STATE_CHECKING -> {
        setApkStatus(activity.getString(R.string.ds_apk_checking))
        setCheckButton(activity.getString(R.string.ds_apk_checking), enabled = false)
        setDownloadButton(null, enabled = false)
      }
      ApkUpdateState.STATE_UP_TO_DATE -> {
        val v = activity.apkUpdate.version() ?: ("v" + UpdateChecker.displayVersion())
        // 0.14.6：**不再链式调用引擎快照更新**（那条链已下线：UpdateManager.DEFAULT_MANIFEST_URL 为空、
        // 零生产覆盖点 ⇒ 必然只回「本版不提供在线更新」）。留着只会让用户以为在更新应用。
        setApkStatus(activity.getString(R.string.ds_apk_latest, v))
        setCheckButton(check, enabled = true)
        setDownloadButton(null, enabled = false)
      }
      ApkUpdateState.STATE_AVAILABLE -> {
        // 状态行只留「能下什么」：用户口径 `v0.14.10 可用 · 152 MB`。
        // 「当前版本」不再挤进这一行（与卡片标题重复，也把句子撑长）；它改挂在下载按钮的
        // contentDescription 上（见下方），读屏用户仍能判断点下去会装哪一版。
        // 文案仍走资源串（中英成对的唯一真源），由 UpdateCardLayout 决定怎么用：
        // 老串是「新版本 X（当前 Y，Z MB）」——把「能下什么」和「现在是什么」塞进一句，
        // 用户口径要的是 `v0.14.10 可用 · 152 MB`。
        setApkStatus(
          UpdateCardLayout.availableLine(
            tag = tag ?: "",
            size = size,
            template = activity.getString(R.string.ds_apk_version_available, tag ?: "", size),
          ),
        )
        // 检查按钮在此**禁用**：重新检查会把已确认的新版载荷作废（beginCheck 会清掉它），
        // 用户误点一次就得重新联网再查一遍——禁用是保护载荷，不是限制操作。
        setCheckButton(check, enabled = false)
        setDownloadButton(activity.getString(R.string.ds_apk_download), enabled = true)
        // 读屏用户拿不到「版本号在上、按钮在下」的版面关系：把这句「下的是什么版本」挂到下载按钮上，
        // 否则它只会被念成「下载」，用户无从判断点下去会装哪一版。
        chrome.apkDownload.contentDescription = activity.getString(
          R.string.ds_apk_available, tag ?: "", "v" + UpdateChecker.displayVersion(), size,
        )
      }
      ApkUpdateState.STATE_DOWNLOADING -> {
        val pct = activity.apkUpdate.percent()
        val label = activity.getString(R.string.ds_apk_downloading, pct)
        setApkStatus(label)
        setCheckButton(check, enabled = false)
        setDownloadButton(label, enabled = false)
      }
      ApkUpdateState.STATE_NEED_PERMISSION -> {
        // S1-10：授权页是否真的拉起由控制器如实判定；这里只按事实渲染可点按钮。
        setApkStatus(activity.getString(R.string.ds_apk_need_permission))
        setCheckButton(check, enabled = false)
        setDownloadButton(activity.getString(R.string.ds_apk_grant_install), enabled = true)
      }
      ApkUpdateState.STATE_INSTALLING -> {
        // 装载器已接手，载荷也已消费完：这里恢复可检查（再查一轮不会丢任何东西）。
        setApkStatus(activity.getString(R.string.ds_apk_installing))
        setCheckButton(check, enabled = true)
        setDownloadButton(null, enabled = false)
      }
      ApkUpdateState.STATE_FAILED -> {
        // 失败原因**原样**展示：翻译或截断都会把「哪一步坏了、下一步做什么」这两条信息弄丢，
        // 而这些原因本来就是给人看的（分类说明由控制器落盘，这里不二次加工）。
        setApkStatus(activity.apkUpdate.reason() ?: UiText.t(activity, "检查更新未完成——可重试，或复制日志反馈", "The update check did not finish. Retry, or copy the log and report it."))
        setCheckButton(check, enabled = true)
        // 只有手里还攥着一个已下载校验过的包时，失败态才有第二个动作可给（重试安装）；
        // 否则「下载」按下去也算不出该做什么，绝不摆一枚点了没反应的按钮。
        if (activity.apkUpdate.hasReadyArtifact()) {
          setDownloadButton(activity.getString(R.string.ds_apk_retry_install), enabled = true)
        } else {
          setDownloadButton(null, enabled = false)
        }
      }
      else -> {
        // 未知状态不猜语义：回到「尚未检查」并只留检查这一个动作。
        setApkStatus(activity.getString(R.string.ds_apk_not_checked))
        setCheckButton(check, enabled = true)
        setDownloadButton(null, enabled = false)
      }
    }
    // 主/次摆放统一在**所有分支之后**做一次，不在每个分支里各写一遍。
    //
    // 为什么：分支里只该回答「这个状态有什么文案、可不可点」；「谁是主按钮、次入口要不要出现」
    // 是同一张表的事（[UpdateCardLayout.layoutFor]）。分散写必然会漂移成「某个态两枚都在、
    // 某个态两枚都藏了」，而那种漂移在截图里不明显、在用户手里就是点错东西。
    applyActionLayout(s)
  }

  /**
   * 按 [UpdateCardLayout] 摆放主/次动作。
   *
   * 「谁可下载」不在这里重新判断：它由分支已经设过的可见性决定（[setDownloadButton] 传 null 即
   * 该态没有可下的目标）。这样表只有一个输入，也不需要第二份「哪些状态能下载」的清单。
   */
  private fun applyActionLayout(stateName: String) {
    val canDownload = chrome.apkDownload.visibility == View.VISIBLE
    val layout = UpdateCardLayout.layoutFor(stateName, canDownload)
    val downloadPrimary = layout.primary == UpdateCardLayout.PRIMARY_DOWNLOAD
    // 主按钮 = 下载时，检查那枚降为文字链接；反之亦然。
    // 两枚按钮里同一时刻只有一枚可见（另一枚的语义由文字链接承担），所以不会出现两枚并列。
    if (downloadPrimary) {
      // 下载当主：下载那枚必须**真的可见**（分支里只在有目标时才点亮它，这里是同一件事的确认），
      // 检查让位成文字链接，并沿用它在分支里算好的可点性（AVAILABLE 态是禁用的）。
      chrome.apkDownload.visibility = View.VISIBLE
      val checkEnabled = chrome.updateButton.isEnabled
      chrome.updateButton.visibility = View.GONE
      setSecondaryLink(
        if (layout.secondaryLabel == UpdateCardLayout.SECONDARY_CHECK) {
          activity.getString(R.string.ds_check_update)
        } else {
          null
        },
        enabled = checkEnabled,
      )
    } else {
      // 检查当主：检查那枚必须可见，下载那枚让位（分支已把它设成 GONE 或保持 GONE）。
      chrome.updateButton.visibility = View.VISIBLE
      chrome.apkDownload.visibility = View.GONE
      setSecondaryLink(null, enabled = false)
    }
  }

  private fun toast(msg: String) {
    android.widget.Toast.makeText(activity, msg, android.widget.Toast.LENGTH_LONG).show()
  }

  /**
   * 功能 B（0.14.6）：点「分享诊断包」——打包必要日志与诊断为 ZIP 并拉起系统分享面板。
   *
   * 与 [copyGuideLog] 的分工：复制走剪贴板（文本、随手粘贴），分享走文件（ZIP 附件、能带多份日志
   * 与设备信息）。两者都是**用户显式点击**才发生，没有任何自动发送路径（B5）。
   *
   * 打包在后台线程（读多份日志 + logcat + 压缩），回执走 SIDE 优先级（不抢占相位文案）。
   * 失败**如实回执**：打包失败、没有可接收应用、生命周期已结束都不假装成功。
   */
  private fun shareGuideLog() {
    pushHint(activity.getString(R.string.ds_share_log_working), HintSource.SIDE)
    LogShare.shareFromGuide(activity) { ok, message ->
      if (activity.isDestroyed || activity.isFinishing) return@shareFromGuide
      val text = if (ok) activity.getString(R.string.ds_share_log_done, message)
      else activity.getString(R.string.ds_share_log_failed, message)
      pushHint(text, HintSource.SIDE)
      toast(text)
    }
  }

  private fun copyGuideLog() {
    // 0.14.0（用户 2026-09-15）：一键复制当前代 engine.log 全文（不限大小）；绝不拼接
    // engine.log.1/.2——当前文件即「最近一次启动至今」，不会混入上一次启动。出口脱敏
    // 与展示同源（0.13.8 #184：令牌行不得进入外发文本）。
    val text = readEngineLogFull()
    // S1-1：日志不存在/读不出来时**必须回执**。旧实现在这里静默 return：用户点了「复制」，
    // 界面没有任何变化，粘出来也是空的——既不知道是不是自己没点中，也不知道下一步做什么。
    if (text.isNullOrBlank()) {
      val msg = activity.getString(R.string.ds_copy_log_empty)
      pushHint(msg, HintSource.SIDE)
      toast(msg)
      return
    }
    activity.copyTextNative(text)
    val ok = activity.getString(R.string.ds_log_copied)
    pushHint(ok, HintSource.SIDE)
    toast(ok)
  }

  /** 当前代 engine.log 全文（脱敏后）；缺失/不可读回退尾部摘要（同样脱敏）。 */
  private fun readEngineLogFull(): String? {
    val f = File(activity.filesDir, "engine.log")
    if (!f.exists()) return null
    val raw = try {
      f.readText(Charsets.UTF_8)
    } catch (_: Throwable) {
      tailEngineLog(400)
    }
    return EngineAuth.redact(raw)
  }

  fun showWeb() {
    if (management.isOpen) return
    activity.guideView.visibility = View.GONE
    // 不直接置 VISIBLE：露出时机要与首帧提交对齐（#242 反色闪），
    // 但由 revealWebView() 保证「最迟 WEB_REVEAL_FALLBACK_MS 后一定显形」。
    activity.revealWebView()
    // Preserve the existing WebView session across a liveness transition. Only
    // a documented engine-origin load error requires a fresh navigation.
    if (activity.enginePageFailed) {
      activity.enginePageFailed = false
      activity.legacyWebDocument.navigationRequested()
      activity.webView.reload()
    }
  }

  /** 进入测试界面（引擎失败/未就绪回退）：状态 + 崩溃横幅 + engine.log 摘要。 */
  fun showGuide() {
    val becomingVisible = activity.guideView.visibility != View.VISIBLE
    activity.legacyWebDocument.presented = false
    activity.webView.visibility = View.GONE
    activity.guideView.visibility = View.VISIBLE
    if (becomingVisible) animateGuideReveal()
    val crash = activity.crashInfo
    if (crash != null) {
      crashBanner.visibility = View.VISIBLE
      crashBanner.text = UiText.t(activity, "上次异常退出：", "Last crash: ") + crash
    } else {
      crashBanner.visibility = View.GONE
    }
    val tail = tailEngineLog(8)
    if (tail.isNotEmpty()) {
      logSummary.text = tail
      chrome.logSection.visibility = View.VISIBLE
    } else {
      chrome.logSection.visibility = View.GONE
    }
    refreshGuideMeta()
  }

  /** engine.log 尾部摘要（测试界面诊断用；缺失/不可读返回空）。
   *  展示出口脱敏（0.13.8 #184）：用户截图上报即外发，令牌行不得进入。 */
  private fun tailEngineLog(lines: Int): String {
    val f = File(activity.filesDir, "engine.log")
    if (!f.exists()) return ""
    return try {
      java.io.RandomAccessFile(f, "r").use { file ->
        val start = (file.length() - 16 * 1024).coerceAtLeast(0)
        file.seek(start)
        val bytes = ByteArray((file.length() - start).toInt())
        file.readFully(bytes)
        val tail = java.util.ArrayDeque<String>(lines)
        String(bytes, Charsets.UTF_8).lineSequence().forEach { line ->
          if (tail.size == lines) tail.removeFirst()
          tail.addLast(line)
        }
        EngineAuth.redact(tail.joinToString("\n"))
      }
    } catch (_: Exception) {
      ""
    }
  }
}

internal fun startupPluginFailure(logTail: String): Boolean = logTail.lineSequence().any {
  it.contains("required plugins did not activate", ignoreCase = true) ||
    (it.contains("disabling profile plugin", ignoreCase = true) &&
      it.contains("incompatible with dsh", ignoreCase = true))
}

/** Survives Activity recreation only. No Activity, clipboard text or log content is retained. */
internal class SafeModePreparation : androidx.lifecycle.ViewModel() {
  var pending: java.util.concurrent.CompletableFuture<Boolean>? = null
}
