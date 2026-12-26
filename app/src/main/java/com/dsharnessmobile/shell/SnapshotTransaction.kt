package com.dsharnessmobile.shell

import android.util.Log

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption.COPY_ATTRIBUTES
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.attribute.BasicFileAttributes

/**
 * Durable transaction for replacing the embedded runtime.
 *
 * The refresh used to extract the archive straight over the live tree, so a
 * process kill (OEM cleaner, low memory, user force-stop) left a half-old /
 * half-new runtime on disk while the fingerprint still advertised the old one.
 * The transaction separates the two phases:
 *
 * 1. **stage** — the archive is extracted into [stageRoot] only; the live tree is
 *    untouched, so an interrupted extraction is harmless and the old runtime
 *    keeps working.
 * 2. **swap** — `usr` is renamed in as a whole and every factory-owned entry of
 *    `home/.dsh` is replaced, while user-owned names (`sessions`, `settings.yaml`,
 *    …) are left exactly where they are: never copied, never moved, never deleted.
 *    Displaced factory entries are parked in [previousRoot] and every entry is
 *    journaled in the marker before it is touched.
 *
 * The marker is the recovery authority on the next start: `STAGED` discards the
 * stage, `SWAPPING` restores the parked factory entries, `SWAPPED` rolls forward.
 * Nothing here depends on Android APIs so the state machine is unit-testable.
 */
internal object SnapshotTransaction {

  const val STAGE_NAME = ".snapshot-stage"
  const val PREVIOUS_NAME = ".snapshot-previous"
  /** stage 删不掉时被改名挪开的解压残渣前缀（写点在 EngineManager；回收见 [reclaimResidue]）。 */
  const val STAGE_ORPHAN_PREFIX = ".snapshot-stage-orphan-"

  /**
   * 已摘除的 profile 插件（[reconcileRemovedProfilePlugins] 的迁移清单）。
   * 每条 = 「挂载 id + 包名」；摘除新插件时在这里加一条，老设备下次刷新即被清干净。
   */
  private val REMOVED_PROFILE_PLUGINS = listOf(
    // 0.14.1 审查 §9（用户裁定）：第三方模型同步插件，理由见 profile-web.cordis.patch.yml 的注释。
    RemovedProfilePlugin(mountId = "dsh-model-sync", packageName = "@aiwayds/dsh-model-sync"),
    // native 控制切流（2026-11）：手机工具面搬到 phone-control，旧的 manage/vdisplay 两个插件
    // 不再注入。身份与 FactoryProfilePatch.RETIRED_FACTORY_ENTRIES 同源，包名逐字相等才清。
    // 这两个是**旧手机执行器**：native 直接 setText/点击后，它们仍注册工具就是双 input 来源。
    // 用户明确要求完整退役：对**所有** profile（含用户自建）解除注册、摘依赖、清包；
    // 同 id 但不同包名的自定义 fork 仍保留（身份按 id + 包名逐字匹配）。
    RemovedProfilePlugin(
      mountId = "android-manage", packageName = "@dsh-android/dsh-android-manage", allProfiles = true,
    ),
    RemovedProfilePlugin(
      mountId = "android-vdisplay", packageName = "@dsh-android/dsh-android-vdisplay", allProfiles = true,
    ),
  )

  /** [REMOVED_PROFILE_PLUGINS] 的条目。 */
  private data class RemovedProfilePlugin(
    val mountId: String,
    val packageName: String,
    /** true = 旧执行器：用户自建 profile 同样退役（条目配置先备份）；false = 只动工厂 profile。 */
    val allProfiles: Boolean = false,
  )
  const val MARKER_NAME = ".snapshot-transaction"
  private const val TMP_MARKER_NAME = ".snapshot-transaction.tmp"
  private const val NARROWED_PROFILES_MARKER = ".profiles-narrowed"
  private val ORPHAN_UPDATE_ARCHIVE_REGEX = Regex(
    "^update-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\.tar\\.xz$",
  )

  /**
   * 回滚收尾期链接重建的日志 tag。单独立 tag 是为了让「回滚不完整」这条在 logcat 里
   * 可被单独过滤（它是 issue #273 ① 的可见性验收面）。
   */
  private const val TAG_RELINK = "dsh-snapshot-relink"

  enum class Phase { STAGED, SWAPPING, SWAPPED, ONLINE_COMMITTED, UNKNOWN }
  enum class Purpose { FACTORY, ONLINE_UPDATE, UNKNOWN }

  /** Pure admission decisions used under EngineManager's shared transaction-state lock. */
  internal fun canBeginFactoryTransaction(factoryBusy: Boolean, onlineBusy: Boolean): Boolean =
    !factoryBusy && !onlineBusy

  internal fun canBeginOnlineTransaction(
    factoryBusy: Boolean,
    onlineBusy: Boolean,
    markerPresent: Boolean,
    previousRuntimePresent: Boolean,
    stageResiduePresent: Boolean = false,
  ): Boolean = !factoryBusy && !onlineBusy && !markerPresent && !previousRuntimePresent && !stageResiduePresent

  // 仅持有准入权的在线升级在已切换、等待健康确认时允许启动试运行。
  internal fun blocksRuntimeStart(marker: Marker?, onlineActive: Boolean, pending: Boolean): Boolean {
    if (marker == null) return onlineActive
    return !(onlineActive && pending && marker.purpose == Purpose.ONLINE_UPDATE && marker.phase == Phase.SWAPPED)
  }

  data class Marker(
    val phase: Phase,
    val fingerprint: String,
    val startedAt: Long,
    val moved: List<String> = emptyList(),
    /** Missing on existing marker files: their historical meaning is factory refresh. */
    val purpose: Purpose = Purpose.FACTORY,
    val priorFingerprint: String = "",
    /** Embedded APK snapshot identity authorizing any online Hard sidecar. */
    val baseFingerprint: String = "",
    // 只有明确记为新建的条目才能在无备份时移除。旧 journal 缺少该证明，须保留 live。
    val created: Set<String> = emptySet(),
    val restoring: String? = null,
    val restored: Set<String> = emptySet(),
    val rollbackComplete: Boolean = false,
    val legacyJournal: Boolean = false,
  )

  enum class Outcome { NONE, DISCARDED_STAGE, ROLLED_BACK, ROLLED_FORWARD, ROLLBACK_FAILED }

  /**
   * 交换前空间不足（审查 §7.2-F-4）。**专门类型**而不是 IOException：调用方要能对它给
   * 「请清理空间后重试」这类可直接照做的文案，而不是与归档损坏/ENOSPC 混在同一句
   * 「运行时更新失败」里（§7.2 的 F-7 就是这种「同一句报错多种真因」的形态）。
   */
  class InsufficientSpaceException(
    val requiredBytes: Long, message: String, budget: ExtractionBudget? = null,
  ) : IOException(message) {
    private fun mib(bytes: Long) = 1L + (bytes.coerceAtLeast(1L) - 1L) / (1024L * 1024L)
    val requiredMiB = mib(requiredBytes)
    val retryMiB = if (budget == null) requiredMiB else budget.retryBytes(requiredBytes)?.let(::mib)
  }

  /** Rollback releases the stage. Retrying needs both it and the swap reserve again. */
  class ExtractionBudget(val stageBytes: Long, val preflightBytes: Long) {
    fun retryBytes(swapBytes: Long): Long? {
      if (stageBytes <= 0L || preflightBytes <= 0L || swapBytes <= 0L) return null
      return maxOf(preflightBytes, stageBytes + minOf(swapBytes, Long.MAX_VALUE - stageBytes))
    }
  }

  /** Both the preflight and the pre-swap guard can report a temporary space shortage. */
  fun spaceRefusal(error: Throwable?): InsufficientSpaceException? =
    generateSequence(error) { it.cause }.take(16).filterIsInstance<InsufficientSpaceException>().firstOrNull()

  /**
   * 回滚收尾期「按 staged 重建符号链接」的结果（issue #273 ①）。
   *
   * @param expected 应重建条数（staged 有、live 缺的链接）
   * @param restored 实际重建成功条数
   * @param shortfalls 应建未建的**条目路径** + 失败原因（每条一个，点名到路径）
   *
   * 返回值语义刻意从「重建了几条」升级为「应建 vs 实建」：只报成功数时，
   * 「一条都没建」与「本来就不需要建」在调用方看起来完全一样——那正是静默的来源。
   */
  internal data class RelinkOutcome(
    val expected: Int,
    val restored: Int,
    val shortfalls: List<String>,
  ) {
    val complete: Boolean get() = shortfalls.isEmpty()
  }

  /**
   * [fingerprintToCommit] is set when the swap completed but the commit write did not.
   * [failures] 非空 = 回滚未完整落地（marker 已按 D-3 保留；条目名供诊断）。
   */
  data class Recovery(
    val outcome: Outcome,
    val fingerprintToCommit: String? = null,
    val failures: List<String> = emptyList(),
    val fingerprintToRestore: String? = null,
    val onlineUpdateCommit: Boolean = false,
  )

  /**
   * 回滚结果：[ok]=false 时 [failures] 列出没能恢复的条目（marker 必须保留）。
   *
   * [notes] 是本次回滚的**非致命**叙述（issue #273 ①：重建了多少条符号链接）——
   * 回滚是破坏性动作，用户可见面必须能回答「它到底改了什么」。
   */
  data class RollbackResult(
    val ok: Boolean,
    val failures: List<String>,
    val notes: List<String> = emptyList(),
    /**
     * 回滚收尾期「按 staged 重建符号链接」的缺失条目（issue #273 ①）。
     *
     * 为什么单列而不并进 [failures]：`relinkFromStaged` 是**回滚收尾面**，语义是 fail-soft
     * （此时 live 已由 previous 恢复，抛出去等于把「已恢复」变成「回滚失败」，用户拿不到那棵树）。
     * 但「soft」**绝不等于「silent」**：应建而未建的每一条都落在这里，调用方据此知道
     * **这次回滚不完整**。
     *
     * 判据用法：[ok] && [relinkShortfalls].isEmpty() 才是干净成功。见 [isCleanSuccess]。
     */
    val relinkShortfalls: List<String> = emptyList(),
  ) {
    /**
     * 本次回滚是否**干净成功**（结构恢复成功 且 链接一条都没缺）。
     *
     * 刻意不把「有缺失」写成 `ok = false`：`ok=false` 会让调用方保留 marker 并反复重试回滚
     * （issue #271 的死亡循环形态），而链接缺失并不需要重试整次回滚。故用独立字段表达
     * 「不干净」，既不让它冒充干净成功，也不制造重试风暴。
     */
    val isCleanSuccess: Boolean get() = ok && relinkShortfalls.isEmpty()
  }

  fun markerFile(filesDir: File): File = File(filesDir, MARKER_NAME)

  fun stageRoot(filesDir: File): File = File(filesDir, STAGE_NAME)

  fun previousRoot(filesDir: File): File = File(filesDir, PREVIOUS_NAME)

  /**
   * 写 marker（事务 journal）。**必须原子**，且**失败必须中止本次事务**。
   *
   * 【issue #273 ② 修复】旧实现三步：
   *   tmp.writeText(text) → SnapshotFs.deletePath(target) → if (!tmp.renameTo(target)) { … }
   * 中间那次 `deletePath(target)` 是**纯粹的多余窗口**：`rename` 本来就能覆盖目标文件，
   * 先删只会制造一个「marker 已消失、新 marker 还没写上」的间隙。该间隙里进程被杀 ⇒
   * **本次事务再无 journal** ⇒ 下次启动读不到 marker，既不会前滚也不会回滚，
   * live 树停在半合并态（正是 #273 描述的丢数据形态）。
   *
   * 现在：① 先写 tmp（原样保留，它让「写一半被杀」最多留下一个可清理的 tmp）；
   *       ② 直接 rename 覆盖目标，不再预删；
   *       ③ **没有直写回退**（#1057 删掉）：临时名唯一、写完 fsync，发布失败即抛。
   *          旧 ③ 的「rename 失败才直写」在目标确实存在（覆盖写）时就是一个半写窗口。
   *
   * 另：marker 是恢复权威，**写不进去就绝不能继续动树**。旧实现把这个失败咽掉，
   * 调用方带着「可能没有 journal」的状态继续 replaceEntry——那是最危险的一种继续。
   * 现在失败即抛 [SnapshotFsException] code=`snapshot-marker-write`，由调用方走正常失败路径。
   *
   * @throws SnapshotFsException code=`snapshot-marker-write` —— 写不进 journal，事务不得继续。
   */
  fun writeMarker(filesDir: File, marker: Marker) {
    val text = render(marker)
    val target = markerFile(filesDir)
    try {
      // Renaming over an empty directory is platform-dependent. Recovery authority must
      // always be a regular file; reject unexpected types without following links.
      if (Files.exists(target.toPath(), NOFOLLOW_LINKS) && !Files.isRegularFile(target.toPath(), NOFOLLOW_LINKS)) {
        throw IOException("Transaction journal target is not a regular file: " + target.absolutePath)
      }
      // 完整内容落盘并 fsync 后再发布（#1057：唯一临时名替代了固定名 TMP_MARKER_NAME，
      // 无 fsync 的 tmp+rename 在掉电时可能发布出半份 journal）。
      // 这里只借 [AtomicFileReplace] 的「唯一名 + fsync + 原子发布」，异常语义仍是本事务自己的
      // SnapshotFsException + .pre-* 留证 —— 发布失败时抛出的 IOException 由下面的 catch 归一。
      AtomicFileReplace.writeText(target, text)
    } catch (t: Throwable) {
      // 写不进 journal = 事务不得继续：继续动树就是「可能没有恢复点」。
      // 临时文件由 [AtomicFileReplace] 自己清理（失败路径不留残留）。
      if (t is SnapshotFsException) throw t
      throw SnapshotFsException(
        code = CODE_MARKER_WRITE,
        residue = listOf(target),
        message = "写事务 journal 失败，已中止本次事务（marker 是恢复权威，写不进去就不能继续动树）："
          + target.absolutePath + "（" + (t.message ?: t.javaClass.simpleName) + "）",
        cause = t,
      )
    }
  }

  fun readMarker(filesDir: File): Marker? {
    val file = markerFile(filesDir)
    if (!SnapshotFs.exists(file)) return null
    val text = try {
      file.readText()
    } catch (_: Throwable) {
      // Unreadable marker: treat it as an interrupted swap (the conservative choice).
      return Marker(Phase.UNKNOWN, "", 0L, purpose = Purpose.UNKNOWN)
    }
    var phase: Phase? = null
    var fingerprint = ""
    var startedAt = 0L
    var purpose = Purpose.FACTORY
    var priorFingerprint = ""
    var baseFingerprint = ""
    val moved = mutableListOf<String>()
    val created = mutableSetOf<String>()
    var restoring: String? = null
    val restored = mutableSetOf<String>()
    var rollbackComplete = false
    var legacyJournal = true
    text.lineSequence().forEach { line ->
      val separator = line.indexOf('=')
      if (separator <= 0) return@forEach
      when (line.substring(0, separator)) {
        "phase" -> phase = try {
          Phase.valueOf(line.substring(separator + 1))
        } catch (_: Throwable) {
          null
        }
        "fingerprint" -> fingerprint = line.substring(separator + 1)
        "started" -> startedAt = line.substring(separator + 1).toLongOrNull() ?: 0L
        "purpose" -> purpose = try { Purpose.valueOf(line.substring(separator + 1)) } catch (_: Throwable) { Purpose.UNKNOWN }
        "priorFingerprint" -> priorFingerprint = line.substring(separator + 1)
        "baseFingerprint" -> baseFingerprint = line.substring(separator + 1)
        "moved" -> moved += line.substring(separator + 1)
        "restoreJournal" -> legacyJournal = false
        "created" -> created += line.substring(separator + 1)
        "restoring" -> restoring = line.substring(separator + 1)
        "restored" -> restored += line.substring(separator + 1)
        "rollbackComplete" -> rollbackComplete = line.substring(separator + 1) == "true"
      }
    }
    // An unknown phase is an interrupted swap: rolling back is the only outcome
    // that cannot leave a half-activated runtime behind.
    val parsedPhase = phase ?: Phase.UNKNOWN
    if (moved.any { !validJournalName(it) } || !moved.containsAll(created) ||
      !moved.containsAll(restored) || restoring?.let { it !in moved || it in restored } == true ||
      (rollbackComplete && (restoring != null || !restored.containsAll(moved)))) {
      return Marker(Phase.UNKNOWN, "", 0L, purpose = Purpose.UNKNOWN)
    }
    return Marker(parsedPhase, fingerprint, startedAt, moved, purpose, priorFingerprint, baseFingerprint,
      created, restoring, restored, rollbackComplete, legacyJournal)
  }

  fun clearMarker(filesDir: File) {
    Files.deleteIfExists(markerFile(filesDir).toPath())
    // 历史遗留清理：写入路径已改用唯一临时名（#1057），但**已经在设备上**的旧版本可能留下
    // 固定名残留，这里继续把它当残留清掉（只删、不写，没有新窗口）。
    SnapshotFs.deletePath(File(filesDir, TMP_MARKER_NAME))
  }

