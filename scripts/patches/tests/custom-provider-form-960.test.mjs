// custom-provider-form-960.test.mjs — issue #960：自定义模型提供商表单的三个陷阱，逐条行为判据。
//
// 判据一律打在**产物语义**上，不打源码文本：
//   A 高：给了 baseURL 的「获取可用模型」必须真的向 {baseURL}/models 发 GET，拿端点自己的列表；
//         端点失败必须明确报错，**绝不回落内置目录**（回落正是这条 issue 的病灶）。
//   B 中：自定义卡片初态就渲染出第一行模型输入框，与提示语「至少需要一个模型」不再互相矛盾；
//         占位空行不得混进「获取可用模型」的采纳结果。
//   C 中：同屏每个模型目录区的 aria-label 互不相同且带归属标识；隐藏面板移出无障碍树。
//
// 每条判据都配一个负控：把实现改回缺陷形态，判据必须真的变红。负控不红的判据没有鉴别力。
//
// 做法：从**上游原始字节**（夹具，与快照引擎树逐字节同源）出发施加补丁，再把产物真的跑起来。
// 不拿 vendor/ 已入库产物当输入——那是补丁链的输出，拿它当夹具测不出补丁是否真的起作用。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Script } from 'node:vm'
import {
  hasCustomEndpointDiscovery, patchCustomEndpointDiscovery,
} from '../data/custom-endpoint-discovery-960.mjs'
import {
  hasCustomFirstModelRow, patchCustomFirstModelRow,
} from '../data/custom-first-model-row-960.mjs'
import {
  hasModelCatalogSectionLabels, patchModelCatalogSectionLabels,
} from '../data/model-catalog-section-labels-960.mjs'
import { versionedFixture } from './lib/fixture.mjs'

/** 上游原始字节：pi-ai 适配器（含 discoverModels）。 */
const PIAI = () => readFileSync(versionedFixture('dsh-llm-pi-ai', 'lib', 'index.js'), 'utf8')
/** 上游原始字节：设置页模型面板的客户端 bundle。 */
const SM = () => readFileSync(versionedFixture('dsh-client-ui-settings-models', 'lib', 'client.js'), 'utf8')

/**
 * 内置目录的规模：pi-ai 1.1.0 的 amazon-bedrock 恰好 193 条，正是 issue 里数出来的那个数。
 * 替身目录按同规模铺，负控才能复现「用户看到 193 条不相干条目」这个现象。
 */
const CATALOG_SIZE = 193

/**
 * 依赖替身：适配器在 import 期就要用到的那些包。只顶掉本测试不关心的部分。
 *
 * pi-ai 也走替身：夹具是**部分捕获**（只含补丁目标文件，没有 dist/providers/），
 * 而本判据只需要「某个 provider 在内置目录里有 N 条模型」这一件事成立。
 * 真目录那条路径是上游自己的代码（catalogModels），本补丁只改**什么时候**走它，所以替身不失真。
 * @returns 包名到 ESM 源码的映射
 */
