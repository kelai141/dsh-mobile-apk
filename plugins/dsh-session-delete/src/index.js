/**
 * Authenticated POST /api/session-delete. Reject running or unverifiable
 * sessions. Confirmed tree deletion goes through the Workspace registry,
 * which owns the locks, stopped sessions and durable indexes. The shell
 * still owns quarantined copies and interrupted legacy cleanups.
 *
 * The client half (session row menu) is the only caller; the route is not a
 * general file-deletion primitive.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SessionDeleteError,
  assertSessionId,
  deleteStoredSession,
  isProjectionId,
  quarantineStoredSession,
  removeSessionProjectionCacheFiles,
  runDeferredStorageMaintenance,
  sessionsRoot,
  sweepGraveyards,
} from './session-delete.js'
export { collectGlobalAttachmentReferences, sweepOrphanAttachments } from './attachment-gc.js'

/** Log tag shared with the client half so device logs can be grepped by one string. */
const TAG = '[dsh-session-delete]'

/**
 * Log through the engine logger when present, with a console fallback.
 * @param {object} ctx - cordis context.
 * @param {'info'|'warn'|'error'} level - severity.
 * @param {string} message - short step description.
 * @param {object} [extra] - structured fields.
 */
function log(ctx, level, message, extra) {
  const line = TAG + ' ' + message
  // stdout is the only sink the Android shell keeps (engine.log): `ctx.logger.info`
  // is filtered out of it, so the trace goes to console unconditionally. The engine
  // logger still gets warnings/errors for anything that should surface at that level.
  const write = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
  write(line, extra === undefined ? '' : extra)
  if (level !== 'info') {
    try {
      const logger = ctx?.logger
      const surface = logger?.[level]
      if (typeof surface === 'function') surface.call(logger, line, extra === undefined ? '' : JSON.stringify(extra))
    } catch {
      /* logging must never break the request */
    }
  }
}

/** Exact route; the auth gate requires this registration to authenticate itself. */
export const ROUTE = '/api/session-delete'
/** Request bodies are a single id; anything larger is refused before parsing. */
const MAX_BODY_BYTES = 4096

const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * Build stamp baked by build.mjs; the client compares it with its own constant
 * and reloads once when they differ (a page can outlive an engine restart).
 * @returns {string} stamp or `unknown`.
 */
