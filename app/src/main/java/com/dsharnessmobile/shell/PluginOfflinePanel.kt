package com.dsharnessmobile.shell

import android.graphics.Typeface
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption
import java.util.concurrent.ExecutorService

/**
 * 未启动引擎时的插件管理入口：直接对 live 装配清单做启停，不依赖运行中的引擎。
 *
 * 为什么必须存在：插件管理此前只能走运行中引擎的 pluginManager RPC，于是「装了会崩溃的 soft 插件
 * 导致引擎起不来」时用户没有任何出口——要先起引擎才能关掉导致起不来的插件。本类提供离线数据源
 * （[PluginPatchOffline]）的读写与原生页面，判据与风险和在线路径不同，故单独成文件而不是塞进
 * [PluginManagementRepository]（后者的变更验证依赖引擎回读）。
 *
 * 事务纪律（参照 [PluginMounts] / [SafeMode] 的既有做法）：
 * - 读：每次现读 live 清单，不缓存（用户可能刚在别处改过）；
 * - 写：先读一次核对目标当前状态 → 纯函数算出新全文 → 写临时文件 fsync 后原子替换；
 * - 发布前回读临时文件，验证目标变化、其他插件不变，最后复核 live 原字节。
 * - Hard 清单缺失/不匹配：拒绝任何写入（与启动闸门同口径，绝不猜测归属）。
 */
internal class PluginOfflineRepository(private val context: android.content.Context) {

  private fun engineHome(): File = File(context.filesDir, "home")

  /** live 装配清单（与 [PluginMounts.patchFile] 同源：`<home>/.dsh/profiles/web/cordis.patch.yml`）。 */
  internal fun patchFile(): File = File(engineHome(), ".dsh/profiles/web/cordis.patch.yml")

  internal fun hardManifest(): PluginMounts.HardManifest? =
    PluginMounts.ensureHard(context, PluginMounts.currentFingerprint(context))

  /** 离线可管理的 soft 插件；清单还没落到设备上时返回空表（不是错误，属于首启前的正常态）。 */
  internal fun rows(): List<PluginPatchOffline.Row> {
    val hard = hardManifest() ?: throw PluginManagementRepository.PluginManagementException(
      UiText.t(context, "无法确认插件归属，已停止离线管理", "Plugin ownership is unavailable. Offline management has stopped."))
    val patch = patchFile()
    if (Files.notExists(patch.toPath(), NOFOLLOW_LINKS)) return emptyList()
    return PluginPatchOffline.rows(OfflinePatchCommit.read(patch), hard)
  }

  internal fun setEnabled(id: String, name: String?, enabled: Boolean): Boolean {
    val hard = hardManifest() ?: throw PluginManagementRepository.PluginManagementException(
      UiText.t(context, "无法确认插件归属，已停止离线编辑", "Plugin ownership is unavailable. Offline editing has stopped."))
    return OfflinePatchCommit.update(patchFile(), hard, id, name, enabled)
  }
}

/** Offline panels share the same web profile, even across Activity recreations. No UI thread takes this lock. */
internal object OfflinePatchCommit {
  fun read(file: File): String {
    check(Files.isRegularFile(file.toPath(), NOFOLLOW_LINKS)) { "装配清单不可用 / Missing or unreadable plugin manifest" }
    return file.readBytes().decodeToString(throwOnInvalidSequence = true)
  }

  @Synchronized
  fun update(
    file: File, hard: PluginMounts.HardManifest, id: String, name: String?, enabled: Boolean,
    load: (File) -> String = ::read,
  ): Boolean {
    val before = load(file)
    val rows = PluginPatchOffline.rows(before, hard)
    val target = rows.singleOrNull { it.id == id && it.name == name }
      ?: error("插件已变化或不可编辑 / Plugin has changed or is read-only")
    if (target.enabled == enabled) return enabled
    val next = PluginPatchOffline.setEnabled(before, id, name, enabled)
      ?: error("无法唯一定位插件 / Cannot identify the plugin unambiguously")
    val desired = rows.map { if (it == target) it.copy(enabled = enabled) else it }
    val temporary = File.createTempFile(".cordis-patch-", ".tmp", checkNotNull(file.absoluteFile.parentFile))
    try {
      temporary.outputStream().use { out ->
        out.write(next.toByteArray())
        out.fd.sync()
      }
      val staged = load(temporary)
      check(staged == next && PluginPatchOffline.rows(staged, hard) == desired) {
        "清单校验失败，未替换原文件 / Plugin manifest validation failed. The original file is unchanged."
      }
      check(load(file) == before) { "清单已变更，请刷新后重试 / Plugin manifest changed. Refresh and retry." }
      Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
      AtomicFileReplace.syncParentDir(file)
      return enabled
    } finally {
      temporary.delete()
    }
  }
}

