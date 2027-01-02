package com.dsharnessmobile.shell

import android.content.Context
import android.os.Build
import com.dsharnessmobile.shell.nativecontrol.CuaPlatform
import com.dsharnessmobile.shell.nativecontrol.CuaRuntimeStatus
import com.dsharnessmobile.shell.nativecontrol.CuaPrepareDeadline
import com.dsharnessmobile.shell.nativecontrol.CuaPrepareCancellation
import com.dsharnessmobile.shell.nativecontrol.CuaStarterOutcome
import com.dsharnessmobile.shell.nativecontrol.CuaStarterTerminal
import org.json.JSONObject
import java.security.SecureRandom

/** App-owned opt-in. Never updates Android grants, scope, display or engine configuration. */
internal object PhoneControlCua {
  val platform = CuaPlatform(Build.VERSION.SDK_INT)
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
    val shell = if (platform.realAccessibilityOnly) null else ShizukuTransport.cachedCuaShellIdentity()
    val binding = Binding(prefs(c).getBoolean(KEY, false), ScreenScopePrefs.current(c), a11y, shell)
    if (previous != binding) { revision++; previous = binding }
    return binding
  }
  private fun Binding.runtimeStatus() =
    platform.status(enabled, revision.toULong().toString(), scope, a11y != null, shell != null)

  fun enabled(c: Context) = BuildConfig.PHONE_CONTROL_CUA && prefs(c).getBoolean(KEY, false)
  fun observeAllowed(c: Context) = !platform.realAccessibilityOnly && enabled(c)

  fun observationEpoch(c: Context): Long? {
    val epoch = consentEpoch
    return epoch.takeIf { observeAllowed(c) && consentEpoch == epoch }
  }
  @Synchronized fun status(c: Context): CuaRuntimeStatus {
    // No OS setting lookup, connector observation or permission request while off.
    if (!enabled(c)) return CuaRuntimeStatus(false, false, revision.toULong().toString())
    return read(c).runtimeStatus()
  }

  /** Final live consent at public DisplayManager entry; a cached privilege is not a grant. */
  fun admitsPrepare(c: Context, expected: String): Boolean {
    if (!status(c).admits(expected, ScreenTargets.VIRTUAL)) return false
    return ShizukuTransport.cuaAlreadyAuthorizedShell(c) && status(c).admits(expected, ScreenTargets.VIRTUAL)
  }

  fun prepareVirtual(c: Context, expected: String, starter: String? = null, autoStarter: Boolean = true, cancelled: () -> Boolean): JSONObject {
    // The first Presentation and its allocation share one 5s absolute budget inside
    // the established 6s private prepare RPC. The manual create-only UI is unchanged.
    val budget = if (autoStarter || starter != null)
      CuaPrepareDeadline { android.os.SystemClock.elapsedRealtime() } else null
    fun unavailable(code: String) = JSONObject().put("ok", false).put("code", code).put("executed", "no")
    val consent = observationEpoch(c) ?: return unavailable("cua-connector-unavailable")
    // The waiter's check is only local master/scope epoch and raw socket peer.
    // Full revision + live Android/Shizuku grant is checked before/after actual work.
    val peerCancelled = if (cancelled is CuaPrepareCancellation) cancelled::peerGone else cancelled
    val waitingCancelled = { peerCancelled() || observationEpoch(c) != consent }
    val liveAllowed = { !waitingCancelled() && admitsPrepare(c, expected) }
    val allowed = { budget?.permits(liveAllowed) ?: liveAllowed() }
    if (!allowed()) return unavailable("cua-connector-unavailable")
    if (starter != null) {
      // Resume only the verified pending allocation named by the previous capability frame.
      // Never retarget, recreate, or restart a starter already entered.
      val claim = VdisplayController.claimCuaStarter(starter) ?: return unavailable("cua-starter-not-pending")
      val result = CuaVirtualSeed.show(c.applicationContext, claim, requireNotNull(budget), waitingCancelled, allowed)
      if (result.executed == "yes" && liveAllowed()) ShizukuTransport.refreshPreparedCua(c.applicationContext, starter)
      return JSONObject().put("ok", result.executed == "yes").put("screenId", "virtual-1")
        .put("code", if (result.executed == "yes") "cua-virtual-reused" else result.code).put("executed", result.executed)
    }
    val receipt = VdisplayController.create(c.applicationContext, authorize = allowed, appOwnedCua = true, autoStarter = autoStarter)
    val token = receipt.opt("starterAllocation") as? String
    receipt.remove("starterAllocation") // allocation identity stays native, except the bounded pending token
    if (receipt.optString("code") == "cua-virtual-created" && token != null && autoStarter) {
      if (!allowed()) return receipt.put("ok", false).put("code", "cua-starter-not-shown").put("executed", "yes")
      val starterResult = VdisplayController.claimCuaStarter(token)?.let { CuaVirtualSeed.show(c.applicationContext,it,requireNotNull(budget),waitingCancelled,allowed) }
      if (starterResult != null && starterResult.executed != "yes") {
        // The allocation was created but no working starter was confirmed. Never pass off a
        // failed/unknown show as a functioning display; callers can inspect fresh native facts.
        return receipt.put("ok", false).put("code", starterResult.code)
          .put("executed", if (starterResult.executed == "unknown") "unknown" else "yes")
      }
      if (starterResult?.executed == "yes" && liveAllowed()) ShizukuTransport.refreshPreparedCua(c.applicationContext, token)
    } else if (receipt.optString("code") == "cua-virtual-reused" && token != null && autoStarter && allowed()) {
      // Reuse an already-owned allocation; metadata only, no re-seed or display creation.
      ShizukuTransport.refreshPreparedCua(c.applicationContext, token)
    }
    return receipt
  }

  /** A capability reply can only advertise a pending marker from the exact published allocation. */
  fun pendingStarter(c: Context, observed: JSONObject, response: JSONObject): String? {
    val state = status(c)
    if (!state.allows(ScreenTargets.VIRTUAL) || observed.optString("scope") != state.scope.wire ||
      response.optString("scope") != state.scope.wire || !response.optBoolean("ok")) return null
    val slot = observed.optJSONObject("screens")?.optJSONObject("virtual-1") ?: return null
    val id = slot.optInt("displayId",0)
    val allocation = slot.optString("allocationId").toLongOrNull() ?: return null
    val rows = response.optJSONArray("screens") ?: return null
    val matches = (0 until rows.length()).mapNotNull { rows.optJSONObject(it) }
      .count { it.optString("screenId") == "virtual-1" && it.optInt("displayId") == id }
    if (id <= 0 || matches != 1) return null
    return VdisplayController.cuaStarterPending(id,allocation)
  }

  @Synchronized fun settings(c: Context): String {
    if (!BuildConfig.PHONE_CONTROL_CUA) return JSONObject().put("managed", false).toString()
    val state = read(c)
    return JSONObject().put("managed", true).put("enabled", state.enabled).put("connectorReady", state.runtimeStatus().connectorReady)
      .put("supportsReal", true).put("scope", state.scope.wire)
      .put("realAccessibilityOnly", platform.realAccessibilityOnly)
      .put("accessibility", state.a11y != null).put("shell", state.shell != null).toString()
  }

  @Synchronized fun set(c: Context, value: Boolean): String {
    if (BuildConfig.PHONE_CONTROL_CUA && prefs(c).getBoolean(KEY, false) != value) {
      // apply updates process memory before returning, and persists through the normal Android lifecycle.
      prefs(c).edit().putBoolean(KEY, value).apply()
      consentEpoch++; revision++
      if (value) ShizukuTransport.refreshCuaConnection(c.applicationContext)
      else ShizukuTransport.stopCuaPending()
    }
    return settings(c)
  }

  @Synchronized fun setScope(c: Context, value: String): String {
    val old = ScreenScopePrefs.current(c)
    val new = ScreenScopePrefs.set(c, value)
    if (new != old) { consentEpoch++; revision++
      ShizukuTransport.stopCuaPending()
      if (enabled(c)) ShizukuTransport.refreshCuaConnection(c.applicationContext)
    }
    return new.wire
  }
}

