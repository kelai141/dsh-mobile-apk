/** Provider-native reasoning stays sealed; only the display text enters Harness content. */
export const REASONING_MARKER = 'dsh-mobile sealed reasoning (1304)'
const NM = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/'
export const REASONING_FILES = [
  NM + '@deepseek-ai/dsh-llm-pi-ai/lib/index.js',
  NM + '@earendil-works/pi-ai/dist/models.js',
  ...['openai-responses-shared', 'anthropic-messages', 'openai-completions', 'transform-messages']
    .map(name => NM + '@earendil-works/pi-ai/dist/api/' + name + '.js'),
  NM + '@deepseek-ai/dsh-client-ui-chat/lib/client.js',
]

function replace(source, before, after) {
  const count = source.split(before).length - 1
  if (count !== 1) throw new Error(`reasoning-1304: upstream contract drift (${count} matches): ${before.slice(0, 100)}`)
  return source.replace(before, after)
}

function uniqueLayout(source, label, layouts) {
  const matches = layouts.filter(anchor => source.includes(anchor))
  if (matches.length !== 1 || source.indexOf(matches[0]) !== source.lastIndexOf(matches[0])) {
    throw new Error(`reasoning-1304: upstream contract drift: expected one ${label} layout`)
  }
  return matches[0]
}

/** Strict Responses replay shape. Opaque strings are never normalized or trimmed. */
export function replayReasoningItem(value) {
  if (!value || value.type !== 'reasoning') throw new Error('reasoning-1304: invalid reasoning item type')
  if (value.encrypted_content !== undefined && value.encrypted_content !== null
      && typeof value.encrypted_content !== 'string') throw new Error('reasoning-1304: invalid encrypted reasoning')
  if (value.summary != null && !Array.isArray(value.summary)) throw new Error('reasoning-1304: invalid reasoning summary')
  // No content:null, status, or provider-only output properties in input items.
  //
  // issue #1336：但**非 null 的 content 必须保留**。它是 xAI/grok 形态下「非加密的
  // 思考正文」（`[{type:'reasoning_text', text:'…'}]`）。原先无条件丢弃，于是
  // response.completed 写回的 signature 里没有它，重放该 item 无法还原思考正文。
  // 只丢 null/undefined —— 上游「不把 content:null 送回去」的口径仍然成立。
  return {
    type: 'reasoning',
    ...(typeof value.id === 'string' ? { id: value.id } : {}),
    summary: value.summary ?? [],
    ...(Array.isArray(value.content) ? { content: value.content } : {}),
    ...(typeof value.encrypted_content === 'string' ? { encrypted_content: value.encrypted_content } : {}),
  }
}

export function readReasoningSignature(signature) {
  try { return replayReasoningItem(JSON.parse(signature)) }
  catch { throw new Error('reasoning-1304: invalid sealed Responses item') }
}

export function readClaudeSeal(signature) {
  try {
    const block = JSON.parse(signature)
    if (block.type === 'thinking' && typeof block.thinking === 'string' && typeof block.signature === 'string') return block
    if (block.type === 'redacted_thinking' && typeof block.data === 'string') return block
  } catch {}
  throw new Error('reasoning-1304: invalid Claude sealed block')
}

/** Each Responses tool step begins with its reasoning, without moving seals across tool batches. */
export function reasonFirst(items) {
  const result = []
  let step = []
  const flush = () => {
    result.push(...step.filter(item => item.type === 'reasoning'), ...step.filter(item => item.type !== 'reasoning'))
    step = []
  }
  for (const item of items) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') { flush(); result.push(item) }
    else step.push(item)
  }
  flush()
  return result
}

export function readCopilotSeal(bytes) {
  try {
    const seal = JSON.parse(bytes)
    if (seal.sealedBy === 'github-copilot' && typeof seal.reasoning_opaque === 'string') return seal
  } catch {}
  throw new Error('reasoning-1304: invalid Copilot sealed block')
}

/** CAPI permits one reasoning_opaque per message. Keep segments separate, never concatenate credentials. */
export function copilotAssistantParts(blocks, assistant) {
  if (!blocks.some(block => block.type === 'thinking' && block.dshSealed !== undefined)) return [assistant]
  const result = []
  let part
  const flush = () => { if (part) result.push(part) }
  for (const block of blocks) {
    if (block.type === 'thinking' && block.dshSealed !== undefined) {
      flush()
      const seal = readCopilotSeal(block.dshSealed)
      part = { role: 'assistant', content: '', reasoning_opaque: seal.reasoning_opaque, reasoning_text: block.thinking }
    } else if (block.type === 'text') {
      part ??= { role: 'assistant', content: '' }
      part.content += block.text
    } else if (block.type === 'toolCall') {
      part ??= { role: 'assistant', content: '' }
      const call = assistant.tool_calls?.find(call => call.id === block.id)
      // The existing G2 history guard deliberately drops unnamed calls and their results.
      if (!call && (typeof block.name !== 'string' || block.name.trim() === '')) continue
      if (!call) throw new Error('reasoning-1304: missing Copilot tool mapping')
      ;(part.tool_calls ??= []).push(call)
    }
  }
  flush()
  return result
}