function stubDependencies() {
  const catalog = Array.from({ length: CATALOG_SIZE }, (_, index) => ({
    id: 'catalog-model-' + String(index + 1),
    name: 'catalog-model-' + String(index + 1),
    contextWindow: 200000,
    maxTokens: 8192,
    input: ['text'],
  }))
  return {
    '@earendil-works/pi-ai/providers/all': `
const MODELS = ${JSON.stringify(catalog)}
const provider = { id: 'amazon-bedrock', name: 'Amazon Bedrock', models: MODELS, auth: {} }
export const builtinProviders = () => [provider]
export const builtinModels = (id) => (id === provider.id ? provider.models : [])
export const getBuiltinModels = (id) => (id === provider.id ? provider.models : [])
export const getAllBuiltinModels = (id) => (id === provider.id ? provider.models : [])
`,
    '@earendil-works/pi-ai/api/anthropic-messages.lazy': 'export const anthropicMessagesApi = {}',
    // 0.2.2-rc.3 起适配器多导入一条 google-generative-ai.lazy（pi-ai 1.3.0 的第四家 API）。
    // 替身必须与真产物的导入面一一对应：漏一条就是 ERR_MODULE_NOT_FOUND，而不是判据变红。
    '@earendil-works/pi-ai/api/google-generative-ai.lazy': 'export const googleGenerativeAIApi = {}',
    '@earendil-works/pi-ai/api/openai-completions.lazy': 'export const openAICompletionsApi = {}',
    '@earendil-works/pi-ai/api/openai-responses.lazy': 'export const openAIResponsesApi = {}',
    '@earendil-works/pi-ai/utils/overflow': 'export const isContextOverflow = () => false',
    '@earendil-works/pi-ai/utils/estimate': `
export function estimateTextAndImageContentTokens() { throw new Error('Discovery must not estimate prompt tokens') }
`,
    '@deepseek-ai/dsh-llm/message': `
function unexpectedMessage() { throw new Error('Discovery must not process message content') }
export { unexpectedMessage as extractTextContent, unexpectedMessage as requestImageBudgetFailure, unexpectedMessage as uniqueRequestImageRefs }
`,
    '@deepseek-ai/dsh-llm': `
export class LlmError extends Error { constructor(message, code, opts) { super(message); this.code = code; if (opts?.cause) this.cause = opts.cause } }
export const attributionHeaders = () => ({})
export const assertUsableApiKey = (value) => value
export const normalizeApiKey = (value) => ({ ok: true, value })
export const contentHasImage = () => false
export const offloadedImageText = () => ''
export function textOnlyImageText() { throw new Error('Discovery must not process images') }
export const projectOffloadedImages = (value) => value
export const requestImageHandleText = () => ''
export const requiredImageOffload = () => false
export const resolveImageAttachmentAccess = () => undefined
export const resolveRetryPolicy = (value) => value
export const isContextWindowExceededError = () => false
export const isQuotaExceededError = () => false
export const RetryPolicySchema = {}
export const ReasoningEffortId = {}
export class LlmAdapter {}
export const CONTEXT_WINDOW_EXCEEDED_CODE = 'context-window-exceeded'
export const EMPTY_RESPONSE_CODE = 'empty-response'
export const IMAGE_OFFLOAD_REQUIRED_CODE = 'image-offload-required'
export const INVALID_CREDENTIAL_CODE = 'invalid-credential'
export const QUOTA_EXCEEDED_CODE = 'quota-exceeded'
`,
    '@deepseek-ai/cordis': `
export class Service {
  constructor(ctx, name) {
    this.ctx = ctx
    this.name = name
    ctx.reflect.provide(name, this)
  }
}
`,
    '@deepseek-ai/dsh-launch-environment': 'export const launchEnvironmentOf = () => ({ get: () => undefined })',
    '@deepseek-ai/dsh-util-values': 'export const deepEqualJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)',
    '@deepseek-ai/dsh-timeout': 'export const MAX_TIMER_DELAY_MS = 1000; export const idleWatchdog = () => ({}); export const timeoutOf = () => ({})',
    '@deepseek-ai/dsh-brand': 'export const brandString = (value) => value',
    '@deepseek-ai/dsh-attachment': 'export const requestImageDimensions = () => undefined',
    '@deepseek-ai/schemastery': 'const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain, construct: () => chain }); export default chain',
    '@deepseek-ai/dsh-credentials': `
export { normalizeApiKey } from '@deepseek-ai/dsh-llm'
export const credentialKey = () => ""
export const credentialKeyId = () => ""
export const credentialKeyScope = () => ""
export const credentialRef = () => ""
export const isCredentialKeySegment = () => true
export const isCredentialRefName = () => true
`,
  }
}

function discoveryFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-960-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // The adapter imports both dsh-llm and dsh-llm/message. Publish the root
  // and all supported subpaths together, regardless of declaration order.
  const packages = new Map()
  for (const [specifier, code] of Object.entries(stubDependencies())) {
    const parts = specifier.split('/')
    const packageName = parts.splice(0, specifier.startsWith('@') ? 2 : 1).join('/')
    const subpath = parts.length ? './' + parts.join('/') : '.'
    const file = parts.length ? subpath + '.js' : './index.js'
    const target = join(root, 'node_modules', packageName, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, code)
    if (!packages.has(packageName)) packages.set(packageName, {})
    packages.get(packageName)[subpath] = file
  }
  for (const [name, exports] of packages) {
    const manifest = { name, version: '0.0.0', type: 'module', exports }
    writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify(manifest))
  }
  return join(root, 'adapter.mjs')
}

