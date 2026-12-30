#!/usr/bin/env node
/**
 * apply-patches.mjs — vendor 固化插件统一补丁 runner（Phase 2a 补丁统合，2026-09-05）
 *
 * 单一入口管理快照注入链的全部 vendor 补丁（登记表 = 本目录 registry.json；
 * 实现 = 本文件 IMPLS，二者 id 必须一一对应——启动时交叉校验，漂移即拒）：
 *  - dshmarketplace-plugin 0.1.5：A pre-execute 守卫 / B execPath 安全化 /
 *    C 不可安装置灰 / D 移动兼容徽章 + mobile: 过滤（server+client，
 *    COMPAT_MAP/NOTE 出码 data/compat-map.json）
 *  - dsh-undo-savepoint 0.3.8：E1-E7 移动端裁剪（字节级锚点，见其 PATCHES.md）
 *
 * 用法：node scripts/patches/apply-patches.mjs <vendorRoot> [--check|--apply|--list] [--only id1,id2]
 *   --check（默认）：验证全部补丁在场——全在场退出 0；任一缺席退出 1（构建门禁）
 *   --apply：幂等施加（已应用跳过）+ 自验；锚点失配退出 1（拒绝写半成品）
 *   --list：列出登记表与状态
 *   --only：只处理指定 id（逗号分隔；引导性分步施加用）
 * 退出码：0 成功 / 1 补丁失败或锚点失配 / 2 用法错误。
 * 雷点 8 约定：本脚本全量输出，构建链禁止 Select-First 截断（截断会杀 node 致误判失败）。
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ENV_MARKER as PTC_ENV_MARKER, LAUNCH_MARKER as PTC_LAUNCH_MARKER, assertChildClearing, patchEnvironment, patchRuntimeIndex, planPatch } from './ptc-android-native-A1.mjs'
import { PI_STREAMING_FILES, planPiStreaming } from './pi-upstream-streaming-020.mjs'
import { PINNED_PI_AI } from './engine-versions.mjs'
import { MIMO_PI_FILE, planMimoThinking } from './mimo-thinking-toggle-056.mjs'
import { REASONING_FILES, planReasoning } from './data/reasoning-envelope-1304.mjs'
import { TYPERT_SCAN_MARKER, planTypertRegistryScan } from './data/registry-scan-c4.mjs'
import { hasPluginPnpmPlatform, patchPluginPnpmPlatform } from './data/plugin-pnpm-platform.mjs'
import { hasClientIndexLoaderBarrier, planClientIndexLoaderBarrier } from './data/client-index-loader-barrier.mjs'
import { FRONTEND_INDEX_NO_STORE_MARKER, hasFrontendIndexNoStore, patchFrontendIndexNoStore } from './data/frontend-index-no-store.mjs'
import { hasSessionClientTimeZone, patchSessionClientTimeZone } from './data/session-client-time-zone.mjs'
import { hasAppbootScopeFastpath, patchAppbootScopeFastpath } from './data/appboot-scope-fastpath-S1.mjs'
import { resolveEnginePatchFile } from './resolve-engine-patch-target.mjs'
import { hasSidebarReorder, patchSidebarReorder } from './data/sidebar-bubble-reorder.mjs'
import { hasInspectorWorkerExposeInternals, patchInspectorWorkerExposeInternals } from './data/inspector-worker-expose-internals-472.mjs'
import { hasProfileLinkSkip, patchProfileLinkSkip } from './data/profile-link-skip-PL1.mjs'
import { hasTerminalShellCandidates, patchTerminalShellCandidates } from './data/terminal-shell-candidates-T1.mjs'
import { hasZshFpath, patchZshFpath } from './data/subprocess-zsh-fpath-A1.mjs'
import { hasManagedPortBind, patchManagedPortBind } from './data/managed-port-bind-EP1.mjs'
import { BOOT_ATTRIBUTION_FILE, BOOT_ATTRIBUTION_ADDITIONAL, patchBootAttribution } from './data/boot-attribution.mjs'
import { INITIAL_GRAPH_HELPER, hasInitialClientGraph, installInitialClientGraph, upgradeInitialClientGraph } from './data/initial-client-graph.mjs'
import { hasWebserverLazyCompression, patchWebserverLazyCompression } from './data/webserver-lazy-compression.mjs'
import { hasAppbootCompileResolution, patchAppbootCompileResolution } from './data/appboot-compile-resolution-S2.mjs'
import { IMAGE_HISTORY_CORE, planImageHistory } from './image-history-batch-offload-I1.mjs'
import { PREVIEW_LOCAL, PREVIEW_PI, PREVIEW_DEEPSEEK, planRequestPreview } from './image-request-preview-P1.mjs'
import { planImageExpiry } from './image-expiry-E1.mjs'
import { replaceAtMostOnce, replaceAtMostOnceRe, replaceOnce, replaceOnceRe } from './lib/replace-once.mjs'
import { hasDelegatedLinkFallback, patchDelegatedLinkFallback, usesSharedFileOperations } from './data/fs-local-link-F8.mjs'
import { hasCustomEndpointDiscovery, patchCustomEndpointDiscovery } from './data/custom-endpoint-discovery-960.mjs'
import { hasCustomFirstModelRow, patchCustomFirstModelRow } from './data/custom-first-model-row-960.mjs'
import { hasCustomProviderAvailability, patchCustomProviderAvailability } from './data/custom-provider-availability-1899.mjs'
import { withDelegatedDigestGuard } from './data/fs-local-digest-guard-B.mjs'
import { hasMobilePreviewNotice, patchMobilePreviewNotice } from './data/mobile-preview-notice.mjs'
import { hasModelCatalogSectionLabels, patchModelCatalogSectionLabels } from './data/model-catalog-section-labels-960.mjs'
import { hasAccountFeedbackEntry, patchAccountFeedbackEntry } from './data/settings-account-feedback-entry.mjs'
/* issue #1582：移除类补丁的**肯定式**判据（marker 在场 = 真的删过），见该模块头注释。 */
import { REMOVAL_MARKERS, removalApplied } from './lib/removal-seam.mjs'
import { androidQuotePlacement } from './data/android-quote-placement.mjs'
import { chatTailMetrics } from './data/chat-tail-metrics.mjs'
import { conversationInputDock } from './data/conversation-input-dock.mjs'
import { conversationPartialStop } from './data/conversation-partial-stop.mjs'
import { streamingMarkdownBudget } from './data/streaming-markdown-budget.mjs'
import { chatFlowWindow } from './data/chat-flow-window.mjs'
import { chatNavigationReuse } from './data/chat-navigation-reuse.mjs'
import { historyPageBudget } from './data/history-page-budget.mjs'
import { sessionStopHandles } from './data/session-stop-handles.mjs'
import { hasDraftPersistence, patchDraftPersistence, hasDraftPersistenceLifecycle, patchDraftPersistenceLifecycle } from './data/draft-persistence.mjs'
import { incomingWorkspaceHost, incomingWorkspaceMenu } from './data/incoming-workspace-delete.mjs'
import { sessionDeleteStaging } from './data/session-delete-staging.mjs'
const HERE = dirname(fileURLToPath(import.meta.url))
const registry = JSON.parse(readFileSync(join(HERE, 'registry.json'), 'utf8'))
const compat = JSON.parse(readFileSync(join(HERE, 'data', 'compat-map.json'), 'utf8'))

// G2 wraps the signed upstream mapping. Keep its legacy-reasoning decoder
// tied to the package pin in both the original and the guarded mapping.
function toolCallSignatureGuard() {
  let decoder
  switch (PINNED_PI_AI) {
    case '1.3.0': decoder = 'parseLegacyEncryptedReasoningDetail'; break
    case '1.11.0':
    case '1.9.0': decoder = 'decodeLegacyToolCallReasoningDetail'; break
    default: throw new Error(`pi-toolcall-G2: unsupported pi-ai@${PINNED_PI_AI}`)
  }
  return `const geminiThoughtSignature = tc.thoughtSignature && !${decoder}(tc.thoughtSignature)`
}

// issue #507 的语义版本标记：勾选「仅移动端可用」时只放行 compat==="ok"，且过滤状态走独立的
// mobile=1 查询参数（不再编码进搜索词）。marker 进**产物字节**，作为 check() 的判据——只认旧 marker
// 的 check() 会把旧行为误判为「已应用」。ASCII 常量，避免源码里出现全角/中文导致编码歧义。
const D_MOBILE_MARKER = '/* dsh-mobile market mobile filter (507) */'

// 勾选「仅移动端可用」后列表为空的文案。不说「没搜到」——那会让人以为是自己搜错了；
// 真实原因是白名单只登记了明确验证过的包，其余条目 compat 仍是 unknown。
const EN_MOBILE_EMPTY = 'No mobile-verified plugin matched. Everything else has not been verified on Android yet \u2014 untick to browse it.'
const ZH_MOBILE_EMPTY = '没有移动端已验证的插件匹配。其余插件的安卓兼容性还没验证过——取消勾选可以看到全部。'
/** 生成一个 ASCII 安全的 JS 字符串字面量（非 ASCII 一律 \uXXXX，含代理对）。
 *  上游 0.1.7 的两个 bundle 本身就是纯 ASCII（全量扫描 0 个非 ASCII 字符），
 *  我们的补丁也要守住这条：直出中文会让产物在打包链的转码环节出现字节漂移。 */
const jsAsciiString = (value) => '"' + [...value].map((ch) => {
  const cp = ch.codePointAt(0)
  if (ch === '"') return '\\"'
  if (ch === '\\') return '\\\\'
  if (cp >= 0x20 && cp <= 0x7e) return ch
  if (cp <= 0xffff) return '\\u' + cp.toString(16).toUpperCase().padStart(4, '0')
  // 代理对：拆成两个 \uXXXX，JS 源码里是合法且等价的写法
  const hi = Math.floor((cp - 0x10000) / 0x400) + 0xd800
  const lo = ((cp - 0x10000) % 0x400) + 0xdc00
  return '\\u' + hi.toString(16).toUpperCase().padStart(4, '0') + '\\u' + lo.toString(16).toUpperCase().padStart(4, '0')
}).join('') + '"'

// ── dshmarketplace-plugin：A（pre-execute 守卫）已于 0.1.7 退役 ──────────────
// 上游 0.1.7 自己修好了这个 waterfall 崩溃：listener 工厂 `function b(t=c){return async(r,n)=>{
// let e=()=>typeof n=="function"?n():{kind:"allow"},...return s??e()}}` —— 每条路径都返回一个
// gate 对象（无 next 时回落 {kind:"allow"}），不再是恒返 undefined。锚点随之消失。
// 退役记录保留在 registry.json 的 `retired` 段与 vendor PATCHES.md，可审计。

// 文件内容缓存（同一目标文件的多补丁顺序生效）
const IMPL_state = {}

function loadImpl(target, vendorRoot) {
  const key = target
  if (!(key in IMPL_state)) IMPL_state[key] = readFileSync(join(vendorRoot, target), 'utf8')
  return IMPL_state[key]
}
/** 施加前的原件字节（issue #1385）：第 N 个补丁失败时 1..N-1 已经落盘，目录停在混合态。 */
const ORIGINALS = new Map()

/** 同目录临时文件 + rename：写到一半被杀时目标文件仍是上一版完整字节，不会截断（issue #1385）。 */
function writeAtomic(dest, bytes) {
  const temp = dest + '.tmp-' + process.pid
  try {
    writeFileSync(temp, bytes)
    renameSync(temp, dest)
  } catch (e) {
    try { rmSync(temp, { force: true }) } catch { /* 清临时文件失败不掩盖真错 */ }
    throw e
  }
}

function rememberOriginal(target, vendorRoot) {
  if (ORIGINALS.has(target)) return
  try {
    ORIGINALS.set(target, readFileSync(join(vendorRoot, target)))
  } catch {
    ORIGINALS.set(target, null) // 施加前不存在 ⇒ 回滚时删掉本次新建的文件
  }
}

function saveImpl(target, vendorRoot) {
  rememberOriginal(target, vendorRoot)
  writeAtomic(join(vendorRoot, target), IMPL_state[target])
}

/** 失败收口：倒序把本次动过的文件写回施加前字节，避免构建机停在半补丁态（issue #1385）。 */
function rollbackAll(vendorRoot) {
  let restored = 0
  for (const [target, bytes] of [...ORIGINALS.entries()].reverse()) {
    try {
      const dest = join(vendorRoot, target)
      if (bytes === null) rmSync(dest, { force: true })
      else writeAtomic(dest, bytes)
      restored++
    } catch (e) {
      console.error(`[rollback] ${target} 还原失败：${e.message}`)
    }
  }
  return restored
}

function safeModeTransactionStart(source) {
  const selector = source.indexOf('async function safeModeOwnershipManifest(filesRoot)')
  if (selector < 0) return -1
  let start = source.lastIndexOf('\n', selector - 1) + 1
  while (start > 0) {
    const previousEnd = start - 1
    const previousStart = source.lastIndexOf('\n', previousEnd - 1) + 1
    const previousLine = source.slice(previousStart, previousEnd).replace(/\r$/, '')
    if (!previousLine.startsWith('// dsh-mobile safe mode transaction (S2)')) break
    start = previousStart
  }
  return start
}

function safeModeTransactionIsLf(source) {
  const start = safeModeTransactionStart(source)
  const end = source.indexOf('// ── 跨机一致性预检', start)
  return start >= 0 && end > start && !source.slice(start, end).includes('\r') &&
    !source.includes("import { join, dirname, basename, resolve, relative, sep, isAbsolute } from 'node:path';\r\n") &&
    !source.includes("    safeModeDefaultWebStore: profileName === 'web' && overrides.autoDir === undefined && !hasConfiguredAutoDir(),\r\n")
}

/* ── H-2（0.14.2-fx-2）：G3 的归属判据真源 ────────────────────────────────────────
 * 旧判据按**包名前缀**（`@deepseek-ai/`、`@dsh-android/`）判「这条失败算不算我们自己的产品回归」，
 * 于是用户自己挂的官方包（实测：`@deepseek-ai/dsh-mcp-client`，用户在 profile 里配的 mcp-lark）
 * 被当成产品回归 ⇒ `dshMobileIsIsolatableEntry` 返回 false ⇒ **拒绝隔离** ⇒ 引擎 boot 硬崩。
 *
 * 正确的问题是「**这条 entry 是不是我们装配的**」，真源只能是**我们自己的装配清单**：
 *   ① `scripts/profile-web.cordis.patch.yml` 的 `- id:` / `name:` 条目（我们追加的行）；
 *   ② 上游两份 bundle patch（dsh-base / dsh-web-app）的行面——它们是**快照内固化**的内容，
 *      构建期从 stage 树里读出（本脚本拿得到 vendorRoot），不在场时退化为「只有①」；
 *   ③ 注入集与外部包的包名（`scripts/plugin-dirs.json` 的 dirs + externals 的 package.json name）。
 *
 * 在 apply 期算好并**逐字固化进位补丁**，运行期不读任何文件（boot 路径上不能有 IO）。
 */
