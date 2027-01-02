package com.dsharnessmobile.shell

import java.io.File
import org.junit.Assert.*
import org.junit.Test

/** #342: distinguish known failures; a foreign port must never send users into profile repair. */
class Issue342StartupDiagnosticTest {
  private fun source(name: String): String = listOf(
    File("src/main/java/com/dsharnessmobile/shell", name),
    File("app/src/main/java/com/dsharnessmobile/shell", name),
  ).first { it.isFile }.readText().lineSequence().filterNot {
    val line = it.trimStart()
    line.startsWith("//") || line.startsWith("*") || line.startsWith("/*")
  }.joinToString("\n")

  @Test fun `known failures have distinct user explanations`() {
    val codes = listOf(EngineManager.REFUSAL_PORT_FOREIGN, EngineManager.REFUSAL_PRIVATE_STORAGE_DENIED,
      EngineManager.REFUSAL_STORAGE_FULL, EngineManager.REFUSAL_RUNTIME_UNAVAILABLE, null)
    assertEquals(5, codes.map(::startupFailureHintResource).toSet().size)
    assertEquals(R.string.ds_start_unknown, startupFailureHintResource("unrecognized-future-code"))
  }

  @Test fun `only foreign port substitutes retry for safe mode`() {
    assertTrue(startupFailureUsesRetry(EngineManager.REFUSAL_PORT_FOREIGN))
    listOf(null, EngineManager.REFUSAL_PRIVATE_STORAGE_DENIED, EngineManager.REFUSAL_STORAGE_FULL,
      EngineManager.REFUSAL_LIVE_RUNTIME_INCOMPLETE).forEach { assertFalse(startupFailureUsesRetry(it)) }
  }

  @Test fun `foreign refusal has no automatic retry or ownership repair`() {
    val flow = source("EngineStartFlow.kt")
    val failure = flow.substringAfter("val refusalCode = activity.engineManager.lastStartRefusalCode")
      .substringBefore("val pollBudgetMs")
    val guard = "if (refusalCode == EngineManager.REFUSAL_PORT_FOREIGN) return@Thread"
    assertTrue(failure.contains(guard))
    assertFalse("自动 undo 已退役，启动失败不得再进入回撤入口", flow.contains("maybeAutoUndo(generation)"))
    assertTrue(failure.indexOf(guard) < failure.indexOf("scheduleEngineRetry(generation)"))
    val guide = source("GuidePageRenderer.kt")
    assertTrue(guide.contains("if (phase == GuidePhase.Error && startupOwnershipRepairAllowed &&"))
    assertTrue(guide.contains("activity.retryEngineExplicitly()"))
    assertTrue(guide.contains("onRepairAssistant = {"))
    assertTrue(guide.contains("phase == GuidePhase.Error && !startupOwnershipRepairAllowed"))
  }

  @Test fun `confirmed permission and space diagnostics survive ownership repair`() {
    listOf(EngineManager.REFUSAL_PORT_FOREIGN, EngineManager.REFUSAL_PRIVATE_STORAGE_DENIED,
      EngineManager.REFUSAL_STORAGE_FULL).forEach { assertFalse(startupFailureAllowsOwnershipRepair(it)) }
    assertTrue(startupFailureAllowsOwnershipRepair(null))
    assertTrue(startupFailureAllowsOwnershipRepair(EngineManager.REFUSAL_LIVE_RUNTIME_INCOMPLETE))
    assertTrue(source("GuidePageRenderer.kt").contains("lastGuidePhase == GuidePhase.Error && startupOwnershipRepairAllowed"))
  }

  @Test fun `monitor cannot replace foreign port error with unrelated web page`() {
    val monitor = source("EngineStartFlow.kt").substringAfter("private val engineMonitorRunnable")
      .substringBefore("private val freezeHandler")
    assertTrue(monitor.contains("lastStartRefusalCode == EngineManager.REFUSAL_PORT_FOREIGN) return"))
    assertTrue(monitor.contains("lastStartRefusalCode == EngineManager.REFUSAL_PORT_FOREIGN) return@runOnUiThread"))
    assertTrue(monitor.contains("if (flowOwnership.running)"))
    assertTrue(monitor.contains("if (RepairState.retryPending || flowOwnership.running)"))
    assertTrue(monitor.substringAfter("if (RepairState.retryPending)").substringBefore("return")
      .contains("engineMonitorHandler.postDelayed(this, 3_000)"))
  }

