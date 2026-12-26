package com.dsharnessmobile.shell

import java.io.File
import java.nio.file.Files
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * issue #1007：拍照的在途状态必须跨**进程死亡**存活。
 *
 * 为什么是落盘而不是 savedInstanceState：MainActivity 在 AndroidManifest 里声明了
 * configChanges（orientation|screenSize|...），旋转不重建 Activity，所以唯一的重建路径是
 * 「相机在前台时进程被回收」。savedInstanceState 跟着进程走，进程没了它也没了；而相机结果由
 * 系统投给**新进程里新实例**的 launcher。能跨过去的只有文件。
 *
 * 本文件两层判据：
 *  1. 行为层：落盘格式的往返、以及恢复判定的四分叉（没有 / 可续 / 原图没了 / 超时或越界）；
 *  2. 结构层：控制器不得再出现「pending 为空就静默 return」的形态，且必须真的读写落盘状态。
 *     结构层是**源码判据**而不是行为判据 —— 缺陷本体是「根本没写这段代码」，在没有这段代码时
 *     无法用行为断言表达；这条显式标注为源码级判据，不当行为证据用。
 */
class PhotoPendingRecoveryTest {

  private fun tempDir(): File = Files.createTempDirectory("photo-pending").toFile()

  /** 控制器源码（单测工作目录是 app 模块目录）。 */
  private fun controllerSource(): String {
    val candidates = listOf(
      File("src/main/java/com/dsharnessmobile/shell/PhotoCaptureController.kt"),
      File("app/src/main/java/com/dsharnessmobile/shell/PhotoCaptureController.kt"),
    )
    for (file in candidates) if (file.isFile) return file.readText()
    throw AssertionError("找不到 PhotoCaptureController.kt（试过：" +
      candidates.joinToString { it.absolutePath } + "）")
  }

  // ── 行为层：落盘格式往返 ──────────────────────────────────────────────────

  @Test
  fun pendingRecordRoundTripsThroughDisk() {
    val cache = tempDir()
    val rawDir = File(cache, "attachments/raw").apply { mkdirs() }
    val outDir = File(cache, "attachments").apply { mkdirs() }
    val raw = File(rawDir, "raw-1.jpg").apply { writeText("bytes") }
    val target = File(outDir, "photo-1.jpg")

    val encoded = PhotoCapture.encodePending(raw, target, 1700000000000L)
    val file = PhotoCapture.pendingStateFile(cache)
    file.writeText(encoded)

    val record = PhotoCapture.decodePending(file.readText())
    assertNotNull(record)
    assertEquals(raw.absolutePath, record!!.raw)
    assertEquals(target.absolutePath, record.target)
    assertEquals(1700000000000L, record.startedAt)
  }

  @Test
  fun routedCaptureStorageSurvivesOldReaderAndSweeperAndRecoversMalformedRouteIdentity() {
    val root = tempDir()
    try {
      val cache = File(root, "cache").apply { mkdirs() }
      val files = File(root, "files").apply { mkdirs() }
      val oldOut = File(cache, "attachments")
      val oldRaw = File(oldOut, "raw").apply { mkdirs() }
      val routedOut = PhotoCapture.routedOutputDir(cache)
      val routedRaw = PhotoCapture.routedRawDir(cache)
      val raw = File(routedRaw, "raw-20261222-000000-000.jpg").apply { writeText("image") }
      val target = File(routedOut, "photo-20261222-000000-000.jpg").apply { writeText("photo") }
      val route = CameraCaptureRoute("request-1234", "session-aaaa1111-original")
      val state = PhotoCapture.routedPendingStateFile(files)
      state.writeText(PhotoCapture.encodePending(raw, target, 100L, route))
      assertFalse(PhotoCapture.pendingStateFile(cache).exists())
      PhotoCapture.sweepOld(oldOut, oldRaw, keep = 0)
      assertTrue(raw.isFile && target.isFile)
      assertEquals(route, PhotoCapture.decodePending(state.readText())?.route)
      val damaged = JSONObject(state.readText()).put("cameraRoute", "camera-route:request-1234:bad").toString()
      assertNull(PhotoCapture.decodePending(damaged))
      assertEquals(route.requestId, PhotoCapture.pendingRequestId(damaged))
      val kept = PhotoCapture.preserveMalformedRaw(damaged, routedRaw)
      assertNotNull(kept)
      assertEquals("image", kept!!.readText())
      assertTrue(PhotoCapture.isKeptRawName(kept.name))
      assertNull(PhotoCapture.preserveMalformedRaw(JSONObject(damaged).put("raw", target.absolutePath).toString(), routedRaw))
      assertTrue(target.isFile)
    } finally { root.deleteRecursively() }
  }

