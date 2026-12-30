# known-gaps.md — 0.14.5 当前缺口与验收入口

> 更新：2026-10-07。目标 0.14.5；0.14.4 是旧包与反馈基线。源码有改动不等于新包已验收。
> 当前自主开发与模拟器验收已获用户授权；远程推送、PR、合并和发版仍需最终授权。历史版本的“外测由别人做”不适用于本轮。

## 悬浮交互 Phase 2（2026-11-13续工，CURRENT VERIFICATION PENDING）

本节区分“已读到源码”与“通过验收”，不豁免最新需求；[用户基线](<docs/overlay-refactor-2026-11/user-baseline.md>)高于[历史交接](<docs/overlay-refactor-2026-11/handoff-phase2.md>)。当前实施见[续工交接](<docs/overlay-refactor-2026-11/handoff-phase2-continued.md>)；历史证据保留，最新结果仅由lead的[测试报告](<docs/overlay-refactor-2026-11/test-report-phase2.md>)维护。不得从单测/编译/安装推出L3三层通过。

| 项 | 当前源码事实 | 未验收边界 |
|---|---|---|
| 独立sheet/浮动输入 | DRAWER覆盖COMPOSER不避让；workspace/session各自稳定root/有界WM窗，无fullwidth pillRow；API33主根可见surface union按layout/scroll更新，非逐帧；普通空白只收底部 | 屏幕几何不变时sheet前后composer frame一致、chips随IME、下层透传/两向任务待验；API26–32主根answer/attachments等额外透明间隙未由API33 helper解决，不能称全API无隐形热区 |
| picker同View原稿 | 原flags/alpha交互租约，让系统焦点触摸且降低opacity；不hide/remove/show或setText；空sid拒绝取件不隐式create，outside早返回、picker配置只禁重建，旋转可同View安全reflow | 失败回滚/同View恢复/精确request/迟到与取消/三类picker/相机遮挡需当前反证与设备；借用期间style/visual-config可能待后续生命周期收敛，不能称已修或无风险 |
| 历史/Markdown/工具 | 公开eventSource投影user/assistant/tool，工具按真实call身份配对；40行/字段/完整UTF8 JSON预算、Kotlin复验，native spans安全渲染assistant；user/tool literal、稳定row/滚动锚；顶部多余按钮已移除 | 真实idle/流式/重开/切sid/并发工具与长内容、恶意内容惰性显示、滚动锚不抢底需三层；不是完整历史无限加载器 |
| motion/长胶囊/边滑 | OverlayMotion距离纯数学+provisional配置；card固定root跟手绘制，终态交接长pill；顶缘宽容fade/不足回弹联动收底部；对称球到边arm/继续侧滑收条/内拉复球，设置桥同偏好 | 连贯性/慢拖停顿/CANCEL/单DOWN推顶/双侧触区/系统手势冲突/动态关动画须设备；不再以旧16dp/500dp/s或新DOWN判据冒充当前验收；参数未获产品确认 |
| 视觉重叠/现代Region与旧fallback | 旧双文字由MorphVisual分阶段修；实色面后设备仍透Gallery，lead确证WMS把NOT_TOUCHABLE alpha1请求强制cap至.80。当前API33 Card真实圆角Region成功则不加NOT_TOUCHABLE，false才fallback；sheet cover最小高度+40%上限防半截chips，picker.15独立不变 | 新代码待当前包前后图，不把前次“alpha1已好”或SCOPED_PASS当通过。API26–32/region失败fallback的系统cap/透底限制未解决；现代Region变化触发框架内部traversal、性能待测；composer Region空隙与跨UID触摸仍须实际反证 |
| 设置形态桥 | trusted get/setOverlayEntryStyle复用entry_style，精确ball/strip，非法不写、写后读回；中英设置项邻原开关，不启用v2 | getter/setter对称性及拒写反证要保持；设置前后台/取件期间改变、无桥兼容与真实应用结果需验 |
| 事务/F19/回滚 | cachedV2 UI-only suspend/resume保业务；type/rpcId+literal ok/accepted，UNKNOWN只读原request正证不重发；答案与message草稿隔离、完整form/审批二步保留 | 旧测试数字按原输入历史保留，不自动覆盖最新包；create未知/发送未知不能重复创建/发送，跨层恢复要当前证据 |
| 附件/命令/状态 | 无RAF serialize→exact Session.prompt固定UUID，draft-ready只草稿成功；官方menu ready/hit/rev/generation守卫、handedOff非handler完成；watchState按card/pill/composer可见订阅，真实缩略图有界 | 三取件/附件真实送达/UNKNOWN恢复/拒绝引用恢复、目录及workspace真值/退订仍需验，不以carrier ok=false当业务拒绝或HTTP200当受理 |
| 前台/光环/旧兼容 | 应用级resumed集合排除透明代理；v2未建光环，旧回滚保留；旧召回与作答面另由服务持有 | Main/Console/Repair切换/前后台恢复/服务不间断、细条触区/旧召回兼容未有当前完整证据；光环缺席不能当授权删除 |
| debug与最终产物/性能 | 只读debug快照有View身份/flags/alpha、节点bounds/草稿选区/refs用于前后比对；无发布候选 | 最新APK装机与两向三层、帧时/CPU/PSS/长稳、低API/字号/导航/关动画、同源双ABI和arm64补验均由lead取证；快照初始化不等于最新APK已装，不称功能/性能完成 |

