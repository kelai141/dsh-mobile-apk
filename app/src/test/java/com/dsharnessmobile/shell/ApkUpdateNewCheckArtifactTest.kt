package com.dsharnessmobile.shell

import android.app.Activity
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ApkUpdateNewCheckArtifactTest {
  @get:Rule
  val folder = TemporaryFolder()

  @Test
  fun newCheckClearsStaleReadyArtifactBeforePublishingNewVersionOrUpToDate() {
    val controller = ApkUpdateController(Activity())
    val type = ApkUpdateController::class.java
    fun field(name: String) = type.getDeclaredField(name).apply { isAccessible = true }
    val state = field("state").get(controller) as ApkUpdateState
    val oldApk = folder.newFile("dsh-old.apk").apply { writeText("old-apk-bytes") }

    val verifiedType = Class.forName("com.dsharnessmobile.shell.ApkUpdateController\$VerifiedArtifact")
    val verifiedCtor = verifiedType.getDeclaredConstructor(File::class.java, Long::class.javaPrimitiveType, String::class.java)
      .apply { isAccessible = true }
    field("readyToInstall").set(controller, oldApk)
    field("verifiedArtifact").set(controller, verifiedCtor.newInstance(oldApk, oldApk.length(), "a".repeat(64)))
    state.onFailed("安装器拉起失败", ApkUpdateState.KIND_INSTALLER_UNAVAILABLE)
    assertTrue(controller.hasReadyArtifact())

    // Starting a new check must clear the stale continuation artifact before publishing a new release.
    assertTrue(state.beginCheck())
    val epoch = controller.prepareCheckLocked()
    assertFalse(controller.hasReadyArtifact())
    assertNull(field("readyToInstall").get(controller))
    assertNull(field("verifiedArtifact").get(controller))

    val newer = UpdateChecker.CheckResult.Available(
      "v99.0.0",
      "dsh-mobile-apk-v99.0.0-arm64.apk",
      "https://example.invalid/new.apk",
      "b".repeat(64),
      1234L,
    )
    controller.publishCheckResult(newer, epoch)
    val availableJson = JSONObject(controller.statusJson())
    assertEquals(ApkUpdateState.STATE_AVAILABLE, availableJson.getString("state"))
    assertFalse("New check result must not retain stale hasReadyArtifact", availableJson.getBoolean("hasReadyArtifact"))
    assertTrue(availableJson.getBoolean("canStart"))
    assertNull(controller.invariantViolation())

    // Also verify UpToDate rejects install instead of installing a stale artifact.
    field("readyToInstall").set(controller, oldApk)
    assertTrue(state.beginCheck())
    val epoch2 = controller.prepareCheckLocked()
    controller.publishCheckResult(UpdateChecker.CheckResult.UpToDate, epoch2)
    val upToDateJson = JSONObject(controller.statusJson())
    assertEquals(ApkUpdateState.STATE_UP_TO_DATE, upToDateJson.getString("state"))
    assertFalse(upToDateJson.getBoolean("hasReadyArtifact"))
    val installReply = JSONObject(controller.onDownloadPressed())
    assertFalse(installReply.getBoolean("ok"))
    assertEquals("not-available", installReply.getString("code"))
  }
}
