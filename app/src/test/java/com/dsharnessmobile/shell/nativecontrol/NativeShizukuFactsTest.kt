package com.dsharnessmobile.shell.nativecontrol

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * 原生 Shizuku 事实缓存的行为判据。
 *
 * 每个用例对应一条必须成立的性质：未知不降级为否、app 授权与远端身份分开、
 * 同连接（代次 + 失效计数）记账、过期即未知、读路径不续命、迟到结果不回写。
 */
class NativeShizukuFactsTest {
  private var now = 1_000L
  private val facts = NativeShizukuFacts(clock = { now })

  private fun snap() = facts.snapshot()
  private fun tri(name: String) = snap().getString(name)
  private fun uidKind() = snap().getJSONObject("serverUid")

  /** 一条已绑定、已授权、探测成功的健康连接。 */
  private fun healthy(generation: Long = 1): LinkToken {
    val token = facts.tokenAt(generation)
    facts.onLink(token, true, true)
    facts.onGranted(token, true)
    facts.onBound(token, true)
    facts.onProbe(token, true, now)
    facts.onServerUid(token, 2000)
    return token
  }

  @Test fun managedColdBootConnectsWithoutOpeningSettingsButOnlyWithAnExistingGrant() {
    val state = com.dsharnessmobile.shell.ShizukuBindState(20_000L)
    var master = false
    var granted = true
    var live = false
    fun tick() {
      if (cuaCanBegin(master, granted, live, state.binding, state.canAutoRetry(now))) state.beginAttempt(now)
    }
    tick(); assertFalse(state.binding)
    master = true; granted = false; tick(); assertFalse(state.binding)
    granted = true; tick(); assertTrue(state.binding)
    val revoked = state.currentGeneration
    tick(); assertEquals(revoked, state.currentGeneration)
    // Off or revoke discards this generation, so an SDK callback cannot establish it later.
    granted = false; assertTrue(state.onDisconnected(revoked))
    assertFalse(state.onConnected(true, revoked, now))
    tick(); assertFalse(state.binding)
    // Permission reacquired without a settings screen → one automatic retry; failures are bounded.
    granted = true; tick(); assertTrue(state.binding)
    val failing = state.currentGeneration
    assertTrue(state.onBindThrew("test", failing, now))
    now += 10_000L; tick(); assertFalse(state.binding)
    now += 10_000L; tick(); assertTrue(state.binding)
    live = true; assertTrue(state.onConnected(live, state.currentGeneration, now))
    val stable = state.currentGeneration
    now += 10_000L; tick(); assertEquals(stable, state.currentGeneration)
  }

  @Test fun managedExistingGrantWaitsForOwnerAckAndCanRecoverSameBinding() {
    facts.onBindStarted(1)
    val t = facts.tokenAt(1)
    var ack = false
    var permission = true
    var identity = 2000
    var reads = 0
    fun observe(ticket: LinkToken) = refreshBoundCua(facts,ticket,
      current = { facts.token().sameConnectionAs(ticket) },
      running = { true }, granted = { permission }, bound = { true },
      protocol = { ack }, uid = { identity },
      windows = { reads++; mapOf(42 to DisplayCapabilities("virtual-1",14,7L)) })
    observe(t)
    assertNull(facts.cuaShellIdentity())
    assertEquals(0,reads)
    // Same authorized binding; a later real owner handoff succeeds without a settings visit.
    now += 10_000L; ack = true; observe(facts.token())
    assertTrue(facts.cuaShellIdentity() != null)
    assertEquals(1,reads)
    assertEquals(t.generation,facts.generation())
    // An old callback cannot restore the lease after revocation or bind replacement.
    permission = false; observe(facts.token()); assertNull(facts.cuaShellIdentity())
    permission = true; observe(t); assertNull(facts.cuaShellIdentity())
    identity = 0; observe(facts.token()); assertNull(facts.cuaShellIdentity())
    assertEquals(1,reads)
    val source = repoFile("app/src/main/java/com/dsharnessmobile/shell/ShizukuTransport.kt").readText()
    val reconnect = source.substringAfter("internal fun ensureCuaAuthorizedConnection(").substringBefore("/** 用户主动重置")
    assertTrue(reconnect.contains("if (configuredForAge != connectedAt) prepareCuaBoundOwner(app)"))
    assertTrue(reconnect.contains("!running() || !eligible"))
    val handoff = source.substringAfter("internal fun prepareCuaBoundOwner(").substringBefore("internal fun observeBoundCua(")
    assertTrue(handoff.contains("PhoneControlCua.observationEpoch(app) == consent"))
    assertTrue(handoff.contains("Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED"))
    assertTrue(handoff.contains("remote.uid() == 2000 && !cuaOwnerAcknowledged(remote, ticket)"))
    assertTrue(handoff.contains("configureIfNeeded(app, remote)"))
    assertTrue(handoff.contains("cuaOwnerAcknowledged(remote, ticket) &&"))
    val observer = source.substringAfter("internal fun observeBoundCua(").substringBefore("private class NativeInputObservation")
    assertTrue(observer.contains("protocol = { runCatching {"))
    assertTrue(observer.contains("cuaOwnerAcknowledged(remote, ticket) &&"))
    assertFalse(observer.contains("configureIfNeeded("))
  }