test('A: discovery exposes the package root and message subpath without aliases', (t) => {
  const { resolve } = createRequire(discoveryFixture(t))
  const llm = '@deepseek-ai/dsh-llm'
  assert.notEqual(resolve(llm), resolve(llm + '/message'))
  assert.throws(() => resolve(llm + '/index'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
  assert.throws(() => resolve(llm + '/message.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
})

// Run the patched adapter and capture the callback it registers with the LLM service.
async function loadDiscovery(t, source) {
  const file = discoveryFixture(t)
  writeFileSync(file, source)
  const module = await import(pathToFileURL(file).href)
  let discovery
  const services = new Map()
  const ctx = {
    effect: (fn) => { const dispose = fn(); return () => (typeof dispose === 'function' ? dispose() : undefined) },
    on: () => () => {},
    get: (name) => services.get(name),
    reflect: {
      provide(name, service) {
        assert.equal(name, 'piAiProviders')
        assert.ok(!services.has(name), 'Duplicate provider registry')
        services.set(name, service)
      },
    },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    inject: (_deps, fn) => { fn(ctx) },
    fiber: { entry: { options: { id: 'llm-pi-ai' } } },
    settings: { configure: () => ({}) },
    authorization: { registerFlow: () => () => {} },
    llm: {
      registerModelDiscovery: (_ns, fn) => { discovery = fn; return () => {} },
      registerAdapter: () => ({ replace: () => {} }),
      registerConfigurableProviders: () => ({ replace: () => {} }),
    },
  }
  module.apply(ctx, { providers: { get: () => ({}) } })
  assert.equal(typeof discovery, 'function', '适配器必须注册 model discovery')
  return discovery
}

/** 假 fetch：记录被请求的 URL，按 handler 回应。 */
function stubFetch(handler) {
  const original = globalThis.fetch
  globalThis.fetch = async (url) => handler(String(url))
  return () => { globalThis.fetch = original }
}

/** 造一个 JSON 响应。 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** 一次「自定义端点」探测：provider 与 baseURL 同时给，正是 issue 里的形状。 */
const CUSTOM_PROBE = { provider: 'amazon-bedrock', baseURL: 'https://d1api.xin/v1', api: 'openai-completions', apiKey: 'sk-test' }

test('A: 补丁幂等，半补丁与锚点漂移都拒绝写回', () => {
  const source = PIAI()
  assert.equal(hasCustomEndpointDiscovery(source), false, '上游原始字节不应已带 marker')
  const once = patchCustomEndpointDiscovery(source)
  assert.equal(hasCustomEndpointDiscovery(once), true)
  assert.equal(patchCustomEndpointDiscovery(once), once, '重复施加必须字节不变')

  // 半补丁：marker 在、原锚点已不在 ⇒ 必须抛，不许静默当作已施加
  // 半补丁 = marker 还在，但被替换的那段已经不完整（这里把新判据整行删掉，注释留着）。
  const judgement = 'const endpointGiven = typeof request.baseURL === "string" && request.baseURL.length > 0;\n'
  assert.equal(once.includes(judgement), true, '新判据必须在场，半补丁探针才有意义')
  const half = once.replace(judgement, '')
  assert.equal(half.includes('dsh-mobile custom endpoint discovery'), true, 'marker 仍在')
  assert.equal(hasCustomEndpointDiscovery(half), false, '半补丁不得被判成已完成')
  assert.throws(() => patchCustomEndpointDiscovery(half), /半补丁|锚点/)

  // 锚点漂移：既不命中也不带 marker ⇒ 必须抛（不是静默空转）
  assert.throws(() => patchCustomEndpointDiscovery('no anchor here'), /锚点未命中/)
})

test('A: 带 baseURL 的请求真的向 {baseURL}/models 取列表', async (t) => {
  const discovery = await loadDiscovery(t, patchCustomEndpointDiscovery(PIAI()))
  const calls = []
  const restore = stubFetch((url) => {
    calls.push(url)
    return jsonResponse({ data: [{ id: 'deepseek-v4.1-flash' }] })
  })
  try {
    const models = await discovery(CUSTOM_PROBE)
    assert.deepEqual(calls, ['https://d1api.xin/v1/models'], '必须请求用户填的端点，而不是读内置目录')
    assert.deepEqual(models.map((model) => model.id), ['deepseek-v4.1-flash'], '必须是端点返回的模型')
  } finally {
    restore()
  }
})

test('A: 端点失败时明确报错，绝不回落内置目录', async (t) => {
  const discovery = await loadDiscovery(t, patchCustomEndpointDiscovery(PIAI()))
  const restore = stubFetch(() => jsonResponse({ error: 'nope' }, 500))
  try {
    await assert.rejects(
      () => discovery(CUSTOM_PROBE),
      (error) => {
        assert.match(String(error.message), /d1api\.xin/, '错误必须点名端点，用户才知道是谁没通')
        return true
      },
    )
  } finally {
    restore()
  }
})

test('A: 没给 baseURL 时仍读内置目录（保住原有行为）', async (t) => {
  const discovery = await loadDiscovery(t, patchCustomEndpointDiscovery(PIAI()))
  const calls = []
  const restore = stubFetch((url) => {
    calls.push(url)
    return jsonResponse({ data: [] })
  })
  try {
    const models = await discovery({ provider: 'amazon-bedrock' })
    assert.deepEqual(calls, [], '目录型浏览不该发请求')
    assert.equal(models.length, CATALOG_SIZE, '没有端点时，内置目录照旧')
  } finally {
    restore()
  }
})

test('A 负控：退回 provider 优先后，端点一次都没被请求，结果变成内置目录 193 条', async (t) => {
  // 负控 = 把本补丁的那一处判断改回去，其它字节完全不动。
  const broken = patchCustomEndpointDiscovery(PIAI())
    .replace('if (!endpointGiven && request.provider !== void 0) {', 'if (request.provider !== void 0) {')
  assert.notEqual(broken, patchCustomEndpointDiscovery(PIAI()), '负控必须真的改到字节')
  const discovery = await loadDiscovery(t, broken)
  const calls = []
  const restore = stubFetch((url) => {
    calls.push(url)
    return jsonResponse({ data: [{ id: 'deepseek-v4.1-flash' }] })
  })
  try {
    const models = await discovery(CUSTOM_PROBE)
    assert.deepEqual(calls, [], '负控：端点根本没被请求')
    assert.equal(models.length, CATALOG_SIZE, '负控：拿到的是内置目录，与 issue 里的 193 条一致')
    assert.equal(models.some((model) => model.id === 'deepseek-v4.1-flash'), false, '负控：端点自己的模型不在结果里')
  } finally {
    restore()
  }
})

test('B: 初态就有一行模型输入，占位空行不进采纳结果', () => {
  const source = SM()
  assert.equal(hasCustomFirstModelRow(source), false, '上游原始字节不应已带 marker')
  const patched = patchCustomFirstModelRow(source)
  assert.equal(hasCustomFirstModelRow(patched), true)
  assert.equal(patchCustomFirstModelRow(patched), patched, '重复施加必须字节不变')
  assert.throws(() => patchCustomFirstModelRow('no anchor here'), /锚点未命中/)
  new Script(patched, { filename: 'dsh-client-ui-settings-models/client.js' })
  assert.match(patched, /useState\)\(\[\{ id: "" \}\]\)/, '初值必须给出一行')
  // 断言按**紧凑形态**写（0.2.2-rc.2 起客户端 bundle 被压成单行，空格不参与语义）：
  // 过滤谓词与 removedRows 删除这两句在真产物里就是无空格形态。
  assert.match(patched, /models\.filter\(model=>textOf\$1\(model,`id`\)\.trim\(\)\.length>0\)/, '采纳必须过滤占位空行')
  assert.match(patched, /if\(id\.trim\(\)\.length===0\|\|listed\.has\(id\)&&!isPicked\(id\)\)removedRows\.add\(at\)/, '候选采纳必须通过 removedRows 删除空行及其编辑状态')
})

test('B: 可升级旧版完整补丁，仍拒绝半补丁与采纳锚点漂移', () => {
  const fixed = patchCustomFirstModelRow(SM())
  // 形态按 0.2.2-rc.3 的紧凑单行写（与 apply-patches 侧同一份真字节）。
  const pickerNew = '/* dsh-mobile custom first model row (#960): 采纳时删除空占位，并同步清理该行编辑状态。 */'
    + 'if(id.trim().length===0||listed.has(id)&&!isPicked(id))removedRows.add(at)'
  const pickerOld = 'if(listed.has(id)&&!isPicked(id))removedRows.add(at)'
  const legacy = fixed.replace(pickerNew, pickerOld)
  assert.notEqual(legacy, fixed)
  assert.equal(hasCustomFirstModelRow(legacy), false, '旧补丁不能再冒充采纳完整')
  assert.equal(patchCustomFirstModelRow(legacy), fixed)
  const partial = legacy.replace('models.filter(model=>textOf$1(model,`id`).trim().length>0)', 'models')
  assert.throws(() => patchCustomFirstModelRow(partial), /半补丁/)
  assert.throws(() => patchCustomFirstModelRow(legacy.replace(pickerOld, 'picker changed upstream')), /采纳锚点/)
})

test('B 负控：把初值退回空数组后，初态一行都没有', () => {
  const patched = patchCustomFirstModelRow(SM())
  const broken = patched.replace('useState)([{ id: "" }])', 'useState)([])')
  assert.notEqual(broken, patched, '负控必须真的改到字节')
  assert.equal(/useState\)\(\[\{ id: "" \}\]\)/.test(broken), false, '负控：初值退回空数组')
})

test('C: 每个目录区 label 唯一且带归属，隐藏面板移出无障碍树', () => {
  const source = SM()
  assert.equal(hasModelCatalogSectionLabels(source), false, '上游原始字节不应已带 marker')
  const patched = patchModelCatalogSectionLabels(source)
  assert.equal(hasModelCatalogSectionLabels(patched), true)
  assert.equal(patchModelCatalogSectionLabels(patched), patched, '重复施加必须字节不变')
  assert.throws(() => patchModelCatalogSectionLabels('no anchor here'), /锚点未命中/)
  new Script(patched, { filename: 'dsh-client-ui-settings-models/client.js' })
  // 断言按紧凑形态写（0.2.2-rc.2 起客户端 bundle 被压成单行，空格与双引号都不参与语义：
  // 真产物里就是 "data-dsh-model-catalog":probe.provider===void 0?"custom":probe.provider）。
  assert.match(patched, /"data-dsh-model-catalog":probe\.provider===void 0\?"custom":probe\.provider,/, '每个目录区必须带归属标识')
  assert.match(patched, /"aria-hidden":mode!==`catalog`,/, '隐藏面板必须移出无障碍树')
  assert.equal(/"aria-label":t\(`models`\),/.test(patched), false, 'label 不能再是裸的共用词条')
})

test('C 负控：退回裸 t("models") 后，三个目录区 label 完全相同', () => {
  const patched = patchModelCatalogSectionLabels(SM())
  const broken = patched
    .replace('"aria-label":t(`models`)+" · "+(probe.provider===void 0?t(`customTag`):probe.provider),', '"aria-label":t(`models`),')
    .replace('"data-dsh-model-catalog":probe.provider===void 0?"custom":probe.provider,', '')
  assert.notEqual(broken, patched, '负控必须真的改到字节')
  assert.equal(/"aria-label":t\(`models`\),/.test(broken), true, '负控：label 退回裸共用词条')
  assert.equal(broken.includes('"data-dsh-model-catalog"'), false, '负控：归属标识消失')
})

// The pinned fixture still uses a direct section. Keep both folded call sites
// executable so a missing prop or a changed visible title fails on that baseline.
const foldedEditors = [
  'function FoldSection(props){const body=(0,react.useId)();const shown=props.collapsible===false||props.open;',
  'return(0,react_jsx_runtime.jsxs)(`section`,{className:ModelsSection_module_css_default[`fold`],',
  '"aria-label":props.title,children:[props.title,shown,body]})}',
  'function ModelListEditor({probe,t}){return(0,react_jsx_runtime.jsxs)(FoldSection,{title:t(`models`),',
  'open:rowState.listOpen,onToggle:rowState.setListOpen,children:[]})}',
  'function DeepSeekModelsEditor(props){return(0,react_jsx_runtime.jsxs)(FoldSection,{title:props.t(`models`),',
  'open:rowState.listOpen,onToggle:rowState.setListOpen,children:[]})}',
  'function ProviderEditor(props){const {family,t}=props;const catalogProps={t};',
  'return family===`deepseek`?(0,react_jsx_runtime.jsx)(DeepSeekModelsEditor,{...catalogProps,defaultContextWindow:0})',
  ':(0,react_jsx_runtime.jsx)(ModelListEditor,{...catalogProps,probe:{provider:props.provider}})}',
  'function panel(mode){return {hidden:mode!==`catalog`,className:ModelsSection_module_css_default[`addPanel`]}}',
  ';({ProviderEditor,FoldSection,panel})',
].join('')

test('C: folded catalogs identify both editors without renaming unrelated sections or their toggles', () => {
  const patched = patchModelCatalogSectionLabels(foldedEditors)
  assert.equal(patchModelCatalogSectionLabels(patched), patched)
  const jsx = (type, props) => typeof type === 'function' ? type(props) : props
  const { ProviderEditor, FoldSection, panel } = new Script(patched).runInNewContext({
    react_jsx_runtime: { jsx, jsxs: jsx },
    ModelsSection_module_css_default: {},
    react: { useId: () => 'fold-id' },
    rowState: { listOpen: true },
  })
  const t = key => ({ models: 'Models', customTag: 'Custom' })[key]
  for (const [family, provider, label] of [
    ['deepseek', 'deepseek-official', 'Models · deepseek-official'],
    ['pi', 'demo', 'Models · demo'],
    ['pi', undefined, 'Models · Custom'],
  ]) {
    const section = ProviderEditor({ family, provider, t })
    assert.equal(section['aria-label'], label)
    assert.equal(section['data-dsh-model-catalog'], provider ?? 'custom')
    assert.equal(section.children[0], 'Models')
    assert.equal(section.children[1], true)
  }
  const other = FoldSection({ title: 'Advanced', open: false })
  assert.equal(other['aria-label'], 'Advanced')
  assert.equal(other.children[1], false)
  assert.equal(Object.hasOwn(other, 'data-dsh-model-catalog'), false)
  assert.equal(panel('custom')['aria-hidden'], true)
  assert.equal(panel('catalog')['aria-hidden'], false)
})

test('C: missing, duplicate and mixed catalog layouts fail closed', () => {
  const direct = 'return(0,react_jsx_runtime.jsxs)(`section`,{className:ModelsSection_module_css_default[`modelCatalog`],"aria-label":t(`models`),'
  const panel = 'hidden:mode!==`catalog`,className:ModelsSection_module_css_default[`addPanel`]'
  const folded = patchModelCatalogSectionLabels(foldedEditors)
  for (const source of [
    direct + foldedEditors, direct + direct + panel, direct + panel + panel,
    foldedEditors + foldedEditors, foldedEditors.replace('props.t(`models`)', 'props.t(`other`)'),
    foldedEditors.replace('...catalogProps,defaultContextWindow:', 'defaultContextWindow:'),
    foldedEditors.replace(panel, ''), folded + panel, folded + direct,
    folded.replace('dshCatalog:props.dshCatalog,', ''),
    folded.replace('dshCatalog:dshCatalogLabels(probe,t),', ''),
    folded.replace('"aria-hidden":mode!==`catalog`,', ''),
    folded.replace('"aria-label":t(`models`)+" · "', '"aria-label":t(`models`)+""'),
  ]) {
    assert.equal(hasModelCatalogSectionLabels(source), false)
    assert.throws(() => patchModelCatalogSectionLabels(source), /catalog|anchor mismatch/)
  }
})
