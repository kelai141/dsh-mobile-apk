package com.dsharnessmobile.shell

import java.io.File
import java.nio.file.Files
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 手机存储桥（[StorageMount]）纯判据测试。
 *
 * ## 本类必须能红（负控）
 *  1. **删掉「只在符号链接时才删」的守卫** → [realDirectoryAtLinkPathIsNeverTouched] 红：
 *     挂点路径被同名真实目录占用时，任何「清了再建」的写法都会删掉用户数据。
 *  2. **把 env 贡献改成只看偏好不看目录在场** → [missingTargetContributesNoEnv] 红：
 *     环境变量指向不存在的目录等于骗脚本。
 *  3. **文案改成单语** → [gateCopyIsBilingualInBothDirections] 红（zh/en 两份都非空且互不相同）。
 *
 * ## JVM 可测边界
 * android.system.Os 在 JVM 不存在：链接创建经 [StorageMount.symlinkFactory] 接缝注入
 * Files.createSymbolicLink 替身（真实符号链接语义，含悬空目标）。测试结束恢复生产默认。
 */
class StorageMountTest {

  private val tempRoot: File = Files.createTempDirectory("dsh-storage-mount-test").toFile()
  private val home: File = File(tempRoot, "home")

  private val jvmSymlinkFactory: (String, String) -> Boolean = { target, link ->
    try {
      Files.createSymbolicLink(java.nio.file.Path.of(link), java.nio.file.Path.of(target))
      true
    } catch (_: Throwable) {
      false
    }
  }

  @After
  fun restoreProductionSeams() {
    StorageMount.symlinkFactory = { target, link ->
      try {
        android.system.Os.symlink(target, link)
        true
      } catch (_: Throwable) {
        false
      }
    }
  }

  private fun targetDir(): File = File(tempRoot, "Download").apply { mkdirs() }

  // ── linkDecision 矩阵 ──────────────────────────────────────────────────────

  @Test
  fun disabledWithExistingLinkRemovesIt() {
    val decision = StorageMount.linkDecision(
      enabled = false, target = "/storage/emulated/0/Download", targetIsDirectory = true,
      linkExists = true, linkIsSymlink = true, linkTarget = "/storage/emulated/0/Download",
    )
    assertEquals(StorageMount.LinkDecision.REMOVE, decision)
  }

  @Test
  fun disabledWithoutLinkDoesNothing() {
    val decision = StorageMount.linkDecision(
      enabled = false, target = "", targetIsDirectory = false,
      linkExists = false, linkIsSymlink = false, linkTarget = null,
    )
    assertEquals(StorageMount.LinkDecision.NONE, decision)
  }

  @Test
  fun enabledWithMissingTargetRemovesStaleLink() {
    val decision = StorageMount.linkDecision(
      enabled = true, target = "/storage/emulated/0/Gone", targetIsDirectory = false,
      linkExists = true, linkIsSymlink = true, linkTarget = "/storage/emulated/0/Gone",
    )
    assertEquals(StorageMount.LinkDecision.REMOVE, decision)
  }

  @Test
  fun enabledWithTargetAndNoLinkCreatesIt() {
    val decision = StorageMount.linkDecision(
      enabled = true, target = "/storage/emulated/0/Download", targetIsDirectory = true,
      linkExists = false, linkIsSymlink = false, linkTarget = null,
    )
    assertEquals(StorageMount.LinkDecision.CREATE, decision)
  }

  @Test
  fun enabledWithAlreadyCorrectLinkDoesNothing() {
    val decision = StorageMount.linkDecision(
      enabled = true, target = "/storage/emulated/0/Download", targetIsDirectory = true,
      linkExists = true, linkIsSymlink = true, linkTarget = "/storage/emulated/0/Download",
    )
    assertEquals(StorageMount.LinkDecision.NONE, decision)
  }

  @Test
  fun staleSymlinkTargetIsReplaced() {
    val decision = StorageMount.linkDecision(
      enabled = true, target = "/storage/emulated/0/Download", targetIsDirectory = true,
      linkExists = true, linkIsSymlink = true, linkTarget = "/storage/emulated/0/Old",
    )
    assertEquals(StorageMount.LinkDecision.CREATE, decision)
  }

  /** 负控 1 的判据面：挂点被真实目录占用 → 决策必须是 NONE（执行面因此永不删用户数据）。 */
  @Test
  fun realDirectoryAtLinkPathIsNeverTouched() {
    val decision = StorageMount.linkDecision(
      enabled = true, target = "/storage/emulated/0/Download", targetIsDirectory = true,
      linkExists = true, linkIsSymlink = false, linkTarget = null,
    )
    assertEquals(StorageMount.LinkDecision.NONE, decision)
  }

  // ── envContribution ────────────────────────────────────────────────────────