  @Test fun managedStatusCannotAdvertiseShellFromEarlierUnacknowledgedPhysicalFacts() {
    val old = healthy()
    // Model the independent ordinary status/probe/identity publication: all physical facts
    // already say yes and uid is 2000, but the caller's actual owner ack has not landed.
    val physical = facts.cuaShellIdentity()
    assertTrue(physical != null)
    assertNull(facts.cuaShellIdentityForBinding(old.generation,true,100,-1))
    assertNull(facts.cuaShellIdentityForBinding(old.generation,true,100,99))
    assertNull(facts.cuaShellIdentityForBinding(old.generation,false,100,100))
    assertNull(facts.cuaShellIdentityForBinding(old.generation,true,0,0))
    assertNull(facts.cuaShellIdentityForBinding(old.generation+1,true,100,100))
    assertEquals(physical,facts.cuaShellIdentityForBinding(old.generation,true,100,100))
    // New Binder age/generation cannot inherit the previous acknowledgement.
    now += 1
    facts.onBindStarted(old.generation+1)
    val current = healthy(old.generation+1)
    assertTrue(facts.cuaShellIdentity() != null)
    assertNull(facts.cuaShellIdentityForBinding(current.generation,true,101,100))
    assertNull(facts.cuaShellIdentityForBinding(old.generation,true,100,100))
    val accepted = facts.cuaShellIdentityForBinding(current.generation,true,101,101)
    assertTrue(accepted != null && accepted != physical)
    now += NativeShizukuFacts.DEFAULT_TTL_MS + 1
    assertNull(facts.cuaShellIdentityForBinding(current.generation,true,101,101))

    val base = "app/src/main/java/com/dsharnessmobile/shell/"
    val read = repoFile(base+"PhoneControlCua.kt").readText().substringAfter("private fun read(")
      .substringBefore("private fun Binding.runtimeStatus(")
    assertTrue(read.contains("val shell = if (platform.realAccessibilityOnly) null else ShizukuTransport.cachedCuaShellIdentity()"))
    assertFalse(read.contains("NativeShizukuFacts.shared.cuaShellIdentity()"))
    val snapshot = repoFile(base+"ShizukuTransport.kt").readText().substringAfter("internal fun cachedCuaShellIdentity(")
      .substringBefore("internal fun cuaAlreadyAuthorizedShell(")
    assertTrue(snapshot.contains("synchronized(lock)"))
    assertTrue(snapshot.contains("if (service == null) return null"))
    assertTrue(snapshot.contains("bindState.currentGeneration, service != null, connectedAt, configuredForAge"))
    for (forbidden in listOf("pingBinder(", "ensureBound(", "configureIfNeeded(", "requestPermission(", "remote.uid("))
      assertFalse("managed identity getter must not: "+forbidden, snapshot.contains(forbidden))
  }

  @Test fun cuaDiscoveryRequiresFreshShellAndDoesNotReuseLeaseAfterProbeFailureOrUidChange() {
    assertNull(facts.cuaShellIdentity())
    val t = healthy()
    val first = facts.cuaShellIdentity(); assertTrue(first != null)
    facts.onProbe(t, true, now)
    assertEquals(first, facts.cuaShellIdentity())
    facts.onProbe(t, false, now); assertNull(facts.cuaShellIdentity())
    facts.onProbe(t, true, now); val second = facts.cuaShellIdentity()
    assertTrue(second != null && second != first)
    facts.onServerUid(t, 0); assertNull(facts.cuaShellIdentity())
    facts.onServerUid(t, 2000); assertTrue(second != facts.cuaShellIdentity())
    now += 1_000_000
    assertNull(facts.cuaShellIdentity())
  }

  @Test fun chatHeartbeatOutlivesTtlWithoutSettingsAndLosesOldTicketOnRevocation() {
    val original = healthy()
    val identity = facts.cuaShellIdentity()
    var windowReads = 0
    var allowed = true
    var permission = true
    fun observe(ticket: LinkToken) = refreshBoundCua(facts, ticket,
      current = { allowed && facts.token().sameConnectionAs(ticket) },
      running = { true }, granted = { permission }, bound = { true }, protocol = { true }, uid = { 2000 },
      windows = { windowReads++; mapOf(42 to DisplayCapabilities("virtual-1", 2)) })
    repeat(8) {
      now += 10_000L
      observe(facts.token())
      assertEquals(identity, facts.cuaShellIdentity())
      assertTrue(facts.permitsDisplay(original, 42, "virtual-1", "snapshot"))
      assertFalse(facts.permitsDisplay(original, 42, "virtual-1", "click"))
    }
    assertEquals(8, windowReads)
    permission = false; observe(facts.token()); assertNull(facts.cuaShellIdentity())
    permission = true; observe(original); assertNull(facts.cuaShellIdentity())
    allowed = false; observe(facts.token()); assertEquals(8, windowReads)
    facts.onConnectionLost(original.generation + 1)
    assertNull(facts.cuaShellIdentity())
    assertFalse(facts.permitsDisplay(original, 42, "virtual-1", "snapshot"))
  }

  @Test fun passiveHeartbeatCannotKeepIdleVirtualDisplayAliveOrPublishItsReplacement() {
    healthy()
    val idle = com.dsharnessmobile.shell.VdisplayController.IdleUse(7L, now)
    val initial = now
    // A full idle interval of the same managed observation sequence, no model calls.
    val observed = mapOf(42 to DisplayCapabilities("virtual-1", cuaPassiveDisplayBits(2 or 4 or 8), 7L))
    val owned = mapOf(42 to ("virtual-1" to 7L))
    repeat(60) {
      now += 10_000L
      val t = facts.token()
      refreshBoundCua(facts, t, { true }, { true }, { true }, { true }, { true }, { 2000 }, { observed })
      val ops = facts.snapshotForAllocations(owned).getJSONObject("displayOperations").getJSONArray("42")
      val names = (0 until ops.length()).map { ops.getString(it) }
      assertTrue(names.containsAll(listOf("snapshot","click","nodeText","setText","screenshot")))
      assertFalse(facts.permitsCoordinateGesture(t,42,"virtual-1"))
      assertEquals(initial, idle.lastUsedAt)
    }
    assertTrue(idle.expired(now))
    for (changed in listOf(
      emptyMap(), mapOf(42 to ("virtual-1" to 8L)), mapOf(43 to ("virtual-1" to 7L)),
      mapOf(42 to ("virtual-2" to 7L)),
    )) {
      val result = facts.snapshotForAllocations(changed)
      assertFalse(result.has("displayOperations"))
      assertEquals("unknown", result.getJSONObject("supportedOps").getString("state"))
    }
    // Old unstamped measurements must not become managed observations.
    facts.onDisplayCapabilities(facts.token(), mapOf(42 to DisplayCapabilities("virtual-1", 2)))
    assertFalse(facts.snapshotForAllocations(owned).has("displayOperations"))
  }

