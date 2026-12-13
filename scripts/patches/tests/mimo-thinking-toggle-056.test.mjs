import assert from 'node:assert/strict'
import { ENGINE_BASELINE, PINNED_PI_AI } from '../engine-versions.mjs'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { MIMO_PATCH_MARKER, patchDshThinkingProfile, patchPiAiMimoThinking, planMimoThinking } from '../mimo-thinking-toggle-056.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const dshFixture = readFileSync(versionedFixture('dsh-llm-pi-ai', 'lib', 'index.js'), 'utf8')
const piFixture = readFileSync(versionedFixture('pi-ai', 'dist', 'api', 'openai-completions.js'), 'utf8')

test('patch marker and selector expose only closed plus one canonical enabled value', () => {
  const patched = patchDshThinkingProfile(dshFixture)
  assert.ok(patched.includes(MIMO_PATCH_MARKER))
  assert.match(patched, /"mimo": true/)
  assert.match(patched, /const efforts = \["off", "low"\]/)
  assert.match(patched, /level === "off" \? "关闭思考" : "开启思考"/)
  assert.match(patched, /defaultLevel === "off" \? "off" : "low"/)
  assert.match(patched, /isMimoToggleModel\(model\)\) return effort === "off" \? "off" : "low"/)
  assert.match(patched, /reasoning === "off" && !isMimoToggle \? void 0 : reasoning/)
  const resolverSource = patched.slice(patched.indexOf('function isMimoToggleModel'), patched.indexOf('\nfunction reasoningInfo', patched.indexOf('function resolveReasoningLevel')))
  const resolve = new Function(`${resolverSource}; return resolveReasoningLevel;`)()
  const legacyModel = { api: 'openai-completions', compat: { thinkingFormat: 'mimo' }, thinkingLevelMap: { high: 'high' } }
  assert.equal(resolve(legacyModel, 'high'), 'low')
  assert.equal(resolve(legacyModel, 'off'), 'off')
  assert.equal(patchDshThinkingProfile(patched), patched)
})

function profileFunctions(patched) {
  const start = patched.indexOf('function profileOptions(')
  const end = patched.indexOf('function requestHeaderDiagnostic(', start)
  const selection = patched.match(/const defaultLevel = .*describableReasoningLevel\(resolvedModel, profile\.reasoning\);/g)
  assert.ok(start >= 0 && end > start)
  assert.equal(selection?.length, 1)
  const create = new Function('ReasoningEffortId', 'brandString', 'getSupportedThinkingLevels', `
    ${patched.slice(start, end)}
    return {
      describe(resolvedModel, profile) {
        ${selection[0]}
        return reasoningInfo(resolvedModel, defaultLevel)
      },
      request(model, effort) {
        return profileOptions({}, resolveReasoningLevel(model, effort), undefined, model)
      },
    }
  `)
  return create(value => value, value => value, () => ['off', 'low', 'high'])
}

test('the selected default matches the toggle sent for missing, explicit and historical efforts', () => {
  const { describe, request } = profileFunctions(patchDshThinkingProfile(dshFixture))
  const model = { api: 'openai-completions', reasoning: true, compat: { thinkingFormat: 'mimo' } }
  for (const [effort, expected] of [[undefined, 'low'], ['off', 'off'], ['low', 'low'], ['high', 'low']]) {
    const { reasoning } = describe(model, { reasoning: effort })
    assert.deepEqual(reasoning.efforts.map(item => item.id), ['off', 'low'])
    assert.equal(reasoning.defaultEffort, expected)
    assert.equal(request(model, effort).reasoning, effort === undefined ? undefined : expected)
  }
  const ordinary = { ...model, compat: { thinkingFormat: 'zai' } }
  assert.equal(describe(ordinary, { reasoning: 'high' }).reasoning.defaultEffort, 'high')
  assert.equal(describe(ordinary, {}).reasoning.defaultEffort,
    dshFixture.includes('function impliedReasoningLevel(') ? 'off' : undefined)
  assert.equal(request(ordinary, 'off').reasoning, undefined)
  assert.equal(request(ordinary, 'high').reasoning, 'high')
  assert.deepEqual(describe({ ...model, reasoning: false }, {}), {})
})

