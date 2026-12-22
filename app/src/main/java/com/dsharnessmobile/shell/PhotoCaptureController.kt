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
        clearPendingState(record.route)
        queueReceipt(
          tagReceipt(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, "pending-lost:" + recovery.reason), record?.route),
        )
      }
    }
  }

  /**
   * 正在被压缩线程读取的原图文件名（issue #1387）。
   *
   * 连拍的时序：第一张相机返回 → `pending` 立刻放开（用户马上能拍第二张）→ 后台线程还在压缩；
   * 第二张的 `capture()` 会先跑 `sweepOld`，keep=0 会把第一张的原图当垃圾清掉。这里把在途名字
   * 交给清理侧排除，既保住第一张，也不把压缩串行化（第二张照样能马上拍）。
   */
  private val inFlightRawNames: MutableSet<String> =
    java.util.Collections.synchronizedSet(mutableSetOf<String>())

  /** 排队一条回执；页面未就绪就等 onPageFinished（[flushDeferredReceipt]）。 */
  private fun queueReceipt(payload: String) {
    deferredReceipts.offer(payload)
    flushDeferredReceipt()
  }

  /** 页面就绪时把排队中的回执送出去（MainActivity.onPageFinished 调用；不依赖页面先发起任何动作）。 */
  internal fun flushDeferredReceipt() {
    deferredReceipts.flush(activity.webViewReady, ::pushToPage)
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
      clearPendingState(job.route)
      if (result.resultCode != Activity.RESULT_OK) {
        // 取消：原图（可能已建了 0 字节）直接删，不留垃圾。
        job.raw.delete()
        job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CANCELLED))
        return@registerForActivityResult
      }
      finish(job)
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
      inFlight.raw.delete()
      inFlight.reply(
        PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, "pending-stale"),
      )
    }
    val names = PhotoCapture.namesFor(System.currentTimeMillis())
    val raw = File(rawDir(true), names.first)
    val target = File(outputDir(true), names.second)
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
      PhotoCapture.sweepOld(outputDir(job.route != null), rawDir(job.route != null), exclude = protected)
    }
  }

  /**
   * 拍完之后的收尾：压缩（后台线程）→ 删原图 → 交给外部附件通路 → 回执。
   *
   * 顺序有意如此：**先压缩再投递**。先把原图丢进 hand-off 会让会话里出现那张 4000px 的原图，
   * 而用户要的是压缩后的成品；反过来（先投递后压缩）则要靠「替换」语义去改已入队的条目，
   * 那条通路没有这个能力。
   */
  private fun finish(job: Pending) {
    // 相机回调已清理本次状态；后台不得再删除新拍照的状态。
    if (!job.raw.isFile || job.raw.length() <= 0L) {
      job.raw.delete()
      job.reply(PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED))
      return
    }
    // issue #1387：先登记再起线程（起线程之后再登记会有窗口期让并发的 sweepOld 抢在前面）。
    inFlightRawNames.add(job.raw.name)
    Thread({
      try {
        val bytes = PhotoCapture.compress(job.raw, job.target)
        if (bytes == null || bytes <= 0L) {
          // 压缩失败：**保留原图**（用户刚拍的那张是唯一副本，不能丢）。这里真的改名落进
          // 保留位（issue #995）：只「不删」的话它和「拍完就删」的普通原图同名同形，下一次
          // 拍照的 sweepOld 会把它当垃圾清掉——承诺必须落成磁盘上可判定的事实。
          val kept = PhotoCapture.keepRaw(job.raw)
          val payload = PhotoCapture.errorPayload(
            UiText.isEnglish(activity), PhotoCapture.CODE_COMPRESS_FAILED, kept.absolutePath,
          )
          activity.runOnUiThread { job.reply(payload) }
          return@Thread
        }
        // 压缩成功 → 原图使命完成（用户要求「原图可删」）。
        job.raw.delete()
        deliver(job, bytes)
      } finally {
        // 无论成败都要注销：留在集合里会让同名原图永远清不掉（名字带时间戳，实际是泄漏）。
        inFlightRawNames.remove(job.raw.name)
      }
    }, "dsh-photo-capture").apply { isDaemon = true }.start()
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
  private fun deliver(job: Pending, bytes: Long) {
    val copied = try {
      val uri: Uri = PhotoCapture.uriFor(activity, job.target)
      FileIncoming.copyIn(activity, uri, job.route)
    } catch (_: Throwable) {
      null
    }
    if (copied == null) {
      // 成品还在（cacheDir），如实说清「已拍好但没能送进会话」，不谎报成功。
      val payload = PhotoCapture.errorPayload(english, PhotoCapture.CODE_CAMERA_FAILED, job.target.absolutePath)
      activity.runOnUiThread { job.reply(payload) }
      return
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
      return
    }
    val longEdge = try {
      val opts = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
      android.graphics.BitmapFactory.decodeFile(job.target.absolutePath, opts)
      maxOf(opts.outWidth, opts.outHeight)
    } catch (_: Throwable) {
      0
    }
    val payload = PhotoCapture.okPayload(copied.absolutePath, bytes, longEdge)
    activity.runOnUiThread { job.reply(payload) }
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
