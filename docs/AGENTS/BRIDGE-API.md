# BRIDGE-API.md — 当前桥与通道说明

## 屏幕避让

主页面通过 `androidBridge.getFullScreenDisplay(): boolean` 读取真全面屏模式，默认关闭。
`setFullScreenDisplay(enable: boolean): boolean` 返回保存后的值，通知窗口重新分发安全区。
开启时只忽略挖孔预留，仍避让可见系统栏和输入法。沉浸式状态栏开关独立控制状态栏显隐。
控制台沿用此偏好，通过 `__consoleInsets(top, bottom, ime, left, right)` 更新布局。
控制台的 xterm 实例仅在浅色主题启用字形对比度校正（ANSI 索引色与 RGB）；随主题变化复算，不更改转发的 PTY 字节。

## fx2 插件特权服务边界

公共 `execAdbShell`、`execAdbLine`、`controlExec` 已被删除，旧插件特权面不复存在。现行特权通道只有 phone-control 的 `shExec`、`rootExec` 与 `termuxExec`：Rust `shell_policy.rs` 先做词法准入（`shExec` 只放行只读查询，写命令、重定向与命令替换一律 `shell-command-denied`），Kotlin `NativePrivilegeExecution` 再紧邻调用前复查 `authorize`。`rootExec` 与 `shExec` 各走独立授权，不存在一次授权复用两条通道。

这不是同一 Node 进程内恶意插件的沙箱：会话对象和插件装配仍属于既有信任边界。壳侧屏幕范围校验继续保留，由原生计划与 `ScreenScopePrefs` 共同承担。

> 桥方法与签名以 AndroidBridge/BackGateBridge/consoleBridge 源码为准，计数由门禁现取；不沿用旧版数量。后文版本增量用于历史溯源，不能代表当前版本的构建或验收状态。

## 1. 信任与线程边界

工作区选择的 `requestAllFilesAccess()` 沿用原桥签名。Android 10 及以下改为请求普通存储权限；Android 11 及以上仍打开所有文件访问设置。旧系统 WebView 浏览接口 `/api/android/dir-pick/browse` 要求现有 pick token 与已投递的请求 ID。路径限制在当前用户公共存储；只有用户确认后才做读写探测并交给引擎。

主WebView只对精确受管引擎origin开放androidBridge与dshBackBridge；匿名BrowserHost网页不挂桥、不注入EngineAuth cookie/token。@JavascriptInterface运行在JavaBridge线程；涉及UI的调用必须marshal主线程且返回真实结算/超时，不把任务已提交写成已完成。bridge不存在、畸形/空回包均结构化拒绝。

| 通道 | 当前职责 |
|---|---|
| androidBridge | 用户设置/授权、目录选择、活动配置、窄BrowserHost与虚拟屏控制、通知、自检、console入口；AI能力由插件注册。 |
| dshBackBridge | setAvailable/getBackAvailable层栈信号；原生返回决策不接受网页任意Intent。 |
| consoleBridge | 仅本地console页面的输入/尺寸/退出等契约，不复用BrowserHost网页桥。 |

The native console callback `window.__consoleInsets(top, bottom, ime)` uses CSS pixels. `top` and `bottom` are system-bar insets; `ime` is the keyboard overlap still inside the WebView after native resizing, not the raw keyboard height. The page preserves navigation padding and subtracts only the remaining overlap once. Native geometry and page-layout regressions cover resized and unresized views.
| 壳↔引擎 | 精确受保护 Android 路由、file-incoming 与通知 `$events`；手机控制不再走 HTTP 控制队列，改由应用私有 socket。本地 HTTP/TCP 探针仍用 NO_PROXY；回包须 lossless JSON。 |
| 插件↔壳 | `nativeSharedBridge`（仅 browser op）与 phone-control 的 `NativeClient`；会话权限与 native screen 范围由 Rust 在执行点复查，不因 UI 展示值推断授权。旧 `androidPrivilege`、`ControlCarrier`、`ControlPoller` 已删除。 |

## 2. 0.14.3 当前增量

### 2.1 Root状态、维护与结果

rootGrantState返回有效AI授权（raw switch且同意覆盖当前免责声明内容版本 DISCLAIMER_REVISION），rootAccessState仅读应用su状态，不触发弹窗。APK 升级本身不使同意失效；旧 consentVersionCode 只用于迁移。requestRootAccess显式发起有界真实UID检测，不保证管理器弹窗；setRootConsent(false)同时关开关。root Shizuku与显式su授权为替代路径，uid2000不是root。repairRootOwnership立即返回repair-started/repair-running，rootGrantState().ownership轮询结果。

ownership包含running/overdue/startedAt/completedAt/elapsedMs/operation/result?/lease?；当前耐久lease未finish即保持pending、completedAt=0，旧result不能覆盖当前UNKNOWN。UID0派发前耐久commit，完整回执才finish；部分已确认helper信封可结算但不报修复成功。timeout/drain/read/cleanup/Binder未知阻止新派发/维护/启动，不fallback重放；同boot应用重启或resetShizuku不清lease，只有同epoch方案真boot变化可解除。详见 [Root维护契约](<dsh-mobile-apk/docs/AGENTS/ROOT-MAINTENANCE.md>)。

Shizuku v4以追加configuration()回读完整app UID/anchor，AIDL旧transaction不重编号；root执行点查真实UID和有效consent。每个pull/push chunk在RPC紧前复查，回包offsetFact=acknowledged-bytes、partial/noReplay是事实，不表示失败chunk毫无副作用。exec/capture回包保留exitTimedOut/drainTimedOut/cleanupIncomplete/truncated/readError/resultComplete/spoolReady；私有不完整capture不发布路径。

### 2.2 窄browserHostCommand与Session/tab归属

browserHostCommand(payloadJson)由MainActivity转交Activity拥有的BrowserHost.command；payload须受长度/词汇/session/uiTabId/tabId约束，action仅status/tabs/open/select/close/back/forward/reload。它不是任意JS、shell或controlExec通道。status/tabs不创建renderer、不抢UI舞台，返回available/browserAvailable/isolationAvailable/profileAvailable/profileReason/session/ownerSessionId/tabs/activeTabId/tabId及每页真实导航状态。available/browserAvailable只表示浏览器本体可用；isolationAvailable=false、profileAvailable=false（如browser-profile-not-ready）只是隔离降级提示，原因码留在profileReason，不得把浏览器报成不可用；只有browser-profile-unsupported且无任何可建表面，或provider/renderer故障才进reason错误面。

模型浏览器通过原生控制通道访问独立工位。浏览器求值和回执共用会话限定的 tab ID，并校验标签实例和页面代次。状态操作返回 jsDiscardCount 和 lastJsDiscardReason。输入按原生期限执行。回执超时后先读页面状态，再决定是否继续操作。browser_get_text 默认读取整页，仅支持用 region 指定 CSS 像素区域。

模型controlOp捕获自己的Session/tab（包括modelTabId）供后续main-thread片段/异步回调，校验同一workspace/tab/view/generation，不依赖当时UI焦点。UI bounds/viewport/identity必须指定自己的Session/nativeTab/GUI occurrence，暂切上下文后恢复前台；陈旧hide/HMR detach不能盖掉邻页。identity、viewport、error、refs均per-tab。主状态旧入口为兼容面，不是0.14.3多Session查询真源。

BrowserHostProfile在新WebView任何settings、JS、load、attach-root前setProfile并getProfile确认非Default；失败或不支持MULTI_PROFILE即明确拒绝，不回Default。仅验证隔离后允许HTTP/LAN/loopback；3080受保护引擎origin默认仍拒，非profile调用仍拒loopback，匿名engine访问构造开关默认false。file/content/javascript/data/userinfo/未指定/link-local/metadata继续拒、TLS不override；profile拥有cookie/worker策略。limited profile clear不承诺彻底擦除IndexedDB/CacheStorage/worker注册。官方MIT UI、自定义真实tab-menu与native adapter不暴露主桥凭据。

