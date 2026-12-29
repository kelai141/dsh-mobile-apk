package com.dsharnessmobile.shell

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for streaming DSML tool-call suppression in [RepairModelClient].
 *
 * `DsmlStreamFilter` previously stripped only individual `<|DSML|...>` tags and emitted all
 * text inside `<|DSML|invoke>` / `<|DSML|parameter>` blocks directly to `onTextDelta`, leaking
 * tool file paths, edited file contents, and JSON arguments into the live assistant chat bubble.
 */
class RepairModelDsmlStreamFilterTest {

  private fun connection(port: Int) = RepairModelConnection(
    provider = "probe",
    providerLabel = "Probe",
    modelLabel = "probe-model",
    model = "probe-model",
    baseUrl = "http://127.0.0.1:" + port,
    api = "openai-completions",
    key = "sk-test",
  )

  @Test
  fun streamingDsmlToolCallHidesParameterBodiesWhilePreservingProseAndCalls() {
    val chunks = listOf(
      "我会先查看诊断。\n< | DS",
      "ML | invoke name=\"read\" >\n",
      "< | DSML | parameter name=\"path\" string=\"true\">files/diagnostics/error.log",
      "</ | DSML | parameter>\n",
      "< | DSML | parameter name=\"offset\" string=\"false\">12</ | DSML | parameter>\n",
      "</ | DSML | invoke>",
      "\n读取中。",
    )
    val body = buildChatSse(chunks)
    val server = SingleResponseServer(body)
    try {
      val streamed = StringBuilder()
      val result = RepairModelClient().complete(
        connection(server.port),
        JSONArray().put(JSONObject().put("role", "user").put("content", "检查日志")),
        JSONArray(),
        null,
        object : RepairStreamListener {
          override fun onTextDelta(delta: String) {
            streamed.append(delta)
          }
        },
      )
      server.assertNoError()
      val visibleStream = streamed.toString()
      assertTrue("正常前导说明必须保留（实际=$visibleStream）", visibleStream.contains("我会先查看诊断。"))
      assertTrue("正常后续说明必须保留（实际=$visibleStream）", visibleStream.contains("读取中。"))
      assertFalse("DSML parameter 路径不得泄漏到流式正文（实际=$visibleStream）", visibleStream.contains("error.log"))
      assertFalse("DSML parameter 数值不得泄漏到流式正文（实际=$visibleStream）", visibleStream.contains("12"))
      assertFalse("DSML 标签不得泄漏到流式正文（实际=$visibleStream）", visibleStream.contains("DSML"))

      val calls = result.getJSONArray("tool_calls")
      assertEquals("底层 DSML 工具调用仍必须完整解析", 1, calls.length())
      assertEquals("read", calls.getJSONObject(0).getJSONObject("function").getString("name"))
      val args = JSONObject(calls.getJSONObject(0).getJSONObject("function").getString("arguments"))
      assertEquals("files/diagnostics/error.log", args.getString("path"))
      assertEquals(12L, args.getLong("offset"))
    } finally {
      server.close()
    }
  }

  @Test
  fun streamingDsmlParameterContainingAngleBracketsNeverLeaksIntoChat() {
    val chunks = listOf(
      "<|DSML|invoke name=\"write\">",
      "<|DSML|parameter name=\"path\" string=\"true\">files/home/script.js</|DSML|parameter>",
      "<|DSML|parameter name=\"content\" string=\"true\">if (a < b && c > d) { return \"secret-body\"; }</|DS",
      "ML|parameter>< / | DSML | invoke >",
    )
    val body = buildChatSse(chunks)
    val server = SingleResponseServer(body)
    try {
      val streamed = StringBuilder()
      val result = RepairModelClient().complete(
        connection(server.port),
        JSONArray().put(JSONObject().put("role", "user").put("content", "写文件")),
        JSONArray(),
        null,
        object : RepairStreamListener {
          override fun onTextDelta(delta: String) {
            streamed.append(delta)
          }
        },
      )
      server.assertNoError()
      assertEquals("纯 DSML 工具回合不得向流式聊天冒泡任何参数内容", "", streamed.toString())
      assertEquals(1, result.getJSONArray("tool_calls").length())
      val args = JSONObject(result.getJSONArray("tool_calls").getJSONObject(0).getJSONObject("function").getString("arguments"))
      assertEquals("files/home/script.js", args.getString("path"))
      assertTrue(args.getString("content").contains("secret-body"))
    } finally {
      server.close()
    }
  }

