package com.dsharnessmobile.shell

import java.io.File
import java.nio.file.Files
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class RepairModelConfigTest {
  private lateinit var home: File

  @Before
  fun setUp() {
    home = Files.createTempDirectory("repair-model-config").toFile()
    File(home, ".dsh/profiles/web").mkdirs()
  }

  @After
  fun tearDown() {
    home.deleteRecursively()
  }

  @Test
  fun officialDefaultCanBeReadWithoutNodeOrAnIntactRuntimeBundle() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText("""
      - id: agent-default-model
        config:
          provider: deepseek-official
          model: deepseek-flash
    """.trimIndent())
    File(home, ".dsh/.credentials.yaml").writeText("refs:\n  DEEPSEEK_API_KEY: local-test-secret\n")
    val result = RepairModelConfig.loadDetailed(home)
    assertEquals("deepseek-flash", result.connections.single().model)
    assertEquals("deepseek-official", result.connections.single().provider)
    assertTrue(result.defaultAvailable)
    assertTrue(result.sources.any { it.path.endsWith("cordis.patch.yml") && it.status == "parsed" })
    assertTrue(result.sources.none { it.toString().contains("local-test-secret") })
  }

  @Test
  fun finalHomeOverrideDeepMergesProviderAndCanDisableIt() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText("""
      - insert:
        - id: llm-pi-ai
          name: '@deepseek-ai/dsh-llm-pi-ai'
          config:
            providers:
              custom:
                apiKeyEnv: CUSTOM_KEY
                baseURL: https://old.example/v1
                models:
                  - id: chosen
      - id: persona
        config:
          prompt: |
            providers: this is prompt text, not configuration
            apiKeyEnv: do-not-parse-me
    """.trimIndent())
    File(home, ".dsh/.credentials.yaml").writeText("refs:\n  CUSTOM_KEY: test-secret\n")
    val final = File(home, ".dsh/cordis.patch.yml")
    final.writeText("""
      - id: llm-pi-ai
        config:
          providers:
            custom:
              baseURL: https://repaired.example/v1
      - id: agent-default-model
        config:
          provider: custom
          model: chosen
    """.trimIndent())
    val result = RepairModelConfig.loadDetailed(home)
    assertEquals("https://repaired.example/v1", result.connections.single().baseUrl)
    assertEquals("test-secret", result.connections.single().apiKey)
    final.appendText("\n- id: llm-pi-ai\n  disabled: true\n")
    assertTrue(RepairModelConfig.load(home).isEmpty())
  }

  @Test
  fun selectedBundleConfigurationParticipatesBeforeProfileAndHome() {
    val profile = File(home, ".dsh/profiles/web")
    File(profile, "package.json").writeText("""{"dsh":{"profile":{"bundles":["@user/model-config"]}}}""")
    val bundle = File(profile, "node_modules/@user/model-config").apply { mkdirs() }
    File(bundle, "package.json").writeText("""{"name":"@user/model-config","dsh":{"bundle":{"patch":"cordis.patch.yml"}}}""")
    File(bundle, "cordis.patch.yml").writeText("""
      - insert:
        - id: llm-deepseek
          name: '@deepseek-ai/dsh-llm-deepseek'
      - id: agent-default-model
        config:
          provider: deepseek-official
          model: my-explicit-model
    """.trimIndent())
    File(home, ".dsh/.credentials.yaml").writeText("refs:\n  DEEPSEEK_API_KEY: test-secret\n")
    assertEquals("my-explicit-model", RepairModelConfig.load(home).single().model)
  }

  @Test
  fun twoSpaceInsertIndentationIsParsedLikeTheFactoryFourSpaceForm() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText(
      """
      - insert:
        - id: llm-deepseek
          name: '@deepseek-ai/dsh-llm-deepseek'
      - id: agent-default-model
        config:
          provider: deepseek-official
          model: compact-indent
      """.trimIndent() + "\n",
    )
    File(home, ".dsh/.credentials.yaml").writeText("refs:\n  DEEPSEEK_API_KEY: test-secret\n")
    assertEquals("compact-indent", RepairModelConfig.load(home).single().model)
  }

  @Test
  fun missingCredentialsAndAnUnavailableDefaultNeverInventOrSwitchRoutes() {
    File(home, ".dsh/cordis.patch.yml").writeText("""
      - id: agent-default-model
        config:
          provider: unknown-provider
          model: must-not-switch
    """.trimIndent())
    File(home, ".dsh/settings.yaml").writeText("llm-deepseek:\n  model: legacy-model\n")
    val missing = RepairModelConfig.loadDetailed(home)
    assertTrue(missing.connections.isEmpty())
    assertTrue(!missing.defaultAvailable)
    val available = RepairModelConfig.loadDetailed(home, mapOf("DEEPSEEK_API_KEY" to "test-secret"))
    assertEquals("legacy-model", available.connections.single().model)
    assertTrue("有其它可选连接也不能自动改用它", !available.defaultAvailable)
  }

  @Test
  fun opaqueMultilineCredentialsAreNeverGuessedAndMalformedDocumentsAreDiagnosed() {
    File(home, ".dsh/.credentials.yaml").writeText("refs:\n  DEEPSEEK_API_KEY: |\n    do-not-guess\n")
    File(home, ".dsh/settings.yaml").writeText("llm-deepseek:\n  model: explicit\n")
    assertTrue(RepairModelConfig.load(home).isEmpty())
    File(home, ".dsh/cordis.patch.yml").writeText("- id: x\n    config: invalid-indentation\n")
    assertTrue(RepairModelConfig.loadDetailed(home).sources.any { it.status == "invalid" })
  }

  @Test
  fun activeProfileProvidesRoutesAndSelectsTheDshDefault() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText(
      """
      - id: llm-pi-ai
        config:
          providers:
            d1api:
              displayName: D1API
              apiKeyEnv: D1API_API_KEY
              api: openai-completions
              baseURL: https://d1api.example/v1
              headers:
                x-client: mobile
              models:
                - id: deepseek-v4.1-flash
                  name: DeepSeek V4.1 Flash
      - id: llm-deepseek
        config: {}
      - id: agent-default-model
        config:
          provider: d1api
          model: deepseek-v4.1-flash
          reasoningEffort: high
      """.trimIndent() + "\n",
    )
    File(home, ".dsh/.credentials.yaml").writeText(
      """
      refs:
        D1API_API_KEY: secret-d1
      records:
        unrelated:
          kind: browser
          payload:
            secret: unrelated
      """.trimIndent() + "\n",
    )

    val routes = RepairModelConfig.load(home)
    assertEquals(1, routes.size)
    assertEquals("d1api", routes.single().provider)
    assertEquals("deepseek-v4.1-flash", routes.single().model)
    assertEquals("secret-d1", routes.single().apiKey)
    assertEquals("mobile", routes.single().headers["x-client"])
    assertEquals(null, routes.single().toolHistoryMode)
  }

  @Test
  fun legacySettingsAndOfficialEnvironmentRemainSupported() {
    File(home, ".dsh/settings.yaml").writeText(
      """
      llm-deepseek:
        baseURL: https://official.example/anthropic
        apiKeyEnv: OFFICIAL_KEY
        model: deepseek-chat
      """.trimIndent() + "\n",
    )
    val routes = RepairModelConfig.load(home, mapOf("OFFICIAL_KEY" to "secret-official"))
    assertEquals("deepseek-official", routes.single().provider)
    assertEquals("deepseek-chat", routes.single().model)
    assertEquals("secret-official", routes.single().apiKey)
  }

  @Test
  fun selectedRouteIsOrderedFirstWithoutChangingOtherRoutes() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText(
      """
      - id: llm-pi-ai
        config:
          providers:
            first:
              apiKeyEnv: FIRST_KEY
              api: openai-completions
              baseURL: https://first.example/v1
              models:
                - id: first-model
            selected:
              displayName: Selected
              apiKeyEnv: SELECTED_KEY
              api: anthropic-messages
              baseURL: https://selected.example
              models:
                - id: selected-model
      - id: agent-default-model
        config:
          provider: selected
          model: selected-model
      """.trimIndent() + "\n",
    )
    File(home, ".dsh/.credentials.yaml").writeText(
      "refs:\n  FIRST_KEY: one\n  SELECTED_KEY: two\n",
    )

    val routes = RepairModelConfig.load(home)
    assertEquals(listOf("selected-model", "first-model"), routes.map { it.model })
    assertTrue(routes.first().label.startsWith("selected-model"))
  }

  @Test
  fun routeCompatAppliesToEveryModelAndModelCompatWinsFieldByField() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText(
      """
      - id: llm-pi-ai
        config:
          providers:
            merged-compat:
              apiKeyEnv: MERGED_COMPAT_KEY
              api: openai-completions
              baseURL: https://merged-compat.example/v1
              compat:
                supportsReasoningEffort: true
                thinkingFormat: openai
                requiresReasoningContentOnAssistantMessages: true
                maxTokensField: max_completion_tokens
                toolHistoryMode: route-history
              models:
                - id: merged-model
                  compat:
                    supportsReasoningEffort: false
      """.trimIndent() + "\n",
    )
    File(home, ".dsh/.credentials.yaml").writeText("refs:\n  MERGED_COMPAT_KEY: compat-secret\n")

    val route = RepairModelConfig.load(home).single()
    assertEquals(false, route.supportsReasoningEffort)
    assertEquals("openai", route.thinkingFormat)
    assertTrue(route.requiresReasoningContentOnAssistantMessages)
    assertEquals("max_completion_tokens", route.maxTokensField)
    assertEquals("route-history", route.toolHistoryMode)
  }

  @Test
  fun modelOverridesSupplyKnownCatalogIdsOnlyWhenModelsAreEmpty() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText(
      """
      - id: llm-pi-ai
        config:
          providers:
            overridden:
              apiKeyEnv: OVERRIDDEN_KEY
              baseURL: https://overridden.example/v1
              compat:
                supportsReasoningEffort: true
                thinkingFormat: openai
              models: []
              modelOverrides:
                catalog-a:
                  name: Catalog A
                  reasoningEfforts:
                    low: low
                    high: high
                  compat:
                    thinkingFormat: deepseek
            explicit:
              apiKeyEnv: EXPLICIT_KEY
              baseURL: https://explicit.example/v1
              models:
                - id: explicit-model
              modelOverrides:
                ignored-override:
                  name: Must Not Appear
      """.trimIndent() + "\n",
    )
    File(home, ".dsh/.credentials.yaml").writeText(
      "refs:\n  OVERRIDDEN_KEY: override-secret\n  EXPLICIT_KEY: explicit-secret\n",
    )

    val routes = RepairModelConfig.load(home)
    assertEquals(setOf("catalog-a", "explicit-model"), routes.map { it.model }.toSet())
    assertTrue("非空 models 旁的同级 modelOverrides 必须忽略", routes.none { it.model == "ignored-override" })
    val overridden = routes.single { it.model == "catalog-a" }
    assertEquals("Catalog A", overridden.modelLabel)
    assertEquals(listOf("low", "high"), overridden.reasoningEfforts.map { it.id })
    assertEquals(true, overridden.supportsReasoningEffort)
    assertEquals("deepseek", overridden.thinkingFormat)
  }

  // ── 根缺失：issue #1012 ───────────────────────────────────────────────────

  @Test
  fun configTreeRootMissingIsNotReportedAsFiveMissingFiles() {
    // 助手只在引擎连续两次启动失败后被拉起，那正是快照可能还没解开的时刻。
    // 此时 home/.dsh 整个不存在：旧实现给五个来源全记 missing，与「用户自己删了配置」
    // 完全同形，于是 UI 只能说「未读到可用模型」，把「运行时还没解出来」误报成「你没配模型」。
    val bareHome = Files.createTempDirectory("repair-model-rootless").toFile()
    try {
      val result = RepairModelConfig.loadDetailed(bareHome)
      assertTrue("根都不存在当然没有候选", result.connections.isEmpty())
      val statuses = result.sources.joinToString { it.path + "=" + it.status }
      assertTrue("必须有可判定的「根缺失」状态（实际：$statuses）",
        result.sources.any { it.status == "root-missing" })
      assertTrue("根缺失时不得把每个文件都报成 missing（实际：$statuses）",
        result.sources.none { it.status == "missing" })
    } finally {
      bareHome.deleteRecursively()
    }
  }

  @Test
  fun modelEffortsAndOnlyExplicitCompatibilityAreExposed() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText(
      """
      - id: llm-pi-ai
        config:
          providers:
            d1api:
              displayName: D1API
              apiKeyEnv: D1API_API_KEY
              api: openai-completions
              baseURL: https://d1api.example/v1
              models:
                - id: deepseek-v4.1-flash
                  name: DeepSeek V4.1 Flash
                  compat:
                    supportsReasoningEffort: false
                    requiresReasoningContentOnAssistantMessages: true
                    thinkingFormat: deepseek
                  reasoningEfforts:
                    off: null
                    low: low
                    medium: medium
                    high: high
      - id: agent-default-model
        config:
          provider: d1api
          model: deepseek-v4.1-flash
          reasoningEffort: medium
      """.trimIndent() + "\n",
    )
    File(home, ".dsh/.credentials.yaml").writeText("refs:\n  D1API_API_KEY: secret\n")

    val route = RepairModelConfig.load(home).single()
    assertEquals("DeepSeek V4.1 Flash · D1API", route.label)
    assertEquals(listOf("off", "low", "medium", "high"), route.reasoningEfforts.map { it.id })
    assertEquals("medium", route.defaultReasoningEffort)
    assertEquals(false, route.supportsReasoningEffort)
    assertEquals("deepseek", route.thinkingFormat)
    assertTrue(route.requiresReasoningContentOnAssistantMessages)
  }

  @Test
  fun invalidPatchFallsBackToOfficialCredentialAndMarksInvalidFlag() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText(": [broken yaml\n  unclosed: {\n")
    File(home, ".dsh/.credentials.yaml").writeText("refs:\n  DEEPSEEK_API_KEY: sk-official-test\n")

    val loaded = RepairModelConfig.loadDetailed(home)
    assertTrue("cordis.patch.yml 解析失败应标记 hasInvalidPatch=true", loaded.hasInvalidPatch)
    assertTrue(
      "sources 应保留 invalid 记录",
      loaded.sources.any { it.path.endsWith("cordis.patch.yml") && it.status == "invalid" },
    )
    val route = loaded.connections.single()
    assertEquals("deepseek-official", route.provider)
    assertEquals("deepseek-chat", route.model)
    assertEquals("sk-official-test", route.apiKey)
  }

  @Test
  fun invalidPatchWithoutCredentialsReportsInvalidFlagAndEmptyConnections() {
    File(home, ".dsh/profiles/web/cordis.patch.yml").writeText(": [broken yaml\n")
    val loaded = RepairModelConfig.loadDetailed(home)
    assertTrue(loaded.hasInvalidPatch)
    assertTrue(loaded.connections.isEmpty())
  }
}
