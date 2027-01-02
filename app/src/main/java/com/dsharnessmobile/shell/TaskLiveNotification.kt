package com.dsharnessmobile.shell

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle

/** One finite, human-started turn. Never store a prompt, title, tool argument or report body. */
internal data class LiveRun(val session: String, val id: String, val launch: String, val turn: Int, val start: Long,
  val done: Int = 0, val total: Int = 0) {
  fun matches(session: String, id: String, launch: String): Boolean =
    this.session == session && this.id == id && this.launch == launch
}
internal data class LiveFace(val run: LiveRun, val waiting: Boolean, val panel: Boolean)

/** A normal wait return from this exact child is positive exit evidence, even for exit code 0. */
internal fun awaitManagedLiveExit(child: Process, launch: String): String? = try {
  child.waitFor()
  launch
} catch (_: InterruptedException) {
  Thread.currentThread().interrupt()
  null
} catch (_: RuntimeException) {
  null
}

/** A concrete, confirmed managed writer owns each ongoing card. Never order launches by wall time. */
internal class LiveTaskScope {
  private var stoppedLaunch: String? = null
  private val confirmedExits = mutableSetOf<String>()
  fun retire(launch: EngineEndpoint.NotifyLaunch?) { if (launch != null) stoppedLaunch = launch.id }
  fun active(launch: EngineEndpoint.NotifyLaunch?, stopped: Boolean): String? =
    launch?.takeIf { it.confirmed && !stopped && it.id != stoppedLaunch && it.id !in confirmedExits }?.id

  fun owns(active: String, stored: String?): Boolean = active == stored

  /** Only the current child and the writer whose cards we still hold are relevant (at most two). */
  fun recordExit(exited: String, binding: EngineEndpoint.NotifyLaunch?, displayed: String?): Boolean {
    val current = binding?.id
    if (exited != current && exited != displayed) return false
    confirmedExits.retainAll(listOfNotNull(current, displayed))
    confirmedExits.add(exited)
    return true
  }

  fun exitedCards(binding: EngineEndpoint.NotifyLaunch?, displayed: String?): String? {
    val current = binding?.id
    return displayed?.takeIf { it in confirmedExits && (current == null || current == it || current in confirmedExits) }
  }
}

internal object TaskLiveNotification {
  private const val TAG = "dsh.live:"
  // Public AndroidX/Android wire key (the framework constant/setter entered the SDK in 36.1).
  // Core 1.17 uses this same extras boolean. No reflective or vendor API and no targetSdk bump.
  internal const val REQUEST_PROMOTION = "android.requestPromotedOngoing"
  private const val SLOT = 1
  private const val DISMISS = "dsh.live.dismiss:"
  private const val PANEL = "dsh.live.panel:"
  internal const val FINISHED_SESSION = "dsh.live.finishedSession"
  private const val SESSION = "dsh.live.session"
  private const val RUN = "dsh.live.run"
  private const val LAUNCH = "dsh.live.launch"
  private const val TURN = "dsh.live.turn"
  private val runs = mutableMapOf<String, LiveRun>()
  private val rendered = mutableMapOf<String, LiveFace>()
  private val scope = LiveTaskScope()
  private var restoredLaunch: String? = null
  @Volatile var onReportPosted: (() -> Unit)? = null

  private fun manager(c: Context) = c.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

  // One non-polling waiter per managed child. It owns no engine restart/endpoint mutation
  // and cannot confuse a later Process handle, transient binder loss, or an HTTP probe with exit.
  fun observeEngineExit(c: Context, child: Process, launch: String) {
    val app = c.applicationContext
    safeRefresh {
      Thread({ awaitManagedLiveExit(child, launch)?.let { engineExited(app, it) } }, "dsh-live-exit")
        .apply { isDaemon = true }.start()
    }
  }

  @Synchronized private fun engineExited(c: Context, launch: String) {
    val binding = EngineEndpoint.notifyLaunch
    if (scope.recordExit(launch, binding, restoredLaunch) || binding == null) {
      safeRefresh { retireExitedCards(c, binding) }
    }
  }

  private fun retireExitedCards(c: Context, binding: EngineEndpoint.NotifyLaunch?) {
    val launch = scope.exitedCards(binding, restoredLaunch) ?: return
    val nm = manager(c)
    // The in-memory runs also cover notify() calls that the system has yet to publish.
    // A successor's posts cannot interleave: all card writers and this retirement share the lock.
    val tags = runs.values.filter { it.launch == launch }.mapTo(mutableSetOf()) { TAG + it.session }
    for (record in nm.activeNotifications) {
      val tag = record.tag ?: continue
      if (tag.startsWith(TAG) && record.id == SLOT && record.notification.extras.getString(LAUNCH) == launch) tags.add(tag)
    }
    tags.forEach { nm.cancel(it, SLOT) }
    runs.entries.removeAll { it.value.launch == launch }
    rendered.entries.removeAll { it.value.run.launch == launch }
    restoredLaunch = null
  }

