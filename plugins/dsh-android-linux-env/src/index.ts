/**
 * dsh-android-linux-env — 工具链与环境设置面板（PRD F1.3/F1.0/F1.5，M3.2）
 *
 * 服务面（本版）：工具链状态探测、环境配方导出/查看、共享目录表与镜像设置视图、
 * 重置入口（工具链状态视图 + 引导）。设置页浏览器端面（client inject slots）随后批接入。
 *
 * 环境配方（可重放描述，PRD F1.3）：主目录配置 + 环境变量 + dpkg 包清单 + 共享目录表 + 镜像选择；
 * 导出不含任何密钥（.credentials/.env 值一律排除）。
 * 共享目录表为全局单一实例：本插件是引擎侧的读写面（实际存储挂靠配置文件/持久层），
 * 壳侧 SAF 桥选择结果经 pick 端点同步（现有链路），本插件提供视图与增删接口。
 *
 * 0.14.1 块 E：开发者选项「清除运行时缓存」的宿主半（白名单扫描 + 逐项删 + 审计）落在本插件，
 * 设计判据见 `runtime-cache.ts` 的头注释与 `docs/0.14.1-preview-LEGACY-AND-PERF.md` §4.3。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type Subprocess from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  authorizeMobileRoute,
  sendMobileRouteRejection,
  shellControlToken,
  mobileRouteConnection,
  type MobileRouteRequest,
  type MobileRouteResponse,
} from '@dsh-android/dsh-android-bridge'
// ST-17：工具链表**单一来源** = dsh-shell-termux 的导出（其 probe() 用同一张表）。
// 不再在本插件维护第二份字面量清单。走该包**根导出**（已存在的稳定子路径）+ 只改既有文件，
// 规避两个已踩过的启动即死形态（ERR_PACKAGE_PATH_NOT_EXPORTED / 注入链丢新增文件）。
import { PROBE_BINARIES, REQUIRED_TOOLCHAIN, TOOLCHAIN_REPRESENTATIVE } from '@dsh-android/dsh-shell-termux'
// 块 E：白名单扫描/执行/标签（设计与判据见 runtime-cache.ts 头注释）。
import { displayLabel, executeCleanup, planCleanup, type CleanupPlan } from './runtime-cache.js'
import {
  createLinuxPluginHost, checkLinuxEnvironmentOnStartup, registerLinuxEnvironmentRoutes, cordisScope,
  type LinuxBootstrap,
} from './linux-environment.js'
import { createLinuxBootstrapConfig } from './linux-host-asset-io.js'
import { mountLinuxBootstrap, readLinuxManifest } from './linux-bootstrap-loader.js'
import { createLinuxLifecycle, onEngineShutdown } from './linux-lifecycle.js'
import { LINUX_TOOL_GUIDANCE, registerLinuxToolContract } from './linux-tool-contract.js'
import { createLinuxTerminal, TerminalError } from './linux-terminal.js'

export const name = 'dsh-android-linux-env'
export const inject = ['tools', 'webServer', 'sandboxPolicy', 'sessions'] as const

/** 会话档位实时解析（ST-16，F-ENV-06/09/10）。 */
interface SandboxPolicyFace {
  defaultMode?: string
  resolve?(request: { session?: unknown }): { mode?: string } | undefined
}

/** 可选服务读取（未声明 inject 时属性访问会被 cordis 抛错，故统一走 ctx.get）。 */
function serviceOf<T>(ctx: Context, name: string): T | undefined {
  try {
    return (ctx as unknown as { get(n: string): unknown }).get(name) as T | undefined
  } catch {
    return undefined
  }
}

