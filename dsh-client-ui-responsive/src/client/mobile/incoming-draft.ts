/**
 * External-open attachment-draft consumer.
 *
 * The queue returns opaque file metadata only. The trusted shell bridge supplies the temporary
 * workspace cwd (never a source-file path); the normal client Session controller creates a blank
 * locally addressable Session there before the source is claimed and attached through the existing
 * composer/upload flow.
 */

import { reportUserFacingResult } from '../export-result.ts'
import { SESSION_ID_ATTRIBUTE } from './session-marker.ts'

/**
 * 来件来源（与引擎侧 `IncomingOrigin` 同一闭集）。
 *
 * - `external`：用户从**别的应用**分享/打开进来（PRD F5）。此时可能根本没有「当前会话」，
 *   硬规则是**强制新会话**，绝不并入既有会话（F5.2）。
 * - `camera`：用户在**会话 A 里主动点「+ → 拍照」**。意图就是「加进我现在这个会话」——
 *   把它按 F5.2 处理，正是「拍完照片进了新会话」这个缺陷。
 */
export type IncomingDraftOrigin = 'external' | 'camera'

/** 来源闭集；缺省（字段缺失/未知值）一律 `external`。 */
export const DRAFT_ORIGINS: readonly IncomingDraftOrigin[] = ['external', 'camera']

/** 缺省来源 = 外部分享 = 强制新会话（F5.2 守门值）。 */
export const DEFAULT_DRAFT_ORIGIN: IncomingDraftOrigin = 'external'

/** 归一来源：只有显式的 `camera` 才离开缺省；其余（含伪造值）一律 external。 */
export function normalizeDraftOrigin(value: unknown): IncomingDraftOrigin {
  return value === 'camera' ? 'camera' : DEFAULT_DRAFT_ORIGIN
}

export interface IncomingDraftItem {
  targetSessionId?: string
  requestId?: string
  mediaType?: string
  entryId: string
  sessionId?: string
  /** 来源：决定目标是新建会话还是页面当前会话。缺字段的老条目按 external。 */
  origin: IncomingDraftOrigin
  state: 'received' | 'session-created'
  name: string
  bytes: number
}

interface ClaimReply {
  ok: boolean
  ticket?: string
  name?: string
}

interface FetchResponse {
  ok: boolean
  status: number
  json(): Promise<unknown>
  blob(): Promise<Blob>
}

export type IncomingDraftFetch = (input: string, init?: RequestInit) => Promise<FetchResponse>

/** Bound fetch and its consumed body together, even when the transport ignores abort. */
async function incomingDeadline<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutMs = 4000): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('incoming request timed out'))
      controller.abort()
    }, timeoutMs)
  })
  try {
    return await Promise.race([operation(controller.signal), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Narrow facade over existing session and conversation services. */
export interface IncomingDraftRuntime {
  refreshSessions(): Promise<void>
  retainSession?(id: string): Promise<() => void>
  dispose?(): void
  createSession(cwd: string): Promise<string>
  openSession(sessionId: string): void
  sessionScope(sessionId: string): unknown | undefined
  attachGenericFile(sessionId: string, file: File): boolean
  notify(scope: unknown, text: string): void
}

function itemOf(value: unknown): IncomingDraftItem | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const item = value as Partial<IncomingDraftItem>
  if (typeof item.entryId !== 'string' || item.entryId === '') return undefined
  if (item.targetSessionId !== undefined && (typeof item.targetSessionId !== 'string' || item.targetSessionId === '' || typeof item.requestId !== 'string' || item.requestId === '')) return undefined
  if (item.sessionId !== undefined && (typeof item.sessionId !== 'string' || item.sessionId === '')) return undefined
  if (item.state !== 'received' && item.state !== 'session-created') return undefined
  if (typeof item.name !== 'string' || item.name === '') return undefined
  if (typeof item.bytes !== 'number' || !Number.isFinite(item.bytes) || item.bytes < 0) return undefined
  // 缺字段（老引擎/老记录）与未知值都归一成 external：漏传不得升级成「并入既有会话」。
  return { ...(item as IncomingDraftItem), origin: normalizeDraftOrigin(item.origin) }
}

function claimOf(value: unknown): ClaimReply | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const claim = value as ClaimReply
  return claim.ok === true && typeof claim.ticket === 'string' && claim.ticket !== '' && typeof claim.name === 'string' && claim.name !== ''
    ? claim
    : undefined
}

/**
 * 一组任务按**有界并发**跑（issue #1413）。
 *
 * 旧实现是串行 `for (const item of items) await this.hydrate(item)`：一条条目卡住，队列里
 * 其余文件全部等着。改成有界并发后，单条慢/失败都不阻塞其它条目；单条异常在这里被吞掉，
 * 不影响同批其它条目（它们各自有自己的重试与终止标记）。
 *
 * @param items - 待处理条目。
 * @param limit - 并发上限（至少 1）。
 * @param task - 单条处理函数。
 */
export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, items.length))
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      try { await task(items[index]) } catch { /* 单条失败不阻塞同批其它条目 */ }
    }
  }
  await Promise.all(Array.from({ length: width }, () => worker()))
}

