package com.dsharnessmobile.shell

import android.app.ActivityManager
import android.content.Context
import android.media.MediaScannerConnection
import android.os.Environment
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.nio.file.Files

/**
 * Owns the embedded Termux environment snapshot: first-launch extraction into
 * filesDir/usr and the dsh engine process lifecycle (PATH/LD_LIBRARY_PATH/HOME
 * injected explicitly — the snapshot is self-sufficient, no Termux app needed).
 */
/**
 * `EngineManager.startEngine()` 的结果（issue #684）。
 *
 * 为什么不能用 `Boolean`：`true` 曾被同时用来表示「已 spawn」「已在跑」「另一路正在启动」
 * 与「刷新中刻意让行」。最后一种**没有进程**，调用方的存活判据当拍即为假 —— 一次正常的
 * 8-12 分钟快照刷新会被误判成「进程在预算内死亡」，两次重试后落持久修复门。
 * 让行是一个独立结果，必须能被调用方区分出来。
 */
enum class EngineStartOutcome {
  /** 已发起或已满足（进程在起 / 已在跑）：调用方可进入存活判据。 */
  STARTED,

  /** 快照刷新进行中，本次刻意不 spawn：**让行，不是失败，不计重试预算**。 */
  DEFERRED_REFRESHING,

  /** Automatic watchdog recovery yielded to a live boot or a retired service. */
  DEFERRED_WATCHDOG,

  /** 被闸门拒绝（`lastStartRefusal` / `lastStartRefusalCode` 带原因）：失败。 */
  REFUSED,
}

internal enum class StartupRecovery { READY, BUSY, BLOCKED }

/** Called under snapshot admission. Only the normal startup flow can re-probe and stop a replacement. */
internal fun snapshotReplacementDecision(forceRebuild: Boolean, owned: Boolean, listening: () -> Boolean): StartupRecovery =
  when {
    owned && !forceRebuild -> StartupRecovery.BUSY
    owned || listening() -> StartupRecovery.BLOCKED
    else -> StartupRecovery.READY
  }

/** Snapshot admission uses the same lock. Never hold it during I/O or process shutdown. */
internal fun runSingleEngineLaunch(
  transactionLock: Any,
  starting: java.util.concurrent.atomic.AtomicBoolean,
  refreshing: java.util.concurrent.atomic.AtomicBoolean,
  launch: () -> EngineStartOutcome,
): EngineStartOutcome {
  synchronized(transactionLock) {
    if (refreshing.get()) return EngineStartOutcome.DEFERRED_REFRESHING
    if (!starting.compareAndSet(false, true)) return EngineStartOutcome.STARTED
  }
  return try {
    launch()
  } finally {
    // Exactly one release, including preflight exceptions and refused starts.
    starting.set(false)
  }
}

class EngineManager(private val context: Context, private val pickToken: String? = null) {

  init { EngineEndpoint.init(context) }

  val usrDir = File(context.filesDir, "usr")
  val homeDir = File(context.filesDir, "home")