  @Test fun firstWindowConvergesOnRealMetadataWithoutWaitingForHeartbeatOrRenewingIdle() {
    val ticket = healthy()
    val owned = mapOf(42 to ("virtual-1" to 7L))
    val idle = com.dsharnessmobile.shell.VdisplayController.IdleUse(7L,now)
    val initial = now
    var attempts = 0
    fun actualProbe(deadline: Long): Boolean {
      assertTrue(deadline in (now + 1)..(initial + CUA_FIRST_WINDOW_BUDGET_MS))
      // Initial window list may lack the new root. The real observer records only measured bits.
      attempts++
      val measured = if (attempts == 3) 14 else 0
      val t = facts.token()
      refreshBoundCua(facts,t,{true},{true},{true},{true},{true},{2000},
        { mapOf(42 to DisplayCapabilities("virtual-1",measured,7L)) })
      return facts.permitsDisplay(ticket,42,"virtual-1","snapshot")
    }
    assertTrue(refreshPreparedCuaReadiness({now},{true},{now += it},::actualProbe))
    assertEquals(3,attempts)
    assertTrue(now - initial < 1_000L)
    assertEquals(initial,idle.lastUsedAt)
    assertTrue(facts.snapshotForAllocations(owned).getJSONObject("displayOperations").has("42"))
    assertFalse(facts.snapshotForAllocations(mapOf(42 to ("virtual-1" to 8L))).has("displayOperations"))
  }

  @Test fun firstWindowReadinessIsBoundedAndNeverAcceptsLateOrCancelledEvidence() {
    var attempts = 0
    val start = now
    assertFalse(refreshPreparedCuaReadiness({now},{true},{now += it},{
      attempts++; false
    }))
    assertEquals(7,attempts)
    assertTrue(now - start < CUA_FIRST_WINDOW_BUDGET_MS)
    assertTrue(now - start >= 3_000L)
    // A queued request that starts after its original deadline performs no work.
    assertFalse(refreshPreparedCuaReadiness({now},{true},{now += it},{attempts++; true},finish=now))
    assertEquals(7,attempts)
    // A positive probe arriving at its deadline cannot become a positive readiness assertion.
    val lateAt = now
    assertFalse(refreshPreparedCuaReadiness({now},{true},{now += it},{deadline ->
      now = deadline; true
    },finish=lateAt + 1_000L))
    // Revoke, master off, stale allocation and reconnect are all a false existing-lease predicate.
    repeat(4) {
      var allowed = true
      var calls = 0
      assertFalse(refreshPreparedCuaReadiness({now},{allowed},{now += it},{_ ->
        calls++; allowed=false; true
      }))
      assertEquals(1,calls)
    }
  }

  @Test fun firstWindowDeduplicatesConcurrentRequestsAndRejectsSupersededAllocation() {
    val state = PreparedCuaObservation()
    val old = PreparedCuaTarget(42,7,1,1,1)
    val began = java.util.concurrent.atomic.AtomicInteger()
    val launch = java.util.concurrent.CountDownLatch(1)
    val threads = (1..12).map { Thread { launch.await(); if (state.begin(old)) began.incrementAndGet() }.apply { start() } }
    launch.countDown()
    threads.forEach { it.join() }
    assertEquals(1,began.get())
    assertTrue(state.current(old))
    val recreated = old.copy(displayId=43,allocationId=8)
    assertTrue(state.begin(recreated))
    assertFalse(state.current(old)); assertFalse(state.begin(old))
    val reconnect = recreated.copy(epoch=2,generation=2)
    assertTrue(state.begin(reconnect)); assertFalse(state.begin(recreated))
    val changedMaster = reconnect.copy(consent=2)
    assertTrue(state.begin(changedMaster)); assertFalse(state.begin(reconnect))
    val restarted = changedMaster.copy(readinessEpoch=1)
    assertTrue(state.begin(restarted)); assertFalse(state.begin(changedMaster))
    assertFalse(state.begin(restarted.copy(displayId=0)))
    assertFalse(state.begin(changedMaster.copy(allocationId=0)))
  }

  @Test fun lateWindowAndFreshSameAllocationRequestDoNotWaitForTheHeartbeat() {
    val state = PreparedCuaObservation()
    val first = PreparedCuaTarget(42,7,1,1,1)
    assertTrue(state.begin(first))
    assertFalse(state.begin(first.copy()))
    assertFalse(refreshPreparedCuaReadiness({now},{state.current(first)},{now += it},{false}))
    state.finish(first)
    val renewed = first.copy()
    assertTrue(state.begin(renewed))
    state.finish(first)
    val started = now
    assertTrue(refreshPreparedCuaReadiness({now},{state.current(renewed)},{now += it},{now - started >= 3_000L}))
    val next = first.copy(displayId=43,allocationId=8)
    assertTrue(state.begin(next))
    state.finish(renewed)
    assertTrue(state.current(next))
    state.finish(next)
    assertFalse(state.begin(first))
  }

