# dsh-session-delete

给会话行「…」菜单添加 **删除对话** 和 **隔离**。永久删除使用 0.4.0-rc.1 的工作区注册表，隔离仍由插件负责。

项目查找、隔离区和墓地扫描共用 JSONL 的目录过滤规则。跳过 `.dsh-mkdir-*` 与两种严格匹配的删除暂存名（`.trash-YYYYMMDD-HHMMSS-delete`、`.trash-<13 位时间戳>-delete`），不触碰其中的副本。其他相似名称仍参与冲突检查。复核时同时运行 `scripts/patches/tests/session-delete-staging.test.mjs` 和本插件的删除测试。

## 组成

- **src/client.js**：两处注册
  - `sidebar.workspaces.session.menu.item`：「删除对话」（danger，order 500）。菜单项只记录目标——
    选中会关闭菜单并卸载菜单项，确认框若挂在这里根本不会出现；
  - `shell.overlay`：确认框本体（自绘 Modal，不用 `window.confirm`——壳侧会自动批准 JS 弹窗）。
    确认后 `POST /api/session-delete`，成功关闭弹窗并把该行隐藏。
  - **幂等**：只有带 `error: 'not-found'` 的 404 才算「已删」；宿主插件没加载时的 404 会正常报错。
  - **不做导航**：不碰 `clearMain` 这类 private 接口，也不点 DOM。
- **src/index.js**（host）：注册三个路由（日志走 stdout 的 `[dsh-session-delete]` 前缀——
  `ctx.logger.info` 在 Android 壳里不落 `engine.log`，实测不可见）。
  三条注册一律走 `ctx.effect(() => ctx.webServer.register({...}))`（issue #1595）：
  `register` 返回 disposer 且同名 `(kind,path)` 重复注册会 throw，而 WebServer 不按 fiber
  回收路由；裸调 + 丢 disposer ⇒ 一次 HMR 重载或设置页「禁用→启用」之后，新实例抛
  `duplicate exact route`，整个插件装载失败，旧 handler 还在用已 dispose 的 ctx 回 200
  （回归用例：`test/host-routes.test.mjs` 的 #1595 一条，按 HMR 时序跑 apply → dispose → apply）
  - `POST /api/session-delete`：`connection.requestRejection(req)` 同源鉴权；只接受 `session-<uuid>`；
    请求体上限 4 KB；
  - 永久删除前，中英文确认框说明删除范围涵盖子代理和分支会话，相关任务会停止。确认后请求携带 `scope: "conversation-tree"`。旧页面的未完成请求不能授权新范围。已确认请求在 120 秒内可续做。
  - 根会话仍在运行或无法确认活动状态时返回 409。由 `workspaceRegistry.deleteSession` 获取锁、停止相关任务、删除历史、更新登记并通知订阅者。根会话有父代理、锁冲突、释放超时或引擎不支持时拒绝。部分失败明确要求刷新查看剩余记录。
  - #2198 的 `session-stop-handles` 快照补丁让 Web 控制器在工作区申请写锁前释放自有空闲 Agent。锁仍被占用时返回 `writer-busy`，等待停止超时返回 `release-timeout`，均为 409。仅注册表确认删除的子会话可使用裸 UUID 清理投影缓存。
  - 注册表删除后，只清理所选会话的旧隔离件与删除残留。清理前如果又发现正常目录则拒绝。按确认删除的 id 集合一次扫描投影缓存，不递归扫描每个子会话。隔离仍可恢复，不会删除后代。旧单条协议仅服务没有注册表删除能力的历史调用者。
  - `POST /api/session-delete-trace`：客户端决策回传（写 engine.log，便于现场取证）。
  - `GET /api/session-delete-version`：构建戳，供页面自更新。
