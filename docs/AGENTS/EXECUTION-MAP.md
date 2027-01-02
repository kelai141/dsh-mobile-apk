> **目的**：让排查 bug 的人 5 分钟内知道「这段代码什么时候跑、被谁拉起、跑完交给谁、坏了看哪里」。

永久删除（#2198）先检查根会话活动，再由 `workspaceRegistry.deleteSession` 派发 `workspace/session-stop`。快照补丁 `session-stop-handles` 让 Web 控制器等待自有空闲 Agent 的 `handle.dispose()`，工作区随后申请整棵树的写锁。插件按注册表回执清理内存和磁盘投影，子会话可用裸 UUID。请求入口和隔离目录仍要求 `session-<uuid>`。

Residual and legacy deletion (#1587, #2111). `deleteStoredSession` locates quarantined copies and interrupted deletions before renaming and removing each target. After registry deletion it refuses an ordinary live directory. Discovery errors must survive a missing live directory. A retry includes `findGraveyardDirs()` matches. Quarantine reports `deletion-incomplete` (409 with paths) when only those matches remain.

Both `sweepGraveyards` at startup and explicit retries require a complete `session-<uuid>` followed by one or more `.deleting-<base36>` suffixes. Each remaining log must name the original session in its header. Conflicts and unreadable logs preserve the directory. Cleanup can finish after a partial removal has already removed the logs. In `.corrupt/`, only explicitly staged deletions are eligible. Recoverable copies never expire.

`runDeferredStorageMaintenance` records quarantine counts and bytes in `engine.log`. The three host routes use `ctx.effect(() => webServer.register(...))` (#1595). See `plugins/dsh-session-delete/test/graveyard-identity.test.mjs`, `test/quarantine-delete-1587.test.mjs`, `test/host-routes.test.mjs` and `docs/contrib/kelai141/2026-11-15-session-delete-residue-1587-1595.md`.

> **三种读法（按手里的线索挑一条）**：
> 1. 手里是**症状**（页面白屏、球不动、命令被拒……）→ 查 §5「症状 → 查点索引」，跳到对应查点的「症状 → 排查」；
> 2. 手里是**文件或函数** → 查 §2 主表的「关键文件」列，或 §6 分块详解里的小节；
> 3. 想**先通读一遍** → §1 全局运行顺序（阶段 0-4 + 时序图）→ §2 主表 → §4 耦合矩阵。
>
> **当前源码登记** 适配官方 `dsh-v0.4.0-rc.1`，提交 `a27af8b2726eccfcbdbffc1c79b5100248bb81bc`。构建契约以 `scripts/contract.json` 和 `scripts/source-build/harness-040rc1.json` 为准。下文按日期保留的旧版记录仅供历史追溯。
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
- K01/K02 引擎软重启：WebView 记住实际导航所属的已确认引擎世代。同一端口的子进程换代后，前台恢复当前路由一次，以重新装配插件；同世代的切前后台及重连不刷新。HTTP 探活世代贯穿实际导航；同源主帧整页跳转记账，片段变化和普通回焦不记账。刷新请求在端点绑定、异步鉴权或后台期间保留，真正下发导航后才完成。回归：`EngineDocumentGenerationTest.kt`、`ForegroundPageRecoveryPolicyTest.kt`。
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
- 服务按探活状态调整下一拍间隔。`app/src/main/java/com/dsharnessmobile/shell/WatchdogV2.kt:345#expect=internal%20fun%20planTick(` 在累计失败前先处理启动保护。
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
- 虚拟屏：`VdisplayController` + `VdisplayHost`（viewer Surface），特权走 `ShizukuTransport`。

### 阶段 4：后台维护（低频）

- 看门狗持续探活/退避/熔断（`WatchdogV2.kt:102#expect=fun%20nextTickDelayMs(state%3A%20ProbeState%2C%20booting%3A%20Boolean%20%3D%20false)%3A%20Long%20%3D`）；日志采集与轮转（`LogCollector`）；
- 解压前拒绝时，启动页显示预检需要的 MiB。交换前仍只检查本次交换所需空间。回滚将释放暂存树，`SnapshotTransaction.ExtractionBudget` 因此按预检值和「暂存估值加交换所需」两者中的较大值提示重试预算，加法饱和后向上取整。无法估算暂存空间时只提示释放空间。
- `SnapshotTransaction.spaceRefusal` 识别两次检查的拒绝。若解压或交换期间实际写满，`EngineManager.hasNoSpaceErrno` 只识别原因链中的 `android.system.ErrnoException` 和 `ENOSPC`，保留原始异常，启动页使用通用低空间提示。两种情况均不写共享诊断副本，`SnapshotRefreshPolicy.failureEntry` 保留现有失败计数。释放空间后可点「重试启动」。异常文本、附带异常和其他写入错误不豁免计数。
- APK 更新：设置页一级分区「应用更新」（与原生管理中心）经 `AndroidBridge.apkUpdate(action)` 驱动 `ApkUpdateController`（唯一状态机与推进者）→ `UpdateChecker` 六档确认链 + 下载校验 → 系统安装器；快照更新链已下线，`startUpdateCheck` 在本版**已无任何调用点**（定义保留于 `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:534#expect=fun%20startUpdateCheck()%20%7B`；`UpdateManagerPolicyTest.kt:58` 与 `ForegroundPageRecoveryWiringTest.kt:47` 按该签名切片，**不得当死代码删除**）。manifest 未配置仍 fail-closed；当前职责见§6 K03。
- 残渣回收与标记恢复（`app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt#writeMarker@76ccb497` / `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:294#expect=%2F%2F%20%E8%BF%94%E5%9B%9E%E5%80%BC%E4%BB%8D%E6%98%AF%20false%EF%BC%88%E6%9C%AC%E6%AC%A1%2A%2A%E7%A1%AE%E5%AE%9E%E6%B2%A1%E6%9C%89%2A%2A%E5%88%B7%E6%96%B0%EF%BC%8C%E8%B0%83%E7%94%A8%E6%96%B9%E6%8D%AE%E6%AD%A4%E4%B8%8D%E5%BE%97%E5%AE%A3%E7%A7%B0%E5%B7%B2%E5%AE%89%E6%8E%92%EF%BC%89%EF%BC%8C%E4%BD%86%E4%BA%8B%E5%AE%9E%E5%BF%85%E9%A1%BB%E5%A6%82%E5%AE%9E%EF%BC%9A`）。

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
| K07 | 虚拟屏宿主 | 应用自有 DisplayManager 建屏、旧版授权通道及 viewer Surface 交接的生命周期编排 | 模型 vd 工具 / 侧栏桥面 / Activity 生命周期 | 交互面 | Shizuku 特权通道、K05 无障碍控制面、K08 浏览器宿主 | MainActivity、NativeControlRuntime、侧栏面板 | VdisplayController.kt,VdisplayHost.kt,nativecontrol/NativeVdisplayExecution.kt,VdisplayLetterbox.kt | 高 |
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
| B01 | 构建链与快照注入 | 快照构建 插件注入 门禁收口 到 APK 出包；本地 PowerShell、云端 build-apk.mjs、发布 build-release.ps1 的 APK 终端组装共用 build-apk-engine，产物再经 apksigner 校验 v1/v2/v3；另有不读 LFS 快照的 ARM64 来源审计构建（签名 Termux 包 → NDK 跨编译 node-pty → 原生闭包门禁 → 快照 → APK） | 人手动 pwsh -File scripts\build-apk-013.ps1、云端 workflow 或发布链 | 构建与发布 | 门禁块,壳侧快照解压,插件源码与 vendor 固化面,可信上游签名/哈希 | 开发者手动,发布链 build-release.ps1,CI 与云端 build-apk.mjs,build-apk-source.yml | scripts/build-apk-013.ps1,scripts/build-apk.mjs,scripts/build-apk-engine.mjs,scripts/build-apk-engine.test.mjs,scripts/build-release.ps1,scripts/check-apk-signatures.mjs,scripts/build-snapshot-013.mjs,scripts/lib/snapshot-slim.mjs,scripts/lib/snapshot-archive.mjs,scripts/inject-all.py,scripts/snapshot_archive.py,scripts/snapshot_desktop_payload.py,scripts/source-build/*,.github/workflows/build-apk.yml,.github/workflows/build-apk-source.yml,scripts/patches/data/undo-safe-transaction-snippet.mjs,scripts/patches/data/registry-scan-c4.mjs,scripts/patches/data/client-index-loader-barrier.mjs,scripts/patches/engine-versions.mjs,scripts/patches/tests/client-index-loader-barrier.test.mjs,scripts/patches/tests/gateway-client-source-g1.test.mjs,scripts/patches/mimo-thinking-toggle-056.mjs,scripts/patches/tests/mimo-thinking-toggle-056.test.mjs,scripts/patches/image-history-batch-offload-I1.mjs,scripts/patches/tests/image-history-batch-offload-I1.test.mjs | 高 |
| B02 | 静态门禁链与 CI | PR 新增行机密扫描；构建/发布门禁集与接线声明 | PR/CI、两条打包链、发布链 | 测试与门禁 | B01,B03 | 提交 PR、推 main、构建/发版 | scripts/check-release-gates.mjs,scripts/check-gate-skips.mjs,.github/workflows/pr-gate.yml,scripts/build-apk-013.ps1 | 高 |
| B03 | 设备验收套件（CDP 与 adb 面） | 13 个 CDP/设备断言套件 + 5 个部署冒烟脚本的设备侧验收入口 | 人手动逐个执行 node scripts/verify-*.mjs 与 pwsh scripts/*.ps1 | 测试与门禁 | S-12 双 ABI 包装机、快照刷新完成、桥面 / 浏览器宿主 / 虚拟屏 / 注入层各块 | 人（PR 前设备门禁，无 CI 接入） | scripts/verify-webui-navigation.mjs,scripts/verify-webview-015.mjs,scripts/verify-state-sync.mjs,scripts/verify-browser-host.mjs,scripts/verify-browser-panel.mjs,scripts/verify-vdisplay-viewer.mjs,scripts/verify-vdisplay-float.mjs,scripts/verify-engine-log-copy.mjs,scripts/verify-screen-scope-matrix.mjs,scripts/verify-adb-only-tree.mjs,scripts/verify-notify-consumption.mjs,scripts/verify-auto-undo.mjs,scripts/verify-client-plugin-fail-recovery.mjs,scripts/verify-screen-scope-01410.mjs,scripts/verify-composer-sheet-two-stage.mjs,scripts/verify-console-terminal-env.mjs,scripts/verify-linux-environment.mjs,scripts/verify-source-mirror.mjs,scripts/device-smoke.ps1,scripts/deploy-device.ps1,scripts/deploy-embedded.ps1,scripts/t0-check.ps1,scripts/e2e-phone-test.ps1 | 高 |

## 3. 疑点清单（证据 + 影响 + 状态）

> 本清单来自逐块排查的「可疑点」，**未经修复验证**；标「未证实」的需先复现再动手。
> 下面的**高危表**是人工分级后的入口（一眼抓住要害）；再往下（§3.2）是逐块原始清单，含全部证据锚点与未证实项。

### 3.1 高危与高价值项（人工分级）

| 级别 | 查点 | 问题（一句话） | 证据锚点 | 影响 | 状态 |
|---|---|---|---|---|---|
| 高 | K04 | `jsString` 的 U+2028/U+2029 转义是**恒等替换**（源码两侧都是裸字符） | `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt:949#expect=internal%20fun%20escapeLineSeparators%28quoted%3A%20String%29%3A%20String%20%3D%20quoted` | 旧 WebView 上注入脚本解析失败，工具回执误报 `stale-ref`，模型被引向错误方向 | **已修（本轮）**：抽成纯函数 `escapeLineSeparators`（方向 = 裸字符转义文本），单测改为不依赖 org.json 实现的形态断言，9 例全绿（`app/src/test/java/com/dsharnessmobile/shell/BrowserHostNavigationPolicyTest.kt:129`） |
| 高 | K08 | `workspaces`/`currentWorkspace` 跨线程读写，且 `onMain` 只有 finally 没有 catch | `app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#applyRendererEvent@ac0c54d0-192`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#controlOp@6f24634f`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#viewportOp@5c48ac92-1673` | 主线程 CME 一次即进程闪退（模型开页与侧栏展开同时发生）；`workspaces` 无上限无 TTL，每个新会话多一个常驻 WebView | 未修（评审 S-8/R1/R2） |
| 高 | K08 | 浏览器 op 在控制队列线程上自旋等导航：错误页路径必等满 10s 且仍回 `ok` | `app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#shouldInterceptRequest@60e935eb`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#shouldInterceptRequest@db2ebba9-1107` | 一次 `browser_open` 占住整条设备控制队列 10s，无障碍与特权命令全排队 | 未修（S-7/F-6） |
| 高 | K08 | 浏览器截图只写不删、`health` 恒 `ok`、失败原因串上一轮 `lastError` | `app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#openConfigProblem@90000906`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#navigateOp@176d6443`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#navigateOp@176d6443` | 长任务磁盘累积（全页 PNG）；截图失败原因误导 | 未修（S-6/F-7） |
| 高 | K08 | 「隔离浏览器」没有存储隔离：无 `setDataDirectorySuffix` 与清理 op，且引擎鉴权 cookie 在**进程级** `CookieManager` | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:120#expect=android.webkit.CookieManager.getInstance().setCookie(EngineProbe.ENGINE_URL,%20cookie)` | AI 访问过的站点 cookie/localStorage 持久驻留且用户无撤销入口；过滤一旦有缺口即带引擎 cookie 出网 | 未修（S-3/F-9） |
| — | K06 | ~~双引号内的命令替换不被扫描~~ **已修（issue #674）**，随后旧判据整体退役：`ShellOps.kt` 与 `screen-scope.ts` 已物理删除，`shExec` 改由 Rust `shell_policy::shizuku_query` 做词法判定 | `native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePrivilegeExecution.kt:52#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` | `native/phone-control-core/tests/controller.rs:77#expect=assert_eq!(ordinary_write%5B%22code%22%5D%2C%20%22shell-command-denied%22%2C%20%22%7Bordinary_write%7D%22)%3B` 负控：普通写命令被拒 |
| — | K06 | **`eval` 载荷与 shell 注释的历史误判**（2026-10-28 自查，issue #674 同类）：旧 lexer 会把 `eval "screencap -p …"` 的引号内容吃掉而漏拦，也会把 `echo hi # screencap …` 的注释当命令词面而误拦。该判据已随 `ShellOps.kt` 与 `screen-scope.ts` 删除；现行 `shExec` 不走 shell 解释器：`$`、反引号、引号未闭合、`;`/`|`/`&` 之外的复合形态一律在 Rust 词法层拒绝 | `native/phone-control-core/src/shell_policy.rs:25#expect=result.push(std%3A%3Amem%3A%3Atake(%26mut%20words))%3B` | `shell_policy.rs` 单测：写命令、重定向、命令替换与 `find -exec` 全部拒绝 |
| 高 | K06 | 壳侧无危险命令黑名单，`controlExec` 直连路径同样没有 | `app/src/main/aidl/com/dsharnessmobile/shell/ShizukuUserService.aidl:31` | AIDL 注释声称黑名单在壳侧，实现里没有；服务面「地板」只落了一半 | 未修（S-5 残留） |
| 低 | K07 | 历史空闲回收问题：按别名读屏和反查时现会调用 touch；原生能力轮询只读取注册快照 | `VdisplayController.kt:115#expect=private%20fun%20touch(alias%3A%20String%3F)%20%3D%20synchronized(lock)%20%7B` | 旧链访问和原生无障碍成功回执会刷新使用时间 | 只更新派发前记录的同一分配，拒绝、未知回执与轮询不续租 |
| 高 | K07 | `create()` 现已锁内复查；`setSurface` 失败仍被吞，`VdisplayHost.onMain` 仍无 catch | `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:448#expect=val%20existing%20%3D%20synchronized(lock)%20%7B%20records.size%20%7D`、`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt#select@07e7d698`、`app/src/main/java/com/dsharnessmobile/shell/VdisplayHost.kt:207-213` | 查看器槽位被占但画面黑；主线程异常打穿 | 建屏已收窄竞态；其余未修（S-8 同族） |
| 高 | K10 | 前台延后通知原本只在内存，来源偏移却已推进 | `NotifySuppressQueue.encodeJournal/commitJournal/restore`、`NotifyStore.drain/start` | 进程回收后的恢复与崩溃重复窗口 | fx2 已实现有界私有日志和提交失败不消费；JVM 自检通过，真实进程回收验收待第三阶段 |
| 高 | K02 | 启动诊断和失败日志 | `app/src/main/java/com/dsharnessmobile/shell/LogCollector.kt:557#expect=return%20EngineAuth.redact(` | 详情和堆栈进入本地文件前需脱敏 | 已有写入前脱敏，新增出口须沿用 |
| 高 | K03 | 自动回滚目标取自**崩溃那次启动自己建的**快照（快照在建/挂载阶段就写，早于健康判定），于是「回滚成功」而状态没变好；跨版本还会把上一次安装的配置写回 | `app/src/main/java/com/dsharnessmobile/shell/UndoGate.kt:373#expect=val%20legacy%20%3D%20raw.toLongOrNull()`、`UndoGate.kt:267#expect=*%20%40param%20detail%20%E5%A4%B1%E8%B4%A5%E5%8E%9F%E6%96%87%2F%E5%8E%9F%E5%9B%A0%E7%9F%AD%E5%8F%A5%EF%BC%88%E8%BF%9B%E8%A7%82%E6%B5%8B%E9%9D%A2%EF%BC%8C%E4%BE%9B%E8%AE%BE%E5%A4%87%E4%BE%A7%E5%BD%92%E5%9B%A0%EF%BC%9B%E4%B8%8D%E5%8F%82%E4%B8%8E%E5%88%A4%E5%AE%9A%EF%BC%89`、`vendor/dsh-undo-savepoint/lib/core.mjs:1209#expect=const%20candidate%20%3D%20resolve(value)%3B`（快照创建点；0.4.9 起实现由 index.js 拆到 core.mjs，原 index.js 旧坐标已随追版失效） | 坏插件仍被挂载、引擎仍起不来而 `undo-gate.log` 报 `executed ok`；升级后若新版本从未健康启动，回滚会把新版本的补丁/挂载项静默删掉（新 APK + 旧配置） | 已修（2026-09-21：known-good 由壳侧探活健康定义 + 安装指纹护栏；设备验收 PASS=9） |
| 高 | K03 | 整份配置回滚会**静默吞掉用户在最后一次健康启动之后装的插件**（挂载清单是一整份文件） | `app/src/main/java/com/dsharnessmobile/shell/PluginMounts.kt:41`、`UndoGate.kt:408#expect=*%20%E8%B6%85%E9%99%90%E8%BD%AE%E8%BD%AC%E4%B8%80%E4%BB%A3%EF%BC%8C%E4%B8%8E%20boot-diag.log%20%E5%90%8C%E5%8F%A3%E5%BE%84%E3%80%82` | 用一个坏插件换掉用户全部插件的装配状态 | **已改（2026-09-21 用户拍板）**：清单式——硬清单随版本并集（强制保留）+ 软清单记「当前清单被证明可用」；能点名则**只拔那一块**（其余条目与注释逐字节不动），点不出名且清单变过则拒绝回滚 |
| 高 | K03 | 刷新失败路径不判 `rollback` 返回值即清 marker；残留 `previous` 会被下次失败路径当回滚源 | `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:248#expect=return%20false%20%2F%2F%20No%20staging%2C%20transaction%20write%20or%20retry%20ledger%20for%20a%20broken%20installation%20package.` | 回滚结果被掩盖，坏树可能被「回滚」成更坏状态 | 未修（D-3 实效性缺口） |
| 高 | K03 | 在线更新的 `usr` 换位是非事务两步 `renameTo`，不写指纹也不写 marker | `app/src/main/java/com/dsharnessmobile/shell/UpdateManager.kt:99#expect=throw%20IllegalStateException(%22%E5%B7%B2%E6%9C%89%E8%BF%90%E8%A1%8C%E6%97%B6%E4%BA%8B%E5%8A%A1%E6%88%96%E6%9C%AA%E5%BD%92%E5%B1%9E%E7%9A%84%E6%81%A2%E5%A4%8D%E7%8E%B0%E5%9C%BA%E6%AD%A3%E5%9C%A8%E8%BF%9B%E8%A1%8C%22)` | 中途中断即半新半旧且无恢复源；指纹口径不同还会让下次启动重解压 | 未修 |
| 高 | K06 | `sh -c "屏幕命令" 尾随词` 形态曾被旧屏幕范围门漏判；现行 `shExec` 只接受只读查询词面，`sh -c`、重定向和内联脚本在 Rust 词法层直接拒绝，因此该形态不可达 | `native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePrivilegeExecution.kt:52#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` | `shell_policy.rs` 单测含 `id; sh -c 'input tap 1 2'` 与 `cat /proc/meminfo > /sdcard/a` 两条拒绝样本 | 旧引擎侧 `screen-scope.ts` 与壳侧 `ShellOps.kt` 均已删除 |
| 高 | P03 | 工具层以「壳侧按 session 判定」为由不做归属校验，而该锁已在 0.14 移除 | `plugins/dsh-android-browser/src/tools.ts:281-294` | 跨会话操作浏览器成为可能 | 未修 |
| 高 | P03 | `lastSnapshot` 是模块级单槽且不含页维度 | `plugins/dsh-android-browser/src/tools.ts:33` | B 会话的 `browser_click` 会消费 A 会话的 ref 与代次（新页首快照极易同码） | 未修（H-6） |
| 高 | B02 | Kotlin 单测数量门禁可被**整类删除**绕过（A 判据只看现存类，B 判据对缺席类直接 continue） | `scripts/check-kotlin-test-count.mjs:129`、`scripts/check-kotlin-test-count.mjs:153` | 「防防线删失」被部分架空 | 未修 |
| 高 | B03 | `verify-vdisplay-float` 的「非法档位必须被拒」是**永久假通过**，且顺手改设备档位 | `scripts/verify-vdisplay-float.mjs:75-83#expect=const%20bad%20%3D%20await%20callBridge(%27window.androidBridge.setVdisplayScale(0.123)%27)` | 该断言永远绿；跑一次就把设备 scale 写成 `coerce` 后的值 | 未修 |
| 高 | B03 | `verify-browser-panel` 的 `newTab:true` 是死参数（壳侧不解析） | `scripts/verify-browser-panel.mjs:123-128`、`app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#dropWorkspace@a5441aaa-394` | 「多页签」断言实际没建页签，属假覆盖 | 未修 |
| 高 | B02 | 历史 apk CI 的「工具输出 schema 契约门禁」结构必红：它只自建 manage 一个包，而门禁要求 7 个插件的 lib 在场；且一条门禁红会让后续 11 条全部 skipped | `.github/workflows/pr-gate.yml` | 分支 CI 长期红，且掩盖其余门禁的真实结果 | **已修（本轮）**：schema 门禁移到「插件单测门禁」的全量构建之后；第一个 job 的全部门禁步骤补 `if: always()`（失败不再掩盖后续）；本地按 CI 顺序复跑该门禁 PASSED（7 插件 153 分支）；此处保留历史修复，2026-11-13 起本仓 PR static 已不运行该门禁 |
| 高 | P04 | `android_file_incoming_status` 的 execute 会**抛异常**而不是返回错误对象：`queueDir()` 里的 `mkdirSync(tmpWorkspace())` 在只读/不可建环境直接 EACCES | `plugins/dsh-android-file-open/src/index.ts:81#expect=function%20queueDir%28%29%3A%20string%20%7B`、`:504` | 环境不可建时模型拿到引擎级异常（而不是结构化错误）；契约要求「工具永不抛、失败回错误对象」 | 未修（0.14.1 apk CI 实测：`工具输出 schema 契约门禁` 报 `branch#1 execute 抛错：EACCES: permission denied, mkdir '/data/user/0/com...'`；本机 Windows 同名路径会落到盘符根目录故不报——**环境相关的假绿**。修法建议：`execute` 包 try/catch 返回 `{ok:false,error}`，并同步在 `output.schema` 声明这两个字段，否则引擎会按整值拒绝） |
| 中 | K01 | 主 WebView 渲染进程退出后的恢复 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1766#expect=override%20fun%20onRenderProcessGone(view%3A%20WebView,%20detail%3A%20android.webkit.RenderProcessGoneDetail)%3A%20Boolean%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1790#expect=recoverPageIfPending()` | 前台单次恢复，后台等待重返前台 | 已修，见 K01 |
| 中 | K09 | 面板 `addView` 失败被静默吞掉，而 `expanded` 已置 true | `app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt:426#expect=%2F%2F%20%E7%90%83%E8%B4%B4%E8%BE%B9%E6%97%B6%E7%90%83%E5%BF%83%E8%B7%9D%E5%B1%8F%E8%BE%B9%2025dp%20%3E%2024dp%EF%BC%8C%E5%85%89%E6%99%95%E5%9C%86%E5%AE%8C%E6%95%B4%E5%9C%A8%E5%B1%8F%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E5%90%B8%E9%99%84%E5%90%8E%E5%85%89%E5%9C%88%E4%B8%8E%E7%90%83%E9%94%99%E4%BD%8D%E3%80%8D%EF%BC%89%E3%80%82`、`app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt:401#expect=val%20scale%20%3D%20minOf(sx%2C%20sy)` | 状态说面板在、屏幕上没有，且无日志 | 未修 |
| 中 | K04 | 审计 `result` 恒 `ok`、拒绝完全不落账 | `app/src/main/java/com/dsharnessmobile/shell/ControlAudit.kt:33#expect=object%20ControlAudit%20%7B` | 审计无法回答「谁执行了什么、结果如何」 | 未修 |
| 中 | P02 | （历史，入口已删）旧 manage 的 `verifyClick` 不认屏、`ui_tree`/`act_input` 收 `screenId` 却不投递；`vdInput` 的 `x` 字段污染曾修（回显点击坐标）。`plugins/dsh-android-manage` 已整目录删除，现状以 `plugins/dsh-android-phone-control` 的注册面为准 | 现状：`plugins/dsh-android-phone-control/src/index.ts:49#expect=export%20function%20registerPhoneControlTools(ctx%3A%20Context%2C%20bridge%3A%20PhoneControlBridge)%20%7B` | 旧判据仅作历史 | 无可执行入口 |
| 中 | S01 | 入口脚本注册数量与冒烟检查一致 | `dsh-host-web-compat/scripts/smoke-injections.mjs:56#expect=check('registers%20the%20polyfill%20%2B%20static-fallback%20%2B%20slot-guard%20%2B%20URL%20transforms'%2C%20transforms.length%20%3D%3D%3D%204` 与 `dsh-host-web-compat/lib/index.js:1708#expect=ctx.webServer.tapIndex((html)%20%3D%3E` | URL 补位独立于文件选择器，在客户端前执行 | 已验证 |
| 中 | B01 | `build-apk-013.ps1` 无条件重设 `$apkDir`，作废「apk 仓自包含布局」检测 | `scripts/build-apk-013.ps1@92f1851f-23#expect=%24apkDir%20%3D%20Join-Path%20%24Root%20%22dsh-mobile-apk%22` | 从 apk 仓根直跑时布局检测失效 | 未修 |
| 中 | B02 | （历史，目录已删）旧 vdisplay 插件测试用 `../../../dsh-mobile-apk/app/...` 相对路径，只在协调仓布局成立 | `plugins/dsh-android-vdisplay` 已整目录删除，该结构性必红随之消失 | 现状无此文件 | 已收口 |
| 中 | B01 | `build-apk-013.ps1` 注释称「Kotlin 单测由发布链保证」，而 `build-release.ps1` 全文没有 `testDebugUnitTest` | `scripts/build-apk-013.ps1:147#expect=%23%20%E5%AD%90%E8%BF%9B%E7%A8%8B%E6%97%A0%E7%95%8C%E8%AF%BB%20grep%20%E9%97%A8%E7%A6%81%EF%BC%880.13.8%20%23173%EF%BC%89%EF%BC%9A%E8%BE%93%E5%87%BA%E5%BF%85%E9%A1%BB%E8%B5%B0%20ProcIo.readBounded` | 「跑过单测」的保证不成立 | 未修（与 K11 可疑点 1 同源） |

### 3.2 逐块原始清单（未分级，按查点排列）

- [K01] 1. `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1766#expect=override%20fun%20onRenderProcessGone(view%3A%20WebView%2C%20detail%3A%20android.webkit.RenderProcessGoneDetail)%3A%20Boolean%20%7B` 在渲染进程退出后停止监测并销毁旧 WebView。`MainActivity.kt:1790#expect=recoverPageIfPending()` 在前台触发单次页面恢复，后台回收留待恢复前台，均不重启引擎。
- [K01] 2. `MainActivity.onDestroy` 仅清理当前实例持有的 `webViewRef`（`MainActivity.kt:1371#expect=if%20(%3A%3AwebView.isInitialized%20%26%26%20webViewRef%20%3D%3D%3D%20webView)%20webViewRef%20%3D%20null`）与 `BrowserHostHolder.host`（`MainActivity.kt:1391#expect=if%20(BrowserHostHolder.host%20%3D%3D%3D%20browserHost)%20BrowserHostHolder.host%20%3D%20null`）。热启动的分享入口见 `MainActivity.kt:978#expect=override%20fun%20onNewIntent(intent%3A%20Intent)%20%7B`。
- [K01] 3. `pickToken` 是进程级随机 UUID（`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3556#expect=fun%20ensurePickToken()%3A%20String%20%7B`，`ensurePickToken` 只在 companion 内存缓存），主页面取值见 `MainActivity.kt:92#expect=private%20val%20pickToken%3A%20String%20%3D%20EngineManager.ensurePickToken()`。引擎读取 `process.env.DSH_PICK_TOKEN`（`dsh-host-web-compat/lib/index.js:1735#expect=const%20token%20%3D%20process.env.DSH_PICK_TOKEN%20%7C%7C%20%27%27%3B`）并 fail-closed 校验 `x-dsh-pick-token`。而 `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:439-452#expect=internal%20val%20clientPluginFailureIds%3A%20List%3CString%3E%20get()%20%3D%20clientPluginFailureReasonIds` 明确支持「引擎先跑、app 后启动」的早退路径 ⇒ app 进程被杀重建后新 token 与仍活着的引擎 env 不一致，页面 `getPickToken()` 递的是新值 ⇒ `/api/android/dir-pick/*` 与 `/api/android/open-path` 403（后果未在本机复现，标未证实；代码可证的是两处取值来源不同生命周期）。
- [K01] 4. `WebUiChrome` 只剩沉浸式一条活链路：`applyImmersive`/`immersivePrefs`（`MainActivity.kt:752#expect=uiChrome.applyImmersive(uiChrome.immersivePrefs())`）。`copyTextNative`(:37)、`keepScreenOn`(:54)、`releaseWakeLock`(:72)、`pushSystemDark`(:94)、`cancelThemePush`(:120)、`setImmersivePersisted`(:27) 全仓零调用点（grep 确认），实际生效的是 `MainActivity.kt:2289#expect=internal%20fun%20copyTextNative(text%3A%20String)%3A%20Boolean%20%7B`、`MainActivity.kt:2533#expect=private%20fun%20keepScreenOn(enable%3A%20Boolean)%20%7B`、`MainActivity.kt:2345#expect=private%20fun%20pushSystemDark(view%3A%20android.webkit.WebView)%20%7B` 的私有同形副本与 onDestroy 的 `screenWakeLock` 释放。影响：本类注释与 ARCHITECTURE.md:15 都把它当作这四类 chrome 的执行面（漂移）；且两个 `screenWakeLock` 字段并存——将来把 `onKeepScreen`/`onSetImmersive` 接回本类，`MainActivity.onDestroy` 的释放不会覆盖新字段，回归老 Review 修过的「成对 acquire/release」泄漏形态。
- [K01] 5. WebView 信任边界在本块的两处锚点（评审已点名，均只做登记不改）：进程级 `CookieManager` 注入引擎鉴权 cookie（`MainActivity.kt:120#expect=android.webkit.CookieManager.getInstance().setCookie(EngineProbe.ENGINE_URL,%20cookie)`）；`downloadSaver.openInExternalBrowser`，无 scheme 白名单（`MainActivity.kt:1702#expect=downloadSaver.openInExternalBrowser(request.url)`，`intent://`/`market://`/`tel:` 等任意 scheme 可经页面触发）。
- [K01] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:12` 说 EngineStartFlow.kt 为 539 行（同表 :9 MainActivity 918、:10 GuidePageRenderer 404），源码实测为 773 / 1175 / 419 行（`wc -l`，见该表自称「2026-09-14 当场实测」）。
- [K01] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:15` 说 WebUiChrome.kt 的职责是「沉浸式/剪贴板/常亮/主题推送（真源统一走 ShellState）」，源码里剪贴板/常亮/主题推送三组只有定义、无调用点（WebUiChrome.kt:37/54/94），生效面是 `MainActivity.kt:2289#expect=internal%20fun%20copyTextNative(text%3A%20String)%3A%20Boolean%20%7B`、`MainActivity.kt:2533#expect=private%20fun%20keepScreenOn(enable%3A%20Boolean)%20%7B`、`MainActivity.kt:2345#expect=private%20fun%20pushSystemDark(view%3A%20android.webkit.WebView)%20%7B` 的私有副本。
- [K02] 1. 启动日志在组装行时处理敏感字段。启动诊断见 `LogCollector.kt:557#expect=return%20EngineAuth.redact(`，失败详情见 `LogCollector.kt:688#expect=sb.append(%22%20detail%3D%22).append(EngineAuth.redact(detail).replace(%27%5Cn%27%2C%20%27%20%27).replace(%27%5Cr%27%2C%20%27%20`，堆栈见 `LogCollector.kt:679#expect=EngineAuth.redact(stack).replace(%27%5Cn%27%2C%20%27%7C%27).replace(%27%5Cr%27%2C%20%27%7C%27).take(BOOT_FAIL_STACK_MAX_CHARS)%2C`。
- [K02] 2. 并发启动由 `EngineManager.kt:1632#expect=return%20runSingleEngineLaunch(transactionStateLock%2C%20STARTING%2C%20snapshotRefreshing)%20%7B` 互斥。端口冲突或停止失败时必须先确认旧进程已退出，不能仅凭冷却窗允许下一次拉起。
- [K02] 3. `EngineManager.kt:3484#expect=internal%20fun%20bootAgeMs(now%3A%20Long%20%3D%20android.os.SystemClock.elapsedRealtime())%3A%20Long%20%7B` 按子进程实际拉起的单调时间计龄。前台还在观察当前进程时，探活继续运行且不会触发重启。切换进程后重新收集两次 DEAD 样本，折算的拍数仅用于退避。
- [K02] 4. `WatchdogV2.kt:435#expect=if%20(alive%20%26%26%20!degradedLadderTripped%20%26%26%20!pluginTreeHung(state%2C%20logSignature))%20%7B` 区分日志异常和 HTTP 超时。存活引擎持续慢响应时保留用户重启入口，健康恢复或换代会清理旧提示。
- [K02] 5. 【已确认的代码事实，误杀未证实】`killExistingEngine` 的 pkill 比注释宽：注释称「pnpm/脚本子进程不含 bin.js web 特征，不会被误杀」（:1314-1316），实际命令是 `pkill -f "bin.js"`（:1318），没有 web 约束；同 uid 下任何命令行含 `bin.js` 的进程（例如 agent 工具里跑 `node xxx/bin.js`）都会被每次启动/重启杀掉。另 `.waitFor()` 无超时，同步阻塞调用线程（含看门狗线程）。
- [K02] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说 `shellEnv()` 注入 `DSH_ADB_*`/`DSH_ADB_FULLACCESS`，源码 ```app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3257#expect=%2F%2F%200.14.0%EF%BC%9A%E5%86%85%E7%BD%AE%20adb%20%E9%80%80%E5%BD%B9%E2%80%94%E2%80%94DSH_ADB_*%20%E6%8E%88%E6%9D%83%E5%BF%AB%E7%85%A7%E4%B8%8D%E5%86%8D%E6%B3%A8%E5%85%A5%EF%BC%88%E5%BC%95%E6%93%8E%E4%BE%A7%E7%89%B9%E6%9D%83%E9%9D%A2%E6%94%B9%E7%94%B1%20Shizuku%20%E6%89%BF%E8%BD%BD%EF%BC%8C``` 注明 0.14.0 内置 adb 已退役、环境 map 里没有这两个键。
- [K02] 漂移：`docs/AGENTS/ARCHITECTURE.md:45` 说 WatchdogV2.kt 负责「boot 恢复用户同意状态」，源码该文件已无任何 Receiver（`ActivityManager`/`BroadcastReceiver`/`Intent`/`IntentFilter` 只剩零使用的 import，WatchdogV2.kt:3-8），BOOT_COMPLETED 处理在 `BootReceiver.kt:23-36`。
- [K02] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧行数表给 LogCollector.kt 记 332 行（2026-09-14 实测），现为 931 行；同表 EngineService.kt 记 201 行，现为 246 行。
- [K03] 1. 工厂刷新在写入新事务前检查历史恢复结果。发生异常后，`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:515#expect=val%20result%20%3D%20SnapshotTransaction.rollback(filesDir%2C%20stage%2C%20usrDir%2C%20homeDir%2C%20marker)` 依据回滚结果处理事务标记。只有恢复成功才清理标记，失败时保留现场并由 `applyRecovery` 上报失败条目。恢复入口见 `app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt#SnapshotTransaction@58a126f2`。旧事务的目录推断见 `app/src/main/java/com/dsharnessmobile/shell/SnapshotTransaction.kt:2448#expect=private%20fun%20collectDisplacedNames(previous%3A%20File%2C%20out%3A%20MutableSet%3CString%3E)%20%7B`。新增事务逐项记账，重复恢复不得再次删除已还原的用户数据。
- [K03] 2. 工厂快照有两次空间检查。`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:383#expect=val%20preflightStageBytes%20%3D%20estimateBundledSnapshotExtractedBytes(stage)` 先估算暂存与保留数据所需空间，预检通过后才调用 `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:1150#expect=private%20fun%20extractSnapshotTo(stage%3A%20File%2C%20onProgress%3A%20(Long%2C%20Long)%20-%3E%20Unit)%3A%20Boolean%20%7B`。交换前按当次预算复查。预估偏差和并发写入仍可能让实际写入遇到 `ENOSPC`。`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:1981#expect=if%20(SnapshotTransaction.spaceRefusal(error)%20!%3D%20null%20%7C%7C%20hasNoSpaceErrno(error))%20return%20REFUSAL_STORAGE_FULL` 将明确的空间拒绝和系统空间错误归为 `storage-full`，`app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:1035#expect=if%20(refusalCode%20%3D%3D%20EngineManager.REFUSAL_STORAGE_FULL)%20%7B` 显示「存储空间不足」，有可用估算时一并显示重试所需的 MiB。
- [K03] 3. 在线更新指纹错配已由共享事务与 `.online-snapshot` 身份绑定修复：freshness 同时要求当前内嵌 SHA 等于记录的 base SHA、committed fingerprint 等于 archive SHA；在线探活确认前保留 journal/source，冷启对未确认 SWAPPED 回滚。可达性仍受 S-10 限定（默认 manifest URL 为空，显式配置才进入网络路径）。新逻辑单测已增加，Gradle 与设备证据待本轮验证。
- [K03] 4. 在线更新两步 rename、无冷启journal及删除旧回退源的失败链已由共享 `SnapshotTransaction` journal/stage/previous 替换：STAGED解压中断丢弃、SWAPPING中断回滚、SWAPPED未健康确认时冷启回滚；旧 `usr-old` 不作归属证明，也不会被新路径递归删除。覆盖失败与重入负例已加，Gradle/设备证据待验证。
- [K03] 5. 已修复历史上的双倍计数（#680）。`app/src/main/java/com/dsharnessmobile/shell/SnapshotExtractor.kt:740#expect=if%20(entry.size%20%3E%20limits.maxTotalBytes%20-%20done)%20%7B` 先按剩余总量检查条目，再检查单文件上限。`app/src/main/java/com/dsharnessmobile/shell/SnapshotExtractor.kt:746#expect=done%20%2B%3D%20entry.size` 只累加一次，进度回调复用同一计数。回归见 `SnapshotExtractorTest.rejectsArchivesThatExceedTheDeclaredLimits`。
- [K04] 1. 【已修·本轮，见 §3.1】 （已证实，机制层）`jsString` 的 U+2028/U+2029「修复」编译成恒等替换：`AndroidBridge.kt:949#expect=internal%20fun%20escapeLineSeparators%28quoted%3A%20String%29%3A%20String%20%3D%20quoted` 源码是 `.replace(<裸 U+2028 字符>, "<单个反斜杠>u2028")`，第二个实参在 Kotlin 里是同一个字符（`\uXXXX` 是转义，不是六个字符）——编译产物 `app/build/tmp/kotlin-classes/debug/com/dsharnessmobile/shell/AndroidBridgeKt.class` 常量池里只有裸 U+2028/U+2029 两条字符串常量（`\x01\x00\x03 E2 80 A8`），没有 `\u2028` 转义串，两个实参去重成同一条 ⇒ 该行不做任何转义。为什么单测还是绿的（现场反证）：JVM 单测类路径显式引入了另一份实现 `org.json:json:20240303`（`app/build.gradle.kts:288#expect=testImplementation(%22org.json%3Ajson%3A20240303%22)` 注释自陈「本地单测用真实 org.json，android.jar 桩在 JVM 里抛 Stub!」）；`BrowserHostNavigationPolicyTest.kt:129-141` 在恒等替换下仍判绿（`app/build/tmp/kotlin-classes/debugUnitTest/.../BrowserHostNavigationPolicyTest.class` 的常量池含断言用 `\u20` 字面量，`app/build/test-results/testDebugUnitTest/TEST-…BrowserHostNavigationPolicyTest.xml` 现场读到 tests=9 failures=0），只可能是这份 jar 的 `quote` 自己转义了 U+2028/U+2029（其 `JSONObject.class` 内含写 `\u` 的字符串字面量，与该区间转义实现相符）。设备运行时用的是 Android 框架 `org.json`，与单测类路径不是同一实现 ⇒ 这条绿的判据测不到设备行为，是假保证。设备侧是否真需要该转义（审查 §3.1-C3 / F-3 断言 `JSONObject.quote` 不转义该区间）本轮无本机复算手段，未证实。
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
- [K05] 本条已由本次文档更新收口：`docs/AGENTS/ACCESSIBILITY-API.md` §7 不再写「多窗口窗口选择面未接」。源码现状是 `getWindowsOnAllDisplays()` + `WindowPick.order` 保留兼容判据（`app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt:190#expect=internal%20object%20WindowPick%20%7B`，回归 `app/src/test/java/com/dsharnessmobile/shell/WindowPickTest.kt`），真正的原生窗口选择仍需设备验证。
- [K05] 漂移：`docs/AGENTS/ACCESSIBILITY-API.md:101#expect=%7C%20%60MEDIA_PLAY_PAUSE%60%20%2F%20%60MENU%60%20%7C%2036%20%7C` 说 `MENU` / `MEDIA_PLAY_PAUSE` 为 API 36，源码 `app/src/main/java/com/dsharnessmobile/shell/GlobalActionCatalog.kt:33-34` 写 minSdk=31（SDK `api-versions.xml` 两个 android-36 平台均 `since="36"`，支持文档口径，影响见可疑点 2）。
- [K06] 1. ~~双引号内的命令替换不被扫描~~ **已修（issue #674），随后整体退役**：旧 `ShellOps.exec` 的 `"` 分支会整段吞掉引号区域且不递归，`decideScreenCommand` 再经 `stripQuotedText` 抹白引号，于是内层屏命令被 `ALLOW`。现行 `shExec` 不走 shell：`$`、反引号与未闭合引号在 Rust 词法层直接拒绝（`native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`）。历史形态保留取证价值，不再有生产入口。
- [K06] 2. （历史，旧链）`capture`/spool 面无生产调用方，大输出被 16 KiB 内联路径截断：旧 `ShellOps.exec` 读 `capture` 参数，而引擎侧投递从不带它。`ShellOps.kt` 已删除；现行 `shExec` 由 `NativeShizukuExecution`/`ShizukuTransport.runNativeDiagnostic` 执行，输出经 `NativeShellOutput.compact` 有界截断并显式回 `truncated`（`NativePrivilegeExecution.kt:52#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C`）。
- [K06] 3. （历史，旧链）「危险命令黑名单在壳侧复查」曾不成立：AIDL 注释声称壳侧判定，实际壳侧无黑名单。现行准入在 Rust `shell_policy.rs`：`shExec` 只放行只读查询，`termuxExec` 阻断 `mkfs`/`reboot`/`pm uninstall`/`of=/dev/` 等，`rootExec` 只做有界性检查后交独立 Root 授权（`native/phone-control-core/src/controller.rs:1269#expect=if%20matches!(operation%2C%20%22shExec%22%20%7C%20%22rootExec%22%20%7C%20%22termuxExec%22)%20%7B`）。`shRemove` 未注册，当前无删除入口。
- [K06] 4. 【旧链路，当前不可经手机工具触达】`ensureBound` 15s 预算与 `shExec` 20s 执行时限叠加可越过旧引擎 25s 入队时限，属旧队列 S-6 缺口。旧队列与 `shExec` 工具注册均已删除；若恢复 privileged shell 工具，必须先给出总预算小于工具超时的证据，并按 `noReplay` 语义处理假失败。
- [K06] 5. `MainActivity` 两处直连 `ShizukuTransport.runShell`，绕开 `ShellOps.scopeDenied` 这个执行点（未证实有实害）。`unlockLegacyStorageApi29`（`app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#unlockLegacyStorageApi29@57c87be8)%20%7B`）与 `unlockRestrictedSettingsViaShizuku`（`app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#unlockRestrictedSettingsViaShizuku@02acb44e)%3A%20String%20%7B`）的命令是固定 argv、不含屏幕命令词，故当前不构成真实屏绕过；但「所有特权命令都过执行点复查」这条不变量在此不成立，后续若有人把模型可控串接进来即失守。
- [K06] 漂移（历史）：旧 BRIDGE-API 副本称 ShizukuTransport/ShizukuUserService 是固定 argv、16KB 输出上限且引擎拿不到任意 shell 面（AIDL v1），源码早已是 `PROTOCOL_VERSION = 6`（execCapture 落盘面），`ShellOps` 又向引擎暴露过任意 `sh -c`。现行 `shExec` 由 Rust 只读词法限制，`sh -c` 不可达（`app/src/main/java/com/dsharnessmobile/shell/ShizukuUserService.kt:32#expect=const%20val%20PROTOCOL_VERSION%20%3D%206`）。
- [K06] 漂移（注释）：`app/src/main/aidl/com/dsharnessmobile/shell/ShizukuUserService.aidl:31` 说「危险命令黑名单仍在壳侧判定」，源码壳侧无任何黑名单（`app/src/main` 下 grep `黑名单|dangerous|危险命令` 零命中），黑名单只在 `plugins/dsh-android-bridge/src/index.ts`。
- [K06] ~~漂移（注释）~~ **已修**：`app/src/main/res/xml/file_paths.xml:2#expect=%3C!--%20FileProvider` 原注释曾称「与 MainActivity.OPEN_READER_ROOTS 同步」，已随双层护栏扩展改写并对齐至 `app/src/main/java/com/dsharnessmobile/shell/ChooserAllowlist.kt` 与 `app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:1007#expect=val%20file%20%3D%20java.io.File(path)` 的 `isReaderAllowed` / `PathOpen.chooserUri`。
- [K06] 漂移（提示文案）：`app/src/main/java/com/dsharnessmobile/shell/ShizukuProbe.kt:71` 说「本应用清单尚未声明 rikka.shizuku.ShizukuProvider，属已知未落地项」，`app/src/main/AndroidManifest.xml（ShizukuProvider）#expect=android%3Aname%3D%22rikka.shizuku.ShizukuProvider%22` 已声明该 provider（`android:authorities="${applicationId}.shizuku"` 在 `:208`）。
- [K06] 补充：旧镜像抽查的 `screen-scope.ts`、`shell-ops.ts`、`control-queue.ts` 与 `test/screen-scope.test.mjs` 已随旧控制链删除，不再有逐字节镜像面。当前 bridge 的镜像面是 `index.ts`、`native-shared-bridge.ts`、`shared-notifications.ts`、`notify-projection.ts`、`route-auth.ts` 与 `native-client.ts`；壳侧 `ShellOps` 与其屏幕范围 fixture（`app/src/test/resources/screen-scope/`、`scripts/gen-screen-scope-fixture.mjs`）也已一并删除；现行命令准入由 Rust `shell_policy.rs` 自带的单测覆盖。
- [K07] 历史 F-10/V-R0：当前 `displayIdForAlias` 与 `aliasForDisplayId` 会调用 `touch`；`VdisplayController.kt:140#expect=fun%20reclaimIdle(context%3A%20Context)%3A%20List%3CString%3E%20%3D%20synchronized(lock)%20%7B` 按最近使用时间回收。原生能力轮询不续租，原生无障碍操作仅在同一分配的成功回执后刷新；按 10 分钟阈值回收。
- [K07] 2. 未证实（有触发条件，与 S-8 同族）：`touch()` 与 `status()` 都在 `synchronized(lock)` 之外读 `records`，而 `records` 有跨线程写者（计划执行的 `create/destroy`、主线程 reaper 的 `reclaimIdle`）。旧队列删除后写者只剩这两类；F-10 的修法（在 status/select/input/screens 里刷新）一落地，主线程就会在遍历中撞上执行线程的 `records.remove` → ConcurrentModificationException 打穿主线程。修 F-10 时必须同时把刷新点收进锁内。
- [K07] 历史 V-R5：Shizuku 绑定前的快速检查不能保证并发安全；当前 `create()` 在分配资源的同一锁内复查注册表，有屏则直接复用。
- [K07] 4. 已确证（V-R7）：`attachViewerSurface` 用 `runCatching { record.display.setSurface(surface) }` 吞掉失败（`:495`），但 `record.viewerId/viewerSurface` 已被占用（`:492-493`）且 `status()` 因 `state=active` 回 `ok:true` → 宿主 `attached=true`，黑屏且重开修不好；同处 `viewerBounds`（`:116`、`:520-523`）无上限、`VdisplayHost.destroy()` 也不注销，Activity 每次重建留一条永不回收的 JSON，并被 2s 轮询的 `status()` 整个序列化。
- [K07] 5. 已确证（S-8）：`VdisplayHost.onMain`（`:207-213`）没有 catch —（a）`block` 在主线程抛异常时（`releaseViewerSurface → status → kickBind/Shizuku 往返`）经 `main.post` 成为主线程未捕获异常 = 进程闪退；（b）2s `latch.await` 超时只回 `main-thread-timeout`，不报是哪个 block。`BrowserHost.kt` 是同一份实现的第二份（S-8 要求两份同改）。
- [K07] 6. 【旧执行点已删除，历史取证】旧 `DeviceControlService.handle` 与 `ControlCarrier` 曾把 `vdInput` 交给 `VdisplayOps`，而当时的 bridge/a11y 内容 op 集合不覆盖 `vdInput`，`VdisplayController.input` 也直接调 Shizuku `input -d`、未读 `ScreenScopePrefs`，因此 `real-only` 可真实注入虚拟屏。当前这三个入口都已删除：vd 计划只经 `NativeVdisplayExecution` 绑别名与 generation，再调 `VdisplayController.executeAuthorized`，范围在固定 argv 执行前复查，错误码固定 `screen-out-of-scope`。旧缺口不再存在于现状代码；新链仍需设备验证。
- [K08] 1. 【已确认，S-8 / R1】`workspaces` 与 `currentWorkspace` 跨线程。控制队列线程在 `workspaceFor` 里写 map（:187-192，由 :506 `switchTo(workspaceFor(session))` 每次 op 触发），主线程在 `applyVisibility`（:821）与看门狗（:871）里遍历同一张 `LinkedHashMap`；`currentWorkspace`（:184）无 `@Volatile`，而 `onMain`（:1661-1673）只有 `finally` 没有 `catch`。复现：模型连开新会话页面 + 用户侧栏展开（300ms 一拍 `setStageBounds` → `applyVisibility`）。一次 CME 即 uncaught on main Looper = 进程闪退，且 `workspaces` 可能停在半写状态。
- [K08] 同族【已确认，R2 / H-1】：`workspaces` 无上限、无 LRU/TTL，全仓无 `onTrimMemory`（grep 零命中），`MAX_TABS=8` 只是每工作台上限，也没有「会话被删除 → `dropWorkspace`」的可信信号。每个新 session 开页即多一个 WebView，驻留到 Activity 销毁。
- [K08] 2. 【已确认，S-7 / R3 / R6 / F-6】浏览器 op 在控制队列线程上忙等：`awaitNavigation`（:1101-1107）用 `Thread.sleep(40)` 自旋，冷启动预算 10s（:1087）；而内置错误页的 `onPageStarted` 被守卫 `return`（:670）不推进代次 → DNS 立即失败时必然等满预算再 `return ok:true`（:1088）。影响：一次 `browser_open` 最坏占住整条设备控制队列 10s（a11y / vd / `sh*` 全排队），回执仍是成功（`reason` 只有 `status()` 带出）。
- [K08] 3. 【**删除点已补：issue #672**；以下为原始取证】截图生命周期与回执：`shotOp` 写 `filesDir/home/tmp/dsh-tmp/browser-shot-<ts>.png`（:1565），全仓 grep `browser-shot` 只命中这一处写入点、无任何删除点，而 :1590 的 note 与工具层文案都称「读完即删」；`health` 是字面量 `"ok"`（:1589，契约声明 `ok|suspect`）；失败分支 `lastError.ifBlank { "shot-failed" }`（:1581）会把上一次遗留的 `lastError`（如 `load-error:-2`）当成截图失败原因。影响：长任务磁盘累积（全页 ARGB_8888 PNG 100%）+ 失败原因误导。**现修法**：新增 `ShotCachePolicy`（`app/src/main/java/com/dsharnessmobile/shell/ShotCachePolicy.kt`），`shotDir()`（`BrowserHost.kt#shotDir@9dfac68c`）每次取落点前按「1 小时 TTL → 数量上限 32 → 总量上限 128 MiB」清理历史 PNG，只认 `browser-shot-*.png`；壳侧 note 与工具层 description 同步改成与实现一致（不再写「读完即删」）。`DeviceControlService.pruneShots` 只管 `shot-` 前缀（screencap），与本策略互不覆盖。
- [K08] 4. 【已确认，H-7 / F-1 / F-4 / F-8】回执与能力不实四处：① `caps()` 的 `rendererProcesses:0`、`cdpEnabled:false`、`browserWebViewAvailable:true`、`androidxWebkitCompiled:true`、`densityOverrideSupported:false`（:1015-1017）与 `status().available:true`（:912）全是常量，被 P03 的 `facts.ts/tier.ts` 当设备事实消费；② `applyDocumentStartScript` 在能力门不过时静默 `return`（:1196），而 `viewportOp`/`setViewport` 成功体只有 `ok/route/width/height`（:1117、:1131），不报 `scriptApplied/degraded`（隔壁 `identityResult`:1182-1189 是如实上报的）→ 视口没生效也回 ok；③ 视口区间两侧不同源：面板 240..4096（dsh-client-ui-responsive/src/client/mobile/native-browser-adapter.ts#NativeBrowserSession@03d9aba6、browser-tab.tsx:54）vs 壳侧 240..3840（:482、:1122、:1159），面板校验通过、壳侧拒、面板不渲染错误 → 用户看到「什么都没发生」；④ 隔离 WebView 无 `onReceivedHttpError`、无 `setDownloadListener`（grep 只命中可信 WebView：`MainActivity.kt:1720#expect=override%20fun%20onReceivedHttpError(view%3A%20WebView%2C%20request%3A%20WebResourceRequest%2C%20errorResponse%3A%20WebResourceResponse)%20%7B`、`MainActivity.kt:1871#expect=webView.setDownloadListener%20%7B%20url,%20_userAgent,%20contentDisposition,%20_mimeType,%20_contentLength%20-%3E`），404/403/500 与「点了 PDF」在 `loadState` 上仍报 `loaded`、在工具回执上仍是 `ok:true, changed:false`。
- [K08] 5. 【已确认，S-3 / F-9】「隔离」只是无桥，不是存储隔离：`app/src/main/java` 全域无 `setDataDirectorySuffix` / `removeAllCookies` / `WebStorage.deleteAllData`，也无 `browserClearData` 一类清理 op（grep 零命中），而引擎鉴权 cookie 注入的是进程级 `CookieManager`（`app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#notifyRouteFailed@d49b9a37`）。影响：隔离 WebView 与引擎会话共用 cookie/存储池，AI 访问过的站点 cookie/localStorage 持久驻留且用户无撤销入口；请求级过滤一旦出现缺口，被解析到回环同源的请求会带引擎 cookie。
- [K08] 未证实：请求级过滤把 `ws`/`wss` 也纳入 scheme 判定（BrowserHostNavigationPolicy.kt:87），似假定 WebSocket 握手会进 `shouldInterceptRequest`；Android 是否真把 WS 升级交进该回调，本轮未在设备上确认。若否，页面可用 `ws://127.0.0.1:3080/` 绕过 403 面（验证法：加载公网页后 `new WebSocket("ws://127.0.0.1:3080/")`，看 `blockedRequests` 是否 +1、logcat 是否出 `dsh-browser`）。
- [K08] 浏览器导航、叠层和 Profile 策略的分工见 `docs/AGENTS/ARCHITECTURE.md:26#expect=%7C%20BrowserHost.kt%20%2F%20BrowserHostNavigationPolicy.kt`。职责按会话和标签页核对，已移除容易过期的文件行数说明。
- [K08] 漂移：`dsh-client-ui-responsive/src/client/mobile/`native-browser-presentation.ts:21#expect=%2A%20Android%20%E5%8E%9F%E7%94%9F%E8%A7%86%E5%9B%BE%E5%9C%A8%20DOM%20%E4%B9%8B%E9%97%A8`` 中的注释说明浮层遮挡。源码 `BrowserHost.kt:1640#expect=*%20%E5%8E%9F%E5%85%88%E8%BF%98%E6%9C%89%E4%B8%80%E6%9D%A1%20foreignViewer` 明写 foreignViewer 判定已随按会话隔离删除。
- [K09] 1. `activeSessionId` 的 id 域混用（已确认代码事实，影响未在设备复现）：`OverlayService.kt:480-481#expect=%2A%20%E6%A8%AA%E5%B1%8F%E5%BC%80%E7%9A%84%20400dp%20%E9%9D%A2%E6%9D%BF%E8%BD%AC%E5%88%B0%E7%AB%96%E5%B1%8F%E5%88%99%E7%9B%B4%E6%8E%A5%E8%B6%85%E5%87%BA%E5%8F%AF%E7%94%A8%E5%AE%BD%EF%BC%88%60displayMetrics.widthPixels%20-%20%E7%90%83%20-%20%E8%BE%B9%E8%B7%9D%60%EF%BC%89%E3%80%82` 把 `api-session/status` 的 agentId 写进 `activeSessionId`，而 `OverlayPanel.kt:1073-1076` 的 A-R5 口径明说「agent id 不得当 session id」，且清理只发生在 `userPinnedSession` 为真时（`:1062-1064`）。该值随后被三处消费——`session/prompt` 的 sessionId（`OverlayService.kt:628#expect=rp.x%20%3D%20spot%5B0%5D`）、pending 匹配（`OverlayPanel.kt:177-181`）、完成位比对门（`OverlayReport.kt:373-372`）。两者不同域时症状为发送落到不存在/别的会话、待答卡不显示、完成文案永不出现。源码自述该映射未确证（`OverlayService.kt:509-510#expect=gravity%20%3D%20Gravity.TOP%20or%20Gravity.START`）。
- [K09] 2. 面板窗创建失败由 `addOverlayWindow` 记录 `dsh-overlay` 日志。失败时 `showPanel` 回滚展开状态并清空窗口参数（`OverlayService.kt:519#expect=if%20%28%21addOverlayWindow%28unit%2C%20pp%29%29%20%7B`）。
- [K09] 3. 自动收起守卫覆盖不到待答卡草稿（已确认）：守卫是 `!panel.hasDraft()`（`OverlayService.kt:516#expect=unit.visibility%20%3D%20View.VISIBLE`），而 `hasDraft`（`OverlayPanel.kt:960`）只看输入行 `inputBox`；提问卡的「输入你的答案」存在 `qCustom` 与卡片 EditText（`OverlayPanel.kt:71`、`:734-744`）。轮次结束时先 `dropPendingFor`（`OverlayService.kt:506#expect=WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL%2C` 使 `pendingKind` 变空）再过 900ms 自动收起（`:509-515`）。触发：展开面板 → 提问卡输入到一半 → 不提交 → 引擎轮次结束或 `turn_end` 清理（`OverlayLiveFeed.kt:202#expect=%2F%2F%20%20%20%E9%83%BD%E7%BC%BA%20%20%20%20%20%20%E2%86%92%20%E4%B8%8D%E7%BD%AE%E4%BD%8D%EF%BC%8C%E4%BA%A4%E7%BB%99%E6%9D%83%E5%A8%81%E4%BF%A1%E5%8F%B7%20api-session%2Fstatus%20%E7%9A%84%E9%BB%98%E8%AE%A4%E6%96%87%E6%A1%88%E3%80%82`）→ 答案与卡片一起消失且无提示。
- [K09] 4. 自动收起分支里的 `flashStatus("已完成")` 是死调用（已确认，坑 148 已登记）：`OverlayService.kt:519-520#expect=if%20%28%21addOverlayWindow%28unit%2C%20pp%29%29%20%7B` 先 `hidePanel()`（`:327` 同步置 `expanded=false`）再 `flashStatus`（`:686` 有 `if (expanded)` 守卫）→ 永不显示；真正可见的是 `:516-518` 的 else 分支。影响：无用户可见后果（完成位已接管提示），但会误导维护者以为此处有反馈。
- [K09] 5. `frameConsumer` 避让帧恒为 0px 的死通道（已确认）：`OverlayService.kt:744-752#expect=val%20entry%20%3D%20tables.optJSONObject%28key%29%20%3F%3A%20continue` 把 `lastRight`/`lastBottom` 恒置 0，`replayFrame`（`:748-752`）重放同样 0px；`emitFrame` 在拖动松手、开合面板、onDestroy 都向 WebView 注入一次 JS（消费方 `MainActivity.kt:1145#expect=OverlayService.frameConsumer%20%3D%20%7B%20js%20-%3E`）。影响：0.13.2 起不再挤开页面属预期，但排查「WebView 被挤开一条缝」类旧症状会误入此路，且每次拖动松手多一次跨进程 `evaluateJavascript`。
- [K09] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:27-34` 说 OverlayService.kt 772 / OverlayHalo.kt 164 / OverlayPanel.kt 1217 / OverlayReport.kt 325 行，源码实测 `OverlayService.kt` 785 / `OverlayHalo.kt` 168 / `OverlayPanel.kt` 1222 / `OverlayReport.kt` 384（差 59 行正是块H 的 CompletionNotice 段）；**0.14.9-preview 块J 已把该表刷新到 923 / 224 / 1527 / 72 并新增 `OverlayRecall.kt` 198 行**（OverlayReport 行未动，仍按上面的实测口径）——表侧漂移随之失效，本条保留作为块H 的证据。
- [K09] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:29` 与 `dsh-mobile-apk/docs/AGENTS/modules.md`（该表已改写，:74 不再指 OverlayService.kt；此处为历史坐标） 说「应答 POST /api/respond 全信封，approval value={sessionId,approvalId,outcome}；question 取消发 ok:false error cancelled」，源码 `OverlayPanel.kt:831` 是 POST /api/$events/result、payload={args:{clientId,eventId,outcome}}，审批取值 allowed-once/rejected（`OverlayPanel.kt:614-617`）、提问跳过是 kind=rejected 加 error{name:UserQuestionError,code:cancelled}（`OverlayPanel.kt:917-923`）；同族过期注释仍在源码里：`OverlayPanel.kt:25#expect=class%20OverlayPanel%28private%20val%20svc`、`OverlayPanel.kt:487`、`OverlayLiveFeed.kt:205#expect=%2F%2F%200.13.8%20G1-2%EF%BC%88%E7%BC%BA%E9%99%B7%20B-2%EF%BC%89%EF%BC%9Aturn_end%20%E5%90%8C%E6%97%B6%E6%B8%85%E7%90%86%E8%AF%A5%E4%BC%9A%E8%AF%9D%E7%9A%84%E5%BE%85%E7%AD%94%2F%E5%BE%85%E5%AE%A1%E6%89%B9`
- [K09] 漂移：`dsh-mobile/docs/0.14.1-preview-OVERLAY-COMPLETION-CARD.md` 的 1.1 表说 OverlayService.kt 673 / OverlayPanel.kt 1046 / OverlayLiveFeed.kt 172 / OverlayHalo.kt 91 / OverlayTheme.kt 33 行，源码实测 785 / 1222 / 196 / 168 / 38；该详档被源码注释当准绳引用（`OverlayService.kt:108#expect=internal%20var%20pendingKind%20%3D%20%22%22%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%2F%2F%20%E5%BE%85%E7%94%A8%E6%88%B7%E5%A4%84%E7%90%86%E6%80%81%EF%BC%9Aquestion%20%2F%20approval%20%2F%20%E7%A9%BA%EF%BC%88updateBallOnly%20%E6%B4%BE%E7%94%9F%EF%BC%89`、`OverlayReport.kt:252`）
- [K09] 漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 说 flashStatus 在 `OverlayService.kt:676#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D`，源码该函数在 `OverlayService.kt:690#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E5%87%BA%E5%B1%8F%E6%B6%88%E5%A4%B1%E3%80%8D%EF%BC%9B%E5%9B%9B%E5%90%91%EF%BC%8C%E5%90%AB%E4%B8%8A%E4%B8%8B%E7%95%8C%EF%BC%89%E3%80%82`
- [K10] 1. 决策链与动作链的记账只走 `LogCollector`（`NotifyDecisionQueue.kt:314#expect=LogCollector.log(TAG%2C%20%22decision%20enqueue%20failed%3A%20%22%20%2B%20t.javaClass.simpleName`、`NotifyActionReceiver.kt:93#expect=LogCollector.log(NotifyDecisionQueue.TAG%2C%20%22notify%20action%20ignored%20(no%20eventId)%3A%20%22%20%2B%20action)`），而 `LogCollector.log` 在采集器未开时直接 return（`LogCollector.kt:1000#expect=fun%20log(tag%3A%20String%2C%20message%3A%20String)%20%7B`，闸门 `MainActivity.kt:2828#expect=context.getSharedPreferences(PREFS,%20Context.MODE_PRIVATE).getBoolean(KEY_DEV_LOG,%20false)` 缺键即 false）⇒ 默认设备上「点了动作 → 是否落盘 → 是否投递成功」普通日志不可见，待投递状态仍可从决策文件核对，`files/notify-responder.log` 里没有任何 decision 行（只有 `NotifyBridge` 的 waterfall/ready/cancel 行）。这与已修的 J-2（`NotificationContractTest.kt:206#expect=val%20ts%20%3D%20uiSource(%22src%2Fclient%2Fandroid-bridge.ts%22)` 要求投递结果改走 `NotifyProbe`）是同一族缺陷，只是当时只修了 `NotifyStore`。影响：用户报「批准没生效」时无法从设备取证。
- [K10] 2. 历史 N-8/H-17：前台延后队列原本只在内存。fx2 改为 `notify.deferred.v1` 私有 preferences 日志，`NotifyStore.start` 恢复；同步提交失败不推进来源偏移，补投结算失败保留原条目。既有八条容量、五分钟 TTL 和会话覆盖保持。JVM 自检通过，进程回收、通知撤销与磁盘失败的设备验收仍待第三阶段；系统通知与日志不具备原子事务。
- [K10] 3. `PostStatus.STALE` 分支（`NotifyDecisionQueue.kt:542#expect=NotifyBridge.PostStatus.STALE%20-%3E%20%7B`，404/410 才触发）在本版本不可达：设备实测网关对未知 eventId 返回 200 no-op（`coord:docs/0.14.0-preview-ACCEPTANCE-LEDGER.md:177` 的 NT-17 注、`coord:docs/NEXT-ITERATION-PLAN-2026-09-12.md:1440` NT-17B）⇒ 旧事件会被判 `OK`、标记 `submitted` 并本地撤通知（`NotifyDecisionQueue.kt:535#expect=LogCollector.log(TAG%2C%20%22decision%20delivered%3A%20%22%20%2B%20d.requestId)`），用户以为答复已提交而引擎从未收到，「该请求已失效」文案永不出现。已登记为未决项，未证实有壳侧可行替代信号（评审建议查 cancel 帧）。
- [K10] 4. FIX-2 的可见反馈面是 `OverlayService.flashStatus`，而它要求面板展开且只闪现 2.5s（`OverlayService.kt:1148#expect=internal%20fun%20flashStatus%28msg%3A%20String%29%20%7B` 的 `if (expanded)` 守卫，坑 148 已记该可见性条件）⇒ 「通知已延后」「通知未授权」这类提示在面板收起（最需要提示的前台场景）时依然不可见，`ShellListener`（`NotifyCenter.kt:156-167#expect=%2F**%20%E6%B8%A0%E9%81%93%E8%AF%B4%E6%98%8E%EF%BC%88%E8%B7%9F%E9%9A%8F%E8%AF%AD%E8%A8%80%EF%BC%89%E3%80%82%20*%2F`）只解决了「零实现」，没解决「不可见」。影响：开启抑制后用户仍可能观察到「什么都没发生」。
- [K10] 5. 渠道降级结果被空串固化：`resolveChannel` 把 `chosen = null` 写成 `channel.<category> = ""`（`NotifyCenter.kt:416-408#expect=if%20(index%20%3D%3D%200)%20%22create%22%20else%20%22migrated%22%2C`），`channelFor` 命中已初始化标记后直接 `stored.ifEmpty { null }` 返回、不再复查 `getNotificationChannel`（`:361-371`）；`selectedCache` 同进程内同样固化。用户按自检页文案去系统设置把 importance 调回高优后，应用仍永久判「已降级为静默」并只发静默条目（`:443-463` 文案继续报降级）——除非清数据或换新候选 ID。源码级可判，本轮无设备复现。
- [K10] 漂移：
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md:70` 说 `NotifyCenter.kt` 834 行，源码（`wc -l`）是 1051 行。
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md:71` 说 `NotifyStore.kt` 287 行，源码是 537 行。
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md` 模块表缺 `NotifySuppressQueue.kt`（0.14.1 新增，只在 `docs/AGENTS/modules.md:38#expect=%7C%20**SnapshotUserData.kt**%20%7C%20%E7%94%A8%E6%88%B7%E9%85%8D%E7%BD%AE%E4%BF%9D%E7%95%99%E3%80%81legacy%20backup%20%E4%B8%8E%E6%B4%BB%E5%8A%A8%E9%85%8D%E7%BD%AE%E4%BC%A0%E8%BE%93%20%7C%20%60prepareStagedSnapshot%60%20%E4%BF%9D%E7%95%99%20%60settings.yaml.imported%60%20%E5%B9%B6%E6%8A%91%E5%88%B6%E5%B7%A5%E5%8E%82%20reseed%EF%BC%9B%60configurationDocument%60%20%E9%80%89%E6%8B%A9%E7%9C%9F%E5%AE%9E%20web%20profile%20patch%EF%BC%9B%60exportConfiguration%2FimportConfiguration%60%20%E5%8E%9F%E5%AD%90%E6%9B%BF%E6%8D%A2%2F%E5%AF%BC%E5%85%A5%E5%A4%87%E4%BB%BD%EF%BC%8C%E6%97%A7%E5%85%B1%E4%BA%AB%20YAML%20%E4%B8%8D%E8%A6%86%E7%9B%96%E5%B7%B2%E8%BF%81%E7%A7%BB%20patch%EF%BC%9B%60retireReseededFactorySettings%60%20%E4%BB%85%E9%9A%94%E7%A6%BB%E5%B7%B2%E7%9F%A5%E7%A9%BA%E5%B7%A5%E5%8E%82%E6%A8%A1%E6%9D%BF%E3%80%82legacy%20backup%20%E4%B8%8D%E5%A4%8D%E6%B4%BB%E5%B7%B2%E8%BF%81%E7%A7%BB%20YAML%E3%80%82%20%7C` 有条目）。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/OverlayReport.kt:233-234` 注释说与 `notify-projection.ts` 的 `reportOutcomeLabel` 逐字同构，实际 `interrupted` 文案不同——`plugins/dsh-android-bridge/src/notify-projection.ts:68` 是「被中断（进程重启）」，`OverlayReport.kt:244` 与 `NotifyCenter.kt:1065#expect=manager.notify(` 是「被中断」。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 注释指向 `OverlayService.kt:676#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D` 的 `flashStatus`，实际在 `OverlayService.kt:690#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E5%87%BA%E5%B1%8F%E6%B6%88%E5%A4%B1%E3%80%8D%EF%BC%9B%E5%9B%9B%E5%90%91%EF%BC%8C%E5%90%AB%E4%B8%8A%E4%B8%8B%E7%95%8C%EF%BC%89%E3%80%82`。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt:1181#expect=%2A%20%E5%8F%82%E7%85%A7%20NotifyCenter.kt%3A605-606%20%E7%9A%84%E6%97%A2%E6%9C%89%E5%85%88%E4%BE%8B%EF%BC%9A%60Intent%28app%2C%20MainActivity%3A%3Aclass.java%29%60%20%2B` 注释说先例在 `NotifyCenter.kt:627-617#expect=const%20val%20UNDETECTABLE%20%3D%20%22%E6%97%A0%E6%B3%95%E6%A3%80%E6%B5%8B%22`，实际 `Intent(app, MainActivity::class.java)` 在 `NotifyCenter.kt:844#expect=*%20%E5%85%AD%E7%B1%BB%E4%BA%8B%E4%BB%B6%E6%8A%95%E9%80%92%E5%85%A5%E5%8F%A3%EF%BC%88NotifyStore%20%2F%20NotifyBridge%20%E7%9A%84%E5%94%AF%E4%B8%80%E5%87%BA%E5%8F%A3%EF%BC%89%E3%80%82`（605-606 是 `deferredKey` 的注释）。
- [K10] 漂移：`plugins/dsh-android-bridge/src/index.ts（旧 tools 段）` 注释说「壳侧 FileObserver 按偏移消费后截断/轮转」，实际壳侧只读不截断不轮转（`NotifyStore.kt:18-20` 明写「引擎超过 512KB 时轮转 .1」，轮转方是引擎）。
- [K10] 漂移：`docs/0.14.1-preview-NOTIFY-REALTIME-AND-STATE-SYNC.md` §0/§1.2 仍用旧行号（`:377` 抑制判定、`:114` 默认值、`:88-97` Listener、`:307-311` Result），当前源码对应 `NotifyCenter.kt:646#expect=val%20selected%20%3D%20channelFor(app%2C%20face)`、`:49` / `:191`、`:111-120`、`:500-514`。
- [K11] 1. 曾确认（**现已收口**，2026-10-31 复核）：判据的产出者与消费者曾分属两条链。历史上唯一产出结果的执行点是 CI（`pr-gate.yml` 跑 gradle），而数量门禁只在打包/发布链里且带 `--allow-missing`（`scripts/build-apk.mjs:308#expect=%2F%2F%20**%E6%9C%AC%E8%BD%AE%E5%8E%BB%E6%8E%89%20--allow-missing**%EF%BC%9A%E5%AE%83%E8%AE%A9%E3%80%8C%E7%BB%93%E6%9E%9C%E7%9B%AE%E5%BD%95%E4%B8%8D%E5%AD%98%E5%9C%A8%E3%80%8D%E5%8F%98%E6%88%90%20SKIP%E2%87%92%E7%BB%BF%EF%BC%8C%E6%AD%A3%E6%98%AF%20G.0%20%E2%91%A4%20%E9%82%A3%E6%9D%A1`、`scripts/build-apk-013.ps1:244#expect=node%20(Join-Path%20%24Root%20%22scripts%5Ccheck-kotlin-test-count.mjs%22)%202%3E%261`），两条链当时都只跑 `:app:assembleDebug`，从不跑 `:app:testDebugUnitTest`。影响：CI 里删掉一个测试类（gradle exit 仍 0）全绿，本地链则只能读到上一次手动跑留下的 XML——改了测试源码就判陈旧。**现行事实（issue #677 / #1038 已修，勿按上段复述）**：本地链先跑 `:app:testDebugUnitTest` 再判（`scripts/build-apk-013.ps1:237#expect=%26%20%24gradlew%20%22%3Aapp%3AtestDebugUnitTest%22%20--no-daemon%20--console%3Dplain`，其后 `:238` 调数量门禁），云端链同口径且已去掉 `--allow-missing`；两条链的**出包变体**改由 `build-apk-engine.mjs` 单点派生（issue #1118 起缺省 `release`，见下方「APK 终端组装共用段」），本地链不再自己拼 `assembleDebug`。CI 侧同样先跑 gradle 再跑同一门禁（`.github/workflows/pr-gate.yml:89#expect=.%2Fgradlew%20%3Aapp%3AtestDebugUnitTest%20--no-daemon%20--stacktrace%20--rerun-tasks`、`:316#expect=run%3A%20node%20scripts%2Fcheck-kotlin-test-count.mjs`）。即「产出 + 判据」现在同链具备。
- [K11] 2. 已确认：`app/build.gradle.kts:181#expect=unitTests.isReturnDefaultValues%20%3D%20true` 的 `unitTests.isReturnDefaultValues = true` 把 android.* 打桩成 0/null/false。本目录已有两条针对性反桩判据（`app/src/test/java/com/dsharnessmobile/shell/CallSiteContractTest.kt:364#expect=assertFalse(%22I-A3%EF%BC%9A%E4%B8%8D%E5%BE%97%E4%BD%BF%E7%94%A8%20Color.argb` 禁 `Color.argb`、`app/src/test/java/com/dsharnessmobile/shell/OverlayHaloInvariantTest.kt:92` 要求四态色互不相同），说明风险真实；将来任何新增的 android.graphics/Log 断言会静默恒真。已确认配置在场；未证实本目录还存在其它被桩恒真的断言（49 文件逐个读过，除 `app/src/test/java/com/dsharnessmobile/shell/NotifyCenterChannelTest.kt:33` 的常量同义反复外未发现）。
- [K11] 3. 已确认：`app/src/test/java/com/dsharnessmobile/shell/SnapshotUserDataTest.kt:129#expect=assumeTrue%28%22The%20host%20must%20permit%20symbolic-link%20creation%20for%20this%20regression%20test%22%2C%20false%29` 在宿主不允许建符号链接时 `assumeTrue(..., false)` → 整例被 JUnit 假设失败跳过；而 `scripts/check-kotlin-test-count.mjs:143-147` 只对 failures/errors 判红，不判 skipped，基线仍按 5 例计。现场件：`app/build/test-results/testDebugUnitTest/` 下该类的 XML `skipped="1"`，即当前 456 例里实际执行 455 例（总数与基线比对完全一致，这个 skip 不会被任何判据点出来）。
- [K11] 4. 已确认（自述）：`app/src/test/java/com/dsharnessmobile/shell/SnapshotTransactionTest.kt:426#expect=fun%20rollbackPutsTheDisplacedCopyBackEvenWhenLiveCouldNotBeCleared()%20%7B` 的回滚兜底用例自认「删掉兜底本用例仍然全绿」——「live 删不净仍能放回」这一分支在 JVM 上不可能被触发，判据没有牙，真证据只在设备（16384 覆盖安装实测）。影响：这条 P0 恢复路径的单测给不出保护，回归只能靠设备门禁。
- [K11] 5. 已确认（自述）：`app/src/test/java/com/dsharnessmobile/shell/WatchdogMarkerConsumeTest.kt:45-61` 的 `consumeAll` 与 `app/src/test/java/com/dsharnessmobile/shell/BootPageConsoleRouteTest.kt:114-122` 的 `extractRuntimeForTest` 都是在测试里复刻生产算法，断言跑的是复刻件；守真实实现的只有同文件里的源码文本断言（`app/src/test/java/com/dsharnessmobile/shell/WatchdogMarkerConsumeTest.kt:159`）。生产循环改了而文本形态未变 → 复刻件照样全绿。
- [K11] | 测试文件 | 被测块（K01..K10 或写「横切」） | 守什么不变量（≤25 字） | 关键断言坐标 | 假绿风险（无 / 具体原因） |
- [K11] |---|---|---|---|---|
- [K11] | app/src/test/java/com/dsharnessmobile/shell/AcceptRoutingTest.kt | 横切 | 仅纯图片 accept 进相册，其余退 SAF | app/src/test/java/com/dsharnessmobile/shell/AcceptRoutingTest.kt:24,app/src/test/java/com/dsharnessmobile/shell/AcceptRoutingTest.kt:45 | 无（纯函数，混合/空/扩展名/大小写反例齐备） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/AdbLiveProbeTest.kt | 横切 | TTL 内复用、过期重探、失败不遮盖 | app/src/test/java/com/dsharnessmobile/shell/AdbLiveProbeTest.kt:18,app/src/test/java/com/dsharnessmobile/shell/AdbLiveProbeTest.kt:60 | 无（含真实 loopback ServerSocket 正反对照；时钟可注入） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/ApiLevelGuardTest.kt | 横切 | 壳侧源码不得用高于 minSdk 的平台 API | app/src/test/java/com/dsharnessmobile/shell/ApiLevelGuardTest.kt:209,app/src/test/java/com/dsharnessmobile/shell/ApiLevelGuardTest.kt:282 | 白名单式静态断言（自述）：只证明清单内 API 不出现，清单外越级 API 全漏；扫描面靠「>5000 行 + 指定文件在场」自证，门槛是硬编码数字 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/ApkArtifactCheckTest.kt | 横切 | 缓存与下载两分支产物判定一致 | app/src/test/java/com/dsharnessmobile/shell/ApkArtifactCheckTest.kt:25,app/src/test/java/com/dsharnessmobile/shell/ApkArtifactCheckTest.kt:36 | 有：`:36-40` 所谓「两分支」是同一个函数、同一组实参调用两次再断言相等，恒等恒真；真正的两分支同源由 `app/src/test/java/com/dsharnessmobile/shell/W3ShellContractTest.kt:85` 的源码文本断言守 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/BackGateTest.kt | 横切 | 页面回执、历史判定与兼容桥契约 | `app/src/test/java/com/dsharnessmobile/shell/BackGateTest.kt:11#expect=fun%20pageLayersTakePrecedenceOverAvailableHistory`,`app/src/test/java/com/dsharnessmobile/shell/BackGateTest.kt:99#expect=fun%20everyBridgeMethodIsExposedToThePage` | 低：桥方法用反射取 `setAvailable/getBackAvailable` 查注解，改签名即红；区分已消费、根级和旧版降级 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/BootFailLogTest.kt | 横切 | 失败终态必落盘、一条一行、字段不留空 | app/src/test/java/com/dsharnessmobile/shell/BootFailLogTest.kt:39,app/src/test/java/com/dsharnessmobile/shell/BootFailLogTest.kt:160 | 中：前半用 TemporaryFolder 真写真读；后半（`:160-190`）是源码文本在场断言，「失败调用点接了 5 处」只在设备上见真章 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/BootPageConsoleRouteTest.kt | 横切 | 页面控制台前缀分流与 runtime 取值 | app/src/test/java/com/dsharnessmobile/shell/BootPageConsoleRouteTest.kt:39,app/src/test/java/com/dsharnessmobile/shell/BootPageConsoleRouteTest.kt:113 | 有：`:114` 的 `extractRuntimeForTest` 复刻生产取值算法（注释自认「同一算法两处实现会漂移」）；另 `:169` 在页面侧文件缺席时 `?: return` = 静默跳过该用例 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/BrowserHostCleartextConsistencyTest.kt | 横切 | 准入放行明文 ⇔ 平台 NSC 撑开明文 | app/src/test/java/com/dsharnessmobile/shell/BrowserHostCleartextConsistencyTest.kt:42,app/src/test/java/com/dsharnessmobile/shell/BrowserHostCleartextConsistencyTest.kt:49 | 低：真解析 NSC 本体 + 真调 `normalize`；但「非回环明文」只取两条样本地址，样本外的同向性无覆盖 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/BrowserHostNavigationPolicyTest.kt | 横切 | 回环等价写法一律拒、公网重建规范 host | app/src/test/java/com/dsharnessmobile/shell/BrowserHostNavigationPolicyTest.kt:10,app/src/test/java/com/dsharnessmobile/shell/BrowserHostNavigationPolicyTest.kt:62 | 无（纯函数，含 17 条回环等价反例与 UTF-8 往返） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/BrowserOverlayContractTest.kt | 横切 | 可见性走保鲜期、hide 清两半记忆 | app/src/test/java/com/dsharnessmobile/shell/BrowserOverlayContractTest.kt:49,app/src/test/java/com/dsharnessmobile/shell/BrowserOverlayContractTest.kt:66 | 全为源码文本断言：`memberBody` 靠「下一个同级 `fun` 的固定缩进」切函数体，缩进/声明形态一变即误切（自述踩过）；语义等价重写可漏 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/BrowserOverlayPolicyTest.kt | 横切 | 发布者过期即停画，幽灵覆盖层不复活 | app/src/test/java/com/dsharnessmobile/shell/BrowserOverlayPolicyTest.kt:27,app/src/test/java/com/dsharnessmobile/shell/BrowserOverlayPolicyTest.kt:43 | 无（纯函数，且自带 `legacyVisible` 旧实现作反向对照证明判据有判别力） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/CallSiteContractTest.kt | 横切 | 调用点与真源表达式不得回退旧形态 | app/src/test/java/com/dsharnessmobile/shell/CallSiteContractTest.kt:54,`app/src/test/java/com/dsharnessmobile/shell/CallSiteContractTest.kt:325#expect=fun%20setHaloIsTheSoleDelegateEntryPoint()` | 全为源码文本断言（含第二个类 `BootDiagnosticsContractTest`，同文件 `:638` 起）：同一形态仍有其它写法时文本在场即绿；颜色类断言专门规避了 `Color.argb` 桩（`:294-310` 逐字节钉 8 个字面量） |
- [K11] （历史，已删除）`ControlProtocolV2Test.kt` 曾逐字段比对 Kotlin 编码器与 TS 期望；两端的 `ControlProtocolV2.kt` 与 manage `protocol-v2.ts` 均已物理删除，现行回执编码在 Rust，覆盖由 `native/phone-control-core/tests/` 承担。
- [K11] | app/src/test/java/com/dsharnessmobile/shell/DiagnosticsMirrorTest.kt | 横切 | 诊断镜像有界读且 token 必打码 | app/src/test/java/com/dsharnessmobile/shell/DiagnosticsMirrorTest.kt:20,app/src/test/java/com/dsharnessmobile/shell/DiagnosticsMirrorTest.kt:43 | 无（真实文件、真实 `mirrorLogBounded`，含「缺席源不写目标」反向用例） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/EngineBootBudgetTest.kt | 横切 | 等待与剩余同源互补且非负单调 | app/src/test/java/com/dsharnessmobile/shell/EngineBootBudgetTest.kt:16,app/src/test/java/com/dsharnessmobile/shell/EngineBootBudgetTest.kt:28 | 无（纯函数按 250ms 步长扫全程） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/EngineBootInstrumentationTest.kt | 横切 | 分段字段解析、未知一律显式 -1 | app/src/test/java/com/dsharnessmobile/shell/EngineBootInstrumentationTest.kt:20,app/src/test/java/com/dsharnessmobile/shell/EngineBootInstrumentationTest.kt:45 | 中：解析器逐字依赖引擎侧探针行格式；引擎改格式后解析器返回 null，判据从「有值」静默退化成「未知」而不是判红（gotchas 143/144 同型教训） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/FactoryProfilePatchTest.kt | 横切 | 出厂语义纠正旧 disable 且幂等 | app/src/test/java/com/dsharnessmobile/shell/FactoryProfilePatchTest.kt:50,`app/src/test/java/com/dsharnessmobile/shell/FactoryProfilePatchTest.kt:295#expect=val%20result%20%3D%20FactoryProfilePatch.repairRetiredEntries(` | 低：merge/repair 是真跑真文件内容；唯 `:228` 镜像文件缺席时 `return` = 静默跳过该用例 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/FileIncomingCleanupTest.kt | 横切 | 拷贝/投递在途不得全清，元数据豁免 | app/src/test/java/com/dsharnessmobile/shell/FileIncomingCleanupTest.kt:17,app/src/test/java/com/dsharnessmobile/shell/FileIncomingCleanupTest.kt:25 | 无（纯函数；真实删除路径由源码契约在 W3ShellContractTest 守） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/FileIncomingSafetyTest.kt | 横切 | 净化名与落点归属 fail-closed | app/src/test/java/com/dsharnessmobile/shell/FileIncomingSafetyTest.kt:26,app/src/test/java/com/dsharnessmobile/shell/FileIncomingSafetyTest.kt:93 | 无（真实临时目录 + canonical 归属断言，含 `..` 逃逸反例） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/GlobalActionCatalogTest.kt | 横切 | 核心动作恒在、高版本动作双门放行 | app/src/test/java/com/dsharnessmobile/shell/GlobalActionCatalogTest.kt:25,app/src/test/java/com/dsharnessmobile/shell/GlobalActionCatalogTest.kt:50 | 无（用目录自身取 id，不与 SDK 常量脱钩） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/LogRedactionTest.kt | 横切 | 日志出口 fail-closed，短令牌同样打码 | app/src/test/java/com/dsharnessmobile/shell/LogRedactionTest.kt:23,app/src/test/java/com/dsharnessmobile/shell/LogRedactionTest.kt:46 | 无（含把旧「短令牌不替换」断言刻意反转成 fail-closed 的反证） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/LogRotationTest.kt | 横切 | rename 失败不得删旧代 | app/src/test/java/com/dsharnessmobile/shell/LogRotationTest.kt:24,app/src/test/java/com/dsharnessmobile/shell/LogRotationTest.kt:39 | 无（注入 rename/delete 原语，把「删不掉的更早一代」真造出来） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/MuxHandshakeAuthTest.kt | 横切 | 仅 401/403 触发 cookie 强刷 | app/src/test/java/com/dsharnessmobile/shell/MuxHandshakeAuthTest.kt:17,app/src/test/java/com/dsharnessmobile/shell/MuxHandshakeAuthTest.kt:37 | 低：纯函数三例；「MuxClient 真按状态码分流」由 W3ShellContractTest 的源码断言补 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/NotificationContractTest.kt | 横切 | 通知面接线可达且拒因可分辨 | `app/src/test/java/com/dsharnessmobile/shell/NotificationContractTest.kt:81#expect=private%20fun%20memberBody(src%3A%20String%2C%20signature%3A%20String)%3A%20String%20%7B`、`app/src/test/java/com/dsharnessmobile/shell/NotificationContractTest.kt:170#expect=for%20(face%20in%20NotifyCenter.Face.values())%20%7B` | 大：33 例里多数是源码文本在场断言（成员存在 ≠ 被调用，正是本文件 `:170-203` 自述的「假绿」教训）；只有 `settingKeyKnown` 一条真跑，可达性靠跨仓文本对账 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/NotifyActionOutcomeTest.kt | 横切 | 审批闭集两结局、空回复不入队 | app/src/test/java/com/dsharnessmobile/shell/NotifyActionOutcomeTest.kt:14,app/src/test/java/com/dsharnessmobile/shell/NotifyActionOutcomeTest.kt:53 | 无（逐字段断言，规避 org.json 键序不确定） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/NotifyCenterChannelTest.kt | 横切 | 渠道 ID 与 importance 一次定死 | app/src/test/java/com/dsharnessmobile/shell/NotifyCenterChannelTest.kt:15,app/src/test/java/com/dsharnessmobile/shell/NotifyCenterChannelTest.kt:33 | 有一处恒真：`:33` 是 `IMPORTANCE_LOW.coerceAtMost(2) == 2` 的常量同义反复；importance 常量被编译期内联，不属 stubs 面（写错目标值仍会红） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/NotifyDecisionQueueTest.kt | 横切 | requestId 幂等、退避封顶、重启后重评 | app/src/test/java/com/dsharnessmobile/shell/NotifyDecisionQueueTest.kt:16,app/src/test/java/com/dsharnessmobile/shell/NotifyDecisionQueueTest.kt:82 | 低：退避/预算两条用「常量 × 常量」断言（`:82-90` 部分近似同义反复），其余是真行为（序列化往返、fold、resumePlan） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/NotifyFormDecisionTest.kt | 横切 | popup=false 必降级，交互类不降级 | app/src/test/java/com/dsharnessmobile/shell/NotifyFormDecisionTest.kt:14,app/src/test/java/com/dsharnessmobile/shell/NotifyFormDecisionTest.kt:26 | 无（纯函数）；「通知 ID 不占看门狗」用真 id 比对 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/NotifyProtocolTest.kt | 横切 | 只消费完整行、偏移不按块长推进 | app/src/test/java/com/dsharnessmobile/shell/NotifyProtocolTest.kt:18,app/src/test/java/com/dsharnessmobile/shell/NotifyProtocolTest.kt:131 | 低：字节级真行为；`:131` 那条只断言开关初始语义与文件常量——「服役后不再投递」半边因 JVM 无 Context 而未测（注释自述） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/NotifySuppressQueueTest.kt | 横切 | 同会话覆盖、TTL 过期、队列有界 | app/src/test/java/com/dsharnessmobile/shell/NotifySuppressQueueTest.kt:24,app/src/test/java/com/dsharnessmobile/shell/NotifySuppressQueueTest.kt:71 | 无（纯函数 + 边界值） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/OverlayCompletionNoticeTest.kt | 横切 | 完成位置位/消费/复位与会话分桶 | app/src/test/java/com/dsharnessmobile/shell/OverlayCompletionNoticeTest.kt:28,app/src/test/java/com/dsharnessmobile/shell/OverlayCompletionNoticeTest.kt:113 | 无（纯 Kotlin 状态机，且 `:113-125` 明确替换掉了旧的无会话形参假断言） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/OverlayHaloInvariantTest.kt | 横切 | 四态色值真可读且 ring 与 halo 同源 | app/src/test/java/com/dsharnessmobile/shell/OverlayHaloInvariantTest.kt:92,app/src/test/java/com/dsharnessmobile/shell/OverlayHaloInvariantTest.kt:192 | 几何恒等式自认「单独不是防线」（`:180-191`）：真正有牙的是「派生关系 + 边距下限」；色值断言恰好是防 `Color.argb` 被桩成 0 的假绿闸门 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/ProcIoTest.kt | 横切 | 超时、排水超时、截断三态可区分 | app/src/test/java/com/dsharnessmobile/shell/ProcIoTest.kt:27,`app/src/test/java/com/dsharnessmobile/shell/ProcIoTest.kt:100#expect=fun%20realProcessTimeoutKeepsPartialOutputAndAMarker` | 低：桩 Process 造三态 + 真实子进程（`ping`/`sleep`）交叉验证；真实子进程部分引入平台与墙钟依赖 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/ScreenScopeTest.kt | 横切 | 未知 wire 值一律 fail-closed | app/src/test/java/com/dsharnessmobile/shell/ScreenScopeTest.kt:8,app/src/test/java/com/dsharnessmobile/shell/ScreenScopeTest.kt:15 | 无（纯枚举判据） |
- [K11] （历史，已删除）`ShellOpsScopeTargetTest.kt` 曾守目标屏 token 逐字保留；`ShellOps.kt` 已删除，屏幕范围改由原生计划与 `ScreenScopePrefs` 承担。
- [K11] （历史，已删除）`ShellOpsScreenCommandFixtureTest.kt` 曾守两侧 screen-scope 判据共用 fixture；壳侧 `ShellOps.kt`、bridge `screen-scope.ts` 与 `app/src/test/resources/screen-scope/` 均已删除，现行命令准入由 `native/phone-control-core/src/shell_policy.rs` 自带的 Rust 单测覆盖。
- [K11] | app/src/test/java/com/dsharnessmobile/shell/SnapshotExtractorTest.kt | 横切 | 符号链接目标白名单与解压上限 | app/src/test/java/com/dsharnessmobile/shell/SnapshotExtractorTest.kt:20,app/src/test/java/com/dsharnessmobile/shell/SnapshotExtractorTest.kt:141 | 低：上限用可注入小值真跑（避免自造解压炸弹），并配正向对照防「恒拒」假绿 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/ReverseMigrationTest.kt | 横切 | partial copy 中断重试、目录/文件冲突、源读取失败、owner标记中断、相对路径拒绝与未知 sibling保护 | app/src/test/java/com/dsharnessmobile/shell/ReverseMigrationTest.kt:14,app/src/test/java/com/dsharnessmobile/shell/ReverseMigrationTest.kt:45,app/src/test/java/com/dsharnessmobile/shell/ReverseMigrationTest.kt:65,app/src/test/java/com/dsharnessmobile/shell/ReverseMigrationTest.kt:82,app/src/test/java/com/dsharnessmobile/shell/ReverseMigrationTest.kt:103,app/src/test/java/com/dsharnessmobile/shell/ReverseMigrationTest.kt:130,app/src/test/java/com/dsharnessmobile/shell/ReverseMigrationTest.kt:166,app/src/test/java/com/dsharnessmobile/shell/ReverseMigrationTest.kt:186 | 低：注入文件操作中断与目录读取失败后重调真实生产文件事务，断言完整 active tree、源数据与未知 sibling 保留 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/SnapshotRefreshStageTest.kt | 横切 | 坏归档清 stage、live 保留、重复 repair 校验失败停在 swap 前 | app/src/test/java/com/dsharnessmobile/shell/SnapshotRefreshStageTest.kt:12,app/src/test/java/com/dsharnessmobile/shell/SnapshotRefreshStageTest.kt:38 | 低：真实调用 EngineManager 共用的预交换 helper，验证文件状态与失败结果；Android assets/Context 整合仍不在 JVM 用例内 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/SnapshotFileModeTest.kt | 横切 | 仅 ELF/shebang 视为可直接执行；#1717 的解包权限位与旧四次调用逐位等价 | app/src/test/java/com/dsharnessmobile/shell/SnapshotFileModeTest.kt@b28edd3e,app/src/test/java/com/dsharnessmobile/shell/SnapshotFileModeTest.kt#identifiesOnlyElfAndShebangPayloadsAsDirectExecutables@28e0967c | 低：全目录唯一单例用例，纯字节判定，无分支遗漏风险但覆盖极薄 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/SnapshotRecoveryNoticeTest.kt | 横切 | 恢复失败通知与未收敛事务阻断启动判据 | app/src/test/java/com/dsharnessmobile/shell/SnapshotRecoveryNoticeTest.kt | 全量fresh `:app:testDebugUnitTest --rerun-tasks`通过；含本轮factory/online未收敛闭锁正反例。
- [K11] | app/src/test/java/com/dsharnessmobile/shell/SnapshotTransactionTest.kt | 横切 | 工厂/在线互斥准入负例、在线usr-only交换/冷启回滚、已提交前滚、缺源拒绝回滚、旧marker兼容与未知purpose/非法phase fail closed、SWAPPING首个rename前冷杀安全收敛 | app/src/test/java/com/dsharnessmobile/shell/SnapshotTransactionTest.kt | 全量fresh `:app:testDebugUnitTest --rerun-tasks`通过；新增准入互斥/残渣、在线冷启与fail-closed负例。JVM跳过symlink恢复场景，既有回滚兜底仍需设备证据。
- [K11] | app/src/test/java/com/dsharnessmobile/shell/SnapshotUserDataTest.kt | 横切 | 旧备份只补缺、绝不覆盖较新内容 | app/src/test/java/com/dsharnessmobile/shell/SnapshotUserDataTest.kt:14,`app/src/test/java/com/dsharnessmobile/shell/SnapshotUserDataTest.kt:129#expect=assumeTrue%28%22The%20host%20must%20permit%20symbolic-link%20creation%20for%20this%20regression%20test%22%2C%20false%29` | 有：`:84` symlink 建不出来时 `assumeTrue(false)` → 该例被 skip；基线仍计 5 例、门禁不判 skipped，当前结果正含这 1 例 skipped |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/ProfilePackageManifestTest.kt | 横切 | user pin/未知字段优先，工厂新增 dependency/bundle 补齐，损坏 JSON 拒绝及空 user 基座 | app/src/test/java/com/dsharnessmobile/shell/ProfilePackageManifestTest.kt#ProfilePackageManifestTest@be2302a9,app/src/test/java/com/dsharnessmobile/shell/ProfilePackageManifestTest.kt#ProfilePackageManifestTest@ad0f85a9 | 已执行：随 SnapshotTransaction 聚焦集统一通过；merge 为纯 JVM 函数，解析失败返回 null 由调用方保留现场 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/UndoGateDecisionTest.kt | 横切 | 五态闸门与两阶段观察窗边界 | app/src/test/java/com/dsharnessmobile/shell/UndoGateDecisionTest.kt:20,app/src/test/java/com/dsharnessmobile/shell/UndoGateDecisionTest.kt:61 | 无（纯决策函数，边界值两侧都钉） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/UpdateCheckerSuffixTest.kt | 横切 | 只剥 rc/preview/SN，fx 修订链保留 | app/src/test/java/com/dsharnessmobile/shell/UpdateCheckerSuffixTest.kt:18,app/src/test/java/com/dsharnessmobile/shell/UpdateCheckerSuffixTest.kt:54 | 无（含「剥所有非数字尾巴」的反向自证） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/UpdateCheckerTest.kt | 横切 | 版本比较与资产名、ABI 首选 | app/src/test/java/com/dsharnessmobile/shell/UpdateCheckerTest.kt:15,app/src/test/java/com/dsharnessmobile/shell/UpdateCheckerTest.kt:60 | 低：纯函数；资产名与打包脚本产物名同源靠人工比对（脚本改命名则本测试不红） |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/UpdateManagerPolicyTest.kt | 横切 | 在线更新默认关闭、明文仅回环、共享入口重入闸门与事务准入policy wiring | app/src/test/java/com/dsharnessmobile/shell/UpdateManagerPolicyTest.kt | 全量fresh `:app:testDebugUnitTest --rerun-tasks`通过，含更新入口并发/共享准入接线判据；source assertion不替代设备并发验收。
- [K11] | app/src/test/java/com/dsharnessmobile/shell/VdisplayArbitrationTest.kt | 横切 | 一个 Surface 不得被两个 viewer 抢 | app/src/test/java/com/dsharnessmobile/shell/VdisplayArbitrationTest.kt:14,app/src/test/java/com/dsharnessmobile/shell/VdisplayArbitrationTest.kt:30 | 低：纯判据；控制器集成与真实 VirtualDisplay 只在设备验 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/W3ShellContractTest.kt | 横切 | 收口、预算同源、env 注入等调用点 | app/src/test/java/com/dsharnessmobile/shell/W3ShellContractTest.kt:52,app/src/test/java/com/dsharnessmobile/shell/W3ShellContractTest.kt:107 | 大：19 例几乎全为源码文本断言，同一形态换写法即漏；`:271` 的退役守卫只判文件是否存在（恒真）；`pnpmStoreDir` 那条真跑但「注入这一半」仍是文本在场 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/WatchdogLadderTest.kt | 横切 | 阶梯退避、前置副作用、熔断不锁死 undo | app/src/test/java/com/dsharnessmobile/shell/WatchdogLadderTest.kt:25,app/src/test/java/com/dsharnessmobile/shell/WatchdogLadderTest.kt:189 | 中：`WatchdogV2` 是全局单例状态，靠 `@Before reset` 兜底，用例间顺序敏感；`:205` 用生产 `UndoGate.decide` 驱动属真行为 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/WatchdogMarkerConsumeTest.kt | 横切 | 按偏移消费、半行不推进、CAP 只吃整行 | app/src/test/java/com/dsharnessmobile/shell/WatchdogMarkerConsumeTest.kt:69,app/src/test/java/com/dsharnessmobile/shell/WatchdogMarkerConsumeTest.kt:159 | 有：`:45-61` 的 `consumeAll` 是测试内复刻的生产消费循环，跑的是复刻件；守真实实现的只有 `:159-186` 的源码文本断言 |
- [K11] | app/src/test/java/com/dsharnessmobile/shell/WindowPickTest.kt | 横切 | 已 pin 的窗口恒选，childPath 不换树 | app/src/test/java/com/dsharnessmobile/shell/WindowPickTest.kt:22,app/src/test/java/com/dsharnessmobile/shell/WindowPickTest.kt:40 | 无（纯判据，含「pin 的窗口消失则回落」与「无可用窗口返回 -1」） |
- [P01] [历史取证，旧链已删] `sh -c "<屏幕命令>" <尾随词>` 曾绕过旧屏幕范围门：`SHELL_C_PAYLOAD` 要求载荷直达段尾，`unwrapOneQuote` 只在首尾成对时才剥引号，于是 `sh -c "screencap -p -d 0" > /sdcard/a.png` 内层只作为带引号的一段进判定，命令词面与 `-d 0` 同时消失。引擎侧 `screen-scope.ts` 与旧 `execAdbShell`/`execAdbLine` 已删除，phone-control 不注册 `shExec`，因此该形态当前不可从手机工具触达。壳侧 `ShellOps` 的 `EVAL_PAYLOAD`/`INTERPRETER_WRAPPERS` 判据仍在；若恢复 privileged shell 工具，必须先补「载荷+尾随词」fixture 反证。
- [P01] [随旧服务面删除，待新链核对] 旧 `controlExec` 自身没有危险命令黑名单，档位门、A11Y 门与屏幕范围门都在服务面，只有 `execAdbShell`/`execAdbLine` 里做了 `looksDangerousAdb`。当前共享桥只接受 browser op，`sh*` 与 a11y op 都被明确拒绝，所以「拿到 androidPrivilege 就能 controlExec('shExec')」这条路径已关闭。新链的危险面在 phone-control 的会话门与 Rust 计划；`native/phone-control-core/src/policy.rs` 的策略面不在本次文档范围，需主线程按源码复核是否覆盖危险命令语义。
- [P01] [随旧状态面删除] 旧 bridge 的 `android_privilege_status` 把 Shizuku 可达性折进 `adbReady`，并把 Shizuku 提示标成「ADB 提示」，于是无障碍关、Shizuku 就绪时会同时输出「不可用」与「已授权」。该诊断面已随 `control-policy.ts`/`control-queue.ts` 删除；当前状态真源是 Rust capabilities 与 `NativePlatformFacts.capture`，phone-control 不再渲染 adb/Shizuku 三选一。新的状态文案是否有同类自相矛盾，需按新插件源码与设备回执复核。
- [P01] `NativeControlRuntime` 由引擎服务持有，后台观测间隔为 10 秒。托管 CUA 通过 `ShizukuTransport.observeBoundCua` 按范围测量窗口元数据。`NativeShizukuFacts.onCuaRealCapabilities` 在真实屏从可读变为不可读时立即收回能力并使旧句柄失效。`scheduleRealRecheck` 复用观察线程，仅对同一授权与连接补测一次真实屏，不重放动作，不影响虚屏首次显示队列。切窗验收应区分旧句柄拒绝和重新选屏后的可读性。
- [P01] [旧队列已删] 单槽队列 + browser op 长超时曾让并发设备 op 立即拿到「已有在途」。该队列与 `pending`/`enqueue` 实现已删除，手机控制改为一次 socket execute、浏览器改走共享桥，两者不再互相排队。原生宿主内的并发上限与拒绝码（如 `shizuku-native-input-busy`）是新的串行面，需按 Rust 计划与新适配复核，不能沿用旧结论。
- [P02] 1. [旧 manage 工具已删除] `verifyClick` 不认屏、`beforeGen` 恒为 undefined、默认 `virtual-only` 下点击生效校验恒不可用，是旧 `dsh-android-manage` 的实现事实。该插件已不在装配集（`scripts/plugin-dirs.json` 的 `retiredDirs`），手机工具改由 phone-control 注册。新工具是否回执生效校验、是否携带 generation，需按 `plugins/dsh-android-phone-control/src/index.ts` 与原生回执复核；旧结论不得直接套用。
- [P02] 2. [旧 manage 工具已删除] `uiautomator dump` 不带 `-d`、`input` 不带屏维度，范围含 real 时会落到默认屏仍回 `ok:true`。旧 manage 与旧 `screen-scope.ts` 都已删除，当前取树由 `NativeA11yExecution` 按计划带的 `displayId` 执行，点击同理。新链是否仍有「收 screenId 却不投递」的形态，需按 phone-control 的参数透传与原生计划核对。
- [P02] 3. [旧 manage 工具已删除] x/y 绝对坐标在非虚拟屏上没有执行路径（a11y 分支发 undefined，ADB 分支算出 NaN 再 `input tap NaN NaN`），是旧 manage 的实现事实。新链的坐标点击由 `NativeShizukuMotion`/`NativeShizukuExecution` 的固定 argv 与参数校验承担，`exactKeys`/`numberArg` 会拒掉缺字段。仍欠的是设备证据：虚拟屏与真实屏上坐标点击是否落到目标屏。
- [P02] 4. [旧缓存已删除] 单槽 `uiCache` 不记录屏幕归属、跨屏复用 ref 的问题在旧 manage 里已由 issue #688 修为「会话 + 目标屏」绑定。旧插件连同该缓存实现已从装配集退役；当前节点引用由 Rust 计划携带路径并校验 generation，壳侧不再有跨会话缓存。新的等价风险是计划里 path 与 screenId 不同源，需由原生用例与设备验收守住。
- [P02] 5. [旧 manage 工具已删除] `vdInput` 曾把 `data.displayId` 塞进回执的 `x` 键，与 `x`/`y` 的坐标语义冲突。该分支已随 manage 删除；当前 vd 输入由 `NativeVdisplayExecution` 绑别名、generation 与坐标后执行，回执字段由 Rust 计划定义。新回执的坐标系是否清晰，需按 phone-control 的输出 schema 复核。
- [P02] （历史）`docs/AGENTS/gotchas.md` 坑 72 的锚点曾指向 `dsh-android-manage` 下的文件，该插件已整目录删除。本条只作旧文档取证；现状工具面以 `plugins/dsh-android-phone-control/src/index.ts` 的注册为准。
- [P02] （历史）旧 `plugins/dsh-android-manage/src/index.ts` 文件头只列 8 个工具而实际注册 14 个，且点名 `AdbKeyboardService`。该插件与 ADB 输入法均已删除；现状注册面见 `plugins/dsh-android-phone-control/src/index.ts:49#expect=export%20function%20registerPhoneControlTools(ctx%3A%20Context%2C%20bridge%3A%20PhoneControlBridge)%20%7B`。
- [P02] Drift: the table parser allows a non-ID external role on the right (`scripts/check-code-map.mjs#tableRows@5b711136`), while the legacy `COUPLING` comment-block parser requires IDs on both sides (`scripts/check-code-map.mjs#parseDoc@e2e7da2f`).
- [P03] 1. 已确认（注释与壳侧事实相反，权限面）：`tools.ts:281-294` 以「壳侧 `bindOwner/requireOwner` 按 `args.session` 判定、非归属会话结构化拒绝」作为工具层不加校验的理由，而壳侧明写该锁已在 0.14.0 移除、`controlOp` 不再做归属校验（`BrowserHost.kt#dropWorkspace@59702068`、`:501`），改为按会话隔离 Workspace。影响：读者据此以为存在归属门，实际唯一边界是 URL 准入（`BrowserHost.kt#invalidateNavigation@d10b36aa-628`）；同时 `contract.ts:136-156` 的 `permission` 档（approval/full-access/confirm）没有任何执行点，与实现不符（H-8 已登记为本轮未做）。
- [P03] 2. 已确认（跨会话/跨页记忆）：`tools.ts:33` 的 `lastSnapshot` 是模块级单槽（评审 §M5、H-6 未修），B 会话的 `browser_click` 会直接消费 A 会话的 ref + 代次；新页首快照都是 `bx1` 起、代次 1-2 极易相同，壳侧只验代次与 ref、自述不校验 tab（`BrowserHost.kt#layoutDetached@3778533d-1415`、`:1432-1447`）。引擎侧 `SnapshotMemory.tabId/refs`（`tools.ts:26-30`、`:470`）从不被读，页维度全程无校验 → 症状是「点在了本会话的另一页上但仍报成功」。
- [P03] 3. 已确认（同一事实两种读数）：`status.ts:135#expect=return%20%7B%20...base%2C%20state%3A%20'blocked'%2C%20code%3A%20typeof%20p.code%20%3D%3D%3D%20` 的 `ops` 恒为静态 `VD_OPS`（7 条），`snapshotFromRaw` 全程忽略壳侧回执里的 `ops`；面板路径 `mapStatusPayload:299` 读的却是壳侧值，而壳侧 `VdisplayController.ops():124` 只列 5 条（缺 `vdLaunchApp`/`vdInput`）。于是 `android_vdisplay_status` 报 7 条可用、面板报 5 条。F-13（`ops()` 由 `SUPPORTED_OPS` 派生、==7 条）本轮未做，H-14（消费 `caps.ops`）同源。
- [P03] 4. 已确认（回执丢字段，同 issue #232 族）：`plugins/dsh-android-vdisplay/src/index.ts`（该插件已随 #1730 删除；此处为历史坐标，无锚点） 的 render 只输出 `guidance`，失败时模型看不到 `code`（工具说明却让模型「看 code/guidance」），active 时看不到 `screens` 里的 alias（`screenId` 需要 `virtual-N`）；`execute` 里算好的 `text`（`:157`）从不被渲染。判据同 `tools.ts:74#expect=*%20%E6%8A%8A%E8%8A%82%E7%82%B9%E5%88%97%E8%A1%A8%E6%B8%B2%E6%9F%93%E6%88%90**%E6%A8%A1%E5%9E%8B%E5%8F%AF%E7%9B%B4%E6%8E%A5%E4%BD%BF%E7%94%A8%E7%9A%84%E8%A1%8C**%EF%BC%88%E6%AF%8F%E8%A1%8C%E4%B8%80%E4%B8%AA%20ref%EF%BC%89%EF%BC%8C%E8%80%8C%E4%B8%8D%E6%98%AF%E5%8F%AA%E6%8A%A5%E6%80%BB%E6%95%B0%E3%80%82` 记的「能力声明与可用通道不一致」。
- [P03] 5. 已确认（客户端声明与壳侧不符且不在门禁面内）：`plugins/dsh-android-vdisplay/src/client/index.ts`（同上，已删除；历史坐标） 声明 `vdisplayDestroy(target?: string)`、`:284` 按别名调用，壳侧 `AndroidBridge.kt:575#expect=fun%20vdisplayDestroy()%3A%20String%20%3D%20trusted%20%7B%20onVdisplayDestroy()%20%7D` 是无参方法、`MainActivity.kt:2125#expect=onVdisplayDestroy%20%3D%20%7B%20VdisplayController.destroy(this).toString()%20%7D,` 不传 target → 别名被 JS 桥静默丢弃，「关闭全部」的兜底路径（`:281-287`）实际按壳侧默认顺序（选中→本会话→任意）销毁一块。该声明不在 `scripts/bridge-symmetry-baseline.json` 的 surfaces（只覆盖 androidBridge/backGateBridge），门禁看不见；注入层同名声明是无参形态（`dsh-client-ui-responsive/src/client/android-bridge.ts:90#expect=%2A%20%20%E6%9C%AA%E5%AE%89%E8%A3%85%20%E2%86%92%20%60%7B%22ok%22%3Afalse%2C%22reason%22%3A%22not-installed%22%7D%60%E3%80%82%20%2A%2F`）。同处 `:40` 的 `VD_POLL_MS=10_000` 与真实 1s 轮询（`:252`）不符，是死常量。
- [P04] 1. 【2026-11-03 已修（issue #1353）；原条目为历史记录】曾：`FileIncoming.SAFE_PREFIXES`（`app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:46-48#expect=private%20val%20SAFE_PREFIXES%20%3D%20listOf(`）含本应用私有目录 `/data/user/0/com.dsharnessmobile.shell/` 与 `/data/data/...`，任意第三方应用 `ACTION_VIEW` 一个 `file://…/home/.dsh/.credentials.yaml` 就能让壳把它拷进临时工作区；引擎侧 `enqueueSession`（`plugins/dsh-android-file-open/src/index.ts:542#expect=*%20%E5%B7%B2%E8%AE%A4%E9%A2%86%EF%BC%88session-created%20%2B%20durable%20id%EF%BC%89%E8%AE%B0%E5%BD%95%E4%B8%8D%E5%8A%A8%EF%BC%9A%E9%82%A3%E6%98%AF%E7%9C%9F%E5%AE%9E%E4%BC%9A%E8%AF%9D%E7%9A%84%E5%BE%85%E9%99%84%E9%99%84%E4%BB%B6%EF%BC%8C%E4%B8%8D%E5%B1%9E%E8%8D%89%E7%A8%BF%E9%9D%A2%E3%80%82`）只断言「在临时工作区内且存在」，不验来源，于是该文件变成一条未发送草稿，经 claim/content 可被取出（借壳读自身凭据）。
- [P04] 2. 已收口：linux-env 的两条 env 路由现在与 runtime-cache 两条一样包在 `ctx.effect` 里注册，卸载/热重载会执行 disposer；`registerLinuxEnvironmentRoutes` 也经 `effect: register => ctx.effect(register)` 走同一回收面。触发条件=热重载或卸载本插件；此前裸 `wsvc.register` 会残留旧 handler，现已不存在该形态（`plugins/dsh-android-linux-env/src/index.ts:501#expect=ctx.effect%28%28%29%20%3D%3E%20wsvc.register%28%7B`）。
- [P04] 5. 【2026-10-11 已修；原条目为历史记录】曾：诊断轨迹默认开启且 `tick()` 在早退前无条件写一行、**每 5 秒**一次 → `$DSH_HOME/model-capability.log` 约 1.7 万行/天、无轮转、无上限。**现已两条都改掉**：0.14.2 把 5 秒改成 120 秒兜底（仍每轮无条件写一行），本轮 A7 又把**定时器整体移除** ⇒ 现为**纯事件驱动，全插件无任何定时器**：唯一触发是 settings 保存同步 emit 的 `settings/document-updated`（另有启动期一次首读基线 `tick(false)`，同样**不排任何定时器**；无路由时留待下次保存自然补上）。写日志也改为**只在真有事发生**时（原「早退前无条件写一行」已删）⇒ 不再有常驻 tick、不再每天 1.7 万行。该插件已在 0.14.8 整体退役（见本版 notes 第 10 项），本段仅存档历史结论；现存代码里已无该插件的定时器与诊断轨迹，model-capability.log 也不再产生。
- [S01] `dsh-host-web-compat/scripts/smoke-injections.mjs:56#expect=check('registers%20the%20polyfill%20%2B%20static-fallback%20%2B%20slot-guard%20%2B%20URL%20transforms'%2C%20transforms.length%20%3D%3D%3D%204` 与 `dsh-host-web-compat/lib/index.js:1708#expect=ctx.webServer.tapIndex((html)%20%3D%3E` 校验四个入口，分别负责兼容脚本与文件选择器、静态占位、槽位守卫和 URL 补位。
- [S01] **0.14.10 起重做：回形针退役 → 加号底部 sheet（D2/D4 + D8 的收敛）**：旧实现有两条历史缺陷——附件来源菜单既**不是返回栈的一层**（`back-stack.ts:68#expect=const%20MENU_SELECTOR` 只认 `[data-trigger-menu]`；系统返回键不产生 pointerdown/Escape，`BackGate.decide` 在「无历史 + 无层」时给 `FINISH_ACTIVITY`，`BackGate.kt` 见 §2 → 菜单开着按返回直接退应用），又曾**劫持过上游加号**（旧 `paperclipInput()` 按「隐藏 file input 之前最近的 BUTTON」认领，0.1.7-rc.1 里那个 BUTTON 正是 `aria-haspopup=listbox` 的指令加号，onClickCapture 的 preventDefault + stopImmediatePropagation 吃掉 `onToggleCommandMenu`）。现结构：**回形针按钮与其源码菜单整体下线**（不再往 `conversation.input.left` 注入任何节点），改由 `composer-sheet.ts` 拦截上游加号、开底部 sheet——第一排三块瓦片（拍照/照片/本地文件，都转发到上游那个 hidden `multiple` file input），瓦片下方**自动映射**上游菜单项（读 `[data-composer-card] [role=menu]` 的 `[role=option]`，按位转发，不设白名单，第三方插件加项自动出现）。转发必须用 **mousedown**：上游 MenuView 的 option 只在 onMouseDown 上挂 onPick，合成 click 不触发。映射时**不能把上游菜单留作数据源**（上游 MenuView 在 document 捕获阶段监听 pointerdown，目标不在菜单也不在 composer card 就自行 onDismiss；我们的 sheet 挂在 body 上，用户点瓦片时上游菜单会被它自己关掉、源节点脱离 DOM），故每次读写临时开一次、用完立刻关，并按索引取回同位 option；开菜单只能派发加号的 click，那个 click 会再经过本类捕获监听，**必须有重入闸**（无闸即 `onClickCapture → open → 派发 click → onClickCapture` 无限递归）。键盘：打开时 blur + 临时压 `inputmode=none`，关闭时**不 focus、不唤键盘**（写进文件头，勿被优化改回）。该 sheet 登记为返回栈一层（`back-stack.ts:728#expect=private%20detectComposerSheet`，元素即 `COMPOSER_SHEET_SELECTOR`（`back-stack.ts:79#expect=const%20COMPOSER_SHEET_SELECTOR`））。回归判据：`dsh-client-ui-responsive/tests/composer-sheet.spec.ts:265#expect=it('%E2%91%A1%20%E7%82%B9%E5%87%BB%E8%A1%8C%E8%BD%AC%E5%8F%91%E5%88%B0%E5%8E%9F%20item`（点击行必须走 mousedown 转发）、`composer-sheet.spec.ts:324#expect=it('%E2%91%A2%20%E5%85%B3%E9%97%AD%E5%90%8E%20activeElement%20%E4%B8%8D%E6%98%AF%E8%BE%93%E5%85%A5%E6%A1%86`（关闭后 activeElement 不是输入框且不触发 focus）、`back-stack.spec.ts:314#expect=it('counts%20the%20composer%20sheet%20as%20a%20layer`（`__dshBackKinds` 含 `composer-sheet` 且 `__dshBack()` 关 sheet 而不是退应用）。
- [S01] **竖屏加号面板与两段滚动**：窄屏使用底部面板，横屏使用居中卡片。初始高度按把手、瓦片、3.5 行及安全区计算（`composer-sheet.ts:1152#expect=private%20peekHeight()`），展开上限取初始高度与布局视口高度 88% 的较大值（`composer-sheet.ts:1127#expect=private%20maxHeight%28peek%20%3D%20this.peekHeight%28%29%29%3A%20number%20%7B`）。拖动越过方向锁后，列表到顶的位移交给面板，面板到顶后再交回列表（`composer-sheet.ts:1377#expect=private%20readonly%20onSheetTouchMove`）。松手按速度吸附，越过 30% 的关闭阈值时走统一关闭流程（`composer-sheet.ts:1465#expect=private%20readonly%20onSheetTouchEnd`、`composer-sheet.ts:100#expect=const%20CLOSE_RATIO`）。底部面板的入场动画从视口底边开始（`composer-sheet.css.ts:259#expect=html%5Bdata-dsh-mobile-form%5D`、`composer-sheet.css.ts:348#expect=%40keyframes%20dsh-composer-sheet-in`），原生键盘实际占位与目标同时归零后立即显示（`composer-sheet.ts:589#expect=private%20readonly%20onSheetIme`）。回归覆盖高度计算（`dsh-client-ui-responsive/tests/composer-sheet-two-stage.spec.ts:516#expect=it(%271%20%E9%9D%A2%E6%9D%BF%E5%86%85%E8%BE%B9%E8%B7%9D%20%3D%204%2F16%2F12`）、固定比例负控（`dsh-client-ui-responsive/tests/composer-sheet-two-stage.spec.ts:659#expect=it(%279%20NC2%20%E8%B4%9F%E6%8E%A7`）、退场阈值负控（`dsh-client-ui-responsive/tests/composer-sheet-two-stage.spec.ts:919#expect=it(%2720%20NC3%20%E8%B4%9F%E6%8E%A7`）和键盘占位归零（`dsh-client-ui-responsive/tests/composer-sheet-two-stage.spec.ts:741#expect=it(%27reveals%20in%20the%20native%20dismissal%20event`）。
- [S01] `dsh-client-ui-responsive/src/client/mobile/`native-browser-presentation.ts:45#expect=const%20OCCLUSION_ATTRIBUTES``（已确认，COMPAT-REVIEW N-9 已登记；0.14.3 追版后 `publishBounds` 整体迁入本文件）：`publishBounds` 每次都做 `getBoundingClientRect` + `getComputedStyle` + 跨桥 `browserHostBounds`，无「上次元组」去重，而 `watchStageVisibility` 在 `[style,class,hidden,...]` 任意属性变化时按帧触发 → 流式输出期间可能每帧一次桥调用与原生 `setStageBounds`。
- [S01] `dsh-client-ui-responsive/src/client/enter-guard.ts:95#expect=if%20(this.pointer%20%3D%3D%3D%20null)%20return%20window.innerWidth`（**0.14.10 起已改判据**，见 #1040）：Enter 守卫的判据不再是视口宽度，而是输入设备——`(pointer: coarse)` 为真即生效（平板 / 横屏 / 折叠屏展开同此），只有 `window.matchMedia` 不可用（老 WebView）时才回落到这一行读 `window.innerWidth`。**其余副本仍是宽度判据**：`reference-menu.ts:52#expect=const%20MOBILE_QUERY%20%3D%20'(max-width%3A%20767px)'`、`mobile-form.css.ts@14ef6915`、`MobileChrome.module.css:18` 各自写 `(max-width: 767px)`。视口与 `matchMedia` 在同一帧不一致（旋转/缩放/滚动条）时，这几处与已发布标记仍会给出不同答案；`coord:docs/STATE-STALENESS-AUDIT-2026-09-12.md:196` 已把这条列为已知多副本。
- [S01] `dsh-client-ui-responsive/src/client/mobile/form-marker.ts:127#expect=this.observer.observe(document.documentElement%2C%20%7B%20childList%3A%20true%2C%20subtree%3A%20true%20%7D)`（未证实，潜伏项）：`syncModal` 只观察 `childList` 不观察 `attributes`，`data-dsh-modal-open` / `data-dsh-settings-dialog` 依赖「对话框条件挂载」这一上游实现细节。上游若改成属性切换同一节点，modal 标记会滞留或缺失 → 抽屉被顶到设置弹层之上/之下；`coord:docs/STATE-STALENESS-AUDIT-2026-09-12.md:681` 记为潜伏项。
- [B01] 1. APK 仓根目录即构建根目录，无需嵌套检出。
- [B01] 2. 本地 PowerShell 注入前先以 `scripts/build-apk-013.ps1:350#expect=node%20(Join-Path%20%24Root%20%22scripts%5Cpatches%5Capply-patches.mjs%22)%20(Join-Path%20%24Root%20%22vendor%22)%20--apply%202%3E%261` 施加 vendor 补丁，再以 `scripts/build-apk-013.ps1:353#expect=node%20(Join-Path%20%24Root%20%22scripts%5Cpatches%5Capply-patches.mjs%22)%20(Join-Path%20%24Root%20%22vendor%22)%20--check%202%3E%261` 复查；施加或复查失败都会拒绝打包。这个过程与 engine 快照补丁是两个独立步骤。
- [B01] 3. `scripts/make-snapshot.sh:8` 的 `SNAP_PKG_ROOT` 默认 `/data/user/0/com.dsharnessmobile.shell`（不含 `/files`），`:158` 的 sed 会把 heredoc 兜底 patch 的 `/data/data/com.termux/files/usr` 改写成 `.../com.dsharnessmobile.shell/usr/bin/bash`（已确认，触发条件 = 设备上找不到外部权威 patch，走 `:156` 警告分支）→ 设备侧 assertBash 失败、注入包全不装配。该脚本是备选发布入口的输入端（`build-release.ps1:66#expect=%23%20Release%20output%20is%20regenerated%20as%20a%20unit.%20Old%20APKs%20must%20not%20survive%20into%20this%20version's`-111 要求设备侧产出 `snapshot/snapshot-*.tar.xz`），且这条入口的快照无软链净化、无归档自检（协调仓 `coord:docs/COMPAT-REVIEW-0.14.0-2026-09-19.md:1337` 记 I-4）。
- [B01] 4. `scripts/build-apk-013.ps1:147#expect=%23%20%E5%AD%90%E8%BF%9B%E7%A8%8B%E6%97%A0%E7%95%8C%E8%AF%BB%20grep%20%E9%97%A8%E7%A6%81%EF%BC%880.13.8%20%23173%EF%BC%89%EF%BC%9A%E8%BE%93%E5%87%BA%E5%BF%85%E9%A1%BB%E8%B5%B0%20ProcIo.readBounded` 注释称「本次构建前必须重跑 Kotlin 单测由发布链步骤保证」，但 `build-release.ps1` 全文没有 `testDebugUnitTest`（已确认）：发布链经 `check-release-gates.mjs --run --require` 调用 `check-kotlin-test-count.mjs`（`:104` 条目、通用 argvFor 不带 `--allow-missing`），干净机器上无结果即 `exit 1`。本地链用 `--allow-missing`（ps1:145）所以不红——症状是「本地全绿、发布链在干净机器上红」（协调仓 `coord:docs/COMPAT-REVIEW-0.14.0-2026-09-19.md:1334` 记 I-1，P1）。
- [B01] 5. 历史上的双仓漏同步问题已随镜像机制退役。现在直接验证本仓补丁登记及夹具。
- [B01] 补充（非可疑，语义澄清）：坑 63 的「只替换已有成员、新增文件丢弃」在主链已被 inject-all.py 修复（`:235-239` 注释 + `:369-405` 补缺循环 + 门禁 `check-inject-completeness.mjs:2`），但 `inject-snapshot.py:108-123#expect=for%20pkg%20in%20need_add%3A`（只在整包缺席时走 need_add）仍是另外一条路径的注入器：`build-release.ps1:93#expect=%24snapSrc%20%3D%20Join-Path%20%24root%20%22snapshot%22`。（0.14.5：原先还有 apk 仓的独立快照 workflow（`build-snapshot.yml`，注入步），它只注入 3 个包、不做引擎 overlay/引擎补丁/语法降级，故也带坑 63 语义；**该 workflow 已删除**——快照构建入口已收敛为 `build-apk.yml` / `release.yml` 单一链，故其注入器语义不再适用。）
- [B01] 归档与解压的线程配置已统一。`scripts/lib/snapshot-archive.mjs:11#expect=function%20compress(stageRoot%2C%20part)` 以 `xz -T${XZ_THREADS} -6` 压缩，基座以 `xz -dT${XZ_THREADS}` 解压。默认 8 线程，`scripts/check-build-parallel-cap.mjs` 同时检查两处。
- [B01] 历史 BRIDGE-API 副本中的 `xz -T0` 已停用，当前构建参数见 `docs/AGENTS/build-and-env.md`。
- [B01] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说聚合门禁「当前 17 项」，源码 `scripts/check-release-gates.mjs#GATES@08ca1eb6-298#expect=const%20GATES%20%3D%20%5B` 声明 27 项（同目录 `build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 亦写 27）。
- [B01] 漂移：`docs/AGENTS/build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 与 `历史 BRIDGE-API 副本（当前契约见§6 K04）` 说「门禁（build-apk-013.ps1 内）：聚合入口 scripts/check-release-gates.mjs」，源码 `scripts/build-apk-013.ps1` 全文无该脚本调用（逐条内联 27 项；聚合入口只由 `scripts/build-release.ps1@ecb43efd,60,147` 与 CI 调用，本地链里它只出现在 `:43` 的注释）。
- [B01] 云端 Node 构建的注入阶段以 `scripts/build-apk.mjs:339#expect=run('node'%2C%20%5Bjoin(ROOT%2C%20'scripts'%2C%20'patches'%2C%20'apply-patches.mjs')%2C%20join(ROOT%2C%20'vendor')%5D)` 无模式参数调用；`scripts/patches/apply-patches.mjs:3749#expect=const%20mode%20%3D%20flags.includes('--apply')%20%3F%20'apply'%20%3A%20flags.includes('--list')%20%3F%20'list'%20%3A%20'check'` 默认只检查，不会补写缺失的 vendor 补丁。RUNTIME-PATCHES 对本地 PowerShell 施加步骤的说明并未漂移。
- [B01] 漂移（**2026-09-25 已修**）：`docs/AGENTS/RUNTIME-PATCHES.md` 原写 engine 补丁「当前全量」14 项；该文件已按现数改为 **15 项**（`scripts/patches/registry.json` 实测 30 条总 / 15 条 engine / 15 条 vendor）。原条目点名的四条缺口（combo-single-lazy-A5、combo-parallel-C3、combo-probe-P1、boot-third-party-isolation-G3）中，**A5 与 C3 已于 0.14.2 追版时按实测撤销**（见 RUNTIME-PATCHES §7.4 与 `scripts/patches/README.md` 撤销段），P1 与 G3 仍在册 ⇒ 清单已与源码同源，此处不再是漂移。
- [B01] 漂移：`AGENTS.md:7#expect=%E6%9C%AC%E4%BB%93%E6%98%AF%E5%8C%85%E5%90%8D%20%60com.dsharnessmobile.shell%60%20%E7%9A%84%E5%AE%89%E5%8D%93%E5%A3%B3` 登记壳仓边界，`vendor/` 当前含 `dsh-undo-savepoint` 与 `dshmarketplace-plugin`（model-sync 已随 0.14.1 整体摘除，见 `scripts/profile-web.cordis.patch.yml@f63f7496-148#expect=-%20id%3A%20picker-native-surface`）。
- [B02] 1. 【已确认，源码可复现】Kotlin 单测数量门禁的「防净零抵消」可被整类删除绕过：A 判据只对现存源码测试类要求有结果（`scripts/check-kotlin-test-count.mjs:129`），B 判据对结果里缺席的类直接 `continue`（`:153`）→ 删掉整个测试文件（例如 29 例的 `SnapshotTransactionTest.kt`）再在别处补足总数即恒绿。影响：一整类防线被无声削掉，而该门禁不在 CI（`ci:false`），只在两条链以 `--allow-missing` 跑。
- [B02] 2. 【已确认】发布链的「SKIP=0」存在盲区：聚合入口用 `/SKIP=(\d+)/` 统计（`scripts/check-release-gates.mjs:701#expect=const%20m%20%3D%20%2FSKIP%3D(%5Cd%2B)%2F.exec((r.stdout%20%7C%7C%20'')%20%2B%20(r.stderr%20%7C%7C%20''))`），而 `scripts/check-boot-budget.mjs` 真检缺席时打印的是 `SKIP(#1)(real-data)`（`:681`）并立刻 `selfTest()` 退出（`:684`）——该 SKIP 既不入合计、在 `--require` 档下也不判红；唯一能判红的 `--require-real` 零调用点（仅注释提到）。影响：无设备产物时发布链可打印 SKIP=0 全绿，冷启动预算真判据从未执行。
- [B02] 3. （历史，已收口）旧 `plugins/dsh-android-vdisplay/test/tools-callable.test.mjs` 用 `../../../dsh-mobile-apk/app/...` 相对路径读壳侧源码，apk 自包含树里结构性必红。该插件已整目录删除，必红随文件消失；2026-11-13 起本仓 PR static 不再运行插件测试，既有构建执行点保留。
- [B02] 4. 【已确认】`scripts/check-snapshot-builder-output.mjs:155#expect=const%20writesTar%20%3D%20text.includes(` 的「两树同版」用硬编码`<ROOT>/dsh-mobile-apk/scripts/build-snapshot-013.mjs` 且 `existsSync` 为假时静默跳过（无 SKIP 计数，`:157`）——apk 自包含树里这条判据根本不存在，而它正是「0.14.0 归档段被删、构建器 exit 0 不产 tar」事故的反回归防线。
- [B02] 5. 【未证实，需跑一次才能定性】`scripts/check-plugin-tests.mjs:35` 对「没有 test 目录」的插件只 WARN（删测试即从判据里消失）；且原审查工作树里 `scripts/patches/tests/` 的 16 个补丁回归测试只有 3 个被 pr-gate 硬编码调用（当时 pr-gate 的「APK 组装、版本与签名回归」步骤，现已移除），第 4 个经 `scripts/check-runtime-assets.mjs:159#expect=const%20BEHAVIOR_TESTS` 的行为回归间接执行，其余 12 个仍无执行路径（评审 I-6 的同族结论，未本轮复测是否已改）。
- [B03] 1. 已证实：`scripts/verify-vdisplay-float.mjs:75-83#expect=const%20bad%20%3D%20await%20callBridge(%27window.androidBridge.setVdisplayScale(0.123)%27)` 的「非法档位必须被拒」是永久假通过 + 顺手改设备状态。链路：`setVdisplayScale(0.123)` → `VdisplayPrefs.setScale` 用 `coerceIn(0.4, 1.0)` 把值钳成 0.4 存盘（`VdisplayController.kt:1491#expect=.edit().putFloat(KEY_SCALE,%20value.coerceIn(0.4,%201.0).toFloat()).apply()`）→ 返回的 `VdisplayPrefs.scale()` 是数值 0.4（`MainActivity.kt:2129#expect=onSetVdisplayScale%20%3D%20%7B%20value%20-%3E%20VdisplayPrefs.setScale(this,%20value)%3B%20VdisplayPrefs.scale(this)%20%7D,`），既不是 `true` 也不是 `{ok:true}` → 脚本走 `else` 分支打印 `PASS 非法档位被拒 → rejected`。而第 3 步之后没有任何还原（对比第 1、2 步都有还原），设备档位就停在 0.4（默认 0.75），后续所有 vdisplay 用例的几何随之变化。影响：断言假绿 + 跨轮设备状态漂移。
- [B03] 2. 已证实：`scripts/verify-browser-panel.mjs:123-128` 用 `browserHostShow({..., newTab:true})` 声称建多页签，但 `showPayload`（`BrowserHost.kt:932#expect=private%20fun%20showPayload(raw%3A%20String%3F)%3A%20Pair%3CString%3F%2C%20String%3F%3E%20%7B`）只解析 `url` 与 `session`，`newTab` 是死参数（`newTab` 只在 `openControlPage` `BrowserHost.kt:1932#expect=val%20wantsNewTab%20%3D%20args.optBoolean(%22newTab%22%2C%20false)` 被读）；脚本结尾（`:137-138` 打印 PASSED）也不调 `browserHostClose`，于是留下两个隔离页签常驻。影响：与可疑点 1 叠加——`/json/list` 变成多 target，而 `verify-state-sync.mjs:248-250` 与 `verify-webview-015.mjs:3-4` 的取值规则都是「取第一个 target」，取错即整批桥断言假红。同结论见 `coord:docs/COMPAT-REVIEW-0.14.0-2026-09-19.md:453`（M4）。
- [B03] 3. 已证实：`scripts/verify-vdisplay-viewer.mjs:2` 与 `scripts/verify-vdisplay-float.mjs:4` 的头部都声称覆盖「多查看器仲裁」，脚本内却没有任何第二查看器断言（全文只有一个硬编码 `viewerId: 'files-sidebar'`，`:161`/`:173`）。真正的仲裁在 `VdisplayController.attachViewerSurface` 的 `ViewerArbitration.decide(...) == Verdict.OCCUPIED` → `viewer-target-occupied`（`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt#attachViewerSurface@51602e35)%3A%20JSONObject%20%7B`），当前没有任何套件打到这条路径。
- [B03] 4. 已证实（正则语义）/ 未证实（真实 dump 文本形态）：`scripts/t0-check.ps1:14` 的禁用判定写成 `"shell-termux[sS]{0,200}?disabled:s*true"`——`s*` 是「零个或多个字母 s」，疑似想写 `\s*`。于是只有 `disabled:true` 紧贴形态命中，任何带空白的 `disabled: true` 都会逃逸，T0 会对「shell-termux 被禁」假绿。修法一行：`disabled:\s*true`。
- [B03] 5. 已证实：`scripts/deploy-device.ps1:31` 调 `Join-Path $PSScriptRoot "..\web-restart.ps1"`，两仓均无此文件（全仓只有 `docs/archive/orphan-scripts/web-restart.ps1`）→ 「部署完重启 dsh web」这一步静默失效（`$ErrorActionPreference = "Continue"` 吞掉 `&` 的报错，脚本仍以正常语义结束）。另一条同族：`scripts/device-smoke.ps1:14` 的 T1 依赖设备上手放的 `/data/data/com.termux/files/home/run-t1.sh`，该文件两仓都不存在 → 干净设备上 T1 不可复现。
- [B03] | 套件 | 验什么 | 连接方式 | 参数约定 | 已知假失败陷阱 | 依赖 |
- [B03] |---|---|---|---|---|---|
- [B03] | `scripts/verify-webview-015.mjs` | 移动形态 DOM 锚点、顶栏 / 抽屉 / corner 座位、桥方法增删（`openPathChooser` 在场，`downloadDebugLogs`/`pickImage`/`pickFilePath` 已退役）、@ 菜单无注入杂项、7 项 polyfill 活性 + 迭代器助手、全部内联脚本可解析、`window.__dshBack*` 返回层栈在场并能消费、`getImmersiveMode` 在场（39 条断言） | 操作者先建好 `adb forward tcp:29225 localabstract:webview_devtools_remote_<pid>`，再 `curl /json/list` 取 ws，positional 传进脚本；脚本自己不再解析 target | `node scripts/verify-webview-015.mjs <ws-url> [--wide]`；`--wide` 是位置无关的 flag（`process.argv.includes`，`:7`），但必须排在 ws 之后——排前面会被当成 ws | ① 连到隔离页 / 旧 target → 桥断言整批假红；② 竖屏加 `--wide`（或反之）会把形态类断言判反；③ 页面重载 → ws 静默关闭，60s 全局超时兜底（`:114`）；④ 断言顺序自带副作用（打开 @ 菜单、点抽屉），所以层栈类断言不绑定初值（`:61-62`）；⑤ 只断言内联脚本（`:51-53` 显式排除 `src`），外部模块脚本加载失败测不出来（`coord:docs/0.14.1-preview-LEGACY-AND-PERF.md:436` 同样登记） | debug 包 + 应用前台 + 引擎页面已渲染；不需要 Shizuku、不需要 adb（除建 forward） |
- [B03] | `scripts/verify-state-sync.mjs` | 跨层状态同步「只改外部真源」用例集：ST-01 all-files-access、ST-02 overlay-enabled、ST-10 immersive-mode、ST-11 dev-log-enabled、ST-12 a11y 控制通道；每条都 on/off 双向，共 10 次断言 | 自己用 adb 解析：`pidof <pkg>` → `forward tcp:29225 localabstract:webview_devtools_remote_<pid>` → `/json/list[0]`（`:243-251`）；真源改写全走 `adb shell` / `run-as` | `node scripts/verify-state-sync.mjs --serial <s> [--pkg <p>]`；绝对不要传 `--ws`（`:244` 短路重解析）；另有 `--self-test` 桩驱动（含 1 条故意失败样本） | ① 传了 `--ws` → 重启类用例恒「未收敛」；② uid-mode appop 残留 → 稳定判红；③ a11y 僵尸标记（坑 46）→ ST-12 判红；④ 应用被挤到后台 → `fetch failed`；⑤ 跑在快照刷新期间会 `am force-stop` 撞坑 37（破坏性，不只是假失败）；⑥ 中途崩溃时 `finally` 的还原（`:302-308`）可能没跑完，留下 a11y 关闭 / 权限关闭 | 应用可 force-stop 与重启（快照刷新期禁跑）；a11y 用例需无障碍通道；ST-01/02 依赖设备 appops 可写（模拟器可，部分真机受 ROM 限制） |
- [B03] | `scripts/verify-browser-host.mjs` | 隔离浏览器宿主生命周期与隔离性：初始态 `available/created/visible`、可信舞台 bounds、回环 URL 必须 `unsupported-url`、`https://example.com` 建面并可见、隔离 target 不在 `window.androidBridge`（无桥）、hide 语义、视口档 `phone-portrait` 的 CSS 视口 ±1/±2 与宽高比、host 上报视口 == 页面实测、`linux-desktop` 身份档（UA / platform / maxTouchPoints / screen / media query）、身份与视口复位 | 只吃 ws：positional；target 列表从 ws 的 host 反推 `http://<host>/json/list`（`:49-52`），并按 URL 重解析（`:55-64`，唯一做对的实现） | `node scripts/verify-browser-host.mjs <main-webview-cdp-ws-url>` | ① 起始不 close 上一次的宿主会污染初始态断言（脚本自己在 `:70` 先 close）；② 分辨率变化会重建隔离 WebView → 必须按 URL 重解析，用固定 ws 必红；③ 首次 renderer 导航可能晚于固定间隔，脚本已改成轮询 native status（`:85-97`），仍红时先看是不是慢启动；④ 视口高度有 1/factor 的 letterbox 取整误差（`:126-141` 已放宽到 ±2 并加宽高比锁）；⑤ 跑完会留下一个 created=true 的宿主（只 hide + 复位视口，不 close），是下一套件 target 名单的污染源 | debug 包 + 外网可达（依赖 `https://example.com`）；不需要 Shizuku、不需要 adb（除建 forward） |
- [B03] | `scripts/verify-browser-panel.mjs` | 面板与多页签语义：关闭即销毁（`created=false` 且页签清零）、页签列表可读、hide/show 保活（`pageGeneration` 不变）、不可达主机的错误页（`loadState=error` 且 `reason=load-error:<code>` 或 `title=ERR_*` 至少一个在场）、跨会话互不占用（A/B 各开一页 + `ownerSessionId` 跟随最后下推会话） | 只吃 ws：positional（`argv.find(x => x.startsWith('ws://'))`，`:12`）；`--serial` 被解析后 `void SERIAL` 丢弃（`:14-15`），纯摆设 | `node scripts/verify-browser-panel.mjs <ws> [--serial <s>]` | ① 多页签项在只有 1 页时显式 SKIP（`:66-73`），且脚本用来建多页的 `newTab:true` 是死参数（见可疑点 2）→ 覆盖面被高估；② 错误页用例要等 25s（`:103`），DNS 慢会假红；③ 结尾不 close，留两个隔离页签；④ 桥调用统一写成 `window.androidBridge.<m>.call(window.androidBridge, ...)`（`:37`），与其它套件的 `?.` 调用风格不同，桥面改名时是另一套报错形态 | 同 `verify-browser-host`；错误页用例需能解析出「不可达主机」（`no-such-host.invalid`） |
- [B03] | `scripts/verify-vdisplay-viewer.mjs` | 虚拟屏查看器两相契约：A 基线（`real` 恒不可镜像且带 reason、`displayId=0`）、B 创建（`active` 且 `displayId != 0`）、C1 收起态不得被程序自动展开且舞台不可见、C2 手动展开后 stage 挂载 + `viewers[].presenting=true`、D `vdisplaySelect('real')` 必拒 `screen-not-selectable` 而虚拟屏必收敛、E 关闭查看器后 display 仍 `active`（再 `dumpsys display` 复核 `type VIRTUAL`）、F 重开重挂、G 销毁（或 `--keep` 保留） | 主 ws 必须是 `--ws`（靠路径解析页面 DOM 与舞台矩形）；adb 只用于 E 步的 `dumpsys display` 复核，且只在给了 `--serial` 时执行（`:61-65`，否则打印 skipped） | `node scripts/verify-vdisplay-viewer.mjs --ws <ws> [--serial <s>] [--keep]` | ① 传成 positional（`node x.mjs <ws>`）→ 直接用法错误退出，不是「跑通了」；② 不给 `--serial` 时 E 步的 dumpsys 复核被静默跳过，报告仍是 PASS（覆盖度低于看起来的样子）；③ Shizuku 未注册 → B 步 `fail()` 抛错，退出码是 1 不是 2（见漂移 1），与真回归同形；④ C1 早期版本无条件等 stage 挂载，会把正确实现判成回归（`:97-104` 有历史注记），改动这块前先读那段注释；⑤ 头部声称的「多查看器仲裁」并未实现（可疑点 3） | Shizuku 已注册且 UserService 已绑定（`vdisplayStatus().ok=true`）；屏幕上限 `MAX_VIRTUAL_DISPLAYS = 1`（`VdisplayController.kt:40`），设备上已有别的虚拟屏会走幂等分支；a11y / 系统设置页可能被 Shizuku 拉起，会干扰同轮的别的用例 |
- [B03] | `scripts/verify-vdisplay-float.mjs` | 虚拟屏设置检查覆盖旧浮窗桥移除、`setVdisplayScale` 0.5/0.75/1 三档收敛并还原、非法档位不被采纳、选择器置灰（`real.selectable=false` 且带 reason）、`forceDestroyVdisplay` 幂等可达 | 只吃 ws：必须 `--ws`；`--serial` 被解析后 `void SERIAL` 丢弃（`:18`），无 adb 调用 | `node scripts/verify-vdisplay-float.mjs --ws <ws> [--serial <s>]` | ① 非法档位项是永久假通过且会改设备档位（可疑点 1）；② 浮窗 / 档位返回的是裸值（boolean / number）而非 `{ok:true}`，脚本用 `readBool` / `readNum` 兼容两种形态（`:43-44`），桥面若改回对象形态不会红只是读法变了；③ 第 5 步 `forceDestroyVdisplay` 内部会调 `status()`（`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt#forceDestroy@70bceedf`），Shizuku 未就绪时 `ok=false` → 该步必红，因此这个套件也需要 Shizuku，但头部注释没写 | Shizuku 已注册（第 5 步）；前四步纯偏好读写，不需要设备特权 |
- [B03] | `scripts/verify-engine-log-copy.mjs` | 启动页「复制日志」的真源侧判据：当前代 `engine.log` 存在非空、全文可读并算 sha256、世代后缀文件 `.1..5` 与当前代相互独立（当前代全文不得出现在任何后缀里）、当前代含 token 行时脱敏必要性成立、打印「复制等式基准」（长度 + 指纹）供 UI 侧比对 | 纯 adb：`adb -s <serial> shell run-as <pkg> <stat/cat>`（`:30`），不用 CDP、不建 forward | `node scripts/verify-engine-log-copy.mjs --serial <s> [--pkg <p>]` | ① 世代文件多达 5 个才扫（`:49`），更多代次不覆盖；② token 行为空时脱敏项打印 SKIP 而非 PASS（假绿边界要看清）；③ UI 剪贴板一项脚本明确不判（`:15`、`:77`），需要指引页可达后人工 / AI 复核——别把这份 PASS 当成「复制按钮可用」 | 应用已跑过一次引擎（生成 engine.log）；`run-as` 可用（debug 包） |
- [B03] | `scripts/device-smoke.ps1` | T0 配置断言 → T1 headless 冒烟（真 bash）→ T2 黄金会话回归（工具名序列对比），一条链 | 走 `run-as com.termux`（legacy Termux 形态）与设备内 `/data/data/com.termux/...` 路径 | `pwsh scripts/device-smoke.ps1 -Serial <s>`，默认 `127.0.0.1:16416` | ① T1 依赖设备上手放的 `run-t1.sh`（两仓都没有，干净设备不可复现）；② T2 会覆盖受控文件 `scripts/golden/last-run.json`，跑完工作树必脏；③ T2 是黄金序列比对，模型 / 提示词一变即红（不是产品回归）；④ 应用是内嵌形态（`/data/user/0/com.dsharnessmobile.shell/files/home`）时整条链的前提不成立 | 设备上装着旧 Termux 形态的 dsh 与 `.dsh/sessions/...` 会话目录；`$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe` 在场 |
- [B03] | `scripts/deploy-device.ps1` | 把已构建的插件包推进设备 profile 层 `node_modules`（termux 形态），然后重启 `dsh web` | adb push 到 `/data/local/tmp` → `run-as com.termux sh -c` 拷进 `~/.dsh/profiles/<Profile>/node_modules/@dsh-android/<pkg>` 并 `chmod -R a+rX` | `pwsh scripts/deploy-device.ps1 -Serial <s> [-Package <name>] [-Profile web]` | ① 最后一步 `..\web-restart.ps1` 不存在 → 重启静默失效（可疑点 5）；② 暂存目录是仓库根的 `.deploy-staging`（`:14`），与 `deploy-embedded.ps1` 共用同一路径（两者不可并跑）；③ `lib/index.js` 不存在直接 throw（`:11`），先跑 `scripts/build.mjs` | 插件已 `lib/` 构建；设备已装 Termux 形态 dsh 且 profile 目录存在 |
- [B03] | `scripts/deploy-embedded.ps1` | 把插件推进内嵌形态：`/data/user/0/com.dsharnessmobile.shell/files/home/.dsh/profiles/web/node_modules/@dsh-android/<pkg>` | `adb push` → `run-as com.dsharnessmobile.shell sh -c` 拷贝 + `chmod` | `pwsh D:\coding\dsh-mobile\scripts\deploy-embedded.ps1 -Serial <s> -Package <name>`；根目录硬编码 `D:\coding\dsh-mobile`（`:5`），默认 serial 是真机 `10AF2B0GN0001F2`（`:1`），无 `-Profile` 参数（写死 `web`，`:17`） | ① `-Package` 语义有缺陷：既当仓库相对目录又当设备包名（传 `plugins/dsh-android-bridge` 会在 `@dsh-android/` 下嵌出同形子路径 → 插件解析不到）——须传纯包名（协调仓 `coord:docs/0.14.0-preview-VERIFICATION-LOG.md:211,253` 已登记为 N-5 未修）；② 与 `deploy-device.ps1` 共用 `.deploy-staging`，不可并跑 | 内嵌形态应用已装且跑过一次（`files/home` 已解压）；`run-as` 可用 |
- [B03] | `scripts/t0-check.ps1` | `--dump-config` 输出里 `shell-termux` / `bash-sandbox` / `permission` 三行在场，且 `shell-termux` 不得是 `disabled` | `adb shell run-as com.termux sh -c` 调设备内 node 跑 `--dump-config` 并 `cat` 结果 | `pwsh scripts/t0-check.ps1 -Serial <s>` | ① 禁用判定正则写错（可疑点 4）→ 对「被禁」假绿；② 只在 `shell-termux` 后 200 字符窗口内找 `disabled`，dump 排版一变即漏；③ `matrix()` 行匹配是纯子串，插件改名可能误命中 | 设备内 Termux 形态引擎在位（`/data/data/com.termux/files/usr/lib/node_modules/@deepseek-ai/dsh`） |
- [B03] | `scripts/e2e-phone-test.ps1` | 旧 RPC 端到端：`session.create` → `session.prompt`（让模型跑 bash echo/uname）→ 轮询 `session.history` 最多 120s | 纯宿主侧 HTTP，不接 adb：要求操作者事先把宿主端口转发好 | 无参数；`$base` 写死 `http://127.0.0.1:3081`，请求体落到 `D:\coding\dsh-mobile\.deploy-tmp` | ① 点号 wire + 旧端口 3081，而现行文档口径是 `forward 23080→3080`（`docs/AGENTS/build-and-env.md:60#expect=**%E6%A8%A1%E5%9E%8B%E7%9B%AE%E5%BD%95%E8%B7%A8%20job%20%E4%BA%A4%E6%8E%A5%EF%BC%88%E5%B7%B2%E9%9A%8F%E6%8F%92%E4%BB%B6%E9%80%80%E5%BD%B9%E5%A4%B1%E6%95%88%EF%BC%89**%EF%BC%9A%E8%AF%A5%E4%BA%A4%E6%8E%A5%E6%9B%BE%E4%B8%BA%E5%B7%B2%E9%80%80%E5%BD%B9%E7%9A%84%E8%83%BD%E5%8A%9B%E5%8F%91%E7%8E%B0%E6%8F%92%E4%BB%B6%E7%94%9F%E6%88%90`）且 `/api` 需 `EngineAuth` cookie（`历史 BRIDGE-API 副本（当前契约见§6 K04）`）→ 大概率直接被拒（未证实，本轮未实跑）；② 脚本内无 serial / pkg 参数，无法在多设备上选择；③ 轮询结束不判「有没有拿到回复」，只看最后一条事件类型 | 宿主转发在位 + 引擎 cookie；同目录 `scripts/dsh-agent-chat.ps1` 才是 0.13.3+ 的斜杠 wire 版本（它自己 `:4` 就写明本脚本是旧 wire 旧端口），新验收优先用它 |
- [B03] *CDP 与 adb 的能力边界对照
- [B03] | 套件 | 走 CDP 的断言（DOM / devtools） | 走 adb 的断言（含系统读） | 有 adb 用户级操作（input / screencap / uiautomator / logcat）？ |
- [B03] |---|---|---|---|
- [B03] | `verify-webview-015.mjs` | 全部 39 条：DOM 锚点与 `getComputedStyle`、`window.__dshBoot__` 名册、`new Function` 逐段解析内联脚本、polyfill 活性与迭代器助手、`window.__dshBack*` 层栈读写、`androidBridge` 方法在场性 | 无（adb 只在命令行注释里手工建 forward） | 无 |
- [B03] | `verify-state-sync.mjs` | 观测量：`hasAllFilesAccess` / `getOverlayEnabled` / `getImmersiveMode` / `getDevLogEnabled` / `a11yStatus` 的 getter 回读 | 真源改写与进程控制：`appops set/get`、`settings put/get/delete`、`am force-stop` / `am start -W`、`run-as` 改 shared_prefs XML、`pidof`、`forward`、`get-state` | 无（不点屏、不截图、不读 logcat） |
- [B03] | `verify-browser-host.mjs` | 全部：主页面 + 隔离 target 两条 ws 的 `Runtime.evaluate`（视口几何、UA/platform/touch/screen/media query、无桥断言） | 无 | 无 |
- [B03] | `verify-browser-panel.mjs` | 全部：面板状态机（created/visible/tabs/pageGeneration/loadState/reason/title/ownerSessionId）与保活 | 无（`--serial` 被丢弃） | 无 |
- [B03] | `verify-vdisplay-viewer.mjs` | 页面 DOM（`data-testid=vdisplay-stage`、`data-sidebar-right-expand`、舞台矩形）与桥状态（screens/viewers/select/bounds） | `dumpsys display` 一条（仅在 `--serial` 给定时）复核 `type VIRTUAL` 与包名 | 无（虚拟屏画面本身没截图；坑 147 已说明 `screencap -d` 必失败） |
- [B03] | `verify-vdisplay-float.mjs` | 全部：浮窗桥移除与档位的 get/set 往返、`screens[].selectable/reason`、`forceDestroyVdisplay` | 无（`--serial` 被丢弃） | 无 |
- [B03] | `verify-engine-log-copy.mjs` | 无 | 全部：`run-as stat/cat` 读 `engine.log` 与 `.1..5`、本地复算 sha256 与脱敏必要性 | 无（UI 剪贴板项明确留给人工） |
- [B03] *缺口结论（当前哪些验收面只有 CDP、完全没有 adb 用户级操作）
- [B03] 7 个套件一个都没有执行 `input tap/swipe/text/keyevent`、`exec-out screencap`、`uiautomator dump`、`logcat -d`。`grep -c` 实算：`screencap` = 0、`input tap` = 0、`uiautomator` = 0（七个文件逐个统计）。全仓 `scripts/` 下唯一带这些原语的脚本是 `scripts/e2e-provider-ui.ps1`（`Shot` `:31-36`、`Tap` `:38-43`、`TypeText` `:45-50`），而它不在本套件清单里。
- [B03] 因此「用户看得见 / 摸得到」这一整面只有 CDP 断言，没有任何脚本化的设备证据，具体缺口（对应 `docs/AGENTS/emulator-test-protocol.md:29-42` 的必须双轨清单）：移动顶栏 / 抽屉 / 侧栏开关是否真能点到且不互相遮挡；虚拟屏 viewer 舞台在真实屏幕上的位置、缩放与遮挡（坑 50 的教训：几何缺陷只有截图能发现）；浏览器面板地址栏与隔离页的可见结果；错误页呈现（脚本只断言 `loadState=error` 与 `reason` 字段，没断言用户看到的页面）；浮窗 / 光环 / 通知与通知内应答；返回网关的逐级返回手势。
- [B03] 替代路径只有两条，都不在套件里：① `docs/AGENTS/emulator-test-protocol.md:61-90` 的「B 轨原语」是一段人工复制粘贴清单（截图 + `input` + `uiautomator dump` + logcat），落在 PR 描述的手工结论表里；② 会话内的 MCP 封装 `android_ui_describe` / `android_ui_resolve` / `android_ui_tap` / `android_screenshot`（协议文档 `:79-80` 注明底层就是上面几条命令，但证据仍要落盘成文件）。两者都不产出「每轮可复现、可归档」的脚本证据，PR 里的「功能完好」目前靠人自觉。
- [B03] 判据原文（`docs/AGENTS/emulator-test-protocol.md:4`）：只跑 CDP 不算验收；`:121-122` 规定 pass 的充要条件是 A 轨全绿且 B 轨每步截图与预期一致，缺任一轨即「未验收」。

## 4. 耦合矩阵（块 → 块）
| B02 | K01 | 浏览器语法下限门禁守入口 chunk 语法，防老内核 WebView 解析期失败导致首屏纯白 | scripts/check-browser-syntax-floor.mjs#checkChainWiring@a979d3e8 |


| 从 | 到 | 关系 | 证据 |
|---|---|---|---|
| K01 | 引擎进程与快照面 | EngineStartFlow 在工作线程调 refreshSnapshot/startEngine/engineProcessAlive，Activity 侧只传 Activity 与 pickToken | `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:417#expect=%2F%2F%20%E5%A4%8D%E7%94%A8%E5%8D%B3%E9%87%8D%E8%BD%BD%E7%8E%AF%E3%80%82latch%20%E6%98%AF%E7%8B%AC%E7%AB%8B%E7%9A%84%E3%80%81%E5%8F%AA%E6%9C%89%E7%94%A8%E6%88%B7%E6%98%BE%E5%BC%8F%E5%8A%A8%E4%BD%9C%E6%89%8D%E8%A7%A3%E9%99%A4%E7%9A%84%E9%97%B8%E9%97%A8%E3%80%82` |
| K01 | 快照事务（跨进程真源） | 0.14.8 P1：启动请求与安全模式重启都不得在刷新窗口内被静默丢弃。判据 = 事务 journal（`SnapshotTransaction.readMarker(filesDir)`，跨进程）而不是本 Activity 实例的内存态所有权；`start()`/`restart()` 的 destroyed 与 running 必须分开处置，安全模式重启在**停旧引擎之前**先判事务 | `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:938#expect=%2F%2F%20%E7%9B%B8%E4%BD%8D%E5%B7%B2%E7%94%B1%E6%9C%AC%E5%87%BD%E6%95%B0%E5%85%A5%E5%8F%A3%E5%88%87%E5%88%B0%20Starting%EF%BC%88%E5%90%AF%E5%8A%A8%E5%8D%B3%E6%9C%89%E5%8F%8D%E9%A6%88%EF%BC%89%EF%BC%8C%E8%BF%99%E9%87%8C%E4%B8%8D%E5%86%8D%E9%87%8D%E5%A4%8D%E5%88%87%E6%8D%A2%E2%80%94%E2%80%94`；`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:259#expect=SnapshotFs.deletePath%28refreshLedgerFile%28%29%29` |
| K01 | 引擎鉴权与探活 | 首屏 cookie 注入进程级 CookieManager，探活结果决定 showWeb/showGuide 分流 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:120#expect=android.webkit.CookieManager.getInstance().setCookie(EngineProbe.ENGINE_URL,%20cookie)` |
| K01 | 前台服务与看门狗 | startEngineService 挂载前台服务，回撤阈值取 WatchdogV2.effectiveFailureCount | `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:745#expect=%2F%2F%20%E6%8A%A2%E4%B8%8D%E5%88%B0%E6%89%80%E6%9C%89%E6%9D%83%E6%9C%89%E4%B8%A4%E7%A7%8D%E5%8E%9F%E5%9B%A0%EF%BC%8C**%E5%BF%85%E9%A1%BB%E5%88%86%E5%BC%80**%EF%BC%88%E5%AE%9A%E4%BD%8D%E6%8A%A5%E5%91%8A%20%C2%A72.3%EF%BC%89%EF%BC%9Adestroyed%20%E6%98%AF%E7%94%9F%E5%91%BD%E5%91%A8%E6%9C%9F%E7%BB%88%E7%BB%93%EF%BC%8C` |
| K01 | 诊断落盘 | 启动分段、引导页 stall、HTTP/TLS/渲染进程错误全部经 LogCollector 写壳侧自有文件 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1769#expect=LogCollector.writeBootDiag(` |
| K01 | 沉浸式与开发者日志真源 | onCreate/onWindowFocusChanged 读 ImmersiveMode，onResume 读 DevLogControl（单一真源，壳侧不再持第二份） | app/src/main/java/com/dsharnessmobile/shell/WebUiChrome.kt:19 |
| K01 | 隔离浏览器舞台 | onCreate 建 BrowserHost 并挂 BrowserHostHolder，onPause/onDestroy 暂停与销毁 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:806#expect=browserHost%20%3D%20BrowserHost(this,%20root,%20webView)` |
| K01 | 虚拟屏舞台 | onStart/onStop 决定查看器接管与分离，并起停 2 分钟空闲回收定时器 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1310#expect=if%20(%3A%3AvdisplayHost.isInitialized)%20vdisplayHost.reattach()` |
| K01 | 悬浮球服务 | onResume 挂 frameConsumer 并补启 OverlayService，跳转经 NEW_TASK 加 SINGLE_TOP 回本 Activity | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1145#expect=OverlayService.frameConsumer%20%3D%20%7B%20js%20-%3E` |
| K01 | 无障碍控制面 | webViewRef 进程级持有主 WebView，控制服务拿到 null 即回页面不在场 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:319#expect=internal%20var%20webViewRef%3A%20WebView%3F%20%3D%20null` |
| K01 | 引擎侧页面契约 | onConsoleMessage 消费 dsh-boot-ready 与 dsh-boot-stall 两个前缀，判据由页面侧 readyWatch 发布 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1893#expect=override%20fun%20onConsoleMessage(message%3A%20ConsoleMessage)%3A%20Boolean%20%7B` |
| K01 | 来件与选择器 | onCreate 投递 VIEW/SEND 来件，桥回调接 DirectoryPickerController/MediaPickController/FileIncoming | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1976#expect=onPickRequest%20%3D%20%7B%20callbackId%20-%3E%20dirPickerController.pickDirectoryWithPermissionCheck(callbackId)%20%7D,` |
| K01 | 快照与更新面 | 启动流刷新内嵌快照并处理失败。引导页按钮检查 APK 更新，快照中断交给 SnapshotTransaction 恢复 | `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:979#expect=val%20ok%20%3D%20activity.engineManager.refreshSnapshot(`、`GuidePageRenderer.kt:924#expect=private%20fun%20onCheckButton()%20%7B`、`EngineStartFlow.kt:1604#expect=private%20fun%20reportSnapshotRefreshFailure(generation%3A%20Long)%20%7B` |
| K01 | APK 更新动作 | 检查按钮与下载按钮**各自独立**（可用性相同、语义分离），与管理中心/设置页那一行**读同一份**状态（`ApkUpdateController`，Activity 作用域）；动作经唯一桥入口 `AndroidBridge.apkUpdate(action=status\|check\|install)` 发起，**不占用相位与主按钮**，且壳侧对 `window.__dshBridge` 写入面为 0 | app/src/main/java/com/dsharnessmobile/shell/ApkUpdateAction.kt:245 |
| K01 | 内置控制台 | 引导页与控制台按钮 START ConsoleActivity，其 ConsoleSession 用与引擎同源的 shellEnv 起快照 bash，并叠加 ConsoleTerminalEnv 的 TERM/TERMINFO/VIMRUNTIME（缺这三个 TUI 一律起不来） | app/src/main/java/com/dsharnessmobile/shell/ConsoleSession.kt#ConsoleSession@040bee0c |
| K01 | 软件源切换 | 管理中心「软件源」行经 SourceSettings 双写 sources.list 与 chosen_mirrors，再跑 apt-get update 验证；失败按备份回滚（退出码不足以判成败） | `app/src/main/java/com/dsharnessmobile/shell/SourceSettings.kt:72#expect=val%20prefix%20%3D%20engine.usrDir` |
| K01 | 系统外部角色 | BootReceiver 接 ACTION_BOOT_COMPLETED 决定是否自启前台服务，分享面板经 VIEW/SEND 进本 Activity | app/src/main/java/com/dsharnessmobile/shell/BootReceiver.kt:24 |
| K02 | K01 | 启动全程用引导页阶段承载文案，成功才切 WebUI | EngineStartFlow.kt:540#expect=UpdateManager(activity).checkAndApply%20%7B%20st%20-%3E
| K02 | K03 | 刷新期禁启动、事务恢复、update-pending 健康 3 拍才删 usr-old 三处握手；刷新窗口内的启动请求**不得静默丢弃**（0.14.8 P1）：`start()`/`restart()` 拿不到世代所有权时按 destroyed/running 分开处置，running 走 boot-fail 留痕 + 有界等待后自动续跑；安全模式重启在停旧引擎前先判事务 journal | `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:1632#expect=return%20runSingleEngineLaunch(transactionStateLock%2C%20STARTING%2C%20snapshotRefreshing)%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:1582#expect=%2F%2F%20%E5%AE%A1%E8%AE%A1%20%C2%A76.1%20%E5%90%8C%E6%89%B9%EF%BC%9A%E8%BF%99%E4%B8%80%E6%AE%B5%E7%9A%84%E8%80%97%E6%97%B6%E8%BF%9B%20perf%20%E6%8E%A2%E9%92%88%EF%BC%88%E5%BF%AB%E8%B7%AF%E5%BE%84%E5%91%BD%E4%B8%AD%E6%97%B6%E5%BA%94%E6%98%BE%E8%91%97%E4%BD%8E%E4%BA%8E%E5%86%85%E5%AE%B9%E6%AF%94%E5%AF%B9%E8%B7%AF%E5%BE%84%EF%BC%89%E3%80%82`；`app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:938#expect=%2F%2F%20%E7%9B%B8%E4%BD%8D%E5%B7%B2%E7%94%B1%E6%9C%AC%E5%87%BD%E6%95%B0%E5%85%A5%E5%8F%A3%E5%88%87%E5%88%B0%20Starting%EF%BC%88%E5%90%AF%E5%8A%A8%E5%8D%B3%E6%9C%89%E5%8F%8D%E9%A6%88%EF%BC%89%EF%BC%8C%E8%BF%99%E9%87%8C%E4%B8%8D%E5%86%8D%E9%87%8D%E5%A4%8D%E5%88%87%E6%8D%A2%E2%80%94%E2%80%94`、`app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:2165#expect=%22%20running%3D%22%20%2B%20state.get().running%20%2B` |
| K02 | UpdateManager | .update-pending/.update-pending-at 与 usr-old 的生产者 | `UpdateManager.kt:119#expect=val%20actual%20%3D%20sha256(archive)` |
| K02 | UndoGate | 生产服务关闭自动 Undo。慢响应只提示用户，手动急救仍可用 | `app/src/main/java/com/dsharnessmobile/shell/EngineService.kt:452#expect=%2F%2F%20UndoGate%20%E7%B1%BB%E4%BF%9D%E7%95%99%E4%B8%BA%E5%8E%86%E5%8F%B2%E5%AE%9E%E7%8E%B0%EF%BC%8C%E6%89%8B%E5%8A%A8%E6%80%A5%E6%95%91%E5%85%A5%E5%8F%A3%E4%B8%8D%E5%8F%97%E5%BD%B1%E5%93%8D%E3%80%82`、`EngineService.kt:476#expect=WatchdogV2.TickAction.UNDO%20-%3E%20Unit` |
| K02 | 通知链 NotifyStore/NotifyCenter | 同一异步任务先消费通知文件，再按条件检查旧标记，重复请求合并 | `EngineService.kt:378#expect=drain%20%3D%20%7B%20NotifyStore.drainTick(this)%20%7D,`、`NotifyStore.kt:453#expect=heartbeat(app%2C%20trigger%2C%20from%2C%20len)` |
| K02 | 原生控制宿主 NativeControlRuntime | 随前台引擎服务起停，a11y 关着也能承载浏览器与虚拟屏计划；宿主独立于 Node 生命周期 | `app/src/main/java/com/dsharnessmobile/shell/EngineService.kt:50#expect=override%20fun%20onCreate()%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlRuntime.kt:24#expect=fun%20ensureStarted(context%3A%20Context)%20%7B` |
| K02 | ConsoleSession | 复用 usrDir 与 shellEnv 起交互 shell，不起第二个引擎；启动参数走单片描述 DSH_CONSOLE_LAUNCH；真 PTY 输出原样转发给页面 xterm 渲染，仅非 PTY 降级经 ConsoleAnsiStripper 剥离。销毁先切代，后台发送 kill 与等待退出共用 500 毫秒 | app/src/main/java/com/dsharnessmobile/shell/ConsoleSession.kt#ConsoleSession@040bee0c、`app/src/main/java/com/dsharnessmobile/shell/ConsoleShellOverride.kt:39#expect=internal%20data%20class%20ConsoleShellOverride(` |
| K02 | 门禁 check-boot-budget | files/boot-segments.log 是该门禁的唯一产物 | `LogCollector.kt:470#expect=private%20fun%20emitBootSegments(ctx%3A%20Context%2C%20note%3A%20String)%20%7B` |
| K03 | 引导与启动 | refreshSnapshot 的进度/失败文案与恢复前置由启动流拉起，刷新期 snapshotRefreshing 闸门禁止拉引擎 | `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:439#expect=internal%20val%20clientPluginFailureIds%3A%20List%3CString%3E%20get()%20%3D%20clientPluginFailureReasonIds` |
| K03 | 引擎探活与看门狗 | 按实际探活结果驱动 .update-pending 的 usr-old 确认或回退，只有本代服务可以提交 | `app/src/main/java/com/dsharnessmobile/shell/EngineService.kt:448#expect=feedProbe%20%3D%20%7B%20healthy%20-%3E%20if%20(isEpochCurrent(epoch))%20engineManager.onEngineProbe(healthy)%20%7D` |
| K03 | 引擎总管 EngineManager | 事务/残渣/空间的调用方，也是 usr、home、.snapshot-fingerprint 的持有者 | `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:151#expect=%2F%2A%2A%20Read%20once%20per%20manager%3B%20missing%2Finvalid%20metadata%20is%20an%20explicit%20packaging%20failure%2C%20not%20freshness.%20%2A%2F` |
| K03 | 构建与发布 | 内嵌 assets/snapshot.tar.xz 与 snapshot.sha256 是首次解压与刷新两条路径的唯一输入，指纹翻转是刷新触发条件 | `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3531#expect=private%20const%20val%20BUNDLED_SNAPSHOT_ASSET%20%3D%20%22snapshot.tar.xz%22` |
| K03 | 插件注入层 | profiles 的 package.json 与 cordis.patch.yml 决定引擎实际挂载集，工厂 disabled 语义与退役清理以 FactoryProfilePatch 为权威 | `app/src/main/java/com/dsharnessmobile/shell/FactoryProfilePatch.kt:84#expect=internal%20fun%20retiredRemovalReport(before%3A%20Set%3CString%3E%2C%20after%3A%20Set%3CString%3E%2C%20backupName%3A%20String)%3A%20String%3F%20%7B` |
| K03 | 交互面 MainActivity | DownloadSaver 由 WebView 下载/外链回调拉起，回执经 window.__dshExportResult 回灌页面 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1871#expect=webView.setDownloadListener%20%7B%20url,%20_userAgent,%20contentDisposition,%20_mimeType,%20_contentLength%20-%3E` |
| K03 | EngineAuth | DownloadSaver 下载引擎同源 URL 时附加鉴权并做一次 401 自愈重试 | app/src/main/java/com/dsharnessmobile/shell/DownloadSaver.kt:101 |
| K03 | 开发选项与诊断 | boot-fail.log、update-status.txt 与 diagnostics 镜像目录是本块失败终态的落盘点 | `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:245#expect=lastRefreshFailureCode%20%3D%20problem.failureCode` |
| K03 | 公共导出目录供给 | Documents/dshdata 的创建与**结果记账**（`status|trigger|epochMs|detail` 落在私有目录）；触发点经 onCreate/onResume 与「引擎是否在跑」解耦，且除 OK 外每轮都重试——旧实现只从 startEngine()/shellEnv() 进入，引擎活着早退就永远不再供给（0.14.1 用户反馈：Documents 下一直没有 dshdata）。存储 chip 的判据取该结果，只有 OK 才显示「已就绪」；授权路线按 SDK 分流（API<30 无 All Files Access，改请求运行时 READ/WRITE） | `app/src/main/java/com/dsharnessmobile/shell/PublicRepoProvision.kt:1`、`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:1454#expect=internal%20fun%20provisionPublicRepo(trigger%3A%20String)%3A%20PublicRepoStatus%20%7B`、`MainActivity.kt:1219#expect=internal%20fun%20provisionPublicRepoAndRefreshChip(trigger%3A%20String)%20%7B` |
| K04 | 引导与启动 | MainActivity/EngineService 是桥与控制承载的唯一安装与起停点（EngineAuth.initContext 必须先于装桥） | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:702#expect=EngineAuth.initContext(this)` |
| K04 | 交互面 | 主 WebView 的 addJavascriptInterface 是桥方法唯一暴露点，页面侧类型面在 dsh-client-ui-responsive/src/client/android-bridge.ts | app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#onCreate@4ef93ee2 |
| K04 | 无障碍控制面 | Rust 计划把语义与输入类 op 交给 `NativeA11yExecution`，无障碍缺席时由适配回结构化拒绝 `a11y-offline` | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeA11yExecution.kt:31#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` |
| K04 | 插件面 | phone-control 的会话门与单次 execute 在 `native-bridge.ts`；帧协议与端点由 `native-client.ts` 与壳侧 `NativeControlFrames` 同源 | `plugins/dsh-android-phone-control/src/native-bridge.ts#createPhoneControlBridge@2ccdc8ac` |
| K04 | 快照与更新 | UndoGate 调急救 CLI 按壳侧 known-good ID 回撤并把现场镜像到共享目录；成功回滚后复位看门狗锁存 | `app/src/main/java/com/dsharnessmobile/shell/UndoGate.kt:407-674#expect=*%20%E8%90%BD%E4%B8%80%E6%9D%A1%E9%97%B8%E9%97%A8%E8%A7%82%E6%B5%8B%EF%BC%88best-effort%EF%BC%8C%E7%BB%9D%E4%B8%8D%E6%8A%9B%EF%BC%89%E3%80%82**%E4%B8%8D%E7%BB%8F%20DevLogPrefs%20%E9%97%B8%E9%97%A8**%E2%80%94%E2%80%94%E5%AE%83%E5%BF%85%E9%A1%BB%E5%9C%A8%E9%BB%98%E8%AE%A4%E9%85%8D%E7%BD%AE%E4%B8%8B%E5%8F%AF%E8%A7%81%E3%80%82` |
| K04 | 日志与诊断 | EngineAuth 只输出脱敏状态行；UndoGate 另立不受 DevLogPrefs 闸门的 undo-gate.log | app/src/main/java/com/dsharnessmobile/shell/`UndoGate.kt:224#expect=GateDecision.ARM%20-%3E%20%7B` |
| K04 | 门禁与测试 | check-bridge-symmetry 守页面/壳两侧方法对称，check-control-ops 守 op 登记面，跨语言 fixture 守协议 V2 | scripts/check-bridge-symmetry.mjs:1 |
| K04 | 构建与发布 | app/build.gradle.kts 的单测依赖决定 jsString 类缺陷的判据落在哪个 org.json 实现上 | `app/build.gradle.kts:288#expect=testImplementation(%22org.json%3Ajson%3A20240303%22)` |
| K05 | K04 | 计划的 op 名与 args 里的 screenId、generation 由 Rust 控制器编解码；壳侧只按计划执行 a11y op，不再有轮询与回填队列 | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeA11yExecution.kt:31#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C`、`app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlFrames.kt` |
| K05 | K06 | a11y 计划失败后可由 Rust 改选 Shizuku 后端写入真实屏聚焦编辑器；授权与执行归 K06 的低层通道 | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuExecution.kt#execute@d8925460)%20-%3E%20Boolean%2C` |
| K05 | 手机工具面 phone-control | 文本与节点操作由 phone-control 注册并换成原生 execute；没有输入法广播、没有 nonce 文件，也不切换用户键盘 | `plugins/dsh-android-phone-control/src/index.ts:49#expect=export%20function%20registerPhoneControlTools(ctx%3A%20Context%2C%20bridge%3A%20PhoneControlBridge)%20%7B` |
| K05 | 截屏交付面 | 原始帧经 Rust 编码后交 `native-image-delivery.ts` 校验附件服务、字节上限与 screenId 一致性 | `plugins/dsh-android-phone-control/src/native-image-delivery.ts:364#expect=export%20async%20function%20runNativeImage(` |
| K05 | MainActivity | 自有 WebView 的 DOM 读取改由 `NativeAppWebViewExecution` 计划执行，不再有无障碍服务分支；渲染面仍是 `MainActivity.webViewRef` | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeAppWebViewExecution.kt:1#expect=package%20com.dsharnessmobile.shell.nativecontrol` |
| K06 | 手机工具面 phone-control | 当前注册面不含 `shExec/shPull/shPush/shRemove`；privileged shell 的完整迁移尚未完成，不能按「工具可用」理解 | `plugins/dsh-android-phone-control/src/index.ts:49#expect=export%20function%20registerPhoneControlTools(ctx%3A%20Context%2C%20bridge%3A%20PhoneControlBridge)%20%7B` |
| K06 | 原生特权准入 | 特权 shell 的执行点复查由 Rust `shell_policy.rs` 判定，再由 `NativePrivilegeExecution` 紧邻调用前复查 `authorize`；旧 `ShellOps.scopeDenied` 已随文件删除 | `native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePrivilegeExecution.kt:52#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` |
| K06 | Root lease/fence | 真正 UID0 派发前仍要过 `RootExecutionFence` 与 `RootMaintenanceLease`；它不在手机工具面内，经修复与维护入口触达 | `app/src/main/java/com/dsharnessmobile/shell/RootAccess.kt:271#expect=private%20fun%20execPrivileged(context%3A%20Context%2C%20command%3A%20String%2C%20timeoutMs%3A%20Int%2C%20requireAiGrant%3A%20Boolean%2C`、`app/src/main/java/com/dsharnessmobile/shell/RootExecutionFence.kt` |
| K06 | 无障碍控制面 DeviceControlService | 现在只保留系统绑定、`nativePlatformService` 与共享文件令牌；语义与范围执行已移入原生适配 | `app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt:96#expect=internal%20fun%20nativePlatformService()%3A%20AccessibilityService%3F%20%3D%20instance` |
| K06 | 虚拟屏注册表 VdisplayController | displayId 与 SF token 两个 id 空间的真源；屏幕范围复查由原生计划与 `ScreenScopePrefs` 共同承担 | `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:200#expect=internal%20fun%20nativeDisplayAllocations()%3A%20List%3CNativeDisplayAllocation%3E%20%3D%20synchronized(lock)%20%7B` |
| K06 | 页面桥 AndroidBridge/MainActivity | 范围写面、外部打开、配置导入导出、来件 intent 的接线点 | app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#consumeNotifyRoute@b43015db |
| K06 | 引擎 file-open 插件 | 来件经 POST /api/android/file-incoming 建立强制新会话草稿 | `app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:716#expect=return%20body.toString()` |
| K06 | 审计块 ControlAudit | 拒绝与执行回执均由原生链记账；旧 `ShellOps.flush` 的 `sh*` 落账点已删除 | `app/src/main/java/com/dsharnessmobile/shell/ControlAudit.kt:33#expect=object%20ControlAudit%20%7B` |
| K06 | 构建门禁块 | check-bounded-io 与壳侧屏幕范围 fixture 生成器约束本块形态；check-control-ops 的旧六面登记已随 `DeviceControlService.handle` 与 `control-policy.ts` 删除而失效，需主线程换判据 | `scripts/check-bounded-io.mjs:179#expect=export%20function%20scanSource(raw)%20%7B` |
| K06 | 引擎启动流 EngineStartFlow | 引擎就绪时补投待发来件，闭合冷启动竞态 | `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:603#expect=%7D%20catch%20(t%3A%20Throwable)%20%7B` |
| K07 | ShizukuTransport | 旧版 Shizuku 建屏分支调用 ensureBound，托管 CUA 自有屏直接由 DisplayManager 分配。特权输入、拉起与 SF token 反查仍需独立授权 | `VdisplayController.kt:462#expect=val%20bound%20%3D%20ShizukuTransport.ensureBound(appContext)` |
| K07 | K06 ScreenScope | `VdisplayController` 在固定 argv 执行前复查 `ScreenScopePrefs`；显式 target 直接解析，不得被 selected 覆盖 | `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:650#expect=internal%20fun%20executeAuthorized(` |
| K07 | K05 | 原生计划用 `displayIdForAlias` 把 `virtual-N` 解析成动态 displayId，再钉给 a11y 取树与截屏 | `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:178#expect=fun%20displayIdForAlias(alias%3A%20String%3F)%3A%20Int%3F%20%3D%20synchronized(lock)%20%7B` |
| K05 | K07 | （历史）屏幕范围门的 SF token 空间曾用 activeAliases 求交；现行范围判定在原生计划与 `ScreenScopePrefs`，`ShellOps.decideScreenCommand` 已删除 | `app/src/main/java/com/dsharnessmobile/shell/ScreenScope.kt:52#expect=object%20ScreenScopePrefs%20%7B` |
| K07 | K08 浏览器宿主 | 同一套「可信舞台几何 → 原生 SurfaceView」与无 catch 的 onMain 是两份同款实现 | app/src/main/java/com/dsharnessmobile/shell/VdisplayHost.kt:207 |
| K07 | MainActivity 生命周期 | 创建查看器宿主、onStart 回挂、onStop 释放查看器 Surface、onDestroy 拆宿主 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1348#expect=if%20(%3A%3AvdisplayHost.isInitialized)%20vdisplayHost.detachForBackground()` |
| K07 | 可信侧栏面板 | phone-control 每 2 秒轮询 vdisplayStatus 与 shizukuStatus，vdisplay 客户端每帧推 vdisplayBounds | dsh-client-ui-responsive/src/client/dev-section/phone-control.tsx#readOwnershipState@8ceef9e8 |
| K07 | 手机工具面 phone-control | vd 工具（create/destroy/status/launch）由 phone-control 注册，状态以原生 `vdInfo` 为准；旧 vdisplay 插件与 `status.ts` 已删除 | `plugins/dsh-android-phone-control/src/index.ts:49#expect=export%20function%20registerPhoneControlTools(ctx%3A%20Context%2C%20bridge%3A%20PhoneControlBridge)%20%7B` |
| K07 | 原生虚拟屏执行面 | vd 工具的计划由 `NativeVdisplayExecution` 绑定别名与 generation，再调 `VdisplayController.executeAuthorized`；`DeviceControlService` 已无 vd 分支 | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeVdisplayExecution.kt:35#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` |
| K08 | S01 | 面板每 300ms 下推 left/top/width/height/viewportWidth/viewportHeight/visible/session，壳侧据此切当前工作台并维持停画保鲜；面板用 status().ownerSessionId 做 foreign 判定 | `dsh-client-ui-responsive/src/client/mobile/native-browser-presentation.ts:62#expect=readonly%20clipsX%3A%20boolean`, :81 |
| K08 | P03 | op 面 14 条与回执字段 loadState/reason/blockedRequests/pageGeneration/tabId 一一对应；契约声明 platform/mobile 壳侧不读 | plugins/dsh-android-browser/src/contract.ts:42-58, :169 |
| K08 | 原生共享桥 | browser* op 经 `NativeSharedHostExecution` 到 `BrowserHost`；不再有轮询线程与设备控制队列 | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeSharedHostExecution.kt`、`plugins/dsh-android-bridge/src/native-shared-bridge.ts:20#expect=export%20const%20NATIVE_SHARED_BROWSER_OPS%20%3D%20%5B` |
| K08 | 引擎鉴权面 | 引擎鉴权 cookie 注入进程级 CookieManager，与隔离 WebView 同池，无清理入口 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#notifyRouteFailed@d49b9a37` |
| K08 | 门禁与测试 | check-control-ops 冻结 op 分支表；BrowserHostCleartextConsistencyTest 真调准入面并解析 NSC 守跨层同向；BrowserOverlayPolicyTest 守可见性纯函数 | app/src/test/java/com/dsharnessmobile/shell/BrowserHostCleartextConsistencyTest.kt:12-32 |
| K09 | K01 | MainActivity 注册/清除 frameConsumer、onResume 经 OverlayController.ensureStarted 补启、桥开关 λ、点球三击跳转回宿主 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1145#expect=OverlayService.frameConsumer%20%3D%20%7B%20js%20-%3E` |
| K09 | K10 | 报告栏内容取 NotifyStore.latestReportLine 并经 parseEntry 解析，不另造解析口径 | app/src/main/java/com/dsharnessmobile/shell/OverlayReport.kt:180 |
| K09 | K10 | K10 的默认 listener 反向调用 OverlayService.flashStatus 做应用内前台反馈 | `app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:172#expect=%2F**%20%E6%B8%A0%E9%81%93%E8%A2%AB%E7%94%A8%E6%88%B7%E9%99%8D%E7%BA%A7%20%E2%86%92%20%E8%AF%A5%E8%AF%AD%E4%B9%89%E5%8F%AA%E8%83%BD%E9%9D%99%E9%BB%98%EF%BC%88%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%98%BE%E7%A4%BA%E9%99%8D%E7%BA%A7%E6%96%87%E6%A1%88%EF%BC%89%E3%80%82%20*%2F` |
| K09 | K10 | 通知应答流 dsh-notify-responder 与本块 dsh-overlay-events 并行，首答者结算、另一方收 cancel | `app/src/main/java/com/dsharnessmobile/shell/NotifyBridge.kt:306#expect=%2F%2F%20%E7%94%A8%E6%88%B7%E9%9D%A2%E5%AF%B9%E3%80%8CApprove%20this%20plan%E3%80%8D%E5%8F%AA%E8%83%BD%E7%9B%B2%E6%89%B9%EF%BC%88N2%EF%BC%89%E3%80%82` |
| K09 | 引擎网关 | postRpc 走 POST /api/<method> 且应答走 POST /api/$events/result，均带 EngineAuth cookie 与 401 重试 | `OverlayService.kt:859#expect=internal%20fun%20postRpc%28method%3A%20String%2C%20payload%3A%20JSONObject%2C%20onResult%3A%20%28Int%2C%20String%29%20-%3E%20Unit%29%20%7B` |
| K09 | 引擎事件流 | MuxClient 消费 $events 的 ready/waterfall/emit/cancel 四类帧 | app/src/main/java/com/dsharnessmobile/shell/OverlayPanel.kt:85 |
| K09 | 引擎 live 文件 | FileObserver 消费 home/.dsh/.live.ndjson 的 tool_call/tool_result/turn_end | `app/src/main/java/com/dsharnessmobile/shell/OverlayLiveFeed.kt:35#expect=private%20fun%20liveFile%28%29%3A%20File%20%3D%20File%28File%28svc.filesDir%2C%20%22home%2F.dsh%22%29%2C%20%22.live.ndjson%22%29` |
| K09 | 宿主进程 | 非前台服务，存活依赖 EngineService 前台服务抬升进程优先级 | `app/src/main/AndroidManifest.xml:61#expect=android%3Aname%3D%22.OverlayService%22` |
| K10 | P01 | .notify.ndjson 的 kind / popup / outcomeLabel 是跨层唯一契约；引擎只写 todo 与 report，提问审批不走文件而走 WS waterfall | plugins/dsh-android-bridge/src/shared-notifications.ts#APPEND_BATCH_WINDOW_MS@b41a8815 |
| K10 | K09 | 同一 waterfall 由两条独立 $events 流各持 pending：首个应答者结算、另一方收 cancel；通知侧只提交单题答案，面板侧全量按序提交 | `app/src/main/java/com/dsharnessmobile/shell/NotifyBridge.kt:208#expect=when%20%28value.optString%28%22type%22%29%29%20%7B` |
| K10 | MainActivity | contentIntent 只拉起 Activity 并携带 dsh.notify.kind / dsh.notify.target，全仓无消费点且 MainActivity 无 onNewIntent，点击不会跳到对应会话 | app/src/main/java/com/dsharnessmobile/shell/`NotifyCenter.kt:826#expect=data%20class%20FormDecision(val%20degradeToSilent%3A%20Boolean%2C%20val%20keepPopup%3A%20Boolean%2C%20val%20note%3A%20String)`
| K10 | 设置页桥面 AndroidBridge | getNotifySetting / setNotifySetting 是 suppressForeground 与 cat.* 的唯一 UI 出入口，写后读回判定 applied | `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt:814#expect=fun%20getNotifySetting%28key%3A%20String%3F%29%3A%20String%20%3D%20trusted%20%7B%20onGetNotifySetting%28key%20%3F%3A%20%22%22%29%20%7D` |
| K10 | OverlayService | ShellListener 复用 flashStatus 做抑制/未授权/渠道降级的可见反馈，受 expanded 守卫限制 | `app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:156#expect=%2F**%20%E6%B8%A0%E9%81%93%E8%AF%B4%E6%98%8E%EF%BC%88%E8%B7%9F%E9%9A%8F%E8%AF%AD%E8%A8%80%EF%BC%89%E3%80%82%20*%2F` |
| K10 | WatchdogV2 | 旧信道 .task-done.ndjson 只做回退，且与通知共用 dsh-notify 偏好文件的两个偏移键 | `app/src/main/java/com/dsharnessmobile/shell/NotifyStore.kt:66#expect=private%20const%20val%20KEY_OFFSET%20%3D%20%22notify.offset%22` |
| K10 | OverlayReport | latestReportLine 窄接口供长按查看最近一次汇报，登记在投递判定之前 | `app/src/main/java/com/dsharnessmobile/shell/NotifyStore.kt:132#expect=fun%20latestReportLine()%3A%20String%3F%20%7B` |
| P01 | K04 | 共享浏览器桥与手机控制共用同一个私有 socket 端点，但 op 集严格分离：非 browser op 由共享桥明确拒绝 | `plugins/dsh-android-bridge/src/native-shared-bridge.ts:159#expect=export%20function%20createNativeSharedBridge(` |
| P01 | K05 | 共享桥不再承载 a11y op；无障碍计划改由 phone-control 经原生 socket 执行 | `plugins/dsh-android-phone-control/src/native-bridge.ts#createPhoneControlBridge@2ccdc8ac` |
| P01 | K06 | 共享桥不再承载 sh* op；特权执行面在 phone-control 的 `shExec/rootExec/termuxExec`，由 Rust 词法准入加 `NativePrivilegeExecution` 复查授权 | `native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePrivilegeExecution.kt:52#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` |
| P01 | P02 | android-bridge 先于 android-phone-control 装配，两者共享 `NativeClient` 帧协议但各自注册工具面 | `scripts/profile-web.cordis.patch.yml:1#expect=%23%20gateway%2Fclient%20%E7%94%B1%E7%BB%A7%E6%89%BF%E7%9A%84%20base%2Ftypert-gateway%20%E5%94%AF%E4%B8%80%E8%A1%8C%E6%8F%90%E4%BE%9B%EF%BC%8C%E4%B8%8D%E5%9C%A8%E6%AD%A4%E9%87%8D%E5%A4%8D%20insert%E3%80%82` |
| P01 | P03 | 浏览器 op 经共享桥单次 execute，不再与设备 op 共用单槽队列 | `plugins/dsh-android-bridge/src/native-shared-bridge.ts:20#expect=export%20const%20NATIVE_SHARED_BROWSER_OPS%20%3D%20%5B` |
| P01 | K07 虚拟屏宿主 | 共享桥不承载 vd op；虚拟屏由 phone-control 的原生计划执行 | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeVdisplayExecution.kt:35#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` |
| P01 | K10 通知中心 | 通知投影与共享文件路由鉴权仍在 bridge；.notify.ndjson 的 kind/report/todo 与 popup 是跨层唯一契约 | `plugins/dsh-android-bridge/src/shared-notifications.ts#APPEND_BATCH_WINDOW_MS@b41a8815` |
| P01 | 壳侧 prefs 写端 | 屏幕范围与共享文件令牌由壳侧 `ScreenScopePrefs`/`DeviceControlService.token` 写，插件只读；旧 a11y 心跳键已随队列退役 | `app/src/main/java/com/dsharnessmobile/shell/ScreenScope.kt:52#expect=object%20ScreenScopePrefs%20%7B` |
| P01 | P04 | file-open 的来件 exact 路由复用同一枚共享文件令牌与 `authorizeMobileRoute`，不另造令牌方案 | `plugins/dsh-android-file-open/src/route-auth.ts:2#expect=*%20Shared%20authorization%20facade%20for%20file-incoming%20exact%20routes.` |
| P01 | 门禁链 | check-tool-surface-budget 从工具注册面推导初始可见集；屏幕范围跨语言 fixture 仍守壳侧 `ShellOps` 的判据 | `scripts/check-tool-surface-budget.mjs:1#expect=%23!%2Fusr%2Fbin%2Fenv%20node` |
| P02 | 授权桥 | phone-control 校验可信会话。托管 CUA 复查实时权限档位与本次操作许可，旧版和隔离入口要求 danger-full-access。服务缺失则拒绝 | `plugins/dsh-android-phone-control/src/native-bridge.ts#createPhoneControlBridge@2ccdc8ac` |
| P02 | 无障碍执行面 | a11y 计划的快照、点击、输入、滚动、全局动作与截屏由 `NativeA11yExecution` 执行 | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeA11yExecution.kt:31#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` |
| P02 | 特权 shell 通道 | 注册面含 `shExec`（只读查询）、`rootExec`（独立 Root 授权）与 `termuxExec`（应用 UID Termux）；`shPull/shPush/shRemove` 未注册 | `native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`、`app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePrivilegeExecution.kt:52#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` |
| P02 | 虚拟屏执行面 | 别名枚举、虚拟屏坐标点击与跨屏拉起都由原生计划绑定 `virtual-N` 与 generation 后调控制器 | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeVdisplayExecution.kt:1#expect=package%20com.dsharnessmobile.shell.nativecontrol` |
| P02 | 屏幕范围偏好 | 每次调用由 Rust 读 `ScreenScopePrefs` 事实，默认 virtual-only，越界即结构化拒绝并给引导 | `app/src/main/java/com/dsharnessmobile/shell/ScreenScope.kt:52#expect=object%20ScreenScopePrefs%20%7B` |
| P02 | 工具输出契约 | defineTool 的 output.schema 与返回值受引擎整值校验，注册完整性由源码级门禁守 | `scripts/check-tool-output-schema.mjs:1#expect=%23!%2Fusr%2Fbin%2Fenv%20node` |
| P02 | 文本输入通道 | 聚焦编辑器由 Shizuku `ACTION_SET_TEXT` 写入并回读；节点目标走无障碍 `ACTION_SET_TEXT`。应用不注册输入法、不切换用户键盘 | `app/src/main/java/com/dsharnessmobile/shell/NativeShizukuEditor.kt:1#expect=package%20com.dsharnessmobile.shell` |
| P02 | 审计面 | 旧 manage 的 `priv.audit` 写 `files/audit/audit.ndjson`，与壳侧 `ControlAudit` 同路径同格式。manage 已退役，path 与格式约定仍是 `ControlAudit` 的事实面 | `app/src/main/java/com/dsharnessmobile/shell/ControlAudit.kt:1#expect=package%20com.dsharnessmobile.shell` |
| P02 | vdisplay 工具面 | 旧 manage 的失败文案把模型引到 `android_vdisplay_input` 与 `android_vdisplay_status`；manage 退役后 vd 输入由 phone-control 的原生计划承接 | `plugins/dsh-android-phone-control/src/index.ts:49#expect=export%20function%20registerPhoneControlTools(ctx%3A%20Context%2C%20bridge%3A%20PhoneControlBridge)%20%7B` |
| P02 | 引擎 WebView 面 | `android_web_dump` 读壳自有 WebView 而非设备屏，故不进设备屏 op 集；当前由 `NativeAppWebViewExecution` 按计划执行 | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeAppWebViewExecution.kt:1#expect=package%20com.dsharnessmobile.shell.nativecontrol` |
| P03 | K08 | 每个 browser_* 工具最终落到壳侧 BrowserHost 的 browser* op，loadState/title/reason 由它产出 | `plugins/dsh-android-browser/src/tools.ts:2#expect=*%20dsh-android-browser%20%E5%B7%A5%E5%85%B7%E9%9D%A2%EF%BC%9A%E6%8A%8A%20BROWSER_TOOLS%20%E5%A5%91%E7%BA%A6%E9%80%90%E6%9D%A1%E8%90%BD%E5%88%B0%E5%A3%B3%E4%BE%A7%20%60browser*%60%20%E6%8E%A7%E5%88%B6%20op%E3%80%82` |
| P03 | K08 | 浏览器 op 的可达性由 `NativeSharedHostExecution` 的 op 集决定；`DeviceControlService` 不再分发 browser op | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeSharedHostExecution.kt:1#expect=package%20com.dsharnessmobile.shell.nativecontrol` |
| P03 | K07 | vd 工具由原生计划落到 `VdisplayController`，状态真源与建销幂等都在壳侧 | `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeVdisplayExecution.kt:1#expect=package%20com.dsharnessmobile.shell.nativecontrol` |
| P03 | K07 | 面板两阶段契约：先 vdisplayBounds 落 bounds 记录，Surface 创建后再仲裁 attach；侧栏消费方在 `dsh-client-ui-responsive/src/client/virtual-screen/`，旧插件客户端已删除 | `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt#attachViewerSurface@51602e35` |
| P03 | 共享原生桥（dsh-android-bridge） | browser* 走共享桥的 `controlExec`，只接受 browser op；vd 与设备 op 不经这里 | `plugins/dsh-android-bridge/src/native-shared-bridge.ts:159#expect=export%20function%20createNativeSharedBridge(` |
| P03 | 注入层与侧栏面板（dsh-client-ui-responsive） | 浏览器面板与虚拟屏 Tab 经 androidBridge 直连壳侧，与插件共用同一 op 契约与 stage bounds 语义 | `dsh-client-ui-responsive/src/client/mobile/native-browser-presentation.ts:62#expect=readonly%20clipsX%3A%20boolean` |
| P03 | 测试与门禁 | 交付面由 output.schema 门禁（含 browser_* 夹具）、六面登记门禁与插件单测共同守住 | `scripts/check-tool-output-schema.mjs#VARIANTS@c53693e1` |
| P04 | 桥与鉴权 | 五条 file-incoming 与四条 env/runtime-cache 路由全部走 authorizeMobileRoute，令牌与共享文件路由同一枚；route-auth.ts 只是转发不复制 | `plugins/dsh-android-file-open/src/route-auth.ts:2#expect=*%20Shared%20authorization%20facade%20for%20file-incoming%20exact%20routes.` |
| P04 | 壳侧文件来件 FileIncoming | 壳把来件拷进 files/home/.dsh/workspaces/incoming 后 POST 本插件；两处元数据名（.sessions/.meta.ndjson/.pending-notify.ndjson/.tool-temp.ndjson）与 TTL/全清豁免面必须两侧对齐 | app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:32 |
| P04 | 客户端注入层 | 草稿链的公开元数据与 claim/content/complete、clean、runtime-cache scan/execute 全由页面驱动，页面是唯一的草稿消费者 | dsh-client-ui-responsive/src/client/mobile/incoming-draft.ts#IncomingDraftConsumer@3e347dd8 |
| P04 | 工具链表 dsh-shell-termux | PROBE_BINARIES/REQUIRED_TOOLCHAIN/TOOLCHAIN_REPRESENTATIVE 是工具链状态的单一来源，linux-env 不再维护第二份字面量 | dsh-shell-termux/src/index.ts:42 |
| P04 | 授权档位与共享路由 | 共享文件路由令牌与 bridge 服务同源（同一次读取），linux-env 自算的 deployedAdbTier 只作服务缺席兜底 | plugins/dsh-android-bridge/src/shared-notifications.ts#APPEND_BATCH_WINDOW_MS@b41a8815 |
| P04 | 会话与工作区服务 | 空白会话经 sessionController.create 铸 durable id，临时工作区经 workspaceRegistry.create/delete 自愈（复用 canonical 条目、删非 canonical 残留） | `plugins/dsh-android-file-open/src/index.ts:613#expect=function%20needsSession(item%3A%20IncomingItem)%3A%20boolean%20%7B` |
| P04 | 构建与快照装配 | 两个引擎侧插件靠 profile-web.cordis.patch.yml 的 insert 才被挂载；第三个插件 dsh-model-capability 已于 0.14.8 整体退役——它依赖的构建期生成物 lib/catalog-snapshot.json（曾使缺失即整段 engine-catalog 阶段禁用）随之消失 | `scripts/profile-web.cordis.patch.yml:94#expect=name%3A%20%27%40dsh-android%2Fdsh-android-linux-env%27` |
| P04 | 引擎鉴权与日志面 | 运行时缓存清理与当前代 engine.log 共享 files 域：删当前代即断 EngineAuth.tokenFromLog 的令牌链，因此只删历史代 | `plugins/dsh-android-linux-env/src/runtime-cache.ts:42#expect=export%20const%20CURRENT_ENGINE_LOG%20%3D%20'engine.log'` |
| S01 | K04 | 页面经 window.androidBridge 与 dshBackBridge 调壳侧桥面，页面类型面在 android-bridge.ts 与 back-stack.ts，壳侧实现在 AndroidBridge.kt 与 BackGate.kt | dsh-client-ui-responsive/src/client/android-bridge.ts#AndroidShellBridge@ed0b1ea1 |
| S01 | K04 | 壳侧 pushWebInsets 写 --dsh-android-system-* 与 --dsh-android-ime-bottom，注入层样式与键盘边界消费 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:2456#expect=private%20fun%20pushWebInsets` |
| S01 | K04 | Activity 经 window.__dshNavigationBack 请求当前文档消费，根级回执放行历史回退 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#configureWebView@b11d0bda`、`app/src/main/java/com/dsharnessmobile/shell/BackGate.kt:18#expect=const%20val%20DISPATCH_SCRIPT%3A` |
| S01 | K04 | 导出结果经 window.__dshExportResult 回传，页面转成 dsh:export-result 事件由 ExportResultDialog 呈现 | `app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#pushExportResult@eed63aec` |
| S01 | K04 | 页面看门狗与就绪快报经 console.error 前缀 [dsh-boot-stall] / [dsh-boot-ready] 上报，壳侧落 files/boot-diag.log | dsh-host-web-compat/lib/index.js:554#expect=r.declaredInjectEntries%3Ddecl%3B%20%2F%2F%20%5B%5D%20%3D%20%E5%9B%BE%E9%87%8C%E7%A1%AE%E5%AE%9E%E6%B2%A1%E6%9C%89%E5%A3%B0%E6%98%8E%20inject%20%E7%9A%84%E6%9D%A1%E7%9B%AE%EF%BC%88%E7%9C%9F%E5%80%BC%EF%BC%89` |
| S01 | 引擎侧 file-open 插件 | 来件草稿消费端轮询 /api/android/file-incoming 与 claim/content/complete，端点由该插件注册 | `plugins/dsh-android-file-open/src/index.ts:856#expect=return%20lease` |
| S01 | 引擎侧 linux-env 插件 | 开发者选项的运行时缓存面板读写 /api/android/runtime-cache/scan 与 execute | dsh-client-ui-responsive/src/client/dev-section/runtime-cache.tsx:91 |
| S01 | 引擎侧 linux-env 插件 | shell-termux 导出的 PROBE_BINARIES / REQUIRED_TOOLCHAIN / TOOLCHAIN_REPRESENTATIVE 被工具链状态的面板复用 | dsh-shell-termux/src/index.ts:39 |
| S01 | 门禁脚本 | 注入类缺陷三条防线之二由 smoke-injections.mjs 与 boot-watchdog.test.mjs 常驻，脚本与源码脱同步即整条红 | dsh-host-web-compat/scripts/`boot-watchdog.test.mjs:237#expect=%2F%2F%20%E5%88%A4%E6%8D%AE%E5%8F%96**%E6%B1%82%E5%80%BC%E5%90%8E**%E7%9A%84%E8%84%9A%E6%9C%AC%E4%BD%93%EF%BC%88%E6%BA%90%E7%A0%81%E5%88%87%E7%89%87%E6%B5%8B%E4%B8%8D%E5%87%BA%E6%A8%A1%E6%9D%BF%E4%B8%B2%E8%AF%AD%E4%B9%89%EF%BC%89%EF%BC%8C%E5%B9%B6%E5%9C%A8%20VM%20%E9%87%8C%E8%B7%91%E5%87%BA%E7%9C%9F%E5%AE%9E%E8%A1%8C%E4%B8%BA%EF%BC%9A` |
| S01 | 构建链 | 三个子仓由 profile-web.cordis.patch.yml 的 insert 行装载，快照构建只 pack 不 build | scripts/profile-web.cordis.patch.yml:7 |
| B01 | 门禁块 | 27 项门禁集在 check-release-gates.mjs 唯一声明，本地链逐条内联、发布链走聚合入口 --run --require | `scripts/check-release-gates.mjs#GATES@08ca1eb6-298#expect=const%20GATES%20%3D%20%5B` |
| B01 | 壳侧快照解压 | 归档软链与权限判据必须对齐设备侧 SnapshotExtractor 的沙箱边界，构建期净化是为了不让设备静默丢弃条目 | `scripts/build-snapshot-013.mjs:1059#expect=copyFileSync(entity%2C%20link)` |
| B01 | 插件源码与 vendor 固化面 | 注入内容取自 plugin-dirs.json 指向的插件目录与 vendor 固化副本，补丁由 apply-patches.mjs 施加 | scripts/plugin-dirs.json:1,`scripts/patches/apply-patches.mjs:1947#expect=%2F%2F%20%E4%B8%A4%E7%AB%99%E5%8D%A0%E4%BD%8D%E6%88%90%E5%8A%9F%E5%90%8E%E8%8B%A5%20rename%20%E5%A4%B1%E8%B4%A5%EF%BC%88IO%20%E9%94%99%2F%E6%9D%83%E9%99%90%EF%BC%89%EF%BC%8C%E5%BF%85%E9%A1%BB%20unlink%20%E5%9B%9E%E6%94%B6%E5%8D%A0%E4%BD%8D%EF%BC%88dshMobileReleaseClaim%EF%BC%89%E2%80%94%E2%80%94` |
| B01 | 补丁注册 | 本仓 scripts/patches/** 是登记与实现的唯一来源 | `scripts/check-patch-registry.mjs:17#expect=const%20ids%20%3D%20registry.patches.map(p%20%3D%3E%20p.id)` |
| B01 | 发布链 build-release.ps1 | 复用同一门禁集与指纹对账，输入走设备侧 make-snapshot.sh 产出的 snapshot/snapshot-*.tar.xz | scripts/check-release-gates.mjs#runGate@96969818 |
| B01 | CI 与云端构建链 | 云端 build-apk.mjs 与本地链门禁集差集必须为 0。0.14.5：原先并列的 apk 仓独立快照 workflow `build-snapshot.yml`（走 inject-snapshot.py 三包注入、无引擎 overlay/补丁/语法降级）已删除，快照构建入口收敛为单一链 | `scripts/check-release-gates.mjs:220#expect=%2F%2F%20%20%20a.%20%E9%BB%98%E8%AE%A4%E6%A1%A3%EF%BC%88%E6%97%A0%E5%8F%82%E6%95%B0%EF%BC%89%E2%80%94%E2%80%94%E6%8C%89%20%60--segments%2F--probe%60%20%3E%20%60DSH_BOOT_SEGMENTS%60%2F%60DSH_BOOT_PROBE%60%20%3E` |
| B01 | 来源审计 ARM64 构建 | 从官方 a27af8b2 / 0.4.0-rc.1 构建 CLI、Web 及第一方包。校验原始 pnpm 锁、Termux 材料和本机库来源，按同一登记表复核补丁、物理副本和 APK 内的快照 | .github/workflows/build-apk-source.yml:134,`scripts/patches/registry.json:586#expect=%22id%22%3A%20%22ptc-android-native-A1%22%2C`,`scripts/patches/apply-patches.mjs:210#expect=const%20m%20%3D%20%2F%5E%5Cs*-%3F%5Cs*name%3A%5Cs*(.%2B%3F)%5Cs*%24%2F.exec(line)`,scripts/source-build/reconcile-engine-patch-copies.mjs:58,scripts/source-build/check-dsh-source-snapshot.mjs:25 |
| B02 | B01 | 门禁集由两条编排器逐项调用；聚合入口断言本地链与云端链门禁集差集为 0，并锁发布链必须走 --run | scripts/check-release-gates.mjs#GATES@08ca1eb6 |
| B02 | B03 | 冷启动预算的真数据只能来自设备产物，--require-real 由设备验收承担，构建机与 CI 只计 SKIP | scripts/check-boot-budget.mjs:671 |
| B02 | K03 | 快照指纹、剥离后置断言、运行时补丁资产三门禁共同守内嵌 assets/snapshot.tar.xz 与 assets/patched 同源 | `scripts/check-runtime-assets.mjs:111#expect=%2F%2F%20%E2%94%80%E2%94%80%20P3%EF%BC%880.14.8%20%E9%97%A8%E7%A6%81%E4%BC%98%E5%8C%96%EF%BC%89` |
| B02 | K02 | files/boot-segments.log 与 files/engine.log 是冷启动预算门禁的唯一输入，由壳侧日志链落盘 | scripts/check-boot-budget.mjs:609 |
| B02 | S01 | 注入面成员完整性、挂载集与 combo 缓存三门禁按注入后 tar 断言子仓产物真的进了快照 | `scripts/check-inject-completeness.mjs:256#expect=check(profile%20%2B%20'%20%E6%88%90%E5%91%98%E9%9B%86%E5%90%88%E4%B8%80%E8%87%B4%3A%20'%20%2B%20meta.name` |
| B02 | K01 | 浏览器语法下限门禁守入口 chunk 语法，防老内核 WebView 解析期失败导致首屏纯白 | scripts/check-browser-syntax-floor.mjs#checkChainWiring@0c83b347
| B03 | S-12 | S-12 的双 ABI 重出包是这些套件的前置，套件又是 S-12 的验收判据（白屏 P0-1 靠 verify-webview-015 的 polyfill 与内联脚本断言兜底） | scripts/verify-webview-015.mjs:43-53 |
| B03 | 桥面（plugins/dsh-android-bridge / AndroidBridge.kt） | 套件通过 window.androidBridge 读壳侧真源；桥方法增删改名直接决定断言存亡 | scripts/verify-state-sync.mjs:107 |
| B03 | 浏览器宿主（BrowserHost.kt） | browser-host / panel 两套件直接驱动隔离 WebView、按其 status 字段与 CDP target 名单判定 | scripts/verify-browser-host.mjs:98-102 |
| B03 | 虚拟屏（VdisplayController.kt / VdisplayHost） | vdisplay 两套件断言 screens / viewers / selected 与 dumpsys display；仲裁路径 viewer-target-occupied 无人覆盖 | scripts/verify-vdisplay-viewer.mjs:161-169 |
| B03 | 注入层（dsh-client-ui-responsive / dsh-host-web-compat） | webview-015 的全部 DOM 锚点、polyfill 活性与内联脚本可解析断言都打在这两个子仓的产出上 | scripts/verify-webview-015.mjs:11-19 |
| B03 | 部署面（deploy-device.ps1 / deploy-embedded.ps1 / web-restart.ps1） | 插件要先经这两个脚本进设备 node_modules，套件才有可验对象；重启腿当前缺失 | scripts/deploy-device.ps1:31 |
| B03 | 客户端插件失败自愈链（EngineStartFlow.kt / LogCollector.kt / UndoGate.kt / PluginMounts.kt） | 套件按页面契约行 `[dsh-boot-failed]` 的设备落盘证据判绿：boot-diag 的 source=page-console 行、boot-fail 的 stage 记账、undo-gate 的一次性入口叙述行；改名或改字段序即整批断言失效 | scripts/verify-client-plugin-fail-recovery.mjs:11-19 |
| B03 | 人（操作者） | 无 CI 接入，参数约定一脚本一样，target 重建与证据落盘全靠人；B 轨完全依赖人工规范 | docs/AGENTS/emulator-test-protocol.md:100#expect=%E5%B7%B2%E7%9F%A5%E4%BC%9A%E5%88%B6%E9%80%A0**%E5%81%87%E5%A4%B1%E8%B4%A5**%E7%9A%84%E7%8E%AF%E5%A2%83%E6%AE%8B%E7%95%99%EF%BC%88%E5%85%88%E6%B8%85%E5%86%8D%E5%88%A4%EF%BC%89%EF%BC%9A
- **一句话**：托管 CUA 只为获准的 `virtual-1` 准备自有屏和测试窗口。旧版 vd 工具经 Rust 与 `NativeVdisplayExecution` 执行。两者共用 `VdisplayController` 的注册表，viewer Surface 由 VdisplayHost 挂接，后台切回空闲 Surface。
## 5. 症状 → 查点索引

| 症状（用户/开发者能看到） | 查点 | 排查入口（命令 / grep / logcat tag） |
|---|---|---|
| 1. 老设备「纯白屏但引擎健康」 | K01 | `adb shell run-as com.dsharnessmobile.shell cat files/boot-diag.log | grep webview-version`，看 `webview_provider_version` 与 UA 解析出的 `webview_version`/`webview_major`、三态 `syntax_floor_ok`（门槛 94）；provider 版本不能当 Chromium 版本；logcat grep `console-error`（页面 SyntaxError 由 `onConsoleMessage` 落盘）。这是 P0-1 的现场判据。 |
| 2. 引导页停「正在启动引擎…」/「已等待 Ns」 | K01 | `files/boot-fail.log` grep `stage=engine-start-false|process-died-during-boot|boot-budget-exceeded|start-flow-exception`；`files/boot-segments.log` 看 `t_boot_start`/`t_listen`/`t_first_http` 三字段缺不缺（-1 即未知）。 |
| 3. 引导页「运行时更新失败」 | K01 | `boot-fail.log` 的 `stage=snapshot-refresh-failed` 行必须带 `cause=`（F-1 修法的判据：只有布尔值时排障者拿不到 `Directory not empty` 真因）；诊断包落点看该行末尾的私有/共享路径。 |
| 4. 页面卡 loading 而引擎健康 | K01 | `boot-diag.log` 出现 `source=shell-stall` 且 `pageSideRuntime=unavailable` ⇒ 页面未自报就绪（L-1）；对照同一 epoch 是否有 `source=page-console phase=page-ready`（L-2 四字段）。logcat grep `dsh-boot-ready`/`dsh-boot-stall`。 |
| 5. 界面停在深灰空页或反复弹「页面无响应，正在自动刷新…」 | K01 | 查 `boot-diag.log | grep render-gone`；logcat tag `dsh-shell` grep `webview JS 无响应`（冻结看门狗每 20-30s 复判一次，而 WebView 已被 destroy）。 |
| 6. 页面里的目录选择/「在外部应用打开」静默失败 | K01 | 查 logcat tag `dsh-engine-probe`/`dsh-shell` 与引擎侧 `x-dsh-pick-token` 403；`adb shell dumpsys activity activities | grep -i dsharness` 数 MainActivity 实例数（>1 即走双实例路径）。 |
| 7. 点了「安全模式启动」没反应、过几分钟又能跑 | K01 | 先看 `boot-fail.log` 是否新增 `stage=safe-mode-restart-started`（进入面）或 `snapshot-transaction-wait`（事务在场、已如实推迟并等待）——`engine-start-deferred*` 则说明请求撞上刷新但已转为有界等待；若只有 `safe-mode-restart-refused/-not-owned` 则是既有拒绝面（live 残缺 / 端口未归属，本次改动不生效）。判「刷新真的收口」仍只有一条口径：`.snapshot-fingerprint` 翻转 + `.snapshot-transaction` 消失。 |
| 1. 停在「引擎启动失败」或长时间 Starting | K02 | `adb shell run-as com.dsharnessmobile.shell cat files/boot-fail.log`（stage=engine-start-false / process-died-during-boot / boot-budget-exceeded / snapshot-refresh-failed），再 `cat files/engine.log`（首行即定性，`describeEngineLogState` 已把它折进 detail）；logcat tag `dsh-engine`。 |
| 2. 引擎反复被重启或长时间不重启 | K02 | `cat files/boot-segments.log` 看 t_boot_start / t_listen 世代与失败密度；`grep dsh-watchdog`（logcat 或 `Documents/dshdata/log/dsh-日期.log`，需开发者日志开）；熔断态 grep `watchdog circuit open`，半死态 grep `DEGRADED_HTTP` 与 `DEGRADED_HTTP 连续`。 |
| 3. 端口被占 / 双引擎 | K02 | grep `killExistingEngine: port 3080 still occupied`；设备侧 `adb shell "ps -A | grep -E 'linker|node'"`（进程名是 linker64 不是 node，坑 31）。 |
| 4. 页面白屏但端口在 | K02 | `adb forward tcp:23080 tcp:3080` 后 `curl -i http://127.0.0.1:23080/`（200/401 都算活）；grep `DEGRADED_LOG` 与 `plugin tree failed to load`（后者只判不重启）。 |
| 5. 诊断包找不到 | K02 | `mirrorDiagnosticsToShared` 无 All Files Access 时回落私有目录，界面按实际路径回填（`app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:884#expect=%2F%2F%20%E7%BC%BA%E9%99%B7%E5%8F%AA%E6%98%AF%E5%AE%83%E6%B0%B8%E8%BF%9C%E8%BD%AE%E4%B8%8D%E5%88%B0%E8%A2%AB%E6%89%A7%E8%A1%8C%E3%80%82`）；`adb shell run-as com.dsharnessmobile.shell ls files/diagnostics`。 |
| 1. 启动长期停在「正在更新运行时」或每次开机都重解压：`adb -s <serial> shell run-as com.dsharnessmobile.shell ls -la files/ | grep -E "snapshot|usr-old|update"`；`... cat files/.snapshot-transaction`（看 `phase=` 与 `moved=` 条目）；logcat grep `dsh-engine|dsh-snap`，失败真因在 `files/boot-fail.log` 的 `dsh-boot-fail stage=snapshot-refresh-failed` 行（`error=` / `cause=`），镜像副本在 `Documents/dshdata/diagnostics/snapshot-refresh-failed-*`。 | K03 | （待补） |
| 2. 启动页提示存储空间不足时，用 `df /data` 对照可用空间。释放空间后重试启动，保留应用数据。日志中可查 `storage-full`、`InsufficientSpaceException` 和系统错误码。若为 `Directory not empty`，另查 `~/.failed-<ts>` 残渣。 | K03 | `RefreshFailureCodeTest`、`SnapshotStorageFailureTest` |
| 3. 插件列表在、点开不可用（0.14.0 实报形态）：`grep -n "disabled: true" files/home/.dsh/profiles/web/cordis.patch.yml`；查 `files/.profile-patch-repair-<版本名>` 标记是否已写（没写=上次启动修复失败，下轮重试）；对照 `files/home/.dsh/profiles/web/?` 的 node_modules 是否半合并（1/10 形态）。 | K03 | （待补） |
| 4. 已摘除插件疑似仍在跑：`ls files/home/.dsh/profiles/web/node_modules/@aiwayds`（应为空/不存在）；`grep -n "dsh-model-sync" files/home/.dsh/profiles/web/cordis.patch.yml`；迁移只在发生刷新时执行，指纹未变的老设备需要触发一次刷新。 | K03 | （待补） |
| 5. **APK 更新**（用户面，0.14.6 起）：读 `ApkUpdateController` 八态（`idle/checking/up-to-date/available/downloading/installing/need-permission/failed`）；引导页次级提示与设置页那一行读**同一份**状态；logcat grep `dsh-update`。不占主按钮/相位。 | K03 | （待补） |
| 6. **快照更新 / adb 联调 `runUpdate`**（非用户面）：`cat files/update-status.txt`（`runUpdate` 逐行追加）、`ls files/ | grep -E "update-pending|usr-old|update-stage|update.tar.xz"`；`snapshot-fingerprint` 内容与 `assets/snapshot.sha256` 不一致 = 走的不是内嵌链。注意该路径由 `ACTION_UPDATE`（adb 显式 intent、manifest 未声明）触发且**无超时兜底**，见 known-gaps。 | K03 | （待补） |
| 1. 「审批卡/提问卡不再弹出，必须重启 App」 | K04 | `adb logcat -d | grep dsh-overlay-mux`（应有 `mux handshake refused 401/403: invalidating + refreshing engine cookie`）+ `adb logcat -d | grep dsh-engine-auth`（`cookie acquired via token exchange` / `cookie minted from credentials grant`）；两条都静默则查 `dsh_engine_auth` prefs 里的 cookie 是否只剩本地未过期的死值。 |
| 2. 「模型报设备控制超时/未知操作，可壳侧其实已经执行」 | K04 | `adb logcat -d | grep dsh-a11y`（`duplicate delivery skipped (reqId=…)`、`result post failed for <op> (HTTP …)`、`result too_large … L1 fallback`）+ 对比 `dsh-adb.xml → controlToken` 与引擎实时读到的值（不一致恒 403）。 |
| 3. 「自动回撤到底跑没跑」 | K04 | `adb shell run-as com.dsharnessmobile.shell cat files/undo-gate.log`（前缀 `dsh-undo-gate`：`armed` / `trigger` / `executed ok snapshot=` / `aborted list-timeout` / `skipped no-snapshots` / `suppressed retry-window`），再看 `files/.undo-auto-done` 时间戳与 `files/.undo-auto-armed` 是否残留。 |
| 4. 「页面里返回键没反应 / 直接退出应用」 | K04 | `adb logcat -d | grep dsh-back`（`page stack signal: available=` / `page stack pulled: available=… depth=` / `page stack reset (page started)`）；只有 reset 没有 pulled 说明页面侧 `window.__dshBackDepth` 缺席，该场景返回键会走 `FINISH_ACTIVITY`。 |
| 5. 「审计对不上账」 | K04 | `adb shell run-as com.dsharnessmobile.shell tail -5 files/audit/audit.ndjson`：同一行里 `result:"ok"` 与 `args.ok:false` 并存即命中 §5.3；`screen-out-of-scope` 这类拒绝根本不落账。 |
| 1. 手机工具回 `a11y-offline` 或 `screen-not-ready`：`adb shell dumpsys accessibility | grep -A2 "Bound services"`（空 = 没绑上） | K05 | `adb shell settings get secure enabled_accessibility_services`（force-stop 后常见 null，需重设，坑 46）→ prefs `dsh-adb.xml` 的 `a11yEnabled` → logcat tag `dsh-native-control`（宿主启动/停止、`native host unavailable`）与 `dsh-a11y`。再核 Rust capabilities 与 `NativePlatformFacts.capture` 的 enabled/online 是否一致；没有心跳可看，不要按旧 `controlHeartbeat` 排障。 |
| 2. dump 给了行句柄但点击报「行 N 已不存在（页面已变化）」：grep `WindowPick`、`rowNodes`、`nodeByFingerprint`；对照 `adb shell uiautomator dump` 判断是否列表复用（坑 136）； | K05 | （待补） |
| 3. 虚拟屏取树失败要读回执的 `reason` 字段：`no-window-on-display`（屏上没 App | K05 | 先 launch）与 `window-root-unavailable`（有窗口读不到 → 等待重试）指引不同；`adb shell dumpsys window windows | grep -i accessibilityobserver`、`uiautomator dump --display 虚拟屏 id` 交叉验证（坑 152）。 |
| 4. 中文/长文本输入不落地：先确认应用没有注册输入法——`adb shell ime list -s | grep -c dsharnessmobile` 应为 0，`default_input_method` 写入前后应一致。真实屏聚焦编辑器走 Shizuku `ACTION_SET_TEXT`，看回执 `shizuku-text-confirmed` 与 `shizuku-text-unconfirmed`；节点目标看 `a11y-offline` 或 `setText` 的 `executed` 字段。 | K05 | `ShizukuTransport.observeNativeRealText` 的就绪窗口与 `NativeShizukuEditor.setText` 的回读结果。 |
| 5. 全局动作「点了没反应」：抓一次 `state` op 的 `globals` 数组（`handleState` :1167）即知设备实际支持面；grep `GlobalActionCatalog.available` 核对 minSdk 与 `getSystemActions()` 空集放行规则（见可疑点 2）。 | K05 | （待补） |
| 「第一次特权命令报通道失败、第二次成功」 | K06 | logcat tag `dsh-shizuku`（`user service connected` / `disconnected`）；回执看 `code=shizuku-user-service-connecting` 与 `retryAfterMs`。 |
| virtual-only 下读自己的虚拟屏被拒（`screen-out-of-scope`） | K06 | 先看 `VdisplayController.activeAliases()` 是否有值，再手工跑 `dumpsys SurfaceFlinger` 看是否有 `name="DSH virtual-1"`；范围真源见 `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt#attachViewerSurface@51602e35`。旧 `ShellOps.INPUT_COMMAND` 已删除 |
| 命令输出被砍在 16 KiB / 大输出命令返回失败 | K06 | 检查调用方是否传 `capture`（见可疑点 2），logcat tag `dsh-shizuku-user`。 |
| 分享来件后划掉应用、草稿消失 | K06 | 看 `files/home/.dsh/workspaces/incoming` 下 `.pending-notify.ndjson` / `.meta.ndjson` / `.sessions`，logcat tag `dsh-file-open`（`temp workspace clean skipped`、`incoming processed`、`pending incoming flushed`）。 |
| 页面「打开方式 / 文件提及」无反应 | K06 | logcat tag `dsh-path`（`chooser ok` / `not-allowed` / `uri-failed`）与 `dsh-image`（`openNativePath rejected`）；核对 `res/xml/file_paths.xml` 的映射面。 |
| 导入配置后引擎行为不变 | K06 | 查 `files/home/.dsh/settings.yaml` 的 mtime 与 `settings.yaml.import-backup`，logcat tag `dsh-shell`（`config imported from`）。 |
| 权限/范围类取证 | K06 | `files/audit/audit.ndjson` 里 `action=shExec|shPull|shPush|shRemove`，或直接读 prefs `dsh_screen_scope.xml` 的 `scope`。 |
| 1. 侧栏虚拟屏 Tab 显示「已激活」但画面黑框 | K07 | `adb logcat -s dsh-vdisplay`（create/attach/reclaim 行）；`adb shell dumpsys display | grep -A2 "DSH virtual"` 看 display 是否真在；回执 `viewers[].presenting=false` 即 attach 没成（仲裁或 Surface 已死）。 |
| 2. 建屏满 10 分钟后，模型第一条 vd op 报 `screen-not-ready` | K07 | grep `vdisplay-reclaimed`；`grep -n "touch(" app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt`；原生无障碍路径核查 `nativeUseReceipt` 的同一分配成功回执。 |
| 3. 输入/拉起全失败 | K07 | `adb logcat | grep -E "conflicting per-domain rules|shizuku-user-service"`（NSC 崩溃打死 UserService）；`adb shell dumpsys activity services | grep -i shizuku`。 |
| 4. 虚拟屏截图拿到真实屏画面 | K07 | 坑 147：必须 `dumpsys SurfaceFlinger | grep -E '^(Virtual Display |    name=)'` 取 SF token，`screencap -d <displayId>` 对虚拟屏必然 Status -2。 |
| 5. 虚拟屏查看器返回前台后无画面 | K07 | 检查 VdisplayHost 重新挂接及屏幕分配是否仍有效。后台不再创建虚拟屏浮窗。 |
| 6. 设备回归入口：`node scripts/verify-vdisplay-viewer.mjs --ws=…`、`node scripts/verify-vdisplay-float.mjs`（前者正是「推 bounds | K07 | 验 attach → 推 visible:false → 验释放」的两阶段契约脚本）。 |
| 1. 「模型说已打开，侧栏只有错误页」 | K08 | `adb logcat | grep dsh-browser` 看 403 子资源与 `load-error:`；调 `browser_state` 看 `reason/loadState/blockedRequests`；若为明文站点先对账 `res/xml/network_security_config.xml` 与 `BrowserHostCleartextConsistencyTest`（issue #232 家族）。 |
| 2. 「进程闪退」 | K08 | logcat 搜 `ConcurrentModificationException` + `BrowserHost.applyVisibility`/`BrowserHost$boundsWatchdog`；触发条件 = 模型开页的同时用户侧栏展开（300ms 下推）。 |
| 3. 「收起侧栏后浏览器仍盖在聊天上，怎么收都不消失」 | K08 | 查 `applyVisibility` 的四判据与 `boundsAt` 保鲜：grep `BrowserOverlayPolicy`、`switchTo`、`dropWorkspace`（切工作台/丢弃工作台都会改当前工作台）。 |
| 4. 「点不动 / 点错页」 | K08 | 对照 `browser_snapshot` 的 `tabId/pageGeneration/nodeCount` 与 `browser_follow_tab` 回执；拒绝码 `stale-page-generation`/`stale-ref`/`snapshot-required` 直接区分代次过期与 ref 过期；`pageWidth/pageHeight=0` 表示布局盒塌陷（看 `layoutDetached` 是否被走到）。 |
| 5. 「browser_open 卡约 10 秒才回来」 | K08 | 查是否落进内置错误页（`onPageStarted` 被守卫不推进代次 → `awaitNavigation` 等满冷启动预算），同时段其它设备控制 op 全部排队。 |
| 球消失而设置页开关仍显示不一致：`adb shell dumpsys activity services | grep -i dsharness`、`adb shell dumpsys window wins | grep -i overlay`；logcat tag `dsh-overlay`（授权引导与启停失败）、`dsh-overlay-mux`（WS 重连）、`dsh-overlay-halo`（取层失败）。 | K09 | （待补） |
| 球在但点球不出面板：窗口数用 `dumpsys window` 数 `TYPE_APPLICATION_OVERLAY` 实例；查看 `dsh-overlay` 的 `addWindow failed` 日志（`OverlayService.kt:1246#expect=LogCollector.log%28%22dsh-overlay%22%2C%20%22addWindow%20failed%3A%20%22%20%2B%20t.javaClass.simpleName%20%2B%20%22%20%22%20%2B%20%28t.message%20%3F%3A%20%22%22%29%29`）。 | K09 | （待补） |
| 待答卡不出现或答了没反应：debuggable 包用 `run-as <pkg> sh -c 'echo question > files/home/.dsh/.overlay-test-pending'` 合成 pending；grep `pendingApprovals`/`pendingQuestions`/`applyAgentStatus`；应答失败看状态行提示与 POST `/api/$events/result` 的 HTTP 码。 | K09 | （待补） |
| 状态行长期停在「已完成」或永不显示完成：查 `overlay_display` 的 `auto_collapse_on_done`/`template_completion`，grep `completionLabel`/`activeLabelFor`/`onAuthoritativeIdle`；对照 `.live.ndjson` 的 `turn_end.kind`（`turnEndLabel` 映射，`OverlayReport.kt:238`）。 | K09 | （待补） |
| 球或光环偏心 / 拖动出屏：grep `clampBallPos`/`edgeMarginPx`/`haloSizeDp`，`dumpsys window` 比对两窗 frame 中心；单测 `OverlayHaloInvariantTest`。 | K09 | （待补） |
| 1. 「前台仍然收不到工作汇报」：`run-as cat shared_prefs/dsh-notify.xml | grep suppressForeground`；再 `grep -E "suppressForeground (set to|migration)" files/notify-responder.log` 看是 `explicit=true`（磁盘被显式写成开）还是 `implicit`（走新默认 false）。 | K10 | （待补） |
| 2. 「汇报只在划到后台后才弹」：`grep -E "result=SUPPRESSED_FOREGROUND|suppress deferred|suppress deferred flushed" files/notify-responder.log`；fx2 同时核对私有 prefs 的 `notify.deferred.v1`、TTL 和 restore/commit 错误；仅缺 flushed 不能推断条目丢失。 | K10 | `NotifySuppressQueue.restore/flush`、`NotifyStore.start` |
| 3. 「点了批准/回复没反应」：`run-as cat files/notify-decisions.ndjson` 看该 `requestId` 的 `state` 与 `waitAttempts`；`unconfirmed` 表示 RPC 拒绝或无法确认，保留记录、提示回会话核对，不自动重投；再 `grep -E "decision (queued|waiting|delivered|failed)|NOT_READY budget"`——注意这些行默认落空（见可疑点 1），只能靠 decisions 文件本身。 | K10 | （待补） |
| 4. 「引擎重启后点旧通知」：`grep "settle re-post ok"` 有行、decisions 是 `submitted`，但引擎侧无动作 ⇒ 网关对未知 eventId 的 200 no-op 路径（NT-17），不是投递成功。 | K10 | （待补） |
| 5. 「渠道显示已降级、在系统设置里调回高优仍静默」：`run-as cat shared_prefs/dsh-notify.xml | grep "channel\."`，值为空串即降级态被固化（见可疑点 5）；端到端连通性另用 `grep -E "responder started|ready gen=|waterfall event=|notify: kind=" files/notify-responder.log` 四段判定，心跳行 `alive ready= frames= waterfalls= pending=` 判流是否活着。 | K10 | （待补） |
| 1. `CHECK-KOTLIN-TEST-COUNT FAILED：缺 Kotlin 单测结果 app/build/test-results/testDebugUnitTest` | K11 | 该目录不存在（本轮从未跑过 gradle 单测）；先 `gradlew :app:testDebugUnitTest`；无 gradle 环境用 `--allow-missing` 得到 `SKIP(#1)`。 |
| 2. 判红「结果陈旧（早于测试源码）」 | K11 | 判据按最新一个测试源文件的 mtime 比每个 XML，改任意一个 `app/src/test/java/com/dsharnessmobile/shell/*.kt` 后没重跑就全体判陈旧（不是只红那一个类）。 |
| 3. 判红「测试类缺席结果」 | K11 | `grep -rn "class .*Test" app/src/test/java/com/dsharnessmobile/shell` 与 `app/build/test-results/testDebugUnitTest/` 的文件名对账；真因通常是类被改名、文件被删、漏编译。 |
| 4. 判红「用例数低于基线」 | K11 | 逐类对比 `scripts/kotlin-test-baseline.json` 与 XML 的 `tests="N"` 属性；新增用例只出 `NOTE 新增测试类（可升基线）`，用 `--update-baseline` 升档（降档会被拒）。 |
| 5. 怀疑有用例根本没执行 | K11 | `grep -c "<skipped" app/build/test-results/testDebugUnitTest/*.xml`（当前仅 1 例：`SnapshotUserDataTest` 的符号链接假设）+ `grep -rn "assumeTrue\|?: return$" app/src/test/java/com/dsharnessmobile/shell/` 找静默跳过点。 |
| 6. 明明跑过 gradle 却报「缺结果」 | K11 | 看 `scripts/check-kotlin-test-count.mjs:106` 的 `<testsuite name= tests= skipped= failures= errors=` 属性顺序正则是否仍匹配 gradle 新格式（失配时结果被整体视为不存在，报错文案会指错方向，但仍是判红而非假绿）。 |
| 工具回 `shizuku-native-input-busy` 或 `native-request-failed` | P02 | 原生 worker 满载或请求在 prepare 后被撤回：`grep -n "shizuku-native-input-busy" app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuExecution.kt`，再看 `NativeControlDispatcher` 的 `withdraw/cancel` 分支与 `LogCollector` 的 `dsh-native-control` 行；执行中会拒绝并发，动作结算前释放执行槽；回执后可紧接下一步。 |
| 工具回 socket 超时或 `native host unavailable` | K04 | 宿主未起或已随 `EngineService` 停止：`grep -n "native host" app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlRuntime.kt`，核对 `files/.native-control/control-v1.sock` 是否存在；`EngineService.onCreate` 必须先跑过 `NativeControlRuntime.ensureStarted`。 |
| 命令被拒且文案含「用户当前开放屏幕范围为 virtual-only」 | K06 | 范围门只剩壳侧 `ShellOps.scopeDenied` 与 `VdisplayController.executeAuthorized` 两处执行点复查；当前手机工具面没有 privileged shell，被拒应来自原生计划的屏幕范围。真值 `adb shell run-as com.dsharnessmobile.shell cat shared_prefs/dsh_screen_scope.xml`。 |
| 命令被拒且文案含「服务面拒绝」或「缺少调用方会话」 | P01 | 档位门或内部白名单：查审计 `files/audit/audit.ndjson` 的 `denied-no-session` / `denied-not-gated` / `denied-internal-shape` / `denied-danger-service` 四种 result，`grep -n "INTERNAL_PRIVILEGED\|isAnimationScaleCommand" plugins/dsh-android-bridge/src/index.ts`。 |
| 通知栏该弹不弹、用户按停仍弹、或失败轮次显示「已完成」 | P01 | 投影纯函数与落盘：`tail -n 5 files/home/.dsh/.notify.ndjson` 看 `kind/outcome/outcomeLabel/popup`，`cat files/home/.dsh/.notify-probe.log` 看 `apply-ran` / `listener-registered` / `listener-FAILED`，`grep -n "turnEndKind\|shouldPopupReport" plugins/dsh-android-bridge/src/notify-projection.ts`。 |
| 模型说「拿不到数据 / 结果被拒」 | P02 | 跑 `node scripts/check-tool-output-schema.mjs`（源码级 `defineTool({name})` 名集合 vs 运行时注册名集合 + 引擎同款校验器）；grep `additionalProperties` 与三个返回分支的键集合。 |
| 传了 screenId 却像没生效（画面没变、截图拍到真实屏） | P02 | grep `screenArgs(`、`screenAccessResolved(`、`guard('`，核对调用点是否把完整 args 进门；设备侧 `adb shell dumpsys activity activities | grep -i display`，审计痕迹看 `files/audit/audit.ndjson` 里的 `args.screenId`。 |
| ref 点不动或回「不在最近一次 dump 中」 | P02 | 先看是不是**换了会话或换了屏**（issue #688 起缓存按 `session + screenId` 绑定，跨会话/跨屏会主动判为「没有清单」）：grep `usableUiCache`、`withUiCacheScope`；确认不是再用 `android_ui_detail all=true` 取全量核对后重新 dump。 |
| 虚拟屏截图失败（`Failed to take screenshot. Status: -2` 或 token 解析不到） | P02 | `adb shell "dumpsys SurfaceFlinger | grep -E '^(Virtual Display |    name=)'"` 找 `name="DSH virtual-N"`；用 `android_screen_list` 与 `android_vdisplay_status` 复核别名；文案来自 `vdTokenMissingText`。 |
| 中文或长文本输入丢字/被汉字化 | P02 | 手机工具改由 phone-control 提供，先确认 `adb shell ime list -s | grep -c dsharnessmobile` 为 0（应用不注册输入法）；再核对回执里的 `executed` 与 `shizuku-text-confirmed`/`unconfirmed`，以及 `NativeShizukuEditor` 的回读原文。旧 `ADB_INPUT_TEXT`/`adb-keyboard-nonce`/`dsh-android-manage` 日志已不存在。 |
| 1. 模型说「ref 点不动 / 点错元素」：先 grep 壳侧拒绝码 `stale-ref|stale-page-generation|snapshot-required|ref-not-found`，再看是否换页后没重新 snapshot；并发两个会话时怀疑单槽记忆（`tools.ts:33`），`browser_list_tabs` 核对当前活动页。 | P03 | （待补） |
| 2. 回执「已打开」但页面是错误页：看 `loadState` 与 `reason`（壳侧值形如 `load-error:-1`）；`renderLoadState`（`tools.ts:136`）已把 error 态渲染成失败动词 + 指引，若看不到说明工具路径走了失败渲染兜底（`tools.ts:225-236`）。`browser_get_text` 读正文核对。 | P03 | （待补） |
| 3. 虚拟屏「模型说不可用但面板有屏」：对比两条通路——`android_vdisplay_status` 走 `vdInfo`，面板走 `vdisplayStatus`；grep code `vdisplay-control-failed|vdisplay-control-unavailable|vdisplay-shell-not-wired`，并跑 `node plugins/dsh-android-vdisplay/test/tools-callable.test.mjs`（严格接收者校验，专门抓「方法摘出来裸调」）。 | P03 | （待补） |
| 4. 档位/事实来源可疑：`android_browser_tier` 的 `factsSource` 若为 `measured-baseline(...)` 说明 `browserCaps` 没取到；对照 `capsNote`（注意它把所有失败都归因成「壳侧 op 待落地」，见可疑点之外的注释 `facts.ts:104-110`，真实原因常是壳侧 `browser-host-unavailable`——工作台尚未创建）。设备侧可 `adb logcat | grep BrowserHost`。 | P03 | （待补） |
| 5. 门禁自证：`node scripts/check-tool-output-schema.mjs`（含 G2a 语义可区分性判据）、`node scripts/check-control-ops.mjs`（六面登记差集）、`node scripts/check-bridge-symmetry.mjs`（桥面方法对称）；插件单测 `node --test plugins/dsh-android-browser/test/browser-receipt.test.mjs`。注意本块源码注释里的壳侧行号锚点部分是 0.14.0 基线已漂（见漂移行），排查以 `grep -n` 现场结果为准。 | P03 | （待补） |
| 1. 分享文件后不出现草稿会话、也没有提示：`adb logcat -s dsh-file-open`（找 `incoming processed` / `pending incoming flushed` / `incoming rejected (ownership assertion)` / `temp workspace clean skipped`）；再看引擎日志 grep `未认领来件过期清理`、`路径不在临时工作区内`；队列现场 `adb shell run-as com.dsharnessmobile.shell ls files/home/.dsh/workspaces/incoming/.sessions`（残留记录 = 补建失败或未领取）。401 形态的静默丢件查壳侧与引擎的令牌是否同源（`dsh-adb.xml` 的 `controlToken`，`X-DSH-Control-Token` 头）。 | P04 | （待补） |
| 2. 设置页「临时工作区」占用不清零 / 点清理返回 `removed: 0`：`/clean` 只删 `.tool-temp.ndjson` 记账项；前缀形态不一致会让 `ownedInsideWorkspace` 判为越界。grep 引擎日志 `已自愈删除非 canonical 的临时工作区残留`、`workspaceRegistry.list 失败`；对照响应里的 `removed` 与清单文件行数。 | P04 | （待补） |
| 3. 自定义供应商不出现思考档位 / 出现了但请求被网关拒：自动补给已随 dsh-model-capability 在 0.14.8 退役消失，现无写回路径——先确认该模型项是否手填了 reasoningEfforts（历史排查面仅存档：该插件的 `$DSH_HOME/model-capability.log`、`runAutoPass(`、`auto-apply` 日志均已不再产生）。 | P04 | （待补） |
| 4. 工具链状态与设置页/实际不符：`android_toolchain_status` 的 `missing` 是包名口径（bash 缺失 | P04 | 整表 `unusable`），也是 ST-17 单一表的回归点：`grep -n "PROBE_BINARIES" dsh-shell-termux/src/index.ts plugins/dsh-android-linux-env/src/index.ts`；档位显示以 `android_privilege_status`（`androidPrivilege.status()`）为准，工具文本里的 adbTier 只是部署默认视图。 |
| 5. 点了「清除运行时缓存」几乎没释放：本版白名单只有 `engine.log.1..N` 与 `DSH_HOME/.node-compile-cache`（`cache/` 整类以 `reason=not-allowlisted` 跳过）。看 GET `/api/android/runtime-cache/scan` 返回的 `skipped[].reason`（`log-root-unresolved` / `current-generation-absent` / `not-allowlisted` / `preserved` / `scope-rejected`）与 `label`（`$DSH_HOME/...` 形态）；审计落 `$DSH_FILES_DIR/audit/runtime-cache.ndjson`。 | P04 | （待补） |
| 白屏/停在 Loading plugins，且服务出的 HTML 里能看到垫片文本 | S01 | 装配后不可解析（坑 61）：跑 `node dsh-host-web-compat/scripts/smoke-injections.mjs`（逐段解析 + 页面标记）；看 `files/boot-diag.log`（`adb shell "run-as com.dsharnessmobile.shell cat files/boot-diag.log"`）里的 `dsh-boot-diag` 行与 `pageSideRuntime=`；logcat 过滤 `[dsh-boot-stall]` / `[dsh-boot-ready]`；grep `POLYFILL_SCRIPT_BODY`、`assertInjectionsParse`。 |
| 抽屉打不开、设置页只显示窄条、轨迹详情被遮 | S01 | 锚点没发布或没人消费（坑 59）：CDP 求值 `document.documentElement.hasAttribute('data-dsh-mobile-form')`、`document.querySelectorAll('[data-dsh-frame]').length`、`document.querySelector('[data-dsh-mobile-topbar]')`;再 grep 这五个锚点确认消费方样式在场。 |
| 点工具行文件链接弹「无法打开该文件」或点击无反应 | S01 | 会话身份/端点：CDP 读 `document.documentElement.getAttribute('data-dsh-session-id')`；页面 console 的 `[dsh-open-path]` 警告与底部提示条；端点返回体里的 `error` 取值 `session-unknown` / `not-found-in-session` / `not-found`（`dsh-host-web-compat/lib/index.js:947#expect=sys.require%3Dfunction(spec)%7Bvar%20m%3Dr(spec)%3BonModule(m%2CString(spec))%3Breturn%20m%7D`）。 |
| 目录选择器连弹多次或选完无反应 | S01 | poll 一次性投递与 token：`adb logcat` 看 SAF 与 `dsh-log`；grep `takePoll`（同一 requestId 只投一次）、`x-dsh-pick-token`；返回 `403 forbidden` 即 `DSH_PICK_TOKEN` 与页面 `getPickToken()` 不一致（`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3556#expect=fun%20ensurePickToken()%3A%20String%20%7B`）。 |
| 返回键直接退出应用或层数不降 | S01 | `adb logcat -d | grep dsh-back`（`BackGate.TAG`）；CDP 读 `window.__dshBackDepth` / `__dshBackKinds`；层判据 grep `RIGHT_FULLSCREEN_SELECTOR`（`data-sidebar-right-open` 是权威 open 信号）、`data-sidebar-right-expand`。 |
| 补丁注册失败 | B01 | 跑 `node scripts/check-patch-registry.mjs`，核对 registry 与 IMPLS |
| 设备装上后引擎起不来、日志 `Cannot find module` / `ERR_MODULE_NOT_FOUND`：注入丢件，跑 `node scripts/check-inject-completeness.mjs .deploy-tmp\build-\13-「abi」\snap-final2.tar.xz`，并在构建日志 grep `[fill]` `[prune]` `[add]`（`scripts/inject-all.py:399#expect=push(data%2C%20base%20%2B%20%22%2F%22%20%2B%20rel%2C%20now)`）。 | B01 | （待补） |
| 快照「看起来没更新」：比对 `.deploy-tmp\snapshot-013\「abi」\snapshot.tar.xz` 的 mtime 与同级 snapshot.sha256 内容；跑 `node scripts/check-snapshot-builder-output.mjs`（坑 151：产出面被删会静默复用陈旧 tar）。 | B01 | （待补） |
| 老 WebView 白屏无报错：`node scripts/check-browser-syntax-floor.mjs --scan 「注入后 tar」`；降级落点在 `build-snapshot-013.mjs:384-429#expect=%2F%2F%20Node%2021%2B%20%E9%BB%98%E8%AE%A4%20spec%20%E6%8A%A5%E5%91%8A%E5%99%A8%EF%BC%88%22%E2%84%B9%20pass%20N%22%EF%BC%89%EF%BC%8CNode%2020%20%E9%BB%98%E8%AE%A4%20TAP%EF%BC%88%22%23%20pass%20N%22%EF%BC%89%E2%80%94%E2%80%94%E6%98%BE%E5%BC%8F%E9%92%89%20spec%EF%BC%8C`（快照段）与 build-apk-013.ps1:235#expect=elseif%20(Test-Path%20(Join-Path%20%24apkDir%20%22gradlew%22))%20%7B%20%24gradlew%20%3D%20Join-Path%20%24apkDir%20%22gradlew%22%20%7D`-SkipInject`（ps1:329-334），并核「该 ABI」的 snap-final2 是否由 inject-all.py 重打包产出（9p 下 chmod 不生效，gotchas.md 第 44 条）。 | B01 | （待补） |
| 引擎补丁「marker 全绿但行为不对」：看快照构建日志里四项行为回归（boot-pending-G1 / pi-toolcall-G2 / arkweb-resource-protocol-H1 / external-draft-conversation-seam-J1，`build-snapshot-013.mjs:324-360#expect=%2F%2F%20%E6%9D%A5%E6%BA%90%E9%93%BE%E5%BF%85%E9%A1%BB%E7%BB%99%E3%80%8C%E6%91%98%E9%99%A4%E5%89%8D%E7%9A%84%E5%AE%8C%E6%95%B4%20overlay%E3%80%8D%EF%BC%9A%E6%8E%A2%E9%92%88%E7%9A%84%E5%8C%85%E5%BD%92%E5%B1%9E%E8%A1%A8%EF%BC%88owners%EF%BC%89%E6%98%AF%E4%BB%8E%20overlay%20%E7%9A%84`）与 `apply-patches.mjs --list`。 | B01 | （待补） |
| 1. PR 卡在 `static` | B02 | 先查 `scripts/check-added-secrets.mjs` 的 self-test 或 event 步骤；exit 1 定位新增行机密，exit 2 查事件提交/merge-base，不回退全树。构建链接线问题另跑 `node scripts/check-release-gates.mjs`。 |
| 2. 「本地全绿、云端建不出」 | B02 | `node scripts/check-release-gates.mjs` 的 `两份编排器门禁集差集 = 0` 一行；再 grep `GATE_SCRIPTS`（`scripts/build-apk.mjs:65#expect=const%20market%20%3D%20externalNamed('dshmarketplace-plugin')`）与 `scripts/build-apk-013.ps1` 的 `node (Join-Path $Root "scripts\check-` 行。 |
| 3. 「门禁说 PASSED 但问题还在」 | B02 | 先在输出里找 `SKIP(` 与 `SKIP=`：SKIP 不为 0 表示该判据本轮没真跑（`SKIP(#n)` 行会写落点）；再确认跑的是真检档还是 `--self-test`（本仓 PR static 仅自测扫描器；浏览器语法门禁已不在该作业）。 |
| 4. 改了门禁却没生效 | B02 | 跑 `node scripts/check-release-gates.mjs --require` 核对实际执行清单 |
| 5. 「发布链以 SKIP=0 通过但真检没跑」 | B02 | 在 `check-release-gates.mjs --run` 输出里逐门禁找 `SKIP(#`；聚合入口只认 `SKIP=`（`scripts/check-release-gates.mjs:701#expect=const%20m%20%3D%20%2FSKIP%3D(%5Cd%2B)%2F.exec((r.stdout%20%7C%7C%20'')%20%2B%20(r.stderr%20%7C%7C%20''))`），`scripts/check-boot-budget.mjs:681` 那种带 `#` 的 SKIP 不进合计；设备真检必须显式跑 `node scripts/check-boot-budget.mjs --require-real`（当前零调用点）。 |
| 1. 一批桥断言同时读成 `undefined` / `false`（`verify-webview-015` 的 `:21-23` 与 `:60-76` 整批连红） | B03 | 九成是连错 target 不是回归。查 `adb shell "cat /proc/net/unix | grep webview_devtools"`、`adb forward --list`、`curl -s http://127.0.0.1:29225/json/list`；主页面 target 的 `url` 应是引擎 Web UI，隔离浏览器页是 `https://example.com/` 之类。grep `webview_devtools_remote_`。 |
| 2. `verify-state-sync` 的重启类用例（ST-02 / ST-10 / ST-11）恒报「未收敛」，其余全绿 | B03 | 先看命令行是不是带了 `--ws`（`:244` 短路重解析，force-stop 后旧 ws 必然连不上，却被渲染成业务未收敛）。 |
| 3. 断言返回 `null`，或 status JSON 里 `available:false` + `reason:"main-thread-timeout"` | B03 | 是壳侧主线程 2s 预算超时（`BrowserHost.kt#viewportOp@5c48ac92-1673`），未开始的主线程任务会取消。已开始的同步任务仍可能执行完毕，按请求日志和实际页面核对后再判。 |
| 4. vdisplay 套件第一步就红 | B03 | 读 `vdisplayStatus()` 的 `code`：`shizuku-not-running` / `shizuku-not-ready`（`ShizukuProbe.kt:77`、`app/src/main/java/com/dsharnessmobile/shell/ShizukuTransport.kt:115#expect=val%20valid%20%3D%20runCatching%20%7B%20binder.pingBinder()%20%7D.getOrDefault(false)`、`VdisplayController.kt:462#expect=val%20bound%20%3D%20ShizukuTransport.ensureBound(appContext)`）是前置不满足，不是回归；`adb shell dumpsys accessibility | grep -A2 "Bound services"` 与 Shizuku App 状态一起确认。 |
| 5. `verify-state-sync` 首跑部分红、复跑全绿 | B03 | 先清 uid-mode appop 残留（`adb shell appops set --uid <op> default` + `appops reset --uid com.dsharnessmobile.shell`）并重设 a11y 服务（坑 46，`docs/AGENTS/gotchas.md:105#expect=%E5%90%8C%E7%90%86%20Windows%20%E7%9A%84%20%60tar%60%20%E6%98%AF%20GNU%20%E7%89%88%EF%BC%8C%2A%2A%E8%AF%BB%E4%B8%8D%E4%BA%86%20APK%EF%BC%88zip%EF%BC%89%2A%2A%EF%BC%8C%E6%8A%A5%20%60does%20not%20look%20like%20a%20tar%20archive%60%20%E5%90%8E`）；两条都在 `docs/AGENTS/emulator-test-protocol.md:57-58` 有原文。 |

## 6. 分块详解（职责 / 运行顺序 / 嵌套 / 耦合 / 流程图）

### 壳侧（Kotlin，app/src/main/java/com/dsharnessmobile/shell/）

Journal publication (#593): `SnapshotTransaction.writeMarker` validates an existing recovery-authority path as a regular file without following links before writing its temporary file. Unexpected types fail with `snapshot-marker-write` and preserve the target. `SnapshotTransactionTest` covers empty and populated directory targets alongside normal marker replacement.

APK download isolation (#592): each `UpdateChecker.download` attempt creates and cleans its own staging file. `ApkUpdateController` supplies an active-generation predicate and serializes final publication with epoch changes through `publicationLock`. Cancelled attempts cannot publish or delete a retry's staged bytes. `UpdateDownloadIsolationTest` exercises overlapping attempts, cancellation at publication, failed-read cleanup and complete successful delivery through controlled connections.

Terminal output delivery (#591): `ConsoleSession` sends stripped PTY text through `ConsoleOutputBatcher`, which emits at the size threshold or an independently scheduled deadline. Ready/error/exit frames force a flush, and the reader's `finally` closes the batcher so EOF and exceptions release its scheduler. `ConsoleOutputBatcherTest` covers idle prompts, ordering, deadline cancellation and final draining. Debug builds with the optional [Android native relay](../../scripts/android-native/console-relay/README.md) verify its ready frame before exposing the process to input writers and retain the existing Node fallback.

#### K01 启动与引导面

原生启动页的品牌、状态卡、底部操作区与管理宿主均跟随当前视口宽度，系统边距只由 `MainActivity` 的 insets 入口施加。`GuideChrome` 不再在 layout 回调中把它们压回固定手机列宽；实际测量与连续旋转回归由 `GuideViewportDeviceTest` 验证（#1320）。

启动页失败相位的底栏是**同行裂开**：主按钮与「修复助手」共享 `primaryRow`（各占一半，原 `repairRow` 已删除），助手按钮使用主按钮样式，仅在 `GuidePhase.Error` 显示；隐藏时清空 `marginStart`，主按钮补满到齿轮。安全模式入口从底栏移入错误卡片底部（`safeModeButton` 挂在 `card` 末行），仅在错误相位且启动插件失败证据成立时显示。两处可见性都由 `GuidePageRenderer` 按相位设置，不再切换父容器可见性。

开屏视频的几何链：`SplashOverlay.applyCover` 在媒体尺寸就绪与纹理尺寸变化时调用 `SplashPolicy.coverTransform`。输入矩形是 TextureView 的 View 尺寸，播放器已将视频映射到该矩形；变换按视频宽高比反算两个轴的 View 缩放，再居中裁切。不得直接把视频像素缩放率作为两个 View 轴的缩放率，否则高分辨率视频会露底，平板会变形（#1320）。

**WebView 冻结自愈状态机（#1355 / #1513）**：置位（判定冻结 -> reload）与唯一复位（页面应答 -> onAck）收在 `FreezeRecoveryGate` 里，`onPageLoaded` 只重置计时**不复位**闸门；判据用可注入时钟直接跑状态转换，不再对源码文本切片——`app/src/main/java/com/dsharnessmobile/shell/FreezeRecoveryGate.kt:76#expect=fun%20tick(now%3A%20Long)%3A%20Action%20%7B`

**旧 WebView 入口语法失败**。主页面的 `onPageStarted` 清理上一文档的提示并保存顶层地址。若 `onConsoleMessage` 收到已确认的本地引擎首页或其 `/assets/index-*.js` 入口的解析错误，`WebViewShim.EntrySyntaxFailure` 仅在实际 Chromium 主版本为 1 至 82 且错误指向 `?` 或 `.` 时记录该文档。原有错误日志和页面自救仍然生效。

`EngineStartFlow` 复用前台 10 秒心跳。只有上述错误会启用 `BlankScreenGate.ENTRY_PROBE_SCRIPT`。即使脚本文本触发了 `dsh-boot-ready`，若同一文档连续两次加载完成、可见文字为空、没有可见的控件或媒体，`MainActivity.updateWebViewHint` 也会在主 WebView 上显示不拦截触摸的原生更新提示。空容器不算有效界面。探测失败不计为空白。发现有效内容、切换文档、引擎换代或渲染进程退出时收回提示。该分支不会重载页面、改动修复预算或访问外部地址。

### 旧 WebView 的开页与投影（#1919）

- 可信界面经 `BrowserHost.command` 受理首开并返回带地址的暂存标签。宿主主线程拥有暂存标签、超时及前台选择。只有仍在册的同一实例同时收到远端成功回执和投影包时，才提交该标签。Agent 仍由捕获的会话和标签定址。
- `RemoteRendererHost` 只在有效请求后进行握手，按连接身份过滤 Binder 回调。已握手的服务掉线后优先等待系统恢复。若仍有浏览器工作且连接未恢复，宿主在 5 秒后核对原连接并解绑重绑一次。渲染服务在同一个主线程任务中创建 WebView、发布投影并调用首次导航。每个远端页实例使用独立的投影句柄和宿主 SurfaceView，普通尺寸变化经 oneway 投递给兼容进程主线程，原地调整 SCVH。宿主 SurfaceView 的显示不依赖调整回执，输入坐标继续使用远端确认的投影尺寸。重布局后的 CSS 视口在兼容进程采样并异步发布。A 的页面回调只更新 A，可信舞台边界决定当前显示的页。
- 返回可撤销尚未提交的首开，关闭标签撤销该实例的待办并退役投影。关闭末页且无其他请求时解绑。已提交标签在收起面板时保留。SurfaceHolder 因可见性变化销毁再建立时，框架把同一子面重新挂到该标签的 SurfaceView。
- `BrowserRendererServiceTest` 使用真实像素检验迟到的 A 响应、切回 A 和 Surface 重建。应用面板的实测仍以点击后的屏幕正文为准，页面提交事件仅用于定位。

<!-- COVERAGE
# 冻结自愈状态机（#1513）：新增文件显式登记，不会被任何 glob 自动收走。
app/src/main/java/com/dsharnessmobile/shell/FreezeRecoveryGate.kt
# 浏览器/文件出口的纯判据（#1571 #1575 #1611）由 JVM 单测驱动。
# 与 BrowserHost.kt 同属 K08，显式登记。
app/src/main/java/com/dsharnessmobile/shell/ChooserAllowlist.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserJsReplyGuard.kt
# 白屏判据状态机（#1744）：与 FreezeRecoveryGate 同属自愈链，是「决策抽出来给 JVM 单测驱动」
# 的纯对象（BlankScreenGateTest 用可注入探针读数直接跑转换，不看源码文本）；显式登记。
app/src/main/java/com/dsharnessmobile/shell/BlankScreenGate.kt
# 并集批（#1632/#1636/#1637）：注入护栏回归与移除类补丁的肯定式判据模块，显式登记。
scripts/build-release-inject-guard.test.mjs
scripts/patches/lib/removal-seam.mjs
# 帧耗时度量入口（缺陷 3：整体卡顿）：CDP 侧采滚动帧间隔 / 静止跨桥 / 启动分段。
# 与 B03 的设备验收套件同属「人手动执行、无 CI 接入」那一档，故随 B03 显式登记。
scripts/verify-frame-timing.mjs
scripts/verify-frame-timing.test.mjs
scripts/verify-long-chat-040.device.mjs
scripts/verify-long-chat-040.metrics.mjs
scripts/verify-long-chat-040.mjs
scripts/verify-long-chat-040.page.mjs
scripts/verify-long-chat-040.seed.mjs
scripts/verify-long-chat-040.test.mjs
scripts/verify-to-bottom-gutter.mjs
# 底部预留的两条通道（#783 缺陷 A）：同属「决策抽出来给 JVM 单测驱动」的纯对象，
# 与 MainActivity 的 insets 监听同属 K01；显式登记，避免被误当成可 glob 收走的细节。
app/src/main/java/com/dsharnessmobile/shell/BottomInsetPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayCardMorphVisual.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayTouchRegion.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayAttachProxyActivity.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayAttachmentIcons.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayAttachmentPresentation.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayCardView.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayCommandDrawer.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayComposer.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayPlusGlyph.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayEntryView.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayGestureRouter.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayCardHandleIntent.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayMarkdown.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayMotion.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayMotionSpec.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayReveal.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayPageHost.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayPillView.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayUiModel.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayV2.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayViewTypes.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayWindowFrames.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayWindows.kt
app/src/main/java/com/dsharnessmobile/shell/WorkspaceListParse.kt
app/src/main/java/com/dsharnessmobile/shell/OverlayHostVisibility.kt
# 发送/停止按钮的自绘图形（配色与形状由用户参考图逐像素定），以及系统 WebView 内核能力垫片。
# 垫片与 locale bootstrap 同批 document-start 注入，是本轮「引擎离线」真因的修法
# （WebView 110 缺 URL.canParse，页面在模块求值期即崩），故随本查点显式登记。
app/src/main/java/com/dsharnessmobile/shell/OverlayActionGlyph.kt
app/src/main/java/com/dsharnessmobile/shell/WebViewPolyfill.kt
scripts/verify-overlay-v2.mjs
scripts/verify-overlay-v2.test.mjs
scripts/verify-state-sync-cdp.test.mjs
# Native WebView geometry follows the IME inset animation.
app/src/main/java/com/dsharnessmobile/shell/MainWebImeLayout.kt
-->

<!-- COVERAGE
# 原生修复助手（K01）：预检与循环护栏是两块独立的纯 JVM 逻辑，前者负责只读采集与
# 去噪、后者负责 append-only 字节预算与去重熔断；app/src 用精确清单而非 glob，
# 故显式登记。新增单测已由 glob:app/src/test/java/com/dsharnessmobile/shell/*.kt 覆盖。
app/src/main/java/com/dsharnessmobile/shell/RepairPreflight.kt
app/src/main/java/com/dsharnessmobile/shell/RepairLoopGuard.kt
-->

原生插件页先探测引擎：OFFLINE 正常引导 → 用户显式启动（复用主操作）→ STARTING 轮询 → ONLINE 读库存；FAILED 提示恢复，离页取消轮询。控制台仍由独立 ConsoleActivity 承载原 bash 会话。

原生管理导航：`GuidePageRenderer` 建 `GuideChrome` 后连接 `GuideManagementController`。齿轮点击与系统返回共用目的页；动画只从当前进度前往 0/240°，不累计角度。三级插件页先消费详情返回，再回管理中心。异步引擎探活仍运行，管理页打开时 `showWeb()` 不抢走当前页面。存储页只展示路径、容量和显式授权入口，不删除用户数据。

原生修复助手（引擎连续启动失败后的离线自救面，K01）：`RepairActivity` 不依赖 Node、WebView、插件或快照。模型配置的唯一解析点是后台 `RepairModelConfig.loadDetailed(...)`：把「根目录缺失」「来源无效」「有路由但缺凭据」分开上报，同目录 `.yaml` 损坏时回退健康的 `.yml` 并使两份来源状态都可核对；`RepairYaml` 读取 BOM、`---`/`...` 文档标记、行内 flow 集合 `{}`/`[]`、indentless block sequence 与 `|2-`/`>2+` 块头，只保留节点种类，遇到不支持的写法拒绝而不是猜。每轮开始前由 `RepairPreflight.collectAndFormat(...)` 生成只读预检：汇总快照事务、运行树、引擎拒绝/退出码、模型来源与 `boot-fail.log`、`boot-diag.log`、`boot-segments.log`、`undo-gate.log` 的有界尾部（32 KiB、最多 200 行），按当前 boot 世代与 `page-ready`、`deferred`、401、`didCrash=false` 等证据去噪，输出 `schema=1` 的脱敏 JSON 且整份不超过 4 KiB（超出时 `budgetTruncated=true`），同一逻辑以无参 `preflight` 工具暴露给模型。

工具循环由 `RepairLoopGuard.LoopTracker` 约束：24 步、60 次调用、累计 128 KiB 输出；单条结果按 UTF-8 与转义后字节做结构化裁剪到 8 KiB（优先保留 `ok/error/code/path/nextOffset` 等字段），调用签名按规范化 JSON 去重（写类同状态一次、读类两次），连续 3 个无进展或全为稳定错误码的批次分别熔断。预算只累计新追加的结果，不重算历史。`RepairModelClient` 对 `chat/completions`、`openai-responses`、`anthropic-messages` 统一请求 SSE 并解析三套事件；同一请求按 `Content-Type` 与有界预读区分 SSE/JSON，网关忽略 `stream:true` 时在当前请求内回退解析 JSON、不重发。Anthropic 回放把同一轮并行的多个 `tool` 结果合并为一条 user 消息的多个 `tool_result` 块，并原样保存 `_anthropic_blocks`（含 `thinking.signature`、`redacted_thinking` 与原始块序）；旧会话没有原块时才按 `reasoning_content` 回退。出站历史严格 append-only：既有助手正文、推理、工具结果与系统提示不重写，只为未返回的调用追加取消结果，以保持提供方 Prompt Cache 前缀稳定。

`RepairActivity` 的运行中插话为形态 A：运行中且输入框有非空白内容时，圆形按钮切换为「插话发送」并把消息排入队列（气泡标「已排队，下轮发送」），在下一个工具批次结束后的安全点送入；运行中且输入为空时是停止。停止、销毁或请求失败会取消未发送队列并如实标记「已取消（未发送）」。流式回答与思考卡按 60ms 合帧增量刷新，最终落盘仍以完整响应为准。

- **顺序**：MainActivity恢复saved/persistent userClosed、构造主WebView/guide/native holders并装精确可信桥；后台startup先共享RootOwnershipJobs，pending延后不读事务；已结算才恢复事务→探活→strict SHA/fresh→必要refresh→spawn→90s轮询→WebUI。
- **CAS所有权**：StartupFlowOwnership的一份CAS状态绑定running/token/generation/destroyed；重复begin不推进世代，旧finally只finish旧token；close/destroy只中断caller，不取消共享root worker。阻塞维护/恢复后及每个UI/引擎后续效果均查generation。ownership pending六次2/4/8/16/30/30秒与普通engine失败5/10秒两次重试分开。
- **#306前台恢复**：ForegroundPageRecoveryPolicy隔离foreground/generation。pause停页面monitor/freeze/stall，后台冻结不是故障证据，迟到JS/auth/theme/probe不能reload/Toast。后台请求合并，rendererGone优先一次quiet recreate，ready前重复crash停native error不loop；显式用户retry可继续。新Activity重绑webViewRef/BrowserHostHolder/Vdisplay holders，旧holder清除做身份校验，保留userClosed/userShutdown；Activity销毁不关闭共享engine。
- **当前锚点**：[onCreate](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#L289>)、[onResume](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#L480>)、[pause/destroy](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#L625-L717>)、[configure/rendererGone](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#L779-L902>)、[recovery](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#L259-L293>)、[CAS flow](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt#L973-L1019>)、[客户端插件失败入口](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt#L317-L342>)、[失败回滚编排](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt#L350-L405>)、[页面控制台分流与失败行解析](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/LogCollector.kt#L780-L837>)、[MainActivity 消费点与闸门](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt#L1057>)。
- **配置/SAF**：MainActivity配置桥现接EngineManager→SnapshotUserData，legacy ConfigTransfer不mounted；同文件DirectoryPickerController仍SAF。排查boot-fail/segments、page-ready/stall、user_shutdown与render-gone分别取事实，不把源码fixture在场写成设备通过。

#### K02 引擎生命周期与保活

- **启动准入**：共享ownership prelude先于事务恢复；UNKNOWN/root-maintenance-busy不进入快照读取/Node启动。EngineManager跨实例STARTING/snapshotRefreshing/runtime完整性/端口归属闸门仍在；HTTP alive不能证明进程所有权。
- **ServiceEpoch**：onStartCommand schedule后台caller，不主线程等root/Binder。每次阻塞后检查instance/epoch/stopped/destroyed/userShutdown/interrupt；retire仅取消本epoch startup/undo caller/watchdog/WakeLockOwner，旧caller不能装新timer或清新状态。
- **有限pending预算**：StartupOwnershipRetryBudget六次[2,4,8,16,30,30]秒，耗尽保持deferred，不spin/replay/reset预算；caller30s超时/取消不取消RootOwnershipJobs共享worker、不finish未知lease。
- **保活与用户关闭**：Service 5s Watchdog assess/plan、通知消费/marker/UndoGate维持；Activity pause只停页面监控，后台真实engine任务仍由Service负责。明确close/swipe-away持久userShutdown，START_STICKY不偷偷复活。
- **wake owner**：WatchdogV2.WakeLockOwner持EpochResourceOwner；获取/续期迟到且owner关闭仅释放一次，旧Service teardown不释放replacement acquisition，无无owner全局release。
- **当前锚点**：[startEngine/STARTING](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt#L1081-L1121>)、[spawn](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt#L1261>)、[shellEnv](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt#L1850>)、[epoch schedule/retire](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineService.kt#L127-L158>)、[retry budget](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineService.kt#L402-L412>)、[wake ownership](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/WatchdogV2.kt#L538-L573>)。
- **证据**：新startup/wiring/resource fixtures未执行；真实陈旧effects=0、caller-vs-worker、wake/后台任务待外验，无本轮APK/hash/PASS。

#### K03 快照事务与更新链

- **严格SHA**：SnapshotFingerprintPolicy要求内嵌64hex；fresh须node在场及durable committed fingerprint匹配。缺/非法metadata在抽取/事务/refresh/spawn前拒绝，无legacy/degraded旁路、不无限解压，既有用户数据不被坏包改变。
- **顺序**：ownership prelude已结算→recoverInterruptedRefresh→probe/fresh→refresh；factory refresh暂存解压→SnapshotUserData.prepareStagedSnapshot→journal/factory swap→durable fingerprint→finish。在线更新下载校验后写ONLINE_UPDATE/STAGED journal、只stage/swap `usr`，保留 `.snapshot-previous/usr` 到 HEALTHY 探活；健康时写 ONLINE_COMMITTED 并收尾，冷启动的未提交 SWAPPING/SWAPPED 回滚至旧 usr。在线健康身份 `.online-snapshot` 保存 base（内嵌 SHA）与 archive SHA；same-APK冷启保持在线树新鲜，APK快照变化转回factory refresh。未知purpose/phase与ONLINE_COMMITTED非在线事务 fail closed 并保留现场；恢复拒绝且marker仍在时Activity不再probe、服务不再装配看门狗启动运行时。
- **#304真源**：preserve settings.yaml.imported，marker属安装不是factory；marker或活web patch已在且无legacy YAML则抑stage factory seed，profile-local marker同理；backup不复活已迁移YAML。pre-spawn仅quarantine已知旧blank模板，不动custom配置。configurationDocument选真实web cordis.patch.yml，活patch缺失不fallback历史/factory；显式export公共副本警告key、import仅同格式先backup再atomic replace。
- **边界**：runtime库/links完整性与snapshotRefreshing仍为启动前闸门；工厂事务与在线事务共用唯一 journal，不能并发；在线更新仅替换usr，legacy `usr-old` 不作新事务归属证明且不由新路径递归删除；profile清单合并不是任意整树覆盖；UndoGate保留既有known-good护栏。
- **当前锚点**：[SHA](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/SnapshotFingerprintPolicy.kt#L7-L22>)、[fresh/refresh](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt#L103-L154>)、[recover](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt#L325>)、[stage/quarantine/active document](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/SnapshotUserData.kt#L50-L143>)、[配置桥](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt#L1218-L1242>)、[客户端失败一次性入口](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/UndoGate.kt#L165-L183>)、[点名唯一可拔条目](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/PluginMounts.kt#L259-L269>)、[外科拔除入口](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/PluginMounts.kt#L470-L471>)。
- **待外验**：假provider/key跨冷启/换树/rollback/中断保留；坏SHA真实终包拒绝；目标0.2 runtime assets重出/双ABI最终字节与hash。历史尺寸/hash不是本轮测量，未构建不填造。
- **0.14.6 增量：APK 更新路径与不变量（三条主项 + 两个同族派生项）**（可判据，逐条可查）：
  - **唯一状态机与推进者**：`ApkUpdateController`（`app/src/main/java/com/dsharnessmobile/shell/ApkUpdateAction.kt:228`，Activity 作用域）；
    八态 `idle/checking/up-to-date/available/downloading/installing/need-permission/failed`（`:197-205`）。
    引导页按钮（`app/src/main/java/com/dsharnessmobile/shell/GuidePageRenderer.kt:924#expect=private%20fun%20onCheckButton()%20%7B`，`onCheckButton` 只发检查）与设置页那一行经 `observe`（`:365`）**读同一份状态**。
    唯一桥入口 `AndroidBridge.apkUpdate(action=status|check|install)`（`app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt@500dc7a1`）。
  - **不变量 1（不占用主按钮与相位）**：APK 更新只改次级提示/次级按钮，APK 路径上 `applyGuidePhase` / `primaryButton` 引用数 = 0；
    「更新中」不再出现在 APK 路径。反例锚点 `UpdateCheckerTest.kt:393`（`updateNeverHijacksPhaseOrPrimaryButton`）。
  - **不变量 2（收敛由发起方保证）**：超时兜底是发起方责任，`watchdog = Runnable { onTimeout() }`（`ApkUpdateAction.kt:261`）
    / `armWatchdog`（`:321`）/ `disarmWatchdog`（`:326`）/ `onTimeout`（`:335`）/ `timeoutReason`（纯函数 `:607`）/ `release`（`:344`）；
    check（`:380`）与 download（`:401`）两处都 arm，任何终态必落如实文案。
    反例锚点 `UpdateCheckerTest.kt:364`（`timeoutAlwaysConvergesToHonestTerminalText`）。
  - **不变量 2a（元数据检查共用同一条期限）**：`UpdateCheckDeadline` 从受理贯穿到结果发布——
    六档来源共用一条单调时钟总期限（`UpdateCheckDeadline.TOTAL_MS` = 200 秒，覆盖六档 182 秒的
    连接/读取子预算），每档子期限跨重定向不刷新、连接与读取都从中扣；到期由 `metadataTimers`
    主动断开阻塞连接，发布侧在 epoch 锁内再查一次期限（`ApkUpdateAction.kt:597#expect=internal%20fun%20publishCheckResult(r%3A%20UpdateChecker.CheckResult%2C%20e%3A%20Int)%20%7B`）。
    因此"迟到的有效兜底结果"不会作废，"超时"也不会被一条迟到的成功结果伪造成成功。
    正/负控：`UpdateCheckDeadlineTest`（10 例，把 `TOTAL_MS` 改回 120 秒即判红）。
  - **不变量 2b（单一真源：`canStart` 与受理判据必须同表达式）**：`canStart` 直接由 state 派生
    （`snapshotJson` 的 `state == STATE_AVAILABLE`，`:71`），与 `beginDownload()`（`:140`）的受理判据**同一表达式**。
    旧实现把 `canStart` 绑在一个独立的「有没有待装新版」字段上，其语义**弱于**真实受理条件（`state == available` **且** 该字段非空），
    于是出现过 `state:"failed"` 与 `canStart:true` 并存 => 页面按契约改发 `install` => 壳侧回 `busy` => 用户点重试恒得
    「上一次更新动作仍在进行中」而**实际什么都没在跑**（除杀应用无出路）。该字段已删除，运行时由 `invariantViolation()`（`:271`）
    逐相位断言（`canStart` 必须等于 `s == STATE_AVAILABLE`，`:279-281`）。
  - **不变量 2c（拒绝必须按真实原因分档，不得笼统报忙）**：`start()`（`:394`）三档 —— 无待装新版回 `no-pending`（`:396`）、
    真有在途动作回 `busy`（`:398`）、其余（failed/up-to-date 等）回 `not-available`（`:399`）。
    旧实现只要 `currentResult` 非空就回 `busy`，这正是上述死循环的用户可见形态。
    **例外（显式化，勿误以为全线都有兜底）**：快照联调路径 `runUpdate`（`app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:1365#expect=if%20(marker%20%3D%3D%20null)%20%7B`）**无超时兜底**；
    它的 adb 显式 intent 触发入口**已随 #682 移除**（`ACTION_UPDATE` 的处理分支直接删除：导出的 launcher Activity 无法区分「adb 联调」与「任意第三方应用」，两者走的是同一条显式组件 intent，故收口；`runUpdate` 定义保留在 `EngineStartFlow.kt`，但当前无任何外部 intent 入口）；
    回执守卫在 `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:1371#expect=%2F%2F%20%E4%B8%80%E6%AC%A1**%E8%A2%AB%E9%9D%99%E9%BB%98%E4%B8%A2%E5%BC%83**%E7%9A%84%E5%90%AF%E5%8A%A8%E8%AF%B7%E6%B1%82%EF%BC%88%E7%94%A8%E6%88%B7%E6%8C%89%E4%BA%86%E6%8C%89%E9%92%AE%20%2F%20%E5%9B%9E%E5%88%B0%E5%89%8D%E5%8F%B0%EF%BC%8C%E5%BC%95%E6%93%8E%E5%8D%B4%E6%B2%A1%E8%B5%B7%E6%9D%A5%EF%BC%89%E3%80%82`，代次作废即静默丢弃回执、不落终态。见 `docs/AGENTS/known-gaps.md`。

    > **补记（#1028）：为什么不能把 `#773` 分支的文档整份合进 main**
    > 本轮恢复这句时试过三条路，都被门禁当场挡下，记录以免后来者重走：
    > 1. **直接取 PR 分支的文档** → 其中 900+ 条锚点指向搬迁后的代码行，`check-code-map` 判 `bad-anchor-content`；
    > 2. **手工补 `#expect=`** → 散文/区间引用（如 `:927-960,1023`）会被门禁把**整行**当成期望值，反而写坏 6 处；
    > 3. **`--derive-anchors`** → 会改写 1200+ 处引用并造出无效符号锚点（例如给 SnapshotTransaction 的 finish 造符号锚，而其内容不在符号体内），刷新当场失败。
    >
    > 最终做法：**只取那几句正文**（`#682` 入口移除 + `@JavascriptInterface` 计数），粘进 main 版本对应位置，
    > 锚点全部沿用 main 现有形态（新增引用必须带 `#expect=<行内容前缀>`）。
  - **不变量 3（不碰共享页面桥对象）**：壳侧对 `window.__dshBridge` 写入面 = 0。
    反例锚点 `UpdateCheckerTest.kt:426`（`updatePathNeverTouchesTheSharedPageBridgeObject`）。
  - **快照链已下线**：`startUpdateCheck` 无任何调用点（定义保留于 `app/src/main/java/com/dsharnessmobile/shell/EngineStartFlow.kt:534#expect=fun%20startUpdateCheck()%20%7B`，两个测试按该签名切片，不得当死代码删除）。

#### K04 页面桥与原生控制入口

- **一句话**：页面仍通过 `window.androidBridge` / `window.dshBackBridge` 与壳侧同步交互；设备动作不再进入 HTTP 控制队列，而由独立的 phone-control 插件经应用私有 Unix socket 交给壳侧原生宿主。Rust 控制器持有计划、授权代次、屏幕范围与回执；Kotlin 只按计划执行。
  - 托管 CUA 在 API 28/29 仅允许通过无障碍读取真实屏，`all` 实际只允许 `real`。API 30 起，`virtual-only` 首次发现或显式选择范围内的 `virtual-1` → `cuaPrepareVirtual` → `PhoneControlCua.prepareVirtual` → `VdisplayController.create(appOwnedCua=true)`。`all` 仅在选中 `virtual-1` 时准备。`real-only` 禁止建屏，也不会回落虚拟屏。
- **入口/触发**：
  - 页面桥：`MainActivity` 安装桥面并经 `BridgeOriginGuard` 校验来源；浏览器、文件、设置与返回键仍走这条同步面。桥的方法面与页面声明由 `scripts/check-bridge-symmetry.mjs` 守。
  - 引擎鉴权：`EngineAuth` 仍服务页面、通知 WS 与共享 HTTP 路由；服务缺失或 cookie 失效必须刷新，不把本地未过期值当已授权。
  - 原生控制：`EngineService.onCreate` 调 `NativeControlRuntime.ensureStarted`；宿主在后台初始化 `files/.native-control/control-v1.sock`，`EngineService.onDestroy` 才 `stop`。Node 重启不重建 Rust 控制器、代次与 journal。
  - 共享文件令牌：`DeviceControlService.token(context)` 继续生成并持久化 `dsh-adb.xml` 的 `controlToken`，供共享文件来件路由复用。它与手机控制 IPC 独立；本轮没有把新 phone-control 会话鉴权改为该令牌。
- **运行顺序**：
  1. 页面调用桥 → 主线程或 JavaBridge 线程完成设置、浏览器或文件动作；返回值仍是同步 JSON。
  2. 模型调用手机工具 → phone-control 校验可信会话与当前档位 → `NativeClient` 读 capabilities → 按 `epoch` 与目标屏 `generation` 发一次 execute。旧版和隔离入口要求 `danger-full-access`。托管 CUA 在 `read-only`、`workspace-write` 或 `danger-full-access` 下都须复查本次操作许可，并按屏申请会话授权。`read-only` 的外部节点点击或写入另需单次审批。
  3. 私有 socket → `NativeControlSocketServer` → `NativeControlDispatcher` → Rust 控制器生成 `DispatchPlan`；计划选定 a11y、shizuku、浏览器宿主或虚拟屏适配。
  4. Kotlin 适配执行并回 `ok/code/executed`；Rust 记账后再回 JSON。没有 pending/result 长轮询，也没有第二条能力判定。
- **嵌套与线程**：页面桥最多三层（JS → JavaBridge → 壳侧同步入口）。手机链是 `execute → NativeClient 帧 → socket → dispatcher → platform adapter`；每次调用持有独立的异步等待，不占 Renderer 或主线程。原生宿主、无障碍、Shizuku、虚拟屏与浏览器各有限并发线程；失败后不重放已派发请求。
- **耦合**：`EngineService` 生命周期、`NativeControlRuntime`、`NativeControlHost` 与 socket 端点必须同源；端点固定在 `DSH_FILES_DIR/.native-control/control-v1.sock`。共享浏览器事实仍由 bridge 的 `native-shared-bridge.ts` 提供 `controlExec` 外壳，但它只接受 browser op，手机 op 会被明确拒绝。
- **已知缺口**：Root UID 0 与 privileged shell 的完整迁移尚未完成。Kotlin 的 `ShellOps`、Root lease/fence 与 Shizuku 低层执行仍存在，但 phone-control 当前注册面不含 `shExec/shPull/shPush/shRemove`，旧 bridge 的 `execAdbShell/execAdbLine` 已删除。不得把现有代码存在写成「整条特权面已迁移」。
- **关键坐标**：
  - `app/src/main/java/com/dsharnessmobile/shell/EngineService.kt:50#expect=override%20fun%20onCreate()%20%7B` — 原生宿主与通知服务的启动点
  - `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlRuntime.kt:24#expect=fun%20ensureStarted(context%3A%20Context)%20%7B` — 后台打开宿主与 Shizuku 文本能力观测
  - `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlHost.kt:25#expect=platform%3A%20NativeControlDispatcher.Platform%2C` — 私有目录、身份校验与 socket 启动；每个 execute 先调 `EngineService.instance?.noteWakeActivity()`
  - `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeEnvironmentExecution.kt:40#expect=%2F**%20只有%20Rust%20的%20prepareEnvironment%20计划（控制内存、Shizuku%20后端、无屏幕）归本适配器。%20*%2F` — 只关/恢复三项动画倍率，无输入法逻辑
  - `app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt#token@1247427a` — 共享文件令牌，独立于手机 IPC
  - `plugins/dsh-android-bridge/src/native-shared-bridge.ts:159#expect=export%20function%20createNativeSharedBridge(` — 仅浏览器 op 的共享适配
  - `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt:949#expect=internal%20fun%20escapeLineSeparators%28quoted%3A%20String%29%3A%20String%20%3D%20quoted`（`jsString` 注入转义实现）
  - `app/src/main/java/com/dsharnessmobile/shell/BackGate.kt:30#expect=fun%20decide%28canGoBack%3A%20Boolean%2C%20pageResult%3A`（`decide` 三输入判定）
  - `app/src/main/java/com/dsharnessmobile/shell/EngineAuth.kt:175#expect=*%20%E6%97%A5%E5%BF%97%E5%87%BA%E5%8F%A3%E8%84%B1%E6%95%8F%EF%BC%880.13.8%20%23184%EF%BC%9B0.14.1%20%E6%94%B9%E4%B8%BA%E7%94%A8%20%5BREDACT_RE%5D%EF%BC%89%EF%BC%9A%E6%8A%8A%E5%90%AF%E5%8A%A8%E4%BB%A4%E7%89%8C%E6%9B%BF%E6%8D%A2%E4%B8%BA`（`refresh` 主体：对象锁 + 同步 HTTP）
  - `app/src/main/java/com/dsharnessmobile/shell/MuxClient.kt:201#expect=sendFrame(out%2C%200x1%2C%20streamOpen.toByteArray(Charsets.UTF_8))`（文本帧重组缓冲，唯一跨帧累积点）
  - `app/src/main/java/com/dsharnessmobile/shell/ControlAudit.kt:33#expect=object%20ControlAudit%20%7B`（`result` 恒 ok，仅审计语义）

#### K05 无障碍控制面

- **一句话**：`DeviceControlService` 只负责系统无障碍绑定与共享文件令牌，保留兼容的 `WindowPick`；语义树、点击、长按、输入、滚动、滑动、全局动作与截屏由原生计划调用 `NativeAccessibilityPlatform` 执行。应用不注册输入法，也不切换用户键盘。
- **入口/触发**：
  - 系统绑定 → `DeviceControlService.onServiceConnected` 记录 `dsh-adb.xml` 的 `a11yEnabled` 并公布原生平台实例；解绑或销毁清理该实例，不再登记旧控制载体。
  - 手机工具 → phone-control → Rust 计划 `backend=a11y` → `NativeA11yExecution.execute`。服务不在线时结构化拒绝 `a11y-offline`，不回退真实屏 0。
  - 无障碍事实：`NativePlatformFacts.capture` 读取 enabled/online、每屏支持 op 与屏幕注册表；Rust 只按这些已测事实选通道。
- **运行顺序**：计划携带 `screenId/displayId/width/height/epoch/generation`。快照经 `NativeAccessibilityPlatform.snapshot` 生成原始树，由 Rust 编码；动作先校验节点路径再执行；滑动接受任意两个不同端点，A11y 优先，`pointGesturesSupported` 为假时由 Rust 改选 Shizuku 固定 argv；截屏与区域读取返回原始帧，由 Rust 编码、裁剪与限频。结果只回 `executed=yes/no/unknown` 与稳定 code。
- **嵌套与线程**：系统回调在主线程；快照与动作在适配器限定预算内等待平台回调。主线程不做磁盘、Binder 或长等待。没有轮询工作线程、HTTP 心跳或旧 handle 分支；无连接即失败关闭，不能靠心跳新鲜度冒充在线。
- **托管 CUA 焦点输入**。在获准屏幕上，`typeText` 和 `paste` 经 `setText` 无 ref、`clear=false` 形态进入原生计划。无障碍和具备可选事务 26 的 Shizuku 共用 `AndroidFocusedEditor` 与 `FocusedTextEdit`，复核同屏窗口、焦点、正文和选区，回读文本与光标。原生许可仅能各执行一次文本写入与必要的光标恢复。不会读写剪贴板或自动重放。
- **输入与手势**：`android_ui_input` 的 `text` 与键盘注入是二选一的两条路：节点目标走无障碍 `ACTION_SET_TEXT`；真实屏聚焦编辑器可由 Rust 改选 Shizuku `ACTION_SET_TEXT`，写入前复查焦点与原值，写入后回读。`keyEvent` 走 Shizuku 固定键码，只接受 `enter/tab/escape/backspace/delete/space/up/down/left/right/back`，模型不能传任意 keycode。虚拟屏的 `global` 只允许 `back`，经 Shizuku 下发；无障碍全局 API 不作用于虚拟屏（`NativeShizukuExecution` 只把 `global` 计划交给 Shizuku 适配，`NativeAccessibilityPlatform.globalActionsSupported` 对虚拟屏返回假）。三者都不注入剪贴板、不改默认输入法。
- **已知缺口**：`swipe`、`keyEvent`、虚拟屏 `global back` 与 `prepareEnvironment` 只有 JVM/Rust 单测，尚未有真实设备回执；不得写成已验收。
- **关键坐标**：
  - `app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt:96#expect=internal%20fun%20nativePlatformService()%3A%20AccessibilityService%3F%20%3D%20instance` — 原生适配只取既有绑定实例
  - `app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt:190#expect=internal%20object%20WindowPick%20%7B` — 兼容窗口判别，不承载语义执行
  - `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeA11yExecution.kt:31#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` — 计划到平台适配的唯一入口
  - `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeAccessibilityPlatform.kt#snapshot@283c5e06` — 原始树读取
  - `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePlatformFacts.kt#capture@b446ffc0` — 已测能力与屏幕事实

#### K06 特权执行、屏幕范围与本地文件面

- **Shizuku 建链**：`kickBind/ensureBound` 在锁内创建独立 `BindAttempt`，由主线程 `bindOnMain` 注册；重置/20s 超时先作废代次、释放该代等待锁，再排队 `discardOnMain`（先注销 SDK 缓存、再移除远端），之后的新绑定按 FIFO 执行。回调须同时匹配当前 attempt 与 generation；主线程调用者立即回读，不能等待同线程回调。

- **执行门**：ShizukuTransport 固定 argv，特权准入由 Rust `shell_policy.rs` 判定；`shExec` 只放行只读查询，`rootExec` 与 `termuxExec` 各走独立授权。su 仅在精确派发前通道不可用 fallback 一次，policy refusal/nonzero exit/timeout/Binder 未知不重放。有效 versionCode AI consent 与应用 su 授权分离，uid2000 不是 root；会话 danger 与 native screen scope 继续复查。`prepareEnvironment` 只开关三项框架动画倍率，原值先落盘再写、每步复核 dispatching、失败不重放；不修改输入法。`NativeEnvironmentExecution` 已接进 `NativeControlRuntime`。
- **durable admission**：RootExecutionFence(Context)锁前/锁内查RootMaintenanceLease；fair read timed tryLock(0,MILLISECONDS)尊重writer。真正UID0dispatch前commit epoch/start/operation，epoch或commit失败零派发；Shizuku RpcLease持久化后复查identity/consent，每pull/push chunk本地准备后RPC紧前再查。
- **结算/boot**：generic exit/drain/read/cleanup/Binder未知留UNKNOWN，阻止新受控RPC/维护/startup；sameboot应用restart/recreate/reset不清，且租约带派发证据（`RootMaintenanceLease.markDispatched`，su 在 `RootAccess.execPrivileged` 派发前、Shizuku 在 `RpcLease.beforeRpc` 取租约后写）后不再自动清算，只能用户显式清除。仅同boot-id/boot-count非空且值改变证明真boot，scheme切换不清，无隐式清除（已派发租约只有用户显式清除出口）。helper完整JSON+确定exit0/2可finish，包括已确认partial仍ok=false；畸形/缺字段/截断不finish。
- **判据/留痕**：唯一root通道判据＝`ShizukuTransport.probeRootChannel`（原始信号经可注入的`RootProbeEnv`）＋纯函数`decideNoRootChannel`，只认三类证明、其余UNKNOWN；自动清算准入＝纯函数`autoClearAllowed`（通道ABSENT 且未派发 且租约结果可信即`!unknown` 且无在飞维护，四条件缺一不可），`LeaseClearProbe` 把每次判定与原始信号明细写 `files/lease-clear-probe.log`（有界8 KiB）。
- **honest pending**：RootOwnershipJobs合并当前lease与worker，lease未finish则running/pending/completedAt=0/operation/overdue；旧result不盖新UNKNOWN。caller最多30s，cancel只caller，不cancel shared worker、不重复helper；UI立即request，既有poll读实际结果。
- **immutable IO/capture**：ProcIo独立kill/各stream close daemon与共同cleanup join预算，readError不是EOF，返回partial不随late reader变；ShizukuCaptureIo private .part，writer/flush/close全结束且flags完整才publish，失败spoolReady=false/path空。transfer offset仅acknowledged bytes，partial/noReplay不承诺失败chunk无副作用。
- **固定维护**：held-FD no-follow、访问前cap/depth/deadline、fstat/fchown/fstat、signed-APK helper五参数；protected_hardlinks不明拒绝，foreign/hardlink/device/root-writable-by-others拒绝；不restorecon、不隔离外部root namespace。详见 [Root维护](<dsh-mobile-apk/docs/AGENTS/ROOT-MAINTENANCE.md>)。
- **当前锚点**：[lease](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/RootMaintenanceLease.kt#L23-L105>)、[fence](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/RootExecutionFence.kt#L18-L34>)、[jobs](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/RootOwnershipJobs.kt#L21-L91>)、[su ack](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/RootAccess.kt#L219-L342>)、[RPC lease](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/ShizukuTransport.kt#L727-L800>)、[capture](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/ShizukuUserService.kt#L309-L389>)、[IO](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/ProcIo.kt#L84-L174>)。
- **文件边界**：legacy ConfigTransfer未mounted；配置由EngineManager→SnapshotUserData；同文件SAF picker仍在。FileIncoming/PathOpen白名单不随Browser HTTP放宽。新增fixtures未执行，非真实UID0验收。

#### K07 虚拟屏宿主

- **一句话**：模型或侧栏请求由 NativeVdisplayExecution 接收 Rust 计划，再调用 VdisplayController.executeAuthorized 建屏、销毁、输入或拉起应用；viewer Surface 只由 VdisplayHost 接管。托管 CUA 经 SettingsVirtualLaunch 检查目标应用的任务归属，确认启动后再关闭起始页。
- **入口/触发**：
  - 模型：phone-control 的 vd 工具 → 原生 socket → Rust 计划 `backend=shizuku` 或独立授权 `backend=root`（`ShizukuOrRoot`）→ `NativeVdisplayExecution`；计划必须带 `virtual-N` 与已注册屏的 `generation`，创建与信息查询例外。`launchApp`（display 0）与 `keyEvent`（真实屏 / 已注册虚拟屏）同样采用 `ShizukuOrRoot`，`backend=root` 由 `NativeShizukuExecution` 经 `VdisplayController` 直连 `su` / uid 0 通道执行。
  - 侧栏与设置页：`window.androidBridge.vdisplayStatus/vdisplayCreate/vdisplayDestroy/vdisplaySelect/vdisplayBounds/forceDestroyVdisplay...` 仍经 `MainActivity` 直调控制器。
- **运行顺序**：托管准备在分配和显示窗口前复核主开关、范围、连接代次和取消状态，可仅凭在线无障碍通道创建应用自有屏。窗口确认后只刷新同一分配的元数据。旧版 vd 计划把操作、别名与参数严格绑定，worker 在调用控制器前复核授权。呈现走两阶段 bounds 与 Surface 仲裁。输入与拉起使用固定 argv。
- **运行顺序**：计划先把操作、别名与参数严格绑定；授权在调用控制器的 worker 内立即复查，拒绝或异常都不得伪装成已执行。建屏仍走 Shizuku 绑定与五 flag；呈现仍走两阶段 bounds 与 Surface 仲裁；输入与拉起使用固定 argv，而不是模型拼出的 shell。
- **设备验证**：`virtual-only` 不开放真实屏。虚屏创建、节点操作、截屏与 viewer 流程均须另做设备验收，JVM 测试只覆盖代码层。
- **已知缺口**：`virtual-only` 不开放真实屏。最新 Shizuku-only 虚拟屏输入、手势和 viewer 流程仍待设备验收。不得把 `NativeVdisplayExecutionTest` 的 JVM 结果当作设备通过。
- **关键坐标**：
  - `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeVdisplayExecution.kt:35#expect=override%20fun%20execute(callId%3A%20String%2C%20plan%3A%20JSONObject%2C%20args%3A%20JSONObject%2C%20refreshFacts%3A%20()%20-%3E%20Boolean%2C` — 计划绑定与最终授权
  - `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:650#expect=internal%20fun%20executeAuthorized(` — 唯一授权执行入口
  - `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:568#expect=val%20created%20%3D%20manager.createVirtualDisplay(` — 建屏与 generation
  - `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:200#expect=internal%20fun%20nativeDisplayAllocations()%3A%20List%3CNativeDisplayAllocation%3E%20%3D%20synchronized(lock)%20%7B` — 原生能力事实的屏注册表
  - `app/src/main/java/com/dsharnessmobile/shell/VdisplayHost.kt#applyStageBounds@508da45f` — 舞台几何与 Surface 交接

#### K08 浏览器宿主

- **Session/tab authority**：controlOp在main捕获workspace/tab/modelTabId，后续main片段/异步snapshot/ref/tap校workspace/tab/view/generation。UI viewer focus分开，查询隐藏Session不抢stage；identity/viewport/error/refs per-tab，close不destroy/paint邻Session。
- **可信UI窄command**：仅status/tabs/open/select/close/back/forward/reload，payload词汇/session/uiTabId/tabId先验证；poll不创建renderer，GUI occurrence只依据native ownership绑定。bounds/identity/viewport目标明确、临时上下文restore；旧HMR hide不遮邻tab。atomic model open先校全部options、重建只目标且不重放旧URL。
- **profile**：新WebView首操作set/get非Default，再settings/JS/load/root attach；每Session稳定hash名与自有cookie/storage/worker。MULTI_PROFILE unsupported/赋值/策略失败拒绝不fallback Default。仅验证隔离后放HTTP/LAN/loopback，默认3080 protected origin仍拒，anonymous构造开关false；非profile拒loopback。危险scheme/userinfo/unspecified/link-local/metadata拒，TLS不override，worker依captured owning profile策略。limited clear不保证IndexedDB/CacheStorage/registration擦除。
- **官方UI**：private MIT BrowserBody/Title/controller与SOURCE/LICENSE；Sidebar指南/tab/dock通过注册消费，不搬Electron/Iframe或feature runtime API。NativeBrowserSession/adapter把GUI occurrence映射native tab，custom菜单真实sidebar.right.tab.menu.item；stage只cover viewport、dialog/menu时hide；HMR/unmount hide-only、explicit close destroy。
- **Windows身份**：UA/JS platform/UA-CH按Windows NT/Win32/Windows选择，Chromium版本实际UA优先；不支持/失败uaChApplied=false。源码已改不等于真实请求/站点通过。
- **当前锚点**：[command](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#L389>)、[target UI](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#L571-L664>)、[captured control](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#L666-L778>)、[profile-first](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#L817-L842>)、[atomic open](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#L1317-L1393>)、[identity](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#L1499-L1634>)、[profile](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/BrowserHostProfile.kt#L45-L119>)。
- **待外验**：provider兼容、跨端口cookie/storage/worker隔离、redirect/WS等请求入口、真实多tab任务/舞台点击/Windows headers；未构建、未执行，不用旧head绿灯替代。

#### K09 悬浮球与面板

- **一句话**：系统级悬浮球与展开面板的全套交互面——常态三窗口生命周期（块J 起隐藏态多一个懒建的召回条窗）、**隐藏/召回**、拖动钳制、状态行/待答卡渲染、应答回流引擎、完成态常驻文案与自动收起。
- **入口/触发**：
  - 启停：设置页开关（桥 `androidBridge.setOverlayEnabled` → `MainActivity.kt:2082#expect=onSetOverlayEnabled%20%3D%20%7B%20enable%20-%3E%20OverlayController.setEnabled(this,%20enable)%20%7D,` 的 λ）与回前台补启 `MainActivity.kt:1175#expect=OverlayController.ensureStarted(this)` 经 `OverlayController.setEnabled/ensureStarted`；停：`OverlayController.stop`、`EngineService.kt:116#expect=override%20fun%20onTaskRemoved(rootIntent%3A%20Intent%3F)%20%7B`（划掉后台=完整停机）。
  - 球手势：球窗 `ACTION_UP` 未移动 → `togglePanel`（`OverlayService.kt:672#expect=if%20%28%21moved%29%20%7B%20togglePanel%28%29%3B%20return%40setOnTouchListener%20true%20%7D`）；拖动中每帧钳制并同步光环。
  - 隐藏/召回（块J）：展开面板顶行 `隐藏` 入口（`OverlayPanel.kt:307`）→ `OverlayService.hideBall()`（`OverlayService.kt:591#expect=internal%20fun%20hideBall%28%29%20%7B`，收面板 + 球/光环 `removeView` + 建召回条）；点召回条 → `OverlayService.recallBall()`（`OverlayService.kt:617#expect=internal%20fun%20recallBall%28%29%20%7B`，收条 + 光环/球按 z 序重新 `addView`）。
  - 数据触发：10s 探活 `scheduleProbe`（`OverlayService.kt:822#expect=private%20fun%20scheduleProbe%28%29%20%7B`）、MuxClient 的 `$events` WS 帧（`OverlayPanel.kt:85`）、与通知共用 FileObserver 并按文件名分发 `.live.ndjson`（`OverlayLiveFeed.kt:38#expect=fun%20startWatcher%28%29%20%7B`）。
  - 面板手势：状态行长按=报告栏、三击=跳应用（`OverlayPanel.kt:421`）；发送/停止=输入行两按钮（`OverlayPanel.kt:306/318`）。
- **运行顺序**：
  1. `onCreate`（`OverlayService.kt:291#expect=override%20fun%20onCreate%28%29%20%7B`）：创建悬浮界面 → `live.startWatcher` → `scheduleProbe` 在后台线程立即启动首轮探活 → `panel.startMux`，进入稳态。
  2. 稳态三条事件源都 `main.post` 汇聚到主线程改状态：探活（工作线程 `EngineProbe.check`）→ `applyAgentStatus`/`setHalo(deriveHalo())`；WS 帧（MuxClient 读线程 → `handleMuxFrame`）→ pending 表与忙态；live 文件（FileObserver 回调线程 → `drainLive`）→ busy/工具计数/完成语义标签。任一变化都收口到 `updateBallOnly()` + `deriveHalo()`。
  3. 用户动作：点球 → `showPanel`/`hidePanel`（主线程增删面板窗、消费完成位、刷新会话选择器）；发送/停止/应答 → `postRpc`/`postEventResult`（工作线程 HTTP）→ `main.post` 回调再改状态。
  4. 轮次结束（`api-session/status running=false` 或 `.live.ndjson turn_end`）：清 pending → 置完成位 → 满足条件时 900ms 后自动收起；控制权交回宿主（点球重开）或 K10（报告栏数据源）。
  5. `onDestroy`（`OverlayService.kt:342#expect=override%20fun%20onDestroy%28%29%20%7B`）：停止探活线程、停 watcher、关 mux、收报告栏、**收召回条（块J）**、清零避让帧、移除窗口。
  6. 隐藏态（块J）：`hideBall` 把球/光环离窗并留召回条、`recallBall` 反向（按同一 z 序重新入窗）——两者都在主线程，且**都不触碰**探活/Mux/live 三条事件源（隐藏期间状态照常维护，召回即最新）。转屏时隐藏态提前返回，只把条按新屏幕重新贴边（`OverlayService.kt:145#expect=if%20%28useV2%20%26%26%20v2%20%21%3D%20null%29%20return`）。
- **嵌套与线程**（≤3 层）：
  - 主线程：`onCreate` → `buildRoot` → `wm.addView`×3；`ACTION_UP` → `togglePanel` → `showPanel` → `panel.buildUnit` → `refreshSessionPicker`。
  - 主线程（块J）：`hideBall` → `hidePanel` → `wm.removeView`×2 → `recall.show` → `wm.addView`（召回条）；`recallBall` → `wm.removeView`（条）→ `wm.addView`（光环、再球——z 序不可反）。
  - MuxClient 读线程 → `OverlayPanel.handleMuxFrame` → 主线程 `handleEventValue` → `applyAgentStatus`（`OverlayService.kt:764#expect=internal%20fun%20applyAgentStatus%28agentId%3A%20String%2C%20running%3A%20Boolean%29%20%7B`）→ `panel.updateBallOnly` → `halo.setHalo`（内部再 `main.post` 一次，`OverlayHalo.kt:113`）。
  - FileObserver 回调线程 → `OverlayLiveFeed.drainLive`（读文件）→ 主线程 `onTurnEnd`/`dropPendingFor`/`renderPanelOnly`。
  - 工作线程：`postRpc`、`postEventResult`、`probeEngine` 的 `HttpURLConnection` 调用 → `main.post` 回调。
- **耦合**（具体符号）：
  - 偏好键：`overlay_display` 的 `auto_collapse_on_done`（`OverlayService.kt:717#expect=getSharedPreferences%28%22overlay_display%22%2C%20MODE_PRIVATE%29.getBoolean%28%22auto_collapse_on_done%22%2C%20true%29`）与 `template_thinking`/`template_tool`/`template_completion`（`OverlayPanel.kt:387/390/396`）；`dsh-overlay` 的 `enabled`（`OverlayController.kt:22-23`）。
  - 跨块符号：`OverlayService.instance`（`OverlayService.kt:1387#expect=var%20instance%3A%20OverlayService%3F%20%3D%20null`）被 `OverlayController.isEnabled`、`NotifyCenter.kt:172#expect=%2F**%20%E6%B8%A0%E9%81%93%E8%A2%AB%E7%94%A8%E6%88%B7%E9%99%8D%E7%BA%A7%20%E2%86%92%20%E8%AF%A5%E8%AF%AD%E4%B9%89%E5%8F%AA%E8%83%BD%E9%9D%99%E9%BB%98%EF%BC%88%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%98%BE%E7%A4%BA%E9%99%8D%E7%BA%A7%E6%96%87%E6%A1%88%EF%BC%89%E3%80%82%20*%2F`、`MainActivity.kt:1857#expect=if%20(isEngineSource(url))%20OverlayService.instance%3F.replayFrame()` 读；`OverlayService.frameConsumer`（`OverlayService.kt:1395#expect=var%20frameConsumer%3A%20%28%28String%29%20-%3E%20Unit%29%3F%20%3D%20null`）被 `MainActivity.kt:1145#expect=OverlayService.frameConsumer%20%3D%20%7B%20js%20-%3E` 写、`MainActivity.kt:1373#expect=OverlayService.frameConsumer%20%3D%20null` 清。
  - 服务级共享字段：`activeSessionId`/`userPinnedSession`/`engineRunning`/`sessionBusy`/`toolCount`/`optimisticBusyAt`/`currentToolName`/`pendingKind`/`panelOccupied`/`completion`/`report`/`recall`/`hidden`（`OverlayService.kt:92#expect=%2F%2F%20%E2%94%80%E2%94%80%20%E5%BC%95%E6%93%8E%E7%BB%B4%2F%E4%BC%9A%E8%AF%9D%E7%BB%B4%E7%8A%B6%E6%80%81%EF%BC%88%E5%8D%8F%E4%BD%9C%E7%B1%BB%E7%BB%8F%20internal%20%E5%85%B1%E4%BA%AB%EF%BC%89%20%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80%E2%94%80`）由 OverlayPanel/OverlayLiveFeed/OverlayHalo/OverlayRecall 直接读写（`hidden` 由 OverlayService 持有、`OverlayRecall` 只经 `svc.recallBall()` 回调，见 ARCHITECTURE.md 的单向纪律）。
  - 网络与鉴权：`http://127.0.0.1:3080/api/<method>`（`OverlayService.kt:859#expect=internal%20fun%20postRpc%28method%3A%20String%2C%20payload%3A%20JSONObject%2C%20onResult%3A%20%28Int%2C%20String%29%20-%3E%20Unit%29%20%7B`）与 `POST /api/$events/result`（`OverlayPanel.kt:831`），均 `EngineAuth.attach`（`:580`、`OverlayPanel.kt:942#expect=%2F%2F%20%E9%80%89%E9%A1%B9%E6%97%B6%E7%94%A8%E6%88%B7%E7%9C%8B%E4%B8%8D%E5%88%B0%E5%89%A9%E4%BD%99%E5%80%99%E9%80%89%EF%BC%8C%E5%8F%AA%E8%83%BD%E8%A2%AB%E8%BF%AB%E6%89%8B%E6%89%93%E3%80%82%E7%8E%B0%E5%9C%A8%E9%BB%98%E8%AE%A4%E5%88%97%206%20%E9%A1%B9%EF%BC%88%E5%8D%A1%E9%9D%A2%E9%AB%98%E5%BA%A6%E6%9C%89%E9%99%90%EF%BC%89%2B%20%E4%B8%80%E8%A1%8C%E6%98%8E%E7%A4%BA%E5%85%A5%E5%8F%A3%E3%80%82`）+ 401 重试一次（`:586`）。
  - 引擎事件流：streamId `dsh-overlay-events`（`MuxClient.kt:46`）与 K10 的 `dsh-notify-responder`（`NotifyBridge.kt:28`）并行，两条流首答者结算、另一方收 `cancel`。
  - 文件：`files/home/.dsh/.live.ndjson`（`OverlayLiveFeed.kt:35#expect=private%20fun%20liveFile%28%29%3A%20File%20%3D%20File%28File%28svc.filesDir%2C%20%22home%2F.dsh%22%29%2C%20%22.live.ndjson%22%29`）、调试注入 `files/home/.dsh/.overlay-test-pending`（`:35`，debuggable 门控）、临时工作区 `files/home/.dsh/storages/workspace.json`（`OverlayService.kt:737#expect=internal%20fun%20tempWorkspaceId%28%29%3A%20String%3F%20%7B`）。
  - 报告栏数据：`NotifyStore.latestReportLine()` + `NotifyStore.parseEntry`（`OverlayReport.kt:180-181`，K10 的窄接口）。
  - 资源/锚点：`R.drawable.ic_launcher_foreground`、`dsh_ic_close`、`dsh_ic_send`、`dsh_ic_stop`、`R.style.OverlayPickerAnim`（`OverlayPanel.kt:1284#expect=%7D%20else%20if%20(svc.sessionBusy)%20%7B`）；控件 tag `overlay-sessionpicker`/`overlay-toolchip`/`overlay-clock`/`overlay-send`/`overlay-stop`（`OverlayPanel.kt:202/232/243/309/319`，UI dump 定位用）。
- **关键坐标**：`OverlayService.kt:218#expect=internal%20var%20panelOccupied%20%3D%20false`（球窗 TYPE_APPLICATION_OVERLAY + NOT_FOCUSABLE/NOT_TOUCH_MODAL/ADJUST_NOTHING）、`OverlayService.kt:252`（光环窗先 add 定 z 序）、`OverlayService.kt:381#expect=val%20haloSize%20%3D%20haloSizeDp`（点球与拖动分叉）、`OverlayService.kt:245#expect=internal%20fun%20onAuthoritativeIdle%28key%3A%20String%29%20%3D%20completion.onAuthoritativeIdle%28key%2C%20COMPLETION_DEFAULT_LABEL%29`（权威完成位置位）、`OverlayService.kt:802#expect=if%20%28expanded%20%26%26%20autoCollapseOnDone%28%29%20%26%26%20%21panel.hasDraft%28%29%20%26%26%20%21panelOccupied%29%20%7B`（有草稿不收的自动收起门）、`OverlayPanel.kt:187#expect=pendingGen.remove(id)`（currentPending 审批优先）、`OverlayPanel.kt:831`（应答回流 URL）、`OverlayHalo.kt:143`（deriveHalo 唯一权威）。
- **不变量**：
  1. 光环窗必须先于球窗 `addView`，且三窗口生命周期内禁止 remove/re-add 重排；状态切换只走 `setHalo`/`syncHalo`。违反 → 辉光整窗盖住球面，表现为「球不是一圈氛围光而是整球变色」（`OverlayService.kt:350#expect=panel.stopMotionWatch()`）。
  2. `rootParams.width/height` 运行期恒为球尺寸（面板自 0.13.3 起是独立窗口），`edgeMarginPx` 与 `haloSizeDp` 同源恒等式 `haloSizeDp/2 == ballSizeDp/2 + edgeMarginPx`（`BALL_EDGE_MARGIN_DP = 8`，`OverlayService.kt:1377#expect=internal%20const%20val%20BALL_EDGE_MARGIN_DP%20%3D%208`）。违反 → 贴边时光环窗请求坐标为负、被 WMS 整窗平移回屏，表现为球与光环偏心。
  3. 完成位必须挂在服务级字段且只能被 `showPanel` 消费一次（`OverlayReport.kt:348`）。放进视图状态 → 默认的自动收起 `removeView` 后丢失，用户点球重开永远看不到完成文案（坑 155）。
  4. 应答必须带 ready 帧分配的 `eventsClientId`（`OverlayPanel.kt:848` 空则判失败）；原流匹配的成功 RPC 回执只代表受理、不等于结清，权威收敛点是引擎 `cancel` 帧、`turn_end`/`running=false` 的 `dropPendingFor`、以及重连换代的 3s 宽限（`OverlayPanel.kt:122#expect=private%20fun%20handleMuxFrame(text%3A%20String)%20%7B`）。违反 → 卡片提前消失或永挂。
  5. `OverlayService` **不是前台服务**：manifest 未声明 `foregroundServiceType`，全仓 `startForeground` 只在 `app/src/main/java/com/dsharnessmobile/shell/EngineService.kt:55#expect=startForeground%28NOTIFICATION_ID%2C%20buildNotification%28%29%29`。它作为后台服务的存活依赖 EngineService 的前台服务抬升进程优先级。
- **症状 → 排查**：
  - 球消失而设置页开关仍显示不一致：`adb shell dumpsys activity services | grep -i dsharness`、`adb shell dumpsys window wins | grep -i overlay`；logcat tag `dsh-overlay`（授权引导与启停失败）、`dsh-overlay-mux`（WS 重连）、`dsh-overlay-halo`（取层失败）。
  - 球在但点球不出面板：窗口数用 `dumpsys window` 数 `TYPE_APPLICATION_OVERLAY` 实例；查看 `dsh-overlay` 的 `addWindow failed` 日志（`OverlayService.kt:1246#expect=LogCollector.log%28%22dsh-overlay%22%2C%20%22addWindow%20failed%3A%20%22%20%2B%20t.javaClass.simpleName%20%2B%20%22%20%22%20%2B%20%28t.message%20%3F%3A%20%22%22%29%29`）。
  - 待答卡不出现或答了没反应：debuggable 包用 `run-as <pkg> sh -c 'echo question > files/home/.dsh/.overlay-test-pending'` 合成 pending；grep `pendingApprovals`/`pendingQuestions`/`applyAgentStatus`；应答失败看状态行提示与 POST `/api/$events/result` 的 HTTP 码。
  - 状态行长期停在「已完成」或永不显示完成：查 `overlay_display` 的 `auto_collapse_on_done`/`template_completion`，grep `completionLabel`/`activeLabelFor`/`onAuthoritativeIdle`；对照 `.live.ndjson` 的 `turn_end.kind`（`turnEndLabel` 映射，`OverlayReport.kt:238`）。
  - 球或光环偏心 / 拖动出屏：grep `clampBallPos`/`edgeMarginPx`/`haloSizeDp`，`dumpsys window` 比对两窗 frame 中心；单测 `OverlayHaloInvariantTest`。
- **可疑点**：
  1. `activeSessionId` 的 id 域混用（已确认代码事实，影响未在设备复现）：`OverlayService.kt:480-481#expect=%2A%20%E6%A8%AA%E5%B1%8F%E5%BC%80%E7%9A%84%20400dp%20%E9%9D%A2%E6%9D%BF%E8%BD%AC%E5%88%B0%E7%AB%96%E5%B1%8F%E5%88%99%E7%9B%B4%E6%8E%A5%E8%B6%85%E5%87%BA%E5%8F%AF%E7%94%A8%E5%AE%BD%EF%BC%88%60displayMetrics.widthPixels%20-%20%E7%90%83%20-%20%E8%BE%B9%E8%B7%9D%60%EF%BC%89%E3%80%82` 把 `api-session/status` 的 agentId 写进 `activeSessionId`，而 `OverlayPanel.kt:1073-1076` 的 A-R5 口径明说「agent id 不得当 session id」，且清理只发生在 `userPinnedSession` 为真时（`:1062-1064`）。该值随后被三处消费——`session/prompt` 的 sessionId（`OverlayService.kt:628#expect=rp.x%20%3D%20spot%5B0%5D`）、pending 匹配（`OverlayPanel.kt:177-181`）、完成位比对门（`OverlayReport.kt:373-372`）。两者不同域时症状为发送落到不存在/别的会话、待答卡不显示、完成文案永不出现。源码自述该映射未确证（`OverlayService.kt:509-510#expect=gravity%20%3D%20Gravity.TOP%20or%20Gravity.START`）。
  2. 面板窗创建失败由 `addOverlayWindow` 记录 `dsh-overlay` 日志。失败时 `showPanel` 回滚展开状态并清空窗口参数（`OverlayService.kt:519#expect=if%20%28%21addOverlayWindow%28unit%2C%20pp%29%29%20%7B`）。
  3. 自动收起守卫覆盖不到待答卡草稿（已确认）：守卫是 `!panel.hasDraft()`（`OverlayService.kt:516#expect=unit.visibility%20%3D%20View.VISIBLE`），而 `hasDraft`（`OverlayPanel.kt:960`）只看输入行 `inputBox`；提问卡的「输入你的答案」存在 `qCustom` 与卡片 EditText（`OverlayPanel.kt:71`、`:734-744`）。轮次结束时先 `dropPendingFor`（`OverlayService.kt:506#expect=WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL%2C` 使 `pendingKind` 变空）再过 900ms 自动收起（`:509-515`）。触发：展开面板 → 提问卡输入到一半 → 不提交 → 引擎轮次结束或 `turn_end` 清理（`OverlayLiveFeed.kt:202#expect=%2F%2F%20%20%20%E9%83%BD%E7%BC%BA%20%20%20%20%20%20%E2%86%92%20%E4%B8%8D%E7%BD%AE%E4%BD%8D%EF%BC%8C%E4%BA%A4%E7%BB%99%E6%9D%83%E5%A8%81%E4%BF%A1%E5%8F%B7%20api-session%2Fstatus%20%E7%9A%84%E9%BB%98%E8%AE%A4%E6%96%87%E6%A1%88%E3%80%82`）→ 答案与卡片一起消失且无提示。
  4. 自动收起分支里的 `flashStatus("已完成")` 是死调用（已确认，坑 148 已登记）：`OverlayService.kt:519-520#expect=if%20%28%21addOverlayWindow%28unit%2C%20pp%29%29%20%7B` 先 `hidePanel()`（`:327` 同步置 `expanded=false`）再 `flashStatus`（`:686` 有 `if (expanded)` 守卫）→ 永不显示；真正可见的是 `:516-518` 的 else 分支。影响：无用户可见后果（完成位已接管提示），但会误导维护者以为此处有反馈。
  5. `frameConsumer` 避让帧恒为 0px 的死通道（已确认）：`OverlayService.kt:744-752#expect=val%20entry%20%3D%20tables.optJSONObject%28key%29%20%3F%3A%20continue` 把 `lastRight`/`lastBottom` 恒置 0，`replayFrame`（`:748-752`）重放同样 0px；`emitFrame` 在拖动松手、开合面板、onDestroy 都向 WebView 注入一次 JS（消费方 `MainActivity.kt:1145#expect=OverlayService.frameConsumer%20%3D%20%7B%20js%20-%3E`）。影响：0.13.2 起不再挤开页面属预期，但排查「WebView 被挤开一条缝」类旧症状会误入此路，且每次拖动松手多一次跨进程 `evaluateJavascript`。

漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:27-34` 说 OverlayService.kt 772 / OverlayHalo.kt 164 / OverlayPanel.kt 1217 / OverlayReport.kt 325 行，源码实测 `OverlayService.kt` 785 / `OverlayHalo.kt` 168 / `OverlayPanel.kt` 1222 / `OverlayReport.kt` 384（差 59 行正是块H 的 CompletionNotice 段）；**0.14.9-preview 块J 已把该表刷新到 923 / 224 / 1527 / 72 并新增 `OverlayRecall.kt` 198 行**（OverlayReport 行未动，仍按上面的实测口径）——表侧漂移随之失效，本条保留作为块H 的证据。

漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:29` 与 `dsh-mobile-apk/docs/AGENTS/modules.md:80#expect=%7C%20%5BOverlayService.kt%5D(%3Capp%2Fsrc%2Fmain%2Fjava%2Fcom%2Fdsharnessmobile` 说「应答 POST /api/respond 全信封，approval value={sessionId,approvalId,outcome}；question 取消发 ok:false error cancelled」，源码 `OverlayPanel.kt:831` 是 POST /api/$events/result、payload={args:{clientId,eventId,outcome}}，审批取值 allowed-once/rejected（`OverlayPanel.kt:614-617`）、提问跳过是 kind=rejected 加 error{name:UserQuestionError,code:cancelled}（`OverlayPanel.kt:917-923`）；同族过期注释仍在源码里：`OverlayPanel.kt:25#expect=class%20OverlayPanel%28private%20val%20svc`、`OverlayPanel.kt:487`、`OverlayLiveFeed.kt:205#expect=%2F%2F%200.13.8%20G1-2%EF%BC%88%E7%BC%BA%E9%99%B7%20B-2%EF%BC%89%EF%BC%9Aturn_end%20%E5%90%8C%E6%97%B6%E6%B8%85%E7%90%86%E8%AF%A5%E4%BC%9A%E8%AF%9D%E7%9A%84%E5%BE%85%E7%AD%94%2F%E5%BE%85%E5%AE%A1%E6%89%B9`

漂移：`dsh-mobile/docs/0.14.1-preview-OVERLAY-COMPLETION-CARD.md` 的 1.1 表说 OverlayService.kt 673 / OverlayPanel.kt 1046 / OverlayLiveFeed.kt 172 / OverlayHalo.kt 91 / OverlayTheme.kt 33 行，源码实测 785 / 1222 / 196 / 168 / 38；该详档被源码注释当准绳引用（`OverlayService.kt:108#expect=internal%20var%20pendingKind%20%3D%20%22%22%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%2F%2F%20%E5%BE%85%E7%94%A8%E6%88%B7%E5%A4%84%E7%90%86%E6%80%81%EF%BC%9Aquestion%20%2F%20approval%20%2F%20%E7%A9%BA%EF%BC%88updateBallOnly%20%E6%B4%BE%E7%94%9F%EF%BC%89`、`OverlayReport.kt:252`）

漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 说 flashStatus 在 `OverlayService.kt:676#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D`，源码该函数在 `OverlayService.kt:690#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E5%87%BA%E5%B1%8F%E6%B6%88%E5%A4%B1%E3%80%8D%EF%BC%9B%E5%9B%9B%E5%90%91%EF%BC%8C%E5%90%AB%E4%B8%8A%E4%B8%8B%E7%95%8C%EF%BC%89%E3%80%82`

```mermaid
flowchart TD
  A["设置页开关 或 MainActivity.onResume 补启"] --> B["OverlayController.ensureStarted 真源判定"]
  B -->|"无权限"| C["偏好回落 false 并跳系统授权页一次"]
  B -->|"有权限"| D["startService 拉起 OverlayService"]
  D --> E["buildRoot 光环窗先加 球窗后加 面板窗独立"]
  E --> F["OverlayLiveFeed 监听 live 文件 与 每 10s 探活"]
  G["拖动球 松手只四向钳制 不吸附"] --> H["ACTION_UP 未移动则 togglePanel"]
  H --> I["showPanel 建面板窗 消费完成位 刷新会话选择器"]
  J["Mux 帧 ready waterfall emit cancel"] --> K["handleEventValue 分派到主线程"]
  K --> L["approval 与 提问 入 pending 表"]
  L --> M["currentPending 审批优先 派生 pendingKind"]
  M --> N["待答卡渲染 与 光环 PENDING 与 状态行琥珀"]
  K --> O["api-session status 走 applyAgentStatus"]
  O --> P["running 真 自动跟随会话 与 确认乐观忙态"]
  O --> Q["running 假 清 pending 并置完成位"]
  Q --> R["有草稿不收 900ms 后 hidePanel"]
  F --> S["live 行 tool_call tool_result turn_end"]
  S --> T["忙态 工具计数 完成语义标签"]
  I --> U["发送 requestSend 或 停止 requestStop 走 postRpc"]
  N --> V["应答 postEventResult 带 clientId"]
  V --> W["引擎结算 首答者生效 另一方收 cancel"]
  T --> X["updateBallOnly 状态行分支链 完成态优先于常态"]
  Q --> X
```

#### K10 通知中心

The notification settings page reads the Android notification switch and permission from `NotifyCenter.settingsSnapshot` on mount and foreground return. Opening the settings page leaves channel reconciliation to the explicit self-check. The grouped switches retain their existing bridge keys and use shell readback after writes.

- **一句话**：把引擎的两条事件信道（文件 `.notify.ndjson` + WS waterfall）渲染成五类系统通知，并把用户在通知栏里做的回答/授权经耐久队列投回引擎（`$events/result`）。
- **入口/触发**：① 文件信道：引擎只写 `todo` / `report` 两行（`plugins/dsh-android-bridge/src/index.ts（旧 tools 段）` / `:1612`），`NotifyStore.start` 的 FileObserver（`NotifyStore.kt:200#expect=%2F%2F%20%E5%90%AF%E5%8A%A8%E5%8D%B3%E6%B6%88%E8%B4%B9%E4%B8%80%E6%AC%A1%EF%BC%88%E8%BF%9B%E7%A8%8B%E7%A6%BB%E7%BA%BF%E6%9C%9F%E9%97%B4%E7%9A%84%E7%A7%AF%E5%8E%8B%E8%A1%8C%EF%BC%9A%E5%81%8F%E7%A7%BB%E6%8C%81%E4%B9%85%E5%8C%96%E4%BF%9D%E8%AF%81%E4%B8%8D%E9%87%8D%E5%A4%8D%E6%8A%95%E9%80%92%EF%BC%89%E3%80%82`，位集 `WATCH_MASK`）与启动 drain（`:186`）消费，**外加看门狗 tick 的兜底 drain**（`app/src/main/java/com/dsharnessmobile/shell/EngineService.kt#watchdogTick@7090721d` → `NotifyStore.drainTick`，`NotifyStore.kt:287#expect=fun%20drainTick(context%3A%20Context)`）；② WS 信道：`NotifyBridge.onFrame`（`NotifyBridge.kt:166#expect=LogCollector.log%28TAG%2C%20%22settled%28eventId%3D%22%20%2B%20eventId%20%2B%20%22%20kind%3D%22%20%2B%20k%20%2B%20%22%20`）收 `ready` / `waterfall` / `cancel` 三种帧，承载 question / approval；③ 用户动作：通知栏回复/选项/批准/拒绝/重试广播 → `NotifyActionReceiver.onReceive`（`NotifyActionReceiver.kt:86#expect=override%20fun%20onReceive(context%3A%20Context%2C%20intent%3A%20Intent%3F)%20%7B`）；④ 设置面：`AndroidBridge.getNotifySetting/setNotifySetting`（`AndroidBridge.kt:814#expect=fun%20getNotifySetting(key%3A%20String%3F)%3A%20String%20%3D%20trusted%20%7B%20onGetNotifySetting(key%20%3F%3A%20%22%22)%20%7D` / `AndroidBridge.kt:823#expect=fun%20setNotifySetting(key%3A%20String,%20value%3A%20Boolean)%3A%20String%20%3D%20trusted%20%7B%20onSetNotifySetting(key,%20value)%20%7D`）→ `NotifyCenter.settingsSnapshot/applySetting`（`NotifyCenter.kt:269#expect=*%203.%20schema%20%E4%BB%A3%E6%AC%A1%E4%BF%9D%E8%AF%81**%E5%8F%AA%E8%B7%91%E4%B8%80%E6%AC%A1**%EF%BC%9A%E5%8D%87%E7%BA%A7%E5%90%8E%E7%94%A8%E6%88%B7%E5%86%8D%E6%89%8B%E5%8A%A8%E6%94%B9%E5%BC%80%E5%85%B3%EF%BC%8C%E4%B8%8D%E4%BC%9A%E8%A2%AB%E4%B8%8B%E4%B8%80%E8%BD%AE%E5%90%AF%E5%8A%A8%E7%9A%84%E8%BF%81%E7%A7%BB%E6%8A%B9%E6%8E%89%E3%80%82` / `:276`）；⑤ 常驻拉起：`EngineService.onCreate`（`app/src/main/java/com/dsharnessmobile/shell/EngineService.kt:50#expect=override%20fun%20onCreate%28%29%20%7B`）。
- **运行顺序**：进程启动 → `EngineService.onCreate` → `NotifyStore.start`（装 `ShellListener`、跑存量抑制迁移、挂 FileObserver、启动即 drain 一次）→ `NotifyBridge.start`（建 MuxClient 流、`NotifyDecisionQueue.ensureScheduled` 重评滞留决策、起心跳线程）。**事件到达** → `drain(trigger=watch:<name>)` 读偏移 → `drainBytes` 取完整行 → 逐行 `dispatch`（置 `notifyChannelActive`、登记 `lastReportLineRaw`、打延迟点）→ `notifyEvent` → `deliverEvent`：kind 分流（`resolve` 撤通知即终态）→ 类别门 → 权限门 → report 抑制门 → `formDecision` 定形态 → `channelFor` 解析渠道 → **P3 去重**（同 id 同内容 2 s 内丢弃）→ `notify()` → 探针 `result=` → **最后**才推进偏移（`:398`，至少一次语义）。**兜底到达**（每 5 s，不依赖任何文件事件）→ `drainTick` → 走同一条 `drain`（`trigger=tick`；每 5 分钟记一行 `notify tick alive ticks=… lag=… watchEvents=… watchEventAgeMs=…` 心跳）。WS 到达 → `handleValue`：`ready` 换代并 3s 后对账过期 pending + 后台线程补投决策队列；`waterfall` 登记 pending 并投递提问/审批；`cancel` 走 `markSettled → settleInteractive`（重投后撤）。用户点动作 → `outcomeFor` 构造协议 outcome → `enqueue` 落盘 → 幂等热身 `NotifyStore.start`/`NotifyBridge.start` → `goAsync` + 后台线程 `flush → postResult` → 成功本地结算 / 失效或失败走 `postDeliveryFailure` 可见态。跑完交给谁：成功投递交给系统通知栏与 `NotifyProbe` 记账；决策交给引擎网关；失败交给可见的「提交失败，点击重试」条目。
- **嵌套与线程**：最多三层。主线程（服务回调）：`EngineService.onCreate → NotifyStore.start → drain → dispatch → notifyEvent → NotificationManager.notify`（含文件 IO 与 prefs 写，同步跑在 onCreate 里）。FileObserver 回调线程：`onEvent → drain → dispatch → notifyEvent`；**看门狗单线程执行器**（`app/src/main/java/com/dsharnessmobile/shell/EngineService.kt#ensureEngine@42899e31`，5 s 固定延迟、持唤醒锁）：`drainTick → drain → dispatch → notifyEvent`——它与 FileObserver 线程**并发跑同一份 offset**，故 `drain` 必须 `@Synchronized`（否则同一批行各投一遍：真机实测同 id 80 ms 内 5 次）；MuxClient 读线程：`onFrame → handleValue → notifyEvent`，其 `ready` 分支把 3s 对账 `handler.postDelayed` 抛回主线程。动作广播主线程：`onReceive → outcomeFor → NotifyDecisionQueue.enqueue` 只落盘，重活交 `goAsync` + 后台线程 `flush → postResult`（同步 HTTP，禁主线程）。定时器：`scheduleRetry` 与 `scheduleTick` 都挂主线程 Handler，前者再起后台线程 flush、后者在主线程直接 flush；`NotifyBridge` 心跳是独立 daemon 线程 `notify-probe`。结算：`settleInteractive` 在主线程 notify，400ms 后再 cancel。
- **耦合**：偏好文件 `dsh-notify`（`NotifyCenter.PREFS`，`NotifyCenter.kt:33`）被四处共用——`channelsInitialized` / `channel.<category>`（`:34-35`）、`suppressForeground` + `suppressForegroundSchema` + `suppressForegroundLegacy`（`:36` / `:55` / `:59`，读写方都是 NotifyCenter）、`notify.offset`（`NotifyStore.KEY_OFFSET`，`NotifyStore.kt:66`）、`notify.markerOffset`（`WatchdogV2.kt:29`，经 `NotifyCenter.prefs(context)` 读写，`WatchdogV2.kt:608#expect=if%20(markerOffset%20%3C%200)%20markerOffset%20%3D%20NotifyCenter.prefs(context).getLong(KEY_MARKER_OFFSET%2C%200L)` / `WatchdogV2.kt:615#expect=NotifyCenter.prefs(context).edit().putLong(KEY_MARKER_OFFSET%2C%20value).apply()`）。落盘面：`files/notify-decisions.ndjson`（`NotifyDecisionQueue.kt:31#expect=const%20val%20FILE_NAME%20%3D%20%22notify-decisions.ndjson%22`，>256KB 压缩）、`files/notify-responder.log`（`NotifyProbe.kt:21`，>128KB 清空）、`files/home/.dsh/.notify.ndjson` 与 `.1` 残段、`.task-done.ndjson`（`NotifyStore.kt:36-38`）。引擎契约：`plugins/dsh-android-bridge/src/index.ts:12#expect=import%20%7B%20installSharedNotifications%2C%20shellControlToken%20%7D%20from%20'.%2Fshared-notifications.js'`（写盘 + 512KB 轮转；`kind` 是唯一分类权威）、`notify-projection.ts:55` / `:79`（outcomeLabel / popup 判定）；引擎侧插件权威源在协调仓同名路径，apk 仓为逐字节镜像（本轮 md5 核对一致）。双流：`NotifyBridge.STREAM_ID = "dsh-notify-responder"`（`NotifyBridge.kt:28`）与 `OverlayPanel` 的 `eventsClientId` 是两条独立 `$events` 流，同一 waterfall 事件分别落在 `NotifyBridge.pending`（`:66`）与 `OverlayPanel.pendingQuestions/pendingApprovals`（`OverlayPanel.kt:67-70`）。其它：`Face` 候选 ID 落 `channel.<category>`（`NotifyCenter.kt:84-102`）、固定 ID `ID_WATCHDOG/ID_TODO`（`:62-63`）、反馈面 `ShellListener` 只依赖 `OverlayService.instance` + `flashStatus`（`OverlayService.kt:1148#expect=internal%20fun%20flashStatus%28msg%3A%20String%29%20%7B`）、桥面 `AndroidBridge.getNotifySetting/setNotifySetting` → 页面 `dsh-client-ui-responsive/src/client/dev-section/notify-settings.tsx`（`applied !== true` 不置位）。
- **关键坐标**：
  - `app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:49` 抑制默认值常量（`DEFAULT_SUPPRESS_FOREGROUND = false`）
  - `app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:360#expect=%22%20readBack%3D%22%20%2B%20readBack%20%2B%20%22%20ok%3D%22%20%2B%20ok)` 渠道三态纯函数 `selectChannel`；`:357` / `:374` 映射读取与落 prefs
  - `app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:571#expect=private%20fun%20buildChannel(id%3A%20String%2C%20face%3A%20Face%2C%20app%3A%20Context)%3A%20NotificationChannel%20%7B` 唯一投递入口 `notifyEvent`（异常边界）；`:624` 唯一抑制判定
  - `app/src/main/java/com/dsharnessmobile/shell/NotifyStore.kt:434#expect=fun%20drain(context%3A%20Context%2C%20trigger%3A%20String)%20%7B` `drain`（带触发源 + 加锁）；`:398` 先投递再推进偏移（至少一次）
  - `app/src/main/java/com/dsharnessmobile/shell/NotifyBridge.kt:201#expect=%2F%2F%20%E6%95%B4%E6%9D%A1%E5%BA%94%E7%AD%94%E6%B5%81%E5%8F%8D%E5%A4%8D%E9%87%8D%E8%BF%9E%EF%BC%8C%E4%B9%8B%E5%90%8E%E6%89%80%E6%9C%89%E6%8F%90%E9%97%AE%2F%E5%AE%A1%E6%89%B9%E9%80%9A%E7%9F%A5%E4%B8%80%E8%B5%B7%E6%B6%88%E5%A4%B1%EF%BC%88%E5%8F%AA%E7%95%99%E4%B8%80%E8%A1%8C%20Log.w%EF%BC%89%E3%80%82` 帧分发 `handleValue`；`:307` `postResult`（`:339-346` 404/410→STALE）
  - `app/src/main/java/com/dsharnessmobile/shell/NotifyActionReceiver.kt:55#expect=fun%20outcomeFor(` outcome 闭集 `outcomeFor`；`:82` `onReceive`（只落盘 + 一次快速 flush）
  - `app/src/main/java/com/dsharnessmobile/shell/NotifyDecisionQueue.kt:56#expect=fun%20notReadyAction(ts%3A%20Long%2C%20now%3A%20Long)%3A%20WaitAction%20%3D` 给出尚未就绪时的等待策略，`NotifyDecisionQueue.kt:485#expect=fun%20flush(context%3A%20Context)%3A%20Flush%20%3D%20flush(` 取出待发送项并排除并发发送。
  - `app/src/main/java/com/dsharnessmobile/shell/NotifySuppressQueue.kt:119` 补投 `flush`；`:153` 自续 tick
- **不变量**：
  1. `kind` 是唯一分类权威、六类闭集，未知 kind 显式忽略并记账（`NotifyCenter.kt:565-567#expect=renamed%20%2B%3D%201`）；`resolve` 只撤提问/审批通知（`:640-648`）。
  2. 渠道 importance 应用不可调高：弹窗类首次必须 HIGH 建，候选 ID 序列是唯一迁移手段，选中项落 `channel.<category>` 后只读映射（`NotifyCenter.kt:385-384#expect=*%20%40param%20reason%20%E5%8F%AF%20grep%20%E7%9A%84%E5%88%A4%E5%AE%9A%E5%8E%9F%E5%9B%A0%EF%BC%88selected%20%2F%20create%20%2F%20migrated%20%2F%20user-demoted%20%2F%20exhausted%EF%BC%89`）。违反＝弹窗类永久只能静默，只能换新候选 ID 救。
  3. 前台抑制只作用于 `report`、默认关闭；提问/审批永不因前台抑制丢弃，引擎 `popup=false` 也不能把它们静默（`NotifyCenter.kt:542#expect=for%20(face%20in%20Face.values())%20%7B` / `:567-577`）。类别开关（`cat.*`）、权限、渠道全降级是三条硬拒发路径，每条都有独立记账串（表驱动锁死见 `app/src/test/java/com/dsharnessmobile/shell/NotificationContractTest.kt#NotificationContractTest@aa30a7e7`）。
  4. 经 RemoteInput 回复过的通知受平台 `LIFETIME_EXTENDED_BY_DIRECT_REPLY` 保护，直接 `cancel()` 无效：必须先同 `(tag,id)` 重投再撤（`NotifyCenter.kt:691-712#expect=.putExtra(android.provider.Settings.EXTRA_APP_PACKAGE%2C%20app.packageName)`），否则通知撤不掉、回复框可再点。
  5. 动作 receiver 的权限面＝manifest `android:exported="false"`（`app/src/main/AndroidManifest.xml:95#expect=android%3Aname%3D%22.NotifyActionReceiver%22`）+ 显式 `Intent(app, NotifyActionReceiver::class.java)`（`NotifyCenter.kt:847#expect=fun%20notifyEvent(context%3A%20Context%2C%20entry%3A%20NotifyEntry%2C%20foreground%3A%20Boolean%20%3D%20false)%3A%20Result%20%7B`）：外部应用无法构造有效动作（只有同 UID 能投递到它），唯一 `FLAG_MUTABLE` 的回复动作仍是显式 Intent，不存在 intent redirection 面；主 WebView 桥面也没有任意广播出口。outcome 是闭集 `allowed-once` / `rejected` / `answers`。
  6. 决策先落盘再投递、状态只追加（`NotifyDecisionQueue.kt:192-231`），读侧 `fold` 折叠；`requestId = sha1(eventId|kind|outcome)` 前 16 位 ⇒ 同一次点击重复触发只投一次；`SUBMITTED/SETTLED/EXPIRED` 不再重投，`FAILED` 仍可被后续 flush 重投（设计如此，见计划 §6.7.7）。
  7. 消费**不再受单一事件源支配**（0.14.1 真机停摆 `#238` 的修法）：三个驱动者——`start()` 一次性、`FileObserver`（位集 `WATCH_MASK`：`MODIFY|CREATE|CLOSE_WRITE|MOVED_TO|DELETE|MOVED_FROM`，白名单 `FILE_NAME`/`ROTATED_NAME`/`path==null`）、看门狗 5 s tick（`NotifyStore.drainTick`）——都走同一把 `@Synchronized` 的 `drain`，且**先投递再推进偏移**（至少一次；重复由 P3 去重挡住）。违反：只靠事件 ⇒ 一次事件丢失即永久停摆（文件在长、`notify.offset` 冻住、一条报告都不投，真机实测十余分钟）；先推进再投递 ⇒ 崩溃静默丢。
  8. 长按面板的最近汇报**不依赖消费是否活着**：`lastReportLineRaw` 为空时由 `tailReportLine` 倒读 `.notify.ndjson` 尾部（32 KB 窗口）取最后一条 `kind=report` 行（`NotifyStore.kt:126#expect=%2A%20P2%20%E6%96%87%E4%BB%B6%E5%9B%9E%E8%90%BD%EF%BC%9A%E5%86%85%E5%AD%98%E6%A7%BD%E6%98%AF%2A%2A%E5%8D%95%E7%82%B9%2A%2A%E2%80%94%E2%80%94%E5%AE%83%E5%8F%AA%E5%9C%A8%E6%B6%88%E8%B4%B9%E8%B7%AF%E5%BE%84%E8%B5%8B%E5%80%BC%EF%BC%8C%E6%B6%88%E8%B4%B9%E4%B8%80%E6%97%A6%E5%81%9C%E6%91%86%EF%BC%880.14.1%20%E7%9C%9F%E6%9C%BA%E5%AE%9E%E5%86%B5%EF%BC%89%E6%88%96%E8%BF%9B%E7%A8%8B%E5%88%9A%E9%87%8D%E5%90%AF%EF%BC%8C` / `:127`）。违反：进程重启或消费停摆后长按面板只剩占位行。
  9. 所有 `NotifyCenter.Result` 取值必须各有互不相同的记账串（`app/src/test/java/com/dsharnessmobile/shell/NotificationContractTest.kt#NotificationContractTest@aa30a7e7`），`notifyEvent` 与 `onFrame` 都不得把异常冒到读线程（`:292`）。
- **症状 → 排查**：
  1. 「前台仍然收不到工作汇报」：`run-as cat shared_prefs/dsh-notify.xml | grep suppressForeground`；再 `grep -E "suppressForeground (set to|migration)" files/notify-responder.log` 看是 `explicit=true`（磁盘被显式写成开）还是 `implicit`（走新默认 false）。
  2. 「汇报只在划到后台后才弹」：先分辨**没投**还是**投了不弹**——`run-as cat shared_prefs/dsh-notify.xml | grep notify.offset` 与 `run-as ls -l files/home/.dsh/.notify.ndjson` 对长度：**offset 小于文件长度** ⇒ 消费停摆（没投），看 `grep -E "notify drain trigger=|notify tick alive" files/notify-responder.log`：只有 `watch:` 触发、没有 `tick` ⇒ 兜底没跑；`watchEventAgeMs` 一直很大而 `lag` 一直 >0 ⇒ watcher 失聪（目录 inode 被换过，如快照重解包）。**offset 等于长度**再查投递面：`grep -E "result=SUPPRESSED_FOREGROUND|suppress deferred|suppress deferred flushed"`；只有 `deferred` 没有 `flushed` ⇒ 延后条目随进程一起没了（见可疑点 2）。
  2b. 「长按查看汇报是空的」：`run-as tail -3 files/home/.dsh/.notify.ndjson | grep '"kind":"report"'`——文件里有 report 行就说明内容源在（面板回落路径，`NotifyStore.kt:130#expect=%2A%20%40return%20%E6%9C%80%E8%BF%91%E4%B8%80%E6%9D%A1%20report%20%E7%9A%84%E5%8E%9F%E5%A7%8B%20ndjson%20%E8%A1%8C%EF%BC%9B%E5%86%85%E5%AD%98%E4%B8%8E%E6%96%87%E4%BB%B6%E9%83%BD%E6%B2%A1%E6%9C%89%E6%97%B6%E4%B8%BA%20null%E3%80%82`），空面板即内存槽与回落都失败；文件里没有 ⇒ 引擎侧没写出报告行（查 `files/home/.dsh/.notify-probe.log` 的 `apply-ran` / `listener-registered`），不是壳侧通知问题。
  3. 「点了批准/回复没反应」：`run-as cat files/notify-decisions.ndjson` 看该 `requestId` 的 `state` 与 `waitAttempts`；`unconfirmed` 表示 RPC 拒绝或无法确认，保留记录、提示回会话核对，不自动重投；再 `grep -E "decision (queued|waiting|delivered|failed)|NOT_READY budget"`——注意这些行默认落空（见可疑点 1），只能靠 decisions 文件本身。
  4. 「引擎重启后点旧通知」：`grep "settle re-post ok"` 有行、decisions 是 `submitted`，但引擎侧无动作 ⇒ 网关对未知 eventId 的 200 no-op 路径（NT-17），不是投递成功。
  5. 「渠道显示已降级、在系统设置里调回高优仍静默」：`run-as cat shared_prefs/dsh-notify.xml | grep "channel\."`，值为空串即降级态被固化（见可疑点 5）；端到端连通性另用 `grep -E "responder started|ready gen=|waterfall event=|notify: kind=" files/notify-responder.log` 四段判定，心跳行 `alive ready= frames= waterfalls= pending=` 判流是否活着。
- **可疑点**：
  1. 决策链与动作链的记账**只走 `LogCollector`**（`NotifyDecisionQueue.kt:314#expect=LogCollector.log(TAG%2C%20%22decision%20enqueue%20failed%3A%20%22%20%2B%20t.javaClass.simpleName`、`NotifyActionReceiver.kt:93#expect=LogCollector.log(NotifyDecisionQueue.TAG%2C%20%22notify%20action%20ignored%20(no%20eventId)%3A%20%22%20%2B%20action)`），而 `LogCollector.log` 在采集器未开时直接 return（`LogCollector.kt:1000#expect=fun%20log(tag%3A%20String%2C%20message%3A%20String)%20%7B`，闸门 `MainActivity.kt:2828#expect=context.getSharedPreferences(PREFS,%20Context.MODE_PRIVATE).getBoolean(KEY_DEV_LOG,%20false)` 缺键即 false）⇒ 默认设备上「点了动作 → 是否落盘 → 是否投递成功」普通日志不可见，待投递状态仍可从决策文件核对，`files/notify-responder.log` 里没有任何 decision 行（只有 `NotifyBridge` 的 waterfall/ready/cancel 行）。这与已修的 J-2（`NotificationContractTest.kt:206#expect=val%20ts%20%3D%20uiSource(%22src%2Fclient%2Fandroid-bridge.ts%22)` 要求投递结果改走 `NotifyProbe`）是同一族缺陷，只是当时只修了 `NotifyStore`。影响：用户报「批准没生效」时无法从设备取证。
  2. `NotifySuppressQueue` 是**纯进程内** `@Volatile List`（`NotifySuppressQueue.kt:83`），而 `drain` 早已推进字节偏移（`NotifyStore.kt:453#expect=heartbeat(app%2C%20trigger%2C%20from%2C%20len)`）⇒ 命中抑制后进程被回收（后台被杀的常见场景）即永久丢该条，与 FIX-1「抑制＝延后而非丢弃」的承诺只对存活进程成立。已登记：评审 `N-8`（`coord:docs/COMPAT-REVIEW-0.14.0-2026-09-19.md:1238`，锚点正是 `NotifySuppressQueue.kt:83` 与 `:153-167`）与 `H-17`（`coord:docs/0.14.1-REVIEW-CHECKLIST-PROGRESS.md:94`），修法为落盘 sidecar + 启动恢复。
  3. `PostStatus.STALE` 分支（`NotifyDecisionQueue.kt:542#expect=NotifyBridge.PostStatus.STALE%20-%3E%20%7B`，404/410 才触发）在本版本**不可达**：设备实测网关对未知 eventId 返回 200 no-op（`coord:docs/0.14.0-preview-ACCEPTANCE-LEDGER.md:177` 的 NT-17 注、`coord:docs/NEXT-ITERATION-PLAN-2026-09-12.md:1440` NT-17B）⇒ 旧事件会被判 `OK`、标记 `submitted` 并本地撤通知（`NotifyDecisionQueue.kt:535#expect=LogCollector.log(TAG%2C%20%22decision%20delivered%3A%20%22%20%2B%20d.requestId)`），用户以为答复已提交而引擎从未收到，「该请求已失效」文案永不出现。已登记为未决项，未证实有壳侧可行替代信号（评审建议查 cancel 帧）。
  4. FIX-2 的可见反馈面是 `OverlayService.flashStatus`，而它要求面板展开且只闪现 2.5s（`OverlayService.kt:1148#expect=internal%20fun%20flashStatus%28msg%3A%20String%29%20%7B` 的 `if (expanded)` 守卫，坑 148 已记该可见性条件）⇒ 「通知已延后」「通知未授权」这类提示在面板收起（最需要提示的前台场景）时依然不可见，`ShellListener`（`NotifyCenter.kt:156-167#expect=%2F**%20%E6%B8%A0%E9%81%93%E8%AF%B4%E6%98%8E%EF%BC%88%E8%B7%9F%E9%9A%8F%E8%AF%AD%E8%A8%80%EF%BC%89%E3%80%82%20*%2F`）只解决了「零实现」，没解决「不可见」。影响：开启抑制后用户仍可能观察到「什么都没发生」。
  5. 渠道降级结果被**空串固化**：`resolveChannel` 把 `chosen = null` 写成 `channel.<category> = ""`（`NotifyCenter.kt:416-408#expect=if%20(index%20%3D%3D%200)%20%22create%22%20else%20%22migrated%22%2C`），`channelFor` 命中已初始化标记后直接 `stored.ifEmpty { null }` 返回、不再复查 `getNotificationChannel`（`:361-371`）；`selectedCache` 同进程内同样固化。用户按自检页文案去系统设置把 importance 调回高优后，应用仍永久判「已降级为静默」并只发静默条目（`:443-463` 文案继续报降级）——除非清数据或换新候选 ID。源码级可判，本轮无设备复现。
漂移：
- 漂移：`docs/AGENTS/ARCHITECTURE.md:70` 说 `NotifyCenter.kt` 834 行，源码（`wc -l`）是 1051 行。
- 漂移：`docs/AGENTS/ARCHITECTURE.md:71` 说 `NotifyStore.kt` 287 行，源码是 537 行。
- 漂移：`docs/AGENTS/ARCHITECTURE.md` 模块表缺 `NotifySuppressQueue.kt`（0.14.1 新增，只在 `docs/AGENTS/modules.md:38#expect=%7C%20**SnapshotUserData.kt**%20%7C%20%E7%94%A8%E6%88%B7%E9%85%8D%E7%BD%AE%E4%BF%9D%E7%95%99%E3%80%81legacy%20backup%20%E4%B8%8E%E6%B4%BB%E5%8A%A8%E9%85%8D%E7%BD%AE%E4%BC%A0%E8%BE%93%20%7C%20%60prepareStagedSnapshot%60%20%E4%BF%9D%E7%95%99%20%60settings.yaml.imported%60%20%E5%B9%B6%E6%8A%91%E5%88%B6%E5%B7%A5%E5%8E%82%20reseed%EF%BC%9B%60configurationDocument%60%20%E9%80%89%E6%8B%A9%E7%9C%9F%E5%AE%9E%20web%20profile%20patch%EF%BC%9B%60exportConfiguration%2FimportConfiguration%60%20%E5%8E%9F%E5%AD%90%E6%9B%BF%E6%8D%A2%2F%E5%AF%BC%E5%85%A5%E5%A4%87%E4%BB%BD%EF%BC%8C%E6%97%A7%E5%85%B1%E4%BA%AB%20YAML%20%E4%B8%8D%E8%A6%86%E7%9B%96%E5%B7%B2%E8%BF%81%E7%A7%BB%20patch%EF%BC%9B%60retireReseededFactorySettings%60%20%E4%BB%85%E9%9A%94%E7%A6%BB%E5%B7%B2%E7%9F%A5%E7%A9%BA%E5%B7%A5%E5%8E%82%E6%A8%A1%E6%9D%BF%E3%80%82legacy%20backup%20%E4%B8%8D%E5%A4%8D%E6%B4%BB%E5%B7%B2%E8%BF%81%E7%A7%BB%20YAML%E3%80%82%20%7C` 有条目）。
- 漂移：`app/src/main/java/com/dsharnessmobile/shell/OverlayReport.kt:233-234` 注释说与 `notify-projection.ts` 的 `reportOutcomeLabel` **逐字同构**，实际 `interrupted` 文案不同——`plugins/dsh-android-bridge/src/notify-projection.ts:68` 是「被中断（进程重启）」，`OverlayReport.kt:244` 与 `NotifyCenter.kt:1065#expect=manager.notify(` 是「被中断」。
- 漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 注释指向 `OverlayService.kt:676#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D` 的 `flashStatus`，实际在 `OverlayService.kt:690#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E5%87%BA%E5%B1%8F%E6%B6%88%E5%A4%B1%E3%80%8D%EF%BC%9B%E5%9B%9B%E5%90%91%EF%BC%8C%E5%90%AB%E4%B8%8A%E4%B8%8B%E7%95%8C%EF%BC%89%E3%80%82`。
- 漂移：`app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt:1181#expect=%2A%20%E5%8F%82%E7%85%A7%20NotifyCenter.kt%3A605-606%20%E7%9A%84%E6%97%A2%E6%9C%89%E5%85%88%E4%BE%8B%EF%BC%9A%60Intent%28app%2C%20MainActivity%3A%3Aclass.java%29%60%20%2B` 注释说先例在 `NotifyCenter.kt:627-617#expect=const%20val%20UNDETECTABLE%20%3D%20%22%E6%97%A0%E6%B3%95%E6%A3%80%E6%B5%8B%22`，实际 `Intent(app, MainActivity::class.java)` 在 `NotifyCenter.kt:844#expect=*%20%E5%85%AD%E7%B1%BB%E4%BA%8B%E4%BB%B6%E6%8A%95%E9%80%92%E5%85%A5%E5%8F%A3%EF%BC%88NotifyStore%20%2F%20NotifyBridge%20%E7%9A%84%E5%94%AF%E4%B8%80%E5%87%BA%E5%8F%A3%EF%BC%89%E3%80%82`（605-606 是 `deferredKey` 的注释）。
- 漂移：`plugins/dsh-android-bridge/src/index.ts（旧 tools 段）` 注释说「壳侧 FileObserver 按偏移消费后截断/轮转」，实际壳侧只读不截断不轮转（`NotifyStore.kt:18-20` 明写「引擎超过 512KB 时轮转 .1」，轮转方是引擎）。
- 漂移：`docs/0.14.1-preview-NOTIFY-REALTIME-AND-STATE-SYNC.md` §0/§1.2 仍用旧行号（`:377` 抑制判定、`:114` 默认值、`:88-97` Listener、`:307-311` Result），当前源码对应 `NotifyCenter.kt:646#expect=val%20selected%20%3D%20channelFor(app%2C%20face)`、`:49` / `:191`、`:111-120`、`:500-514`。

```mermaid
flowchart TD
  A["引擎追加 .notify.ndjson"] --> B["NotifyStore 按偏移 drain 并 dispatch"]
  F["EngineService.onCreate"] --> G2["看门狗 tick 每 5 s"]
  G2 -->|"兜底 不依赖文件事件"| B
  B --> C["notifyEvent 分流六类 kind"]
  D["引擎 WS 帧 onFrame"] --> E["NotifyBridge 登记 pending 并投递"]
  E -->|"同一投递出口"| M
  D -->|"cancel 帧"| N["cancel 帧撤通知并清 pending"]
  F["EngineService.onCreate"] --> G["NotifyStore.start 与 NotifyBridge.start"]
  G --> B
  G --> D
  G --> H["安装 listener 与抑制迁移"]
  G --> G3["挂 FileObserver WATCH_MASK 白名单"]
  G3 -->|"事件命中"| B
  C -->|"report 且前台 且抑制开"| I["入延后队列 记探针"]
  I --> J["退后台或关开关 补投"]
  J -->|"复用同一投递主体"| C
  C -->|"类别关 或 未授权 或 渠道全降级"| K["拒发并回调界面"]
  C -->|"放行"| L["formDecision 定形态 解析渠道"]
  L --> L2["P3 去重 同 id 同内容 2 s 内丢弃"]
  L2 --> M["NotificationManager.notify"]
  M -->|"用户点动作"| O["用户点通知动作"]
  O --> P["outcomeFor 构造协议 outcome"]
  P --> Q["决策先落盘 notify-decisions.ndjson"]
  Q --> R["flush 投递 events result"]
  R -->|"200"| S["本地结算 重投后撤通知"]
  R -->|"未就绪"| T["退避等待 超预算判失败"]
  T -->|"超 5 分钟预算"| U["可见提交失败 点击重试"]
  R -->|"网络失败达上限"| U
```

#### K11 Kotlin 单测面

- **职责**：pure policy/core、process/capture settlement、源码wiring、instrumentation各自留账，源码扫描不证明真实UID0/Binder/SharedPreferences/PowerManager效果；不写固定测试总数、不把文件在场当PASS。
- **actual新增类**：OwnershipRepairCoreTest、RootMaintenanceLeaseTest、ProcIoSettlementFixtureTest、ShizukuCaptureSettlementFixtureTest、ShizukuRpcLeaseWiringFixtureTest、StartupLifecycleOwnershipTest、ForegroundPageRecoveryPolicyTest、ForegroundPageRecoveryWiringTest、SnapshotFingerprintPolicyTest、SnapshotMigrationPolicyTest、BrowserHostCommandWiringTest；既有RootGrant/RootOwnership、Browser navigation/cleartext tests随源码更新。客户端插件装配失败两条新链：ClientPluginFailRouteTest（22 例：前缀逐字一致/失败行识别/failedIds 解析含 '-'、空、超限、截断/路由不吞第三方日志/latch 置位与清除/健康启动零动作）与 ClientRollbackGateTest（21 例：唯一命中才拔/多命中拒绝/命中硬清单拒绝/缺 id 拒绝/一次性入口 EXECUTE 与 SUPPRESS 两态/execute 传入 clientFailure 时走外科分支）。
- **coverage职责**：held-node cap/race/schema；lease pure newBoot/scheme/wiring（真实prefs/root另验）；IO immutable partial/blocked cleanup/read/interrupt；capture writer不publish；每RPC授权/actualUID0lease；generation旧finally/caller-vs-worker/finite6/wakeowner；foreground quiet retry/recreate/userShutdown/holder；strictSHA；importmarker/活patch/quarantine；browser capturedSession/tab/profile-first/atomicopen。
- **证据**：以下覆盖账本显式列新类并保留全JVM glob；实际执行人留Gradle XML/基线与日志。本doc委派未执行tests/typecheck/checks/build；外部按 [测试需求](<docs/0.14.3-TEST-REQUIREMENTS.md>) 三层留证，不作为#308待外测merge-blocker；正常CI/review仍required。


### 引擎侧插件（TypeScript，本仓 plugins/）

#### P01 共享原生桥插件（dsh-android-bridge）

- **一句话**：本插件现在只做三件事：把浏览器 op 适配到应用私有 NativeClient；维护通知、任务完成与 live 事件投影；保存共享文件来件路由鉴权。手机控制不再由它提供，也没有控制队列或能力轮询。
- **入口/触发**：
  - 引擎装配 → `apply` 解析 `DSH_FILES_DIR`，构造共享 bridge，并注册 `nativeSharedBridge`；旧名 `androidPrivilege` 只作浏览器与兼容消费者的窄别名，不包含手机 op。
  - 浏览器插件 → `controlExec(op,args)`，op 必须属于 `NATIVE_SHARED_BROWSER_OPS`；其余 op 直接回 `operation-not-browser`。
  - 通知与文件 → 仍从引擎事件写通知投影；共享文件来件路由继续使用 `shellControlToken` 与 `authorizeMobileRoute`。
- **运行顺序**：每次浏览器调用先校验可信会话与 `danger-full-access`，再读一次 capabilities 的 `epoch`；参数中的会话、screenId、generation、epoch 与 callId 由适配器覆盖，随后发单次 execute。结果只按 native 回执转成 `ok/data` 或带 code 的失败。通知投影与文件鉴权是独立路径，不经过手机控制。
- **嵌套与线程**：Node 单线程异步链：工具 → 共享 bridge → NativeClient 帧 → 原生 socket。没有长轮询、没有单槽锁、没有心跳线程；失败不重放，也不从旧队列缓存推断能力。
- **耦合**：`createNativeSharedBridge` 的唯一事实源是 native capabilities。通知文件、任务完成标记、控制令牌与文件来件路由继续共享；手机控制插件另用同一私有 socket 协议，但不复用这里的浏览器会话字段。
- **已知缺口**：旧的特权 shell 工具（`android_shell_exec` 等）已随 bridge 控制面删除；新的完整 Root/privileged shell 迁移尚未完成。此插件不得被描述成仍能执行设备 shell 或手机点击。
- **关键坐标**：
  - `plugins/dsh-android-bridge/src/index.ts#apply@59bb0054` — 注册共享桥与通知
  - `plugins/dsh-android-bridge/src/native-shared-bridge.ts:20#expect=export%20const%20NATIVE_SHARED_BROWSER_OPS%20%3D%20%5B` — 允许的浏览器 op 集
  - `plugins/dsh-android-bridge/src/native-shared-bridge.ts:159#expect=export%20function%20createNativeSharedBridge(` — 会话、epoch 与浏览器 op 适配
  - `plugins/dsh-android-bridge/src/shared-notifications.ts#installSharedNotifications@3836256e` — 通知与文件事件
  - `plugins/dsh-android-bridge/src/shared-notifications.ts#shellControlToken@2ee24d23` — 共享文件路由令牌

#### P02 手机控制插件（dsh-android-phone-control）

- `status-diagnostics.ts` 仅投影计划候选、账本摘要与未知结果的固定原因分类，不做探活、授权、重派或清空。

- **一句话**：一个独立薄插件：注册手机工具、校验会话完全权限、读取壳侧原生能力，并按返回的 `epoch/generation` 发一次 execute。工具名不决定通道，TS 也不实现屏幕范围或回退。
- **入口/触发**：历史模式下 `apply` 调 `registerPhoneControlTools`；注册失败即拒绝启动，不注册裸工具。每次模型调用取 `exec.agent.session`，交给 `createPhoneControlBridge`。专属工具按每轮 `nativeControlCapabilities` 的动态可见集进入模型列表。
- **managed-rc2**：生产入口独占官方注册；Android 主开关开启且至少一条合格通道在线时加载，关闭或断连时卸载。每轮构造工具声明前重读状态；读状态不授权执行，私有帧的独立生命周期版本同时绑定动作和回执。
- **托管选屏**：普通会话根据 `ScreenScopePrefs` 显式选 `real`（display 0）或 `virtual-1`（当前已注册的正 displayId）。API 30 起，`all` 允许分别选取与授权。更早版本由 `CuaPlatform` 把 `all` 的运行范围收窄到 `real-only`，保留原设置。仅真实屏无障碍可用，虚拟屏准备和 Shizuku 读屏都不开放。切换目标须重新取得句柄和节点引用，连接或范围变化使旧许可失效。节点与图像操作依目标实测能力开放，禁止切换 reader 或改投另一屏。
- **运行顺序**：
  1. 可信会话必须是 `sessions` 返回的同一对象，且 `sandboxPolicy` 判 `danger-full-access`；否则回 `session-permission-denied`。
  2. 读 capabilities；目标屏必须有合法 `generation`，创建与信息查询例外。无能力或端点无效时回结构化失败，不读旧队列状态。
  3. `NativeClient` 将请求编码为长度前缀帧，发到 `DSH_FILES_DIR/.native-control/control-v1.sock`；调用返回后再次检查会话未被撤权。
  4. Rust 计划选择 a11y、shizuku、浏览器宿主、虚拟屏或环境适配；Kotlin 回执只暴露 `ok/code/executed/screenId` 与工具允许的数据。
- **嵌套与线程**：最多三层（工具 execute → bridge → socket 请求）。所有等待是 Promise；帧读取有界，超时关闭该连接而不取消已执行动作。撤权与超时都不得被渲染成成功。
- **耦合**：`native-bridge.ts` 与 `native-client.ts` 必须与壳侧 `NativeControlFrames` 的协议版本、socket 名、UInt64 字符串编码一致。它与 bridge 的浏览器共享桥使用同一 socket，但 op 集与工具面相互独立。
- **工具面边界**：`android_ui_input` 的 `text` 与键盘事件是两条路（节点写文本走 a11y，`keyEvent` 走 Shizuku 固定键码）；`android_ui_global` 只对真实屏走无障碍全局 API，虚拟屏只允许 `back` 且经 Shizuku。`wait` 在 Rust 里是 `Unsupported` 候选，没有适配器，不会宣称可执行。
- **特权工具面**：注册面含 `android_shell_exec`（`shExec`，Rust 只放行只读查询，写命令、重定向、命令替换一律 `shell-command-denied`）、`android_root_exec`（`rootExec`，独立 Root 授权）与 `android_termux_channel_exec`（`termuxExec`，应用 UID 的 Termux）；`shPull/shPush/shRemove` 仍未注册。三条命令都由 Rust `shell_policy.rs` 先判，再由 `NativePrivilegeExecution` 紧邻调用前复查 `authorize`。
- **诊断与设备事实**：`android_device_info` 读取壳侧 device facts，`android_privilege_status` 给出显式特权诊断；两者只读，不触发授权弹窗。旧 `android_env_prepare` 的输入法逻辑不再保留，`prepareEnvironment` 只关/恢复三项框架动画倍率。
  - `plugins/dsh-android-phone-control/src/index.ts:49#expect=export%20function%20registerPhoneControlTools(ctx%3A%20Context%2C%20bridge%3A%20PhoneControlBridge)%20%7B` — 工具注册与动态可见集
  - `plugins/dsh-android-phone-control/src/native-bridge.ts#createPhoneControlBridge@2ccdc8ac` — 会话门、能力读取与单次 execute
  - `plugins/dsh-android-phone-control/src/native-bridge.ts#nativeControlEndpoint@35e80396` — 私有 socket 端点
  - `plugins/dsh-android-phone-control/src/native-client.ts#createNativeClient@dc2ba193` — 长度前缀帧与超时

#### P03 浏览器插件与虚拟屏工具面

- **一句话**：浏览器插件仍提供 browser_* 工具，执行改为 bridge 的共享原生浏览器适配；虚拟屏工具面已并入 `dsh-android-phone-control`，`plugins/dsh-android-vdisplay` 与 `plugins/dsh-android-manage` 两个旧 Node 插件整目录删除。三者都不再经过旧控制队列。
- **入口/触发**：模型调用 `browser_*` → 读 `ctx.get('androidPrivilege')` 的窄面 → `controlExec` 只接受 `NATIVE_SHARED_BROWSER_OPS`；`android_vdisplay_create/destroy/status` 与 `android_app_launch` 由 phone-control 注册，状态以原生 `vdInfo` 为准。
- **运行顺序**：每轮浏览器调用先读一次原生 capabilities 的 `epoch`，再由共享适配发单次 execute；浏览器没有 Android 屏目标，故不携带 `screenId` 与 `generation`。动作或导航后补一次 `browserState` 取 `loadState/title/reason`。虚拟屏 op 由原生计划绑定别名与 generation 后执行。
- **嵌套与线程**：Node 异步调用最多三层（工具 → 共享适配 → NativeClient）；壳侧 BrowserHost 在自身 worker 与主线程之间编组，不阻塞手机 IPC。虚拟屏执行由原生 worker 串行，视图仍在主线程。
- **耦合**：`native-shared-bridge.ts` 的 op 集必须与 `NativeSharedHostExecution` 的 browser op 集同源；虚拟屏 `virtual-N` 别名与 `VdisplayController.nativeDisplayAllocations` 同源。旧 `screen-scope.ts`、`plugins/dsh-android-vdisplay` 与 `plugins/dsh-android-manage` 的锚点已失效，不再有任何生产入口。
- **已知缺口**：浏览器 profile 隔离与真实多 tab 任务仍待设备外验；虚拟屏的创建、输入、拉起和回收本轮没有设备证据。两个适配的 JVM/单测通过只能证明接线，不代表 Android 行为已验证。
- **关键坐标**：
  - `plugins/dsh-android-browser/src/tools.ts#browserTools@dc63a6ab` — 浏览器工具唯一出口
  - `plugins/dsh-android-bridge/src/native-shared-bridge.ts:159#expect=export%20function%20createNativeSharedBridge(` — 共享浏览器 op 与 epoch
  - `plugins/dsh-android-phone-control/src/index.ts:49#expect=export%20function%20registerPhoneControlTools(ctx%3A%20Context%2C%20bridge%3A%20PhoneControlBridge)%20%7B` — 虚拟屏工具注册
  - `app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeSharedHostExecution.kt#execute@d8925460` — 浏览器宿主适配

#### P04 文件打开与 Linux 环境插件

Linux 内部插件宿主适配（实验性 internal，默认不启用）：`plugins/dsh-android-linux-env/src/linux-environment.ts` 提供受鉴权的 Linux 生命周期 HTTP 路由和 `linuxPluginHost`；`plugins/dsh-android-linux-env/src/linux-host-asset-io.ts` 提供引擎侧 `linuxAssetIO` 的**宿主透传面**（见下）。bootstrap 与 runtime 是我们自己的实验性内部插件，随应用放入内置（hard）插件目录，但**默认不启用——存在不等于启用**；应用更新或插件新版本发布都不会启用它们。宿主不下载、校验或解包资产，也不替用户启用；内部 bootstrap 被启用（服务在场）后设置页才注册「Linux环境」，未启用则 503 且无入口。runtime 目录由内部 bootstrap 完成事务后交给宿主，必须位于 `$DSH_FILES_DIR/linux-environment/plugins` 内；宿主核对 realpath 后动态 import，等待 Cordis fiber 激活，失败或卸载时 dispose。同目录缓存复用与显式/空查询的 `active` 均要求 scope 存在且其已提供的 state 为 Cordis `FiberState.ACTIVE`（无 state 的适配器保持兼容）；外部 dispose 后目录仍在场但 inactive，再次安装重新激活并返回新 manager。卸载或 rollback 的 dispose 即使同步抛错或异步拒绝，也在 finally 清空 scope、manager 与 activeDirectory，原错误仍向调用方传播，后续串行安装可恢复。`linuxPluginHost.isInjected({name?,runtimeId?,directory?})` 只读上报**在场**（平铺或 `<name>/<version>` 布局，拒绝分隔符与外逃符号链接）并作为权威判定：显式查询未命中即不在场（不回落内存已激活目录），手工删除后 `install()` 以不在场失败关闭，新 Release 或新应用版本不会把插件重新写回。

引擎侧 `linuxAssetIO` 透传面（0.15.0，(iii) 的分工）：`plugins/dsh-android-linux-env/src/linux-host-asset-io.ts` 造出 bootstrap 必需的 `downloadAsset` / `extractArchive`（另导出 `createLinuxBootstrapConfig` 组装 `dataDir`/`releaseUrl`/`appVersionProvider`/`stagingDirectory`）。两者是**透传 + 失败关闭**，不是下载器：`downloadAsset` 只把宿主已暂存的 `<filesDir>/linux-environment/staging/<sha256>/asset.tar.xz` 路径交回 bootstrap（落点由 **manifest 摘要**推导，调用方不能指定；摘要格式与包含关系两道判据与 Kotlin `LinuxAssetPrepare.stagedDir` 同口径），`extractArchive` 按**归档自身摘要**定位宿主已解包的 `<sha256>/unpacked/` 并**复制**进 bootstrap 目标目录（复制而非移动——宿主那份要留着供复验）。宿主没准备、摘要不合规、树含符号链接一律抛带稳定码的错，**绝不回退成自行下载**。`stagingDirectory` 故意**不等于**宿主暂存目录：bootstrap 把 `<stagingDirectory>/<sha256>/` 当自己的包槽位（先 `rename` 到 `.backup-*`，成功后再递归删除），指向宿主暂存会**删掉宿主保留的归档与解包树**，而那两样正是复验依据。复验权威仍在 bootstrap：它自算归档 SHA-256 与体量、重算 `unpackedSize`、校验包名与入口之后才激活；自 `dsh-bionilux@3f86a85` 起**宿主暂存直取路径**（`hostStagingRoot` 默认 `<dataDir>/staging`，与宿主暂存同处）会在调用本模块的 `downloadAsset`/`extractArchive` **之前**就完成复验，因此「已暂存但不合格」由上游拒绝；**没暂存**时才落到本模块的透传钩子并以 `linux-asset-not-prepared` 失败关闭（两条路径都全复验，不一致时取更严的一条）。复用分支亦已复验：被篡改的槽位不被复用而是从已复验的暂存**重建**。

For opted-in releases, `installRuntimeAssets` stages Node on a digest change or a cache miss. The shared Node preparation and retry sequence is described in `docs/AGENTS/LINUX-RUNTIME-CONTRACT.md`.

Linux 更新发现从 GitHub Releases Latest 读取当前清单，按宿主 ABI 提供运行时，并在安装时验证清单指定的资产。设置页显示时触发一次非阻塞查询，手动检查在安装前也可用，显式下载前重新查询。并发查询共享一次请求，2 秒状态轮询只读状态。Linux 已安装、已启用且用户开启启动检查时，引擎就绪后查询一次，24 小时内去重。Android 面板经显式确认准备并安装资产。离线或限流失败记入 `checkError`，已安装环境、重装和卸载仍可用。安装提交且状态落盘后，bootstrap 清理旧的 `plugins/runtime/<sha>`、`staging/<sha>` 与 `staging-*.part`。失败回滚保留旧版，卸载清理全部槽位。安装、重装、卸载和偏好写入要求 `confirmed:true`；设置页读写均回到 bootstrap。

Optional Resources shows one primary action on the Linux row. After the Android queue accepts the first install from the sidebar panel, the panel returns to the previous conversation. The conversation header observes the same queue and opens transfer details. The resource row offers Open terminal when the runtime is ready, with update and removal controls under Linux settings.

vendored bootstrap 与注入集的关系（0.15.1 起）：`plugins/dsh-linux-bootstrap/`（源 `kelai141/dsh-bionilux@3f86a85`，只源码；`lib/` 由 `build.mjs` 在链上重建）**已登记**进 `scripts/plugin-dirs.json` 的 `dirs`，并同时列在 `dynamicOnly` 里 —— 它的 `apply()` 需要函数型 config（`linuxAssetIO`），YAML 挂载表达不了，挂进 profile 只会抛 `TypeError`；因此它**随快照注入但刻意不登记进** `scripts/profile-web.cordis.patch.yml`，只由宿主在用户显式启用时动态加载。`check-patch-mounts`/`check-contract` 对 `dynamicOnly` 项按双向一致规则豁免，其余包仍判红。漂移由 `scripts/check-vendored-linux-bootstrap.mjs` 守（自带 `--self-test`：1 正控 + 3 负控），它**不进** `check-release-gates.mjs` 的 `GATES`（进册即要求本地链与云端链接线，而那两处是逐字节镜像面）。完整协议见 `docs/AGENTS/BRIDGE-API.md` 的 Linux 内部插件宿主节；设备证据限未启用状态，不代表完成真实安装验收。


- **一句话**：两个引擎侧插件的合块——`dsh-android-file-open` 把壳侧拷好的外部文件变成一条「强制新会话、未发送的附件草稿」（配五条受鉴权的 exact 路由与自有临时项清单）、`dsh-android-linux-env` 提供工具链/环境配方视图与开发者选项的运行时缓存白名单清理。（历史：第三个插件 `dsh-model-capability` 曾为手填供应商路由探测能力并把缺失字段写回 settings.yaml，已于 0.14.8 整体退役，目录、工具与装配行均已删除。）
- **入口/触发**：① 外部应用 `ACTION_VIEW`/`ACTION_SEND` → 壳侧 `FileIncoming.processIncomingIntent`（`app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:901#expect=fun%20processIncomingIntent(context%3A%20Context%2C%20intent%3A%20Intent%3F%2C%20notify%3A%20(title%3A%20String%2C%20text%3A%20String)%20-%3E%20Unit)%20%7B`）→ POST `/api/android/file-incoming`；② 设置页/开发者选项 → file-incoming 五条 exact 路由（GET 统计、claim、content、complete、clean）、`/api/android/env/status|recipe`、`/api/android/runtime-cache/scan|execute`；③ cordis 装配调两个插件的 `apply()`：注册工具 `android_file_incoming_status` / `android_toolchain_status` / `android_env_recipe`。（历史：`model_capability_probe` / `model_capability_apply` 与 model-capability 的 auto-apply 轮询已随插件在 0.14.8 退役删除。）
- **运行顺序**：
  1. **装配期**（引擎起来即跑）：file-open `apply`（`plugins/dsh-android-file-open/src/index.ts:782#expect=pathReal%20%3D%20realpathSync(pathLex)`）先 `purgeStaleUnclaimed('boot')` 清上个进程的未认领残骸 → `mkdirSync(tmpWorkspace())` → `void incomingWorkspaceId()` 异步登记「临时工作区」→ 注册五条 exact 路由（每条都 `ctx.effect` 包裹）；linux-env `apply`（`plugins/dsh-android-linux-env/src/index.ts#cacheExecutePayload@5d1b8a7c`）注册两个工具 + 两条 env 路由 + 两条 runtime-cache 路由。（model-capability 的装配期行为已在 0.14.8 随插件退役删除，见本版 notes 第 10 项。）
  2. **来件链**（用户动作触发）：壳侧后台单线程校验/净化/`copyIn` → POST → 鉴权 → `enqueueSession` 断言路径在临时工作区内 → 写 `.sessions/<entryId>.json` 并把 canonical 路径记进 `.tool-temp.ndjson`。
  3. **草稿链**（浏览器轮询驱动）：GET 拿公开元数据（顺带 TTL 复核）→ `ensureSessions()` 经 `ensureChain` 串行补建空白会话 → 用户导航到该会话后 POST claim（删队列记录、发进程内 ticket）→ GET content 流式回字节 → POST complete 收口；未认领记录在 boot/TTL 两档被墓碑化。
  4. **清理链**：设置页 POST clean（只删自有清单项）；开发者选项 GET scan → 展示体积 → POST execute 逐项删并落审计。
  5. **（历史，已随插件退役）能力补给链**：该插件曾在签名变化时跑 `runAutoPass`（离线目录查表）→ 只对 `reasoningEfforts` 缺口出补丁 → `settings.mutate('llm-pi-ai', …)` 写 `providers.<route>.models`；0.14.8 退役后已无自动补给路径，档位只能手填。
  6. 跑完把控制权交回：file-open 交浏览器 composer（不发送任何 user message）；linux-env 把结果回给工具调用方或 HTTP 响应方。
- **嵌套与线程**：全部 HTTP handler 与工具 `execute` 跑在引擎 Node 事件循环（上游 `webServer` 同一线程）——file-open 的 `readItems/statSync/rmSync/writeFileSync`、linux-env 的 `measure/removeTree` 都是**同步 fs**，会阻塞事件循环；`createReadStream` 的 data 回调同样在事件循环。壳侧拷贝在 `dsh-file-incoming` 单线程守护执行器（`FileIncoming.kt:572#expect=Thread(r%2C%20%22dsh-file-incoming%22).apply%20%7B%20isDaemon%20%3D%20true%20%7D`），与引擎进程无关。典型三层链：`browser GET handler → purgeStaleUnclaimed → readItems(queueDir)`；`tools.execute → toolchainStatus → liveFacts(ctx,session) → sandboxPolicy.resolve`；`ensureSessions` 的并发由 `ensureChain` promise 链串行化。（历史：已退役的 model-capability 曾用 `globalThis.fetch` 异步探测（不阻塞事件循环），并以 `interval tick → runAutoPass → discover → probePassive` 补给能力；两条链均随插件退役删除。）
- **耦合**（点名符号）：
  - 鉴权三件套全由 `@dsh-android/dsh-android-bridge` 拥有：`shellControlToken()`（实时读壳侧 prefs `dsh-adb.xml` 的 `controlToken`，`plugins/dsh-android-bridge/src/shared-notifications.ts`）、`authorizeMobileRoute`/`sendMobileRouteRejection`、常量 `CONTROL_TOKEN_HEADER = 'x-dsh-control-token'` 与 `FALLBACK_LOOPBACK_HOSTS = ['127.0.0.1:3080','localhost:3080']`（`plugins/dsh-android-bridge/src/route-auth.ts#CONTROL_TOKEN_HEADER@e3843041/7`）。file-open 经 `plugins/dsh-android-file-open/src/route-auth.ts:47/50` 原样转发（本包不复制安全逻辑），linux-env 直接调用。
  - 路径契约：壳侧 `FileIncoming.tmpWorkspace`（`FileIncoming.kt:32`）= `filesDir/home/.dsh/workspaces/incoming`；引擎侧 `tmpWorkspace()`（`plugins/dsh-android-file-open/src/index.ts:47#expect=function%20tmpWorkspace%28%29%3A%20string%20%7B`）= `$DSH_HOME/workspaces/incoming`。两侧各持一份元数据名：`.sessions`、`.meta.ndjson`、`.pending-notify.ndjson`（壳）、`.tool-temp.ndjson`（引擎）。
  - 引擎启动只从 `FileIncoming.tmpWorkspacePath` 传绝对路径，不建目录也不解析软链接；工作区投影和用户删除命令共用目录身份判断，支持 `/data/data` 与 `/data/user/0` 的已登记别名。不改来件插件对无会话的历史登记自愈与正常会话删除。
  - 消费端注入层：`dsh-client-ui-responsive/src/client/mobile/incoming-draft.ts`（GET + claim + content + complete）、`dsh-client-ui-responsive/src/client/dev-section/DevSection.tsx`（GET + clean）、`dsh-client-ui-responsive/src/client/dev-section/runtime-cache.tsx`（scan + execute）。
  - 路由登记表 `scripts/api-route-auth-policy.json`（五条 file-incoming + env/status + env/recipe + runtime-cache scan/execute 全列 `access: protected`）；缺登记由 `scripts/check-api-route-auth.mjs` 判红。
  - 工具链**单一来源** = `dsh-shell-termux` 根导出 `PROBE_BINARIES` / `REQUIRED_TOOLCHAIN` / `TOOLCHAIN_REPRESENTATIVE`（`dsh-shell-termux/src/index.ts:42/39/45`），linux-env 只消费（`plugins/dsh-android-linux-env/src/index.ts@04eac4b5`），其 `package.json` 依赖 `file:../../dsh-shell-termux`。
  - 授权档位权威 = `ctx.androidPrivilege.status().tier`（bridge `AndroidPrivilegeService.status`，`plugins/dsh-android-bridge/src/shared-notifications.ts`），linux-env 只在服务缺席时回落 `deployedAdbTier()`（env 快照，恒 T0）；档位实时值来自 `sandboxPolicy.resolve({session})`（`plugins/dsh-android-linux-env/src/index.ts:78#expect=const%20policy%20%3D%20serviceOf%3CSandboxPolicyFace%3E`）。
  - （历史，已随插件退役）目录快照 `plugins/dsh-model-capability/lib/catalog-snapshot.json` 曾由 `scripts/build-snapshot-013.mjs` 的 0g 生成块按本次 ABI 引擎树生成、供该插件的 `lookupCatalog` 消费；0.14.8 退役后该生成块与 旧镜像门禁 的对应豁免一并删除，现无任何入口产出或消费它。
  - 装配集：`scripts/profile-web.cordis.patch.yml` 两条 `insert`（android-linux-env / android-file-open）+ `scripts/plugin-dirs.json`；已退役的 model-capability 不在任何一份入口清单（dirs / externals / retiredExternals / insert 行）里，由 `scripts/check-retired-plugins.mjs` 守。
  - 运行时缓存读写的路径面：`$DSH_HOME`（壳侧注入点 `app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3192#expect=%2F%2F%200.14.2%20D13%EF%BC%9A%E4%BE%A7%E8%BE%B9%E6%A0%8F%E3%80%8C%E6%96%B0%E5%BB%BA%E7%BB%88%E7%AB%AF%E3%80%8D%E7%9A%84%E9%BB%98%E8%AE%A4%20shell%E3%80%82%E4%B8%8A%E6%B8%B8%20subprocess-local%20%E7%9A%84`）、`$DSH_FILES_DIR`（`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3206#expect=%2F%2F%20%60%2Fdata%2Fdata%2F%E2%80%A6%2F.local%2Fshare%2Fpnpm%2Fstore%2Fv10%60%EF%BC%9B%E4%B8%A4%E8%B7%AF%E5%BE%84%20**inode%20%E7%9B%B8%E5%90%8C`）、当前代 `engine.log`（壳侧 `EngineAuth.tokenFromLog` 的唯一输入）。
- **关键坐标**：
  - `plugins/dsh-android-file-open/src/index.ts:542#expect=*%20%E5%B7%B2%E8%AE%A4%E9%A2%86%EF%BC%88session-created%20%2B%20durable%20id%EF%BC%89%E8%AE%B0%E5%BD%95%E4%B8%8D%E5%8A%A8%EF%BC%9A%E9%82%A3%E6%98%AF%E7%9C%9F%E5%AE%9E%E4%BC%9A%E8%AF%9D%E7%9A%84%E5%BE%85%E9%99%84%E9%99%84%E4%BB%B6%EF%BC%8C%E4%B8%8D%E5%B1%9E%E8%8D%89%E7%A8%BF%E9%9D%A2%E3%80%82` — `enqueueSession`：路径断言 + 队列落盘 + 自有临时项记账（POST 的验收判定）
  - `plugins/dsh-android-file-open/src/index.ts:754#expect=let%20ctxLogger%3A%20((scope%3A%20string)%20%3D%3E%20%7B%20warn%3F(msg%3A%20string)%3A%20void%3B%20info%3F(msg%3A%20string)%3A%20void%20%7D)%20%7C%20undefined` — `safeResolveInside`：两侧 realpath 后的工作区包含判定（H3 + 前缀混用修复）
  - `plugins/dsh-android-file-open/src/index.ts:831#expect=return%20%5BstatusTool%5D` — 五条 exact 路由的鉴权注册（拒绝先于 method 判定与任何副作用）
  - `plugins/dsh-android-file-open/src/index.ts:520#expect=name%3A%20typeof%20value.name%20%3D%3D%3D%20'string'%20%26%26%20value.name%20!%3D%3D%20''%20%3F%20` — `purgeStaleUnclaimed('boot'|'ttl')`：未认领草稿的墓碑化判据
  - `plugins/dsh-android-linux-env/src/index.ts:501#expect=ctx.effect%28%28%29%20%3D%3E%20wsvc.register%28%7B` — 两条 env 路由的注册现在也包在 `ctx.effect` 内
  - `plugins/dsh-android-linux-env/src/runtime-cache.ts:496#expect=export%20function%20insideAllowedScope` — `insideAllowedScope`：执行前的第二道白名单闸门
- **不变量**：
  - POST 的 `path` 必须在 `$DSH_HOME/workspaces/incoming` 内（两侧 canonical 化后比较）且存在；违反 → HTTP 200 但 body `{ok:false}`，而壳侧旧协议检查 `body.ok`；普通相机还要求同 requestId 的持久交接回执（`FileIncoming.kt:792#expect=else%20try%20%7B%20org.json.JSONObject(body).optBoolean(%22ok%22%2C%20false)%20%7D%20catch%20(_%3A%20Exception)%20%7B%20false%20%7D`）；未确认时保留待发记录。
  - 五条 exact 路由的鉴权必须发生在读 body、统计、删除之前；违反 → 无令牌的 GET 就能触发 `/clean` 的递归删除（FX-205.2 的原始缺陷形态）。
  - 队列记录被认领前必须拿到 durable 会话 id（`/^session-[0-9a-f]{8}-/`）；非 durable 形态（遗留 `session-1`）被判为待补建并重建（IX-TW-02）；违反症状=同一来件反复新建临时会话/草稿面板里出现两份。
  - 运行时缓存只删 `scanTargets()` 枚举出的具体项，且 `PRESERVED_TOP` 与当前代 `engine.log` 永不进删除通道；违反症状=`/api` 整条鉴权断链（`tokenFromLog` 拿不到令牌）或用户资产被删。
  - （历史结论，已随插件退役；成因仍通用）写回只填缺失字段（或我方旧戳值），且**方言不明时不写 `reasoningEfforts`**；原违反症状=请求按错误方言序列化被网关 400，且档位被新会话继承。
  - （历史结论，已随插件退役；坑 48 本身仍适用）`settings.describe(options)` 的 options 被实现忽略：只能用 `.find(d => d.ns === 'llm-pi-ai')`；原违反症状=该插件的能力自动补给静默不写回、永不生效。
- **症状 → 排查**：
  1. **分享文件后不出现草稿会话、也没有提示**：`adb logcat -s dsh-file-open`（找 `incoming processed` / `pending incoming flushed` / `incoming rejected (ownership assertion)` / `temp workspace clean skipped`）；再看引擎日志 grep `未认领来件过期清理`、`路径不在临时工作区内`；队列现场 `adb shell run-as com.dsharnessmobile.shell ls files/home/.dsh/workspaces/incoming/.sessions`（残留记录 = 补建失败或未领取）。401 形态的静默丢件查壳侧与引擎的令牌是否同源（`dsh-adb.xml` 的 `controlToken`，`X-DSH-Control-Token` 头）。
  2. **设置页「临时工作区」占用不清零 / 点清理返回 `removed: 0`**：`/clean` 只删 `.tool-temp.ndjson` 记账项；前缀形态不一致会让 `ownedInsideWorkspace` 判为越界。grep 引擎日志 `已自愈删除非 canonical 的临时工作区残留`、`workspaceRegistry.list 失败`；对照响应里的 `removed` 与清单文件行数。
  3. **自定义供应商不出现思考档位 / 出现了但请求被网关拒**：自动补给已随 dsh-model-capability 在 0.14.8 退役消失，现无写回路径——先确认该模型项是否手填了 `reasoningEfforts`（历史排查面仅存档：该插件的 `$DSH_HOME/model-capability.log`、`runAutoPass(`、`auto-apply` 日志均已不再产生）。
  4. **工具链状态与设置页/实际不符**：`android_toolchain_status` 的 `missing` 是**包名**口径（bash 缺失 → 整表 `unusable`），也是 ST-17 单一表的回归点：`grep -n "PROBE_BINARIES" dsh-shell-termux/src/index.ts plugins/dsh-android-linux-env/src/index.ts`；档位显示以 `android_privilege_status`（`androidPrivilege.status()`）为准，工具文本里的 adbTier 只是部署默认视图。
  5. **点了「清除运行时缓存」几乎没释放**：本版白名单只有 `engine.log.1..N` 与 `DSH_HOME/.node-compile-cache`（`cache/**` 整类以 `reason=not-allowlisted` 跳过）。看 GET `/api/android/runtime-cache/scan` 返回的 `skipped[].reason`（`log-root-unresolved` / `current-generation-absent` / `not-allowlisted` / `preserved` / `scope-rejected`）与 `label`（`$DSH_HOME/...` 形态）；审计落 `$DSH_FILES_DIR/audit/runtime-cache.ndjson`。
- **可疑点**：
  1. 【2026-11-03 已修（issue #1353）；原条目为历史记录】曾：`FileIncoming.SAFE_PREFIXES`（`app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:46-48#expect=private%20val%20SAFE_PREFIXES%20%3D%20listOf(`）含本应用私有目录 `/data/user/0/com.dsharnessmobile.shell/` 与 `/data/data/...`，任意第三方应用 `ACTION_VIEW` 一个 `file://…/home/.dsh/.credentials.yaml` 就能让壳把它拷进临时工作区；引擎侧 `enqueueSession`（`plugins/dsh-android-file-open/src/index.ts:542#expect=*%20%E5%B7%B2%E8%AE%A4%E9%A2%86%EF%BC%88session-created%20%2B%20durable%20id%EF%BC%89%E8%AE%B0%E5%BD%95%E4%B8%8D%E5%8A%A8%EF%BC%9A%E9%82%A3%E6%98%AF%E7%9C%9F%E5%AE%9E%E4%BC%9A%E8%AF%9D%E7%9A%84%E5%BE%85%E9%99%84%E9%99%84%E4%BB%B6%EF%BC%8C%E4%B8%8D%E5%B1%9E%E8%8D%89%E7%A8%BF%E9%9D%A2%E3%80%82`）只断言「在临时工作区内且存在」，**不验来源**，于是该文件变成一条未发送草稿，经 claim/content 可被取出（借壳读自身凭据）。
  2. 已收口：linux-env 的两条 env 路由现在与 runtime-cache 两条一样包在 `ctx.effect` 里注册，卸载/热重载会执行 disposer；`registerLinuxEnvironmentRoutes` 也经 `effect: register => ctx.effect(register)` 走同一回收面（`plugins/dsh-android-linux-env/src/index.ts:501#expect=ctx.effect%28%28%29%20%3D%3E%20wsvc.register%28%7B`）。
  4. 【已确认（代码面），配置写入面】`planModelPatch` 的旧判据 `changes.length > 0 || next !== entry` 中对象身份恒真且 `changes` 跨 patch 累积，可能把无实际字段写入的字符串模型项规范化。2026-10-05 已改为 per-patch changed 判据并添加回归用例；待插件测试/镜像验证。
  5. 【2026-10-11 已修；原条目为历史记录】曾：诊断轨迹默认开启且 `tick()` 在早退前无条件写一行、**每 5 秒**一次 → `$DSH_HOME/model-capability.log` 约 1.7 万行/天。**现已两条都改掉**：0.14.2 改 120 秒兜底，本轮 A7 再**整体移除定时器** ⇒ **纯事件驱动（settings/document-updated），全插件无任何定时器**（启动期仅一次首读基线，同样不排定时器），且不再每轮无条件写日志。该插件已在 0.14.8 整体退役（见本版 notes 第 10 项），本段仅存档历史结论；现存代码里已无该插件的定时器与诊断轨迹，model-capability.log 也不再产生。
- **漂移**：
  - 投递鉴权：`app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:769#expect=EngineAuth.attach%28context%2C%20conn%29` 发送当前引擎会话并保留旧版控制令牌，0.3 先通过宿主验证，再由桥侧检查有效 owner。仅明确 401 可刷新一次。
  - 漂移：`app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:177-157#expect=*%20%E4%BC%9A%E3%80%8C%E6%B0%B8%E8%BF%9C%E6%8B%92%E7%BB%9D%E3%80%8D%EF%BC%89%EF%BC%9B**%E8%BF%94%E5%9B%9E%E5%80%BC%E4%BF%9D%E7%95%99%20dir%20%E5%8E%9F%E5%A7%8B%E5%BD%A2%E6%80%81**` 注释说「canonical 形态会被插件 `safeResolveInside` 的**词法首门**拒绝」，源码 `plugins/dsh-android-file-open/src/index.ts:754#expect=let%20ctxLogger%3A%20((scope%3A%20string)%20%3D%3E%20%7B%20warn%3F(msg%3A%20string)%3A%20void%3B%20info%3F(msg%3A%20string)%3A%20void%20%7D)%20%7C%20undefined` 是**两侧都 realpath 后**比较（只有 ws 侧 realpath 抛错时才回落词法），不存在会拒 canonical 的词法首门——该注释会把维护者引向不必要的路径形态限制。

```mermaid
flowchart TD
  A["外部应用分享或打开文件"] --> B{"壳侧前缀白名单与上级跳转校验"}
  B -->|"拒绝"| B2["通知文件直达被拒绝"]
  B -->|"通过"| C["工作线程净化拷贝进临时工作区"]
  C --> D["POST file-incoming 带当前引擎会话与兼容控制令牌"]
  D --> E{"authorizeMobileRoute 鉴权"}
  E -->|"401 或 403"| E2["零副作用拒绝"]
  E -->|"放行"| F{"路径在临时工作区内且存在"}
  F -->|"否"| F2["应答 ok false 拒收"]
  F -->|"是"| G["写队列记录并记入自有临时项清单"]
  G --> H["浏览器轮询后串行补建空白会话"]
  H --> I["claim 换进程内 ticket 并删记录"]
  I --> J["content 流式回源字节"]
  J --> K["complete 收口租约"]
  G --> L["boot 与 TTL 两档过期墓碑化"]
  M["设置页清理按钮"] --> N["clean 只删自有清单项"]
  O["开发者选项清除运行时缓存"] --> P["scan 白名单扫描"]
  P --> Q["execute 逐项删并落审计"]
```

### 注入层子仓

Settings entry recovery (#563): `dsh-client-ui-responsive/src/client/mobile/about-entry.ts` repairs the adapter-owned About button beside each handled version row, including after module reload, and limits mutation-triggered scans to the settings dialog. `dsh-client-ui-responsive/src/client/mobile/settings-nav.ts` returns focus to a visible enabled navigation row when the active row is hidden. Regression coverage lives in `about-entry.spec.ts` and `settings-nav.spec.ts` under the package tests directory.

Both About entries open `AboutSection`. `dsh-client-ui-responsive/src/client/mobile/release-info.ts` reads the Android version from the bridge and the running Host release from `window.__DSH_BOOT__.release.version`. The upstream General settings version row provides only the inline entry's position. Direct entry, conflicting display markup and missing Host metadata are covered by `about-version.spec.ts`.

App updates uses the same installed Android version reader and falls back to the update status snapshot when the bridge supplies no version. `ApkUpdateSection` presents the current status and one primary action. The installation disclosure contains the selected asset, digest details and the secondary check action when a verified artifact can still be installed.

0.2.2 设置分区：`settings-nav.ts` 捕获列表点击，下一任务才切二级页、收起列表和移动焦点。浏览器派发真实触摸时，捕获和冒泡之间可能执行微任务，不能用微任务代替这一步。标题、说明及返回历史取导航行的可见标签，跳过上游 `aria-hidden` 图标。

#### S01 引擎侧注入层（三个子仓）

The Android plugin panel distinguishes built-in detail entries from experimental switches and keeps the Web Search heading compact. Its add menu and Web Search selects retain the upstream portals, focus and draft state. When CSS anchors are unavailable, the fallback positions only the portal opened by the relevant trigger and disposes its listeners when that menu closes.

模型提供商候选采纳（#960）：初始空模型行由补丁生成；ModelListEditor 的 adoptPicked 必须先将空 ID 加入 removedRows，再由 keptRows 和 rowState.forget 同时删除模型与编辑状态。ready 在最终提交前校验，因此仅在 profile 写回时过滤无效。`custom-provider-form-960.spec.tsx` 覆盖获取、采纳、创建及恢复旧条件的负控，PR Gate 必跑。

Catalog labels (#960). `model-catalog-section-labels-960.mjs` keeps the direct section in 0.2.2. In 0.3, the provider editor and model list pass catalog attributes to `FoldSection`. The shared fold keeps its visible title, toggle behavior and default label for other settings. `custom-provider-form-960.test.mjs` exercises both layouts and rejects incomplete edits.

Touch reorder: `sidebar-reorder.ts` flushes each synthetic React drag phase. On multitouch, cancellation, detach, or out-of-list release, a source-row drop takes the upstream source-id no-op before dragend; dragend alone can commit a stale hover. DataTransfer types must also satisfy the global file-drop listener. The ReactDOM declaration is covered in the source ledger below. Browser-stage lease timers use numeric window timer handles.


> 以下插件的源码和贡献入口均在本仓同名目录。

- **一句话**：在引擎返回的页面里发布五个 DOM 锚点与若干桥入口（手机形态、会话身份、返回栈、打开路径、弹出面板几何），并给老内核补 polyfill——页面侧一切「安卓味」都从这里进。
- **入口/触发**：
  - 引擎侧装载：`scripts/profile-web.cordis.patch.yml` 的 insert 行拉起三个子仓（`shell-termux` 引擎插件、`host-web-compat` 宿主插件、`ui-responsive` 客户端插件）。
  - 每个 index 响应：`host-web-compat` 用 `ctx.webServer.tapIndex` 在 `</head>` 前注入四段脚本（polyfill + 看门狗 + 主题桥 + 目录选择/打开路径桥）。
  - 页面事件：客户端插件 `apply()` 装载后，全部由 click/keydown/touchstart-move-end-cancel/MutationObserver/ResizeObserver/定时器驱动；壳侧回呼 `window.__dshBack`、`window.__dshOpenPath`、`window.__dshBridge.onDirectoryPicked`。
- **运行顺序**：
  1. 引擎启动、WebUI 被打开：`host-web-compat.apply()` 先做 `assertInjectionsParse`（`dsh-host-web-compat/lib/index.js:958#expect=cur%3Dwindow.__ModuleLoader__%3B`），失败即抛 → 插件树装载失败、引擎起不来；通过则注册两次 `tapIndex`（`:783` 主体注入、`:791` 静态失败占位）与三条端点 `/api/android/dir-pick/poll`、`/dir-pick/result`、`/open-path`（`:803-878`）。页面先跑注入脚本（主题桥同步取 `getSystemDark`、picker poll 每 500ms、看门狗 40s 判据 + `readyWatch` 500ms 报就绪），再跑上游 boot 与客户端插件。
  2. 客户端插件装载：`dsh-client-ui-responsive/src/client/index.ts:202#expect=export%20function%20apply(ctx%3A%20ClientContext)%3A%20void%20%7B` 的 `apply()` 按固定顺序注入样式表（mobile-form → mobile-settings → appearance-row → composer-row → composer-insets → to-bottom-gutter → composer-menu → composer-sheet → file-card-capsule → trajectory-details → dev-section → general-settings），再挂各 marker/守卫（`form-marker` `:221`、`composer-popup-guard` `:236`、`trajectory-panels-observer` `:302`、`enter-guard` `:323`、`keyboard-boundary` `:334`、`theme-bridge` `:343`）、注册槽位（`settings.section` ×2、`settings.general.item`、`shell.overlay` ×2、`sidebar.right.pane.tab` ×2）。`conversation.session.header.utilities` 的「在文件中打开」注册已在 0.14.2 P5 按用户反馈退役（`dsh-client-ui-responsive/src/client/index.ts:613#expect=%2F%2F%20Retired%20(0.14.2%20P5)%3A%20the%20Session-header%20%22open%20in%20file%20manager%22%20action%20used%20to`）；open-with tab 类型仍保留，另注册 AI 浏览器 tab。0.14.5 #335 增加 `mobile/sidebar-gestures.ts`：只在 `html[data-dsh-mobile-form]` 手机形态下，对触屏内容区起手判向（左右各 32 CSS px 留给系统手势），左、右开关分别读写 `localStorage` 的 `dsh.android.sidebarSwipe.left/right`；右滑打开左栏，左滑在左栏已开/主面板选中时回会话；左滑打开右栏，右滑在右栏已开时关闭当前栏。动作仅按水平 64px 阈值提交，横向意图出现时由显式 `passive:false` 的 `touchmove` 监听器及时阻止浏览器横向接管；垂直位移不调用 `preventDefault`，输入控件/标签/按钮/链接、已选中文本、水平滚动容器及非 settings 模态不认领，settings 弹层仍可用手势返回。定向回归为 `dsh-client-ui-responsive/tests/sidebar-gestures.spec.ts` 与 `general-settings.spec.tsx`。随后启动 browser auto-place 轮询（1s）与来件草稿轮询（4s）。
  3. 文档预览未支持格式的接手：上游 `sidebar.right.tab.document.unpreviewable` 在提示下提供已解析的 `absolutePath` → `PreviewExternalAction`（`dsh-client-ui-responsive/src/client/mobile/PreviewExternalAction.tsx`）→ `file-card-actions.ts` 的 `openExternalFile`，每次点击由 `index.ts` 的 `bridgeFace` 读取当前原生桥 → 既有 `FileExternalBridge` 校验路径、授予只读 URI 并拉起 ACTION_VIEW 系统选择器。按钮没有方向或宽度开关；中英文来自 `androidPreviewExternal`，本文件失败可重试，切换路径不显示前一文件错误。回归入口为 `dsh-client-ui-responsive/tests/preview-external.spec.tsx`。
  4. 交给谁：标记与桥交给壳侧（K04：`dshBackBridge.setAvailable`、`__dshExportResult`、`__dshThemeBridge`、`browserHost*`），控件交给上游 frame 渲染；此后每次返回键/点击/可见性变化回到本块的入口函数。
  - In plugin settings, `plugin-menu-position.ts` marks the active CustomSelect portal until dismissal. `plugin-settings.css.ts` uses the marker for the opaque dark background and applies fallback geometry on WebViews without CSS anchors.
  - `shell-termux` 与页面无关：引擎启动时以 `ctx.shell` provider 身份装载，模型每次 bash 调用走 `resolve()`（盖 Termux env）→ `run()/start()`；`probe()` 的工具链表被 `plugins/dsh-android-linux-env` 与 `android_toolchain_status` 复用。
- **嵌套与线程**：调用链最多 3 层，全部书写于页面主线程（JS 单线程），跨语言处才换线程：
  1. Directory selection on 0.3 uses `dsh-client-ui-responsive/src/client/mobile/workspace-directory-picker.ts` to connect the new conversation, sidebar and workspace picker to `directory.browser.native` while `directoryPicker/pick` is allowed. The 0.2 native client and profiles with the auto picker retain their own routes. The native flow calls `uiWorkspace.pickDirectory()` through the gateway. The Android host polls `GET /api/android/dir-pick/poll`, calls `androidBridge.pickDirectory` and opens the system chooser. `__dshBridge.onDirectoryPicked` posts the result back to the host, which resolves the pending request.
  2. 打开路径：document capture click → `window.__dshOpenPath` → `androidBridge.openPathChooser`（JavaBridge 线程）→ 系统选择器。
  3. 返回键：Activity `OnBackPressedCallback`（主线程）读 `BackGateState` 的 `@Volatile` 缓存（JavaBridge 线程写）→ `evaluateJavascript(window.__dshBack())`（页面主线程关层）→ 层锚点消失（MutationObserver 异步批）→ `dshBackBridge.setAvailable`（JavaBridge 线程，同步跳）。
  另有定时器：picker poll 500ms、incoming-draft 4s（补确认与列表读取串行，附件按 `entryId` 去重、跨批次共用 4 个并发名额。领取慢时保留原请求，下一轮仍可查新来件）、BrowserAutoPlace 1s、browser-tab 300ms/200ms、`useShellState` 轮询（虚拟屏 2s、无障碍 3s）。
- **耦合**（发布者 → 消费者，全部点名符号）：
  - `html[data-dsh-mobile-form]` / `html[data-dsh-device-form]` ← `form-marker.ts:213#expect=document.documentElement.toggleAttribute('data-dsh-mobile-form'%2C%20matches%20%26%26%20form%20!%3D%3D%20'desktop-landscape')`；消费者：`mobile-form.css.ts@1d635666,48,55`、`mobile-settings.css.ts:16#expect=%2A%20sheet%20keys%20on%20that%20tag%20plus%20the%20phone-form%20flag%3A%20pure%20attribute%20selectors%2C`、`composer-menu.css.ts:25-41`、`trajectory-details.css.ts:11#expect=html%5Bdata-dsh-mobile-form%5D%20%5Bdata-trajectory-scroll%5D%20%2B%20aside%5Baria-label%5D%20%7B`、`reference-menu.ts:162#expect=if%20(document.documentElement.hasAttribute('data-dsh-mobile-form'))%20return%20true`、`back-stack.ts:43#expect=const%20MOBILE_FORM_ATTR`，以及引擎树补丁 `reference-drill-F6` 的 `document.documentElement.hasAttribute("data-dsh-mobile-form")`（`scripts/patches/apply-patches.mjs:1087#expect=!%2Fentry%5C.id%20%3D%3D%20null%20%5C%7C%5C%7C%20entry%5C.id%20%3D%3D%3D%20id%2F.test(s)%2C`）与设备侧 `scripts/verify-webview-015.mjs:11`。
  - 0.2.2 竖屏左侧栏：`SidebarToggle.tsx` 把左栏入口留在与右栏同一顶栏，挂载时标记 frame，卸载时收回。 `mobile-form.css.ts` 仅在有此标记时隐藏上游浮动入口；没有会话顶栏时保留备用入口，并让它使用同一份系统顶部边距。
  - `[data-dsh-frame]` ← `form-marker.ts:221#expect=frame%3F.setAttribute(FRAME_TAG%2C%20'')`（由 `[data-rightbar-col]` 反查）；消费者：`mobile-form.css.ts`、`MobileChrome.tsx:35`、`back-stack.ts:524#expect=requestBack%28source%3A%20NavigationBackSource%29`、`host-web-compat` 看门狗 `rendered()`（`dsh-host-web-compat/lib/index.js:303#expect=%2F%2F%20%E5%88%AB%E6%8A%8A%E4%B8%A4%E4%BB%B6%E4%BA%8B%E6%B7%B7%E6%88%90%E4%B8%80%E6%9D%A1%E5%BD%92%E5%9B%A0%EF%BC%9A%E8%A1%A5%E5%AE%83%E6%98%AF%E5%9B%A0%E4%B8%BA%E5%90%8C%E4%B8%80%E6%AC%A1%E5%AE%A1%E8%AE%A1%E5%8F%91%E7%8E%B0%E5%AE%83%E8%90%BD%E5%9C%A8%E4%BA%A7%E5%93%81%E5%A3%B0%E6%98%8E%E7%9A%84%E6%94%AF%E6%8C%81%E8%8C%83%E5%9B%B4%E9%87%8C%E3%80%82`）。
  - `html[data-dsh-modal-open]` / `[data-dsh-settings-dialog]` ← `form-marker.ts:197#expect=document.documentElement.toggleAttribute('data-dsh-modal-open'%2C%20dialogs.length%20%3E%200%20%7C%7C%20settings%20!%3D%3D%20null)` / `form-marker.ts:186#expect=settings%3F.setAttribute(SETTINGS_TAG%2C%20'')`；消费者：`mobile-form.css.ts:132#expect=html%5Bdata-dsh-settings-open%5D%20%5Bdata-dsh-frame%5D%20%3E%20%5Bclass*=%27sidebarCol%27%5D%20%7B`（settings 在场时抽屉不位移）、`mobile-settings.css.ts:16#expect=%2A%20sheet%20keys%20on%20that%20tag%20plus%20the%20phone-form%20flag%3A%20pure%20attribute%20selectors%2C`、`settings-document.ts:98#expect=if%20(button.closest('%5Bdata-dsh-settings-dialog%5D')%20%3D%3D%3D%20`。
  - `[data-dsh-mobile-topbar]` ← `MobileChrome.tsx:85`；消费者：`composer-popup-guard.ts:332#expect=const%20topbarBottom%20%3D%20topbar%3F.getBoundingClientRect%28%29.bottom%20%3F%3F%200`（取 topbarBottom 算高度钳制）。`data-dsh-mobile-mask`（`MobileChrome.tsx:82`）两仓全量 grep 无消费者，仅发布。
  - 弹出面板几何：`composer-popup-guard.ts:362#expect=element.style.setProperty%28%27--dsh-mobile-popup-max-width%27%2C%20widthCap%29` 写 `--dsh-mobile-popup-max-width`、`--dsh-mobile-popup-shift`、`--dsh-mobile-menu-max-height` 与 `[data-dsh-popup]`；消费者 `composer-menu.css.ts:25-54`。
  - Composer suggestions use the listbox as the scroll viewport and preserve section and source heading heights. On phones, the surface follows the measured composer width within the viewport clearance. On Android tablets, `data-dsh-tablet-trigger-menu` applies the live viewport height cap to the outer surface as the keyboard opens and closes.
  - 引用菜单多选：`data-dsh-ref-check/-on/-key/-bar/-bar-count/-add` ← ``reference-menu.ts:44-98#expect=const%20ADD_ATTR%20%3D%20'data-dsh-ref-add'``；消费者 `REFERENCE_BAR_CSS`（同文件 `:64`）+ 内联 `style.setProperty(..., 'important')`。
   - 加号底部 sheet：`data-dsh-composer-sheet-backdrop/-panel/-tiles/-tile/-rows/-row/-status` ← `composer-sheet.ts`（`BACKDROP_ATTR` 等常量，`:63#expect=const%20BACKDROP_ATTR`）；消费者 `COMPOSER_SHEET_CSS`（回执位样式主体现在写在 `buildStatus`，CSS 只补了 `:empty` 不占位一条）。竖屏另有 `data-dsh-composer-sheet-form/-handle/-phase/-peek/-max/-settling/-dragging`（`:108#expect=const%20HANDLE_ATTR`、`:110#expect=const%20PHASE_ATTR`）。**拍照瓦片不走 file input**（issue #1288 第 4 条）：有会话时它调用 `capturePhoto({action,targetSessionId} 的 JSON 字符串)`，无会话时保留 `capturePhoto('capture')`；壳在受理时固定原目标并返回 requestId，页面只处理同一请求的回执（`photoBridge`），回执经注入层既有对象 `window.__dshBridge.onPhotoCaptured` 回来；成功只关闭发起拍照的面板，失败或取消由 `-status` 显示；照片/本地文件两块仍走 `input[type=file][multiple]`（`FILE_INPUT_SELECTOR`），且**不再**给它设 `capture` —— WebView 里该属性不被实现，旧实现因此静默拉起图库。上游唯一判据是 `[data-composer-card] button[aria-haspopup="listbox"]`（`ADD_BUTTON_SELECTOR`，`:30#expect=ADD_BUTTON_SELECTOR%20%3D%20`）——ui-conversation 里只有加号带这个属性（模型/权限是 `aria-haspopup="menu"`）。返回栈侧：`back-stack.ts:79#expect=const%20COMPOSER_SHEET_SELECTOR` 的 `COMPOSER_SHEET_SELECTOR` 认同一属性，作为 `composer-sheet` 层（`back-stack.ts:728#expect=private%20detectComposerSheet`）。
  - 文件卡片菜单的「下载」：fileActions.save → attachment-download.ts → AttachmentDownloads.kt，按原始字节写共享 Download，与会话 ZIP 导出分离。
  - 交付文件卡片胶囊：`data-dsh-file-capsule/-external/-share/-separator` 与 `data-dsh-file-capsule-share-only` ← `file-card-actions.ts`（左段固定为「用其他应用打开」，不再有 `DEFAULT_OPEN_MODE` 常量——#991 删掉：卡片的单击属于上游只读包 `ChangedFiles`，本模块改不动它，常量只能反向左段反而会让外部打开凭空消失）；消费者 `FILE_CARD_CAPSULE_CSS`（独立的 44×44 按钮、17px 图标）。外跳箭头只打开文件（ACTION_VIEW + data），三点分享只分享文件（ACTION_SEND + EXTRA_STREAM）；都用该文件的 content URI，不传设备路径文本或父目录。路径取自上游 `ChangedFiles` 写在 `aria-describedby` 指向的 hidden span 里的绝对路径，不按样式类定位；桥缺席时暂不显示外部打开，晚注入后恢复。打开或分享失败时在当前卡片显示原因，其他格式和后续重试不受影响。桥协议：`androidBridge.openFileExternal(path, mime)` / `androidBridge.shareFile(path, mime)`——两方法由壳侧另一个会话实现，**本插件暂不扩 `AndroidShellBridge`**（先声明会留下 tsOnly 悬空面，check-bridge-symmetry 判红），改在 `file-card-actions.ts` 的 `FileCardBridge` 里声明本插件消费的那一片，按方法名从 `window.androidBridge` 读取；MIME 未知传空串由壳侧嗅探。
  - `html[data-dsh-session-id]` ← `session-marker.ts:92#expect=else%20root.setAttribute`；消费者：`browser-auto-place.ts:85`（`domCurrentSessionId`）、`dsh-host-web-compat/lib/index.js:781#expect=function%20show(report)%7B`（随 open-path 请求带 sessionId）；拍照来件也读取它。0.2.2 由会话目录的 mainView 保留标记识别主对话。
  - `html[data-dsh-incoming-draft-consumer]` / `-poll` ← `dsh-client-ui-responsive/src/client/index.ts:1129#expect=document.documentElement.setAttribute('data-dsh-incoming-draft-consumer'%2C%20'active')` / `incoming-draft.ts:184#expect=private%20readonly%20hydrating%20%3D%20new%20Set%3Cstring%3E()`；消费者：测试 `dsh-client-ui-responsive/tests/incoming-draft.spec.ts:365#expect=refreshSessions%3A%20async%20%28%29%20%3D%3E%20%7B%7D%2C%20createSession%3A%20create%2C%20openSession%3A%20open%2C`（页面侧标记，壳侧不读）。旧 vdisplay 插件的同名标记已随插件删除。
  - `data-dsh-trajectory-details` 属性 / `dsh-mobile-hide-session-log-dialog` class ← `trajectory-panels-observer.ts:59#expect=ledger.toggleAttribute(RAISED%2C%20shown)` / `session-log-dialog-observer.ts:98#expect=target.classList.add(SESSION_LOG_DIALOG_HIDE_CLASS)`；消费者 `trajectory-details.css.ts:4#expect=html%5Bdata-dsh-mobile-form%5D%20%5Bdata-dsh-trajectory-details%5D%20%7B` / `session-log-dialog.css.ts:92#expect=%5Brole%3D%22presentation%22%5D.%24%7BSESSION_LOG_DIALOG_HIDE_CLASS%7D%2C`。
  - 快照管理（#288）：`plugins/dsh-android-file-open/src/index.ts:413#expect=interface%20IncomingItem%20%7B` 安装样式、`:144` attach `SnapshotPanelsObserver`；`snapshot-panels-observer.ts:47` 的 `snapshotOwners` 按 `conversation.header` / `conversation.session.header` / `conversation.session.header.actions` 真实包装链认领。`:111` 同步 header/titleRow 两组租约，`:145` 在最后持有者释放时移除自有 class；`snapshot-panels.css.ts:15` 用包装链抬 header，`:19` 仅解除承载面板的 titleRow 包含约束。打开 → MutationObserver 认领 → 两组 class → 面板 fixed 以视口定位；关闭/移除/插槽重分类 → 释放 → 上游 query container 恢复。覆盖账本已显式登记两源文件；真因与反证见 `docs/AGENTS/gotchas.md` 坑 239。
  - MainActivity 只向主 WebView 发送键盘目标和必要的结束校正。composer-insets.css.ts 按剩余遮挡直接确定外框高度，缺少目标时读取实际遮挡。聊天内容和输入卡不随动画帧平移。弹层按当前与目标遮挡量中较大者限制高度。
  - 插件内服务面：`ctx.layout.toggleSidebar`（`plugins/dsh-android-file-open/src/index.ts:592#expect=origin%3A%20normalizeOrigin(origin)%2C`、`back-stack.ts:365#expect=function%20closeMenu(menu%3A%20Element%2C%20owner%3F%3A%20HTMLElement)%3A%20boolean%20%7B`）、`ctx.sidebarRight.openTabIn`（`browser-auto-place.ts:239`）、`ctx.sessions.refresh/open/scope` 与 `ctx.conversation.addFiles`（`plugins/dsh-android-file-open/src/index.ts:741#expect=writeQueueFile%28item.file%2C%20JSON.stringify%28updated%2C%20null%2C%202%29%29`）。
  - 端点面：本块自建 `/api/android/dir-pick/*`、`/api/android/open-path`（token 门 `x-dsh-pick-token`，`dsh-host-web-compat/lib/index.js:1183#expect=%2F%2F%20%E4%B8%8A%E6%B8%B8%20ui-tool%20ToolRow.tsx%3A217-225%20%E7%BB%99%E5%90%8C%E4%B8%80%E4%B8%AA%20button.fileLink%20%E6%8C%82%E4%BA%86%E8%87%AA%E5%B7%B1%E7%9A%84%20onClick%3D%7BopenFile%7D%EF%BC%8C`）；页面另有消费 `/api/android/file-incoming*`（`plugins/dsh-android-file-open/src/index.ts:856#expect=return%20lease`）与 `/api/android/runtime-cache/*`（`plugins/dsh-android-linux-env/src/index.ts:545#expect=ctx.effect%28%28%29%20%3D%3E%20wsvc.register%28%7B`）。
  - **与壳侧桥（K04）的调用点清单**（`androidBridge` 方法 → 页面调用点）：
    - `getSystemDark` → `dsh-host-web-compat/lib/index.js:556#expect=%7Dcatch(e)%7Br.declaredInjectEntries%3D'unavailable'%7D`、`theme-bridge.ts:81`
    - `pickDirectory` → `dsh-host-web-compat/lib/index.js:682#expect=var%20ids%3DfailedIds()%3B`；`getPickToken` → `dsh-host-web-compat/lib/index.js:652#expect=if(bootPagePresent())return%3B%20%2F%2F%20%E5%90%AF%E5%8A%A8%E9%A1%B5%E4%BB%8D%E5%9C%A8%E5%9C%BA%20%E2%87%92%20%E5%B0%9A%E6%9C%AA%E7%9C%9F%E6%AD%A3%E5%B0%B1%E7%BB%AA%EF%BC%88%E5%81%A5%E5%BA%B7`
    - `openPathChooser` → `dsh-host-web-compat/lib/index.js:663#expect=%2F%2F%20%E5%8F%AA%E5%86%99%20id%20%E7%9A%84%E9%82%A3%E4%B8%80%E6%9D%A1%E5%8F%96%E5%88%B0%E6%9C%80%E5%90%8E%E4%B8%80%E9%A1%B9%E4%B9%9F%E6%97%A0%E5%AE%B3%EF%BC%88%E4%BB%8D%E6%98%AF%E5%8F%AF%E4%BB%A5%E7%85%A7%E7%9D%80%E6%8E%92%E6%9F%A5%E7%9A%84%E5%8E%9F%E6%96%87%EF%BC%89%E3%80%82%E6%8A%98%E5%8F%A0%E4%B8%8E%20200%20%E5%AD%97%E7%AC%A6%E6%88%AA%E6%96%AD%E7%94%B1%E8%B0%83`、`open-path.ts:33`、`settings-document.ts:77#expect=if%20(!openPathChooser(target.path%2C%20'view').ok)%20return%20`；`openNativePath` 回退 → `dsh-host-web-compat/lib/index.js:668#expect=var%20items%3Droot.querySelectorAll('%5Bclass*%3DfailedItem%5D')%3B`
    - `settingsPath` / `exportSettingsDocument` → `settings-document.ts:58#expect=const%20exported%20%3D%20bridge.exportSettingsDocument()`、`settings-document.ts:30#expect=function%20settingsPath()%3A%20string%20%7B`（页面类型面未声明，已在 `scripts/bridge-symmetry-baseline.json` 登记）
    - `getImmersiveMode` / `setImmersiveMode` 控制状态栏显隐，`getFullScreenDisplay` / `setFullScreenDisplay` 独立控制挖孔避让。通用设置读写壳偏好，主界面和控制台根据当前旋转方向重新计算安全区。
    - `getDevLogEnabled` / `setDevLogEnabled` → `DevSection.tsx:70#expect=return%20window.androidBridge%3F.getDevLogEnabled%3F.%28%29%20%3F%3F%20false`、`DevSection.tsx:215#expect=window.androidBridge%3F.setDevLogEnabled%3F.%28enabled%29`；`getOverlayEnabled` / `setOverlayEnabled` → `notify-settings.tsx:362#expect=return%20window.androidBridge%3F.getOverlayEnabled%3F.%28%29%20%3F%3F%20false`、`notify-settings.tsx:394#expect=const%20started%20%3D%20window.androidBridge%3F.setOverlayEnabled%3F.%28enabled%29%20%3F%3F%20false`；`getOverlayEntryStyle` / `setOverlayEntryStyle` → `notify-settings.tsx:375#expect=const%20stored%20%3D%20bridge.getOverlayEntryStyle%28%29`、`notify-settings.tsx:418#expect=bridge.setOverlayEntryStyle%28requested%29`
    - `hasAllFilesAccess` → `DevSection.tsx:80#expect=return%20window.androidBridge%3F.hasAllFilesAccess%3F.%28%29%20%3F%3F%20false`；`exportConfig` / `importConfig` → `DevSection.tsx:229#expect=const%20raw%20%3D%20window.androidBridge%3F.exportConfig%3F.%28%29`、`DevSection.tsx:241#expect=const%20raw%20%3D%20window.androidBridge%3F.importConfig%3F.%28%29`
    - `restartEngine` / `shutdownToGuide` / `reloadWebUI` / `openConsole` → `DevSection.tsx:166#expect=started%20%3D%20window.androidBridge%3F.restartEngine%3F.%28%29%20%3D%3D%3D%20true`、`DevSection.tsx:181#expect=window.androidBridge%3F.shutdownToGuide%3F.%28%29`、`DevSection.tsx:194#expect=window.androidBridge.reloadWebUI%28%29`、`DevSection.tsx:207#expect=window.androidBridge.openConsole%28%29`
    - `getScreenScope` / `setScreenScope` → `phone-control.tsx#readScope@a213c8ec`
    - `vdisplayStatus` → `phone-control.tsx#readVdisplay@dbb4f056`；`getVdisplayScale` / `setVdisplayScale` → `phone-control.tsx#readScale@092e7617`
    - `a11yStatus` / `openA11ySettings` / `unlockRestrictedSettings` → `phone-control.tsx:804#expect=const%20raw%20%3D%20window.androidBridge%3F.a11yStatus%3F.()`
    - `forceDestroyVdisplay` → `phone-control.tsx:1311#expect=const%20raw%20%3D%20window.androidBridge%3F.forceDestroyVdisplay%3F.()`；`getNotifySetting` / `setNotifySetting` → `notify-settings.tsx:146#expect=return%20window.androidBridge%3F.getNotifySetting%3F.%28%27%27%29`, `notify-settings.tsx:170#expect=reply%20%3D%20parseSnapshot%28window.androidBridge%3F.setNotifySetting%3F.%28key%2C%20value%29%29`
    - `shizukuStatus` / `openShizukuManager` / `openExternalLink` → `phone-control.tsx#readShizuku@4ac9abaf`（外链 key 只有 `shizuku-download` / `shizuku-tutorial`，URL 表在壳侧 `ExternalLinks.kt`）
    - `incomingWorkspacePath` → `incoming-draft.ts:378#expect=const%20cwd%20%3D%20window.androidBridge%3F.incomingWorkspacePath%3F.%28%29%20%3F%3F%20%27%27`；`browserHostStatus` → `browser-auto-place.ts:45,109`（旧 vdisplay 插件的 `:380` swipe 参数校验已随插件删除）
    - `browserHostBounds` → `native-browser-presentation.ts:62#expect=readonly%20clipsX%3A%20boolean`；`browserHostViewport` → `native-browser-adapter.ts:220#expect=%3A%20window.androidBridge%3F.browserHostViewport%3F.(payload)`；`browserHostIdentity` → `native-browser-adapter.ts:219#expect=const%20raw%20%3D%20kind%20%3D%3D%3D%20'identity'%20%3F%20window.androidBridge%3F.browserHostIdentity%3F.(payload)`；`browserHostShow`/`browserHostHide`/`browserHostReload` 随 0.14.3 上游浏览器面板并入注入层后不再单独跨桥（可见性改由 `browserHostBounds.visible` 单通道下推）
    - 本块无页面调用点（归壳侧/文件面板/浏览器插件）：`version`、`checkEngine`、`keepScreenOn`、`showNotification`、`copyText`、`requestAllFilesAccess`、`vdisplayCreate`、`vdisplayDestroy`、`vdisplayBounds`、`vdisplaySelect`、`browserHostClose`
  - **非 androidBridge 的页壳契约**：`window.dshBackBridge.setAvailable` ← `back-stack.ts:765#expect=const%20available%20%3D%20kinds.length%20%3E%200`（消费方 `MainActivity.kt:2163#expect=webView.addJavascriptInterface(BackGateBridge(backGateState),%20%22dshBackBridge%22)` 注入、`BackGate.kt:94#expect=class%20BackGateBridge`）；`window.__dshBack` / `__dshBackDepth` 被 `BackGate.kt:18#expect=const%20val%20DISPATCH_SCRIPT%3A` 和 `BackGate.kt:26#expect=const%20val%20READ_DEPTH_SCRIPT%3A` 求值；`window.__dshExportResult` ← `plugins/dsh-android-vdisplay/src/index.ts`（已随 #1730 删除；历史坐标），生产方 `MainActivity.kt:2631#expect=%22window.__dshExportResult%20%26%26%20window.__dshExportResult(%22%20%2B%20payload%20%2B%20%22)%22,%20null,`、`DownloadSaver.kt:61`；`window.__dshThemeBridge.setDark` ← `theme-bridge.ts:68#expect=globalObj.__dshThemeBridge%20%3D%20%7B` 与 `dsh-host-web-compat/lib/index.js:633#expect=if(!page%7C%7Ctypeof%20page.querySelectorAll!%3D%3D'function`，生产方 `MainActivity.kt:2353#expect=%22window.__dshThemeBridge%20%26%26%20window.__dshThemeBridge.setDark(%22%20%2B%20dark%20%2B%20%22)%22,%20null,`、`MainActivity.kt:2360#expect=%22window.__dshThemeBridge%20%26%26%20window.__dshThemeBridge.setDark(%22%20%2B%20dark%20%2B%20%22)%22,%20null,`；`window.__dshBridge.onDirectoryPicked/onPermissionRequired` ← `dsh-host-web-compat/lib/index.js:650#expect=if(window.__dshBootReadyPublished)return%3B`，生产方 `ConfigTransfer.kt:283#expect=%22window.__dshBridge%3F.onDirectoryPicked%3F.(%22%20%2B%20jsString(callback)%20%2B%20%22%2C%20%22%20%2B%20(value%3F.let(%3A%3AjsString)%20%3F%3A%20%22null%22)%20%2B%20%22)%22%2C`、`ConfigTransfer.kt:108#expect=activity.webView.evaluateJavascript(%22window.__dshBridge%3F.onPermissionRequired%3F.()%22%2C%20null)`；`window.__dshOpenPath` ← `dsh-host-web-compat/lib/index.js:661#expect=%2F%2F%20%E5%A4%B1%E8%B4%A5%E5%8E%9F%E6%96%87%EF%BC%88%E5%A5%91%E7%BA%A6%20%C2%A71%20%E7%AC%AC%204%20%E6%9D%A1%20detail.reason%20%E7%9A%84%E5%8F%96%E5%80%BC%E9%9D%A2%EF%BC%89%E3%80%82%E4%B8%8A%E6%B8%B8%20BootPage.render()%20%E7%9A%84%E6%8A%95%E5%BD%B1%E9%A1%BA%E5%BA%8F%E6%98%AF`；看门狗/就绪行经 `console.error` 的 `[dsh-boot-stall]` / `[dsh-boot-ready]` 前缀（`dsh-host-web-compat/lib/index.js:554#expect=r.declaredInjectEntries%3Ddecl%3B%20%2F%2F%20%5B%5D%20%3D%20%E5%9B%BE%E9%87%8C%E7%A1%AE%E5%AE%9E%E6%B2%A1%E6%9C%89%E5%A3%B0%E6%98%8E%20inject%20%E7%9A%84%E6%9D%A1%E7%9B%AE%EF%BC%88%E7%9C%9F%E5%80%BC%EF%BC%89`）被 `LogCollector.kt:748#expect=return%20%22snapshot%3D%22%20%2B%20snap%20%2B%20%22%2CsnapshotEmbedded%3D%22%20%2B%20embedded%20` 与 `EngineStartFlow.kt:214#expect=*%20%E2%91%A1%20%E5%8F%AA%E5%9C%A8**%E9%A6%96%E6%AC%A1**%E5%88%A4%E5%87%BA%E7%99%BD%E5%B1%8F%E6%97%B6%E5%8A%A8%E4%BD%9C%E4%B8%80%E6%AC%A1%EF%BC%88%E7%B2%98%E6%BB%9E%E6%80%81%E4%B8%8D%E9%87%8D%E5%A4%8D%E5%8A%A8%E4%BD%9C%EF%BC%8C%E5%90%A6%E5%88%99%E6%AF%8F%2010%20%E7%A7%92%E9%87%8D%E5%BB%BA%E4%B8%80%E6%AC%A1%E9%A1%B5%E9%9D%A2%EF%BC%89%EF%BC%9B` 消费。客户端插件失败的第三条契约行 `[dsh-boot-failed]` 同族（同走 console.error）：页面侧常量 `dsh-host-web-compat/lib/index.js:304#expect=%2F%2F%20%E5%9C%A8%E5%94%AE%E5%BF%AB%E7%85%A7%EF%BC%880.2.1-rc.2%20%E6%A0%91%EF%BC%8C93%20%E4%B8%AA%20client.js%EF%BC%89%E9%80%90%E6%96%87%E4%BB%B6%E5%AE%9E%E6%B5%8B%EF%BC%9AfindLast`、发布 `dsh-host-web-compat/lib/index.js:612#expect=%2F%2F%20%E5%8F%AA%E8%AE%A4%E3%80%8Cboot%20%E9%A1%B5%20%2B%20failedItem%E3%80%8D%E8%BF%99%E4%B8%80%E5%AF%B9%20DOM%20%E4%BA%8B%E5%AE%9E%EF%BC%8C%E4%B8%8D%E8%AE%A4%E4%BB%BB%E4%BD%95%E6%96%87%E6%A1%88%EF%BC%88%E6%96%87%E6%A1%88%E4%BC%9A%E9%9A%8F%E4%B8%8A%E6%B8%B8`（失败判据 `dsh-host-web-compat/lib/index.js:547#expect=for(var%20i%3D0%3Bi%3Cb.entries.length%3Bi%2B%2B)%7B`）；壳侧消费链 `LogCollector.kt:767#expect=%2F**%20%E8%AF%BB%E4%B8%80%E4%B8%AA%E5%B0%8F%E6%96%87%E6%9C%AC%E6%96%87%E4%BB%B6%E5%B9%B6%20trim%EF%BC%9B%E4%B8%8D%E5%AD%98%E5%9C%A8%2F%E8%AF%BB%E5%A4%B1%E8%B4%A5%E8%BF%94%E5%9B%9E%20null%EF%BC%88%E6%8C%87%E7%BA%B9%E9%9D%A2%E5%BF%85%E9%A1%BB%20fail-soft%EF%BC%8C%E7%BB%9D%E4%B8%8D%E6%8A%9B%EF%BC%89%E3%80%82%20*%2F`（前缀常量）→ `LogCollector.kt:789#expect=*%2044%20%E6%AC%A1%20%60t_listen%3D-1%60%EF%BC%89%E9%87%8C%20engine.log%20%E6%98%AF%2050%20%E8%A1%8C%E3%80%816%20%E4%B8%AA%E4%B8%96%E4%BB%A3%E9%80%90%E5%AD%97%E8%8A%82%E7%9B%B8%E5%90%8C%EF%BC%8C%E9%A6%96%E8%A1%8C%E5%8D%B3%E6%98%AF**%E5%AE%9A%E6%80%A7`（第三分支）→ `MainActivity.kt:1925#expect=LogCollector.isClientPluginTreeFailureMessage(text)%20-%3E%20%7B` → `EngineStartFlow.kt:328#expect=if%20(probe%3F.optBoolean(%22running%22%2C%20false)%20!%3D%20true)%20%7B`（回滚编排 `EngineStartFlow.kt:358#expect=*%20%E4%BD%86**%E7%BD%AE%E4%BD%8D%E6%9C%AC%E8%BA%AB%E6%98%AF%E6%B0%B8%E4%B9%85%E7%9A%84**%E2%80%94%E2%80%94%E4%B8%80%E6%97%A6%E9%A1%B5%E9%9D%A2%E5%B0%B1%E7%BB%AA%EF%BC%8C%E6%9C%AC%20epoch%20%E4%B8%8D%E5%86%8D%E6%9C%89%20stall%20%E5%88%A4%E5%AE%9A%E3%80%82`）→ `UndoGate.kt:258#expect=*%20%E8%B0%83%E7%94%A8%E6%96%B9%E5%B7%B2%E7%BB%8F%E6%8A%8A%E3%80%8C%E5%8F%AA%E8%8A%B1%E4%B8%80%E6%AC%A1%E9%A2%84%E7%AE%97%E3%80%8D%E8%8A%B1%E5%9C%A8%E8%87%AA%E5%B7%B1%E8%BA%AB%E4%B8%8A%EF%BC%88clientPluginTreeRecoverySpent%EF%BC%89%EF%BC%8C%E8%BF%99%E9%87%8C%E5%8F%AA%E5%9B%9E%E7%AD%94` / `PluginMounts.kt:259#expect=var%20entryIndent%20%3D%200`、`PluginMounts.kt:470#expect=*%20%E5%90%91%E4%B8%8B%E5%88%B0%E4%B8%8B%E4%B8%80%E4%B8%AA%E9%A1%B6%E5%B1%82%E6%9D%A1%E7%9B%AE%E4%B9%8B%E5%89%8D%E3%80%82%E5%9D%97%E5%86%85%E8%87%AA%E5%B8%A6%E6%B3%A8%E9%87%8A%EF%BC%88%E7%BC%A9%E8%BF%9B%E8%A1%8C%EF%BC%89%E9%9A%8F%E4%B9%8B%E5%88%A0%E9%99%A4%EF%BC%9B%E5%9D%97**%E4%B9%8B%E5%89%8D**%E7%9A%84%E8%AF%B4%E6%98%8E%E6%B3%A8%E9%87%8A%EF%BC%88%E5%88%97%200%20%E7%9A%84%20%60%23%60%EF%BC%89`；设备判据 `scripts/verify-client-plugin-fail-recovery.mjs:2#expect=%2F%2F%20verify-client-plugin-fail-recovery.mjs%20%E2%80%94%E2%80%94%20%E3%80%8C%E5%AE%A2%E6%88%B7%E7%AB%AF%E6%8F%92%E4%BB%B6%E8%A3%85%E9%85%8D%E5%A4%B1%E8%B4%A5%20%E2%86%92%20%E5%A3%B3%E4%BE%A7`。
- **关键坐标**：
  - `dsh-host-web-compat/lib/index.js:861#expect=setTimeout(tick%2C500)%3B` — `POLYFILL_SCRIPT_BODY` 逐段补分号 + 换行装配（坑 61 防线①）。
  - `dsh-host-web-compat/lib/index.js:958#expect=cur%3Dwindow.__ModuleLoader__%3B` — 装载期 `assertInjectionsParse` 四段脚本逐段 `new Function` 断言（防线②）。
  - `dsh-host-web-compat/lib/index.js:1164#expect=var%20path%3Del.getAttribute%26%26el.getAttribute('title')` 与 `:791` — 两次 `tapIndex`：前者带 `x-dsh-pick-token` 幂等哨兵，后者是独立哨兵的静态失败占位。
  - `dsh-client-ui-responsive/src/client/mobile/form-marker.ts:213#expect=document.documentElement.toggleAttribute('data-dsh-mobile-form'%2C%20matches%20%26%26%20form%20!%3D%3D%20'desktop-landscape')` — `html[data-dsh-mobile-form]` 与 `html[data-dsh-device-form]` 唯一发布点。
  - `dsh-client-ui-responsive/src/client/mobile/sidebar-gestures.ts` — `touchstart/move/end/cancel` 内容区仲裁唯一入口；左、右设置键分别为 `dsh.android.sidebarSwipe.left` 与 `.right`，缺省启用、`0` 关闭；保留 32 CSS px 系统边缘。短甩要求同向速度至少 0.5 px/ms 且横移 24px，慢拖要求至少 64px 且越过半宽或 120px。拖动期间按动画帧合并预览，暂缓横向溢出扫描；多指 start/move 会取消，touchend 仅在无剩余触点时结算；仅受 `data-dsh-mobile-form` 门控。
  - `dsh-client-ui-responsive/src/client/mobile/back-stack.ts#BackStackOptions@f86c2eb1` — `window.__dshBack` 入口（壳侧返回键唯一可达点）；`:767` 是上行 `setAvailable` 的唯一出口。
  - `dsh-client-ui-responsive/src/client/mobile/`native-browser-presentation.ts:62#expect=readonly%20clipsX%3A%20boolean`` — `browserHostBounds` 跨桥下推（原生覆盖层几何/可见性的唯一来源）。
  - `dsh-client-ui-responsive/src/client/enter-guard.ts:95#expect=if%20(this.pointer%20%3D%3D%3D%20null)%20return%20window.innerWidth` — 形态门的**兜底分支**：`matchMedia` 不可用时才直读 `window.innerWidth`（与标记不同源）。首选判据是 `(pointer: coarse)`（`:64#expect=const%20COARSE_POINTER_QUERY`），attach 时建立 MQL 并订阅 `change`。
  - `dsh-host-web-compat/lib/index.js:580#expect=ml.__dshCreateCalled%3Dfalse%3B` — `publishReady()` 判据 = `rendered() && !bootPagePresent()`；失败页满足旧 `rendered()`（`#root` 有子节点），故必须排除启动页仍在场（`dsh-host-web-compat/lib/index.js:458#expect=var%20root%3Ddocument.getElementById('root')%3B`）。
  - `dsh-host-web-compat/lib/index.js:560#expect=if(typeof%20document.querySelectorAll%3D%3D%3D'function')%7B` — `failedIds()`：容器内 `[class*=failedItem]` 的 textContent，按形状/长度过滤、去重、最多 8 项。
  - `dsh-shell-termux/src/index.ts:184` — `DSH_WRITE_MODE/DSH_WORKSPACE/DSH_SHARED_DIRS` 拒绝被 `request.env` 覆盖。
- **不变量**：
  1. 注入脚本必须「装配后可解析」：`POLYFILL_SCRIPT_BODY` 给每段补分号，`apply()` 装载期断言失败即抛，`scripts/smoke-injections.mjs` 为门禁③。违反 → 整个 `<script>` 被解析器拒绝，页面报 `Iterator is not defined` / `Promise.withResolvers is not a function`，表现为 Failed to load plugins（坑 61）。
  2. 手机形态只有 `html[data-dsh-mobile-form]` 一个锚点（767px 单一来源）。违反 → 弹出面板越界、设置页窄条、轨迹详情被顶栏遮（坑 59）；反面是宽视口注入手机专用 chrome。
  3. 任何 `tapIndex` 注入体的**求值后**文本不得含裸 `</head>` 或 `</script>`（第二次注入的 `replace` 会命中注释里的 `</head>`，把内容塞进 `<script>` 内部并渲染成满屏源码）。判据在 `dsh-host-web-compat/scripts/boot-watchdog.test.mjs:237#expect=%2F%2F%20%E5%88%A4%E6%8D%AE%E5%8F%96**%E6%B1%82%E5%80%BC%E5%90%8E**%E7%9A%84%E8%84%9A%E6%9C%AC%E4%BD%93%EF%BC%88%E6%BA%90%E7%A0%81%E5%88%87%E7%89%87%E6%B5%8B%E4%B8%8D%E5%87%BA%E6%A8%A1%E6%9D%BF%E4%B8%B2%E8%AF%AD%E4%B9%89%EF%BC%89%EF%BC%8C%E5%B9%B6%E5%9C%A8%20VM%20%E9%87%8C%E8%B7%91%E5%87%BA%E7%9C%9F%E5%AE%9E%E8%A1%8C%E4%B8%BA%EF%BC%9A`。
  4. `/api/android/dir-pick/*` 与 `/open-path` fail-closed：`DSH_PICK_TOKEN` 为空一律 403（`dsh-host-web-compat/lib/index.js:1183#expect=%2F%2F%20%E4%B8%8A%E6%B8%B8%20ui-tool%20ToolRow.tsx%3A217-225%20%E7%BB%99%E5%90%8C%E4%B8%80%E4%B8%AA%20button.fileLink%20%E6%8C%82%E4%BA%86%E8%87%AA%E5%B7%B1%E7%9A%84%20onClick%3D%7BopenFile%7D%EF%BC%8C`）；只有 `/storage/emulated/0/` 前缀且无 `..` 的路径被接受（`:726-730`）。
  5. 返回请求先读取当前层，层执行受阻时本次仍由 WebUI 消费（`back-stack.ts:524#expect=requestBack%28source%3A%20NavigationBackSource%29`）。
  6. 壳侧状态展示一律回读真源：组件不得在 `useState` 初值器直读桥（`use-shell-state.ts:29` 的单入口；`tests/shell-state-discipline.spec.ts` 守）。违反 → 从系统设置返回后显示旧值。
  7. **全屏遮罩必须有移除路径**：`#dsh-boot-diag` 这类全屏最高层级节点一经挂出，就要在页面就绪时自动撤离（判据与 `readyWatch` 同一个 `rendered()`），且「挂出前」的判定必须在最长 3 秒的 HEAD 请求**之后**复判一次（快照取早于 HEAD 会拿过期状态挂错面板）。违反 → 慢启动页面早已可用却被遮罩永久盖住，只能点「重新加载」退出（issue #1056；回归在 `dsh-host-web-compat/scripts/boot-watchdog.test.mjs`）。
  8. `publishReady()` 不得在启动页仍在场时发出：上游 boot 页与失败页都满足旧的「`#root` 有子节点」判据，故就绪判据必须叠加 `!bootPagePresent()`。违反 → 失败页被当成「已就绪」，壳侧 L-1 stall 诊断永不触发、`pageRecovery.pageReady()` 每拍清零 `loadErrorRetryUsed`（真因与设备证据见 `docs/AGENTS/gotchas.md` 坑 245）。
- **症状 → 排查**：
  - 白屏/停在 Loading plugins，且服务出的 HTML 里能看到垫片文本 → 装配后不可解析（坑 61）：跑 `node dsh-host-web-compat/scripts/smoke-injections.mjs`（逐段解析 + 页面标记）；看 `files/boot-diag.log`（`adb shell "run-as com.dsharnessmobile.shell cat files/boot-diag.log"`）里的 `dsh-boot-diag` 行与 `pageSideRuntime=`；logcat 过滤 `[dsh-boot-stall]` / `[dsh-boot-ready]`；grep `POLYFILL_SCRIPT_BODY`、`assertInjectionsParse`。
  - 页面已经能用，但整屏被「启动没有完成」盖住、只有「重新加载」可点 → 40s 诊断面板没被撤（issue #1056）：CDP 读 `document.getElementById('dsh-boot-diag')`（应为 null）、`document.getElementById('root').children.length`；grep `watchDiagPanel` / `dropDiagPanel` / `DIAG_RECHECK_MS`，以及 `run()` 里 HEAD 之后的 `if(!pendingBoot())return;` 复判。
  - 抽屉打不开、设置页只显示窄条、轨迹详情被遮 → 锚点没发布或没人消费（坑 59）：CDP 求值 `document.documentElement.hasAttribute('data-dsh-mobile-form')`、`document.querySelectorAll('[data-dsh-frame]').length`、`document.querySelector('[data-dsh-mobile-topbar]')`;再 grep 这五个锚点确认消费方样式在场。
  - 点工具行文件链接弹「无法打开该文件」或点击无反应 → 会话身份/端点：CDP 读 `document.documentElement.getAttribute('data-dsh-session-id')`；页面 console 的 `[dsh-open-path]` 警告与底部提示条；端点返回体里的 `error` 取值 `session-unknown` / `not-found-in-session` / `not-found`（`dsh-host-web-compat/lib/index.js:947#expect=sys.require%3Dfunction(spec)%7Bvar%20m%3Dr(spec)%3BonModule(m%2CString(spec))%3Breturn%20m%7D`）。
  - 目录选择器连弹多次或选完无反应 → poll 一次性投递与 token：`adb logcat` 看 SAF 与 `dsh-log`；grep `takePoll`（同一 requestId 只投一次）、`x-dsh-pick-token`；返回 `403 forbidden` 即 `DSH_PICK_TOKEN` 与页面 `getPickToken()` 不一致（`app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3556#expect=fun%20ensurePickToken()%3A%20String%20%7B`）。
  - 返回键直接退出应用或层数不降 → `adb logcat -d | grep dsh-back`（`BackGate.TAG`）；CDP 读 `window.__dshBackDepth` / `__dshBackKinds`；层判据 grep `RIGHT_FULLSCREEN_SELECTOR`（`data-sidebar-right-open` 是权威 open 信号）、`data-sidebar-right-expand`。附件来源菜单开着时应看到 `attachment-menu` 层（`back-stack.ts:64#expect=const%20RIGHT_FULLSCREEN_SELECTOR%20%3D`），`__dshBack()` 关菜单而非退应用。
- **可疑点**：
  - `dsh-host-web-compat/scripts/smoke-injections.mjs:56#expect=check('registers%20the%20polyfill%20%2B%20static-fallback%20%2B%20slot-guard%20%2B%20URL%20transforms'%2C%20transforms.length%20%3D%3D%3D%204` 与 `dsh-host-web-compat/lib/index.js:1708#expect=ctx.webServer.tapIndex((html)%20%3D%3E` 校验四个入口，分别负责兼容脚本与文件选择器、静态占位、槽位守卫和 URL 补位。
   - `dsh-client-ui-responsive/src/client/mobile/composer-sheet.ts:385#expect=*%20focusDraftEditor(editor)%20%E2%80%94%E2%80%94%20%E9%82%A3%E6%AD%A3%E6%98%AF%E5%94%A4%E8%B5%B7%E9%94%AE%E7%9B%98%E7%9A%84%E9%82%A3%E4%B8%80%E6%AD%A5%EF%BC%8C%E5%BF%85%E9%A1%BB%E6%95%B4%E4%B8%AA%E6%8B%A6%E6%8E%89%E3%80%82`（**0.14.10 已修，D2/D4 + D8 收敛**）：加号的点击在捕获阶段被 `stopImmediatePropagation` 拦下（上游 `onClick` 完全执行不到），改开底部 sheet。三个必须踩准的点：转发用 **mousedown**（上游 option 只在 onMouseDown 挂 onPick）；映射每次临时开菜单、用完立刻关（上游 pointerdown 自关 + 源节点脱离 DOM 会让转发静默失效）；开菜单的派发 click 会重入本类捕获监听，必须有重入闸防无限递归。sheet 登记为 `composer-sheet` 层（`back-stack.ts:728#expect=private%20detectComposerSheet`）。回归判据见 `dsh-client-ui-responsive/tests/composer-sheet.spec.ts:265#expect=it('%E2%91%A1%20%E7%82%B9%E5%87%BB%E8%A1%8C%E8%BD%AC%E5%8F%91%E5%88%B0%E5%8E%9F%20item`、`:323#expect=it('%E2%91%A2%20%E5%85%B3%E9%97%AD%E5%90%8E%20activeElement%20%E4%B8%8D%E6%98%AF%E8%BE%93%E5%85%A5%E6%A1%86`，以及 `dsh-client-ui-responsive/tests/back-stack.spec.ts:314#expect=it('counts%20the%20composer%20sheet%20as%20a%20layer`。本轮（#998 #1001 #1002 #999 #1009 #1010）修正：关上游菜单的 Escape 改派到**编辑器根元素**（`document.dispatchEvent` 的传播路径只有 `[document, window]`，到不了 Lexical 挂在 contenteditable 上的 keydown，菜单留在 DOM）；借用闸改为整段 try/finally 复位、`close()` 也复位（旧实现只在读到菜单后的 finally 里清，早退即永久 true，Escape 从此关不掉 sheet）；`waitForMenu` 的判据改为**选项**出现（上游先挂容器、下一帧才填 `[role=option]`，只等容器会在两帧之间 resolve，读到 0 项）；`open()` 的异步收尾按代次判定，sheet 关闭后不再 blur 用户此刻的焦点；`aria-modal` 补滚动约束（CSS `overscroll-behavior` + body overflow 快照/还原）。
  - `dsh-client-ui-responsive/src/client/mobile/`native-browser-presentation.ts:45#expect=const%20OCCLUSION_ATTRIBUTES``（已确认，COMPAT-REVIEW N-9 已登记；0.14.3 追版后 `publishBounds` 整体迁入本文件）：`publishBounds` 每次都做 `getBoundingClientRect` + `getComputedStyle` + 跨桥 `browserHostBounds`，无「上次元组」去重，而 `watchStageVisibility` 在 `[style,class,hidden,...]` 任意属性变化时按帧触发 → 流式输出期间可能每帧一次桥调用与原生 `setStageBounds`。
  - `dsh-client-ui-responsive/src/client/enter-guard.ts:118#expect=if%20(card.querySelector('%5Brole%3D%22listbox%22%5D')%20!%3D%3D%20null)%20return`（#1041 已修）：菜单判据从全文档 `[role=listbox]` 改为**当前 composer 卡片内**查询——页面其它位置残留的 listbox（关不掉的上游「+」菜单、设置页下拉）不再让守卫整体早退。同文件的形态门见 `:95#expect=if%20(this.pointer%20%3D%3D%3D%20null)%20return%20window.innerWidth`（`matchMedia` 不可用时的兜底分支）。
  - `dsh-client-ui-responsive/src/client/mobile/form-marker.ts:127#expect=this.observer.observe(document.documentElement%2C%20%7B%20childList%3A%20true%2C%20subtree%3A%20true%20%7D)`（未证实，潜伏项）：`syncModal` 只观察 `childList` 不观察 `attributes`，`data-dsh-modal-open` / `data-dsh-settings-dialog` 依赖「对话框条件挂载」这一上游实现细节。上游若改成属性切换同一节点，modal 标记会滞留或缺失 → 抽屉被顶到设置弹层之上/之下；`coord:docs/STATE-STALENESS-AUDIT-2026-09-12.md:681` 记为潜伏项。

```mermaid
flowchart TD
  T1["引擎返回 index.html"] --> T2["注入层两次 tapIndex 写文档 head"]
  T2 --> T3{"装载期逐段解析断言"}
  T3 -->|"失败"| F1["插件装载抛错 引擎起不来"]
  T3 -->|"通过"| T4["页面先跑 polyfill 看门狗 主题桥 picker"]
  T4 --> T5["ui-responsive apply 注入样式与标记"]
  T5 --> G1{"767px 手机形态"}
  G1 -->|"是"| G2["顶栏 抽屉 弹出面板几何钳制"]
  G1 -->|"否"| G3["桌面形态 只留桥与槽位"]
  T4 --> P1["picker 每 500ms 领目录请求"]
  P1 --> B1["调 pickDirectory 交 SAF"]
  B1 --> B2{"返回路径在存储根且无上级目录符"}
  B2 -->|"否"| F2["拒绝或按取消结算 客户端报错"]
  B2 -->|"是"| B3["回传 dir-pick result 解锁引擎侧选择"]
  T5 --> S1["发布 data-dsh-session-id"]
  S1 --> C1["点工具行文件链接"]
  C1 --> C2["POST open-path 带 sessionId"]
  C2 --> C3{"该会话 cwd 内文件存在"}
  C3 -->|"否"| F3["页面提示 无法打开该文件"]
  C3 -->|"是"| O1["__dshOpenPath 交系统选择器"]
  T5 --> K1["发布 __dshBack 并上行 setAvailable"]
  K1 --> K2{"返回键 且 有页面层"}
  K2 -->|"有"| K3["关最上层 锚点消失后降深度"]
  K2 -->|"无"| K4["交壳侧历史或 finish 应用"]
```

`dsh-host-web-compat/scripts/smoke-injections.mjs:56#expect=check('registers%20the%20polyfill%20%2B%20static-fallback%20%2B%20slot-guard%20%2B%20URL%20transforms'%2C%20transforms.length%20%3D%3D%3D%204` 与 `dsh-host-web-compat/lib/index.js:1708#expect=ctx.webServer.tapIndex((html)%20%3D%3E` 校验四个入口，分别负责兼容脚本与文件选择器、静态占位、槽位守卫和 URL 补位。

漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说 AndroidBridge 桥面「方法计数由 `check-bridge-symmetry.mjs` 从源码守」，但该清单及其余各表都未收录 0.14.1 新增的 `getNotifySetting` / `setNotifySetting`，源码 `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt@ba19799c,381` 已实现，页面 `dsh-client-ui-responsive/src/client/dev-section/notify-settings.tsx:146#expect=return%20window.androidBridge%3F.getNotifySetting%3F.%28%27%27%29`, `notify-settings.tsx:170#expect=reply%20%3D%20parseSnapshot%28window.androidBridge%3F.setNotifySetting%3F.%28key%2C%20value%29%29` 已在调用。

漂移：apk 仓 `dsh-shell-termux/README.md` 与协调仓同名副本不是逐字节镜像（6 行行尾 CRLF/LF 差异，正文逐字相同，无功能影响）。

#### P05 原生控制测试夹具（debug 专用）

- **一句话**：`NativeControlClickFixtureActivity` 是只存在于 debug 清单（`android:exported="false"`）的点击落点探针；它给 `NativeControlIpcDeviceTest` 提供一个可被真实无障碍手势命中的 Activity，让「点一次」与「重连只回放回执」两条判据落在真实 Android 输入事件上。
- **入口/触发**：只由 `NativeControlIpcDeviceTest.accessibilityClicksOnceAndReplaysOnlyTheReceipt` 经 `Instrumentation.startActivitySync` 启动（`Intent.FLAG_ACTIVITY_NEW_TASK`），且该用例要求显式传 `nativeTestCapture=yes`；生产代码、插件与 release 构建都没有引用点。
- **运行顺序**：`onCreate` 在主线程建一个居中的 `Button` 并把点击计数写进按钮文本 → 测试等 `hasWindowFocus()` 且按钮可见、有尺寸后读 `getLocationOnScreen` 取中心点 → 经 `NativeControlHost` 发 `execute(click)` → 断言首次 `executed=yes` 且按钮文本从 `Clicks: 0` 变 `Clicks: 1` → 在同一 APK 进程内重建私有 socket 后重放同一请求 → 断言 `replayed=true`、`executed=yes`，按钮文本仍为 `Clicks: 1` → finally 在主线程 `finish()`。
- **关键坐标**：
  - `app/src/androidTest/java/com/dsharnessmobile/shell/nativecontrol/NativeControlIpcDeviceTest.kt` — 真实无障碍点击 + 重连回放用例（`accessibilityClicksOnceAndReplaysOnlyTheReceipt`）：主线程外启动夹具，读按钮文本与屏幕矩形都经 `runOnMainSync`，断言按钮只加 1 次。该文件仍在主线程改动中，故此处只登记文件、不钉行号。
  - `app/src/debug/java/com/dsharnessmobile/shell/NativeControlClickFixtureActivity.kt` — 夹具在 `onCreate` 里建居中按钮与点击计数；同样属主线程改动面，只登记文件、不钉行号。
  - `app/src/debug/AndroidManifest.xml` — 夹具只在 debug 清单登记且 `android:exported="false"`；release 清单不得出现它。
- **不变量**：主线程负责一切 View 创建、读取与销毁（测试侧只用 `runOnMainSync` 触碰按钮，跨线程直读 View 会抛错）；夹具只做「可点 + 可读计数」，不承载任何控制逻辑；非导出保证只有同 UID 的仪器测试能拉起它；点击必须真的只发生一次——回放回执不得再触一次手势。
- **症状 → 排查**：按钮一直 `Clicks: 0` 而回执 `ok=true` → 先看点击坐标是否落在按钮矩形内（`getLocationOnScreen` 与 `bounds.centerX()`），再看 `nativeTestCapture=yes` 是否传入（未传时整例被 assume 跳过，属未验收而非通过）；重连后计数变 2 → 回放路径没走 Rust 的幂等回执，查 `NativeControlDispatcher` 的 prepare/replayed 分支。
- **可疑点**：无。夹具本身不选通道、不做授权，判据全在被它服务的仪器用例里。

### 构建、门禁与设备验收

Hash-bound build inputs (#597): `.gitattributes` preserves official patches, distributed SDK licenses, the verbatim browser stylesheet, captured fixtures, cross-language screen-scope fixtures and their registry/overlay identity manifests as exact bytes. `scripts/check-upstream-patch-bytes.test.mjs` verifies the registered patch and capture digests against actual files and Git checkout filtering with autocrlf enabled.

FileProvider XML path regression coverage: `scripts/check-manifest-hardening.test.mjs` invokes `scripts/check-manifest-hardening.mjs` against complete fixture trees. Attribute decoding precedes range classification; encoded broad roots must activate the same caller allowlist as literal roots.

#### B01 构建链与快照注入

- **0.14.3 历史登记**：官方639ed015/0.2.0-rc.2、pi-ai0.87.1；PTC A1 host/child及官方streaming020六provider在registry/runner，G2 requires streaming020、A1 requires L1。source reconcile展开additionalTargets、exact verifier后同步同包pnpm物理副本，最终source snapshot复用。普通snapshot post-apply已统一runner --check复核companion/exact verifier（streaming描述marker不当产物literal）；新runtime assets、组件lib/镜像与双ABI tester构建/hash仍待父任务，不填造测量。见 [补丁台账](<dsh-mobile-apk/docs/AGENTS/RUNTIME-PATCHES.md>)。
- 以下旧来源链锚点仅为历史流程；当前官方0.2源码pin/无旧Cordis回退以 [构建环境](<dsh-mobile-apk/docs/AGENTS/build-and-env.md>) 为准。本委派没跑任何脚本。


- **一句话**：把「一次打包命令」变成可发布的 APK：先在 WSL 内从基座建出注入前的运行时快照，再逐 ABI 注入插件与补丁、过完整门禁集、写快照指纹并 gradle 出包，任一 ABI 被拒即整链非 0。
- **入口/触发**：
  - 快照段：`node scripts/build-snapshot-013.mjs arm64 或 x86_64`（Windows 上自动重入 WSL；前置是 `.deploy-tmp/{arm64-base,x64-base}/base-usr.tar.xz`）。
  - 打包段：在本仓根执行 `pwsh -File scripts/build-apk-013.ps1`，本地环境要求见 `docs/AGENTS/build-and-env.md`。
  - 间接入口：发布链 `scripts/build-release.ps1@ecb43efd,60,147` 与 CI/云端 `dsh-mobile-apk/scripts/build-apk.mjs` 跑同一套门禁集（`scripts/check-release-gates.mjs:105#expect=const%20GATES%20%3D%20%5B` 断言接线；`:173#expect=%2F%2F%20%60A11Y_OPS%60%20%E5%90%8E%E7%AB%AF%E8%83%BD%E5%8A%9B%E6%B8%85%E5%8D%95%E7%9A%84%E9%99%88%E6%97%A7%E6%8B%B7%E8%B4%9D` 是两份 op 清单对等判据的起点）。
- **运行顺序**：
  - 第 1 段（快照构建，无注入）：Windows 宿主重入 WSL（`build-snapshot-013.mjs:42-53#expect=if%20(process.platform%20%3D%3D%3D%20'win32'%20%26%26%20process.env.DSH_NO_WSL_REEXEC%20!%3D%3D%20'1')%20%7B`，可用 `DSH_NO_WSL_REEXEC=1` 关闭）→ base and profile staging (`:106-199`) → engine overlay, patch checks and browser compatibility (`:200-461`) → `scripts/lib/termux-packages.mjs` 校验索引、按 BFS 求依赖闭包，最多并发下载四个包。所有镜像取不到某个包且有明确的 404 或 410 时，至多刷新一次完整索引并复核缓存（`build-snapshot-013.mjs:471#expect=const%20%7B%20indexText%2C%20verifiedDebs%2C%20status%3A%20dpkgStatus%2C%20available%3A%20dpkgAvailable%20%7D%20%3D%20await%20prepareTermuxRepository(%7B`） → 按 BFS 顺序提取整套已校验包（`:475-518`） → 从同一轮安装清单生成许可与 dpkg 元数据（`:520-549`） → 路径重写、包装脚本与运行时修正（`:551-1097`） → 精简与软链检查（`:1098-1389`） → 压缩、归档核验和指纹生成（`scripts/lib/snapshot-archive.mjs`）. Writes `.deploy-tmp/snapshot-013/<abi>/snapshot.tar.xz`.
  - 第 2 段（打包编排）：循环外先跑静态门禁（`scripts/build-apk-013.ps1:44#expect=%23%20%E6%B3%A8%E5%85%A5%E9%9B%86%E4%BA%A7%E7%89%A9%E9%87%8D%E5%BB%BA%EF%BC%880.14.2%20P1%20%E5%AE%9E%E9%94%A4%EF%BC%8Ctask-54%20F-1%EF%BC%89%EF%BC%9A%E6%9C%AC%E5%9C%B0%E9%93%BE%E6%AD%A4%E5%89%8D%2A%2A%E6%B2%A1%E6%9C%89%E4%BB%BB%E4%BD%95%E6%9E%84%E5%BB%BA%E6%AD%A5%2A%2A%EF%BC%8C%E7%9B%B4%E6%8E%A5%E8%AE%A9%20inject-all.py`-154，含补丁镜像 `:38`、契约 `:45`、状态登记/桥对称/SKIP 纪律 `:51-58`、中止语义自检 `:62`、指纹预检 `:69`、manifest/注释/有界读/路由鉴权/协议 V2/工具 schema/控制 op/插件单测/冷启动预算/构建器产出面/并发上限/Kotlin 单测数量）→ pi-ai 目录 diff（`:150-161`，信息性不拒）→ 读 build.gradle.kts 版本定 out 目录（`:164-165`）→ 逐 ABI（arm64、x86_64 顺序，`:182`）：overlay 抽验（`:193`）→ vendor 补丁门禁（`:211`）→ 注入段语法降级到暂存副本（`:229-264`，vendor 是入库跟踪文件，禁就地改写）→ 注入段 combo 增量预计算（`:270-276`）→ `inject-all.py` 单 pass 注入（`:283`）→ 挂载集（`:287`）、注入成员完整性（`:291`）、combo 覆盖（`:295`）、语法下限复扫（`:303`）、工具面预算（`:308`）、注入后鉴权（`:312`）、strip 后置（`:316`）→ 权限模式（`:326`）、第三方合规（`:338`）、许可资产入 assets（`:341-344`）、机密（`:350`）、elf（`:355`）、运行时补丁资产（`:365`）、A1 出厂值（`:370`）→ 清 assets 残留并写 snapshot.tar.xz + snapshot.sha256（`:377-381`）→ 指纹 `--require` 严格对账（`:384`）→ 出包交给共用终端段 `build-apk-engine.mjs assemble`（`:510#expect=(Join-Path%20$Root%20"scripts\build-apk-engine.mjs")%2C%20"assemble"`；变体由 `buildType` 单点派生、issue #1118 起缺省 `release`，本脚本**不再自己拼 `assembleDebug`**）→ 由该引擎按 `--artifact-name` 拷到 `out/v「版本」/dsh-mobile-apk-v「版本」「后缀」-「abi」.apk`（`:519` 起拼 `--suffix`，产物落点见「APK 终端组装共用段」）。
  - 第 3 段（可选归档）：`-ExportSnapshots` 导出注入后快照 + 写 .sha256，并用 `check-snapshot-asset.ps1` 比对 APK 内嵌快照逐字节一致（`:403-420`）→ 交发布链/上传面。
  - **APK 终端组装共用段**：本地 `build-apk-013.ps1`、云端 `build-apk.yml → build-apk.mjs`、发布 `build-release.ps1` 都把已准备好的 ABI 快照交给 `build-apk-engine.mjs assemble`；该引擎负责复制快照、写 SHA-256 指纹、严格跑 `check-snapshot-fingerprint.mjs --require`、Gradle `:app:assembleRelease`（issue #1118 起的发布变体；构建类型由 `assembleApk({ buildType })` 单点派生，缺省 `release`、可选 `debug`，同一参数同时决定 Gradle 任务、陈旧产物清理目录与取产物目录 `app/build/outputs/apk/<buildType>/app-<buildType>.apk`）、复制命名产物。开发迭代用的 `scripts/build-apk-dev-fast.mjs` 刻意留在 `:app:assembleDebug`，不走这条共用段。三条调用路径随后都对最终输出目录运行 `build-apk-engine.mjs verify`，由 `check-apk-signatures.mjs` 调 `apksigner verify --verbose` 并要求 v1/v2/v3 全为 true；云端 workflow 另有一次目录/单 APK 签名复核。（0.14.5：原先 `build-snapshot.yml` 那条独立快照构建工作流直接调用 Gradle、不属于这里描述的共享终端引擎链；**该 workflow 已删除**，现在只有下列三条路径属于终端组装面。）
  - 收口：任一 ABI 被门禁拒绝或零产出 → 打印汇总后 `exit 1`（`:427-428`），由 `check-build-chain-abort.mjs:53-89` 静态锁住记账纪律。
- **嵌套与线程**：主线程 = PowerShell 编排，逐 ABI 串行；每 ABI 一次 `gradlew --no-daemon`（`:388`，独立 JVM）。快照段在 Windows 上是父子进程：父进程 `spawnSync('wsl.exe', ['-e', 'bash', '-lc', command])`（`build-snapshot-013.mjs:47#expect=const%20child%20%3D%20spawnSync('wsl.exe'%2C%20%5B'-e'%2C%20'bash'%2C%20'-lc'%2C%20command%5D%2C%20%7B%20stdio%3A%20'inherit'%20%7D)`）只转发退出码，子进程在 WSL 的 ext4 stage 里跑完全链，压缩/解压线程数统一取 `scripts/lib/shell.mjs#resolveTar@9ff85e3d` 的 XZ_THREADS（默认 8，`DSH_CPU_THREADS` 可覆写）。Python 注入（inject-all.py）与 node 门禁都是子进程调用、各自单线程；调用深度最多 3 层（ps1 → node/python 工具；build-snapshot → apply-patches.mjs → 其内部再无 spawn）。
- **耦合**：
  - `scripts/plugin-dirs.json` 的 `dirs`/`externals` 是注入集唯一出处：本地打包和 `scripts/check-inject-completeness.mjs:57#expect=const%20manifest%20%3D%20JSON.parse(readFileSync(join(ROOT%2C%20'scripts'%2C%20'plugin-dirs.json')%2C%20'utf8'))` 都读它。门禁与注入器使用登记目录下 `package.json` 的 `name` 确定快照内包名。
  - `profile-web.cordis.patch.yml` 的 `name:` 行集合 ↔ 注入包 package.json 的 name：`scripts/check-patch-mounts.mjs:29#expect=const%20TOP_ITEM%20%3D%20%2F%5E-%28%3F%3A%5Cs%7C%24%29%2F` 双向差集（挂载 ⊇ 注入，且反向差集只允许 `@deepseek-ai/*` 在挂载侧）。
  - registry.json 的 `scope` 分区：`engine` 归快照段（`build-snapshot-013.mjs:302#expect=%2F%2F%20keepUnpublished%20%E6%96%AD%E8%A8%80%EF%BC%9A%E7%99%BB%E8%AE%B0%E8%A1%A8%E5%86%85%E5%8C%85%E5%BF%85%E9%A1%BB%E4%BB%8D%E5%9C%A8%E6%A0%91%E5%86%85%EF%BC%88%E9%98%B2%E6%9C%AA%E6%9D%A5%E8%AF%AF%E5%88%A0%EF%BC%89`,291），`vendor` 归打包段（build-apk-013.ps1:217#expect=%23%20%E3%80%8C%E6%A8%A1%E6%8B%9F%E5%99%A8%E4%BC%98%E5%85%88%E3%80%8D%E6%98%AF%E9%93%81%E5%BE%8B%202%EF%BC%88%E6%9C%AC%E5%9C%B0%E6%9E%84%E5%BB%BA%20%E2%86%92%20MuMu%20%E5%AE%9E%E6%B5%8B%EF%BC%89%EF%BC%8C%E4%B8%A4%E8%80%85%E7%BB%8F%E5%B8%B8%E5%B9%B6%E8%A1%8C%EF%BC%8C%E6%92%91%E6%BB%A1%E7%AD%89%E4%BA%8E%E8%87%AA%E5%B7%B1%E8%B8%A9%E8%87%AA%E5%B7%B1%E7%9A%84%E9%AA%8C%E6%94%B6%E7%8E%AF%E5%A2%83%E3%80%82`marker` 由 `build-snapshot-013.mjs:318#expect=const%20stageRoot%20%3D%20join(STAGE%2C%20'root')` 逐条复查，`requires` 由 `scripts/patches/apply-patches.mjs:3784#expect=%2B%20'%E2%80%94%E2%80%94registry%20%E5%85%B1%20'%20%2B%20regIds.length%20%2B%20'%20%E6%9D%A1%EF%BC%8C%E7%94%A8%20--list%20%E6%9F%A5%E7%9C%8B%E5%85%A8%E9%83%A8%20id')` 提前诊断。
  - 环境变量面：`DSH_INJECT_PRESET`（ps1:17 写入 → `scripts/inject-all.py:207#expect=preset%20%3D%20int(os.environ.get(%22DSH_INJECT_PRESET%22%2C%20%229%22))` 决定重压缩 preset，`-Fast`=1、发布档默认 9）、`SOURCE_DATE_EPOCH`（`scripts/lib/snapshot-archive.mjs:20#expect=process.env.SOURCE_DATE_EPOCH` 与 `scripts/inject-all.py:353#expect=now%20%3D%20int(os.environ.get(%22SOURCE_DATE_EPOCH%22` 共用的固定 mtime，保可复现）、`DSH_SNAPSHOT_STAGE`/`DSH_NO_WSL_REEXEC`/`DSH_PROFILE_PATCH_RELOAD`（:88/:31/:149）、`XZ_THREADS`/`DSH_CPU_THREADS`（scripts/lib/shell.mjs#resolveTar@9ff85e3d）。
  - 装配 profile 常量 `PROFILES=(web,headless)` 与负控 `headless-bad`（`scripts/inject-all.py:37#expect=PROFILES%20%3D%20(%22web%22%2C%20%22headless%22)`、`scripts/inject-all.py:40#expect=NEGATIVE_CONTROL_PROFILES%20%3D`）必须与 `scripts/check-inject-completeness.mjs:48#expect=const%20PROFILES%20%3D%20argOf('profiles'%2C%20'web%2Cheadless')` 的默认值一致；权威 patch 只覆盖前两者、负控显式跳过（`scripts/inject-all.py:322#expect=if%20prof%20in%20target_profiles%3A`）。
  - 路径契约：构建器写 `.deploy-tmp/snapshot-013/「abi」/snapshot.tar.xz`（第 8 步）＝ 打包链读同一路径（ps1:186），由 `check-snapshot-builder-output.mjs:138#expect=try%20%7B%20slim%20%3D%20JSON.parse(readFileSync(SLIM%2C%20%27utf8%27))%20%7D%20catch%20(e)%20%7B` 锁同源；打包段再把它写进 `app/src/main/assets/{snapshot.tar.xz,snapshot.sha256}`（ps1:379-381），壳侧按此指纹判「快照是否变化」。
  - 注入段与快照段的 combo 缓存键都以 sha256(client.js) 为准，所以降级必须发生在预计算之前（build-snapshot:359 顺序硬约束、ps1:268 注释同一约束）。
  - 门禁集是唯一声明处 `check-release-gates.mjs:105-276#expect=const%20GATES%20%3D%20%5B`（现数 27 项），本地链必须逐条出现其脚本名，聚合入口只由 build-release.ps1 与 CI 调用。
- **关键坐标**：
  - `scripts/build-apk-013.ps1:188#expect=Write-Host%20%22%3D%3D%20%E5%B7%A5%E5%85%B7%E5%90%8D%E6%89%BF%E8%AF%BA%E9%97%A8%E7%A6%81%20%3D%3D%22`（逐 ABI 主循环；-OnlyAbi/-Fast 只改循环范围）
  - `scripts/build-apk-013.ps1:427#expect=python%20(Join-Path%20%24Root%20%22scripts%5Cinject-all.py%22)%20%24snap%20(Join-Path%20%24work%20%22snap-final2.tar.xz%22)%20(Join-Path%20%24Root%20%22scripts%5Cprofile-web.cordis.patch.yml%22)%20--dsh-android%20%40pluginDirs%20%40externArgs%20--all-profiles%202%3E%261`（inject-all.py 单 pass 注入调用）
  - `scripts/build-apk-013.ps1:616#expect=(Join-Path%20%24Root%20%22scripts%5Cbuild-apk-engine.mjs%22)%2C%20%22assemble%22%2C`（`$engineArgs` 把出包交给共享终端引擎；ps1 自己不直接调 gradle，出包唯一一步是引擎里的 `:app:assembleRelease`）
  - `scripts/build-apk-engine.mjs:118#expect=export%20function%20assembleApk(options%2C%20runner%20%3D%20spawnApkStage)%20%7B` / `:144#expect=export%20function%20verifyApks(%7B%20directories%20%3D%20%5B%5D%2C%20files%20%3D%20%5B%5D%2C%20signatureGate`（共用 assemble 与签名验证入口；`assembleApk` 的 `buildType` 缺省 release、可选 debug，单点派生 Gradle 任务与产物目录）；调用测试锁住本地、云端、发布三路汇合：`scripts/build-apk-engine.test.mjs:51#expect=assert.deepEqual(args%2C%20%5B'%3Aapp%3AassembleRelease'`
  - `scripts/patches/data/session-client-time-zone.mjs:30#expect=export%20function%20patchSessionClientTimeZone(source)%20%7B` (Maps fixed WebView offsets to exact time zone names for session and subagent prompts.)
  - `scripts/patches/data/registry-scan-c4.mjs:10#expect=export%20function%20planClientRegistryScan(source)%20%7B`（同步 flush 的 Loader 临时索引与 manifest 复用；详细设备计时/预算见 RUNTIME-PATCHES §7.6；原文指向的「自动补给的异步 checkpoint」已随 dsh-model-capability 在 0.14.8 退役失效，仅存档）
  - `scripts/patches/data/client-index-loader-barrier.mjs:35#expect=export%20function%20planClientIndexLoaderBarrier(source)%20%7B` (G2 waits for the host Loader before rendering the index for the admitted peer. Static assets bypass the wait.)
  - `scripts/patches/data/undo-safe-transaction-snippet.mjs:1`（Safe Mode 事务代码模板；由 `apply-patches.mjs:738#expect=el('p'%2C%20'%7BclassName%3A%22dshm-summary%22%7D'%2C%20'k(o%2Ca)')%2C` 注入 vendor 快照代码）
  - `scripts/build-apk-013.ps1:739#expect=if%20(%24rejectedAbis.Count%20-gt%200)%20%7B%20Write-Host%20%22%E6%9C%89%20ABI%20%E8%A2%AB%E9%97%A8%E7%A6%81%E6%8B%92%E7%BB%9D%E2%80%94%E2%80%94%E4%B8%8D%E5%8F%91%E7%89%88%EF%BC%88exit%201%EF%BC%89%22%3B%20exit%201%20%7D`（被拒非空即 exit 1 的收口）
  - `scripts/`build-snapshot-013.mjs:41#expect=%2F%2F%20DSH_NO_WSL_REEXEC%3D1%20%E8%B7%B3%E8%BF%87%EF%BC%88%E8%B0%83%E8%AF%95%2F%E6%97%A0%20WSL%20%E7%8E%AF%E5%A2%83%E5%9B%9E%E9%80%80%E5%88%B0%E6%97%A7%E7%9A%84%20D%3A%20%E5%B7%A5%E4%BD%9C%E5%8C%BA%EF%BC%89%E3%80%82``（Windows 宿主重入 WSL 的判据）
  - `scripts/`build-snapshot-013.mjs:305#expect=if%20(!existsSync(join(overlayPkgDir(name)%2C%20'package.json')))%20%7B``（引擎树补丁 --apply --scope engine）
  - `scripts/build-snapshot-013.mjs:1401#expect=const%20sha%20%3D%20await%20writeSnapshotArchive` 调用 `scripts/lib/snapshot-archive.mjs:11#expect=function%20compress(stageRoot%2C%20part)`，把 GNU tar 的输出直接送给 xz。立即检查两个 `PIPESTATUS` 值，保留两段诊断。只有自检和独立的 A1 对账均通过时才计算流式摘要并换名。
  - 快照按目录名稳定排序。脚本清单刷新前，`scripts/lib/snapshot-slim.mjs` 依据 `slim.json` 的 `reviewedPackages` 核对暂存包摘要，内容漂移则保留整包。注入阶段用 `scripts/snapshot_archive.py` 顺序读写，保留扩展元数据，完整读完输入并封闭输出后换名。桌面裁剪由 `scripts/snapshot_desktop_payload.py` 同时核对路径与文件头。
  - `scripts/inject-all.py:370#expect=for%20(prof%2C%20pkg)%20in%20sorted(seen_rels)%3A`（补缺循环：包内新增文件补 push，坑 63 的主链修复点）
  - `scripts/patches/apply-patches.mjs:1932#expect=if%20((s.match(%2Fdsh-mobile%20link-%3Erename%20fallback%2Fg)%20%7C%7C%20%5B%5D).length%20!%3D%3D%202)%20throw%20new%20Error('spj-migration-link%20%E5%A4%8D%E6%A0%B8%E5%A4%B1%E8%B4%A5%E2%80%94%E2%80%94%E4%B8%8D%E5%86%99%E5%9B%9E')`（mode 推导：无 --apply 即 check）与 `:1572`（--scope 默认 vendor）
- **不变量**：
  - 注入集与 patch 挂载集双向一致，注入成员集合与源包逐项一致且 lib 内相对 import 可解析（`check-patch-mounts.mjs`、`scripts/check-inject-completeness.mjs:256#expect=check(profile%20%2B%20'%20%E6%88%90%E5%91%98%E9%9B%86%E5%90%88%E4%B8%80%E8%87%B4%3A%20'%20%2B%20meta.name`）——违反的症状是设备侧 `ERR_MODULE_NOT_FOUND`、引擎启动即死。
  - 归档里不得有指向旧 Termux 前缀的绝对软链（`scripts/lib/snapshot-archive.mjs:65#expect=if%20(links%20!%3D%3D%200)` 判 0），权限只能由 inject-all.py 重打包按内容归一（ELF/shebang=0700、数据=0600，`:210-214`）——WSL 9p 下 chmod 无效，所以「归档前 chmod」是无效步骤。
  - 产物 tar 与声明 sha256 逐字节一致（ps1:384 `--require`）；发布快照资产必须与 APK 内嵌快照同源（check-snapshot-asset.ps1:26），禁止手工从 `.deploy-tmp/snapshot-013/` 拷发布资产。
  - 本仓维护补丁登记、实现、夹具、注入和构建脚本；打包前验证登记与实现一致。
  - `-Fast` 与发布档的差异只有两处：`OnlyAbi` 缺省 x86_64（ps1:16）与 `DSH_INJECT_PRESET=1`（ps1:17）；门禁集不缩、产物体积更大、禁作发布资产。`-SkipInject` 是另一条 dev 档：跳过注入与文件模式门禁（只告警，ps1:326-335），直接打包 build-snapshot 原始产物。
- **症状 → 排查**：
  - 注册失败：执行 `node scripts/check-patch-registry.mjs`，检查重复 ID 以及漏登记或缺实现。
  - 设备装上后引擎起不来、日志 `Cannot find module` / `ERR_MODULE_NOT_FOUND`：注入丢件，跑 `node scripts/check-inject-completeness.mjs .deploy-tmp\build-\13-「abi」\snap-final2.tar.xz`，并在构建日志 grep `[fill]` `[prune]` `[add]`（`scripts/inject-all.py:399#expect=push(data%2C%20base%20%2B%20%22%2F%22%20%2B%20rel%2C%20now)`）。
  - 快照「看起来没更新」：比对 `.deploy-tmp\snapshot-013\「abi」\snapshot.tar.xz` 的 mtime 与同级 snapshot.sha256 内容；跑 `node scripts/check-snapshot-builder-output.mjs`（坑 151：产出面被删会静默复用陈旧 tar）。
  - 老 WebView 白屏无报错：`node scripts/check-browser-syntax-floor.mjs --scan 「注入后 tar」`；降级落点在 `build-snapshot-013.mjs:384-429#expect=%2F%2F%20Node%2021%2B%20%E9%BB%98%E8%AE%A4%20spec%20%E6%8A%A5%E5%91%8A%E5%99%A8%EF%BC%88%22%E2%84%B9%20pass%20N%22%EF%BC%89%EF%BC%8CNode%2020%20%E9%BB%98%E8%AE%A4%20TAP%EF%BC%88%22%23%20pass%20N%22%EF%BC%89%E2%80%94%E2%80%94%E6%98%BE%E5%BC%8F%E9%92%89%20spec%EF%BC%8C`（快照段）与 build-apk-013.ps1:235#expect=elseif%20(Test-Path%20(Join-Path%20%24apkDir%20%22gradlew%22))%20%7B%20%24gradlew%20%3D%20Join-Path%20%24apkDir%20%22gradlew%22%20%7D`-SkipInject`（ps1:329-334），并核「该 ABI」的 snap-final2 是否由 inject-all.py 重打包产出（9p 下 chmod 不生效，gotchas.md 第 44 条）。
  - 引擎补丁「marker 全绿但行为不对」：看快照构建日志里四项行为回归（boot-pending-G1 / pi-toolcall-G2 / arkweb-resource-protocol-H1 / external-draft-conversation-seam-J1，`build-snapshot-013.mjs:324-360#expect=%2F%2F%20%E6%9D%A5%E6%BA%90%E9%93%BE%E5%BF%85%E9%A1%BB%E7%BB%99%E3%80%8C%E6%91%98%E9%99%A4%E5%89%8D%E7%9A%84%E5%AE%8C%E6%95%B4%20overlay%E3%80%8D%EF%BC%9A%E6%8E%A2%E9%92%88%E7%9A%84%E5%8C%85%E5%BD%92%E5%B1%9E%E8%A1%A8%EF%BC%88owners%EF%BC%89%E6%98%AF%E4%BB%8E%20overlay%20%E7%9A%84`）与 `apply-patches.mjs --list`。
- **可疑点**：
  1. 打包脚本按自身所在位置确定本仓根，无需额外检出。
  2. `scripts/build-apk-013.ps1:212#expect=node%20(Join-Path%20%24Root%20%22scripts%5Ccheck-snapshot-builder-output.mjs%22)%202%3E%261` 注释称 vendor 补丁「默认 ensure 语义（缺席即施加）」，实际调用不带 `--apply`/`--scope`，`apply-patches.mjs:3749#expect=const%20mode%20%3D%20flags.includes('--apply')%20%3F%20'apply'%20%3A%20flags.includes('--list')%20%3F%20'list'%20%3A%20'check'` 推导为 `mode=check`（已确认）：只校验不施加，补丁必须先打在入库的 `vendor/*/lib/` 里；缺一条即 `Deny-Abi` 拒打包（失败关闭，但排查时按注释预期会找不到「自动施加」这一步）。0.13.7-CERTIFICATION.md:11 亦记 `mode=check`，即注释是旧语义残留。
  3. `scripts/make-snapshot.sh:8` 的 `SNAP_PKG_ROOT` 默认 `/data/user/0/com.dsharnessmobile.shell`（不含 `/files`），`:158` 的 sed 会把 heredoc 兜底 patch 的 `/data/data/com.termux/files/usr` 改写成 `.../com.dsharnessmobile.shell/usr/bin/bash`（已确认，触发条件 = 设备上找不到外部权威 patch，走 `:156` 警告分支）→ 设备侧 assertBash 失败、注入包全不装配。该脚本是备选发布入口的输入端（`build-release.ps1:66#expect=%23%20Release%20output%20is%20regenerated%20as%20a%20unit.%20Old%20APKs%20must%20not%20survive%20into%20this%20version's`-111 要求设备侧产出 `snapshot/snapshot-*.tar.xz`），且这条入口的快照无软链净化、无归档自检（协调仓 `coord:docs/COMPAT-REVIEW-0.14.0-2026-09-19.md:1337` 记 I-4）。
  4. `scripts/build-apk-013.ps1:147#expect=%23%20%E5%AD%90%E8%BF%9B%E7%A8%8B%E6%97%A0%E7%95%8C%E8%AF%BB%20grep%20%E9%97%A8%E7%A6%81%EF%BC%880.13.8%20%23173%EF%BC%89%EF%BC%9A%E8%BE%93%E5%87%BA%E5%BF%85%E9%A1%BB%E8%B5%B0%20ProcIo.readBounded` 注释称「本次构建前必须重跑 Kotlin 单测由发布链步骤保证」，但 `build-release.ps1` 全文没有 `testDebugUnitTest`（已确认）：发布链经 `check-release-gates.mjs --run --require` 调用 `check-kotlin-test-count.mjs`（`:104` 条目、通用 argvFor 不带 `--allow-missing`），干净机器上无结果即 `exit 1`。本地链用 `--allow-missing`（ps1:145）所以不红——症状是「本地全绿、发布链在干净机器上红」（协调仓 `coord:docs/COMPAT-REVIEW-0.14.0-2026-09-19.md:1334` 记 I-1，P1）。
  5. 旧镜像覆盖问题已随双仓维护退役，仍须验证实际补丁执行器和夹具。
  - 补充（非可疑，语义澄清）：坑 63 的「只替换已有成员、新增文件丢弃」在**主链已被 inject-all.py 修复**（`:235-239` 注释 + `:369-405` 补缺循环 + 门禁 `check-inject-completeness.mjs:2`），但 `inject-snapshot.py:108#expect=for%20pkg%20in%20need_add%3A`（只在整包缺席时走 need_add）仍是另外一条路径的注入器：`build-release.ps1:93#expect=%24snapSrc%20%3D%20Join-Path%20%24root%20%22snapshot%22`。（0.14.5：原先还有 apk 仓的独立快照 workflow（`build-snapshot.yml`，注入步），它只注入 3 个包、不做引擎 overlay/引擎补丁/语法降级，故也带坑 63 语义；**该 workflow 已删除**——快照构建入口已收敛为 `build-apk.yml` / `release.yml` 单一链，故其注入器语义不再适用。）

归档与解压的线程配置已统一。`scripts/lib/snapshot-archive.mjs:11#expect=function%20compress(stageRoot%2C%20part)` 以 `xz -T${XZ_THREADS} -6` 压缩，基座以 `xz -dT${XZ_THREADS}` 解压。默认 8 线程，`scripts/check-build-parallel-cap.mjs` 同时检查两处。
历史 BRIDGE-API 副本中的 `xz -T0` 已停用，当前构建参数见 `docs/AGENTS/build-and-env.md`。
漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说聚合门禁「当前 17 项」，源码 `scripts/check-release-gates.mjs#GATES@08ca1eb6-298#expect=const%20GATES%20%3D%20%5B` 声明 27 项（同目录 `build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 亦写 27）。
漂移：`docs/AGENTS/build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 与 `历史 BRIDGE-API 副本（当前契约见§6 K04）` 说「门禁（build-apk-013.ps1 内）：聚合入口 scripts/check-release-gates.mjs」，源码 `scripts/build-apk-013.ps1` 全文无该脚本调用（逐条内联 27 项；聚合入口只由 `scripts/build-release.ps1@ecb43efd,60,147` 与 CI 调用，本地链里它只出现在 `:43` 的注释）。
漂移：`docs/AGENTS/RUNTIME-PATCHES.md:56` 说 scope=vendor 补丁「在 build-apk-013.ps1 阶段施加」，源码 `scripts/build-apk-013.ps1:217#expect=%23%20%E3%80%8C%E6%A8%A1%E6%8B%9F%E5%99%A8%E4%BC%98%E5%85%88%E3%80%8D%E6%98%AF%E9%93%81%E5%BE%8B%202%EF%BC%88%E6%9C%AC%E5%9C%B0%E6%9E%84%E5%BB%BA%20%E2%86%92%20MuMu%20%E5%AE%9E%E6%B5%8B%EF%BC%89%EF%BC%8C%E4%B8%A4%E8%80%85%E7%BB%8F%E5%B8%B8%E5%B9%B6%E8%A1%8C%EF%BC%8C%E6%92%91%E6%BB%A1%E7%AD%89%E4%BA%8E%E8%87%AA%E5%B7%B1%E8%B8%A9%E8%87%AA%E5%B7%B1%E7%9A%84%E9%AA%8C%E6%94%B6%E7%8E%AF%E5%A2%83%E3%80%82` 的调用无 `--apply`/`--scope` → `scripts/patches/apply-patches.mjs:3749#expect=const%20mode%20%3D%20flags.includes('--apply')%20%3F%20'apply'%20%3A%20flags.includes('--list')%20%3F%20'list'%20%3A%20'check'` 默认 `mode=check`（只校验不施加；`docs/AGENTS/0.13.7-CERTIFICATION.md:11` 也记 mode=check）。
漂移（**2026-09-25 已修**）：`docs/AGENTS/RUNTIME-PATCHES.md` 原写 engine 补丁「当前全量」14 项；该文件已按现数改为 **15 项**（`scripts/patches/registry.json` 实测 30 条总 / 15 条 engine / 15 条 vendor）。原条目点名的四条缺口（combo-single-lazy-A5、combo-parallel-C3、combo-probe-P1、boot-third-party-isolation-G3）中，**A5 与 C3 已于 0.14.2 追版时按实测撤销**（见 RUNTIME-PATCHES §7.4 与 `scripts/patches/README.md` 撤销段），P1 与 G3 仍在册 ⇒ 清单已与源码同源，此处不再是漂移。
漂移：`AGENTS.md:7#expect=%E6%9C%AC%E4%BB%93%E6%98%AF%E5%8C%85%E5%90%8D%20%60com.dsharnessmobile.shell%60%20%E7%9A%84%E5%AE%89%E5%8D%93%E5%A3%B3` 登记壳仓边界，`vendor/` 当前含 `dsh-undo-savepoint` 与 `dshmarketplace-plugin`（model-sync 已随 0.14.1 整体摘除，见 `scripts/profile-web.cordis.patch.yml@f63f7496-148#expect=-%20id%3A%20picker-native-surface`）。

```mermaid
flowchart TD
  A["触发 本地打包命令 或 发布链 或 CI"] --> B["build-snapshot-013.mjs 快照构建"]
  B --> C{"宿主是 Windows"}
  C -->|"是"| D["重入 WSL 在 ext4 执行"]
  C -->|"否"| E["本机 Linux 执行"]
  D --> F["基座解压 引擎 overlay 引擎树补丁"]
  E --> F
  F --> G{"补丁 marker 与行为回归"}
  G -->|"失败"| X["非零退出 拒绝出产物"]
  G -->|"通过"| H["语法降级 与 combo 预计算"]
  H --> I{"归档自检 LICENSES 与软链"}
  I -->|"失败"| X
  I -->|"通过"| J["产出 snapshot.tar.xz 与 sha256"]
  J --> K["build-apk-013.ps1 编排"]
  K --> L{"静态门禁 与 补丁镜像"}
  L -->|"失败"| X
  L -->|"通过"| M["逐 ABI 打包循环"]
  M --> N["注入段降级 与 combo 增量"]
  N --> O["inject-all.py 流式注入、补缺并排除已确认的桌面 CUA 二进制"]
  O --> P{"注入后产物门禁"}
  P -->|"失败"| Q["Deny-Abi 记账 跳过本 ABI"]
  P -->|"通过"| R["写 assets 快照与指纹 严格对账"]
  Q --> S{"有 ABI 被拒 或 零产出"}
  R --> T["共用终端引擎 gradle assembleRelease 出 APK"]
  T --> U["可选 导出快照资产并核对 APK 内嵌"]
  U --> S
  S -->|"是"| X
  S -->|"否"| V["交付 out 目录产物"]
```

**RC2 Android CUA 测试变体**：`.github/workflows/build-apk.yml` 仅在显式指定 `virtual-N` 时，对一次性 RC2 构建树调用 `plugins/dsh-android-phone-control/cua-rc2/stage.mjs`。默认打包仍使用原手机控制。候选通过官方工具接入授权虚拟屏，无障碍截图使用原生 PNG，节点点击不回落。快照为官方包建立锁定版本相对链接；最终 APK 校验两套 profile 内容、包和链接。Kotlin Debug Perfetto 记录节点查找和点击返回，测试工具日志以临时 ID 对账，真机验收入口见 `scripts/android-cua-screenshot-bench/README.md`。

**ARM64 来源审计变体**：`.github/workflows/build-apk-source.yml` 是独立的 `workflow_dispatch` 入口。它从固定 Harness commit 构建 CLI、递归 bundle 与 Web UI；部署前临时把 overlay 清单中的第一方工作区包加入实际部署目标 `apps/cli` 的 production dependencies，并同步更新锁文件 `apps/cli` importer 后 pnpm deploy，以纳入这些包及其生产依赖闭包；deploy 完成即恢复上游 `apps/cli/package.json` 与锁文件，并把临时输入哈希和包清单附入 provenance。第一方 tarball 构建产物写入 deploy 树中对应符号链接的物理包目录，保留 pnpm 依赖目录与虚拟 store 链接；快照生成后把第一方包顶层 payload 物化为普通文件目录，并令 `.pnpm` store 中相同 payload 通过相对链接回指顶层文件，为顶层包合并包内和 `.pnpm` 同级的依赖链接并保留 Node 搜索优先级，之后重打包并更新快照 SHA-256。注入后、快照构建后分别由 `scripts/source-build/check-dsh-runtime-dependencies.mjs` 按 Node 的 `node_modules` 祖先查找规则验证必需依赖的 `package.json` 在运行时树中可达，并保存路径报告；该检查确认 pnpm 包依赖在运行时树内；APK 源码构建在打包步骤临时用 source-build 适配器把既有 overlay 门禁调用路由至 `source-build/check-dsh-source-snapshot.mjs`，从最终压缩快照核验固定来源包版本与 tarball 哈希、依赖链接、引擎补丁标记及内置预设载体（载体清单在 `scripts/source-build/preset-carriers.mjs`，与权威 overlay 门禁的 CARRIERS 同源，其单测读权威源文本双向比对以防重锚后脱钩）；原件由退出 trap 恢复，原件/适配器/检查器哈希记入策略 provenance，普通构建仍走 `check-engine-overlay.mjs`。同一打包步骤在跑门禁前用 `restore-overlay-pins.mjs` 按策略报告记下的清单把构建期摘除的第一方 overlay 钉并回 `engine-overlay.json`（摘除是为了让快照构建器不可回拉上游发布版 tarball 覆盖源码产物；而 `check-contract.mjs` 第 7 节按这份清单定运行时版本并判 profile 引擎包 insert 行同版），还原记录进策略 provenance，退出 trap 随后覆盖回原文件。Termux 官方 bootstrap 以固定 SHA-256 校验后生成 `usr` 基座，并将源码部署树清单写入 provenance；再从 bootstrap 读取 Termux 密钥验证 `InRelease` 和包索引列出的每个 `.deb`。profile 文件由上游 `profile.ts` 模板初始化。壳插件从项目源构建，host-web-compat 对照固定上游 commit，marketplace 用**固定 npm 发布产物**（`dshmarketplace-plugin-0.1.7.tgz`，sha256 钉在 workflow 里；不再从组件源码树重建——我们的镜像与 market-* 补丁都按发布字节定义，重建会用不同工具链产出不同字节、把补丁锚空，见坑 205）；此变体把旧 LFS 基座独有且未挂载的四个遗留包排除，名单与理由随策略清单附出。此流程不启用 LFS、不读取 `base/base-usr-*` 或 `base-dsh`，通过本地只读 HTTP 镜像把验签后的索引与 deb 交给既有快照构建器，最后出 ARM64 APK 与来源清单/哈希。打包用仓库内置的固定 debug keystore（与本地/正常 CI 链同一把），并在产出侧用 apksigner 断言 APK 的签名证书等于该 keystore 的固定指纹（坑 202）。实现分别位于 `scripts/source-build/prepare-termux-bootstrap.py`、`prepare-termux-signed-repo.py`、`seed-dsh-profiles.mjs`、`export-dsh-engine.mjs`、`inject-dsh-engine-packages.mjs`、`check-dsh-runtime-dependencies.mjs`、`materialize-dsh-pnpm-packages.mjs`、`check-dsh-source-snapshot.mjs`、`check-dsh-source-snapshot-gate.mjs`、`prepare-pnpm-deploy-runtime-closure.mjs`。Android 运行时闭包还锁定 Koffi 3.2.1、启用 Android/ARM64 目标并加入 Sharp WASM 后备；`check-android-native-runtime-packages.mjs` 核验 AArch64 ELF、WASM 可解析路径与包 payload 哈希。

```mermaid
flowchart LR
  A["workflow_dispatch arm64"] --> B["检出项目源码 不启用 LFS"]
  B --> R["核对插件 package-lock 根声明"]
  R --> C["固定 Harness commit"]
  C --> D["pnpm install 冻结锁文件"]
  D --> P["当前 Harness 全仓源码构建"]
  P --> V["原位替换固定 Cordis 源码 保留 node_modules"]
  V --> W["只对齐五个旧版包的锁文件 importer"]
  W --> Q["单独编译五个固定旧版包"]
  Q --> E["导出 first-party overlay tarballs 与源码哈希"]
  B --> F["下载 pinned Termux bootstrap ZIP"]
  F --> G{"SHA-256 匹配"}
  G -->|"否"| X["终止 不产 APK"]
  G -->|"是"| H["按 SYMLINKS 重建 usr 并从 profile.ts seed"]
  H --> I["bootstrap 密钥验证 InRelease"]
  I --> J{"签名与 Packages.gz 哈希匹配"}
  J -->|"否"| X
  J -->|"是"| K["下载依赖闭包并逐 deb 核 SHA-256"]
  E --> L["快照构建 本地镜像只提供验过的 Termux 文件"]
  K --> L
  L --> M["既有注入与门禁"]
  M --> N["assembleRelease arm64 APK"]
  N --> O["APK SHA-256 与来源清单"]
```

#### B02 静态门禁链与 CI


- **一句话**：本仓 PR `static` 只用 `scripts/check-added-secrets.mjs` 扫本次文本新增行中的机密并运行扫描器自测；独立 `changes` 仅在 `.kt` 路径有差异时触发原 compile 内部步骤。构建/发布仍由 `scripts/check-release-gates.mjs` 声明原门禁集并检查既有接线，发布链 `--run --require` 的 SKIP=0 要求不变。
- **入口/触发**（本仓 PR 与构建/发布分工不同）：
  1. **本仓 PR CI**：`.github/workflows/pr-gate.yml`——`pull_request` 与 `push main` 触发；`static` 仅运行增量机密扫描及其 `--self-test`。保留旧显示名「冲突标记与敏感信息扫描」以兼容 required status，实际不检查冲突标记。独立 `changes` 只检测 `.kt` 路径变更并条件触发 `compile`，compile 内部步骤保留；维护提示和推理回归作业不变，移除的 static 检查不转移到其他 required PR job；协调仓 CI 不在此次改动范围。
  2. **本地链**：`scripts/build-apk-013.ps1`（`pwsh -File scripts\build-apk-013.ps1 -Suffix ""`）——注入前 21 项门禁段 → 逐 ABI 注入 → 注入后 7 项产物级门禁 → 打包。
  3. **云端链**：`.github/workflows/build-apk.yml` → `scripts/build-snapshot-013.mjs <abi>`（归档自检）→ `scripts/build-apk.mjs`（`GATE_SCRIPTS` 与本地链差集须为 0）。
  4. **发布链**：`scripts/build-release.ps1`——`node scripts/check-release-gates.mjs`（静态接线）→ `--run --require`（注入前）→ 手工快照注入 → `--run --require`（注入后产物体）→ gradle。
- **运行顺序**（什么时候跑 / 被谁触发 / 跑完交给谁）：
  - **提交期**：本仓 pr-gate `static` 按「完整 Git 历史 checkout → Node 24 → 扫描器自测 → 事件差异新增行扫描」推进；不运行冲突标记、业务回归、漂移对账或插件安装/构建/测试。`static` 与路径筛选 `changes`、维护提示、推理回归独立；`compile` 等待 `changes`，仅 `kotlin=true` 才执行，内部步骤不变。static 不依赖这些作业或其产物；扫描不依赖快照，也不接触设备。
  - **本地构建期**：`build-apk-013.ps1` 在注入之前跑完注入前门禁段；任一项非 0 立即 `exit 1`（不打包）。逐 ABI 循环内，注入后门禁失败走 `Deny-Abi` 记账并 `continue`，循环结束后若 `$rejectedAbis.Count > 0` 则整链 `exit 1`（`scripts/build-apk-013.ps1:512#expect=node%20(Join-Path%20%24Root%20%22scripts%5Ccheck-snapshot-file-modes.mjs%22)%20%24snapIn%202%3E%261`）——控制权在此交还给调用者（人），不自动重试。
  - **发布期**：`scripts/build-release.ps1` 检查本仓工作树后执行发布门禁，失败不得继续组装。
  - **跑完交给谁**：门禁本身不产出交付物，只以退出码裁决；通过后控制权依次交给注入链（`scripts/inject-all.py`）、共享终端引擎的 gradle（`:app:assembleRelease`，构建类型由 `assembleApk({ buildType })` 决定）、上传/发布步骤。
- **嵌套与线程**：
  1. `build-apk-013.ps1`【PowerShell 主线程】→ `node scripts/check-*.mjs`【每个门禁一个短命进程，串行，`$LASTEXITCODE` 判定】→ 门禁内部多为单线程流式读 tar（`scripts/check-runtime-assets.mjs` 另 `spawnSync` 跑行为回归测试）。
  2. `check-release-gates.mjs --run`【node 主线程】→ `spawnSync(process.execPath, [scripts/<gate>])`【逐个子进程，串行，`maxBuffer` 128MB】→ 子进程 stdout 回写父进程，父进程用 `/SKIP=(\d+)/` 累计 SKIP（`scripts/check-release-gates.mjs:701#expect=const%20m%20%3D%20%2FSKIP%3D(%5Cd%2B)%2F.exec((r.stdout%20%7C%7C%20'')%20%2B%20(r.stderr%20%7C%7C%20''))`）。
  3. pr-gate `static`【GitHub runner，步骤串行】→ `node scripts/check-added-secrets.mjs --self-test` → `--event "$GITHUB_EVENT_PATH"`【仅 Node 内置模块与 Git 子进程】。插件测试的既有构建执行点仍由 `scripts/check-plugin-tests.mjs` 调度，本仓 PR static 不再调用它。
- **耦合**（点名符号）：
  - **唯一声明处**：`GATES` / `CI_APK_GATES` / `ALL_GATES`（`scripts/check-release-gates.mjs:105#expect=const%20GATES%20%3D%20%5B`/`:106`/`:107`）与云端链的 `GATE_SCRIPTS`（`scripts/build-apk.mjs:65#expect=const%20market%20%3D%20externalNamed('dshmarketplace-plugin')`）；`CI_APK_GATES` 分别描述两仓现存 CI 执行点；本仓仅保留 compile 的既有检查，现由 `changes` 检测到 `.kt` 差异后条件执行。构建集与发布集不随 PR static 放宽而删减；schema 与 plugin-tests 的 `releaseSink:false` 接管方改指已有 `local-chain` 执行点，不为这些移除项新增 required PR job。
  - **注入集**：核对 `scripts/plugin-dirs.json` 和 `scripts/release-plugin-src-gaps.json`，以最终快照中的插件及其入口为准。
  - **台账（谁读谁写）**：`scripts/kotlin-test-baseline.json`（`scripts/check-kotlin-test-count.mjs` 读、`--update-baseline` 只许升档写）、`scripts/bridge-symmetry-baseline.json`（`scripts/check-bridge-symmetry.mjs` 只许减少）、`scripts/tool-surface-budget.json`（`scripts/check-tool-surface-budget.mjs` 取 +2% 阈值）、`scripts/contract.json` 与 `scripts/contract-pin-gaps.json`（`scripts/check-contract.mjs`）、`scripts/state-registry.json`（`scripts/check-state-registry.mjs` 逐条核对 evidence）、`scripts/api-route-auth-policy.json`（`scripts/check-api-route-auth.mjs`）、`scripts/check-control-ops.mjs`（旧 `control-ops-pending.json` / `control-ops-known-gaps.json` 两份台账已随旧控制面删除）、`scripts/perf-instrumentation-gaps.json`（`scripts/check-perf-instrumentation.mjs`，gaps 为空是合法终态）、`scripts/third-party-licenses.json`（`scripts/check-third-party.mjs`）。
  - **跨块符号**：`ProcIo.readBounded`（`scripts/check-bounded-io.mjs` 守的调用面）、`AndroidBridge.kt` 的 `@JavascriptInterface` 与 `dsh-client-ui-responsive/src/client/android-bridge.ts` 的 `interface AndroidShellBridge`（`scripts/check-bridge-symmetry.mjs` 的 `baseline.surfaces`）、`DeviceControlService.kt` 的 `handle` when 分支 + `ControlProtocolV2.kt` 的 `SUPPORTED_OPS`（`scripts/check-control-ops.mjs` 的六处之一）、`assets/snapshot.sha256` 与 `assets/patched/*`（指纹与运行时资产两门禁的事实面）、`files/boot-segments.log`（`scripts/check-boot-budget.mjs` 的真数据输入）。
  - **反假绿自证符号**：`--self-test`、`SKIP(#n)`、`SKIP=`、`--require`、`--allow-missing`、`--require-real`、`--require-peer`、`--snapshot`。
- **关键坐标**：
  - `scripts/check-release-gates.mjs:105#expect=const%20GATES%20%3D%20%5B`（GATES 唯一声明处，当前 27 项）/`:152`（接线断言 = `text.includes(gateName)`）/`:246`（SKIP 汇总正则）
  - `scripts/check-gate-skips.mjs:197`（声明集合必须被两条链逐项调用）/`:72`（SKIP 发射点静态审计）
  - `scripts/build-apk.mjs:65#expect=const%20market%20%3D%20externalNamed('dshmarketplace-plugin')`（云端链 GATE_SCRIPTS，与本地链差集须为 0）/`:197`（`--allow-missing`）
  - `scripts/build-apk-013.ps1:244#expect=node%20(Join-Path%20%24Root%20%22scripts%5Ccheck-kotlin-test-count.mjs%22)%202%3E%261`（本地链 `check-kotlin-test-count --allow-missing`）/`:427`（任一 ABI 被拒 = 整链非 0）
  - `scripts/build-release.ps1@7fbdf317`（注入前 `--run --require`）/`:147`（注入后产物级复跑）
  - `.github/workflows/pr-gate.yml`（`static` 的扫描器自测与事件入口；`changes` 的 kotlin 输出决定 `compile` 是否执行，compile 内保留全量 Kotlin 单测与原有门禁自测）及 `scripts/check-added-secrets.mjs`（提交范围、模式与退出码真源）、`scripts/pr-kotlin-changes.mjs`（路径筛选与输出）
  - `scripts/check-boot-budget.mjs:681`（`SKIP(#1)(real-data)` 发射点）/`:684`（随即 `selfTest()` 退出，`SKIP=` 汇总不打印）
  - `scripts/check-code-map.mjs#UNIVERSE@60d8a536`（UNIVERSE covers the APK source tree; the gate remains in both APK build chains, not APK PR static）
- **不变量**：
  1. `GATES` 声明的每个脚本必须在 `scripts/` 在场，且被两条编排器（`scripts/build-apk-013.ps1` / `scripts/build-apk.mjs`）逐项调用（`scripts/check-gate-skips.mjs:197`）。违反症状：新门禁写在 `scripts/` 却从不执行——「假防线」。
  2. 两条编排器的门禁集差集必须为 0（`scripts/check-release-gates.mjs` 的编排器差集断言）。违反症状：本地链绿、云端自包含链少跑一道，产物缺陷只在云端出现。
  3. 任何 SKIP 必须带计数器（`SKIP(#n)` 或 `SKIP=` 汇总），发布链 `--run --require` 下 SKIP 合计必须为 0。违反症状：以「无产物 = 通过」结案。
  4. 需要产物/快照的门禁在缺件时不得判绿：`check-snapshot-fingerprint`、`check-runtime-assets`、`check-perf-instrumentation`、`check-contract`、`check-snapshot-secrets` 都支持 `--require` 把 SKIP 变失败。
  5. 台账类基线只许朝「更严」方向变（用例数只升、不对称条目只减、工具字节只降），且 stale 条目（已修却仍在册）必须判红，迫使当场删除。
- **症状 → 排查**：
  1. PR 卡在 `static` → 先区分扫描器 `--self-test` 与 `--event`：exit 1 读路径/新增行号/类型并移除或轮换机密；exit 2 检查事件文件与提交对象/merge-base 是否在场，不回退全树扫描。构建链接线问题另跑 `node scripts/check-release-gates.mjs` 与 `node scripts/check-gate-skips.mjs --list`。
  2. 「本地全绿、云端建不出」→ `node scripts/check-release-gates.mjs` 的 `两份编排器门禁集差集 = 0` 一行；再 grep `GATE_SCRIPTS`（`scripts/build-apk.mjs:65#expect=const%20market%20%3D%20externalNamed('dshmarketplace-plugin')`）与 `scripts/build-apk-013.ps1` 的 `node (Join-Path $Root "scripts\check-` 行。
  3. 「门禁说 PASSED 但问题还在」→ 先在输出里找 `SKIP(` 与 `SKIP=`：SKIP 不为 0 表示该判据本轮没真跑（`SKIP(#n)` 行会写落点）；再确认跑的是真检档还是 `--self-test`（本仓 PR static 仅自测扫描器；浏览器语法门禁已不在该作业）。
  4. 「改了门禁脚本却没生效」→ `node scripts/check-release-gates.mjs --require` 核对实际执行清单。
  5. 「发布链以 SKIP=0 通过但真检没跑」→ 在 `check-release-gates.mjs --run` 输出里逐门禁找 `SKIP(#`；聚合入口只认 `SKIP=`（`scripts/check-release-gates.mjs:701#expect=const%20m%20%3D%20%2FSKIP%3D(%5Cd%2B)%2F.exec((r.stdout%20%7C%7C%20'')%20%2B%20(r.stderr%20%7C%7C%20''))`），`scripts/check-boot-budget.mjs:681` 那种带 `#` 的 SKIP 不进合计；设备真检必须显式跑 `node scripts/check-boot-budget.mjs --require-real`（当前零调用点）。
- **可疑点**：
  1. 【已确认，源码可复现】Kotlin 单测数量门禁的「防净零抵消」可被**整类删除**绕过：A 判据只对**现存源码测试类**要求有结果（`scripts/check-kotlin-test-count.mjs:129`），B 判据对结果里缺席的类直接 `continue`（`:153`）→ 删掉整个测试文件（例如 29 例的 `SnapshotTransactionTest.kt`）再在别处补足总数即恒绿。影响：一整类防线被无声削掉，而该门禁不在 CI（`ci:false`），只在两条链以 `--allow-missing` 跑。
  2. 【已确认】发布链的「SKIP=0」存在盲区：聚合入口用 `/SKIP=(\d+)/` 统计（`scripts/check-release-gates.mjs:701#expect=const%20m%20%3D%20%2FSKIP%3D(%5Cd%2B)%2F.exec((r.stdout%20%7C%7C%20'')%20%2B%20(r.stderr%20%7C%7C%20''))`），而 `scripts/check-boot-budget.mjs` 真检缺席时打印的是 `SKIP(#1)(real-data)`（`:681`）并立刻 `selfTest()` 退出（`:684`）——该 SKIP 既不入合计、在 `--require` 档下也不判红；唯一能判红的 `--require-real` 零调用点（仅注释提到）。影响：无设备产物时发布链可打印 SKIP=0 全绿，冷启动预算真判据从未执行。
  3. 【已确认，apk 树结构性必红】`plugins/dsh-android-vdisplay/test/tools-callable.test.mjs`（同上，已删除；历史坐标）（另 `:144`/`:161`/`:174`）用 `../../../dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt` 读壳侧源码——该相对路径只在协调仓布局成立；apk 自包含树里 4 个用例 `readFileSync` 抛错。当时 `scripts/check-plugin-tests.mjs` 在 `GATES` 里 `ci:true`，apk 仓 PR Gate 会跑它。影响：当时 apk 仓 CI 与 apk 自包含构建结构性变红（对应协调仓评审 S-11 第二项 / §4.4-V-M4，保留原审查结论；2026-11-13 起本仓 PR static 不再运行插件测试，既有构建执行点保留）。
  4. 【已确认】`scripts/check-snapshot-builder-output.mjs:155#expect=const%20writesTar%20%3D%20text.includes(` 的「两树同版」用**硬编码**`<ROOT>/dsh-mobile-apk/scripts/build-snapshot-013.mjs` 且 `existsSync` 为假时静默跳过（无 SKIP 计数，`:157`）——apk 自包含树里这条判据根本不存在，而它正是「0.14.0 归档段被删、构建器 exit 0 不产 tar」事故的反回归防线。
  5. 【未证实，需跑一次才能定性】`scripts/check-plugin-tests.mjs:35` 对「没有 test 目录」的插件只 WARN（删测试即从判据里消失）；且原审查工作树里 `scripts/patches/tests/` 的 16 个补丁回归测试只有 3 个被 pr-gate 硬编码调用（当时 pr-gate 的「APK 组装、版本与签名回归」步骤，现已移除），第 4 个经 `scripts/check-runtime-assets.mjs:159#expect=const%20BEHAVIOR_TESTS` 的行为回归间接执行，其余 12 个仍无执行路径（评审 I-6 的同族结论，未本轮复测是否已改）。

- **门禁速查表**（链 = `build-apk-013.ps1` + `build-apk.mjs`；发布 = `build-release.ps1`；快照构建 = `build-snapshot-013.mjs`；本仓 PR static 仅首行，其他既有构建/发布执行点未迁移；协调仓 CI 按 `ciCoord` 登记，不由本表推断）

| 门禁脚本 | 守什么不变量 | 触发点 | 失败时的典型真因 | 需要快照或设备 |
|---|---|---|---|---|
| scripts/check-added-secrets.mjs | 仅事件提交范围中的文本新增行机密，无全树兜底、日志不含令牌 | 本仓 PR static（先 `--self-test` 后 `--event`） | 新增行命中；提交/merge-base 缺失或非法 | 否；需有效 Git 提交范围 |
| check-patch-registry.mjs | 调用实际补丁 runner 验证登记与实现 | 链/发布 | 空表、重复、漏登记或缺实现 | 否 |
| check-manifest-hardening.mjs | manifest XML 语义：唯一 application、allowBackup=false、无 cleartext、NSC exclude 在场、接收器来源校验 | 链 | 加固项被删或改成全域明文 | 否 |
| check-bounded-io.mjs | 壳侧子进程与连接流输出必须走 `ProcIo.readBounded` | 链 | 新写的流读取绕过有界读（超时失效/死锁） | 否 |
| check-api-route-auth.mjs | mobile-owned `/api` exact/prefix 路由必须有登记行 + 本地 auth guard（公开白名单需理由） | 链与发布（`--snapshot` 注入后 tar） | 新路由未登记，或注册本身不鉴权 → 绕过 browser auth | 注入后档需快照 |
| check-snapshot-fingerprint.mjs | `sha256(assets/snapshot.tar.xz) == assets/snapshot.sha256` | 链 `--require` | 手工替换 tar；两个 ABI 各自写入声明值 | 需 assets 内 tar |
| check-tool-output-schema.mjs | 工具各分支返回值过引擎同一 `validateJsonSchemaValue` + `lib` 不陈旧 | 链 | 成功分支多返回未声明键；lib 落后 src（旧产物判绿） | 需 plugins/*/lib |
| check-protocol-v2.mjs | 协议 V2 往返等价 + 报文体量基线 | 链 | 列式化多带字段、去重口径变宽致报文回涨 | 需 plugins/*/lib |
| check-control-ops.mjs | 控制 op 六处登记集合一致 | 链 | 新增 op 漏一处 → a11y 通道静默 deny | 否 |
| check-runtime-assets.mjs | `assets/patched/*` 与快照逐字节同源 + 行为回归 | 仅链（`--require`） | 快照重出后 `assets/patched` 未重生成 → 设备上补丁被改回 | 需快照 |
| check-snapshot-secrets.mjs | 归档成员路径级 + `settings.yaml` 内容级无机密 | 仅链/发布（`--require`） | 打进了 credentials/sessions/npmrc/私有源映射 | 需快照 |
| check-contract.mjs | 上游 bundle 行引用、注入包 lib 产物、客户端槽位、版本钉台账 | 仅链（本地 `--require`） | 版本钉漂移；槽位改名；上游 `dsh/` 缺席（云端只计 SKIP） | 本机需 `dsh/` 上游 checkout |
| check-state-registry.mjs | 两份 PR 模板四栏齐全 + `state-registry.json` 每条 evidence 机器可核对 | 链 | 新增状态未登记；写路径消失致 evidence 失效 | 否 |
| check-bridge-symmetry.mjs | 壳侧 `@JavascriptInterface` 与页面类型面双向对称（基线只许减少） | 链 | 新增桥方法只写不声明；setter 无只读 getter | 否 |
| check-gate-skips.mjs | 声明集合 ⊆ 实际文件 ⊆ 两条链调用；SKIP 必须计数；发布链 `--run --require` | 链 | 新门禁没接线；SKIP 静默；发布链少了 `--require` | 否 |
| check-perf-instrumentation.mjs | 度量入口自检 + 快照实际 P1 phase 探针 + A1 profile 清单/退役 patchReload 对账 + 缺口台账无 stale | 链与快照构建 `--require` | 旧快照缺 phase、目标缺失、坏 tar 或 profile 未同步 | 产物面需快照 |
| check-inject-completeness.mjs | 逐 profile × 逐注入包的成员集合 + 相对导入可解析 | 仅链（注入后 tar） | `inject-all.py` 漏掉包内新增文件 → 设备侧 `ERR_MODULE_NOT_FOUND` | 需注入后快照 |
| check-kotlin-comments.mjs | Kotlin 块注释嵌套（KDoc 里写 glob 会吞掉后续代码） | 链 | 注释里出现 `/*` | 否 |
| check-build-chain-abort.mjs | 任一 ABI 被拒 → 整链非 0（静态锁拒绝记账与文案） | 本地链 `--self-test` | 新增拒绝路径只 `continue` 不记账 | 否 |
| check-strip-noop.mjs | 剥离清单项在产物里必须不存在（反 no-op） | 链（注入后 tar）/快照构建 `--stage` | 剥离键名写错或被后续步骤写回 | 需快照 |
| check-combo-cache.mjs | 注入后每条 `client.js` 有 sha256 命中的缓存条目 | 仅链 | 降级步骤排在 combo 预计算之后 → 键全 miss（fail-open 回退） | 需注入后快照 |
| check-tool-surface-budget.mjs | 模型面工具 name+description+parameters 字节 ≤ 基线 +2%（注册集 + 初始可见集） | 链 | 新增工具使每会话固定预算膨胀；需归组掩蔽或改基线 | 需 plugins/*/lib |
| check-plugin-tests.mjs | 每个插件 `test/*.test.mjs` 真跑且有效通过数 > 0（全 skip 判红） | 链 | 测试全 skip；依赖没装（报错与真失败混报）；跨仓路径读不到文件 | 需 plugins/*/lib |
| check-boot-budget.mjs | 冷启动 C1-C6（首个 HTTP 响应、事件循环 p99、compose 次数/同步块） | 链默认档；真检需设备产物 | C3 compose ≤2；C4 需采到 loop histogram；C6 需真实 TOTAL 耗时；无产物 → SKIP 只跑自证 | 需设备产物（boot-segments.log + P1 探针）；TOTAL 延迟 250ms 收口，LISTEN 前 TOTAL 在壳侧暂存并随 LISTEN 判据落盘 |
| check-snapshot-builder-output.mjs | 构建器产出面构造在场 + slim 配置键无死键 + 与打包链路径同源 | 链 | 归档段被删 → 构建器 exit 0 不产 tar，静默复用陈旧快照 | 否 |
| check-browser-syntax-floor.mjs | 发往浏览器的 bundle 不得含老内核解析不了的语法（AST + 双 arm 差分） | 链 `--degrade`/`--scan` | vendor 无构建源未降级；降级排在 combo 预计算之后；顺序反了 13 条 combo 键必 miss | 真扫需构建树/快照 |
| check-build-parallel-cap.mjs | 压缩/解压线程上限 = 单一常量 8 且被链消费 | 链 | 回到 `-T0`；新增脚本吃满全部逻辑核 | 否 |
| check-kotlin-test-count.mjs | Kotlin 单测逐类不低于基线 + 无缺席 + 结果新鲜 + 无失败用例 | 既有两条链；PR 仅 `.kt` 差异触发 compile，再于 gradle 单测后严格运行 | 结果目录缺失/陈旧；整类被删（绕过面，见可疑点 1） | 需 gradle 测试结果 |
| check-engine-overlay.mjs（未进声明集合） | `engine-overlay.json` 登记包在快照内全量落位且版本精确 | 仅链（每 ABI）/发布 | overlay 清单与快照不同版；presets 空 | 需快照 |
| check-patch-mounts.mjs（未进声明集合） | 权威 patch 的 `name` 集合 ⊇ 注入集（双向） | 仅链/发布 | 注入了但 patch 未挂载 → 功能静默不装载 | 否 |
| check-snapshot-file-modes.mjs（未进声明集合） | 归档权限符合 Android 解压策略（ELF/shebang 0700、数据 0600） | 仅链/发布 | 重打包层（`inject-all.py`）未做归一化 | 需快照 |
| check-third-party.mjs（未进声明集合） | dpkg 矩阵完整 + copyleft 许可证全文随包 | 仅链/发布 | 新增包未登记许可；缺 copyright 全文 | 需快照 |
| elf-check.mjs（未进声明集合） | 归档内 ELF 的 `e_machine` 与目标 ABI 一致 | 仅链 | 拿错 ABI 的 node/base 归档 | 需快照 |
| check-code-map.mjs | 执行地图覆盖完整 + 锚点有效 + 编号一致 + 无 emoji | 既有两条链/发布聚合；本仓 PR static 不再运行 | 地图文档未写或锚点漂移 | 否 |

- **CI 与打包链的顺序**（含依赖：`npm` = 必须先构建插件 `lib/`，`快照` = 需要注入后 tar 或快照资产）

**A. 本仓 pr-gate 作业（`.github/workflows/pr-gate.yml`）**
1. `static`（required check，显示名仍是「冲突标记与敏感信息扫描」）：只跑 `scripts/check-added-secrets.mjs --self-test` 与 `--event`；冲突标记扫描已不在此作业。
2. `changes`：`scripts/pr-kotlin-changes.mjs --self-test` 与 `--event` 判定本次差异是否含 `.kt`。
3. `compile`（needs changes，仅 `.kt` 变更时）：`./gradlew :app:testDebugUnitTest --rerun-tasks` → `scripts/check-kotlin-test-count.mjs`（不传 `--allow-missing`）→ `scripts/check-snapshot-decode.mjs --self-test-runtime` → `scripts/check-native-linux-loader.mjs --self-test`。
4. `webpages`：`node --test webpages/tests/*.test.mjs`（非 required check，红不拦合并）。
5. `maintenance`（`continue-on-error`，仅构建/补丁/维护文档变更时）：`scripts/tests/maintenance-docs.test.mjs` + `scripts/check-maintenance-docs.mjs`。
6. `reasoning`：`scripts/patches/tests/reasoning-envelope-1304.test.mjs` 与 `...integration.mjs`。

**C. 本地链 `scripts/build-apk-013.ps1`**
1. 注入前门禁段（`:38-146`，顺序即文件顺序）：patch-mirror → contract `--require` → state-registry → bridge-symmetry → gate-skips → build-chain-abort `--self-test` → snapshot-fingerprint（预检）→ manifest-hardening → kotlin-comments → bounded-io → api-route-auth（源码档）→ protocol-v2 → tool-output-schema → control-ops → plugin-tests（**需本机 `plugins/*/lib`**）→ boot-budget（默认档）→ snapshot-builder-output → build-parallel-cap → kotlin-test-count `--allow-missing`（**用的是上一次 gradle 结果**）。
2. 逐 ABI（arm64 / x86_64）：
   a. `check-engine-overlay.mjs <snap>`（快照）。
   b. 注入段：`apply-patches.mjs`（vendor 补丁）→ `check-browser-syntax-floor.mjs --degrade`（vendor 暂存副本降级，**必须在 combo 预计算之前**）→ `lib/combo-precompute.mjs` → `inject-all.py`（单 pass 全 profile 注入）。
   c. 注入后门禁：patch-mounts → inject-completeness（快照）→ combo-cache（快照）→ browser-syntax-floor `--scan`（快照）→ tool-surface-budget（npm）→ api-route-auth `--snapshot`（快照）→ strip-noop（快照）。
   d. 产物与资产门禁：snapshot-file-modes → third-party（快照）→ 许可资产拷贝 → snapshot-secrets `--require`（快照）→ elf-check（快照）→ runtime-assets `--require`（快照）→ perf-instrumentation `--require --snapshot`（快照）。
   e. `check-snapshot-fingerprint.mjs --require`（写入 assets 后复核）→ 共享终端引擎 `build-apk-engine.mjs assemble` 跑 gradle `:app:assembleRelease`（`buildType` 缺省 release）。
3. `-ExportSnapshots` 档：导出 `snapshot-<abi>.tar.xz` 后跑 `check-snapshot-asset.ps1`（APK 内嵌与发布快照一致性）。
4. 尾部：`$rejectedAbis.Count > 0` 或 `$producedAbis.Count -eq 0` → `exit 1`。

**D. 云端链（`build-apk.yml` → `build-snapshot-013.mjs` → `build-apk.mjs`）**
1. checkout（含 LFS 底座）→ node 24 → python → java 17。
2. `npm ci`（有锁文件）/`npm install` + `npm run build`（目录取 `scripts/plugin-dirs.json` 的 `dirs`，无 build 脚本的包跳过；清单只在那里维护一份）。
3. stage 底座 `base/` → `node scripts/build-snapshot-013.mjs <abi>`：剥离阶段跑 `check-strip-noop.mjs --stage`（`scripts/`build-snapshot-013.mjs:174#expect=%2F%2F%20F4%20%E5%AE%89%E8%A3%85%E9%93%BE%EF%BC%882026-08-23%EF%BC%89%EF%BC%9A%E6%B8%85%E9%99%88%E6%97%A7%20pnpm%20%E7%8A%B6%E6%80%81%E8%AE%B0%E5%BD%95%E2%80%94%E2%80%94base-dsh%20%E6%8F%90%E5%8F%96%E8%87%AA%E8%BF%90%E8%A1%8C%E8%AE%BE%E5%A4%87%EF%BC%8C%E5%85%B6``）→ 浏览器语法降级 + `--scan`（`:383`/`:405`）→ 第 8 步流式压缩 → 一次解码核验 LICENSES 文本至少 4 个、旧 Termux 软链为 0、脚本清单唯一且非空 → `check-perf-instrumentation.mjs --require` 复核临时归档 → 计算摘要并提交最终文件。
4. `node scripts/build-apk.mjs --abi <abi>`：注入前门禁（`:156-206`，与本地链同集）→ 注入（降级 → combo 预计算 → inject-all）→ 注入后门禁（`:290-325`）→ 许可资产 → 指纹 `--require` → gradle。
5. `upload-artifact`（`out/v*/*.apk`）。

**E. 发布链 `scripts/build-release.ps1`**
1. git 脏检查（四个子仓 + 协调仓根的 `plugins/scripts/vendor/LICENSES`）。
2. `node scripts/check-release-gates.mjs`（静态接线）→ `--run --require --snapshot-dir dsh-mobile-apk/snapshot`（**注入前**：验的是输入快照）。
3. 插件 build + `npm pack` → `inject-snapshot.py` 宿主注入 → 快照内插件与 tgz 逐字节一致性。
4. `--run --require --snapshot-dir <release/vX/snapshot>`（**注入后产物级复跑**）+ patch-mounts / engine-overlay / snapshot-file-modes / third-party（不在声明集合的长驻门禁）。
5. 双 ABI：换 assets 快照 → 写指纹 → `check-snapshot-fingerprint.mjs --require` → gradle。
6. `check-snapshot-secrets.mjs`（两个 ABI，无 `--require`）→ MANIFEST + notes。

- **门禁存在但从未被调用**：
  - `scripts/check-snapshot-secrets.ps1`——旧 PowerShell 实现，已被 `.mjs` 取代，零调用点（其旧缺陷正是「归档不可读时静默继续」）。
  - `scripts/tests/boot-pending.test.mjs`、`scripts/tests/pi-toolcall.test.mjs`——零调用点。
  - 原审查曾记录 `scripts/patches/tests/` 的 16 个补丁回归测试里，只有 3 个被 pr-gate 硬编码（当时 pr-gate 的「APK 组装、版本与签名回归」步骤，现已移除），第 4 个经 `scripts/check-runtime-assets.mjs:159#expect=const%20BEHAVIOR_TESTS` 的行为回归间接执行，其余 12 个无执行路径（与评审 I-6 同族）。
  - 旗标模式零调用点：`--require-real`、`--pull`（`scripts/check-boot-budget.mjs`）、`--list`（`scripts/check-build-parallel-cap.mjs` / `scripts/check-bridge-symmetry.mjs` / `scripts/check-state-registry.mjs` / `scripts/check-code-map.mjs`）；`--as-shipped` 无显式调用方，但其行为已折进 `scripts/check-browser-syntax-floor.mjs` 的默认真实产物反向对照（`scripts/check-browser-syntax-floor.mjs:835#expect='exit%3D'%20%2B%20reverse.status%20%2B%20'%EF%BC%88%E6%9C%9F%E6%9C%9B%201%EF%BC%89')`）。
  - 原镜像门禁已退役。`node scripts/check-patch-registry.mjs --self-test` 验证登记与实现不一致时确实拒绝。
- **假绿机制（只看文本在场或判据可绕过）**：
  1. `scripts/check-release-gates.mjs@4b511359` 的接线断言是 `text.includes(<门禁文件名>)`——门禁名出现在**注释**里即算「已接线」；`scripts/check-gate-skips.mjs:77`/`:49` 同样按正则扫文本（`{ script: '...'` 与 `["'/\\]check-*.mjs`）。
  2. 聚合入口的 SKIP 统计只认 `SKIP=`（`scripts/check-release-gates.mjs:701#expect=const%20m%20%3D%20%2FSKIP%3D(%5Cd%2B)%2F.exec((r.stdout%20%7C%7C%20'')%20%2B%20(r.stderr%20%7C%7C%20''))`），漏掉 `SKIP(#n)` 形态 → 见可疑点 2。
  3. `scripts/check-browser-syntax-floor.mjs --self-test` 只证「判据能判红」，不扫本次产物；本仓 PR static 已不调用它，产物合规仍在两条链上验。
  4. `scripts/check-build-parallel-cap.mjs` 只约束 5 个文件的**源码文本**，`-T0\b` 正则漏 `-T$(nproc)`/`-T"$N"`/`-P`，gradle 并行度不在判据内（评审 I-11）。
  5. `scripts/check-contract.mjs#collectConsumedSlots@2c28ea38` 的版本钉只读 `peerDependencies` + `devDependencies`，`dependencies` 不在判据内（评审 I-10）→ `host-web-compat` 打绿但覆盖面为空。
  6. `scripts/check-plugin-tests.mjs:35`/`:35` 对「无 test 目录/无测试文件」的插件只 WARN；`scripts/check-kotlin-test-count.mjs` 可被整类删除绕过（可疑点 1）——两条同族「删掉即判绿」。
  7. `scripts/check-perf-instrumentation.mjs` 无快照时只计 SKIP（CI 常态如此），A1 面靠两条链的 `--require` 兜。
- **门禁自身的自检（`--self-test`）覆盖**：33 个 `check-*.mjs` 中 **11 个**真支持 `--self-test`（`scripts/check-api-route-auth.mjs` / `scripts/check-boot-budget.mjs` / `scripts/check-browser-syntax-floor.mjs` / `scripts/check-build-chain-abort.mjs` / `scripts/check-build-parallel-cap.mjs` / `scripts/check-code-map.mjs` / `scripts/check-combo-cache.mjs` / `scripts/check-kotlin-comments.mjs` / `scripts/check-kotlin-test-count.mjs` / `scripts/check-snapshot-builder-output.mjs` / `scripts/check-strip-noop.mjs`），其中 `scripts/check-browser-syntax-floor.mjs:700#expect=%2F%2F%20%E6%89%BE%E5%88%B0%20tgt%20%E7%9A%84%E8%B5%8B%E5%80%BC%E8%A1%8C%EF%BC%9B%E8%AF%A5%E8%B5%8B%E5%80%BC%E5%BF%85%E9%A1%BB%E6%BA%90%E8%87%AA%E6%9A%82%E5%AD%98%E8%B7%AF%E5%BE%84%EF%BC%88degradeStaged%20%2F%20degrade-src%EF%BC%89%E3%80%82` 是六向自证（反向必红 / 正向必绿 / 载荷不触发 / 工具链在场 / marker 保全 / 两链接线反回归），`scripts/check-code-map.mjs` contains 17 self-test cases, including in-range content mismatch, moved-anchor and ambiguous-basename controls. `scripts/check-release-gates.mjs` 与 `scripts/check-perf-instrumentation.mjs` **只在自己的注释里提到** `--self-test`（后者是去跑依赖脚本 `scripts/perf/count-compose.mjs --self-test`），本身没有自证模式——即这两条门禁的判别力无自证。本仓 PR static 现在只显式自测 `scripts/check-added-secrets.mjs`；compile 被 `.kt` 差异触发时保留既有 snapshot-decode 与 native-linux-loader 自测，其他自测按实际构建执行点或手动命令复核，不能再从旧 static 清单推断。

- 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说聚合入口「`--list` 现数，当前 17 项」，源码 `scripts/check-release-gates.mjs:105#expect=const%20GATES%20%3D%20%5B`（`GATES` 数组）是 27 项（同仓 `docs/AGENTS/build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 写的是 27 项，两份文档自相矛盾）。
- 历史：协同仓与本仓的行尾漂移已不影响当前构建。
- Resolved: `scripts/check-code-map.mjs` remains registered in the aggregate gate and both APK build chains. APK PR static no longer runs the map gate; coordination CI remains outside this APK-specific map gate.

```mermaid
flowchart TD
  P1["PR 或 push main"] --> CI1["pr-gate static 增量机密扫描"]
  P1 --> CP1["changes 路径筛选自测与事件检测"]
  CP1 --> CP2{"本次差异含 .kt 路径"}
  CP2 -->|"true"| CP3["compile 原内部步骤 编译单测与既有自测"]
  CP2 -->|"false"| CP4["跳过整个 compile"]
  CP1 -->|"事件或范围非法"| CP5["changes exit 2 不输出选择结果"]
  P1 --> CI2["维护提示 推理回归 不变"]
  CI1 --> S1["完整 Git 历史 checkout 与 Node 24"]
  S1 --> S2["扫描器 self-test"]
  S2 --> S3["按事件提交范围只读文本新增行"]
  S3 --> S4{"范围有效且无机密"}
  S4 -->|"是"| S5["exit 0"]
  S4 -->|"命中"| S6["exit 1 只报路径行号类型"]
  S4 -->|"范围缺失或非法"| S7["exit 2 不回退全树"]
  L1["本地链 build-apk-013.ps1"] --> G1["注入前门禁段"]
  C2["云端链 build-snapshot-013 归档与自检"] --> G2["build-apk.mjs 注入前门禁"]
  G1 --> I1["逐 ABI 注入 降级 combo 预计算"]
  G2 --> I1
  I1 --> G3["注入后门禁段 产物级断言"]
  G3 --> G4["指纹对账 与 gradle 打包"]
  G4 --> Z1{"任一 ABI 被拒"}
  Z1 -->|"是"| Z2["整链 exit 1 不交付"]
  R1["发布链 build-release.ps1"] --> R2["git 干净 加 聚合入口 --run --require"]
  R2 --> R3["手工快照注入 与 插件哈希对账"]
  R3 --> R4["注入后门禁复跑 再 gradle"]
  R4 --> R5["SKIP 必须为 0 否则中止组装"]
```

#### B03 设备验收套件（CDP 与 adb 面）


- **一句话**：装完机之后，把「页面里能不能用、跨层状态有没有真收敛」逐条断言出来的设备侧套件，外加 5 个部署 / 冒烟脚本；除 `scripts/verify-client-plugin-fail-recovery.mjs`（唯一带 adb 用户级原语：`uiautomator dump` / `screencap`，见下方能力边界对照）外，其余都不点屏幕、不截图。
- **入口/触发**：人手动执行，无 CI 接入（`.github/workflows/pr-gate.yml` 里没有任何一条引用）。三类触发：① 发布前设备门禁（两台模拟器两个朝向 + arm64 真机）；② S-12 双 ABI 重出包后的回归（`coord:docs/0.14.1-REVIEW-CHECKLIST-PROGRESS.md:76`）；③ 改 UI 可见行为后的开发循环。跑之前必须先过 `docs/AGENTS/emulator-test-protocol.md:39-53` 的前置检查（设备在线、`.snapshot-fingerprint` 在场且 `.snapshot-transaction` 不在场、应用在前台、a11y 通道在线）。
- **运行顺序**：**没有编排者**——每个套件都是一个独立 Node/PowerShell 进程，跑完只打印 PASS/FAIL 计数并把控制权（退出码）交回操作者；谁先跑谁后跑由人决定，`device-smoke.ps1` 是唯一有内部顺序的（T0 → T1 → T2，`scripts/device-smoke.ps1:9,14,19`）。硬约束是**逐个单独跑**：devtools socket 是「每个 app 进程一个」的 `webview_devtools_remote_<pid>`，而宿主侧只有 `tcp:29225` 一条转发，两个套件并跑会互相抢同一条 forward；且每个套件在启动那一刻就把 ws URL 固定下来（`verify-webview-015.mjs:6,79`、`verify-browser-host.mjs:4`、`verify-browser-panel.mjs:12`），套件运行中只要页面重载或应用重启，旧 target 即失效。
- **嵌套与线程**：套件侧最多 3 层 —— ① `node scripts/verify-*.mjs`（进程入口）→ ② `Runtime.evaluate` 经 WebSocket 发到 WebView 渲染进程（`verify-webview-015.mjs:97-103`）→ ③ 页面里调 `window.androidBridge.*` 进 `@JavascriptInterface`，壳侧再用 `onMain` 把工作搬到主线程（`BrowserHost.kt#viewportOp@5c48ac92-1673`：`CountDownLatch.await(2s)`，超时返回 null → JSON 里出现 `available:false` + `main-thread-timeout`）；两处 `BrowserHost.kt#showPayload@bfaa29a3,1391` 的导航等待预算是 8s。adb 面是同步阻塞的 `spawnSync`（`verify-state-sync.mjs:30#expect=*%20%E9%9D%99%E9%BB%98%E6%94%B9%E6%8C%87%E5%88%B0%20B%E3%80%82%E5%B9%B6%E8%A1%8C%E8%B7%91%E4%B8%A4%E5%8F%B0%E8%AE%BE%E5%A4%87%E6%97%B6%EF%BC%8CA%20%E7%9A%84%E5%90%8E%E7%BB%AD%20CDP%20%E8%A7%A3%E6%9E%90%E4%BC%9A%E8%BF%9E%E5%88%B0%20B%20%E4%B8%94**%E4%B8%8D%E6%8A%A5%E9%94%99**%EF%BC%88%E6%8B%BF%E5%88%B0%E4%B8%80%E4%B8%AA%E5%90%88%E6%B3%95%20ws%EF%BC%89%E3%80%82`、`verify-engine-log-copy.mjs:30`），会卡住 Node 事件循环。CDP 求值本身是异步 await，不占线程；壳侧真正的执行落在应用主线程（服务回调 / Binder 回调只在 a11y 与 Shizuku 侧出现，与本块无直接调用链）。
- **耦合**：`window.androidBridge`（套件读壳侧真源的唯一入口，`verify-state-sync.mjs:107,122,132,142,151`）；`BrowserHost.kt` 的 `statusJson/show/hide/bounds/viewport/identity/close` 与 `pageGeneration` 代次字段（`verify-browser-host.mjs:70-185` 全程按这些字段判）；`browserHostShow` 的入参解析 `showPayload`（`BrowserHost.kt#dropWorkspace@a5441aaa-394`，只认 `url`/`session`）；虚拟屏的 `vdisplayStatus.screens[]/viewers[]/presenting/selected` 与 `viewerId: 'files-sidebar'`（`verify-vdisplay-viewer.mjs:81,142,161`）；DOM 锚点 `data-dsh-mobile-form` / `data-dsh-frame` / `data-dsh-mobile-topbar` / `data-conversation-header-corner` / `data-testid="vdisplay-stage"` / `data-sidebar-right-expand`（`verify-webview-015.mjs:11-19`、`verify-vdisplay-viewer.mjs:106,137`）；`window.__dshBack` / `__dshBackDepth` / `__dshBackKinds` / `dshBackBridge`（`verify-webview-015.mjs:60-73`）；偏好文件与键 `shared_prefs/dsh_settings.xml`（`immersive_mode`，`ShellState.kt:38-39`）、`shared_prefs/dsh-overlay.xml`（`enabled`，`OverlayController.kt:22-23`）、`shared_prefs/dsh_prefs.xml`（`dev_log_enabled`，`MainActivity.kt:2825#expect=private%20const%20val%20KEY_DEV_LOG%20%3D%20%22dev_log_enabled%22`）；系统真源 `appops MANAGE_EXTERNAL_STORAGE` / `SYSTEM_ALERT_WINDOW`、`settings secure enabled_accessibility_services`（`verify-state-sync.mjs:106,118,150`）；`/data/data/<pkg>/files/engine.log` 与其世代后缀（`verify-engine-log-copy.mjs:28,49-53`）；`scripts/golden/session-golden.json` ↔ `scripts/golden/last-run.json`（后者被 `device-smoke.ps1:24` 每次运行覆盖，且是**受版本控制的文件**）。
- **关键坐标**：`scripts/verify-webview-015.mjs:6`（`const [, , wsUrl] = process.argv` 位置参数，无名字校验）、`scripts/verify-state-sync.mjs:244`（`if (WS && !force) return WS`——传 `--ws` 即永久短路 target 重解析）、`scripts/verify-state-sync.mjs:247`（`pidof` + `forward tcp:29225 localabstract:webview_devtools_remote_<pid>`）、`scripts/verify-browser-host.mjs:55-64`（唯一按 URL 在 `/json/list` 里重解析 target 的实现）、`scripts/verify-browser-panel.mjs:66-73`（多页签项只有 1 页时显式 SKIP）、`scripts/verify-vdisplay-viewer.mjs:165-169`（全套件唯一一条 adb 系统读 `dumpsys display`）、`scripts/verify-vdisplay-float.mjs:75-83#expect=const%20bad%20%3D%20await%20callBridge(%27window.androidBridge.setVdisplayScale(0.123)%27)`（非法档位判定，见可疑点 1）、`scripts/deploy-device.ps1:31`（调不存在的 `..\web-restart.ps1`）。
- **不变量**：（1）设备在线**且应用在前台**——后台会让 `/json/list` 为空或 `fetch failed`，`verify-state-sync.mjs:246` 与 `verify-browser-host.mjs:58` 都会把它报成断言失败。（2）快照刷新未在跑（`.snapshot-fingerprint` 在场 + `.snapshot-transaction` 不在场）；违反时不只是假失败——`verify-state-sync.mjs:161` 的 `am force-stop` 撞上坑 37（`docs/AGENTS/gotchas.md:75#expect=Select-String%20-Path%20app%2Fsrc%2Fmain%2Fjava%2Fcom%2Fdsharnessmobile%2Fshell%2FConsoleActivity.kt%20-Pattern%20%27webChromeClient%7ConConsoleMessage%27`：看门狗用半解压运行时拉引擎，用户 settings 被剪成出厂模板）。（3）同一时刻只有一个套件持有 29225 转发，且跑前重建 target（pid 随重启变）。（4）被测包必须是 debug 包：`MainActivity.kt:1656#expect=if%20(debuggable)%20android.webkit.WebView.setWebContentsDebuggingEnabled(true)` 只在 `debuggable` 时开 `WebView.setWebContentsDebuggingEnabled(true)`，release 包没有 devtools socket，整套 CDP 面直接不可用。（5）页面加载成功且是主页面——所有桥断言读 `window.androidBridge?.x`，连到隔离页或白屏页时静默返回 `undefined`。（6）vdisplay 两套件需要 Shizuku 已注册（viewer 全链、float 第 5 步）。
- **症状 → 排查**：
  1. **一批桥断言同时读成 `undefined` / `false`**（`verify-webview-015` 的 `:21-23` 与 `:60-76` 整批连红）→ 九成是连错 target 不是回归。查 `adb shell "cat /proc/net/unix | grep webview_devtools"`、`adb forward --list`、`curl -s http://127.0.0.1:29225/json/list`；主页面 target 的 `url` 应是引擎 Web UI，隔离浏览器页是 `https://example.com/` 之类。grep `webview_devtools_remote_`。
  2. **`verify-state-sync` 的重启类用例（ST-02 / ST-10 / ST-11）恒报「未收敛」，其余全绿** → 先看命令行是不是带了 `--ws`（`:244` 短路重解析，force-stop 后旧 ws 必然连不上，却被渲染成业务未收敛）。
  3. **断言返回 `null`，或 status JSON 里 `available:false` + `reason:"main-thread-timeout"`** → 是壳侧主线程 2s 预算超时（`BrowserHost.kt#viewportOp@5c48ac92-1673`），未开始的主线程任务会取消。已开始的同步任务仍可能执行完毕，按请求日志和实际页面核对后再判。
  4. **vdisplay 套件第一步就红** → 读 `vdisplayStatus()` 的 `code`：`shizuku-not-running` / `shizuku-not-ready`（`ShizukuProbe.kt:77`、`app/src/main/java/com/dsharnessmobile/shell/ShizukuTransport.kt:115#expect=val%20valid%20%3D%20runCatching%20%7B%20binder.pingBinder()%20%7D.getOrDefault(false)`、`VdisplayController.kt:462#expect=val%20bound%20%3D%20ShizukuTransport.ensureBound(appContext)`）是前置不满足，不是回归；`adb shell dumpsys accessibility | grep -A2 "Bound services"` 与 Shizuku App 状态一起确认。
  5. **`verify-state-sync` 首跑部分红、复跑全绿** → 先清 uid-mode appop 残留（`adb shell appops set --uid <op> default` + `appops reset --uid com.dsharnessmobile.shell`）并重设 a11y 服务（坑 46，`docs/AGENTS/gotchas.md:105#expect=%E5%90%8C%E7%90%86%20Windows%20%E7%9A%84%20%60tar%60%20%E6%98%AF%20GNU%20%E7%89%88%EF%BC%8C%2A%2A%E8%AF%BB%E4%B8%8D%E4%BA%86%20APK%EF%BC%88zip%EF%BC%89%2A%2A%EF%BC%8C%E6%8A%A5%20%60does%20not%20look%20like%20a%20tar%20archive%60%20%E5%90%8E`）；两条都在 `docs/AGENTS/emulator-test-protocol.md:57-58` 有原文。
- **可疑点**：
  1. 已证实：`scripts/verify-vdisplay-float.mjs:75-83#expect=const%20bad%20%3D%20await%20callBridge(%27window.androidBridge.setVdisplayScale(0.123)%27)` 的「非法档位必须被拒」是**永久假通过 + 顺手改设备状态**。链路：`setVdisplayScale(0.123)` → `VdisplayPrefs.setScale` 用 `coerceIn(0.4, 1.0)` 把值钳成 0.4 存盘（`VdisplayController.kt:1491#expect=.edit().putFloat(KEY_SCALE,%20value.coerceIn(0.4,%201.0).toFloat()).apply()`）→ 返回的 `VdisplayPrefs.scale()` 是**数值 0.4**（`MainActivity.kt:2129#expect=onSetVdisplayScale%20%3D%20%7B%20value%20-%3E%20VdisplayPrefs.setScale(this,%20value)%3B%20VdisplayPrefs.scale(this)%20%7D,`），既不是 `true` 也不是 `{ok:true}` → 脚本走 `else` 分支打印 `PASS 非法档位被拒 → rejected`。而第 3 步之后**没有任何还原**（对比第 1、2 步都有还原），设备档位就停在 0.4（默认 0.75），后续所有 vdisplay 用例的几何随之变化。影响：断言假绿 + 跨轮设备状态漂移。
  2. 已证实：`scripts/verify-browser-panel.mjs:123-128` 用 `browserHostShow({..., newTab:true})` 声称建多页签，但 `showPayload`（`BrowserHost.kt:932#expect=private%20fun%20showPayload(raw%3A%20String%3F)%3A%20Pair%3CString%3F%2C%20String%3F%3E%20%7B`）只解析 `url` 与 `session`，`newTab` 是**死参数**（`newTab` 只在 `openControlPage` `BrowserHost.kt:1932#expect=val%20wantsNewTab%20%3D%20args.optBoolean(%22newTab%22%2C%20false)` 被读）；脚本结尾（`:137-138` 打印 PASSED）也不调 `browserHostClose`，于是留下两个隔离页签常驻。影响：与可疑点 1 叠加——`/json/list` 变成多 target，而 `verify-state-sync.mjs:248-250` 与 `verify-webview-015.mjs:3-4` 的取值规则都是「取第一个 target」，取错即整批桥断言假红。同结论见 `coord:docs/COMPAT-REVIEW-0.14.0-2026-09-19.md:453`（M4）。
  3. 已证实：`scripts/verify-vdisplay-viewer.mjs:2` 与 `scripts/verify-vdisplay-float.mjs:4` 的头部都声称覆盖「多查看器仲裁」，脚本内却没有任何第二查看器断言（全文只有一个硬编码 `viewerId: 'files-sidebar'`，`:161`/`:173`）。真正的仲裁在 `VdisplayController.attachViewerSurface` 的 `ViewerArbitration.decide(...) == Verdict.OCCUPIED` → `viewer-target-occupied`（`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt#attachViewerSurface@51602e35)%3A%20JSONObject%20%7B`），当前**没有任何套件打到这条路径**。
  4. 已证实（正则语义）/ 未证实（真实 dump 文本形态）：`scripts/t0-check.ps1:14` 的禁用判定写成 `"shell-termux[sS]{0,200}?disabled:s*true"`——`s*` 是「零个或多个字母 s」，疑似想写 `\s*`。于是只有 `disabled:true` 紧贴形态命中，任何带空白的 `disabled: true` 都会逃逸，T0 会对「shell-termux 被禁」假绿。修法一行：`disabled:\s*true`。
  5. 已证实：`scripts/deploy-device.ps1:31` 调 `Join-Path $PSScriptRoot "..\web-restart.ps1"`，两仓均无此文件（全仓只有 `docs/archive/orphan-scripts/web-restart.ps1`）→ 「部署完重启 dsh web」这一步静默失效（`$ErrorActionPreference = "Continue"` 吞掉 `&` 的报错，脚本仍以正常语义结束）。另一条同族：`scripts/device-smoke.ps1:14` 的 T1 依赖设备上手放的 `/data/data/com.termux/files/home/run-t1.sh`，该文件两仓都不存在 → 干净设备上 T1 不可复现。

| 套件 | 验什么 | 连接方式 | 参数约定 | 已知假失败陷阱 | 依赖 |
|---|---|---|---|---|---|
| `scripts/verify-webview-015.mjs` | 移动形态 DOM 锚点、顶栏 / 抽屉 / corner 座位、桥方法增删（`openPathChooser` 在场，`downloadDebugLogs`/`pickImage`/`pickFilePath` 已退役）、@ 菜单无注入杂项、7 项 polyfill 活性 + 迭代器助手、全部内联脚本可解析、`window.__dshBack*` 返回层栈在场并能消费、`getImmersiveMode` 在场（39 条断言） | 操作者先建好 `adb forward tcp:29225 localabstract:webview_devtools_remote_<pid>`，再 `curl /json/list` 取 ws，**positional** 传进脚本；脚本自己不再解析 target | `node scripts/verify-webview-015.mjs <ws-url> [--wide]`；`--wide` 是**位置无关的 flag**（`process.argv.includes`，`:7`），但必须排在 ws 之后——排前面会被当成 ws | ① 连到隔离页 / 旧 target → 桥断言整批假红；② 竖屏加 `--wide`（或反之）会把形态类断言判反；③ 页面重载 → ws 静默关闭，60s 全局超时兜底（`:114`）；④ 断言顺序自带副作用（打开 @ 菜单、点抽屉），所以层栈类断言不绑定初值（`:61-62`）；⑤ **只断言内联脚本**（`:51-53` 显式排除 `src`），外部模块脚本加载失败测不出来（`coord:docs/0.14.1-preview-LEGACY-AND-PERF.md:436` 同样登记） | debug 包 + 应用前台 + 引擎页面已渲染；不需要 Shizuku、不需要 adb（除建 forward） |
| `scripts/verify-state-sync.mjs` | 跨层状态同步「只改外部真源」用例集：ST-01 all-files-access、ST-02 overlay-enabled、ST-10 immersive-mode、ST-11 dev-log-enabled、ST-12 a11y 控制通道；每条都 on/off 双向，共 10 次断言 | 自己用 adb 解析：`pidof <pkg>` → `forward tcp:29225 localabstract:webview_devtools_remote_<pid>` → `/json/list[0]`（`:243-251`）；真源改写全走 `adb shell` / `run-as` | `node scripts/verify-state-sync.mjs --serial <s> [--pkg <p>]`；**绝对不要传 `--ws`**（`:244` 短路重解析）；另有 `--self-test` 桩驱动（含 1 条故意失败样本） | ① 传了 `--ws` → 重启类用例恒「未收敛」；② uid-mode appop 残留 → 稳定判红；③ a11y 僵尸标记（坑 46）→ ST-12 判红；④ 应用被挤到后台 → `fetch failed`；⑤ 跑在快照刷新期间会 `am force-stop` 撞坑 37（破坏性，不只是假失败）；⑥ 中途崩溃时 `finally` 的还原（`:302-308`）可能没跑完，留下 a11y 关闭 / 权限关闭 | 应用可 force-stop 与重启（快照刷新期禁跑）；a11y 用例需无障碍通道；ST-01/02 依赖设备 appops 可写（模拟器可，部分真机受 ROM 限制） |
| `scripts/verify-browser-host.mjs` | 隔离浏览器宿主生命周期与隔离性：初始态 `available/created/visible`、可信舞台 bounds、回环 URL 必须 `unsupported-url`、`https://example.com` 建面并可见、隔离 target 不在 `window.androidBridge`（无桥）、hide 语义、视口档 `phone-portrait` 的 CSS 视口 ±1/±2 与宽高比、host 上报视口 == 页面实测、`linux-desktop` 身份档（UA / platform / maxTouchPoints / screen / media query）、身份与视口复位 | 只吃 ws：**positional**；target 列表从 ws 的 host 反推 `http://<host>/json/list`（`:49-52`），并**按 URL 重解析**（`:55-64`，唯一做对的实现） | `node scripts/verify-browser-host.mjs <main-webview-cdp-ws-url>` | ① 起始不 close 上一次的宿主会污染初始态断言（脚本自己在 `:70` 先 close）；② 分辨率变化会重建隔离 WebView → 必须按 URL 重解析，用固定 ws 必红；③ 首次 renderer 导航可能晚于固定间隔，脚本已改成轮询 native status（`:85-97`），仍红时先看是不是慢启动；④ 视口高度有 1/factor 的 letterbox 取整误差（`:126-141` 已放宽到 ±2 并加宽高比锁）；⑤ 跑完会**留下一个 created=true 的宿主**（只 hide + 复位视口，不 close），是下一套件 target 名单的污染源 | debug 包 + 外网可达（依赖 `https://example.com`）；不需要 Shizuku、不需要 adb（除建 forward） |
| `scripts/verify-browser-panel.mjs` | 面板与多页签语义：关闭即销毁（`created=false` 且页签清零）、页签列表可读、hide/show 保活（`pageGeneration` 不变）、不可达主机的错误页（`loadState=error` 且 `reason=load-error:<code>` 或 `title=ERR_*` 至少一个在场）、跨会话互不占用（A/B 各开一页 + `ownerSessionId` 跟随最后下推会话） | 只吃 ws：**positional**（`argv.find(x => x.startsWith('ws://'))`，`:12`）；`--serial` 被解析后 `void SERIAL` 丢弃（`:14-15`），纯摆设 | `node scripts/verify-browser-panel.mjs <ws> [--serial <s>]` | ① 多页签项在只有 1 页时**显式 SKIP**（`:66-73`），且脚本用来建多页的 `newTab:true` 是死参数（见可疑点 2）→ 覆盖面被高估；② 错误页用例要等 25s（`:103`），DNS 慢会假红；③ 结尾不 close，留两个隔离页签；④ 桥调用统一写成 `window.androidBridge.<m>.call(window.androidBridge, ...)`（`:37`），与其它套件的 `?.` 调用风格不同，桥面改名时是另一套报错形态 | 同 `verify-browser-host`；错误页用例需能解析出「不可达主机」（`no-such-host.invalid`） |
| `scripts/verify-vdisplay-viewer.mjs` | 虚拟屏查看器两相契约：A 基线（`real` 恒不可镜像且带 reason、`displayId=0`）、B 创建（`active` 且 `displayId != 0`）、C1 收起态**不得被程序自动展开**且舞台不可见、C2 手动展开后 stage 挂载 + `viewers[].presenting=true`、D `vdisplaySelect('real')` 必拒 `screen-not-selectable` 而虚拟屏必收敛、E 关闭查看器后 display 仍 `active`（再 `dumpsys display` 复核 `type VIRTUAL`）、F 重开重挂、G 销毁（或 `--keep` 保留） | 主 ws **必须是 `--ws`**（靠路径解析页面 DOM 与舞台矩形）；adb 只用于 E 步的 `dumpsys display` 复核，且**只在给了 `--serial` 时执行**（`:61-65`，否则打印 skipped） | `node scripts/verify-vdisplay-viewer.mjs --ws <ws> [--serial <s>] [--keep]` | ① 传成 positional（`node x.mjs <ws>`）→ 直接用法错误退出，不是「跑通了」；② 不给 `--serial` 时 E 步的 dumpsys 复核被静默跳过，报告仍是 PASS（覆盖度低于看起来的样子）；③ Shizuku 未注册 → B 步 `fail()` 抛错，**退出码是 1 不是 2**（见漂移 1），与真回归同形；④ C1 早期版本无条件等 stage 挂载，会把正确实现判成回归（`:97-104` 有历史注记），改动这块前先读那段注释；⑤ 头部声称的「多查看器仲裁」并未实现（可疑点 3） | Shizuku 已注册且 UserService 已绑定（`vdisplayStatus().ok=true`）；屏幕上限 `MAX_VIRTUAL_DISPLAYS = 1`（`VdisplayController.kt:40`），设备上已有别的虚拟屏会走幂等分支；a11y / 系统设置页可能被 Shizuku 拉起，会干扰同轮的别的用例 |
| `scripts/verify-vdisplay-float.mjs` | 虚拟屏设置检查覆盖旧浮窗桥移除、`setVdisplayScale` 0.5/0.75/1 三档收敛并还原、非法档位不被采纳、选择器置灰（`real.selectable=false` 且带 reason）、`forceDestroyVdisplay` 幂等可达 | 只吃 ws：**必须 `--ws`**；`--serial` 被解析后 `void SERIAL` 丢弃（`:18`），无 adb 调用 | `node scripts/verify-vdisplay-float.mjs --ws <ws> [--serial <s>]` | ① 非法档位项是永久假通过且会改设备档位（可疑点 1）；② 浮窗 / 档位返回的是**裸值**（boolean / number）而非 `{ok:true}`，脚本用 `readBool` / `readNum` 兼容两种形态（`:43-44`），桥面若改回对象形态不会红只是读法变了；③ 第 5 步 `forceDestroyVdisplay` 内部会调 `status()`（`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt#forceDestroy@70bceedf`），Shizuku 未就绪时 `ok=false` → 该步必红，因此**这个套件也需要 Shizuku**，但头部注释没写 | Shizuku 已注册（第 5 步）；前四步纯偏好读写，不需要设备特权 |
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
| `verify-vdisplay-float.mjs` | 全部：浮窗桥移除与档位的 get/set 往返、`screens[].selectable/reason`、`forceDestroyVdisplay` | 无（`--serial` 被丢弃） | 无 |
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
app/src/androidTest/java/com/dsharnessmobile/shell/StartupCredentialModeDeviceTest.kt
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
app/src/main/aidl/com/dsharnessmobile/shell/ICuaEditGate.aidl
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/AndroidFocusedEditor.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/FocusedTextEdit.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeControlDispatcher.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeA11yExecution.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeAccessibilityPlatform.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativePlatformFacts.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/CuaRuntimeStatus.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuFacts.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeShizukuExecution.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeRawTreeJson.kt
app/src/main/java/com/dsharnessmobile/shell/nativecontrol/NativeImageResult.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/FocusedTextEditTest.kt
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
plugins/dsh-android-phone-control/cua-rc2/stage.mjs
plugins/dsh-android-phone-control/cua-rc2/index.mjs
plugins/dsh-android-phone-control/cua-rc2/virtual.mjs
plugins/dsh-android-phone-control/cua-rc2/production.mjs
# 仅 RC2 生成树存在的精确编译输入。
glob:plugins/dsh-android-phone-control/src/android-cua.mjs
glob:plugins/dsh-android-phone-control/src/android-cua-production.mjs
glob:plugins/dsh-android-phone-control/src/virtual.mjs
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
dsh-client-ui-responsive/src/client/models/model-menu.ts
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
scripts/patches/data/session-delete-staging.mjs
scripts/patches/data/incoming-workspace-delete.mjs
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
scripts/patches/data/chat-navigation-reuse.mjs
scripts/patches/data/conversation-input-dock.mjs
scripts/patches/data/conversation-partial-stop.mjs
scripts/patches/data/chat-flow-window.mjs
scripts/patches/data/draft-persistence.mjs
scripts/patches/data/history-page-budget.mjs
scripts/patches/data/session-stop-handles.mjs
scripts/patches/data/streaming-markdown-budget.mjs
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
app/src/main/java/com/dsharnessmobile/shell/EngineDocumentGeneration.kt
app/src/main/java/com/dsharnessmobile/shell/ForegroundPageRecoveryPolicy.kt
app/src/main/java/com/dsharnessmobile/shell/LegacyWebDocumentPresence.kt
app/src/main/java/com/dsharnessmobile/shell/ForegroundEngineBoot.kt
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
app/src/test/java/com/dsharnessmobile/shell/ForegroundEngineBootTest.kt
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
scripts/patches/data/android-quote-placement.mjs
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
app/src/main/java/com/dsharnessmobile/shell/ManagedCuaPresetMigration.kt
app/src/main/java/com/dsharnessmobile/shell/EngineCookieInjection.kt
app/src/main/java/com/dsharnessmobile/shell/ReverseMigration.kt
app/src/main/java/com/dsharnessmobile/shell/SnapshotRefreshStage.kt
app/src/main/java/com/dsharnessmobile/shell/EngineService.kt
app/src/main/java/com/dsharnessmobile/shell/EngineProbe.kt
app/src/main/java/com/dsharnessmobile/shell/LiveProbe.kt
app/src/main/java/com/dsharnessmobile/shell/WatchdogV2.kt
app/src/main/java/com/dsharnessmobile/shell/LogCollector.kt
app/src/main/java/com/dsharnessmobile/shell/LogEventBuffer.kt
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
app/src/main/java/com/dsharnessmobile/shell/PhoneChannelHealth.kt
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
app/src/main/java/com/dsharnessmobile/shell/PhoneControlCua.kt
app/src/main/java/com/dsharnessmobile/shell/PhoneSettingsPanel.kt
app/src/main/java/com/dsharnessmobile/shell/SettingsTarget.kt
app/src/main/java/com/dsharnessmobile/shell/SettingsVirtualLaunch.kt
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
app/src/main/java/com/dsharnessmobile/shell/CameraCaptureRoute.kt
app/src/main/java/com/dsharnessmobile/shell/PathOpen.kt
app/src/main/java/com/dsharnessmobile/shell/ExternalLinks.kt
app/src/main/java/com/dsharnessmobile/shell/ConfigTransfer.kt
app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt
app/src/main/java/com/dsharnessmobile/shell/VdisplayHost.kt
app/src/main/java/com/dsharnessmobile/shell/VdisplayLetterbox.kt
app/src/test/java/com/dsharnessmobile/shell/VdisplayLetterboxTest.kt
app/src/main/java/com/dsharnessmobile/shell/VirtualDisplayProbe.kt
app/src/androidTest/java/com/dsharnessmobile/shell/VdisplayProbeTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/ShizukuReconnectTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/SnapshotAtomicRecoveryTest.kt
app/src/androidTest/java/com/dsharnessmobile/shell/SnapshotResidueOwnershipTest.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt
app/src/main/java/com/dsharnessmobile/shell/BrowserCallWindow.kt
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
app/src/main/java/com/dsharnessmobile/shell/TaskLiveNotification.kt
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
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeUseReceiptTest.kt
app/src/test/java/com/dsharnessmobile/shell/nativecontrol/NativeVdisplayExecutionTest.kt
plugins/dsh-android-bridge/src/native-shared-bridge.ts
plugins/dsh-android-bridge/src/shared-notifications.ts
plugins/dsh-android-browser/src/tools.ts
plugins/dsh-android-browser/src/index.ts
plugins/dsh-android-browser/src/contract.ts
plugins/dsh-android-browser/src/tier.ts
plugins/dsh-android-browser/src/facts.ts
glob:plugins/dsh-android-browser/test/*.mjs
plugins/dsh-android-file-open/src/camera-handoff.ts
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
scripts/build-snapshot-inputs.mjs
scripts/make-snapshot.sh
scripts/inject-all.py
scripts/snapshot_archive.py
scripts/snapshot_desktop_payload.py
scripts/lib/snapshot-slim.mjs
scripts/lib/snapshot-archive.mjs
scripts/snapshot-storage.test.mjs
scripts/test_android_snapshot_archive.py
scripts/test_android_snapshot_desktop_payload.py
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
# issue #1074 / #1185 归档退出码、失败清理、内容校验和新旧字节对照（L1）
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
- [K01] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:15` 说 WebUiChrome.kt 的职责是「沉浸式/剪贴板/常亮/主题推送（真源统一走 ShellState）」，源码里剪贴板/常亮/主题推送三组只有定义、无调用点（WebUiChrome.kt:37/54/94），生效面是 `MainActivity.kt:2289#expect=internal%20fun%20copyTextNative(text%3A%20String)%3A%20Boolean%20%7B`、`MainActivity.kt:2533#expect=private%20fun%20keepScreenOn(enable%3A%20Boolean)%20%7B`、`MainActivity.kt:2345#expect=private%20fun%20pushSystemDark(view%3A%20android.webkit.WebView)%20%7B` 的私有副本。
- [K02] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说 `shellEnv()` 注入 `DSH_ADB_*`/`DSH_ADB_FULLACCESS`，源码 ```app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt:3257#expect=%2F%2F%200.14.0%EF%BC%9A%E5%86%85%E7%BD%AE%20adb%20%E9%80%80%E5%BD%B9%E2%80%94%E2%80%94DSH_ADB_*%20%E6%8E%88%E6%9D%83%E5%BF%AB%E7%85%A7%E4%B8%8D%E5%86%8D%E6%B3%A8%E5%85%A5%EF%BC%88%E5%BC%95%E6%93%8E%E4%BE%A7%E7%89%B9%E6%9D%83%E9%9D%A2%E6%94%B9%E7%94%B1%20Shizuku%20%E6%89%BF%E8%BD%BD%EF%BC%8C``` 注明 0.14.0 内置 adb 已退役、环境 map 里没有这两个键。
- [K02] 漂移：`docs/AGENTS/ARCHITECTURE.md:45` 说 WatchdogV2.kt 负责「boot 恢复用户同意状态」，源码该文件已无任何 Receiver（`ActivityManager`/`BroadcastReceiver`/`Intent`/`IntentFilter` 只剩零使用的 import，WatchdogV2.kt:3-8），BOOT_COMPLETED 处理在 `BootReceiver.kt:23-36`。
- [K02] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧行数表给 LogCollector.kt 记 332 行（2026-09-14 实测），现为 931 行；同表 EngineService.kt 记 201 行，现为 246 行。
- [K05] 漂移：`docs/AGENTS/ARCHITECTURE.md:68` 说 `DeviceControlService.kt` 是 1094 行、能力面到「屏幕范围执行点复查」为止，源码 `app/src/main/java/com/dsharnessmobile/shell/DeviceControlService.kt` 现场为 1333 行（`wc -l`），且含该表未列的虚拟屏窗口选择面 `rootProbe`/`WindowPick`（:353-434）与 browser*/vd*/sh* 分支（:634-664）。
- [K05] 漂移：`docs/AGENTS/ARCHITECTURE.md:65` 说 ShizukuProbe.kt 被 MainActivity、DeviceControlService、VdisplayController 依赖，源码零引用——`grep -rl ShizukuProbe app/src/main` 只命中 `app/src/main/java/com/dsharnessmobile/shell/ShizukuProbe.kt` 自身（main 与 test 均无其它引用）。
- [K05] 漂移：`docs/AGENTS/ACCESSIBILITY-API.md:101#expect=%7C%20%60MEDIA_PLAY_PAUSE%60%20%2F%20%60MENU%60%20%7C%2036%20%7C` 说 `MENU` / `MEDIA_PLAY_PAUSE` 为 API 36，源码 `app/src/main/java/com/dsharnessmobile/shell/GlobalActionCatalog.kt:33-34` 写 minSdk=31（SDK `api-versions.xml` 两个 android-36 平台均 `since="36"`，支持文档口径，影响见可疑点 2）。
- [K06] 漂移（历史，已收口）：旧 BRIDGE-API 副本称 ShizukuTransport/ShizukuUserService 是「固定 argv、16KB 输出上限；页面/引擎拿不到原始 binder 或任意 shell 面」（AIDL v1）；旧文档还按 `PROTOCOL_VERSION = 4` 叙述。现行源码是 `PROTOCOL_VERSION = 6`，且旧 `ShellOps` 交给引擎的任意 `sh -c` 面已随文件删除——`shExec` 只接受 Rust 词法放行的只读查询（`app/src/main/java/com/dsharnessmobile/shell/ShizukuUserService.kt:32#expect=const%20val%20PROTOCOL_VERSION%20%3D%206`、`native/phone-control-core/src/shell_policy.rs:38#expect=pub%20fn%20shizuku_query(command%3A%20%26str)%20-%3E%20bool%20%7B`）。
- [K07] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧行数表说 `VdisplayController.kt` 389 行、`VdisplayHost.kt` 177 行，源码 `app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt` 是 766 行、`VdisplayHost.kt` 是 214 行（`wc -l` 现场数）。
- [K07] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 与 `:195` 说页面桥面有 `vdisplayLaunchSettingsProbe`/`backProbe`，源码 `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt#setImmersiveMode@9a400752-351` 没有这两个方法（`sendBackProbe` 只有定义、无调用点，`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:871#expect=fun%20sendBackProbe(context%3A%20Context,%20args%3A%20JSONObject%3F%20%3D%20null)%3A%20JSONObject%20%7B`）；实际存在的 `vdisplaySelect`、`get/setVdisplayScale`、`forceDestroyVdisplay` 未列出。
- [K07] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧 manifest 表（`.AdbKeyboardService` 一行，该组件已删除）` 与 `历史 BRIDGE-API 副本（当前契约见§6 K04）` 说建屏 flag 是「公开 `PUBLIC|OWN_CONTENT_ONLY|SUPPORTS_TOUCH`」，源码 `VdisplayController.kt:542#expect=val%20flags%20%3D%20(FLAG_PUBLIC%20or%20FLAG_OWN_CONTENT_ONLY%20or%20FLAG_SUPPORTS_TOUCH%20or` 是 5 个（另含 `DESTROY_CONTENT_ON_REMOVAL`、`ROTATES_WITH_CONTENT`），且同文件 `:366-368` 的实测注释已写明 13+ 上 `FLAG_PUBLIC` 不生效。
- [K07] 漂移：`VdisplayController.ops()` 列的是 5 个 vd op（缺 `vdLaunchApp`/`vdInput`，且把只回 `unsupported` 的 `vdMoveTask` 列成支持），而引擎侧 `plugins/dsh-android-vdisplay/src/status.ts` 的 `VD_OPS` 是 7 个。旧分发器已删除，当前执行入口是 `NativeVdisplayExecution.execute`；面板读载荷里的 `ops` 时仍可能少报两条，需按新链复核。
- [K08] 浏览器导航、叠层和 Profile 策略的分工见 `docs/AGENTS/ARCHITECTURE.md:26#expect=%7C%20BrowserHost.kt%20%2F%20BrowserHostNavigationPolicy.kt`。职责按会话和标签页核对，已移除容易过期的文件行数说明。
- [K08] 漂移：`dsh-client-ui-responsive/src/client/mobile/`native-browser-presentation.ts:21#expect=%2A%20Android%20%E5%8E%9F%E7%94%9F%E8%A7%86%E5%9B%BE%E5%9C%A8%20DOM%20%E4%B9%8B%E9%97%A8`` 中的注释说明浮层遮挡。源码 `BrowserHost.kt:1640#expect=*%20%E5%8E%9F%E5%85%88%E8%BF%98%E6%9C%89%E4%B8%80%E6%9D%A1%20foreignViewer` 明写 foreignViewer 判定已随按会话隔离删除。
- [K09] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md:27-34` 说 OverlayService.kt 772 / OverlayHalo.kt 164 / OverlayPanel.kt 1217 / OverlayReport.kt 325 行，源码实测 `OverlayService.kt` 785 / `OverlayHalo.kt` 168 / `OverlayPanel.kt` 1222 / `OverlayReport.kt` 384（差 59 行正是块H 的 CompletionNotice 段）
- [K09] 漂移：`dsh-mobile-apk/docs/AGENTS/ARCHITECTURE.md` 与 `dsh-mobile-apk/docs/AGENTS/modules.md` 曾记「应答 POST /api/respond 全信封，approval value={sessionId,approvalId,outcome}；question 取消发 ok:false error cancelled」（两文档已重写，该原文不再存在；以下为源码实测口径），源码 `OverlayPanel.kt:831` 是 POST /api/$events/result、payload={args:{clientId,eventId,outcome}}，审批取值 allowed-once/rejected（`OverlayPanel.kt:614-617`）、提问跳过是 kind=rejected 加 error{name:UserQuestionError,code:cancelled}（`OverlayPanel.kt:917-923`）；同族过期注释仍在源码里：`OverlayPanel.kt:25#expect=class%20OverlayPanel%28private%20val%20svc`、`OverlayPanel.kt:487`、`OverlayLiveFeed.kt:205#expect=%2F%2F%200.13.8%20G1-2%EF%BC%88%E7%BC%BA%E9%99%B7%20B-2%EF%BC%89%EF%BC%9Aturn_end%20%E5%90%8C%E6%97%B6%E6%B8%85%E7%90%86%E8%AF%A5%E4%BC%9A%E8%AF%9D%E7%9A%84%E5%BE%85%E7%AD%94%2F%E5%BE%85%E5%AE%A1%E6%89%B9`
- [K09] 漂移：`dsh-mobile/docs/0.14.1-preview-OVERLAY-COMPLETION-CARD.md` 的 1.1 表说 OverlayService.kt 673 / OverlayPanel.kt 1046 / OverlayLiveFeed.kt 172 / OverlayHalo.kt 91 / OverlayTheme.kt 33 行，源码实测 785 / 1222 / 196 / 168 / 38；该详档被源码注释当准绳引用（`OverlayService.kt:108#expect=internal%20var%20pendingKind%20%3D%20%22%22%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%2F%2F%20%E5%BE%85%E7%94%A8%E6%88%B7%E5%A4%84%E7%90%86%E6%80%81%EF%BC%9Aquestion%20%2F%20approval%20%2F%20%E7%A9%BA%EF%BC%88updateBallOnly%20%E6%B4%BE%E7%94%9F%EF%BC%89`、`OverlayReport.kt:252`）
- [K09] 漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 说 flashStatus 在 `OverlayService.kt:676#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D`，源码该函数在 `OverlayService.kt:690#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E5%87%BA%E5%B1%8F%E6%B6%88%E5%A4%B1%E3%80%8D%EF%BC%9B%E5%9B%9B%E5%90%91%EF%BC%8C%E5%90%AB%E4%B8%8A%E4%B8%8B%E7%95%8C%EF%BC%89%E3%80%82`
- [K10] 漂移：
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md:70` 说 `NotifyCenter.kt` 834 行，源码（`wc -l`）是 1051 行。
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md:71` 说 `NotifyStore.kt` 287 行，源码是 537 行。
- [K10] 漂移：`docs/AGENTS/ARCHITECTURE.md` 模块表缺 `NotifySuppressQueue.kt`（0.14.1 新增，只在 `docs/AGENTS/modules.md:38#expect=%7C%20**SnapshotUserData.kt**%20%7C%20%E7%94%A8%E6%88%B7%E9%85%8D%E7%BD%AE%E4%BF%9D%E7%95%99%E3%80%81legacy%20backup%20%E4%B8%8E%E6%B4%BB%E5%8A%A8%E9%85%8D%E7%BD%AE%E4%BC%A0%E8%BE%93%20%7C%20%60prepareStagedSnapshot%60%20%E4%BF%9D%E7%95%99%20%60settings.yaml.imported%60%20%E5%B9%B6%E6%8A%91%E5%88%B6%E5%B7%A5%E5%8E%82%20reseed%EF%BC%9B%60configurationDocument%60%20%E9%80%89%E6%8B%A9%E7%9C%9F%E5%AE%9E%20web%20profile%20patch%EF%BC%9B%60exportConfiguration%2FimportConfiguration%60%20%E5%8E%9F%E5%AD%90%E6%9B%BF%E6%8D%A2%2F%E5%AF%BC%E5%85%A5%E5%A4%87%E4%BB%BD%EF%BC%8C%E6%97%A7%E5%85%B1%E4%BA%AB%20YAML%20%E4%B8%8D%E8%A6%86%E7%9B%96%E5%B7%B2%E8%BF%81%E7%A7%BB%20patch%EF%BC%9B%60retireReseededFactorySettings%60%20%E4%BB%85%E9%9A%94%E7%A6%BB%E5%B7%B2%E7%9F%A5%E7%A9%BA%E5%B7%A5%E5%8E%82%E6%A8%A1%E6%9D%BF%E3%80%82legacy%20backup%20%E4%B8%8D%E5%A4%8D%E6%B4%BB%E5%B7%B2%E8%BF%81%E7%A7%BB%20YAML%E3%80%82%20%7C` 有条目）。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/OverlayReport.kt:233-234` 注释说与 `notify-projection.ts` 的 `reportOutcomeLabel` 逐字同构，实际 `interrupted` 文案不同——`plugins/dsh-android-bridge/src/notify-projection.ts:68` 是「被中断（进程重启）」，`OverlayReport.kt:244` 与 `NotifyCenter.kt:1065#expect=manager.notify(` 是「被中断」。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/NotifyCenter.kt:152#expect=*%20%E8%BF%99%E9%87%8C%E6%B4%BE%E7%94%9F%E5%8F%96%E5%80%BC%EF%BC%8C%E8%AE%BE%E7%BD%AE%E9%A1%B5%E6%A0%87%E7%AD%BE%E5%90%8C%E6%BA%90%E4%BA%8E%E5%90%8C%E4%B8%80%E5%BC%A0%E8%A1%A8%E3%80%82` 注释指向 `OverlayService.kt:676#expect=try%20%7B%20wm.updateViewLayout%28v.parent%20as%20View%2C%20p%29%20%7D%20catch%20%28_%3A%20Exception%29%20%7B%7D` 的 `flashStatus`，实际在 `OverlayService.kt:690#expect=%2F%2A%2A%20%E6%8A%8A%2A%2A%E7%AA%97%E5%8F%A3%2A%2A%E5%9D%90%E6%A0%87%20clamp%20%E5%88%B0%E5%B1%8F%E5%B9%95%E5%86%85%EF%BC%88%E6%B2%BB%E3%80%8C%E6%8B%96%E5%87%BA%E5%B1%8F%E6%B6%88%E5%A4%B1%E3%80%8D%EF%BC%9B%E5%9B%9B%E5%90%91%EF%BC%8C%E5%90%AB%E4%B8%8A%E4%B8%8B%E7%95%8C%EF%BC%89%E3%80%82`。
- [K10] 漂移：`app/src/main/java/com/dsharnessmobile/shell/OverlayService.kt:1181#expect=%2A%20%E5%8F%82%E7%85%A7%20NotifyCenter.kt%3A605-606%20%E7%9A%84%E6%97%A2%E6%9C%89%E5%85%88%E4%BE%8B%EF%BC%9A%60Intent%28app%2C%20MainActivity%3A%3Aclass.java%29%60%20%2B` 注释说先例在 `NotifyCenter.kt:627-617#expect=const%20val%20UNDETECTABLE%20%3D%20%22%E6%97%A0%E6%B3%95%E6%A3%80%E6%B5%8B%22`，实际 `Intent(app, MainActivity::class.java)` 在 `NotifyCenter.kt:844#expect=*%20%E5%85%AD%E7%B1%BB%E4%BA%8B%E4%BB%B6%E6%8A%95%E9%80%92%E5%85%A5%E5%8F%A3%EF%BC%88NotifyStore%20%2F%20NotifyBridge%20%E7%9A%84%E5%94%AF%E4%B8%80%E5%87%BA%E5%8F%A3%EF%BC%89%E3%80%82`（605-606 是 `deferredKey` 的注释）。
- [K10] 漂移：`plugins/dsh-android-bridge/src/index.ts（旧 tools 段）` 注释说「壳侧 FileObserver 按偏移消费后截断/轮转」，实际壳侧只读不截断不轮转（`NotifyStore.kt:18-20` 明写「引擎超过 512KB 时轮转 .1」，轮转方是引擎）。
- [K10] 漂移：`docs/0.14.1-preview-NOTIFY-REALTIME-AND-STATE-SYNC.md` §0/§1.2 仍用旧行号（`:377` 抑制判定、`:114` 默认值、`:88-97` Listener、`:307-311` Result），当前源码对应 `NotifyCenter.kt:646#expect=val%20selected%20%3D%20channelFor(app%2C%20face)`、`:49` / `:191`、`:111-120`、`:500-514`。
- [P01] 漂移：`dsh-mobile-apk/docs/archive/known-gaps-pre-0.14.5-2026-10-07.md:170` 说 0.14.1 块G F1 落在 `bridge/index.ts` 第 832-838 行，源码该处是 `a11ySource()` 的心跳判定（`plugins/dsh-android-bridge/src/index.ts`），F1 的「按 args.screenId 经 screenAccessResolved 判定」实际在 `plugins/dsh-android-bridge/src/index.ts@6ac56c46-997`。
- [P01] 漂移：`docs/AGENTS/ARCHITECTURE.md` 的旧 §9 设备控制面图（该节已重写）`（§9「0.13.5 设备控制面」）说 `adb → execAdbLine/execAdbShell（shell 执行、原图截图、pm/dumpsys 等系统面）`，源码 `plugins/dsh-android-bridge/src/index.ts`/`:1070` 与 `旧引擎 shell-ops.ts` 已在 0.14.0 改成经控制队列投递壳侧 Shizuku、不再有 adb 客户端语义（该节自带 0.13.5 标注，属历史段落，按「以源码为准」记录）。
- [P02] 漂移：`docs/AGENTS/gotchas.md:209#expect=%23%23%23%20%E5%BD%92%E5%B1%9E%EF%BC%9A%E4%B8%8D%E6%98%AF%E5%A3%B3%E4%BE%A7%E5%88%A0%E7%9A%84` 说坑 72 的锚点是 `plugins/dsh-android-manage/src/lossless-json.ts` 与 `plugins/dsh-android-manage/test/privilege-status.test.mjs`，源码里这两个文件只在 bridge 插件下（`plugins/dsh-android-bridge/src/lossless-json.ts:1`、`旧 bridge 的 privilege-status 测试`），manage 的 `src/` 只有 index/ui-tree/protocol-v2/detail-store/vd-shot 五个文件。
- [P02] （历史）旧 `plugins/dsh-android-manage/src/index.ts` 的工具集注释与常量点名 `AdbKeyboardService`。该插件与 ADB 输入法均已删除；本条只作历史记录。
- Drift: the table parser allows a non-ID external role on the right (`scripts/check-code-map.mjs#tableRows@5b711136`), while the legacy `COUPLING` comment-block parser requires IDs on both sides (`scripts/check-code-map.mjs#parseDoc@e2e7da2f`).
- [P03] 漂移：`plugins/dsh-android-browser/src/tools.ts:421#expect=const%20stateOf%20%3D%20async%20%28tabId%3F%3A%20string%29%3A%20Promise%3CPayload%3E%20%3D%3E%20%7B` 说壳侧 `reason` 在 `BrowserHost.kt#controlOp@f1d35281` 的 `lastError`，同文件 `:160` 说 `tabSummaries()` 在 `BrowserHost.kt#MAX_TABS@930c9bd7-91`；源码 `lastError` 声明在 `app/src/main/java/com/dsharnessmobile/shell/BrowserHost.kt#Workspace@2d8e2fc0`、`tabSummaries()` 在 `:91`（`:818` 是 `ORPHAN_REFS`），注释锚点按 0.14.0 基线写死。
- [P03] 漂移：`docs/AGENTS/ARCHITECTURE.md:17` 说 AndroidBridge.kt 383 行、`:90` 说 VdisplayController.kt 389 行、`:91` 说 VdisplayHost.kt 177 行；当前定位以源码符号为准（例如 `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt#shutdownToGuide@9a400752`、`app/src/main/java/com/dsharnessmobile/shell/VdisplayController.kt:1496#expect=internal%20fun%20managedVdisplayGuidance(`、`VdisplayHost.kt:214`），同文档 `:18` 自己注明「行数每次改都会漂、不要写死」。
- [P03] 漂移（历史）：旧 BRIDGE-API 副本把虚拟屏桥面写成 `vdisplayStatus/create/destroy/launchSettingsProbe/backProbe/bounds`，未列 `vdisplaySelect` 等；旧 vdisplay 插件已删除，现行 vd 工具面在 phone-control，桥面以 `AndroidBridge.kt` 为准。
- [P04] 投递鉴权：`app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:769#expect=EngineAuth.attach%28context%2C%20conn%29` 发送当前引擎会话并保留旧版控制令牌，0.3 先通过宿主验证，再由桥侧检查有效 owner。仅明确 401 可刷新一次。
- [P04] 漂移：`app/src/main/java/com/dsharnessmobile/shell/FileIncoming.kt:177-157#expect=*%20%E4%BC%9A%E3%80%8C%E6%B0%B8%E8%BF%9C%E6%8B%92%E7%BB%9D%E3%80%8D%EF%BC%89%EF%BC%9B**%E8%BF%94%E5%9B%9E%E5%80%BC%E4%BF%9D%E7%95%99%20dir%20%E5%8E%9F%E5%A7%8B%E5%BD%A2%E6%80%81**` 注释说「canonical 形态会被插件 `safeResolveInside` 的词法首门拒绝」，源码 `plugins/dsh-android-file-open/src/index.ts:754#expect=let%20ctxLogger%3A%20((scope%3A%20string)%20%3D%3E%20%7B%20warn%3F(msg%3A%20string)%3A%20void%3B%20info%3F(msg%3A%20string)%3A%20void%20%7D)%20%7C%20undefined` 是两侧都 realpath 后比较（只有 ws 侧 realpath 抛错时才回落词法），不存在会拒 canonical 的词法首门——该注释会把维护者引向不必要的路径形态限制。
- [S01] `dsh-host-web-compat/scripts/smoke-injections.mjs:56#expect=check('registers%20the%20polyfill%20%2B%20static-fallback%20%2B%20slot-guard%20%2B%20URL%20transforms'%2C%20transforms.length%20%3D%3D%3D%204` 与 `dsh-host-web-compat/lib/index.js:1708#expect=ctx.webServer.tapIndex((html)%20%3D%3E` 校验四个入口，分别负责兼容脚本与文件选择器、静态占位、槽位守卫和 URL 补位。
- [S01] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说 AndroidBridge 桥面「方法计数由 `check-bridge-symmetry.mjs` 从源码守」，但该清单及其余各表都未收录 0.14.1 新增的 `getNotifySetting` / `setNotifySetting`，源码 `app/src/main/java/com/dsharnessmobile/shell/AndroidBridge.kt@ba19799c,381` 已实现，页面 `dsh-client-ui-responsive/src/client/dev-section/notify-settings.tsx:146#expect=return%20window.androidBridge%3F.getNotifySetting%3F.%28%27%27%29`, `notify-settings.tsx:170#expect=reply%20%3D%20parseSnapshot%28window.androidBridge%3F.setNotifySetting%3F.%28key%2C%20value%29%29` 已在调用。
- [S01] 漂移：apk 仓 `dsh-shell-termux/README.md` 与协调仓同名副本不是逐字节镜像（6 行行尾 CRLF/LF 差异，正文逐字相同，无功能影响）。
- [B01] 归档与解压的线程配置已统一。`scripts/lib/snapshot-archive.mjs:11#expect=function%20compress(stageRoot%2C%20part)` 以 `xz -T${XZ_THREADS} -6` 压缩，基座以 `xz -dT${XZ_THREADS}` 解压。默认 8 线程，`scripts/check-build-parallel-cap.mjs` 同时检查两处。
- [B01] 历史 BRIDGE-API 副本中的 `xz -T0` 已停用，当前构建参数见 `docs/AGENTS/build-and-env.md`。
- [B01] 漂移：`历史 BRIDGE-API 副本（当前契约见§6 K04）` 说聚合门禁「当前 17 项」，源码 `scripts/check-release-gates.mjs#GATES@08ca1eb6-298#expect=const%20GATES%20%3D%20%5B` 声明 27 项（同目录 `build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 亦写 27）。
- [B01] 漂移：`docs/AGENTS/build-and-env.md:54#expect=**%E7%BB%B4%E6%8A%A4%E6%96%87%E6%A1%A3%E5%AF%B9%E8%B4%A6**%EF%BC%9AGradle%20%E7%89%88%E6%9C%AC%2F%E4%BE%9D%E8%B5%96%E4%B8%8E%E6%B4%BB%E5%8A%A8%E8%A1%A5%E4%B8%81%E6%B8%85%E5%8D%95%E7%94%B1` 与 `历史 BRIDGE-API 副本（当前契约见§6 K04）` 说「门禁（build-apk-013.ps1 内）：聚合入口 scripts/check-release-gates.mjs」，源码 `scripts/build-apk-013.ps1` 全文无该脚本调用（逐条内联 27 项；聚合入口只由 `scripts/build-release.ps1@ecb43efd,60,147` 与 CI 调用，本地链里它只出现在 `:43` 的注释）。
- [B01] 云端 Node 构建的注入阶段以 `scripts/build-apk.mjs:339#expect=run('node'%2C%20%5Bjoin(ROOT%2C%20'scripts'%2C%20'patches'%2C%20'apply-patches.mjs')%2C%20join(ROOT%2C%20'vendor')%5D)` 无模式参数调用；`scripts/patches/apply-patches.mjs:3749#expect=const%20mode%20%3D%20flags.includes('--apply')%20%3F%20'apply'%20%3A%20flags.includes('--list')%20%3F%20'list'%20%3A%20'check'` 默认只检查，不会补写缺失的 vendor 补丁。RUNTIME-PATCHES 对本地 PowerShell 施加步骤的说明并未漂移。
- [B01] 漂移（**2026-09-25 已修**）：`docs/AGENTS/RUNTIME-PATCHES.md` 原写 engine 补丁「当前全量」14 项；该文件已按现数改为 **15 项**（`scripts/patches/registry.json` 实测 30 条总 / 15 条 engine / 15 条 vendor）。原条目点名的四条缺口（combo-single-lazy-A5、combo-parallel-C3、combo-probe-P1、boot-third-party-isolation-G3）中，**A5 与 C3 已于 0.14.2 追版时按实测撤销**（见 RUNTIME-PATCHES §7.4 与 `scripts/patches/README.md` 撤销段），P1 与 G3 仍在册 ⇒ 清单已与源码同源，此处不再是漂移。
- [B01] 漂移：`AGENTS.md:7#expect=%E6%9C%AC%E4%BB%93%E6%98%AF%E5%8C%85%E5%90%8D%20%60com.dsharnessmobile.shell%60%20%E7%9A%84%E5%AE%89%E5%8D%93%E5%A3%B3` 登记壳仓边界，`vendor/` 当前含 `dsh-undo-savepoint` 与 `dshmarketplace-plugin`（model-sync 已随 0.14.1 整体摘除，见 `scripts/profile-web.cordis.patch.yml:142#expect=name%3A%20'%40deepseek-ai%2Fdsh-client-ui-directory-picker-native'`）。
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
app/src/androidTest/java/com/dsharnessmobile/shell/TaskLiveDeviceTest.kt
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
app/src/androidTest/java/com/dsharnessmobile/shell/SnapshotStorageFailureTest.kt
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

内嵌快照经摘要、空间和事务预检后，`EngineManager.extractSnapshotTo` 将 APK 内的 STORED 条目交给 `SnapshotExtractor.extractBundled`。单流单块优先从该条目的偏移和长度直接解码，`LinuxXzInputStream.openSnapshot` 和 `native/linux-asset-codec` 将读取限制在条目范围内。快照的原生与 Java 解码器都按每个解码器 72 MiB 限制字典和解码状态，独立 Linux 归档的原生上限仍为 64 MiB。库不可用或首块原生字典超限时在写入前改用 Java，Java 仍超限则拒绝。多块按真实块数、核心和可用堆限制线程。启用开发日志后可在 `boot-phase-trace.log` 的 `snapshotExtract` 行核对实际解码模式、线程数和耗时。

设备和 `scripts/check-snapshot-decode.mjs` 都按 512 字节读取 tar 记录，要求两条完整的全零结束记录，随后只允许最多 1 MiB 零填充，并读到 XZ 校验尾部。不得让归档库按默认的 10 KiB 块跳过未经检查的填充。普通构建和源码工作流补齐 pnpm 后的归档均使用 `--sort=name` 固定目录项顺序。

`scripts/build-hard-manifest.mjs` 从最终归档生成 `plugin-hard-manifest.json` 的可选字段 `snapshotStorage`。按 1 至 64 KiB 的二次幂块长分别对普通文件向上取整，显式目录、隐式父目录和链接各计一块。清单生成按流读取归档，只缓存常见配置，超过缓存上限或路径特殊时按归档索引读取原成员，不落盘完整 tar。

捆绑快照摘要通过后，`EngineManager` 在空的暂存目录以独占方式创建一个立即取消目录链接的探针，写一块并读实际分配量。`SnapshotTransaction.bundledAllocationBytes` 只使用完整且指纹相符的 schema 2 清单，对每项至多补计一个实测元数据块。估算取该值与原 XZ 预检值的较大者，另留原有的配置备份预算和 64 MiB 余量。旧包或不支持的块长仍走原预检，清单不用于在线更新包，解压后的二次检查保留。

For CRC64 streams whose first block declares both sizes, liblzma uses up to four decoder threads with a 48 MiB threading budget and a 64 MiB hard limit. Other XZ layouts retain the single-threaded decoder.

Before downloading a rootfs candidate, LinuxAssetPrepare tries the last compressed rootfs in the app cache. Both the local copy and a fresh download go through LinuxAssetIO size, SHA-256 and source validation before extraction. The installer independently revalidates the candidate before activation.

Android extraction checks each parent with lstat. Regular files are created exclusively, written through the open descriptor and assigned their final owner permissions before the descriptor closes.

When a cached XZ archive differs, LinuxRootfsBlocks reads a bounded trailer and rebuilds the stream header from the footer flags. It reuses cached blocks and fetches missing bytes outside that trailer. When multiple cached blocks have the same index dimensions, they can supply that shape only if their compressed SHA-256 digests agree. At most 16 MiB of cached data is read for duplicate comparisons. Up to two requests run concurrently across the smallest missing ranges that fit a combined 4 MiB. Larger ranges stream directly into the output. LinuxAssetIO validates each HTTP response and the entire reconstructed archive before publication. An unsupported layout, missing range or digest mismatch takes the full download path.