  @Test
  fun delayedActivityResultCannotReplaceTheOriginalRecoveryReceiptWhileWebViewStarts() {
    val queue = DeferredPhotoReceipts()
    val sent = mutableListOf<String>()
    val original = """{"requestId":"request-1234","detail":"pending-route-invalid: kept-raw.jpg"}"""
    val late = """{"detail":"capture-result-without-pending"}"""
    queue.offer(original)
    queue.flush(false) { sent.add(it) }
    queue.offer(late)
    queue.flush(false) { sent.add(it) }
    assertTrue(sent.isEmpty())
    queue.flush(true) { sent.add(it) }
    queue.flush(true) { sent.add(it) }
    assertEquals(listOf(original, late), sent)
  }

  @Test
  fun malformedPendingRecordDecodesToAbsent() {
    assertNull(PhotoCapture.decodePending("not json"))
    assertNull(PhotoCapture.decodePending("{}"))
    assertNull(PhotoCapture.decodePending(JSONObject().put("raw", "x").toString()))
    assertNull(PhotoCapture.decodePending(
      JSONObject().put("raw", "x").put("target", "y").put("startedAt", 0L).toString(),
    ))
  }

  // ── 行为层：恢复判定的四分叉 ──────────────────────────────────────────────

  @Test
  fun freshRecordWithNonEmptyRawIsResumable() {
    val cache = tempDir()
    val rawDir = File(cache, "attachments/raw").apply { mkdirs() }
    val outDir = File(cache, "attachments").apply { mkdirs() }
    val raw = File(rawDir, "raw-2.jpg").apply { writeText("bytes") }
    val target = File(outDir, "photo-2.jpg")
    val record = PhotoCapture.PendingRecord(raw.absolutePath, target.absolutePath, 1_000L)

    val recovery = PhotoCapture.classifyPending(record, rawDir, outDir, now = 2_000L)

    assertTrue("原图在场且未超时，必须可续上，实际 " + recovery,
      recovery is PhotoCapture.PendingRecovery.Resume)
    recovery as PhotoCapture.PendingRecovery.Resume
    assertEquals(raw.canonicalPath, recovery.raw.canonicalPath)
  }

  @Test
  fun missingRecordMeansNoPendingWork() {
    val cache = tempDir()
    val rawDir = File(cache, "attachments/raw").apply { mkdirs() }
    val outDir = File(cache, "attachments").apply { mkdirs() }
    assertEquals(PhotoCapture.PendingRecovery.None,
      PhotoCapture.classifyPending(null, rawDir, outDir, now = 2_000L))
  }

  @Test
  fun vanishedRawIsReportedAsLostNotSilentlyDropped() {
    val cache = tempDir()
    val rawDir = File(cache, "attachments/raw").apply { mkdirs() }
    val outDir = File(cache, "attachments").apply { mkdirs() }
    val record = PhotoCapture.PendingRecord(
      File(rawDir, "raw-3.jpg").absolutePath, File(outDir, "photo-3.jpg").absolutePath, 1_000L,
    )

    val recovery = PhotoCapture.classifyPending(record, rawDir, outDir, now = 2_000L)

    assertEquals(PhotoCapture.PendingRecovery.Lost("raw-missing"), recovery)
  }