Windows identity的native UA/JS platform/UA-CH分别选择Windows NT/Win32/Windows，UA-CH Chromium版本取实际应用UA优先；metadata不支持或设置失败如实返回未应用，不能声称桌面站点实测通过。

### 2.3 活动配置桥（#304）

exportConfig()/importConfig()/settingsPath()/exportSettingsDocument()现由MainActivity→EngineManager→SnapshotUserData接线，不再挂载legacy ConfigTransfer。settingsPath是当前configurationDocument：已有/已迁移web profile时指向cordis.patch.yml，未迁移且无patch才用legacy settings.yaml；.imported是历史marker，不是导出源，patch缺失不回factory/历史YAML。

exportConfig返回实际path与可能含provider密钥的共享目录警告hint；importConfig只读exports/config下匹配当前格式的文件、先保存.import-backup再原子替换。旧共享settings.yaml不覆盖已迁移patch；settingsDocumentExport是用户显式公共副本动作，不把private配置目录授予外部app。DirectoryPickerController仍在同名源码文件中承载SAF，未退役。

页面恢复由ForegroundPageRecoveryPolicy限定前台generation和一次quiet retry/recreate，不把destroyed WebView重新reload；Activity recreation重绑所有holder且保留userClosed/userShutdown，不重启共享引擎。新增fixture仅登记、未执行；详见 [外部测试需求](<docs/0.14.3-TEST-REQUIREMENTS.md>)。

### 2.4 tier-2 浏览器兼容档的渲染器契约（IBrowserRenderer，issue #540）

tier-2（`isolationTier=process-suffix`）把浏览器视图放在 `:browser` 进程，主进程经
`app/src/main/aidl/com/dsharnessmobile/shell/IBrowserRenderer.aidl` 驱动它。这份 AIDL 不属
`androidBridge`/`consoleBridge` 门禁面，但它是桥协议，签名与语义变更同样受本档约束。

| 方法 | 签名 | 语义边界 |
|---|---|---|
| `forwardMotion` | **`oneway void`**（`tabId, action, downTime, eventTime, x, y, pressure, size, metaState`） | 每帧触摸路径。oneway 的代价是**返回值语义丢失**：主进程触摸回调恒按「已消费」处理（一次 MOVE 回 false 会被系统当成手势结束，后续 MOVE 直接不再派发），投递结果不计入任何 UI 线程。合帧在渲染侧 `MotionCoalescer`：DOWN/UP/CANCEL 保序保留、连续 MOVE 只留最后一条、队列上限 64 且溢出优先丢最老的 MOVE。改前是同步 `boolean` + 渲染侧 `FutureTask.get(10s)`，一次滑动 20 余次同步 Binder 往返，渲染主线程忙时把主进程主线程一起挂住（issue #540）。 |
| `dispatchTap` / `dispatchKey` | 保持 `boolean`（同步） | 一次性工具调用，返回值要如实报给模型，且不在每帧触摸路径上，因此不走 oneway。 |
| 其余（`start`/`ensureTab`/`loadUrl`/`relayout`/`evaluateJs`/`capture`/`tabState`/`tabIds`/`flushCookies`/`clearBrowsingData`） | 同步回执 | 调用方需要「做了没有」的真实结算，选型理由同上。 |

### 2.5 悬浮入口形态设置与页面历史合同（2026-11-13续工）

| 方法 | 当前签名与返回 | 边界 |
|---|---|---|
| getOverlayEntryStyle | `getOverlayEntryStyle(): String`，ball或strip，默认ball | trusted顶层引擎页专用；返回偏好，不证明浮窗在场 |
| setOverlayEntryStyle | `setOverlayEntryStyle(style: String): String`，返回写后读回值 | 只接受精确ball/strip，非法值不写；复用overlay_display.entry_style，UI变更marshal主线程通知v2；不启用overlay、不改变entry_ui_v2默认false、不触碰旧启用开关 |

[AndroidBridge](<app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt>)→[MainActivity](<app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt>)→[OverlayV2.onEntryStyleChanged](<app/src/main/java/com/dsharnessmobile/shell/OverlayV2.kt>)；[DevSection](<dsh-client-ui-responsive/src/client/dev-section/DevSection.tsx>)在原浮动入口开关旁提供中英双语选择，getter/setter缺失、畸形值、拒写不乐观置位。顶部卡片不再提供X/形态/隐藏按钮；手势与设置同源偏好，不是第二套入口。picker租约期间不重建入口，延后配置收敛需单独验证。

页面历史不是新增JavascriptInterface：原受控OverlayPageHost.state读取公开SessionBinding.eventSource，transcript合同为role=user/assistant/tool，工具字段toolName/arguments/result/state及truncated；字段与全JSON UTF8共享上限、真实配对和安全渲染唯一细节见[设计§5.5](<docs/overlay-refactor-2026-11/design.md>)。debug UI快照仅既有debuggable诊断面，不注册模型工具、不作为可信业务输入。新增桥必须跑对称门禁，源码/静态绿不替代设备验收；**CURRENT VERIFICATION PENDING**。

### 悬浮窗页面宿主

原生通过 [OverlayPageHost.kt](<app/src/main/java/com/dsharnessmobile/shell/OverlayPageHost.kt>) 求值 [overlay-host.ts](<dsh-client-ui-responsive/src/client/mobile/overlay-host.ts>)。附件状态来自浏览器草稿和上传存储。预览、删除和重试都校验会话及附件 ID。预览按点击回传单张有界 JPEG，附件栏默认使用本地 SVG。上传完的文件和图片以存储凭据提交。原生发起附件发送时提供操作 ID，可用 operation(id) 核对原操作。

卡片历史按当前会话读取公开事件窗口。history("older", sessionId) 在本地窗口内分页，必要时触发上游 loadOlder()。history("latest", sessionId) 回到最新页。每页最多 40 条，序列化后的历史 JSON 最多 24 KiB。

## 3. 历史增量（不作为当前构建或验收证据）

## 0.13.3 W2/W3/W10 桥协议增量

- MuxClient：`/api/remote.mux` + `$events` 流（waterfall/emit/ready 帧）——grep `remote.mux`
- EngineAuth：`/api` 全前缀浏览器 Cookie（P0 token 交换 / P1 自 mint）——grep `EngineAuth`

## 0.13.5 W4 桥协议增量（设备控制授权面）

- `a11yStatus()`：无障碍控制通道状态 JSON `{enabled,systemEnabled,label,sdk,restrictedSettingsApplies,hint,tokenConfigured}`（壳侧 `DeviceControlService.statusJson`）。`enabled` 沿用既有含义，指应用当前持有服务连接；`systemEnabled` 指系统允许列表是否包含本服务，查询异常为 null，旧桥不提供此字段。设置页可见时每 3 秒刷新无障碍状态。已允许但未连接不等于被系统限制或崩溃；`restrictedSettingsApplies` 只表示可能需要设置指引，不代表已探测到限制。
- `openA11ySettings()`：官方 Intent `Settings.ACTION_ACCESSIBILITY_SETTINGS` 跳系统无障碍页（失败回退 `ACTION_SETTINGS` + Toast 引导）。
- `unlockRestrictedSettings()`：Android 13+ 一键解锁受限设置（`appops set <pkg> ACCESS_RESTRICTED_SETTINGS allow`，**0.14.0 起走 Shizuku 特权 shell**——内置 adb 已退役，旧文写的「壳侧 ADB 通道」是遗留措辞；未授权/未就绪失败关闭，返回 `{ok,message}`）。
- 引擎侧只读状态端点 `/api/android/privilege/status` 新增 `control:{a11yEnabled,queue,tokenConfigured}` 与工具 `android_privilege_status` 的 `gates`/`control` 字段。

## 0.14.9-preview 增量（悬浮球隐藏态与边缘召回条——块J，2026-09-28）