function buildStamp() {
  try {
    return JSON.parse(readFileSync(join(HERE, 'build.json'), 'utf8')).stamp ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

export const name = 'dsh-session-delete'
export const inject = ['webServer']

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {object} payload - JSON body.
 */
function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

/**
 * Honour the engine's browser-auth rejection for this request.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {object} ctx - cordis context.
 * @param {object} [peer] - DSH 0.3 authenticated peer supplied by the webserver, never the browser.
 * @returns {boolean} true when the request may proceed.
 */
function authorize(req, res, ctx, peer) {
  let rejection = 401
  try {
    if (peer !== undefined) {
      if (peer?.principal?.kind === 'owner' && peer.signal?.aborted === false) return true
      rejection = 403
    } else {
      const connection = ctx.get('connection')
      if (typeof connection?.requestRejection === 'function') rejection = connection.requestRejection(req)
    }
  } catch {
    /* treat an unreadable connection as unauthenticated */
  }
  if (rejection === undefined) return true
  if (rejection === 403) {
    res.writeHead(403, { 'cache-control': 'no-store' })
    res.end()
  } else {
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end('{"ok":false,"error":"unauthorized"}')
  }
  return false
}

/**
 * Read a bounded JSON body.
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {Promise<any>} parsed body.
 * @throws {SessionDeleteError} `invalid-body` when oversized or not JSON.
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new SessionDeleteError('invalid-body', 'request body is too large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new SessionDeleteError('invalid-body', 'request body must be JSON')
  }
}

/**
 * Ask every provider whether the session has running work.
 * @param {object} ctx - cordis context.
 * @param {string} sessionId - session to inspect.
 * @returns {Promise<Array<{ kind?: string }>>} reported activity (empty when idle).
 */
async function sessionActivity(ctx, sessionId) {
  // 老引擎没有 waterfall：返回 null（未知）。调用方据此**拒绝删除**，
  // 绝不能在无法判断时把可能正在运行的会话删掉。
  if (typeof ctx.waterfall !== 'function') return null
  try {
    const reported = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    if (!Array.isArray(reported)) {
      log(ctx, 'warn', 'activity probe returned a non-array; refusing to guess', { sessionId, type: typeof reported })
      return null
    }
    return reported
  } catch (error) {
    // 探测失败 ≠ 空闲：宁可拒绝，也不能把可能正在运行的会话删掉。
    log(ctx, 'warn', 'activity probe failed; refusing to delete', { sessionId, error: String(error?.message ?? error) })
    return null
  }
}

/**
 * Take the session out of the host's live set.
 *
 * Legacy storage and quarantine only. Detaching emits `session/disposed` but
 * does not dispose the Agent. Tree deletion uses the controller's AgentHandle
 * through workspace/session-stop instead.
 * @param {object} ctx - cordis context.
 * @param {string} sessionId - session to unload.
 * @returns {{ wasLive: boolean }} whether a live entry was removed.
 * @throws {SessionDeleteError} `unload-failed` when the session cannot be unloaded.
 */
function unloadLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  const session = sessions?.get?.(sessionId)
  if (session === undefined) return { wasLive: false }
  const liveEntryFor = sessions?.liveEntryFor
  if (typeof liveEntryFor !== 'function') {
    throw new SessionDeleteError('unload-failed', 'the engine exposes no way to unload a live session; refusing to delete its files', { sessionId })
  }
  let entry
  try {
    entry = liveEntryFor.call(sessions, session)
  } catch (error) {
    throw new SessionDeleteError('unload-failed', `could not resolve the live session entry: ${String(error?.message ?? error)}`, { sessionId })
  }
  if (entry === undefined || entry === null || typeof entry.detach !== 'function') {
    throw new SessionDeleteError('unload-failed', 'the live session has no detach capability', { sessionId })
  }
  try {
    entry.detach()
  } catch (error) {
    throw new SessionDeleteError('unload-failed', `detaching the live session failed: ${String(error?.message ?? error)}`, { sessionId })
  }
  // 卸载必须真的生效：还在 live 集合里就说明这次删除会留下幽灵会话。
  if (sessions?.get?.(sessionId) !== undefined) {
    throw new SessionDeleteError('unload-failed', 'the session is still live after detach', { sessionId })
  }
  return { wasLive: true }
}

/**
 * issue #912：隔离一个**读不出历史**的会话（移动而不是删除）。
 *
 * 与 [removeSession] 的区别只有最后一步：那边 rename 后**递归删除**，这边 rename 到
 * `<工作区>/.corrupt/<id>.<时间戳>` 就停手 —— 数据原样保留、可逆。
 *
 * 前置校验与删除一致（非法 id / 不存在 / 多义 / 仍在运行都拒绝），
 * 因为「活会话被搬走」和「活会话被删」一样会造成用户看到它在跑却找不到目录。
 *
 * @param {object} ctx - cordis context。
 * @param {string} sessionId - 要隔离的会话 id。
 * @returns {Promise<{ ok: true, sessionId: string, dir: string, quarantinedTo: string, restorable: true }>} 隔离结果。
 */
export async function quarantineSession(ctx, sessionId) {
  assertSessionId(sessionId)
  const live = ctx.get('sessions')?.get?.(sessionId) !== undefined
  const activity = await sessionActivity(ctx, sessionId)
  if (activity === null) {
    throw new SessionDeleteError('activity-unknown', 'cannot verify whether the conversation is idle; refusing to quarantine', { sessionId })
  }
  if (activity.length > 0) {
    throw new SessionDeleteError('session-active', 'the conversation is running; stop it before quarantining', { sessionId })
  }
  const registry = ctx.get('workspaceRegistry')
  const result = await quarantineStoredSession({
    home: process.env.DSH_HOME ?? join(homedir(), '.dsh'),
    sessionId,
    isActive: false,
    logger: (level, message, extra) => log(ctx, level, message, extra),
    // 目录真正离开扫描路径之后才卸载：先卸载再搬，会让「搬失败」变成「会话消失了但文件还在原地」。
    beforeResolve: async () => {
      const unloaded = unloadLiveSession(ctx, sessionId)
      if (unloaded.wasLive || live) log(ctx, 'info', 'session kept on disk (quarantined)', { sessionId })
    },
  })
  try { await registry?.unarchiveSession?.(sessionId) } catch (error) {
    log(ctx, 'warn', 'unarchive failed (ignored)', { sessionId, error: String(error?.message ?? error) })
  }
  try { await registry?.unpinSession?.(sessionId) } catch (error) {
    log(ctx, 'warn', 'unpin failed (ignored)', { sessionId, error: String(error?.message ?? error) })
  }
  return result
}
async function evictProjection(ctx, sessionId) {
  try {
    await ctx.get('sessionProjectionCache')?.table?.delete?.(sessionId)
  } catch (error) {
    log(ctx, 'warn', 'projection cache memory eviction failed (ignored)', { sessionId, error: String(error?.message ?? error) })
  }
}

/** Archive / pin / search state and locks belong to WorkspaceRegistry. Never bypass a refusal. */
async function deleteConversationTree(ctx, registry, sessionId) {
  let deleted
  let missing = false
  try {
    deleted = await registry.deleteSession(sessionId)
  } catch (error) {
    if (error?.name === 'WorkspaceUnknownSessionError') {
      // The session may have been quarantined earlier or a previous removal interrupted.
      missing = true
      deleted = [sessionId]
    } else if (error?.name === 'SessionAlreadyOwnedError') {
      throw new SessionDeleteError('writer-busy', 'a conversation in the tree still has a write lock', { sessionId })
    } else if (error?.name === 'WorkspaceSessionReleaseTimeoutError') {
      throw new SessionDeleteError('release-timeout', 'timed out waiting for the conversation tree to stop', { sessionId })
    } else {
      const conflict = ['WorkspaceSessionDeleteOriginError', 'WorkspaceSessionDeleteUnsupportedError'].includes(error?.name)
      throw new SessionDeleteError(conflict ? 'delete-conflict' : 'registry-delete-failed',
        'the workspace could not complete deletion', { sessionId })
    }
  }
  if (!Array.isArray(deleted) || deleted[0] !== sessionId || !deleted.every(isProjectionId)) {
    throw new SessionDeleteError('registry-delete-failed', 'the workspace did not confirm deletion', { sessionId })
  }
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const logger = (level, message, extra) => log(ctx, level, message, extra)
  // Only the selected conversation's quarantined copies belong to this explicit request.
  try {
    await deleteStoredSession({ home, sessionId, isActive: false, residualOnly: true, logger })
  } catch (error) {
    if (missing || !(error instanceof SessionDeleteError) || error.code !== 'not-found') throw error
  }
  for (const id of deleted) await evictProjection(ctx, id)
  await removeSessionProjectionCacheFiles(home, deleted, logger)
  return { ok: true, sessionId, deletedCount: deleted.length }
}

export async function removeSession(ctx, sessionId, scope) {
  // 先做纯校验：非法 id 必须在探测活动之前就返回 invalid-id（400），
  // 否则会被报成 activity-unknown（409），错误归因完全错位。
  assertSessionId(sessionId)
  const sessions = ctx.get('sessions')
  const live = sessions?.get?.(sessionId) !== undefined
  const activity = await sessionActivity(ctx, sessionId)
  const registry = ctx.get('workspaceRegistry')
  log(ctx, 'info', 'host delete start', {
    sessionId,
    live,
    activity: activity === null ? 'unknown' : activity.map((entry) => entry?.kind ?? 'unknown'),
    home: process.env.DSH_HOME ?? join(homedir(), '.dsh'),
    hasRegistry: registry !== undefined,
  })
  if (activity === null) {
    throw new SessionDeleteError('activity-unknown', 'cannot verify whether the conversation is idle; refusing to delete', { sessionId })
  }
  if (activity.length > 0) {
    throw new SessionDeleteError('session-active', 'the conversation is running; stop it before deleting', { sessionId })
  }

  if (scope !== undefined || typeof registry?.deleteSession === 'function') {
    if (scope !== 'conversation-tree' || typeof registry?.deleteSession !== 'function') {
      throw new SessionDeleteError('delete-conflict', 'refresh and confirm the deletion scope', { sessionId })
    }
    return deleteConversationTree(ctx, registry, sessionId)
  }
  // Compatibility only for older hosts and callers without tree support.
  const outcome = await deleteStoredSession({
    home: process.env.DSH_HOME ?? join(homedir(), '.dsh'),
    sessionId,
    isActive: false,
    logger: (level, message, extra) => log(ctx, level, message, extra),
    // 目录确认存在之后才卸载：目录不存在或不唯一时不能先把会话从内存里拿掉，
    // 否则用户会看到「报错却消失」，且文件其实还在。
    // issue #1617：归档/置顶记账（beforeRemove）已挪到移动与卸载之后，
    // 所以这里不再承担「清理完才卸载」的顺序责任——顺序由 deleteStoredSession 自己保证。
    afterResolve: async () => {
      const unloaded = unloadLiveSession(ctx, sessionId)
      if (unloaded.wasLive) log(ctx, 'info', 'unloaded the live session', { sessionId })
    },
    beforeRemove: async () => {
      try {
        await registry?.unarchiveSession?.(sessionId)
        log(ctx, 'info', 'unarchived session', { sessionId })
      } catch (error) {
        log(ctx, 'warn', 'unarchive failed (ignored)', { sessionId, error: String(error?.message ?? error) })
      }
      try {
        await registry?.unpinSession?.(sessionId)
        log(ctx, 'info', 'unpinned session', { sessionId })
      } catch (error) {
        log(ctx, 'warn', 'unpin failed (ignored)', { sessionId, error: String(error?.message ?? error) })
      }
    },
  })
  await evictProjection(ctx, sessionId)
  return outcome
}

/**
 * Map a failure onto an HTTP status and the fields the client is allowed to see.
 *
 * issue #983：`already-quarantined` 必须把隔离件路径带到回包里。客户端要靠它显示
 * 「文件仍在、可恢复」的证据；不透传时客户端读不到 `reason.paths`，只能渲染
 * 「已隔离到：（文件仍在，可恢复）」这种**空路径的成功横幅**。
 *
 * 只有这一个码外带字段：别的错误码把内部 details 漏给前端既无用处，又会让客户端
 * 误以为「有路径 = 已隔离」。
 *
 * @param {unknown} error - thrown value.
 * @returns {{ status: number, code: string, message: string, paths?: string[] }}
 */
function failureOf(error) {
  const code = error instanceof SessionDeleteError ? error.code : 'delete-failed'
  const status = code === 'invalid-id' || code === 'invalid-body' || code === 'invalid-action'
    ? 400
    : code === 'not-found' ? 404
      : ['session-active', 'activity-unknown', 'delete-conflict', 'writer-busy', 'release-timeout',
        'unload-failed', 'already-quarantined', 'ambiguous', 'deletion-incomplete'].includes(code) ? 409
        : 500
  const failure = { status, code, message: String(error?.message ?? error) }
  if (code === 'already-quarantined') {
    const paths = error instanceof SessionDeleteError ? error.details?.paths : undefined
    // 一定是数组（可为空）：客户端据「有没有路径」决定用带路径文案还是降级文案。
    failure.paths = Array.isArray(paths) ? paths.filter((entry) => typeof entry === 'string' && entry !== '') : []
  }
  return failure
}

/** 首屏窗口的保守上界；维护是 best-effort，晚做不影响删除/隔离契约。 */
export const DEFERRED_MAINTENANCE_DELAY_MS = 15_000

/**
 * 把隔离件容量统计与孤立投影核对挪出启动首屏窗口。
 *
 * 旧实现 apply() 在同一轮并行发起三份全树扫描（墓地清扫、隔离容量、投影核对），
 * 启动瞬间把 sessions/ 与每个 .corrupt/ 各读一遍。现在启动只保留墓地清扫；
 * 这两项延后，共用一份目录快照（见 runDeferredStorageMaintenance）。
 *
 * 调度挂在 ctx.effect 上：HMR 重载 / 设置页「禁用→启用」时 clearTimeout；
 * 已开始的任务由 shouldStop 在下一个目录边界停下，尚未执行的删除不发生。
 *
 * @param {object} ctx - cordis context。
 * @param {string} home - 绝对 `DSH_HOME`。
 * @param {{ delayMs?: number, logger?: (level: 'info'|'warn'|'error', message: string, extra?: object) => void }} [options] - 测试用的延后与日志注入。
 */
export function scheduleDeferredMaintenance(ctx, home, options = {}) {
  const delayMs = Number.isSafeInteger(options.delayMs) && options.delayMs >= 0
    ? options.delayMs
    : DEFERRED_MAINTENANCE_DELAY_MS
  const logger = typeof options.logger === 'function'
    ? options.logger
    : (level, message, extra) => log(ctx, level, message, extra)
  ctx.effect(() => {
    let disposed = false
    const timer = setTimeout(() => {
      runDeferredStorageMaintenance(home, logger, { shouldStop: () => disposed }).catch((error) => {
        log(ctx, 'warn', 'deferred storage maintenance failed', { error: String(error?.message ?? error) })
      })
    }, delayMs)
    // unref：进程退出/测试结束时，这个 best-effort 定时器不得把事件循环拖住。
    if (typeof timer?.unref === 'function') timer.unref()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  })
}

/**
 * Register the route.
 * @param {object} ctx - cordis context.
 */
export function apply(ctx) {
  log(ctx, 'info', 'registering route', { path: ROUTE })
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  // 启动只做一次全树扫描：清掉上次失败删除留下的 *.deleting-* 墓地目录（best-effort；
  // 见 sweepGraveyards 注释）。隔离件容量统计与孤立投影核对延后到首屏之后，
  // 两者共用同一份快照 —— 旧实现在这里三路并行，各自重扫 sessions/ 与 .corrupt/。
  sweepGraveyards(home).then(
    (removed) => {
      if (removed.length > 0) log(ctx, 'info', 'swept leftover graveyard directories', { count: removed.length })
    },
    (error) => log(ctx, 'warn', 'startup graveyard sweep failed', { error: String(error?.message ?? error) }),
  )
  // issue #1595：register 在运行期返回 disposer，且同一 (kind,path) 重复注册会 throw，
  // 而 WebServer 不按 fiber 回收路由。裸调 + 丢弃 disposer 的后果：HMR 重载或设置页
  // 「禁用→启用」插件后，旧 handler 仍留在 exact 表里，新实例 apply() 走到这里抛
  // `duplicate exact route` —— 整插件装载失败（前面已装的槽位/词典被回滚）。
  // 注册即 effect：卸载时 disposer 撤掉路由，重载不再撞名。同仓 linux-env / file-open /
  // browser 已是这个写法。
  //
  // 客户端决策回传：删除后界面为什么没切换，只有浏览器侧知道；把它的选择写进
  // engine.log（[dsh-session-delete] client trace …），现场问题不必再靠猜。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/session-delete-version',
    handler: async (req, res, peer) => {
      if (!authorize(req, res, ctx, peer)) return
      sendJson(res, 200, { ok: true, stamp: buildStamp() })
    },
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/session-delete-trace',
    handler: async (req, res, peer) => {
      if (!authorize(req, res, ctx, peer)) return
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      try {
        const body = await readJsonBody(req)
        log(ctx, 'info', 'client trace', body)
      } catch (error) {
        log(ctx, 'warn', 'client trace unreadable', { error: String(error?.message ?? error) })
      }
      sendJson(res, 200, { ok: true })
    },
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/session-delete',
    handler: async (req, res, peer) => {
      const startedAt = Date.now()
      log(ctx, 'info', 'route hit', { method: req.method, url: req.url })
      if (!authorize(req, res, ctx, peer)) {
        log(ctx, 'warn', 'request rejected by connection auth', { method: req.method })
        return
      }
      if (req.method !== 'POST') {
        log(ctx, 'warn', 'method not allowed', { method: req.method })
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      try {
        const body = await readJsonBody(req)
        log(ctx, 'info', 'request parsed', { sessionId: body?.sessionId, action: body?.action })
        // issue #912：隔离动作（移动而非删除）。错误码与 delete 完全分开 ——
        // 调用方据 `already-quarantined` 才能告诉用户「文件还在，可恢复」。
        const action = body?.action ?? 'delete'
        if (action !== 'delete' && action !== 'quarantine') {
          throw new SessionDeleteError('invalid-action', 'unknown action: ' + String(action), { action })
        }
        const result = action === 'quarantine'
          ? await quarantineSession(ctx, body?.sessionId)
          : await removeSession(ctx, body?.sessionId, body?.scope)
        log(ctx, 'info', 'route completed', { sessionId: result.sessionId, ms: Date.now() - startedAt })
        sendJson(res, 200, result)
      } catch (error) {
        const failure = failureOf(error)
        log(ctx, 'error', 'route failed', {
          status: failure.status,
          code: failure.code,
          message: failure.message,
          ms: Date.now() - startedAt,
        })
        const payload = { ok: false, error: failure.code, message: failure.message }
        // issue #983：只有 already-quarantined 带 paths（见 failureOf）。
        if (failure.paths !== undefined) payload.paths = failure.paths
        sendJson(res, failure.status, payload)
      }
    },
  }))
  scheduleDeferredMaintenance(ctx, home)
}