  @Test
  fun enabledAndPresentTargetContributesEnv() {
    val env = StorageMount.envContribution(true, "/storage/emulated/0/Download", true)
    assertEquals("/storage/emulated/0/Download", env[StorageMount.ENV_NAME])
    assertEquals(1, env.size)
  }

  /** 负控 2：目标不在场不注入（env 指向不存在的目录等于骗脚本）。 */
  @Test
  fun missingTargetContributesNoEnv() {
    assertTrue(StorageMount.envContribution(true, "/storage/emulated/0/Gone", false).isEmpty())
  }

  @Test
  fun disabledOrEmptyTargetContributesNoEnv() {
    assertTrue(StorageMount.envContribution(false, "/storage/emulated/0/Download", true).isEmpty())
    assertTrue(StorageMount.envContribution(true, "", true).isEmpty())
  }

  // ── applyLinkDecision 执行面（真实 JVM 符号链接） ────────────────────────────

  @Test
  fun createThenRemoveRoundTripOnRealFilesystem() {
    val target = targetDir()
    StorageMount.symlinkFactory = jvmSymlinkFactory
    val created = StorageMount.applyLinkDecision(
      home, StorageMount.LinkDecision.CREATE, target.absolutePath, StorageMount.symlinkFactory,
    )
    assertEquals("created", created)
    val link = StorageMount.linkPath(home)
    assertTrue(Files.isSymbolicLink(link.toPath()))
    assertEquals(target.absolutePath, StorageMount.readSymlinkTarget(link))
    val removed = StorageMount.applyLinkDecision(
      home, StorageMount.LinkDecision.REMOVE, target.absolutePath, StorageMount.symlinkFactory,
    )
    assertEquals("removed", removed)
    assertFalse(link.exists())
    // 目标内容原封不动：链接只是入口，删除入口不动数据。
    assertTrue(target.isDirectory)
  }

  @Test
  fun removeAlsoClearsDanglingSymlink() {
    val link = StorageMount.linkPath(home)
    home.mkdirs()
    // 目标不存在 → 悬空符号链接（Files.createSymbolicLink 允许指向不存在的路径）。
    Files.createSymbolicLink(link.toPath(), java.nio.file.Path.of(tempRoot.resolve("gone").absolutePath))
    assertTrue(Files.isSymbolicLink(link.toPath()))
    assertFalse(link.exists()) // File.exists 对悬空链接为 false——清理判据不能只看它
    val result = StorageMount.applyLinkDecision(home, StorageMount.LinkDecision.REMOVE, "", StorageMount.symlinkFactory)
    assertEquals("removed", result)
    assertFalse(Files.isSymbolicLink(link.toPath()))
  }

  /** 负控 1 的执行面：决策层已挡住 NONE，这里验证执行面对 REMOVE 只摘链接本身。 */
  @Test
  fun removeNeverDeletesRealDirectoryContent() {
    val occupied = File(home, StorageMount.LINK_NAME).apply { mkdirs() }
    File(occupied, "user-file.txt").writeText("keep me")
    val result = StorageMount.applyLinkDecision(home, StorageMount.LinkDecision.REMOVE, "", StorageMount.symlinkFactory)
    // 执行面按决策执行 REMOVE：链接路径上是真实目录时 delete() 失败（目录非空）→ skip，内容保留。
    assertEquals("skip", result)
    assertTrue(occupied.isDirectory)
    assertEquals("keep me", File(occupied, "user-file.txt").readText())
  }

  @Test
  fun readSymlinkTargetReturnsNullForPlainEntry() {
    home.mkdirs()
    val plain = File(home, StorageMount.LINK_NAME).apply { writeText("not a link") }
    assertNull(StorageMount.readSymlinkTarget(plain))
    assertNull(StorageMount.readSymlinkTarget(File(home, "absent")))
  }

  // ── stateJson ──────────────────────────────────────────────────────────────

  @Test
  fun stateSnapshotCarriesEveryFact() {
    val json = JSONObject(
      StorageMount.stateJson(
        enabled = true, path = "/storage/emulated/0/Download", probe = StorageMount.PROBE_PASS,
        allFilesAccess = true, linkPresent = true, linkOk = true, pendingPick = false,
      ),
    )
    assertTrue(json.getBoolean("ok"))
    assertTrue(json.getBoolean("enabled"))
    assertEquals("/storage/emulated/0/Download", json.getString("path"))
    assertEquals(StorageMount.PROBE_PASS, json.getString("probe"))
    assertTrue(json.getBoolean("allFilesAccess"))
    assertTrue(json.getBoolean("linkPresent"))
    assertTrue(json.getBoolean("linkOk"))
    assertFalse(json.getBoolean("pendingPick"))
  }