/**
 * 引擎环境事实（ST-16：**运行期实时读**，照 dsh-android-bridge 的 `currentStatus()` 范式）。
 *
 * 旧实现把 `DSH_WRITE_MODE`/`DSH_WORKSPACE`/`DSH_SHARED_DIRS` 当权威——那是引擎启动时
 * 注入的环境快照（且这三个键在设备上根本不注入），会话档位切换后配方永远显示旧值。
 * 现语义：
 *  - `writeMode`：**每次调用**经 sandboxPolicy 实时 resolve（有会话时按该会话，否则部署默认）；
 *  - `workspace`：实时取引擎启动目录（0.13.7 起 = 应用工作区根）；env 仅作显式覆盖；
 *  - `sharedDirs`：每次调用现读（env，后续接入共享目录表时换真源，来源标签已随配方下发）。
 * 每个键都带来源标签，禁止把回落值伪装成真理。
 * @param ctx - 插件上下文（sandboxPolicy 服务）。
 * @param session - 会话（工具面可按 `exec.agent.session` 传入；HTTP 面无会话）。
 * @returns 事实 + 各键来源。
 */
export function liveFacts(ctx: Context, session?: unknown) {
  const e = process.env
  const policy = serviceOf<SandboxPolicyFace>(ctx, 'sandboxPolicy')
  let writeMode: string | undefined
  let writeModeSource = 'fallback'
  try {
    if (session !== undefined && typeof policy?.resolve === 'function') {
      const resolved = policy.resolve({ session })
      if (typeof resolved?.mode === 'string' && resolved.mode !== '') { writeMode = resolved.mode; writeModeSource = 'sandboxPolicy.session' }
    }
    if (writeMode === undefined && typeof policy?.defaultMode === 'string' && policy.defaultMode !== '') {
      writeMode = policy.defaultMode
      writeModeSource = 'sandboxPolicy.default'
    }
  } catch {
    /* 策略服务异常：回落（来源标签会如实标注） */
  }
  if (writeMode === undefined && typeof e.DSH_WRITE_MODE === 'string' && e.DSH_WRITE_MODE !== '') {
    writeMode = e.DSH_WRITE_MODE
    writeModeSource = 'env-fallback'
  }
  // issue #1207：`process.cwd()` 会在工作区被删/SAF 卸载后抛 ENOENT——这里不能裸调，
  // 否则读事实的函数本身抛错，路由 handler 与所有调用方跟着炸。
  let engineCwd = ''
  try {
    engineCwd = process.cwd()
  } catch {
    engineCwd = ''
  }
  const workspace = typeof e.DSH_WORKSPACE === 'string' && e.DSH_WORKSPACE !== '' ? e.DSH_WORKSPACE : engineCwd
  return {
    prefix: e.TERMUX__PREFIX ?? e.PREFIX ?? '',
    home: e.HOME ?? '',
    writeMode: writeMode ?? 'workspace-write',
    writeModeSource,
    workspace,
    workspaceSource: typeof e.DSH_WORKSPACE === 'string' && e.DSH_WORKSPACE !== ''
      ? 'env-override'
      : (engineCwd === '' ? 'engine-cwd-unavailable' : 'engine-cwd'),
    sharedDirs: (e.DSH_SHARED_DIRS ?? '').split(':').filter(Boolean),
    sharedDirsSource: 'env',
    termuxVersion: e.TERMUX_VERSION ?? '',
    // The old synchronous bridge tier is retired. Only the async native facts
    // reader may publish a tier; this sync recipe never guesses one.
    adbTier: 'unknown' as const,
  }
}

/**
 * 工具链状态（预装清单探测：本地文件系统 + 版本抽查；ST-16：事实按调用实时读）。
 * @param ctx - 插件上下文。
 * @param session - 会话（可选）。
 * @param bridge - native shared bridge status reader.
 * @returns 状态载荷。
 */
