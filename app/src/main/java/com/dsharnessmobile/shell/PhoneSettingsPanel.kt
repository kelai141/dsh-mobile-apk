package com.dsharnessmobile.shell

import android.app.AlertDialog
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.ScrollView
import android.widget.TextView
import com.dsharnessmobile.shell.nativecontrol.CuaPrepareDeadline
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** The WebView may request this panel, never choose or submit an action. No command arguments cross it. */
internal class PhoneSettingsPanel(private val owner: MainActivity, private val onDismissed: (PhoneSettingsPanel) -> Unit) {
  private val app = owner.applicationContext
  private val frame = FrameLayout(owner)
  private val dialog = AlertDialog.Builder(owner).setView(frame)
    .setNegativeButton(UiText.t(owner, "关闭", "Close")) { _, _ -> active = false }.create()
  @Volatile private var active = false
  private fun t(zh: String, en: String) = UiText.t(owner, zh, en)
  private val changed get() = t("授权、通道或虚拟屏已变化，请关闭并重新打开设置。", "Access, channel or display changed. Close and reopen settings.")
  private val unknown get() = t("结果未知。请先检查目标屏，勿重复操作。", "Outcome unknown. Inspect the target display without repeating the action.")
  private val next get() = t("请刷新能力，重新选择 virtual-1 并获取新句柄，核对窗口与截图能力。",
    "Refresh capabilities and reselect virtual-1 for a fresh handle. Check the window and screenshot support.")

  fun close() {
    active = false
    if (dialog.isShowing) dialog.dismiss()
  }

  private fun show(title: String) {
    dialog.setTitle(title)
    dialog.setOnCancelListener { active = false }
    dialog.setOnDismissListener {
      active = false
      frame.removeAllViews()
      onDismissed(this)
    }
    dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    if (!owner.pageUiActive || !owner.hasWindowFocus()) return
    dialog.show()
    active = true
  }

  val showing: Boolean get() = dialog.isShowing

  private fun content(view: View) {
    frame.removeAllViews()
    frame.addView(view)
  }

  private fun page(message: String, actions: LinearLayout.() -> Unit = {}) {
    val body = LinearLayout(owner).apply {
      orientation = LinearLayout.VERTICAL
      val pad = (20 * resources.displayMetrics.density).toInt()
      setPadding(pad, pad / 2, pad, pad / 2)
      addView(TextView(owner).apply {
        text = message
        textSize = 16f
        setPadding(0, pad / 2, 0, pad)
      })
      actions()
    }
    content(ScrollView(owner).apply { addView(body) })
  }

  // Managed phone actions are accessibility node actions. Keep native confirmation
  // readable, but accept only direct touch or keyboard activation, never node clicks.
  private fun LinearLayout.action(label: String, run: () -> Unit) {
    addView(Button(owner).apply {
      text = label
      isAllCaps = false
      filterTouchesWhenObscured = true
      accessibilityDelegate = object : View.AccessibilityDelegate() {
        override fun performAccessibilityAction(host: View, action: Int, args: Bundle?): Boolean =
          if (action == AccessibilityNodeInfo.ACTION_CLICK) false else super.performAccessibilityAction(host, action, args)
      }
      setOnClickListener {
        if (!active || !owner.pageUiActive || !isAttachedToWindow || !hasWindowFocus()) return@setOnClickListener
        isEnabled = false
        run()
      }
    })
  }

  private fun <T> background(work: () -> T, done: (T) -> Unit) {
    if (!working.compareAndSet(false, true)) {
      page(t("上次检查或操作仍在进行，请先核对结果。", "Another check or action is pending. Verify its result first."))
      return
    }
    page(t("正在核对授权和设备状态…", "Checking access and device state…"))
    worker.execute {
      try {
        if (!active) return@execute
        val result = runCatching(work)
        owner.runOnUiThread {
          if (active && owner.pageUiActive) result.fold(done) { page(unknown) }
        }
      } finally { working.set(false) }
    }
  }

  fun accessibility(openSystem: () -> Unit) {
    show(t("无障碍设置与诊断", "Accessibility settings and diagnostics"))
    fun LinearLayout.system() = action(t("前往系统无障碍设置", "Open system accessibility settings")) {
      close()
      openSystem()
    }
    page(t("检查本应用的服务和进程退出记录。仅在手机控制已开启且 Shizuku shell 已获授权并连接时读取系统崩溃列表。不会更改授权或重绑服务。",
      "Check service and process exit records. Reading the Android crash list requires phone control and an authorized, connected Shizuku shell. No grants or bindings will change.")) {
      action(t("检查通道状态", "Check channel health")) {
        background({ PhoneChannelHealth.check(app) { active } }) { page(it) { system() } }
      }
      system()
    }
  }

