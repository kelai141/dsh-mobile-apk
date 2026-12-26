package com.dsharnessmobile.shell

import java.io.ByteArrayOutputStream
import java.util.Base64
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AttachmentTransferTest {
  private val id = "a".repeat(32)
  private val stream = ByteArrayOutputStream()
  private var published = false
  private var discarded = false
  private var failCommit = false
  private var created = 0
  private val transfer = AttachmentTransfer { name, mime ->
    assertEquals("原图.jpg", name)
    assertEquals("image/jpeg", mime)
    created++
    AttachmentTransfer.Destination(stream, {
      check(!failCommit)
      published = true
    }, { discarded = true })
  }

  private fun send(op: String, seq: Int, size: Long = 0, bytes: ByteArray = byteArrayOf(), key: String = id): String =
    transfer.receive(JSONObject().put("id", key).put("seq", seq).put("op", op).put("size", size)
      .put("data", Base64.getEncoder().encodeToString(bytes))
      .put("name", "原图.jpg").put("mime", "image/jpeg; charset=binary").toString())

  @Test fun originalBytesArePublishedOnlyAfterFinish() {
    val first = ByteArray(49_152) { it.toByte() }
    val last = byteArrayOf(0, -1, 71)
    assertEquals("$id:0:ok", send("begin", 0, (first.size + last.size).toLong()))
    assertEquals("$id:1:ok", send("write", 1, bytes = first))
    assertTrue(send("begin", 0, key = "b".repeat(32)).endsWith(":error"))
    assertEquals("$id:2:ok", send("write", 2, bytes = last))
    assertFalse(published)
    assertEquals("$id:3:ok", send("finish", 3))
    assertArrayEquals(first + last, stream.toByteArray())
    assertTrue(published)
    assertFalse(discarded)
    assertEquals(1, created)
  }

  @Test fun emptyAndFailedPublish() {
    send("begin", 0)
    failCommit = true
    assertEquals("$id:1:error", send("finish", 1))
    assertTrue(discarded)
    assertFalse(published)
    failCommit = false
    send("begin", 0)
    assertEquals("$id:1:ok", send("finish", 1))
  }

  @Test fun rejectsInvalidSizeBeforeOpening() {
    for (size in listOf(-1L, 209715201L)) assertTrue(send("begin", 0, size).endsWith(":error"))
    assertEquals(0, created)
  }

  @Test fun shortExcessReorderedAndAbortedTransfersDiscard() {
    for (op in listOf("finish", "write", "reorder", "abort", "navigation")) {
      discarded = false
      send("begin", 0, 1)
      when (op) {
        "navigation" -> transfer.reset()
        "reorder" -> assertTrue(send("write", 2, bytes = byteArrayOf(1)).endsWith(":error"))
        "abort" -> send("abort", 1)
        else -> assertTrue(send(op, 1, bytes = byteArrayOf(1, 2)).endsWith(":error"))
      }
      assertTrue(discarded)
      assertFalse(published)
    }
  }

  @Test fun legacyStagingDoesNotExposePartialFilesOrOverwrite() {
    val dir = java.nio.file.Files.createTempDirectory("attachment").toFile()
    try {
      val original = dir.resolve("原图.jpg").apply { writeText("old") }
      val next = dir.resolve("原图 (1).jpg")
      val pending = AttachmentTransfer.stage(dir, original.name) { assertEquals(next, it) }
      pending.stream.use { it.write(byteArrayOf(1, 2)) }
      assertFalse(next.exists())
      // Android/Linux hides dotfiles. Windows File.isHidden reads a DOS flag.
      val part = dir.listFiles()!!.single { it.name.endsWith(".part") }
      assertTrue(part.name.startsWith(".dsh-"))
      assertArrayEquals(byteArrayOf(1, 2), part.readBytes())
      pending.publish()
      assertFalse(part.exists())
      assertEquals("old", original.readText())
      assertArrayEquals(byteArrayOf(1, 2), next.readBytes())
      val cancelled = AttachmentTransfer.stage(dir, original.name) { fail() }
      cancelled.stream.close()
      cancelled.discard()
      assertEquals(2, dir.listFiles()!!.size)
    } finally { dir.deleteRecursively() }
  }

  @Test fun namesNeverChooseDirectory() {
    assertEquals("attachment", AttachmentTransfer.filename(".."))
    assertEquals("_etc_passwd", AttachmentTransfer.filename("../etc\\passwd"))
    assertTrue(AttachmentTransfer.filename("猫".repeat(300) + ".png").endsWith(".png"))
    assertTrue(AttachmentTransfer.filename("猫".repeat(300) + ".png").toByteArray().size <= 220)
  }
}