  /**
   * Public export repo: /storage/emulated/0/Documents/dshdata.
   * Holds only user-initiated session zip exports (exports/) plus a .nomedia anti-scan marker;
   * all runtime user data lives back in private app data (files/home/.dsh).
   */
  val dshDataDir: File
    get() {
      val publicDocs = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS)
        ?: File(context.filesDir, "dshdata-fallback")
      return File(publicDocs, "dshdata")
    }
  private val nodeBin = File(usrDir, "bin/node")
  private val dshBin = File(usrDir, "lib/node_modules/@deepseek-ai/dsh/lib/bin.js")
  /** The engine Process is process-owned, not Activity-owned: MainActivity and
   * EngineService create separate managers but must observe the same child. */
  private var engineProcess: Process?
    get() = sharedEngineProcess
    set(value) {
      synchronized(handleLock) { sharedEngineProcess = value }
    }

  private fun retireExitedHandle(held: Process) = synchronized(handleLock) {
    if (held === sharedEngineProcess && !held.isAlive) {
      sharedEngineProcess = null
      EngineEndpoint.invalidate()
    }
  }

  /** Consecutive healthy probe ticks since the last update swap (update-v2 confirmation state). */
  private var updateHealthTicks = 0

  /**
   * M.1（apk #272）：最近一次 startEngine 判定出的「引擎可用性」四态。
   *
   * 为什么要有它：旧实现只回一个布尔（且端口可连就静默 true），界面与日志都无从表达
   * 「引擎端点被非本引擎占用」这类状态。把它存下来后，引导页与诊断能如实说清是哪一种。
   * 初值 [EngineProbe.EngineAvailability.DOWN]（还没判过 ≠ 已有引擎）。
   */
  @Volatile
  var lastAvailability: EngineProbe.EngineAvailability = EngineProbe.EngineAvailability.DOWN
    private set

  /**
   * Human-readable outcome of the last stop attempt. Kept separate from
   * [lastStartRefusal] so a failed stop is never mistaken for a spawn refusal,
   * and so the caller can report "handle retained" as a real state.
   */
  @Volatile
  var lastStopNote: String? = null
    private set

  val engineReady: Boolean get() = nodeBin.exists()

  /**
   * Deploy the undo emergency CLI (assets/undo-emergency.mjs → filesDir).
   * Idempotent: content equals the asset → skip. Missing node still succeeds
   * (the file itself is versioned with the app); UndoGate checks child exit code.
   */
  fun deployUndoCli() {
    try {
      val asset = "undo-emergency.mjs"
      if (context.assets.open(asset).use { it.readBytes() }.let { b ->
          File(context.filesDir, asset).takeIf { it.exists() }?.readBytes()?.contentEquals(b) != true
        }) {
        context.assets.open(asset).use { input ->
          File(context.filesDir, asset).outputStream().use { input.copyTo(it) }
        }
        Log.i(TAG, "undo emergency CLI deployed")
      }
    } catch (t: Throwable) {
      Log.e(TAG, "undo CLI deploy failed (non-fatal): " + t.message)
    }
  }


  /** Read once per manager; missing/invalid metadata is an explicit packaging failure, not freshness. */
  private val bundledSnapshotFingerprint by lazy {
    val raw = try {
      context.assets.open("snapshot.sha256").bufferedReader().use { it.readText() }
    } catch (e: Exception) {
      Log.e(TAG, "bundled snapshot SHA could not be read", e)
      null
    }
    SnapshotFingerprintPolicy.read(raw).also { result ->
      if (result.failureCode != null) LogCollector.log(TAG, result.failureCode + ": " + result.detail)
    }
  }

  internal fun snapshotFingerprintProblem(): SnapshotFingerprintPolicy.Bundled? =
    bundledSnapshotFingerprint.takeIf { it.failureCode != null }

  /**
   * 0.14.7 / task-9：**解码之前的**内嵌资产摘要预检。
   *
   * 为什么必须有（与 D-1 是互补的两条，不能互相取代）：
   *  - D-1 记的是「预检通过、解码仍失败」时那条 CorruptedInputException 的全栈（真因在解码器内部）；
   *  - 本预检记的是「连字节都对不上声明值」——它把真因从解码器内部提到**输入本身**，并给出
   *    expected/actual/bytes 三项，使下一次真机失败在 boot-fail.log 里自证，
   *    不必再连设备 pull base.apk 做字节比对。
   *
   * 成本纪律：**流式**读 + 固定 64KB 缓冲，既不一次性读进内存（194MB），也不解码（只需一遍顺序 IO）。
   * 返回 null 表示「预检通过或声明值不可用」——声明值缺失/非法已由 [snapshotFingerprintProblem] 归类，此处不重复判。
   */
  private fun bundledAssetDigestProblem(): Pair<String, String>? {
    val declared = bundledFingerprint().takeIf { it.isNotEmpty() } ?: return null
    val actual = try {
      SnapshotBundledAsset.digest(open = { context.assets.open(BUNDLED_SNAPSHOT_ASSET) })
    } catch (t: Throwable) {
      // 连资产都打不开：这不是解码器报错，而是资产缺席/不可读，必须与「摘要不一致」分开归类。
      Log.e(TAG, "bundled snapshot asset could not be read for digest precheck", t)
      return SnapshotBundledAsset.CODE_UNREADABLE to
        ("内嵌运行时快照资产无法读取（" + BUNDLED_SNAPSHOT_ASSET + "）：" + t.javaClass.name + ": "
          + (t.message ?: "无消息") + "。本次解码未开始即被拦下，现有用户数据未改动。")
    }
    return SnapshotBundledAsset.verdict(declared, actual)
  }

  private fun bundledFingerprint(): String = bundledSnapshotFingerprint.fingerprint.orEmpty()

  private fun fingerprintFile(): File = File(context.filesDir, ".snapshot-fingerprint")

  /**
   * Whether the snapshot is extracted and matches the embedded version: node exists + fingerprint match.
   * Upgrade lesson (v0.10.5→v0.10.6): engineReady only checked node existence, so an upgrade never
   * re-extracted → old plugins kept running (injection-guard fixes etc. never took effect).
   */
  fun snapshotFresh(): Boolean {
    val committed = liveFingerprint()
    if (SnapshotFingerprintPolicy.fresh(nodeBin.exists(), bundledSnapshotFingerprint, committed)) return true
    // Compatibility for an online update created before purpose-aware transaction markers existed.
    // The pending marker plus preserved usr-old is its only on-disk probation evidence.
    if (nodeBin.exists() && File(context.filesDir, ".update-pending").exists() &&
      SnapshotFs.exists(File(context.filesDir, "usr-old"))) return true
    val online = readOnlineSnapshotIdentity()
    return SnapshotFingerprintPolicy.onlineFresh(
      nodeBin.exists(), bundledFingerprint(), committed, online?.first, online?.second,
    )
  }

  private fun readOnlineSnapshotIdentity(): Pair<String, String>? {
    return try {
      val fields = File(context.filesDir, ONLINE_SNAPSHOT_NAME).readLines()
        .mapNotNull { line -> line.indexOf('=').takeIf { it > 0 }?.let { line.substring(0, it) to line.substring(it + 1) } }
        .toMap()
      val base = fields["base"] ?: return null
      val archive = fields["archive"] ?: return null
      if (!Regex("[0-9a-fA-F]{64}").matches(base) || !Regex("[0-9a-fA-F]{64}").matches(archive)) return null
      base.lowercase(java.util.Locale.ROOT) to archive.lowercase(java.util.Locale.ROOT)
    } catch (_: Throwable) { null }
  }

  /**
   * Upgrade/snapshot change: extract the embedded snapshot into a staging directory, then
   * activate it as one transaction. The live runtime is untouched while the archive is being
   * extracted, so an interruption cannot leave a half-old/half-new tree; the swap itself only
   * renames factory-owned entries and never touches user data (sessions, attachments, settings,
   * credentials, workspaces, undo history, model metadata, compile cache).
   *
   * The transaction marker makes the next start deterministic: a staged-only run is discarded,
   * an interrupted swap is rolled back to the previous factory tree, and a swap whose commit
   * write was lost is rolled forward. See [SnapshotTransaction].
   */
  fun refreshSnapshot(
    onProgress: (Long, Long) -> Unit,
    onStage: (String) -> Unit = {},
    forceRebuild: Boolean = false,
  ): Boolean {
    lastRefreshDeferred = false
    snapshotFingerprintProblem()?.let { problem ->
      lastRefreshFailureCode = problem.failureCode
      lastRefreshFailure = IllegalStateException(problem.detail)
      onStage(problem.detail.orEmpty())
      return false // No staging, transaction write or retry ledger for a broken installation package.
    }
    lastRefreshFailure = null
    lastRefreshFailureCode = null
    val fingerprint = bundledFingerprint()
    val ok = refreshSnapshotInternal(onProgress, onStage, forceRebuild)
    // 0.14.1 D2（issue #240 建议 2）：把成败**跨进程**记账。失败账本按 fingerprint 计键，
    // 是「同一份快照连续失败」与「换了快照又失败」的唯一区分依据——内存里那个
    // engineRetryCount 是引擎启动重试计数（#118），进程一死即清零，管不到这里。
    try {
      if (ok) {
        SnapshotFs.deletePath(refreshLedgerFile())
      } else if (lastRefreshDeferred) {
        // P1（定位报告 §2.5）：**「别人正在做」不是「我失败了」**。被让行（另一条事务在飞）不写失败
        // 账本——否则纯粹的并发争用会把「同一份快照连续失败达阈」喂出来，让降级闸门
        // （shouldDegradeRefresh）此后永久跳过刷新。账本语义是「这份快照自己起不来」。
        Log.i(TAG, "snapshot refresh deferred: $lastRefreshFailureCode (failure ledger untouched)")
      } else {
        val failure = lastRefreshFailure
        SnapshotRefreshPolicy.failureEntry(readRefreshLedger(), fingerprint, failure, hasNoSpaceErrno(failure))?.let {
          refreshLedgerFile().writeText(it)
        }
      }
    } catch (t: Throwable) {
      // 记账失败不得影响刷新结果本身（它是判据的输入，不是判据）。
      Log.w(TAG, "could not update snapshot refresh ledger", t)
    }
    return ok
  }

  /**
   * 刷新主体。抽出来只为在**单点**包一层成败记账（上面那个包装），
   * 否则六处 `return false` 各写一次记账必然漏。
   */
  private fun refreshSnapshotInternal(
    onProgress: (Long, Long) -> Unit,
    onStage: (String) -> Unit = {},
    forceRebuild: Boolean = false,
  ): Boolean {
    val filesDir = context.filesDir
    if (!beginSnapshotTransaction()) {
      // P1（定位报告 §2.5）：**口径纠正**。旧实现把「别人正在做」记成自己的失败
      // （挂 IllegalStateException 到 lastRefreshFailure），而同一堵墙上的另两处早已是对的：
      // startEngine(:1304-1307) 返回 true 让行、invalidateSnapshotFreshness(:443-446) 返回 false 让行。
      // 全仓只有这一处把事务在飞记成失败，这是口径不一致而非设计取舍。
      //
      // 返回值仍是 false（本次**确实没有**刷新，调用方据此不得宣称已安排），但事实必须如实：
      // lastRefreshFailure=null（没有属于本次的异常）+ lastRefreshDeferred=true（是被让行），
      // 且不进跨进程失败账本（见 refreshSnapshot 的包装）。
      lastRefreshFailure = null
      lastRefreshFailureCode = "snapshot-transaction-in-flight"
      lastRefreshDeferred = true
      return false
    }
    val fingerprint = bundledFingerprint()
    val startedAt = System.currentTimeMillis()
    val stage = SnapshotTransaction.stageRoot(filesDir)
    var recoveryComplete = false
    var committed = false
    try {
      // Stop and admission are separate. A watchdog launch can finish in between.
      // Retry from ownership/freshness checks; never swap under a replacement child.
      val replacement = snapshotReplacementDecision(forceRebuild, trackedChildAlive()) { EngineProbe.portReachable() }
      if (replacement != StartupRecovery.READY) {
        lastRefreshFailureCode = "snapshot-engine-still-running"
        if (replacement == StartupRecovery.BUSY) {
          lastRefreshDeferred = true
        } else {
          lastRefreshFailure = IllegalStateException("引擎尚未确认停止，已拒绝重建运行时。")
        }
        return false
      }
      onStage(UiText.t(context, "正在检查上次更新…", "Checking the last update…"))
      val recovery = SnapshotTransaction.recover(filesDir, stage, usrDir, homeDir, ::liveRuntimeComplete)
      applyRecovery(recovery)
      if (recovery.outcome == SnapshotTransaction.Outcome.ROLLBACK_FAILED ||
        SnapshotTransaction.readMarker(filesDir) != null) {
        lastRefreshFailureCode = SnapshotRecoveryNotice.CODE
        lastRefreshFailure = IllegalStateException(pendingRecoveryFailure ?: "snapshot recovery is incomplete")
        return false
      }
      recoveryComplete = true
      if (!forceRebuild && snapshotFresh() && liveRuntimeComplete()) {
        // A rolled-forward transaction already activated this snapshot.
        return true
      }

      onStage(UiText.t(context, "正在解压运行时…", "Unpacking the runtime…"))
      // 清理上次残留。deletePath 现在逐项容错（见 SnapshotFs），但**删不掉的条目仍会挡住解压**：
      // 0.14.0 模拟器实锤——解压中途掉线留下的 \`.snapshot-stage/home\` 内部元数据损坏，
      // root 都删不掉（\`Not a data message\`），于是之后**每次启动都失败**，用户只能清应用数据。
      //
      // 因此清理后复查：仍有残留就把整个 stage **改名挪开**（改名只需动父目录项，不触碰坏子项，
      // 因此比删除更容易成功），再用干净的固定名 stage 继续。挪开的孤儿目录留待后续启动清理，
      // 它不再参与事务，也不会阻塞升级。
      val discarded = mutableListOf<String>()
      SnapshotFs.deletePath(stage) { f, ex -> discarded += (f.name + " (" + ex.javaClass.simpleName + ")") }
      if (SnapshotFs.exists(stage)) {
        val orphan = File(filesDir, SnapshotTransaction.STAGE_ORPHAN_PREFIX + startedAt)
        val movedAside = try {
          SnapshotFs.move(stage, orphan); true
        } catch (t: Throwable) {
          Log.w(TAG, "snapshot refresh: could not move residue stage aside", t); false
        }
        if (!movedAside) {
          // 连改名都失败：如实报告并保留诊断，不再让后续每次启动都撞同一堵墙。
          Log.e(TAG, "snapshot refresh aborted: unusable staging residue at " + stage.absolutePath
            + " -> " + discarded.joinToString(", "))
          onStage("上次更新的残留目录无法清理，请清应用数据后重试")
          // D-1：这条 return false 同样是「只有布尔值」的静默失败支（旧实现只 onStage 一句文案，
          // 真因 = 哪些条目删不掉、哪些条目改名挪不开，全部只存在于 logcat）。
          lastRefreshFailure = SnapshotFsException(
            CODE_STAGE_RESIDUE, emptyList(),
            "上次更新的残留目录既删不掉也移不开（stage=" + stage.absolutePath + "，未删除项="
              + discarded.joinToString(", ") + "）；现有用户数据未改动，需清理应用数据后重试。",
          )
          lastRefreshFailureCode = CODE_STAGE_RESIDUE
          return false
        }
        Log.w(TAG, "snapshot refresh: residue stage moved aside to " + orphan.name
          + " -> " + discarded.joinToString(", "))
      }
      SnapshotFs.createDirectories(stage)
      // 0.14.7 / task-9：**摘要预检**必须在解码之前。理由见 [bundledAssetDigestProblem]：
      // 没有它时，资产字节损坏的唯一线索是解码器内部的 CorruptedInputException（真因在解码器里，
      // 输入本身对不上声明值这件事反而看不见）；有了它，boot-fail.log 直接给出 expected/actual/bytes。
      bundledAssetDigestProblem()?.let { (code, detail) ->
        Log.e(TAG, "snapshot refresh refused before decoding: " + code + " -> " + detail)
        onStage(detail)
        lastRefreshFailure = SnapshotFsException(code, emptyList(), detail)
        lastRefreshFailureCode = code
        SnapshotFs.deletePath(stage)
        return false
      }
      SnapshotTransaction.pruneOrphanUpdateArchives(filesDir)
      val preflightStageBytes = estimateBundledSnapshotExtractedBytes(stage)
      val preflightRequired = SnapshotTransaction.preExtractionRequiredBytes(preflightStageBytes, homeDir)
      insufficientSpaceReason(filesDir, preflightRequired)?.let { reason ->
        Log.e(TAG, "snapshot refresh refused before extracting: " + reason)
        onStage(reason)
        lastRefreshFailure = SnapshotTransaction.InsufficientSpaceException(preflightRequired, reason)
        lastRefreshFailureCode = REFUSAL_STORAGE_FULL
        SnapshotFs.deletePath(stage)
        return false
      }
      if (!SnapshotRefreshStage.extractAndValidate(
          stage,
          extract = { extractSnapshotTo(it, onProgress) },
          validate = ::stagedRuntimeComplete,
        )) {
        Log.e(TAG, "snapshot refresh: extraction failed or staged runtime incomplete; live runtime untouched")
        // 【0.14.7 / task-9 D-1】解压/校验以布尔值回报失败时，**真因必须有人写**。
        // 旧实现只在这里 return false：extractSnapshotTo 的 catch 只写了 Log.e（易失的 logcat），
        // 异常对象从未挂到 lastRefreshFailure ⇒ 调用方（EngineStartFlow:863-864）只能拿到 null
        // ⇒ boot-fail.log 落成 error=none(boolean-failure-path)、stack=none，排障者拿不到真因。
        // 现在由 extractSnapshotTo 负责把异常挂上（它同时覆盖「校验失败」这一支）。
        if (lastRefreshFailure == null) {
          val missing = RuntimeTree.missingEntries(
            root = File(stage, "usr"),
            profileDir = File(stage, "home/.dsh/profiles/web"),
            currentUser = currentAndroidUser(),
          )
          lastRefreshFailure = SnapshotFsException(
            SnapshotBundledAsset.CODE_STAGE_INCOMPLETE, emptyList(),
            "内嵌运行时快照解压完成但 staged 运行时缺件（missing=" + missing.joinToString(", ")
              + "）；本次未换树，现有用户数据未改动。",
          )
          lastRefreshFailureCode = SnapshotBundledAsset.CODE_STAGE_INCOMPLETE
        }
        return false
      }

      onStage(UiText.t(context, "正在恢复用户数据…", "Restoring your data…"))
      restoreLegacyUserData(File(homeDir, ".dsh"))
      // 0.13.5 W1a（issue #126 P1 的兜底诉求）：换树前留一份 settings.yaml 快照。
      // 事务化本身从不触碰用户数据，这份副本是「万一」时的取证/回滚来源——
      // 只保留最近 3 代，写失败仅告警（不阻断刷新）。
      snapshotSettingsBackup()
      val userDataNotes = SnapshotUserData.prepareStagedSnapshot(File(stage, "home/.dsh"), File(homeDir, ".dsh"))
      for (note in userDataNotes) LogCollector.log(TAG, "snapshot user-data policy: " + note)

      onStage(UiText.t(context, "正在完成运行时更新…", "Finishing the runtime update…"))
      // issue #271 ⑤：**事务自己**清理上一轮的失败残渣（不依赖 30 分钟年龄门槛）。
      // 上一轮已结束 ⇒ 它留下的 *.failed-* 确定不再被任何进行中事务引用；不清就会与本次事务
      // 争空间，形成「失败→残渣→空间紧→更易失败」的自我强化。
      val clearedResidue = SnapshotTransaction.clearFailedResidue(filesDir)
      if (clearedResidue.isNotEmpty()) {
        LogCollector.log(TAG, "failed snapshot residue cleared before swap: " + clearedResidue.joinToString(", "))
      }
      SnapshotTransaction.lastFailedResidueFailure?.let {
        Log.w(TAG, "failed snapshot residue could not be cleared: " + it)
      }
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.STAGED, fingerprint, startedAt),
      )
      // issue #963 第 3 步：**销毁点之前**再搬一次。
      //
      // 为什么 prelude 那次不够：冷启动顺序是 恢复 → 指纹判定 → refreshSnapshot（swap）→ startEngine
      // （prelude 在这里面）。装上新 APK 的那一次，usr 在 prelude 跑之前就已经被整树换掉了——
      // 只靠 prelude 会正好错过"升级即丢包"的那个现场。这里搬的是**还没有被换走**的 usr 用户包。
      migratePythonPackages("before-swap")
      // 软件源是 usr 树里的用户选择，而下面这次 swap 会**整体替换 usr**：
      // 必须在换树前记下意图，换树后重放，否则用户换的源会在每次升级时被抹回出厂值。
      val rememberedSource = SourceSettings.captureSelection(usrDir)
      val swapNotes = SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = usrDir,
        homeDir = homeDir,
        preservedNames = SnapshotUserData.preservedNames.toSet(),
        fingerprint = fingerprint,
        startedAt = startedAt,
        onEntry = { onStage(UiText.t(context, "正在更新 ", "Updating ") + it) },
        english = UiText.isEnglish(context),
        spaceCheck = { required -> insufficientSpaceReason(filesDir, required) },
        extractionBudget = SnapshotTransaction.ExtractionBudget(preflightStageBytes, preflightRequired),
      )
      // issue #963 第 3 步：**救援通道**。swap 之后旧 usr 在 .snapshot-previous/usr 里，
      // 但下面这轮 refresh 的 finish() 会把它删掉（且有寿命：下一次 swap 的 deletePathStrict
      // 也会清）。所以"上次更新已经丢掉的包"只能在这里、在 finish 之前捞回来。
      migratePythonPackages("after-swap-rescue")
      // #214：profiles 合并期间的工厂语义纠正逐条留档（升级现场可追溯，不只依赖 UI 文案）。
      for (note in swapNotes) LogCollector.log(TAG, "profile patch reconciled during swap: " + note)
      // 重放用户选的软件源（见 rememberedSource 处的说明）。失败不影响刷新结果。
      if (rememberedSource != null) {
        val replayed = SourceSettings.replaySelection(usrDir, rememberedSource)
        LogCollector.log(TAG, "source mirror replayed after snapshot refresh: " + rememberedSource + " ok=" + replayed)
      }
      // Commit point: the fingerprint is durable only after the swap completed.
      if (!liveRuntimeComplete()) {
        throw SnapshotFsException(SnapshotBundledAsset.CODE_STAGE_INCOMPLETE, listOf(usrDir),
          "运行时切换后完整性校验失败，正在恢复原件。")
      }
      writeFingerprint(fingerprint)
      committed = true
      SnapshotFs.deletePathStrict(File(filesDir, ONLINE_SNAPSHOT_NAME))
      SnapshotTransaction.finish(filesDir)
      Log.i(TAG, "snapshot refreshed (fingerprint " + fingerprint.take(12) + ")")
      return true
    } catch (t: Throwable) {
      Log.e(TAG, "snapshot refresh failed; rolling back", t)
      onStage(UiText.t(context, "运行时更新失败，正在回滚…", "Runtime update failed; rolling back…"))
      // 【0.14.1 升级路径 P0】把真因留存给 boot-fail.log。
      // 旧实现只 `return false`，调用方（EngineStartFlow）只能拿到一个布尔值 → boot-fail.log
      // 里 `error=none(boolean-failure-path)`、detail 只有「返回 false」。设备实测该形态下
      // 真因（`FileSystemException: ... Directory not empty` + 栈）**完全没有落盘**，排障者
      // 只能靠 logcat 反查——正是用户反馈一「App 启动失败时几乎不留任何诊断日志」的同形复发。
      lastRefreshFailure = t
      // issue #271 ④：把**失败归类**（错误码）挂出来，供 boot 侧给「可直接照做」的文案，
      // 而不是让用户看到一句无指向的「运行时更新失败」+ 90s 超时。
      // issue #921：解包根因，真因码一律保留；确实没有码时留 null 并标记「未归类」。
      val (realCode, unclassified) = refreshFailureState(t)
      lastRefreshFailureCode = realCode
      lastRefreshFailureUnclassified = unclassified
      try {
        val marker = SnapshotTransaction.readMarker(filesDir)
        when {
          // 上次事务尚未收敛，或指纹已提交：保留 journal，不能倒退或清掉他人的恢复源。
          !recoveryComplete || committed -> {
            if (marker != null) pendingRecoveryFailure = t.message ?: t.javaClass.simpleName
          }
          marker == null -> SnapshotFs.deletePath(stage)
          marker.phase == SnapshotTransaction.Phase.STAGED -> {
            applyRecovery(SnapshotTransaction.recover(filesDir, stage, usrDir, homeDir, ::liveRuntimeComplete))
          }
          marker.purpose == SnapshotTransaction.Purpose.FACTORY -> {
            val result = SnapshotTransaction.rollback(filesDir, stage, usrDir, homeDir, marker)
            if (result.ok) {
              SnapshotTransaction.clearMarker(filesDir)
            } else {
              applyRecovery(SnapshotTransaction.Recovery(SnapshotTransaction.Outcome.ROLLBACK_FAILED,
                failures = result.failures))
            }
          }
          else -> pendingRecoveryFailure = "unexpected snapshot journal"
        }
      } catch (rollbackError: Throwable) {
        pendingRecoveryFailure = rollbackError.message ?: rollbackError.javaClass.simpleName
        Log.e(TAG, "snapshot refresh rollback failed; recovery marker retained", rollbackError)
        t.addSuppressed(rollbackError)
      }
      return false
    } finally {
      endSnapshotTransaction()
    }
  }

  /**
   * 最近一次快照刷新失败的真因（0.14.1 升级路径 P0）。
   *
   * 为什么需要：`refreshSnapshot` 以布尔值回报成败，调用方拿不到异常 → `boot-fail.log` 的
   * `error=` 字段只能是 `none(boolean-failure-path)`。把真因挂在这里，调用方可原样落盘。
   * 只保留最近一次（诊断用途，不需要历史）；读取后不清空，便于多处消费。
   */
  @Volatile
  var lastRefreshFailure: Throwable? = null

  /**
   * 最近一次刷新失败的**稳定错误码**（issue #271 ④）。
   *
   * 为什么要有码而不只有异常：`SnapshotFsException.code` 是可归因的判据
   * （`snapshot-delete-residue` / `snapshot-move-blocked` / `snapshot-foreign-owner`），
   * boot 侧据此给不同文案；没有码时回落 `snapshot-refresh-failed`（表示真因未归类）。
   */
  @Volatile
  var lastRefreshFailureCode: String? = null

  /**
   * issue #921：本次刷新失败的**真因是否未归类**。
   *
   * 旧实现在 catch 里写 `?.code ?: "snapshot-refresh-failed"`，把两种不同的情况压成同一个字符串：
   *   1) 异常携带真因码、只是被包了一层（`IOException(cause = SnapshotFsException(...))`）→ **真码被丢掉**；
   *   2) 异常确实没有码 → 此时兜底才是对的。
   * 现在：真因码一律解包保留（见 [findSnapshotFsException]）；确实没有码时 `lastRefreshFailureCode` 保持 null，
   * 由本标记表达「未归类」，渲染层据此给出**不同**的文案（见 [refreshFailureLabel]）。
   */
  @Volatile var lastRefreshFailureUnclassified: Boolean = false   // #1008：写点在刷新线程 catch，读点在 UI 线程

  /**
   * 上一次 [refreshSnapshot] 的 false 是不是**被让行**（另一条快照事务在飞）而不是失败（0.14.8 P1）。
   *
   * 为什么必须与 [lastRefreshFailureCode] 分开：`snapshot-transaction-in-flight` 这个码本身
   * 需要保留（调用方据此给「正在解压，稍后自动继续」的文案），但它是**推迟**语义而不是失败语义——
   * 失败账本、失败终态文案都不得据此记账（定位报告 §2.5）。
   */
  @Volatile
  var lastRefreshDeferred: Boolean = false

  /**
   * 最近一次**拒绝启动**的可归因原因（issue #271 ④）：非空即表示上一次 `startEngine` 是被
   * 前置条件挡下的（而不是 spawn 失败），boot 侧据此能给出「不用再等 90s」的文案。
   */
  @Volatile
  var lastStartRefusal: String? = null

  /**
   * 上一次拒绝启动的**结构化原因码**（issue #309）。
   *
   * 为什么不能只靠 [lastStartRefusal] 的文案：调用方需要区分「live 运行时树残缺 ⇒ 删指纹重抽取
   * 才有出路」与「端口被外部占用 ⇒ 重抽取无用」。旧实现只有一句人读文案，调用方无法据此选择
   * 恢复动作，于是拒启路径既不 spawn（闸门 A）也读不到 engine.log（闸门 B 的判据）——两道闸门
   * 互锁，自动路径为零。
   */
  @Volatile
  var lastStartRefusalCode: String? = null

  /** Drift warnings captured from `PluginMounts.ensureHardBundlesSelected` during the latest `startEngine()`. */
  @Volatile
  var lastHardBundleDriftWarnings: List<String> = emptyList()

  /**
   * 最后一次「live 树残缺」拒启的**逐项取证**（issue #309）。
   *
   * 为什么拒启时就要取证：恢复动作是「删指纹 + 全量重抽取」，而重抽取会**覆盖现场**。
   * 旧实现既没有恢复动作、也没有取证，issue 报障者只能靠人回忆「我删过 usr/lib 里的符号链接」。
   * 现在把「缺了哪几项、路径是什么、mtime/大小」在**删指纹之前**落进 boot-fail.log；
   * 若一个确认项都缺（只有 REQUIRED_LIBS 这类置信度低的判据命中），则按 issue #309 的反向告诫
   * **不触发重抽取**——见 EngineStartFlow.maybeRecoverFromIncompleteLiveRuntime。
   */
  @Volatile
  var lastStartRefusalEvidence: String? = null

  /**
   * 上一次「live 树残缺」拒启中的**确诊缺失项**（[RuntimeTree.START_RECOVERY_CONFIRMED_ENTRIES]）。
   *
   * 与 [lastStartRefusalEvidence] 的分工：evidence 是给人看的现场全文（含低置信度条目），
   * 本字段是**判据**——只有它非空才允许花掉那次全量重抽取。分成两个字段而不是让调用方解析文本，
   * 是为了让「恢复条件」是一个可直读的值，而不是一段需要正则的字符串。
   */
  @Volatile
  var lastStartRefusalConfirmed: List<String> = emptyList()

  /**
   * 把「live 树已被外部改坏」显式告诉新鲜度判据：删掉指纹。
   *
   * 为什么是删文件而不是加一个状态位：[snapshotFresh] 的既有语义就是「node 在 + 指纹一致」，
   * 删指纹即令其为假，冷启动路径 `if (!snapshotFresh()) refreshSnapshot(...)` 随即走完整重抽取，
   * 不需要新增第三个判据分支、也不会与降级闸门产生新的组合面。
   *
   * @return 真 = 现在确实不 fresh（删掉了或本就不在）；假 = 文件在且删不掉——此时调用方
   *   **不得**声称「已安排重抽取」，因为下次冷启动仍会在 [snapshotFresh] 处早退。
   */
  fun invalidateSnapshotFreshness(): Boolean {
    // 独立评审：删除必须让开正在进行的刷新。`refreshSnapshotInternal` 会在提交点重写指纹
    // （`writeFingerprint`），若在它进行中把指纹删掉，会出现「删了又被写回」而预算已花——
    // 恢复动作静默失效。与 `startEngine` 的旁路闸门同源：刷新期间不碰运行时面。
    // 返回 false 让调用方走「如实写 blocked 文案 + 退回预算」那条路，而不是假装成功。
    if (EngineManager.snapshotRefreshing.get()) {
      Log.w(TAG, "snapshot fingerprint invalidation deferred: a snapshot refresh is in progress")
      return false
    }
    val fp = File(context.filesDir, ".snapshot-fingerprint")
    if (!fp.exists()) return true
    val deleted = try {
      fp.delete()
    } catch (t: Throwable) {
      Log.w(TAG, "could not delete snapshot fingerprint", t)
      false
    }
    if (!deleted) {
      Log.e(TAG, "snapshot fingerprint could not be deleted; next start may still take the fresh early-exit")
    }
    return deleted
  }

  /**
   * issue #309：闸门 A 拒启时的**逐项取证**（纯字符串，不改树、不做恢复）。
   *
   * 为什么必须在拒启的那一刻做：唯一的恢复动作是「删指纹 + 全量重抽取」，而重抽取会覆盖现场。
   * 取证写在 boot-fail.log 里，事后能回答「当时缺的是哪几项、路径、大小、mtime」——
   * issue 报障者的触发源正是外部对 live 树的改动，没有这条就只剩「我猜我删过什么」。
   *
   * 输出三段，用 ` | ` 连接（boot-fail.log 与 logcat 都是单行消费，不得换行）：
   *   ① `missing=...` 逐项缺失（缺失项的输出形态由 [RuntimeTree.missingEntries] 决定）；
   *   ② `confirmed=...` 其中**确诊**项（[RuntimeTree.START_RECOVERY_CONFIRMED_ENTRIES]，决定能否恢复）；
   *   ③ `probe=...` 每项的存在性/大小/mtime（含未缺失项，用于区分「被删」与「从未有过」）。
   *
   * 只读，且**不重算判据**：`missing`/`confirmed` 由调用方（闸门 A）算好后传进来，
   * 保证「记进日志的缺失项」与「决定要不要恢复的缺失项」来自同一次探测（否则两者可能不一致）。
   * 绝不在这里删指纹——那是 EngineStartFlow.maybeRecoverFromIncompleteLiveRuntime 的职责，
   * 它还要先过预算与证据分级两道闸门。
   *
   * @param missing [RuntimeTree.missingEntries] 的结果。
   * @param confirmed [RuntimeTree.confirmedDamage] 的结果。
   */
  private fun liveRuntimeEvidence(missing: List<String>, confirmed: List<String>): String {
    val probes = (RuntimeTree.BASE_ENTRIES.map { it to File(usrDir, it) } +
      listOf("home/.dsh/profiles/web" to File(homeDir, ".dsh/profiles/web")) +
      RuntimeTree.REQUIRED_LIBS.map { "lib/" + it to File(File(usrDir, "lib"), it) })
      .joinToString(", ") { (name, file) -> name + "=" + RuntimeTree.describeEntry(file) }
    return "missing=" + (missing.ifEmpty { listOf("(none)") }).joinToString(", ") +
      " | confirmed=" + (confirmed.ifEmpty { listOf("(none)") }).joinToString(", ") +
      " | probe=" + probes
  }

  /**
   * 最近一次「启动恢复未收敛」的明细（D-3：回滚失败时 marker 保留，下次启动重试）。
   * 非空即表示**当前这棵树可能不完整**——启动自检与诊断面据此如实上报，而不是当作正常启动。
   */
  var pendingRecoveryFailure: String? = null
    private set

  internal fun snapshotRecoveryBlocksRuntime(): Boolean {
    val marker = SnapshotTransaction.readMarker(context.filesDir)
    if (SnapshotRecoveryNotice.blocksRuntimeStart(pendingRecoveryFailure, marker != null)) return true
    return SnapshotTransaction.blocksRuntimeStart(marker, onlineUpdateActive.get(),
      File(context.filesDir, ".update-pending").isFile)
  }

  /**
   * issue #963 第 3 步：把用户 Python 包从"会被 usr 整树替换带走"的位置搬进
   * `<files>/python-packages/lib/python3.X/site-packages`。
   *
   * **幂等**：搬完源就空了，重跑是三次 `listFiles`。**可中断**：逐个顶层条目 rename，
   * 中断后要么在源、要么在目标，不会两处都没有。**不覆盖**：目标已有同名条目时记冲突、留在原地。
   *
   * **从不抛**：搬迁失败只是"这次没搬成"，下一次启动会重试；让它抛会把一次数据整理
   * 放大成启动失败，那是比丢包更坏的结果（用户连引擎都起不来）。
   *
   * @param trigger 触发点标签（进日志，用来区分 prelude / 销毁点前 / 启动恢复）。
   */
  internal fun migratePythonPackages(trigger: String) {
    val result = try {
      PythonPackages.migrate(context.filesDir, usrDir, homeDir)
    } catch (t: Throwable) {
      Log.w(TAG, "python package migration failed (" + trigger + ")", t)
      LogCollector.log(TAG, "python package migration failed (" + trigger + "): " + t.javaClass.simpleName)
      return
    }
    if (!result.touched) return
    val detail = "moved=" + result.moved.joinToString(",") +
      " conflicts=" + result.conflicts.joinToString(",") +
      " failures=" + result.failures.joinToString(",")
    LogCollector.log(TAG, "python packages migrated (" + trigger + "): " + detail)
    if (result.failures.isNotEmpty()) {
      Log.w(TAG, "python package migration incomplete (" + trigger + "): " + detail)
    }
  }

  /**
   * Resolves a transaction interrupted by a kill, an OEM cleaner or a low-memory restart.
   * Cheap when nothing is pending (one stat) and safe to call on every start.
   *
   * review C13：整个函数体由 CAS 保护（旧实现 check-then-set 可被并发重入——两个线程同时
   * 读到 null marker 后各自 delete stage，或与 refresh 交错时同时操作 stage/previous）。
   */
  internal fun recoverInterruptedRefresh(): StartupRecovery {
    if (!beginSnapshotTransaction()) {
      // Only the online owner's already-swapped trial may run with a journal.
      return if (onlineUpdateActive.get() && !snapshotRecoveryBlocksRuntime()) StartupRecovery.READY
      else StartupRecovery.BUSY
    }
    try {
      recoverSnapshotUnderGuard()
      // Classify our own journal before releasing admission to the next transaction.
      return if (snapshotRecoveryBlocksRuntime()) StartupRecovery.BLOCKED else StartupRecovery.READY
    } finally {
      endSnapshotTransaction()
    }
  }

  private fun recoverSnapshotUnderGuard() {
    val filesDir = context.filesDir
    try {
      val marker = SnapshotTransaction.readMarker(filesDir)
      if (onlineUpdateActive.get()) return
      // 未结事务保留原树等待恢复。旧 usr 回收前另有按 Python 次版本保留冲突包的兜底。
      if (marker == null) {
        migratePythonPackages("startup-recovery")
        // No marker: only a stale stage directory can survive (a rollback that was
        // interrupted before it deleted the stage).
        //
        // 0.14.1 块K ②（反馈二「幂等收敛」）：marker 缺席 + 残渣在场 = finish() 没跑完
        // （用户实测：0.14.0 覆盖安装留下 SWAPPED 半程事务 + 920 MB previous + 176 MB stage）。
        // 此处**只在快照已激活**时回收——那是「live 已是工厂新树、previous 只是被置换下去的旧副本」
        // 的唯一安全条件；半程事务的 previous 是回滚源，绝不能被这一路径删。
        if (SnapshotTransaction.hasResidue(filesDir) && snapshotFresh()) {
          val reclaimed = SnapshotTransaction.reclaimResidue(filesDir)
          if (reclaimed.isNotEmpty()) {
            Log.w(TAG, "snapshot residue reclaimed on start (no pending transaction): " + reclaimed.joinToString(", "))
            LogCollector.log(TAG, "snapshot residue reclaimed: " + reclaimed.joinToString(", "))
          }
        } else {
          SnapshotFs.deletePath(SnapshotTransaction.stageRoot(filesDir))
        }
        return
      }
      // A rollback can replace the live tree too. Never infer stop authority from a port.
      if (trackedChildAlive() || EngineProbe.portReachable()) return
      applyRecovery(
        SnapshotTransaction.recover(filesDir, SnapshotTransaction.stageRoot(filesDir), usrDir, homeDir, ::liveRuntimeComplete),
      )
    } catch (t: Throwable) {
      // 文案必须与事实一致（0.14.1 块K ②）：finish() 现在用 try/finally 保证 marker 先被清，
      // 因此**本 catch 不能再无条件断言「marker retained」**——清理抛错时 marker 其实已清，
      // 照旧打印会把「残渣没扫完」误报成「事务未收敛」，正是反馈一里「日志与事实不符」的同类形态。
      val markerStillThere = SnapshotTransaction.readMarker(filesDir) != null
      if (markerStillThere) {
        pendingRecoveryFailure = t.message ?: t.javaClass.simpleName
        Log.e(TAG, "snapshot transaction recovery failed; marker retained", t)
      } else {
        Log.e(TAG, "snapshot transaction recovery failed after the marker was cleared "
          + "(residue reclaim is retried on the next start)", t)
      }
      // 恢复失败但事务已收敛：顺手回收残渣，避免 920 MB previous 长期占地（反馈二）。
      if (!markerStillThere && snapshotFresh()) {
        val reclaimed = SnapshotTransaction.reclaimResidue(filesDir)
        if (reclaimed.isNotEmpty()) {
          LogCollector.log(TAG, "snapshot residue reclaimed after recovery failure: " + reclaimed.joinToString(", "))
        }
      }
    }
  }

  private fun beginSnapshotTransaction(): Boolean = synchronized(EngineManager.transactionStateLock) {
    !STARTING.get() && SnapshotTransaction.canBeginFactoryTransaction(snapshotRefreshing.get(), onlineUpdateActive.get()) &&
      snapshotRefreshing.compareAndSet(false, true)
  }

  private fun endSnapshotTransaction() = synchronized(EngineManager.transactionStateLock) {
    snapshotRefreshing.set(false)
  }

  internal fun beginOnlineUpdateTransaction(): Boolean = synchronized(EngineManager.transactionStateLock) {
    !STARTING.get() && SnapshotTransaction.canBeginOnlineTransaction(
      factoryBusy = snapshotRefreshing.get(),
      onlineBusy = onlineUpdateActive.get(),
      markerPresent = SnapshotTransaction.readMarker(context.filesDir) != null,
      previousRuntimePresent = SnapshotFs.exists(SnapshotTransaction.previousRoot(context.filesDir)),
      stageResiduePresent = SnapshotFs.exists(SnapshotTransaction.stageRoot(context.filesDir)),
    ) &&
      onlineUpdateActive.compareAndSet(false, true)
  }

  private fun applyRecovery(recovery: SnapshotTransaction.Recovery) {
    // 收敛即复位守卫：除 ROLLBACK_FAILED（仍未收敛，必须保留供上报）外，其余结局都算收敛。
    // 放在 when 之前而不是塞进各分支，是为了**不改动既有分支结构**（各分支的日志与副作用保持原样）。
    if (SnapshotRecoveryNotice.recoveryConverged(recovery.outcome == SnapshotTransaction.Outcome.ROLLBACK_FAILED)) {
      clearStaleRecoveryFailure()
    }
    when (recovery.outcome) {
      SnapshotTransaction.Outcome.NONE -> return
      SnapshotTransaction.Outcome.DISCARDED_STAGE -> {
        Log.w(TAG, "interrupted refresh discarded (staged runtime was never activated)")
      }
      SnapshotTransaction.Outcome.ROLLED_BACK -> {
        if (recovery.fingerprintToRestore != null) onlineUpdateActive.set(false)
        Log.w(TAG, "interrupted refresh rolled back to the previous factory runtime")
      }
      SnapshotTransaction.Outcome.ROLLED_FORWARD -> {
        val fingerprint = recovery.fingerprintToCommit
        if (!fingerprint.isNullOrEmpty()) writeFingerprint(fingerprint)
        if (recovery.onlineUpdateCommit && !fingerprint.isNullOrEmpty()) {
          writeOnlineSnapshotIdentity(bundledFingerprint(), fingerprint)
          File(context.filesDir, ".update-pending").delete()
          File(context.filesDir, ".update-pending-at").delete()
        }
        if (!recovery.onlineUpdateCommit) SnapshotFs.deletePathStrict(File(context.filesDir, ONLINE_SNAPSHOT_NAME))
        SnapshotTransaction.finish(context.filesDir)
        if (recovery.onlineUpdateCommit) onlineUpdateActive.set(false)
        Log.w(TAG, "interrupted refresh completed (runtime was already activated)")
      }
      // 【D-3 / 审查 §7.7.5】回滚未完整落地：marker **已保留**（下次启动先重试），
      // 并把失败条目写进诊断面——用户实报的「插件注册了但不真实可用」正是「半成品树被当成
      // 已恢复长期使用」的下游症状（§7.7），所以这条必须可归因，不能只留一行 logcat。
      SnapshotTransaction.Outcome.ROLLBACK_FAILED -> {
        val detail = recovery.failures.joinToString(", ")
        Log.e(TAG, "interrupted refresh rollback incomplete; recovery marker retained: " + detail)
        LogCollector.log(TAG, "snapshot recovery incomplete (retry on next start): " + detail)
        pendingRecoveryFailure = detail
      }
    }
  }

  /**
   * 0.14.2-fx-2（lead 指出的既有缺陷）：恢复**收敛即复位** `pendingRecoveryFailure`。
   *
   * 缺陷形态：`pendingRecoveryFailure` 原先全仓只有一处赋值（ROLLBACK_FAILED）、**从不清空** ⇒
   * 一旦历史上拒绝过一次，之后每次启动（含事务早已收敛的新启动）都会重新命中这条陈旧明细：
   * 诊断面被污染（排障者以为当前树还没收敛），新加的「恢复期拒绝」提示还会退化成**常驻假告警**。
   *
   * 只保留 ROLLBACK_FAILED（真未收敛、仍需上报），其余结局一律视为已收敛。
   */
  private fun clearStaleRecoveryFailure() {
    if (pendingRecoveryFailure != null) {
      Log.i(TAG, "snapshot recovery converged; clearing stale pendingRecoveryFailure")
      pendingRecoveryFailure = null
    }
  }

  /**
   * 交换前空间断言（审查 §7.2-F-4 / B12）：把 StatFs 事实翻译成**可直接照做**的文案。
   *
   * 为什么必须有它：`refreshSnapshot`/`swap` 全程没有任何空间前置检查，空间不足时解压/合并
   * 中途 ENOSPC → 报「运行时更新失败」，用户与维护者都看不出真因（§7.2 的 F-7 形态）。
   * 这也是唯一一条「重启未必好、且会重复失败」的机制。
   * @return 拒绝文案；null = 空间充足。
   */
  private fun insufficientSpaceReason(filesDir: File, requiredBytes: Long): String? {
    return try {
      val stat = android.os.StatFs(filesDir.absolutePath)
      val free = stat.availableBytes
      if (free >= requiredBytes) return null
      val needMb = 1L + (requiredBytes - 1L) / (1024L * 1024L)
      val freeMb = free / (1024 * 1024)
      UiText.t(context,
        "存储空间不足。运行时更新需要 ${needMb} MiB 可用空间，当前只有 ${freeMb} MiB。请释放空间后重试，保留本应用的数据。",
        "Low storage. The runtime update needs ${needMb} MiB free and ${freeMb} MiB is available. Free up space and retry. Keep this app’s data.",
      )
    } catch (t: Throwable) {
      // 拿不到 StatFs 事实（异常挂载等）：不因测量失败而阻断更新，但留日志以便事后归因。
      Log.w(TAG, "snapshot space precheck unavailable", t)
      null
    }
  }

  private fun liveFingerprint(): String = try {
    fingerprintFile().takeIf { it.exists() }?.readText()?.trim() ?: ""
  } catch (_: Throwable) {
    ""
  }

  /** The fingerprint is the transaction commit point, so it is written atomically. */
  private fun writeFingerprint(fingerprint: String) {
    // #685 / #713: 指纹是快照事务的提交点。旧实现在发布失败后还要 target.writeText(...)
    // 直写一次 —— 那一步会截断旧指纹（发布失败反而拿走了恢复点）。改走
    // AtomicFileReplace.writeText: 先写完整临时文件，发布不成功就抛错且不碰目标，
    // 让快照事务走既有回滚路径。
    AtomicFileReplace.writeText(fingerprintFile(), fingerprint)
  }

  private fun writeOnlineSnapshotIdentity(base: String, archive: String) {
    val target = File(context.filesDir, ONLINE_SNAPSHOT_NAME)
    // #1057：身份文件是快照来源的真源，旧实现是固定名 .tmp + 无 fsync 的 move。
    AtomicFileReplace.writeText(target, "base=" + base + "\narchive=" + archive + "\n")
  }

  private fun commitOnlineUpdateIfPending(): Boolean {
    val markerFile = SnapshotTransaction.markerFile(context.filesDir)
    val marker = SnapshotTransaction.readMarker(context.filesDir) ?: return false
    if (marker.purpose != SnapshotTransaction.Purpose.ONLINE_UPDATE || marker.phase != SnapshotTransaction.Phase.SWAPPED) return false
    SnapshotTransaction.writeMarker(context.filesDir, marker.copy(phase = SnapshotTransaction.Phase.ONLINE_COMMITTED))
    applyRecovery(SnapshotTransaction.recover(context.filesDir, SnapshotTransaction.stageRoot(context.filesDir), usrDir, homeDir, ::liveRuntimeComplete))
    return !SnapshotFs.exists(markerFile)
  }

  /**
   * A stage that lacks the engine entry points **or its runtime libraries** must never be activated.
   *
   * task-79（Bug A）：旧实现只查 3 项 ⇒ `usr/lib` 动态库全缺也判「完整」⇒ 引擎被反复拉起、
   * 每次都在链接期 CANNOT LINK 而死。现把动态库面并入判据（只加合取项），并**逐项打印缺失名**
   * （旧日志只报 3 个布尔，排障者看不出缺的是哪个库，这本身是排障缺口）。
   */
  /**
   * 当前进程所在的 Android 用户号（issue #1234）。
   *
   * 为什么必须显式取而不是让判据从路径反推：真机上这棵树的路径可能正写成 `/data/data/<pkg>`
   * （user 0 的软链拼写），而进程其实跑在 user 10——从路径反推会得到 0，跨用户守卫就永远不触发。
   * 取不到时退回 0（= 历史单用户口径，不放大失败面）。
   */
  private fun currentAndroidUser(): Int = try {
    PrefixRelocation.currentUserFromUid(android.os.Process.myUid())
  } catch (_: Throwable) {
    0
  }

  private fun stagedRuntimeComplete(stage: File): Boolean {
    val missing = RuntimeTree.missingEntries(
      root = File(stage, "usr"),
      profileDir = File(stage, "home/.dsh/profiles/web"),
      currentUser = currentAndroidUser(),
    )
    if (missing.isNotEmpty()) Log.e(TAG, "staged runtime incomplete: missing=" + missing.joinToString(", "))
    return missing.isEmpty()
  }

  /**
   * 0.14.1 D2：**live 树**的完整性判据（与 [stagedRuntimeComplete] 同口径，只是根不同）。
   *
   * 它决定「刷新连续失败时能不能降级启动」——live 不完整时放开拦截等于拉起一棵缺件的运行时，
   * 会以「引擎能起但插件缺」的形态静默劣化。issue 现场的真正特征是 live 完整、缺的只是提交文件。
   */
  fun liveRuntimeComplete(): Boolean {
    val missing = RuntimeTree.missingEntries(
      root = usrDir,
      profileDir = File(homeDir, ".dsh/profiles/web"),
      currentUser = currentAndroidUser(),
    )
    // 逐项打印：真机现场只有「3 个布尔」时，排障者无从知道缺的是 libz.so.1 还是别的。
    if (missing.isNotEmpty()) Log.e(TAG, "live runtime incomplete: missing=" + missing.joinToString(", "))
    return missing.isEmpty()
  }

  /**
   * task-79（Bug A）：读取「运行时树损坏」标记的时间戳（无标记返回 null）。
   *
   * 标记由 EngineStartFlow 在判定动态链接失败时写入、由启动成功路径清除。
   * 这里是它**唯一的读取方**（诊断包 info.txt 的 `runtime_tree_damage` 行）——
   * 没有读取方的话它就是死账本：事后既无法证明它被写过，也进不了诊断包。
   *
   * @returns 标记内的时间戳文本；无标记或不可读时 null。
   */
  private fun runtimeTreeDamageMarker(context: Context): String? = try {
    val f = File(context.filesDir, RuntimeTree.DAMAGE_MARKER)
    if (f.isFile) f.readText().trim().takeIf { it.isNotEmpty() } else null
  } catch (_: Throwable) {
    null
  }

  /** 刷新失败账本（单行 `<fingerprint>\t<N>`；成功即删）。 */
  private fun refreshLedgerFile(): File = File(context.filesDir, ".snapshot-refresh-failures")

  private fun readRefreshLedger(): String? = try {
    refreshLedgerFile().takeIf { it.exists() }?.readText()
  } catch (t: Throwable) {
    Log.w(TAG, "could not read snapshot refresh ledger", t)
    null
  }

  /**
   * 是否应当跳过自动刷新、以现有运行时启动（0.14.1 D2）。判据全在 [SnapshotRefreshPolicy]：
   * live 完整 + 账本存在 + 指纹一致 + 连续失败达阈。任一不满足即返回 false（维持现状拦截）。
   */
  fun shouldDegradeRefresh(): Boolean = bundledSnapshotFingerprint.fingerprint != null && SnapshotRefreshPolicy.shouldDegrade(
    raw = readRefreshLedger(),
    fingerprint = bundledFingerprint(),
    liveComplete = liveRuntimeComplete(),
  )

  /**
   * 清空刷新失败账本。**手动重试路径必须调用它**——用户显式点「重试」就是要求「再试一次刷新」，
   * 若不清账，降级闸门会让他永远拿不到那次刷新（引导页按钮就成了摆设）。
   * 与 `EngineStartFlow.engineRetryCount = 0` 是同一件事的两个面：一个管进程内的引擎启动重试，
   * 一个管跨进程的快照刷新重试。
   */
  fun clearRefreshLedger() {
    try {
      SnapshotFs.deletePath(refreshLedgerFile())
    } catch (t: Throwable) {
      Log.w(TAG, "could not clear snapshot refresh ledger", t)
    }
  }

  /**
   * One-time migration for a `.dsh-backup` left by a pre-transaction refresh (<= 0.13.2).
   * Additive: the backup can only add missing entries, never roll back newer data.
   */
  private fun restoreLegacyUserData(dsh: File) {
    val backup = File(context.filesDir, ".dsh-backup")
    if (!SnapshotFs.exists(backup)) return
    try {
      val result = SnapshotUserData.restoreLegacyBackup(backup, dsh) { link ->
        Log.w(TAG, "legacy user-data restore skipped broken symbolic link: " + link.absolutePath)
      }
      Log.w(
        TAG,
        "legacy user-data backup restored (copied=" + result.copiedEntries +
          " kept=" + result.skippedExisting + " broken=" + result.skippedBrokenLinks + ")",
      )
      SnapshotFs.deletePath(backup)
    } catch (t: Throwable) {
      // Keep the backup for the next attempt; a failed migration must not block the refresh.
      Log.e(TAG, "legacy user-data restore failed; backup retained at " + backup.absolutePath, t)
    }
  }

  /**
   * 换树前把活动配置（迁移后为 web profile patch）复制到 `files/.snapshot-settings-backup/`（保留最近 3 代）。
   *
   * 事务化刷新本身从不移动/覆盖用户数据（[SnapshotTransaction] 跳过 preservedNames），
   * 这份副本回应 issue #126 P1 的诉求：升级出意外时至少有一份「升级前」的配置可取证/回滚。
   * 写入失败只告警——备份不是刷新的前置条件。
   */
  private fun snapshotSettingsBackup() {
    val source = SnapshotUserData.configurationDocument(File(homeDir, ".dsh"))
    if (!source.isFile) return
    try {
      val dir = File(context.filesDir, ".snapshot-settings-backup")
      SnapshotFs.createDirectories(dir)
      val stamp = java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US).format(java.util.Date())
      val target = File(dir, "settings-$stamp-" + source.name)
      source.copyTo(target, overwrite = true)
      // 只保留最近 3 代（按文件名时间戳排序，删旧留新）
      val all = dir.listFiles { f -> f.isFile && f.name.startsWith("settings-") }?.sortedBy { it.name } ?: emptyList()
      for (stale in all.dropLast(3)) SnapshotFs.deletePath(stale)
      Log.i(TAG, "settings backup written: " + target.name + " (kept " + minOf(all.size, 3) + ")")
    } catch (t: Throwable) {
      Log.w(TAG, "settings backup failed (non-fatal)", t)
    }
  }

  /** Process-level start guard (MainActivity and EngineService each construct their own EngineManager;
   *  instance fields are invisible across them — the double-start race needs companion-level CAS). */
  private val starting: Boolean
    get() = STARTING.get()

  /**
   * Extract the bundled snapshot archive into [stage]. The live tree is never a
   * destination: extraction is only ever performed inside the transaction stage.
   *
   * 【0.14.7 / task-9 D-1 + D-2】**真因必须挂到 [lastRefreshFailure]**：旧实现在 catch 里只写
   * `Log.e`（只进易失的 logcat），随后 `return false` —— 调用方（EngineStartFlow 的失败分支）
   * 只能拿到布尔值，于是 boot-fail.log 落成 `error=none(boolean-failure-path)`、`stack=none`。
   * 真机现场那条 `org.tukaani.xz.CorruptedInputException: Compressed data is corrupt` 因此**零落盘**，
   * 排障只能靠 logcat 反查。现在异常对象与稳定错误码都挂在这里，由既有链路一路写进 boot-fail.log。
   *
   * @param onProgress bytesDone, bytesTotal.
   * @returns true on success.
   */
  private fun estimateBundledSnapshotExtractedBytes(stage: File): Long {
    val assetFd = try {
      context.assets.openFd(BUNDLED_SNAPSHOT_ASSET).use { fd -> fd.startOffset to fd.length }
    } catch (_: Throwable) {
      null
    }
    val offset = assetFd?.first ?: 0L
    val compressed = assetFd?.second ?: 0L
    val exact = if (offset > 0L && compressed > 0L) {
      SnapshotExtractor.uncompressedSizeOrNull(
        SnapshotExtractor.ApkAssetSource(context.packageCodePath, offset, compressed),
      )
    } else null
    val legacyFloor = exact ?: if (compressed > 0L) maxOf(compressed * 5L, 256L * 1024L * 1024L) else 0L
    val allocated = try {
      val block = android.os.StatFs(stage.absolutePath).blockSizeLong
      val inventory = context.assets.open(PluginMounts.HARD_ASSET).use { asset ->
        SnapshotTransaction.readAllocationManifest(asset)
      }
      SnapshotTransaction.bundledAllocationBytes(inventory, bundledFingerprint(), block) {
        measureSnapshotFileOverhead(stage, block)
      }
    } catch (e: Exception) {
      Log.w(TAG, "snapshot allocation inventory unavailable", e)
      null
    }
    return maxOf(legacyFloor, allocated ?: 0L)
  }

  // Some /data filesystems charge one extra block to nearly every app-owned
  // file. Use one private block on the staging filesystem, unlink it before
  // writing, and retain the inventory estimate if the probe is unavailable.
  private fun measureSnapshotFileOverhead(stage: File, block: Long): Long {
    return try {
      val probe = File(stage, ".allocation-probe")
      val flags = OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL or OsConstants.O_CLOEXEC
      val fd = Os.open(probe.absolutePath, flags, OsConstants.S_IRUSR or OsConstants.S_IWUSR)
      try {
        Files.delete(probe.toPath())
        val bytes = ByteArray(block.toInt())
        if (Os.write(fd, bytes, 0, bytes.size) != bytes.size) return 0L
        Os.fsync(fd)
        Os.fstat(fd).st_blocks * 512L - block
      } finally {
        Os.close(fd)
      }
    } catch (e: Exception) {
      Log.w(TAG, "snapshot block overhead unavailable", e)
      0L
    }
  }

  private fun extractSnapshotTo(stage: File, onProgress: (Long, Long) -> Unit): Boolean {
    // D-2（0.14.7 / task-9）：取 fd.length 用的 AssetFileDescriptor **必须关闭**。
    // 旧实现 `val fd = context.assets.openFd(...)` 从不 close —— 真机 logcat 里那句
    // "A resource failed to call close." 就是它。AssetFileDescriptor 持有真实的 ParcelFileDescriptor，
    // 而这条路径在「每次启动都失败、每次重试」的形态下会被反复走到（真机正是这种形态），
    // 泄漏是**按启动次数累积**的。用 use{} 保证异常路径同样关闭；长度先取出来再进解压。
    //
    // 【并行解码（2026-11-06）】这里同时取出 STORED 条目的**绝对偏移**：assets 里的
    // snapshot.tar.xz 是 `noCompress += "xz"` 的 STORED 条目（build.gradle.kts:44-47），
    // 因此 startOffset 就是它在 base.apk 里的真实文件偏移。设备实测（emulator-5554）：
    // 从 startOffset 直接读出的字节流与 assets.open() 读出的 SHA-256 完全相同
    // （c035123ad666283f1e0d0273c66d6770e440177fa884afe39801ecea2db83a12），
    // 且尾部 8 字节也与条目尾一致 —— 故可交给按块并行解码器做随机访问，
    // **不需要**先把 168 MB 拷到 files/（那会多占一次磁盘与 3-5 秒）。
    // 取不到 fd（少数 ROM 把 APK 重打包成 deflate）时如实回落顺序流，不猜。
    // 一次 openFd 取长度 + 偏移（两个都是常量），**用完立即关闭**。
    val assetFd = try {
      context.assets.openFd(BUNDLED_SNAPSHOT_ASSET).use { fd -> fd.startOffset to fd.length }
    } catch (t: Throwable) {
      // 取不到不是致命：长度只用于进度显示（0 = 未知）；偏移拿不到就退回顺序流解码。
      // 摘要预检已单独归类「资产不可读」，此处不重复判。
      Log.w(TAG, "could not open bundled snapshot asset descriptor; parallel decode unavailable", t)
      null
    }
    val assetLength = assetFd?.second ?: 0L
    return try {
      // 性能审计 #6：快照解压分段。只在「快照不新鲜」时执行（首装/覆盖安装），
      // 因此这条记录出现即代表本次启动走了全量解压路径，不与日常冷启动混淆。
      val extractStartMs = android.os.SystemClock.elapsedRealtime()
      val plan = SnapshotExtractor.ParallelPlan.production()
      // 偏移可用才启用并行：offset 是 APK 内该条目的绝对文件偏移（STORED 条目才有）。
      val seekable = assetFd?.let { (offset, length) ->
        if (offset <= 0L || length <= 0L) null
        else SnapshotExtractor.ApkAssetSource(context.packageCodePath, offset, length)
      }
      val result = if (seekable != null) {
        SnapshotExtractor.extractBundled(seekable, assetLength, stage, onProgress, runtimeRoot = context.filesDir, plan = plan)
      } else {
        context.assets.open(BUNDLED_SNAPSHOT_ASSET).use { input ->
          SnapshotExtractor.ExtractResult(
            SnapshotExtractor.extract(input, assetLength, stage, onProgress, runtimeRoot = context.filesDir),
            SnapshotExtractor.ExtractResult.MODE_SEQUENTIAL,
            1,
          )
        }
      }
      if (result.mode == SnapshotExtractor.ExtractResult.MODE_FALLBACK) {
        // 并行解码失败后回落单线程：解压**成功了**，但「并行没生效」这件事必须留痕，
        // 否则设备侧永远看不出并行路径是死是活（默认关的开发者日志不可依赖）。
        LogCollector.writeBootDiag(
          context,
          "snapshot-parallel-decode-fallback",
          "mode=fallback threads=" + plan.threads + " uncompressedBytes=" + result.bytes,
        )
      }
      BootPhaseTrace.mark(
        context,
        BootPhaseTrace.SNAPSHOT_EXTRACT,
        "ms=" + (android.os.SystemClock.elapsedRealtime() - extractStartMs) +
          " compressedBytes=" + assetLength +
          " uncompressedBytes=" + result.bytes +
          " decodeMode=" + result.mode +
          " decodeThreads=" + result.threads,
      )
      true
    } catch (t: Throwable) {
      Log.e(TAG, "snapshot extract failed", t)
      // D-1 的落点：异常 + 归类码。`extract` 抛出的若是解码器异常，类名与栈原样保留在 cause 链上。
      lastRefreshFailure = t
      // issue #921：同 :393 的口径 —— 真因码保留，无码则 null + 未归类标记。
      val (code, unclassified) = refreshFailureState(t)
      lastRefreshFailureCode = code ?: CODE_EXTRACT_FAILED
      lastRefreshFailureUnclassified = unclassified
      false
    }
  }

  /**
   * Ensure the private DSH_HOME data layout is ready (idempotent, called from a background thread).
   *
   * Since v0.10.5 all runtime data lives in private app data; Documents/dshdata stays only as the
   * user-initiated export repo (exports/ + .nomedia). This method:
   *  - on a first/clean install: sets up the private .dsh layout and the public export repo;
   *  - when it detects a pre-v0.10.4 public migration layout (.migrated-from or private symlinks):
   *    performs a reverse migration, copying sessions/storages/attachments/profiles/settings.yaml
   *    back into private storage and cleaning up the public leftovers;
   *  - on any failure keeps the public data; the engine still starts with a private DSH_HOME and
   *    retries next time.
   *
   * DSH_HOME always stays in the private domain: the profiles/node_modules flat-fallback symlink
   * mechanism depends on the app-private domain (public FUSE forbids symlinks), so DSH_HOME must
   * never be migrated wholesale.
   */
  /**
   * #130-2：播种「手机操控」Agent 预设（`$DSH_HOME/.agent-presets/phone-control/`）。
   * 组成文件直接复制当前引擎自带的 `standard` 预设（避免随引擎升级漂移），另附 SKILL.md
   * 固定「dump → 按 ref 动作 → 校验 → 再 dump」的流程与纪律。已存在则不覆盖（用户可自改）。
   */
  private fun seedPhoneControlPreset(privateDsh: File) {
    try {
      // Managed RC2 never seeds legacy tools. Only a stock, incomplete
      // pre-upgrade skill directory may move outside the preset scanner.
      if (BuildConfig.PHONE_CONTROL_CUA) return ManagedCuaPresetMigration.archiveIfStock(privateDsh)
      val dir = File(File(privateDsh, ".agent-presets"), "phone-control")
      val composition = File(dir, "agent.cordis.yml")
      val shipped = File(
        context.filesDir,
        "usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-agent-presets/presets/standard/agent.cordis.yml",
      )
      // Some engine bundles do not ship the legacy standard composition.
      // Creating even a skill directory in that case leaves a broken preset.
      if (!composition.isFile && !shipped.isFile) return
      // SKILL.md 是我们管理的纪律文案：每次启动都刷新（保证升级后纪律立即生效）；
      // preset.yml / agent.cordis.yml 只在缺失时播种，保留用户可能的改动。
      val skillDir = File(dir, "skills/phone-control").apply { mkdirs() }
      val skillFile = File(skillDir, "SKILL.md")
      // 坑 170：干净安装时 SKILL.md 尚不存在，而 File.readText() 在文件缺席时**抛
      // FileNotFoundException**（不是返回空串）。该异常被本函数外层的 catch(Throwable)
      // 吞掉 ⇒ 函数当场返回，它后面的 customSkillDirs 注入 / agent.cordis.yml 拷贝 /
      // preset.yml 写入一步都跑不到；而函数末尾的幂等早退判据正是 preset.yml，
      // 于是每次启动都从这一行重炸、永不自愈（预设恒显「加载失败」）。
      // 先判在场再读：缺席视同「需要刷新」。
      val existingSkill = if (skillFile.isFile) skillFile.readText() else null
      if (existingSkill?.trim() != PHONE_CONTROL_SKILL.trim()) {
        // #1609：SKILL.md 每次启动都刷新，必须走唯一原子写入口——裸 writeText 是「截断后直写」，
        // 写到一半被杀就留下半份纪律文案。失败语义不变：AtomicFileReplace.writeText 抛 IOException，
        // 与旧 writeText 一样落进本函数的 catch(Throwable)，下一次启动重试。
        AtomicFileReplace.writeText(skillFile, PHONE_CONTROL_SKILL)
        Log.i(TAG, "phone-control SKILL refreshed")
      }
      // 0.13.8 #130/V2 P1-11：标准组合的 skill-filesystem 行没有 config——预设自带的
      // skills 目录不在任何被扫描的 skill 根里，phone-control 的 SKILL 从未被加载
      // （与缺 frontmatter 并列的两处缺陷之一）。结构化后处理：照抄上游 cordis 预设的
      // 写法注入 customSkillDirs（指向本预设 skills/ 目录，baseUrl 相对解析）；
      // 已注入则跳过（幂等）。置于 preset.yml 早退之前——存量用户的升级路径也覆盖。
      if (composition.exists()) {
        val text = composition.readText()
        if (text.contains("- id: skill-filesystem") && !text.contains("customSkillDirs")) {
          val anchor = "- id: skill-filesystem\n  name: '@deepseek-ai/dsh-skill-filesystem'"
          val injected = anchor + "\n" +
            "  config:\n" +
            "    customSkillDirs:\n" +
            "      - !!js \"process.getBuiltinModule('node:url').fileURLToPath(new URL('skills/', baseUrl))\""
          val patched = text.replace(anchor, injected)
          if (patched != text) {
            // #1609：composition 是引擎装配入口，半份 YAML 会让整个预设加载失败。
            AtomicFileReplace.writeText(composition, patched)
            Log.i(TAG, "phone-control preset: customSkillDirs injected into skill-filesystem row")
          } else {
            Log.w(TAG, "phone-control preset: skill-filesystem anchor not found; customSkillDirs not injected")
          }
        }
      }
      // #1609：播种的两份文件同样走原子写——幂等早退判据是 preset.yml 存在，
      // 半份 preset.yml 会让「已播种」判据成立却永远加载失败（且不再重试）。
      if (!composition.exists()) AtomicFileReplace.writeText(composition, shipped.readText())
      if (File(dir, "preset.yml").exists()) return
      AtomicFileReplace.writeText(
        File(dir, "preset.yml"),
        "name: 手机操控\n" +
          "description: 通过原生手机控制工具读取界面、操作并核对结果。\n" +
          "order: 50\n",
      )
      Log.i(TAG, "phone-control preset seeded -> " + dir.absolutePath)
    } catch (t: Throwable) {
      Log.w(TAG, "phone-control preset seeding failed", t)
    }
  }

  fun ensurePrivateDshData(): File {
    val dshData = dshDataDir
    val privateDsh = File(homeDir, ".dsh")
    privateDsh.mkdirs()
    seedPhoneControlPreset(privateDsh)
    val privateMarker = File(privateDsh, ".private-layout")
    if (privateMarker.exists()) {
      provisionPublicRepo(PublicRepoProvision.TRIGGER_ENGINE_START)
      return privateDsh
    }
    if (isLegacyPublicLayout(dshData, privateDsh)) {
      try {
        reverseMigrate(dshData, privateDsh)
        AtomicFileReplace.writeText(privateMarker, "private")
        provisionPublicRepo(PublicRepoProvision.TRIGGER_ENGINE_START)
        Log.i(TAG, "dshdata reverse migration done -> " + privateDsh.absolutePath)
      } catch (t: Throwable) {
        // A migration failure must not block startup: DSH_HOME stays private, the engine works, retry later.
        Log.e(TAG, "dshdata reverse migration failed; keeping public data", t)
      }
    } else {
      // Clean install or already-private layout: just mark it, no migration needed.
      try {
        privateMarker.writeText("private")
      } catch (t: Throwable) {
        Log.w(TAG, "private layout marker write failed", t)
      }
      provisionPublicRepo(PublicRepoProvision.TRIGGER_ENGINE_START)
    }
    return privateDsh
  }

  /** Detect the pre-v0.10.4 public migration layout. */
  private fun isLegacyPublicLayout(dshData: File, privateDsh: File): Boolean {
    if (File(dshData, ".migrated-from").exists()) return true
    for (name in listOf("sessions", "storages", "attachments")) {
      if (isSymlink(File(privateDsh, name))) return true
    }
    for (profile in listOf("web", "headless")) {
      for (name in listOf("cordis.yml", "cordis.patch.yml")) {
        if (isSymlink(File(privateDsh, "profiles/$profile/$name"))) return true
      }
    }
    return false
  }

  /** Reverse migration: copy public data back into private storage, clean up the public leftovers. */
  private fun reverseMigrate(dshData: File, privateDsh: File) {
    for (name in listOf("sessions", "storages", "attachments")) {
      reverseMigrateDir(File(privateDsh, name), File(dshData, name))
    }
    val removedPaths = ReverseMigration.migrateKnownFiles(privateDsh, dshData)
    val retained = File(dshData, "profiles").listFiles()?.filter {
      !it.isDirectory || isSymlink(it) || it.list()?.isNotEmpty() != false
    }.orEmpty()
    if (retained.isNotEmpty()) {
      Log.w(TAG, "unmigrated public profiles retained: " + retained.joinToString(limit = 20) { it.name })
    }
    // Tell MediaScanner the old public subdirs are gone, clearing the fake video entries it indexed.
    if (removedPaths.isNotEmpty()) {
      try {
        MediaScannerConnection.scanFile(context, removedPaths.toTypedArray(), null, null)
      } catch (t: Throwable) {
        Log.w(TAG, "media scan cleanup failed", t)
      }
    }
  }

  /** Dir-level reverse migration: drop the private symlink, copy the public entity back with a verified copy, then delete the public source. */
  private fun reverseMigrateDir(privateDir: File, publicDir: File) {
    if (isSymlink(privateDir)) {
      Files.delete(privateDir.toPath())
    }
    ReverseMigration.migrateDir(privateDir, publicDir)
  }

  /** 供给结果落点（**私有目录**：公共目录刚建失败时往它里面写结果必然也失败）。 */
  private fun publicRepoStatusFile(): File = File(context.filesDir, PublicRepoProvision.STATUS_FILE_NAME)

  /**
   * 上一次公共目录供给的结果。落盘畸形或从未尝试一律 [PublicRepoStatus.UNKNOWN]
   * （**不得**当成成功——「尚未探测」与「已就绪」必须是两个可区分的状态，坑 161 同族）。
   */
  internal fun publicRepoStatus(): PublicRepoStatus = try {
    PublicRepoProvision.parseStatus(publicRepoStatusFile().takeIf { it.exists() }?.readText())
  } catch (t: Throwable) {
    Log.w(TAG, "public repo status read failed", t)
    PublicRepoStatus.UNKNOWN
  }

  /** 上一次尝试的细节与触发来源（诊断用；空串 = 无）。 */
  internal fun publicRepoLastAttempt(): String = try {
    val raw = publicRepoStatusFile().takeIf { it.exists() }?.readText()
    PublicRepoProvision.parseTrigger(raw) + " " + PublicRepoProvision.parseDetail(raw)
  } catch (_: Throwable) {
    ""
  }

  /**
   * 本机这条路上「理论上能不能写公共 Documents」——决定失败该记 NOT_AUTHORIZED 还是 FAILED。
   *
   * API>=30 看 All Files Access；API<30 没有这套权限模型，看运行时 WRITE（Android 10 那条路上
   * scoped storage 仍可能拦——**不预设结论**，由实际尝试的结果说话）。
   */
  private fun publicDocsWritable(): Boolean = try {
    if (android.os.Build.VERSION.SDK_INT >= 30) {
      Environment.isExternalStorageManager()
    } else {
      context.checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
        android.content.pm.PackageManager.PERMISSION_GRANTED
    }
  } catch (_: Throwable) {
    false
  }

  private fun publicRepoFastPathReady(): Boolean {
    val versionMarker = File(context.filesDir, ".public-repo-readme-" + BuildConfig.VERSION_NAME)
    return PublicRepoProvision.fastPathReady(publicRepoStatus(), versionMarker, dshDataDir)
  }

  /**
   * 供给公共导出目录（根 + `.nomedia` + `exports/` + README）并**如实记账**（0.14.1 用户反馈）。
   *
   * 两条与旧实现的关键差别：
   *  1. **结果可观测**：旧实现失败只 `Log.w`，用户侧完全看不到「目录没建出来」这件事；
   *     现在写一行私有落盘（`status|trigger|epochMs|detail`）并落一条 LogCollector 记录。
   *  2. **可重试**：结果里除 `OK` 外都会让 [PublicRepoProvision.needsRetry] 为真，
   *     于是授权返回后的 `onResume` 会再试一次——旧实现挂在 `startEngine()` 的早退点后面，
   *     引擎活着就永远不再尝试（这正是「授权了但 dshdata 一直没出现」的机制）。
   *
   * 成功判据用**后置条件**（`exports/` 真的在场），不只看 `mkdirs()` 的返回值——
   * 后者对「已存在」返回 false，只看它会把可写目录误判成失败。
   *
   * @param trigger 触发来源（onCreate / onResume / engineStart），写进落盘行供诊断。
   */
  internal fun provisionPublicRepo(trigger: String): PublicRepoStatus {
    val dshData = dshDataDir
    var status: PublicRepoStatus
    var detail: String
    try {
      if (!dshData.isDirectory && !dshData.mkdirs() && !dshData.isDirectory) {
        throw java.io.IOException("mkdirs failed: " + dshData.absolutePath)
      }
      File(dshData, ".nomedia").writeText("")
      val exports = File(dshData, "exports")
      if (!exports.isDirectory && !exports.mkdirs() && !exports.isDirectory) {
        throw java.io.IOException("mkdirs failed: " + exports.absolutePath)
      }
      // 0.13.1 W3/W4：目录布局说明（每次启动刷新，内容随版本演进）。
      File(dshData, "README.txt").writeText(
        "dsh-mobile 共享数据目录（Documents/dshdata）说明\n" +
          "================================================\n" +
          "本目录只存放导出物与日志，应用运行数据（配置/会话/凭据）在应用私有目录，\n" +
          "文件管理器不可见——在本目录改 settings.yaml 不会生效（引擎读不到）。\n\n" +
          "目录布局：\n" +
          "  exports/                 会话与配置的导出物\n" +
          "    config/settings.yaml   配置导出（设置 > 开发者选项 > 导出配置 生成）\n" +
          "                           修改本文件后点「导入配置」即可生效（无需重装）\n" +
          "  log/                     开发者调试日志（默认关，设置 > 开发者选项 开启；含令牌脱敏，"
            + "但仍有命令与模型内容）\n" +
          "  diagnostics/             启动失败/崩溃时自动生成的诊断包（engine.log 脱敏副本 + 环境信息 + logcat），\n" +
          "                           令牌已替换为 ***，反馈 issue 时直接整目录打包上传即可\n\n" +
          "改配置的正确途径：设置界面各项开关；或 导出配置 -> 文件管理器编辑 -> 导入配置；\n" +
          "进阶：设置 > 开发者选项 > 打开控制台（快照内 bash，可直接 vi settings.yaml）。\n",
      )
      status = if (exports.isDirectory) PublicRepoStatus.OK else PublicRepoStatus.FAILED
      detail = if (status == PublicRepoStatus.OK) dshData.absolutePath else "exports/ 后置条件不成立"
    } catch (t: Throwable) {
      status = PublicRepoProvision.classifyFailure(publicDocsWritable())
      detail = t.javaClass.simpleName + ": " + (t.message ?: "")
    }
    try {
      publicRepoStatusFile().writeText(
        PublicRepoProvision.encode(status, trigger, detail, System.currentTimeMillis()),
      )
    } catch (t: Throwable) {
      Log.w(TAG, "public repo status write failed", t)
    }
    if (status == PublicRepoStatus.OK) {
      try {
        File(context.filesDir, ".public-repo-readme-" + BuildConfig.VERSION_NAME).writeText(BuildConfig.VERSION_NAME)
      } catch (_: Throwable) {
      }
      Log.i(TAG, "public export repo ready -> " + dshData.absolutePath)
    } else {
      // 落一条**用户可见面**的记录（LogCollector 会进 boot-diag/日志面），而不是只进 logcat——
      // 「目录没建出来」是用户能看见的事实，不该只留一行谁也不会去看的 Log.w。
      Log.w(TAG, "public export repo provision " + status.wire + " trigger=" + trigger + " detail=" + detail)
      LogCollector.log(
        TAG,
        "public export repo provision failed (" + status.wire + ") trigger=" + trigger + " detail=" + detail,
      )
    }
    return status
  }

  private fun isSymlink(file: File): Boolean = Files.isSymbolicLink(file.toPath())

  /**
   * Runtime patches: overlay fix files from assets/patched onto the corresponding snapshot
   * locations (idempotent). Overlayed fixes (all marked by a sentinel string in the target file,
   * so they are re-applied automatically after a snapshot refresh/re-extract):
   *  - attachment-local-index.js: Android link(2) blocked by sepolicy → rename fallback
   *    (rebuilt onto 0.1.2-rc.1 source, 0.13.3 W9; the rc.2-locked asset was erasing the
    *    engine upgrade's own new code, e.g. breaking prompt via stale persistence API)
   *  - (0.13.7fx-1 retirement) web-frontend-index.html: the asset had become the engine's own
   *    dist/index.html verbatim (0.1.5-rc.1 ships index-DuF6ti6g.js / index-DPX2bQLO.css), so the
   *    patch rewrote identical bytes once per snapshot refresh and nothing else. Its hash-adaptive
   *    rewrite also could not follow the npm hash charset (-([A-Za-z0-9]{8}) never matches
   *    index-Df-65__b), so a dist built from the plain package would have been overwritten with
   *    references to bundles that do not exist.
   *  - session-persistence-jsonl-index.js: Android link(2) fallback — rebuilt onto 0.1.2-rc.1
   *    source (0.13.3 W9): link(tmp, finalPath) failure on EACCES/EPERM/ENOTSUP → rename fallback.
   *  - fs-local-index.js: Android link(2) fallback for the createIfAbsent publication (issue #246).
   *    Materialised onto 0.1.5-rc.1 source. The 0.13.3 retirement read upstream as covering
   *    fs-local natively; that holds for the replacement path (plain rename) but not for the
   *    hard-link no-replace path — the only link(2) call site in this package, and it had no
   *    fallback at all, so the write tool could not create a new file on Android.
   *  - 0.13.3 retirements (upstream 0.1.2-rc.1 covers them natively): primitives (execCommand
   *    clipboard fallback is upstream-native). llm-deepseek remains a dormant legacy asset.
   *    fs-local left this list again with the fs-local-index.js asset above.
   *  Patches use a content fingerprint (no fixed marker), so an updated asset re-applies on
   *  upgrade instead of being skipped by a stale marker string (the v1→v2 update bug).
   * (v0.12.4 rc8 removed the onImagePicked/llm-deepseek/textzoom patches — rc8's native image
   * request support and no-cache hardening supersede them.)
   */
  private fun applyRuntimePatches() {
    val dshPkgs = File(usrDir, "lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai")
    applyAssetPatch("patched/attachment-local-index.js",
      File(dshPkgs, "dsh-attachment-local/lib/index.js"))
    applyAssetPatch("patched/session-persistence-jsonl-index.js",
      File(dshPkgs, "dsh-session-persistence-jsonl/lib/index.js"))
    applyAssetPatch("patched/fs-local-index.js",
      File(dshPkgs, "dsh-fs-local/lib/index.js"))
  }

  /** Overwrite-style patch: applies when the target differs from the bundled asset (content
   *  fingerprint), so an updated asset re-applies on upgrade instead of being skipped by a stale
   *  marker string (the v1→v2 asset-update failure).
   */
  private fun applyAssetPatch(asset: String, target: File) {
    // Patches track bundle layouts: when the runtime no longer ships the patched package
    // (e.g. dsh-client-ui-primitives dropped from the dependency graph in dsh 0.1.1-rc.1),
    // stop applying instead of littering a dead overlay into to the tree.
    if (!target.parentFile.exists()) {
      Log.i(TAG, "runtime patch skipped (target package absent): $asset")
      return
    }
    val startedAtNs = System.nanoTime()
    val outcome = applyAssetPatchCore(
      asset = asset,
      target = target,
      recordFile = assetPatchRecordFile(asset),
      apkIdentity = assetPatchApkIdentity(),
      readAsset = { context.assets.open(asset).use { it.readBytes() } },
      log = { message -> Log.i(TAG, message) },
    )
    when (outcome) {
      AssetPatchOutcome.ASSET_MISSING -> Log.w(TAG, "runtime patch asset missing: $asset")
      AssetPatchOutcome.WRITTEN -> Log.i(TAG, "runtime patch applied/updated: $asset -> $target")
      AssetPatchOutcome.SKIPPED_FAST_PATH, AssetPatchOutcome.SKIPPED_ALREADY_EQUAL ->
        Log.i(TAG, "runtime patch already in place (" + outcome.name + "): $asset")
    }
    // 审计 §6.1 同批：这一段的耗时进 perf 探针（快路径命中时应显著低于内容比对路径）。
    // 与 [EngineStartPreludeProbe.report] 同口径：默认安装上开发者日志通道是关的，
    // 故无条件写 boot-diag.log（否则设备侧取不到这行——0.14.10 实测缺口）。
    val perfLine = "perf asset-patch " + asset + " outcome=" + outcome.name +
      " durMs=" + (System.nanoTime() - startedAtNs) / 1_000_000
    try {
      LogCollector.writeBootDiag(context, "perf-asset-patch", perfLine)
    } catch (_: Throwable) {
      // 诊断落盘失败不得影响补丁应用本身（下面那行开发者日志仍会尝试）。
    }
    LogCollector.log(TAG, perfLine)
  }

  /** 补丁应用记录的落点：放在应用私有目录，**不进**运行时树（那棵树会被快照整体换掉）。 */
  private fun assetPatchRecordFile(asset: String): File =
    File(File(context.filesDir, ASSET_PATCH_RECORD_DIR), asset.replace('/', '_') + ".rec")

  /** 安装包身份：资产字节只随安装包变化，故用它绑定记录（免去每次启动读资产算摘要）。 */
  private fun assetPatchApkIdentity(): String = try {
    val info = context.packageManager.getPackageInfo(context.packageName, 0)
    info.versionCode.toString() + ":" + info.lastUpdateTime
  } catch (t: Throwable) {
    // 取不到身份时给一个必然不匹配的值：宁可每次走内容比对，也不要在快路径上赌。
    "unknown"
  }


  /** Append-style patch (for cordis.patch.yml, keeping the user's existing entries). */
  private fun applyAssetPatchAppend(asset: String, target: File, marker: String) {
    if (target.exists() && target.readText().contains(marker)) return
    try {
      val content = context.assets.open(asset).bufferedReader().use { it.readText() }
      target.parentFile?.mkdirs()
      val existing = if (target.exists()) target.readText() else ""
      val sep = if (existing.isNotBlank() && !existing.endsWith("\n")) "\n" else ""
      target.writeText(existing + sep + content)
      Log.i(TAG, "runtime patch appended: $asset -> $target")
    } catch (e: Exception) {
      Log.e(TAG, "runtime patch failed: $asset", e)
    }
  }

  /** Starts the embedded engine. [force] is reserved for a confirmed hung boot
   * after its full cold-start deadline; routine probes must never force-restart. */
  fun startEngine(
    port: Int = EngineEndpoint.preferredPort,
    force: Boolean = false,
    watchdogMayRestart: () -> Boolean = { true },
  ): EngineStartOutcome {
    if (!watchdogMayRestart()) return EngineStartOutcome.DEFERRED_WATCHDOG
    return runSingleEngineLaunch(transactionStateLock, STARTING, snapshotRefreshing) {
      startEngineGuarded(port, force, watchdogMayRestart)
    }
  }

  private fun startEngineGuarded(
    port: Int,
    force: Boolean,
    watchdogMayRestart: () -> Boolean,
  ): EngineStartOutcome {
    // 独立评审 6(a)：每次进入先**清掉上一次的拒启结论**，让「有码」严格等价于「本次就是被
    // 闸门 A 拒的」。旧实现只在**通过**闸门 A 时清码，于是闸门 A 之前的那几条 return false
    // （打包指纹不可用 / termux-exec 预载库缺失）会把**上一次**的 live-runtime 码与确诊项留下
    // 来 ⇒ 调用方（错误页主按钮）会拿陈旧码去花掉那次重抽取，诊断包也会出现
    // 「有 confirmed/evidence 却没有 code」的自相矛盾字段。
    lastStartRefusal = null
    lastStartRefusalCode = null
    lastStartRefusalConfirmed = emptyList()
    lastHardBundleDriftWarnings = emptyList()
    // issue #657：本函数的**每一条** return false 都必须落 boot-fail.log。
    //
    // 缺陷形态：7 条失败出口原先没有一条写盘。其中 hard-bundle-selection 两条是被调用方
    // 的 early return 跳过了写盘，另外几条则是从来没写过。于是「引擎为什么没起来」在
    // boot-fail.log 里查不到——而这个文件正是诊断包与控制台唯一读的入口，用户无法自行诊断。
    //
    // 判据为什么放在这里而不是散在 7 处：失败出口的边界不清晰（同一个人数两次得到 5 和 7），
    // 逐处手写必然再漏。统一收口到一个函数，新增出口只要走它就不可能忘记。
    fun refuse(code: String?, reason: String): EngineStartOutcome {
      if (code != null) lastStartRefusalCode = code
      if (reason.isNotEmpty()) lastStartRefusal = reason
      Log.e(TAG, "engine start refused: " + (lastStartRefusal ?: lastStartRefusalCode ?: "未归类原因"))
      val record = startRefusalBootFailRecord(
        lastStartRefusalCode,
        lastStartRefusal,
        lastStartRefusalConfirmed,
      )
      LogCollector.writeBootFail(context, record.first, record.second)
      return EngineStartOutcome.REFUSED
    }
    snapshotFingerprintProblem()?.let { problem ->
      return refuse(REFUSAL_RUNTIME_UNAVAILABLE, problem.failureCode + ": " + problem.detail)
    }
    // Recheck inside the guard before any write to the live tree.
    if (EngineManager.snapshotRefreshing.get()) {
      // issue #684：这里**没有** spawn，所以不能回「已发起」。旧实现返回 true，调用方的存活
      // 判据立刻为假（STARTING 未置位 + 无子进程），把 8-12 分钟的正常刷新误判成
      // 「进程在预算内死亡」，两次重试就落持久修复门。让行是一个独立结果，不是成功。
      LogCollector.log(TAG, "engine start deferred (snapshot refresh in progress)")
      return EngineStartOutcome.DEFERRED_REFRESHING
    }
    if (snapshotRecoveryBlocksRuntime()) {
      return refuse(REFUSAL_RUNTIME_UNAVAILABLE, "运行时快照事务尚未完成，暂不启动引擎")
    }
    AppLanguage.syncDshLocale(context)
    // LD_PRELOAD depends on the snapshot's termux-exec lib: when missing, every child exec fails,
    // and combined with the cooldown window that means a silent 90s engine outage — assert explicitly
    // before starting and fail loudly if absent.
    val preload = File(usrDir, "lib/libtermux-exec-ld-preload.so")
    if (!preload.exists()) {
      return refuse(REFUSAL_RUNTIME_UNAVAILABLE, "termux-exec 预载库缺失（" + preload.absolutePath + "）")
    }
    // ── issue #271 ④：刷新失败后的**半搬态**不得再走 spawn ─────────────────────────────
    //
    // 现场形态：快照事务在 replaceEntry 里失败后，live 的 usr 已被搬进 .snapshot-previous、
    // staged 没搬进来 ⇒ node 不在。此后每一次 boot / 看门狗重启都照旧 spawn，子进程必然
    // 立即死亡（issue 里引擎日志末行就是 `exec …/files/usr/bin/node: No such file or directory`），
    // 而 boot 只看到「进程在 90s 预算内死亡、Web 端口未就绪」——用户侧就是「反复重启 + 一堆
    // 没有指向的报错」。
    //
    // 判据复用既有的 [liveRuntimeComplete]（降级闸门用的就是它，口径单一）：live 不完整时
    // **明确拒绝启动并给出可归因的原因**，让失败停在「运行时快照刷新失败」这一层，
    // 而不是放大成 90s 超时 + 反复重启。
    if (!liveRuntimeComplete()) {
      // issue #309 建议 5：旧文案写「请重试刷新」，而当时**没有任何入口**能做这件事——文案承诺
      // 了一个不存在的动作。现在两个出口都真实存在，文案按事实改写：
      //   · 缺的是快照自身条目（确诊项）⇒ 调用方**自动**删指纹重做运行时，用户什么都不用做；
      //   · 只缺低置信度条目 ⇒ 自动路径刻意不动（见 RuntimeTree.START_RECOVERY_CONFIRMED_ENTRIES），
      //     用户可在错误页点主按钮强制重做一次。
      lastStartRefusal = "运行时快照不完整（live 树缺 node/bin.js/profile）——上一次快照刷新失败留下的半搬态；" +
        "缺的是快照自身条目时会自动重做运行时，否则可在错误页点主按钮强制重做；" +
        "本次不拉起引擎（避免 90s 超时与反复重启）"
      // issue #309：给出结构化原因码，调用方据此触发**一次**「删指纹 + 清账本」的恢复动作。
      // 没有它就没有恢复路径：拒启 ⇒ 不 spawn ⇒ engine.log 永不产生 ⇒ 闸门 B 判据恒为假。
      lastStartRefusalCode = REFUSAL_LIVE_RUNTIME_INCOMPLETE
      // issue #309：**删指纹之前**取证。恢复会覆盖现场，取证只能在此刻做；分级决定要不要恢复。
      val missing = RuntimeTree.missingEntries(
        root = usrDir,
        profileDir = File(homeDir, ".dsh/profiles/web"),
        currentUser = currentAndroidUser(),
      )
      val confirmed = RuntimeTree.confirmedDamage(missing)
      lastStartRefusalConfirmed = confirmed
      lastStartRefusalEvidence = liveRuntimeEvidence(missing, confirmed)
      Log.e(TAG, "live runtime evidence: " + lastStartRefusalEvidence)
      // 这条出口原本只走 LogCollector.log（默认关闭的采集器）——等同于没落盘。
      return refuse(null, lastStartRefusal ?: "运行时快照不完整")
    }
    // Persisted profile state can predate the current Hard manifest (for example, a bundle
    // selection missing from an older migration). Reconcile before *every* spawn decision, even
    // when the extracted snapshot fingerprint is already fresh. Only exact installed identities
    // from the trusted manifest may be added; user Soft selections and pins remain intact.
    val hard = PluginMounts.ensureHard(context, PluginMounts.currentFingerprint(context))
    if (hard == null) {
      // #908：旧文案只说「Hard 插件清单缺失或与运行时快照不匹配」，**不说缺哪个文件、期望什么指纹** ——
      // 排查者必须先读源码才知道是 assets/plugin-hard-manifest.json。实测为此多花了十几轮。
      // 现在按可判定的事实分三档点名：指纹不可用 / 资产缺席 / 资产与快照不匹配。
      val expected = PluginMounts.currentFingerprint(context)
      val assetPresent = runCatching {
        context.assets.list("")?.contains(PluginMounts.HARD_ASSET) == true
      }.getOrDefault(false)
      val cause = when {
        expected == null -> "当前快照指纹不可用（运行时快照未就绪），无法校验 Hard 插件清单"
        !assetPresent -> "缺 assets/" + PluginMounts.HARD_ASSET +
          "（该文件是构建产物、被 .gitignore 忽略）；期望快照指纹 " + expected.take(12)
        else -> "assets/" + PluginMounts.HARD_ASSET + " 的指纹与当前快照不匹配；期望 " + expected.take(12)
      }
      return refuse(REFUSAL_HARD_BUNDLE_SELECTION, cause + "；拒绝启动引擎，profile 未修改")
    }
    val hardBundleRepair = PluginMounts.ensureHardBundlesSelected(
      File(homeDir, ".dsh/profiles/web/package.json"),
      File(usrDir, "lib/node_modules/@deepseek-ai/dsh/node_modules"),
      hard,
    )
    lastHardBundleDriftWarnings = hardBundleRepair.warnings
    for (warning in hardBundleRepair.warnings) {
      Log.w(TAG, warning)
      LogCollector.writeBootFail(context, REFUSAL_FACTORY_BUNDLE_DRIFT, warning)
    }
    if (hardBundleRepair.failure != null) {
      return refuse(
        REFUSAL_HARD_BUNDLE_SELECTION,
        "Hard bundle profile 校验/修复失败；拒绝启动引擎，" + hardBundleRepair.failure,
      )
    }
    val legacyPinsRepaired = repairLegacyWebCorePins()
    if (hardBundleRepair.changed) {
      LogCollector.log(TAG, "required Hard factory bundles added to web profile; engine restart required")
    }
    val restartForHardBundleRepair = hardBundleRepair.changed || legacyPinsRepaired
    // 通过闸门 A：码与确诊项已在入口清过（见函数头注释），此处无需重复。
    // 取证字段**刻意不清**：它是只增的现场记录，供诊断包读取。
    // A tracked child proves exactly whether another manager is cold-booting.
    // If it has exited, a caller may retry immediately; deferring on a timestamp
    // alone turns a real early crash into a 90-second outage.
    val withinCooldown = bootAgeMs() < START_COOLDOWN_MS
    val availability = probeAvailability(1_000)
    val managedProcessAlive = engineProcess?.isAlive == true
    lastAvailability = availability
    var bindPort = if (availability == EngineProbe.EngineAvailability.PORT_FOREIGN) 0 else port
    val engineUsable = availability == EngineProbe.EngineAvailability.OUR_PROCESS ||
      availability == EngineProbe.EngineAvailability.OUR_HTTP
    val degradedHttp = engineUsable && WatchdogV2.degradedRestartAllowed()
    if (!force && !restartForHardBundleRepair && engineUsable && !degradedHttp) {
      LogCollector.log(TAG, "engine start skipped (existing engine usable: " + availability + ")")
      return EngineStartOutcome.STARTED
    }
    if ((force || restartForHardBundleRepair || degradedHttp) && availability == EngineProbe.EngineAvailability.OUR_HTTP && !managedProcessAlive) {
      return refuse(null, "引擎 HTTP 响应可归属，但本壳没有可安全停止的子进程句柄；拒绝盲目重启")
    }
    if (withinCooldown) {
      LogCollector.log(TAG, "engine start retrying after the tracked child exited during cooldown")
    }
    return try {
      if (!watchdogMayRestart()) return EngineStartOutcome.DEFERRED_WATCHDOG
      // Force-path leftovers from a previous generation are settled before this spawn.
      // The current token is excluded so a live engine (e.g. after an app restart) is
      // never killed; anything that cannot be proven clean blocks the spawn.
      // Exclude a generation only while this process still holds its live handle.
      // A token left by a dead host must be settled, or its guests leak forever.
      val ownedLiveToken = sharedEngineInstanceToken.takeIf { engineProcess?.isAlive == true }
      if (!reapOlderGenerations(ownedLiveToken)) {
        lastStartRefusal = "上一代引擎的 guest 进程未能确认清理；拒绝启动新引擎"
        return refuse(null, lastStartRefusal ?: "引擎启动被拒绝")
      }
      // Ownership reaping can block. Recheck the automatic caller before replacing the child.
      if (!watchdogMayRestart()) return EngineStartOutcome.DEFERRED_WATCHDOG
      // 只停止持有句柄的本壳子进程；未归属监听器绝不通过名称匹配清理。
      if (managedProcessAlive) {
        when (killExistingEngine()) {
          ReplacementStop.CLEAN -> Unit
          ReplacementStop.PORT_BUSY -> bindPort = 0
          ReplacementStop.UNSETTLED -> return refuse(null, lastStartRefusal ?: "本壳旧引擎未安全停止，拒绝重复启动")
        }
      }
      // ── 审计 §6.1 同批：spawn 前串行前置的**分段耗时探针** ────────────────────────────
      // 审计原文（§6.1 落地批次第 8 项）要求「先把各步耗时打出来，再决定是否并行化」。
      // 因此这里**只加探针、不改顺序**：这五步的先后是有语义约束的（坏键迁移必须先于引擎读
      // settings；README 刷新与补丁应用都在准备运行时树），并行化会改变顺序语义——没有实测
      // 收益之前不动。每步的耗时进 engine.log 与 logcat（[EngineStartPreludeProbe]），
      // 汇总一行 prelude-total，供设备侧 `grep prelude` 直接读出瓶颈。
      //
      // 口径：用 SystemClock.elapsedRealtime（单调时钟）——与审计 §6.7 的教训一致，
      // 墙钟会被校时拨动，拿来量毫秒级耗时是错的。
      val preludeProbe = EngineStartPreludeProbe()
      // 0.13.1 W5：坏键迁移必须在引擎读 settings 前完成。
      preludeProbe.step("repair-settings-seed") { repairSettingsSeed() }
      preludeProbe.step("retire-reseeded-factory-settings") {
        SnapshotUserData.retireReseededFactorySettings(File(homeDir, ".dsh"))?.let { backup ->
          LogCollector.log(TAG, "resurrected blank factory settings quarantined before profile import: " + backup.name)
        }
      }
      // 0.14.0 #214：退役行 disabled 残留自愈（前置于引擎读 profile；幂等一次性，见函数注释）。
      preludeProbe.step("repair-profile-patch") { repairProfilePatch() }
      // 0.13.1 W3/W4：共享目录 README 每次启动刷新（此前只在迁移路径调用，正常启动不落盘）。
      // 注意：本行**只覆盖「引擎真的启动」这一条路径**——startEngine 有两个早退会整段跳过它
      // （快照刷新中 / 引擎已在跑）。故 provisionPublicRepo 另由 MainActivity 的 onCreate/onResume
      // 触发，那里才是「授权之后能自愈」的入口（0.14.1 用户反馈）。
      preludeProbe.step("provision-public-repo") {
        if (!publicRepoFastPathReady()) {
          provisionPublicRepo(PublicRepoProvision.TRIGGER_ENGINE_START)
        }
      }
      // issue #1234：解压后的一次性前缀重写（shebang 无法自定位，见 SnapshotPrefixRewrite 头注释）。
      // 位置：引擎 spawn 之前、且在所有会 exec 快照内脚本的步骤之前——pip/pnpm 这些一旦先跑，
      // 就会先撞上 user 0 的死前缀。标记命中即整步返回，日常冷启动代价 = 一次 stat。
      preludeProbe.step("relocate-baked-prefix") {
        // 标记内容带**快照指纹**：同版本内换快照（在线更新/覆盖安装）也要重跑，否则新烧进来的
        // 构建期前缀会被「本版本已修过」的标记永久盖住——那是「半修好且不可见」的形态。
        val result = SnapshotPrefixRewrite.runOnce(context, BuildConfig.VERSION_NAME, liveFingerprint())
        if (!result.skipped) {
          LogCollector.log(
            TAG,
            "prefix rewrite: rewritten=" + result.rewritten + " scanned=" + result.scanned +
              " failed=" + result.failed + " truncated=" + result.truncated +
              " usr=" + usrDir.absolutePath,
          )
          if (result.truncated) {
            // 有界遍历没扫完：本轮不算完成（没写标记），下次启动续跑。必须可见，不能静默。
            LogCollector.writeBootDiag(
              context,
              "prefix-rewrite-truncated",
              "首次解压后的前缀重写未扫完（上限 " + SnapshotPrefixRewrite.MAX_VISITS +
                " 个条目），下次启动继续；已改写 " + result.rewritten + " 个文本 shim。",
            )
          }
        }
      }
      // issue #963 第 3 步：用户 Python 包搬迁（幂等、可中断）。
      // 位置：引擎读 profile 之前、spawn 之前 —— 与上面几步同一条纪律（"自愈必须在引擎读之前做一次"）。
      // 它扫三个源：usr（下次刷新必丢）、旧默认 user site（设了 PYTHONUSERBASE 就看不见）、
      // .snapshot-previous/usr（上一轮已丢的救援通道，有寿命）。
      preludeProbe.step("migrate-python-packages") { migratePythonPackages("engine-start") }
      preludeProbe.step("apply-runtime-patches") { applyRuntimePatches() }
      preludeProbe.step("prune-runtime-budgets") {
        scheduleBackgroundRuntimeBudgetPrune()
      }
      preludeProbe.report(TAG, context)
      // --no-open: the engine must never try to open a desktop browser on Android
      // (the WebView IS the UI). Without it, rc.2's spawn xdg-open on a missing
      // binary stalls engine serve on some emulators (MuMu root observed);
      // the flag is the official engine CLI switch (see bin.js docs).
      // Detection is only an optimization. EP1 handles a later EADDRINUSE atomically with bind(0).
      val preSpawnAvailability = EngineProbe.classifyPreSpawnPort(EngineProbe.portReachable(300))
      if (preSpawnAvailability != EngineProbe.EngineAvailability.DOWN) {
        bindPort = 0
      }
      val args = arrayOf(
        nodeBin.absolutePath, "--expose-internals", dshBin.absolutePath, "web", "--port", bindPort.toString(), "--no-open",
      )
      // A close can arrive while snapshot/ownership work holds STARTING. Do
      // not publish a new child after that explicit user shutdown.
      if (EngineService.userShutdown) {
        lastStartRefusal = "启动已取消：用户正在关闭引擎"
        return refuse(null, lastStartRefusal ?: "引擎启动被拒绝")
      }
      val bootEnv = shellEnv()
      if (android.os.Build.VERSION.SDK_INT >= 30) {
        when (OwnershipRepair.restrictStartupCredentialMode(context.filesDir)) {
          OwnershipRepair.CredentialModeResult.TIGHTENED ->
            LogCollector.log(TAG, "restored owner-only permissions for the local credentials file")
          OwnershipRepair.CredentialModeResult.SKIPPED_UNSAFE ->
            LogCollector.log(TAG, "local credentials file permissions not changed: file ownership or safe access not proven")
          else -> Unit
        }
      }
      if (EngineService.userShutdown || !watchdogMayRestart()) {
        return if (EngineService.userShutdown) refuse(null, "启动已取消：用户正在关闭引擎")
          else EngineStartOutcome.DEFERRED_WATCHDOG
      }
      // This is journal provenance, not an authorization or process-reaping token.
      val notifyLaunch = java.util.UUID.randomUUID().toString()
      EngineEndpoint.beginBinding(notifyLaunch)
      // Per-generation ownership mark: only processes carrying this exact token may be
      // reaped. It is set before spawn so a crash in between leaves no anonymous domain.
      val instanceToken = java.util.UUID.randomUUID().toString()
      // Sequential start: this generation has no spawned children yet, so it is safe
      // to look like a stop in progress (never publish a "stopped" state meanwhile).
      sharedEngineInstanceToken = instanceToken
      engineStopped = false
      // Persist before the spawn: a Java-process death must not lose ownership of the
      // domain. If this cannot be written, do not spawn an unowned generation.
      try {
        stopLedger().recordGeneration(instanceToken)
      } catch (t: Throwable) {
        Log.e(TAG, "could not record the engine generation before spawn", t)
        lastStartRefusal = "无法持久化引擎代际标识（" + t.javaClass.simpleName + "）；拒绝启动"
        EngineEndpoint.invalidate()
        return refuse(null, lastStartRefusal ?: "引擎启动被拒绝")
      }
      // issue #963 第 3 步：用户 Python 包**不再**靠 PYTHONPATH 前置（第 2 步那套已删除）。
      // 落点重定向走 shellEnv() 的 PIP_USER / PYTHONUSERBASE（见 PythonPackages.environment），
      // 全仓只有这一份路径口径，不存在"两套同时生效"。
      val compileCacheDir = activeCompileCacheDir().apply { mkdirs() }.absolutePath
      val started = startWithArgs(args, bootEnv + mapOf(
        "DSH_MOBILE_MANAGED_ENGINE" to "1", "DSH_ENGINE_PORT" to bindPort.toString(),
        "DSH_MOBILE_NOTIFY_LAUNCH" to notifyLaunch,
        // FileIncoming owns this path. Do not resolve or create it merely to start the engine.
        "DSH_MOBILE_INCOMING_WORKSPACE" to FileIncoming.tmpWorkspacePath(context).absolutePath,
        "NODE_COMPILE_CACHE" to compileCacheDir,
        OwnedEngineStop.ENV_INSTANCE to instanceToken,
      ))
      sharedEngineSpawnedAt = android.os.SystemClock.elapsedRealtime()
      engineProcess = started
      TaskLiveNotification.observeEngineExit(context, started, notifyLaunch)
      // A managed Node server retries EADDRINUSE only once, using the OS-assigned ephemeral port.
      // Nothing sends requests until its current-generation token URL publishes the bound port.
      try { Thread.sleep(200) } catch (_: InterruptedException) { Thread.currentThread().interrupt() }
      if (!started.isAlive) {
        engineProcess = null
        EngineEndpoint.invalidate()
        sharedEngineInstanceToken = null
        return refuse(null, "引擎进程在监听前退出，请查看本轮 engine.log")
      }
      // The cooldown is written only after a real start: failure paths don't consume the window (retry is immediate).
      EngineManager.lastStartAttemptAt = System.currentTimeMillis()
      engineStopped = false
      lastStopNote = null
      LogCollector.log(TAG, "engine started")
      EngineStartOutcome.STARTED
    } catch (t: Throwable) {
      lastStartRefusalCode = startupExceptionCode(t)
      lastStartRefusal = "spawn 抛出异常：" + t.javaClass.simpleName + ": " + (t.message ?: "无消息")
      Log.e(TAG, "engine start failed", t)
      LogCollector.log(TAG, "engine start FAILED: " + (t.message ?: t.javaClass.simpleName))
      // 0.13.1 W3：失败现场镜像到共享目录（此前 engine.log 只在私有域，外界拿不到）。
      mirrorDiagnosticsToShared("engine-spawn-failed")
      // issue #657：spawn 异常同样必须进 boot-fail.log（此前只有 logcat 与镜像目录）。
      LogCollector.writeBootFail(
        context,
        lastStartRefusalCode ?: "engine-spawn-failed",
        "EngineManager.startEngine() spawn 阶段抛出异常：" + lastStartRefusal,
        t,
      )
      EngineStartOutcome.REFUSED
    }
  }

  /** Only typed space refusals and syscall evidence count. Ignore exception text. */
  internal fun startupExceptionCode(error: Throwable): String? {
    if (SnapshotTransaction.spaceRefusal(error) != null || hasNoSpaceErrno(error)) return REFUSAL_STORAGE_FULL
    val causes = generateSequence(error) { it.cause }.take(16).toList()
    val errno = causes.filterIsInstance<android.system.ErrnoException>().firstOrNull()?.errno
    if (errno == android.system.OsConstants.EACCES || errno == android.system.OsConstants.EPERM) {
      // Exec policy denial and public storage denial are NOT evidence that app-private data is unwritable.
      val privateWriteDenied = listOf(context.filesDir, homeDir).any { dir ->
        dir.isDirectory && try {
          !android.system.Os.access(dir.absolutePath, android.system.OsConstants.W_OK or android.system.OsConstants.X_OK)
        } catch (e: android.system.ErrnoException) {
          e.errno == android.system.OsConstants.EACCES || e.errno == android.system.OsConstants.EPERM
        } catch (_: SecurityException) {
          false
        }
      }
      if (privateWriteDenied) return REFUSAL_PRIVATE_STORAGE_DENIED
    }
    return null
  }

  /** The active web profile owns migrated settings; legacy YAML is used only before a profile exists. */
  fun settingsDocumentPath(): String {
    val file = SnapshotUserData.configurationDocument(File(homeDir, ".dsh"))
    return if (file.isFile) file.absolutePath else ""
  }

  /** Explicit public export. Profile patches can contain provider keys; no private directory is exposed. */
  fun settingsDocumentExport(): String = try {
    SnapshotUserData.exportConfiguration(File(homeDir, ".dsh"), dshDataDir).absolutePath
  } catch (t: Throwable) {
    Log.w(TAG, "active configuration export failed", t)
    ""
  }

  fun exportConfig(): String = configurationTransfer(importing = false)

  fun importConfig(): String = configurationTransfer(importing = true)

  private fun configurationTransfer(importing: Boolean): String = try {
    val dshRoot = File(homeDir, ".dsh")
    val file = if (importing) SnapshotUserData.importConfiguration(dshRoot, dshDataDir)
      else SnapshotUserData.exportConfiguration(dshRoot, dshDataDir)
    // 备份名由实现决定（配置文件迁移过：settings.yaml -> cordis.patch.yml），
    // 这里按同一规则现算并回传，避免前端文案写死文件名后与真实文件对不上（真机缺陷 2026-10-29）。
    val backup = if (importing) File(file.parentFile, file.name + ".import-backup").name else null
    LogCollector.log(TAG, "active configuration " + (if (importing) "imported: " else "exported: ") + file.name)
    org.json.JSONObject().put("ok", true).put("path", file.absolutePath)
      .apply { if (backup != null) put("backup", backup) }
      .put("hint", if (importing) "已写入活动配置；引擎会热加载，未生效时可手动重启引擎"
        else "导出的是活动配置，可能包含供应商密钥；共享目录中的副本请妥善保管").toString()
  } catch (t: Throwable) {
    Log.w(TAG, "active configuration transfer failed", t)
    org.json.JSONObject().put("ok", false).put("error", t.message ?: "配置传输失败").toString()
  }

  /** The app workspace root (files/home/.dsh/workspaces), created on demand; null when unusable. */
  private fun workspaceRootDir(): File? = try {
    File(context.filesDir, "home/.dsh/workspaces").apply { mkdirs() }.takeIf { it.isDirectory }
  } catch (_: Throwable) {
    null
  }

  /**
   * Spawn the engine, falling back to the system linker when the direct exec
   * is denied: Android 15+ apps targeting SDK 35+ may not exec app-data ELF
   * binaries, but loading them through /system/bin/linker64 is the same
   * mechanism as native libraries (always permitted for app data).
   */
  private fun startWithArgs(args: Array<String>, env: Map<String, String>): Process {
    val log = File(context.filesDir, "engine.log")
    rotateEngineLog(log)
    // Rotation must isolate the active path; otherwise an old token could survive a failed rename.
    if (log.exists()) throw java.io.IOException("could not isolate engine.log generation before spawn")
    // Mark the generation before ProcessBuilder creates the fresh redirect target. token extraction
    // also checks creation time, so a stale file with a refreshed mtime cannot impersonate this run.
    runCatching { EngineAuth.markGenerationStart(System.currentTimeMillis()) }
    LogCollector.markBootStart(context, engineHeapMb(deviceTotalRamMb()))
    watchEngineListen()
    fun build(argv: List<String>): ProcessBuilder =
      ProcessBuilder(argv).also { b ->
        b.environment().putAll(env)
        // Working directory = the app workspace root (0.13.7fx-1). An Android app process starts
        // in `/`, and the engine takes process.cwd() as the default Session cwd and as the
        // file-reference root for a Session without a workspace — so `@` listed /acct, /apex, …
        // instead of anything the user owns. The workspace root is where the app keeps its
        // workspaces (and the shell write-fence root), so ungrouped Sessions stay inside it.
        workspaceRootDir()?.let { b.directory(it) }
        b.redirectErrorStream(true)
        b.redirectOutput(log)
      }
    val process = try {
      build(args.toList()).start()
    } catch (e: java.io.IOException) {
      if (e.message?.contains("Permission denied") != true) throw e
      Log.w(TAG, "direct exec denied, falling back to linker64: " + e.message)
      build(listOf("/system/bin/linker64") + args.toList()).start()
    }
    if (!log.isFile) {
      runCatching { process.destroyForcibly() }
      throw java.io.IOException("engine spawn did not create a fresh engine.log")
    }
    return process
  }

  /**
   * 0.13.1 W3：engine.log 世代轮转（保留 3 代）——redirectOutput 语义是每次启动截断，
   * 看门狗 5s 循环重启时崩溃现场每次被清掉，用户永远只剩最后一次的输出。
   */
  /**
   * P-AC-04：监听段（t_listen）观察者。
   *
   * 引擎可被**任何**路径拉起（Activity 启动流 / EngineService 看门狗 / ConsoleActivity），
   * 所以「Web 端口首次应答」的观测挂在 spawn 点而不是某一条启动流里，否则看门狗重启的世代
   * 永远没有 t_listen。单线程、有界 [LISTEN_WATCH_WINDOW_MS]（与冷启动预算同量级）后自然退出。
   *
   * **0.14.8 修尺子（自适应步进）**：旧实现是「固定 sleep(500) + portReachable(500)」，
   * 于是 t_listen 的量化误差恒为 [0,500)（均值 250ms）——而 loopback 上「无人监听」是**立即
   * refused**，固定节拍不为任何真实开销买单，纯粹是采样栅格。现按 [nextListenProbeDelayMs]
   * 步进（20ms 起步、1.5 几何退避、[LISTEN_PROBE_MAX_STEP_MS] 封顶），单次 connect 预算同步
   * 压到 [LISTEN_PROBE_CONNECT_TIMEOUT_MS] 并再对剩余窗口取 min（超时值只影响异常情形：
   * 丢包/防火墙；connect 超时传 0 在 Java Socket 上是**无限等待**，故必须 ≥ 1）。
   *
   * 窗口、线程名、markListen 幂等与 daemon 属性全部保持不变。
   */
  private fun watchEngineListen() {
    Thread {
      val deadline = android.os.SystemClock.elapsedRealtime() + LISTEN_WATCH_WINDOW_MS
      var attempt = 0
      while (true) {
        val remaining = deadline - android.os.SystemClock.elapsedRealtime()
        if (remaining <= 0L) return@Thread
        val connectTimeoutMs = minOf(LISTEN_PROBE_CONNECT_TIMEOUT_MS, remaining).toInt()
        if (EngineProbe.portReachable(connectTimeoutMs)) {
          LogCollector.markListen(context)
          return@Thread
        }
        val step = nextListenProbeDelayMs(attempt)
        // 下一次探测会落到窗口之外：不必先睡满再判——否则线程会越过 deadline 才退出。
        if (step >= remaining) return@Thread
        try {
          Thread.sleep(step.toLong())
        } catch (_: InterruptedException) {
          return@Thread
        }
        attempt++
      }
    }.apply { isDaemon = true; name = "dsh-engine-listen-watch" }.start()
  }

  private fun rotateEngineLog(log: File) {
    try {
      // review C5：旧实现只保 3 代（log/.1/.2）——后台崩溃循环（看门狗每 5s 一拍、常态重启不一定
      // 镜像诊断）会把首个崩溃现场滚掉，直接影响 #228 这类须看原始 engine.log 的取证。
      // 现保 5 代；镜像与诊断包同步遍历全部世代（见 mirrorDiagnosticsToShared）。
      val parent = log.parentFile ?: return
      SnapshotFs.deletePath(File(parent, "engine.log.$ENGINE_LOG_GENERATIONS"))
      for (i in (ENGINE_LOG_GENERATIONS - 1) downTo 1) {
        val from = File(parent, "engine.log.$i")
        if (from.exists()) from.renameTo(File(parent, "engine.log." + (i + 1)))
      }
      if (log.exists()) log.renameTo(File(parent, "engine.log.1"))
    } catch (t: Throwable) {
      Log.w(TAG, "engine.log rotation failed", t)
    }
  }

  /** 0.13.1 W3：最近一次死亡的引擎进程退出码（进程活着或句柄丢失时返回 null）。 */
  fun engineExitInfo(): String? {
    val held = engineProcess ?: return null
    if (held.isAlive) return null
    return try {
      "exit=" + held.exitValue()
    } catch (_: Throwable) {
      null
    }
  }

  /**
   * 0.13.1 W3：失败诊断镜像（best-effort，绝不抛出）。把 engine.log 全世代 + 退出码 +
   * 环境/设备信息 + 最近 logcat 写入共享目录 Documents/dshdata/diagnostics/<时间戳>-<原因>/，
   * 用户用文件管理器即可直接复制去反馈（此前全在私有目录，失败时外界拿不到任何现场）。
   * 触发点：spawn 失败 / 进程死亡 / 健康检查超时 / 快照解压失败 / UndoGate 急救。
   */
  fun mirrorDiagnosticsToShared(reason: String): File? {
    try {
      val ts = java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.US).format(java.util.Date())
      val name = ts + "-" + reason
      // review C5：共享目录不可写（未授权 All Files Access，issue #228 环境）→ 回退应用私有
      // filesDir/diagnostics/，界面按**实际路径**回填。旧实现 mkdirs 失败静默 return，
      // 界面却写死「诊断包已存至 Documents/dshdata/diagnostics」——用户去 Documents 找不到现场。
      val sharedDir = File(File(dshDataDir, "diagnostics"), name)
      val privateDir = File(File(context.filesDir, "diagnostics"), name)
      val dir = when {
        ensureDirectory(sharedDir) -> sharedDir
        ensureDirectory(privateDir) -> {
          LogCollector.log(TAG, "diagnostics mirror: shared storage not writable, using app-private fallback")
          privateDir
        }
        else -> {
          Log.w(TAG, "diagnostics mirror skipped: no writable diagnostics directory")
          return null
        }
      }
      val log = File(context.filesDir, "engine.log")
      // 0.13.8 #184：诊断包落共享存储（任何持 All Files Access 的应用可读），engine.log
      // 内含引擎 launch token——副本先过 redact，本体不动（壳侧鉴权链 tokenFromLog 依赖）。
      // #211.3：有界读——原先 readText() → redact → writeText() 的峰值约 3× 单份日志
      // （多 GB 的 engine.log 会 OOM/卡死看门狗线程）；现在按上限读尾部并标注截断。
      // review C5：遍历全部轮转世代（现为 5 代），崩溃循环的现场不再在取证前被滚掉。
      val generations = ArrayList<File>(ENGINE_LOG_GENERATIONS + 1)
      generations += log
      for (i in 1..ENGINE_LOG_GENERATIONS) generations += File(log.parentFile, "engine.log.$i")
      for (f in generations) {
        try {
          mirrorLogBounded(f, File(dir, f.name), MIRROR_LOG_LIMIT_BYTES)
        } catch (_: Throwable) {
        }
      }
      try {
        File(dir, "info.txt").writeText(EngineAuth.redact(buildDiagnosticsText(reason)))
      } catch (_: Throwable) {
      }
      // 修复助手的模型来源证据（候选数 + 每份配置的路径与解析状态）。
      // 它平时落在 filesDir，引擎已死、助手又打不开时用户没有任何可达路径；
      // 这里只读复制一份进诊断包，原件不动，方便用户用文件管理器直接取出反馈。
      try {
        val evidence = File(context.filesDir, "repair-model-source.json")
        if (evidence.isFile && evidence.length() <= 256 * 1024) {
          File(dir, evidence.name).writeText(evidence.readText())
        }
      } catch (_: Throwable) {
      }
      try {
        val p = ProcessBuilder("logcat", "-d", "-v", "threadtime", "-t", "400").redirectErrorStream(true).start()
        // 0.13.8 #173：有界读（原 readBytes 无 waitFor，会冻结看门狗调度线程）
        // #211.1：三态结果——超时态写形态标记（不再把已读部分/超时混成同一形态）。
        val out = ProcIo.readBounded(p, 10)
        val body = out.textWithMarkers()
        if (body.isNotEmpty()) File(dir, "logcat-recent.txt").writeText(EngineAuth.redact(body))
      } catch (_: Throwable) {
      }
      LogCollector.log(TAG, "diagnostics mirrored: " + dir.absolutePath)
      pruneDiagnosticsDirs(dir.parentFile ?: dir)
      return dir
    } catch (t: Throwable) {
      Log.w(TAG, "diagnostics mirror failed", t)
      return null
    }
  }

  /** mkdirs 语义修正：已存在目录也算成功（mkdirs 对已存在返回 false，会被误判不可写）。 */
  private fun ensureDirectory(dir: File): Boolean = try {
    if (dir.isDirectory) true else dir.mkdirs() || dir.isDirectory
  } catch (_: Throwable) {
    false
  }

  private fun buildDiagnosticsText(reason: String): String {
    val sb = StringBuilder()
    sb.append("reason: ").append(reason).append('\n')
    sb.append("time: ").append(java.util.Date().toString()).append('\n')
    try {
      sb.append("app: ").append(BuildConfig.VERSION_NAME).append(" (versionCode ").append(BuildConfig.VERSION_CODE).append(")\n")
    } catch (_: Throwable) {
    }
    sb.append("device: ").append(android.os.Build.MANUFACTURER).append(' ').append(android.os.Build.MODEL)
      .append(" / Android ").append(android.os.Build.VERSION.SDK_INT).append('\n')
    sb.append("abi: ").append(android.os.Build.SUPPORTED_ABIS.joinToString(",")).append('\n')
    sb.append("snapshot_bundled_sha: ").append(bundledSnapshotFingerprint.failureCode ?: "valid").append('\n')
    sb.append("snapshot_committed_sha: ").append(liveFingerprint()).append('\n')
    engineExitInfo()?.let { sb.append("engine_exit: ").append(it).append('\n') }
    // task-79（Bug A）：运行时树损坏标记的**读取方**。
    // 为什么必须有人读它：`engine.log` 每次 spawn 被 redirectOutput 截断，所以「我们曾判定树损坏并触发
    // 重抽取」这件事只能落在壳侧标记里；没有读取方的话它就是死账本——事后既无法证明它被写过，
    // 也进不了诊断包。这里把它带进 info.txt（存在才有该行），于是失败现场自带这一条事实。
    runtimeTreeDamageMarker(context)?.let { sb.append("runtime_tree_damage: ").append(it).append('\n') }
    // issue #309：把「闸门 A 为什么拒启、当时缺了什么」也带进诊断包。
    // 为什么必须进包：唯一的恢复动作（删指纹 + 全量重抽取）会覆盖现场；拒启取证如果只留在
    // logcat/boot-fail.log，用户取包反馈时就没有这条已整理好的事实。两个字段同源同上一次拒启。
    lastStartRefusalCode?.let { sb.append("start_refusal_code: ").append(it).append('\n') }
    if (lastStartRefusalConfirmed.isNotEmpty()) {
      sb.append("start_refusal_confirmed: ").append(lastStartRefusalConfirmed.joinToString(", ")).append('\n')
    }
    lastStartRefusalEvidence?.let { sb.append("start_refusal_evidence: ").append(it).append('\n') }
    // 0.14.1 块C §2.4：WebView 版本与语法下限判据进诊断包。
    // 为什么也进诊断包（而不只进 boot-diag.log）：老设备白屏时页面跑不起来，用户必须能**自助**取到
    // 「我的 WebView 版本够不够」这一个结论，而不必先跑到页面上看。
    // 字段名与 MainActivity 在 boot-diag.log 里用的**逐字一致**，便于两处对账。
    // 取值口径同源：统一走 WebViewShim（provider 回读唯一实现）。
    try {
      val providerVersion = WebViewShim.providerVersionName()
      // 这里的「读不到」哨兵保留 -1（显式缺席）；与 MainActivity 判据侧的 0 口径不同是有意的：
      // 判据侧 0 不冒充通过，诊断包侧 -1 强调「连版本名都没拿到」。
      val chromiumVersion = MainActivity.observedChromiumVersion
      val major = if (chromiumVersion.isEmpty()) -1 else WebViewShim.majorOf(chromiumVersion)
      sb.append("webview_package: ").append(WebViewShim.providerPackageName()).append('\n')
      // provider 缺席（无 WebView ROM / 升级窗口）与「版本串解析失败」含义不同，单列一项。
      sb.append("webview_provider_available: ").append(WebViewShim.providerAvailable()).append('\n')
      sb.append("webview_provider_version: ").append(providerVersion).append('\n')
      sb.append("webview_version: ").append(chromiumVersion).append('\n')
      sb.append("webview_major: ").append(major).append('\n')
      // 语法下限 94（Chromium 94 起才有类静态块 static{}；低于它入口 chunk 解析即整体不执行 = 纯白无字）。
      val syntaxFloor = WebViewShim.syntaxFloorStatus(chromiumVersion, MainActivity.WEBVIEW_SYNTAX_FLOOR_MAJOR)
      sb.append("syntax_floor_ok: ").append(syntaxFloor).append('\n')
    } catch (_: Throwable) {
      // 诊断本身不得成为故障源；字段缺席好过抛异常。
    }
    try {
      val probe = EngineProbe.check(500)
      sb.append("probe: ").append(probe.toString()).append('\n')
    } catch (_: Throwable) {
    }
    return sb.toString()
  }

  /**
   * 0.13.1 W5：settings.yaml 坏键迁移。0.13.0 出厂 seed 的 `llm-deepseek:` 裸键（YAML null）
   * 会被首启持久化；fx-1 只修了 APK 内出厂模板，覆盖安装升级的设备上存量坏配置仍在——
   * 引擎 settings section() 抛 TypeError 且被插件加载器吞掉（engine.log 零痕迹），表现为
   * 模型页提供方列表空白 + 「添加提供方」点击无响应（2026-08-28 模拟器双向复现实锤）。
   * 启动前把已知坏裸键修复为空对象；幂等、只触碰已知键、失败不阻塞启动。
   * 判定必须带前瞻：裸键后紧跟缩进子键 = 合法映射（非 null），绝不能改——否则插入重复键
   * DUPLICATE_KEY 直接炸引擎（2026-08-28 首版修复在 fx-1 正常文件上翻车实录）。
   */
  /**
   * 0.14.0 #214 一次性迁移（启动前置）：清除**退役行**残留的 `disabled: true`。
   *
   * 现场：从「曾禁用 ui-layout」的旧版本升上来的设备，live 的
   * `profiles/web/cordis.patch.yml` 里 `- id: ui-layout / disabled: true` 被 0.13.8 的
   * profiles 合并规则永久保留（旧规则「live 内容为基，只追加缺失工厂块」），上游 bundle 的
   * ui-layout 行（布局服务中枢）因此被禁 → 根服务 `layout` 不 activate → 13 条客户端插件全
   * pending（apk #214 截图现场）。这类设备不一定再触发快照刷新（指纹未变则 merge 不跑），
   * 所以自愈必须在引擎读 profile 之前做一次，不能只依赖 [refreshSnapshot]。
   *
   * 边界（与 [FactoryProfilePatch] 一致）：只清退役行 id 的 `disabled: true`；不新增任何
   * disable；用户独有条目与自建 profile 条目不动；改前留同目录 `.pre-<版本>.bak`（回滚路径）；
   * 改动逐条进开发日志；每版本只跑一次（幂等标记），失败不阻塞启动。
   */
  private fun repairProfilePatch() {
    // 两条**独立**的自愈，各自有自己的幂等标记：
    //  · 退役行 disabled 残留与退役工厂插件条目（apk #214 / 0.14.8 undo 退役）：标记 .profile-patch-repair-<version>；
    //  · 旧「单点」写法归一（0.14.2-fx-2，见 normalizeLegacyAgentDefaultModel）：标记 .profile-patch-normalize-<version>。
    //
    // **为什么必须独立标记**：本函数原先的早退（marker.exists()）语义是「本版本已修退役行」。
    // 若归一复用同一标记，则**已经装过同版本**的设备永远补不上这次新修复 —— 实测踩到：
    // 两台设备在装上含归一的包后，`merge` 因指纹已 fresh 而不跑、本函数因标记已存在而早退，
    // 于是 live patch 冷启动两次 md5 都不变（归一从未执行）。
    //
    // 更一般的教训（既有注释里已写过一次，见本文件下方 #214 段落）：
    // 「这类设备不一定再触发快照刷新（指纹未变则 merge 不跑），所以自愈必须在引擎读 profile
    //   之前做一次，不能只依赖 refreshSnapshot」—— 新增修复同样必须走这条通道。
    normalizeLegacySinglePointPatch()
    val marker = File(context.filesDir, ".profile-patch-repair-" + BuildConfig.VERSION_NAME)
    if (marker.exists()) return
    var failed = false
    try {
      val profilesRoot = File(File(homeDir, ".dsh"), "profiles")
      // review C8：只处置**工厂拥有的 profile**（出厂 seed 的 package.json 形态：name=dsh-profile-* +
      // dsh.profile 块）。旧实现遍历 profilesRoot 下全部目录，连用户自建 profile 也一并改写。
      val targets = (profilesRoot.listFiles() ?: emptyArray())
        .sortedBy { it.name }
        .filter { isFactoryOwnedProfile(it) }
        .map { File(it, "cordis.patch.yml") }
        .filter { it.isFile }
      var repaired = 0
      // issue #903：哪些退役条目被移除（含备份文件名），收齐后写进可导出诊断。
      val retiredReports = mutableListOf<String>()
      for (target in targets) {
        val live = try { target.readText() } catch (_: Throwable) { failed = true; continue }
        val result = FactoryProfilePatch.repairRetiredEntries(
          live,
          retiredFactories = FactoryProfilePatch.RETIRED_FACTORY_ENTRIES,
        )
        if (result.text == live) continue
        // 解析校验（review C8）：只允许移除退役行与退役工厂条目——其余 id 集合必须原样保留，否则不写。
        val before = FactoryProfilePatch.blockIds(live).toSet()
        val after = FactoryProfilePatch.blockIds(result.text).toSet()
        if (!after.containsAll(before - FactoryProfilePatch.RETIRED_DISABLED_ROW_IDS - FactoryProfilePatch.RETIRED_FACTORY_ENTRIES.keys)) {
          Log.w(TAG, "profile patch repair skipped (parse check failed): " + target.absolutePath)
          failed = true
          continue
        }
        // Each retirement attempt keeps its exact prior text in a unique, synchronized backup.
        // A failed backup or publication must leave the live profile untouched and retry next boot.
        val backup = File(target.parentFile, target.name + ".pre-" + BuildConfig.VERSION_NAME + "-" + java.util.UUID.randomUUID() + ".bak")
        try {
          java.io.FileOutputStream(backup).use { output ->
            output.write(live.toByteArray(Charsets.UTF_8))
            output.flush()
            output.fd.sync()
          }
          SnapshotTransaction.writeTextAtomic(target, result.text, "退役工厂配置") { candidate ->
            val requiredIds = before - FactoryProfilePatch.RETIRED_DISABLED_ROW_IDS - FactoryProfilePatch.RETIRED_FACTORY_ENTRIES.keys
            require(FactoryProfilePatch.blockIds(candidate).toSet().containsAll(requiredIds)) {
              "retirement would remove an unrelated profile entry"
            }
          }
        } catch (t: Throwable) {
          failed = true
          Log.w(TAG, "profile patch repair write failed (old profile retained; retried next boot): " + target.absolutePath, t)
          continue
        }
        repaired++
        FactoryProfilePatch.retiredRemovalReport(before, after, backup.name)?.let { retiredReports += it }
        LogCollector.log(
          TAG,
          "profile patch repaired (" + (target.parentFile?.name ?: "?") + "): " +
            result.changes.joinToString(" | ") + " ; backup=" + backup.name,
        )
      }
      if (failed) {
        // review C8：部分失败不写 marker → 下次启动重试（旧实现失败后本版内不再重试）。
        LogCollector.log(TAG, "profile patch repair deferred (partial failure; retried next start)")
      } else {
        marker.writeText("repaired=" + repaired + " targets=" + targets.size + " at " + System.currentTimeMillis() + "\n")
        if (repaired > 0 && retiredReports.isNotEmpty()) {
          // issue #903：退役是**设计行为**，但此前只进开发日志 → 用户每次更新后都以为是 bug、
          // 手工加回去、下次再被移除。这里写进**可导出诊断**（诊断包可见），
          // 文案刻意用「已退役」而不是「删除你的配置」，并附备份文件名便于回看差异。
          LogCollector.writeBootDiag(
            context,
            "profile-patch-retire",
            "已退役条目被移除（设计行为，非用户配置损坏）：" + retiredReports.joinToString("; "),
          )
        }
        if (repaired > 0) {
          LogCollector.log(TAG, "profile patch repair (apk #214): " + repaired + " profile(s) cleaned; marker=" + marker.name)
        }
      }
    } catch (t: Throwable) {
      Log.w(TAG, "profile patch repair failed (non-fatal)", t)
    }
  }

  /**
   * 旧「单点」写法归一（0.14.2-fx-2）的**启动前置**通道。
   *
   * 为什么不能只挂在 [FactoryProfilePatch.merge]：那条链只在**快照刷新**时跑
   * （`if (snapshotFresh()) return true` 早退）—— 指纹已 fresh 的设备永远拿不到修复。
   * 实测：两台设备装上含归一的包后，冷启动两次 live patch md5 均不变。
   *
   * 安全面：沿用本函数既有的三件套（`.pre-<version>.bak` 备份 / 原子写 / 解析校验），
   * 不新增第二条落盘路径。
   *
   * 幂等：**独立**标记 `.profile-patch-normalize-<version>`（不复用退役行那个标记）。
   * 失败不写标记 ⇒ 下次启动重试；异常一律不阻塞启动。
   */
  private fun normalizeLegacySinglePointPatch() {
    val marker = File(context.filesDir, ".profile-patch-normalize-" + BuildConfig.VERSION_NAME)
    if (marker.exists()) return
    var failed = false
    var normalized = 0
    try {
      val profilesRoot = File(File(homeDir, ".dsh"), "profiles")
      val targets = (profilesRoot.listFiles() ?: emptyArray())
        .sortedBy { it.name }
        .filter { isFactoryOwnedProfile(it) }
        .map { File(it, "cordis.patch.yml") }
        .filter { it.isFile }
      for (target in targets) {
        val live = try { target.readText() } catch (_: Throwable) { failed = true; continue }
        if (FactoryProfilePatch.legacyMobileConfigLines(live).isEmpty()) continue // 不满足形态 ⇒ 不动
        val result = FactoryProfilePatch.normalizeLegacyAgentDefaultModel(live)
        if (result.text == live) continue // 条件不满足 ⇒ 零改动
        // 结构化校验（Lead 四条）：id 集合、上游无 disabled、用户 config 逐行保留、可解析。
        val why = FactoryProfilePatch.verifyNormalization(live, result.text)
        if (why != null) {
          Log.w(TAG, "profile patch normalize skipped (verify failed): " + target.absolutePath + " -> " + why)
          failed = true
          continue
        }
        // Protect the original first; classify and prune only after publication has returned.
        val backup = try {
          ProfileNormalizationPublication.publish(target, live) {
            // #1057：旧实现是固定名 .normalize.tmp + renameTo 失败回退直写 target。
            // 这里的目标是引擎加载的 cordis.patch.yml，半份 YAML 会让 profile 整段失效。
            AtomicFileReplace.writeText(target, result.text)
          }
        } catch (t: Throwable) {
          failed = true
          Log.w(TAG, "profile patch normalize attempt failed (original protected; retried next boot): " + target.absolutePath, t)
          continue
        }
        normalized++
        LogCollector.log(
          TAG,
          "profile patch normalized (" + (target.parentFile?.name ?: "?") + "): " +
            result.changes.joinToString(" | ") + " ; backup=" + backup.name,
        )
      }
      if (failed) {
        LogCollector.log(TAG, "profile patch normalize deferred (partial failure; retried next start)")
      } else {
        marker.writeText("normalized=" + normalized + " targets=" + targets.size + " at " + System.currentTimeMillis() + "\n")
        if (normalized > 0) {
          LogCollector.log(TAG, "profile patch normalize (0.14.2-fx-2): " + normalized + " profile(s) migrated; marker=" + marker.name)
        }
      }
    } catch (t: Throwable) {
      Log.w(TAG, "profile patch normalize failed (non-fatal)", t)
    }
  }

  private fun repairLegacyWebCorePins(): Boolean = runCatching {
    val profile = File(homeDir, ".dsh/profiles/web")
    if (!isFactoryOwnedProfile(profile)) return false
    val manifest = File(profile, "package.json")
    val original = manifest.readText()
    val parsed = org.json.JSONObject(original)
    val installedModules = File(usrDir, "lib/node_modules/@deepseek-ai/dsh/node_modules")
    val removed = ProfilePackageManifest.removeLegacyCorePins(parsed) { name ->
      runCatching {
        val bundled = org.json.JSONObject(File(installedModules, "$name/package.json").readText())
        bundled.optString("version").takeIf { bundled.optString("name") == name }
      }.getOrNull()
    }
    if (removed.isEmpty()) return false
    val backup = File(profile, "package.json.pre-core-pins-" + java.util.UUID.randomUUID() + ".bak")
    java.io.FileOutputStream(backup).use { output ->
      output.write(original.toByteArray(Charsets.UTF_8))
      output.fd.sync()
    }
    SnapshotTransaction.writeTextAtomic(manifest, parsed.toString(2) + "\n", "迁移旧版核心插件") {
      require(org.json.JSONObject(it).toString() == parsed.toString()) { "invalid migrated profile" }
    }
    LogCollector.writeBootDiag(context, "profile-core-pins-migrated",
      "Bundled plugins restored: " + removed.joinToString() + "; backup=" + backup.name)
    true
  }.getOrElse {
    LogCollector.writeBootDiag(context, "profile-core-pins-migration-failed", it.message.orEmpty())
    false
  }

  /** review C8：工厂拥有的 profile = 出厂 seed 形态（name=dsh-profile-* 且带 dsh.profile 块）。 */
  private fun isFactoryOwnedProfile(profileDir: File): Boolean {
    val pkg = File(profileDir, "package.json")
    if (!pkg.isFile) return false
    return try {
      val json = org.json.JSONObject(pkg.readText())
      json.optString("name").startsWith("dsh-profile-") &&
        json.optJSONObject("dsh")?.optJSONObject("profile") != null
    } catch (_: Throwable) {
      false
    }
  }

  private fun repairSettingsSeed() {
    try {
      val f = File(File(homeDir, ".dsh"), "settings.yaml")
      if (!f.exists()) return
      val src = f.readText()
      val lines = src.split("\n")
      val out = StringBuilder(src.length + 32)
      var changed = false
      for (i in lines.indices) {
        val line = lines[i]
        val m = Regex("^(llm-deepseek|llm-pi-ai):([ \t]*(#.*)?)$").find(line)
        if (m == null) {
          out.append(line).append('\n')
          continue
        }
        // 前瞻下一个非空行：缩进子键 = 合法映射（非 null），跳过不改。
        // 注意：缩进的【注释行】不构成子键（YAML 注释不参与结构）——fx-1 升级真机的存量
        // 坏 seed 正是「裸键 + 缩进注释」形态（2026-08-29 真机活体实锤），必须穿透注释继续判定。
        val next = lines.drop(i + 1)
          .firstOrNull { it.isNotBlank() && !it.trimStart().startsWith("#") }
        if (next != null && (next.startsWith(" ") || next.startsWith("\t"))) {
          out.append(line).append('\n')
          continue
        }
        when (m.groupValues[1]) {
          "llm-deepseek" -> out.append("llm-deepseek: {}")
          else -> out.append("llm-pi-ai:\n  providers: {}")
        }
        changed = true
        // 保留原行尾注释（如有）。
        val comment = m.groupValues[2]
        if (comment.isNotBlank()) out.append(' ').append(comment.trimStart())
        out.append('\n')
      }
      val fixed = out.toString().removeSuffix("\n")
      if (changed && fixed != src) {
        // #1609：settings.yaml 是引擎每次启动都读的文件，也是**唯一**修复坏裸键的路径。
        // 裸 writeText = 截断后直写：写回被杀 / 磁盘满 → 半份 YAML → 引擎 settings section
        // 解析失败——正是这条修复要治的症状被它自己放大。改走唯一原子写入口（同文件
        // publishFingerprint / publishOnlineIdentity 即此写法）。失败仍由本函数 catch(Throwable) 兜底。
        AtomicFileReplace.writeText(f, fixed)
        LogCollector.log(TAG, "settings.yaml repaired: bare null key -> object (0.13.0 seed migration)")
      }
    } catch (t: Throwable) {
      Log.w(TAG, "settings.yaml repair failed (non-fatal)", t)
    }
  }

  /**
   * Stop the engine (manual shutdown).
   *
   * Never drops a live handle: SIGTERM first, the full host grace window, then
   * SIGKILL. If the host still refuses to exit the handle is retained and the
   * caller is told the stop failed, so no second generation can be spawned on
   * top of it. After a forced stop the generation's process domain is reaped by
   * exact env token (see [OwnedEngineStop]); survivors stay in the ledger for the
   * next start instead of being silently reported as cleaned.
   */
  fun stopEngine(): Boolean {
    // The grace window is up to ~12s on a healthy host; blocking the UI thread here would ANR.
    if (android.os.Looper.myLooper() === android.os.Looper.getMainLooper()) {
      // True means the stop was accepted and is running off-thread — NOT that it finished.
      // [engineStopped] stays false and [lastStopNote] carries the outcome until it settles.
      engineStopped = false
      // Any spawn that starts meanwhile must not resurrect the engine the user is closing.
      EngineService.setUserShutdown(context, true)
      lastStopNote = "engine stop accepted; running in the background"
      stopInBackground("manual")
      return true
    }
    return stopEngineBlocking("manual")
  }

  /** True once the tracked host and its guest domain are proven gone. */
  @Volatile
  var engineStopped: Boolean = true
    private set

  /** Best-effort async stop; used where blocking the caller would ANR. */
  fun stopInBackground(reason: String) {
    Thread({ stopEngineBlocking(reason) }, "dsh-engine-stop").apply { isDaemon = true }.start()
  }

  internal fun stopEngineBlocking(reason: String): Boolean = synchronized(STOP_LOCK) {
    if (!acquireStartGuardForStop(STOP_START_WAIT_MS)) {
      lastStopNote = "stop deferred: an engine start is in progress"
      // A start that won the guard gets one more chance to be stopped after it publishes
      // its handle. Dropping the request here would leave the service shutting down with
      // a live engine (the user asked to close, the UI would be showing "stopping").
      if (EngineService.userShutdown) {
        lastStopNote = "stop queued: an engine start is in progress"
        stopAfterStartSettles(reason)
      }
      LogCollector.log(TAG, "engine stop could not take the start guard (start in progress)")
      return@synchronized false
    }
    try {
      val held = engineProcess
      val token = sharedEngineInstanceToken
      val stopper = OwnedEngineStop()
      // Record the domain while the host is still alive. The marker is on the runtime
      // allowlist, but a snapshot also covers an older runtime that stripped it.
      val domain = captureDomainForStop(stopper, token)
      // No snapshot = no attribution authority: signalling now could strand guests
      // with nothing left to identify them. Abort before anything is sent.
      if (held != null && (domain == null || token.isNullOrBlank())) {
        lastStopNote = "engine stop aborted: guest domain unknown (/proc unreadable); handle kept"
        return@synchronized false
      }
      // Persist members before the host is signalled. A failed write is a failed stop:
      // signalling now would lose the only record of the guest domain.
      if (domain != null && !token.isNullOrBlank()) {
        if (!persistDomain(token, domain)) {
          lastStopNote = "engine stop aborted: could not persist the guest domain (handle kept)"
          return@synchronized false
        }
      }
      if (held == null && !EngineProbe.portReachable(250)) {
        // Nothing tracked and nothing listening here, but an earlier generation's
        // guests may still be alive in this app domain: settle the ledger too.
        val ledgerClean = try {
          reapOlderGenerations(null)
        } catch (t: Throwable) {
          Log.e(TAG, "stop could not settle recorded generations", t)
          false
        }
        engineStopped = ledgerClean
        lastStopNote = if (ledgerClean) null else {
          "engine stopped, but a recorded generation's guest processes remain"
        }
        return@synchronized ledgerClean
      }
      if (held == null) {
        // A reachable listener with no owned handle is not ours to stop; never claim success.
        lastStopNote = "engine stop refused: " + EngineProbe.ENGINE_AUTHORITY +
          " is listening without an owned child handle"
        LogCollector.log(TAG, "engine stop refused (unowned listener)")
        return@synchronized false
      }
      // The tracked host exits first, then the exact recorded guest domain.
      val outcome = stopper.stopTracked(held.asOwnedStopHandle())
      if (!outcome.exited) {
        // Keep the handle: a wedged host must not become an invisible orphan.
        lastStopNote = "engine did not exit within the shutdown grace; handle retained"
        LogCollector.log(TAG, "engine stop incomplete: host still alive (pid kept, forced=" + outcome.forced + ")")
        return@synchronized false
      }
      engineProcess = null
      EngineEndpoint.invalidate()
      if (outcome.forced) LogCollector.log(TAG, "engine ignored the shutdown grace; forced SIGKILL")
      // Host gone but the guest domain is not settled yet: never report stopped here.
      engineStopped = false
      val reaped = reapGeneration(stopper, token, domain, reason)
      engineStopped = reaped
      if (!reaped) return@synchronized false
      LogCollector.log(TAG, "engine stopped (" + reason + ")")
      // Reset the cooldown after a manual stop: returning to the foreground should allow an immediate restart.
      EngineManager.lastStartAttemptAt = 0
      true
    } catch (t: Throwable) {
      lastStopNote = "engine stop failed: " + (t.message ?: t.javaClass.simpleName)
      Log.e(TAG, "engine stop failed; handle retained", t)
      false
    } finally {
      STARTING.set(false)
    }
  }

  /**
   * A start that is already publishing `engineProcess` must finish before a stop
   * looks at the handle; otherwise the stop could miss a child that appears one
   * instruction later. Bounded so shutdown never hangs behind a long refresh.
   */
  private fun acquireStartGuardForStop(budgetMs: Long): Boolean {
    val deadline = android.os.SystemClock.elapsedRealtime() + budgetMs
    while (true) {
      if (STARTING.compareAndSet(false, true)) return true
      val remaining = deadline - android.os.SystemClock.elapsedRealtime()
      if (remaining <= 0) return false
      try {
        Thread.sleep(minOf(STOP_START_STEP_MS, remaining))
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        return false
      }
    }
  }

  /** Bounded retry so a close request survives an in-flight start without a second stop path. */
  private fun stopAfterStartSettles(reason: String) {
    Thread {
      try {
        val deadline = android.os.SystemClock.elapsedRealtime() + 120_000L
        while (STARTING.get() && EngineService.userShutdown && android.os.SystemClock.elapsedRealtime() < deadline) {
          Thread.sleep(STOP_START_STEP_MS)
        }
        if (!STARTING.get() && EngineService.userShutdown) stopEngineBlocking("$reason-retry")
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
      }
    }.apply { isDaemon = true; name = "dsh-engine-stop-retry" }.start()
  }

  /** Ownership-aware HTTP/log/process probe used by startup, restart and auth recovery. */
  fun probeAvailability(timeoutMs: Int = 1_000): EngineProbe.EngineAvailability {
    val held = engineProcess
    if (held != null && !held.isAlive) {
      retireExitedHandle(held)
    }
    val managedAlive = engineProcess?.isAlive == true
    val tokenLine = runCatching { EngineAuth.tokenFromLog(context) != null }.getOrDefault(false)
    val httpCode = if ((managedAlive || tokenLine) && !EngineEndpoint.awaitingBind)
      runCatching { EngineProbe.check(timeoutMs).optInt("code", -1) }.getOrDefault(-1) else -1
    val reachable = EngineProbe.portReachable(timeoutMs)
    return EngineProbe.classifyEngineAvailability(httpCode, managedAlive, tokenLine, reachable).also {
      lastAvailability = it
    }
  }

  /** Stop only this process-owned child; an inferred HTTP listener is never kill authority. */
  fun stopOwnedEngine(): Boolean {
    // Do not wait behind a replacement and then stop its new child.
    synchronized(transactionStateLock) {
      if (snapshotRefreshing.get() || !STARTING.compareAndSet(false, true)) return false
    }
    return try {
      stopOwnedEngineGuarded()
    } finally {
      STARTING.set(false)
    }
  }

  private fun stopOwnedEngineGuarded(): Boolean {
    val availability = probeAvailability(500)
    val trackedAlive = engineProcess?.isAlive == true
    if (availability == EngineProbe.EngineAvailability.PORT_FOREIGN ||
      (availability == EngineProbe.EngineAvailability.OUR_HTTP && !trackedAlive)) {
      lastStartRefusal = "端口监听进程没有本壳持有的子进程句柄；为保护未归属进程，拒绝停止或重启"
      LogCollector.log(TAG, "stop refused (unowned listener: " + availability + ")")
      return false
    }
    if (!trackedAlive) return !EngineProbe.portReachable(250) && reapOlderGenerations(null)
    if (!EngineProbe.canStopTrackedEngine(availability, trackedAlive)) return false
    return killExistingEngine() == ReplacementStop.CLEAN
  }

  /**
   * EngineProcessAlive retains its historical watchdog semantics: a reachable TCP port is enough
   * to defer cold-start timeout; destructive actions must use [probeAvailability] instead.
   */
  fun engineProcessAlive(): Boolean {
    val held = engineProcess
    if (held != null && held.isAlive) return true
    if (held != null && !held.isAlive) {
      retireExitedHandle(held)
    }
    if (held == null) {
      // 句柄丢失（看门狗曾被 fork 或孤儿）：以端口可达性兜底判定。
      // #118 根因3（2026-09）：HTTP 未就绪 ≠ 引擎死亡（冷启动/慢响应实测 3061ms），
      // 必须用端口级 TCP 判定，否则兜底探活把启动中的引擎误判死亡 → 误生成诊断包。
      return EngineProbe.portReachable(1000)
    }
    return false
  }

  /**
   * 仅看本进程托管的子进程句柄是否活着（不退回端口可达性兜底）。
   * 用于「端口归属」判据：[engineProcessAlive] 在无句柄时以端口可达性兜底，
   * 对 DEGRADED_HTTP（端口必然可连）恒为 true，会让「端口被他人占用」否决永不触发（#1576）。
   */
  internal fun trackedChildAlive(): Boolean = engineProcess?.isAlive == true

  /** Activity boot polling also waits for another manager's accepted pre-spawn request.
   * This is separate from process liveness: watchdog/ownership callers must never
   * treat an in-flight request as evidence that a child exists. */
  internal fun engineBootMayContinue(): Boolean = observeBootContinuation(
    startupInProgress = { STARTING.get() },
    processAlive = { engineProcessAlive() },
  )

  private enum class ReplacementStop { CLEAN, PORT_BUSY, UNSETTLED }

  /** Only a proven-clean host and guest domain permits a different listener to win the port. */
  private fun killExistingEngine(): ReplacementStop {
    val held = engineProcess ?: return ReplacementStop.UNSETTLED
    val token = sharedEngineInstanceToken
    val oldPort = EngineEndpoint.port
    val stopper = OwnedEngineStop()
    val domain = captureDomainForStop(stopper, token)
    if (domain == null || token.isNullOrBlank() || !persistDomain(token, domain)) {
      lastStartRefusal = "上一代引擎的 guest 进程归属无法确认或记录，保留句柄并拒绝重启"
      return ReplacementStop.UNSETTLED
    }
    val outcome = stopper.stopTracked(held.asOwnedStopHandle())
    if (!outcome.exited) {
      lastStartRefusal = "本壳旧引擎尚未退出，拒绝重复启动（保留句柄）"
      return ReplacementStop.UNSETTLED
    }
    engineProcess = null
    EngineEndpoint.invalidate()
    if (outcome.forced) LogCollector.log(TAG, "killExistingEngine: grace expired, forced SIGKILL")
    if (!reapGeneration(stopper, token, domain, "restart")) {
      lastStartRefusal = lastStopNote ?: "上一代引擎的 guest 进程未确认退出；拒绝启动新引擎"
      return ReplacementStop.UNSETTLED
    }
    // invalidate() made the public endpoint unbound. Check only the captured port, without auth.
    return if (EngineProbe.localPortReachable(oldPort, 250)) ReplacementStop.PORT_BUSY else ReplacementStop.CLEAN
  }

  /** Record the pre-signal domain; a snapshot failure is itself a stop failure. */
  private fun captureDomainForStop(stopper: OwnedEngineStop, token: String?): List<OwnedEngineStop.Member>? {
    val domain = stopper.captureDomain(listOfNotNull(token))
    if (domain == null) {
      lastStopNote = "engine stop failed: /proc could not be read, guest ownership unknown"
      LogCollector.log(TAG, "engine stop: domain capture failed (/proc unreadable)")
    }
    return domain
  }

  /**
   * Reap this generation and report the truth. Returns true only when nothing of
   * it survives; otherwise the ledger keeps the generation and the caller must
   * not spawn. Nothing is inferred from process names or a whole-UID sweep.
   */
  private fun reapGeneration(
    stopper: OwnedEngineStop,
    token: String?,
    domain: List<OwnedEngineStop.Member>?,
    reason: String,
  ): Boolean {
    val ledger = stopLedger()
    if (domain == null) {
      if (!token.isNullOrBlank()) runCatching { ledger.recordGeneration(token) }
      lastStopNote = "engine stop incomplete: guest domain could not be verified"
      return false
    }
    val fresh = stopper.captureDomain(listOfNotNull(token)) ?: run {
      lastStopNote = "engine stop incomplete: guest domain cannot be refreshed"
      return false
    }
    val members = (domain + fresh).distinctBy { it.pid to it.startTime }
    val outcome = try {
      stopper.reap(members)
    } catch (t: Throwable) {
      Log.w(TAG, "engine domain reap failed", t)
      if (!token.isNullOrBlank()) {
        runCatching {
          ledger.recordGeneration(token)
          ledger.recordDomain(token, members)
        }.onFailure { writeError ->
          Log.e(TAG, "could not keep the unsettled generation in the ledger", writeError)
        }
      }
      lastStopNote = "engine stop incomplete: reap threw " + t.javaClass.simpleName
      return false
    }
    if (outcome.terminated.isNotEmpty() || outcome.killed.isNotEmpty()) {
      LogCollector.log(
        TAG,
        "engine domain reap ($reason): term=" + outcome.terminated.joinToString(",") +
          " kill=" + outcome.killed.joinToString(","),
      )
    }
    if (!outcome.clean) {
      if (!token.isNullOrBlank()) {
        runCatching {
          ledger.recordGeneration(token)
          ledger.recordDomain(token, members.filter { it.pid in outcome.survivors || it.pid in outcome.unverified })
        }.onFailure { writeError ->
          Log.e(TAG, "could not keep surviving members in the ledger", writeError)
        }
      }
      lastStopNote = "engine stop incomplete (" + reason + "): survivors=" + outcome.survivors.joinToString(",") +
        " unverified=" + outcome.unverified.joinToString(",") + (outcome.error?.let { " error=" + it } ?: "")
      LogCollector.log(TAG, lastStopNote!!)
      return false
    }
    val remaining = stopper.captureDomain(listOfNotNull(token))
    if (remaining == null || remaining.isNotEmpty()) {
      if (!token.isNullOrBlank() && remaining != null) ledger.recordDomain(token, remaining)
      lastStopNote = "engine stop incomplete: late guest descendants remain; retry shutdown"
      return false
    }
    if (!token.isNullOrBlank()) {
      try {
        ledger.remove(token)
      } catch (t: Throwable) {
        // Nothing survives, but the ledger still claims this generation: next start
        // will re-verify it (cheap) rather than spawn on an unknown domain.
        Log.e(TAG, "could not clear a settled generation from the ledger", t)
      }
    }
    lastStopNote = null
    return true
  }

  private fun stopLedger(): EngineStopLedger = EngineStopLedger(File(context.filesDir, STOP_LEDGER_NAME))

  /** Ledger persistence that must succeed before anything is signalled. */
  private fun persistDomain(token: String, domain: List<OwnedEngineStop.Member>): Boolean {
    return try {
      val ledger = stopLedger()
      ledger.recordGeneration(token)
      ledger.recordDomain(token, domain)
      true
    } catch (t: Throwable) {
      Log.e(TAG, "could not persist the engine guest domain", t)
      lastStopNote = "engine stop aborted: ledger write failed (" + t.javaClass.simpleName + ")"
      false
    }
  }

  /**
   * Startup-side settlement. Only the token this process still owns is excluded
   * (a live tracked host), because reaping it would kill a healthy engine.
   * Every recorded generation is otherwise a candidate, including the newest:
   * after a Java-process restart the old host may already be dead while its
   * guest tools survive. Since the marker is on HOST_ENV_ALLOWLIST, those
   * descendants are found by exact token even after setsid, with no reliance on
   * a pre-death snapshot. Anything not proven clean blocks the spawn.
   */
  internal fun reapOlderGenerations(currentToken: String?): Boolean {
    val ledger = stopLedger()
    // The spawn branch is only reached when no usable owned engine exists, so the
    // newest generation is a candidate; excluding it would leak its guest domain.
    val entries = try {
      ledger.read().filter { it.token != currentToken }
    } catch (t: Throwable) {
      // An unreadable ledger may hide a previous generation's guests: block the spawn.
      lastStartRefusal = "引擎代际账本不可读（" + t.javaClass.simpleName + "）；拒绝启动以免叠加 guest 进程"
      Log.e(TAG, "engine stop ledger unreadable; spawn blocked", t)
      return false
    }
    if (entries.isEmpty()) return true
    val stopper = OwnedEngineStop()
    var clean = true
    for (entry in entries) {
      val discovery = stopper.captureDomain(listOf(entry.token))
      if (discovery == null) {
        clean = false
        continue
      }
      // Ledger members keep their recorded starttime+uid (pid reuse is rejected);
      // fresh discovery adds anything still carrying this exact token.
      val members = (entry.members + discovery.filter { d -> entry.members.none { it.pid == d.pid } })
      val outcome = try { stopper.reap(members) } catch (_: Throwable) { null }
      if (outcome == null || !outcome.clean || stopper.captureDomain(listOf(entry.token))?.isEmpty() != true) {
        clean = false
        LogCollector.log(TAG, "startup stop settlement incomplete for a previous generation; spawn blocked")
      } else {
        try {
          ledger.remove(entry.token)
        } catch (t: Throwable) {
          // Settled in the process table but not in the ledger: still not a clean start.
          clean = false
          Log.e(TAG, "could not remove a settled generation from the ledger", t)
        }
      }
    }
    return clean
  }

  /** Reset the 90s cooldown window: auto-undo (config rollback) or user retry
   *  must be allowed to start the engine immediately. Manual stop already does this. */
  fun resetCooldown() {
    EngineManager.lastStartAttemptAt = 0
  }

  /**
   * Update-manager-v2 probe state machine (PRD F3.2/F1.10): after an online
   * snapshot swap, `usr-old` is kept and `.update-pending` is set. Each engine
   * probe result feeds this: N consecutive healthy ticks finalize (delete the
   * old runtime); a pending window that never turns healthy rolls back to the
   * previous runtime (second-layer fallback; the F3 plugin layer stays in
   * charge of config/plugin-code rollbacks). Never throws.
   */
  fun onEngineProbe(healthy: Boolean) {
    val pending = File(context.filesDir, ".update-pending")
    if (!pending.exists()) {
      updateHealthTicks = 0
      return
    }
    val marker = SnapshotTransaction.readMarker(context.filesDir)
    if (marker?.phase == SnapshotTransaction.Phase.UNKNOWN || marker?.purpose == SnapshotTransaction.Purpose.UNKNOWN) {
      updateHealthTicks = 0
      Log.e(TAG, "update health confirmation blocked by unknown transaction marker; recovery source retained")
      return
    }
    if (marker?.purpose == SnapshotTransaction.Purpose.ONLINE_UPDATE &&
      marker.phase == SnapshotTransaction.Phase.ONLINE_COMMITTED) {
      applyRecovery(SnapshotTransaction.recover(context.filesDir, SnapshotTransaction.stageRoot(context.filesDir), usrDir, homeDir, ::liveRuntimeComplete))
      return
    }
    val acceptedHealth = if (healthy && marker?.purpose == SnapshotTransaction.Purpose.ONLINE_UPDATE) {
      // HTTP readiness alone can commit a candidate whose required Android/product loaders
      // failed to register. Reuse the same read-only inventory + preset + session/catalog
      // proof used by Soft promotion; provider execution/permissions are intentionally excluded.
      val hard = PluginMounts.ensureHard(context, marker.fingerprint)
      hard != null && EngineProbe.completeSoftHealth(context, hard)
    } else healthy
    if (acceptedHealth) {
      updateHealthTicks++
      if (updateHealthTicks >= UPDATE_CONFIRM_TICKS) {
        if (SnapshotTransaction.readMarker(context.filesDir)?.purpose == SnapshotTransaction.Purpose.ONLINE_UPDATE) {
          try {
            if (!commitOnlineUpdateIfPending()) {
              Log.e(TAG, "online runtime health confirmation could not finalize transaction; journal retained")
              return
            }
          } catch (t: Throwable) {
            Log.e(TAG, "online runtime health confirmation failed; journal retained", t)
            return
          }
        } else {
          // Migrate the legacy pending-update fingerprint into the explicit freshness record before
          // clearing its only probation marker. Keep usr-old as the legacy recovery source.
          val committed = liveFingerprint()
          if (bundledFingerprint().isNotEmpty() && Regex("[0-9a-fA-F]{64}").matches(committed)) {
            try { writeOnlineSnapshotIdentity(bundledFingerprint(), committed) } catch (t: Throwable) {
              Log.e(TAG, "legacy online update identity migration failed; pending state retained", t)
              return
            }
          }
        }
        pending.delete()
        File(context.filesDir, ".update-pending-at").delete()
        updateHealthTicks = 0
        LogCollector.log(TAG, "update confirmed")
      }
    } else {
      updateHealthTicks = 0
      val at = File(context.filesDir, ".update-pending-at").takeIf { it.exists() }?.readText()?.trim()?.toLongOrNull()
      if (at != null && System.currentTimeMillis() - at > UPDATE_ROLLBACK_MS && !watchdogBootObserved()) {
        if (rollbackToOld()) {
          pending.delete()
          File(context.filesDir, ".update-pending-at").delete()
        }
      }
    }
  }

  /** Swap the current runtime back to the kept previous one; restarts the engine from it. */
  private fun rollbackToOld(): Boolean {
    val marker = SnapshotTransaction.readMarker(context.filesDir)
    if (marker?.purpose == SnapshotTransaction.Purpose.ONLINE_UPDATE) {
      if (!rollbackOnlineRuntime()) return false
      lastStartAttemptAt = 0
      try { startEngine() } catch (_: Throwable) { }
      return true
    }
    val usr = File(context.filesDir, "usr")
    val old = File(context.filesDir, "usr-old")
    if (!old.exists()) return false
    try {
      val broken = File(context.filesDir, "usr-broken")
      SnapshotFs.deletePath(broken)
      if (usr.exists()) usr.renameTo(broken)
      if (old.renameTo(usr)) {
        LogCollector.log(TAG, "update rolled back to previous runtime; restarting engine")
        EngineManager.lastStartAttemptAt = 0 // allow an immediate restart (no cooldown stall)
        try { startEngine() } catch (_: Throwable) {
        }
        return true
      } else {
        // Rollback of the rollback: the failed old-swap left no usr — put the broken new one back.
        if (!usr.exists() && broken.exists()) broken.renameTo(usr)
        Log.e(TAG, "update rollback failed; usr restored from usr-old: " + usr.exists())
        return false
      }
    } catch (t: Throwable) {
      Log.e(TAG, "update rollback threw", t)
      return false
    }
  }

  internal fun rollbackOnlineRuntime(): Boolean {
    val marker = SnapshotTransaction.readMarker(context.filesDir)
      ?.takeIf { it.purpose == SnapshotTransaction.Purpose.ONLINE_UPDATE } ?: return false
    val result = SnapshotTransaction.rollbackOnlineUpdate(
      context.filesDir, SnapshotTransaction.stageRoot(context.filesDir), usrDir, homeDir, marker,
    )
    if (!result.ok) {
      Log.e(TAG, "online update rollback failed; journal and previous runtime retained: " + result.failures.joinToString(", "))
      return false
    }
    writeFingerprint(marker.priorFingerprint)
    SnapshotFs.deletePathStrict(File(context.filesDir, ".update-pending"))
    SnapshotFs.deletePathStrict(File(context.filesDir, ".update-pending-at"))
    SnapshotTransaction.clearMarker(context.filesDir)
    onlineUpdateActive.set(false)
    updateHealthTicks = 0
    return true
  }

  internal fun abortOnlineUpdate(): Boolean {
    val marker = SnapshotTransaction.readMarker(context.filesDir)
      ?.takeIf { it.purpose == SnapshotTransaction.Purpose.ONLINE_UPDATE } ?: return true
    val recovery = SnapshotTransaction.recover(context.filesDir, SnapshotTransaction.stageRoot(context.filesDir), usrDir, homeDir, ::liveRuntimeComplete)
    applyRecovery(recovery)
    return SnapshotTransaction.readMarker(context.filesDir) == null
  }

  /**
   * 设备物理总内存（MB）；读不到时返回 0，由 [engineHeapMb] 退回下限（宁可给足，不编造）。
   *
   * 用 ActivityManager.MemoryInfo.totalMem 而不是 /proc/meminfo：前者是应用可直接读的 API，
   * 不必依赖 procfs 在 Android 10+ 上的可见性收紧（实测读不到时返回 0 并按下限处理）。
   */
  private fun deviceTotalRamMb(): Int {
    val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return 0
    return try {
      val info = ActivityManager.MemoryInfo()
      am.getMemoryInfo(info)
      (info.totalMem / (1024L * 1024L)).toInt()
    } catch (_: Throwable) {
      0
    }
  }

  /**
   * 当前 profile 的 `node_modules/.bin`；目录不在（还没装过任何插件）时返回 null。
   *
   * profile 名取 [PluginMounts.PROFILE]——壳侧「当前 profile」的唯一真源（与
   * `PATCH_REL` / `DSH_UNDO_PROFILE` 同源）。这里**不新写 profile 名字面量**：
   * 引擎 argv 里的 `web` 与磁盘目录必须始终是同一条来源，否则某天换 profile 就会出现
   * 「引擎跑 A、PATH 指向 B」这种没人能一眼看出来的错配。
   */
  private fun activeProfileBinDir(): File? =
    File(File(File(homeDir, ".dsh"), "profiles/" + PluginMounts.PROFILE), "node_modules/.bin")
      .takeIf { it.isDirectory }

  /**
   * Snapshot environment shared by engine/console/log processes (PATH/LD_LIBRARY_PATH/HOME/DSH_HOME/
   * TERMUX_* injected explicitly — the snapshot is self-sufficient, no Termux app needed). Idempotent:
   * safe to call repeatedly (ensurePrivateDshData and the TMPDIR mkdirs are both idempotent).
   */
  private val pinnedLinuxManifest by lazy {
    try {
      context.assets.open("linux-release.json").bufferedReader().use { it.readText() }
    } catch (_: java.io.FileNotFoundException) {
      ""
    }
  }

  fun shellEnv(): Map<String, String> {
    val preload = File(usrDir, "lib/libtermux-exec-ld-preload.so")
    // Cert paths hardcoded at Termux package build time (/data/data/com.termux/...) break after the
    // PREFIX relocation; relocate-snapshot.py doesn't rewrite ELF, so env vars cover the functional
    // paths — curl/wget/git https CA validation depends on them (v0.12.3-FX-2).
    val cert = File(usrDir, "etc/tls/cert.pem").takeIf { it.exists() }
    val certEnv = if (cert != null) {
      mapOf(
        "SSL_CERT_FILE" to cert.absolutePath,
        "CURL_CA_BUNDLE" to cert.absolutePath,
        "GIT_SSL_CAINFO" to cert.absolutePath,
        // 快照 node 编译期硬编码 OpenSSL 配置路径 /data/data/com.termux/...（app 域不可读）：
        // 不注入则任何 node/npm 子进程启动即 OpenSSL configuration error 退出（agent 工具调用
        // npm/node 全部失败，引擎本体侥幸存活）。与 UndoGate/AdbState 同一修复（坑 #5 统一到
        // 引擎级 env，覆盖 agent 所有工具子进程，2026-08-24 真机实测实锤）。
        "OPENSSL_CONF" to File(usrDir, "etc/tls/openssl.cnf").absolutePath,
      )
    } else emptyMap()
    return mapOf(
      "PATH" to enginePath(usrDir, activeProfileBinDir()),
      "LD_LIBRARY_PATH" to (usrDir.absolutePath + "/lib"),
      "HOME" to homeDir.absolutePath,
      // 0.14.2 D13：侧边栏「新建终端」的默认 shell。上游 subprocess-local 的
      // terminalEnvironment() 取 process.env.SHELL ?? os.userInfo().shell，而快照的 NSS 把
      // userInfo().shell 解析成 **Termux 编译期前缀**（实测 /data/data/com.termux/files/usr/bin/bash，
      // 本应用域不可达）→ 终端创建直接失败：
      //   subprocess-local: command "/data/data/com.termux/files/usr/bin/bash" is not an executable file
      // 壳侧是唯一能注入引擎 env 的一方，故在此显式钉住快照内 bash（与 PATH 同源）。
      // 不改上游（铁律：上游零改动）；SHELL 全仓仅这一个消费点（subprocess-local:258）。
      "SHELL" to File(usrDir, "bin/bash").absolutePath,
      // DSH_HOME always stays in the private domain (FUSE forbids symlinks, so the public domain
      // can't maintain the profiles/node_modules flat fallback); all runtime user data lives in private
      // files/home/.dsh, and public Documents/dshdata is only the export repo.
      "DSH_HOME" to ensurePrivateDshData().absolutePath,
      // 0.14.1 块K ③（反馈三）：从 shell 执行 `dsh plugin add` 必失败 —— ERR_PNPM_UNEXPECTED_STORE。
      // 现象：node_modules 链自 `/data/user/0/…/.local/share/pnpm/store/v10`，pnpm 却想用
      // `/data/data/…/.local/share/pnpm/store/v10`；两路径 **inode 相同**（用户实测 719892）
      // —— 同一目录的两种写法（`/data/data` 与 `/data/user/0` 在本机实测同 inode）。
      //
      // 真因：pnpm 的 store 位置由它自己按 CWD/HOME 推导，而 shell 的 CWD（`files/home`）与
      // 记录进 node_modules 元数据时的写法可能不同 → 两条写法指向同一目录却字符串不等，
      // pnpm 判定「store 变了」直接拒绝安装（引擎内安装走同一 HOME，故不受影响）。
      //
      // 修法（用户建议二选一中的「显式设置 pnpm store-dir」）：**显式钉住** store 目录，
      // 且与 HOME 同源派生（见 [pnpmStoreDir]）——pnpm 不再自己猜，两条路径必然同一字符串。
      "npm_config_store_dir" to pnpmStoreDir(homeDir),
      // 0.13.8 #183：引擎子进程读取键盘广播 nonce 的路径基（manage 插件 --es auth 随广播携带）
      "DSH_FILES_DIR" to context.filesDir.absolutePath,
      // Use the same Android user and package as DeviceControlService, including secondary users.
      "DSH_ADB_PREFS_PATH" to File(context.applicationInfo.dataDir, "shared_prefs/dsh-adb.xml").absolutePath,
      // The Linux runtime's glibc loader cannot be execve'd from app data: an
      // app process on targetSdk >= 29 may only execute apk_data_file. Ship it
      // as lib/<abi>/libbionilux-loader.so and point the runtime at the
      // directory Android installs those files into.
      // Absent (empty) when the package carries no native libraries; the
      // runtime then keeps its rootfs fallback instead of failing.
      "DSH_NATIVE_LIB_DIR" to (context.applicationInfo.nativeLibraryDir ?: ""),
      "DSH_LINUX_PINNED_MANIFEST" to pinnedLinuxManifest,
      // os.tmpdir() falls back to the baked-in Termux tmp on Android
      // (unwritable from the app domain); keep spill inside filesDir.
      "TMPDIR" to File(homeDir, "tmp").apply { mkdirs() }.absolutePath,
      // Android 16 forbids exec of app-data ELF regardless of targetSdk
      // (observed on Android 16/vivo: direct exec EACCES even at targetSdk
      // 34). Termux's execve hook re-routes denied execs through
      // /system/bin/linker64 (same mechanism as JNI libs); the snapshot
      // ships libtermux-exec-*-ld-preload.so. The hook only rewrites for
      // untrusted_app_25/27 SELinux domains, so force mode is required.
      "LD_PRELOAD" to preload.absolutePath,
      "TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE" to "force",
      "TERMUX_EXEC__EXECVE_CALL__INTERCEPT" to "1",
      "TERMUX__ROOTFS" to usrDir.parentFile.absolutePath,
      "TERMUX__PREFIX" to usrDir.absolutePath,
      "TERMUX_APP__DATA_DIR" to context.filesDir.parentFile.absolutePath,
      "TERMUX_APP__LEGACY_DATA_DIR" to PrefixRelocation.legacyDataDir(context.filesDir.parentFile?.absolutePath ?: context.filesDir.absolutePath, context.packageName, PrefixRelocation.currentUserFromUid(android.os.Process.myUid())),
      "TERMUX_VERSION" to BuildConfig.TERMUX_VERSION,
      // 版本口径单一来源（2026-09-10 用户定例）：壳侧 UI/桥/诊断都读 BuildConfig.VERSION_NAME，
      // 引擎侧插件（如 android-linux-env 导出的环境配方）一律读这两个环境变量，
      // 不许再出现「界面显示 0.13.x 而插件里写 0.13.0」这类内部口径分裂。
      "DSH_APP_VERSION" to BuildConfig.VERSION_NAME,
      "DSH_DEBUG_BUILD" to if (BuildConfig.DEBUG) "1" else "0",
      "DSH_APP_VERSION_CODE" to BuildConfig.VERSION_CODE.toString(),
      // Directory-picker endpoint auth token (validated by the web-compat plugin via x-dsh-pick-token).
      "DSH_PICK_TOKEN" to (pickToken ?: ""),
      // Use the current user's primary public root; a blank value keeps the existing SAF route.
      "DSH_LEGACY_WORKSPACE_ROOT" to if (android.os.Build.VERSION.SDK_INT < 30) {
        Environment.getExternalStorageDirectory().absolutePath
      } else "",
      // 0.14.0：内置 adb 退役——DSH_ADB_* 授权快照不再注入（引擎侧特权面改由 Shizuku 承载，
      // 就绪事实经控制队列 caps.shizuku 实时上报，不再有启动期快照与活体两套口径）。
      // Vision backend (Qwen-VL) API key: read from a private file rather than hardcoded in source.
      "DASHSCOPE_API_KEY" to (File(context.filesDir, "dashscope-key.txt").takeIf { it.exists() }?.readText()?.trim() ?: ""),
      // DeepSeek 官方 provider（dsh-llm-deepseek，provider=deepseek-official）：同模式私有文件注入。
      "DEEPSEEK_API_KEY" to (File(context.filesDir, "deepseek-key.txt").takeIf { it.exists() }?.readText()?.trim() ?: ""),
      // Main engine injects a snapshot-generational NODE_COMPILE_CACHE in startEngine() so
      // console/helper subprocesses do not pollute or evict core engine bytecode caches.
      // C1（P-AC-03 / §7.2）：libuv 线程池默认 4——fs/crypto/zlib/dns 全挤在这 4 条线程上。
      // 显式取 min(8, cores)（见 uvThreadPoolSize）：零产品语义改动，引擎与所有工具子进程
      // 经 shellEnv() 一并继承。判据：子进程回读 process.env.UV_THREADPOOL_SIZE = min(8, cores)。
      "UV_THREADPOOL_SIZE" to uvThreadPoolSize(Runtime.getRuntime().availableProcessors()).toString(),
      // 引擎 V8 老生代上限（0.14.8 堆下限）：**此前无人管理**——不设标志时 V8 只按物理内存推导，
      // 小内存设备上推出来的上限可能小到引擎 boot 期就 OOM（社区反馈「JavaScript 堆太小导致启动失败」）。
      // 这里显式给出自适应值（见 engineHeapMb）：设备总内存的一半、下限 512MB、上限 4096MB。
      // 上限取 1024 会让「一半内存」分支在所有真机上被截断（0.14.8 缺陷），见 ENGINE_HEAP_CAP_MB。
      // 用 NODE_OPTIONS 而不是 argv，是因为 argv 会**覆盖** NODE_OPTIONS，二者不能同时表达同一件事；
      // 而 NODE_OPTIONS 还顺带覆盖所有经 shellEnv() 派生的子进程（工具子进程 / 控制台 / UndoGate）。
      // 实测口径：--max-old-space-size=N ⇒ heap_size_limit = N + 96MB；引擎最小可用堆约 70MB。
      // 读不到设备内存时退回下限，保证「任何设备都够启动」而不是编造一个值。
      "NODE_OPTIONS" to heapOptionFrom(engineHeapMb(deviceTotalRamMb())),
    ) + certEnv +
      // issue #963 第 3 步：用户 Python 包的**落点重定向**。
      // `usr` 是整目录 rename 替换的，`pip install` 默认写进去必丢；设 PIP_USER + PYTHONUSERBASE
      // 让 pip 落到 `<files>/python-packages/lib/python3.X/site-packages`（在 usr 之外），
      // 且 user site 本来就在 sys.path 上 ⇒ **不需要 PYTHONPATH**，pip list --user / uninstall 仍可用。
      //
      // 为什么放在 shellEnv() 而不是 startEngine 的局部 map：这条口径必须对**所有**经 shellEnv()
      // 派生的子进程一致（控制台 / RepairTools / SourceSettings / UndoGate），否则用户在控制台里
      // `pip install` 会继续写进 usr、下次刷新照丢——正是本 issue 的原始形态。
      //
      // 只在目录建成功时才设（PythonPackages.environment 的契约）：PYTHONUSERBASE 指向不存在的
      // 目录时 user site **不进 sys.path**，设了等于没设，还会让旧默认 user site 一起失联。
      PythonPackages.environment(context.filesDir, usrDir)
  }

  internal fun activeCompileCacheDir(): File =
    CompileCachePolicy.resolveEngineCacheDir(ensurePrivateDshData(), liveFingerprint())

  internal fun purgeActiveCompileCache(reason: String): Boolean {
    val dsh = ensurePrivateDshData()
    val target = CompileCachePolicy.resolveEngineCacheDir(dsh, liveFingerprint())
    val cleared = CompileCachePolicy.clearGeneration(target)
    if (cleared) {
      Log.w(TAG, "purged active node compile cache (reason=" + reason + ") -> " + target.name)
      LogCollector.log(TAG, "node compile cache purged: reason=" + reason + " dir=" + target.name)
      try {
        LogCollector.writeBootDiag(context, "compile-cache-purge", "reason=" + reason + " dir=" + target.name)
      } catch (_: Throwable) {
      }
    }
    return cleared
  }

  private fun scheduleBackgroundRuntimeBudgetPrune() {
    if (!runtimeBudgetPruneInFlight.compareAndSet(false, true)) return
    val dsh = ensurePrivateDshData()
    val filesDir = context.filesDir
    val sharedDiag = File(dshDataDir, "diagnostics")
    Thread {
      try {
        try { Thread.sleep(20_000L) } catch (_: InterruptedException) { return@Thread }
        var staleRemoved = 0
        var evicted = 0
        var cachePruneDeferred = false
        var longestLockMs = 0L
        fun currentGeneration() = CompileCachePolicy.delayedRuntimePruneGeneration(
          factoryTransactionActive = snapshotRefreshing.get(),
          onlineUpdateActive = onlineUpdateActive.get(),
          currentFingerprint = liveFingerprint(),
        )
        val activeGen = synchronized(transactionStateLock) { currentGeneration() }
        if (activeGen == null) {
          cachePruneDeferred = true
        } else {
          val cacheRoot = File(dsh, CompileCachePolicy.ROOT_DIR_NAME)
          fun whileCurrent(action: () -> Unit): Boolean = synchronized(transactionStateLock) {
            val started = android.os.SystemClock.elapsedRealtime()
            try {
              if (currentGeneration() != activeGen || SnapshotFs.isSymbolicLink(cacheRoot)) {
                cachePruneDeferred = true
                false
              } else {
                action()
                true
              }
            } finally {
              longestLockMs = maxOf(longestLockMs, android.os.SystemClock.elapsedRealtime() - started)
            }
          }
          staleRemoved = CompileCachePolicy.pruneStaleGenerations(cacheRoot, activeGen, ::whileCurrent)
          if (!cachePruneDeferred) {
            evicted = pruneCompileCacheDir(File(cacheRoot, activeGen), whileCurrent = ::whileCurrent)
          }
        }
        val diagPrivate = pruneDiagnosticsDirs(File(filesDir, "diagnostics"))
        val diagShared = pruneDiagnosticsDirs(sharedDiag)
        if (cachePruneDeferred || staleRemoved > 0 || evicted > 0 || diagPrivate > 0 || diagShared > 0) {
          LogCollector.log(
            TAG,
            "background runtime budget prune: staleGens=" + staleRemoved +
              " evictedBlobs=" + evicted + " cacheDeferred=" + cachePruneDeferred +
              " maxCacheLockMs=" + longestLockMs +
              " diagPrivate=" + diagPrivate + " diagShared=" + diagShared,
          )
        }
      } catch (t: Throwable) {
        Log.w(TAG, "background runtime budget prune failed: " + (t.message ?: t.javaClass.simpleName))
      } finally {
        runtimeBudgetPruneInFlight.set(false)
      }
    }.apply { isDaemon = true; name = "dsh-runtime-budget-prune" }.start()
  }

  companion object {
    private const val TAG = "dsh-engine"
    private val runtimeBudgetPruneInFlight = java.util.concurrent.atomic.AtomicBoolean(false)

    /** Shell bridge tools share screen coordinates and native receipts across backends. */
    private val PHONE_CONTROL_SKILL = """
---
name: phone-control
description: 使用原生手机控制工具读取界面、操作并核对结果。
---
会话需有完全权限，手机控制设置需开放目标屏幕。
android_screen_list 返回可访问屏幕；后续操作使用其中的 screenId。
优先读取 android_ui_dump，使用本次树中的 ref 操作；特殊界面可用截图和屏幕实际坐标。
android_ui_input 是唯一文本输入工具，可指定 ref 或使用当前焦点；clear 默认替换，false 追加。
截图与局部阅读直接返回图片，无需再次 read。检查工具回执，结果不确定时先观察界面再决定下一步。
"""

    /** Healthy ticks (each 5s watchdog poll) required before the update-v2 finalize deletes usr-old. */
    const val UPDATE_CONFIRM_TICKS = 3

    /** Pending window before an unhealthy runtime is rolled back (PRD F3: recovery ≤ 3 min). */
    const val UPDATE_ROLLBACK_MS = 180_000L

    /** Watchdog/retry backoff: no new start within this window of the last
     *  attempt. Cold node boot on the phone takes 20-45s (plugin tree + first
     *  bind); a 5s watchdog poll would otherwise race a healthy boot and
     *  double-start the engine (device-observed EADDRINUSE). 90s covers the
     *  slowest observed boot with margin. */
    const val START_COOLDOWN_MS = 90_000L

  const val REFUSAL_PORT_FOREIGN = "port-foreign"
  const val REFUSAL_PRIVATE_STORAGE_DENIED = "private-storage-denied"
  const val REFUSAL_STORAGE_FULL = "storage-full"
  const val REFUSAL_RUNTIME_UNAVAILABLE = "runtime-unavailable"

  /** issue #921：**未归类**刷新失败的渲染码。与 "snapshot-refresh-failed" 刻意分开。 */
  const val CODE_REFRESH_UNCLASSIFIED = "snapshot-refresh-unclassified"

  /** 沿 cause 链找最内层的 [SnapshotFsException]，把被包装的真因码解出来。 */
  /**
   * issue #921：把一次刷新失败归纳成 (真因码, 是否未归类)。
   *
   * 抽成纯函数是为了让「无码 ⇒ null 且未归类」这条要求能被纯 JVM 单测真正钉住 ——
   * 否则它只能靠读 catch 块代码自证，那不是测试。
   */
  internal fun refreshFailureState(t: Throwable?): Pair<String?, Boolean> {
    val root = findSnapshotFsException(t)
    if (root == null && (SnapshotTransaction.spaceRefusal(t) != null || hasNoSpaceErrno(t))) {
      return REFUSAL_STORAGE_FULL to false
    }
    return (root?.code) to (root == null)
  }
  internal fun hasNoSpaceErrno(t: Throwable?): Boolean =
    generateSequence(t) { it.cause }.take(16).any {
      it is android.system.ErrnoException && it.errno == android.system.OsConstants.ENOSPC
    }

  internal fun findSnapshotFsException(t: Throwable?): SnapshotFsException? {
    var cur = t
    var guard = 0
    while (cur != null && guard < 16) {
      if (cur is SnapshotFsException) return cur
      cur = cur.cause
      guard += 1
    }
    return null
  }

  /**
   * issue #921：把「真因码 / 未归类」渲染成**必须不同**的字符串。
   * 抽成纯函数是为了能在纯 JVM 单测里钉住「两者不相等」（不依赖 Activity）。
   */
  fun refreshFailureLabel(code: String?, unclassified: Boolean): String =
    code
      ?: if (unclassified) CODE_REFRESH_UNCLASSIFIED else "snapshot-refresh-failed"

  /**
   * 拒绝启动原因码：live 运行时树残缺（issue #309）。
   *
   * 语义 = 「这棵树需要重抽取才能起来」，与端口占用一类**不可**通过重抽取解决的原因区分开。
   * 调用方（EngineStartFlow 的拒启分支）据此触发一次删指纹 + 清账本的恢复动作。
   */
  const val REFUSAL_LIVE_RUNTIME_INCOMPLETE = "live-runtime-incomplete"

  /** Refusal code: Hard bundle ownership or installed identity could not be proven safely. */
  const val REFUSAL_HARD_BUNDLE_SELECTION = "hard-bundle-selection-unverified"

  /** Refusal code: Bundled factory plugin identity drifted from the build manifest during startup. */
  const val REFUSAL_FACTORY_BUNDLE_DRIFT = "factory-bundle-identity-drift"

    /** Process handle shared by every EngineManager in the application process. */
    @Volatile
    private var sharedEngineProcess: Process? = null
    private val handleLock = Any()

    /** Process-level start CAS: visible across EngineManager instances (double-start race guard). */
    val STARTING = java.util.concurrent.atomic.AtomicBoolean(false)

    /** Bounded wait before a stop gives up on an in-flight start (never silent). */
    private const val STOP_START_WAIT_MS = 2_000L
    private const val STOP_START_STEP_MS = 100L

    /** Only an actual, currently live, shared Process handle and its unchanged token count.
     * A persisted token, pending spawn, reachable port or PID alone is not ownership. */
    internal fun liveOwnedBootToken(): String? {
      val token = sharedEngineInstanceToken ?: return null
      val child = sharedEngineProcess ?: return null
      return token.takeIf {
        child.isAlive && child === sharedEngineProcess && token == sharedEngineInstanceToken
      }
    }

    @Volatile private var sharedEngineSpawnedAt = -1L
    internal fun bootAgeMs(now: Long = android.os.SystemClock.elapsedRealtime()): Long {
      val start = sharedEngineSpawnedAt
      return if (start < 0L || lastStartAttemptAt == 0L) Long.MAX_VALUE else (now - start).coerceAtLeast(0L)
    }
    private val foregroundBootWatchdog = ForegroundBootWatchdogWindow()

    internal fun observeForegroundBoot(owner: Any, child: String, untilMs: Long, current: () -> Boolean) {
      val spawnedAt = sharedEngineSpawnedAt
      if (spawnedAt < 0L || liveOwnedBootToken() != child) return
      foregroundBootWatchdog.observe(
        owner, child, untilMs, spawnedAt + START_COOLDOWN_MS + SLOW_ENGINE_OBSERVATION_MS, current,
      )
    }

    internal fun closeForegroundBoot(owner: Any) = foregroundBootWatchdog.close(owner)

    internal fun watchdogBootObserved(): Boolean =
      foregroundBootWatchdog.holds(liveOwnedBootToken(), android.os.SystemClock.elapsedRealtime())

    /** Generation/member ledger for guest-domain ownership across app-process deaths. */
    private const val STOP_LEDGER_NAME = ".engine-stop-ledger"

    /** Serializes stop/spawn decisions so a stop cannot interleave with a fresh start. */
    private val STOP_LOCK = Any()

    /**
     * Ownership mark of the current (or last) engine generation. Children of the
     * engine inherit it; only exact `DSH_ENGINE_INSTANCE=<token>` matches are
     * terminated by the force path.
     */
    @Volatile
    var sharedEngineInstanceToken: String? = null
      private set

    /** 快照刷新进行中（companion 级：MainActivity 与 EngineService 各持 EngineManager 实例，实例字段
     *  互不可见——同 STARTING CAS 道理）。看门狗自愈拉起在此期间必须止步：刷新先备份再全量解压
     *  （模拟器实测 8 分钟），期间 startEngine 会拿到「解压到一半的运行时」——2026-09-05 用户质询
     *  实锤「引擎先于刷新跑起来」。主流程自身在刷新完成后照常拉起（finally 清标志）。
     *  review C13：改 CAS（AtomicBoolean）——旧实现「if (设位) return; … 设位」的 check-then-set
     *  在刷新入口与恢复入口之间无互斥，两个线程可同时通过检查并同时操作 stage/previous。 */
    val snapshotRefreshing = java.util.concurrent.atomic.AtomicBoolean(false)
    val onlineUpdateActive = java.util.concurrent.atomic.AtomicBoolean(false)

    private val transactionStateLock = Any()
    private const val ONLINE_SNAPSHOT_NAME = ".online-snapshot"

    /** 内嵌快照资产文件名（唯一出处）——摘要预检与解压必须指向**同一份**资产。 */
    private const val BUNDLED_SNAPSHOT_ASSET = "snapshot.tar.xz"

    /**
     * 解压支的失败码（D-1）：解压本身抛异常时由 [extractSnapshotTo] 记真因与栈；
     * 本条只用于「解压没抛错、但 staged 运行时缺件」这一支——它此前连异常对象都没有。
     */
    private const val CODE_EXTRACT_FAILED = "snapshot-extract-failed"

    /** 上次残留目录既删不掉也移不开（D-1 的另一条静默 return false）。 */
    private const val CODE_STAGE_RESIDUE = "snapshot-stage-residue"

    /** Wall-clock launch id for persisted reports. Cooldowns use [bootAgeMs]. */
    @Volatile
    var lastStartAttemptAt: Long = 0

    /**
     * Process-level shared directory-picker auth token (C1 fix, 2026-08-16):
     * generated once, then reused by every EngineManager instance in the process — MainActivity
     * rebuilds and EngineService watchdog engine restarts never lose/rotate the token, so auth stays
     * consistent even after the engine-side fail-closed (empty token → reject) path.
     */
    @Volatile
    var sharedPickToken: String? = null

    /** Get (or generate on first call) the process-level pick token. */
    fun ensurePickToken(): String {
      sharedPickToken?.let { return it }
      val token = java.util.UUID.randomUUID().toString()
      sharedPickToken = token
      return token
    }
  }
}