## 当前入口

- 协调仓 `docs/REFACTOR-2026-10-05.md` 是本轮唯一活动计划、Issue Ledger 与事实账；子仓地图从 [AGENTS.md](../../AGENTS.md) 进入。
- 恢复与用户数据：[PERSISTENT-DATA.md](PERSISTENT-DATA.md)；协调仓 `docs/RECOVERY-ARCH-0.14.5.md`。当前实现以源码和冻结后的证据为准。
- 三层验收：[emulator-test-protocol.md](emulator-test-protocol.md)。旧包、热推或仅静态审计不能代替最终双 ABI 包的代码/CDP/ADB 用户层验收。

## 本轮仍需收口

| 项 | 当前事实 | 必须取得的结论 |
|---|---|---|
| Hard / Soft 插件状态 | 可信 factory identity、四态与真实冷启动健康正在实施；live 用户 patch 不能成为 Hard 来源 | 冻结后统一测试；Disabled 官方条目不能阻止健康；隔离不丢源码/config；退出 Safe Mode 恢复用户配置 |
| ONLINE 事务与健康 | 完整 tar 和 usr-only 兼容、只交换 usr、Hard sidecar 与 probation/commit/rollback、真实完成态正在修订 | 最终新包验证不改用户 HOME；仅 HTTP 活着不得提前提交；失败后可恢复 |
| 回撤节流纪元 | `.undo-auto-done` schema 2 仅抑制相同安装指纹 + 回滚前失败 patch digest，成功回滚后原子写入；身份变化重开观察窗，旧数字时间戳在有效期内保守抑制并记诊断；显式用户重启在确认本壳子进程停止后清 marker，自动重试不清。纯逻辑与源码接线测试已补，仍待本批 Gradle fresh 验证 | 同一失败配置防循环，新安装/新配置不继承旧事件；marker 写入只发生在成功整份恢复后 |
| 许可证 | Shizuku api/provider/aidl/shared 13.1.5 官方 POM 均为 MIT；已补固定许可文本、矩阵、notices 生成及版本/文本反例 | 最终 APK assets/licenses 内含 MIT 全文与 SDK notices；当前源码门禁通过不等于实包已确认 |
| MiMo 与配置保留 | 旧基线真实 wire on/off 成功；虚拟屏目标达成但旧任务 13 次工具调用超出事先 10 次限制，整例未通过 | 新正式包自主任务预先约定可行预算并按真实事件计数；保留既有配置/会话/凭据 |
| UI / 范围 / 通知 / 浏览器 | 有旧版和阶段证据；最终当前树尚未完成三层回归 | 两个模拟器横竖屏、透明度、拒绝面、文件选择、后台任务和旧会话均按同一产物复验 |
| 真机 | MuMu x86_64 是开发首验；arm64 真机是发布前补充 | 华为 WebView identity/安装反馈不能以模拟器替代真机证据 |
| CI 面已死 workflow 条目 | ~~`Snapshot Build`~~ **已消失**（2026-11-15 核对：`gh workflow list --all` 不再列出，`.github/workflows/snapshot-build.yml` 亦不在树内）。`ADB runtime patch` 仍在列表中，状态 `disabled_manually`——其分支 `contrib/adb-runtime-patch` 已不存在，REST 无删除 workflow 的接口 | `ADB runtime patch` 只有在默认分支上不存在该 workflow 文件时才会消失；当前只能保持 disabled。这不是缺陷，属 GitHub 侧的无删除接口限制 |
| APK 更新兜底的例外：`runUpdate` 无超时兜底 | 0.14.6 新增的 APK 更新路径（`ApkUpdateController`）有完整兜底（`armWatchdog`/`disarmWatchdog`/`onTimeout`/`timeoutReason`/`release`）；**但快照联调路径 `runUpdate`（`EngineStartFlow.kt:1143`）没有任何定时器**，回执守卫在 `:1150`，代次作废即静默丢弃回执、不落终态 | 已裁定**本轮不修**（三条理由：① 旧入口 `MainActivity` 的 `ACTION_UPDATE` 已随 **#682 收口移除**（exported launcher 上 manifest 未声明并不挡显式组件 intent，「adb-only、普通用户不可达」的理由当时不成立）——`runUpdate` 当前**无任何调用点**（定义保留，重新接线前不会暴露）；② 默认配置 `DEFAULT_MANIFEST_URL` 为空 ⇒ `UpdateManager` 立刻回 `NotConfigured` ⇒ 实际快速收敛、暴露不到；③ 本轮已为「下载 APK 更新」重新出包，再动 liveness 路径的回归风险不抵收益）。**如实登记的结论**：与用户报的「更新转圈不收敛」**同机制**，但**非用户可达**；若将来有人用 `overrideManifestUrl` 打开联调且下载卡住，才会以同形暴露 |
| 应用内更新的真实性防线只到「证书连续性」 | #675 的 `UpdateChecker.signerContinuityHolds` 把待装 APK 的证书与**设备上已安装**的本应用证书比对，挡的是「换成异证书的包」。它**挡不住**「用随仓公开的 `keystore/debug.keystore` 重签出同证书的包」——密钥随仓公开是**既定选择**（开源、不上 Google Play、keystore 不修改/不轮换），所以同证书包在安装器与本校验面前都是合法形态 | 已裁定**接受**：本仓不再引入第二把发布密钥，也不改签名配置。剩余风险只由「官方发布面」承担——摘要必须来自官方 Releases/PAGES 元数据（#728 起没有有效 SHA-256 就不产生可安装更新）。发版候选前补三层验收时要覆盖「异证书包被拒」这一条；同证书重签形态属接受项，不再追 |
| `check-code-map.mjs` 锚点只验行号存在性、不验语义 | 锚点判定只校验「行号 ∈ [1, 文件行数]」（`scripts/check-code-map.mjs:235-242`），**不校验该行内容是否仍是文档声称的符号**。源码前移后地图会**静默漂移**而门禁仍 `exit 0`。实测（2026-10-11，只读探针）：1633 个锚点中带可提取预期符号者 **667 个（40.8%）**，可判读的 495 个里约 **53%（263 个）已漂移**；手工抽查 4 例 **4/4 真漂移** —— `AndroidBridge.kt` 的 `jsString` 文档写 `:423`（现 `:675`）、`BrowserHost.kt` 的 `onMain` 写 `:187`（现 `:386`）、`UpdateManager.kt:69` 写 `renameTo`（该行现为 `IllegalStateException`）、`SnapshotFs.kt:83` 写 `move`（现 `:74`） | 已裁定**本轮不改门禁**（两条理由：① 它是发布链门禁，改它需自证，而本轮已多次代码改动 + 第三次出包，风险叠加；② **未调参就启用比不加更坏** —— 会训练人忽略门禁）。**建议实现方向**：① 文档侧先给锚点补预期符号（纯文档、零门禁风险），把可校验覆盖率从 40.8% 往上提；② 门禁侧再加「`line ± WINDOW` 内出现预期符号」的校验 + **反例自检**（「符号移走能被发现」与「符号在窗口内不得判红」），WINDOW 按基线调参至误报为 0 再启用。**注意**：朴素窗口校验误报率高（59.2% 的锚点提取不到预期符号；裸文件名锚点如 `MainActivity.kt:815` 按仓内约定相对 `app/src/main/java/com/dsharnessmobile/shell/`），**不要在未调参时直接启用** |

