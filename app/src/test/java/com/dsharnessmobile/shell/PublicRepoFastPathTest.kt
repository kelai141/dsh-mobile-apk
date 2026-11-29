package com.dsharnessmobile.shell

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** Public repo startup fast path postconditions, using the real filesystem without Robolectric. */
class PublicRepoFastPathTest {

  @get:Rule
  val tmp = TemporaryFolder()

  private fun completeRepo(): Triple<File, File, File> {
    val marker = File(tmp.root, ".public-repo-readme-test").apply { writeText("test") }
    val dshData = File(tmp.root, "dshdata").apply { mkdirs() }
    File(dshData, ".nomedia").writeText("")
    File(dshData, "exports").mkdirs()
    File(dshData, "README.txt").writeText("readme")
    return Triple(marker, dshData, File(dshData, ".nomedia"))
  }

  @Test
  fun readyRequiresRecordedOkAndEveryPostcondition() {
    val (marker, dshData, nomedia) = completeRepo()
    assertTrue(PublicRepoProvision.fastPathReady(PublicRepoStatus.OK, marker, dshData))

    assertFalse("非 OK 落盘状态不得走快路径", PublicRepoProvision.fastPathReady(PublicRepoStatus.FAILED, marker, dshData))

    marker.delete()
    assertFalse("缺少版本 marker 不得走快路径", PublicRepoProvision.fastPathReady(PublicRepoStatus.OK, marker, dshData))
    marker.writeText("test")

    nomedia.delete()
    assertFalse("缺少 .nomedia 不得走快路径", PublicRepoProvision.fastPathReady(PublicRepoStatus.OK, marker, dshData))

    nomedia.mkdirs()
    assertFalse("非普通 .nomedia 不得走快路径", PublicRepoProvision.fastPathReady(PublicRepoStatus.OK, marker, dshData))
    nomedia.delete()
    nomedia.writeText("")

    val exports = File(dshData, "exports")
    exports.delete()
    exports.writeText("not-a-directory")
    assertFalse("非目录 exports 不得走快路径", PublicRepoProvision.fastPathReady(PublicRepoStatus.OK, marker, dshData))
    exports.delete()
    exports.mkdirs()

    val readme = File(dshData, "README.txt")
    readme.delete()
    readme.mkdirs()
    assertFalse("非普通 README.txt 不得走快路径", PublicRepoProvision.fastPathReady(PublicRepoStatus.OK, marker, dshData))
    readme.delete()
    readme.writeText("readme")

    assertTrue(PublicRepoProvision.fastPathReady(PublicRepoStatus.OK, marker, dshData))
  }

  @Test
  fun symlinkNomediaIsRejectedWhenTheHostAllowsLinks() {
    val (marker, dshData, nomedia) = completeRepo()
    val target = File(tmp.root, "outside-nomedia").apply { writeText("") }
    nomedia.delete()
    val linked = try {
      Files.createSymbolicLink(nomedia.toPath(), target.toPath())
      true
    } catch (_: Throwable) {
      false
    }
    assumeTrue("host cannot create symbolic links", linked)
    assertFalse("链接不是快路径要求的非链接普通文件", PublicRepoProvision.fastPathReady(PublicRepoStatus.OK, marker, dshData))
  }

  @Test
  fun engineFastPathDelegatesEveryPostconditionToProvision() {
    val source = File("app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt").takeIf { it.isFile }
      ?.readText()
      ?: File("src/main/java/com/dsharnessmobile/shell/EngineManager.kt").readText()
    val body = source.substringAfter("private fun publicRepoFastPathReady(): Boolean {")
      .substringBefore("\n  }")
    assertTrue(body, body.contains("PublicRepoProvision.fastPathReady(publicRepoStatus(), versionMarker, dshDataDir)"))
  }
}
