package com.dsharnessmobile.shell.nativecontrol

import android.os.Build
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

/** Strict managed path shared by Accessibility and the authorized shell. */
internal object AndroidFocusedEditor {
  @Suppress("DEPRECATION")
  fun insert(
    displayId: Int,
    text: String,
    windows: () -> List<AccessibilityWindowInfo>,
    authorize: () -> Boolean,
    confirmText: () -> Boolean,
    authorizeCaret: () -> Boolean,
    confirmCaret: () -> Boolean,
  ): FocusedTextEdit.Result {
    var original: AccessibilityNodeInfo? = null
    fun read(): FocusedTextEdit.Selection? {
      val rows = windows()
      var root: AccessibilityNodeInfo? = null
      var current: AccessibilityNodeInfo? = null
      try {
        val window = rows.singleOrNull {
          it.type == AccessibilityWindowInfo.TYPE_APPLICATION && it.isFocused &&
            (if (Build.VERSION.SDK_INT >= 30) it.displayId == displayId else displayId == 0)
        } ?: return null
        val tree = window.root ?: return null
        root = tree
        if (tree.windowId != window.id) return null
        val node = tree.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return null
        current = node
        if (original != null && original != node || !node.refresh() || node.windowId != window.id ||
          !node.isFocused || !node.isEnabled || !node.isEditable || !node.isVisibleToUser || node.isPassword ||
          node.packageName.isNullOrEmpty() || node.actionList.none { it.id == AccessibilityNodeInfo.ACTION_SET_TEXT })
          return null
        if (original == null) original = node
        val value = if (node.isShowingHintText) "" else node.text?.toString() ?: return null
        return FocusedTextEdit.Selection(value, node.textSelectionStart, node.textSelectionEnd,
          node.actionList.any { it.id == AccessibilityNodeInfo.ACTION_SET_SELECTION })
      } finally {
        if (current !== original) current?.recycle()
        if (root !== original && root !== current) root?.recycle()
        rows.forEach { it.recycle() }
      }
    }
    return try {
      FocusedTextEdit.insert(text, ::read, authorize, confirmText, { value ->
        original!!.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
          putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
        })
      }, authorizeCaret, confirmCaret, { position ->
        original!!.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
          putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, position)
          putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, position)
        })
      })
    } finally { original?.recycle() }
  }
}