> **桥面零变更**：本块不新增/不改任何 `androidBridge` 方法与控制 op（`check-bridge-symmetry.mjs`
> 与 `check-control-ops.mjs` 不受影响）。它是**壳侧 UI 行为**：用户从展开面板里点 `隐藏`，
> 球与光环离屏，屏缘留一条召回条。详档 `docs/0.14.9-preview-OVERLAY-BALL-HIDE.md`。

- **入口**：展开面板顶行（会话选择行）`隐藏` 文字入口（`tag=overlay-hide-entry`、
  `contentDescription="隐藏悬浮球"`、热区 44dp）→ `OverlayService.hideBall()`。
  与 `✕ 收起面板`（`contentDescription="收起面板"`）**并列但语义不同**：✕ 只收面板（球还在），
  隐藏是球离屏。桥面没有「隐藏」这个开关——设置页开关仍是唯一的**持久化**启停面。
- **隐藏**（`hideBall`）：`hidePanel()` → `wm.removeView(rootView)` / `wm.removeView(haloView)`
  → `OverlayRecall.show(球最后位置)`。**不是** alpha=0 / visibility=GONE / FLAG_NOT_TOUCHABLE：
  overlay 窗口的命中矩形 = 窗口矩形，前两种会留下 34dp 隐形触区（0.13.2「互吞」同形），
  第三种要改球窗 flags，而「球窗尺寸/标志全程不变」是 F8 硬约束。见坑 328。
- **召回**（`recallBall`）：收条 → 光环窗、球窗**按 F8 z 序**（先光环、后球）重新 `addView`
  → 球落在条所在的那条边（落点由纯函数 `recallBallPlacement` 给出，与 `clampBallPos` 同边界）。
- **窗口面**：常态仍是 3 个 overlay 窗口（球/光环/面板）；隐藏期间多出**第 4 个**（召回条，
  `TYPE_APPLICATION_OVERLAY` + `NOT_FOCUSABLE` + `NOT_TOUCH_MODAL`，8×44dp，窗口尺寸=可视尺寸）。
  它**只在隐藏期间懒建**（`buildRoot` 的 `wm.addView` 计数仍为 2，`CallSiteContractTest` 的
  I-A2 窗口计数不变）——所以任何「按窗口数做判据」的脚本都不受影响。
- **服务语义**：隐藏**不停服务**（探活 / MuxClient / live 流照常），所以 `OverlayController.isEnabled`
  （偏好 ∧ 权限 ∧ `OverlayService.instance != null`）在隐藏态仍为 true——这不是 ST-02 的
  「显示开、事实不在」不一致：服务确实在场、召回条确实可见。
- **不落盘**：隐藏态是 `OverlayService.hidden` 这个普通内存字段（只在主线程读写），无 prefs 键；
  进程重建/服务重启即回位。长期不可见请走设置页开关（那条路才持久化）。

## 0.14.2 增量（Shizuku「重置链接」——P1，2026-09-26）

> 背景：现场报障 —— Shizuku 已授权、通道一度「可创建」，随后跳成「需要准备」，**重新授权与重启 App 均无效**。
> 「App 重启无效」排除了「进程内标志位脏了」（那会被重启清掉），指向 **Shizuku 侧的 UserService 实例已僵尸化**。
> 既有 `readyService` 文案早就写着「在设置页「手机控制」重新连接 Shizuku 会重启 UserService（无需重装）」，
> 但那条路此前**并不存在**。本节是该承诺被真正实现后的桥面增量。

| 方向 | 方法 | 位置 | 说明 |
|---|---|---|---|
| 页面 → 壳 | `resetShizukuConnection()` | `AndroidBridge.kt`（`@JavascriptInterface`）→ MainActivity `onResetShizukuConnection` → `ShizukuTransport.resetConnection(context)` | 用户显式「重置链接」。**非阻塞**：本方法在设置页每次点击上同步执行，**绝不 await 新绑定**（与 `kickBind` 同纪律），重置后的收敛交给既有 2s 轮询 + `kickBind`。**写后回读**：返回 `ShizukuTransport.status()` 的 status JSON（`ok/installed/running/granted/bound/binding/bindAttempts/bindAgeMs/lastError/code/guidance`），页面据此如实展示，**不承诺「已修好」**——能否恢复取决于 Shizuku 服务本身是否还在运行 |
| 同上（连接回收） | — | `ShizukuTransport.resetConnection` | 立即作废当前连接代次与等待锁，清空本地服务引用并使 caps 缓存失效；在主线程先 `unbindUserService(remove=false)` 注销 SDK 连接缓存，再 `remove=true` 移除远端。超时走同一回收路径。每次新绑定有独立回调，旧代次回调不会覆盖新连接。`ok=true/reset=true` 表示重置已提交，是否就绪仍看 `bound/code`。 |
| 同上（新增结构化 code） | `ShizukuBindCodes.RESET` = `shizuku-user-service-reset` | `ShizukuBindState.kt` | 语义边界：既有四个 mutator 描述「一次尝试的结果」，`onReset()` 描述「用户主动放弃当前通道」——它不假装连上也不假装失败，而是回到「尚未发起」的可重试起点，并让 UI 如实说「已重置」而不是「正在建立」 |
| 同上（页面消费） | — | `dsh-client-ui-responsive` 手机控制「刷新状态」同行新增「重置链接」 | 复用既有 `settleLinkCall` 结算口径，**不新造口径、不新增定时器**（沿用既有 2s 轮询） |

**计数**：`@JavascriptInterface` 方法数一律由 `scripts/check-bridge-symmetry.mjs` 从源码现取，本节不写死数字。
**门禁面（已更新）**：`check-bridge-symmetry.mjs` 现扫**三个** surface —— `androidBridge`、`backGateBridge`、**`consoleBridge`（0.14.2 新纳入；此前该桥面的方法不在任何门禁面）**。各 surface 的方法与成员数一律由门禁从源码现取（`node scripts/check-bridge-symmetry.mjs` 的输出行），本节不写死。

## 0.14.2-fx-2-root.1 增量（AI root 权限授权开关——issue #262 方案 A，2026-09-30，本地变体）

> 背景：issue #262（feature 登记）——已 root 设备上把设备完全开放给 AI 前需要一个**策略门 + 免责确认门**。
> 已确证前提：root 能力来自「Shizuku 服务端以 root 启动」（通道身份 uid=0），**开关不授予任何能力**；
> 探测判据必须用**通道身份**而不是「设备是否 root」（已 root 但 Shizuku 以 ADB 启动 ⇒ 通道只有 uid 2000，置灰）。
> 审计前置（`ControlAudit` result 三态化）已于 0.14.2 G-7 修复，本增量直接落地。

