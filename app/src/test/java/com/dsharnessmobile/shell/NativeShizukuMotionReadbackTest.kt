package com.dsharnessmobile.shell

import com.dsharnessmobile.shell.nativecontrol.NativeShizukuMotion
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.TimeUnit

/**
 * Regression tests for NativeShizukuMotion.launchApp / runningDisplays parsing of
 * ActivityTaskSupervisor boundaries and `Display: mDisplayId=<n>` headers.
 */
class NativeShizukuMotionReadbackTest {
  private val now = 1_000L

  private class Reply(val exitCode: Int, val output: String)

  private inner class FakeEnvironment(
    private val replies: List<Reply>,
  ) : NativeShizukuMotion.Environment {
    private var cursor = 0
    override fun uid(): Int = 2_000
    override fun canExecute(path: String): Boolean = true
    override fun now(): Long = now
    override fun start(argv: List<String>): Process {
      val reply = replies.getOrNull(cursor++) ?: Reply(0, "")
      return StubProcess(reply.exitCode, reply.output)
    }
  }

  private class StubProcess(private val code: Int, private val output: String) : Process() {
    override fun getOutputStream(): OutputStream = ByteArrayOutputStream()
    override fun getInputStream(): InputStream = ByteArrayInputStream(output.toByteArray())
    override fun getErrorStream(): InputStream = ByteArrayInputStream(ByteArray(0))
    override fun waitFor(): Int = code
    override fun waitFor(timeout: Long, unit: TimeUnit): Boolean = true
    override fun exitValue(): Int = code
    override fun destroy() {}
    override fun isAlive(): Boolean = false
    override fun destroyForcibly(): Process = this
  }

  @Test
  fun launchAppDoesNotBleedVirtualDisplayIntoDisplayZeroViaActivityTaskSupervisor() {
    val pkg = "com.example.virtualonly"
    val resolve = Reply(0, "  $pkg/.MainActivity\n")
    val start = Reply(0, "Starting: Intent { cmp=$pkg/.MainActivity }\n")
    val dump = """
      Display #12 (activities from top to bottom):
          topResumedActivity=ActivityRecord{48089135 u0 $pkg/.MainActivity t9703}
      Display #0 (activities from top to bottom):
          topResumedActivity=ActivityRecord{83496618 u0 com.dsharnessmobile.shell/.MainActivity t9701}
      ActivityTaskSupervisor state:
        Display: mDisplayId=0 (organized)
            * ActivityRecord{83496618 u0 com.dsharnessmobile.shell/.MainActivity t9701}
        Display: mDisplayId=12
            * ActivityRecord{48089135 u0 $pkg/.MainActivity t9703}
    """.trimIndent()

    assertEquals(setOf(12), NativeShizukuMotion.runningDisplays(pkg, dump))
    val outcome = NativeShizukuMotion.execute(
      FakeEnvironment(listOf(resolve, start, Reply(0, dump))),
      "launchApp",
      JSONObject().put("pkg", pkg),
      now + 4_000L,
    )
    assertFalse("App running only on display 12 must not confirm display 0", outcome.ok)
    assertEquals("launch-wrong-display", outcome.code)
    assertEquals("unknown", outcome.executed)
  }

  @Test
  fun runningDisplaysResetsAtActivityTaskSupervisorWithoutDisplayHeader() {
    val pkg = "com.example.app"
    val dump = """
      Display #0 (activities from top to bottom):
          topResumedActivity=ActivityRecord{1 u0 com.other/.Main t1}
      ActivityTaskSupervisor state:
          * ActivityRecord{2 u0 $pkg/.MainActivity t2}
    """.trimIndent()
    assertTrue(NativeShizukuMotion.runningDisplays(pkg, dump).isEmpty())
  }

  @Test
  fun runningDisplaysAcceptsDisplayZeroUnderSupervisorHeader() {
    val pkg = "com.example.app"
    val dump = """
      ActivityTaskSupervisor state:
        Display: mDisplayId=0 (organized)
          * ActivityRecord{2 u0 $pkg/.MainActivity t2}
    """.trimIndent()
    assertEquals(setOf(0), NativeShizukuMotion.runningDisplays(pkg, dump))
  }
}
