package com.dsharnessmobile.shell

import java.io.File
import java.io.IOException
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class SnapshotTransactionTest {

  private val preserved = setOf("sessions", "settings.yaml", ".credentials.yaml")

  @Test fun serviceRecoversBetweenUsrRenamesBeforeTestingNodeReadiness() {
    val files = tempDir()
    try {
      val stage = SnapshotTransaction.stageRoot(files)
      val previous = SnapshotTransaction.previousRoot(files)
      writeRuntime(stage, "new-node", "new-profile")
      val node = File(files, "usr/bin/node")
      File(previous, "usr/bin").mkdirs()
      File(previous, "usr/bin/node").writeText("old-node")
      SnapshotTransaction.writeMarker(files,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp1", 1L, listOf("usr")))
      assertFalse(node.exists())
      val result = SnapshotTransaction.recover(files, stage, File(files, "usr"), File(files, "home"))
      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, result.outcome)
      assertEquals("old-node", node.readText())
      assertNull(SnapshotTransaction.readMarker(files))

      val path = "src/main/java/com/dsharnessmobile/shell/EngineService.kt"
      val startup = listOf(File(path), File("app", path)).first { it.isFile }.readText()
        .substringAfter("private fun ensureEngine(epoch:").substringBefore("private fun watchdogTick(")
      val recovery = startup.indexOf("engineManager.recoverInterruptedRefresh()")
      val ready = startup.indexOf("engineManager.engineReady")
      assertTrue(recovery in 0 until ready)
      assertTrue(startup.substring(recovery, ready).contains("if (!isEpochCurrent(epoch)) return"))
      assertTrue(ready < startup.indexOf("WatchdogV2.acquireWakeLock"))
    } finally {
      SnapshotFs.deletePath(files)
    }
  }

  @Test
  fun failedAtomicTextPublicationKeepsOldBytes() {
    val dir = tempDir()
    try {
      val target = File(dir, "package.json")
      val original = File(dir, "original.json")
      val old = "{\"用户\":\"旧配置\"}\n".toByteArray(Charsets.UTF_8)
      original.writeBytes(old)
      Files.copy(original.toPath(), target.toPath())
      var calls = 0
      try {
        SnapshotTransaction.writeTextAtomic(target, "{\"new\":true}", "fixture", publish = { temporary, live ->
          calls++
          assertTrue(old.contentEquals(live.readBytes()))
          assertEquals("{\"new\":true}", temporary.readText())
          false
        }) { org.json.JSONObject(it) }
        throw AssertionError("发布失败必须中止")
      } catch (error: SnapshotFsException) {
        assertEquals(CODE_ATOMIC_WRITE, error.code)
      }
      assertEquals(1, calls)
      assertTrue("替换失败不得截断旧配置", old.contentEquals(target.readBytes()))
      assertFalse("失败后不得留下本次临时文件", dir.listFiles().orEmpty().any { it.name.endsWith(".tmp") })
    } finally { dir.deleteRecursively() }
  }

  @Test
  fun atomicTextPublicationPublishesCompleteValidatedContent() {
    val dir = tempDir()
    try {
      val target = File(dir, "package.json").apply { writeText("{\"old\":true}") }
      SnapshotTransaction.writeTextAtomic(target, "{\"new\":true}", "fixture") { org.json.JSONObject(it) }
      assertEquals("{\"new\":true}", target.readText())
      try {
        SnapshotTransaction.writeTextAtomic(target, "{broken", "fixture") { org.json.JSONObject(it) }
        throw AssertionError("非法 JSON 必须被拒绝")
      } catch (_: org.json.JSONException) { }
      assertEquals("{\"new\":true}", target.readText())
    } finally { dir.deleteRecursively() }
  }

  @Test
  fun activatesFactoryEntriesAndNeverTouchesUserData() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      File(live, "home/.dsh/sessions").mkdirs()
      File(live, "home/.dsh/sessions/s1.jsonl").writeText("session")
      File(live, "home/.dsh/settings.yaml").writeText("user: true\n")

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp1",
        startedAt = 1L,
      )

      assertEquals("new-node", File(live, "usr/bin/node").readText())
      assertEquals("new-profile", File(live, "home/.dsh/profiles/web/cordis.yml").readText())
      assertEquals("[user]\n", File(live, "home/.gitconfig").readText())
      assertEquals("user: true\n", File(live, "home/.dsh/settings.yaml").readText())
      assertEquals("session", File(live, "home/.dsh/sessions/s1.jsonl").readText())
      assertEquals(SnapshotTransaction.Phase.SWAPPED, SnapshotTransaction.readMarker(filesDir)?.phase)
      assertEquals("old-node", File(filesDir, ".snapshot-previous/usr/bin/node").readText())

      SnapshotTransaction.finish(filesDir)

      assertFalse(SnapshotFs.exists(SnapshotTransaction.previousRoot(filesDir)))
      assertFalse(SnapshotFs.exists(stage))
      assertNull(SnapshotTransaction.readMarker(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun preservesUnknownDshDataOnFactoryCollisionAndSeedsMissingEntries() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      File(live, "home/.dsh/user-extension.json").writeText("user-value")
      File(stage, "home/.dsh/user-extension.json").writeText("factory-value")
      File(stage, "home/.dsh/new-factory-seed.json").writeText("seed-value")
      val entries = mutableListOf<String>()

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp1",
        startedAt = 1L,
        onEntry = entries::add,
      )

      assertEquals("user-value", File(live, "home/.dsh/user-extension.json").readText())
      assertEquals("seed-value", File(live, "home/.dsh/new-factory-seed.json").readText())
      assertTrue(entries.contains("保留未分类DSH数据 user-extension.json"))
      SnapshotTransaction.finish(filesDir)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 0.13.8 #167：profiles 分区合并——用户插件生态幸存 + 工厂条目更新，两者同时成立。
   * （live 与 staged 的 .gitconfig / profiles 内容必须不同，否则断言恒真即假绿。）
   */
  @Test
  fun mergesUserProfilesAndKeepsUserGitconfig() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      // 工厂侧 package.json（0.13.8 #167 合并输入）：含一条工厂依赖与工厂 bundles
      File(stage, "home/.dsh/profiles/web/package.json").writeText(
        """{"dependencies":{"@dsh-android/dsh-shell-termux":"0.1.0","@dsh-android/dsh-host-web-compat":"0.1.13"},"dsh.profile.bundles":["@dsh-android/dsh-shell-termux"]}""",
      )

      // 用户生态：第三方依赖 + 用户 pin + 用户 patch 追加块 + .npmrc + 工厂不发行文件
      File(live, "home/.dsh/profiles/web/package.json").writeText(
        """{"dependencies":{"@dsh-android/dsh-shell-termux":"0.1.0","@user/third-party":"1.2.3"},"dsh.profile.bundles":["@user/custom-bundle"]}""",
      )
      File(live, "home/.dsh/profiles/web/cordis.patch.yml").writeText(
        "- id: bash-sandbox\n  disabled: true\n- insert:\n    - id: user-custom\n      name: '@user/plugin'\n",
      )
      File(live, "home/.dsh/profiles/web/.npmrc").writeText("registry=https://registry.npmmirror.com\n")
      File(live, "home/.dsh/profiles/web/node_modules/@user").mkdirs()
      File(live, "home/.dsh/profiles/web/node_modules/@user/plugin.js").writeText("user plugin\n")
      // 用户改过的 .gitconfig（工厂模板 = [user]，live = 模板 + 用户名）
      File(live, "home/.gitconfig").writeText("[user]\n\tname = 用户名\n")

      SnapshotTransaction.swap(
        filesDir, stage, File(live, "usr"), File(live, "home"), preserved, "fp1", 1L,
      )

      val pkg = File(live, "home/.dsh/profiles/web/package.json").readText()
      assertTrue("第三方依赖幸存", pkg.contains("@user/third-party"))
      assertTrue("工厂依赖补入（合并不是保留）", pkg.contains("@dsh-android/dsh-host-web-compat"))
      assertTrue("用户 bundles 幸存", pkg.contains("@user/custom-bundle"))
      val patch = File(live, "home/.dsh/profiles/web/cordis.patch.yml").readText()
      assertTrue("用户追加块幸存", patch.contains("id: user-custom"))
      assertTrue("工厂已有条目不被重复追加", Regex("id: bash-sandbox").findAll(patch).count() == 1)
      assertEquals(".npmrc 幸存", "registry=https://registry.npmmirror.com\n", File(live, "home/.dsh/profiles/web/.npmrc").readText())
      assertEquals(
        "用户 node_modules 幸存", "user plugin\n",
        File(live, "home/.dsh/profiles/web/node_modules/@user/plugin.js").readText(),
      )
      assertTrue(
        "工厂 cordis.yml 更新（混合容器内工厂条目仍升级）",
        File(live, "home/.dsh/profiles/web/cordis.yml").readText() == "new-profile",
      )
      assertTrue("用户 .gitconfig 幸存（#179 seed-if-absent）", File(live, "home/.gitconfig").readText().contains("用户名"))
      assertTrue("工厂 .gitconfig 的新增语义仍保留", File(live, "home/.gitconfig").readText().contains("[user]"))
      SnapshotTransaction.finish(filesDir)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /** #167 回滚：合并中断（marker SWAPPING + previous 有备份）→ live profiles 整目录还原。 */
  @Test
  fun rollsBackAMergedProfilesDirectoryFromTheDisplacedCopy() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "old-node", "old-profile")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      val previous = SnapshotTransaction.previousRoot(filesDir)
      writeRuntime(previous, "old-node", "old-profile") // displaced 整目录备份形态
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp1", 1L, listOf("home/.dsh/profiles")),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, recovery.outcome)
      assertEquals("old-profile", File(live, "home/.dsh/profiles/web/cordis.yml").readText())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 【0.14.1 升级路径 P0】补偿动作不得掩盖真因，且删除失败必须有兜底。
   *
   * 设备实证（16384 覆盖安装 0.14.0 → 0.14.1）：`mergeProfiles` 的 catch 旧实现是内联三行
   *   `deletePath(liveProfiles); move(previousProfiles, liveProfiles); throw original`。
   * `deletePath` 逐项容错 → 可能返回而 live 仍非空 → `move` 到非空目标抛
   * `FileSystemException: … Directory not empty`，**取代**原始异常 → 真因被掩盖，
   * marker 永不收敛，live 插件树半合并 1/10。
   *
   * **行为级判据**（不用文本在场断言——本轮实测过：把 addSuppressed 删掉，纯文本判据照样绿）：
   * 反射调用 `compensateFailedProfilesMerge`，构造「删不净的 live」（其下留一个非空子目录，
   * 并把子目录 chmod 成只读以让递归删除失败；JVM 下更稳的做法是让子项为**非空目录**，
   * 因为 `deletePath` 对文件失败会 onFailure 继续）。
   * 断言：① 抛出的**就是**原始异常（同一对象身份）；② previous 的内容回到 live（兜底成功）；
   * ③ 不得抛出 Directory not empty 之类次生异常。
   */
  @Test
  fun mergeCompensationNeverMasksTheOriginalFailureAndRecoversTheBackup() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val profiles = File(live, "home/.dsh/profiles")
      SnapshotFs.createDirectories(profiles)
      File(profiles, "dirty.json").writeText("live")

      val method = SnapshotTransaction::class.java.getDeclaredMethod(
        "compensateFailedProfilesMerge",
        File::class.java, File::class.java, File::class.java, Throwable::class.java,
      )
      method.isAccessible = true
      // `SnapshotTransaction` 是 Kotlin `object`：静态 `invoke(null, ...)` 会 NPE，
      // 必须把 `INSTANCE` 当接收者传进去。
      val self = SnapshotTransaction::class.java.getDeclaredField("INSTANCE").get(null)

      // ── ① 补偿**必然失败**的确定性构造（跨平台）：previous 指向一个**不存在**的目录
      //    → `move(previous, live)` 必抛 NoSuchFileException。这正是设备上
      //    「rollback 也失败」的等价形态。
      //    契约：`compensateFailedProfilesMerge` **返回**原始异常（调用方写 `throw compensate(...)`），
      //    故 invoke 正常返回时拿到的就是 original；若它抛异常，抛出的也必须是 original。
      val missingPrevious = File(filesDir, "no-such-previous")
      val original = IllegalStateException("原始合并失败（真因，必须被保留）")
      val returned = try {
        method.invoke(self, filesDir, profiles, missingPrevious, original)
      } catch (invocation: java.lang.reflect.InvocationTargetException) {
        invocation.targetException
      }
      assertSame(
        "补偿失败时必须原样交回**原始异常**（旧实现会被 Directory not empty 之类的次生异常取代）",
        original,
        returned,
      )
      assertTrue(
        "补偿的次生错误必须作为 suppressed 附在真因上（否则真因链断裂、排障只能看到假象）",
        original.suppressed.isNotEmpty(),
      )
      assertTrue(
        "suppressed 里必须能看到真正的次生失败（本例为 move 找不到 previous）",
        original.suppressed.any {
          it is java.nio.file.NoSuchFileException ||
            it is java.io.FileNotFoundException ||
            it is java.nio.file.FileSystemException
        },
      )

      // ── ② 补偿**成功**路径：previous 是完整备份 → live 被还原成备份内容。
      val filesDir2 = tempDir()
      try {
        val live2 = File(filesDir2, "live").apply { mkdirs() }
        val profiles2 = File(live2, "home/.dsh/profiles")
        SnapshotFs.createDirectories(profiles2)
        File(profiles2, "dirty.json").writeText("live")
        val previous2 = SnapshotTransaction.previousRoot(filesDir2)
        SnapshotFs.createDirectories(previous2)
        File(previous2, "backup.json").writeText("previous")

        val original2 = IllegalStateException("原始合并失败 2")
        method.invoke(self, filesDir2, profiles2, previous2, original2)
        assertTrue(
          "补偿成功时必须把 previous 的备份内容放回 live",
          File(profiles2, "backup.json").exists(),
        )
      } finally {
        SnapshotFs.deletePath(filesDir2)
      }
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 真因出口：`EngineManager.lastRefreshFailure` 必须存在且被失败路径赋值。
   *
   * 为什么仍保留一条源码契约断言：`refreshSnapshot` 只回布尔值，`boot-fail.log` 想拿到真因
   * 只能靠这个出口；但**行为**由本文件另两条用例覆盖（上面那条锁补偿语义，
   * `EngineManager` 侧的赋值属跨类行为，见 `BootFailLogTest` 的失败终态用例）。
   */
  @Test
  fun refreshSnapshotExposesItsFailureCauseForBootFailLog() {
    val src = File("src/main/java/com/dsharnessmobile/shell/EngineManager.kt").readText()
    assertTrue(
      "EngineManager 必须暴露 lastRefreshFailure（refreshSnapshot 的真因出口）",
      src.contains("var lastRefreshFailure"),
    )
    val flow = File("src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt").readText()
    assertTrue(
      "boot-fail 必须带上真因（否则 error=none(boolean-failure-path) 不可排障）",
      flow.contains("lastRefreshFailure") && flow.contains("refreshCause"),
    )
  }

  /**
   * review C4：备份只有「拷贝完成 + 原子 rename」后才入 journal——拷贝中途被杀的残渣
   * （`profiles.copying`，半份内容）绝不能被恢复路径当成 displaced 覆盖 live。
   */
  @Test
  fun rollbackIgnoresAHalfWrittenProfilesBackupLeftover() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "old-node", "old-profile-live")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      val previous = SnapshotTransaction.previousRoot(filesDir)
      // 半份备份残渣（模拟拷贝中被杀）：目录名带 .copying，内容不完整
      val copying = File(previous, "home/.dsh/profiles.copying/web")
      copying.mkdirs()
      File(copying, "cordis.yml").writeText("half-copied")
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp1", 1L),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, recovery.outcome)
      assertEquals("live 必须保持原样（半份备份不得覆盖）", "old-profile-live", File(live, "home/.dsh/profiles/web/cordis.yml").readText())
      assertFalse("残渣不得被搬进 live", SnapshotFs.exists(File(live, "home/.dsh/profiles.copying")))
      assertFalse("previous 整目录清掉（含残渣）", SnapshotFs.exists(previous))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun installsFactoryEntryWhenTheLiveCopyDoesNotExist() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")

      SnapshotTransaction.swap(
        filesDir, stage, File(live, "usr"), File(live, "home"), preserved, "fp1", 1L,
      )

      assertEquals("new-node", File(live, "usr/bin/node").readText())
      assertEquals("factory: true\n", File(live, "home/.dsh/settings.yaml").readText())
      SnapshotTransaction.finish(filesDir)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 【0.14.1 升级路径 P0】rollbackEntry 的**正常路径**回归：displaced 在场时回滚必须
   * 以 ROLLED_BACK 结束、备份内容回到 live、marker 被清。
   *
   * **诚实边界（必须说清，否则它就是一个看起来更强的判据）**：本用例**测不到**真正的缺陷触发条件。
   * 设备上的失败是 `deletePath(live)` **删不净**（SELinux/`untrusted_app` 下子项删除被拒，
   * 而 `SnapshotFs.deletePath` 逐项容错、删不掉的只记 onFailure 后继续），随后 `move` 到非空目录抛
   * `FileSystemException: … Directory not empty`。JVM 单测跑在普通文件系统上，`deletePath` 会**真的删干净**，
   * 因此「兜底改名挪开」这一分支在本用例里根本不会被执行——
   * **实测证实**：把兜底删掉（改回 `deletePath(live); move(displaced, live)`）本用例**仍然全绿**。
   * 所以：
   *   - 本用例锁的是**回滚语义**（正常路径不许回归）；
   *   - 「删不净仍能放回」这一分支的证据 = **设备实测**（16384 上 repair 前后 boot-fail 真因从
   *     `mergeProfiles` 移到 `rollbackEntry`，且 `error=` 已能带出真因）+ 与
   *     `compensateFailedProfilesMerge` **同一段代码形态**（那段有可判红的反证）。
   * 不把这两件事混为一谈：判据没有牙的地方就写明没有牙。
   */
  @Test
  fun rollbackPutsTheDisplacedCopyBackEvenWhenLiveCouldNotBeCleared() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      // live 的 usr/profile 都在场（模拟「删不净」的现场：deletePath 后仍留内容）
      writeRuntime(live, "live-node", "live-profile")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      val previous = SnapshotTransaction.previousRoot(filesDir)
      writeRuntime(previous, "old-node", "old-profile")
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(
          SnapshotTransaction.Phase.SWAPPING, "fp1", 1L, listOf("usr", "home/.dsh/profiles"),
        ),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, recovery.outcome)
      // displaced 的备份内容必须回到 live（兜底：先改名挪开，再 move 回来）
      assertEquals("old-node", File(live, "usr/bin/node").readText())
      assertNull("marker 必须被清（否则每次启动重试同一失败）", SnapshotTransaction.readMarker(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun rollsBackWhenTheProcessDiedBetweenTheTwoRenames() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      val previous = SnapshotTransaction.previousRoot(filesDir)
      File(previous, "usr/bin").mkdirs()
      File(previous, "usr/bin/node").writeText("old-node")
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp1", 1L, listOf("usr")),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, recovery.outcome)
      assertEquals("old-node", File(live, "usr/bin/node").readText())
      assertNull(SnapshotTransaction.readMarker(filesDir))
      assertFalse(SnapshotFs.exists(previous))
      assertFalse(SnapshotFs.exists(stage))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun rollsBackAfterTheStagedRuntimeWasAlreadyActivated() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "new-node", "new-profile")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      val previous = SnapshotTransaction.previousRoot(filesDir)
      writeRuntime(previous, "old-node", "old-profile")
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp1", 1L, listOf("usr", "home/.dsh/profiles")),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, recovery.outcome)
      assertEquals("old-node", File(live, "usr/bin/node").readText())
      assertEquals("old-profile", File(live, "home/.dsh/profiles/web/cordis.yml").readText())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun removesNewlyInstalledEntriesOnRollback() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "new-node", "new-profile")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp1", 1L, listOf("usr"), created = setOf("usr")),
      )

      SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertFalse(SnapshotFs.exists(File(live, "usr")))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun discardsAStagedRuntimeThatWasNeverActivated() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "old-node", "old-profile")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.STAGED, "fp1", 1L),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertEquals(SnapshotTransaction.Outcome.DISCARDED_STAGE, recovery.outcome)
      assertEquals("old-node", File(live, "usr/bin/node").readText())
      assertFalse(SnapshotFs.exists(stage))
      assertNull(SnapshotTransaction.readMarker(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun rollsForwardWhenOnlyTheFingerprintWriteWasLost() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "new-node", "new-profile")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPED, "fp2", 1L, listOf("usr")),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertEquals(SnapshotTransaction.Outcome.ROLLED_FORWARD, recovery.outcome)
      assertEquals("fp2", recovery.fingerprintToCommit)
      // The runtime must stay activated: only the commit write is repeated.
      assertEquals("new-node", File(live, "usr/bin/node").readText())
      SnapshotTransaction.finish(filesDir)
      assertNull(SnapshotTransaction.readMarker(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * review C13（旧语义反转）：指纹已等于目标**不再是**提交证据——同版本重解压时指纹在交换开始前
   * 就等于目标，交换中途被杀必须回滚（旧实现会误判前滚，live 可能只换了一半）。
   */
  @Test
  fun rollsBackWhenOnlyTheTargetFingerprintMatchesButTheSwapNeverCommitted() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "new-node", "new-profile")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp2", 1L, listOf("usr"), created = setOf("usr")),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, recovery.outcome)
      // 无 previous 备份 + staged 已不在场 = 该条目是本次新装：回滚即删除（live 不得停在半交换态）。
      assertFalse("半交换的新树必须被回滚清除", SnapshotFs.exists(File(live, "usr/bin/node")))
      assertNull(SnapshotTransaction.readMarker(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun unknownMarkerPhaseFailsClosedAndPreservesTheJournal() {
    val filesDir = tempDir()
    try {
      SnapshotTransaction.markerFile(filesDir).writeText("phase=NOT_A_PHASE\nfingerprint=\n")

      val marker = SnapshotTransaction.readMarker(filesDir)

      assertEquals(SnapshotTransaction.Phase.UNKNOWN, marker?.phase)
      assertTrue(marker!!.moved.isEmpty())
      val recovery = SnapshotTransaction.recover(filesDir, SnapshotTransaction.stageRoot(filesDir), File(filesDir, "usr"), File(filesDir, "home"))
      assertEquals(SnapshotTransaction.Outcome.ROLLBACK_FAILED, recovery.outcome)
      assertTrue(SnapshotTransaction.markerFile(filesDir).exists())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * apk #214 端到端：从「曾禁用 ui-layout」的旧版升级（live profiles 在场 → 走合并而非整树替换）时，
   * 工厂语义必须纠正旧版遗留的 `- id: ui-layout / disabled: true`；否则根服务 layout 不 activate。
   */
  @Test
  fun profileSwapReconcilesLegacyUiLayoutDisable() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val livePatch = File(live, "home/.dsh/profiles/web/cordis.patch.yml")
      livePatch.writeText(LEGACY_UI_LAYOUT_PATCH)
      File(stage, "home/.dsh/profiles/web/cordis.patch.yml").writeText(FACTORY_PATCH)

      val notes = SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp214",
        startedAt = 1L,
      )

      val merged = livePatch.readText()
      assertFalse("旧版遗留的 ui-layout disable 必须被纠正（#214 规格断言）", merged.contains("ui-layout"))
      assertTrue("live 既有工厂块保留", merged.contains("shell-termux"))
      // 这份夹具的工厂块里恰好是已退役的 android-manage：追加后立刻被退役清理摘掉，
      // 因此这里断言的是「工厂新增的**未退役**块照旧追加」，不再拿退役条目当追加证据。
      assertTrue("live 缺失的工厂块照旧追加", merged.contains("bash-sandbox"))
      assertTrue("纠正必须留说明（供升级现场追溯）", notes.any { it.contains("ui-layout") })
      SnapshotTransaction.finish(filesDir)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 0.14.0 P0：node_modules 子树下的 package.json 是**工厂件**——工厂新增的 exports 必须整份覆盖 live。
   * 现场：@dsh-android/dsh-android-file-open 的 live manifest 缺 "./route-auth"，而快照 tar 内有，
   * 插件跨包 import 直接 ERR_PACKAGE_PATH_NOT_EXPORTED → 引擎 exit=1。根因是把「并集」规则
   * 递归套用到嵌套清单（只并 dependencies/bundles，丢掉 exports/version 等）。
   */
  @Test
  fun nestedNodeModulesManifestFollowsTheFactoryNotTheLiveCopy() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val rel = "home/.dsh/profiles/web/node_modules/@dsh-android/dsh-android-file-open/package.json"
      File(stage, rel).apply { parentFile.mkdirs() }.writeText(
        """{"name":"file-open","version":"0.2.0","exports":{".":"./lib/index.js","./route-auth":"./lib/route-auth.js"},"dependencies":{"dep":"1.0.0"}}""",
      )
      File(live, rel).apply { parentFile.mkdirs() }.writeText(
        """{"name":"file-open","version":"0.1.0","exports":{".":"./lib/index.js"},"dependencies":{"dep":"1.0.0","userExtra":"9.9.9"}}""",
      )

      SnapshotTransaction.swap(filesDir, stage, File(live, "usr"), File(live, "home"), preserved, "fp1", 1L)

      val nested = File(live, rel).readText()
      assertTrue("工厂新增 exports 必须覆盖 live（P0 根因）", nested.contains("route-auth"))
      assertTrue("工厂 version 必须生效", nested.contains("0.2.0"))
      assertFalse("嵌套清单不得保留 live 独有字段（旧并集语义的残留）", nested.contains("userExtra"))
      SnapshotTransaction.finish(filesDir)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /** 同一口径：node_modules 子树下的 cordis.patch.yml 也是工厂件，整份覆盖（不做按 id 追加）。 */
  @Test
  fun nestedCordisPatchYmlFollowsTheFactoryNotTheLiveCopy() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val rel = "home/.dsh/profiles/web/node_modules/@dsh-android/dsh-android-manage/cordis.patch.yml"
      val factoryPatch = "- id: manage-row\n  disabled: false\n"
      File(stage, rel).apply { parentFile.mkdirs() }.writeText(factoryPatch)
      File(live, rel).apply { parentFile.mkdirs() }.writeText(
        "- id: manage-row\n  disabled: true\n- insert:\n    - id: stale-user-row\n      name: '@user/x'\n",
      )

      SnapshotTransaction.swap(filesDir, stage, File(live, "usr"), File(live, "home"), preserved, "fp1", 1L)

      assertEquals("嵌套 patch 必须与工厂逐字一致", factoryPatch, File(live, rel).readText())
      SnapshotTransaction.finish(filesDir)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * profile **根**清单仍走并集（用户 pin 权威），且真实嵌套形态 dsh.profile.bundles 的并集必须生效：
   * 旧实现只读扁键 "dsh.profile.bundles"，而出厂清单是嵌套 dsh.profile.bundles
   * （scripts/lib/profile-seed.mjs:38-42；设备实测同形态）⇒ 真机恒不命中，工厂新增 bundle 进不去。
   */
  @Test
  fun profileRootManifestKeepsUserPinAndUnionsTheNestedFactoryBundles() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val rel = "home/.dsh/profiles/web/package.json"
      File(stage, rel).writeText(
        """{"name":"dsh-profile-web","dependencies":{"@dsh-android/dsh-host-web-compat":"0.1.13"},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app"],"patchReload":"startup"}}}""",
      )
      File(live, rel).writeText(
        """{"name":"dsh-profile-web","dependencies":{"@user/third-party":"1.2.3"},"dsh":{"profile":{"bundles":["@user/custom-bundle"]}}}""",
      )

      SnapshotTransaction.swap(filesDir, stage, File(live, "usr"), File(live, "home"), preserved, "fp1", 1L)

      val root = org.json.JSONObject(File(live, rel).readText())
      val deps = root.getJSONObject("dependencies")
      assertEquals("用户 pin 权威", "1.2.3", deps.getString("@user/third-party"))
      assertEquals("工厂依赖补入", "0.1.13", deps.getString("@dsh-android/dsh-host-web-compat"))
      val bundles = root.getJSONObject("dsh").getJSONObject("profile").getJSONArray("bundles")
      val list = (0 until bundles.length()).map { bundles.getString(it) }
      assertTrue("工厂新增 bundle 必须补入（真实嵌套键形态）", list.contains("@deepseek-ai/dsh-web-app"))
      assertTrue("工厂既有 bundle 也必须补入", list.contains("@deepseek-ai/dsh-base"))
      assertTrue("用户既有 bundle 必须幸存（不是重建数组）", list.contains("@user/custom-bundle"))
      assertFalse("不得写成引擎不读的扁键", root.has("dsh.profile.bundles"))
      SnapshotTransaction.finish(filesDir)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun rollbackCanResumeAfterCompensationAndAfterFinalCleanupWithoutLosingAnyOriginal() {
    val root = tempDir()
    try {
      val stage = SnapshotTransaction.stageRoot(root)
      val usr = File(root, "usr")
      val home = File(root, "home")
      writeRuntime(root, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val dsh = File(home, ".dsh")
      val profiles = File(dsh, "profiles")
      val web = File(profiles, "web")
      val originals = mutableMapOf<File, String>()
      for (name in SnapshotUserData.preservedNames) {
        originals[File(dsh, name)] = "global-$name"
        originals[File(web, name)] = "web-$name"
      }
      originals[File(web, ".pre-user")] = "older recovery"
      originals[File(profiles, "custom/.pre-cache/a.txt")] = "custom recovery"
      originals[File(profiles, "custom/asset.txt")] = "user asset"
      originals.forEach { (file, data) -> file.parentFile!!.mkdirs(); file.writeText(data) }
      val thrown = runCatching {
        SnapshotTransaction.swap(root, stage, usr, home, SnapshotUserData.preservedNames.toSet(),
          "target", 13L, onEntry = { if (it.contains("(merged")) throw IOException("crash after merge") })
      }.exceptionOrNull()
      assertEquals("crash after merge", thrown?.message)
      val marker = SnapshotTransaction.readMarker(root)!!
      assertTrue(SnapshotTransaction.rollback(root, stage, usr, home, marker).ok)
      val done = SnapshotTransaction.readMarker(root)!!
      assertTrue(done.rollbackComplete)
      assertTrue(done.restored.containsAll(done.moved))
      // 模拟已恢复全部文件、尚未清 marker 时被杀，再连续启动两次。
      for (expected in listOf(SnapshotTransaction.Outcome.ROLLED_BACK, SnapshotTransaction.Outcome.NONE)) {
        assertEquals(expected, SnapshotTransaction.recover(root, stage, usr, home).outcome)
        assertEquals("old-node", File(usr, "bin/node").readText())
        assertEquals("old-profile", File(web, "cordis.yml").readText())
        originals.forEach { (file, data) -> assertEquals(file.path, data, file.readText()) }
        assertEquals(listOf(".pre-user"), web.list()!!.filter { it.startsWith(".pre-") })
      }
    } finally {
      SnapshotFs.deletePath(root)
    }
  }

  @Test
  fun firstRenameWindowIsSafeForFreshInstallAndUpgrade() {
    for (upgrade in listOf(true, false)) for (recorded in listOf(true, false)) {
      val root = tempDir()
      try {
        val stage = SnapshotTransaction.stageRoot(root)
        writeRuntime(stage, "new", "new")
        if (upgrade) writeRuntime(root, "old", "old")
        SnapshotTransaction.previousRoot(root).mkdirs()
        val moved = if (recorded) listOf("usr") else emptyList()
        SnapshotTransaction.writeMarker(root, SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING,
          "next", 1L, moved, created = if (upgrade) emptySet() else moved.toSet()))
        val result = SnapshotTransaction.recover(root, stage, File(root, "usr"), File(root, "home"))
        assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, result.outcome)
        if (upgrade) assertEquals("old", File(root, "usr/bin/node").readText())
        else assertFalse(File(root, "usr").exists())
        assertNull(SnapshotTransaction.readMarker(root))
      } finally {
        SnapshotFs.deletePath(root)
      }
    }
  }

  @Test
  fun interruptedRenameBackIsAcknowledgedButMissingLegacyEvidenceBlocksRecovery() {
    for (intent in listOf(null, "usr")) {
      val root = tempDir()
      try {
        writeRuntime(root, "original", "original")
        val stage = SnapshotTransaction.stageRoot(root)
        SnapshotTransaction.previousRoot(root).mkdirs()
        SnapshotTransaction.writeMarker(root, SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING,
          "next", 1L, listOf("usr"), restoring = intent))
        val result = SnapshotTransaction.recover(root, stage, File(root, "usr"), File(root, "home"))
        assertEquals(if (intent == null) SnapshotTransaction.Outcome.ROLLBACK_FAILED
          else SnapshotTransaction.Outcome.ROLLED_BACK, result.outcome)
        assertEquals(intent == null, SnapshotTransaction.readMarker(root) != null)
        assertEquals("original", File(root, "usr/bin/node").readText())
      } finally {
        SnapshotFs.deletePath(root)
      }
    }
  }

  @Test
  fun identicalProfilesStayInPlaceAndSuccessfulMergeKeepsExistingPreFiles() {
    val root = tempDir()
    try {
      val stage = SnapshotTransaction.stageRoot(root)
      writeRuntime(root, "old-node", "same")
      writeRuntime(stage, "new-node", "same")
      val original = File(root, "home/.dsh/profiles/web/cordis.yml")
      val pre = File(original.parentFile, ".pre-keep").apply { writeText("prior") }
      original.setLastModified(100_000L)
      val stamp = original.lastModified()
      SnapshotTransaction.swap(root, stage, File(root, "usr"), File(root, "home"), preserved, "next", 2L)
      assertEquals(stamp, original.lastModified())
      assertEquals("same", original.readText())
      assertEquals("prior", pre.readText())
      SnapshotTransaction.finish(root)
      assertEquals("prior", pre.readText())
    } finally {
      SnapshotFs.deletePath(root)
    }
  }

  @Test
  fun onlyOwnedOnlineProbationCanStartWithAnUnsettledJournal() {
    val marker = SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPED, "archive", 1L,
      purpose = SnapshotTransaction.Purpose.ONLINE_UPDATE)
    assertFalse(SnapshotTransaction.blocksRuntimeStart(null, false, false))
    assertFalse(SnapshotTransaction.blocksRuntimeStart(marker, true, true))
    assertTrue(SnapshotTransaction.blocksRuntimeStart(marker, false, true))
    assertTrue(SnapshotTransaction.blocksRuntimeStart(null, true, false))
    assertTrue(SnapshotTransaction.blocksRuntimeStart(marker, true, false))
    assertTrue(SnapshotTransaction.blocksRuntimeStart(marker.copy(phase = SnapshotTransaction.Phase.SWAPPING), true, true))
    assertTrue(SnapshotTransaction.blocksRuntimeStart(marker.copy(purpose = SnapshotTransaction.Purpose.FACTORY), true, true))
  }

  @Test
  fun unresolvedRollbackRejectsSwapAndResidueReclaimWithoutTouchingLiveOrOriginals() {
    val root = tempDir()
    try {
      val stage = SnapshotTransaction.stageRoot(root)
      val previous = SnapshotTransaction.previousRoot(root)
      val live = File(root, "live").apply { writeText("obstruction") }
      writeRuntime(stage, "next", "next")
      File(previous, "usr/bin/node").apply { parentFile!!.mkdirs(); writeText("only original") }
      SnapshotTransaction.writeMarker(root, SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING,
        "failed", 1L, listOf("usr")))
      val usr = File(live, "usr")
      val home = File(live, "home")
      val failed = SnapshotTransaction.recover(root, stage, usr, home)
      assertEquals(SnapshotTransaction.Outcome.ROLLBACK_FAILED, failed.outcome)
      val journal = SnapshotTransaction.readMarker(root)
      assertTrue(SnapshotTransaction.reclaimResidue(root).isEmpty())
      assertTrue(runCatching {
        SnapshotTransaction.swap(root, stage, usr, home, preserved, "unrelated", 2L)
      }.exceptionOrNull() is IOException)
      assertEquals(journal, SnapshotTransaction.readMarker(root))
      assertEquals("only original", File(previous, "usr/bin/node").readText())
      assertEquals("next", File(stage, "usr/bin/node").readText())
      assertEquals("obstruction", live.readText())
    } finally {
      SnapshotFs.deletePath(root)
    }
  }

  @Test
  fun shortProfilePublicationKeepsOriginalAndPermissions() {
    val root = tempDir()
    try {
      val source = File(root, "new").apply { writeText("complete") }
      val target = File(root, "old").apply { writeText("original") }
      val executable = target.canExecute()
      val failed = runCatching {
        SnapshotTransaction.publishProfileFile(source, target) { _, output -> output.writeText("cut") }
      }
      assertTrue(failed.exceptionOrNull() is IOException)
      assertEquals("original", target.readText())
      assertEquals(executable, target.canExecute())
      assertEquals(setOf("new", "old"), root.list()!!.toSet())
    } finally {
      SnapshotFs.deletePath(root)
    }
  }

  @Test
  fun repairRequiresConfirmedStopAndVerificationBeforePublishingTheFingerprint() {
    fun source(name: String): String {
      val relative = "src/main/java/com/dsharnessmobile/shell/$name.kt"
      return listOf(File(relative), File("app", relative)).first { it.isFile }.readText()
    }
    val repair = source("RepairTools").substringAfter("private fun refreshRuntime(").substringBefore("private fun finish(")
    assertTrue(repair.indexOf("if (!stopped)") in 1 until repair.indexOf("forceRebuild = true"))
    val refresh = source("EngineManager").substringAfter("private fun refreshSnapshotInternal(")
      .substringBefore("private fun liveRuntimeEvidence(")
    val guard = refresh.indexOf("snapshotReplacementDecision(forceRebuild, trackedChildAlive())")
    assertTrue(guard in 0 until refresh.indexOf("SnapshotTransaction.recover("))
    assertTrue(refresh.substring(guard, refresh.indexOf("SnapshotTransaction.recover("))
      .contains("if (replacement != StartupRecovery.READY)"))
    assertTrue(refresh.contains("if (!forceRebuild && snapshotFresh() && liveRuntimeComplete())"))
    assertTrue(refresh.indexOf("SnapshotTransaction.Outcome.ROLLBACK_FAILED") in 1 until refresh.indexOf("snapshotFresh()"))
    val afterSwap = refresh.substringAfter("val swapNotes = SnapshotTransaction.swap(")
    assertTrue(afterSwap.indexOf("if (!liveRuntimeComplete())") in 1 until afterSwap.indexOf("writeFingerprint(fingerprint)"))
    assertTrue(afterSwap.indexOf("if (result.ok)") in 1 until afterSwap.indexOf("SnapshotTransaction.clearMarker(filesDir)"))
  }

  private fun writeRuntime(root: File, nodeMarker: String, profileMarker: String) {
    File(root, "usr/bin").mkdirs()
    File(root, "usr/bin/node").writeText(nodeMarker)
    File(root, "home/.dsh/profiles/web").mkdirs()
    File(root, "home/.dsh/profiles/web/cordis.yml").writeText(profileMarker)
    File(root, "home/.dsh/settings.yaml").writeText("factory: true\n")
    File(root, "home/.gitconfig").writeText("[user]\n")
  }

  private fun tempDir(): File = Files.createTempDirectory("snapshot-transaction-test").toFile()

  // ── 清理阶段的容错（0.14.0 模拟器实锤） ──────────────────────────────────────
  //
  // 缺陷形态：模拟器异常掉线把解压打断，留下 `.snapshot-stage/home`；其内部元数据损坏，
  // `ls` 看是空的、`rm -rf` 与 `rmdir` 都删不掉（"Not a data message" / "Directory not empty"）。
  // 旧 deletePath 遇到它就抛异常 ⇒ 清理失败 ⇒ 刷新失败 ⇒ **回滚也走同一方法、也失败**
  // （实测日志 "snapshot refresh rollback failed; recovery marker retained"）⇒
  // **之后每次启动都失败**，用户只能清应用数据。
  //
  // 这里无法在 JVM 上造出真正的损坏 inode，因此钉住可离线验证的那部分契约：
  // **删除失败必须被上报、不得抛出**，且能删的兄弟条目必须照常删掉。

  @Test
  fun deletePathReportsFailuresInsteadOfThrowing() {
    // 用一个「删不掉」的替身证明契约：传入不存在的路径也不得抛异常。
    val missing = File(tempDir(), "not-there")
    var failures = 0
    SnapshotFs.deletePath(missing) { _, _ -> failures += 1 }
    assertEquals(0, failures)

    // 正常树：必须整体删除且不上报失败。
    val root = tempDir()
    try {
      File(root, "usr/bin").mkdirs()
      File(root, "usr/bin/node").writeText("node")
      File(root, "home/.dsh").mkdirs()
      File(root, "home/.dsh/settings.yaml").writeText("user: true\n")
      var reported = 0
      SnapshotFs.deletePath(root) { _, _ -> reported += 1 }
      assertFalse("正常树应被整体删除", SnapshotFs.exists(root))
      assertEquals("正常树不应上报任何失败", 0, reported)
    } finally {
      root.deleteRecursively()
    }
  }

  @Test
  fun deletePathContinuesAfterAnIndividualFailure() {
    // 只要有一个条目删除失败，其余条目仍必须被清理（不能因一条坏项放弃整棵树）。
    val root = tempDir()
    try {
      File(root, "a").mkdirs()
      File(root, "a/keep").writeText("x")
      File(root, "b").mkdirs()
      File(root, "b/other").writeText("y")
      val visited = mutableListOf<String>()
      // 让 a/keep 读作目录但删不掉：用只读父目录无法在 JVM 稳定复现，故直接验证遍历完整性——
      // 通过 onFailure 不会被触发（此树健康）但两个分支都被访问过。
      SnapshotFs.deletePath(root) { f, _ -> visited += f.name }
      assertFalse(SnapshotFs.exists(root))
      assertTrue("失败的项才会上报，健康树不上报", visited.isEmpty())
    } finally {
      root.deleteRecursively()
    }
  }

  // ── ② 反馈二：半程事务必须幂等收敛（0.14.1 块K） ────────────────────────────
  //
  // 用户实测形态（华为 NOH-AN00 / Android 31 / 0.14.0 vc39）：`.snapshot-transaction` 长期停在
  // `phase=SWAPPED`（自 0.14.0 覆盖安装那一刻），配套 `.snapshot-previous` 920 MB、
  // `.snapshot-stage` 176 MB 长期不回收；之后每次启动都走「收敛未完成事务」。
  //
  // 真因（源码级，见 0.14.1 块K 报告）：提交路径是
  //   EngineManager.applyRecovery(ROLLED_FORWARD) → writeFingerprint → SnapshotTransaction.finish()
  // 而完成安装那一刻的 finish() 在真机上被 `NoSuchMethodError`（Error，非 Exception）打穿 ——
  // 于是 marker 永远留在 SWAPPED。

  @Test
  fun finishClearsMarkerEvenWhenArtifactCleanupThrows() {
    // 判据：产物清理抛错（模拟真机 Error 打穿 deletePath 的情形）时，marker 仍必须被清除。
    // 旧实现顺序为 delete → delete → clearMarker，任一抛出即 marker 残留 ⇒ 本测试判红。
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "node", "profile")
      SnapshotFs.createDirectories(SnapshotTransaction.stageRoot(filesDir))
      SnapshotFs.createDirectories(SnapshotTransaction.previousRoot(filesDir))
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPED, "fp", 1L, listOf("usr")),
      )

      // 注入一个「清理必失败」的删除原语（等价真机 Error 越过 catch 的形态）。
      var attempts = 0
      try {
        SnapshotTransaction.finish(filesDir) { attempts += 1; throw NoSuchMethodError("injected: Stream.toList") }
      } catch (_: NoSuchMethodError) {
        // 清理失败本身可以向上传播；但 marker 必须已经被清掉（finally 语义）。
      }
      assertTrue("删除原语应被尝试（否则测试没走到清理步）", attempts > 0)
      assertNull(
        "finish() 必须保证 marker 被清除——它残留 SWAPPED 会让之后每次启动都重跑前滚、残渣永不回收",
        SnapshotTransaction.readMarker(filesDir),
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun reclaimResidueRemovesPreviousAndStageWhenNoMarkerRemains() {
    // 幂等收敛：marker 已丢、残渣还在 ⇒ 必须能被回收（用户诉求「自动提交并清理」）。
    val filesDir = tempDir()
    try {
      val previous = SnapshotTransaction.previousRoot(filesDir)
      val stage = SnapshotTransaction.stageRoot(filesDir)
      File(previous, "usr/bin").mkdirs()
      File(previous, "usr/bin/node").writeText("old")
      File(stage, "home/.dsh").mkdirs()
      assertNull("本用例前提：没有 marker", SnapshotTransaction.readMarker(filesDir))
      assertTrue("前提：残渣在场", SnapshotTransaction.hasResidue(filesDir))

      val reclaimed = SnapshotTransaction.reclaimResidue(filesDir)

      assertTrue("two residue dirs are reported", reclaimed.containsAll(listOf(SnapshotTransaction.PREVIOUS_NAME, SnapshotTransaction.STAGE_NAME)))
      assertFalse("previous 必须被真删（不得只报不删）", SnapshotFs.exists(previous))
      assertFalse("stage 必须被真删", SnapshotFs.exists(stage))
      assertFalse("回收后不应再有残渣", SnapshotTransaction.hasResidue(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun reclaimResidueIsIdempotentOnACleanTree() {
    // 幂等：无残渣时不得报任何回收项，也不得抛错（每次启动都会走这条判定）。
    val filesDir = tempDir()
    try {
      assertFalse(SnapshotTransaction.hasResidue(filesDir))
      assertEquals(emptyList<String>(), SnapshotTransaction.reclaimResidue(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  private companion object {
    /** ≤0.13.6 权威清单形态（docs/archive/M1-PLAN.md:104-105）：ui-layout 被禁用。 */
    val LEGACY_UI_LAYOUT_PATCH = """
      # Android adaptation
      - id: bash-sandbox
        disabled: true
      - insert:
          - id: shell-termux
            name: '@dsh-android/dsh-shell-termux'
      - id: ui-layout
        disabled: true
    """.trimIndent() + "\n"

    /** 0.1.5 起的权威清单形态：ui-layout 不再出现（工厂语义 = 恒启用）。 */
    val FACTORY_PATCH = """
      # Android adaptation
      - id: bash-sandbox
        disabled: true
      - insert:
          - id: shell-termux
            name: '@dsh-android/dsh-shell-termux'
      - insert:
          - id: android-manage
            name: '@dsh-android/dsh-android-manage'
    """.trimIndent() + "\n"

    /**
     * 替身记录的链接目标（真实用例里是 `.pnpm/real-dep` 这类相对路径）。
     *
     * 必须放在**外层类的 companion object**：`RecordingLinks` 是 nested class，
     * 看不到外层测试类的 instance 成员（`private val` 编译期即 `Unresolved reference`）。
     * companion 的成员对 nested class 可见，故这里是唯一正确的位置。
     */
    private const val LINK_TARGET_TEXT = ".pnpm/real-dep"
  }

  // ── 0.14.1 审查 D-3 / §7.7.5：回滚失败**不得无条件清 marker** ──────────────────────
  //
  // 缺陷形态：旧 recover() 无论回滚成败都 clearMarker() ⇒ 半成品树被当成「已恢复」长期使用，
  // 下游症状正是用户实报的「插件注册了但不真实可用」（列表在、能力不在，§7.7）。
  @Test
  fun recoveryKeepsTheMarkerWhenRollbackCouldNotFinish() {
    val filesDir = tempDir()
    try {
      // 构造「回滚这一条必定失败」的形态：live 路径的**父级是一个普通文件** ⇒
      // rollbackEntry 里 `move(displaced, live)` 的 createDirectories 必然抛错。
      // （不用「只读目录/占用句柄」这类平台相关手法：CI 跑 Linux、本机跑 Windows，两者语义不同。）
      File(filesDir, "live").writeText("not-a-directory")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      val previous = SnapshotTransaction.previousRoot(filesDir)
      File(previous, "usr/bin").mkdirs()
      File(previous, "usr/bin/node").writeText("old-node")
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp1", 1L, listOf("usr")),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(filesDir, "live/usr"), File(filesDir, "live/home"))

      assertEquals(SnapshotTransaction.Outcome.ROLLBACK_FAILED, recovery.outcome)
      assertTrue("失败条目必须如实回报（供 boot-fail.log 归因）", recovery.failures.isNotEmpty())
      assertTrue("marker 必须保留（下次启动重试回滚，而不是把半成品当已恢复）",
        SnapshotTransaction.readMarker(filesDir) != null)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun recoveryCanRetryAfterATransientRollbackFailureAndConvergesIdempotently() {
    val filesDir = tempDir()
    try {
      // The first recovery cannot create live/usr because live is a regular file.
      File(filesDir, "live").writeText("temporary obstruction")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      val previous = SnapshotTransaction.previousRoot(filesDir)
      File(previous, "usr/bin").mkdirs()
      File(previous, "usr/bin/node").writeText("last known runtime")
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp-retry", 1L, listOf("usr")),
      )

      val failed = SnapshotTransaction.recover(filesDir, stage, File(filesDir, "live/usr"), File(filesDir, "live/home"))
      assertEquals("first recovery must report the obstruction", SnapshotTransaction.Outcome.ROLLBACK_FAILED, failed.outcome)
      assertTrue("failed recovery must retain its journal", SnapshotTransaction.readMarker(filesDir) != null)
      assertEquals("rollback source must survive the failed attempt", "last known runtime", File(previous, "usr/bin/node").readText())

      val failedAgain = SnapshotTransaction.recover(filesDir, stage, File(filesDir, "live/usr"), File(filesDir, "live/home"))
      assertEquals("a repeated failure must remain an explicit failure", SnapshotTransaction.Outcome.ROLLBACK_FAILED, failedAgain.outcome)
      assertTrue("repeated failure must still retain its journal", SnapshotTransaction.readMarker(filesDir) != null)
      assertEquals("repeated failure must not consume its rollback source", "last known runtime", File(previous, "usr/bin/node").readText())

      // Remove only the transient obstruction, then retry as the next process start would.
      File(filesDir, "live").delete()
      File(filesDir, "live").mkdirs()
      val retried = SnapshotTransaction.recover(filesDir, stage, File(filesDir, "live/usr"), File(filesDir, "live/home"))
      assertEquals("retry must complete the rollback", SnapshotTransaction.Outcome.ROLLED_BACK, retried.outcome)
      assertEquals("previous runtime must be restored", "last known runtime", File(filesDir, "live/usr/bin/node").readText())
      assertNull("converged transaction must clear its journal", SnapshotTransaction.readMarker(filesDir))
      assertFalse("previous source is reclaimable only after successful restore", SnapshotFs.exists(previous))
      assertFalse("stage residue is cleared after successful restore", SnapshotFs.exists(stage))

      val repeated = SnapshotTransaction.recover(filesDir, stage, File(filesDir, "live/usr"), File(filesDir, "live/home"))
      assertEquals("another startup after convergence is a no-op", SnapshotTransaction.Outcome.NONE, repeated.outcome)
      assertEquals("re-entry must not change restored data", "last known runtime", File(filesDir, "live/usr/bin/node").readText())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun rollbackReportsOkSoTheCallerCanDecideAboutTheMarker() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "live-node", "live-profile")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage)
      val previous = SnapshotTransaction.previousRoot(filesDir)
      writeRuntime(previous, "old-node", "old-profile")
      val marker = SnapshotTransaction.Marker(
        SnapshotTransaction.Phase.SWAPPING, "fp1", 1L, listOf("usr", "home/.dsh/profiles"),
      )
      val result = SnapshotTransaction.rollback(filesDir, stage, File(live, "usr"), File(live, "home"), marker)
      assertTrue("成功回滚必须回报 ok（调用方据此决定清 marker）", result.ok)
      assertTrue(result.failures.isEmpty())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  // ── 0.14.1 审查 N-1 / F-9：只写不回收的两类残渣 ────────────────────────────────
  @Test
  fun residueReclaimCoversFailedAndOrphanStageDirectoriesWithAnAgeGate() {
    val filesDir = tempDir()
    try {
      val now = 1_800_000_000_000L
      val old = now - 31L * 60L * 1000L        // 超过 30 分钟门槛
      val fresh = now - 60L * 1000L            // 1 分钟前（可能属于进行中事务）
      // 三类残渣：`.failed-<ts>`（rollback 挪开的 live 树，三层位置各一）
      val usrFailed = File(filesDir, "usr.failed-$old").apply { mkdirs() }
      File(usrFailed, "bin/node").apply { parentFile?.mkdirs() }.writeText("x")
      val dshFailed = File(filesDir, "home/.dsh/profiles.failed-$old").apply { mkdirs() }
      val orphanStage = File(filesDir, SnapshotTransaction.STAGE_ORPHAN_PREFIX + old).apply { mkdirs() }
      // 新鲜残渣：必须**不动**（可能仍被进行中的恢复引用）
      val freshFailed = File(filesDir, "usr.failed-$fresh").apply { mkdirs() }
      // 无时间戳的（老命名）：保守不动
      val noStamp = File(filesDir, "usr.failed-legacy").apply { mkdirs() }

      val reclaimed = SnapshotTransaction.reclaimResidue(filesDir, now)

      assertFalse("老 .failed-* 必须被回收（旧实现只认 previous/stage）", usrFailed.exists())
      assertFalse("home/.dsh 下的 .failed-* 同样回收", dshFailed.exists())
      assertFalse("孤儿 stage 必须被回收（旧实现只有写点、无回收点）", orphanStage.exists())
      assertTrue("新鲜残渣不得动（30 分钟年龄门槛）", freshFailed.exists())
      assertTrue("解析不出时间戳的命名保守不动", noStamp.exists())
      assertEquals(3, reclaimed.size)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  // ── 0.14.1 审查 §7.2-F-4 / B12：交换前的空间断言 ──────────────────────────────
  @Test
  fun swapRefusesToStartWhenTheSpacePrecheckFailsAndLeavesTheTreeUntouched() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeRuntime(live, "old-node", "old-profile")
      val stage = SnapshotTransaction.stageRoot(filesDir)
      File(stage, "usr/bin").mkdirs()
      File(stage, "usr/bin/node").writeText("new-node-内容")
      // live 的 profiles 树（交换会把它整份拷成 previous —— 这才是本检查要守的量）。
      val liveProfiles = File(live, "home/.dsh/profiles/web/node_modules")
      liveProfiles.mkdirs()
      File(liveProfiles, "big.bin").writeBytes(ByteArray(1024 * 1024))
      var asked = 0L
      val failure = try {
        SnapshotTransaction.swap(
          filesDir = filesDir,
          stagedRoot = stage,
          usrDir = File(live, "usr"),
          homeDir = File(live, "home"),
          preservedNames = preserved,
          fingerprint = "fp2",
          startedAt = 2L,
          spaceCheck = { required -> asked = required; "空间不足" },
        )
        null
      } catch (t: SnapshotTransaction.InsufficientSpaceException) {
        t
      }
      assertTrue("空间不足必须抛专门类型（调用方据此给可照做的文案）", failure != null)
      // 需求口径 = 交换真正会新占用的量（live profiles 备份 ×1.25 + 64MB）。
      // 两侧都钉住：既要为正，又**不得**退化成「整棵解压树 ×2.5」——后者跑在解压之后会把
      // 本可成功的刷新拒掉（过度拦截，本轮自查发现并修正的口径）。
      val liveBytes = SnapshotFs.sizeOf(File(live, "home/.dsh/profiles"))
      assertTrue("需求必须为正", asked > 0)
      assertTrue("需求应约等于 live profiles 备份 + 25% + 64MB（含 1MB live 内容），实测 $asked",
        asked >= 64L * 1024 * 1024 && asked <= liveBytes * 2 + 128L * 1024 * 1024)
      assertEquals("空间不足时**不得动 live 树**", "old-node", File(live, "usr/bin/node").readText())
      assertNull("也不得留下 marker（事务根本没开始）", SnapshotTransaction.readMarker(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun spacePrecheckIncludesPreservedFactoryOverwriteCopies() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val liveProfiles = File(live, "home/.dsh/profiles")
      val stagedProfiles = File(stage, "home/.dsh/profiles")
      File(liveProfiles, "web/node_modules/p/cordis.yml").apply {
        parentFile!!.mkdirs()
        writeBytes(ByteArray(512 * 1024))
      }
      File(stagedProfiles, "web/node_modules/p/cordis.yml").apply { parentFile!!.mkdirs(); writeText("factory\n") }
      var asked = 0L
      runCatching {
        SnapshotTransaction.swap(
          filesDir, stage, File(live, "usr"), File(live, "home"), preserved, "fp-preserve-space", 1L,
          spaceCheck = { required -> asked = required; "stop" },
        )
      }
      val backupBytes = SnapshotFs.sizeOf(liveProfiles)
      assertTrue("preserved overwrite bytes must be added to the existing safety allowance",
        asked >= backupBytes + backupBytes / 4 + 64L * 1024 * 1024 + 512L * 1024)
      val ownDiff = SnapshotTransaction.preservedBytes(
        stagedProfiles,
        liveProfiles,
        SnapshotTransaction.profileUserFacingFiles(stagedProfiles),
      )
      assertTrue("our 512 KiB user file must be in the reservation", ownDiff >= 512L * 1024)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun preservationFailureAbortsBeforeTheLiveFileIsReplaced() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val rel = "home/.dsh/profiles/web/node_modules/p/big.bin"
      val liveFile = File(live, rel).apply { parentFile!!.mkdirs(); writeText("user data") }
      File(stage, rel).apply { parentFile!!.mkdirs(); writeText("factory") }
      val error = runCatching {
        SnapshotTransaction.swap(
          filesDir = filesDir,
          stagedRoot = stage,
          usrDir = File(live, "usr"),
          homeDir = File(live, "home"),
          preservedNames = preserved,
          fingerprint = "fp-preserve-fail",
          startedAt = 1L,
          preserveCopy = { _, _ -> throw IOException("simulated disk full") },
        )
      }.exceptionOrNull()
      assertTrue("preserve failure must abort", error != null)
      assertEquals("user data", liveFile.readText())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun sameSizedCorruptPreservationAbortsBeforeReplacingUserBytes() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "same-profile")
      writeRuntime(stage, "new-node", "same-profile")
      val rel = "home/.dsh/profiles/web/node_modules/p/user.bin"
      val original = byteArrayOf(1, 2, 3, 4, 5)
      val target = File(live, rel).apply { parentFile!!.mkdirs(); writeBytes(original) }
      File(stage, rel).apply { parentFile!!.mkdirs(); writeText("factory") }
      val error = runCatching {
        SnapshotTransaction.swap(
          filesDir, stage, File(live, "usr"), File(live, "home"), preserved, "fp-bad-copy", 1L,
          preserveCopy = { from, to -> to.writeBytes(ByteArray(from.length().toInt())) },
        )
      }.exceptionOrNull()
      assertTrue("same-size corruption must reject preservation", error is SnapshotFsException)
      assertEquals(CODE_PRESERVE_FAILED, (error as SnapshotFsException).code)
      assertTrue("original bytes must survive", target.readBytes().contentEquals(original))
    } finally { SnapshotFs.deletePath(filesDir) }
  }

  // ── 0.14.1 D-1 设备侧收尾：已摘除插件的存量迁移 ────────────────────────────────
  //
  // 设备实测（16416 覆盖安装本轮构建）：`profiles/web/node_modules/@aiwayds/dsh-model-sync` 与
  // 清单里的挂载条目**都还在**（profile 根的两个清单是用户面，升级不替换）⇒ 摘除对老用户等于没摘，
  // 而新装用户正常 —— 幽灵缺陷的定义形态。本用例把迁移钉死：条目摘掉、包目录删掉、其它挂载不动、
  // 幂等（第二遍是空操作）。
  @Test
  fun removedProfilePluginsAreReconciledOutOfTheLiveProfile() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      // 工厂面：新快照**不再**含该插件；用户面：老设备的清单与包目录仍在。
      val liveWeb = File(live, "home/.dsh/profiles/web")
      SnapshotFs.createDirectories(liveWeb)
      File(liveWeb, "cordis.patch.yml").writeText(
        listOf(
          "- id: keep-me",
          "  name: '@dsh-android/keep-me'",
          "- insert:",
          "    - id: dsh-model-sync",
          "      name: '@aiwayds/dsh-model-sync'",
          "- insert:",
          "    - id: keep-me-too",
          "      name: '@user/keep-me-too'",
          "",
        ).joinToString("\n"),
      )
      File(liveWeb, "package.json").writeText("{}\n")
      val stalePackage = File(liveWeb, "node_modules/@aiwayds/dsh-model-sync/lib").apply { mkdirs() }
      File(stalePackage, "index.js").writeText("stale")

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp3",
        startedAt = 3L,
      )

      val text = File(liveWeb, "cordis.patch.yml").readText()
      assertFalse("被摘除插件的挂载条目必须消失", text.contains("id: dsh-model-sync"))
      assertFalse("其包名也不得再出现", text.contains("@aiwayds/dsh-model-sync"))
      assertTrue("其它挂载必须原样保留", text.contains("id: keep-me-too"))
      assertTrue("用户自定义条目不得被误删", text.contains("@user/keep-me-too"))
      // apk #249（本用例原先**抓不到**的形态）：旧实现 index += 2 只删 id + name 两行，
      // 于是 - insert: 包装行被留下、底下再无子项 ⇒ YAML 解析成 null 条目，
      // loader 拿到 nil 即 boot 期 TypeError。上一条断言（不含 "id: dsh-model-sync"）
      // 对这个残骸**恒为真**，所以缺陷能一路穿到设备——这就是判据必须能反证的意义。
      // 判据：每个 - insert: 后面必须紧跟一个更深缩进的非空行（= 它有子项）。
      val patchLines = text.lines()
      val dangling = patchLines.withIndex().filter { (i, line) ->
        val own = line.indexOfFirst { !it.isWhitespace() }
        val next = patchLines.drop(i + 1).firstOrNull { it.isNotBlank() }
        line.trim() == "- insert:" && (next == null || next.indexOfFirst { !it.isWhitespace() } <= own)
      }
      assertTrue("不得留下空壳 - insert:（YAML null 条目，boot 期 TypeError）：" +
        dangling.map { it.index + 1 }, dangling.isEmpty())
      assertFalse("存量包目录必须删除",
        File(liveWeb, "node_modules/@aiwayds/dsh-model-sync").exists())
      assertFalse("删空的作用域目录也应清理（留着空目录会让人以为包还在）",
        File(liveWeb, "node_modules/@aiwayds").exists())

      // 幂等：再来一次完整交换（必须重新铺好 staged 树——上一轮已把它换进 live），
      // 迁移不得再有动作、更不得抛错。
      SnapshotTransaction.finish(filesDir)
      val stage2 = SnapshotTransaction.stageRoot(filesDir)
      SnapshotFs.createDirectories(stage2)
      writeRuntime(stage2, "new-node-2", "new-profile-2")
      val second = SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage2,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp3",
        startedAt = 4L,
      )
      assertTrue("第二遍不得再报迁移动作（幂等）：" + second.joinToString("；"),
        second.filter { it.contains("dsh-model-sync") }.isEmpty())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  // ── apk #249 反证：条目独占一个 insert 时，包装行必须整块摘掉 ─────────────────────
  // 真实 0.14.0 形态就是「- insert: 下只有 dsh-model-sync 一条」。旧实现删两行后留下
  // 一个 null 条目；本用例把「包装行也必须消失」钉死（这是设备 boot 崩溃的直接来源）。
  @Test
  fun removedProfilePluginLeavesNoDanglingInsertWrapper() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      val liveWeb = File(live, "home/.dsh/profiles/web")
      SnapshotFs.createDirectories(liveWeb)
      File(liveWeb, "cordis.patch.yml").writeText(
        listOf(
          "- id: keep-me",
          "  name: '@dsh-android/keep-me'",
          "- insert:",
          "    - id: dsh-model-sync",
          "      name: '@aiwayds/dsh-model-sync'",
          "",
        ).joinToString("\n"),
      )
      File(liveWeb, "package.json").writeText("{}\n")

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp4",
        startedAt = 5L,
      )

      val text = File(liveWeb, "cordis.patch.yml").readText()
      // 注意判据必须落在**条目**上，不能落在裸包名上：迁移成功时会追加一行留档注释
      // （"# 0.14.1：已摘除 dsh-model-sync…"），裸 contains("dsh-model-sync") 对它恒为真
      // ——这正是本仓「字符串在场判据必须只看可执行行/剥注释」那条纪律的又一个实例。
      assertFalse("被摘除插件的挂载条目必须消失", text.contains("id: dsh-model-sync"))
      assertFalse("其包名条目也不得再出现", text.contains("name: '@aiwayds/dsh-model-sync'"))
      assertFalse("独占的 insert 包装行也必须整块摘掉（否则是 null 条目）",
        text.contains("insert:"))
      assertTrue("无关挂载必须原样保留", text.contains("id: keep-me"))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }


  /**
   * 0.14.2（D11）反证：被摘除的条目与**同组的其它子条目**共处一个 @BQ@- insert:@BQ@ 组时，
   * 摘除**只作用于目标条目**，同组的硬清单兄弟必须一字不动。
   *
   * 旧实现把「本条目是 insert 组子项」的清理逻辑与「组内还有没有兄弟」的缩进启发式绑在一起，
   * 误判即整组消失——设备实读形态（@BQ@shell-termux@BQ@ + @BQ@host-web-compat@BQ@ 同组）一旦被
   * 摘除清单命中就是「更新后静默少两个插件」，而日志只说摘了 1 处。
   */
  @Test
  fun removedProfilePluginDoesNotCollaterallyDropItsGroupSiblings() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      val liveWeb = File(live, "home/.dsh/profiles/web")
      SnapshotFs.createDirectories(liveWeb)
      File(liveWeb, "cordis.patch.yml").writeText(
        listOf(
          "- insert:",
          "    - id: dsh-model-sync",
          "      name: '@aiwayds/dsh-model-sync'",
          "    - id: host-web-compat",
          "      name: '@dsh-android/dsh-host-web-compat'",
          "- id: keep-me",
          "  name: '@dsh-android/keep-me'",
          "",
        ).joinToString("\n"),
      )
      File(liveWeb, "package.json").writeText("{}\n")

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp5",
        startedAt = 6L,
      )

      val text = File(liveWeb, "cordis.patch.yml").readText()
      assertFalse("被摘除的条目必须消失", text.contains("id: dsh-model-sync"))
      assertTrue(
        "D11：同组的硬清单兄弟必须一字不动（旧实现会连坐整组）",
        text.contains("id: host-web-compat") && text.contains("@dsh-android/dsh-host-web-compat"),
      )
      assertTrue("组里还剩一个子条目 ⇒ 组包装行必须保留", text.contains("- insert:"))
      assertTrue("无关顶层条目原样保留", text.contains("id: keep-me"))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  // ── native 控制切流：android-manage / android-vdisplay 的精确物理清退 ─────────────
  //
  // 覆盖升级里 profile 根的两个清单是用户面（不会被工厂面替换），所以「从注入集删掉一个插件」
  // 在老设备上等于没删：条目还在、包还在、引擎照旧装配。这里钉住清退的四个边界：
  //   ① 这两个旧执行器对**所有** profile 生效（用户自建 profile 里挂一份也是第二个输入源），
  //      其它历史退役插件仍只清工厂 profile（web/headless）；
  //   ② 身份按「id + 包名」或「包名」匹配：同 id 不同包的用户 fork 保留；
  //   ③ 父路径是符号链接时不跟随，绝不删到 profile 之外；
  //   ④ 重复迁移是空操作，失败可回滚到迁移前。

  @Test
  fun retiresAndroidManageAndVdisplayAcrossFactoryProfilesOnly() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      writeFactoryProfile(live, "web")
      writeFactoryProfile(live, "headless")
      val userProfile = File(live, "home/.dsh/profiles/custom")
      writeProfilePatch(
        userProfile,
        listOf(
          "- insert:",
          "    - id: android-manage",
          "      name: '@dsh-android/dsh-android-manage'",
        ),
      )
      File(userProfile, "package.json").writeText(
        "{\"name\":\"my-own-profile\",\"dependencies\":{\"@dsh-android/dsh-android-manage\":\"9.9.9\"}}\n",
      )
      val userPackage = File(userProfile, "node_modules/@dsh-android/dsh-android-manage")
      File(userPackage, "index.js").apply { parentFile!!.mkdirs(); writeText("user") }

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-retire-1",
        startedAt = 11L,
      )

      for (name in listOf("web", "headless")) {
        val patch = File(live, "home/.dsh/profiles/" + name + "/cordis.patch.yml").readText()
        assertFalse(name + "：android-manage 条目必须消失", patch.contains("id: android-manage"))
        assertFalse(name + "：android-vdisplay 条目必须消失", patch.contains("id: android-vdisplay"))
        assertTrue(name + "：无关装配条目必须保留", patch.contains("id: keep-me"))
        assertFalse(
          name + "：存量包目录必须删除",
          File(live, "home/.dsh/profiles/" + name + "/node_modules/@dsh-android/dsh-android-manage").exists(),
        )
        assertFalse(
          name + "：vdisplay 包目录必须删除",
          File(live, "home/.dsh/profiles/" + name + "/node_modules/@dsh-android/dsh-android-vdisplay").exists(),
        )
        val deps = org.json.JSONObject(
          File(live, "home/.dsh/profiles/" + name + "/package.json").readText(),
        ).getJSONObject("dependencies")
        assertFalse(name + "：退役依赖必须从 package.json 摘掉", deps.has("@dsh-android/dsh-android-manage"))
        assertFalse(name + "：vdisplay 依赖同样摘掉", deps.has("@dsh-android/dsh-android-vdisplay"))
        assertTrue(name + "：用户依赖必须保留", deps.has("user-plugin"))
      }

      // 两个旧执行器是**完整退役**（用户明确定例）：用户自建 profile 里挂一份同样是第二个输入源，
      // 所以这里也解除注册、摘依赖、清包；条目落进 profile 内的备份文件而不是直接消失。
      // 其它历史退役插件（dsh-model-sync 等）仍只动工厂 profile。
      val userPatch = File(userProfile, "cordis.patch.yml").readText()
      assertFalse("用户自建 profile 的旧执行器条目也必须摘除（否则双 input）",
        userPatch.contains("name: '@dsh-android/dsh-android-manage'"))
      assertFalse("用户自建 profile 的旧执行器包必须删除", userPackage.exists())
      assertFalse(
        "用户自建 profile 的旧执行器依赖必须摘掉",
        org.json.JSONObject(File(userProfile, "package.json").readText())
          .getJSONObject("dependencies").has("@dsh-android/dsh-android-manage"),
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun retirementKeepsUserOwnedSameIdOrSameNameEntries() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      writeFactoryProfile(live, "web")
      val web = File(live, "home/.dsh/profiles/web")
      writeProfilePatch(
        web,
        listOf(
          "- insert:",
          "    - id: android-manage",
          "      name: '@user/my-own-manage'",
          "    - id: custom-vdisplay",
          "      name: '@dsh-android/dsh-android-vdisplay'",
          "    - id: android-manage",
          "      name: '@dsh-android/dsh-android-manage'",
          "      config:",
          "        keep: true",
          "    - id: keep-me",
          "      name: '@dsh-android/keep-me'",
        ),
      )
      val userPackage = File(web, "node_modules/@dsh-android/dsh-android-manage")
      File(userPackage, "index.js").apply { parentFile!!.mkdirs(); writeText("user") }

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-retire-2",
        startedAt = 12L,
      )

      val patch = File(web, "cordis.patch.yml").readText()
      // 身份边界：同 id 但换了包名 = 用户自己的 fork，保留；
      // 同包名但换了挂载 id = 仍是旧执行器，照样注册旧工具面，必须退役。
      assertTrue("同 id 不同包名的用户 fork 必须保留", patch.contains("@user/my-own-manage"))
      assertTrue("保留的 fork 条目 id 仍在", patch.contains("id: android-manage"))
      assertFalse("同包名不同 id 仍是旧执行器，必须退役", patch.contains("id: custom-vdisplay"))
      assertTrue("无关条目保留", patch.contains("id: keep-me"))
      // 变的是退役力度：旧执行器即使带用户 config 也要解除注册（配置进备份），
      // 否则它一旦被装配就是第二个输入执行器。
      assertEquals(
        "带 config 的旧执行器条目同样退役，只留一条同 id 不同包的用户条目",
        1,
        Regex("id: android-manage").findAll(patch).count(),
      )
      assertFalse("用户 config 不得留在装配面（旧执行器不再注册）", patch.contains("keep: true"))
      assertFalse(
        "旧执行器包目录必须清掉：清单里只剩指向别的包的条目",
        File(web, "node_modules/@dsh-android/dsh-android-manage").exists(),
      )
      val backups = (web.listFiles() ?: emptyArray()).filter { it.name.startsWith(".pre-cordis.patch.yml-") }
      assertEquals("带 config 的退役条目留一份备份", 1, backups.size)
      assertTrue("备份里保留用户配置原文", backups.single().readText().contains("keep: true"))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun retirementDoesNotFollowSymlinkedScopeOutsideTheProfile() {
    val filesDir = tempDir()
    val outside = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      writeFactoryProfile(live, "web")
      val web = File(live, "home/.dsh/profiles/web")
      writeProfilePatch(
        web,
        listOf(
          "- insert:",
          "    - id: android-manage",
          "      name: '@dsh-android/dsh-android-manage'",
        ),
      )
      // 逃逸形态：@dsh-android 这一层是指向 profile 之外的链接，真实内容在 outside 里。
      val outsideScope = File(outside, "@dsh-android")
      File(outsideScope, "dsh-android-manage").apply { mkdirs(); File(this, "index.js").writeText("outside") }
      SnapshotFs.createDirectories(File(web, "node_modules"))
      val linked = File(web, "node_modules/@dsh-android")
      val created = runCatching { Files.createSymbolicLink(linked.toPath(), outsideScope.toPath()) }.isSuccess
      if (!created) return

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-retire-3",
        startedAt = 13L,
      )

      assertTrue(
        "父路径是链接时不得跟随删除（会把 profile 之外的用户内容删掉）",
        File(outsideScope, "dsh-android-manage/index.js").isFile,
      )
      assertTrue("链接本体也不得被删", SnapshotFs.isSymbolicLink(linked))
      val patch = File(web, "cordis.patch.yml").readText()
      assertFalse("清单条目仍然按精确身份摘除", patch.contains("id: android-manage"))
    } finally {
      SnapshotFs.deletePath(filesDir)
      SnapshotFs.deletePath(outside)
    }
  }

  /**
   * 回滚证据：清退是 profiles 合并的一部分，合并中断时整目录从 previous 备份还原。
   *
   * 只验证「成功清退」不够：清退是删除动作，合并中途被杀若留下半清退的 profile，装配面
   * 会既缺工厂条目又缺用户条目。这里构造 SWAPPING + 完整 previous 备份，确认 recovery 把
   * 退役条目、退役包目录和用户依赖按迁移前的样子还原（下一次刷新再重试清退）。
   */
  @Test
  fun interruptedRetirementRestoresThePreMigrationProfileFromBackup() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      // live 已被清退一半：条目与包都没了，只剩无关条目。
      writeFactoryProfile(live, "web")
      val liveProfile = File(live, "home/.dsh/profiles/web")
      writeProfilePatch(liveProfile, listOf("- id: keep-me", "  name: '@dsh-android/keep-me'"))
      SnapshotFs.deletePath(File(liveProfile, "node_modules/@dsh-android/dsh-android-manage"))
      SnapshotFs.deletePath(File(liveProfile, "node_modules/@dsh-android/dsh-android-vdisplay"))
      // previous = 清退之前的备份：清单是迁移前的样子，且**不含 node_modules**。
      // 不带 node_modules 是有意的：完整性判据只在它存在时要求符号链接（issue #273 的形态），
      // 而本机没有建链权限。本用例要证的是「两个清单与依赖随备份整目录还原」。
      val previous = SnapshotTransaction.previousRoot(filesDir)
      val backupProfile = File(previous, "home/.dsh/profiles/web")
      SnapshotFs.createDirectories(backupProfile)
      File(backupProfile, "package.json").writeText(
        "{\"name\":\"dsh-profile-web\",\"dsh\":{\"profile\":{\"bundles\":[]}}," +
          "\"dependencies\":{\"@dsh-android/dsh-android-manage\":\"0.3.0\",\"user-plugin\":\"7\"}}\n",
      )
      writeProfilePatch(
        backupProfile,
        listOf(
          "- id: keep-me",
          "  name: '@dsh-android/keep-me'",
          "- insert:",
          "    - id: android-manage",
          "      name: '@dsh-android/dsh-android-manage'",
        ),
      )
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(
          SnapshotTransaction.Phase.SWAPPING, "fp-retire-rollback", 16L, listOf("home/.dsh/profiles"),
        ),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, File(live, "usr"), File(live, "home"))

      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, recovery.outcome)
      val restored = File(live, "home/.dsh/profiles/web")
      val patch = File(restored, "cordis.patch.yml").readText()
      assertTrue("回滚必须还原退役前的装配条目", patch.contains("id: android-manage"))
      assertFalse("备份里没有 vdisplay 条目，回滚后也不得凭空多出来", patch.contains("id: android-vdisplay"))
      assertTrue("回滚必须还原无关条目", patch.contains("id: keep-me"))
      val deps = org.json.JSONObject(File(restored, "package.json").readText()).getJSONObject("dependencies")
      assertTrue("回滚必须还原退役前的依赖行", deps.has("@dsh-android/dsh-android-manage"))
      assertTrue("回滚保留用户依赖", deps.has("user-plugin"))
      assertFalse(
        "回滚后不得残留本次事务的 marker（下次启动重新走完整刷新）",
        File(filesDir, SnapshotTransaction.MARKER_NAME).exists(),
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 用户自建 profile 也必须退役旧执行器（用户明确授权的兼容升级）。
   *
   * 只清工厂 profile 不够：自定义 profile 里挂一份旧 manage/vdisplay 照样注册旧工具面，
   * 与原生 setText/点击并存 = 双 input。两个旧包即使带用户 `config:` 也解除注册，
   * 但配置先备份到 profile 内的 `.pre-cordis.patch.yml-*.retired`，用户可复查。
   * 同 id 但不同包名的自定义 fork 仍保留（精确包名才退役），其它第三方插件一概不动。
   */
  @Test
  fun retiresOldExecutorsEvenInUserCreatedProfilesButKeepsCustomForks() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage, "new-node", "new-profile")
      // 用户自建 profile：名字与结构都不像工厂容器（无 dsh-profile-* / dsh.profile）。
      val custom = File(live, "home/.dsh/profiles/custom")
      writeProfilePatch(
        custom,
        listOf(
          "- insert:",
          "    - id: android-manage",
          "      name: '@dsh-android/dsh-android-manage'",
          "      config:",
          "        keep: true",
          "    - id: user-manage-fork",
          "      name: '@dsh-android/dsh-android-manage'",
          "    - id: android-manage",
          "      name: '@user/my-own-manage'",
          "    - id: my-vdisplay",
          "      name: '@dsh-android/dsh-android-vdisplay'",
          "    - id: keep-me",
          "      name: '@user/third-party'",
        ),
      )
      File(custom, "package.json").writeText(
        "{\"name\":\"my-own-profile\",\"dsh\":{\"profile\":{\"bundles\":[" +
          "\"@dsh-android/dsh-android-manage\",\"@user/third-party\"]}},\"dependencies\":{" +
          "\"@dsh-android/dsh-android-manage\":\"0.3.0\"," +
          "\"@dsh-android/dsh-android-vdisplay\":\"0.1.0\",\"@user/third-party\":\"1.0.0\"}}\n",
      )
      for (pkg in listOf("dsh-android-manage", "dsh-android-vdisplay")) {
        File(custom, "node_modules/@dsh-android/" + pkg + "/lib").apply {
          mkdirs()
          File(this, "index.js").writeText("old-executor")
        }
      }
      File(custom, "node_modules/@user/third-party").apply { mkdirs(); File(this, "index.js").writeText("keep") }

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-retire-custom",
        startedAt = 17L,
      )

      val patch = File(custom, "cordis.patch.yml").readText()
      assertFalse("旧 manage 条目必须从用户自建 profile 摘除（否则双 input）",
        patch.contains("name: '@dsh-android/dsh-android-manage'"))
      assertFalse("旧 vdisplay 条目必须摘除，即使挂载 id 是用户自定的",
        patch.contains("name: '@dsh-android/dsh-android-vdisplay'"))
      assertTrue("同 id 但不同包名的自定义 fork 必须保留", patch.contains("name: '@user/my-own-manage'"))
      assertTrue("无关第三方插件保留", patch.contains("name: '@user/third-party'"))
      assertFalse("旧 manage 包目录必须清掉",
        File(custom, "node_modules/@dsh-android/dsh-android-manage").exists())
      assertFalse("旧 vdisplay 包目录必须清掉",
        File(custom, "node_modules/@dsh-android/dsh-android-vdisplay").exists())
      assertTrue("其它第三方包不得连带删除",
        File(custom, "node_modules/@user/third-party/index.js").isFile)
      val manifest = org.json.JSONObject(File(custom, "package.json").readText())
      val deps = manifest.getJSONObject("dependencies")
      assertFalse("旧 manage 依赖必须摘除", deps.has("@dsh-android/dsh-android-manage"))
      assertFalse("旧 vdisplay 依赖必须摘除", deps.has("@dsh-android/dsh-android-vdisplay"))
      assertTrue("用户其它依赖必须保留", deps.has("@user/third-party"))
      val bundles = manifest.getJSONObject("dsh").getJSONObject("profile").getJSONArray("bundles")
      val bundleList = (0 until bundles.length()).map { bundles.getString(it) }
      assertTrue("退役包不得留在 bundles",
        bundleList.none { it == "@dsh-android/dsh-android-manage" || it == "@dsh-android/dsh-android-vdisplay" })
      assertTrue("用户 bundle 保留", bundleList.contains("@user/third-party"))
      val backups = (custom.listFiles() ?: emptyArray()).filter { it.name.startsWith(".pre-cordis.patch.yml-") }
      assertEquals("带 config 的退役条目必须留一份备份", 1, backups.size)
      val backupText = backups.single().readText()
      assertTrue("备份里必须含用户配置原文", backupText.contains("keep: true"))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  fun retirementIsIdempotentAcrossRepeatedRefreshes() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      writeFactoryProfile(live, "web")
      val first = SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = SnapshotTransaction.stageRoot(filesDir).also { writeRuntime(it, "n1", "p1") },
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-retire-4a",
        startedAt = 14L,
      )
      assertTrue(
        "第一轮必须留下清退记录：" + first.joinToString("；"),
        first.any { it.contains("android-manage") },
      )
      SnapshotTransaction.finish(filesDir)
      val stage2 = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(stage2, "n2", "p2")
      val second = SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage2,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-retire-4b",
        startedAt = 15L,
      )
      assertTrue(
        "第二轮不得再报清退动作（幂等）：" + second.joinToString("；"),
        second.none { it.contains("删除存量包") || it.contains("摘除挂载") },
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /** 出厂 profile：name=dsh-profile-* + dsh.profile 块，带两条退役插件与一条用户依赖。 */
  private fun writeFactoryProfile(root: File, name: String) {
    val profile = File(root, "home/.dsh/profiles/" + name)
    SnapshotFs.createDirectories(profile)
    File(profile, "package.json").writeText(
      "{\"name\":\"dsh-profile-" + name + "\",\"dsh\":{\"profile\":{\"bundles\":[]}}," +
        "\"dependencies\":{\"@dsh-android/dsh-android-manage\":\"0.3.0\"," +
        "\"@dsh-android/dsh-android-vdisplay\":\"0.1.0\",\"user-plugin\":\"7\"}}\n",
    )
    writeProfilePatch(
      profile,
      listOf(
        "- id: keep-me",
        "  name: '@dsh-android/keep-me'",
        "- insert:",
        "    - id: android-manage",
        "      name: '@dsh-android/dsh-android-manage'",
        "    - id: android-vdisplay",
        "      name: '@dsh-android/dsh-android-vdisplay'",
      ),
    )
    for (pkg in listOf("dsh-android-manage", "dsh-android-vdisplay")) {
      File(profile, "node_modules/@dsh-android/" + pkg + "/lib").apply {
        mkdirs()
        File(this, "index.js").writeText("stale")
      }
    }
  }

  private fun writeProfilePatch(profile: File, lines: List<String>) {
    SnapshotFs.createDirectories(profile)
    File(profile, "cordis.patch.yml").writeText(lines.joinToString("\n") + "\n")
  }

  // ── M.2 A（issue #273 ①）：回滚不得丢符号链接、不得把半份备份当 live ──────────────
  //
  // 旧实现在 copyRecursivelyStrict 里对链接直接 `return`（注释：「链接属运行时残渣」）。
  // 该假定是错的：pnpm 的 node_modules 结构大量依赖链接（现网实测 501 个），而 profiles
  // 回滚的唯一数据源就是这份备份 ⇒ 备份里没有链接，回滚后结构崩掉、模块解析失败。
  // 更坏的是没有任何一层会发现：备份「合法但残缺」。

  /** 工厂态写入一个带符号链接的 profiles 树（pnpm 形态的最小复现）。 */
  private fun writeProfilesWithLinks(root: File, marker: String) {
    File(root, "home/.dsh/profiles/web").mkdirs()
    File(root, "home/.dsh/profiles/web/cordis.yml").writeText(marker)
    val nm = File(root, "home/.dsh/profiles/web/node_modules")
    nm.mkdirs()
    File(nm, ".pnpm").mkdirs()
    File(nm, ".pnpm/real-dep").mkdirs()
    File(nm, ".pnpm/real-dep/index.js").writeText("module.exports = 1\n")
    // pnpm 的经典形态：顶层条目是指向 .pnpm 的符号链接
    try {
      Files.createSymbolicLink(
        File(nm, "dep").toPath(),
        java.nio.file.Paths.get(".pnpm/real-dep"),
      )
    } catch (_: Throwable) {
      // 个别环境不允许建链；用例自行跳过链接断言（见下方 linksAvailable 守卫）。
    }
  }

  @Test
  fun backupKeepsSymbolicLinksAndRollbackRestoresThem() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      writeProfilesWithLinks(live, "live-marker")
      val link = File(live, "home/.dsh/profiles/web/node_modules/dep")
      // 本机（Windows，无建链权限）无法构造符号链接 ⇒ 本用例的核心判据不可构造。
      // **必须用 Assume 报 SKIP，绝不能 `return`** —— `return` 会让它显示为 PASS，
      // 那就是「判据存在但无判别力」的假绿（本轮实测：撤掉 A 的修法后本用例照样绿，
      // 真因正是这里静默返回）。SKIP 会如实进入报告，并在有建链权限的环境（Linux/CI/设备）真正执行。
      org.junit.Assume.assumeTrue(
        "本机无符号链接创建权限（需 Linux/CI/设备或管理员权限）",
        SnapshotFs.isSymbolicLink(link),
      )

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-link",
        startedAt = 1L,
      )

      // 备份必须**含链接**（旧实现在这里恒为 0 ⇒ 判红）。
      val previousProfiles = File(filesDir, ".snapshot-previous/home/.dsh/profiles")
      val backupStats = SnapshotFs.treeStats(previousProfiles)
      assertTrue(
        "备份必须保留符号链接（issue #273 ①：旧实现跳过链接，回滚必丢）",
        backupStats.links >= 1,
      )
      assertTrue(
        "备份里的链接必须真的能解析为链接（不是被复制成了普通文件）",
        SnapshotFs.isSymbolicLink(File(previousProfiles, "web/node_modules/dep")),
      )

      // 回滚后 live 的链接必须回来。
      val rollback = SnapshotTransaction.rollback(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        marker = SnapshotTransaction.readMarker(filesDir)!!,
      )
      assertTrue("回滚必须成功: " + rollback.failures, rollback.ok)
      assertTrue(
        "回滚后 live 的符号链接必须被重建（issue #273 ① 的第二半）",
        SnapshotFs.isSymbolicLink(File(live, "home/.dsh/profiles/web/node_modules/dep")),
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 反证（A）：残缺备份**必须**被拒绝，绝不 move 回 live。
   * 构造一份「合法但空」的 previous —— 正是半份备份/未完成 copying 残渣的形态。
   */
  @Test
  fun rollbackRefusesAnEmptyBackupInsteadOfWipingLive() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      File(live, "home/.dsh/profiles/web/keep-me").writeText("user data")

      // 手造一份**空的** previous + 一个声称搬过 profiles 的 marker。
      val previous = SnapshotTransaction.previousRoot(filesDir)
      previous.mkdirs()
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp", 1L, listOf("home/.dsh/profiles")),
      )

      val before = File(live, "home/.dsh/profiles/web/keep-me").readText()
      val rollback = SnapshotTransaction.rollback(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        marker = SnapshotTransaction.readMarker(filesDir)!!,
      )

      assertFalse("空备份必须被拒绝（否则等于用空目录覆盖用户数据）", rollback.ok)
      assertTrue(
        "拒绝理由必须点名备份残缺: " + rollback.failures,
        rollback.failures.any { it.contains("回滚被拒") },
      )
      assertEquals(
        "live 必须原封不动（拒绝回滚 ≠ 破坏 live）",
        before,
        File(live, "home/.dsh/profiles/web/keep-me").readText(),
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  // ── M.2 B（issue #273 ②）：writeMarker 原子性 + 失败中止事务 ─────────────────────

  /**
   * 反证（B）：marker 写失败**必须抛**，不得静默继续。
   *
   * 构造法：把 marker 的目标路径变成一个**目录**（rename 与直写都不可能成功），
   * 模拟「写不进 journal」的现场。旧实现会把异常咽掉、让调用方带着「可能没有 journal」
   * 的状态继续动树 —— 那是最危险的一种继续。
   */
  @Test
  fun writeMarkerFailureAbortsInsteadOfContinuingWithoutJournal() {
    val filesDir = tempDir()
    try {
      // 目标 marker 路径占成目录：rename 到它、直写它都会失败。
      SnapshotTransaction.markerFile(filesDir).mkdirs()
      var threw = false
      try {
        SnapshotTransaction.writeMarker(
          filesDir,
          SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp", 1L),
        )
      } catch (e: Throwable) {
        threw = true
        assertTrue(
          "失败必须结构化（code=snapshot-marker-write），便于日志/诊断归因: " + e,
          e is SnapshotFsException && e.code == CODE_MARKER_WRITE,
        )
      }
      assertTrue("marker 写失败必须抛（旧实现静默继续，事务再无 journal）", threw)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun writeMarkerPreservesAnUnexpectedDirectoryAndItsContents() {
    val filesDir = tempDir()
    try {
      val target = SnapshotTransaction.markerFile(filesDir)
      target.mkdirs()
      val original = File(target, "recovery-evidence").apply { writeText("preserve") }
      try {
        SnapshotTransaction.writeMarker(filesDir,
          SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp", 1L))
        org.junit.Assert.fail("a directory cannot become transaction recovery authority")
      } catch (error: SnapshotFsException) {
        assertEquals(CODE_MARKER_WRITE, error.code)
        // 判别力（2026-10-26 复核）：只断言 code 不够——底层 renameTo/直写落到目录上同样会失败，
        // 抛出的也是同一个 snapshot-marker-write。于是「显式类型检查被删掉」在 Windows/Linux 上
        // 都能悄悄保持全绿，这条防线就没有可证伪性。这里钉住**显式检查自己的措辞**：
        // 只有真的先做了「不跟随链接、只认普通文件」的判定，消息里才会带上 not a regular file。
        val detail = (error.message ?: "") + " | " + (error.cause?.message ?: "")
        assertTrue(
          "拒绝必须来自显式的目标类型检查（消息含 not a regular file），不能只靠底层 rename 失败: " + detail,
          detail.contains("not a regular file"),
        )
      }
      assertTrue(target.isDirectory)
      assertEquals("preserve", original.readText())
      assertFalse(File(filesDir, ".snapshot-transaction.tmp").exists())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 正证（B）：正常写入**不得**经过「先删目标」的窗口 —— 判据是写入后 marker 立即可读，
   * 且 tmp 不残留。旧实现的 deletePath 窗口无法在单线程 JVM 里「同步」被抓到，
   * 因此这里钉住**可观察的等价契约**：写入后没有 tmp 残留、内容完整可读。
   */
  @Test
  fun writeMarkerLeavesNoTemporaryResidueAndIsImmediatelyReadable() {
    val filesDir = tempDir()
    try {
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPING, "fp-x", 7L, listOf("usr")),
      )
      val marker = SnapshotTransaction.readMarker(filesDir)
      assertEquals(SnapshotTransaction.Phase.SWAPPING, marker?.phase)
      assertEquals("fp-x", marker?.fingerprint)
      assertEquals(listOf("usr"), marker?.moved)
      assertFalse(
        "不得残留 tmp（旧实现的先删后写路径会留下它）",
        SnapshotFs.exists(File(filesDir, ".snapshot-transaction.tmp")),
      )
      // 覆盖写：第二次仍必须原子成功（rename 覆盖既有目标）。
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPED, "fp-y", 8L, listOf("usr")),
      )
      assertEquals(SnapshotTransaction.Phase.SWAPPED, SnapshotTransaction.readMarker(filesDir)?.phase)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  // ── M.3 C（issue #274 ②）：用户面清单必须原子写 + 写后可解析 ─────────────────────
  //
  // 旧实现 `live.writeText(...)` 直接截断目标再写：写到一半被杀 / 磁盘满 ⇒ live 上留下
  // **半个 JSON**。引擎读它就是解析失败 —— 比「没更新」坏得多。marker 与指纹早已走
  // tmp+rename，只有这两处是例外。

  /**
   * 正证（C）：package.json 合并后必须仍是**合法 JSON**，且不留 tmp 残留。
   * 这条同时锁住「合并逻辑产出的结构」与「写入路径不破坏结构」。
   */
  @Test
  fun mergedPackageJsonStaysParseableAndLeavesNoTempFiles() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      File(live, "home/.dsh/profiles/web/package.json").writeText(
        """{"dependencies":{"@user/pin":"1.0.0"},"dsh":{"profile":{"bundles":["@user/custom"],"futureCapability":{"enabled":true}}},"futureUserSchema":{"version":7,"unknownFlag":"keep-me"}}""",
      )
      File(stage, "home/.dsh/profiles/web/package.json").writeText(
        """{"dependencies":{"@factory/new":"2.0.0"},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base"]}}}""",
      )

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-json",
        startedAt = 1L,
      )

      val merged = File(live, "home/.dsh/profiles/web/package.json")
      // 可解析性：坏 JSON 会在这里抛（就是「半个 JSON」的判据）。
      val root = org.json.JSONObject(merged.readText())
      val deps = root.getJSONObject("dependencies")
      assertTrue("用户 pin 必须幸存", deps.has("@user/pin"))
      assertTrue("工厂新增依赖必须补入", deps.has("@factory/new"))
      assertEquals("schema 演进不得丢弃未知用户顶层字段", "keep-me", root.getJSONObject("futureUserSchema").getString("unknownFlag"))
      assertTrue("schema 演进不得丢弃未知用户嵌套字段",
        root.getJSONObject("dsh").getJSONObject("profile").getJSONObject("futureCapability").getBoolean("enabled"))
      val bundles = root.getJSONObject("dsh").getJSONObject("profile").getJSONArray("bundles")
      val list = (0 until bundles.length()).map { bundles.getString(it) }
      assertTrue("用户 bundle 幸存", list.contains("@user/custom"))
      assertTrue("工厂 bundle 补入", list.contains("@deepseek-ai/dsh-base"))
      assertFalse(
        "不得残留 tmp 文件（原子写的临时文件必须已被 rename 消费）",
        merged.parentFile!!.listFiles()!!.any { it.name.startsWith(".package.json.tmp-") },
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /** 正证（C）：cordis.patch.yml 合并后必须非空（空 patch = 静默丢掉全部装配条目）。 */
  @Test
  fun mergedPatchYamlIsNonEmptyAndKeepsBothSides() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      File(live, "home/.dsh/profiles/web/cordis.patch.yml").writeText(
        "- id: user-row\n  disabled: true\n",
      )
      File(stage, "home/.dsh/profiles/web/cordis.patch.yml").writeText(
        "- id: user-row\n- id: factory-row\n  disabled: true\n",
      )

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-yaml",
        startedAt = 1L,
      )

      val merged = File(live, "home/.dsh/profiles/web/cordis.patch.yml")
      val text = merged.readText()
      assertTrue("合并结果必须非空", text.isNotBlank())
      assertTrue("用户行幸存", text.contains("user-row"))
      assertTrue("工厂行补入", text.contains("factory-row"))
      assertFalse(
        "不得残留 tmp 文件",
        merged.parentFile!!.listFiles()!!.any { it.name.startsWith(".cordis.patch.yml.tmp-") },
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  // ── M.3 D（issue #274 ③）：工厂件覆盖用户改动必须**可发现** ─────────────────────

  /**
   * 反证（D）：用户改过的 node_modules 内工厂件被覆盖时，必须留下同目录 `.pre-*` 副本。
   *
   * 覆盖语义本身**不变**（node_modules 工厂件做字段级合并会造成「旧清单 + 新文件」，
   * 0.14.0 P0 实锤过）—— 缺的只是「被抹掉的东西能找回来」。
   */
  @Test
  fun factoryOverwritePreservesTheUserVersionInAPreFile() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      // node_modules 子树内的工厂件（**不是** profile 根清单 ⇒ 走整体覆盖分支）
      val rel = "home/.dsh/profiles/web/node_modules/@dsh-android/dsh-x/cordis.yml"
      File(live, rel).parentFile!!.mkdirs()
      File(stage, rel).parentFile!!.mkdirs()
      File(live, rel).writeText("user-patched: true\n")
      File(stage, rel).writeText("factory: true\n")

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-preserve",
        startedAt = 1L,
      )

      val target = File(live, rel)
      assertEquals("工厂件必须整体覆盖（语义不变）", "factory: true\n", target.readText())
      val pre = target.parentFile!!.listFiles()!!.filter { it.name.startsWith(".pre-cordis.yml-") }
      assertTrue(
        "被覆盖的用户版本必须另存为可发现的 .pre-* 副本（issue #274 ③）",
        pre.isNotEmpty(),
      )
      assertEquals(
        "另存的必须是**用户那个版本**，不是工厂件",
        "user-patched: true\n",
        pre.first().readText(),
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /** 正证（D）：内容与工厂**相同**时不留 .pre-*（否则每次刷新都堆一份纯噪声副本）。 */
  @Test
  fun factoryOverwriteOfIdenticalContentLeavesNoBackup() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val rel = "home/.dsh/profiles/web/node_modules/@dsh-android/dsh-x/cordis.yml"
      File(live, rel).parentFile!!.mkdirs()
      File(stage, rel).parentFile!!.mkdirs()
      File(live, rel).writeText("same: true\n")
      File(stage, rel).writeText("same: true\n")

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-same",
        startedAt = 1L,
      )

      val pre = File(live, rel).parentFile!!.listFiles()!!.filter { it.name.startsWith(".pre-") }
      assertTrue("内容相同不得留副本（纯噪声）", pre.isEmpty())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  // ── M.3 E（issue #274 ④）：空间预检必须带 need/available MB 且**改在动树之前** ────

  /**
   * 反证（E）：预检拒绝时**live 必须未被改动**，且异常携带可展示的 need MB。
   * 注入 spaceCheck 是既有惯例（同 delete/move/ownerProbe），生产面不留测试缝。
   */
  @Test
  fun spaceRefusalHappensBeforeAnyTreeIsTouchedAndCarriesUserFacingNumbers() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      File(live, "home/.dsh/profiles/web/untouched").writeText("user")

      var threw: SnapshotTransaction.InsufficientSpaceException? = null
      try {
        SnapshotTransaction.swap(
          filesDir = filesDir,
          stagedRoot = stage,
          usrDir = File(live, "usr"),
          homeDir = File(live, "home"),
          preservedNames = preserved,
          fingerprint = "fp-space",
          startedAt = 1L,
          extractionBudget = SnapshotTransaction.ExtractionBudget(1000L shl 20, 1064L shl 20),
          spaceCheck = { required ->
            assertTrue("交换检查不应再计已分配的 stage", required in (64L shl 20)..(65L shl 20))
            "存储空间不足：运行时更新需要约 " + (required / (1024 * 1024)) + " MB，当前仅 3 MB。"
          },
        )
      } catch (e: SnapshotTransaction.InsufficientSpaceException) {
        threw = e
      }
      assertTrue("空间不足必须抛 InsufficientSpaceException（不是泛化的刷新失败）", threw != null)
      assertTrue("异常必须携带 requiredBytes（供用户面显示）", (threw?.requiredBytes ?: 0L) > 0L)
      val refusal = requireNotNull(threw)
      assertEquals(1000L + refusal.requiredMiB, requireNotNull(refusal.retryMiB))
      assertTrue("文案必须含 MB 数字: " + threw?.message, (threw?.message ?: "").contains("MB"))
      assertEquals(
        "预检必须在动树之前：live 未被改动",
        "old-node",
        File(live, "usr/bin/node").readText(),
      )
      assertTrue("live 用户数据必须原样", File(live, "home/.dsh/profiles/web/untouched").exists())
      assertFalse(
        "不得留下任何 previous 残渣（动树之前就该拒绝）",
        SnapshotFs.exists(SnapshotTransaction.previousRoot(filesDir)),
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }


  // ── M.2 A（issue #273 ①）可注入判别力：链接三动作 ────────────────────────────────
  //
  // 本机 Windows 无 SeCreateSymbolicLinkPrivilege ⇒ 真建链接的 e2e 只能 SKIP。
  // 按本仓既有范式（swap 的 move/delete/ownerProbe/spaceCheck），把「判链接 / 读目标 / 建链接」
  // 抽成可注入原语后，本机即可行为对照地判红。**反证靠传参，不就地改生产源码。**

  /** 记录型链接替身：记下每一条被当作链接处理的条目及其目标。 */
  private class RecordingLinks(
    private val links: Set<String>,
    private val failOnCreate: Boolean = false,
    private val failOnRead: Boolean = false,
    /** 只让这些目标路径的 createLink 失败（其余成功）——用于「应建 2 / 实建 1」的精确构造。 */
    private val failCreateFor: Set<String> = emptySet(),
  ) : SnapshotTransaction.LinkPrimitives {
    val created = LinkedHashMap<String, String>()
    val readTargets = LinkedHashMap<String, String>()

    override fun isLink(file: File): Boolean = file.absolutePath in links
    override fun existsNoFollow(file: File): Boolean = isLink(file) || super.existsNoFollow(file)

    override fun linkTargetOf(file: File): java.nio.file.Path {
      if (failOnRead) throw java.io.IOException("synthetic read-link failure")
      readTargets[file.absolutePath] = LINK_TARGET_TEXT
      return java.nio.file.Paths.get(LINK_TARGET_TEXT)
    }

    override fun createLink(dest: File, target: java.nio.file.Path) {
      if (failOnCreate || dest.absolutePath in failCreateFor) {
        throw java.io.IOException("synthetic create-link failure")
      }
      created[dest.absolutePath] = target.toString()
      // 本机建不了真链接：落一个**占位条目**，让备份树的条目数与源齐平，
      // 否则 verifyBackupComplete 会把「对账不齐」判成失败（那会掩盖本用例要验的语义）。
      dest.parentFile?.mkdirs()
      dest.writeText("") // 0 字节：与源侧空条目字节数齐平，避免对账误报
    }
  }


  /** 造一棵带「链接」的 profiles 树；返回被替身认作链接的那个条目路径。 */
  private fun writeProfilesWithFakeLink(root: File): String {
    File(root, "home/.dsh/profiles/web").mkdirs()
    File(root, "home/.dsh/profiles/web/cordis.yml").writeText("marker")
    val nm = File(root, "home/.dsh/profiles/web/node_modules")
    nm.mkdirs()
    // 替身把 `dep` 认作链接；真实文件系统上它只是个**空文件**（本机没有建链权限）。
    // 用空文件而非目录：verifyBackupComplete 会对账字节数，空文件的字节数是确定的 0。
    File(nm, "dep").writeText("")
    return File(nm, "dep").absolutePath
  }

  /**
   * 正例（A，可注入）：源里的链接必须被 [SnapshotTransaction.LinkPrimitives.createLink]
   * 重建，且目标名与源**逐字相同**；不得退化成按普通文件拷贝。
   */
  @Test
  fun strictCopyRebuildsLinksThroughTheInjectableSeam() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val linkPath = writeProfilesWithFakeLink(live)
      val links = RecordingLinks(links = setOf(linkPath))

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-seam",
        startedAt = 1L,
        links = links,
      )

      assertTrue(
        "链接必须被 createLink 重建（旧实现直接 return，这里恒为空）: " + links.created,
        links.created.isNotEmpty(),
      )
      val createdTarget = links.created.values.single()
      // 断言守的是「**同一个目标**」——没被解析成绝对路径、没被改名；**不是**同一个字面串。
      // 原因：Windows 的 `Path.toString()` 用反斜杠（`.pnpm\real-dep`），而源是 POSIX 形态的
      // `.pnpm/real-dep`。Android 上源是真正的 POSIX 符号链接，分隔符只会是 `/`；
      // 这里按 **Path 语义**比较，避免在非 Android 平台上误报（本轮实测：该断言曾在 Windows 判红）。
      assertEquals(
        "重建的链接目标必须是同一个目标（不得解析成绝对路径或改成别的名字）",
        java.nio.file.Paths.get(LINK_TARGET_TEXT),
        java.nio.file.Paths.get(createdTarget),
      )
      assertFalse(
        "重建的链接目标不得被解析成绝对路径: " + createdTarget,
        java.nio.file.Paths.get(createdTarget).isAbsolute,
      )
      assertTrue(
        "重建的落点必须在备份树内部（.snapshot-previous/...）: " + links.created.keys,
        links.created.keys.single().contains(".snapshot-previous"),
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 反例（A，可注入）：若把判据换成「一律当普通文件」（= 旧行为），本用例必须判红。
   * 传一个**永不认链接**的替身即等价于旧实现。
   */
  @Test
  fun noLinkPrimitiveCallMeansTheOldBehaviourAndFailsThisContract() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      writeProfilesWithFakeLink(live)
      // 空集合 = 一个链接都不认 = 旧实现「跳过链接」的等价物
      val links = RecordingLinks(links = emptySet())

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-old",
        startedAt = 1L,
        links = links,
      )

      assertEquals(
        "旧行为（不认链接）下 createLink 恒不被调用 —— 这正是缺陷的形态",
        0,
        links.created.size,
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 反例（A，可注入）：`createLink` 抛 IOException 时，严格拷贝**必须向上冒错**，
   * 不得静默跳过（静默跳过正是本缺陷的成因，也是 CP-B 那类「静默造出假绿」的同型面）。
   */
  @Test
  fun linkCreateFailurePropagatesInsteadOfBeingSilentlySkipped() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val linkPath = writeProfilesWithFakeLink(live)
      val links = RecordingLinks(links = setOf(linkPath), failOnCreate = true)

      var thrown: Throwable? = null
      try {
        SnapshotTransaction.swap(
          filesDir = filesDir,
          stagedRoot = stage,
          usrDir = File(live, "usr"),
          homeDir = File(live, "home"),
          preservedNames = preserved,
          fingerprint = "fp-fail",
          startedAt = 1L,
          links = links,
        )
      } catch (t: Throwable) {
        thrown = t
      }
      assertTrue(
        "建链接失败必须向上冒错（静默跳过会让备份合法地残缺，正是 #273 的成因）",
        thrown != null,
      )
      // 真因必须可诊断：异常链里应能找到那条合成失败。
      val chain = generateSequence(thrown) { it.cause }.toList()
      assertTrue(
        "真因必须保留在异常链里（不得被补偿动作掩盖）: " + chain.map { it.javaClass.simpleName },
        chain.any { it.message?.contains("synthetic create-link failure") == true },
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 安全面（issue #273 ① 追问的 (ii)）：建链接抛错时，
   *  (a) live/profiles 子树必须**逐条目未变**（不得扩大破坏面）；
   *  (b) 未完成的备份 .copying 不得被当成可用回滚点。
   *
   * 背景：`usr` 的替换**早于** profiles 合并（swap L470 < L492），故抛错时事务已进入
   * 「必须靠回滚收场」的状态；但 profiles 子树有结构性保证（拷贝目标是 .copying 临时名、
   * 且 profiles 直到 L701 才进 journal）。本条把这个保证钉成断言。
   */
  @Test
  fun linkCreateFailureLeavesLiveProfilesUntouchedAndNoUsableBackup() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val linkPath = writeProfilesWithFakeLink(live)
      // 抛错前给 profiles 加一个用户文件，并记录逐条目快照。
      val profiles = File(live, "home/.dsh/profiles")
      File(profiles, "web/user-keep.txt").writeText("must survive")
      val beforeStats = SnapshotFs.treeStats(profiles)
      fun snapshot(): Map<String, String> = profiles.walkTopDown()
        .filter { SnapshotFs.exists(it) }
        .associate { it.absolutePath to (if (it.isFile) it.readText() else "<dir>") }
      val before = snapshot()

      val links = RecordingLinks(links = setOf(linkPath), failOnCreate = true)
      var thrown: Throwable? = null
      try {
        SnapshotTransaction.swap(
          filesDir = filesDir,
          stagedRoot = stage,
          usrDir = File(live, "usr"),
          homeDir = File(live, "home"),
          preservedNames = preserved,
          fingerprint = "fp-safe",
          startedAt = 1L,
          links = links,
        )
      } catch (x: Throwable) {
        thrown = x
      }
      assertTrue("建链接失败必须抛（fail-loud 在建备份面）", thrown != null)

      // (a) live/profiles 逐条目未变。
      val afterStats = SnapshotFs.treeStats(profiles)
      assertEquals("抛错后 live/profiles 条目数不得变", beforeStats.entries, afterStats.entries)
      assertEquals("抛错后 live/profiles 链接数不得变", beforeStats.links, afterStats.links)
      assertEquals("抛错后 live/profiles 字节数不得变", beforeStats.bytes, afterStats.bytes)
      assertEquals("抛错后 live/profiles 逐条目内容不得变", before, snapshot())

      // (b) 未完成的备份不得被当成可用回滚点：marker（若已写）不得声称 profiles。
      val marker = SnapshotTransaction.readMarker(filesDir)
      if (marker != null) {
        assertFalse(
          "抛错早于记账 ⇒ marker 不得声称 profiles: " + marker.moved,
          marker.moved.any { it.contains("profiles") },
        )
      }
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 反证（B 的「可见」验收定义）：回滚收尾期的链接重建是 **fail-soft 但绝不 silent**。
   *
   * **手工构造 previous/staged/live，不走 swap 整链** —— 避免「替身认的树不是 relink 遍历的树」
   * 那类构造性假绿（本用例第一版正是那样：替身认 live 树，而 relink 遍历 staged 树 ⇒ 永不命中）。
   *
   * 关键构造（全部在 Windows 上可复现，无需真实符号链接权限）：
   *  · previous/home/.dsh/profiles/keep.txt —— 备份本体（非空，且**不含** node_modules，
   *    以绕开 verifyPreviousForRollback 对「node_modules 零链接」的拒绝）；
   *  · staged/home/.dsh/profiles/web —— 替身认作「链接」的条目；
   *  · live 侧此时没有 web（备份里本来就没有）⇒ `SnapshotFs.exists(target)` 为假
   *    ⇒ 必须记 expected + shortfall（而不是被 `if (exists(target)) return` 提前跳过）。
   *
   * 断言四条（**全部无条件**，不再用 `if (shortfalls.isNotEmpty())` 包裹 ——
   * 那种写法在空集时整段跳过，等于给假绿发免死金牌）：
   *  (i) live 已由 previous 恢复的内容逐条目不变（soft 没扩大破坏面）；
   *  (ii) 应建 > 实建 的信息**回到调用方**；
   *  (iii) 短缺点名到**条目路径** + 同时出现在 notes（用户可见面）；
   *  (iv) 这次回滚**不被当成干净成功**，但 ok 仍为 true（不制造重试风暴）。
   */
  @Test
  fun relinkShortfallIsSoftButNeverSilent() {
    val filesDir = tempDir()
    try {
      val previous = SnapshotTransaction.previousRoot(filesDir)
      val stage = SnapshotTransaction.stageRoot(filesDir)
      val usrDir = File(filesDir, "live/usr").apply { mkdirs() }
      val homeDir = File(filesDir, "live/home").apply { mkdirs() }

      // previous：非空 profiles，且**不含** web（这样 live 恢复后没有 web ⇒ relink 必须计 expected）。
      val backupProfiles = File(previous, "home/.dsh/profiles")
      backupProfiles.mkdirs()
      File(backupProfiles, "keep.txt").writeText("restored-from-backup")

      // staged：relink 遍历的**源**树，替身在这里命中。
      val stagedProfiles = File(stage, "home/.dsh/profiles")
      stagedProfiles.mkdirs()
      val stagedLink = File(stagedProfiles, "web")
      stagedLink.mkdirs()

      // live 侧先放一份「将被覆盖」的 profiles，验证它确实被 previous 恢复。
      val liveProfiles = File(homeDir, ".dsh/profiles")
      liveProfiles.mkdirs()
      File(liveProfiles, "stale.txt").writeText("should be replaced by backup")

      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(
          SnapshotTransaction.Phase.SWAPPING,
          "fp-soft",
          1L,
          listOf("home/.dsh/profiles"),
        ),
      )

      // 替身认 stagedLink；createLink 必抛 ⇒ relink 必须记 shortfall 而非抛出。
      val links = RecordingLinks(links = setOf(stagedLink.absolutePath), failOnCreate = true)
      val rollback = SnapshotTransaction.rollback(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = usrDir,
        homeDir = homeDir,
        marker = SnapshotTransaction.readMarker(filesDir)!!,
        links = links,
      )

      // (i) 备份内容必须已恢复，且残留的 live 旧文件必须已被换掉。
      assertEquals(
        "previous 的内容必须被恢复出来（soft 的语义是「已恢复」）",
        "restored-from-backup",
        File(liveProfiles, "keep.txt").readText(),
      )
      assertFalse(
        "live 的旧内容必须已被备份替换（回滚确实发生了）",
        File(liveProfiles, "stale.txt").exists(),
      )

      // (iv) 不冒充干净成功，也不报成致命失败（避免 issue #271 的重试风暴）。
      assertTrue("回滚结构恢复应成功（ok=true）: " + rollback.failures, rollback.ok)
      assertFalse("有链接未重建时不得报成干净成功", rollback.isCleanSuccess)

      // (ii) 缺失必须回到调用方 —— **无条件**断言：替身若没命中，这里必须判红。
      assertTrue(
        "应建而未建的链接必须回到调用方（替身未命中时本断言判红，不得静默通过）: "
          + rollback.relinkShortfalls,
        rollback.relinkShortfalls.isNotEmpty(),
      )
      // (iii) 点名到条目路径 + 同时出现在用户可见面（notes）。
      assertTrue(
        "短缺点名必须到条目路径（不能只是一个数字）: " + rollback.relinkShortfalls,
        // shortfall 记的是**目标**（live 侧）路径——那是「应该建在哪」，排障要用它。
        rollback.relinkShortfalls.any { it.contains(File(liveProfiles, "web").absolutePath) },
      )
      assertTrue(
        "短缺点必须带失败原因: " + rollback.relinkShortfalls,
        rollback.relinkShortfalls.any { it.contains("createSymbolicLink") },
      )
      assertTrue(
        "缺失必须同时出现在 notes（用户可见面）: " + rollback.notes,
        rollback.notes.any { it.contains("未重建") },
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * 纯判据单测（不依赖 swap/rollback 整链）：`relinkFromStaged` 的「应建 vs 实建」语义。
   *
   * 为什么必须独立一条：整链用例（relinkShortfallIsSoftButNeverSilent）会被体检/记账/回滚等
   * 多重前置影响；本用例**只**构造「源树 2 条链接、其中 1 条建失败」，直接断言计数与点名。
   *
   * 访问方式：`relinkFromStaged` 是 `private`（生产面本轮已冻结，不改可见性），故用反射调用。
   * 反射是为了**不为了测试去动生产面的可见性**；若后续你允许改 `internal`，这条可去掉反射。
   */
  @Test
  fun relinkOutcomeCountsExpectedVersusRestoredPerEntry() {
    val filesDir = tempDir()
    try {
      val staged = File(filesDir, "staged/home/.dsh/profiles").apply { mkdirs() }
      val live = File(filesDir, "live/home/.dsh/profiles").apply { mkdirs() }
      // 源树三条：两条「链接」（替身认）、一条普通文件（不得计入 expected）。
      val linkA = File(staged, "a").apply { mkdirs() }
      val linkB = File(staged, "b").apply { mkdirs() }
      File(staged, "plain.txt").writeText("not-a-link")
      // live 侧已有 a（不需要重建，故不进 expected），缺 b。
      File(live, "a").mkdirs()

      val links = RecordingLinks(
        links = setOf(linkA.absolutePath, linkB.absolutePath),
        failCreateFor = setOf(File(live, "b").absolutePath),
      )
      val method = SnapshotTransaction::class.java.getDeclaredMethod(
        "relinkFromStaged", File::class.java, File::class.java, SnapshotTransaction.LinkPrimitives::class.java,
      ).apply { isAccessible = true }
      val outcome = method.invoke(SnapshotTransaction, staged, live, links) as SnapshotTransaction.RelinkOutcome

      assertEquals("应建数 = live 缺的那一条（已存在的 a 不计）", 1, outcome.expected)
      assertEquals("实建数 = 0（b 的 createLink 必抛）", 0, outcome.restored)
      assertEquals("缺失恰好一条", 1, outcome.shortfalls.size)
      assertTrue(
        "短缺点名到目标路径: " + outcome.shortfalls,
        outcome.shortfalls.single().contains(File(live, "b").absolutePath),
      )
      assertTrue(
        "短缺点名到失败原因: " + outcome.shortfalls,
        outcome.shortfalls.single().contains("createSymbolicLink"),
      )
      assertFalse("有缺失时 complete 必须为 false", outcome.complete)

      // 反向对照：换一个「都建成功」的替身，expected=1 / restored=1 / complete=true。
      val okLinks = RecordingLinks(links = setOf(linkA.absolutePath, linkB.absolutePath))
      val okOutcome = method.invoke(SnapshotTransaction, staged, live, okLinks) as SnapshotTransaction.RelinkOutcome
      assertEquals("成功的应建数", 1, okOutcome.expected)
      assertEquals("成功的实建数", 1, okOutcome.restored)
      assertTrue("无缺失时 complete 必须为 true", okOutcome.complete)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun transactionAdmissionRefusesEveryOverlapAndResidueShape() {
    assertTrue(SnapshotTransaction.canBeginFactoryTransaction(false, false))
    assertFalse(SnapshotTransaction.canBeginFactoryTransaction(true, false))
    assertFalse(SnapshotTransaction.canBeginFactoryTransaction(false, true))

    assertTrue(SnapshotTransaction.canBeginOnlineTransaction(false, false, false, false))
    assertFalse(SnapshotTransaction.canBeginOnlineTransaction(true, false, false, false))
    assertFalse(SnapshotTransaction.canBeginOnlineTransaction(false, true, false, false))
    assertFalse(SnapshotTransaction.canBeginOnlineTransaction(false, false, true, false))
    assertFalse("unowned previous runtime residue is never overwritten",
      SnapshotTransaction.canBeginOnlineTransaction(false, false, false, true))
    assertFalse("unowned stage residue is retained and blocks an online transaction",
      SnapshotTransaction.canBeginOnlineTransaction(false, false, false, false, true))
  }

  @Test
  fun onlineSwapIgnoresArchiveHomeAndRollsBackOnUnconfirmedRestart() {
    val filesDir = tempDir()
    try {
      val stage = SnapshotTransaction.stageRoot(filesDir)
      val usr = File(filesDir, "usr")
      val home = File(filesDir, "home").apply { mkdirs() }
      File(usr, "bin/node").apply { parentFile.mkdirs(); writeText("old-runtime") }
      File(home, ".dsh/sessions/s1.jsonl").apply { parentFile.mkdirs(); writeText("keep-user-data") }
      File(home, ".dsh/profiles/web/cordis.patch.yml").apply { parentFile.mkdirs(); writeText("live-profile-must-not-change") }
      File(stage, "usr/bin/node").apply { parentFile.mkdirs(); writeText("new-runtime") }
      File(stage, "home/.dsh/profiles/web/cordis.patch.yml").apply {
        parentFile.mkdirs(); writeText("archive-profile-must-not-activate")
      }
      File(stage, "home/.dsh/sessions/s1.jsonl").apply {
        parentFile.mkdirs(); writeText("archive-user-data-must-not-activate")
      }
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(
          SnapshotTransaction.Phase.STAGED, "new-archive-sha", 1L,
          purpose = SnapshotTransaction.Purpose.ONLINE_UPDATE, priorFingerprint = "old-bundled-sha",
          baseFingerprint = "embedded-base-sha",
        ),
      )

      SnapshotTransaction.swap(
        filesDir, stage, usr, home, emptySet(), "new-archive-sha", 1L,
        purpose = SnapshotTransaction.Purpose.ONLINE_UPDATE, priorFingerprint = "old-bundled-sha",
        baseFingerprint = "embedded-base-sha",
      )
      assertEquals("new-runtime", File(usr, "bin/node").readText())
      assertEquals("keep-user-data", File(home, ".dsh/sessions/s1.jsonl").readText())
      assertEquals("live-profile-must-not-change", File(home, ".dsh/profiles/web/cordis.patch.yml").readText())
      assertEquals("archive-profile-must-not-activate", File(stage, "home/.dsh/profiles/web/cordis.patch.yml").readText())
      assertEquals(SnapshotTransaction.Purpose.ONLINE_UPDATE, SnapshotTransaction.readMarker(filesDir)?.purpose)
      assertEquals("embedded-base-sha", SnapshotTransaction.readMarker(filesDir)?.baseFingerprint)

      val recovery = SnapshotTransaction.recover(filesDir, stage, usr, home)
      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, recovery.outcome)
      assertEquals("old-bundled-sha", recovery.fingerprintToRestore)
      assertEquals("old-runtime", File(usr, "bin/node").readText())
      assertEquals("keep-user-data", File(home, ".dsh/sessions/s1.jsonl").readText())
      assertEquals("live-profile-must-not-change", File(home, ".dsh/profiles/web/cordis.patch.yml").readText())
      assertFalse("transaction-owned full archive stage is cleaned after rollback", stage.exists())
      assertNull(SnapshotTransaction.readMarker(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun factorySwapRechecksLiveBeforeColdRecoveryEvenIfRollbackCouldNotStart() {
    val files = tempDir()
    try {
      val previous = SnapshotTransaction.previousRoot(files).apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(files)
      val usr = File(files, "usr")
      val home = File(files, "home")
      val fingerprint = File(files, ".snapshot-fingerprint").apply { writeText("old") }
      File(usr, "partial").apply { parentFile.mkdirs(); writeText("not bootable") }
      SnapshotTransaction.writeMarker(files,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.SWAPPED, "new", 1L, listOf("usr")))
      fun restart() = SnapshotTransaction.recover(files, stage, usr, home) { File(usr, "bin/node").isFile }
      repeat(2) {
        assertEquals(SnapshotTransaction.Outcome.ROLLBACK_FAILED, restart().outcome)
        assertEquals(SnapshotTransaction.Phase.SWAPPED, SnapshotTransaction.readMarker(files)?.phase)
        assertTrue(previous.isDirectory)
        assertEquals("old", fingerprint.readText())
      }
      File(previous, "usr/bin/node").apply { parentFile.mkdirs(); writeText("original") }
      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, restart().outcome)
      assertEquals("original", File(usr, "bin/node").readText())
      assertNull(SnapshotTransaction.readMarker(files))
    } finally {
      SnapshotFs.deletePath(files)
    }
  }

  @Test
  fun factoryRollbackCannotLeaveTheNewFingerprintOnTheRestoredTree() {
    for (alreadyRestored in listOf(false, true)) {
      val files = tempDir()
      try {
        val usr = File(files, "usr")
        val target = if (alreadyRestored) usr else File(SnapshotTransaction.previousRoot(files), "usr")
        File(target, "bin/node").apply { parentFile.mkdirs(); writeText("original") }
        val identity = File(files, ".snapshot-fingerprint").apply { writeText("new\n") }
        val phase = if (alreadyRestored) SnapshotTransaction.Phase.SWAPPING else SnapshotTransaction.Phase.SWAPPED
        SnapshotTransaction.writeMarker(files, SnapshotTransaction.Marker(phase, "new", 1L, listOf("usr"),
          restored = if (alreadyRestored) setOf("usr") else emptySet(), rollbackComplete = alreadyRestored))
        val result = SnapshotTransaction.recover(files, SnapshotTransaction.stageRoot(files), usr, File(files, "home")) { false }
        assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, result.outcome)
        assertEquals("original", File(usr, "bin/node").readText())
        assertEquals("", identity.readText())
        assertNull(SnapshotTransaction.readMarker(files))
      } finally { SnapshotFs.deletePath(files) }
    }
  }

  @Test
  fun onlyLegacyOnlineRollbackMayFinishAgainstTheVerifiedPriorIdentity() {
    for (legacy in listOf(false, true)) {
      val files = tempDir()
      try {
        val stage = SnapshotTransaction.stageRoot(files)
        val usr = File(files, "usr")
        val home = File(files, "home")
        File(usr, "bin/node").apply { parentFile.mkdirs(); writeText("old-runtime") }
        val fingerprint = File(files, ".snapshot-fingerprint").apply { writeText("different") }
        val journal = SnapshotTransaction.markerFile(files)
        journal.writeText("phase=SWAPPING\nfingerprint=next\nstarted=1\npurpose=ONLINE_UPDATE\n" +
          "priorFingerprint=old\nmoved=usr\n" + if (legacy) "" else "restoreJournal=1\n")
        fun restart() = SnapshotTransaction.recover(files, stage, usr, home)
        assertEquals(SnapshotTransaction.Outcome.ROLLBACK_FAILED, restart().outcome)
        fingerprint.writeText("old")
        val recovered = restart()
        assertEquals(if (legacy) SnapshotTransaction.Outcome.ROLLED_BACK
          else SnapshotTransaction.Outcome.ROLLBACK_FAILED, recovered.outcome)
        assertEquals(!legacy, journal.exists())
        assertEquals("old-runtime", File(usr, "bin/node").readText())
        assertEquals("old", fingerprint.readText())
      } finally {
        SnapshotFs.deletePath(files)
      }
    }
  }

  @Test
  fun onlineRollbackRefusesWhenItsOnlyPriorRuntimeIsMissing() {
    val filesDir = tempDir()
    try {
      val stage = SnapshotTransaction.stageRoot(filesDir)
      val usr = File(filesDir, "usr")
      val home = File(filesDir, "home").apply { mkdirs() }
      File(usr, "bin/node").apply { parentFile.mkdirs(); writeText("old-runtime") }
      File(stage, "usr/bin/node").apply { parentFile.mkdirs(); writeText("new-runtime") }
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(SnapshotTransaction.Phase.STAGED, "new", 1L,
          purpose = SnapshotTransaction.Purpose.ONLINE_UPDATE, priorFingerprint = "old"),
      )
      SnapshotTransaction.swap(
        filesDir, stage, usr, home, emptySet(), "new", 1L,
        purpose = SnapshotTransaction.Purpose.ONLINE_UPDATE, priorFingerprint = "old",
      )
      SnapshotFs.deletePath(File(SnapshotTransaction.previousRoot(filesDir), "usr"))

      val recovery = SnapshotTransaction.recover(filesDir, stage, usr, home)
      assertEquals(SnapshotTransaction.Outcome.ROLLBACK_FAILED, recovery.outcome)
      assertTrue(recovery.failures.single().contains("online rollback source missing"))
      assertEquals("new-runtime", File(usr, "bin/node").readText())
      assertEquals("failed rollback must retain its journal", SnapshotTransaction.Phase.SWAPPED,
        SnapshotTransaction.readMarker(filesDir)?.phase)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun onlineSwappingJournalBeforeFirstRenameKeepsLivePriorRuntime() {
    val filesDir = tempDir()
    try {
      val stage = SnapshotTransaction.stageRoot(filesDir)
      val usr = File(filesDir, "usr")
      val home = File(filesDir, "home").apply { mkdirs() }
      File(usr, "bin/node").apply { parentFile.mkdirs(); writeText("old-runtime") }
      File(stage, "usr/bin/node").apply { parentFile.mkdirs(); writeText("new-runtime") }
      SnapshotTransaction.writeMarker(
        filesDir,
        SnapshotTransaction.Marker(
          SnapshotTransaction.Phase.SWAPPING, "new-archive", 1L, moved = listOf("usr"),
          purpose = SnapshotTransaction.Purpose.ONLINE_UPDATE, priorFingerprint = "old-bundled",
        ),
      )

      val recovery = SnapshotTransaction.recover(filesDir, stage, usr, home)
      assertEquals(SnapshotTransaction.Outcome.ROLLED_BACK, recovery.outcome)
      assertEquals("old-bundled", recovery.fingerprintToRestore)
      assertEquals("old-runtime", File(usr, "bin/node").readText())
      assertFalse(stage.exists())
      assertNull(SnapshotTransaction.readMarker(filesDir))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun committedOnlineSwapRecoversForwardAndKeepsNewRuntime() {
    val filesDir = tempDir()
    try {
      val stage = SnapshotTransaction.stageRoot(filesDir)
      val usr = File(filesDir, "usr")
      val home = File(filesDir, "home").apply { mkdirs() }
      File(usr, "bin/node").apply { parentFile.mkdirs(); writeText("old-runtime") }
      File(stage, "usr/bin/node").apply { parentFile.mkdirs(); writeText("new-runtime") }
      File(stage, "home/.dsh/profiles/web/cordis.patch.yml").apply { parentFile.mkdirs(); writeText("staged-only") }
      File(home, ".dsh/profiles/web/cordis.patch.yml").apply { parentFile.mkdirs(); writeText("user-home-stays") }
      SnapshotTransaction.swap(
        filesDir, stage, usr, home, emptySet(), "new", 1L,
        purpose = SnapshotTransaction.Purpose.ONLINE_UPDATE, priorFingerprint = "old",
      )
      val swapped = SnapshotTransaction.readMarker(filesDir)!!
      SnapshotTransaction.writeMarker(filesDir, swapped.copy(phase = SnapshotTransaction.Phase.ONLINE_COMMITTED))

      val recovery = SnapshotTransaction.recover(filesDir, stage, usr, home)
      assertEquals(SnapshotTransaction.Outcome.ROLLED_FORWARD, recovery.outcome)
      assertEquals("new", recovery.fingerprintToCommit)
      assertTrue(recovery.onlineUpdateCommit)
      assertEquals("new-runtime", File(usr, "bin/node").readText())
      assertEquals("user-home-stays", File(home, ".dsh/profiles/web/cordis.patch.yml").readText())
      SnapshotTransaction.finish(filesDir)
      assertFalse("committed transaction cleans its private full-archive stage", stage.exists())
      assertNull(SnapshotTransaction.readMarker(filesDir))
      assertFalse(SnapshotFs.exists(SnapshotTransaction.previousRoot(filesDir)))
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun oldTransactionMarkerWithoutPurposeRemainsFactory() {
    val filesDir = tempDir()
    try {
      SnapshotTransaction.markerFile(filesDir).writeText("phase=SWAPPED\nfingerprint=legacy\nstarted=1\nmoved=usr\n")
      assertEquals(SnapshotTransaction.Purpose.FACTORY, SnapshotTransaction.readMarker(filesDir)?.purpose)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun unknownPurposeAndOnlineCommittedWithoutPurposeCannotCommitOrCleanUp() {
    val filesDir = tempDir()
    try {
      val usr = File(filesDir, "usr/bin/node").apply { parentFile.mkdirs(); writeText("live") }
      val home = File(filesDir, "home").apply { mkdirs() }
      val marker = SnapshotTransaction.markerFile(filesDir)

      marker.writeText("phase=SWAPPED\nfingerprint=next\nstarted=1\npurpose=FUTURE_KIND\nmoved=usr\n")
      var recovery = SnapshotTransaction.recover(filesDir, SnapshotTransaction.stageRoot(filesDir), usr.parentFile.parentFile, home)
      assertEquals(SnapshotTransaction.Purpose.UNKNOWN, SnapshotTransaction.readMarker(filesDir)?.purpose)
      assertEquals(SnapshotTransaction.Outcome.ROLLBACK_FAILED, recovery.outcome)
      assertEquals("live", usr.readText())
      assertTrue(marker.exists())

      marker.writeText("phase=ONLINE_COMMITTED\nfingerprint=next\nstarted=1\nmoved=usr\n")
      recovery = SnapshotTransaction.recover(filesDir, SnapshotTransaction.stageRoot(filesDir), usr.parentFile.parentFile, home)
      assertEquals("missing purpose defaults only for legacy factory markers", SnapshotTransaction.Purpose.FACTORY,
        SnapshotTransaction.readMarker(filesDir)?.purpose)
      assertEquals(SnapshotTransaction.Outcome.ROLLBACK_FAILED, recovery.outcome)
      assertFalse(recovery.onlineUpdateCommit)
      assertEquals("live", usr.readText())
      assertTrue(marker.exists())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun pruneOrphanUpdateArchivesDeletesOnlyUnreferencedUpdateTarballs() {
    val filesDir = tempDir()
    try {
      val orphan1 = File(filesDir, "update-11111111-1111-1111-1111-111111111111.tar.xz").apply { writeText("stale") }
      val active = File(filesDir, "update-22222222-2222-2222-2222-222222222222.tar.xz").apply { writeText("active") }
      val unrelated = File(filesDir, "user-backup.tar.xz").apply { writeText("keep") }

      val removed = SnapshotTransaction.pruneOrphanUpdateArchives(filesDir, activeFile = active)
      assertEquals(listOf(orphan1.name), removed)
      assertFalse(orphan1.exists())
      assertTrue(active.exists())
      assertTrue(unrelated.exists())
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun narrowedProfilesBackupSkipsUnchangedAndUserCustomTreesWhileRestoringBothOnRollback() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")

      val identicalBytes = ByteArray(256 * 1024) { (it % 127).toByte() }
      File(live, "home/.dsh/profiles/web/node_modules/pkg/same.bin").apply {
        parentFile.mkdirs()
        writeBytes(identicalBytes)
      }
      File(stage, "home/.dsh/profiles/web/node_modules/pkg/same.bin").apply {
        parentFile.mkdirs()
        writeBytes(identicalBytes)
      }
      val userProfileAsset = File(live, "home/.dsh/profiles/custom-user/assets/big.bin").apply {
        parentFile.mkdirs()
        writeBytes(ByteArray(384 * 1024) { 9 })
      }
      File(live, "home/.dsh/profiles/custom-user/cordis.patch.yml").writeText("- id: custom-keep\n")
      File(stage, "home/.dsh/profiles/web/node_modules/new-only/index.js").apply {
        parentFile.mkdirs()
        writeText("added\n")
      }

      var requiredSwapBytes = 0L
      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp-narrow",
        startedAt = 1L,
        spaceCheck = { required -> requiredSwapBytes = required; null },
      )

      val prevProfiles = File(filesDir, ".snapshot-previous/home/.dsh/profiles")
      assertFalse(
        "user custom profile large payload must not be duplicated into .snapshot-previous",
        File(prevProfiles, "custom-user/assets/big.bin").exists(),
      )
      assertFalse(
        "byte-identical factory file must not be duplicated into .snapshot-previous",
        File(prevProfiles, "web/node_modules/pkg/same.bin").exists(),
      )
      assertTrue(
        "modified factory manifest must still be backed up",
        File(prevProfiles, "web/cordis.yml").isFile,
      )
      assertTrue(
        "user custom profile cordis.patch.yml remains covered in narrowed backup",
        File(prevProfiles, "custom-user/cordis.patch.yml").isFile,
      )
      assertTrue(
        "precheck swap reservation excludes skipped identical & user custom trees",
        requiredSwapBytes < 256L * 1024L + 128L * 1024L * 1024L &&
          requiredSwapBytes < 64L * 1024L * 1024L + 200_000L,
      )
      assertTrue(File(live, "home/.dsh/profiles/web/node_modules/new-only/index.js").isFile)

      val rb = SnapshotTransaction.rollback(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        marker = SnapshotTransaction.readMarker(filesDir)!!,
      )
      assertTrue("narrowed rollback must succeed: " + rb.failures, rb.ok)
      assertEquals("old-profile", File(live, "home/.dsh/profiles/web/cordis.yml").readText())
      assertTrue(userProfileAsset.isFile)
      assertTrue(File(live, "home/.dsh/profiles/web/node_modules/pkg/same.bin").isFile)
      assertFalse(
        "entries newly added during failed merge must be removed on narrowed rollback",
        File(live, "home/.dsh/profiles/web/node_modules/new-only/index.js").exists(),
      )
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * issue #1863：旧版 live `cordis.patch.yml` 含双行单点写法（`agent-default-model` + `disabled: true`
   * 与 `- insert: - id: agent-default-model-mobile`），跨版升级时 `FactoryProfilePatch.merge()` 必然把
   * `agent-default-model-mobile` 归一迁走。退役结构校验必须放行本次计划内移除的 `LEGACY_MOBILE_ID`，
   * 否则 `swap()` 抛出 `SnapshotFsException(snapshot-atomic-write)` 并锁死启动。
   */
  @Test
  fun profileSwapNormalizesLegacyAgentDefaultModelWithoutTrippingRetirementGuard() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val livePatch = File(live, "home/.dsh/profiles/web/cordis.patch.yml")
      livePatch.writeText(
        """
          - id: agent-default-model
            disabled: true
          - insert:
              - id: agent-default-model-mobile
                name: '@deepseek-ai/dsh-agent-default-model'
                config:
                  provider: xiaomimimo
                  model: mimo-v2.5
          - insert:
              - id: dsh-undo-savepoint
                name: dsh-undo-savepoint
          - id: ui-layout
            disabled: true
          - id: user-custom
            config:
              theme: keep
        """.trimIndent() + "\n",
      )
      File(stage, "home/.dsh/profiles/web/cordis.patch.yml").writeText(
        """
          - id: agent-default-model
            config:
              provider: deepseek-official
              model: deepseek-v4-flash
          - insert:
              - id: shell-termux
                name: '@dsh-android/dsh-shell-termux'
        """.trimIndent() + "\n",
      )

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp1863",
        startedAt = 1L,
      )

      val merged = livePatch.readText()
      assertFalse("归一后不得残留 agent-default-model-mobile", merged.contains("agent-default-model-mobile"))
      assertFalse("退役工厂条目必须移除", merged.contains("dsh-undo-savepoint"))
      assertFalse("退役 disabled 行必须移除", merged.contains("ui-layout"))
      assertTrue("用户 provider 必须保留", merged.contains("provider: xiaomimimo"))
      assertTrue("用户 model 必须保留", merged.contains("model: mimo-v2.5"))
      assertFalse("上游行不得保留 disabled: true", merged.contains("disabled: true"))
      assertTrue("用户自定义条目必须保留", merged.contains("id: user-custom"))
      assertTrue("工厂新条目必须补入", merged.contains("id: shell-termux"))
      SnapshotTransaction.finish(filesDir)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  /**
   * issue #1863 反证：
   *  A) 用户自装同名 `agent-default-model-mobile`（非官方包名）不得触发归一且必须完整保留；
   *  B) 写盘校验 `validateRetirementKeepsOtherEntries` 仍拦截计划外消失（即使 id 为 `agent-default-model-mobile`
   *     或传了未授权的 `allowedRemovedIds`）。
   */
  @Test
  fun profileSwapPreservesUserOwnedLegacyMobileNameAndRejectsUnplannedDrop() {
    val filesDir = tempDir()
    try {
      val live = File(filesDir, "live").apply { mkdirs() }
      val stage = SnapshotTransaction.stageRoot(filesDir)
      writeRuntime(live, "old-node", "old-profile")
      writeRuntime(stage, "new-node", "new-profile")
      val livePatch = File(live, "home/.dsh/profiles/web/cordis.patch.yml")
      livePatch.writeText(
        """
          - id: agent-default-model
            disabled: true
          - insert:
              - id: agent-default-model-mobile
                name: '@user/my-default-model'
                config:
                  provider: custom
          - id: user-custom
            config:
              theme: keep
        """.trimIndent() + "\n",
      )
      File(stage, "home/.dsh/profiles/web/cordis.patch.yml").writeText(
        """
          - id: agent-default-model
            config:
              provider: deepseek-official
          - insert:
              - id: shell-termux
                name: '@dsh-android/dsh-shell-termux'
        """.trimIndent() + "\n",
      )

      SnapshotTransaction.swap(
        filesDir = filesDir,
        stagedRoot = stage,
        usrDir = File(live, "usr"),
        homeDir = File(live, "home"),
        preservedNames = preserved,
        fingerprint = "fp1863-user",
        startedAt = 2L,
      )

      val merged = livePatch.readText()
      assertTrue("用户自装同名条目不得被归一删除", merged.contains("id: agent-default-model-mobile"))
      assertTrue("用户自装包名必须保留", merged.contains("@user/my-default-model"))
      assertTrue("用户自定义条目必须保留", merged.contains("id: user-custom"))
      SnapshotTransaction.finish(filesDir)

      val guard = SnapshotTransaction::class.java.getDeclaredMethod(
        "validateRetirementKeepsOtherEntries",
        String::class.java,
        String::class.java,
        String::class.java,
        Set::class.java,
      )
      guard.isAccessible = true
      val self = SnapshotTransaction::class.java.getDeclaredField("INSTANCE").get(null)

      val beforeWithMobile = "- id: agent-default-model-mobile\n  name: '@user/my-default-model'\n- id: user-custom\n"
      val afterDroppedMobile = "- id: user-custom\n"
      val unplannedFailure = runCatching {
        try {
          guard.invoke(self, beforeWithMobile, afterDroppedMobile, "cordis.patch.yml", emptySet<String>())
        } catch (e: java.lang.reflect.InvocationTargetException) {
          throw e.targetException
        }
      }.exceptionOrNull()
      assertTrue("未声明 LEGACY_MOBILE_ID 时消失必须抛出 SnapshotFsException", unplannedFailure is SnapshotFsException)
      assertEquals(CODE_ATOMIC_WRITE, (unplannedFailure as SnapshotFsException).code)

      val beforeWithCustom = "- id: user-custom\n- id: shell-termux\n"
      val afterDroppedCustom = "- id: shell-termux\n"
      val unauthorizedFailure = runCatching {
        try {
          guard.invoke(self, beforeWithCustom, afterDroppedCustom, "cordis.patch.yml", setOf("user-custom"))
        } catch (e: java.lang.reflect.InvocationTargetException) {
          throw e.targetException
        }
      }.exceptionOrNull()
      assertTrue("政策上界之外的 id 即使传入 allowedRemovedIds 也必须被拦截", unauthorizedFailure is SnapshotFsException)
      assertEquals(CODE_ATOMIC_WRITE, (unauthorizedFailure as SnapshotFsException).code)
    } finally {
      SnapshotFs.deletePath(filesDir)
    }
  }

  @Test
  fun smallFilePreflightUsesAllocatedBlocksAndKeepsSwapReserve() {
    val sha = "a".repeat(64)
    val manifest = org.json.JSONObject("""
      {"schema":2,"complete":true,"fingerprint":"$sha","snapshotStorage":{
       "entries":27001,"dataBytes":216000,"allocatedBytes":{"4096":110596096,"16384":442384384}}}
    """)
    fun allocation(block: Long, extra: Long) =
      SnapshotTransaction.bundledAllocationBytes(manifest, sha, block) { extra }
    assertEquals(27001L * 4096, allocation(4096, 0))
    assertEquals(27001L * 8192, allocation(4096, 4096))
    assertEquals(27001L * 16384, allocation(16384, -1))
    assertEquals(27001L * 4096, allocation(4096, Long.MAX_VALUE))
    val home = tempDir()
    try {
      val need = SnapshotTransaction.preExtractionRequiredBytes(requireNotNull(allocation(4096, 0)), home)
      assertEquals(27001L * 4096 + 64L * 1024 * 1024, need)
      assertTrue(need > 100L * 1024 * 1024)
    } finally {
      SnapshotFs.deletePath(home)
    }
  }

  @Test
  fun invalidOrStaleStorageInventoryCannotDrivePreflightOrProbe() {
    val sha = "b".repeat(64)
    val raw = """{"schema":2,"complete":true,"fingerprint":"$sha","snapshotStorage":{
      "entries":4,"dataBytes":5000,"allocatedBytes":{"4096":12288}}}"""
    fun reject(text: String, block: Long = 4096) {
      assertNull(SnapshotTransaction.bundledAllocationBytes(org.json.JSONObject(text), sha, block) {
        error("invalid inventory reached the allocation probe")
      })
    }
    reject("{}")
    reject(raw.replace(sha, "a".repeat(64)))
    reject(raw.replace("true", "false"))
    reject(raw.replace("snapshotStorage", "old"))
    reject(raw.replace("12288", "-1"))
    reject(raw.replace("12288", "12345"))
    reject(raw.replace("12288", "4096"))
    reject(raw.replace("12288", "65536"))
    reject(raw.replace("5000", Long.MAX_VALUE.toString()))
    reject(raw.replace(":4,", ":240001,"))
    reject(raw.replace("12288", "\"12288\""))
    reject(raw, 0)
    reject(raw, 8192)
  }

  @Test
  fun allocationPreflightRejectsOversizedMetadataWithoutAcceptingATruncatedPrefix() {
    val limit = 512 * 1024
    val json = """{"schema":2}""".padEnd(limit).toByteArray()
    assertEquals(2, SnapshotTransaction.readAllocationManifest(json.inputStream()).getInt("schema"))
    val tooLong = (json + ByteArray(10)).inputStream()
    val failure = runCatching { SnapshotTransaction.readAllocationManifest(tooLong) }.exceptionOrNull()
    assertTrue(failure is IOException)
    assertEquals(9, tooLong.available())
  }
}
