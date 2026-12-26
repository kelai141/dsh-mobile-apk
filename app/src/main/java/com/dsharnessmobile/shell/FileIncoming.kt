package com.dsharnessmobile.shell

import android.content.Context
import android.content.Intent
import android.net.Uri
import java.io.File
import java.net.URLDecoder

/**
 * 文件直达会话（0.13.0 PRD F5，M3.5）：外部「使用其他应用打开 / 分享」→
 * 路径校验与文件名净化 → 安全拷贝进临时工作区 → 交给引擎侧插件创建空白强制新会话与
 * 未发送的 file attachment 草稿。壳侧不生成 `@路径` user message，也不自动发送。
 *
 * - 只接受 content:// 与 file:// 真实路径；白名单前缀校验；拒绝 ../ 上级跳转
 * - 文件名净化（0.13.8 #177 白名单化）：路径分隔符 `/` `\` 是路径语义 token 一律替换、
 *   `..` 连点折叠（`..%2f` 解码后同样覆盖）、首尾点与空白去除、问号/冒号/竖线/星号/双引号等
 *   非法字符（共享存储实测非法字符集）、百分号解码、255 字节边界（超长截断 + 哈希后缀）、
 *   冲突自动重命名 (1)/(2)…
 * - 归属 fail-closed（0.13.8 #177）：拷贝落点由 safeTarget 做 canonical 归属断言
 *   （写前 + 写后各一次，双侧 canonical 化防 /data/user/0 ↔ /data/data 解析差），
 *   外部字符串拼路径的最终结果无人校验是本缺陷根因——禁止绕过该层
 * - 后台化（0.13.8 #174）：onCreate 前台只做 intent 识别与字符串校验（微秒级）；
 *   TTL 清扫/拷贝/记账/投递全部移交单线程执行器；引擎投递带待发清单与重试
 *   （冷启动 POST 早于引擎 listen 曾静默丢件）
 * - 临时工作区：files/home/.dsh/workspaces/incoming（应用数据目录，原生语义完整）；
 *   纯手动清理（D15 决策：设置页一键清理 + 占用展示）
 * - 生命周期礼仪：onTaskRemoved 时清理本次产生的临时内容（元数据幂等；拷贝进行中让路）
 */
object FileIncoming {

  /** 临时工作区目录（引擎侧以共享目录机制接入的固定路径）。 */
  fun tmpWorkspace(context: Context): File =
    tmpWorkspacePath(context).apply { mkdirs() }

  /**
   * 外部来件（VIEW/SEND）白名单——**只放行外部世界的真实路径**（issue #1353）。
   *
   * 为什么私有目录不在其中：这条入口的调用方是任意已安装应用（MainActivity exported），
   * 而 `file://` 方案下壳侧拿不到调用方身份（Activity 侧才有 getCallingPackage，且 file://
   * 不携带任何读授权）。前缀匹配一旦放行 `/data/data/<pkg>/`，等于「谁都能让 DSH 把私有目录
   * 里的 .credentials.yaml 拷进来件工作区，再随强制新会话交给引擎」——FileProvider 那条出口
   * 特意没映射 home/.dsh，这条入口曾经绕过了它。
   *
   * 壳侧自产来件（拍照等）不走本白名单：它们已经有 `File`，直接进 [processIncomingPath]。
   */
  private val SAFE_PREFIXES = listOf(
    "content://", "file:///storage/emulated/0/", "file:///sdcard/",
  )

  /**
   * 运行期白名单 = 编译期那三条 + **当前用户**的 primary 共享存储根（issue #1234）。
   *
   * 为什么不能只靠 `file:///storage/emulated/0/` 这条常量：多用户设备上 DSH 跑在 user 10 时，
   * 真实共享存储是 `/storage/emulated/10/`，来件的 `file://` 路径不命中 user 0 那条前缀 ⇒
   * 「无法添加外部工作区」。`/sdcard` 在多数 ROM 指向当前用户，但它不是所有 ROM 都成立，
   * 且它解决不了「路径已经被改写成 user 0」的上游问题（见 AndroidBridge.resolvePickedPath）。
   *
   * 私有目录仍然**不在**白名单内（issue #1353 的判据不变）：这里只加共享存储那一面。
   */
  private fun safePrefixes(context: Context): List<String> {
    val current = try {
      android.os.Environment.getExternalStorageDirectory()?.absolutePath
    } catch (_: Throwable) {
      null
    }
    if (current.isNullOrBlank()) return SAFE_PREFIXES
    val extra = "file://" + current.trimEnd('/') + "/"
    return if (SAFE_PREFIXES.contains(extra)) SAFE_PREFIXES else SAFE_PREFIXES + extra
  }

  /**
   * 本应用自己 FileProvider 的 authority（issue #1567）。
   *
   * `AndroidManifest.xml` 里是 `${applicationId}.fileprovider`，applicationId 为
   * `com.dsharnessmobile.shell`；这里用 `context.packageName` 动态拼，避免 build variant 改包名后失配。
   */
  internal fun ownFileProviderAuthority(packageName: String): String = packageName + ".fileprovider"

  /**
   * `content://` 是否可作外部来件接受（issue #1567）。
   *
   * 抽成纯函数是为了能单测：本仓单测 `unitTests.isReturnDefaultValues = true`，`Uri.parse` /
   * `uri.authority` 在 JVM 下恒为 null，直接对 validate 断言拿不到真值（见
   * FileExternalBridgeTest 的同类说明）。判据本身是纯字符串比较，不该因为测试环境而不可测。
   *
   * @param authority 来件 Uri 的 authority（可为 null，表示无 authority 的畸形 Uri）。
   * @param packageName 本应用包名。
   * @returns true 表示可作为外部来件接受。
   */
  internal fun acceptsContentAuthority(authority: String?, packageName: String): Boolean =
    authority != ownFileProviderAuthority(packageName)

  /**
   * 路径校验：仅接受白名单前缀的真实路径，拒绝上级跳转。返回可拷资源 Uri 描述或 null。
   *
   * issue #1567：`content://` **不再无条件放行**。来件入口是 exported 的 MainActivity，调用方是
   * 任意已安装应用；而本应用自己的 FileProvider 映射了 `home/.dsh/workspaces/` 等私有目录
   * （`res/xml/file_paths.xml`）。FileProvider 虽 `exported=false`，但调用方若与本应用同 uid
   * 侧提供的 Uri 属于「本应用自产」语义——外部应用构造 `content://<本包>.fileprovider/...` 时
   * 框架的授权检查与同 uid 情形不同，但**读取侧的权限判定不该建立在「猜对方是谁」上**。
   *
   * 判据取「authority 等于本应用 FileProvider」：那是我们自己的出口，其内容已经在
   * [processIncomingPath] 的调用链里由壳侧掌控，不需要再经这道外部来件门。允许它反而会把
   * 「私有目录里的 .credentials.yaml」变成可被外部 Intent 驱动的拷贝源——正是同文件
   * SAFE_PREFIXES 注释里写明的那个缺陷形态，`file://` 分支挡住了，`content://` 分支曾经绕过。
   *
   * 壳侧自产来件（拍照）不经过本函数：`PhotoCaptureController` 直接调 [processIncomingPath]。
   */
  fun validate(uriString: String, context: Context): Uri? {
    // A content URI's encoded document id is opaque. URLDecoder on the whole URI turns `%2F`
    // into a path separator before DocumentsProvider sees it, so a valid external file can become
    // its parent directory and copy as a zero-byte draft. Uri.parse retains encoded authority/path
    // semantics; `uri.path` below is still decoded for file:// traversal checks.
    val uri = try { Uri.parse(uriString) } catch (_: Exception) { return null }
    if (uri.scheme == null) return null
    val ok = when (uri.scheme) {
      // issue #1567：内容提供者按 authority 判。本应用 FileProvider 的 Uri 一律拒绝——
      // 它映射了私有目录（home/.dsh/workspaces 等），放行等于把私有文件变成可驱动拷贝源。
      // 其它 authority 只持临时读授权、只拷贝不引用，仍是合法来件通道。
      "content" -> acceptsContentAuthority(uri.authority, context.packageName)
      "file" -> {
        val p = uri.path ?: return null
        val prefixes = safePrefixes(context)
        prefixes.any { p.startsWith(it.removePrefix("file://").let { it }) } ||
          prefixes.any { uriString.startsWith(it) }
      }
      else -> false
    }
    if (!ok) return null
    // 上级跳转拒绝
    val path = uri.path ?: return null
    if (path.split("/").any { it == ".." }) return null
    return uri
  }