async function toolchainStatus(ctx: Context, session: unknown, bridge: TierReader | undefined): Promise<Record<string, unknown>> {
  const prefix = liveFacts(ctx, session).prefix
  // ST-17：消费单一表（PROBE_BINARIES / REQUIRED_TOOLCHAIN / TOOLCHAIN_REPRESENTATIVE）。
  const present: Record<string, boolean> = {}
  const missingBinaries: string[] = []
  for (const binary of PROBE_BINARIES) {
    const ok = existsSync(join(prefix, 'bin', binary))
    present[binary] = ok
    if (!ok) missingBinaries.push(binary)
  }
  // 结构化 missing（**包名**口径，与 shell-termux probe() 一致）；bash 缺失 = unusable（整表缺失）。
  const missing: string[] = missingBinaries.includes('bash')
    ? [...REQUIRED_TOOLCHAIN]
    : REQUIRED_TOOLCHAIN.filter((pkg) => missingBinaries.includes(TOOLCHAIN_REPRESENTATIVE[pkg]))
  const toolchainState = missing.length === 0 ? 'full' : missingBinaries.includes('bash') ? 'unusable' : 'partial'
  const dpkg = join(prefix, 'var', 'lib', 'dpkg', 'status')
  const pkgCount = existsSync(dpkg) ? (readFileSync(dpkg, 'utf8').match(/^Package: /gm)?.length ?? 0) : 0
  return {
    prefix,
    tools: present,
    // ST-17 判据：工具链状态必须出现结构化 missing（包名清单）
    missing,
    toolchainState,
    dpkgPackages: pkgCount,
    dpkgInitialized: pkgCount > 0,
    // Read asynchronous native capabilities. No fallback tier is invented: an
    // unavailable or denied read stays `unknown` with an explicit source.
    adbTier: await readTier(session, bridge),
  }
}

/** Async native tier reader provided by the shared bridge. */
interface TierReader {
  statusAsync?(auth?: { session?: unknown }, signal?: AbortSignal): Promise<{
    tier?: unknown
    tierSource?: unknown
    capabilitiesRead?: unknown
  }>
      controlExec?(op: string, args: Record<string, unknown>, timeoutMs?: number, auth?: { session?: unknown }): Promise<unknown>
  status?(): { tier?: unknown; tierSource?: unknown; capabilitiesRead?: unknown; needsAsyncMigration?: unknown }
}

/**
 * Request the native tier for this session. This deliberately has no env or
 * deploy-default fallback: unknown capability must remain unknown.
 */