  /**
   * Removes every artifact of a completed transaction.
   *
   * @param delete - 删除原语（默认 [SnapshotFs.deletePath]）。与 `deletePath` 的 `onFailure`
   *   同款的既有惯例：把「可能失败的一步」作为参数传入，使 [finish] 的**顺序不变量**
   *   （marker 必须清）能在 JVM 上被注入式验证——真机打穿它的是一次 `Error`（见下），
   *   而 JVM 测试无法凭空制造设备侧的错误，只能显式注入。
   */
  fun finish(filesDir: File, delete: (File) -> Unit = { SnapshotFs.deletePath(it) }) {
    // 0.14.1 块K ②（反馈二）：产物清理**不得**阻止 marker 清除。marker 是恢复权威；
    // 它一旦残留 SWAPPED，之后每次启动都会重跑 roll-forward，而 .snapshot-previous
    // （用户实测 920 MB）与 .snapshot-stage（176 MB）在 marker 断言「已提交」之后
    // 永远不会再被清理。用户真机实测的正是这一形态（华为 NOH-AN00 / Android 31）。
    //
    // 为什么必须 try/finally，而不是靠 deletePath 的容错：**marker 的清除不得依赖另一个组件的
    // 容错策略**。这条策略已经错过一次——0.14.1 之前 deletePath 只 catch `Exception`，而真机打穿
    // 它的恰是 `NoSuchMethodError`（API 34 才有的 Stream.toList；**Error** 而非 Exception），
    // 于是一次「清理失败」被放大成 marker 永久残留。
    // 0.14.1 D1 已把 deletePath 的容错面扩到 `Exception` + `LinkageError`（见 SnapshotFs），
    // 但 try/finally 仍必须留着，理由有两条且都不依赖那次修复的成败：
    //   ① 非容忍类 `Throwable`（OutOfMemoryError / StackOverflowError 等）**刻意**仍然原样抛出；
    //   ② 结构上，marker 是恢复权威，它的清除应当是**无条件**的——任何「先在别处判定这次清理
    //      算不算成功」的设计都会把同一个死角再造一遍。
    // 清理失败可以下一轮重试，marker 残留却会让「下一轮」也永远走同一条路。
    preservePreviousPython(filesDir)
    try {
      delete(previousRoot(filesDir))
      delete(stageRoot(filesDir))
    } finally {
      clearMarker(filesDir)
    }
  }

  private fun preservePreviousPython(filesDir: File) {
    val previous = previousRoot(filesDir)
    if (Files.isDirectory(previous.toPath(), NOFOLLOW_LINKS)) {
      PythonPackages.preserveBeforeReclaim(filesDir, File(previous, "usr"))
    }
  }

  /**
   * marker 缺席时**只剩事务残渣**的两个目录是否还在（`.snapshot-previous` / `.snapshot-stage`）。
   *
   * 用途见 [reclaimResidue]：正常路径不构成缺陷（`finish()` 会清）；缺陷形态是
   * **marker 已丢而残渣还在**——此后没有任何一步会回收它们，用户实测 920 MB 长期占地。
   * @param filesDir - 应用私有 files 目录。
   * @returns 二者任一存在即 true。
   */
  fun hasResidue(filesDir: File): Boolean =
    SnapshotFs.exists(previousRoot(filesDir)) || SnapshotFs.exists(stageRoot(filesDir))

  /**
   * 幂等收敛：回收 marker 已丢失的事务残渣（反馈二的核心诉求）。
   *
   * **安全前提由调用方保证**：只在「内嵌快照已激活」时调用（指纹 == 内嵌快照 + node 在场）。
   * 此时 `swap()` 已把 live 树换到位，`previous` 只是被置换下去的旧工厂副本、`stage` 是解压残留，
   * 删除不损失任何可用状态。
   *
   * **绝不无条件删**：半程事务（marker 为 SWAPPING 但被丢/不可读）的 `previous` 是**唯一**
   * 回滚源，删它会把「能回滚」变成「只能前进」。因此本函数不自己判断新鲜度，由调用方前置。
   * @param filesDir - 应用私有 files 目录。
   * @returns 实际回收的条目名（供调用方写日志；空 = 无残渣）。
   */
  fun reclaimResidue(filesDir: File, now: Long = System.currentTimeMillis()): List<String> {
    if (readMarker(filesDir) != null) return emptyList()
    val reclaimed = mutableListOf<String>()
    if (SnapshotFs.exists(previousRoot(filesDir))) {
      preservePreviousPython(filesDir)
      SnapshotFs.deletePath(previousRoot(filesDir))
      if (!SnapshotFs.exists(previousRoot(filesDir))) reclaimed += PREVIOUS_NAME
    }
    if (SnapshotFs.exists(stageRoot(filesDir))) {
      SnapshotFs.deletePath(stageRoot(filesDir))
      if (!SnapshotFs.exists(stageRoot(filesDir))) reclaimed += STAGE_NAME
    }
    // ── 审查 N-1 / F-9：另两类**只写不回收**的残渣 ────────────────────────────────
    //
    // `.snapshot-stage-orphan-<ts>`（EngineManager 在「stage 删不掉」时改名挪开的目录）此前
    // 只有写点、全仓无回收点；`*.failed-<ts>`（rollback/merge 补偿时把删不净的 live 树改名挪开）
    // 同样只写不回收。两者都是**全量树副本**（数百 MB 量级），与「失败→留残渣→空间变紧→更易失败」
    // 形成自我强化（N-1 的原话）。
    //
    // 年龄门槛（30 分钟）刻意存在：这两类目录由**正在进行**的回滚/补偿产生，而本函数可能在
    // 同一轮启动里被调用——没有门槛就会把刚挪开、仍可能被本次恢复引用的目录删掉。
    // 30 分钟 ≫ 一次刷新（8–12 分钟），也 ≫ 一次启动恢复。
    for (dir in residueDirs(filesDir, now)) {
      val before = SnapshotFs.exists(dir)
      if (!before) continue
      SnapshotFs.deletePath(dir)
      if (!SnapshotFs.exists(dir)) reclaimed += dir.name
    }
    reclaimed += pruneOrphanUpdateArchives(filesDir)
    return reclaimed
  }

  /**
   * Sweep orphaned `files/update-<uuid>.tar.xz` archives left behind by killed/failed online updates.
   * Never touches symlinks or an explicitly active download file.
   */
  fun pruneOrphanUpdateArchives(filesDir: File, activeFile: File? = null): List<String> {
    val activeCanon = try {
      activeFile?.canonicalPath
    } catch (_: Throwable) {
      activeFile?.absolutePath
    }
    val removed = mutableListOf<String>()
    for (child in filesDir.listFiles() ?: emptyArray()) {
      if (!ORPHAN_UPDATE_ARCHIVE_REGEX.matches(child.name)) continue
      if (SnapshotFs.isSymbolicLink(child) || !child.isFile) continue
      val childCanon = try {
        child.canonicalPath
      } catch (_: Throwable) {
        child.absolutePath
      }
      if (activeCanon != null && childCanon == activeCanon) continue
      SnapshotFs.deletePath(child)
      if (!SnapshotFs.exists(child)) removed += child.name
    }
    return removed
  }

  /**
   * Only a complete manifest for these exact APK bytes can contribute a block
   * estimate. Older builds and unsupported filesystems keep the XZ-based floor.
   * Counts include implicit directories, so TAR header compression cannot lower
   * the space reserved for small files.
   */
  internal fun bundledAllocationBytes(
    manifest: org.json.JSONObject,
    fingerprint: String,
    blockSize: Long,
    measureOverhead: () -> Long,
  ): Long? {
    if (blockSize !in 1024L..65536L || (blockSize and (blockSize - 1)) != 0L) return null
    if (!fingerprint.matches(Regex("[a-f0-9]{64}")) || manifest.opt("fingerprint") != fingerprint ||
      manifest.opt("schema") != 2 || manifest.opt("complete") != true) return null
    val stats = manifest.optJSONObject("snapshotStorage") ?: return null
    fun number(raw: Any?): Long? = when (raw) {
      is Long -> raw
      is Int -> raw.toLong()
      else -> null
    }
    val entries = number(stats.opt("entries")) ?: return null
    val data = number(stats.opt("dataBytes")) ?: return null
    val bytes = number(stats.optJSONObject("allocatedBytes")?.opt(blockSize.toString())) ?: return null
    val limits = SnapshotExtractor.Limits.DEFAULT
    if (entries !in 1L..limits.maxEntries.toLong() || data !in 1L..limits.maxTotalBytes ||
      bytes !in data..(data + entries * blockSize) || bytes % blockSize != 0L) return null
    val overhead = measureOverhead().takeIf { it == blockSize } ?: 0L
    return bytes + entries * overhead
  }

  /**
   * Pre-extraction space budget combining staged extraction output, narrowed profiles backup,
   * and metadata slack so ENOSPC aborts before writing any stage files.
   */
  fun preExtractionRequiredBytes(
    stageUncompressedBytes: Long,
    liveHomeDir: File,
    stagedProfilesDir: File? = null,
  ): Long {
    val liveProfiles = File(File(liveHomeDir, ".dsh"), "profiles")
    val backupBytes = if (stagedProfilesDir != null && SnapshotFs.exists(stagedProfilesDir)) {
      narrowedProfilesBackupStats(
        stagedProfiles = stagedProfilesDir,
        liveProfiles = liveProfiles,
        userFacingFiles = profileUserFacingFiles(stagedProfilesDir),
      ).bytes
    } else {
      estimateFactoryProfilesBytes(liveProfiles)
    }
    val stageNeed = stageUncompressedBytes.coerceAtLeast(0L)
    return stageNeed + backupBytes + backupBytes / 4 + 64L * 1024L * 1024L
  }

  /** 回收年龄门槛：只动「明显不再属于进行中事务」的残渣（见 [reclaimResidue]）。 */
  private const val RESIDUE_MIN_AGE_MS = 30L * 60L * 1000L

  /**
   * issue #271 ⑤：**事务自己**的失败残渣清理（不依赖 30 分钟年龄门槛）。
   *
   * 为什么不能用 [reclaimResidue] 代劳：那个入口的年龄门槛（30 分钟）是为「回收可能正被本次恢复
   * 引用的目录」而设的，因此**刚产生的**失败残渣这一轮不会被清——而本函数跑在**新一次事务开始前**，
   * 此刻「上一轮留下的 `*.failed-*`」已确定不再被任何进行中的事务引用（那轮已经结束）。
   *
   * 不清的后果是自我强化（issue #271 现场同形：`usr.failed-1790100675609/` 与
   * `.snapshot-previous/usr/lib` 两处残留并存）：失败残渣（全量树副本，数百 MB）→ 空间变紧 →
   * 下一次更易失败 → 又能留下新残渣。
   *
   * 安全边界：只删 [failedResidueStamp] 确认属于 `.failed-` 写点的条目；stage orphan 仍只由
   * [reclaimResidue] 按年龄回收。未知名称、未知目录与畸形时间戳一律保留；不碰
   * `previous`/`stage`（半程事务的回滚源），也不做全树递归。
   */
  fun clearFailedResidue(filesDir: File): List<String> {
    val cleared = mutableListOf<String>()
    val dirs = listOf(filesDir, File(filesDir, "home"), File(filesDir, "home/.dsh"))
    for (dir in dirs) {
      for (child in dir.listFiles() ?: continue) {
        if (failedResidueStamp(filesDir, child) == null) continue
        if (!SnapshotFs.exists(child)) continue
        // 严格删：残渣删不掉要如实抛（否则又变成「说清了其实没清」，本 issue 的病根）。
        try {
          SnapshotFs.deletePathStrict(child)
        } catch (t: Throwable) {
          // 单条清不掉不应让整次刷新在**清理阶段**就失败（真正的判死点是事务的 move 前置断言）。
          // 但必须留证：把它带进 boot-fail 的归因面。
          lastFailedResidueFailure = child.name + " (" + t.javaClass.simpleName + ")"
          continue
        }
        if (!SnapshotFs.exists(child)) cleared += child.name
      }
    }
    return cleared
  }

  /** 最近一次失败残渣清不掉的明细（诊断用；非空即表示磁盘上仍有全量树副本）。 */
  @Volatile
  var lastFailedResidueFailure: String? = null
    private set

  /**
   * 扫描残渣目录（纯函数，可单测）：
   *  - [failedResidueStamp] 确认属于事务写点的失败残渣（rollback/补偿挪开的 live 树）；
   *  - `files/` 下 [stageOrphanStamp] 确认的 `.snapshot-stage-orphan-<ts>`（stage 删不掉时挪开的解压残渣）。
   *
   * 只在事务可能写残渣的三层里观察，但不把「带 `.failed-` 的名字」直接当成所有权。当前写点
   * 只能把 `usr` 挪到 `files/usr.failed-<ts>`；把 profiles 合并失败的副本挪到
   * `files/profiles.failed-<ts>`；回滚也可能把 `files/home/.dsh/profiles` 挪到
   * `files/home/.dsh/profiles.failed-<ts>` 这一兄弟位置。因此只认这三个槽名。不做全树递归 =
   * 不把用户数据树整个走一遍（回收入口在启动路径上，必须廉价）。
   */
  fun residueDirs(filesDir: File, now: Long = System.currentTimeMillis()): List<File> {
    val out = mutableListOf<File>()
    val dirs = listOf(filesDir, File(filesDir, "home"), File(filesDir, "home/.dsh"))
    for (dir in dirs) {
      val children = dir.listFiles() ?: continue
      for (child in children) {
        val name = child.name
        val failedStamp = failedResidueStamp(filesDir, child)
        val stamp = failedStamp ?: stageOrphanStamp(filesDir, child)
        if (stamp == null) continue
        if (!SnapshotFs.exists(child)) continue
        // 年龄门槛：后缀必须是写点产生的正毫秒时间戳；畸形/旧命名保守保留。
        if (now - stamp < RESIDUE_MIN_AGE_MS) continue
        out += child
      }
    }
    return out
  }

  /**
   * 失败残渣的**所有权与写点格式**判据。
   *
   * `.failed-` 写点都使用 `live.name + ".failed-" + System.currentTimeMillis()`：
   *  - `rollbackEntry` 把 `usr` 挪到 `files/`；
   *  - `compensateFailedProfilesMerge` 把 `profiles` 挪到 `files/`；
   *  - `rollbackEntry` 也可能把 `profiles` 挪到 `files/home/.dsh/` 的兄弟位置。
   *
   * 其他名字即使含 `.failed-` 也没有生产写点，可能是用户自己的目录。`home/` 顶层的已知名条目
   * 在 swap 时要么保留、要么只装载缺失项，回滚不会把它们改名移走，因此这里不接受该层残渣。
   * 后缀必须是正十进制毫秒时间戳；解析失败或溢出的条目保守保留。
   */
  private fun failedResidueStamp(filesDir: File, child: File): Long? {
    val slots = when (child.parentFile) {
      filesDir -> listOf("usr", "profiles")
      File(filesDir, "home/.dsh") -> listOf("profiles")
      else -> return null
    }
    for (slot in slots) {
      val prefix = slot + ".failed-"
      if (!child.name.startsWith(prefix)) continue
      val suffix = child.name.substring(prefix.length)
      if (suffix.isEmpty() || suffix.any { it !in '0'..'9' }) return null
      return suffix.toLongOrNull()?.takeIf { it > 0L }
    }
    return null
  }

  /** `.snapshot-stage-orphan-<ts>` 的写点格式判据；只存在于 `files/` 顶层。 */
  private fun stageOrphanStamp(filesDir: File, child: File): Long? {
    if (child.parentFile != filesDir) return null
    if (!child.name.startsWith(STAGE_ORPHAN_PREFIX)) return null
    val suffix = child.name.substring(STAGE_ORPHAN_PREFIX.length)
    if (suffix.isEmpty() || suffix.any { it !in '0'..'9' }) return null
    return suffix.toLongOrNull()?.takeIf { it > 0L }
  }

