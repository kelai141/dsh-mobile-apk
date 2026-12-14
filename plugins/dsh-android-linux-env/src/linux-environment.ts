import { linuxRuntimeScope } from './linux-job-adapter.js'
import { readdir, realpath, stat } from 'node:fs/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FiberState } from '@deepseek-ai/cordis'
import { parseTerminalRequest, TerminalError, type createLinuxTerminal } from './linux-terminal.js'
import { linuxTools } from './linux-tools.js'
import {
  authorizeMobileRoute, sendMobileRouteRejection,
  type MobileRouteRequest, type MobileRouteResponse, type MobileRouteAuthOptions,
} from '@dsh-android/dsh-android-bridge'

const rootfsInstallScope = new AsyncLocalStorage<{ candidateId: string; active: boolean }>()

function requestedRootfsCandidate(): string | undefined {
  const scope = rootfsInstallScope.getStore()
  return scope?.active ? scope.candidateId : undefined
}

export interface BootstrapStatus {
  upgradeError?: string
  /** Finalized Bionilux shape. */
  installed?: boolean
  version?: string | null
  mobileVersion?: string
  installedSystemMobileVersion?: string | null
  autoUpdate?: boolean
  availableVersion?: string | null
  updateAvailable?: boolean
  updateBlocked?: boolean
  busy?: boolean
  operation?: string | null
  runtime?: { id?: string; label?: string; state?: string } | string | null
  injectionActivated?: boolean
  enabled?: boolean
  autoStart?: boolean
  pluginReleaseUrls?: { bootstrap?: string; runtime?: string }
  lastCheckAt?: string | null
  checkError?: string | null
  lastCheckError?: string | null
  error?: string | null
  /** Earlier proposal; kept accepted so an older bootstrap still normalizes. */
  autoUpdateEnabled?: boolean
  currentMobileVersion?: string
  installedLinuxVersion?: string | null
  runtimeId?: string | null
  architecture?: string
  defaultRuntimeId?: string
  runtimes?: Array<{ id?: string; label?: string; architecture?: string; installed?: boolean }>
  latestReleaseVersion?: string | null
  lastError?: string | null
  plugins?: { bootstrap?: { releaseUrl?: string }; runtime?: { releaseUrl?: string } }
}

export interface LinuxBootstrap {
  subscribe?(listener: (status: BootstrapStatus) => void): () => void
  status(): BootstrapStatus | Promise<BootstrapStatus>
  checkForUpdates(options: { source: 'manual' | 'automatic' | 'startup' }): unknown | Promise<unknown>
  /** bootstrap 要求 confirmed:true 且 activate:true；runtimeId 缺席时按宿主 arch 取默认。 */
  install(options: { runtimeId?: string; expectedVersion?: string; confirmed?: boolean; activate?: boolean }): unknown | Promise<unknown>
  reinstall(options?: { confirmed?: boolean; activate?: boolean }): unknown | Promise<unknown>
  uninstall(options?: { confirmed?: boolean }): unknown | Promise<unknown>
  setAutoUpdateEnabled(enabled: boolean): unknown | Promise<unknown>
  setAutoStartEnabled?(enabled: boolean): unknown | Promise<unknown>
  setRuntimeRunning?(enabled: boolean): unknown | Promise<unknown>
  /** 可选：只读刷新宿主在场视图（部分 bootstrap 版本提供）。 */
  syncInjectionState?(): unknown | Promise<unknown>
}

