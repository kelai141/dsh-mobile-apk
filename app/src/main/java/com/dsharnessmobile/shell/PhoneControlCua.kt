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
  @Volatile private var consentEpoch = 0L
  private var revision = SecureRandom().nextLong().ushr(1)
  private data class Binding(val enabled: Boolean, val scope: ScreenScope, val a11y: Long?, val shell: String?)
  private var previous: Binding? = null

  @Synchronized private fun read(c: Context): Binding {
    val system = systemAccessibilityEnabled(c)
    val generation = DeviceControlService.bindingGeneration()
    val connected = DeviceControlService.connected()
    val a11y = generation.takeIf { system == true && connected && generation == DeviceControlService.bindingGeneration() }
    val shell = NativeShizukuFacts.shared.cuaShellIdentity()
    val binding = Binding(prefs(c).getBoolean(KEY, false), ScreenScopePrefs.current(c), a11y, shell)
    if (previous != binding) { revision++; previous = binding }
    return binding
  }
  private fun Binding.ready() = scope == ScreenScope.VIRTUAL_ONLY && (a11y != null || shell != null)

  fun enabled(c: Context) = BuildConfig.PHONE_CONTROL_CUA && prefs(c).getBoolean(KEY, false)
  fun observeAllowed(c: Context) = enabled(c) && ScreenScopePrefs.current(c) == ScreenScope.VIRTUAL_ONLY

  fun observationEpoch(c: Context): Long? {
    val epoch = consentEpoch
    return epoch.takeIf { observeAllowed(c) && consentEpoch == epoch }
  }
  @Synchronized fun status(c: Context): CuaRuntimeStatus {
    // No OS setting lookup, connector observation or permission request while off.
    if (!enabled(c)) return CuaRuntimeStatus(false, false, revision.toULong().toString())
    val state = read(c)
    return CuaRuntimeStatus(state.enabled, state.ready(), revision.toULong().toString())
  }

  /** Final live consent at public DisplayManager entry; a cached privilege is not a grant. */
  fun admitsPrepare(c: Context, expected: String): Boolean {
    if (!status(c).admits(expected)) return false
    val a11y = systemAccessibilityEnabled(c) == true && DeviceControlService.connected()
    return a11y || ShizukuTransport.cuaAlreadyAuthorizedShell(c)
  }

  fun prepareVirtual(c: Context, expected: String, cancelled: () -> Boolean): JSONObject {
    val allowed = { !cancelled() && admitsPrepare(c, expected) }
    if (!allowed()) return JSONObject().put("ok", false).put("code", "cua-connector-unavailable").put("executed", "no")
    val receipt = VdisplayController.create(c.applicationContext, authorize = allowed, appOwnedCua = true)
    if (receipt.optString("code") == "cua-virtual-created" && allowed()) {
      CuaVirtualSeed.show(c.applicationContext, allowed)
      // Immediately try the existing, authorized per-window observer. The regular heartbeat also
      // runs if a ROM delivers window metadata later; neither probe launches or requests grants.
      if (allowed()) ShizukuTransport.observeBoundCua(c.applicationContext)
    }
    return receipt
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
      else ShizukuTransport.stopCuaPending()
    }
    return settings(c)
  }

  @Synchronized fun setScope(c: Context, value: String): String {
    val old = ScreenScopePrefs.current(c)
    val new = ScreenScopePrefs.set(c, value)
    if (new != old) { consentEpoch++; revision++
      if (new == ScreenScope.VIRTUAL_ONLY && enabled(c)) ShizukuTransport.prepareCuaBoundOwner(c.applicationContext)
      else ShizukuTransport.stopCuaPending()
    }
    return new.wire
  }
}

