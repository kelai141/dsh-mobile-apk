package com.dsharnessmobile.shell

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.nio.file.Files
import java.security.MessageDigest

/**
 * 决策耐久队列（0.14.0-preview §6.3.1 / NT-14、NT-17）：
 * 通知栏动作**先落盘再投递**，失败可见、指数退避 <=60s、requestId LRU 去重。
 *
 * 为什么必须先落盘：动作接收器（NotifyActionReceiver）的 onReceive 预算只有 10s（超时 ANR，
 * goAsync 不延长），而引擎可能未就绪 / 正好在重启。落盘后由重试器补投，进程被杀也不丢决策。
 *
 * 幂等三层（§5.4.3）：
 *  ① 本地 requestId LRU（同一次点击重复触发只投一次）；
 *  ② 每条请求发出前先持久化 POSTING，未拿到明确回执转为 UNCONFIRMED，避免依赖网关去重。
 *  ③ 通知侧 pending -> submitted -> settled 状态机（NotifyBridge 收 cancel 帧落 settled）。
 *
 * 落盘格式：files/notify-decisions.ndjson，逐行 JSON 追加；状态变更也追加一行（同 requestId
 * 后写覆盖前写），load 时折叠；文件超限时压缩为「未完成项」。
 */
object NotifyDecisionQueue {

  const val TAG = "dsh-notify"
  const val FILE_NAME = "notify-decisions.ndjson"
  const val COMPACT_BYTES = 256 * 1024

  /** 退避上限 60s（NT-17 的「<=60 s 内送达」判据来源：退避阶梯本身封顶 60s）。 */
  const val MAX_BACKOFF_MS = 60_000L
  const val BASE_BACKOFF_MS = 2_000L
  const val MAX_ATTEMPTS = 6

  /**
   * NOT_READY（引擎/应答流尚未就绪）的**墙钟预算**：从决策入队时刻（ts）起算，到期转 FAILED
   * 并落到可见的「提交失败，点击重试」。独立于 HTTP 失败的 MAX_ATTEMPTS 计数。
   *
   * 为什么是 5 分钟而不是 60s：**引擎冷启动实测可超过 60s**——NT-17A 设备实测在
   * [ENGINE_COLD_START_OBSERVED_MS]（约 110s）内应答流一直 ready=false，期间决策必须保持
   * 等待而不是被判失败。预算必须显著大于实测冷启动上限（单测用断言锁死这条关系）。
   */
  const val NOT_READY_BUDGET_MS = 5 * 60 * 1000L

  /** 设备实测的引擎冷启动/网关就绪上限（NT-17A，2026-09-13：ready=false 持续约 110s）。 */
  const val ENGINE_COLD_START_OBSERVED_MS = 110_000L

  /** NOT_READY 的处置（纯函数单测用）。 */
  enum class WaitAction { RETRY, FAIL }

  /** 纯函数：按入队时刻与当前时刻判 NOT_READY 是继续等待还是判失败。 */
  fun notReadyAction(ts: Long, now: Long): WaitAction =
    if (now - ts >= NOT_READY_BUDGET_MS) WaitAction.FAIL else WaitAction.RETRY

  /**
   * 触发点重评计划（纯函数）：进程重启后滞留的 pending 决策在**下一个触发点**必须按预算重新判定。
   *
   * 背景（2026-09-13 设备实测的真缺陷）：预算评估只发生在 flush 里，而 flush 只由「重试定时器 /
   * ready / 动作广播」触发——**进程死亡会带走重试定时器**；若此后引擎/应答流一直不就绪，就没有任何
   * flush 触发点，预算永远不会被评估 ⇒ 决策永久滞留 pending，既不补投也不出现「提交失败，点击重试」。
   * 所以任何启动/装载触发点都要调 [ensureScheduled]（用本函数决定要不要立刻重评与续排重试）。
   */
  data class ResumePlan(val expired: List<String>, val waiting: List<String>)

  fun resumePlan(decisions: List<Decision>, now: Long): ResumePlan {
    val expired = ArrayList<String>()
    val waiting = ArrayList<String>()
    for (d in decisions) {
      if (d.state != State.PENDING.wire && d.state != State.FAILED.wire) continue
      if (notReadyAction(d.ts, now) == WaitAction.FAIL) expired.add(d.requestId) else waiting.add(d.requestId)
    }
    return ResumePlan(expired, waiting)
  }

