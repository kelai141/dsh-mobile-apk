package com.dsharnessmobile.shell.nativecontrol

import org.json.JSONObject

/** Discovery is not authorization. The actual gate still checks Rust, the display and the lease. */
internal data class CuaRuntimeStatus(val enabled: Boolean, val connectorReady: Boolean, val revision: String) {
  fun admits(value: String?) = enabled && connectorReady && value != null && revision == value
  fun response() = JSONObject().put("protocolVersion", 1).put("ok", true).put("executed", "no")
    .put("screenId", JSONObject.NULL).put("code", "cua-status").put("enabled", enabled)
    .put("connectorReady", connectorReady).put("revision", revision)
}