  /**
   * 文件名净化（0.13.8 #177 白名单化）：百分号解码在前（`..%2f` 解码后即 `../`），
   * 路径分隔符与 `..` 连点按路径语义 token 处理而非非法字符；首尾点与空白去除。
   * 唯一调用方 copyIn；调用后仍须经 safeTarget 归属断言（纵深）。
   */
  fun sanitizeName(raw: String): String {
    val decoded = try { URLDecoder.decode(raw, "UTF-8") } catch (_: Exception) { raw }
    val cleaned = decoded
      .replace(Regex("[?*|:\\\"<>]"), "_")
      .replace(Regex("[\\\\/]"), "_") // 路径分隔符：`..` 不是非法字符而是路径语义 token（#177 根因）
      .replace(Regex("\\.{2,}"), "_") // 连点折叠：`....//` 这类混合形态同样覆盖
      .replace(Regex("[\\u0000-\\u001f]"), "")
      .trim()
      .trim('.', '_') // 首尾点/下划线清边：纯点名折叠后只剩 `_`，尾点（Windows 保留语义）同去
      .ifEmpty { "file" }
    // 255 字节边界（UTF-8 多字节安全截断）
    var count = 0
    var cut = 0
    while (cut < cleaned.length) {
      val code = cleaned.codePointAt(cut)
      val bytes = when {
        code <= 0x7F -> 1
        code <= 0x7FF -> 2
        code <= 0xFFFF -> 3
        else -> 4
      }
      if (count + bytes > 200) break
      count += bytes
      cut += Character.charCount(code)
    }
    val short = cleaned.substring(0, cut)
    if (cut < cleaned.length) {
      val suffix = cleaned.hashCode().toUInt().toString(16).take(6)
      return short + "_" + suffix
    }
    return short
  }

  /**
   * 归属断言后的落点（0.13.8 #177，fail-closed）：返回 null = 拒绝落盘。
   * 断言用双侧 canonical 比较（Android 会把 /data/user/0 解析为 /data/data，只做一侧
   * 会「永远拒绝」）；**返回值保留 dir 原始形态**——引擎侧 DSH_HOME 契约是 filesDir 的
   * 原样字符串（/data/user/0 形态），canonical 形态会被插件 safeResolveInside 的
   * 词法首门拒绝（坑 67 实测）。
   */
  internal fun safeTarget(dir: File, name: String): File? {
    return try {
      val dirCanon = dir.canonicalFile
      val target = File(dirCanon, name)
      if (target.canonicalFile.parentFile != dirCanon) return null
      File(dir, name)
    } catch (_: Exception) {
      null
    }
  }

  /** 冲突重命名：name.ext → name (1).ext / (2)… */
  fun uniqueName(dir: File, name: String): String {
    if (!File(dir, name).exists()) return name
    val dot = name.lastIndexOf('.')
    val base = if (dot > 0) name.substring(0, dot) else name
    val ext = if (dot > 0) name.substring(dot) else ""
    var i = 1
    while (File(dir, "$base ($i)$ext").exists()) i++
    return "$base ($i)$ext"
  }

  /** 文件大小上限（PRD R17 缓解：R17 注入面/隐私——超限文件拒绝进入工作区。200MB 覆盖常见文档/图片/视频）。 */
  private const val MAX_FILE_BYTES = 200L * 1024 * 1024

  /** 安全拷贝进临时工作区；返回落盘路径（或 null——超限/IO 失败/归属断言拒绝）。 */
  fun copyIn(context: Context, uri: Uri): File? = copyIn(context, uri, null)

  internal fun copyIn(context: Context, uri: Uri, cameraRoute: CameraCaptureRoute?): File? {
    return try {
      val workspace = tmpWorkspace(context)
      val dir = if (cameraRoute != null) cameraFilesDir(workspace) ?: return null else workspace
      val name = if (cameraRoute == null) sanitizeName(queryDisplayName(context, uri) ?: "file")
        else cameraName(cameraRoute)
      val input = context.contentResolver.openInputStream(uri) ?: return null
      input.use { stageIncoming(dir, name, it, reuse = cameraRoute != null) }
    } catch (_: Exception) {
      null
    }
  }

  private fun cameraName(route: CameraCaptureRoute) = "photo-" + route.requestId + ".jpg"

  internal fun stagedCameraFile(workspace: File, route: CameraCaptureRoute): File? {
    val dir = cameraFilesDir(workspace) ?: return null
    val file = safeTarget(dir, cameraName(route)) ?: return null
    return file.takeIf {
      java.nio.file.Files.isRegularFile(it.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS) && it.length() > 0L
    }
  }

  /** 私有工作区内先完整写入、同步，再用同目录硬链接原子发布。已有名字绝不被覆盖。 */
  internal fun stageIncoming(
    dir: File,
    name: String,
    input: java.io.InputStream,
    reuse: Boolean = false,
    maxBytes: Long = MAX_FILE_BYTES,
  ): File {
    require(name == File(name).name && safeTarget(dir, name) != null)
    val temp = File.createTempFile(".incoming-", ".part", dir)
    try {
      temp.outputStream().use { out ->
        val buf = ByteArray(64 * 1024)
        var written = 0L
        while (true) {
          val n = input.read(buf)
          if (n < 0) break
          written += n
          if (written > maxBytes) throw java.io.IOException("incoming file too large")
          out.write(buf, 0, n)
        }
        out.fd.sync()
      }
      while (true) {
        val candidate = if (reuse) name else uniqueName(dir, name)
        val target = requireNotNull(safeTarget(dir, candidate))
        try {
          java.nio.file.Files.createLink(target.toPath(), temp.toPath())
        } catch (exists: java.nio.file.FileAlreadyExistsException) {
          if (java.nio.file.Files.isSymbolicLink(target.toPath())) throw exists
          if (!reuse) continue
          // 同一相机请求重放时只能使用上次完整发布的文件，不得覆盖同名文件或更换引擎路径。
          if (!sameContent(temp, target)) throw exists
        }
        check(target.isFile && target.canonicalFile == File(dir.canonicalFile, candidate))
        AtomicFileReplace.syncParentDir(target)
        return target
      }
    } finally {
      temp.delete()
    }
  }

  private fun sameContent(a: File, b: File): Boolean {
    if (!b.isFile || a.length() != b.length()) return false
    a.inputStream().buffered().use { left ->
      b.inputStream().buffered().use { right ->
        val l = ByteArray(8192)
        val r = ByteArray(8192)
        while (true) {
          val n = left.read(l)
          if (n != right.read(r)) return false
          if (n < 0) return true
          if (!l.contentEquals(r)) return false
        }
      }
    }
  }

  /** 悬浮窗和拍照各有独立后台执行器。预留覆盖复制后切回 UI、再交付的间隙。 */
  internal fun reserveCopy(): AutoCloseable {
    synchronized(pendingLock) { activeCopies.incrementAndGet() }
    val open = java.util.concurrent.atomic.AtomicBoolean(true)
    return AutoCloseable { if (open.compareAndSet(true, false)) activeCopies.decrementAndGet() }
  }