  enum class State(val wire: String) {
    PENDING("pending"),
    SUBMITTED("submitted"),
    SETTLED("settled"),
    FAILED("failed"),
    POSTING("posting"),
    UNCONFIRMED("unconfirmed"),
    EXPIRED("expired");
    companion object {
      fun of(wire: String): State = values().firstOrNull { it.wire == wire } ?: PENDING
    }
  }

  /** 一条待投递决策。[outcomeJson] 是 $events/result 的 outcome 对象序列化结果。 */
  data class Decision(
    val requestId: String,
    val eventId: String,
    val kind: String,
    val outcomeJson: String,
    val ts: Long,
    val state: String = State.PENDING.wire,
    val attempts: Int = 0,
    /** NOT_READY（未就绪）等待的独立计数：与 [attempts]（HTTP 失败计数）分开，退避互不污染。 */
    val waitAttempts: Int = 0,
  )

  // ── 纯逻辑（JVM 单测）──────────────────────────────────────────────────

  /** requestId = sha1(eventId|kind|outcome) 前 16 位十六进制（同决策恒同 ID -> LRU 语义成立）。 */
  fun requestIdFor(eventId: String, kind: String, outcomeJson: String): String {
    val digest = MessageDigest.getInstance("SHA-1")
      .digest((eventId + "|" + kind + "|" + outcomeJson).toByteArray(Charsets.UTF_8))
    val sb = StringBuilder()
    for (b in digest) {
      sb.append(String.format(java.util.Locale.US, "%02x", b))
      if (sb.length >= 16) break
    }
    return sb.toString().take(16)
  }

  /** 指数退避：2s -> 4s -> ... 封顶 60s（attempt 从 0 计）。 */
  fun retryDelayMs(attempt: Int): Long {
    val n = attempt.coerceIn(0, 8)
    return (BASE_BACKOFF_MS shl n).coerceAtMost(MAX_BACKOFF_MS)
  }

  fun serialize(d: Decision): String = JSONObject()
    .put("requestId", d.requestId)
    .put("eventId", d.eventId)
    .put("kind", d.kind)
    .put("outcome", d.outcomeJson)
    .put("ts", d.ts)
    .put("state", d.state)
    .put("attempts", d.attempts)
    .put("waitAttempts", d.waitAttempts)
    .toString()

  fun parse(line: String): Decision? {
    val j = try {
      val tokens = org.json.JSONTokener(line)
      val value = tokens.nextValue() as? JSONObject ?: return null
      if (tokens.nextClean() != '\u0000') return null
      value
    } catch (_: Exception) { return null }
    for (key in listOf("requestId", "eventId", "kind", "outcome", "state")) {
      if ((j.opt(key) as? String).isNullOrBlank()) return null
    }
    if (j.opt("ts") !is Number || j.opt("attempts") !is Number ||
      (j.has("waitAttempts") && j.opt("waitAttempts") !is Number)) return null
    val id = j.getString("requestId")
    return Decision(
      requestId = id,
      eventId = j.optString("eventId", ""),
      kind = j.optString("kind", ""),
      outcomeJson = j.optString("outcome", "{}"),
      ts = j.optLong("ts", 0L),
      state = j.optString("state", State.PENDING.wire),
      attempts = j.optInt("attempts", 0),
      waitAttempts = j.optInt("waitAttempts", 0),
    )
  }

  /** 逐行折叠：同 requestId 后写覆盖前写（append-only 状态机的读侧）。 */
  fun fold(lines: List<String>): List<Decision> {
    val byId = LinkedHashMap<String, Decision>()
    for (line in lines) {
      val t = line.trim()
      if (t.isEmpty()) continue
      val d = parse(t) ?: continue
      byId[d.requestId] = d
    }
    return byId.values.toList()
  }

  /** 去重 LRU（同 requestId 只接受一次）。 */
  class Lru(private val capacity: Int = 64) {
    private val seen = LinkedHashSet<String>()

    @Synchronized
    fun accept(requestId: String): Boolean {
      if (seen.contains(requestId)) return false
      seen.add(requestId)
      while (seen.size > capacity) {
        val it = seen.iterator()
        it.next()
        it.remove()
      }
      return true
    }

    @Synchronized
    fun contains(requestId: String): Boolean = seen.contains(requestId)

    @Synchronized
    fun clear() {
      seen.clear()
    }
  }

  private val lru = Lru()

  // ── 落盘 ────────────────────────────────────────────────────────────────

