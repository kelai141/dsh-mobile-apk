package com.dsharnessmobile.shell

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.os.Process
import com.dsharnessmobile.shell.nativecontrol.NativeShizukuMotion

/** Per owned allocation, accessed under the registry lock. Uncertain launches survive dialog changes. */
internal class SettingsLaunchGuard {
  private val unknown = mutableSetOf<String>()
  private var running: String? = null
  val busy get() = running != null
  fun begin(pkg: String): Boolean {
    if (busy || pkg in unknown) return false
    running = pkg
    return true
  }
  fun finish(pkg: String, uncertain: Boolean) {
    if (running != pkg) return
    if (uncertain) unknown.add(pkg)
    running = null
  }
}

/** No URI, extras, free-form component or package entry. Re-enumerate on the final dispatch path. */
internal data class SettingsApp(
  val pkg: String, val component: String, val uid: Int, val source: String, val label: String,
) {
  companion object {
    internal fun eligibleUserApp(uid: Int, owner: Int, flags: Int): Boolean =
      uid != owner && uid >= 0 && uid / 100_000 == owner / 100_000 && uid % 100_000 >= Process.FIRST_APPLICATION_UID &&
        flags and ApplicationInfo.FLAG_INSTALLED != 0 &&
        flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP or
          ApplicationInfo.FLAG_SUSPENDED) == 0

    @Suppress("DEPRECATION")
    fun choices(context: Context, only: String? = null): List<SettingsApp> {
      val query = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(only)
      val pm = context.packageManager
      return pm.queryIntentActivities(query, 0).mapNotNull { row ->
        val info = row.activityInfo ?: return@mapNotNull null
        val app = info.applicationInfo ?: return@mapNotNull null
        val pkg = info.packageName
        val name = "$pkg/${info.name}"
        if (pkg != app.packageName || pkg == context.packageName || pkg == "moe.shizuku.privileged.api" ||
          !info.enabled || !info.exported || !info.permission.isNullOrEmpty() || !app.enabled ||
          !eligibleUserApp(app.uid, Process.myUid(), app.flags) ||
          !NativeShizukuMotion.validPackage(pkg) || NativeShizukuMotion.parseComponent(pkg, name) != name)
          return@mapNotNull null
        val label = row.loadLabel(pm).toString().replace(Regex("""[\p{C}\p{Zl}\p{Zp}]"""), " ").trim().take(60)
        SettingsApp(pkg, name, app.uid, app.sourceDir ?: return@mapNotNull null, label.ifEmpty { pkg })
      }.distinctBy { it.component }.sortedBy { it.label }
    }
  }
}

/** Only these fixed requests can reach the existing, already bound shell from native settings. */
internal class SettingsCommand private constructor(private val args: Array<String>, val launch: Boolean = false) {
  val argv get() = args.copyOf()

  companion object {
    private fun filter(service: String, pattern: String) = SettingsCommand(arrayOf(
      "/system/bin/sh", "-c", "set -o pipefail; /system/bin/dumpsys $service | /system/bin/grep -E '$pattern'"))
    fun services() = filter("accessibility", "^[[:space:]]*(User state\\[|attributes: *\\{id=|Crashed services:)")
    fun displays() = filter("SurfaceFlinger", "^[[:space:]]*(Virtual Display [0-9]+|name=\")")
    fun screencap() = SettingsCommand(arrayOf("/system/bin/sh", "-c", "test -x /system/bin/screencap"))
    fun activities(pkg: String): SettingsCommand {
      // Match a single validated package in the shell. Avoid transferring other apps' activity
      // records and overflowing the bounded RPC. Keep all display and section boundaries.
      require(NativeShizukuMotion.validPackage(pkg))
      val literal = pkg.replace(".", "[.]")
      return filter("activity activities",
        "^[[:space:]]*Display( #|:)|^ActivityTaskSupervisor|" +
          "ActivityRecord[{].*[[:space:]:]$literal/")
    }
    fun start(app: SettingsApp, display: Int): SettingsCommand {
      require(display > 0 && app.uid >= 0 && NativeShizukuMotion.validPackage(app.pkg) &&
        NativeShizukuMotion.parseComponent(app.pkg, app.component) == app.component)
      return SettingsCommand(arrayOf("/system/bin/am", "start", "-W", "--user", (app.uid / 100_000).toString(),
        "--display", display.toString(), "-a", Intent.ACTION_MAIN, "-c", Intent.CATEGORY_LAUNCHER,
        "-n", app.component), launch = true)
    }
  }
}

internal data class SettingsReply(val ok: Boolean, val output: String, val dispatched: Boolean = true)

