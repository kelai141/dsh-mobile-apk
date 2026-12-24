package com.dsharnessmobile.shell.nativecontrol

import android.content.Context
import android.net.LocalServerSocket
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.Process
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 本应用私有的 Unix socket 传输。它不选通道、不推断权限，不持有控制状态。
 * 宿主完成 Rust 初始化后启动。
 */
internal class NativeControlSocketServer(
  context: Context,
  private val handler: Handler,
  private val socketName: String = "control-v1.sock",
) : AutoCloseable {
  interface Handler {
    fun handle(request: JSONObject, cancellation: Cancellation): JSONObject
  }

  class Cancellation internal constructor() {
    private val cancelled = AtomicBoolean(false)
    @Volatile private var disconnected: (() -> Boolean)? = null
    fun isCancelled(): Boolean {
      if (!cancelled.get() && disconnected?.invoke() == true) cancel()
      return cancelled.get()
    }
    internal fun observePeer(probe: () -> Boolean) { disconnected = probe }
    internal fun cancel(): Boolean = cancelled.compareAndSet(false, true)
  }

  private val app = context.applicationContext
  private val appUid = Process.myUid()
  private val stopped = AtomicBoolean(false)
  private val started = AtomicBoolean(false)
  private val active = ConcurrentHashMap<LocalSocket, Cancellation>()
  private val workers = ThreadPoolExecutor(
    2, 2, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(4),
    { runnable -> Thread(runnable, "native-control-rpc").apply { isDaemon = true } },
    ThreadPoolExecutor.AbortPolicy(),
  )
  private val timer = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread(runnable, "native-control-deadline").apply { isDaemon = true }
  }
  private var boundSocket: LocalSocket? = null
  private var server: LocalServerSocket? = null
  private var socketFile: File? = null
  private var socketInode: Long? = null

  /** 返回应用私有路径，供宿主写入同 UID 可读的端点文件。 */
  fun start(): File {
    check(started.compareAndSet(false, true)) { "native-server-already-started" }
    check(!stopped.get()) { "native-server-closed" }
    return try { bind() } catch (failure: Throwable) {
      close()
      throw failure
    }
  }

  private fun bind(): File {
    require(socketName.matches(Regex("[a-z0-9-]{1,32}\\.sock"))) { "invalid-socket-name" }
    val parent = app.filesDir.canonicalFile
    val directory = File(parent, ".native-control")
    if (!directory.exists() && !directory.mkdir()) throw IOException("native-directory-create-failed")
    val info = Os.lstat(directory.absolutePath)
    if (!OsConstants.S_ISDIR(info.st_mode) || info.st_uid != appUid || directory.canonicalFile != directory.absoluteFile) {
      throw IOException("native-directory-invalid")
    }
    Os.chmod(directory.absolutePath, 448) // 0700，目录仅供应用 UID 使用。
    val file = File(directory, socketName)
    if (file.absolutePath.toByteArray(Charsets.UTF_8).size >= 104) throw IOException("native-socket-path-too-long")
    if (file.exists() || java.nio.file.Files.isSymbolicLink(file.toPath())) {
      val old = Os.lstat(file.absolutePath)
      if (!OsConstants.S_ISSOCK(old.st_mode) || old.st_uid != appUid) throw IOException("native-socket-path-invalid")
      val refused = LocalSocket().use { probe ->
        try {
          probe.connect(LocalSocketAddress(file.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM))
          false
        } catch (failure: IOException) {
          // LocalSocket's Android implementations can report only strerror(), with no errno cause.
          val errno = (failure.cause as? ErrnoException)?.errno
          if (errno == OsConstants.ECONNREFUSED || (errno == null &&
              failure.message in setOf("Connection refused", "ECONNREFUSED", "connect failed: ECONNREFUSED (Connection refused)"))) true
          else throw failure
        }
      }
      if (!refused) throw IOException("native-server-already-running")
      val current = Os.lstat(file.absolutePath)
      if (!OsConstants.S_ISSOCK(current.st_mode) || current.st_uid != appUid ||
        current.st_ino != old.st_ino || current.st_dev != old.st_dev) throw IOException("native-socket-changed-during-probe")
      if (!file.delete()) throw IOException("native-stale-socket-remove-failed")
    }
    val binding = LocalSocket()
    try {
      binding.bind(LocalSocketAddress(file.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM))
      socketFile = file
      socketInode = Os.lstat(file.absolutePath).st_ino
      Os.chmod(file.absolutePath, 384) // 0600；仍须在 accept 后核对真实 peer UID。
      val listener = LocalServerSocket(binding.fileDescriptor)
      boundSocket = binding
      server = listener
      Thread({ acceptLoop(listener) }, "native-control-accept").apply { isDaemon = true; start() }
      return file
    } catch (failure: Throwable) {
      runCatching { binding.close() }
      throw failure
    }
  }

  private fun acceptLoop(listener: LocalServerSocket) {
    while (!stopped.get()) {
      val connection = try { listener.accept() } catch (_: IOException) { break }
      val trusted = runCatching { connection.peerCredentials.uid == appUid }.getOrDefault(false)
      if (!trusted) {
        runCatching { connection.close() }
        continue
      }
      val cancellation = Cancellation()
      active[connection] = cancellation
      try {
        workers.execute { serve(connection, cancellation) }
      } catch (_: RejectedExecutionException) {
        active.remove(connection)
        runCatching { connection.close() }
      }
    }
  }

  private fun serve(socket: LocalSocket, cancellation: Cancellation) {
    var callId: String? = null
    var handlerEntered = false
    var deadline: java.util.concurrent.ScheduledFuture<*>? = null
    try {
      socket.soTimeout = 5000
      if (stopped.get() || cancellation.isCancelled()) return
      val request = NativeControlFrames.readRequest(socket.inputStream)
      // A managed CUA client sends exactly one frame and keeps the duplex socket open for
      // its response. Abort closes the peer immediately, even if the exact callId cancel RPC
      // arrives before prepare. A zero-time poll at existing admission/dispatch checks
      // observes EOF/HUP without a blocking monitor thread or consuming any input.
      if (request.optString("method") == "cuaPrepareVirtual" ||
        request.optString("method") == "execute" && request.has("cuaReader"))
        cancellation.observePeer { managedPeerGone(socket.fileDescriptor) }
      callId = (request.opt("callId") as? String)
      val timeout = request.optInt("timeoutMs", 15_000)
      deadline = timer.schedule({
        // 此连接可能是 status 或重复 execute；只有实际取得 prepare 的宿主能按 ID 取消。
        cancellation.cancel()
        runCatching { socket.close() }
      }, timeout.toLong(), TimeUnit.MILLISECONDS)
      if (stopped.get() || cancellation.isCancelled()) return
      handlerEntered = true
      val response = handler.handle(request, cancellation)
      if (callId != null && !response.has("callId")) response.put("callId", callId)
      if (!cancellation.isCancelled()) NativeControlFrames.writeResponse(socket.outputStream, response)
    } catch (failure: NativeControlFrames.WireException) {
      cancellation.cancel()
      runCatching { NativeControlFrames.writeResponse(socket.outputStream, rejection(failure.code, handlerEntered, callId)) }
    } catch (_: IOException) {
      cancellation.cancel()
    } catch (_: Exception) {
      cancellation.cancel()
      runCatching { NativeControlFrames.writeResponse(socket.outputStream, rejection("native-request-failed", handlerEntered, callId)) }
    } finally {
      deadline?.cancel(false)
      active.remove(socket)
      runCatching { socket.close() }
    }
  }

  private fun rejection(code: String, uncertain: Boolean = false, callId: String? = null): JSONObject = JSONObject()
    .put("protocolVersion", NativeControlFrames.PROTOCOL_VERSION)
    .put("ok", false).put("code", code).put("executed", if (uncertain) "unknown" else "no")
    .put("screenId", JSONObject.NULL)
    .also { if (callId != null) it.put("callId", callId) }

  override fun close() {
    if (!stopped.compareAndSet(false, true)) return
    active.forEach { (socket, state) ->
      state.cancel()
      runCatching { socket.close() }
    }
    runCatching { server?.close() }
    runCatching { boundSocket?.close() }
    workers.shutdownNow()
    timer.shutdownNow()
    val file = socketFile ?: return
    runCatching {
      val current = Os.lstat(file.absolutePath)
      if (OsConstants.S_ISSOCK(current.st_mode) && current.st_uid == appUid && current.st_ino == socketInode) file.delete()
    }
  }
}

/** Once the single managed request frame is consumed, more input or EOF is invalid. */
internal fun managedPeerGone(fd: java.io.FileDescriptor?): Boolean {
  if (fd == null || !fd.valid()) return true
  return runCatching {
    val poll = android.system.StructPollfd().apply {
      this.fd = fd
      events = (OsConstants.POLLIN or OsConstants.POLLHUP or OsConstants.POLLERR).toShort()
    }
    Os.poll(arrayOf(poll), 0) > 0 && poll.revents.toInt() != 0
  }.getOrDefault(true)
}
