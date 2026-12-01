/**
 * Android mobile adaptation layer over the upstream frame.
 *
 * 0.2.0 de-forked this plugin: 0.1.5 turned `ui-layout` into the layout service
 * hub (`ctx.layout`, the keyed `main` panel seat, the right column's
 * track/fullscreen reporting), and the previous fork of its AppFrame had to
 * reproduce that whole surface. The plugin now keeps upstream's frame and adds
 * only what a phone needs:
 *
 * - a phone form (<768px) in CSS: the left sidebar becomes an off-canvas drawer,
 *   the centre column spans the frame, and the right Sidebar keeps upstream's own
 *   fullscreen slide-over (its threshold is the same 768px);
 * - one drawer toggle in upstream's own header row (`conversation.header.leading`),
 *   so no control is added to the sidebar rail or the composer row;
 * - the drawer mask (`shell.overlay`), which covers the frame while it is open;
 * - the native "open with" wiring: a Session-header action for the workspace
 *   directory and an `extension`-band tab type for files no preview can show;
 * - the pre-existing Android fixes (composer popups, insets, keyboard boundary,
 *   Enter guard, theme bridge, developer section, export-result dialog, external
 *   file delivery).
 *
 * Nothing here provides `ctx.layout` any more: the upstream plugin owns it, and
 * a second provider would fail the composition.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { ExportResultDialog } from './ExportResultDialog.tsx'
import { MOBILE_SETTINGS_CSS } from './mobile-settings.css.ts'
import { APPEARANCE_ROW_CSS } from './appearance-row.css.ts'
import { MobileSettingsNav } from './mobile/settings-nav.ts'
import { COMPOSER_MENU_CSS } from './composer-menu.css.ts'
import { COMPOSER_SHEET_CSS } from './mobile/composer-sheet.css.ts'
import { ComposerSheet } from './mobile/composer-sheet.ts'
import { zh as sheetZh, en as sheetEn } from './mobile/composer-sheet.locales.ts'
import { FILE_CARD_CAPSULE_CSS } from './mobile/file-card-capsule.css.ts'
import { FileCardCapsule, openExternalFile, type FileCardBridge } from './mobile/file-card-actions.ts'
import { zh as cardZh, en as cardEn, fileCardErrorKey } from './mobile/file-card-capsule.locales.ts'
import { PreviewExternalAction } from './mobile/PreviewExternalAction.tsx'
import { zh as previewExternalZh, en as previewExternalEn } from './mobile/preview-external.locales.ts'
import { COMPOSER_ROW_CSS } from './composer-row.css.ts'
import { COMPOSER_INSETS_CSS } from './composer-insets.css.ts'
import { ComposerImeMotion } from './composer-ime-motion.ts'
import { SUBAGENT_POPUP_CSS } from './mobile/header-popups.ts'
import { TO_BOTTOM_GUTTER_CSS } from './to-bottom-gutter.css.ts'
import { TRAJECTORY_DETAILS_CSS } from './trajectory-details.css.ts'
import { TERMINAL_BLOCK_CSS } from './terminal-block.css.ts'
import { TrajectoryPanelsObserver } from './trajectory-panels-observer.ts'
import { SnapshotPanelsObserver } from './snapshot-panels-observer.ts'
import { SNAPSHOT_PANELS_CSS } from './snapshot-panels.css.ts'
import { ComposerPopupGuard } from './composer-popup-guard.ts'
import { SESSION_LOG_DIALOG_HIDE_CSS, SHELL_OUTCOME_ATTR } from './session-log-dialog.css.ts'
import { SessionLogDialogObserver } from './session-log-dialog-observer.ts'
import { openSessionForNotify, type SessionOpenFace } from './mobile/notify-landing.ts'
import { createElement, lazy, Suspense, type Attributes, type ComponentProps, type ReactElement } from 'react'
import { IconCodeOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import { linuxDownloads } from './linux-environment/LinuxDownloadButton.tsx'
import '@xterm/xterm/css/xterm.css'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { LINUX_ENVIRONMENT_CSS } from './linux-environment/linux-environment.css.ts'
import { DEV_SECTION_CSS } from './dev-section/dev-section.css.ts'
import { MARKETPLACE_CSS } from './marketplace/marketplace.css.ts'
import { registerMarketplaceAction } from './marketplace/marketplace-entry.tsx'
import { installAboutEntry } from './mobile/about-entry.ts'
import { ABOUT_ENTRY_CSS } from './mobile/about-entry.css.ts'
import { GeneralSettings } from './general-settings/GeneralSettings.tsx'
import { GENERAL_SETTINGS_CSS } from './general-settings/general-settings.css.ts'
import { observeDocumentLanguage, tr } from './i18n.ts'
import { ThemeBridge } from './theme-bridge.ts'
import { EnterGuard } from './enter-guard.ts'
import { ExportResultChannel, reportUserFacingResult, type ExportResultPayload } from './export-result.ts'
import { MobileFormMarker, currentDeviceForm, rightbarOverlaysConversation } from './mobile/form-marker.ts'
import { MOBILE_FORM_CSS } from './mobile/mobile-form.css.ts'
import { MOBILE_TABLE_CSS } from './mobile/mobile-table.css.ts'
import { MobileChrome, type MobileChromeInjected } from './mobile/MobileChrome.tsx'
import { SidebarToggle, type SidebarToggleInjected } from './mobile/SidebarToggle.tsx'
import { VENDOR_CHROME_HIDE_CSS } from './mobile/vendor-chrome-hide.css.ts'
import { TAP_HIGHLIGHT_CSS } from './mobile/tap-highlight.css.ts'
import { TopBarFold } from './mobile/top-bar-fold.ts'
import { TOP_BAR_FOLD_CSS } from './mobile/top-bar-fold.css.ts'
import { ActivationGuard } from './mobile/activation-guard.ts'
import { NewSessionDrawer } from './mobile/new-session-drawer.ts'
import { SidebarSessionDismiss } from './mobile/sidebar-session-dismiss.ts'
import { DrawerOverlayDismiss } from './mobile/drawer-overlay-dismiss.ts'
import { registerConversationDock, ConversationDropZone, conversationAddress, existingConversation, retainDockIdentity, resolveDockSubagent, CONVERSATION_DOCK_CSS } from './mobile/conversation-dock.tsx'
import { SidebarReorder } from './mobile/sidebar-reorder.ts'
import { SIDEBAR_REORDER_CSS } from './mobile/sidebar-reorder.css.ts'
import { LightboxZoom, ZOOM_SURFACE_ATTR, ZOOM_TARGET_ATTR } from './mobile/lightbox-zoom.ts'
import { LIGHTBOX_ZOOM_CSS } from './mobile/lightbox-zoom.css.ts'
import { EXTERNAL_OPEN_ID, externalOpenDefinition } from './mobile/external-open-paths.ts'
import { ExternalOpenTab } from './mobile/external-open.tsx'
import { SettingsDocumentAction } from './mobile/settings-document.ts'
import { ReferenceMenuEnhancer, REFERENCE_BAR_CSS } from './mobile/reference-menu.ts'
import { BackStackSignal } from './mobile/back-stack.ts'
import { MobileWorkspaces, retainWorkspaceTypes } from './mobile/mobile-workspaces.ts'
import { MOBILE_WORKSPACES_CSS } from './mobile/mobile-workspaces.css.ts'
import { SidebarBubbles, type BubbleReorderFace } from './mobile/sidebar-bubbles.ts'
import { SIDEBAR_BUBBLES_CSS } from './mobile/sidebar-bubbles.css.ts'
import { zh as bubblesZh, en as bubblesEn } from './mobile/sidebar-bubbles.locales.ts'
import { MAIN_PANEL_BACK_CSS } from './mobile/main-panel-back.css.ts'
import { HIDDEN_BUNDLES_CSS } from './mobile/hidden-bundles.css.ts'
import { MainPanelBackMount } from './mobile/main-panel-back.ts'
import { PLUGIN_SETTINGS_CSS } from './plugin-settings.css.ts'
import { installPluginMenuPosition } from './plugin-menu-position.ts'
import { PanelNavDrawer } from './mobile/panel-nav-drawer.ts'
import { MobileSidebarGestures } from './mobile/sidebar-gestures.ts'
import { SidebarDragPreview } from './mobile/sidebar-drag-preview.ts'
import { SessionMarker, type SessionsFace } from './mobile/session-marker.ts'
import { apply as applyVirtualScreen } from './virtual-screen/index.ts'
import {
  BROWSER_TAB_ID, BROWSER_TAB_KIND, LEGACY_BROWSER_TAB_ID, LEGACY_BROWSER_TAB_KIND,
  BrowserTab, BrowserTabMenu, browserTabDefinition, legacyBrowserTabDefinition,
} from './mobile/browser-tab.tsx'
import { NativeBrowserPlacement } from './mobile/native-browser-auto-place.ts'
import { createBrowserControllers } from './mobile/upstream-browser/browser/BrowserController.ts'
import type { BrowserInjected } from './mobile/upstream-browser/browser/BrowserController.ts'
import { createBrowserStore } from './mobile/upstream-browser/browser/store.ts'
import { BrowserTitle } from './mobile/upstream-browser/view/BrowserTitle.tsx'
import { en as browserEn, zh as browserZh } from './mobile/upstream-browser/locales.ts'
import type { AndroidBrowserBodyProps } from './mobile/browser-tab.tsx'
import type { NativeBrowserControlsInjected } from './mobile/native-browser-adapter.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { IncomingDraftConsumer } from './mobile/incoming-draft.ts'
import { createIncomingDraftRuntime } from './mobile/incoming-runtime.ts'
import {
  OverlayHost,
  installOverlayHost,
  type OverlayConversationFace,
  type OverlaySessionsFace,
  type OverlayUiWorkspaceFace,
  type OverlayWorkspacesFace,
} from './mobile/overlay-host.ts'

// Contract exports only (export-convergence rule): the plugin surface is
// `apply` and `inject`; every component, marker, and helper stays internal.
export { MOBILE_FORM_MAX_WIDTH } from './mobile/form-marker.ts'

declare global {
  interface Window {
    /** Android shell session-export outcome bridge (success / failure). */
    __dshExportResult?: (payload: ExportResultPayload) => void
    /** Android overlay host API (version 1): every method returns a JSON string. */
    __dshOverlayHost?: Record<string, unknown>
  }
}