| 方向 | 方法 | 位置 | 说明 |
|---|---|---|---|
| 页面 → 壳 | `rootGrantState()` | AndroidBridge → RootGrant.state | `granted` 是有效授权（raw switch 且同意覆盖当前免责声明内容版本 `RootGrant.DISCLAIMER_REVISION`，**不是** APK versionCode）；`channelRoot` 与显式授权的 `rootGranted` 是替代 root 路径；`ownership={running,overdue,startedAt,completedAt,elapsedMs,operation,result?,lease?}` 回读共享维护。未知通道/状态不猜权限。 |
| 页面 → 壳 | `setRootGranted(on)` | AndroidBridge → RootGrant.setGranted | root Shizuku 或显式 su 授权在场，且同意覆盖当前免责声明内容版本才允许开启；关闭永远允许。重新同意不自动复活未生效的旧开关。返回真实写后状态与拒绝码；应用 root 检测是独立显式动作。 |
| 页面 → 壳 | `setRootConsent(on)` | AndroidBridge → `RootGrant.setConsent` | 「已阅读」确认写面。勾选 = 同意并**绑定免责声明内容版本**（`DISCLAIMER_REVISION`；0.14.7 起 APK 升级不再失效——用户实测「root 免责声明每次更新怎么都会掉」的修复，只有声明内容修订才需重新确认；旧键 `consentVersionCode` 只读迁移）；**取消勾选即撤销同意并同时关闭开关**（issue 用户指定语义，不留矛盾态） |
| 页面 → 壳 | `openRootDisclaimer()` | AndroidBridge → MainActivity `onOpenRootDisclaimer` → `LocalDocs.open` | 免责声明文档通道：APK 内 assets（`docs/root-disclaimer.html`，离线/随版本/不可远端替换）。**不复用 [ExternalLinks]**（其 classify 只允许 https），新开同形本地通道：页面只传 key（固定 `root-disclaimer`），登记表在壳侧 `LocalDocs.kt`。应用内 AlertDialog+WebView 渲染 |
| 同上（承重墙：策略门） | — | `ShizukuTransport.rootGateRefusal` + `readyService`/`runController` 入口 | 通道 uid==0 且未授权 ⇒ 特权执行面（runShell/pullFile/pushFile/removeRemote/runController）**整体 fail-closed**（code `root-grant-required`）。不做按 op 分类的假隔离（issue 已确证 uid 0 下 shExec 任意 shell，白名单挡不住引号逃逸） |
| 同上（页面消费） | — | `dsh-client-ui-responsive` 手机控制 Shizuku 区块下方 | 开关 + 「已阅读」复选（带蓝色超链接开免责声明）；非 root 通道：开关置灰 + **红字「无法在未 root 的设备上赋予该权限」**（用户指定文案，逐字） |

**计数**：方法数由 `scripts/check-bridge-symmetry.mjs` 从源码现取（四方法 Kotlin/TS 两侧同批声明，无需登记 kotlinOnly）。

## 0.14.2-fx-2-root.2 增量（应用级 root 授权面 + 属主自愈，2026-09-30，本地变体）

> 背景（主人两问换来）：①「这个开关应该调用一下 root 弹窗，并且检测 root 是否授权，如果没有，请写好引导去 Root 管理器，授予 root」；
> ②「为什么要弄 shizuku 的事情我们不是做 root 适配吗？」——issue #262 的设计建立在 Shizuku 上（其测试机 su 不可达），
> 而本机 **su 可用**（KernelSU）⇒ root 能力不该押在「Shizuku 已装+在跑+已授权+服务端为 root」四件事上。
> 另有一条实测缺陷：**Shizuku 授权请求此前只在后台路径自动发起**，而 `requestPermission` 需要前台 Activity
> ⇒ 静默失败（管理器「应用管理」列表里根本没有本应用、状态恒 denied，用户没有任何可点的授权入口）。

| 方向 | 方法 | 位置 | 说明 |
|---|---|---|---|
| 页面 → 壳 | `rootAccessState()` | AndroidBridge（默认实现钉真源）→ `RootAccess.state` | 应用级 root 授权**纯读**面（**永不触发弹窗**）：`suExists/suPath/state(unknown\|requesting\|granted\|denied\|timeout\|no-su)/uid/granted/requesting/manager{package,label,installed}/guidance` |
| 页面 → 壳 | `requestRootAccess()` | AndroidBridge → `RootAccess.requestGrant` | **显式检测/请求 root 授权**：后台 `su -c id` 取一次真实身份。★**多数管理器不会因此自动弹授权框**（除 Magisk 外得用户自己打开管理器授予，2026-09-30 主人指正）⇒ 本方法只承诺「取一次真实身份并如实回报」，不承诺弹窗。非阻塞（立即返回 `request-started`，结果靠 2s 轮询收敛）；**幂等**（在飞时不重复起）；25s 有界超时，超时如实回 `timeout`（**不是拒绝**） |
| 页面 → 壳 | ~~`openRootManager()`~~ **已移除**（2026-09-30 主人指正） | — | **不做「打开 Root 管理器」入口**：各家管理器包名/入口不一（KernelSU / Magisk / APatch 之外还有 SukiSU 等分支，部分 ROM 甚至没有管理器 App）⇒ `getLaunchIntentForPackage` 不保证拿得到入口 ✗；而"能刷 root 的用户自己会开管理器" ✓ ⇒ 改为**诚实引导**（识别到管理器就报它的名字，识别不到就说"你使用的 Root 管理器"）。`rootAccessState` 保留 `manager{package,label,installed}` 只读字段供展示 |
| 页面 → 壳 | `repairRootOwnership()` | AndroidBridge → RootOwnershipJobs.request | 立即返回 `repair-started`/`repair-running` 与维护状态，不表示已修好；既有 `rootGrantState().ownership` 轮询真实 `result`。固定本应用维护不受 AI 开关约束，无任意命令入口；完整/部分/未知结果分别显示。 |
| 页面 → 壳 | `requestShizukuPermission()` | AndroidBridge → MainActivity → `ShizukuTransport.requestPermission` | **显式请求 Shizuku 授权**（UI 线程 + 前台 Activity；后台自动请求落不到用户眼前——实测管理器列表里没有本应用）。返回写后回读 status + `requested` |
| 同上（su 直连） | — | `RootAccess.execRoot` + `RootAccess.execPrivileged` 的独立授权 | 只有确知未派发的通道不可用才回退一次，且须有效 AI consent 与 su 授权；root-policy refusal、命令 exit≠0、超时、Binder/派发后结果不明不重跑。AIDL `PROTOCOL_VERSION = 6`：v4 起 `configuration()` 确认完整 app UID/anchor 后才派发，旧或未确认服务拒绝。旧 `ShellOps.canFallbackBeforeDispatch` 已随文件删除，回退判据在 `RootAccess` 内。 |
| 同上（启动路径） | — | EngineStartFlow / EngineService / GuidePageRenderer | Activity 与前台 Service 的后台 worker 在快照事务恢复、fresh 判定和 Node 启动前调用共享单飞机制；相近启动复用5s内结算，未知结果延后启动，不重复派发。失败相位只在完整结果时报告完成，部分失败与未知明确提示。旧 head 的真机证据不能替代维护者修订后的验收。 |

## 0.14.1 增量（Shizuku 引导面与外部链接通道，2026-09-22）

> 背景：0.14.1 UI 审查发现设置页「手机控制」的 Shizuku 区块**读的是 `vdisplayStatus()`**——
> 标题写「Shizuku 特权通道」，内容却是虚拟屏状态码与 displayId；而插件下发给模型的引导语是
> 「到设置页「手机控制」安装、启动并授权 Shizuku」，那一页却一个入口都没有（死循环）。
> 本节是补上入口之后的桥面增量。

