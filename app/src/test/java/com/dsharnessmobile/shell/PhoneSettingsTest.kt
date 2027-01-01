package com.dsharnessmobile.shell

import android.content.pm.ApplicationInfo
import com.dsharnessmobile.shell.SettingsVirtualLaunch.Result
import com.dsharnessmobile.shell.nativecontrol.CuaPrepareDeadline
import com.dsharnessmobile.shell.nativecontrol.CuaStarterOutcome
import com.dsharnessmobile.shell.nativecontrol.CuaStarterTerminal
import com.dsharnessmobile.shell.nativecontrol.CuaStarterProgress
import com.dsharnessmobile.shell.nativecontrol.DisplayCapabilities
import com.dsharnessmobile.shell.nativecontrol.NativeShizukuFacts
import com.dsharnessmobile.shell.nativecontrol.managedReaderOperations
import com.dsharnessmobile.shell.nativecontrol.refreshBoundCua
import java.io.File
import org.junit.Assert.*
import org.junit.Test

/** Native settings logic with a deterministic transport, no Android binder or system writes. */
class PhoneSettingsTest {
  private val pkg = "com.example.client"
  private val app = SettingsApp(pkg, "$pkg/$pkg.Main", 10236, "source", "Client")
  private val displays = "Display #0 (activities from top to bottom):\nDisplay #3 (activities from top to bottom):\n"
  private val resumed = " topResumedActivity=ActivityRecord{f1 u0 $pkg/.Main t5}"
  private val accepted = SettingsReply(true, "Status: ok")
  private val landed = SettingsReply(true, displays + resumed)

  // Exercise the original cleanup path when running these assertions against the old implementation.
  @Suppress("EXTENSION_SHADOWED_BY_MEMBER", "UNUSED_PARAMETER")
  private fun CuaStarterProgress.finish(attempt: Int, outcome: CuaStarterOutcome) = finish(attempt)

  private val invalidDisplay = CuaStarterOutcome("no", "cua-starter-invalid-display")

  @Test fun invalidDisplayAfterOrdinaryFinishAllowsAppLaunch() {
    val state = CuaStarterProgress(true)
    val attempt = requireNotNull(state.claim())
    assertTrue(state.enterShow(attempt))
    state.finish(attempt)
    state.finish(attempt, invalidDisplay)
    assertNull(state.claim())
    assertTrue(state.reserveAppLaunch())
  }

  @Test fun invalidDisplayAllowsManualRestoreAndLateCleanupCannotReleaseIt() {
    val state = CuaStarterProgress(true)
    val attempt = requireNotNull(state.claim())
    assertTrue(state.enterShow(attempt))
    state.finish(attempt, invalidDisplay)
    val restored = state.claimFromSettings()
    assertNotNull(restored)
    assertTrue(state.enterShow(requireNotNull(restored)))
    state.finish(attempt, invalidDisplay)
    state.finish(restored)
    assertFalse(state.reserveAppLaunch())
    assertNull(state.claimFromSettings())
  }

  @Test fun missingPresentationFlagClosesAutomaticStarterBeforeShow() {
    val state = CuaStarterProgress(true)
    val attempt = requireNotNull(state.claim())
    state.finish(attempt, CuaStarterOutcome("no", "cua-starter-presentation-flag-missing"))
    assertNull(state.claim())
    assertTrue(state.reserveAppLaunch())
  }

  @Test fun invalidDisplayAfterDeadlineLeavesShowUnconfirmed() {
    var now = 0L
    val deadline = CuaPrepareDeadline { now }
    val terminal = CuaStarterTerminal(deadline)
    val state = CuaStarterProgress(true)
    val attempt = requireNotNull(state.claim())
    assertTrue(state.enterShow(attempt))
    assertTrue(terminal.enterShow())
    now += deadline.remainingMs()
    assertFalse(terminal.rejectKnown(invalidDisplay.code))
    val outcome = terminal.close()
    assertEquals("unknown", outcome.executed)
    state.finish(attempt, outcome)
    assertFalse(state.reserveAppLaunch())
    assertNull(state.claimFromSettings())
    assertNull(state.claim())
  }

  @Test fun restoredStarterRequiresConfirmedDismissalAndNeverRearmsAutomaticPreparation() {
    val state = CuaStarterProgress(true)
    val initial = requireNotNull(state.claim())
    assertNull(state.claimFromSettings())
    assertFalse(state.reserveAppLaunch())
    assertTrue(state.enterShow(initial))
    state.confirmShown(initial)
    state.finish(initial)
    assertNull(state.claimFromSettings())
    state.dismissed(initial + 1)
    assertNull(state.claimFromSettings())
    state.dismissed(initial)
    assertFalse(state.pending())
    assertNull(state.claim())
    val restored = requireNotNull(state.claimFromSettings())
    assertTrue(state.enterShow(restored))
    state.confirmShown(restored)
    state.finish(restored)
    state.dismissed(initial)
    assertNull(state.claimFromSettings())
    state.dismissed(restored)
    assertNotNull(state.claimFromSettings())
    assertNull(state.claim())
  }

