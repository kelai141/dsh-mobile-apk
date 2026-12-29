package com.dsharnessmobile.shell.nativecontrol

import com.dsharnessmobile.shell.ScreenScope
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CompletableFuture

class NativeControlDispatcherTest {
  private fun json(text: String) = JSONObject(text)
  private fun request() = json("""{"protocolVersion":1,"method":"execute","callId":"click-1","epoch":"18446744073709551615","operation":"click","screenId":"real","generation":"7","args":{"x":20,"y":30}}""")
  private fun managedClick(screen: String) = request().put("screenId",screen).put("expectedRevision","8")
    .put("args",JSONObject().put("ref","e18446744073709551615:g7:s1:n1"))

  private inner class Fixture {
    val calls = mutableListOf<String>()
    var replay = false
    var browserBody: JSONObject? = null
    var bodyCode = "browser-result"
    var durable: JSONObject? = null
    var denySettlement = false
    var dispatchRevision: String? = null
    var dispatchBackend: String? = null
    var committedDisplay: Int? = null
    var finalDisplay: Int? = null
    var duringValidation: () -> Unit = {}
    var valid = true
    var supported = true
    var sdkCalls = 0
    var skipGate = false
    var throwAfterGate = false
    var failA11yBeforeGate = false
    var rendererBusy = false
    var fallbackAvailable = false
    var secondGate: Boolean? = null
    val plan = JSONObject("""{"backend":"a11y","operation":"click","screenId":"real","displayId":0,"width":720,"height":1600,"epoch":"18446744073709551615","generation":"7"}""")
    fun managed(screen: String, displayId: Int, reader: String = "a11y") {
      plan.put("revision","8").put("screenId",screen).put("displayId",displayId).put("backend",reader)
        .put("nodeTarget",json("""{"windowId":2,"path":[1]}"""))
      dispatchRevision = "8"
    }
    private fun withArgs(value: JSONObject) = JSONObject(value.toString()).put("args", JSONObject().put("x", 20).put("y", 30))
    val core = NativeControlDispatcher.Core { req ->
      val kind = req.getString("kind")
      calls.add(kind)
      when (kind) {
        "publishFacts" -> JSONObject().put("ok", true)
        "prepare" -> if (replay) JSONObject("""{"ok":true,"code":"clicked","executed":"yes","replayed":true}""")
          .also { if (browserBody != null) it.put("code", bodyCode) }
          else JSONObject().put("ok", true).put("code", "prepared").put("plan", plan)
        "commit" -> JSONObject().put("callId", req.getString("callId")).put("dispatch", "permitted")
          .put("plan", withArgs(plan).also { if (committedDisplay != null) it.put("displayId",committedDisplay) })
        "fallbackUnavailableA11y" -> if (fallbackAvailable) JSONObject().put("ok", true)
          .put("callId", req.getString("callId")).put("dispatch", "permitted")
          .put("plan", withArgs(plan).put("backend", "shizuku")) else JSONObject().put("ok", false)
        // ok=false is intentional: only valid+dispatch carry execution authority.
        "validateDispatch" -> JSONObject().also { duringValidation() }.put("ok", false).put("valid", valid)
          .put("dispatch", if (valid) "permitted" else "forbidden")
          .put("plan", JSONObject(plan.toString()).also {
            it.remove("nodeTarget")
            if (finalDisplay != null) it.put("displayId",finalDisplay)
            if (dispatchRevision != null) it.put("revision", dispatchRevision) else it.remove("revision")
            it.put("backend", dispatchBackend ?: plan.optString("backend"))
          })
          .also { if (!valid) it.put("settleHint", JSONObject("""{"ok":false,"code":"scope-generation-mismatch","executed":"no","screenId":"real"}""")) }
        "settle" -> {
          val receipt = req.getJSONObject("receipt")
          durable = JSONObject(receipt.toString())
          if (denySettlement) JSONObject().put("ok", false).put("code", "authorization-changed")
          else receipt.put("callId", req.getString("callId"))
        }
        "cancel" -> JSONObject("""{"ok":true,"executed":"no","code":"withdrawn-before-dispatch"}""")
        else -> error("Unexpected exchange $kind")
      }
    }
    val platform = object : NativeControlDispatcher.Platform {
      override fun implements(plan: JSONObject) = supported
      override fun execute(callId: String, plan: JSONObject, args: JSONObject, refreshFacts: () -> Boolean,
        authorize: () -> Boolean): CompletableFuture<JSONObject> {
        if (rendererBusy && plan.getString("operation") == "webSnapshot") return CompletableFuture.completedFuture(
          JSONObject().put("ok", false).put("executed", "no").put("code", "webview-read-timeout"))
        if (failA11yBeforeGate && plan.getString("backend") == "a11y") return CompletableFuture.completedFuture(
          JSONObject().put("ok", false).put("executed", "no").put("code", "a11y-offline"))
        if (!skipGate && !authorize()) return CompletableFuture.completedFuture(JSONObject("""{"ok":false,"code":"authorize-denied","executed":"no"}"""))
        sdkCalls++
        browserBody?.let { return CompletableFuture.completedFuture(JSONObject()
          .put("ok", true).put("code", bodyCode).put("executed", "yes").put("data", it)) }
        if (throwAfterGate) throw IllegalStateException("lost callback")
        if (!skipGate) secondGate = authorize()
        return CompletableFuture.completedFuture(JSONObject("""{"ok":true,"code":"clicked","executed":"yes"}"""))
      }
    }
    val dispatcher = NativeControlDispatcher(core, { JSONObject() }, platform)
    fun run(r: JSONObject = request()) = dispatcher.handle(r, NativeControlSocketServer.Cancellation())
  }