/** 从一个 HTTP 错误对象上取状态码（不同层用 status / statusCode 两种写法）。 */
function statusOf(error: unknown): number | undefined {
  const e = error as { status?: unknown, statusCode?: unknown } | null | undefined
  if (typeof e?.status === "number") return e.status
  if (typeof e?.statusCode === "number") return e.statusCode
  return undefined
}

/**
 * 这个状态码是不是**终态**（服务端明确拒绝，重试也不会变好）。
 *
 * 4xx 里 408（请求超时）与 429（限流）是显式可重试的，不算终态；5xx 一律可重试。
 */
export function isTerminalStatus(status: number | undefined): boolean {
  if (status === undefined) return false
  if (status === 408 || status === 429) return false
  return status >= 400 && status < 500
}

/**
 * 刷新会话目录失败时，这次失败是否**终态**（issue #1412）。
 *
 * 旧实现把「刷新失败」一律当终态：`catch { sessionId = undefined }` 丢掉条目自带的
 * sessionId，落进「新建会话」分支 —— claim 用新 id 与服务端记录不符 → 非 ok → 静默
 * return → 下一轮重试（上限 5 次）⇒ 一次分享最多产生 5 个空会话。
 *
 * 判据：只有服务端明确拒绝（4xx，除 408/429）才算这个 id 已死；网络失败 / 超时 / 5xx
 * 一律保留原 id 重试。
 */
export function isTerminalRefreshFailure(error: unknown): boolean {
  return isTerminalStatus(statusOf(error))
}

/** Drives one process-local external attachment flow. */
export class IncomingDraftConsumer {
  private listing = false
  private readonly admittedEntries = new Set<string>()
  private readonly pendingAcks = new Map<string, 'draft-ready' | 'removed'>()
  private readonly confirming = new Set<string>()
  private readonly cameraHoldWarned = new Set<string>()
  private cameraHoldOverflowWarned = false
  private static readonly MAX_CAMERA_HOLD_WARNINGS = 1024
  private readonly hydrating = new Set<string>()
  private readonly createdSessions = new Map<string, string>()
  /** review C10：逐条目的**真实失败**尝试计数与终止标记——补建/领取必须有限次。 */
  private readonly attempts = new Map<string, number>()
  /** issue #1570：逐条目的「作用域仍未就绪」连续拍数（与失败预算分开记账）。 */
  private readonly scopeDeferrals = new Map<string, number>()
  private readonly exhausted = new Set<string>()
  /** 已经提示过「临时工作区不可用」的条目（S3-21：同一 entryId 只提示一次）。 */
  private readonly workspaceWarned = new Set<string>()
  private static readonly MAX_HYDRATE_ATTEMPTS = 5
  /**
   * issue #1570：作用域连续未就绪的**独立**上限（不占失败预算）。
   *
   * 为什么必须是独立的一份：冷启动时 `sessionScope` 前几拍常是 undefined（控制器投影还没绑上），
   * 而旧实现把这**非失败**出口也计入 MAX_HYDRATE_ATTEMPTS —— 5 拍 x 4000ms = 20s 就把条目判死，
   * 第 6 拍起 return 永不再试，用户分享的文件在冷启动第 21 秒后彻底消失。
   *
   * 也不能索性不封顶：绑定的会话 id 真死掉时作用域永远不出现，条目会永久霸占队列且毫无提示。
   * 30 拍（poll 间隔 4s，约 2 分钟）远大于实测冷启动绑定时间，同时给用户一个收敛点。
   */
  private static readonly MAX_SCOPE_DEFERRALS = 30
  /** issue #1413：所有批次共用的附件并发上限。 */
  private static readonly POLL_CONCURRENCY = 4