  private fun queryDisplayName(context: Context, uri: Uri): String? {
    // 回落结构（0.13.8）：query 抛异常与「返回空游标」都要回落 lastPathSegment——
    // MuMu/Android 15 对 file:// 返回空游标（不抛异常），旧结构在那里直接掉 "file" 占位。
    val viaQuery = try {
      context.contentResolver.query(
        uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null,
      )?.use { c ->
        if (c.moveToFirst()) c.getString(c.getColumnIndexOrThrow(android.provider.OpenableColumns.DISPLAY_NAME)) else null
      }
    } catch (_: Exception) {
      null
    }
    return viaQuery?.takeIf { it.isNotBlank() }
      ?: uri.lastPathSegment?.takeIf { it.isNotBlank() }
  }

  /** 元数据：本次打开的会话清单（生命礼仪清理的依据）。 */
  fun metaFile(context: Context): File = File(tmpWorkspace(context), META_ENTRY)

  fun recordOpening(context: Context, path: String) {
    try {
      metaFile(context).appendText(
        System.currentTimeMillis().toString() + "\t" + path + "\n",
      )
    } catch (_: Exception) {
    }
  }

  /** 临时文件保留窗口（PRD F5.1 / issue #60：「文件定时清理（如七天）」——不配置工作区时
   *  临时工作区按 TTL 自动回收，避免无限堆积）。 */
  private const val TTL_MS = 7L * 24 * 60 * 60 * 1000

  /**
   * 定时清理（TTL 7 天）：删除超过保留窗口的临时文件（含子目录）、以及超过窗口的历史会话元数据行。
   * 幂等；在应用启动（onCreate）与每次文件入队前调用——不打扰未过期内容。
   * 待发清单与 `.sessions` 仍引用的来件受与 [cleanupTmp] 相同的保护；目录不递归删除。
   * onTaskRemoved 的 cleanupTmp 仍保留（进程被系统回收时的即时全清礼仪）。
   */
  fun sweepExpired(context: Context) {
    synchronized(pendingLock) {
      if (!workspaceWipeAllowed(activeCopies.get(), activeDeliveries.get())) {
        LogCollector.log("dsh-file-open", "temp workspace TTL sweep skipped (copy/delivery in flight)")
        return
      }
      try {
        val dir = tmpWorkspace(context)
        val now = System.currentTimeMillis()
        val pending = pendingPaths(context) ?: return
        val queued = queuedSessionPaths(context) ?: return
        val removed = sweepWorkspace(dir, pending, queued, now, TTL_MS)
        if (removed > 0) {
          LogCollector.log("dsh-file-open", "temp workspace TTL sweep removed $removed expired file(s)")
        }
      } catch (_: Exception) {
      }
    }
  }

  /** 元数据条目名（生命礼仪豁免面，与 .sessions 对称）。 */
  private const val SESSIONS_ENTRY = ".sessions"
  private const val PENDING_ENTRY = ".pending-notify.ndjson"
  internal const val CAMERA_PENDING_ENTRY = ".camera-incoming-v2.ndjson"
  internal const val CAMERA_FILES_ENTRY = ".camera-v2"

  /** New writers isolate the ledger and bytes from old readers and non-recursive cleanup. */
  internal fun cameraPendingFile(filesDir: File): File = File(filesDir, CAMERA_PENDING_ENTRY)

  internal fun cameraFilesDir(workspace: File): File? = runCatching {
    val dir = File(workspace, CAMERA_FILES_ENTRY)
    if (dir.canonicalFile != File(workspace.canonicalFile, CAMERA_FILES_ENTRY)) return null
    if (!dir.isDirectory && !dir.mkdir()) return null
    dir
  }.getOrNull()
  internal const val META_ENTRY = ".meta.ndjson"

  /**
   * 全清是否可执行（纯函数，JVM 单测锁定）：拷贝与投递/重试两段都静默才许全清。
   *
   * FX-211.2（F-211.2 双重静默）：旧实现只看 activeCopies——copyIn 的 finally 一减，
   * 「recordOpening → enqueuePending → 20s 重试」就全在守卫之外；用户「分享到 DSH」后数秒内
   * 划掉应用（EngineService.onTaskRemoved → cleanupTmp）时计数已归零 → 顶层全删：刚拷好的
   * 来件、待发清单、会话元数据一起消失，且**无重试、无残留、无日志**。
   */
  internal fun workspaceWipeAllowed(copies: Int, deliveries: Int): Boolean = copies <= 0 && deliveries <= 0

  /**
   * 本次全清要删的条目名（纯函数，JVM 单测锁定）。豁免面 = 三个元数据条目（.sessions /
   * .pending-notify.ndjson / .meta.ndjson）∪ 待发清单或 `.sessions` 队列仍引用的来件——
   * 「仍可投递或仍待浏览器草稿 claim 的文件不许删」，与源文件 TTL 清理职责分离。
   */
  internal fun cleanupDeletions(
    entries: List<String>,
    pendingPaths: List<String>,
    queuedPaths: List<String> = emptyList(),
  ): List<String> {
    val protectedNames = (pendingPaths + queuedPaths).map { File(it).name }.toSet()
    return entries.filter {
      it != SESSIONS_ENTRY && it != PENDING_ENTRY && it != META_ENTRY && it !in protectedNames
    }
  }

  /** Same protection rules for the TTL pass; manifest itself is never deleted by age. */
  internal fun ttlDeletions(
    entries: List<String>,
    pendingPaths: List<String>,
    queuedPaths: List<String> = emptyList(),
  ): List<String> = cleanupDeletions(entries, pendingPaths, queuedPaths)

  /** Apply the TTL policy to a real directory. Null references mean unreadable: skip deletion. */
  private const val META_MAX_ENTRIES = 256

  internal fun sweepWorkspace(
    dir: File,
    pendingPaths: List<String>?,
    queuedPaths: List<String>?,
    now: Long,
    ttlMs: Long,
  ): Int {
    if (pendingPaths == null || queuedPaths == null) return 0
    val list = dir.listFiles() ?: return 0
    val deletions = ttlDeletions(list.map { it.name }, pendingPaths, queuedPaths).toSet()
    var removed = 0
    for (file in list) {
      if (file.name !in deletions || file.isDirectory) continue
      val last = file.lastModified()
      if (last > 0 && now - last > ttlMs && file.delete()) removed++
    }
    // Only the reserved direct child is eligible; never follow a link or recursively sweep user files.
    val routedDir = File(dir, CAMERA_FILES_ENTRY)
    val routedFiles = runCatching {
      if (routedDir.canonicalFile == File(dir.canonicalFile, CAMERA_FILES_ENTRY)) routedDir.listFiles() else null
    }.getOrNull()
    val protectedRoutes = (pendingPaths + queuedPaths).map { path -> runCatching { File(path).canonicalPath }.getOrDefault(path) }.toSet()
    for (file in routedFiles.orEmpty()) {
      if (file.canonicalPath in protectedRoutes || !file.isFile ||
        file.canonicalFile != File(routedDir.canonicalFile, file.name)) continue
      val last = file.lastModified()
      if (last > 0 && now - last > ttlMs && file.delete()) removed++
    }
    compactMeta(dir, pendingPaths, queuedPaths, now, ttlMs)
    return removed
  }

  /**
   * Compact `.meta.ndjson`: deduplicate by path (keeping latest timestamp), drop entries
   * older than [ttlMs] unless referenced by [pendingPaths]/[queuedPaths] or still on disk,
   * and bound retained history to [META_MAX_ENTRIES].
   */
  internal fun compactMeta(
    dir: File,
    pendingPaths: List<String>,
    queuedPaths: List<String>,
    now: Long,
    ttlMs: Long,
    maxEntries: Int = META_MAX_ENTRIES,
  ): Boolean {
    val meta = File(dir, META_ENTRY)
    if (!meta.isFile) return false
    val rawLines = try {
      meta.readLines()
    } catch (_: Exception) {
      return false
    }
    val protectedPaths = HashSet<String>().apply {
      addAll(pendingPaths)
      addAll(queuedPaths)
    }
    val latestByPath = LinkedHashMap<String, Pair<Long, String>>()
    for (line in rawLines) {
      if (line.isBlank()) continue
      val tab = line.indexOf('\t')
      if (tab <= 0) continue
      val ts = line.substring(0, tab).toLongOrNull() ?: continue
      val path = line.substring(tab + 1).trim()
      if (path.isEmpty()) continue
      val file = File(path)
      val alive = file.isFile || path in protectedPaths || (now - ts <= ttlMs)
      if (!alive) continue
      val prev = latestByPath[path]
      if (prev == null || ts >= prev.first) {
        latestByPath.remove(path)
        latestByPath[path] = ts to path
      }
    }
    val ordered = latestByPath.values.toList()
    val kept = if (ordered.size > maxEntries) ordered.subList(ordered.size - maxEntries, ordered.size) else ordered
    val rewritten = kept.joinToString("") { (ts, path) -> "$ts\t$path\n" }
    val original = rawLines.joinToString("\n") + if (rawLines.isNotEmpty()) "\n" else ""
    if (rewritten == original) return false
    return try {
      AtomicFileReplace.writeText(meta, rewritten)
      true
    } catch (_: Exception) {
      false
    }
  }

