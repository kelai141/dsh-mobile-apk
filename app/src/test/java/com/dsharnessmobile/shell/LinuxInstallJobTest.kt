package com.dsharnessmobile.shell

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LinuxInstallJobTest {
  @Test
  fun pendingJobsResumeOnlyAfterAHealthyServiceProbe() {
    val service = listOf("src/main", "app/src/main")
      .map { File(it, "java/com/dsharnessmobile/shell/EngineService.kt") }
      .first { it.isFile }
      .readText()
    val creation = service.substringAfter("override fun onCreate()").substringBefore("override fun onStartCommand")
    assertFalse(creation.contains("LinuxInstallJob.resumePending"))
    assertFalse(creation.contains("LinuxInstallJob.scheduleAutomaticUpdate"))
    val watchdog = service.substringAfter("private fun watchdogTick(")
    val healthy = watchdog.substringAfter("if (state == WatchdogV2.ProbeState.HEALTHY) {", "").substringBefore("}")
    assertTrue(healthy.contains("LinuxInstallJob.resumePending(this)"))
    assertTrue(healthy.contains("LinuxInstallJob.scheduleAutomaticUpdate(this)"))
  }

  @Test
  fun resumeRequiresHealthAndAgreementWithTheActiveRuntime() {
    val version = "0.10.13"
    val runtimeId = "debian-minimal-x64"
    val runtime = JSONObject().put("runtimeId", runtimeId).put("version", version).put("healthy", false)
    val status = JSONObject().put("installed", true).put("enabled", true).put("injectionActivated", true)
      .put("version", version).put("runtimeId", runtimeId).put("runtime", runtime)

    assertFalse(LinuxInstallJob.healthyInstall(status, version, runtimeId))
    runtime.put("healthy", true).put("version", "0.10.12")
    assertFalse(LinuxInstallJob.healthyInstall(status, version, runtimeId))
    runtime.put("version", version)
    assertTrue(LinuxInstallJob.healthyInstall(status, version, runtimeId))
    status.put("injectionActivated", false)
    assertFalse(LinuxInstallJob.healthyInstall(status, version, runtimeId))
  }
}