/** Restore tool-call/result adjacency after splitting interleaved CAPI reasoning segments. */
export function copilotToolRuns(messages) {
  if (!messages.some(message => Object.hasOwn(message, 'reasoning_opaque'))) return messages
  const result = []
  for (let i = 0; i < messages.length; i++) {
    const current = messages[i]
    if (current.role !== 'assistant' || !current.tool_calls?.length) { result.push(current); continue }
    let end = i + 1
    while (end < messages.length && (messages[end].role === 'assistant' || messages[end].role === 'tool')) end++
    const run = messages.slice(i, end)
    const outputs = new Map(run.filter(message => message.role === 'tool').map(message => [message.tool_call_id, message]))
    if (outputs.size !== run.filter(message => message.role === 'tool').length)
      throw new Error('reasoning-1304: duplicate Copilot tool output')
    for (const message of run) {
      if (message.role !== 'assistant') continue
      result.push(message)
      for (const call of message.tool_calls ?? []) {
        const output = outputs.get(call.id)
        if (!output) throw new Error('reasoning-1304: incomplete Copilot tool run')
        result.push(output)
        outputs.delete(call.id)
      }
    }
    if (outputs.size) throw new Error('reasoning-1304: orphan Copilot tool output')
    i = end - 1
  }
  return result
}

