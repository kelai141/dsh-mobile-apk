package com.dsharnessmobile.shell

import android.util.Log
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.io.OutputStream
import java.io.RandomAccessFile
import java.nio.channels.Channels
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.archivers.tar.TarConstants
import org.apache.commons.compress.compressors.xz.XZCompressorInputStream
import org.tukaani.xz.BasicArrayCache
import org.tukaani.xz.ResettableArrayCache
import org.tukaani.xz.SeekableInputStream
import org.tukaani.xz.SeekableXZInputStream

/**
 * 内嵌快照**资产字节**的对账策略（0.14.7 / task-9）。
 *
 * 为什么单列一个对象：既有链路里 `assets/snapshot.sha256` 只是**声明值**，它被拿去和 live/已提交的
 * `.snapshot-fingerprint` 比较（ShellState 那一侧的新鲜度判据），而真正被解码的
 * `assets/snapshot.tar.xz` **从不做摘要校验**——Android AssetManager 读 STORED 项也不校 zip CRC。
 * 于是资产字节坏掉时（安装介质损坏、ROM 优化器重写 APK 等），用户能拿到的唯一线索是解码器内部的
 * `org.tukaani.xz.CorruptedInputException: Compressed data is corrupt`：
 * 它只说「输入坏了」，**不说「哪一段不一致、期望什么、实际什么」**。
 *
 * 本对象提供**解码之前**的流式摘要对账，使失败能自证。它刻意不假设任何具体损坏原因——
 * 真机（华为 SCA-AL00）未连接，无法比对 base.apk，本项**不声称**已找到 asset 为何损坏。
 *
 * 成本纪律：固定 64KB 缓冲的**流式**读，不整读入内存（快照 194MB），也不解码（比解码便宜一个数量级）。
 */
internal object SnapshotBundledAsset {

  /** 内嵌资产字节与安装包内声明值不一致（被改写/截断）。 */
  const val CODE_CORRUPT = "snapshot-bundled-asset-corrupt"

  /** 内嵌资产连打开/读取都失败（缺席、权限、AssetManager 异常）。与「摘要不一致」分开归类。 */
  const val CODE_UNREADABLE = "snapshot-bundled-asset-unreadable"

  /** 解压完成但 staged 运行时缺件（校验支的失败，此前也是"只 return false"的静默支）。 */
  const val CODE_STAGE_INCOMPLETE = "snapshot-stage-incomplete"

  /** 流式 SHA-256（十六进制小写）+ 读到的字节数。 */
  data class Digest(val hex: String, val bytes: Long)

  /**
   * 对流做一次**顺序** SHA-256（不解码、不缓存整个流）。
   *
   * @param open 打开输入流的实现（单测注入内存流，生产注入 AssetManager 流）。
   */
  fun digest(open: () -> InputStream, bufferSize: Int = 64 * 1024): Digest {
    val md = java.security.MessageDigest.getInstance("SHA-256")
    var bytes = 0L
    open().use { input ->
      val buf = ByteArray(bufferSize)
      while (true) {
        val n = input.read(buf)
        if (n < 0) break
        if (n > 0) {
          md.update(buf, 0, n)
          bytes += n
        }
      }
    }
    return Digest(md.digest().joinToString("") { "%02x".format(it) }, bytes)
  }

  /**
   * 纯判据：实际摘要 vs 声明摘要。
   *
   * @param declared 归一化后的声明值；null/空 = 声明不可用（已由 SnapshotFingerprintPolicy 归类，此处不重复判）。
   * @return null = 通过；非 null = (errorCode, 可落盘的一行 detail)。
   */
  fun verdict(declared: String?, actual: Digest): Pair<String, String>? {
    if (declared.isNullOrEmpty()) return null
    if (declared == actual.hex) return null
    return CODE_CORRUPT to (
      "内嵌运行时快照资产与安装包内声明值不一致（assets/snapshot.tar.xz 字节被改写/截断）："
        + "expected=" + declared + " actual=" + actual.hex + " bytes=" + actual.bytes
        + "。本次解码未开始即被拦下，现有用户数据未改动；请重新安装完整安装包。"
      )
  }
}

/**
 * 可**随机访问**的 xz 字节源工厂（每个 worker 各开一份）。
 *
 * 为什么需要工厂而不是一个流：并行解码要求每个 worker 持**独立**的文件句柄
 * （SeekableXZInputStream 的 position 是实例状态，共享会让 seek 互相踩）。
 * 生产实现见 [SnapshotExtractor.ApkAssetSource]（APK 内 STORED 条目 + 绝对偏移）。
 */
fun interface SnapshotSeekableSource {
  /** 打开一份新的可 seek 流；调用方负责 close。 */
  fun open(): SeekableInputStream
}

/**
 * Shared snapshot extraction: xz tar → dest with owner-only permissions
 * (dsh's credentials provider fails loud on world-readable secrets) and
 * symlink preservation. Used by both the bundled snapshot (assets) and the
 * online update path (downloaded file).
 *
 * Regular files are owner-readable/writable. Their executable bit is based on
 * their payload signature rather than the tar mode: WSL-mounted archives can
 * flatten ordinary files to 0777, while Android app processes cannot set the
 * `security.android.exec` xattr anyway. Engine execution uses linker64 and the
 * Termux exec hook supplied by EngineManager.
 *
 * ── 并行解码（0.2.2-rc.1 首启提速）─────────────────────────────────────────────
 * 设备实测：`snapshotExtract` 段 **337,227 ms**（168,499,300 B 快照）。
 * 本机同口径分解（与设备同一套解码器：commons-compress 1.28.0 + org.tukaani:xz 1.10）证明
 * **93% 是 xz 解码**：单趟「边解码边落盘」29.5 s，其中解码 27.4 s、落盘 + 逐文件 chmod 仅 2.1 s。
 *
 * 该快照是 **1 stream / 34 blocks**（每块 25,165,824 B，`xz --list -v` 实测），
 * 而 `XZCompressorInputStream` 是**单线程顺序解码**——34 个独立块被逐个串行解。
 * `org.tukaani.xz.SeekableXZInputStream` 提供 getBlockCount / getBlockSize / seekToBlock，
 * 因此可以「N 线程各解各块 + 按块序重组」把解码并行化；**tar 解析仍严格顺序**
 * （tar 只能顺序读，故并行只发生在「xz 字节 → 有界缓冲」这一段）。
 *
 * 三条纪律（缺一不可）：
 *  1. **默认安全**：线程数由 [ParallelPlan.threadsFor] 按 CPU 核数与**可用堆**决定，
 *     堆不足或核数不足时退回单线程；上限 4（手机上 8 线程收益递减且字典内存翻倍）。
 *  2. **失败必回落**：并行路径抛任何 Throwable → 记日志后从同一份可 seek 源用单线程重做一次，
 *     **解压不得因为并行而失败**（并行出问题不能变成「用户装不了应用」）。
 *  3. [extractBundled] 先检查实际块数。单块 APK 优先使用已有的原生流解码器，
 *     多块才需要按块并行。两条路径与在线更新都复用同一套 tar 写盘及边界检查。
 */