  /** @param fetchImpl authenticated same-origin fetch. @param runtime session/conversation bridge. */
  constructor(
    private readonly fetchImpl: IncomingDraftFetch,
    private readonly runtime: IncomingDraftRuntime,
  ) {}

  /** Fetch eligible queue metadata and hydrate each blank-session attachment once. */
  async poll(): Promise<void> {
    if (this.listing) return
    this.listing = true
    let items: IncomingDraftItem[]
    document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'fetching')
    try {
      await runBounded([...this.pendingAcks], IncomingDraftConsumer.POLL_CONCURRENCY, ([ticket, outcome]) => this.finish(ticket, outcome))
      const payload = await incomingDeadline(async signal => {
        const response = await this.fetchImpl('/api/android/file-incoming', { credentials: 'same-origin', cache: 'no-store', signal })
        return response.ok ? response.json().catch(() => null) : null
      }) as { items?: unknown[]; cameraHolds?: unknown[] } | null
      if (!Array.isArray(payload?.items)) return
      if (document.visibilityState === 'visible') this.notifyCameraHolds(payload.cameraHolds)
      document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'items:' + String(payload.items.length))
      items = payload.items.map(itemOf).filter((i): i is IncomingDraftItem => i !== undefined)
        .filter(i => document.visibilityState === 'visible' || i.targetSessionId !== undefined)
    } catch (error) {
      console.warn('[dsh-mobile] incoming draft queue retry deferred:', String(error))
      return
    } finally {
      this.listing = false
    }

    // A claim consumes its queue record before the reply. Keep waiting for it by entryId,
    // but let subsequent polls discover other files and use the remaining slots.
    const slots = IncomingDraftConsumer.POLL_CONCURRENCY - this.hydrating.size
    if (slots > 0) await runBounded(items, slots, item => this.hydrate(item))
  }

  /**
   * A restarted engine can know the source survived without knowing whether the old page
   * admitted its draft. Holds are informational only: never claim them or change sessions.
   */
  private notifyCameraHolds(value: unknown): void {
    if (!Array.isArray(value)) return
    const names: string[] = []
    let count = 0
    let overflow = false
    for (const entry of value) {
      if (entry === null || typeof entry !== 'object') continue
      const { requestId, name, targetSessionId } = entry as Record<string, unknown>
      if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)
        || typeof name !== 'string' || !name || name.length > 255 || name === '.' || name === '..'
        || /[\/\\\u0000-\u001f\u007f]/.test(name)
        || (targetSessionId !== undefined && (typeof targetSessionId !== 'string' || !/^session-[0-9a-f]{8}-/.test(targetSessionId)))
        || this.cameraHoldWarned.has(requestId)) continue
      if (this.cameraHoldWarned.size >= IncomingDraftConsumer.MAX_CAMERA_HOLD_WARNINGS) {
        if (!this.cameraHoldOverflowWarned) {
          this.cameraHoldOverflowWarned = true
          overflow = true
        }
        continue
      }
      this.cameraHoldWarned.add(requestId)
      count++
      if (names.length < 6) names.push(name)
    }
    if (count === 0 && !overflow) return
    const zh = (document.documentElement.lang || navigator.language || '').toLowerCase().startsWith('zh')
    const listed = names.length ? names.join(zh ? '、' : ', ') + (count > names.length || overflow ? (zh ? ' 等。' : ', and others. ') : (zh ? '。' : '. ')) : ''
    reportUserFacingResult({
      ok: false,
      title: zh ? '请核对未确认的拍照附件' : 'Check unconfirmed camera attachments',
      detail: listed + (zh
        ? '引擎恢复后无法确定照片是否已加入草稿，未自动重投或发送。请先核对拍照时的会话草稿；如仍缺少照片，可在临时工作区的 .camera-v2 中查找原图（若仍存在），手动添加到正确会话。'
        : 'After the engine restarted, camera draft admission could not be confirmed. No automatic retry or send was performed. First check the intended conversation draft. If the photo is missing, look for the original in .camera-v2 in the temporary workspace (if still present), and attach it to the correct conversation manually.'),
    })
  }

  /**
   * 页面**当前会话** id（壳侧自产来件的目标；缺陷 1）。
   *
   * 真源 = `<html data-dsh-session-id>`（session-marker.ts 发布，见该文件头注：它跟踪的是
   * 客户端会话快照的主视图保留标记，无会话时移除属性）。这里**只读属性、不猜会话**：
   * 属性缺失 = 当前没有会话，调用方必须落回「新建会话」的原有行为。
   *
   * 为什么不走 runtime 面再问一次：会话服务面在冷启/导航投影未就绪时会缺席或抛错，
   * 而 DOM 属性由页面自己在有会话时同步维护——它是这里唯一既权威又不会抛的判据。
   */
  private currentSessionId(): string | undefined {
    try {
      const value = document.documentElement.getAttribute(SESSION_ID_ATTRIBUTE)
      return value === null || value.trim() === '' ? undefined : value.trim()
    } catch {
      return undefined
    }
  }

  /**
   * review C10：尝试次数封顶。旧实现每次轮询无条件重试；createSession 失败时每次都会新建
   * workspace/session（用户侧表现：反复多出临时会话）。封顶后停止自动补建并提示一次，
   * 用户重新分享文件即可得到新条目（进程内新记录不受影响）。
   */
  private exhaustedFor(item: IncomingDraftItem): boolean {
    const attempts = (this.attempts.get(item.entryId) ?? 0) + 1
    this.attempts.set(item.entryId, attempts)
    // MAX_HYDRATE_ATTEMPTS = 允许的真实尝试次数（第 N 次失败即收口）。
    return attempts >= IncomingDraftConsumer.MAX_HYDRATE_ATTEMPTS ? this.giveUp(item) : false
  }

  /**
   * issue #1570：作用域**未就绪**是「再等一拍」，不是「失败一次」。
   *
   * 旧实现把这一路也计入 MAX_HYDRATE_ATTEMPTS，于是冷启动 20s 后条目被判死；现在它走
   * 独立的 MAX_SCOPE_DEFERRALS 预算，且**只有**超出该上限才收敛成终态并提示。
   *
   * @returns true = 已耗尽，调用方必须放弃这一拍。
   */
  private scopeDeferralExhausted(item: IncomingDraftItem): boolean {
    const deferrals = (this.scopeDeferrals.get(item.entryId) ?? 0) + 1
    this.scopeDeferrals.set(item.entryId, deferrals)
    return deferrals >= IncomingDraftConsumer.MAX_SCOPE_DEFERRALS ? this.giveUp(item) : false
  }

  /** 收敛成终态：打标记 + 一次性可见提示（有会话走会话级，没有就走全局结果通道）。 */
  private giveUp(item: IncomingDraftItem): true {
    document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'exhausted')
    if (!this.exhausted.has(item.entryId)) {
      this.exhausted.add(item.entryId)
      console.warn('[dsh-mobile] incoming draft hydration exhausted; a fresh share is required:', item.name)
      const sessionId = item.targetSessionId ?? item.sessionId ?? this.createdSessions.get(item.entryId)
      const scope = sessionId === undefined ? undefined : this.runtime.sessionScope(sessionId)
      const text = item.origin === 'camera' ? '无法打开拍照时的会话。照片没有发出；请在目标会话中从临时工作区手动添加。'
        : '外部附件草稿多次载入失败，已停止自动重试；请重新使用系统打开方式分享文件。'
      if (scope !== undefined) {
        this.runtime.notify(scope, text)
      } else {
        // issue #1570：原先这里「没有 scope 就什么都不说」—— 判死之后用户看不到任何提示，
        // 文件就那么消失了。没有会话可挂时必须走全局的用户可见结果通道（与导出结果同一通道）。
        reportUserFacingResult({ ok: false, title: '分享进来的文件没能放进编辑框', detail: text })
      }
    }
    return true
  }

  /**
   * 「拿不到临时工作区路径」的可见回执（S3-21；同一 entryId 只提示一次）。
   *
   * 为什么会拿不到：壳侧的临时工作区尚未建立（首启/引擎重启中），或壳侧未装配该 bridge 方法。
   * 旧实现直接 return —— 用户的分享就此消失，既没有提示也没有下一步。
   * @param item - 被卡住的来件条目。
   */
  private notifyWorkspaceUnavailable(item: IncomingDraftItem): void {
    if (this.workspaceWarned.has(item.entryId)) return
    this.workspaceWarned.add(item.entryId)
    document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'workspace-unavailable')
    // 这条路径**没有会话可挂**（拿不到工作区 ⇒ 也就没有 sessionId），所以不能用会话级 notify
    // ——那正是「静默丢弃」的成因。改走全局的用户可见结果通道（与导出结果、原生动作失败同一通道）。
    reportUserFacingResult({
      ok: false,
      title: '分享进来的文件还没放进来',
      detail: '应用正在准备临时工作区（或壳侧连接未就绪），所以这次分享还没有落地。'
        + '请稍后重新分享一次，或改用应用内的附件按钮添加文件。',
    })
  }

  /**
   * 为一条来件新建空白会话（页面侧是唯一建会话的地方；见文件头注）。
   *
   * @returns 新会话 id；拿不到临时工作区或创建失败时 undefined（调用方直接 return，
   *   条目留在队列等下一轮，不静默丢件）。
   */
  private async createBlankSessionFor(item: IncomingDraftItem): Promise<string | undefined> {
    const cwd = window.androidBridge?.incomingWorkspacePath?.() ?? ''
    if (cwd === '') {
      // S3-21：拿不到临时工作区路径时旧实现**彻底静默丢弃**（连一次 console.warn 都在另一条
      // 分支上）——用户分享了一个文件、看到应用打开了、然后什么都没有，文件不见了。这里给
      // 一次性可见回执（同一 entryId 只提示一次，不随轮询刷屏），并说清下一步。
      this.notifyWorkspaceUnavailable(item)
      return undefined
    }
    try {
      document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'session-create-call')
      const sessionId = await this.runtime.createSession(cwd)
      this.createdSessions.set(item.entryId, sessionId)
      // A photo captured at the welcome screen may complete after another tab/share opened B.
      if (item.origin !== 'camera' || this.currentSessionId() === undefined) {
        try { this.runtime.openSession(sessionId) } catch { /* attachment handoff is Session-addressed */ }
      }
      document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'session-opened')
      return sessionId
    } catch (error) {
      console.warn('[dsh-mobile] incoming session creation deferred:', String(error))
      return undefined
    }
  }

  private async hydrate(item: IncomingDraftItem): Promise<void> {
    // A worker from another batch may have taken the last slot since the list was read.
    if (this.hydrating.size >= IncomingDraftConsumer.POLL_CONCURRENCY) return
    if (this.hydrating.has(item.entryId) || this.admittedEntries.has(item.entryId)) return
    // issue #1570：**不得**在这里无条件计一次失败。hydrate 有三条非失败出口
    //（session-refresh-deferred / scope-deferred / createSession 暂不可用），
    // 把它们算进失败预算正是「冷启动 20s 判死」的真因。计次下沉到下面的真实动作处。
    // 已判死的条目每拍只回报终态标记，不再发起任何真实动作（用户重新分享才会拿到新记录）。
    if (this.exhausted.has(item.entryId)) {
      document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'exhausted')
      return
    }
    this.hydrating.add(item.entryId)
    document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'hydrate:' + item.state)
    let release: (() => void) | undefined
    try {
      if (item.targetSessionId !== undefined) {
        try {
          release = await this.runtime.retainSession?.(item.targetSessionId)
        } catch {
          this.scopeDeferralExhausted(item)
          return
        }
      }
      const locallyCreated = this.createdSessions.get(item.entryId)
      // Ordinary camera and overlay now share a real native target. Old/unbound captures use a
      // separate blank draft: currentSessionId at polling time is not evidence of ownership.
      const targeted = item.targetSessionId !== undefined
      let sessionId = item.targetSessionId ?? item.sessionId ?? locallyCreated
      if (sessionId !== undefined) {
        document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'session-refresh')
        try {
          // Only a server-created legacy id needs catalog refresh. A Session returned by the
          // standard client creator is already local; refreshing it can stall behind an unrelated
          // list request before its attachment handoff.
          if (!targeted && item.sessionId !== undefined) await this.runtime.refreshSessions()
        } catch (error) {
          // issue #1412：刷新失败**不得**丢掉条目自带的 sessionId。
          //
          // 丢了就落进下面的「新建会话」分支：claim 用新 id 与服务端记录不符 → 非 ok →
          // 静默 return → 下一轮重试（上限 5 次）⇒ 一次分享最多产生 5 个空会话。
          //
          // 只有服务端明确拒绝（4xx，除 408/429）才判这个 id 已死；网络失败 / 超时 / 5xx
          // 保留原 id，交给下一轮 poll 重试——期间**不建新会话**。
          if (isTerminalRefreshFailure(error)) {
            sessionId = undefined
          } else {
            document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'session-refresh-deferred')
            return
          }
        }
        if (sessionId !== undefined) {
          // camera 来件已经在用户眼前那个会话里：**不得导航**。openSession 是可见导航，
          // 哪怕 id 相同也会把用户从当前视图甩走一次（拍照返回后画面跳走 = 缺陷本身）。
          if (!targeted && item.origin !== 'camera') {
            try { this.runtime.openSession(sessionId) } catch { /* navigation may lag an addressable Session */ }
          }
          document.documentElement.setAttribute(
            'data-dsh-incoming-draft-poll',
            targeted ? 'session-target-pinned' : 'session-opened',
          )
        }
      }
      if (sessionId === undefined) {
        // 建会话是**真实动作**：拿不到工作区或创建失败才算一次失败尝试（issue #1570）。
        const created = await this.createBlankSessionFor(item)
        if (created === undefined) {
          this.exhaustedFor(item)
          return
        }
        sessionId = created
      }
      // J1 admits through the same InputHub shell that owns the rendered composer. The Session
      // controller resolves before that UI scope can be bound on cold WebView startup, so retain
      // the queue record and wait through the bounded binding window rather than losing the draft.
      // issue #1413：**不原地自旋**。旧实现最多 100 × 100ms = 10s 卡在这一条上，而 poll 当时
      // 是串行的 ⇒ 队列里其余文件在这 10s 内一个都不处理。会话作用域在冷启动后很快绑定，
      // 条目留在队列里，下一轮 poll 再来即可。
      // A missing/deleted pinned target must never fall back to the displayed conversation.
      // Even a currently displayed camera Session can be retired by another batch
      // while its claim is outstanding. Retain the exact chosen Session before claiming.
      if (!targeted && item.origin === 'camera') {
        try { release = await this.runtime.retainSession?.(sessionId) }
        catch { this.scopeDeferralExhausted(item); return }
      }
      const scope = this.runtime.sessionScope(sessionId)
      if (scope === undefined) {
        document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'scope-deferred')
        this.scopeDeferralExhausted(item)
        return
      }
      let ticket = ''
      try {
        document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'claim')
        // Claim removes the durable record before replying with a process-local ticket. Do not
        // race away its late reply or issue a second claim merely because four seconds elapsed.
        const claimResponse = await this.fetchImpl('/api/android/file-incoming/claim', {
          method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ entryId: item.entryId, sessionId }),
        })
        const claim = claimResponse.ok ? claimOf(await claimResponse.json().catch(() => null)) : undefined
        document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'claim:' + String(claimResponse.status))
        // issue #1412：claim 失败这里**保持**既有的有界重试 + 提示一次（C10）。
        // 不能改成「立即终态」：finish() 需要 ticket，而 claim 失败时还没有 ticket，没有可终态的
        // 对象；而「反复重试」的**真实危害**是每次新建一个空会话 —— 那一条已由上面的
        // isTerminalRefreshFailure 分支堵掉（重试复用同一个 sessionId）。
        if (claim === undefined) {
          // claim 是真实动作：服务端拒绝/超时算一次失败尝试（有界重试，issue #1412 + C10）。
          this.exhaustedFor(item)
          return
        }
        ticket = claim.ticket as string
        // A slow same-ticket content read is not an explicit removal; retain its original attempt.
        const readContent = () => incomingDeadline(async signal => {
          const content = await this.fetchImpl('/api/android/file-incoming/content?ticket=' + encodeURIComponent(ticket), {
            credentials: 'same-origin', cache: 'no-store', signal,
          })
          if (!content.ok) throw new Error('incoming content HTTP ' + content.status)
          return content.blob()
        }, 15000)
        // Content reads are idempotent for the same live ticket.
        const blob = await readContent().catch(() => readContent())
        // The camera ledger predates mediaType. DSH categorizes drafts by File.type, not filename.
        // Check only the JPEG signature of shell camera captures; never reclassify external shares.
        let type = item.mediaType ?? 'application/octet-stream'
        if (item.origin === 'camera' && item.mediaType === undefined && typeof blob.arrayBuffer === 'function') {
          const prefix = new Uint8Array(await blob.slice(0, 3).arrayBuffer())
          if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) type = 'image/jpeg'
        }
        const file = new File([blob], claim.name as string, { type })
        const attached = this.runtime.attachGenericFile(sessionId, file)
        document.documentElement.setAttribute('data-dsh-incoming-draft-poll', 'attached:' + String(attached))
        this.admittedEntries.add(item.entryId)
        await this.finish(ticket, attached ? 'draft-ready' : 'removed')
        ticket = ''
        if (!attached) this.runtime.notify(scope, '外部附件草稿当前无法加入编辑框，请重新使用系统打开方式。')
      } catch {
        if (ticket !== '') await this.finish(ticket, 'removed')
        this.runtime.notify(scope, '外部附件草稿载入失败；文件没有自动发送，请重新使用系统打开方式。')
        this.exhaustedFor(item)
      }
    } finally {
      this.hydrating.delete(item.entryId)
      release?.()
    }
  }

  private async finish(ticket: string, outcome: 'draft-ready' | 'removed'): Promise<void> {
    // A transport may ignore AbortSignal. Release the UI deadline, but keep this ticket locked
    // until its actual POST settles; a late success must not enqueue a redundant confirmation.
    if (this.confirming.has(ticket)) return
    // Hydration and each retry batch remain bounded. Do not count detached, timed-out
    // confirmations against shared capacity: only this same ticket must wait for its own
    // transport to settle, otherwise four stuck requests starve unrelated live tickets.
    this.pendingAcks.delete(ticket)
    this.confirming.add(ticket)
    try {
      await incomingDeadline(async signal => {
        try {
          const response = await this.fetchImpl('/api/android/file-incoming/complete', {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, signal,
            body: JSON.stringify({ ticket, outcome }),
          })
          if (!response.ok && response.status !== 404 && response.status !== 410) this.pendingAcks.set(ticket, outcome)
        } catch {
          this.pendingAcks.set(ticket, outcome)
        } finally {
          this.confirming.delete(ticket)
        }
      })
    } catch { /* wait for the in-flight POST; do not replay it on a timer */ }
  }
}