/**
 * C1（P-AC-03 / §7.2）：libuv 线程池目标值 = min(8, cores)，下限 1（0/负数按 1 处理）。
 *
 * 提到顶层是为了可断言——shellEnv() 需要 Context，JVM 单测拿不到；这里只锁「值」这一半，
 * 「注入进 shellEnv()」那一半由 W3ShellContractTest 的源码扫描锁定。
 */
/**
 * issue #657：把拒启落盘的**内容决策**抽成纯函数，让 JVM 单测能覆盖「每个出口都留痕」。
 *
 * 为什么必须抽出来：原实现把组装与写盘压在一个需要 `Context` 的局部函数里，单测根本无法
 * 调用——于是「负控」只能退化成「再调一次 `LogCollector.writeBootFailTo`」，那测的是
 * LogCollector 而不是收口逻辑，删掉落盘调用测试照样绿（假绿）。这是本次修复踩到的坑，
 * 记在此处避免后人重犯：**测不到生产分支的负控等于没有负控。**
 *
 * @return (stage, detail)，非空 stage 保证不会写出 `stage= ` 这种无法归属的行。
 */
internal fun startRefusalBootFailRecord(
  refusalCode: String?,
  refusal: String?,
  confirmed: List<String>,
): Pair<String, String> {
  val stage = refusalCode?.takeIf { it.isNotBlank() } ?: "engine-start-refused"
  val reasonPart = refusal?.takeIf { it.isNotBlank() } ?: "无 refusal 文案"
  val confirmedPart =
    confirmed.takeIf { it.isNotEmpty() }?.let { "；confirmed=" + it.joinToString(",") } ?: ""
  val detail = "EngineManager.startEngine() 拒启（未拉起引擎进程）：" + reasonPart + confirmedPart
  return stage to detail
}

