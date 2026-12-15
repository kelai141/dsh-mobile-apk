Warning: truncated output (original token count: 155332)
Total output lines: 2683

> **目的**：让排查 bug 的人 5 分钟内知道「这段代码什么时候跑、被谁拉起、跑完交给谁、坏了看哪里」。

会话永久删除（#1587）：`deleteStoredSession` 先定位正常目录、全部同 id 隔离副本**和删除进行到一半的 `<id>.deleting-*` 墓地目录**，再逐目录执行 rename / unload / remove；隔离区枚举失败不能成为 not-found。只剩墓地目录时`findSessionDir` 报 not-found ⇒ 客户端把「文件还在」当「已删除」，所以 `findGraveyardDirs()` 的命中必须并入删除目标（重试即可清完），隔离入口遇到这一形态报 `deletion-incomplete`（409，带 paths），不冒充不存在也不假装可恢复。启动 `sweepGraveyards` 只清隔离区内显式删除残留，不清可恢复隔离件；`inspectQuarantine()` 在启动时把隔离区条数与字节数写进 `engine.log`（不做过期，只让占用可见）。三条 host 路由一律 `ctx.effect(() => webServer.register(...))`（#1595）。行为与反例见 `plugins/dsh-session-delete/test/quarantine-delete-1587.test.mjs`、`test/host-routes.test.mjs` 和 `docs/contrib/kelai141/2026-11-15-session-delete-residue-1587-1595.md`。

> **三种读法（按手里的线索挑一条）**：
> 1. 手里是**症状**（页面白屏、球不动、命令被拒……）→ 查 §5「症状 → 查点索引」，跳到对应查点的「症状 → 排查」；
> 2. 手里是**文件或函数** → 查 §2 主表的「关键文件」列，或 §6 分块详解里的小节；
> 3. 想**先通读一遍** → §1 全局运行顺序（阶段 0-4 + 时序图）→ §2 主表 → §4 耦合矩阵。
>
> **当前源码登记**：v0.14.5基线 + 0.14.5-fx-1本地实施（详见下方实施补充）；上游官方639ed015（0.2.0-rc.2），新模块/fixtures与当前锚点见§6/§7；旧cc0c921/coord1f9852d审查条目仅历史溯源，非本轮运行证据。
> **锚点语法**
>
> ```
> path#Symbol@<8位内容哈希>   行级锚点：钉住符号范围内的「某一行内容」（唯一推荐形式）
> path#Class.method@<hash>    消歧形式（同名多定义时必须用）
> path:line#expect=<片段>     旧的行号形式（仍可用，但会随行号漂移）
> path#L<行号>                Markdown 跳转链接，不是门禁锚点（给人看，不参与判定）
> ```
>
> **禁止 `path#Symbol` 不带 `@hash`（整符号锚点）**，门禁判 `anchor-too-coarse`。
> 理由：整符号锚点把判据绑在整个符号体上。`#ShellOps` 是 5000 行 object，
> 改其中任何一行这条锚点都会红——那是把「行号耦合」换成「整文件耦合」，
> 常态红没消除、范围反而更大。要么精确到行（`@hash`），要么降级成 Markdown 链接。
>
> **判定口径**：符号锚点的判据是「符号范围 + 行内容唯一匹配」，不是整符号体 hash。
>
> - 解析：锚点归到最近的**非局部**包围符号。局部函数（`fun` 套在 `fun` 里，
>   如 `ShellOps.kt` 的 `viaSu`）不是稳定契约单元，跳过它、归到外层的 `exec`。
> - 校验：把锚点记录的该行归一化内容（sha256 前 8 位）在包围符号的花括号范围内找，
>   找到且唯一 -> 绿；找不到 -> `symbol-content-drift`；出现多次 -> `symbol-content-ambiguous`。
> - 三个方向都要对：上方插 50 行 -> 绿；符号内别处改动 -> 不影响；目标行真被改 -> 红。
> - 空行不能做锚点（空串 sha256 恒为 `e3b0c442`，任何空行都会匹配，判据失效）。
>
> **仍然会红的情形**：符号消失（`symbol-missing`）、同名多定义未消歧（`symbol-ambiguous`）、
> 锚点未登记基线（`symbol-unbaselined`）、整符号锚点（`anchor-too-coarse`）。
>
> **迁移**：`node scripts/migrate-anchors.mjs --dry-run` 先出报告；确认后用 `--write` 落盘。
> 迁完自动 `--refresh-anchor-baseline` 并跑全仓门禁，任一步失败即回滚文档。
>
> 旧的 `path:line` 坐标及其出现次数由 `scripts/check-code-map-anchor-baseline.json` 钉住；
> 新增或移动的旧式坐标需要显式 `#expect` 片段。`--refresh-anchor-baseline` 会拒绝新的未标注坐标。
>
> **Anchor drift:** run `node scripts/check-code-map.mjs` after source edits. It checks coverage, source-line expectations, IDs, and coupling evidence (see §7).
> **维护**：新增/删除块、调用顺序或耦合关系变化 → 改本文对应查点（`AGENTS.md` §5.1 已登记）。

## 0. 一次排查的推荐姿势

推理回传查点：`scripts/patches/data/reasoning-envelope-1304.mjs` 在官方 streaming 补丁后适配协议；运行期由 llm-pi-ai 的 replayState 持久化、pi-ai Models 在鉴权后隔离目标身份、ui-chat 只读摘要并保留空行。执行顺序、升级回归与证据边界见 [REASONING-1304.md](../REASONING-1304.md)。

1. **定位查点**：症状/文件 → §5 索引 → 拿到查点 ID。
2. **读三件东西**：查点的「运行顺序」（什么时候跑）→ 流程图（主干与失败出口）→「耦合」（谁读写了什么，改它会不会连带别处）。
3. **跑排查入口**：查点「症状 → 排查」里的命令 / grep 关键词 / logcat tag（都是本块独有的，别从别处抄）。
4. **先看疑点**：§3 疑点清单里该查点是否已有登记（含证据、影响、状态），避免重复踩坑。

## 右侧气泡导航实施补充（2026-10-17，不改版本）

- P03：`sidebar-bubbles.ts` 从原生 strip 读取当前会话标签，1100 CSS 像素以内挂载悬浮药丸导航。`mobile-workspaces.ts` 对接当前 Session 的原生 store actions，保持 row 双窗格模型及稳定 TabHost；竖屏仅转换物理网格方向。按 paneId/tabId 同步焦点、标题、比例、小窗与位置交换；能力表明确允许 conversation/subagentchat/terminal/browser，虚拟屏与未知类型拒绝通用分屏。`sidebar-bubbles.css.ts` 使用统一深浅色药丸与短指示条。关闭沿用原控件；正文 DOM 不迁移。全屏保留自定义顶栏，由它向隐藏的原生控件显式转发点击；手机返回先收药丸菜单，再通过收起代理关闭右栏。详见镜像 `dsh-client-ui-responsive/docs/mobile-multitask-spec.md`。
- K08 / P03：`native-browser-presentation.ts` 观察气泡 open/closing 标记，隐藏原生显示层直到退出动画完成；同一浏览器页与 profile 保留。原生 IME 高度和 visualViewport 共同约束列表下沿。
- P03：`back-stack.ts` 先收起气泡再走右栏原返回路径；取消长按后首次返回可用，并恢复三点按钮焦点。`sidebar-gestures.ts` 排除导航触点，普通滑动保持列表滚动。
- P03 / K02：`mobile/activation-guard.ts` 是**控件激活纪律**的两条同源不变量（issues #1316 #1317）。① 页面呈现为隐藏的控件不得激活：上游用透明隐藏会话卡片动作与新对话入口，透明盒仍参与命中测试，于是在「空白处」按下会归档/置顶；激活在捕获期被吞掉，同时把控件移出命中面（`pointer-events:none`）、聚焦树（`tabindex=-1`）与无障碍树（`aria-hidden`），重新可见时三处原样还原。② 非输入控件的激活不得抢键盘：只在正文按钮上开 250ms 短窗拒绝程序化聚焦，用户自己按输入区立即撤销，不做全局 blur。判据按 DOM 事实（属性 + 计算样式）而非哈希类名或文案；`dsh-client-ui-responsive/tests/activation-guard.spec.ts` 用真事件与真焦点断言，六条注入负控各自打红。
- 构建期 B1：`scripts/patches/data/sidebar-bubble-reorder.mjs` 通过原 `placeTab` 提交同分栏排序并保留活动页；发布包/Android 源码构建双形态夹具和拒绝写入反例由 `scripts/patches/tests/sidebar-bubble-reorder.test.mjs` 执行。
- 多任务验收：`scripts/verify-mobile-workspaces.mjs`，独立编排真实 CDP/ADB 场景；未运行或证据不足的项不得写 PASS。
- 构建期 B2（0.2.2-rc.1 已退役）：原补丁 `scripts/patches/data/sidebar-keep-wide-B2.mjs` 让手机形态收起态仍挂载宽内容（`wide` 恒真）并取消收起态内联宽度冻结。上游 0.2.2-rc.1 的 SidebarRoot 自己把 `drawer` 纳入两处判据（`const wide = drawer || (windowsTitlebar ? !collapsed : !collapsed || !settled);` 与 `style: wide ? { width: !drawer && collapsed ? lastWideWidth.current : width } : void 0,`），目标态由上游提供，故补丁与其断言一并退役；退役契约由 `scripts/patches/tests/sidebar-keep-wide-B2-retired.test.mjs` 执行，上游回退即红。
- 构建期版本真源：`scripts/patches/engine-versions.mjs:1#expect=%2F%2F%20engine-versions.mjs` 从 `scripts/contract.json` 的 `baseline` 与 `scripts/snapshot-config/engine-overlay.json` 的 `pins` 取版本，供 image-* / mimo / ptc / pi-upstream 等补丁断言使用；补丁只断言「被测包版本 == 合同声明版本」，禁止写死版本号（抬 baseline 时写死会抛错中断整个探针，而报失配只是其中一种表现）。
- 构建期 472：`scripts/patches/data/inspector-worker-expose-internals-472.mjs` 把 `dsh-experimental-inspector` 的 `spawnWorker()` 从 `execArgv: []` 改为 `["--expose-internals"]`，否则 Worker 丢掉壳侧启动参数，android-arm64 上 `internal/modules/esm/loader` 必失败；锚点唯一性、幂等、三向拒绝与 runner 集成由 `scripts/patches/tests/inspector-worker-expose-internals-472.test.mjs` 执行。
- K01 / K02：`MainActivity.retryEngineExplicitly()` 只在用户明确重试时清除 `RepairState` 的 `native-repair/required` 与重试计数；普通启动和回前台保留故障页，不再要求先进入助手。故障页同时提供重试与助手入口。`RepairActivity` 分开处理模型读取和诊断导出失败，提供重新读配置、控制台和返回重试。`PluginMounts.ensureHardBundlesSelected()` 仅自动补入精确身份匹配的工厂 bundle；身份漂移记录期望/实际摘要，不覆盖外部修复，也不否决普通启动。Safe Mode 与可信恢复判据不变。回归：`RepairGateTest.kt`、`PluginMountsTest.kt`。
- 构建期 T1：`scripts/patches/data/terminal-shell-candidates-T1.mjs` 让 `dsh-api-terminal-controller` 的 `discoverShells` 跳过 Android 上的系统 `cmd`（只在 Windows 保留 `cmd.exe`）——默认候选表是桌面口径，`cmd` 在 Android 上解析到 `/system/bin/cmd`，选中必然退出（`No service specified` / 退出码 20）。回归 `scripts/patches/tests/terminal-shell-candidates-T1.test.mjs`。
- 构建期 A1：`scripts/patches/data/subprocess-zsh-fpath-A1.mjs` 给 `dsh-subprocess-local` 生成的 zsh 初始化脚本补 `fpath`（本快照的 `share/zsh/functions`）并给 `add-zsh-hook` / `add-zle-hook-widget` 注册加函数存在性守卫，修 issue #867 的开屏三行 `function definition file not found`；幂等与锚点缺失拒绝写回由 `scripts/patches/tests/zsh-fpath-A1.test.mjs` 执行。
- 构建期 PL1：`scripts/patches/data/profile-link-skip-PL1.mjs` 仅在 profile 链接扫描链上跳过权限、目标缺失或非目录错误并告警；系统错误继续抛出。回归 `scripts/patches/tests/profile-link-skip-PL1.test.mjs`。
- K02 端点：`EngineEndpoint.kt` 持有内存端点与 `.engine-endpoint.json`；默认 4145，文件中的旧端口只是下次启动偏好，当前世代确认前有效端口恒为 0，所有请求拒绝发送；仅当前 spawn 世代的 token 日志可发布真实地址。子进程停止、死亡或启动失败时立即 `invalidate()`，旧端口不会继续接收 WebView/Cookie 请求。构建期 `scripts/patches/data/managed-port-bind-EP1.mjs` 在本壳标记且 IPv4 回环绑定遇 `EADDRINUSE` 时回退一次到 `listen(0)`，并更新进程内 `DSH_ENGINE_PORT`。探活、Cookie、WebView、Mux 与路由鉴权读取同一端点；热路径没有磁盘读或端口扫描。回归 `EngineEndpointTest.kt` 与 `scripts/patches/tests/managed-port-bind-EP1.test.mjs`。
- 验收入口：`scripts/verify-sidebar-bubbles.mjs` 在真实 WebView 上读取业务语义，ADB 执行点击、滑动、长按、取消与返回并保存截图。宽屏使用 `--wide`；`--owner` 可选择专用验收会话。详见 `docs/maintenance/sidebar-bubbles-2026-10-17.md`。

## 0.14.5-fx-1 实施补充（2026-10-09）

- K08 / 前端呈现：`BrowserHost.setStageBounds` 与 `BrowserOverlayPolicy` 的 4000ms TTL 为租约；`dsh-client-ui-responsive/src/client/mobile/native-browser-presentation.ts` 可见挂载时每1000ms续租，普通几何去重不得饿死续租。隐藏/卸载停止，前台强制重放；原生 `onActivityResumed` 仅在租约新鲜时重算/请求绘制，不刷新租约。测试 `BrowserOverlayContractTest.kt` 和客户端 `native-browser-presentation.spec.ts`。
- K02 / K01：`EngineManager.startEngine` 端口拒绝码及 `startupExceptionCode` → `EngineStartFlow` → `GuidePageRenderer` 结构化提示。端口拒绝停止自动undo/retry/属主修复，主按钮重试；已确认权限/空间提示保护，其他错误仍SafeMode。启动owner运行期间及异步监控回执不抢呈现权。测试 `Issue342StartupDiagnosticTest.kt`。
- 前端Insets：`mobile-form.css.ts` >=768px frame消费动态top，border-box/minmax保持高度；窄屏沿用#135，wide fullscreen随列容器避让。测试 `system-top-insets.spec.ts`。详情见协调仓 `docs/maintenance/0.14.5-fx-1/04-implementation-report.md`；设备尚未验收。

## 1. 全局运行顺序（阶段 0-4）

> 0.14.3现行顺序以§6 K01/K02/K03/K06/K08当前源码锚点为准；§3历史审查原始条目与§8旧漂移保留溯源，旧行号/未修不得直接用作本轮状态。当前fixture未运行、版本0.14.3尚未构建；停止点为正常CI/review合并#308、完整同步及双ABI tester APK，外部待测不作占位merge blocker，也不称三层通过。

```mermaid
flowchart TD
  A["用户点开 App"] --> B["MainActivity.onCreate 建协作类"]
  B --> C["引导页上屏 GuidePageRenderer"]
  B --> D["EngineStartFlow.start"]
  D --> R{"共享ownership prelude已结算"}
  R -->|"pending/UNKNOWN"| P["有限重查后pending 不读事务/不spawn"]
  R -->|"已结算"| E{"strict SHA与snapshotFresh指纹"}
  E -->|"否"| F["refreshSnapshot 解压与事务交换"]
  E -->|"是"| G["EngineManager.startEngine 起 node"]
  F --> G
  G --> H["前台服务 EngineService ensureEngine 与看门狗 tick"]
  H --> I{"探活通过"}
  I -->|"是"| J["WebView 加载引擎 UI 并注入 androidBridge"]
  I -->|"否"| K["重试 熔断 UndoGate 急救"]
  K --> L["shutdownToGuide 回引导页"]
  J --> M["阶段2 稳态控制 原生宿主 phone-control 插件工具"]
  M --> N["阶段3 交互面 悬浮球 通知 浏览器 虚拟屏"]
  M --> O["阶段4 后台维护 看门狗 日志 更新检查 残渣回收"]
```

### 阶段 0：首次部署（装机后第一次启动，一次性）

- 快照准入由SnapshotFingerprintPolicy严格64hex决定；fresh需node与durable commit一致，当前锚点见§6 K03。
- shared ownership prelude已结算后先恢复事务再probe/strictSHA/fresh；不新鲜暂存解压→用户配置stage过滤→factory交换→提交指纹，pending不提前读事务。
- 交换内还要合并用户面：`app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt#stagedHome@79cc2939`（`mergeProfiles`）、`app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt#swap@f981c753`（`reconcileRemovedProfilePlugins`，已摘除插件的存量迁移）；残渣按年龄回收 `app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt#writeMarker@26823d59`（`reclaimResidue`）；
  **0.14.2-fx-2 缺陷 I（apk #271）在交换前新增了两道闸门**：`app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt#SnapshotTransaction@82fe4c8a`（`requireDeletableResidue` 可写性预检，点名非应用属主残留）与 `clearFailedResidue`（无年龄门槛地清上一轮 `.failed-` 残渣）；它只认真实写点的严格槽名与正毫秒后缀——`files/usr.failed-<ts>`、`files/profiles.failed-<ts>`、`files/home/.dsh/profiles.failed-<ts>`；未知名称和畸形后缀视为用户数据保留。stage orphan（`files/.snapshot-stage-orphan-<ts>`）仍只由 `reclaimResidue` 按 30 分钟年龄回收。`SnapshotFs.kt:177`（`move`）自保——目标非空先 `SnapshotFs.kt:83`（`deletePathStrict`）删净、删不净即抛（`snapshot-delete-residue` / `snapshot-move-blocked`）；
- **0.14.2-fx-2 缺陷 D（安全模式）**：启动失败页主按钮变「安全模式启动」→ `GuidePageRenderer.kt` 的 `enterSafeMode()`；Kotlin `SafeMode.kt`、离线 `scripts/dsh-undo-emergency.mjs`、vendor `dsh-undo-savepoint/lib/core.mjs` 共用 `safe-mode.json` / 主备份命名契约与内容寻址副本。默认 web 新状态用平铺 `undo-snapshots/auto` 与 Kotlin 共享；Safe Mode 单独识别唯一既有 scoped marker 并绑定其原目录，平铺与 scoped 同时有 marker（损坏也算）则 fail closed。显式 custom autoDir 与非 web profile 不参与解析，普通 snapshot 布局不变。副本在所选 auto 的 sibling `safe-mode-recovery/`。vendor 实现由 `scripts/patches/data/undo-safe-transaction-snippet.mjs` 生成，S2 门禁要求 CAS + resolver 契约。Marker 绑定 profile；Kotlin exit 兼容恢复 vendor 写入的 home/package 备份。Safe Mode ON 同时筛选 rc2 `package.json` 的 profile bundles：只保留权威 HardManifest 给出的 exact `{name,version,patchSha256}` 工厂元组，摘要按 `DSHBNDL1`、声明顺序和路径/内容长度帧计算；缺少活跃 bundle 身份即拒绝修改。完整 package bytes 进入 primary 与 SHA 寻址恢复副本，OFF 原字节还原。退出先将全部必需 live bytes 读入并校验，任一来源主副本均失效就不写 live 文件；成功时写回已校验的同一组内存字节。S2 patch gate 的 S5 判据同时要求 bundle selector/hash 实现，避免旧 S4 core 被误判为已更新。控制台命令解析在 `SafeConsole.kt`（纯函数，命中即不落 bash，接线 `ConsoleActivity.kt`）。
- 引擎经snapshotRefreshing/STARTING/runtime完整性/端口归属闸门与runtime patches再spawn，当前锚点见§6 K02/K03。

### 阶段 1：每次冷启动（秒级到三十秒）

- MainActivity构造协作类、恢复用户关闭意图并装trusted bridge，当前源码入口见§6 K01。
- 引导页先上屏，Activity/Service后台caller通过ownership prelude及generation/epoch检查后启动，见§6 K01/K02。
- 看门狗在服务侧起 tick：`app/src/main/java/com/dsharnessmobile/shell/WatchdogV2.kt:109`（`planTick`，深度探活/退避/熔断）；
- 失败退路：引擎有限retry/UndoGate；ownership pending独立finite6预算，未知不能读事务/spawn；页面只quiet前台恢复，见§6 K01/K02/K06。

### 阶段 2：稳态控制（引擎跑起来之后一直跑）

```mermaid
sequenceDiagram
  participant M as 模型
  participant P as 引擎插件
  participant N as phone-control 插件
  participant S as NativeClient socket
  participant R as NativeControlRuntime
  participant X as Rust 控制器
  participant A as Kotlin 平台适配
  M->>P: android_ui_click
  P->>N: 工具 execute
  N->>N: 可信会话与 danger-full-access 门
  N->>S: capabilities 后按 epoch 与 generation 发一次 execute
  S->>R: 私有 Unix socket
  R->>R: execute 触达 EngineService.noteWakeActivity（无 Node 也续租）
  R->>X: 控制器制定计划与授权
  X->>A: 按计划调用无障碍、Shizuku、浏览器或虚拟屏适配
  A-->>X: executed 与结构化回执
  X-->>R: 回执与 journal
  R-->>N: JSON 响应
  N-->>M: 工具结果
```

- 壳侧原生宿主入口：`EngineService.onCreate` → `NativeControlRuntime.ensureStarted`，在后台线程打开私有 socket；Node 重启不重建宿主，`EngineService.onDestroy` 才 `stop`。
- 手机工具入口：`plugins/dsh-android-phone-control/src/index.ts` 只注册工具，`native-bridge.ts` 校验可信会话后经 `NativeClient` 调用；通道、屏幕范围与回退由 Rust 计划决定，TS 不按工具名推断能力。
- 无障碍执行面：`DeviceControlService` 只保留系统绑定生命周期、`nativePlatformService`、共享文件令牌与兼容 `WindowPick`；语义树、动作与截屏由 `nativecontrol/NativeAccessibilityPlatform` 与 `NativeA11yExecution` 执行。
- 特权执行面：phone-control 注册 `android_shell_exec`（`shExec`，Shizuku 只读查询）、`android_root_exec`（`rootExec`，独立 Root 授权）与 `android_termux_channel_exec`（`termuxExec`，应用 UID 的 Termux）。命令准入由 Rust `shell_policy.rs` 判定，Kotlin 侧由 `NativePrivilegeExecution` 在调用前复查 `authorize`；`rootExec` 与 `shExec` 不共用一次授权，`shExec` 不接受写命令、重定向或命令替换。`shPull/shPush/shRemove` 目前不在注册面。低层 Root lease/fence 与 Shizuku 传输仍是执行面，见 §6 K06。
- 同步桥入口：页面↔壳的设置、浏览器、文件与返回键走 `AndroidBridge.kt` / `BackGate.kt`；手机控制的编码与回执在 Rust 控制器。`ControlProtocolV2.kt`、`ShellOps.kt`、`ControlCarrier.kt`、`ControlPoller.kt`、`VdisplayOps.kt` 与 `WorkerJoin.kt` 已物理删除，不再有遗留链路。

### 阶段 3：交互面（用户随时触发）

- 悬浮球/光环/面板/报告栏：`app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt:257#expect=super.onConfigurationChanged(newConfig)`（`onCreate` 建三窗口）；
- WebView 的 JS 确认框：`app/src/main/java/com/dsharnessmobile/shell/JsConfirmChromeClient.kt:35#expect=override%20fun%20onJsConfirm(view%3A%20WebView%2C%20url%3A%20String%2C%20message%3A%20String%2C%20result%3A%20JsResult)%3A%20Boolean%20%7B`（`onJsConfirm`，两个宿主的 WebChromeClient 共同基类；issue #1383）；
- 通知中心与通知内应答：`NotifyCenter` → `NotifyStore`（偏移消费）→ `NotifyDecisionQueue`（耐久队列）→ `MuxClient`（`/api/remote.mux`）；
- BrowserHost 捕获 Session/tab，分别保存 UI 舞台焦点与 modelTab。新 WebView 使用已验证的 nonDefault profile 或兼容进程数据目录，并且不注入桥。旧 WebView 在服务绑定握手后，由同一个渲染主线程任务创建首次投影并发出已校验的导航。当前锚点见 §6 K08。
- 虚拟屏：`VdisplayController` + `VdisplayHost`（viewer Surface）+ `VdisplayFloat`（浮窗），特权走 `ShizukuTransport`。

### 阶段 4：后台维护（低频）

- 看门狗持续探活/退避/熔断（`WatchdogV2.kt:109`）；日志采集与轮转（`LogCollector`）；
- APK 更新：设置页一级分区「应用更新」（与原生管理中心）经 `AndroidBridge.apkUpdate(action)` 驱动 `ApkUpdateController`（唯一状态机与推进者）→ `UpdateChecker` 六档确认链 + 下载校验 → 系统安装器；快照更新链已下线，`startUpdateCheck` 在本版**已无任何调用点**（定义保留于 `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:680#expect=Thread%20%7B%20activity.engineManager.mirrorDiagnosticsToShared(%22startup-retries-exhausted%22)%20%7D`；`UpdateManagerPolicyTest.kt:58` 与 `ForegroundPageRecoveryWiringTest.kt:47` 按该签名切片，**不得当死代码删除**）。manifest 未配置仍 fail-closed；当前职责见§6 K03。
- 残渣回收与标记恢复（`app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt#writeMarker@76ccb497` / `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:248#expect=%2F%2F%20%E8%BF%94%E5%9B%9E%E5%80%BC%E4%BB%8D%E6%98%AF%20false%EF%BC%88%E6%9C%AC%E6%AC%A1%2A%2A%E7%A1%AE%E5%AE%9E%E6%B2%A1%E6%9C%89%2A%2A%E5%88%B7%E6%96%B0%EF%BC%8C%E8%B0%83%E7%94%A8%E6%96%B9%E6%8D%AE%E6%AD%A4%E4%B8%8D%E5%BE%97%E5%AE%A3%E7%A7%B0%E5%B7%B2%E5%AE%89%E6%8E%92%EF%BC%89%EF%BC%8C%E4%BD%86%E4%BA%8B%E5%AE%9E%E5%BF%85%E9%A1%BB%E5%A6%82%E5%AE%9E%EF%BC%9A`）。

### 横向：构建与验收链

- 构建链（`scripts/build-apk-013.ps1` → 快照注入 → 门禁 → 打包）见 §6 的 B01；静态门禁与 CI 见 B02；设备验收套件（CDP + adb）见 B03 与 `docs/AGENTS/emulator-test-protocol.md`。

## 2. 查点主表（20 个块）

> 列义：**阶段**＝在整机生命周期的哪一段跑；**依赖**＝它读/调用的块；**被谁拉起**＝触发它的块或外部角色；**耦合**＝改它时最可能连带受影响的面积（高/中/低）；**关键文件**＝排查第一站（完整锚点见 §6）。

