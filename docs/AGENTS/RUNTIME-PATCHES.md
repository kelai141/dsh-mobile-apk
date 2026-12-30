# RUNTIME-PATCHES.md — assets/patched/ 运行时补丁登记

> 职责：设备端完整覆盖资产与构建期补丁登记。活动构建期清单由 `scripts/patches/registry.json` 生成；运行 `node scripts/check-maintenance-docs.mjs --write` 更新，省略 `--write` 检查。§2 的尺寸/hash 按各行实测日期登记（夹具复算 + 现产物对账）；历史重出章节里的数字是当时批次记录；当前产物同源性与验收状态见对应版本阶段交接和最终产物证据。
>
> 默认引擎采用官方预发布版本 `dsh-v0.4.0-rc.1`，提交 `a27af8b2726eccfcbdbffc1c79b5100248bb81bc`。构建输入见 `scripts/contract.json` 和 `scripts/snapshot-config/engine-overlay.json`。

## 1. 机制（EngineManager.kt）

- **路径速查**：解压根为filesDir（usr/home），目标包根由EngineManager.applyRuntimePatches构造；见 [源码入口](<dsh-mobile-apk/app/src/main/java/com/dsharnessmobile/shell/EngineManager.kt#L1025-L1065>)。
- **触发时机**：每次startEngine真正spawn前调用applyRuntimePatches；快照刷新后重新比对，幂等。
- **覆盖式全量替换**：applyAssetPatch读取完整asset并整文件写入目标，不是delta/行级补丁。
- **内容指纹判定**：目标存在且contentEquals资产才跳过；固定marker不能替代字节对账，历史旧marker曾掩盖新资产。
- **目标包缺席即跳过**：目标父目录不存在时不落补丁（宁缺毋滥不留死覆盖）。
- ~~hashAdaptive~~（0.13.7fx-1 随 web-frontend-index.html 退役，理由见 §8）：曾用于让 patched 模板跟随引擎 dist 的 content-hash bundle 名；`adaptIndexHashes` 已随 asset 一起删除。
- applyAssetPatchAppend为历史备用，无当前调用方；不要把它当profile配置传输路径。

## 2. 文件逐项登记

下表为 0.4.0-rc.1 的目标资产，尺寸和摘要来自对 npm 原始文件按 registry 顺序施加全部引擎补丁后的结果。集成时须同步出厂资产，再与最终快照核对。目标根为快照内的 `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`。构建时按目标 ABI 对每个快照逐字节复检，旧版重锚记录保留在后文。

| asset 文件（字节） | 目标快照路径（注册行） | 状态 | 作用 / 来源线索 |
|---|---|---|---|
| attachment-local-index.js（**52,718**，SHA-256 `4961c13f421ff89d2dc6920177d5fa7add766f2bfc047adf0e0c1d5e5d871bdd`，`0.4.0-rc.1`） | dsh-attachment-local/lib/index.js（applyRuntimePatches） | 生效 | F2持久化保护继续保留；P1取消请求原字节透传，E1增加主动访问时间及手动清理兼容声明。与构建期快照逐字节同源，避免启动时回退旧实现。本地归一化默认像素预算2048²、最长边8192，与请求预览长边1600是两层不同策略。验证记录见 `docs/contrib/kelai141/2026-11-01-image-preview-and-manual-reclaim.md` |
| session-persistence-jsonl-index.js（**169,334**，SHA-256 `d6f22eb6b92433b07dc7f77f849e11a5957e1b559e648cc811ab4d46c707652b`，`0.4.0-rc.1`） | dsh-session-persistence-jsonl/lib/index.js（applyRuntimePatches） | 生效 | 0.13.7 重出 + 0.13.8-b 追加 F5/F7（与构建期同源）+ 0.14.2 随引擎 0.1.7-rc.1 换代重建（§7.4）：两处 link(2) 站点带 EACCES/EPERM/ENOTSUP → rename 回退，发布独占语义由模块级 `dshMobileClaimExclusive/ReleaseClaim` 恢复（O_EXCL 占位 + 失败回收）。**0.14.0 review C1 实锤**：v0.14.0-preview 资产曾是「内联占位 + helper 占位」双占位坏版本（恒 EEXIST 恒 false，旧会话迁移永久失败并留 0 字节毒文件）——修复 = F7 补丁增加 v1→v2 收敛分支 + 本资产从快照重出 + 门禁升级为逐字节比对。行为回归 `scripts/patches/tests/{spj-migration-link-f5,publish-exclusive-reclaim}.test.mjs`（后者支持 `--asset` 直测资产本体） Discovery excludes timestamped delete bins and same-project tombstones whose original path matches the decoded header. Direct reads still validate the full identity. See `scripts/patches/tests/session-delete-staging.test.mjs`. |
| fs-local-index.js（**22,205**，SHA-256 `ce5673416dd02aa9ee6189750c3b19c02511ae6ebcb718faf14b0fede4bd274f`，`0.4.0-rc.1`） | dsh-fs-local/lib/index.js（applyRuntimePatches） | 生效 | **0.14.1 重新入册**（apk issue #246）：`writeFileAtomic` 的 `createIfAbsent` 发布站点是全包唯一的 `link(2)` 调用，且该分支失败即抛、无任何回退 → Android 应用域恒拒 hardlink ⇒ 真机上 `write` 工具建不了任何新文件（覆盖已存在文件走 `rename`，正常）。与构建期 `fs-local-link-F8` 逐字节同源。**本资产是 0.13.3 退役资产的重新入册**——当年退役理由「上游 0.1.2-rc.1 已原生覆盖 rename 回退」对 `createIfAbsent` 站点不成立（0.1.5-rc.1 实测：全文仅此一处 `link` 调用，`EACCES`/`EPERM`/`ENOTSUP` 无任何处理）。补丁判定走内容指纹而非内嵌标记。行为回归 `scripts/patches/tests/fs-local-link-f8.test.mjs`（支持 `--asset` 直测资产本体） | **0.14.2 追加 `fs-local-digest-guard-B`**（版本守卫摘要 CAS 兜底）：资产必须同时含 F8+B 两个 marker，否则引擎启动时会把 B 覆盖回「只有 F8」的旧字节 ⇒ 真机上 B 等于没修（实测踩到：旧资产 43,405 B 与当时快照逐字节一致，门禁因快照陈旧而不响）。重建方式 = 取出厂态 fixture 按 registry 顺序施加该文件全部 engine 补丁（0.14.2 批产物 47,793 B，后续批次为 47,826 B），**禁止手改**；门禁见 §7.5 |

已退役资产（不在 `assets/patched/`，`applyAssetPatch` 注册行同步移除，勿再引用）：`primitives-index.js`、`fs-local-index.js`（0.13.3 批退役，d377abc——link(2) 回退族改由构建期补丁承担；**0.14.1 已重新入册，见 §2 的 fs-local-index.js 行与 §7.1 的 `fs-local-link-F8`**——退役时该回退并未真正落到构建期补丁，`createIfAbsent` 站点成了覆盖空洞）；`web-frontend-index.html`（0.13.7fx-1 退役，§8）；`llm-deepseek-index.js`（rc.2 起遗留死资产，随重出批删除）。

## 3. 维护约定（硬约束）

1. **全量替换非 delta**：asset 必须是目标文件的完整拷贝（在原文件基础上改后整体入库）；不允许只存 diff 片段或手写残缺文件——applyAssetPatch 直接 writeBytes 整写，半截文件 = 引擎启动即崩。
2. **跟随上游引擎重新生成**。从对应版本原始产物重出三条资产，施加全部当前补丁。对两种 ABI 分别运行 `node scripts/check-runtime-assets.mjs <abi> --require`，核对实际快照中的文件字节与行为。§2 记录当前资产的身份。§7 及以后各历史批次的验证结论仅对对应版本有效。
3. **禁止随手重生成**：内容指纹机制意味着 asset 与目标「看起来差不多但字节不同」就会触发重写——不得用本地构建产物/不同 minify 形态随手替换 asset；改动须走完整链路验证（引擎起得来、市场/会话/附件功能实测）。
4. **新增补丁**：applyAssetPatch 注册新条目 + 本表登记；优先评估上游新版本是否已修复（能不补则不补）。

## 4. 施加结果验证方法

- **日志锚点**（LogCollector/logcat，EngineManager.kt 内 Log.i/Log.w/Log.e）：
  - runtime patch applied/updated日志表示本次实际写入；精确函数锚点见本节源码入口。
  - runtime patch skipped (target package absent)表示目标缺席，按上游变更评估，不留死覆盖。
  - runtime patch asset missing表示打包遗漏，不是功能通过。
  - `index hash adaptation failed; keeping bundled patch`（hashAdaptive 已于 0.13.7fx-1 随 web-frontend-index.html 退役，见 §8；该日志行不再产生）。
- **产物抽验**：从 APK 内 assets/patched/ 取出与快照解压树目标文件做字节比对（contentEquals 同一判定）；发布链可用 `tar -xO` 抽验快照内目标文件（AGENTS.md 惯例）。
- **行为抽验**：剪贴板复制（primitives）、附件上传图片（本地归一化与请求预览两层限制）、WebView 沉浸式与老内核插件列表（web-frontend）、会话持久化/文件工具（fs-local、session-persistence-jsonl）。

## 5. 机制演进史（改动前先读，防止重蹈）

| 事件 | 教训 / 产物 |
|---|---|
| v1→v2 asset 更新被跳过 | 固定 marker 字符串在目标文件更新后仍命中 → 新 asset 永不落盘；改为内容指纹判定（:404-405、:432-434） |
| 2026-08-23 前端审核 CRITICAL#4 | 引擎升级换 bundle hash → patched 模板旧引用 404 白屏；加 hashAdaptive（:435-438、:471-490） |
| v0.12.4（rc8）迁移批 | onImagePicked/describeImage/bundle-hardening/textzoom 四补丁删除（上游 rc.8 原生覆盖 + textzoom 功能取消）；textzoom 桥方法保留（:413-416） |
| rc.1 → rc.2 链路 | rc.1 丢 rename 回退 → fs-local/session-persistence-jsonl 两补丁补回；rc.2 原生捆绑 vision-exp → llm-deepseek 补丁退役为遗留资产（:399-425） |
| 0.14.1 文件写工具链路 | `write` 工具在 Android 上**建不了新文件**（`createIfAbsent` 的 `link(2)` 无回退，apk issue #246）→ fs-local 重新入册 + 构建期 `fs-local-link-F8`。教训：退役理由「上游已原生覆盖」必须**逐站点**核对，不能按文件整体判定——上游把回退加在替换路径上，而新增的独占创建路径又裸用了 `link(2)` |
| 目标包缺席语义 | 上游裁包（如某版本依赖图变动）时跳过而非报错/硬写，避免死覆盖（:440-446） |

## 6. 与本仓 scripts/patches/ 的分工边界

**本仓 `scripts/patches/`（apply-patches.mjs + registry.json + data/compat-map.json）是快照注入链的构建期补丁框架**，按 `scope` 分两路：
- `scope: vendor` 打 vendor 固化插件（dshmarketplace-plugin B/D + **U2 exact-route browser-session 鉴权**；dsh-undo-savepoint E1-E8 + **S1 safe 保留自有插件** + **U1 `/api/undo` connection/token 鉴权与 no-store**），在 `build-apk-013.ps1` 阶段施加；对应行为回归在 `scripts/patches/tests/{undo-route-auth,market-route-auth}.test.mjs`。
  - **2026-09-26 追版**：两个插件都追到上游新版（marketplace 0.1.5→0.1.7、undo 0.3.8→0.4.9）。已退役：marketplace A（上游 0.1.7 原生修 next 兜底）、marketplace C（上游 0.1.7 用 `installCheck==="passed"` 过滤掉不可安装条目）；新增 undo S1（safe 生成对齐壳侧 `SafeMode.kt`：只摘第三方、保留 `@dsh-android/*` 与全部 `disable` 行——上游原实现整份覆写会重开无鉴权的 `client-hmr` SSE）。详见各 vendor 的 `PATCHES.md` 与 `registry.json` 的 `retired` 段。undo 0.4.9 另有安全收益：`settings.yaml` 纳入脱敏（0.3.8 时代在快照范围内却不脱敏 ⇒ 明文进包）。
- `scripts/check-api-route-auth.mjs` 与 `api-route-auth-policy.json` 不属于运行时 asset：它们扫描所有 mobile-owned WebServer registration source，要求 protected guard 或窄公开白名单，并在本地/云端/CI/发布链接线。file-incoming 的 queue、claim、content、complete、clean 五个 exact route 均属于 protected 面；content 只接受进程内 ticket，不能返回源绝对路径。
- `scope: engine` 打引擎树内上游包，在 `build-snapshot-013.mjs` 0f 步施加并逐个复查 marker / exact verifier；当前活动清单见下方生成区。§7 的批次说明记录历史实现，不作为活动全集。

### 6.1 当前活动构建期补丁（registry 生成）

<!-- generated:active-registry:start -->
| 活动补丁 ID | scope | 目标 |
|---|---|---|
| `image-expiry-E1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js` |
| `image-request-preview-P1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment/lib/index.js` |
| `image-history-batch-offload-I1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js` |
| `managed-port-bind-EP1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js` |
| `webserver-lazy-compression` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js` |
| `profile-link-skip-PL1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js` |
| `appboot-compile-resolution-S2` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js` |
| `sidebar-bubble-reorder-B1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js` |
| `market-B` | undefined | `dshmarketplace-plugin/lib/index.js` |
| `market-D-server` | undefined | `dshmarketplace-plugin/lib/index.js` |
| `market-route-auth-U2` | undefined | `dshmarketplace-plugin/lib/index.js` |
| `market-D-client` | undefined | `dshmarketplace-plugin/lib/client.js` |
| `market-E-collapse` | undefined | `dshmarketplace-plugin/lib/client.js` |
| `market-F-pages` | undefined | `dshmarketplace-plugin/lib/index.js` |
| `market-F-client` | undefined | `dshmarketplace-plugin/lib/client.js` |
| `market-G-state` | undefined | `dshmarketplace-plugin/lib/client.js` |
| `market-J-fullpage` | undefined | `dshmarketplace-plugin/lib/client.js` |
| `undo-E1` | undefined | `dsh-undo-savepoint/lib/client.js` |
| `undo-E2` | undefined | `dsh-undo-savepoint/lib/client.js` |
| `undo-E3` | undefined | `dsh-undo-savepoint/lib/client.js` |
| `undo-E4` | undefined | `dsh-undo-savepoint/lib/client.js` |
| `undo-E5` | undefined | `dsh-undo-savepoint/lib/client.js` |
| `undo-E6` | undefined | `dsh-undo-savepoint/lib/client.js` |
| `undo-E7` | undefined | `dsh-undo-savepoint/lib/client.js` |
| `undo-E8` | undefined | `dsh-undo-savepoint/lib/client.js` |
| `undo-safe-align-S1` | undefined | `dsh-undo-savepoint/lib/core.mjs` |
| `undo-safe-transaction-S2` | undefined | `dsh-undo-savepoint/lib/core.mjs` |
| `undo-api-auth-U1` | undefined | `dsh-undo-savepoint/lib/index.js` |
| `narb-android-N1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/node-addon-require-builtin/lib/index.js` |
| `flock-android-F3` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/node-addon-system/lib/flock.js` |
| `attach-durable-F2` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js` |
| `spj-migration-link-F5` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js` |
| `publish-exclusive-F7` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js` |
| `spj-compaction-dedup-C5` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js` |
| `sqlite-storage-wal-vacuum-S1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js` |
| `session-query-wal-vacuum-S2` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-query-sqlite/lib/index.js` |
| `fs-local-link-F8` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-fs-local/lib/index.js` |
| `combo-probe-P1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js` |
| `session-client-time-zone-1950` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/client.js` |
| `client-index-loader-barrier-G2` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-frontend-static/lib/index.js` |
| `frontend-index-no-store-C1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-frontend-static/lib/index.js` |
| `appboot-scope-fastpath-S1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js` |
| `plugin-pnpm-platform` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-plugin-manager/lib/index.js` |
| `typert-registry-scan-C4` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-typert-loader/lib/index.js` |
| `perf-compile-cache-flush-N2` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js` |
| `boot-third-party-isolation-G3` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js` |
| `boot-attribution` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/cordis-plugin-loader/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/cordis/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-app/lib/index.js` |
| `external-draft-conversation-seam-J1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js` |
| `arkweb-resource-protocol-H1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-resources/lib/client.js` |
| `reference-drill-F6` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-reference/lib/client.js` |
| `terminal-inspector-android-D1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-subprocess-local/lib/runner-launch-2f_K_dxk.js` |
| `pi-upstream-streaming-020` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js` |
| `sealed-reasoning-1304` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/models.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/anthropic-messages.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js` |
| `mimo-thinking-toggle-056` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js` |
| `pi-toolcall-G2` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js` |
| `fs-local-digest-guard-B` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-fs-local/lib/index.js` |
| `ptc-argv-L1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/index.js` |
| `ptc-android-native-A1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/index.js`<br>`usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js` |
| `file-upload-restart-R1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-file-upload/lib/index.js` |
| `inspector-worker-expose-internals-472` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-experimental-inspector/lib/index.js` |
| `market-K-mobile-index` | undefined | `dshmarketplace-plugin/lib/index.js` |
| `market-L-mobile-count` | undefined | `dshmarketplace-plugin/lib/client.js` |
| `settings-account-feedback-entry` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-account/lib/client.js` |
| `zsh-fpath-A1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-subprocess-local/lib/index.js` |
| `terminal-shell-candidates-T1` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-terminal-controller/lib/index.js` |
| `custom-endpoint-discovery-960` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js` |
| `custom-first-model-row-960` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js` |
| `model-catalog-section-labels-960` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js` |
| `mobile-preview-notice` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js` |
| `android-quote-placement` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js` |
| `chat-tail-metrics` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js` |
| `streaming-markdown-budget` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js` |
| `chat-navigation-reuse` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js` |
| `chat-flow-window` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js` |
| `history-page-budget` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/index.js` |
| `session-stop-handles` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/index.js` |
| `draft-persistence` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist/assets/index-BhM5BQUM.js` |
| `draft-persistence-lifecycle` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js` |
| `conversation-input-dock` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js` |
| `conversation-partial-stop` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js` |
| `session-delete-staging` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js` |
| `incoming-workspace-delete-host` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-workspace-controller/lib/index.js` |
| `incoming-workspace-delete-menu` | engine | `usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-workspace/lib/client.js` |

已退役登记：`market-A`、`market-C`、`atomic-stale-lock-F4`、`sidebar-keep-wide-B2`、`client-registry-scan-C4`。历史章节保留退役前语义；活动状态以本表和 registry 为准。
<!-- generated:active-registry:end -->

内置来件工作区：Android 壳启动时只传入固定目录的绝对路径。工作区控制器在列表投影和删除命令处先匹配原路径，再匹配该目录当前解析到的规范路径（即使目录自身是链接）；旧版私有别名仍须解析为同一目标。仅凭同名、后缀或客户端标记不会阻止普通工作区删除。

`custom-first-model-row-960` 同时覆盖首行初值、ModelListEditor 候选采纳的空行/编辑状态回收及提交防御。只在提交时过滤无效：空行会先令 ready=false，用户根本无法提交。旧版两段完整补丁可精确升级；半补丁与上游采纳锚点漂移拒绝写回。完整 DOM 流程与旧行为负控见 `dsh-client-ui-responsive/tests/custom-provider-form-960.spec.tsx`，由 PR Gate 运行。

**与本节 assets/patched/ 的分界**：同一份引擎文件的修复若能在构建期落地（随发行快照固化），优先走 `scope: engine`；运行时 asset 只承担「必须每次启动前覆盖」或「与引擎版本无关的壳侧定制」（见 §3-2）。已退役：pi-drift-F1（上游 0.1.5 原生 strict/deferred 校验）。**assets/patched/ 是设备端运行时补丁**——壳在每次引擎启动前对快照内上游引擎包做覆盖。两者层不同、目标不同、幂等机制不同（构建期 = registry 幂等标记；运行时 = 内容指纹），勿混用；构建期补丁登记见协调仓 scripts/patches/README.md 与 registry.json。

### 6.2 `appboot-scope-fastpath-S1` 缓存生命周期

S1 的三张 Map 只属于一次 BFS 扫描的局部 `dshMobileScan`。`collectInstallationScopePackages` 与 `dependencyClosure` 各自创建上下文，并把同一对象传给本次扫描的 `realModuleDirectory` / `packageDirFromAnchor` 调用。源码中不保留模块级缓存，因此下一轮扫描和并发扫描都不继承旧结果；非扫描路径仍直接 realpath，符号链接仍走完整 realpath。回归断言同时检查无模块级变量、两个入口各有局部上下文，以及两处调用各出现两次。[生命周期说明与实现](<scripts/patches/data/appboot-scope-fastpath-S1.mjs#L21-L24>)、[入口上下文](<scripts/patches/data/appboot-scope-fastpath-S1.mjs#L90-L116>)、[回归](<scripts/patches/tests/appboot-scope-fastpath-s1.test.mjs#L65-L79>)。

### 6.3 引擎 0.4.0-rc.1 的补丁与验证

当前夹具取自 45 个 npm 发布包中的 104 份未修改文件。保存 tarball、文件、登记表和 overlay 的 SHA-256，并在 `manifest.json` 中标明来源。旧版夹具留作历史对照。运行 `node scripts/probe-engine-anchors.mjs --fixtures` 会重新采集并按登记顺序实际施加引擎补丁。`--capture-only` 只采集，不能用作施加成功的证据。

- G3 启动隔离读取 `dsh-base` 和 `dsh-web-app` 的 `cordis.patch.yml`。两份清单都以伴随夹具提供，使探针能验证真实装配成员。缺失装配信息时保留原有保守判定。
- 终端检查器和草稿存储分别在 `dsh-subprocess-local/lib/runner-launch-*.js`、`dsh-web-frontend/dist/assets/index-*.js` 中。探针、夹具门禁和实际施加共用 `resolveEnginePatchTarget`。限定包、目录、文件前缀和内容锚点，必须唯一命中。本次产物为 `runner-launch-2f_K_dxk.js` 和 `index-BhM5BQUM.js`。
- PI 依据上游 `patches/@earendil-works__pi-ai@1.11.0.patch`，只修改 `openai-completions.js`。其余五个 provider 作为伴随夹具核验原有增量解析。先施加官方补丁，再处理推理信封和 G2。用 `tests/reasoning-envelope-1304.integration.mjs` 的本机 HTTP/SSE 服务核对流式工具参数、Gemini 签名及持久化回放。对已施加全套补丁的隔离安装设置 `DSH_REASONING_PREPARED=1`、`DSH_REASONING_RUNTIME`（pi-ai 包目录）和 `DSH_REASONING_ADAPTER`（dsh-llm-pi-ai 的 lib/index.js）可再验缺少 index 和 id 的续块。
- 来件工作区使用默认环境的主目录。首次列表、增量投影、串行删除时都通过环境注册表读取，删除时重新判断规范路径。会话扫描保留上游对 `.dsh-mkdir-` 临时目录的过滤，同时排除旧版删除暂存目录。历史分页使用本版本实际的 `MESSAGE_TYPES` 绑定，避免只在触发长会话分页时才暴露未定义变量。
- PTC 的源码入口为 `src/worker.ts`，产物入口仍在 `lib/index.js`。两条路径均核验 ProgramWorker、启动参数和隔离策略，缺少关键锚点就停止。附件持久化在硬链接受限时只移动暂存文件，别名改写只读元数据，保留原始对象。目录同步遇到普通存储错误仍须失败。
- 客户端组合验证先执行全部引擎补丁，再跑 Chrome 83 语法降级并复扫。实际浏览器启动测试要使用宿主兼容插件，分别检查匿名请求、授权入口、模块加载和横竖窗口的工作区。桌面浏览器结果不能代替 Android WebView 与用户操作验收。

### Android 引用浮条的快照校验

`android-quote-placement` 保留上游选择方向和非 Android 定位逻辑。#2145 的选区操作由 `dsh-message-quotes` 创建，位置由 `dsh-client-ui-chat` 计算。流式 Markdown 组件必须保留 `textInteractionSource` 与完成态传递，跨消息选择继续交给上游处理。Android 将长按移交系统时可能只发出 `contextmenu` 和 `pointercancel`。仅在同一触摸选区接续上游的 `updateSelection`，保留已认领的菜单、键盘和其他平台的取消行为。`requiredMarkers` 核对完整的 `nativeFlippedBelow` 和 `androidSelectionHandoff` 条件。补丁写入时沿用 Chrome 83 语法降级后的空格格式，使原始文件和降级后的 `dsh-client-ui-chat/lib/client.js` 都能逐字核验。改动此条件时同时检查降级后的真实产物，并验证只按聊天区剩余空间判断的旧实现仍会被拒绝。

### 长会话的计算与交付边界

| 位置 | 可省略的工作 | 一致性条件 |
|---|---|---|
| 长轮次 `conversation-partial-stop` | 当历史窗口已满且只剩同一未结束轮次的片段时，从已加载步骤识别轮次 ID | 保留运行状态、交互等待、子会话、移除状态和停止范围检查。起点重新载入后由正常状态判断 |
| 输入区 `conversation-input-dock` | 把输入订阅下放到实际使用者，输入不再使会话父级和宽度计算跟着执行 | 原有渲染槽仍收到每次更新。会话切换继续走上游的订阅清理 |
| 流式正文 `streaming-markdown-budget` | 以同一渲染器最近收到的文本判断连续追加。活跃尾部达到 2,048 个 UTF-16 单元时最小间隔 64 ms，8,192 起 120 ms | 待显示的尾部被改写、回退时立即更新，回到已渲染文本时取消等待。短消息、未闭合代码块保持原路径。标签变化和结束态立即处理，卸载取消定时器。连续追加不延后首次确定的期限 |
| 轮次导航 `chat-navigation-reuse` | 轮次顺序不变时只重算受影响的预览，包括移动前后和删除的轮次 | 顺序变更走完整重建。真实预览变化仍会复制有序索引 |
| 聊天正文 `chat-flow-window` | 内置 `ChatFlow` 只为可见轮次和最近使用的轮次挂载正文。正文追加且分组未变时复用索引 | 保留完整的会话数据、分组、渲染槽参数和导航索引。滚动接近占位区时按原顺序恢复整轮。选区、焦点、展开中的控件和分页交界可临时超出预算 |
| 历史读取 `history-page-budget` | 只对带 turnWindow 的分页请求增加 1,024 条记录、512 KiB 的软上限，缩小首屏传输和投影 | 截至 `throughSeq` 的首屏保留上游窗口内进行中轮次的 `turn/start`，使客户端能识别并停止该轮。已结束、向前翻页或没有起始标记时沿用原分组切分。进行中的轮次和不可拆的工具、事件引用组可超限 |
| 会话释放 `session-stop-handles` | Web 控制器按 Agent 实例保存创建、恢复、复用和分支生成的句柄。在工作区请求停止时等待空闲实例释放 | 删除和显式要求停止活动的归档都会派发该事件。运行中或由其他控制器持有的 Agent 仍由原有逻辑管理。工作区保留锁检查与超时判定 |
| 草稿 `draft-persistence` | 只合并前台、非空、仅草稿变化的同步存储，第一笔起 200 ms 内按最新值写入 | 清空、发送、切换和页面生命周期边界主动提交。删除持久化记录时立即取消待写并释放当前写入者。普通卸载保留同一存储的重挂能力。支持 `FinalizationRegistry` 时，废弃写入者被回收后按身份清理索引，不影响同名新实例。系统强行终止进程时仍可能损失尚未提交的编辑 |

七个补丁共用 0.4.0-rc.1 的真实发布夹具，草稿的存储和生命周期入口是一对。多条补丁作用于同一个文件时，`check-engine-overlay.mjs` 对每条补丁的标记取并集，精确验证器独立执行。仅保留输入区标记且缺少草稿生命周期标记的会话文件会被拒绝。回退时同步移除对应实现登记、测试、夹具记录和生成的活动清单并重建快照。无需修改用户数据格式。升级上游时先运行 `node scripts/probe-engine-anchors.mjs` 和 `node --test --test-concurrency=1 "scripts/patches/tests/*.test.mjs"`，再用实际快照核对补丁命中。

`streaming-markdown-budget.test.mjs` 以发布版解析器和可控时钟检查 256 次、每次 64 字符的追加，要求流式稳定后及完成态语法树与原实现一致，累计解析量低于原来的四分之一。只统计解析器输入，设备帧率和真实会话延迟须另外测量。

#### 长会话正文的挂载与回读

上游按页读取历史，导航条已有独立的可视窗口，正文却会持续挂载每个已加载的分组。补丁只改变内置正文的挂载范围。10 轮以内沿用原列表。更长的会话首开保留末尾 4 轮，再按视口补齐。通常保留最近使用的 10 轮，含尾部。未结束的轮次、非连续分组、会话级行、选区覆盖的行和当前交互所需的行优先保留。一次选择很多轮或单轮很长时，节点数量仍可增加。

尚未挂载的连续区间共用占位元素，初值每轮 480 CSS 像素。移出视口时记录实际高度与顶部间距。滚动时按需恢复原有行，并按可见锚点的剩余位移校正滚动位置。单帧位移超过一个可读视口时，先挂载覆盖面积最大的轮次，下一帧按最新位置补齐边缘。选区内、接近历史顶部和普通速度滚动时一次补齐。已加载的远端目标先挂载再交给原导航逻辑。向前翻页和等待加载的跳转在提交新列表时保留交界行与目标。回底、跟随、折叠及持久化继续由上游处理。浏览器页内查找和无障碍树只覆盖当前挂载的正文，离屏轮次可通过滚动或轮次导航进入。

运行 `node --test scripts/patches/tests/chat-flow-window.test.mjs` 检查真实发布文件的锚点、组合施加和挂载行为。浏览器和 WebView 另验连续向前翻页、手动加载时原行位置、跨轮选择后滚动、跳到已加载及待加载轮次、转屏和回底。以会话事件源核对全部消息的顺序和内容，分别记录已加载与已挂载轮数。性能判据见 [长会话基准](../adapt/long-chat-benchmark.md)。

## 7. 0.13.7 重出（引擎 0.1.5-rc.1，2026-09-10）

约定不变（§3-2）：**从对应版本包文件改起，不从旧 asset 迭代**。生成器：本仓
`.tmp-upgrade/rebuild-runtime-patches-015.mjs`（锚点缺失即抛错，绝不写半成品）。

| asset | 目标 | 本次 delta（相对 0.1.5-rc.1 原文件） |
|---|---|---|
| `attachment-local-index.js` | `dsh-attachment-local/lib/index.js` | F2 祖先 fsync 守卫（`ensureDurableDirectory` 里的 `syncDirectory(parent)`；与 `scripts/patches/` 构建期补丁同源）+ **两处** link(2)→rename 回退（`publishImmutableAlias` 的 `source`、`publishStagedObject` 的 `staged.path`——0.1.5 变量名已变，旧锚点 `temporary/target` 失效）+ `publishStagedObject` 主链 `unlink(staged.path)` 容忍 ENOENT |
| `session-persistence-jsonl-index.js` | `dsh-session-persistence-jsonl/lib/index.js` | import 行加 `rename` + **两处** link(2) 站点（`link(tmp, finalPath)` 的 materialize 站 + `publishCurrentExclusive` 的发布站）在 EACCES/EPERM/ENOTSUP 时改走 rename 回退（0.1.5 锚点仍在）。0.13.8-b 追加：`unlink` 导入 + 模块级小函数 `dshMobileClaimExclusive()` / `dshMobileReleaseClaim()`，两站共用（O_EXCL 占位独占 + rename 失败回收占位），与构建期 F7 同源 |
| `web-frontend-index.html` | `dist/index.html`（hashAdaptive） | 与 0.1.5 dist 模板同源；资产里的 hash 由壳侧 `adaptIndexHashes` 跟随引擎改写，无需人工维护 |
| ~~`llm-deepseek-index.js`~~ | — | **删除**：无 `applyAssetPatch` 调用点（rc.2 原生含 vision 后已成死资产，39KB） |

校验：三份资产均 `node --check`（ESM）通过；标记串 grep `dsh-mobile link->rename fallback`（两处）、
`dsh-mobile durable-walk guard`、`already consumed the staged file`；0.13.8-b 追加
`dsh-mobile exclusive publish (F7)` / `dshMobileClaimExclusive`（asset 重出后必须在场）。

**构建期**引擎补丁的锚点与行为回归：`build-snapshot-013.mjs` 0f 步施加后逐个复查 registry marker
（缺席即拒打包），F4 另有常驻行为测试 `node scripts/patches/tests/atomic-stale-lock.test.mjs`
（fixture = 0.1.5-rc.1 产物；`.deploy-tmp/` 下的临时预检脚本不入库，勿再引用）。

### 7.1 构建期引擎补丁历史与实现说明（活动状态见 §6.1）

2026-11-02：`sealed-reasoning-1304` 补齐四家订阅的推理信封、账号/模型/端点隔离、空摘要思考行与传输进度保活。目标包括 llm-pi-ai、pi-ai Models 与原生协议适配器、ui-chat；回归及升级防线见 [REASONING-1304.md](../REASONING-1304.md)。不修改上游 checkout，不注入测试服务。

2026-10-24 追版 `0.2.1-rc.3`：PTC A1 与 MiMo 056 的精确版本守卫同步为 rc.3，未知版本继续拒绝；28 条引擎补丁在 rc.3 原始发布包上全部命中。历史 rc.2 夹具保留为 superseded，新夹具记录官方提交 `1f81c047` 与真实字节哈希。完整验证见协调仓 `docs/UPSTREAM-0.2.1-RC3-2026-10-24.md`。

2026-10-23 新增：`profile-link-skip-PL1` 仅在 profile 链接扫描中跳过权限/缺失/非目录错误，不写用户文件；`managed-port-bind-EP1` 仅在本壳 IPv4 回环监听发生 `EADDRINUSE` 时回退一次到 OS 分配端口，监听完成后发布真实端口。实现位于 `scripts/patches/data/`，真实发布夹具与负控位于同名测试文件。壳侧消费与信任边界见 `EXECUTION-MAP.md` 的 K02 端点补充。

- **inspector-worker-expose-internals-472（2026-10-21，apk #472）**：`dsh-experimental-inspector/lib/index.js` 的 `spawnWorker()` 用 `execArgv: []` 显式清空 Worker 的继承参数，丢掉壳侧启动命令里的 `--expose-internals`。`node-addon-require-builtin` 没有 android-arm64 预编译件，`requireBuiltin('internal/modules/esm/loader')` 只能走需要该 flag 的 require 回退 ⇒ Worker 内恒 `MODULE_NOT_FOUND`，`/api/experimental-inspector/bootstrap` 每启动两条 404。补丁只把该处改为 `execArgv: ["--expose-internals"]`；**不继承** `process.execArgv`，避免把 `--inspect` 之类带进 Worker。marker 供 `check-engine-overlay` 抽验；真实夹具、幂等、三向负控与 runner 集成测试见 `scripts/patches/tests/inspector-worker-expose-internals-472.test.mjs`。

- **sidebar-keep-wide-B2（2026-10-18）**：`dsh-client-ui-sidebar/lib/client.js` 让**手机形态**的 `wide` 恒真（收起态仍挂载宽内容），并取消手机收起态的内联宽度冻结。动机：上游收起 150ms 后卸载宽内容（真机 326 元素 / 约 54KB 到 66 元素 / 约 10KB），而手机抽屉由手势驱动，`ensureOpen` 的重新挂载正落在手指还按着的帧上（开方向拖动期 136ms vs 关方向 69ms）。**两条锚点必须一起打**：`lastWideWidth` 在收起期间不更新且初值等于传入 width（手机窄屏算出 56px），只改 `wide` 会让跟手首帧看到一帧压扁抽屉、设置面板路径常驻 56px 压缩抽屉。口径收窄为「非桌面 titlebar 且 `data-dsh-mobile-form`」，桌面端逐格不变（八格真值表只有「手机 + 收起 + 已 settle」一格变化）。marker 随第一条替换落进产物供 `check-engine-overlay` 抽验。真实夹具、幂等、三向负控、真值表与 runner 集成测试见 `scripts/patches/tests/sidebar-keep-wide-B2.test.mjs`。**设备实测否定了「rail 搜索按钮会消失」的源码推断**：`WorkspaceBrowser` 拿到的 `wide` 来自 shell 的 `collapsed`，不是 `SidebarRoot` 这个局部变量。

- **sidebar-bubble-reorder-B1（2026-10-17）**：`dsh-client-ui-sidebar-right/lib/client.js` 增加 `reorderIn(session, tab, before)`。复用原 store 的 `placeTab`，恢复原活动标签；仅操作当前挂载会话的 dock 同分栏，拒绝失效会话、浮动页、跨分栏与无效/无变化目标。补丁接受本代 npm 发布包锚点；Android 源码构建产物夹具本轮退役（见 §7.7），该路径的回归用例显式 skip 并打印缺席原因；未知或部分损坏字节拒绝写入。真实夹具、幂等、损坏输入和 runner 集成测试见 `scripts/patches/tests/sidebar-bubble-reorder.test.mjs`。

- **reference-drill-F6（2026-09-11，apk #163）**：`dsh-client-ui-reference/lib/client.js` 的 `onPick` 判定由
  `fileKind === "directory" && action === "drill"` 改为 `... || document.documentElement.hasAttribute("data-dsh-mobile-form")`——
  手机上点目录行行体 = 下钻进子目录（上游只把下钻绑在行尾 chevron/Tab 上，手机上点不到，用户侧表现为「@ 只能选到第一层」）；
  桌面无 form 标记，行为逐字不变。多选勾选框由注入层 `ReferenceMenuEnhancer` 负责。

| 补丁 | 目标包 | 本次动作 |
|---|---|---|
| `attach-durable-F2` | `dsh-attachment-local/lib/index.js` | 与运行时 asset **同源**：附件祖先 fsync 对 Android 应用私有祖先（`/data/user/0`）EACCES 即止步。构建期补丁服务发布快照，运行时 asset 服务「快照刷新后重施加」——两者内容一致才不会互相回退 |
| `flock-android-F3` | `node-addon-system/lib/flock.js` | 0.1.5 新增的会话写锁只有 darwin/linux 预编译 → Android 上 `ERR_FLOCK_UNSUPPORTED_PLATFORM` 让整树 boot 失败；按上游 browser-worker 先例 stub 为立即成功（单进程宿主）+ 一次性告警 |
| ~~`atomic-stale-lock-F4`~~（已退役） | `dsh-atomic-write/lib/index.js` | 历史孤儿锁回收补丁已由上游吸收；retired 登记继续供应真产物夹具，`scripts/patches/tests/atomic-stale-lock.test.mjs` 验证上游回收行为。 |
| `fs-local-link-F8` | `dsh-fs-local/lib/index.js` | 文件写工具 `createIfAbsent` 发布的 `link(2)` 回退（apk issue #246）：Android 应用域恒拒 hardlink ⇒ `write` 工具建不了新文件。`EACCES`/`EPERM`/`ENOTSUP` 时改用 **O_EXCL 占位 + rename** 等价实现 no-replace（**不能裸用 rename**——那会静默覆盖并发创建者的文件，丢掉 `link` 的独占语义）：输家仍得 `EEXIST` 与同一 `cannot overwrite existing` 拒绝文案；`rename` 失败回收占位，防 0 字节残留让之后每次创建都输掉占位竞争。运行时 asset `fs-local-index.js` 与之**同源**。行为回归 `node scripts/patches/tests/fs-local-link-f8.test.mjs`（fixture = 0.1.5-rc.1 产物） |
| `spj-migration-link-F5` | `dsh-session-persistence-jsonl/lib/index.js` | 会话迁移发布（publishCurrentExclusive，v0→v3 必经）与 materialize 两处 link(2) 在 Android SELinux 拒 hardlink（EACCES/EPERM/ENOTSUP）时改用模块顶层 rename（apk #154）；运行时 asset `session-persistence-jsonl-index.js` 与之**同源**。行为回归 `node scripts/patches/tests/spj-migration-link-f5.test.mjs`（fixture 取同代目录，如 `dsh-session-persistence-jsonl-0.2.1-rc.2`）。0.14.8：上游拆模块与 `internals.fs.link(...)` 改写后，本补丁在 0.2.1-rc.2 产物上仍 applied（§7.7） |
| `publish-exclusive-F7` | `dsh-session-persistence-jsonl/lib/index.js` | 发布独占语义找回：F5 的 rename 回退会**静默替换**已存在目标 → O_EXCL 原子占位抽成模块级小函数，F5 两站共用（publish 站输家 return false；materialize 站输家抛 EEXIST），rename 失败一律 unlink 回收占位（防 0 字节残留让之后每次发布都输掉竞争）。依赖 F5，行为回归 `node scripts/patches/tests/publish-exclusive-reclaim.test.mjs`（apk #170 / FX-207.1+207.2）。0.14.8：与 F5 同批在新产物上 applied 2/2；夹具换代后该文件产物变为 149,673 B（§7.7） |
| ~~`boot-pending-G1`~~（0.14.2 撤销，不在册） | `dsh-app-boot/lib/index.js` | 非官方包 pending 降级为告警并继续启动（第三方插件 inject 了 client-only 服务 → 永久 pending → 整树 boot 失败）；FAILED 与官方包 pending 仍致命（0.13.5 W1b / apk #126 P3）。**0.14.2 追 0.1.7-rc.1 时撤销**：`requiredStartupEntryIds` 与本方行面无交集（要修的场景不存在），且 `const failures = [];` 锚点会误匹配 `auditStartupEntries` 的同名声明——维持「严禁重锚」；boot 期容错唯一真源改为 `boot-third-party-isolation-G3` |
| `pi-toolcall-G2` | `@earendil-works/pi-ai/dist/api/openai-completions.js` | 流式 tool_call 空名止血：出口丢弃空名调用（连其 tool result）+ arguments 保证非空；累加器把缺 index/id 的续块合并进唯一在途调用（0.13.5 W2 / apk #124） |
| ~~`perf-patch-reload-N1`~~（0.14.2 撤销，不在册） | `dsh-app-boot/lib/index.js` | 性能 A1：web 模板 `patchReload` 默认 live→startup（Android 无 live reload 收益，坑 19），并把 installation-owned 当前元组下**已显式写入**的旧默认 live 归一化（上游只在键缺失时写回模板默认，存量升级永不归一化）。**0.14.2 追 0.1.7-rc.1 时撤销**：rc.1 全仓 `patchReload` 零命中（源码 + 产物），reload 链改为常驻但空转的 `dsh-client-hmr`——机制整条消失，补丁无面可打；写半边 `scripts/lib/profile-seed.mjs` 同步由「seed 死键」改为「剥死键 + 断言 bundles 非空」 |
| `arkweb-resource-protocol-H1` | `dsh-client-resources/lib/client.js` | ArkWeb（HarmonyOS）令 `dsh-resource://<type>/...` 丢 hostname → 上游 `protocolOf()` 取不到 file provider、文件预览报资源服务不可用（apk #221）；补丁按地址文法局部恢复 type，标准 URL 与其他 scheme 行为不变。回归 `node scripts/patches/tests/arkweb-resource-protocol.test.mjs`；**仍需真实 ArkWeb + Chromium 设备验收** |
| `external-draft-conversation-seam-J1` | `dsh-client-ui-conversation/lib/client.js` | 外部文件草稿：向 ConversationController 补受控 `addFiles(sessionId, files)` seam，复用既有 `createDrafts` / InputHub `shell.addAttachments` / refusal release——不创建第二条上传路径、不自动发送、路径不进页面/模型。回归 `node scripts/patches/tests/external-draft-conversation-seam.test.mjs` |
| `perf-compile-cache-flush-N2` | `dsh/lib/bin.js` | 启动性能：Node 只在正常退出写 `NODE_COMPILE_CACHE`，而壳侧停引擎是有界宽限的 SIGTERM→SIGKILL、系统可整进程回收 → 换树后的新条目永远写不进去（设备实测 09-12 23:07 后零新增）。入口周期 flush（40s 首刷 + 5min）+ `exit` 兜底；不注册信号处理，不改任何命令退出语义。回归 `node scripts/patches/tests/compile-cache-flush-n2.test.mjs` |
| `narb-android-N1` | `node-addon-require-builtin/lib/index.js` | Android 无预编译 `node-addon-require-builtin` 绑定（npm 无 `-android-x64` 产物，上游 support-matrix 明写 has no published platform package）：0.1.7-rc.1 的 `dsh-app-boot` 新增该依赖（0.1.5 夹具零命中），real 设备 `boot-fail.log` 连记 4 轮 `host preparation failed / No usable native binding found for node-addon-require-builtin-android-x64` ⇒ 引擎 boot 期硬崩。修法：`createEntryApi` 顶层调用包 try/catch（失败即 `api = undefined` + 一次性告警），三个导出函数在 `api` 缺席时回落 `require(moduleId)`——壳侧本就以 `--expose-internals` 起 node（EngineManager.kt:1036 argv 第二项），该 flag 恰好暴露 rc.1 `internalModules()` 需要的五个 `internal/modules/*`，与内置模块同一实现，不是「假装成功」。行为回归 `node scripts/patches/tests/narb-native-fallback-n1.test.mjs`（11 项，含 `--expose-internals` 子进程真跑回落）。0.14.8：依赖升至 `node-addon-require-builtin` **0.1.9**，同一回落形态在 0.1.9 产物上复核通过（§7.7） |
| `combo-probe-P1` | `dsh-client-modules/lib/index.js` | 把 compose 探针送进产品内，并在既有 Loader settle barrier 批量发布启动 graph：构造器仍产生同 shape/rev 的空 graph，启动期 Fiber dirty 合并，在 connection ready continuation 前 compose 完整图；构造时已有 rows 最多先同步一次、settle 再一次（≤2），settle 后运行期 add/remove 与 HMR 保持即时语义。只主线程安装（worker 的 calls=0 TOTAL 不得冒充真读数）；每次 compose 返回时立即输出累计 TOTAL，从同一 C4 monitor 读取当次 p99/样本数，保持壳 tail 与 last-row 解析时序。phase 独立使用四阶段 allowlist Map 聚合、固定 250ms unref timer 收口，后续事件不重置 deadline；字段区分 wall-clock 耗时、observations 与 forwardedCallbacks。phase 不改变 TOTAL/C4 采样窗口；不新增快照成员。回归 `scripts/patches/tests/combo-probe-p1.test.mjs` 覆盖空图、分批 activation、ready 顺序、compose/TOTAL 即时对应、phase 边界与固定 deadline、运行期/HMR。壳 `LogCollector` 另缓存 LISTEN 前读数并在 markListen 关联，用于避免 C6 -1。完整二进制设备预算仍须真实复跑。`provenance` 见 `scripts/patches/registry.json` 的 `combo-probe-P1` |
| `client-registry-scan-C4` | `dsh-client-modules/lib/index.js` | flush 内按名称索引 Loader rows，错误回调后失效；复用 nearestPackage 本次已解析 manifest；G1 仅让未禁用的 gateway 及其两个 inject 依赖既有行在 host fiber 未就绪时也提供 browser bundle（四个 controller 保留，详见坑位 288）。保留构造同步聚合失败、settle/Web ready 顺序、运行期 add/remove 与 HMR；回归 `client-registry-scan-c4.test.mjs`、联合 `combo-probe-p1.test.mjs`。 |
| `typert-registry-scan-C4` | `dsh-typert-loader/lib/index.js` | 同步 flush 单次索引已挂接名称，错误回调后失效；异步 manifest 完成后继续使用 live Loader 判定，防消失的条目误注册。显式包、激活失败及运行期撤销保留；回归 `typert-registry-scan-c4.test.mjs`。 |
| `boot-third-party-isolation-G3` | `dsh-app-boot/lib/index.js` | 第三方插件 boot 期失败隔离：`boot()` 经隔离式挂载器挂 root include，失败条目若属**用户自装**（非 `@deepseek-ai/*` / `@dsh-android/*` / 出货具名插件）则加 `disabled:true` 后重试并点名列出被跳过的插件；官方/出厂插件失败、不可识别失败、或超过上限 8 个仍响亮失败。真因：用户自装插件 import 期抛错在 `mountRootInclude` 就抛出，`boot-pending-G1` 的锚点 `assertEntriesActivated` 结构上不可达。真源见 `scripts/patches/registry.json` 的 `boot-third-party-isolation-G3`；回归 `node scripts/patches/tests/boot-third-party-isolation-g3.test.mjs` |
| `file-upload-restart-R1` | `dsh-client-file-upload/lib/index.js` | Agent resolver 单槽注册改为**同槽覆盖**（2026-09-28 模拟器 5556 实锤）：cordis `Fiber._reload` 的顺序是「先执行新实例 body、再 `_unload()` 释放旧 effect」，故 session-controller 因 `agent-default-model` 条目被改写而重启时，新 `SessionController` 构造里的 `ctx.effect(() => ctx.fileUploads.registerAgentResolver(...))` 撞上上游的 already-registered 守卫 → 新 fiber 判 FAILED、服务永久缺席（切一次默认模型即触发，客户端恒报 `session/control: active Service "sessionController" is unavailable`）。修法只去掉守卫、保留身份判据的 disposer（旧 fiber 的 disposer 不会清掉新注册）；仍只有一个槽。真源见 `scripts/patches/registry.json` 的 `file-upload-restart-R1` |
| `mimo-thinking-toggle-056` | `dsh-llm-pi-ai/lib/index.js` + `@earendil-works/pi-ai/dist/api/openai-completions.js` | Issue #56：开放显式 `thinkingFormat=mimo`；仅精确官方 MiMo profile 或用户显式 compat 生成 off/low 二态映射，选择器显示“关闭思考/开启思考”，默认开启。Completions serializer 将状态编码为 `thinking.type=disabled|enabled`，不发送 `reasoning_effort`；保留 assistant 多轮 `reasoning_content`。固定 DSH 0.2.1-rc.2 / pi-ai 1.1.0 锚点（版本守卫：`dsh-llm-pi-ai@0.2.1-rc.2` + `pi-ai@1.1.0`，不符即抛）；行为回归 `scripts/patches/tests/mimo-thinking-toggle-056.test.mjs`。 |


`image-history-batch-offload-I1` 将 `dsh-llm@0.2.1-rc.3` 的图片预算选择器改为90%预警、最旧40%批量淘汰，释放不足时继续释放旧图，至少保留最新一张。沿用 image/offload 事件与重试；最新单图超硬上限仍明确报错。策略、夹具与验证边界见 `docs/contrib/kelai141/2026-10-30-history-image-prefix-cache.md`。

### 7.1a 0.14.3 新增/变更补丁与构建钩子（源码在场，未执行）

| 补丁/文件 | 真实目标与职责 | 登记 / 回归状态 |
|---|---|---|
| [ptc-android-native-A1](<dsh-mobile-apk/scripts/patches/ptc-android-native-A1.mjs>) | dsh-ptc-runtime-node@0.2.1-rc.2的host lib/index.js及child lib/process.js；Android trusted linker64→TERMUX__PREFIX/bin/node前缀（0.14.8 已适配上游新 `launch` schema，见 §7.7），heap仅本次NODE_OPTIONS，host/child精确native allowlist，model JS env仍null-prototype空对象 | registry/apply-patches已接A1并requires L1；exact双文件verifier及additionalTargets/targetMarkers在场。source-copy fixture与 [A1测试](<dsh-mobile-apk/scripts/patches/tests/ptc-android-native-A1.test.mjs>) 已写、未运行。 |
| [pi-upstream-streaming-020](<dsh-mobile-apk/scripts/patches/pi-upstream-streaming-020.mjs>) | raw pi-ai@1.1.0覆盖会丢官方pnpm patch；精确恢复anthropic-messages、bedrock-converse-stream、mistral-conversations、openai-completions、openai-responses-shared、pi-messages六个dist/api JS | [官方patch副本](<dsh-mobile-apk/scripts/patches/upstream/pi-ai-1.1.0.patch>)固定SHA 66eaf960054f10441b93ac3857114e96c1901f6d183713e2f21437b007111644，完整六文件plan先验证后缓存写，严格上下文、幂等、无fuzzy。G2 requires streaming020。 |
| ptc-argv-L1 | host heap参数移出argv，经本次NODE_OPTIONS；A1重整launch前缀，不能只保留L1并假称Android已可启动 | registry仍在场，A1 requires L1。0.14.8：锚点随上游改为 `this.config.launch.executable`，错误文案指向 `ptc-runtime.launch.executable`，`bootstrapArgs` 第三段参数改为 `this.config.launch`；0.2.1-rc.2 双文件产物上 L1+A1 applied（§7.7）。 |
| terminal-inspector-android-D1 | dsh-subprocess-local的runner-launch-B2zsQ1Dz（按targetDiscovery发现版本bundle）；createProcessInspector把android归入既有Linux分支，其它平台throw不放宽 | registry在场；版本重锚/最终bundle核实由父构建完成，不推断0.2已验收。 |
| atomic-stale-lock-F4 | dsh-atomic-write | registry自0.1.7-rc.2已移入retired：上游原生takeOverExitedLock吸收孤儿锁语义；0.14.3仍不施加，历史§7.1行不是当前登记。 |

A1只适配native启动，不提供process confinement provider，不改policy/approval/sandbox默认。有效danger-full-access沿既有授权直跑；read-only/workspace-write缺provider仍sandbox-unavailable，不能自动downgrade/root或把自动审批当full-access。

统一runner已读取多文件实现，source-build reconcile-engine-patch-copies展开所有additionalTargets、对逻辑目标运行exact verifier后复制到同包pnpm物理副本，最终source snapshot检查复用同一口径。普通build-snapshot-013的post-apply已改为再次调用统一runner --check --scope engine，成功日志明确包含全部companion与exact upstream verifier；不会把streaming020说明marker当源码literal。apply前capture-only留目标原始fixture字节用于外部回归，不执行测试。本source/doc任务未运行任何构建/检查。

三条runtime asset当前仍为历史目标的完整文件；0.14.3尺寸/hash/同源结论留空待实际重出与终包对账，不虚构测量。所有新增补丁文件、官方patch与0.2 fixture均登记于 [执行地图覆盖账本](<dsh-mobile-apk/docs/AGENTS/EXECUTION-MAP.md>)。

本仓 `scripts/patches/**` 是唯一登记位置。`node scripts/check-patch-registry.mjs` 调用实际 runner 比对补丁 ID；`node scripts/check-patch-fixtures.mjs` 与 `node scripts/check-patch-test-manifest.mjs` 分别检查同代夹具和行为回归。发布仍须核验注入后各 ABI 快照。

F3/F4 只影响引擎内部（无 WebView/壳侧定制面），快照固化即可，无需运行时 asset 每次启动重写；F2 的
运行时侧由既有 attachment asset 承担——**两处必须同源**。

### 7.2 0.13.8-b：F7 资产重出 + A1 出厂 profile seed（2026-09-12）

**F7 资产重出（已完成 2026-09-12）**：F7 进了构建期快照，但
`session-persistence-jsonl-index.js` 是**每次启动整文件覆盖**的运行时 asset → 不重出就等于没修。
**该批状态（0.13.8-b 当时）：已重出，138,025 B，sha256 `BDAEF25C049368BB2415D8DADD14A2A2BE8ADB0DECDE0BE59961149415B7CA33`；**（现产物与 0.2.1-rc.2 的对账见 §2 表与 §7.7，勿把本批数字当现行值）
`node scripts/check-runtime-assets.mjs x86_64 --require` = 核对组合 3 / SKIP=0；asset 内
`dshMobileClaimExclusive` 3 处（1 定义 + 2 站调用）、`dshMobileReleaseClaim` 2 处、materialize marker 1 处，`node --check` 通过。
重出前的只读重演记录（留档，防再犯）：

- 重出前 asset 字节 = **136,136**（更早的 §2 表内记 138,991 亦失真）；施加 F7 后 = **138,025**；
- **两路同源已核**：把「当前 asset」与「快照 tar 里抽出的同名文件」分别只施加 F7，输出**字节一致**
  （sha256 `BDAEF25C049368BB2415D8DADD14A2A2BE8ADB0DECDE0BE59961149415B7CA33`）。

重出步骤（临时根，勿直接改产品代码）：

```powershell
$root = '.deploy-tmp\asset-regen'
$dst = Join-Path $root 'usr\lib\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-session-persistence-jsonl\lib'
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Copy-Item 'dsh-mobile-apk\app\src\main\assets\patched\session-persistence-jsonl-index.js' (Join-Path $dst 'index.js') -Force
node scripts\patches\apply-patches.mjs $root --apply --scope engine --only publish-exclusive-F7
Copy-Item (Join-Path $dst 'index.js') 'dsh-mobile-apk\app\src\main\assets\patched\session-persistence-jsonl-index.js' -Force
```

重出后核对：`node scripts/check-runtime-assets.mjs x86_64 --require`（组合数 3、SKIP=0）与
`Select-String -Path <asset> -Pattern 'dshMobileClaimExclusive' | Measure-Object`（= 3：1 定义 + 2 站调用）。
**门禁盲区（已登记）**：`check-runtime-assets.mjs` 只比 registry marker，而 F7 的 marker 未随本次收紧 →
陈旧 asset 仍会 PASS；建议随重出把 F7 的 registry marker 收紧为 `dsh-mobile exclusive materialize (F7)`。

### 7.3 0.14.0 review C1：资产「逐字节同源」判据与重出手册修订（2026-09-15）

**背景**：v0.14.0-preview 发布包的 `session-persistence-jsonl-index.js`（138,025 B，`BDAEF25C…`）是
F7 v1 双占位形态（内联 `open("wx")` 占位后又调 helper 占位 → 同一路径恒 EEXIST → `publishCurrentExclusive`
恒 false）。旧判据只比 marker，两个 marker 在场 → 门禁全绿；`publish-exclusive-reclaim.test.mjs` 又只对
合成 fixture 施加补丁，测不到已分叉的资产本体。

**修订后的口径（三件套）**：

1. **判据 = 资产 ↔ 快照同路径文件逐字节一致**（`check-runtime-assets.mjs`）：sha256 双方打印、不同即红；
   并对资产本体跑行为回归（`publish-exclusive-reclaim.test.mjs --asset <asset>`）。
2. **重出手册（取代 §7.2 的「旧资产上叠补丁」路径）**：
   ```powershell
   # 从当次构建的快照 tar 直接抽出（不经过任何中间资产；两层同源由字节比对守）
   node .deploy-tmp/regen-assets.mjs   # 临时脚本：tar -xJOf <member> > assets/patched/<asset>
   node scripts/check-runtime-assets.mjs x86_64 --require
   ```
   行尾：`.gitattributes` 已给 `app/src/main/assets/patched/*.js` 加 `-text`（autocrlf 不再把 LF 检出成
   CRLF，否则逐字节门禁在别的机器必假红且引擎每次启动都触发整文件覆盖）。
3. **补丁侧收敛**：`publish-exclusive-F7` 的 `check` 显式排除 v1 形态（`const claim = await open(currentPath, "wx")`），
   `apply` 先整体切除旧内联块（含多余缩进，保证收敛输出与快照构建逐字节一致）再走 v2 注入——任何树上的
   v1 残留都会被修复而不是被判为「已应用」。

**构建期同步扩充**：`attach-durable-F2` 由「祖先 fsync 守卫」扩为三件套（+ 两处 link(2)→rename 回退 +
unlink ENOENT 容忍），与 attachment 资产逐字节同源——此前这三处 delta 只在运行时资产里，快照缺，逐字节
判据上线后会直接判红。

**A1 出厂 profile seed（性能 §7.2 A1）**：出厂 `home/.dsh/profiles/{web,headless}/package.json` 由
构建链 `scripts/lib/profile-seed.mjs` 写入 `dsh.profile.patchReload = "startup"`（`build-snapshot-013.mjs`
在 settings seed 之后调用；dev 档用 `DSH_PROFILE_PATCH_RELOAD=live` 覆写）；存量升级由引擎树补丁
`perf-patch-reload-N1` 归一化。归档后 `check-perf-instrumentation.mjs --require` 复核产物内该键值
（P-AC-01：发布档 startup / dev 档 live）。

### 7.4 0.14.2 追上游 0.1.7-rc.1：三条运行时资产按 rc.1 快照重建 + 构建期补丁重锚（2026-09-24/25）

**引擎换代 = 三条运行时资产全部重出，这是硬动作不是可选项。** 资产是「每次启动整文件覆盖」的运行时补丁，
与构建期同源补丁必须逐字节一致（§3-2、§7.3 三件套）；引擎从 0.1.5-rc.1 换到 0.1.7-rc.1 后旧资产与
新风树不同源，沿用等于把上一代修复盖上新一代文件。

| asset | 重建前字节 | 重建后字节（2026-09-25 ls 实测） | 依据 |
|---|---|---|---|
| `attachment-local-index.js` | 47,321 | **47,937** | 从 0.1.7-rc.1 快照 tar 直接抽出 |
| `session-persistence-jsonl-index.js` | 137,514 | **145,247** | 同上 |
| `fs-local-index.js` | 41,407 | **43,405** → **47,793**（0.14.2 追加 B，见 §7.5） | 同上 |

重建提交 `fix(assets): 运行时补丁资产按 rc.1 快照重建（三条全部不同源，引擎换代后必做）`（apk 侧 22815f8）。
门禁 `node scripts/check-runtime-assets.mjs x86_64 --require` 按 §7.3 的「资产 ↔ 快照同路径文件逐字节一致」
口径核验，不是只比 marker。

**构建期补丁面（`scope: engine`，0.14.2 现数 15 条，见 §7.1）**：

- **新增 `narb-android-N1`**：见 §7.1 行。npm 上 `node-addon-require-builtin` 只发 darwin/linux/win32，
  无 android 产物 ⇒ 回落 `require(moduleId)`；壳侧本就以 `--expose-internals` 起 node
  （`EngineManager.kt:1036` argv 第二项），该 flag 恰好暴露 rc.1 `internalModules()` 需要的五个
  `internal/modules/*`。设备实测证据是 `boot-fail.log` 连记 4 轮
  `No usable native binding found for node-addon-require-builtin-android-x64`（引擎 boot 期硬崩，
  不是「静默禁用插件」）。fixture 与回归见 §7.1 行。
- **重锚 2 条**：`boot-third-party-isolation-G3`（`mountRootInclude(..., binName)` 第 5 参漂移，`binName` 一路透传）、
  `perf-compile-cache-flush-N2`（根包不再 `import { readFileSync } from "node:fs"`，锚改末条顶层 import；
  0.2.2-rc.3 起根包入口再拆一层——`lib/bin.js` 只剩 shebang + `node:fs`/`node:url` 两条内置 import，
  真 CLI 在 `./bin-CwxESKe-.js` 里按需动态 import，故末条顶层 import 现为 `import { pathToFileURL } from "node:url";`）。
  唯一可信锚点判据 = `node scripts/probe-engine-anchors.mjs`（按 overlay 的 (包名, 版本) 回读构建期同一批
  未打补丁 tgz）；**不要用 stage 目录**（本轮实测它停在 0.1.2-rc.1），**也不要用测试夹具**（0.1.5 时代写死在
  目录名里，真树断 9 条而 16 个补丁测试全绿）。
- **撤销 6 条**（各带「收益是否还在」的证据，不是「锚点找不到就删」）：`perf-patch-reload-N1`（rc.1 全仓
  `patchReload` 零命中，机制整条消失）、`boot-pending-G1`（场景不存在 + 锚点会误匹配同名声明，严禁重锚）、
  `combo-single-lazy-A5`（上游已原生满足且取舍更温和）、`combo-cache-A3`（同机同批 rc.1 字节实测：上游
  boot 路径 44 ms vs A3 查表 129 ms，**净亏**）、`combo-parallel-C3`（分片对象随 A3 一起消失）、
  `combo-lazy-A4`（2026-09-25 退役，理由见下条）。
  连带清掉写半边：`scripts/lib/combo-precompute.mjs`、`inject-all.py --combo-cache-delta`、
  两条构建链的 precompute 调用；`scripts/check-combo-cache.mjs` 反向改造成「死缓存回流门禁」。
- **`combo-lazy-A4` 退役（2026-09-25，用户指令「该退役的退役」）**：上游 0.1.7 已原生惰性化 combo
  载荷（`dsh/packages/client/modules/README.md`「creates combo descriptors without building response
  bodies」；`src/index.ts:384 lazyBody`）。同一 0.1.7-rc.1 基线离线 A/B 实测：**裸树启动期只有 2 次**
  compose（空表 2.27ms + 真记录 3.97ms），A4 臂 1 次 5.79ms——总量同量级（A4 宣称的「9-14 次 × 1.8-3.1s
  收敛为 1 次」在当前上游架构下结构性无对象），而 A4 把那次 compose 从构造期挪到**首个图读者**
  （= 首个页面请求路径，TTFB 侧，实测 HTTP−LISTEN 竖屏 557ms / 横屏 1472ms）⇒ 位置为负。成本是
  1 个 engine 补丁 + 7 个脆弱锚点 + P1 的 `requires` 依赖。证据：`.deploy-tmp/retire-sweep/REPORT.md`
  §3.1.2/§3.1.3。落地：registry 31 → **30 条**，`apply-patches.mjs` IMPLS 移除其实现（`ensureComposed` /
  `composeDirty` 全符号），`combo-probe-P1` 的 `requires` 随之清空（P1 自身保留——它仍被 check-boot-budget
  的 C2/C4/C6 消费）。回归 `scripts/patches/tests/combo-lazy-a4.test.mjs` 就地改写成「撤销不变量守卫」。
  **连带修 `scripts/check-boot-budget.mjs` 的两条 C5 门禁缺陷**：① `[perf] boot singles=` 解析正则缺 `-1`
  分支（P1 在计数缺席时故意写 `singles=-1`）⇒ 对设备真值恒不可判定；② 正向对照原先只认已撤销的 A5
  计数器 `globalThis.__dshMobileComboLazyStats`，A5 退役后它无任何生产者 ⇒「恒 0」永不构成证据。现改为
  直驱产品内单条服务路径（断言 200 + 载荷含 id + 两次 `body()` 同一 promise），C5 判据改三态
  （0 / >0 / 缺席），既不恒绿也不恒红。C3「compose ≤ 2」阈值**不放宽**（裸树正是 2 次，仍可满足）。

**0.14.5 启动重组降载（在 P1 内实现，不恢复 A4）**：首批真机 0.14.4 的 C3 实读为同一 registry 八次真实 `flush.changed → compose`，不是探针重复或多实例。源码 `dsh/` 只读；新增 P1 patch 在已有 `loader.await()` settle 屏障收敛启动期 dirty Fiber，保持构造时空 graph 的 rev/hash，完整 graph 在 web connection ready continuation 前发布。若已有条目先 active，保留原同步首 flush，之后启动 dirty 一次性合并（最多两次）；settle 后 HMR/add/remove 仍立即生效。行为 fixture 覆盖空图、三批延迟 activation、未丢 Fiber、ready 顺序、次数和运行期即时更新。每条 TOTAL 在 compose 返回时立即采同一 event-loop histogram 并同步输出，保持 C4/LogCollector last-row 语义；启动 phase 诊断以固定阶段 Map 聚合，最多四行，首事件后的 250ms 固定窗口收口，不会延迟 TOTAL 或改变 histogram。当前集成 0.14.5 APK 的 C3=2 通过；五次冷启动 C4 均为 157.7–217.1ms/17–25 samples，超过 100ms 预算；C2、C5/C5+（显式指定设备 probe 文件）、C6 通过。新增 phase 行记录构造 flush、loader settle wall time、延迟启动 flush 与首次 settle 后 compose start；离线 fixture 已通过，修正后的诊断 patch 尚待重建进 APK 与设备测量，目前不能断言 C4 根因已定位或修复。

**引擎 overlay 追版**（`scripts/snapshot-config/engine-overlay.json`，2026-09-25 现数）：
`vendorTop` 17 → **36** 条（+19：`execa` 及其依赖闭包、`@sec-ant/readable-stream`、
`@sindresorhus/merge-streams`、`get-stream`、`human-signals`、`is-plain-obj`、`is-stream`、
`is-unicode-supported`、`npm-run-path`、`parse-ms`、`pretty-ms`、`signal-exit`、
`strip-final-newline`、`unicorn-magic`、`which-command`、`yoctocolors` 等）；
`@deepseek-ai/cosmokit` **1.8.3 → 1.8.5**；补登记 `@xterm/headless` **6.0.0** 与
`@xterm/addon-serialize` **0.14.0**（嵌套段 `nested` 仍 5 条，`packages` 313 条）；
许可清单 `engine-overlay-licenses.json` 41 → **59** 条（新增项全部非 copyleft：MIT/Apache-2.0）。

**profile 显式禁用上游 `office-to-pdf` 行**（`scripts/profile-web.cordis.patch.yml` 中 `- id: office-to-pdf` 段，
`- id: office-to-pdf` + `disabled: true`）：rc.1 的 web-app bundle 新增该行（0.1.5 零命中），它运行时依赖
`@deepseek-ai/libreoffice-kit`，而该依赖在本平台**无条件不可用**——`platformTarget()` 只认
darwin/win32/linux-glibc，Android 下 `process.platform` 为 android ⇒ `resolveEngine()` 落到
`if (platform !== linux) throw new Error(Unsupported LibreOfficeKit host: android-x64)`；152 MB 的
`-wasm` 引擎同样被该 platform 判据挡掉，补依赖买不到任何能力。不禁该行的后果不是缺能力而是
**boot 阶段崩**（`Cannot find package` 指向 `@deepseek-ai/libreoffice-kit`，设备实测）。上游对「没有转换器」的
既定降级路径就是 UI 的 unavailable 指引 ⇒ 禁行 = 用上游自己的降级面。凭据成对：
`scripts/check-engine-overlay.mjs:117` 的 `RUNTIME_MISSING_OK` 登记了同一条
（`@deepseek-ai/libreoffice-kit`，:128），两处必须同进同出；逆转条件 = 出现 Android 上真能跑的引擎实现。

**版本号**：`app/build.gradle.kts:35` `versionCode` 40 → **41**，:40 `versionName` 0.14.1 → **0.14.2**。

### 7.5 0.14.2：资产必须覆盖同源补丁全部 marker（快照无关判据，2026-09-26）

**现象**：B（`fs-local-digest-guard-B`）加入后，`assets/patched/fs-local-index.js` 仍是只有 F8 的 43,405 B，
而当时快照也是同一份旧产物 ⇒ `check-runtime-assets` 的**逐字节判据判绿**（资产与快照确实同源）。
但引擎每次启动都用该资产整份覆盖运行树 ⇒ **B 在真机等于没修**（覆盖回只有 F8 的字节）。

**为什么旧判据抓不到**：逐字节比对只证「两条路一致」，不证「两条路都含新补丁」。
快照是补丁加入**之前**构建的时候，资产与它一致反而是**共同缺失**，门禁无从分辨。

**新增判据（快照无关）**：对每个资产，取 registry 里 target 指向同一文件、`scope: engine` 且带 `marker` 的**全部**条目，
断言资产正文含每一条的 marker。缺任一条即判红并点名 `asset + 补丁 id + marker 原文`。
这条不依赖快照在场，所以「加了补丁但忘了同步资产」在**构建前**就会被抓住。

**配套**：字节不同源时的诊断改为**方向感知**——
- 快照缺 marker 而资产齐 ⇒ 报「快照陈旧」，并**禁止** `--write` 回写（回写会把补丁从资产里抹掉，比不修更坏），正确修法是重建快照；
- 资产缺 marker ⇒ `--write` 从快照回写资产仍是对的。

**重建方式（禁止手改）**：取出厂态 fixture（`scripts/patches/tests/fixtures/dsh-fs-local-0.1.7-rc.2/lib/index.js`），
按 registry 顺序施加该文件全部 engine 补丁：

```sh
node scripts/patches/apply-patches.mjs <stage> --apply --scope engine --only fs-local-link-F8,fs-local-digest-guard-B
# applied 2/2 → 产物 47,793 B → 覆盖 assets/patched/fs-local-index.js
```

**管线自证**：只施加 F8（不带 B）可**逐字节复现**原 43,405 B 资产（sha256 `368e382cc71c…`），
证明产物确由该 fixture 经补丁链生成，F8+B 版即其正确超集。

### 7.6 0.14.5 C4 实耗与最小修复（2026-10-06）

受控 wrapper 的计时含诊断开销：client 构造
flush 193 次扫描、38,021 行，entry 迭代49.8ms；metadata38.6ms，其中 locate28.1ms、nearest19.6ms；
bundle55份10.8MB读取17.6ms，compose9.4ms。typert 首 flush193次 qualifies、24,181行，qualify41.5ms，
整轮118.4ms。CPU样本还定位到本方模型能力自动补给初次 descriptor 与最终 signature 的两次
全量 settings.describe，与离线目录解析堆在同一 turn。修复由上述两条 scan 补丁和插件异步
pass checkpoint 共同组成。当年那个能力发现插件（含其异步 pass checkpoint）已于 0.14.8 整体退役，
仓内不再有它的 README 可查；本节只保留两条 scan 补丁的判据与计时证据。

实际对照使用同一同步 TOTAL/C4 monitor：仅 client scan 五轮为126.4/13、114.4/12 FAIL，
76.1/11、88.9/12、93.5/10 PASS；再加 typert scan 仍有147.2/13、110.6/13、116.6/14 FAIL。
三项一起热推后的五次独立冷启动为90.6/13、79.9/11、89.9/13、88.7/14、84.0/11，
C1–C6/C5正向对照全部PASS且SKIP=0，C3均2，WebView CDP五轮39/39；ADB实际点按菜单并以
Android Back关闭后仍在MainActivity，MiMo选择保留。未改100ms预算、samples>=10或采样窗口。
原始预算、计时与截图在协调仓 `.deploy-tmp/refactor/c4-rootcause/`。

这些结果证明该 runtime 热推组合的本轮行为与预算；当前已安装APK仍是此前phase包，不能写成
新APK完成验收。临时CPU/wrapper诊断原件需恢复并核验hash；最终发布必须重新生成快照/全链APK
并完成集成三层验收。首次constructor TOTAL的样本为0、deferred返回前尚未采到其同步阻塞，因此
不能把phase wall time直接当C4 p99；更早debounce TOTAL的统计窗口不同，也不能拿来作性能归因。

### 7.7 0.14.8 追上游 0.2.1-rc.2（2026-10-17 实测）

**目标**：官方 `dsh-v0.2.1-rc.2` / commit `687f282e8625c6b8d11ff58211a90524be2e4317`。引擎换代面（包版本全集、pi-ai 1.1.0、profile 行面增删）见协调仓 `docs/0.14.8-UPSTREAM-0.2.1-RC2-DIFF.md`；本节只记补丁面、夹具与运行时资产的实测结果。

**补丁面变更（6 条）**

| 补丁 | 本轮变更 |
|---|---|
| `pi-upstream-streaming-020` | 官方补丁文件换为 `scripts/patches/upstream/pi-ai-1.1.0.patch`（4,477 B，sha256 `66eaf960054f10441b93ac3857114e96c1901f6d183713e2f21437b007111644`）；六个 streaming adapter 集合不变（anthropic-messages / bedrock-converse-stream / mistral-conversations / openai-completions / openai-responses-shared / pi-messages）。实现先校验 manifest 为 `@earendil-works/pi-ai@1.1.0` 与补丁 SHA，再严格上下文替换；旧 `pi-ai-0.87.1.patch`（4,469 B，`b9bcce47…`）保留作历史对照 |
| `ptc-argv-L1` | 锚点从 `this.config.nodeExecutable` 迁到 `this.config.launch.executable`（3 处锚点）；错误文案里的配置键同步改为 `ptc-runtime.launch.executable`；`bootstrapArgs` 第三段参数改为 `this.config.launch`；heap 标志彻底移出 argv，`env.NODE_OPTIONS = heapFlag` 改为每次 spawn 都设置（不再只在 packaged 分支） |
| `ptc-android-native-A1` | `launchBlock` 改为新 launch schema：`nodeExecutable` → `launch.executable`，`packaged` 判据改为 `this.config.launch.kind === 'embedded'`，argv 直接为 `[...launchPrefix, ...bootstrapArgs(this.ctx.fs, this.config.launch, this.config.maxMessageBytes)]`。`assertChildClearing` 适配上游把清环境体拆到 `environment.ts` 的 `clearProgramEnvironment(state)`：源码面只校验 `clearProgramEnvironment(processState)` 一次调用，产物面（tsdown 内联）仍校验 `STARTUP_ENVIRONMENT_NAMES` 过滤 + `Reflect.deleteProperty(state.env, key)` + `state.env = Object.create(null)`。`assertPolicyGate` 从「恰一处」改为自校准等数：已审阅的 `danger-full-access` 放行判据出现次数必须等于 `this.ctx.sandbox.confine(argv,` 出现次数且两者 > 0（index 现有两条 spawn 路径：一次执行 + 持久 PTC），单点弱化或新增未审阅 spawn 路径都会判红 |
| `mimo-thinking-toggle-056` | 版本守卫改为 `dsh-llm-pi-ai@0.2.1-rc.2` + `pi-ai@1.1.0`，不符即抛；二态思考开关语义不变 |
| `narb-android-N1` | `node-addon-require-builtin` 0.1.6 → **0.1.9**（该依赖也是 `dsh-hmr` 的新增依赖）；原形态在 0.1.9 产物上复核通过 |
| `spj-migration-link-F5` / `publish-exclusive-F7` | 上游把该包拆成多模块（`generation.ts` 承载 `publishCurrentExclusive`）且把 `link` 调用改为 `internals.fs.link(...)`；两条补丁在新产物上仍命中并 applied（探查见下），夹具换代，同文件产物字节随之变化 |

`registry.json` 的 `provenance` 是自由文本，可能与补丁实现不同步；判据以实现代码 + 本节实测为准。

**实测（2026-10-17，本机）**

```powershell
# stage = 按 fixtures/manifest.json 的 targets 把 20 份 0.2.1-rc.2 夹具铺成引擎树（46 个文件）
node scripts/patches/apply-patches.mjs <stage> --apply --scope engine   # applied 24/24，exit 0
node scripts/patches/apply-patches.mjs <stage> --apply --scope engine   # changed=0（幂等）
node scripts/patches/apply-patches.mjs <stage> --check --scope engine   # 24/24 OK
```

结论：§6.1 的 24 条 `scope: engine` 补丁在 0.2.1-rc.2 产物上**全部 applied**，没有一条属于「锚点找不到就删」。

**夹具（现数 56 份）**

| 代次 | 份数 | `source` | 说明 |
|---|---|---|---|
| 0.1.7-rc.2 | 16 | `superseded` | 历史对照 |
| 0.2.0-rc.2 | 20 | `superseded` | 上一代 |
| 0.2.1-rc.2 | 20 | `engine-tgz` | 本代，全套按 npm 发布 tarball 采集 |

- 0.2.1-rc.2 全套采集：`node scripts/probe-engine-anchors.mjs --fixtures`（按 overlay 的包名+版本回读同一批未打补丁产物，不推断、不用 stage 目录）。
- **退役两份「Android 源码构建产物」夹具**：`dsh-client-ui-sidebar-right-mobile`、`dsh-host-frontend-static-SN16`。原因：夹具必须是**同代真实产物**，而这两份只能在同代 Android 源码构建上用 `--capture-only` 采集；本轮构建链只产出 npm 发布 tarball 链，无法凭空生成同代字节。待源码链 `--capture-only` 从同代源码构建补回后再入册。
- 连带：`scripts/patches/tests/sidebar-bubble-reorder.test.mjs` 对源码构建那一路改为**显式 skip 并打印缺席原因**——既不让「夹具缺席」冒充被测行为判绿，也不静默略过。

**运行时资产实测（三条）**

| asset | 现产物字节 | sha256 | 与 0.2.1-rc.2 夹具复算 | 结论 |
|---|---|---|---|---|
| `attachment-local-index.js` | 47,937 | `7ffe07dc8bed38a858f85c7f6df1fa41214cc16c634afbd989e07bf60cb31dbd` | 逐字节一致 | 无需重出 |
| `fs-local-index.js` | 47,826 | `4b1daab4763d47c0936886e23767f485a5aee54cc66ecbcf0588f047de6f5408` | 逐字节一致 | §2 旧记 47,793 B 已按实测更正 |
| `session-persistence-jsonl-index.js` | 145,247 | `3a0844c1d3b2025c580da7dbd30353fac319c551187b0bfa03f25182abe57355` | **不一致**：复算 149,673 B / `b9ac5744…` | **待新快照重出**（现资产仍是上一代产物） |

复算/重出的唯一合法方式（禁止手改资产）：把夹具 `<fixture>/lib/index.js` 放到 stage 里该文件的目标路径，按 registry 顺序施加该文件全部 engine 补丁，逐字节比对 `assets/patched/` 同名文件；随后仍需 `node scripts/check-runtime-assets.mjs x86_64 --require` 与最终快照对账（§7.3 三件套，不因本轮换代放宽）。

**配置联动**：A1/L1 的锚点依赖 profile 侧新 schema——本仓 `scripts/profile-web.cordis.patch.yml` 的 `- id: ptc-runtime` 已由 `nodeExecutable:` 改为 `launch: { kind: node-script, executable: <快照内包装脚本> }`。补丁与 profile 必须同批落地；只改一侧会让 PTC 行配置失效或锚点失配。

### 7.8 追上游 0.2.2-rc.3（2026-11-15 实测，服务端/根包 4 条）

**目标**：官方 `dsh-v0.2.2-rc.3` / commit `38a6a5c965aa99ab525161efb7cc5cf1fe62fced`。本节只记这 4 条的重锚结论，
判据一律是 `node scripts/probe-engine-anchors.mjs --only <id,...>`（回读构建期同一批未打补丁 tgz）。

**重锚 3 条**

| 补丁 | 上游变化（rc.3 实字节） | 重锚后 |
|---|---|---|
| `perf-compile-cache-flush-N2` | 根包入口再拆一层：`lib/bin.js` 只剩 shebang + `import { realpathSync } from "node:fs";` / `import { pathToFileURL } from "node:url";`，真 CLI 移到 `./bin-CwxESKe-.js` 按需动态 import。旧锚 `import { inspect } from "node:util";` 逐字符消失（不是被压缩，是入口形态变了） | 锚改 `import { pathToFileURL } from "node:url";`（末条顶层 import），注入点仍在 import 段之后、首个 `//#region` 之前 → 定时器与 exit 兜底先于 `if (import.meta.main)` 的 runCli 分派注册 |
| `ptc-argv-L1` | 三处位移，语义未变：① `packaged`/`heapFlag` 两条声明从 executable 之前挪到之后；② `bootstrapArgs` 少了第 4 实参 `this.retainsState`（持久 PTC 拆到 `persistent-process.js`）；③ packaged 分支的 `env.NODE_OPTIONS` 由裸 `heapFlag` 变成 ``${heapFlag} --experimental-vm-modules`` | 三个锚按 rc.3 实字节重排；**新增约束**：无条件 `env.NODE_OPTIONS = heapFlag` 之外，packaged 分支必须原样保留上游的 `--experimental-vm-modules`（`process.js:1399` 在缺该 flag 时显式 throw，丢掉会让 embedded PTC 崩） |
| `sealed-reasoning-1304` | 6 个目标文件锚点全部仍在（llm-pi-ai / pi-ai models / responses-shared / anthropic-messages / openai-completions / transform-messages）；唯一漂移是第 7 个目标 `dsh-client-ui-chat/lib/client.js` —— rc.2 起该 bundle 是**紧凑单行**（rc.1 是 5,784 行格式化文本），标识符未改名，只有换行与缩进被抹掉 | `patchReasoningUi` 改为**双形态**：同一语义给 pretty / compact 两条锚，按在场形态择一施加；两代都命中或都不命中都判红（不静默跳过）。契约 token 同步支持「任一形态在场」 |

**未退役**：4 条均属真结构漂移，没有一条的上游行为「已原生实现」。逐条排除记录见下。

- N2：rc.3 根包全树 `lib/**` 对 `flushCompileCache` / `NODE_COMPILE_CACHE` / `enableCompileCache` **零命中**，
  上游仍只在进程正常退出时写编译缓存。
- L1：rc.3 的 `...packaged ? [] : [heapFlag],` 仍在（`lib/index.js:1142`），heapFlag 仍会落 argv[1]；
  可执行文件守卫仍无（resolveExecutable 的返回值未被校验）。
- A1：依赖 L1（`requires`），且自身锚点在 rc.3 仍在；`heap flag is still packaged-only` 这条判据需要适配
  rc.3 的模板字面量形态，已按「捕获上游取值后原样带回」修好，判据口径不放宽。
- sealed-reasoning-1304：6 个服务端文件的锚点逐条实测全部 1 命中；只有 UI bundle 换了压缩形态。

**方法备注（探针自身修的一处）**：`--only` 此前不传递 `requires` 闭包，导致 `sealed-reasoning-1304`
单跑时前提补丁 `pi-upstream-streaming-020` 的 6 个 additionalTargets 不在探针根里，被报成
「前提补丁未打 / check 抛错」——那是探针制造的假失败。现按 `requires` 传递闭包物化并按 registry 顺序施加；
闭包只扩大施加上下文，不改任何判据。

## 8. 0.13.7fx-1：web-frontend-index.html 退役（2026-09-11）

**实测（从 0.13.7 发布快照 out/v0.13.7/snapshot-x86_64.tar.xz 抽出对比）**：引擎自带的
usr/.../dsh-web-frontend/dist/index.html 与 asset 除行尾（CRLF vs LF）外逐字相同，bundle 引用
（index-DuF6ti6g.js / index-DPX2bQLO.css）也就是 npm 包 0.1.5-rc.1 发布件自带的那套。
因此运行时那一步只是把同样的内容按 CRLF 再写一遍（写一次后内容指纹才收敛），**没有任何行为增量**。

**退役的直接动因（坑 64）**：adaptIndexHashes 的 hash 字符集 `-([A-Za-z0-9]{8})\.(js|css)` 跟不上
npm 现包的写法（index-Df-65__b.js：带 `-`、9 字符）。一旦引擎 dist 不是这份 asset 对应的构建，
改写失败就原样写回旧引用 → index.html 指向不存在的 bundle（白屏）。补丁的价值此前已随 viewport-fit 消失
（Android WebView 上 env(safe-area-inset-*) 恒 0，系统栏避让已由壳侧 inset 通道承担；ES2022 polyfill
由 dsh-host-web-compat 注入，覆盖面更大）。

**改动面**：删 assets/patched/web-frontend-index.html；EngineManager.applyRuntimePatches() 去掉该行；
applyAssetPatch 去掉 hashAdaptive 形参与 adaptIndexHashes 函数；本文件 §1/§2/§3 同步。