  @Test fun lostStarterReceiptCannotBeReplayedEvenAfterLateDismissal() {
    val state = CuaStarterProgress(true)
    val first = requireNotNull(state.claim())
    assertTrue(state.enterShow(first))
    state.finish(first)
    state.dismissed(first)
    assertFalse(state.pending())
    assertNull(state.claimFromSettings())
    assertFalse(state.reserveAppLaunch())
  }

  @Test fun manualCreationAndExplicitAppLaunchDoNotStartAnAutomaticWindow() {
    val created = CuaStarterProgress(false)
    assertNull(created.claim())
    assertNotNull(created.claimFromSettings())
    val pending = CuaStarterProgress(true)
    assertTrue(pending.reserveAppLaunch())
    assertFalse(pending.pending())
    assertNull(pending.claim())
  }

  @Test fun unknownAppReceiptStaysBlockedOnThisAllocationAcrossDialogReopens() {
    val guard = SettingsLaunchGuard()
    assertTrue(guard.begin(pkg))
    assertFalse(guard.begin("another"))
    guard.finish("another", false)
    assertTrue(guard.busy)
    guard.finish(pkg, true)
    assertFalse(guard.busy)
    assertFalse(guard.begin(pkg))
    assertTrue(guard.begin("another"))
    guard.finish("another", false)
    assertTrue(guard.begin("another"))
    assertTrue(SettingsLaunchGuard().begin(pkg))
  }

  private fun runLaunch(before: SettingsReply? = SettingsReply(true, displays), start: SettingsReply? = accepted,
    after: SettingsReply? = landed, display: Int = 3, loseAt: Int = -1, launches: Int = 1): Result {
    var commands = 0
    var starts = 0
    val result = SettingsVirtualLaunch.execute(app, display, { commands != loseAt }) { command, allowed ->
      assertTrue(allowed())
      commands++
      if (command.launch) {
        starts++
        assertEquals(listOf("/system/bin/am", "start", "-W", "--user", "0", "--display", "3",
          "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-n", app.component),
          command.argv.toList())
        start
      } else {
        assertTrue(command.argv.last().contains("dumpsys activity activities"))
        if (commands == 1) before else after
      }
    }
    assertEquals(launches, starts)
    assertTrue(commands <= 3)
    return result
  }

  @Test fun confirmationRequiresResumedActivityOnExactlyTheChosenDisplay() {
    assertEquals(Result.CONFIRMED, runLaunch())
    assertEquals(Result.CONFIRMED, runLaunch(after = SettingsReply(true, "Display #0\nDisplay: mDisplayId=3\n$resumed")))
    for (bad in listOf("", displays, displays + resumed.replace("u0", "u10"),
      displays + resumed.replace("topResumedActivity", "mLastPausedActivity"),
      displays + resumed.replace("topResumedActivity", "mLastPausedActivity") + "\nActivityTaskSupervisor\n$resumed",
      displays + resumed.replace(pkg, "${pkg}other"))) {
      assertEquals(Result.UNCONFIRMED, runLaunch(after = SettingsReply(true, bad)))
    }
    val elsewhere = "Display #0\n$resumed\nDisplay #3\n"
    assertEquals(Result.WRONG_DISPLAY, runLaunch(after = SettingsReply(true, elsewhere)))
    assertEquals(Result.WRONG_DISPLAY, runLaunch(after = SettingsReply(true, elsewhere + resumed)))
  }

  @Test fun absenceOfTaskEvidenceOrExistingOtherDisplayTaskStopsBeforeLaunch() {
    for (invalid in listOf(null, SettingsReply(false, displays), SettingsReply(true, "Permission Denial"),
      SettingsReply(true, "Display #3\n"), SettingsReply(true, "Display #0\nDisplay #31\n"))) {
      assertEquals(Result.NO_TASK_DATA, runLaunch(before = invalid, launches = 0))
    }
    assertEquals(Result.OTHER_DISPLAY, runLaunch(
      before = SettingsReply(true, "Display #0\n$resumed\nDisplay #3\n"), launches = 0))
    assertEquals(Result.CHANGED, runLaunch(display = 0, launches = 0))
    assertEquals(Result.CHANGED, runLaunch(loseAt = 0, launches = 0))
    assertEquals(Result.CHANGED, runLaunch(loseAt = 1, launches = 0))
  }

