package com.dsharnessmobile.shell

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream

/**
 * Portable repair-chat archive. Sessions stay private to the app; this object only
 * copies the durable JSON to a zip that the user can keep, forward, or import after
 * a reinstall. No runtime or engine is required.
 */
internal object RepairChatArchive {
  const val SHARED_DIR = "repair-assistant"
  const val CACHE_DIR = "repair-share"
  const val SCHEMA = 1
  internal const val MAX_ARCHIVE_BYTES = 32L * 1024L * 1024L
  internal const val MAX_ENTRY_BYTES = 4L * 1024L * 1024L
  internal const val MAX_SESSIONS = 100

  internal data class ExportResult(val file: File, val shared: Boolean, val sessions: Int)

  /**
   * Exports all readable repair conversations. The preferred destination is the
   * shared Documents/dshdata/repair-assistant so it survives uninstall; when that
   * tree is not writable the cache copy is still shareable.
   */
  fun export(context: Context, filesDir: File, dshDataDir: File): ExportResult? {
    val refs = RepairConversationStore.list(filesDir)
    if (refs.isEmpty()) return null
    val sessions = refs.mapNotNull { RepairConversationStore.load(filesDir, it.id) }
    if (sessions.isEmpty()) return null
    val name = "repair-chat-" + SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date()) + ".zip"
    val sharedDir = File(dshDataDir, SHARED_DIR)
    val shared = runCatching {
      if (!sharedDir.isDirectory && !sharedDir.mkdirs()) return@runCatching false
      if (!sharedDir.isDirectory) return@runCatching false
      File(sharedDir, ".nomedia").takeIf { !it.exists() }?.writeText("")
      writeZip(File(sharedDir, name), sessions)
      true
    }.getOrDefault(false)
    if (shared) return ExportResult(File(sharedDir, name), shared = true, sessions = sessions.size)