  @Test fun `retry ownership prevents monitor promotion until startup completes`() {
    val owner = StartupFlowOwnership()
    assertFalse(owner.running)
    val token = owner.begin()!!
    assertTrue(owner.running)
    owner.finish(token)
    assertFalse(owner.running)
    val retry = owner.begin()!!
    owner.finish(token)
    assertTrue(owner.running)
    owner.finish(retry)
    assertFalse(owner.running)
  }

  @Test fun `foreign listeners use OS allocation and do not bypass owned child cleanup`() {
    val start = source("EngineManager.kt").substringAfter("fun startEngine(").substringBefore("fun settingsDocumentPath")
    assertTrue(start.contains("if (availability == EngineProbe.EngineAvailability.PORT_FOREIGN) 0 else port"))
    val replacement = start.substringAfter("if (managedProcessAlive) {").substringBefore("val preludeProbe")
    assertTrue(replacement.contains("when (killExistingEngine())"))
    assertTrue(replacement.contains("ReplacementStop.PORT_BUSY -> bindPort = 0"))
    assertTrue(replacement.contains("ReplacementStop.UNSETTLED -> return refuse("))
    val stop = source("EngineManager.kt").substringAfter("private fun killExistingEngine()").substringBefore("private fun captureDomainForStop")
    assertTrue(stop.indexOf("domain == null") in 0 until stop.indexOf("stopper.stopTracked"))
    assertTrue(stop.indexOf("!persistDomain(token, domain)") in 0 until stop.indexOf("stopper.stopTracked"))
    assertTrue(stop.indexOf("!reapGeneration(") in 0 until stop.indexOf("ReplacementStop.PORT_BUSY"))
    assertTrue(start.contains("EngineEndpoint.beginBinding(notifyLaunch)"))
    assertTrue(start.contains("\"DSH_MOBILE_MANAGED_ENGINE\" to \"1\""))
    assertTrue(start.indexOf("lastStartRefusal = null") < start.indexOf("snapshotFingerprintProblem()"))
    assertTrue(start.indexOf("lastStartRefusalCode = null") < start.indexOf("snapshotFingerprintProblem()"))
  }

  @Test fun `private write diagnosis requires syscall denial plus private directory evidence`() {
    val policy = source("EngineManager.kt").substringAfter("internal fun startupExceptionCode")
      .substringBefore("fun settingsDocumentPath")
    assertTrue(policy.contains("filterIsInstance<android.system.ErrnoException>()"))
    assertTrue(policy.contains("listOf(context.filesDir, homeDir)"))
    assertTrue(policy.contains("android.system.Os.access"))
    assertTrue(policy.contains("if (privateWriteDenied) return REFUSAL_PRIVATE_STORAGE_DENIED"))
    assertFalse(policy.contains(".message"))
    assertFalse(policy.contains("MANAGE_EXTERNAL_STORAGE"))
  }

  @Test fun `factory bundle drift maps to dedicated diagnostic hint and flow fallback`() {
    assertEquals(
      R.string.ds_start_factory_bundle_drift,
      startupFailureHintResource(EngineManager.REFUSAL_FACTORY_BUNDLE_DRIFT),
    )
    assertNotEquals(
      R.string.ds_start_unknown,
      startupFailureHintResource(EngineManager.REFUSAL_FACTORY_BUNDLE_DRIFT),
    )
    assertNull(startupDiagnosticCode(null, emptyList()))
    assertEquals(EngineManager.REFUSAL_FACTORY_BUNDLE_DRIFT, startupDiagnosticCode(null, listOf("drift")))
    assertEquals(EngineManager.REFUSAL_PORT_FOREIGN,
      startupDiagnosticCode(EngineManager.REFUSAL_PORT_FOREIGN, listOf("drift")))
    val flow = source("EngineStartFlow.kt")
    assertTrue(flow.contains("lastHardBundleDriftWarnings = emptyList()"))
    assertTrue(flow.substringAfter("\"boot-budget-exceeded\"").substringBefore("return@Thread")
      .contains("activity.engineManager.startupDiagnosticCode"))
    assertTrue(flow.contains("startupFailureHint(activity, effectiveRefusalCode)"))
  }
}
