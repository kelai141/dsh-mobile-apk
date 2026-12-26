package com.dsharnessmobile.shell

import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Symlink target policy regression: the bundled archive carries absolute applet links
 * into the live runtime root (`files/usr/...`). Extraction into a staging directory must
 * still accept them (they are correct after the atomic swap), while Termux residue and
 * escaping targets stay rejected.
 */
class SnapshotExtractorTest {

  @Test
  fun acceptsTargetsInsideTheStageOrTheLiveRuntimeRootAndRejectsTheRest() {
    val root = Files.createTempDirectory("snapshot-extractor-policy-test").toFile()
    try {
      val runtimeRoot = File(root, "files").apply { mkdirs() }
      val dest = File(runtimeRoot, ".snapshot-stage").apply { mkdirs() }
      val linkParent = File(dest, "usr/bin").apply { mkdirs() }
      val destCanon = dest.canonicalPath
      val runtimeCanon = runtimeRoot.canonicalPath

      assertTrue(
        "relative link inside the stage",
        SnapshotExtractor.isLinkTargetAllowed("../libexec/busybox/vi", linkParent, destCanon, runtimeCanon),
      )
      assertTrue(
        "absolute applet link into the live runtime root must survive staging",
        SnapshotExtractor.isLinkTargetAllowed(
          File(runtimeRoot, "usr/libexec/busybox/vi").absolutePath, linkParent, destCanon, runtimeCanon,
        ),
      )
      assertTrue(
        "absolute link into the stage itself",
        SnapshotExtractor.isLinkTargetAllowed(File(dest, "usr/bin/node").absolutePath, linkParent, destCanon, runtimeCanon),
      )
      assertFalse(
        "absolute target outside the runtime root",
        SnapshotExtractor.isLinkTargetAllowed(File(root, "elsewhere/less").absolutePath, linkParent, destCanon, runtimeCanon),
      )
      assertFalse(
        "relative escape",
        SnapshotExtractor.isLinkTargetAllowed("../../../../../../etc/passwd", linkParent, destCanon, runtimeCanon),
      )
    } finally {
      SnapshotFs.deletePath(root)
    }
  }

  // ── 审查 §5.11 / S-10：解压上限（旧实现只防路径穿越，不防解压炸弹） ────────────────
  //
  // 本层自认是「沙盒边界」（在线更新走明文 HTTP 可篡改），但没有条目数/总量/单文件上限 ⇒
  // xz 炸弹与海量小文件可撑爆 /data 并长时间占 CPU。上限用**可注入的小值**真跑一遍判据，
  // 否则测试自己就得构造 24 万条目（等于让测试变成解压炸弹）。
  private fun archive(build: (org.apache.commons.compress.archivers.tar.TarArchiveOutputStream) -> Unit): java.io.ByteArrayInputStream {
    val buf = java.io.ByteArrayOutputStream()
    org.apache.commons.compress.compressors.xz.XZCompressorOutputStream(buf).use { xz ->
      org.apache.commons.compress.archivers.tar.TarArchiveOutputStream(xz).use { tar ->
        build(tar)
        tar.finish()
      }
    }
    return java.io.ByteArrayInputStream(buf.toByteArray())
  }

  private fun writeEntry(
    tar: org.apache.commons.compress.archivers.tar.TarArchiveOutputStream,
    name: String,
    body: ByteArray,
  ) {
    val entry = org.apache.commons.compress.archivers.tar.TarArchiveEntry(name)
    entry.size = body.size.toLong()
    tar.putArchiveEntry(entry)
    tar.write(body)
    tar.closeArchiveEntry()
  }