object SnapshotExtractor {

  private const val TAG = "dsh-snap"
  // XZ for Java accepts KiB. Allow preset 9's 64 MiB dictionary plus decoder
  // state, including when the native decoder cannot handle the first block.
  private const val XZ_MEMORY_KIB = 72 * 1024

  /** 并行解码的块内分片大小（有界队列的单元）。 */
  private const val CHUNK_BYTES = 512 * 1024

  /** 每个块的有界队列容量（片数）：worker 阻塞在 put 上即背压。 */
  private const val QUEUE_CHUNKS = 4

  /**
   * 每个 worker 允许跑在消费者前面多少块。
   *
   * 取值依据：把它压到与线程数同阶，排队内存就从「块数 × 2 MiB」降到「threads × 2 MiB」。
   * 太小会让解码停顿（消费者要等），太大就退化成旧行为；2 倍线程数是常见折中。
   */
  private const val LOOKAHEAD_BLOCKS = 8

  /**
   * 并行解码计划。
   *
   * 为什么是**纯函数 + 数据类**而不是在解压里现算：线程数策略最危险的形态是
   * 「低端机上按核数开到 8 线程 ⇒ 8 × 8 MiB xz 字典 ⇒ OOM 崩在解压里」，
   * 而这条只有把「核数 / 可用堆 → 线程数」抽成纯函数才可能在 JVM 上逐条反证。
   *
   * 阈值来自实测（本机 `-Xmx` 三档 × 2/4 线程，全部无 OOM 且字节等价）：
   *   `-Xmx128m` 2 线程 used 50 MiB / 4 线程 used 78 MiB；
   *   `-Xmx192m` 2 线程 used 77 MiB / 4 线程 used 68 MiB；
   *   `-Xmx256m` 4 线程 used 93 MiB。
   * 128 MiB 是「2 线程仍留 50 MiB 余量」的下界，256 MiB 是「4 线程仍留 160 MiB 余量」的下界。
   * 低于下界一律降档：**宁可慢也不 OOM**。
   */
  data class ParallelPlan(val threads: Int) {

    companion object {
      /** 硬上限：手机上再多的核也不值得（字典内存线性增长、收益递减）。 */
      const val MAX_THREADS = 4

      /** 低于此可用堆：只跑单线程（128 MiB 是 2 线程实测仍余 50 MiB 的下界）。 */
      const val MIN_HEAP_FOR_TWO_BYTES = 128L * 1024L * 1024L

      /** 达到此可用堆才允许 4 线程（256 MiB 是 4 线程实测仍余 160 MiB 的下界）。 */
      const val MIN_HEAP_FOR_FOUR_BYTES = 256L * 1024L * 1024L

      /**
       * 并行判据之外**必须**留出的余量（issue #1714）。
       *
       * 为什么要有它：上面两个阈值在原实现里是拿 `Runtime.maxMemory()` 比的，而那是**堆上限**，
       * 不是**现在能用多少**。设备日志里 OOM 的那一行同时写着两件事：
       *     `Failed to allocate a 368 byte allocation with 296032 free bytes and 289KB until OOM`
       *     `target footprint 201326592, growth limit 201326592`
       * 也就是「上限 192 MiB、已用满」——`maxMemory()` 依然读到 192 MiB，于是判据照旧放行 2/4 线程，
       * 而实际上一个 368 字节的分配都拿不到。判据读的数和真实处境完全脱钩。
       *
       * 修法：把判据从 `maxMemory()` 换成**可用余量** `maxMemory - usedMemory`，并在这里再扣一段
       * 保底（xz 字典 + tar 缓冲 + 解压期间的临时分配）。余量不足就降档，**宁可慢也不 OOM**。
       */
      const val PARALLEL_HEAP_RESERVE_BYTES = 64L * 1024L * 1024L

      /** 单线程计划（测试与回退路径共用）。 */
      val SINGLE = ParallelPlan(1)

      /**
       * 纯判据：核数 + **可用堆余量** + 块数 → 线程数。
       *
       * @param cores 可用处理器数（生产传 Runtime.availableProcessors()）。
       * @param maxHeapBytes **当前可用堆余量**（生产传 `maxMemory - usedMemory`），
       *   **不是**堆上限。这是 issue #1714 的修法：上限恒定而实际可用量会随已用堆下降，
       *   拿上限判据在「堆已用满」时仍会放行并行，届时一次 368 字节的分配都拿不到。
       *   （形参名沿用旧名以保持既有调用的命名参数兼容；语义以本注释为准。）
       * @param blockCount xz 的块数（线程数不得超过它——多于块数只会空转）。
       */
      fun threadsFor(cores: Int, maxHeapBytes: Long, blockCount: Int = Int.MAX_VALUE): Int {
        if (cores <= 1) return 1
        // 先扣保底余量再比阈值：扣完不够就是不够，不让并行把最后一点堆吃干。
        val usable = maxHeapBytes - PARALLEL_HEAP_RESERVE_BYTES
        if (usable < MIN_HEAP_FOR_TWO_BYTES) return 1
        val heapCap = if (usable >= MIN_HEAP_FOR_FOUR_BYTES) MAX_THREADS else 2
        val wanted = minOf(cores, heapCap, blockCount).coerceAtLeast(1)
        // threads >= 2 才启用并行：1 线程走原路径，不做无谓封装（与纪律 3 同源）。
        return if (wanted < 2) 1 else wanted
      }

      /**
       * 生产计划：按本进程的核数与**实时可用堆余量**推导。
       *
       * `maxMemory - (totalMemory - freeMemory)` 就是「此刻还能再分配多少」。
       * 每次调用现算而不是缓存：解压前可能刚跑完快照校验/GC，余量是会变的数字。
       */
      fun production(): ParallelPlan {
        val runtime = Runtime.getRuntime()
        return ParallelPlan(
          threadsFor(runtime.availableProcessors(), liveFreeHeapBytes(runtime)),
        )
      }

      /**
       * 「此刻还能再分配多少字节」（issue #1714 的判据来源，单独抽出以便离线反证）。
       *
       * 为什么不直接用 `maxMemory()`：那是**堆上限**，恒定不变。设备 OOM 现场
       * `growth limit 201326592` 与 `296032 free bytes` 并存——上限照旧 192 MiB，
       * 而一个 368 字节的分配都拿不到。拿上限当余量，判据读的数与真实处境脱钩。
       *
       * 结果钳到 0 以上：`used > max` 在极端 GC 压力下可能出现负值，
       * 负余量对调用方没有意义（一律等价于「没有余量」）。
       */
      fun liveFreeHeapBytes(runtime: Runtime): Long {
        val used = runtime.totalMemory() - runtime.freeMemory()
        return (runtime.maxMemory() - used).coerceAtLeast(0L)
      }
    }
  }