  /** null = read failure. Callers that delete files must skip the pass rather than assume empty. */
  private fun pendingPaths(context: Context): List<String>? {
    val legacy = readPending(pendingFile(context)) ?: return null
    val routed = readPending(cameraPendingFile(context.filesDir), routesOnly = true) ?: return null
    retainedInPlace.removeAll { java.nio.file.Files.notExists(File(it).toPath()) }
    // Confirmed photos can already have a published workspace copy but no queue entry yet.
    val confirmed = PhotoCapture.capturedFiles(context.filesDir) ?: return null
    val copies = confirmed.mapNotNull { marker ->
      val record = PhotoCapture.readCaptured(marker, context.filesDir, context.cacheDir) ?: return null
      stagedCameraFile(tmpWorkspacePath(context), record.route ?: return null)?.absolutePath
    }
    return (legacy + routed).map { it.second } + retainedInPlace + copies
  }

  /** Engine queue records whose source file must survive task removal until the browser claims it. */
  private fun queuedSessionPaths(context: Context): List<String>? =
    readQueuedSessionPaths(File(tmpWorkspace(context), SESSIONS_ENTRY))

  /** null = the queue exists but cannot be fully read; callers must not delete on null. */
  internal fun readQueuedSessionPaths(dir: File): List<String>? {
    if (!dir.exists()) return emptyList()
    return try {
      val files = dir.listFiles { file -> file.isFile && (file.name.endsWith(".json") ||
          file.name.endsWith(".camera-pending-v2") || file.name.endsWith(".camera-held-v2")) } ?: return null
      val result = mutableListOf<String>()
      for (file in files) {
        val record = try { org.json.JSONObject(file.readText()) } catch (_: Exception) { return null }
        val path = record.opt("path") as? String ?: return null
        if (path.isBlank()) return null
        result += path
      }
      result
    } catch (_: Exception) {
      null
    }
  }

  /** 清理本次临时会话与临时工作区内容（幂等；不阻塞进程退出——生命周期礼仪 F5.3）。
   *  拷贝在途时让路（0.13.8 #174：后台拷贝与 onTaskRemoved 全清曾可竞态删半个文件），
   *  FX-211.2 起**投递/重试在途时同样让路**，且任何仍被待发清单或 `.sessions` 草稿队列引用的来件与三个元数据条目
   *  一律不删（残余内容交给下次 TTL 清扫）。 */
  fun cleanupTmpAsync(context: Context) {
    val app = context.applicationContext
    ioExecutor.execute { cleanupTmp(app) }
  }

  fun cleanupTmp(context: Context) {
    synchronized(pendingLock) {
      if (!workspaceWipeAllowed(activeCopies.get(), activeDeliveries.get())) {
        LogCollector.log("dsh-file-open", "temp workspace clean skipped (copy/delivery in flight)")
        return
      }
      try {
        val dir = tmpWorkspace(context)
        val entries = dir.listFiles()?.map { it.name } ?: emptyList()
        val pending = pendingPaths(context) ?: return
        val queued = queuedSessionPaths(context) ?: return
        val deletions = cleanupDeletions(entries, pending, queued)
        var removed = 0
        for (name in deletions) {
          if (File(dir, name).let { !it.isDirectory && it.delete() }) removed++
        }
        LogCollector.log(
          "dsh-file-open",
          "temp workspace cleaned (task removed ritual; removed=" + removed + " kept=" + (entries.size - removed) + ")",
        )
      } catch (_: Exception) {
      }
    }
  }

  /** 来件 IO 专用单线程执行器（0.13.8 #174：onCreate 前台零 IO——尺寸不可预知的拷贝
   *  与首帧事务曾同线串行，200MB 提供方可达数十秒 = 无上界阻塞）。daemon = 不阻断进程退出。
   *  issue #1006：本执行器只做 IO，不得承载投递重试的有界等待（重试已搬到类尾的
   *  deliveryRetryExecutor；旧实现在这条单线程上跑 20s 重试循环，后一个来件要排队等满窗口）。 */
  private val ioExecutor: java.util.concurrent.ExecutorService =
    java.util.concurrent.Executors.newSingleThreadExecutor { r ->
      Thread(r, "dsh-file-incoming").apply { isDaemon = true }
    }

  /** 拷贝在途计数（cleanupTmp 让路依据，避免删半个文件）。 */
  private val activeCopies = java.util.concurrent.atomic.AtomicInteger(0)

  /** FX-211.2：投递 + 重试在途计数。拷贝后的记账/入待发清单/20s 重试原本全在守卫外，
   *  「分享来件 → 数秒内划掉应用」时 cleanupTmp 看到拷贝计数已归零 → 顶层全删 = 静默丢件。 */
  private val activeDeliveries = java.util.concurrent.atomic.AtomicInteger(0)

  /** 待发清单：已落盘但引擎未确认受理的路径（冷启动 POST 早于 listen 曾静默丢件）。 */
  private fun pendingFile(context: Context): File = File(tmpWorkspace(context), PENDING_ENTRY)

  /** One serialized read-modify-write owner for the pending ledger and its delivery attempts. */
  private val pendingLock = Any()
  // A read-only volume can block even a same-directory rename after a successful copy.
  private val retainedInPlace = mutableSetOf<String>()

  /**
   * Run the TTL sweep before reserving the delivery window, with both steps under the
   * same lock as [cleanupTmp]. The sweep must observe a quiescent workspace; cleanup
   * must observe the reservation before this thread can start copying a new source.
   *
   * The body runs after the lock is released so hashing/copying and the bounded retry
   * loop cannot block the pending ledger's other readers and writers. The reservation
   * is always released, including when the body throws.
   */
  internal fun <T> withIncomingDeliveryAfterSweep(
    lock: Any,
    deliveries: java.util.concurrent.atomic.AtomicInteger,
    sweep: () -> Unit,
    body: () -> T,
  ): T {
    synchronized(lock) {
      sweep()
      deliveries.incrementAndGet()
    }
    try {
      return body()
    } finally {
      deliveries.decrementAndGet()
    }
  }

  /**
   * 入待发清单。
   *
   * **同一路径已存在时保留原来源**：先入队的那条来源代表「这次来件是什么」，后到的入队不得
   * 把它改写（判据见 FileIncomingOriginTest：先 external 后 camera 同路径 → 仍是 external）。
   * 这条纪律的实际意义是：来源是**来件的属性**，不是调用时刻的属性；重试期间任何一次重复
   * 入队都不该让一个外部分享突然获得「并入用户当前会话」的能力。
   */
  internal fun enqueuePending(context: Context, path: String, origin: String): Boolean {
    synchronized(pendingLock) {
      val routed = origin.startsWith(CameraCaptureRoute.PREFIX)
      return try {
        val f = if (routed) cameraPendingFile(context.filesDir) else pendingFile(context)
        val current = readPending(f, routesOnly = routed)
        if (current == null) {
          LogCollector.log("dsh-file-open", "pending ledger enqueue skipped (unreadable)")
          false
        } else if (current.any { it.second == path }) {
          !routed || current.any { it.second == path && it.first == origin }
        } else {
          writePending(f, current + (origin to path))
          true
        }
      } catch (_: Exception) {
        LogCollector.log("dsh-file-open", "pending ledger enqueue failed")
        false
      }
    }
  }

