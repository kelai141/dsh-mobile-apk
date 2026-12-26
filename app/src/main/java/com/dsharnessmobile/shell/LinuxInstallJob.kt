package com.dsharnessmobile.shell

import android.content.Context
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.util.concurrent.Executors

/** A repeated offset or a restarted mirror must not extend the stall window. */
internal class LinuxInstallProgress(private val started: Long) {
  private var changed = started
  private var stage = ""
  private var highWater = 0L

  fun expired(now: Long, currentStage: String, bytes: Long): Boolean {
    if (stage != currentStage || bytes > highWater) {
      changed = now
      highWater = bytes
      stage = currentStage
    }
    // Verification and extraction legitimately run without byte updates.
    val limit = if (stage == "downloading") 5 * 60_000L else 25 * 60_000L
    return now - changed >= limit || now - started >= 6 * 60 * 60_000L
  }
}

/** Persists the manifest asset queue before downloading and resumes it when the engine service returns. */
internal object LinuxInstallJob {
  private class NodeStageRequired : Exception("The shared Node asset needs preparation")
  private class EngineUnavailable(cause: IOException? = null) : Exception("DSH engine is unavailable", cause)

  private const val NAME = "install-job.json"
  private val lock = Any()
  private val worker = Executors.newSingleThreadExecutor()
  private var running = false
  private var automaticScheduled = false

  fun enqueue(context: Context, raw: String): String = synchronized(lock) {
    val path = path(context)
    val old = read(path)
    if (running || LinuxAssetPrepare.stopping() || old?.optString("state") in listOf("queued", "paused", "installing")) {
      return@synchronized JSONObject().put("ok", false).put("code", "linux-install-busy").toString()
    }
    val job = runCatching { parse(raw) }.getOrElse {
      return@synchronized JSONObject().put("ok", false).put("code", "linux-install-invalid").toString()
    }
    AtomicFileReplace.writeText(path, job.toString())
    resumePending(context)
    JSONObject().put("ok", true).toString()
  }

  private fun parse(raw: String): JSONObject {
    require(raw.length <= 16_384)
    val input = JSONObject(raw)
    val runtimeId = input.getString("runtimeId")
    val version = input.getString("version")
    val assets = input.getJSONArray("assets")
    require(runtimeId.matches(Regex("[a-z0-9][a-z0-9-]{0,79}")))
    require(version.matches(Regex("[0-9][a-zA-Z0-9.+-]{0,79}")))
    require(assets.length() in 1..4)
    for (i in 0 until assets.length()) {
      val item = assets.getJSONObject(i)
      val kind = LinuxAssetIO.Kind.parse(item.getString("kind")) ?: error("Unrecognized asset kind")
      val spec = LinuxAssetIO.Spec(item.getString("url"), item.getString("sha256"), item.getLong("size"),
        kind, item.optString("source", "official"))
      require(LinuxAssetIO.specVerdict(spec) == null && LinuxAssetIO.urlVerdict(spec.url) == null)
    }
    return JSONObject().put("runtimeId", runtimeId).put("version", version).put("assets", assets)
      .put("sharedNodeReuse", input.optBoolean("sharedNodeReuse"))
      .put("index", 0).put("state", "queued")
  }