  @Test fun discoveryIsReducedAndHasNoSideEffectsEvenWhenDisabled() {
    val f = Fixture()
    val d = NativeControlDispatcher(f.core, { error("no facts on discovery") }, f.platform) {
      CuaRuntimeStatus(false, true, "4")
    }
    val request = json("""{"protocolVersion":1,"method":"cuaStatus"}""")
    val result = d.handle(request, NativeControlSocketServer.Cancellation())
    assertEquals(setOf("ok","protocolVersion","code","executed","screenId","enabled","connectorReady","revision"),
      result.keys().asSequence().toSet())
    assertFalse(result.getBoolean("enabled")); assertEquals("no", result.getString("executed"))
    assertTrue(f.calls.isEmpty())
    assertThrows(NativeControlFrames.WireException::class.java) {
      d.handle(request.put("args", JSONObject()), NativeControlSocketServer.Cancellation())
    }
  }

  @Test fun managedBoundCallRequiresBothTokensAndDoesNotLeakOrReplayAfterRevocation() {
    val r = managedClick("virtual-1")
    for (scenario in listOf("missing", "off", "no-channel", "old", "gate", "after", "ok")) {
      val f = Fixture().apply { managed("virtual-1",9) }
      val d = NativeControlDispatcher(f.core, { JSONObject() }, f.platform) {
        val stale = scenario == "old" || scenario == "gate" && "validateDispatch" in f.calls ||
          scenario == "after" && f.sdkCalls > 0
        CuaRuntimeStatus(scenario != "off", scenario != "no-channel", if (stale) "12" else "11")
      }
      val input = JSONObject(r.toString()).put("cuaReader", "a11y")
      if (scenario != "missing") input.put("cuaRevision", "11")
      else input.remove("cuaReader")
      val result = d.handle(input, NativeControlSocketServer.Cancellation())
      assertEquals(scenario, scenario == "ok", result.getBoolean("ok"))
      assertEquals(scenario, if (scenario in listOf("after","ok")) 1 else 0, f.sdkCalls)
      if (scenario == "after") {
        assertEquals("yes", result.getString("executed"))
        assertFalse(result.has("data")); assertFalse(result.has("receipt"))
      }
      assertFalse("fallbackUnavailableA11y" in f.calls)
    }
  }

  @Test fun managedScopeRequiresTheExactScreenAndLiveReaderAtEveryGate() {
    for (scope in ScreenScope.entries) for (screen in listOf("real","virtual-1","virtual-2")) {
      val supported = scope.allows(screen) && screen != "virtual-2"
      val display = if (screen == "real") 0 else 9
      for (reader in listOf("a11y","shizuku")) {
        for (phase in listOf("ok","swapped","alias","commit","final","scope","generation","node",
          "point","point-with-node-plan","invalid-point","mixed")) {
          val f = Fixture().apply {
            managed(screen,display,reader)
            when (phase) {
              "swapped" -> plan.put("displayId",if (display == 0) 9 else 0)
              "alias" -> plan.put("screenId",if (display == 0) "virtual-1" else "real")
              "commit" -> committedDisplay = display + 1
              "final" -> finalDisplay = display + 1
              "generation" -> plan.put("generation","99")
              "node", "point" -> plan.remove("nodeTarget")
            }
          }
          val other = if (screen == "real") ScreenScope.VIRTUAL_ONLY else ScreenScope.REAL_ONLY
          val d = NativeControlDispatcher(f.core,{JSONObject()},f.platform){
            CuaRuntimeStatus(true,true,"11",if (phase == "scope" && "validateDispatch" in f.calls) other else scope)
          }
          val request = managedClick(screen).put("cuaRevision","11").put("cuaReader",reader)
          when (phase) {
            "point", "point-with-node-plan" -> request.put("args",json("""{"x":20,"y":30}"""))
            "invalid-point" -> request.put("args",json("""{"x":-1,"y":30}"""))
            "mixed" -> request.getJSONObject("args").put("x",20).put("y",30)
          }
          val actual = d.handle(request,NativeControlSocketServer.Cancellation())
          val expected = supported && (phase == "ok" || phase == "point")
          val label = "$scope/$screen/$reader/$phase"
          assertEquals(label,expected,actual.optBoolean("ok"))
          assertEquals(label,if (expected) 1 else 0,f.sdkCalls)
          if (!supported || phase == "invalid-point" || phase == "mixed") {
            assertTrue(label, f.calls.isEmpty())
            assertEquals(label, "cua-unavailable", actual.getString("code"))
          } else if (phase == "node" || phase == "point-with-node-plan") {
            // Valid arguments may prepare, but a node/point plan swap must withdraw before commit.
            assertEquals(label, listOf("publishFacts", "prepare", "cancel"), f.calls)
            assertEquals(label, "cua-target-mismatch", actual.getString("code"))
            assertEquals(label, "no", actual.getString("executed"))
          }
          assertFalse(label,"fallbackUnavailableA11y" in f.calls)
        }
      }
    }
  }