## 0.14.7 已知限制（本轮如实登记，非缺陷隐瞒）

| 项 | 当前事实 | 结论 / 后续 |
|---|---|---|
| R2 长按拖动：拖到列表边缘不自动滚动 | `sidebar-reorder.ts` 在拖动期间 `preventDefault` 拦原生滚动（否则手指下列表滚动会让命中行漂移、插入位置乱跳）。Spec §2.2 有「拖到列表边缘自动滚动」一句，本轮**未实现**。 | 已裁定本轮不做（需滚动容器 + rAF 边缘推进，属独立增量）。**用户可见影响：长列表远端目标需分两次拖动**。建议 0.14.8 独立项。 |
| R2 驱动上游 DnD 依赖合成事件 | 触摸屏无原生 drag 触发路径，故用合成 `dragstart/dragover/drop/dragend` 驱动上游 `Rows.tsx` / `WorkspaceBrowser.tsx` 的既有 handler。合成事件 `isTrusted=false`。 | 已核实上游当前**不校验** `isTrusted`。**若上游将来加该校验，本方案会静默失效** —— 届时需改为上游原生触摸拖放或请求上游提供触摸入口。 |
| #348 键盘遮挡：本机无法给出真机键盘证据 | 成因已修（弹层高度钳制纳入 `visualViewport` 底边，见 `composer-popup-guard.ts`）；本机可复现缺口（合成视口关系下溢出 196/96px 归零）。但本机仅有搜狗输入法、`mInputShown` 恒 false，真实键盘弹出态不可得。 | 记「**成因已修 + 待真机键盘复验**」，**不记 PASS**。票据所述澎湃 OS / Android 17 触发条件本机不可覆盖。 |
| Android 16/17 与澎湃 OS 专有行为 | 本机为 Android 15（MuMu x86_64）。`keyboard-boundary.ts` 注释记录的「Android 16 edge-to-edge 上 adjustResize 不缩布局视口」无法在本机复现验证。 | 本机**不可覆盖**，未计入通过项，需真机补充。 |
| R2 跨 account 重排未覆盖 | 上游 `sessionDragOrder` 按 `activeDrag.accountKey` 分组；本机仅有 1 个工作区行、无两个 account 各自的会话。 | 本机数据不具备，标**未覆盖**（不是通过）。已验证的是「跨组落点不改变顺序」（R2-5b）。 |
| 键盘判据在本机语义不稳定 | `mInputShown` 在 CDP 复验读到 false、ADB 探针读到 true；且新建会话后上游聚焦新 composer 本身会弹键盘，属标准 UX。 | 测试侧**只记录键盘数值、不作 FAIL 依据**（避免把正常 UX 写成缺陷）。#349 的「不弹键盘」半条同样待真机复验。 |
| `visualViewport` 判空曾漏 undefined（本轮已修） | `keyboard-boundary.ts` 原按 `vv === null` 判空，漏掉 `visualViewport` 求值为 `undefined` 的宿主，读 `.height` 抛 TypeError 并打断视口复算链。 | 已修为 `window.visualViewport ?? null` 并补 2 条回归用例（含反证）。记入 gotchas 284。 |

