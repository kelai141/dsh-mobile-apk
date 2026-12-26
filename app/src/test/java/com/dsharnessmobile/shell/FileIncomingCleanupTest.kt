package com.dsharnessmobile.shell

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * FX-211.2（F-211.2 双重静默）回归：onTaskRemoved 的临时工作区全清不得吃掉「投递/重试期」的来件。
 *
 * 缺陷形态：activeCopies 守卫只包住 copyIn，finally 一减之后 recordOpening → enqueuePending →
 * 20s 重试全在守卫外；用户「分享到 DSH」后数秒内划掉应用 → cleanupTmp 顶层全删 → 来件、
 * 待发清单与元数据一起消失（无重试、无残留、无日志）。
 */
class FileIncomingCleanupTest {

  @Test
  fun deliveryReservationIsTakenAfterSweepAndAlwaysReleased() {
    val lock = Any()
    val deliveries = java.util.concurrent.atomic.AtomicInteger(0)
    val observed = mutableListOf<Pair<Int, Int>>()
    var insideLock = false

    val result = FileIncoming.withIncomingDeliveryAfterSweep(
      lock,
      deliveries,
      sweep = {
        insideLock = Thread.holdsLock(lock)
        observed += 1 to deliveries.get()
      },
    ) {
      observed += 2 to deliveries.get()
      "done"
    }

    assertEquals("done", result)
    assertTrue("sweep must run while holding the cleanup lock", insideLock)
    assertEquals("sweep sees no in-flight delivery reservation", 1 to 0, observed[0])
    assertEquals("delivery is reserved before work starts", 2 to 1, observed[1])
    assertEquals("reservation must be released", 0, deliveries.get())

    assertTrue(runCatching {
      FileIncoming.withIncomingDeliveryAfterSweep(lock, deliveries, {}) { error("pipeline failed") }
    }.isFailure)
    assertEquals("failed delivery must not leak its reservation", 0, deliveries.get())
  }

  @Test
  fun wipeIsAllowedOnlyWhenBothCopyAndDeliveryAreSilent() {
    assertTrue(FileIncoming.workspaceWipeAllowed(0, 0))
    assertFalse("拷贝在途不得全清（会删半个文件）", FileIncoming.workspaceWipeAllowed(1, 0))
    assertFalse("投递/重试在途不得全清（FX-211.2 的双重静默）", FileIncoming.workspaceWipeAllowed(0, 1))
    assertFalse(FileIncoming.workspaceWipeAllowed(2, 3))
  }

  @Test
  fun metadataEntriesAreNeverDeletedByTheTaskRemovedRitual() {
    val entries = listOf(".sessions", ".pending-notify.ndjson", ".meta.ndjson", "alpha.pdf", "beta.txt")
    assertEquals(listOf("alpha.pdf", "beta.txt"), FileIncoming.cleanupDeletions(entries, emptyList()))
  }

  @Test
  fun filesStillInThePendingLedgerSurvive() {
    val entries = listOf(".meta.ndjson", "alpha.pdf", "beta.txt")
    val pending = listOf("/data/user/0/com.dsharnessmobile.shell/files/home/.dsh/workspaces/incoming/alpha.pdf")
    val deletions = FileIncoming.cleanupDeletions(entries, pending)
    assertEquals(listOf("beta.txt"), deletions)
    assertFalse("仍有 pending 的来件不许删（新会话 @<path> 会悬空）", deletions.contains("alpha.pdf"))
  }

  @Test
  fun allPendingKeepsTheWholeIncomingSet() {
    val entries = listOf("a.pdf", "b.pdf", ".meta.ndjson", ".pending-notify.ndjson")
    val pending = listOf("/x/incoming/a.pdf", "/x/incoming/b.pdf")
    assertEquals(emptyList<String>(), FileIncoming.cleanupDeletions(entries, pending))
  }

  @Test
  fun queuedBlankSessionSourceSurvivesUntilBrowserClaim() {
    val entries = listOf("draft.pdf", "unrelated.txt", ".sessions")
    val queued = listOf("/data/user/0/com.dsharnessmobile.shell/files/home/.dsh/workspaces/incoming/draft.pdf")
    val deletions = FileIncoming.cleanupDeletions(entries, emptyList(), queued)
    assertEquals(listOf("unrelated.txt"), deletions)
    assertFalse("未 claim 的外部附件草稿源文件不许被 onTaskRemoved 删除", deletions.contains("draft.pdf"))
  }

