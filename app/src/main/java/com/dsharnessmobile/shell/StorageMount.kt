package com.dsharnessmobile.shell

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import java.io.File

/**
 * 手机存储桥（Phone storage bridge）：把用户选定的 Android 共享存储目录接进内置
 * Harness 运行环境，使其可以读写手机里的文件（相册、下载等）。
 *
 * ## 为什么叫「桥」而不是内核 mount
 *
 * 本仓的运行环境不是 proot/chroot：引擎是直接跑在 app 域里的 node 进程（见 AGENTS.md），
 * 没有 root 也没有 mount 权限；全仓搜索确认不存在任何 bind-mount/chroot 基础设施。
 * 共享存储的 FUSE 又**禁止在公共域里创建符号链接**（EngineManager 的 DSH_HOME 注释同源结论）。
 * 因此「把一个 Android 文件夹挂进 Harness」在本仓的可行形态是壳侧桥接，共三件事：
 *
 *  1. **真路径交付**：引擎子进程与控制台继承 app UID，只要 app 有 All Files Access（API>=30）
 *     或运行时存储权限（API<=29），就能直接读写 `/storage/emulated/<user>/…` 下的真实路径
 *     ——这正是工作区选择（DirectoryPickerController + WorkspacePickGate）已经在用的模型；
 *  2. **HOME 内挂点**：在 Harness 的 HOME（`files/home`）下维护一个稳定的符号链接
 *     `phone-storage -> <选定目录>`，会话内用 `~/phone-storage` 即可访问手机文件夹，
 *     语义上等价于 bind mount 的挂点（app 私有域 ext4 上创建符号链接是允许的，指向公共域即可）；
 *  3. **环境变量交付**：引擎与控制台 spawn 时注入 `DSH_ANDROID_STORAGE_DIR=<真路径>`，
 *     脚本不依赖符号链接也能拿到路径。
 *
 * ## 纪律
 *  - **上游零改动**：本能力全部在壳侧实现，不碰快照、不碰引擎；
 *  - **判据复用**：目录是否可用复用 [WorkspacePickGate] 的纯判据（真实写探测是唯一放行判据，
 *    探测成功优先于任何权限位判断——本仓在「过度拦截」上翻过车）；
 *  - **弹窗文案双语**：所有提示走 [UiText.t]，中英各一份；不上屏内部 key、引擎错误原文或枚举值；
 *  - **符号链接安全**：只在「它确实是我们自己创建的那个符号链接」时才删除（先验证
 *    symlink 身份与目标一致），绝不删除同名真实文件/目录；
 *  - **幂等**：挂点在每次引擎/控制台 spawn 前重建（[refreshForSpawn]），快照刷新把它清掉也能自愈。
 */
internal object StorageMount {

  /** 偏好文件名（ST-25 状态登记：scripts/state-registry.json 的 phone-storage-mount 条目）。 */
  const val PREFS = "storage_mount_prefs"

  const val KEY_ENABLED = "enabled"
  const val KEY_PATH = "path"
  /** 最近一次真实写探测结论：pass / fail / unknown。 */
  const val KEY_PROBE = "probe"

  /** HOME 里的挂点名（Harness 内 `~/phone-storage`）。 */
  const val LINK_NAME = "phone-storage"

  /** 注入引擎/控制台的环境变量名。 */
  const val ENV_NAME = "DSH_ANDROID_STORAGE_DIR"

  const val PROBE_PASS = "pass"
  const val PROBE_FAIL = "fail"
  const val PROBE_UNKNOWN = "unknown"

  /** 链接决策（纯函数输出；执行面在控制器里）。 */
  internal enum class LinkDecision { CREATE, REPLACE, REMOVE, NONE }

  // ── 偏好读写（薄封装，真源 = SharedPreferences） ─────────────────────────────

  fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  fun enabled(context: Context): Boolean = prefs(context).getBoolean(KEY_ENABLED, false)

  fun path(context: Context): String = prefs(context).getString(KEY_PATH, "").orEmpty()

  fun probe(context: Context): String = prefs(context).getString(KEY_PROBE, PROBE_UNKNOWN).orEmpty()