  // ── 弹窗文案：双语闭集 + 无内部码 + 无波斯语 ────────────────────────────────

  /** 波斯文字符区间（Arabic script）。UI 字符串闭集 = zh + en，第三方语言一律不得出现。 */
  private val persianRe = Regex("[\\u0600-\\u06FF\\u0750-\\u077F\\uFB50-\\uFDFF\\uFE70-\\uFEFF]")

  @Test
  fun readWriteThroughMountPointRoundTrip() {
    // 功能模拟：挂点建好后，经 ~/phone-storage 读写一个测试文件（与引擎/控制台经符号链接
    // 访问手机文件夹同一条路径语义）；空目录、读回、经挂点删除都走一遍。
    val target = targetDir()
    StorageMount.symlinkFactory = jvmSymlinkFactory
    StorageMount.applyLinkDecision(home, StorageMount.LinkDecision.CREATE, target.absolutePath, StorageMount.symlinkFactory)
    val mount = StorageMount.linkPath(home)
    assertTrue(Files.isSymbolicLink(mount.toPath()))
    val through = File(mount, ".dsh-mount-probe.txt")
    through.writeText("hello from harness")
    assertEquals("hello from harness", through.readText())
    assertEquals("hello from harness", File(target, ".dsh-mount-probe.txt").readText())
    through.delete()
    assertFalse(through.exists())
    assertFalse(File(target, ".dsh-mount-probe.txt").exists())
  }

  /** 空目录也能当挂点目标（边界：目标存在但没有任何内容）。 */
  @Test
  fun emptyTargetDirectoryStillBridges() {
    val empty = File(tempRoot, "empty-dir").apply { mkdirs() }
    val decision = StorageMount.linkDecision(
      enabled = true, target = empty.absolutePath, targetIsDirectory = true,
      linkExists = false, linkIsSymlink = false, linkTarget = null,
    )
    assertEquals(StorageMount.LinkDecision.CREATE, decision)
    assertTrue(StorageMount.envContribution(true, empty.absolutePath, true).isNotEmpty())
  }

  @Test
  fun gateCopyIsBilingualInBothDirections() {
    for (verdict in WorkspacePickVerdict.entries) {
      val zh = StorageMount.gateDialogMessage(verdict, "/storage/emulated/0/Download", english = false)
      val en = StorageMount.gateDialogMessage(verdict, "/storage/emulated/0/Download", english = true)
      if (verdict == WorkspacePickVerdict.PROCEED) {
        assertEquals("", zh)
        assertEquals("", en)
        continue
      }
      assertTrue("zh copy missing for $verdict", zh.isNotBlank())
      assertTrue("en copy missing for $verdict", en.isNotBlank())
      assertTrue("en copy must differ from zh for $verdict", zh != en)
      assertFalse(persianRe.containsMatchIn(zh))
      assertFalse(persianRe.containsMatchIn(en))
    }
    assertTrue(StorageMount.gateDialogTitle(false).isNotBlank())
    assertTrue(StorageMount.gateDialogTitle(true).isNotBlank())
    assertFalse(StorageMount.gateDialogTitle(false) == StorageMount.gateDialogTitle(true))
  }

  /** 内部错误码/引擎原串不得上屏（WorkspacePickGate 同纪律）。 */
  @Test
  fun gateCopyNeverExposesInternalCodes() {
    for (verdict in WorkspacePickVerdict.entries) {
      for (english in booleanArrayOf(false, true)) {
        val text = StorageMount.gateDialogMessage(verdict, "/storage/emulated/0/x", english)
        assertFalse(text.contains("EACCES"))
        assertFalse(text.contains("workspace/invalid-path"))
        assertFalse(text.contains("probe-fail"))
        assertFalse(text.contains("pick-started"))
      }
    }
  }

  @Test
  fun gateDialogPrimaryFollowsRoute() {
    // 参数语义不同源：WorkspacePickGate.primaryActionLabel(route, **zh**)，
    // StorageMount.gateDialogPrimary(route, **english**)——同一语言方向两者取相反布尔。
    // 这条对齐断言钉住「文案与工作区选择同一份」，改文案必须两边同步。
    assertEquals(
      WorkspacePickGate.primaryActionLabel(WorkspacePickRoute.ALL_FILES_ACCESS_SCREEN, true),
      StorageMount.gateDialogPrimary(WorkspacePickRoute.ALL_FILES_ACCESS_SCREEN, false),
    )
    assertEquals(
      WorkspacePickGate.primaryActionLabel(WorkspacePickRoute.CHOOSE_AGAIN, false),
      StorageMount.gateDialogPrimary(WorkspacePickRoute.CHOOSE_AGAIN, true),
    )
    assertEquals("", StorageMount.gateDialogPrimary(WorkspacePickRoute.PROCEED, true))
  }
}
