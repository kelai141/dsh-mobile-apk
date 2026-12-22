package com.dsharnessmobile.shell

/**
 * Route fixed at capture admission. Persist this value with both the pending Activity result and
 * the file-handoff ledger; neither a filename nor a delayed JS receipt identifies its owner.
 * Null session means the welcome composer requested a new draft, never the next visible session.
 */
internal data class CameraCaptureRoute(val requestId: String, val sessionId: String?) {
  init {
    require(REQUEST.matches(requestId))
    require(sessionId == null || SESSION.matches(sessionId))
  }
  val code: String get() = PREFIX + requestId + ":" + (sessionId ?: "")

  companion object {
    const val PREFIX = "camera-route:"
    private val REQUEST = Regex("[A-Za-z0-9_-]{8,100}")
    private val SESSION = Regex("session-[0-9a-f]{8}-[A-Za-z0-9_-]{1,160}")
    fun parse(code: String): CameraCaptureRoute? {
      if (!code.startsWith(PREFIX)) return null
      val fields = code.removePrefix(PREFIX).split(':', limit = 2)
      if (fields.size != 2) return null
      return runCatching { CameraCaptureRoute(fields[0], fields[1].ifEmpty { null }) }.getOrNull()
    }
  }
}
