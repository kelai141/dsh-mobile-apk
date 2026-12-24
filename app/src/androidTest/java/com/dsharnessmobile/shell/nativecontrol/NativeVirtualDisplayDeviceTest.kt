package com.dsharnessmobile.shell.nativecontrol

import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import com.dsharnessmobile.shell.ShizukuTransport
import com.dsharnessmobile.shell.VdisplayController
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.DataInputStream
import java.io.DataOutputStream

class NativeVirtualDisplayDeviceTest {
  @Test fun ownedAllocationIsPublishedAndRecreatedTargetRejectsOldPlan() {
    val args = InstrumentationRegistry.getArguments()
    assumeTrue("Only the dedicated, pre-authorized MuMu instance may create a display",
      args.getString("nativeTestEmulator") == "mumu" && args.getString("nativeTestShizuku") == "yes")
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    assertTrue("fixture requires an empty registry", VdisplayController.activeAliases().isEmpty())
    val deadline = SystemClock.elapsedRealtime() + 8_000
    while (true) {
      val bound = ShizukuTransport.ensureBound(context, requestPermission = false)
      if (bound.optBoolean("ok")) break
      assertTrue("Shizuku unavailable: $bound", SystemClock.elapsedRealtime() < deadline)
      SystemClock.sleep(250)
    }

    val a11y = NativeA11yExecution()
    val facts = NativePlatformFacts(context, a11y, { "virtual-only" })
    val alias = "virtual-1"
    val dimensions = JSONObject().put("width", 480).put("height", 640).put("densityDpi", 160)
    fun create() {
      val response = VdisplayController.create(context, dimensions)
      assertEquals(response.toString(), "vdisplay-active", response.getString("code"))
    }

    try {
      NativeControlHost.openIsolated(context, facts, a11y).use { host ->
        fun capabilities(): JSONObject = rpc(host, JSONObject().put("protocolVersion", 1)
          .put("method", "capabilities")).also { assertTrue(it.toString(), it.getBoolean("ok")) }

        assertNull(screen(capabilities(), alias))
        create()
        val first = capabilities()
        val before = requireNotNull(screen(first, alias)) { first.toString() }
        val allocation = facts.capture().getJSONObject("screens").getJSONObject(alias).getString("allocationId")
        assertTrue(before.toString(), before.getInt("displayId") > 0)
        assertEquals(480, before.getInt("width"))
        assertEquals(640, before.getInt("height"))
        assertFalse(before.has("allocationId"))
        assertEquals(before.getString("generation"), screen(capabilities(), alias)?.getString("generation"))

        val destroyed = VdisplayController.destroy(context, JSONObject().put("target", alias))
        assertEquals(destroyed.toString(), "ready", destroyed.getString("state"))
        assertTrue(VdisplayController.activeAliases().isEmpty())
        // No capabilities read while absent: a client need not witness the removal to reject its old generation.
        create()
        val second = capabilities()
        val after = requireNotNull(screen(second, alias)) { second.toString() }
        val nextAllocation = facts.capture().getJSONObject("screens").getJSONObject(alias).getString("allocationId")
        assertNotEquals(allocation, nextAllocation)
        assertEquals(before.getInt("width"), after.getInt("width"))
        assertEquals(before.getInt("height"), after.getInt("height"))
        assertNotEquals(before.getString("generation"), after.getString("generation"))

        val stale = rpc(host, JSONObject().put("protocolVersion", 1).put("method", "execute")
          .put("callId", "device-virtual-stale-${System.nanoTime()}").put("epoch", first.getString("epoch"))
          .put("operation", "click").put("screenId", alias).put("generation", before.getString("generation"))
          .put("args", JSONObject().put("x", 1).put("y", 1)))
        assertEquals(stale.toString(), "generation-mismatch", stale.getString("code"))
        assertEquals("no", stale.getString("executed"))

        VdisplayController.destroy(context, JSONObject().put("target", alias))
        assertNull(screen(capabilities(), alias))
        android.util.Log.i("dsh-native-device-test",
          "virtual display ${before.getInt("displayId")} -> ${after.getInt("displayId")}; " +
            "generation ${before.getString("generation")} -> ${after.getString("generation")}; ${stale.getString("code")}")
      }
    } finally {
      if (VdisplayController.activeAliases().isNotEmpty()) {
        VdisplayController.destroy(context, JSONObject().put("target", alias))
      }
    }
  }

  @Test fun managedSocketPeerLossIsARealNonblockingPoll() {
    val pair = android.os.ParcelFileDescriptor.createSocketPair()
    try {
      assertFalse("A connected, idle duplex peer is not aborted", managedPeerGone(pair[0].fileDescriptor))
      pair[1].close()
      assertTrue("Real OS poll detects peer closure before native mutation", managedPeerGone(pair[0].fileDescriptor))
    } finally {
      pair.forEach { runCatching { it.close() } }
    }
  }