/**
 * 启动页「插件管理」在引擎未启动时使用的离线面板。
 *
 * 页面结构刻意与在线页（[PluginManagementPage]）同构：列表 + 开关 + 详情说明，方便用户在两态之间
 * 迁移时不用重学。差异只有一条但很重要：离线态**不提供配置编辑**（配置事务要求引擎的 settings
 * 服务），并在页首明示「重启引擎后生效」。
 */
internal class PluginOfflinePanel(private val activity: MainActivity, private val worker: ExecutorService) {
  private var generation = 0

  private val repository = PluginOfflineRepository(activity)
  private val black = activity.getColor(R.color.ds_bg)
  private val white = activity.getColor(R.color.ds_text_primary)
  private val gray1 = activity.getColor(R.color.ds_text_secondary)
  private val gray3 = activity.getColor(R.color.ds_text_tertiary)
  private val gray4 = activity.getColor(R.color.ds_surface)
  private val accent = activity.getColor(R.color.ds_accent)
  private val textOnAccent = activity.getColor(R.color.ds_text_on_accent)

  private val root = LinearLayout(activity).apply {
    orientation = LinearLayout.VERTICAL
    setBackgroundColor(black)
    layoutParams = ViewGroup.LayoutParams(-1, -1)
  }
  private val rowsHost = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
  private val countLabel = TextView(activity).apply { textSize = 12f; setTextColor(gray3) }
  private val error = TextView(activity).apply {
    textSize = 14f
    setTextColor(white)
    setPadding(dp(14), dp(10), dp(14), dp(10))
    background = DsUi.roundRect(activity.getColor(R.color.ds_danger_soft), dp(8).toFloat())
    visibility = View.GONE
    isFocusable = true
  }

  val view: View get() = root

