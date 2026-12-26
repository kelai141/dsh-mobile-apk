package com.dsharnessmobile.shell

import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for [MuxClient] socket lifecycle and WebSocket frame-length bounds.
 *
 * 1. `connectAndServe` previously never closed `Socket` on handshake failure or stream error,
 *    leaking open TCP FDs across every reconnect attempt and racing with `close()`.
 * 2. `frameLoop` parsed 64-bit payload length into signed `Long` and only checked `len > MAX_FRAME`:
 *    a frame with MSB set (negative signed Long) bypassed the cap and passed `len.toInt()` to
 *    `ByteArray(...)` (causing `OutOfMemoryError` for `0x8000_0000_7FFF_FFFF` or
 *    `NegativeArraySizeException` for `0xFFFF_FFFF_FFFF_FFFF`).
 */
class MuxClientLifecycleAndFrameTest {

  @Test
  fun handshakeFailureClosesClientSocketImmediatelyInsteadOfLeakingDuringBackoff() {
    val server = ServerSocket()
    server.reuseAddress = true
    server.bind(InetSocketAddress(InetAddress.getByName("localhost"), 0))
    val clientClosed = CountDownLatch(1)
    val peerReadResult = AtomicInteger(Int.MIN_VALUE)
    val serverError = AtomicReference<Throwable?>()
    val serverThread = Thread {
      try {
        val peer = server.accept()
        peer.use { socket ->
          socket.soTimeout = 1_500
          val input = socket.getInputStream()
          // Drain HTTP upgrade request headers up to \r\n\r\n.
          val req = ByteArrayOutputStream()
          while (req.size() < 8192) {
            val b = input.read()
            if (b < 0) break
            req.write(b)
            val bytes = req.toByteArray()
            val n = bytes.size
            if (n >= 4 &&
              bytes[n - 4] == '\r'.code.toByte() &&
              bytes[n - 3] == '\n'.code.toByte() &&
              bytes[n - 2] == '\r'.code.toByte() &&
              bytes[n - 1] == '\n'.code.toByte()
            ) {
              break
            }
          }
          val out = socket.getOutputStream()
          out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
          out.flush()
          // Wait for the client to close its socket during the 2s reconnect backoff window.
          // Before the fix, connectAndServe threw without closing the socket so this timed out.
          peerReadResult.set(input.read())
          clientClosed.countDown()
        }
      } catch (t: Throwable) {
        serverError.set(t)
        clientClosed.countDown()
      }
    }.apply { isDaemon = true; start() }

    val client = MuxClient("localhost", server.localPort, "/api/remote.mux", {})
    try {
      assertTrue("服务端应在退避窗口内观测到客户端关闭连接", clientClosed.await(3, TimeUnit.SECONDS))
      val err = serverError.get()
      assertTrue(
        "服务端读 EOF 时不应超时或报错（实际异常=${err?.javaClass?.simpleName}: ${err?.message}）",
        err == null,
      )
      assertEquals("握手失败后客户端必须立即关闭 socket（服务端读到 EOF）", -1, peerReadResult.get())
    } finally {
      client.close()
      server.close()
      serverThread.join(1_000)
    }
  }

  @Test
  fun negativeSigned64BitFrameLengthIsRejectedWithoutAllocatingOrOverflowing() {
    val live = MuxClient("localhost", 0, "/api/remote.mux", {})
    try {
      // Case A: MSB set, lower 31 bits = Int.MAX_VALUE (0x8000_0000_7FFF_FFFF < 0, toInt() == 2 GiB).
      // Previously bypassed `len > MAX_FRAME` and crashed with OutOfMemoryError.
      val oomTrigger = frameHeader64(Long.MIN_VALUE or 0x7FFF_FFFFL)
      val errA = runFrameLoop(live, oomTrigger)
      assertNotNull("MSB 置位的 64 位长度必须被拒绝", errA)
      assertFalse("不得尝试分配 2 GiB 触发 OOM", errA is OutOfMemoryError)
      assertTrue("应报告 frame too big（实际=${errA?.message}）", errA?.message.orEmpty().contains("frame too big"))

      // Case B: All-ones 64-bit length (-1L). Previously bypassed `len > MAX_FRAME` and threw NegativeArraySizeException.
      val negTrigger = frameHeader64(-1L)
      val errB = runFrameLoop(live, negTrigger)
      assertNotNull("负 64 位长度必须被拒绝", errB)
      assertFalse("不得穿透到 NegativeArraySizeException", errB is NegativeArraySizeException)
      assertTrue("应报告 frame too big（实际=${errB?.message}）", errB?.message.orEmpty().contains("frame too big"))
    } finally {
      live.close()
    }
  }

  @Test
  fun normalTextFrameStillDeliversPayloadInFrameLoop() {
    val received = AtomicReference<String>()
    val live = MuxClient("localhost", 0, "/api/remote.mux", { received.set(it) })
    try {
      val body = "{\"type\":\"ready\"}".toByteArray(StandardCharsets.UTF_8)
      val wire = ByteArrayOutputStream().apply {
        write(0x81) // FIN + text opcode
        write(body.size)
        write(body)
      }.toByteArray()
      val err = runFrameLoop(live, wire)
      assertEquals("正常文本帧应回调 onFrame", "{\"type\":\"ready\"}", received.get())
      assertEquals("读完后按 EOF 退出", "eof", err?.message)
    } finally {
      live.close()
    }
  }

  private fun frameHeader64(length: Long): ByteArray {
    val out = ByteArrayOutputStream()
    out.write(0x81) // FIN + text
    out.write(127)  // 64-bit extended payload length, unmasked
    for (shift in 56 downTo 0 step 8) {
      out.write(((length ushr shift) and 0xFFL).toInt())
    }
    return out.toByteArray()
  }

  private fun runFrameLoop(client: MuxClient, wire: ByteArray): Throwable? = try {
    client.frameLoop(BufferedInputStream(ByteArrayInputStream(wire)), ByteArrayOutputStream())
    null
  } catch (t: Throwable) {
    t
  }
}