| 方向 | 方法 | 位置 | 说明 |
|---|---|---|---|
| 页面 → 壳 | `shizukuStatus()` | AndroidBridge → MainActivity → `ShizukuTransport.kickBind` + `status` | Shizuku 特权通道**真实状态** JSON：`ok/installed/running/granted/bound/binding/bindAttempts/bindAgeMs/lastError/connectFailures/startFailed/retryAfterMs/diagnostics/code/guidance`。**读路径自带自愈**（已装+已运行+已授权而未绑定时发起一次后台绑定并立即返回，下一次 2s 轮询收敛；绝不阻塞 UI 轮询路径）。页面的「打开 Shizuku」是否可点由 `installed` 决定——该键 0.14.8 起的口径是「任一已知管理器包在场 **或** Shizuku API binder 可达」。**能力门在 0.14.8 起只看 `running`（binder 连没连上）**：`installed` 退化为「包名在场」的引导事实（决定按钮可点与 `shizuku-absent` / `shizuku-not-running` 文案分流），不再单独否决任何能力——分支实现（Stellar 等）只满足 binder 面。0.14.9（#471）起：连续 3 次启动失败后 `startFailed=true`、`code=shizuku-user-service-start-failed`；`connectFailures` 为连续失败次数，`retryAfterMs` 为下一次自动重试倒计时（指数退避 15s→300s，只约束 `kickBind` 自动重试，不挡用户显式动作），`diagnostics` 为壳侧截取的有界 logcat 片段（识别 `LoadedApk.makeApplicationInner` NPE 时引导降级 Shizuku 13.5.4 或改 ADB 通道） |
| 页面 → 壳 | `openShizukuManager()` | AndroidBridge → MainActivity → `ExternalLinks.openShizukuManager` | 拉起 Shizuku 管理器界面：按 `SHIZUKU_MANAGER_PACKAGES` 逐个候选包 `getLaunchIntentForPackage`（官方 `moe.shizuku.privileged.api` + 分支实现 `roro.stellar.manager`，不硬编码 Activity 名）。全都拉不起来 → `{"ok":false,"reason":"not-installed"}`；**不做任何隐式安装/授权**（授权只能由用户在管理器内完成） |
| 页面 → 壳 | `openExternalLink(key)` | AndroidBridge → MainActivity → `ExternalLinks.open` | 外部链接的唯一出口。`key ∈ {shizuku-download, shizuku-tutorial}`，**URL 表在壳侧 `ExternalLinks.kt`，页面不传 URL**（页面内容按不可信处理，避免把「拉起任意 Intent」的能力交给页面）。两个 key 共用同一条通道。返回 `{ok, reason?}`，reason ∈ `unknown-key` / `insecure-url` / `no-handler` / 异常类名；登记值一律 https |
| 同上（页面消费） | — | `dsh-client-ui-responsive/src/client/dev-section/phone-control.tsx` | 「下载 Shizuku」与「点击查看教程」→ `openExternalLink`；「打开 Shizuku」→ `openShizukuManager`（未安装时禁用）；受限设置解锁 → `unlockRestrictedSettings`（0.14.1 前该桥方法**零页面调用点**） |

## 0.14.1 增量（通知落点与自检面——批 4，2026-09-22）

> 背景：0.14.1 UI 审查发现整族通知是**单向公告板**——`contentIntent` 一直在写 `dsh.notify.*`
> extras 而全仓没有读取者、`MainActivity` 连 `onNewIntent` 都没有；同时 `selfCheck` 与两个系统设置
> 深链在页面侧零调用点（「系统已降级，应用无法调回」这句用户永远看不到）。另外
> `cat.question` / `cat.approval` 被关掉时通知被**丢弃**，而引擎侧提问/审批**没有超时**
> ⇒ 任务永久挂起（用户看到的是「AI 不动了」），已改为「静默投递」。

| 方向 | 方法 | 位置 | 说明 |
|---|---|---|---|
| 壳 → 页面 | `window.__dshOpenSession(sessionId): boolean` | `dsh-client-ui-responsive/src/client/mobile/notify-landing.ts`（`apply` 里挂到 window） | 通知落点的**页面半**：切到目标会话。契约 = **同步返回 boolean**（true 已确认切换 / false 未切过去），壳侧 `MainActivity.deliverNotifyRoute` 依 evaluateJavascript 回执给可见提示。判据不做事后无验证的成功声明：未加载的会话先 `open()` 再回头确认 `scope()` |
| 页面 → 壳 | `notifySelfCheck()` | AndroidBridge（默认实现读 `ShellAppContext`）→ `NotifyCenter.selfCheck` | 每渠道**系统实际状态**（enabled/importance/是否被降级）JSON。默认实现钉在真源上、不依赖 MainActivity 传参（漏接线这一失效形态从结构上消失） |
| 页面 → 壳 | `openNotifyAppSettings()` | AndroidBridge → MainActivity → `NotifyCenter.appSettingsIntent` | 系统「本应用通知设置」深链；返回 boolean，false = 该 ROM 无此页（页面如实提示，不假装拉起过） |
| 页面 → 壳 | `openNotifyChannelSettings(channelId)` | AndroidBridge → MainActivity → `NotifyCenter.channelSettingsIntent` | 渠道级深链；channelId 来自 `notifySelfCheck` 回执 |
| Page → shell | `getNotifySetting("")` | `NotifyCenter.settingsSnapshot` → `notify-settings.tsx` | The snapshot includes `notificationsEnabled` and `permissionGranted`. The settings page reads both on entry and foreground return. Older shells lacking either field show an unavailable status unless a returned flag explicitly denies notifications. Channel diagnostics remain behind the troubleshooting section. |
| 壳侧语义变更 | — | `NotifyCenter.Face.interactive` | 交互类（question/approval）类别关闭 ⇒ **降级为静默渠道**（不弹窗不响铃、仍投递、仍可作答），不再 `return DISABLED`；非交互类（report/todo/silent）才允许丢弃 |
| 壳侧载荷修正 | `dsh.notify.*` extras | `NotifyCenter.EXTRA_KIND / EXTRA_TARGET_SESSION / EXTRA_TARGET_AGENT` | 旧实现把 `sessionId` 与 `agentId` **依次写进同一个 key**（后写覆盖先写）。现按键语义拆开，读取者 = `MainActivity.consumeNotifyRoute` / `onNewIntent` |

## 0.13.7 增量（追上游 dsh 0.1.5，2026-09-10）

> 本节为本轮桥面变更的权威增量；上行各表仍是 0.13.3-0.13.6 的行号锚点，未逐行重排。

| 方向 | 方法 | 位置 | 说明 |
|---|---|---|---|
| 页面 → 壳 | `openPathChooser(path, mode)` | AndroidBridge.kt（新增）→ MainActivity `onOpenPathChooser` → PathOpen.kt `openChooser` | 系统「打开方式」选择器；返回 JSON `{ok, reason?}`（not-exists / not-allowed / no-handler / uri-failed / 异常摘要）。mode=`folder` 视为目录 |
| 同上（允许面） | — | PathOpen.`isChooserAllowed`（0.13.7 追加；issue #1571 收窄） | 允许面 = FileIncoming 的 canonical 白名单（`files/home/.dsh/workspaces`、`files/home/tmp`、`files/usr/bin`、外部存储 `Documents/dshdata/`）**并上用户经系统目录选择器亲手授予的目录**（`persistedUriPermissions`，即外部工作区那一条）。0.13.7 曾把**整个外部存储根**并进允许面（`file_paths.xml` 的 `<external-path name="external_shared" path="." />`），而三个 `@JavascriptInterface`（`openFileExternal` / `shareFile` / `openPathChooser`）的门禁只要求顶层帧是引擎 origin，`BridgeOriginGuard` 又为同源 HTML artifact 预览帧放行——一段 artifact HTML 就能把 `/storage/emulated/0/Android/data/<别的应用>/files/token.db` 交给系统分享面板或外部阅读器。#1571 起该映射与运行时那一支一并删除，判据收在 `ChooserAllowlist`（纯函数，可单测）。**引擎/插件驱动**的「文件提及 → 外部阅读器」（`openNativePath` → `FileIncoming.openWithExternalReader`）仍只走严格白名单，不因这条放宽；应用私有区其余部分（含 `.credentials.yaml`）永不进选择器 |
| 页面 → 壳 | ~~`downloadDebugLogs()`~~ | 已删除（AndroidBridge/MainActivity/DebugLogExporter.kt） | 「导出调试日志」整链退役；日志仍按天落盘（设置页开关不变） |
| 页面 → 壳 | ~~`pickImage(callbackId)`~~ | 已删除（AndroidBridge/MainActivity/ConfigTransfer 图片桥） | 上游 0.1.5 自带附件入口（回形针 → 系统文件选择器 → 官方上传接口）替代 |
| 页面 → 壳 | ~~`pickFilePath(callbackId)`~~ | 已删除（AndroidBridge / MainActivity / ConfigTransfer 的 SAF 文档选择链 + 页面 `onFilePicked`） | 0.13.7fx-1 退役：`@` 文件引用回到上游原生菜单（`ui-input-trigger` + `ui-reference`，候选限定在会话工作区内），自建 `@路径` 桥不再需要 |
| 壳 → 页面 | ~~`window.__dshBridge.onImagePicked`~~ | 已删除（dsh-host-web-compat lib/index.js） | 同上 |
| 页面 → 壳 | `settingsPath()` | AndroidBridge.kt（新增）→ EngineManager.settingsDocumentPath() | 当前活动配置绝对路径（已迁移时为 web profile 的 `cordis.patch.yml`，未迁移才是 legacy YAML），空串 = 活动文档不存在。移动适配层用它把上游「打开配置文件」（本来走 mac/win/linux 原生编辑器，Android 必然失败，apk #152）改走系统选择器 |
| 页面（兼容插件） | `window.__dshOpenPath(path, mode)` | dsh-host-web-compat lib/index.js（新增） | 优先 `openPathChooser`，回退旧 `openNativePath`；聊天 mention 与工具行路径点击统一走它 |