  @Test fun managedApiScopeAndConnectorMatrixPublishesOnlyUsableTargetsAndGatesCreation() {
    for (api in listOf(28, 29, 30)) for (scope in ScreenScope.entries)
      for (a11y in listOf(false, true)) for (shell in listOf(false, true)) {
        val label = "api=$api scope=$scope accessibility=$a11y shell=$shell"
        val platform = CuaPlatform(api)
        val status = platform.status(true, "7", scope, a11y, shell)
        val real = scope != ScreenScope.VIRTUAL_ONLY && (a11y || api >= 30 && shell)
        val virtual = scope != ScreenScope.REAL_ONLY && api >= 30 && shell
        assertEquals(label, real || virtual, status.response().getBoolean("connectorReady"))
        assertEquals(label, real, status.allows("real"))
        assertEquals(label, virtual, status.allows("virtual-1"))
        assertEquals(label, if ((api < 30 || !shell) && scope == ScreenScope.ALL) ScreenScope.REAL_ONLY else scope, status.scope)
        assertFalse(label, status.allows("virtual-2"))
        val f = Fixture()
        var created = false
        val dispatcher = NativeControlDispatcher(f.core, { error("no legacy display path") }, f.platform,
          cuaPrepareVirtual = { _, _, _ ->
            created = true
            json("""{"ok":true,"code":"cua-virtual-created","screenId":"virtual-1","executed":"yes"}""")
          }) { status }
        val req = json("""{"protocolVersion":1,"method":"cuaPrepareVirtual","cuaRevision":"7"}""")
        val reply = dispatcher.handle(req, NativeControlSocketServer.Cancellation())
        assertEquals(label, virtual, reply.optBoolean("ok"))
        assertEquals(label, virtual, created)
        if (!virtual) assertEquals(label, "no", reply.getString("executed"))
        val off = platform.status(false, "8", scope, a11y, shell)
        assertFalse(label, off.allows("real") || off.allows("virtual-1"))
      }
  }

  @Test fun oldAndroidRealOnlyRejectsShellAndVirtualEvenWithBothConnectors() {
    for (api in listOf(28, 29)) for (screen in listOf("real", "virtual-1"))
      for (reader in listOf("a11y", "shizuku")) {
        val f = Fixture().apply { managed(screen, if (screen == "real") 0 else 42, reader) }
        val platform = CuaPlatform(api)
        val d = NativeControlDispatcher(f.core, { JSONObject() }, f.platform) {
          platform.status(true, "7", ScreenScope.ALL, accessibility = true, shell = true)
        }
        val req = managedClick(screen).put("cuaRevision", "7").put("cuaReader", reader)
        val result = d.handle(req, NativeControlSocketServer.Cancellation())
        val expected = reader == "a11y" && screen == "real"
        assertEquals("$api/$screen/$reader", expected, result.optBoolean("ok"))
        assertEquals(if (expected) 1 else 0, f.sdkCalls)
        if (!expected) assertTrue(f.calls.isEmpty())
      }
  }

  @Test fun managedPreparationNeverCreatesOnRealOnlyEvenWithAnAuthorizedConnector() {
    for (scope in ScreenScope.entries) {
      val f = Fixture()
      var prepares = 0
      val d = NativeControlDispatcher(f.core,{JSONObject()},f.platform,
        cuaPrepareVirtual = { _, _, _ ->
          prepares++
          json("""{"ok":true,"code":"cua-virtual-created","screenId":"virtual-1","executed":"yes"}""")
        }) { CuaRuntimeStatus(true,true,"7",scope) }
      val req = json("""{"protocolVersion":1,"method":"cuaPrepareVirtual","cuaRevision":"7"}""")
      assertEquals(scope != ScreenScope.REAL_ONLY,d.handle(req,NativeControlSocketServer.Cancellation()).optBoolean("ok"))
      assertEquals(if (scope == ScreenScope.REAL_ONLY) 0 else 1,prepares)
    }
  }