/** Bind to the actual resolved request identity, after OAuth refresh and endpoint overrides. */
export function reasoningScope(model, options, hash) {
  const headers = Object.fromEntries(Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
  // JWT account identity survives token refresh; opaque keys fail closed on rotation.
  const identity = token => {
    if (options.dshReasoningIdentity) return ['oauth', options.dshReasoningIdentity]
    try {
      const claims = JSON.parse(Buffer.from(String(token).replace(/^Bearer /i, '').split('.')[1], 'base64url').toString())
      const tenant = claims['https://api.openai.com/auth']?.chatgpt_account_id ?? claims.account_id ?? claims.tid
      if (typeof claims.sub === 'string') return [claims.iss, claims.sub, tenant]
    } catch {}
    return token ?? ''
  }
  return hash(JSON.stringify([model.provider, model.api, model.id, model.baseUrl, identity(options.apiKey),
    Object.keys(headers).filter(key => /authorization|api-key|account|organization|tenant|project|cookie|user-id/.test(key))
      .sort().map(key => [key, /authorization|api-key|cookie/.test(key) ? identity(headers[key]) : headers[key]])]))
}

/** Preserve a login generation across token refreshes. Explicit login always supplies a fresh generation. */
export function reasoningCredentialStore(store, newIdentity) {
  return {
    read: (id, options) => store.read(id, options),
    list: options => store.list(options),
    delete: (id, options) => store.delete(id, options),
    modify: (id, update, options) => store.modify(id, async current => {
      const next = await update(current)
      if (next?.type !== 'oauth') return next
      const supplied = typeof next.dshReasoningIdentity === 'string' ? next.dshReasoningIdentity : undefined
      const previous = current?.type === 'oauth' && typeof current.dshReasoningIdentity === 'string' ? current.dshReasoningIdentity : undefined
      return { ...next, dshReasoningIdentity: supplied || previous || newIdentity() }
    }, options),
  }
}

/** Capture the credential actually used by this auth resolution, rather than rereading a possibly switched account. */
export function reasoningAuthStore(store) {
  const captured = { identity: undefined }
  const remember = credential => {
    captured.identity = credential?.type === 'oauth' ? credential.dshReasoningIdentity : undefined
    return credential
  }
  captured.store = {
    ...store,
    async read(id, options) {
      let credential = await store.read(id, options)
      if (credential?.type === 'oauth' && (typeof credential.dshReasoningIdentity !== 'string' || !credential.dshReasoningIdentity))
        credential = await store.modify(id, async current => current, options)
      return remember(credential)
    },
    async modify(id, update, options) { return remember(await store.modify(id, update, options)) },
  }
  return captured
}

/** Drop foreign seals with a safe diagnostic. Never turn foreign thinking into assistant prose. */
export function scopeReasoningHistory(context, scope, model, report) {
  return { ...context, messages: context.messages.map(message => {
    if (message.role !== 'assistant') return message
    const hasThinking = message.content.some(block => block.type === 'thinking' || block.thoughtSignature)
    const same = message.dshReasoningScope === scope && message.provider === model.provider
      && message.api === model.api && message.model === model.id
    if (same || !hasThinking) return message
    report('REASONING_SCOPE_MISMATCH')
    return { ...message, api: 'dsh-foreign', content: message.content.filter(block => block.type !== 'thinking')
      .map(block => {
        const { thoughtSignature, textSignature, ...plain } = block
        return plain
      }) }
  }) }
}

/** Preserve the native EventStream contract, including .result() and terminal errors. */
export function scopedReasoningStream(stream, scope, createStream) {
  const result = createStream()
  ;(async () => {
    try {
      for await (const event of stream) {
        for (const message of [event.partial, event.message, event.error]) {
          if (message) message.dshReasoningScope = scope
        }
        result.push(event)
      }
      // issue #1335 ②：迭代器正常结束但**没有**终止事件（连接被掐）时，不要在这里
      // 伪造一个终止错误事件。原先的 `if (!terminal) throw new Error('missing terminal
      // event')` 会被下面的 catch 转成一个带内错误事件，于是上游「缺终止事件」的判据
      // 永远不触发 —— STREAM_CLOSED 对包装流不可达，「流被掐断」与「provider 报错」
      // 在观测上无法区分。这里直接 end()，把判断交还给上游。
      result.end()
    } catch (error) {
      // Native streams normally report errors in-band. A thrown stream remains loud.
      //
      // issue #1335 ①：必须保留**原始** error 文本与 code。上游 dsh-llm-pi-ai 的
      // classifyPiAiError 是按原文匹配来分类的（上下文超限 / 鉴权 / 限流 / 超时），
      // 原先一律改写成固定文案 'reasoning-1304: provider stream failed'，等于把分类
      // 全部抹平：用户拿到的是一句不可解释的通用错误，排障者也失去可行动信息。
      const message = error instanceof Error ? error.message : String(error)
      const code = error !== null && typeof error === 'object' && typeof error.code === 'string'
        ? error.code
        : undefined
      result.push({ type: 'error', reason: 'error', error: {
        role: 'assistant', content: [], stopReason: 'error', errorMessage: message,
        ...code === undefined ? {} : { errorCode: code },
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } })
      result.end()
    }
  })()
  return result
}

export function patchReasoningAdapter(source) {
  let out = replace(source, 'kind: "pi-ai",\n\t\t\tversion: 2,',
    'kind: "pi-ai",\n\t\t\tversion: 2,\n\t\t\t...message.dshReasoningScope === void 0 ? {} : { dshReasoningScope: message.dshReasoningScope },')
  out = replace(out, '...block.redacted === void 0 ? {} : { redacted: block.redacted }',
    '...block.redacted === void 0 ? {} : { redacted: block.redacted },\n\t\t\t\t\t...block.dshSealed === void 0 ? {} : { dshSealed: block.dshSealed }')
  out = replace(out, '"thinkingSignature",\n\t\t\t"thoughtSignature",',
    '"thinkingSignature",\n\t\t\t"dshSealed",\n\t\t\t"thoughtSignature",')
  out = replace(out, '...replay.type === "reasoning" && replay.redacted !== void 0 ? { redacted: replay.redacted } : {}',
    '...replay.type === "reasoning" && replay.redacted !== void 0 ? { redacted: replay.redacted } : {},\n\t\t\t\t\t...replay.type === "reasoning" && replay.dshSealed !== void 0 ? { dshSealed: replay.dshSealed } : {}')
  out = replace(out, 'api: state.response.api,', 'dshReasoningScope: state.response.dshReasoningScope,\n\t\tapi: state.response.api,')
  // Errors may contain malformed replay values: log codes, never credentials or sealed bytes.
  out = replace(out, 'onDegrade?.(error.message);', 'onDegrade?.("INVALID_REPLAY_STATE");')
  // 0.2.2-rc.1 接口面变化（不是锚点漂移）：requestHeaders 从 1 参变 4 参——
  //   old: requestHeaders(profile.headers)
  //   new: requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders)
  // 旧签名在上游已不存在，旧锚点恒 0 命中；锚点改到新调用点，注入语义不变
  // （仍只往 streamSimple 的 options 加 onReasoningDegrade / onProviderStreamEvent）。
  out = replace(out, 'headers: requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders)',
    'headers: requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders),\n\t\t\t\t\tonReasoningDegrade: onReplayDegrade,\n\t\t\t\t\tonProviderStreamEvent: () => watchdog.pulse()')
  return out
}

export function patchReasoningModels(source) {
  let out = 'import { createHash as dshReasoningHash, randomUUID as dshReasoningUUID } from "node:crypto";\n'
    + 'import { createAssistantMessageEventStream as dshReasoningStream } from "./utils/event-stream.js";\n'
    + [reasoningScope, reasoningCredentialStore, reasoningAuthStore, scopeReasoningHistory, scopedReasoningStream]
      .map(fn => fn.toString()).join('\n') + '\n' + source
  out = replace(out, 'this.credentials = options?.credentials ?? new InMemoryCredentialStore();',
    'this.credentials = reasoningCredentialStore(options?.credentials ?? new InMemoryCredentialStore(), dshReasoningUUID);')
  out = replace(out, 'const result = await resolveProviderAuth(provider, this.credentials, this.authContext, { ...overrides, signal });',
    `const captured = reasoningAuthStore(this.credentials);
        const resolved = await resolveProviderAuth(provider, captured.store, this.authContext, { ...overrides, signal });
        const result = resolved?.source === "OAuth" && captured.identity
            ? { ...resolved, dshReasoningIdentity: captured.identity } : resolved;`)
  out = replace(out, 'const credential = await raceWithAbortSignal(loginOperation, signal);',
    `const granted = await raceWithAbortSignal(loginOperation, signal);
        const credential = granted.type === "oauth" ? { ...granted, dshReasoningIdentity: dshReasoningUUID() } : granted;`)
  // pi-ai now merges client metadata into identity. It must travel unchanged
  // alongside the independent login generation used for replay isolation.
  const request = uniqueLayout(out, 'provider request', [
    'const requestOptions = { ...providerOptions, apiKey, headers, env };',
    `const requestOptions = {
            ...providerOptions,
            apiKey,
            headers,
            env,
            ...(identity === undefined ? {} : { identity }),
        };`,
  ])
  const scoped = request.replace('...providerOptions,',
    '...providerOptions,\n            dshReasoningIdentity: explicitAuth ? undefined : resolution.dshReasoningIdentity,')
  out = replace(out, request,
    `const explicitAuth = options?.apiKey !== undefined || Object.keys({ ...model.headers, ...options?.headers })
            .some(name => /authorization|api-key|cookie/i.test(name));
        ${scoped}`)
  for (const method of ['stream', 'streamSimple']) {
    out = replace(out, `return provider.${method}(requestModel, transcript, requestOptions);`,
      `const scope = reasoningScope(requestModel, requestOptions, value => dshReasoningHash("sha256").update(value).digest("hex"));
            const report = requestOptions.onReasoningDegrade ?? (code => console.warn("llm-pi-ai: " + code));
            const history = scopeReasoningHistory(transcript, scope, requestModel, report);
            return scopedReasoningStream(provider.${method}(requestModel, history, requestOptions), scope, dshReasoningStream);`)
  }
  return out
}

export function patchReasoningResponses(source) {
  let out = [replayReasoningItem, readReasoningSignature, reasonFirst].map(fn => fn.toString()).join('\n') + '\n' + source
  out = replace(out, 'const reasoningItem = JSON.parse(block.thinkingSignature);',
    'const reasoningItem = readReasoningSignature(block.thinkingSignature);')
  out = replace(out, 'return outputSlots.get(outputIndex) ?? createSlot(outputIndex, item);',
    `const completed = item.type === "reasoning" ? reasoningBlocksById.get(item.id) : undefined;
        if (completed) return { type: "thinking", block: completed, contentIndex: output.content.indexOf(completed) };
        return outputSlots.get(outputIndex) ?? createSlot(outputIndex, item);`)
  // Do not reorder native blocks: interleaved reasoning/tool batches must keep their boundaries.
  // Terminal-only items (and omitted output_item.done events) must still produce blocks.
  out = replace(out, 'backfillReasoningSignatures(response.output ?? []);',
    `for (const [index, item] of (response.output ?? []).entries()) {
            if (item.type !== "reasoning") continue;
            const previous = reasoningBlocksById.get(item.id);
            if (previous) {
                const stored = JSON.parse(previous.thinkingSignature);
                previous.thinkingSignature = JSON.stringify(replayReasoningItem({ ...stored, ...item,
                    encrypted_content: item.encrypted_content ?? stored.encrypted_content }));
                // issue #1336：终止推理块必须按 summary || content || 既有正文 取文本。
                // 原先只看 summary，对「只有 content、summary 为空」的推理项（xAI/grok
                // Responses 形态）会算出空串，把已经显示出来的思考内容清空，并多推一个
                // 内容为空的 thinking_end。上游 openai-responses-shared.js 用的是
                // summaryText || contentText || slot.block.thinking —— 这里对齐同一口径。
                const summaryText = Array.isArray(item.summary) ? item.summary.map(part => part.text ?? "").join("\\n\\n") : "";
                const contentText = Array.isArray(item.content) ? item.content.map(part => part.text ?? "").join("\\n\\n") : "";
                const text = summaryText || contentText || previous.thinking;
                if (text !== previous.thinking) {
                    previous.thinking = text;
                    stream.push({ type: "thinking_end", contentIndex: output.content.indexOf(previous), content: text, partial: output });
                }
                continue;
            }
            const slot = getOrCreateSlot(index, item);
            if (slot?.type !== "thinking") throw new Error("reasoning-1304: terminal reasoning slot mismatch");
            slot.block.thinking = item.summary?.map(s => s.text ?? "").join("\\n\\n") || slot.block.thinking;
            slot.block.thinkingSignature = JSON.stringify(replayReasoningItem(item));
            reasoningBlocksById.set(item.id, slot.block);
            stream.push({ type: "thinking_end", contentIndex: slot.contentIndex, content: slot.block.thinking, partial: output });
            outputSlots.delete(index);
        }
        backfillReasoningSignatures(response.output ?? []);`)
  out = replace(out, 'slot.block.thinkingSignature = JSON.stringify(item);',
    'slot.block.thinkingSignature = JSON.stringify(replayReasoningItem(item));')
  out = replace(out, 'messages.push(...output);', 'messages.push(...reasonFirst(output));')
  return out
}

export function patchReasoningAnthropic(source) {
  let out = readClaudeSeal.toString() + '\n' + source
  out = replace(out, 'thinkingSignature: event.content_block.signature ?? "",',
    'thinkingSignature: event.content_block.signature ?? "",\n                            dshSealed: JSON.stringify({ ...event.content_block, thinking: event.content_block.thinking ?? "", signature: event.content_block.signature ?? "" }),')
  out = replace(out, 'thinking: "[Reasoning redacted]",', 'thinking: "",')
  out = replace(out, 'thinkingSignature: event.content_block.data,',
    'thinkingSignature: event.content_block.data,\n                            dshSealed: JSON.stringify(event.content_block),')
  out = replace(out, 'else if (block.type === "thinking") {\n                            stream.push({',
    `else if (block.type === "thinking") {
                            const sealed = JSON.parse(block.dshSealed);
                            block.dshSealed = JSON.stringify(block.redacted ? sealed : {
                                ...sealed, thinking: block.thinking, signature: block.thinkingSignature,
                            });
                            stream.push({`)
  out = replace(out, '// Redacted thinking: pass the opaque payload back as redacted_thinking',
    `if (block.dshSealed !== undefined) {
                        const sealed = readClaudeSeal(block.dshSealed);
                        if (sealed.type === "redacted_thinking" || sealed.signature.trim().length > 0
                            || (allowEmptySignature && sealed.thinking.trim().length > 0)) {
                            blocks.push(sealed);
                            continue;
                        }
                    }
                    // Redacted thinking: pass the opaque payload back as redacted_thinking`)
  return out
}

const INLINE_FIELDS = 'const OPENAI_COMPLETIONS_REASONING_FIELDS = ["reasoning", "reasoning_content", "reasoning_text"];'
const INLINE_SCAN = 'const reasoningFields = ["reasoning_content", "reasoning", "reasoning_text"];'
const IMPORTED_FIELDS = 'OPENAI_COMPLETIONS_REASONING_FIELDS, parseOpenAIReasoningDetail, } from "./openai-completions-reasoning.js";'
const SUMMARY_FIELDS = 'const dshReasoningFields = [...OPENAI_COMPLETIONS_REASONING_FIELDS, "reasoning_summary"];'
const SUMMARY_SCAN = 'for (const field of dshReasoningFields) {'
const KEEP_SEGMENT = 'if (block.dshSealed !== undefined) return;'
const REPLAY_SUMMARY = 'block.thinkingSignature === "reasoning_summary"'

function withSummary(declaration) {
  return declaration.replace('];', ', "reasoning_summary"];')
}

function completionFieldsInstalled(source) {
  const expected = source.includes(IMPORTED_FIELDS)
    ? [SUMMARY_FIELDS, SUMMARY_SCAN, REPLAY_SUMMARY, KEEP_SEGMENT]
    : [withSummary(INLINE_FIELDS), withSummary(INLINE_SCAN)]
  return expected.every(token => source.includes(token))
}

function patchCompletionFields(source) {
  const layout = uniqueLayout(source, 'completion reasoning fields', [INLINE_FIELDS, IMPORTED_FIELDS])
  if (layout === INLINE_FIELDS) {
    const out = replace(source, INLINE_FIELDS, withSummary(INLINE_FIELDS))
    return replace(out, INLINE_SCAN, withSummary(INLINE_SCAN))
  }

  // Keep the upstream decoder and field order intact. Only the extra mobile
  // field needs a local replay case when the codec lives in a separate module.
  let out = replace(source, IMPORTED_FIELDS, IMPORTED_FIELDS + '\n' + SUMMARY_FIELDS)
  out = replace(out, 'for (const field of OPENAI_COMPLETIONS_REASONING_FIELDS) {', SUMMARY_SCAN)
  out = replace(out, 'const signatures = thinkingBlocks.map((block) => decodeThinkingSignature(block.thinkingSignature));',
    `const signatures = thinkingBlocks.map((block) => ${REPLAY_SUMMARY}
        ? { kind: "field", field: "reasoning_summary" }
        : decodeThinkingSignature(block.thinkingSignature));`)
  // The provider finalizes every block with the last opaque value. A mobile
  // seal already holds the exact value issued for this particular segment.
  return replace(out, 'const applyStreamedReplayData = (block) => {',
    'const applyStreamedReplayData = (block) => {\n            ' + KEEP_SEGMENT)
}

export function patchReasoningCompletions(source) {
  // Copilot also routes Claude and Responses models; never infer one wire from the provider name.
  // CAPI reasoning_opaque/reasoning_text are defined by Microsoft's Copilot client:
  // src/platform/thinking/common/thinking.ts and endpoint/node/copilotChatEndpoint.ts.
  // The field inventory probe remains test-only; no claim of a real-account probe.
  let out = [readCopilotSeal, copilotAssistantParts, copilotToolRuns].map(fn => fn.toString()).join('\n')
    + '\n' + patchCompletionFields(source)
  // 0.2.2/pi-ai 1.3.0 结构变化：原锚点用「if (choice.delta) {」+ 下一行「if (choice.delta.content !== null」，
  // 但 1.3.0 在两者之间插入了 reasoning_fields 处理块，两行组合恒 0 命中。
  // 「if (choice.delta) {」在新树里仍全局唯一（实测 occurrences=1），改成单行锚点，插入位置语义不变
  // （仍在 choice.delta 分支最前面注入 reasoning_opaque 处理）。
  out = replace(out, 'if (choice.delta) {',
    `if (choice.delta) {
                    const opaque = choice.delta.reasoning_opaque;
                    if (opaque != null) {
                        if (model.provider !== "github-copilot" || typeof opaque !== "string")
                            throw new Error("reasoning-1304: unsupported reasoning_opaque issuer or shape");
                        if (opaque.length > 0) {
                            const previous = thinkingBlock?.dshSealed === undefined ? undefined : readCopilotSeal(thinkingBlock.dshSealed);
                            if (!previous || previous.reasoning_opaque !== opaque) {
                                if (previous) thinkingBlock = null;
                                textBlock = null;
                            }
                            const sealedBlock = ensureThinkingBlock("reasoning_text");
                            sealedBlock.dshSealed = JSON.stringify({ sealedBy: "github-copilot", reasoning_opaque: opaque });
                        }
                    }`)
  out = replace(out, 'const deltaFields = choice.delta;',
    `const deltaFields = choice.delta;
                    if (deltaFields.encrypted_content !== undefined || deltaFields.signature !== undefined)
                        throw new Error("reasoning-1304: unsupported opaque Chat Completions field; use native Responses/Messages");`)
  // Missing reasoning is required only by upstreams that explicitly opt in (DeepSeek/MiMo).
  // Use an actual character so gateways that elide empty strings cannot lose the required key.
  out = replace(out, 'assistantMsg.reasoning_content = "";', 'assistantMsg.reasoning_content = " ";')
  out = replace(out, 'params.push(assistantMsg);',
    'params.push(...(model.provider === "github-copilot" ? copilotAssistantParts(msg.content, assistantMsg) : [assistantMsg]));')
  out = replace(out, 'if (!hasContent && !assistantMsg.tool_calls) {',
    'if (!hasContent && !assistantMsg.tool_calls && !thinkingBlocks.some(block => block.dshSealed !== undefined) && !assistantMsg.reasoning_details?.length && !assistantMsg.reasoning_opaque) {')
  out = replace(out, 'lastRole = msg.role;\n    }\n    return params;',
    'lastRole = msg.role;\n    }\n    return model.provider === "github-copilot" ? copilotToolRuns(params) : params;')
  return out
}

export function patchReasoningTransform(source) {
  // pi-ai 1.3.0 起上游自己在 transform-messages 里就把「跨模型的可读思考」丢掉：
  //   if (!isSameModel) return [];
  //   if (!block.thinking || block.thinking.trim() === "") return [];
  // 本补丁原本要做的正是这件事（把 type:text + thinking 变成 []），目标行为已由上游提供；
  // 继续按旧锚点施只会重复改造同一段代码，故此处退役（锚点与注入都不再存在）。
  // 若上游将来回退该行为，这条会以 regression 形式暴露，而不是静默失效。
  return source
}

/**
 * 0.2.2-rc.2 起 dsh-client-ui-chat/lib/client.js 是**紧凑单行** bundle（rc.1 是 5,784 行格式化文本，
 * rc.2/rc.3 是 3 行、每行 4 万字符）。标识符没有改名混淆（blockIsVisible / inlineReasoning /
 * assistant-step 全在），失配的只是换行与缩进。所以这里对两代形态各给一条锚，用**同一份语义**：
 * 命中哪代用哪代，两代都命中或都不命中都判红（不静默跳过）。
 *   - pretty：格式化文本，锚点带缩进与空格（rc.1 及源码构建）
 *   - compact：单行 bundle，锚点抹掉所有空白（rc.2 / rc.3 及以后的压缩产物）
 * 判据口径不变：注入的是「空摘要仍然保留一条正常推理披露」，四条锚各自仍是唯一命中。
 */
const UI_ANCHORS = [
  // ① 空摘要不得 break（否则空 summary 的推理块整条消失）
  {
    label: 'empty summary break',
    pretty: {
      before: 'if (block.text.trim() === "") break;',
      after: '// Empty summaries still own a normal reasoning disclosure (1304).',
    },
    compact: {
      before: 'if(block.text.trim()===``)break;',
      after: '/* Empty summaries still own a normal reasoning disclosure (1304). */',
    },
  },
  // ② 可见性判据：reasoning 块无条件可见（空摘要也占一行披露）
  {
    label: 'blockIsVisible',
    pretty: {
      before: 'function blockIsVisible(block) {\n\t\t\tif (block === void 0 || block.kind === "tool-call") return false;',
      after: 'function blockIsVisible(block) {\n\t\t\tif (block?.kind === "reasoning") return true;\n\t\t\tif (block === void 0 || block.kind === "tool-call") return false;',
    },
    compact: {
      before: 'function blockIsVisible(block){if(block===void 0||block.kind===`tool-call`)return false;',
      after: 'function blockIsVisible(block){if(block?.kind===`reasoning`)return true;if(block===void 0||block.kind===`tool-call`)return false;',
    },
  },
  // ③ 流式 block-start：reasoning 起始也要算可见
  {
    label: 'block-start visibility',
    pretty: {
      before: 'if (chunk.type === "block-start") return chunk.blockType !== "text" && chunk.blockType !== "reasoning" && chunk.blockType !== "tool-call";',
      after: 'if (chunk.type === "block-start") return chunk.blockType === "reasoning" || (chunk.blockType !== "text" && chunk.blockType !== "tool-call");',
    },
    compact: {
      before: 'if(chunk.type===`block-start`)return chunk.blockType!==`text`&&chunk.blockType!==`reasoning`&&chunk.blockType!==`tool-call`;',
      after: 'if(chunk.type===`block-start`)return chunk.blockType===`reasoning`||(chunk.blockType!==`text`&&chunk.blockType!==`tool-call`);',
    },
  },
  // ④ 行内推理：只要有 reasoning 块就展开披露，不再要求非空正文
  {
    label: 'inlineReasoning',
    pretty: {
      before: 'const inlineReasoning = answer.blocks.some((block) => block.kind === "reasoning" && block.text.trim() !== "");',
      after: 'const inlineReasoning = answer.blocks.some((block) => block.kind === "reasoning");',
    },
    compact: {
      before: 'const inlineReasoning=answer.blocks.some(block=>block.kind===`reasoning`&&block.text.trim()!==``);',
      after: 'const inlineReasoning=answer.blocks.some(block=>block.kind===`reasoning`);',
    },
  },
  // ⑤ 过程行判据：assistant-step 只要有 reasoning 块就计入非回复过程
  {
    label: 'assistant-step reasoning',
    pretty: {
      before: 'return node.kind === "assistant-step" && node.data.blocks.some((block) => block.kind === "reasoning" && block.text.trim() !== "");',
      after: 'return node.kind === "assistant-step" && node.data.blocks.some((block) => block.kind === "reasoning");',
    },
    compact: {
      before: 'function reasoning(node){return node.kind===`assistant-step`&&node.data.blocks.some(block=>block.kind===`reasoning`&&block.text.trim()!==``)}',
      after: 'function reasoning(node){return node.kind===`assistant-step`&&node.data.blocks.some(block=>block.kind===`reasoning`)}',
    },
  },
]

/** 单一形态施加：两条锚必须一命中一缺席（幂等），否则判漂移。 */
function applyUiAnchor(source, anchor) {
  const { before, after } = anchor
  const hits = source.split(before).length - 1
  const applied = source.split(after).length - 1
  if (hits === 1 && applied === 0) return source.replace(before, after)
  if (hits === 0 && applied === 1) return source
  throw new Error(`reasoning-1304: UI contract drift (${anchor.label}: before=${hits}, after=${applied})`)
}

export function patchReasoningUi(source) {
  let out = source
  for (const anchor of UI_ANCHORS) {
    // 形态选择只看「before 或 after 在哪一代在场」：两代都不在场 = 上游真漂移，判红。
    const prettyPresent = out.includes(anchor.pretty.before) || out.includes(anchor.pretty.after)
    const compactPresent = out.includes(anchor.compact.before) || out.includes(anchor.compact.after)
    if (prettyPresent === compactPresent) {
      throw new Error(`reasoning-1304: UI visibility contract drift (${anchor.label}: pretty=${prettyPresent}, compact=${compactPresent})`)
    }
    out = applyUiAnchor(out, prettyPresent ? anchor.pretty : anchor.compact)
  }
  return out
}

const PATCHERS = [patchReasoningAdapter, patchReasoningModels, patchReasoningResponses,
  patchReasoningAnthropic, patchReasoningCompletions, patchReasoningTransform, patchReasoningUi]

const CONTRACTS = [
  ['{ dshReasoningScope: message.dshReasoningScope }', '{ dshSealed: block.dshSealed }',
    '{ dshSealed: replay.dshSealed }', 'onReasoningDegrade: onReplayDegrade'],
  ['scopeReasoningHistory(transcript, scope, requestModel, report)',
    'scopedReasoningStream(provider.streamSimple', 'scopedReasoningStream(provider.stream(',
    'reasoningCredentialStore(options?.credentials', 'reasoningAuthStore(this.credentials)', 'dshReasoningUUID()',
    'dshReasoningIdentity: explicitAuth ? undefined : resolution.dshReasoningIdentity'],
  ['readReasoningSignature(block.thinkingSignature)', 'terminal reasoning slot mismatch',
    'JSON.stringify(replayReasoningItem(item))', 'messages.push(...reasonFirst(output));'],
  ['dshSealed: JSON.stringify(event.content_block)', 'blocks.push(sealed)', 'JSON.parse(block.dshSealed)'],
  ['unsupported opaque Chat Completions field', 'assistantMsg.reasoning_content = " "',
    'copilotAssistantParts(msg.content, assistantMsg)', 'copilotToolRuns(params)', 'sealedBlock.dshSealed = JSON.stringify'],
  // transform-messages：pi-ai 1.3.0 上游已自行丢弃跨模型可读思考，本补丁不再注入，故无契约 token。
  [],
  // 形态无关的 marker 判据：同一个语义在两代 bundle 里字节不同（pretty 有空格/换行，compact 没有），
  // 所以下面每个元素都可以是**任一形态**的数组——至少命中一个即算该语义在场。
  [['// Empty summaries still own a normal reasoning disclosure (1304).',
    '/* Empty summaries still own a normal reasoning disclosure (1304). */'],
    ['block?.kind===`reasoning`)return true;', 'block?.kind === "reasoning") return true;'],
    ['answer.blocks.some(block=>block.kind===`reasoning`)', 'answer.blocks.some((block) => block.kind === "reasoning")'],
    ['chunk.blockType===`reasoning`||', 'chunk.blockType === "reasoning" ||']],
]

/** Exact anchors, no version whitelist: compatible upgrades work, drift blocks injection atomically. */
export function planReasoning(read) {
  return REASONING_FILES.map((file, index) => {
    const before = read(file)
    if (before.includes('// ' + REASONING_MARKER)) {
      // 契约 token 允许是数组：同一语义在不同 bundle 形态（pretty / compact）里字节不同，
      // 数组内**任一**在场即算该语义在场；字符串元素仍是「必须逐字符在场」。
      const present = token => Array.isArray(token) ? token.some(one => before.includes(one)) : before.includes(token)
      if (!CONTRACTS[index].every(present) ||
          (PATCHERS[index] === patchReasoningCompletions && !completionFieldsInstalled(before)))
        throw new Error('reasoning-1304: incomplete installed patch: ' + file)
      return { file, before, after: before }
    }
    const after = PATCHERS[index](before) + '\n// ' + REASONING_MARKER + '\n'
    return { file, before, after }
  })
}
