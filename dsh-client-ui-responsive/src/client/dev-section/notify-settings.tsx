/**
 * 通知设置行（0.14.1 块J FIX-4 的页面半）。
 *
 * 背景（J-1「FIX-4 名义落地、实际不可达」）：壳侧 `NotifyCenter.settingsSnapshot` /
 * `applySetting` / `onSuppressForegroundChanged` 三个入口在 `app/src/main` 全仓**零外部调用点**
 * （只有定义处互调），`AndroidBridge.kt` 的 35 个 `@JavascriptInterface` 无一涉及 notify/suppress，
 * 本目录亦 0 命中——能力在、入口无，与它要修的缺陷同形复发。本组件补上页面侧入口。
 *
 * 通道选择：桥方法（`window.androidBridge.getNotifySetting` / `setNotifySetting`）而不是 `/api` 路由。
 * 理由是**真源位置**：这些设置落在 Android 侧 `SharedPreferences("dsh-notify")`，引擎侧插件进程
 * 读不到它；桥是同一宿主内的唯一可达通道，与 `setImmersiveMode` / `setDevLogEnabled` /
 * `setOverlayEnabled` / `setVdisplayScale` 等既有设置面完全同构。因此不新增 `/api` 路由，
 * `scripts/api-route-auth-policy.json` 无需登记（该门禁只约束 `/api` 注册）。
 *
 * 数据面纪律（与 `GeneralSettings` / `DevSection` 同款）：
 *  - 全部状态经 `useShellState` 订阅（挂载读 + 可见/回前台重读），不在 `useState` 初值器里裸读桥；
 *  - **写后回读**：`setNotifySetting` 的返回带 `applied`，只有 `applied=true` 才展示为新值，
 *    否则保留壳侧回读值并如实显示失败原因（拒绝乐观置位）。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, IconChevronRightOutlineMedium, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { useShellState } from '../mobile/use-shell-state.ts'
import { describeImportance, describeNotifyWriteFailure, noticeDataAttrs, type Notice } from '../user-copy.ts'
import { observeDocumentLanguage, tr } from '../i18n.ts'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '../android-bridge.ts'

/** 通知设置快照（壳侧 `NotifyCenter.settingsSnapshot` 的 JSON 形态）。 */
interface NotifySnapshot {
  ok?: boolean
  /** 前台也投递系统通知时为空；true = 前台抑制开启（工作汇报延后到后台补投）。 */
  suppressForeground?: boolean
  notificationsEnabled?: boolean
  permissionGranted?: boolean
  /** 五类分类开关：report / question / approval / todo / silent。 */
  categories?: Record<string, boolean>
  /** 写入口附带的判定字段。 */
  applied?: boolean
  reason?: string
  key?: string
}

function notificationGroups() {
  return [
    {
      label: tr('需要你回应', 'Needs your attention'),
      rows: [
        { key: 'cat.question', label: tr('提问', 'Questions'), description: tr('关闭弹窗和声音后，若系统允许通知，仍可在通知栏作答。', 'With pop-ups and sound off, you can still answer in the notification shade if Android allows notifications.') },
        { key: 'cat.approval', label: tr('授权请求', 'Approvals'), description: tr('关闭提醒后，仍需手动批准。', 'Turning off alerts still requires you to approve requests.') },
      ],
    },
    {
      label: tr('任务进展', 'Task progress'),
      rows: [
        { key: 'cat.report', label: tr('工作汇报', 'Reports'), description: tr('任务完成或阶段结束时提醒。', 'Alerts when a task finishes or reaches a milestone.') },
        { key: 'suppressForeground', label: tr('前台暂缓工作汇报', 'Defer reports in the foreground'), description: tr('离开应用或关闭此项后补发。', 'Delivers queued reports after leaving the app or turning this setting off.') },
        { key: 'cat.todo', label: tr('待办进度', 'Progress'), description: tr('显示任务步骤进展。', 'Shows progress through task steps.') },
        { key: 'cat.silent', label: tr('后台动态', 'Background'), description: tr('显示引擎状态。', 'Shows engine status.') },
      ],
    },
  ]
}