  @Test fun managedSocketRejectsOldPhoneRoutesButNotIndependentBrowserAdmission() {
    for (enabled in listOf(false, true)) {
      val f = Fixture()
      val d = NativeControlDispatcher(f.core, { JSONObject() }, f.platform) { CuaRuntimeStatus(enabled, true, "11") }
      for (raw in listOf(request(), request().put("operation", "vdCreate"), request().put("screenId", "virtual-1"),
        request().put("expectedRevision", "8").put("cuaRevision", "11"))) {
        val out = d.handle(raw, NativeControlSocketServer.Cancellation())
        assertEquals("cua-unavailable", out.getString("code"));assertEquals("no", out.getString("executed"))
      }
      assertTrue(f.calls.isEmpty());assertEquals(0, f.sdkCalls)
      d.handle(request().put("operation", "browserCaps"), NativeControlSocketServer.Cancellation())
      assertTrue("prepare" in f.calls)
    }
  }

  @Test fun managedReceiptCannotRecoverScreenPayloadWithoutCurrentObservation() {
    for (enabled in listOf(false,true)) {
      val f = Fixture()
      val d = NativeControlDispatcher({ req ->
        assertEquals("operationStatus", req.getString("kind"))
        json("""{"ok":true,"executed":"yes","screenId":"virtual-1","receipt":{"data":{"tree":{"snapshotId":"private"}}}}""")
      }, { error("not reading facts") }, f.platform) { CuaRuntimeStatus(enabled,true,"8") }
      val out = d.handle(json("""{"protocolVersion":1,"method":"status","callId":"previous"}"""), NativeControlSocketServer.Cancellation())
      assertEquals("yes", out.getString("executed"));assertFalse(out.has("receipt"));assertFalse(out.has("tree"));assertFalse(out.has("data"))
    }
  }

  @Test fun cancellationOrDeadlineDuringFinalRustValidationDeniesSdkPermit() {
    for (timeout in listOf(false,true)) {
      val fixture = Fixture()
      val cancel = NativeControlSocketServer.Cancellation()
      fixture.duringValidation = { if (timeout) Thread.sleep(160L) else cancel.cancel() }
      val req = request().put("timeoutMs", 100)
      fixture.dispatcher.handle(req,cancel)
      assertTrue("validateDispatch" in fixture.calls)
      assertEquals(0,fixture.sdkCalls)
    }
  }

  @Test fun managedPeerCancellationBeforePrepareOrFinalGateCannotBeReplayed() {
    for (dropAtGate in listOf(false, true)) {
      val fixture = Fixture()
      val cancel = NativeControlSocketServer.Cancellation()
      var gone = false
      cancel.observePeer {
        // Model a real peer close before admission, or during a prepared mutation.
        gone = gone || if (dropAtGate) "commit" in fixture.calls else true
        gone
      }
      fixture.dispatcher.handle(request(),cancel)
      assertTrue(cancel.isCancelled())
      assertEquals(0,fixture.sdkCalls)
      if (!dropAtGate) assertFalse("prepare" in fixture.calls)
      gone = false
      assertTrue(cancel.isCancelled())
    }
  }

  @Test fun managedReadsAndNodeLookupUseTheSameDisplayScopedWindowListOnAllAndroidVersions() {
    val relative = "main/java/com/dsharnessmobile/shell/nativecontrol/NativeAccessibilityPlatform.kt"
    val source = listOf(java.io.File("src/$relative"), java.io.File("app/src/$relative"))
      .first { it.isFile }.readText()
    val probe = source.substringAfter("fun windowContentSupported(").substringBefore("fun globalActionsSupported(")
    assertTrue(probe.contains("selectDisplayRoot(displayId,null)"))
    assertFalse(probe.contains("rootInActiveWindow"))
    val read = source.substringAfter("private fun selectRoot(").substringBefore("private fun selectDisplayRoot(")
    assertTrue(read.contains("if (!BuildConfig.PHONE_CONTROL_CUA && Build.VERSION.SDK_INT < Build.VERSION_CODES.R)"))
    assertTrue(read.contains("selectDisplayRoot(target.displayId,expectedWindowId)"))
    val windows = source.substringAfter("private fun selectDisplayRoot(").substringBefore("private fun resolveNode(")
    assertTrue(windows.contains("Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> service.windowsOnAllDisplays.get(displayId)"))
    assertTrue(windows.contains("displayId == ScreenTargets.REAL_DISPLAY_ID -> service.windows"))
    assertFalse(windows.contains("rootInActiveWindow"))
    assertTrue(windows.contains("window.id == expectedWindowId"))
  }

