package com.dsharnessmobile.shell

import java.io.File
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class RepairChatArchiveTest {
  @get:Rule
  val tmp = TemporaryFolder()

  @Test
  fun importedArchiveRestoresToolHistoryAndVisibleEvents() {
    val filesDir = tmp.newFolder("files")
    val zip = tmp.newFile("repair-chat.zip")
    val history = JSONArray()
      .put(JSONObject().put("role", "system").put("content", "system"))
      .put(JSONObject().put("role", "user").put("content", "fix it"))
      .put(JSONObject().put("role", "assistant").put("content", "reading")
        .put("tool_calls", JSONArray().put(JSONObject().put("id", "call-1")
          .put("type", "function")
          .put("function", JSONObject().put("name", "read").put("arguments", "{}")))))
      .put(JSONObject().put("role", "tool").put("tool_call_id", "call-1").put("content", "diag"))
    val events = JSONArray()
      .put(JSONObject().put("type", "tool").put("name", "read").put("summary", "读取 engine.log"))
      .put(JSONObject().put("type", "assistant").put("text", "reading"))
    writeZip(zip, history, events)

    val imported = RepairChatArchive.importFile(filesDir, zip)

    assertEquals(1, imported)
    val refs = RepairConversationStore.list(filesDir)
    assertEquals(1, refs.size)
    val session = RepairConversationStore.load(filesDir, refs.single().id)!!
    assertEquals(4, session.history.length())
    assertEquals("call-1", session.history.getJSONObject(2)
      .getJSONArray("tool_calls").getJSONObject(0).getString("id"))
    assertEquals("tool", session.history.getJSONObject(3).getString("role"))
    assertEquals(2, session.events.length())
    assertEquals("读取 engine.log", session.events.getJSONObject(0).getString("summary"))
  }

  @Test
  fun archiveWithoutSessionsIsRejectedInsteadOfCreatingAnEmptyChat() {
    val filesDir = tmp.newFolder("files-empty")
    val zip = tmp.newFile("empty.zip")
    ZipOutputStream(zip.outputStream()).use { out ->
      out.putNextEntry(ZipEntry("manifest.json"))
      out.write("{}".toByteArray())
      out.closeEntry()
    }

    val error = runCatching { RepairChatArchive.importFile(filesDir, zip) }.exceptionOrNull()
    assertTrue(error is IllegalArgumentException)
    assertTrue(RepairConversationStore.list(filesDir).isEmpty())
  }

  private fun writeZip(target: File, history: JSONArray, events: JSONArray) {
    val session = JSONObject()
      .put("id", "11111111-1111-1111-1111-111111111111")
      .put("title", "测速插件启动失败")
      .put("history", history)
      .put("events", events)
    ZipOutputStream(target.outputStream()).use { out ->
      out.putNextEntry(ZipEntry("manifest.json"))
      out.write("{\"schema\":1}".toByteArray())
      out.closeEntry()
      out.putNextEntry(ZipEntry("sessions/session-11111111-1111-1111-1111-111111111111.json"))
      out.write(session.toString().toByteArray())
      out.closeEntry()
    }
  }
}