  @Test fun firstWindowProductionUsesOneExactMetadataProducerAndNoSeedReplay() {
    val root = "app/src/main/java/com/dsharnessmobile/shell/"
    val shell = repoFile(root+"ShizukuTransport.kt").readText()
    val initial = shell.substringAfter("internal fun refreshPreparedCua(")
      .substringBefore("internal fun observeBoundCua(")
    assertTrue(initial.contains("synchronized(cuaPrepared)"))
    assertTrue(initial.contains("cuaPrepared.begin(target)"))
    assertTrue(initial.contains("cuaPrepared.finish(target)"))
    assertTrue(initial.contains("VdisplayController.isNativeDisplayAllocationCurrent(\"virtual-1\", id, allocation)"))
    assertTrue(initial.contains("cuaBindingAllowed(app, consent)"))
    assertTrue(initial.contains("CUA_FIRST_WINDOW_BUDGET_MS"))
    assertTrue(initial.contains("cuaReadinessEpoch.get() == readinessEpoch"))
    val stopped = shell.substringAfter("internal fun stopCuaPending(").substringBefore("internal fun ensureCuaAuthorizedConnection(")
    assertTrue(stopped.contains("cuaReadinessEpoch.incrementAndGet()"))
    assertTrue(stopped.contains("cuaPreparedWorker.queue.clear()"))
    assertTrue(initial.contains("observeBoundCua(app, target, deadline)"))
    val observer = shell.substringAfter("private fun observeBoundCua(").substringBefore("private class NativeInputObservation")
    assertTrue(observer.contains("if (preparationDeadline == null) cuaObservationLock.tryLock()"))
    assertTrue(observer.contains("(preparationDeadline - SystemClock.elapsedRealtime()).coerceIn(0L, 400L)"))
    assertTrue(observer.contains("cuaObservationLock.tryLock(waitMs, TimeUnit.MILLISECONDS)"))
    assertTrue(observer.contains("if (!locked) return null"))
    assertTrue(observer.contains("target.allocationId != allocation.allocationId"))
    assertTrue(observer.contains("target.readinessEpoch == cuaReadinessEpoch.get()"))
    assertTrue(observer.contains("NativeShizukuFacts.shared.onGranted(ticket, null)"))
    assertTrue(observer.contains("finally { cuaObservationLock.unlock() }"))
    for (forbidden in listOf("displayIdForAlias(", "aliasForDisplayId(", "touch(", "nativeUseReceipt(", "VdisplayController.create(",
        "ensureBound(", "requestPermission(", "NativeShizukuEditor.", "NativeShizukuCapture.capture("))
      assertFalse("initial observation must not: "+forbidden,(initial+observer).contains(forbidden))
    val phone = repoFile(root+"PhoneControlCua.kt").readText().substringAfter("fun prepareVirtual(").substringBefore("fun pendingStarter(")
    assertTrue(phone.contains("starterResult?.executed == \"yes\" && liveAllowed()"))
    assertTrue(phone.contains("refreshPreparedCua(c.applicationContext, token)"))
    val tree = repoFile(root+"NativeShizukuTree.kt").readText().substringAfter("fun virtualWindowCapabilities(")
      .substringBefore("fun interface Cancellation")
    assertTrue(tree.contains("lastManagedUi.get() !== ui"))
    assertTrue(tree.contains("Build.VERSION.SDK_INT >= 34 && displayId !in managedDisplays"))
    assertTrue(tree.contains("managedDisplays.removeAll { it > 0 }"))
    assertTrue(tree.contains("ui.clearCache()"))
    assertTrue(tree.contains("val selected = selectWindow(ui, displayId)"))
  }

  @Test fun passiveProbeAdvertisesOnlyRealKnownCapabilitiesAndNarrowLegacyFallback() {
    assertEquals(14,cuaPassiveDisplayBits(2 or 4 or 8))
    assertEquals(30,cuaPassiveDisplayBits(1 or 2 or 4 or 8 or 16))
    assertEquals(48,cuaPassiveDisplayBits(16 or 32))
    assertEquals(8,cuaPassiveDisplayBits(4 or 8)) // no rooted tree means no node action
    assertEquals(0,cuaPassiveDisplayBits(-1))
    var oldCalls = 0
    fun probe(modern: () -> Int, unsupported: Boolean, legacyResult: Boolean = true) =
      probeCuaPassiveCapabilities(modern, { oldCalls++; legacyResult }, { unsupported })
    assertEquals(14,probe({ 14 },false))
    assertEquals(0,probe({ 0 },true)) // a current probe returned no window, not missing transaction
    assertEquals(0,probe({ throw IllegalStateException("binder unknown") },false))
    assertEquals(0,oldCalls)
    assertEquals(2,probe({ throw IllegalStateException("legacy unimplemented") },true))
    assertEquals(0,probe({ throw IllegalStateException("legacy unimplemented") },true,false))
    assertEquals(2,oldCalls)
  }

  @Test fun realMetadataRequiresExplicitPointCapabilityAndNeverAuthorizesFocusedInput() {
    val token = healthy()
    facts.onRealTapCapability(token,true)
    facts.onRealTextCapability(token,true)
    facts.onRealTreeCapability(token,true)
    facts.onNativeFeatures(token,63)
    assertTrue(facts.snapshot().getJSONObject("displayOperations").has("0"))
    assertFalse(facts.snapshotForAllocations(emptyMap()).has("displayOperations"))
    facts.onCuaRealCapabilities(token,15)
    assertTrue(facts.snapshotForAllocations(emptyMap()).getJSONObject("displayOperations").has("0"))
    assertFalse(facts.permitsRealTap(token))
    assertFalse(facts.permitsRealText(token))
    assertTrue(facts.permitsDisplay(token,0,"real","snapshot"))
    assertTrue(facts.permitsDisplay(token,0,"real","click"))
    assertTrue(facts.permitsDisplay(token,0,"real","setText"))
    assertTrue(facts.permitsFeature(token,32))
    assertTrue(facts.permitsFeature(token,8))
    assertFalse(facts.permitsDisplay(token,0,"virtual-1","snapshot"))
    assertFalse(facts.permitsCoordinateGesture(token,0,"real"))
    assertFalse(facts.permitsFocusedText(token,0,"real"))
    facts.onDisplayCapabilities(token,mapOf(42 to DisplayCapabilities("virtual-1",2,7L)))
    assertTrue(facts.permitsDisplay(token,42,"virtual-1","snapshot"))
    assertFalse(facts.permitsDisplay(token,42,"virtual-1","click"))
    assertTrue(facts.permitsDisplay(token,0,"real","click"))
    facts.onCuaRealCapabilities(token,16)
    assertTrue(facts.permitsRealTap(token))
    assertTrue(facts.permitsCoordinateGesture(token,0,"real"))
    assertFalse(facts.permitsFeature(token,32))
    facts.onCuaRealCapabilities(token,8)
    assertFalse(facts.permitsRealTap(token))
    assertTrue(facts.permitsFeature(token,8))
    assertFalse(facts.permitsDisplay(token,0,"real","snapshot"))
    assertTrue(facts.permitsDisplay(token,42,"virtual-1","snapshot"))
    facts.forgetCuaDisplays()
    facts.onCuaRealCapabilities(token,14)
    assertFalse(facts.permitsDisplay(token,0,"real","snapshot"))
    assertFalse(facts.permitsDisplay(token,42,"virtual-1","snapshot"))
    val next = facts.token()
    assertFalse(facts.permitsDisplay(next,0,"real","snapshot"))
    assertFalse(facts.permitsFeature(next,32))
    facts.onCuaRealCapabilities(next,14)
    assertTrue(facts.permitsDisplay(next,0,"real","snapshot"))
    facts.onGranted(next,false)
    assertFalse(facts.permitsFeature(next,32))
  }

