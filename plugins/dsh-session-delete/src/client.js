/**
 * Client half: a "Delete conversation" item in the session row menu.
 *
 * The dialog names the full deletion scope before POST /api/session-delete.
 * An older pending single-session request cannot authorize descendants.
 * Use an in-page dialog because the Android shell auto-approves window.confirm.
 */
;(function () {
  try {
    window.__ModuleLoader__.load({
      id: '@dsh-android/dsh-session-delete',
      factory: function (require) {
        var module = { exports: {} }
        var exports = module.exports
        Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

        var react = require('react')
        var primitives = require('@deepseek-ai/dsh-client-ui-primitives')
        var h = react.createElement

        var NS = 'session-delete'
        /** Same tag as the host half so device logs can be grepped by one string. */
        var TAG = '[dsh-session-delete]'
        /** 构建戳：build.mjs 用源码哈希替换；与宿主 /api/session-delete-version 比对。 */
        var BUILD_STAMP = '__BUILD_STAMP__'
        /**
         * Session currently rendered on screen.
         *
         * `[data-conversation-session]` is the conversation body's own id (present for
         * the main view and for panels); the `<html data-dsh-session-id>` marker is the
         * shell's hint and is only a fallback.
         * @returns {string|null} mounted session id.
         */
        function mountedSessionId() {
          var body = document.querySelector('[data-conversation-session]')
          if (body !== null) {
            var fromBody = body.getAttribute('data-conversation-session')
            if (fromBody !== null && fromBody !== '') return fromBody
          }
          return document.documentElement.getAttribute('data-dsh-session-id')
        }

        /**
         * Per-attempt timeout. A local delete answers in ~20ms; anything slower than
         * this is a dead keep-alive socket left over from an engine restart, and
         * aborting it makes the browser drop that socket. 2s keeps the dialog honest
         * without making the user wait for the OS TCP timeout.
         */
        var REQUEST_TIMEOUT_MS = 2000
        /** Attempts per click: first try plus two fresh-connection retries. */
        var MAX_ATTEMPTS = 3

        /**
         * POST the delete request with a hard timeout.
         *
         * The WebView can hold a keep-alive connection to an engine process that
         * just restarted; the request then never reaches the new process and the
         * dialog would sit on「正在删除…」forever (measured: zero route hits in
         * engine.log while curl answered in 13 ms).
         * @param {string} sessionId - session to delete.
         * @returns {Promise<{ok: boolean, status: number, json: () => Promise<object>}>} XHR result.
         */
        function postDelete(sessionId, action) {
          // 用 XHR 而不是 fetch：XHR 的 timeout 由浏览器网络栈保证触发，fetch 的
          // AbortSignal 在部分 WebView 上对已入队/半开连接不生效（现场：弹窗无限转）。
          return new Promise(function (resolve, reject) {
            var xhr = new XMLHttpRequest()
            xhr.open('POST', '/api/session-delete', true)
            xhr.setRequestHeader('content-type', 'application/json')
            // issue #912：action 缺省即 delete（服务端同样缺省），隔离显式传 'quarantine'。
            xhr.timeout = REQUEST_TIMEOUT_MS
            xhr.onload = function () {
              resolve({
                ok: xhr.status >= 200 && xhr.status < 300,
                status: xhr.status,
                json: function () {
                  try {
                    return Promise.resolve(JSON.parse(xhr.responseText || '{}'))
                  } catch (_) {
                    return Promise.resolve({})
                  }
                },
              })
            }
            xhr.onerror = function () {
              var error = new Error('network error')
              error.name = 'NetworkError'
              reject(error)
            }
            xhr.ontimeout = function () {
              var error = new Error('request timed out after ' + REQUEST_TIMEOUT_MS + 'ms')
              error.name = 'TimeoutError'
              reject(error)
            }
            xhr.onabort = function () {
              var error = new Error('request aborted')
              error.name = 'AbortError'
              reject(error)
            }
            xhr.send(JSON.stringify(action === undefined ? { sessionId: sessionId, scope: 'conversation-tree' } : { sessionId: sessionId, action: action }))
          })
        }

        /**
         * #510：续做失败的可见反馈。apply 作用域拿不到确认框的 props.t，用本文件
         * 自己的 zh/en 词典按页面语言取词（与 ctx.locale.register 同一份源）。
         */
        function resumeText(code, fallback) {
          var english = (navigator.language || 'zh').toLowerCase().indexOf('zh') !== 0
          var dict = english ? en : zh
          var key = code === 'delete-conflict' ? 'error.conflict'
            : code === 'writer-busy' ? 'error.writerBusy'
            : code === 'release-timeout' ? 'error.releaseTimeout'
            : code === 'registry-delete-failed' ? 'error.registry'
            : code === 'session-active' ? 'error.active'
            : code === 'activity-unknown' ? 'error.unknown'
              : code === 'unload-failed' ? 'error.unload'
                : code === 'not-found' ? 'error.gone'
                  // #1587：续做时上一次删除没清完文件 —— 可不是「已删除」。
                  : code === 'deletion-incomplete' ? 'error.incomplete'
                    : null
          return (key !== null ? dict[key] : '') || (dict['error'].replace('{message}', fallback))
        }

        /** 固定 toast（黑底白字 5s 自消；form 与上游错误条一致，无 window.alert——壳会自动放行 alert）。 */
        function showResumeNotice(message) {
          try {
            var id = 'dsh-session-delete-resume-notice'
            var el = document.getElementById(id)
            if (!el) {
              el = document.createElement('div')
              el.id = id
              el.setAttribute('role', 'alert')
              el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:16px;z-index:2147483000;padding:10px 12px;border-radius:8px;background:rgba(20,20,20,.92);color:#fff;font-size:13px;line-height:1.4;box-shadow:0 4px 16px rgba(0,0,0,.3)'
              document.body.appendChild(el)
            }
            el.textContent = message
            setTimeout(function () { try { el.remove() } catch (e) {} }, 5000)
          } catch (e) { /* 反馈失败不影响已完成的放弃待办 */ }
        }

        /**
         * Report the post-delete navigation decision to the host log.
         * @param {object} payload - decision details.
         */
        function reportTrace(payload) {
          try {
            var init = {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            }
            // 诊断请求也带超时：一条挂死的 trace 会占住浏览器连接池的槽位，
            // 反而拖慢真正的删除请求。
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
              init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            }
            fetch('/api/session-delete-trace', init).catch(function () {})
          } catch (_) {
            /* diagnostics only */
          }
        }

        /**
         * 把服务端错误码翻成界面文案；未知码原样显示。
         * @param {Function} t - locale-bound translator.
         * @param {string|undefined} code - server error code.
         * @param {string} fallback - server message.
         * @returns {string} user-facing text.
         */
        function errorText(t, code, fallback) {
          var key = code === 'delete-conflict' ? 'error.conflict'
            : code === 'writer-busy' ? 'error.writerBusy'
            : code === 'release-timeout' ? 'error.releaseTimeout'
            : code === 'registry-delete-failed' ? 'error.registry'
            : code === 'session-active' ? 'error.active'
            : code === 'activity-unknown' ? 'error.unknown'
              : code === 'unload-failed' ? 'error.unload'
                : code === 'not-found' ? 'error.gone'
                  // #1587：上一次删除没清完文件（进程被杀 / rm 失败）。这不是「已删除」，
                  // 也不能说成「不存在」；用户再点一次删除就能收尾。
                  : code === 'deletion-incomplete' ? 'error.incomplete'
                    : null
          if (key === null) return fallback
          return typeof t === 'function' ? t(key) : fallback
        }

        /**
         * issue #983：把 `already-quarantined` 转成**非成功**提示。
         *
         * 这条路径原先被塞进成功横幅：宿主不带 paths ⇒ 这里读不到路径 ⇒ path 为空串 ⇒
         * setDone('')（不是 null）⇒ 渲染成「已隔离到：（文件仍在，可恢复）」的空路径**成功**横幅。
         * 三种情况都不允许出现空路径：
         * - 服务端给了 paths（新宿主）→ 用 error.alreadyQuarantined 带最后一份路径；
         * - 服务端没给（老宿主）→ 用不带 {path} 的降级文案；
         * - 拿到的 paths 里全是空串 → 同样走降级文案。
         * @param {Function} t - locale-bound translator.
         * @param {Error & {code?: string, paths?: string[]}} reason - 失败原因。
         * @returns {{ kind: 'already-quarantined', code: string, message: string, path: string }}
         */
        function alreadyQuarantinedNotice(t, reason) {
          var paths = reason && Array.isArray(reason.paths) ? reason.paths : []
          var usable = paths.filter(function (entry) { return typeof entry === 'string' && entry !== '' })
          var path = usable.length > 0 ? usable[usable.length - 1] : ''
          return {
            kind: 'already-quarantined',
            code: 'already-quarantined',
            path: path,
            message: path === ''
              ? t('error.alreadyQuarantinedNoPath')
              : t('error.alreadyQuarantined', { path: path }),
          }
        }

        /**
         * Client-side trace (browser console; visible over CDP).
         * @param {'info'|'warn'|'error'} level - severity.
         * @param {string} message - step description.
         * @param {object} [extra] - structured fields.
         */
        function trace(level, message, extra) {
          var line = TAG + ' ' + message
          if (level === 'error') console.error(line, extra === undefined ? '' : extra)
          else if (level === 'warn') console.warn(line, extra === undefined ? '' : extra)
          else console.info(line, extra === undefined ? '' : extra)
        }
        var zh = {
          'menu.delete': '删除对话',
          'confirm.title': '删除对话',
          'confirm.desc': '将永久删除「{title}」及其子代理和分支对话。相关任务会停止，删除后无法恢复。',
          'cancel': '取消',
          'delete': '删除',
          'deleting': '正在删除…',
          'error': '删除失败：{message}',
          'error.conflict': '工作区无法删除这条对话。请刷新后确认对话归属和占用状态。',
          'error.writerBusy': '这条对话或其子对话的写入锁仍被占用。请等写入结束后重试。',
          'error.releaseTimeout': '等待对话或子任务停止超时。请稍后刷新再试。',
          'error.registry': '工作区未能完成删除。部分对话可能已移除，请刷新后核对。',
          'error.active': '这条对话正在运行，请先停止再删除。',
          'error.unknown': '无法确认这条对话是否空闲，已拒绝删除。',
          'error.unload': '无法从内存卸载这条对话，未删除任何文件。请稍后重试。',
          'error.gone': '这条对话已经不在了。',
          'error.incomplete': '上一次删除没清完文件，数据仍在磁盘上。再点一次「删除」即可收尾。',
          'close': '关闭',
          // issue #912：隔离不是删除 —— 文案必须让人一眼看出文件还在。
          'menu.quarantine': '隔离（不删除，可恢复）',
          'confirm.quarantineTitle': '隔离这条对话',
          'confirm.quarantineDesc': '「{title}」会移到同目录的 .corrupt/ 下：它从列表里消失，但文件仍在、随时可恢复。',
          'quarantining': '正在隔离…',
          'quarantine.ok': '已隔离到：{path}（文件仍在，可恢复）',
          'error.alreadyQuarantined': '这条对话已经隔离过了，文件仍在：{path}',
          // issue #983：老宿主不回 paths 时的降级文案——**不带** {path}，绝不渲染空路径。
          'error.alreadyQuarantinedNoPath': '这条对话已经隔离过了，文件仍在（位置在该会话目录的 .corrupt/ 下）。',
        }
        var en = {
          'menu.delete': 'Delete conversation',
          'confirm.title': 'Delete conversation',
          'confirm.desc': 'Permanently delete "{title}" and its subagent and side conversations? Related tasks will stop. This cannot be undone.',
          'cancel': 'Cancel',
          'delete': 'Delete',
          'deleting': 'Deleting…',
          'error': 'Delete failed: {message}',
          'error.conflict': 'The workspace cannot delete this conversation. Refresh and check ownership and active tasks.',
          'error.writerBusy': 'This conversation or a child conversation is still locked for writing. Try again when writing finishes.',
          'error.releaseTimeout': 'Timed out waiting for the conversation or its tasks to stop. Refresh and try again later.'
          'error.registry': 'Deletion was incomplete. Refresh to see which conversations remain.',
          'error.active': 'This conversation is running. Stop it before deleting.',
          'error.unknown': 'Could not confirm the conversation is idle, so it was not deleted.',
          'error.unload': 'Could not unload this conversation from memory, so nothing was deleted. Try again later.',
          'error.gone': 'This conversation no longer exists.',
          'error.incomplete': 'The previous deletion stopped before removing the files; the data is still on disk. Delete again to finish.',
          'close': 'Close',
          'menu.quarantine': 'Quarantine (keeps files, restorable)',
          'confirm.quarantineTitle': 'Quarantine this conversation',
          'confirm.quarantineDesc': '"{title}" moves into .corrupt/ next to it: it leaves the list, but the files stay and can be restored.',
          'quarantining': 'Quarantining…',
          'quarantine.ok': 'Quarantined to: {path} (files kept, restorable)',
          'error.alreadyQuarantined': 'This conversation is already quarantined; the files are kept at: {path}',
          'error.alreadyQuarantinedNoPath': 'This conversation is already quarantined; the files are kept under .corrupt/ next to it.',
        }

        var cancelStyle = {
          minHeight: '34px',
          padding: '0 14px',
          borderRadius: 'var(--dsw-radius-md)',
          border: '1px solid var(--dsw-alias-border-l3)',
          background: 'transparent',
          color: 'var(--dsw-alias-label-primary)',
          font: 'inherit',
          fontSize: '13px',
          cursor: 'pointer',
        }
        var deleteStyle = {
          minHeight: '34px',
          padding: '0 14px',
          borderRadius: 'var(--dsw-radius-md)',
          border: '1px solid transparent',
          background: 'var(--dsw-alias-state-error-primary)',
          color: 'var(--dsw-alias-label-primary-foreground)',
          font: 'inherit',
          fontSize: '13px',
          cursor: 'pointer',
        }

        /** 待办删除：请求卡死时先重载页面，重载后自动续做（幂等）。 */
        var PENDING_KEY = 'dsh.session-delete.pending'
        /** 客户端步骤留痕（localStorage，断网也能读；诊断用）。 */
        var TRACE_KEY = 'dsh.session-delete.trace'
        /**
         * 请求看门狗：超过这个时间还没结果就重载页面重建连接。
         *
         * issue #1618：它必须**覆盖完整个重试阶梯**再加余量，而不是短于它。
         * 旧值 4s 短于 MAX_ATTEMPTS * REQUEST_TIMEOUT_MS = 6s，于是「一次 2.5s 的正常删除」
         * 会先超时、再在第 2 次重试途中被整页刷新 —— 用户丢掉滚动位置与输入框草稿，
         * 600ms 后 resume 路径又补发第三次。判据（行为）：阶梯跑完（含各次超时）之前不得 reload。
         */
        var WATCHDOG_MS = MAX_ATTEMPTS * REQUEST_TIMEOUT_MS + 4000

        /**
         * 本地留痕：不依赖网络，写入 WebView 的 localStorage（可被现场取证）。
         * @param {string} step - 步骤名。
         * @param {object} [extra] - 附加字段。
         */
        function localTrace(step, extra) {
          try {
            var raw = window.localStorage.getItem(TRACE_KEY)
            var list = raw === null ? [] : JSON.parse(raw)
            if (!Array.isArray(list)) list = []
            list.push({ at: Date.now(), step: step, extra: extra === undefined ? null : extra })
            window.localStorage.setItem(TRACE_KEY, JSON.stringify(list.slice(-60)))
          } catch (_) {
            /* 诊断用，失败不影响功能 */
          }
        }

        /**
         * Resource Timing for our own API calls.
         *
         * Answers the question the server log cannot: was the request ever
         * *initiated* by the page? A pending entry has a growing duration; a
         * missing entry means fetch never left the renderer.
         * @returns {Array<object>} timing rows.
         */
        function apiResourceTiming() {
          try {
            return performance.getEntriesByType('resource')
              .filter(function (entry) { return entry.name.indexOf('/api/session-delete') !== -1 })
              .map(function (entry) {
                return {
                  path: entry.name.slice(entry.name.indexOf('/api/')),
                  startMs: Math.round(entry.startTime),
                  durationMs: Math.round(entry.duration),
                  transferSize: entry.transferSize,
                  initiator: entry.initiatorType,
                }
              })
          } catch (_) {
            return []
          }
        }

        /** @param {string} sessionId - 待办会话。 */
        function savePending(sessionId) {
          try {
            window.localStorage.setItem(PENDING_KEY, JSON.stringify({ sessionId: sessionId, at: Date.now(), scope: 'conversation-tree' }))
          } catch (_) { /* ignore */ }
        }

        /** @returns {{sessionId: string, at: number}|null} 120 秒内的待办删除。 */
        function readPending() {
          try {
            var raw = window.localStorage.getItem(PENDING_KEY)
            if (raw === null) return null
            var value = JSON.parse(raw)
            if (value === null || typeof value !== 'object' || typeof value.sessionId !== 'string') return null
            if (value.scope !== 'conversation-tree' || !Number.isFinite(value.at) || value.at > Date.now() || Date.now() - value.at > 120000) {
              window.localStorage.removeItem(PENDING_KEY)
              return null
            }
            return value
          } catch (_) {
            return null
          }
        }

        function clearPending() {
          try { window.localStorage.removeItem(PENDING_KEY) } catch (_) { /* ignore */ }
        }
        /**
         * Pending deletion shared by the menu item and the overlay dialog.
         *
         * The menu item cannot own the dialog: selecting an item closes the menu,
         * which unmounts the item — a dialog rendered there would never appear.
         * The item only records the target; `shell.overlay` renders the confirm.
         */
        var pending = null
        var listeners = new Set()
        function setPending(next) {
          pending = next
          listeners.forEach(function (listener) { listener() })
        }
        function subscribe(listener) {
          listeners.add(listener)
          return function () { listeners.delete(listener) }
        }
        function usePending() {
          return react.useSyncExternalStore(subscribe, function () { return pending })
        }

        /**
         * One delete attempt; retries on a timeout with a fresh connection.
         * @param {number} n - zero-based attempt index.
         * @returns {Promise<object>} server payload.
         */
        function attemptDelete(sessionId, n) {
          localTrace('attempt', { sessionId: sessionId, attempt: n })
          return postDelete(sessionId)
            .then(function (res) {
              return res.json().catch(function () { return {} }).then(function (data) {
                if (!res.ok || data.ok !== true) {
                  // 404 只有带着本路由的 error 码才算「已经删掉」；否则可能是宿主插件
                  // 没加载（路由不存在），不能把「没删」当成成功。
                  if (res.status === 404 && data.error === 'not-found') {
                    trace('warn', 'session already gone; treating as deleted', { sessionId: sessionId })
                    return { ok: true, sessionId: sessionId, alreadyGone: true }
                  }
                  var failure = new Error(data.message || data.error || ('HTTP ' + res.status))
                  failure.code = typeof data.error === 'string' ? data.error : 'http-' + res.status
                  throw failure
                }
                return data
              })
            })
            .catch(function (reason) {
              var retryable = reason && (reason.name === 'TimeoutError' || reason.name === 'AbortError' || reason.name === 'NetworkError')
              if (retryable && n + 1 < MAX_ATTEMPTS) {
                localTrace('attempt-timeout', { sessionId: sessionId, attempt: n })
                trace('warn', 'delete attempt timed out; retrying on a fresh connection', {
                  sessionId: sessionId,
                  attempt: n + 1,
                })
                reportTrace({ event: 'delete-retry', sessionId: sessionId, attempt: n + 1 })
                return attemptDelete(sessionId, n + 1)
              }
              throw reason
            })
        }

        /**
         * 把一条会话从界面上拿掉（删除与隔离共用）。
         *
         * issue #1000：隔离分支原先**没有**这段 —— 隔离成功后侧栏那一行留在原地，
         * 点开仍是读不出历史的坏会话。两份逻辑必须共用一份实现（复制第二份 = 两份判据
         * 迟早漂移，且再没人能确认「两条路径行为一致」）。
         *
         * 判据：
         * - 挂载中的会话（屏幕正显示它）→ 主视图已无内容可显示，直接重载；
         * - 未挂载 → 引擎不一定会派发 api-session/removed（只有 session/disposed 才发），
         *   侧栏行会留在原地；延迟复查 DOM，仍在就重载（幂等、无副作用）。
         *
         * @param {string} sessionId - 从界面移除的会话。
         * @param {object} extra - 追加进决策留痕的字段（删除专有语义留在调用方）。
         * @param {string} [extra.reason] - 'delete' / 'quarantine'，用于现场取证区分来源。
         * @param {boolean} [extra.alreadyGone] - 删除专有：服务端 404 视为已删。
         * @returns {void}
         */
        function removeSessionRowFromUi(sessionId, extra) {
          var mounted = mountedSessionId()
          var report = {
            sessionId: sessionId,
            reason: extra !== undefined && extra.reason !== undefined ? extra.reason : 'unknown',
            mountedBefore: mounted,
            url: window.location.href,
          }
          // 删除专有的语义字段，隔离不传 ⇒ 不会出现在它的留痕里。
          if (extra !== undefined && extra.alreadyGone !== undefined) report.alreadyGone = extra.alreadyGone === true
          if (mounted === sessionId) {
            report.decision = 'reload-because-mounted'
            reportTrace(report)
            window.location.reload()
            return
          }
          // 给引擎的 api-session/removed 一点时间把行移除；仍在就重载。
          setTimeout(function () {
            var row = document.querySelector('[data-row-key="session:' + sessionId + '"]')
            report.rowStillPresent = row !== null
            report.decision = row === null ? 'row-removed-by-engine' : 'reload-because-row-remains'
            reportTrace(report)
            if (row !== null) window.location.reload()
          }, 400)
        }

        /**
         * Post-delete bookkeeping: hide the row, then leave the deleted conversation.
         * @param {object} data - server payload.
         */
        function afterDeleted(sessionId, data) {
          removeSessionRowFromUi(sessionId, {
            reason: 'delete',
            alreadyGone: data !== undefined && data.alreadyGone === true,
          })
        }

        /**
         * Run the delete for one session and finish the UI transition.
         * @param {string} sessionId - target session.
         * @returns {Promise<void>} resolves after the post-delete transition started.
         */
        /**
         * issue #912：发起隔离。**不复用** [runDelete] 的重试与续做逻辑：
         * 删除有「404 视为已删」的幂等语义，隔离没有 —— 隔离的 409 `already-quarantined` 必须原样回给用户。
         * @param {string} sessionId - 会话 id。
         * @returns {Promise<object>} 服务端响应体（含 quarantinedTo）。
         */
        function runQuarantine(sessionId) {
          return postDelete(sessionId, 'quarantine').then(function (res) {
            return res.json().then(function (body) {
              if (!res.ok || body.ok === false) {
                var error = new Error(body.message || ('HTTP ' + res.status))
                error.code = body.error
                error.paths = body.paths
                throw error
              }
              return body
            })
          })
        }

        function runDelete(sessionId) {
          return attemptDelete(sessionId, 0).then(function (data) {
            localTrace('deleted', { sessionId: sessionId, alreadyGone: data.alreadyGone === true })
            clearPending()
            try {
              afterDeleted(sessionId, data)
            } catch (error) {
              localTrace('after-failed', { sessionId: sessionId, message: String(error && error.message ? error.message : error) })
            }
            return data
          })
        }

        /**
         * Menu item: opens the confirmation for this session.
         * @param {object} props - slot props (`sessionId`, `displayTitle`, `useMenuOpenState`, `t`).
         * @returns {object} React element.
         */
        function DeleteSessionMenuItem(props) {
          var setMenuOpen = props.useMenuOpenState()[1]
          var t = props.t
          return h(primitives.MenuItemButton, {
            danger: true,
            icon: h(primitives.IconTrashOutlineRegular, { size: 14 }),
            onSelect: function () {
              trace('info', 'menu item selected', { sessionId: props.sessionId })
              localTrace('menu-selected', { sessionId: props.sessionId })
              setMenuOpen(false)
              setPending({ sessionId: props.sessionId, title: props.displayTitle || props.sessionId })
            },
          }, t('menu.delete'))
        }

        /**
         * issue #912：隔离入口。文案刻意不含「删除」二字（除了「不删除」这句说明）——
         * 用户看到 `删除` 会以为历史没了，实际文件仍在。
         * @param {object} props - slot props（同 [DeleteSessionMenuItem]）。
         * @returns {object} React element.
         */
        function QuarantineSessionMenuItem(props) {
          var setMenuOpen = props.useMenuOpenState()[1]
          var t = props.t
          return h(primitives.MenuItemButton, {
            onSelect: function () {
              trace('info', 'quarantine item selected', { sessionId: props.sessionId })
              localTrace('quarantine-selected', { sessionId: props.sessionId })
              setMenuOpen(false)
              setPending({
                sessionId: props.sessionId,
                title: props.displayTitle || props.sessionId,
                kind: 'quarantine',
              })
            },
          }, t('menu.quarantine'))
        }

        /**
         * Overlay dialog: confirms and performs the deletion.
         * @param {object} props - slot props (`t`).
         * @returns {object|null} React element or null while idle.
         */
        function DeleteConfirmDialog(props) {
          var target = usePending()
          if (target === null) return null
          // key 换成会话 id：换一条对话时组件重新挂载，busy/error 不会从上一次
          // 删除残留过来（否则删完 A 再点 B，会直接看到 A 的错误）。
          return h(ConfirmSessionDelete, { key: target.sessionId, target: target, t: props.t })
        }

        /**
         * One session's confirmation dialog; remounted per session id.
         * @param {object} props - `target` (session + title) and `t`.
         * @returns {object} React element.
         */
        function ConfirmSessionDelete(props) {
          var t = props.t
          var target = props.target
          var busyPair = react.useState(false)
          var busy = busyPair[0]
          var setBusy = busyPair[1]
          var errorPair = react.useState(null)
          var error = errorPair[0]
          var setError = errorPair[1]
          // issue #912：隔离成功后要把**绝对路径**显示成可复制文本（用户要能自行备份/提 issue）。
          var donePair = react.useState(null)
          var done = donePair[0]
          var setDone = donePair[1]
          // issue #983：`already-quarantined` 是**非成功**结果，走这条独立的展示槽，
          // 绝不复用 done（done 存在即代表成功横幅 quarantine.ok）。
          var noticePair = react.useState(null)
          var notice = noticePair[0]
          var setNotice = noticePair[1]
          // issue #1000：这次弹窗里**有没有真的隔离成功过**。行清理由这个闩驱动，
          // 而不是由 done —— done 是「本次尝试的展示内容」，用户再点一次确认就会变；
          // 用不随展示状态回退的闩，才能保证「成功过 ⇒ 关窗一定把行拿掉」。
          var succeededPair = react.useState(false)
          var succeeded = succeededPair[0]
          var setSucceeded = succeededPair[1]
          var quarantine = target.kind === 'quarantine'

          /**
           * 关闭弹窗。
           *
           * issue #1000：隔离成功后的**行清理放在这里**，不放在成功回调里。
           * 理由：成功回包里带的是可复制的隔离件绝对路径，用户要读它、抄它、贴进 issue；
           * 而清理动作一旦判定需要重载（挂载中的会话，或侧栏行仍在），页面会立刻刷新——
           * 刚刚显示的路径就没了。所以隔离走「读完再关，关掉才切界面」的时序；
           * 删除分支不显示路径，所以在成功回调里直接清理（两条路径共用同一个清理实现）。
           */
          function close() {
            if (busy) return
            setError(null)
            setNotice(null)
            setPending(null)
            // 只有这次隔离**真的成功了**才把行拿掉（已隔离过 = 非成功，不触发）。
            if (succeeded) removeSessionRowFromUi(target.sessionId, { reason: 'quarantine' })
          }

          function confirmDelete() {
            var sessionId = target.sessionId
            trace('info', 'confirm accepted, sending request', { sessionId: sessionId })
            localTrace('confirm', {
              sessionId: sessionId,
              visibility: document.visibilityState,
              online: navigator.onLine,
              resourcesBefore: apiResourceTiming().length,
            })
            setBusy(true)
            setError(null)
            setNotice(null)
            // 每次尝试都要重置展示内容：失败之后再成功，不能还挂着上一次的旧路径。
            setDone(null)
            if (quarantine) {
              // 隔离不写待办、不挂看门狗、不重载页面：它不会留下「半完成」的文件状态，
              // 也不需要跨重载续做（服务端要么搬走了要么没动）。
              runQuarantine(sessionId)
                .then(function (body) {
                  setBusy(false)
                  // 先显示可复制路径（用户要能自行备份 / 提 issue），
                  // 再在**弹窗关闭后**做行清理 —— 见下面 close() 里的注释。
                  setDone(body.quarantinedTo || '')
                  setNotice(null)
                  setSucceeded(true)
                })
                .catch(function (reason) {
                  setBusy(false)
                  // issue #983：已隔离 ≠ 成功。渲染成非成功提示，且**不碰 done**
                  // （done 一非 null 就是成功横幅 quarantine.ok —— 那正是本 issue 的现场）。
                  if (reason && reason.code === 'already-quarantined') { setNotice(alreadyQuarantinedNotice(t, reason)); return }
                  setError(String(reason && reason.message ? reason.message : reason))
                })
              return
            }
            // 请求卡死时不再让弹窗无限转：落待办 + 看门狗，超时就重载页面，
            // 重载后插件自动续做这条删除（幂等：404 视为已删）。
            savePending(sessionId)
            var watchdog = setTimeout(function () {
              localTrace('watchdog-reload', {
                sessionId: sessionId,
                visibility: document.visibilityState,
                online: navigator.onLine,
                resources: apiResourceTiming(),
              })
              reportTrace({ event: 'watchdog-reload', sessionId: sessionId })
              window.location.reload()
            }, WATCHDOG_MS)
            runDelete(sessionId)
              .then(function (data) {
                clearTimeout(watchdog)
                localTrace('done', { sessionId: sessionId, resources: apiResourceTiming() })
                setPending(null)
              })
              .catch(function (reason) {
                clearTimeout(watchdog)
                clearPending()
                var raw = String(reason && reason.message ? reason.message : reason)
                var message = errorText(t, reason && reason.code, raw)
                localTrace('failed', { sessionId: sessionId, message: raw, code: reason && reason.code, resources: apiResourceTiming() })
                trace('error', 'delete failed', { sessionId: sessionId, message: message })
                reportTrace({ event: 'delete-failed', sessionId: sessionId, message: message })
                setError(message)
                setBusy(false)
              })
          }

          return h(primitives.Modal, {
            open: true,
            onClose: close,
            title: quarantine ? t('confirm.quarantineTitle') : t('confirm.title'),
            closeLabel: t('close'),
            description: quarantine ? t('confirm.quarantineDesc', { title: target.title }) : t('confirm.desc', { title: target.title }),
            footer: h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
              h('button', { type: 'button', style: cancelStyle, disabled: busy, onClick: close }, t('cancel')),
              h('button', { type: 'button', style: deleteStyle, disabled: busy, onClick: confirmDelete },
                busy ? (quarantine ? t('quarantining') : t('deleting')) : (quarantine ? t('menu.quarantine') : t('delete')))),
          },
          // 成功槽：只有**真的搬走了**才会 setDone。issue #983：already-quarantined 不写这里
          // —— `quarantine.ok` 是成功文案，不得再被「已隔离过」复用。
          done === null ? null : h('div', { role: 'status', style: { margin: '8px 0 0' } },
            h('p', { style: { margin: '0 0 6px', fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' } },
              t('quarantine.ok', { path: done })),
            h('input', {
              type: 'text',
              readOnly: true,
              value: done,
              onFocus: function (event) { try { event.target.select() } catch (_) { /* ignore */ } },
              style: { width: '100%', fontFamily: 'ui-monospace, monospace', fontSize: '12px', padding: '4px 6px' },
            })),
          // 非成功槽：普通错误 + issue #983 的「已隔离过」（带路径，或老宿主的降级文案）。
          notice === null && error === null ? null : h('p', {
            role: 'alert',
            style: { margin: '8px 0 0', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', lineHeight: '18px' },
          }, notice === null ? t('error', { message: error }) : notice.message))
        }

        /** @param {object} ctx - cordis client context. */
        function apply(ctx) {
          // 自证：页面里的这份代码能否连通 host。engine.log 里看到这条，说明
          // 浏览器→引擎这条路是通的；看不到就说明页面还是旧连接/旧 bundle。
          setTimeout(function () {
            reportTrace({ event: 'plugin-loaded', url: window.location.href, hasAbort: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' })
          }, 1200)
          // 页面可能比引擎活得久：只重启引擎不会重载 WebView，页面里的 JS 一直是旧的。
          // 与宿主比对构建戳，不一致就重载一次（sessionStorage 防循环）。
          try {
            var updateInit = { method: 'GET' }
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
              updateInit.signal = AbortSignal.timeout(2000)
            }
            fetch('/api/session-delete-version', updateInit)
              .then(function (res) { return res.ok ? res.json() : null })
              .then(function (data) {
                if (data === null || typeof data.stamp !== 'string') return
                // 宿主拿不到自己的构建戳（build.json 缺失）：不据此重载，避免每次启动白刷一次。
                if (data.stamp === 'unknown' || data.stamp === '') return
                if (data.stamp === BUILD_STAMP) {
                  window.sessionStorage.removeItem('dsh.session-delete.reloaded')
                  return
                }
                if (window.sessionStorage.getItem('dsh.session-delete.reloaded') === '1') return
                window.sessionStorage.setItem('dsh.session-delete.reloaded', '1')
                localTrace('self-update-reload', { page: BUILD_STAMP, host: data.stamp })
                window.location.reload()
              })
              .catch(function () { /* 版本探测失败不影响删除功能 */ })
          } catch (_) {
            /* 老 WebView 没有 AbortSignal.timeout 时同样不影响主流程 */
          }
          ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }) }, 'session-delete: dictionaries')
          // 重载后续做上次卡住的删除（用户在确认框里已经同意过，不再二次确认）。
          var pendingDelete = readPending()
          if (pendingDelete !== null) {
            localTrace('resume', { sessionId: pendingDelete.sessionId })
            setTimeout(function () {
              runDelete(pendingDelete.sessionId).catch(function (reason) {
                localTrace('resume-failed', { sessionId: pendingDelete.sessionId, message: String(reason && reason.message ? reason.message : reason) })
                // 续做失败就放弃这条待办：否则每次页面加载都会重试同一条。
                clearPending()
                // #510：重载前用户已在确认框里同意过删除，续做失败必须说清楚——
                // 旧实现只留 localStorage 痕迹，用户看到的是「页面闪一下、会话还在、零提示」。
                showResumeNotice(resumeText(reason && reason.code, String(reason && reason.message ? reason.message : reason)))
              })
            }, 600)
          }
          ctx.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return ctx.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'delete',
              order: 500,
              locale: NS,
            }, DeleteSessionMenuItem)
          })
          // issue #912：**单独**注册隔离入口（不塞进 DeleteSessionMenuItem 返回两个节点 ——
          // 那个返回值被 slot 当单个节点渲染，返回数组在旧内核上可能整块不显示）。
          // 两个入口并存是有意的：既要能「隔离保留」，也要能「彻底删除」。
          ctx.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return ctx.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'quarantine',
              order: 490,
              locale: NS,
            }, QuarantineSessionMenuItem)
          })
          ctx.slots.inject('shell.overlay', function () {
            return ctx.slots.register({
              name: 'shell.overlay',
              id: 'session-delete-confirm',
              locale: NS,
            }, DeleteConfirmDialog)
          })
        }

        exports.name = 'dsh-session-delete'
        exports.inject = ['slots', 'locale']
        exports.apply = apply
        return module.exports
      },
    })
  } catch (err) {
    console.warn('[dsh-session-delete] client runtime error:', err)
  }
})()