  /**
   * 解压上限（审查 §5.11 / S-10）：默认值按快照真实体量的 3–5 倍留余量
   * （实测：条目 ~6 万、解压后 ~2.5 GB、单文件最大 ~200 MB）。
   * 做成**可注入**而不是硬编码常量，是为了让单测能用小上限真跑一遍判据
   * （写一个 24 万条目的归档去测等于让测试自己变成解压炸弹）。
   */
  data class Limits(
    val maxEntries: Int = 240_000,
    val maxTotalBytes: Long = 8L * 1024L * 1024L * 1024L,
    val maxSingleFileBytes: Long = 2L * 1024L * 1024L * 1024L,
  ) {
    companion object {
      /** 生产口径。 */
      val DEFAULT = Limits()
    }
  }

  /**
   * Extract an xz-compressed tar stream.
   * @param input raw xz stream.
   * @param totalBytes expected stream size (for progress; 0 = unknown).
   * @param dest destination root (the archive holds usr/ + home/).
   * @param onProgress bytesDone, bytesTotal.
   * @param runtimeRoot absolute link targets are allowed only inside this root. The
   *   bundled snapshot ships absolute applets (vim/busybox …) that point at the
   *   *live* runtime path (`files/usr/...`), so extraction into a staging directory
   *   must still accept them; after the atomic swap they resolve correctly. Defaults
   *   to [dest] for in-place extraction.
   * @return 本次解出的**常规文件字节合计**（tar entry size 累加；目录与链接按 0 计）。
   */
  fun extract(
    input: InputStream,
    totalBytes: Long,
    dest: File,
    onProgress: (Long, Long) -> Unit,
    runtimeRoot: File = dest,
    limits: Limits = Limits.DEFAULT,
  ): Long {
    // D-3（0.14.7 / task-9）：tar/xz 必须在**任何**退出路径上关闭。
    // 旧实现把 `tar.close()` 放在函数体末尾（无 try/finally）：中途抛异常（超限判据、路径解算失败、
    // 写盘 EACCES、**解码器抛 CorruptedInputException**）时两条流都不关 —— 而这条路径正是真机
    // 启动失败时走的那条（真机 logcat 实证：XZCompressorInputStream.read 抛 CorruptedInputException）。
    // 不关流的后果不是「泄漏一点点」：xz 解码器持有 native 级缓冲，且调用方在刷新事务里会立刻重试，
    // 每次启动都叠一次。
    val xz = XZCompressorInputStream.builder().setInputStream(input)
      .setDecompressConcatenated(false).setMemoryLimitKiB(XZ_MEMORY_KIB).get()
    return extractEntriesFrom(xz, dest, totalBytes, onProgress, runtimeRoot, limits, verifyEnd = true)
  }

  /**
   * The production preset currently makes one large block. A worker pool cannot split
   * it, and copying the entire decoded tar through that pool adds heap pressure.
   * Inspect the seekable index before allocating workers or writing any stage files.
   */
  internal fun extractBundled(
    source: SnapshotSeekableSource,
    totalBytes: Long,
    dest: File,
    onProgress: (Long, Long) -> Unit,
    runtimeRoot: File,
    plan: ParallelPlan = ParallelPlan.production(),
    limits: Limits = Limits.DEFAULT,
  ): ExtractResult {
    ensureExtractionActive()
    val index = try {
      source.open().use { input ->
        SeekableXZInputStream(input, XZ_MEMORY_KIB).use { it.streamCount to it.blockCount }
      }
    } catch (e: IOException) {
      ensureExtractionActive()
      if (!canRetryDecode(e)) throw e
      // No tar data has been written. An intermittent random read failure can
      // still be recovered by reopening the asset for one sequential pass.
      val bytes = try {
        extractSequentialFromSource(source, totalBytes, dest, onProgress, runtimeRoot, limits)
      } catch (failure: Throwable) {
        if (failure !== e) failure.addSuppressed(e)
        throw failure
      }
      return ExtractResult(bytes, ExtractResult.MODE_FALLBACK, 1)
    }
    ensureExtractionActive()
    if (index.first == 1 && index.second == 1 && source is ApkAssetSource) {
      val native = source.openNativeOrNull()
      if (native != null) {
        // No retry on a corrupt stream, file error or failed policy check.
        val bytes = extractEntriesFrom(native, dest, totalBytes, onProgress, runtimeRoot, limits, verifyEnd = true)
        return ExtractResult(bytes, ExtractResult.MODE_NATIVE, 1)
      }
    }
    val workers = minOf(plan.threads, index.second).coerceAtLeast(1)
    return extractParallel(source, totalBytes, dest, onProgress, runtimeRoot, limits, ParallelPlan(workers))
  }