  @Test fun realWindowLossWithdrawsTheLeaseBeforeOnePassiveRecheckWithoutTouchingVirtual() {
    val first = healthy()
    val identity = facts.cuaShellIdentityForBinding(1, true, 7, 7)
    facts.onDisplayCapabilities(first, mapOf(42 to DisplayCapabilities("virtual-1", 14, 7)))
    assertNull(facts.onCuaRealCapabilities(first, 0)) // no prior window
    assertNull(facts.onCuaRealCapabilities(first, 14))
    assertEquals(identity, facts.cuaShellIdentity())
    now++
    val loss = requireNotNull(facts.onCuaRealCapabilities(facts.token(), 0))
    val changed = facts.cuaShellIdentityForBinding(1, true, 7, 7)
    assertTrue(changed != null && identity != changed)
    assertFalse(facts.permitsDisplay(first, 0, "real", "snapshot"))
    assertTrue(facts.permitsDisplay(first, 42, "virtual-1", "snapshot"))
    assertFalse(facts.canRecoverReal(loss, loss.link))

    val work = mutableListOf<Runnable>()
    val recheck = CuaRealRecheck({ now }) { delay, job -> assertEquals(250L, delay); work.add(job) }
    var reads = 0
    var checks = 0
    fun submit() = recheck.enqueue({ true }) { deadline, current ->
      assertEquals(2_250L, deadline - now)
      recheckCuaReal(facts, loss, facts.token(), current, { checks++; true }, { reads++; 14 })
    }
    submit()
    submit()
    assertEquals(0, reads)
    now += 250
    work.single().run()
    assertEquals(1, reads)
    assertEquals(2, checks)
    assertTrue(facts.permitsDisplay(first, 0, "real", "snapshot"))
    assertTrue(facts.permitsDisplay(first, 42, "virtual-1", "snapshot"))
    assertEquals(changed, facts.cuaShellIdentity()) // never restore the old lease
    assertFalse(facts.canRecoverReal(loss, facts.token()))
    val second = requireNotNull(facts.onCuaRealCapabilities(facts.token(), 0))
    val lostAgain = facts.cuaShellIdentity()
    assertNull(facts.onCuaRealCapabilities(facts.token(), 0))
    assertEquals(lostAgain, facts.cuaShellIdentity())
    now += 250
    assertFalse(facts.canRecoverReal(second, facts.token()))
  }

  @Test fun realRecheckStopsOnExpiryConnectionChangeRevocationOrSupersedingEvidence() {
    for (failure in listOf("stopped", "queued-too-long", "owner", "uid", "rebound", "scope", "revoked",
      "grant-after", "stop-during-probe", "deadline", "new-positive", "new-negative", "no-root")) {
      val f = NativeShizukuFacts(clock = { now })
      val first = f.tokenAt(1)
      refreshBoundCua(f, first, { true }, { true }, { true }, { true }, { true }, { 2000 }, { emptyMap() })
      f.onCuaRealCapabilities(first, 14)
      val loss = requireNotNull(f.onCuaRealCapabilities(first, 0))
      val jobs = mutableListOf<Runnable>()
      val scheduler = CuaRealRecheck({ now }) { _, job -> jobs.add(job) }
      var running = true
      var reads = 0
      scheduler.enqueue({ running }) { deadline, current ->
        recheckCuaReal(f, loss, f.token(),
          current = { current() && failure != "owner" },
          authorized = { failure != "uid" && !(failure == "grant-after" && reads > 0) },
          probe = {
            reads++
            when (failure) {
              "revoked" -> f.onGranted(f.token(), false)
              "scope" -> f.forgetCuaDisplays()
              "stop-during-probe" -> running = false
              "deadline" -> now = deadline
              "new-positive" -> f.onCuaRealCapabilities(f.token(), 2)
              "new-negative" -> assertNull(f.onCuaRealCapabilities(f.token(), 0))
            }
            if (failure == "no-root") 0 else 14
          })
      }
      now += 250
      when (failure) {
        "stopped" -> running = false
        "queued-too-long" -> now += 2_250
        "rebound" -> f.onConnectionLost(2)
      }
      jobs.single().run()
      assertEquals(failure, if (failure in listOf("stopped", "queued-too-long", "owner", "uid", "rebound")) 0 else 1, reads)
      assertEquals(failure, failure == "new-positive", f.permitsDisplay(f.token(), 0, "real", "snapshot"))
      assertFalse(failure, f.permitsDisplay(f.token(), 0, "real", "click"))
      assertEquals(failure, 1, jobs.size)
    }
  }

  @Test fun passiveProbeNeverRunsWindowReadForRevokedOrWrongIdentity() {
    var reads = 0
    for ((grant,uid) in listOf(false to 2000,true to 0,true to null)) {
      val f = NativeShizukuFacts(clock = { now })
      val t = f.tokenAt(1)
      refreshBoundCua(f,t,{true},{true},{grant},{true},{true},{uid},
        { reads++; mapOf(42 to DisplayCapabilities("virtual-1",14,7L)) })
      assertEquals(0,reads)
      assertNull(f.cuaShellIdentity())
      assertFalse(f.snapshotForAllocations(mapOf(42 to ("virtual-1" to 7L))).has("displayOperations"))
    }
  }

