/**
 * Shared notification, task-done, and live-event bridge.
 *
 * These channels describe session events; they do not dispatch device control.
 * Writes stay batched at a 100 ms window with a synchronous flush path so a
 * reader that needs an immediate tail can call `flushPendingAppends()`.
 */
import { closeSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import {
  SessionNotifyState,
  formatDuration,
  reasoningSummary,
  reportOutcomeLabel,
  shouldPopupReport,
  todoProgress,
  turnEndKind,
  turnEndOk,
  visibleText,
} from './notify-projection.js'
import { controlTokenFrom } from './route-auth.js'

export interface AppendBatcher {
  push(line: string, final?: boolean): void
  flush(): void
  pending(): boolean
  dispose(): void
}

export const APPEND_BATCH_WINDOW_MS = 100
const APPEND_BATCH_MAX_BYTES = 64 * 1024
/** Rotation ceiling for `.notify.ndjson`; the shell reads by byte offset. */
export const NOTIFY_MAX = 512 * 1024
/** Rotation ceiling for `.live.ndjson`. */
export const LIVE_MAX = 512 * 1024

// One system write reports exactly how many bytes reached the file. A close
// error after that point must not cause the same bytes to be appended again.
function appendBytes(file: string, data: Buffer, warn?: (message: string) => void): number {
  const fd = openSync(file, 'a')
  try { return writeSync(fd, data) } finally {
    try { closeSync(fd) } catch { try { warn?.('Notification file close failed') } catch { /* already written */ } }
  }
}

export function createAppendBatcher(file: string, options: {
  windowMs?: number
  maxBytes?: number
  maxPendingBytes?: number
  warn?: (message: string) => void
  append?: (file: string, text: string) => void
  write?: (file: string, remaining: Buffer, continuing: boolean) => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
} = {}): AppendBatcher {
  const windowMs = options.windowMs ?? APPEND_BATCH_WINDOW_MS
  const maxBytes = Math.max(1, options.maxBytes ?? APPEND_BATCH_MAX_BYTES)
  const maxPending = Math.max(1, options.maxPendingBytes ?? NOTIFY_MAX)
  const write = options.write ?? ((target: string, data: Buffer) => appendBytes(target, data, options.warn))
  let partial: { data: Buffer, count: number, offset: number } | undefined
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms)
    // Exit hooks perform one final flush. A failing disk must not keep an otherwise idle engine alive.
    timer.unref()
    return timer
  })
  const clearTimer = options.clearTimer ?? ((handle: unknown) => { clearTimeout(handle as ReturnType<typeof setTimeout>) })
  const queue: Array<{ text: string, size: number, final: boolean }> = []
  let bytes = 0
  let timer: unknown = null
  let disposed = false
  let writing = false
  let failures = 0
  let dropped = 0
  const warn = (message: string): void => {
    try { options.warn?.(message) } catch { /* logging is never a second queue failure */ }
  }
  const noteDrop = (): void => {
    dropped++
    if (dropped === 1 || dropped % 128 === 0) warn('Notification backlog limit reached, dropped=' + dropped)
  }
  const stopTimer = (): void => {
    if (timer === null) return
    clearTimer(timer)
    timer = null
  }
  const ensureTimer = (): void => {
    if (timer !== null || disposed || !queue.length) return
    const delay = failures ? Math.min(30_000, 500 * 2 ** (failures - 1)) : windowMs
    timer = setTimer(() => { timer = null; flush() }, delay)
  }
  const flush = (): void => {
    if (writing) return
    stopTimer()
    writing = true
    try {
      // A failed batch stays at the head. Never join the full backlog on every new event.
      const available = queue.length
      for (let left = available; left > 0;) {
        let count = 1
        let size = queue[0].size
        while (count < left && size + queue[count].size <= maxBytes) size += queue[count++].size
        try {
          if (options.append) {
            options.append(file, queue.slice(0, count).map(row => row.text).join(''))
          } else {
            const batch = partial ?? { data: Buffer.from(queue.slice(0, count).map(row => row.text).join('')), count, offset: 0 }
            count = batch.count
            size = batch.data.length
            while (batch.offset < size) {
              const n = write(file, batch.data.subarray(batch.offset), batch.offset > 0)
              if (!Number.isInteger(n) || n <= 0 || n > size - batch.offset) throw Error('Invalid notification write count')
              batch.offset += n
              if (batch.offset < size) partial = batch
            }
            partial = undefined
          }
        } catch {
          failures = Math.min(7, failures + 1)
          if (failures === 1) warn('Notification write failed, retry scheduled. Pending bytes=' + bytes)
          break
        }
        failures = 0
        queue.splice(0, count)
        bytes -= size
        left -= count
      }
    } finally {
      writing = false
      ensureTimer()
    }
  }
  return {
    push(line, final = false) {
      if (disposed) return
      const text = line.endsWith('\n') ? line : line + '\n'
      const size = Buffer.byteLength(text)
      if (size > maxPending) { noteDrop(); return }
      while (queue.length >= 2048 || bytes + size > maxPending) {
        // Keep final reports ahead of progress. A reentrant writer must never evict its active batch.
        const protectedRows = partial?.count ?? 0
        const progress = queue.findIndex((row, i) => i >= protectedRows && !row.final)
        if (writing || protectedRows === queue.length || (progress === -1 && !final)) { noteDrop(); return }
        bytes -= queue.splice(progress === -1 ? protectedRows : progress, 1)[0].size
        noteDrop()
      }
      queue.push({ text, size, final })
      bytes += size
      if (!failures && !writing && bytes >= maxBytes) flush()
      else ensureTimer()
    },
    flush,
    pending: () => queue.length !== 0 && !disposed,
    dispose() { disposed = true; stopTimer(); if (!writing) { queue.length = 0; bytes = 0; partial = undefined } },
  }
}