  @Test fun noRetryOnDenialTimeoutChangedGrantOrMissingReadback() {
    for (denied in listOf(SettingsReply(false,""), SettingsReply(true,"Permission Denial"),
      SettingsReply(true,"Error: not allowed"))) {
      assertEquals(Result.DENIED, runLaunch(start = denied))
    }
    assertEquals(Result.CHANGED, runLaunch(start = SettingsReply(false, "", dispatched = false)))
    for (ambiguous in listOf("", "Status: timeout", "Status: ok\nStatus: timeout")) {
      assertEquals(Result.UNCONFIRMED, runLaunch(start = SettingsReply(true, ambiguous)))
    }
    assertEquals(Result.UNCONFIRMED, runLaunch(start = null))
    assertEquals(Result.UNCONFIRMED, runLaunch(after = null))
    assertEquals(Result.UNCONFIRMED, runLaunch(loseAt = 2))
    assertEquals(Result.UNCONFIRMED, runLaunch(loseAt = 3))
  }

  @Test fun usersAndSystemAppsAreIsolatedBeforeLaunch() {
    val installed = ApplicationInfo.FLAG_INSTALLED
    fun eligible(uid: Int, flags: Int = installed) = SettingsApp.eligibleUserApp(uid, 10200, flags)
    assertTrue(eligible(app.uid))
    for (uid in listOf(0, 2000, 10200, 1010236)) assertFalse(eligible(uid))
    assertFalse(eligible(app.uid, 0))
    for (flag in listOf(ApplicationInfo.FLAG_SYSTEM, ApplicationInfo.FLAG_UPDATED_SYSTEM_APP, ApplicationInfo.FLAG_SUSPENDED))
      assertFalse(eligible(app.uid, installed or flag))
    val inspect = SettingsCommand.activities(pkg)
    assertTrue(inspect.argv.last().contains("com[.]example[.]client/"))
    inspect.argv[0] = "changed"
    assertEquals("/system/bin/sh", inspect.argv[0])
    assertTrue(runCatching { SettingsCommand.activities("$pkg'") }.isFailure)
  }

  @Test fun onlyTheSelectedLauncherAndPositiveDisplayCanProduceAnArgv() {
    for (other in listOf(app.copy(pkg = "com.x"), app.copy(component = "$pkg/.Main extra"),
        app.copy(component = "$pkg/.Main\n"), app.copy(uid = -1), app.copy(pkg = "--display"))) {
      assertTrue(runCatching { SettingsCommand.start(other, 3) }.isFailure)
    }
    assertTrue(runCatching { SettingsCommand.start(app, 0) }.isFailure)
    assertTrue(runCatching { SettingsCommand.start(app, -1) }.isFailure)
    assertEquals("10", SettingsCommand.start(app.copy(uid = 1010236), 3).argv[4])
  }

  @Test fun crashListRequiresExactComponentAndUser() {
    val cls = "$pkg.DeviceControlService"
    val mine = "User state[\n    attributes:{id=0, active=true}\n"
    val other = mine.replace("id=0", "id=10")
    fun parse(dump: String) = PhoneChannelHealth.systemCrash(dump, 0, pkg, cls)
    fun row(body: String) = "    Crashed services:{$body}\n"
    assertEquals(true, parse(mine + row("$pkg/$cls")))
    assertEquals(true, parse(mine + row("{org.example/.Else}, {$pkg/.DeviceControlService}")))
    assertEquals(false, parse(other + row("$pkg/$cls") + mine + row("")))
    assertEquals(false, parse(mine + row("$pkg/${cls}Other, ${pkg}2/$cls")))
    assertNull(parse(other + row("$pkg/$cls")))
    assertNull(parse(row("$pkg/$cls")))
    assertNull(parse(mine + row("$pkg/$cls") + row("")))
    assertNull(parse(mine + row("not a component")))
    assertNull(parse(mine + "Crashed services:{{$pkg/$cls}"))
    assertNull(parse(mine + "Enabled services:{$pkg/$cls}"))
  }

  @Test fun crashEvidenceExpiresAndCannotSurviveRebindingOrSwitchChanges() {
    val sample = PhoneChannelHealth.Sample(8, true, 1000, 20, true, null)
    assertEquals(PhoneChannelHealth.CRASHED, sample.state(8, true, false, 21))
    assertNull(sample.state(9, true, false, 21))
    assertNull(sample.state(8, true, true, 21))
    assertNull(sample.state(8, false, false, 21))
    assertNull(sample.state(8, null, false, 21))
    assertNull(sample.state(8, true, false, 30_021))
    assertNull(sample.state(8, true, false, 19))
    assertNull(sample.copy(crash = null).state(8, true, false, 21))
    assertEquals(PhoneChannelHealth.RESTRICTED,
      sample.copy(enabled = false, restricted = true).state(8, false, false, 21))
    assertNull(sample.copy(enabled = false, restricted = null).state(8, false, false, 21))
  }