test('provider drift and incomplete MiMo installations fail closed', () => {
  const selection = dshFixture.match(/const defaultLevel = .*describableReasoningLevel\(resolvedModel, profile\.reasoning\);/)[0]
  for (const replacement of ['', selection + selection]) {
    assert.throws(() => patchDshThinkingProfile(dshFixture.replace(selection, replacement)), /default selection/)
  }
  const patched = patchDshThinkingProfile(dshFixture)
  assert.throws(() => patchDshThinkingProfile(patched.replace('defaultLevel === "off"', 'false')), /Incomplete/)
  if (dshFixture.includes('function impliedReasoningLevel(')) {
    assert.throws(() => patchDshThinkingProfile(patched.replace('if (isMimoToggleModel(model)) return "low";', '')), /Incomplete/)
  }
})

test('version preflight accepts only the pinned pair and rejects the previous or an unknown engine', () => {
  const dsh = readFileSync(versionedFixture('dsh-llm-pi-ai', 'lib', 'index.js'), 'utf8')
  const pi = readFileSync(versionedFixture('pi-ai', 'dist', 'api', 'openai-completions.js'), 'utf8')
  const dshManifest = readFileSync(versionedFixture('dsh-llm-pi-ai', 'package.json'), 'utf8')
  const piManifest = readFileSync(versionedFixture('pi-ai', 'package.json'), 'utf8')
  const files = {
    'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js': dsh,
    'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js': pi,
    'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/package.json': dshManifest,
    'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/package.json': piManifest,
  }
  const read = file => {
    if (!(file in files)) throw new Error('unexpected read: ' + file)
    return files[file]
  }
  // 当前这一代必须通过：证明判据没有把 rc3 当成未知版本。
  assert.equal(planMimoThinking(read).length, 2)
  // 上一代与任何未知版本都必须判红，不能悄悄施加到别的产物上。
  // 拒绝清单必须相对真源表达：写死具体版本号会在抬 pin 后把「当前这一代」误列进拒绝集，
  // 于是测试变成「既要求通过又要求拒绝」的自相矛盾（0.2.2-rc.1 追版实锤）。
  const previous = ENGINE_BASELINE.replace(/-rc\.\d+$/, (m) => '-rc.' + (Number(m.slice(4)) - 1))
  for (const [name, version] of [['dsh-llm-pi-ai', previous], ['dsh-llm-pi-ai', ENGINE_BASELINE + '-unknown'], ['dsh-llm-pi-ai', '0.0.0'], ['dsh-llm-pi-ai', '99.0.0-rc.9']]) {
    const mutated = { ...files }
    const file = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/' + name + '/package.json'
    const manifest = JSON.parse(files[file])
    mutated[file] = JSON.stringify({ ...manifest, version })
    assert.throws(() => planMimoThinking(target => mutated[target] ?? (() => { throw new Error('unexpected read: ' + target) })()),
      new RegExp('requires dsh-llm-pi-ai@' + ENGINE_BASELINE.replaceAll('.', '\\\.') + ' and pi-ai@' + PINNED_PI_AI.replaceAll('.', '\\\.')), name + '@' + version)
  }
  // pi-ai 侧的钉住值同样不可漂移。
  const piFile = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/package.json'
  const piMutated = { ...files }
  piMutated[piFile] = JSON.stringify({ ...JSON.parse(piManifest), version: '1.2.0' })
  assert.throws(() => planMimoThinking(target => piMutated[target] ?? (() => { throw new Error('unexpected read: ' + target) })()),
    new RegExp('requires dsh-llm-pi-ai@' + ENGINE_BASELINE.replaceAll('.', '\\\.') + ' and pi-ai@' + PINNED_PI_AI.replaceAll('.', '\\\.')))
})

