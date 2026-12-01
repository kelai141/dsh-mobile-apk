/**
 * 设置页「手机存储」分区：把手机里的共享存储文件夹（下载、相册等）接进内置 Harness 运行环境。
 *
 * ## 能力与边界
 *
 * 壳侧（StorageMountController）负责：SAF 选目录 + 真实写探测（WorkspacePickGate 判据）+
 * HOME 内挂点（`~/phone-storage` 符号链接）+ spawn 环境变量。页面只读快照、发动作，不持有状态——
 * 真源在壳侧偏好（storage_mount_prefs），写后一律回读快照。
 *
 * ## 通道
 *
 * 走桥（window.androidBridge.storageMount），不走 /api 路由——真源在 Android 侧（Activity 作用域），
 * 引擎侧插件读不到；与 apk-update.tsx / notify-settings.tsx 的定例同构。
 * 同步桥不能回 Promise：`pick` 只表达「受理」（SAF 选择器由系统拉起），随后轮询 `state` 收敛；
 * `pendingPick: true` 表示选择器在途（页面据此进入轮询），用户取消后回落 false。
 *
 * ## 文案纪律
 *  - 全部 tr() 双语（zh/en），无第三种语言；不做「只改一半」的混排；
 *  - `probe` / `link` 是壳侧闭集值（pass/fail/unknown/…），**只用于映射文案，不原样上屏**；
 *  - 壳侧未给路径时开关禁用（按了也不会被受理的按钮不摆）；
 *  - 桥缺席（桌面宿主）如实显示「读不到」，不冒充任何合法空态。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { tr } from '../i18n.ts'
import { noticeDataAttrs, type Notice } from '../user-copy.ts'
import { useShellState } from '../mobile/use-shell-state.ts'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '../android-bridge.ts'

/** 壳侧 storageMount('state') 快照。字段名与 StorageMount.stateJson 逐字对应。 */
interface StorageMountStatus {
  ok?: boolean
  /** 桥是否启用（启用后 Harness 内 `~/phone-storage` 与环境变量才生效）。 */
  enabled?: boolean
  /** 当前绑定的共享存储目录（空串 = 未选择）。 */
  path?: string
  /** 最近一次真实写探测结论（闭集：pass / fail / unknown）；页面映射文案，不原样上屏。 */
  probe?: string
  /** 应用当前是否持有「所有文件访问」权限（API>=30）。 */
  allFilesAccess?: boolean
  /** HOME 挂点路径上是否有东西。 */
  linkPresent?: boolean
  /** 挂点是否就绪（启用 + 指向当前路径）。 */
  linkOk?: boolean
  /** SAF 选择器是否在途（true = 用户正在系统界面里选目录）。 */
  pendingPick?: boolean
}

/** 桥动作闭集（与壳侧 StorageMountController.handleBridgeAction 同口径）。 */
type StorageMountAction = 'state' | 'pick' | 'enable' | 'disable'