/**
 * 自检结果（壳侧 `NotifyCenter.selfCheck` 的 JSON 形态）。
 *
 * 为什么必须有这块 UI：`selfCheck` 与两个系统设置深链在页面侧**零调用点**——系统把渠道降级、
 * 或用户误关掉通知时，应用看得见、用户看不见，「系统已降级，应用无法调回」这句永远到不了眼前。
 *
 * 0.14.1 批 3（P3-1）：字段名按壳侧 `selfCheck` 的**真实形状**对齐。旧页面读的是
 * `degraded: string[]` 顶层数组，以及 `channelId`/`enabled` 两个壳侧从不发送的字段——
 * 于是 `degraded` 恒为 undefined ⇒ 界面**永远显示「系统通知状态正常」**（即使系统已把渠道降级）。
 * 这是「界面说的与事实相反」的典型形态，与本组件的存在理由正相反；两侧字段级契约现在由
 * `notify-settings.spec.tsx` 的断言钉住。
 */
interface NotifyChannelRow {
  category?: string
  label?: string
  /** 实际选中的渠道 id；空串 = 该语义已降级为静默。 */
  selected?: string
  /** 渠道在系统里是否存在。 */
  exists?: boolean
  importance?: number
  /** 壳侧给的人话档位（**优先于**页面侧的数值兜底）。 */
  importanceLabel?: string
  userSetImportance?: boolean
  /** 系统把该渠道降级了（应用无法调回）。 */
  degraded?: boolean
  guidance?: string
}

function channelStatus(channel: NotifyChannelRow): string {
  if (channel.degraded === true) return tr('已静默', 'Muted')
  if (channel.exists === false) return tr('未创建', 'Not created')
  switch (channel.importance) {
    case 5:
    case 4: return tr('弹窗并响铃', 'Pop-up and sound')
    case 3: return tr('响铃', 'Sound')
    case 2: return tr('仅通知栏', 'Notification shade')
    case 1: return tr('静默显示', 'Silent')
    case 0: return tr('已关闭', 'Off')
    default: return tr('状态未知', 'Unknown')
  }
}

interface NotifySelfCheck {
  ok?: boolean
  notificationsEnabled?: boolean
  permissionGranted?: boolean
  channels?: ReadonlyArray<NotifyChannelRow>
}

/** 读自检；桥缺席/不可解析返回 null（页面显示「不可用」，不伪造）。 */
function readSelfCheck(): NotifySelfCheck | null {
  try {
    const raw = window.androidBridge?.notifySelfCheck?.()
    if (raw === undefined || raw === '') return null
    const value = JSON.parse(raw) as NotifySelfCheck
    if (value === null || typeof value !== 'object') return null
    if (value.ok === false) return null
    return value
  } catch {
    return null
  }
}

/** 解析桥返回；不可解析/桥缺席一律返回 null（调用方据此显示「不可用」，不伪造状态）。 */
function parseSnapshot(raw: string | undefined): NotifySnapshot | null {
  if (raw === undefined || raw === '') return null
  try {
    const value = JSON.parse(raw) as unknown
    if (value === null || typeof value !== 'object') return null
    const snapshot = value as NotifySnapshot
    // `{ok:false}` = 壳侧明确拒绝（未绑定上下文等）：当作不可用，而不是当作「全部默认值」。
    if (snapshot.ok === false) return null
    return snapshot
  } catch {
    return null
  }
}

/** 读壳侧真源（每次调用现读；桥缺席返回 undefined）。 */
function readSettings(): string | undefined {
  try {
    return window.androidBridge?.getNotifySetting?.('')
  } catch {
    return undefined
  }
}

/**
 * 「通知」设置块：前台抑制开关 + 五类分类开关。
 * @returns 该设置分区内的一个功能块；桥不可用时只显示一行不可用说明。
 */