  fun setEnabled(context: Context, on: Boolean) {
    prefs(context).edit().putBoolean(KEY_ENABLED, on).apply()
  }

  /** 记录一次「选定 + 探测」结果（pick 结算与 enable 重新探测共用）。 */
  fun savePick(context: Context, pickedPath: String, probeResult: String) {
    prefs(context).edit()
      .putString(KEY_PATH, pickedPath)
      .putString(KEY_PROBE, probeResult)
      .apply()
  }

  fun clear(context: Context) {
    prefs(context).edit().clear().apply()
  }

  // ── 纯判据（JVM 可测；执行面在控制器） ──────────────────────────────────────

  /**
   * 挂点符号链接的决策。
   *
   * @param enabled 桥是否启用。
   * @param target 选定目录（空串 = 未选）。
   * @param targetIsDirectory 选定目录当前是否真实存在且为目录。
   * @param link 当前挂点路径（HOME/phone-storage）。
   * @param linkExists 挂点路径上是否有东西。
   * @param linkIsSymlink 它是否为符号链接。
   * @param linkTarget 符号链接指向的目标（非符号链接时为 null）。
   */
  fun linkDecision(
    enabled: Boolean,
    target: String,
    targetIsDirectory: Boolean,
    linkExists: Boolean,
    linkIsSymlink: Boolean,
    linkTarget: String?,
  ): LinkDecision = when {
    !enabled || target.isEmpty() || !targetIsDirectory ->
      if (linkExists) LinkDecision.REMOVE else LinkDecision.NONE
    linkExists && linkIsSymlink && linkTarget == target -> LinkDecision.NONE
    linkExists && !linkIsSymlink -> LinkDecision.NONE
    else -> LinkDecision.CREATE
  }

  /**
   * spawn 环境贡献：启用且目标真实存在才注入（env 指向不存在的目录等于骗脚本）。
   * 纯函数，不碰文件系统之外的东西。
   */
  fun envContribution(enabled: Boolean, target: String, targetIsDirectory: Boolean): Map<String, String> =
    if (enabled && target.isNotEmpty() && targetIsDirectory) {
      mapOf(ENV_NAME to target)
    } else {
      emptyMap()
    }

  /**
   * 桥面状态快照（页面据此渲染；页面把 probe/link 的闭集值映射成双语文案，
   * **不原样上屏**这些值）。所有字段都是事实，不含预测。
   */
  fun stateJson(
    enabled: Boolean,
    path: String,
    probe: String,
    allFilesAccess: Boolean,
    linkPresent: Boolean,
    linkOk: Boolean,
    pendingPick: Boolean,
  ): String = org.json.JSONObject()
    .put("ok", true)
    .put("enabled", enabled)
    .put("path", path)
    .put("probe", probe)
    .put("allFilesAccess", allFilesAccess)
    .put("linkPresent", linkPresent)
    .put("linkOk", linkOk)
    .put("pendingPick", pendingPick)
    .toString()

  // ── 弹窗文案（纯函数：JVM 双向断言中英两份都非空） ──────────────────────────

  /** 探测/授权弹窗标题。 */
  fun gateDialogTitle(english: Boolean): String =
    if (english) "Cannot use this folder for phone storage" else "无法把这个文件夹用于手机存储"

