package com.dsharnessmobile.shell

import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/** Check the chooser payload on Android, without launching a third-party app. */
@RunWith(AndroidJUnit4::class)
class ChangedFileChooserTest {
  @Suppress("DEPRECATION")
  @Test fun pythonFileIsSharedAsAReadableStreamAndOpenedAsData() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val directory = File(context.filesDir, "home/tmp")
    directory.mkdirs()
    val file = File.createTempFile("build_card ", ".py", directory)
    try {
      val bytes = "print('示例')\n".toByteArray()
      file.writeBytes(bytes)
      val uri = FileProvider.getUriForFile(context, context.packageName + ".fileprovider", file)
      val mime = FileExternalBridge.effectiveMime("", file.name)
      assertEquals("text/plain", mime)
      fun target(plan: FileExternalBridge.Plan): Intent {
        val chooser = FileExternalBridge.chooser(plan, plan.initial, "test")
        assertFalse(chooser.hasExtra(Intent.EXTRA_INITIAL_INTENTS))
        val intent = requireNotNull(chooser.getParcelableExtra<Intent>(Intent.EXTRA_INTENT))
        for (item in listOf(chooser, intent)) {
          assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, item.flags and
            (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
              Intent.FLAG_GRANT_PREFIX_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION))
          val clip = requireNotNull(item.clipData)
          assertEquals(1, clip.itemCount)
          assertEquals(uri, clip.getItemAt(0).uri)
          assertEquals(file.name, clip.description.label.toString())
        }
        assertEquals(mime, intent.type)
        return intent
      }
      val open = target(FileExternalBridge.openPlan(uri.toString(), mime, file.name))
      assertEquals(Intent.ACTION_VIEW, open.action)
      assertEquals(uri, open.data)
      assertFalse(open.hasExtra(Intent.EXTRA_STREAM))
      val share = target(FileExternalBridge.sharePlan(uri.toString(), mime, file.name))
      assertEquals(Intent.ACTION_SEND, share.action)
      assertNull(share.data)
      assertFalse(share.hasExtra(Intent.EXTRA_TEXT))
      val stream = requireNotNull(share.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
      assertEquals(uri, stream)
      assertArrayEquals(bytes, requireNotNull(context.contentResolver.openInputStream(stream)).use { it.readBytes() })
    } finally {
      file.delete()
    }
  }
}
