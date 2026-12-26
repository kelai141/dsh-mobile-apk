/**
 * phone-control 的独立原生薄桥。
 *
 * 只做四件事：读取可信会话、校验完全权限、读取壳侧 capabilities、按其中的
 * epoch/generation 发一次 execute。能力与通道由壳侧原生宿主发布，本文件不根据
 * 工具名或旧 androidPrivilege 状态推断可用性。
 *
 * 不依赖旧控制队列、HTTP pending/result、ADB 或视觉回落。传输层见
 * native-client.ts（逐字复制自 dsh-android-bridge，来源说明在该文件头）。
 */
import { performance } from 'node:perf_hooks'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { assertNativeEndpoint, createNativeClient, type NativeClient } from './native-client.js'

export const NATIVE_CONTROL_SOCKET = '.native-control/control-v1.sock'
export const NATIVE_CONTROL_OPERATIONS = [
  'snapshot', 'click', 'longClick', 'setText', 'keyEvent', 'scroll', 'swipe', 'global', 'nodeText', 'screenshot', 'readRegion',
  'vdCreate', 'vdDestroy', 'vdLaunchApp', 'vdInfo', 'launchApp', 'webSnapshot', 'webAction',
  'shExec', 'rootExec', 'termuxExec', 'prepareEnvironment',
] as const

export type NativeControlOperation = (typeof NATIVE_CONTROL_OPERATIONS)[number]
export type NativeControlReply = Record<string, unknown>

/** 与 phone-control index.ts 现有 Bridge 同形，apply 可直接把返回值当 androidPrivilege 面使用。 */
export type ManagedCuaPermit = (operation: 'capabilities' | 'prepare' | NativeControlOperation) => boolean

export interface PhoneControlBridge {
  nativeControlCapabilities(session: unknown, signal?: AbortSignal, permit?: ManagedCuaPermit): Promise<NativeControlReply>
  nativeControlPrepareVirtual(session: unknown, signal?: AbortSignal, permit?: ManagedCuaPermit, cuaStarter?: string): Promise<NativeControlReply>
  nativeControlExecute(
    operation: NativeControlOperation,
    screenId: string,
    args: Record<string, unknown>,
    session: unknown,
    signal?: AbortSignal,
    expected?: {
      permit?: ManagedCuaPermit; reader?: 'a11y' | 'shizuku'; scope?: 'virtual-only' | 'real-only' | 'all'
      epoch: string; revision?: string; generation: string; displayId: number; width: number; height: number; rotation: number
      matchesReader?: (facts: NativeControlReply) => boolean
      invalidateOnPreflightLoss?: () => void
      trace?: (phase: string, since: number, nativeCallId?: string) => void
    },
  ): Promise<NativeControlReply>
}

type SandboxPolicy = { resolve(request?: { session?: unknown }): { mode?: string } }
type Sessions = { get(id: string): unknown }

export interface PhoneControlBridgeOptions {
  /** Opaque master/connector lifecycle binding; never taken from model arguments. */
  cuaRevision?: string
  /** 测试或宿主显式提供的原生客户端；缺省从 DSH_FILES_DIR 构造。 */
  client?: NativeClient
  /** 仅覆盖客户端端点；仍必须是私有绝对 Unix socket 路径。 */
  endpoint?: string
  /** 缺省读取 ctx.sandboxPolicy。用于宿主适配，不绕过完全权限门。 */
  sandboxPolicy?: SandboxPolicy
  /** 缺省读取 ctx.sessions。只接受该服务返回同一对象实例的会话。 */
  sessions?: Sessions
  /** 缺省读取 DSH_FILES_DIR；显式传入时同样按 <dir>/.native-control/control-v1.sock 拼。 */
  filesDir?: string
}

export class PhoneControlBridgeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'PhoneControlBridgeError'
    this.code = code
  }
}