/** Required services: composition, copy/theme faces, the runtime sessions, and the frame's panel actions. */
export const inject = ['slots', 'theme', 'sessions', 'workspaces', 'uiWorkspace', 'layout', 'conversation']

/** Narrow runtime face for the existing Conversation draft/upload service. */
interface IncomingConversationFace {
  /** Build-time J1 seam over the normal composer draft/upload path. */
  addFiles?(sessionId: unknown, files: readonly File[]): boolean
  createDrafts?(sessionId: unknown, files: readonly File[], uploadImages: boolean): readonly { id: string }[]
  releaseDraftAttachment?(id: string): void
  input: {
    for(scope: unknown): {
      notify(level: 'info' | 'error', text: string): void
      addAttachments?(ids: readonly string[]): boolean
    }
  }
}

/** Session service methods used by the process-local external attachment hand-off. */
interface IncomingSessionsFace {
  refresh(): Promise<void>
  scope(id: unknown): unknown | undefined
  retain?(id: unknown, options: { source: string }): { ready: Promise<unknown>; release(): void }
}

/** Standard workspace create path used before connecting its blank Session. */
interface IncomingWorkspacesFace {
  create(input: { path: string }): Promise<{ workspaceId: unknown }>
}

/** Standard workspace navigation face; it returns a locally addressable blank session. */
interface IncomingUiWorkspaceFace {
  openSession(id: unknown): void
  connectWorkspace(workspaceId: unknown): Promise<unknown>
}


/** Append one stylesheet and return its disposer. */
function injectStyle(id: string, css: string): () => void {
  const style = document.createElement('style')
  style.setAttribute('data-plugin', id)
  style.textContent = css
  document.head.appendChild(style)
  return () => { style.remove() }
}