JS interface count is checked from source by `scripts/check-bridge-symmetry.mjs`; do not retain the obsolete 0.13.x count after adding bridge methods.
`<input type=file>` 的 `onShowFileChooser` 通道保留（上游附件按钮依赖）。

## 0.14.0 施工增量（部分已随 0.14.0-preview 发布、部分仍未验收）

> 已随 0.14.0-preview（vc38）发布的桥面以 `release/v0.14.0-preview/notes.md` 为准；下表中
> BrowserHost 与虚拟屏两组方法属**发布后工作区施工**（未提交、未验收），ScreenScope 与
> file-incoming 已进入发布会话的验收记录。方法计数一律以 `check-bridge-symmetry.mjs` 从源码现取，
> 本节只登记语义。

| 方向 | 方法/通道 | 位置 | 说明 |
|---|---|---|---|
| 页面 → 壳 | `getScreenScope()` / `setScreenScope(scope)` | AndroidBridge → MainActivity → `ScreenScopePrefs` | 用户在「设置 → 手机控制 → 屏幕访问范围」选择「仅虚拟屏幕」`virtual-only`、「仅真实屏幕」`real-only` 或「全部开放」`all`。默认值和未知值均按 `virtual-only` 处理。模型工具没有写入入口。 |
| 页面 → 壳 | `getPhoneControlStatus()` / `setPhoneControlStatus(enabled)` | AndroidBridge → MainActivity → `PhoneControlCua` | 可信设置页读写主开关。`managed`、`enabled`、`connectorReady`、`accessibility`、`shell` 表示安装与连接状态。新壳另给 `supportsReal=true` 与 `scope`，创建虚拟屏前须与 `getScreenScope()` 再次核对，旧壳仅支持 `virtual-only`。API 低于 30 时 `realAccessibilityOnly=true`，此时 `scope` 保留用户选择，`connectorReady` 要求范围包含真实屏幕并且无障碍已连接。没有已授权的 Shizuku shell 时隐藏虚拟屏入口，已选全部屏幕的用户只能访问真实屏幕。仅授权虚拟屏时须由用户主动选择真实屏幕。 |
| 页面 → 壳 | `browserHostStatus/show/hide/reload/bounds/viewport/close/identity` | AndroidBridge → MainActivity → `BrowserHost` | Files 右栏的可信页面把 CSS stage bounds 与视口预设传给壳；第二 WebView 只覆盖该 stage（letterbox rect，不做 CSS 缩放），不挂 JavaScript bridge。`browserHostBounds` 可见挂载1000ms续租、4000ms过期隐藏；hidden/detach停止续租，普通几何消息仍去重。`browserHostStatus` 自 0.14.10 起带 `isolationTier`（`profile-api` = WebView 114+ 会话级隔离 / `process-suffix` = 旧 WebView 走 `:browser` 独立进程 + 数据目录后缀共享档案 / `unavailable`），`available` 与 `profileIsolation/profileName` 均按档位判定；tier-2 下会话共享一个 `dsh-browser-v1` 档案（与引擎 cookie/存储隔离），页签与控制语义不变。`profileIsolation` 取值域 = `isolated`（tier-1，会话级隔离）/ `process-shared`（tier-2，档案全 app 共享，**会话之间没有隔离**，issue #1575）/ `not-created`（档位可用但尚未 attach）/ `unavailable`；`browser_caps` 用同一判据。 |
| 页面 → 壳 | `vdisplayStatus/create/destroy/select/bounds/attachViewerSurface/forceDestroy` | AndroidBridge → MainActivity → `VdisplayController`/`VdisplayHost` | 建屏/销毁/选择/舞台几何与 viewer Surface 交接；`vdisplayLaunchSettingsProbe` 与 `backProbe` 不存在。模型侧 vd 工具已移入 phone-control，面板仍走这条桥。 |
| 页面 → 壳 | `dismissWebIme()` | AndroidBridge → MainActivity | 当前受信、前台 WebView 请求收起 Android 输入法。保持编辑器焦点，让上游菜单继续提交。壳侧在主线程核对当前页面再调用已有输入法控制器。 |
| 页面 → 壳 | `dshBackBridge.setAvailable/getBackAvailable` | BackGateBridge（独立 @JavascriptInterface 对象） | 旧版客户端回传层栈可用性。当前壳层用 `window.__dshNavigationBack` 获取实际处理结果，见 [WebUI 导航](WEBUI-NAVIGATION.md)。 |
| 引擎 → 壳 | 原生计划读 `dsh_screen_scope.xml` | Rust 控制器 + `ScreenScopePrefs` | 默认 `virtual-only`；显式 target 直接解析，不得被 selected 覆盖；旧 `androidPrivilege.screenScope/screenAccess` 与 manage 工具已删除。 |
| 引擎 → 壳 | `vdCreate/destroy/info/launchApp` | phone-control `NativeClient` → Rust 计划 → `NativeVdisplayExecution` → `VdisplayController.executeAuthorized` | 计划必须带 `virtual-N` 与已注册屏的 `generation`；授权门在 `createVirtualDisplay`/`release`/`remote am start` 紧前执行，不在 `ensureBound` 之前消费。`launchApp` 先回读 `displaysRunning`，包已在别的 display 即 `vd-launch-denied` 且 `executed=no`。 |
| 壳 ↔ 引擎 ↔ 页面 | file-incoming queue / claim / content / complete / clean | FileIncoming → dsh-android-file-open → ui-responsive | 五条 exact 路由全部受保护；队列状态只给 opaque entry metadata；成功导航后 claim 得进程内 ticket，再经同源 content 读取字节并交给上游 composer 形成未发送 generic file attachment。路径不进入页面或模型，重启不恢复草稿。 |
| 壳 ↔ 引擎 | 通知应答流 `$events`（streamId=`dsh-notify-responder`） | NotifyBridge ↔ MuxClient | 与悬浮球事件流独立；waterfall 投放通知、cancel 撤通知、`$events/result` 投递回答。 |

`VdisplayController` 已能建真实 VirtualDisplay（公开 `PUBLIC|OWN_CONTENT_ONLY|SUPPORTS_TOUCH`），并把
别名 `virtual-1` 映射到运行时 displayId；viewer Surface 重挂、实时多屏选择与 BrowserHost 视口的
设备回归仍未收口（见 `known-gaps.md`）。本节记录代码施工状态，不表示已通过设备验证。

## Linux 内部插件宿主（实验性 internal，默认不启用）

`dsh-android-linux-env` 提供惰性 Cordis 服务 `linuxPluginHost` 和 `/api/android/linux-environment/*`，不新增 Kotlin 桥方法或默认 Linux 工具。bootstrap 与 runtime 都是**我们自己的实验性内部插件**：随应用放入**内置（hard）插件目录**，但**默认不启用——存在不等于启用**。应用更新或插件新版本发布都不会启用它们，也不会重新启用用户停用的插件。「Linux环境」设置入口由 vendored bootstrap 的客户端条目注册（id `linux-environment`，见 `docs/AGENTS/modules.md`）——那是该分区的**唯一注册方**；壳侧 0.14.x 的同名分区已撤回（list 槽重复 id 会抛错），签名的 `/api/android/linux-environment/*` 路由与 `linuxPluginHost` 作为惰性宿主基础设施保留。只有 bootstrap 真的被启用（`linuxBootstrap` 服务在场）后入口才出现；停用后消失。