  /**
   * issue #271 ③：事务前的**可写性预检**——`previous` 下若有本应用删不掉的条目，立即判死。
   *
   * 为什么必须在动树之前：本缺陷的致命处不是「删不掉」，而是「删不掉之后 live 已经被搬走」。
   * 一旦进入 `replaceEntry`，`move(live, previous)` 会成功（那是 rename，不需要删权限），
   * 紧接着 `move(staged, live)` 因目标非空失败，而回滚又要把 `previous`（非空的那个）搬回来——
   * 同一条链再撞一次，于是留下「node 缺失」的半搬态，引擎 90s 死亡并反复重启。
   * 在动树前判死 = 本次刷新失败但 live 完好，下次可重试。
   *
   * 深度设上限（[RESIDUE_SCAN_DEPTH]）：本函数在启动路径上，不能把几百 MB 的树整个走一遍；
   * 而真机现场被卡的 `root:root` 条目就在浅层（`usr/lib/python3.14/x/__pycache__`）。
   * 扫不到的深层残留仍由 [SnapshotFs.deletePathStrict] 兜住（它不会静默放行）。
   *
   * @throws SnapshotFsException code=`snapshot-foreign-owner`，`residue` 点名非应用属主条目。
   */
  private fun requireDeletableResidue(root: File, ownedByApp: (File) -> Boolean) {
    if (!SnapshotFs.exists(root)) return
    // 只扫到固定深度：启动路径上必须廉价，而现场被卡的 root:root 条目就在浅层。
    // 扫不到的深层残留仍由 [SnapshotFs.deletePathStrict] 兜住（它不会静默放行）。
    val foreign = foreignOwnedUnder(root, ownedByApp, RESIDUE_SCAN_DEPTH)
    if (foreign.isEmpty()) return
    val named = foreign.take(5).joinToString(", ") {
      it.absolutePath.replace(root.absolutePath + File.separator, "")
    }
    throw SnapshotFsException(
      code = CODE_FOREIGN_OWNER,
      residue = foreign,
      message = "运行时快照刷新未开始：上次事务的残留目录里有**非应用属主**的条目（存在非应用属主残留，"
        + "需先修正属主）：" + named + (if (foreign.size > 5) " 等共 " + foreign.size + " 条" else "")
        + "。应用 UID 无法删除这些条目（EACCES），继续下去只会在半搬态上失败。",
    )
  }

  /**
   * 按注入的属主探针遍历（可单测：普通 JVM 没有 root 属主文件，必须能构造）。
   * 生产路径的等价物是 [SnapshotFs.foreignOwnedEntries]（用真实 `Os.lstat`）。
   */
  internal fun foreignOwnedUnder(root: File, ownedByApp: (File) -> Boolean, maxDepth: Int): List<File> {
    if (!SnapshotFs.exists(root)) return emptyList()
    val out = mutableListOf<File>()
    fun walk(dir: File, depth: Int) {
      if (depth > maxDepth || !SnapshotFs.exists(dir)) return
      if (!ownedByApp(dir)) { out += dir; return }
      for (child in dir.listFiles() ?: return) walk(child, depth + 1)
    }
    walk(root, 0)
    return out
  }

  /** 预检的扫描深度上限（启动路径上必须廉价；现场被卡条目在浅层，见 [requireDeletableResidue]）。 */
  private const val RESIDUE_SCAN_DEPTH = 6

  /**
   * Activates [stagedRoot] over the live tree. Factory entries are journaled
   * before they are touched so [rollback] can decide from the filesystem which
   * half of the rename pair completed.
   */
  fun swap(
    filesDir: File,
    stagedRoot: File,
    usrDir: File,
    homeDir: File,
    preservedNames: Set<String>,
    fingerprint: String,
    startedAt: Long,
    onEntry: (String) -> Unit = {},
    /** UI language for the entries reported through [onEntry]; defaults to Chinese. */
    english: Boolean = false,
    /**
     * 空间前置检查（审查 §7.2-F-4 / B12）：入参是**本次交换需要保留的可用字节**，
     * 返回拒绝文案（null = 放行）。注入式而非直接调 Android StatFs，是为了让事务保持纯 JVM 可测
     * （同 `delete` 注入的既有做法）。
     */
    spaceCheck: ((requiredBytes: Long) -> String?)? = null,
    /**
     * rename 原语（默认 [SnapshotFs.move]）。注入式的原因与 `delete` 同款既有惯例：
     * 「删净 + 断言 + 搬入」这套前置契约的**失败形态**要在 JVM 上行为对照地判红，
     * 而真实文件系统在测试里不会拒绝删除（本仓已有实锤：删掉兜底后用例照样全绿）。
     * 生产面不留测试缝，只开这一个参数。
     */
    move: (File, File) -> Unit = { from, to -> SnapshotFs.move(from, to) },
    /**
     * 属主探针（默认 [SnapshotFs.ownedByApp]）。判据「这条残渣是不是本应用删得掉的」。
     * 注入是为了让「非应用属主残留」这一形态在普通 JVM（单用户、无 root 文件）上可构造。
     */
    ownerProbe: (File) -> Boolean = { file -> SnapshotFs.ownedByApp(file) },
    /**
     * 符号链接三动作（默认 java.nio）。注入原因见 [LinkPrimitives]：链接类缺陷在本机
     * （Windows 无建链权限）拿不到判红证据，必须让它们可被测试构造。
     */
    links: LinkPrimitives = PRODUCTION_LINKS,
    purpose: Purpose = Purpose.FACTORY,
    priorFingerprint: String = "",
    baseFingerprint: String = "",
    /** Affects only the retry hint. The live space check still excludes the allocated stage. */
    extractionBudget: ExtractionBudget? = null,
    /** Fault-injection seam for preservation; appended to keep existing positional arguments stable. */
    preserveCopy: (File, File) -> Unit = { from, to -> Files.copy(from.toPath(), to.toPath(), REPLACE_EXISTING) },
  ): List<String> {
    val current = readMarker(filesDir)
    if (current != null && (current.phase != Phase.STAGED || current.purpose != purpose ||
      current.fingerprint != fingerprint || current.startedAt != startedAt)) {
      throw IOException("snapshot recovery is incomplete; journal and previous runtime retained")
    }
    val stagedUsr = File(stagedRoot, "usr")
    if (!SnapshotFs.exists(stagedUsr)) throw IOException("staged runtime is missing usr/")
    // An online archive may be the same full usr/ + home/ snapshot used for factory
    // installation. Its staged home is evidence/input only; online updates never
    // activate it because home contains user data. Keep it under this transaction's
    // private stage until commit/rollback cleanup removes the owned stage root.
    // ── issue #271 ③：动第一棵树之前的**可写性预检** ──────────────────────────────
    //
    // 缺陷形态：`.snapshot-previous` 下留着历史孤儿（issue 现场是一份 9 天前的 `usr/lib`），
    // 事务已走到 `replaceEntry` 才在 `move(staged, live)` 上撞 `Directory not empty`——
    // 那一刻 `live` 已被搬走，回滚又要靠同一个 `previous`（它正是非空的那个），于是留半搬态。
    // 判据只有一条：**能在动任何东西之前判死的，绝不拖到动完之后**。
    //
    // 注意这里判的是「删除会不会被权限拒绝」，而不是「路径存在与否」：`previous` 存在本身是正常的
    // （每次 refresh 都会在 :297 先删再建），会要命的是里面**有 app uid 删不掉的条目**（root:root 残渣）。
    // 空间断言必须在**动第一棵树之前**：换到一半再 ENOSPC 只能靠回滚收拾，而回滚本身也要空间。
    //
    // 需求口径 = **交换这一步真正会新占用的字节**（不是「整棵解压树 ×2.5」——那个口径是给
    // 「解压前」检查用的，而本检查跑在解压**之后**：stage 的空间已经付过了，再按整树要 2.5 倍
    // 会把「本可成功」的刷新拒掉，属过度拦截）。swap 的新分配来自：
    //   · `mergeProfiles` 把 live 的 profiles 树整份拷成 previous（主导项，且**必须**留得下）；
    //   · 覆盖差异工厂文件前保留的 `.pre-*` 副本；
    //   · `mergeTree` 把 staged 里 live 缺的文件补进去（相对小）。
    // 其余（usr/home 顶层条目、profiles 换位）都是 rename，不占新空间。
    // 余量取 25% + 64MB：覆盖补入文件与文件系统元数据（小文件多时块开销可观）。
    if (spaceCheck != null && purpose == Purpose.FACTORY) {
      val liveProfiles = File(File(homeDir, ".dsh"), "profiles")
      val stagedProfiles = File(File(stagedRoot, "home/.dsh"), "profiles")
      val userFacingFiles = profileUserFacingFiles(stagedProfiles)
      val backupBytes = narrowedProfilesBackupStats(stagedProfiles, liveProfiles, userFacingFiles).bytes
      val preserved = preservedBytes(stagedProfiles, liveProfiles, userFacingFiles)
      val required = backupBytes + preserved + backupBytes / 4 + 64L * 1024L * 1024L
      val refusal = spaceCheck(required)
      if (refusal != null) throw InsufficientSpaceException(required, refusal, extractionBudget)
    }
    val previous = previousRoot(filesDir)
    // 预检必须在**动第一棵树之前**：这里失败 = 本次刷新干净失败（live 未动、可重试），
    // 而不是「live 已搬走、staged 搬不进来」的半搬态。
    requireDeletableResidue(previous, ownerProbe)
    preservePreviousPython(filesDir)
    SnapshotFs.deletePathStrict(previous)
    SnapshotFs.createDirectories(previous)
    writeMarker(filesDir, Marker(Phase.SWAPPING, fingerprint, startedAt, purpose = purpose, priorFingerprint = priorFingerprint, baseFingerprint = baseFingerprint))
    val moved = mutableListOf<String>()
    val created = mutableSetOf<String>()
    // #214：profiles 合并期间的工厂语义纠正说明（返回给调用方写日志/诊断）。
    val notes = mutableListOf<String>()

    replaceEntry(filesDir, moved, created, fingerprint, startedAt, "usr", stagedUsr, usrDir, File(previous, "usr"), onEntry, move, purpose, priorFingerprint, baseFingerprint)

    val stagedHome = File(stagedRoot, "home")
    if (purpose == Purpose.FACTORY && SnapshotFs.exists(stagedHome)) {
      for (entry in stagedHome.listFiles() ?: emptyArray()) {
        if (entry.name == ".dsh") {
          val liveDsh = File(homeDir, ".dsh")
          val previousDsh = File(previous, "home/.dsh")
          SnapshotFs.createDirectories(liveDsh)
          SnapshotFs.createDirectories(previousDsh)
          for (child in entry.listFiles() ?: emptyArray()) {
            val liveChild = File(liveDsh, child.name)
            if (child.name in preservedNames && SnapshotFs.exists(liveChild)) {
              // User data stays exactly where it is.
              onEntry(if (english) "Keeping user data " + child.name else "保留用户数据 " + child.name)
              continue
            }
            if (child.name == "profiles" && SnapshotFs.exists(liveChild)) {
              // 0.13.8 #167：profiles 是「工厂面 + 用户面」混合容器——工厂条目
              // 更新、用户条目（第三方依赖/.npmrc/自打补丁/追加块）保留。
              // 0.14.0 #214：工厂对同 id 的 disabled 语义改为权威（旧规则「以 live 为基」使
              // 旧版遗留的 ui-layout disable 永不被纠正 → 根服务 layout 不 activate）。
              mergeProfiles(
                filesDir, moved, created, fingerprint, startedAt, child, liveChild,
                File(previousDsh, "profiles"), onEntry, notes, links, preserveCopy,
              )
              continue
            }
            if (SnapshotFs.exists(liveChild) && child.name !in SnapshotUserData.factorySnapshotNames) {
              // Unknown .dsh entries can belong to newer app versions or user extensions.
              // Seed absent paths, but never let a factory archive erase an unclassified collision.
              onEntry(if (english) "Keeping unclassified dsh data " + child.name else "保留未分类DSH数据 " + child.name)
              continue
            }
            replaceEntry(
              filesDir, moved, created, fingerprint, startedAt,
              "home/.dsh/" + child.name, child, liveChild, File(previousDsh, child.name), onEntry, move,
            )
          }
          if ((previousDsh.listFiles() ?: emptyArray()).isEmpty()) SnapshotFs.deletePath(previousDsh)
        } else {
          // 0.13.8 #179：home 顶层条目（.gitconfig 等）= 模板 + 用户覆盖混合体，
          // 语义是 seed-if-absent——live 已存在即用户数据，永不整树替换
          // （白名单机制只作用于 .dsh 子项，对本分支无效，见坑 67 之前的取证）。
          val liveEntry = File(homeDir, entry.name)
          if (SnapshotFs.exists(liveEntry)) {
            onEntry(if (english) "Keeping user data home/" + entry.name else "保留用户数据 home/" + entry.name)
            continue
          }
          replaceEntry(
            filesDir, moved, created, fingerprint, startedAt,
            "home/" + entry.name, entry, liveEntry, File(previous, "home/" + entry.name), onEntry, move,
          )
        }
      }
    }
    writeMarker(filesDir, Marker(Phase.SWAPPED, fingerprint, startedAt, moved, purpose, priorFingerprint, baseFingerprint, created))
    return notes
  }

  /**
   * 0.13.8 #167：`profiles` 分区合并（原「整树替换」会静默抹掉用户插件生态：
   * 第三方依赖、.npmrc、pnpm-lock、自打引擎补丁、bundles 追加项全部丢失）。
   *
   * 规则（对 staged 树递归）：
   * - **staged 没有的条目一律不动**（live-only 的用户内容天然幸存，覆盖
   *   `.npmrc`/`pnpm-lock.yaml` 这类「工厂不发行」实证场景）；
   * - `package.json`：dependencies 与 dsh.profile.bundles 取**并集**，同名冲突保留用户 pin；
   * - `cordis.patch.yml`：按 id 合并——live 内容为基，追加 live 缺失的工厂块；
   * - 其余双存条目：工厂权威（staged 覆盖）。
   *
   * 原子性（review C4 收紧）：合并失去 rename 的事务性，因此先整目录**深拷贝备份**再合并。
   * 旧实现「先记 journal 后拷贝」：拷贝中途被杀 → journal 已声明 displaced 而 previous 只有半份，
   * 恢复路径用半份覆盖 live（用户插件生态/node_modules 缺失）。现在顺序改为：
   *   拷贝到 `profiles.copying` → 原子 rename 为 previous → **才**写 journal。
   * 崩溃窗口只可能留下不带 journal 的 `.copying` 残渣（下次刷新清掉），恢复路径信任的
   * previous 一律是完整备份；宁可本次刷新失败（marker 不被清、下次重试），绝不半份覆盖。
   */
  // 0.14.5（S-1）合并：摘除后的 `- insert:` 空壳收尾**唯一实现**在
  // [PluginMounts.dropEmptyInsertWrappers]（本文件原有一份逐字节等价副本，两处同源必然漂移）。
  // D11 的实质——「选择摘哪一条」与「清理空壳」解耦——在调用点体现：本文件在**全部摘除完成之后**
  // 一次性判定空壳，见 [reconcileRemovedProfilePlugins]。

  /**
   * 从工厂 profile 的 package.json 摘掉退役依赖，**不依赖新快照是否还带这份清单**。
   *
   * 为什么不复用 [mergePackageJson]：它只在 staged 有同名文件时才跑；工厂新快照已经不再
   * 写 retired 依赖时它压根不执行，覆盖升级后老设备上的依赖行会一直留着。这里把工厂侧
   * 当成空清单跑同一套 [ProfilePackageManifest.merge]，语义正好是「只摘退役、不添新键」。
   *
   * 判不准就不动：符号链接、读不到、JSON 不合法一律跳过（迁移是删除动作）。
   */
  private fun retireManifestDependencies(profile: File, notes: MutableList<String>) {
    val manifest = File(profile, "package.json")
    if (!manifest.isFile || SnapshotFs.isSymbolicLink(manifest)) return
    val liveText = runCatching { manifest.readText() }.getOrNull() ?: return
    val merged = ProfilePackageManifest.merge(liveText, "{}") ?: return
    if (merged == liveText) return
    writeTextAtomic(manifest, merged, "package.json") { validateJson(it, "package.json") }
    notes += "profile " + profile.name + "：摘除 package.json 中的退役依赖与 bundles"
  }