  @Test fun passiveObserverUsesOnlyNoTouchExactAllocationQuery() {
    val root = "app/src/main/java/com/dsharnessmobile/shell/"
    val source = repoFile(root + "ShizukuTransport.kt").readText()
    // Inspect the actual per-display heartbeat adapter (not the older active probe).
    val windowLoop = source.substringAfter("internal fun observeBoundCua(")
      .substringBefore("private class NativeInputObservation")
      .substringAfter("windows = {")
    assertTrue(windowLoop.contains("isNativeDisplayAllocationCurrent(allocation.alias, id, allocation.allocationId)"))
    assertTrue(windowLoop.contains("probeCuaPassiveCapabilities("))
    assertTrue(windowLoop.contains("val allowed = { current() && SystemClock.elapsedRealtime() < deadline && cuaBindingAllowed(app, consent) }"))
    assertTrue(windowLoop.contains("modern = { if (allowed()) remote.cuaVirtualCapabilities(id, allocation.alias, deadline) else 0 }"))
    assertTrue(windowLoop.contains("legacy = { allowed() && remote.cuaVirtualWindowAvailable(id, deadline) }"))
    assertTrue(windowLoop.contains("it is android.os.RemoteException && it.message == \"Method cuaVirtualCapabilities is unimplemented.\""))
    assertTrue(windowLoop.contains("if (!current() || id <= 0) continue"))
    assertTrue(windowLoop.contains("if (current() && SystemClock.elapsedRealtime() < deadline &&"))
    assertTrue(windowLoop.contains("DisplayCapabilities(allocation.alias, bits, allocation.allocationId)"))
    val passive = repoFile(root + "ShizukuUserService.kt").readText()
      .substringAfter("override fun cuaVirtualCapabilities(").substringBefore("override fun cuaRealCapabilities(")
    assertTrue(passive.contains("if (!nativeInputCallerAllowed() || displayId <= 0 || alias != \"virtual-1\") return 0"))
    assertTrue(passive.contains("if (deadlineMs <= now) return 0"))
    assertTrue(passive.contains("NativeShizukuTree.virtualWindowCapabilities(displayId, minOf(deadline, now + 2_000L))"))
    assertTrue(passive.contains("val captureDeadline = deadline - 120L"))
    // A screen with no readable tree may still have an independently verified capture token.
    assertFalse(passive.contains("window and 2 == 0"))
    assertTrue(passive.contains("SystemClock.elapsedRealtime() >= captureDeadline -> {"))
    assertTrue(passive.contains("NativeShizukuCapture.probeManagedVirtual(displayId, alias, captureDeadline) -> 8"))
    assertTrue(passive.contains("return window or capture or cuaMotionBits()"))
    assertFalse(passive.contains("realWindowCapabilities("))
    for (forbidden in listOf("NativeShizukuEditor.", "NativeShizukuCapture.capture(", "NativeShizukuNode.execute(", "nativeMotionDisplay("))
      assertFalse("passive capability probe must not: " + forbidden, passive.contains(forbidden))
    val tree = repoFile(root + "NativeShizukuTree.kt").readText().substringAfter("fun virtualWindowCapabilities(")
      .substringBefore("fun interface Cancellation")
    assertTrue(tree.contains("if (selected.displayId != displayId) return@withConnection 0"))
    assertTrue(tree.contains("val root = selected.root ?: return@withConnection 0"))
    assertTrue(tree.contains("root.childCount >= 0"))
    assertFalse(tree.contains(".text")); assertFalse(tree.contains("performAction("))
    val capture = repoFile(root + "NativeShizukuCapture.kt").readText()
      .substringAfter("fun probeManagedVirtual(displayId: Int, alias: String, deadlineMs: Long)")
      .substringBefore("fun available()")
    assertTrue(capture.contains("resolveToken(alias, deadlineMs, ::reportVirtualProbeFailure) != null"))
    assertFalse(capture.contains("capture("))
    for (forbidden in listOf("displayIdForAlias(", "aliasForDisplayId(", "touch(", "nativeUseReceipt(", "VdisplayController.create("))
      assertFalse("idle heartbeat must not: " + forbidden, windowLoop.contains(forbidden))
    val controller = repoFile(root + "VdisplayController.kt").readText()
      .substringAfter("internal fun isNativeDisplayAllocationCurrent(")
      .substringBefore("\n  }")
    assertTrue(controller.contains("records[alias]"))
    assertTrue(controller.contains("displayId > 0") && controller.contains("display.isValid"))
    assertTrue(controller.contains("display.displayId == displayId"))
    assertTrue(controller.contains("record.allocationId == allocationId"))
    assertFalse(controller.contains("touch(")); assertFalse(controller.contains("usage"))
    val platformFacts = repoFile(root + "nativecontrol/NativePlatformFacts.kt").readText()
    assertTrue(platformFacts.contains("snapshotForAllocations(allocations.associate { it.display.displayId to (it.alias to it.allocationId) })"))
  }

  @Test fun coldCacheReportsUnknownRatherThanNo() {
    val snapshot = snap()
    for (field in listOf("installed", "running", "granted", "bound", "functionalReady")) {
      assertEquals(field + " 冷启动不得写成 no", "unknown", snapshot.getString(field))
    }
    assertEquals("unknown", uidKind().getString("kind"))
    assertEquals("unknown", snapshot.getJSONObject("supportedOps").getString("state"))
    assertEquals("unknown", snapshot.getJSONObject("displaySupport").getString("state"))
  }

  @Test fun observedLinkPublishesExactWireShapeAndKeepsExecutionSurfaceUnknown() {
    healthy()

    val snapshot = snap()
    assertEquals(
      setOf("installed", "running", "granted", "bound", "functionalReady", "serverUid", "supportedOps", "displaySupport"),
      snapshot.keys().asSequence().toSet(),
    )
    assertEquals("yes", snapshot.getString("installed"))
    assertEquals("yes", snapshot.getString("running"))
    assertEquals("yes", snapshot.getString("granted"))
    assertEquals("yes", snapshot.getString("bound"))
    assertEquals("yes", snapshot.getString("functionalReady"))
    assertEquals("shell2000", snapshot.getJSONObject("serverUid").getString("kind"))
    // 没有执行面证据：专属操作与屏幕支持不得由其它布尔值推断出来。
    assertEquals("unknown", snapshot.getJSONObject("supportedOps").getString("state"))
    assertEquals("unknown", snapshot.getJSONObject("displaySupport").getString("state"))
  }