/** A user-opened, inert sample on the app's own virtual display. Never starts or moves an Activity. */
internal object CuaReviewPage {
  // Only weak refs; Android owns the shown window. Always recheck consent/actual target on the UI thread.
  private var last = java.lang.ref.WeakReference<android.app.Presentation>(null)
  private var owner = java.lang.ref.WeakReference<android.app.Activity>(null)
  private var lastToken: String? = null
  fun closeOn(token: String) {
    if (token == lastToken) last.get()?.dismiss()
  }
  fun close(activity: android.app.Activity) {
    if (owner.get() !== activity) return
    runCatching { last.get()?.dismiss() }; last.clear(); owner.clear()
  }
  fun show(activity: android.app.Activity, target: SettingsTarget, active: () -> Boolean): Boolean {
    if (!active() || !target.live(activity)) return false
    val slot = VdisplayController.settingsDisplay() ?: return false
    if (!target.matches(slot) || last.get()?.isShowing == true) return false
    val panel = android.app.Presentation(activity, slot.display)
    val c = panel.context
    val box = android.widget.LinearLayout(c).apply {
      orientation = android.widget.LinearLayout.VERTICAL
      val pad = (20*c.resources.displayMetrics.density).toInt();setPadding(pad,pad,pad,pad)
    }
    val value = android.widget.EditText(c).apply { hint = UiText.t(activity, "输入测试文本", "Enter test text"); isSingleLine = true }
    val message = android.widget.TextView(c).apply { text = UiText.t(activity, "尚未点击", "Not clicked yet") }
    box.addView(android.widget.TextView(c).apply { text = UiText.t(activity, "CUA 本地测试页", "CUA local test page"); textSize = 22f })
    box.addView(value);box.addView(android.widget.Button(c).apply {
      text = UiText.t(activity, "测试点击", "Test click")
      setOnClickListener { message.text = UiText.t(activity, "已点击", "Clicked") }
    });box.addView(message)
    box.addView(android.widget.Button(c).apply { text = UiText.t(activity, "关闭测试页", "Close test page");setOnClickListener { panel.dismiss() } })
    panel.setContentView(box)
    // Never retry a failed secondary window on display 0.
    if (!active() || !target.live(activity)) return false
    try {
      panel.show()
      if (!active() || !target.live(activity) || !panel.isShowing) return false
      lastToken = target.token
      last = java.lang.ref.WeakReference(panel)
      owner = java.lang.ref.WeakReference(activity)
      return true
    } finally {
      if (last.get() !== panel) runCatching { panel.dismiss() }
    }
  }
}