  /**
   * 按**精确包名**摘除依赖与 bundles 条目（旧执行器专用）。
   *
   * 与 [retireManifestDependencies] 的区别是本函数只动调用方给出的包名：用户在自建 profile 里
   * 装的其它第三方插件、以及历史退役项（`dsh-undo-savepoint` 等）一律原样保留。
   * 判不准就不动：符号链接、读不到、JSON 不合法一律跳过并留 note。
   */
  private fun retireManifestPackages(profile: File, packages: List<String>, notes: MutableList<String>) {
    val manifest = File(profile, "package.json")
    if (!manifest.isFile || SnapshotFs.isSymbolicLink(manifest)) return
    val text = runCatching { manifest.readText() }.getOrNull() ?: return
    val root = runCatching { org.json.JSONObject(text) }.getOrNull() ?: return
    var changed = false
    for (section in listOf("dependencies", "devDependencies", "optionalDependencies", "peerDependencies")) {
      val deps = root.optJSONObject(section) ?: continue
      for (name in packages) {
        if (deps.has(name)) { deps.remove(name); changed = true }
      }
    }
    for (bundles in listOfNotNull(
      root.optJSONArray("dsh.profile.bundles"),
      root.optJSONObject("dsh")?.optJSONObject("profile")?.optJSONArray("bundles"),
    )) {
      val kept = org.json.JSONArray()
      var dropped = false
      for (i in 0 until bundles.length()) {
        val item = bundles.optString(i)
        if (item in packages) { dropped = true; changed = true; continue }
        kept.put(item)
      }
      if (!dropped) continue
      while (bundles.length() > 0) bundles.remove(0)
      for (i in 0 until kept.length()) bundles.put(kept.getString(i))
    }
    if (!changed) return
    writeTextAtomic(manifest, root.toString(2), "package.json") { validateJson(it, "package.json") }
    notes += "profile " + profile.name + "：摘除 package.json 中的旧手机执行器依赖 " + packages.joinToString(",")
  }
  /**
   * 已摘除插件的**存量迁移**（0.14.1 D-1 的设备侧收尾）。
   *
   * 为什么必须有它（设备实测，不是推演）：profile 根的两个清单是**用户面**（[mergeProfiles] 里
   * `userFacingFiles` 的语义），所以 `cordis.patch.yml` 与 `node_modules` 里的第三方包在升级时
   * **不会被工厂面替换**。于是「从注入集摘除一个插件」在**已完成升级的老设备上等于没摘**：
   * 实测（16416 覆盖安装本轮构建）`profiles/web/node_modules/@aiwayds/dsh-model-sync` 仍在、
   * 清单里的挂载条目仍在 3 处 —— 插件照旧加载、照旧写用户的模型设置，
   * 而新装用户（净安装）完全正常。这正是「幽灵缺陷」的定义形态：一类用户有问题、另一类没有。
   *
   * 迁移内容（逐条具名，不做通用清理——用户自己装的第三方插件必须原样保留）：
   *   ① 从每个 profile 的 `cordis.patch.yml` 摘掉该插件的 insert 条目（两行：id + name）；
   *   ② 删除该插件在 profile `node_modules` 下的包目录。
    * 幂等：条目/目录已不在时是空操作（每轮刷新都会跑，必须无副作用）。
    *
    * 边界（native 控制切流加严）：
    * - 只动**工厂拥有的 profile**：新快照（[stagedProfiles]）里存在同名 profile，或该 profile 自述为
    *   出厂容器（`name=dsh-profile-*` / 带 `dsh.profile` 块）。用户自建 profile 里的同包可能是
    *   用户自己装的，一律跳过并留档，不按目录名猜归属。
    * - profile 目录、`node_modules`、`@scope` 三层都按 NOFOLLOW 判定；任一层是符号链接就跳过——
    *   跟随它会把删除作用到 profile 之外（用户数据或共享农场）。
    *
   * @param liveProfiles live 的 `home/.dsh/profiles`。
   * @param stagedProfiles 新快照的 `home/.dsh/profiles`（工厂归属的权威证据）。
    * @param notes [mergeProfiles] 的说明列表（迁移动作逐条留档，供 swapNotes 日志）。
    */
  private fun reconcileRemovedProfilePlugins(
    liveProfiles: File,
    stagedProfiles: File,
    notes: MutableList<String>,
    recordBackups: (List<File>) -> Unit,
  ) {
    val profiles = liveProfiles.listFiles() ?: return
    val factoryNames = (stagedProfiles.listFiles() ?: emptyArray())
      .filter { it.isDirectory }
      .map { it.name }
      .toHashSet()
    // 旧执行器（allProfiles）覆盖**所有** profile：用户自建 profile 里挂一份旧 manage/vdisplay
    // 同样是第二个输入来源（双 input）。它们的依赖行与 bundles 也按精确包名摘除；
    // 这里刻意不复用 [retireManifestDependencies]——那个会连 `dsh-undo-savepoint` 一起摘，
    // 而本轮只授权这两个旧执行器，历史退役项的保护策略不变。
    for (profile in profiles) {
      val packages = REMOVED_PROFILE_PLUGINS.filter { it.allProfiles }.map { it.packageName }
      if (packages.isNotEmpty()) retireManifestPackages(profile, packages, notes)
    }
    // ③ package.json 的退役依赖必须**与「新快照是否也带这份清单」解耦**：
    // [mergePackageJson] 只对 staged 里存在的 package.json 运行，新工厂快照不再写退役依赖时
    // 它压根不会执行，老设备上的依赖就一直留着（retiresAndroidManageAndVdisplay 实测判红）。
    // 这里对每个工厂 profile 直接用「{}+退役摘除」跑一遍并集，等价于「只摘退役、不添新键」。
    for (profile in profiles) {
      if (profile.name !in factoryNames && !isFactoryOwnedProfile(profile)) continue
      retireManifestDependencies(profile, notes)
    }
    for (removed in REMOVED_PROFILE_PLUGINS) {
      for (profile in profiles) {
        if (!removed.allProfiles && profile.name !in factoryNames && !isFactoryOwnedProfile(profile)) {
          notes += "profile " + profile.name + "：非工厂 profile，保留 " + removed.packageName + "（不按名字猜归属）"
          continue
        }
        val stagedProfile = File(stagedProfiles, profile.name)
        // 新快照仍提供这个包时它属于**工厂内容**（例如 pnpm 嵌套布局下的包目录），不是存量残渣：
        // mergeTree 已把它按工厂件覆盖进来，这里再删就是把工厂件删掉（nestedCordisPatchYml 实测判红）。
        val factoryStillProvides = SnapshotFs.exists(
          File(File(stagedProfile, "node_modules"), removed.packageName),
        )
        // 清单里是否还有条目指向这个包（用户自装同 id/同名的、或带 config: 被保留的工厂条目）。
        // 有引用就不能删目录，否则留下一条指向空目录的装配条目。
        var stillReferenced = false
        // ① 清单条目
        val patch = File(profile, "cordis.patch.yml")
        if (patch.isFile) {
          val lines = patch.readLines()
          val kept = mutableListOf<String>()
          val backupFragments = mutableListOf<String>()
          var dropped = 0
          // 摘除单位是**整个条目**（缩进块），不是固定两行。旧实现写死 `index += 2`，在真实形态
          // 下会把条目摘成空壳键（apk #249，设备实测 boot 期 TypeError）：
          //   - insert:
          //       - id: dsh-model-sync          <- 删掉
          //         name: '@aiwayds/dsh-model-sync'  <- 删掉
          //   ⇒ 只剩 `- insert:`，YAML 解析成 null ⇒ loader 拿到 nil 条目即崩。
          // 这里改成「消耗 id 行 + 其后所有更深缩进的行」，并把因此变空的
          // `- insert:` 包装行一并摘掉（否则它仍是一个 null 条目）。
          val idIndent = { line: String -> line.indexOfFirst { !it.isWhitespace() } }
          // 条目边界 = 缩进回到 <= id 行缩进的下一个非空行（空行不算边界，注释算内容）
          var index = 0
          while (index < lines.size) {
            val trimmed = lines[index].trim()
            // 旧执行器按**包名**识别：换个挂载 id 仍指向同一个包，旧工具面照样会注册。
            // 其它退役项仍只认精确 id（用户自装同 id 不同包 fork 必须保留）。
            val idMatches = trimmed == "- id: " + removed.mountId
            val candidateId = removed.allProfiles && trimmed.startsWith("- id: ")
            if (idMatches || candidateId) {
              // 再确认 name 就是被摘除的包名，避免误删「同 id 但不同包」的用户自定义条目。
              // name 行可能不在紧邻下一行（条目里允许有其它键/注释），故在条目跨度内找。
              val idIndentWidth = idIndent(lines[index])
              var end = index + 1
              while (end < lines.size) {
                val candidate = lines[end]
                if (candidate.isBlank()) { end += 1; continue }
                if (idIndent(candidate) <= idIndentWidth) break
                end += 1
              }
              val itemBody = lines.subList(index + 1, end)
              val nameLine = itemBody.firstOrNull { it.trim().startsWith("name:") }?.trim().orEmpty()
              val matches = nameLine == "name: '" + removed.packageName + "'" ||
                nameLine == "name: \"" + removed.packageName + "\""
              // 带 `config:` 的条目是用户配置面（与 FactoryProfilePatch 的 hasEntryConfig 同一口径）：
              // 摘掉它等于删用户的配置，宁可留着并在日志里说明，也不做物理清退。
              val userConfigured = itemBody.any { it.trimEnd('\r').trimStart().startsWith("config:") }
              // 旧执行器（allProfiles）即使带用户 config 也要解除注册：它一旦在场就是第二个
              // 输入执行器（双 input）。配置不丢——摘除前把整段条目另存备份文件，日志点名路径。
              val removable = matches && (removed.allProfiles || !userConfigured)
              if (removable) {
                dropped += 1
                if (userConfigured) backupFragments += lines.subList(index, end).joinToString("\n")
                // 0.14.2（D11）：摘除**只作用于目标条目** —— 旧实现在这里用「缩进区间里还有没有
                // 兄弟」的启发式顺手摘 `- insert:` 包装行，判据一旦误判，连坐范围就从「目标条目」
                // 放大到「整组」：同组里我们自己的硬清单插件一起消失（实测反证：2 子组里摘
                // host-web-compat 会连带删掉 shell-termux，而日志只说摘了 1 处）。
                // 现在无条件只消费 [index, end) 这一段；是否残留 `- insert:` 空壳由
                // [PluginMounts.dropEmptyInsertWrappers] 在**全部摘除完成之后**按「组内还有没有子条目」统一判定。
                index = end
                continue
              }
              if (matches) stillReferenced = true
            }
            kept += lines[index]
            index += 1
          }
          if (dropped > 0) {
            val tidied = PluginMounts.dropEmptyInsertWrappers(kept)
            val text = tidied.joinToString("\n") + (if (tidied.isNotEmpty()) "\n" else "") +
              "# 0.14.1：已摘除 " + removed.mountId + "（升级迁移自动清理；本行由 SnapshotTransaction 写入）\n"
            patch.writeText(text)
            notes += "profile " + profile.name + "：摘除挂载 " + removed.mountId + "（" + dropped + " 处）"
            if (backupFragments.isNotEmpty()) {
              val stamp = System.currentTimeMillis().toString() + "-" + java.util.UUID.randomUUID()
              val backup = File(patch.parentFile, ".pre-cordis.patch.yml-" + stamp + ".retired")
              recordBackups(listOf(backup))
              AtomicFileReplace.writeText(backup, backupFragments.joinToString("\n") + "\n")
              notes += "profile " + profile.name + "：退役条目的用户配置已备份 -> " + backup.name
            }
          }
          // 摘除后仍有条目指向该包 ⇒ 目录必须留着，按「条目还在、包没了」判红比留一份包更坏。
          if (kept.any { it.trim().startsWith("name:") && it.contains(removed.packageName) }) {
            stillReferenced = true
          }
        }
        // ② 包目录
        val packageDir = File(File(profile, "node_modules"), removed.packageName)
        val nodeModules = File(profile, "node_modules")
        val scopeDir = packageDir.parentFile
        // 父路径不得跟随指向外部的符号链接：`node_modules` 或 `@scope` 任一层是链接时，
        // packageDir 已经落在 profile 之外（共享农场/用户目录），deletePath 会顺着真实路径删过去。
        // pnpm 的 node_modules 里本来就有大量链接，因此这里必须按 NOFOLLOW 逐层判定而不是 File.isDirectory。
        // 链接本身也算「该包在场」：旧执行器常常以链接形式装进 node_modules（pnpm 共享农场），
        // 只删实体目录会留下一个仍可解析的链接 ⇒ 旧执行器照样加载。
        val packagePresent = SnapshotFs.exists(packageDir) || SnapshotFs.isSymbolicLink(packageDir)
        val escaped = listOf(profile, nodeModules, scopeDir).any { it != null && SnapshotFs.isSymbolicLink(it) }
        if (escaped) {
          notes += "profile " + profile.name + "：" + removed.packageName + " 的父路径是符号链接，跳过物理删除（不跟随到 profile 之外）"
        } else if (factoryStillProvides || stillReferenced) {
          // 工厂件 / 仍有引用：不动目录，只留档。
          if (!factoryStillProvides) {
            notes += "profile " + profile.name + "：" + removed.packageName + " 仍被清单条目引用，保留包目录"
          }
        } else if (packagePresent) {
          SnapshotFs.deletePath(packageDir)
          if (!SnapshotFs.exists(packageDir)) {
            notes += "profile " + profile.name + "：删除存量包 " + removed.packageName
          }
          // 作用域目录（`node_modules/@scope`）删空后一并清掉：留着空目录会让人误以为包还在
          // （构建期的 prune 也是这个语义）。同样只删真正的目录，不删指向外部的链接。
          if (scopeDir != null && scopeDir.name.startsWith("@") &&
            !SnapshotFs.isSymbolicLink(scopeDir) && (scopeDir.listFiles() ?: emptyArray()).isEmpty()) {
            SnapshotFs.deletePath(scopeDir)
          }
        }
      }
    }
  }

  private fun mergeProfiles(
    filesDir: File,
    moved: MutableList<String>,
    created: MutableSet<String>,
    fingerprint: String,
    startedAt: Long,
    stagedProfiles: File,
    liveProfiles: File,
    previousProfiles: File,
    onEntry: (String) -> Unit,
    notes: MutableList<String>,
    links: LinkPrimitives = PRODUCTION_LINKS,
    preserveCopy: (File, File) -> Unit = { from, to -> Files.copy(from.toPath(), to.toPath(), REPLACE_EXISTING) },
  ) {
    val userFacingFiles = profileUserFacingFiles(stagedProfiles)
    // ① 备份先写临时名（拷贝失败/被杀 = live 与 journal 都不受影响）
    val copying = File(previousProfiles.parentFile, previousProfiles.name + ".copying")
    SnapshotFs.deletePath(copying)
    SnapshotFs.deletePath(previousProfiles)
    SnapshotFs.createDirectories(previousProfiles.parentFile ?: filesDir)
    val backupPlan = copyNarrowedProfilesBackup(stagedProfiles, liveProfiles, copying, links, userFacingFiles)
    // ①b 备份对账（issue #273 ①）：按实际收窄规划的 TreeStats 逐项齐平，残缺就响亮失败。
    verifyBackupStatsComplete(liveProfiles, copying, backupPlan.expectedStats)
    if (backupPlan.narrowed) {
      writeNarrowedMarker(copying, backupPlan.addedRelPaths)
    }
    // ② 备份完整落位（同目录原子 rename）后才记账——此后 rollbackEntry 信任 previous。
    // issue #271：rename 的目标必须**已清空**，用严格版（删不净即抛，绝不带着非空目标去 move）。
    SnapshotFs.deletePathStrict(previousProfiles)
    SnapshotFs.move(copying, previousProfiles)
    moved += "home/.dsh/profiles"
    writeMarker(filesDir, Marker(Phase.SWAPPING, fingerprint, startedAt, moved.toList(), created = created))
    try {
      // 用户面 = 只有 **profile 根** 的两个清单（profiles/<name>/package.json 与 cordis.patch.yml）：
      // 用户 pin / 用户追加块只可能在这里。其下 node_modules 子树内的清单属工厂面——0.14.0 P0：
      // 旧实现把「并集」规则递归套到嵌套清单，只合并 dependencies/bundles 而丢掉工厂新增的
      // exports 等字段，live 树因此变成「旧清单 + 新文件」的混合体，插件跨包 import
      // "./route-auth" 直接 ERR_PACKAGE_PATH_NOT_EXPORTED（引擎 exit=1）。
      val recordBackups: (List<File>) -> Unit = { paths ->
        if (backupPlan.narrowed) recordNarrowedBackups(previousProfiles, liveProfiles, paths)
      }
      mergeTree(stagedProfiles, liveProfiles, notes, userFacingFiles, preserveCopy, links, recordBackups)
      reconcileRemovedProfilePlugins(liveProfiles, stagedProfiles, notes, recordBackups)
      val suffix = if (notes.isEmpty()) "" else "；工厂语义纠正 " + notes.size + " 处"
      onEntry("home/.dsh/profiles (merged" + suffix + ")")
    } catch (t: Throwable) {
      throw compensateFailedProfilesMerge(filesDir, liveProfiles, previousProfiles, t, links)
    }
  }

  private fun compensateFailedProfilesMerge(
    filesDir: File,
    liveProfiles: File,
    previousProfiles: File,
    original: Throwable,
  ): Throwable = compensateFailedProfilesMerge(filesDir, liveProfiles, previousProfiles, original, PRODUCTION_LINKS)

  private fun compensateFailedProfilesMerge(
    filesDir: File,
    liveProfiles: File,
    previousProfiles: File,
    original: Throwable,
    links: LinkPrimitives,
  ): Throwable {
    try {
      val narrowedMarker = File(previousProfiles, NARROWED_PROFILES_MARKER)
      if (narrowedMarker.isFile) {
        restoreNarrowedProfiles(previousProfiles, liveProfiles, links)
      } else {
        SnapshotFs.deletePath(liveProfiles)
        if (SnapshotFs.exists(liveProfiles)) {
          // 删不净（deletePath 逐项容错）→ 不能 move 到非空目标。
          // 改名只动父目录项、不递归子项，是此处最后可用的手段。
          SnapshotFs.move(liveProfiles, File(filesDir, liveProfiles.name + ".failed-" + System.currentTimeMillis()))
        }
        SnapshotFs.move(previousProfiles, liveProfiles)
      }
    } catch (compensation: Throwable) {
      // 原始异常优先：补偿失败仅作 suppressed 附注，绝不取代真因。
      original.addSuppressed(compensation)
    }
    return original
  }