  init {
    // 错误条固定在顶部（写入失败的原因必须一直在视野里，不能被滚走）。
    root.addView(error, LinearLayout.LayoutParams(-1, -2))
    // 标题、说明、列表、计数**同处一个滚动区**（2026-10-18 横屏实测）：
    // 旧实现把标题与说明做固定头部，横屏（720 高）里它们与计数一起把视口占满，
    // 列表只剩不到一行高——插件行被裁成半行、计数标签贴着断口，用户既看不全也点不准。
    // 现在头部随内容一起滚：矮视口下先看到说明，往下滚就是完整的一行行条目。
    val content = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      addView(LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(18), dp(15), dp(18), dp(9))
        addView(TextView(activity).apply {
          text = UiText.t(activity, "离线插件管理", "Offline plugins")
          textSize = 18f
          setTextColor(white)
          typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        })
        addView(TextView(activity).apply {
          text = UiText.t(activity,
            "引擎未启动时也能编辑。改动写入装配清单，下次启动引擎生效。内置插件不在列表中。",
            "You can edit plugins while the engine is stopped. Changes take effect at the next start. Built-in plugins are hidden.")
          textSize = 13f
          setTextColor(gray1)
          setLineSpacing(0f, 1.25f)
          setPadding(0, dp(6), 0, 0)
        })
      })
      addView(rowsHost, LinearLayout.LayoutParams(-1, -2))
      addView(countLabel, LinearLayout.LayoutParams(-1, -2).apply {
        topMargin = dp(4)
        leftMargin = dp(18)
        rightMargin = dp(18)
        bottomMargin = dp(9)
      })
    }
    root.addView(ScrollView(activity).apply {
      isFillViewport = true
      addView(content, ViewGroup.LayoutParams(-1, -2))
    }, LinearLayout.LayoutParams(-1, 0, 1f))
  }

  /**
   * 重读清单并重绘列表；失败时把真因写进错误条（不静默）。
   *
   * @param keepError 写入失败后调用时为真：此时错误条里是**这次写入**的真因，必须留着。
   *   旧签名无条件清除，调用方先 showError() 紧接着 reload()，就会把自己刚写的失败原因抹掉——
   *   用户只看到「没变化」，一个字的解释都没有。
   */
  fun reload(keepError: Boolean = false) {
    if (worker.isShutdown) return
    if (!keepError) error.visibility = View.GONE
    rowsHost.removeAllViews()
    val expected = ++generation
    countLabel.text = UiText.t(activity, "正在读取清单…", "Reading plugin manifest…")
    worker.execute {
      val result = runCatching { repository.rows() }
      activity.runOnUiThread {
        if (generation != expected || worker.isShutdown || activity.isDestroyed || activity.isFinishing || root.parent == null) return@runOnUiThread
        val rows = result.getOrElse {
          showError(it.message ?: UiText.t(activity, "读取装配清单失败", "Could not read the plugin manifest"))
          countLabel.text = ""
          return@runOnUiThread
        }
        countLabel.text = if (rows.isEmpty()) UiText.t(activity, "当前没有可管理的第三方插件", "No editable third-party plugins")
          else UiText.t(activity, rows.size.toString() + " 个第三方插件", rows.size.toString() + " third-party plugins")
        rows.forEach { rowsHost.addView(rowView(it)) }
      }
    }
  }

  private fun rowView(row: PluginPatchOffline.Row): View {
    val card = LinearLayout(activity).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(18), dp(12), dp(18), dp(12))
      minimumHeight = dp(76)
    }
    val text = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
      setPadding(0, 0, dp(10), 0)
    }
    text.addView(TextView(activity).apply {
      this.text = row.name ?: row.id
      textSize = 15f
      setTextColor(white)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    })
    text.addView(TextView(activity).apply {
      this.text = row.id + if (row.enabled) UiText.t(activity, " · 已启用", " · Enabled")
        else UiText.t(activity, " · 已停用（下次启动生效）", " · Disabled on next start")
      textSize = 12f
      setTextColor(gray3)
      setPadding(0, dp(4), 0, 0)
    })
    val toggle = Button(activity).apply {
      this.text = if (row.enabled) UiText.t(activity, "停用", "Disable") else UiText.t(activity, "启用", "Enable")
      isAllCaps = false
      textSize = 13f
      minimumHeight = dp(44)
      stateListAnimator = null
      setTextColor(if (row.enabled) white else textOnAccent)
      background = DsUi.ripple(
        DsUi.roundRect(if (row.enabled) gray4 else accent, dp(10).toFloat()),
        activity.getColor(R.color.ds_accent_pressed),
      )
      contentDescription = (row.name ?: row.id) + if (row.enabled) UiText.t(activity, "，停用插件", ", disable plugin")
        else UiText.t(activity, "，启用插件", ", enable plugin")
      setOnClickListener { apply(row, this) }
    }
    card.addView(text)
    card.addView(toggle, LinearLayout.LayoutParams(dp(84), dp(44)))
    return card
  }

  private fun apply(row: PluginPatchOffline.Row, button: Button) {
    if (worker.isShutdown) return
    button.isEnabled = false
    worker.execute {
      val result = runCatching { repository.setEnabled(row.id, row.name, !row.enabled) }
      activity.runOnUiThread {
        if (worker.isShutdown || activity.isDestroyed || activity.isFinishing || root.parent == null) return@runOnUiThread
        if (button.isAttachedToWindow) button.isEnabled = true
        result.onSuccess { enabled ->
          reload()
          android.widget.Toast.makeText(
            activity,
            (row.name ?: row.id) + if (enabled) UiText.t(activity, " 已启用，重启引擎后生效", " will be enabled on the next engine start.")
              else UiText.t(activity, " 已停用，重启引擎后生效", " will be disabled on the next engine start."),
            android.widget.Toast.LENGTH_SHORT,
          ).show()
        }.onFailure { failure ->
          // 先重绘（此时数据可能已被写坏到读不出来），再把真因覆盖到错误条上。
          reload(keepError = true)
          showError(failure.message ?: UiText.t(activity, "修改失败", "Could not update the plugin"))
        }
      }
    }
  }

  private fun showError(message: String) {
    error.text = message
    error.visibility = View.VISIBLE
  }

  private fun dp(value: Int): Int = (value * activity.resources.displayMetrics.density + 0.5f).toInt()
}
