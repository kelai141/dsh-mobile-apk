package com.dsharnessmobile.shell

import android.content.Context
import com.dsharnessmobile.shell.nativecontrol.CuaRuntimeStatus
import com.dsharnessmobile.shell.nativecontrol.NativeShizukuFacts
import org.json.JSONObject
import java.security.SecureRandom

/** App-owned opt-in. Never updates Android grants, scope, display or engine configuration. */
internal object PhoneControlCua {
  private const val KEY = "enabled"
  private fun prefs(c: Context) = c.applicationContext.getSharedPreferences("dsh_phone_control_cua", Context.MODE_PRIVATE)
  private var consentEpoch = 0L
  private var revision = SecureRandom().nextLong().ushr(1)
  private data class Binding(val enabled: Boolean, val scope: ScreenScope, val a11y: Long?, val shell: String?)
  private var previous: Binding? = null

  @Synchronized private fun read(c: Context): Binding {
    val system = systemAccessibilityEnabled(c)
    val generation = DeviceControlService.bindingGeneration()
    val connected = DeviceControlService.connected()
    val a11y = generation.takeIf { system == true && connected && generation == DeviceControlService.bindingGeneration() }
    val shell = NativeShizukuFacts.shared.cuaShellIdentity().takeIf { !connected || system != null }
    val binding = Binding(prefs(c).getBoolean(KEY, false), ScreenScopePrefs.current(c), a11y, shell)
    if (previous != binding) { revision++; previous = binding }
    return binding
  }
  private fun Binding.ready() = scope == ScreenScope.VIRTUAL_ONLY && (a11y != null || shell != null)

  fun enabled(c: Context) = BuildConfig.PHONE_CONTROL_CUA && prefs(c).getBoolean(KEY, false)
  fun observeAllowed(c: Context) = enabled(c) && ScreenScopePrefs.current(c) == ScreenScope.VIRTUAL_ONLY

  @Synchronized fun observationEpoch(c: Context): Long? = consentEpoch.takeIf { observeAllowed(c) }
  @Synchronized fun status(c: Context): CuaRuntimeStatus {
    // No OS setting lookup, connector observation or permission request while off.
    if (!enabled(c)) return CuaRuntimeStatus(false, false, revision.toULong().toString())
    val state = read(c)
    return CuaRuntimeStatus(state.enabled, state.ready(), revision.toULong().toString())
  }

  @Synchronized fun settings(c: Context): String {
    if (!BuildConfig.PHONE_CONTROL_CUA) return JSONObject().put("managed", false).toString()
    val state = read(c)
    return JSONObject().put("managed", true).put("enabled", state.enabled).put("connectorReady", state.ready())
      .put("accessibility", state.a11y != null).put("shell", state.shell != null).toString()
  }

  @Synchronized fun set(c: Context, value: Boolean): String {
    if (BuildConfig.PHONE_CONTROL_CUA && prefs(c).getBoolean(KEY, false) != value) {
      // apply updates process memory before returning, and persists through the normal Android lifecycle.
      prefs(c).edit().putBoolean(KEY, value).apply()
      consentEpoch++; revision++
      if (value) ShizukuTransport.prepareCuaBoundOwner(c.applicationContext)
    }
    return settings(c)
  }

  @Synchronized fun setScope(c: Context, value: String): String {
    val old = ScreenScopePrefs.current(c)
    val new = ScreenScopePrefs.set(c, value)
    if (new != old) { consentEpoch++; revision++
      if (new == ScreenScope.VIRTUAL_ONLY && enabled(c)) ShizukuTransport.prepareCuaBoundOwner(c.applicationContext)
    }
    return new.wire
  }
}