  @Test fun managedMixedReaderKeepsVerifiedA11yCaptureWithoutATree() {
    val visual = listOf("click","longClick","scroll","swipe","screenshot","readRegion")
    assertEquals(visual, a11yOperations(true,true,true,false,false))
    assertEquals(visual + listOf("snapshot","setText","nodeText"),
      a11yOperations(true,true,true,false,true))
    // Legacy adapters retain standalone screenshot support.
    assertTrue("screenshot" in a11yOperations(false,false,true,false,false))
    assertFalse("snapshot" in a11yOperations(false,false,true,false,false))
  }

  @Test fun managedReaderCannotBeSilentlySwitchedAfterPinning() {
    val req = managedClick("virtual-1")
      .put("cuaRevision","11").put("cuaReader","shizuku")
    for (phase in listOf("prepare", "final", "ok")) {
      val f = Fixture().apply {
        managed("virtual-1",9, if (phase == "prepare") "a11y" else "shizuku")
        dispatchRevision = "8"
        if (phase == "final") dispatchBackend = "a11y"
      }
      val d = NativeControlDispatcher(f.core,{JSONObject()},f.platform){ CuaRuntimeStatus(true,true,"11") }
      val result = d.handle(req,NativeControlSocketServer.Cancellation())
      assertEquals(phase, phase == "ok", result.optBoolean("ok"))
      assertEquals(phase, if (phase == "ok") 1 else 0, f.sdkCalls)
      if (phase == "prepare") assertFalse("commit" in f.calls)
      assertFalse("fallbackUnavailableA11y" in f.calls)
    }
  }

  @Test fun starterAllocationAndMainThreadShareOneAbsoluteFiveSecondBudget() {
    var now = 1_000L
    val budget = CuaPrepareDeadline { now }
    assertEquals(5_000L,budget.remainingMs())
    now += 1_200 // allocation time is not a second independent timeout
    assertEquals(3_800L,budget.remainingMs())
    assertTrue(budget.permits { true })
    val terminal = CuaStarterTerminal(budget)
    now += 1_400 // show takes longer than the old fixed 1.2s wait
    assertTrue(terminal.enterShow())
    now += 2_000
    assertTrue(terminal.completeShown(true))
    // Optional cache clearing or waiter scheduling time cannot turn success back into unknown.
    now += 1_000
    assertEquals(CuaStarterOutcome("yes","cua-starter-shown"),terminal.close())
    assertFalse(terminal.completeShown(true))
  }

  @Test fun starterTimeoutAfterEntryCannotBeUpgradedByLateShowAndDeadlineNeverExtends() {
    var now = 1_000L
    val budget = CuaPrepareDeadline { now }
    val terminal = CuaStarterTerminal(budget)
    val progress = CuaStarterProgress(true)
    val attempt = requireNotNull(progress.claim())
    assertTrue(progress.enterShow(attempt))
    assertTrue(terminal.enterShow())
    now += 5_000
    assertEquals(0L,budget.remainingMs())
    val sent = terminal.close()
    assertEquals(CuaStarterOutcome("unknown","cua-starter-unconfirmed"),sent)
    assertFalse(terminal.completeShown(true))
    assertFalse(terminal.rejectKnown("cua-starter-invalid-display"))
    assertEquals(sent,terminal.close())
    progress.finish(attempt)
    assertNull(progress.claim()) // neither late completion nor expired waiter can reopen
  }

  @Test fun starterPreEntryExpiryAndRevocationRemainFailClosed() {
    var now = 1_000L
    val budget = CuaPrepareDeadline { now }
    val near = CuaStarterTerminal(budget)
    now += 4_900
    // A blocking authorization check can itself consume the remaining deadline.
    assertFalse(budget.permits { now += 100; true })
    assertFalse(near.enterShow())
    assertEquals(CuaStarterOutcome("no","cua-starter-not-shown"),near.close())

    val fresh = CuaPrepareDeadline { now }
    val revoked = CuaStarterTerminal(fresh)
    assertTrue(revoked.enterShow())
    assertFalse(revoked.completeShown(false))
    assertEquals("unknown",revoked.close().executed)
    assertFalse(revoked.completeShown(true))

    val rejected = CuaStarterTerminal(fresh)
    assertTrue(rejected.enterShow())
    assertTrue(rejected.rejectKnown("cua-starter-invalid-display"))
    assertEquals(CuaStarterOutcome("no","cua-starter-invalid-display"),rejected.close())
    assertFalse(rejected.completeShown(true))
  }

