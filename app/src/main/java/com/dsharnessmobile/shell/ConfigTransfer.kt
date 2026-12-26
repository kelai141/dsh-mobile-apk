package com.dsharnessmobile.shell

import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import android.util.Log
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import java.io.File

/** 本文件职责：配置导入导出纯逻辑（settings.yaml 复制/校验）+ 文件选择/SAF 控制器
 *  （目录 SAF 选择、<input type=file>/图片桥选择——均自 MainActivity 拆出；
 *  ActivityResult 注册时序不变：仍在 Activity 字段初始化阶段完成）。 */

/**
 * 0.13.1 W4：配置导出/导入纯逻辑。
 * 导出：私有 DSH_HOME 的 settings.yaml -> Documents/dshdata/exports/config/settings.yaml。
 * 引擎读的是私有目录（外部改共享副本无效，v0.10.5 布局），本通道提供安全的手改通道：
 * 导出 -> 文件管理器编辑 -> 导入。settings.yaml 不含凭据（API key 在私有 deepseek-key.txt）。
 * 同步执行（JavascriptInterface 专用线程，阻塞 IO 无碍）。
 */
internal class ConfigTransfer(private val homeDir: File, private val dshDataDir: File) {

  /** 导出私有 settings.yaml 到共享 exports/config/。返回 JSON {ok, path?, error?}。 */
  fun exportToShared(): String {
    return try {
      val src = File(homeDir, ".dsh/settings.yaml")
      if (!src.exists()) return """{"ok":false,"error":"settings.yaml 不存在（引擎尚未初始化？）"}"""
      val dstDir = File(File(dshDataDir, "exports"), "config")
      dstDir.mkdirs()
      val dst = File(dstDir, "settings.yaml")
      // 唯一临时名 + fsync + 原子发布（#1057）：固定名 tmp 并发导出会互相踩，无 fsync 则
      // 可能把还没落盘的半份配置当新值发布出去。
      AtomicFileReplace.writeText(dst, src.readText())
      LogCollector.log("dsh-shell", "config exported to " + dst.absolutePath)
      """{"ok":true,"path":"${dst.absolutePath.replace("\\", "\\\\")}"}"""
    } catch (t: Throwable) {
      Log.w("dsh-shell", "config export failed", t)
      """{"ok":false,"error":"${(t.message ?: "导出失败").replace("\"", "'")}"}"""
    }
  }

  /** 导入共享 exports/config/settings.yaml 到私有 DSH_HOME（引擎 chokidar 热加载）。返回 JSON 同上。 */
  fun importFromShared(): String {
    return try {
      val src = File(File(dshDataDir, "exports"), "config/settings.yaml")
      if (!src.exists()) return """{"ok":false,"error":"未找到 exports/config/settings.yaml（请先导出）"}"""
      val dst = File(homeDir, ".dsh/settings.yaml")
      // 导入前留一份私有侧备份（防误导入坏配置后无法回退）。
      if (dst.exists()) {
        val bak = File(dst.parentFile, "settings.yaml.import-backup")
        dst.copyTo(bak, overwrite = true)
      }
      val bytes = src.readBytes()
      AtomicFileReplace.writeBytes(dst, bytes)
      LogCollector.log("dsh-shell", "config imported from " + src.absolutePath)
      """{"ok":true,"path":"${dst.absolutePath.replace("\\", "\\\\")}","hint":"引擎会热加载；若未生效请开发者选项里重启引擎"}"""
    } catch (t: Throwable) {
      Log.w("dsh-shell", "config import failed", t)
      """{"ok":false,"error":"${(t.message ?: "导入失败").replace("\"", "'")}"}"""
    }
  }
}