/**
 * Client plugin body: the Android adaptation layer over the upstream frame.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  let mobileWorkspaces: MobileWorkspaces | undefined
  // SnapshotPanel is owned by the header actions seat, so promote that header only while it is open.
  ctx.effect(() => injectStyle('snapshot-panels', SNAPSHOT_PANELS_CSS), 'ui-responsive: snapshot panel paint')
  ctx.effect(() => {
    const observer = new SnapshotPanelsObserver()
    observer.attach()
    return () => { observer.detach() }
  }, 'ui-responsive: snapshot panel ancestor ownership')

  // ── Phone form ──────────────────────────────────────────────────────────

  // The narrow-form stylesheet: track/drawer geometry plus the top-inset and
  // top-bar variables the other sheets consume.
  ctx.effect(() => injectStyle('mobile-form', MOBILE_FORM_CSS), 'ui-responsive: mobile form styles')
  ctx.effect(() => injectStyle('mobile-table', MOBILE_TABLE_CSS), 'ui-responsive: touch table reading')

  // The mobile-form marker publishes `data-dsh-mobile-form` on <html> and tags
  // the upstream frame root, which carries no stable hook of its own.
  ctx.effect(() => {
    const marker = new MobileFormMarker()
    marker.attach()
    return () => { marker.detach() }
  }, 'ui-responsive: mobile form marker')

  // Mobile settings-panel adaptation: the upstream settings modal is a
  // fixed 800px two-column panel; below the mobile breakpoint it is
  // re-shaped to a single column (nav strip scrolls horizontally). The
  // upstream CSS Modules class names are hashed and unreachable from here,
  // so the stylesheet targets the dialog's ARIA attributes instead.
  ctx.effect(() => injectStyle('mobile-settings', MOBILE_SETTINGS_CSS), 'ui-responsive: mobile settings styles')

  // 设置 → 通用设置 → 外观：上游三个主题卡片（flex:180px + 20px 内边距）在竖屏下逐张堆叠，
  // 整块约 330px。压成一行紧凑选项，只认「恰好三个 aria-pressed 按钮」的外观组。
  ctx.effect(() => injectStyle('appearance-row', APPEARANCE_ROW_CSS), 'ui-responsive: appearance row compaction')

  // 0.14.7-B 竖屏设置分层：设置首页（分类列表）→ 二级页（可操作设置）。列表本身仍由上游按注册
  // 顺序渲染（不硬编码、不排序、不隐藏注册项）；本容器只写层级属性 + 返回控件 + 我方自有分区的
  // 一行短说明。横屏（无 mobile-form 标记）不写任何东西，布局与行为不变。
  ctx.effect(() => {
    const nav = new MobileSettingsNav()
    nav.attach()
    return () => { nav.detach() }
  }, 'ui-responsive: mobile settings layering')

  // Composer control-row narrow fix: the 176px model pill overlaps the
  // permission pill below the 400px breakpoint; cap it on phones.
  ctx.effect(() => injectStyle('composer-row', COMPOSER_ROW_CSS), 'ui-responsive: composer row narrow fix')

  // Composer insets adaptation: pad composer seat with system bottom / IME bottom.
  ctx.effect(() => injectStyle('composer-insets', COMPOSER_INSETS_CSS), 'ui-responsive: composer insets adaptation')
  ctx.effect(() => new ComposerImeMotion().attach(), 'ui-responsive: composer keyboard motion')
  ctx.effect(() => injectStyle('subagent-popup', SUBAGENT_POPUP_CSS), 'ui-responsive: subagent catalog scrolling')
  ctx.effect(() => injectStyle('to-bottom-gutter', TO_BOTTOM_GUTTER_CSS), 'ui-responsive: sticky return-to-bottom action')

  // Composer command-menu scroll fix: the upstream menu viewport lacks
  // flex:1, so an over-long candidate list is clipped unscrollable.
  ctx.effect(() => injectStyle('composer-menu', COMPOSER_MENU_CSS), 'ui-responsive: composer menu scroll fix')

  // Composer popups (slash menu + model menu) anchor to their trigger, not the
  // viewport: keep them inside the viewport horizontally, keep the painted card
  // as narrow as its content, and keep the first rows below the mobile top bar
  // (issue apk#135).
  ctx.effect(() => {
    const guard = new ComposerPopupGuard()
    guard.attach()
    return () => { guard.detach() }
  }, 'ui-responsive: composer popup geometry guard')

  // 输入行「+」改为底部 sheet：三块瓦片（拍照 / 照片 / 本地文件）在上，上游「+」菜单里的
  // 全部项自动映射成行在下（不加白名单，第三方插件往「+」里加的东西自动出现）。
  // 只拦截「+」的点击，权限 / 模型 / 发送一律不动。键盘行为见 composer-sheet.ts 文件头。
  ctx.effect(() => injectStyle('composer-sheet', COMPOSER_SHEET_CSS), 'ui-responsive: composer sheet styles')
  ctx.inject(['locale'], (scope) => {
    const namespace = 'androidComposerSheet'
    const t = scope.locale.bind(namespace)
    scope.effect(() => scope.locale.register(namespace, { zh: sheetZh, en: sheetEn }), 'ui-responsive: composer sheet copy')
    scope.effect(() => {
      const sheet = new ComposerSheet()
      sheet.attach()
      // locale/change 后换绑：sheet 每次打开都读最新的 t。
      const unbind = scope.on('locale/change', () => { sheet.setTranslate(t) })
      sheet.setTranslate(t)
      return () => { unbind(); sheet.detach() }
    }, 'ui-responsive: composer + bottom sheet')
  })

  // 交付文件卡片（换行汇总卡）上的两段胶囊：用其他应用打开 + 转发。
  // 卡片是上游只读包 ui-deliverables 的 ChangedFiles，没有文件级操作插槽，故按 DOM 增强；
  // 卡片单击（侧栏预览）保持原样；左段固定「用其他应用打开」（#991 无可反向的默认模式常量）。
  ctx.effect(() => injectStyle('file-card-capsule', FILE_CARD_CAPSULE_CSS), 'ui-responsive: delivery file card capsule styles')
  // 桥是壳侧在页面脚本之后注入的，所以每次动作时才读 window，不在装配期捕获一份快照。
  // 按方法名读取而不是走 AndroidShellBridge 的成员：那两个方法由壳侧另一个会话落地，
  // 先声明会留下 tsOnly 悬空面（check-bridge-symmetry）。方法不在场即 undefined，不是终态
  // （#990）：这一轮不渲染左段，桥注入后下次扫描补回；单次失败只在当前文件卡片显示原因。
  // 每次调用都重新查 window：壳侧注入晚于插件装配，缓存一份会在首批卡片上永远拿到 undefined。
  const bridgeFace = (): FileCardBridge => {
    const read = (name: 'openFileExternal' | 'shareFile') => {
      const bridge = window.androidBridge as Record<string, unknown> | undefined
      const method = bridge?.[name]
      if (typeof method !== 'function') return undefined
      return (path: string, mime: string) => (method as (...a: [string, string]) => string).apply(bridge, [path, mime])
    }
    return { openFileExternal: read('openFileExternal'), shareFile: read('shareFile') }
  }
  ctx.effect(() => {
    const copy = () => ({
      external: (name: string) => tr(cardZh.openExternal, cardEn.openExternal).replace('{name}', () => name),
      share: tr(cardZh.share, cardEn.share),
      failure: (error: string | undefined) => {
        const key = fileCardErrorKey(error)
        return tr(cardZh[key], cardEn[key])
      },
    })
    const capsule = new FileCardCapsule(bridgeFace, copy())
    capsule.attach()
    const unbind = observeDocumentLanguage(() => capsule.setCopy(copy()))
    return () => { unbind(); capsule.detach() }
  }, 'ui-responsive: delivery file card capsule')

  ctx.effect(() => injectStyle('sidebar-file-actions', SIDEBAR_FILE_ACTIONS_CSS), 'ui-responsive: sidebar file actions styles')
  ctx.effect(() => injectStyle('file-path-copy', FILE_PATH_COPY_CSS), 'ui-responsive: file path long-press copy styles')
  let fileActionMenu: SidebarFileActionMenu | undefined
  let bubblesController: SidebarBubbles | undefined

  ctx.inject(['locale'], (scope) => {
    const fileActionsNamespace = 'androidSidebarFileActions'
    const fileActionsT = scope.locale.bind(fileActionsNamespace)
    scope.effect(() => scope.locale.register(fileActionsNamespace, { zh: fileActionsZh, en: fileActionsEn }), 'ui-responsive: sidebar file actions copy')
    scope.effect(() => {
      const menu = new SidebarFileActionMenu({
        bridge: bridgeFace,
        t: fileActionsT,
        onWillOpen: () => { bubblesController?.closePopover() },
      })
      menu.attach()
      fileActionMenu = menu
      const unbind = scope.on('locale/change', () => { menu.setTranslate(fileActionsT) })
      return () => {
        unbind()
        if (fileActionMenu === menu) fileActionMenu = undefined
        menu.detach()
      }
    }, 'ui-responsive: sidebar file external/share light menu')
    scope.effect(() => scope.slots.inject('sidebar.right.tab.document.actions', () => scope.slots.register({
      name: 'sidebar.right.tab.document.actions',
      id: 'android-document-file-actions',
      locale: fileActionsNamespace,
      inject: () => ({
        openMenu: (anchor: HTMLElement, path: string) => { fileActionMenu?.openFor(anchor, path) },
      }),
    }, DocumentExternalMenuAction)), 'ui-responsive: desktop document toolbar file actions')

    const pathCopyNamespace = 'androidFilePathCopy'
    const pathCopyT = scope.locale.bind(pathCopyNamespace)
    scope.effect(() => scope.locale.register(pathCopyNamespace, { zh: pathCopyZh, en: pathCopyEn }), 'ui-responsive: file path copy copy')
    scope.effect(() => {
      const pathCopy = new FilePathCopy(pathCopyT)
      pathCopy.attach()
      const unbind = scope.on('locale/change', () => { pathCopy.setTranslate(pathCopyT) })
      return () => { unbind(); pathCopy.detach() }
    }, 'ui-responsive: 450ms long-press preview path copy')
  })

  // Upstream owns unsupported-format detection and places this slot below its hint.
  // Use its resolved absolutePath rather than guessing from the foreground Session.
  ctx.inject(['locale'], (scope) => {
    const namespace = 'androidPreviewExternal'
    scope.effect(() => scope.locale.register(namespace, { zh: previewExternalZh, en: previewExternalEn }), 'ui-responsive: preview external copy')
    scope.effect(() => scope.slots.inject('sidebar.right.tab.document.unpreviewable', () => scope.slots.register({
      name: 'sidebar.right.tab.document.unpreviewable',
      id: 'android-preview-external',
      locale: namespace,
      inject: () => ({ openExternal: (path: string) => openExternalFile(bridgeFace(), path) }),
    }, PreviewExternalAction)), 'ui-responsive: unsupported preview external action')
  })

  // Trajectory local details panel (issue apk#67): on narrow screens the
  // upstream panel is confined between the timeline bar and the composer seat.
  // Overlay it full-viewport so it has real reading space (fixed escapes the
  // ledger; the panel's own body scrolls).
  ctx.effect(() => {
    const disposeStyle = injectStyle('trajectory-details', TRAJECTORY_DETAILS_CSS)
    // 旧 WebView 不认 :has()（#17 回归，MIUI12/Chromium 83）：class 降级路径兜底。
    const ledger = document.querySelector<HTMLElement>('[class*="ledger"]')
    const observer = new TrajectoryPanelsObserver(ledger)
    observer.attach()
    return () => {
      observer.detach()
      disposeStyle()
    }
  }, 'ui-responsive: trajectory details full-viewport overlay + :has() fallback')

  // 手机端终端卡片排版（社区截图）：banner 里的状态胶囊与复制按钮不可收缩，把命令挤进
  // 窄列——长命令放不下、右侧留下大片空白，输出区还会横滑。折行走两个可重绑自定义属性：
  // --dsl-terminal-line-whitespace 由 .line 直接消费；命令行的 --dsl-terminal-command-
  // whitespace 要先经 .command 读进 --dsl-command-whitespace、再由 CommandText 的 .text 消费，
  // 两跳跨两个哈希类名，上游改名即静默退回 pre。故 TERMINAL_BLOCK_CSS 在 command 结构选择器
  // 上自己声明 white-space: pre-wrap，并重绑 line 变量、让 banner 换行且命令行独取整行、
  // 解除 banner 的 150px 上限。仅手机形态生效，横屏与桌面不改（详据见该 css 文件头）。
  ctx.effect(() => injectStyle('terminal-block', TERMINAL_BLOCK_CSS), 'ui-responsive: mobile terminal card layout')

  // Mobile Enter guard: on the mobile form the soft-keyboard Enter key must
  // insert a newline instead of submitting — the send button is the only
  // send channel. Desktop and command-menu/IME paths stay untouched.
  ctx.effect(() => {
    const guard = new EnterGuard()
    guard.attach()
    return () => { guard.detach() }
  }, 'ui-responsive: mobile enter guard')

  // Theme bridge: prefers-color-scheme → OS dark state on WebViews whose
  // media query does not track uiMode (vivo/Android 16 observed). The shell
  // pushes window.__dshThemeBridge.setDark() on Configuration changes.
  ctx.effect(() => {
    const bridge = new ThemeBridge()
    bridge.install()
    return () => { /* the hook is global and idempotent: no teardown needed */ }
  }, 'ui-responsive: theme bridge')

  // ── Developer options and Android general settings ──────────────────────

  // Developer options: a settings page on the upstream official
  // settings.section extension point — the shell projects the nav row from
  // the registration options, so no upstream DOM injection is needed.
  ctx.effect(() => injectStyle('dev-section', DEV_SECTION_CSS), 'ui-responsive: dev section styles')
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'android-dev',
    order: 99,
    label: () => tr('开发者选项', 'Developer options'),
    // 开发者选项子区（2026-08-23）：ADB 授权面板等安卓调试设施挂进此槽——不开独立导航行。
    children: { 'settings.dev.item': { kind: 'list', scope: 'root' } },
  }, DevSection))

  // 应用更新（用户拍板「更新块继续放设置页、从开发者选项提出来」）：应用怎么更新是每个用户都要用到的
  // 能力，此前唯一入口埋在开发者选项里（对普通用户不可达）——提级为设置页一级分区。
  // order 96：排在通知（97）/ 手机控制（98）/ 开发者选项（99）之前——它是「维护本应用自身」的动作，
  // 与那三项「配置应用行为」的性质不同，放列表更靠上的位置用户才找得到。
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'android-apk-update',
    order: 96,
    label: () => tr('应用更新', 'App updates'),
  }, ApkUpdateSection))

  // 通知（0.14.1 批 3 / P3-5）：提醒方式与「关掉会怎样」是每个用户都要做的决定，
  // 此前唯一入口埋在开发者选项里（对普通用户不可达）——提级为设置页一级分区。
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'android-notify',
    order: 97,
    label: () => tr('通知', 'Notifications'),
  }, NotifySettingsSection))

  // 手机控制（0.14.0 用户定例）：把屏幕/Shizuku/虚拟屏/浮窗/无障碍/强制销毁收进独立设置页。
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'android-phone-control',
    order: 98,
    label: () => tr('手机控制', 'Phone control'),
  }, PhoneControlSection))

  // Linux 环境（实验性内部插件）：**唯一注册方是本文件**（0.15.1 改回）。
  // 现实：vendored 的 dsh-linux-bootstrap 客户端条目 inject 了 `linuxBootstrap`，而浏览器侧
  // 永远拿不到引擎 Cordis 上下文里的服务，且该包并未作为 client provider 装载——0.15.0 撤回本
  // 注册后设置页再无 Linux 入口。故分区回到这里，页面经同源 `/api/android/linux-environment/`
  // 下的路由取状态/发起动作，资产经 `window.androidBridge.linuxAssetPrepare` 预置。
  // 注：路径注释不要带块注释起始符号，否则源码扫描类测试剥注释时会把后文整段吞掉。
  // dsh-client-ui-slots 对 list 槽的重复 id 是**抛错**而非叠加：plugins/dsh-linux-bootstrap 的
  // client 条目必须保持不注册本分区（其 inject 已收窄为 ['slots']，见该包 README）。
  ctx.effect(() => injectStyle('linux-environment', LINUX_ENVIRONMENT_CSS), 'ui-responsive: linux environment styles')
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'linux-environment',
    order: 95,
    label: () => tr('可选资源', 'Optional resources'),
  }, LinuxEnvironmentSection))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: 'android-linux-environment', order: 30,
    label: () => tr('可选资源', 'Optional resources'),
  }, LinuxPanelIcon))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: 'android-linux-environment', inject: () => ({ close: () => {
      const result = window.__dshNavigationBack?.('control')
      if (result === undefined || result === 'root') ctx.layout.selectPanel(null)
    } }),
  }, LinuxEnvironmentPanel))

  // Android general-settings rows (issue #59): immersive status-bar toggle.
  // 0.13.3 (D6): the font-size slider retired — upstream ui-theme fontSize
  // (12–17px) covers it natively. The setImmersiveMode shell bridge persists,
  // and the UI registers the row at settings.general.item after the built-ins.
  // 行骨架走独立样式表：本分区与上游通用设置同页，必须共用同一套行规
  // （14/20 标题 + 12/18 说明 + 右侧控件 + 0.5px 分隔线），不能沿用开发者选项那套
  // 动作行样式（用户反馈「设置页有些 UI 很突兀」）。
  ctx.effect(() => injectStyle('general-settings', GENERAL_SETTINGS_CSS), 'ui-responsive: android general-settings styles')

  // 插件市场（设置 → 内置插件）由第三方插件 dshmarketplace-plugin 渲染，自带一套
  // 「纸色 + 铜色」主题（等宽标题、1px 直角描边、38px 搜索框）。这里只做样式覆盖，
  // 把它拉到与本页其余分区同一套上游行规，不碰对方的行为与数据。
  ctx.effect(() => injectStyle('marketplace', MARKETPLACE_CSS), 'ui-responsive: marketplace row alignment')

  // 「设置 → 通用」底部那行版本改成「关于」入口，点开看壳与引擎两个版本。
  ctx.effect(() => injectStyle('about-entry', ABOUT_ENTRY_CSS), 'ui-responsive: about entry styles')
  ctx.effect(() => installAboutEntry(), 'ui-responsive: about entry')

  // 「关于」分区：入口在那行版本的位置（about-entry 点击时切到本分区）。
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'android-about',
    order: 70,
    label: () => tr('关于', 'About'),
  }, AboutSection))

  // 插件市场入口：在「插件」页的「添加插件」下拉里。点选后发 `store` 命令回执，
  // 市场插件据此打开它的浮层；该浮层由 market-J-fullpage 补丁做成整页（满屏 + 返回页头）。
  ctx.effect(() => registerMarketplaceAction(ctx.slots, ctx), 'ui-responsive: marketplace menu entry')
  // 插件市场不注册设置分区：入口只在「添加插件」下拉，点开是市场自己的整页浮层
  // （market-J-fullpage 补丁把它做成满屏 + 「‹ 返回」页头）。
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'android-general',
    order: 90,
    label: () => tr('Android 显示', 'Android display'),
  }, GeneralSettings))

  ctx.inject(['resources', 'sidebarRight', 'sidebarRightTabs'], scope => { registerConversationDock(scope) })
  ctx.effect(() => injectStyle('conversation-dock', CONVERSATION_DOCK_CSS), 'ui-responsive: conversation drop target')

  // ── Frame-wide entries ──────────────────────────────────────────────────

  // Mobile chrome: the drawer mask only (0.14.2 P4 moved the toggle out of this
  // layer, see below). The mask covers the frame while the drawer is open.
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'mobile-chrome',
    inject: (): MobileChromeInjected => ({
      toggleSidebar: () => { ctx.layout.toggleSidebar() },
    }),
  }, MobileChrome))

  // The drawer toggle, moved into upstream's own header row (0.14.2 P4).
  //
  // It used to live in a self-drawn 44px band ([data-dsh-mobile-topbar]) above the
  // header; the user reported that band as wasted vertical space ("这个顶部的额头太大了
  // （标题上方留空）挤占屏幕空间"). Upstream already owns a reserved, empty seat for
  // exactly this control — conversation.header.leading, a global-navigation seat
  // rendered beside the Session title (ui-conversation skeleton/ConversationHeader)
  // — so the toggle moves there and the band is gone.
  ctx.slots.inject('conversation.header.leading', () => ctx.slots.register({
    name: 'conversation.header.leading',
    inject: (): SidebarToggleInjected => ({
      toggleSidebar: () => { ctx.layout.toggleSidebar() },
      openDownloads: () => { ctx.layout.selectPanel('android-linux-environment' as MainPanelId) },
    }),
  }, SidebarToggle))

  // Vendor chrome the user asked to remove (0.14.2 P5): the undo-savepoint dot.
  // See the module header for why this is a CSS override on the vendor's own
  // attribute rather than a vendor edit.
  ctx.effect(() => injectStyle('vendor-chrome-hide', VENDOR_CHROME_HIDE_CSS), 'ui-responsive: hide vendor header chrome')

  // 0.14.7 点按蓝色蒙层：WebView 的 UA 默认 -webkit-tap-highlight-color 是 ICS 蓝，声明在 :root
  // 让它被整棵文档继承（该属性可继承），只抹这一条，不动上游的 :active 与 :focus-visible 反馈。
  ctx.effect(() => injectStyle('tap-highlight', TAP_HIGHLIGHT_CSS), 'ui-responsive: clear WebView tap highlight')

  // 0.14.7 长按拖动重排：只驱动上游既有的 DnD handler（触摸屏没有原生 drag 触发路径），
  // 不复制排序状态、不写持久化；样式只给激活反馈。
  ctx.effect(() => injectStyle('sidebar-reorder', SIDEBAR_REORDER_CSS), 'ui-responsive: sidebar reorder feedback')

  // 0.14.7 竖屏顶栏插件 UI 折叠：座位里实际挂载的插件节点整体改由浮动面板呈现（不搬 React 节点，
  // 只换座位容器自己的呈现），箭头挂上游的 [data-conversation-tabs]。横屏（无 mobile-form）不介入。
  ctx.effect(() => injectStyle('top-bar-fold', TOP_BAR_FOLD_CSS), 'ui-responsive: mobile top bar fold styles')
  ctx.effect(() => {
    const fold = new TopBarFold()
    fold.attach()
    return () => { fold.detach() }
  }, 'ui-responsive: mobile top bar fold')

  // Export-result dialog: the shell's session-export download finishes on a
  // background thread and reports through window.__dshExportResult. The bridge
  // dispatches a DOM event into the React tree; the dialog entry reads it from
  // the store below. Registration waits on the shell.overlay declaration owned
  // by upstream ui-layout.
  // The dialog's state is a plain observable, not a framework store: this
  // plugin's only shared state is one dialog payload, and the slot framework
  // binds the source into `useExportResult` through the hooks compartment.
  const exportChannel = new ExportResultChannel()
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'export-result',
    inject: () => ({
      hooks: { exportResult: exportChannel },
      close: () => { exportChannel.close() },
    }),
  }, ExportResultDialog))

  // Session-log export: the shell owns the only result dialog (success/failure
  // via window.__dshExportResult). Hide the upstream preparing/success/error
  // modal so two dialogs never stack on Android.
  ctx.effect(() => injectStyle('session-log-dialog', SESSION_LOG_DIALOG_HIDE_CSS), 'ui-responsive: hide upstream session-log dialog')
  // ST-14：:has() 是主路径；旧内核把整条规则当语法错误丢弃（#17 同形态）→ class 降级路径兜底。
  ctx.effect(() => {
    const observer = new SessionLogDialogObserver()
    observer.attach()
    return () => { observer.detach() }
  }, 'ui-responsive: session-log dialog :has() fallback')

  // ── Native "open with" wiring ───────────────────────────────────────────

  // Retired (0.14.2 P5): the Session-header "open in file manager" action used to
  // be registered at conversation.session.header.utilities. The user reported the
  // folder button as useless and asked for it to go away (2026-09-26), so its
  // registration is gone and no other site re-adds it. The component file stays
  // for the "open with" tab type, which still opens files through the chooser.

  // "Open with" tab type: archives, packages, and binaries the built-in
  // previews cannot render. Registered at the `extension` band, but it declines
  // whenever a builtin or extension type already welcomes the address, so a
  // future upstream renderer keeps its files.
  ctx.effect(() => {
    const tabs = ctx.get('sidebarRightTabs')
    // Without the right Sidebar (an older composition) there is no registry to
    // register into, and nothing that could ever open the type.
    if (tabs === undefined) return () => {}
    // `claimedByAnother` runs inside our own `canOpen`, and the registry's
    // ranking pass re-enters every definition (ours included): the flag makes
    // that nested pass read this type as declining, which is exactly the
    // question "does any OTHER non-fallback type claim this address".
    let ranking = false
    const claimedByAnother = (address: string): boolean => {
      if (ranking) return false
      ranking = true
      try {
        return tabs.candidates(address).some(definition =>
          definition.id !== EXTERNAL_OPEN_ID && definition.priority !== 'fallback')
      } finally {
        ranking = false
      }
    }
    return tabs.register(externalOpenDefinition(claimedByAnother))
  }, 'ui-responsive: open-with tab type')

  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: EXTERNAL_OPEN_ID,
  }, ExternalOpenTab))

  // ST-15：把「当前会话 id」发布到 DOM（工具行文件链接必须按行所属会话解析）。
  // 真源 = 客户端会话快照；注入层（host-web-compat）据此随请求带 sessionId。
  ctx.effect(() => {
    const marker = new SessionMarker(ctx.sessions as unknown as SessionsFace)
    marker.attach()
    return () => { marker.detach() }
  }, 'ui-responsive: session id marker for tool-row file links')

  // 原生悬浮层读取页面状态的宿主 API（设计 §6.2 N3）。所有方法同步返回 JSON 字符串，
  // 异常一律折成 {ok:false,error}——原生用 evaluateJavascript 读，抛异常会拿到空值，
  // 那样它分不清「页面没准备好」和「页面没接线」。
  ctx.effect(() => {
    const host = new OverlayHost({
      // 服务在真正调用时才解析（cordis 的 apply 顺序不受 inject 声明约束）。
      sessions: () => ctx.sessions as unknown as OverlaySessionsFace,
      workspaces: () => ctx.get('workspaces') as unknown as OverlayWorkspacesFace,
      uiWorkspace: () => ctx.get('uiWorkspace') as unknown as OverlayUiWorkspaceFace,
      conversation: () => ctx.conversation as unknown as OverlayConversationFace,
      commandController: (scope) => (ctx.get('inputTriggers') as unknown as { sessionOf(scope: unknown): import('./mobile/overlay-host.ts').OverlayCommandController } | undefined)?.sessionOf(scope),
    })
    return installOverlayHost(host)
  }, 'ui-responsive: overlay host API (window.__dshOverlayHost)')

  ctx.inject(['locale', 'sidebarRight', 'sidebarRightTabs'], scope => {
    scope.effect(() => retainDockIdentity(scope.sidebarRight), 'ui-responsive: stable child identity across docking entries')
    scope.effect(() => retainWorkspaceTypes(scope.sidebarRightTabs), 'ui-responsive: retain compatible workspace views')
    const namespace = 'androidSidebarBubbles'
    const t = scope.locale.bind(namespace)
    scope.effect(() => scope.locale.register(namespace, { zh: bubblesZh, en: bubblesEn }), 'ui-responsive: bubble navigation copy')
    scope.effect(() => injectStyle('mobile-workspaces', MOBILE_WORKSPACES_CSS), 'ui-responsive: stable mobile workspace layout')
    scope.effect(() => injectStyle('sidebar-bubbles', SIDEBAR_BUBBLES_CSS), 'ui-responsive: bubble navigation styles')
    scope.effect(() => {
      const sidebar = scope.sidebarRight as typeof scope.sidebarRight & BubbleReorderFace
      const workspaces = new MobileWorkspaces(sidebar, fullscreen => {
        const track = !rightbarOverlaysConversation(currentDeviceForm(), fullscreen)
        scope.layout.openRightbar(track, fullscreen)
      })
      mobileWorkspaces = workspaces
      workspaces.attach()
      const bubbles = new SidebarBubbles({
        workspaces,
        session: () => sidebar.mounted.getSnapshot(),
        tabs: session => sidebar.tabsIn(session),
        reorder: (session, tab, before) => sidebar.reorderIn(session, tab, before),
        // 顶栏全屏切换直调服务：代理按钮在面板内，上游按 activeElement 解析目标会判为
        // 过期标记而空转（0.14.9 实机验证）。null 让上游取挂载会话的活动停靠窗格。
        toggleFullscreen: () => {
          const target = sidebar.commandTarget(null)
          if (target !== undefined) sidebar.toggleFullscreen(target)
        },
        onActiveTabChange: (tab, trailing) => {
          const path = resolveFileTabPath(tab, sessionId => sessionCwd(scope.sessions.list.getSnapshot(), sessionId))
          fileActionMenu?.update(trailing, path)
        },
        onOpenChange: (open) => {
          if (open) fileActionMenu?.close()
        },
        t,
      })
      bubblesController = bubbles
      bubbles.attach()
      const unsubscribe = sidebar.mounted.subscribe(bubbles.refresh)
      const unlocale = scope.on('locale/change', bubbles.refresh)
      return () => {
        unsubscribe(); unlocale(); bubbles.detach(); workspaces.detach()
        if (bubblesController === bubbles) bubblesController = undefined
        fileActionMenu?.update(null, undefined)
        if (mobileWorkspaces === workspaces) mobileWorkspaces = undefined
      }
    }, 'ui-responsive: narrow right-panel bubble navigation')
  })

  // Browser is an extension-band replacement; SidebarRight still owns guide, tabs and docking.
  ctx.inject(['locale', 'sidebarRight', 'sidebarRightTabs'], (scope) => {
    const namespace = 'androidSidebarBrowser'
    const t = scope.locale.bind(namespace)
    const store = createBrowserStore()
    const openTabs = scope.sidebarRight.openTabs
    const placement = new NativeBrowserPlacement({
      sessions: () => scope.sessions.list.getSnapshot().ids,
      tabs: () => openTabs.getSnapshot(),
      mounted: () => scope.sidebarRight.mounted.getSnapshot(),
      expanded: () => scope.sidebarRight.isExpanded(),
      open: session => { scope.sidebarRight.openTabIn(session, BROWSER_TAB_KIND, { revealIfOpened: false }) },
      close: (session, tabId) => { scope.sidebarRight.closeIn(session, tabId) },
      kind: BROWSER_TAB_KIND, legacyKind: LEGACY_BROWSER_TAB_KIND,
    })
    const controllers = new Map<AndroidBrowserBodyProps['sessionId'], BrowserInjected & NativeBrowserControlsInjected>()
    scope.effect(() => scope.locale.register(namespace, { zh: browserZh, en: browserEn }), 'ui-responsive.browser.copy')
    scope.effect(() => scope.sidebarRightTabs.register(browserTabDefinition(t)), 'ui-responsive.browser.type')
    scope.effect(() => scope.sidebarRightTabs.register(legacyBrowserTabDefinition(t)), 'ui-responsive.browser.legacy-type')
    for (const kind of [BROWSER_TAB_KIND, LEGACY_BROWSER_TAB_KIND]) {
      scope.effect(() => scope.sidebarRight.registerCloseHandler(kind, (session, tab) => {
        placement.for(session).closeUi(tab.id)
      }), 'ui-responsive.browser.explicit-close')
    }
    scope.effect(() => async () => {
      placement.dispose()
      await Promise.all([...controllers.values()].map(controller => controller.dispose()))
      controllers.clear()
    }, 'ui-responsive.browser.frames')
    for (const key of [BROWSER_TAB_ID, LEGACY_BROWSER_TAB_ID]) {
      scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
        name: 'sidebar.right.pane.tab', key, locale: namespace, store,
        inject: (session, actions) => {
          const existing = controllers.get(session)
          if (existing !== undefined) { existing.rebind(actions); return existing }
          const native = placement.for(session)
          const neutral = createBrowserControllers(actions, native.createPage,
            tabId => openTabs.getSnapshot().some(tab => tab.sessionId === session && tab.tabId === tabId))
          const controller: BrowserInjected & NativeBrowserControlsInjected = {
            ...neutral,
            keyedHooks: { ...neutral.keyedHooks, nativeBrowserState: native.controlSource },
            setBrowserVisible: (tabId, visible) => { native.setVisible(tabId, visible) },
            setBrowserIdentity: (tabId, desktop) => { native.setIdentity(tabId, desktop) },
            setBrowserViewport: (tabId, width, height) => { native.setViewport(tabId, width, height) },
            refreshBrowserStatus: tabId => { native.refreshStatus(tabId) },
            closeBrowserTab: tabId => { scope.sidebarRight.closeIn(session, tabId) },
          }
          controllers.set(session, controller)
          return controller
        },
      }, BrowserTab)), 'ui-responsive.browser.body')
      scope.effect(() => scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register({
        name: 'sidebar.right.pane.tab.title', key, store,
      }, BrowserTitle)), 'ui-responsive.browser.title')
    }
    scope.effect(() => scope.slots.inject('sidebar.right.tab.menu.item', () => scope.slots.register({
      name: 'sidebar.right.tab.menu.item', id: 'android-browser.native-controls', locale: namespace,
      inject: (session: SessionId): NativeBrowserControlsInjected => {
        const native = placement.for(session)
        return {
          keyedHooks: { nativeBrowserState: native.controlSource },
          setBrowserVisible: (tabId, visible) => { native.setVisible(tabId, visible) },
          setBrowserIdentity: (tabId, desktop) => { native.setIdentity(tabId, desktop) },
          setBrowserViewport: (tabId, width, height) => { native.setViewport(tabId, width, height) },
          refreshBrowserStatus: tabId => { native.refreshStatus(tabId) },
          closeBrowserTab: tabId => { scope.sidebarRight.closeIn(session, tabId) },
        } satisfies NativeBrowserControlsInjected
      },
    }, BrowserTabMenu)), 'ui-responsive.browser.menu')
    scope.effect(() => {
      const detach = placement.attach()
      // The poll parks itself when no Session is on screen (nothing to reconcile, and the
      // bridge call is synchronous). A Session coming back on screen must restart it, or an
      // AI-created native tab would never get its GUI occurrence after the app sat idle.
      const wake = scope.sidebarRight.mounted.subscribe(() => { placement.wake() })
      return () => { wake(); detach() }
    }, 'ui-responsive.browser.native-tab-placement')
  })

  // Mobile reference menu (apk #163): rows get a leading checkbox (multi-select) and a
  // directory row body drills in instead of referencing the folder; upstream keeps the
  // settle-pick for files and for the trailing chevron.
  ctx.effect(() => {
    const enhancer = new ReferenceMenuEnhancer()
    enhancer.attach()
    return () => { enhancer.detach() }
  }, 'ui-responsive: reference menu enhancer')
  // 多选条与勾选框的样式（0.13.8 修复深色适配）：集中注入，含 hover/active/焦点态与
  // prefers-color-scheme 暗色兜底（壳侧 ThemeBridge 已把该查询接到系统深浅色）。
  ctx.effect(() => injectStyle('reference-bar', REFERENCE_BAR_CSS), 'ui-responsive: reference menu bar styles')

  // Settings "open configuration file" (apk #152): the upstream action hands the document to a
  // desktop text editor, which Android does not have; claim the click and open the settings
  // document through the shell chooser instead.
  ctx.effect(() => {
    const action = new SettingsDocumentAction()
    action.attach()
    return () => { action.detach() }
  }, 'ui-responsive: settings document action takeover')

  // Reuse the current layout and overlay state for the Android dispatch and
  // mobile back controls. WebView history remains the shell's root fallback.
  ctx.effect(() => {
    const backStack = new BackStackSignal({
      toggleSidebar: () => { ctx.layout.toggleSidebar() },
      // The selected main panel is the layout service own fact: it covers every
      // registrant of the main seat and stays null on the Conversation, where the
      // shell must still finish the activity.
      activePanelId: () => ctx.layout.panelInfo.getSnapshot().activePanelId,
      leaveMainPanel: () => { ctx.layout.selectPanel(null) },
    })
    backStack.attach()
    // A panel switch is a service change, so reconcile on it as well as on DOM mutations.
    // The same notification moves the phone drawer aside: it is a 289px off-canvas
    // overlay on the phone form, and leaving it up hides the panel it just opened -
    // including that panel's back control, which the user then cannot tap.
    const drawer = new PanelNavDrawer({
      activePanelId: () => ctx.layout.panelInfo.getSnapshot().activePanelId,
      collapseDrawer: () => { ctx.layout.toggleSidebar() },
      frame: () => document.querySelector('[data-dsh-frame]'),
    })
    // 2026-11-14（用户）：点侧边栏条目后抽屉要退场。订阅只覆盖「会话 -> 面板」的跳变，
    // 点同一项面板、或打开自动化任务这类没有插件页标记的面板都收不到，所以再加交互判据。
    drawer.attachNavDismiss()
    const unsubscribe = ctx.layout.panelInfo.subscribe(() => {
      backStack.refresh()
      drawer.sync()
    })
    return () => {
      unsubscribe()
      drawer.detachNavDismiss()
      backStack.detach()
    }
  }, 'ui-responsive: back-stack signal (page layers → shell back gate)')

  // APK #335: narrow-screen content swipes reuse the layout and right-sidebar
  // controllers. The two preferences are independent and are read at gesture
  // start, so settings changes take effect without remounting this listener.
  ctx.effect(() => {
    const right = ctx.get('sidebarRight') as { isExpanded(): boolean; toggleExpanded(): void } | undefined
    const frame = (): HTMLElement | null => document.querySelector('[data-dsh-frame]')
    // 0.14.7 实时跟手：手势源只上报展开度，屏幕位移由这个消费方落点。它自己管理内联
    // transform 的写入与清理，并在松手后交还给 CSS 过渡（见 sidebar-drag-preview.ts）。
    const preview = new SidebarDragPreview()
    const gestures = new MobileSidebarGestures({
      mobileForm: () => document.documentElement.hasAttribute('data-dsh-mobile-form'),
      leftOpen: () => {
        const root = frame()
        return root !== null && !root.hasAttribute('data-sidebar-collapsed')
      },
      rightOpen: () => right?.isExpanded() ?? false,
      mainPanelSelected: () => ctx.layout.panelInfo.getSnapshot().activePanelId !== null,
      openLeft: () => { ctx.layout.toggleSidebar() },
      // task-7：回退用的**真正收起**动作。拖动中一旦确认 open-left 意图，手势源会立刻调
      // openLeft() 让上游挂载完整抽屉内容（否则屏幕上是被平移的收起导轨，"内容不完整"）；
      // 松手不够阈值 / touchcancel / 被原生滚动抢走时，必须有一个只做"收起"的动作把它收回。
      // 不能复用 returnToConversation：那里还有 selectPanel(null)，会误伤用户选中的中栏面板。
      // 收起抽屉在本插件里本来就只有 toggleSidebar 这一条通路（见下方 NewSessionDrawer 与
      // PanelNavDrawer 的 collapseDrawer），调用前手势源已用 leftOpen() 判定过，因此不会误开。
      closeLeft: () => { ctx.layout.toggleSidebar() },
      returnToConversation: () => {
        // Settings is the one dialog nested in the drawer; dismiss its own
        // back-stack layer before collapsing the drawer and selecting session.
        const settings = document.querySelector<HTMLElement>('[data-dsh-settings-dialog]')
        if (settings !== null) {
          const consumed = window.__dshBack?.() ?? false
          if (!consumed) {
            const mask = settings.parentElement?.querySelector(':scope > [aria-hidden="true"]')
              ?? settings.querySelector(':scope > [aria-hidden="true"]')
            if (mask !== null && mask !== undefined) {
              mask.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
              mask.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
            }
          }
        }
        const root = frame()
        if (root !== null && !root.hasAttribute('data-sidebar-collapsed')) ctx.layout.toggleSidebar()
        ctx.layout.selectPanel(null)
      },
      openRight: () => { if (right !== undefined && !right.isExpanded()) right.toggleExpanded() },
      closeRight: () => { if (right?.isExpanded()) right.toggleExpanded() },
      previewLeft: preview.previewLeft,
      previewRight: preview.previewRight,
      // 手势源保证顺序是「先提交开合状态、后调 endPreview」，所以这里只撤内联位移，
      // 不改状态：清空后 CSS transition 从手指停留的位置平滑收敛到刚提交的状态。
      endPreview: preview.endPreview,
    })
    gestures.attach()
    return () => { gestures.detach() }
  }, 'ui-responsive: narrow-screen sidebar content swipes')

  // 图片预览缩放：手势只放大图片本身。
  //
  // 真因（设备实测）：上游 `ImageLightbox` 没有任何手势代码，手机上的捏合只能落到
  // Chromium 的**页面级缩放**——visualViewport.scale 1→5、width 450→90，顶栏/对话/输入区
  // 跟着一起变大，这就是用户报的「放大图片会放大整个屏幕」。壳侧已在
  // `WebViewShim.applyBaseline` 关掉页面缩放三连，于是这个手势必须由页面自己提供，
  // 而且只能移动图片：backdrop/stage/mask/关闭键的几何一律不动。
  //
  // 样式表把 touch-action:none 只给 lightbox 的 <img>（手势归属图片，遮罩仍是既有的关闭
  // 路径）；模块本身按 pointerId 跟踪触点在图片上的两指手势，并在每条关闭路径上复位，
  // 不把缩放带到下一条消息。
  ctx.effect(() => {
    const disposeStyle = injectStyle('lightbox-zoom', LIGHTBOX_ZOOM_CSS)
    const zoom = new LightboxZoom()
    zoom.attach()
    // 标记当前预览图片，让上面的样式表命中（属性由本模块维护，样式表只认属性）。
    // 两种上游形态都要认：扁平（backdrop > mask + img + 关闭键）与带 stage
    // （backdrop > stage > mask + img + 关闭键）——只按祖先链写选择器会漏掉另一种。
    const mark = (): void => {
      for (const dialog of document.querySelectorAll('[role="dialog"][aria-modal="true"]')) {
        const image = dialog.querySelector<HTMLElement>(':scope > img') ?? dialog.querySelector<HTMLElement>('img')
        if (image === null) continue
        if (!dialog.hasAttribute(ZOOM_SURFACE_ATTR)) dialog.setAttribute(ZOOM_SURFACE_ATTR, '')
        if (!image.hasAttribute(ZOOM_TARGET_ATTR)) image.setAttribute(ZOOM_TARGET_ATTR, '')
      }
    }
    mark()
    const observer = new MutationObserver(() => { mark() })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      zoom.detach()
      disposeStyle()
    }
  }, 'ui-responsive: image lightbox zoom (picture only, never the page)')

  // apk #349：抽屉里点「新建会话」后抽屉不收、键盘残留（用户看到的「停在抽屉里，还得手动关」）。
  // 真因：上游 replaceMain 只在 panel==='reveal' 时调 selectPanel(null)（ui-workspace navigation.ts:403），
  // 停在会话时 activePanelId 本来就是 null → 不发通知；而本插件收起抽屉的唯一通路
  // panel-nav-drawer.ts:54 只认「null → panel」那一次转变 → 抽屉无人收起。
  // 这里按 DOM 事实判定（上游 CSS Modules 保留 newSession 原名 + 必须位于 sidebarCol 内），
  // 与手势的 returnToConversation 走同一个动作（toggleSidebar），不新增第二套抽屉状态机。
  ctx.effect(() => {
    const drawer = new NewSessionDrawer({
      mobileForm: () => document.documentElement.hasAttribute('data-dsh-mobile-form'),
      drawerCollapsed: () => {
        const root = document.querySelector<HTMLElement>('[data-dsh-frame]')
        return root === null || root.hasAttribute('data-sidebar-collapsed')
      },
      collapseDrawer: () => { ctx.layout.toggleSidebar() },
    })
    drawer.attach()
    return () => { drawer.detach() }
  }, 'ui-responsive: new session from drawer collapses it')

  // 从侧栏选择已有会话：回到正文但不自动拉起软键盘，保留行内菜单与长按重排。
  ctx.effect(() => {
    const dismiss = new SidebarSessionDismiss({
      mobileForm: () => document.documentElement.hasAttribute('data-dsh-mobile-form'),
      drawerCollapsed: () => {
        const root = document.querySelector<HTMLElement>('[data-dsh-frame]')
        return root === null || root.hasAttribute('data-sidebar-collapsed')
      },
      collapseDrawer: () => { ctx.layout.toggleSidebar() },
    })
    dismiss.attach()
    return () => { dismiss.detach() }
  }, 'ui-responsive: sidebar conversation selection dismisses drawer')

  // issue #1317 / #1316：控件激活纪律（两条同源：激活落在不能表达意图的控件上）。
  //
  // #1317 红米 K Pad 实测：会话卡片上的「更多/归档/置顶」在**不显示**的状态下点得到——
  // 上游用透明隐藏，透明盒仍然参与命中测试，于是「点在空白处」归档/置顶了会话。
  // 修法不是再调一次 opacity：激活被吞掉，同时把控件移出命中面（pointer-events:none）
  // 与聚焦树（tabindex=-1、aria-hidden）——三处一致；重新可见时原样还原。
  //
  // #1316 同一台机器上点「暂停对话」会弹软键盘：焦点被上游塞回输入框。这里只开一个
  // **短窗**（250ms）并在用户下一次按下时立刻撤销，不做全局 blur：非输入控件的激活不该
  // 抢键盘，而用户自己点输入框永远优先。
  ctx.effect(() => {
    const guard = new ActivationGuard()
    guard.attach()
    return () => { guard.detach() }
  }, 'ui-responsive: control activation discipline (hidden inert, no IME pull)')

  // issue #489：抽屉收起时，侧栏里打开的 portal 行菜单（工作区「…」等）仍浮在页面上。
  // 收起入口不止本插件注入的几条（上游抽屉自己的折叠按钮直通布局服务，包装不到），所以
  // 不逐条包装动作，而是监听 frame 的 data-sidebar-collapsed「开 → 合」翻转——那是全部
  // 收起路径的唯一汇总点；翻转时派发一次外部 pointerdown，让各浮层走自己的外部关闭判据。
  ctx.effect(() => {
    const overlays = new DrawerOverlayDismiss({
      mobileForm: () => document.documentElement.hasAttribute('data-dsh-mobile-form'),
    })
    overlays.attach()
    return () => { overlays.detach() }
  }, 'ui-responsive: drawer collapse dismisses transient overlays')

  // 0.14.7（Spec §2.2）侧边栏会话行长按拖动重排。与上面的 MobileSidebarGestures 靠 DOM 属性
  // 互斥（不靠注册顺序）：重排激活期间在 <html> 打标记，R1 手势据此拒绝认领 / 中途放弃。
  ctx.inject(['sidebarRight'], scope => { scope.effect(() => {
    let pendingFrame = 0
    const zone = new ConversationDropZone(id => {
      window.cancelAnimationFrame(pendingFrame)
      const owner = scope.sidebarRight.mounted.getSnapshot()
      const open = () => {
        pendingFrame = 0
        if (owner === undefined || scope.sidebarRight.mounted.getSnapshot() !== owner) return
        const existing = existingConversation(scope.sidebarRight.tabsIn(owner), id)
        if (existing) {
          if (!mobileWorkspaces?.single(existing as Parameters<MobileWorkspaces['single']>[0])) scope.sidebarRight.focus(existing as Parameters<typeof scope.sidebarRight.focus>[0])
        } else {
          scope.sidebarRight.openResource(conversationAddress(id), { kind: 'conversation' })
        }
      }
      const frame = document.querySelector('[data-dsh-frame]')
      if (window.innerWidth < 1100 && frame && !frame.hasAttribute('data-sidebar-collapsed')) {
        ctx.layout.toggleSidebar()
        // Let React commit the drawer width, then let native ResizeObserver report
        // split capacity. Cancel on disposal/replacement and reject changed owners.
        pendingFrame = window.requestAnimationFrame(() => { pendingFrame = window.requestAnimationFrame(open) })
      } else open()
    }, () => scope.sidebarRight.mounted.getSnapshot(), row => resolveDockSubagent(row, ctx.sessions, scope.sidebarRight.mounted.getSnapshot()))
    const reorder = new SidebarReorder(zone)
    reorder.attach()
    return () => { window.cancelAnimationFrame(pendingFrame); reorder.detach(); zone.detach() }
  }, 'ui-responsive: sidebar long-press reorder') })

  // FX1-C (2026-09-27, user): the sidebar 插件 row switches the centre column to
  // upstream plugin-manager main panel, which is neither a dialog nor a sidebar layer -
  // so system back finished the activity from inside it (点进去就出不来), and its list
  // root drew no back control at all (你关闭键呢). The layer above pops the page; this
  // mount injects the missing control at the list root. Upstream stays unpatched.
  ctx.effect(() => {
    const disposeStyle = injectStyle('main-panel-back', MAIN_PANEL_BACK_CSS)
    const mount = new MainPanelBackMount(() => {
      const result = window.__dshNavigationBack?.('control')
      if (result === undefined || result === 'root') ctx.layout.selectPanel(null)
    })
    mount.attach()
    return () => {
      mount.detach()
      disposeStyle()
    }
  }, 'ui-responsive: injected back control for upstream main panels')

  // Two on-demand bundles ship no Android native payload (claude-agent-sdk-linux-* is a
  // glibc dynamic binary; 0.153.4 of the Codex binary is not static-pie), so they install
  // and never run. The user's call: hide their entries on the phone form instead of leaving
  // a row that only leads to a broken install. Upstream is a read-only checkout here, so
  // this is a stylesheet override keyed on the page's own data attributes, scoped to
  // `html[data-dsh-mobile-form]` - the desktop and web forms keep both entries.
  ctx.effect(() => injectStyle('hidden-bundles', HIDDEN_BUNDLES_CSS), 'ui-responsive: hide Android-unusable plugin bundles')

  ctx.effect(() => injectStyle('plugin-settings', PLUGIN_SETTINGS_CSS), 'ui-responsive: plugin settings layout')
  ctx.effect(installPluginMenuPosition, 'ui-responsive: plugin menu styling and anchor fallback')

  // ── Bridges ─────────────────────────────────────────────────────────────

  ctx.effect(() => {
    const onResult = (event: Event): void => {
      const payload = (event as CustomEvent<ExportResultPayload>).detail
      if (payload === null || typeof payload !== 'object') return
      if (typeof payload.ok !== 'boolean' || typeof payload.title !== 'string' || typeof payload.detail !== 'string') return
      exportChannel.show(payload)
    }
    // Whether the shell owns the outcome right now (#919). Set on the same DOM
    // event the dialog reads, cleared when that dialog folds — so the upstream
    // error modal is suppressed exactly while the shell's dialog is up, never on
    // a guessed time window.
    const markOutcomeShown = (shown: boolean): void => {
      if (shown) document.documentElement.setAttribute(SHELL_OUTCOME_ATTR, '')
      else document.documentElement.removeAttribute(SHELL_OUTCOME_ATTR)
    }
    const onResultWithMark = (event: Event): void => {
      onResult(event)
      if (exportChannel.getSnapshot().open) markOutcomeShown(true)
    }
    const bridge = (payload: ExportResultPayload): void => { reportUserFacingResult(payload) }
    window.__dshExportResult = bridge
    window.addEventListener('dsh:export-result', onResultWithMark)
    // The dialog closes through this channel, so its snapshot is the single
    // place the mark can be cleared — no second bookkeeping path.
    const unsubscribe = exportChannel.subscribe(() => {
      if (!exportChannel.getSnapshot().open) markOutcomeShown(false)
    })
    return () => {
      window.removeEventListener('dsh:export-result', onResultWithMark)
      unsubscribe()
      markOutcomeShown(false)
      delete window.__dshExportResult
    }
  }, 'ui-responsive: export result dialog bridge')

  // External open/share enters a blank temporary session with one normal file attachment draft.
  // The host queue supplies only opaque metadata; this consumer claims and streams a source only
  // after the session scope exists, then delegates attachment ownership to ui-conversation.
  ctx.effect(() => {
    document.documentElement.setAttribute('data-dsh-incoming-draft-consumer', 'active')
    // Resolve the scoped service faces only at their actual operation. Cordis may install this
    // extension before a root-scoped Conversation tracker is materialized; eager property reads
    // would abort the effect and leave the incoming queue unpolled.
    const sessions = (): IncomingSessionsFace => ctx.sessions as unknown as IncomingSessionsFace
    const workspaces = (): IncomingWorkspacesFace => ctx.get('workspaces') as IncomingWorkspacesFace
    const uiWorkspace = (): IncomingUiWorkspaceFace => ctx.get('uiWorkspace') as IncomingUiWorkspaceFace
    const conversation = (): IncomingConversationFace => ctx.conversation as unknown as IncomingConversationFace
    const runtime = createIncomingDraftRuntime({ sessions, workspaces, uiWorkspace, conversation })
    const consumer = new IncomingDraftConsumer(
      (path, init) => fetch(path, init),
      runtime,
    )
    const poll = (): void => { void consumer.poll() }
    const onVisible = (): void => { if (document.visibilityState === 'visible') poll() }
    const timer = window.setInterval(onVisible, 4000)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    window.addEventListener('dsh:overlay-incoming', poll)
    onVisible()
    return () => {
      window.clearInterval(timer)
      runtime.dispose?.()
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
      window.removeEventListener('dsh:overlay-incoming', poll)
      document.documentElement.removeAttribute('data-dsh-incoming-draft-consumer')
    }
  }, 'ui-responsive: blank-session external attachment drafts')

  /**
   * 壳侧 → 页面的**通知落点**通道（0.14.1 批 4 / P0-1）。
   *
   * 为什么需要它：通知点击此前只是把应用拉到前台（壳侧一直在写 `dsh.notify.*` extras 而全仓没有
   * 读取者，`MainActivity` 连 `onNewIntent` 都没有）——整族通知是单向公告板。会话视图与切换能力
   * 只在页面里，故落点必须由页面执行：壳侧把会话 id 送进来，这里调会话服务的 `open(id)`。
   *
   * 契约（壳侧 `MainActivity.deliverNotifyRoute` 依此判成败）：**同步返回 boolean**
   *   true  = 已切到该会话；false = 没找到（会话可能已被删除），壳侧据此给用户可见提示。
   * 不把异常抛出去（抛出去会在桥层被吞成 undefined，壳侧就分不清「失败」与「未实现」）。
   */
  ctx.effect(() => {
    // 0.14.9 真机缺陷（2026-10-29）：旧实现把 ctx.sessions 当落点面传进去，而它**没有 open()**
    // —— face.open(id) 抛 TypeError 被 notify-landing 的 catch 吞成 false ⇒ 点任何通知都落不到会话
    // （用户只看到「无法打开该会话」）。rc.2 起导航归 uiWorkspace：open 必须走
    // uiWorkspace().openSession(id)，sessions 只负责身份/scope 判定。
    const landingFace: SessionOpenFace = {
      open: (id) => {
        const ui = ctx.get('uiWorkspace') as unknown as { openSession(id: unknown): void }
        ui.openSession(id)
      },
      scope: (id) => (ctx.sessions as unknown as SessionOpenFace).scope(id),
    }
    const open = (sessionId: unknown): boolean =>
      openSessionForNotify(landingFace, sessionId)
    ;(window as unknown as Record<string, unknown>).__dshOpenSession = open
    return () => {
      delete (window as unknown as Record<string, unknown>).__dshOpenSession
    }
  }, 'ui-responsive: notification landing (openSession)')
  // issue #960 文案止损：自定义模型提供商卡片上的两行提示。
  //
  // 挂上游**官方扩展位** `settings.models.provider-card`（keyed slot，按 settingsNs 分发）：
  // 自定义 provider 的 ns 是 `llm-pi-ai`，所以只有它命中；官方 provider（llm-deepseek 等）不会出现本提示。
  // 不改上游源码、也不做 DOM 注入 —— 这是上游声明给外部插件用的座位。
  ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
    name: 'settings.models.provider-card',
    id: 'android-custom-provider-hint',
    key: CUSTOM_PROVIDER_NS,
    order: 90,
    locale: providerHintNS,
  } as never, CustomProviderHint as never))
  // issue #979：座位上的 `locale: providerHintNS` 只有在同名命名空间**真的注册过**时才有文案；
  // 未注册时引擎 translate 兜底返回 key，卡片里显示字面量 `hint.catalog`（#960 的文案等于没上屏）。
  // 座位注册保持无条件执行（不挪进 locale 注入，避免改变座位的可用时机）；locale 注册单独一块，
  // 照既有四处写法（scope.effect 托管 disposer）。
  ctx.inject(['locale'], (scope) => {
    scope.effect(
      () => scope.locale.register(providerHintNS, { zh: providerHintZh, en: providerHintEn }),
      'ui-responsive: custom provider hint copy',
    )
  })

  // Models 页自定义 provider 入口的兜底（挂上游官方 footer 座位）。
  //
  // 上游把自定义添加路径押在描述视图的运行期合取上（自定义命名空间 / 协议枚举 / 可写 /
  // 就绪），任何一条缺席时 provider 卡片仍在而自定义入口整个消失，页面没有恢复路径。
  // 本注册只在入口**确实不可达**时渲染双语兜底卡片（说明 + 重新检测 + 手动创建表单：
  // 供应商 ID / API 地址 / API 密钥 / 模型 ID 与模型列表获取；写入走上游同一组 remote
  // 操作，不复制上游表单语义）。上游流程健康时零足迹（组件返回隐藏占位）。
  // 分类、表单与措辞见 models/provider-entry.tsx。
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer',
    id: 'android-custom-provider-entry',
    order: 10,
    locale: providerEntryNS,
  } as never, CustomProviderEntry as never))
  // 同 #979 的教训：座位声明的 locale 命名空间必须真的注册过，否则引擎 translate 兜底
  // 返回 key，卡片上屏的是字面量。座位注册保持无条件执行，locale 注册单独一块。
  ctx.inject(['locale'], (scope) => {
    scope.effect(
      () => scope.locale.register(providerEntryNS, { zh: providerEntryZh, en: providerEntryEn }),
      'ui-responsive: custom provider entry copy',
    )
  })
  // 兜底表单的远端操作面：与上游设置页同一组 remote 服务（清单 / 发现 / 写入 / 凭据）。
  // 注入未就绪时只意味着表单缺席，观察卡片与「重新检测」不受影响；连接动作本身幂等。
  ctx.inject(['remote.llm', 'remote.settings', 'remote.credentials'] as never, (scope: unknown) => {
    connectProviderOperations(scope as unknown as ProviderOperationScope)
  })

  // 虚拟屏 tab 与终端九键条（迁移自旧 dsh-android-vdisplay 的共享 UI）。
  // 九键条必须随客户端装配挂上，不能等虚拟屏 tab 被打开——它是侧栏终端的功能，也用于
  // 「AI 在虚拟屏上操作、用户看终端」的常规路径。旧插件的 HTTP 状态端点与 controlExec
  // 执行面不随之迁移；这里只注册展示面，状态源是原生 androidBridge。
  ctx.inject(['slots', 'sidebarRight'], (scope) => { applyVirtualScreen(scope) })
}