/** 从一份 cordis.patch.yml 抽出 `name:` 值集合（够用的最小状态机；与 check-engine-overlay 同口径）。 */
function assembledNamesFromPatchText(text) {
  const out = new Set()
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*-?\s*name:\s*(.+?)\s*$/.exec(line)
    if (m) out.add(m[1].replace(/^['"]|['"]$/g, ''))
  }
  return out
}

const ASSEMBLED_ENTRY_NAMES = (() => {
  const names = new Set()
  const ROOT_DIR = join(HERE, '..', '..')
  // ① 我们自己的 profile patch（权威装配面）
  try {
    for (const n of assembledNamesFromPatchText(readFileSync(join(ROOT_DIR, 'scripts', 'profile-web.cordis.patch.yml'), 'utf8'))) names.add(n)
  } catch { /* 协调仓布局缺席（apk 自包含树）：退化为②③ */ }
  // ③ 注入集 + 外部包的 package.json name（不用目录名：目录名与包名可不一致）
  try {
    const dirs = JSON.parse(readFileSync(join(ROOT_DIR, 'scripts', 'plugin-dirs.json'), 'utf8'))
    for (const rel of [...(dirs.dirs ?? []), ...(dirs.externals ?? [])]) {
      try { names.add(JSON.parse(readFileSync(join(ROOT_DIR, rel, 'package.json'), 'utf8')).name) } catch { /* 目录缺席 */ }
    }
  } catch { /* plugin-dirs.json 缺席 */ }
  // 具名出货插件（非 scoped 的 vendor 包）
  names.add('dsh-undo-savepoint')
  names.add('dshmarketplace-plugin')
  return [...names].filter((n) => typeof n === 'string' && n.length > 0).sort()
})()

/**
 * ② 上游 bundle patch 的行面：vendorRoot 在场时读出来并入集合（apply 期一次性）。
 *
 * **完整性标记（关键）**：上游 bundle 行读不到时（净检出 / 合成夹具树），我们**不知道**产品面
 * 覆盖了哪些官方包。此时绝不能把「不在我的清单里」当成「用户自装的证据」——那会削弱 fail-loud，
 * 让真正的产品回归被静默跳过。故返回 complete=false，由判据回落到保守的旧前缀规则。
 * @returns { names: string[], complete: boolean } complete=false 表示上游行面缺席。
 */
function assembledManifestFromStage(vendorRoot) {
  const out = new Set(ASSEMBLED_ENTRY_NAMES)
  const base = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
  let rowsRead = 0
  for (const rel of [
    base + '/dsh-base/cordis.patch.yml',
    base + '/dsh-web-app/cordis.patch.yml',
    'home/.dsh/profiles/web/cordis.patch.yml',
  ]) {
    try { const t = readFileSync(join(vendorRoot, rel), 'utf8'); for (const n of assembledNamesFromPatchText(t)) out.add(n); rowsRead += 1 } catch { /* 该面缺席 */ }
  }
  return { names: [...out].sort(), complete: rowsRead > 0 }
}

// F7 v1 双占位形态（0.14.0-preview 实锤坏资产；review C1）：publish 站先内联 open("wx") 占位、
// 随后又调 helper 占位 → 同一路径第二次 O_EXCL 必得 EEXIST → publishCurrentExclusive 恒 return false。
// 该串是坏形态的唯一特征（v2 正确形态只在模块级 helper 内出现一次，且变量名是 targetPath）。
const F7_LEGACY_INLINE = 'const claim = await open(currentPath, "wx");'

function hasVersionedReadDigests(source) {
  return source.includes('dsh-mobile digest CAS fallback (B)')
    && source.includes('this.readDigests.set(targetKey, { version, digest });')
    && source.includes('remembered.version !== expectedVersion')
    && source.includes('dshMobileDigestOf(current) === remembered.digest')
    && source.includes('this.rememberReadDigest(target.targetKey, before.version, dshMobileDigestOf(raw));')
    && source.includes('before.version === after?.version')
    && (source.match(/this\.rememberReadDigest\(target\.targetKey, after\?\.version, dshMobileDigestOf\(/g) || []).length === 2
    && (source.match(/this\.dshMobileContentUnchanged\(target\.targetKey, expected\.version, existing\.version\)/g) || []).length === 2
}

const IMPLS = {
  'android-quote-placement': androidQuotePlacement,
  'chat-tail-metrics': chatTailMetrics,
  'conversation-input-dock': conversationInputDock,
  'conversation-partial-stop': conversationPartialStop,
  'streaming-markdown-budget': streamingMarkdownBudget,
  'chat-navigation-reuse': chatNavigationReuse,
  'chat-flow-window': chatFlowWindow,
  'history-page-budget': historyPageBudget,
  'session-stop-handles': sessionStopHandles,
  'draft-persistence': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist/assets/index-BhM5BQUM.js',
    scope: 'engine',
    check: hasDraftPersistence,
    apply: patchDraftPersistence,
  },
  'draft-persistence-lifecycle': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js',
    scope: 'engine',
    check: hasDraftPersistenceLifecycle,
    apply: patchDraftPersistenceLifecycle,
  },
  'incoming-workspace-delete-host': incomingWorkspaceHost,
  'incoming-workspace-delete-menu': incomingWorkspaceMenu,
  'session-delete-staging': { ...sessionDeleteStaging },
  'managed-port-bind-EP1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js',
    check: hasManagedPortBind,
    apply: patchManagedPortBind,
  },

  'webserver-lazy-compression': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js',
    scope: 'engine',
    check: hasWebserverLazyCompression,
    apply: patchWebserverLazyCompression,
  },

  'appboot-compile-resolution-S2': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js',
    scope: 'engine',
    check: hasAppbootCompileResolution,
    apply: patchAppbootCompileResolution,
  },

  'profile-link-skip-PL1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js',
    check: hasProfileLinkSkip,
    apply: patchProfileLinkSkip,
  },

  'sidebar-bubble-reorder-B1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js',
    check: hasSidebarReorder,
    apply: patchSidebarReorder,
  },

  // 手机形态收起态仍挂载宽内容：把 260 元素的挂载从手势帧移走（0.14.8 手势实测）。
  // sidebar-keep-wide-B2 已退役：0.2.2-rc.1 上游 SidebarRoot 自己把 drawer 纳入 wide 判据与内联宽度判据，
  // 两条锚点的目标态均由上游提供。退役契约见 tests/sidebar-keep-wide-B2-retired.test.mjs。

  // issue #472：inspector 的 Worker 用 execArgv: [] 清空继承，丢掉了启动命令里的
  // --expose-internals；android-arm64 没有 require-builtin 预编译件，Worker 内必失败。
  'inspector-worker-expose-internals-472': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-experimental-inspector/lib/index.js',
    scope: 'engine',
    check: hasInspectorWorkerExposeInternals,
    apply: patchInspectorWorkerExposeInternals,
  },

  // Raw npm pins do not include pnpm patchedDependencies; retain the official six-provider patch.
  'pi-upstream-streaming-020': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js',
    additionalFiles: PI_STREAMING_FILES.filter(file => file !== 'dist/api/openai-completions.js')
      .map(file => 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/' + file),
    scope: 'engine',
    check: (s) => {
      const runtime = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai'
      const plan = planPiStreaming(join(CURRENT_STAGE_ROOT, runtime), file => file === 'dist/api/openai-completions.js'
        ? s : loadImpl(runtime + '/' + file, CURRENT_STAGE_ROOT))
      return plan.every(file => file.before === file.after)
    },
    apply: (s) => {
      const runtime = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai'
      const plan = planPiStreaming(join(CURRENT_STAGE_ROOT, runtime), file => file === 'dist/api/openai-completions.js'
        ? s : loadImpl(runtime + '/' + file, CURRENT_STAGE_ROOT))
      for (const file of plan) if (file.file !== 'dist/api/openai-completions.js') IMPL_state[runtime + '/' + file.file] = file.after
      return plan.find(file => file.file === 'dist/api/openai-completions.js').after
    },
  },

  'image-request-preview-P1': {
    file: PREVIEW_LOCAL,
    additionalFiles: [PREVIEW_PI, PREVIEW_DEEPSEEK],
    scope: 'engine',
    check: (s) => planRequestPreview(file => file === PREVIEW_LOCAL
      ? s : loadImpl(file, CURRENT_STAGE_ROOT)).every(file => file.before === file.after),
    apply: (s) => {
      const plan = planRequestPreview(file => file === PREVIEW_LOCAL
        ? s : loadImpl(file, CURRENT_STAGE_ROOT))
      for (const file of plan) if (file.file !== PREVIEW_LOCAL) IMPL_state[file.file] = file.after
      return plan.find(file => file.file === PREVIEW_LOCAL).after
    },
  },

  'image-expiry-E1': {
    file: PREVIEW_LOCAL,
    additionalFiles: [PREVIEW_PI, PREVIEW_DEEPSEEK],
    scope: 'engine',
    check: (s) => planImageExpiry(file => file === PREVIEW_LOCAL
      ? s : loadImpl(file, CURRENT_STAGE_ROOT)).every(file => file.before === file.after),
    apply: (s) => {
      const plan = planImageExpiry(file => file === PREVIEW_LOCAL
        ? s : loadImpl(file, CURRENT_STAGE_ROOT))
      for (const file of plan) if (file.file !== PREVIEW_LOCAL) IMPL_state[file.file] = file.after
      return plan.find(file => file.file === PREVIEW_LOCAL).after
    },
  },

  'image-history-batch-offload-I1': {
    file: IMAGE_HISTORY_CORE,
    scope: 'engine',
    check: (s) => planImageHistory(file => file === IMAGE_HISTORY_CORE
      ? s : loadImpl(file, CURRENT_STAGE_ROOT)).every(file => file.before === file.after),
    apply: (s) => {
      const plan = planImageHistory(file => file === IMAGE_HISTORY_CORE
        ? s : loadImpl(file, CURRENT_STAGE_ROOT))
      for (const file of plan) if (file.file !== IMAGE_HISTORY_CORE) IMPL_state[file.file] = file.after
      return plan.find(file => file.file === IMAGE_HISTORY_CORE).after
    },
  },

  'sealed-reasoning-1304': {
    file: REASONING_FILES[0],
    additionalFiles: REASONING_FILES.slice(1),
    scope: 'engine',
    check: (s) => planReasoning(file => file === REASONING_FILES[0] ? s : loadImpl(file, CURRENT_STAGE_ROOT))
      .every(file => file.before === file.after),
    apply: (s) => {
      const plan = planReasoning(file => file === REASONING_FILES[0] ? s : loadImpl(file, CURRENT_STAGE_ROOT))
      for (const file of plan) if (file.file !== REASONING_FILES[0]) IMPL_state[file.file] = file.after
      return plan[0].after
    },
  },

  'mimo-thinking-toggle-056': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js',
    additionalFiles: [MIMO_PI_FILE],
    scope: 'engine',
    check: (s) => {
      const plan = planMimoThinking(target => target === 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js'
        ? s : loadImpl(target, CURRENT_STAGE_ROOT))
      return plan.every(file => file.before === file.after)
    },
    apply: (s) => {
      const target = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js'
      const plan = planMimoThinking(file => file === target ? s : loadImpl(file, CURRENT_STAGE_ROOT))
      for (const file of plan) if (file.file !== target) IMPL_state[file.file] = file.after
      return plan.find(file => file.file === target).after
    },
  },

  // Host and child must share the same Android native startup allowlist. A1 never changes policy.
  'ptc-android-native-A1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/index.js',
    additionalFiles: ['usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js'],
    scope: 'engine',
    check: (s) => {
      if (!s.includes(PTC_ENV_MARKER) || !s.includes(PTC_LAUNCH_MARKER)) return false
      const child = loadImpl('usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js', CURRENT_STAGE_ROOT)
      if (!child.includes(PTC_ENV_MARKER)) return false
      assertChildClearing(child)
      return patchRuntimeIndex(patchEnvironment(s)) === s && patchEnvironment(child) === child
    },
    apply: (s) => {
      const runtime = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node'
      const plan = planPatch(join(CURRENT_STAGE_ROOT, runtime), false, name => loadImpl(runtime + '/' + name, CURRENT_STAGE_ROOT))
      const host = plan.find(file => file.name === 'lib/index.js')
      if (host.before !== s) throw new Error('PTC runtime host/cache differs; discard this stage')
      // Plan verifies version, both original files and unchanged policy before caching any output.
      for (const file of plan) if (file.name !== 'lib/index.js') IMPL_state[runtime + '/' + file.name] = file.after
      return host.after
    },
  },

  // ── marketplace B：安装 runner execPath 安全化（apk#83/#89 bad ELF magic）──
  'market-B': {
    file: 'dshmarketplace-plugin/lib/index.js',
    check: (s) => s.includes('execPath:(process.env.TERMUX__PREFIX||"/data/data/com.dsharnessmobile.shell/files/usr")+"/bin/node"'),
    apply: (s) => {
      const OLD = 'execPath:process.execPath,cliPath:process.argv[1]'
      const NEW = 'execPath:(process.env.TERMUX__PREFIX||"/data/data/com.dsharnessmobile.shell/files/usr")+"/bin/node",cliPath:process.argv[1]'
      if (s.includes(OLD)) return replaceOnce(s, OLD, NEW)
      if (s.includes(NEW)) return s
      throw new Error('execPath 锚点未命中且安全化形态不在场——T() 实现可能已变，请人工核对')
    },
  },

  // ── marketplace C（不可安装条目置灰）已于 0.1.7 退役 ──────────────────────────
  // 上游 0.1.7 服务端新增 installCheck:"passed" 过滤：search 端点与 dshmarketplace_search 工具
  // 都只返回安装校验通过的条目，客户端因此拿不到 installable:false 的行，置灰已无对象。
  // 实测（2026-09-26，api/v1/plugins 分页 1200 条）：installCheck===passed 800 条中
  //   installable===false = 0、install 为空 = 0；未通过的 400 条里 installable===false = 85。
  // 退役记录见 registry.json 的 retired 段与 vendor PATCHES.md。

  // ── marketplace D-server：搜索响应 compat 富化 + 移动端过滤（含 COMPAT_MAP 幂等刷新）──
  // apk issue #507：「仅移动端可用」名实不符。旧实现把过滤状态编码进搜索词（q 以 "mobile: " 开头），
  // 且过滤判据是 compat !== "desktop" —— 而 compat 的默认值是白名单未命中的 "unknown"
  // （compat-map.json 仅 23 条，目录 4000+ 条）⇒ 勾选实际只剔除 7 个已知桌面独占插件，
  // 标着「原生?」「未验证」的条目照样显示。两条一起改：
  //   ① 过滤状态改用**独立查询参数 mobile=1**，不再与 q 共用一份状态（手动输入 mobile: 也不再被吞）；
  //   ② 勾选时只放行 compat === "ok"（白名单里明确验证过移动端可用的），不再默认放行 unknown。
  // 语义变了，marker 随之升级：check() 必须同时认「新参数 + 新判据」，否则已修补的旧形态
  // （热推树/上次构建的 vendor）会被误判为「已应用」而保留旧行为——issue #507 正是这样活到发布版的。
  'market-D-server': {
    file: 'dshmarketplace-plugin/lib/index.js',
    // marker 必须能区分「新形态」与「#507 第一版（原地改 results，会把缓存删短）」——
    // 只认 D_MOBILE_MARKER 时两者都通过，实测把原地改的版本判成「已应用」而跳过修复。
    check: (s) => s.includes('function Wc(') && s.includes('_c={..._c,results:') && s.includes(D_MOBILE_MARKER),
    apply: (s) => {
      const MAP = JSON.stringify(compat.compatMap)
      const NOTE = JSON.stringify(compat.compatNote)
      const D_SRV = `function Wc(t){let _=${MAP},e=String(t.fullName??"").split("#").pop().split("/").pop().toLowerCase(),f=_?.[e]??"unknown",n=${NOTE}[f];return{...t,compat:f,compatNote:n}}`
      if (!s.includes('function Wc(')) {
        // 0.1.7 重新 minify：apply 函数名与搜索端点标识符都变了（qt 绑定仍在，handler 内是 c/（l,200,p(a))）。
        // 插入锚点用 apply 函数声明，缺失时回落到 export-name 绑定；两者都失配则明确报错（check 会拒打包）。
        const INSERT_BEFORE = s.includes('function Dt(t){') ? 'function Dt(t){' : (s.includes('var qt=') ? 'var qt=' : null)
        if (INSERT_BEFORE === null) throw new Error('D 插入锚点未命中——apply 函数与 export 绑定都不在场，请人工核对')
        s = replaceOnce(s, INSERT_BEFORE, D_SRV + INSERT_BEFORE)
      }
      // 幂等 + map 强制同步（别名增补等数据更新直接反映到已修补文件）
      const mapRe = /let _=\{.*?\},e=String\(t\.fullName/
      if (!mapRe.test(s)) throw new Error('D map 锚点未命中——请人工核对')
      s = replaceOnceRe(s, mapRe, `let _=${MAP},e=String(t.fullName`, 'market-D map 锚点')
      // 搜索 handler：上游原形、旧 D 形态（mobile: 前缀）、新形态三者都收敛到同一段实现。
      // 0.1.7 的服务端 handler 上游新增了 installCheck:"passed"，锚点按该字节写。
      const HANDLER_TAIL = ',category:s.searchParams.get("category")??void 0,limit:s.searchParams.get("limit")??60,installCheck:"passed"});'
      const OLD_UPSTREAM = `let a=await c({q:s.searchParams.get("q")??void 0${HANDLER_TAIL}l(e,200,p(a))`
      const OLD_PATCHED = `let _q=s.searchParams.get("q")??void 0,_m=String(_q??"").startsWith("mobile:");if(_m)_q=String(_q).slice(7).trim()||void 0;let a=await c({q:_q${HANDLER_TAIL}a.results=(a.results??[]).map(x=>Wc(x));if(_m)a.results=a.results.filter(x=>x.compat!=="desktop");l(e,200,p(a))`
      // 中间代（#507 第一版）：判据已改 ok-only，但仍**原地写 a.results**。
      const OLD_MUTATING = `let _m=s.searchParams.get("mobile")==="1",a=await c({q:s.searchParams.get("q")??void 0${HANDLER_TAIL}a.results=(a.results??[]).map(x=>Wc(x));if(_m)a.results=a.results.filter(x=>x.compat==="ok");${D_MOBILE_MARKER}l(e,200,p(a))`
      // **不得原地改 results**：c() 有进程内缓存（同 URL 返回同一个对象，见 production 的 k.set(n,{data:o})），
      // 原地 filter 会把缓存里的未过滤列表一并删短。实测：勾选后 9 条，再取消勾选仍然是 9 条
      // （原始 60 条回不来）——用户会以为「取消勾选没反应」。故一律展开成新对象再过滤。
      const NEW = `let _m=s.searchParams.get("mobile")==="1",_c=await c({q:s.searchParams.get("q")??void 0${HANDLER_TAIL}_c={..._c,results:(_c.results??[]).map(x=>Wc(x))};if(_m)_c.results=_c.results.filter(x=>x.compat==="ok");${D_MOBILE_MARKER}l(e,200,p(_c))`
      if (s.includes(NEW)) return s
      if (s.includes(OLD_MUTATING)) s = replaceOnce(s, OLD_MUTATING, NEW)
      else if (s.includes(OLD_PATCHED)) s = replaceOnce(s, OLD_PATCHED, NEW)
      else if (s.includes(OLD_UPSTREAM)) s = replaceOnce(s, OLD_UPSTREAM, NEW)
      else {
        const i = s.indexOf('searchParams.get("q")')
        throw new Error('D 搜索端点锚点未命中——上游 handler 可能已变：' + (i >= 0 ? s.slice(i, i + 160) : '（找不到 q 参数段）'))
      }
      if (!s.includes('function Wc(') || !s.includes('compat==="ok"') || !s.includes(D_MOBILE_MARKER)) {
        throw new Error('D-server 复核失败——不写回')
      }
      return s
    },
  },

  // ── marketplace D-client：兼容徽章 + 仅移动端复选框 ──
  // ── market-route-auth-U2：商城 exact 路由不绕过 /api 信任栅栏（apk #222 衍生审计）──
  // vendor 的 search/install 都以 exact 路由注册在 /api/dshmarketplace/*；在 webserver 的 exact-first
  // 分派下同样不经过 client-connection 的 /api prefix。商城安装会改 profile，故两个端点一律要求
  // connection 的 Host/Origin/browser-session 栅栏；缺 connection 也必须 401，不得乐观放行。
  'market-route-auth-U2': {
    file: 'dshmarketplace-plugin/lib/index.js',
    check: (s) => s.includes('dsh-mobile marketplace route auth (U2)') && s.includes('dsh-mobile marketplace no-store (U2)') && s.includes('dshMobileMarketplaceRouteAuthorized=(n,e,peer)=>'),
    apply: (s) => {
      const AUTH_OLD = 'let dshMobileMarketplaceRouteAuthorized=(n,e)=>{/* dsh-mobile marketplace route auth (U2) */let r=401;try{let s=t.get?.("connection");typeof s?.requestRejection==="function"&&(r=s.requestRejection(n))}catch{}if(r===void 0)return!0;e.writeHead(r===403?403:401);e.end();return!1};'
      const AUTH_PREVIOUS = `let dshMobileMarketplaceRouteAuthorized=(n,e)=>{/* dsh-mobile marketplace route auth (U2); dsh-mobile marketplace no-store (U2) */let r=401;try{let s=t.get?.("connection");typeof s?.requestRejection==="function"&&(r=s.requestRejection(n))}catch{}if(r===void 0)return!0;if(r===403){e.writeHead(403,{"cache-control":"no-store"});e.end()}else{e.writeHead(401,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});e.end('{"ok":false,"error":"unauthorized"}')}return!1};`
      // Required 0.3 routes already carry the authenticated Peer. Never authorize from body/header data.
      const withPeer = replaceOnce(AUTH_PREVIOUS, '(n,e)=>{', '(n,e,peer)=>{', 'market-route-auth-U2: peer argument')
      const AUTH_NEW = replaceOnce(withPeer, 'let r=401;try', 'let r=401;if(peer!==void 0){if(peer?.principal?.kind==="owner"&&peer.signal?.aborted===false)return!0;r=403}else try', 'market-route-auth-U2: owner check')
      if (s.includes(AUTH_NEW)) return s
      const guard = 'handler:async(n,e)=>{if(!dshMobileMarketplaceRouteAuthorized(n,e))return;'
      const peerGuard = 'handler:async(n,e,peer)=>{if(!dshMobileMarketplaceRouteAuthorized(n,e,peer))return;'
      if (s.includes(AUTH_OLD) || s.includes(AUTH_PREVIOUS)) {
        if (s.split(guard).length !== 3) throw new Error('market-route-auth: expected both guarded routes')
        return replaceOnce(s, s.includes(AUTH_OLD) ? AUTH_OLD : AUTH_PREVIOUS, AUTH_NEW).replaceAll(guard, peerGuard)
      }
      // 0.1.7 标识符重命名：A()->I()、Q->et、V->rt、b()->N。锚点按新字节写死，
      // 并保留 0.1.5 旧形态作为兜底（两个版本都能重锚，便于回退排障）。
      const SEARCH_OLD = s.includes('let r=I();r&&t.skills.register(r),t.webServer.register({kind:"exact",path:et,handler:async(n,e)=>{')
        ? 'let r=I();r&&t.skills.register(r),t.webServer.register({kind:"exact",path:et,handler:async(n,e)=>{'
        : 'let r=A();r&&t.skills.register(r),t.webServer.register({kind:"exact",path:Q,handler:async(n,e)=>{'
      // SEARCH_NEW 做两件事，缺一即半成品（此前只做第 1 件，导致 search 路由实际无鉴权）：
      //   1) 在 skills 注册与 webServer 注册之间插入 AUTH_NEW 定义（原来是逗号，改成 ";" + 定义）；
      //   2) 把 guard 调用插进 search handler 体的开头。
      // 用纯字符串替换而非正则：path 值是标识符、其后紧跟 ",handler:"，正则容易失配（实测踩到）。
      const SEARCH_SEP = ',t.webServer.register({kind:"exact",path:'
      if (!SEARCH_OLD.includes(SEARCH_SEP)) throw new Error('market-route-auth 锚点未命中：search 注册段分隔形态已变')
      const HANDLER_OPEN = ',handler:async(n,e)=>{'
      if (!SEARCH_OLD.includes(HANDLER_OPEN)) throw new Error('market-route-auth 锚点未命中：search handler 开头形态已变')
      const SEARCH_NEW = replaceOnce(
        replaceOnce(SEARCH_OLD, SEARCH_SEP, ';' + AUTH_NEW + 't.webServer.register({kind:"exact",path:'),
        HANDLER_OPEN, ',' + peerGuard)
      const INSTALL_OLD = s.includes('t.webServer.register({kind:"exact",path:rt,handler:N({install:n=>f(n,T()),onInstalled:h})})')
        ? 't.webServer.register({kind:"exact",path:rt,handler:N({install:n=>f(n,T()),onInstalled:h})})'
        : 't.webServer.register({kind:"exact",path:V,handler:b({install:n=>p(n,T()),onInstalled:f})})'
      const INSTALL_NEW = s.includes('path:rt,handler:N(')
        ? 't.webServer.register({kind:"exact",path:rt,' + peerGuard + 'return N({install:s=>f(s,T()),onInstalled:h})(n,e)}})'
        : 't.webServer.register({kind:"exact",path:V,' + peerGuard + 'return b({install:s=>p(s,T()),onInstalled:f})(n,e)}})'
      if (!s.includes(SEARCH_OLD)) throw new Error('market-route-auth 锚点未命中：search route 起点已变')
      if (!s.includes(INSTALL_OLD)) throw new Error('market-route-auth 锚点未命中：install route 已变')
      s = replaceOnce(
        replaceOnce(s, SEARCH_OLD, SEARCH_NEW, 'market-route-auth search'),
        INSTALL_OLD, INSTALL_NEW, 'market-route-auth install',
      )
      if (!s.includes('dsh-mobile marketplace route auth (U2)')) throw new Error('market-route-auth 复核失败——不写回')
      return s
    },
  },

  // apk issue #507 的客户端侧：过滤状态必须与搜索词解耦。
  // 旧实现把「仅移动端可用」编码进搜索词（勾选后搜索框里真的出现 "mobile: " 前缀，用户可见），
  // 于是 ① 用户输入以 mobile: 开头的关键字会被服务端当过滤标记吞掉；② 清空搜索框再勾选得到
  // 只有前缀没有关键字的怪状态。现在过滤状态是独立的 React state（_mo/_setMo），
  // 只以 mobile=1 查询参数下发；搜索框永远只显示用户真正的关键字。
  // 空列表也要说清原因：勾选后若「ok」条目为零，提示「其余插件尚未验证移动端兼容性」，
  // 而不是复用 upsteam 的「换个能力试试」——那句话会让用户以为是自己搜错了。
  'market-D-client': {
    file: 'dshmarketplace-plugin/lib/client.js',
    check: (s) => s.includes('dshm-compat') && s.includes('mobile=1') && s.includes('mobileEmpty'),
    apply: (s) => {
      const HELPERS = `function Uq(e){return e==="ok"?"#2f9e68":e==="desktop"?"#b96a2a":e==="native"?"#8a5fc0":"#8a8f98"}function Uw(e){return e==="ok"?"移动可用":e==="desktop"?"仅桌面":e==="native"?"原生?":"未验证"}`
      const HELPERS_ANCHOR = 'var B=Object.create;var h=Object.defineProperty;'
      const BADGE_OLD = 'i?s.default.createElement("span",{className:"dshm-risk"},e.riskFlags.join(" \\xB7 ")):null,s.default.createElement("a",{href:e.url,target:"_blank",rel:"noopener"},r("details"))'
      const BADGE_NEW = 'i?s.default.createElement("span",{className:"dshm-risk"},e.riskFlags.join(" \\xB7 ")):null,s.default.createElement("span",{className:"dshm-compat",style:{margin:"0 0 0 6px",fontSize:11,padding:"0 6px",borderRadius:4,color:"#fff",background:Uq(e.compat)}},Uw(e.compat)),s.default.createElement("a",{href:e.url,target:"_blank",rel:"noopener"},r("details"))'
      // 请求面：把过滤状态作为**独立参数**下发，q 只装关键字。
      const FETCH_OLD = 'fetch(`${J}?limit=60${e?`&q=${encodeURIComponent(e)}`:""}`)'
      const FETCH_NEW = 'fetch(`${J}?limit=60${e?`&q=${encodeURIComponent(e)}`:""}${o?"&mobile=1":""}`)'
      const DEPS_OLD = '}),()=>{a=!0}},[e]),t}'
      const DEPS_NEW = '}),()=>{a=!0}},[e,o]),t}'
      const K_OLD = '{status:l,results:c}=K(i)'
      const K_NEW = '{status:l,results:c}=K(i,mo)'
      // K 是取数 hook，过滤开关是它的第二个入参（要进 useEffect 依赖数组，否则勾选后不重取）。
      const KSIG_OLD = 'function K(e){let[t,r]=s.default.useState({status:"idle",results:[]});'
      const KSIG_NEW = 'function K(e,o){let[t,r]=s.default.useState({status:"idle",results:[]});'
      // 状态：搜索词 n 与过滤开关 mo 从此各占一份 state。
      const STATE_OLD = 'let a=U(t),[n,m]=s.default.useState(r),i=V(n)'
      const STATE_NEW = 'let a=U(t),[n,m]=s.default.useState(r),[mo,_setMo]=s.default.useState(!1),i=V(n)'
      // 过滤控件：勾选状态来自 mo，不再从搜索词前缀反解（搜索框也不再被写入前缀）。
      const FILTER_OLD = 'onChange:o=>m(o.target.value)}),l==="loading"'
      const FILTER_NEW = 'onChange:o=>m(o.target.value)}),s.default.createElement("label",{style:{marginLeft:10,display:"inline-flex",alignItems:"center",gap:4,fontSize:13}},s.default.createElement("input",{type:"checkbox",checked:mo,onChange:o=>_setMo(o.target.checked)}),"仅移动端可用"),l==="loading"'
      // 空态文案：勾选过滤且结果为空时说明是「未验证」而不是「没搜到」。
      const EMPTY_OLD = 'l==="ready"&&z.length===0?s.default.createElement("p",{className:"dshm-state"},e("empty")):null'
      const EMPTY_NEW = 'l==="ready"&&z.length===0?s.default.createElement("p",{className:"dshm-state"},e(mo?"mobileEmpty":"empty")):null'
      // 文案：中英文各补一条（中文用 \\u 转义保持产物 ASCII 安全，用现成解码器写回明文）。
      const EN_OLD = 'empty:"Nothing matched.'
      const ZH_OLD = 'empty:"\\u6CA1\\u6709'

      // 旧 D 形态（把过滤编码进搜索词）先退回上游形态——已热推过的树、上次构建留下的树
      // 都要能收敛到新形态，否则 check() 判「未应用」而 apply() 锚点又只认上游字节，会卡死。
      // 注意：LEGACY 段 = 上游尾巴 + label 段；还原时只能留下上游尾巴，多写一份 FILTER_OLD
      // 会把 onChange 重复成两遍（实测踩到：产物 15438 vs 15406 字节）。
      const FILTER_TAIL = 'onChange:o=>m(o.target.value)}),l==="loading"'
      const LEGACY_FILTER = 'onChange:o=>m(o.target.value)}),s.default.createElement("label",{style:{marginLeft:10,display:"inline-flex",alignItems:"center",gap:4,fontSize:13}},s.default.createElement("input",{type:"checkbox",checked:/^mobile:/.test(n),onChange:o=>{let v=(n||"").replace(/^mobile:\\s*/,"");m(o.target.checked?"mobile: "+v:v)}}),"仅移动端可用"),l==="loading"'
      if (s.includes(LEGACY_FILTER)) s = replaceOnce(s, LEGACY_FILTER, FILTER_TAIL)

      if (!s.includes('function Uq(')) {
        if (!s.includes(HELPERS_ANCHOR)) throw new Error('D 助手锚点未命中——请人工核对')
        s = replaceOnce(s, HELPERS_ANCHOR, HELPERS + HELPERS_ANCHOR)
      }
      // 每个替换都按「新形态已在 = 跳过；否则旧形态必须在场」收敛，逐条可重入。
      const STEPS = [
        ['徽章', BADGE_OLD, BADGE_NEW],
        ['搜索框', FILTER_OLD, FILTER_NEW],
        ['请求', FETCH_OLD, FETCH_NEW],
        ['依赖数组', DEPS_OLD, DEPS_NEW],
        ['取数 hook 签名', KSIG_OLD, KSIG_NEW],
        ['Hook 调用', K_OLD, K_NEW],
        ['状态声明', STATE_OLD, STATE_NEW],
        ['空态', EMPTY_OLD, EMPTY_NEW],
      ]
      for (const [label, oldText, newText] of STEPS) {
        if (s.includes(newText)) continue
        if (!s.includes(oldText)) {
          const j = s.indexOf('dshm-search"')
          throw new Error('D 客户端锚点未命中（' + label + '）——上游客户端字节可能已变：' + (j >= 0 ? s.slice(j, j + 120) : '（找不到 dshm-search 段）'))
        }
        s = replaceOnce(s, oldText, newText)
      }
      // 文案注入：EN 与 ZH 各一条，紧跟 upstream 的 empty 键（保持同一对象内、逗号分隔）。
      if (!s.includes('mobileEmpty:')) {
        const enIdx = s.indexOf(EN_OLD)
        const enEnd = s.indexOf(',loading:', enIdx)
        if (enIdx < 0 || enEnd < 0) throw new Error('D 英文字案锚点未命中——请人工核对 empty 键')
        s = s.slice(0, enEnd) + ',mobileEmpty:' + jsAsciiString(EN_MOBILE_EMPTY) + s.slice(enEnd)
        const zhIdx = s.indexOf(ZH_OLD)
        const zhEnd = s.indexOf(',loading:', zhIdx)
        if (zhIdx < 0 || zhEnd < 0) throw new Error('D 中文字案锚点未命中——请人工核对 empty 键')
        s = s.slice(0, zhEnd) + ',mobileEmpty:' + jsAsciiString(ZH_MOBILE_EMPTY) + s.slice(zhEnd)
      }
      if (!s.includes('dshm-compat') || !s.includes('仅移动端可用') || !s.includes('mobile=1') || !s.includes('mobileEmpty')) {
        throw new Error('D-client 复核失败——不写回')
      }
      // 新增文案必须与 upstream 相邻字案的形态一致：源码里是 \uXXXX 转义，不是裸中文。
      // 上游 0.1.7 的 client bundle 本身就是纯 ASCII（全量扫描 0 个非 ASCII 字节），
      // 旧 D 补丁的「仅移动端可用」等中文是既有例外；新文案不再扩大这个面。
      // 校验方式：把注入的字面量解回来，必须等于原文；且源码侧不得出现裸中文。
      for (const [label, text] of [['EN', EN_MOBILE_EMPTY], ['ZH', ZH_MOBILE_EMPTY]]) {
        const lit = jsAsciiString(text)
        if (!s.includes(',mobileEmpty:' + lit)) throw new Error('D-client 复核失败——' + label + ' mobileEmpty 字面量未按转义形态写入')
        if ([...lit].some((ch) => ch.codePointAt(0) > 0x7e)) throw new Error('D-client 复核失败——' + label + ' 字面量含裸非 ASCII 字符')
        // 转义必须能被 JS 正确解码：逐字符核对，防双重转义（\\uXXXX 会被显示成字面量）。
        if (JSON.parse(lit) !== text) throw new Error('D-client 复核失败——' + label + ' 转义解码不一致（疑似双重转义）')
      }
      return s
    },
  },

  // ── terminal-shell-candidates-T1：Android 上系统 cmd 被当成 shell 候选 ──
  // 默认候选表是桌面口径（含 Windows 的 cmd）；Android 上 cmd 解析到 /system/bin/cmd，
  // 选中必然退出（No service specified）。只在 Windows 保留 cmd.exe。
  'terminal-shell-candidates-T1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-terminal-controller/lib/index.js',
    scope: 'engine',
    check: hasTerminalShellCandidates,
    apply: patchTerminalShellCandidates,
  },
  // ── zsh-fpath-A1：内置 zsh 开屏三行 function definition file not found ──
  // 该快照的 zsh 编译期 fpath 指向 /data/data/com.termux/...（本应用不存在），
  // 而函数在 <prefix>/share/zsh/functions。补 fpath + 给注册加守卫。
  'zsh-fpath-A1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-subprocess-local/lib/index.js',
    scope: 'engine',
    check: hasZshFpath,
    apply: patchZshFpath,
  },

  // ── marketplace E：按仓库折叠（一行一仓，展开列子包）──
  // 0.15.0 用户指定做法：市场列表里同一 monorepo 的子包共用仓库 star，连排时
  // 「作者全一样、star 全一样」看起来像数据错误。改为一行一仓库（仓库名/作者/star），
  // 展开后才列出该仓库的子包；只有一个包的仓库不折叠，直接显示原插件行（保留安装入口）。
  'market-E-collapse': {
    file: 'dshmarketplace-plugin/lib/client.js',
    check: (s) => s.includes('kidOpen'),
    apply: (s) => {
      const identTags = ['Y', 'R', 's.default.Fragment']
      const el = (tag, props, ...kids) =>
        's.default.createElement(' + (identTags.includes(tag) ? tag : JSON.stringify(tag)) + ',' + props +
        kids.map((k) => ',' + k).join('') + ')'

      const GROUP_OLD = 'z=s.default.useMemo(()=>I(c,""),[c]);'
      const GROUP_NEW = 'z=s.default.useMemo(()=>{let acc=new Map();for(let it of I(c,"")){let r=String(it.fullName||"").split("#")[0];let hit=acc.get(r);if(hit){hit.__children.push(it)}else{let parts=r.split("/");acc.set(r,Object.assign({},it,{name:parts[1]||parts[0],owner:parts[0],__repo:r,__children:[it]}))}}return Array.from(acc.values())},[c]);'
      const STATE_OLD = '[b,x]=s.default.useState(null),z='
      const STATE_NEW = '[b,x]=s.default.useState(null),[kidOpen,setKidOpen]=s.default.useState({}),z='
      const LIST_OLD = 's.default.createElement("ul",{className:"dshm-list"},z.map(o=>s.default.createElement(s.default.Fragment,{key:o.fullName},s.default.createElement(Y,{plugin:o,locale:a,t:e,status:E[o.fullName],onInstall:H}),S[o.fullName]?s.default.createElement(R,{error:S[o.fullName],t:e}):null))),'

      const head = el('div', '{className:"dshm-row-head"}',
        el('span', '{className:"dshm-name"}', 'o.name'),
        el('span', '{className:"dshm-owner"}', 'o.owner'),
        el('span', '{className:"dshm-stars"}', '"\\u2605 ",Number(o.stars??0).toLocaleString()'))
      const toggle = el('button',
        '{type:"button",className:"dshm-kids-toggle","aria-expanded":kidOpen[o.__repo]?"true":"false",' +
        'onClick:()=>setKidOpen(v=>Object.assign({},v,{[o.__repo]:!v[o.__repo]}))}',
        '(kidOpen[o.__repo]?"\\u6536\\u8D77 ":"\\u5C55\\u5F00 ")+o.__children.length+" \\u4E2A\\u5B50\\u5305"')
      const kids = 'kidOpen[o.__repo]?' + el('ul', '{className:"dshm-kids"}',
        'o.__children.map(ch=>' + el('s.default.Fragment', '{key:ch.fullName}',
          el('Y', '{plugin:ch,locale:a,t:e,status:E[ch.fullName],onInstall:H}'),
          'S[ch.fullName]?' + el('R', '{error:S[ch.fullName],t:e}') + ':null') + ')') + ':null'
      const repoLi = el('li', '{className:"dshm-row dshm-repo"}',
        el('div', '{className:"dshm-row-main"}', head,
          el('p', '{className:"dshm-summary"}', 'k(o,a)'),
          'o.__children.length>1?' + toggle + ':null',
          kids))
      const rowExpr = 'o.__children.length===1?' +
        el('Y', '{plugin:o.__children[0],locale:a,t:e,status:E[o.__children[0].fullName],onInstall:H}') +
        ':' + repoLi
      const LIST_NEW = el('ul', '{className:"dshm-list"}', 'z.map(o=>' + rowExpr + ')') + ','

      if (LIST_NEW.split('(').length !== LIST_NEW.split(')').length) {
        throw new Error('E 渲染表达式括号不平衡——拒绝写回')
      }
      for (const [old, name] of [[GROUP_OLD, '归并'], [STATE_OLD, '状态'], [LIST_OLD, '列表']]) {
        if (!s.includes(old)) throw new Error('market-E ' + name + '锚点未命中——上游客户端包已变，请人工核对')
      }
      s = replaceOnce(
        replaceOnce(
          replaceOnce(s, GROUP_OLD, GROUP_NEW, 'market-F 归并'),
          STATE_OLD, STATE_NEW, 'market-F 状态声明',
        ),
        LIST_OLD, LIST_NEW, 'market-F 列表',
      )
      if (!s.includes('kidOpen') || !s.includes('dshm-repo')) throw new Error('market-E 复核失败——不写回')
      return s
    },
  },

  // ── marketplace F：分页（96 条/页 + 上下分页条 + 页码跳转）──
  // 用户定例（0.15.0）：与上游一致，96 条一页；分页条显示
  // 「1 … 当前页前后 … 末页」，列表上下各一条，并支持输入页码直接跳转。
  // 服务端 /api/v1/plugins 单次最多 96 条（实测 limit=200/500/1000 都只回 96），
  // 因此超过 96 条必须靠 page 翻页；marketplace 路由此前只转发 limit，这里补 page。
  'market-F-pages': {
    file: 'dshmarketplace-plugin/lib/index.js',
    check: (s) => s.includes('searchParams.get("page")'),
    apply: (s) => {
      // 上游在 #507 之后把移动过滤改成 mobile=1 分支，参数组装收敛成 _c=await c({...})。
      const OLD = 'limit:s.searchParams.get("limit")??60,installCheck:"passed"});'
      const NEW = 'limit:s.searchParams.get("limit")??96,page:s.searchParams.get("page")??void 0,installCheck:"passed"});'
      if (!s.includes(OLD)) throw new Error('market-F 宿主锚点未命中——搜索端点参数组装已变')
      s = replaceOnce(s, OLD, NEW)
      if (!s.includes('searchParams.get("page")')) throw new Error('market-F 宿主复核失败——不写回')
      return s
    },
  },

  // 客户端侧：分页条组件 + 取数改为按页 + 上下各插一条分页条。
  'market-F-client': {
    file: 'dshmarketplace-plugin/lib/client.js',
    check: (s) => s.includes('dshm-pager'),
    apply: (s) => {
      const PAGER = `var PG_LAST={t:0,k:""};function PG({page:pg,total:tt,onJump:j}){let n=Math.max(1,Math.ceil(Number(tt||0)/96));if(n<=1)return null;let s0=Math.max(1,pg-1),e0=Math.min(n,pg+1),win=[];for(let i=s0;i<=e0;i++)win.push(i);let b=(k,label,cur)=>s.default.createElement("button",{key:"p"+k,type:"button",className:"dshm-page-btn"+(cur?" dshm-page-cur":""),"aria-current":cur?"page":void 0,onClick:()=>j(k)},label);let gap=(side)=>s.default.createElement("span",{key:side,className:"dshm-page-gap",role:"presentation",onClick:(ev)=>{ev.preventDefault();ev.stopPropagation();let now=Date.now(),key=side+":"+pg;if(PG_LAST.k===key&&now-PG_LAST.t<400){PG_LAST.t=0;PG_LAST.k="";j(side==="g1"?Math.max(1,pg-1):Math.min(n,pg+1))}else{PG_LAST.t=now;PG_LAST.k=key}}},"\\u2026");let kids=[b(1,"1",pg===1)];if(s0>2)kids.push(gap("g1"));win.forEach(i=>{if(i!==1&&i!==n)kids.push(b(i,String(i),pg===i))});if(e0<n-1)kids.push(gap("g2"));if(n>1)kids.push(b(n,String(n),pg===n));return s.default.createElement("div",{className:"dshm-pager"},kids,s.default.createElement("input",{className:"dshm-page-input",type:"number",min:1,max:n,placeholder:"\\u9875\\u7801","aria-label":"\\u9875\\u7801",onKeyDown:(ev)=>{if(ev.key!=="Enter")return;let v=parseInt(ev.currentTarget.value,10);if(!isNaN(v))j(Math.min(n,Math.max(1,v)))}}))}`
      const FETCH_OLD = 'function K(e,o){let[t,r]=s.default.useState({status:"idle",results:[]});return s.default.useEffect(()=>{let a=!1;return r(n=>({...n,status:"loading"})),fetch(`${J}?limit=60${e?`&q=${encodeURIComponent(e)}`:""}${o?"&mobile=1":""}`).then(n=>n.ok?n.json():Promise.reject(new Error(n.status))).then(n=>{a||r({status:"ready",results:n.results??[]})}).catch(()=>{a||r({status:"error",results:[]})}),()=>{a=!0}},[e,o]),t}'
      const FETCH_NEW = 'function K(e,o,p){let[t,r]=s.default.useState({status:"idle",results:[],total:0});return s.default.useEffect(()=>{let a=!1;return r(n=>({...n,status:"loading"})),fetch(`${J}?limit=96&page=${p}${e?`&q=${encodeURIComponent(e)}`:""}${o?"&mobile=1":""}`).then(n=>n.ok?n.json():Promise.reject(new Error(n.status))).then(n=>{a||r({status:"ready",results:n.results??[],total:Number(n.total??0)})}).catch(()=>{a||r({status:"error",results:[],total:0})}),()=>{a=!0}},[e,o,p]),t}'
      const CALL_OLD = '{status:l,results:c}=K(i,mo)'
      // pg 必须声明在 K(i,pg) 之前，否则读的是 TDZ 里的未初始化绑定
      const CALL_NEW = '[pg,setPg]=s.default.useState(1),{status:l,results:c,total:tt}=K(i,mo,pg)'
      const LIST_TAG = 's.default.createElement("ul",{className:"dshm-list"}'
      for (const [old, name] of [[FETCH_OLD, '取数 hook'], [CALL_OLD, '调用点'], [LIST_TAG, '列表']]) {
        if (!s.includes(old)) throw new Error('market-F ' + name + '锚点未命中——上游客户端包已变，请人工核对')
      }
      s = replaceOnce(s, 'function V(e,t=300){', PAGER + 'function V(e,t=300){')
      s = replaceOnce(s, FETCH_OLD, FETCH_NEW)
      s = replaceOnce(s, CALL_OLD, CALL_NEW)
      // 查询词变化时回到第 1 页
      s = replaceOnce(s, 'async function C(o){', 's.default.useEffect(()=>{setPg(1)},[i]);async function C(o){', 1)
      // 列表上下各一条分页条
      const PAGER_EL = 's.default.createElement(PG,{page:pg,total:tt,onJump:setPg}),'
      s = replaceOnce(s, LIST_TAG, PAGER_EL + LIST_TAG, 1)
      s = replaceOnce(s, ',b?s.default.createElement(ee', ',' + PAGER_EL + 'b?s.default.createElement(ee', 1)
      if (!s.includes('dshm-pager') || !s.includes('function PG(') || !s.includes('PG_LAST')) throw new Error('market-F-client 复核失败——不写回')
      return s
    },
  },

  // ── marketplace G：加载/错误/空态改到「插件显示处」──
  // 用户定例（0.15.0）：状态提示不应出现在页面顶部（搜索框与复选框之下），
  // 而应出现在列表本该出现的位置。三态统一迁进 .dshm-list 里的一条 li。
  'market-G-state': {
    file: 'dshmarketplace-plugin/lib/client.js',
    check: (s) => !s.includes('l==="loading"?s.default.createElement("p",{className:"dshm-state"}'),
    apply: (s) => {
      const STATES_OLD = ',l==="loading"?s.default.createElement("p",{className:"dshm-state"},e("loading")):null,l==="error"?s.default.createElement("p",{className:"dshm-state"},e("error")):null,l==="ready"&&z.length===0?s.default.createElement("p",{className:"dshm-state"},e(mo?"mobileEmpty":"empty")):null'
      const LIST_OLD = '{className:"dshm-list"},z.map(o=>'
      const LIST_NEW = '{className:"dshm-list"},(l!=="ready"||z.length===0)?s.default.createElement("li",{className:"dshm-state"},e(l==="error"?"error":l==="ready"?(mo?"mobileEmpty":"empty"):"loading")):z.map(o=>'
      if (!s.includes(STATES_OLD)) throw new Error('market-G 状态段锚点未命中——三态渲染已变')
      if (!s.includes(LIST_OLD)) throw new Error('market-G 列表锚点未命中——列表起点已变（需先应用 market-E-collapse）')
      s = replaceOnce(
        replaceOnce(s, STATES_OLD, '', 'market-G 状态段'),
        LIST_OLD, LIST_NEW, 'market-G 列表',
      )
      if (s.includes('l==="loading"?s.default.createElement("p"')) throw new Error('market-G 复核失败——顶部状态仍在')
      return s
    },
  },

  // ── marketplace K：移动端过滤改成「真集合」分页（0.15.0 用户反馈）──
  // 现象：勾上「仅移动端可用」后仍显示 48 个页码。真因：分页用的是目录接口的 total
  // （installCheck=passed 后 4544 条），而 compat 是本包用 23 条硬编码映射**本地派生**的，
  // 接口没有 compat 过滤参数（compat/compatibility/platform 实测都被忽略）——于是过滤只
  // 在「当前页 96 条里」生效，页码自然还是按 4544 算出来的 48。
  //
  // 做法：勾上过滤时不再逐页过滤，而是先建一份「移动端可用」集合——按映射表里 ok 的那些
  // 包名并发搜索（实测 15 个名字 / 并发 5 / 2.5 秒拿全 13 条），缓存 10 分钟，
  // total 直接等于集合长度 → 页码变成真实的 1 页，且 q/category 仍在集合内二次筛。
  'market-K-mobile-index': {
    file: 'dshmarketplace-plugin/lib/index.js',
    check: (s) => s.includes('MK_CACHE') && s.includes('Wc.__ok'),
    apply: (s) => {
      const W_OLD = '},e=String(t.fullName??"").split("#").pop().split("/").pop().toLowerCase()'
      const W_NEW = '},_ok=Wc.__ok||(Wc.__ok=Object.keys(_).filter(k=>_[k]==="ok")),e=String(t.fullName??"").split("#").pop().split("/").pop().toLowerCase()'
      const MK = 'var MK_CACHE={at:0,items:null};async function MK(c){let now=Date.now();if(MK_CACHE.items&&now-MK_CACHE.at<6e5)return MK_CACHE.items;'
        // Wc.__ok 是在 Wc 内部惰性初始化的：先空跑一次确保映射表就绪，再取 ok 名单。
        + 'if(!Wc.__ok)Wc({fullName:""});'
        + 'let out=[],seen=new Set(),q=(Wc.__ok??[]).slice();'
        + 'await Promise.all(Array.from({length:5},async()=>{for(;;){let name=q.shift();if(!name)return;try{let r=await c({q:name,limit:96,installCheck:"passed"});for(let x of(r.results??[])){let m=Wc(x);if(m.compat==="ok"&&!seen.has(m.fullName)){seen.add(m.fullName);out.push(m)}}}catch{}}}));'
        + 'out.sort((a,b)=>Number(b.stars??0)-Number(a.stars??0));MK_CACHE={at:Date.now(),items:out};return out}'
      const D_OLD = 'function Dt(t){'
      const FILTER_OLD = 'if(_m)_c.results=_c.results.filter(x=>x.compat==="ok");'
      // 过滤分支：整集合 + 按 page/limit 切片；q 与 category 在集合内二次筛
      const FILTER_NEW = 'if(_m){let _q2=String(s.searchParams.get("q")??"").trim().toLowerCase(),_cat2=s.searchParams.get("category")??void 0,'
        + '_pg=Math.max(1,Number(s.searchParams.get("page")??1)||1),_lim=Math.min(96,Math.max(1,Number(s.searchParams.get("limit")??96)||96)),'
        + '_idx=await MK(c);'
        + 'if(_cat2)_idx=_idx.filter(x=>x.category===_cat2);'
        + 'if(_q2)_idx=_idx.filter(x=>[x.fullName,x.name,x.summary,x.summaryZh].some(v=>String(v??"").toLowerCase().includes(_q2)));'
        + 'let _off=(_pg-1)*_lim;_c={total:_idx.length,count:Math.max(0,Math.min(_lim,_idx.length-_off)),results:_idx.slice(_off,_off+_lim)}}'
      for (const [old, name] of [[W_OLD, 'Wc 映射'], [FILTER_OLD, '移动过滤分支'], [D_OLD, '插件入口']]) {
        if (!s.includes(old)) throw new Error('market-K ' + name + '锚点未命中——上游服务端已变，请人工核对')
      }
      s = replaceOnce(s, W_OLD, W_NEW, 1)
      s = replaceOnce(s, D_OLD, MK + D_OLD, 1)
      s = replaceOnce(s, FILTER_OLD, FILTER_NEW, 1)
      if (!s.includes('MK_CACHE') || !s.includes('Wc.__ok') || !s.includes('await MK(c)')) throw new Error('market-K 复核失败——不写回')
      return s
    },
  },

  // ── marketplace L：过滤行显示真实条数（配合 K，告诉用户筛出了多少）──
  'market-L-mobile-count': {
    file: 'dshmarketplace-plugin/lib/client.js',
    check: (s) => s.includes('dshm-mobile-count'),
    apply: (s) => {
      const OLD = ',"\u4EC5\u79FB\u52A8\u7AEF\u53EF\u7528")'
      const NEW = ',"\u4EC5\u79FB\u52A8\u7AEF\u53EF\u7528",mo&&typeof tt!=="undefined"?s.default.createElement("span",{className:"dshm-mobile-count"},String(tt)+" \u6761"):null)'
      if (!s.includes(OLD)) throw new Error('market-L 锚点未命中——过滤行结构已变')
      s = replaceOnce(s, OLD, NEW, 1)
      if (!s.includes('dshm-mobile-count')) throw new Error('market-L 复核失败——不写回')
      return s
    },
  },

  // ── issue #960：自定义模型提供商表单的三个陷阱（同一张表单，三条独立判据）──

  // 高：「获取可用模型」在自定义 provider 下拉的是内置目录，不是用户填的端点。
  // 真因：discoverModels 先按 provider 短路返回内置目录，baseURL 根本没被用过。
  // 判据：给了 baseURL 就必须真的请求 {baseURL}/models；端点失败要明确报错，绝不回落内置目录。
  'custom-endpoint-discovery-960': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js',
    scope: 'engine',
    check: hasCustomEndpointDiscovery,
    apply: patchCustomEndpointDiscovery,
  },

  // 中：「添加模型」未点时提示语已在，模型目录区却一行都没有（visibleInputs = 0）。
  // 判据：初态就渲染第一行模型输入框；占位空行不得混进「获取可用模型」的采纳结果。
  'custom-first-model-row-960': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js',
    scope: 'engine',
    check: (source) => hasCustomFirstModelRow(source) && hasCustomProviderAvailability(source),
    apply: (source) => patchCustomProviderAvailability(patchCustomFirstModelRow(source)),
  },

  // 中：三个 section[aria-label="模型目录"] 重名，读屏与自动化分不清当前在编辑哪个。
  // 判据：每个目录区 label 唯一且带归属；隐藏面板移出无障碍树。
  'model-catalog-section-labels-960': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js',
    scope: 'engine',
    check: hasModelCatalogSectionLabels,
    apply: patchModelCatalogSectionLabels,
  },

  'mobile-preview-notice': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js',
    scope: 'engine',
    check: hasMobilePreviewNotice,
    apply: patchMobilePreviewNotice,
  },

  // General settings opens feedback with the account plugin's original context.
  'settings-account-feedback-entry': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-account/lib/client.js',
    scope: 'engine',
    check: hasAccountFeedbackEntry,
    apply: patchAccountFeedbackEntry,
  },

  // ── marketplace J：市场对话框改成整页（带返回条）──
  // 用户定例（0.15.0）：市场要是「完整的、可返回上级的界面」，不是浮在 UI 上的小窗。
  // 该页所在面（插件页）不在设置对话框内，DOM 里没有设置导航，跳设置分区不可行；
  // 因此把市场自己的浮层拉满整屏，并在面板里加一条「返回 + 标题」页头。
  'market-J-fullpage': {
    file: 'dshmarketplace-plugin/lib/client.js',
    check: (s) => s.includes('dshm-pagebar'),
    apply: (s) => {
      const OLD = 's.default.createElement("div",{className:"dshm-panel",onClick:l=>l.stopPropagation()},s.default.createElement(T,{t:r,localeService:t,initialQuery:m}))'
      // 返回只留上游同款「‹」箭头（不套胶囊、不带文字），标题由页头右侧承担。
      const BAR = 's.default.createElement("div",{className:"dshm-pagebar"},'
        + 's.default.createElement("button",{type:"button",className:"dshm-back","aria-label":"\\u8FD4\\u56DE",onClick:()=>e.close()},'
        + '"\\u2039"),'
        + 's.default.createElement("span",{className:"dshm-pagetitle"},r("settings.tab")))'
      const NEW = 's.default.createElement("div",{className:"dshm-panel",onClick:l=>l.stopPropagation()},'
        + BAR + ',s.default.createElement(T,{t:r,localeService:t,initialQuery:m}))'
      if (!s.includes(OLD)) throw new Error('market-J 锚点未命中——市场浮层面板结构已变')
      s = replaceOnce(s, OLD, NEW, 1)
      if (!s.includes('dshm-pagebar')) throw new Error('market-J 复核失败——不写回')
      return s
    },
  },

  // ── dsh-undo-savepoint E1-E7（0.3.8 移动端裁剪，字节级锚点）──
  'undo-E1': {    file: 'dsh-undo-savepoint/lib/client.js',
    // 移除类：**肯定式**判据——marker 在场 = 真的删过（issue #1582）。
    // 旧写法是 !s.includes(被删原文)：上游改了那段形态就恒真，补丁一次都不跑却报「已应用」。
    check: (s) => removalApplied(s, 'undo-E1'),
    apply: (s) => {
      const iAnchor = s.indexOf('className: styles.btn + " " + styles.undo,')
      const iStart = s.lastIndexOf('(0, react_jsx_runtime.jsx)("button", {', iAnchor)
      const iSnap = s.indexOf('size: 14 }), t("snapshots")]')
      // 结束锚：快照按钮内容行之后的按钮级 "}),"——即下次"stat !== null（徽章）"前的最近 "}),"。
      // 不能对 iSnap 直接 indexOf("}),")：会命中 CameraIcon 自身的 "14 }),"（历史 bug）。
      const iStat = s.indexOf('\t\t\t\t\tstat !== null', iSnap)
      const iEnd = s.lastIndexOf('}),', iStat) + 3
      if (iAnchor < 0 || iStart < 0 || iSnap < 0 || iStat < 0 || iEnd < 3) throw new Error('E1 锚点缺失')
      return s.slice(0, iStart) + REMOVAL_MARKERS['undo-E1'] + s.slice(iEnd)
    },
  },
  'undo-E2': {
    file: 'dsh-undo-savepoint/lib/client.js',
    // 移除类：肯定式（marker 在场 = 真的删过），见 lib/removal-seam.mjs 头注释。
    check: (s) => removalApplied(s, 'undo-E2'),
    apply: (s) => {
      const iStart = s.indexOf('//#region KeyBindRow (settings.general.item)')
      if (iStart < 0) throw new Error('E2 起点缺失')
      const iEnd = s.indexOf('//#endregion', iStart)
      if (iEnd < 0) throw new Error('E2 终点缺失')
      const after = s.indexOf('\n', iEnd)
      return s.slice(0, iStart) + REMOVAL_MARKERS['undo-E2'] + s.slice(after + 1)
    },
  },
  'undo-E3': {
    file: 'dsh-undo-savepoint/lib/client.js',
    // 移除类：肯定式（marker 在场 = 真的删过），见 lib/removal-seam.mjs 头注释。
    check: (s) => removalApplied(s, 'undo-E3'),
    apply: (s) => {
      const iStart = s.indexOf('// Custom shortcut settings row (General settings)')
      const iEnd = s.indexOf('}, KeyBindRow)));', iStart)
      if (iStart < 0 || iEnd < 0) throw new Error('E3 锚点缺失')
      const after = s.indexOf('\n', iEnd)
      return s.slice(0, iStart) + REMOVAL_MARKERS['undo-E3'] + s.slice(after + 1)
    },
  },
  'undo-E4': {
    file: 'dsh-undo-savepoint/lib/client.js',
    // 移除类：肯定式（marker 在场 = 真的删过），见 lib/removal-seam.mjs 头注释。
    check: (s) => removalApplied(s, 'undo-E4'),
    apply: (s) => {
      const iStart = s.indexOf('// Global keyboard shortcuts')
      const iEnd = s.indexOf('"dsh-undo-savepoint: keyboard"', iStart)
      if (iStart < 0 || iEnd < 0) throw new Error('E4 锚点缺失')
      const after = s.indexOf('\n', iEnd)
      return s.slice(0, iStart) + REMOVAL_MARKERS['undo-E4'] + s.slice(after + 1)
    },
  },
  'undo-E5': {
    file: 'dsh-undo-savepoint/lib/client.js',
    // 移除类：肯定式（marker 在场 = 真的删过），见 lib/removal-seam.mjs 头注释。
    check: (s) => removalApplied(s, 'undo-E5'),
    apply: (s) => {
      const iStart = s.indexOf('exports.KeyBindRow')
      if (iStart < 0) throw new Error('E5 锚点缺失')
      const after = s.indexOf('\n', iStart)
      return s.slice(0, iStart) + REMOVAL_MARKERS['undo-E5'] + s.slice(after + 1)
    },
  },
  'undo-E6': {
    file: 'dsh-undo-savepoint/lib/client.js',
    // 移除类：肯定式（marker 在场 = 真的删过），见 lib/removal-seam.mjs 头注释。
    check: (s) => removalApplied(s, 'undo-E6'),
    apply: (s) => {
      const anchor = '\t\t\t\t\t\t\tstat.latest ? " · " + (relativeTime(stat.latest, t) || "") : ""'
      const a = s.indexOf(anchor)
      if (a < 0) throw new Error('E6 锚点缺失')
      const lineStart = s.lastIndexOf('\n', a)
      const lineEnd = s.indexOf('\n', a)
      return s.slice(0, lineStart) + REMOVAL_MARKERS['undo-E6'] + s.slice(lineEnd)
    },
  },
  'undo-E7': {
    file: 'dsh-undo-savepoint/lib/client.js',
    // 新增类：标记存在 = 已应用（isRemoval=false 语义）
    check: (s) => s.includes('gap:5px;white-space:nowrap;flex:none;max-width:30vw'),
    apply: (s) => {
      const anchor = 'gap:5px;white-space:nowrap;flex:none}.u_badge:hover'
      const a = s.indexOf(anchor)
      if (a < 0) throw new Error('E7 锚点缺失')
      return s.slice(0, a) + 'gap:5px;white-space:nowrap;flex:none;max-width:30vw;overflow:hidden;text-overflow:ellipsis}.u_badge:hover' + s.slice(a + anchor.length)
    },
  },

  // ── undo-E8：快照徽章折叠成小绿点（2026-09-10 用户定例）──
  // 会话头部在 360dp 竖屏已被「模式徽章 + 打开方式 + … + 右栏键」占满，
  // 「已存 N 份快照」的文字徽章把标题挤成省略号，更窄处还会错位。
  // 口径：直接折叠成一个小绿点——数量与含义挪进 title/aria-label（悬停/读屏仍可见），
  // 点击行为不变（打开快照管理面板）。E6（去相对时间）与 E7（宽度封顶）保留但已非必需；
  // E7 的 marker 串保持不动（改它会让 E7 误判未应用 → 二次施加锚点失配）。
  'undo-E8': {
    file: 'dsh-undo-savepoint/lib/client.js',
    check: (s) => s.includes('dsh-mobile dot-only badge'),
    apply: (s) => {
      if (s.includes('dsh-mobile dot-only badge')) return s
      const TEXT = 't("badge.count", { n: stat.total }),'
      if (!s.includes(TEXT)) throw new Error('E8 锚点缺失：badge.count 文本节点')
      s = replaceOnce(s, TEXT, '// dsh-mobile dot-only badge: 数量只在 title/aria-label 里，头部只留绿点')
      const TITLE = 'title: t("badge.title"),'
      const ARIA = '"aria-label": t("badge.title"),'
      if (!s.includes(TITLE) || !s.includes(ARIA)) throw new Error('E8 锚点缺失：badge title/aria-label')
      s = replaceOnce(s, TITLE, 'title: t("badge.title") + " · " + t("badge.count", { n: stat.total }),')
      s = replaceOnce(s, ARIA, '"aria-label": t("badge.title") + ", " + t("badge.count", { n: stat.total }),')
      // 同优先级后置规则覆盖上面的胶囊样式：20x20 圆形、绿点居中（不改 E7 的 marker 串）。
      const CSS_END = 'overflow:hidden}";'
      if (!s.includes(CSS_END)) throw new Error('E8 锚点缺失：css2 结尾')
      s = replaceOnce(s, CSS_END, 'overflow:hidden}.u_badge{padding:0;width:20px;height:20px;justify-content:center;gap:0}";')
      if (!s.includes('dsh-mobile dot-only badge')) throw new Error('E8 复核失败——不写回')
      return s
    },
  },

  // ── undo-safe-align-S1：safe 生成逻辑对齐壳侧 SafeMode.kt（保留自有插件 + disable 行）──
  // 真因（2026-09-26，用户口径「undo 要确保保留我们自己的插件」）：上游 safeModeSet 把
  // cordis.patch.yml **整份覆写**成只含一条 insert 的最小文件（core.mjs 的 `const minimal = ...`），
  // 于是 10 个 @dsh-android/* 全被摘掉、7 条 disabled: true 也一并丢失——其中 client-hmr 是
  // 安全关键的（它会重开无鉴权的 /plugins/events SSE）。
  // 壳侧 SafeMode.kt（fx-2 缺陷 D，704 单测全绿）已按用户口径实现：只摘「第三方 insert 子条目」，
  // 保留我方装配的插件与全部顶层 disable 行。本补丁把同一口径移植到 vendor 的生成逻辑上，
  // 让模型工具面 undo_safe_mode 与壳侧按钮产出同一语义（两套实现同口径，不是两套语义）。
  // 不变量：safe on -> off 后 patch 逐字节等于进入前（off 仍是整份 copyFile 还原，未改）。
  'undo-safe-align-S1': {
    file: 'dsh-undo-savepoint/lib/core.mjs',
    check: (s) => s.includes('dsh-mobile safe ownership identity v2') &&
      /entry\.id === id && entry\.name === name/.test(s) &&
      !/entry\.id == null \|\| entry\.id === id/.test(s),
    apply: (s) => {
      if (s.includes('dsh-mobile safe ownership identity v2') &&
        /entry\.id === id && entry\.name === name/.test(s) &&
        !/entry\.id == null \|\| entry\.id === id/.test(s)) return s
      // 上游文件是 CRLF：锚点用正则匹配（\r?\n），否则跨行锚点永远失配（实测踩到）。
      const MINIMAL_RE = /    const minimal = `# dsh-undo-savepoint SAFE MODE[\s\S]*?`;\r?\n    await fs\.writeFile\(patch, minimal, 'utf8'\);/;
      if (!MINIMAL_RE.test(s)) {
        // Some vendor revisions already contain the S1 filter helper without its marker. Upgrade
        // that exact helper region; do not bless it based on a name-only substring.
        const helperStart = s.indexOf('/* dsh-mobile safe ownership identity v2:')
        const helperEnd = helperStart >= 0 ? s.indexOf('function safeModeSha256(bytes) {', helperStart) : -1
        if (helperStart < 0 || helperEnd < 0) throw new Error('undo-safe-align 锚点未命中：minimal 覆写段与既有 filter helper 均缺失')
        const helper = readFileSync(join(HERE, 'data', 'undo-safe-filter-helper-snippet.mjs'), 'utf8')
          .replace(/\n$/, '').replace(/\n/g, s.includes('\r\n') ? '\r\n' : '\n') + (s.includes('\r\n') ? '\r\n' : '\n')
        return s.slice(0, helperStart) + helper + s.slice(helperEnd)
      }
      // 注入片段从独立文件读入（LF），避免在补丁源码里嵌套转义：
      // 直接内联会让 \n/\s 被外层字符串先吃掉（实测踩到两处：字面换行与 \s 变 s）。
      const MINIMAL_NEW = readFileSync(join(HERE, 'data', 'undo-safe-align-snippet.mjs'), 'utf8').replace(/\n$/, '')
      s = replaceOnceRe(s, MINIMAL_RE, MINIMAL_NEW, 'undo-safe-align minimal 覆写段')
      if (!s.includes('dsh-mobile safe ownership identity v2')) throw new Error('undo-safe-align 复核失败——不写回')
      return s
    },
  },

  // ── undo-safe-transaction-S2：备份/marker 先提交，配置文件逐项原子替换 ──
  'undo-safe-transaction-S2': {
    file: 'dsh-undo-savepoint/lib/core.mjs',
    check: (s) => s.includes('dsh-mobile safe mode transaction (S2)') &&
      safeModeTransactionIsLf(s) &&
      s.includes('dsh-mobile safe mode transaction (S2) with CAS recovery failover, web-store resolver and factory-bundle filter (S5)') &&
      s.includes('async function safeModeResolveWebStore(cfg)') &&
      s.indexOf('function safeModeRecoveryObjectName(sha)') < s.indexOf('async function safeModeRecoveryPath(autoDir, sha, create = false)') &&
      s.indexOf('async function safeModeRecoveryPath(autoDir, sha, create = false)') < s.indexOf('async function safeModeResolveWebStore(cfg)') &&
      s.includes('safeModeDefaultWebStore: profileName === \'web\'') &&
      s.includes('function hasConfiguredAutoDir()') &&
      s.includes('homeExisted: homePatchExists') &&
      s.includes('Both current and legacy Safe Mode markers exist') &&
      s.includes('Safe-mode state is not a regular file') &&
      s.includes('Safe-mode state belongs to profile') &&
      s.includes('safeModeLoadBackup(cfg, primary, expectedSha)') &&
      s.includes('safeModeEnsureRecovery(cfg, bytes, sha, atomicWrite)') &&
      s.includes('async function safeModeRecoveryPath(autoDir, sha, create = false)') &&
      s.includes('function safeModeRecoveryObjectName(sha)') &&
      s.includes('Missing primary files remain valid recovery candidates') &&
      s.includes('constants as fsConstants') &&
      s.includes('relative, sep, isAbsolute } from \'node:path\'') &&
      s.includes('dsh-mobile safe ownership identity v2') &&
      s.includes('safeModeSelectFactoryBundles(cfg, pkg, pkgRaw, hardManifest.factoryBundles)') &&
      s.includes('async function safeModeBundlePatchSha(packageRoot, declared)') &&
      s.includes('safeModeFilterInserts(patchBytes.toString(\'utf8\'), hardManifest.entries)') &&
      s.includes('value.schema === 2') && s.includes('value.profileEntries') &&
      s.includes('safeModeOwnershipManifest(filesRoot)') &&
      s.includes('snapshot transaction marker is unknown or incomplete') &&
      s.includes("const purpose = marker.purpose || 'FACTORY'"),
    apply: (s) => {
      if (s.includes('dsh-mobile safe mode transaction (S2)') &&
        safeModeTransactionIsLf(s) &&
        s.includes('dsh-mobile safe mode transaction (S2) with CAS recovery failover, web-store resolver and factory-bundle filter (S5)') &&
        s.includes('async function safeModeResolveWebStore(cfg)') &&
        s.indexOf('function safeModeRecoveryObjectName(sha)') < s.indexOf('async function safeModeRecoveryPath(autoDir, sha, create = false)') &&
        s.indexOf('async function safeModeRecoveryPath(autoDir, sha, create = false)') < s.indexOf('async function safeModeResolveWebStore(cfg)') &&
        s.includes('safeModeDefaultWebStore: profileName === \'web\'') &&
        s.includes('function hasConfiguredAutoDir()') &&
        s.includes('homeExisted: homePatchExists') &&
        s.includes('Both current and legacy Safe Mode markers exist') &&
        s.includes('Safe-mode state is not a regular file') &&
        s.includes('Safe-mode state belongs to profile') &&
        s.includes('safeModeLoadBackup(cfg, primary, expectedSha)') &&
        s.includes('safeModeEnsureRecovery(cfg, bytes, sha, atomicWrite)') &&
        s.includes('async function safeModeRecoveryPath(autoDir, sha, create = false)') &&
        s.includes('function safeModeRecoveryObjectName(sha)') &&
        s.includes('Missing primary files remain valid recovery candidates') &&
        s.includes('constants as fsConstants') &&
        s.includes('relative, sep, isAbsolute } from \'node:path\'') &&
        s.includes('dsh-mobile safe ownership identity v2') &&
        s.includes('safeModeSelectFactoryBundles(cfg, pkg, pkgRaw, hardManifest.factoryBundles)') &&
        s.includes('async function safeModeBundlePatchSha(packageRoot, declared)') &&
        s.includes('safeModeFilterInserts(patchBytes.toString(\'utf8\'), hardManifest.entries)') &&
        s.includes('value.schema === 2') && s.includes('value.profileEntries') &&
        s.includes('safeModeOwnershipManifest(filesRoot)') &&
        s.includes('snapshot transaction marker is unknown or incomplete') &&
        s.includes("const purpose = marker.purpose || 'FACTORY'")) return s
      const safeStart = s.indexOf('async function safeModeSet(cfg, on')
      const selectorStart = s.indexOf('async function safeModeOwnershipManifest(filesRoot)')
      const helperStart = s.indexOf('function safeModeSha256(bytes) {')
      const start = selectorStart >= 0 ? safeModeTransactionStart(s) : helperStart >= 0 ? helperStart : safeStart
      const end = s.indexOf('// ── 跨机一致性预检', start)
      if (start < 0 || end < 0 || safeStart < 0) {
        throw new Error('undo-safe-transaction 锚点缺失：safeModeSet / preflight 边界已变')
      }
      const transaction = readFileSync(join(HERE, 'data', 'undo-safe-transaction-snippet.mjs'), 'utf8')
      let next = s.slice(0, start) + transaction + '\n' + s.slice(end)
      const defaultDirHelper = `function hasConfiguredAutoDir() {
  try {
    const value = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8').replace(/^\\uFEFF/, ''));
    return Object.prototype.hasOwnProperty.call(value, 'autoDir');
  } catch { return false; }
}
`
      const autoHelperStart = next.indexOf('function hasConfiguredAutoDir() {')
      if (autoHelperStart >= 0) {
        const autoHelperEnd = next.indexOf('\n}', autoHelperStart)
        if (autoHelperEnd > autoHelperStart) next = next.slice(0, autoHelperStart) + defaultDirHelper.trimEnd() + next.slice(autoHelperEnd + 2)
      } else {
        next = replaceAtMostOnceRe(next, /function buildConfig\(overrides = \{\}\) \{/, defaultDirHelper + 'function buildConfig(overrides = {}) {', 'undo-safe-transaction buildConfig 锚点')
      }
      const safeModeDefaultLine = `    safeModeDefaultWebStore: profileName === 'web' && overrides.autoDir === undefined && !hasConfiguredAutoDir(),\n`
      if (!next.includes('safeModeDefaultWebStore: profileName === \'web\'')) next = replaceAtMostOnceRe(next, /(    profileName,\r?\n)/, `$1${safeModeDefaultLine}`, 'undo-safe-transaction profileName 锚点')
      else next = replaceAtMostOnceRe(next, /    safeModeDefaultWebStore: profileName === 'web' && overrides.autoDir === undefined && !hasConfiguredAutoDir\(\),\r?\n/, safeModeDefaultLine, 'undo-safe-transaction webStore 默认值行')
      // 升级型锚点（复审意见）：新形态文件里这行 import 已经不存在，0 次是合法状态。
      next = replaceAtMostOnce(next, "import { promises as fs, existsSync, readFileSync } from 'node:fs';",
        "import { promises as fs, existsSync, readFileSync, constants as fsConstants } from 'node:fs';")
      next = replaceAtMostOnceRe(next, /import \{ join, dirname, basename, resolve, isAbsolute \} from 'node:path';\r?\n/,
        "import { join, dirname, basename, resolve, relative, sep, isAbsolute } from 'node:path';\n", 'undo-safe-transaction node:path import（短形态升级）')
      next = replaceAtMostOnceRe(next, /import \{ join, dirname, basename, resolve, relative, sep, isAbsolute \} from 'node:path';\r?\n/,
        "import { join, dirname, basename, resolve, relative, sep, isAbsolute } from 'node:path';\n", 'undo-safe-transaction node:path import')
      if (!next.includes('dsh-mobile safe mode transaction (S2)')) {
        throw new Error('undo-safe-transaction 复核失败——不写回')
      }
      return next
    },
  },

  // ── undo-api-auth-U1：/api/undo 更长 prefix 不得绕过 /api 信任栅栏（apk #222）──
  // 上游 webserver 先匹配 exact、随后 longest-prefix；/api/undo 因此不会进入 client-connection
  // 注册的 /api prefix handler。此补丁在 undo handler 的**第一条语句**重建同一 Host/Origin/cookie
  // 栅栏，并允许壳侧共享 controlToken 供本机投递；未认证读写均在读取 body/快照之前失败关闭。
  'undo-api-auth-U1': {
    file: 'dsh-undo-savepoint/lib/index.js',
    check: (s) => s.includes('dsh-mobile undo route auth (U1)') && s.includes('dsh-mobile undo no-store (U1)') && s.includes('dshMobileUndoAuthorize(req, peer)'),
    apply: (s) => {
      const SEND_OLD = "      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });"
      const SEND_NEW = "      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); // dsh-mobile undo no-store (U1)"
      if (!s.includes('dsh-mobile undo no-store (U1)')) {
        if (!s.includes(SEND_OLD)) throw new Error('undo-api-auth 锚点未命中：REST send() 响应头已变')
        s = replaceOnce(s, SEND_OLD, SEND_NEW)
      }
      const withPeer = (source) => {
        if (source.includes('dshMobileUndoAuthorize(req, peer)')) return source
        const legacy = '      handler: async (req, res) => {\n        const rejection = dshMobileUndoAuthorize(req);'
        const modern = '      handler: async (req, res, peer) => {\n        const rejection = dshMobileUndoAuthorize(req, peer);'
        const authorize = [
          '    const dshMobileUndoAuthorize = (req, peer) => {',
          "      if (peer !== undefined) return peer?.principal?.kind === 'owner' && peer.signal?.aborted === false ? undefined : { status: 403 };",
        ].join('\n')
        const legacyCheck = "      if (typeof connection?.requestRejection === 'function') {"
        const requirePeer = "      if (connection != null && typeof connection.requestRejection !== 'function') return { status: 401 };"
        const scoped = replaceOnce(source, legacyCheck, requirePeer + '\n' + legacyCheck)
        return replaceOnce(replaceOnce(scoped, legacy, modern), '    const dshMobileUndoAuthorize = (req) => {', authorize)
      }
      if (s.includes('dsh-mobile undo route auth (U1)')) return withPeer(s)
      const AUTH_ANCHOR = '    const readJson = (req) => new Promise((resolve) => {'
      const AUTH = [
        '    // dsh-mobile undo route auth (U1): /api/undo is a longer prefix than /api, so it must',
        '    // enforce the same Host/Origin/browser-session fence before every read or mutation.',
        '    const dshMobileUndoHeader = (req, name) => {',
        '      const value = req?.headers?.[name];',
        "      return typeof value === 'string' ? value : (Array.isArray(value) ? value[0] : undefined);",
        '    };',
        '    const dshMobileUndoControlToken = () => {',
        "      const valid = (value) => typeof value === 'string' && value.length >= 8 ? value : undefined;",
        '      const prefsPath = process.env.DSH_ADB_PREFS_PATH',
        "        ?? ((process.env.TERMUX__PREFIX && process.env.DSH_HOME) ? '/data/user/0/com.dsharnessmobile.shell/shared_prefs/dsh-adb.xml' : undefined);",
        '      let fromPrefs;',
        '      if (prefsPath) {',
        "        try { fromPrefs = valid(/<string\\s+name=\"controlToken\">([^<]*)<\\/string>/.exec(readFileSync(prefsPath, 'utf8'))?.[1]); }",
        '        catch { /* Android prefs unavailable: the browser-session path below remains fail-closed. */ }',
        '      }',
        "      const testMode = process.env.DSH_CONTROL_TOKEN_TEST;",
        "      return testMode === '1' || testMode === 'true' ? valid(process.env.DSH_CONTROL_TOKEN) ?? fromPrefs : fromPrefs;",
        '    };',
        '    // The engine may bind an OS-assigned fallback port. Read it per request so the',
        '    // route cannot keep trusting the default after the shell publishes the real port.',
        '    const dshMobileUndoEnginePort = () => {',
        '      const raw = process.env.DSH_ENGINE_PORT;',
        '      if (raw === undefined) return 4145;',
        "      if (!/^[0-9]+$/.test(raw)) return null;",
        '      const port = Number(raw);',
        '      return Number.isSafeInteger(port) && port >= 1024 && port <= 65535 ? port : null;',
        '    };',
        '    const dshMobileUndoAuthority = (value, origin = false) => {',
        '      const port = dshMobileUndoEnginePort();',
        "      if (port === null || typeof value !== 'string') return false;",
        '      const normalized = value.trim().toLowerCase();',
        "      const prefix = origin ? 'http://' : '';",
        "      return normalized === prefix + '127.0.0.1:' + port || normalized === prefix + 'localhost:' + port;",
        '    };',
        '    const dshMobileUndoAuthorize = (req) => {',
        '      let connection;',
        "      try { connection = ctx.get?.('connection'); } catch { connection = undefined; }",
        "      if (typeof connection?.requestRejection === 'function') {",
        '        try {',
        '          const rejection = connection.requestRejection(req);',
        '          if (rejection === undefined) return undefined;',
        '          if (rejection === 403) return { status: 403 };',
        '          const controlToken = dshMobileUndoControlToken();',
        "          return controlToken !== undefined && controlToken === dshMobileUndoHeader(req, 'x-dsh-control-token') ? undefined : { status: 401 };",
        '        } catch { return { status: 401 }; }',
        '      }',
        "      const host = dshMobileUndoHeader(req, 'host')?.trim().toLowerCase();",
        '      if (!dshMobileUndoAuthority(host)) return { status: 403 };',
        "      if (dshMobileUndoHeader(req, 'sec-fetch-site')?.toLowerCase() === 'cross-site') return { status: 403 };",
        "      const origin = dshMobileUndoHeader(req, 'origin');",
        '      if (origin && !dshMobileUndoAuthority(origin, true)) return { status: 403 };',
        '      const controlToken = dshMobileUndoControlToken();',
        "      return controlToken !== undefined && controlToken === dshMobileUndoHeader(req, 'x-dsh-control-token') ? undefined : { status: 401 };",
        '    };',
        '    const dshMobileUndoReject = (res, rejection) => {',
        "      if (rejection.status === 403) { res.writeHead(403, { 'cache-control': 'no-store' }); res.end(); return; }",
        "      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });",
        "      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));",
        '    };',
      ].join('\n')
      if (!s.includes(AUTH_ANCHOR)) throw new Error('undo-api-auth 锚点未命中：REST readJson() 片段已变')
      s = replaceOnce(s, AUTH_ANCHOR, AUTH + '\n' + AUTH_ANCHOR)
      const HANDLER = '      handler: async (req, res) => {'
      const GUARD = [
        '        const rejection = dshMobileUndoAuthorize(req);',
        '        if (rejection !== undefined) { dshMobileUndoReject(res, rejection); return; }',
      ].join('\n')
      if (!s.includes(HANDLER)) throw new Error('undo-api-auth 锚点未命中：REST handler 起点已变')
      s = replaceOnce(s, HANDLER, HANDLER + '\n' + GUARD)
      if (!s.includes('dsh-mobile undo route auth (U1)')) throw new Error('undo-api-auth 复核失败——不写回')
      return withPeer(s)
    },
  },

  // ── narb-android-N1：Android 无预编译 node-addon-require-builtin 绑定（0.14.2 追上游 0.1.7-rc.1）──
  // 0.1.7-rc.1 的 dsh-app-boot 新增依赖 node-addon-require-builtin（0.1.5 的 app-boot 里
  // require-builtin / internalModules 零命中，已比对 0.1.5 夹具）；它在
  // packages/boot/app-boot/src/profile-resolution/resolver.ts 的 internalModules() 里用 native
  // 拿 Node 内部 loader（internal/modules/esm/loader 等）来装 profile 解析拦截。
  //
  // 该包只发布 darwin/linux/win32 七元组，**无 android**（npm 上
  // node-addon-require-builtin-android-x64 = 404；上游 native/system/docs/support-matrix.md
  // 明写「Other CPU/OS combinations have no published platform package」）。
  // 设备实测（16416，engine.log 首行 + boot-fail.log 连记 4 轮）：
  //   dsh: fatal uncaught exception: Error: dsh: host preparation failed:
  //     No usable native binding found for node-addon-require-builtin-android-x64 (auto)
  // ⇒ 引擎在 boot 阶段硬崩，**不是** PLAN §2.1 预测的「静默禁用插件」，而是根本没起来。
  //
  // 不变量：拿不到 native addon 不能杀死 boot。壳侧本来就以 --expose-internals 起 node
  // （EngineManager.kt:1036 的 argv 第二项），设备实测该 flag 恰好暴露 rc.1 internalModules()
  // 需要的五个 internal/modules/*，且形状与它的逐条校验全部吻合（esm.resolveSync /
  // getOrCreateModuleJob / cjs._resolveFilename / getCjsConditions / getDefaultConditions /
  // defaultResolve）。故 native 不可用时回落 require(moduleId) —— 与内置模块同一实现，
  // 不是「假装成功」。
  'narb-android-N1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/node-addon-require-builtin/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile native-binding fallback (N1)'),
    apply: (s) => {
      if (s.includes('dsh-mobile native-binding fallback (N1)')) return s
      const OLD = [
        "const node_path_1 = __importDefault(require(\"node:path\"));",
        "const { createEntryApi } = require('node-addon-native-custom-loader');",
        "const api = createEntryApi(node_path_1.default.resolve(__dirname, '..'));",
      ].join('\n')
      const NEW = [
        "const node_path_1 = __importDefault(require(\"node:path\"));",
        "// dsh-mobile native-binding fallback (N1): no prebuilt addon for this platform (Android has none).",
        "// The shell already launches node with --expose-internals, which exposes exactly the",
        "// internal/modules/* entries internalModules() needs; fall back to require() for them",
        "// instead of crashing host preparation. See scripts/patches/registry.json narb-android-N1.",
        "let api;",
        "try {",
        "    const { createEntryApi } = require('node-addon-native-custom-loader');",
        "    api = createEntryApi(node_path_1.default.resolve(__dirname, '..'));",
        "} catch (error) {",
        "    api = undefined;",
        "    if (!globalThis.__dshMobileNativeBindingFallbackWarned) {",
        "        globalThis.__dshMobileNativeBindingFallbackWarned = true;",
        "        console.warn('node-addon-require-builtin: no prebuilt native binding for this platform; ' +",
        "            'falling back to require() (dsh-mobile N1, requires --expose-internals): ' +",
        "            (error && error.message ? error.message : String(error)));",
        "    }",
        "}",
      ].join('\n')
      const OLD_FNS = [
        "function requireBuiltin(moduleId) {",
        "    return api.requireBuiltin(moduleId);",
        "}",
        "function isAllowedInternalId(moduleId) {",
        "    return api.isAllowedInternalId(moduleId);",
        "}",
        "function getBindingInfo() {",
        "    return api.getBindingInfo();",
        "}",
      ].join('\n')
      const NEW_FNS = [
        "function requireBuiltin(moduleId) {",
        "    if (api !== undefined) return api.requireBuiltin(moduleId);",
        "    return require(moduleId);",
        "}",
        "function isAllowedInternalId(moduleId) {",
        "    if (api !== undefined) return api.isAllowedInternalId(moduleId);",
        "    try { require(moduleId); return true; } catch { return false; }",
        "}",
        "function getBindingInfo() {",
        "    if (api !== undefined) return api.getBindingInfo();",
        "    return { backend: 'expose-internals', package: undefined, abi: process.versions.modules };",
        "}",
      ].join('\n')
      if (!s.includes(OLD)) {
        throw new Error('narb-android 锚点未命中：createEntryApi 顶层调用——引擎升级后请人工核对 node-addon-require-builtin/lib/index.js')
      }
      if (!s.includes(OLD_FNS)) {
        throw new Error('narb-android 锚点未命中：三个导出函数体——引擎升级后请人工核对 node-addon-require-builtin/lib/index.js')
      }
      s = replaceOnce(
        replaceOnce(s, OLD, NEW, 'pi-toolcall 主体'),
        OLD_FNS, NEW_FNS, 'pi-toolcall 辅助函数',
      )
      if (!s.includes('dsh-mobile native-binding fallback (N1)')) throw new Error('narb-android 复核失败——不写回')
      return s
    },
  },

  // ── flock-android-F3：Android 无预编译 flock 绑定（0.13.7 追上游 0.1.5）──
  // 0.1.5 的 dsh-session-persistence-jsonl 用 @deepseek-ai/node-addon-system/flock 做
  // 会话目录写锁（session.lock，跨进程互斥）；dsh-sandbox-local 用同包的 landlock-run
  // 选 Linux 沙箱后端。该包（独立版本线 0.1.2）只发布 darwin/linux 预编译，
  // optionalDependencies 没有 android → Android 上 tryLockExclusive() 必抛
  // ERR_FLOCK_UNSUPPORTED_PLATFORM：会话写入直接失败（实测连整树 boot 都进不去）。
  //
  // 不变量：拿不到原生 flock 不能杀死会话写入。降级口径与上游自己的先例一致——
  // lease 模块注释明写「The browser worker stubs the native flock entry to immediate
  // success: it is single-process, so the in-process write claim already excludes every
  // writer」。Android 上同理：壳侧看门狗保证同一时刻只有一个引擎进程，
  // 进程内写声明已排除所有写者，故 stub 为立即成功并一次性告警（不记账、不误判 fd 复用）。
  'flock-android-F3': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/node-addon-system/lib/flock.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile flock fallback (F3)'),
    apply: (s) => {
      if (s.includes('dsh-mobile flock fallback (F3)')) return s
      const OLD = [
        "    if (platform !== 'linux' && platform !== 'darwin') {",
        '        throw Object.assign(new Error(`flock is not supported on ${platform}-${arch}`), {',
        "            code: 'ERR_FLOCK_UNSUPPORTED_PLATFORM',",
        "            syscall: 'flock',",
        '        });',
        '    }',
      ].join('\n')
      const NEW = [
        "    if (platform !== 'linux' && platform !== 'darwin') {",
        '        // dsh-mobile flock fallback (F3): no prebuilt binding for this platform. Single-process host',
        '        // (one engine process), so the in-process write claim already excludes',
        '        // every writer — same stub upstream ships for its browser worker.',
        '        if (!globalThis.__dshMobileFlockStubbed) {',
        '            globalThis.__dshMobileFlockStubbed = true;',
        '            console.warn(`node-addon-system: no prebuilt flock binding for ${platform}-${arch}; stubbed to immediate success (dsh-mobile F3, single-process host)`);',
        '        }',
        '        binding = { tryLock(_fd, done) { done(0); } };',
        '        return binding;',
        '    }',
      ].join('\n')
      if (!s.includes(OLD)) {
        throw new Error('flock-android 锚点未命中：unsupported-platform throw——引擎升级后请人工核对 node-addon-system/lib/flock.js')
      }
      s = replaceOnce(s, OLD, NEW)
      if (!s.includes('dsh-mobile flock fallback (F3)')) throw new Error('flock-android 复核失败——不写回')
      return s
    },
  },

  // ── ptc-argv-L1：PTC 子进程 V8 堆参数移出 argv + 可执行文件守卫（0.14.2 fx-2 缺陷 C 更深一层）──
  //
  // 缺陷现场：模型在 PTC 里连最简代码块都失败，报
  //   code run failed (worker-exit): Node process exited before completing (1):
  //   error: expected absolute path: "--max-old-space-size=512"
  // 0.14.2-fx-1 只把 profile 的 ptc-runtime.nodeExecutable 钉成绝对路径，**没有改 argv 构造**，
  // 所以 worker spawn bug 原封留在 rc.2 产物上（本补丁的锚点就是那一行）。
  //
  // 真因链（逐段可核对；行号按 0.2.2-rc.3 产物 lib/index.js 现数）：
  //   ① :1139 heapFlag = `--max-old-space-size=${maxOldGenerationSizeMb}`；
  //   ② :1142 `...packaged ? [] : [heapFlag],` ⇒ packaged===false 时 heapFlag 落在 argv[1]；
  //   ③ executable 来自 :1136 resolveExecutable(config.launch.executable)；direct exec 被拒时壳侧改走
  //      系统链接器，于是它可能是 /apex/com.android.runtime/bin/linker64（process.execPath 亦被污染）；
  //   ④ linker64 把**第一个非选项参数**当程序路径，而 heapFlag 正好排在它前面 ⇒ linker64 自己报
  //      expected absolute path 并退出，Node 根本没被加载。
  //
  // 修法两条：
  //   1) 结构修复：heapFlag **永不进 argv**（删掉 :1142 那一项），改由 env.NODE_OPTIONS 传给子 node；
  //      env.NODE_OPTIONS 移出 `if (packaged)` 无条件设置（DSH_PTC_RUNTIME_NODE 仍只在 packaged 下）。
  //   2) 守卫（fails loud，不静默回退、不猜替代路径）：executable 必须是绝对路径字符串；
  //      且不得是安卓系统动态链接器（basename = linker / linker64 / ld.so / ld.so.N）。
  //
  // NODE_OPTIONS 为什么在这里安全（已实证，不是推断）：PTC 子进程自己的 bootstrap（同包 lib/process.js）
  // 启动时把 STARTUP_ENVIRONMENT_NAMES 之外的 env 键全部删除、并把 process.env 换成 null 原型空对象：
  //   process.js:1128  for (const key of Object.keys(state.env)) if (!STARTUP_ENVIRONMENT_NAMES.has(key.toUpperCase())) Reflect.deleteProperty(state.env, key);
  //   process.js:1129  state.env = Object.create(null);
  //   process.js:7396  runNodeMain(openInheritedControlChannel(), Number(process.argv[2]), process);  ← 传的是全局 process
  // 白名单只有 PATH/PATHEXT/SYSTEMROOT/WINDIR/TEMP/TMP（process.js:1113-1120），NODE_OPTIONS 不在其中 ⇒
  // 被 delete 掉，孙进程读不到。行为实证（本机 node v24.17）：按同序执行「设 NODE_OPTIONS → delete →
  // process.env = Object.create(null) → spawnSync 孙进程」，孙进程 NODE_OPTIONS = undefined。
  //
  // 另记一处**既有行为**，避免后来人误当新增副作用：本补丁把 env.NODE_OPTIONS 由「被 tombstone 成
  // undefined」改成「恰为我们的 heap flag」，不是新开继承面——上游 subprocess-local 的 childEnv() 是
  // {...scrubbedParentEnv(), ...spec.env}（spawn.ts:44-54 posix），targetEnvironment() 再 filter 掉
  // 值为 undefined 的项（runner-launch.ts:300-314），而现有代码那份 env 先把非启动项全部 tombstone
  // 成 undefined（index.js:1151）。代价（如实登记）：引擎自己若设了 NODE_OPTIONS 会被我们覆盖，
  // 但既有行为里子进程本就看不到它，故不构成回归。
  'ptc-argv-L1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile ptc argv heap via NODE_OPTIONS (L1)'),
    apply: (s) => {
      if (s.includes('dsh-mobile ptc argv heap via NODE_OPTIONS (L1)')) return s
      // 0.2.2-rc.3 变了三处，三处都只是**顺序**与**参数面**的位移，语义没变：
      //   ① packaged / heapFlag 两条声明从 executable 之前挪到之后（连同 if (this.closed) return; 之间）；
      //   ② bootstrapArgs 少了第 4 个实参 this.retainsState（持久 PTC 已被拆到 persistent-process.js）；
      //   ③ env.NODE_OPTIONS 在 packaged 分支里多拼了 --experimental-vm-modules（rc.3 起
      //      node-script 形态自己把该 flag 放进 bootstrapArgs:38，packaged 形态只能走 env）。
      // 因此三个锚按 rc.3 实字节重排，注入语义逐条不变：
      //   ① 可执行文件守卫仍紧跟在 resolveExecutable 之后、argv 构造之前（executable 尚未被用）；
      //   ② heapFlag 仍永不进 argv，改由无条件 env.NODE_OPTIONS 承载；
      //   ③ 无条件 env.NODE_OPTIONS 必须保留上游自己拼的 --experimental-vm-modules，否则 packaged
      //      PTC 会在 vm.SyntheticModule 缺失处崩（process.js:1399 的显式判据）。
      const OLD_EXEC = [
        "\t\tconst executable = await this.ctx.subprocess.resolveExecutable(this.config.launch.executable, void 0, this.controller.signal);",
        "\t\tif (this.closed) return;",
      ].join('\n')
      const NEW_EXEC = [
        "\t\tconst executable = await this.ctx.subprocess.resolveExecutable(this.config.launch.executable, void 0, this.controller.signal);",
        "\t\t\t// dsh-mobile ptc argv heap via NODE_OPTIONS (L1): fail loud on an unusable executable.",
        "\t\t\t// Android falls back to the system linker when direct exec of an app-data ELF is denied, and",
        "\t\t\t// process.execPath is then polluted with that linker path; a linker never loads Node, so the",
        "\t\t\t// child would die with an absolute-path error before any of our code runs. Guard both shapes",
        "\t\t\t// here instead of guessing a replacement path.",
        "\t\t\tif (typeof executable !== 'string' || !isAbsolute(executable)) {",
        "\t\t\t  throw new Error('ptc-runtime-node: resolved node executable is not an absolute path (' + String(executable) + '); set ptc-runtime.launch.executable to an absolute node binary or wrapper path');",
        "\t\t}",
        "\t\t\tconst __dshMobileExecBase = executable.slice(executable.lastIndexOf('/') + 1);",
        "\t\t\tif (/^(?:ld\\.so(?:\\.[0-9]+)*|linker(?:64)?)$/.test(__dshMobileExecBase)) {",
        "\t\t\t  throw new Error('ptc-runtime-node: resolved node executable is the system dynamic linker (' + executable + '); set ptc-runtime.launch.executable to an absolute node binary or wrapper path, not a linker');",
        "\t\t}",
        "\t\tif (this.closed) return;",
      ].join('\n')
      const OLD_ARGV = [
"\t\tconst argv = [",
"\t\t\texecutable,",
"\t\t\t...packaged ? [] : [heapFlag],",
"\t\t\t...bootstrapArgs(this.ctx.fs, this.config.launch, this.config.maxMessageBytes)",
"\t\t];",
      ].join('\n')
      const NEW_ARGV = [
"\t\t// dsh-mobile ptc argv heap via NODE_OPTIONS (L1): the heap flag must never sit at argv[1].",
"\t\t// The system linker (used when direct exec of an app-data ELF is denied) treats the first",
"\t\t// non-option argument as the program path, so a leading --max-old-space-size would be read",
"\t\t// as that path and the child would die before Node loads. It travels via env instead.",
"\t\tconst argv = [",
"\t\t\texecutable,",
"\t\t\t...bootstrapArgs(this.ctx.fs, this.config.launch, this.config.maxMessageBytes)",
"\t\t];",
      ].join('\n')
      const OLD_ENV = [
"\t\tif (packaged) {",
"\t\t\tenv.DSH_PTC_RUNTIME_NODE = \"1\";",
"\t\t\tenv.NODE_OPTIONS = `${heapFlag} --experimental-vm-modules`;",
"\t\t}",
      ].join('\n')
      const NEW_ENV = [
"\t\t\t// dsh-mobile ptc argv heap via NODE_OPTIONS (L1): set for every spawn, not only packaged runs,",
"\t\t\t// because this is now the ONLY carrier of the heap flag.",
"\t\t\t// Safe here: the child bootstrap (same package lib/process.js) deletes every env key outside",
"\t\t\t// STARTUP_ENVIRONMENT_NAMES and replaces process.env with a null-prototype object",
"\t\t\t// (process.js:1063-1064; entry at :1134 passes the real global process), so NODE_OPTIONS",
"\t\t\t// never reaches a grandchild process.",
"\t\t\t// This replaces a tombstone rather than opening a new inheritance path: the code above sets",
"\t\t\t// every non-startup key to undefined and targetEnvironment() drops undefined entries, so an",
"\t\t\t// engine-level NODE_OPTIONS -- which the child never saw before either -- is now overwritten",
"\t\t\t// by this value instead of removed.",
"\t\t\tenv.NODE_OPTIONS = heapFlag;",
"\t\tif (packaged) {",
"\t\t\tenv.DSH_PTC_RUNTIME_NODE = \"1\";",
"\t\t\t// Upstream 0.2.2-rc.3 appends this flag for the packaged path (embedded launches get no argv",
"\t\t\t// flag from bootstrapArgs); dropping it would fail closed in the child bootstrap",
"\t\t\t// (process.js 需要 vm.SourceTextModule / vm.SyntheticModule).",
"\t\t\tenv.NODE_OPTIONS = `${heapFlag} --experimental-vm-modules`;",
"\t\t}",
      ].join('\n')
      for (const pair of [[OLD_EXEC, 'executable 解析行'], [OLD_ARGV, 'argv 构造块'], [OLD_ENV, 'env 赋值块']]) {
        if (!s.includes(pair[0])) {
          throw new Error('ptc-argv 锚点未命中：' + pair[1] + '——引擎升级后请人工核对 dsh-ptc-runtime-node/lib/index.js')
        }
      }
      s = replaceOnce(
        replaceOnce(
          replaceOnce(s, OLD_EXEC, NEW_EXEC, 'ptc exec'),
          OLD_ARGV, NEW_ARGV, 'ptc argv',
        ),
        OLD_ENV, NEW_ENV, 'ptc env',
      )
      if (!s.includes('dsh-mobile ptc argv heap via NODE_OPTIONS (L1)')) throw new Error('ptc-argv 复核失败——不写回')
      return s
    },
  },
  // ── atomic-stale-lock-F4：0.14.2 rc.2 追版退役（上游原生满足前提）──
  // 上游 rc.2 的 withFileLock 已自带孤儿锁回收 takeOverExitedLock()：重试循环里 isLockContention
  // 命中后立即尝试回收（claim 文件独占仲裁 + 回收前二次读锁 + 重新探活），语义比 F4 更严谨——
  // F4 的「二次核验」仍留 TOCTOU 窗口，上游用带 sha256 的 claim 文件关闭了它，并额外防护
  // 「死者的 pid 被活进程复用」。实测（rc.2 真产物，.deploy-tmp/lead-verify/f4probe.mjs）：
  // 孤儿锁 15ms 内成功执行且锁被清除；活锁对照正确超时且锁保留 ⇒ F4 的前提已被上游吸收。
  // 退役不等于失去守卫：回归就地改写为「撤销不变量守卫」
  // （scripts/patches/tests/atomic-stale-lock.test.mjs 改为直接对上游真产物断言该能力仍在）。
  // ── attach-durable-F2：附件持久化 Android 三件套（0.13.7 重出对齐，scope=engine）──
  // ① 祖先 fsync 守卫（2026-09-10 实测）：attachment-local 的 ensureDurableDirectory 从 DSH_HOME
  //    一路 fsync 到文件系统根（boundary = parse(home).root），而 Android 应用私有路径的祖先
  //    /data/user/0 对应用不可读 → open('/data/user/0') EACCES → 任何图片上传（session/prompt 的
  //    image 内容）在准入阶段抛错，api-proxy 兜底映射为 session/agent-busy；read_image 同理。
  //    不变量：打不开的祖先不再致命——上层目录由平台负责持久化。
  // ② 两处 link(2) → rename 回退（publishImmutableAlias.source / publishStagedObject.staged.path）：
  //    与 spj-migration-link-F5 同源根因（Android 应用域 SELinux 拒 hardlink，EACCES 被 dontaudit）。
  // ③ publishStagedObject 主链 unlink(staged.path) 容忍 ENOENT：回退 rename 已消费 staged 文件。
  // review C1（2026-09-14）：② ③ 此前只在运行时 asset 里（快照缺）——资产↔快照逐字节同源判据要求
  // 快照侧补齐，否则重出资产时必须二选一：丢修复或保持分叉（两者都不可接受）。
  'attach-durable-F2': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile durable-walk guard')
      && s.includes('dsh-mobile cas-alias-metadata fallback')
      && s.includes('dshMobileResolveReadableFilePath')
      && (s.match(/dsh-mobile link->rename fallback/g) || []).length === 1
      && s.includes('dsh-mobile: a link->rename fallback already consumed the staged file.'),
    apply: (s) => {
      // ① durable-walk guard
      if (!s.includes('dsh-mobile durable-walk guard')) {
        const OLD = 'const parent = dirname(level);\n\t\tawait syncDirectory(parent);'
        const NEW = [
          'const parent = dirname(level);',
          '\t\ttry { await syncDirectory(parent); } catch (error) {',
          '\t\t\t// dsh-mobile durable-walk guard: Android app-private ancestors (/data/user/0) are not readable by the app.',
          "\t\t\tif (error && (error.code === 'EACCES' || error.code === 'EPERM')) return;",
          '\t\t\tthrow error;',
          '\t\t}',
        ].join('\n')
        if (!s.includes(OLD)) {
          throw new Error('attach-durable 锚点未命中：syncDirectory(parent) 循环——引擎升级后请人工核对 ensureDurableDirectory')
        }
        s = replaceOnce(s, OLD, NEW)
      }
      // ①b 导入 existsSync/readFileSync（独立一行，不与 image-expiry-E1 的 node:fs 改写碰撞）
      if (!s.includes('dshMobileExistsSync')) {
        const IMPORT_ANCHOR = 'import { createLazyRequire } from "@deepseek-ai/dsh-lazy-require";'
        if (!s.includes(IMPORT_ANCHOR)) {
          throw new Error('attach-durable 锚点未命中：createLazyRequire import')
        }
        s = replaceOnce(
          s,
          IMPORT_ANCHOR,
          IMPORT_ANCHOR + '\nimport { existsSync as dshMobileExistsSync, readFileSync as dshMobileReadFileSync } from "node:fs";',
        )
      }
      // ②a publishImmutableAlias：Android EACCES/EPERM/ENOTSUP/ENOSYS 时保留 canonical file-objects/ 并写 .dsh-alias.json 元数据
      if (!s.includes('dsh-mobile cas-alias-metadata fallback')) {
        const SITE_A_OLD = [
          '\t\ttry {',
          '\t\t\tawait link(source, target);',
          '\t\t} catch (error) {',
          '\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */',
          '\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;',
          '\t\t\tif (await digestFile(target) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");',
          '\t\t}',
          '\t\tawait chmod(target, 256);',
        ].join('\n')
        const SITE_A_LEGACY_V1 = [
          '\t\ttry {',
          '\t\t\tawait link(source, target).catch(async (error) => {',
          '\t\t\t\t/* dsh-mobile link->rename fallback: Android app-private dirs reject link(2) (EACCES). */',
          '\t\t\t\tif (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOTSUP"))) throw error;',
          '\t\t\t\tawait rename(source, target);',
          '\t\t\t});',
          '\t\t} catch (error) {',
          '\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */',
          '\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;',
          '\t\t\tif (await digestFile(target) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");',
          '\t\t}',
          '\t\tawait chmod(target, 256);',
        ].join('\n')
        const SITE_A_NEW = [
          '\t\tlet dshMobileWroteAliasMeta = false;',
          '\t\ttry {',
          '\t\t\tawait link(source, target).catch(async (error) => {',
          '\t\t\t\t/* dsh-mobile cas-alias-metadata fallback: Android app-private dirs reject link(2) (EACCES). */',
          '\t\t\t\tif (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOTSUP" || error.code === "ENOSYS"))) throw error;',
          '\t\t\t\tconst aliasPath = `${target}.dsh-alias.json`;',
          '\t\t\t\tconst tmpAlias = `${aliasPath}.${randomUUID()}.tmp`;',
          '\t\t\t\tawait writeFile(tmpAlias, `${JSON.stringify({ sha256 })}\\n`, { mode: 256 });',
          '\t\t\t\tawait rename(tmpAlias, aliasPath);',
          '\t\t\t\tdshMobileWroteAliasMeta = true;',
          '\t\t\t});',
          '\t\t} catch (error) {',
          '\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */',
          '\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;',
          '\t\t\tif (await digestFile(target) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");',
          '\t\t}',
          '\t\tif (!dshMobileWroteAliasMeta) await chmod(target, 256);',
        ].join('\n')
        if (s.includes(SITE_A_OLD)) s = replaceOnce(s, SITE_A_OLD, SITE_A_NEW)
        else if (s.includes(SITE_A_LEGACY_V1)) s = replaceOnce(s, SITE_A_LEGACY_V1, SITE_A_NEW)
        else throw new Error('attach-durable 锚点未命中：publishImmutableAlias 的 link(source, target)')
      }
      // ②b publishStagedObject：link(staged.path, target) → rename
      const linkFallback = (from, to, indent) => [
        indent + `await link(${from}, ${to}).catch(async (error) => {`,
        indent + '\t/* dsh-mobile link->rename fallback: Android app-private dirs reject link(2) (EACCES). */',
        indent + '\tif (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOTSUP"))) throw error;',
        indent + `\tawait rename(${from}, ${to});`,
        indent + '});',
      ].join('\n')
      const SITE_B = '\t\t\tawait link(staged.path, target);'
      if (s.includes(SITE_B)) s = replaceOnce(s, SITE_B, linkFallback('staged.path', 'target', '\t\t\t'))
      else if ((s.match(/dsh-mobile link->rename fallback/g) || []).length !== 1) {
        throw new Error('attach-durable 锚点未命中：publishStagedObject 的 link(staged.path, target)')
      }
      // ②c 读取侧双读：legacy storedFilePath → .dsh-alias.json / file-objects/<prefix>/<sha256>
      if (!s.includes('dshMobileResolveReadableFilePath(')) {
        const OBJ_PATH_FN = [
          'function storedFileObjectPath(root, sha256) {',
          '\treturn join(root, "file-objects", sha256.slice(0, 2), sha256);',
          '}',
        ].join('\n')
        const RESOLVE_FN = OBJ_PATH_FN + '\n' + [
          'function dshMobileResolveReadableFilePath(root, ref) {',
          '\t/* dsh-mobile cas-alias-dual-read */',
          '\tconst legacyPath = storedFilePath(root, ref);',
          '\tif (dshMobileExistsSync(legacyPath)) return legacyPath;',
          '\tconst sha256 = ensureFileReference(ref);',
          '\tconst aliasPath = `${legacyPath}.dsh-alias.json`;',
          '\tif (dshMobileExistsSync(aliasPath)) {',
          '\t\ttry {',
          '\t\t\tconst meta = JSON.parse(dshMobileReadFileSync(aliasPath, "utf8"));',
          '\t\t\tif (meta && meta.sha256 === sha256) return storedFileObjectPath(root, sha256);',
          '\t\t} catch {}',
          '\t}',
          '\tconst objectPath = storedFileObjectPath(root, sha256);',
          '\treturn dshMobileExistsSync(objectPath) ? objectPath : legacyPath;',
          '}',
        ].join('\n')
        if (!s.includes(OBJ_PATH_FN)) throw new Error('attach-durable 锚点未命中：storedFileObjectPath')
        s = replaceOnce(s, OBJ_PATH_FN, RESOLVE_FN)
      }
      const READ_OLD = '\tconst stream = createReadStream(storedFilePath(root, ref), {'
      if (s.includes(READ_OLD)) {
        s = replaceOnce(s, READ_OLD, '\tconst stream = createReadStream(dshMobileResolveReadableFilePath(root, ref), {')
      } else if (!s.includes('createReadStream(dshMobileResolveReadableFilePath(root, ref)')) {
        throw new Error('attach-durable 锚点未命中：readFileStreamVerbatim createReadStream')
      }
      const HOST_OLD = '\tfileHostPath(ref) {\n\t\treturn storedFilePath(this.root, ref);\n\t}'
      if (s.includes(HOST_OLD)) {
        s = replaceOnce(s, HOST_OLD, '\tfileHostPath(ref) {\n\t\treturn dshMobileResolveReadableFilePath(this.root, ref);\n\t}')
      } else if (!s.includes('return dshMobileResolveReadableFilePath(this.root, ref);')) {
        throw new Error('attach-durable 锚点未命中：fileHostPath')
      }
      // ③ unlink ENOENT 容忍
      const SITE_C = '\t\tawait unlink(staged.path);'
      if (s.includes(SITE_C)) {
        s = replaceOnce(s, SITE_C, [
          '\t\tawait unlink(staged.path).catch((error) => {',
          '\t\t\t/* dsh-mobile: a link->rename fallback already consumed the staged file. */',
          '\t\t\tif (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;',
          '\t\t});',
        ].join('\n'))
      } else if (!s.includes('already consumed the staged file')) {
        throw new Error('attach-durable 锚点未命中：publishStagedObject 的 unlink(staged.path)')
      }
      if (!s.includes('dsh-mobile durable-walk guard')
        || !s.includes('dsh-mobile cas-alias-metadata fallback')
        || !s.includes('dshMobileResolveReadableFilePath')
        || (s.match(/dsh-mobile link->rename fallback/g) || []).length !== 1
        || !s.includes('dsh-mobile: a link->rename fallback already consumed the staged file.')) {
        throw new Error('attach-durable 复核失败——不写回')
      }
      return s
    },
  },


  // ── fs-local-link-F8：文件写工具 createIfAbsent 的 link(2) 回退（2026-09-22 apk issue #246，scope=engine）──
  // 根因：dsh-fs-observation-policy 对「未观察过/确认不存在」的路径判写意图 createIfAbsent，
  // dsh-fs-local 的 writeFileAtomic 拿到该意图后**只能**用 link(2) 做 no-replace 发布，失败即抛，
  // 该分支没有任何回退。Android 应用域恒拒 hardlink（EACCES，denial 被 dontaudit 静默）⇒ 真机上
  // write 工具**建不了任何新文件**（覆盖已存在文件走 else 的 rename，正常）——表现为「只能改不能建」。
  // 与坑位 #77 / F2 / F5 同一 sepolicy 限制，只是站点不同；本文件是它的第 4 个站点。
  // 历史：0.13.3 曾以「上游 0.1.2-rc.1 已原生覆盖 rename 回退」为由退役 fs-local-index.js，
  // 但该结论对当前的 createIfAbsent 站点不成立（0.1.5-rc.1 实测：全文仅此一处 link 调用，
  // 且无任何 EACCES/EPERM/ENOTSUP 回退）——本补丁即补回该覆盖。
  // 不变量：Android private dir 的 EACCES 与 shared-storage/FUSE 的 ENOSYS，以及 EPERM/ENOTSUP，
  // 改用 O_EXCL 占位 + rename 等价实现 no-replace
  // （直接照抄 else 分支的裸 rename 会静默覆盖已存在目标，丢掉 link 的独占语义）。
  'fs-local-link-F8': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-fs-local/lib/index.js',
    scope: 'engine',
    check: (s) => {
      if (usesSharedFileOperations(s)) return hasDelegatedLinkFallback(s)
      const markerAt = s.indexOf('dsh-mobile link->rename fallback (F8)');
      const conditionAt = markerAt < 0 ? -1 : s.indexOf('if (!(error instanceof Error', markerAt);
      const conditionLine = conditionAt < 0 ? '' : s.slice(conditionAt, s.indexOf('\n', conditionAt));
      return s.includes('dsh-mobile exclusive create (F8)')
        && markerAt >= 0
        && s.includes('dshMobilePublishExclusive(')
        && conditionLine.includes('error.code === \"EACCES\" || error.code === \"EPERM\" || error.code === \"ENOTSUP\" || error.code === \"ENOSYS\"');
    },
    apply: (s) => {
      if (usesSharedFileOperations(s)) return patchDelegatedLinkFallback(s)
      // Android private dirs reject hard links with EACCES; shared-storage/FUSE may return ENOSYS.
      // Upgrade only the predicate in the F8 site's catch line; unrelated ENOSYS text is irrelevant.
      const markerAt = s.indexOf('dsh-mobile link->rename fallback (F8)');
      if (markerAt >= 0) {
        const conditionAt = s.indexOf('if (!(error instanceof Error', markerAt);
        const conditionEnd = conditionAt < 0 ? -1 : s.indexOf('\n', conditionAt);
        if (conditionAt < 0 || conditionEnd < 0) throw new Error('F8 upgrade predicate missing');
        const conditionLine = s.slice(conditionAt, conditionEnd);
        const oldPredicate = 'error.code === \"EACCES\" || error.code === \"EPERM\" || error.code === \"ENOTSUP\"';
        const newPredicate = oldPredicate + ' || error.code === \"ENOSYS\"';
        if (!conditionLine.includes(newPredicate)) {
          if (!conditionLine.includes(oldPredicate)) throw new Error('F8 upgrade predicate missing');
          s = s.slice(0, conditionAt) + replaceOnce(conditionLine, oldPredicate, newPredicate) + s.slice(conditionEnd);
        }
      }
      if (s.includes('dsh-mobile exclusive create (F8)')
        && s.includes('dsh-mobile link->rename fallback (F8)')
        && s.includes('dshMobilePublishExclusive(')) return s

      // ① 站点：createIfAbsent 的 link 失败分支（原文失败即抛，无回退）。
                  const SITE_OLD = [
        '\t\tif (options.createIfAbsent) try {',
        '\t\t\tawait linkFile(tempPath, absolutePath);',
        '\t\t} catch (error) {',
        '\t\t\tawait throwGuardedCreateFailure(error, absolutePath, displayPath, inspectPublicationTarget);',
        '\t\t}',
      ].join('\n')
      const SITE_NEW = [
        '\t\tif (options.createIfAbsent) try {',
        '\t\t\tawait linkFile(tempPath, absolutePath);',
        '\t\t} catch (error) {',
        '\t\t\t/* dsh-mobile link->rename fallback (F8): Android private EACCES and shared-storage/FUSE ENOSYS. */',
        '\t\t\tif (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOTSUP" || error.code === "ENOSYS"))) {',
        '\t\t\t\tawait throwGuardedCreateFailure(error, absolutePath, displayPath, inspectPublicationTarget);',
        '\t\t\t} else {',
        '\t\t\t\tawait dshMobilePublishExclusive(tempPath, absolutePath, displayPath, inspectPublicationTarget, internals);',
        '\t\t\t}',
        '\t\t}',
      ].join('\n')
      if (!s.includes(SITE_OLD)) throw new Error('fs-local-link 锚点未命中：createIfAbsent link 失败分支')
      s = replaceOnce(s, SITE_OLD, SITE_NEW)

      // ② 等价实现：O_EXCL 占位 + rename（保住 no-replace 语义）。
      const GUARD_TAIL = [
        '\tthrow new FsError(`cannot write "${displayPath}": ${errorMessage(error)}`, "FS_IO_ERROR", { cause: error });',
        '}',
      ].join('\n')
      const HELPER = [
        '',
        '/**',
        ' * dsh-mobile exclusive create (F8): Android private directories reject link(2) with EACCES,',
        ' * and shared-storage/FUSE may reject it with ENOSYS; createIfAbsent cannot rely on hard links.',
        ' * Re-implement it with an O_EXCL placeholder plus a rename, which keeps the semantics the hard',
        ' * link provided: the loser of a concurrent create gets EEXIST and reports the same',
        ' * "cannot overwrite existing" refusal, and a failed rename releases the placeholder so a',
        ' * zero-byte target never survives to make every later create lose the claim race.',
        ' * @param tempPath - the fully written and synced staging file to publish.',
        ' * @param absolutePath - destination that must not already exist.',
        ' * @param displayPath - user-facing path used by the refusal messages.',
        ' * @param inspectPublicationTarget - metadata probe used by the refusal path.',
        ' * @param internals - test hook for pinning the open/rename/rm primitives.',
        ' */',
        'async function dshMobilePublishExclusive(tempPath, absolutePath, displayPath, inspectPublicationTarget, internals = {}) {',
        '\tconst openFile = internals.openFile ?? open;',
        '\tconst renameFile = internals.renameFile ?? rename;',
        '\tconst removeFile = internals.removeFile ?? rm;',
        '\tlet guard;',
        '\ttry {',
        '\t\tguard = await openFile(absolutePath, "wx");',
        '\t} catch (error) {',
        '\t\t/* EEXIST and every other failure keep the caller\'s original refusal path. */',
        '\t\tawait throwGuardedCreateFailure(error, absolutePath, displayPath, inspectPublicationTarget);',
        '\t}',
        '\tawait guard.close();',
        '\ttry {',
        '\t\tawait renameFile(tempPath, absolutePath);',
        '\t} catch (error) {',
        '\t\t/* Release the placeholder: a leftover zero-byte target would win every later claim. */',
        '\t\tawait removeFile(absolutePath, { force: true }).catch(() => {});',
        '\t\tthrow error;',
        '\t}',
        '}',
      ].join('\n')
      const GUARD_TAIL_NEW = GUARD_TAIL + '\n' + HELPER
      if (!s.includes(GUARD_TAIL)) throw new Error('fs-local-link 锚点未命中：throwGuardedCreateFailure 收尾')
      s = replaceOnce(s, GUARD_TAIL, GUARD_TAIL_NEW)

      if (!s.includes('dsh-mobile exclusive create (F8)') || !s.includes('dshMobilePublishExclusive(')) {
        throw new Error('fs-local-link 复核失败——不写回')
      }
      return s
    },
  },

  // ── spj-migration-link-F5：会话迁移发布的 link(2) 回退（2026-09-11 apk issue #154，scope=engine）──
  // 根因：0.1.5 起会话格式推到 v3，旧会话（header version:0）首次打开必走 v0→v3 迁移，最后一步
  // publishCurrentExclusive() 用 link(2) 原子发布；Android 应用域 SELinux 拒绝 hardlink（EACCES，
  // denial 被 dontaudit 静默）→ 升级前写入的会话全部打不开。同文件 materialize 路径早有同款回退，
  // 此处漏打（运行期 asset 亦只覆盖了后者）。
  // 不变量：link 在 EACCES/EPERM/ENOTSUP 下改用模块顶层导入的 rename 发布（internals.fs 不暴露 rename）。
  'spj-migration-link-F5': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js',
    scope: 'engine',
    check: (s) => (s.match(/dsh-mobile link->rename fallback/g) || []).length === 2,
    apply: (s) => {
      if ((s.match(/dsh-mobile link->rename fallback/g) || []).length === 2) return s
      const IMPORT_OLD = 'import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, truncate } from "node:fs/promises";'
      const IMPORT_NEW = 'import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, truncate } from "node:fs/promises";'
      if (s.includes(IMPORT_OLD)) s = replaceOnce(s, IMPORT_OLD, IMPORT_NEW)
      else if (!s.includes('realpath, rename, rm')) throw new Error('spj-migration-link 锚点未命中：import rename')
      const FALLBACK = (from, to) => [
        'await link(' + from + ', ' + to + ').catch(async (error) => {',
        '\t/* dsh-mobile link->rename fallback: Android app-private dirs reject link(2) (EACCES). */',
        '\tif (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOTSUP"))) throw error;',
        '\tawait rename(' + from + ', ' + to + ');',
        '});',
      ].join('\n')
      const A_OLD = '\t\t\tawait link(tmp, finalPath);'
      if (!s.includes(A_OLD)) throw new Error('spj-migration-link 锚点未命中：materialize link(tmp, finalPath)')
      s = replaceOnce(s, A_OLD, '\t\t\t' + FALLBACK('tmp', 'finalPath').split('\n').join('\n\t\t\t'))
      const B_OLD = [
        '\t\tif (isEEXIST(error)) return false;',
        '\t\t/* v8 ignore next -- the filesystem error is already complete. */',
        '\t\tthrow error;',
        '\t}',
        '\tawait syncDirectory(dirname(currentPath), internals);',
      ].join('\n')
      const B_NEW = [
        '\t\tif (isEEXIST(error)) return false;',
        '\t\t/* dsh-mobile link->rename fallback: Android app-private dirs reject link(2) (EACCES). */',
        '\t\tif (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOTSUP"))) throw error;',
        '\t\tawait rename(staged, currentPath);',
        '\t}',
        '\tawait syncDirectory(dirname(currentPath), internals);',
      ].join('\n')
      if (!s.includes(B_OLD)) throw new Error('spj-migration-link 锚点未命中：publishCurrentExclusive catch 块')
      s = replaceOnce(s, B_OLD, B_NEW)
      if ((s.match(/dsh-mobile link->rename fallback/g) || []).length !== 2) throw new Error('spj-migration-link 复核失败——不写回')
      return s
    },
  },

  // ── publish-exclusive-F7：找回发布独占语义 + 失败回收（2026-09-12 apk issue #170 / FX-207.1+207.2，scope=engine）──
  // F5 用 rename 回退修「旧会话打不开」，但 rename 会**静默替换**已存在的目标，于是上游的
  // isEEXIST → return false（唯一创建语义）在 Android 上成了死代码：并发发布同一会话/同一日志时
  // 双方都成功，后者覆盖前者已追加的事件（历史静默缺失）。
  // 修法：O_EXCL 原子占位抽成模块级小函数 dshMobileClaimExclusive()，**F5 的两个站点共用**——
  //   ① publish 站（publishCurrentExclusive，rename 之前）：占位成功=我们赢，输家得到 EEXIST 并
  //      return false，与 link 路径完全同语义；rename 随后替换的是我们自己刚占的位。
  //   ② materialize 站（materializePosix 的 link 回退）：同一函数占位；输家得到 EEXIST 并抛出
  //      （该站上游只有抛错通道：persistBatch() 把任何 resolve 当成 materialized，返回 false 会变成
  //      静默无操作），不静默覆盖。
  // 两站占位成功后若 rename 失败（IO 错/权限），必须 unlink 回收占位（dshMobileReleaseClaim）——
  // 否则留下 0 字节目标：它会被当成「已存在」让之后每次发布都输掉占位竞争，且被读日志侧当成损坏文件。
  // E-3：不得只给 F7 的 publish 站打补丁——两站共用同一小函数，任一站漏了就等于没修。
  'publish-exclusive-F7': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile exclusive publish (F7)')
      && s.includes('dsh-mobile exclusive materialize (F7)')
      && (s.match(/dshMobileClaimExclusive\(/g) || []).length >= 3
      // 0.14.0-preview 实锤（review C1）：v1 双占位形态既满足上面的 marker/计数，又恒恒失败——
      // 必须显式判为未收敛，否则「已应用」的幂等判定会把坏文件永远留在原地。
      && !s.includes(F7_LEGACY_INLINE),
    apply: (s) => {
      // ⓪ 收敛 v1 双占位形态（0.14.0-preview 坏资产的修复必由路径；无该形态则 no-op）。
      //    边界 = 旧块注释起、到紧随其后的 helper 占位调用止；helper 占位调用是 v2 正确形态，保留。
      if (s.includes(F7_LEGACY_INLINE)) {
        const markIdx = s.indexOf(F7_LEGACY_INLINE)
        let legacyStart = s.lastIndexOf('/* dsh-mobile exclusive publish (F7)', markIdx)
        // 把旧块注释行前的缩进一并切除（v1 插入的注释带多余 tab；留下会让收敛输出与快照构建差 2 字节）
        while (legacyStart > 0 && (s[legacyStart - 1] === '\t' || s[legacyStart - 1] === ' ')) legacyStart -= 1
        const legacyEndMark = s.indexOf('if (!(await dshMobileClaimExclusive(currentPath))) return false;', markIdx)
        if (legacyStart < 0 || legacyEndMark < 0) {
          throw new Error('publish-exclusive 收敛失败：v1 双占位块边界未命中（人工核对 publishCurrentExclusive）')
        }
        // 切到「占位调用行行首」为止——切点已含该行原有缩进（坏资产里就是规范的 \t\t）→ 右半原样接回。
        // 校验该行缩进为规范 \t\t，否则收敛输出与快照构建不会逐字节一致（宁抛错不写差异字节）。
        let legacyEnd = legacyEndMark
        while (legacyEnd > 0 && s[legacyEnd - 1] !== '\n') legacyEnd -= 1
        if (!s.startsWith('\t\tif (!(await dshMobileClaimExclusive(currentPath))) return false;', legacyEnd)) {
          throw new Error('publish-exclusive 收敛失败：占位调用行缩进非 \\t\\t（人工核对）')
        }
        const region = s.slice(legacyStart, legacyEnd)
        if (!region.includes(F7_LEGACY_INLINE) || region.includes('dshMobileReleaseClaim')) {
          throw new Error('publish-exclusive 收敛失败：v1 双占位块区间含非预期内容')
        }
        s = s.slice(0, legacyStart) + s.slice(legacyEnd)
      }
      if (s.includes('dsh-mobile exclusive materialize (F7)')
        && (s.match(/dshMobileClaimExclusive\(/g) || []).length >= 3
        && !s.includes(F7_LEGACY_INLINE)) return s
      const MARK = '/* dsh-mobile link->rename fallback: Android app-private dirs reject link(2) (EACCES). */'
      const idx = s.indexOf(MARK, s.indexOf('isEEXIST(error)) return false;'))
      // 锚点缺失 = 目标文件不是 F5 打过补丁的那份（例如补丁测试用的合成夹具）→ 不改写直接返回。
      // 强制力不靠这里抛错：装配后的快照有 overlay marker 门禁（F7 marker 缺席即拒打包），
      // 所以「真树上锚点没命中」仍然会被拦住，而合成夹具不会误伤。
      if (idx < 0) return s
      const RENAME_PUBLISH = 'await rename(staged, currentPath);'
      const RENAME_MATERIALIZE = 'await rename(tmp, finalPath);'
      const relPublish = s.indexOf(RENAME_PUBLISH, idx)
      const relMaterialize = s.indexOf(RENAME_MATERIALIZE, idx)
      if (relPublish < 0 || relMaterialize < 0) return s

      // unlink 导入（F5 只补了 rename；internals.fs 不暴露 unlink）
      const IMPORT_OLD = 'rename, rm, stat, truncate } from "node:fs/promises";'
      const IMPORT_NEW = 'rename, rm, stat, truncate, unlink } from "node:fs/promises";'
      if (s.includes(IMPORT_NEW)) { /* 幂等 */ }
      else if (s.includes(IMPORT_OLD)) s = replaceOnce(s, IMPORT_OLD, IMPORT_NEW)
      else throw new Error('publish-exclusive 锚点未命中：import unlink（F5 的 rename 导入形态已变）')

      // 模块级小函数：O_EXCL 原子占位 + 失败回收（两站共用同一份实现）
      const HELPERS = [
        '/* dsh-mobile exclusive publish (F7): rename() silently replaces an existing target, so the',
        '   EEXIST semantics link(2) gave us would vanish. Claim the destination with O_EXCL first:',
        '   the winner keeps the claim, the loser gets EEXIST and reports false exactly like the link',
        '   path. Cross-process exclusivity now rests on this atomic claim alone — that is the',
        '   consequence of flock-android-F3 stubbing the writer lock out on Android, and of link(2)',
        '   being unavailable in the app-private domain. */',
        'async function dshMobileClaimExclusive(targetPath) {',
        '\ttry {',
        '\t\tconst claim = await open(targetPath, "wx");',
        '\t\tawait claim.close();',
        '\t\treturn true;',
        '\t} catch (claimError) {',
        '\t\tif (isEEXIST(claimError)) return false;',
        '\t\tthrow claimError;',
        '\t}',
        '}',
        '/* dsh-mobile exclusive publish reclaim (F7): a failed publish must not leave the O_EXCL',
        '   placeholder behind — a 0-byte target reads as a live log, makes every later publisher lose',
        '   the claim race, and can be mistaken for a corrupt session file. Best-effort: the original',
        '   publish error still propagates. */',
        'async function dshMobileReleaseClaim(targetPath) {',
        '\tawait unlink(targetPath).catch(() => {});',
        '}',
        '',
      ].join('\n')
      const ANCHOR_FN = 'async function publishCurrentExclusive(staged, currentPath, internals) {'
      const fnIdx = s.indexOf(ANCHOR_FN)
      if (fnIdx < 0) throw new Error('publish-exclusive 锚点未命中：publishCurrentExclusive 函数头')
      if (!s.includes('async function dshMobileClaimExclusive(')) {
        s = s.slice(0, fnIdx) + HELPERS + s.slice(fnIdx)
      }

      // 站①：publishCurrentExclusive —— 占位失败 return false；rename 失败回收
      const PUBLISH_OLD = '\t\tawait rename(staged, currentPath);'
      const PUBLISH_NEW = [
        '\t\tif (!(await dshMobileClaimExclusive(currentPath))) return false;',
        '\t\ttry {',
        '\t\t\tawait rename(staged, currentPath);',
        '\t\t} catch (publishError) {',
        '\t\t\tawait dshMobileReleaseClaim(currentPath);',
        '\t\t\tthrow publishError;',
        '\t\t}',
      ].join('\n')
      // 重新定位（helpers 插入后索引变化）
      if (!s.includes('if (!(await dshMobileClaimExclusive(currentPath))) return false;')) {
        const pubIdx = s.indexOf(PUBLISH_OLD, s.indexOf(ANCHOR_FN))
        if (pubIdx < 0) throw new Error('publish-exclusive 锚点未命中：publish 站 rename(staged, currentPath)')
        s = s.slice(0, pubIdx) + PUBLISH_NEW + s.slice(pubIdx + PUBLISH_OLD.length)
      }

      // 站②：materializePosix —— 同一占位函数；输家得 EEXIST 抛出（不静默覆盖）；rename 失败回收
      const MAT_OLD = '\t\t\tawait rename(tmp, finalPath);'
      const MAT_NEW = [
        '\t\t\tif (!(await dshMobileClaimExclusive(finalPath))) {',
        '\t\t\t\t/* dsh-mobile exclusive materialize (F7): another publisher owns this log. The link',
        '\t\t\t\t   path surfaces EEXIST by throwing and persistBatch() treats any resolve as',
        '\t\t\t\t   materialized, so the loser must throw here too — never rename over the winner. */',
        '\t\t\t\tthrow Object.assign(new Error("dsh-mobile exclusive materialize: target already exists"), { code: "EEXIST" });',
        '\t\t\t}',
        '\t\t\ttry {',
        '\t\t\t\tawait rename(tmp, finalPath);',
        '\t\t\t} catch (materializeError) {',
        '\t\t\t\tawait dshMobileReleaseClaim(finalPath);',
        '\t\t\t\tthrow materializeError;',
        '\t\t\t}',
      ].join('\n')
      const matIdx = s.indexOf(MAT_OLD, s.indexOf(ANCHOR_FN))
      if (matIdx < 0 && !s.includes('dsh-mobile exclusive materialize (F7)')) {
        throw new Error('publish-exclusive 锚点未命中：materialize 站 rename(tmp, finalPath)')
      }
      if (!s.includes('dsh-mobile exclusive materialize (F7)')) {
        s = s.slice(0, matIdx) + MAT_NEW + s.slice(matIdx + MAT_OLD.length)
      }

      if (!s.includes('dsh-mobile exclusive publish (F7)') || !s.includes('dsh-mobile exclusive materialize (F7)')
        || (s.match(/dshMobileClaimExclusive\(/g) || []).length < 3 || s.includes(F7_LEGACY_INLINE)) {
        throw new Error('publish-exclusive 复核失败——不写回')
      }
      return s
    },
  },

  // ── spj-compaction-dedup-C5：compaction 双写/三写物理去重（2026-11-25 存储审计 #5，scope=engine）──
  // 根因：compaction 先写 compaction/summary（内含 summary 且常带完整相同的 rawOutput），紧接着写
  // source.kind === "compact-checkpoint" 的 user/message（content = [preamble, ...summary, closeTag]），
  // 同一摘要文本在磁盘上物理落盘 2x-3x。
  // 修法：在 session-persistence-jsonl 物理编码/解码边界做无损引用的双向转换：
  //   ① compaction/summary 若 rawOutput 与 summary deepStrictEqual，物理行省略 rawOutput 并标记
  //      dshCompactDedup: { rawOutputSameAsSummary: true }；
  //   ② user/message 若 source.kind === "compact-checkpoint" 且同一日志/已提交批次内已确认同
  //      compactionId 的 summary、且 content 恰好为 [head, ...summary, tail]，物理行仅保留
  //      [head, tail] + dshCompactCheckpointRef: compactionId；
  //   ③ SessionLogScanner / MigratingJsonlRows 在 JSON.parse 之后、assertV4RowAdmission / decodeRow
  //      之前按 compactionId 透明重建 rawOutput 与 checkpoint content，历史未去重事件原样兼容。
  'spj-compaction-dedup-C5': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile compaction dedup (C5)')
      && s.includes('function dshMobileDeduplicateCompactionEncoded(')
      && s.includes('function dshMobileHydrateCompactionRow(')
      && s.includes('dshMobileHydrateCompactionRow(decoded, this.dshCompactionSummaries)')
      && s.includes('dshMobileHydrateCompactionRow(row, this.dshCompactionSummaries)'),
    apply: (s) => {
      if (s.includes('dsh-mobile compaction dedup (C5)')
        && s.includes('function dshMobileDeduplicateCompactionEncoded(')
        && s.includes('function dshMobileHydrateCompactionRow(')) return s

      // 1. Handle state: store committed compaction summaries on JsonlSessionHandle
      const HANDLE_CTOR_OLD = [
        '\tconstructor(storage, id, header, access, state, lease) {',
        '\t\tthis.storage = storage;',
      ].join('\n')
      const HANDLE_CTOR_NEW = [
        '\tcompactionSummaries = /* @__PURE__ */ new Map();',
        '\tconstructor(storage, id, header, access, state, lease) {',
        '\t\tthis.storage = storage;',
        '\t\tif (Array.isArray(state?.primed?.events)) dshMobileCollectCompactionSummaries(state.primed.events, this.compactionSummaries);',
      ].join('\n')
      if (!s.includes(HANDLE_CTOR_OLD)) throw new Error('spj-compaction-dedup anchor missing: handle ctor')
      s = replaceOnce(s, HANDLE_CTOR_OLD, HANDLE_CTOR_NEW)

      // 2. Wire committed summaries through persistContiguous -> persistBatch -> encodeEventBatch
      const PERSIST_CONTIGUOUS_OLD = [
        '\t\tawait this.storage.persistBatch(this.header, batch, this.state.materialized, this.state.inheritedEventCount);',
        '\t\tthis.state.materialized = true;',
      ].join('\n')
      const PERSIST_CONTIGUOUS_NEW = [
        '\t\tawait this.storage.persistBatch(this.header, batch, this.state.materialized, this.state.inheritedEventCount, this.compactionSummaries);',
        '\t\tdshMobileCollectCompactionSummaries(batch, this.compactionSummaries);',
        '\t\tthis.state.materialized = true;',
      ].join('\n')
      if (!s.includes(PERSIST_CONTIGUOUS_OLD)) throw new Error('spj-compaction-dedup anchor missing: persistContiguous')
      s = replaceOnce(s, PERSIST_CONTIGUOUS_OLD, PERSIST_CONTIGUOUS_NEW)

      // 3. Dedup helpers + eventLines/eventLine
      const EVENT_LINES_OLD = [
        'function eventLines(events) {',
        '\treturn events.map(eventLine).join("\\n");',
        '}',
        '/**',
        '* Serialize one current event as one JSONL record without its trailing newline.',
        '* @param event - current event to encode.',
        '* @returns one physical JSON record.',
        '*/',
        'function eventLine(event) {',
        '\treturn JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(event));',
        '}',
      ].join('\n')
      const EVENT_LINES_NEW = [
        '/* dsh-mobile compaction dedup (C5): avoid writing duplicate summary copies across compaction/summary.rawOutput and checkpoint user/message. */',
        'function dshMobileCollectCompactionSummaries(events, targetMap) {',
        '\tif (!Array.isArray(events)) return targetMap;',
        '\tfor (const event of events) {',
        '\t\tif (!event || event.type !== "compaction/summary") continue;',
        '\t\tconst data = event.data;',
        '\t\tif (data && typeof data === "object" && !Array.isArray(data) && typeof data.compactionId === "string" && Array.isArray(data.summary)) {',
        '\t\t\ttargetMap.set(data.compactionId, data.summary);',
        '\t\t}',
        '\t}',
        '\treturn targetMap;',
        '}',
        'function dshMobileDeduplicateCompactionEncoded(encoded, compactionSummaries) {',
        '\tif (!encoded || typeof encoded !== "object" || Array.isArray(encoded)) return encoded;',
        '\tconst data = encoded.data;',
        '\tif (!data || typeof data !== "object" || Array.isArray(data)) return encoded;',
        '\tif (encoded.type === "compaction/summary") {',
        '\t\tconst cid = data.compactionId;',
        '\t\tconst summary = data.summary;',
        '\t\tif (typeof cid === "string" && Array.isArray(summary)) {',
        '\t\t\tif (compactionSummaries) compactionSummaries.set(cid, summary);',
        '\t\t\tif (data.rawOutput !== void 0 && isDeepStrictEqual(data.rawOutput, summary)) {',
        '\t\t\t\tconst nextData = { ...data };',
        '\t\t\t\tdelete nextData.rawOutput;',
        '\t\t\t\tnextData.dshCompactDedup = { rawOutputSameAsSummary: true };',
        '\t\t\t\treturn { ...encoded, data: nextData };',
        '\t\t\t}',
        '\t\t}',
        '\t\treturn encoded;',
        '\t}',
        '\tif (encoded.type === "user/message" && compactionSummaries) {',
        '\t\tconst source = data.source;',
        '\t\tif (source && typeof source === "object" && source.kind === "compact-checkpoint" && typeof source.compactionId === "string") {',
        '\t\t\tconst knownSummary = compactionSummaries.get(source.compactionId);',
        '\t\t\tconst content = data.content;',
        '\t\t\tif (knownSummary !== void 0 && Array.isArray(content) && content.length === knownSummary.length + 2',
        '\t\t\t\t&& content[0] && typeof content[0] === "object" && content[0].type === "text"',
        '\t\t\t\t&& content[content.length - 1] && typeof content[content.length - 1] === "object" && content[content.length - 1].type === "text"',
        '\t\t\t\t&& isDeepStrictEqual(content.slice(1, -1), knownSummary)) {',
        '\t\t\t\treturn {',
        '\t\t\t\t\t...encoded,',
        '\t\t\t\t\tdata: {',
        '\t\t\t\t\t\t...data,',
        '\t\t\t\t\t\tcontent: [content[0], content[content.length - 1]],',
        '\t\t\t\t\t\tdshCompactCheckpointRef: source.compactionId',
        '\t\t\t\t\t}',
        '\t\t\t\t};',
        '\t\t\t}',
        '\t\t}',
        '\t}',
        '\treturn encoded;',
        '}',
        'function dshMobileHydrateCompactionRow(row, compactionSummaries) {',
        '\tif (!row || typeof row !== "object" || Array.isArray(row)) return row;',
        '\tconst data = row.data;',
        '\tif (!data || typeof data !== "object" || Array.isArray(data)) return row;',
        '\tif (row.type === "compaction/summary") {',
        '\t\tif (data.dshCompactDedup !== void 0) {',
        '\t\t\tif (!Array.isArray(data.summary)) throw new Error("corrupt compact-dedup compaction/summary record");',
        '\t\t\tconst nextData = { ...data };',
        '\t\t\tif (data.dshCompactDedup && data.dshCompactDedup.rawOutputSameAsSummary === true && nextData.rawOutput === void 0) {',
        '\t\t\t\tnextData.rawOutput = structuredClone(data.summary);',
        '\t\t\t}',
        '\t\t\tdelete nextData.dshCompactDedup;',
        '\t\t\trow.data = nextData;',
        '\t\t}',
        '\t\tif (typeof row.data.compactionId === "string" && Array.isArray(row.data.summary)) {',
        '\t\t\tcompactionSummaries.set(row.data.compactionId, row.data.summary);',
        '\t\t}',
        '\t\treturn row;',
        '\t}',
        '\tif (row.type === "user/message" && data.dshCompactCheckpointRef !== void 0) {',
        '\t\tconst cid = data.dshCompactCheckpointRef;',
        '\t\tconst knownSummary = typeof cid === "string" ? compactionSummaries.get(cid) : void 0;',
        '\t\tif (knownSummary === void 0 || !Array.isArray(data.content) || data.content.length !== 2) {',
        '\t\t\tthrow new Error(`corrupt compaction checkpoint reference "${String(cid)}"`);',
        '\t\t}',
        '\t\tconst nextData = {',
        '\t\t\t...data,',
        '\t\t\tcontent: [data.content[0], ...structuredClone(knownSummary), data.content[1]]',
        '\t\t};',
        '\t\tdelete nextData.dshCompactCheckpointRef;',
        '\t\trow.data = nextData;',
        '\t}',
        '\treturn row;',
        '}',
        'function eventLines(events, committedSummaries) {',
        '\tconst workingSummaries = new Map(committedSummaries);',
        '\treturn events.map((event) => eventLine(event, workingSummaries)).join("\\n");',
        '}',
        '/**',
        '* Serialize one current event as one JSONL record without its trailing newline.',
        '* @param event - current event to encode.',
        '* @param compactionSummaries - optional per-log compaction summary table.',
        '* @returns one physical JSON record.',
        '*/',
        'function eventLine(event, compactionSummaries) {',
        '\treturn JSON.stringify(dshMobileDeduplicateCompactionEncoded(sessionFormatCatalog.encodeCurrentEvent(event), compactionSummaries));',
        '}',
      ].join('\n')
      if (!s.includes(EVENT_LINES_OLD)) throw new Error('spj-compaction-dedup anchor missing: eventLines')
      s = replaceOnce(s, EVENT_LINES_OLD, EVENT_LINES_NEW)

      // 4. SessionLogScanner hydration before assertV4RowAdmission / decodeRow
      const SCANNER_FIELDS_OLD = [
        '\tinputBytes;',
        '\tcommittedBytes;',
      ].join('\n')
      const SCANNER_FIELDS_NEW = [
        '\tinputBytes;',
        '\tcommittedBytes;',
        '\tdshCompactionSummaries = /* @__PURE__ */ new Map();',
      ].join('\n')
      if (!s.includes(SCANNER_FIELDS_OLD)) throw new Error('spj-compaction-dedup anchor missing: SessionLogScanner fields')
      s = replaceOnce(s, SCANNER_FIELDS_OLD, SCANNER_FIELDS_NEW)

      const SCANNER_DECODE_OLD = [
        '\t\ttry {',
        '\t\t\tassertV4RowAdmission(decoded, KNOWN_SESSION_EVENT_TYPES);',
        '\t\t} catch (error) {',
        '\t\t\tif (error instanceof SessionFormatUnsupportedMigrationError$1) throw new SessionFormatUnsupportedError(error.message);',
        '\t\t\tthrow error;',
        '\t\t}',
        '\t\tif (this.issue !== void 0) {',
        '\t\t\tif (typeof decoded === "object" && decoded !== null && decoded.type === "turn/end") throw this.issue;',
        '\t\t\treturn;',
        '\t\t}',
        '\t\ttry {',
        '\t\t\tthis.restore.decodeRow(decoded);',
      ].join('\n')
      const SCANNER_DECODE_NEW = [
        '\t\tlet hydrationError;',
        '\t\ttry {',
        '\t\t\tdshMobileHydrateCompactionRow(decoded, this.dshCompactionSummaries);',
        '\t\t} catch (error) {',
        '\t\t\thydrationError = error instanceof Error ? error : new Error(String(error));',
        '\t\t}',
        '\t\ttry {',
        '\t\t\tassertV4RowAdmission(decoded, KNOWN_SESSION_EVENT_TYPES);',
        '\t\t} catch (error) {',
        '\t\t\tif (error instanceof SessionFormatUnsupportedMigrationError$1) throw new SessionFormatUnsupportedError(error.message);',
        '\t\t\tthrow error;',
        '\t\t}',
        '\t\tif (this.issue !== void 0) {',
        '\t\t\tif (typeof decoded === "object" && decoded !== null && decoded.type === "turn/end") throw this.issue;',
        '\t\t\treturn;',
        '\t\t}',
        '\t\ttry {',
        '\t\t\tif (hydrationError !== void 0) throw hydrationError;',
        '\t\t\tthis.restore.decodeRow(decoded);',
      ].join('\n')
      if (!s.includes(SCANNER_DECODE_OLD)) throw new Error('spj-compaction-dedup anchor missing: SessionLogScanner decodeRow')
      s = replaceOnce(s, SCANNER_DECODE_OLD, SCANNER_DECODE_NEW)

      // 5. MigratingJsonlRows hydration
      const MIG_ROWS_OLD = [
        '\trowIndex = 0;',
        '\tissue;',
        '\tconstructor(restore) {',
      ].join('\n')
      const MIG_ROWS_NEW = [
        '\trowIndex = 0;',
        '\tissue;',
        '\tdshCompactionSummaries = /* @__PURE__ */ new Map();',
        '\tconstructor(restore) {',
      ].join('\n')
      if (!s.includes(MIG_ROWS_OLD)) throw new Error('spj-compaction-dedup anchor missing: MigratingJsonlRows fields')
      s = replaceOnce(s, MIG_ROWS_OLD, MIG_ROWS_NEW)

      const MIG_CONSUME_OLD = [
        '\t\tif (this.issue !== void 0) {',
        '\t\t\tif (typeof row === "object" && row !== null && row.type === "turn/end") throw this.issue;',
        '\t\t\treturn;',
        '\t\t}',
        '\t\tthis.restore.decodeRow(row);',
      ].join('\n')
      const MIG_CONSUME_NEW = [
        '\t\tif (this.issue !== void 0) {',
        '\t\t\tif (typeof row === "object" && row !== null && row.type === "turn/end") throw this.issue;',
        '\t\t\treturn;',
        '\t\t}',
        '\t\tdshMobileHydrateCompactionRow(row, this.dshCompactionSummaries);',
        '\t\tthis.restore.decodeRow(row);',
      ].join('\n')
      if (!s.includes(MIG_CONSUME_OLD)) throw new Error('spj-compaction-dedup anchor missing: MigratingJsonlRows consume')
      s = replaceOnce(s, MIG_CONSUME_OLD, MIG_CONSUME_NEW)

      // 6. encodeMigrationRows dedup
      const ENCODE_MIG_OLD = [
        'async function* encodeMigrationRows(artifact, format, signal) {',
        '\tsignal?.throwIfAborted();',
        '\tlet lines = [];',
        '\tlet bytes = 0;',
        '\tfor (const value of artifact.events) {',
        '\t\tconst line = `${stringifyJson(format.encodeEvent(value), `migrated Session event ${value.seq}`)}`;',
      ].join('\n')
      // Wait: line 1924 has trailing \n in template literal: `\n`}` - let's match exact line 1924!
      const ENCODE_MIG_EXACT_OLD = [
        'async function* encodeMigrationRows(artifact, format, signal) {',
        '\tsignal?.throwIfAborted();',
        '\tlet lines = [];',
        '\tlet bytes = 0;',
        '\tfor (const value of artifact.events) {',
        '\t\tconst line = `${stringifyJson(format.encodeEvent(value), `migrated Session event ${value.seq}`)}\\n`;',
      ].join('\n')
      const ENCODE_MIG_EXACT_NEW = [
        'async function* encodeMigrationRows(artifact, format, signal) {',
        '\tsignal?.throwIfAborted();',
        '\tconst compactionSummaries = /* @__PURE__ */ new Map();',
        '\tlet lines = [];',
        '\tlet bytes = 0;',
        '\tfor (const value of artifact.events) {',
        '\t\tconst encoded = dshMobileDeduplicateCompactionEncoded(format.encodeEvent(value), compactionSummaries);',
        '\t\tconst line = `${stringifyJson(encoded, `migrated Session event ${value.seq}`)}\\n`;',
      ].join('\n')
      if (!s.includes(ENCODE_MIG_EXACT_OLD)) throw new Error('spj-compaction-dedup anchor missing: encodeMigrationRows')
      s = replaceOnce(s, ENCODE_MIG_EXACT_OLD, ENCODE_MIG_EXACT_NEW)

      // 7. Pass compactionSummaries from persistBatch -> appendLines -> encodeEventBatch
      const PERSIST_BATCH_OLD = [
        '\tasync persistBatch(header, events, isMaterialized, inheritedEventCount) {',
        '\t\tthis.coldLogMemo.delete(header.id);',
        '\t\tawait this.ensureRootEncoding();',
        '\t\tif (isMaterialized) await this.appendLines(header, events);',
      ].join('\n')
      const PERSIST_BATCH_NEW = [
        '\tasync persistBatch(header, events, isMaterialized, inheritedEventCount, compactionSummaries) {',
        '\t\tthis.coldLogMemo.delete(header.id);',
        '\t\tawait this.ensureRootEncoding();',
        '\t\tif (isMaterialized) await this.appendLines(header, events, compactionSummaries);',
      ].join('\n')
      if (!s.includes(PERSIST_BATCH_OLD)) throw new Error('spj-compaction-dedup anchor missing: persistBatch')
      s = replaceOnce(s, PERSIST_BATCH_OLD, PERSIST_BATCH_NEW)

      const ENCODE_BATCH_OLD = [
        '\tasync encodeEventBatch(events) {',
        '\t\tconst body = eventLines(events) + "\\n";',
        '\t\treturn this.compression === "zstd" ? compressZstdFrame(body) : body;',
        '\t}',
      ].join('\n')
      const ENCODE_BATCH_NEW = [
        '\tasync encodeEventBatch(events, compactionSummaries) {',
        '\t\tconst body = eventLines(events, compactionSummaries) + "\\n";',
        '\t\treturn this.compression === "zstd" ? compressZstdFrame(body) : body;',
        '\t}',
      ].join('\n')
      if (!s.includes(ENCODE_BATCH_OLD)) throw new Error('spj-compaction-dedup anchor missing: encodeEventBatch')
      s = replaceOnce(s, ENCODE_BATCH_OLD, ENCODE_BATCH_NEW)

      const APPEND_LINES_OLD = [
        '\tasync appendLines(meta, events) {',
        '\t\tconst content = await this.encodeEventBatch(events);',
      ].join('\n')
      const APPEND_LINES_NEW = [
        '\tasync appendLines(meta, events, compactionSummaries) {',
        '\t\tconst content = await this.encodeEventBatch(events, compactionSummaries);',
      ].join('\n')
      if (!s.includes(APPEND_LINES_OLD)) throw new Error('spj-compaction-dedup anchor missing: appendLines')
      s = replaceOnce(s, APPEND_LINES_OLD, APPEND_LINES_NEW)

      if (!s.includes('dsh-mobile compaction dedup (C5)')
        || !s.includes('function dshMobileDeduplicateCompactionEncoded(')
        || !s.includes('function dshMobileHydrateCompactionRow(')) {
        throw new Error('spj-compaction-dedup-C5 verification failed')
      }
      return s
    },
  },

  // ── sqlite-storage-wal-vacuum-S1：storage-sqlite WAL/freelist 有界回收（2026-11-25 存储审计 #6，scope=engine）──
  'sqlite-storage-wal-vacuum-S1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile sqlite storage maintenance (S1)')
      && s.includes('function dshMobileMaintainStorageSqlite(')
      && s.includes('PRAGMA auto_vacuum = INCREMENTAL')
      && s.includes('PRAGMA wal_checkpoint(TRUNCATE)'),
    apply: (s) => {
      if (s.includes('dsh-mobile sqlite storage maintenance (S1)')
        && s.includes('function dshMobileMaintainStorageSqlite(')) return s

      const CFG_OLD = [
        'function configureDatabase(db, path, journalMode) {',
        '\tdb.exec("PRAGMA foreign_keys = ON");',
        '\tdb.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`);',
        '\tconst { user_version: onDisk } = db.prepare("PRAGMA user_version").get();',
        '\tif (onDisk !== 0 && onDisk !== 1) throw new StorageError("version-mismatch", `storage database at "${path}" has schema version ${onDisk}, incompatible with this build (1)`);',
      ].join('\n')
      const CFG_NEW = [
        '/* dsh-mobile sqlite storage maintenance (S1): bounded incremental_vacuum and WAL checkpoint on disk DBs. */',
        'function dshMobileIsDiskSqlite(db) {',
        '\ttry {',
        '\t\tconst mainDb = db.prepare("PRAGMA database_list").all().find((row) => row.name === "main");',
        '\t\treturn typeof mainDb?.file === "string" && mainDb.file.length > 0;',
        '\t} catch {',
        '\t\treturn false;',
        '\t}',
        '}',
        'function dshMobileMaintainStorageSqlite(db, journalMode, forceTruncate = false) {',
        '\tif (!db || !dshMobileIsDiskSqlite(db)) return;',
        '\ttry {',
        '\t\tconst freelist = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0);',
        '\t\tif (forceTruncate && freelist > 0) db.exec("PRAGMA incremental_vacuum");',
        '\t\telse if (freelist >= 64) db.exec("PRAGMA incremental_vacuum(64)");',
        '\t\tif (journalMode === "wal") {',
        '\t\t\tdb.exec(forceTruncate ? "PRAGMA wal_checkpoint(TRUNCATE)" : "PRAGMA wal_checkpoint(PASSIVE)");',
        '\t\t}',
        '\t} catch {}',
        '}',
        'function configureDatabase(db, path, journalMode) {',
        '\tdb.exec("PRAGMA foreign_keys = ON");',
        '\tif (path !== ":memory:") {',
        '\t\tconst { user_version: preVersion } = db.prepare("PRAGMA user_version").get();',
        '\t\tif (preVersion === 0) try { db.exec("PRAGMA auto_vacuum = INCREMENTAL"); } catch {}',
        '\t}',
        '\tdb.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`);',
        '\tconst { user_version: onDisk } = db.prepare("PRAGMA user_version").get();',
        '\tif (onDisk !== 0 && onDisk !== 1) throw new StorageError("version-mismatch", `storage database at "${path}" has schema version ${onDisk}, incompatible with this build (1)`);',
        '\tif (path !== ":memory:" && journalMode === "wal") db.exec("PRAGMA wal_autocheckpoint = 256");',
      ].join('\n')
      if (!s.includes(CFG_OLD)) throw new Error('sqlite-storage-wal-vacuum-S1 anchor missing: configureDatabase')
      s = replaceOnce(s, CFG_OLD, CFG_NEW)

      const DEL_OLD = [
        '\tdeleteRecords(table, keys) {',
        '\t\treturn this.settle(() => {',
        '\t\t\tconst remove = this.statementsFor(table).remove;',
        '\t\t\tif (keys.length === 0) return;',
        '\t\t\tthis.write(() => {',
        '\t\t\t\tlet changes = 0;',
        '\t\t\t\tfor (const key of new Set(keys)) changes += Number(remove.run(key).changes);',
        '\t\t\t\treturn changes;',
        '\t\t\t}, true);',
        '\t\t});',
        '\t}',
      ].join('\n')
      const DEL_NEW = [
        '\tdeleteRecords(table, keys) {',
        '\t\treturn this.settle(() => {',
        '\t\t\tconst remove = this.statementsFor(table).remove;',
        '\t\t\tif (keys.length === 0) return;',
        '\t\t\tthis.write(() => {',
        '\t\t\t\tlet changes = 0;',
        '\t\t\t\tfor (const key of new Set(keys)) changes += Number(remove.run(key).changes);',
        '\t\t\t\treturn changes;',
        '\t\t\t}, true);',
        '\t\t\tconst jm = String(this.db.prepare("PRAGMA journal_mode").get()?.journal_mode ?? "").toLowerCase();',
        '\t\t\tdshMobileMaintainStorageSqlite(this.db, jm, false);',
        '\t\t});',
        '\t}',
      ].join('\n')
      if (!s.includes(DEL_OLD)) throw new Error('sqlite-storage-wal-vacuum-S1 anchor missing: deleteRecords')
      s = replaceOnce(s, DEL_OLD, DEL_NEW)

      const CTOR_OLD = '\tconstructor(config) {\n\t\tthis.ready = openDatabase(config.path, config.journalMode);'
      const CTOR_NEW = '\tjournalMode;\n\tconstructor(config) {\n\t\tthis.journalMode = config.journalMode;\n\t\tthis.ready = openDatabase(config.path, config.journalMode);'
      if (!s.includes(CTOR_OLD)) throw new Error('sqlite-storage-wal-vacuum-S1 anchor missing: ctor')
      s = replaceOnce(s, CTOR_OLD, CTOR_NEW)

      const CLOSE_OLD = '\t\tfor (const pending of [...this.units.values()]) await (await pending.catch(() => void 0))?.close();\n\t\tdb.close();'
      const CLOSE_NEW = '\t\tfor (const pending of [...this.units.values()]) await (await pending.catch(() => void 0))?.close();\n\t\tdshMobileMaintainStorageSqlite(db, this.journalMode, true);\n\t\tdb.close();'
      if (!s.includes(CLOSE_OLD)) throw new Error('sqlite-storage-wal-vacuum-S1 anchor missing: doClose')
      s = replaceOnce(s, CLOSE_OLD, CLOSE_NEW)

      return s
    },
  },

  // ── session-query-wal-vacuum-S2：session-query-sqlite WAL/freelist 有界回收（2026-11-25 存储审计 #6，scope=engine）──
  'session-query-wal-vacuum-S2': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-query-sqlite/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile session-query sqlite maintenance (S2)')
      && s.includes('function dshMobileMaintainQuerySqlite(')
      && s.includes('PRAGMA auto_vacuum = INCREMENTAL')
      && s.includes('PRAGMA wal_checkpoint(TRUNCATE)'),
    apply: (s) => {
      if (s.includes('dsh-mobile session-query sqlite maintenance (S2)')
        && s.includes('function dshMobileMaintainQuerySqlite(')) return s

      const OPEN_OLD = [
        '\t\tif (applicationId === 1146308689) {',
        '\t\t\tassertDerivedUserTables(actual, userTables);',
        '\t\t\tif (version !== 8) resetDerivedSchema(db, userTables);',
        '\t\t}',
        '\t\tdb.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`);',
      ].join('\n')
      const OPEN_NEW = [
        '\t\tif (actual !== ":memory:" && applicationId === 0 && userTables.length === 0) {',
        '\t\t\ttry { db.exec("PRAGMA auto_vacuum = INCREMENTAL"); } catch {}',
        '\t\t}',
        '\t\tif (applicationId === 1146308689) {',
        '\t\t\tassertDerivedUserTables(actual, userTables);',
        '\t\t\tif (version !== 8) resetDerivedSchema(db, userTables);',
        '\t\t}',
        '\t\tdb.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`);',
        '\t\tif (actual !== ":memory:" && journalMode === "wal") db.exec("PRAGMA wal_autocheckpoint = 256");',
      ].join('\n')
      if (!s.includes(OPEN_OLD)) throw new Error('session-query-wal-vacuum-S2 anchor missing: openSearchDatabase')
      s = replaceOnce(s, OPEN_OLD, OPEN_NEW)

      const RESET_OLD = [
        'function resetDerivedSchema(db, userTables) {',
        '\tfor (const name of userTables) db.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(name)}`);',
        '\tdb.exec("PRAGMA user_version = 0");',
        '}',
      ].join('\n')
      const RESET_NEW = [
        '/* dsh-mobile session-query sqlite maintenance (S2): incremental auto_vacuum and bounded WAL checkpoint. */',
        'function dshMobileMaintainQuerySqlite(db, path, journalMode, forceTruncate = false) {',
        '\tif (!db || path === ":memory:") return;',
        '\ttry {',
        '\t\tconst freelist = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0);',
        '\t\tif (forceTruncate && freelist > 0) db.exec("PRAGMA incremental_vacuum");',
        '\t\telse if (freelist >= 64) db.exec("PRAGMA incremental_vacuum(64)");',
        '\t\tif (journalMode === "wal") {',
        '\t\t\tdb.exec(forceTruncate ? "PRAGMA wal_checkpoint(TRUNCATE)" : "PRAGMA wal_checkpoint(PASSIVE)");',
        '\t\t}',
        '\t} catch {}',
        '}',
        'function resetDerivedSchema(db, userTables) {',
        '\tfor (const name of userTables) db.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(name)}`);',
        '\ttry { db.exec("PRAGMA auto_vacuum = INCREMENTAL"); } catch {}',
        '\tdb.exec("PRAGMA user_version = 0");',
        '}',
      ].join('\n')
      if (!s.includes(RESET_OLD)) throw new Error('session-query-wal-vacuum-S2 anchor missing: resetDerivedSchema')
      s = replaceOnce(s, RESET_OLD, RESET_NEW)

      const CLOSE_OLD = '\t\tthis._db?.close();\n\t\tthis._db = void 0;'
      const CLOSE_NEW = '\t\tdshMobileMaintainQuerySqlite(this._db, this.config.path, this.config.journalMode ?? "wal", true);\n\t\tthis._db?.close();\n\t\tthis._db = void 0;'
      if (!s.includes(CLOSE_OLD)) throw new Error('session-query-wal-vacuum-S2 anchor missing: _close')
      s = replaceOnce(s, CLOSE_OLD, CLOSE_NEW)

      const COMMIT_OLD = '\t\t\t\tfor (const { entry, generation, persisted } of liveReplacements) this._replaceLiveSession(entry, generation, persisted);\n\t\t\t\tdb.exec("COMMIT");'
      const COMMIT_NEW = '\t\t\t\tfor (const { entry, generation, persisted } of liveReplacements) this._replaceLiveSession(entry, generation, persisted);\n\t\t\t\tdb.exec("COMMIT");\n\t\t\t\tif (persistentDeletes.length > 0 || liveDeletes.length > 0) dshMobileMaintainQuerySqlite(db, this.config.path, this.config.journalMode ?? "wal", false);'
      if (!s.includes(COMMIT_OLD)) throw new Error('session-query-wal-vacuum-S2 anchor missing: commit')
      s = replaceOnce(s, COMMIT_OLD, COMMIT_NEW)

      return s
    },
  },

  // ── external-draft-conversation-seam-J1：向旧 public conversation face 补最小文件草稿入口 ──
  // ui-conversation 原有的 addFiles closure 是 ComposerBar 私有注入面；外部打开不能伪造
  // input/change 或自己建第二条上传通道。该方法把同一 createDrafts → shell.addAttachments →
  // refusal release 逻辑放到 ConversationController 上，仍只接受已经由 Session controller
  // 确认可寻址的 sessionId。
  'external-draft-conversation-seam-J1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js',
    check: (s) => s.includes('dsh-mobile external draft addFiles seam (J1)'),
    apply: (s) => {
      if (s.includes('dsh-mobile external draft addFiles seam (J1)')) return s
      // 2026-11 追版 0.2.2-rc.3 重锚：上游把 client bundle 压成紧凑单行——换行与缩进被整段抹掉，
      // 注释也被打包器剥掉了，于是旧锚点（createDrafts 之后那段 "Restart one failed file or image
      // upload" JSDoc）在 rc.3 里一处都找不到。锚点改钉 createDrafts 方法体的收尾 + retryFileUpload
      // 的开头（两段都是标识符，压缩后仍在），语义仍是「紧跟 createDrafts 之后插入」。
      // 判据没动：仍走 replaceOnce，出现次数必须恰好 1，0 处/多处一律 throw。
      // 锚点落在 createDrafts 方法体的收尾（return attachment})}）之后、retryFileUpload 之前，
      // 因此插入点在类体上而不在方法体内：addFiles 与方法平级。
      const anchor = 'return attachment})}retryFileUpload(sessionId,id){const attachment=this.draftAttachments.get(id);if(attachment===void 0)return;'
      if (!s.includes(anchor)) throw new Error('external draft seam 锚点未命中：ui-conversation createDrafts 后续已变')
      const method = '/* dsh-mobile external draft addFiles seam (J1): reuse the normal composer attachment path. */'
        + 'addFiles(sessionId,files){'
        + 'const shell=this.input.shell(sessionId);'
        + 'const drafts=this.createDrafts(sessionId,files);'
        + 'if(shell.addAttachments(drafts.map(draft=>draft.id))===false){this.releaseDraftAttachments(drafts);return false}'
        + 'return true}'
      // 插在 "return attachment})" 与 "retryFileUpload" 之间：把 createDrafts 的收尾与 retryFileUpload 的开头
      // 拆开重排，方法落在这两个成员之间的类体上。
      const out = replaceOnce(s, anchor, 'return attachment})}' + method + 'retryFileUpload(sessionId,id){const attachment=this.draftAttachments.get(id);if(attachment===void 0)return;')
      if (!out.includes('dsh-mobile external draft addFiles seam (J1)') || !out.includes('this.input.shell(sessionId)')) {
        throw new Error('external draft seam 复核失败——不写回')
      }
      return out
    },
  },

  // ── arkweb-resource-protocol-H1：ArkWeb 丢失 dsh-resource authority（apk #221）──
  // HarmonyOS/ArkWeb 对 non-special scheme 可报告 dsh-resource: 协议却把 hostname 留空；标准
  // Chromium 的 hostname 仍优先使用。仅在 hostname 为空时按 DSH 自有地址文法恢复 type，拒绝
  // userinfo、空 authority 与非 resource scheme，绝不 monkey-patch 全局 URL。
  'arkweb-resource-protocol-H1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-resources/lib/client.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile ArkWeb resource authority fallback (H1)'),
    apply: (s) => {
      if (s.includes('dsh-mobile ArkWeb resource authority fallback (H1)')) return s
      // 2026-11 追版 0.2.2-rc.3 重锚：0.2.2-rc.2 起上游把 client bundle 压成紧凑单行——换行与缩进
      // 被整段抹掉（标识符与模板串都没改名）。旧锚点靠 \r?\n + 行首缩进把「协议判定」与「hostname
      // 返回」分成三段，在 rc.3 上匹配不到。新锚点仍是同两段代码，只是按紧凑形态写在同一条正则里：
      // 分组 1 = 协议判定，分组 2 = hostname 返回语句，两者之间的 `` 是 dsh-resource 与空串字面量。
      // 判据没动：仍走 replaceOnceRe，匹配次数必须恰好 1，0 处/多处一律 throw。
      const ORIGINAL = /(if\(parsed\.protocol!==`\$\{`dsh-resource`\}:`\)return void 0;)(return parsed\.hostname===``\?void 0:parsed\.hostname\.toLowerCase\(\))/
      if (!ORIGINAL.test(s)) throw new Error('arkweb-resource-protocol 锚点未命中：protocolOf hostname 返回语句已变')
      s = replaceOnceRe(s, ORIGINAL, (_whole, protocolCheck, hostReturn) => [
        protocolCheck,
        'if(parsed.hostname!==``)return parsed.hostname.toLowerCase();',
        '/* dsh-mobile ArkWeb resource authority fallback (H1): ArkWeb loses the non-special-scheme hostname. */',
        'const authority=/^dsh-resource:\\/\\/([A-Za-z][A-Za-z0-9-]*)(?:[/?#]|$)/i.exec(address);',
        'return authority===null?void 0:authority[1].toLowerCase();',
      ].join(''), 'arkweb-resource-protocol protocolOf hostname 返回语句')
      if (!s.includes('dsh-mobile ArkWeb resource authority fallback (H1)')) throw new Error('arkweb-resource-protocol 复核失败——不写回')
      return s
    },
  },

  // ── reference-drill-F6：移动端目录行点行体进子目录（2026-09-11 apk #163，scope=engine）──
  // 上游 0.1.5 的 @ 菜单给目录行两个动词：行体=落定 pick（把文件夹本身变成原子引用并关菜单），
  // 行尾小箭头/Tab=下钻。手机上点行体只想「进去看看」，结果直接引用了文件夹 —— 用户侧表现为
  // 「@ 只能选到第一层、用不了」（#150/#144/#163）。移动形态标记（html[data-dsh-mobile-form]，
  // 由 dsh-client-ui-responsive 打）在场时，目录行的落定动作改为下钻；桌面行为不变。
  'reference-drill-F6': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-reference/lib/client.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile mobile-folder-drill (F6)'),
    apply: (s) => {
      if (s.includes('dsh-mobile mobile-folder-drill (F6)')) return s
      // 2026-11 追版 0.2.2-rc.3 重锚：0.2.2-rc.2 起上游把 client bundle 压成紧凑单行——换行与缩进
      // 被整段抹掉，字符串常量也换成模板串（"directory" -> `directory`）。旧锚点按行 + 双引号书写，
      // 在 rc.3 上一处都命中不了。新锚点仍是 onPick 里那条 directory/drill 判定，只是按紧凑形态写，
      // 并带上它后面的 return{（少了这一段就不是同一个落定分支）。
      // 判据没动：仍走 replaceOnce，出现次数必须恰好 1，0 处/多处一律 throw。
      const OLD = 'if(value.fileKind===`directory`&&action===`drill`)return{'
      const NEW = '/* dsh-mobile mobile-folder-drill (F6): on the phone form a directory row settles into the folder'
        + ' instead of referencing it — the trailing chevron and Tab keep drilling, and the multi-select'
        + ' checkbox is owned by the responsive layer. Desktop (no form marker) is untouched. */'
        + 'if(value.fileKind===`directory`&&(action===`drill`||document.documentElement.hasAttribute("data-dsh-mobile-form")))return{'
      if (!s.includes(OLD)) throw new Error('reference-drill 锚点未命中：onPick 的 directory/drill 判定')
      s = replaceOnce(s, OLD, NEW)
      if (!s.includes('dsh-mobile mobile-folder-drill (F6)')) throw new Error('reference-drill 复核失败——不写回')
      return s
    },
  },

  // ── boot-third-party-isolation-G3：第三方插件 boot 期失败隔离（0.14.1，scope=engine）──
  // 真因（真实用户反馈 报错反馈/0.14.0/20260919-125714-engine-died-during-boot，华为 NOH-AN00 /
  // Android 31 / arm64 / 0.14.0 vc39）：用户自装的 dsh-live2d-pets 在 **import 期**抛 SyntaxError
  // （`The requested module '@deepseek-ai/dsh-settings' does not provide an export named
  // 'settingsNamespace'`）→ 整树 boot 失败、engine exit=1。
  // **为什么必须在 boot() 的挂载点拦，而不是在启动后的条目断言里容错**：import 失败的抛出点在
  // **更早**的调用链上——boot() → mountRootInclude() → loader.create() → EntryTree.update
  //   (cordis-plugin-loader) → Promise.allSettled → Entry._init → import 失败 → updateError("import", …)
  //   → 单条失败即 `throw failures[0]`
  // 该异常在 mountRootInclude 处就冒泡进 boot 的 catch，**assertEntriesActivated 根本不会被执行**
  // ⇒ 条目断言层的容错对这条路径不可达（不是漏了分支，是那个函数不在路径上）。
  // 修法：把挂载 root include 换成**隔离式挂载**——失败时若失败条目属于「用户自装第三方」，
  // 则用既有 patch 机制给它加 `disabled: true` 后重试；成功后在 engine.log 里**点名**被跳过的插件。
  //   - 复用 `applyEntryPatches` 的 `disabled` 覆盖（cordis-plugin-include），
  //     loader 的 `Entry._disabled()` 对新条目跳过 `init()` ⇒ 不再 import 坏插件。不改 loader/vendor。
  //   - **官方包与出厂移动侧插件失败仍然响亮失败**（@deepseek-ai/*、@dsh-android/* 及出货具名插件），
  //     核心坏掉必须可见。
  //   - **有上限**：最多隔离 8 个，超过即响亮失败并给出完整清单（不允许无限容忍）。
  'boot-third-party-isolation-G3': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile third-party boot isolation (G3)')
      && s.includes('dshMobileMountRootIncludeTolerant')
      && s.includes('__dshMobileBootSkippedPlugins')
      // 归属可证性检查（dshMobileIsIsolatableEntry）是收敛后的形态：缺它说明是更早的宽松变体
      // （只按前缀判归属，会把不可证的 path/URL 条目也隔离掉）→ 必须判为未应用并重新施加。
      && s.includes('dshMobileIsIsolatableEntry')
      // 反 no-op：boot() 仍直接挂载 root include 就说明隔离没接上。
      && !s.includes('\t\tawait mountRootInclude(ctx, absoluteConfigPath, patches, bareModuleBaseUrl, binName);'),
    apply: (s) => {
      if (s.includes('dsh-mobile third-party boot isolation (G3)') && s.includes('dshMobileMountRootIncludeTolerant') && s.includes('dshMobileIsIsolatableEntry')) return s
      // ① 隔离式挂载器 + 判据（插在 boot() 定义之前）
      const BOOT_FN_ANCHOR = 'async function boot(binName, absoluteConfigPath, patches, prepare, bareModuleBaseUrl) {'
      const HELPERS = [
        '/* dsh-mobile third-party boot isolation (G3): a user-installed plugin that fails to import must',
        ' * not take the whole engine down. boot() mounts the root include through this wrapper, which',
        ' * disables the offending third-party entry (via the Loader patch mechanism) and retries, then',
        ' * names every skipped plugin in engine.log. Official and shipped-mobile entries still fail loud. */',
        '/** Scopes owned by the product: a failure here is a real regression and must stay fatal. */',
        '/* Conservative fallback only: used when the assembly manifest is incomplete (see below). */',
        'const DSH_MOBILE_SHIPPED_PLUGIN_PREFIXES = ["@deepseek-ai/", "@dsh-android/"];',
        // 0.14.1：`@aiwayds/dsh-model-sync` 随插件整体摘除（审查 §9，用户裁定）——它留在本名单里
        // 的后果很具体：名单成员的加载失败**按产品回归 fail-loud**，而它已经不在注入集里了，
        // 老设备上任何残留挂载都会把引擎启动打挂（fail-loud 用在了错误的对象上）。
        // 摘除插件时，这里必须同步删掉——名单就是「谁算我们自己的插件」的单一真源。
        'const DSH_MOBILE_SHIPPED_PLUGIN_NAMES = ["dsh-undo-savepoint", "dshmarketplace-plugin"];',
        /* H-2（0.14.2-fx-2）：归属由**我们的装配清单**证明，不再由包名前缀证明。
         * 真源 = 快照构建实际装配的 entry 集合（profile-web.cordis.patch.yml 的 id/name
         * + 上游两份 bundle patch 的行面 + 注入集/外部包的包名），构建期从树里读出并逐字固化。
         * 为什么不能再用前缀：用户完全可以自己挂一个官方包（实测 @deepseek-ai/dsh-mcp-client），
         * 按前缀判会把**用户的合法配置**当成产品回归 → 拒绝隔离 → 引擎硬崩。 */
        'const DSH_MOBILE_ASSEMBLED_MANIFEST = ' + JSON.stringify(assembledManifestFromStage(CURRENT_STAGE_ROOT)) + ';',
        'const DSH_MOBILE_ASSEMBLED_ENTRY_NAMES = DSH_MOBILE_ASSEMBLED_MANIFEST.names;',
        '/** Isolation cap: never tolerate an unbounded number of broken plugins. */',
        'const DSH_MOBILE_BOOT_SKIP_LIMIT = 8;',
        'const DSH_MOBILE_BOOT_SKIPPED_PLUGINS = [];',
        'Object.defineProperty(globalThis, "__dshMobileBootSkippedPlugins", { value: DSH_MOBILE_BOOT_SKIPPED_PLUGINS, configurable: true });',
        '/**',
        '* Whether a failing entry belongs to the product rather than to the user.',
        '*',
        '* H-2: ownership is proven by OUR assembly list, not by a package-name prefix.',
        '* All @deepseek-ai/* used to count as product surface, so a user-mounted official',
        '* package (measured: @deepseek-ai/dsh-mcp-client, the user profile mcp-lark entry)',
        '* was misread as a product regression and refused isolation, crashing boot.',
        '* A name prefix says who published a package, not who assembled the entry.',
        '*',
        '* Source of truth = DSH_MOBILE_ASSEMBLED_MANIFEST, frozen at build time from our own',
        '* assembly lists. Names not on it are NOT proof of a user-installed plugin: when the',
        '* upstream bundle rows could not be read (complete=false) we fall back to the old prefix',
        '* rule, because weakening fail-loud would hide a real product regression.',
        '* @param name - the Loader entry name (package specifier).',
        '* @returns true when the entry must fail loud (product surface / ownership unprovable).',
        '*/',
        'function dshMobileIsShippedPlugin(name) {',
        '\tconst value = String(name ?? "");',
        '\tif (DSH_MOBILE_ASSEMBLED_ENTRY_NAMES.includes(value)) return true;',
        '\tif (DSH_MOBILE_SHIPPED_PLUGIN_NAMES.includes(value)) return true;',
        '\t/* Manifest incomplete (no upstream bundle rows on the tree): stay conservative. */',
        '\tif (DSH_MOBILE_ASSEMBLED_MANIFEST.complete !== true) {',
        '\t\tif (DSH_MOBILE_SHIPPED_PLUGIN_PREFIXES.some((prefix) => value.startsWith(prefix))) return true;',
        '\t}',
        '\treturn false;',
        '}',
        '/**',
        '* Whether a failing entry may be isolated. Only a bare package specifier proves that the entry',
        '* is a plugin the user installed: a relative or absolute path, a `file:` URL, or any other',
        '* scheme leaves ownership unprovable, and an unprovable failure must stay fatal rather than be',
        '* silently skipped (a product regression must never hide behind this tolerance).',
        '* @param name - the Loader entry name (package specifier).',
        '* @returns true when the entry is a non-shipped, bare package specifier.',
        '*/',
        'function dshMobileIsIsolatableEntry(name) {',
        '\tconst value = String(name ?? "");',
        '\tif (value === "") return false;',
        '\tif (value.startsWith("./") || value.startsWith("../") || value.startsWith("/") || value.startsWith("file:") || value.startsWith("cordis:")) return false;',
        '\tif (/^[A-Za-z][A-Za-z\\d+.-]*:/.test(value)) return false;',
        '\treturn !dshMobileIsShippedPlugin(value);',
        '}',
        '/**',
        '* Collect the `{ id, name }` of every entry the Loader reported as failed, from an update error',
        '* chain. The Loader wraps each failure as `failed to <stage> loader entry <id> (<name>): …`',
        '* (cordis-plugin-loader/lib/index.js:309) and folds multiple failures into an AggregateError, so',
        '* every message in the cause chain is scanned. The root include row itself is not an entry the',
        '* caller may disable and is filtered out.',
        '* @param error - the error thrown by mountRootInclude.',
        '* @returns de-duplicated failed entries in discovery order.',
        '*/',
        'function dshMobileCollectEntryFailures(error) {',
        '\tconst found = [];',
        '\tconst seen = /* @__PURE__ */ new Set();',
        '\tconst visit = (value) => {',
        '\t\tif (value === null || value === void 0) return;',
        '\t\tif (value instanceof AggregateError && Array.isArray(value.errors)) for (const nested of value.errors) visit(nested);',
        '\t\tif (value instanceof Error && value.cause !== void 0) visit(value.cause);',
        '\t\tconst message = value instanceof Error ? value.message : String(value);',
        '\t\tlet cursor = message.indexOf("loader entry ");',
        '\t\twhile (cursor >= 0) {',
        '\t\t\tconst start = cursor + "loader entry ".length;',
        '\t\t\tconst open = message.indexOf(" (", start);',
        '\t\t\tconst close = open >= 0 ? message.indexOf(")", open + 2) : -1;',
        '\t\t\tif (open > start && close > open) {',
        '\t\t\t\tconst id = message.slice(start, open);',
        '\t\t\t\tconst name = message.slice(open + 2, close);',
        '\t\t\t\tconst key = id + "|" + name;',
        '\t\t\t\t/* `cordis:*` is the bootstrap include row itself, not a plugin the caller can disable. */',
        '\t\t\t\tif (id !== "include" && !name.startsWith("cordis:") && !seen.has(key)) {',
        '\t\t\t\t\tseen.add(key);',
        '\t\t\t\t\tfound.push({ id, name });',
        '\t\t\t\t}',
        '\t\t\t}',
        '\t\t\tcursor = message.indexOf("loader entry ", start);',
        '\t\t}',
        '\t};',
        '\tvisit(error);',
        '\treturn found;',
        '}',
        '/**',
        '* Mount the root include, isolating failing user-installed plugins.',
        '* A failure attributable only to third-party entries disables those entries and retries; a',
        '* failure of an official/shipped entry, an unidentifiable failure, or one above the isolation',
        '* cap propagates unchanged so the engine still fails loud on its own regressions.',
        '* @param ctx - the boot context before any config-tree entry mounts.',
        '* @param binName - diagnostic prefix for the thrown error.',
        '* @param absoluteConfigPath - the config to include.',
        '* @param patches - overlay patches supplied by the caller.',
        '* @param bareModuleBaseUrl - optional installed-host base for bare specifiers.',
        '* @returns nothing once the tree mounted.',
        '*/',
        'async function dshMobileMountRootIncludeTolerant(ctx, binName, absoluteConfigPath, patches, bareModuleBaseUrl) {',
        '\tconst disabled = [];',
        '\tfor (;;) {',
        '\t\ttry {',
        '\t\t\tawait mountRootInclude(ctx, absoluteConfigPath, [...(patches ?? []), ...disabled], bareModuleBaseUrl, binName);',
        '\t\t\tif (disabled.length > 0) {',
        '\t\t\t\tconst noun = disabled.length === 1 ? "plugin" : "plugins";',
        '\t\t\t\tconsole.warn(`${binName}: ${String(disabled.length)} third-party ${noun} failed to load during boot and will be skipped; the engine continues. Broken: ${disabled.map((entry) => entry.name).join(", ")} (dsh-mobile third-party boot isolation (G3)). Update or remove the plugin to clear this warning.`);',
        '\t\t\t}',
        '\t\t\treturn;',
        '\t\t} catch (error) {',
        '\t\t\tconst failures = dshMobileCollectEntryFailures(error).filter((failure) => !disabled.some((entry) => entry.id === failure.id));',
        '\t\t\t/* Nothing identifiable to isolate: the boot error is the caller\'s own failure. */',
        '\t\t\tif (failures.length === 0) throw error;',
        '\t\t\t/* Official or shipped-mobile entry: never tolerate, so a product regression stays visible. */',
        '\t\t\tif (failures.some((failure) => dshMobileIsShippedPlugin(failure.name))) throw error;',
        '\t\t\t/* Ownership must be provable: a path/URL specifier is not evidence of a user-installed',
        '\t\t\t * plugin, so such a failure stays fatal instead of being skipped. */',
        '\t\t\tif (failures.some((failure) => !dshMobileIsIsolatableEntry(failure.name))) throw error;',
        '\t\t\tif (disabled.length + failures.length > DSH_MOBILE_BOOT_SKIP_LIMIT) {',
        '\t\t\t\tthrow new Error(`${binName}: ${String(disabled.length + failures.length)} third-party plugins failed to load, above the isolation limit of ${String(DSH_MOBILE_BOOT_SKIP_LIMIT)}; refusing to skip more. Broken: ${[...disabled, ...failures].map((entry) => entry.name).join(", ")}`, { cause: error });',
        '\t\t\t}',
        '\t\t\tfor (const failure of failures) {',
        '\t\t\t\tdisabled.push({ id: failure.id, name: failure.name, disabled: true });',
        '\t\t\t\tDSH_MOBILE_BOOT_SKIPPED_PLUGINS.push(failure.name);',
        '\t\t\t}',
        '\t\t}',
        '\t}',
        '}',
        BOOT_FN_ANCHOR,
      ].join('\n')
      if (!s.includes(BOOT_FN_ANCHOR)) throw new Error('boot-third-party-isolation 锚点未命中：boot() 函数头（引擎升级后请人工核对 dsh-app-boot）')
      s = replaceOnce(s, BOOT_FN_ANCHOR, HELPERS)
      // ② boot() 调用点改为隔离式挂载
      const CALL_OLD = '\t\tawait mountRootInclude(ctx, absoluteConfigPath, patches, bareModuleBaseUrl, binName);'
      const CALL_NEW = '\t\tawait dshMobileMountRootIncludeTolerant(ctx, binName, absoluteConfigPath, patches, bareModuleBaseUrl); /* dsh-mobile third-party boot isolation (G3) */'
      if (!s.includes(CALL_OLD)) throw new Error('boot-third-party-isolation 锚点未命中：boot() 内 mountRootInclude 调用点')
      s = replaceOnce(s, CALL_OLD, CALL_NEW)
      if (!s.includes('dsh-mobile third-party boot isolation (G3)')
        || !s.includes('dshMobileMountRootIncludeTolerant')
        || !s.includes('__dshMobileBootSkippedPlugins')
        || s.includes('\t\tawait mountRootInclude(ctx, absoluteConfigPath, patches, bareModuleBaseUrl, binName);')) {
        throw new Error('boot-third-party-isolation 复核失败——不写回')
      }
      return s
    },
  },

  // ── fs-local-digest-guard-B：版本守卫的**摘要 CAS 兜底**（0.14.2 缺陷 B，scope=engine）──
  // 现象：模型在「读 → 编辑」之间只要有一次**第三方元数据写入**（用户工作区在共享存储
  // /storage/emulated/0/... ，任何别的 App 都能合法 touch/chmod），edit 就恒判 FS_STALE_VERSION
  // ⇒ 模型陷入「读→编辑失败→读」死循环（用户截图实锤）。
  // 真因（设备实测；已排除 FUSE 抖动/挂载别名/延迟落定/媒体扫描/read 自改 ctime/realpath 分叉）：
  // 版本 token = dev:ino:size:mtimeNs:ctimeNs（versionOf，本文件 :145-146），**内容一个字节没改**
  // 但 mtime/ctime 变了 ⇒ 版本不等 ⇒ 直接抛 stale，守卫把「元数据噪声」误判成「内容已变」。
  // 反向实验（专项侦察员实测）证明**不能靠删 ctimeNs 修**：真实改内容 + 同尺寸 + touch -d 还原 mtime 时，
  // 只有 ctimeNs 还不同 ⇒ 删它会让守卫**放过真实改动**（假阴性）。加宽限窗口同样判否（ctime 无时间上界）。
  // 修法（唯一被实测验证的一条）：**版本不一致时才比内容摘要**。
  //   - 摘要相同 ⇒ 内容确实未变（真因是元数据噪声）⇒ 放行；
  //   - 摘要不同 ⇒ 照旧抛 FS_STALE_VERSION（CAS 语义一字不改）；
  //   - **无摘要记录 ⇒ 照旧抛 stale**（引擎重启/换实例后必须回落安全行为，绝不默认放行）。
  // 为什么能**只改本包**：摘要记录挂在 LocalFileSystem 实例上，read 时记、写/edit 后刷新，
  // 生命周期与 stale 判据同属一个对象——不需要跨包把 digest 从 tool-fs 经 fs-observation-policy
  // 传进来（那条路要动 4 个包：dsh-fs 类型 / tool-fs / fs-observation-policy / fs-local）。
  // 单包版的语义边界如实登记：摘要只覆盖「本 provider 实例亲眼读过」的目标；没读过就必须 stale。
  // 有界性：只保留最近 DSH_MOBILE_DIGEST_LIMIT 条（Map 插入序即 LRU 序，命中即重插尾部），
  // 超限从最旧淘汰——不设界会让每个被读过的文件永久留一份摘要（长跑会话无界增长）。
  // 成本：sha256 只在**版本不一致**时算一次（版本相同走原快路径，零额外 IO），实测 4 MiB ≈ 19 ms。
  'fs-local-digest-guard-B': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-fs-local/lib/index.js',
    scope: 'engine',
    check: hasVersionedReadDigests,
    apply: (s) => {
      if (hasVersionedReadDigests(s)) return s
      if (s.includes('dsh-mobile digest CAS fallback (B)')) throw new Error('Rebuild the unversioned digest guard from a clean provider')

      // ① 摘要工具：node:crypto 已在文件顶部 import randomUUID，同模块补 createHash。
      const IMPORT_OLD = 'import { randomUUID } from "node:crypto";'
      const IMPORT_NEW = 'import { createHash, randomUUID } from "node:crypto";'
      if (!s.includes(IMPORT_OLD)) throw new Error('fs-local-digest-guard 锚点未命中：node:crypto import')
      s = replaceOnce(s, IMPORT_OLD, IMPORT_NEW)

      // ② 有界摘要上限 + 摘要函数，插在 LocalFileSystem 类声明之前。
      const CLASS_ANCHOR = 'var LocalFileSystem = class extends FileSystem {'
      if (!s.includes(CLASS_ANCHOR)) throw new Error('fs-local-digest-guard 锚点未命中：LocalFileSystem 类声明')
      const HELPERS = [
        '/* dsh-mobile digest CAS fallback (B): a third party touching mode/owner/timestamps in a shared',
        ' * directory (the user workspace lives under /storage/emulated/0) changes the version token',
        ' * without changing one byte, so the version comparison alone rejects every edit and the model',
        ' * loops read -> stale edit -> read. When the version differs, compare a content digest first:',
        ' * equal content means the change really was metadata noise and the edit proceeds; different',
        ' * content keeps FS_STALE_VERSION. ctimeNs stays in the token: it is the only field that still',
        ' * catches a same-size write with the mtime restored, so weakening the token is not an option. */',
        '/** Bound on retained digests; only the most recently read targets are kept. */',
        'const DSH_MOBILE_DIGEST_LIMIT = 256;',
        '/**',
        ' * Digest of the exact bytes a caller read, used only to tell metadata noise from a real change.',
        ' * @param content - the raw bytes read from the target.',
        ' * @returns the lowercase SHA-256 hex digest.',
        ' */',
        'function dshMobileDigestOf(content) {',
        '\treturn createHash("sha256").update(content).digest("hex");',
        '}',
        CLASS_ANCHOR,
      ].join('\n')
      s = replaceOnce(s, CLASS_ANCHOR, HELPERS)

      // ③ 实例字段：有界摘要表（Map 插入序即 LRU 序）。
      const FIELD_OLD = '\tlocks = /* @__PURE__ */ new Map();'
      const FIELD_NEW = [
        FIELD_OLD,
        '\t/* dsh-mobile digest CAS fallback (B): targetKey -> observed version and digest, bounded and',
        '\t * LRU-ordered so a long session cannot grow it without limit. A missing entry means the',
        '\t * target was not read by this provider instance, which keeps the safe stale refusal after a',
        '\t * restart. */',
        '\treadDigests = /* @__PURE__ */ new Map();',
      ].join('\n')
      if (!s.includes(FIELD_OLD)) throw new Error('fs-local-digest-guard 锚点未命中：locks 字段')
      s = replaceOnce(s, FIELD_OLD, FIELD_NEW)

      // ④ readText 记录摘要：改走 readWholeText 的同款步骤，但把**原始字节**留作摘要口径。
      //    为什么用原始字节而不是解码后的字符串：上游 readForEdit 会做 LF 归一化，而 readWholeText 不会——
      //    两侧口径不一致就永不相等（修完恒 stale 的 CRLF 陷阱）。对原始字节算摘要两侧天然同口径。
      const READ_OLD = [
        '\tasync readText(target, signal) {',
        '\t\treturn readWholeText({',
        '\t\t\tdisplayPath: target.displayPath,',
        '\t\t\ttargetKey: target.targetKey',
        '\t\t}, signal);',
        '\t}',
      ].join('\n')
      const READ_NEW = [
        '\tasync readText(target, signal) {',
        '\t\tconst before = await probe(target.targetKey).catch(() => null);',
        '\t\tconst raw = await readFileAbortable(target.targetKey, "read", signal);',
        '\t\tthrowIfAborted(signal, "read");',
        '\t\tif (raw.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) throw new FsError(\`cannot read "${target.displayPath}": binary file\`, "FS_NOT_TEXT");',
        '\t\tconst content = decodeUtf8(raw, "read", target.displayPath);',
        '\t\tconst after = await probe(target.targetKey).catch(() => null);',
        '\t\tthrowIfAborted(signal, "read");',
        '\t\t/* Bind the raw bytes only when one stable version spans the read. */',
        '\t\tif (before?.type === "file" && before.version === after?.version) {',
        '\t\t\tthis.rememberReadDigest(target.targetKey, before.version, dshMobileDigestOf(raw));',
        '\t\t} else {',
        '\t\t\tthis.readDigests.delete(target.targetKey);',
        '\t\t}',
        '\t\treturn content;',
        '\t}',
        '\t/**',
        '\t * Record the digest of the bytes just read, evicting the least recently used entry past',
        '\t * the bound. Re-inserting keeps the map in access order.',
        '\t * @param targetKey - the resolved target the read observed.',
        '\t * @param version - file version corresponding to these bytes.',
        '\t * @param digest - SHA-256 of the raw bytes handed to the caller.',
        '\t */',
        '\trememberReadDigest(targetKey, version, digest) {',
        '\t\tthis.readDigests.delete(targetKey);',
        '\t\tif (version === void 0) return;',
        '\t\tthis.readDigests.set(targetKey, { version, digest });',
        '\t\twhile (this.readDigests.size > DSH_MOBILE_DIGEST_LIMIT) {',
        '\t\t\tconst oldest = this.readDigests.keys().next().value;',
        '\t\t\tthis.readDigests.delete(oldest);',
        '\t\t}',
        '\t}',
      ].join('\n')
      if (!s.includes(READ_OLD)) throw new Error('fs-local-digest-guard 锚点未命中：readText 实现')
      s = replaceOnce(s, READ_OLD, READ_NEW)

      // ⑤ 共用判据：版本不等时才比摘要（版本相同调用方根本不进这个分支 ⇒ 快路径零额外 IO）。
      const VAW_OLD = [
        '\tversionAfterWrite(after, target) {',
        '\t\tif (after) return after.version;',
        '\t\treturn FsVersion(\`missing:${target.targetKey}\`);',
        '\t}',
      ].join('\n')
      const VAW_NEW = [
        VAW_OLD,
        '\t/**',
        '\t * Whether a version mismatch is metadata noise rather than a real content change.',
        '\t * The file is re-read only after the versions already disagreed, so the common unchanged',
        '\t * path pays nothing. A missing digest, an unreadable file, or different bytes all answer',
        '\t * false, which keeps the caller\'s FS_STALE_VERSION refusal.',
        '\t * @param targetKey - the key the digest was remembered under.',
        '\t * @param expectedVersion - the version held by the caller.',
        '\t * @param existingVersion - the version observed before checking the digest.',
        '\t * @returns true when the current bytes hash to the digest recorded at read time.',
        '\t */',
        '\tasync dshMobileContentUnchanged(targetKey, expectedVersion, existingVersion) {',
        '\t\tconst remembered = this.readDigests.get(targetKey);',
        '\t\t/* Another reader may have observed different bytes at this path. */',
        '\t\tif (remembered === void 0 || remembered.version !== expectedVersion) return false;',
        '\t\ttry {',
        '\t\t\tconst current = await readFileAbortable(targetKey, "edit", void 0);',
        '\t\t\tconst after = await probe(targetKey);',
        '\t\t\treturn after?.version === existingVersion && dshMobileDigestOf(current) === remembered.digest;',
        '\t\t} catch {',
        '\t\t\t/* Unreadable now (removed, permissions, I/O): refuse. */',
        '\t\t\treturn false;',
        '\t\t}',
        '\t}',
      ].join('\n')
      if (!s.includes(VAW_OLD)) throw new Error('fs-local-digest-guard 锚点未命中：versionAfterWrite')
      s = replaceOnce(s, VAW_OLD, VAW_NEW)

      // ⑥ editText：版本不等 → 比摘要 → 相同则放行；不同仍抛 FS_STALE_VERSION。
      const ET_OLD = '\t\t\tif (expected && existing.version !== expected.version) throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");'
      const ET_NEW = [
        '\t\t\tif (expected && existing.version !== expected.version',
        '\t\t\t\t&& !(await this.dshMobileContentUnchanged(target.targetKey, expected.version, existing.version))) {',
        '\t\t\t\t/* dsh-mobile digest CAS fallback (B): the version token moved but the bytes did',
        '\t\t\t\t * not (a third party touched the shared directory) - proceed. Different bytes still',
        '\t\t\t\t * throw. */',
        '\t\t\t\tthrow new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");',
        '\t\t\t}',
      ].join('\n')
      if (!s.includes(ET_OLD)) throw new Error('fs-local-digest-guard 锚点未命中：editText stale 判定')
      s = replaceOnce(s, ET_OLD, ET_NEW)

      // ⑦ writeText 的 replaceIfVersion 同病同治（实测 TOUCH/CHMOD/同字节 rename 三例同样被拒）。
      const WT_OLD = '\t\t\tif (existing.version !== expected.version) throw new FsError(`cannot write "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");'
      const WT_NEW = [
        '\t\t\t\tif (existing.version !== expected.version',
        '\t\t\t\t\t&& !(await this.dshMobileContentUnchanged(target.targetKey, expected.version, existing.version))) {',
        '\t\t\t\t\t/* dsh-mobile digest CAS fallback (B): same metadata-noise case as editText. */',
        '\t\t\t\t\tthrow new FsError(`cannot write "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");',
        '\t\t\t\t}',
      ].join('\n')
      if (!s.includes(WT_OLD)) throw new Error('fs-local-digest-guard 锚点未命中：writeText replaceIfVersion 判定')
      s = replaceOnce(s, WT_OLD, WT_NEW)

      // ⑧ 写成功后刷新摘要（edit 与 write 都经 writeFileAtomic 落盘）。
      const ET_TAIL_OLD = '\t\t\tawait writeFileAtomic(target.targetKey, content, existing.mode, signal, this.internals, { displayPath: target.displayPath });'
      const WT_TAIL_OLD = '			await writeFileAtomic(target.targetKey, content, existing?.mode, signal, this.internals, {\n				displayPath: target.displayPath,\n				createIfAbsent: expected?.kind === "createIfAbsent"\n			});'
      for (const publication of [ET_TAIL_OLD, WT_TAIL_OLD]) {
        const observed = publication + '\n\t\t\tconst after = await probe(target.targetKey);'
        const remember = '\t\t\tthis.rememberReadDigest(target.targetKey, after?.version, dshMobileDigestOf(Buffer.from(content, "utf8")));'
        s = replaceOnce(s, observed, observed + '\n' + remember, 'B post-publication version')
      }

      if (!hasVersionedReadDigests(s) || !s.includes('DSH_MOBILE_DIGEST_LIMIT')) {
        throw new Error('fs-local-digest-guard 复核失败——不写回')
      }
      return s
    },
  },

  // ── pi-toolcall-G2：流式 tool_call 空名止血（0.13.5 W2，引擎树补丁 scope=engine）──
  // issue #124：两条独立路径都实测复现（.deploy-tmp/0135/repro-124*.mjs）——
  //  A 累加器：续块缺 index 且缺 id 时新建块 → 一次调用裂成两个，第二个 name/id 为空；
  //  B 出口：convertMessages 不做空名过滤 → 损坏历史被原样回放，网关 400
  //    「invalid tool_call: function/name/arguments cannot be empty」。
  // 修复必须同时覆盖：只堵 A 则已损坏会话仍 400，只堵 B 则新损坏继续产生。
  'pi-toolcall-G2': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile tool_call guard (G2)') &&
      s.includes('dsh-mobile continuation guard (G2)') &&
      s.split(toolCallSignatureGuard()).length === 2,
    apply: (s) => {
      const signatureGuard = toolCallSignatureGuard()
      const DECL_OLD = '    const params = [];\n    const normalizeToolCallId = (id) => {'
      const DECL_NEW = '    const params = [];\n'
        + '    // dsh-mobile tool_call guard (G2): ids of tool calls dropped from this request.\n'
        + '    const droppedToolCallIds = new Set();\n'
        + '    const normalizeToolCallId = (id) => {'
      // pi-ai 1.3.0 official streaming patch inserts the Gemini thought_signature passthrough
// lines inside this block; this patch runs after it, so they are part of the anchor.
      const MAP_OLD = [
        '            if (toolCalls.length > 0) {',
        '                assistantMsg.tool_calls = toolCalls.map((tc) => {',
        '                    const customInputProperty = options?.grammarToolInputProperties?.get(tc.name);',
        '                    if (customInputProperty !== undefined) {',
        '                        return {',
        '                            id: tc.id,',
        '                            type: "custom",',
        '                            custom: {',
        '                                name: tc.name,',
        '                                input: sanitizeSurrogates(getGrammarToolInput(tc.name, tc.arguments, customInputProperty)),',
        '                            },',
        '                        };',
        '                    }',
        '                    ' + signatureGuard,
        '                        ? tc.thoughtSignature',
        '                        : undefined;',
        '                    return {',
        '                        id: tc.id,',
        '                        type: "function",',
        '                        function: {',
        '                            name: tc.name,',
        '                            arguments: JSON.stringify(tc.arguments),',
        '                        },',
        '                        ...(geminiThoughtSignature && { extra_content: { google: { thought_signature: geminiThoughtSignature } } }),',
        '                    };',
        '                });',
        '            }',
      ].join('\n')
      const MAP_NEW = [
        '            if (toolCalls.length > 0) {',
        '                // dsh-mobile tool_call guard (G2): a tool call with no name cannot be replayed —',
        '                // OpenAI-compatible gateways reject the whole request. Drop it (and its tool',
        '                // result below) so one corrupted history entry cannot poison every later turn.',
        '                const replayableToolCalls = toolCalls.filter((tc) => {',
        '                    if (typeof tc.name === "string" && tc.name.trim().length > 0)',
        '                        return true;',
        '                    if (tc.id)',
        '                        droppedToolCallIds.add(tc.id);',
        '                    return false;',
        '                });',
        '                if (replayableToolCalls.length > 0) {',
        '                    assistantMsg.tool_calls = replayableToolCalls.map((tc) => {',
        '                        const customInputProperty = options?.grammarToolInputProperties?.get(tc.name);',
        '                        if (customInputProperty !== undefined) {',
        '                            return {',
        '                                id: tc.id,',
        '                                type: "custom",',
        '                                custom: {',
        '                                    name: tc.name,',
        '                                    input: sanitizeSurrogates(getGrammarToolInput(tc.name, tc.arguments, customInputProperty)),',
        '                                },',
        '                            };',
        '                        }',
        '                        const serializedArguments = JSON.stringify(tc.arguments ?? {});',
        '                        // 官方 streaming 补丁的 hunk#2 在这里声明 geminiThoughtSignature，下面 extra_content 要用它。',
        '                        // MAP_OLD 把它连同上下文一起匹配掉了，MAP_NEW 必须原样写回——否则 G2 施加后',
        '                        // 该标识符未定义（运行期 ReferenceError；check 轮表现为 hunk#2 产物凭空消失）。',
        '                        ' + signatureGuard,
        '                            ? tc.thoughtSignature',
        '                            : undefined;',
        '                        return {',
        '                            id: tc.id,',
        '                            type: "function",',
        '                            function: {',
        '                                name: tc.name,',
        '                                arguments: typeof serializedArguments === "string" && serializedArguments.length > 0 ? serializedArguments : "{}",',
        '                            },',
        '                            ...(geminiThoughtSignature && { extra_content: { google: { thought_signature: geminiThoughtSignature } } }),',
        '                        };',
        '                    });',
        '                }',
        '            }',
      ].join('\n')
      const RESULT_OLD = [
        '                const toolResultMsg = {',
        '                    role: "tool",',
        '                    content: sanitizeSurrogates(toolResultText),',
        '                    tool_call_id: toolMsg.toolCallId,',
        '                };',
      ].join('\n')
      const RESULT_NEW = '                if (toolMsg.toolCallId && droppedToolCallIds.has(toolMsg.toolCallId))\n'
        + '                    continue; // dsh-mobile tool_call guard (G2): its tool call was dropped\n'
        + RESULT_OLD
      const ACC_OLD = [
        '                let block = streamIndex !== undefined ? toolCallBlocksByIndex.get(streamIndex) : undefined;',
        '                if (!block && toolCall.id) {',
        '                    block = toolCallBlocksById.get(toolCall.id);',
        '                }',
      ].join('\n')
      const ACC_NEW = ACC_OLD + '\n'
        + '                if (!block && streamIndex === undefined && !toolCall.id && (toolCall.function?.name ?? toolCall.custom?.name ?? "").length === 0) {\n'
        + '                    // dsh-mobile continuation guard (G2): a continuation chunk that omits both\n'
        + '                    // index and id must extend the single open tool call, never start a nameless one.\n'
        + '                    const openToolCalls = blocks.filter((entry) => entry.type === "toolCall");\n'
        + '                    if (openToolCalls.length === 1)\n'
        + '                        block = openToolCalls[0];\n'
        + '                }'
      const REPL = [
        { old: DECL_OLD, neu: DECL_NEW },
        { old: MAP_OLD, neu: MAP_NEW },
        { old: RESULT_OLD, neu: RESULT_NEW },
        { old: ACC_OLD, neu: ACC_NEW },
      ]
      let changed = 0
      for (const { old, neu } of REPL) {
        if (s.includes(neu)) continue
        if (!s.includes(old)) throw new Error('pi-toolcall 锚点未命中：' + old.slice(0, 90).replace(/\n/g, '\\n') + '…——引擎升级后请人工核对 convertMessages / ensureToolCallBlock')
        s = replaceOnce(s, old, neu)
        changed++
      }
      if (!s.includes('dsh-mobile tool_call guard (G2)') || !s.includes('dsh-mobile continuation guard (G2)')) {
        throw new Error('pi-toolcall 复核失败——不写回')
      }
      console.log(`  pi-toolcall-G2: ${changed} 处锚点替换`)
      return s
    },
  },

  // ── combo-probe-P1：把 compose 探针送进产品内，收口 C6 的 t_compose_total=-1（0.14.1 块F，scope=engine）──
  // 背景（T6 设备实测的真因 + 详档 §5.1 C6/P-AC-04）：t_compose_total 在设备上 42/42 恒为 -1——探针
  // 从未接进产品。把 scripts/perf/count-compose.mjs 打进快照或由 inject-all 注入是**结构性无效**的：
  //   ① 时机错：count-compose 的 TOTAL 只在 process.on('exit') 打印，那一刻落在 killExistingEngine()
  //      内、早于 rotateEngineLog() ⇒ 上一代临终写的 TOTAL 被 engine.log → engine.log.1 搬走，新生代
  //      probe tail 从新文件偏移 0 起读 ⇒ 即使打进出厂件，大概率仍读到 -1。
  //   ② 会引入更坏的假绿：--import/NODE_OPTIONS 在 file-based worker 线程里也会执行（Node v24.17
  //      实测），引擎树至少 5 处 worker；worker 临终打 `TOTAL calls=0 totalMs=0`，而解析取**最后一条**
  //      TOTAL ⇒ 变成「非 -1 但为 0」——门禁 C6 只查 != -1，抓不到。且 NODE_OPTIONS 会被 agent 的全部
  //      node 子进程继承、preload 缺 COMBO_LIB 时直接 exit(2) ⇒ 打坏用户工具链。
  // 本补丁（方案 d）：在**产品内**的 compose() 返回处打印探针行。C3 启动收敛后，首个完整图在
  // Loader settle barrier 后、connection ready 前发布；运行期 compose 仍在原调用点同步记录。不新增快照成员（避开 check-snapshot-file-modes
  // 时序与「测量脚本进产品树」争议）；壳侧解析器零改动。
  // 关键三件事：
  //   - **只主线程打印**：非主线程一律不安装探针。worker 的 calls=0 TOTAL 绝不能成为壳侧解析到的
  //     最后一条 TOTAL（否则真读数被冒充成 0，即上面 ② 的假绿）。
  //   - 输出行与 T2 定稿格式逐字一致，loopP99Ms/loopSamples 无值时报 -1（绝不省字段）。
  //   - 同时打 `[perf] compose #N at=.. dur=..` 行：C2/C3 需要单次 dur，只有 TOTAL 不足以判 C2。
  'combo-probe-P1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile combo probe (P1)')
      && s.includes('dshMobileComboProbeEmit')
      && s.includes('dshMobileComboProbeStartupFlush')
      && hasInitialClientGraph(s)
      && s.includes('clearInterval(dshMobileComboProbeLoopTimer)')
      && s.includes('dshMobileBootAttribution?.mark("p1-wait-start", started)')
      && s.includes('dshMobileBootAttribution?.mark("p1-settled", started + duration)')
      && s.includes('import { isMainThread } from "node:worker_threads";')
      // 主线程门：探针块必须带 isMainThread 分支（worker 的 calls=0 不得冒充真读数）。
      && s.includes('if (!isMainThread) {')
      && s.includes('} else {'),
    apply: (s) => {
      const samplerAnchor = 'if (gap > 0 && stats.samples < dshMobileComboProbeLoopMaxSamples) stats.add(gap);'
      const stopSampler = '\n\t\t\tif (stats.samples === dshMobileComboProbeLoopMaxSamples) clearInterval(dshMobileComboProbeLoopTimer);'
      const phaseAnchor = '\tconst startMs = Math.max(0, started - dshMobileComboProbeT0);'
      const bridgeP1 = [
        '\tif (name === "loader-settle-wait") {',
        '\t\tglobalThis.__dshMobileBootAttribution?.mark("p1-wait-start", started);',
        '\t\tglobalThis.__dshMobileBootAttribution?.mark("p1-settled", started + duration);',
        '\t}',
      ].join('\n')
      const extendProbe = (source) => {
        if (!source.includes(samplerAnchor + stopSampler)) {
          source = replaceOnce(source, samplerAnchor, samplerAnchor + stopSampler)
        }
        if (!source.includes(bridgeP1 + '\n' + phaseAnchor)) {
          source = replaceOnce(source, phaseAnchor, bridgeP1 + '\n' + phaseAnchor)
        }
        return source
      }
      if (s.includes('dsh-mobile combo probe (P1)') && s.includes('dshMobileComboProbeEmit')
        && s.includes('dshMobileComboProbeStartupFlush') && s.includes('dshMobileComboProbeEmptyGraph')) {
        return extendProbe(upgradeInitialClientGraph(s))
      }
      const upgradingProbe = s.includes('dsh-mobile combo probe (P1)') && s.includes('dshMobileComboProbeEmit')
      s = installInitialClientGraph(s)
      // ① import：锚点选 node:crypto 行——combo 家族里 A3/A5/C3 撤销后，这行只剩探针自己会碰。
      const IMPORT_ANCHOR = 'import { createHash } from "node:crypto";'
      const IMPORTS = [
        IMPORT_ANCHOR,
        '/* dsh-mobile combo probe (P1): the compose probe is part of the product, so the shell parses',
        ' * the real reading from engine.log instead of a measurement preload that never lands. */',
        'import { isMainThread } from "node:worker_threads";',
      ].join('\n')
      if (!s.includes('import { isMainThread } from "node:worker_threads";')) {
        if (!s.includes(IMPORT_ANCHOR)) throw new Error('combo-probe 锚点未命中：node:crypto import 行（引擎升级后请人工核对 dsh-client-modules）')
        s = replaceOnce(s, IMPORT_ANCHOR, IMPORTS)
      }
      // ② 探针块：装在类定义之后、export 之前（wrap prototype.compose —— 打印点即 compose() 返回处）。
      const EXPORT_ANCHOR = 'export { ClientModuleRegistry, ClientModuleRegistry as default, bootInjections, orderByModuleGraph, stripClientSuffix };'
      const BLOCK = [
        '/* dsh-mobile combo probe (P1): TOTAL/compose probe lines printed from inside the product at',
        ' * every composition return. Startup coalesces loader activations at the settle barrier; later',
        ' * runtime/HMR compositions remain synchronous at their original call sites. */',
        'const DSH_MOBILE_COMBO_PROBE_STATS = { calls: 0, totalMs: 0, firstAt: null, singleRequests: 0 };',
        'const dshMobileComboProbeInstances = /* @__PURE__ */ new Set();',
        'const dshMobileComboProbePhaseNames = new Set(["constructor-flush", "loader-settle-wait", "deferred-startup-flush", "loader-settle-to-first-compose-start"]);',
        'const dshMobileComboProbePhases = new Map();',
        'const dshMobileComboProbePhaseWindowMs = 250;',
        'const dshMobileComboProbePhaseState = { loaderSettledAt: null, firstPostSettleComposeAt: null };',
        'const dshMobileComboProbeT0 = performance.now();',
        '/* C3: preserve the exact empty graph shape/hash without composing an empty table. */',
        INITIAL_GRAPH_HELPER,
        '/**',
        ' * C4 event-loop sampler. The perf_hooks event-loop-delay monitor cannot see a synchronous',
        ' * block that begins in the same tick as enable(): its histogram measures only its own timer',
        ' * lateness, and a timer that has not fired yet records nothing (device: a 2.0s startup block',
        ' * read as 11ms while an independent interval watcher saw the whole 2.0s). This sampler anchors',
        ' * a wall-clock baseline at arm time instead, so the first observed gap spans everything since',
        ' * arming, including a block already in progress. The window freezes at the sample cap.',
        ' */',
        'function dshMobileComboProbeLoopHistogram() {',
        '\tconst gaps = [];',
        '\treturn {',
        '\t\tsamples: 0,',
        '\t\tadd(gap) { gaps.push(gap); this.samples += 1; },',
        '\t\tpercentile(p) {',
        '\t\t\tif (gaps.length === 0) return -1;',
        '\t\t\tconst sorted = [...gaps].sort((a, b) => a - b);',
        '\t\t\tconst idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));',
        '\t\t\treturn Number(sorted[idx].toFixed(1));',
        '\t\t},',
        '\t};',
        '}',
        'let dshMobileComboProbeLoopStats;',
        'let dshMobileComboProbeLoopTimer;',
        'const dshMobileComboProbeLoopResolutionMs = 10;',
        'const dshMobileComboProbeLoopMaxSamples = 8192;',
        '/** Arm the sampler once; it must never throw into composition (C4 then reports -1/-1). */',
        'function dshMobileComboProbeArmLoopSampler() {',
        '\tif (dshMobileComboProbeLoopTimer !== void 0) return;',
        '\ttry {',
        '\t\tconst stats = dshMobileComboProbeLoopHistogram();',
        '\t\tdshMobileComboProbeLoopStats = stats;',
        '\t\tlet last = performance.now();',
        '\t\tconst tick = () => {',
        '\t\t\tconst now = performance.now();',
        '\t\t\tconst gap = now - last;',
        '\t\t\tlast = now;',
        '\t\t\tif (gap > 0 && stats.samples < dshMobileComboProbeLoopMaxSamples) stats.add(gap);',
        '\t\t};',
        '\t\tdshMobileComboProbeLoopTimer = setInterval(tick, dshMobileComboProbeLoopResolutionMs);',
        '\t\tdshMobileComboProbeLoopTimer.unref?.();',
        '\t} catch {',
        '\t\tdshMobileComboProbeLoopStats = void 0;',
        '\t\tdshMobileComboProbeLoopTimer = void 0;',
        '\t}',
        '}',
        'let dshMobileComboProbePhaseTimer;',
        '/** A3 cache stats are published by combo-cache-A3; a missing block must not drop the field. */',
        'function dshMobileComboProbeCacheLine() {',
        '\tconst stats = globalThis.__dshMobileComboCacheStats;',
        '\treturn stats === void 0 ? "comboCache=none hits=0 misses=0"',
        '\t\t: `comboCache=${stats.state} hits=${stats.hits} misses=${stats.misses}`;',
        '}',
        '/** A5 lazy counter: distinguishes “已经延迟” from “探针没接上” (the -1 lesson). */',
        'function dshMobileComboProbeSingles() {',
        '\tconst value = globalThis.__dshMobileComboLazyStats?.singleBuilds;',
        '\treturn typeof value === "number" && Number.isFinite(value) ? value : -1;',
        '}',
        '/** C4 event-loop reading; without a sampler both fields still print, as -1 (never omitted). */',
        'function dshMobileComboProbeLoopLine() {',
        '\tconst stats = dshMobileComboProbeLoopStats;',
        '\tif (stats === void 0 || stats.samples === 0) return "loopP99Ms=-1 loopSamples=-1";',
        '\tconst p99 = stats.percentile(99);',
        '\treturn `loopP99Ms=${p99 < 0 ? -1 : p99} loopSamples=${stats.samples}`;',
        '}',
        '/**',
        '* Phase names are a fixed allowlist, so this map has a hard four-row bound. A phase window',
        '* closes 250 ms after its first event; later events aggregate into it without resetting the',
        '* deadline. Repeated startup activity therefore cannot grow a queue or postpone publication.',
        '* Durations are wall-clock milliseconds; forwardedCallbacks is distinct from observations.',
        '*/',
        'function dshMobileComboProbeSchedulePhases() {',
        '\tif (dshMobileComboProbePhaseTimer !== void 0) return;',
        '\tdshMobileComboProbePhaseTimer = setTimeout(() => {',
        '\t\tdshMobileComboProbePhaseTimer = void 0;',
        '\t\tfor (const phase of dshMobileComboProbePhases.values()) {',
        '\t\t\tconsole.log(`[perf] phase name=${phase.name} startMs=${phase.startMs.toFixed(1)} durTotalMs=${phase.durTotalMs.toFixed(1)} durMaxMs=${phase.durMaxMs.toFixed(1)} observations=${phase.observations} forwardedCallbacks=${phase.forwardedCallbacks}`);',
        '\t\t}',
        '\t\tdshMobileComboProbePhases.clear();',
        '\t}, dshMobileComboProbePhaseWindowMs);',
        '\tdshMobileComboProbePhaseTimer.unref?.();',
        '}',
        '/** Keep startup timings bounded and separate from C4/TOTAL sampling. */',
        'function dshMobileComboProbeRecordPhase(name, started, duration, forwardedCallbacks = 0) {',
        '\tif (!dshMobileComboProbePhaseNames.has(name) || !Number.isFinite(started) || !Number.isFinite(duration) || !Number.isFinite(forwardedCallbacks)) return;',
        '\tconst startMs = Math.max(0, started - dshMobileComboProbeT0);',
        '\tconst durationMs = Math.max(0, duration);',
        '\tconst callbacks = Math.max(0, Math.floor(forwardedCallbacks));',
        '\tlet phase = dshMobileComboProbePhases.get(name);',
        '\tif (phase === void 0) { phase = { name, startMs, durTotalMs: 0, durMaxMs: 0, observations: 0, forwardedCallbacks: 0 }; dshMobileComboProbePhases.set(name, phase); }',
        '\tphase.startMs = Math.min(phase.startMs, startMs);',
        '\tphase.durTotalMs += durationMs;',
        '\tphase.durMaxMs = Math.max(phase.durMaxMs, durationMs);',
        '\tphase.observations += 1;',
        '\tphase.forwardedCallbacks += callbacks;',
        '\tdshMobileComboProbeSchedulePhases();',
        '}',
        '/**',
        '* Print the compose and TOTAL lines immediately. Their field set and order are the contract shared',
        '* with scripts/perf/count-compose.mjs, scripts/check-boot-budget.mjs and the shell parser: the',
        '* TOTAL line always carries calls/totalMs/instances/firstAt/singles/loopP99Ms/loopSamples and',
        '* the cache line.',
        '* @param atMs - milliseconds from module load to this composition start.',
        '* @param durationMs - this composition duration in milliseconds.',
        '* @param records - composed record count, or -1 when unavailable.',
        '*/',
        'function dshMobileComboProbeEmit(atMs, durationMs, records) {',
        '\tconst stats = DSH_MOBILE_COMBO_PROBE_STATS;',
        '\tconst instances = dshMobileComboProbeInstances.size;',
        '\tconst singles = dshMobileComboProbeSingles();',
        '\tconst cache = dshMobileComboProbeCacheLine();',
        '\tconsole.log(`[perf] compose #${stats.calls} at=${atMs.toFixed(0)}ms dur=${durationMs.toFixed(0)}ms instances=${instances} records=${records} singles=${singles} ${cache}`);',
        '\tconst firstAt = stats.firstAt === null ? -1 : stats.firstAt;',
        '\tconsole.log(`[perf] TOTAL calls=${stats.calls} totalMs=${stats.totalMs.toFixed(0)} instances=${instances} firstAt=${firstAt === -1 ? -1 : `${firstAt.toFixed(0)}ms`} singles=${singles} ${dshMobileComboProbeLoopLine()} ${cache}`);',
        '\t/* dsh-mobile combo probe (P1): the C5 reverse judge reads a boot-time line. Emitting it here',
        '\t * (instead of relying on the measurement preload) keeps that judge evaluable in production,',
        '\t * where no preload is installed — otherwise C5 would be permanently unmeasurable on device. */',
        '\tif (stats.calls === 1) console.log(`[perf] boot singles=${singles} records=${records}`);',
        '}',
        '/** C5 positive control: a requested single-row URL must leave evidence that the counter moved. */',
        'function dshMobileComboProbeSingleEvent(atMs, singles) {',
        '\tDSH_MOBILE_COMBO_PROBE_STATS.singleRequests += 1;',
        '\tconsole.log(`[perf] single #${DSH_MOBILE_COMBO_PROBE_STATS.singleRequests} at=${atMs.toFixed(0)}ms singles=${singles}`);',
        '}',
        'if (!isMainThread) {',
        '\t/* dsh-mobile combo probe (P1): a non-main thread must never emit the probe. The shell keeps',
        '\t * the LAST TOTAL line, so a worker’s `calls=0` reading would be mistaken for the real one —',
        '\t * a fake zero that a `!= -1` gate cannot catch. */',
        '} else {',
        '\tconst dshMobileComboProbeProto = ClientModuleRegistry.prototype;',
        '\tconst dshMobileComboProbeOriginal = dshMobileComboProbeProto.compose;',
        '\tdshMobileComboProbeProto.compose = function (...args) {',
        '\t\tconst started = performance.now();',
        '\t\tif (DSH_MOBILE_COMBO_PROBE_STATS.firstAt === null) DSH_MOBILE_COMBO_PROBE_STATS.firstAt = started - dshMobileComboProbeT0;',
        '\t\tDSH_MOBILE_COMBO_PROBE_STATS.calls += 1;',
        '\t\tdshMobileComboProbeInstances.add(this);',
        '\t\tconst result = dshMobileComboProbeOriginal.apply(this, args);',
        '\t\tconst duration = performance.now() - started;',
        '\t\tif (dshMobileComboProbePhaseState.loaderSettledAt !== null && dshMobileComboProbePhaseState.firstPostSettleComposeAt === null) {',
        '\t\t\tdshMobileComboProbePhaseState.firstPostSettleComposeAt = started;',
        '\t\t\tdshMobileComboProbeRecordPhase("loader-settle-to-first-compose-start", dshMobileComboProbePhaseState.loaderSettledAt, started - dshMobileComboProbePhaseState.loaderSettledAt);',
        '\t\t}',
        '\t\tDSH_MOBILE_COMBO_PROBE_STATS.totalMs += duration;',
        '\t\tdshMobileComboProbeEmit(started - dshMobileComboProbeT0, duration, this.table?.size ?? -1);',
        '\t\treturn result;',
        '\t};',
        '\t/* dshMobileComboProbeStartupFlush: aggregate loader activations until the shared',
        '\t * loader settle barrier. The constructor flush stays synchronous; only later dirty',
        '\t * microtask flushes are held. The settle continuation is registered before the Web',
        '\t * carrier readiness continuation (modules precede connection in the bundle roster). */',
        '\tconst dshMobileComboProbeOriginalFlush = dshMobileComboProbeProto.flush;',
        '\tconst dshMobileComboProbeMeasuredFlush = (receiver, onError, phaseName, forwardedCallbacks = 0) => {',
        '\t\tconst started = performance.now();',
        '\t\ttry { return dshMobileComboProbeOriginalFlush.call(receiver, onError); }',
        '\t\tfinally { dshMobileComboProbeRecordPhase(phaseName, started, performance.now() - started, forwardedCallbacks); }',
        '\t};',
        '\tconst dshMobileComboProbeStartupStates = new WeakMap();',
        '\tdshMobileComboProbeProto.flush = function (onError) {',
        '\t\tlet state = dshMobileComboProbeStartupStates.get(this);',
        '\t\tif (state === void 0) {',
        '\t\t\tstate = { settled: false, callbacks: [] };',
        '\t\t\tdshMobileComboProbeStartupStates.set(this, state);',
        '\t\t\tlet wait;',
        '\t\t\tconst waitStarted = performance.now();',
        '\t\t\ttry { wait = this.ctx?.loader?.await?.(); } catch { wait = void 0; }',
        '\t\t\tif (wait && typeof wait.then === "function") {',
        '\t\t\t\tPromise.resolve(wait).then(() => {',
        '\t\t\t\t\tconst settledAt = performance.now();',
        '\t\t\t\t\tdshMobileComboProbePhaseState.loaderSettledAt = settledAt;',
        '\t\t\t\t\tdshMobileComboProbeRecordPhase("loader-settle-wait", waitStarted, settledAt - waitStarted);',
        '\t\t\t\t\tstate.settled = true;',
        '\t\t\t\t\tif (state.callbacks.length > 0) { const callbacks = state.callbacks.splice(0); dshMobileComboProbeMeasuredFlush(this, err => { for (const callback of callbacks) callback(err); }, "deferred-startup-flush", callbacks.length); }',
        '\t\t\t\t}, () => {',
        '\t\t\t\t\tconst settledAt = performance.now();',
        '\t\t\t\t\tdshMobileComboProbePhaseState.loaderSettledAt = settledAt;',
        '\t\t\t\t\tdshMobileComboProbeRecordPhase("loader-settle-wait", waitStarted, settledAt - waitStarted);',
        '\t\t\t\t\tstate.settled = true;',
        '\t\t\t\t\tif (state.callbacks.length > 0) { const callbacks = state.callbacks.splice(0); dshMobileComboProbeMeasuredFlush(this, err => { for (const callback of callbacks) callback(err); }, "deferred-startup-flush", callbacks.length); }',
        '\t\t\t\t});',
        '\t\t\t} else {',
        '\t\t\t\tstate.settled = true;',
        '\t\t\t\tconst settledAt = performance.now();',
        '\t\t\t\tdshMobileComboProbePhaseState.loaderSettledAt = settledAt;',
        '\t\t\t\tdshMobileComboProbeRecordPhase("loader-settle-wait", waitStarted, settledAt - waitStarted);',
        '\t\t\t}',
        '\t\t\treturn dshMobileComboProbeMeasuredFlush(this, onError, "constructor-flush");',
        '\t\t}',
        '\t\tif (!state.settled) { if (onError) state.callbacks.push(onError); return; }',
        '\t\treturn dshMobileComboProbeOriginalFlush.call(this, onError);',
        '\t};',
        '\t/* C5 positive control also lives in the product: a served single-row URL prints the line that',
        '\t * proves the lazy counter moved. Without it, “singles stayed 0” cannot be told apart from',
        '\t * “the probe never ran” — the exact lesson of t_compose_total being stuck at -1. */',
        '\tconst dshMobileComboProbeSingleOriginal = dshMobileComboProbeProto.dshMobileSingleComboResponse;',
        '\tif (typeof dshMobileComboProbeSingleOriginal === "function") {',
        '\t\tdshMobileComboProbeProto.dshMobileSingleComboResponse = function (...args) {',
        '\t\t\tconst result = dshMobileComboProbeSingleOriginal.apply(this, args);',
        '\t\t\tif (result !== void 0) dshMobileComboProbeSingleEvent(performance.now() - dshMobileComboProbeT0, dshMobileComboProbeSingles());',
        '\t\t\treturn result;',
        '\t\t};',
        '\t}',
        '\t/* Arm at module load: the cold-start block begins in this very tick, so the sampler must',
        '\t * anchor its baseline here; deferring the arm would place the baseline after the block. */',
        '\tdshMobileComboProbeArmLoopSampler();',
        '}',
        EXPORT_ANCHOR,
      ].join('\n')
      if (upgradingProbe) {
        const exportAt = s.indexOf(EXPORT_ANCHOR)
        const blockAt = s.lastIndexOf('/* dsh-mobile combo probe (P1):', exportAt)
        if (exportAt < 0 || blockAt < 0) throw new Error('combo-probe 升级锚点未命中：旧探针块（引擎升级后请人工核对 dsh-client-modules）')
        s = s.slice(0, blockAt) + BLOCK
      } else {
        if (!s.includes(EXPORT_ANCHOR)) throw new Error('combo-probe 锚点未命中：模块 export 行（引擎升级后请人工核对 dsh-client-modules）')
        s = replaceOnce(s, EXPORT_ANCHOR, BLOCK)
      }
      if (!s.includes('dsh-mobile combo probe (P1)')
        || !s.includes('dshMobileComboProbeEmit')
        || !s.includes('import { isMainThread } from "node:worker_threads";')
        || !s.includes('if (!isMainThread) {')) {
        throw new Error('combo-probe 复核失败——不写回')
      }
      return extendProbe(s)
    },
  },

  'boot-attribution': {
    file: BOOT_ATTRIBUTION_FILE,
    additionalFiles: BOOT_ATTRIBUTION_ADDITIONAL,
    scope: 'engine',
    check: (s) => patchBootAttribution(BOOT_ATTRIBUTION_FILE, s) === s
      && BOOT_ATTRIBUTION_ADDITIONAL.every(file => {
        const source = loadImpl(file, CURRENT_STAGE_ROOT)
        return patchBootAttribution(file, source) === source
      }),
    apply: (s) => {
      const primary = patchBootAttribution(BOOT_ATTRIBUTION_FILE, s)
      for (const file of BOOT_ATTRIBUTION_ADDITIONAL) {
        IMPL_state[file] = patchBootAttribution(file, loadImpl(file, CURRENT_STAGE_ROOT))
      }
      return primary
    },
  },

  // ── perf-compile-cache-flush-N2：NODE_COMPILE_CACHE 主动落盘（2026-09-14 缓存审计，scope=engine）──
  // 背景（2026-09-14 设备实测 + Node v24 文档）：Node 只在**进程正常退出**时把编译缓存写盘；
  // 壳侧停引擎是有界宽限的 SIGTERM→SIGKILL（EngineManager.killExistingEngine），Android 还会整进程
  // 回收——设备上 09-12 23:07 之后零新增条目，而 09-14 三次快照刷新换过引擎树，换掉的模块每次冷启
  // 都重新编译。修法：入口 bin.js 周期 flush（40 s 首刷 + 5 min）并在 exit 兜底；不注册信号处理，
  // 不改变任何命令的退出语义。flush 是同步调用，失败按 Node 契约静默忽略。
  // client-registry-scan-C4 已退役：0.2.2-rc.1 上游 flush 自己先建 entriesByName 表再逐项 processOne(entryName, entries)，
  // 「一批只扫一次 loader」由上游提供。退役契约见 tests/client-registry-scan-C4-retired.test.mjs。
  'session-client-time-zone-1950': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/client.js',
    scope: 'engine',
    check: hasSessionClientTimeZone,
    apply: patchSessionClientTimeZone,
  },
  'client-index-loader-barrier-G2': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-frontend-static/lib/index.js',
    scope: 'engine',
    check: hasClientIndexLoaderBarrier,
    apply: planClientIndexLoaderBarrier,
  },
  'frontend-index-no-store-C1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-frontend-static/lib/index.js',
    scope: 'engine',
    check: (s) => hasFrontendIndexNoStore(s) && s.includes(FRONTEND_INDEX_NO_STORE_MARKER),
    apply: patchFrontendIndexNoStore,
  },
  'appboot-scope-fastpath-S1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js',
    scope: 'engine',
    check: (s) => hasAppbootScopeFastpath(s),
    apply: patchAppbootScopeFastpath,
  },
  'plugin-pnpm-platform': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-plugin-manager/lib/index.js',
    scope: 'engine',
    check: hasPluginPnpmPlatform,
    apply: patchPluginPnpmPlatform,
  },
  'typert-registry-scan-C4': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-typert-loader/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes(TYPERT_SCAN_MARKER) && s.includes('processOne(entryName, batchNames())') && s.includes('!qualifies(entryName) || registered.has(entryName)'),
    apply: planTypertRegistryScan,
  },

  'perf-compile-cache-flush-N2': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile compile cache flush (N2)')
      && s.includes('dshMobileFlushCompileCacheQuietly')
      && s.includes('setTimeout(dshMobileFlushCompileCacheQuietly, 15000)')
      && s.includes('setTimeout(dshMobileFlushCompileCacheQuietly, 60000)'),
    apply: (s) => {
      if (s.includes('dsh-mobile compile cache flush (N2)')
        && s.includes('dshMobileFlushCompileCacheQuietly')
        && s.includes('setTimeout(dshMobileFlushCompileCacheQuietly, 15000)')
        && s.includes('setTimeout(dshMobileFlushCompileCacheQuietly, 60000)')) return s
      const LEGACY_SINGLE = 'setTimeout(dshMobileFlushCompileCacheQuietly, 40000).unref();'
      if (s.includes(LEGACY_SINGLE)) {
        return replaceOnce(
          s,
          LEGACY_SINGLE,
          'setTimeout(dshMobileFlushCompileCacheQuietly, 15000).unref();\nsetTimeout(dshMobileFlushCompileCacheQuietly, 60000).unref();',
        )
      }
      // 锚 = bin.js 的最后一条顶层 import。0.2.2-rc.3 起根包自己被拆成两层：lib/bin.js 只剩
      // shebang + 两条 node: 内置 import（realpathSync / pathToFileURL），真正的 CLI 在
      // ./bin-CwxESKe-.js 里按需动态 import。所以「node:util 的 inspect」这条锚在 rc.3 逐字符消失
      // （它不是被压缩掉的，是根包入口换了形态），当前末条顶层 import 是 node:url 那行。
      // 插在 import 段之后、首个 `//#region` 之前，保证定时器与 exit 兜底在任何命令逻辑
      // （含 if (import.meta.main) 的 runCli 分派）跑起来之前就注册。
      const IMPORT_OLD = 'import { pathToFileURL } from "node:url";'
      const BLOCK = [
        'import { flushCompileCache as dshMobileFlushCompileCache } from "node:module";',
        '/* dsh-mobile compile cache flush (N2): Node persists NODE_COMPILE_CACHE entries only when the',
        ' * process exits normally; the Android shell stops the engine with a bounded SIGTERM grace and',
        ' * the OS may reclaim the app process outright, so each boot would discard the code cache for',
        ' * the module graph it just compiled. Persist periodically (and at exit) instead of relying on',
        ' * a graceful shutdown. The API is best-effort by contract; failures are ignored. */',
        'const dshMobileFlushCompileCacheQuietly = () => {',
        '\ttry {',
        '\t\tdshMobileFlushCompileCache();',
        '\t} catch {',
        '\t\t/* a failed flush must never affect the engine (Node compile-cache contract) */',
        '\t}',
        '};',
        'setTimeout(dshMobileFlushCompileCacheQuietly, 15000).unref();',
        'setTimeout(dshMobileFlushCompileCacheQuietly, 60000).unref();',
        'setInterval(dshMobileFlushCompileCacheQuietly, 300000).unref();',
        'process.on("exit", dshMobileFlushCompileCacheQuietly);',
      ].join('\n')
      if (!s.includes(IMPORT_OLD)) throw new Error('compile-cache-flush 锚点未命中：bin.js 头部 import（引擎升级后请人工核对根包）')
      s = replaceOnce(s, IMPORT_OLD, IMPORT_OLD + '\n' + BLOCK)
      if (!s.includes('dsh-mobile compile cache flush (N2)') || !s.includes('dshMobileFlushCompileCacheQuietly')) {
        throw new Error('compile-cache-flush 复核失败——不写回')
      }
      return s
    },
  },

  // ── terminal-inspector-android-D1（D14）：Android 平台进程检查器（2026-09-26 设备实测，scope=engine）──
  // 背景：侧边栏「新建终端」在设备上失败：
  //   subprocess-local: terminal inspection is unsupported on platform android
  // 真因：Android 的 Node 把 process.platform 报成 'android'（不是 'linux'），而上游
  // createProcessInspector 只映射 linux / darwin / win32 → 直接 throw。
  // 同因下 selectContainmentMode 的 platform === 'linux' 分支与 LocalTerminalHandle 的若干
  // this.platform === 'linux' 判定在 android 上也拿不到该分支。
  //
  // 口径（为什么不改壳侧、也不改上游源）：
  // - 上游树零改动（铁律）；壳侧无法改变 Node 的 process.platform。
  // - Android 就是 Linux 内核，syscall 表（x64/arm64）与 /proc 形态一致，
  //   故把 'android' 归入既有 Linux 分支是语义等价，不新增实现。
  // - 只归类，不放松任何判据：真·不支持的平台仍然照旧 throw。
  'terminal-inspector-android-D1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-subprocess-local/lib/runner-launch-2f_K_dxk.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile android is linux (D1)'),
    apply: (s) => {
      if (s.includes('dsh-mobile android is linux (D1)')) return s
      const OLD = 'function createProcessInspector(platform = process.platform, arch = process.arch, internals = DEFAULT_INTERNALS) {'
      const NEW = [
        '/* dsh-mobile android is linux (D1): Node reports process.platform === "android" on Android,',
        ' * while this dispatcher only maps linux/darwin/win32 — the terminal controller then fails with',
        ' * "terminal inspection is unsupported on platform android". Android is the Linux kernel, and',
        ' * the inspectors below are pure /proc + syscall-table readers, so android belongs to the Linux',
        ' * branch. This only widens the dispatch key; every other platform still throws. */',
        'function createProcessInspector(platform = process.platform, arch = process.arch, internals = DEFAULT_INTERNALS) {',
        '\tif (platform === "android") platform = "linux";',
      ].join(String.fromCharCode(10))
      if (!s.includes(OLD)) {
        throw new Error('terminal-inspector-android 锚点未命中：createProcessInspector——引擎升级后请人工核对 subprocess-local 构建产物')
      }
      s = replaceOnce(s, OLD, NEW)
      if (!s.includes('dsh-mobile android is linux (D1)')) throw new Error('terminal-inspector-android 复核失败——不写回')
      return s
    },
  },

  // ── file-upload-restart-R1：Agent resolver 单槽注册在 fiber 重启时必然重复（2026-09-28 模拟器 5556 实锤，scope=engine）──
  // 现象：在设置里换一次默认模型 → 内置插件面板 196 个里出现 1 个失败（api-session-controller），
  // 此后新建会话/切模型恒得 typert gateway: session/control: active Service "sessionController" is unavailable（控制面整体报废）。
  // 真因：config-editor 改写 agent-default-model 条目 config ⇒ 该 fiber 重启 ⇒ 依赖 agentDefaultModel 的
  // session-controller 跟着重启；cordis Fiber._reload 的顺序是「先执行新实例 body、再 _unload() 释放旧 effect」，
  // 所以新 SessionController 构造里的 ctx.effect(() => ctx.fileUploads.registerAgentResolver(...)) 执行时旧注册仍在槽里，
  // 上游 registerAgentResolver 对已占用槽直接 throw（file-upload: Agent resolver is already registered）
  // ⇒ 新 fiber 判 FAILED，旧 fiber 随后释放，服务永久缺席（不是 pending，启动审计也不拦）。
  // 为什么改注册表一侧而不是 session-controller：单槽语义下「同槽覆盖」与上游意图等价，且全文只有这一个调用方；
  // 不依赖 cordis 内部顺序，重启任意次数都成立。
  // 不变量：仍只有一个槽（不新增第二槽）；disposer 保留身份判据（旧 fiber 的 disposer 不会清掉新注册）。
  'file-upload-restart-R1': {
    file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-file-upload/lib/index.js',
    scope: 'engine',
    check: (s) => s.includes('dsh-mobile file-upload resolver replace (R1)'),
    apply: (s) => {
      if (s.includes('dsh-mobile file-upload resolver replace (R1)')) return s
      const OLD = [
        '\t\t\tif (this.agentResolution.resolver !== void 0) throw new Error("file-upload: Agent resolver is already registered");',
        '\t\t\tthis.agentResolution.resolver = resolve;',
      ].join('\n')
      const NEW = [
        '\t\t\t/* dsh-mobile file-upload resolver replace (R1): cordis runs the new plugin body before',
        "\t\t\t * disposing the previous fiber's effects, so a restart re-registers while the old resolver",
        '\t\t\t * is still installed. Replace in the single slot instead of refusing; the identity-guarded',
        "\t\t\t * disposer below keeps the previous fiber's disposer from clearing this registration. */",
        '\t\t\tthis.agentResolution.resolver = resolve;',
      ].join('\n')
      if (!s.includes(OLD)) {
        throw new Error('file-upload 锚点未命中：registerAgentResolver 的 already-registered 守卫——引擎升级后请人工核对 dsh-client-file-upload 构建产物')
      }
      s = replaceOnce(s, OLD, NEW)
      if (!s.includes('dsh-mobile file-upload resolver replace (R1)') || s.includes('Agent resolver is already registered')) {
        throw new Error('file-upload 复核失败——不写回')
      }
      return s
    },
  },
}