| HTTP | 路径后缀 | 语义 |
|---|---|---|
| GET | `status` | 只读 bootstrap 真源；未启用（无该服务）返回 503，客户端不注册入口。 |
| POST | `check` | `checkForUpdates({source:'manual'})`，只检查，不安装，不要求启用自动更新。 |
| POST | `install` | `confirmed:true` 后安装所选 `debian-minimal`，下载/摘要/解包/资产事务均由内部 bootstrap 负责。 |
| POST | `reinstall` / `uninstall` | `confirmed:true` 后委托内部 bootstrap，UI 先提示备份与数据移除。 |
| POST | `auto-update-on` / `auto-update-off` | `confirmed:true` 后只设置持久化偏好，不立即检查或安装。初始偏好关闭。 |

上述每条路由在读取请求体、访问 bootstrap 前执行 `authorizeMobileRoute`（connection 的同源会话优先，回环 control token 兜底），响应 `no-store`，错误方法 405；确认请求体限 1024 字节，操作并发返回 409。版本变化自动检查仅在内部 bootstrap 服务就绪（已启用）、已有安装基线、自动更新开启且当前 `DSH_APP_VERSION` 与基线不同时发起；同一应用版本的持久化尝试记录由 bootstrap 去重。无网络恢复/启动定时轮询。自动更新必须保持用户已经选定的启用状态与 runtime，不因新 Release 或应用升级启用插件、也不重新启用用户停用的插件。

bootstrap 调用 `linuxPluginHost.install({directory,entry='lib/index.js',config,enable})` 时，目录和入口 realpath 必须属于 `$DSH_FILES_DIR/linux-environment/plugins`（内部 bootstrap 现行布局为 `plugins/runtime/<sha256>`，宿主同时支持平铺与 `<name>/<version>` 两级）；宿主只动态导入 Cordis 插件并等待 fiber 激活，不复制下载/校验/解包实现，返回 **`{manager, rollback?}`**。`manager` 是**必需**项：bootstrap 按 `hostResult.manager ?? hostResult.service.manager ?? hostResult.service` 解析并要求其具备 `install()`/`uninstall()`，取不到即以 `The installed runtime plugin did not provide a runtime manager` 中止整次安装；宿主从激活作用域读出运行时插件 `ctx.provide('linuxRuntimeManager', manager)` 发布的那一份（并兼容 `apply()` 返回值路径），同时把它转发给 bootstrap 用于真正的 runtime 安装。`rollback()` 可选、由宿主拥有，bootstrap 在安装失败后调用它释放作用域。`enable` 由 bootstrap 传入但并不改变宿主行为（宿主不做启用决策）。失败、依赖未就绪或卸载时 dispose；版本替换先卸载旧 scope。`uninstall({runtimeId,directory,rollback?})` 仅释放 scope，资产清理由 bootstrap 的事务层拥有。`DSH_FILES_DIR` 已由 EngineManager 注入为 `context.filesDir`，缺失不使用 cwd 或外部共享存储回落。

`linuxPluginHost.isInjected({name?, runtimeId?, directory?})` 是**在场（presence）的只读权威**，返回 `{injected, active}`（含 `directory`）：接受显式 `directory`，或按单段目录名（拒绝分隔符与 `.`/`..`）查 `$DSH_FILES_DIR/linux-environment/plugins/<name>`，支持平铺与 `<name>/<version>` 两级并在多版本时优先取最新已验证目录；只读 stat/realpath，**不创建、不修复、不重新下载**，bootstrap 只能用它做只读判定。因此用户手工移除的 runtime 不会被新 Release 或新应用版本复活：显式查询未命中即返回在场 `false`（不回落到内存中已激活的目录），随后的 `install()` 以「not present in the injection directory」失败关闭；bootstrap 应随之持久化未启用并停止安装。跨出根目录的符号链接与越级目录名同样判为不在场。**在场不等于启用**：首次安装与自动更新都必须显式确认（`confirmed:true`，install/reinstall 还需 `activate:true`）后才调用宿主激活，宿主本身不发起任何启用。

`status` 归一映射同时接受 Bionilux 定稿字段（`installed/version/mobileVersion/autoUpdate/availableVersion/updateAvailable/updateBlocked/busy/operation/runtime/injectionActivated/enabled/pluginReleaseUrls/lastCheckAt/error`）与此前提案字段（`installedLinuxVersion/currentMobileVersion/autoUpdateEnabled/latestReleaseVersion/runtimeId/plugins.*.releaseUrl/lastError`）；`updateBlocked` 时不下发候选版本但保留不兼容原因，缺版本号显示 `unknown` 而不留空。自动检查门为「已安装 + `injectionActivated !== false` + `enabled !== false` + 开关开启 + 应用版本与安装时记录不同」，每个应用版本一次，由服务侧持久化去重。

### Linux 资产准备与安装任务

**为什么由宿主准备字节、而不是 bootstrap 自取**：`.tar.xz` 的解码在引擎侧没有实现（Node 的 zlib 不含 xz，本仓 node_modules 无任何 xz/tar 包），而宿主已有生产级的解包能力可复用；更要紧的是**引擎侧没有反向通道**调用宿主——壳侧是客户端，旧的长轮询设备控制队列（`ControlPoller` 与 `control-policy.ts`）已随原生切换删除；手机控制的私有 socket 在旧版和隔离入口要求 `danger-full-access`，托管 CUA 按会话策略逐次检查操作许可。安装 Linux 不依赖设备控制权限。客户端触发走 `@JavascriptInterface` 直连，不经过那条队列，也不需要新增任何引擎→壳能力。

| JS 桥方法（`androidBridge`） | 语义 |
|---|---|
| `linuxAssetPrepare(specJson)` | Accepts `{url, sha256, size, kind, source?}` and an optional `rootfsCandidate: true` for rootfs. The shell derives the staging location and returns `{ok, phase}`. Candidate preparation also returns a shell-generated `rootfsCandidate` ID. |
| `linuxAssetPrepareStatus()` | Returns `phase`, `code`, `detail`, `stagedPath`, `bytes`, `size`, `stage`, and `speed`. A candidate reports its `rootfsCandidate` ID and exposes no staging path. |
| `linuxAssetPause()` | 请求暂停当前资产下载；只在下载阶段接受，校验与解包期间返回 `false`。 |
| `linuxAssetResume()` | 使用当前资产原清单、摘要、大小及来源恢复下载，并复用 `.part` 文件中的已接收字节。 |
| `linuxInstallJob(action, payload)` | `start` 校验并原子持久化安装任务后排队；`status` 返回任务与当前资产进度；`pause` 请求暂停；`retry` 恢复暂停或失败任务。任务文件为 `linux-environment/install-job.json`。 |

`linuxInstallJob('status', null)` includes the release `version`, selected `runtimeId`, and the aggregate `totalBytes` and `availableBytes`. Available bytes count completed assets and the current asset's reported bytes, including reused data. They measure preparation against the manifest, and can reach the total before activation. Both the chat header and Optional resources read this status and keep download progress separate from environment activation.

设置页从固定版本的发布 manifest 取得 runtime 插件、backend、rootfs 与 Node 资产，按序调用 `linuxInstallJob('start', payload)`。APK 将 `{version, runtimeId, assets, index, state}` 通过原子替换写入 `linux-environment/install-job.json`。任务由单线程 worker 执行，随后的状态查询读取任务阶段及 `linuxAssetPrepareStatus()` 进度。EngineService 恢复时调用 `resumePending()`，继续 `queued` 或 `installing` 状态任务；下载进度通过系统通知展示。暂停状态和资产索引持久化，重试后继续当前资产并复用 `.part` 文件。完成全部暂存后，安装任务向引擎 POST `/install`，携带固定 `runtimeId` 与 `expectedVersion`。