/** A user-opened, inert sample on the app's own virtual display. Never starts or moves an Activity. */
internal object CuaReviewPage {
  // Only weak refs; Android owns the shown window. Always recheck consent/actual target on the UI thread.
  private var last = java.lang.ref.WeakReference<android.app.Presentation>(null)
  private var owner = java.lang.ref.WeakReference<android.app.Activity>(null)
  fun close(activity: android.app.Activity) {
    if (owner.get() !== activity) return
    runCatching { last.get()?.dismiss() }; last.clear(); owner.clear()
  }
  fun show(activity: android.app.Activity) {
    try { showOwned(activity) } catch (_: RuntimeException) { /* invalid/removed secondary window; no fallback */ }
  }
  private fun showOwned(activity: android.app.Activity) {
    if (!PhoneControlCua.status(activity).let { it.enabled && it.connectorReady }) return
    val slot = VdisplayController.nativeDisplayAllocations().singleOrNull { it.alias == "virtual-1" } ?: return
    if (slot.display.displayId <= 0 || !slot.display.isValid || last.get()?.isShowing == true) return
    val panel = android.app.Presentation(activity, slot.display)
    val c = panel.context
    val box = android.widget.LinearLayout(c).apply {
      orientation = android.widget.LinearLayout.VERTICAL
      val pad = (20*c.resources.displayMetrics.density).toInt();setPadding(pad,pad,pad,pad)
    }
    val value = android.widget.EditText(c).apply { hint = "输入测试文本"; isSingleLine = true }
    val message = android.widget.TextView(c).apply { text = "尚未点击" }
    box.addView(android.widget.TextView(c).apply { text = "CUA 本地测试页"; textSize = 22f })
    box.addView(value);box.addView(android.widget.Button(c).apply {
      text = "测试点击";setOnClickListener { message.text = "已点击" }
    });box.addView(message)
    box.addView(android.widget.Button(c).apply { text = "关闭测试页";setOnClickListener { panel.dismiss() } })
    panel.setContentView(box)
    // Never retry a failed secondary window on display 0.
    panel.show();last = java.lang.ref.WeakReference(panel);owner = java.lang.ref.WeakReference(activity)
  }
}

/** An empty owned display has no Android window tree. Show only our own isolated starter window. */
internal object CuaVirtualSeed {
  const val TITLE = "DeepCode CUA owned starter"
  fun show(app: Context, allowed: () -> Boolean) {
    val slot = VdisplayController.nativeDisplayAllocations().singleOrNull { it.alias == "virtual-1" } ?: return
    val id = slot.display.displayId
    if (id <= 0) return
    val done = java.util.concurrent.CountDownLatch(1)
    val finished = java.util.concurrent.atomic.AtomicBoolean(false)
    val handler = android.os.Handler(android.os.Looper.getMainLooper())
    val work = Runnable {
      try {
        if (finished.get() || !allowed() || !VdisplayController.isNativeDisplayAllocationCurrent(slot.alias, id, slot.allocationId)) return@Runnable
        val panel = android.app.Presentation(app, slot.display)
        val label = android.widget.TextView(panel.context).apply {
          text = UiText.t(app, "DeepCode 虚拟屏", "DeepCode virtual screen")
          setPadding(24,24,24,24)
          textSize = 24f
        }
        panel.setTitle(TITLE)
        val box = android.widget.LinearLayout(panel.context).apply {
          orientation = android.widget.LinearLayout.VERTICAL
          addView(label)
          addView(android.widget.Button(context).apply {
            text = UiText.t(app, "关闭起始页", "Close starter")
            setOnClickListener { panel.dismiss() }
          })
        }
        panel.setContentView(box)
        if (finished.get() || !allowed() || !VdisplayController.isNativeDisplayAllocationCurrent(slot.alias, id, slot.allocationId)) return@Runnable
        panel.show()
        // Android Presentation automatically dismisses on display removal.
        if (finished.get() || !allowed()) panel.dismiss()
      } catch (_: RuntimeException) {
        // The ROM may refuse presentation on this owned display. No fallback to the real display.
      } finally { done.countDown() }
    }
    if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) work.run()
    else if (handler.post(work)) {
      try { done.await(1200, java.util.concurrent.TimeUnit.MILLISECONDS) }
      finally { finished.set(true); handler.removeCallbacks(work) }
    }
  }
}