## Linux 内部插件的待接入边界（2026-10-16）

本仓交付实验性、默认不启用的宿主服务/API 与条件设置入口。bootstrap 与 runtime 是**我们自己的实验性内部插件**：按用户口径应随应用放入**内置（hard）插件目录**，但**默认不启用（存在不等于启用）**；应用更新或插件新版本发布都不得启用插件，也不得重新启用用户停用的插件。

现状与缺口（如实登记）：**bootstrap 源码已 vendored 进本仓** `plugins/dsh-linux-bootstrap/`（`@dsh-android/linux-bootstrap` 0.5.0，源 `kelai141/dsh-bionilux@3f86a85` `packages/linux-bootstrap`；只源码，无二进制/构建产物/LFS）。它**刻意不在注入集**：`scripts/plugin-dirs.json`、`scripts/contract.json` 的 `inserted`、`scripts/profile-web.cordis.patch.yml` 都不登记它，因为 bootstrap 的 `apply()` 需要**函数型 config**（`linuxAssetIO.downloadAsset`/`extractArchive`、`appVersionProvider`），profile 的 YAML 装配表达不了——把它挂进 profile 只会在装配期抛 `TypeError`。不入注入集同时让 `check-patch-mounts.mjs`（双向）与 `check-contract.mjs`（幽灵登记）保持真绿：它们守的是注入集与挂载集的双向一致，而本包不在任一集合内。代价是「写进 hard 目录」在**装配面**没有登记位，这一层的如实形态是：包字节随本仓（因而随 APK 源码分发）在场，但启用只发生在用户显式动作时，由宿主动态加载，不由 profile 决定。

漂移由 `scripts/check-vendored-linux-bootstrap.mjs` 守（`--self-test` 含 1 正控 + 3 负控）：断言 vendored 文件集 == 上游包去掉 `test/` 加本仓两个文件、9 个上游一致文件的 EOL 归一秒摘要、以及三条刻意偏差（`exports` 指 `./lib`、保留 `build` 脚本、去掉 `test` 脚本、`private:true`）。它**不进** `check-release-gates.mjs` 的 `GATES`（进册即要求本地链与云端链同时接线，而那是镜像面文件），故以文档化命令 + 自检形式提供。

`kelai141/dsh-bionilux` 的内部 bootstrap 需被启用后提供 `linuxBootstrap` 服务、调用 `linuxPluginHost`（含 `isInjected` 在场查询）后再激活；构造/下载/解包由 bootstrap 拥有，运行时 manager 装配由宿主从激活作用域读出并交回（`install` 返回 `{manager, rollback?}`）。**未覆盖**：runtime 插件本体仍未 vendored（按设计只来自 Release），因此 `linuxPluginHost.install` 与 manager 交接只由单测（真实 Cordis + 受控 manager）覆盖，**没有**跑过真实 Release 产物。

设备验收仅覆盖未注入状态：不显示 Linux 设置入口、API 503、无运行目录或 Linux 工具自动创建；没有执行真实 Linux 安装、更新、重装、卸载，也没有打包最终 APK 或完成真机验收。这些不登记为通过。这两个插件是我们自己的实验性内部插件（默认不启用），发布不得自动修改注入目录或启用它们；实际启用与完整安装验收须基于用户显式启用后的成品另行完成。

### 0.15.0 追加：宿主侧「准备」已就位，端到端仍差三段（如实登记）

已落地并有反证：`LinuxAssetIO`（来源面/落点面/摘要+体量/解包面判据，复用 `SnapshotExtractor` 与 `SnapshotBundledAsset`）与 `LinuxAssetPrepare`（客户端触发入口，`@JavascriptInterface` `linuxAssetPrepare`/`linuxAssetPrepareStatus`）。五条负控（穿越、符号链接逃逸、炸弹、摘要不符、字节数不符）在 Kotlin 侧各有真实用例，且失败一律不发布产物。

