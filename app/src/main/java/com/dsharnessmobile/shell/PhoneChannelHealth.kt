package com.dsharnessmobile.shell

import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.Process
import android.os.SystemClock
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.atomic.AtomicReference

/** Evidence from a user-requested check. No binding, permission requests, logcat or system writes. */
internal object PhoneChannelHealth {
  private const val LAST_CRASH = "a11yLastSystemCrashObservationMs"
  const val CRASHED = "enabled-unbound-crashed"
  const val RESTRICTED = "restricted-settings-denied"
  private val attributes = Regex("""^attributes:\s*\{id=(\d+)(?:,|}).*""")
  private val crashed = Regex("""^Crashed services:\s*\{(.*)}$""")
  private val component = Regex("""\{?([a-zA-Z0-9_.]+)/([a-zA-Z0-9_.$]+)}?""")

  // Match the exact user and service, including ComponentName.toShortString's nested braces.
  // A missing section, duplicate or unfamiliar format is never evidence of a clear list.
  fun systemCrash(text: String, user: Int, pkg: String, service: String): Boolean? {
    var owner: Int? = null
    var result: Boolean? = null
    for (line in text.lineSequence().map { it.trim() }) {
      if (line.startsWith("User state[")) { owner = null; continue }
      if (line.startsWith("attributes:")) {
        owner = attributes.matchEntire(line)?.groupValues?.get(1)?.toIntOrNull()
        continue
      }
      if (owner != user || !line.startsWith("Crashed services:")) continue
      if (result != null) return null
      val body = crashed.matchEntire(line)?.groupValues?.get(1)?.trim() ?: return null
      result = false
      if (body.isEmpty()) continue
      for (entry in body.split(',').map { it.trim() }) {
        if (entry.startsWith('{') != entry.endsWith('}')) return null
        val match = component.matchEntire(entry) ?: return null
        val (packageName, cls) = match.destructured
        if (packageName == pkg && (if (cls.startsWith('.')) pkg + cls else cls) == service) result = true
      }
    }
    return result
  }

  data class Sample(val generation: Long, val enabled: Boolean?, val at: Long, val elapsed: Long,
    val crash: Boolean?, val restricted: Boolean?) {
    fun state(binding: Long, switch: Boolean?, connected: Boolean, now: Long): String? {
      if (connected || binding != generation || enabled != switch || now - elapsed !in 0L..30_000L) return null
      return when {
        switch == true && crash == true -> CRASHED
        switch == false && restricted == true -> RESTRICTED
        else -> null
      }
    }
  }
  private val latest = AtomicReference<Sample?>()

  fun current(generation: Long, enabled: Boolean?, connected: Boolean): DeviceControlService.Companion.HealthSnapshot? {
    val sample = latest.get() ?: return null
    val state = sample.state(generation, enabled, connected, SystemClock.elapsedRealtime()) ?: run {
      latest.compareAndSet(sample, null)
      return null
    }
    val time = timestamp(sample.at)
    return if (state == CRASHED) DeviceControlService.Companion.HealthSnapshot(state,
      "$time 系统将本服务列为已崩溃。请进入系统无障碍设置，检查本服务并手动重新开启，再检查连接。",
      "$time Android listed this service as crashed. Check it in Accessibility settings, re-enable it manually and check the connection again.")
    else DeviceControlService.Companion.HealthSnapshot(state,
      "$time 系统拒绝了本应用的受限设置操作。请在应用信息中检查「允许受限设置」。",
      "$time Android denied the restricted settings app-op. Check Allow restricted settings in App info.")
  }