// Both provider shapes share the same registry entry and target file.
const digestGuardId = 'fs-local-digest-guard-B'
IMPLS[digestGuardId] = withDelegatedDigestGuard(IMPLS[digestGuardId])

// ── 登记表 ↔ 实现 交叉校验（漂移即拒）──
const regIds = registry.patches.map((p) => p.id)
const implIds = Object.keys(IMPLS)
const onlyReg = regIds.filter((id) => !implIds.includes(id))
const onlyImpl = implIds.filter((id) => !regIds.includes(id))
if (onlyReg.length || onlyImpl.length) {
  console.error(`registry.json 与 apply-patches.mjs IMPLS 不同步：仅登记表有 [${onlyReg}]，仅实现有 [${onlyImpl}]`)
  process.exit(1)
}

// ── CLI ──
const argv = process.argv.slice(2)
const vendorRoot = argv[0]
const flags = argv.slice(1)
const mode = flags.includes('--apply') ? 'apply' : flags.includes('--list') ? 'list' : 'check'
const onlyIdx = flags.indexOf('--only')
const onlyRaw = onlyIdx >= 0 ? flags[onlyIdx + 1] : undefined
// issue #1569：「--only 后面没给值」与「写错 id」都是**调用错误**，不能落进「零补丁 + ALL OK」。
// 旧实现直接 flags[i+1].split(...)，缺值即 TypeError 穿出（一串栈而不是用法说明）。
if (onlyIdx >= 0 && (typeof onlyRaw !== 'string' || onlyRaw.trim() === '' || onlyRaw.startsWith('--'))) {
  console.error('用法错误：--only 后面必须给补丁 id（多个用逗号分隔，id 列见 --list）')
  process.exit(2)
}
const only = typeof onlyRaw === 'string' ? onlyRaw.split(',').map((s) => s.trim()).filter((s) => s !== '') : null
const scopeIdx = flags.indexOf('--scope')
const scope = scopeIdx >= 0 ? flags[scopeIdx + 1] : 'vendor'
if (!['vendor', 'engine', 'all'].includes(scope)) {
  console.error('--scope 仅支持 vendor | engine | all（vendor=vendored plugins；engine=快照引擎树，build-snapshot 用）')
  process.exit(2)
}
const scopeOf = (p) => p.scope ?? 'vendor'
if (!vendorRoot || flags.some((f) => f.startsWith('-') && !['--check', '--apply', '--list', '--only', '--scope'].includes(f))) {
  console.error('用法: node scripts/patches/apply-patches.mjs <vendorRoot|stageRoot> [--check|--apply|--list] [--only id1,id2] [--scope vendor|engine|all]')
  process.exit(2)
}