const EXIT_FLUSHERS = new Set<() => void>()
let exitHooksInstalled = false

function installExitHooks(): void {
  if (exitHooksInstalled) return
  exitHooksInstalled = true
  const runAll = (): void => {
    for (const flush of [...EXIT_FLUSHERS]) {
      try { flush() } catch { /* exit path: best effort */ }
    }
  }
  try { process.on('exit', runAll) } catch { /* non-node host */ }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    try { process.on(signal, runAll) } catch { /* signal unavailable */ }
  }
}

export function flushPendingAppends(): void {
  for (const flush of [...EXIT_FLUSHERS]) {
    try { flush() } catch { /* best effort */ }
  }
}

export function createFileAppendix(file: string, options: Parameters<typeof createAppendBatcher>[1] = {}): AppendBatcher {
  const batcher = createAppendBatcher(file, options)
  installExitHooks()
  EXIT_FLUSHERS.add(batcher.flush)
  return {
    push: batcher.push,
    flush: batcher.flush,
    pending: batcher.pending,
    dispose() {
      batcher.dispose()
      EXIT_FLUSHERS.delete(batcher.flush)
    },
  }
}

export interface ShellAdbPrefs {
  allowSwitch: boolean
  paired: boolean
  connected?: boolean
  a11yEnabled?: boolean
  controlToken?: string
  fullAccess?: boolean
}

/** Parse the shared-prefs XML without inventing values for absent keys. */
export function parseAdbPrefsXml(xml: string): ShellAdbPrefs | null {
  const bool = (name: string): boolean | undefined => {
    const hit = new RegExp('<boolean\\s+name="' + name + '"\\s+value="(true|false)"\\s*\\/?>').exec(xml)
    return hit === null ? undefined : hit[1] === 'true'
  }
  const token = /<string\s+name="controlToken">([^<]*)<\/string>/.exec(xml)?.[1]
  const allow = bool('allowSwitch')
  const paired = bool('paired')
  const a11y = bool('a11yEnabled')
  const fullAccess = bool('fullAccess')
  if (allow === undefined && paired === undefined && a11y === undefined && token === undefined && fullAccess === undefined) return null
  return {
    allowSwitch: allow === true,
    paired: paired === true,
    ...(bool('connected') === undefined ? {} : { connected: bool('connected') }),
    ...(a11y === undefined ? {} : { a11yEnabled: a11y }),
    ...(token === undefined || token === '' ? {} : { controlToken: token }),
    ...(fullAccess === undefined ? {} : { fullAccess }),
  }
}

const SHELL_PREFS_DEFAULT = '/data/user/0/com.dsharnessmobile.shell/shared_prefs/dsh-adb.xml'

function shellPrefsPath(): string | null {
  const explicit = process.env.DSH_ADB_PREFS_PATH
  if (explicit) return explicit
  if (process.env.TERMUX__PREFIX && process.env.DSH_HOME) return SHELL_PREFS_DEFAULT
  return null
}

/** Live shell token used by Android-owned routes; absent means fail closed. */
export function shellControlToken(): string | undefined {
  let prefs: ShellAdbPrefs | undefined
  const path = shellPrefsPath()
  if (path) {
    try { prefs = parseAdbPrefsXml(readFileSync(path, 'utf8')) ?? undefined } catch { prefs = undefined }
  }
  return controlTokenFrom(process.env, prefs)
}

