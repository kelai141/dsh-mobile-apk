package com.dsharnessmobile.shell.nativecontrol

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FocusedTextEditTest {
  private class Editor(text: String, start: Int, end: Int = start) {
    var current: FocusedTextEdit.Selection? = FocusedTextEdit.Selection(text, start, end, true)
    var writes = 0
    var selections = 0
    var accepted = true

    fun insert(text: String, permit: () -> Boolean = { true }, caret: () -> Boolean = { true },
      confirmText: () -> Boolean = { true }, confirmCaret: () -> Boolean = { true },
      read: () -> FocusedTextEdit.Selection? = { current }) =
      FocusedTextEdit.insert(text, read, permit, confirmText, { value ->
        writes++
        current = FocusedTextEdit.Selection(value, value.length, value.length, true)
        accepted
      }, caret, confirmCaret, { at ->
        selections++
        current = current?.copy(start = at, end = at)
        true
      })
  }

  @Test fun replacesAReversedSelectionAndContinuesAtTheCaret() {
    val editor = Editor("甲乙丙丁", 3, 1)
    assertEquals("yes", editor.insert("中文\n").executed)
    assertEquals("甲中文\n丁", editor.current!!.text)
    assertEquals(4, editor.current!!.start)
    assertEquals("yes", editor.insert("追加").executed)
    assertEquals("甲中文\n追加丁", editor.current!!.text)
    assertEquals(6, editor.current!!.end)
    assertEquals(2, editor.writes)
    assertEquals(2, editor.selections)
  }

  @Test fun appendingOrEnteringAtAnEmptyCursorNeverNeedsASecondAction() {
    for (text in listOf("", "原文")) {
      val editor = Editor(text, text.length)
      assertEquals("yes", editor.insert("末尾").executed)
      assertEquals(text + "末尾", editor.current!!.text)
      assertEquals(1, editor.writes)
      assertEquals(0, editor.selections)
    }
  }

  @Test fun missingFocusInvalidSelectionSurrogateSplitsAndOversizeFailBeforeDispatch() {
    for (editor in listOf(
      Editor("", 0).apply { current = null }, Editor("", -1), Editor("ab", 3),
      Editor("\uD840\uDC00", 1), Editor("字".repeat(2730), 0),
      Editor("middle", 2).apply { current = current?.copy(canSelect = false) },
    )) {
      assertEquals("no", editor.insert("文").executed)
      assertEquals(0, editor.writes)
    }
  }

  @Test fun rechecksFocusSelectionAndOriginalTextAfterPermission() {
    for (changed in listOf(null, FocusedTextEdit.Selection("ab", 2, 2, true),
      FocusedTextEdit.Selection("ac", 1, 1, true))) {
      val editor = Editor("ab", 1)
      assertEquals("focused-editor-changed", editor.insert("x", { editor.current = changed; true }).code)
      assertEquals(0, editor.writes)
    }
    val denied = Editor("ab", 1)
    assertEquals("no", denied.insert("x", { false }).executed)
    assertEquals(0, denied.writes)
  }

  @Test fun aLostReplyOrRevocationAfterWritingNeverRepeatsTheEditOrReportsNo() {
    val lost = Editor("", 0).apply { accepted = false }
    assertEquals("unknown", lost.insert("x").executed)
    assertEquals(1, lost.writes)
    val revoked = Editor("ab", 1)
    assertEquals("unknown", revoked.insert("x", caret = { false }).executed)
    assertEquals(1, revoked.writes)
    assertEquals(0, revoked.selections)
    val moved = Editor("ab", 1)
    assertEquals("unknown", moved.insert("x", caret = { moved.current = null; true }).executed)
    assertEquals(0, moved.selections)
  }

  @Test fun revocationDuringTheLastFocusReadStopsTextOrCaret() {
    for (changeAt in listOf(2, 4)) {
      val editor = Editor("ab", 1)
      var reads = 0
      val current = { reads < changeAt }
      val result = editor.insert("x", confirmText = current, confirmCaret = current,
        read = { reads++; editor.current })
      assertEquals(changeAt, reads)
      assertEquals(if (changeAt == 2) "no" else "unknown", result.executed)
      assertEquals(if (changeAt == 2) 0 else 1, editor.writes)
      assertEquals(0, editor.selections)
    }
  }

  @Test fun neitherAuthorizationCanBeReusedAndCaretRequiresAWrite() {
    val permit = FocusedEditPermit({ true }, { true })
    assertFalse(permit.caret())
    assertTrue(permit())
    assertFalse(permit())
    assertFalse(permit.caret())
    assertTrue(permit.confirmText())
    assertFalse(permit.confirmText())
    assertTrue(permit.caret())
    assertFalse(permit.caret())
    assertTrue(permit.confirmCaret())
    assertFalse(permit.confirmCaret())
    val denied = FocusedEditPermit({ false }, { true })
    assertFalse(denied())
    assertFalse(denied.caret())
    val closed = FocusedEditPermit({ true }, { true })
    assertTrue(closed())
    closed.close()
    assertFalse(closed.caret())
  }

  @Test fun shellInsertionRequiresLiveSupportOnTheExactAllocationIndependentOfLegacyText() {
    var now = 1000L
    val facts = NativeShizukuFacts(clock = { now })
    val token = facts.tokenAt(1)
    facts.onLink(token, true, true)
    facts.onGranted(token, true)
    facts.onBound(token, true)
    facts.onProbe(token, true, now)
    facts.onServerUid(token, 2000)
    facts.onCuaRealCapabilities(token, 6)
    assertEquals(0, cuaPassiveDisplayBits(64))
    assertEquals(2, cuaPassiveDisplayBits(66))
    assertEquals(70, cuaPassiveDisplayBits(70))
    facts.onDisplayCapabilities(token, mapOf(42 to DisplayCapabilities("virtual-1", 70, 7)))
    assertFalse(facts.permitsInsertion(0, "real", null, token))
    assertFalse(facts.permitsInsertion(42, "virtual-1", 8, token))
    assertFalse(facts.permitsInsertion(42, "virtual-2", 7, token))
    assertFalse(facts.permitsFocusedText(token, 42, "virtual-1"))
    assertTrue(facts.permitsInsertion(42, "virtual-1", 7, token))
    facts.onCuaRealCapabilities(token, 70)
    assertTrue(facts.permitsInsertion(0, "real", null, token))
    val observed = JSONObject().put("screens", JSONObject()
      .put("real", JSONObject().put("displayId", 0))
      .put("virtual-1", JSONObject().put("displayId", 42).put("allocationId", "7")))
    assertEquals(0, facts.insertionTargets(observed).length())
    val shell = facts.snapshotForAllocations(mapOf(42 to ("virtual-1" to 7L)))
    observed.put("shizuku", shell)
    val both = facts.insertionTargets(observed)
    assertEquals(0, both.getInt("real"))
    assertEquals(42, both.getInt("virtual-1"))
    val operations = shell.getJSONObject("displayOperations")
    val real = operations.remove("0")
    val virtualOnly = facts.insertionTargets(observed)
    assertFalse(virtualOnly.has("real"))
    assertEquals(42, virtualOnly.getInt("virtual-1"))
    operations.put("0", real)
    operations.remove("42")
    val realOnly = facts.insertionTargets(observed)
    assertEquals(0, realOnly.getInt("real"))
    assertFalse(realOnly.has("virtual-1"))
    operations.put("0", org.json.JSONArray(listOf("snapshot", "setText")))
    assertEquals(0, facts.insertionTargets(observed).length())
    now += 60_000
    assertFalse(facts.permitsInsertion(0, "real", null, token))
    assertFalse(facts.permitsInsertion(42, "virtual-1", 7, token))
  }
}