  /**
   * 读待发清单。
   *
   * 行格式是 `origin<TAB>path`（见 [encodePendingLine]）；**不含分隔符的旧行按 external 解读**
   * （升级前落盘的清单原样可读，行为不变）。
   *
   * @returns 来源 to 路径；null = 清单存在但读不出来（调用方必须跳过删除/改写）。
   */
  internal fun readPending(f: File, routesOnly: Boolean = false): List<Pair<String, String>>? {
    if (java.nio.file.Files.notExists(f.toPath())) return emptyList()
    return try {
      val result = ArrayList<Pair<String, String>>()
      java.nio.file.Files.newBufferedReader(f.toPath(), Charsets.UTF_8).useLines { lines ->
        for (line in lines) {
          if (line.isBlank()) continue
          val entry = decodePendingLine(line) ?: return null
          if (entry.second.contains('\t') || (routesOnly && CameraCaptureRoute.parse(entry.first) == null)) return null
          result.add(entry)
        }
      }
      result
    } catch (_: Exception) {
      null
    }
  }

  /** 发布整份清单（唯一临时兄弟文件 + 原子替换）；行格式见 [encodePendingLine]。 */
  internal fun writePending(f: File, entries: List<Pair<String, String>>) {
    f.parentFile?.mkdirs()
    val temp = File.createTempFile(f.name + ".", ".tmp", f.parentFile)
    try {
      val text = entries.joinToString("\n") { encodePendingLine(it.first, it.second) } +
        if (entries.isEmpty()) "" else "\n"
      java.io.FileOutputStream(temp).use { output ->
        output.write(text.toByteArray(Charsets.UTF_8))
        output.flush()
        output.fd.sync()
      }
      java.nio.file.Files.move(
        temp.toPath(), f.toPath(),
        java.nio.file.StandardCopyOption.ATOMIC_MOVE,
        java.nio.file.StandardCopyOption.REPLACE_EXISTING,
      )
      AtomicFileReplace.syncParentDir(f)
    } finally {
      temp.delete()
    }
  }

  /**
   * 投递 body（纯函数，JVM 单测直接断言）。
   *
   * 缺陷 1 的判据落点：body 必须带 `origin`，否则引擎侧无从区分「外部分享」与「壳侧拍照」，
   * 只能一律按强制新会话处理 —— 拍照结果就进了新会话。
   *
   * @param path 临时工作区内的落点。
   * @param origin 来源；未归一的值在这里塌回 [ORIGIN_EXTERNAL]。
   */
  fun incomingRequestBody(path: String, origin: String): String =
    org.json.JSONObject()
      .put("path", path)
      .put("origin", normalizeOrigin(origin))
      .toString()

  internal fun targetedRequestBody(path: String, origin: String, targetSessionId: String, requestId: String, mediaType: String): String {
    val body = org.json.JSONObject(incomingRequestBody(path, origin))
    if (targetSessionId.isNotEmpty() || requestId.isNotEmpty()) {
      require(targetSessionId.isNotBlank() && requestId.isNotBlank())
      body.put("targetSessionId", targetSessionId).put("requestId", requestId).put("mediaType", mediaType)
    }
    return body.toString()
  }

  /** Overlay targets are immutable, process-local and never fall back to a current/new session. */
  internal fun processTargetedIncomingPath(context: Context, copied: File, targetSessionId: String, requestId: String, mediaType: String, onResult: (Boolean) -> Unit) {
    val app = context.applicationContext
    val main = android.os.Handler(android.os.Looper.getMainLooper())
    deliveryRetryExecutor.execute {
      val ok = try {
        require(targetSessionId.isNotBlank() && requestId.isNotBlank())
        require(copied.isFile && copied.canonicalFile.parentFile == tmpWorkspace(app).canonicalFile)
        withIncomingDeliveryAfterSweep(pendingLock, activeDeliveries, { sweepExpired(app) }) {
          recordOpening(app, copied.absolutePath)
          deliverOnce(app, copied.absolutePath, ORIGIN_CAMERA, targetSessionId, requestId, mediaType)
        }
      } catch (_: Throwable) { false }
      main.post { onResult(ok) }
    }
  }

  /** Distinct v2 envelope is rejected by old servers and never degrades to external delivery. */
  internal fun cameraHandoffBody(path: String, route: CameraCaptureRoute): String = org.json.JSONObject()
    .put("requestId", route.requestId)
    .put("cameraHandoffV2", org.json.JSONObject().put("path", path)
      .put("targetSessionId", route.sessionId ?: org.json.JSONObject.NULL))
    .toString()

  internal fun cameraHandoffAccepted(body: String, route: CameraCaptureRoute): Boolean = runCatching {
    val json = org.json.JSONObject(body)
    val receipt = json.optJSONObject("cameraReceipt") ?: return false
    json.optBoolean("ok", false) && receipt.optString("requestId") == route.requestId &&
      receipt.optString("state") in setOf("queued", "draft-ready")
  }.getOrDefault(false)

  /** 0.3 的 WebServer 在 exact 路由分派前验证会话，保留 0.2 原生令牌兼容。
   *  只对明确的 401 刷新一次。HTTP 200 仍须检查 ok，避免把路径拒收当作成功。 */
  private fun deliverOnce(context: Context, path: String, origin: String, targetSessionId: String = "", requestId: String = "", mediaType: String = "", cameraRoute: CameraCaptureRoute? = null): Boolean {
    val login = EngineAuth.LoginRetry()
    while (true) {
      var request: java.net.HttpURLConnection? = null
      try {
        val conn = java.net.URL(EngineEndpoint.url + "/api/android/file-incoming")
          .openConnection(java.net.Proxy.NO_PROXY) as java.net.HttpURLConnection
        request = conn
        conn.instanceFollowRedirects = false
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.connectTimeout = 3000
        conn.readTimeout = 5000
        // 共享控制令牌（壳侧生成、写 dsh-adb.xml；引擎侧同一枚）。
        conn.setRequestProperty("X-DSH-Control-Token", DeviceControlService.token(context))
        // The 0.3 host authenticates HTTP before dispatching the plugin route.
        EngineAuth.attach(context, conn)
        val payload = if (cameraRoute != null) cameraHandoffBody(path, cameraRoute)
          else targetedRequestBody(path, origin, targetSessionId, requestId, mediaType)
        conn.outputStream.use { it.write(payload.toByteArray()) }
        val code = conn.responseCode
        if (code == 401) {
          conn.disconnect()
          request = null
          if (login.refreshIfRejected(code) { EngineAuth.handleUnauthorized(context) }) continue
        }
        val ok = if (code in 200..299) {
          val body = conn.inputStream?.use { input ->
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(4096)
            while (true) {
              val n = input.read(buf)
              if (n < 0) break
              if (out.size() + n > 128 * 1024) throw java.io.IOException("oversized receipt")
              out.write(buf, 0, n)
            }
            out.toString("UTF-8")
          } ?: ""
          if (cameraRoute != null) cameraHandoffAccepted(body, cameraRoute)
          else try { org.json.JSONObject(body).optBoolean("ok", false) } catch (_: Exception) { false }
        } else false
        if (!ok) LogCollector.log("dsh-file-open", "incoming rejected origin=$origin HTTP=$code")
        return ok
      } catch (error: Exception) {
        LogCollector.log("dsh-file-open", "incoming transport origin=$origin error=" + error.javaClass.simpleName)
        return false
      } finally {
        request?.disconnect()
      }
    }
  }

  /**
   * 清待发清单（0.13.8 #174）：逐条投递，未确认的写回。返回 true = 清单已空。
   * 调用点：来件后台流（短促重试）与引擎就绪钩子（EngineStartFlow boot 探活成功点，
   * 冷启动竞态的确定性补投路径）。
   */
  fun flushPending(context: Context): Boolean =
    flushLedgers(listOf(pendingFile(context) to false, cameraPendingFile(context.filesDir) to true)) { path, origin, route ->
      deliverOnce(context, path, origin, cameraRoute = route)
    }