  /** Isolated public API35 negative control: the old allocation omitted PRESENTATION.
   * No real screen, other app or system overlay is read or manipulated. */
  @Test fun oldManagedFlagsCannotHostPresentationOnApi35() {
    val instr = InstrumentationRegistry.getInstrumentation()
    assumeTrue("Dedicated API35 managed AVD only",
      InstrumentationRegistry.getArguments().getString("managedCuaTest") == "yes" && android.os.Build.VERSION.SDK_INT == 35)
    val ctx = instr.targetContext
    val dm = ctx.getSystemService(android.hardware.display.DisplayManager::class.java)
    val reader = android.media.ImageReader.newInstance(160,240,android.graphics.PixelFormat.RGBA_8888,2)
    val oldFlags = android.hardware.display.DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC or
      android.hardware.display.DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY or (1 shl 6) or (1 shl 8) or (1 shl 7)
    val control = checkNotNull(dm.createVirtualDisplay("DSH isolated presentation negative",160,240,160,reader.surface,oldFlags))
    try {
      val target = control.display
      assertTrue(target.displayId > 0)
      assertEquals(0,target.flags and android.view.Display.FLAG_PRESENTATION)
      var rejected = false
      instr.runOnMainSync {
        try {
          val panel = android.app.Presentation(ctx,target)
          panel.setContentView(android.widget.TextView(panel.context).apply { text="isolated negative control" })
          try { panel.show() } finally { runCatching { panel.dismiss() } }
        } catch (_: android.view.WindowManager.InvalidDisplayException) { rejected=true }
      }
      android.util.Log.i("dsh-native-device-test","negative presentation displayId=${target.displayId} rejected=$rejected")
      assertTrue("API35 must reject a public display without the presentation category",rejected)
    } finally { control.release();reader.close() }
  }