  fun file(context: Context): File = File(context.filesDir, FILE_NAME)

  internal enum class Admission { QUEUED, DUPLICATE, UNAVAILABLE }

  /** Empty, unreadable and corrupt journals have different publication rights. */
  internal sealed class Journal {
    class Records(val items: List<Decision>) : Journal()
    object Unreadable : Journal()
    object Corrupt : Journal()
  }

  @Synchronized
  internal fun readJournal(f: File): Journal {
    if (Files.notExists(f.toPath())) return Journal.Records(emptyList())
    val entries = LinkedHashMap<String, Decision>()
    try {
      Files.newBufferedReader(f.toPath(), Charsets.UTF_8).useLines { lines ->
        for (line in lines) {
          if (line.isBlank()) continue
          val d = parse(line) ?: return Journal.Corrupt
          if (d.attempts < 0 || d.waitAttempts < 0 || d.ts < 0 ||
            State.values().none { it.wire == d.state } || runCatching { JSONObject(d.outcomeJson) }.isFailure
          ) return Journal.Corrupt
          entries[d.requestId] = d
        }
      }
    } catch (_: Exception) {
      return Journal.Unreadable
    }
    return Journal.Records(entries.values.toList())
  }

  // Only repair an incomplete final object after a fully validated, non-empty prefix.
  // Keep the exact bytes in private storage. Complete malformed rows stay blocked.
  private fun recoverTornTail(f: File): Journal.Records? {
    if (!f.isFile || f.length() !in 2L..(COMPACT_BYTES * 16L)) return null
    return try {
      val bytes = f.readBytes()
      val cut = bytes.lastIndexOf('\n'.code.toByte()) + 1
      if (cut == 0 || cut >= bytes.size) return null
      val last = String(bytes, cut, bytes.size - cut, Charsets.UTF_8).trim()
      if (!last.startsWith("{") || last.endsWith("}") || runCatching { org.json.JSONTokener(last).nextValue() }.isSuccess) return null
      var valid: Journal.Records? = null
      AtomicFileReplace.writeBytes(f, bytes.copyOf(cut)) { tmp, target ->
        val prefix = readJournal(tmp) as? Journal.Records ?: return@writeBytes false
        if (prefix.items.isEmpty() || !bytes.contentEquals(target.readBytes())) return@writeBytes false
        val backup = File(target.parentFile, target.name + ".torn-" + java.util.UUID.randomUUID())
        AtomicFileReplace.writeBytes(backup, bytes)
        valid = prefix
        AtomicFileReplace.publish(tmp, target)
      }
      LogCollector.log(TAG, "decision journal recovered with torn tail archived")
      valid
    } catch (_: Exception) { null }
  }

  // 已知未发送或已收到成功回执时，先补写确切结果，再允许恢复逻辑解释 POSTING。
  // 只有进程中断、确实只剩 POSTING 时才无法推断网关结果。
  private val unsaved = mutableMapOf<String, Decision>()

  @Synchronized
  private fun records(context: Context, repair: Boolean = false): List<Decision>? {
    val f = file(context)
    val journal = readJournal(f)
    val rows = (journal as? Journal.Records) ?: if (repair) recoverTornTail(f) else null
    if (rows != null) {
      if (unsaved.isEmpty()) return rows.items
      val items = rows.items.toMutableList()
      for ((key, next) in unsaved.toMap()) {
        val index = items.indexOfFirst { it.requestId == key }
        if (index >= 0 && items[index].state == State.POSTING.wire) {
          if (!mark(context, next, State.of(next.state))) return null
          items[index] = next
        }
        unsaved.remove(key)
      }
      return items
    }
    LogCollector.log(TAG, "decision journal unavailable: " + journal.javaClass.simpleName)
    return null
  }

  /** Under the journal monitor. A failed append must not poison a retry with a torn trailing line. */
  private fun appendRecord(f: File, decision: Decision) {
    val bytes = (serialize(decision) + "\n").toByteArray(Charsets.UTF_8)
    RandomAccessFile(f, "rw").use { out ->
      val start = out.length()
      try {
        if (start > 0) {
          out.seek(start - 1)
          if (out.read() != '\n'.code) out.write('\n'.code)
        }
        out.write(bytes)
        out.fd.sync()
      } catch (failure: Throwable) {
        runCatching { out.setLength(start); out.fd.sync() }
        throw failure
      }
    }
  }