/**
 * SAF 目录选择控制器（带 All Files Access 引导；自 MainActivity 拆出）：
 * 外部工作区要求 bash 进程能直接访问所选真实路径；无权限时先跳系统授权页并提示页面侧重试。
 *
 * #120（2026-09）+ SAF 路由修订（2026-09-05，docs/ANDROID10-SAF-ROUTING.md）：
 * - SDK 26-28（无分区存储）：运行时 READ/WRITE 授权后走 SAF（真实路径直接可用）；
 * - SDK 29（Android 10）：同样走 SAF 文件夹授权（takePersistable 持久化）+ ADB 授权链
 *   appop LEGACY_STORAGE 解锁 raw 写（方案 B，MainActivity.unlockLegacyStorageApi29）。
 *   历史注记：本分支曾按 #120 结论显式拒绝（reason=android-10），后经源码核实该拒绝
 *   分支为不可达死代码（SDK>=26 恒真）——实际行为一直是放行 SAF，现按方案 A/B 显式化。
 *   appop 在厂商 ROM 的生效性待真机验证（Phase 5 API 29 行）。
 */
internal class DirectoryPickerController(private val activity: MainActivity) {
  private val main = android.os.Handler(android.os.Looper.getMainLooper())
  private val picks = DirectoryPickState()
  private var timeout: Runnable? = null
  private var launcher: androidx.activity.result.ActivityResultLauncher<*>? = null
  private var dialog: android.app.AlertDialog? = null
  private var guidePermissionPending = false
  private val storagePermissions = arrayOf(
    android.Manifest.permission.READ_EXTERNAL_STORAGE,
    android.Manifest.permission.WRITE_EXTERNAL_STORAGE,
  )

  /** JS 接口可能来自 WebView 桥线程。只跨线程携带请求标识和文档代次。 */
  fun pickDirectoryWithPermissionCheck(callbackId: String) {
    val document = picks.document
    main.post {
      if (document != picks.document || !canReply()) return@post
      val request = if (guidePermissionPending) null else picks.begin(callbackId, document)
      if (request == null) {
        if (picks.current?.callback != callbackId) reply(callbackId, null)
        return@post
      }
      timeout = Runnable { finish(request, null) }.also { main.postDelayed(it, 5 * 60_000L) }
      guarded(request) {
        val sdk = android.os.Build.VERSION.SDK_INT
        when {
          sdk >= 30 && !android.os.Environment.isExternalStorageManager() -> {
            if (showSettings(request)) {
              activity.webView.evaluateJavascript("window.__dshBridge?.onPermissionRequired?.()", null)
            }
          }
          sdk == 29 || (sdk <= 28 && storagePermissions.any {
            activity.checkSelfPermission(it) != android.content.pm.PackageManager.PERMISSION_GRANTED
          }) -> askPermission(request)
          else -> chooseDirectory(request)
        }
      }
    }
  }

  private fun canReply(): Boolean = !activity.isFinishing && !activity.isDestroyed &&
    activity.webViewReady && isEngineSource(activity.webView.url.orEmpty())

  private fun guarded(request: DirectoryPickState.Request, action: () -> Unit) {
    if (!picks.active(request)) return
    try {
      if (canReply()) action() else finish(request, null, publish = false)
    } catch (e: Exception) {
      Log.w("dsh-shell", "directory selection failed", e)
      finish(request, null)
    }
  }

  /** 每次系统启动器绑定自己的请求。旧页面的迟到结果不能认领后来恰好同名的回调。 */
  private fun chooseDirectory(request: DirectoryPickState.Request) {
    request.path = null
    val picker = activity.activityResultRegistry.register(
      "directory-" + java.util.UUID.randomUUID(), ActivityResultContracts.OpenDocumentTree(),
    ) { uri ->
      guarded(request) {
        releaseLauncher()
        if (uri == null) {
          finish(request, null)
        } else {
          try {
            activity.contentResolver.takePersistableUriPermission(
              uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
            )
          } catch (_: SecurityException) {
            // 不支持持久化授权的提供者仍须经过真实路径的写探测。
          }
          if (android.os.Build.VERSION.SDK_INT == 29) activity.unlockLegacyStorageApi29()
          settlePickedPath(request, AndroidBridge.resolvePickedPath(uri))
        }
      }
    }
    launcher = picker
    picker.launch(null)
  }