/** 读壳侧快照；桥缺席/不可解析返回 null（调用方显示「读不到」，不冒充空态）。 */
function readStatus(): StorageMountStatus | null {
  try {
    const raw = window.androidBridge?.storageMount?.('state')
    if (typeof raw !== 'string' || raw === '') return null
    const parsed = JSON.parse(raw) as StorageMountStatus
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/** 发一次动作并返回解析后的回执；桥缺席/异常返回 null。 */
function invoke(action: StorageMountAction): StorageMountStatus | null {
  try {
    const raw = window.androidBridge?.storageMount?.(action)
    if (typeof raw !== 'string' || raw === '') return null
    const parsed = JSON.parse(raw) as StorageMountStatus
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/**
 * 状态行文案：把壳侧事实映射成一句话（双语）。
 * 判据链与壳侧同口径：probe 是唯一放行判据的结论，linkOk 是挂点现状。
 */
function statusText(status: StorageMountStatus): string {
  const probe = status.probe ?? 'unknown'
  if (status.enabled === true) {
    if (status.linkOk === true) {
      return tr(
        '已接入：会话内 ~/phone-storage 即所选文件夹，引擎与控制台重启后同样生效。',
        'Bridged: ~/phone-storage inside a session is the chosen folder; engine and console pick it up after a restart.',
      )
    }
    return tr(
      '已启用，挂点还没就绪——下次启动引擎或控制台时会自动重建。',
      'Enabled, but the mount point is not ready yet; it is rebuilt automatically the next time the engine or console starts.',
    )
  }
  if (probe === 'fail') {
    return tr(
      '上次选择的文件夹写不进去——请重新选择一个可写的文件夹（自己新建的通常可以）。',
      'The last chosen folder is not writable. Choose a writable one — a folder you created yourself usually works.',
    )
  }
  if (status.path) {
    return tr(
      '已选择文件夹，尚未启用。',
      'Folder chosen, not enabled yet.',
    )
  }
  return tr(
    '未选择文件夹。选择并启用后，Harness 内即可读写该文件夹里的文件。',
    'No folder chosen yet. Choose and enable one to read and write its files from the harness.',
  )
}

/**
 * 「手机存储」分区内容块：状态行 + 选择文件夹按钮 + 启用开关。
 * @returns 该设置分区内的功能块。
 */
export function StorageMountRow() {
  // 选择器在途时轮询收敛（SAF 返回后 pendingPick 落 false、enabled/path 更新）；
  // 终态不挂定时器——不做常驻轮询。轮询回调检查 visibility（后台不定时刷新）。
  const [raw, refresh] = useShellState<StorageMountStatus | null>(readStatus)
  const [message, setMessage] = useState<Notice | null>(null)
  const [picking, setPicking] = useState(false)

  const status = raw ?? null
  const polling = picking || status?.pendingPick === true
  useEffect(() => {
    if (!polling) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh()
    }, 1500)
    return () => { window.clearInterval(timer) }
  }, [polling, refresh])

  // pendingPick 在壳侧落 false 后停止轮询（保持 picking 标记与快照同步）。
  useEffect(() => {
    if (status?.pendingPick === false && picking) setPicking(false)
  }, [status?.pendingPick, picking])

  const hasBridge = status !== null
  const hasPath = typeof status?.path === 'string' && status.path !== ''
  const enabled = status?.enabled === true

  const send = useCallback((action: StorageMountAction): void => {
    setMessage(null)
    const answer = invoke(action)
    if (answer === null) {
      setMessage({ text: tr(
        '手机存储通道不可用（仅安卓应用内有此能力）。',
        'Phone storage bridging is only available inside the Android app.',
      ) })
      return
    }
    if (answer.ok !== true) {
      setMessage({ text: tr(
        '这次请求未被受理：',
        'The request was not accepted: ',
      ) + tr('可稍后重试', 'try again later') })
      return
    }
    if (action === 'pick') setPicking(true)
    // 写后回读：展示值一律取壳侧真值。enable 的真实探测结论在快照里（probe），如实渲染。
    refresh()
  }, [refresh])

  const onToggle = useCallback((next: boolean): void => {
    send(next ? 'enable' : 'disable')
  }, [send])

  const onPick = useCallback((): void => {
    send('pick')
  }, [send])

  return (
    <div data-plugin="android-storage-mount">
      <div className="dsh-gs-row" data-dsh-storage-mount="">
        <div className="dsh-gs-text">
          <div className="dsh-gs-title">{tr('接入手机文件夹', 'Bridge a phone folder')}</div>
          <div className="dsh-gs-desc" role="status">
            {hasBridge ? statusText(status) : tr(
              '手机存储状态：读不到——本机应用的存储桥通道不可用。',
              'Phone storage status could not be read; the bridge is unavailable in this host.',
            )}
          </div>
          {hasBridge && hasPath && (
            <div className="dsh-gs-desc">
              {tr('当前文件夹：', 'Current folder: ')}{status?.path}
            </div>
          )}
          {message !== null && (
            <div className="dsh-gs-desc" {...noticeDataAttrs(message)}>{message.text}</div>
          )}
        </div>
        <div className="dsh-gs-control dsh-gs-actions">
          <Button size="sm" variant="outline" data-storage-action="pick" disabled={!hasBridge || picking}
            onClick={onPick}>
            {picking ? tr('等待选择…', 'Waiting for your pick…') : tr('选择文件夹', 'Choose folder')}
          </Button>
          <Switch
            checked={enabled}
            label={tr('启用手机存储接入', 'Enable phone storage bridge')}
            onChange={onToggle}
            disabled={!hasBridge || !hasPath}
          />
        </div>
      </div>

      <details className="dsh-apk-update-details">
        <summary className="dsh-gs-row">
          {tr('工作方式', 'How it works')}
        </summary>
        <div className="dsh-apk-update-notes">
          <p className="dsh-gs-desc">
            {tr('启用后，内置运行环境与控制台里会出现一个稳定入口（~/phone-storage），指向你在手机里选定的文件夹；读写实时生效，文件仍保存在手机原位置。',
              'Once enabled, the built-in runtime and the console expose a stable entry (~/phone-storage) pointing at the folder you picked. Reads and writes are live; files stay where they are on the phone.')}
          </p>
          <p className="dsh-gs-desc">
            {tr('只支持共享存储里的文件夹（下载、图片、文档等）；系统限制为只读或网盘目录无法接入。需要应用的存储权限，未授权时会引导你前往系统设置。',
              'Only folders in shared storage can be bridged (Downloads, pictures, documents); read-only system folders and cloud folders are not supported. Storage permission is required and you will be guided to grant it.')}
          </p>
        </div>
      </details>
    </div>
  )
}

/**
 * 「手机存储」设置分区（一级分区，order 94：紧邻其它安卓能力分区）。
 * @returns 该设置分区的内容列。
 */
export function StorageMountSection(_props: PropsRuntime<'settings.section'>) {
  return (
    <section aria-label={tr('手机存储', 'Phone storage')}>
      <StorageMountRow />
    </section>
  )
}