  // Recover only cards still posted by this app for the current writer. When the
  // launch changes an old card is retired even if its clock is ahead of this one.
  private fun restore(c: Context, launch: String) {
    if (restoredLaunch == launch) return
    val nm = manager(c)
    runs.clear()
    rendered.clear()
    for (record in nm.activeNotifications) {
      if (record.tag?.startsWith(TAG) != true || record.id != SLOT) continue
      val n = record.notification
      val s = n.extras.getString(SESSION)
      val id = n.extras.getString(RUN)
      if (s.isNullOrBlank() || id.isNullOrBlank() || record.tag != TAG + s || !scope.owns(launch, n.extras.getString(LAUNCH))) {
        nm.cancel(record.tag, SLOT)
        continue
      }
      runs[s] = LiveRun(s, id, launch, n.extras.getInt(TURN), n.`when`, n.extras.getInt(Notification.EXTRA_PROGRESS), n.extras.getInt(Notification.EXTRA_PROGRESS_MAX))
    }
    restoredLaunch = launch
  }

  @Synchronized fun start(c: Context, entry: NotifyEntry, ts: Long): NotifyCenter.Result {
    if (entry.sessionId.length !in 1..512 || entry.liveId.length !in 1..512) return NotifyCenter.Result.UNKNOWN_KIND
    val launch = activeLaunch()?.takeIf { scope.owns(it, entry.liveLaunch) } ?: return NotifyCenter.Result.RESOLVED
    restore(c, launch)
    val old = runs[entry.sessionId]
    if (old != null && old.id != entry.liveId && old.turn >= entry.turn) return NotifyCenter.Result.DUPLICATE_SUPPRESSED
    if (old?.id != entry.liveId) runs[entry.sessionId] = LiveRun(entry.sessionId, entry.liveId, launch, entry.turn, ts)
    return render(c, entry.sessionId)
  }

  @Synchronized fun progress(c: Context, e: NotifyEntry): NotifyCenter.Result {
    val launch = activeLaunch()?.takeIf { scope.owns(it, e.liveLaunch) } ?: return NotifyCenter.Result.RESOLVED
    restore(c, launch)
    val r = runs[e.sessionId]?.takeIf { it.matches(e.sessionId, e.liveId, e.liveLaunch) } ?: return NotifyCenter.Result.RESOLVED
    runs[e.sessionId] = r.copy(total = e.total.coerceAtLeast(0), done = e.done.coerceIn(0, e.total.coerceAtLeast(0)))
    return render(c, r.session)
  }

  @Synchronized fun end(c: Context, e: NotifyEntry) {
    val launch = activeLaunch()?.takeIf { scope.owns(it, e.liveLaunch) } ?: return
    restore(c, launch)
    val r = runs[e.sessionId] ?: return
    if (r.matches(e.sessionId, e.liveId, e.liveLaunch)) forget(c, r.session)
  }

  private fun forget(c: Context, s: String) {
    runs.remove(s)
    rendered.remove(s)
    manager(c).cancel(TAG + s, SLOT)
  }

  @Synchronized fun reconcile(c: Context) {
    // Resolve under the notification lock, not from a stale caller/watchdog snapshot.
    safeRefresh {
      val binding = EngineEndpoint.notifyLaunch
      retireExitedCards(c, binding)
      scope.active(binding, EngineService.userShutdown)?.let { restore(c, it) }
    }
  }

  @Synchronized fun stop(c: Context) {
    activeLaunch()?.let { restoredLaunch = it }
    runs.clear()
    rendered.clear()
    manager(c).activeNotifications.filter { it.tag?.startsWith(TAG) == true && it.id == SLOT }
      .forEach { manager(c).cancel(it.tag, SLOT) }
  }

  @Synchronized fun engineShutdown(c: Context) {
    // Clearing the user flag in preparation for launch is not proof the old host is
    // gone. An already-queued start must wait for a new, confirmed engine generation.
    scope.retire(EngineEndpoint.notifyLaunch)
    safeRefresh { stop(c) }
  }

  private fun activeLaunch(): String? = scope.active(EngineEndpoint.notifyLaunch, EngineService.userShutdown)

  @Synchronized fun refresh(c: Context, session: String) {
    safeRefresh { activeLaunch()?.let { restore(c, it); if (runs.containsKey(session)) render(c, session) } }
  }

  @Synchronized fun refreshAll(c: Context) {
    safeRefresh { activeLaunch()?.let { restore(c, it); runs.keys.toList().forEach { s -> render(c, s) } } }
  }

  private inline fun safeRefresh(block: () -> Unit) {
    try { block() } catch (failure: RuntimeException) {
      LogCollector.log("dsh-notify", "Live Update refresh failed: " + failure.javaClass.simpleName)
    }
  }

