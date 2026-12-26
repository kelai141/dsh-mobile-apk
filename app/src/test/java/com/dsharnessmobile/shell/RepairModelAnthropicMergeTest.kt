package com.dsharnessmobile.shell

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Regression tests for Anthropic Messages API role-alternation in [RepairModelClient.anthropicBody].
 *
 * Trigger paths in the repair chat (DeepSeek Official uses `anthropic-messages`):
 * 1. Steering / queued follow-up messages appended immediately after a tool batch (`tool` -> `user`).
 * 2. Stop & resume (`completeInterruptedTail` appends `tool` cancellation -> `runAgent` appends `user`).
 * 3. Retry after an errored request (`user` -> `user`).
 */
class RepairModelAnthropicMergeTest {

  private fun anthropicConnection() = RepairModelConnection(
    provider = "deepseek-official",
    providerLabel = "DeepSeek",
    modelLabel = "deepseek-chat",
    model = "deepseek-chat",
    baseUrl = "https://api.deepseek.com/anthropic",
    api = "anthropic-messages",
    key = "sk-test",
  )

  private fun toolCall(id: String, name: String, arguments: String = "{}"): JSONObject = JSONObject()
    .put("id", id)
    .put("type", "function")
    .put("function", JSONObject().put("name", name).put("arguments", arguments))

  @Test
  fun toolResultFollowedByUserSteeringMessageMergesIntoSingleUserTurn() {
    val client = RepairModelClient()
    val messages = JSONArray()
      .put(JSONObject().put("role", "system").put("content", "system"))
      .put(JSONObject().put("role", "user").put("content", "检查启动失败"))
      .put(
        JSONObject().put("role", "assistant").put("content", "")
          .put("tool_calls", JSONArray().put(toolCall("call_1", "read"))),
      )
      .put(JSONObject().put("role", "tool").put("tool_call_id", "call_1").put("content", "log ok"))
      .put(JSONObject().put("role", "user").put("content", "顺便检查 cordis.patch.yml"))

    val outbound = JSONObject(
      client.anthropicBody(anthropicConnection(), messages, JSONArray(), null),
    ).getJSONArray("messages")

    assertEquals("tool_result 后紧跟 user 必须合并为同一条 user 消息", 3, outbound.length())
    assertEquals("user", outbound.getJSONObject(0).getString("role"))
    assertEquals("assistant", outbound.getJSONObject(1).getString("role"))
    assertEquals("user", outbound.getJSONObject(2).getString("role"))

    val blocks = outbound.getJSONObject(2).getJSONArray("content")
    assertEquals(2, blocks.length())
    assertEquals("tool_result", blocks.getJSONObject(0).getString("type"))
    assertEquals("call_1", blocks.getJSONObject(0).getString("tool_use_id"))
    assertEquals("text", blocks.getJSONObject(1).getString("type"))
    assertEquals("顺便检查 cordis.patch.yml", blocks.getJSONObject(1).getString("text"))
  }

  @Test
  fun interruptedToolBatchFollowedByMultipleUserFollowUpsStaysStrictlyAlternating() {
    val client = RepairModelClient()
    val messages = JSONArray()
      .put(JSONObject().put("role", "user").put("content", "开始修复"))
      .put(
        JSONObject().put("role", "assistant").put("content", "")
          .put(
            "tool_calls",
            JSONArray()
              .put(toolCall("call_1", "read"))
              .put(toolCall("call_2", "list")),
          ),
      )
      .put(JSONObject().put("role", "tool").put("tool_call_id", "call_1").put("content", "r1"))
      .put(
        JSONObject().put("role", "tool").put("tool_call_id", "call_2")
          .put("content", RepairToolCallParser.INTERRUPTED_TOOL_RESULT),
      )
      .put(JSONObject().put("role", "user").put("content", "改查配置"))
      .put(JSONObject().put("role", "user").put("content", "只看 web profile"))

    val outbound = JSONObject(
      client.anthropicBody(anthropicConnection(), messages, JSONArray(), null),
    ).getJSONArray("messages")

    assertEquals(3, outbound.length())
    assertEquals("user", outbound.getJSONObject(0).getString("role"))
    assertEquals("assistant", outbound.getJSONObject(1).getString("role"))
    assertEquals("user", outbound.getJSONObject(2).getString("role"))

    val blocks = outbound.getJSONObject(2).getJSONArray("content")
    assertEquals(4, blocks.length())
    assertEquals("tool_result", blocks.getJSONObject(0).getString("type"))
    assertEquals("call_1", blocks.getJSONObject(0).getString("tool_use_id"))
    assertEquals("tool_result", blocks.getJSONObject(1).getString("type"))
    assertEquals("call_2", blocks.getJSONObject(1).getString("tool_use_id"))
    assertEquals("text", blocks.getJSONObject(2).getString("type"))
    assertEquals("改查配置", blocks.getJSONObject(2).getString("text"))
    assertEquals("text", blocks.getJSONObject(3).getString("type"))
    assertEquals("只看 web profile", blocks.getJSONObject(3).getString("text"))
  }

  @Test
  fun consecutiveUserMessagesWithoutToolResultsMergeIntoOneUserTurn() {
    val client = RepairModelClient()
    val messages = JSONArray()
      .put(JSONObject().put("role", "user").put("content", "第一次请求失败了"))
      .put(JSONObject().put("role", "user").put("content", "重试一次"))

    val outbound = JSONObject(
      client.anthropicBody(anthropicConnection(), messages, JSONArray(), null),
    ).getJSONArray("messages")

    assertEquals("连续 user 消息不得拆成两条，否则 Anthropic 400", 1, outbound.length())
    assertEquals("user", outbound.getJSONObject(0).getString("role"))
    val blocks = outbound.getJSONObject(0).getJSONArray("content")
    assertEquals(2, blocks.length())
    assertEquals("第一次请求失败了", blocks.getJSONObject(0).getString("text"))
    assertEquals("重试一次", blocks.getJSONObject(1).getString("text"))
  }

  @Test
  fun emptyUserFollowUpAfterToolResultDoesNotAppendEmptyTextBlock() {
    val client = RepairModelClient()
    val messages = JSONArray()
      .put(JSONObject().put("role", "user").put("content", "go"))
      .put(
        JSONObject().put("role", "assistant").put("content", "")
          .put("tool_calls", JSONArray().put(toolCall("call_1", "read"))),
      )
      .put(JSONObject().put("role", "tool").put("tool_call_id", "call_1").put("content", "ok"))
      .put(JSONObject().put("role", "user").put("content", ""))

    val outbound = JSONObject(
      client.anthropicBody(anthropicConnection(), messages, JSONArray(), null),
    ).getJSONArray("messages")

    assertEquals(3, outbound.length())
    val blocks = outbound.getJSONObject(2).getJSONArray("content")
    assertEquals("空 user 文本不得产出空 text 块", 1, blocks.length())
    assertEquals("tool_result", blocks.getJSONObject(0).getString("type"))
  }
}