  /**
   * 从可随机访问的 xz 源按块并行解码，仅解码器自身的可恢复 I/O 失败允许单线程重试。
   *
   * @param source 可 seek 的 xz 字节源（生产见 [ApkAssetSource]；每个 worker 各开一份）。
   * @param plan 并行计划；[ParallelPlan.threads] 小于 2 时**直接走单线程**（不做无谓封装）。
   * @return 常规文件字节合计，语义与 [extract] 相同。
   */
  fun extractParallel(
    source: SnapshotSeekableSource,
    totalBytes: Long,
    dest: File,
    onProgress: (Long, Long) -> Unit,
    runtimeRoot: File = dest,
    limits: Limits = Limits.DEFAULT,
    plan: ParallelPlan = ParallelPlan.production(),
  ): ExtractResult {
    ensureExtractionActive()
    if (plan.threads < 2) {
      val bytes = extractSequentialFromSource(source, totalBytes, dest, onProgress, runtimeRoot, limits)
      return ExtractResult(bytes, ExtractResult.MODE_SEQUENTIAL, 1)
    }
    val startedMs = android.os.SystemClock.elapsedRealtime()
    try {
      val parallelStream = ParallelXzInputStream(source, plan.threads)
      val bytes = extractEntriesFrom(
        parallelStream, dest, totalBytes, onProgress, runtimeRoot, limits, verifyEnd = source is ApkAssetSource,
      )
      Log.i(
        TAG,
        "snapshot extract used parallel xz decode threads=" + plan.threads
          + " uncompressedBytes=" + bytes
          + " durMs=" + (android.os.SystemClock.elapsedRealtime() - startedMs),
      )
      return ExtractResult(bytes, ExtractResult.MODE_PARALLEL, plan.threads)
    } catch (t: ParallelDecodeFailure) {
      // 只降级并行解码器自身的可恢复 I/O 错误。取消、资源耗尽、写盘和归档校验失败直接上抛。
      ensureExtractionActive()
      Log.w(
        TAG,
        "parallel xz decode failed after " + (android.os.SystemClock.elapsedRealtime() - startedMs)
          + "ms; falling back to single thread (this is not an extraction failure)",
        t,
      )
      val bytes = extractSequentialFromSource(source, totalBytes, dest, onProgress, runtimeRoot, limits)
      return ExtractResult(bytes, ExtractResult.MODE_FALLBACK, 1)
    }
  }

  private class ParallelDecodeFailure(cause: IOException) : IOException("parallel XZ read failed", cause)

  private fun ensureExtractionActive() {
    if (Thread.currentThread().isInterrupted) throw InterruptedIOException("snapshot extraction interrupted")
  }

  private fun canRetryDecode(cause: IOException): Boolean = when (cause) {
    is InterruptedIOException, is java.nio.channels.ClosedByInterruptException,
    is java.io.EOFException, is org.tukaani.xz.XZIOException -> false
    else -> true
  }

  private fun decodeFailure(cause: Throwable): Nothing {
    if (cause is IOException && canRetryDecode(cause)) throw ParallelDecodeFailure(cause)
    throw cause
  }

  /**
   * 从可 seek 源做**顺序**解压，用于回退路径与「计划线程数不足 2」。
   *
   * 为什么不用 [extract]：后者建的是 commons-compress 的 XZCompressorInputStream，
   * 而它**只解第一个 xz stream**（实测：多 stream 输入上读出的字节远少于原始 tar，
   * 且不报错——静默截断）。单 stream 快照上两者等价；
   * 但并行路径按块解的是**全部块**（跨 stream 也是块），若回退用只解首 stream 的解码器，
   * 就会出现「并行对、回退错」的不一致。故回退与单线程计划一律走
   * org.tukaani.xz.XZInputStream（多 stream 依次解），保证**同一份输入两条路径字节相同**。
   *
   * [extract] 仅适用于约定为单 stream 的输入。APK 还需读完最后的校验与尾部。
   */
  private fun extractSequentialFromSource(
    source: SnapshotSeekableSource,
    totalBytes: Long,
    dest: File,
    onProgress: (Long, Long) -> Unit,
    runtimeRoot: File,
    limits: Limits,
  ): Long {
    val seekable = source.open()
    val stream: InputStream = try {
      org.tukaani.xz.XZInputStream(seekable, XZ_MEMORY_KIB)
    } catch (t: Throwable) {
      try { seekable.close() } catch (_: Throwable) { }
      throw t
    }
    return extractEntriesFrom(
      stream, dest, totalBytes, onProgress, runtimeRoot, limits, verifyEnd = source is ApkAssetSource,
    )
  }

  /**
   * 一次解压的结果。
   *
   * @param bytes 常规文件字节合计（= 解压后字节数，归一化判据的分子）。
   * @param mode 实际走的路径：native / parallel / sequential / fallback。**必须如实**——把回退记成
   *   parallel 会让「并行生效了没有」这件事在诊断面上永久失真。
   * @param threads 实际并行线程数（非并行路径恒为 1）。
   */
  data class ExtractResult(val bytes: Long, val mode: String, val threads: Int) {
    companion object {
      const val MODE_NATIVE = "native"

      /** 并行解码成功。 */
      const val MODE_PARALLEL = "parallel"

      /** 走的是改造前的单线程路径（计划线程数不足 2 或调用方显式要求）。 */
      const val MODE_SEQUENTIAL = "sequential"

      /** 并行尝试失败后回落单线程（**不是**解压失败）。 */
      const val MODE_FALLBACK = "fallback"
    }
  }

  /**
   * 从 [stream] 建 tar 并解压，**负责关闭**两条流（与 [extract] 的 finally 同语义）。
   */
  private fun extractEntriesFrom(
    stream: InputStream,
    dest: File,
    totalBytes: Long,
    onProgress: (Long, Long) -> Unit,
    runtimeRoot: File,
    limits: Limits,
    verifyEnd: Boolean = false,
  ): Long {
    // Commons Compress normally skips to a 10 KiB boundary after the two
    // end records and tolerates a missing second record. Neither is safe for
    // verifying the APK writer's zero padding on a non-seekable decoder.
    val tar = if (verifyEnd) object : TarArchiveInputStream(stream, TarConstants.DEFAULT_RCDSIZE) {
      override fun readRecord(): ByteArray {
        val record = super.readRecord() ?: throw java.io.EOFException("missing snapshot tar end record")
        if (isAtEOF && !isEOFRecord(record)) throw IOException("unexpected data after snapshot tar")
        return record
      }
    } else TarArchiveInputStream(stream)
    var primary: Throwable? = null
    try {
      val bytes = extractEntries(tar, dest, totalBytes, onProgress, runtimeRoot, limits)
      // TAR EOF can precede the decoder's final checksum and footer. The APK
      // writer pads the last TAR record with zeros, never a second archive.
      if (verifyEnd) {
        val padding = ByteArray(8192)
        var remaining = 1024 * 1024
        while (true) {
          ensureExtractionActive()
          val n = stream.read(padding)
          if (n == 0) throw IOException("no progress reading snapshot padding")
          if (n < 0) break
          remaining -= n
          if (remaining < 0 || (0 until n).any { padding[it] != 0.toByte() }) {
            throw IOException("unexpected data after snapshot tar")
          }
        }
      }
      return bytes
    } catch (t: Throwable) {
      primary = t
      throw t
    } finally {
      closeKeepingPrimary(tar, primary)
      closeKeepingPrimary(stream, primary)
    }
  }