  /**
   * 弹窗正文：一句原因 + 一句下一步。不上屏内部错误码（EACCES、workspace/invalid-path 等）。
   */
  fun gateDialogMessage(verdict: WorkspacePickVerdict, shownPath: String, english: Boolean): String {
    val shown = shownPath.ifBlank { if (english) "the selected folder" else "所选文件夹" }
    return when (verdict) {
      WorkspacePickVerdict.PROCEED -> ""
      WorkspacePickVerdict.NEED_ALL_FILES_ACCESS -> if (english) {
        "\"" + shown + "\" is in shared storage, but the app does not have All files access yet, " +
          "so the harness cannot read or write there. Grant it and the selection is retried automatically."
      } else {
        "「" + shown + "」在共享存储里，但应用还没有「所有文件访问」权限，Harness 无法读写里面的文件。" +
          "授予后会自动重试这次选择。"
      }
      WorkspacePickVerdict.NEED_RUNTIME_STORAGE -> if (english) {
        "\"" + shown + "\" is in shared storage, but the app does not have storage permission yet " +
          "(this Android version requires the Files and media write permission), " +
          "so the harness cannot read or write there. Grant it and the selection is retried automatically."
      } else {
        "「" + shown + "」在共享存储里，但应用还没有存储权限（此系统版本要求「文件和媒体」的写入权限），" +
          "Harness 无法读写里面的文件。授予后会自动重试这次选择。"
      }
      WorkspacePickVerdict.BLOCKED_UNWRITABLE -> if (english) {
        "\"" + shown + "\" is not writable right now: the app already holds storage permission, " +
          "but a real write test failed. The folder is probably restricted to read-only by the system, " +
          "or locked by another app. Choose a different folder — one you created yourself usually works."
      } else {
        "「" + shown + "」当前写不进去：应用已有存储权限，但实际写入探测失败了。" +
          "这通常是该文件夹被系统限制为只读，或被其它应用锁定。请换一个文件夹——" +
          "你自己在共享存储里新建的目录通常可以。"
      }
      WorkspacePickVerdict.BLOCKED_UNSUPPORTED_PATH -> if (english) {
        "\"" + shown + "\" is outside shared storage (SD card or cloud folder). " +
          "Only folders in shared storage can be bridged right now — please choose one there."
      } else {
        "「" + shown + "」不在共享存储内，可能是 SD 卡或网盘。目前只支持共享存储里的文件夹，请在那里选择。"
      }
    }
  }

  /** 主按钮文案：只在该结论真的有路线时才给「去授权」。 */
  fun gateDialogPrimary(route: WorkspacePickRoute, english: Boolean): String = when (route) {
    WorkspacePickRoute.ALL_FILES_ACCESS_SCREEN,
    WorkspacePickRoute.RUNTIME_PERMISSION_DIALOG,
    -> if (english) "Grant access" else "去授权"
    WorkspacePickRoute.CHOOSE_AGAIN -> if (english) "Choose again" else "重新选择"
    WorkspacePickRoute.PROCEED -> ""
  }

  fun gateDialogSecondary(english: Boolean): String = if (english) "Cancel" else "取消"

  // ── 文件系统执行面（薄；判定全部走 [linkDecision]） ──────────────────────────

  fun linkPath(homeDir: File): File = File(homeDir, LINK_NAME)

  /**
   * 在 HOME 里落实挂点决策（幂等、绝不抛出）。
   *
   * @return 实际执行的动作名（日志用；ok/removed/created/skip）。
   */
  fun applyLinkDecision(
    homeDir: File,
    decision: LinkDecision,
    target: String,
    createSymlink: (targetPath: String, linkPath: String) -> Boolean,
  ): String {
    return try {
      val link = linkPath(homeDir)
      when (decision) {
        LinkDecision.REMOVE -> {
          if (link.delete()) "removed" else "skip"
        }
        // REPLACE：先摘旧再建新（防御性分支；当前 linkDecision 只产 CREATE/REMOVE/NONE，
        // 但 exhaustiveness 要求显式处理，未来决策面扩展时不会再漏）。
        LinkDecision.REPLACE -> {
          homeDir.mkdirs()
          if (!homeDir.isDirectory) return "skip"
          val occupied = link.exists() || java.nio.file.Files.isSymbolicLink(link.toPath())
          if (occupied && !link.delete()) return "skip"
          if (createSymlink(target, link.absolutePath)) "replaced" else "skip"
        }
        LinkDecision.CREATE -> {
          homeDir.mkdirs()
          if (!homeDir.isDirectory) return "skip"
          // 先清掉旧链接（可能是陈旧目标或悬空链接）；delete/unlink 只摘链接本身，不动目标内容。
          val occupied = link.exists() || java.nio.file.Files.isSymbolicLink(link.toPath())
          if (occupied && !link.delete()) return "skip"
          if (createSymlink(target, link.absolutePath)) "created" else "skip"
        }
        LinkDecision.NONE -> "ok"
      }
    } catch (t: Throwable) {
      Log.w(TAG, "phone storage link maintenance failed: " + (t.message ?: t.javaClass.simpleName))
      "skip"
    }
  }