  /**
   * 工厂拥有的 profile（web / headless 这类出厂 seed）：`package.json` 的 `name=dsh-profile-*`
   * 且带 `dsh.profile` 块，与 `EngineManager.isFactoryOwnedProfile` 同一判据。
   * 本文件不依赖 Android 上下文，故就地实现一份纯 JVM 版本。
   *
   * 读不到、被解析失败或 package.json 本身是符号链接一律 false：迁移是**删除**动作，判不准就不动。
   */
  internal fun isFactoryOwnedProfile(profileDir: File): Boolean {
    val pkg = File(profileDir, "package.json")
    if (!pkg.isFile || SnapshotFs.isSymbolicLink(pkg)) return false
    return try {
      val json = org.json.JSONObject(pkg.readText())
      // 出厂 seed 的两种形态：带 `name=dsh-profile-*` 的完整形态，以及只写 `dsh.profile` 块的
      // 最小形态（旧版快照与部分测试夹具就是这样，覆盖升级的真实设备上也存在）。
      // 判据始终落在「这是工程的 profile 容器」这一结构上，不看目录名。
      val named = json.optString("name").startsWith("dsh-profile-")
      val profiled = json.optJSONObject("dsh")?.optJSONObject("profile") != null
      named || profiled
    } catch (_: Throwable) {
      false
    }
  }

  /**
   * 深拷贝（**不跟随** symlink，但**复制链接本身**）。失败即抛，由调用方回滚。
   *
   * 【issue #273 ① 修复】旧实现在链接处 `return`，注释写「链接属运行时残渣，不复制」。
   * 该假定是错的：pnpm 的 `node_modules` 结构**大量依赖符号链接**（现网实测 501 个），
   * 而 profiles 回滚的唯一数据源就是这份备份。备份里没有链接 ⇒
   *   ① 回滚后 `node_modules` 结构损毁、模块解析失败（引擎起不来）；
   *   ② 更坏的是**没有任何一层会发现**：备份「合法但残缺」，对账缺失（见 [verifyBackupComplete]）。
   * 现在改为按 NOFOLLOW 读出的链接目标**原样重建**（不解析、不跟随），与
   * [SnapshotFs.treeStats] 的对账口径一致。
   */
  /**
   * 符号链接三动作的**可注入接缝**（issue #273 ① 的判别力）。
   *
   * 为什么必须抽出来（review C1 判据 + 本轮实锤）：本机 Windows 无 `SeCreateSymbolicLinkPrivilege`，
   * 真建链接的 e2e 用例只能报 SKIP ⇒ 「回滚重建链接」这半个缺陷在开发机上**拿不到任何判红证据**。
   * 而「环境受限」不是把缺陷留成未验证的理由（与 `swap` 的 `move`/`delete`/`ownerProbe`/`spaceCheck`
   * 同款既有范式）：把三动作抽成参数后，测试可以传**记录型 + 可失败型**实现，本机即可行为对照：
   *   · 正例：源是链接 ⇒ 必须调用 [linkTargetOf] + [createLink]，且目标名与源**逐字相同**；
   *   · 反例：把判据换成「一律当普通文件」⇒ 用例判红；
   *   · 反例：[createLink] 抛 IOException ⇒ 必须**向上冒错**，不得静默跳过（静默正是本缺陷的成因）。
   *
   * 生产面不留测试缝：默认实现即 java.nio 的真实调用。
   */
  internal interface LinkPrimitives {
    /** 该条目是否为符号链接（NOFOLLOW 语义）。 */
    fun isLink(file: File): Boolean
    /** Broken links count as entries. An I/O error is not evidence of absence. */
    fun existsNoFollow(file: File): Boolean = try {
      Files.readAttributes(file.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS)
      true
    } catch (_: java.nio.file.NoSuchFileException) {
      false
    }
    /** 读出链接目标（不解析、可为悬空）。 */
    fun linkTargetOf(file: File): java.nio.file.Path
    /** 在 [dest] 处创建指向 [target] 的符号链接。 */
    fun createLink(dest: File, target: java.nio.file.Path)
  }

  /** 生产实现：java.nio 真实调用。 */
  private val PRODUCTION_LINKS = object : LinkPrimitives {
    override fun isLink(file: File): Boolean =
      Files.readAttributes(file.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS).isSymbolicLink

    override fun linkTargetOf(file: File): java.nio.file.Path = Files.readSymbolicLink(file.toPath())

    override fun createLink(dest: File, target: java.nio.file.Path) {
      Files.createSymbolicLink(dest.toPath(), target)
      Unit
    }
  }

  /**
   * 深拷贝（**不跟随** symlink，但**复制链接本体**）。失败即抛，由调用方回滚。
   *
   * 【issue #273 ① 修复】旧实现在链接处 `return`，注释写「链接属运行时残渣，不复制」。
   * 该假定是错的：pnpm 的 `node_modules` 结构**大量依赖符号链接**（现网实测 501 个），
   * 而 profiles 回滚的唯一数据源就是这份备份。备份里没有链接 ⇒
   *   ① 回滚后 `node_modules` 结构损毁、模块解析失败（引擎起不来）；
   *   ② 更坏的是**没有任何一层会发现**：备份「合法但残缺」，对账缺失（见 [verifyBackupComplete]）。
   * 现在改为按 NOFOLLOW 读出的链接目标**原样重建**（不解析、不跟随），与
   * [SnapshotFs.treeStats] 的对账口径一致。
   *
   * 失败语义（刻意与旧实现相反）：读链接目标失败或建链接失败**一律向上抛**——
   * 「读不到/建不了就跳过」会让备份静默残缺，正是本缺陷的成因。
   *
   * @param links 链接三动作（默认 java.nio；测试注入记录型/可失败型实现）。
   */
  private fun copyRecursivelyStrict(
    source: File,
    destination: File,
    links: LinkPrimitives = PRODUCTION_LINKS,
  ) {
    val attrs = Files.readAttributes(
      source.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS,
    )
    when {
      // 【判别力关键】分支判据必须走可注入的 [LinkPrimitives.isLink]，**不能**直接读
      // `attrs.isSymbolicLink`：那样接缝只被下游调用、判据仍锁在真实文件系统上，
      // 本机（无建链权限）注入的替身永远不会被问到 ⇒ 用例又变成「有接缝但无判别力」。
      // 生产实现的 [PRODUCTION_LINKS.isLink] 就是 `attrs.isSymbolicLink`，语义完全不变。
      links.isLink(source) -> {
        // 复制链接本体：读出原始目标（可能悬空，正是链接的合法形态），在目标处重建。
        val linkTarget = links.linkTargetOf(source)
        destination.parentFile?.let { SnapshotFs.createDirectories(it) }
        // 目标已存在（同目录重拷）先删，createSymbolicLink 不会覆盖既有条目。
        if (SnapshotFs.exists(destination)) SnapshotFs.deletePath(destination)
        links.createLink(destination, linkTarget)
      }
      attrs.isDirectory -> {
        SnapshotFs.createDirectories(destination)
        for (child in source.listFiles() ?: emptyArray()) {
          copyRecursivelyStrict(child, File(destination, child.name), links)
        }
      }
      attrs.isRegularFile -> {
        Files.copy(
          source.toPath(), destination.toPath(),
          REPLACE_EXISTING, COPY_ATTRIBUTES,
        )
      }
    }
  }

  /**
   * 备份完整性对账（issue #273 ①）：[copied] 必须与 [source] 逐项齐平。
   *
   * 为什么**必须数链接**：只比条目总数会被「少一个链接、多一个文件」等量替换蒙混过去，
   * 而链接缺失正是本缺陷让引擎起不来的直接原因。
   *
   * @throws SnapshotFsException code=`snapshot-backup-incomplete` —— 明确报错，**绝不**把半份备份当 live 搬回。
   */
  private data class ProfilesBackupPlan(
    val narrowed: Boolean,
    val expectedStats: SnapshotFs.TreeStats,
    val addedRelPaths: List<String>,
  )

  private fun allProfilesRemovedPackageNames(): Set<String> =
    REMOVED_PROFILE_PLUGINS.filter { it.allProfiles }.mapTo(HashSet()) { it.packageName }

  private fun estimateFactoryProfilesBytes(liveProfiles: File): Long {
    if (!SnapshotFs.exists(liveProfiles)) return 0L
    val retiredPackages = allProfilesRemovedPackageNames()
    var total = 0L
    for (profile in liveProfiles.listFiles() ?: emptyArray()) {
      if (SnapshotFs.isSymbolicLink(profile)) continue
      if (isFactoryOwnedProfile(profile)) {
        total += SnapshotFs.sizeOf(profile)
      } else if (profile.isDirectory) {
        for (manifestName in listOf("package.json", "cordis.patch.yml")) {
          val manifest = File(profile, manifestName)
          if (manifest.isFile && !SnapshotFs.isSymbolicLink(manifest)) total += manifest.length()
        }
        val nm = File(profile, "node_modules")
        if (nm.isDirectory && !SnapshotFs.isSymbolicLink(nm)) {
          for (pkgName in retiredPackages) {
            val pkgDir = File(nm, pkgName)
            if (SnapshotFs.exists(pkgDir)) total += SnapshotFs.sizeOf(pkgDir)
          }
        }
      }
    }
    return total
  }

  private fun visitNarrowedProfileBackup(
    stagedProfiles: File,
    liveProfiles: File,
    userFacingFiles: Set<String>,
    links: LinkPrimitives,
    copyInto: File? = null,
  ): ProfilesBackupPlan {
    if (!SnapshotFs.exists(liveProfiles)) {
      return ProfilesBackupPlan(false, SnapshotFs.TreeStats(0L, 0L, 0L), emptyList())
    }
    if (!SnapshotFs.exists(stagedProfiles)) {
      if (copyInto != null) copyRecursivelyStrict(liveProfiles, copyInto, links)
      return ProfilesBackupPlan(false, SnapshotFs.treeStats(liveProfiles), emptyList())
    }
    val stagedNames = (stagedProfiles.listFiles() ?: emptyArray())
      .filter { it.isDirectory && !SnapshotFs.isSymbolicLink(it) }
      .mapTo(HashSet()) { it.name }
    val retiredPackages = allProfilesRemovedPackageNames()
    var entries = 0L
    var linkCount = 0L
    var bytes = 0L
    val added = mutableListOf<String>()

    fun recordAndCopyLeaf(liveItem: File, destItem: File?) {
      entries += 1
      if (links.isLink(liveItem)) {
        // Match SnapshotFs.treeStats(copied) which inspects OS symbolic links rather than test doubles.
        if (SnapshotFs.isSymbolicLink(liveItem)) linkCount += 1
        if (destItem != null) {
          val target = links.linkTargetOf(liveItem)
          destItem.parentFile?.let { SnapshotFs.createDirectories(it) }
          if (SnapshotFs.exists(destItem)) SnapshotFs.deletePath(destItem)
          links.createLink(destItem, target)
        }
        return
      }
      val attrs = Files.readAttributes(liveItem.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS)
      if (attrs.isRegularFile) {
        bytes += attrs.size()
        if (destItem != null) {
          destItem.parentFile?.let { SnapshotFs.createDirectories(it) }
          Files.copy(liveItem.toPath(), destItem.toPath(), REPLACE_EXISTING, COPY_ATTRIBUTES)
        }
      }
    }

    fun copyWholeForStats(src: File, dst: File?) {
      if (links.isLink(src)) {
        recordAndCopyLeaf(src, dst)
        return
      }
      val attrs = Files.readAttributes(src.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS)
      if (attrs.isDirectory) {
        entries += 1
        if (dst != null) SnapshotFs.createDirectories(dst)
        for (child in src.listFiles() ?: emptyArray()) {
          copyWholeForStats(child, dst?.let { File(it, child.name) })
        }
      } else if (attrs.isRegularFile) {
        recordAndCopyLeaf(src, dst)
      }
    }

    fun copyNarrowedFactoryDir(stagedDir: File?, liveDir: File, dstDir: File?, mustInclude: Boolean) {
      if (links.isLink(liveDir)) {
        recordAndCopyLeaf(liveDir, dstDir)
        return
      }
      val attrs = Files.readAttributes(liveDir.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS)
      if (attrs.isDirectory) {
        val children = liveDir.listFiles() ?: emptyArray()
        val childDsts = mutableListOf<() -> Unit>()
        var hasContent = false
        for (child in children) {
          val stagedChild = stagedDir?.takeIf { it.isDirectory && !SnapshotFs.isSymbolicLink(it) }?.let { File(it, child.name) }
          val childDst = dstDir?.let { File(it, child.name) }
          if (links.isLink(child)) {
            hasContent = true
            childDsts += { recordAndCopyLeaf(child, childDst) }
            continue
          }
          val childAttrs = Files.readAttributes(child.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS)
          if (childAttrs.isDirectory) {
            val beforeEntries = entries
            val stagedSubDir = if (stagedChild != null && stagedChild.isDirectory && !SnapshotFs.isSymbolicLink(stagedChild)) stagedChild else null
            copyNarrowedFactoryDir(stagedSubDir, child, childDst, mustInclude = false)
            if (entries > beforeEntries) hasContent = true
          } else if (childAttrs.isRegularFile) {
            val userFacing = stagedChild != null && stagedChild.absolutePath in userFacingFiles
            val identicalFactory = !userFacing &&
              stagedChild != null &&
              stagedChild.isFile &&
              !SnapshotFs.isSymbolicLink(stagedChild) &&
              sameFileMode(stagedChild, child) && sameContent(stagedChild, child)
            if (!identicalFactory) {
              hasContent = true
              childDsts += { recordAndCopyLeaf(child, childDst) }
            }
          }
        }
        if (mustInclude || hasContent) {
          entries += 1
          if (dstDir != null) SnapshotFs.createDirectories(dstDir)
        }
        for (run in childDsts) run()
      } else if (attrs.isRegularFile) {
        val userFacing = stagedDir != null && stagedDir.absolutePath in userFacingFiles
        val identicalFactory = !userFacing &&
          stagedDir != null &&
          stagedDir.isFile &&
          !SnapshotFs.isSymbolicLink(stagedDir) &&
          sameFileMode(stagedDir, liveDir) && sameContent(stagedDir, liveDir)
        if (mustInclude || !identicalFactory) {
          recordAndCopyLeaf(liveDir, dstDir)
        }
      }
    }

    fun collectAddedPaths(stagedDir: File, liveDir: File, relPrefix: String) {
      if (!SnapshotFs.exists(liveDir)) {
        if (relPrefix.isNotEmpty()) added += relPrefix
        return
      }
      if (!stagedDir.isDirectory || SnapshotFs.isSymbolicLink(stagedDir) || !liveDir.isDirectory || SnapshotFs.isSymbolicLink(liveDir)) {
        return
      }
      for (child in stagedDir.listFiles() ?: emptyArray()) {
        val rel = if (relPrefix.isEmpty()) child.name else relPrefix + "/" + child.name
        val liveChild = File(liveDir, child.name)
        if (!isEntryPresentNoFollow(liveChild, links)) {
          added += rel
        } else if (child.isDirectory && !SnapshotFs.isSymbolicLink(child)) {
          collectAddedPaths(child, liveChild, rel)
        }
      }
    }

    if (copyInto != null) SnapshotFs.createDirectories(copyInto)
    for (profile in liveProfiles.listFiles() ?: emptyArray()) {
      val dstProfile = copyInto?.let { File(it, profile.name) }
      if (links.isLink(profile) || profile.isFile) {
        recordAndCopyLeaf(profile, dstProfile)
        continue
      }
      if (!profile.isDirectory) continue
      val isFactory = profile.name in stagedNames || isFactoryOwnedProfile(profile)
      if (isFactory) {
        val stagedProfile = File(stagedProfiles, profile.name).takeIf { SnapshotFs.exists(it) }
        copyNarrowedFactoryDir(stagedProfile, profile, dstProfile, mustInclude = true)
      } else {
        entries += 1
        if (dstProfile != null) SnapshotFs.createDirectories(dstProfile)
        for (manifestName in listOf("package.json", "cordis.patch.yml")) {
          val liveFile = File(profile, manifestName)
          if (liveFile.isFile && !SnapshotFs.isSymbolicLink(liveFile)) {
            recordAndCopyLeaf(liveFile, dstProfile?.let { File(it, manifestName) })
          }
        }
        val liveNm = File(profile, "node_modules")
        if (liveNm.isDirectory && !SnapshotFs.isSymbolicLink(liveNm)) {
          var createdNmDir = false
          val createdScopes = HashSet<String>()
          for (pkgName in retiredPackages) {
            val livePkg = File(liveNm, pkgName)
            if (SnapshotFs.exists(livePkg)) {
              if (!createdNmDir) {
                entries += 1
                if (dstProfile != null) SnapshotFs.createDirectories(File(dstProfile, "node_modules"))
                createdNmDir = true
              }
              val slash = pkgName.indexOf('/')
              if (slash > 0) {
                val scopeName = pkgName.substring(0, slash)
                if (createdScopes.add(scopeName)) {
                  entries += 1
                  if (dstProfile != null) SnapshotFs.createDirectories(File(File(dstProfile, "node_modules"), scopeName))
                }
              }
              copyWholeForStats(livePkg, dstProfile?.let { File(File(it, "node_modules"), pkgName) })
            }
          }
        }
      }
    }
    collectAddedPaths(stagedProfiles, liveProfiles, "")
    return ProfilesBackupPlan(true, SnapshotFs.TreeStats(entries, linkCount, bytes), added)
  }