// issue #1569：--only 的 id 必须先做存在性校验。旧实现过滤后照常往下走，写错一个 id 的结果是
// 「0 补丁执行 + ALL OK（0/0）+ exit 0」——与「57 条全验过」在日志上完全同形，追版时会把
// 「一条都没验」当成「已修好」。registry 的 summary 与 id 长得很像，这种手误是常态。
if (only !== null) {
  const known = new Set(regIds)
  const unknown = only.filter((id) => !known.has(id))
  if (unknown.length > 0) {
    // exit 2 = 用法错误（与 --scope 非法同档）：顺手给出最接近的候选，省一次 --list。
    const hint = unknown.map((id) => {
      const near = regIds.filter((k) => k.includes(id) || id.includes(k)).slice(0, 3)
      return near.length > 0 ? id + '（相近：' + near.join(', ') + '）' : id
    })
    console.error('--only 里有 registry 不认识的补丁 id：' + hint.join('；')
      + '——registry 共 ' + regIds.length + ' 条，用 --list 查看全部 id')
    process.exit(2)
  }
}

const order = registry.patches.filter((p) => scope === 'all' || scopeOf(p) === scope).map((p) => p.id).filter((id) => !only || only.includes(id))
// issue #1569 第二条守卫：only 非空却一条也没选中（典型：所给 id 真实存在，但不在当前 scope 里）。
// 此时「0/0 ALL OK」同样是假绿，必须判失败。
if (only !== null && order.length === 0) {
  const scopePool = registry.patches.filter((p) => scope === 'all' || scopeOf(p) === scope).map((p) => p.id)
  console.error('--only 没有选中任何补丁：所给 id 不在当前 scope=' + scope + ' 里（该 scope 共 '
    + scopePool.length + ' 条）。换 --scope all，或用 --list 核对 id')
  process.exit(1)
}
if (mode === 'list') {
  for (const p of registry.patches) {
    const status = p.soft ? 'soft' : 'gate'
    console.log(`${p.id.padEnd(16)} [${status}] ${p.target}  ${p.summary}  来源: ${p.provenance}`)
  }
  process.exit(0)
}

