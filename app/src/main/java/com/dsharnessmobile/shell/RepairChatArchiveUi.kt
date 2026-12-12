package com.dsharnessmobile.shell

import android.app.Activity
import android.app.AlertDialog

/** Shared export prompt used by the repair chat and the native management center. */
internal object RepairChatArchiveUi {
  fun promptExport(activity: Activity, engine: EngineManager) {
    Thread {
      val result = runCatching {
        RepairChatArchive.export(activity.applicationContext, activity.filesDir, engine.dshDataDir)
      }.getOrNull()
      activity.runOnUiThread {
        if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
        if (result == null) {
          android.widget.Toast.makeText(
            activity,
            UiText.t(activity, "还没有可导出的修复会话", "No repair conversations to export"),
            android.widget.Toast.LENGTH_SHORT,
          ).show()
          return@runOnUiThread
        }
        val keep = UiText.t(activity,
          "已导出 " + result.sessions + " 个修复会话。请保留这个压缩包：下次安装会自动导入，删除后只能通过「导入聊天记录」找回。",
          "Exported " + result.sessions + " repair conversations. Keep this archive: a fresh install imports it automatically; if deleted, use Import chat instead.")
        AlertDialog.Builder(activity)
          .setTitle(UiText.t(activity, "聊天记录已导出", "Repair chat exported"))
          .setMessage(keep + "\n\n" + result.file.absolutePath)
          .setPositiveButton(UiText.t(activity, "转发", "Share")) { _, _ ->
            RepairChatArchive.share(activity, result.file)
          }
          .setNegativeButton(UiText.t(activity, "好", "OK"), null)
          .show()
      }
    }.apply { name = "dsh-repair-archive-export"; isDaemon = true }.start()
  }

  fun share(activity: Activity, file: java.io.File) {
    if (!RepairChatArchive.share(activity, file)) {
      android.widget.Toast.makeText(
        activity,
        UiText.t(activity, "转发失败，请从文件管理器打开压缩包", "Could not share; open the archive from Files"),
        android.widget.Toast.LENGTH_LONG,
      ).show()
    }
  }
}
