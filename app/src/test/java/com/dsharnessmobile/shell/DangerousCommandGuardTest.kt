package com.dsharnessmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 危险命令词法闸（[DangerousCommandGuard]）的判据测试。
 *
 * ## 本类必须能红（负控）
 *  1. **删掉引号剥离** → [quotedMentionsAreSafe] 红：`echo 'rm is bad'` 被误拦（弹窗疲劳）。
 *  2. **删掉替换段回扫** → [substitutionCarriesTheDanger] 红：`echo $(rm -rf x)` 放行（不可逆）。
 *  3. **把 chmod 无条件拦** → [plainChmodStaysSafe] 红：改一个脚本的可执行位也弹窗（过度拦截）。
 *  4. **开关关闭仍拦** → [guardOffMeansNoPrompt] 红：用户显式关闭后弹窗仍出现。
 *
 * 方向性：宁可多问（多一次点击）不可放行（不可逆）——rm/mv/curl 全形态进闭集是刻意的。
 */
class DangerousCommandGuardTest {

  // ── 危险闭集：必须拦 ────────────────────────────────────────────────────────

  @Test
  fun rmInAnyShapePrompts() {
    for (cmd in listOf("rm x", "rm -r x", "rm -rf /tmp/x", "rm  --force x", "rm")) {
      val v = DangerousCommandGuard.inspect(cmd)
      assertTrue("rm should prompt: $cmd", v.dangerous)
      assertEquals(DangerousCommandGuard.Reason.DELETE, v.reason)
      assertEquals("rm", v.token)
    }
  }

  @Test
  fun mvPrompts() {
    val v = DangerousCommandGuard.inspect("mv a b")
    assertTrue(v.dangerous)
    assertEquals(DangerousCommandGuard.Reason.MOVE, v.reason)
  }

  @Test
  fun networkFetchPrompts() {
    for (cmd in listOf("curl http://example.com", "curl -o out http://x", "wget http://example.com")) {
      val v = DangerousCommandGuard.inspect(cmd)
      assertTrue("$cmd should prompt", v.dangerous)
      assertEquals(DangerousCommandGuard.Reason.NETWORK_FETCH, v.reason)
    }
  }

  @Test
  fun rawWriteAndFormatPrompt() {
    assertEquals(DangerousCommandGuard.Reason.RAW_WRITE, DangerousCommandGuard.inspect("dd if=a of=b").reason)
    assertEquals(DangerousCommandGuard.Reason.FORMAT, DangerousCommandGuard.inspect("mkfs.ext4 /dev/x").reason)
    assertEquals(DangerousCommandGuard.Reason.FORMAT, DangerousCommandGuard.inspect("mkfs /dev/x").reason)
  }

  @Test
  fun powerFamilyPrompts() {
    for (cmd in listOf("shutdown now", "reboot", "poweroff", "halt")) {
      assertTrue("$cmd should prompt", DangerousCommandGuard.inspect(cmd).dangerous)
    }
  }

  @Test
  fun recursivePermissionChangePrompts() {
    for (cmd in listOf("chmod -R 777 /x", "chmod 755 -R /x", "chown -R user /x", "chmod -rwx a")) {
      val v = DangerousCommandGuard.inspect(cmd)
      assertTrue("$cmd should prompt", v.dangerous)
      assertEquals(DangerousCommandGuard.Reason.RECURSIVE_PERMS, v.reason)
    }
  }

  /** 负控 3：不带 -R 的 chmod/chown 是常规操作，不拦。 */
  @Test
  fun plainChmodStaysSafe() {
    assertFalse(DangerousCommandGuard.inspect("chmod +x script.sh").dangerous)
    assertFalse(DangerousCommandGuard.inspect("chown user file").dangerous)
  }

  /** 负控 2：命令替换里的危险命令仍要拦（藏在无害语句里的执行）。 */
  @Test
  fun substitutionCarriesTheDanger() {
    val paren = DangerousCommandGuard.inspect("echo \$(rm -rf x)")
    assertTrue("\$(rm) should prompt", paren.dangerous)
    assertEquals(DangerousCommandGuard.Reason.DELETE, paren.reason)
    val backtick = DangerousCommandGuard.inspect("echo `rm x`")
    assertTrue("backtick rm should prompt", backtick.dangerous)
    assertEquals(DangerousCommandGuard.Reason.DELETE, backtick.reason)
  }

  /** 多段命令：任何一段命中即拦。 */
  @Test
  fun anySegmentBeingDangerousPrompts() {
    assertTrue(DangerousCommandGuard.inspect("echo hi && rm x").dangerous)
    assertTrue(DangerousCommandGuard.inspect("cat a; mv b c").dangerous)
    assertTrue(DangerousCommandGuard.inspect("ls | curl http://x").dangerous)
    assertTrue(DangerousCommandGuard.inspect("ls\nrm x").dangerous)
  }

