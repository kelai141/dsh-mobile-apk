package com.dsharnessmobile.shell

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.RemoteInput
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/**
 * 通知动作接收器（0.14.0-preview §6.3.1 / NT-15、NT-16、NT-17）：
 * 处理通知栏的回复 / 选项 / 批准 / 拒绝 / 重试动作。
 *
 * 四条硬约束：
 *  1. **全程不 startActivity**（Android 12+ trampoline 禁令）：动作只入队 + 广播回传；
 *     需要用户看详情时由用户点「打开会话」那条 contentIntent（点击通知拉起 Activity 是允许的）。
 *  2. goAsync 仅覆盖后台入账和调度。广播回执不等待 HTTP 投递或重试。
 *  3. **manifest 声明 exported=false + 显式 Intent**（component 指向本包 receiver）：
 *     外部应用无法构造有效动作（显式 Intent 只能由本包 PendingIntent 发出）。
 *  4. 回复文本经 RemoteInput 的 ClipData 注入 → 动作 PendingIntent 必须 FLAG_MUTABLE
 *     （只有回复动作开 mutable；见 NotifyCenter.actionPending）。
 */
class NotifyActionReceiver(private val worker: Executor = actionWorker) : BroadcastReceiver() {

  companion object {
    private val actionWorker = Executors.newSingleThreadExecutor { task ->
      Thread(task, "notify-action-journal").apply { isDaemon = true }
    }
    /** 显式 Intent 的 action（仅本包 PendingIntent 使用；不构成对外接口）。 */
    const val ACTION_NOTIFY_ACTION = "com.dsharnessmobile.shell.action.NOTIFY_ACTION"

    const val ACTION_REPLY = "reply"
    const val ACTION_OPTION = "option"
    const val ACTION_APPROVE = "approve"
    const val ACTION_REJECT = "reject"
    const val ACTION_RETRY = "retry"

    /** RemoteInput 结果键（与通知动作、接收侧读取三处必须同字面量）。 */
    const val REPLY_KEY = "dsh.reply"

    const val EXTRA_ACTION = "dsh.action"
    const val EXTRA_EVENT_ID = "dsh.eventId"
    const val EXTRA_KIND = "dsh.kind"
    const val EXTRA_OPTION = "dsh.option"
    const val EXTRA_QUESTION_ID = "dsh.questionId"

    /**
     * 动作 → outcome（纯函数，JVM 单测）。
     * 审批 outcome 是**闭集**：allowed-once | rejected（上游 user-approval types.ts:32）——
     * 不存在任何「常驻授权」词汇，通知层也不得发明一个。
     * @returns 协议 outcome；null = 不可投递（回复文本为空 / 未知动作）
     */
    fun outcomeFor(
      action: String,
      option: String?,
      reply: String?,
      questionId: String?,
    ): JSONObject? = when (action) {
      ACTION_APPROVE -> JSONObject().put("kind", "result").put("value", "allowed-once")
      ACTION_REJECT -> JSONObject().put("kind", "result").put("value", "rejected")
      ACTION_OPTION -> answered(questionId, option ?: "", null)
      ACTION_REPLY -> {
        val text = reply?.trim().orEmpty()
        if (text.isEmpty()) null else answered(questionId, null, text)
      }
      else -> null
    }

    private fun answered(questionId: String?, selected: String?, custom: String?): JSONObject {
      val answer = JSONObject().put("id", questionId?.ifBlank { null } ?: "q")
      answer.put("selected", if (selected.isNullOrBlank()) JSONArray() else JSONArray().put(selected))
      if (custom != null) answer.put("custom", custom)
      return JSONObject()
        .put("kind", "result")
        .put("value", JSONObject().put("answers", JSONArray().put(answer)))
    }

    /** 从动作 Intent 取回复文本（androidx RemoteInput 与平台实现同源）。 */
    fun replyText(intent: Intent?): String? =
      if (intent == null) null
      else RemoteInput.getResultsFromIntent(intent)?.getCharSequence(REPLY_KEY)?.toString()
  }

  override fun onReceive(context: Context, intent: Intent?) {
    val app = context.applicationContext
    if (intent == null) return
    val action = intent.getStringExtra(EXTRA_ACTION) ?: return
    val eventId = intent.getStringExtra(EXTRA_EVENT_ID).orEmpty()
    val kind = intent.getStringExtra(EXTRA_KIND).orEmpty().ifBlank { "question" }
    if (eventId.isEmpty()) {
      LogCollector.log(NotifyDecisionQueue.TAG, "notify action ignored (no eventId): " + action)
      return
    }
    val decision = if (action != ACTION_RETRY) {
      val outcome = outcomeFor(
        action,
        intent.getStringExtra(EXTRA_OPTION),
        replyText(intent),
        intent.getStringExtra(EXTRA_QUESTION_ID),
      )
      if (outcome == null) {
        // 回复为空 / 未知动作：不静默——留可 grep 的记录
        LogCollector.log(NotifyDecisionQueue.TAG, "notify action dropped (no outcome): action=" + action + " eventId=" + eventId)
        return
      }
      val requestId = NotifyDecisionQueue.requestIdFor(eventId, kind, outcome.toString())
      NotifyDecisionQueue.Decision(requestId, eventId, kind, outcome.toString(), System.currentTimeMillis())
    } else null
    val pending = goAsync()
    try {
      worker.execute {
        try {
          val accepted = if (decision != null) {
            when (NotifyDecisionQueue.admit(app, decision)) {
              NotifyDecisionQueue.Admission.UNAVAILABLE -> false
              // A previous broadcast can die after journaling, before waking the bridge.
              NotifyDecisionQueue.Admission.DUPLICATE, NotifyDecisionQueue.Admission.QUEUED -> true
            }
          } else NotifyDecisionQueue.retryFailed(app, eventId)

          if (!accepted) {
            showRetryHint(app)
            return@execute
          }
          try {
            NotifyStore.start(app)
            NotifyBridge.start(app)
          } catch (t: Throwable) {
            LogCollector.log(NotifyDecisionQueue.TAG, "notify action warm start failed: " + t.javaClass.simpleName)
          }
          // Network timeouts can outlast the broadcast budget. The journal survives worker interruption.
          Thread {
            try { NotifyDecisionQueue.flush(app) } catch (e: Exception) {
              LogCollector.log(NotifyDecisionQueue.TAG, "notify action flush failed: " + e.javaClass.simpleName)
            }
          }.apply { isDaemon = true; name = "notify-action" }.start()
        } catch (e: Exception) {
          LogCollector.log(NotifyDecisionQueue.TAG, "notify action failed: " + e.javaClass.simpleName)
          showRetryHint(app)
        } finally {
          pending?.finish()
        }
      }
    } catch (failure: java.util.concurrent.RejectedExecutionException) {
      pending?.finish()
      showRetryHint(app)
    }
  }

  /** No durable decision exists yet. Keep the original interaction and its reply button usable. */
  private fun showRetryHint(app: Context) {
    LogCollector.log(NotifyDecisionQueue.TAG, "notify decision not queued; retry required")
    runCatching {
      android.os.Handler(android.os.Looper.getMainLooper()).post {
        android.widget.Toast.makeText(app, UiText.t(app,
          "应答未保存，请重试或回会话核对", "Reply not saved. Retry or check the conversation."),
          android.widget.Toast.LENGTH_LONG).show()
      }
    }
  }
}