  private val flushing = java.util.concurrent.atomic.AtomicBoolean(false)

  /** 单个进程只有一个投递者。网络期间允许新入队，提交时只删本批确实收到回执的原始条目。 */
  internal fun flushLedgers(
    ledgers: List<Pair<File, Boolean>>,
    send: (String, String, CameraCaptureRoute?) -> Boolean,
  ): Boolean {
    if (!flushing.compareAndSet(false, true)) return false
    synchronized(pendingLock) { activeDeliveries.incrementAndGet() }
    try {
      var allFlushed = true
      for ((f, routed) in ledgers) {
        val snapshot = synchronized(pendingLock) { readPending(f, routesOnly = routed) }
        if (snapshot == null) { allFlushed = false; continue }
        if (snapshot.isEmpty()) continue
        val accepted = HashSet<Pair<String, String>>()
        for (entry in snapshot.distinct()) {
          val route = CameraCaptureRoute.parse(entry.first)
          val ok = try {
            when {
              routed && route != null -> send(entry.second, ORIGIN_CAMERA, route)
              routed || entry.first.startsWith(CameraCaptureRoute.PREFIX) -> false
              else -> send(entry.second, entry.first, null)
            }
          } catch (_: Exception) { false }
          if (ok) accepted += entry
        }
        if (accepted.isEmpty()) { allFlushed = false; continue }
        try {
          synchronized(pendingLock) {
            val current = readPending(f, routesOnly = routed)
            if (current == null) {
              allFlushed = false
            } else {
              val remaining = current.filterNot { it in accepted }
              if (remaining.size != current.size) writePending(f, remaining)
              if (remaining.isNotEmpty()) allFlushed = false
            }
          }
        } catch (e: Exception) {
          LogCollector.log("dsh-file-open", "pending ledger commit failed: " + e.javaClass.simpleName)
          allFlushed = false
        }
      }
      // An enqueue can refill an earlier ledger while a later one is in flight.
      return allFlushed && synchronized(pendingLock) {
        ledgers.all { (file, routed) -> readPending(file, routesOnly = routed)?.isEmpty() == true }
      }
    } finally {
      activeDeliveries.decrementAndGet()
      flushing.set(false)
    }
  }

  /** 入队未成功时保存原字节。工作区清理从不递归删除此目录，用户可手动重选。 */
  internal fun retainUnqueued(target: File): File {
    return try {
      val dir = requireNotNull(safeTarget(requireNotNull(target.parentFile), ".undelivered"))
      check(dir.canonicalFile == File(requireNotNull(target.parentFile).canonicalFile, dir.name))
      check(dir.isDirectory || dir.mkdir())
      val saved = requireNotNull(safeTarget(dir, java.util.UUID.randomUUID().toString() + "-" + target.name))
      java.nio.file.Files.move(target.toPath(), saved.toPath(), java.nio.file.StandardCopyOption.ATOMIC_MOVE)
      AtomicFileReplace.syncParentDir(saved)
      saved
    } catch (_: Exception) {
      // 只读文件系统无法改名，保留原件；清单不可读时清扫也会中止。
      synchronized(pendingLock) { retainedInPlace += target.absolutePath }
      target
    }
  }

  private fun notifyUnqueued(context: Context, saved: File, notify: (String, String) -> Unit) {
    LogCollector.log("dsh-file-open", "incoming not queued; retained for manual retry")
    android.os.Handler(android.os.Looper.getMainLooper()).post {
      notify(UiText.t(context, "附件未入队", "Attachment not queued"),
        UiText.t(context, "请重试。文件保留在 ", "Retry. File retained at ") + saved.absolutePath)
    }
  }

  /**
   * VIEW/SEND 外部来件接线（0.13.0 F5/M3.5；自 MainActivity.maybeProcessIncoming 迁入）：
   * 校验净化 → 拷贝临时工作区 → 通知引擎侧插件。
   * 外部路径不留原件引用（一律拷贝，权限模型对齐 F1.8）；引擎未启动先启动（启动流先于通知）。
   * 0.13.8 #174 后台化：本函数在 onCreate 主线程调用，前台只做 intent 识别 + 字符串校验，
   * 微秒级返回；IO 与投递全部在 ioExecutor。notify 一律 post 回主线程（launcher 限制）。
   */
  fun processIncomingIntent(context: Context, intent: Intent?, notify: (title: String, text: String) -> Unit) {
    if (intent == null) return
    val action = intent.action
    val uri: Uri? = when (action) {
      Intent.ACTION_VIEW -> intent.data
      Intent.ACTION_SEND -> intent.getParcelableExtra(Intent.EXTRA_STREAM)
      else -> null
    }
    if (uri == null) return
    val validated = validate(uri.toString(), context) ?: run {
      notify(UiText.t(context, "文件直达被拒绝", "Attachment rejected"),
        UiText.t(context, "仅支持系统打开或分享的文件", "Open or share a file using Android."))
      return
    }
    val main = android.os.Handler(android.os.Looper.getMainLooper())
    ioExecutor.execute {
      try {
        withIncomingDeliveryAfterSweep(pendingLock, activeDeliveries, { sweepExpired(context) }) {
          // 每次文件入队前先做 TTL 清扫（issue #60 F5.1：临时文件 7 天自动回收，防止无限堆积）
          // 与投递预留同锁完成，见 withIncomingDeliveryAfterSweep。
          // FX-211.2：把守卫从「拷贝」扩到「投递 + 重试期」——这一段里 tmp 工作区中的来件与待发
          // 清单都不能被 onTaskRemoved 的全清吃掉（划掉应用 = 用户主动关闭，不等于丢弃来件）。
          activeCopies.incrementAndGet()
          val target = try {
            copyIn(context, validated)
          } finally {
            activeCopies.decrementAndGet()
          }
          if (target == null) {
            main.post { notify(UiText.t(context, "文件拷贝失败", "Attachment copy failed"),
              UiText.t(context, "无法读取或保存传入文件", "Could not read or save the incoming file.")) }
            return@withIncomingDeliveryAfterSweep
          }
          recordOpening(context, target.absolutePath)
          LogCollector.log("dsh-file-open", "incoming processed: " + target.absolutePath)
          // 引擎侧插件端点：路径交给 dsh-android-file-open 强制新会话。
          // 待发清单 + 短促重试（引擎就绪钩子会再补投，冷启动不再丢件）：
          if (!enqueuePending(context, target.absolutePath, ORIGIN_EXTERNAL)) {
            notifyUnqueued(context, retainUnqueued(target), notify)
            return@withIncomingDeliveryAfterSweep
          }
          retryDelivery(context, deliveryRetryBudgetMs, target.absolutePath) {
            main.post { notify(UiText.t(context, "附件待投递", "Attachment pending"),
              UiText.t(context, "已保存，等待引擎受理", "Saved and waiting for the engine.")) }
          }
        }
      } catch (t: Throwable) {
        android.util.Log.w("dsh-file-open", "incoming pipeline failed: " + (t.message ?: t.javaClass.simpleName))
      }
    }
  }