  @Test
  fun emptyRawIsReportedAsLost() {
    val cache = tempDir()
    val rawDir = File(cache, "attachments/raw").apply { mkdirs() }
    val outDir = File(cache, "attachments").apply { mkdirs() }
    val raw = File(rawDir, "raw-4.jpg").apply { writeText("") }
    val record = PhotoCapture.PendingRecord(raw.absolutePath, File(outDir, "photo-4.jpg").absolutePath, 1_000L)

    assertEquals(PhotoCapture.PendingRecovery.Lost("raw-empty"),
      PhotoCapture.classifyPending(record, rawDir, outDir, now = 2_000L))
  }

  @Test
  fun staleRecordIsReportedAsLostSoTheSlotCannotStayBusyForever() {
    val cache = tempDir()
    val rawDir = File(cache, "attachments/raw").apply { mkdirs() }
    val outDir = File(cache, "attachments").apply { mkdirs() }
    val raw = File(rawDir, "raw-5.jpg").apply { writeText("bytes") }
    val record = PhotoCapture.PendingRecord(raw.absolutePath, File(outDir, "photo-5.jpg").absolutePath, 1_000L)

    val recovery = PhotoCapture.classifyPending(
      record, rawDir, outDir, now = 1_000L + PhotoCapture.PENDING_STALE_MS + 1,
    )

    assertEquals(PhotoCapture.PendingRecovery.Lost("stale"), recovery)
  }

  @Test
  fun recordPointingOutsideTheCaptureDirectoriesIsRejected() {
    val cache = tempDir()
    val rawDir = File(cache, "attachments/raw").apply { mkdirs() }
    val outDir = File(cache, "attachments").apply { mkdirs() }
    val outside = File(cache, "elsewhere.jar").apply { writeText("x") }
    val record = PhotoCapture.PendingRecord(outside.absolutePath, File(outDir, "photo-6.jpg").absolutePath, 1_000L)

    assertEquals(PhotoCapture.PendingRecovery.Lost("path-outside-capture-dirs"),
      PhotoCapture.classifyPending(record, rawDir, outDir, now = 2_000L))
  }

  // ── 结构层（源码判据，显式标注）──────────────────────────────────────────

  @Test
  fun controllerNoLongerDropsACameraResultWhenPendingIsNull() {
    val source = controllerSource()
    // 修前的形态：val job = pending ?: return@registerForActivityResult —— 静默丢弃。
    assertFalse(
      "相机回调不得在 pending 为空时静默返回（issue #1007 的缺陷本体）",
      Regex("pending\\\\s*\\\\?:\\\\s*return@registerForActivityResult").containsMatchIn(source),
    )
    assertTrue("相机回调缺少 pending 时必须给结构化回执", source.contains("capture-result-without-pending"))
  }

  @Test
  fun controllerPersistsAndRestoresTheInFlightState() {
    val source = controllerSource()
    assertTrue("在途状态必须落盘", source.contains("PhotoCapture.pendingStateFile"))
    assertTrue("受理拍照时必须写落盘状态", source.contains("persistPendingState"))
    assertTrue("构造时必须尝试恢复", source.contains("restorePendingState"))
    assertTrue("终局路径必须清掉落盘状态", source.contains("clearPendingState"))
  }