/** An empty owned display has no Android window tree. Show only our own isolated starter window. */
internal object CuaVirtualSeed {
  const val TITLE = "DeepCode CUA owned starter"
  // Main thread only. Close only our own sample on the confirmed app's exact allocation.
  private var shown = java.lang.ref.WeakReference<android.app.Presentation>(null)
  private var shownToken: String? = null
  fun closeOn(token: String) {
    if (shownToken == token) shown.get()?.dismiss()
  }
  fun show(app: Context, claim: VdisplayController.StarterAttempt,
    budget: CuaPrepareDeadline, waitingCancelled: () -> Boolean, allowed: () -> Boolean): CuaStarterOutcome {
    val cacheConsent = PhoneControlCua.observationEpoch(app)
    val done = java.util.concurrent.CountDownLatch(1)
    val terminal = CuaStarterTerminal(budget)
    val handler = android.os.Handler(android.os.Looper.getMainLooper())
    val phase = java.util.concurrent.atomic.AtomicReference("queued")
    fun advance(name: String) {
      phase.set(name)
      android.util.Log.i("dsh-cua-starter", "phase=$name displayId=${claim.display.displayId} elapsedMs=${budget.elapsedMs()}")
    }
    val work = Runnable {
      var presentation: android.app.Presentation? = null
      var keepWindow = false
      try {
        advance("handler")
        if (!terminal.isOpen() || !allowed() || !claim.display.isValid || claim.display.displayId <= 0) return@Runnable
        val presentationFlag = claim.display.flags and android.view.Display.FLAG_PRESENTATION != 0
        val privateFlag = claim.display.flags and android.view.Display.FLAG_PRIVATE != 0
        android.util.Log.i("dsh-cua-starter", "allocated displayId=${claim.display.displayId} presentation=$presentationFlag private=$privateFlag")
        if (!presentationFlag) {
          terminal.rejectKnown("cua-starter-presentation-flag-missing")
          return@Runnable
        }
        val panel = android.app.Presentation(app, claim.display)
        presentation = panel
        val label = android.widget.TextView(panel.context).apply {
          text = UiText.t(app, "DeepCode 虚拟屏", "DeepCode virtual screen")
          setPadding(24,24,24,24)
          textSize = 24f
        }
        panel.setCancelable(false)
        panel.setTitle(TITLE)
        panel.setOnDismissListener { VdisplayController.dismissedCuaStarter(claim) }
        val box = android.widget.LinearLayout(panel.context).apply {
          orientation = android.widget.LinearLayout.VERTICAL
          addView(label)
          addView(android.widget.TextView(context).apply {
            setPadding(24, 12, 24, 24)
            text = UiText.t(app,
              "请用 getApp(“virtual-1:包名”) 授权并启动应用。也可以在手机控制的虚拟屏设置中选择应用。",
              "Select getApp(“virtual-1:package.name”) to authorize and launch, or choose an app in Phone control → Virtual screen settings.")
          })
        }
        panel.setContentView(box)
        advance("panel-built")
        if (!terminal.isOpen() || !allowed() || !VdisplayController.enterCuaStarterShow(claim)) return@Runnable
        // Once the allocation's barrier is consumed, no retry. Mark uncertainty before
        // the final live check, so a concurrent waiter cannot report false known-no.
        if (!terminal.enterShow()) return@Runnable
        advance("entered")
        if (!terminal.isOpen() || !allowed() || !VdisplayController.isCuaStarterCurrent(claim)) return@Runnable
        advance("show-call")
        try {
          panel.show()
        } catch (_: android.view.WindowManager.InvalidDisplayException) {
          terminal.rejectKnown("cua-starter-invalid-display")
          android.util.Log.w("dsh-cua-starter", "invalid-display")
          return@Runnable
        }
        advance("show-return")
        val confirmed = terminal.isOpen() && allowed() && VdisplayController.isCuaStarterCurrent(claim) && panel.isShowing
        // This final atomic publication may lose to the waiter/deadline. In that case
        // finally dismisses the late window instead of silently changing an unknown receipt.
        keepWindow = terminal.completeShown(confirmed)
        if (keepWindow) {
          shownToken = claim.token
          shown = java.lang.ref.WeakReference(panel)
          VdisplayController.confirmCuaStarter(claim)
          // Publish first: optional cache clearing is not part of proving show().
          // It must never delay or reverse an already confirmed receipt.
          done.countDown()
          android.util.Log.i("dsh-cua-starter",
            "shown displayId=${claim.display.displayId} attached=${panel.window?.decorView?.isAttachedToWindow == true}")
          if (android.os.Build.VERSION.SDK_INT >= 33 && cacheConsent != null &&
            PhoneControlCua.observationEpoch(app) == cacheConsent)
            runCatching { DeviceControlService.nativePlatformService()?.clearCache() }
        }
      } catch (failure: RuntimeException) {
        // Preserve uncertainty after the show entry. Log only a bounded exception class.
        android.util.Log.w("dsh-cua-starter", "show-failed ${failure.javaClass.simpleName}")
      } finally {
        if (!keepWindow) runCatching { presentation?.dismiss() }
        VdisplayController.finishCuaStarter(claim, terminal.close())
        done.countDown()
      }
    }
    val outcome: CuaStarterOutcome
    try {
      if (budget.remainingMs() > 0) {
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) work.run()
        else if (handler.post(work)) {
          while (terminal.isOpen() && !waitingCancelled()) {
            val remaining = budget.remainingMs()
            if (remaining <= 0L || done.await(minOf(remaining, 200L), java.util.concurrent.TimeUnit.MILLISECONDS)) break
          }
        }
      }
    } finally {
      // Close before removing callbacks: an already running main-thread show either
      // committed first or has an unknown result that can never become a late success.
      outcome = terminal.close()
      if (done.count != 0L) android.util.Log.w("dsh-cua-starter",
        "wait-ended phase=${phase.get()} elapsedMs=${budget.elapsedMs()} executed=${outcome.executed}")
      handler.removeCallbacks(work)
      VdisplayController.finishCuaStarter(claim, outcome)
    }
    return outcome
  }
}