- **src/session-delete.js**：负责旧存储残留与隔离——定位 `<DSH_HOME>/sessions/<cwd-key>/<id>/`，
  存储目录命中 2 个报 `ambiguous`（一个都不删）。永久删除同时清除该 id 的所有 `.corrupt/<id>.<时间戳>`
  隔离副本；只有存储与隔离都不存在才报 `not-found`。枚举失败如实报错，不能成为客户端视为成功的 404。
  每个目录先 `rename` 成 `.deleting-<t>` 再递归删除；失败报告残留，重试可继续清理。
  Startup cleanup and retries match a complete `session-<uuid>` followed by one or more
  `.deleting-<base36>` suffixes. Each remaining log header must identify the original
  session. Dotted ids and unreadable logs are preserved. Quarantine cleanup only
  removes explicitly staged deletions. Recoverable copies never expire.
  **删除进行到一半的墓地目录也是删除目标**（issue #1587 第二条残留面）：`rm` 失败/进程被杀后
  目录停在 `<id>.deleting-*`，它既不在扫描路径上也不在隔离区 —— 旧实现只报 `not-found`，
  客户端按「已删除」收尾，重试永远清不掉。现在 `deleteStoredSession` 把
  `findGraveyardDirs()` 的命中一起删；隔离入口遇到只剩墓地目录时报 `deletion-incomplete`
  （409，带 paths），客户端渲染「再点一次删除即可收尾」，不再冒充已删除、也不假装可恢复。
  隔离件本身**不自动过期**（可恢复承诺），但 `inspectQuarantine()` 把条数与字节数记进
  `engine.log`，让「.corrupt/ 吃掉多少」可查。它在首屏之后
  （`DEFERRED_MAINTENANCE_DELAY_MS`）与孤立投影核对**共用一份目录快照**执行：旧实现在
  `apply()` 里三路并行，各自重扫 `sessions/` 与每个 `.corrupt/`。调度挂 `ctx.effect`，
  dispose / HMR 重载时清定时器；已开跑的任务在下一个目录边界停下，未执行的删除不发生。
  投影核对只取日志**首行身份**：zstd 日志走有界流式首行读取（压缩输入 ≤ 1 MiB、解压首行
  ≤ 8 KiB），不再 `readFile` 整份日志后同步解压；身份读不出来（损坏 / 截断 / 超限 / 目录
  扫描不完整）一律保留缓存，绝不误删。

## 构建与安装

源码在 `src/`，`node build.mjs` 把 `src/**` 复制成 `lib/**`——快照注入只带 `lib/**` + `package.json`
（见 `scripts/inject-all.py` 的 `build_dsh_replacements`），所以 `lib/client.js` 必须存在。
`lib/` 是构建产物，不进 git。

启用：`scripts/profile-web.cordis.patch.yml` 里 `- id: session-delete` 的 insert（插件本身不带
`dsh.bundle.patch`，与仓库其它 `@dsh-android/*` 插件同一形态）。

## 验证

- `node plugins/dsh-session-delete/test/session-delete.test.mjs`：**21 项全过**（核心 + host 编排）
- `node plugins/dsh-session-delete/test/host-routes.test.mjs`：**11 项全过**（假 webServer 直驱三条路由：
  401/403/405/400 invalid-id/400 invalid-body/409 activity-unknown/404 not-found，
  以及成功路径——200 + 会话被卸载 + 目录被删；trace 路由的 POST/405；版本路由返回 stamp）
- `node plugins/dsh-session-delete/test/client-wiring.test.mjs`：**5 项全过**（无头 vm + 最小 React：
  点菜单 → 弹窗 → 确认 → 发请求；删当前会话 → 重载；超时重试到失败并记录错误码；404 幂等；
  待办续做——重载后自动发请求并清掉待办）
  （非法 id / 不存在 / 运行中拒绝 / live 先卸载再删 / detach 抛错报 unload-failed 且文件不动 /
  无卸载能力同样报错且文件不动 / 目录不存在时报 not-found 且会话仍在 live / 正常删除 + 记账顺序 / 重复命中不删 / 目录定位 /
  host 编排拒绝 / 归档置顶清理顺序 / 每步日志 / 探测抛错与非数组拒绝 / 无瀑布拒绝 /
  目录中途消失→not-found / post-rename 钩子失败不残留 / 接口契约：不调用 `flush(`、
  `clearMain`、`shortcuts.find`）。
- `node --test test/bounded-log-identity.test.mjs`：**7 项全过**（8 MiB zstd 日志只读首行即可识别身份；
  身份未知 / 截断 / 损坏 / 超限 / 扫描不完整一律保留缓存；源码不得回退到整份同步解压或整份读取）
- `node --test test/deferred-maintenance.test.mjs`：**4 项全过**（延后执行、共用一份快照；
  dispose 取消未执行的定时器；已在跑的任务在删除前停下；apply 的延后维护挂第 4 个 effect）
- `node scripts/check-api-route-auth.mjs`：三道路由均登记为 protected。
- `node scripts/check-code-map.mjs`：新增文件已进覆盖账本。

## 边界

- 删除不可恢复；只删磁盘上的会话目录，不碰工作区本身。
- 会话正在运行（`session-active`）或活动状态无法确认（`activity-unknown`）时不能删。
- 归档/置顶集合的清理是 best-effort：失败只记日志，不阻断删除。