  fun enqueue(context: Context, decision: Decision): Boolean = admit(context, decision) == Admission.QUEUED

  @Synchronized
  internal fun admit(context: Context, decision: Decision): Admission {
    if (lru.contains(decision.requestId)) return Admission.DUPLICATE
    val current = records(context, repair = true) ?: return Admission.UNAVAILABLE
    if (current.any { it.requestId == decision.requestId }) return Admission.DUPLICATE
    val f = file(context)
    try {
      appendRecord(f, decision)
    } catch (t: Throwable) {
      LogCollector.log(TAG, "decision enqueue failed: " + t.javaClass.simpleName)
      return Admission.UNAVAILABLE
    }
    lru.accept(decision.requestId)
    if (f.length() > COMPACT_BYTES) compact(context)
    return Admission.QUEUED
  }

  fun load(context: Context): List<Decision> = records(context).orEmpty()

  @Synchronized
  fun mark(
    context: Context,
    decision: Decision,
    state: State,
    attempts: Int = decision.attempts,
    waitAttempts: Int = decision.waitAttempts,
  ): Boolean {
    return try {
      appendRecord(file(context), decision.copy(state = state.wire, attempts = attempts, waitAttempts = waitAttempts))
      true
    } catch (t: Throwable) {
      LogCollector.log(TAG, "decision mark failed: " + t.javaClass.simpleName)
      false
    }
  }

  internal fun markUnsent(context: Context, d: Decision, state: State, attempts: Int, waits: Int): Boolean {
    require(state == State.PENDING || state == State.FAILED)
    return persistPostResult(context, d.copy(state = state.wire, attempts = attempts, waitAttempts = waits))
  }

  @Synchronized
  private fun persistPostResult(context: Context, next: Decision): Boolean {
    if (mark(context, next, State.of(next.state))) return true
    unsaved[next.requestId] = next
    return false
  }

  private fun reportUnsent(context: Context, d: Decision) {
    scheduleRetry(context, 1)
    NotifyCenter.postDeliveryFailure(context, d.kind, d.eventId,
      UiText.t(context, "应答未送达", "Reply not delivered"),
      UiText.t(context, "无法保存重试进度，请检查可用空间后重试。", "Could not save retry progress. Check storage and retry."),
      retryable = true, detail = answerSummary(d))
  }

  private val posting = mutableSetOf<String>()

  /** Refuse stale snapshots. HTTP runs only after releasing the journal monitor. */
  @Synchronized
  internal fun claim(context: Context, decision: Decision): Boolean {
    if (decision.state != State.PENDING.wire && decision.state != State.FAILED.wire) return false
    if (decision.requestId in posting) return false
    val current = records(context) ?: return false
    if (current.none { it == decision }) return false
    // If the process exits during POST, no other observer may infer that the request remained unsent.
    if (!mark(context, decision, State.POSTING)) return false
    posting.add(decision.requestId)
    return true
  }

  @Synchronized
  internal fun releaseClaim(requestId: String) {
    posting.remove(requestId)
  }

  /** 进程中断后无法推断网关是否已经受理。保留原答复，只向用户提示核对。 */
  @Synchronized
  internal fun recoverInterrupted(context: Context): List<Decision> {
    val abandoned = records(context, repair = true)?.filter {
      it.state == State.POSTING.wire && it.requestId !in posting
    }.orEmpty()
    for (item in abandoned) mark(context, item, State.UNCONFIRMED)
    return abandoned
  }

  private fun reportUnconfirmed(context: Context, d: Decision) {
    NotifyCenter.postDeliveryFailure(
      context, d.kind, d.eventId,
      UiText.t(context, "未确认应答", "Reply not confirmed"),
      UiText.t(context, "请回到会话核对应答，应用不会自动重发。", "Check the reply in the conversation. It will not be sent again automatically."),
      retryable = false,
      detail = answerSummary(d),
    )
  }