| ID | 名称 | 一句话职责 | 入口/触发 | 阶段 | 依赖 | 被谁拉起 | 关键文件 | 耦合 |
|---|---|---|---|---|---|---|---|---|
| K01 | 启动与引导面 | 点开 App 到引擎页面可见的进程入口、引导页、WebView 宿主与启动失败修复助手 | LAUNCHER 图标、VIEW/SEND 来件（`ACTION_UPDATE` 的 adb 触发入口已随 #682 移除） | 引导与启动 | 引擎进程与快照面、鉴权探活、诊断落盘 | 系统启动器与分享面板、BootReceiver、悬浮球跳转 | MainActivity.kt,EngineStartFlow.kt,GuidePageRenderer.kt,ForegroundPageRecoveryPolicy.kt,JsConfirmChromeClient.kt,RepairActivity.kt,RepairPreflight.kt,RepairLoopGuard.kt | 高 |
| K02 | 引擎生命周期与保活 | 起 node 引擎、Activity独立观察启动准备窗、5s 探活、看门狗重启熔断与日志落盘 | EngineStartFlow.start及生命周期结束后排队启动前台服务、EngineService先前台提升后初始化及5s tick | 引导与启动 | K01,K03 | MainActivity、BootReceiver、EngineStartFlow | EngineManager.kt,EngineService.kt,WatchdogV2.kt,LogCollector.kt | 高 |
| K03 | 快照事务与更新链 | 内嵌快照暂存交换事务与回滚（插件故障走**清单式外科拔除**，不整份回滚），兼在线更新与清单合并 | 启动流判指纹不新鲜 / 引导页检查更新 / WebView 下载 | 快照与更新 | 引导启动流、引擎探活、构建快照资产 | EngineStartFlow.runFlow、EngineService 看门狗、引导页按钮、MainActivity 的 WebView 回调 | SnapshotTransaction.kt,SnapshotFs.kt,SnapshotRefreshPolicy.kt,PublicRepoProvision.kt,UpdateManager.kt,PluginMounts.kt,SnapshotUserData.kt,SnapshotFingerprintPolicy.kt,ProfilePackageManifest.kt | 高 |
| K04 | 页面桥与原生控制入口 | 页面 JS 桥、引擎鉴权与壳侧原生宿主生命周期 | 页面调 androidBridge；EngineService 起 NativeControlRuntime | 稳态控制 | 引导与启动（EngineService/MainActivity）、K05 无障碍、K06 特权执行、快照与更新（UndoGate） | MainActivity 装桥；EngineService.onCreate 起原生宿主；看门狗 tick 调 UndoGate | app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt,app/src/main/java/com/dsharnessmobile/shell/EngineAuth.kt,app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlRuntime.kt,app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlHost.kt | 高 |
| K05 | 无障碍控制面 | 按需取语义树并对设备执行点击输入滚动截屏 | 系统绑定 DeviceControlService；原生宿主按计划调用适配 | 稳态控制 | K04 原生入口、K06 特权执行 | 系统无障碍绑定、NativeControlRuntime | DeviceControlService.kt,nativecontrol/NativeAccessibilityPlatform.kt,nativecontrol/NativeA11yExecution.kt,GlobalActionCatalog.kt | 高 |
| K06 | 特权执行、屏幕范围与本地文件面 | Shizuku 特权 shell 通道、Root lease/fence 与本地文件出入口 | 设置页范围写面 / 外部分享与打开 intent / 原生计划的 shizuku 后端 | 稳态控制 | K04 原生宿主、K05 无障碍控制面、K07 虚拟屏注册表、共享文件路由 | phone-control 的原生计划、设置页与来件 intent、legacy 维护入口 | ShellOps.kt,ScreenScope.kt,ShizukuTransport.kt,ShizukuBindState.kt,ShizukuUserService.kt,ShizukuProbe.kt,ShizukuSupport.kt,ProcIo.kt,FileIncoming.kt,PathOpen.kt,ExternalLinks.kt,ConfigTransfer.kt,RootGrant.kt,RootAccess.kt,OwnershipRepairCore.kt,OwnershipRepair.kt,RootRepairMain.kt,RootExecutionFence.kt,RootMaintenanceLease.kt,RootOwnershipJobs.kt,LeaseClearProbe.kt | 高 |
| K07 | 虚拟屏宿主 | Shizuku 建屏与 viewer Surface 交接的生命周期编排 | 模型 vd 工具 / 侧栏桥面 / Activity 生命周期 | 交互面 | Shizuku 特权通道、K05 无障碍控制面、K08 浏览器宿主 | MainActivity、NativeControlRuntime、侧栏面板 | VdisplayController.kt,VdisplayHost.kt,nativecontrol/NativeVdisplayExecution.kt,VdisplayLetterbox.kt | 高 |
| K08 | 浏览器宿主 | 隔离浏览器：无桥 WebView、准入过滤、几何与保活；状态分离 browserAvailable/isolationAvailable | 模型 browser* op（原生共享桥）/ 面板 browserHost* 桥 | 交互面 | S01,P01,P03 | MainActivity 构造，op 与面板下推拉起 | BrowserHost.kt,BrowserHostNavigationPolicy.kt,BrowserOverlayPolicy.kt,BrowserHostProfile.kt,BrowserIsolationTier.kt,nativecontrol/NativeSharedHostExecution.kt | 高 |
| K09 | 悬浮球与面板 | 悬浮球三窗口与展开面板：状态、待答、应答、完成态 | 设置页开关或 onResume 补启；点球展开；WS 帧与 live 文件事件 | 交互面 | K01,K10,引擎网关 | K01 宿主 Activity 与桥开关；EngineService 划掉后台时停它 | OverlayService.kt,OverlayPanel.kt | 高 |
| K10 | 通知中心 | 引擎事件到通知栏应答的投递-应答闭环；延后日志同步提交、恢复与结算 | 引擎 .notify.ndjson / WS waterfall / 通知动作广播 | 交互面 | P01 通知投影、K09 面板 pending | EngineService.onCreate、动作广播冷启动 | NotifyCenter.kt,NotifyBridge.kt,NotifyStore.kt,NotifySuppressQueue.kt,NotifyDecisionQueue.kt | 高 |
| K11 | Kotlin 单测面 | JVM策略/core/settlement/wiring与instrumentation覆盖；在场不是已执行。0.14.8 P1 增补：刷新窗口内启动请求的有界等待（跨进程真源 = 真 journal 文件；收口即停 / 超预算必返 / 换代立刻收手 / 无事务不等）与接线契约（裸 `flowOwnership.begin() ?: return` 不得回归、推迟必须进 boot-fail），见 `app/src/test/java/com/dsharnessmobile/shell/DeferredEngineStartTest.kt` | 外部Gradle/结果基线门禁 | 测试与门禁 | 横切 | 实际XML/日志与外部三层证据 | app/src/test/java/com/dsharnessmobile/shell,scripts/check-kotlin-test-count.mjs,scripts/kotlin-test-baseline.json,app/build.gradle.kts | 中 |
| P01 | 共享原生桥插件（dsh-android-bridge） | 共享浏览器 op 与通知、文件路由鉴权；手机控制已移出本插件 | 模型 browser* / 通知事件 / 共享文件来件 | 稳态控制 | K04 原生入口、K08 浏览器宿主、K10 通知、P03 浏览器 | cordis 装配（provide nativeSharedBridge）；浏览器 op 经 NativeClient | plugins/dsh-android-bridge/src/index.ts,plugins/dsh-android-bridge/src/native-shared-bridge.ts,plugins/dsh-android-bridge/src/shared-notifications.ts | 高 |
| P02 | 手机控制插件（dsh-android-phone-control） | 注册手机工具并校验可信会话；执行与通道由壳侧原生宿主决定 | 模型每轮 tool call | 稳态控制 | K04 桥、私有 Unix socket、Rust 控制器、K05 无障碍与 K06 Shizuku | 引擎 cordis 装配（android-bridge 先于 android-phone-control）；每次模型 tool call | plugins/dsh-android-phone-control/src/index.ts,plugins/dsh-android-phone-control/src/native-bridge.ts,plugins/dsh-android-phone-control/src/native-client.ts | 高 |
| P03 | 浏览器与虚拟屏插件 | browser_* 走共享原生桥，手机侧 vd* 工具按原生计划执行并如实回执 | 模型调用 browser_* / android_* 工具 | 稳态控制 | K08,K07,P01 共享浏览器桥,P02 手机控制 | 引擎启动时按装配集注册 | plugins/dsh-android-browser/src/tools.ts,plugins/dsh-android-browser/src/index.ts,plugins/dsh-android-vdisplay/src/index.ts,plugins/dsh-android-vdisplay/src/status.ts | 高 |
| P04 | 文件打开与 Linux 环境插件 | 外部来件草稿、工具链与缓存清理（模型能力写回已于 0.14.8 随插件退役） | 壳侧 FileIncoming 投递 / 设置页 HTTP / cordis 装配 | 稳态控制 | 桥与鉴权、客户端注入层、shell-termux 工具链表、快照装配链 | 壳侧 FileIncoming.processIncomingIntent、设置页与开发者选项、cordis 装配 | plugins/dsh-android-file-open/src/index.ts,plugins/dsh-android-linux-env/src/runtime-cache.ts | 高 |
| P05 | 原生控制测试夹具（debug 专用） | 只存在于 debug 清单的非导出点击落点探针，为真实无障碍点击与回放判据提供可命中的 Activity | NativeControlIpcDeviceTest 经 Instrumentation.startActivitySync 启动（需 nativeTestCapture=yes） | 测试与门禁 | K05（真实无障碍手势）,P01（私有 socket 客户端判据面） | app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativeControlIpcDeviceTest.kt | app/src/debug/java/com/dsharnessmobile/shell/NativeControlClickFixtureActivity.kt,app/src/debug/AndroidManifest.xml | 低 |
| S01 | 引擎侧注入层（三个子仓） | 页面内发布标记与桥入口、钳面板几何、装配老内核垫片 | 客户端插件 apply() 装载；每个 index 响应经 tapIndex 注入 | 交互面 | K04（壳侧 androidBridge/dshBackBridge 桥面） | 引擎插件系统按 profile-web.cordis.patch.yml 的 insert 行拉起 | dsh-client-ui-responsive/src/client/index.ts,dsh-host-web-compat/lib/index.js,dsh-shell-termux/src/index.ts | 高 |
| B01 | 构建链与快照注入 | 快照构建 插件注入 门禁收口 到 APK 出包；本地 PowerShell、云端 build-apk.mjs、发布 build-release.ps1 的 APK 终端组装共用 build-apk-engine，产物再经 apksigner 校验 v1/v2/v3；另有不读 LFS 快照的 ARM64 来源审计构建（签名 Termux 包 → NDK 跨编译 node-pty → 原生闭包门禁 → 快照 → APK） | 人手动 pwsh -File scripts\build-apk-013.ps1、云端 workflow 或发布链 | 构建与发布 | 门禁块,壳侧快照解压,插件源码与 vendor 固化面,可信上游签名/哈希 | 开发者手动,发布链 build-release.ps1,CI 与云端 build-apk.mjs,build-apk-source.yml | scripts/build-apk-013.ps1,scripts/build-apk.mjs,scripts/build-apk-engine.mjs,scripts/build-apk-engine.test.mjs,scripts/build-release.ps1,scripts/check-apk-signatures.mjs,scripts/build-snapshot-013.mjs,scripts/inject-all.py,scripts/source-build/*,.github/workflows/build-apk.yml,.github/workflows/build-apk-source.yml,scripts/patches/data/undo-safe-transaction-snippet.mjs,scripts/patches/data/registry-scan-c4.mjs,scripts/patches/data/client-index-loader-barrier.mjs,scripts/patches/engine-versions.mjs,scripts/patches/tests/client-index-loader-barrier.test.mjs,scripts/patches/tests/gateway-client-source-g1.test.mjs,scripts/patches/mimo-thinking-toggle-056.mjs,scripts/patches/tests/mimo-thinking-toggle-056.test.mjs,scripts/patches/image-history-batch-offload-I1.mjs,scripts/patches/tests/image-history-batch-offload-I1.test.mjs | 高 |
| B02 | 静态门禁链与 CI | PR 新增行机密扫描；构建/发布门禁集与接线声明 | PR/CI、两条打包链、发布链 | 测试与门禁 | B01,B03 | 提交 PR、推 main、构建/发版 | scripts/check-release-gates.mjs,scripts/check-gate-skips.mjs,.github/workflows/pr-gate.yml,scripts/build-apk-013.ps1 | 高 |
| B03 | 设备验收套件（CDP 与 adb 面） | 13 个 CDP/设备断言套件 + 5 个部署冒烟脚本的设备侧验收入口 | 人手动逐个执行 node scripts/verify-*.mjs 与 pwsh scripts/*.ps1 | 测试与门禁 | S-12 双 ABI 包装机、快照刷新完成、桥面 / 浏览器宿主 / 虚拟屏 / 注入层各块 | 人（PR 前设备门禁，无 CI 接入） | scripts/verify-webui-navigation.mjs,scripts/verify-webview-015.mjs,scripts/verify-state-sync.mjs,scripts/verify-browser-host.mjs,scripts/verify-browser-panel.mjs,scripts/verify-vdisplay-viewer.mjs,scripts/verify-vdisplay-float.mjs,scripts/verify-engine-log-copy.mjs,scripts/verify-screen-scope-matrix.mjs,scripts/verify-adb-only-tree.mjs,scripts/verify-notify-consumption.mjs,scripts/verify-auto-undo.mjs,scripts/verify-client-plugin-fail-recovery.mjs,scripts/verify-screen-scope-01410.mjs,scripts/verify-composer-sheet-two-stage.mjs,scripts/verify-console-terminal-env.mjs,scripts/verify-linux-environment.mjs,scripts/verify-source-mirror.mjs,scripts/device-smoke.ps1,scripts/deploy-device.ps1,scripts/deploy-embedded.ps1,scripts/t0-check.ps1,scripts/e2e-phone-test.ps1 | 高 |

## 3. 疑点清单（证据 + 影响 + 状态）

> 本清单来自逐块排查的「可疑点」，**未经修复验证**；标「未证实」的需先复现再动手。
> 下面的**高危表**是人工分级后的入口（一眼抓住要害）；再往下（§3.2）是逐块原始清单，含全部证据锚点与未证实项。

### 3.1 高危与高价值项（人工分级）

| 级别 | 查点 | 问题（一句话） | 证据锚点 | 影响 | 状态 |
|---|---|---|---|---|---|
| 高 | K04 | `jsString` 的 U+2028/U+2029 转义是**恒等替换**（源码两侧都是裸字符） | `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt:945#expect=internal%20fun%20escapeLineSeparators%28quoted%3A%20String%29%3A%20String%20%3D%20quoted` | 旧 WebView 上注入脚本解析失败，工具回执误报 `stale-ref`，模型被引向错误方向 | **已修（本轮）**：抽成纯函数 `escapeLineSeparators`（方向 = 裸字符转义文本），单测改为不依赖 org.json 实现的形态断言，9 例全绿（`app/src/test/java/com/dsharnessmobile/shell/BrowserHostNavigationPolicyTest.kt:129`） |
| 高 | K08 | `workspaces`/`currentWorkspace` 跨线程读写，且 `onMain` 只有 finally 没有 catch | `app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#applyRendererEvent@ac0c54d0-192`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#controlOp@6f24634f`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#viewportOp@5c48ac92-1673` | 主线程 CME 一次即进程闪退（模型开页与侧栏展开同时发生）；`workspaces` 无上限无 TTL，每个新会话多一个常驻 WebView | 未修（评审 S-8/R1/R2） |
| 高 | K08 | 浏览器 op 在控制队列线程上自旋等导航：错误页路径必等满 10s 且仍回 `ok` | `app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#shouldInterceptRequest@60e935eb`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#shouldInterceptRequest@db2ebba9-1107` | 一次 `browser_open` 占住整条设备控制队列 10s，无障碍与特权命令全排队 | 未修（S-7/F-6） |
| 高 | K08 | 浏览器截图只写不删、`health` 恒 `ok`、失败原因串上一轮 `lastError` | `app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#openConfigProblem@90000906`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#navigateOp@176d6443`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#navigateOp@176d6443` | 长任务磁盘累积（全页 PNG）；截图失败原因误导 | 未修（S-6/F-7） |
| 高 | K08 | 「隔离浏览器」没有存储隔离：无 `setDataDirectorySuffix` 与清理 op，且引擎鉴权 cookie 在**进程级** `CookieManager` | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:524#expect=%2F%2F%20%E6%97%A9%E6%B3%A8%E5%86%8C%20%2B%20%E7%B2%BE%E7%A1%AE%E5%80%BC%E5%8F%88%E5%8F%AF%E8%83%BD%E6%8B%BF%E5%88%B0%E6%9C%AA%E7%A1%AE%E5%AE%9A%E7%9A%84%E7%AB%AF%E5%8F%A3%EF%BC%8C%E6%89%80%E4%BB%A5%E9%80%89%E3%80%8C%E6%99%9A%E6%B3%A8%E5%86%8C%20%2B%20%E7%B2%BE%E7%A1%AE%E5%80%BC%E3%80%8D%E3%80%82` | AI 访问过的站点 cookie/localStorage 持久驻留且用户无撤销入口；过滤一旦有缺口即带引擎 cookie 出网 | 未修（S-3/F-9） |
| — | K06 | ~~双引号内的命令替换不被扫描~~ **已修（issue #674）**，随后旧判据整体退役：`ShellOps.kt` 与 `screen-scope.ts` 已物理删除，`shExec` 改由 Rust `shell_policy::shizuku_query` 做词法判定 | `native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePrivilegeExecution.kt:52#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` | `native/phone-control-core/tests/controller.rs:77#expect=assert_eq!(ordinary_write%5B%22code%22%5D%2C%20%22shell-command-denied%22%2C%20%22%7Bordinary_write%7D%22)%3B` 负控：普通写命令被拒 |
| — | K06 | **`eval` 载荷与 shell 注释的历史误判**（2026-10-28 自查，issue #674 同类）：旧 lexer 会把 `eval "screencap -p …"` 的引号内容吃掉而漏拦，也会把 `echo hi # screencap …` 的注释当命令词面而误拦。该判据已随 `ShellOps.kt` 与 `screen-scope.ts` 删除；现行 `shExec` 不走 shell 解释器：`$`、反引号、引号未闭合、`;`/`|`/`&` 之外的复合形态一律在 Rust 词法层拒绝 | `native/phone-control-core/src/shell_policy.rs:25#expect=result.push(std%3A%3Amem%3A%3Atake(%26mut%20words))%3B` | `shell_policy.rs` 单测：写命令、重定向、命令替换与 `find -exec` 全部拒绝 |
| 高 | K06 | 壳侧无危险命令黑名单，`controlExec` 直连路径同样没有 | `app/src/main/aidl/com/dsharnessmobile/shell/ShizukuUserService.aidl:31` | AIDL 注释声称黑名单在壳侧，实现里没有；服务面「地板」只落了一半 | 未修（S-5 残留） |
| 低 | K07 | 历史空闲回收问题：按别名读屏和反查时现会调用 touch；原生能力轮询只读取注册快照 | `VdisplayController.kt:102#expect=private%20fun%20touch(alias%3A%20String%3F)%20%3D%20synchronized(lock)%20%7B` | 活跃旧链访问会续租 | 旧链已修，原生续租待接执行 |
| 高 | K07 | `create()` 现已锁内复查；`setSurface` 失败仍被吞，`VdisplayHost.onMain` 仍无 catch | `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:390#expect=val%20existing%20%3D%20synchronized(lock)%20%7B%20records.size%20%7D`、`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt#select@07e7d698`、`app/src/main/java/com/dsharnessmobile/shell/VdisplayHost.kt:207-213` | 查看器槽位被占但画面黑；主线程异常打穿 | 建屏已收窄竞态；其余未修（S-8 同族） |
| 高 | K10 | 前台延后通知原本只在内存，来源偏移却已推进 | `NotifySuppressQueue.encodeJournal/commitJournal/restore`、`NotifyStore.drain/start` | 进程回收后的恢复与崩溃重复窗口 | fx2 已实现有界私有日志和提交失败不消费；JVM 自检通过，真实进程回收验收待第三阶段 |
| 高 | K02 | `LogCollector.writeBootDiag/writeBootFail` 出口不过 `EngineAuth.redact` | `app/src/main/java/com/dsharnessmobile/shell/LogCollector.kt:468-490` | 启动诊断与失败日志可能带 token 落盘 | 未修（评审 I-5/H-12 点名） |
| 高 | K03 | 自动回滚目标取自**崩溃那次启动自己建的**快照（快照在建/挂载阶段就写，早于健康判定），于是「回滚成功」而状态没变好；跨版本还会把上一次安装的配置写回 | `app/src/main/java/com/dsharnessmobile/shell/UndoGate.kt:369#expect=val%20legacy%20%3D%20raw.toLongOrNull()`、`UndoGate.kt:266#expect=*%20%40param%20detail%20%E5%A4%B1%E8%B4%A5%E5%8E%9F%E6%96%87%2F%E5%8E%9F%E5%9B%A0%E7%9F%AD%E5%8F%A5%EF%BC%88%E8%BF%9B%E8%A7%82%E6%B5%8B%E9%9D%A2%EF%BC%8C%E4%BE%9B%E8%AE%BE%E5%A4%87%E4%BE%A7%E5%BD%92%E5%9B%A0%EF%BC%9B%E4%B8%8D%E5%8F%82%E4%B8%8E%E5%88%A4%E5%AE%9A%EF%BC%89`、`vendor/dsh-undo-savepoint/lib/core.mjs:1209#expect=const%20candidate%20%3D%20resolve(value)%3B`（快照创建点；0.4.9 起实现由 index.js 拆到 core.mjs，原 index.js 旧坐标已随追版失效） | 坏插件仍被挂载、引擎仍起不来而 `undo-gate.log` 报 `executed ok`；升级后若新版本从未健康启动，回滚会把新版本的补丁/挂载项静默删掉（新 APK + 旧配置） | 已修（2026-09-21：known-good 由壳侧探活健康定义 + 安装指纹护栏；设备验收 PASS=9） |
| 高 | K03 | 整份配置回滚会**静默吞掉用户在最后一次健康启动之后装的插件**（挂载清单是一整份文件） | `app/src/main/java/com/dsharnessmobile/shell/PluginMounts.kt:41`、`UndoGate.kt:404#expect=*%20%E8%B6%85%E9%99%90%E8%BD%AE%E8%BD%AC%E4%B8%80%E4%BB%A3%EF%BC%8C%E4%B8%8E%20boot-diag.log%20%E5%90%8C%E5%8F%A3%E5%BE%84%E3%80%82` | 用一个坏插件换掉用户全部插件的装配状态 | **已改（2026-09-21 用户拍板）**：清单式——硬清单随版本并集（强制保留）+ 软清单记「当前清单被证明可用」；能点名则**只拔那一块**（其余条目与注释逐字节不动），点不出名且清单变过则拒绝回滚 |
| 高 | K03 | 刷新失败路径不判 `rollback` 返回值即清 marker；残留 `previous` 会被下次失败路径当回滚源 | `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:205#expect=return%20false%20%2F%2F%20No%20staging%2C%20transaction%20write%20or%20retry%20ledger%20for%20a%20broken%20installation%20package.` | 回滚结果被掩盖，坏树可能被「回滚」成更坏状态 | 未修（D-3 实效性缺口） |
| 高 | K03 | 在线更新的 `usr` 换位是非事务两步 `renameTo`，不写指纹也不写 marker | `app/src/main/java/com/dsharnessmobile/shell/UpdateManager.kt:99#expect=throw%20IllegalStateException(%22%E5%B7%B2%E6%9C%89%E8%BF%90%E8%A1%8C%E6%97%B6%E4%BA%8B%E5%8A%A1%E6%88%96%E6%9C%AA%E5%BD%92%E5%B1%9E%E7%9A%84%E6%81%A2%E5%A4%8D%E7%8E%B0%E5%9C%BA%E6%AD%A3%E5%9C%A8%E8%BF%9B%E8%A1%8C%22)` | 中途中断即半新半旧且无恢复源；指纹口径不同还会让下次启动重解压 | 未修 |
| 高 | K06 | `sh -c "屏幕命令" 尾随词` 形态曾被旧屏幕范围门漏判；现行 `shExec` 只接受只读查询词面，`sh -c`、重定向和内联脚本在 Rust 词法层直接拒绝，因此该形态不可达 | `native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePrivilegeExecution.kt:52#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` | `shell_policy.rs` 单测含 `id; sh -c 'input tap 1 2'` 与 `cat /proc/meminfo > /sdcard/a` 两条拒绝样本 | 旧引擎侧 `screen-scope.ts` 与壳侧 `ShellOps.kt` 均已删除 |
| 高 | P03 | 工具层以「壳侧按 session 判定」为由不做归属校验，而该锁已在 0.14 移除 | `plugins/dsh-android-browser/src/tools.ts:281-294` | 跨会话操作浏览器成为可能 | 未修 |
| 高 | P03 | `lastSnapshot` 是模块级单槽且不含页维度 | `plugins/dsh-android-browser/src/tools.ts:33` | B 会话的 `browser_click` 会消费 A 会话的 ref 与代次（新页首快照极易同码） | 未修（H-6） |
| 高 | B02 | Kotlin 单测数量门禁可被**整类删除**绕过（A 判据只看现存类，B 判据对缺席类直接 continue） | `scripts/check-kotlin-test-count.mjs:129`、`scripts/check-kotlin-test-count.mjs:153` | 「防防线删失」被部分架空 | 未修 |
| 高 | B03 | `verify-vdisplay-float` 的「非法档位必须被拒」是**永久假通过**，且顺手改设备档位 | `scripts/verify-vdisplay-float.mjs:95-103` | 该断言永远绿；跑一次就把设备 scale 写成 `coerce` 后的值 | 未修 |
| 高 | B03 | `verify-browser-panel` 的 `newTab:true` 是死参数（壳侧不解析） | `scripts/verify-browser-panel.mjs:123-128`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#dropWorkspace@a5441aaa-394` | 「多页签」断言实际没建页签，属假覆盖 | 未修 |
| 高 | B02 | 历史 apk CI 的「工具输出 schema 契约门禁」结构必红：它只自建 manage 一个包，而门禁要求 7 个插件的 lib 在场；且一条门禁红会让后续 11 条全部 skipped | `.github/workflows/pr-gate.yml` | 分支 CI 长期红，且掩盖其余门禁的真实结果 | **已修（本轮）**：schema 门禁移到「插件单测门禁」的全量构建之后；第一个 job 的全部门禁步骤补 `if: always()`（失败不再掩盖后续）；本地按 CI 顺序复跑该门禁 PASSED（7 插件 153 分支）；此处保留历史修复，2026-11-13 起本仓 PR static 已不运行该门禁 |
| 高 | P04 | `android_file_incoming_status` 的 execute 会**抛异常**而不是返回错误对象：`queueDir()` 里的 `mkdirSync(tmpWorkspace())` 在只读/不可建环境直接 EACCES | `plugins/dsh-android-file-open/src/index.ts:79#expect=function%20queueDir%28%29%3A%20string%20%7B`、`:504` | 环境不可建时模型拿到引擎级异常（而不是结构化错误）；契约要求「工具永不抛、失败回错误对象」 | 未修（0.14.1 apk CI 实测：`工具输出 schema 契约门禁` 报 `branch#1 execute 抛错：EACCES: permission denied, mkdir '/data/user/0/com...'`；本机 Windows 同名路径会落到盘符根目录故不报——**环境相关的假绿**。修法建议：`execute` 包 try/catch 返回 `{ok:false,error}`，并同步在 `output.schema` 声明这两个字段，否则引擎会按整值拒绝） |
| 中 | K01 | 主 WebView 渲染进程死亡后没有任何重建路径 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:659#expect=crashFile.delete()`、`app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:217#expect=val%20task%20%3D%20Runnable%20%7B` | 崩溃后引导页被藏、看门狗刷 Toast，用户只能杀进程 | 未修 |
| 中 | K09 | 面板 `addView` 失败被静默吞掉，而 `expanded` 已置 true | `app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt:425#expect=%2F%2F%20%E7%90%83%E8%B4%B4%E8%BE%B9%E6%97%B6%E7%90%83%E5%BF%83%E8%B7%9D%E5%B1%8F%E8%BE%B9%2025dp%20%3E%2024dp%EF%BC%8C%E5%85%89%E6%99%95%E5%9C%86%E5%AE%8C%E6%95%B4%E5%9C%A8%E5%B1%8F%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E5%90%B8%E9%99%84%E5%90%8E%E5%85%89%E5%9C%88%E4%B8%8E%E7%90%83%E9%94%99%E4%BD%8D%E3%80%8D%EF%BC%89%E3%80%82`、`app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt:400#expect=val%20scale%20%3D%20minOf(sx%2C%20sy)` | 状态说面板在、屏幕上没有，且无日志 | 未修 |
| 中 | K04 | 审计 `result` 恒 `ok`、拒绝完全不落账 | `app/src/main/java/com/dsharnessmobile/shell/ControlAudit.kt:33#expect=object%20ControlAudit%20%7B` | 审计无法回答「谁执行了什么、结果如何」 | 未修 |
| 中 | P02 | （历史，入口已删）旧 manage 的 `verifyClick` 不认屏、`ui_tree`/`act_input` 收 `screenId` 却不投递；`vdInput` 的 `x` 字段污染曾修（回显点击坐标）。`plugins/dsh-android-manage` 已整目录删除，现状以 `plugins/dsh-android-phone-control` 的注册面为准 | 现状：`plugins/dsh-android-phone-control/src/index.ts:49#expect=export%20function%20registerPhoneControlTools(ctx%3A%20Context%2C%20bridge%3A%20PhoneControlBridge)%20%7B` | 旧判据仅作历史 | 无可执行入口 |
| 中 | S01 | 入口脚本注册数量与冒烟检查一致 | `dsh-host-web-compat/scripts/smoke-injections.mjs:56#expect=check('registers%20the%20polyfill%20%2B%20static-fallback%20%2B%20slot-guard%20%2B%20URL%20transforms'%2C%20transforms.length%20%3D%3D%3D%204` 与 `dsh-host-web-compat/lib/index.js:1699#expect=ctx.webServer.tapIndex((html)%20%3D%3E` | URL 补位独立于文件选择器，在客户端前执行 | 已验证 |
| 中 | B01 | `build-apk-013.ps1` 无条件重设 `$apkDir`，作废「apk 仓自包含布局」检测 | `scripts/build-apk-013.ps1@92f1851f-23#expect=%24apkDir%20%3D%20Join-Path%20%24Root%20%22dsh-mobile-apk%22` | 从 apk 仓根直跑时布局检测失效 | 未修 |
| 中 | B02 | （历史，目录已删）旧 vdisplay 插件测试用 `../../../dsh-mobile-apk/app/...` 相对路径，只在协调仓布局成立 | `plugins/dsh-android-vdisplay` 已整目录删除，该结构性必红随之消失 | 现状无此文件 | 已收口 |
| 中 | B01 | `build-apk-013.ps1` 注释称「Kotlin 单测由发布链保证」，而 `build-release.ps1` 全文没有 `testDebugUnitTest` | `scripts/build-apk-013.ps1:147#expect=%23%20%E5%AD%90%E8%BF%9B%E7%A8%8B%E6%97%A0%E7%95%8C%E8%AF%BB%20grep%20%E9%97%A8%E7%A6%81%EF%BC%880.13.8%20%23173%EF%BC%89%EF%BC%9A%E8%BE%93%E5%87%BA%E5%BF%85%E9%A1%BB%E8%B5%B0%20ProcIo.readBounded` | 「跑过单测」的保证不成立 | 未修（与 K11 可疑点 1 同源） |

### 3.2 逐块原始清单（未分级，按查点排列）

- [K01] 1. 主 WebView 渲染进程死亡后没有任何重建路径（已确认：`onRenderProcessGone` 在MainActivity.kt:659#expect=crashFile.delete()`view.destroy()`，全类 WebView 创建点只有 :193）。而 `GuidePageRenderer.showWeb()`（`GuidePageRenderer.kt:371-380#expect=%2F%2F%20%E6%97%A7%E5%AE%9E%E7%8E%B0%E7%9A%84%E6%9B%B4%E6%96%B0%E7%8A%B6%E6%80%81%E6%98%AF%E6%9C%AC%E7%B1%BB%E7%9A%84%E7%A7%81%E6%9C%89%E5%AD%97%E6%AE%B5%EF%BC%8C%E8%A7%86%E5%9B%BE%E4%B8%80%E8%A2%AB%20showWeb()%20%E8%97%8F%E8%B5%B7%E6%9D%A5%E7%8A%B6%E6%80%81%E5%B0%B1%E4%B8%8D%E5%8F%AF%E8%BE%BE%EF%BC%8C%E8%BF%99%E6%AD%A3%E6%98%AF`）随后会把引导页藏起、把已销毁的 WebView 置 VISIBLE，并在 `enginePageFailed` 为真时 `reload()`。后果：引擎健康后用户看到的是深灰空页（`:198` 设的中性深色底），冻结看门狗（EngineStartFlow.kt:96-126）会对一个死 WebView 每 20-30s 复判「页面无响应」并 Toast；源码注释所称「交由既有引擎监控/引导页路径恢复」在代码里没有实现（无第二处 `WebView(this)`）。安全网只有 Activity 被系统重建。
- [K01] 2. `MainActivity.onDestroy` 的 `webViewRef = null`MainActivity.kt:446#expect=internal%20fun%20showWeb()%20%7B`BrowserHostHolder.host` 却写了 `===` 守卫（:441）。触发条件（未证实于本机）：MainActivity 未声明 `launchMode`、也没有 `onNewIntent`（manifest + 源码 grep 均无），系统分享面板的 VIEW/SEND 在已有实例（尤其 ConsoleActivity 在前台）时会以 standard 模式新建第二个实例——旧实例随即 onDestroy 把 `webViewRef` 清空，`DeviceControlService`（`app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt`；该坐标已随重构失效——文件现只有 125 行且不再持有 webViewRef）此后恒报「页面不在场」。同源风险：两份启动流/监控/看门狗/回收定时器并存，`OverlayService.frameConsumer` 被后 Resume 者覆盖。
- [K01] 3. `pickToken` 是进程级随机 UUID（`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3400#expect=fun%20ensurePickToken()%3A%20String%20%7B`，`ensurePickToken` 只在 companion 内存缓存），但MainActivity.kt:82#expect=private%20var%20webSystemBottomInset%20%3D%200`process.env.DSH_PICK_TOKEN`（dsh-host-web-compat/lib/index.js:1165#expect=%2F%2F%20Tool-row%20file%20links%20(issue%20%2366)%3A%20the%20chat%20tool%20`）并 fail-closed 校验 `x-dsh-pick-token`。而 `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:431-444#expect=internal%20val%20clientPluginFailureIds%3A%20List%3CString%3E%20get()%20%3D%20clientPluginFailureReasonIds` 明确支持「引擎先跑、app 后启动」的早退路径 ⇒ app 进程被杀重建后新 token 与仍活着的引擎 env 不一致，页面 `getPickToken()` 递的是新值 ⇒ `/api/android/dir-pick/*` 与 `/api/android/open-path` 403（后果未在本机复现，标未证实；代码可证的是两处取值来源不同生命周期）。
- [K01] 4. `WebUiChrome` 只剩沉浸式一条活链路：`applyImmersive`/`immersivePrefs`MainActivity.kt:215#expect=private%20fun%20scheduleSplashTimeout()%20%7B`copyTextNative`(:37)、`keepScreenOn`(:54)、`releaseWakeLock`(:72)、`pushSystemDark`(:94)、`cancelThemePush`(:120)、`setImmersivePersisted`(:27) 全仓零调用点（grep 确认），实际生效的是 `MainActivity.kt:1014#expect=if%20(pendingWebPresentation)%20showWeb()`/874/967 的私有同形副本与 onDestroy 的 `screenWakeLock` 释放。影响：本类注释与 ARCHITECTURE.md:15 都把它当作这四类 chrome 的执行面（漂移）；且两个 `screenWakeLock` 字段并存——将来把 `onKeepScreen`/`onSetImmersive` 接回本类，`MainActivity.onDestroy` 的释放不会覆盖新字段，回归老 Review 修过的「成对 acquire/release」泄漏形态。
- [K01] 5. WebView 信任边界在本块的两处锚点（评审已点名，均只做登记不改）：进程级 `CookieManager` 注入引擎鉴权 cookie（`MainActivity.kt:123#expect=android.webkit.CookieManager.getInstance().setCookie(EngineProbe.ENGINE_URL,%20cookie)``downloadSaver.openInExternalBrowser`，无 scheme 白名单MainActivity.kt:589#expect=pageRecovery.pause()`intent://`/`market://`/`tel:` 等任意 scheme 可经页面触发）。
- [K01] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:12` 说 EngineStartFlow.kt 为 539 行（同表 :9 MainActivity 918、:10 GuidePageRenderer 404），源码实测为 773 / 1175 / 419 行（`wc -l`，见该表自称「2026-09-14 当场实测」）。
- [K01] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:15` 说 WebUiChrome.kt 的职责是「沉浸式/剪贴板/常亮/主题推送（真源统一走 ShellState）」，源码里剪贴板/常亮/主题推送三组只有定义、无调用点（WebUiChrome.kt:37/54/94），生效面是 `MainActivity.kt:1014#expect=if%20(pendingWebPresentation)%20showWeb()`/967/874 的私有副本。
- [K02] 1. 【已确认，评审 §5.14 / I-5 / H-12 点名】`LogCollector.writeBootDiag`/`writeBootFail` 出口不过 `EngineAuth.redact`：LogCollector.kt:468-490 直接 `appendText(line)`，:544/562-590 的 `bootFailLine` 也不脱敏 detail；`MainActivity.kt:1597#expect=%22url%3D%24%7Brequest.url%7D%20status%3D%24%7BerrorResponse.statusCode%7D%20` 却把 `url=${request.url}` 写进 boot-diag，而页面 URL 形态是 `ENGINE_URL + "/?token=" + token`（`MainActivity.kt:537#expect=webView.loadUrl(EngineProbe.ENGINE_URL)``files/boot-diag.log`（对照 :885 是唯一过 redact 的日文件咽喉）。
- [K02] 2. 【已确认，注释与实现不符】`startEngine` 的 90s 冷却窗不是闸门：`withinCooldown`（:831）只用于打一行日志（:845-847），真门槛是 `portReachable || managedProcessAlive`（:832-834）。影响：端口未开且句柄已失（孤儿 linker64 / 句柄被覆盖）时任何调用方都能立刻再 spawn；`START_COOLDOWN_MS` 注释（:1519-1524「no new start within this window」）会让排障者误判「90s 内不会再起」。
- [K02] 3. 【已确认的代码事实，现场未证实】启动窗保护依赖同一个可被清零的时间戳：`bootAgeMs = now - EngineManager.lastStartAttemptAt`（`app/src/main/java/com/dsharnessmobile/shell/EngineService.kt#EngineService@474b15c0` + WatchdogV2.kt:146），而该字段在 stopEngine:1271 / resetCooldown:1333 / rollbackToOld:1382 / EngineStartFlow.restart:702 都被置 0，置 0 后 bootAgeMs 变成 epoch 量级，「托管子进程仍在启动窗内」这条保护立即失效，刚 spawn 的引擎可能被 RESTART(force) 再杀一次；且时间戳取的是 kill 前的 `now`（:825 取、:867 写，中间 killExistingEngine 最长约 13s），实际启动窗比 90s 短。
- [K02] 4. 【未证实，属设计取舍】`DEGRADED_LOG` 无计数、无阶梯：WatchdogV2.kt:96-99 命中 engine.log 尾 4KB 的 `plugin tree failed to load`/`UncaughtException` 即判 DEGRADED_LOG，而 :70-71 只对 DEGRADED_HTTP 计数、:136 直接早退 IDLE（`app/src/main/java/com/dsharnessmobile/shell/EngineService.kt#scheduleStartup@8d4b77c5` 还每拍 `UndoGate.disarm`）。影响：HTTP 活着但插件树挂死的引擎永不自愈（理由「重开会打断活动 turn」成立），但也没有任何升级路径或用户提示，只能手动重启。 **2026-09-21 部分修复**：`plugin tree failed to load` 这条签名（装配失败，**不可自愈**）已放行到 undo 决策并免于熔断锁死（`WatchdogPluginTreeTest` 5 例，含改前必红断言）；`UncaughtException` 仍保持 IDLE（活动 turn 不得被打扰）。
- [K02] 5. 【已确认的代码事实，误杀未证实】`killExistingEngine` 的 pkill 比注释宽：注释称「pnpm/脚本子进程不含 bin.js web 特征，不会被误杀」（:1314-1316），实际命令是 `pkill -f "bin.js"`（:1318），没有 web 约束；同 uid 下任何命令行含 `bin.js` 的进程（例如 agent 工具里跑 `node xxx/bin.js`）都会被每次启动/重启杀掉。另 `.waitFor()` 无超时，同步阻塞调用线程（含看门狗线程）。
- [K02] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说 `shellEnv()` 注入 `DSH_ADB_*`/`DSH_ADB_FULLACCESS`，源码 ```app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3157#expect=%2F%2F%200.14.0%EF%BC%9A%E5%86%85%E7%BD%AE%20adb%20%E9%80%80%E5%BD%B9%E2%80%94%E2%80%94DSH_ADB_*%20%E6%8E%88%E6%9D%83%E5%BF%AB%E7%85%A7%E4%B8%8D%E5%86%8D%E6%B3%A8%E5%85%A5%EF%BC%88%E5%BC%95%E6%93%8E%E4%BE%A7%E7%89%B9%E6%9D%83%E9%9D%A2%E6%94%B9%E7%94%B1%20Shizuku%20%E6%89%BF%E8%BD%BD%EF%BC%8C``` 注明 0.14.0 内置 adb 已退役、环境 map 里没有这两个键。
- [K02] 漂移：`docs/AGENTS/ARCHITECTURE.md:45` 说 WatchdogV2.kt 负责「boot 恢复用户同意状态」，源码该文件已无任何 Receiver（`ActivityManager`/`BroadcastReceiver`/`Intent`/`IntentFilter` 只剩零使用的 import，WatchdogV2.kt:3-8），BOOT_COMPLETED 处理在 `BootReceiver.kt:23-36`。
- [K02] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧行数表给 LogCollector.kt 记 332 行（2026-09-14 实测），现为 931 行；同表 EngineService.kt 记 201 行，现为 246 行。
- [K03] 1. `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:205#expect=return%20false%20%2F%2F%20No%20staging%2C%20transaction%20write%20or%20retry%20ledger%20for%20a%20broken%20installation%20package.` —— 刷新失败 catch 里 `SnapshotTransaction.rollback(...)` 的返回值未判、紧接着无条件 `clearMarker`，与 `SnapshotTransaction.recover` 的 D-3 处理（app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt#SnapshotTransaction@58a126f2-699「回滚失败不得无条件清 marker」）自相矛盾，也与同文件的 `applyRecovery`（:308-313 把失败明细写进 `pendingRecoveryFailure`）不对称。触发：swap 中途抛异常且回滚有任一条目失败（例如删不净的 live 子树），marker 被清、失败条目无人上报。后果链：下一次刷新若在写 SWAPPING 之前就抛异常（空间断言拒绝 §7.2-F-4、或 stage 派生的任何异常），catch 会走 `rollback(marker=STAGED)`，而 `collectDisplacedNames`(`app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt:2274#expect=private%20fun%20collectDisplacedNames(previous%3A%20File%2C%20out%3A%20MutableSet%3CString%3E)%20%7B`) 会把残留的 `.snapshot-previous` 当成回滚源逐条覆盖回 live —— 即旧的工厂树被静默“复活”盖在新树上；此后 `hasResidue && snapshotFresh()` 的回收门（:253）也可能把仍需的残渣删掉。建议按 `recover` 的口径改：`if (!result.ok) { 保留 marker + 上报告警 } else clearMarker()`。
- [K03] 2. `app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt#finish@149a9f0e-289` —— 空间断言覆盖面窄于审查 §7.2-F-4 / B12 的原始发现：断言跑在解压完成之后（stage 已付过 2.5 GB 量级空间），解压阶段本身仍无任何 StatFs 前置检查（`EngineManager.extractSnapshotTo` :434 直调解压），所以「解压中途 ENOSPC → 报运行时更新失败」的原症状还在；且 required 只由 live profiles 体积推导（`backupBytes + 25% + 64MB`），当 live profiles 明显小于 staged（回滚补偿删剩 / 半合并的现场，正是「失败→留残渣→空间紧→更易失败」的自我强化回路）时，`mergeTree` 补入文件的新分配不在预算内，`SnapshotFs.sizeOf`(:89) 还会把不可读条目按 0 静默低估。后果：断言放行后仍在合并中途 ENOSPC。另有一致性问题：`InsufficientSpaceException` 的可照做文案只进 `lastRefreshFailure`/boot-fail.log，用户界面拿到的是通用「运行时更新失败」（`app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:924#expect=%2F%2F%200.14.2%20FX1-A%EF%BC%9A%E8%BD%AE%E6%8D%A2%E6%94%B9%E7%94%B1**%E6%97%B6%E9%97%B4**%E9%A9%B1%E5%8A%A8%E3%80%82%E6%97%A7%E5%AE%9E%E7%8E%B0%E5%9C%A8%20onProgress%20%E9%87%8C%20tick%2B%2B%EF%BC%8C%E8%80%8C%E5%9B%9E%E8%B0%83%E9%A2%91%E7%8E%87%20`），B12 要的「专门文案」只实现了一半。
- [K03] 3. 在线更新指纹错配已由共享事务与 `.online-snapshot` 身份绑定修复：freshness 同时要求当前内嵌 SHA 等于记录的 base SHA、committed fingerprint 等于 archive SHA；在线探活确认前保留 journal/source，冷启对未确认 SWAPPED 回滚。可达性仍受 S-10 限定（默认 manifest URL 为空，显式配置才进入网络路径）。新逻辑单测已增加，Gradle 与设备证据待本轮验证。
- [K03] 4. 在线更新两步 rename、无冷启journal及删除旧回退源的失败链已由共享 `SnapshotTransaction` journal/stage/previous 替换：STAGED解压中断丢弃、SWAPPING中断回滚、SWAPPED未健康确认时冷启回滚；旧 `usr-old` 不作归属证明，也不会被新路径递归删除。覆盖失败与重入负例已加，Gradle/设备证据待验证。
- [K03] 5. `app/src/main/java/com/dsharnessmobile/shell/SnapshotExtractor.kt#verdict@03806333` 与 `:142` —— 同一条目把 `entry.size` 累加进 `done` 两次（一次用于上限判定、一次用于进度），于是总量上限 `maxTotalBytes = 8 GiB` 实际在约 4 GiB 处触发，`onProgress` 上报的解压字节数约翻倍（解压条在解压到一半时即报满）。后果：S-10 想要的「快照真实体量 3–5 倍余量」实际只剩约 1.6 倍，偏大的合法快照会被判成「解压炸弹」中止（错误文案指向超限而真因是重复计数）。进度口径同时失真——EngineStartFlow 的「已写入 N MB」由它派生。
- [K04] 1. 【已修·本轮，见 §3.1】 （已证实，机制层）`jsString` 的 U+2028/U+2029「修复」编译成恒等替换：`AndroidBridge.kt:945#expect=internal%20fun%20escapeLineSeparators%28quoted%3A%20String%29%3A%20String%20%3D%20quoted` 源码是 `.replace(<裸 U+2028 字符>, "<单个反斜杠>u2028")`，第二个实参在 Kotlin 里是同一个字符（`\uXXXX` 是转义，不是六个字符）——编译产物 `app/build/tmp/kotlin-classes/debug/com/dsharnessmobile/shell/AndroidBridgeKt.class` 常量池里只有裸 U+2028/U+2029 两条字符串常量（`\x01\x00\x03 E2 80 A8`），没有 `\u2028` 转义串，两个实参去重成同一条 ⇒ 该行不做任何转义。为什么单测还是绿的（现场反证）：JVM 单测类路径显式引入了另一份实现 `org.json:json:20240303`（`app/build.gradle.kts:256#expect=testImplementation(%22org.json%3Ajson%3A20240303%22)` 注释自陈「本地单测用真实 org.json，android.jar 桩在 JVM 里抛 Stub!」）；`BrowserHostNavigationPolicyTest.kt:129-141` 在恒等替换下仍判绿（`app/build/tmp/kotlin-classes/debugUnitTest/.../BrowserHostNavigationPolicyTest.class` 的常量池含断言用 `\u20` 字面量，`app/build/test-results/testDebugUnitTest/TEST-…BrowserHostNavigationPolicyTest.xml` 现场读到 tests=9 failures=0），只可能是这份 jar 的 `quote` 自己转义了 U+2028/U+2029（其 `JSONObject.class` 内含写 `\u` 的字符串字面量，与该区间转义实现相符）。设备运行时用的是 Android 框架 `org.json`，与单测类路径不是同一实现 ⇒ 这条绿的判据测不到设备行为，是假保证。设备侧是否真需要该转义（审查 §3.1-C3 / F-3 断言 `JSONObject.quote` 不转义该区间）本轮无本机复算手段，未证实。
- [K04] 2. （已证实，旧链）审计语义曾把真实结果塞进 args，`result` 恒 `ok`，拒绝不落账：`ControlAudit.kt:33#expect=object%20ControlAudit%20%7B` 硬编码 `.put("result","ok")`，而调用方把真值放进 `args`；范围拒绝又早于 `audit(...)`，安全事件零留痕（审查 §5.3）。该调用方 旧 `ShellOps.flush` 已随旧控制链删除；现行 `sh*` 记账在 `NativePrivilegeExecution` 回执与 `ControlAudit`，新链的审计完整性尚无设备证据。
- [K04] 3. （已证实，旧链，已退役）跨语言「逐字同规则」在带空白文本上不成立：壳侧编码器在符号表阶段就 trim，参考实现直接取原文，而跨语言 fixture 393 行里 0 行 text/desc 带前后空白，门禁看不见差异。`ControlProtocolV2.kt`、`ControlProtocolV2Test.kt` 与 manage 的 `protocol-v2.ts` 已全部删除，现行手机回执由 Rust 控制器编码；本条只作历史取证。
- [K04] 4. 旧实现以跨文档历史和缓存层栈判定返回，页面新开的层有机会被跳过。现以当前文档的回执触发根级历史。详见 [WebUI 导航](WEBUI-NAVIGATION.md) 与 `BackGate.kt:30#expect=fun%20decide%28canGoBack%3A%20Boolean%2C%20pageResult%3A`。
- [K04] 5. （已证实、审查 §5.7 未修）`MuxClient` 文本帧重组缓冲无总量上限：`MAX_FRAME` 只管单帧（`MuxClient.kt:45`、`:167`），`textBuf` 是唯一的跨帧累积器（`:56`），`0x1` 起始帧持续 `fin=0` + 无限 `0x0` continuation 即可无界增长（`:172-173`）→ OOM；缓解措施只有「引擎不可信」这一条的威胁模型判断，没有代码兜底。
- [K04] 备注（登记面而非代码缺陷）：`scripts/bridge-symmetry-baseline.json` 的 `preferenceGetters` 里 `getOverlayEnabled` 条目已过期，见下方漂移行。
- [K05] 1. 【已由删除面收口，保留历史】旧壳侧 `DeviceControlService.REAL_SCREEN_OPS` 与旧引擎 `screen-scope.ts` 的 op 集合曾不一致，默认 `virtual-only` 下会误拒 `state`/`webSnapshot`/`webAction`。当前这两个入口已删除：手机工具的屏幕范围由 Rust 计划读 `ScreenScopePrefs` 事实后判定，无障碍执行只剩 `NativeA11yExecution` 一条。这段差异不再存在于现状代码，随旧控制链一起失效；恢复旧工具面时须重新对账。
- [K05] 2. 【已确认】`GlobalActionCatalog.kt:33-34` 把 `menu`/`mediaPlayPause` 的 minSdk 写成 31，真实引入版本是 36（本机 SDK `platforms/android-36/data/api-versions.xml` 与 `android-36.1` 均为 `since="36"`；本仓 `docs/AGENTS/ACCESSIBILITY-API.md:101#expect=%7C%20%60MEDIA_PLAY_PAUSE%60%20%2F%20%60MENU%60%20%7C%2036%20%7C` 也写 36）。触发：API 31-35 机型且 ROM 的 `getSystemActions()` 返回空集（规则③ `GlobalActionCatalog.kt:47-48` 会按 API 下限放行）→ 动作被宣传为可用，`performGlobalAction` 返回 false → 「全局动作 menu 被系统拒绝」——正是该目录注释声称要消灭的「工具说能做、点了没反应」。且 `app/src/test/java/com/dsharnessmobile/shell/GlobalActionCatalogTest.kt:63-64` 断言 API 31 上整表可用，测试正在保护这个错值（改对会让该用例变红）。
- [K05] 3. 【已确认·审查 §4.1-V-C0b（P1，0.14.0 报告、0.14.1 状态表标「未修」）】`api-below-30` 被映射成「等待重试/改用坐标」两条错指引。`rootProbe` 在 API<30 产出 `reason="api-below-30"`（:362-364），而 `handleSnapshot` 的文案只有 no-window 与 else 两支（:903-910），于是 API<30 的虚拟屏取树失败会得到「已有窗口但当前读不到语义树（可能仍在启动/切换中）：等待 1-2 秒后重试 android_ui_dump」——真因是平台没有 `getWindowsOnAllDisplays`，重试永不成功。对照 `handleScreenshot` 的 API<30 分支（:746-748）文案是对的，两处口径不一致。
- [K05] 4. 【随旧队列删除，保留历史】旧壳侧 `latch.await(12, SECONDS)` 与引擎 `a11yExec('screenshot', …, 12_000)` 的零余量曾把「截屏慢」渲染成「无障碍没在跑」。当前截屏由 Rust 计划签发时限、`NativeA11yExecution` 在适配预算内取原始帧，再经 `native-image-delivery.ts` 交付；没有回填长轮询，也不再与 `vdInput`/`shExec` 共用单槽队列。当前真正待验的是原生截屏在各 API 级别与虚拟屏上的时限与失败文案，尚无设备证据。
- [K05] 5. 【未证实】`global` op 没有屏维度却按屏回执。`performGlobalAction(entry.id)`（:1330）不接受 displayId，但 `global ∈ REAL_SCREEN_OPS`，成功后回执被补上 `screenId`/`displayId`/`actionMode=a11y`（:669-674）。于是 `android_ui_global {screenId:"virtual-1", action:"back"}` 会回「已在 virtual-1 执行」，而 BACK 实际落在持有输入焦点的屏（通常是真实屏）。未证实：本轮为只读排查，未在设备上验证虚拟屏 active 时 `performGlobalAction` 的真实落点。
- [K05] 漂移：`docs/AGENTS/ARCHITECTURE.md` 仍把 `DeviceControlService.kt` 描述为含屏幕范围执行点与 browser/vd/sh 分支的千行实现。当前源码该文件只保留系统绑定、`nativePlatformService`、共享文件令牌与兼容 `WindowPick`；语义树、动作与截屏已在 `nativecontrol/NativeAccessibilityPlatform` 与 `NativeA11yExecution`。该表需按现状重写。
- [K05] 漂移：`docs/AGENTS/ARCHITECTURE.md:65` 说 ShizukuProbe.kt 被 MainActivity、DeviceControlService、VdisplayController 依赖，源码零引用——`grep -rl ShizukuProbe app/src/main` 只命中 `app/src/main/java/com/dsharnessmobile/shell/ShizukuProbe.kt` 自身（main 与 test 均无其它引用）。
- [K05] 本条已由本次文档更新收口：`docs/AGENTS/ACCESSIBILITY-API.md` §7 不再写「多窗口窗口选择面未接」。源码现状是 `getWindowsOnAllDisplays()` + `WindowPick.order` 保留兼容判据（`app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt:97#expect=internal%20object%20WindowPick%20%7B`，回归 `app/src/test/java/com/dsharnessmobile/shell/WindowPickTest.kt`），真正的原生窗口选择仍需设备验证。
- [K05] 漂移：`docs/AGENTS/ACCESSIBILITY-API.md:101#expect=%7C%20%60MEDIA_PLAY_PAUSE%60%20%2F%20%60MENU%60%20%7C%2036%20%7C` 说 `MENU` / `MEDIA_PLAY_PAUSE` 为 API 36，源码 `app/src/main/java/com/dsharnessmobile/shell/GlobalActionCatalog.kt:33-34` 写 minSdk=31（SDK `api-versions.xml` 两个 android-36 平台均 `since="36"`，支持文档口径，影响见可疑点 2）。
- [K06] 1. ~~双引号内的命令替换不被扫描~~ **已修（issue #674），随后整体退役**：旧 `ShellOps.exec` 的 `"` 分支会整段吞掉引号区域且不递归，`decideScreenCommand` 再经 `stripQuotedText` 抹白引号，于是内层屏命令被 `ALLOW`。现行 `shExec` 不走 shell：`$`、反引号与未闭合引号在 Rust 词法层直接拒绝（`native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`）。历史形态保留取证价值，不再有生产入口。
- [K06] 2. （历史，旧链）`capture`/spool 面无生产调用方，大输出被 16 KiB 内联路径截断：旧 `ShellOps.exec` 读 `capture` 参数，而引擎侧投递从不带它。`ShellOps.kt` 已删除；现行 `shExec` 由 `NativeShizukuExecution`/`ShizukuTransport.runNativeDiagnostic` 执行，输出经 `NativeShellOutput.compact` 有界截断并显式回 `truncated`（`NativePrivilegeExecution.kt:52#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C`）。
- [K06] 3. （历史，旧链）「危险命令黑名单在壳侧复查」曾不成立：AIDL 注释声称壳侧判定，实际壳侧无黑名单。现行准入在 Rust `shell_policy.rs`：`shExec` 只放行只读查询，`termuxExec` 阻断 `mkfs`/`reboot`/`pm uninstall`/`of=/dev/` 等，`rootExec` 只做有界性检查后交独立 Root 授权（`native/phone-control-core/src/controller.rs:1269#expect=if%20matches!(operation%2C%20%22shExec%22%20%7C%20%22rootExec%22%20%7C%20%22termuxExec%22)%20%7B`）。`shRemove` 未注册，当前无删除入口。
- [K06] 4. 【旧链路，当前不可经手机工具触达】`ensureBound` 15s 预算与 `shExec` 20s 执行时限叠加可越过旧引擎 25s 入队时限，属旧队列 S-6 缺口。旧队列与 `shExec` 工具注册均已删除；若恢复 privileged shell 工具，必须先给出总预算小于工具超时的证据，并按 `noReplay` 语义处理假失败。
- [K06] 5. `MainActivity` 两处直连 `ShizukuTransport.runShell`，绕开 `ShellOps.scopeDenied` 这个执行点（未证实有实害）。`unlockLegacyStorageApi29`（`app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#unlockLegacyStorageApi29@57c87be8)%20%7B`）与 `unlockRestrictedSettingsViaShizuku`（`app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#unlockRestrictedSettingsViaShizuku@02acb44e)%3A%20String%20%7B`）的命令是固定 argv、不含屏幕命令词，故当前不构成真实屏绕过；但「所有特权命令都过执行点复查」这条不变量在此不成立，后续若有人把模型可控串接进来即失守。
- [K06] 漂移（历史）：旧 BRIDGE-API 副本称 ShizukuTransport/ShizukuUserService 是固定 argv、16KB 输出上限且引擎拿不到任意 shell 面（AIDL v1），源码早已是 `PROTOCOL_VERSION = 6`（execCapture 落盘面），`ShellOps` 又向引擎暴露过任意 `sh -c`。现行 `shExec` 由 Rust 只读词法限制，`sh -c` 不可达（`app/src/main/java/com/dsharnessmobile/shell/ShizukuUserService.kt:32#expect=const%20val%20PROTOCOL_VERSION%20%3D%206`）。
- [K06] 漂移（注释）：`app/src/main/aidl/com/dsharnessmobile/shell/ShizukuUserService.aidl:31` 说「危险命令黑名单仍在壳侧判定」，源码壳侧无任何黑名单（`app/src/main` 下 grep `黑名单|dangerous|危险命令` 零命中），黑名单只在 `plugins/dsh-android-bridge/src/index.ts`。
- [K06] ~~漂移（注释）~~ **已修**：`app/src/main/res/xml/file_paths.xml:2#expect=%3C!--%20FileProvider` 原注释曾称「与 MainActivity.OPEN_READER_ROOTS 同步」，已随双层护栏扩展改写并对齐至 `app/src/main/java/com/dsharnessmobile/shell/ChooserAllowlist.kt` 与 `app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:792#expect=val%20file%20%3D%20java.io.File(path)` 的 `isReaderAllowed` / `PathOpen.chooserUri`。
- [K06] 漂移（提示文案）：`app/src/main/java/com/dsharnessmobile/shell/ShizukuProbe.kt:71` 说「本应用清单尚未声明 rikka.shizuku.ShizukuProvider，属已知未落地项」，`app/src/main/AndroidManifest.xml（ShizukuProvider）#expect=android%3Aname%3D%22rikka.shizuku.ShizukuProvider%22` 已声明该 provider（`android:authorities="${applicationId}.shizuku"` 在 `:208`）。
- [K06] 补充：旧镜像抽查的 `screen-scope.ts`、`shell-ops.ts`、`control-queue.ts` 与 `test/screen-scope.test.mjs` 已随旧控制链删除，不再有逐字节镜像面。当前 bridge 的镜像面是 `index.ts`、`native-shared-bridge.ts`、`shared-notifications.ts`、`notify-projection.ts`、`route-auth.ts` 与 `native-client.ts`；壳侧 `ShellOps` 与其屏幕范围 fixture（`app/src/test/resources/screen-scope/`、`scripts/gen-screen-scope-fixture.mjs`）也已一并删除；现行命令准入由 Rust `shell_policy.rs` 自带的单测覆盖。
- [K07] 历史 F-10/V-R0：当前 `displayIdForAlias` 与 `aliasForDisplayId` 会调用 `touch`；`VdisplayController.kt:113#expect=fun%20reclaimIdle(context%3A%20Context)%3A%20List%3CString%3E%20%3D%20synchronized(lock)%20%7B` 按最近使用时间回收。原生能力轮询不续租，原生虚拟屏执行接入时需验证活跃使用的续租。
- [K07] 2. 未证实（有触发条件，与 S-8 同族）：`touch()` 与 `status()` 都在 `synchronized(lock)` 之外读 `records`，而 `records` 有跨线程写者（计划执行的 `create/destroy`、主线程 reaper 的 `reclaimIdle`）。旧队列删除后写者只剩这两类；F-10 的修法（在 status/select/input/screens 里刷新）一落地，主线程就会在遍历中撞上执行线程的 `records.remove` → ConcurrentModificationException 打穿主线程。修 F-10 时必须同时把刷新点收进锁内。
- [K07] 历史 V-R5：Shizuku 绑定前的快速检查不能保证并发安全；当前 `create()` 在分配资源的同一锁内复查注册表，有屏则直接复用。
- [K07] 4. 已确证（V-R7）：`attachViewerSurface` 用 `runCatching { record.display.setSurface(surface) }` 吞掉失败（`:495`），但 `record.viewerId/viewerSurface` 已被占用（`:492-493`）且 `status()` 因 `state=active` 回 `ok:true` → 宿主 `attached=true`，黑屏且重开修不好；同处 `viewerBounds`（`:116`、`:520-523`）无上限、`VdisplayHost.destroy()` 也不注销，Activity 每次重建留一条永不回收的 JSON，并被 2s 轮询的 `status()` 整个序列化。
- [K07] 5. 已确证（S-8）：`VdisplayHost.onMain`（`:207-213`）没有 catch —（a）`block` 在主线程抛异常时（`releaseViewerSurface → status → kickBind/Shizuku 往返`）经 `main.post` 成为主线程未捕获异常 = 进程闪退；（b）2s `latch.await` 超时只回 `main-thread-timeout`，不报是哪个 block。`BrowserHost.kt` 是同一份实现的第二份（S-8 要求两份同改）。
- [K07] 6. 【旧执行点已删除，历史取证】旧 `DeviceControlService.handle` 与 `ControlCarrier` 曾把 `vdInput` 交给 `VdisplayOps`，而当时的 bridge/a11y 内容 op 集合不覆盖 `vdInput`，`VdisplayController.input` 也直接调 Shizuku `input -d`、未读 `ScreenScopePrefs`，因此 `real-only` 可真实注入虚拟屏。当前这三个入口都已删除：vd 计划只经 `NativeVdisplayExecution` 绑别名与 generation，再调 `VdisplayController.executeAuthorized`，范围在固定 argv 执行前复查，错误码固定 `screen-out-of-scope`。旧缺口不再存在于现状代码；新链仍需设备验证。
- [K08] 1. 【已确认，S-8 / R1】`workspaces` 与 `currentWorkspace` 跨线程。控制队列线程在 `workspaceFor` 里写 map（:187-192，由 :506 `switchTo(workspaceFor(session))` 每次 op 触发），主线程在 `applyVisibility`（:821）与看门狗（:871）里遍历同一张 `LinkedHashMap`；`currentWorkspace`（:184）无 `@Volatile`，而 `onMain`（:1661-1673）只有 `finally` 没有 `catch`。复现：模型连开新会话页面 + 用户侧栏展开（300ms 一拍 `setStageBounds` → `applyVisibility`）。一次 CME 即 uncaught on main Looper = 进程闪退，且 `workspaces` 可能停在半写状态。
- [K08] 同族【已确认，R2 / H-1】：`workspaces` 无上限、无 LRU/TTL，全仓无 `onTrimMemory`（grep 零命中），`MAX_TABS=8` 只是每工作台上限，也没有「会话被删除 → `dropWorkspace`」的可信信号。每个新 session 开页即多一个 WebView，驻留到 Activity 销毁。
- [K08] 2. 【已确认，S-7 / R3 / R6 / F-6】浏览器 op 在控制队列线程上忙等：`awaitNavigation`（:1101-1107）用 `Thread.sleep(40)` 自旋，冷启动预算 10s（:1087）；而内置错误页的 `onPageStarted` 被守卫 `return`（:670）不推进代次 → DNS 立即失败时必然等满预算再 `return ok:true`（:1088）。影响：一次 `browser_open` 最坏占住整条设备控制队列 10s（a11y / vd / `sh*` 全排队），回执仍是成功（`reason` 只有 `status()` 带出）。
- [K08] 3. 【**删除点已补：issue #672**；以下为原始取证】截图生命周期与回执：`shotOp` 写 `filesDir/home/tmp/dsh-tmp/browser-shot-<ts>.png`（:1565），全仓 grep `browser-shot` 只命中这一处写入点、无任何删除点，而 :1590 的 note 与工具层文案都称「读完即删」；`health` 是字面量 `"ok"`（:1589，契约声明 `ok|suspect`）；失败分支 `lastError.ifBlank { "shot-failed" }`（:1581）会把上一次遗留的 `lastError`（如 `load-error:-2`）当成截图失败原因。影响：长任务磁盘累积（全页 ARGB_8888 PNG 100%）+ 失败原因误导。**现修法**：新增 `ShotCachePolicy`（`app/src/main/java/com/dsharnessmobile/shell/ShotCachePolicy.kt`），`shotDir()`（`BrowserHost.kt#shotDir@9dfac68c`）每次取落点前按「1 小时 TTL → 数量上限 32 → 总量上限 128 MiB」清理历史 PNG，只认 `browser-shot-*.png`；壳侧 note 与工具层 description 同步改成与实现一致（不再写「读完即删」）。`DeviceControlService.pruneShots` 只管 `shot-` 前缀（screencap），与本策略互不覆盖。
- [K08] 4. 【已确认，H-7 / F-1 / F-4 / F-8】回执与能力不实四处：① `caps()` 的 `rendererProcesses:0`、`cdpEnabled:false`、`browserWebViewAvailable:true`、`androidxWebkitCompiled:true`、`densityOverrideSupported:false`（:1015-1017）与 `status().available:true`（:912）全是常量，被 P03 的 `facts.ts/tier.ts` 当设备事实消费；② `applyDocumentStartScript` 在能力门不过时静默 `return`（:1196），而 `viewportOp`/`setViewport` 成功体只有 `ok/route/width/height`（:1117、:1131），不报 `scriptApplied/degraded`（隔壁 `identityResult`:1182-1189 是如实上报的）→ 视口没生效也回 ok；③ 视口区间两侧不同源：面板 240..4096（dsh-client-ui-responsive/src/client/mobile/native-browser-adapter.ts#NativeBrowserSession@03d9aba6、browser-tab.tsx:54）vs 壳侧 240..3840（:482、:1122、:1159），面板校验通过、壳侧拒、面板不渲染错误 → 用户看到「什么都没发生」；④ 隔离 WebView 无 `onReceivedHttpError`、无 `setDownloadListener`（grep 只命中可信 WebView：`MainActivity.kt:1590#expect=override%20fun%20onReceivedHttpError(view%3A%20WebView%2C%20request%3A%20WebResourceRequest%2C%20errorResponse%3A%20WebResourceResponse)%20%7B`、:648），404/403/500 与「点了 PDF」在 `loadState` 上仍报 `loaded`、在工具回执上仍是 `ok:true, changed:false`。
- [K08] 5. 【已确认，S-3 / F-9】「隔离」只是无桥，不是存储隔离：`app/src/main/java` 全域无 `setDataDirectorySuffix` / `removeAllCookies` / `WebStorage.deleteAllData`，也无 `browserClearData` 一类清理 op（grep 零命中），而引擎鉴权 cookie 注入的是进程级 `CookieManager`（`app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#notifyRouteFailed@d49b9a37`）。影响：隔离 WebView 与引擎会话共用 cookie/存储池，AI 访问过的站点 cookie/localStorage 持久驻留且用户无撤销入口；请求级过滤一旦出现缺口，被解析到回环同源的请求会带引擎 cookie。
- [K08] 未证实：请求级过滤把 `ws`/`wss` 也纳入 scheme 判定（BrowserHostNavigationPolicy.kt:87），似假定 WebSocket 握手会进 `shouldInterceptRequest`；Android 是否真把 WS 升级交进该回调，本轮未在设备上确认。若否，页面可用 `ws://127.0.0.1:3080/` 绕过 403 面（验证法：加载公网页后 `new WebSocket("ws://127.0.0.1:3080/")`，看 `blockedRequests` 是否 +1、logcat 是否出 `dsh-browser`）。
- [K08] 漂移：`docs/AGENTS/ARCHITECTURE.md:18` 说 `BrowserHostNavigationPolicy.kt` / `BrowserOverlayPolicy.kt` 为 210 / 82 行，现场 `wc -l` 是 231 / 86 行（同行的 BrowserHost.kt 1813 与文档一致）。
- [K08] 漂移：`dsh-client-ui-responsive/src/client/mobile/`native-browser-presentation.ts:21#expect=%2A%20Android%20%E5%8E%9F%E7%94%9F%E8%A7%86%E5%9B%BE%E5%9C%A8%20DOM%20%E4%B9%8B%E9%97%A8`` 中的注释说明浮层遮挡。源码 `BrowserHost.kt:1637#expect=*%20%E5%8E%9F%E5%85%88%E8%BF%98%E6%9C%89%E4%B8%80%E6%9D%A1%20foreignViewer` 明写 foreignViewer 判定已随按会话隔离删除。
- [K09] 1. `activeSessionId` 的 id 域混用（已确认代码事实，影响未在设备复现）：`OverlayService.kt:471-472#expect=%2A%20%E6%A8%AA%E5%B1%8F%E5%BC%80%E7%9A%84%20400dp%20%E9%9D%A2%E6%9D%BF%E8%BD%AC%E5%88%B0%E7%AB%96%E5%B1%8F%E5%88%99%E7%9B%B4%E6%8E%A5%E8%B6%85%E5%87%BA%E5%8F%AF%E7%94%A8%E5%AE%BD%EF%BC%88%60displayMetrics.widthPixels%20-%20%E7%90%83%20-%20%E8%BE%B9%E8%B7%9D%60%EF%BC%89%E3%80%82` 把 `api-session/status` 的 agentId 写进 `activeSessionId`，而 `OverlayPanel.kt:1073-1076` 的 A-R5 口径明说「agent id 不得当 session id」，且清理只发生在 `userPinnedSession` 为真时（`:1062-1064`）。该值随后被三处消费——`session/prompt` 的 sessionId（`OverlayService.kt:619#expect=rp.x%20%3D%20spot%5B0%5D`）、pending 匹配（`OverlayPanel.kt:177-181`）、完成位比对门（`OverlayReport.kt:373-372`）。两者不同域时症状为发送落到不存在/别的会话、待答卡不显示、完成文案永不出现。源码自述该映射未确证（`OverlayService.kt:500-501#expect=gravity%20%3D%20Gravity.TOP%20or%20Gravity.START`）。
- [K09] 2. 面板窗创建失败由 `addOverlayWindow` 记录 `dsh-overlay` 日志。失败时 `showPanel` 回滚展开状态并清空窗口参数（`OverlayService.kt:510#expect=if%20%28%21addOverlayWindow%28unit%2C%20pp%29%29%20%7B`）。
- [K09] 3. 自动收起守卫覆盖不到待答卡草稿（已确认）：守卫是 `!panel.hasDraft()`（`OverlayService.kt:507#expect=unit.visibility%20%3D%20View.VISIBLE`），而 `hasDraft`（`OverlayPanel.kt:960`）只看输入行 `inputBox`；提问卡的「输入你的答案」存在 `qCustom` 与卡片 EditText（`OverlayPanel.kt:71`、`:734-744`）。轮次结束时先 `dropPendingFor`（`OverlayService.kt:497#expect=WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL%2C` 使 `pendingKind` 变空）再过 900ms 自动收起（`:509-515`）。触发：展开面板 → 提问卡输入到一半 → 不提交 → 引擎轮次结束或 `turn_end` 清理（`OverlayLiveFeed.kt:163#expect=%2F%2F%20%20%20%E9%83%BD%E7%BC%BA%20%20%20%20%20%20%E2%86%92%20%E4%B8%8D%E7%BD%AE%E4%BD%8D%EF%BC%8C%E4%BA%A4%E7%BB%99%E6%9D%83%E5%A8%81%E4%BF%A1%E5%8F%B7%20api-session%2Fstatus%20%E7%9A%84%E9%BB%98%E8%AE%A4%E6%96%87%E6%A1%88%E3%80%82`）→ 答案与卡片一起消失且无提示。
- [K09] 4. 自动收起分支里的 `flashStatus("已完成")` 是死调用（已确认，坑 148 已登记）：`OverlayService.kt:510-511#expect=if%20%28%21addOverlayWindow%28unit%2C%20pp%29%29%20%7B` 先 `hidePanel()`（`:327` 同步置 `expanded=false`）再 `flashStatus`（`:686` 有 `if (expanded)` 守卫）→ 永不显示；真正可见的是 `:516-518` 的 else 分支。影响：无用户可见后果（完成位已接管提示），但会误导维护者以为此处有反馈。
- [K09] 5. `frameConsumer` 避让帧恒为 0px 的死通道（已确认）：`OverlayService.kt:735-743#expect=val%20entry%20%3D%20tables.optJSONObject%28key%29%20%3F%3A%20continue` 把 `lastRight`/`lastBottom` 恒置 0，`replayFrame`（`:748-752`）重放同样 0px；`emitFrame` 在拖动松手、开合面板、onDestroy 都向 WebView 注入一次 JS（消费方 MainActivity.kt:319#expect=internal%20var%20webViewRef%3A%20WebView%3F%20%3D%20null`）。影响：0.13.2 起不再挤开页面属预期，但排查「WebView 被挤开一条缝」类旧症状会误入此路，且每次拖动松手多一次跨进程 `evaluateJavascript`。
- [K09] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:27-34` 说 OverlayService.kt 772 / OverlayHalo.kt 164 / OverlayPanel.kt 1217 / OverlayReport.kt 325 行，源码实测 `OverlayService.kt` 785 / `OverlayHalo.kt` 168 / `OverlayPanel.kt` 1222 / `OverlayReport.kt` 384（差 59 行正是块H 的 CompletionNotice 段）；**0.14.9-preview 块J 已把该表刷新到 923 / 224 / 1527 / 72 并新增 `OverlayRecall.kt` 198 行**（OverlayReport 行未动，仍按上面的实测口径）——表侧漂移随之失效，本条保留作为块H 的证据。
- [K09] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:29` 与 `dsh-mobile-apk/docs/AGENTS/modules.md`（该表已改写，:74 不再指 OverlayService.kt；此处为历史坐标） 说「应答 POST /api/respond 全信封，approval value={sessionId,approvalId,outcome}；question 取消发 ok:false error cancelled」，源码 `OverlayPanel.kt:831` 是 POST /api/$events/result、payload={args:{clientId,eventId,outcome}}，审批取值 allowed-once/rejected（`OverlayPanel.kt:614-617`）、提问跳过是 kind=rejected 加 error{name:UserQuestionError,code:cancelled}（`OverlayPanel.kt:917-923`）；同族过期注释仍在源码里：`OverlayPanel.kt:25#expect=class%20OverlayPanel%28private%20val%20svc`、`OverlayPanel.kt:487`、`OverlayLiveFeed.kt:171#expect=%2F%2F%200.13.8%20G1-2%EF%BC%88%E7%BC%BA%E9%99%B7%20B-2%EF%BC%89%EF%BC%9Aturn_end%20%E5%90%8C%E6%97%B6%E6%B8%85%E7%90%86%E8%AF%A5%E4%BC%9A%E8%AF%9D%E7%9A%84%E5%BE%85%E7%AD%94%2F%E5%BE%85%E5%AE%A1%E6%89%B9`
- [K09] 漂移：`dsh-mobile/docs/0.14.1-preview-OVERLAY-COMPLETION-CARD.md` 的 1.1 表说 OverlayService.kt 673 / OverlayPanel.kt 1046 / OverlayLiveFeed.kt 172 / OverlayHalo.kt 91 / OverlayTheme.kt 33 行，源码实测 785 / 1222 / 196 / 168 / 38；该详档被源码注释当准绳引用（`OverlayService.kt:108#expect=internal%20var%20pendingKind%20%3D%20%22%22%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%2F%2F%20%E5%BE%85%E7%94%A8%E6%88%B7%E5%A4%84%E7%90%86%E6%80%81%EF%BC%9Aquestion%20%2F%20approval%20%2F%20%E7%A9%BA%EF%BC%88updateBallOnly%20%E6%B4%BE%E7%94%9F%EF%BC%89`、`OverlayReport.kt:252`）
- [K09] 漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 说 flashStatus 在 `OverlayService.kt:667#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D`，源码该函数在 `OverlayService.kt:681#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E5%87%BA%E5%B1%8F%E6%B6%88%E5%A4%B1%E3%80%8D%EF%BC%9B%E5%9B%9B%E5%90%91%EF%BC%8C%E5%90%AB%E4%B8%8A%E4%B8%8B%E7%95%8C%EF%BC%89%E3%80%82`
- [K10] 1. 决策链与动作链的记账只走 `LogCollector`（`NotifyDecisionQueue.kt:194/200/229/271/281/299/316/334/338/367/382/388`、`NotifyActionReceiver.kt:89/101/110/119/127`），而 `LogCollector.log` 在采集器未开时直接 return（`LogCollector.kt:795`，闸门 `MainActivity.kt:1375#expect=val%20decision%20%3D%20BackGate.decide%28view.canGoBack%28%29%2C%20result` 缺键即 false）⇒ 默认设备上「点了动作 → 是否落盘 → 是否投递成功」全链路零可观测面，`files/notify-responder.log` 里没有任何 decision 行（只有 `NotifyBridge` 的 waterfall/ready/cancel 行）。这与已修的 J-2（NotificationContractTest.kt:206#expect=val%20ts%20%3D%20uiSource(%22src%2Fclient%2Fandroid-bridge.ts%22)` 要求投递结果改走 `NotifyProbe`）是同一族缺陷，只是当时只修了 `NotifyStore`。影响：用户报「批准没生效」时无法从设备取证。
- [K10] 2. 历史 N-8/H-17：前台延后队列原本只在内存。fx2 改为 `notify.deferred.v1` 私有 preferences 日志，`NotifyStore.start` 恢复；同步提交失败不推进来源偏移，补投结算失败保留原条目。既有八条容量、五分钟 TTL 和会话覆盖保持。JVM 自检通过，进程回收、通知撤销与磁盘失败的设备验收仍待第三阶段；系统通知与日志不具备原子事务。
- [K10] 3. `PostStatus.STALE` 分支（`NotifyDecisionQueue.kt:323-327`，404/410 才触发）在本版本不可达：设备实测网关对未知 eventId 返回 200 no-op（`coord:docs/0.14.0-preview-ACCEPTANCE-LEDGER.md:177` 的 NT-17 注、`coord:docs/NEXT-ITERATION-PLAN-2026-09-12.md:1440` NT-17B）⇒ 旧事件会被判 `OK`、标记 `submitted` 并本地撤通知（`NotifyDecisionQueue.kt:310-316`），用户以为答复已提交而引擎从未收到，「该请求已失效」文案永不出现。已登记为未决项，未证实有壳侧可行替代信号（评审建议查 cancel 帧）。
- [K10] 4. FIX-2 的可见反馈面是 `OverlayService.flashStatus`，而它要求面板展开且只闪现 2.5s（`OverlayService.kt:1139#expect=internal%20fun%20flashStatus%28msg%3A%20String%29%20%7B` 的 `if (expanded)` 守卫，坑 148 已记该可见性条件）⇒ 「通知已延后」「通知未授权」这类提示在面板收起（最需要提示的前台场景）时依然不可见，`ShellListener`（`NotifyCenter.kt:156-167#expect=%2F**%20%E6%B8%A0%E9%81%93%E8%AF%B4%E6%98%8E%EF%BC%88%E8%B7%9F%E9%9A%8F%E8%AF%AD%E8%A8%80%EF%BC%89%E3%80%82%20*%2F`）只解决了「零实现」，没解决「不可见」。影响：开启抑制后用户仍可能观察到「什么都没发生」。
- [K10] 5. 渠道降级结果被空串固化：`resolveChannel` 把 `chosen = null` 写成 `channel.<category> = ""`（`NotifyCenter.kt:415-407#expect=if%20(index%20%3D%3D%200)%20%22create%22%20else%20%22migrated%22%2C`），`channelFor` 命中已初始化标记后直接 `stored.ifEmpty { null }` 返回、不再复查 `getNotificationChannel`（`:361-371`）；`selectedCache` 同进程内同样固化。用户按自检页文案去系统设置把 importance 调回高优后，应用仍永久判「已降级为静默」并只发静默条目（`:443-463` 文案继续报降级）——除非清数据或换新候选 ID。源码级可判，本轮无设备复现。
- [K10] 漂移：
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md:70` 说 `NotifyCenter.kt` 834 行，源码（`wc -l`）是 1051 行。
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md:71` 说 `NotifyStore.kt` 287 行，源码是 537 行。
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md` 模块表缺 `NotifySuppressQueue.kt`（0.14.1 新增，只在 `docs/AGENTS/modules.md:38#expect=%7C%20**SnapshotUserData.kt**%20%7C%20%E7%94%A8%E6%88%B7%E9%85%8D%E7%BD%AE%E4%BF%9D%E7%95%99%E3%80%81legacy%20backup%20%E4%B8%8E%E6%B4%BB%E5%8A%A8%E9%85%8D%E7%BD%AE%E4%BC%A0%E8%BE%93%20%7C%20%60prepareStagedSnapshot%60%20%E4%BF%9D%E7%95%99%20%60settings.yaml.imported%60%20%E5%B9%B6%E6%8A%91%E5%88%B6%E5%B7%A5%E5%8E%82%20reseed%EF%BC%9B%60configurationDocument%60%20%E9%80%89%E6%8B%A9%E7%9C%9F%E5%AE%9E%20web%20profile%20patch%EF%BC%9B%60exportConfiguration%2FimportConfiguration%60%20%E5%8E%9F%E5%AD%90%E6%9B%BF%E6%8D%A2%2F%E5%AF%BC%E5%85%A5%E5%A4%87%E4%BB%BD%EF%BC%8C%E6%97%A7%E5%85%B1%E4%BA%AB%20YAML%20%E4%B8%8D%E8%A6%86%E7%9B%96%E5%B7%B2%E8%BF%81%E7%A7%BB%20patch%EF%BC%9B%60retireReseededFactorySettings%60%20%E4%BB%85%E9%9A%94%E7%A6%BB%E5%B7%B2%E7%9F%A5%E7%A9%BA%E5%B7%A5%E5%8E%82%E6%A8%A1%E6%9D%BF%E3%80%82legacy%20backup%20%E4%B8%8D%E5%A4%8D%E6%B4%BB%E5%B7%B2%E8%BF%81%E7%A7%BB%20YAML%E3%80%82%20%7C` 有条目）。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/OverlayReport.kt:233-234` 注释说与 `notify-projection.ts` 的 `reportOutcomeLabel` 逐字同构，实际 `interrupted` 文案不同——`plugins/dsh-android-bridge/src/notify-projection.ts:68` 是「被中断（进程重启）」，`OverlayReport.kt:244` 与 `NotifyCenter.kt:1062#expect=manager.notify(` 是「被中断」。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 注释指向 `OverlayService.kt:667#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D` 的 `flashStatus`，实际在 `OverlayService.kt:681#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E…105332 tokens truncated…不占用（A/B 各开一页 + `ownerSessionId` 跟随最后下推会话） | 只吃 ws：**positional**（`argv.find(x => x.startsWith('ws://'))`，`:12`）；`--serial` 被解析后 `void SERIAL` 丢弃（`:14-15`），纯摆设 | `node scripts/verify-browser-panel.mjs <ws> [--serial <s>]` | ① 多页签项在只有 1 页时**显式 SKIP**（`:66-73`），且脚本用来建多页的 `newTab:true` 是死参数（见可疑点 2）→ 覆盖面被高估；② 错误页用例要等 25s（`:103`），DNS 慢会假红；③ 结尾不 close，留两个隔离页签；④ 桥调用统一写成 `window.androidBridge.<m>.call(window.androidBridge, ...)`（`:37`），与其它套件的 `?.` 调用风格不同，桥面改名时是另一套报错形态 | 同 `verify-browser-host`；错误页用例需能解析出「不可达主机」（`no-such-host.invalid`） |
| `scripts/verify-vdisplay-viewer.mjs` | 虚拟屏查看器两相契约：A 基线（`real` 恒不可镜像且带 reason、`displayId=0`）、B 创建（`active` 且 `displayId != 0`）、C1 收起态**不得被程序自动展开**且舞台不可见、C2 手动展开后 stage 挂载 + `viewers[].presenting=true`、D `vdisplaySelect('real')` 必拒 `screen-not-selectable` 而虚拟屏必收敛、E 关闭查看器后 display 仍 `active`（再 `dumpsys display` 复核 `type VIRTUAL`）、F 重开重挂、G 销毁（或 `--keep` 保留） | 主 ws **必须是 `--ws`**（靠路径解析页面 DOM 与舞台矩形）；adb 只用于 E 步的 `dumpsys display` 复核，且**只在给了 `--serial` 时执行**（`:61-65`，否则打印 skipped） | `node scripts/verify-vdisplay-viewer.mjs --ws <ws> [--serial <s>] [--keep]` | ① 传成 positional（`node x.mjs <ws>`）→ 直接用法错误退出，不是「跑通了」；② 不给 `--serial` 时 E 步的 dumpsys 复核被静默跳过，报告仍是 PASS（覆盖度低于看起来的样子）；③ Shizuku 未注册 → B 步 `fail()` 抛错，**退出码是 1 不是 2**（见漂移 1），与真回归同形；④ C1 早期版本无条件等 stage 挂载，会把正确实现判成回归（`:97-104` 有历史注记），改动这块前先读那段注释；⑤ 头部声称的「多查看器仲裁」并未实现（可疑点 3） | Shizuku 已注册且 UserService 已绑定（`vdisplayStatus().ok=true`）；屏幕上限 `MAX_VIRTUAL_DISPLAYS = 1`（`VdisplayController.kt:40`），设备上已有别的虚拟屏会走幂等分支；a11y / 系统设置页可能被 Shizuku 拉起，会干扰同轮的别的用例 |
| `scripts/verify-vdisplay-float.mjs` | 浮窗与档位的**真源往返**：`vdisplay*` 桥面在场（5 个方法名）、`get/setVdisplayFloatEnabled` 往返并还原、`setVdisplayScale` 0.5/0.75/1 三档收敛并还原、非法档位不被采纳、选择器置灰（`real.selectable=false` 且带 reason）、`forceDestroyVdisplay` 幂等可达 | 只吃 ws：**必须 `--ws`**；`--serial` 被解析后 `void SERIAL` 丢弃（`:18`），无 adb 调用 | `node scripts/verify-vdisplay-float.mjs --ws <ws> [--serial <s>]` | ① 非法档位项是永久假通过且会改设备档位（可疑点 1）；② 浮窗 / 档位返回的是**裸值**（boolean / number）而非 `{ok:true}`，脚本用 `readBool` / `readNum` 兼容两种形态（`:43-44`），桥面若改回对象形态不会红只是读法变了；③ 第 5 步 `forceDestroyVdisplay` 内部会调 `status()`（`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt#forceDestroy@70bceedf`），Shizuku 未就绪时 `ok=false` → 该步必红，因此**这个套件也需要 Shizuku**，但头部注释没写 | Shizuku 已注册（第 5 步）；前四步纯偏好读写，不需要设备特权 |
| `scripts/verify-client-plugin-fail-recovery.mjs` | 客户端插件装配失败（页面 "Failed to load plugins"）纳入引擎故障自愈链：① 页面发布 `[dsh-boot-failed]` 契约行；② `boot-fail.log` 出现 `stage=client-plugin-tree-failed`；③ 自动退出到启动页（设备 UI dump + screencap）；④ 有界性反证（文档导航次数 == 1，无重载环）；⑤ 回滚动作（唯一点名 ⇒ 外科拔除；点不出名且清单未变 ⇒ known-good 整份；两者都不成立 ⇒ 断言无任何写回）；⑥ 健康启动回归（清理注入物后 `[dsh-boot-failed]` 不出现且 page-ready 出现）；⑦ 好插件零损伤（`profiles/web/node_modules/@dsh-android/**` 逐文件 sha256 与注入前相等） | 不用 CDP：纯 `adb -s <serial>`（`run-as` 读 boot-diag/boot-fail/undo-gate/engine.log、`uiautomator dump`、`exec-out screencap -p`、`am force-stop` / `am start`） | `node scripts/verify-client-plugin-fail-recovery.mjs --serial <s> [--timeout 240] [--keep]`；另有 `--self-test` 纯逻辑自检（离线、不碰 adb） | ① 缺证据一律 `INCONCLUSIVE`（exit 2），不得当通过；② `--keep` 不带时脚本自己清理注入物，健康启动回归判据 6 需完整跑完；③ 注入物是壳侧向 web profile `node_modules` 写 `@dsh-android/dsh-client-bad-probe`（包声明 `dsh.client`、有 `./client` 导出、import 期必抛），与 `verify-auto-undo.mjs` 走的引擎日志签名是两条路，不得混用；④ 30 分钟重试窗内会有 `decision=SUPPRESS` 前置不满足 | debug 包 + 应用可 force-stop/重启 + `run-as` 可用；快照刷新期禁跑（同上）；不需要 CDP forward，不需要 Shizuku |
| `scripts/verify-engine-log-copy.mjs` | 启动页「复制日志」的**真源侧**判据：当前代 `engine.log` 存在非空、全文可读并算 sha256、世代后缀文件 `.1..5` 与当前代相互独立（当前代全文不得出现在任何后缀里）、当前代含 token 行时脱敏必要性成立、打印「复制等式基准」（长度 + 指纹）供 UI 侧比对 | **纯 adb**：`adb -s <serial> shell run-as <pkg> <stat/cat>`（`:30`），不用 CDP、不建 forward | `node scripts/verify-engine-log-copy.mjs --serial <s> [--pkg <p>]` | ① 世代文件多达 5 个才扫（`:49`），更多代次不覆盖；② token 行为空时脱敏项打印 SKIP 而非 PASS（假绿边界要看清）；③ **UI 剪贴板一项脚本明确不判**（`:15`、`:77`），需要指引页可达后人工 / AI 复核——别把这份 PASS 当成「复制按钮可用」 | 应用已跑过一次引擎（生成 engine.log）；`run-as` 可用（debug 包） |
| `scripts/device-smoke.ps1` | T0 配置断言 → T1 headless 冒烟（真 bash）→ T2 黄金会话回归（工具名序列对比），一条链 | 走 `run-as com.termux`（**legacy Termux 形态**）与设备内 `/data/data/com.termux/...` 路径 | `pwsh scripts/device-smoke.ps1 -Serial <s>`，默认 `127.0.0.1:16416` | ① T1 依赖设备上手放的 `run-t1.sh`（两仓都没有，干净设备不可复现）；② T2 会**覆盖受控文件** `scripts/golden/last-run.json`，跑完工作树必脏；③ T2 是黄金序列比对，模型 / 提示词一变即红（不是产品回归）；④ 应用是内嵌形态（`/data/user/0/com.dsharnessmobile.shell/files/home`）时整条链的前提不成立 | 设备上装着旧 Termux 形态的 dsh 与 `.dsh/sessions/...` 会话目录；`$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe` 在场 |
| `scripts/deploy-device.ps1` | 把已构建的插件包推进**设备 profile 层** `node_modules`（termux 形态），然后重启 `dsh web` | adb push 到 `/data/local/tmp` → `run-as com.termux sh -c` 拷进 `~/.dsh/profiles/<Profile>/node_modules/@dsh-android/<pkg>` 并 `chmod -R a+rX` | `pwsh scripts/deploy-device.ps1 -Serial <s> [-Package <name>] [-Profile web]` | ① 最后一步 `..\web-restart.ps1` 不存在 → 重启静默失效（可疑点 5）；② 暂存目录是**仓库根的 `.deploy-staging`**（`:14`），与 `deploy-embedded.ps1` 共用同一路径（两者不可并跑）；③ `lib/index.js` 不存在直接 throw（`:11`），先跑 `scripts/build.mjs` | 插件已 `lib/` 构建；设备已装 Termux 形态 dsh 且 profile 目录存在 |
| `scripts/deploy-embedded.ps1` | 把插件推进**内嵌形态**：`/data/user/0/com.dsharnessmobile.shell/files/home/.dsh/profiles/web/node_modules/@dsh-android/<pkg>` | `adb push` → `run-as com.dsharnessmobile.shell sh -c` 拷贝 + `chmod` | `pwsh D:\coding\dsh-mobile\scripts\deploy-embedded.ps1 -Serial <s> -Package <name>`；**根目录硬编码 `D:\coding\dsh-mobile`**（`:5`），默认 serial 是真机 `10AF2B0GN0001F2`（`:1`），无 `-Profile` 参数（写死 `web`，`:17`） | ① `-Package` 语义有缺陷：既当仓库相对目录又当设备包名（传 `plugins/dsh-android-bridge` 会在 `@dsh-android/` 下嵌出同形子路径 → 插件解析不到）——须传**纯包名**（协调仓 `coord:docs/0.14.0-preview-VERIFICATION-LOG.md:211,253` 已登记为 N-5 未修）；② 与 `deploy-device.ps1` 共用 `.deploy-staging`，不可并跑 | 内嵌形态应用已装且跑过一次（`files/home` 已解压）；`run-as` 可用 |
| `scripts/t0-check.ps1` | `--dump-config` 输出里 `shell-termux` / `bash-sandbox` / `permission` 三行在场，且 `shell-termux` 不得是 `disabled` | `adb shell run-as com.termux sh -c` 调设备内 node 跑 `--dump-config` 并 `cat` 结果 | `pwsh scripts/t0-check.ps1 -Serial <s>` | ① 禁用判定正则写错（可疑点 4）→ 对「被禁」假绿；② 只在 `shell-termux` 后 200 字符窗口内找 `disabled`，dump 排版一变即漏；③ `matrix()` 行匹配是纯子串，插件改名可能误命中 | 设备内 Termux 形态引擎在位（`/data/data/com.termux/files/usr/lib/node_modules/@deepseek-ai/dsh`） |
| `scripts/e2e-phone-test.ps1` | 旧 RPC 端到端：`session.create` → `session.prompt`（让模型跑 bash echo/uname）→ 轮询 `session.history` 最多 120s | 纯宿主侧 HTTP，**不接 adb**：要求操作者事先把宿主端口转发好 | 无参数；`$base` 写死 `http://127.0.0.1:3081`，请求体落到 `D:\coding\dsh-mobile\.deploy-tmp` | ① 点号 wire + 旧端口 3081，而现行文档口径是 `forward 23080→3080`（`docs/AGENTS/build-and-env.md:60#expect=**%E6%A8%A1%E5%9E%8B%E7%9B%AE%E5%BD%95%E8%B7%A8%20job%20%E4%BA%A4%E6%8E%A5%EF%BC%88%E5%B7%B2%E9%9A%8F%E6%8F%92%E4%BB%B6%E9%80%80%E5%BD%B9%E5%A4%B1%E6%95%88%EF%BC%89**%EF%BC%9A%E8%AF%A5%E4%BA%A4%E6%8E%A5%E6%9B%BE%E4%B8%BA%E5%B7%B2%E9%80%80%E5%BD%B9%E7%9A%84%E8%83%BD%E5%8A%9B%E5%8F%91%E7%8E%B0%E6%8F%92%E4%BB%B6%E7%94%9F%E6%88%90`）且 `/api` 需 `EngineAuth` cookie（`历史 BRIDGE-API 副本（当前契约见§6 K04）`）→ 大概率直接被拒（未证实，本轮未实跑）；② 脚本内无 serial / pkg 参数，无法在多设备上选择；③ 轮询结束不判「有没有拿到回复」，只看最后一条事件类型 | 宿主转发在位 + 引擎 cookie；同目录 `scripts/dsh-agent-chat.ps1` 才是 0.13.3+ 的斜杠 wire 版本（它自己 `:4` 就写明本脚本是旧 wire 旧端口），新验收优先用它 |

**CDP 与 adb 的能力边界对照**

| 套件 | 走 CDP 的断言（DOM / devtools） | 走 adb 的断言（含系统读） | 有 adb 用户级操作（input / screencap / uiautomator / logcat）？ |
|---|---|---|---|
| `verify-webview-015.mjs` | 全部 39 条：DOM 锚点与 `getComputedStyle`、`window.__dshBoot__` 名册、`new Function` 逐段解析内联脚本、polyfill 活性与迭代器助手、`window.__dshBack*` 层栈读写、`androidBridge` 方法在场性 | 无（adb 只在命令行注释里手工建 forward） | 无 |
| `verify-state-sync.mjs` | 观测量：`hasAllFilesAccess` / `getOverlayEnabled` / `getImmersiveMode` / `getDevLogEnabled` / `a11yStatus` 的 getter 回读 | 真源改写与进程控制：`appops set/get`、`settings put/get/delete`、`am force-stop` / `am start -W`、`run-as` 改 shared_prefs XML、`pidof`、`forward`、`get-state` | **无**（不点屏、不截图、不读 logcat） |
| `verify-browser-host.mjs` | 全部：主页面 + 隔离 target 两条 ws 的 `Runtime.evaluate`（视口几何、UA/platform/touch/screen/media query、无桥断言） | 无 | 无 |
| `verify-browser-panel.mjs` | 全部：面板状态机（created/visible/tabs/pageGeneration/loadState/reason/title/ownerSessionId）与保活 | 无（`--serial` 被丢弃） | 无 |
| `verify-vdisplay-viewer.mjs` | 页面 DOM（`data-testid=vdisplay-stage`、`data-sidebar-right-expand`、舞台矩形）与桥状态（screens/viewers/select/bounds） | `dumpsys display` 一条（仅在 `--serial` 给定时）复核 `type VIRTUAL` 与包名 | **无**（虚拟屏画面本身没截图；坑 147 已说明 `screencap -d` 必失败） |
| `verify-vdisplay-float.mjs` | 全部：浮窗开关与档位的 get/set 往返、`screens[].selectable/reason`、`forceDestroyVdisplay` | 无（`--serial` 被丢弃） | 无 |
| `verify-engine-log-copy.mjs` | 无 | 全部：`run-as stat/cat` 读 `engine.log` 与 `.1..5`、本地复算 sha256 与脱敏必要性 | **无**（UI 剪贴板项明确留给人工） |
| `verify-client-plugin-fail-recovery.mjs` | 无（不用 CDP；契约行经 `boot-diag.log` 的设备文件读回，不走 devtools） | 全部：`run-as` 读 `files/boot-diag.log` / `boot-fail.log` / `undo-gate.log` / `engine.log`、`cordis.patch.yml` 基线逐字节比对、注入目录 sha256 清单、`am force-stop` / `am start -W` | **有**：`uiautomator dump` 证明引导页可见、`exec-out screencap -p` 留证（本清单里唯一带用户级原语的套件） |

**缺口结论（当前哪些验收面只有 CDP、完全没有 adb 用户级操作）**

- 上方 CDP 向的 7 个套件**一个都没有**执行 `input tap/swipe/text/keyevent`、`exec-out screencap`、`uiautomator dump`、`logcat -d`（七个文件逐个 `grep -c` 实算均为 0）。`scripts/verify-client-plugin-fail-recovery.mjs` 是清单里**唯一**带用户级原语的套件：`uiautomator dump` 证明引导页可见 + `exec-out screencap -p` 留证（仍不点屏）；全仓另一处带这些原语的是 `scripts/e2e-provider-ui.ps1`（`Shot` `:31-36`、`Tap` `:38-43`、`TypeText` `:45-50`），它不在本套件清单里。
- 因此**「用户看得见 / 摸得到」这一整面除 `scripts/verify-client-plugin-fail-recovery.mjs`（引导页可见性 dump + 截图）外只有 CDP 断言，没有脚本化的设备证据**，具体缺口（对应 `docs/AGENTS/emulator-test-protocol.md:29-42` 的必须双轨清单）：移动顶栏 / 抽屉 / 侧栏开关是否真能点到且不互相遮挡；虚拟屏 viewer 舞台在真实屏幕上的位置、缩放与遮挡（坑 50 的教训：几何缺陷只有截图能发现）；浏览器面板地址栏与隔离页的可见结果；错误页呈现（脚本只断言 `loadState=error` 与 `reason` 字段，没断言用户看到的页面）；浮窗 / 光环 / 通知与通知内应答；返回网关的逐级返回手势。
- 替代路径只有两条，都不在套件里：① `docs/AGENTS/emulator-test-protocol.md:61-90` 的「B 轨原语」是一段**人工复制粘贴清单**（截图 + `input` + `uiautomator dump` + logcat），落在 PR 描述的手工结论表里；② 会话内的 MCP 封装 `android_ui_describe` / `android_ui_resolve` / `android_ui_tap` / `android_screenshot`（协议文档 `:79-80` 注明底层就是上面几条命令，但证据仍要落盘成文件）。两者都不产出「每轮可复现、可归档」的脚本证据，PR 里的「功能完好」目前靠人自觉。
- 判据原文（`docs/AGENTS/emulator-test-protocol.md:4`）：**只跑 CDP 不算验收**；`:121-122` 规定 pass 的充要条件是 A 轨全绿**且** B 轨每步截图与预期一致，缺任一轨即「未验收」。

```mermaid
flowchart TD
  A["前置 设备在线 快照指纹在场且事务 marker 已消失 应用在前台"] --> B["重建 CDP target pidof 后 forward 29225 到 webview_devtools_remote_pid"]
  B --> C["读 json list 取 webSocketDebuggerUrl 主页面"]
  C --> D["verify-webview-015 DOM polyfill 内联脚本"]
  C --> E["verify-browser-host 隔离视口 身份 无桥"]
  C --> F["verify-browser-panel 面板 页签 保活"]
  C --> G["verify-vdisplay-viewer 两相契约 关闭不销毁"]
  L["verify-vdisplay-float 浮窗与档位往返"] --> M["第 5 步需 Shizuku 已注册"]
  H["verify-state-sync 只改外部真源 再轮询观测"] --> I["重启类用例 force-stop 重启 后 target 失效"]
  I --> J["未传 ws 自动重解析 传了 ws 恒连旧 target"]
  J --> K["未收敛判定 与真实回归同形"]
  N["verify-engine-log-copy 纯 adb 真源阅读"] --> O["复制等式基准 供人工比对剪贴板"]
  Q["全部套件 无 screencap 无 input tap 无 uiautomator"] --> R["用户可见结果无脚本证据 仅人工规范条款"]
  D --> P["失败出口 退出码 1 或 2 打印 FAIL 与实测值"]
  E --> P
  F --> P
  G --> P
  H --> P
  L --> P
```

## 7. 覆盖账本与校验

```bash
node scripts/check-code-map.mjs           # Check coverage, pinned source lines, IDs, and coupling evidence
node scripts/check-code-map.mjs --list    # Inventory only
node scripts/check-code-map.mjs --self-test   # 48 self-tests, including in-range, moved-anchor, symbol-body, universe-scope, expectation and coupling-baseline failures
node scripts/check-code-map.mjs --refresh-anchor-baseline # Refresh reviewed legacy source-line snapshots, symbol bodies and the coupling-edge set
node scripts/check-code-map.mjs --refresh-anchor-baseline --allow-coupling-drop # 显式声明「耦合边被删」（整节删 / 边移除）；不加则拒绝写盘
node scripts/verify-client-plugin-fail-recovery.mjs --self-test   # 客户端插件失败链的离线自检（不碰 adb）
```

Use `#expect=<URI-encoded-fragment>` inside the inline code reference for new or moved anchors. The fragment is matched as a **dedented line prefix** (at least 12 characters, and it must not stop in the middle of an identifier), not as a substring: a bare `%20` or `%7D` is rejected outright. When a coordinate is already pinned in the `sourceLines` baseline, an `#expect=` hit no longer short-circuits that pin. The baseline refresh command rejects new unannotated coordinates and increases in legacy-coordinate occurrence counts; review its diff before committing source-line updates.

三条判据一致性纪律（#988 / #1020 / #1023）：

- `@hash` 锚点的判决只有一份实现（`classifySymbolHashAnchor`：`exact` / `ambiguous` / `missing`），校验与 `--refresh-anchor-baseline` 都调它。refresh 遇 `ambiguous` **拒绝写盘并 exit 1**，消息给出 key、出现次数与三种可选处置 —— 旧实现 refresh 只查「至少一次」，于是 ambiguous 锚点能被刷进基线却永远判红，refresh 永远收敛不了。
- 耦合边基线（`couplings` 段）**双向**比较：新增边判 `coupling-unregistered`，消失边判 `coupling-vanished`。整节删掉不再是绿的。键 = `A -> B | 关系`（不含证据列：证据的行号会随任何编辑漂移，放进键等于重新引入行号耦合）。
- `--allow-source-lines-drop` / `--allow-coupling-drop` 是同一形制的显式声明：合法清理与静默降级形状相同，只能靠声明区分。

覆盖全域（脚本里定义，构建产物与第三方目录除外）：`app/src` 下**编译进产物的源与接口**（`*.kt`、`*.kts`、`*.java`、`*.aidl` 与 main/debug/release 源集的 `AndroidManifest.xml`；不含 `res/**`、`assets/**`、`*resources/**`）、`plugins/*/{src,test}/**`、三个子仓 src/lib、`scripts/{check-,verify-,build-,inject-}*` 与 `scripts/patches/**`、`scripts/snapshot-config/**`。

`app/src` 的口径按「这个文件变了，产物行为会不会变」定，不是按「它在不在 app/src 下」定（#1022）：跨进程接口（`aidl/`）与 Java 源都算产物源，资源与随包资产不算（它们分别由资源/资产类门禁守）。下面这 5 个文件因此需要显式登记 —— 新增同类文件时同样要登记，不会被任何 glob 自动收走。

<!-- COVERAGE
# #1022：app/src 全域按「产物源/接口」重定义后新纳入的 5 个文件（4 个跨进程接口 + debug 源集清单）
app/src/main/aidl/com/dsharnessmobile/shell/ShizukuUserService.aidl
app/src/main/aidl/com/dsharnessmobile/shell/IBrowserRenderer.aidl
app/src/main/aidl/com/dsharnessmobile/shell/IBrowserRendererCallback.aidl
app/src/debug/aidl/com/dsharnessmobile/shell/IBrowserSpike.aidl
app/src/debug/AndroidManifest.xml
-->

注入成员检查：plugin-dirs 的 externals 是当前注入集，retiredExternals 只保留历史源码位置。check-inject-completeness 对每个活动包和两个装配 profile 继续全量判定；自检包含缺活动包和缺成员的拒绝反例。

<!-- COVERAGE
app/src/main/java/com/dsharnessmobile/shell/ConsoleSessionStartGuard.kt
# 控制台 shell 的设备验收入口（debug 专用）：显式登记，不靠 glob 收
app/src/main/java/com/dsharnessmobile/shell/ConsoleShellOverride.kt
app/src/test/java/com/dsharnessmobile/shell/ConsoleShellOverrideTest.kt
app/src/main/java/com/dsharnessmobile/shell/ConsoleLaunch.kt
app/src/test/java/com/dsharnessmobile/shell/ConsoleLaunchTest.kt
app/src/test/java/com/dsharnessmobile/shell/ConsoleSessionSingleStartGuardTest.kt
app/src/main/java/com/dsharnessmobile/shell/FileExternalBridge.kt
app/src/main/java/com/dsharnessmobile/shell/PhotoCapture.kt
app/src/main/java/com/dsharnessmobile/shell/JsConfirmChromeClient.kt
app/src/main/java/com/dsharnessmobile/shell/PhotoCaptureController.kt
app/src/test/java/com/dsharnessmobile/shell/PhotoCaptureTest.kt
app/src/main/java/com/dsharnessmobile/shell/UpdateCardLayout.kt
app/src/test/java/com/dsharnessmobile/shell/UpdateCardLayoutTest.kt
scripts/verify-console-terminal-env.mjs
scripts/verify-console-pty.mjs
scripts/verify-source-mirror.mjs
scripts/check-api-route-auth-artifact.test.mjs
scripts/lib/snapshot-route-auth.mjs
scripts/build-injection-staging.test.mjs
scripts/check-inject-completeness.test.mjs
app/src/androidTest/java/com/dsharnessmobile/shell/SnapshotPreservationSafetyTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/XzDecodeProbeTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/FactoryRetirementSafetyTest.kt
scripts/verify-webview-settings.test.mjs
app/src/test/java/com/dsharnessmobile/shell/NotifyCenterPoisonEventTest.kt
app/src/test/java/com/dsharnessmobile/shell/NotifyPermissionRetryTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/NotifyDeferredRecoveryTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/IncomingRetentionTest.kt
app/src/debug/java/com/dsharnessmobile/shell/BrowserSpikeService.kt
app/src/debug/java/com/dsharnessmobile/shell/BrowserSpikeActivity.kt
app/src/androidTest/java/com/dsharnessmobile/shell/BrowserCompatSpikeTest.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserIsolationTier.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserProcessService.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserTabResources.kt
app/src/main/java/com/dsharnessmobile/shell/RemoteRendererHost.kt
app/src/main/java/com/dsharnessmobile/shell/MotionCoalescer.kt
app/src/test/java/com/dsharnessmobile/shell/MotionCoalescerTest.kt
app/src/debug/java/com/dsharnessmobile/shell/BrowserRendererHostActivity.kt
app/src/androidTest/java/com/dsharnessmobile/shell/BrowserRendererServiceTest.kt
app/src/main/java/com/dsharnessmobile/shell/CapturePipeDrain.kt
app/src/test/java/com/dsharnessmobile/shell/CapturePipeDrainTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/RendererCapturePipeTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/RendererCapturePipeDeviceTest.kt
app/src/main/java/com/dsharnessmobile/shell/ProfileNormalizeBackup.kt
app/src/test/java/com/dsharnessmobile/shell/ProfileNormalizeBackupTest.kt
app/src/main/java/com/dsharnessmobile/shell/ProfileNormalizationPublication.kt
app/src/test/java/com/dsharnessmobile/shell/ProfileNormalizationPublicationTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/ProfilePublicationDeviceTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/LateColdStartDeviceTest.kt
app/src/test/java/com/dsharnessmobile/shell/ProfileBackupOwnershipTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/ProfileBackupOwnershipDeviceTest.kt
app/src/test/java/com/dsharnessmobile/shell/SafeModeInsertBoundaryTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/SafeModeMigrationDeviceTest.kt
-->

<!-- COVERAGE
# 竖屏加号面板底部 sheet + 两段滚动（本 PR）：新增的设备验收脚本必须显式登记。
scripts/verify-composer-sheet-two-stage.mjs
# Linux 环境安装/健康/负控（CDP 层）：新增套件显式登记
scripts/verify-linux-environment.mjs
-->

<!-- COVERAGE
# P05：debug 专用的点击落点探针；只在仪器测试里被拉起（debug 清单 android:exported=false）。
app/src/debug/java/com/dsharnessmobile/shell/NativeControlClickFixtureActivity.kt
-->

<!-- COVERAGE
# 原生控制 M1/M2：隔离 JNI + 私有 Unix socket + Rust 核心。壳侧 adapter、JVM 单测与专用模拟器 IPC 用例；
# 全部只在隔离入口接线，不注册到 Application/Manifest/WebView bridge，也不参与旧控制轮询（见 NativeControlHost 头注释）。
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlCore.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlHost.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlSocketServer.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlFrames.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeScreenshotTrace.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeJsonSyntax.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlDispatcher.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeA11yExecution.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeAccessibilityPlatform.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePlatformFacts.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuFacts.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuExecution.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeRawTreeJson.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeImageResult.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeControlDispatcherTest.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeControlFramesTest.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeImageDeliveryTest.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuFactsTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativeControlIpcDeviceTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativeVirtualDisplayDeviceTest.kt
plugins/dsh-android-bridge/src/native-client.ts
plugins/dsh-android-phone-control/src/index.ts
plugins/dsh-android-phone-control/src/native-bridge.ts
plugins/dsh-android-phone-control/src/native-client.ts
plugins/dsh-android-phone-control/src/native-image-delivery.ts
plugins/dsh-android-phone-control/src/status-diagnostics.ts
glob:plugins/dsh-android-phone-control/test/*.mjs
scripts/build-phone-control-native.mjs
scripts/build-phone-control-native.test.mjs
-->

原生控制链路（M1/M2）是**并行于既有控制队列**的一条隔离通道，尚未进入生产接线：入口只有 `NativeControlHost.openIsolated`，它要求调用方在后台线程初始化 Rust 核心（`NativeControlCore.initialize`），再挂 `NativeControlSocketServer`（`control-v1.sock`）；传输是 4 字节大端长度前缀的 UTF-8 JSON 帧（`NativeControlFrames`，请求 64 KiB / 响应 2 MiB，字段与协议版本逐方法白名单），JSON 在交给 `JSONObject` 前先过 `NativeJsonSyntax` 的标准文法与 64 层深度检查。

一次请求的全部判据都在 Rust：`NativeControlDispatcher.handle` 只做 validate → `capabilities/status/cancel/execute` 分派；`execute` 依次 `prepare`（幂等回执直接返回）→ `commit`（只有 `dispatch=permitted` 才继续，否则撤回）→ Android adapter 在**紧邻真实 API 调用的同一回调**里执行授权闸（`publishFacts` + `validateDispatch`，一次性不可复用）→ `settle`。回执的 `screenId` 始终沿用获准计划，adapter 无权改写；`NativeA11yExecution` 仅在 `implements(plan)` 为真时承接点击/滚动/输入/截屏/取树，`NativeAccessibilityPlatform` 负责只读 Android 事实与原始树采集，`NativeRawTreeJson` 原样转交字段后由 Rust 生成 ref，`NativePlatformFacts` 只采集宿主实际持有的显示器与 scope（默认 `/ 损坏值由 Rust 收敛），`NativeShizukuFacts` 提供同代非阻塞事实与连接票据（代次 + 本地失效计数，票在 RPC 前取、票失效即丢弃迟到结果）。图像只在 `settle` 后按 callId 回读：`NativeImageResult` 携带 Rust 元数据与 JPEG，`NativeControlDispatcher.deliverImage` 校验屏/代次/尺寸上限/字节数与 SHA-256，任一不符即结构化拒绝。

引擎侧薄客户端是 `plugins/dsh-android-bridge/src/native-client.ts`（`createNativeClient`：端点只接受绝对 filesystem socket 路径、长度小于 104 字节；execute 只做白名单字段组装，不转发 facts/backend/caller/uid）。图像交付在 `plugins/dsh-android-manage/src/native-image-delivery.ts`：`runNativeImage` 先在派发前确认附件服务、JPEG 媒体类型、字节上限与模型输入模态，任一项不可确认即 `executed=no` 且不读屏；`deliverNativeImage` 只接受绑定同一 `screenId` 的回执，成功后交给既有 `attachments.saveImage` 与截图渲染面。原生库由 `scripts/build-phone-control-native.mjs` 交叉编译：唯一配置源是 `native/phone-control-core/build-config.json`，输出到 `app/build/generated/phone-control-jni/<abi>/libdsh_phone_control_core.so` 并附输入哈希与 ELF 校验清单；脚本不下载编译器、不删目录、`shell:false` 传参，`--verify` 只做既有产物的复核。

测试面与代码面一一对应：`NativeControlFramesTest`（帧长度/UTF-8/未知字段/深度）、`NativeControlDispatcherTest`（prepare/commit/settle 与一次性闸、迟到与取消、回执 screenId 不可改写）、`NativeImageDeliveryTest`（交付前授权、屏不一致、字节与哈希）、`NativeShizukuFactsTest`（未知不降级为否、票据代次失效）都是 JVM 单测；`NativeControlIpcDeviceTest` 是**只在专用模拟器**跑的 IPC 验收（真实 JNI + 私有 socket + 真实无障碍），默认 scope `virtual-only` 下真实屏点击必须被拒绝，`NativeControlClickFixtureActivity` 是 debug 专用、非导出的点击落点探针。`build-phone-control-native.test.mjs` 守配置解析、ABI 表、ELF 校验、清单哈希与 CLI 参数，不依赖 NDK。

`NativePlatformFacts.capture` 从 K07 的 `VdisplayController.nativeDisplayAllocations` 取已注册的壳侧虚拟屏，连同几何与私有分配身份交给 Rust。能力回执只暴露公开代次；`NativeVirtualDisplayDeviceTest` 覆盖别名复用、旧请求拒绝和销毁后撤出注册。

设置页设备导航：verify-webview-015 在桌面形态经账号菜单进入设置与手机控制，仍要求真实重置按钮存在、启用且有尺寸；缺少入口、页签或按钮的负控均判红。

Normalization publication protects an original before touching live state. `ProfileNormalizationPublication.publish` settles the successful or failed retention group only after the callback outcome; settlement failure keeps its pending original. `ProfilePublicationDeviceTest` exercises the actual EngineManager entry with full quotas, blocked temporary publication and unavailable backup storage.
`SafeModeMigrationDeviceTest` exercises the Android filesystem through `SafeMode.status/enter/exit`: identical duplicate markers converge, conflicting or non-regular markers remain untouched, and column-zero comments and complete originals survive an actual enter/exit round trip. Its isolated cache profile uses the production web path layout; it never changes the user's active profile.

An authorized cold-start attempt may continue passive foreground health observation behind a historical repair gate. `mayObserveColdStart` grants no spawn or retry authority. `MainActivity.onResume` resumes that observation without replacing its in-flight phase or restarting the engine. `LateColdStartDeviceTest` covers late health, pause/resume, preserved retry counts and newly armed repair rejection.

<!-- COVERAGE
dsh-client-ui-responsive/src/client/mobile/incoming-runtime.ts
dsh-client-ui-responsive/src/client/mobile/PreviewExternalAction.tsx
dsh-client-ui-responsive/src/client/mobile/PreviewExternalAction.module.css
dsh-client-ui-responsive/src/client/mobile/preview-external.locales.ts
dsh-client-ui-responsive/tests/preview-external.spec.tsx
dsh-client-ui-responsive/tests/incoming-runtime.spec.ts
dsh-client-ui-responsive/src/client/mobile/mobile-workspaces.ts
dsh-client-ui-responsive/src/client/mobile/mobile-workspaces.css.ts
dsh-client-ui-responsive/src/client/mobile/drawer-overlay-dismiss.ts
dsh-client-ui-responsive/tests/drawer-overlay-dismiss.spec.ts
scripts/verify-mobile-workspaces.mjs
dsh-client-ui-responsive/src/client/mobile/sidebar-bubbles.ts
dsh-client-ui-responsive/src/client/mobile/sidebar-bubbles.css.ts
dsh-client-ui-responsive/src/client/mobile/sidebar-bubbles.locales.ts
dsh-client-ui-responsive/src/client/mobile/sidebar-file-actions.ts
dsh-client-ui-responsive/src/client/mobile/sidebar-file-actions.css.ts
dsh-client-ui-responsive/src/client/mobile/sidebar-file-actions.locales.ts
dsh-client-ui-responsive/src/client/mobile/DocumentExternalMenuAction.tsx
dsh-client-ui-responsive/src/client/mobile/file-path-copy.ts
dsh-client-ui-responsive/src/client/mobile/file-path-copy.css.ts
dsh-client-ui-responsive/src/client/mobile/file-path-copy.locales.ts
dsh-client-ui-responsive/tests/sidebar-file-actions.spec.ts
dsh-client-ui-responsive/tests/file-path-copy.spec.ts
dsh-client-ui-responsive/src/client/models/provider-hint.tsx
dsh-client-ui-responsive/src/client/models/provider-hint.locales.ts
scripts/verify-sidebar-bubbles.mjs
scripts/verify-third-party-sidebar.mjs
scripts/patches/data/sidebar-bubble-reorder.mjs
scripts/patches/tests/sidebar-bubble-reorder.test.mjs
scripts/patches/data/sidebar-keep-wide-B2.mjs
scripts/patches/engine-versions.mjs
scripts/patches/data/custom-endpoint-discovery-960.mjs
scripts/patches/data/custom-first-model-row-960.mjs
scripts/patches/data/model-catalog-section-labels-960.mjs
scripts/patches/tests/custom-provider-form-960.test.mjs
scripts/patches/data/mobile-preview-notice.mjs
scripts/patches/tests/mobile-preview-notice.test.mjs
scripts/patches/data/settings-account-feedback-entry.mjs
scripts/patches/tests/settings-account-feedback-entry.test.mjs
dsh-client-ui-responsive/tests/custom-provider-form-960.spec.tsx
glob:scripts/patches/tests/fixtures/dsh-client-ui-settings-models-0.2.1-rc.3/**
scripts/patches/data/inspector-worker-expose-internals-472.mjs
scripts/patches/data/fs-local-link-F8.mjs
scripts/patches/data/profile-link-skip-PL1.mjs
scripts/patches/data/custom-provider-availability-1899.mjs
scripts/patches/data/plugin-pnpm-platform.mjs
scripts/patches/data/fs-local-digest-guard-B.mjs
scripts/patches/data/appboot-compile-resolution-S2.mjs
scripts/patches/data/boot-attribution.mjs
scripts/patches/data/initial-client-graph.mjs
scripts/patches/data/webserver-lazy-compression.mjs
scripts/patches/data/terminal-shell-candidates-T1.mjs
scripts/patches/data/subprocess-zsh-fpath-A1.mjs
scripts/patches/data/managed-port-bind-EP1.mjs
scripts/patches/data/reasoning-envelope-1304.mjs
scripts/patches/tests/inspector-worker-expose-internals-472.test.mjs
glob:scripts/patches/tests/fixtures/dsh-experimental-inspector-0.2.1-rc.2/**
glob:scripts/patches/tests/fixtures/dsh-client-ui-sidebar-0.2.1-rc.2/**
glob:scripts/patches/tests/fixtures/dsh-client-ui-sidebar-right-0.2.0-rc.2/**
glob:scripts/patches/tests/fixtures/dsh-client-ui-sidebar-right-mobile-0.2.0-rc.2/**
# 0.14.3 actual new source/fixture ledger (not execution evidence)
app/src/main/java/com/dsharnessmobile/shell/RootMaintenanceLease.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserHostProfile.kt
app/src/main/java/com/dsharnessmobile/shell/EnginePageRetryPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/PendingJsEntry.kt
app/src/main/java/com/dsharnessmobile/shell/NotifyTailSplit.kt
plugins/dsh-linux-bootstrap/test/rollback-trace-1528.test.mjs
plugins/dsh-linux-bootstrap/test/asset-bundle-rollback.test.mjs
plugins/dsh-linux-bootstrap/test/install-offline-and-error-persist.test.mjs
plugins/dsh-linux-bootstrap/test/upgrade-cleanup-and-data-preserve.test.mjs
app/src/main/java/com/dsharnessmobile/shell/WorkspaceReclaim.kt
app/src/main/java/com/dsharnessmobile/shell/PendingJsDrain.kt
app/src/main/java/com/dsharnessmobile/shell/ForegroundPageRecoveryPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotFingerprintPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/ProfilePackageManifest.kt
app/src/main/java/com/dsharnessmobile/shell/LinuxAssetIO.kt
app/src/main/java/com/dsharnessmobile/shell/LinuxAssetPrepare.kt
app/src/test/java/com/dsharnessmobile/shell/ProfilePackageManifestTest.kt
app/src/test/java/com/dsharnessmobile/shell/OwnershipRepairCoreTest.kt
app/src/test/java/com/dsharnessmobile/shell/RootMaintenanceLeaseTest.kt
app/src/test/java/com/dsharnessmobile/shell/ProcIoSettlementFixtureTest.kt
app/src/test/java/com/dsharnessmobile/shell/ShizukuCaptureSettlementFixtureTest.kt
app/src/test/java/com/dsharnessmobile/shell/ShizukuRpcLeaseWiringFixtureTest.kt
app/src/test/java/com/dsharnessmobile/shell/StartupLifecycleOwnershipTest.kt
app/src/test/java/com/dsharnessmobile/shell/EngineBootContinuationTest.kt
app/src/test/java/com/dsharnessmobile/shell/ForegroundPageRecoveryPolicyTest.kt
app/src/test/java/com/dsharnessmobile/shell/ForegroundPageRecoveryWiringTest.kt
app/src/test/java/com/dsharnessmobile/shell/SnapshotFingerprintPolicyTest.kt
app/src/test/java/com/dsharnessmobile/shell/SnapshotMigrationPolicyTest.kt
app/src/test/java/com/dsharnessmobile/shell/BrowserHostCommandWiringTest.kt
scripts/patches/ptc-android-native-A1.mjs
scripts/patches/pi-upstream-streaming-020.mjs
scripts/patches/resolve-engine-patch-target.mjs
scripts/build-apk-engine.mjs
scripts/build-apk-engine.test.mjs
scripts/patches/data/undo-safe-transaction-snippet.mjs
scripts/patches/data/registry-scan-c4.mjs
scripts/patches/data/client-index-loader-barrier.mjs
scripts/patches/data/appboot-scope-fastpath-S1.mjs
scripts/patches/data/frontend-index-no-store.mjs
scripts/patches/data/chat-tail-metrics.mjs
scripts/patches/data/session-client-time-zone.mjs
scripts/patches/upstream/pi-ai-1.1.0.patch
glob:dsh-client-ui-responsive/src/client/mobile/upstream-browser/**
app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt
app/src/main/java/com/dsharnessmobile/shell/OAuthReturnLink.kt
app/src/main/java/com/dsharnessmobile/shell/RepairActivity.kt
app/src/main/java/com/dsharnessmobile/shell/RepairChatArchive.kt
app/src/main/java/com/dsharnessmobile/shell/RepairChatArchiveUi.kt
app/src/main/java/com/dsharnessmobile/shell/RepairSessionWriter.kt
app/src/main/java/com/dsharnessmobile/shell/RepairConversationStore.kt
app/src/main/java/com/dsharnessmobile/shell/RepairModelClient.kt
app/src/main/java/com/dsharnessmobile/shell/RepairModelConfig.kt
app/src/main/java/com/dsharnessmobile/shell/RepairModelNotice.kt
app/src/main/java/com/dsharnessmobile/shell/EngineEndpoint.kt
app/src/main/java/com/dsharnessmobile/shell/RepairState.kt
app/src/main/java/com/dsharnessmobile/shell/RepairToolCallParser.kt
app/src/main/java/com/dsharnessmobile/shell/RepairTools.kt
app/src/main/java/com/dsharnessmobile/shell/RepairYaml.kt
app/src/main/java/com/dsharnessmobile/shell/UserCopy.kt
app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt
app/src/main/java/com/dsharnessmobile/shell/GuideChrome.kt
app/src/main/java/com/dsharnessmobile/shell/GuideManagementController.kt
app/src/main/java/com/dsharnessmobile/shell/SplashPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/SplashStore.kt
app/src/main/java/com/dsharnessmobile/shell/StartupPrefsNormalizer.kt
app/src/main/java/com/dsharnessmobile/shell/PythonPackages.kt
app/src/main/java/com/dsharnessmobile/shell/SplashOverlay.kt
app/src/androidTest/java/com/dsharnessmobile/shell/GuideViewportDeviceTest.kt
app/src/main/java/com/dsharnessmobile/shell/SplashToggle.kt
app/src/main/java/com/dsharnessmobile/shell/SplashSettingsPage.kt
app/src/main/java/com/dsharnessmobile/shell/SplashImportController.kt
app/src/main/java/com/dsharnessmobile/shell/PluginManagementRepository.kt
app/src/main/java/com/dsharnessmobile/shell/PluginManagementPage.kt
app/src/main/java/com/dsharnessmobile/shell/PluginPatchOffline.kt
app/src/main/java/com/dsharnessmobile/shell/PluginOfflinePanel.kt
app/src/test/java/com/dsharnessmobile/shell/PluginPatchOfflineTest.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotRecoveryNotice.kt
app/src/main/java/com/dsharnessmobile/shell/RuntimeTree.kt
app/src/main/java/com/dsharnessmobile/shell/GuidePageRenderer.kt
app/src/main/java/com/dsharnessmobile/shell/SafeMode.kt
app/src/main/java/com/dsharnessmobile/shell/SafeConsole.kt
app/src/main/java/com/dsharnessmobile/shell/WebUiChrome.kt
app/src/main/java/com/dsharnessmobile/shell/WebViewShim.kt
app/src/main/java/com/dsharnessmobile/shell/ConsoleActivity.kt
app/src/main/java/com/dsharnessmobile/shell/ConsoleSession.kt
app/src/main/java/com/dsharnessmobile/shell/ConsoleOutputBatcher.kt
app/src/main/java/com/dsharnessmobile/shell/ConsolePty.kt
app/src/main/java/com/dsharnessmobile/shell/ConsoleKeyCodec.kt
app/src/main/java/com/dsharnessmobile/shell/ConsoleTerminalEnv.kt
app/src/main/java/com/dsharnessmobile/shell/ConsoleAnsiStripper.kt
app/src/main/java/com/dsharnessmobile/shell/SourceMirror.kt
app/src/main/java/com/dsharnessmobile/shell/SourceSettings.kt
app/src/main/java/com/dsharnessmobile/shell/BootReceiver.kt
app/src/main/java/com/dsharnessmobile/shell/ShimmerTextView.kt
app/src/main/java/com/dsharnessmobile/shell/DsUi.kt
app/src/main/java/com/dsharnessmobile/shell/ApkArtifactCheck.kt
app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt
app/src/main/java/com/dsharnessmobile/shell/EngineCookieInjection.kt
app/src/main/java/com/dsharnessmobile/shell/ReverseMigration.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotRefreshStage.kt
app/src/main/java/com/dsharnessmobile/shell/EngineService.kt
app/src/main/java/com/dsharnessmobile/shell/EngineProbe.kt
app/src/main/java/com/dsharnessmobile/shell/LiveProbe.kt
app/src/main/java/com/dsharnessmobile/shell/WatchdogV2.kt
app/src/main/java/com/dsharnessmobile/shell/LogCollector.kt
app/src/main/java/com/dsharnessmobile/shell/BootPhaseTrace.kt
app/src/main/java/com/dsharnessmobile/shell/AtomicFileReplace.kt
# issue #1600：分块取回的暂存落点（StagedPull）是「写到哪里/什么时候可见」的纯对象，与 AtomicFileReplace 同属 K06。
# WorkerJoin.kt 随旧 ControlPoller 停机面删除（其唯一调用方已不存在），对应 WorkerJoinTest 同批删除。
app/src/main/java/com/dsharnessmobile/shell/StagedPull.kt
app/src/main/java/com/dsharnessmobile/shell/ShotCachePolicy.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotFs.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotRefreshPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/CompileCachePolicy.kt
app/src/main/java/com/dsharnessmobile/shell/PublicRepoProvision.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotExtractor.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotUserData.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotFileMode.kt
app/src/main/java/com/dsharnessmobile/shell/UpdateManager.kt
app/src/main/java/com/dsharnessmobile/shell/UpdateChecker.kt
app/src/main/java/com/dsharnessmobile/shell/UpdateCheckDeadline.kt
app/src/androidTest/java/com/dsharnessmobile/shell/UpdateCheckDeadlineDeviceTest.kt
app/src/main/java/com/dsharnessmobile/shell/AttachmentDownloads.kt
app/src/androidTest/java/com/dsharnessmobile/shell/ChangedFileChooserTest.kt
app/src/main/java/com/dsharnessmobile/shell/DownloadSaver.kt
app/src/main/java/com/dsharnessmobile/shell/FactoryProfilePatch.kt
app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt
app/src/main/java/com/dsharnessmobile/shell/EngineAuth.kt
app/src/main/java/com/dsharnessmobile/shell/PluginMounts.kt
app/src/main/java/com/dsharnessmobile/shell/UndoGate.kt
app/src/main/java/com/dsharnessmobile/shell/BackGate.kt
app/src/main/java/com/dsharnessmobile/shell/BridgeOriginGuard.kt
# ControlProtocolV2.kt 与 ShellOps.kt 已随旧控制链物理删除（零生产引用）；原生准入改由 Rust shell_policy.rs 承担。
app/src/main/java/com/dsharnessmobile/shell/ControlAudit.kt
app/src/main/java/com/dsharnessmobile/shell/MuxClient.kt
app/src/main/java/com/dsharnessmobile/shell/ShellState.kt
app/src/main/java/com/dsharnessmobile/shell/AppLanguage.kt
app/src/main/java/com/dsharnessmobile/shell/UiText.kt
app/src/main/AndroidManifest.xml
app/src/main/java/com/dsharnessmobile/shell/SnapshotNodeRecycler.kt
app/src/main/java/com/dsharnessmobile/shell/PrefixRelocation.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotPrefixRewrite.kt
app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt
app/src/main/java/com/dsharnessmobile/shell/CoordBasisPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/GlobalActionCatalog.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlRuntime.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeAppShell.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePrivilegeExecution.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeEnvironmentExecution.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeOperationWorker.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeOperationWorkerTest.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeEnvironmentExecutionTest.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeAppWebViewExecution.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuDisplayTest.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeShellOutputTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuVirtualDisplayDeviceTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativePrivilegeDeviceTest.kt
app/src/main/java/com/dsharnessmobile/shell/ScreenScope.kt
app/src/main/java/com/dsharnessmobile/shell/ShizukuBindState.kt
app/src/main/java/com/dsharnessmobile/shell/ShizukuReadyEvidence.kt
app/src/main/java/com/dsharnessmobile/shell/ShizukuReadinessGate.kt
app/src/main/java/com/dsharnessmobile/shell/ShizukuTransport.kt
app/src/main/java/com/dsharnessmobile/shell/ShizukuUserService.kt
app/src/main/java/com/dsharnessmobile/shell/ShizukuProbe.kt
app/src/main/java/com/dsharnessmobile/shell/ShizukuSupport.kt
app/src/main/java/com/dsharnessmobile/shell/RootGrant.kt
app/src/main/java/com/dsharnessmobile/shell/RootAccess.kt
app/src/main/java/com/dsharnessmobile/shell/OwnershipRepairCore.kt
app/src/main/java/com/dsharnessmobile/shell/OwnershipRepair.kt
app/src/main/java/com/dsharnessmobile/shell/RootRepairMain.kt
app/src/main/java/com/dsharnessmobile/shell/RootExecutionFence.kt
app/src/main/java/com/dsharnessmobile/shell/RootOwnershipJobs.kt
app/src/main/java/com/dsharnessmobile/shell/LeaseClearProbe.kt
app/src/main/java/com/dsharnessmobile/shell/LocalDocs.kt
app/src/main/java/com/dsharnessmobile/shell/ProcIo.kt
app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt
app/src/main/java/com/dsharnessmobile/shell/PathOpen.kt
app/src/main/java/com/dsharnessmobile/shell/ExternalLinks.kt
app/src/main/java/com/dsharnessmobile/shell/ConfigTransfer.kt
app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt
app/src/main/java/com/dsharnessmobile/shell/VdisplayHost.kt
app/src/main/java/com/dsharnessmobile/shell/VdisplayFloat.kt
app/src/main/java/com/dsharnessmobile/shell/VdisplayLetterbox.kt
app/src/test/java/com/dsharnessmobile/shell/VdisplayLetterboxTest.kt
app/src/main/java/com/dsharnessmobile/shell/VirtualDisplayProbe.kt
app/src/androidTest/java/com/dsharnessmobile/shell/VdisplayProbeTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/ShizukuReconnectTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/SnapshotAtomicRecoveryTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/SnapshotResidueOwnershipTest.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserTabReuse.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserHostNavigationPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserOverlayPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayPanel.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayPanelBackKey.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayController.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayReport.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayLiveFeed.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayHalo.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayTheme.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayRecall.kt
app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt
app/src/main/java/com/dsharnessmobile/shell/NotifyBridge.kt
app/src/main/java/com/dsharnessmobile/shell/NotifyStore.kt
app/src/main/java/com/dsharnessmobile/shell/NotifyActionReceiver.kt
app/src/main/java/com/dsharnessmobile/shell/NotifyDecisionQueue.kt
app/src/main/java/com/dsharnessmobile/shell/NotifySuppressQueue.kt
app/src/main/java/com/dsharnessmobile/shell/NotifyProbe.kt
glob:app/src/test/java/com/dsharnessmobile/shell/*.kt
plugins/dsh-android-bridge/src/index.ts
plugins/dsh-android-bridge/src/notify-projection.ts
plugins/dsh-android-bridge/src/route-auth.ts
plugins/dsh-android-bridge/src/lossless-json.ts
plugins/dsh-android-bridge/src/client/index.ts
glob:plugins/dsh-android-bridge/test/*.mjs
# 原生控制现状面：壳侧适配、私有 socket、Rust 计划与对应的 JVM/设备用例。
app/src/main/java/com/dsharnessmobile/shell/NativeShizukuNode.kt
app/src/main/java/com/dsharnessmobile/shell/NativeShizukuTree.kt
app/src/main/java/com/dsharnessmobile/shell/NativeShizukuCapture.kt
app/src/main/java/com/dsharnessmobile/shell/ShellUiAutomation.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuFrame.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuMotion.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuTreeBody.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeAppWebViewExecution.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeSharedHostExecution.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeVdisplayExecution.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuMotionTest.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuTreeTest.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeVdisplayExecutionTest.kt
plugins/dsh-android-bridge/src/native-shared-bridge.ts
plugins/dsh-android-bridge/src/shared-notifications.ts
plugins/dsh-android-browser/src/tools.ts
plugins/dsh-android-browser/src/index.ts
plugins/dsh-android-browser/src/contract.ts
plugins/dsh-android-browser/src/tier.ts
plugins/dsh-android-browser/src/facts.ts
glob:plugins/dsh-android-browser/test/*.mjs
plugins/dsh-android-file-open/src/index.ts
plugins/dsh-android-file-open/src/route-auth.ts
plugins/dsh-android-linux-env/src/index.ts
plugins/dsh-android-linux-env/src/runtime-cache.ts
plugins/dsh-android-linux-env/src/image-cache.ts
plugins/dsh-android-linux-env/src/linux-environment.ts
plugins/dsh-android-linux-env/src/linux-host-asset-io.ts
plugins/dsh-android-linux-env/src/linux-terminal.ts
plugins/dsh-android-linux-env/src/linux-tools.ts
plugins/dsh-android-linux-env/src/linux-upgrade.ts
plugins/dsh-android-linux-env/src/index.ts
plugins/dsh-android-linux-env/src/linux-lifecycle.ts
plugins/dsh-linux-bootstrap/build.mjs
glob:plugins/dsh-linux-bootstrap/src/*.js
glob:plugins/dsh-linux-bootstrap/client/*.js
glob:plugins/dsh-linux-bootstrap/test/*.mjs
glob:plugins/dsh-android-file-open/test/*.mjs
glob:plugins/dsh-android-linux-env/test/*.mjs
glob:plugins/dsh-session-delete/src/*.js
glob:plugins/dsh-session-delete/test/*.mjs
# 已退役（0.14.8）：plugins/dsh-android-model-capability/test/*.mjs 与 plugins/dsh-model-capability/test/*.mjs 随插件删除，不再登记
dsh-client-ui-responsive/src/index.ts
dsh-client-ui-responsive/src/css-modules.d.ts
dsh-client-ui-responsive/src/react-dom.d.ts
dsh-client-ui-responsive/src/client/snapshot-panels-observer.ts
dsh-client-ui-responsive/src/client/snapshot-panels.css.ts
 dsh-client-ui-responsive/src/client/linux-environment/LinuxEnvironmentSection.tsx
 dsh-client-ui-responsive/src/client/linux-environment/LinuxDownloadButton.tsx
 dsh-client-ui-responsive/src/client/linux-environment/install-job.ts
 dsh-client-ui-responsive/src/client/linux-environment/LinuxTerminal.tsx
 dsh-client-ui-responsive/src/client/linux-environment/LinuxToolchains.tsx
 dsh-client-ui-responsive/src/client/linux-environment/transport.ts
glob:dsh-client-ui-responsive/src/client/*.ts
glob:dsh-client-ui-responsive/src/client/*.tsx
glob:dsh-client-ui-responsive/src/client/*.module.css
glob:dsh-client-ui-responsive/src/client/mobile/*
glob:dsh-client-ui-responsive/src/client/dev-section/*
dsh-client-ui-responsive/src/client/general-settings/GeneralSettings.tsx
dsh-client-ui-responsive/src/client/general-settings/general-settings.css.ts
glob:dsh-client-ui-responsive/src/client/marketplace/*
glob:dsh-client-ui-responsive/src/client/virtual-screen/**
dsh-host-web-compat/lib/index.js
glob:dsh-host-web-compat/scripts/*
dsh-shell-termux/src/index.ts
scripts/build-apk-013.ps1
scripts/build-apk-dev-fast.mjs
scripts/build-linux-workspace-rootfs.mjs
scripts/lib/bionilux-debug-native.mjs
scripts/tests/bionilux-debug-native.test.mjs
scripts/source-build/bionilux/prepare-glibc-source.py
scripts/source-build/bionilux/prepare-launcher-source.py
scripts/source-build/bionilux/glibc-2.41-android-x86_64.patch
scripts/source-build/bionilux/prepare-node-source.py
scripts/source-build/bionilux/node-v24.22.0-android-x86_64.patch
scripts/source-build/bionilux/assemble-debug-workspace-assets.py
scripts/source-build/test_workspace_node_symbols.py
scripts/source-build/test_workspace_rootfs_blocks.py
scripts/source-build/bionilux/android-x86_64-runtime-assets.patch
scripts/source-build/bionilux/android-rootfs-handoff.patch
scripts/build-snapshot-013.mjs
scripts/make-snapshot.sh
scripts/inject-all.py
scripts/verify-factory-bundles.py
scripts/inject-snapshot.py
scripts/inject-external-plugins.py
scripts/relocate-snapshot.py
scripts/update-snapshot-patch.py
scripts/patches/lib/replace-once.mjs
scripts/patches/apply-patches.mjs
scripts/patches/registry.json
scripts/patches/resolve-engine-patch-target.mjs
scripts/patches/README.md
scripts/patches/data/compat-map.json
scripts/patches/data/undo-safe-align-snippet.mjs
scripts/patches/data/undo-safe-filter-helper-snippet.mjs
scripts/patches/mimo-thinking-toggle-056.mjs
scripts/patches/image-history-batch-offload-I1.mjs
scripts/patches/image-request-preview-P1.mjs
scripts/patches/image-expiry-E1.mjs
scripts/patches/tests/image-history-batch-offload-I1.test.mjs
scripts/patches/tests/mimo-thinking-toggle-056.test.mjs
glob:scripts/patches/tests/*.test.mjs
glob:scripts/patches/tests/fixtures/**
glob:scripts/snapshot-config/*
scripts/profile-web.cordis.patch.yml
scripts/build-apk.mjs
scripts/build-apk-debug.mjs
scripts/build-apk-debug.test.mjs
# 调试包（dev）云端链：随机 8 位 ASCII 段 + release 绑定的 versionCode + 1 + assembleDebug 反向形态断言（L1 构建链内部逻辑）
.github/workflows/build-apk-debug-arm64.yml
.github/workflows/build-apk-debug-x86_64.yml
# issue #1077：终端阶段先验签后拷入交付目录 / 构建开始清陈旧产物（构建链内部逻辑 L1）
scripts/build-apk-engine-delivery.test.mjs
scripts/build-apk-stale-delivery.test.mjs
scripts/build-hard-manifest.mjs
scripts/build-hard-manifest.test.mjs
scripts/build-release.ps1
scripts/build-snapshot-arm64.mjs
# issue #1074：归档段退出码判据（tar 失败不得被 xz 的 0 掩盖，构建链内部逻辑 L1）
scripts/check-snapshot-archive-exit-code.test.mjs
glob:scripts/check-*.mjs
scripts/check-snapshot-asset.ps1
scripts/check-snapshot-secrets.ps1
scripts/check-prefix-residue.sh
scripts/check-release-tag.sh
scripts/kotlin-test-baseline.json
scripts/contract.json
scripts/contract-pin-gaps.json
scripts/state-registry.json
scripts/tool-surface-budget.json
scripts/bridge-symmetry-baseline.json
scripts/plugin-dirs.json
scripts/api-route-auth-policy.json
scripts/perf-instrumentation-gaps.json
scripts/release-plugin-src-gaps.json
scripts/third-party-licenses.json
scripts/tests/boot-pending.test.mjs
scripts/tests/pi-toolcall.test.mjs
glob:scripts/patches/tests/**
.github/workflows/pr-gate.yml
.github/workflows/build-apk.yml
scripts/verify-webui-navigation.mjs
scripts/verify-webview-015.mjs
scripts/verify-bridge-frame-guard.mjs
scripts/verify-state-sync.mjs
scripts/verify-browser-host.mjs
scripts/verify-browser-panel.mjs
scripts/verify-vdisplay-viewer.mjs
scripts/verify-vdisplay-float.mjs
scripts/verify-engine-log-copy.mjs
scripts/verify-screen-scope-matrix.mjs
scripts/verify-screen-scope-matrix.test.mjs
scripts/verify-screen-scope-01410.mjs
scripts/verify-sidebar-drawer.mjs
scripts/verify-adb-only-tree.mjs
scripts/verify-notify-consumption.mjs
scripts/verify-auto-undo.mjs
scripts/verify-client-plugin-fail-recovery.mjs
scripts/verify-plugin-compat-evidence.mjs
scripts/source-build/check-harness-adoption.mjs
scripts/source-build/check-harness-adoption.test.mjs
.github/workflows/harness-adoption.yml
scripts/verify-plugin-compat-evidence.test.mjs
scripts/check-plugin-test-samples.mjs
scripts/plugin-test-samples.json
scripts/plugin-sample-evidence-init.mjs
scripts/verify-plugin-sample-device.mjs
scripts/verify-plugin-sample-device.test.mjs
scripts/verify-plugin-sample-offline-guard.test.mjs
scripts/device-smoke.ps1
scripts/deploy-device.ps1
scripts/deploy-embedded.ps1
scripts/t0-check.ps1
scripts/e2e-phone-test.ps1
scripts/verify-state-sync-modep.test.mjs
app/src/main/java/com/dsharnessmobile/shell/LogShare.kt
app/src/main/java/com/dsharnessmobile/shell/LogSanitizer.kt
app/src/main/java/com/dsharnessmobile/shell/ApkUpdateAction.kt
-->


### 8.0 旧控制链耦合边迁移（2026-11-14）

旧 Node 控制队列（`ControlCarrier` / `ControlPoller` / `ControlProtocolV2` / `VdisplayOps` / `ShellOps` / `screen-scope.ts` / `plugins/dsh-android-manage` / `plugins/dsh-android-vdisplay`）已经物理删除，`rg` 在 `app/src/main` 复核零生产引用。§4 里对应的旧边不再保留，逐类迁到新执行点：

- 控制载体与轮询：`ControlCarrier`/`ControlPoller` 的起停与单线程执行者 → `NativeControlRuntime` + `NativeControlHost` + 私有 socket（K02/K04）。
- 协议与回填：`ControlProtocolV2` 的 op 集合与 row 句柄 → Rust 控制器的 plan 编码；壳侧只按计划执行（K05）。
- 范围门与命令词面：`ShellOps` 与 `screen-scope.ts` 的屏幕范围/危险命令判据 → Rust `shell_policy.rs` 的只读查询词法与 `ScreenScopePrefs` 事实（K06）。
- 设备分发：`DeviceControlService.handle` 的语义/vd/sh 分支 → `NativeA11yExecution`、`NativeVdisplayExecution`、`NativePrivilegeExecution` 与 `NativeShizukuExecution`（K05/K06/K07）。
- 工具面：manage 的 14 个工具与 vdisplay 的 vd 工具 → `plugins/dsh-android-phone-control`；旧 ADB 输入法广播与 nonce 文件无替代，文本走 a11y/Shizuku `ACTION_SET_TEXT`（P02）。
- 装配：`androidPrivilege` 的 sh* 调用方 → phone-control 的 `shExec/rootExec/termuxExec`；旧 `control-policy.ts` 档位门由 Rust capabilities 取代（P01/P02）。

本节只解释迁移，不保留旧锚点，也不把历史修复写成当前入口。

## 8. 历史已知漂移与旧审查线索（当前契约见§6）

本节保留原审查版本观察，不宣称旧副本文句/行号仍存在；0.14.3已重写相关模块/桥/执行/依赖/补丁文档。未外验源码风险不因历史文档更正自动关闭。

- [K01] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:12` 说 EngineStartFlow.kt 为 539 行（同表 :9 MainActivity 918、:10 GuidePageRenderer 404），源码实测为 773 / 1175 / 419 行（`wc -l`，见该表自称「2026-09-14 当场实测」）。
- [K01] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:15` 说 WebUiChrome.kt 的职责是「沉浸式/剪贴板/常亮/主题推送（真源统一走 ShellState）」，源码里剪贴板/常亮/主题推送三组只有定义、无调用点（WebUiChrome.kt:37/54/94），生效面是 `MainActivity.kt:1014#expect=if%20(pendingWebPresentation)%20showWeb()`/967/874 的私有副本。
- [K02] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说 `shellEnv()` 注入 `DSH_ADB_*`/`DSH_ADB_FULLACCESS`，源码 ```app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3157#expect=%2F%2F%200.14.0%EF%BC%9A%E5%86%85%E7%BD%AE%20adb%20%E9%80%80%E5%BD%B9%E2%80%94%E2%80%94DSH_ADB_*%20%E6%8E%88%E6%9D%83%E5%BF%AB%E7%85%A7%E4%B8%8D%E5%86%8D%E6%B3%A8%E5%85%A5%EF%BC%88%E5%BC%95%E6%93%8E%E4%BE%A7%E7%89%B9%E6%9D%83%E9%9D%A2%E6%94%B9%E7%94%B1%20Shizuku%20%E6%89%BF%E8%BD%BD%EF%BC%8C``` 注明 0.14.0 内置 adb 已退役、环境 map 里没有这两个键。
- [K02] 漂移：`docs/AGENTS/ARCHITECTURE.md:45` 说 WatchdogV2.kt 负责「boot 恢复用户同意状态」，源码该文件已无任何 Receiver（`ActivityManager`/`BroadcastReceiver`/`Intent`/`IntentFilter` 只剩零使用的 import，WatchdogV2.kt:3-8），BOOT_COMPLETED 处理在 `BootReceiver.kt:23-36`。
- [K02] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧行数表给 LogCollector.kt 记 332 行（2026-09-14 实测），现为 931 行；同表 EngineService.kt 记 201 行，现为 246 行。
- [K05] 漂移：`docs/AGENTS/ARCHITECTURE.md:68` 说 `DeviceControlService.kt` 是 1094 行、能力面到「屏幕范围执行点复查」为止，源码 `app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt` 现场为 1333 行（`wc -l`），且含该表未列的虚拟屏窗口选择面 `rootProbe`/`WindowPick`（:353-434）与 browser*/vd*/sh* 分支（:634-664）。
- [K05] 漂移：`docs/AGENTS/ARCHITECTURE.md:65` 说 ShizukuProbe.kt 被 MainActivity、DeviceControlService、VdisplayController 依赖，源码零引用——`grep -rl ShizukuProbe app/src/main` 只命中 `app/src/main/java/com/dsharnessmobile/shell/ShizukuProbe.kt` 自身（main 与 test 均无其它引用）。
- [K05] 漂移：`docs/AGENTS/ACCESSIBILITY-API.md:101#expect=%7C%20%60MEDIA_PLAY_PAUSE%60%20%2F%20%60MENU%60%20%7C%2036%20%7C` 说 `MENU` / `MEDIA_PLAY_PAUSE` 为 API 36，源码 `app/src/main/java/com/dsharnessmobile/shell/GlobalActionCatalog.kt:33-34` 写 minSdk=31（SDK `api-versions.xml` 两个 android-36 平台均 `since="36"`，支持文档口径，影响见可疑点 2）。
- [K06] 漂移（历史，已收口）：旧 BRIDGE-API 副本称 ShizukuTransport/ShizukuUserService 是「固定 argv、16KB 输出上限；页面/引擎拿不到原始 binder 或任意 shell 面」（AIDL v1）；旧文档还按 `PROTOCOL_VERSION = 4` 叙述。现行源码是 `PROTOCOL_VERSION = 6`，且旧 `ShellOps` 交给引擎的任意 `sh -c` 面已随文件删除——`shExec` 只接受 Rust 词法放行的只读查询（`app/src/main/java/com/dsharnessmobile/shell/ShizukuUserService.kt:32#expect=const%20val%20PROTOCOL_VERSION%20%3D%206`、`native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`）。
- [K07] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧行数表说 `VdisplayController.kt` 389 行、`VdisplayHost.kt` 177 行，源码 `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt` 是 766 行、`VdisplayHost.kt` 是 214 行（`wc -l` 现场数）。
- [K07] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 与 `:195` 说页面桥面有 `vdisplayLaunchSettingsProbe`/`backProbe`，源码 `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt#setImmersiveMode@9a400752-351` 没有这两个方法（`sendBackProbe` 只有定义、无调用点，`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:722#expect=fun%20attachViewerSurface(context%3A%20Context%2C%20viewerId%3A%20String%2C%20alias%3A%20String%3F%2C%20surface%3A%20Surface)%3A%20JSONObject%20%7B``）；实际存在的 `vdisplaySelect`、`get/setVdisplayScale`、`get/setVdisplayFloatEnabled`、`forceDestroyVdisplay` 未列出。
- [K07] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧 manifest 表（`.AdbKeyboardService` 一行，该组件已删除）` 与 `历史 BRIDGE-API 副本（当前契约见§6 K04）` 说建屏 flag 是「公开 `PUBLIC|OWN_CONTENT_ONLY|SUPPORTS_TOUCH`」，源码 `VdisplayController.kt:473#expect=val%20flags%20%3D%20FLAG_PUBLIC%20or%20FLAG_OWN_CONTENT_ONLY%20or%20FLAG_SUPPORTS_TOUCH%20or` 是 5 个（另含 `DESTROY_CONTENT_ON_REMOVAL`、`ROTATES_WITH_CONTENT`），且同文件 `:366-368` 的实测注释已写明 13+ 上 `FLAG_PUBLIC` 不生效。
- [K07] 漂移：`VdisplayController.ops()` 列的是 5 个 vd op（缺 `vdLaunchApp`/`vdInput`，且把只回 `unsupported` 的 `vdMoveTask` 列成支持），而引擎侧 `plugins/dsh-android-vdisplay/src/status.ts` 的 `VD_OPS` 是 7 个。旧分发器已删除，当前执行入口是 `NativeVdisplayExecution.execute`；面板读载荷里的 `ops` 时仍可能少报两条，需按新链复核。
- [K08] 漂移：`docs/AGENTS/ARCHITECTURE.md:18` 说 `BrowserHostNavigationPolicy.kt` / `BrowserOverlayPolicy.kt` 为 210 / 82 行，现场 `wc -l` 是 231 / 86 行（同行的 BrowserHost.kt 1813 与文档一致）。
- [K08] 漂移：`dsh-client-ui-responsive/src/client/mobile/`native-browser-presentation.ts:21#expect=%2A%20Android%20%E5%8E%9F%E7%94%9F%E8%A7%86%E5%9B%BE%E5%9C%A8%20DOM%20%E4%B9%8B%E9%97%A8`` 中的注释说明浮层遮挡。源码 `BrowserHost.kt:1637#expect=*%20%E5%8E%9F%E5%85%88%E8%BF%98%E6%9C%89%E4%B8%80%E6%9D%A1%20foreignViewer` 明写 foreignViewer 判定已随按会话隔离删除。
- [K09] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:27-34` 说 OverlayService.kt 772 / OverlayHalo.kt 164 / OverlayPanel.kt 1217 / OverlayReport.kt 325 行，源码实测 `OverlayService.kt` 785 / `OverlayHalo.kt` 168 / `OverlayPanel.kt` 1222 / `OverlayReport.kt` 384（差 59 行正是块H 的 CompletionNotice 段）
- [K09] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md` 与 `dsh-mobile-apk/docs/AGENTS/modules.md` 曾记「应答 POST /api/respond 全信封，approval value={sessionId,approvalId,outcome}；question 取消发 ok:false error cancelled」（两文档已重写，该原文不再存在；以下为源码实测口径），源码 `OverlayPanel.kt:831` 是 POST /api/$events/result、payload={args:{clientId,eventId,outcome}}，审批取值 allowed-once/rejected（`OverlayPanel.kt:614-617`）、提问跳过是 kind=rejected 加 error{name:UserQuestionError,code:cancelled}（`OverlayPanel.kt:917-923`）；同族过期注释仍在源码里：`OverlayPanel.kt:25#expect=class%20OverlayPanel%28private%20val%20svc`、`OverlayPanel.kt:487`、`OverlayLiveFeed.kt:171#expect=%2F%2F%200.13.8%20G1-2%EF%BC%88%E7%BC%BA%E9%99%B7%20B-2%EF%BC%89%EF%BC%9Aturn_end%20%E5%90%8C%E6%97%B6%E6%B8%85%E7%90%86%E8%AF%A5%E4%BC%9A%E8%AF%9D%E7%9A%84%E5%BE%85%E7%AD%94%2F%E5%BE%85%E5%AE%A1%E6%89%B9`
- [K09] 漂移：`dsh-mobile/docs/0.14.1-preview-OVERLAY-COMPLETION-CARD.md` 的 1.1 表说 OverlayService.kt 673 / OverlayPanel.kt 1046 / OverlayLiveFeed.kt 172 / OverlayHalo.kt 91 / OverlayTheme.kt 33 行，源码实测 785 / 1222 / 196 / 168 / 38；该详档被源码注释当准绳引用（`OverlayService.kt:108#expect=internal%20var%20pendingKind%20%3D%20%22%22%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%2F%2F%20%E5%BE%85%E7%94%A8%E6%88%B7%E5%A4%84%E7%90%86%E6%80%81%EF%BC%9Aquestion%20%2F%20approval%20%2F%20%E7%A9%BA%EF%BC%88updateBallOnly%20%E6%B4%BE%E7%94%9F%EF%BC%89`、`OverlayReport.kt:252`）
- [K09] 漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 说 flashStatus 在 `OverlayService.kt:667#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D`，源码该函数在 `OverlayService.kt:681#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E5%87%BA%E5%B1%8F%E6%B6%88%E5%A4%B1%E3%80%8D%EF%BC%9B%E5%9B%9B%E5%90%91%EF%BC%8C%E5%90%AB%E4%B8%8A%E4%B8%8B%E7%95%8C%EF%BC%89%E3%80%82`
- [K10] 漂移：
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md:70` 说 `NotifyCenter.kt` 834 行，源码（`wc -l`）是 1051 行。
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md:71` 说 `NotifyStore.kt` 287 行，源码是 537 行。
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md` 模块表缺 `NotifySuppressQueue.kt`（0.14.1 新增，只在 `docs/AGENTS/modules.md:38#expect=%7C%20**SnapshotUserData.kt**%20%7C%20%E7%94%A8%E6%88%B7%E9%85%8D%E7%BD%AE%E4%BF%9D%E7%95%99%E3%80%81legacy%20backup%20%E4%B8%8E%E6%B4%BB%E5%8A%A8%E9%85%8D%E7%BD%AE%E4%BC%A0%E8%BE%93%20%7C%20%60prepareStagedSnapshot%60%20%E4%BF%9D%E7%95%99%20%60settings.yaml.imported%60%20%E5%B9%B6%E6%8A%91%E5%88%B6%E5%B7%A5%E5%8E%82%20reseed%EF%BC%9B%60configurationDocument%60%20%E9%80%89%E6%8B%A9%E7%9C%9F%E5%AE%9E%20web%20profile%20patch%EF%BC%9B%60exportConfiguration%2FimportConfiguration%60%20%E5%8E%9F%E5%AD%90%E6%9B%BF%E6%8D%A2%2F%E5%AF%BC%E5%85%A5%E5%A4%87%E4%BB%BD%EF%BC%8C%E6%97%A7%E5%85%B1%E4%BA%AB%20YAML%20%E4%B8%8D%E8%A6%86%E7%9B%96%E5%B7%B2%E8%BF%81%E7%A7%BB%20patch%EF%BC%9B%60retireReseededFactorySettings%60%20%E4%BB%85%E9%9A%94%E7%A6%BB%E5%B7%B2%E7%9F%A5%E7%A9%BA%E5%B7%A5%E5%8E%82%E6%A8%A1%E6%9D%BF%E3%80%82legacy%20backup%20%E4%B8%8D%E5%A4%8D%E6%B4%BB%E5%B7%B2%E8%BF%81%E7%A7%BB%20YAML%E3%80%82%20%7C` 有条目）。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/OverlayReport.kt:233-234` 注释说与 `notify-projection.ts` 的 `reportOutcomeLabel` 逐字同构，实际 `interrupted` 文案不同——`plugins/dsh-android-bridge/src/notify-projection.ts:68` 是「被中断（进程重启）」，`OverlayReport.kt:244` 与 `NotifyCenter.kt:1062#expect=manager.notify(` 是「被中断」。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 注释指向 `OverlayService.kt:667#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D` 的 `flashStatus`，实际在 `OverlayService.kt:681#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E5%87%BA%E5%B1%8F%E6%B6%88%E5%A4%B1%E3%80%8D%EF%BC%9B%E5%9B%9B%E5%90%91%EF%BC%8C%E5%90%AB%E4%B8%8A%E4%B8%8B%E7%95%8C%EF%BC%89%E3%80%82`。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt:1172#expect=%2A%20%E5%8F%82%E7%85%A7%20NotifyCenter.kt%3A605-606%20%E7%9A%84%E6%97%A2%E6%9C%89%E5%85%88%E4%BE%8B%EF%BC%9A%60Intent%28app%2C%20MainActivity%3A%3Aclass.java%29%60%20%2B` 注释说先例在 `NotifyCenter.kt:626-616#expect=const%20val%20UNDETECTABLE%20%3D%20%22%E6%97%A0%E6%B3%95%E6%A3%80%E6%B5%8B%22`，实际 `Intent(app, MainActivity::class.java)` 在 `NotifyCenter.kt:843#expect=*%20%E5%85%AD%E7%B1%BB%E4%BA%8B%E4%BB%B6%E6%8A%95%E9%80%92%E5%85%A5%E5%8F%A3%EF%BC%88NotifyStore%20%2F%20NotifyBridge%20%E7%9A%84%E5%94%AF%E4%B8%80%E5%87%BA%E5%8F%A3%EF%BC%89%E3%80%82`（605-606 是 `deferredKey` 的注释）。
- [K10] 漂移：`plugins/dsh-android-bridge/src/index.ts（旧 tools 段）` 注释说「壳侧 FileObserver 按偏移消费后截断/轮转」，实际壳侧只读不截断不轮转（`NotifyStore.kt:18-20` 明写「引擎超过 512KB 时轮转 .1」，轮转方是引擎）。
- [K10] 漂移：`docs/0.14.1-preview-NOTIFY-REALTIME-AND-STATE-SYNC.md` §0/§1.2 仍用旧行号（`:377` 抑制判定、`:114` 默认值、`:88-97` Listener、`:307-311` Result），当前源码对应 `NotifyCenter.kt:645#expect=val%20selected%20%3D%20channelFor(app%2C%20face)`、`:49` / `:191`、`:111-120`、`:500-514`。
- [P01] 漂移：`dsh-mobile-apk/docs/archive/known-gaps-pre-0.14.5-2026-10-07.md:170` 说 0.14.1 块G F1 落在 `bridge/index.ts` 第 832-838 行，源码该处是 `a11ySource()` 的心跳判定（`plugins/dsh-android-bridge/src/index.ts`），F1 的「按 args.screenId 经 screenAccessResolved 判定」实际在 `plugins/dsh-android-bridge/src/index.ts@6ac56c46-997`。
- [P01] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧 §9 设备控制面图（该节已重写）`（§9「0.13.5 设备控制面」）说 `adb → execAdbLine/execAdbShell（shell 执行、原图截图、pm/dumpsys 等系统面）`，源码 `plugins/dsh-android-bridge/src/index.ts`/`:1070` 与 `旧引擎 shell-ops.ts` 已在 0.14.0 改成经控制队列投递壳侧 Shizuku、不再有 adb 客户端语义（该节自带 0.13.5 标注，属历史段落，按「以源码为准」记录）。
- [P02] 漂移：`docs/AGENTS/gotchas.md:209#expect=%23%23%23%20%E5%BD%92%E5%B1%9E%EF%BC%9A%E4%B8%8D%E6%98%AF%E5%A3%B3%E4%BE%A7%E5%88%A0%E7%9A%84` 说坑 72 的锚点是 `plugins/dsh-android-manage/src/lossless-json.ts` 与 `plugins/dsh-android-manage/test/privilege-status.test.mjs`，源码里这两个文件只在 bridge 插件下（`plugins/dsh-android-bridge/src/lossless-json.ts:1`、`旧 bridge 的 privilege-status 测试`），manage 的 `src/` 只有 index/ui-tree/protocol-v2/detail-store/vd-shot 五个文件。
- [P02] （历史）旧 `plugins/dsh-android-manage/src/index.ts` 的工具集注释与常量点名 `AdbKeyboardService`。该插件与 ADB 输入法均已删除；本条只作历史记录。
- Drift: the table parser allows a non-ID external role on the right (`scripts/check-code-map.mjs#tableRows@5b711136`), while the legacy `COUPLING` comment-block parser requires IDs on both sides (`scripts/check-code-map.mjs#parseDoc@e2e7da2f`).
- [P03] 漂移：`plugins/dsh-android-browser/src/tools.ts:421#expect=const%20stateOf%20%3D%20async%20%28tabId%3F%3A%20string%29%3A%20Promise%3CPayload%3E%20%3D%3E%20%7B` 说壳侧 `reason` 在 `BrowserHost.kt#controlOp@f1d35281` 的 `lastError`，同文件 `:160` 说 `tabSummaries()` 在 `BrowserHost.kt#MAX_TABS@930c9bd7-91`；源码 `lastError` 声明在 `app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#Workspace@2d8e2fc0`、`tabSummaries()` 在 `:91`（`:818` 是 `ORPHAN_REFS`），注释锚点按 0.14.0 基线写死。
- [P03] 漂移：`docs/AGENTS/ARCHITECTURE.md:17` 说 AndroidBridge.kt 383 行、`:90` 说 VdisplayController.kt 389 行、`:91` 说 VdisplayHost.kt 177 行；源码现数 422 / 766 / 214 行（`wc -l`，文件末行分别为 `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt#shutdownToGuide@9a400752`、`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:931#expect=fun%20launchApp(`、`VdisplayHost.kt:214`），同文档 `:18` 自己注明「行数每次改都会漂、不要写死」。
- [P03] 漂移（历史）：旧 BRIDGE-API 副本把虚拟屏桥面写成 `vdisplayStatus/create/destroy/launchSettingsProbe/backProbe/bounds`，未列 `vdisplaySelect` 等；旧 vdisplay 插件已删除，现行 vd 工具面在 phone-control，桥面以 `AndroidBridge.kt` 为准。
- [P04] 投递鉴权：`app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:634#expect=EngineAuth.attach%28context%2C%20conn%29` 发送当前引擎会话并保留旧版控制令牌，0.3 先通过宿主验证，再由桥侧检查有效 owner。仅明确 401 可刷新一次。
- [P04] 漂移：`app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:169-149#expect=*%20%E4%BC%9A%E3%80%8C%E6%B0%B8%E8%BF%9C%E6%8B%92%E7%BB%9D%E3%80%8D%EF%BC%89%EF%BC%9B**%E8%BF%94%E5%9B%9E%E5%80%BC%E4%BF%9D%E7%95%99%20dir%20%E5%8E%9F%E5%A7%8B%E5%BD%A2%E6%80%81**` 注释说「canonical 形态会被插件 `safeResolveInside` 的词法首门拒绝」，源码 `plugins/dsh-android-file-open/src/index.ts:760#expect=let%20ctxLogger%3A%20((scope%3A%20string)%20%3D%3E%20%7B%20warn%3F(msg%3A%20string)%3A%20void%3B%20info%3F(msg%3A%20string)%3A%20void%20%7D)%20%7C%20undefined` 是两侧都 realpath 后比较（只有 ws 侧 realpath 抛错时才回落词法），不存在会拒 canonical 的词法首门——该注释会把维护者引向不必要的路径形态限制。
- [S01] `dsh-host-web-compat/scripts/smoke-injections.mjs:56#expect=check('registers%20the%20polyfill%20%2B%20static-fallback%20%2B%20slot-guard%20%2B%20URL%20transforms'%2C%20transforms.length%20%3D%3D%3D%204` 与 `dsh-host-web-compat/lib/index.js:1699#expect=ctx.webServer.tapIndex((html)%20%3D%3E` 校验四个入口，分别负责兼容脚本与文件选择器、静态占位、槽位守卫和 URL 补位。
- [S01] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说 AndroidBridge 桥面「方法计数由 `check-bridge-symmetry.mjs` 从源码守」，但该清单及其余各表都未收录 0.14.1 新增的 `getNotifySetting` / `setNotifySetting`，源码 `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt@ba19799c,381` 已实现，页面 `dsh-client-ui-responsive/src/client/dev-section/notify-settings.tsx:146#expect=return%20window.androidBridge%3F.getNotifySetting%3F.%28%27%27%29`, `notify-settings.tsx:170#expect=reply%20%3D%20parseSnapshot%28window.androidBridge%3F.setNotifySetting%3F.%28key%2C%20value%29%29` 已在调用。
- [S01] 漂移：apk 仓 `dsh-shell-termux/README.md` 与协调仓同名副本不是逐字节镜像（6 行行尾 CRLF/LF 差异，正文逐字相同，无功能影响）。
- [B01] 漂移：`docs/AGENTS/build-and-env.md` 说快照归档/解压用 `xz -T0`/`xz -dT0`，源码 `scripts/build-snapshot-013.mjs:1508#expect=const%20xzRun%20%3D%20shStatus(` 是 `xz -T${XZ_THREADS} -6`、`:120` 是 `xz -dT${XZ_THREADS}`（`scripts/lib/shell.mjs#resolveTar@9ff85e3d` 默认 8，`scripts/check-build-parallel-cap.mjs` 把「吃满全部核心」判红）。
- [B01] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 同一句「瘦身 + xz -T0 归档」与源码 `scripts/build-snapshot-013.mjs:1508#expect=const%20xzRun%20%3D%20shStatus(` 的 `xz -T${XZ_THREADS}` 不符（该文件的构建段落是 build-and-env.md 的拷贝）。
- [B01] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说聚合门禁「当前 17 项」，源码 `scripts/check-release-gates.mjs#GATES@08ca1eb6-298#expect=const%20GATES%20%3D%20%5B` 声明 27 项（同目录 `build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 亦写 27）。
- [B01] 漂移：`docs/AGENTS/build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 与 `历史 BRIDGE-API 副本（当前契约见§6 K04）` 说「门禁（build-apk-013.ps1 内）：聚合入口 scripts/check-release-gates.mjs」，源码 `scripts/build-apk-013.ps1` 全文无该脚本调用（逐条内联 27 项；聚合入口只由 `scripts/build-release.ps1@ecb43efd,60,147` 与 CI 调用，本地链里它只出现在 `:43` 的注释）。
- [B01] 漂移：`docs/AGENTS/RUNTIME-PATCHES.md:56` 说 scope=vendor 补丁「在 build-apk-013.ps1 阶段施加」，源码 `scripts/build-apk-013.ps1:217#expect=%23%20%E3%80%8C%E6%A8%A1%E6%8B%9F%E5%99%A8%E4%BC%98%E5%85%88%E3%80%8D%E6%98%AF%E9%93%81%E5%BE%8B%202%EF%BC%88%E6%9C%AC%E5%9C%B0%E6%9E%84%E5%BB%BA%20%E2%86%92%20MuMu%20%E5%AE%9E%E6%B5%8B%EF%BC%89%EF%BC%8C%E4%B8%A4%E8%80%85%E7%BB%8F%E5%B8%B8%E5%B9%B6%E8%A1%8C%EF%BC%8C%E6%92%91%E6%BB%A1%E7%AD%89%E4%BA%8E%E8%87%AA%E5%B7%B1%E8%B8%A9%E8%87%AA%E5%B7%B1%E7%9A%84%E9%AA%8C%E6%94%B6%E7%8E%AF%E5%A2%83%E3%80%82` 的调用无 `--apply`/`--scope` → `scripts/patches/apply-patches.mjs:3714#expect=const%20mode%20%3D%20flags.includes('--apply')%20%3F%20'apply'%20%3A%20flags.includes('--list')%20%3F%20'list'%20%3A%20'check'` 默认 `mode=check`（只校验不施加；`docs/AGENTS/0.13.7-CERTIFICATION.md:11` 也记 mode=check）。
- [B01] 漂移（**2026-09-25 已修**）：`docs/AGENTS/RUNTIME-PATCHES.md` 原写 engine 补丁「当前全量」14 项；该文件已按现数改为 **15 项**（`scripts/patches/registry.json` 实测 30 条总 / 15 条 engine / 15 条 vendor）。原条目点名的四条缺口（combo-single-lazy-A5、combo-parallel-C3、combo-probe-P1、boot-third-party-isolation-G3）中，**A5 与 C3 已于 0.14.2 追版时按实测撤销**（见 RUNTIME-PATCHES §7.4 与 `scripts/patches/README.md` 撤销段），P1 与 G3 仍在册 ⇒ 清单已与源码同源，此处不再是漂移。
- [B01] 漂移：`AGENTS.md:7#expect=%E6%9C%AC%E4%BB%93%E6%98%AF%E5%8C%85%E5%90%8D%20%60com.dsharnessmobile.shell%60%20%E7%9A%84%E5%AE%89%E5%8D%93%E5%A3%B3` 登记壳仓边界，`vendor/` 当前含 `dsh-undo-savepoint` 与 `dshmarketplace-plugin`（model-sync 已随 0.14.1 整体摘除，见 `scripts/profile-web.cordis.patch.yml:138#expect=name%3A%20'%40deepseek-ai%2Fdsh-client-ui-directory-picker-native'`）。
- [B02] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说聚合入口「`--list` 现数，当前 17 项」，源码 `scripts/check-release-gates.mjs:105#expect=const%20GATES%20%3D%20%5B`（`GATES` 数组）是 27 项（同仓 `docs/AGENTS/build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 写的是 27 项，两份文档自相矛盾）。
- [B02] 历史：协同仓与本仓的行尾漂移已不影响当前构建。
- [B02] Resolved: `scripts/check-code-map.mjs` remains registered in the aggregate gate and both APK build chains. APK PR static no longer runs the map gate; coordination CI remains outside this APK-specific map gate.

WebView verification locales (#600): scripts/verify-webview-015.mjs resolves Chinese and English accessible names, prioritizes the account-menu trigger and retains missing/disabled-control failures. scripts/verify-webview-settings.test.mjs covers both navigation paths and attachment labels; PR CI installs its declared UI test dependencies and runs the same self-test. Device invocation remains positional WebSocket with a fresh target per run.

APK epoch publication (#605): ApkUpdateController.publishCheckResult, failDownload and onDownloadProgress validate ownership and mutate state under publicationLock. Admission, timeout/release invalidation and installer handoff use the same lock. Network operations and hashing remain outside the lock; rejected-artifact deletion checks ownership again before deletion. ApkUpdateEpochPublicationTest controls production state-lock interleavings for result, failure and progress.

[B03] Console keyboard geometry (#602): ConsoleActivity.refreshInsets compares the screen-relative WebView bottom and visible window frame, then consoleImeOverlap removes already-resized space. app/src/main/assets/console.html separates navigation padding from IME occlusion and compacts controls for short usable viewports. ConsoleImeOverlapTest covers resized, unresized and positioned views; scripts/console-keyboard-layout.test.mjs covers page state, resize and keyboard restoration.
Console input admission (#599): ConsoleSession.completePtyHandshake validates the relay generation and replays pending input under the same lock used by writeRaw and protocol-frame writes. Readiness is published after replay; failed replay stays unavailable. ConsoleInputHandshakeTest exercises ready/admission overlap, replay order, stale handshakes, literal fallback input and replay failure.

Console reader settlement (#606): ConsoleSession.start sends initial status before starting its reader. ConsoleSession.readOutput drains and closes the output batcher, clears current PTY readiness and reports EOF unless an explicit exit frame already notified the listener. ConsoleReaderExitTest drives the production reader through controlled process streams and stale generations.

<!-- COVERAGE
# 工作区目录选择能力闸（0.14.11）：权限判据从 pick 入口挪到「交给引擎之前」，并加真实写探测
app/src/main/java/com/dsharnessmobile/shell/WorkspacePickGate.kt
app/src/main/java/com/dsharnessmobile/shell/LegacyAttachmentPicker.kt
dsh-host-web-compat/lib/legacy-workspace-page.js
dsh-host-web-compat/lib/legacy-workspace.js
app/src/test/java/com/dsharnessmobile/shell/WorkspacePickGateTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/I18nSmokeDeviceTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/VdisplayGuidanceDeviceTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/NotifyRouteDeviceTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/RepairModelFallbackDeviceTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/RepairUiFallbackDeviceTest.kt
-->

Android 10 及以下：壳传入当前用户公共存储根，工作区选择在同一份 DSH 请求的 poll 后由 WebView 打开。浏览与确认端点沿用 pick token，确认先由引擎探测目录读写，再结算原请求；没有权限时仍可取消或使用应用私有临时工作区。普通附件在壳内选择并暂存选中的文件，WebView 仍从原文件回调上传。相册及 Android 11+ 系统选择保持原路线。

Telemetry snapshot closure: check-engine-overlay retains each dependency's declared requirement and resolves the actual nested package from the mounted telemetry consumer. Exact-version mismatches and missing transitive runtime packages reject the archive. The isolated overlay pins prevent upgrading unrelated consumers' root packages. Validation and the unresolved startup-budget distinction are recorded in docs/contrib/MCMR-JIM/2026-10-27-telemetry-runtime-closure.md.

**#1345 引擎页重试三态**：页面级失败的自愈判据收在纯函数里（`app/src/main/java/com/dsharnessmobile/shell/EnginePageRetryPolicy.kt:22#expect=*%20-%20%5BDecision.RETRY%5D%EF%BC%9A%E6%9D%A1%E4%BB%B6%E9%BD%90%E5%A4%87%E4%B8%94%E6%9C%AC%E4%B8%96%E4%BB%A3%E9%A2%84%E7%AE%97%E6%9C%AA%E7%94%A8%E5%AE%8C%20%E2%80%94%E2%80%94%20%E7%8E%B0%E5%9C%A8%E5%B0%B1%E9%87%8D%E8%BD%BD%EF%BC%9B`），三态 = RETRY / WAIT_ENGINE_NOT_READY / GIVE_UP_BUDGET_SPENT；预算按**引擎启动世代**计（`app/src/main/java/com/dsharnessmobile/shell/ForegroundPageRecoveryPolicy.kt`），换代才重开，避免「第一次自动重试也失败」后永久静默。