/** 从应用私有 files 目录得到唯一协商过的原生控制 socket。 */
export function nativeControlEndpoint(filesDir: unknown): string {
  if (typeof filesDir !== 'string' || filesDir.length === 0 || filesDir.trim() !== filesDir) {
    throw new PhoneControlBridgeError('files-dir-unavailable', 'DSH_FILES_DIR is not available')
  }
  if (!filesDir.startsWith('/') || filesDir.includes('\\')) {
    throw new PhoneControlBridgeError('files-dir-invalid', 'DSH_FILES_DIR must be an absolute path')
  }
  // Android 路径是 POSIX 语义；Windows 上的 node:path.join 会产出反斜杠，必须显式拼接。
  const endpoint = filesDir.replace(/\/+$/u, '') + '/' + NATIVE_CONTROL_SOCKET
  try {
    return assertNativeEndpoint(endpoint)
  } catch (failure) {
    throw new PhoneControlBridgeError(
      'endpoint-invalid',
      failure instanceof Error ? failure.message : 'native control endpoint is invalid',
    )
  }
}

const OPERATION_SET: ReadonlySet<string> = new Set(NATIVE_CONTROL_OPERATIONS)
const UNSIGNED_U64 = /^(?:[0-9]{1,20}|0x[0-9A-Fa-f]{1,16})$/u
const U64_MAX = '18446744073709551615'

/** 保留线上字符串，绝不经过 Number。 */
function isU64(value: unknown): value is string {
  if (typeof value !== 'string' || !UNSIGNED_U64.test(value)) return false
  if (value.startsWith('0x')) return true
  return value.length < U64_MAX.length || (value.length === U64_MAX.length && value <= U64_MAX)
}

/** Host-only read: no model tool, session, screen identity or content. Never grants an action. */
export function createCuaStatusReader(filesDir = process.env.DSH_FILES_DIR) {
  let client: NativeClient | undefined
  try { client = createNativeClient({ endpoint: nativeControlEndpoint(filesDir) }) } catch { /* no private bridge */ }
  // undefined is transport/protocol failure, null is a fresh, trusted negative state.
  return async (signal?: AbortSignal): Promise<string | null | undefined> => {
    if (!client || signal?.aborted) return undefined
    const result = await client.cuaStatus({ timeoutMs: 1000, signal })
    const r = result.response
    if (!result.ok || result.executed !== 'no' || r?.protocolVersion !== 1 || r.ok !== true ||
        r.code !== 'cua-status' || r.executed !== 'no' || r.screenId !== null ||
        typeof r.enabled !== 'boolean' || typeof r.connectorReady !== 'boolean' || !isU64(r.revision)) return undefined
    return r.enabled && r.connectorReady ? r.revision : null
  }
}

function serviceOf<T>(ctx: Context, name: string): T | undefined {
  try {
    return (ctx as unknown as { get?(key: string): unknown }).get?.(name) as T | undefined
  } catch {
    return undefined
  }
}

/**
 * 创建独立薄桥。
 *
 * 端点无效时不在调用 `apply` 时抛错；两个方法都返回可诊断的失败回执，
 * 保持与现有手机工具面兼容。会话或客户端只在每次调用时读取，不缓存权限。
 */