    val cacheDir = File(context.cacheDir, CACHE_DIR).apply { mkdirs() }
    if (!cacheDir.isDirectory) return null
    return runCatching {
      writeZip(File(cacheDir, name), sessions)
      ExportResult(File(cacheDir, name), shared = false, sessions = sessions.size)
    }.getOrNull()
  }

  /** Imports a picked zip; returns the number of sessions created. */
  fun importFile(filesDir: File, file: File): Int {
    if (!file.isFile || file.length() <= 0L || file.length() > MAX_ARCHIVE_BYTES) {
      throw IllegalArgumentException("archive size is not acceptable")
    }
    var imported = 0
    ZipFile(file).use { zip ->
      val entries = zip.entries().asSequence()
        .filter { !it.isDirectory && it.name.startsWith("sessions/") && it.name.endsWith(".json") }
        .take(MAX_SESSIONS + 1)
        .toList()
      if (entries.size > MAX_SESSIONS) throw IllegalArgumentException("too many sessions")
      for (entry in entries) {
        if (entry.size > MAX_ENTRY_BYTES) throw IllegalArgumentException("session entry is too large")
        val text = zip.getInputStream(entry).use { input ->
          val output = java.io.ByteArrayOutputStream()
          val buffer = ByteArray(32 * 1024)
          var total = 0L
          while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            total += read
            if (total > MAX_ENTRY_BYTES) throw IllegalArgumentException("session entry is too large")
            output.write(buffer, 0, read)
          }
          output.toString(Charsets.UTF_8.name())
        }
        val root = runCatching { JSONObject(text) }.getOrNull() ?: continue
        val history = root.optJSONArray("history") ?: JSONArray()
        val events = root.optJSONArray("events") ?: JSONArray()
        val title = root.optString("title").trim().take(120).ifBlank { "导入的修复会话" }
        val session = RepairConversation(
          id = UUID.randomUUID().toString(),
          title = title,
          history = JSONArray(history.toString()),
          events = JSONArray(events.toString()),
          modelIdentity = root.optString("modelIdentity").takeIf { it.isNotBlank() },
          reasoningEffort = root.optString("reasoningEffort").takeIf { it.isNotBlank() },
        )
        RepairConversationStore.save(filesDir, session)
        imported++
      }
    }
    if (imported == 0) throw IllegalArgumentException("archive contains no repair sessions")
    return imported
  }

  /** Copies a SAF stream into the cache and imports it. */
  fun importUri(context: Context, filesDir: File, uri: Uri): Int {
    val temp = File(context.cacheDir, CACHE_DIR).apply { mkdirs() }
      .let { File(it, "import-" + UUID.randomUUID() + ".zip") }
    try {
      context.contentResolver.openInputStream(uri)?.use { input ->
        FileOutputStream(temp).use { output ->
          val buffer = ByteArray(64 * 1024)
          var total = 0L
          while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            total += read
            if (total > MAX_ARCHIVE_BYTES) throw IllegalArgumentException("archive is too large")
            output.write(buffer, 0, read)
          }
        }
      } ?: throw IllegalArgumentException("cannot open archive")
      return importFile(filesDir, temp)
    } finally {
      temp.delete()
    }
  }

  /** Returns the newest shared archive, if one is still present. */
  fun latestShared(dshDataDir: File): File? =
    File(dshDataDir, SHARED_DIR).listFiles { file -> file.isFile && file.name.endsWith(".zip") }
      .orEmpty()
      .maxByOrNull { it.lastModified() }

  /**
   * Imports the newest shared archive exactly once for a fresh installation. A
   * marker prevents re-importing the same file after the user deletes sessions.
   */
  fun autoImport(context: Context, filesDir: File, dshDataDir: File, allowExisting: Boolean = false): Int {
    if (!allowExisting && RepairConversationStore.list(filesDir).isNotEmpty()) return 0
    val latest = latestShared(dshDataDir) ?: return 0
    val marker = latest.name + ":" + latest.length() + ":" + latest.lastModified()
    val prefs = context.getSharedPreferences("repair-archive", Context.MODE_PRIVATE)
    if (prefs.getString("imported", null) == marker) return 0
    val imported = runCatching { importFile(filesDir, latest) }.getOrDefault(0)
    if (imported > 0) prefs.edit().putString("imported", marker).apply()
    return imported
  }

  /** Opens the system share sheet for a normal forward to any installed app. */
  fun share(context: Context, file: File): Boolean = runCatching {
    val uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", file)
    val intent = Intent(Intent.ACTION_SEND).apply {
      type = "application/zip"
      putExtra(Intent.EXTRA_STREAM, uri)
      clipData = android.content.ClipData.newUri(context.contentResolver, file.name, uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    val chooser = Intent.createChooser(intent, UiText.t(context, "转发聊天记录", "Share repair chat"))
    if (context !is android.app.Activity) chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    context.startActivity(chooser)
    true
  }.getOrDefault(false)

  private fun writeZip(target: File, sessions: List<RepairConversation>) {
    val temp = File(target.parentFile, target.name + ".tmp")
    try {
      ZipOutputStream(FileOutputStream(temp).buffered()).use { zip ->
        val manifest = JSONObject()
          .put("schema", SCHEMA)
          .put("exportedAt", System.currentTimeMillis())
          .put("app", BuildConfig.VERSION_NAME)
          .put("count", sessions.size)
        zip.putNextEntry(ZipEntry("manifest.json"))
        zip.write(manifest.toString().toByteArray(Charsets.UTF_8))
        zip.closeEntry()
        for (session in sessions) {
          val body = JSONObject()
            .put("id", session.id)
            .put("title", session.title)
            .put("history", JSONArray(session.history.toString()))
            .put("events", JSONArray(session.events.toString()))
          session.modelIdentity?.let { body.put("modelIdentity", it) }
          session.reasoningEffort?.let { body.put("reasoningEffort", it) }
          zip.putNextEntry(ZipEntry("sessions/session-" + session.id + ".json"))
          zip.write(body.toString().toByteArray(Charsets.UTF_8))
          zip.closeEntry()
        }
      }
      if (!temp.renameTo(target)) {
        target.delete()
        if (!temp.renameTo(target)) throw java.io.IOException("cannot publish archive")
      }
    } finally {
      if (temp.exists()) temp.delete()
    }
  }
}