  fun virtual(target: SettingsTarget) {
    show("virtual-1 · ${target.display} / ${target.allocation}")
    if (!target.current(app)) { page(changed); return }
    val intro = t("仅操作本次分配的虚拟屏。关闭窗口后不会自动恢复。", "Actions apply only to this allocation. Closed windows stay closed.")
    val shell = if (target.shell == null) t("\n启动应用需已授权且已连接的 Shizuku shell（UID 2000）。",
      "\nStarting apps requires an authorized, connected Shizuku shell (UID 2000).") else ""
    page(intro + shell) {
      action(t("恢复起始页", "Restore starter")) { restore(target) }
      if (target.shell != null) action(t("选择应用", "Choose an app")) {
        background({
          if (active && target.live(app) && ShizukuTransport.cuaAlreadyAuthorizedShell(app))
            SettingsApp.choices(app) else null
        }) { choices ->
          if (choices == null || !target.current(app)) page(changed)
          else if (choices.isEmpty()) page(t("未找到允许的应用。仅列出当前用户已启用、可公开启动的非系统应用。",
            "No eligible apps. Only enabled, publicly launchable non-system apps for this user are listed."))
          else choose(target, choices)
        }
      }
      action(t("检查读树与截图", "Check tree and screenshots")) {
        background({ target.diagnostics(app) { active } }) { page(if (target.current(app)) it else changed) }
      }
      action(t("打开测试页", "Open test page")) {
        val shown = runCatching { CuaReviewPage.show(owner, target) { active } }.getOrElse { page(unknown); return@action }
        if (shown) { target.refresh(app); page(next) }
        else page(t("未打开新测试页。请确认原页已关闭并检查此屏授权。","No new test page. Check access and whether a test page is already open."))
      }
    }
  }

  private fun restore(target: SettingsTarget) {
    background({
      val allowed = { active && target.live(app) }
      if (!allowed()) return@background changed
      val claim = VdisplayController.claimSettingsStarter(target.token)
        ?: return@background t("起始页仍在显示、操作进行中或上次结果未确认。请检查此屏，勿重复操作。",
          "Starter visible, action pending or previous result unknown. Inspect this display without repeating the action.")
      val outcome = CuaVirtualSeed.show(app, claim, CuaPrepareDeadline { SystemClock.elapsedRealtime() }, { !active }, allowed)
      when {
        outcome.executed == "unknown" -> unknown
        !allowed() -> changed
        outcome.executed == "yes" -> {
          target.refresh(app)
          t("已在原虚拟屏显示起始页。", "Starter shown on the same virtual display. ") + next
        }
        else -> t("系统未允许在此屏显示起始页。请检查虚拟屏是否有效并支持演示窗口。",
          "Starter not shown. Check whether the display is valid and supports presentation windows.")
      }
    }) { page(it) }
  }

  private fun choose(target: SettingsTarget, choices: List<SettingsApp>) {
    val labels = choices.map { "${it.label}\n${it.pkg}" }
    content(ListView(owner).apply {
      filterTouchesWhenObscured = true
      adapter = ArrayAdapter(owner, android.R.layout.simple_list_item_1, labels)
      setOnItemClickListener { _, _, position, _ ->
        if (!active || !owner.pageUiActive || !target.current(app)) { page(changed); return@setOnItemClickListener }
        val app = choices[position]
        page("${app.label}\n${app.component}\n\n" + t(
          "允许在 virtual-1 启动此应用一次？已获该屏访问权的会话可能读取或操作它。确认落点后将关闭本屏的起始页和测试页。",
          "Start this app once on virtual-1? Sessions authorized for this display may read or control it. Once placement is verified, the starter and test page on this display will close.")) {
          action(t("在 virtual-1 启动", "Start on virtual-1")) { launch(target, app) }
          action(t("返回应用列表", "Back to apps")) { choose(target, choices) }
        }
      }
    })
  }

  private fun launch(target: SettingsTarget, choice: SettingsApp) {
    val shell = target.shell ?: return page(changed)
    background({
      val current = { active && target.current(app) }
      if (!current() || !VdisplayController.beginSettingsLaunch(target.token, choice.pkg)) return@background null
      var uncertain = true
      try {
        SettingsVirtualLaunch.execute(choice, target.display, current) { request, allowed ->
          ShizukuTransport.settingsCommand(app, shell, request, allowed) {
            !request.launch || allowed() && choice in SettingsApp.choices(app, choice.pkg)
          }
        }.also { uncertain = it.uncertain }
      } finally { VdisplayController.finishSettingsLaunch(target.token, choice.pkg, uncertain) }
    }) { result ->
      page(when (result) {
        null -> t("未派发。请检查分配、进行中的操作或该应用上次未确认的启动。", "Not dispatched. Check the allocation and any pending or unconfirmed launch.")
        SettingsVirtualLaunch.Result.CHANGED -> changed
        SettingsVirtualLaunch.Result.NO_TASK_DATA -> t("无法核实已有任务的屏幕归属，未启动。请检查 Shizuku 的任务读取权限。",
          "Could not verify existing task placement. Nothing started. Check Shizuku task visibility.")
        SettingsVirtualLaunch.Result.OTHER_DISPLAY -> t("应用已在其他屏幕运行，未启动。请先手动处理其他屏幕上的任务。",
          "The app has a task on another display. Nothing started. Review that task manually.")
        SettingsVirtualLaunch.Result.DENIED -> t("系统返回启动错误。请检查应用是否允许在辅助屏幕运行，勿重放。", "Android reported a launch error. Check secondary display support. Do not replay.")
        SettingsVirtualLaunch.Result.WRONG_DISPLAY -> t("检测到其他屏幕上的任务，未确认目标窗口。已停止，勿重复启动。", "Task seen on another display. Target window unconfirmed. Stopped without retry.")
        SettingsVirtualLaunch.Result.UNCONFIRMED -> unknown
        SettingsVirtualLaunch.Result.CONFIRMED -> if (!target.current(app)) unknown else {
          CuaVirtualSeed.closeOn(target.token)
          CuaReviewPage.closeOn(target.token)
          target.refresh(app)
          t("已在目标屏核实应用任务。", "App task verified on the target display. ") + next
        }
      })
    }
  }

  companion object {
    private val working = AtomicBoolean()
    private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "phone-settings").apply { isDaemon = true } }
  }
}