  fun scheduleAutomaticUpdate(context: Context) = synchronized(lock) {
    if (automaticScheduled || !path(context).parentFile!!.isDirectory) return@synchronized
    automaticScheduled = true
    val app = context.applicationContext
    worker.execute {
      runCatching {
        val deadline = UpdateCheckDeadline.after(60_000L, SystemClock::elapsedRealtime)
        repeat(12) {
          val status = statusFromEngine(app, "status", deadline = deadline)
          if (!status.optBoolean("installed") || !status.optBoolean("autoUpdate") || !status.optBoolean("enabled")) return@runCatching
          if (status.optBoolean("busy")) { Thread.sleep(1_000); return@repeat }
          if (!status.optBoolean("updateAvailable")) return@runCatching
          val runtimeId = status.optString("runtimeId")
          val manifest = statusFromEngine(app, "manifest", deadline = deadline).getJSONObject("manifest")
          val runtimes = manifest.getJSONArray("runtimes")
          val runtime = (0 until runtimes.length()).map(runtimes::getJSONObject)
            .firstOrNull { it.optString("id") == runtimeId } ?: return@runCatching
          val old = synchronized(lock) { read(path(app)) }
          if (old?.optString("state") == "failed" && old.optString("version") == manifest.optString("version")) return@runCatching
          val source = old?.optJSONArray("assets")?.optJSONObject(0)?.optString("source", "auto") ?: "auto"
          val assets = JSONArray()
          val entries = listOf(
            "plugin" to manifest.getJSONObject("plugins").getJSONObject("runtime"),
            "backend" to runtime.getJSONObject("backendAsset"),
            "rootfs" to runtime.getJSONObject("rootfsAsset"),
            "node" to runtime.getJSONObject("nodeAsset"),
          )
          for ((kind, asset) in entries) {
            if (kind == "rootfs" && runtime.optBoolean("rootfsCandidateHandoff")) asset.put("rootfsCandidate", true)
            assets.put(asset.put("kind", kind).put("source", source))
          }
          enqueue(app, JSONObject().put("version", manifest.getString("version"))
            .put("runtimeId", runtimeId).put("sharedNodeReuse", runtime.optBoolean("sharedNodeReuse"))
            .put("assets", assets).toString())
          return@runCatching
        }
      }.onFailure {
        if (it is EngineUnavailable) synchronized(lock) { automaticScheduled = false }
        android.util.Log.w("dsh-linux-install", "Automatic Linux update check failed", it)
      }
    }
  }

  fun status(context: Context): String = synchronized(lock) {
    val job = read(path(context)) ?: return@synchronized "{}"
    val progress = JSONObject(LinuxAssetPrepare.status())
    val assets = job.getJSONArray("assets")
    val index = job.getInt("index")
    val spec = assets.optJSONObject(index)
    val currentProgress = if (spec?.optString("sha256") == progress.optString("sha256")) progress else JSONObject()
    val totalBytes = (0 until assets.length()).sumOf { assets.getJSONObject(it).getLong("size") }
    val preparedBytes = (0 until index.coerceIn(0, assets.length())).sumOf { assets.getJSONObject(it).getLong("size") }
    val currentBytes = currentProgress.optLong("bytes").coerceIn(0L, spec?.optLong("size") ?: 0L)
    JSONObject().put("state", job.optString("state")).put("error", job.optString("error"))
      .put("runtimeId", job.optString("runtimeId")).put("version", job.optString("version"))
      .put("totalBytes", totalBytes).put("availableBytes", preparedBytes + currentBytes)
      .put("index", index + 1).put("total", assets.length()).put("kind", spec?.optString("kind"))
      .put("progress", currentProgress)
      .toString()
  }

  fun pause(context: Context): Boolean = synchronized(lock) {
    val path = path(context)
    val job = read(path) ?: return@synchronized false
    if (job.optString("state") != "queued") return@synchronized false
    if (!LinuxAssetPrepare.pause()) return@synchronized false
    save(path, job, "paused")
    true
  }

  fun retry(context: Context): Boolean = synchronized(lock) {
    val path = path(context)
    val job = read(path) ?: return@synchronized false
    if (LinuxAssetPrepare.stopping() || job.optString("state") !in listOf("paused", "failed")) return@synchronized false
    save(path, job, "queued")
    if (running) {
      // The worker waits for the current transfer to acknowledge the pause.
      return@synchronized true
    }
    resumePending(context)
    true
  }

  fun resumePending(context: Context): Unit = synchronized(lock) {
    if (running || !EngineEndpoint.confirmed) return@synchronized
    val app = context.applicationContext
    val path = path(app)
    val job = read(path) ?: return@synchronized
    if (job.optString("state") !in listOf("queued", "installing")) return@synchronized
    running = true
    worker.execute {
      var needsEngine = false
      try {
        perform(app, path, job)
      } catch (unavailable: EngineUnavailable) {
        // The next healthy probe resumes this persisted checkpoint.
        needsEngine = true
        android.util.Log.i("dsh-linux-install", "Waiting for the engine to resume Linux installation", unavailable)
      } catch (error: Exception) {
        synchronized(lock) { save(path, job, "failed", error.message ?: error.javaClass.simpleName) }
      } finally {
        synchronized(lock) {
          running = false
          LinuxDownloadNotification.show(null, 0, 0)
          if (!needsEngine) resumePending(app)
        }
      }
    }
  }

