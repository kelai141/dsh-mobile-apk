package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LogEventBufferTest {
  @Test fun aSlowSinkOnlySchedulesOneDrainAndPreservesRecentOrder() {
    val queue = LogEventBuffer(maxChars = 30, maxEvents = 3, batchChars = 4)
    assertTrue(queue.offer(0, "a", "begin"))
    val lines = mutableListOf<String>()
    queue.drain {
      if (lines.isEmpty()) {
        repeat(10_000) { index -> assertFalse(queue.offer(1, "a", index.toString())) }
        assertFalse(queue.offer(2, "a", "finished"))
      }
      lines.add(it)
    }
    val text = lines.joinToString("")
    assertTrue(text.contains("skipped 9998 events"))
    assertEquals(listOf("begin", "9998", "9999", "finished"),
      text.lineSequence().filter { it.contains(" a: ") }.map { it.substringAfter(" a: ") }.toList())
    assertTrue(queue.offer(3, "a", "next"))
  }

  @Test fun characterBudgetIsIndependentAndOversizeEventsAreNeverCutMidValue() {
    val queue = LogEventBuffer(maxChars = 8, maxEvents = 100)
    assertTrue(queue.offer(0, "a", "123"))
    assertFalse(queue.offer(0, "a", "4567"))
    assertFalse(queue.offer(0, "a", "too-long-to-queue"))
    val result = StringBuilder()
    queue.drain { result.append(it) }
    assertTrue(result.contains("skipped 2 events"))
    assertFalse(result.contains("a: 123"))
    assertTrue(result.contains("a: 4567"))
    assertFalse(result.contains("too-"))
  }
}