async function readTier(session: unknown, bridge: TierReader | undefined): Promise<'T0' | 'T1' | 'unknown'> {
  if (bridge?.statusAsync === undefined) return bridge?.controlExec === undefined ? 'unknown' : await readLegacyTier(session, bridge)
  try {
    const value = await bridge.statusAsync({ session })
    if (value.capabilitiesRead !== true) return 'unknown'
    return value.tier === 'T0' || value.tier === 'T1' ? value.tier : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Compatibility probe for a legacy host that exposes only `controlExec`.
 * The op is the shared browserCaps read; its result is accepted only when it
 * is a successful envelope, so a transport error cannot be read as T0.
 */
async function readLegacyTier(session: unknown, bridge: TierReader): Promise<'T0' | 'T1' | 'unknown'> {
  try {
    const reply = await bridge.controlExec?.('browserCaps', {}, 1500, { session }) as
      { ok?: unknown; data?: unknown } | null | undefined
    if (reply === null || reply === undefined || typeof reply !== 'object' || reply.ok !== true) return 'unknown'
    const data = reply.data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return 'unknown'
    // Legacy browserCaps carries the browser tier facts, not a phone channel
    // tier. Keep it unknown unless the host explicitly publishes a tier value.
    const tier = (data as { tier?: unknown }).tier
    return tier === 'T0' || tier === 'T1' ? tier : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * 环境配方导出（不含密钥；.env/.credentials 值排除）。
 * @param ctx - 插件上下文（实时读 sandboxPolicy）。
 * @param session - 会话（可选；工具面按 exec.agent.session 传入）。
 * @returns 配方载荷（含三键来源标签）。
 */
function recipeExport(ctx: Context, session?: unknown): Record<string, unknown> {
  const facts = liveFacts(ctx, session)
  const home = facts.home
  const homeRoot = join(home, '.dsh')
  const profile = join(homeRoot, 'profiles', 'web')
  const readText = (p: string): string | undefined => {
    try {
      if (existsSync(p)) return readFileSync(p, 'utf8')
    } catch { /* 忽略不可读 */ }
    return undefined
  }
  const dpkgList = existsSync(join(facts.prefix, 'var', 'lib', 'dpkg', 'status'))
    ? (readFileSync(join(facts.prefix, 'var', 'lib', 'dpkg', 'status'), 'utf8')
      .match(/^Package: (.+)$/gm) ?? []).map((l) => l.slice(9)).sort()
    : []
  // 环境变量白名单（不含密钥类：KEY/TOKEN/SECRET/CREDENTIAL）
  const allowlisted = ['PATH', 'PREFIX', 'TERMUX_VERSION', 'DSH_WRITE_MODE', 'DSH_WORKSPACE', 'DSH_SHARED_DIRS']
  const env: Record<string, string> = {}
  for (const k of allowlisted) if (process.env[k]) env[k] = process.env[k]!
  const profilePatch = readText(join(profile, 'cordis.patch.yml'))
  return {
    exportedAt: new Date().toISOString(),
    // 版本口径单一来源：壳侧 BuildConfig.VERSION_NAME 经引擎环境传入（DSH_APP_VERSION）——
    // 硬编码会让「界面 0.13.7 / 配方 0.13.0」口径分裂（2026-09-10 用户定例）。
    version: process.env.DSH_APP_VERSION ?? 'unknown',
    env,
    dpkgPackages: dpkgList,
    // FX-204.3：可选键——patch 文件缺席时**整键不发**（{type:'string'} 收到 undefined 或含
    // undefined 成员的对象都不是 lossless JSON，引擎在 snapshotJsonValue 就整条拒绝）。
    ...(typeof profilePatch === 'string' ? { profilePatch } : {}),
    sharedDirs: facts.sharedDirs,
    // ST-16：三键改为运行期实时读，并把各键来源一并下发（回落值不得伪装成真理）。
    writeMode: facts.writeMode,
    writeModeSource: facts.writeModeSource,
    workspace: facts.workspace,
    workspaceSource: facts.workspaceSource,
    sharedDirsSource: facts.sharedDirsSource,
    // 注意：.credentials.yaml/.env 的真实值绝不进入配方
    sensitiveExcluded: ['.credentials.yaml', '.env'],
  }
}

function tools(ctx: Context, bridge: () => TierReader | undefined) {
  const statusTool = defineTool({
    name: 'android_toolchain_status',
    description: '工具链状态：Termux/Bionic Bash 清单、dpkg、ADB 档位；不含 Debian/glibc Linux。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          prefix: { type: 'string', required: true },
          tools: { type: 'object', additionalProperties: true },
          // ST-17：结构化缺失（包名，口径同 shell-termux probe()）+ 工具链整体状态
          missing: { type: 'array', items: { type: 'string' } },
          toolchainState: { type: 'string', description: 'full / partial / unusable' },
          dpkgPackages: { type: 'number' },
          dpkgInitialized: { type: 'boolean' },
          adbTier: { type: 'string' },
        },
      },
      render: (_args, v: Record<string, unknown>) => [
        // The tier comes from live native capabilities; unknown is never shown as T0.
        { type: 'text',         text: `Termux/Bionic 工具链 ${String(v.prefix)}：${String(v.toolchainState ?? 'unknown')}（缺失 ${((v.missing as string[] | undefined) ?? []).join(', ') || '无'}）/ dpkg ${String(v.dpkgPackages)} 包 / 原生档位 ${String(v.adbTier)}（能力未知即 unknown，不按部署默认推断）\n` + JSON.stringify(v.tools ?? {}) },
      ],
    },
    // ST-16: resolve the session on every call; the native tier is read async.
    execute: async (_args: Record<string, never>, exec: { agent?: { session?: unknown } }) =>
      await toolchainStatus(ctx, exec?.agent?.session, bridge()) as never,
  })

  const recipeTool = defineTool({
    name: 'android_env_recipe',
    description:
      '导出 Termux/Bionic 环境配方（env 白名单、dpkg、共享目录、patch；无密钥）。' +
      '不含 Debian/glibc Linux 环境。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          exportedAt: { type: 'string', required: true },
          // FX-204.3：返回面已有两键（version/profilePatch）此前未声明——引擎整值校验直接拒。
          version: { type: 'string', description: '应用版本（DSH_APP_VERSION，壳侧 BuildConfig 单一来源）' },
          env: { type: 'object', additionalProperties: true },
          dpkgPackages: { type: 'array', items: { type: 'string' } },
          profilePatch: { type: 'string', description: 'web profile 的装配 patch 文本（文件缺席时整键不发）' },
          sharedDirs: { type: 'array', items: { type: 'string' } },
          // ST-16：三键运行期实时读后的字段与来源
          writeMode: { type: 'string', description: '当前会话/部署档位（实时 resolve）' },
          writeModeSource: { type: 'string', description: '档位来源：sandboxPolicy.session / sandboxPolicy.default / env-fallback' },
          workspace: { type: 'string', description: '引擎启动目录（应用工作区根）或显式覆盖' },
          workspaceSource: { type: 'string', description: 'workspace 来源：engine-cwd / env-override' },
          sharedDirsSource: { type: 'string', description: 'sharedDirs 来源：env（共享目录表接入后换真源）' },
          sensitiveExcluded: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, v: Record<string, unknown>) => [
        // ST-16 可观测性：来源标签必须进**渲染文本**——工具的结构化载荷不进模型上下文，
        // 只放 JSON 的话设备侧无法用会话日志证明「档位/工作区来源」（本轮实测日志里查不到该字段）。
        { type: 'text', text: `环境配方导出于 ${String(v.exportedAt)}：档位 ${String(v.writeMode ?? '?')}（来源 ${String(v.writeModeSource ?? '?')}）/ 工作区来源 ${String(v.workspaceSource ?? '?')} / ${(v.dpkgPackages as string[]).length} 个软件包，共享目录 ${(v.sharedDirs as string[]).join(', ') || '（无）'}` },
      ],
    },
    execute: async (_args: Record<string, never>, exec: { agent?: { session?: unknown } }): Promise<never> =>
      recipeExport(ctx, exec?.agent?.session) as never,
  })

  return [statusTool, recipeTool]
}

