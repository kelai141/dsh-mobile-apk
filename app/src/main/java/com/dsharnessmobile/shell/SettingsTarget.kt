package com.dsharnessmobile.shell

import android.content.Context
import com.dsharnessmobile.shell.nativecontrol.NativeAccessibilityPlatform
import com.dsharnessmobile.shell.nativecontrol.NativeShizukuFacts

/** Captured at the settings request, before posting to the UI. No alias lookup may replace it. */
internal data class SettingsTarget(val display: Int, val allocation: Long, val revision: String,
  val consent: Long, val shell: String?) {
  val token get() = "$display:$allocation"

  fun matches(slot: VdisplayController.NativeDisplayAllocation?) =
    slot?.alias == ScreenTargets.VIRTUAL && slot.display.displayId == display && slot.allocationId == allocation

  fun current(app: Context) = display > 0 && allocation > 0 && PhoneControlCua.observationEpoch(app) == consent &&
    PhoneControlCua.status(app).admits(revision, ScreenTargets.VIRTUAL) &&
    ShizukuTransport.cachedCuaShellIdentity() == shell && matches(VdisplayController.settingsDisplay())

  fun live(app: Context) = current(app) && PhoneControlCua.admitsPrepare(app, revision) && current(app)

  fun refresh(app: Context) {
    if (!current(app)) return
    VdisplayController.nativeUseReceipt(ScreenTargets.VIRTUAL, display)?.let { if (current(app)) it() }
    ShizukuTransport.refreshPreparedCua(app, token)
  }

  companion object {
    fun capture(app: Context): SettingsTarget? {
      val consent = PhoneControlCua.observationEpoch(app) ?: return null
      val state = PhoneControlCua.status(app)
      if (!state.allows(ScreenTargets.VIRTUAL)) return null
      val slot = VdisplayController.settingsDisplay() ?: return null
      return SettingsTarget(slot.display.displayId, slot.allocationId, state.revision, consent,
        ShizukuTransport.cachedCuaShellIdentity()).takeIf { it.current(app) }
    }
  }

  /** Local diagnostics only. The display metadata probe never captures pixels or reads node text. */
  fun diagnostics(app: Context, active: () -> Boolean): String {
    fun t(zh: String, en: String) = UiText.t(app, zh, en)
    fun allowed() = active() && current(app)
    val changed = t("授权、通道或屏幕分配已变化。请重新打开设置。", "Access, connection or allocation changed. Reopen settings.")
    if (!allowed() || !live(app)) return changed
    val service = DeviceControlService.nativePlatformService()?.takeIf { systemAccessibilityEnabled(app) == true }
    val accessibility = if (service == null) t("无障碍未连接或未获授权。", "Accessibility is disconnected or not authorized.")
    else runCatching {
      val platform = NativeAccessibilityPlatform(service)
      when {
        !allowed() -> return changed
        !platform.windowContentSupported(display) -> {
          val list = service.windowsOnAllDisplays.get(display)
          if (list != null && list.isEmpty()) t("无障碍在此屏返回空窗口列表。", "Accessibility returned an empty window list on this display.")
          else t("无障碍未核实可读窗口，无法判定空屏。","Accessibility found no verified reader. The display may still have windows.")
        }
        !platform.screenshotsSupported(display) -> t("无障碍可读树，服务未报告截图能力。请检查系统无障碍设置。",
          "Accessibility can read a tree but lacks screenshot capability. Check Accessibility settings.")
        else -> t("无障碍可读树并声明截图能力，受保护的窗口仍可能拒绝截图。",
          "Accessibility can read a tree and declares screenshot support. Secure windows may still block capture.")
      }
    }.getOrElse { t("无障碍窗口状态不可读。","Accessibility window state unavailable.") }
    fun probe(request: SettingsCommand) = shell?.let {
      ShizukuTransport.settingsCommand(app, it, request, ::allowed)
    }
    val observed = NativeShizukuFacts.shared.virtualObservation(display, allocation)
    val capture = when {
      shell == null || !ShizukuTransport.cuaAlreadyAuthorizedShell(app) ->
        t("Shizuku shell 未连接或授权不可核实。请检查 Shizuku 管理器。","Shizuku shell access is unverified. Check Shizuku Manager.")
      observed == null -> t("缺少此分配的有效 Shizuku 观测。请等待通道刷新。","No fresh Shizuku observation for this allocation. Wait for the next update.")
      observed.bits and 2 == 0 -> t("Shizuku 未核实可读窗口，无法判定空屏。此时不探测截图，请先提供窗口。",
        "Shizuku could not verify a readable window. This does not prove an empty display. Provide a window before checking capture.")
      observed.bits and 8 != 0 -> t("Shizuku 已在此屏核实读树和截图前置条件。","Shizuku verified tree and capture prerequisites on this display.")
      else -> {
        val executable = probe(SettingsCommand.screencap())
        val dump = if (executable?.ok == true) probe(SettingsCommand.displays())?.takeIf { it.ok } else null
        var stage = ""
        if (dump != null) NativeShizukuCapture.parseToken(dump.output, ScreenTargets.VIRTUAL) { stage = it }
        when {
          executable == null -> t("无法核实 Shizuku 截图工具，请检查通道。","Cannot verify the capture tool. Check the Shizuku connection.")
          !executable.ok -> t("系统截图工具不可执行，请检查系统支持。","The system capture tool is not executable. Check OS support.")
          dump == null -> t("无法核实 SurfaceFlinger 显示信息。请检查系统是否允许 shell 读取。","SurfaceFlinger metadata unavailable. Check whether Android permits shell access.")
          stage == "token-ambiguous" -> t("同名显示标识不唯一。请检查同名虚拟屏。","Ambiguous display token. Check for duplicate virtual displays.")
          stage == "token-not-observed" -> t("未找到此虚拟屏的显示标识。请刷新状态并检查系统支持。","No display token observed. Refresh status and check OS support.")
          else -> t("读树可用。当前能找到显示标识，但上次截图能力未核实。请检查 DshCuaCapture 日志中的共享内存或超时记录。",
            "Tree available. A token is visible now, but capture was not verified. Check DshCuaCapture for shared memory or timeout failures.")
        }
      }
    }
    if (!allowed() || !live(app)) return changed
    val age = observed?.let { it.ageMs / 1000 }
    return listOfNotNull(accessibility, capture,
      age?.let { t("检查开始时 Shizuku 观测距今 $it 秒。", "Shizuku sample age at check start was $it s.") },
      t("本次未截图。截图不可用不代表缺少录屏授权。请刷新能力，重新选择 virtual-1 并获取新句柄。",
        "No screenshot taken. Unavailable capture does not establish missing recording consent. Refresh capabilities and reselect virtual-1 for a fresh handle.")
    ).joinToString("\n\n")
  }
}