export interface PluginScope {
  dispose(): unknown | Promise<unknown>
  state?: FiberState
  /** Resolves once the activation is settled, mirroring what awaiting a Cordis fiber does. */
  ready?: unknown
  /** The value the plugin returned from `apply()`, when the host can surface it. */
  manager?: unknown
  /** Reads a service the activated plugin published through `ctx.provide(name, service)`. */
  get?(name: string): unknown
}
/**
 * Adapts a Cordis fiber into the activation scope this host hands back.
 *
 * Why it is exported: the host (`src/index.ts`) and its tests must adapt fibers identically, or the
 * service the runtime plugin publishes (`linuxRuntimeManager`) is readable in one place and invisible
 * in the other.
 *
 * Two details the plain wrapper must keep from the raw fiber: `state` is a live getter (fibers
 * activate asynchronously, so capturing it at call time reads PENDING), and `ready` carries the
 * fiber's own thenable settlement — a Cordis fiber is awaitable, and dropping that would make the
 * ACTIVE check race an async `apply()`.
 */
export function cordisScope(fiber: { state?: FiberState; dispose(): unknown | Promise<unknown>; ctx: unknown }): PluginScope {
  return {
    get state() { return fiber.state },
    ready: Promise.resolve(fiber as never),
    dispose: () => fiber.dispose(),
    get: name => (fiber.ctx as Record<string, unknown>)[name],
  }
}
/**
 * Cordis owns the meaning of an `apply()` return value: a function is a disposer, a thenable or
 * iterable is collected as effects, and **anything else throws `Invalid effect`** and kills the
 * fiber. The Linux runtime plugin resolves to its **manager object** (`apply()` →
 * `LinuxRuntimeManager`), which is bookkeeping for this host, not an effect.
 *
 * Why this is not optional: with a raw `ctx.plugin(module, config)` the activation fiber ends in the
 * error state with `Invalid effect` **after** every asset was downloaded, verified and unpacked, so
 * the install reported failure on every device and every release (issue: Linux install always fails
 * although the download succeeds). The manager is advertised two ways — the `apply()` return value
 * and `ctx.provide('linuxRuntimeManager', …)` — and both must survive this normalization.
 *
 * The wrapper is an async **function expression without a prototype**, so Cordis calls it instead of
 * instantiating it with `new` (a `function` declaration would be constructed, and the explicitly
 * returned promise would become the instance, dropping the rejection path).
 *
 * @param apply - The plugin's own `apply`.
 * @param capture - Receives the raw return value before it is discarded or forwarded.
 * @returns A Cordis-safe `apply` that never returns a non-effect value.
 */
export function effectSafeApply(
  apply: (this: unknown, scope: never, config: never) => unknown,
  capture: (value: unknown) => void,
): (this: unknown, scope: never, config: never) => Promise<unknown> {
  const settle = (value: unknown): unknown => {
    capture(value)
    // A disposer is a legal effect; anything else is ours to keep and Cordis's to never see.
    return typeof value === 'function' ? value : undefined
  }
  return async function (this: unknown, scope: never, config: never): Promise<unknown> {
    const result = apply.call(this, scope, config)
    if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
      return settle(await result)
    }
    return settle(result)
  }
}

/** The runtime side's handle: exactly the shape the bootstrap's own `isManager` check accepts. */
export interface RuntimeManager {
  install(...args: unknown[]): unknown
  installFromRootfsCandidate?(manifest: unknown, runtimeId: unknown, candidateId: string, options?: unknown): unknown
  uninstall(...args: unknown[]): unknown
  reinstall?(...args: unknown[]): unknown
}