  /**
   * 把**已在临时工作区内**的文件交给既有来件通路（拍照等壳侧自产来件的入口）。
   *
   * 为什么单独开一个入口而不是让调用方自己 enqueuePending + flushPending：
   * 「记账 → 入待发清单 → 短促重试 → 引擎受理」是一个整体，投递预留计数（activeDeliveries）
   * 必须在整段里持有，否则「刚入队就划掉应用」会让 cleanupTmp 把在途来件与清单一起删掉
   * （FX-211.2 的现场）。调用方只负责把文件**拷进**临时工作区；之后的投递全在这里，
   * 且与「外部分享一个文件进来」走的是同一段代码，不会出现第二条投递链。
   *
   * @param context 宿主上下文。
   * @param copied 已落在 [tmpWorkspace] 内的文件（调用方应已用 [copyIn] 拷入）。
   * @param notify 投递结果提示（主线程回调；title, text）。
   * @param origin 来件来源，缺省 [ORIGIN_EXTERNAL]（强制新会话）。壳侧自产拍照传
   *   [ORIGIN_CAMERA]，页面侧据此把成品并入**当前会话**而不是新建一个。
   */
  internal fun processIncomingPath(
    context: Context,
    copied: File,
    notify: (title: String, text: String) -> Unit,
    origin: String = ORIGIN_EXTERNAL,
    cameraRoute: CameraCaptureRoute? = null,
  ): Boolean {
    val main = android.os.Handler(android.os.Looper.getMainLooper())
    val normalized = normalizeOrigin(origin)
    // 调用方为相机工作线程。同步返回持久受理结果，绝不以“提交给后台线程”冒充成功。
    val admitted = withIncomingDeliveryAfterSweep(pendingLock, activeDeliveries, { sweepExpired(context) }) {
      val workspace = tmpWorkspace(context)
      val dir = if (cameraRoute == null) workspace else cameraFilesDir(workspace) ?: return@withIncomingDeliveryAfterSweep false
      if (!copied.isFile || copied.canonicalFile != File(dir.canonicalFile, copied.name)) return@withIncomingDeliveryAfterSweep false
      recordOpening(context, copied.absolutePath)
      val saved = enqueuePending(context, copied.absolutePath, cameraRoute?.code ?: normalized)
      if (!saved && cameraRoute == null) notifyUnqueued(context, retainUnqueued(copied), notify)
      saved
    }
    if (!admitted) return false
    retryDelivery(context, deliveryRetryBudgetMs, copied.absolutePath) {
      main.post { notify(UiText.t(context, "文件投递未确认", "File delivery not confirmed"),
        UiText.t(context, "已保存，等待引擎受理", "Saved and waiting for the engine.")) }
    }
    return true
  }

  /**
   * 用外部阅读器打开文件路径（issue #52；自 MainActivity.openNativePathWithReader 迁入）：
   * 引擎 native-path-opener 仅支持 mac/win/linux，Android 上文件提及按钮会失败。路径解析：
   * - /storage/emulated/0/Documents/dshdata/...（导出仓库）→ FileProvider content Uri
   * - 应用私有文件区（工作区/usr/bin）→ FileProvider content Uri
   * - 其他（content://、不可读、或私密区路径如 .dsh/.credentials.yaml）→ false，
   *   前端回退引擎 RPC（桌面宿主行为）。
   * 安全（2026-08-23 CRITICAL 修复）：运行时白名单 canonical 校验，与
   * res/xml/file_paths.xml 的映射面一致——FileProvider 若配到更宽路径也会被此层拦截。
   */
  fun openWithExternalReader(activity: MainActivity, path: String): Boolean {
    return try {
      val file = java.io.File(path)
      if (!file.exists()) {
        android.util.Log.w("dsh-image", "openNativePath: not exists: $path")
        return false
      }
      openReaderViaChooser(activity, file, path)
    } catch (e: Exception) {
      android.util.Log.w("dsh-image", "openNativePath failed: $path -> ${e.message}")
      false
    }
  }

  /** 外部阅读器白名单（先黑名单再白名单；canonical 比较防 symlink/.. 逃逸）。
   *  0.13.7：PathOpen 与 FileExternalBridge 共用同一份允许面。 */
  internal fun isReaderAllowed(activity: MainActivity, file: java.io.File): Boolean {
    return isExpandedReaderAllowed(activity, file)
  }

  /** 合并冷启动和所有来件的唤醒。每轮只读一份清单，退避期不用线程、不占投递锁。 */
  private val deliveryRetryExecutor = java.util.concurrent.Executors.newSingleThreadScheduledExecutor { r ->
    Thread(r, "dsh-file-deliver").apply { isDaemon = true }
  }
  private val deliveryRetryBudgetMs = 20_000L
  private val deliveryRetryIntervalMs = 4_000L
  private class RetryWatch(val deadline: Long, val onExhausted: () -> Unit)
  private val retryLock = Any()
  private val watches = mutableMapOf<String?, RetryWatch>()
  private var scheduled = false

  fun flushPendingAsync(context: Context) {
    retryDelivery(context, 0L, null) { }
  }

  private fun retryDelivery(context: Context, deadlineMs: Long, watchedPath: String?, onExhausted: () -> Unit) {
    val app = context.applicationContext
    synchronized(retryLock) {
      watches[watchedPath] = RetryWatch(android.os.SystemClock.elapsedRealtime() + deadlineMs, onExhausted)
      if (!scheduled) scheduleRetry(app, 0L)
    }
  }

  private fun scheduleRetry(context: Context, delayMs: Long) {
    scheduled = true
    deliveryRetryExecutor.schedule({ runRetry(context) }, delayMs, java.util.concurrent.TimeUnit.MILLISECONDS)
  }

  private fun runRetry(context: Context) {
    val batch = synchronized(retryLock) { watches.toMap() }
    val pending = try {
      if (flushPending(context)) emptySet() else synchronized(pendingLock) { pendingPaths(context)?.toSet() }
    } catch (failure: Exception) {
      LogCollector.log("dsh-file-open", "pending retry failed: " + failure.javaClass.simpleName)
      null
    }
    val expired = mutableListOf<RetryWatch>()
    synchronized(retryLock) {
      val now = android.os.SystemClock.elapsedRealtime()
      for ((path, watch) in batch) {
        if (watches[path] !== watch) continue
        if (path == null || (pending != null && path !in pending)) {
          watches.remove(path)
        } else if (now >= watch.deadline) {
          watches.remove(path)
          expired += watch
        }
      }
      scheduled = false
      if (watches.isNotEmpty()) {
        val newArrival = watches.any { (key, value) -> batch[key] !== value }
        scheduleRetry(context, if (newArrival) 0L else deliveryRetryIntervalMs)
      }
    }
    for (watch in expired) runCatching { watch.onExhausted() }
  }

  /**
   * 外部阅读器白名单的**纯判据**（issue #1571）：只回答「这个规范化路径是否落在四条根之下」。
   *
   * 为什么把根表从 [isReaderAllowed] 里抽出来：两个出口（`openWithExternalReader` 与
   * `PathOpen` 的系统选择器）必须共用同一份允许面，而 JVM 单测拿不到 `MainActivity`
   * （`activity.filesDir` / `Environment.getExternalStoragePublicDirectory` 在无 Robolectric 的
   * 单测里是默认值 null）。抽出纯判据后，「允许根集合」本身可以逐条被断言——包括**不得**
   * 混进整个外部存储根这条负控。
   *
   * @param roots 允许根的 canonical 路径（由 [readerRoots] 生成）。
   * @param canonicalPath 目标的 canonical 路径。
   * @returns true = 放行。
   */
  internal fun readerAllowedBy(roots: List<String>, canonicalPath: String): Boolean =
    ChooserAllowlist.permitted(canonicalPath, roots)

  /**
   * 外部阅读器的四条允许根（顺序即 [isReaderAllowed] 的判据顺序）。
   *
   * @param filesDir 应用私有目录（`Context.filesDir`）。
   * @param externalDocuments 外部存储的 Documents 目录（`Environment.getExternalStoragePublicDirectory(DIRECTORY_DOCUMENTS)`）。
   * @returns canonical 化后的根表；任一根不可解析时跳过该根（fail-closed，不抛）。
   */
  internal fun readerRoots(filesDir: java.io.File?, externalDocuments: java.io.File?): List<String> = try {
    listOfNotNull(
      filesDir?.let { java.io.File(it, "home/.dsh/workspaces") },
      filesDir?.let { java.io.File(it, "home/tmp") },
      filesDir?.let { java.io.File(it, "usr/bin") },
      externalDocuments?.let { java.io.File(it, "dshdata") },
    ).map { it.canonicalPath }
  } catch (_: Exception) {
    emptyList()
  }