internal fun uvThreadPoolSize(cores: Int): Int = minOf(8, cores.coerceAtLeast(1))

/** 引擎 V8 老生代上限的**下限**（MB）。低于此值时引擎连 boot 期的模块图都可能堆爆。 */
internal const val ENGINE_HEAP_FLOOR_MB: Int = 512

/**
 * 引擎 V8 老生代上限的**上限**（MB）。
 *
 * ⚠️ 这个值**必须显著大于** [ENGINE_HEAP_NATURAL_MAX_FLAG_MB]（1024）。0.14.8 原本取 1024，
 * 与「重现 V8 自然推导最大值所需的标志」**逐值相等**，于是推导出的 `totalRam/2` 分支在每一台
 * 真实设备上都被上限吃掉：结果恒为 1024（effective 1120MB），下限分支永远不可达。
 * 实测后果就是社区反馈原话——「自适应下限没用，只能提上限」：用户只有改这个常量才能改变堆大小。
 * 取 4096 让「一半内存」分支在 4GB 及以上设备真正生效（4GB→2048、6GB→3072、≥8GB→4096）。
 *
 * 为什么不担心「堆开太大被 lmkd 杀」：老生代上限是**天花板而非预分配**，V8 只在真需要时增长；
 * lmkd 按真实 RSS 压力回收，与这个上限无关。反之，上限过低会让本来只是内存吃紧的引擎
 * 直接 FATAL heap out of memory —— 引擎死掉严格劣于「在系统真压迫时被回收」。
 */
