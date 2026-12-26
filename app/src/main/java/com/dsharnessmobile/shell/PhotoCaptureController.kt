package com.dsharnessmobile.shell

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.net.Uri
import android.widget.Toast
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import java.io.File
import org.json.JSONObject

/**
 * 拍照的 **Activity 作用域控制器**：权限 → 拉起系统相机 → 压缩 → 交给既有外部附件通路。
 *
 * 为什么控制器与 [PhotoCapture] 分家：registerForActivityResult 必须在 Activity 进入 STARTED
 * 之前注册（否则抛「LifecycleOwner is attempting to register while current state is RESUMED」），
 * 所以 launcher 只能是 Activity 的成员；而纯逻辑（命名/几何/清理/文案）留在 [PhotoCapture]，
 * 那些是纯 JVM 单测能直接断言的部分。
 *
 * **不弹二次窗**：shouldShowRequestPermissionRationale 为 true 时也不自己再弹一个系统框——
 * 用户要求「拒绝时返回明确错误码+文案」。壳侧只把真实 decision 交回页面，要不要给「去设置」
 * 入口由页面决定。
 */
internal class PhotoCaptureController(private val activity: MainActivity) {

  private companion object {
    // 跨 Activity 的恢复与原任务共享同一组占用标识。
    val inFlightRawNames: MutableSet<String> = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    // 顺序保证：上一张的清理结束后才准备下一张，清理不会扫到下一张新建的原图。
    val cameraIo = java.util.concurrent.Executors.newSingleThreadExecutor { task ->
      Thread(task, "dsh-camera-io").apply { isDaemon = true }
    }
  }

  /** 一次在途拍照的状态（单槽；并发请求直接回 CODE_BUSY）。 */
  private var pending: Pending? = null

  /** 在途请求：压缩与投递都在后台线程，靠 pending 判断要不要拦新请求。 */
  private data class Pending(
    val raw: File,
    val target: File,
    /** 受理时刻（毫秒）。恢复回来的记录带的是落盘时的值——过期判据要用它（issue #1389）。 */
    val startedAt: Long = System.currentTimeMillis(),
    val route: CameraCaptureRoute?,
    val reply: (String) -> Unit,
  )

  /** 当前语言判定（每条回执都取一次，页面切语言后新回执立刻跟随）。 */
  private val english: Boolean get() = UiText.isEnglish(activity)


  // ── 在途状态的落盘 / 恢复（issue #1007）──────────────────────────────────────

  /** 进程死亡后重放的回执：页面未就绪时留到 onPageFinished 再送（与 deliverNotifyRoute 同款）。 */
  private val deferredReceipts = DeferredPhotoReceipts()

  /**
   * **构造里不得读 `activity.cacheDir`**（P0 冷启崩溃）。
   *
   * 缺陷现场：本控制器由 MainActivity 的**字段初始化**建出
   * （`internal val photoCaptureController = PhotoCaptureController(this)`）。那一刻 Activity 还没跑完
   * attachBaseContext，`Context.getCacheDir()` 直接 NPE：
   * `FATAL: NullPointerException: 'android.content.Context.getCacheDir()' on a null object reference`
   * —— 任何包在全新安装后冷启必崩。旧实现在这里调 restorePendingState()，而它第一行就走
   * pendingStateFile() → activity.cacheDir。
   *
   * 时序约束与修法：
   *  - 构造必须留在字段初始化（ActivityResult launcher 要在 STARTED 之前注册）；
   *  - 但**恢复**改到 MainActivity.onCreate 里 super.onCreate 之后第一件事调 [restoreNow]。
   *    这仍早于任何相机结果投递——结果只能经 onNewIntent / onActivityResult 进来，两者都在
   *    onCreate 之后，所以「恢复早于结果」的保证不变。
   */
  init {
    // 刻意留空：此处 Context 尚未 attach，任何碰 cacheDir/filesDir 的初始化都必须走 restoreNow()。
  }