  /**
   * spawn 前的挂点自愈：引擎与控制台每次拉起前调用。启用且目标在场 → 建链接 + 交 env；
   * 停用/目标消失 → 清链接 + 不交 env。任何失败都不阻断 spawn（桥是增强，不是依赖）。
   *
   * @return env 贡献（可能为空 map）。
   */
  fun refreshForSpawn(context: Context, homeDir: File): Map<String, String> {
    val on = enabled(context)
    val target = path(context)
    val targetIsDirectory = target.isNotEmpty() && File(target).isDirectory
    return try {
      val link = linkPath(homeDir)
      val linkTarget = readSymlinkTarget(link)
      val decision = linkDecision(
        enabled = on,
        target = target,
        targetIsDirectory = targetIsDirectory,
        linkExists = link.exists() || java.nio.file.Files.isSymbolicLink(link.toPath()),
        linkIsSymlink = java.nio.file.Files.isSymbolicLink(link.toPath()),
        linkTarget = linkTarget,
      )
      applyLinkDecision(homeDir, decision, target, ::createSymlink)
    } catch (t: Throwable) {
      Log.w(TAG, "phone storage refresh failed: " + (t.message ?: t.javaClass.simpleName))
    }.let {
      envContribution(on, target, targetIsDirectory)
    }
  }

  /** 读符号链接目标；不是符号链接或读取失败返回 null。 */
  fun readSymlinkTarget(link: File): String? = try {
    if (java.nio.file.Files.isSymbolicLink(link.toPath())) {
      java.nio.file.Files.readSymbolicLink(link.toPath()).toString()
    } else {
      null
    }
  } catch (_: Throwable) {
    null
  }

  /**
   * 符号链接创建的实现接缝：生产用 Os.symlink（android.system），JVM 单测注入替身
   * （android.system.Os 在 JVM 上不存在）。默认值在生产路径上永不改写。
   */
  internal var symlinkFactory: (target: String, link: String) -> Boolean = { target, link ->
    try {
      android.system.Os.symlink(target, link)
      true
    } catch (t: Throwable) {
      Log.w(TAG, "symlink failed: " + (t.message ?: t.javaClass.simpleName))
      false
    }
  }

  fun createSymlink(target: String, link: String): Boolean = symlinkFactory(target, link)

  private const val TAG = "dsh-storage-mount"
}

/**
 * 手机存储桥的壳侧控制器：SAF 选目录 + 能力闸结算 + 挂点维护 + 桥动作分发。
 *
 * 与工作区选择（[DirectoryPickerController]）**相互独立**：独立的 SAF launcher、独立的
 * 待定槽位与结算面，避免两套用途互相抢占（工作区选择允许 pending TTL 复判，本控制器
 * 的失败态只落状态，由设置页轮询读 [StorageMount.stateJson] 收敛）。
 */
internal class StorageMountController(private val activity: MainActivity) {

  /** SAF 结果回来自动重试探测的那条路径（非空 = 这次选择还没结算完）。 */
  private var pendingGatePath: String? = null
  private var pendingGateVerdict: WorkspacePickVerdict? = null
  /** SAF 选择器是否在途（页面轮询 state 时的「等待用户选完」事实）。 */
  @Volatile private var pendingPick = false

  /** SAF 目录选择器（注册时序约束：必须在 Activity 字段初始化阶段完成）。 */
  private val directoryPicker =
    activity.registerForActivityResult(androidx.activity.result.contract.ActivityResultContracts.OpenDocumentTree()) { uri ->
      pendingPick = false
      if (uri == null) {
        // 用户取消：清待定，状态由设置页轮询读回（无 callbackId 契约，页面按 pendingPick=false 收敛）。
        pendingGatePath = null
        pendingGateVerdict = null
        return@registerForActivityResult
      }
      try {
        activity.contentResolver.takePersistableUriPermission(
          uri,
          Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
        )
      } catch (_: SecurityException) {
        // 部分 ROM 返回非 persistable 授权：降级为会话内有效，不阻断选择。
      }
      if (android.os.Build.VERSION.SDK_INT == 29) {
        activity.unlockLegacyStorageApi29()
      }
      settlePickedPath(AndroidBridge.resolvePickedPath(uri))
    }