internal const val ENGINE_HEAP_CAP_MB: Int = 4096

/**
 * 重现 V8 **自然推导最大上限**所需的 `--max-old-space-size` 标志值（MB）。
 *
 * V8 不上限推导的实测天花板是 1120MB（6GB/4GB/16GB 设备均如此），而
 * `--max-old-space-size=N ⇒ heap_size_limit = N + 96MB`，故复原它需要 N = 1024。
 * 本常量是「上限不得低于自然推导」这条判据的**唯一真源**：上限一旦 ≤ 它，
 * 自适应标志就退化成对 V8 的**向下覆盖**，本缺陷即复现。门禁 C2/F 逐值核对。
 */
internal const val ENGINE_HEAP_NATURAL_MAX_FLAG_MB: Int = 1024

/**
 * 引擎 V8 老生代上限（MB）= clamp(设备总内存的一半, 下限 [ENGINE_HEAP_FLOOR_MB], 上限 [ENGINE_HEAP_CAP_MB])。
 *
 * 为什么是「一半 + 上下限」而不是沿用 V8 的默认推导：V8 只用物理内存推，**没有任何人管这台设备上
 * 引擎的实际工作集**——小内存设备推出来的上限可能小于引擎 boot 所需（社区反馈的启动失败），
 * 大内存设备又可能推出远超需要的值。显式下限保证「任何设备都够启动」，上限保证不失控。
 *
 * 实测依据（逐档回读 heap_size_limit，详见 docs/AGENTS/gotchas.md 本轮条目）：
 * - 不设标志：6GB 设备 1120MB、4GB 设备 1075MB、3GB 设备 844MB（纯由物理内存推导）；
 * - 设 --max-old-space-size=N：实际上限恒为 N+96MB（512 到 608、256 到 352、2048 到 2144）；
 * - 引擎最小可用堆约 70MB（64MB 起步在约 21s 内 FATAL heap out of memory）。
 * 故下限 [512] 在最小可用值之上留足量级。
 *
 * ⚠️ 上限必须**大于** [ENGINE_HEAP_NATURAL_MAX_FLAG_MB]：等于它时 `totalRam/2` 分支在真机上一律被
 * 截断，函数退化成恒返回 1024 的常量、下限永不可达——这正是 0.14.8 的缺陷形态（社区反馈
 * 「自适应下限没用，只能提上限」）。门禁 F 直接断言「存在真实设备档使结果落在区间内部」。
 *
 * 提到顶层是为了可断言——shellEnv() 需要 Context，JVM 单测拿不到；这里只锁「值」这一半，
 * 「注入进 shellEnv()」那一半由 W3ShellContractTest 的源码扫描锁定（与 [uvThreadPoolSize] 同款）。
 */