  @Test fun starterWaiterAndMainThreadHaveExactlyOneTerminalWinner() {
    repeat(50) {
      val terminal = CuaStarterTerminal(CuaPrepareDeadline { 1_000L })
      assertTrue(terminal.enterShow())
      val start = java.util.concurrent.CountDownLatch(1)
      val kept = java.util.concurrent.atomic.AtomicBoolean(false)
      val receipt = java.util.concurrent.atomic.AtomicReference<CuaStarterOutcome>()
      val renderer = Thread { start.await(); kept.set(terminal.completeShown(true)) }
      val waiter = Thread { start.await(); receipt.set(terminal.close()) }
      renderer.start();waiter.start();start.countDown();renderer.join();waiter.join()
      assertEquals(kept.get(),receipt.get().executed=="yes")
      assertEquals(receipt.get(),terminal.close())
      assertFalse(terminal.completeShown(true))
    }
  }

  @Test fun starterWaiterUsesOnlyRawSocketCancellationWithoutPollingFullAuthorization() {
    var peer = false
    var current = true
    var checks = 0
    val cancel = CuaPrepareCancellation({peer},{checks++;current})
    assertFalse(cancel.peerGone())
    assertEquals(0,checks)
    assertFalse(cancel())
    assertEquals(1,checks)
    current = false
    assertTrue(cancel()) // the generic dispatcher callback still includes revision loss
    assertFalse(cancel.peerGone())
    assertEquals(2,checks)
    peer = true
    assertTrue(cancel.peerGone())
    assertTrue(cancel())
    assertEquals(2,checks)
  }

  @Test fun starterProductionUsesSharedDeadlineExactAllocationAndLateDismissal() {
    val relative = "main/java/com/dsharnessmobile/shell/PhoneControlCua.kt"
    val source = listOf(java.io.File("src/$relative"),java.io.File("app/src/$relative"))
      .first { it.isFile }.readText()
    val prepare = source.substringAfter("fun prepareVirtual(").substringBefore("fun pendingStarter(")
    assertTrue(prepare.contains("if (autoStarter || starter != null)"))
    assertTrue(prepare.contains("budget?.permits(liveAllowed) ?: liveAllowed()"))
    assertTrue(prepare.contains("VdisplayController.create(c.applicationContext, authorize = allowed"))
    val seed = source.substringAfter("internal object CuaVirtualSeed")
    assertTrue(seed.contains("while (terminal.isOpen() && !waitingCancelled())"))
    assertTrue(seed.contains("done.await(minOf(remaining, 200L), java.util.concurrent.TimeUnit.MILLISECONDS)"))
    assertTrue(prepare.contains("val waitingCancelled = { peerCancelled() || observationEpoch(c) != consent }"))
    assertTrue(prepare.contains("val liveAllowed = { !waitingCancelled() && admitsPrepare(c, expected) }"))
    assertFalse(seed.contains("done.await(1200"))
    assertTrue(seed.contains("if (!terminal.enterShow()) return@Runnable"))
    assertTrue(seed.contains("if (!terminal.isOpen() || !allowed() || !VdisplayController.isCuaStarterCurrent(claim)) return@Runnable"))
    assertTrue(seed.contains("confirmed = terminal.isOpen() && allowed() && VdisplayController.isCuaStarterCurrent(claim) && panel.isShowing"))
    val show = seed.indexOf("panel.show()")
    val complete = seed.indexOf("terminal.completeShown(confirmed)")
    val release = seed.indexOf("done.countDown()",complete)
    val cache = seed.indexOf(".clearCache()",release)
    assertTrue(show >= 0 && complete > show && release > complete && cache > release)
    assertTrue(seed.contains("if (!keepWindow) runCatching { presentation?.dismiss() }"))
    assertTrue(seed.contains("outcome = terminal.close()"))
    assertTrue(seed.contains("PhoneControlCua.observationEpoch(app) == cacheConsent"))
    assertTrue(prepare.contains("""if (!allowed()) return receipt.put("ok", false).put("code", "cua-starter-not-shown").put("executed", "yes")"""))

  }

  @Test fun starterCanResumeOnlyKnownPreShowFailureAndNeverReopenAfterShowEntered() {
    val progress = CuaStarterProgress(true)
    assertTrue(progress.pending())
    val first = requireNotNull(progress.claim())
    assertFalse(progress.pending()); assertNull(progress.claim())
    progress.finish(first)
    assertTrue(progress.pending())
    val second = requireNotNull(progress.claim())
    assertFalse(progress.enterShow(first))
    assertTrue(progress.enterShow(second))
    progress.finish(second)
    assertFalse(progress.pending()); assertNull(progress.claim())
    assertFalse(CuaStarterProgress(false).pending())
  }