// issue #960 文案止损：自定义 provider 卡片的提示。
// 刻意把 import 放在**文件末尾** —— ESM 的 import 会被提升到模块初始化前执行，语义不受位置影响；
// 放这里可以让上面所有既有符号锚点行号一个都不动（插在 import 区会让 `export function apply` 整体下移，
// check-code-map 判 bad-anchor-content）。
import { CustomProviderHint, CUSTOM_PROVIDER_NS, LOCALE_NS as providerHintNS, zh as providerHintZh, en as providerHintEn } from './models/provider-hint.tsx'
import { sessionCwd } from './mobile/session-cwd.ts'
import { SidebarFileActionMenu, resolveFileTabPath } from './mobile/sidebar-file-actions.ts'
import { SIDEBAR_FILE_ACTIONS_CSS } from './mobile/sidebar-file-actions.css.ts'
import { zh as fileActionsZh, en as fileActionsEn } from './mobile/sidebar-file-actions.locales.ts'
import { DocumentExternalMenuAction } from './mobile/DocumentExternalMenuAction.tsx'
import { FilePathCopy } from './mobile/file-path-copy.ts'
import { FILE_PATH_COPY_CSS } from './mobile/file-path-copy.css.ts'
import { zh as pathCopyZh, en as pathCopyEn } from './mobile/file-path-copy.locales.ts'
import { CustomProviderEntry, LOCALE_NS as providerEntryNS, zh as providerEntryZh, en as providerEntryEn, connectProviderOperations, type ProviderOperationScope } from './models/provider-entry.tsx'