  private fun askPermission(request: DirectoryPickState.Request) {
    val permission = activity.activityResultRegistry.register(
      "directory-permission-" + java.util.UUID.randomUUID(), ActivityResultContracts.RequestMultiplePermissions(),
    ) { grants ->
      guarded(request) {
        releaseLauncher()
        val path = request.path
        when {
          !storagePermissions.all { grants[it] == true } ->
            finish(request, MainActivity.PICK_REFUSED_PREFIX + "permission-denied")
          path != null -> settlePickedPath(request, path)
          else -> chooseDirectory(request)
        }
      }
    }
    launcher = permission
    permission.launch(storagePermissions)
  }

  private fun releaseLauncher() {
    val previous = launcher
    launcher = null
    // ActivityResultRegistry 在分发回调返回后才移除 launched key。
    // 下一轮主线程再注销，避免动态 key 永久留在 savedInstanceState。
    if (previous != null) main.post { previous.unregister() }
  }

  private fun settlePickedPath(request: DirectoryPickState.Request, path: String) {
    request.path = path
    val sdk = android.os.Build.VERSION.SDK_INT
    Thread({
      val verdict = try {
        // issue #1234：共享存储根按**当前用户**取（多用户设备上 user 10 的根是 /storage/emulated/10），
        // 不能再写死 user 0 —— 否则 user 10 下合法的自选目录会被判「不在共享存储」。
        val sharedRoot = try {
          android.os.Environment.getExternalStorageDirectory()?.absolutePath.orEmpty()
        } catch (_: Throwable) {
          ""
        }
        val shared = WorkspacePickGate.isSharedStoragePath(path, sharedRoot)
        WorkspacePickGate.evaluate(
          sdkInt = sdk,
          permissionGranted = WorkspacePickGate.storagePermissionGranted(
            sdkInt = sdk,
            hasAllFilesAccess = { sdk >= 30 && android.os.Environment.isExternalStorageManager() },
            hasWritePermission = {
              activity.checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
                android.content.pm.PackageManager.PERMISSION_GRANTED
            },
          ),
          sharedStoragePath = shared,
          probeWritable = shared && WorkspacePickGate.probeWritable(File(path)),
        )
      } catch (t: Throwable) {
        // 探测本身炸了按「不可写」处理（安全方向）：绝不让异常变成放行。
        Log.w("dsh-shell", "workspace pick probe failed", t)
        WorkspacePickVerdict.BLOCKED_UNWRITABLE
      }
      main.post { guarded(request) { applyPickVerdict(request, path, verdict) } }
    }, "dsh-directory-probe").apply { isDaemon = true }.start()
  }

  private fun applyPickVerdict(request: DirectoryPickState.Request, path: String, verdict: WorkspacePickVerdict) {
    val route = WorkspacePickGate.routeOf(verdict, android.os.Build.VERSION.SDK_INT)
    if (route == WorkspacePickRoute.PROCEED) {
      finish(request, path)
      return
    }
    val zh = !UiText.isEnglish(activity)
    dialog = android.app.AlertDialog.Builder(activity)
      .setTitle(WorkspacePickGate.dialogTitle(zh))
      .setMessage(WorkspacePickGate.dialogMessage(verdict, path, zh))
      .setPositiveButton(WorkspacePickGate.primaryActionLabel(route, zh)) { _, _ ->
        guarded(request) {
          when (route) {
            WorkspacePickRoute.ALL_FILES_ACCESS_SCREEN -> showSettings(request)
            WorkspacePickRoute.RUNTIME_PERMISSION_DIALOG -> askPermission(request)
            WorkspacePickRoute.CHOOSE_AGAIN -> chooseDirectory(request)
            WorkspacePickRoute.PROCEED -> finish(request, path)
          }
        }
      }
      .setNegativeButton(WorkspacePickGate.secondaryActionLabel(zh)) { _, _ -> finish(request, null) }
      .setOnCancelListener { finish(request, null) }
      .show()
  }

  private fun showSettings(request: DirectoryPickState.Request): Boolean {
    request.awaitingSettings = true
    if (openAllFilesAccessSettings()) return true
    finish(request, null)
    return false
  }