  @Test fun starterResumeTokenReachesOnlyManagedPrepareHandler() {
    val f=Fixture()
    var seen:String? = null
    val d = NativeControlDispatcher(f.core,{error("not a legacy request")},f.platform,
      cuaPrepareVirtual={_,token,_ ->
        seen=token
        json("""{"ok":false,"code":"cua-starter-not-pending","executed":"no"}""")
      }){CuaRuntimeStatus(true,true,"7")}
    val req=json("""{"protocolVersion":1,"method":"cuaPrepareVirtual","cuaRevision":"7","cuaStarter":"42:9"}""")
    assertEquals("cua-starter-not-pending",d.handle(req,NativeControlSocketServer.Cancellation()).optString("code"))
    assertEquals("42:9",seen)
    assertTrue(f.calls.isEmpty())
    assertThrows(NativeControlFrames.WireException::class.java) {
      d.handle(req.put("cuaStarter","0:9"),NativeControlSocketServer.Cancellation())
    }
  }

  @Test fun managedPrepareRefusalWithoutTargetIsAWellFormedKnownNo() {
    val f = Fixture()
    val d = NativeControlDispatcher(f.core,{JSONObject()},f.platform,
      cuaPrepareVirtual = { _,_,_ -> json("""{"ok":false,"executed":"no","code":"cua-starter-not-pending"}""") }
    ) { CuaRuntimeStatus(true,true,"7") }
    val response = d.handle(json("""{"protocolVersion":1,"method":"cuaPrepareVirtual","cuaRevision":"7"}"""),
      NativeControlSocketServer.Cancellation())
    assertEquals("no",response.getString("executed"))
    assertTrue(response.has("screenId"));assertTrue(response.isNull("screenId"))
  }

  @Test fun managedPrepareVirtualRequiresCurrentLeaseAndNeverUsesLegacyJournalOrDispatch() {
    val f = Fixture()
    var enabled = false
    var revision = "7"
    var calls = 0
    val d = NativeControlDispatcher(f.core, { error("prepare must use app-owned virtual registry") }, f.platform,
      cuaPrepareVirtual = { _, _, cancelled ->
        calls++
        assertFalse(cancelled())
        json("""{"ok":true,"code":"cua-virtual-created","screenId":"virtual-1","executed":"yes"}""")
      }) { CuaRuntimeStatus(enabled,true,revision) }
    val req = json("""{"protocolVersion":1,"method":"cuaPrepareVirtual","cuaRevision":"7"}""")
    assertFalse(d.handle(req, NativeControlSocketServer.Cancellation()).getBoolean("ok"))
    enabled = true; revision = "8"
    assertFalse(d.handle(req, NativeControlSocketServer.Cancellation()).getBoolean("ok"))
    assertEquals(0,calls)
    revision = "7"
    assertEquals("cua-virtual-created",d.handle(req, NativeControlSocketServer.Cancellation()).getString("code"))
    assertEquals(1,calls);assertTrue(f.calls.isEmpty())
    assertThrows(NativeControlFrames.WireException::class.java) {
      d.handle(req.put("screenId","real"), NativeControlSocketServer.Cancellation())
    }
  }

  @Test fun revisionBoundCallsCheckTheRustPlanAtPreparationAndTheActualGate() {
    val r = request().put("expectedRevision", "8")
    val early = Fixture().apply { plan.put("revision", "9") }
    assertEquals("stale-target", early.run(r).getString("code"))
    assertFalse("commit" in early.calls)
    assertEquals(0, early.sdkCalls)

    for (finalRevision in listOf(null, "9", "8")) {
      val f = Fixture().apply { plan.put("revision", "8"); dispatchRevision = finalRevision }
      val result = f.run(r)
      assertTrue("validateDispatch" in f.calls)
      if (finalRevision == "8") assertEquals(1, f.sdkCalls) else {
        assertEquals(0, f.sdkCalls)
        assertEquals("stale-target", result.getString("code"))
        assertEquals("no", f.durable!!.getString("executed"))
      }
    }
  }

  @Test fun pinnedRequestsCannotSwitchAdaptersOrDeliverAReplayedSnapshot() {
    val r = request().put("expectedRevision", "8")
    for (unsupported in listOf(false, true)) {
      val f = Fixture().apply { plan.put("revision", "8"); supported = !unsupported
        failA11yBeforeGate = true; fallbackAvailable = true }
      assertEquals("no", f.run(r).getString("executed"))
      assertEquals(0, f.sdkCalls)
      assertFalse("fallbackUnavailableA11y" in f.calls)
    }
    val replay = Fixture().apply { this.replay = true }
    assertEquals("bound-result-not-current", replay.run(r).getString("code"))
    assertEquals(0, replay.sdkCalls)
  }

  @Test fun rendererTimeoutBeforeDomSubmissionSettlesAsNotExecuted() {
    val f = Fixture()
    f.plan.put("backend", "webViewHost").put("operation", "webSnapshot").put("screenId", JSONObject.NULL)
    f.rendererBusy = true
    assertEquals("webview-read-timeout", f.run().getString("code"))
    assertEquals("no", f.durable!!.getString("executed"))
    assertFalse(f.durable!!.has("data"))
    assertFalse("validateDispatch" in f.calls)
    assertEquals(0, f.sdkCalls)
  }