internal fun engineHeapMb(totalRamMb: Int): Int {
  if (totalRamMb <= 0) return ENGINE_HEAP_FLOOR_MB
  return (totalRamMb / 2).coerceIn(ENGINE_HEAP_FLOOR_MB, ENGINE_HEAP_CAP_MB)
}


// ── 审计 §6.1 同批：applyAssetPatch 的 mtime/size 快路径（**保留内容比对兜底**）──────────
//
// 现状与代价：每次启动（每次 spawn 前）三个补丁资产各读一遍、与目标文件逐字节比对并算摘要：
// attachment-local 47.9KB / fs-local 47.8KB / session-persistence 149.7KB，约 245KB 的读盘 + 比较，
// 而其中绝大多数启动里结果都是「已经打过了、什么都不用做」。
//
// 为什么不能「只看 mtime/size 就跳过」：这是**安全敏感面**（资产补丁会把上游 package 的 lib/index.js
// 覆盖成我们的补丁版本）。产物树的 mtime 由解压器写入，与安装包里的资产 mtime 毫无关系；
// 更关键的是「mtime 与 size 相同但内容不同」完全可能且危险（同尺寸改写、字节翻转）。
// 把快路径做成「跳过内容校验」= 一旦产物被写坏就永久判「已打好」，缺陷被静默固化。
//
// 因此快路径的判据**不是**「资产与目标的元数据相同」，而是：
//   本安装包（versionCode + lastUpdateTime）**曾经**把这份资产写成了目标文件当前的内容
//   （记录落在应用私有目录），且目标文件的 size/mtime 与记录一致。
// 三条与关系：
//   ① 安装包身份一致 —— 资产字节只随安装包变化（[AssetPatchRecord.apkIdentity]）；
//   ② 目标文件的 size 与 mtime 与记录一致 —— 说明这条路径没有被第三方改写过；
//   ③ 记录里的内容摘要 = 当初写入的资产摘要。
// 任一不成立就退回**完整内容比对**（读资产 + 读目标 + 逐字节比），行为与旧实现完全一致。
// 换句话说：快路径只省掉「已经打好的那次读盘」，任何不一致都会落回原判据。
//
// **安全边界（必须理解，否则容易把快路径做成绕过校验）**：快路径命中时确实不再比对内容，
// 它信任的是「本安装包在本机写入过的那个内容摘要」这条**记录**，而不是「大小与时间相同」。
// 记录只在本进程成功写入后产生、只存在应用私有目录；而「资产与目标 size/mtime 相同、内容不同」
// 但**没有**可信记录的情形，必然落回内容比对并被正确改写（见 AssetPatchFastPathTest 的核心用例）。