// ── 块 E：运行时缓存清理的宿主半（用户平面，零新增模型可见工具） ──────────────────────

/** 清理审计落点：`$DSH_FILES_DIR/audit/runtime-cache.ndjson`（壳侧审计目录同域）。 */
function cacheAuditFile(): string | undefined {
  const filesDir = process.env.DSH_FILES_DIR
  // 未注入 = 非壳侧宿主（桌面/测试）：不落审计，也**绝不**回落到 cwd 去写（那是产品目录污染）。
  if (filesDir === undefined || filesDir.trim() === '') return undefined
  const dir = join(filesDir, 'audit')
  try {
    mkdirSync(dir, { recursive: true })
  } catch { /* 审计目录不可建：落审计失败不改变删除结果 */ }
  return join(dir, 'runtime-cache.ndjson')
}

/** 追加一条清理审计（换行分隔 JSON；失败被吞，不影响已完成的删除项）。 */
function writeCacheAudit(entry: Record<string, unknown>): void {
  const file = cacheAuditFile()
  if (file === undefined) return
  try {
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  } catch { /* 审计面不可用不改变删除结果 */ }
}

/**
 * 扫描计划 → UI 载荷。**绝不下发绝对路径**：只给稳定 id、类别、`$DSH_HOME`/`$DSH_FILES_DIR`
 * 形式的展示标签与体积，避免把应用私有目录布局泄漏到页面（§4.3⑤ 的「如实上报」用标签达成）。
 * @param plan - `planCleanup()` 的产物。
 * @returns 只读载荷。
 */
function cacheScanPayload(plan: CleanupPlan): Record<string, unknown> {
  return {
    ok: true,
    reclaimableBytes: plan.reclaimableBytes,
    // 目标数/跳过数供 UI 如实展示「跳过了什么」——未识别路径不得静默。
    targets: plan.targets.map((target) => ({
      id: target.id,
      kind: target.kind,
      label: displayLabel(target.path, plan),
      bytes: target.bytes,
      files: target.files,
    })),
    skipped: plan.skipped.map((skip) => ({ id: skip.id, label: displayLabel(skip.path, plan), reason: skip.reason })),
  }
}

