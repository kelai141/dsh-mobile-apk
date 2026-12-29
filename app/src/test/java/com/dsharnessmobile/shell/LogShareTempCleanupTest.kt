package com.dsharnessmobile.shell

import java.io.File
import java.util.zip.ZipFile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class LogShareTempCleanupTest {
  @get:Rule
  val folder = TemporaryFolder()

  @Test
  fun packToLeavesNoTempFileResidueOnSuccessOrOverwrite() {
    val outDir = folder.newFolder("log-share")
    val target = File(outDir, "dsh-diag-20261226-105000.zip")
    val inputs = listOf(
      LogShare.InputEntry("boot-fail.log") { "sample failure line\n" },
      LogShare.InputEntry("device.txt") { "app=0.15.0\n" },
    )

    val first = LogShare.packTo(target, inputs)
    assertTrue(first.ok)
    assertTrue(target.isFile)
    assertEquals(listOf(target.name), outDir.listFiles()!!.map { it.name })
    ZipFile(target).use { zf ->
      assertTrue(zf.getEntry(LogShare.MANIFEST_NAME) != null)
      assertTrue(zf.getEntry("boot-fail.log") != null)
    }

    val second = LogShare.packTo(target, inputs)
    assertTrue(second.ok)
    assertEquals(listOf(target.name), outDir.listFiles()!!.map { it.name })
  }
}