  /** 前缀穿透：环境变量赋值与包装词不改变真命令。 */
  @Test
  fun prefixesDoNotHideTheCommand() {
    for (cmd in listOf("FOO=1 rm x", "sudo rm x", "nohup mv a b", "env FOO=1 rm x", "nice -n 5 rm x", "find . | xargs rm")) {
      val v = DangerousCommandGuard.inspect(cmd)
      assertTrue("$cmd should prompt", v.dangerous)
    }
  }

  // ── 安全面：不得误拦 ────────────────────────────────────────────────────────

  /** 负控 1：引号里的提及不是执行。 */
  @Test
  fun quotedMentionsAreSafe() {
    assertFalse(DangerousCommandGuard.inspect("echo 'rm is bad'").dangerous)
    assertFalse(DangerousCommandGuard.inspect("echo \"backup with mv below\"").dangerous)
    assertFalse(DangerousCommandGuard.inspect("grep '\\d+' file").dangerous)
  }

  @Test
  fun everydayCommandsStaySafe() {
    val safe = listOf(
      "ls", "ls -la", "cat file.txt", "echo hello", "npm install", "git status",
      "python x.py", "node app.js", "vim file", "cd /tmp", "pwd", "df -h", "uname -a", "ps",
      "find . | xargs ls", "cat my-rm-notes.txt", "echo \$(ls)", "tail -n 20 engine.log",
    )
    for (cmd in safe) {
      assertFalse("safe command should not prompt: $cmd", DangerousCommandGuard.inspect(cmd).dangerous)
    }
  }

  /** 近形词不拦：rmdir 只删空目录、rindex 不是 rm（前缀完整词匹配，不是子串）。 */
  @Test
  fun nearMissTokensStaySafe() {
    assertFalse(DangerousCommandGuard.inspect("rmdir empty").dangerous)
    assertFalse(DangerousCommandGuard.inspect("mvn package").dangerous)
    assertFalse(DangerousCommandGuard.inspect("curlx arg").dangerous)
  }

  // ── 边界 ────────────────────────────────────────────────────────────────────

  @Test
  fun emptyAndDegenerateInputsAreSafe() {
    for (cmd in listOf("", "   ", "\n", "# comment", "|", "&&", "ls |")) {
      assertFalse(DangerousCommandGuard.inspect(cmd).dangerous)
    }
    val none = DangerousCommandGuard.inspect("ls")
    assertFalse(none.dangerous)
    assertNull(none.reason)
    assertNull(none.token)
  }

  /** 闸关闭时一律不弹窗（开关语义先于判据）。 */
  @Test
  fun guardOffMeansNoPrompt() {
    assertFalse(DangerousCommandGuard.shouldPrompt("rm -rf x", false))
    assertTrue(DangerousCommandGuard.shouldPrompt("rm -rf x", true))
    assertFalse(DangerousCommandGuard.shouldPrompt("ls", true))
  }

  // ── 文案：双语闭集 + 无内部码 + 无波斯语 ─────────────────────────────────────

  /** 波斯文字符区间（Arabic script）。UI 字符串闭集 = zh + en，第三方语言一律不得出现。 */
  private val persianRe = Regex("[\\u0600-\\u06FF\\u0750-\\u077F\\uFB50-\\uFDFF\\uFE70-\\uFEFF]")

  @Test
  fun approvalCopyIsBilingualInBothDirections() {
    for (reason in DangerousCommandGuard.Reason.entries) {
      val zh = DangerousCommandGuard.approvalBody(reason, "rm", english = false)
      val en = DangerousCommandGuard.approvalBody(reason, "rm", english = true)
      assertTrue("zh copy missing for $reason", zh.isNotBlank())
      assertTrue("en copy missing for $reason", en.isNotBlank())
      assertTrue("en must differ from zh for $reason", zh != en)
      assertFalse(persianRe.containsMatchIn(zh))
      assertFalse(persianRe.containsMatchIn(en))
      // 枚举名/内部 key 不上屏（DELETE/NETWORK_FETCH 这类机器词不得出现）。
      assertFalse(en.contains(reason.name))
      assertFalse(zh.contains(reason.name))
    }
    for (fn in listOf(
      DangerousCommandGuard::approvalTitle,
      DangerousCommandGuard::approveLabel,
      DangerousCommandGuard::denyLabel,
      DangerousCommandGuard::denialNotice,
    )) {
      val zh = fn(false)
      val en = fn(true)
      assertTrue(zh.isNotBlank()); assertTrue(en.isNotBlank())
      assertTrue(zh != en)
      assertFalse(persianRe.containsMatchIn(zh + en))
    }
  }

  /** 弹窗正文必须包含命令词（用户得知道在批准什么）；截断上限存在。 */
  @Test
  fun bodyShowsTheCommandToken() {
    val en = DangerousCommandGuard.approvalBody(DangerousCommandGuard.Reason.DELETE, "rm", english = true)
    val zh = DangerousCommandGuard.approvalBody(DangerousCommandGuard.Reason.DELETE, "rm", english = false)
    assertTrue(en.contains("rm"))
    assertTrue(zh.contains("rm"))
    assertTrue(DangerousCommandGuard.COMMAND_SNIPPET_LIMIT > 0)
  }
}
