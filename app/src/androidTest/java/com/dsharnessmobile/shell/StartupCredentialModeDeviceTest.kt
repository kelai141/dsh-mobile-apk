package com.dsharnessmobile.shell

import android.os.Build
import android.system.Os
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Exercises production FD traversal and fchmod with disposable files, never real credentials. */
class StartupCredentialModeDeviceTest {
  private fun fixture(block: (File) -> Unit) {
    assumeTrue(Build.VERSION.SDK_INT >= 30)
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val root = Files.createTempDirectory(context.cacheDir.toPath(), "credential-mode-").toFile()
    try { block(root) } finally { SnapshotFs.deletePath(root) }
  }

  @Test fun widensNoPermissionsAndPreservesAnInodeAndItsContents() = fixture { root ->
    val dsh = File(root, "home/.dsh").apply { mkdirs() }
    val file = File(dsh, ".credentials.yaml")
    assertEquals(OwnershipRepair.CredentialModeResult.ABSENT, OwnershipRepair.restrictStartupCredentialMode(root))
    file.writeText("fixture only")
    Os.chmod(file.path, 0x1ff)
    val sibling = File(dsh, "settings.yaml").apply { writeText("unchanged") }
    Os.chmod(sibling.path, 0x1a4)
    val inode = Os.lstat(file.path).st_ino
    assertEquals(OwnershipRepair.CredentialModeResult.TIGHTENED, OwnershipRepair.restrictStartupCredentialMode(root))
    assertEquals(inode, Os.lstat(file.path).st_ino)
    assertEquals(0x180, Os.lstat(file.path).st_mode and 0x1ff)
    assertEquals("fixture only", file.readText())
    assertEquals(0x1a4, Os.lstat(sibling.path).st_mode and 0x1ff)
    Os.chmod(file.path, 0x100)
    assertEquals(OwnershipRepair.CredentialModeResult.PRIVATE, OwnershipRepair.restrictStartupCredentialMode(root))
    assertEquals(0x100, Os.lstat(file.path).st_mode and 0x1ff)
  }

  @Test fun repairDoesNotEnableOwnerReadOrWriteThatWasMissing() = fixture { root ->
    val dsh = File(root, "home/.dsh").apply { mkdirs() }
    val dummy = File(dsh, ".credentials.yaml").apply { writeText("fixture only") }
    for (mode in listOf(0x124, 0x024)) { // 0444 and 0044
      Os.chmod(dummy.path, mode)
      assertEquals(OwnershipRepair.CredentialModeResult.SKIPPED_UNSAFE, OwnershipRepair.restrictStartupCredentialMode(root))
      assertEquals(mode, Os.lstat(dummy.path).st_mode and 0x1ff)
    }
    Os.chmod(dummy.path, 0x1a4) // 0644 already has owner rw.
    assertEquals(OwnershipRepair.CredentialModeResult.TIGHTENED, OwnershipRepair.restrictStartupCredentialMode(root))
    assertEquals(0x180, Os.lstat(dummy.path).st_mode and 0x1ff)
  }

  @Test fun legacyRestorePublishesOwnerOnlyModeOnAndroid() = fixture { root ->
    val backup = File(root, ".dsh-backup").apply { mkdirs() }
    val historical = File(backup, ".credentials.yaml").apply { writeText("fixture only") }
    Os.chmod(historical.path, 0x1ff)
    val dsh = File(root, "home/.dsh").apply { mkdirs() }
    val target = File(dsh, ".credentials.yaml")
    assertEquals(1, SnapshotUserData.restoreLegacyBackup(backup, dsh) {}.copiedEntries)
    assertEquals(0x180, Os.lstat(target.path).st_mode and 0x1ff)
    assertEquals(0x1ff, Os.lstat(historical.path).st_mode and 0x1ff)
    assertEquals("fixture only", target.readText())
  }

  @Test fun symlinkHardlinkAndLinkedParentRemainUntouched() = fixture { root ->
    val dsh = File(root, "home/.dsh").apply { mkdirs() }
    val linked = File(dsh, ".credentials.yaml")
    val unrelated = File(root, "dummy").apply { writeText("untouched") }
    Os.chmod(unrelated.path, 0x1ff)
    Os.symlink(unrelated.path, linked.path)
    assertEquals(OwnershipRepair.CredentialModeResult.SKIPPED_UNSAFE, OwnershipRepair.restrictStartupCredentialMode(root))
    Files.delete(linked.toPath())
    Os.link(unrelated.path, linked.path)
    assertEquals(OwnershipRepair.CredentialModeResult.SKIPPED_UNSAFE, OwnershipRepair.restrictStartupCredentialMode(root))
    Files.delete(linked.toPath())
    Files.delete(dsh.toPath())
    val other = File(root, "different-folder").apply { mkdirs() }
    val dummy = File(other, ".credentials.yaml").apply { writeText("other") }
    Os.chmod(dummy.path, 0x1ff)
    Os.symlink(other.absolutePath, dsh.absolutePath)
    assertEquals(OwnershipRepair.CredentialModeResult.SKIPPED_UNSAFE, OwnershipRepair.restrictStartupCredentialMode(root))
    assertEquals(0x1ff, Os.lstat(dummy.path).st_mode and 0x1ff)
    assertEquals(0x1ff, Os.lstat(unrelated.path).st_mode and 0x1ff)
    assertEquals("untouched", unrelated.readText())
  }
}