  private fun narrowedProfilesBackupStats(
    stagedProfiles: File,
    liveProfiles: File,
    userFacingFiles: Set<String>,
    links: LinkPrimitives = PRODUCTION_LINKS,
  ): SnapshotFs.TreeStats =
    visitNarrowedProfileBackup(stagedProfiles, liveProfiles, userFacingFiles, links, copyInto = null).expectedStats

  private fun copyNarrowedProfilesBackup(
    stagedProfiles: File,
    liveProfiles: File,
    copying: File,
    links: LinkPrimitives,
    userFacingFiles: Set<String>,
  ): ProfilesBackupPlan =
    visitNarrowedProfileBackup(stagedProfiles, liveProfiles, userFacingFiles, links, copyInto = copying)

  private fun writeNarrowedMarker(copying: File, addedRelPaths: List<String>) {
    val lines = buildString {
      append("v1\n")
      for (rel in addedRelPaths) {
        require('\n' !in rel && '\r' !in rel)
        append("added=").append(rel).append('\n')
      }
    }
    AtomicFileReplace.writeText(File(copying, NARROWED_PROFILES_MARKER), lines)
  }

  // 动态生成的备份名须先记账才可写入。只追加完整行，断电留下的最后半行永不参与删除。
  private fun recordNarrowedBackups(previous: File, live: File, paths: List<File>) {
    val records = buildString {
      for (file in paths) {
        val rel = file.relativeTo(live).invariantSeparatorsPath
        require('\n' !in rel && '\r' !in rel && file.name.startsWith(".pre-"))
        if (!Files.notExists(file.toPath(), NOFOLLOW_LINKS)) throw IOException("backup name already in use")
        append("pre=").append(rel).append('\n')
      }
    }
    java.io.FileOutputStream(File(previous, NARROWED_PROFILES_MARKER), true).use {
      it.write(records.toByteArray(Charsets.UTF_8))
      it.fd.sync()
    }
  }

  private fun restoreNarrowedProfiles(
    displacedProfiles: File,
    liveProfiles: File,
    links: LinkPrimitives = PRODUCTION_LINKS,
  ) {
    SnapshotFs.createDirectories(liveProfiles)
    val markerFile = File(displacedProfiles, NARROWED_PROFILES_MARKER)
    val log = markerFile.readText()
    if (!log.startsWith("v1\n")) throw IOException("invalid narrowed profiles journal")
    for (line in log.substringBeforeLast('\n').lineSequence()) {
      val backup = line.startsWith("pre=")
      if (!backup && !line.startsWith("added=")) continue
      val parts = line.substringAfter('=').split('/')
      if (parts.any { it.isEmpty() || it == "." || it == ".." || '\\' in it }) {
        throw IOException("invalid narrowed profiles path")
      }
      var target = liveProfiles
      for (part in parts) {
        if (SnapshotFs.isSymbolicLink(target)) throw IOException("unexpected link in profile path")
        target = File(target, part)
      }
      if (backup) {
        if (!target.name.startsWith(".pre-")) throw IOException("invalid backup path")
        Files.deleteIfExists(target.toPath())
      } else {
        SnapshotFs.deletePathStrict(target)
      }
    }
    fun overlayRestore(srcDir: File, dstDir: File) {
      SnapshotFs.createDirectories(dstDir)
      for (child in srcDir.listFiles() ?: throw IOException("unreadable profile backup: $srcDir")) {
        if (srcDir == displacedProfiles && child.name == NARROWED_PROFILES_MARKER) continue
        val dstChild = File(dstDir, child.name)
        when {
          links.isLink(child) -> {
            val target = links.linkTargetOf(child)
            if (isEntryPresentNoFollow(dstChild, links)) SnapshotFs.deletePathStrict(dstChild)
            links.createLink(dstChild, target)
          }
          child.isDirectory && !SnapshotFs.isSymbolicLink(child) -> {
            if (isEntryPresentNoFollow(dstChild, links) && (!dstChild.isDirectory || links.isLink(dstChild))) {
              SnapshotFs.deletePathStrict(dstChild)
            }
            overlayRestore(child, dstChild)
          }
          else -> {
            if (dstChild.isDirectory && !links.isLink(dstChild)) SnapshotFs.deletePathStrict(dstChild)
            publishProfileFile(child, dstChild)
          }
        }
      }
    }
    // 立即补偿和随后外层回滚可重复进入。原件一直保留至整份回滚完成。
    overlayRestore(displacedProfiles, liveProfiles)
  }

  internal fun publishProfileFile(
    source: File,
    target: File,
    copy: (File, File) -> Unit = { from, to -> Files.copy(from.toPath(), to.toPath(), REPLACE_EXISTING, COPY_ATTRIBUTES) },
  ) {
    val tmp = Files.createTempFile(target.parentFile!!.toPath(), ".snapshot-", ".tmp")
    try {
      val expected = source.length()
      copy(source, tmp.toFile())
      if (Files.size(tmp) != expected) throw IOException("short profile copy: $source")
      Files.move(tmp, target.toPath(), java.nio.file.StandardCopyOption.ATOMIC_MOVE, REPLACE_EXISTING)
    } finally {
      Files.deleteIfExists(tmp)
    }
  }

  private fun sameFileMode(a: File, b: File): Boolean = try {
    Files.getPosixFilePermissions(a.toPath(), NOFOLLOW_LINKS) == Files.getPosixFilePermissions(b.toPath(), NOFOLLOW_LINKS)
  } catch (_: UnsupportedOperationException) {
    a.canRead() == b.canRead() && a.canWrite() == b.canWrite() && a.canExecute() == b.canExecute()
  }

  private fun verifyBackupStatsComplete(source: File, copied: File, want: SnapshotFs.TreeStats) {
    val got = SnapshotFs.treeStats(copied)
    val problems = mutableListOf<String>()
    if (got.entries != want.entries) problems += "条目数 " + got.entries + " != " + want.entries
    if (got.links != want.links) problems += "符号链接数 " + got.links + " != " + want.links
    if (got.bytes != want.bytes) problems += "字节数 " + got.bytes + " != " + want.bytes
    if (problems.isEmpty()) return
    throw SnapshotFsException(
      code = CODE_BACKUP_INCOMPLETE,
      residue = listOf(copied),
      message = "profiles 备份不完整（" + problems.joinToString("；") + "）："
        + copied.absolutePath + " ← " + source.absolutePath
        + "。残缺的备份绝不能当 live 搬回（会丢符号链接与文件，pnpm 结构崩掉、模块解析失败）。"
        + "已中止本次事务，live 未动、可重试。",
    )
  }

  private fun verifyBackupComplete(source: File, copied: File) {
    verifyBackupStatsComplete(source, copied, SnapshotFs.treeStats(source))
  }

  /**
   * 覆盖前把「被抹掉的用户版本」另存为**可发现**的副本（issue #274 ③）。
   *
   * 判据：只在 live 存在**且内容与工厂不同**时才留（内容相同 = 用户没改过，留一份纯属噪声）。
   * 落点与命名：同目录 `.pre-<name>-<时间戳>-<UUID>`，与 [writeTextAtomic] 的失败留证同款，
   * 用户用文件管理器就能看到。
   *
   * @param notes 追加一条叙述（调用方写日志/UI）。
   */
  private fun preserveOverwrittenUserFile(
    staged: File,
    live: File,
    notes: MutableList<String>,
    copy: (File, File) -> Unit,
    recordBackups: (List<File>) -> Unit,
  ): Boolean {
    if (!SnapshotFs.exists(live) || SnapshotFs.isSymbolicLink(live)) return true
    val liveSize = live.length()
    // 字节和权限相同时保留原 inode 与时间戳；仅权限变更也需经临时件原子替换。
    if (sameContent(staged, live)) return !sameFileMode(staged, live)
    val backup = File(live.parentFile, ".pre-" + live.name + "-" + System.currentTimeMillis() + "-" + java.util.UUID.randomUUID())
    val temporary = File(live.parentFile, ".pre-" + live.name + ".tmp-" + java.util.UUID.randomUUID())
    recordBackups(listOf(temporary, backup))
    try {
      copy(live, temporary)
      if (!temporary.isFile || temporary.length() != liveSize || !sameContent(live, temporary)) {
        throw IOException("preserved copy content mismatch")
      }
      // Files.copy may preserve a read-only user mode. Change only our private temporary,
      // then restore that mode before publishing the backup; the live file is never chmodded.
      val wasWritable = temporary.canWrite()
      if (!wasWritable && !temporary.setWritable(true, true)) throw IOException("cannot synchronize preserved copy")
      var modeRestored = true
      try {
        java.io.FileOutputStream(temporary, true).use { it.fd.sync() }
      } finally {
        if (!wasWritable) modeRestored = temporary.setWritable(false, true)
      }
      if (!modeRestored) throw IOException("cannot restore preserved copy mode")
      if (!AtomicFileReplace.publish(temporary, backup)) throw IOException("preserved copy publication failed")
    } catch (failure: Throwable) {
      try { SnapshotFs.deletePath(temporary) } catch (cleanup: Throwable) { failure.addSuppressed(cleanup) }
      throw SnapshotFsException(
        code = CODE_PRESERVE_FAILED,
        residue = listOf(live),
        message = "无法在覆盖前完整保留用户版本，已中止本次事务（live 未替换）：" + live.absolutePath
          + "（" + (failure.message ?: failure.javaClass.simpleName) + "）",
        cause = failure,
      )
    }
    notes += "保留被工厂件覆盖的用户版本: " + live.absolutePath + " -> " + backup.name
    return true
  }

  private fun sameContent(left: File, right: File): Boolean {
    if (left.length() != right.length()) return false
    var same = true
    java.io.FileInputStream(left).use { a ->
      java.io.FileInputStream(right).use { b ->
        val capacity = left.length().coerceIn(1L, 64L * 1024).toInt()
        val one = ByteArray(capacity)
        val two = ByteArray(capacity)
        while (true) {
          val n = a.read(one)
          val m = b.read(two)
          if (n != m || n < 0) { same = n == m; break }
          var differs = false
          for (i in 0 until n) if (one[i] != two[i]) { differs = true; break }
          if (differs) { same = false; break }
        }
      }
    }
    return same
  }

  /**
   * Upper bound for `.pre-*` copies created by the merge. Every changed factory file is copied
   * before replacement, so the precheck must budget for those bytes as well as the profile backup.
   */
  internal fun preservedBytes(staged: File, live: File): Long {
    return preservedBytes(staged, live, emptySet())
  }

  internal fun preservedBytes(staged: File, live: File, userFacingFiles: Set<String>): Long {
    var total = 0L
    val children = staged.listFiles() ?: return 0L
    for (child in children) {
      // mergeTree never follows staged links; the reservation must use the same boundary.
      if (SnapshotFs.isSymbolicLink(child)) continue
      val existing = File(live, child.name)
      if (child.isDirectory) {
        if (existing.isDirectory) total += preservedBytes(child, existing, userFacingFiles)
        continue
      }
      if (!existing.isFile || SnapshotFs.isSymbolicLink(existing)) continue
      if (child.absolutePath in userFacingFiles) continue // these merge in place and create no copy
      if (!sameContent(child, existing)) total += existing.length()
    }
    return total
  }

  internal fun profileUserFacingFiles(stagedProfiles: File): Set<String> {
    val result = HashSet<String>()
    for (profile in stagedProfiles.listFiles() ?: emptyArray()) {
      result += File(profile, "package.json").absolutePath
      result += File(profile, "cordis.patch.yml").absolutePath
    }
    return result
  }

  private fun isEntryPresentNoFollow(file: File, links: LinkPrimitives): Boolean =
    links.existsNoFollow(file)

  /**
   * 递归合并：staged 权威 + live-only 不动；**只有 [userFacingFiles]（profile 根清单）走特殊合并**。
   *
   * 边界（0.14.0 P0）：node_modules 子树下的 package.json 与 cordis.patch.yml 是**工厂件**，
   * 必须整体覆盖。旧实现按文件名递归套用并集/按 id 合并，只保住 live 的 dependencies 与
   * bundles，工厂新增的 exports/version/main/bin 等字段全部丢失——live 树变成「旧清单 + 新文件」
   * 的混合体（实测：@dsh-android/dsh-android-file-open 的 live manifest 缺 "./route-auth"，
   * 而快照 tar 内有 → ERR_PACKAGE_PATH_NOT_EXPORTED，引擎起不来）。
   */
  private fun mergeTree(
    staged: File,
    live: File,
    notes: MutableList<String>,
    userFacingFiles: Set<String>,
    preserveCopy: (File, File) -> Unit,
    links: LinkPrimitives,
    recordBackups: (List<File>) -> Unit,
  ) {
    val attrs = Files.readAttributes(
      staged.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS,
    )
    when {
      // 【0.14.10 P0：共享农场链接永不落地】旧实现是裸 `return`——staged 里的符号链接
      // **整个跳过**，既不建新链接、也不覆盖既有条目。后果按「live 里有没有这一项」分两种：
      //   · live 已有 → 悄悄保留旧链接，看起来没事（掩盖了缺陷）；
      //   · live 没有 → 这一项**永远不会被创建**，而 profiles 树的其余部分（profiles/web）
      //     每次刷新都在合并，于是农场变成「部分新、部分缺」的混合体。
      // 设备实证（v0.14.9 双 ABI 产物，127.0.0.1:16448）：
      //   归档 farm 顶层 165 项 vs 设备 187 项，差集恰为 1 项 = `undici`；
      //   同批 4 个相对目标链接里，其余 3 个设备 mtime 仍是上一代解压时间（从未被本路径写过），
      //   只有 `undici` 缺失 ⇒ 不是「被删」，是**从未创建**。
      //   而 `dsh-plugin-subscriptions/lib/index.js` 里 `import { ProxyAgent } from "undici"`
      //   ⇒ 缺它这个插件在解析期就起不来。
      //
      // 修法（**补齐，不覆盖**）：只补 live 侧不存在的链接；live 已有条目（含用户后加的
      // 同农场包、以及上一代遗留的链接）一律不动——本函数其余分支的既有语义是
      // 「staged 权威 + live-only 不动」，此处刻意保持一致，不做整目录替换（那会抹掉用户数据）。
      // 建链失败**向上抛**（与 [copyRecursivelyStrict] 同口径）：静默跳过正是本缺陷的成因。
      links.isLink(staged) -> {
        // live 已有该项（真实条目或链接本体）⇒ 不动。
        //
        // 【真机实锤：这里的顺序不是风格问题】第一版写成
        //     if (SnapshotFs.exists(live) || links.isLink(live)) return@mergeTree
        // 在设备上把**整次快照刷新**炸掉了（127.0.0.1:16448，v0.14.9 覆盖安装后强制刷新）：
        //   java.nio.file.NoSuchFileException:
        //     .../profiles/web/node_modules/dsh-find-plugin
        //     at SnapshotTransaction$PRODUCTION_LINKS$1.isLink(SnapshotTransaction.kt:919)
        //     at SnapshotTransaction.mergeTree(SnapshotTransaction.kt:1156)
        // 原因是生产实现的 isLink 直接 readAttributes(NOFOLLOW)——**路径不存在就抛**，
        // 并不返回 false。而「live 里没有这一项」正是本分支要处理的**主要情形**，
        // 于是每一个缺项都会抛一次，mergeTree 冒泡到 mergeProfiles → swap → refresh 失败，
        // 用户看到「运行时更新失败」。
        //
        // 正确判据：**先判存在性，再判链接性**，且存在性必须按 NOFOLLOW 口径问
        // （links.isLink 只在「文件系统里确实有条目」时才有意义）。
        //   · SnapshotFs.exists 跟随链接 ⇒ 悬空链接会被当成「不存在」；
        //   · 但悬空链接在 live 里也是**既有条目**，不该被覆盖，所以两者都要问，
        //     只是必须先确认条目在，再问它是不是链接。
        // 存在性判据**必须完全不跟随链接**：SnapshotFs.exists / File.exists 都会跟随，
        // 悬空链接因此被判成「不存在」而被覆盖（本轮用例 ② 就是这么判红的）。
        val livePresent = isEntryPresentNoFollow(live, links)
        if (livePresent) return@mergeTree
        val linkTarget = links.linkTargetOf(staged)
        live.parentFile?.let { SnapshotFs.createDirectories(it) }
        links.createLink(live, linkTarget)
        notes.add("农场链接补齐 " + staged.name)
      }
      attrs.isDirectory -> {
        SnapshotFs.createDirectories(live)
        for (child in staged.listFiles() ?: emptyArray()) {
          // 【接缝必须全程透传】递归漏传 `links` 会让下游退回默认的 PRODUCTION_LINKS：
          // 判据看着还在（代码里写着 links.isLink），实际深一层的条目全问的是生产实现，
          // 测试替身永远收不到问题 ⇒ 用例「通过」而缺陷照旧。本轮实测就是这么暴露的
          // （farm 顶层目录被问到 7 次，undici 那层一次都没问）。
          mergeTree(child, File(live, child.name), notes, userFacingFiles, preserveCopy, links, recordBackups)
        }
      }
      attrs.isRegularFile -> when {
        staged.absolutePath in userFacingFiles && staged.name == "package.json" -> mergePackageJson(staged, live)
        staged.absolutePath in userFacingFiles && staged.name == "cordis.patch.yml" -> mergePatchYamlById(staged, live, notes)
        else -> {
          // 【issue #274 ③】工厂件在此**整体覆盖** live。旧实现直接 REPLACE_EXISTING：
          // 用户对 node_modules 子树内工厂件的任何改动（打过补丁、改过 cordis.yml /
          // pnpm-workspace.yaml）被**静默**抹掉，且事后无处可查。
          // 现在覆盖前先把「内容确实不同」的 live 版本另存到可发现位置（同目录 `.pre-*`），
          // 并把这件事记进 notes（由调用方写日志/诊断面）——不改变覆盖语义，但让它是**可见**的。
          // 为什么不做真三方合并：node_modules 下的工厂件是**整包发行物**，字段级合并会造出
          // 「旧清单 + 新文件」的混合体（0.14.0 P0 实锤：ERR_PACKAGE_PATH_NOT_EXPORTED）。
          // 覆盖是正确的语义，缺的只是「可发现」。
          if (preserveOverwrittenUserFile(staged, live, notes, preserveCopy, recordBackups)) {
            publishProfileFile(staged, live)
          }
        }
      }
    }
  }