  /** 普通 onResume 不能结算仍在选目录、等系统权限或异步探测中的请求。 */
  fun settlePendingOnResume() {
    val request = picks.resumeSettings() ?: return
    guarded(request) {
      val path = request.path
      when {
        path != null -> settlePickedPath(request, path)
        android.os.Build.VERSION.SDK_INT >= 30 && android.os.Environment.isExternalStorageManager() ->
          chooseDirectory(request)
        else -> finish(request, null)
      }
    }
  }

  /** 正常返回、拒绝、弹窗取消、异常、超时和文档失效共用一次结算。先释放再触发 JS。 */
  private fun finish(request: DirectoryPickState.Request, value: String?, publish: Boolean = true) {
    if (!picks.finish(request)) return
    timeout?.let { main.removeCallbacks(it) }
    timeout = null
    releaseLauncher()
    val previousDialog = dialog
    dialog = null
    runCatching { previousDialog?.dismiss() }
    if (publish && canReply()) reply(request.callback, value)
  }

  private fun reply(callback: String, value: String?) {
    try {
      activity.webView.evaluateJavascript(
        "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callback) + ", " + (value?.let(::jsString) ?: "null") + ")",
        null,
      )
    } catch (e: Exception) {
      Log.w("dsh-shell", "directory result delivery failed", e)
    }
  }

  fun onDocumentChanged() {
    picks.current?.let { finish(it, null, publish = false) }
    picks.invalidate()
  }

  fun cancelTtl() = onDocumentChanged()

  /** 设置页和启动引导页使用独立结果处理，不能误消费 JS 的选择请求。 */
  private val storagePermLauncher =
    activity.registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
      guidePermissionPending = false
      if (android.os.Build.VERSION.SDK_INT < 30) activity.notifyLegacyStorageResult()
      val granted = storagePermissions.all { grants[it] == true }
      val permanent = grants.any { (key, allowed) -> !allowed && !activity.shouldShowRequestPermissionRationale(key) }
      toastIfPossible(when {
        granted -> UiText.t(activity, "存储权限已授予", "Storage permission granted.")
        permanent -> UiText.t(activity, "存储权限已被拒绝且不再询问，请在系统设置中授权。", "Storage access denied permanently. Grant it in Settings.")
        else -> UiText.t(activity, "暂时无法读写公共目录，可再次授权存储。", "Storage permission denied. You can try again.")
      })
      activity.guideRenderer.refreshGuideMeta()
    }

  fun requestStorageGrant() {
    if (picks.current != null || guidePermissionPending) return
    when (PublicRepoProvision.grantRoute(android.os.Build.VERSION.SDK_INT)) {
      PublicRepoProvision.GrantRoute.ALL_FILES_ACCESS_SCREEN -> openAllFilesAccessSettings()
      PublicRepoProvision.GrantRoute.RUNTIME_STORAGE_PERMISSION -> {
        guidePermissionPending = true
        try {
          storagePermLauncher.launch(storagePermissions)
        } catch (e: Exception) {
          guidePermissionPending = false
          toastIfPossible(UiText.t(activity, "无法请求存储权限", "Could not request storage permission."))
          Log.w("dsh-storage", "storage permission launch failed", e)
        }
      }
    }
  }

  fun openAllFilesAccessSettings(): Boolean {
    if (android.os.Build.VERSION.SDK_INT < 30) return false
    try {
      activity.startActivity(
        Intent(android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)
          .setData(Uri.parse("package:" + activity.packageName)),
      )
    } catch (_: Exception) {
      try {
        activity.startActivity(Intent(android.provider.Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
      } catch (e: Exception) {
        toastIfPossible(UiText.t(activity, "系统没有提供「所有文件访问」设置页，请到应用信息中授权。",
          "All files access is unavailable. Grant access in App info."))
        Log.w("dsh-storage", "no All-Files-Access entry on this ROM", e)
        return false
      }
    }
    return true
  }

  private fun toastIfPossible(msg: String) {
    runCatching { android.widget.Toast.makeText(activity, msg, android.widget.Toast.LENGTH_LONG).show() }
  }
}

/** 仅主线程改变当前请求。桥线程只能读取文档代次，以便丢弃排队期间已失效的请求。 */
internal class DirectoryPickState {
  class Request(val callback: String, val document: Long) {
    var path: String? = null
    var awaitingSettings = false
  }

  @Volatile var document = 0L
    private set
  var current: Request? = null
    private set

  fun begin(callback: String, generation: Long): Request? {
    if (current != null || generation != document) return null
    return Request(callback, generation).also { current = it }
  }

  fun active(request: Request): Boolean = current === request && document == request.document

  fun resumeSettings(): Request? {
    val request = current?.takeIf { it.awaitingSettings } ?: return null
    request.awaitingSettings = false
    return request
  }

  fun finish(request: Request): Boolean {
    if (!active(request)) return false
    current = null
    request.path = null
    request.awaitingSettings = false
    return true
  }

  fun invalidate() {
    current?.let { finish(it) }
    document++
  }
}

/**
 * 系统文件选择控制器（自 MainActivity 拆出）：
 * - <input type=file> 上传（onShowFileChooser → 文档/相册选择器）
 *
 * 2026-09-10（追上游 0.1.5）：上游自带附件入口（回形针 → 系统文件选择器 → 官方
 * 上传接口），我们注入的「上传图片」菜单项与其 bridge 图片回传链（onImagePicked）
 * 一并退役；accept 为 image 类型时的相册分支仍在（上游若有图片专用入口就靠它）。
 */
/**
 * accept 声明的分类（纯逻辑，可离线单测）。
 *
 * 为什么单独抽出来：分流口径直接决定用户看到「相册」还是「文件选择器」，属于**用户可见行为**，
 * 必须有断言锁住。放在 Activity 里就只能靠装机手测，而这类回归恰恰最容易在改动中无声回退
 * （0.13.7fx-1 就是这么把相册分支删掉的）。
 */
internal object AcceptRouting {
  /**
   * 声明是否「纯图片」——只含图片类型时进相册。
   *
   * 判据刻意保守：出现任何非图片 token（如全部文件通配、扩展名）都退回 SAF 文档选择器，
   * 因为混合声明下用户要的是「能挑到那个非图片文件」，送进相册会看不到它。
   * 注意本行以上属块注释，不要在此写斜杠加星号的字面量（Kotlin 块注释会嵌套）。
   */
  fun isImageOnly(declared: List<String>): Boolean =
    declared.isNotEmpty() && declared.all { it.equals("image/*", ignoreCase = true) || it.startsWith("image/", ignoreCase = true) }
}

internal class MediaPickController(private val activity: MainActivity) {

  // 文件上传（<input type=file> → WebView onShowFileChooser → 系统文件选择器）。
  // 与目录选择（DirectoryPickerController，工作区用）分离：多选、任意类型。
  private var filePathCallback: ValueCallback<Array<Uri>>? = null
  private var legacyPicker: LegacyAttachmentPicker? = null
  private val legacyReadPermission =
    activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) {
      legacyPicker?.refresh()
    }

  private val filePicker =
    activity.registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
      deliver(uris)
    }

  /**
   * 相册选择器（0.14.0 用户实报修正：「上传图片」跳到了文件选择器，而不是相册）。
   *
   * 真因：0.13.7fx-1 为了修「空 accept 落到受限『近期的图片』视图」把**相册分支整个删掉**，
   * 所有类型一律走 SAF 文档选择器。适配层那侧「上传图片」把 accept 正确设成图片通配，
   * 壳侧却不再看它——于是两个入口打开的是同一个界面，用户看到的正是「俩控件都跳文件 picker」。
   *
   * 注意两者不是同一件事：
   *   - 当年的缺陷是 **accept 为空**时传了空 MIME 数组，DocumentsUI 落到受限视图；
   *   - 现在是**显式图片类型**，本来就该进相册——把它送回 SAF 是把「放宽兜底」误用成了「统一入口」。
   *
   * PickMultipleVisualMedia：API 33+ 走系统照片选择器，更低版本回落 ACTION_GET_CONTENT 的图片类型，
   * 两者都是用户认知里的「相册」，且仍是多选、仍由上游 addFiles 收口。
   * 注意 Kotlin 块注释会嵌套，本注释内不得再写斜杠加星号的字面量（会开一个关不掉的嵌套注释）。
   */
  private val imagePicker =
    activity.registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { uris ->
      deliver(uris)
    }

  /** 统一把选择结果交回 WebView；空选择必须回 null（回空数组会让 <input> 停在 pending）。 */
  private fun deliver(uris: List<Uri>) {
    val callback = filePathCallback
    filePathCallback = null
    legacyPicker = null
    if (callback != null) {
      callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }
  }


  /** WebView onShowFileChooser 委托（自 MainActivity.configureWebView 迁入）。 */
  fun handleFileChooser(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
    // 文件上传走系统文件选择器；directoryPicker 是目录选择（工作区用），两者分离。
    //
    // 分流口径（0.14.0 用户实报修正）：**显式图片类型走相册，其余走 SAF 文档选择器**。
    //
    // 0.13.7fx-1（apk #160）当年为了修「空 accept → 受限『近期的图片』视图」（实测 MuMu/Android 15
    // DocumentsUI：空 MIME 数组只有 最近/大型文件/本周 三个筛选项、没有根目录抽屉）而把相册分支
    // **整个删掉**，改成一律 SAF + 显式 ["*/*"]。那个修法对「accept 为空」是对的，但对
    // 「accept 显式声明为图片」是**误伤**：用户点「上传图片」期待相册，却被送进文件选择器——
    // 两个入口打开同一界面（用户原话「俩控件跳转都是跳到了文件 picker 而不是一个文件一个相册」）。
    //
    // 现在回到按声明分流，但保留当年的兜底：只有**真的没声明**或声明非图片时才用 */*。
    if (filePathCallback != null) {
      callback.onReceiveValue(null)
      return true
    }
    val declared = (params.acceptTypes ?: emptyArray()).flatMap { it.split(',') }.map { it.trim() }.filter { it.isNotEmpty() }
    filePathCallback = callback
    if (AcceptRouting.isImageOnly(declared)) {
      try {
        imagePicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
      } catch (_: android.content.ActivityNotFoundException) {
        deliver(emptyList())
      }
      return true
    }
    // apk #182-1：页面可能给**扩展名型** accept（`accept=".pdf"`），原样交给 DocumentsUI 它认不出
    // （列表里看不到 pdf）。逐 token 归一化：`image/*` 这类通配保留、`.ext` 走 MimeTypeMap 查 MIME、
    // 查不到的并入 `*/*`（宁可放宽也不要「一个文件都看不到」）。
    val normalized = LinkedHashSet<String>()
    var wildcard = declared.isEmpty()
    for (token in declared) {
      when {
        token == "*/*" -> wildcard = true
        token.contains('/') -> normalized.add(token)
        token.startsWith(".") || !token.contains('.') -> {
          val ext = token.removePrefix(".").lowercase()
          val mime = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
          if (mime != null) normalized.add(mime) else wildcard = true
        }
        else -> wildcard = true
      }
    }
    if (wildcard || normalized.isEmpty()) normalized.add("*/*")
    val openSystem = {
      try {
        filePicker.launch(normalized.toTypedArray())
      } catch (_: android.content.ActivityNotFoundException) {
        deliver(emptyList())
        val zh = activity.resources.configuration.locales[0].language == "zh"
        android.widget.Toast.makeText(activity,
          if (zh) "找不到系统文件选择器" else "No system file picker is available", android.widget.Toast.LENGTH_LONG).show()
      }
    }
    val openFile = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN ||
      params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
    if (android.os.Build.VERSION.SDK_INT < 30 && openFile) {
      val accept = if (wildcard) emptyList() else declared
      legacyPicker = LegacyAttachmentPicker(
        activity, accept, params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE,
        { legacyReadPermission.launch(android.Manifest.permission.READ_EXTERNAL_STORAGE) },
        openSystem, ::deliver,
      ).also { it.show() }
    } else {
      openSystem()
    }
    return true
  }

}