**#1363 tier-2 JS 回执世代校验**：入队记 `(tabId, generation)`，派发前比对；不同代**丢弃**，日志区分「tab 已关」与「换过代」（`app/src/main/java/com/dsharnessmobile/shell/PendingJsEntry.kt:54#expect=fun%20decide(entry%3A%20PendingJsEntry%2C%20replyTabId%3A%20String%2C%20liveGeneration%3A%20Long%3F)%3A%20Decision%20%7B`）。旧实现只按 seq 取回调，关页后回执照旧写回 url/title/scrollY，模型侧读到幽灵页。


**PendingJsDrain**：`app/src/main/java/com/dsharnessmobile/shell/PendingJsDrain.kt:47#expect=fun%20shouldReclaim(inflight%3A%20Int)%3A%20Boolean%20%3D%20inflight%20%3E%3D%20MAX_INFLIGHT`（issue #1362）


**WorkspaceReclaim**：`app/src/main/java/com/dsharnessmobile/shell/WorkspaceReclaim.kt:39#expect=const%20val%20MAX_LIVE%20%3D%20RECENT_KEEP%20%2B%201`（issue #1364；上限 4 = current + 3 个最近使用，依据见该类注释）


**NotifyTailSplit**：通知尾行按 JSON 边界切分（issue #1358）——两条连续无换行帧都能出；`app/src/main/java/com/dsharnessmobile/shell/NotifyTailSplit.kt:36#expect=fun%20split(buf%3A%20ByteArray%2C%20from%3A%20Int%2C%20to%3A%20Int)%3A%20Pair%3CList%3CString%3E%2C%20Int%3E%20%7B`