  /**
   * 原子写文本（issue #274 ②）：同目录 tmp + rename，与 marker/指纹同款。
   *
   * 旧实现是 `live.writeText(...)` —— 直接截断目标再写。写到一半被杀（或磁盘满）⇒
   * live 上留下**半个 JSON / 半个 YAML**：引擎读它就是解析失败，比「没更新」坏得多。
   * marker 与指纹早已走 tmp+rename，这两处是仅存的例外。
   *
   * @param validate 写前对**将写入的内容**做可解析性校验（抛异常即中止、不落盘）。
   * @throws SnapshotFsException code=`snapshot-atomic-write` —— 写入或校验失败。
   */
  internal fun writeTextAtomic(
    target: File,
    text: String,
    label: String,
    publish: (File, File) -> Boolean = AtomicFileReplace::publish,
    validate: (String) -> Unit,
  ) {
    validate(text)
    var tmp: File? = null
    try {
      val parent = target.absoluteFile.parentFile ?: throw IOException("missing target parent")
      val temporary = Files.createTempFile(parent.toPath(), "." + target.name + "-", ".tmp").toFile()
      tmp = temporary
      java.io.FileOutputStream(temporary).use { output ->
        output.write(text.toByteArray(Charsets.UTF_8))
        output.flush()
        output.fd.sync()
      }
      if (!publish(temporary, target)) throw IOException("atomic replacement failed")
    } catch (e: Throwable) {
      // 失败留 `.pre-*` 备份（issue #274 ② 要求「失败留证」）：把当前 live 内容另存，
      // 用户/排障者能顺着它找回原状。
      try {
        if (SnapshotFs.exists(target)) {
          target.copyTo(File(target.parentFile, ".pre-" + target.name + "-" + java.util.UUID.randomUUID()))
        }
      } catch (_: Throwable) {
        // 留证失败不掩盖真因；原目标从未以截断方式打开。
      }
      if (e is SnapshotFsException) throw e
      throw SnapshotFsException(
        code = CODE_ATOMIC_WRITE,
        residue = listOf(target),
        message = label + " 写入失败，已中止本次事务（未落盘、原文件保留）：" + target.absolutePath
          + "（" + (e.message ?: e.javaClass.simpleName) + "）",
        cause = e,
      )
    } finally {
      tmp?.let { SnapshotFs.deletePath(it) }
    }
  }

  /** JSON 可解析性校验（工厂件合并后必须仍是合法 JSON）。 */
  private fun validateJson(text: String, label: String) {
    try {
      org.json.JSONObject(text)
    } catch (e: Throwable) {
      throw SnapshotFsException(
        code = CODE_ATOMIC_WRITE,
        message = label + " 合并结果不是合法 JSON，已拒绝落盘（避免把半份/坏结构写进用户面）："
          + (e.message ?: e.javaClass.simpleName),
        cause = e,
      )
    }
  }

  /** YAML 文本合理性校验（壳侧无 YAML 依赖，只做结构级判据：非空、首行是列表项或注释）。 */
  private fun validatePatchYaml(text: String, label: String) {
    if (text.isBlank()) {
      throw SnapshotFsException(
        code = CODE_ATOMIC_WRITE,
        message = label + " 合并结果为空，已拒绝落盘（空 patch 等于静默丢掉全部装配条目）",
      )
    }
  }

  /**
   * 退役清理后的**结构校验**：把拟写入的文本解析成条目，确认除了计划内移除的 id 之外一条不少。
   *
   * 为什么要在写盘前判：`repairRetiredEntries` 是按 id/name 的文本级摘除，一旦解析口径退化
   * 就可能连带删掉同组条目。删除是破坏性的，判不准就不写——保留旧文件、下一次启动重试。
   * 只放行本次迁移实际移除的 id 与政策白名单的交集。响应式旧 id 被上游复用，
   * 仅在原包名、迁移后的新挂载均正确时临时放行，不列入全局可删除集合。
   * 用户自装同 id 但不同包名的条目、带用户配置的退役条目仍受完整保护。
   *
   * @throws SnapshotFsException code=`snapshot-atomic-write` —— 结构不满足，拒绝落盘。
   */
  private fun validateRetirementKeepsOtherEntries(
    beforeText: String,
    candidate: String,
    label: String,
    allowedRemovedIds: Set<String> = FactoryProfilePatch.ALLOWED_REMOVED_IDS,
  ) {
    val allowed = allowedRemovedIds intersect (FactoryProfilePatch.ALLOWED_REMOVED_IDS +
      FactoryProfilePatch.verifiedResponsiveRename(beforeText, candidate))
    val required = FactoryProfilePatch.blockIds(beforeText).toSet() - allowed
    val kept = FactoryProfilePatch.blockIds(candidate).toSet()
    val missing = required - kept
    if (missing.isEmpty()) return
    throw SnapshotFsException(
      code = CODE_ATOMIC_WRITE,
      residue = emptyList(),
      message = label + " 退役清理会连带删掉无关条目（" + missing.sorted().joinToString(",")
        + "），已拒绝落盘并保留旧文件",
    )
  }

  /**
   * package.json 并集：live 为基座（用户 pin 权威），工厂新增的 dependencies 键与
   * dsh.profile.bundles 条目补入；同名冲突保留 live。JSON 解析失败按原样保留 live（宁缺毋滥）。
   */
  private fun mergePackageJson(staged: File, live: File) {
    val liveText = if (SnapshotFs.exists(live)) live.readText() else ""
    val stagedText = try { staged.readText() } catch (_: Throwable) { return }
    if (liveText.isBlank()) {
      // live 缺失（部分新装）：直接落工厂件
      Files.copy(
        staged.toPath(), live.toPath(),
        REPLACE_EXISTING, COPY_ATTRIBUTES,
      )
      return
    }
    val merged = ProfilePackageManifest.merge(liveText, stagedText) ?: return
    // issue #274 ②：原子写 + 写后 JSON 可解析性校验（失败留 .pre-*，见 writeTextAtomic）。
    writeTextAtomic(live, merged, "package.json") { validateJson(it, "package.json") }
  }

  /**
   * cordis.patch.yml 合并：#214 起改由 [FactoryProfilePatch.merge] 执行——工厂对同 id 的
   * `disabled` 语义权威（纠正旧版遗留的 disable 漂移），用户独有条目保留，工厂新增块照旧追加。
   * 文本层实现（壳侧无 YAML 依赖），纠正说明写入 [notes] 供调用方留日志。
   */
  private fun mergePatchYamlById(staged: File, live: File, notes: MutableList<String>) {
    val liveText = if (SnapshotFs.exists(live)) live.readText() else ""
    val stagedText = try { staged.readText() } catch (_: Throwable) { return }
    val merged = FactoryProfilePatch.merge(liveText, stagedText)
    // 退役工厂插件：merge 只按「工厂出现过的 id」追加与纠正，已被新快照删掉的插件在 live 里
    // 没有任何对应块，合并本身不会摘它。这里再按精确 id + name 摘除，保证覆盖升级后旧条目
    // 不会留在装配面。放在合并之后是因为 merge 可能把工厂块追加进来，退役清单必须覆盖最终文本。
    val retired = FactoryProfilePatch.repairRetiredEntries(
      merged.text,
      retiredFactories = FactoryProfilePatch.RETIRED_FACTORY_ENTRIES,
    )
    val plannedRemoved = merged.removedIds + retired.removedIds
    val result = FactoryProfilePatch.Result(retired.text, merged.changes + retired.changes, plannedRemoved)
    if (result.text == liveText) return
    // issue #274 ②：原子写 + 非空校验（旧实现直写，半份 patch 会让引擎读不到装配条目）。
    writeTextAtomic(live, result.text, "cordis.patch.yml") {
      validatePatchYaml(it, "cordis.patch.yml")
      // 只允许搬走计划内移除的条目（退役条目与本次实际触发归一迁走的 LEGACY_MOBILE_ID）：
      // 其余条目 id 集合必须原样保留，否则拒绝落盘、保留旧文件。
      validateRetirementKeepsOtherEntries(liveText, it, "cordis.patch.yml", result.removedIds)
    }
    for (change in result.changes) notes += live.parentFile?.name + "/" + live.name + ": " + change
  }

  /**
   * Resolves an interrupted transaction.
   *
   * review C13（2026-09-14）：提交只认 `phase == SWAPPED` 哨兵。旧实现把「指纹已等于目标」也当
   * 提交证据——同版本重解压时指纹在交换**开始之前**就等于目标，交换中途被杀会被误判前滚，
   * 而 live 可能只换了一半（缺 usr / profiles 未合并）。SWAPPING 一律回滚，由调用方在
   * 下一次启动重新走完整刷新（指纹文件与树的短暂不一致由完整刷新收敛）。
   */
  fun recover(
    filesDir: File,
    stagedRoot: File,
    usrDir: File,
    homeDir: File,
    factoryRuntimeComplete: () -> Boolean = { true },
  ): Recovery {
    val marker = readMarker(filesDir) ?: return Recovery(Outcome.NONE)
    if (marker.phase == Phase.UNKNOWN || marker.purpose == Purpose.UNKNOWN ||
      (marker.phase == Phase.ONLINE_COMMITTED && marker.purpose != Purpose.ONLINE_UPDATE)) {
      return Recovery(Outcome.ROLLBACK_FAILED, failures = listOf("transaction marker has unknown or incompatible phase/purpose; retained for recovery"))
    }
    if (marker.phase == Phase.STAGED) {
      preservePreviousPython(filesDir)
      SnapshotFs.deletePath(stagedRoot)
      SnapshotFs.deletePath(previousRoot(filesDir))
      clearMarker(filesDir)
      return Recovery(Outcome.DISCARDED_STAGE)
    }
    if (marker.phase == Phase.ONLINE_COMMITTED && marker.purpose == Purpose.ONLINE_UPDATE) {
      return Recovery(Outcome.ROLLED_FORWARD, marker.fingerprint.ifEmpty { null }, onlineUpdateCommit = true)
    }
    // A failed rollback can leave SWAPPED on disk if its first progress write failed.
    // Recheck the installed tree before publishing the fingerprint or releasing previous.
    if (marker.phase == Phase.SWAPPED && marker.purpose == Purpose.FACTORY && factoryRuntimeComplete()) {
      return Recovery(Outcome.ROLLED_FORWARD, marker.fingerprint.ifEmpty { null })
    }
    val result = if (marker.purpose == Purpose.ONLINE_UPDATE) {
      rollbackOnlineUpdate(filesDir, stagedRoot, usrDir, homeDir, marker)
    } else {
      rollback(filesDir, stagedRoot, usrDir, homeDir, marker)
    }
    if (!result.ok) {
      // 【D-3 / 审查 §7.7.5】回滚失败**不得无条件清 marker**。
      //
      // 旧实现无论回滚成败都 `clearMarker()`：于是半成品树被当成「已恢复」长期使用——
      // 列表在、能力不在（用户实报的「插件注册了但不真实可用」正是这一步的产物）。
      // 保留 marker 的语义 = 「这棵树还没收敛」，下次启动先重试回滚；同时把失败明细交回调用方，
      // 由它在 boot-fail.log 里落结构化字段（recovery=rollback_failed + 失败条目）。
      return Recovery(Outcome.ROLLBACK_FAILED, null, result.failures)
    }
    finishRollback(filesDir, marker)
    return Recovery(
      Outcome.ROLLED_BACK,
      fingerprintToRestore = marker.priorFingerprint.takeIf { marker.purpose == Purpose.ONLINE_UPDATE },
    )
  }

  private fun finishRollback(filesDir: File, marker: Marker) {
    if (marker.purpose == Purpose.ONLINE_UPDATE) {
      // 先恢复旧运行时身份，最后去掉完成日志。中断可在下一次 recover 中重复执行。
      AtomicFileReplace.writeText(File(filesDir, ".snapshot-fingerprint"), marker.priorFingerprint)
      SnapshotFs.deletePathStrict(File(filesDir, ".update-pending"))
      SnapshotFs.deletePathStrict(File(filesDir, ".update-pending-at"))
    }
    clearMarker(filesDir)
  }

  /**
   * Undoes an interrupted swap; leaves the marker in place (the caller clears it **only on success**).
   *
   * 逐条容错（D-3）：单条失败不再让整次回滚伪装成功——失败的条目名被收集起来交回调用方，
   * 调用方据此保留 marker（下次启动重试）并把明细落进 boot-fail.log。
   */
  fun rollback(
    filesDir: File,
    stagedRoot: File,
    usrDir: File,
    homeDir: File,
    marker: Marker,
    /**
     * 符号链接三动作（同 [swap]）。回滚收尾期的 [relinkFromStaged] 也走这个接缝，
     * 否则「回滚期链接重建」在无建链权限的本机同样拿不到判据（issue #273 ①）。
     */
    links: LinkPrimitives = PRODUCTION_LINKS,
  ): RollbackResult {
    val previous = previousRoot(filesDir)
    val names = LinkedHashSet(marker.moved)
    val notes = mutableListOf<String>()
    val relinkShortfalls = mutableListOf<String>()
    fun failed(detail: String) = RollbackResult(false, listOf(detail), notes.toList(), relinkShortfalls.toList())
    // 终态先于残留清理落盘。中途断电只会再次清理，绝不再猜测 live 的来源。
    if (!marker.rollbackComplete) {
      if (marker.phase != Phase.SWAPPING && marker.phase != Phase.SWAPPED) {
        return failed("rollback requires a swapping or swapped journal")
      }
      collectDisplacedNames(previous, names)
      if (names.any { !validJournalName(it) }) return failed("unrecognized rollback entry")
      val noRenameYet = marker.phase == Phase.SWAPPING && names.all { it == "usr" } &&
        File(stagedRoot, "usr/bin/node").isFile && !SnapshotFs.exists(File(previous, "usr")) &&
        (!SnapshotFs.exists(usrDir) || File(usrDir, "bin/node").isFile)
      // 首次安装没有旧树；上次回滚也可能已消费最后一份旧件，但尚未写终态。
      val allowEmpty = noRenameYet || names.isNotEmpty() && names.all {
        it in marker.created || it in marker.restored || it == marker.restoring
      }
      val integrity = verifyPreviousForRollback(previous, allowEmpty)
      if (integrity != null) return failed(integrity)
      val onlyUnpublishedCopy = names.isEmpty() && File(previous, "home/.dsh/profiles.copying").isDirectory &&
        File(usrDir, "bin/node").isFile
      if (names.isEmpty() && !noRenameYet && !onlyUnpublishedCopy) return failed("no evidence of an untouched stage")
      var progress = marker.copy(phase = Phase.SWAPPING, moved = names.toList())
      for (name in names.toList().asReversed()) {
        if (name in progress.restored) continue
        val displaced = File(previous, name)
        val live = livePath(name, usrDir, homeDir)
        val staged = File(stagedRoot, name)
        val created = name in progress.created
        val hasOriginal = SnapshotFs.exists(displaced)
        if (created && hasOriginal) return failed("$name (unexpected original)")
        // 已写改名意图、尚未移动旧件，以及旧件已原子搬回、尚未写 restored 两个窗口。
        // 若旧 journal 没有 created，不准再靠 staged 消失来推断可删 live。
        if (!created && !hasOriginal && !noRenameYet &&
          !(SnapshotFs.exists(live) && (progress.restoring == name ||
            (SnapshotFs.exists(staged) && name != "home/.dsh/profiles")))) {
          return failed("$name (rollback source missing; live retained)")
        }
        try {
          progress = progress.copy(restoring = name)
          writeMarker(filesDir, progress)
          rollbackEntry(stagedRoot, name, usrDir, homeDir, previous, notes, relinkShortfalls, links, created)
          progress = progress.copy(restoring = null, restored = progress.restored + name)
          writeMarker(filesDir, progress)
        } catch (t: Throwable) {
          return failed(name + " (" + t.javaClass.simpleName + ")")
        }
      }
      writeMarker(filesDir, progress.copy(rollbackComplete = true))
    }
    // SWAPPED can outlive publication of the new identity. A retry after
    // rollbackComplete must also invalidate that identity before clearing the journal.
    if (marker.purpose == Purpose.FACTORY && marker.fingerprint.isNotBlank()) {
      val identity = File(filesDir, ".snapshot-fingerprint")
      if (SnapshotFs.exists(identity)) {
        if (!Files.isRegularFile(identity.toPath(), NOFOLLOW_LINKS) || identity.length() > 4096L) {
          return failed("unsafe factory fingerprint; rollback journal retained")
        }
        if (identity.readText().trim() == marker.fingerprint) AtomicFileReplace.writeText(identity, "")
      }
    }
    SnapshotFs.deletePath(previous)
    SnapshotFs.deletePath(stagedRoot)
    return RollbackResult(true, emptyList(), notes.toList(), relinkShortfalls.toList())
  }