  /**
   * APK 内 **STORED** 资产的绝对偏移源。
   *
   * 前提（已在设备实测验证，不是推断）：`assets/snapshot.tar.xz` 在 APK 里是
   * `compress_type=0`（STORED，见 build.gradle.kts 的 `noCompress += "xz"`），
   * 因此 `AssetFileDescriptor.startOffset` 就是该条目在 `base.apk` 里的**真实文件偏移**；
   * 从它直接读出的字节流与 `assets.open()` 读出的 SHA-256 完全相同（设备上实测两者都是
   * `c035123ad666283f1e0d0273c66d6770e440177fa884afe39801ecea2db83a12`）。
   *
   * fd 生命周期：**每次 [open] 各开一个** RandomAccessFile，由 [ApkAssetSeekable.close] 关闭；
   * worker 结束时必须 close（[ParallelXzInputStream] 用 use{} 保证）。线程数 ≤ 4 ⇒ fd ≤ 4。
   */
  class ApkAssetSource(
    private val apkPath: String,
    private val startOffset: Long,
    private val length: Long,
  ) : SnapshotSeekableSource {
    override fun open(): SeekableInputStream = ApkAssetSeekable(apkPath, startOffset, length)
    internal fun openNativeOrNull(): InputStream? = LinuxXzInputStream.openSnapshot(apkPath, startOffset, length)
  }

  /** File-backed seekable source for downloaded update archives and offline preflight sizing. */
  class FileSeekableSource(private val file: File) : SnapshotSeekableSource {
    override fun open(): SeekableInputStream = ApkAssetSeekable(file.absolutePath, 0L, file.length())
  }

  /**
   * Read the declared uncompressed byte total from an XZ stream footer/index without
   * decompressing blocks (bounded to a tiny footer read). Returns null when the source
   * is not seekable or malformed so normal extraction/verification handles failure reporting.
   */
  fun uncompressedSizeOrNull(source: SnapshotSeekableSource): Long? {
    val cache = ResettableArrayCache(BasicArrayCache.getDefaultCache())
    return try {
      source.open().use { probe ->
        SeekableXZInputStream(probe, XZ_MEMORY_KIB, cache).use { stream -> stream.length().takeIf { it >= 0L } }
      }
    } catch (_: Throwable) {
      null
    } finally {
      cache.reset()
    }
  }

  fun uncompressedSizeOrNull(file: File): Long? =
    if (!file.isFile) null else uncompressedSizeOrNull(FileSeekableSource(file))

  /** 见 [ApkAssetSource]。position 相对 [startOffset]，length 截到条目长度，越界不可读。 */
  class ApkAssetSeekable(
    apkPath: String,
    private val startOffset: Long,
    private val length: Long,
  ) : SeekableInputStream() {
    private val file = RandomAccessFile(apkPath, "r")
    private var position = 0L
    private var closed = false

    override fun length(): Long = length

    override fun position(): Long = position

    override fun seek(pos: Long) {
      if (pos < 0L || pos > length) throw IOException("seek 越界: " + pos + " (0.." + length + ")")
      position = pos
    }

    override fun read(): Int {
      val one = ByteArray(1)
      return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xff
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (closed) throw IOException("stream closed")
      if (len == 0) return 0
      val remaining = length - position
      if (remaining <= 0L) return -1
      val want = minOf(len.toLong(), remaining).toInt()
      file.seek(startOffset + position)
      val n = file.read(b, off, want)
      if (n > 0) position += n
      return n
    }

    override fun available(): Int = (length - position).coerceIn(0L, Int.MAX_VALUE.toLong()).toInt()

    override fun close() {
      if (closed) return
      closed = true
      try {
        file.close()
      } catch (_: Throwable) {
        // 关闭失败不得掩盖正在传播的解压真因（与 closeKeepingPrimary 同纪律）。
      }
    }
  }

  /** 关闭 [closeable]；失败时若有正在传播的 [primary] 就挂成 suppressed，否则如实抛出。 */
  private fun closeKeepingPrimary(closeable: java.io.Closeable, primary: Throwable?) {
    try {
      closeable.close()
    } catch (closeError: Throwable) {
      if (primary != null) primary.addSuppressed(closeError) else throw closeError
    }
  }

  /** One writer per extraction, never shared between stages or concurrent requests. */
  private class EntryWriter(dest: File) {
    private val buffer = ByteArray(64 * 1024)
    private val posix = SnapshotFileMode.supportsPosixPermissions(dest)
    private val create = setOf(StandardOpenOption.WRITE, StandardOpenOption.CREATE_NEW)
    private val plain = PosixFilePermissions.asFileAttribute(SnapshotFileMode.posixPermissions(false))
    private val executable = PosixFilePermissions.asFileAttribute(SnapshotFileMode.posixPermissions(true))
    private var lastParent: File? = null

    fun prepareParent(target: File) {
      val parent = target.parentFile ?: return
      // Only skip a redundant mkdir. resolveEntry still checks the canonical
      // parent on every entry, including after any change to a link.
      if (parent != lastParent) {
        parent.mkdirs()
        lastParent = parent
      }
    }

    private fun open(target: File, exec: Boolean): OutputStream {
      val path = target.toPath()
      fun createNew(): OutputStream {
        if (!posix) return Files.newOutputStream(path, StandardOpenOption.CREATE_NEW)
        val mode = if (exec) executable else plain
        return Channels.newOutputStream(Files.newByteChannel(path, create, mode))
      }
      return try {
        // Create with 0600/0700 in the same operation. A fresh stage no longer
        // needs a failed unlink and a separate chmod for every ordinary file.
        createNew()
      } catch (_: FileAlreadyExistsException) {
        // Retry/re-extraction can encounter a read-only file or a dangling
        // symlink. Unlink just the leaf; CREATE_NEW never follows its target.
        Files.deleteIfExists(path)
        createNew()
      }
    }

    fun copy(tar: TarArchiveInputStream, target: File, size: Long) {
      prepareParent(target)
      // A read may stop inside the signature, e.g. at a decoder block boundary.
      // Never consult bytes left in the shared array by a previous file.
      var initial = 0
      while (initial < 4) {
        ensureExtractionActive()
        val n = tar.read(buffer, initial, buffer.size - initial)
        if (n == 0) throw IOException("no progress reading snapshot file")
        if (n < 0) break
        initial += n
      }
      val exec = SnapshotFileMode.isDirectlyExecutable(buffer, initial)
      var remaining = size - initial
      if (remaining < 0) throw IOException("snapshot entry exceeds declared size")
      open(target, exec).use { out ->
        if (initial > 0) out.write(buffer, 0, initial)
        while (true) {
          ensureExtractionActive()
          val n = tar.read(buffer)
          if (n == 0) throw IOException("no progress reading snapshot file")
          if (n < 0) break
          remaining -= n
          if (remaining < 0) throw IOException("snapshot entry exceeds declared size")
          out.write(buffer, 0, n)
        }
        if (remaining != 0L) throw IOException("incomplete snapshot entry")
      }
      if (!posix) {
        target.setReadable(false, false)
        target.setReadable(true, true)
        target.setWritable(true, true)
        target.setExecutable(exec, true)
      }
    }
  }