/** A null reply after entry is indeterminate. Never run another start to clarify it. */
internal object SettingsVirtualLaunch {
  enum class Result(val uncertain: Boolean = false) {
    CHANGED, NO_TASK_DATA, OTHER_DISPLAY, DENIED(true), UNCONFIRMED(true), WRONG_DISPLAY(true), CONFIRMED,
  }

  private val header = Regex("""^\s*Display(?: #|:\s*mDisplayId=)(\d+)\b""")
  private fun taskData(text: String, display: Int): Boolean {
    val ids = text.lineSequence().mapNotNull { line ->
      val match = header.find(line) ?: return@mapNotNull null
      match.groupValues[1].toIntOrNull()
    }.toSet()
    return 0 in ids && display in ids && !NativeShizukuMotion.reportsError(text)
  }

  fun managed(context: Context, pkg: String, authorize: () -> Boolean): org.json.JSONObject {
    fun result(code: String, executed: String = "no", ok: Boolean = false) = org.json.JSONObject()
      .put("screenId", ScreenTargets.VIRTUAL).put("code", code).put("executed", executed).put("ok", ok)
    val target = SettingsTarget.capture(context) ?: return result("stale-target")
    val shell = target.shell ?: return result("shizuku-offline")
    val choice = SettingsApp.choices(context, pkg).firstOrNull { it.pkg == pkg } ?: return result("launcher-unavailable")
    val current = { target.current(context) }
    if (!target.live(context) || !VdisplayController.beginSettingsLaunch(target.token, pkg))
      return result("vd-launch-unavailable")
    var uncertain = true
    val outcome = try {
      execute(choice, target.display, current) { request, allowed ->
        ShizukuTransport.settingsCommand(context, shell, request, allowed,
          beforeDispatch = { !request.launch || authorize() }) {
          !request.launch || allowed() && choice in SettingsApp.choices(context, pkg)
        }
      }.also { uncertain = it.uncertain }
    } finally {
      VdisplayController.finishSettingsLaunch(target.token, pkg, uncertain)
    }
    if (outcome != Result.CONFIRMED || !current()) {
      val dispatched = outcome !in listOf(Result.CHANGED, Result.OTHER_DISPLAY, Result.NO_TASK_DATA)
      return result("vd-launch-" + outcome.name.lowercase(), if (dispatched) "unknown" else "no")
    }
    android.os.Handler(android.os.Looper.getMainLooper()).post {
      if (current()) {
        CuaVirtualSeed.closeOn(target.token)
        CuaReviewPage.closeOn(target.token)
        target.refresh(context)
      }
    }
    return result("vd-launched", "yes", true)
  }

  fun execute(app: SettingsApp, display: Int, current: () -> Boolean,
    run: (SettingsCommand, () -> Boolean) -> SettingsReply?): Result {
    if (display <= 0 || !current()) return Result.CHANGED
    val probe = SettingsCommand.activities(app.pkg)
    val before = run(probe, current)
    if (!current()) return Result.CHANGED
    if (before?.ok != true || !taskData(before.output, display)) return Result.NO_TASK_DATA
    if (VdisplayController.displaysRunning(app.pkg, before.output).any { it != display }) return Result.OTHER_DISPLAY
    val start = SettingsCommand.start(app, display)
    if (!current()) return Result.CHANGED
    val reply = run(start, current) ?: return Result.UNCONFIRMED
    if (!reply.dispatched) return Result.CHANGED
    if (!current()) return Result.UNCONFIRMED
    if (!reply.ok || NativeShizukuMotion.reportsError(reply.output) ||
      reply.output.contains("Permission Denial", ignoreCase = true)) return Result.DENIED
    val status = reply.output.lineSequence().map { it.trim() }.filter { it.startsWith("Status:") }.singleOrNull()
    if (status != "Status: ok") return Result.UNCONFIRMED
    val after = run(probe, current) ?: return Result.UNCONFIRMED
    if (!after.ok || !current() || !taskData(after.output, display)) return Result.UNCONFIRMED
    val landed = VdisplayController.displaysRunning(app.pkg, after.output)
    if (landed.any { it != display }) return Result.WRONG_DISPLAY
    if (landed != setOf(display)) return Result.UNCONFIRMED
    // A history record or another profile's activity cannot prove a foreground window.
    val resumed = Regex("""(?:topResumedActivity|mResumedActivity)\s*[:=]\s*ActivityRecord\{[^}]*\bu${app.uid / 100_000}\s+${Regex.escape(app.pkg)}/""")
    val foreground = after.output.lineSequence().filter {
      header.containsMatchIn(it) || it.startsWith("ActivityTaskSupervisor") || resumed.containsMatchIn(it)
    }.joinToString("\n")
    return if (VdisplayController.displaysRunning(app.pkg, foreground) == setOf(display) && current())
      Result.CONFIRMED else Result.UNCONFIRMED
  }
}
