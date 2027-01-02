/**
 * 会话身份标记（ST-15 页侧半边，F-UI-01）。
 *
 * 工具行的文件链接必须按**行所属会话**解析：上游自己的权威做法是
 * `ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd`
 * （dsh/packages/client/ui-chat/src/client/apply.ts:132-136）。注入层（host-web-compat）
 * 在页面里拿不到客户端会话快照，因此由本模块把**当前会话 id** 发布到 DOM：
 * `<html data-dsh-session-id="...">`，供注入层随点击请求带给引擎端点。
 *
 * 真源 = 客户端会话快照（单一权威）；无会话时移除属性（注入层据此走"无会话"分支，
 * 而不是猜一个会话）。卸载时移除属性，避免残留旧会话身份。
 */
export interface SessionListSnapshot {
  current?: unknown
  byId?: Readonly<Record<string, { id: string; retainedBy?: { mainView?: number } }>>
}
export interface SessionListLike {
  getSnapshot?(): SessionListSnapshot | undefined
  subscribe?(listener: () => void): (() => void) | undefined
}
export interface SessionsFace {
  list?: SessionListLike
}

/** 发布当前会话 id 的 DOM 属性名（注入层与 e2e 断言共用）。 */
export const SESSION_ID_ATTRIBUTE = 'data-dsh-session-id'
export const VISIBLE_REPORT_EVENT = '[dsh-visible-session-changed]'

declare global {
  interface Window { __dshVisibleReportSession?: () => string | null }
}

export class SessionMarker {
  private unsubscribe: (() => void) | undefined
  private attached = false

  // Settings keeps the underlying conversation mounted. Check its current DOM as well
  // as the legacy form marker so opening it cannot race the MutationObserver update.
  private readonly visibleReportSession = (): string | null => {
    const root = document.documentElement
    if (!this.attached || document.visibilityState !== 'visible' || root.hasAttribute('data-dsh-settings-open') ||
        document.querySelector('[role="dialog"][aria-modal="true"][data-shortcut-modal="settings"]') !== null) return null
    return root.getAttribute(SESSION_ID_ATTRIBUTE)
  }

  constructor(private readonly sessions: SessionsFace | undefined) {}

  /** 开始跟踪当前会话（幂等）。 */
  attach(): void {
    if (this.attached) return
    this.attached = true
    if (typeof window !== 'undefined') window.__dshVisibleReportSession = this.visibleReportSession
    this.sync()
    try {
      this.unsubscribe = this.sessions?.list?.subscribe?.(() => { this.sync() })
    } catch {
      this.unsubscribe = undefined // 快照实现不支持订阅：只保留挂载时的一次发布
    }
  }

  /** 停止跟踪并移除标记。 */
  detach(): void {
    try {
      this.unsubscribe?.()
    } catch {
      /* dispose already gone: nothing to release */
    }
    this.unsubscribe = undefined
    this.attached = false
    if (typeof window !== 'undefined' && window.__dshVisibleReportSession === this.visibleReportSession) {
      delete window.__dshVisibleReportSession
    }
    try {
      document.documentElement.removeAttribute(SESSION_ID_ATTRIBUTE)
    } catch {
      /* no document (non-browser host): nothing to clean */
    }
  }

  /** 同步一次：当前会话 id → 属性；无会话则移除。 */
  sync(): void {
    try {
      const snapshot = this.sessions?.list?.getSnapshot?.()
      // 0.2.2 moved selection out of list.current. Use the same mainView
      // retention fact as the upstream workspace, never a right-panel session.
      const current = snapshot?.current
        ?? Object.values(snapshot?.byId ?? {}).find(session => (session.retainedBy?.mainView ?? 0) > 0)?.id
      const root = document.documentElement
      const next = current == null || String(current) === '' ? null : String(current)
      if (root.getAttribute(SESSION_ID_ATTRIBUTE) === next) return
      if (next === null) root.removeAttribute(SESSION_ID_ATTRIBUTE)
      else root.setAttribute(SESSION_ID_ATTRIBUTE, next)
      // Invalidate only; Android re-reads the current trusted top frame. Never log a session ID.
      console.debug(VISIBLE_REPORT_EVENT)
    } catch {
      /* 快照不可读：保持现状（不把标记清成错误值） */
    }
  }
}