  /**
   * 压缩：只保留未完成项（唯一临时名 + fsync + 原子替换，见 [AtomicFileReplace]）。
   *
   * @param publish 发布实现（默认 [AtomicFileReplace.publish]）；只有 JVM 单测注入失败实现，
   *   用来证明「发布失败不改写决策文件」（#1057）。
   */
  @Synchronized
  fun compact(
    context: Context,
    publish: (File, File) -> Boolean = AtomicFileReplace::publish,
  ) {
    try {
      val f = file(context)
      val live = records(context) ?: return
      val keep = live.filter { it.state == State.PENDING.wire || it.state == State.FAILED.wire || it.state == State.POSTING.wire || it.state == State.UNCONFIRMED.wire }
      // #1057：旧的固定名 tmp + 「publish 失败就 f.writeText(...)」直写回退必须去掉——
      // 直写不是原子替换，崩溃窗口内的半写行会被 fold 的 parse 跳过，用户作答静默丢失。
      // 发布失败会抛 IOException，由下面的 catch 记账（旧实现会「静默降级成直写并当成成功」）。
      AtomicFileReplace.writeText(f, keep.joinToString("") { serialize(it) + "\n" }, publish)
      LogCollector.log(TAG, "decision file compacted, kept=" + keep.size)
    } catch (t: Throwable) {
      LogCollector.log(TAG, "decision compact failed: " + t.message)
    }
  }

  // ── 投递 ────────────────────────────────────────────────────────────────

  /** 投递结果（NT-17 的三种可见终局）。 */
  enum class Flush { DELIVERED, WAITING, FAILED, EMPTY }

  /** 主线程 Handler 惰性创建（JVM 单测不碰 Looper）。 */
  private val handler: Handler by lazy { Handler(Looper.getMainLooper()) }

  @Volatile
  private var scheduled = false

  /**
   * NOT_READY（应答流/引擎未就绪）的统一处置：预算内 -> 独立计数 + 指数退避重排；
   * 超出墙钟预算 -> FAILED + 可见「提交失败，点击重试」。
   *
   * @return true = 已判失败（否则仍在等待）
   */
  private fun handleNotReady(context: Context, d: Decision, now: Long, claimed: Boolean = false): Boolean {
    val expired = notReadyAction(d.ts, now) == WaitAction.FAIL
    val recorded = synchronized(this) {
      // A later ready callback may already have claimed or submitted this exact record.
      if (!claimed && records(context)?.contains(d) != true) return false
      val state = if (expired) State.FAILED else State.PENDING
      val waits = if (expired) d.waitAttempts else d.waitAttempts + 1
      if (claimed) markUnsent(context, d, state, d.attempts, waits)
      else mark(context, d, state, d.attempts, waits)
    }
    if (!recorded) {
      if (claimed) reportUnsent(context, d) else scheduleRetry(context, 1)
      return true
    }
    return when (notReadyAction(d.ts, now)) {
      WaitAction.FAIL -> {
        NotifyCenter.postDeliveryFailure(
          context, d.kind, d.eventId,
          "提交失败", "引擎长时间没有就绪，你的作答还没送达——可以点「重试」，也可以回应用里重新作答",
          retryable = true,
          detail = answerSummary(d),
        )
        LogCollector.log(
          TAG,
          "decision NOT_READY budget exhausted (" + NOT_READY_BUDGET_MS + "ms): " + d.requestId,
        )
        true
      }
      WaitAction.RETRY -> {
        val w = d.waitAttempts + 1
        scheduleRetry(context, w)
        LogCollector.log(TAG, "decision waiting (waitAttempts=" + w + "): " + d.requestId)
        false
      }
    }
  }

  /**
   * 尝试投递全部未完成决策（在**后台线程**调用）。
   * - 引擎/应答流未就绪 -> 独立退避等待，**超墙钟预算才** FAILED（引擎冷启动可 >60s）；
   * - 回执不明或业务拒绝 -> 提示用户核对，不重发；发送前连接失败 -> 既有 MAX_ATTEMPTS 退避，耗尽 -> FAILED（通知改「提交失败，点击重试」）。
   */
  fun flush(context: Context): Flush = flush(
    context,
    ready = NotifyBridge::isReady,
    post = { d -> NotifyBridge.postResult(d.eventId, JSONObject(d.outcomeJson)) },
    settle = { d ->
      NotifyBridge.markSubmitted(d.eventId)
      // DEF-NOTIFY-03：网关只给其它持有者发 cancel，成功后必须立即本地结算。
      NotifyBridge.markSettled(context, d.eventId, d.kind)
    },
    retrySubmitted = { scheduleSubmittedRetry(context.applicationContext, 0) },
  )