export function createPhoneControlBridge(
  ctx: Context,
  options: PhoneControlBridgeOptions = {},
): PhoneControlBridge {
  const sessions = options.sessions ?? serviceOf<Sessions>(ctx, 'sessions')
  const sandboxPolicy = options.sandboxPolicy ?? serviceOf<SandboxPolicy>(ctx, 'sandboxPolicy')
  let client = options.client
  let clientError: string | undefined
  if (client === undefined) {
    try {
      const endpoint = options.endpoint === undefined ? undefined : assertNativeEndpoint(options.endpoint)
      const resolved = endpoint ?? nativeControlEndpoint(options.filesDir ?? process.env.DSH_FILES_DIR)
      client = createNativeClient({ endpoint: resolved })
    } catch (failure) {
      clientError = failure instanceof PhoneControlBridgeError ? failure.code : 'endpoint-invalid'
    }
  }

  // Legacy/isolated entry keeps its historical full-access gate. Managed CUA
  // uses the exact official session policy and a dispatch-scoped host permit;
  // its app/display consent is separate from the DSH file-sandbox mode.
  function allowed(session: unknown, operation: Parameters<ManagedCuaPermit>[0], permit?: ManagedCuaPermit): boolean {
    if (session === null || typeof session !== 'object' || sessions === undefined) return false
    const id = (session as { id?: unknown }).id
    if (typeof id !== 'string' || id.length === 0) return false
    try {
      if (sessions.get(id) !== session) return false
      const mode = sandboxPolicy?.resolve({ session })?.mode
      if (options.cuaRevision === undefined) return mode === 'danger-full-access'
      return (mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access') &&
        typeof permit === 'function' && permit(operation) === true
    } catch {
      return false
    }
  }

  function unavailable(code: string, screenId?: string): NativeControlReply {
    return { ok: false, code, executed: 'no', ...(screenId === undefined ? {} : { screenId }) }
  }

  return {
    async nativeControlCapabilities(session, signal, permit) {
      if (client === undefined) return unavailable(clientError ?? 'native-control-unavailable')
      if (!allowed(session, 'capabilities', permit)) return unavailable('session-permission-denied')
      const facts = await client.capabilities({ signal, ...(options.cuaRevision === undefined ? {} : { timeoutMs: 2000 }) })
      if (signal?.aborted) return unavailable('operation-aborted')
      if (!allowed(session, 'capabilities', permit)) return unavailable('session-permission-revoked')
      if (!facts.ok || !facts.response?.ok) {
        return unavailable(facts.response?.code ?? facts.error?.code ?? 'native-facts-unavailable')
      }
      return facts.response as NativeControlReply
    },

    async nativeControlPrepareVirtual(session, signal, permit, cuaStarter) {
      if (client === undefined) return unavailable(clientError ?? 'native-control-unavailable')
      if (!isU64(options.cuaRevision) || typeof client.cuaPrepareVirtual !== 'function')
        return unavailable('cua-prepare-unavailable')
      if (signal?.aborted || !allowed(session, 'prepare', permit)) return unavailable('session-permission-denied')
      const result = await client.cuaPrepareVirtual(options.cuaRevision!, { signal, timeoutMs: 6000 }, cuaStarter)
      if (signal?.aborted || !allowed(session, 'prepare', permit))
        return { ok: false, code: 'session-permission-revoked', executed: result.executed }
      return result.response ?? { ok: false, code: result.error?.code ?? 'native-result-unavailable', executed: result.executed }
    },

    async nativeControlExecute(operation, screenId, args, session, signal, expected) {
      const trace = operation === 'click' ? expected?.trace : undefined
      const reject = (code: string, executed = 'no') =>
        ({ ok: false, code, executed, screenId })
      if (client === undefined) return reject(clientError ?? 'native-control-unavailable')
      if (options.cuaRevision !== undefined && (!isU64(options.cuaRevision) || !isU64(expected?.revision) ||
          (expected?.reader !== 'a11y' && expected?.reader !== 'shizuku')))
        return reject('cua-lifecycle-unbound')
      if (typeof operation !== 'string' || !OPERATION_SET.has(operation)) {
        return reject('operation-unsupported')
      }
      const shared = operation === 'webSnapshot' || operation === 'webAction' || operation === 'shExec' ||
        operation === 'rootExec' || operation === 'termuxExec' || operation === 'prepareEnvironment'
      if (shared && screenId !== '') return reject('screen-id-invalid')
      if (!shared && (typeof screenId !== 'string' || screenId.length === 0)) return reject('screen-id-invalid')
      if (args === null || typeof args !== 'object' || Array.isArray(args)) return reject('args-invalid')
      if (!allowed(session, operation, expected?.permit)) return reject('session-permission-denied')

      const preflightStart = performance.now()
      // An unavailable capability read is a lost binding, not an ordinary action refusal.
      // The callback is local to this CUA channel and is never serialized to native IPC.
      const facts = await client.capabilities({ signal, ...(options.cuaRevision === undefined ? {} : { timeoutMs: 2000 }) }).catch((error: unknown) => {
        if (!signal?.aborted) expected?.invalidateOnPreflightLoss?.()
        throw error
      }).finally(() => trace?.('bridge-preflight', preflightStart))
      if (!facts.ok || !facts.response?.ok) {
        if (!signal?.aborted) expected?.invalidateOnPreflightLoss?.()
        return reject(facts.response?.code ?? facts.error?.code ?? 'native-facts-unavailable')
      }
      // A previous step or an unscoped lookup is not authorization. Recheck
      // the exact action after resolving real vs virtual app launch.
      const conditional = operation.startsWith('vd') || operation === 'launchApp' ||
        operation === 'shExec' || operation === 'rootExec' || operation === 'termuxExec' ||
        operation === 'prepareEnvironment'
      const { epoch, screens, operations } = facts.response
      if (conditional && (!Array.isArray(operations) || !operations.includes(operation))) {
        return reject('operation-unavailable')
      }
      const screen = Array.isArray(screens)
        ? (screens as Array<{ screenId?: unknown; generation?: unknown } | null>)
          .find((row) => row?.screenId === screenId)
        : undefined
      // 原样回传字符串，不做数值归一化；缺代次时拒绝，绝不猜目标屏。
      const newVirtual = operation === 'vdCreate' || operation === 'vdInfo'
      if (!isU64(epoch) || (!newVirtual && !shared && !isU64(screen?.generation))) {
        if (!signal?.aborted) expected?.invalidateOnPreflightLoss?.()
        return reject('screen-not-ready')
      }
      // An observed CUA display is not a reusable alias. Validate the actual
      // facts sent to execute; a separate preflight alone would race recreation.
      if (expected) {
        const current = screen as Record<string, unknown> | undefined
        // Isolated RC2 remains virtual-only. Managed calls pin the actual
        // preference and exact Android ID observed at the last handshake.
        const scope = options.cuaRevision === undefined ? 'virtual-only' : expected.scope ?? 'virtual-only'
        const validTarget = screenId === 'real'
          ? options.cuaRevision !== undefined && (scope === 'real-only' || scope === 'all') && expected.displayId === 0
          : (options.cuaRevision === undefined || screenId === 'virtual-1') &&
            (scope === 'virtual-only' || scope === 'all') && Number.isSafeInteger(expected.displayId) && expected.displayId > 0
        if (!validTarget || facts.response.scope !== scope || !current || epoch !== expected.epoch ||
            (expected.revision !== undefined && facts.response.revision !== expected.revision) ||
            current.generation !== expected.generation || current.displayId !== expected.displayId ||
            current.width !== expected.width || current.height !== expected.height ||
            current.rotation !== expected.rotation || !Array.isArray(operations) || !operations.includes(operation) ||
            (expected.matchesReader && !expected.matchesReader(facts.response))) {
          if (options.cuaRevision !== undefined && !signal?.aborted) expected.invalidateOnPreflightLoss?.()
          return reject('stale-target')
        }
      }
      if (signal?.aborted) return reject('operation-aborted')
      if (!allowed(session, operation, expected?.permit)) return reject('session-permission-denied')

      const sessionId = (session as { id: string }).id
      const payload = operation.startsWith('vd') ? { ...args, session: sessionId } : args
      const shell = operation === 'shExec' || operation === 'rootExec' || operation === 'termuxExec' || operation === 'prepareEnvironment'
      const callId = randomUUID()
      const dispatchStart = performance.now()
      const result = await client.execute({
        callId, operation, epoch, ...(expected?.revision === undefined ? {} : { expectedRevision: expected.revision }),
        ...(options.cuaRevision === undefined ? {} : { cuaRevision: options.cuaRevision, cuaReader: expected!.reader }),
        ...(!shared ? { screenId } : {}),
        ...(!newVirtual && !shared && screen ? { generation: screen.generation as string } : {}), args: payload,
        ...(shell ? { timeoutMs: 25_000 } : {}),
      }, { signal, ...(shell ? { timeoutMs: 27_000 } : {}) })
        .finally(() => trace?.('dispatch-receipt', dispatchStart, callId))
      // Closing an IPC socket is not an assertion that its side effect never
      // ran. On managed authority loss, withdraw this exact in-flight request
      // through the existing core receipt protocol; never resubmit it.
      if (options.cuaRevision !== undefined && signal?.aborted &&
          result.executed === 'unknown' && typeof client.cancel === 'function') {
        await client.cancel(callId, { timeoutMs: 750 }).catch(() => undefined)
      }
      if (!allowed(session, operation, expected?.permit)) return reject('session-permission-revoked', result.executed)
      return result.response ?? reject(result.error?.code ?? 'native-result-unavailable', result.executed)
    },
  }
}
