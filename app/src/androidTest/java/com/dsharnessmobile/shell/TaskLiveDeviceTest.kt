package com.dsharnessmobile.shell

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import android.os.SystemClock
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** Isolated test profile with notifications already granted; never grants overlay/notification rights. */
@RunWith(AndroidJUnit4::class)
class TaskLiveDeviceTest {
  @Test fun confirmedChildExitRetiresOnlyItsRunningCardAfterTransientEndpointLoss() {
    val c = InstrumentationRegistry.getInstrumentation().targetContext
    val nm = c.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    assumeTrue("Use an isolated process with no real engine", EngineService.instance == null &&
      EngineEndpoint.notifyLaunch == null && !EngineService.userShutdown)
    assumeTrue(NotifyCenter.hasPermission(c) && nm.areNotificationsEnabled() &&
      NotifyCenter.enabled(c, "todo") && NotifyCenter.enabled(c, "report"))
    val channel = NotifyCenter.channelFor(c, NotifyCenter.Face.TODO)
    assumeTrue(channel != null && nm.getNotificationChannel(channel)?.importance != NotificationManager.IMPORTANCE_NONE)
    val launch = UUID.randomUUID().toString()
    val session = UUID.randomUUID().toString()
    val report = UUID.randomUUID().toString()
    val tag = "dsh.live:" + session
    val row = JSONObject().put("kind", "task-start").put("sessionId", session).put("liveLaunch", launch)
      .put("liveId", "fixture").put("turn", 1).put("ts", Instant.now().toString()).toString()
    fun enter() {
      EngineEndpoint.beginBinding(launch)
      EngineEndpoint.markGeneration(1000L)
      assertTrue(EngineEndpoint.publishReportedPort(4145, 1000L, launch))
    }
    fun running() = nm.activeNotifications.any { it.tag == tag }
    fun finished() = nm.activeNotifications.any {
      it.notification.extras.getString(TaskLiveNotification.FINISHED_SESSION) == report
    }
    fun await(predicate: () -> Boolean) {
      val end = SystemClock.elapsedRealtime() + 5_000
      while (!predicate() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(50)
      assertTrue(predicate())
    }
    try {
      enter()
      assertEquals(NotifyCenter.Result.POSTED, NotifyStore.dispatch(c, row))
      assertEquals(NotifyCenter.Result.POSTED, NotifyCenter.notifyEvent(c,
        NotifyEntry(kind = "report", sessionId = report, liveId = "finished-fixture", popup = false)))
      await { running() && finished() }
      EngineEndpoint.invalidate()
      TaskLiveNotification.reconcile(c)
      assertTrue(running()) // No positive exit observation yet.
      TaskLiveNotification.observeEngineExit(c, ProcessBuilder("/system/bin/sh", "-c", "exit 13").start(), launch)
      await { !running() && finished() }
      enter() // Even a stale bound read for the same launch must not replay the start.
      assertEquals(NotifyCenter.Result.RESOLVED, NotifyStore.dispatch(c, row))
      assertFalse(running())
      assertTrue(finished())
    } finally {
      nm.cancel(tag, 1)
      TaskLiveNotification.viewed(c, report)
      EngineEndpoint.invalidate()
    }
  }

  @Test fun reconcileRetiresOldSystemCardEvenWhenItsClockIsAhead() {
    val c = InstrumentationRegistry.getInstrumentation().targetContext
    val nm = c.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    assumeTrue("Use an isolated fixture process without a service", EngineService.instance == null &&
      EngineEndpoint.notifyLaunch == null && !EngineService.userShutdown)
    assumeTrue(NotifyCenter.hasPermission(c) && nm.areNotificationsEnabled() && NotifyCenter.enabled(c, "todo"))
    val channel = NotifyCenter.channelFor(c, NotifyCenter.Face.TODO)
    assumeTrue(channel != null && nm.getNotificationChannel(channel)?.importance != NotificationManager.IMPORTANCE_NONE)
    val a = UUID.randomUUID().toString()
    val b = UUID.randomUUID().toString()
    val session = UUID.randomUUID().toString()
    val message = UUID.randomUUID().toString() // Deliberately collide across writers.
    val tag = "dsh.live:" + session
    fun enter(launch: String, clock: Long) {
      EngineEndpoint.beginBinding(launch)
      EngineEndpoint.markGeneration(clock)
      assertTrue(EngineEndpoint.publishReportedPort(4145, clock, launch))
    }
    fun send(launch: String, clock: Long, kind: String = "task-start") = NotifyStore.dispatch(c,
      JSONObject().put("kind", kind).put("liveLaunch", launch).put("liveId", message)
        .put("sessionId", session).put("turn", 1).put("popup", false)
        .put("ts", Instant.ofEpochMilli(clock).toString()).toString())
    fun posted() = nm.activeNotifications.singleOrNull { it.tag == tag }
    fun await(expected: () -> Boolean) {
      val end = SystemClock.elapsedRealtime() + 5_000
      while (!expected() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(50)
      assertTrue(expected())
    }
    try {
      enter(a, 10_000L)
      assertEquals(NotifyCenter.Result.POSTED, send(a, 11_000L))
      await { posted()?.notification?.`when` == 11_000L }
      enter(b, 5_000L)
      TaskLiveNotification.reconcile(c)
      await { posted() == null } // A's clock is newer than B's; its writer is not.
      assertEquals(NotifyCenter.Result.POSTED, send(b, 5_100L))
      await { posted()?.notification?.`when` == 5_100L }
      assertEquals(NotifyCenter.Result.RESOLVED, send(a, 12_000L))
      send(a, 12_001L, "report")
      assertEquals(5_100L, posted()?.notification?.`when`)
      send(b, 5_200L, "report")
      await { posted() == null }
    } finally {
      nm.cancel(tag, 1)
      TaskLiveNotification.viewed(c, session)
      EngineEndpoint.invalidate()
    }
  }

  @Test fun journalToSystemNotificationDoesNotDuplicateOrCrossRetire() {
    val c = InstrumentationRegistry.getInstrumentation().targetContext
    val nm = c.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val owner = EngineEndpoint.notifyLaunch?.takeIf { it.confirmed }?.id
    assumeTrue("Needs the fixture's confirmed managed Android engine", owner != null && !EngineService.userShutdown)
    val launch = requireNotNull(owner)
    assumeTrue(NotifyCenter.hasPermission(c) && nm.areNotificationsEnabled() && NotifyCenter.enabled(c, "todo"))
    val channel = NotifyCenter.channelFor(c, NotifyCenter.Face.TODO)
    assumeTrue(channel != null && nm.getNotificationChannel(channel)?.importance != NotificationManager.IMPORTANCE_NONE)
    val s = UUID.randomUUID().toString()
    val other = UUID.randomUUID().toString()
    val id = UUID.randomUUID().toString()
    val oldLaunch = UUID.randomUUID().toString()
    val event = UUID.randomUUID().toString()
    fun send(kind: String, target: String, liveId: String, done: Int = 0, rowLaunch: String = launch, turn: Int = 1) = NotifyStore.dispatch(c,
      JSONObject().put("kind", kind).put("sessionId", target).put("liveId", liveId)
        .put("liveLaunch", rowLaunch)
        .put("title", "private-test-title").put("current", "private-test-step")
        .put("ts", (if (rowLaunch == launch) Instant.ofEpochSecond(1000) else Instant.now()).toString())
        .put("done", done).put("total", 3).put("turn", turn)
        .put("outcome", "completed").put("popup", false).toString())
    fun lookup(target: String) = nm.activeNotifications.filter { it.tag == "dsh.live:" + target }
    fun await(test: () -> Boolean) {
      val until = SystemClock.elapsedRealtime() + 4000L
      while (!test() && SystemClock.elapsedRealtime() < until) SystemClock.sleep(50)
      assertTrue(test())
    }
    try {
      send("task-start", s, id); send("task-start", other, id)
      send("todo", s, id, 1); send("todo", s, id, 1)
      await { lookup(s).singleOrNull()?.notification?.extras?.getInt(Notification.EXTRA_PROGRESS) == 1 }
      assertEquals(NotifyCenter.Result.RESOLVED, send("task-start", s, "old-start", rowLaunch = oldLaunch, turn = 2))
      assertEquals(NotifyCenter.Result.RESOLVED, send("todo", s, id, 3, rowLaunch = oldLaunch))
      send("report", s, id, rowLaunch = oldLaunch)
      val n = lookup(s).single().notification
      assertEquals(1, n.extras.getInt(Notification.EXTRA_PROGRESS))
      assertTrue(n.flags and Notification.FLAG_ONGOING_EVENT != 0)
      assertFalse(n.flags and Notification.FLAG_AUTO_CANCEL != 0)
      assertFalse(n.extras.getCharSequence(Notification.EXTRA_TEXT).toString().contains("private-test"))
      assertEquals(2, n.actions.size)
      assertEquals(n.contentIntent, n.actions[1].actionIntent)
      assertNotEquals(n.actions[0].actionIntent, n.actions[1].actionIntent)
      assertNotEquals(n.contentIntent, lookup(other).single().notification.contentIntent)
      if (!OverlayController.isEnabled(c)) assertNull(n.actions[0].actionIntent)
      if (Build.VERSION.SDK_INT >= 36 && !nm.canPostPromotedNotifications())
        assertFalse(n.extras.getBoolean(TaskLiveNotification.REQUEST_PROMOTION))
      // Enter through the same unanswered waterfall as the native responder. No answer is submitted.
      NotifyBridge.start(c)
      NotifyBridge.onFrame(JSONObject().put("type", "item").put("value", JSONObject()
        .put("type", "waterfall").put("event", "user-questions/request").put("eventId", event)
        .put("agentId", s).put("request", JSONObject().put("questions", org.json.JSONArray()
          .put(JSONObject().put("question", "private-test-question"))))).toString())
      await { lookup(s).singleOrNull()?.notification?.extras?.getCharSequence(Notification.EXTRA_TEXT)
        .toString() == UiText.t(c, "等待你的回应", "Waiting for you") }
      assertTrue(NotifyBridge.pendingSnapshot().any { it.eventId == event })
      TaskLiveNotification.viewed(c, s)
      assertEquals(1, lookup(s).size)
      assertTrue(NotifyBridge.markSettled(c, event, "question", remote = true))
      await { lookup(s).singleOrNull()?.notification?.extras?.getCharSequence(Notification.EXTRA_TEXT)
        .toString() == n.extras.getCharSequence(Notification.EXTRA_TEXT).toString() }
      send("report", s, "stale")
      assertEquals(1, lookup(s).size)
      send("report", s, id)
      await { lookup(s).isEmpty() && lookup(other).size == 1 }
    } finally {
      if (NotifyBridge.pendingSnapshot().any { it.eventId == event })
        NotifyBridge.markSettled(c, event, "question", remote = true)
      TaskLiveNotification.end(c, NotifyEntry(kind="report", sessionId=s, liveId=id, liveLaunch=launch))
      TaskLiveNotification.end(c, NotifyEntry(kind="report", sessionId=other, liveId=id, liveLaunch=launch))
      TaskLiveNotification.viewed(c, s)
    }
  }

  @Test fun nativePhoneDialogDismissalRetiresOnlyTheActuallyVisibleChatWithoutResuming() {
    val c = InstrumentationRegistry.getInstrumentation().targetContext
    val nm = c.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    assumeTrue(NotifyCenter.hasPermission(c) && nm.areNotificationsEnabled() && NotifyCenter.enabled(c, "report"))
    ActivityScenario.launch(MainActivity::class.java).use { scenario ->
      // Run against an isolated fixture with a real, opened workbench conversation.
      // Do not inject a fake marker or drive the SessionMarker directly.
      val probe = LinkedBlockingQueue<String>()
      val deadline = SystemClock.elapsedRealtime() + 25_000L
      var visible: String? = null
      while (visible == null && SystemClock.elapsedRealtime() < deadline) {
        scenario.onActivity {
          MainActivity.webViewRef?.evaluateJavascript(
            "typeof window.__dshVisibleReportSession === 'function' ? window.__dshVisibleReportSession() : null",
          ) { probe.offer(it ?: "null") }
        }
        val raw = probe.poll(250, TimeUnit.MILLISECONDS)
        visible = (runCatching { org.json.JSONTokener(raw ?: "null").nextValue() }.getOrNull() as? String)
          ?.takeIf { it.isNotBlank() }
      }
      assumeTrue("Needs a real open conversation in the isolated workbench fixture", visible != null)
      val a = requireNotNull(visible)
      val b = UUID.randomUUID().toString()
      fun post(session: String) = NotifyCenter.notifyEvent(c, NotifyEntry(kind = "report", sessionId = session,
        liveId = UUID.randomUUID().toString(), outcome = "completed", popup = false))
      fun posted(session: String) = nm.activeNotifications.any {
        it.notification.extras.getString(TaskLiveNotification.FINISHED_SESSION) == session
      }
      fun await(expect: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + 5_000L
        while (!expect() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(50)
        assertTrue(expect())
      }
      var panel: PhoneSettingsPanel? = null
      var resumeCount = 0
      try {
        scenario.onActivity { activity ->
          activity.lifecycle.addObserver(object : androidx.lifecycle.DefaultLifecycleObserver {
            override fun onResume(owner: androidx.lifecycle.LifecycleOwner) { resumeCount++ }
          })
          activity.showPhoneSettings { p -> panel = p; p.accessibility { error("Unexpected settings launch") } }
          assertTrue(panel?.showing == true)
        }
        assertEquals(NotifyCenter.Result.POSTED, post(a))
        assertEquals(NotifyCenter.Result.POSTED, post(b))
        await { posted(a) && posted(b) }
        val resumesBeforeDismissal = resumeCount
        scenario.onActivity { checkNotNull(panel).close() }
        await { !posted(a) && posted(b) }
        assertEquals(Lifecycle.State.RESUMED, scenario.state)
        assertEquals(resumesBeforeDismissal, resumeCount)
      } finally {
        scenario.onActivity { panel?.close() }
        TaskLiveNotification.viewed(c, a)
        TaskLiveNotification.viewed(c, b)
      }
    }
  }
}