  internal fun flush(
    context: Context,
    ready: () -> Boolean,
    post: (Decision) -> NotifyBridge.PostStatus,
    settle: (Decision) -> Unit,
    retrySubmitted: () -> Unit,
  ): Flush {
    val snapshot = records(context, repair = true) ?: run {
      scheduleRetry(context, MAX_ATTEMPTS)
      return Flush.WAITING
    }
    val pending = snapshot.filter { it.state == State.PENDING.wire || it.state == State.FAILED.wire }
    if (pending.isEmpty()) return Flush.EMPTY
    val now = System.currentTimeMillis()
    if (!ready()) {
      var failed = false
      for (d in pending) if (handleNotReady(context, d, now)) failed = true
      LogCollector.log(TAG, "decision flush waiting (bridge not ready): " + pending.size + " pending")
      return if (failed) Flush.FAILED else Flush.WAITING
    }
    var anyFailed = false
    for (d in pending) {
      if (!claim(context, d)) {
        // A duplicate trigger is harmless. Retry only a record that is still pending after a disk failure.
        val journal = records(context)
        if (journal == null || d in journal) scheduleRetry(context, 1)
        continue
      }
      try {
        val status = try {
          post(d)
        } catch (_: Exception) {
          NotifyBridge.PostStatus.UNCONFIRMED
        }
        when (status) {
          NotifyBridge.PostStatus.OK -> {
            if (!persistPostResult(context, d.copy(state = State.SUBMITTED.wire))) retrySubmitted()
            settle(d)
            LogCollector.log(TAG, "decision delivered: " + d.requestId)
          }
          NotifyBridge.PostStatus.NOT_READY -> {
            // 同一套预算/退避（独立计数）；到期转 FAILED 并可见
            if (handleNotReady(context, d, System.currentTimeMillis(), claimed = true)) anyFailed = true
            return if (anyFailed) Flush.FAILED else Flush.WAITING
          }
          NotifyBridge.PostStatus.STALE -> {
            // 引擎重启导致 eventId 不在交付表：撤通知 + 明确提示，不重试、不静默
            markExpired(context, d)
            anyFailed = true
          }
          NotifyBridge.PostStatus.UNCONFIRMED -> {
            mark(context, d, State.UNCONFIRMED)
            reportUnconfirmed(context, d)
            anyFailed = true
          }
          NotifyBridge.PostStatus.FAILED -> {
            val attempts = d.attempts + 1
            val exhausted = attempts >= MAX_ATTEMPTS
            if (!markUnsent(context, d, if (exhausted) State.FAILED else State.PENDING, attempts, d.waitAttempts)) {
              reportUnsent(context, d)
              anyFailed = true
            } else if (exhausted) {
              NotifyCenter.postDeliveryFailure(
                context, d.kind, d.eventId,
                "提交失败", "你的作答没能送达引擎（已重试 " + attempts + " 次）——可以点「重试」，也可以回应用里重新作答",
                retryable = true,
                detail = answerSummary(d),
              )
              anyFailed = true
              LogCollector.log(TAG, "decision failed after " + attempts + " attempts: " + d.requestId)
            } else {
              scheduleRetry(context, attempts)
              LogCollector.log(TAG, "decision retry scheduled attempt=" + attempts + " id=" + d.requestId)
            }
          }
        }
      } finally {
        releaseClaim(d.requestId)
      }
    }
    return if (anyFailed) Flush.FAILED else Flush.DELIVERED
  }

  /**
   * 明确失效（引擎重启导致 eventId 不在交付表里）：撤通知 + 提示，不静默。
   *
   * S3-11：这条提示**不得**带「重试」按钮——决策已被标成 EXPIRED，而 `flush` 只取
   * PENDING/FAILED，点重试不会有任何事发生（旧实现无条件加重试动作，是个死按钮）。
   * 引擎侧的请求已经没了，重试的正确做法是回应用重新发起，所以这里只说清后果 + 点击打开应用。
   */
  fun markExpired(context: Context, decision: Decision) {
    mark(context, decision, State.EXPIRED)
    NotifyCenter.postDeliveryFailure(
      context, decision.kind, decision.eventId,
      "该请求已失效", "引擎已重启，这条请求已经不在等待队列里了——重试没有意义，请回到应用重新发起",
      retryable = false,
      detail = answerSummary(decision),
    )
  }