test('Completions serializer sends only the boolean thinking.type for MiMo', () => {
  const patched = patchPiAiMimoThinking(piFixture)
  assert.ok(patched.includes(MIMO_PATCH_MARKER))
  assert.match(patched, /options\.reasoning === "off" \? "off" : "low" : clampThinkingLevel\(model, options\.reasoning\)/)
  const streamSource = patched.match(/export const streamSimple = \(model, context, options\) => \{[\s\S]*?\n\};/)?.[0]
  assert.ok(streamSource)
  const streamSimple = new Function('buildBaseOptions', 'clampThinkingLevel', 'stream', 'getClientApiKey', 'getCompat', `${streamSource.replace('export const', 'const')}; return streamSimple;`)(
    () => ({}),
    (_model, effort) => effort === 'high' ? 'high' : effort,
    (_model, _context, options) => options,
    () => 'test-key',
    (model) => model.compat,
  )
  const legacyModel = { compat: { thinkingFormat: 'mimo' } }
  assert.equal(streamSimple(legacyModel, {}, { reasoning: 'high' }).reasoningEffort, 'low')
  assert.equal(streamSimple(legacyModel, {}, { reasoning: 'off' }).reasoningEffort, 'off')
  const branch = patched.match(/if \(compat\.thinkingFormat === "mimo"[\s\S]*?\n    }\n    else if/)
  assert.ok(branch)
  assert.match(branch[0], /params\.thinking = \{ type: options\?\.reasoningEffort === "off" \? "disabled" : "enabled" \}/)
  assert.doesNotMatch(branch[0], /reasoning_effort/)
  assert.equal(patchPiAiMimoThinking(patched), patched)
})

test('assistant reasoning_content survives multi-turn replay and missing turns receive the required empty field', () => {
  const patched = patchPiAiMimoThinking(piFixture)
  // The SSE parser retains the incoming field name on its thinking block.
  if (patched.includes('from "./openai-completions-reasoning.js"')) {
    assert.match(patched, /import \{ [^\n]*OPENAI_COMPLETIONS_REASONING_FIELDS[^\n]*from "\.\/openai-completions-reasoning\.js";/)
    assert.match(patched, /for \(const field of OPENAI_COMPLETIONS_REASONING_FIELDS\)/)
  } else {
    assert.match(patched, /const reasoningFields = \["reasoning_content", "reasoning", "reasoning_text"\]/)
  }
  assert.match(patched, /const thinkingSignature = model\.provider === "opencode-go" && foundReasoningField === "reasoning"[\s\S]*?\? "reasoning_content"[\s\S]*?: foundReasoningField/)

  // Execute the serializer from the real patched artifact. Stub only imported
  // helpers; the assistant message construction and replay logic stay intact.
  const start = patched.indexOf('export function convertMessages(')
  const end = patched.indexOf('\nfunction convertTools(', start)
  assert.ok(start >= 0 && end > start)
  const convertSource = patched.slice(start, end).replace('export function', 'function')
  const isField = field => ['reasoning', 'reasoning_content', 'reasoning_text'].includes(field)
  const convertMessages = new Function(
    'resolveTranscript', 'transformMessages', 'resolveTranscriptTools',
    'getSystemMessageText', 'renderSystemMessageUpdate', 'sanitizeSurrogates',
    'convertTools', 'isTextContentBlock', 'isThinkingContentBlock',
    'isToolCallBlock', 'parseOpenAIReasoningDetails',
    'parseLegacyEncryptedReasoningDetail', 'isOpenAICompletionsReasoningField',
    'decodeThinkingSignature', 'decodeLegacyToolCallReasoningDetail',
    `${convertSource}; return convertMessages;`,
  )(
    (context) => context,
    (messages) => messages,
    () => ({ anchorsAdditions: false }),
    (message) => message.content,
    (message) => message.content,
    (text) => text,
    () => [],
    (block) => block.type === 'text',
    (block) => block.type === 'thinking',
    (block) => block.type === 'toolCall',
    () => undefined,
    () => undefined,
    isField,
    field => isField(field) ? { kind: 'field', field } : undefined,
    () => undefined,
  )
  const replay = convertMessages(
    { provider: 'mimo', reasoning: true },
    { messages: [{ role: 'assistant', content: [
      { type: 'thinking', thinking: 'first turn rationale', thinkingSignature: 'reasoning_content' },
      { type: 'text', text: 'answer' },
    ] }] },
    { supportsMidConvoSystemMessages: false },
    {},
  )
  assert.equal(replay[0].reasoning_content, 'first turn rationale')

  const missingReasoning = convertMessages(
    { provider: 'mimo', reasoning: true },
    { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'answer' }] }] },
    { supportsMidConvoSystemMessages: false, requiresReasoningContentOnAssistantMessages: true },
    {},
  )
  assert.equal(missingReasoning[0].reasoning_content, '')
})