  /** Online updates always replace an existing runtime, so its displaced usr is mandatory rollback evidence. */
  fun rollbackOnlineUpdate(
    filesDir: File,
    stagedRoot: File,
    usrDir: File,
    homeDir: File,
    marker: Marker,
  ): RollbackResult {
    if (marker.purpose != Purpose.ONLINE_UPDATE) return RollbackResult(false, listOf("marker purpose mismatch"))
    val previousUsr = File(previousRoot(filesDir), "usr")
    // Older online journals could be interrupted after moving usr back but before
    // clearing the marker. Only finish that no-op with the prior identity still live.
    if (marker.legacyJournal && marker.phase == Phase.SWAPPING && marker.moved == listOf("usr") &&
      marker.created.isEmpty() && marker.restoring == null && marker.restored.isEmpty() &&
      !marker.rollbackComplete && marker.priorFingerprint.isNotBlank() &&
      Files.notExists(previousUsr.toPath(), NOFOLLOW_LINKS) &&
      Files.notExists(File(stagedRoot, "usr").toPath(), NOFOLLOW_LINKS) &&
      File(usrDir, "bin/node").isFile && File(filesDir, ".snapshot-fingerprint").let {
        it.isFile && it.length() <= 4096 && it.readText().trim() == marker.priorFingerprint
      }) {
      return rollback(filesDir, stagedRoot, usrDir, homeDir,
        marker.copy(legacyJournal = false, restored = setOf("usr")))
    }
    val oldLive = marker.phase == Phase.SWAPPING && !SnapshotFs.exists(previousUsr) &&
      File(usrDir, "bin/node").isFile && (marker.rollbackComplete || "usr" in marker.restored ||
        marker.restoring == "usr" || File(stagedRoot, "usr/bin/node").isFile)
    if (!oldLive && !File(previousUsr, "bin/node").isFile) {
      return RollbackResult(false, listOf("usr (online rollback source missing; live runtime retained)"))
    }
    return rollback(filesDir, stagedRoot, usrDir, homeDir, marker)
  }

  private fun replaceEntry(
    filesDir: File,
    moved: MutableList<String>,
    created: MutableSet<String>,
    fingerprint: String,
    startedAt: Long,
    journalName: String,
    staged: File,
    live: File,
    previous: File,
    onEntry: (String) -> Unit,
    move: (File, File) -> Unit,
    purpose: Purpose = Purpose.FACTORY,
    priorFingerprint: String = "",
    baseFingerprint: String = "",
  ) {
    SnapshotFs.createDirectories(live.parentFile ?: filesDir)
    SnapshotFs.createDirectories(previous.parentFile ?: filesDir)
    // Journal first: if the process dies between the two renames the recovery
    // path still knows this entry was in flight.
    require(validJournalName(journalName))
    moved += journalName
    if (Files.notExists(live.toPath(), NOFOLLOW_LINKS)) created += journalName
    writeMarker(filesDir, Marker(Phase.SWAPPING, fingerprint, startedAt, moved.toList(), purpose,
      priorFingerprint, baseFingerprint, created))
    if (journalName !in created) {
      // issue #271：目标必须先清空。容错版 deletePath 可能正常返回而目录仍非空，
      // 随后 move 就抛 Directory not empty（半搬态的起点）——此处用严格版，删不净即抛。
      // 严格版由 [SnapshotFs.move] 自己再兜一层（它内部也走 deletePathStrict + 断言）。
      SnapshotFs.deletePathStrict(previous)
      move(live, previous)
    }
    try {
      move(staged, live)
    } catch (t: Throwable) {
      if (SnapshotFs.exists(previous) && !SnapshotFs.exists(live)) {
        try {
          // 回滚同样要清空目标：live 可能已被上次失败部分写入（删不净就抛，不硬搬）。
          SnapshotFs.deletePathStrict(live)
          move(previous, live)
        } catch (recoveryFailure: Throwable) {
          // The original failure stays authoritative; recovery will retry from the marker.
          // 补偿失败必须留证（它是「marker 为何留着、live 为何还缺」的直接解释），但不得取代真因。
          t.addSuppressed(recoveryFailure)
        }
      }
      throw t
    }
    onEntry(journalName)
  }

  private fun rollbackEntry(
    stagedRoot: File,
    name: String,
    usrDir: File,
    homeDir: File,
    previous: File,
    notes: MutableList<String>,
    relinkShortfalls: MutableList<String>,
    links: LinkPrimitives,
    created: Boolean,
  ) {
    val staged = File(stagedRoot, name)
    val live = livePath(name, usrDir, homeDir)
    val displaced = File(previous, name)
    if (SnapshotFs.exists(displaced)) {
      if (name.endsWith("profiles") && File(displaced, NARROWED_PROFILES_MARKER).isFile) {
        restoreNarrowedProfiles(displaced, live, links)
        return
      }
      // 【0.14.1 升级路径 P0，与 mergeProfiles 补偿同源】容错版 `SnapshotFs.deletePath` 是**逐项容错**的：
      // 它可能正常返回而 `live` **仍非空**（删不掉的子项只记 onFailure 后继续）。随后
      // `move(displaced, live)` 就会抛 `FileSystemException: … Directory not empty`。
      // 设备实测（16384）：正是这条路径让 rollback 永远失败 → 「rollback failed; recovery marker
      // retained」→ marker 永久停留、每次启动重试、每次同样失败，live 插件树停在 1/10。
      //
      // issue #271：这里先把 `live` **删净**改用严格版（删不净即抛，由外层按「回滚这一条失败」
      // 记账），失败时再退回「改名挪开」（只动父目录项，不触碰删不掉的子项）——两道手段的顺序
      // 是有意的：改名是最后手段，能用删除解决就不该把整棵 live 树挪成新残渣。
      try {
        SnapshotFs.deletePathStrict(live)
      } catch (deleteFailure: Throwable) {
        if (SnapshotFs.exists(live)) {
          SnapshotFs.move(live, File(live.parentFile, live.name + ".failed-" + System.currentTimeMillis()))
        } else {
          throw deleteFailure
        }
      }
      SnapshotFs.move(displaced, live)
      // 【issue #273 ①】搬回的是**备份里的结构**；若那份备份是历史遗留的「无链接」形态
      // （旧实现不复制链接），live 现在会缺掉 pnpm 依赖的符号链接。以 staged（工厂权威）
      // 为准把缺失的链接补回去——只补缺失，不动 live 自有条目。
      // 只在 profiles 这一棵上做：它是唯一带 pnpm 链接结构的树。
      if (name.endsWith("profiles") && SnapshotFs.exists(staged)) {
        val relink = relinkFromStaged(staged, live, links)
        if (relink.restored > 0) {
          notes += (
            name + ": 重建符号链接 " + relink.restored + "/" + relink.expected
              + " 条（备份缺链接，按 staged 工厂权威补回）"
            )
        }
        if (!relink.complete) {
          // 「可见」的落地点：soft 不抛，但**必须**点名到条目路径 + 回到调用方。
          // 只报一个总数等于没报（无法定位是哪个挂载/哪条链接）。
          for (missing in relink.shortfalls) {
            Log.w(
              TAG_RELINK,
              "relink shortfall (rollback incomplete): " + missing
                + " [restored=" + relink.restored + "/" + relink.expected + "]",
            )
          }
          notes += (
            name + ": 符号链接未重建 " + relink.shortfalls.size + "/" + relink.expected
              + " 条（本次回滚不完整）"
            )
        }
        relinkShortfalls += relink.shortfalls
      }
    } else if (created && !SnapshotFs.exists(staged) && SnapshotFs.exists(live)) {
      // 仅当日志明确记录“此前不存在”，才撤回本次发布的新件。
      SnapshotFs.deletePathStrict(live)
    }
  }

  /**
   * 回滚前的备份体检（issue #273 ①）：返回**拒绝理由**（null = 可以回滚）。
   *
   * 判据（每一条都对应一种「搬回去反而更坏」的现场）：
   *  1. 目录不存在 → 无可回滚（调用方本来也会跳过该条目，这里只兜底）；
   *  2. 目录里**空无一条** → 半份/`copying` 残渣，搬回去等于清空用户数据；
   *  3. profiles 备份缺 `node_modules` 或其中**一个符号链接都没有**而源侧本来有——
   *     这条是 #273 的核心：pnpm 结构靠链接，链接数为 0 的「备份」搬回去必然解析失败。
   *
   * 刻意**不做**「必须与 live 完全等量」的强断言：回滚发生在 live 已被部分改动之后，
   * 那时 live 已不是当初被备份的那棵树，等量比较恒不成立。这里判的是「这份备份是否是
   * 一份**可用**的备份」，而不是「与某个别的状态相等」。
   *
   * @return null = 通过；否则为可直接写进日志的中文拒绝理由。
   */
  private fun verifyPreviousForRollback(previous: File, allowEmpty: Boolean): String? {
    if (!SnapshotFs.exists(previous)) return null
    val stats = SnapshotFs.treeStats(previous)
    if (!allowEmpty && stats.entries == 0L) {
      return (
        "回滚被拒：备份 " + previous.absolutePath + " 是空的（半份/未完成残渣），"
          + "搬回去只会清空用户数据。已保留现场，需人工确认。"
        )
    }
    val profiles = File(previous, "home/.dsh/profiles")
    if (!SnapshotFs.exists(profiles)) return null
    val profilesStats = SnapshotFs.treeStats(profiles)
    if (profilesStats.entries == 0L) {
      return (
        "回滚被拒：备份里的 profiles 是空目录（" + profiles.absolutePath + "），"
          + "搬回去会清空用户插件生态。已保留现场。"
        )
    }
    // 窄备份只覆盖有变化的叶子，完整 live 中的链接不一定在此子集中。
    if (File(profiles, NARROWED_PROFILES_MARKER).isFile) return null
    val nodeModules = File(profiles, "web/node_modules")
    if (SnapshotFs.exists(nodeModules) && SnapshotFs.treeStats(nodeModules).links == 0L) {
      return (
        "回滚被拒：备份里的 profiles/web/node_modules 一个符号链接都没有（"
          + nodeModules.absolutePath + "）——pnpm 结构靠链接，搬回去必然模块解析失败。"
          + "这正是 issue #273 的形态：备份本身残缺。已保留现场。"
        )
    }
    return null
  }

  /**
   * 回滚后**重建符号链接**（issue #273 ① 的第二半）。
   *
   * 为什么必须单独做一步：备份里即便有链接（[copyRecursivelyStrict] 现在会复制了），
   * 历史设备上遗留的 previous 可能仍是「无链接」的旧形态；而 live 侧本应有的链接
   * 已在合并中被覆盖/删除。此时**以 staged 树（工厂权威）为准**把链接补回去——
   * staged 是本次刷新要落地的真实结构，它的链接表就是「应该长什么样」。
   *
   * 只补**缺失**的链接（live 已有则跳过），绝不删除 live 自有条目：回滚不得扩大破坏面。
   *
   * @return 重建的链接条数（写日志用）。
   */
  private fun relinkFromStaged(staged: File, live: File, links: LinkPrimitives = PRODUCTION_LINKS): RelinkOutcome {
    if (!SnapshotFs.exists(staged)) return RelinkOutcome(0, 0, emptyList())
    var expected = 0
    var restored = 0
    val shortfalls = mutableListOf<String>()
    fun walk(source: File, target: File) {
      // 三处失败路径全部记账（issue #273 ① 的「可见」验收定义）：
      // 「soft」只表示不抛，**绝不表示不报**——只要应建未建，就必须出现在 [shortfalls] 里。
      val attrs = try {
        Files.readAttributes(source.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS)
      } catch (e: Throwable) {
        shortfalls += source.absolutePath + " (readAttributes: " + (e.message ?: e.javaClass.simpleName) + ")"
        return
      }
      // 判据走可注入接缝（同 copyRecursivelyStrict）：本机无法建链，否则链接分支永不被问到。
      if (links.isLink(source)) {
        // live 已有该条目 ⇒ 不需要重建（不是缺失，故不计 expected）。
        if (SnapshotFs.exists(target)) return
        expected += 1
        val linkTarget = try {
          links.linkTargetOf(source)
        } catch (e: Throwable) {
          shortfalls += target.absolutePath + " (readSymbolicLink: " + (e.message ?: e.javaClass.simpleName) + ")"
          return
        }
        target.parentFile?.let { SnapshotFs.createDirectories(it) }
        try {
          links.createLink(target, linkTarget)
          restored += 1
        } catch (e: Throwable) {
          shortfalls += target.absolutePath + " (createSymbolicLink: " + (e.message ?: e.javaClass.simpleName) + ")"
        }
        return
      }
      if (attrs.isDirectory) {
        if (!SnapshotFs.exists(target)) return
        for (child in source.listFiles() ?: emptyArray()) walk(child, File(target, child.name))
      }
    }
    walk(staged, live)
    return RelinkOutcome(expected, restored, shortfalls)
  }

  private fun collectDisplacedNames(previous: File, out: MutableSet<String>) {
    if (SnapshotFs.exists(File(previous, "usr"))) out += "usr"
    val previousHome = File(previous, "home")
    if (!SnapshotFs.exists(previousHome)) return
    for (entry in previousHome.listFiles() ?: emptyArray()) {
      if (entry.name == ".dsh") {
        for (child in entry.listFiles() ?: emptyArray()) {
          // review C4：`.copying` 是未完成的备份残渣（不完整），绝不参与回滚/恢复。
          if (child.name.endsWith(".copying")) continue
          out += "home/.dsh/" + child.name
        }
      } else {
        out += "home/" + entry.name
      }
    }
  }

  private fun validJournalName(name: String): Boolean {
    if (name == "usr") return true
    val parts = name.split('/')
    return parts.first() == "home" && (parts.size == 2 && parts[1] != ".dsh" ||
      parts.size == 3 && parts[1] == ".dsh") && parts.all {
      it.isNotEmpty() && it != "." && it != ".." && '\r' !in it && '\n' !in it && '\\' !in it
    }
  }

  private fun livePath(name: String, usrDir: File, homeDir: File): File = when {
    name == "usr" -> usrDir
    name.startsWith("home/") -> File(homeDir, name.removePrefix("home/"))
    else -> File(usrDir.parentFile, name)
  }

  private fun render(marker: Marker): String = buildString {
    append("phase=").append(marker.phase.name).append('\n')
    append("fingerprint=").append(marker.fingerprint).append('\n')
    append("started=").append(marker.startedAt).append('\n')
    if (marker.purpose != Purpose.FACTORY) append("purpose=").append(marker.purpose.name).append('\n')
    if (marker.priorFingerprint.isNotEmpty()) append("priorFingerprint=").append(marker.priorFingerprint).append('\n')
    if (marker.baseFingerprint.isNotEmpty()) append("baseFingerprint=").append(marker.baseFingerprint).append('\n')
    for (entry in marker.moved) append("moved=").append(entry).append('\n')
    if (!marker.legacyJournal) append("restoreJournal=1\n")
    for (entry in marker.created) append("created=").append(entry).append('\n')
    marker.restoring?.let { append("restoring=").append(it).append('\n') }
    for (entry in marker.restored) append("restored=").append(entry).append('\n')
    if (marker.rollbackComplete) append("rollbackComplete=true\n")
  }

  /** The optional preflight must not allocate an arbitrary asset on small heaps. */
  internal fun readAllocationManifest(asset: java.io.InputStream): org.json.JSONObject {
    val maxBytes = 512 * 1024
    val output = java.io.ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    while (true) {
      val n = asset.read(buffer, 0, minOf(buffer.size, maxBytes - output.size() + 1))
      if (n < 0) break
      if (n == 0 || n > maxBytes - output.size()) throw IOException("invalid snapshot allocation manifest size")
      output.write(buffer, 0, n)
    }
    return org.json.JSONObject(output.toString("UTF-8"))
  }
}
