package com.dsharnessmobile.shell

import android.Manifest
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import android.webkit.WebView
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.io.OutputStream
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.StandardOpenOption
import java.util.Base64
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/** Separate from session ZIP exports. No path or URL can be submitted for native reads. */
internal class AttachmentDownloads(private val context: Context) {
  private val worker = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
  private val transfer = AttachmentTransfer(::open)
  private var timeout: ScheduledFuture<*>? = null
  private var busy = false
  private var installedOrigin: String? = null

  fun install(view: WebView, origin: String, trusted: (String) -> Boolean) {
    if (installedOrigin == origin || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    try {
      if (installedOrigin != null) {
        WebViewCompat.removeWebMessageListener(view, "dshAttachmentDownload")
        installedOrigin = null
        reset()
      }
      listen(view, origin, trusted)
      installedOrigin = origin
    } catch (e: RuntimeException) {
      // A defective WebView must not prevent the entire engine page loading.
      Log.w("AttachmentDownloads", "Listener unavailable: " + e.javaClass.simpleName)
    }
  }

  private fun listen(view: WebView, origin: String, trusted: (String) -> Boolean) {
    WebViewCompat.addWebMessageListener(view, "dshAttachmentDownload", setOf(origin)) { _, message, source, main, reply ->
      if (!main || installedOrigin != origin || !trusted(source.toString()) || worker.isShutdown ||
          message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
      val raw = message.data ?: return@addWebMessageListener
      if (busy || raw.length > AttachmentTransfer.MAX_MESSAGE) return@addWebMessageListener
      busy = true
      timeout?.cancel(false)
      worker.execute {
        val receipt = try {
          transfer.receive(raw)
        } catch (e: Exception) {
          Log.w("AttachmentDownloads", "Rejected transfer: " + e.javaClass.simpleName)
          null
        }
        view.post {
          if (worker.isShutdown) return@post
          busy = false
          if (receipt != null && installedOrigin == origin && trusted(source.toString())) reply.postMessage(receipt)
        }
      }
      timeout = worker.schedule({ rollback() }, 35, TimeUnit.SECONDS)
    }
  }

  private fun rollback() {
    try { transfer.reset() } catch (e: Exception) {
      Log.w("AttachmentDownloads", "Rollback failed: " + e.javaClass.simpleName)
    }
  }

  fun reset() {
    timeout?.cancel(false)
    if (!worker.isShutdown) worker.execute { rollback() }
  }

  fun close() {
    reset()
    worker.shutdown()
  }

  private fun open(name: String, mime: String): AttachmentTransfer.Destination {
    if (Build.VERSION.SDK_INT < 29) return legacy(name, mime)
    val resolver = context.contentResolver
    val values = ContentValues().apply {
      put(MediaStore.Downloads.DISPLAY_NAME, name)
      put(MediaStore.Downloads.MIME_TYPE, mime)
      put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
      put(MediaStore.Downloads.IS_PENDING, 1)
    }
    val uri = checkNotNull(resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values))
    try {
      val output = checkNotNull(resolver.openOutputStream(uri))
      return AttachmentTransfer.Destination(output, publish = {
        values.clear()
        values.put(MediaStore.Downloads.IS_PENDING, 0)
        check(resolver.update(uri, values, null, null) == 1)
      }, discard = { resolver.delete(uri, null, null) })
    } catch (e: Exception) {
      resolver.delete(uri, null, null)
      throw e
    }
  }

  @Suppress("DEPRECATION")
  private fun legacy(name: String, mime: String): AttachmentTransfer.Destination {
    check(context.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED)
    val directory = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
    check(directory.isDirectory || directory.mkdirs())
    return AttachmentTransfer.stage(directory, name) { file ->
      try {
        MediaScannerConnection.scanFile(context, arrayOf(file.absolutePath), arrayOf(mime), null)
      } catch (e: RuntimeException) {
        // Publication already succeeded; retrying would create another copy.
        Log.w("AttachmentDownloads", "Media scan unavailable: " + e.javaClass.simpleName)
      }
    }
  }
}

/** All calls serialized on one IO worker. A new document or idle expiry aborts the partial file. */
internal class AttachmentTransfer(private val create: (String, String) -> Destination) {
  class Destination(val stream: OutputStream, val publish: () -> Unit, val discard: () -> Unit)
  private class Active(val id: String, val destination: Destination, var remaining: Long, var next: Int = 1)
  private var active: Active? = null

  companion object {
    const val MAX_MESSAGE = 66_048
    private const val MAX_BYTES = 200L * 1024 * 1024
    private val mimeType = Regex("[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+")
    private val forbidden = Regex("""[\\/:*?"<>|\p{Cc}\p{Cf}]""")
    private val transferId = Regex("[0-9a-f]{32}")

    // Same-directory staging follows DownloadSaver. Without REPLACE_EXISTING or
    // ATOMIC_MOVE, a preexisting destination must not be replaced by the provider.
    fun stage(directory: File, name: String, scan: (File) -> Unit): Destination {
      val temp = File(directory, ".dsh-" + java.util.UUID.randomUUID() + ".part").toPath()
      val output = Files.newOutputStream(temp, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)
      return Destination(output, publish = {
        val base = name.substringBeforeLast('.')
        for (number in 0..999) {
          val file = File(directory, if (number == 0) name else "$base ($number)" + name.removePrefix(base))
          try {
            Files.move(temp, file.toPath())
          } catch (_: FileAlreadyExistsException) { continue }
          scan(file)
          return@Destination
        }
        error("No free Download filename")
      }, discard = { Files.deleteIfExists(temp) })
    }

    fun filename(name: String): String {
      val clean = name.replace(forbidden, "_").trim { it == '.' || it.isWhitespace() }
      if (clean.isBlank()) return "attachment"
      if (clean.toByteArray().size <= 220) return clean
      val suffix = clean.substringAfterLast('.', "").takeIf { it.length in 1..16 }?.let { ".$it" } ?: ""
      return clean.take(54).trimEnd { it.isHighSurrogate() } + suffix
    }
  }

  fun reset() {
    val destination = active?.destination ?: return
    active = null
    try { destination.stream.close() } finally { destination.discard() }
  }

  fun receive(raw: String): String {
    require(raw.length <= MAX_MESSAGE)
    val message = JSONObject(raw)
    val id = message.getString("id")
    require(transferId.matches(id))
    val seq = message.getInt("seq")
    val op = message.getString("op")
    val key = "$id:$seq"
    val current = active
    if (current != null && current.id != id) return "$key:error"
    try {
      when (op) {
        "begin" -> {
          require(seq == 0 && current == null)
          val size = message.getLong("size")
          require(size in 0..MAX_BYTES)
          val name = filename(message.getString("name"))
          val mime = message.optString("mime").substringBefore(';').trim()
            .takeIf { it.length <= 127 && mimeType.matches(it) } ?: "application/octet-stream"
          active = Active(id, create(name, mime), size)
        }
        "write" -> {
          require(current != null && current.next == seq)
          val bytes = Base64.getDecoder().decode(message.getString("data"))
          require(bytes.size in 1..49_152 && bytes.size <= current.remaining)
          current.destination.stream.write(bytes)
          current.remaining -= bytes.size
          current.next++
        }
        "finish" -> {
          require(current != null && current.next == seq && current.remaining == 0L)
          current.destination.stream.close()
          current.destination.publish()
          active = null
        }
        "abort" -> reset()
        else -> error("Unknown attachment operation")
      }
      return "$key:ok"
    } catch (e: Exception) {
      reset()
      return "$key:error"
    }
  }
}