  private fun perform(app: Context, path: File, job: JSONObject) {
    val assets = job.getJSONArray("assets")
    val version = job.getString("version")
    val runtimeId = job.getString("runtimeId")
    val checkpoint = job.getInt("index").coerceIn(0, assets.length())
    if ((checkpoint == assets.length() || job.optString("state") == "installing") &&
      healthyInstall(statusFromEngine(app, "status"), version, runtimeId)) {
      synchronized(lock) { save(path, job, "done") }
      return
    }

    var index = checkpoint
    for (i in 0 until checkpoint) {
      val asset = assets.getJSONObject(i)
      val ready = if (asset.optBoolean("rootfsCandidate")) {
        LinuxAssetPrepare.hasCandidate(app.filesDir, job.optString("rootfsCandidate")).also {
          if (!it) job.remove("rootfsCandidate")
        }
      } else {
        LinuxAssetPrepare.hasStagedAsset(app.filesDir, asset.getString("sha256"), asset.getLong("size"))
      }
      if (!ready) index = minOf(index, i)
    }
    if (index != checkpoint) {
      synchronized(lock) {
        job.put("index", index)
        save(path, job, "queued")
      }
    }
    var deferredNode: Int? = null
    for (i in index until assets.length()) {
      val asset = assets.getJSONObject(i)
      val canReuse = i == assets.length() - 1 && asset.optString("kind") == "node" && job.optBoolean("sharedNodeReuse") && job.has("rootfsCandidate")
      val node = if (canReuse) statusFromEngine(app, "status").optJSONObject("runtime") else null
      if (node?.optBoolean("healthy") == true && node.optString("nodeAssetSha256") == asset.getString("sha256")) {
        deferredNode = i
        break
      }
      while (true) {
        if (synchronized(lock) { read(path)?.optString("state") == "paused" }) return
        val response = JSONObject(LinuxAssetPrepare.start(app.filesDir, asset.toString(), app.cacheDir))
        if (!response.optBoolean("ok")) error(response.optString("detail", response.optString("code")))
        val owner = response.getLong("attempt")
        val progress = LinuxInstallProgress(SystemClock.elapsedRealtime())
        var result: JSONObject
        while (true) {
          Thread.sleep(300)
          result = JSONObject(LinuxAssetPrepare.status())
          check(result.getLong("attempt") == owner) { "Linux transfer changed" }
          if (result.optString("phase") != "running") break
          if (progress.expired(SystemClock.elapsedRealtime(), result.optString("stage"), result.optLong("bytes"))) {
            if (!LinuxAssetPrepare.cancelTimedOut(owner)) continue
            synchronized(lock) {
              if (read(path)?.optString("state") != "paused") {
                save(path, job, "failed", "Linux asset preparation timed out. Retry to resume.")
              }
            }
            return
          }
        }
        when (result.optString("phase")) {
          "ok" -> {
            check(result.optString("sha256") == asset.getString("sha256")) { "Prepared asset changed" }
            if (asset.optBoolean("rootfsCandidate")) {
              val candidate = response.getString("rootfsCandidate")
              check(result.getString("rootfsCandidate") == candidate) { "Prepared rootfs candidate changed" }
              job.put("rootfsCandidate", candidate)
            }
            break
          }
          "paused" -> continue
          else -> error(result.optString("detail", "Linux download failed"))
        }
      }
      synchronized(lock) {
        job.put("index", i + 1)
        save(path, job, "queued")
      }
    }
    synchronized(lock) { save(path, job, "installing") }
    LinuxDownloadNotification.show("installing", 0, 0)
    if (!healthyInstall(statusFromEngine(app, "status"), version, runtimeId)) {
      val install = JSONObject().put("confirmed", true).put("runtimeId", runtimeId).put("expectedVersion", version)
      if (job.has("rootfsCandidate")) install.put("rootfsCandidate", job.getString("rootfsCandidate"))
      try {
        check(healthyInstall(statusFromEngine(app, "install", install), version, runtimeId)) {
          "Linux did not activate a healthy runtime for the selected release"
        }
      } catch (miss: NodeStageRequired) {
        if (deferredNode == null) throw miss
        synchronized(lock) {
          job.put("sharedNodeReuse", false).put("index", deferredNode)
          save(path, job, "queued")
        }
        return
      }
    }
    synchronized(lock) { save(path, job, "done") }
  }