壳侧判据（实现见 `app/src/main/java/com/dsharnessmobile/shell/LinuxAssetIO.kt`、`LinuxAssetExtractor.kt`、`LinuxAssetPrepare.kt` 与 `LinuxInstallJob.kt`）：只接受 https + 主机白名单（`github.com` / GitHub 资产 CDN）且路径必须是本仓 Releases 的 `<tag>/<asset>`；重定向逐跳复核；SHA-256 与字节数都要符合清单；解包由 Linux 专用 `LinuxAssetExtractor` 执行，下载、工作与发布路径均约束在 `DSH_FILES_DIR/linux-environment` 内。环境根目录与 `linux-bootstrap-state.json` 在场时才接受准备请求。全部通过后原子发布至 `staging/<sha256>/`，归档字节与解包目录均保留，供引擎侧复验与重建。

**职责边界**：APK 负责资产下载、哈希/大小校验与安全解包；`linuxAssetIO.downloadAsset` 返回宿主暂存归档，`extractArchive` 将对应解包树复制到 bootstrap 暂存槽。bootstrap 按 manifest 自行复算归档摘要与大小，校验解包体量、包名和入口，再决定复用或重建，最终负责版本状态、安装事务、落位和 runtime 激活。任一暂存资产缺失或不符合清单时安装失败，不会激活不完整 runtime。

自动更新准备由 APK 任务队列执行，bootstrap 管理偏好与更新判定。EngineService 启动时恢复待处理任务并检查自动更新条件；更新沿用已安装 runtimeId、manifest 清单和任务记录的下载来源。任务阶段、资产进度和失败原因通过 `linuxInstallJob('status', null)` 回读。bootstrap 依据持久化冷却时间执行启动检查；APK 或 Release 更新不会自动启用 Linux 插件。

The client supplies the candidate ID to the authenticated `install` route when the selected runtime advertises candidate handoff. The engine re-verifies the candidate inside that transaction. See [the rootfs candidate handoff contract](LINUX-RUNTIME-CONTRACT.md#rootfs-candidate-handoff).

页面状态由 `normalizeLinuxStatus` 映射，同时接受 Bionilux 定稿字段与此前提案字段；其中两条插件 `releaseUrl` 来自 bootstrap 状态（`pluginReleaseUrls` 或 `plugins.*.releaseUrl`），不拼接默认最新版本。Linux rootfs 是 glibc 运行支持，不是安全沙箱；guest root 不等于 Android root；Termux/Bionic Bash 与 Debian/glibc Linux Bash 分开展示，共享 glibc Node 不替换原有 Termux Node。已安装但 runtime 被手工移除时，页面显式显示「自动更新已停用」并要求重新放回并启用，而不是静默停更。内部 bootstrap 成品接线及真实安装验收状态见 `known-gaps.md`。

# 原生控制隔离接口补充

Shizuku UserService v4 保留既有事务编号；增加可选事务 `nativeInputCapabilities()`（11）和 `nativeTapReal(x, y)`（12）。前者 bit 0 表示仅真实屏点按；旧服务不识别事务则能力未知。后者要求已配置且匹配的 Binder 调用方、实际服务 UID 2000、固定 display 0 和整数坐标。只有 Rust 计划选中该通道且最终派发验证通过才发出调用。执行不确认时返回 `executed=unknown`，不重放。没有新增 WebView、Node 或公开 Binder 入口。

托管 CUA 通过私有 `cuaStatus` 获取不含屏幕内容的连接状态与生命周期版本。API 28/29 只接受无障碍读取真实屏，`all` 在执行时收窄为 `real-only`，`virtual-only` 不加载工具。API 30 起，`cuaPrepareVirtual` 可以在 `virtual-only` 首次发现或明确选中获准的 `virtual-1` 时准备应用自有屏。`all` 下仅枚举不会触发建屏。建屏不授予屏幕内容访问权。节点操作和 PNG 截图须匹配当前范围、reader、生命周期、Rust revision、epoch、屏幕及其 generation。原生最终派发同时校验别名和 displayId，`real` 要求 display 0，`virtual-1` 要求当前正 displayId。点击与文本写入必须指定当前树节点，禁止坐标及焦点回落。

Shizuku UserService v6 追加可选事务 `cuaRealCapabilities(deadlineMs)`（25），仅对已验证的服务 owner 和 UID 2000 生效。它在 display 0 分别报告窗口树、节点操作、截图、坐标输入和启动器可用性。探测本身不执行输入和启动。虚拟屏按分配单独测量。旧服务缺失事务、读数过期或通道失效时不开放对应能力，不以另一屏或传统坐标、焦点输入的能力代替。


### 浏览器控制回执

browserHost 的正文只在原调用通过平台授权、事实复核和原生结算后交付，使用 2 MiB 响应帧上限。日志只持久化执行凭据。重复执行请求若正文已过期，返回 browser-result-expired，不重新派发。超出传输上限返回 browser-result-too-large。截图在绘制前发现视口不可用时记录未执行，布局完成后可用新调用重试。

## 对话文件卡片下载到共享 Download

交付文件卡片的菜单调用 `fileActions.save(source, "download")`，由 responsive 插件沿用上游的
`source.read(signal)` 获取授权原件。独立 `dshAttachmentDownload` WebMessageListener 仅在已确认端口
的引擎主帧接收，逐次复核当前引擎来源和顶层页面。不接收路径读取、远程 URL 或目录参数，不拦截全局
Blob，和原会话日志 ZIP 导出分开。缺少 WEB_MESSAGE_LISTENER 时菜单报告失败，不冒充成功。

原件由上游先完整读为 Blob，200 MiB 是传输及写入上限，不限制原件读取阶段的内存。
每笔随机标识，begin（文件名、MIME、长度）→ write（每次最多 48 KiB，Base64）→ finish，逐包按
序号等待回执，限 200 MiB，失败、abort、切页或空闲超时清理未完成项。Android 10+ 新建
MediaStore.Downloads 行，写完关闭并发布后才确认；Android 8/9 要求已授予原有写权限，独占创建、
同名追加编号。上游仍显示「已开始下载」，不提供桌面专用的定位操作。

### Android 截图性能取证（仅 Debug 构建）

截图链路可采集原始抓帧、Rust 编码和原生分发总耗时三个时间段。跟踪不记录屏幕数据、会话或请求标识，也不新增桥方法；发行构建不启用采样。复跑见 [Android CUA 截图测试](../../scripts/android-cua-screenshot-bench/README.md)。

### 普通相机的草稿目标

受信任的合成器调用 capturePhoto：有会话时传带 action=capture、targetSessionId 的 JSON 字符串；欢迎页传 capture。同步受理返回 requestId；最终 onPhotoCaptured 使用同一 requestId。回执仅用于状态显示，先后顺序、文件名及大小不是投递授权。

普通相机附加文件通过现有 file-incoming POST 的独立 v2 请求体交接：`{requestId, cameraHandoffV2:{path,targetSessionId}}`（无目标时显式 null）。旧引擎因顶层目标不完整而拒收，不会走外部分享路径。壳只接受与请求 ID 匹配的持久 queued/draft-ready 回执；旧格式裸 ok、目标不符、已认领但结果未知均不作为完成证明。外部分享与浮窗的旧协议保持不变。

若恢复记录的拍照目标损坏，能识别的原图保留，不猜测会话。原请求失败回执与迟到的系统回调按顺序等待 WebView 就绪；即使恢复后的页面已不认旧请求，原生提示仍指明应用的 `cache/attachments/` 恢复目录，不依赖日志开关；具体文件路径保留在对应的失败回执中。