  @Test fun managedColdStartUsesRealOwnDisplayAllocationAndRejectsStaleLease() {
    val args = InstrumentationRegistry.getArguments()
    assumeTrue("Dedicated managed AVD only", args.getString("managedCuaTest") == "yes")
    val ctx = InstrumentationRegistry.getInstrumentation().targetContext
    assertTrue("Requires code93 managed APK", com.dsharnessmobile.shell.BuildConfig.PHONE_CONTROL_CUA)
    assertTrue("Fixture must start with no owned display", VdisplayController.activeAliases().isEmpty())
    val oldScope = com.dsharnessmobile.shell.ScreenScopePrefs.current(ctx).wire
    val wasEnabled = com.dsharnessmobile.shell.PhoneControlCua.enabled(ctx)
    val desired = args.getString("managedCuaChannel") ?: "a11y"
    // AndroidJUnitRunner may otherwise suppress the genuinely enabled
    // accessibility service when initializing its own UiAutomation.
    // This test never uses UiAutomation to read/control CUA or adopt grants.
    if (desired == "a11y") {
      InstrumentationRegistry.getInstrumentation().getUiAutomation(
        android.app.UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
    }
    try {
      com.dsharnessmobile.shell.PhoneControlCua.setScope(ctx, "virtual-only")
      com.dsharnessmobile.shell.PhoneControlCua.set(ctx, true)
      val end = SystemClock.elapsedRealtime() + 30_000
      while (!com.dsharnessmobile.shell.PhoneControlCua.status(ctx).connectorReady) {
        ShizukuTransport.ensureCuaAuthorizedConnection(ctx) { true }
        ShizukuTransport.observeBoundCua(ctx)
        assertTrue("No authorized connector reached ready in isolated fixture", SystemClock.elapsedRealtime() < end)
        SystemClock.sleep(300)
      }
      val a11y = NativeA11yExecution()
      val realFacts = NativePlatformFacts(ctx, a11y, { com.dsharnessmobile.shell.ScreenScopePrefs.current(ctx).wire })
      NativeControlHost.openIsolated(ctx, realFacts, NativeShizukuExecution(a11y)).use { host ->
        fun status() = rpc(host, JSONObject().put("protocolVersion",1).put("method","cuaStatus"))
        fun caps() = rpc(host, JSONObject().put("protocolVersion",1).put("method","capabilities"))
        fun prepare(revision: String) = rpc(host, JSONObject().put("protocolVersion",1).put("method","cuaPrepareVirtual").put("cuaRevision",revision))
        assertNull(screen(caps(),"virtual-1"))
        val revision = status().getString("revision")
        val first = prepare(revision)
        assertEquals(first.toString(), "cua-virtual-created", first.optString("code"))
        val slot = VdisplayController.nativeDisplayAllocations().single()
        assertTrue(slot.display.displayId > 0)
        assertTrue(slot.display.isValid)
        assertTrue("managed display must have the public presentation category",
          slot.display.flags and android.view.Display.FLAG_PRESENTATION != 0)
        android.util.Log.i("dsh-native-device-test",
          "managed displayId=${slot.display.displayId} flags=${slot.display.flags} private=${slot.display.flags and android.view.Display.FLAG_PRIVATE != 0}")
        val reused = prepare(status().getString("revision"))
        assertEquals(reused.toString(),"cua-virtual-reused",reused.optString("code"))
        assertEquals(slot.allocationId,VdisplayController.nativeDisplayAllocations().single().allocationId)
        var actual = caps()
        val checkEnd = SystemClock.elapsedRealtime() + 8_000
        while (true) {
          val ch = actual.getJSONObject("channels")
          val observed = ch.getJSONObject(if (desired == "shizuku") "shizuku" else "a11y")
            .optJSONObject("displayOperations")?.optJSONArray(slot.display.displayId.toString())
          if (observed != null && (0 until observed.length()).any { observed.getString(it) == "snapshot" }) break
          assertTrue("Actual virtual window not visible to requested connector: " + actual, SystemClock.elapsedRealtime() < checkEnd)
          ShizukuTransport.observeBoundCua(ctx)
          SystemClock.sleep(300)
          actual = caps()
        }
        val row = requireNotNull(screen(actual,"virtual-1"))
        val snapshot = rpc(host, JSONObject().put("protocolVersion",1).put("method","execute")
          .put("callId","managed-cold-" + System.nanoTime()).put("epoch",actual.getString("epoch"))
          .put("operation","snapshot").put("screenId","virtual-1").put("generation",row.getString("generation"))
          .put("expectedRevision",actual.getString("revision")).put("cuaRevision",status().getString("revision"))
          .put("cuaReader",if (desired == "shizuku") "shizuku" else "a11y")
          .put("args",JSONObject()))
        assertTrue(snapshot.toString(),snapshot.optBoolean("ok"))
        assertEquals("virtual-1",snapshot.getJSONObject("tree").getString("screenId"))
        assertEquals(slot.display.displayId,snapshot.getJSONObject("tree").getInt("displayId"))
        assertTrue("actual starter node was not rooted on the owned display",
          snapshot.getJSONObject("tree").toString().contains("DeepCode 虚拟屏") ||
            snapshot.getJSONObject("tree").toString().contains("DeepCode virtual screen"))
        VdisplayController.destroy(ctx, JSONObject().put("target","virtual-1"))
        assertNull(screen(caps(),"virtual-1"))
        assertTrue(prepare(status().getString("revision")).optBoolean("ok"))
        assertNotEquals(slot.allocationId,VdisplayController.nativeDisplayAllocations().single().allocationId)
        com.dsharnessmobile.shell.PhoneControlCua.set(ctx,false)
        assertFalse(prepare(revision).optBoolean("ok"))
        com.dsharnessmobile.shell.PhoneControlCua.setScope(ctx,"real-only")
        com.dsharnessmobile.shell.PhoneControlCua.set(ctx,true)
        assertFalse(prepare(status().getString("revision")).optBoolean("ok"))
      }
    } finally {
      if (VdisplayController.activeAliases().isNotEmpty()) VdisplayController.destroy(ctx,JSONObject().put("target","virtual-1"))
      com.dsharnessmobile.shell.PhoneControlCua.set(ctx,wasEnabled)
      com.dsharnessmobile.shell.PhoneControlCua.setScope(ctx,oldScope)
    }
  }

  private fun screen(capabilities: JSONObject, alias: String): JSONObject? {
    val screens = capabilities.getJSONArray("screens")
    return (0 until screens.length()).asSequence().map { screens.getJSONObject(it) }
      .firstOrNull { it.getString("screenId") == alias }
  }

  private fun rpc(host: NativeControlHost, request: JSONObject): JSONObject = LocalSocket().use { socket ->
    socket.connect(LocalSocketAddress(host.endpoint.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM))
    socket.soTimeout = 10_000
    val bytes = request.toString().toByteArray(Charsets.UTF_8)
    DataOutputStream(socket.outputStream).apply { writeInt(bytes.size); write(bytes); flush() }
    val input = DataInputStream(socket.inputStream)
    val length = input.readInt()
    assertTrue(length in 1..NativeControlFrames.MAX_RESPONSE_BYTES)
    val response = ByteArray(length)
    input.readFully(response)
    JSONObject(response.toString(Charsets.UTF_8))
  }
}