  // ── 来件来源（缺陷 1：拍照后附件被投进新会话）──────────────────────────────
  //
  // 投递链把「来源」送到引擎侧，引擎侧把它记进队列记录，页面侧据此决定目标会话：
  //   external = 用户从别的应用分享/打开进来（PRD F5）⇒ **强制新会话**（F5.2 硬规则）；
  //   camera   = 用户在会话 A 里主动点「+ → 拍照」⇒ 并入**当前会话**。
  //
  // 缺省一律 external（fail-closed 到强制新会话）：漏传来源的调用方不得升级成「并入既有会话」。

  /** 外部分享/打开（缺省）。 */
  const val ORIGIN_EXTERNAL = "external"

  /** 壳侧自产来件：原生拍照。 */
  const val ORIGIN_CAMERA = "camera"

  /** 来源闭集（新增一个必须同时改引擎侧与页面侧判据）。 */
  val KNOWN_ORIGINS: Set<String> = setOf(ORIGIN_EXTERNAL, ORIGIN_CAMERA)

  /**
   * 归一来源：只有显式的 [ORIGIN_CAMERA] 才离开缺省，其余（含 null / 空串 / 拼错 / 伪造）
   * 一律塌回 [ORIGIN_EXTERNAL]。
   *
   * 为什么 fail-closed 到这个方向：external 的行为是「强制新会话」——那是既有且安全的语义。
   * 反过来把未知值当 camera，等于让一个拼错的字符串获得「并入用户当前会话」的能力。
   */
  fun normalizeOrigin(origin: String?): String =
    if (origin == ORIGIN_CAMERA) ORIGIN_CAMERA else ORIGIN_EXTERNAL

  /** 待发清单行的分隔符：`origin<TAB>path`。路径本身不含 TAB（文件名净化已剔除控制字符）。 */
  internal const val PENDING_SEPARATOR = "\t"

  /**
   * 待发清单行编码（`origin<TAB>path`）。
   *
   * 为什么清单必须带来源：清单是**重试的唯一真源**——投递失败（引擎还没 listen）后由
   * [flushPending] 补投，而 [flushPending] 也被引擎就绪钩子调用（EngineStartFlow boot 探活
   * 成功点）。清单只存路径的话，重试那一步就丢了来源，拍照来件会在补投时重新变成
   * 「强制新会话」——缺陷换个时机复活。
   */
  internal fun encodePendingLine(origin: String, path: String): String =
    (if (origin.startsWith(CameraCaptureRoute.PREFIX)) origin else normalizeOrigin(origin)) + PENDING_SEPARATOR + path

  /**
   * 待发清单行解码。
   *
   * **向后兼容**：不含分隔符的行是本次改动之前（或老版本）落盘的旧格式，一律按
   * [ORIGIN_EXTERNAL] 解读——它们本来就该走强制新会话，升级后行为不变。
   *
   * @returns 来源 to 路径；空行/纯空白返回 null。
   */
  internal fun decodePendingLine(line: String): Pair<String, String>? {
    // 不能先 trim 整行：TAB 也是空白字符，trim 会把「origin 后紧跟分隔符、路径为空」的畸形行
    // 折成 "origin"，于是它会被当成一条**旧格式路径**——既丢了来源语义，又把来源字符串
    // 当成文件路径去投递。这里只去掉行尾换行（readLines 已去，留作防御），其余原样解析。
    val text = line.trimEnd('\r', '\n')
    if (text.trim().isEmpty()) return null
    val cut = text.indexOf(PENDING_SEPARATOR)
    // cut <= 0：没有分隔符（旧格式，按 external）或分隔符在最前（畸形行，同样 fail-closed）。
    if (cut <= 0) return ORIGIN_EXTERNAL to text.trim()
    val key = text.substring(0, cut).trim()
    val origin = if (key.startsWith(CameraCaptureRoute.PREFIX)) key else normalizeOrigin(key)
    val path = text.substring(cut + PENDING_SEPARATOR.length).trim()
    return if (path.isEmpty()) null else origin to path
  }

  /** 当前设备外部共享存储根列表（canonical 化去重）。 */
  internal fun externalStorageRoots(): List<String> = try {
    val raw = ArrayList<String>()
    try {
      android.os.Environment.getExternalStorageDirectory()?.canonicalPath?.let { raw.add(it) }
    } catch (_: Throwable) {}
    for (fixed in listOf("/storage/emulated/0", "/sdcard")) {
      try {
        raw.add(java.io.File(fixed).canonicalPath)
      } catch (_: Throwable) {}
    }
    raw.filter { it.startsWith("/") }.distinct()
  } catch (_: Exception) {
    emptyList()
  }

  /** 扩展允许面：应用内用户区（home / tmp / usr/bin / usr/tmp / attachments / log-share）+ 外部共享存储。 */
  internal fun allowedRoots(
    filesDir: java.io.File?,
    cacheDir: java.io.File?,
    externalDocuments: java.io.File?,
    externalRoots: List<String> = emptyList(),
  ): List<String> = try {
    val roots = ArrayList<String>()
    val dirs = listOfNotNull(
      filesDir?.let { java.io.File(it, "home/.dsh/workspaces") },
      filesDir?.let { java.io.File(it, "home/tmp") },
      filesDir?.let { java.io.File(it, "home") },
      filesDir?.let { java.io.File(it, "usr/bin") },
      filesDir?.let { java.io.File(it, "usr/tmp") },
      cacheDir?.let { java.io.File(it, "attachments") },
      cacheDir?.let { java.io.File(it, "log-share") },
      externalDocuments?.let { java.io.File(it, "dshdata") },
    )
    for (dir in dirs) roots.add(dir.canonicalPath)
    for (ext in externalRoots) {
      val trimmed = ext.trim()
      if (trimmed.isNotEmpty()) roots.add(java.io.File(trimmed).canonicalPath)
    }
    roots.distinct()
  } catch (_: Exception) {
    emptyList()
  }

  /** 扩展后的阅读器/分享策略判定：硬黑名单永优先于允许根。 */
  internal fun isAllowedByExpandedPolicy(
    canonicalPath: String,
    filesDir: java.io.File?,
    cacheDir: java.io.File?,
    externalDocuments: java.io.File?,
    externalRoots: List<String>,
  ): Boolean {
    val filesRoot = try { filesDir?.canonicalPath } catch (_: Exception) { null }
    val normalizedExt = externalRoots.mapNotNull {
      try { java.io.File(it).canonicalPath } catch (_: Exception) { null }
    }.distinct()
    val roots = allowedRoots(filesDir, cacheDir, externalDocuments, normalizedExt)
    return ChooserAllowlist.isAllowedByPolicy(canonicalPath, roots, filesRoot, normalizedExt)
  }

  private fun isExpandedReaderAllowed(activity: MainActivity, file: java.io.File): Boolean {
    return try {
      val docs = android.os.Environment.getExternalStoragePublicDirectory(
        android.os.Environment.DIRECTORY_DOCUMENTS,
      )
      isAllowedByExpandedPolicy(
        canonicalPath = file.canonicalPath,
        filesDir = activity.filesDir,
        cacheDir = activity.cacheDir,
        externalDocuments = docs,
        externalRoots = externalStorageRoots(),
      )
    } catch (_: Exception) {
      false
    }
  }

  private fun openReaderViaChooser(activity: MainActivity, file: java.io.File, path: String): Boolean {
    val result = PathOpen.openChooser(
      activity,
      file.absolutePath,
      if (file.isDirectory) "folder" else "view",
    )
    val ok = try {
      org.json.JSONObject(result).optBoolean("ok", false)
    } catch (_: Exception) {
      false
    }
    if (ok) android.util.Log.i("dsh-image", "openNativePath ok: $path")
    else android.util.Log.w("dsh-image", "openNativePath rejected: $path -> $result")
    return ok
  }
  /** Path to protect during engine launch; does not create the directory or resolve links. */
  internal fun tmpWorkspacePath(context: Context): File =
    File(context.filesDir, "home/.dsh/workspaces/incoming")

}