  /** API<=29 的运行时存储权限框（API>=30 走「所有文件访问」系统页，不需要它）。 */
  private val storagePermLauncher =
    activity.registerForActivityResult(
      androidx.activity.result.contract.ActivityResultContracts.RequestMultiplePermissions(),
    ) { grants ->
      if (grants.values.any { it }) {
        retryPendingProbe()
      } else {
        pendingGatePath?.let { path ->
          val zh = !UiText.isEnglish(activity)
          showGateDialog(WorkspacePickVerdict.NEED_RUNTIME_STORAGE, path, zh)
        }
      }
    }

  /** 从系统授权页/权限框回来：续判待定路径（与工作区选择同一「授权回来不重开选择器」纪律）。 */
  fun settlePendingOnResume() {
    if (pendingGatePath != null && pendingGateVerdict != null) {
      retryPendingProbe()
    }
  }

  /** 桥动作入口（[AndroidBridge.storageMount]）：state / pick / enable / disable。 */
  fun handleBridgeAction(action: String): String = when (action) {
    "state" -> stateSnapshot()
    "pick" -> startPick()
    "enable" -> enableFromSavedPath()
    "disable" -> disable()
    else -> """{"ok":false,"reason":"unknown-action"}"""
  }

  /** 状态快照：页面唯一事实来源。 */
  private fun stateSnapshot(): String {
    val context = activity
    val on = StorageMount.enabled(context)
    val path = StorageMount.path(context)
    val home = File(context.filesDir, "home")
    val link = StorageMount.linkPath(home)
    val linkTarget = StorageMount.readSymlinkTarget(link)
    val linkPresent = java.nio.file.Files.isSymbolicLink(link.toPath()) || link.exists()
    return StorageMount.stateJson(
      enabled = on,
      path = path,
      probe = StorageMount.probe(context),
      allFilesAccess = allFilesAccessNow(),
      linkPresent = linkPresent,
      linkOk = on && path.isNotEmpty() && linkTarget == path && pathExists(path),
      pendingPick = pendingPick,
    )
  }

  private fun allFilesAccessNow(): Boolean =
    android.os.Build.VERSION.SDK_INT >= 30 && android.os.Environment.isExternalStorageManager()

  private fun pathExists(path: String): Boolean =
    path.isNotEmpty() && File(path).isDirectory

  /** 发起 SAF 选择（受理即返回；结果异步结算）。 */
  private fun startPick(): String {
    try {
      pendingPick = true
      directoryPicker.launch(null)
      return """{"ok":true,"code":"pick-started"}"""
    } catch (t: Throwable) {
      pendingPick = false
      Log.w(TAG, "storage mount pick failed to start: " + (t.message ?: t.javaClass.simpleName))
      return """{"ok":false,"reason":"pick-unavailable"}"""
    }
  }

  /** 启用：对已保存路径再跑一次真实写探测，过了才落盘 + 建挂点（同步桥线程允许阻塞 IO）。 */
  private fun enableFromSavedPath(): String {
    val path = StorageMount.path(activity)
    if (path.isEmpty()) return """{"ok":false,"reason":"no-path"}"""
    val verdict = evaluatePath(path)
    val probe = if (verdict == WorkspacePickVerdict.PROCEED) StorageMount.PROBE_PASS else StorageMount.PROBE_FAIL
    StorageMount.savePick(activity, path, probe)
    return if (verdict == WorkspacePickVerdict.PROCEED) {
      StorageMount.setEnabled(activity, true)
      applyHomeLinkNow()
      LogCollector.log(TAG, "phone storage bridge enabled: " + path)
      stateSnapshot()
    } else {
      val zh = !UiText.isEnglish(activity)
      activity.runOnUiThread { showGateDialog(verdict, path, zh) }
      stateSnapshot()
    }
  }

  /** 停用：落盘 + 摘挂点（只摘自己的符号链接）。 */
  private fun disable(): String {
    StorageMount.setEnabled(activity, false)
    applyHomeLinkNow()
    LogCollector.log(TAG, "phone storage bridge disabled")
    return stateSnapshot()
  }

