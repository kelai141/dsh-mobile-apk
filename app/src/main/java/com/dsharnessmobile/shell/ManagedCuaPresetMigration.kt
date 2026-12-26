package com.dsharnessmobile.shell

import android.system.Os
import java.io.DataInputStream
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest

/** Old builds wrote a stock skill before discovering the missing standard composition.
 * The preset scanner reports every such directory as broken. Keep the exact tree for recovery. */
internal object ManagedCuaPresetMigration {
  private const val BACKUP = ".phone-control-preset-code93-backup"
  // Pin the old UTF-8 bytes, including the leading newline, independently of future seed edits.
  private const val SKILL_BYTES = 641
  private const val SKILL_SHA256 = "7c7c47fe22c4aacaa12ca7407e20080dc64d25a7259b319db57c64cee7952bc3"

  @Synchronized
  fun archiveIfStock(privateDsh: File, linkCount: (Path) -> Long = { Os.lstat(it.toString()).st_nlink }) {
    val dsh = privateDsh.toPath()
    val presets = dsh.resolve(".agent-presets")
    val source = presets.resolve("phone-control")
    val backup = dsh.resolve(BACKUP)
    val home = dsh.parent ?: return
    val files = home.parent ?: return
    if (!plainDirectories(files, home, dsh, presets, source) || !Files.notExists(backup, NOFOLLOW_LINKS)) return
    val skills = source.resolve("skills")
    val phone = skills.resolve("phone-control")
    val skill = phone.resolve("SKILL.md")
    if (!plainDirectories(skills, phone) || !Files.isRegularFile(skill, NOFOLLOW_LINKS)) return
    fun onlySkill() = onlyChild(source, skills) && onlyChild(skills, phone) && onlyChild(phone, skill)
    if (!onlySkill()) return

    val profiles = dsh.resolve("profiles")
    val web = profiles.resolve("web")
    if (!plainDirectories(profiles, web)) return
    val patch = readPlainFile(web.resolve("cordis.patch.yml"), 512 * 1024, linkCount) ?: return
    if (!FactoryProfilePatch.hasManagedPhoneMount(patch.toString(Charsets.UTF_8))) return
    val bytes = readPlainFile(skill, SKILL_BYTES, linkCount) ?: return
    if (bytes.size != SKILL_BYTES) return
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    if (digest != SKILL_SHA256) return

    // Repeat the shape check after I/O. Move within the same private filesystem without
    // REPLACE_EXISTING or ATOMIC_MOVE (which can silently replace an existing target).
    if (!plainDirectories(files, home, dsh, presets, source, skills, phone) || !onlySkill()) return
    if (!Files.isRegularFile(skill, NOFOLLOW_LINKS) || !Files.notExists(backup, NOFOLLOW_LINKS)) return
    Files.move(source, backup)
  }

  private fun plainDirectories(vararg paths: Path) = paths.all { Files.isDirectory(it, NOFOLLOW_LINKS) }

  private fun onlyChild(parent: Path, child: Path) =
    Files.newDirectoryStream(parent).use { it.singleOrNull()?.fileName?.toString() == child.fileName.toString() }

  private fun readPlainFile(path: Path, limit: Int, linkCount: (Path) -> Long): ByteArray? {
    if (!Files.isRegularFile(path, NOFOLLOW_LINKS)) return null
    val attrs = Files.readAttributes(path, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
    if (!attrs.isRegularFile || attrs.size() !in 1L..limit.toLong() || linkCount(path) != 1L) return null
    val bytes = ByteArray(attrs.size().toInt())
    DataInputStream(Files.newInputStream(path, NOFOLLOW_LINKS)).use {
      it.readFully(bytes)
      if (it.read() != -1) return null
    }
    return bytes
  }
}