/** Keep the slot registration synchronous and suspend only the selected panel body. */
function lazyPanel<Props extends object>(load: () => Promise<{ default: (props: Props) => ReactElement }>) {
  const Panel = lazy(load)
  return (props: Attributes & ComponentProps<typeof Panel>) =>
    createElement(Suspense, { fallback: null }, createElement(Panel, props))
}

function LinuxPanelIcon({ size }: { size: number }) {
  return createElement(IconCodeOutlineMedium, { size })
}

const DevSection = lazyPanel(async () => ({ default: (await import('./dev-section/DevSection.tsx')).DevSection }))
const PhoneControlSection = lazyPanel(async () => ({ default: (await import('./dev-section/phone-control.tsx')).PhoneControlSection }))
const NotifySettingsSection = lazyPanel(async () => ({ default: (await import('./dev-section/notify-settings.tsx')).NotifySettingsSection }))
const ApkUpdateSection = lazyPanel(async () => ({ default: (await import('./dev-section/apk-update.tsx')).ApkUpdateSection }))
const LazyLinuxEnvironmentSection = lazyPanel(async () => ({ default: (await import('./linux-environment/LinuxEnvironmentPanel.tsx')).LinuxEnvironmentSection }))
const LazyLinuxEnvironmentPanel = lazyPanel(async () => ({ default: (await import('./linux-environment/LinuxEnvironmentPanel.tsx')).LinuxEnvironmentPanel }))
const AboutSection = lazyPanel(async () => ({ default: (await import('./mobile/about-section.tsx')).AboutSection }))

function LinuxEnvironmentSection({ close }: { close(): void }) {
  return createElement(LazyLinuxEnvironmentSection, { close, downloads: linuxDownloads })
}

function LinuxEnvironmentPanel({ close }: { close(): void }) {
  return createElement(LazyLinuxEnvironmentPanel, { close, downloads: linuxDownloads })
}