export function NotifySettingsRow() {
  const [raw, refresh] = useShellState<string | undefined>(readSettings, { pollMs: 0 })
  // 回执 = 人话正文 + 机器码；码只进 `data-code`（P3-1/P3-6）。
  const [message, setMessage] = useState<(Notice & { diagnostics?: true }) | null>(null)
  // 自检按需拉取（用户点「通知自检」才读）：它是诊断面，不该在每次渲染都问壳侧。
  const [selfCheck, setSelfCheck] = useState<NotifySelfCheck | null>(null)
  const [selfCheckTried, setSelfCheckTried] = useState(false)

  const snapshot = parseSnapshot(raw)

  /** 写一项并**按返回读回**（applied=false 即未生效，不乐观置位）。 */
  const write = useCallback((key: string, value: boolean): void => {
    let reply: NotifySnapshot | null = null
    try {
      reply = parseSnapshot(window.androidBridge?.setNotifySetting?.(key, value))
    } catch {
      reply = null
    }
    if (reply === null) {
      setMessage({ text: tr('写入失败：应用内连接不可用（仅安卓应用内可用）——请重新打开应用后重试', 'Write failed: the app bridge is unavailable. Reopen the app and try again.') })
      refresh()
      return
    }
    if (reply.applied !== true) {
      // 壳侧如实回了 applied=false（未知 key / 读回不一致）：显示人话真因，不改展示值。
      // P3-1/P3-6：旧文案把码与内部 key 一起上屏（「未生效（readback-mismatch）：cat.question」），
      // 码与 key 现在只进 data-* 与日志。
      setMessage({ text: describeNotifyWriteFailure(reply.reason), ...(reply.reason === undefined ? {} : { code: reply.reason }) })
      refresh()
      return
    }
    setMessage(null)
    // 展示值只认壳侧回读：refresh() 重新从真源读，而不是把入参写进本地 state。
    refresh()
  }, [refresh])

  if (snapshot === null) {
    return (
      <div className="dsh-dev-notify" data-plugin="dev-notify-settings">
        <p className="dsh-dev-hint">{tr('通知设置不可用（桥未装配或壳侧上下文未绑定）。', 'Notification settings are unavailable (bridge missing or not bound).')}</p>
      </div>
    )
  }

  const systemStatus = snapshot.notificationsEnabled === false || snapshot.permissionGranted === false
    ? tr('系统未允许', 'Blocked by Android')
    : snapshot.notificationsEnabled === true && snapshot.permissionGranted === true
      ? tr('已允许', 'Allowed')
      : tr('状态不可用', 'Status unavailable')
  const diagnosticsBlocked = (snapshot.notificationsEnabled ?? selfCheck?.notificationsEnabled) === false
    || (snapshot.permissionGranted ?? selfCheck?.permissionGranted) === false
  const channelRows: ReadonlyArray<NotifyChannelRow> = selfCheck?.channels ?? []
  /** 渠道档位文本：壳侧人话优先，缺失才回退到页面侧的数值翻译（快照可能比 APK 新）。 */
  const importanceTextOf = (row: NotifyChannelRow): string =>
    row.importanceLabel !== undefined && row.importanceLabel !== ''
      ? row.importanceLabel
      : describeImportance(row.importance)

  return (
    <div className="dsh-dev-notify" data-plugin="dev-notify-settings">
      <div className="dsh-gs-row">
        <div className="dsh-gs-text">
          <div className="dsh-gs-title">{tr('系统通知', 'System notifications')}</div>
          <div className="dsh-gs-desc" data-notify-system-status="">{systemStatus}</div>
        </div>
        <div className="dsh-gs-control">
          <Button
            size="sm"
            onClick={() => {
              let opened = false
              try {
                opened = window.androidBridge?.openNotifyAppSettings?.() === true
              } catch {
                opened = false
              }
              if (!opened) setMessage({ text: tr('无法打开系统通知设置，请在系统设置中找到本应用的通知项。', 'System notification settings could not be opened. Find this app in Android settings.') })
            }}
          >
            {tr('系统设置', 'System settings')}
          </Button>
        </div>
      </div>
      {notificationGroups().map(({ label, rows }) => (
        <section key={label} className="dsh-notify-group" aria-label={label}>
          <h3>{label}</h3>
          {rows.map(({ key, label, description }) => (
            <div key={key} className="dsh-gs-row">
              <div className="dsh-gs-text">
                <div className="dsh-gs-title">{label}</div>
                <div className="dsh-gs-desc">{description}</div>
              </div>
              <div className="dsh-gs-control">
                <Switch
                  checked={key === 'suppressForeground'
                    ? snapshot.suppressForeground === true
                    : snapshot.categories?.[key.slice(4)] === true}
                  onChange={(next) => { write(key, next) }}
                  label={label}
                />
              </div>
            </div>
          ))}
        </section>
      ))}
      {message !== null && !message.diagnostics && (
        <p className="dsh-dev-warn" role="status" {...noticeDataAttrs(message)}>{message.text}</p>
      )}
      <details className="dsh-notify-diagnostics">
        <summary className="dsh-gs-row">
          {tr('排查通知', 'Troubleshoot notifications')}
          <IconChevronRightOutlineMedium size={14} aria-hidden="true" />
        </summary>
        <div className="dsh-dev-notify-check">
          <div className="dsh-notify-check-heading">
            <div className="dsh-notify-check-copy">
              <h4>{tr('通知渠道', 'Notification channels')}</h4>
              {diagnosticsBlocked && (
                <p className="dsh-dev-hint">{tr('系统未允许通知', 'Blocked by Android')}</p>
              )}
            </div>
            <div className="dsh-notify-check-actions">
              <Button
                onClick={() => {
                  setSelfCheckTried(true)
                  setSelfCheck(readSelfCheck())
                }}
              >
                {tr('通知自检', 'Check notifications')}
              </Button>
              <Button
                onClick={() => {
                  let posted = 0
                  try {
                    posted = window.androidBridge?.notifySendTest?.() ?? 0
                  } catch {
                    posted = 0
                  }
                  setMessage(
                    posted > 0
                      ? { diagnostics: true, text: tr('已发送 ', 'Sent ') + String(posted) + tr(' 条测试通知。请到通知栏查看。', ' test notifications. Check the notification shade.') }
                      : { diagnostics: true, text: tr('一条也没发出去。请在系统设置中检查通知权限和渠道。', 'Nothing was sent. Check notification permissions and channels in Android settings.') },
                  )
                }}
              >
                {tr('发送测试通知', 'Send a test notification')}
              </Button>
            </div>
          </div>
          {selfCheckTried && selfCheck === null && (
            <p className="dsh-dev-warn" role="status">{tr('自检不可用（桥未装配或壳侧上下文未绑定）。', 'The self-check is unavailable (bridge missing or not bound).')}</p>
          )}
          {message?.diagnostics && (
            <p className="dsh-dev-warn" role="status" {...noticeDataAttrs(message)}>{message.text}</p>
          )}
          {selfCheck !== null && (
            <ul className="dsh-notify-channels">
              {channelRows.map((channel) => {
                const label = channel.label ?? channel.category ?? tr('未知渠道', 'Unknown channel')
                const channelId = channel.selected ?? ''
                const status = channelStatus(channel)
                const contents = (
                  <>
                    <span>{label}</span>
                    <span className="dsh-notify-channel-status">{status}</span>
                  </>
                )
                return (
                  <li key={channel.category ?? channelId}>
                    {channelId === '' ? (
                      <div className="dsh-dev-check-row" title={importanceTextOf(channel)}>{contents}</div>
                    ) : (
                      <button
                        type="button"
                        className="dsh-dev-check-row"
                        title={importanceTextOf(channel)}
                        aria-label={tr(label + '，' + status + '，打开渠道设置', label + ', ' + status + ', open channel settings')}
                        onClick={() => {
                          let opened = false
                          try {
                            opened = window.androidBridge?.openNotifyChannelSettings?.(channelId) === true
                          } catch {
                            opened = false
                          }
                          if (!opened) setMessage({ diagnostics: true, text: tr('无法打开该渠道的系统设置页，请在系统设置里手动查找。', 'The channel settings page did not open. Find it in system settings.') })
                        }}
                      >
                        {contents}
                        <IconChevronRightOutlineMedium size={14} aria-hidden="true" />
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </details>
    </div>
  )
}

/** 壳侧悬浮球开关真值回读（桥不可用/抛错 → false）。
 *  ST-02（页侧半边）：壳侧 getOverlayEnabled() = 偏好 && 悬浮窗权限 && 服务实例在场，
 *  权限缺失时偏好已回落 false —— 展示值只能以该回读为准，不得沿用上次的 UI 值。 */
function readOverlayEnabled(): boolean {
  try {
    return window.androidBridge?.getOverlayEnabled?.() ?? false
  } catch {
    return false
  }
}

type OverlayEntryShape = 'ball' | 'strip'

/** An unreadable/missing bridge is not a default-ball preference or a successful write. */
function readOverlayEntryStyle(): OverlayEntryShape | undefined {
  try {
    const bridge = window.androidBridge
    if (typeof bridge?.getOverlayEntryStyle !== 'function' || typeof bridge.setOverlayEntryStyle !== 'function') return undefined
    const stored = bridge.getOverlayEntryStyle()
    return stored === 'ball' || stored === 'strip' ? stored : undefined
  } catch {
    return undefined
  }
}

function OverlaySettings() {
  // 0.13.2 W7：悬浮球开关（壳侧持久化 + overlay 权限引导；未授权返回 false 并自动跳系统设置）。
  // ST-02：展示值一律以桥回读为准（壳侧 = 偏好 && 权限 && 服务在场），不做乐观置位。
  const [overlayOn, refreshOverlay] = useShellState<boolean>(readOverlayEnabled)
  const [overlayMsg, setOverlayMsg] = useState<string | null>(null)
  const [entryStyle, refreshEntryStyle] = useShellState(readOverlayEntryStyle)
  const [entryStyleFailed, setEntryStyleFailed] = useState(false)

  // 0.13.2 W7：悬浮球开关（实时查看 AI 工具调用 + 停止）。
  const toggleOverlay = useCallback((enabled: boolean) => {
    setOverlayMsg(null)
    try {
      const started = window.androidBridge?.setOverlayEnabled?.(enabled) ?? false
      // ST-02：开关以桥回读为准（权限缺失时壳侧偏好已回落 false），不再乐观置位；
      // 「返回后自动生效」因此不再成立——必须回前台重读 + 用户重新打开开关。
      refreshOverlay()
      if (enabled && !started) {
        setOverlayMsg(tr('已打开系统授权页；授予后请重新打开本开关', 'The system permission page is open; turn this switch on again after granting.'))
      } else if (enabled) {
        setOverlayMsg(tr('悬浮球已开启：任意界面可拖拽；点开面板实时查看工具调用，可一键停止', 'The floating ball is on: drag it anywhere and tap it to watch tool calls and stop them.'))
      } else {
        setOverlayMsg(tr('悬浮球已关闭', 'The floating ball is off'))
      }
    } catch {
      setOverlayMsg(tr('应用内连接不可用（悬浮球仅安卓应用内支持）——请重新打开应用后重试', 'The bridge is unavailable; the floating ball only works inside the Android app. Reopen it and try again.'))
    }
  }, [refreshOverlay])

  const changeEntryStyle = useCallback((requested: string) => {
    if (requested !== 'ball' && requested !== 'strip') return
    setEntryStyleFailed(false)
    try {
      const bridge = window.androidBridge
      if (readOverlayEntryStyle() === undefined || bridge?.setOverlayEntryStyle === undefined) {
        setEntryStyleFailed(true)
      } else {
        bridge.setOverlayEntryStyle(requested)
        // Read after writing, including refusal/mismatch; never show an optimistic shape.
        setEntryStyleFailed(readOverlayEntryStyle() !== requested)
      }
    } catch {
      setEntryStyleFailed(true)
    }
    refreshEntryStyle()
  }, [refreshEntryStyle])

  return (
    <div className="dsh-dev-notify" data-plugin="dev-notify-settings">
      {/* 0.13.2 W7：悬浮球（实时工具流 + 停止）。
          P5-6：与「手机控制」页的虚拟屏浮窗去混淆——旧文案两处都只说「浮窗/浮球」，
          用户分不清哪个是任务面板入口、哪个是虚拟屏画面。此处点名各自是什么。 */}
      <div className="dsh-gs-row">
        <div className="dsh-gs-text">
          <div className="dsh-gs-title">{tr('悬浮球（任务面板入口）', 'Floating ball (task panel)')}</div>
          <div className="dsh-gs-desc">
            {tr('点开可看工具调用并随时停止；它不是手机控制页的虚拟屏浮窗。', 'Tap it to watch tool calls and stop them. It is not the virtual screen window in Phone control.')}
          </div>
        </div>
        <div className="dsh-gs-control">
          <Switch checked={overlayOn} onChange={(next) => toggleOverlay(next)} label={tr('悬浮球（任务面板入口）', 'Floating ball (task panel)')} />
        </div>
      </div>
      {overlayMsg !== null && <p className="dsh-dev-hint">{overlayMsg}</p>}
      <label className="dsh-screen-scope-row" data-overlay-entry-setting>
        <span>
          <strong>{tr('新悬浮入口形态', 'New floating entry shape')}</strong>
          <small>{tr('仅对新悬浮界面生效；此设置不会启用新界面或开启悬浮窗，旧版入口保持不变。', 'Requires the new overlay UI. This setting does not enable it or turn on the overlay; the legacy entry is unchanged.')}</small>
          <small>{tr('自由球可拖动；贴边后继续向外滑可收成细条，细条向屏内拉出恢复球。', 'Drag the free ball; after reaching either edge, slide farther outward to make a strip. Pull the strip inward to restore the ball.')}</small>
          {entryStyle === undefined && <small>{tr('当前应用无法读写入口形态，请更新或重新打开应用后重试。', 'The entry shape is unavailable in this app. Update or reopen the app and try again.')}</small>}
        </span>
        <select
          aria-label={tr('新悬浮入口形态', 'New floating entry shape')}
          disabled={entryStyle === undefined}
          value={entryStyle ?? ''}
          onChange={(event) => changeEntryStyle(event.target.value)}
        >
          <option value="" disabled>{tr('不可用', 'Unavailable')}</option>
          <option value="ball">{tr('自由悬浮球', 'Free ball')}</option>
          <option value="strip">{tr('边缘细条', 'Edge strip')}</option>
        </select>
      </label>
      {entryStyleFailed && <p role="status" className="dsh-dev-hint">{tr('入口形态未保存，请重新打开应用后重试。', 'The entry shape was not saved. Reopen the app and try again.')}</p>}
    </div>
  )
}

/**
 * 「通知」设置分区（0.14.1 批 3 / P3-5）。
 *
 * 真因：本块此前的**唯一入口**在「开发者选项」里（`index.ts` 的 `settings.section` id
 * `android-dev`）。而「关掉提问提醒 = 引擎的提问被静默丢弃、任务永久挂起」这类后果，
 * 是**每个用户**都要面对的决定，把它埋在开发者选项等于对普通用户不可达
 * （审查档 §3.3 第 14 行：入口埋在开发者选项）。
 *
 * 现在的层级：设置页一级分区「通知」（`android-notify`，order 97），与「手机控制」（98）并列；
 * 开发者选项里保留一行**指路**文案，不重复渲染同一组开关（同功能双实现是审查档 §5 的结构性根因）。
 *
 * @returns 该设置分区的内容列。
 */
export function NotifySettingsSection(_props: PropsRuntime<'settings.section'>) {
  const [, refreshLanguage] = useState(0)
  useEffect(() => observeDocumentLanguage(() => refreshLanguage(revision => revision + 1)), [])
  return (
    <section data-dsh-apk-settings="page" aria-label={tr('通知', 'Notifications')}>
      <OverlaySettings />
      <NotifySettingsRow />
    </section>
  )
}