  @Test fun tapRequiresSameConnectionShellIdentityAndLiveHandshake() {
    val token = healthy()
    assertFalse(facts.permitsRealTap(token))
    facts.onRealTapCapability(token, true)
    assertTrue(facts.permitsRealTap(token))
    assertEquals("click", snap().getJSONObject("supportedOps").getJSONArray("ops").getString(0))
    assertEquals(setOf("0"), snap().getJSONObject("displaySupport").getJSONObject("values").keys().asSequence().toSet())
    facts.onServerUid(token, 0)
    assertFalse(facts.permitsRealTap(token))
    facts.onServerUid(token, 2000)
    assertTrue(facts.permitsRealTap(token))
    facts.onBound(token, false)
    facts.onRealTapCapability(token, true)
    facts.onBound(token, true)
    assertFalse(facts.permitsRealTap(token))
    assertEquals("unknown", snap().getJSONObject("supportedOps").getString("state"))
    val current = healthy()
    facts.onRealTapCapability(current, true)
    assertTrue(facts.permitsRealTap(current))
    now += NativeShizukuFacts.DEFAULT_TTL_MS + 1
    assertFalse(facts.permitsRealTap(current))
  }

  @Test fun serverUidKeepsShellRootAndOtherStrictlyApart() {
    val token = facts.tokenAt(1)
    facts.onLink(token, true, true)
    facts.onGranted(token, true)

    facts.onServerUid(token, 2000)
    assertEquals("shell2000", uidKind().getString("kind"))
    assertFalse("shell2000 不应带 uid 字段", uidKind().has("uid"))

    facts.onServerUid(token, 0)
    assertEquals("root0", uidKind().getString("kind"))
    // 远端以 0 运行不等于本应用已授权：两个事实各自记录。
    assertEquals("yes", tri("granted"))

    facts.onServerUid(token, 10101)
    assertEquals("other", uidKind().getString("kind"))
    assertEquals(10101, uidKind().getInt("uid"))
  }

  @Test fun unreadableUidIsUnknownNotZero() {
    val token = facts.tokenAt(1)
    facts.onLink(token, true, true)
    facts.onServerUid(token, -1)
    assertEquals("unknown", uidKind().getString("kind"))
    facts.onServerUid(token, null)
    assertEquals("unknown", uidKind().getString("kind"))
    assertFalse("拿不到可靠 UID 时不得回落到 root0", uidKind().optString("kind") == "root0")
  }

  @Test fun probeFailureAndUnseenProbeStayDistinct() {
    val token = facts.tokenAt(1)
    facts.onLink(token, true, true)
    facts.onGranted(token, true)
    facts.onBound(token, true)
    assertEquals("unknown", tri("functionalReady"))
    facts.onProbe(token, false, now)
    assertEquals("no", tri("functionalReady"))
    // 绑定在、探测失败：两条事实各自独立，不能互改。
    assertEquals("yes", tri("bound"))
  }

  @Test fun runningProbeExceptionIsUnknownAndClearsDependentFacts() {
    val token = healthy()
    // 同代内探活抛异常：不能沿用上次的 yes，依赖 binder 的连接面事实同步作废。
    facts.onLink(token, null, null)
    assertEquals("unknown", tri("running"))
    assertEquals("unknown", tri("installed"))
    assertEquals("unknown", tri("granted"))
    assertEquals("unknown", tri("bound"))
    assertEquals("unknown", uidKind().getString("kind"))

    val next = facts.token()
    facts.onLink(next, true, false)
    assertEquals("no", tri("running"))
    assertEquals("no", tri("bound"))
  }

  @Test fun losingGrantClearsBoundFactsAndRejectsLateSuccess() {
    val token = healthy()
    facts.onGranted(token, false)
    assertEquals("no", tri("granted"))
    assertEquals("unknown", tri("bound"))
    assertEquals("unknown", tri("functionalReady"))
    assertEquals("unknown", uidKind().getString("kind"))

    // 反证：撤权前发出的 uid/probe/bound 结果迟到，不得把通道写回可用。
    facts.onServerUid(token, 2000)
    facts.onProbe(token, true, now)
    facts.onBound(token, true)
    assertEquals("unknown", uidKind().getString("kind"))
    assertEquals("unknown", tri("functionalReady"))
    assertEquals("unknown", tri("bound"))
  }

  @Test fun staleObservationsExpireToUnknown() {
    healthy()
    now += NativeShizukuFacts.DEFAULT_TTL_MS - 1
    assertEquals("TTL 边界内仍是肯定观测", "yes", tri("bound"))
    now += 2
    for (field in listOf("installed", "running", "granted", "bound", "functionalReady")) {
      assertEquals(field + " 过期后必须是 unknown", "unknown", tri(field))
    }
    assertEquals("unknown", uidKind().getString("kind"))
  }

  @Test fun readingStatusDoesNotRefreshProbeTtl() {
    val token = healthy()
    val probedAt = now
    // 模拟每 2s 一次的 status 轮询：反复用同一份探测结果发布。
    repeat(20) {
      now += 2_000
      facts.onProbe(token, true, probedAt)
      facts.snapshot()
    }
    assertEquals("读路径不得给旧探测续命", "unknown", tri("functionalReady"))

    // 重新探测一次即恢复：TTL 只由探测自身的观测时刻决定。
    facts.onProbe(token, true, now)
    assertEquals("yes", tri("functionalReady"))
  }

  @Test fun outOfOrderProbesInSameGenerationKeepTheNewestObservation() {
    val token = healthy()
    // 同一连接内两次并发探测：先发出的失败结果晚到，不得盖掉后发出的成功结果。
    val older = facts.tokenAt(1)
    now += 1_000
    val newer = facts.tokenAt(1)
    facts.onProbe(newer, true, newer.takenAtMs)
    facts.onProbe(older, false, older.takenAtMs)
    assertEquals("yes", tri("functionalReady"))

    // 反向：更晚的观测当然可以覆盖。
    now += 1_000
    val latest = facts.tokenAt(1)
    facts.onProbe(latest, false, latest.takenAtMs)
    assertEquals("no", tri("functionalReady"))
    assertEquals(token.generation, facts.generation())
  }