/** 补丁记录目录（应用私有，随 App 卸载清除；**不**放进运行时树，避免被快照整体换掉）。 */
internal const val ASSET_PATCH_RECORD_DIR = "asset-patch-records"

// ── 审计 §6.1 同批：spawn 前串行前置的**分段耗时探针** ────────────────────────────
//
// 为什么先只打探针、不并行化：这五步的先后是有语义约束的——
//   ① repairSettingsSeed：坏键迁移**必须**先于引擎读 settings；
//   ② retireReseededFactorySettings：隔离「复活的空白工厂设置」，也要先于 profile 导入；
//   ③ repairProfilePatch：退役行 disabled 残留自愈，前置于引擎读 profile；
//   ④ provisionPublicRepo：共享目录 README，写的是用户可见面；
//   ⑤ applyRuntimePatches：把三份补丁资产写进运行时树。
// 并行化会改变「谁先看到什么」的顺序语义，而审计原文的要求是「收益待测，先打耗时再决定」。
// 所以本类只做一件事：**如实测量**每一步，汇总一行 prelude-total 落 engine.log。
//
// 时钟用 SystemClock.elapsedRealtime（单调）：与审计 §6.7 的教训同源——墙上时钟会被校时
// 拨动，拿来量毫秒级耗时是错的。

