package com.dsharnessmobile.shell

import android.content.Context

/**
 * 危险命令词法闸 + 控制台执行前确认（纯逻辑，JVM 可测）。
 *
 * ## 解决什么
 *
 * 控制台（ConsoleActivity）是壳自有的一条命令入口：用户敲下回车，命令经
 * `ConsoleBridge.submit` 直写 PTY。删除、搬移、下载落盘这类动作此前**无任何确认**，
 * 手滑一次就可能把工作区里的成果清掉。引擎侧的工具调用已有自己的审批通道
 * （approval/request → 系统通知），但那条通道属于上游引擎，壳侧不动它；本闸只覆盖
 * **壳自有的控制台输入口**，边界在 PR 与 BRIDGE 文档里如实登记。
 *
 * ## 判据设计（与 RepairToolsGuard 同一门派：词法、保守、可测）
 *
 *  1. **引号剥离**：单/双引号内容先移除再判词——`echo 'rm is bad'` 不该触发；
 *     剥离后残留的 `$(` … `)` 与反引号替换段进入第 3 条（命令替换里的 rm 仍要拦）。
 *  2. **段级首词判定**：按换行 / `;` / `&&` / `||` / `|` 切段；跳过段首环境变量赋值
 *     （`FOO=1 rm x` 仍是 rm）与常见包装词（sudo/command/nice/nohup/time/env 等），
 *     对段首词判危险闭集；`xargs` 的参数词是真正的命令，一并判。
 *  3. **替换段回扫**：命令替换（`$(` / 反引号）内部按同一套切段逻辑重判（有界深度），
 *     防 `echo $(rm -rf x)` 这种藏在无害语句里的执行。
 *  4. **递归改权只拦带 -R 的**：chmod/chown 本身是常规操作，只有递归形态才进闭集
 *     （避免把「改一个脚本的可执行位」也拦出弹窗疲劳）。
 *
 * **宁可多问**：判据拿不准时偏向弹窗（多一次点击）而不是放行（不可逆）。
 * 文案双语（zh/en）各一份；**枚举名、reason key、内部码一律不上屏**——上屏的是
 * 用户自己敲的命令词（如 `rm`）与成句解释。
 */
internal object DangerousCommandGuard {

  /** 危险类别（内部枚举；文案映射见 [approvalBody]，枚举名永不上屏）。 */
  enum class Reason {
    /** 删除（rm）。 */
    DELETE,
    /** 搬移/覆盖（mv）。 */
    MOVE,
    /** 网络取回并可能落盘（curl/wget）。 */
    NETWORK_FETCH,
    /** 原始写入（dd）。 */
    RAW_WRITE,
    /** 建文件系统（mkfs*）。 */
    FORMAT,
    /** 递归改权限/属主（chmod -R / chown -R）。 */
    RECURSIVE_PERMS,
    /** 关机/重启族（沙箱外的系统级动作）。 */
    POWER,
    ;
  }

  /** 判定结论。dangerous=false 时 reason/token 为 null。 */
  data class Verdict(val dangerous: Boolean, val reason: Reason?, val token: String?)

  /** 单词危险闭集：段首词命中即拦。 */
  private val SINGLE: Map<String, Reason> = mapOf(
    "rm" to Reason.DELETE,
    "mv" to Reason.MOVE,
    "curl" to Reason.NETWORK_FETCH,
    "wget" to Reason.NETWORK_FETCH,
    "dd" to Reason.RAW_WRITE,
    "shutdown" to Reason.POWER,
    "reboot" to Reason.POWER,
    "poweroff" to Reason.POWER,
    "halt" to Reason.POWER,
  )

  /** 包装词：它们不是命令本体，跳过后继续看下一个词。 */
  private val WRAPPERS: Set<String> = setOf(
    "sudo", "command", "nice", "nohup", "time", "env", "ionice", "setsid", "stdbuf", "timeout",
  )

  /** mkfs 前缀（mkfs / mkfs.ext4 / mkfs.vfat …）。 */
  private const val MKFS_PREFIX = "mkfs"

  /** 替换段重判的深度上限（防嵌套展开失控）。 */
  private const val MAX_SUBST_DEPTH = 2

  /**
   * 唯一判定入口。整段输入（可含多段/多行）里任何一段命中即 dangerous，
   * 返回**第一个**命中（弹窗展示一条就够）。
   */
  fun inspect(command: String): Verdict {
    val text = command.trim()
    if (text.isEmpty()) return Verdict(false, null, null)
    return scanText(text, depth = 0)
  }