  private fun render(c: Context, session: String): NotifyCenter.Result {
    val run = runs[session] ?: return NotifyCenter.Result.RESOLVED
    if (activeLaunch() != run.launch) return NotifyCenter.Result.RESOLVED
    val nm = manager(c)
    if (!NotifyCenter.enabled(c, "todo") || !NotifyCenter.hasPermission(c) || !nm.areNotificationsEnabled()) {
      forget(c, session)
      return NotifyCenter.Result.DISABLED
    }
    val channel = NotifyCenter.channelFor(c, NotifyCenter.Face.TODO) ?: return NotifyCenter.Result.DISABLED
    val importance = nm.getNotificationChannel(channel)?.importance ?: return NotifyCenter.Result.DISABLED
    if (importance == NotificationManager.IMPORTANCE_NONE) return NotifyCenter.Result.DISABLED
    val face = LiveFace(run, NotifyBridge.pendingSnapshot().any { it.agentId == session }, OverlayController.isEnabled(c))
    if (rendered[session] == face) return NotifyCenter.Result.DUPLICATE_SUPPRESSED
    val status = when {
      face.waiting -> UiText.t(c, "等待你的回应", "Waiting for you")
      run.total > 0 -> UiText.t(c, "已完成 ${run.done}/${run.total} 步", "${run.done}/${run.total} steps complete")
      else -> UiText.t(c, "任务进行中", "Task in progress")
    }
    val right = openConversation(c, session, run.id, run.launch)
    val b = Notification.Builder(c, channel)
      .setSmallIcon(android.R.drawable.stat_notify_chat)
      .addExtras(Bundle().apply { putString(SESSION, session); putString(RUN, run.id); putString(LAUNCH, run.launch); putInt(TURN, run.turn) })
      .setContentTitle(UserCopy.APP_NAME).setContentText(status)
      .setCategory(Notification.CATEGORY_PROGRESS).setOnlyAlertOnce(true)
      .setOngoing(true).setAutoCancel(false).setWhen(run.start).setShowWhen(false)
      // Both shade and lock screen get only this generic text even if private previews are allowed.
      .setVisibility(Notification.VISIBILITY_PRIVATE).setContentIntent(right)
      .setDeleteIntent(broadcast(c, DISMISS, run))
      .addAction(Notification.Action.Builder(null as android.graphics.drawable.Icon?,
        UiText.t(c, "悬浮面板", "Task panel"), if (face.panel) broadcast(c, PANEL, run) else null).build())
      .addAction(Notification.Action.Builder(null as android.graphics.drawable.Icon?,
        UiText.t(c, "打开会话", "Open chat"), right).build())
    if (run.total > 0) b.setProgress(run.total, run.done, false)
    if (Build.VERSION.SDK_INT >= 36 && importance > NotificationManager.IMPORTANCE_MIN && nm.canPostPromotedNotifications()) {
      b.addExtras(Bundle().apply { putBoolean(REQUEST_PROMOTION, true) })
      b.setShortCriticalText(if (face.waiting) UiText.t(c, "待回应", "Reply") else UiText.t(c, "工作中", "Busy"))
    }
    // One identity regardless of OS/promotion eligibility. Never post a fallback second card.
    nm.notify(TAG + session, SLOT, b.build())
    rendered[session] = face
    return NotifyCenter.Result.POSTED
  }

  internal fun openConversation(c: Context, s: String, run: String, launch: String = ""): PendingIntent {
    // Intent extras alone are not identity. Different conversations/runs cannot alias, even on a hash collision.
    val intent = Intent(c, MainActivity::class.java)
      .setAction("dsh.live.open:" + identity(s, run, launch))
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      .putExtra(NotifyCenter.EXTRA_TARGET_SESSION, s)
    return PendingIntent.getActivity(c, 0, intent, PendingIntent.FLAG_IMMUTABLE)
  }

  private fun identity(s: String, run: String, launch: String) = "${launch.length}:$launch${s.length}:$s$run"

  private fun broadcast(c: Context, prefix: String, r: LiveRun): PendingIntent {
    val intent = Intent(c, TaskLiveReceiver::class.java).setAction(prefix + identity(r.session, r.id, r.launch))
      .putExtra(SESSION, r.session).putExtra(RUN, r.id).putExtra(LAUNCH, r.launch)
    return PendingIntent.getBroadcast(c, 0, intent, PendingIntent.FLAG_IMMUTABLE)
  }

  @Synchronized fun receive(c: Context, i: Intent) {
    val launch = activeLaunch()?.takeIf { scope.owns(it, i.getStringExtra(LAUNCH)) } ?: return
    restore(c, launch)
    val s = i.getStringExtra(SESSION) ?: return
    val id = i.getStringExtra(RUN) ?: return
    val r = runs[s]?.takeIf { it.matches(s, id, launch) } ?: return
    val key = identity(s, r.id, r.launch)
    when (i.action) {
      DISMISS + key -> forget(c, s)
      PANEL + key -> if (OverlayController.isEnabled(c)) OverlayService.instance?.openTaskPanel()
    }
  }

  fun viewed(c: Context, session: String) {
    if (session.isBlank()) return
    val app = c.applicationContext
    val at = System.currentTimeMillis()
    // Settle both pending and posted reports. Merely visiting another chat must not erase any.
    NotifySuppressQueue.viewedTaskReports(app, session, at) {
      val nm = manager(app)
      nm.activeNotifications.filter { it.tag == null && it.postTime <= at &&
        it.notification.extras.getString(FINISHED_SESSION) == session }
        .forEach { nm.cancel(it.id) }
    }
  }
}

class TaskLiveReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) = TaskLiveNotification.receive(context, intent)
}