  @Test fun newerLinkObservationBeatsLateOlderOne() {
    val older = facts.tokenAt(1)
    now += 10
    val newer = facts.tokenAt(1)
    facts.onLink(newer, true, false)
    assertEquals("no", tri("running"))
    // 更早取票的那次探活（结果是 yes）晚到：必须丢弃，否则会把已停的服务写回运行中。
    facts.onLink(older, true, true)
    assertEquals("no", tri("running"))
    assertEquals("unknown", tri("granted"))
  }

  @Test fun linkInvalidationMakesPreexistingTicketUnusable() {
    // 模拟 status()：ping 之前取票，ping 回来发现服务不在 ⇒ onLink 清事实并推进失效计数。
    val runningTicket = facts.tokenAt(1)
    facts.onLink(runningTicket, true, false)
    // 反证：若后续逻辑复用这张已被作废的票（例如拿它发布 granted/bound），必须被拒绝。
    facts.onGranted(runningTicket, true)
    facts.onBound(runningTicket, true)
    assertEquals("unknown", tri("granted"))
    assertEquals("no", tri("bound"))
    // 每次发布前现取的票则会被接受。
    val fresh = facts.tokenAt(1)
    facts.onLink(fresh, true, true)
    facts.onGranted(facts.tokenAt(1), true)
    assertEquals("yes", tri("granted"))
  }

  @Test fun generationAdvanceInvalidatesConnectionFacts() {
    healthy()

    // 新一代开始：上一条连接的绑定/探测/身份不能冒充现状……
    facts.onLink(facts.tokenAt(2), true, true)
    assertEquals("unknown", tri("bound"))
    assertEquals("unknown", tri("functionalReady"))
    assertEquals("unknown", uidKind().getString("kind"))
    // ……但设备级事实不随连接消失。
    assertEquals("yes", tri("installed"))
    assertEquals("yes", tri("running"))

    // 旧代票整体失效：迟到的 connected 回调不能把 bound 拉回 yes。
    facts.onBound(LinkToken(1, facts.token().epoch, now), true)
    assertEquals("unknown", tri("bound"))
  }

  @Test fun lateCallbackFromPreviousConnectionCannotWriteBackYes() {
    healthy(2)
    val stale = facts.token()
    facts.onConnectionLost(facts.tokenAt(3).generation)
    assertEquals("no", tri("bound"))

    // 反证：已断开之后，上一条连接的「连接成功 / 探测成功 / uid」迟到。
    facts.onBound(stale, true)
    facts.onProbe(stale, true, now)
    facts.onServerUid(stale, 2000)
    assertEquals("no", tri("bound"))
    assertEquals("unknown", tri("functionalReady"))
    assertEquals("unknown", uidKind().getString("kind"))
    assertEquals(3L, facts.generation())
  }

  @Test fun lossAndResetUseThePostAdvanceGeneration() {
    val token = healthy(5)
    // 断连/重置都已换代：必须用换代后的代次发布，否则会被当成迟到回调丢弃。
    facts.onConnectionLost(6)
    assertEquals("no", tri("bound"))
    assertEquals("unknown", tri("functionalReady"))
    assertEquals("unknown", uidKind().getString("kind"))
    // 授权与应用在场是独立事实，断连不改写它们。
    assertEquals("yes", tri("granted"))
    assertEquals("yes", tri("running"))

    // 用旧代发布无效（这正是「锁外拿旧代」会踩的坑）。
    facts.onConnectionLost(token.generation)
    facts.onServerUid(token, 2000)
    assertEquals("unknown", uidKind().getString("kind"))
  }

  @Test fun newBindAttemptIsNotBoundYet() {
    healthy(3)
    facts.onBindStarted(4)
    assertEquals("no", tri("bound"))
    assertEquals("unknown", tri("functionalReady"))
    assertEquals("unknown", uidKind().getString("kind"))
  }

  @Test fun readsDoNotMutateTheCacheOrAdvanceTheGeneration() {
    healthy(7)
    val before = snap().toString()
    val epochBefore = facts.token().epoch
    repeat(5) {
      now += 1
      snap()
    }
    assertEquals("读路径不得改写事实（within TTL）", before, snap().toString())
    assertEquals(7L, facts.generation())
    assertEquals("读路径不得推进失效计数", epochBefore, facts.token().epoch)
  }

  @Test fun factsEntryAddsOnlyTheShizukuKey() {
    val token = facts.tokenAt(1)
    facts.onLink(token, true, true)
    facts.onGranted(token, true)
    val inner = NativeControlDispatcher.Facts {
      JSONObject().put("scope", "virtual-only").put("screens", JSONObject())
    }
    val merged = facts.factsEntry(inner).capture()
    assertEquals("virtual-only", merged.getString("scope"))
    assertTrue(merged.has("screens"))
    assertEquals("yes", merged.getJSONObject("shizuku").getString("granted"))
    assertEquals(3, merged.length())
    assertNull(merged.opt("a11y"))
  }

  @Test fun cacheSourceHasNoBinderThreadOrIoSurface() {
    val source = repoFile("app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuFacts.kt").readText()
    for (forbidden in listOf("import rikka", "Thread(", "ProcessBuilder", "loadLibrary", "java.io", "import com.dsharnessmobile.shell.")) {
      assertFalse("事实缓存不得出现 " + forbidden, source.contains(forbidden))
    }
  }

  /** 工作目录可能是仓根、apk 模块根或 Gradle 测试工作目录：向上找到含 settings.gradle.kts 的根。 */
  private fun repoFile(path: String): File {
    var dir: File? = File(".").absoluteFile
    while (dir != null) {
      if (File(dir, "settings.gradle.kts").isFile) {
        val hit = File(dir, path)
        if (hit.isFile) return hit
      }
      dir = dir.parentFile
    }
    throw AssertionError("找不到 " + path + "（工作目录 = " + File(".").absolutePath + "）")
  }
}