function managerForInstall(manager: RuntimeManager): RuntimeManager {
  if (requestedRootfsCandidate() === undefined) return manager
  return new Proxy(manager, {
    get(target, key) {
      if (key === 'install' || key === 'reinstall') {
        return (...args: unknown[]) => {
          const candidateId = requestedRootfsCandidate()
          if (candidateId === undefined) {
            return key === 'reinstall' && target.reinstall ? target.reinstall(...args) : target.install(...args)
          }
          if (typeof target.installFromRootfsCandidate !== 'function') {
            throw new Error('The selected Linux runtime cannot accept a rootfs candidate')
          }
          return target.installFromRootfsCandidate(args[0], args[1], candidateId, args[2])
        }
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
export interface PluginInstall { directory: string; entry?: string; config?: Record<string, unknown>; enable?: boolean }
export interface PluginUninstall { runtimeId?: string; directory?: string; rollback?: unknown }
/** Membership knowledge is limited to what is actually present under the built-in plugin root. */
export interface PluginInjectionQuery { name?: string; runtimeId?: string; directory?: string }
export interface PluginInjectionState { injected: boolean; active: boolean; directory?: string }
/**
 * `manager` is mandatory: the bootstrap resolves it as
 * `hostResult.manager ?? hostResult.service.manager ?? hostResult.service` and aborts the install
 * with "The installed runtime plugin did not provide a runtime manager" when it finds none.
 * `rollback` is optional and ours to own; the bootstrap calls it after a failed install.
 */
export interface PluginInstallResult {
  directory: string
  active: boolean
  manager: RuntimeManager
  rollback: () => Promise<void>
}
export interface LinuxPluginHost {
  shutdown(): Promise<void>
  activeRuntime(): RuntimeManager | undefined
  install(options: PluginInstall): Promise<PluginInstallResult>
  uninstall(options?: PluginUninstall): Promise<void>
  isInjected(query: PluginInjectionQuery): Promise<PluginInjectionState>
}
const isManager = (value: unknown): value is RuntimeManager => {
  const candidate = value as RuntimeManager | null | undefined
  return candidate !== null && typeof candidate === 'object' &&
    typeof candidate.install === 'function' && typeof candidate.uninstall === 'function'
}

/** The experimental internal bootstrap ships an integrity-verified, versioned directory; only Cordis activation lives here. */
export function createLinuxPluginHost(options: {
  root: string | undefined
  activate(plugin: unknown, config: Record<string, unknown>): PluginScope | PromiseLike<PluginScope>
  importModule?: (url: string) => Promise<unknown>
}): LinuxPluginHost {
  let scope: PluginScope | undefined
  let activeDirectory: string | undefined
  let manager: RuntimeManager | undefined
  let operation: Promise<unknown> = Promise.resolve()
  let closed = false
  const stopping = () => Object.assign(new Error('DSH engine is stopping; Linux activation is unavailable'), { code: 'LINUX_ENGINE_STOPPING' })
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = operation.then(fn)
    operation = next.catch(() => {})
    return next
  }
  const inside = (root: string, target: string) => {
    const path = relative(root, target)
    return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
  }
  /** A name is a single directory segment: separators would escape the bootstrap-owned root. */
  const SAFE_NAME = /^[A-Za-z0-9@][A-Za-z0-9@._-]*$/
  const defaultEntry = (input?: string) => input ?? 'lib/index.js'
  const isFile = async (path: string) => {
    try { return (await stat(path)).isFile() } catch { return false }
  }
  const rootReal = async () => {
    if (!options.root) return undefined
    try { return await realpath(options.root) } catch { return undefined }
  }
  /**
   * Presence is read straight from the built-in plugin directory. Nothing is created, repaired or
   * re-downloaded here, so a plugin the user removed stays removed and cannot be resurrected by a
   * new release or app version. Presence is not enablement: being present never turns it on.
   */
  const findInjected = async (root: string, query: PluginInjectionQuery, entry: string) => {
    if (typeof query.directory === 'string' && query.directory !== '') {
      const explicit = await realpath(query.directory).catch(() => undefined)
      if (explicit !== undefined && inside(root, explicit) && await isFile(join(explicit, entry))) return explicit
    }
    for (const name of [query.name, query.runtimeId]) {
      if (typeof name !== 'string' || !SAFE_NAME.test(name)) continue
      let base: string
      try { base = await realpath(join(root, name)) } catch { continue }
      if (!inside(root, base)) continue
      if (await isFile(join(base, entry))) return base
      const versions = (await readdir(base, { withFileTypes: true }).catch(() => []))
        .filter(dirent => dirent.isDirectory()).map(dirent => dirent.name).sort().reverse()
      for (const version of versions) {
        const candidate = join(base, version)
        if (await isFile(join(candidate, entry))) return candidate
      }
    }
    return undefined
  }
  const isActive = () => scope !== undefined && (scope.state === undefined || scope.state === FiberState.ACTIVE)
  /** Forgets cached activation even when disposal fails; the caller still receives that failure. */
  const release = async () => {
    try {
      if (scope) await scope.dispose()
    } finally {
      scope = undefined
      manager = undefined
      activeDirectory = undefined
    }
  }
  /**
   * The runtime plugin exposes its manager two equivalent ways: `apply()` returns it, and it
   * publishes the same object through `ctx.provide('linuxRuntimeManager', manager)`. Take whichever
   * the host can see, in the bootstrap's own precedence, so the returned `hostResult` always carries
   * a manager that satisfies `isManager`.
   *
   * `returned` is the value `apply()` resolved to, captured before [effectSafeApply] hides it from
   * Cordis. The published service is preferred because a plugin that also returns a disposer still
   * publishes the manager; the return value is the fallback that keeps a bundle exposing nothing else
   * installable.
   */
  const runtimeManager = (activated: PluginScope, returned?: unknown) => {
    // Reading an undeclared service throws in Cordis ('cannot get property … without inject'), and
    // the plugin this host activates declares no such injection. The lookup is therefore fallible
    // bookkeeping, not a contract: a throw here would surface as a Cordis access error instead of
    // the install's own "did not provide a runtime manager" verdict.
    let published: unknown
    try {
      published = activated.get?.('linuxRuntimeManager')
    } catch {
      published = undefined
    }
    const source = activated.manager ?? published ?? returned
    if (source === null || typeof source !== 'object') return undefined
    const record = source as { manager?: unknown; service?: unknown }
    const service = record.service as { manager?: unknown } | undefined
    for (const candidate of [record.manager, service?.manager, record.service, source]) {
      if (isManager(candidate)) return candidate as RuntimeManager
    }
    return undefined
  }
  return {
    install: input => serialize(async () => {
      if (closed) throw stopping()
      const root = await rootReal()
      if (root === undefined) throw new Error('DSH_FILES_DIR is required to activate the Linux runtime plugin')
      const directory = await realpath(input.directory).catch(() => undefined)
      if (directory === undefined || !inside(root, directory)) {
        throw new Error('Runtime plugin is not present in the injection directory; add it explicitly before installing')
      }
      const entry = await realpath(resolve(directory, defaultEntry(input.entry)))
      if (!inside(directory, entry)) throw new Error('Runtime plugin entry must be inside its verified directory')
      if (requestedRootfsCandidate() !== undefined) {
        const manifest = input.config?.manifest as { runtimes?: Array<{ id: string; rootfsCandidateHandoff?: boolean }> } | undefined
        const selected = manifest?.runtimes?.find(item => item.id === input.config?.runtimeId)
        if (selected?.rootfsCandidateHandoff !== true) throw new Error('The selected manifest does not allow rootfs candidate handoff')
      }
      if (isActive() && activeDirectory === directory && manager !== undefined) {
        return { directory, active: true, manager: managerForInstall(manager), rollback: release }
      }
      const plugin = await (options.importModule ?? (url => import(url)))(pathToFileURL(entry).href)
      if (closed) throw stopping()
      if (typeof plugin !== 'object' || plugin === null || typeof (plugin as { apply?: unknown }).apply !== 'function') {
        throw new Error('Runtime bundle must export a Cordis apply function')
      }
      await release()
      // The bundle's apply() resolves to the runtime manager, which Cordis would reject as an
      // invalid effect; capture it here and hand Cordis an effect-safe apply instead (see
      // effectSafeApply). A bundle that returns a real disposer keeps that disposer.
      let returned: unknown
      const mounted = {
        ...(plugin as Record<string, unknown>),
        apply: effectSafeApply(function (this: unknown, scope, config) {
          return (plugin as { apply: (scope: never, config: never) => unknown }).apply.call(this, linuxRuntimeScope(scope), config)
        }, value => { returned = value }),
      }
      const activation = options.activate(mounted, input.config ?? {})
      let activated: PluginScope | undefined
      try {
        activated = await activation
        if (activated.ready !== undefined) await activated.ready
        if (closed) throw stopping()
        if (activated.state !== undefined && activated.state !== FiberState.ACTIVE) {
          throw new Error('Runtime Cordis plugin did not become active')
        }
        const resolved = runtimeManager(activated, returned)
        if (resolved === undefined) throw new Error('The installed runtime plugin did not provide a runtime manager')
        scope = activated
        manager = resolved
        activeDirectory = directory
        return { directory, active: true, manager: managerForInstall(resolved), rollback: release }
      } catch (error) {
        const failed = activated ?? ('dispose' in activation ? activation : undefined)
        await failed?.dispose()
        throw error
      }
    }),
    // `rollback` belongs to the bootstrap's transaction; the host only releases the scope.
    uninstall: (_options?: PluginUninstall) => serialize(release),
    shutdown: () => { closed = true; return serialize(release) },
    activeRuntime: () => isActive() ? manager : undefined,
    isInjected: async query => {
      const root = await rootReal()
      if (root === undefined) return { injected: false, active: false }
      const asked = (typeof query.directory === 'string' && query.directory !== '') ||
        [query.name, query.runtimeId].some(name => typeof name === 'string' && name !== '')
      const directory = await findInjected(root, query, defaultEntry())
      if (directory !== undefined) {
        return { injected: true, active: isActive() && activeDirectory === directory, directory }
      }      // A specific query that matched nothing is a real "not present" answer. Only an empty query
      // may fall back to the activated directory, and only while that directory still exists on disk,
      // so a manual deletion stays visible instead of being masked by stale in-memory state.
      if (asked) return { injected: false, active: false }
      if (activeDirectory !== undefined && inside(root, activeDirectory) && await isFile(join(activeDirectory, defaultEntry()))) {
        return { injected: true, active: isActive(), directory: activeDirectory }
      }
      return { injected: false, active: false }
    },
  }
}

/** Normalizes both the finalized Bionilux status shape and the earlier proposed one. */
export function normalizeLinuxStatus(status: BootstrapStatus) {
  const updateBlocked = status.updateBlocked === true
  const runtime = status.runtime ?? status.runtimeId ?? undefined
  const runtimeFace = typeof runtime === 'string'
    ? { id: runtime, label: runtime === 'debian-minimal' ? 'Debian minimal' : runtime }
    : runtime ?? undefined
  const plugins = status.plugins ?? (status.pluginReleaseUrls === undefined ? undefined : {
    bootstrap: { releaseUrl: status.pluginReleaseUrls.bootstrap },
    runtime: { releaseUrl: status.pluginReleaseUrls.runtime },
  })
  return {
    installed: status.installed ?? Boolean(status.installedLinuxVersion),
    version: status.version ?? status.installedLinuxVersion ?? undefined,
    mobileVersion: status.mobileVersion ?? status.currentMobileVersion ?? 'unknown',
    installedSystemMobileVersion: status.installedSystemMobileVersion ?? undefined,
    autoUpdate: status.autoUpdate ?? status.autoUpdateEnabled ?? false,
    availableVersion: status.availableVersion ??
      (status.updateAvailable === true && !updateBlocked ? status.latestReleaseVersion ?? undefined : undefined),
    busy: status.busy ?? Boolean(status.operation && status.operation !== 'idle'),
    runtime: runtimeFace,
    ...(status.upgradeError ? { upgradeError: status.upgradeError } : {}),
    plugins,
    // A removed injection means automatic updates are off: surface it instead of a silent stop.
    injectionActivated: status.injectionActivated,
    enabled: status.enabled,
    ...(status.autoStart === undefined ? {} : { autoStart: status.autoStart }),
    lastCheckAt: status.lastCheckAt ?? undefined,
    // 设置页按这些字段渲染架构、可选运行时与更新状态。此前归一化把它们丢掉，UI 只能看到
    // undefined——这里按 bootstrap 的 status 形状原样透传，缺省保持 undefined 而不是伪造默认值。
    architecture: status.architecture,
    defaultRuntimeId: status.defaultRuntimeId,
    runtimeId: status.runtimeId ?? undefined,
    runtimes: status.runtimes,
    updateAvailable: status.updateAvailable,
    updateBlocked: status.updateBlocked,
    latestReleaseVersion: status.latestReleaseVersion ?? undefined,
    operation: status.operation ?? undefined,
    ...((status.checkError ?? status.lastCheckError) ? { checkError: status.checkError ?? status.lastCheckError } : {}),
    error: status.error ?? status.lastError ??
      (updateBlocked ? '上游版本低于已安装版本，暂不能更新。' : undefined),
  }
}

/**
 * Start the opted-in check after the installed runtime has been restored.
 * The bootstrap owns the persisted time-based cooldown.
 */
export async function checkLinuxEnvironmentOnStartup(
  bootstrap: LinuxBootstrap,
  initialStatus?: BootstrapStatus | PromiseLike<BootstrapStatus>,
): Promise<void> {
  const status = await (initialStatus ?? bootstrap.status())
  const installed = status.installed ?? Boolean(status.installedLinuxVersion)
  if (!installed) return
  if (status.operation && status.operation !== 'idle') return
  if ((status.autoUpdate ?? status.autoUpdateEnabled) !== true) return
  if (status.injectionActivated === false || status.enabled === false) return
  await bootstrap.checkForUpdates({ source: status.autoStart !== undefined ? 'startup' : 'automatic' })
}

const ROUTES = [
  ['status', '/api/android/linux-environment/status'],
  ['manifest', '/api/android/linux-environment/manifest'],
  ['check', '/api/android/linux-environment/check'],
  ['install', '/api/android/linux-environment/install'],
  ['reinstall', '/api/android/linux-environment/reinstall'],
  ['uninstall', '/api/android/linux-environment/uninstall'],
  ['auto-update-on', '/api/android/linux-environment/auto-update-on'],
  ['auto-update-off', '/api/android/linux-environment/auto-update-off'],
  ['terminal', '/api/android/linux-environment/terminal'],
  ['runtime', '/api/android/linux-environment/runtime'],
  ['tools', '/api/android/linux-environment/tools'],
] as const
interface Request extends MobileRouteRequest { [Symbol.asyncIterator](): AsyncIterator<Buffer | string> }
interface WebServer { register(route: { kind: 'exact'; path: string; handler(req: Request, res: MobileRouteResponse): Promise<void> }): () => void }

/**
 * 读确认体：`{confirmed:true}` 之外还允许 `{runtimeId}`。
 *
 * runtimeId 由设置页按 manifest 的 `runtimes[]` 选（arm64/x64 各一份），**不在宿主写死**；
 * 缺席时交给 bootstrap 按 `process.arch` 取默认 id。
 */
async function readJsonBody(req: Request, limit: number): Promise<unknown> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new Error('Request body is too large')
    chunks.push(bytes)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  // 空体 = 没有确认，直接判否（不把 EOF 当 JSON 解析错误之外的语义）。
  return text === '' ? {} : JSON.parse(text)
}

async function readConfirmation(req: Request): Promise<{ confirmed: boolean; runtimeId?: string; rootfsCandidate?: string; expectedVersion?: string; enabled?: boolean; autoStart?: boolean }> {
  const value = await readJsonBody(req, 1024)
  if (typeof value !== 'object' || value === null) return { confirmed: false }
  const body = value as { confirmed?: unknown; runtimeId?: unknown; rootfsCandidate?: unknown; expectedVersion?: unknown; enabled?: unknown; autoStart?: unknown }
  const runtimeId = typeof body.runtimeId === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(body.runtimeId) ? body.runtimeId : undefined
  const rootfsCandidate = body.rootfsCandidate
  if (rootfsCandidate !== undefined && (typeof rootfsCandidate !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(rootfsCandidate))) {
    throw new Error('Invalid rootfs candidate identifier')
  }
  const version = body.expectedVersion
  if (version !== undefined && (typeof version !== 'string' || !/^[0-9][a-zA-Z0-9.+-]{0,79}$/.test(version))) {
    throw new Error('Invalid release version')
  }
  return { confirmed: body.confirmed === true, ...(runtimeId === undefined ? {} : { runtimeId }),
    ...(rootfsCandidate === undefined ? {} : { rootfsCandidate }),
    ...(version === undefined ? {} : { expectedVersion: version }),
    ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    ...(typeof body.autoStart === 'boolean' ? { autoStart: body.autoStart } : {}) }
}

export function registerLinuxEnvironmentRoutes(options: {
  webServer: WebServer
  effect(register: () => () => void): unknown
  auth(): MobileRouteAuthOptions
  bootstrap(): LinuxBootstrap | undefined
  terminal?: ReturnType<typeof createLinuxTerminal>
  runtime?(): RuntimeManager | undefined
  /** 已 check/pinned 的 manifest 只读读取（不触网）；缺省时该路由返回 null。 */
  manifest?(options?: { pinnedOnly?: boolean }): Record<string, unknown> | null
}) {
  let busy = false
  const send = (res: MobileRouteResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  for (const [action, path] of ROUTES) {
    if (action === 'terminal' && !options.terminal) continue
    if (action === 'tools' && !options.runtime) continue
    options.effect(() => options.webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        const rejection = authorizeMobileRoute(req, options.auth())
        if (rejection !== undefined) { sendMobileRouteRejection(res, rejection); return }
        const method = action === 'status' || action === 'manifest' ? 'GET' : 'POST'
        if (req.method !== method) {
          res.writeHead(405, { allow: method, 'cache-control': 'no-store' })
          res.end()
          return
        }
        if (action === 'terminal' && options.terminal) {
          try {
            const payload = await readJsonBody(req, 32 * 1024).catch(() => {
              throw new TerminalError(400, 'linux-terminal-request-invalid')
            })
            send(res, 200, await options.terminal.request(parseTerminalRequest(payload)))
          } catch (failure) {
            if (failure instanceof TerminalError) send(res, failure.status, { error: failure.message, detail: failure.detail })
            else send(res, 500, { error: 'linux-terminal-failed', detail: failure instanceof Error ? failure.message : String(failure) })
          }
          return
        }
        if (action === 'tools') {
          try {
            const body = await readJsonBody(req, 1024)
            send(res, 200, await linuxTools(options.runtime?.(), body))
          } catch (failure) {
            send(res, 409, { error: 'linux-tools-failed', detail: failure instanceof Error ? failure.message : String(failure) })
          }
          return
        }
        const bootstrap = options.bootstrap()
        if (!bootstrap) { send(res, 503, { error: 'Linux bootstrap 内部插件尚未启用。它随应用放在内置（hard）插件目录里，需要你显式启用后重载引擎；存在不等于启用。' }); return }
        if (action === 'status') {
          try {
            const status = normalizeLinuxStatus(await bootstrap.status())
            send(res, 200, { ...status, busy: busy || status.busy })
          }
          catch (failure) {
            // 同 485：状态读取失败时也要留下真因，否则设置页只剩一句通用话。
            send(res, 500, {
              error: '无法读取 Linux 环境状态。',
              detail: failure instanceof Error ? failure.message : String(failure),
              reason: 'linux-environment-status-failed',
            })
          }
          return
        }
        if (action === 'manifest') {
          // UI 先用 manifest 的摘要/体积让壳侧准备资产，再调 install/reinstall。只读持久状态，不触网。
          const scopeHeader = req.headers?.['x-dsh-manifest-scope']
          const pinnedOnly = (Array.isArray(scopeHeader) ? scopeHeader[0] : scopeHeader)?.toLowerCase() === 'pinned'
          send(res, 200, { manifest: (pinnedOnly ? options.manifest?.({ pinnedOnly: true }) : options.manifest?.()) ?? null })
          return
        }
        if (busy) { send(res, 409, { error: '另一项 Linux 环境操作正在进行，请稍后重试。' }); return }
        busy = true
        try {
          let confirmation: Awaited<ReturnType<typeof readConfirmation>> | undefined
          if (action !== 'check') {
            try { confirmation = await readConfirmation(req) } catch { send(res, 400, { error: '请求确认信息无效。' }); return }
            if (!confirmation.confirmed) { send(res, 400, { error: '操作需要用户明确确认。' }); return }
            if (confirmation.rootfsCandidate !== undefined && action !== 'install' && action !== 'reinstall') {
              send(res, 400, { error: 'Rootfs candidates are accepted only when installing.' }); return
            }
          }
          switch (action) {
            case 'check': await bootstrap.checkForUpdates({ source: 'manual' }); break
            // confirmed/activate 必须逐次显式下发：bootstrap 的 install/reinstall 要求两者皆为 true，
            // uninstall 要求 confirmed:true。runtimeId 由 UI 按 process.arch 选，缺席交给 bootstrap。
            case 'install':
            case 'reinstall': {
              const { runtimeId, expectedVersion, rootfsCandidate } = confirmation ?? {}
              const install = () => action === 'reinstall'
                ? bootstrap.reinstall({ confirmed: true, activate: true })
                : bootstrap.install({ ...(runtimeId === undefined ? {} : { runtimeId }),
                  ...(expectedVersion === undefined ? {} : { expectedVersion }), confirmed: true, activate: true })
              if (rootfsCandidate === undefined) await install()
              else {
                const scope = { candidateId: rootfsCandidate, active: true }
                try { await rootfsInstallScope.run(scope, install) }
                finally { scope.active = false }
              }
              break
            }
            case 'uninstall': await bootstrap.uninstall({ confirmed: true } as never); break
            case 'auto-update-on': await bootstrap.setAutoUpdateEnabled(true); break
            case 'auto-update-off': await bootstrap.setAutoUpdateEnabled(false); break
            case 'runtime':
              if (confirmation?.enabled !== undefined && bootstrap.setRuntimeRunning) {
                await bootstrap.setRuntimeRunning(confirmation.enabled)
              } else if (confirmation?.autoStart !== undefined && bootstrap.setAutoStartEnabled) {
                await bootstrap.setAutoStartEnabled(confirmation.autoStart)
              } else {
                send(res, 400, { error: 'linux-runtime-action-unavailable' })
                return
              }
              break
          }
          send(res, 200, normalizeLinuxStatus(await bootstrap.status()))
        } catch (failure) {
          // 兜底文案不得吞掉真因：失败原因（Cordis 的 Invalid effect、runtime 的 verify()
          // 断言、摘要不符等）此前被一条不带绑定变量的 catch 整个丢弃，UI 只能显示一句
          // 「请检查环境状态与日志」，而日志在不可调试包上根本拿不到 —— 现场等于无证据。
          // 这里沿用本插件 env 路由的既有形态（error 给稳定标识，detail 给真因）。
          const detail = failure instanceof Error ? failure.message : String(failure)
          const error = failure as { code?: string; rollbackError?: unknown; assetRollbackError?: unknown } | null
          if (action === 'install' && error?.code === 'LINUX_NODE_STAGE_REQUIRED' &&
              !error.rollbackError && !error.assetRollbackError) {
            send(res, 409, { error: 'The shared Node asset needs preparation.', detail, reason: 'linux-node-stage-required' })
            return
          }
          send(res, 500, { error: 'Linux 环境操作失败，请检查环境状态与日志后重试。', detail, reason: 'linux-environment-op-failed' })
        }
        finally { busy = false }
      },
    }))
  }
}