**publishBundle deferCommit**：资产发布返回 commit/rollback 句柄，安装失败可换回旧包（issue #1374；与 #1375 的发布内原子性互补）——`plugins/dsh-linux-bootstrap/src/asset-bundle.js:216#expect=export%20async%20function%20publishBundle(%7B%20root%2C%20finalDirectory%2C%20packageDirectory%2C%20asset%2C%20unpackedSize%2C%20token%2C%20deferCommit%20%3D%20false%20%7D)%20%7B`

**imeBorrowLock（历史，已删除）**：旧 manage 插件的 ADBKeyboard 借道 IME 互斥（issue #1373）与排队预算（issue #1516）只覆盖「读 prev → 切换 → 广播 → 还原」这一窗，回读与重试等待在锁外，`acquire` 到点抛 `ImeBorrowTimeout` 并让位。ADB 输入法与 `plugins/dsh-android-manage` 已整目录删除；现行文本输入走无障碍节点 `ACTION_SET_TEXT` 或 Shizuku `ACTION_SET_TEXT` 并回读，不切换用户键盘。

**replaceOnce**：补丁锚点「恰好一处」替换（issue #1384）——`scripts/patches/lib/replace-once.mjs:20#expect=export%20function%20replaceOnce(source%2C%20before%2C%20after%2C%20label)%20%7B`

