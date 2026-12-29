package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for OverlayMarkdown table-cell inline projection parity and UTF-16 safety.
 */
class OverlayMarkdownTableCellTest {

  @Test
  fun tableCellsKeepUnsafeSchemesAndImagesLiteralLikeBodyMarkdown() {
    for (uri in listOf("javascript:alert(1)", "data:text/html,evil", "intent://evil", "file:///private")) {
      val doc = OverlayMarkdown.parse("| Action |\n| --- |\n| [tap]($uri) |")
      assertTrue(
        "unsafe URI scheme in table cell must stay literal instead of collapsing to label: ${doc.text}",
        doc.text.contains("[tap]($uri)"),
      )
    }
    val imgDoc = OverlayMarkdown.parse("| Preview |\n| --- |\n| ![alt](https://example.test/a.png) |")
    assertTrue(
      "image syntax in table cell must remain literal Markdown: ${imgDoc.text}",
      imgDoc.text.contains("![alt](https://example.test/a.png)"),
    )
    val mailtoDoc = OverlayMarkdown.parse("| Contact |\n| --- |\n| [mail](mailto:ops@example.test) |")
    assertTrue(
      "mailto link in table cell should retain destination like body: ${mailtoDoc.text}",
      mailtoDoc.text.contains("mail (mailto:ops@example.test)"),
    )
  }

  @Test
  fun tableCellsPreserveSnakeCaseCodeSpansAndBackslashes() {
    val doc = OverlayMarkdown.parse(
      "| Identifier | Code | Path |\n" +
        "| --- | --- | --- |\n" +
        "| foo_bar_baz | `a_b_c` | C:\\Users\\test |",
    )
    assertTrue("snake_case must not be stripped by emphasis in table cell: ${doc.text}", doc.text.contains("foo_bar_baz"))
    assertTrue("inline code span must strip backticks and protect inner underscores: ${doc.text}", doc.text.contains("a_b_c"))
    assertFalse("inline code span must not leak raw backticks: ${doc.text}", doc.text.contains("`"))
    assertTrue("non-punctuation backslashes in Windows path must survive: ${doc.text}", doc.text.contains("C:\\Users\\test"))
  }

  @Test
  fun inlineCodeClosesOnlyAtAnEqualLengthRunInCellsAndParagraphs() {
    for ((source, expected) in listOf(
      "`a``b`" to "a``b",
      "``a`b```c``" to "a`b```c",
      "`a``b" to "`a``b",
    )) {
      val table = OverlayMarkdown.parse("| Col |\n| --- |\n| $source |")
      assertEquals(expected, table.text.lines().last().trimEnd())
      assertEquals(expected, OverlayMarkdown.parse(source).text)
    }
  }

  @Test
  fun tableCellsNeverSplitSurrogatePairAtMaxCellCharsBoundary() {
    val prefix = "a".repeat(119)
    val doc = OverlayMarkdown.parse("| Col |\n| --- |\n| ${prefix}😀tail |")
    val lastLine = doc.text.lines().last().trimEnd()
    assertEquals(prefix, lastLine)
    assertFalse("table cell truncation must never leave a dangling high surrogate", lastLine.any { it.isHighSurrogate() })
  }
}