  private fun timestamp(time: Long) = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM).format(Date(time))

  private fun restricted(context: Context): Boolean? {
    if (Build.VERSION.SDK_INT < 33) return null
    return runCatching {
      when (context.getSystemService(AppOpsManager::class.java)?.checkOpNoThrow(
          "android:access_restricted_settings", Process.myUid(), context.packageName)) {
        AppOpsManager.MODE_IGNORED, AppOpsManager.MODE_ERRORED -> true
        AppOpsManager.MODE_ALLOWED -> false
        else -> null
      }
    }.getOrNull()
  }

  /** The app process hosts the service. Its exit reason does not identify a failing component. */
  private fun lastExit(app: Context): String? {
    if (Build.VERSION.SDK_INT < 30) return null
    val event = runCatching {
      app.getSystemService(ActivityManager::class.java)?.getHistoricalProcessExitReasons(app.packageName, 0, 16)
        ?.filter { it.processName == app.applicationInfo.processName && it.timestamp > 0 }
        ?.maxByOrNull { it.timestamp }
    }.getOrNull() ?: return null
    val reason = when (event.reason) {
      ApplicationExitInfo.REASON_CRASH, ApplicationExitInfo.REASON_CRASH_NATIVE -> UiText.t(app,"异常退出","crash")
      ApplicationExitInfo.REASON_LOW_MEMORY -> UiText.t(app,"低内存回收","low memory kill")
      ApplicationExitInfo.REASON_SIGNALED -> UiText.t(app,"收到信号退出","signal")
      ApplicationExitInfo.REASON_USER_REQUESTED -> UiText.t(app,"用户请求停止","user request")
      ApplicationExitInfo.REASON_ANR -> UiText.t(app,"无响应","not responding")
      else -> UiText.t(app,"其他或未知","other or unknown")
    }
    return UiText.t(app, "上次应用进程退出（未必与本服务有关）", "Last app process exit (may be unrelated)") +
      " · ${timestamp(event.timestamp)} · $reason"
  }

  fun check(app: Context, active: () -> Boolean): String {
    fun t(zh: String, en: String) = UiText.t(app, zh, en)
    val generation = DeviceControlService.bindingGeneration()
    val enabled = systemAccessibilityEnabled(app)
    val consent = PhoneControlCua.observationEpoch(app)
    val shell = consent?.let { ShizukuTransport.cachedCuaShellIdentity() }
    fun valid() = active() && DeviceControlService.bindingGeneration() == generation &&
      PhoneControlCua.observationEpoch(app) == consent && enabled == systemAccessibilityEnabled(app)
    val reply = shell?.let { ShizukuTransport.settingsCommand(app, it, SettingsCommand.services(), ::valid) }
    val crash = reply?.takeIf { it.ok }?.let { systemCrash(it.output, Process.myUid() / 100_000,
      app.packageName, DeviceControlService::class.java.name) }
    val sample = Sample(generation, enabled, System.currentTimeMillis(), SystemClock.elapsedRealtime(), crash,
      if (enabled == false) restricted(app) else null)
    val exit = lastExit(app)
    if (!valid() || shell != null && shell != ShizukuTransport.cachedCuaShellIdentity())
      return t("通道状态已变化，已丢弃本次诊断。","Channel changed. This check was discarded.")
    latest.set(sample)
    val prefs = app.getSharedPreferences(DeviceControlService.PREFS, Context.MODE_PRIVATE)
    // Store the observation time only. No component list, dump, stack or process description.
    if (crash == true) prefs.edit().putLong(LAST_CRASH, sample.at).apply()
    val previous = prefs.getLong(LAST_CRASH, 0L)
    val status = org.json.JSONObject(DeviceControlService.statusJson(app))
    return listOfNotNull(
      timestamp(sample.at),
      status.optString("hint"),
      when {
        crash == true -> t("系统崩溃列表含本服务。", "The Android crash list includes this service.")
        crash == false -> t("本次系统崩溃列表未列出本服务。", "This service was absent from the crash list.")
        shell == null -> t("无已授权且已连接的 Shizuku shell，未查询系统崩溃列表。", "No authorized Shizuku shell connection. Crash list not queried.")
        else -> t("无法核实当前用户的系统崩溃列表。", "Could not verify this user's Android crash list.")
      },
      if (previous > 0 && crash != true) t("上次发现崩溃标记 ", "Crash flag last observed ") + timestamp(previous) else null,
      exit ?: t("无可核实的应用进程退出记录。", "App process exit history unavailable."),
    ).joinToString("\n\n")
  }
}