**Shizuku 就绪证据**：功能探测 TTL 缓存 + 失败留痕（issue #1476）——`app/src/main/java/com/dsharnessmobile/shell/ShizukuReadyEvidence.kt:154#expect=internal%20fun%20readinessVerdict(facts%3A%20ReadyFacts%2C%20now%3A%20Long%2C%20ttlMs%3A%20Long%20%3D%20FunctionalProbeCache.DEFAULT_TTL_MS)%3A%20ReadyVerdict%20%7B`

**GenerationalNodeRecycler**：快照节点句柄延迟回收，只保留一代；兜底重定位节点收编 + API<33 回收守卫（issue #1361 / #1521 / #1522）——`app/src/main/java/com/dsharnessmobile/shell/SnapshotNodeRecycler.kt:28#expect=internal%20class%20GenerationalNodeRecycler%3CT%20%3A%20Any%3E(`

**PrefixRelocation**：快照前缀运行期重定位与同用户判定（issue #1234）——`app/src/main/java/com/dsharnessmobile/shell/PrefixRelocation.kt:43#expect=internal%20fun%20sameUserEquivalent(target%3A%20String%2C%20libDirPath%3A%20String%2C%20currentUser%3A%20Int)%3A%20Boolean%20%7B`


**ShizukuReadinessGate**：探测未完成按三态报未知，未知不渲染成未就绪（issue #1506）——`app/src/main/java/com/dsharnessmobile/shell/ShizukuReadinessGate.kt:37#expect=internal%20fun%20readinessState(verdict%3A%20ReadyVerdict)%3A%20Boolean%3F%20%3D%20when%20%7B`