**仍未打通的三段（均不记通过）**：① ~~引擎侧 bootstrap 的 `linuxAssetIO` 透传/占位接线**未做**~~ —— **0.15.0 已接**：`plugins/dsh-android-linux-env/src/linux-host-asset-io.ts` 造出透传 + 失败关闭的 `downloadAsset`/`extractArchive`，负控见 `test/linux-host-asset-io.test.mjs`（无暂存 → 拒；摘要不符 → 拒；包名不符 → 拒；`unpackedSize` 不符 → 拒；恶意摘要 → 拒且环境根外哨兵不动；另有 1 正控证明真实暂存包可激活）。**配套的上游复用分支缺口亦已闭合**：bootstrap 在 `dsh-bionilux@3f86a85` 起，激活前会复验宿主暂存的包（自算归档 SHA-256 与体量、重算 `unpackedSize`、校验包名与入口），命中自己写下的标记也不再免检——被篡改的槽位**不会被复用**，而是从已复验的宿主暂存**重建**；需要重建而重建源又不可信时**失败关闭**。两条都有内容级用例钉住（`re-verifies on reuse: a tampered published slot is rebuilt, not trusted`、`refuses when a rebuild is needed and the retained archive no longer matches the manifest`），且已用**撤掉上游修复**的变异验证证明它们确实会变红。② ~~页面侧没有调用者~~ —— **已由本仓设置页接管**：`dsh-client-ui-responsive/src/client/linux-environment/` 是设置分区的唯一注册方与安装链的唯一调用点，安装前逐个调 `linuxAssetPrepare` 并轮询 `linuxAssetPrepareStatus`，全部 ok 后才 POST install；vendored bootstrap 客户端不是 client provider，也不再是调用者。③ ~~bootstrap 包未进注入集~~ —— 现登记在 `scripts/plugin-dirs.json` 的 `dirs` 并列入 `dynamicOnly`：字节随快照分发，但**不挂 profile**，只由宿主在用户显式启用时动态加载（YAML 表达不了它的函数型 config）。④ 因此**仍没有针对真实 Release 资产的端到端安装验收**，也没跑过正式发布产物——11-05 的 MuMu 全链路用的是本地模拟下载服务 + debug APK，不构成本条的证据。

## 历史事项不自动关闭

旧登记的浏览器自动落位、看门狗恢复入口、API<30 截图回落、多 ROM 限制、动效、滚动条、低置信度依赖判据等，保留当时证据。应按当前源码逐项分类为已改、仍存在或仅特定设备待验；不得把旧“未修”直接当当前事实，也不得把归档当完成。

完整原文在 [历史缺口登记](../archive/known-gaps-pre-0.14.5-2026-10-07.md)。当时版本结论、授权和停止点均不覆盖当前本轮要求。

## 悬浮球隐藏态（0.14.9-preview 块J，2026-10-18）

隐藏态（球与光环 removeView、屏缘留召回条）本轮交付两条**未收口**的缺口，如实登记，不记通过：

- **隐藏期间没有专属提示通道**：球不在屏上时，AI 提问与权限审批只走通知面（`NotifyCenter`），
  隐藏态不新增常驻提示。这是「用户主动要求静默」的必然结果，属产品取舍，非缺陷。
- **召回条宽 8dp 的命中区未经真人验证**：条是隐藏态**唯一**的召回入口，命中区 = 窗口 = 8×44dp
  （含贴屏缘 x=0，可能与系统边缘返回手势热区局部重叠）。仓内先例（S2-18 的 20×20dp 判「按不准」、
  `VdisplayFloat` 贴边把手 22×64dp）提示偏窄；用户 2026-10-18 拍板保持 8dp 原样交付。
  必须在**真机（arm64）补验**点按手感与边缘手势干涉，结论不确定即回到加宽方案。

## 会话删除的活动探测 TOCTOU 窗口（2026-10-24，issue #510 遗留登记）

`dsh-session-delete` 在 0.4.0-rc.1 上委托工作区停止会话并申请整树写锁。#2198 让 Web 控制器在停止阶段释放自有空闲 Agent。活动探测与停止仍分两步，期间重新运行的任务可能收到工作区停止请求。

以下记录仅适用于没有注册表删除能力的旧协议。旧流程在活动探测后先 rename，再卸载和 rm，探测通过到 rename 之间会话可被重新拉起。
**裁定不修**（引入跨进程锁的复杂度不抵收益），此处登记防将来被当新缺陷重报：
- 两个工程半边已修并合入（PR #519 graveyard 清扫、#527 续做失败可见反馈）；
- 剩余形态仅为「删除瞬间恰逢会话开始运行」的毫秒窗竞态，后果是该次删除对运行中文件的操作
  与新会话写入交错（jsonl 追加方为引擎，rename 后旧句柄继续写向墓地目录，不损坏新会话）。

