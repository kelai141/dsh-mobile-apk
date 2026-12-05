package com.dsharnessmobile.shell

import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LinuxInstallJobTest {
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