  internal fun healthyInstall(status: JSONObject, version: String, runtimeId: String): Boolean {
    val runtime = status.optJSONObject("runtime") ?: return false
    return status.optBoolean("installed") && status.optBoolean("enabled") && status.optBoolean("injectionActivated") &&
      status.optString("version") == version && status.optString("runtimeId") == runtimeId &&
      runtime.optBoolean("healthy") && runtime.optString("version") == version && runtime.optString("runtimeId") == runtimeId
  }

  private fun statusFromEngine(
    app: Context, action: String, payload: JSONObject? = null,
    deadline: UpdateCheckDeadline = UpdateCheckDeadline.after(
      if (action == "install") 25 * 60_000L else 60_000L, SystemClock::elapsedRealtime,
    ),
  ): JSONObject {
    val login = EngineAuth.LoginRetry()
    repeat(20) {
      try {
        deadline.remainingMs()
      } catch (error: IOException) {
        throw EngineUnavailable(error)
      }
      if (!EngineEndpoint.confirmed || (EngineAuth.cookie(app) ?: EngineAuth.refresh(app)) == null) {
        Thread.sleep(500)
        return@repeat
      }
      val connection = URL(EngineEndpoint.url + "/api/android/linux-environment/" + action)
        .openConnection(Proxy.NO_PROXY) as HttpURLConnection
      connection.instanceFollowRedirects = false
      try {
        EngineAuth.attach(app, connection)
        connection.connectTimeout = deadline.timeoutMs(3_000)
        connection.readTimeout = deadline.timeoutMs(if (action == "install") 25 * 60_000 else 30_000)
        if (payload != null) {
          connection.requestMethod = "POST"
          connection.doOutput = true
          connection.setRequestProperty("Content-Type", "application/json")
          connection.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
        }
        val code = connection.responseCode
        if (code in 200..299) return JSONObject(readReply(connection.inputStream, deadline))
        val detail = connection.errorStream?.let { readReply(it, deadline) }.orEmpty()
        if (code == 409 && runCatching { JSONObject(detail).optString("reason") }.getOrNull() == "linux-node-stage-required") {
          throw NodeStageRequired()
        }
        if (code == 401) {
          if (!login.refreshIfRejected(code) { EngineAuth.handleUnauthorized(app) }) throw EngineUnavailable()
          return@repeat
        }
        if (code != 503) error(detail.ifEmpty { "Linux installation returned HTTP $code" })
      } catch (error: IOException) {
        throw EngineUnavailable(error)
      } finally {
        connection.disconnect()
      }
      Thread.sleep(500)
    }
    throw EngineUnavailable()
  }

  private fun readReply(stream: java.io.InputStream, deadline: UpdateCheckDeadline): String =
    stream.bufferedReader().use { reader ->
      val buffer = CharArray(8192)
      buildString {
        while (true) {
          deadline.remainingMs()
          val count = reader.read(buffer)
          if (count < 0) break
          append(buffer, 0, count)
        }
        deadline.remainingMs()
      }
    }

  private fun path(context: Context) = File(File(context.filesDir, LinuxAssetIO.ENV_DIR), NAME)
  private fun read(path: File): JSONObject? = runCatching { JSONObject(path.readText()) }.getOrNull()
  private fun save(path: File, job: JSONObject, state: String, error: String = "") {
    AtomicFileReplace.writeText(path, job.put("state", state).put("error", error).toString())
  }
}