let applied = 0
let failed = 0
const touched = new Set()

/* H-2：G3 需要从**被施加的那棵树**读出上游 bundle 的行面（装配清单真源②）。
 * apply() 的签名只有 (src)，故用模块级变量把当前 vendorRoot 传进去——本脚本是单进程串行施加，
 * 不存在并发歧义。 */
let CURRENT_STAGE_ROOT = null

/** 前提补丁（registry.requires）：前提未打时依赖补丁的锚点不可能命中——提前给出精确诊断。 */
const requirementFailure = (meta) => {
  for (const dep of meta?.requires ?? []) {
    const dimpl = IMPLS[dep]
    if (!dimpl) return `requires 声明的补丁 ${dep} 没有实现（registry/IMPLS 漂移）`
    let dsrc
    try {
      dsrc = loadImpl(dimpl.file, vendorRoot)
    } catch {
      return `前提补丁 ${dep} 的目标文件缺失（${dimpl.file}）`
    }
    // #1578：前提补丁的 check 在锚点漂移时会抛错；必须转成诊断文本，而不是穿出主循环（会跳过回滚）。
    let depOk
    try {
      depOk = dimpl.check(dsrc)
    } catch (e) {
      return `前提补丁 ${dep} 的 check 抛错（锚点可能已漂移）：${e.message}`
    }
    if (!depOk) return `前提补丁 ${dep} 未打（marker 不在场）——先施加 ${dep}，否则本补丁只会在原地空转`
  }
  return null
}