## 上游槽位 entry 的 undefined 组件崩溃（2026-10-25，小米 14 实锤，守卫已上）

页面 bootstrap 期 `slot entry crashed in 'conversation.input.left'` + React #130（元素类型
undefined）→ 整树卸载、`pageSideRuntime=unavailable`、启动流两次重试耗尽落修复门。**四组对照
均复现**：壳 0.14.7 与 main（0.14.9-DEV-FAST）、快照 rc.2 与 rc.3、第三方插件全摘、装载列表
57 项全 @deepseek-ai 官方——崩点在上游槽位系统消费一个解析为 undefined 的 entry，且 slot
outlet 无 per-entry 错误边界，单 entry 崩即整页死。触发环境：小米 14（HyperOS）/ Google
WebView 155 真机；MuMu 历来全绿（环境差异）。同场连环的另两层（KernelSU su 属主维护租约因
进程被杀不结算 → 整机隔离；修复门循环）已在设备上逐层解锁，见 dsh-host-web-compat
slot-guard 注释与本日审计报告。

**处置**：壳侧 fail-soft 守卫已上（dsh-host-web-compat slot-guard，拦截 `__ModuleLoader__`
赋值包装 react/jsx-runtime，undefined 元素渲染 null + console.warn 一次）；**上游根因未修**
（待上游给 slot outlet 加 per-entry 错误边界或修复该 entry 的解析）——上游修复前真机每次
启动都有一个槽位 entry 静默缺席（输入框左侧挂件位），属已知代价，如实登记不记通过。

## 原生管理中心（2026-10-16）

当前上游插件管理 API 不提供静态依赖图。壳侧在停用前确认操作，比较操作前后完整运行清单并尝试恢复造成失活的变更；这是运行状态检查，不等同于静态依赖分析。只读/不可寻址条目保留展示并禁用开关。插件详情复用运行时暴露的配置 Schema；未激活或未提供可编辑 Schema 的插件明确说明原因。高级配置为合并保存，删除 JSON 字段不代表重置。

## 原生修复助手（2026-10-18）

引擎启动失败后不再依赖快照内 UndoGate 作为唯一的用户修复路径。壳侧原生助手读取真实启动诊断与 DSH 现有模型配置，可以使用界定的 `read`、`write`、`list`、`bash`、`engine_status`、`restart_engine`、`refresh_runtime` 工具，并在修复后重新启动与验证。助手自身被打进 APK，启动时不受插件或 WebView 失败影响。

当前验证范围是单个开发模拟器上的真实新会话、连续工具批次、停止与重新打开；本次仅是快速验证，不作完整三层验收，也不进入发版候选。尚未在 arm64 真机验证。对话栏横向布局、浅深色对比度、模型与推理强度切换、历史会话与新会话仍需在当前安装包上做人工回归；发布前必须补齐这些项目并完成正式包验收。

## screen-scope 五个修复（#803 #802 #799 #790 #786）的验收缺口（2026-10-29）