  /**
   * 解压主体（D-3 拆出：让 [extract] 的 try/finally 只负责关闭，主体保持线性易读）。
   *
   * 行为与拆分前逐行相同 —— 本函数**不关闭**任何流，由调用方的 finally 统一负责。
   *
   * @return 常规文件字节合计（tar entry size 累加；目录与链接按 0 计）。
   */
  private fun extractEntries(
    tar: TarArchiveInputStream,
    dest: File,
    totalBytes: Long,
    onProgress: (Long, Long) -> Unit,
    runtimeRoot: File,
    limits: Limits,
  ): Long {
    val destCanon = dest.canonicalPath
    val runtimeCanon = try {
      runtimeRoot.canonicalPath
    } catch (_: Exception) {
      destCanon
    }
    var done = 0L
    var entries = 0
    val writer = EntryWriter(dest)
    var entry: TarArchiveEntry? = tar.nextEntry
    while (entry != null) {
      ensureExtractionActive()
      // 解压上限（审查 §5.11 / S-10）：本层自认是「沙盒边界」（在线更新走明文 HTTP 可篡改），
      // 但旧实现只防了路径穿越，**没防解压炸弹**——xz 炸弹/海量小文件足以撑爆 /data 并长时间占 CPU。
      // 上限按快照真实体量的 3–5 倍留余量（实测：条目 ~6 万、解压后 ~2.5 GB、单文件最大 ~200 MB）。
      entries += 1
      if (entries > limits.maxEntries) {
        throw IOException("快照归档条目数超限（>" + limits.maxEntries + "），已中止解压")
      }
      // Sparse tar members can expand beyond their stored size; our snapshot
      // producer never emits them. Account before writing and before adding.
      if (entry.isSparse || entry.size < 0) throw IOException("unsupported snapshot entry size or sparse file")
      if (entry.size > limits.maxTotalBytes - done) {
        throw IOException("快照归档解压体量超限（>" + limits.maxTotalBytes + " 字节），已中止解压")
      }
      if (entry.size > limits.maxSingleFileBytes) {
        throw IOException("快照归档单文件超限（" + entry.name + " > " + limits.maxSingleFileBytes + " 字节），已中止解压")
      }
      done += entry.size
      // 路径穿越防护（2026-08-23 安全审计 CRITICAL 修复）：拒绝绝对路径/../ 越界 /
      // 符号链接逃逸——在线更新快照由明文 HTTP（可篡改）路径提供，此层是沙盒边界。
      val target = resolveEntry(dest, destCanon, entry)
      if (target == null) {
        Log.w(TAG, "skipping unsafe tar entry: " + entry.name)
        entry = tar.nextEntry
        continue
      }
      when {
        entry.isDirectory -> target.mkdirs()
        entry.isSymbolicLink -> {
          writer.prepareParent(target)
          // issue #1895：快照内自带指向 `/data/data/<pkg>/files/...` 与 `/data/user/0/<pkg>/files/...`
          // 的绝对软链（如 `home/.dsh/profiles/node_modules/*` 与 `usr/bin/*`）。多用户/双开（user 999）
          // 下必须先将本包构建期前缀重定位为当前用户的 `runtimeCanon`，再过沙箱边界判据，
          // 否则会被判成越界软链整批跳过，导致引擎启动缺少依赖模块。
          val effectiveLinkName = relocateBakedLinkTarget(entry.linkName, runtimeCanon)
          val linkPath = java.nio.file.Paths.get(effectiveLinkName)
          if (!isLinkTargetAllowed(effectiveLinkName, target.parentFile, destCanon, runtimeCanon)) {
            Log.w(TAG, "skipping unsafe symlink: " + entry.name + " -> " + entry.linkName)
            entry = tar.nextEntry
            continue
          }
          // deleteIfExists does not follow links: on an overwrite re-extract an old symlink may be
          // dangling (File.exists() follows links, returning false for dangling ones, so the stale
          // link would survive and createSymbolicLink would throw FileAlreadyExistsException —
          // measured on the v0.10.7 upgrade re-extract). Also safe for regular files/dirs.
          java.nio.file.Files.deleteIfExists(target.toPath())
          java.nio.file.Files.createSymbolicLink(target.toPath(), linkPath)
        }
        else -> writer.copy(tar, target, entry.size)
      }
      // done 已在循环头部（上限检查处）累加过 entry.size——这里不再重复累加（#680）：
      // 双倍计数让 8 GiB 总量上限在 4 GiB 就触发，正常快照被误判成解压炸弹。
      if (done % (1024 * 1024) < entry.size) onProgress(done, totalBytes)
      entry = tar.nextEntry
    }
    return done
  }