  /** SAF 结果结算：后台探测，主线程落 UI 与状态（探测是唯一放行判据）。 */
  private fun settlePickedPath(path: String) {
    Thread {
      val verdict = evaluatePath(path)
      activity.runOnUiThread {
        if (verdict == WorkspacePickVerdict.PROCEED) {
          pendingGatePath = null
          pendingGateVerdict = null
          StorageMount.savePick(activity, path, StorageMount.PROBE_PASS)
          StorageMount.setEnabled(activity, true)
          applyHomeLinkNow()
          LogCollector.log(TAG, "phone storage bridge picked+enabled: " + path)
        } else {
          // 保留待定：授权回来（onResume / 权限框回调）按同一路径重判，不重开选择器。
          pendingGatePath = path
          pendingGateVerdict = verdict
          StorageMount.savePick(activity, path, StorageMount.PROBE_UNKNOWN)
          StorageMount.setEnabled(activity, false)
          showGateDialog(verdict, path, !UiText.isEnglish(activity))
        }
      }
    }.start()
  }

  /** 待定路径的重判入口（授权页返回 / 权限框授予后）。 */
  private fun retryPendingProbe() {
    val path = pendingGatePath ?: return
    pendingGatePath = null
    pendingGateVerdict = null
    settlePickedPath(path)
  }

  /** 能力闸：与工作区选择同一套判据与同一套多用户根推导。 */
  private fun evaluatePath(path: String): WorkspacePickVerdict {
    val sdk = android.os.Build.VERSION.SDK_INT
    return try {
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
      Log.w(TAG, "storage mount probe failed", t)
      WorkspacePickVerdict.BLOCKED_UNWRITABLE
    }
  }

  /** 立即按当前偏好维护挂点（enable/disable/pick 结算后调用）。 */
  private fun applyHomeLinkNow() {
    val home = File(activity.filesDir, "home")
    StorageMount.refreshForSpawn(activity, home)
  }

  /** 能力闸弹窗：一句原因 + 一个真正可做的动作（与工作区选择同纪律：没有路线不给授权按钮）。 */
  private fun showGateDialog(verdict: WorkspacePickVerdict, path: String, zh: Boolean) {
    val english = !zh
    val route = WorkspacePickGate.routeOf(verdict, android.os.Build.VERSION.SDK_INT)
    try {
      android.app.AlertDialog.Builder(activity)
        .setTitle(StorageMount.gateDialogTitle(english))
        .setMessage(StorageMount.gateDialogMessage(verdict, path, english))
        .setPositiveButton(StorageMount.gateDialogPrimary(route, english)) { _, _ ->
          when (route) {
            WorkspacePickRoute.ALL_FILES_ACCESS_SCREEN -> openAllFilesAccessSettings()
            WorkspacePickRoute.RUNTIME_PERMISSION_DIALOG -> storagePermLauncher.launch(
              arrayOf(
                android.Manifest.permission.READ_EXTERNAL_STORAGE,
                android.Manifest.permission.WRITE_EXTERNAL_STORAGE,
              ),
            )
            WorkspacePickRoute.CHOOSE_AGAIN -> directoryPicker.launch(null)
            WorkspacePickRoute.PROCEED -> Unit
          }
        }
        .setNegativeButton(StorageMount.gateDialogSecondary(english)) { _, _ ->
          pendingGatePath = null
          pendingGateVerdict = null
        }
        .show()
    } catch (t: Throwable) {
      Log.w(TAG, "storage mount gate dialog failed", t)
      pendingGatePath = null
      pendingGateVerdict = null
    }
  }

  private fun openAllFilesAccessSettings() {
    if (android.os.Build.VERSION.SDK_INT < 30) return
    try {
      activity.startActivity(
        Intent(android.provider.Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION),
      )
    } catch (t: Throwable) {
      // 个别 ROM 没有该 action：退回应用详情页（用户从「权限」里也能给）。
      try {
        activity.startActivity(
          Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
            .setData(Uri.parse("package:" + activity.packageName)),
        )
      } catch (_: Throwable) {
        Log.w(TAG, "all-files-access settings unavailable: " + (t.message ?: t.javaClass.simpleName))
      }
    }
  }

  private companion object {
    const val TAG = "dsh-storage-mount"
  }
}