| 项 | 当前事实 | 结论 / 后续 |
|---|---|---|
| CDP（模型 transport）层未验 | 已验档位：代码层（judge 41/41、Kotlin \`ScreenScopeTest\` 5 例）+ handler 接线层（A 组 25/25 拦下、B 组 16/16 放行）+ 设备副作用层（B 组 16 条实机执行，前后截图 sha256 与 \`dumpsys SurfaceFlinger\` token 集合均一致）。**CDP 层未验**：需要模型 transport 把 A/B 组经 \`android_shell_exec\` 真正下发，当前会话无 bridge 工具面。验收任务由外部模型经 adb 编排，非设备内模型（设备未配 LLM）。 | 跟进 issue #834 钉住 A/B 组 41 条断言清单；bridge transport 就绪后跑 \`node scripts/verify-screen-scope-01410.mjs --layer=bridge --receipts=<json>\` 收口 |
| \`S-22d\` / \`S-20i\` 仅由 judge 层覆盖，真机未确认 | 这两条（\`input touchpad -d 7 tap 1 2\`、\`wm reset -d 7\`）依赖「目标确为已注册虚拟屏则放行」。handler 层构造 service 时不注入 controlQueue（为保证零设备 I/O），拿不到虚拟屏注册表，故这两条在该层被跳过，仅由纯函数层（judge）覆盖。设备层跑的是 B 组其余 14 条。 | 真机确认方式见 #834：先建虚拟屏拿到已注册 displayId，再下发这两条断言放行 |

## 文案面剩余缺口（2026-10-29）

| 项 | 当前事实 | 结论 / 后续 |
|---|---|---|
| 测试通知的标题/正文只有中文 | `NotifyCenter.sendTestAll` 的五条测试通知用了写死的中文字面量（「测试提问」「测试会话」「已完成 · 这是一条工作汇报测试」等）。把 UI 语言切成英文后，系统通知栏里这五条仍显示中文（真机截图已确认），而开关点击后的落点提示已正确显示英文。 | 面只出现在「发送测试通知」自证按钮，不影响真实事件通知（真实通知的标题/正文由引擎帧提供）。修法：把 `sendTest` 里的字面量改成 `UiText.t(app, zh, en)`，并在 `AppLanguageTest` 补一条形态断言。 |
| 原生离线插件面板无双语 helper | `PluginOfflinePanel.kt` 全文没有 `UiText.t`/`t(zh,en)`，其「已启用/已停用，重启引擎后生效」「修改失败」等提示只有中文。 | 与本次修的两处同一类问题，但该面板整体缺英文（不是漏一处），单独收口更合适。 |
## 命令菜单标题的本地化能力缺口（2026-11-02）

| 项 | 当前事实 | 结论 / 后续 |
|---|---|---|
| `store` 在「+」菜单里的标题是命令 id，无法在插件侧改成中文 | 上游 `ui-input-trigger` 的行标题是 `item.label ?? item.name`（`MenuView.tsx:186`），而 `label` 只有**客户端命令贡献**能给（`ui-commands` 的 `CommandContribution.label?()`，`contract.ts:105`）；宿主命令目录的 `CommandDescriptor` 只有 `name` + `description`（`packages/interaction/commands/src/types.ts:57-66`），且贡献名与宿主命令重名会在候选合成时抛错（`ui-commands/src/client/service.ts:238-240`）。`store` 是市场插件在**服务端**注册的宿主命令（`vendor/dshmarketplace-plugin/lib/index.js` 的 `name:"store"`），因此客户端没有改标题的合法钩子。 | 真正的修法在上游：给宿主命令加可选本地化标题（目录或渲染侧）。插件侧的等价改法是把 `store` 从宿主命令改成客户端贡献，但会丢掉打字触发的 `/store`，代价大于收益，不在本轮做。同一形态的 `fast` 已修（它是客户端贡献，补了 `label`）。 |

## 引擎该不该开 gzip（2026-11-03，待评估，不在本轮）

| 项 | 当前事实 | 结论 / 后续 |
|---|---|---|
| `dsh-host-webserver` 的 `compression` 默认 `none`，全快照无人开启 | `lib/index.js` 里 `DEFAULT_COMPRESSION = "none"`，`this.gzip = resolved.compression === "gzip" ? createGzipMiddleware(resolved) : void 0`，为 `void 0` 时直接 `next()`。全树搜 `compression` 只命中这处定义与 schema；`scripts/snapshot-config/engine-overlay.json` 里的 `compression: "1.8.1"` 是 **npm 依赖版本号**，不是配置项。壳侧 `*.kt` 与 `plugins/dsh-android-bridge/src/index.ts` 搜 `Content-Encoding|gzip` 只命中 `bitmap.compress(PNG)`（无关）。 | 由 #1 内联位图调查顺带发现。**待评估，不在本轮做**：见下方三条权衡。 |

**三条权衡（评估时按此展开）**：

1. **回环带宽不是瓶颈**。引擎与 WebView 同机（`127.0.0.1` 动态端口），传输不经网络栈的真实链路。压缩换来的字节节省，在时间上大概率换不到对等收益。
2. **开 gzip 是拿 CPU 换字节**。实测该包 level 1 压缩成本 **87.9 ms（`gzipSync`）/ 95.3 ms（streaming）**，而剥掉 2.29 MiB 载荷后只要 **2.1 ms**。也就是说这份 CPU 成本几乎全部由内联位图造成。若开 gzip，需要同时决定是否先剥内联图，否则等于给每次响应加一笔可观的同步 CPU。
3. **影响面是所有 bundle，不只这一个**。`createGzipMiddleware` 挂在全局路由上（`this.gzip(req, res, next)`），一旦开启，所有 `platform === "web"` 的 bundle 响应都会走压缩。收益与风险都要按全集评估，不能只看单个包。

**已有的缓存事实（评估前提）**：bundle 响应带 `IMMUTABLE_CACHE = "public, max-age=31536000, immutable"`，浏览器侧一年内不重复取。因此即使开 gzip，压缩成本也只在**首次请求**发生，不是每次冷启动。这一条会显著削弱「开 gzip 省时间」的论据，评估时必须计入。

**复现**：`node scripts/perf-audit-lead/b1-gzip-method.mjs <client.js>`；引擎侧判据 `grep -n 'DEFAULT_COMPRESSION\|compression ===' <webserver>/lib/index.js`。

## 下载页摘要展示改为三态（2026-11-04，issue #1394）

| 项 | 当前事实 | 结论 / 后续 |
|---|---|---|
| 摘要展示从「有值即显示」改为「证明不了就说未验证」 | `webpages/src/assets/digest.js` 判据把 SHA-256 展示分三态：`verified` / `unverified`（旧 seed 无 `manifestSha256`、拉不到 MANIFEST、或 seed 自洽检查不过）/ `mismatch`（manifest 摘要对不上，或某条 APK 摘要与 manifest 条目不同）。**旧 seed 显示「未验证」是预期行为，不是回归**。 | 跑一次 `node webpages/tools/build.mjs --refresh` 会把 `manifestSha256` 写进 `data/releases.json`，下一次构建自动转 `verified`。**不要把「未验证」当缺陷去改成「已验证」**——那正是 #1394 修掉的东西。 |


## 退役插件门禁：本仓已接线，协调仓 CI 未点名（2026-11-04，PR #1553）

| 项 | 当前事实 | 结论 / 后续 |
|---|---|---|
| `check-retired-plugins.mjs` 的 `ciCoord: true` 只兑现了一半 | 本仓已接线：`check-release-gates.mjs` 门禁表 + `build-apk-013.ps1` 链尾真实执行点 + `build-apk.mjs` 的 `GATE_SCRIPTS` 与执行段 + `.github/workflows/pr-gate.yml` 接线面聚合断言（`check-gate-skips` / 静态 `check-release-gates` 均 PASS）。协调仓 `.github/workflows/pr-gate.yml` 未点名这道门。 | **已知缺口，本轮不修**：镜像同步已停止维护，跨仓改一个「那边 CI 也跑这道门」的收益低于两处接线不一致的风险。协调仓若恢复镜像维护，需在那里补一行 `node scripts/check-retired-plugins.mjs`。 |
| 缺口的影响面 | 协调仓 CI 不会跑这道门 ⇒ 若有人在**协调仓**的构建入口重新引入退役插件引用，本仓门禁扫不到（扫描面是 7 个 apk 仓入口，见该脚本的 `TEXT_ENTRIES`/`JSON_ENTRY`）。 | 本仓两条构建链与 PR Gate 仍会拦；发布只走本仓链，故不阻塞发版。 |

## `check-code-map.mjs` 的 `--only` / `--derive-anchors` 会写出「解析不了」的 `path@hash` 锚点（2026-11-04，PR #1553 实测）

| 项 | 当前事实 | 结论 / 后续 |
|---|---|---|
| 无包围符号的行（Markdown 行、顶层注释、表格行）会被推成 `path@<hash>` 内容锚 | 对这类行跑 `deriveAnchorFor` 得到的都是 `content` 分支（实测 15/15），而 `parseDoc` 的 `ANCHOR_RE` 只认 `path:line` 与 `path#Symbol` 两支 ⇒ **迁移后该锚点静默失校**。一次 `--only --write` 会让 22 处引用变成没人校验的死文本（`parseDoc('AGENTS.md@e2511d29')` 返回 `anchors=[]`）。 | **必须修，但不在本轮 PR**：要改判据（让 `ANCHOR_RE` 认 `path@hash`，或让 derive 对无符号行保留 `path:line#expect=`）并补自检。在修好之前：**禁止用 `--only --write` / `--derive-anchors --write` 刷基线**，只用「按内容逐条重钉」。 |
| 为什么这条比「文档数字过期」更严重 | 门禁**以为自己还在守**：`check-code-map` 会 PASS（因为读不到那个锚点了），而实际引用已经没人看。下一次有人改 `AGENTS.md` 那一行，不会有任何红。 | 记入 §5.3 的维护纪律：改执行地图锚点只走「原行 `#expect` 重钉」，禁止整份 derive。 |
## 0.2.2-rc.1 适配期的「不可发布」窗口（2026-11-04，PR-2）