  /**
   * 把决策里的 answer 摘要成人话一行（供失败通知带上上下文；S3-12）。
   *
   * outcome 的形态随 kind 而异（选项标签 / 自由文本 / 审批决定），这里只取一条**可读**字段，
   * 取不到就给空串（调用方据此不显示「你所提交的内容」那一行，不编造）。
   * @param decision - 决策记录（`outcomeJson` 是 `$events/result` 的 outcome 对象）。
   * @returns 可读摘要（已截断）；无法解析时为空串。
   */
  internal fun answerSummary(decision: Decision): String {
    val o = try { JSONObject(decision.outcomeJson) } catch (_: Exception) { return "" }
    // 线上真实形状（NotifyActionReceiver.outcomeFor）：
    //   审批 -> {"kind":"result","value":"allowed-once"}
    //   选答/回复 -> {"kind":"result","value":{"answers":[{"id":..,"selected":[..],"custom":..}]}}
    // 旧实现只取 o.optString("value")：对**对象**形态 optString 会返回它的 JSON 文本，于是失败通知里
    // 出现「你所提交的内容：{"answers":[{"id":"q1",…}]}」——用户看不懂的原始 JSON（N5）。
    val raw = when (val value = o.opt("value")) {
      is JSONObject -> answersSummary(value)
      is String -> value
      is JSONArray -> joinJsonArray(value)
      else -> flatSummary(o)
    }
    return raw.trim().replace(Regex("\\s+"), " ")
  }

  /** {"answers":[{"id","selected":[…],"custom"}]} -> 人话一行；取不到给空串（不编造）。 */
  private fun answersSummary(value: JSONObject): String {
    val answers = value.optJSONArray("answers") ?: return ""
    val parts = ArrayList<String>(answers.length())
    for (i in 0 until answers.length()) {
      val a = answers.optJSONObject(i) ?: continue
      val custom = a.optString("custom").trim()
      val selected = a.optJSONArray("selected")?.let { joinJsonArray(it) }?.trim().orEmpty()
      val text = when {
        custom.isNotEmpty() && selected.isNotEmpty() -> custom + "（" + selected + "）"
        custom.isNotEmpty() -> custom
        else -> selected
      }
      if (text.isNotEmpty()) parts.add(text)
    }
    return parts.joinToString("；")
  }

  /** 数组项可能是字符串，也可能是 {label}/{text} 对象（选项对象形态）。 */
  private fun joinJsonArray(arr: JSONArray): String {
    val parts = ArrayList<String>(arr.length())
    for (i in 0 until arr.length()) {
      when (val v = arr.opt(i)) {
        is String -> if (v.isNotBlank()) parts.add(v.trim())
        is JSONObject -> {
          val label = v.optString("label").ifBlank { v.optString("text") }
          if (label.isNotBlank()) parts.add(label.trim())
        }
        null -> Unit
        else -> parts.add(v.toString())
      }
    }
    return parts.joinToString("、")
  }

  /** 老存档/第三方写法的扁平形态（label/text/option/outcome/type）。 */
  private fun flatSummary(o: JSONObject): String = when {
    o.optString("label").isNotBlank() -> o.optString("label")
    o.optString("text").isNotBlank() -> o.optString("text")
    o.optString("option").isNotBlank() -> o.optString("option")
    o.optString("outcome").isNotBlank() -> o.optString("outcome")
    else -> o.optString("type")
  }

  private var submittedRetryScheduled = false

  /** 只补写本地回执，不触发 flush，也不重新结算或投递队列中的其它请求。 */
  @Synchronized
  internal fun retrySubmittedWrites(context: Context): Boolean {
    if (unsaved.values.none { it.state == State.SUBMITTED.wire }) return true
    return records(context, repair = true) != null
  }

  @Synchronized
  private fun scheduleSubmittedRetry(app: Context, attempt: Int) {
    if (submittedRetryScheduled) return
    submittedRetryScheduled = try {
      handler.postDelayed({
        Thread {
          synchronized(this) {
            submittedRetryScheduled = false
            if (!retrySubmittedWrites(app)) scheduleSubmittedRetry(app, attempt + 1)
          }
        }.apply { name = "notify-receipt"; isDaemon = true }.start()
      }, retryDelayMs(attempt))
    } catch (t: Throwable) {
      LogCollector.log(TAG, "receipt retry scheduling failed: " + t.javaClass.simpleName)
      false
    }
  }

  /** 指数退避重试（<=60s）；同一时刻只排一个。 */
  @Synchronized
  fun scheduleRetry(context: Context, attempt: Int) {
    if (scheduled) return
    val delay = retryDelayMs(attempt)
    scheduled = true
    try {
      if (!handler.postDelayed({
        scheduled = false
        Thread { flush(context.applicationContext) }.apply { isDaemon = true }.start()
      }, delay)) scheduled = false
    } catch (t: Throwable) {
      scheduled = false
      LogCollector.log(TAG, "retry scheduling failed: " + t.message)
    }
    LogCollector.log(TAG, "decision retry in " + delay + "ms (attempt=" + attempt + ")")
  }

