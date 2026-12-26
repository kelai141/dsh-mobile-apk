package com.dsharnessmobile.shell

import java.text.SimpleDateFormat
import java.util.ArrayDeque
import java.util.Date
import java.util.Locale

/** One scheduled drain, including while the filesystem is slow. Independent boot evidence bypasses this queue. */
internal class LogEventBuffer(
  private val maxChars: Int = 512 * 1024,
  private val maxEvents: Int = 1024,
  private val batchChars: Int = 32 * 1024,
) {
  private data class Event(val time: Long, val tag: String, val text: String) {
    val chars get() = tag.length + text.length
  }

  private val queue = ArrayDeque<Event>()
  private var scheduled = false
  private var dropped = 0L
  private var chars = 0

  init { require(maxChars > 0 && maxEvents > 0 && batchChars > 0) }

  /** True if this producer owns scheduling the single drain. */
  @Synchronized fun offer(time: Long, tag: String, message: String): Boolean {
    if (message.length > maxChars - tag.length) {
      // Do not trim in the middle of a credential before redaction.
      dropped++
    } else {
      val event = Event(time, tag, message)
      while (queue.size >= maxEvents || chars > maxChars - event.chars) {
        chars -= queue.removeFirst().chars
        dropped++
      }
      queue.addLast(event)
      chars += event.chars
    }
    if (scheduled) return false
    scheduled = true
    return true
  }

  fun drain(write: (String) -> Unit) {
    val format = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US)
    while (true) {
      val batch = ArrayList<Event>()
      val lost = synchronized(this) {
        if (queue.isEmpty() && dropped == 0L) {
          scheduled = false
          return
        }
        var size = 0
        while (queue.isNotEmpty() && size < batchChars && batch.size < 128) {
          val event = queue.removeFirst()
          chars -= event.chars
          size += event.chars
          batch.add(event)
        }
        dropped.also { dropped = 0L }
      }
      write(buildString {
        if (lost > 0) append("dsh-log: skipped ").append(lost).append(" events (queue limit)\n")
        for (event in batch) {
          append(format.format(Date(event.time))).append(' ').append(event.tag).append(": ").append(event.text).append('\n')
        }
      })
    }
  }
}