/** 一步探针读数（毫秒）。 */
internal data class EngineStartPreludeStep(val name: String, val durMs: Long)

/**
 * spawn 前串行前置的分段计时器（纯逻辑，JVM 可断言）。
 *
 * 用法：`probe.step("名字") { 真正的动作 }`，最后 `probe.report(TAG)` 汇总一行。
 * 探针**不得**成为故障源：动作抛异常时仍要记下这一段耗时，然后把异常原样抛出去
 * （吞掉异常会改变既有失败语义）。
 *
 * @param clock 单调时钟读数（单测注入，生产传 elapsedRealtime）
 */
internal class EngineStartPreludeProbe(
  private val clock: () -> Long = { android.os.SystemClock.elapsedRealtime() },
) {
  private val steps = mutableListOf<EngineStartPreludeStep>()

  /** 已记录的分段（只读快照）。 */
  val recorded: List<EngineStartPreludeStep> get() = steps.toList()

  /** 跑一步并记下它的耗时（异常照原样抛出，但耗时仍然落账）。 */
  fun <T> step(name: String, action: () -> T): T {
    val startedAt = clock()
    try {
      return action()
    } finally {
      steps += EngineStartPreludeStep(name, elapsedSince(startedAt))
    }
  }

  private fun elapsedSince(startedAt: Long): Long {
    val now = clock()
    return if (now <= startedAt) 0L else now - startedAt
  }

  /** 汇总行（唯一落盘形态）：`perf prelude step=a durMs=1 ... prelude-total-durMs=9`。 */
  fun reportLine(): String {
    val parts = steps.map { "step=" + it.name + " durMs=" + it.durMs }
    val total = steps.sumOf { it.durMs }
    return (listOf("perf prelude") + parts + listOf("prelude-total-durMs=" + total)).joinToString(" ")
  }

  /**
   * 落一行：**无条件通道** + 开发者日志通道。
   *
   * 为什么必须走 [LogCollector.writeBootDiag]：审计 §3.1 要让设备侧能直接读出「各步耗时」，
   * 而 `LogCollector.log` 有两个门——[LogCollector.appContext] 未初始化时直接 return，
   * 且 `start()` 本身受开发者日志开关（`DevLogPrefs`，默认关）门住。默认安装上
   * `files/log/` 目录根本不存在，探针写出去等于没写（0.14.10 实测缺口）。
   * boot-diag.log 是同一轮启动里必然存在的诊断面（`shell-stall` 等已在用），故以它为准。
   * 两路都写：诊断面可无条件取，开发者日志通道保留给开了开关的场景。
   */
  fun report(tag: String, context: Context? = null) {
    if (steps.isEmpty()) return
    val line = reportLine()
    if (context !== null) {
      try {
        LogCollector.writeBootDiag(context, "perf-prelude", line)
      } catch (_: Throwable) {
        // 诊断落盘失败不得影响启动：走下面的开发者日志通道即可。
      }
    }
    LogCollector.log(tag, line)
  }
}

/** 记录里的内容摘要形态（64 位小写十六进制；与 sha256Hex 同口径）。 */
private val SHA256_HEX = Regex("[0-9a-f]{64}")

/** 补丁应用的结果（调用方据此决定打哪条日志）。 */
internal enum class AssetPatchOutcome {
  /** 快路径命中：安装包身份 + size/mtime + 摘要三者一致，未读资产、未写目标。 */
  SKIPPED_FAST_PATH,
  /** 走了完整内容比对，发现目标已与资产逐字节相同，未写。 */
  SKIPPED_ALREADY_EQUAL,
  /** 资产被成功写入目标（首次打补丁或资产更新）。 */
  WRITTEN,
  /** 资产读不出来（打包缺件）或写不进去——与旧实现同为「跳过 + 告警」，不改行为。 */
  ASSET_MISSING,
}
/**
 * 补丁应用记录：**只在本进程写入成功后**才落盘，用于下一次启动的快路径判定。
 *
 * @param apkIdentity 安装包身份（versionCode:lastUpdateTime）；变了就整条失效
 * @param assetSize 写入的资产字节数
 * @param contentSha256 写入内容的 SHA-256（十六进制小写）
 * @param targetSize 写入后目标文件的大小
 * @param targetMtime 写入后目标文件的 mtime（毫秒）
 */
internal data class AssetPatchRecord(
  val apkIdentity: String,
  val assetSize: Long,
  val contentSha256: String,
  val targetSize: Long,
  val targetMtime: Long,
) {
  /** 单行序列化（空格分隔；身份与摘要是无空白字符的短标识，不需要转义）。 */
  fun encode(): String = listOf(apkIdentity, assetSize.toString(), contentSha256, targetSize.toString(), targetMtime.toString())
    .joinToString(" ")

  companion object {
    /** 解析记录；空/字段缺失/数字不合法一律 null（**不得**把不可解析的记录当成命中）。 */
    fun parse(raw: String?): AssetPatchRecord? {
      val parts = raw?.trim()?.split(' ') ?: return null
      if (parts.size != 5) return null
      if (parts[0].isEmpty()) return null
      // 摘要必须是 64 位十六进制：畸形记录（半截写入 / 乱码）一律判不可解析——
      // 宁可退化到内容比对，也不要把一条读不懂的记录当成「内容已认证」。
      if (!SHA256_HEX.matches(parts[2])) return null
      val assetSize = parts[1].toLongOrNull() ?: return null
      val targetSize = parts[3].toLongOrNull() ?: return null
      val targetMtime = parts[4].toLongOrNull() ?: return null
      if (assetSize < 0L || targetSize < 0L) return null
      return AssetPatchRecord(parts[0], assetSize, parts[2], targetSize, targetMtime)
    }
  }
}

/**
 * 快路径判据（纯函数）：三条与关系，任一不成立就必须退回内容比对。
 *
 * **这一条是本修复的安全边界**：它只回答「能不能省掉这次读盘」，绝不回答「内容对不对」。
 * 所以「记录缺席」「身份变了」「size/mtime 变了」都返回 false，调用方随之走旧的逐字节比对。
 */
internal fun assetPatchFastPathHit(
  record: AssetPatchRecord?,
  apkIdentity: String,
  targetExists: Boolean,
  targetSize: Long,
  targetMtime: Long,
  targetDigest: String?,
): Boolean {
  if (record == null) return false
  if (!targetExists) return false
  if (record.apkIdentity != apkIdentity) return false
  if (record.targetSize != targetSize) return false
  if (record.targetMtime != targetMtime) return false
  // **内容认证**（关键，不可省）：size 与 mtime 都可以被伪造/还原，只有摘要能证明目标文件
  // 现在的内容仍是本包装过的那份。没有这一步，快路径就成了「同尺寸改写也照样跳过」的绕过。
  if (targetDigest == null) return false
  if (!targetDigest.equals(record.contentSha256, ignoreCase = true)) return false
  return true
}

/**
 * applyAssetPatch 的**核心**（依赖注入，JVM 单测用真实文件 + 内存资产即可全覆盖）。
 *
 * 执行顺序即安全边界，不可重排：
 *  ① 先读记录并跑快路径判据（[assetPatchFastPathHit]）——命中就返回，**不读资产**；
 *  ② 快路径未命中 ⇒ 读资产（读不出 = [AssetPatchOutcome.ASSET_MISSING]，与旧行为一致）；
 *  ③ 目标存在且与资产逐字节相同 ⇒ [AssetPatchOutcome.SKIPPED_ALREADY_EQUAL]，**但仍刷新记录**
 *     （否则下一次启动还会重读资产做比对，快路径永远不命中）；
 *  ④ 其余 ⇒ 写入目标并刷新记录。
 *
 * 关键：**内容比对永远在快路径之后**。快路径命中时确实不再比对内容，但它要求的记录只可能在
 * 「本包在本机成功写入过」之后产生；没有可信记录时，无论 size/mtime 多像，都必然走到 ③——
 * 那正是「mtime/size 相同但内容不同」被正确识别的路径。
 */
internal fun applyAssetPatchCore(
  asset: String,
  target: File,
  recordFile: File,
  apkIdentity: String,
  readAsset: () -> ByteArray,
  log: (String) -> Unit = {},
): AssetPatchOutcome {
  val rawRecord = try { recordFile.takeIf { it.isFile }?.readText() } catch (_: Throwable) { null }
  val record = AssetPatchRecord.parse(rawRecord)
  // 读一次目标（随后内容比对若需要可直接复用，不重复读盘）。
  val existing = try { target.takeIf { it.isFile }?.readBytes() } catch (_: Throwable) { null }
  if (existing != null && assetPatchFastPathHit(
      record = record,
      apkIdentity = apkIdentity,
      targetExists = true,
      targetSize = existing.size.toLong(),
      targetMtime = target.lastModified(),
      targetDigest = sha256Hex(existing),
    )
  ) {
    // 快路径命中：内容摘要与服务端记录一致 ⇒ 目标就是本包装过的那份，无需读资产、无需写入。
    return AssetPatchOutcome.SKIPPED_FAST_PATH
  }
  val assetBytes = try {
    readAsset()
  } catch (e: Throwable) {
    log("runtime patch asset unreadable: " + asset)
    return AssetPatchOutcome.ASSET_MISSING
  }
  if (existing != null && existing.contentEquals(assetBytes)) {
    // 内容已经一致：不写文件，但**补记录**——否则每次启动都会重读资产做比对（快路径永远不命中）。
    writeAssetPatchRecord(recordFile, sha256Hex(assetBytes), assetBytes.size.toLong(), target, apkIdentity)
    return AssetPatchOutcome.SKIPPED_ALREADY_EQUAL
  }
  return try {
    target.parentFile?.mkdirs()
    target.writeBytes(assetBytes)
    writeAssetPatchRecord(recordFile, sha256Hex(assetBytes), assetBytes.size.toLong(), target, apkIdentity)
    AssetPatchOutcome.WRITTEN
  } catch (e: Throwable) {
    log("runtime patch failed: " + asset + " -> " + e.message)
    AssetPatchOutcome.ASSET_MISSING
  }
}

/** 字节的 SHA-256（十六进制小写）。快路径的内容认证与记录都走它，口径唯一。 */
internal fun sha256Hex(bytes: ByteArray): String =
  java.security.MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

/** 记录落盘（失败不影响补丁本身：下一次启动退化为完整内容比对）。 */
internal fun writeAssetPatchRecord(
  recordFile: File,
  contentSha256: String,
  assetSize: Long,
  target: File,
  apkIdentity: String,
): Boolean =
  try {
    val recorded = AssetPatchRecord(
      apkIdentity = apkIdentity,
      assetSize = assetSize,
      contentSha256 = contentSha256,
      targetSize = target.length(),
      targetMtime = target.lastModified(),
    )
    recordFile.parentFile?.mkdirs()
    recordFile.writeText(recorded.encode())
    true
  } catch (_: Throwable) {
    false
  }

/** 由上限值装配 NODE_OPTIONS 的值。非法域按下限处理——宁可给足，不编造一个小于下限的标志。 */
internal fun heapOptionFrom(heapMb: Int): String =
  "--max-old-space-size=" + heapMb.coerceAtLeast(ENGINE_HEAP_FLOOR_MB)


/**
 * 0.14.1 块K ③（反馈三）：pnpm store 目录——**唯一真源**，与 HOME 同源派生。
 *
 * 为什么必须显式钉住：从 shell 执行 `dsh plugin add` 恒报 `ERR_PNPM_UNEXPECTED_STORE`
 * （node_modules 链自 `/data/user/0/…`，pnpm 想用 `/data/data/…`；用户实测两路径 inode 相同）。
 * 根因是 pnpm 按 CWD/HOME 自推 store 位置，而 Android 上 `/data/data/<pkg>` 与
 * `/data/user/0/<pkg>` 是同一目录的两种写法，字符串不等即被判「store 变了」而拒绝安装。
 * 显式给 `npm_config_store_dir` 后 pnpm 不再推导，两条路径必然是同一字符串。
 *
 * 口径与 pnpm 默认一致（`$HOME/.local/share/pnpm/store`），因此**不改动既有 store 位置**——
 * 已经安装好的 node_modules 元数据全部继续有效（改位置会引发一次全量重装）。
 * @param homeDir - 应用私有 HOME（= filesDir/home）。
 * @returns store 目录的绝对路径（不创建；pnpm 自己会在需要时建）。
 */
internal fun pnpmStoreDir(homeDir: File): String =
  File(File(File(homeDir, ".local"), "share"), "pnpm/store").absolutePath

/**
 * 引擎/控制台/日志子进程的 PATH——**唯一真源**（[EngineManager.shellEnv] 只调它，不再自己拼）。
 *
 * 为什么要把 profile 的 `node_modules/.bin` 追加到末尾：
 * 用户装的插件可以带自己的可执行文件（实测 `@deepseek-ai/dsh-subagent-codex@0.2.1-rc.3` 的
 * dependencies 里就有 `@openai/codex`，pnpm 会在 profile 的 `node_modules/.bin` 落下 `codex` 软链），
 * 而旧 PATH 只有 `<files>/usr/bin:/system/bin`——于是「插件装好了、二进制也在设备上」，bash 里
 * 敲 `codex` 却是 `command not found`。设备实测（emulator-5566，Android 15 x86_64）：
 * `.bin/codex` 存在且 `test -x` 为真，而 `which codex` 退出码 1。
 *
 * 三条口径，缺一条都会引入新问题：
 *  1. **只追加到末尾**：工厂 `usr/bin` 必须始终优先。用户包里的同名可执行文件（例如某个插件
 *     自带一份 `node` / `sh`）不得遮盖快照工具链——那是整台设备的运行底座。
 *  2. **目录不存在就不加**：没装过任何插件时不产生一条指向空目录的 PATH 项（也避免把
 *     「空目录」这种事实写进诊断日志里）。
 *  3. **profile 名不得硬编码在这里**：调用方从壳侧唯一真源推导（见
 *     `EngineManager.activeProfileBinDir`），本函数只负责拼接与顺序。
 *
 * 提到顶层是为了可断言——`shellEnv()` 需要 Context，JVM 单测拿不到；这里锁「拼接与顺序」，
 * 「真的接进了 shellEnv()」那一半由 W3ShellContractTest 的源码扫描锁定（与 [pnpmStoreDir] 同款）。
 *
 * @param usrDir - 快照前缀（`<files>/usr`）。
 * @param profileBinDir - 当前 profile 的 `node_modules/.bin`；不存在时传 null。
 * @returns `<usr>/bin:/system/bin`，或在 profile bin 目录存在时追加 `:<profileBinDir>`。
 */
internal fun enginePath(usrDir: File, profileBinDir: File?): String {
  val base = usrDir.absolutePath + "/bin:/system/bin"
  if (profileBinDir == null || !profileBinDir.isDirectory) return base
  return base + ":" + profileBinDir.absolutePath
}

/**
 * P-AC-04 修尺子（0.14.8）：监听观察窗口，与冷启动预算同量级；窗口本身**不改**。
 *
 * 观察者（[EngineManager.watchEngineListen]）在窗口内自适应步进，窗口外自然退出；
 * 该常量是窗口的唯一真源，同时被调度函数用于「剩余窗口」的计算。
 */
internal const val LISTEN_WATCH_WINDOW_MS: Long = 90_000L

/**
 * 单次 TCP connect 预算（P-AC-04 修尺子）。
 *
 * loopback 上「端口无人监听」是**立即 refused**，这个值只在异常情形（丢包 / 防火墙 /
 * 半开连接）才成为实际耗时。旧实现取 500ms = 与固定节拍同量级，等于把最坏情形写进预算；
 * 压到 150ms 后异常情形的单次代价有界，且远大于 loopback 的 refused 延迟。
 * **不得为 0**：Java 的 Socket.connect(addr, 0) 是无限等待。
 */
internal const val LISTEN_PROBE_CONNECT_TIMEOUT_MS: Long = 150L

/**
 * 探测步长上限（P-AC-04 修尺子）。
 *
 * 步长早期密、后期疏：上限越小，栅格越细、t_listen 的量化误差越小，代价是 90s 窗口内的
 * connect 次数（100ms 上限 ≈ 904 次 ≈ 10 次/秒；loopback refused 微秒级，可忽略）。
 *
 * 取 100 而非 500 的实测依据：500ms 栅格的采样滞后均值 247ms / 最大 497ms，100ms 栅格降到
 * 均值 49ms / 最大 97ms——旧实现的读数与真实监听时刻之间就隔着这一段，而设备实测
 * t_listen_ms 全程在 5~15s 间波动（没有「只在前段才需要精度」这回事）。
 */
internal const val LISTEN_PROBE_MAX_STEP_MS: Int = 100

/** 首次探测后等待的步长（第 0 次退避）：小步起步，让窗口前段的读数不被 500ms 栅格量化。 */
internal const val LISTEN_PROBE_START_STEP_MS: Int = 20

/** 步长几何增长比（1.5 ⇒ 20/30/45/67… 再封顶到 [LISTEN_PROBE_MAX_STEP_MS]）。 */
internal const val LISTEN_PROBE_GROWTH: Double = 1.5

/**
 * 自适应探测调度（P-AC-04 修尺子）：第 [attempt] 次探测**之后**应等待的毫秒数。
 *
 * 旧实现是固定 500ms 轮询，于是 t_listen 的量化误差恒为 [0,500)（均值 250ms；设备实测
 * t_listen_ms 在 8052~14866ms 间跳变，其中含这段采样栅格）。步长序列 20/20/30/45/67/100…
 * 抽成**顶层纯函数**（而非
 * private 成员）是为了让调度口径能被 JVM 单测直接钉住——[EngineManager] 需要 Context，
 * 单测拿不到。
 *
 * 契约（[EngineListenProbeScheduleTest] 逐条锁死）：
 * - attempt <= 0 一律返回 [LISTEN_PROBE_START_STEP_MS]（负值不得被放大成步长）；
 * - 步长单调不回退，且恒落在 [LISTEN_PROBE_START_STEP_MS, LISTEN_PROBE_MAX_STEP_MS]；
 * - 有限次退避后**精确**封顶到上限（不因浮点误差停在上限下方）；
 * - 序列总和覆盖整个 [LISTEN_WATCH_WINDOW_MS]，且覆盖所用探测次数有界。
 */
internal fun nextListenProbeDelayMs(attempt: Int): Int {
  if (attempt <= 0) return LISTEN_PROBE_START_STEP_MS
  val grown = LISTEN_PROBE_START_STEP_MS * Math.pow(LISTEN_PROBE_GROWTH, (attempt - 1).toDouble())
  return if (grown >= LISTEN_PROBE_MAX_STEP_MS) LISTEN_PROBE_MAX_STEP_MS else grown.toInt()
}

/** 诊断镜像的单份上限（#211.3）：只需现场尾部；内存峰值从 3× 整份压到 3× 上限内。 */
internal const val MIRROR_LOG_LIMIT_BYTES: Long = 2L * 1024 * 1024

/** engine.log 轮转保留世代数（review C5；旧为 2 代 + 本体 = 3 份，崩溃循环会滚掉首个现场）。 */
internal const val ENGINE_LOG_GENERATIONS = 5

internal const val DIAGNOSTICS_MAX_DIRS = 12
internal const val DIAGNOSTICS_MAX_BYTES: Long = 64L * 1024 * 1024
internal const val COMPILE_CACHE_MAX_BYTES: Long = 96L * 1024 * 1024

/** Evict oldest diagnostic snapshot directories beyond count or total byte budgets. */
internal fun pruneDiagnosticsDirs(
  root: File,
  maxDirs: Int = DIAGNOSTICS_MAX_DIRS,
  maxBytes: Long = DIAGNOSTICS_MAX_BYTES,
): Int {
  if (!root.isDirectory || SnapshotFs.isSymbolicLink(root)) return 0
  val dirs = (root.listFiles() ?: return 0)
    .filter { it.isDirectory && !SnapshotFs.isSymbolicLink(it) }
    .map { d -> Triple(d, d.lastModified(), SnapshotFs.sizeOf(d)) }
    .sortedWith(compareBy<Triple<File, Long, Long>> { it.second }.thenBy { it.first.name })
  var remainingDirs = dirs.size
  var remainingBytes = dirs.sumOf { it.third }
  var removed = 0
  for ((dir, _, bytes) in dirs) {
    if (remainingDirs <= maxDirs && remainingBytes <= maxBytes) break
    SnapshotFs.deletePath(dir)
    if (!SnapshotFs.exists(dir)) {
      remainingDirs -= 1
      remainingBytes -= bytes
      removed += 1
    }
  }
  return removed
}

/** Evict oldest `.node-compile-cache` entries by mtime when cache size exceeds [maxBytes]. */
internal fun pruneCompileCacheDir(
  cacheDir: File,
  maxBytes: Long = COMPILE_CACHE_MAX_BYTES,
  whileCurrent: (() -> Unit) -> Boolean = { action -> action(); true },
): Int {
  if (!cacheDir.isDirectory || SnapshotFs.isSymbolicLink(cacheDir)) return 0
  data class Blob(val file: File, val length: Long, val modified: Long)
  val files = ArrayList<Blob>()
  fun collect(dir: File) {
    for (child in dir.listFiles() ?: return) {
      if (SnapshotFs.isSymbolicLink(child)) continue
      if (child.isDirectory) collect(child)
      else if (child.isFile) files += Blob(child, child.length(), child.lastModified())
    }
  }
  collect(cacheDir)
  var totalBytes = files.sumOf { it.length }
  if (totalBytes <= maxBytes) return 0
  files.sortWith(compareBy<Blob> { it.modified }.thenBy { it.file.absolutePath })
  var removed = 0
  // 列举、统计和排序在锁外完成。分小批复核所有权与元数据，换代即停。
  var index = 0
  while (index < files.size && totalBytes > maxBytes) {
    val end = minOf(files.size, index + 8)
    val current = whileCurrent {
      if (SnapshotFs.isSymbolicLink(cacheDir)) return@whileCurrent
      while (index < end && totalBytes > maxBytes) {
        val blob = files[index++]
        val f = blob.file
        if (!SnapshotFs.isSymbolicLink(f) && f.lastModified() == blob.modified &&
          f.length() == blob.length && f.isFile && f.delete()) {
          totalBytes -= blob.length
          removed += 1
        }
      }
    }
    if (!current || index < end) break
  }
  return removed
}

/**
 * 诊断镜像的有界单份复制（#211.3，JVM 单测）：只读 [limitBytes] 上限内的**尾部**字节，
 * 出口过 EngineAuth.redact（launch token 不进共享副本），超限在尾部标注截断。
 * 相比原来的 readText() → redact → writeText()（峰值约 3× 单份日志），这里既不再整份读入，
 * 也不把「读到一半」伪装成完整现场。绝不抛出。
 *
 * @return true = 写出了副本（源缺失/空/写入失败为 false）。
 */
internal fun mirrorLogBounded(src: File, dst: File, limitBytes: Long = MIRROR_LOG_LIMIT_BYTES): Boolean {
  return try {
    if (!src.exists() || !src.isFile) return false
    val len = src.length()
    val limit = limitBytes.coerceAtLeast(1L)
    val start = (len - limit).coerceAtLeast(0L)
    val size = (len - start).toInt()
    if (size <= 0) return false
    val buf = ByteArray(size)
    java.io.RandomAccessFile(src, "r").use { raf ->
      raf.seek(start)
      raf.readFully(buf)
    }
    var text = String(buf, Charsets.UTF_8)
    if (start > 0L) {
      text += "\n[diagnostic mirror truncated: first " + start + " bytes omitted; source " + len + " bytes]\n"
    }
    dst.writeText(EngineAuth.redact(text))
    true
  } catch (_: Throwable) {
    false
  }
}

/** Observe startup before liveness so publishing a child then releasing the start
 * guard cannot create a false DEAD result. A second ordered pass also covers a
 * new winner that acquired and released the guard during the first process read. */
internal fun observeBootContinuation(
  startupInProgress: () -> Boolean,
  processAlive: () -> Boolean,
): Boolean = startupInProgress() || processAlive() || startupInProgress() || processAlive()