  @Test fun resultHandoffSurvivesNextCaptureAndCanResumeTheExactOriginalRouteAtEveryBoundary() {
    val root = tempDir()
    try {
      val files = File(root, "files").apply { mkdirs() }
      val cache = File(root, "cache").apply { mkdirs() }
      val raw = File(PhotoCapture.routedRawDir(cache), "raw-1.jpg").apply { writeText("original") }
      val target = File(PhotoCapture.routedOutputDir(cache), "photo-1.jpg")
      val route = CameraCaptureRoute("request-original", "session-aaaa1111-original")
      val pending = PhotoCapture.routedPendingStateFile(files)
      pending.writeText(PhotoCapture.encodePending(raw, target, 10L, route))
      val expected = PhotoCapture.decodePending(pending.readText())!!
      assertTrue(PhotoCapture.capturedFiles(files)!!.isEmpty())
      assertTrue(runCatching {
        PhotoCapture.confirmCapture(files, expected.copy(route = CameraCaptureRoute("request-other", null)))
      }.isFailure)
      assertTrue(pending.isFile)
      val marker = PhotoCapture.confirmCapture(files, expected)
      assertFalse(pending.exists())
      assertEquals(listOf(marker), PhotoCapture.capturedFiles(files))
      assertEquals(expected, PhotoCapture.readCaptured(marker, files, cache))
      pending.writeText(PhotoCapture.encodePending(File(raw.parentFile, "raw-2.jpg"),
        File(target.parentFile, "photo-2.jpg"), 20L, CameraCaptureRoute("request-next", null)))
      target.writeText("converted")
      PhotoCapture.sweepOld(target.parentFile!!, raw.parentFile!!, keep = 0, exclude = setOf(raw.name, target.name))
      assertEquals("original", raw.readText())
      assertEquals("converted", target.readText())
      assertEquals(expected, PhotoCapture.readCaptured(marker, files, cache))

      val ctx = object : android.content.ContextWrapper(null) {
        override fun getFilesDir() = files
        override fun getCacheDir() = cache
      }
      val workspace = FileIncoming.tmpWorkspace(ctx)
      val dir = FileIncoming.cameraFilesDir(workspace)!!
      val name = "photo-" + route.requestId + ".jpg"
      val staged = target.inputStream().use { FileIncoming.stageIncoming(dir, name, it, reuse = true) }
      assertEquals(staged, FileIncoming.stagedCameraFile(workspace, route))
      assertTrue(staged.setLastModified(1_000_000L))
      FileIncoming.sweepExpired(ctx)
      assertEquals("converted", staged.readText())
      assertEquals(staged, target.inputStream().use { FileIncoming.stageIncoming(dir, name, it, reuse = true) })
      assertTrue(runCatching {
        FileIncoming.stageIncoming(dir, name, "different".byteInputStream(), reuse = true)
      }.isFailure)
      assertEquals("converted", staged.readText())
      repeat(2) { assertTrue(FileIncoming.enqueuePending(ctx, staged.absolutePath, route.code)) }
      val ledger = FileIncoming.cameraPendingFile(files)
      assertEquals(listOf(route.code to staged.absolutePath), FileIncoming.readPending(ledger, routesOnly = true))
      var receipts = 0
      assertTrue(FileIncoming.flushLedgers(listOf(ledger to true)) { path, _, original ->
        assertEquals(route, original)
        assertEquals(staged.absolutePath, path)
        receipts++
        true
      })
      assertEquals(1, receipts)
      assertTrue(marker.delete())
      assertTrue(PhotoCapture.capturedFiles(files)!!.isEmpty())
      assertEquals("request-next", PhotoCapture.decodePending(pending.readText())!!.route!!.requestId)
    } finally { root.deleteRecursively() }
  }

  @Test fun recoveryRefusesAnUnconfirmedOrMisroutedCapture() {
    val root = tempDir()
    try {
      val files = File(root, "files").apply { mkdirs() }
      val cache = File(root, "cache").apply { mkdirs() }
      val raw = File(PhotoCapture.routedRawDir(cache), "raw-3.jpg")
      val target = File(PhotoCapture.routedOutputDir(cache), "photo-3.jpg")
      val route = CameraCaptureRoute("request-first", null)
      val pending = PhotoCapture.routedPendingStateFile(files)
      pending.writeText(PhotoCapture.encodePending(raw, target, 10L, route))
      assertNull(PhotoCapture.readCaptured(pending, files, cache))
      val marker = PhotoCapture.confirmCapture(files, PhotoCapture.decodePending(pending.readText())!!)
      marker.writeText(PhotoCapture.encodePending(raw, target, 10L, CameraCaptureRoute("request-wrong", null)))
      assertNull(PhotoCapture.readCaptured(marker, files, cache))
      marker.writeText(PhotoCapture.encodePending(raw, File(files, target.name), 10L, route))
      assertNull(PhotoCapture.readCaptured(marker, files, cache))
    } finally { root.deleteRecursively() }
  }
}
