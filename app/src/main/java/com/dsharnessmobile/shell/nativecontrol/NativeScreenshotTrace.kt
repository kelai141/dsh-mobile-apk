package com.dsharnessmobile.shell.nativecontrol

import android.os.Build
import android.os.Trace
import com.dsharnessmobile.shell.BuildConfig
import java.util.concurrent.atomic.AtomicInteger

/** Debug-only Perfetto spans. No identifiers, coordinates, or image bytes are exported. */
internal object NativeScreenshotTrace {
  private val nextCookie = AtomicInteger()

  fun begin(label: String): Span? {
    if (!BuildConfig.DEBUG || Build.VERSION.SDK_INT < 29 || !Trace.isEnabled()) return null
    val cookie = nextCookie.incrementAndGet()
    Trace.beginAsyncSection(label, cookie)
    return Span(label, cookie)
  }

  class Span(private val label: String, private val cookie: Int) : AutoCloseable {
    override fun close() {
      if (Build.VERSION.SDK_INT >= 29) Trace.endAsyncSection(label, cookie)
    }
  }

  inline fun <T> measure(label: String, block: () -> T): T {
    val span = begin(label)
    return try { block() } finally { span?.close() }
  }
}