  @Test
  fun oneBlockApkUsesBoundedJavaDecoderWithoutAndroidAndReusesBuffersSafely() {
    val root = Files.createTempDirectory("snapshot-apk-range").toFile()
    try {
      val files = linkedMapOf(
        "usr/bin/elf" to byteArrayOf(0x7f, 69, 76, 70),
        "usr/bin/short" to byteArrayOf(0x7f),
        "usr/bin/script" to "#!sh".toByteArray(),
        "usr/bin/hash" to "#".toByteArray(),
        "usr/bin/empty" to byteArrayOf(),
        "usr/share/large" to ByteArray(196609) { it.toByte() },
      )
      val asset = archive { tar -> files.forEach { (name, bytes) -> writeEntry(tar, name, bytes) } }.readBytes()
      val apk = File(root, "app.apk").apply { writeBytes(ByteArray(91) + asset + ByteArray(123)) }
      val dest = File(root, "stage").apply { mkdir() }
      val source = SnapshotExtractor.ApkAssetSource(apk.path, 91, asset.size.toLong())
      repeat(2) {
        val result = SnapshotExtractor.extractBundled(
          source, asset.size.toLong(), dest, { _, _ -> }, root, SnapshotExtractor.ParallelPlan(4),
        )
        assertEquals(SnapshotExtractor.ExtractResult.MODE_SEQUENTIAL, result.mode)
        assertEquals(1, result.threads)
        assertEquals(files.values.sumOf { it.size.toLong() }, result.bytes)
        files.forEach { (name, body) ->
          val target = File(dest, name)
          assertArrayEquals(name, body, target.readBytes())
          if (SnapshotFileMode.supportsPosixPermissions(target)) {
            val expected = if (name.endsWith("/elf") || name.endsWith("/script")) "rwx------" else "rw-------"
            assertEquals(name, expected, PosixFilePermissions.toString(Files.getPosixFilePermissions(target.toPath())))
          }
        }
      }
    } finally {
      SnapshotFs.deletePath(root)
    }
  }

  @Test
  fun existingSymlinkIsReplacedWithoutModifyingItsTarget() {
    val root = Files.createTempDirectory("snapshot-leaf-link").toFile()
    try {
      org.junit.Assume.assumeTrue(SnapshotFileMode.supportsPosixPermissions(root))
      val live = File(root, "user-data").apply { writeText("untouched") }
      val dest = File(root, "stage").apply { mkdir() }
      val link = File(dest, "entry")
      Files.createSymbolicLink(link.toPath(), live.toPath())
      val compressed = archive { writeEntry(it, "entry", "fresh".toByteArray()) }
      SnapshotExtractor.extract(compressed, 0L, dest, { _, _ -> })
      assertEquals("untouched", live.readText())
      assertFalse(Files.isSymbolicLink(link.toPath()))
      assertEquals("fresh", link.readText())
    } finally {
      SnapshotFs.deletePath(root)
    }
  }

  @Test
  fun rejectsArchivesThatExceedTheDeclaredLimits() {
    val root = Files.createTempDirectory("snapshot-extractor-limits-test").toFile()
    try {
      // ① 条目数超限
      val manyEntries = archive { tar -> repeat(6) { writeEntry(tar, "usr/f$it", ByteArray(8)) } }
      val tooMany = try {
        SnapshotExtractor.extract(
          manyEntries, 0L, File(root, "a"), { _, _ -> },
          limits = SnapshotExtractor.Limits(maxEntries = 5),
        )
        null
      } catch (t: java.io.IOException) { t }
      assertTrue("条目数超限必须中止解压", tooMany != null)

      // ② 解压总体量超限
      val bigTotal = archive { tar -> writeEntry(tar, "usr/big", ByteArray(4096)) }
      val tooBig = try {
        SnapshotExtractor.extract(
          bigTotal, 0L, File(root, "b"), { _, _ -> },
          limits = SnapshotExtractor.Limits(maxTotalBytes = 1024),
        )
        null
      } catch (t: java.io.IOException) { t }
      assertTrue("解压体量超限必须中止解压", tooBig != null)

      // ③ 单文件超限
      val single = archive { tar -> writeEntry(tar, "usr/one", ByteArray(4096)) }
      val tooWide = try {
        SnapshotExtractor.extract(
          single, 0L, File(root, "c"), { _, _ -> },
          limits = SnapshotExtractor.Limits(maxSingleFileBytes = 1024),
        )
        null
      } catch (t: java.io.IOException) { t }
      assertTrue("单文件超限必须中止解压", tooWide != null)

      // ④ 正向对照：同样内容在上限之内必须解压成功（否则上面三条可能是「恒拒」的假绿）
      val ok = archive { tar ->
        writeEntry(tar, "usr/bin/node", "node".toByteArray())
        writeEntry(tar, "usr/etc/motd", "hi".toByteArray())
      }
      val dest = File(root, "ok")
      SnapshotExtractor.extract(ok, 0L, dest, { _, _ -> })
      assertEquals("node", File(dest, "usr/bin/node").readText())
    } finally {
      SnapshotFs.deletePath(root)
    }
  }