| 项 | 当前事实 | 结论 / 后续 |
|---|---|---|
| peer 声明已指向 0.2.2-rc.1，但插件 API 面迁移未完成 | PR-2（`adapt/022-pin`）把 11 个插入行（3 个子仓 + 8 个插件 + 2 个 vendor）的 `@deepseek-ai/*` peer/dev 依赖从 `0.2.1-rc.3` 抬到 `0.2.2-rc.1`、`cordis 4.1.0`、`schemastery 3.19.0`——这一步是**为了不被上游 boot 期 peer 判定静默 disable**（症状：设备上功能面消失而进程照常起）。API 面迁移（`tools.resolve/executable`、session projection 注册改异步、PTC 控制通道改 birpc、`run_code` 取消 ABORTED、市场改名「自定义插件索引」）在 `adapt/022-plugins`。 | **门禁绿 ≠ 可发布**：`#1544` 同步登记。在 `adapt/022-plugins` 的实跑（起 0.2.2-rc.1 引擎 → 建会话 → 发一次工具调用）通过前，**不得发版**。这句话是给下一个人看的闸，不是免责声明。 |
| 拒绝了 `contract.runtimeCompat.exemptions` 那条路 | 该字段能把「暂未验证」写成「广而告之的例外」，半年后没人敢删。本轮明确不登记豁免，宁可让 `check-contract` 保持「peer 必须抬」的硬判据。 | 后续若真需要豁免，必须在同一条里写清「哪天、凭什么证据可以删」，否则不接受。 |