  /**
   * 触发点自愈（真缺陷修复，2026-09-13）：任何启动/装载路径都要重新评估滞留决策的预算并续排重试。
   *
   * 为什么必须后台线程：调用点在 EngineService.onCreate / 动作接收器（主线程），而 flush 里有
   * 文件 IO 与（可能就绪时的）同步 HTTP POST —— 主线程会 ANR / NetworkOnMainThread。
   */
  fun ensureScheduled(context: Context) {
    val app = context.applicationContext
    val t = Thread {
      try {
        for (interrupted in recoverInterrupted(app)) reportUnconfirmed(app, interrupted)
        val initial = records(app) ?: run {
          scheduleRetry(app, MAX_ATTEMPTS)
          return@Thread
        }
        val plan = resumePlan(initial, System.currentTimeMillis())
        if (plan.expired.isEmpty() && plan.waiting.isEmpty()) return@Thread
        LogCollector.log(TAG, "resume trigger: expired=" + plan.expired.size + " waiting=" + plan.waiting.size)
        // flush 把到期的转 FAILED（含可见「提交失败，点击重试」）、未到期的续排退避
        flush(app)
        val pending = load(app).filter { it.state == State.PENDING.wire || it.state == State.FAILED.wire }
        if (pending.isNotEmpty() && !scheduled) scheduleRetry(app, pending.maxOf { it.waitAttempts })
      } catch (t2: Throwable) {
        LogCollector.log(TAG, "resume trigger failed: " + t2.message)
      }
    }
    t.isDaemon = true
    t.name = "notify-resume"
    t.start()
  }

  /**
   * issue #1621：用户点「重试」时，把这条决策**重新入队**（重置墙钟起点、计数归零、状态回 PENDING）。
   *
   * 缺陷现场：重试按钮只做一次 flush()，既不改 ts 也不把状态改回 PENDING。对已经超出
   * NOT_READY_BUDGET_MS 的 FAILED 决策，handleNotReady 立刻再判一次 FAIL —— 一次投递尝试都
   * 没做，却又发一条同样的「提交失败」。用户点了「重试」，看到的是又一条失败：死路。
   *
   * 为什么重置要**全部**做：只改 ts 会让 HTTP 失败计数继续累积（再点一次就撞 MAX_ATTEMPTS）；
   * 只改状态会立刻再超预算。三者一起重置，语义才是「用户重新授权了一次投递」。
   *
   * @param d - 被重试的决策（通常是 FAILED 那条）。
   * @param now - 当前时刻（作为新的墙钟起点）。
   * @returns 重排后的决策（状态 pending、attempts/waitAttempts 归零、ts = now）。
   */
  fun rearm(d: Decision, now: Long): Decision =
    d.copy(state = State.PENDING.wire, ts = now, attempts = 0, waitAttempts = 0)

  /**
   * issue #1621：通知栏「重试」的唯一入口 —— 重新入队（rearm）后再走一次正常投递。
   *
   * 与 flush 的分工：flush 是「队列自己的节奏」，重试是「用户明确要求再试一次」，两者的墙钟
   * 起点不同（后者从点击时刻重新计时）。重试 = 「先 rearm 落盘、再 flush」，预算、退避、可见
   * 失败态全部沿用同一套实现，不产生第二条投递路径。
   *
   * @param eventId - 通知动作携带的事件 id。
   * @returns true = 找到并重排了该决策（false ⇒ 调用方不得假装重试发生过）。
   */
  @Synchronized
  fun retryFailed(context: Context, eventId: String, now: Long = System.currentTimeMillis()): Boolean {
    val target = load(context).firstOrNull {
      it.eventId == eventId && (it.state == State.FAILED.wire || it.state == State.PENDING.wire)
    } ?: return false
    if (!mark(context, rearm(target, now), State.PENDING)) return false
    LogCollector.log(TAG, "decision rearmed by user retry: " + target.requestId)
    return true
  }

  /** 重置（测试 / 停机清理用）。 */
  @Synchronized
  fun reset() {
    lru.clear()
    posting.clear()
    unsaved.clear()
    submittedRetryScheduled = false
    scheduled = false
  }
}
