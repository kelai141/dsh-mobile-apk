package com.dsharnessmobile.shell

import org.junit.Assert.*
import org.junit.Test

class DirectoryPickStateTest {
  @Test fun successfulReprobeFreesTheSlotBeforeTheNextRequestAndOldTimeoutCannotFire() {
    val state = DirectoryPickState()
    val first = state.begin("one", state.document)!!
    first.path = "/storage/emulated/0/Documents"
    assertNull(state.resumeSettings())
    assertNull(state.begin("two", state.document))
    first.awaitingSettings = true
    assertSame(first, state.resumeSettings())
    assertNull(state.resumeSettings())
    assertTrue(state.finish(first))
    assertNull(first.path)
    val next = state.begin("two", state.document)!!
    assertFalse(state.finish(first))
    assertSame(next, state.current)
    assertTrue(state.finish(next))
    assertFalse(state.finish(next))
  }

  @Test fun bridgePostsAndResultsNeverCrossDocumentsEvenIfTheCallbackIdIsReused() {
    val state = DirectoryPickState()
    val oldDocument = state.document
    val old = state.begin("same", oldDocument)!!
    old.awaitingSettings = true
    state.invalidate()
    assertNull(state.resumeSettings())
    assertNull(state.begin("same", oldDocument))
    val current = state.begin("same", state.document)!!
    assertFalse(state.active(old))
    assertFalse(state.finish(old))
    assertTrue(state.active(current))
    assertTrue(state.finish(current))
  }
}