  @Test
  fun malformedHardArchiveCanFailAfterStagingWritesWithoutChangingLiveRuntime() {
    val root = Files.createTempDirectory("snapshot-extractor-hard-failure-test").toFile()
    try {
      val live = File(root, "files").apply { mkdirs() }
      val liveNode = File(live, "usr/bin/node").apply { parentFile!!.mkdirs(); writeText("known-good") }
      val stage = File(live, ".snapshot-stage").apply { mkdirs() }
      // A valid tar stream with an impossible file/child hierarchy: entry one writes to stage,
      // entry two then fails while trying to create a directory below that regular file.
      val malformed = archive { tar ->
        writeEntry(tar, "usr/blocked", "file".toByteArray())
        writeEntry(tar, "usr/blocked/child", "cannot-land".toByteArray())
      }

      val failure = runCatching { SnapshotExtractor.extract(malformed, 0L, stage, { _, _ -> }, runtimeRoot = live) }.exceptionOrNull()

      assertTrue("broken hard archive must fail extraction", failure != null)
      assertEquals("staging proves extraction began before failing", "file", File(stage, "usr/blocked").readText())
      assertEquals("failed hard extraction must leave the live runtime untouched", "known-good", liveNode.readText())
    } finally {
      SnapshotFs.deletePath(root)
    }
  }

  /**
   * issue #1895：多用户/双开（user 999）解压快照时，归档内本包的 `/data/data/<pkg>/files/...`
   * 与 `/data/user/0/<pkg>/files/...` 绝对软链必须重定位到当前用户的 `runtimeCanon`，
   * 同时外包（`com.termux`）与 `../` 逃逸路径仍被严格拒绝。
   */
  @Test
  fun relocateBakedLinkTargetSupportsDualAppAndPreservesSandboxBoundary() {
    val pkg = "com.dsharnessmobile.shell"
    val runtime999 = "/data/user/999/$pkg/files"

    assertEquals(
      "$runtime999/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/ee-first",
      SnapshotExtractor.relocateBakedLinkTarget(
        "/data/data/$pkg/files/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/ee-first",
        runtime999,
      ),
    )
    assertEquals(
      "$runtime999/usr/bin/more",
      SnapshotExtractor.relocateBakedLinkTarget(
        "/data/user/0/$pkg/files/usr/bin/more",
        runtime999,
      ),
    )
    assertEquals(
      "别的包名绝不得重定位",
      "/data/data/com.termux/files/usr/bin/bash",
      SnapshotExtractor.relocateBakedLinkTarget(
        "/data/data/com.termux/files/usr/bin/bash",
        runtime999,
      ),
    )
    assertEquals(
      "相对软链保持原样",
      "../libexec/busybox/vi",
      SnapshotExtractor.relocateBakedLinkTarget("../libexec/busybox/vi", runtime999),
    )

    // 负控：即使带本包前缀，企图用 `../` 逃出 `runtimeCanon` 在重定位后仍须被 `isLinkTargetAllowed` 拒绝。
    val escaped = SnapshotExtractor.relocateBakedLinkTarget(
      "/data/data/$pkg/files/../../../../etc/passwd",
      runtime999,
    )
    assertFalse(
      "重定位后的路径穿越仍必须被沙箱边界拦截",
      SnapshotExtractor.isLinkTargetAllowed(escaped, File(runtime999), "$runtime999/.stage", runtime999),
    )
  }

}
