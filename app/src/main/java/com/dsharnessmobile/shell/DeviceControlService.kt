package com.dsharnessmobile.shell

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.content.Intent
import android.os.Build
import android.view.accessibility.AccessibilityEvent
import org.json.JSONObject
import java.security.SecureRandom

/** Android binds this service; all control semantics and dispatch belong to the native host. */
class DeviceControlService : AccessibilityService() {
  companion object {
    private const val TAG = "dsh-a11y"
    const val PREFS = "dsh-adb"
    const val KEY_A11Y = "a11yEnabled"
    const val KEY_TOKEN = "controlToken"
    const val KEY_HEARTBEAT = "controlHeartbeat"
    const val KEY_LAST_CONNECTED_AT = "a11yLastConnectedAtMs"
    const val KEY_LAST_DISCONNECTED_AT = "a11yLastDisconnectedAtMs"
    const val KEY_LAST_DISCONNECT_REASON = "a11yLastDisconnectReason"
    const val HEALTH_CONNECTED = "connected"
    const val HEALTH_DISABLED = "disabled"
    const val HEALTH_NEVER_CONNECTED = "enabled-unbound-never-connected"
    const val HEALTH_UNKNOWN_DISCONNECT = "enabled-unbound-no-disconnect-record"
    const val HEALTH_UNKNOWN_SWITCH = "switch-unknown"
    const val HEALTH_DISCONNECTED = "enabled-unbound-disconnected"
    private const val TOKEN_BYTES = 18

    internal data class HealthSnapshot(
      val state: String,
      val hintZh: String,
      val hintEn: String,
    )

    internal fun classifyHealth(
      systemEnabled: Boolean?,
      instanceConnected: Boolean,
      lastConnectedAtMs: Long,
      lastDisconnectedAtMs: Long,
      lastDisconnectReason: String?,
    ): HealthSnapshot {
      if (instanceConnected) {
        return HealthSnapshot(
          state = HEALTH_CONNECTED,
          hintZh = "无障碍服务已开启并连接。各屏的读树、操作和截图能力需分别核实。",
          hintEn = "Accessibility is on and connected. Verify reading, actions and screenshots on each display separately.",
        )
      }
      if (systemEnabled == false) {
        return HealthSnapshot(
          state = HEALTH_DISABLED,
          hintZh = "系统设置未开启无障碍开关：请到 系统设置 → 无障碍 → 已下载的服务 开启「" + UserCopy.A11Y_SERVICE_NAME + "」",
          hintEn = "Accessibility is off in system settings: open Settings → Accessibility → Downloaded services and enable " + UserCopy.A11Y_SERVICE_NAME_EN,
        )
      }
      if (systemEnabled == null) {
        return HealthSnapshot(
          HEALTH_UNKNOWN_SWITCH,
          "服务未连接，无法读取系统开关。请到系统无障碍设置中查看。",
          "Service disconnected. Check the switch in Accessibility settings; its state could not be read.",
        )
      }
      val (state, zh, en) = when {
        lastConnectedAtMs <= 0L -> HealthSnapshot(
          HEALTH_NEVER_CONNECTED,
          "尚无成功连接记录。",
          "No successful connection has been recorded.",
        )
        lastDisconnectedAtMs < lastConnectedAtMs || lastDisconnectReason !in setOf("unbind", "destroy") -> HealthSnapshot(
          HEALTH_UNKNOWN_DISCONNECT,
          "上次连接后没有完整的断开记录，原因未知。",
          "No complete disconnect record after the last connection. The cause is unknown.",
        )
        else -> HealthSnapshot(
          HEALTH_DISCONNECTED,
          if (lastDisconnectReason == "unbind") "上次连接已解绑。" else "上次服务实例已销毁。",
          if (lastDisconnectReason == "unbind") "The service was unbound." else "The last service instance was destroyed.",
        )
      }
      return HealthSnapshot(
        state,
        zh + "请稍等片刻；若仍未重新连接，可在系统无障碍设置中关闭再开启本服务。",
        en + " Wait a moment. If still disconnected, turn the service off and on in Accessibility settings.",
      )
    }
    @Volatile private var instance: DeviceControlService? = null
    private val bindingEpoch = java.util.concurrent.atomic.AtomicLong()
    internal fun bindingGeneration() = bindingEpoch.get()
    fun connected(): Boolean = instance != null

    /**
     * 原生控制平台层的服务入口：只回既有绑定实例，不启动、不重建、不改旧分派。
     * 未连接时返回 null，由调用方按离线处理。
     */
    internal fun nativePlatformService(): AccessibilityService? = instance

    /** 设置页展示用的状态 JSON（不含令牌本身）。 */
    fun statusJson(context: Context): String {
      val enabled = connected()
      val systemEnabled = systemAccessibilityEnabled(context)
      val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      val lastConnectedAtMs = prefs.getLong(KEY_LAST_CONNECTED_AT, 0L)
      val lastDisconnectedAtMs = prefs.getLong(KEY_LAST_DISCONNECTED_AT, 0L)
      val lastDisconnectReason = prefs.getString(KEY_LAST_DISCONNECT_REASON, null)
      val health = PhoneChannelHealth.current(bindingGeneration(), systemEnabled, enabled) ?: classifyHealth(
        systemEnabled = systemEnabled,
        instanceConnected = enabled,
        lastConnectedAtMs = lastConnectedAtMs,
        lastDisconnectedAtMs = lastDisconnectedAtMs,
        lastDisconnectReason = lastDisconnectReason,
      )
      return JSONObject()
        .put("enabled", enabled)
        .put("label", UiText.t(context, UserCopy.A11Y_SERVICE_NAME, UserCopy.A11Y_SERVICE_NAME_EN))
        .put("sdk", Build.VERSION.SDK_INT).put("systemEnabled", systemEnabled ?: JSONObject.NULL)
        .put("restrictedSettingsApplies", systemEnabled == false && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
        .put("healthState", health.state)
        .put("lastConnectedAtMs", if (lastConnectedAtMs > 0L) lastConnectedAtMs else JSONObject.NULL)
        .put("lastDisconnectedAtMs", if (lastDisconnectedAtMs > 0L) lastDisconnectedAtMs else JSONObject.NULL)
        .put("lastDisconnectReason", lastDisconnectReason ?: JSONObject.NULL)
        .put("hintZh", health.hintZh)
        .put("hintEn", health.hintEn)
        .put("hint", UiText.t(context, health.hintZh, health.hintEn))
        .put("tokenConfigured", !prefs.getString(KEY_TOKEN, null).isNullOrEmpty())
        .toString()
    }

    /**
     * 共享文件来件路由令牌（壳生成一次、持久化到 dsh-adb.xml；引擎插件 live 读）。
     * 由共享文件来件路由使用，与手机控制 IPC 独立。
     */
    fun token(context: Context): String {
      val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      val existing = prefs.getString(KEY_TOKEN, null)
      if (!existing.isNullOrEmpty()) return existing
      val random = ByteArray(TOKEN_BYTES)
      SecureRandom().nextBytes(random)
      val fresh = android.util.Base64.encodeToString(random, android.util.Base64.URL_SAFE or android.util.Base64.NO_PADDING or android.util.Base64.NO_WRAP)
      prefs.edit().putString(KEY_TOKEN, fresh).apply()
      return fresh
    }


    private fun setEnabledFlag(context: Context, enabled: Boolean, disconnectReason: String? = null) {
      val now = System.currentTimeMillis()
      val edit = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        .edit().putBoolean(KEY_A11Y, enabled)
      if (enabled) {
        edit.putLong(KEY_LAST_CONNECTED_AT, now)
        edit.remove(KEY_LAST_DISCONNECTED_AT)
        edit.remove(KEY_LAST_DISCONNECT_REASON)
      } else {
        edit.putLong(KEY_LAST_DISCONNECTED_AT, now)
        if (!disconnectReason.isNullOrBlank()) {
          edit.putString(KEY_LAST_DISCONNECT_REASON, disconnectReason)
        }
      }
      edit.remove(KEY_HEARTBEAT)
      edit.apply()
    }
  }

  override fun onServiceConnected() {
    super.onServiceConnected()
    bindingEpoch.incrementAndGet()
    instance = this
    setEnabledFlag(this, true)
    token(this)
    LogCollector.log(TAG, "native accessibility platform connected")
  }
  override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
  override fun onInterrupt() = Unit
  override fun onUnbind(intent: Intent?): Boolean {
    teardown("unbind")
    return super.onUnbind(intent)
  }
  override fun onDestroy() {
    teardown("destroy")
    super.onDestroy()
  }
  private fun teardown(reason: String) {
    // Android may call onDestroy after onUnbind, or after a newer binding.
    if (instance !== this) return
    instance = null
    bindingEpoch.incrementAndGet()
    setEnabledFlag(this, false, disconnectReason = reason)
    LogCollector.log(TAG, "native accessibility platform disconnected: reason=$reason")
  }
  internal object WindowPick {
    /** 单个窗口的判别事实（从 AccessibilityWindowInfo 摘出，避免直接依赖 Android 类型）。 */
    data class Fact(val id: Int, val active: Boolean, val focused: Boolean, val hasRoot: Boolean)

    /**
     * 选出本次要用的窗口。
     *
     * 规则（按优先级）：
     *   ① `pinnedId` 仍在场且有 root → **恒选它**（建树用的那棵树，坐标系统一）；
     *   ② 否则挑 active → focused → 第一个有 root 的窗口，并把 id 作为新的 pin。
     * 只考虑 `hasRoot` 的窗口：`root == null` 的装饰窗口取不到树。
     *
     * @return 被选中的窗口；没有任何可用窗口时返回 id=-1 的占位。
     */
    fun order(facts: List<Fact>, pinnedId: Int): Fact {
      val usable = facts.filter { it.hasRoot }
      val fallback = Fact(-1, false, false, false)
      if (usable.isEmpty()) return fallback
      if (pinnedId >= 0) {
        usable.firstOrNull { it.id == pinnedId }?.let { return it }
      }
      return usable.firstOrNull { it.active }
        ?: usable.firstOrNull { it.focused }
        ?: usable.first()
    }
  }

}

/** This is the system switch, not evidence of a live service or a restricted setting. */
internal fun systemAccessibilityEnabled(context: Context): Boolean? = try {
  val expected = android.content.ComponentName(context, DeviceControlService::class.java)
  val services = android.provider.Settings.Secure.getString(
    context.contentResolver,
    android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
  )
  services.orEmpty().split(':').any { android.content.ComponentName.unflattenFromString(it) == expected }
} catch (_: Exception) {
  null
}
