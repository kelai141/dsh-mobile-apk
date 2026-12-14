package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Test

class OverlayAttachmentPresentationTest {
  private val pending = OverlayAttachmentBus.Receipt("camera", "photo.jpg", "attachment-pending", "s", "req", setOf("old"))
  private val photo = OverlayPageHost.PageAttachment("photo.jpg", "image", "new")

  @Test fun wakeImmediatelyAndReadAgainWithoutWaitingForForeground() {
    assertEquals(listOf(0L, 250L, 500L, 1000L, 2000L, 5000L, 5000L), (0..6).map(::overlayReceiptDelay))
  }

  @Test fun pendingThenDraftThenReceiptShowsOneCard() {
    val requests = listOf(pending)
    assertEquals(requests, overlayPlaceholders(emptyList(), requests))
    for (status in listOf("", "uploading", "ready", "error")) {
      val drafts = listOf(photo.copy(status = status))
      assertEquals(1, drafts.size + overlayPlaceholders(drafts, requests).size)
      assertEquals(1, drafts.size + overlayPlaceholders(drafts, emptyList()).size)
    }
    assertEquals(listOf(pending), requests)
  }

  @Test fun priorDraftAndSimilarNamesCannotConsumePlaceholder() {
    val drafts = listOf(photo.copy(id = "old"), photo.copy(name = "photo (1).jpg"))
    assertEquals(listOf(pending), overlayPlaceholders(drafts, listOf(pending)))
  }

  @Test fun eachNewDraftReplacesAtMostOnePlaceholder() {
    val second = pending.copy(requestId = "second")
    val requests = listOf(pending, second, pending.copy(error = "picking"))
    assertEquals(listOf(second), overlayPlaceholders(listOf(photo), requests))
    assertEquals(0, overlayPlaceholders(listOf(photo, photo.copy(id = "another")), requests).size)
  }
}