  /** 决策面：闸开着且判定危险才需要弹窗（把「开关读哪」留在调用方，纯函数便于测）。 */
  fun shouldPrompt(command: String, guardEnabled: Boolean): Boolean =
    guardEnabled && inspect(command).dangerous

  // ── 扫描实现 ────────────────────────────────────────────────────────────────

  /** 引号剥离后的文本里，命令替换段（$() 与反引号）按同套逻辑重判。 */
  private fun scanText(text: String, depth: Int): Verdict {
    // 1) 引号剥离（保留替换段）。
    val unquoted = stripQuoted(text)
    // 2) 替换段回扫（有界深度；替换段内部同样切段判首词）。
    if (depth < MAX_SUBST_DEPTH) {
      for (span in substitutionSpans(unquoted)) {
        val verdict = scanText(span, depth = depth + 1)
        if (verdict.dangerous) return verdict
      }
    }
    // 3) 段级首词判定。
    for (segment in splitSegments(unquoted)) {
      val verdict = scanSegment(segment)
      if (verdict.dangerous) return verdict
    }
    return Verdict(false, null, null)
  }

  /** 移除单/双引号内容（转义符感知；替换段不剥）。 */
  internal fun stripQuoted(text: String): String {
    val out = StringBuilder(text.length)
    var i = 0
    while (i < text.length) {
      val c = text[i]
      when {
        c == '\\' && i + 1 < text.length -> { i += 2; continue }
        c == '\'' || c == '"' -> {
          val quote = c
          i += 1
          while (i < text.length && text[i] != quote) {
            // 引号内的转义成对跳过，避免 \" 提前收口。
            if (text[i] == '\\' && i + 1 < text.length && text[i + 1] == quote) i += 1
            i += 1
          }
          i += 1 // 收口引号
        }
        else -> { out.append(c); i += 1 }
      }
    }
    return out.toString()
  }

  /** 抽取命令替换段的内文（$() 与反引号；不跨引号边界——调用前已剥引号）。 */
  internal fun substitutionSpans(text: String): List<String> {
    val spans = mutableListOf<String>()
    var i = 0
    while (i < text.length) {
      when {
        text.startsWith("$(", i) -> {
          var depth = 1
          var j = i + 2
          while (j < text.length && depth > 0) {
            when (text[j]) {
              '(' -> depth += 1
              ')' -> depth -= 1
            }
            j += 1
          }
          spans.add(text.substring(i + 2, (j - 1).coerceAtLeast(i + 2)))
          i = j
        }
        text[i] == '`' -> {
          val close = text.indexOf('`', i + 1)
          if (close < 0) break
          spans.add(text.substring(i + 1, close))
          i = close + 1
        }
        else -> i += 1
      }
    }
    return spans
  }

  /** 按换行 / ; / && / || / | 切段（引号已剥，直接切）。 */
  internal fun splitSegments(text: String): List<String> =
    text.split('\n', ';', '|', '&')
      .map { it.trim() }
      .filter { it.isNotEmpty() }

  /** 段级判定：跳过环境变量赋值与包装词，对命令词判闭集；执行器包装段加窗口回扫。 */
  internal fun scanSegment(segment: String): Verdict {
    val raw = segment.split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (raw.isEmpty()) return Verdict(false, null, null)
    var idx = 0
    // 段首环境变量赋值（FOO=1）与包装词交错跳过（`env FOO=1 rm x` 的真命令是 rm）；
    // 有界：赋值/包装合计最多跳 4 个，防全前缀段空转。
    val assignment = Regex("^[A-Za-z_][A-Za-z0-9_]*=.*$")
    var skipped = 0
    while (idx < raw.size && (raw[idx] in WRAPPERS || assignment.matches(raw[idx])) && skipped < 4) {
      idx += 1
      skipped += 1
    }
    if (idx >= raw.size) return Verdict(false, null, null)
    val lead = raw[0]
    val executorLead = lead in WRAPPERS || lead == "xargs" || lead == "watch"
    val cmd = raw[idx]
    // 单词闭集
    val single = SINGLE[cmd]
    if (single != null) return Verdict(true, single, cmd)
    // mkfs 家族（mkfs、mkfs.ext4 …）
    if (cmd == MKFS_PREFIX || cmd.startsWith("$MKFS_PREFIX.")) return Verdict(true, Reason.FORMAT, cmd)
    // 递归改权：chmod/chown 只有带递归旗标才拦（旗标大小写都算——宁可多问）。
    if (cmd == "chmod" || cmd == "chown") {
      if (hasRecursiveFlag(raw)) return Verdict(true, Reason.RECURSIVE_PERMS, cmd)
      return Verdict(false, null, null)
    }
    // 执行器包装/xargs/watch：参数位置上是真命令，窗口回扫（有界 5 词）。
    // 已知误伤形态（如 `sudo echo rm`）按「宁可多问」接受；echo 本身不是包装词，不进回扫。
    if (executorLead) {
      for (k in (idx + 1)..<(idx + 6).coerceAtMost(raw.size)) {
        val arg = raw[k].takeWhile { it != '=' } // env FOO=1 rm 里跳过赋值形态
        val reason = SINGLE[arg]
        if (reason != null) return Verdict(true, reason, arg)
        if (arg == MKFS_PREFIX || arg.startsWith("$MKFS_PREFIX.")) return Verdict(true, Reason.FORMAT, arg)
        if ((arg == "chmod" || arg == "chown") && hasRecursiveFlag(raw)) {
          return Verdict(true, Reason.RECURSIVE_PERMS, arg)
        }
      }
    }
    return Verdict(false, null, null)
  }