export interface SharedNotificationOptions {
  env?: NodeJS.ProcessEnv
  logger?: { warn?: (msg: string) => void }
}

export interface SharedNotificationBridge {
  flush(): void
  dispose(): void
}

function homeDir(env: NodeJS.ProcessEnv): string {
  return env.DSH_HOME ?? '/data/user/0/com.dsharnessmobile.shell/files/home/.dsh'
}

/** Register the session event projection used by the shell notification channels. */
export function installSharedNotifications(
  ctx: Context,
  options: SharedNotificationOptions = {},
): SharedNotificationBridge {
  const env = options.env ?? process.env
  const home = homeDir(env)
  // Capture the originating managed process once. Delayed flushes keep this identity.
  const launch = env.DSH_MOBILE_NOTIFY_LAUNCH
  const liveLaunch = launch && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(launch)
    ? launch : undefined
  const taskDoneFile = home + '/.task-done.ndjson'
  const notifyFile = home + '/.notify.ndjson'
  const liveFile = home + '/.live.ndjson'
  const warn = (message: string): void => options.logger?.warn?.(message)
  const taskMarkerBatch = createFileAppendix(taskDoneFile, { warn })
  const rotatingBatch = (file: string, limit: number): AppendBatcher => {
    let bytes = 0
    try { bytes = statSync(file).size } catch { /* first write */ }
    return createFileAppendix(file, {
      warn,
      write(target, data, continuing) {
        const incoming = data.length
        // Size checks belong to the batch that actually publishes. Failed rotation must keep the old file.
        if (!continuing && bytes && bytes + incoming > limit) {
          try { renameSync(target, target + '.1') } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
          bytes = 0
        }
        const n = appendBytes(target, data, warn)
        bytes += n
        return n
      },
    })
  }
  const notifyBatch = rotatingBatch(notifyFile, NOTIFY_MAX)
  const liveBatch = rotatingBatch(liveFile, LIVE_MAX)
  const notifyState = new SessionNotifyState()
  // turn/start can also open a cron, injected context, or goal continuation.
  // Do not promote these to user-initiated tasks. Bind the first real user input to its turn.
  const turns = new Map<string, { turn: number; liveId?: string }>()
  const appendTaskMarker = (sessionId: unknown, title: string | undefined, text: string): void => {
    try {
      taskMarkerBatch.push(JSON.stringify({ ts: new Date().toISOString(), sessionId: String(sessionId), title: title ?? '', text }), true)
    } catch { /* notification best effort */ }
  }
  const appendNotify = (entry: Record<string, unknown>): void => {
    notifyBatch.push(JSON.stringify({ ts: new Date().toISOString(), ...entry,
      liveLaunch: entry.liveId ? liveLaunch : undefined }), entry.kind === 'report')
  }
  const appendLive = (line: string, final = false): void => liveBatch.push(line, final)
  type LiveCall = { sessionId: string; callId: string; name: string; args: string; start: number }
  const liveCalls: LiveCall[] = []
  let nextAnonCall = 0
  const live = (session: unknown, ev: { type?: string; data?: Record<string, unknown> }): void => {
    const sessionId = String((session as { id?: unknown } | undefined)?.id ?? '')
    const t = Date.now()
    const kind = ev.type ?? ''
    if (kind === 'tool/call') {
      const data = ev.data as { name?: string; arguments?: string; callId?: string }
      const args = String(data.arguments ?? '').slice(0, 240)
      const name = String(data.name ?? '')
      const callId = data.callId ? String(data.callId) : 'anon-' + ++nextAnonCall
      liveCalls.push({ sessionId, callId, name, args, start: t })
      if (liveCalls.length > 256) liveCalls.shift()
      appendLive(JSON.stringify({ t, s: sessionId, k: 'tool_call', name, args, callId }))
      return
    }
    if (kind === 'tool/result') {
      const data = ev.data as { message?: { source?: { callId?: string }; content?: Array<Record<string, unknown>> } }
      const callId = data?.message?.source?.callId ? String(data.message.source.callId) : ''
      const index = liveCalls.findIndex((call) => call.sessionId === sessionId && (!callId || call.callId === callId))
      const call = index === -1 ? undefined : liveCalls.splice(index, 1)[0]
      const err = Array.isArray(data?.message?.content) && data.message.content.some((item) => item.isError === true)
      appendLive(JSON.stringify({
        t, s: sessionId, k: 'tool_result', name: call?.name ?? '', args: call?.args ?? '',
        dur: call ? t - call.start : undefined, err, callId: call?.callId ?? callId,
      }))
      return
    }
    if (kind === 'assistant/message') {
      const content = (ev.data as { message?: { content?: unknown } })?.message?.content
      const think = reasoningSummary(content)
      if (think !== '') appendLive(JSON.stringify({ t, s: sessionId, k: 'think', sum: think }))
      const text = visibleText(content)
      appendLive(JSON.stringify({ t, s: sessionId, k: 'text', sum: text.slice(0, 160) || '（空回复）' }))
      return
    }
    if (kind === 'turn/end') {
      const reason = (ev.data as { reason?: unknown })?.reason
      appendLive(JSON.stringify({ t, s: sessionId, k: 'turn_end', ok: turnEndOk(reason), kind: turnEndKind(reason) }), true)
      return
    }
    if (kind === 'session/title') {
      appendLive(JSON.stringify({ t, s: sessionId, k: 'title', title: String((ev.data as { title?: unknown })?.title ?? '').slice(0, 80) }))
    }
  }
  // The upstream event map is declared in a peer package whose published types
  // do not list `session/event`; the old bridge used the same runtime event name.
  const onEvent = (ctx as unknown as {
    on(name: string, handler: (session: unknown, event: unknown) => void): () => void
  }).on
  onEvent.call(ctx, 'session/event', (session: unknown, event: unknown) => {
    if (event === null || typeof event !== 'object') return
    const ev = event as { type?: string; data?: Record<string, unknown> }
    const type = ev.type ?? ''
    const sessionId = String((session as { id?: unknown } | undefined)?.id ?? '')
    const now = Date.now()
    try {
      switch (type) {
        case 'session/title': notifyState.setTitle(sessionId, ev.data?.title); break
        case 'turn/start': {
          const turn = ev.data?.turn
          if (sessionId && typeof turn === 'number' && Number.isSafeInteger(turn)) turns.set(sessionId, { turn })
          notifyState.startTurn(sessionId, turn, now)
          break
        }
        case 'user/message': {
          const state = turns.get(sessionId)
          const id = ev.data?.id
          if (state && !state.liveId && typeof id === 'string' && id.length > 0 &&
              (ev.data?.source as { kind?: unknown } | undefined)?.kind === 'user') {
            state.liveId = id
            appendNotify({ kind: 'task-start', sessionId, liveId: id, turn: state.turn })
          }
          break
        }
        case 'tool/call': notifyState.countToolCall(sessionId); break
        case 'assistant/message':
          {
            const content = (ev.data as { message?: { content?: unknown } })?.message?.content
            notifyState.setSummary(sessionId, visibleText(content))
          }
          break
        case 'deliverables/presented':
          notifyState.setPresented(sessionId, (ev.data as { files?: unknown } | undefined)?.files)
          break
        case 'todo/write': {
          const progress = todoProgress(ev.data?.todos)
          if (notifyState.acceptTodo(sessionId, progress, now)) {
            appendNotify({ kind: 'todo', liveId: turns.get(sessionId)?.liveId, done: progress.done, total: progress.total, current: progress.current, sessionId, title: notifyState.titleFor(sessionId) })
          }
          break
        }
        case 'turn/end': {
          const kind = turnEndKind(ev.data?.reason)
          if (kind === 'unknown') options.logger?.warn?.('turn/end reason.kind 未知（上游新增 kind？）：' + JSON.stringify(ev.data?.reason ?? null))
          const state = turns.get(sessionId)
          const liveId = state && state.turn === ev.data?.turn ? state.liveId : undefined
          if (state?.turn === ev.data?.turn) turns.delete(sessionId)
          const report = notifyState.endTurn({ sessionId, turn: ev.data?.turn, reason: ev.data?.reason, now })
          if (shouldPopupReport(report.outcome)) appendTaskMarker(report.sessionId, report.title, report.summary || '任务完成')
          appendNotify({
            kind: 'report', liveId, outcome: report.outcome, outcomeLabel: reportOutcomeLabel(report.outcome),
            sessionId: report.sessionId, title: report.title, summary: report.summary, body: report.body,
            durationMs: report.durationMs, durationLabel: formatDuration(report.durationMs),
            toolCount: report.toolCount, turn: report.turn, presentedFiles: report.presentedFiles,
            popup: shouldPopupReport(report.outcome),
          })
          break
        }
        default: break
      }
    } catch (failure) {
      options.logger?.warn?.('notify projection failed: ' + String((failure as Error).message))
    }
    try { live(session, ev) } catch { /* one event failed */ }
  })
  const cleanup = (): void => {
    for (const batch of [taskMarkerBatch, notifyBatch, liveBatch]) {
      try { batch.flush() } catch { /* best effort */ }
      try { batch.dispose() } catch { /* best effort */ }
    }
  }
  return { flush: flushPendingAppends, dispose: cleanup }
}