  /**
   * 按 XZ block 并行解码、**严格按块序**对外输出字节的 InputStream。
   *
   * 结构：N 个 worker 各持一个独立的 SeekableXZInputStream（经 [SnapshotSeekableSource.open]
   * 各开一份），只解自己认领的块，把解出的字节按 [CHUNK_BYTES] 分片塞进**该块专属的有界队列**；
   * 消费者（TarArchiveInputStream）从当前块队列取，取空且该块已解完就前进到下一块。
   *
   * 有界性（本类最危险的形态是「把整份解压到内存里」）：
   *  - 单块排队上界 = [QUEUE_CHUNKS] × [CHUNK_BYTES] = 2 MiB（worker 阻塞在 put 上背压）；
   *  - 但队列是**每块一份**：块数 × 2 MiB 才是排队总量。原注释只写了 threads × 2 MiB，
   *    漏算了块数，因此并不是「与快照总大小无关」——设备实测正是这样 OOM 的（#1714）；
   *  - 实际队列上界由 [LOOKAHEAD_BLOCKS] 限流给出，另计工作线程与消费者正在处理的分片。
   *  - 每 worker 另持 xz 字典（preset 6 = 8 MiB），4 线程合计 32 MiB。
   *
   * 正确性：块内 CRC64 由 xz 库自校验；块序由消费者强制，字节流与单线程解码**逐字节相同**
   * （单测用多块夹具比对 SHA-256）。
   */
  internal class ParallelXzInputStream(
    private val source: SnapshotSeekableSource,
    threads: Int,
    private val nanoTime: () -> Long = System::nanoTime,
  ) : InputStream() {

    /**
     * 解码流用的缓冲区缓存。
     *
     * 三条实测结论（API 29 / x86_64 / 512 MiB 堆，见 #1714 与 PR 说明），避免后来者重走：
     *  - 只用默认进程级缓存：34 块快照把堆撑到 516 MiB 后 OOM，整段回落单线程重解；
     *  - ResettableArrayCache + 每块 reset：**不够**。reset 只让这个包装停止继续使用
     *    默认缓存，先前已经进默认缓存的数组不会被清掉；
     *  - ArrayCache.getDummyCache()：**也不够**。主项是队列里的排队内存，不是缓存。
     *
     * 真正生效的是 [LOOKAHEAD_BLOCKS] 限流（见 [pump]）。这层 reset 保留作卫生措施，
     * 但注释不再声称它是这次 OOM 的主因。
     */
    internal fun limitedCache(): ResettableArrayCache = ResettableArrayCache(BasicArrayCache.getDefaultCache())

    /**
     * 已交还字典缓存的次数。测试据此做负控：去掉 `cache.reset()` 时它必须停在 0。
     * 生产代码不读它；它不是指标，只是「那两行还在不在」的可观测证据。
     */
    private val cacheResets = AtomicInteger(0)

    internal fun cacheResetCount(): Int = cacheResets.get()

    /**
     * 生产端已产出字节（已放进队列或正被提交）的最大块号相对消费者当前位置的差值。
     *
     * 不能用 `dispatched`：那是「认领」计数，worker 会在限流处等待，认领数照样跑在前面。
     * 这里取所有队列里已有内容或已标记完成的块中最大者。
     */
    internal fun decodedAheadOfConsumer(): Int {
      var furthest = blockIndexRead.get()
      for (i in blockIndexRead.get() until blockSizes.size) {
        if (queues[i].isNotEmpty() || finished[i].get()) furthest = i
      }
      return furthest - blockIndexRead.get()
    }

    internal companion object {
      /** 限流窗口，供测试断言与说明引用。 */
      internal fun lookaheadLimit(): Int = LOOKAHEAD_BLOCKS
      private val IDLE_LIMIT_NANOS = TimeUnit.MINUTES.toNanos(2)
      private val END_OF_BLOCK = ByteArray(0)
    }

    private fun resetCache(cache: ResettableArrayCache) {
      cache.reset()
      cacheResets.incrementAndGet()
    }

    private val blockSizes: LongArray
    private val queues: Array<ArrayBlockingQueue<ByteArray>>
    private val finished: Array<AtomicBoolean>
    private val failures: Array<AtomicReference<Throwable>>
    private val dispatched = AtomicInteger(0)
    private val lookahead = java.util.concurrent.Semaphore(LOOKAHEAD_BLOCKS)
    private val pool: ExecutorService

    private var blockIndex = 0

    /** 消费者当前正在读的块号（只增不减），worker 据此限流。 */
    private val blockIndexRead = AtomicInteger(0)
    private var chunk: ByteArray? = null
    private var chunkPos = 0

    @Volatile
    private var closed = false

    init {
      val sizes = ArrayList<Long>()
      val probeCache = limitedCache()
      try {
        source.open().use { probe ->
          val stream = SeekableXZInputStream(probe, XZ_MEMORY_KIB, probeCache)
          val count = stream.blockCount
          for (i in 0 until count) sizes += stream.getBlockSize(i)
        }
      } catch (e: IOException) {
        decodeFailure(e)
      } finally {
        resetCache(probeCache)
      }
      if (sizes.isEmpty()) throw IOException("xz 归档没有任何 block，无法并行解码")
      blockSizes = LongArray(sizes.size) { sizes[it] }
      queues = Array(blockSizes.size) { ArrayBlockingQueue<ByteArray>(QUEUE_CHUNKS) }
      finished = Array(blockSizes.size) { AtomicBoolean(false) }
      failures = Array(blockSizes.size) { AtomicReference<Throwable>(null) }
      val workerCount = minOf(threads, blockSizes.size).coerceAtLeast(1)
      pool = Executors.newFixedThreadPool(workerCount) { runnable ->
        Thread(runnable, "dsh-xz-decode").apply { isDaemon = true }
      }
      // If worker submission fails during construction, the caller cannot close this pool.
      try {
        repeat(workerCount) { pool.execute { pump() } }
      } catch (t: Throwable) {
        closed = true
        pool.shutdownNow()
        throw t
      }
    }

    /**
     * worker 主循环：按 [dispatched] 递增顺序认领块，解完再认领下一块。
     *
     * **必须限制超前量**：消费者是严格按块序走的 tar 解析，任何"提前解好"的块只能躺在
     * 自己的队列里占内存。旧实现让 4 个 worker 一路抢到第 34 块，于是 34 个队列各积压
     * [QUEUE_CHUNKS] 片 × [CHUNK_BYTES] = 2 MiB ⇒ 峰值约 68 MiB 纯排队内存，
     * 与「内存上界 = threads × QUEUE_CHUNKS × CHUNK_BYTES」的注释严重不符。
     * 现在每个 worker 只允许跑在消费者前面 [LOOKAHEAD_BLOCKS] 块。
     */
    private fun pump() {
      while (!closed) {
        try {
          // 按真正消费完的 block 释放前瞻额度，不在等待期间反复调度 worker。
          lookahead.acquire()
        } catch (_: InterruptedException) {
          Thread.currentThread().interrupt()
          return
        }
        val index = dispatched.getAndIncrement()
        if (index >= blockSizes.size || closed) return
        decodeBlock(index)
      }
    }

    private fun decodeBlock(index: Int) {
      try {
        val cache = limitedCache()
        try {
          source.open().use { seekable ->
            val stream = SeekableXZInputStream(seekable, XZ_MEMORY_KIB, cache)
            stream.seekToBlock(index)
            var remaining = blockSizes[index]
            val buffer = ByteArray(CHUNK_BYTES)
            while (remaining > 0 && !closed) {
              val want = minOf(CHUNK_BYTES.toLong(), remaining).toInt()
              val read = stream.read(buffer, 0, want)
              if (read < 0) throw java.io.EOFException("truncated XZ block $index")
              if (read == 0) throw IOException("no progress reading XZ block $index")
              remaining -= read
              queues[index].put(buffer.copyOf(read))
            }
          }
        } finally {
          // 块解完就把字典缓冲区交还，不让它留在进程级缓存里跨块累积（#1714）。
          resetCache(cache)
        }
      } catch (t: Throwable) {
        failures[index].set(t)
      } finally {
        finished[index].set(true)
        // 消费者可能已在空队列上等待。满队列无需唤醒，消费者排空后会看到 finished。
        queues[index].offer(END_OF_BLOCK)
      }
    }

    /** 取下一片；null = 整条流结束。块内失败**如实抛出**（由 extractParallel 回落单线程）。 */
    private fun nextChunk(): ByteArray? {
      val waitingSince = nanoTime()
      while (true) {
        ensureExtractionActive()
        if (closed) throw InterruptedIOException("parallel XZ stream closed")
        if (blockIndex >= blockSizes.size) return null
        val queue = queues[blockIndex]
        val done = finished[blockIndex].get()
        failures[blockIndex].get()?.let { decodeFailure(it) }
        val ready = queue.poll()
        if (ready != null && ready !== END_OF_BLOCK) return ready
        if (!done && ready === END_OF_BLOCK) continue
        if (done) {
          blockIndex += 1
          blockIndexRead.set(blockIndex)
          lookahead.release()
          continue
        }
        // 只计消费者真正等下一块数据的时间，不把慢盘写入或正常的队列反压算作超时。
        if (nanoTime() - waitingSince >= IDLE_LIMIT_NANOS) {
          throw IOException("parallel XZ decode stalled at block $blockIndex")
        }
        val piece = try {
          queue.poll(100, TimeUnit.MILLISECONDS)
        } catch (e: InterruptedException) {
          Thread.currentThread().interrupt()
          throw InterruptedIOException("parallel XZ decode interrupted").apply { initCause(e) }
        }
        if (piece != null && piece !== END_OF_BLOCK) return piece
      }
    }

    override fun read(): Int {
      var piece = chunk
      if (piece == null || chunkPos >= piece.size) {
        piece = nextChunk() ?: return -1
        chunk = piece
        chunkPos = 0
      }
      return piece[chunkPos++].toInt() and 0xff
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (len == 0) return 0
      var written = 0
      while (written < len) {
        var piece = chunk
        if (piece == null || chunkPos >= piece.size) {
          piece = nextChunk() ?: break
          chunk = piece
          chunkPos = 0
          continue
        }
        val available = piece.size - chunkPos
        val take = minOf(available, len - written)
        System.arraycopy(piece, chunkPos, b, off + written, take)
        chunkPos += take
        written += take
      }
      return if (written == 0) -1 else written
    }

    override fun available(): Int {
      val piece = chunk ?: return 0
      return piece.size - chunkPos
    }

    override fun close() {
      closed = true
      pool.shutdownNow()
      try {
        pool.awaitTermination(2, TimeUnit.SECONDS)
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
      }
    }
  }

