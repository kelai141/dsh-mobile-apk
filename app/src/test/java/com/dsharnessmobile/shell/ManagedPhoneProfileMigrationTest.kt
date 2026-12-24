package com.dsharnessmobile.shell

import java.io.File
import java.nio.file.Files
import org.junit.Assert.*
import org.junit.Test

class ManagedPhoneProfileMigrationTest {
  private val phone = "- insert:\n    - id: android-phone-control\n      name: '@dsh-android/dsh-android-phone-control'\n"
  private val old = "      config:\n        androidCuaProfile: virtual-rc2\n        screenId: virtual-1\n"
  private val managed = old.replace("virtual-rc2", "managed-rc2")
  private val excludes = "- id: ui-cua\n  disabled: true\n- id: cua-runtime\n  disabled: true\n"
  private val factory = phone + managed + excludes
  private fun merged(live: String, stage: String = factory) = FactoryProfilePatch.merge(live, stage).text

  @Test fun knownMountsOnlyAndNoPermissionChanges() {
    val extra = "- id: unrelated\n  config:\n    note: 'keep: this'  # user's setting\n"
    val keep = "      disabled: true  # intentional\n"
    for (c in listOf("", old)) {
      val input = extra + phone + keep + c + excludes
      val out = merged(input)
      assertEquals(extra + phone + (if (c.isEmpty()) managed + keep else keep + managed) + excludes, out)
      assertEquals(out, merged(out))
      assertEquals(out.replace("\n", "\r\n"), merged(input.replace("\n", "\r\n")))
    }
    assertEquals(factory, merged("[]"))
    assertEquals(phone, merged(phone, phone))
    assertEquals(phone + excludes, merged(phone + excludes, phone + old + excludes))
  }

  @Test fun packagedWebTemplateKeepAllUnrelatedRowsByteForByte() {
    val source = listOf(File("scripts/profile-web.cordis.patch.yml"), File("../scripts/profile-web.cordis.patch.yml"))
      .first { it.isFile }.readText()
    val slot = Regex("""(?m)^      # BEGIN RC2 CUA\n(?:(?:      #[^\n]*)\n)*?      # END RC2 CUA\n""")
    // The build stages this file in a disposable tree; use the slot if the tree has not yet been staged.
    val naked = if (slot.containsMatchIn(source)) source.replace(slot, "") else {
      assertTrue("expected either the source template or an explicitly staged phone selector",
        source.contains("androidCuaProfile:"))
      return // the separate staged-template contract validates each generated variant
    }
    val before = naked.replace(phone, phone + old) + excludes
    val after = naked.replace(phone, phone + managed) + excludes
    assertEquals(after, merged(before, after))
    val upgradedBase = source.replace(phone, phone + managed)
    assertEquals(upgradedBase + excludes, merged(source, after))
  }

  @Test fun ambiguousCustomAndWrongScopeDoNotGainManagedSelector() {
    val inputs = listOf(phone + old.replace("virtual-1", "virtual-2"),
      phone + old.replace("virtual-rc2", "custom"),
      phone + old + "        userKey: unchanged\n",
      phone + "      config: {}\n",
      phone + phone, phone.replace("dsh-android/dsh-android-phone-control", "example/fork"),
      phone + phone.replace("- id: android-phone-control", "- id: alias"))
    for (input in inputs) assertEquals(input + excludes, merged(input + excludes))
    assertFalse(merged(phone, phone + managed).contains("managed-rc2"))
  }

  // Exercise the actual staged snapshot transaction and inspect the installed file,
  // not the embedded template. Roll back the first swap and retry without data loss.
  @Test fun swapRollbackRetryPublishesActualLiveProfilesWithoutChangingPrivateData() {
    val root = Files.createTempDirectory("managed-phone-snapshot").toFile()
    try {
      val live = File(root, "live")
      val usr = File(live, "usr")
      val home = File(live, "home")
      val data = File(home, ".dsh")
      fun write(f: File, s: String) { f.parentFile!!.mkdirs(); f.writeText(s) }
      write(File(usr, "bin/node"), "old")
      val sentinels = listOf("sessions/extra.jsonl", ".credentials.yaml", "settings.yaml.imported",
        "profiles/web/storages/settings.json", "profiles/custom/cordis.patch.yml")
      for (key in sentinels) write(File(data, key), "user:$key")
      val rows = mapOf("web" to phone, "headless" to phone + old + excludes)
      fun path(rootDsh: File, profile: String) = File(rootDsh, "profiles/$profile/cordis.patch.yml")
      for ((profile, before) in rows) write(path(data, profile), before)
      fun swap() {
        val stage = SnapshotTransaction.stageRoot(root)
        val stageDsh = File(stage, "home/.dsh")
        write(File(stage, "usr/bin/node"), "new")
        for (profile in rows.keys) write(path(stageDsh, profile), factory)
        SnapshotUserData.prepareStagedSnapshot(stageDsh, data)
        SnapshotTransaction.swap(root, stage, usr, home, SnapshotUserData.preservedNames.toSet(), "a".repeat(64), 1000L)
        for (profile in rows.keys) assertEquals(factory, path(data, profile).readText())
        for (key in sentinels) assertEquals("user:$key", File(data, key).readText())
      }
      swap()
      // Crash after the last journalled rename, before the final SWAPPED marker write.
      val last = SnapshotTransaction.readMarker(root)!!
      SnapshotTransaction.writeMarker(root, last.copy(phase = SnapshotTransaction.Phase.SWAPPING))
      val recovered = SnapshotTransaction.recover(root, SnapshotTransaction.stageRoot(root), usr, home)
      assertEquals(recovered.failures.toString(), SnapshotTransaction.Outcome.ROLLED_BACK, recovered.outcome)
      for ((profile, before) in rows) assertEquals(before, path(data, profile).readText())
      swap()
      SnapshotTransaction.finish(root)
      assertNull(SnapshotTransaction.readMarker(root))
    } finally { SnapshotFs.deletePath(root) }
  }
}