  /**
   * 在 MainActivity.onCreate（**super.onCreate 之后**）调用：此时 Context 已 attach，cacheDir 可用。
   * 幂等：没有在途状态时 restorePendingState() 只做一次 `isFile` 判断。
   */
  fun restoreNow() {
    restorePendingState()
    cameraIo.execute { restoreCaptured() }
  }

  /** 等待系统返回的记录不能自动投递。成功返回并移交的每个请求则可独立续传。 */
  private fun restoreCaptured() {
    val markers = PhotoCapture.capturedFiles(activity.filesDir) ?: return
    for (marker in markers) {
      try {
        val record = PhotoCapture.readCaptured(marker, activity.filesDir, activity.cacheDir)
        if (record == null) {
          LogCollector.log("dsh-photo", "captured recovery refused invalid record")
          activity.runOnUiThread {
            toast(UiText.t(activity, "无法验证拍照记录，已保留文件。", "Capture record could not be verified. Files retained."))
          }
          continue
        }
        val job = Pending(File(record.raw), File(record.target), record.startedAt, record.route) {
          payload -> queueReceipt(tagReceipt(payload, record.route))
        }
        finish(job, marker)
      } catch (e: Exception) {
        LogCollector.log("dsh-photo", "capture recovery deferred: " + e.javaClass.simpleName)
      }
    }
  }

  private fun pendingStateFile(route: CameraCaptureRoute?): File = if (route == null)
    PhotoCapture.pendingStateFile(activity.cacheDir) else PhotoCapture.routedPendingStateFile(activity.filesDir)

  private fun rawDir(routed: Boolean): File = if (routed) PhotoCapture.routedRawDir(activity.cacheDir) else PhotoCapture.rawDir(activity)
  private fun outputDir(routed: Boolean): File = if (routed) PhotoCapture.routedOutputDir(activity.cacheDir) else PhotoCapture.outputDir(activity)

  /** 受理时必须落盘；写失败则不拉起相机，避免丢失绑定后静默改投。 */
  private fun persistPendingState(job: Pending): Boolean {
    return try {
      AtomicFileReplace.writeText(
        pendingStateFile(job.route),
        PhotoCapture.encodePending(job.raw, job.target, job.startedAt, job.route),
      )
      true
    } catch (t: Throwable) {
      LogCollector.log("dsh-photo", "pending state persist failed: " + (t.message ?: t.javaClass.simpleName))
      false
    }
  }

  private fun clearPendingState(route: CameraCaptureRoute?) {
    try {
      pendingStateFile(route).delete()
    } catch (t: Throwable) {
      LogCollector.log("dsh-photo", "pending state clear failed: " + (t.message ?: t.javaClass.simpleName))
    }
  }