/**
 * 执行清理 → UI 载荷。
 * @param plan - 已展示过体积的同一份计划。
 * @returns 逐项结果 + 实际释放量（与扫描值的一致性由调用方断言）。
 */
function cacheExecutePayload(plan: CleanupPlan): Record<string, unknown> {
  const report = executeCleanup(plan, {
    audit: (entry) => { writeCacheAudit({ scope: 'runtime-cache', ...entry }) },
  })
  return {
    ok: true,
    removed: report.removed,
    failed: report.failed,
    removedBytes: report.removedBytes,
    plannedBytes: plan.reclaimableBytes,
    items: report.items.map((item) => ({
      id: item.id,
      label: displayLabel(item.path, plan),
      status: item.status,
      bytes: item.bytes,
      // P3-1：`reason` 是稳定码（页面侧按码翻译成人话）；`detail` 是诊断明细（OS 错误串），
      // 只供页面放进 `data-detail` 与审计，两端都不上正文。
      ...(item.reason === undefined ? {} : { reason: item.reason }),
      ...(item.detail === undefined ? {} : { detail: item.detail }),
    })),
  }
}

export function apply(ctx: Context, _config: Record<string, unknown> = {}) {
  const lifecycle = createLinuxLifecycle()
  ctx.tools.register(defineTool({
    name: 'linux_environment_status',
    description: '查看 Linux 运行时是否正在启动、已就绪、未安装或失败。DSH 可先提供对话，Debian 在后台恢复；Linux 工具未出现时先查看此状态，不猜路径、不回退宿主 shell。',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: false,
      properties: {
        phase: { type: 'string', required: true, enum: ['starting', 'ready', 'not-installed', 'disabled', 'failed', 'stopping', 'stopped'] },
        ready: { type: 'boolean', required: true }, engine: { type: 'string', required: true, enum: ['dsh'] }, message: { type: 'string', required: true },
      } }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async () => {
      await lifecycle.refresh()
      return lifecycle.snapshot()
    },
  }))
  if (typeof ctx.inject === 'function') ctx.inject(['systemPrompt'], scope => {
    registerLinuxToolContract(scope)
    const prompt = serviceOf<{ context(input: unknown): () => void }>(scope, 'systemPrompt')
    scope.effect(() => prompt!.context({ name: 'android-linux-lifecycle', order: 90, required: true, interpolate: false,
      text: () => lifecycle.snapshot().message + '\n' + LINUX_TOOL_GUIDANCE }))
  })
  const imagePolicy = () => ({ imageExpirySupported: serviceOf<{ imageExpirySupported?: boolean }>(ctx, 'attachments')?.imageExpirySupported === true })
  const cleanupPlan = () => planCleanup(process.env, imagePolicy())
  // Native tier reader is late-bound: the bridge may load after this plugin.
  const bridgeOf = (): TierReader | undefined => serviceOf<TierReader>(ctx, 'nativeSharedBridge')
    ?? serviceOf<TierReader>(ctx, 'androidPrivilege')
  // 实验性内部 Linux 插件（bootstrap + runtime）：包随机放在内置（hard）插件目录，但**默认不启用**
  // ——存在不等于启用。宿主只提供激活/卸载与只读在场查询；是否启用、何时安装一律由外部 bootstrap
  // 服务与用户显式确认决定，本插件不下载、不解包、不替用户启用。
  const pluginHost = createLinuxPluginHost({
    root: process.env.DSH_FILES_DIR ? join(process.env.DSH_FILES_DIR, 'linux-environment', 'plugins') : undefined,
    activate: (plugin, config) => cordisScope(ctx.plugin(plugin as Parameters<Context['plugin']>[0], config)),
  })
  let subprocess: Subprocess | undefined
  if (typeof ctx.inject === 'function') ctx.inject(['subprocess'], scope => {
    subprocess = scope.get('subprocess') as Subprocess
    scope.effect(() => () => { subprocess = undefined })
  })
  if (typeof ctx.provide === 'function') {
    ctx.provide('linuxPluginHost', pluginHost)
    const shutdown = async () => { lifecycle.stop(); await pluginHost.shutdown(); lifecycle.stopped() }
    ctx.effect(() => onEngineShutdown(shutdown))
    ctx.effect(() => shutdown)
  }
  if (typeof ctx.inject === 'function') {
    // Linux 已安装且用户开启自动检查时，服务就绪后查询发布通道。
    ctx.inject(['linuxBootstrap'], scope => {
      const bootstrap = serviceOf<LinuxBootstrap>(scope, 'linuxBootstrap')
      if (!bootstrap) return
      const phase = lifecycle.snapshot().phase
      if (phase === 'stopping' || phase === 'stopped') return
      const initialStatus = (async () => await bootstrap.status())()
      void lifecycle.attach(bootstrap, initialStatus).catch(error => lifecycle.fail(error))
      void initialStatus
        .then(status => {
          const current = lifecycle.snapshot().phase
          if (current === 'stopping' || current === 'stopped') return
          return checkLinuxEnvironmentOnStartup(bootstrap, status)
        })
        .catch(() => {
          ctx.logger?.('dsh-android-linux-env')?.warn?.('Linux 环境自动检查失败，请通过设置页重试。')
        })
    })
  }
  for (const t of tools(ctx, bridgeOf)) ctx.tools.register(t)
  // register() 在运行期返回 disposer（上游 webserver 契约；file-open 同一形态）。声明为
  // `() => void` 才能走 ctx.effect——热重载/卸载必须回收路由，不留重复 handler。
  const wsvc = (ctx as unknown as { webServer?: { register(r: unknown): () => void } }).webServer
  if (wsvc) {
    const readConnection = mobileRouteConnection(ctx)
    const authOptions = () => ({
      token: shellControlToken, connection: readConnection(),
    })
    registerLinuxEnvironmentRoutes({
      webServer: wsvc,
      effect: register => ctx.effect(register),
      auth: authOptions,
      bootstrap: () => serviceOf<LinuxBootstrap>(ctx, 'linuxBootstrap'),
      runtime: pluginHost.activeRuntime,
      terminal: createLinuxTerminal({
        runtime: pluginHost.activeRuntime,
        spawn: spec => {
          if (!subprocess) throw new TerminalError(503, 'linux-terminal-pty-unavailable')
          return subprocess.spawnTerminal(spec)
        },
      }),
      // 只读持久 state 里的 availableManifest/pinnedManifest：给 UI 先准备资产，不触网、不安装。
      manifest: (options?: { pinnedOnly?: boolean }) => {
        const files = process.env.DSH_FILES_DIR
        if (files === undefined || files.trim() === '') return null
        return readLinuxManifest(join(files, 'linux-environment'), options)
      },
    })
    const builders = [
      ['/api/android/env/status', async () => await toolchainStatus(ctx, undefined, bridgeOf())],
      ['/api/android/env/recipe', async () => recipeExport(ctx)],
    ] as const
    for (const [path, builder] of builders) {
      // issue #1207：注册必须走 ctx.effect——`register()` 运行期返回 disposer，裸调用会把
      // disposer 丢掉，插件卸载/热重载后路由仍存活并从已销毁的 ctx 提供服务。
      ctx.effect(() => wsvc.register({
        kind: 'exact',
        path,
        handler: async (req: MobileRouteRequest, res: MobileRouteResponse) => {
          const rejection = authorizeMobileRoute(req, authOptions())
          if (rejection !== undefined) {
            sendMobileRouteRejection(res, rejection)
            return
          }
          if (req.method !== 'GET') {
            res.writeHead(405, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              allow: 'GET',
            })
            res.end(JSON.stringify({ ok: false, error: 'GET only' }))
            return
          }
          // issue #1207：处理器必须自带 try/catch——builder 抛错（例如工作区被删后 cwd ENOENT）
          // 会让整个 handler reject，res 永不 end，客户端挂住。
          try {
            const body = JSON.stringify(await builder())
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(body)
          } catch (failure) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({
              ok: false,
              error: 'env-route-failed',
              detail: failure instanceof Error ? failure.message : String(failure),
            }))
          }
        },
      }))
    }

    // 块 E（§4.3③ 先给可回收体积再执行）：GET = 只读扫描；POST = 执行。
    // 两条都自带鉴权（authorizeMobileRoute：connection 的 Host/Origin/browser-session 优先，
    // 缺 connection 时回环 Host + 壳侧实时 controlToken），并登记
    // scripts/api-route-auth-policy.json（缺登记 → check-api-route-auth.mjs 判红）。
    const sendJson = (res: MobileRouteResponse, code: number, payload: unknown): void => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
    }
    ctx.effect(() => wsvc.register({
      kind: 'exact',
      path: '/api/android/runtime-cache/scan',
      handler: async (req: MobileRouteRequest, res: MobileRouteResponse) => {
        const rejection = authorizeMobileRoute(req, authOptions())
        if (rejection !== undefined) { sendMobileRouteRejection(res, rejection); return }
        if (req.method !== 'GET') {
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', allow: 'GET' })
          res.end(JSON.stringify({ ok: false, error: 'GET only' }))
          return
        }
        sendJson(res, 200, cacheScanPayload(cleanupPlan()))
      },
    }))
    ctx.effect(() => wsvc.register({
      kind: 'exact',
      path: '/api/android/runtime-cache/execute',
      handler: async (req: MobileRouteRequest, res: MobileRouteResponse) => {
        const rejection = authorizeMobileRoute(req, authOptions())
        if (rejection !== undefined) { sendMobileRouteRejection(res, rejection); return }
        if (req.method !== 'POST') {
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', allow: 'POST' })
          res.end(JSON.stringify({ ok: false, error: 'POST only' }))
          return
        }
        // 执行前重新扫描（体积以执行瞬间的实测为准），再逐项删。
        sendJson(res, 200, cacheExecutePayload(cleanupPlan()))
      },
    }))
  }

  // bootstrap 必须真的被装载：此前只提供 linuxPluginHost、从未挂 bootstrap，服务永远缺席，
  // 状态面恒 503。装载本身不下载、不解包；ready() 只读持久状态（默认不自动检查更新）。
  // 配置（linuxAssetIO / stagingDirectory / appVersionProvider）由 createLinuxBootstrapConfig 造，
  // 本处不重复任何资产 IO。
  //
  // Do not await this child from its parent's apply: the child injects the
  // linuxPluginHost service owned by this scope, which becomes available only
  // after the parent finishes applying. Awaiting it here deadlocks both fibers.
  const filesDir = process.env.DSH_FILES_DIR
  if (filesDir !== undefined && filesDir.trim() !== '') {
    const appVersion = process.env.DSH_APP_VERSION ?? '0.0.0'
    const bootstrapConfig = createLinuxBootstrapConfig({
      filesDir,
      appVersion,
      pinnedManifest: process.env.DSH_LINUX_PINNED_MANIFEST || undefined,
      requirePinnedManifest: process.env.DSH_DEBUG_BUILD === '0',
      ...(typeof _config.releaseUrl === 'string' ? { releaseUrl: _config.releaseUrl } : {}),
      ...(typeof process.env.DSH_NATIVE_LIB_DIR === 'string' ? { nativeLibDir: process.env.DSH_NATIVE_LIB_DIR } : {}),
    })
    void mountLinuxBootstrap(ctx, { config: bootstrapConfig }).catch(error => {
      lifecycle.fail(error)
      ctx.logger?.('dsh-android-linux-env')?.warn?.(
        'Linux bootstrap 装载失败，Linux 环境设置面不可用：' + (error instanceof Error ? error.message : String(error)),
      )
    })
  } else {
    lifecycle.fail(new Error('DSH_FILES_DIR 未提供，无法恢复 Linux 运行时'))
  }
}