  @Test
  fun stalePendingEntryDoesNotShieldUnrelatedFiles() {
    val entries = listOf("a.pdf", "b.pdf")
    val pending = listOf("/x/incoming/gone.pdf")
    assertEquals(listOf("a.pdf", "b.pdf"), FileIncoming.cleanupDeletions(entries, pending))
  }
  @Test
  fun ttlSweepKeepsPendingAndQueuedSources() {
    val entries = listOf("pending.pdf", "draft.pdf", "orphan.txt", ".pending-notify.ndjson", ".sessions")
    val pending = listOf("/x/incoming/pending.pdf")
    val queued = listOf("/x/incoming/draft.pdf")
    assertEquals(listOf("orphan.txt"), FileIncoming.ttlDeletions(entries, pending, queued))
  }

  @Test
  fun sweepWorkspaceDeletesOnlyUnreferencedExpiredFiles() {
    val dir = Files.createTempDirectory("ttl-sweep").toFile()
    try {
      val pendingFile = File(dir, "pending.pdf").apply { writeText("pending") }
      val queuedFile = File(dir, "draft.pdf").apply { writeText("queued") }
      val orphan = File(dir, "orphan.txt").apply { writeText("old") }
      val metadata = File(dir, ".pending-notify.ndjson").apply { writeText("reference") }
      val old = System.currentTimeMillis() - 8L * 24 * 60 * 60 * 1000
      for (file in listOf(pendingFile, queuedFile, orphan, metadata)) file.setLastModified(old)

      val removed = FileIncoming.sweepWorkspace(
        dir,
        listOf(pendingFile.absolutePath),
        listOf(queuedFile.absolutePath),
        System.currentTimeMillis(),
        7L * 24 * 60 * 60 * 1000,
      )

      assertEquals(1, removed)
      assertTrue("pending source must survive", pendingFile.isFile)
      assertTrue("queued source must survive", queuedFile.isFile)
      assertTrue("metadata must survive", metadata.isFile)
      assertFalse("unreferenced expired file is the only deletion", orphan.exists())
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun sweepWorkspaceFailsClosedWhenAnyReferenceListIsUnreadable() {
    val dir = Files.createTempDirectory("ttl-unreadable").toFile()
    try {
      val orphan = File(dir, "orphan.txt").apply { writeText("old") }
      val pending = File(dir, "pending.pdf").apply { writeText("pending") }
      val old = System.currentTimeMillis() - 8L * 24 * 60 * 60 * 1000
      orphan.setLastModified(old)
      pending.setLastModified(old)
      val now = System.currentTimeMillis()

      assertEquals(0, FileIncoming.sweepWorkspace(dir, null, emptyList(), now, 7L * 24 * 60 * 60 * 1000))
      assertEquals(0, FileIncoming.sweepWorkspace(dir, emptyList(), null, now, 7L * 24 * 60 * 60 * 1000))
      assertTrue(orphan.isFile)
      assertTrue(pending.isFile)
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun sweepWorkspaceDoesNotDeleteUnexpiredOrDirectoryEntries() {
    val dir = Files.createTempDirectory("ttl-scope").toFile()
    try {
      val fresh = File(dir, "fresh.txt").apply { writeText("fresh") }
      val subdirectory = File(dir, "sub").apply { mkdirs(); File(this, "child").writeText("child") }
      val old = System.currentTimeMillis() - 8L * 24 * 60 * 60 * 1000
      subdirectory.setLastModified(old)
      val removed = FileIncoming.sweepWorkspace(dir, emptyList(), emptyList(), System.currentTimeMillis(), 7L * 24 * 60 * 60 * 1000)
      assertEquals(0, removed)
      assertTrue(fresh.isFile)
      assertTrue(subdirectory.isDirectory)
      assertTrue(File(subdirectory, "child").isFile)
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun corruptSessionRecordMakesTheWholeSweepFailClosed() {
    val dir = Files.createTempDirectory("ttl-corrupt-session").toFile()
    try {
      val sessions = File(dir, ".sessions").apply { mkdirs() }
      File(sessions, "broken.json").writeText("{")
      File(sessions, "valid.json").writeText("{\"path\":\"/x/incoming/draft.pdf\"}")
      val pending = File(dir, "pending.pdf").apply { writeText("pending") }
      val orphan = File(dir, "orphan.txt").apply { writeText("old") }
      val old = System.currentTimeMillis() - 8L * 24 * 60 * 60 * 1000
      pending.setLastModified(old)
      orphan.setLastModified(old)

      assertEquals(
        0,
        FileIncoming.sweepWorkspace(dir, emptyList(), null, System.currentTimeMillis(), 7L * 24 * 60 * 60 * 1000),
      )
      assertTrue(pending.isFile)
      assertTrue(orphan.isFile)
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun queuedIndexReadFailureIsNotTreatedAsAnEmptyQueue() {
    val dir = Files.createTempDirectory("queued-read").toFile()
    try {
      val sessions = File(dir, ".sessions").apply { mkdirs() }
      File(sessions, "broken.json").writeText("{")
      assertTrue("unreadable session index must fail closed", FileIncoming.readQueuedSessionPaths(sessions) == null)

      File(sessions, "broken.json").delete()
      File(sessions, "valid.json").writeText("{\"path\":\"/x/incoming/draft.pdf\"}")
      assertEquals(listOf("/x/incoming/draft.pdf"), FileIncoming.readQueuedSessionPaths(sessions))
      assertEquals(emptyList<String>(), FileIncoming.readQueuedSessionPaths(File(dir, "missing")))
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun validJsonWithUnknownReferenceSchemaStopsCleanup() {
    val dir = Files.createTempDirectory("queued-schema").toFile()
    try {
      val record = File(dir, "unknown.json")
      for (text in listOf("{}", "{\"path\":null}", "{\"path\":42}", "{\"path\":\" \"}")) {
        record.writeText(text)
        assertEquals("unknown reference schema must not be treated as no references", null, FileIncoming.readQueuedSessionPaths(dir))
      }
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun missingAndEmptyLedgerAreDifferentFromUnreadableLedger() {
    val dir = Files.createTempDirectory("pending-ledger").toFile()
    try {
      val ledger = File(dir, ".pending-notify.ndjson")
      // 清单条目自带来源（缺陷 1）：读出来的每一项是 origin to path；老格式（纯路径）按 external。
      assertEquals(emptyList<Pair<String, String>>(), FileIncoming.readPending(ledger))
      ledger.writeText("alpha\n\nbeta\n")
      assertEquals(
        listOf(FileIncoming.ORIGIN_EXTERNAL to "alpha", FileIncoming.ORIGIN_EXTERNAL to "beta"),
        FileIncoming.readPending(ledger),
      )
      assertTrue(FileIncoming.readPending(dir) == null)
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun ledgerWriteReplacesTheWholeManifestAtomically() {
    val dir = Files.createTempDirectory("pending-write").toFile()
    try {
      val ledger = File(dir, ".pending-notify.ndjson")
      ledger.writeText("old\n")
      FileIncoming.writePending(
        ledger,
        listOf(FileIncoming.ORIGIN_EXTERNAL to "survivor", FileIncoming.ORIGIN_EXTERNAL to "new"),
      )
      assertEquals(
        listOf(FileIncoming.ORIGIN_EXTERNAL to "survivor", FileIncoming.ORIGIN_EXTERNAL to "new"),
        FileIncoming.readPending(ledger),
      )
      assertTrue("temporary files must not be left behind", dir.listFiles()!!.none { it.name.endsWith(".tmp") })
    } finally {
      dir.deleteRecursively()
    }
  }
  @Test
  fun ledgerWriteFailureLeavesNoTemporaryFileOrPartialManifest() {
    val dir = Files.createTempDirectory("pending-failure").toFile()
    try {
      val ledger = File(dir, ".pending-notify.ndjson")
      ledger.writeText("old\n")
      val old = ledger.readText()
      val failingParent = File(dir, "missing").apply { writeText("not-a-directory") }
      val impossible = File(failingParent, "ledger")
      assertTrue(
        runCatching {
          FileIncoming.writePending(impossible, listOf(FileIncoming.ORIGIN_EXTERNAL to "new"))
        }.isFailure,
      )
      assertEquals(old, ledger.readText())
      assertTrue("no temp residue beside a failed write", dir.listFiles()!!.none { it.name.endsWith(".tmp") })
      assertFalse(File(failingParent, "ledger").exists())
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun sweepWorkspaceCompactsMetaNdjsonWhileKeepingProtectedAndLiveEntries() {
    val dir = Files.createTempDirectory("meta-compact").toFile()
    try {
      val now = 10_000_000_000L
      val ttl = 7L * 24 * 60 * 60 * 1000
      val expiredDeleted = File(dir, "gone-old.pdf").absolutePath
      val pendingMissing = File(dir, "pending-ref.pdf").absolutePath
      val liveOld = File(dir, "live-old.pdf").apply { writeText("keep") }
      val fresh = File(dir, "fresh.pdf").absolutePath
      val meta = File(dir, FileIncoming.META_ENTRY)
      meta.writeText(
        buildString {
          append("${now - ttl - 5000}\t$expiredDeleted\n")
          append("${now - ttl - 4000}\t$pendingMissing\n")
          append("${now - ttl - 3000}\t${liveOld.absolutePath}\n")
          append("${now - 1000}\t$fresh\n")
          append("${now - 500}\t$fresh\n")
          append("malformed-line\n")
        },
      )

      FileIncoming.sweepWorkspace(
        dir = dir,
        pendingPaths = listOf(pendingMissing),
        queuedPaths = emptyList(),
        now = now,
        ttlMs = ttl,
      )

      val lines = meta.readLines()
      assertEquals(3, lines.size)
      assertFalse(lines.any { it.contains(expiredDeleted) })
      assertTrue(lines.any { it.contains(pendingMissing) })
      assertTrue(lines.any { it.contains(liveOld.absolutePath) })
      assertEquals(1, lines.count { it.contains(fresh) })
      assertTrue(lines.single { it.contains(fresh) }.startsWith("${now - 500}\t"))
    } finally {
      dir.deleteRecursively()
    }
  }

  private fun contextFor(dir: File): android.content.Context = object : android.content.ContextWrapper(null) {
    override fun getFilesDir() = dir
    override fun getApplicationContext(): android.content.Context = this
  }

  @Test fun earlierLedgerCanBeRefilledDuringDeliveryOfALaterLedger() {
    val dir = Files.createTempDirectory("incoming-refill").toFile()
    try {
      val ctx = contextFor(dir)
      val workspace = FileIncoming.tmpWorkspace(ctx)
      val first = File(workspace, ".pending-notify.ndjson")
      val second = File(workspace, "second.ndjson")
      val file = File(workspace, "file").apply { writeText("file") }
      assertTrue(FileIncoming.enqueuePending(ctx, file.absolutePath, FileIncoming.ORIGIN_EXTERNAL))
      first.copyTo(second)
      var sends = 0
      assertFalse(FileIncoming.flushLedgers(listOf(first to false, second to false)) { _, _, _ ->
        if (++sends == 2) {
          assertTrue(FileIncoming.enqueuePending(ctx, file.absolutePath, FileIncoming.ORIGIN_EXTERNAL))
        }
        true
      })
      assertEquals(2, sends)
      assertEquals(1, FileIncoming.readPending(first)!!.size)
      assertTrue(FileIncoming.readPending(second)!!.isEmpty())
    } finally { dir.deleteRecursively() }
  }

  @Test fun slowTransportDoesNotHoldAdmissionOrCleanupLockAndCommitsOnlyItsOwnSnapshot() {
    val dir = Files.createTempDirectory("incoming-slow-send").toFile()
    val pool = java.util.concurrent.Executors.newFixedThreadPool(2)
    val sending = java.util.concurrent.CountDownLatch(1)
    val release = java.util.concurrent.CountDownLatch(1)
    val seconds = java.util.concurrent.TimeUnit.SECONDS
    try {
      val ctx = contextFor(dir)
      val workspace = FileIncoming.tmpWorkspace(ctx)
      val first = File(workspace, "one.pdf").apply { writeText("one") }
      val next = File(workspace, "two.pdf").apply { writeText("two") }
      val journal = File(workspace, ".pending-notify.ndjson")
      assertTrue(FileIncoming.enqueuePending(ctx, first.absolutePath, FileIncoming.ORIGIN_EXTERNAL))
      val ledgers = listOf(journal to false)
      val delivery = pool.submit<Boolean> {
        FileIncoming.flushLedgers(ledgers) { path, _, _ ->
          assertEquals(first.absolutePath, path)
          sending.countDown()
          release.await(10, seconds)
        }
      }
      assertTrue(sending.await(5, seconds))
      val other = pool.submit<Boolean> {
        assertFalse(FileIncoming.flushLedgers(ledgers) { _, _, _ -> error("duplicate sender") })
        FileIncoming.cleanupTmp(ctx)
        assertTrue(first.isFile && next.isFile)
        FileIncoming.enqueuePending(ctx, next.absolutePath, FileIncoming.ORIGIN_EXTERNAL)
      }
      assertTrue(other.get(5, seconds))
      release.countDown()
      assertFalse(delivery.get(5, seconds))
      assertEquals(listOf(FileIncoming.ORIGIN_EXTERNAL to next.absolutePath), FileIncoming.readPending(journal))
      FileIncoming.cleanupTmp(ctx)
      assertFalse(first.exists())
      assertTrue(next.isFile)
      assertTrue(FileIncoming.flushLedgers(ledgers) { path, _, _ -> path == next.absolutePath })
      assertTrue(FileIncoming.readPending(journal)!!.isEmpty())
    } finally {
      release.countDown()
      pool.shutdownNow()
      dir.deleteRecursively()
    }
  }

  @Test fun unavailableOrMalformedLedgerNeverLosesAnUnadmittedAttachment() {
    val dir = Files.createTempDirectory("incoming-unsent").toFile()
    try {
      val ctx = contextFor(dir)
      val workspace = FileIncoming.tmpWorkspace(ctx)
      val journal = File(workspace, ".pending-notify.ndjson")
      val target = File(workspace, "report.txt").apply { writeText("only copy") }
      journal.writeText("camera\t\n")
      assertFalse(FileIncoming.enqueuePending(ctx, target.absolutePath, FileIncoming.ORIGIN_EXTERNAL))
      assertEquals("camera\t\n", journal.readText())
      assertTrue(journal.delete() && journal.mkdir())
      assertFalse(FileIncoming.enqueuePending(ctx, target.absolutePath, FileIncoming.ORIGIN_EXTERNAL))
      val kept = FileIncoming.retainUnqueued(target)
      assertTrue(journal.delete())
      FileIncoming.cleanupTmp(contextFor(dir))
      assertEquals("only copy", kept.readText())
    } finally { dir.deleteRecursively() }
  }

  @Test fun simultaneousPublicationNeverOverwritesOtherBytesAndFailedCopyCleansOnlyItsTemp() {
    val dir = Files.createTempDirectory("incoming-same-name").toFile()
    val workers = java.util.concurrent.Executors.newFixedThreadPool(2)
    try {
      val barrier = java.util.concurrent.CyclicBarrier(2)
      val futures = listOf("external", "overlay").map { value ->
        workers.submit<File> {
          val stream = object : java.io.ByteArrayInputStream(value.toByteArray()) {
            override fun read(buf: ByteArray, off: Int, len: Int): Int {
              val count = super.read(buf, off, len)
              if (count == -1) barrier.await(5, java.util.concurrent.TimeUnit.SECONDS)
              return count
            }
          }
          FileIncoming.stageIncoming(dir, "shared.bin", stream)
        }
      }
      val files = futures.map { it.get(10, java.util.concurrent.TimeUnit.SECONDS) }
      assertEquals(2, files.distinct().size)
      assertEquals(listOf("external", "overlay"), files.map { it.readText() })
      assertTrue(runCatching {
        FileIncoming.stageIncoming(dir, "shared.bin", "third".byteInputStream(), maxBytes = 2)
      }.isFailure)
      assertEquals(files.toSet(), dir.listFiles()!!.toSet())
      assertEquals(listOf("external", "overlay"), files.map { it.readText() })
    } finally {
      workers.shutdownNow()
      dir.deleteRecursively()
    }
  }

  @Test fun multibyteNamesNeverSplitASurrogateOrExceedPrivateWorkspaceLimit() {
    val nonBmp = String(Character.toChars(0x20000))
    val safe = FileIncoming.sanitizeName("a" + nonBmp.repeat(120) + ".jpg")
    assertEquals(safe, safe.encodeToByteArray().decodeToString(throwOnInvalidSequence = true))
    assertTrue(safe.toByteArray().size <= 207)
  }
}