  /**
   * 把落盘的在途状态接回来。
   *
   * 三种结局：没有（正常启动）/ 可续上（等着相机结果）/ 已丢失（原图没了、超时或路径越界）。
   * 第三种必须回一条结构化失败 —— 页面在等 onPhotoCaptured，静默就是原缺陷本身。
   */
  private fun restorePendingState() {
    val routedFile = PhotoCapture.routedPendingStateFile(activity.filesDir)
    val legacyFile = PhotoCapture.pendingStateFile(activity.cacheDir)
    val routed = routedFile.isFile
    val file = if (routed) routedFile else legacyFile
    if (!file.isFile) return
    val text = runCatching { file.readText() }.getOrNull()
    val record = text?.let { PhotoCapture.decodePending(it) }
    if (record == null || (routed && record.route == null) || (!routed && record.route != null) || (routed && legacyFile.isFile)) {
      // An old APK may have created a separate pending capture while a routed one survived.
      // Neither Activity result may be assigned to the other; retain identifiable original bytes.
      val kept = mutableListOf<File>()
      PhotoCapture.preserveMalformedRaw(text, rawDir(routed))?.let(kept::add)
      if (routed && legacyFile.isFile) {
        PhotoCapture.preserveMalformedRaw(runCatching { legacyFile.readText() }.getOrNull(), rawDir(false))?.let(kept::add)
        legacyFile.renameTo(File(legacyFile.parentFile, legacyFile.name + ".invalid-" + System.currentTimeMillis()))
      }
      file.renameTo(File(file.parentFile, file.name + ".invalid-" + System.currentTimeMillis()))
      val detail = (listOf("pending-route-invalid") + kept.map { it.absolutePath }).joinToString(": ")
      val payload = JSONObject(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, detail))
      PhotoCapture.pendingRequestId(text)?.let { payload.put("requestId", it) }
      queueReceipt(payload.toString())
      toast(if (kept.isNotEmpty()) {
        // 新页面不认旧请求。原生提示独立给出恢复目录，不依赖可选的日志采集。
        if (english) "Not attached. Look for the original under the app’s cache/attachments/ folder." else "未附加照片。可在应用的 cache/attachments/ 下找回原图。"
      } else {
        if (english) "Camera recovery could not verify the target; photo not attached." else "拍照恢复无法确认原会话，未附加照片。"
      })
      return
    }
    val recovery = PhotoCapture.classifyPending(record, rawDir(routed), outputDir(routed), System.currentTimeMillis())
    when (recovery) {
      is PhotoCapture.PendingRecovery.None -> clearPendingState(record.route)
      is PhotoCapture.PendingRecovery.Resume -> {
        // 接着走既有的收尾路径：结果一到就压缩 + 投递 + 回执，与同进程内拍照完全同形。
        // issue #1390：回执必须走 queueReceipt（等页面注入桥），不能裸 pushToPage——
        // 冷启后相机很快返回时 evaluateJavascript 会打到尚未注入的 window.__dshBridge，
        // 回执消失、页面永远停在等待态。Lost 分支一直是这么做的，这里与之对齐。
        pending = Pending(
          raw = recovery.raw,
          target = recovery.target,
          startedAt = recovery.startedAt,
          route = recovery.route,
          reply = { payload -> queueReceipt(tagReceipt(payload, recovery.route)) },
        )
        LogCollector.log("dsh-photo", "pending capture restored: " + recovery.raw.name)
      }
      is PhotoCapture.PendingRecovery.Lost -> {
        if (recovery.reason == "stale") PhotoCapture.preserveMalformedRaw(text, rawDir(routed))
        clearPendingState(record.route)
        queueReceipt(
          tagReceipt(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, "pending-lost:" + recovery.reason), record?.route),
        )
      }
    }
  }

  /** 排队一条回执；页面未就绪就等 onPageFinished（[flushDeferredReceipt]）。 */
  private fun queueReceipt(payload: String) {
    deferredReceipts.offer(payload)
    flushDeferredReceipt()
  }

  /** 页面就绪时把排队中的回执送出去（MainActivity.onPageFinished 调用；不依赖页面先发起任何动作）。 */
  internal fun flushDeferredReceipt() {
    deferredReceipts.flush(activity.photoReceiptReady, ::pushToPage)
  }

  /** 相机返回。非 RESULT_OK 或没有产物 = 用户取消（CODE_CANCELLED）。 */
  private val cameraLauncher: ActivityResultLauncher<android.content.Intent> =
    activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
      // issue #1007：这里曾经是裸空判（pending ?: return）—— 进程被回收后新实例的 pending 是 null，
      // 而桥已经回过 {ok:true,accepted:true}，于是结果被静默丢弃、页面永远等不到 onPhotoCaptured。
      // 现在 pending 由落盘状态恢复（见 restorePending）；真拿不到就如实回一条结构化失败。
      val job = pending
      if (job == null) {
        queueReceipt(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, "capture-result-without-pending"))
        return@registerForActivityResult
      }
      pending = null
      if (result.resultCode != Activity.RESULT_OK) {
        clearPendingState(job.route)
        // 取消：原图（可能已建了 0 字节）直接删，不留垃圾。
        job.raw.delete()
        job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CANCELLED))
        return@registerForActivityResult
      }
      val marker = if (job.route != null) {
        try {
          PhotoCapture.confirmCapture(activity.filesDir,
            PhotoCapture.PendingRecord(job.raw.absolutePath, job.target.absolutePath, job.startedAt, job.route))
        } catch (e: Exception) {
          val kept = PhotoCapture.keepRaw(job.raw)
          LogCollector.log("dsh-photo", "capture state handoff failed: " + e.javaClass.simpleName)
          job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, kept.absolutePath))
          return@registerForActivityResult
        }
      } else {
        // 旧版没有可恢复的会话身份，只能在真实系统回调里交付。
        clearPendingState(null)
        null
      }
      finish(job, marker)
    }

  /** CAMERA 权限结果：授予则立刻拉起相机；拒绝则**明确报错**（不弹二次窗、不静默）。 */
  private val permissionLauncher: ActivityResultLauncher<String> =
    activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val job = pending
      if (job == null) return@registerForActivityResult
      if (!granted) {
        pending = null
        clearPendingState(job.route)
        job.raw.delete()
        job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_PERMISSION_DENIED))
        return@registerForActivityResult
      }
      launchCamera(job)
    }

  /**
   * 桥入口的同步受理壳：解析 action、立即返回 {ok:true,accepted:true}，最终结果稍后经
   * window.__dshBridge.onPhotoCaptured 推回页面。
   *
   * @param action 目前只有 capture。留参数是为了与 apkUpdate 同形：后续加「重拍 / 重开相机」
   *   之类的动作时不必再动桥面。
   * @returns 受理结果 JSON。ok 只表示**这次调用被受理**，不表示拍到了——拍的成败由回执定。
   */
  fun handleBridgeAction(action: String): String {
    val route = runCatching {
      val session = if (action == "capture") null else {
        val spec = JSONObject(action)
        require(spec.getString("action") == "capture")
        spec.getString("targetSessionId")
      }
      CameraCaptureRoute(java.util.UUID.randomUUID().toString(), session)
    }.getOrElse { return PhotoCapture.errorPayload(english, PhotoCapture.CODE_NOT_WIRED, "invalid capture action or target") }
    activity.runOnUiThread { capture(route) { payload -> pushToPage(tagReceipt(payload, route)) } }
    return JSONObject().put("ok", true).put("accepted", true).put("requestId", route.requestId).toString()
  }

  /** 发起一次拍照。最终结果走 [reply]（主线程回调）。 */
  private fun tagReceipt(payload: String, route: CameraCaptureRoute?): String =
    if (route == null) payload else JSONObject(payload).put("requestId", route.requestId).toString()

  private fun capture(route: CameraCaptureRoute, reply: (String) -> Unit) {
    if (activity.isFinishing || activity.isDestroyed) return
    val inFlight = pending
    if (inFlight != null) {
      // issue #1389：恢复回来的在途记录可能永远等不到相机结果（相机进程同死 / ROM 丢结果）。
      // 15 分钟窗口原来只在 classifyPending 里算一次、没有定时器 ⇒ pending 永不为 null，
      // 此后每次拍照都回 BUSY，只能重启应用。这里每次入口重算：过期就清掉并如实回一条失败，
      // 然后照常发起这一次拍照（用户不必再点一次）。
      if (!PhotoCapture.isPendingStale(inFlight.startedAt, System.currentTimeMillis())) {
        reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_BUSY))
        return
      }
      pending = null
      clearPendingState(inFlight.route)
      if (inFlight.raw.length() > 0L) PhotoCapture.keepRaw(inFlight.raw) else inFlight.raw.delete()
      inFlight.reply(
        PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, "pending-stale"),
      )
    }
    val names = PhotoCapture.namesFor(System.currentTimeMillis())
    // 即使系统时钟回拨，同一毫秒的两次请求也不能复用另一张照片的缓存。
    val suffix = "-" + route.requestId + ".jpg"
    val raw = File(rawDir(true), names.first.removeSuffix(".jpg") + suffix)
    val target = File(outputDir(true), names.second.removeSuffix(".jpg") + suffix)
    val job = Pending(raw = raw, target = target, route = route, reply = reply)
    pending = job
    cameraIo.execute {
      // 相机启动前仍需持久化（#1007）；磁盘写不再阻塞 WebView 或主线程。
      val persisted = persistPendingState(job)
      activity.runOnUiThread {
        if (pending !== job || activity.isFinishing || activity.isDestroyed) return@runOnUiThread
        if (!persisted) {
          pending = null
          job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, "pending-state-write-failed"))
          return@runOnUiThread
        }
        if (ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
          launchCamera(job)
        } else {
          try {
            permissionLauncher.launch(Manifest.permission.CAMERA)
          } catch (t: Exception) {
            pending = null
            clearPendingState(job.route)
            job.reply(PhotoCapture.errorPayload(english, PhotoCapture.classifyLaunchFailure(t), t.message))
          }
        }
      }
    }
  }

  /** 真正拉起相机；启动失败按异常类型归类（不可用 / 被占用 / 权限）。 */
  private fun launchCamera(job: Pending) {
    val cameraPackage = PhotoCapture.resolveCameraPackage(activity)
    if (cameraPackage == null) {
      pending = null
      clearPendingState(job.route)
      job.raw.delete()
      job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_UNAVAILABLE))
      return
    }
    val intent = try {
      PhotoCapture.captureIntent(activity, job.raw, cameraPackage)
    } catch (t: Throwable) {
      pending = null
      clearPendingState(job.route)
      job.raw.delete()
      job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_UNAVAILABLE, t.message))
      return
    }
    try {
      cameraLauncher.launch(intent)
    } catch (t: Throwable) {
      pending = null
      clearPendingState(job.route)
      job.raw.delete()
      job.reply(PhotoCapture.errorPayload(english, PhotoCapture.classifyLaunchFailure(t), t.message))
      return
    }
    // 不等清缓存再开相机。保留当前相机写入的原图和仍在压缩的照片（#1387）。
    val protected = synchronized(inFlightRawNames) { inFlightRawNames.toSet() + job.raw.name }
    cameraIo.execute {
      val saved = runCatching {
        val markers = PhotoCapture.capturedFiles(activity.filesDir) ?: return@execute
        markers.flatMap { marker ->
          val record = PhotoCapture.readCaptured(marker, activity.filesDir, activity.cacheDir) ?: return@execute
          listOf(File(record.raw).name, File(record.target).name)
        }
      }.getOrNull() ?: return@execute
      PhotoCapture.sweepOld(outputDir(job.route != null), rawDir(job.route != null), exclude = protected + saved)
    }
  }

  /** 转码、复制、入队任一边界被中断时，从当前已发布的最远一步继续。 */
  private fun finish(job: Pending, marker: File?) {
    if (!inFlightRawNames.add(job.raw.name)) return
    cameraIo.execute {
      try {
        if (marker != null) {
          if (!marker.isFile) return@execute
          AtomicFileReplace.syncParentDir(marker)
        }
        val staged = job.route?.let { FileIncoming.stagedCameraFile(FileIncoming.tmpWorkspace(activity), it) }
        val bytes = when {
          staged != null -> staged.length()
          marker != null && job.target.isFile && job.target.length() > 0L -> job.target.length()
          job.raw.isFile && job.raw.length() > 0L -> PhotoCapture.compress(job.raw, job.target)
          else -> {
            marker?.delete()
            activity.runOnUiThread { job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED)) }
            return@execute
          }
        }
        if (bytes == null || bytes <= 0L) {
          val kept = PhotoCapture.keepRaw(job.raw)
          if (kept != job.raw) marker?.delete()
          val payload = PhotoCapture.errorPayload(english, PhotoCapture.CODE_COMPRESS_FAILED, kept.absolutePath)
          activity.runOnUiThread { job.reply(payload) }
          return@execute
        }
        val admitted = FileIncoming.reserveCopy().use { deliver(job, bytes, staged) }
        if (admitted) {
          // 到此队列已有原会话和稳定文件名。即使在清理前进程死亡，重放仍是同一个 requestId。
          if (marker != null && marker.delete()) AtomicFileReplace.syncParentDir(marker)
          job.raw.delete()
        } else if (marker == null) {
          PhotoCapture.keepRaw(job.raw)
        }
      } catch (e: Exception) {
        LogCollector.log("dsh-photo", "capture completion deferred: " + e.javaClass.simpleName)
        activity.runOnUiThread { job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED)) }
      } finally {
        inFlightRawNames.remove(job.raw.name)
      }
    }
  }

  /**
   * 把成品交给**既有**外部附件 hand-off 通路。
   *
   * 为什么必须先拷进临时工作区：dsh-android-file-open 的 enqueueSession 用
   * safeResolveInside(tmpWorkspace, path) 做边界断言——cacheDir 下的路径一律被判
   * 「路径不在临时工作区内」，投递会以 HTTP 200 + ok:false 静默失败（正是那条通路反复
   * 踩过的形态）。所以这里走它的 copyIn：content Uri → 拷贝进工作区 → 入队。
   * 我们自己不拼那条投递链，只喂它一个它认得的 Uri。
   */
  private fun deliver(job: Pending, bytes: Long, staged: File?): Boolean {
    val copied = staged ?: try {
      val uri: Uri = PhotoCapture.uriFor(activity, job.target)
      FileIncoming.copyIn(activity, uri, job.route)
    } catch (_: Throwable) {
      null
    }
    if (copied == null) {
      // 成品还在（cacheDir），如实说清「已拍好但没能送进会话」，不谎报成功。
      val payload = PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, job.target.absolutePath)
      activity.runOnUiThread { job.reply(payload) }
      return false
    }
    // 交给既有投递链（待发清单 + 重试 + 引擎受理），但**声明来源是 camera**：
    // 外部分享的语义是「强制新会话」（PRD F5.2，那时可能根本没有当前会话），而拍照是用户在
    // 会话 A 里主动点的——意图就是「加进我现在这个会话」。不声明来源，引擎侧只能按外部分享
    // 处理，成品就进了新会话（缺陷 1）。
    val admitted = FileIncoming.processIncomingPath(activity, copied, { title, text ->
      toast(title + "：" + text)
    }, FileIncoming.ORIGIN_CAMERA, job.route)
    if (!admitted) {
      val payload = PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, copied.absolutePath)
      activity.runOnUiThread { job.reply(payload) }
      return false
    }
    val longEdge = try {
      val opts = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
      android.graphics.BitmapFactory.decodeFile(copied.absolutePath, opts)
      maxOf(0, opts.outWidth, opts.outHeight)
    } catch (_: Throwable) {
      0
    }
    val payload = PhotoCapture.okPayload(copied.absolutePath, bytes, longEdge)
    activity.runOnUiThread { job.reply(payload) }
    return true
  }

  /**
   * 把回执推给页面（主线程）。
   *
   * 为什么用进程内回调 window.__dshBridge.onPhotoCaptured 而不是轮询：
   * 拍照是一次性事件（不像更新有持续状态可读），轮询要凭空塞一个状态机却没人为它负责。
   * 目标对象与既有 onDirectoryPicked 同款，页面侧已有对应写法。
   */
  private fun pushToPage(payload: String) {
    activity.runOnUiThread {
      if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
      try {
        activity.webView.evaluateJavascript(
          "window.__dshBridge?.onPhotoCaptured?.(" + jsString(payload) + ")",
          null,
        )
      } catch (_: Throwable) {
        // WebView 正在销毁：页面已不可达，回执丢弃（不崩溃）。
      }
    }
  }

  /** 非桥路径的可见回执（投递失败提示）；Activity 已销毁时静默。 */
  private fun toast(text: String) {
    activity.runOnUiThread {
      try {
        Toast.makeText(activity, text, Toast.LENGTH_SHORT).show()
      } catch (_: Throwable) {
        // 没有可展示的宿主：回执仍走 pushToPage。
      }
    }
  }
}

/** Main-thread only: Android may deliver a second Activity result before the cold WebView is ready. */
internal class DeferredPhotoReceipts {
  private val pending = java.util.ArrayDeque<String>()
  fun offer(payload: String) { pending.addLast(payload) }
  fun flush(ready: Boolean, send: (String) -> Unit) {
    if (!ready) return
    while (pending.isNotEmpty()) send(pending.removeFirst())
  }
}