  private val RUNTIME_FILES_PKG_REGEX = Regex("^/data/(?:user/[0-9]+|data)/([^/]+)/files/?$")

  /**
   * 把快照归档内烧死的**本包**绝对软链目标（`/data/data/<pkg>/files/...` 或
   * `/data/user/<N>/<pkg>/files/...`）重定位为当前用户的 [runtimeCanon]（issue #1895）。
   *
   * 仅当 [runtimeCanon] 符合 Android 应用私有 `files` 目录形态且 [linkName] 命中同一个包名时才改写；
   * 其它包名（如 `com.termux`）、相对链及任何非本包绝对路径一律原样返回，交由下游
   * [isLinkTargetAllowed] 严格拦截（重定位后再校验，防止 `/files/../../../../etc/passwd` 逃逸）。
   */
  internal fun relocateBakedLinkTarget(linkName: String, runtimeCanon: String): String {
    if (!linkName.startsWith("/")) return linkName
    val runtimeNorm = runtimeCanon.replace('\\', '/').trimEnd('/')
    val pkg = RUNTIME_FILES_PKG_REGEX.matchEntire(runtimeNorm)?.groupValues?.get(1) ?: return linkName
    val bakedRegex = Regex("^/data/(?:user/[0-9]+|data)/" + Regex.escape(pkg) + "/files(?=/|$)")
    val match = bakedRegex.find(linkName) ?: return linkName
    return runtimeNorm + linkName.substring(match.range.last + 1)
  }

  /**
   * Symlink target policy (sandbox boundary for archives fetched over plain HTTP).
   *
   * A relative target must resolve inside [destCanon] (the extraction root). An
   * absolute target is accepted only inside [runtimeCanon] — the app's live runtime
   * root — because the bundled snapshot ships absolute applet links
   * (`files/usr/libexec/busybox/vi`) that must survive staging and resolve after the
   * atomic swap. Termux residue (`/data/data/com.termux/...`) and escaping targets
   * stay rejected.
   */
  internal fun isLinkTargetAllowed(
    linkName: String,
    linkParent: File?,
    destCanon: String,
    runtimeCanon: String,
  ): Boolean {
    val linkPath = try {
      java.nio.file.Paths.get(linkName)
    } catch (_: Exception) {
      return false
    }
    val resolved = if (linkPath.isAbsolute) linkPath else java.io.File(linkParent, linkName).toPath()
    val linkCanon = try {
      resolved.normalize().toFile().canonicalPath
    } catch (_: Exception) {
      return false
    }
    val insideDest = linkCanon == destCanon || linkCanon.startsWith(destCanon + File.separator)
    val insideRuntime = linkCanon == runtimeCanon || linkCanon.startsWith(runtimeCanon + File.separator)
    return insideDest || insideRuntime
  }

  /** 解析 tar 条目到解压根内目标：拒绝绝对路径、../ 越界；返回 null 表示应跳过该条目。 */
  private fun resolveEntry(dest: File, destCanon: String, entry: TarArchiveEntry): File? {
    val name = entry.name.replace('\\', '/').trimStart('/')
    if (name.isEmpty() || name.contains("..")) return null
    val target = File(dest, name)
    return try {
      // canonicalPath 解析存在的父目录段；目标本身尚未创建时用父目录判定。
      val parentCanon = (target.parentFile?.canonicalPath ?: destCanon)
      if (parentCanon.startsWith(destCanon + File.separator) || parentCanon == destCanon) target else null
    } catch (_: Exception) {
      null
    }
  }
}