CURRENT_STAGE_ROOT = vendorRoot
for (const id of order) {
  const impl = IMPLS[id]
  const meta = registry.patches.find((p) => p.id === id)
  let src
  const secondaryBefore = new Map()
  // #1578：目标解析、前提检查与 check 都可能抛错；全部纳入 try，保证失败走 failed++ → 整树回滚。
  try {
    if (meta.targetDiscovery) impl.file = resolveEnginePatchFile(vendorRoot, meta)
    src = loadImpl(impl.file, vendorRoot)
    for (const file of impl.additionalFiles ?? []) secondaryBefore.set(file, loadImpl(file, vendorRoot))
  } catch (e) {
    console.error(`[fail] ${id}: 目标解析/读取失败 ${impl.file}（${e.message}）`)
    failed++
    continue
  }
  const missingDep = requirementFailure(meta)
  if (missingDep) {
    console.error(`[fail] ${id}: ${missingDep}`)
    failed++
    continue
  }
  let alreadyApplied
  try {
    alreadyApplied = impl.check(src)
  } catch (e) {
    console.error(`[fail] ${id}: check 抛错（锚点可能已漂移）：${e.message}`)
    failed++
    continue
  }
  if (alreadyApplied) {
    console.log(`[skip] ${id} 已应用（${impl.file}）`)
    continue
  }
  if (mode === 'check') {
    if (meta.soft) {
      console.warn(`[warn] ${id} 缺席（soft 补丁，不拒打包）——锚点可能已变，请人工核对 ${impl.file}`)
      continue
    }
    console.error(`[fail] ${id} 缺席（${impl.file}）——${meta.summary}`)
    failed++
    continue
  }
  try {
    const next = impl.apply(src)
    // FX-E19：check() 为假却「施加后零改动」= 锚点未命中（典型：前提补丁未打）。
    // 旧实现照打 `[ok] applied` 并报 `ALL OK`，制造假绿 apply——零改动必须失败。
    const secondaryChanged = [...secondaryBefore].some(([file, before]) => IMPL_state[file] !== before)
    if (next === src && !secondaryChanged) {
      console.error(`[fail] ${id}: apply 零改动（锚点未命中或前提补丁未打）——拒绝报 ALL OK；请人工核对 ${impl.file}`)
      failed++
      continue
    }
    if (!impl.check(next)) {
      console.error(`[fail] ${id}: 施加后自验失败（marker 仍不在场）——不写回 ${impl.file}`)
      failed++
      continue
    }
    IMPL_state[impl.file] = next
    touched.add(impl.file)
    saveImpl(impl.file, vendorRoot)
    for (const file of impl.additionalFiles ?? []) { touched.add(file); saveImpl(file, vendorRoot) }
    applied++
    console.log(`[ok]   ${id} applied（${impl.file}）`)
  } catch (e) {
    console.error(`[fail] ${id}: ${e.message}`)
    failed++
  }
}

if (mode === 'apply') {
  console.log(`applied ${applied}/${order.length}${failed ? `，失败 ${failed}` : ''}`)
  if (failed) {
    // issue #1385：失败即回滚。此前只 exit(1)，目录停在前 N-1 个补丁已落盘的混合态，
    // 下一次构建从混合态继续，且日志里看不出哪几个文件被改了。
    const restored = rollbackAll(vendorRoot)
    console.error(`[rollback] 已还原 ${restored} 个文件的施加前字节（失败 ${failed} 个补丁）`)
    process.exit(1)
  }
} else if (failed) {
  process.exit(1)
}
console.log(`apply-patches: ALL OK（${order.length - failed}/${order.length}，mode=${mode}，changed=${applied}）`)