  @Test fun managedNodeActionsRequireTreeEvidenceButCaptureAndInputAreIndependent() {
    assertEquals(listOf("screenshot"), managedReaderOperations(listOf("nodeText", "click", "screenshot")))
    assertEquals(listOf("snapshot", "keyEvent"), managedReaderOperations(listOf("snapshot", "click", "setText", "keyEvent")))
    val supported = listOf("snapshot", "click", "setText", "nodeText", "screenshot", "longClick", "scroll")
    val inputs = listOf("swipe", "global", "launchApp", "vdLaunchApp")
    assertEquals(supported + inputs, managedReaderOperations(supported + inputs + listOf("vdLaunch", "readRegion")))
    val facts = NativeShizukuFacts(clock = { 10L })
    refreshBoundCua(facts, facts.tokenAt(1), { true }, { true }, { true }, { true }, { true }, { 2000 },
      { mapOf(3 to DisplayCapabilities("virtual-1", 14, 7L)) })
    val reported = facts.snapshotForAllocations(mapOf(3 to ("virtual-1" to 7L)))
    val operations = reported.getJSONObject("displayOperations").getJSONArray("3")
    assertEquals(supported.toSet(), (0 until operations.length()).map { operations.getString(it) }.toSet())
    assertEquals(operations.toString(), reported.getJSONObject("supportedOps").getJSONArray("ops").toString())
    facts.onGranted(facts.token(), false)
    assertFalse(facts.snapshotForAllocations(mapOf(3 to ("virtual-1" to 7L))).has("displayOperations"))
  }

  @Test fun observedAgeAndCaptureArePinnedToTheLiveShellAndAllocation() {
    var now = 1_000L
    val facts = NativeShizukuFacts(clock = { now }, ttlMs = 500L)
    val ticket = facts.tokenAt(1)
    refreshBoundCua(facts, ticket, { true }, { true }, { true }, { true }, { true }, { 2000 },
      { mapOf(3 to DisplayCapabilities("virtual-1", 14, 7L)) })
    now += 10
    assertEquals(NativeShizukuFacts.VirtualObservation(14, 10), facts.virtualObservation(3, 7))
    assertNull(facts.virtualObservation(3, 8))
    assertNull(facts.virtualObservation(4, 7))
    facts.onDisplayCapabilities(facts.token(), mapOf(3 to DisplayCapabilities("virtual-1", 2, 7L)))
    assertEquals(2, facts.virtualObservation(3, 7)?.bits)
    now += 495
    assertNull(facts.virtualObservation(3, 7))
    assertFalse(facts.snapshotForAllocations(mapOf(3 to ("virtual-1" to 7L))).has("displayOperations"))
    facts.onGranted(facts.token(), false)
    assertNull(facts.virtualObservation(3, 7))
  }

  @Test fun noSettingsCommandMayBindRequestPermissionsOrChooseTheRealScreen() {
    fun source(name: String): String {
      val file = "src/main/java/com/dsharnessmobile/shell/$name.kt"
      return listOf(File(file), File("app/$file")).first { it.isFile }.readText()
    }
    val transport = source("ShizukuTransport").substringAfter("internal fun settingsCommand(")
      .substringBefore("// A single metadata producer")
    assertTrue(transport.contains("expectedUid = 2000"))
    assertTrue(transport.contains("RootExecutionFence.command"))
    assertTrue(transport.contains("cuaAlreadyAuthorizedShell(app)"))
    val preflight = transport.indexOf("if (!current()) return rejected")
    val rpc = transport.indexOf("lease.beforeRpc(remote)")
    val gate = transport.indexOf("if (!current() || !beforeDispatch()) {")
    val dispatch = transport.indexOf("dispatched = true")
    val exec = transport.indexOf("remote.exec(")
    assertTrue(preflight > 0 && rpc > preflight && gate > rpc && dispatch > gate && exec > dispatch)
    assertTrue(transport.substring(gate, dispatch).contains("return@command lease.complete(JSONObject().put(\"ok\", false))"))
    assertTrue(transport.substring(exec).contains("result.optBoolean(\"noReplay\") || !current()) return null"))
    val panel = source("PhoneSettingsPanel")
    assertTrue(panel.contains("AccessibilityNodeInfo.ACTION_CLICK"))
    assertTrue(panel.contains("choice in SettingsApp.choices(app, choice.pkg)"))
    val all = transport + panel + source("SettingsTarget") + source("SettingsVirtualLaunch") + source("PhoneChannelHealth")
    for (forbidden in listOf("ensureBound(", "readyService(", "requestPermission(", "bindService(",
      "setComponentEnabledSetting(", "Settings.Secure.put", "appops set", "startActivity(",
      "launchRealApp", "resetConnection(", "nativeCaptureReal(", "nativeSnapshotReal(",
      "VdisplayController.create(", "PhoneControlCua.prepareVirtual(")) assertFalse(forbidden, all.contains(forbidden))
  }
}
