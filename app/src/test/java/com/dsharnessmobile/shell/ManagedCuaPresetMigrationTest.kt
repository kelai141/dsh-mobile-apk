package com.dsharnessmobile.shell

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import org.junit.Assert.*
import org.junit.Assume.assumeNoException
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ManagedCuaPresetMigrationTest {
  @get:Rule val temp = TemporaryFolder()
  private val managed = """
    - insert:
        - id: android-phone-control
          name: '@dsh-android/dsh-android-phone-control'
          config:
            androidCuaProfile: managed-rc2
            screenId: virtual-1
    - id: ui-cua
      disabled: true
    - id: cua-runtime
      disabled: true
  """.trimIndent() + "\n"

  // The original seed is a raw Kotlin string, including the leading and trailing newlines.
  private val stock = """
---
name: phone-control
description: 使用原生手机控制工具读取界面、操作并核对结果。
---
会话需有完全权限，手机控制设置需开放目标屏幕。
android_screen_list 返回可访问屏幕；后续操作使用其中的 screenId。
优先读取 android_ui_dump，使用本次树中的 ref 操作；特殊界面可用截图和屏幕实际坐标。
android_ui_input 是唯一文本输入工具，可指定 ref 或使用当前焦点；clear 默认替换，false 追加。
截图与局部阅读直接返回图片，无需再次 read。检查工具回执，结果不确定时先观察界面再决定下一步。
""".toByteArray()

  private inner class Case {
    val home = temp.newFolder().resolve("home")
    val dsh = home.resolve(".dsh")
    val profiles = dsh.resolve("profiles")
    val web = profiles.resolve("web")
    val profile = web.resolve("cordis.patch.yml")
    val presets = dsh.resolve(".agent-presets")
    val source = presets.resolve("phone-control")
    val backup = dsh.resolve(".phone-control-preset-code93-backup")
    val skills = source.resolve("skills")
    val phone = skills.resolve("phone-control")
    val relative = "skills/phone-control/SKILL.md"
    val skill = source.resolve(relative)

    init {
      phone.mkdirs()
      skill.writeBytes(stock)
      web.mkdirs()
      profile.writeText(managed)
    }

    fun migrate(links: (Path) -> Long = { 1L }) = ManagedCuaPresetMigration.archiveIfStock(dsh, links)
    fun untouched() {
      assertArrayEquals(stock, skill.readBytes())
      assertFalse(Files.exists(backup.toPath(), NOFOLLOW_LINKS))
    }
  }

  @Test fun exactOrphanMovesOnceOutsideScannerAndIsRecoverable() = with(Case()) {
    val other = presets.resolve("custom").apply { mkdir() }.resolve("preset.yml")
    other.writeText("custom")
    val patch = "# other settings\n" + managed.replace("\n", "\r\n")
    profile.writeText(patch)
    migrate()
    migrate()
    assertFalse(source.exists())
    assertArrayEquals(stock, backup.resolve(relative).readBytes())
    assertEquals(patch, profile.readText())
    assertEquals("custom", other.readText())
    Files.move(backup.toPath(), source.toPath())
    untouched()
  }

  @Test fun noCreationOnCleanInstallAndNoMoveOfPartialDirectories() = with(Case()) {
    assertTrue(skill.delete())
    migrate()
    assertTrue(phone.isDirectory)
    assertFalse(backup.exists())
    assertTrue(phone.delete())
    assertTrue(skills.delete())
    assertTrue(source.delete())
    assertTrue(presets.delete())
    migrate()
    assertFalse(presets.exists())
    assertFalse(backup.exists())
  }

  @Test fun oldFactoryMountUpgradesBeforeRecoveryWithoutChangingTheWebPatch() = with(Case()) {
    val comparison = managed.replace("managed-rc2", "virtual-rc2")
    profile.writeText(comparison)
    migrate()
    untouched()
    val merged = FactoryProfilePatch.merge(profile.readText(), managed).text
    assertEquals(managed, merged)
    profile.writeText(merged)
    migrate()
    assertFalse(source.exists())
    assertArrayEquals(stock, backup.resolve(relative).readBytes())
    assertEquals(managed, profile.readText())
  }

  @Test fun disabledDuplicateComparisonOrCustomMountsAreNeverChanged() {
    for (patch in listOf("", "[]", managed.replace("managed-rc2", "virtual-rc2"),
        managed.replace("virtual-1", "virtual-2"), managed.replace("      config:", "      disabled: true\n      config:"),
        managed.replace("phone-control'", "other'"), managed.replace("disabled: true", "disabled: false"),
        managed.substringBefore("- id: ui-cua"), managed + managed, managed + " ".repeat(512 * 1024))) {
      with(Case()) {
        profile.writeText(patch)
        migrate()
        untouched()
        assertEquals(patch, profile.readText())
      }
    }
    with(Case()) {
      assertTrue(profile.delete())
      migrate()
      untouched()
      assertFalse(profile.exists())
    }
  }

  @Test fun completedOrExtendedPresetsAndAnyByteDifferenceArePreserved() {
    for (path in listOf("preset.yml", "agent.cordis.yml", ".notes", "skills/custom", "skills/phone-control/.extra")) {
      with(Case()) {
        val extra = source.resolve(path)
        extra.writeText("user data")
        migrate()
        untouched()
        assertEquals("user data", extra.readText())
      }
    }
    for (bytes in listOf(stock.copyOf().apply { this[0] = 32 }, stock.drop(1).toByteArray(), stock + 10)) {
      with(Case()) {
        skill.writeBytes(bytes)
        migrate()
        assertArrayEquals(bytes, skill.readBytes())
        assertFalse(backup.exists())
      }
    }
  }

  @Test fun existingDestinationAndNewlyArrivedUserDataArePreserved() {
    for (directory in listOf(false, true)) with(Case()) {
      if (directory) assertTrue(backup.mkdir()) else backup.writeText("already here")
      migrate()
      assertArrayEquals(stock, skill.readBytes())
      if (directory) assertTrue(backup.list()!!.isEmpty()) else assertEquals("already here", backup.readText())
    }
    with(Case()) {
      migrate { source.resolve("preset.yml").writeText("new"); 1L }
      untouched()
      assertEquals("new", source.resolve("preset.yml").readText())
    }
  }

  @Test fun noFollowAtEveryDirectoryAndFileAndNoDanglingDestinationReplacement() {
    val paths = listOf<Case.() -> File>({ home }, { dsh }, { presets }, { source }, { skills }, { phone },
      { skill }, { profiles }, { web }, { profile }, { backup })
    for (pick in paths) with(Case()) {
      val path = pick().toPath()
      val target = temp.newFolder().resolve("original").toPath()
      if (path != backup.toPath()) Files.move(path, target)
      try {
        Files.createSymbolicLink(path, target)
      } catch (e: java.nio.file.FileSystemException) {
        assumeNoException("This host does not allow symlink creation", e)
      }
      migrate()
      assertTrue(Files.isSymbolicLink(path))
      assertArrayEquals(stock, skill.readBytes())
      if (path != backup.toPath()) assertFalse(backup.exists())
    }
  }

  @Test fun hardLinksArePreserved() {
    for (isProfile in listOf(false, true)) with(Case()) {
      val other = temp.newFolder().resolve("hardlink").toPath()
      Files.createLink(other, (if (isProfile) profile else skill).toPath())
      migrate { if (Files.isSameFile(other, it)) 2L else 1L }
      untouched()
    }
  }
}