  @Test fun appWebSnapshotOmitsSharedScreenAndJournalsNoDomEvenWhenSmall() {
    val f = Fixture()
    f.plan.put("backend", "webViewHost").put("operation", "webSnapshot").put("screenId", JSONObject.NULL)
    f.bodyCode = "webview-snapshot"
    for (n in listOf(10000, 1)) {
      f.browserBody = JSONObject().put("nodes", "隐私".repeat(n))
      val result = f.run()
      assertFalse(f.durable!!.has("data"))
      assertTrue(f.durable!!.isNull("screenId"))
      assertEquals(f.browserBody, result.getJSONObject("data"))
    }
    f.denySettlement = true
    assertFalse(f.run().has("data"))
    f.replay = true
    val replay = f.run()
    assertEquals("webview-snapshot-expired", replay.getString("code"))
    assertFalse(replay.getBoolean("ok"))
    assertFalse(replay.has("data"))
    assertEquals(3, f.sdkCalls)
  }

  @Test fun largeBrowserResultIsDeliveredOnlyAfterSuccessfulSettlement() {
    val f = Fixture()
    f.plan.put("backend", "browserHost").put("operation", "browserJs")
    f.browserBody = JSONObject().put("nodes", "页面".repeat(10000))
    val result = f.run()
    assertFalse(f.durable!!.has("data"))
    assertEquals(f.browserBody, result.getJSONObject("data"))
    f.denySettlement = true
    assertFalse(f.run().has("data"))
    f.denySettlement = false
    f.browserBody = JSONObject().put("value", "x".repeat(NativeControlFrames.MAX_RESPONSE_BYTES))
    assertEquals("browser-result-too-large", f.run().getString("code"))
  }

  @Test fun durableCommitPrecedesTheFinalGuardAndSdk() {
    val f = Fixture()
    val result = f.run()
    assertEquals("yes", result.getString("executed"))
    assertEquals("real", result.getString("screenId"))
    assertEquals(listOf("publishFacts", "prepare", "publishFacts", "commit", "publishFacts", "validateDispatch", "publishFacts", "settle"), f.calls)
    assertEquals(1, f.sdkCalls)
    assertEquals(false, f.secondGate)
  }

  @Test fun terminalReplayNeverTouchesPlatform() {
    val f = Fixture().apply { replay = true }
    assertTrue(f.run().getBoolean("replayed"))
    assertEquals(0, f.sdkCalls)
    assertEquals(listOf("publishFacts", "prepare"), f.calls)
  }

  @Test fun revokedPlanStopsBeforeAndroidAndSettlesNo() {
    val f = Fixture().apply { valid = false }
    val result = f.run()
    assertEquals("scope-generation-mismatch", result.getString("code"))
    assertEquals("no", result.getString("executed"))
    assertEquals(0, f.sdkCalls)
  }

  @Test fun exceptionAfterSdkCannotBecomeNotExecuted() {
    val f = Fixture().apply { throwAfterGate = true }
    assertEquals("unknown", f.run().getString("executed"))
    assertEquals(1, f.sdkCalls)
    assertFalse(f.calls.contains("fallback"))
  }

  @Test fun missingAdapterWithdrawsBeforeCommit() {
    val f = Fixture().apply { supported = false }
    assertEquals("platform-adapter-unavailable", f.run().getString("code"))
    assertEquals(listOf("publishFacts", "prepare", "publishFacts", "fallbackUnavailableA11y", "cancel"), f.calls)
    assertEquals(0, f.sdkCalls)
  }

  @Test fun unexecutedA11yCanSwitchWithinTheSameCommittedCall() {
    val f = Fixture().apply { failA11yBeforeGate = true; fallbackAvailable = true }
    assertEquals("yes", f.run().getString("executed"))
    assertEquals(1, f.calls.count { it == "commit" })
    assertEquals(1, f.calls.count { it == "fallbackUnavailableA11y" })
    assertEquals(1, f.sdkCalls)
  }

  @Test fun adapterCannotClaimSuccessWithoutFinalAuthorization() {
    val f = Fixture().apply { skipGate = true }
    assertEquals("unknown", f.run().getString("executed"))
    assertEquals("settle", f.calls.last())
  }

  @Test fun cancellationBeforeAdmissionMakesNoCoreOrSdkCall() {
    val f = Fixture()
    val cancellation = NativeControlSocketServer.Cancellation().also { it.cancel() }
    assertEquals("no", f.dispatcher.handle(request(), cancellation).getString("executed"))
    assertTrue(f.calls.isEmpty())
    assertEquals(0, f.sdkCalls)
  }
}