**BrowserTabReuse**（issue #1318）：同 URL 的新开请求复用已有标签——`app/src/main/java/com/dsharnessmobile/shell/BrowserTabReuse.kt:24#expect=fun%20reusableTabId(`

## Linux 随引擎启停（2026-11-05）

DSH 的父插件先激活，Linux bootstrap 在后台恢复。linux-lifecycle.ts 提供始终可见的状态工具与每轮 required context，明确启动中、就绪、未安装、失败和关闭中。EngineStartFlow 的 Stopping 相位锁住启动按钮；只有宿主和进程域退出后才显示 Closed。正常 SIGTERM 交给插件释放运行时，原生 OwnedEngineStop 给出宽限后校验 PID/starttime/UID，再清理当代引擎残留。代际账本在创建进程前落盘，恢复时只清理旧归属，未确认退出不得再创建一代引擎。

<!-- COVERAGE
app/src/main/java/com/dsharnessmobile/shell/OwnedEngineStop.kt
plugins/dsh-android-linux-env/src/linux-lifecycle.ts
plugins/dsh-android-linux-env/src/linux-tool-contract.ts
plugins/dsh-android-linux-env/src/linux-job-adapter.ts
-->

`linux-tool-contract.ts` 在每轮 system-prompt/assemble 中补齐宿主 bash 的 Android/Termux 定义，不替换执行器或权限策略；required context 提供 Debian/宿主边界、共享工作区、内核/proc 语义与持续会话规则。Linux 工具本体由 Bionilux 的 linux-runtime 包维护。宿主在 runtime 挂载时通过 linux-job-adapter.ts 仅适配该插件的工具注册：移除独立的固定环境说明块，保留 stdout、stderr、状态元数据和失败原因。

