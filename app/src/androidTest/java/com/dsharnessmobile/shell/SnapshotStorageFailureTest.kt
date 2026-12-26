package com.dsharnessmobile.shell

import android.system.ErrnoException
import android.system.OsConstants
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith

/** Use Android's actual errno constants. No disk-filling fixture is necessary. */
@RunWith(AndroidJUnit4::class)
class SnapshotStorageFailureTest {
  @Test fun onlyConfirmedWriteFailuresLeaveTheLedgerAlone() {
    val full = ErrnoException("write", OsConstants.ENOSPC)
    val wrapped = IOException("extract", full)
    val moved = SnapshotFsException("move", message = "swap", cause = wrapped)
    fun entry(t: Throwable) = SnapshotRefreshPolicy.failureEntry(null, "fp", t, EngineManager.hasNoSpaceErrno(t))
    assertNull(entry(wrapped))
    assertNull(entry(moved))
    assertSame(full, moved.cause?.cause)
    assertEquals(EngineManager.REFUSAL_STORAGE_FULL to false, EngineManager.refreshFailureState(wrapped))
    assertEquals("move" to false, EngineManager.refreshFailureState(moved))
    assertNull(SnapshotTransaction.spaceRefusal(wrapped))
    val expected = SnapshotRefreshPolicy.encode("fp", 1)
    assertEquals(expected, entry(IOException("ENOSPC", ErrnoException("write", OsConstants.EIO))))
    assertEquals(expected, entry(IOException("corrupt tar").apply { addSuppressed(full) }))
  }
}