  /** 段内是否存在递归旗标（-R / -r / --recursive / 短旗标串内含 R 或 r）。 */
  private fun hasRecursiveFlag(tokens: List<String>): Boolean = tokens.any {
    it == "-R" || it == "-r" || it == "--recursive" ||
      (it.length > 2 && it.startsWith("-") && !it.startsWith("--") && it.drop(1).lowercase().contains('r'))
  }

  // ── 文案（纯函数：JVM 双向断言中英两份都非空；不上屏枚举名/内部码） ────────────

  fun approvalTitle(english: Boolean): String =
    if (english) "Run this command?" else "要执行这条命令吗？"

  /**
   * 弹窗正文：类别一句话 + 命令词。命令词是用户自己敲的词（如 rm），不是内部 key。
   */
  fun approvalBody(reason: Reason, token: String, english: Boolean): String {
    val kind = when (reason) {
      Reason.DELETE -> if (english) "deletes files" else "删除文件"
      Reason.MOVE -> if (english) "moves or overwrites files" else "搬移或覆盖文件"
      Reason.NETWORK_FETCH -> if (english) "fetches something from the network (it can also write files)" else "从网络取回内容（也可能写入文件）"
      Reason.RAW_WRITE -> if (english) "writes raw data to a file or device" else "向文件或设备原始写入"
      Reason.FORMAT -> if (english) "creates a filesystem (destroys existing data)" else "创建文件系统（会破坏已有数据）"
      Reason.RECURSIVE_PERMS -> if (english) "changes permissions or ownership recursively" else "递归修改权限或属主"
      Reason.POWER -> if (english) "stops or restarts the system" else "停止或重启系统"
    }
    return if (english) {
      "This command " + kind + " (\"" + token + "\"), and it cannot be undone here. Run it anyway?"
    } else {
      "这条命令会" + kind + "（命令：" + token + "），在这里执行后无法撤销。仍要执行吗？"
    }
  }

  fun approveLabel(english: Boolean): String = if (english) "Run" else "执行"

  fun denyLabel(english: Boolean): String = if (english) "Cancel" else "取消"

  /** 拒绝后写进终端输出的一行说明（与会话输出同一通道，用户看得到为什么没执行）。 */
  fun denialNotice(english: Boolean): String =
    if (english) "Cancelled: this command needs your approval and was not run."
    else "已取消：这条命令需要确认，未执行。"

  /** 弹窗里命令原文的截断上限（超长命令不至于把弹窗撑爆）。 */
  const val COMMAND_SNIPPET_LIMIT = 240
}

/**
 * 控制台守卫开关的偏好面（薄封装；真源 = SharedPreferences，ST-25 登记
 * scripts/state-registry.json 的 console-dangerous-command-approval 条目）。
 */
internal object ConsoleGuardPrefs {

  const val PREFS = "console_guard"
  const val KEY_ENABLED = "dangerous_command_approval"

  /** 默认开启：确认弹窗是安全默认，不想看的用户显式关。 */
  fun enabled(context: Context): Boolean =
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, true)

  fun setEnabled(context: Context, on: Boolean): Boolean {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .edit().putBoolean(KEY_ENABLED, on).apply()
    return enabled(context)
  }
}