未指定持久 shell 的 linux_bash 通过 ctx.jobs.start 以当前 Agent 的 Session ID 登记，由官方 background-jobs 面板展示。前台等待完成后移除，显式 run_in_background 返回 jobId，输出在退出时追加到官方有界缓冲区。取消沿用宿主 job/kill 和 Bionilux AbortSignal，不自行查杀进程。无 jobs 服务不暴露该选项；命名 shell 和 linux_session 的 start/poll 仍走原路径，不把共享 shell 伪装成可单独停止的进程。


<!-- COVERAGE
app/src/main/java/com/dsharnessmobile/shell/LinuxAssetExtractor.kt
app/src/main/java/com/dsharnessmobile/shell/LinuxXzInputStream.java
app/src/main/java/com/dsharnessmobile/shell/LinuxRootfsArchiveCache.kt
app/src/main/java/com/dsharnessmobile/shell/LinuxRootfsBlocks.kt
app/src/test/java/com/dsharnessmobile/shell/LinuxRootfsBlocksTest.kt
app/src/main/java/com/dsharnessmobile/shell/LinuxArchiveFileIO.kt
app/src/androidTest/java/com/dsharnessmobile/shell/LinuxArchiveFileIOTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/LinuxRootfsArchiveCacheTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/LinuxNativeXzTest.kt
app/src/main/java/com/dsharnessmobile/shell/LinuxAssetIO.kt
app/src/main/java/com/dsharnessmobile/shell/LinuxAssetPrepare.kt
app/src/main/java/com/dsharnessmobile/shell/LinuxInstallJob.kt
app/src/main/java/com/dsharnessmobile/shell/LinuxDownloadNotification.kt
dsh-client-ui-responsive/src/client/linux-environment/LinuxEnvironmentSection.tsx
dsh-client-ui-responsive/src/client/linux-environment/LinuxEnvironmentPanel.tsx
dsh-client-ui-responsive/src/client/linux-environment/LinuxDownloadButton.tsx
dsh-client-ui-responsive/src/client/linux-environment/install-job.ts
dsh-client-ui-responsive/src/client/linux-environment/LinuxTerminal.tsx
dsh-client-ui-responsive/src/client/linux-environment/LinuxToolchains.tsx
dsh-client-ui-responsive/src/client/linux-environment/linux-environment.css.ts
dsh-client-ui-responsive/src/client/linux-environment/transport.ts
plugins/dsh-android-linux-env/src/linux-environment.ts
plugins/dsh-android-linux-env/src/linux-terminal.ts
plugins/dsh-android-linux-env/src/linux-tools.ts
plugins/dsh-android-linux-env/src/linux-upgrade.ts
plugins/dsh-android-linux-env/src/linux-bootstrap-loader.ts
plugins/dsh-android-linux-env/src/linux-bootstrap.d.ts
-->