  @Test
  fun literalDsmlOpenersInStringParametersNeverSwallowFollowingProse() {
    for (name in listOf("invoke", "parameter")) {
      val literal = "example: <|DSML|$name> private text"
      val chunks = listOf(
        "before<|DSML|invoke name=\"write\"><|DSML|parameter name=\"content\" string=\"true\">",
        literal.take(13), literal.drop(13), "</|DS", "ML|parameter></|DSML|invoke>after",
      )
      SingleResponseServer(buildChatSse(chunks)).use { server ->
        val streamed = StringBuilder()
        val result = RepairModelClient().complete(
          connection(server.port),
          JSONArray().put(JSONObject().put("role", "user").put("content", "写文件")),
          JSONArray(),
          null,
          object : RepairStreamListener {
            override fun onTextDelta(delta: String) { streamed.append(delta) }
          },
        )
        server.assertNoError()
        assertEquals(name, "beforeafter", streamed.toString())
        val call = result.getJSONArray("tool_calls").getJSONObject(0).getJSONObject("function")
        assertEquals(name, literal, JSONObject(call.getString("arguments")).getString("content"))
      }
    }
  }

  @Test
  fun ordinaryAngleBracketsInProseAreNotSwallowed() {
    val chunks = listOf("比较结果：a <", " b 且 c > d。")
    val body = buildChatSse(chunks)
    val server = SingleResponseServer(body)
    try {
      val streamed = StringBuilder()
      RepairModelClient().complete(
        connection(server.port),
        JSONArray().put(JSONObject().put("role", "user").put("content", "说明")),
        JSONArray(),
        null,
        object : RepairStreamListener {
          override fun onTextDelta(delta: String) {
            streamed.append(delta)
          }
        },
      )
      server.assertNoError()
      assertEquals("普通正文里的小于号与大于号必须完整输出", "比较结果：a < b 且 c > d。", streamed.toString())
    } finally {
      server.close()
    }
  }

  private fun buildChatSse(chunks: List<String>): ByteArray {
    val sb = StringBuilder()
    for (chunk in chunks) {
      val payload = JSONObject().put(
        "choices",
        JSONArray().put(JSONObject().put("delta", JSONObject().put("content", chunk))),
      )
      sb.append("data: ").append(payload).append("\n\n")
    }
    val done = JSONObject().put(
      "choices",
      JSONArray().put(JSONObject().put("delta", JSONObject()).put("finish_reason", "stop")),
    )
    sb.append("data: ").append(done).append("\n\n")
    sb.append("data: [DONE]\n\n")
    return sb.toString().toByteArray(StandardCharsets.UTF_8)
  }

  private class SingleResponseServer(private val body: ByteArray) : Closeable {
    private val server = ServerSocket()
    private val failure = AtomicReference<Throwable?>()
    private val thread: Thread
    val port: Int

    init {
      server.reuseAddress = true
      server.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0))
      port = server.localPort
      thread = Thread {
        try {
          server.accept().use { socket ->
            drainRequest(socket.getInputStream())
            val out = socket.getOutputStream()
            out.write(
              ("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n" +
                "Content-Length: " + body.size + "\r\nConnection: close\r\n\r\n")
                .toByteArray(StandardCharsets.UTF_8),
            )
            out.write(body)
            out.flush()
          }
        } catch (t: Throwable) {
          if (!server.isClosed) failure.compareAndSet(null, t)
        }
      }.apply { isDaemon = true; start() }
    }

    fun assertNoError() {
      failure.get()?.let { throw AssertionError("loopback server failed", it) }
    }

    override fun close() {
      server.close()
      thread.join(1_000)
    }

    private fun drainRequest(input: InputStream) {
      val out = ByteArrayOutputStream()
      val buffer = ByteArray(4096)
      var headerEnd = -1
      var contentLength = 0
      while (true) {
        val n = input.read(buffer)
        if (n < 0) break
        out.write(buffer, 0, n)
        if (headerEnd < 0) {
          val text = out.toByteArray().toString(StandardCharsets.ISO_8859_1)
          headerEnd = text.indexOf("\r\n\r\n")
          if (headerEnd >= 0) {
            contentLength = Regex("(?i)content-length:\\s*(\\d+)")
              .find(text.substring(0, headerEnd))?.groupValues?.get(1)?.toIntOrNull() ?: 0
          }
        }
        if (headerEnd >= 0 && out.size() >= headerEnd + 4 + contentLength) break
      }
    }
  }
}