<!-- COVERAGE
-->

## 原生文本输入与独立工具桥

`EngineService` 请求后台启动 `NativeControlRuntime`，宿主独立于 Node 持有 Rust 控制器及私有 socket。独立的 `dsh-android-phone-control` 只注册工具、校验可信会话并转发原生请求；`setText` 支持当前聚焦编辑器或显式节点引用。Rust 决定通道与范围，Kotlin 的 Shizuku 适配只在 shell UID 下访问真实屏聚焦编辑器，写入后回读确认，不切换输入法。装配面以 `scripts/plugin-dirs.json` 为准：`dsh-android-manage` 与 `dsh-android-vdisplay` 已列进 `retiredDirs`，不再注入，浏览器与通知仍由 bridge 提供。本节只核对源码与装配清单，没有设备证据；Root 与 privileged shell 的完整迁移仍未完成。

<!-- COVERAGE
app/src/main/java/com/dsharnessmobile/shell/NativeShizukuEditor.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlRuntime.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuTextTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativeControlTextDeviceTest.kt
plugins/dsh-android-phone-control/src/index.ts
plugins/dsh-android-phone-control/src/native-bridge.ts
plugins/dsh-android-phone-control/src/native-client.ts
plugins/dsh-android-phone-control/src/native-image-delivery.ts
plugins/dsh-android-phone-control/test/native-bridge.test.mjs
plugins/dsh-android-phone-control/test/native-client.test.mjs
plugins/dsh-android-phone-control/test/native-image-delivery.test.mjs
plugins/dsh-android-phone-control/test/registration.test.mjs
-->

<!-- COVERAGE
app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuTextDeviceTest.kt
-->

软件源刷新（#1584）：管理中心列出快照内的镜像配置供用户选择。`chosen_mirrors` 相对链接指向 `mirrors/chinese_mainland/` 下的真实片段。`runAptUpdate` 只刷新本次选择的主源，保留其他索引，经 `ProcIo.readBoundedMillis` 收集退出码与 I/O 状态，再调用 `aptUpdateFailure`。仅完整未截断、已知零退出码且无失败标记时成功，否则回滚来源配置与链接。失败详情写入 `dsh-source` 日志。真实子进程反例见 `docs/contrib/Ni-ShuWu/2026-11-13-apt-update-verdict-1584.md`。

During a C rootfs candidate handoff, the Linux host adapter hashes the retained archive in 1 MiB reads, then checks directory entries and normalizes guest links in the exclusively claimed tree. Staged Node and rootfs extraction use the same read size. Android uses the packaged verifier from the shell native library directory. Older shells use the JavaScript worker, which also handles descriptor exhaustion. A failed tree check prevents the move and activation.

For file-backed Linux assets, LinuxAssetExtractor opens LinuxXzInputStream before applying the existing tar entry checks. The reader duplicates the verified archive descriptor and decodes through the packaged dsh_linux_xz library. When a block requires more native memory than allowed, the Java decoder resumes at the same decoded offset. Invalid archive bytes propagate to the existing installation failure path.

For CRC64 streams whose first block declares both sizes, liblzma uses up to four decoder threads with a 48 MiB threading budget and a 64 MiB hard limit. Other XZ layouts retain the single-threaded decoder.

Before downloading a rootfs candidate, LinuxAssetPrepare tries the last compressed rootfs in the app cache. Both the local copy and a fresh download go through LinuxAssetIO size, SHA-256 and source validation before extraction. The installer independently revalidates the candidate before activation.

Android extraction checks each parent with lstat. Regular files are created exclusively, written through the open descriptor and assigned their final owner permissions before the descriptor closes.

When a cached XZ archive differs, LinuxRootfsBlocks reads a bounded trailer and rebuilds the stream header from the footer flags. It reuses cached blocks and fetches missing bytes outside that trailer. When multiple cached blocks have the same index dimensions, they can supply that shape only if their compressed SHA-256 digests agree. At most 16 MiB of cached data is read for duplicate comparisons. Up to two requests run concurrently across the smallest missing ranges that fit a combined 4 MiB. Larger ranges stream directly into the output. LinuxAssetIO validates each HTTP response and the entire reconstructed archive before publication. An unsupported layout, missing range or digest mismatch takes the full download path.
