# build-and-env.md — 构建与验证命令 + 环境流程

## fx2 本地来源链

`node scripts/source-build/run-local-source-chain.mjs --list` / `--dry-run` 只读 committed HEAD 的 workflow；实际执行在原仓之外的独立浅检出。未提交源码不参与构建。用 `--build-workspace /tmp/dsh-build --from <阶段>` 指定可复核的续跑目录，必须属于同一 source/commit；输出留在该目录，不自动回写 base。隔离检出禁用 LFS smudge，sources 阶段负责重建 base，不能跳过缺失的实际输入。

三项目组件的来源证明改为本次 APK commit、原目录、包身份、逐文件 SHA-256 与真实输出 SHA-256；不再用独立 host 仓旧 pin 与当前 APK 副本硬比。目录、tgz 以及独立仓入口不变。完整外部消费者迁移仍待确认。

开发期按 AGENTS §2.2 选择测试，文档生成块用 `node scripts/check-maintenance-docs.mjs --write` 更新，再不带参数检查；该维护提示不替代功能门禁。最终完整验收与发布资格仍由双 ABI、设备三层及覆盖升级证据决定。

> grep 用法：`grep -n "门禁\|Fast\|abi" docs/AGENTS/build-and-env.md`。
>
> **当前 0.14.5 重构真值**：本轮目标、GitHub Issue 与用户反馈台账、构建/设备证据统一见[重构计划](../../../docs/REFACTOR-2026-10-05.md)。项目地图与更新协议见 `AGENTS.md`；本页只维护构建、验证和环境事实。

## 2. 构建与验证命令

**本仓 PR 增量机密扫描**：`.github/workflows/pr-gate.yml` 的 `static` 仅保留 checkout（完整 Git 历史、禁止持久化凭据）→ Node 24 → `node scripts/check-added-secrets.mjs --self-test` → `node scripts/check-added-secrets.mjs --event "$GITHUB_EVENT_PATH"`。显示名继续使用「冲突标记与敏感信息扫描」，只为兼容 branch protection 已配置的 required status；名称不代表仍检查冲突标记。扫描器仅使用 Node 内置模块；PR 扫描 `merge-base(base.sha, head.sha)..head.sha` 的文本新增行，不取 checkout 的 synthetic merge；push 扫描 `before..after`，全零 `before` 按新 head 相对空树处理。缺失/非法提交或找不到 merge-base 一律 exit 2，不退回全树扫描。所有路径均纳入，扫描的是起止提交间的净新增行（net diff），不遍历中间提交历史；中间提交新增后又删除的机密不会命中。二进制跳过，LFS pointer 仅按文本扫描，不解包或拉取其对象；旧行与删除行不参与；四类模式仍为 `sk-`、`ghp_`、`AKIA`、`xox`，只报告路径、行号、类型，不输出令牌。

`static` 不再执行冲突标记、业务回归、漂移对账、插件安装/构建/测试或发布门禁，也不把这些移除项搬进其他 required PR job。追补的独立 `changes` 作业经 checkout 完整历史 → Node 24 → `node scripts/pr-kotlin-changes.mjs --self-test` → `--event "$GITHUB_EVENT_PATH"`，只按路径筛选 Kotlin：复用扫描器同源 PR/push 提交范围，以 `git diff --name-only -z --no-renames` 纳入新增、修改、删除和重命名旧/新两侧；只有以 `.kt` 结尾的路径触发，`.kts` 不触发。脚本写出 `kotlin=true/false`，`compile` 使用 `needs: changes` 且仅在 `needs.changes.outputs.kotlin == 'true'` 时执行；没有 `.kt` 差异就跳过整个 compile（包括其既有门禁自测），事件或引用非法则 changes exit 2、不输出选择结果，不把失败当作无变更。compile 内部步骤保留；维护提示与推理回归不变，本地构建、云端构建、来源链和 release 的既有执行点不变。

Build scripts, profiles and source-extracted host compatibility code use LF so POSIX consumers and exact-context tests agree across checkouts. Official patches, captured patch fixtures, the patch registry, the engine overlay manifest, distributed license texts, the verbatim browser stylesheet, cross-language screen-scope fixtures and the legacy recovery core retain exact bytes with `-text`. `node --test scripts/check-upstream-patch-bytes.test.mjs` checks actual bytes and checkout filtering with `core.autocrlf=true`; it is no longer an always-run PR static step.

FileProvider path classification decodes XML attribute references exactly once before normalization. Decimal and hexadecimal representations of `.` or `..` retain the same broad-path policy as literal characters. `node --test scripts/check-manifest-hardening.test.mjs` exercises the complete gate with encoded broad paths, registered and unregistered callers, and narrow-path controls; it is no longer an always-run PR static step.

**FileProvider 宽映射调用点门禁**：`scripts/check-manifest-hardening.mjs` 从 manifest 的 `FILE_PROVIDER_PATHS` metadata 读取实际 paths XML；当任一路径映射回到 provider 基目录、越出基目录或使用 `root-path` 时，递归扫描 Java/Kotlin 源码，并要求 `getUriForFile` 标识符命中的相对路径与数量逐项匹配登记表。源码注释或字符串中的示例也计入命中数。移动、增加或删除调用点时，更新脚本中的清单和用途说明。本地可先跑 `node scripts/check-manifest-hardening.mjs --self-test`，再跑真实树判据 `node scripts/check-manifest-hardening.mjs`；本仓 PR static 不再运行这两条。

```powershell
# 一键双 ABI（本仓根；快照→注入→门禁→Gradle→out/）：
pwsh -File scripts\build-apk-013.ps1 -Suffix ""          # 产物 out\v<版本>\dsh-mobile-apk-v<ver>-<abi>.apk
# dev 快速档（单 ABI 缺省 x86_64 + 注入 preset 1；产物仅 dev 装机，禁发布资产）：
pwsh -File scripts\build-apk-013.ps1 -Fast
# 快照（Termux 源 + TARGETS 预装（scripts/snapshot-config/preinstall.json）+ licenses + pnpm 装配 + 瘦身 + 按 `DSH_CPU_THREADS` 上限归档）：
node scripts\build-snapshot-013.mjs <arm64|x86_64>
# 插件单测/冒烟：
node scripts\smoke-bridge.mjs                             # bridge 冒烟（现 22 断言，grep -c assert 现数）
npm --prefix dsh-client-ui-responsive test && npm --prefix dsh-client-ui-responsive run build
npm --prefix plugins\dsh-android-<pkg> run build
```

> **多线程/并行优先铁律（2026-09-08 用户定例，改任何构建脚本都适用）**：编译、构建、打包、归档、解压**一律使用多线程脚本**，不得用单线程等价命令替代——目的就是省掉一切可以省掉的构建时间。现行落点：
> - 快照归档使用 GNU tar 的 `--sort=name` 和固定 mtime，通过管道直接送给 `xz -T8 -6`（默认 8 线程，由 `DSH_CPU_THREADS` 覆写）。`scripts/lib/snapshot-archive.mjs` 分别核对两段退出码，保留两边的错误信息。整个未压缩的 tar 无需落盘。
> - 快照/基座解压 `xz -dT8 | tar -x`（与构建线程上限一致）（多线程解压，替代 `tar -xJf` 的单线程解码）；
> - 最终注入 `inject-all.py` 用 Python LZMA 顺序读取和压缩，保留发布档单块 XZ preset 9，避免拆块后不同版本的库丢失共享字典。开发档 `-Fast` 使用单 ABI 和 `DSH_INJECT_PRESET=1`；
> - gradle `org.gradle.parallel=true` / `caching` / `configuration-cache`（`gradle.properties`）；
> - 门禁脚本能用流式并行就用（Python 侧 `tarfile` 单遍流式，勿反复解压同一归档）。
**快照 node 工具链 shim 门禁（0.14.10）**：`scripts/check-snapshot-node-shims.mjs`——判据是产物面：`usr/bin/node` / `usr/bin/pnpm` / `usr/bin/npm` 三者存在且可执行，`usr/bin/npm` **必须是普通文件**（快照基座里它是指向 `npm-cli.js` 的软链，而该 target 的 shebang 被 `fix-shebang.py` 钉成构建期前缀 ⇒ 多用户设备上 `spawnSync('npm')` 直接 ENOENT），两个 shim 内不得出现 `/data/user/<n>/` 或旧 Termux 前缀字面量，且自定位行与 exec 目标必须在场。**为什么需要它**：构建期把「当前用户」烧进 exec 行（`/data/user/0/...`）时，user 0 机器全绿、多用户设备（user 10）上 `pnpm` 每次执行 exit 127，而没有任何一层为「前缀是否写死」负责。**执行点**：本地链 `build-apk-013.ps1` 与云端 `build-apk.mjs` 在 file-modes 之后对本次快照 tar 真跑（失败即拒打包）；无生产快照时可手动运行 `--self-test`（正样本 + 四种受控负控：硬编码前缀 / 缺 npm / npm 是软链 / 无执行位）自证判别力；它不再是本仓 PR static 的固定步骤。多用户回归的设备侧复现方式见 `docs/contrib/kelai141/2026-10-31-snapshot-node-shims-self-locating.md`。

> 新增构建步骤若只能单线程，必须在脚本注释里写明原因（例：9p 写带宽是瓶颈，并行无收益）。

**门禁（build-apk-013.ps1 内）**：聚合入口 `scripts/check-release-gates.mjs`（`--list` 现数，不维护数量；接进本地链 / 云端 `build-apk.mjs` / 两仓 CI / 发布链 `build-release.ps1`，发布链 `--run --require` 要求 SKIP=0）。内容 = vendor 统一补丁（`scripts/patches/apply-patches.mjs`：活动 vendor 项由 registry.json 驱动，完整清单见 RUNTIME-PATCHES.md §6.1；market-A/C 已退役，undo S1/S2 在活动清单内，勿加 Select-First）→ 快照单 pass 注入（`inject-all.py`，补齐 + 修剪双向对齐）→ 注入产物完整性（`check-inject-completeness.mjs`）→ 挂载集（`check-patch-mounts.mjs`）→ 机密（`check-snapshot-secrets.mjs`）→ 第三方合规（`check-third-party.mjs`）→ 路由鉴权（`check-api-route-auth.mjs`）→ 工具 schema / 控制 op / 状态登记 / 桥对称 / 门禁 SKIP / 性能插桩 / Kotlin 注释 / 构建链中止 / strip no-op → 运行时资产（`check-runtime-assets.mjs`）→ 快照指纹（`check-snapshot-fingerprint.mjs`）→ elf-check → 许可资产拷贝（LICENSES → assets/licenses）→ gradle。

**内嵌快照可解压门禁（0.14.7 / task-9）**：`scripts/check-snapshot-decode.mjs`——用**与设备同一套** streaming 解码器（`org.tukaani:xz` + `commons-compress`，版本对账 `app/build.gradle.kts` 的声明值，不一致即判红）把 `assets/snapshot.tar.xz` 完整解压一遍，判据 = 无异常 + 条目数 > 0 + 实读字节数 == 条目声明 size 之和。**为什么需要它**：指纹门禁虽使用 Python 解码核对工厂插件，但不能替代设备实际使用的 Java 解码器（见坑 285）。**执行点**：本地链 `build-apk-013.ps1` 在 `assemble` 之后 per-ABI 段，云端 `build-apk.mjs` 在组装后均对本次实际资产严格解码；PR CI 的条件 compile 作业无生产快照，在 `.kt` 差异触发后运行 `--self-test-runtime` 生成合成小归档，并用同一 Java streaming probe 验证有效输入通过、截断/字节翻转被拒，另独立自测 SHA-256 指纹门禁正反例。这些合成输入只证明门禁判别力，**不代表最终 APK 的快照已通过解码**。正式构建链仍须对实际资产运行 `--require`，无 Java、jar 或快照时拒绝继续。普通 `--self-test` 保留为不依赖 Java/Gradle 缓存的纯判据自测。**证据边界**：既往真实资产实测曾报告 `entries=49521 bytes=710586232`，这不是本次 PR CI 或最终候选包的验证结果；新版本的运行时合成自测由 CI 独立报告。

**维护文档对账**：Gradle 版本/依赖与活动补丁清单由 `node scripts/check-maintenance-docs.mjs --write` 生成；改声明或 registry 后更新生成区并运行不带 `--write` 的检查。该检查属于维护一致性检查，可按输入路径在 PR 中显示结果，不作为 APK 功能与数据安全门禁的替代。

**Release 快照契约**：`.github/workflows/release.yml` 始终先构建本次运行的 arm64/x86_64 快照，release job 依赖 snapshot job 成功，再下载同一 run 的快照与 lock provenance。已移除无快照来源的 `skip_snapshot_rebuild` 调试输入；失败后可用 GitHub Actions 的重跑失败 job 复用同一 run 中保留的 artifact，artifact 过期则重新构建本次运行。不得用另一 commit 的快照填充发布输入。

**构建/发布插件复用**：本仓 `pr-gate.yml` 的 static 不再安装或构建插件，也不运行协议、插件测试、output schema 或 wire 预算。常规 `build-apk.yml` 与来源链仍从 `scripts/plugin-dirs.json` 按顺序选择带 build script 的包，各准备并构建一次；`@deepseek-ai/dsh-tools` 是 manage 的固定 devDependency，不再额外解析安装。来源审计和常规 build 互斥，`abi` 输入决定常规矩阵。Release job 只准备依赖，`build-apk-013.ps1` 统一构建，后续 `npm pack` 复用同一批 `lib/`，不再次安装或构建。`check-tool-output-schema.mjs` 与 `check-plugin-tests.mjs` 的登记接管方指向已有的 `local-chain` 真实执行点，不新增 required PR job，构建/发布清单不变。

**模型目录跨 job 交接（已随插件退役失效）**：该交接曾为已退役的能力发现插件生成 `lib/catalog-snapshot.json`（快照 job 的生成物不随 artifact 上传，Release job 从 arm64 快照提取 pi-ai metadata 与 `dist/providers/data` 再跑 `gen-model-catalog.mjs` 后注入）。插件 0.14.8 退役后，release.yml 的该步骤与 build-snapshot-013.mjs 的生成块均已删除，`scripts/gen-model-catalog.mjs` 不再被任何入口调用；本段保留为历史说明，重新引入能力目录产物前必须先过 `scripts/check-retired-plugins.mjs`。目录的 `engineRootHint` 使用快照内相对路径，避免将 runner 的本地绝对路径写进发布内容；本地正式构建仍由快照生成器生成同源目录。

**出厂 Web 种子**：解压共用的 `base-dsh.tar.xz` 后、注入前，`scripts/lib/profile-seed.mjs` 按 `scripts/snapshot-config/slim.json` 的 `retiredWebSeed` 核对整包 SHA-256，只清理审定的退役附件依赖、独立 diff 插件的软链、对应 pnpm 实体和两份索引里的关联条目。换基座须重新核对；不改 LFS 输入、不扫描或删除设备上的用户插件。回归用 `node --test scripts/snapshot-storage.test.mjs`，最终仍由 `scripts/ci-verify-snapshot.py` 拒绝携带该独立插件的快照。

**最终签名与资产身份**：上传前同一 `check-apk-signatures.mjs --keystore keystore/debug.keystore` 同时检查 v1/v2/v3 与固定证书身份；Windows 通过 SDK 的 `apksigner.jar` 传独立参数，避免 shell 解释 APK 路径。来源链保留构建前证书预检，最终 gate 再验证实际 APK；publish 下载并核对 MANIFEST 后提升原字节。真实 CI runner 验收状态以重构台账为准。

**冷启动预算读数**：`scripts/check-boot-budget.mjs --self-test` 是门禁自身的廉价回归；设备门禁 `--require-real` 必须消费安装包启动后采集的日志。**`--require` 与 `--require-real` 是两件事**：聚合器的 `--require` 只表示「本次取得到的判据不许以 SKIP 结案」，不要求设备产物在场（无产物时记 `SKIP(#1)(real-data)` 并退自证，绝不冒充绿，也不中止整链）；`--require-real` 才是设备验收档，无产物即 exit 1。两者曾被混用（issue #1568：`--require` 被当成 `--require-real`），后果是清洁检出上发布链到第 31/37 条门禁即中止、其后 6 条一条不跑。`check-gate-skips.mjs` 对该门禁登记了严格档显式豁免（理由与到期条件见其 `SKIP_LINE_EXEMPT`）。C1 比较的是壳侧首次成功 HTTP 探测观测时刻与 TCP LISTEN 探测观测时刻，两者来自不同轮询（HTTP 启动轮询约 1s；TCP 探测每 500ms），差值包含探针采样量化和调度延迟；C1 超限不能单独归因于同步 compose，需与 C2 和 P1 phase 对读，4000ms 门槛仍按原值判定。event-loop 可能先输出 `loopP99Ms=-1 loopSamples=0`，再在 debounce 收口后输出最终采样；C4 必须从最后一条完整 `[perf] TOTAL` 成对读取两字段，不能把早期哨兵当最终结果。末条哨兵判 FAIL，末条有效样本则按样本数和预算判定。若补丁源改变，先从当前源码重建对应 ABI 快照，再构建/安装并重新采集日志；旧设备日志只能描述产生它的旧安装包，不能证明新快照行为。详见坑 251。

**C4 换尺（2026-10-06）**：C4 的 `loopP99Ms` 原先取自 `perf_hooks` 的 event-loop-delay monitor，而它对「与 `enable()` 同 tick 内开始的同步块」**结构性失明**（设备上一段 2.0s 启动阻塞被读成 11ms；本机 95/500/1500/2000ms 各档一律读成约 11ms）。现改为 P1 **自建、arming 时锚定墙钟基线**的采样器，换尺前后读数不可比。权威预算及样本见 `scripts/check-boot-budget.mjs`：先前单机 n=8 的 3400ms 已被两台 MuMu x86_64、分别串行采样 n=24 的 **7200ms** 取代；完整样本最大值 6260.6ms，单机小样本遗漏了尾部。该阈值是回归哨兵；C1/C4 超限须与 P1 phase、C2 及设备调度共同排查，不能通过只重复成功结果抹去失败。阈值来自模拟器，**真机 arm64 未测**，发布前须补同口径采样。

**本地发布链（`build-release.ps1`）的 gradle 调用必须与开发链同口径（0.14.2-fx-2 修）**：发布链原用**系统 gradle**
+ `--offline --rerun-tasks`，而开发链（`build-apk-013.ps1`）用项目 wrapper 且不带 `--offline` —— 系统 gradle 的依赖缓存里
没有本工程的 AndroidX 产物，离线档下 arm64-v8a/x86_64 组装**必失败**（`No cached version of androidx.webkit:webkit:1.12.1
available for offline mode`，22s 即 break），且该行把 gradle 输出重定向进 `$null`，日志里只剩一句 `APK build failed (…)`。
现统一走项目 wrapper。`build-release.ps1 -Version 0.14.5` 的参数是最终版本名，因此传给 Gradle 的 `versionNameSuffix` 为空；测试构建可显式用 `-VersionSuffix "-preview"`（最终目录/包名为 `0.14.5-preview`），或传完整标签 `-Version "0.14.5-preview"`。脚本基于 Gradle 中的 `0.14.5` 派生后缀，拒绝不匹配的完整版本，避免把 `0.14.5` 再拼到自身后面；派生逻辑由 `scripts/resolve-version-suffix.mjs` 与 Node 回归用例覆盖。该链**不直接调 Gradle**：它把快照与后缀交给共享终端引擎 `build-apk-engine.mjs assemble`，由引擎按 `buildType`（缺省 `release`）派生出 `:app:assembleRelease --no-daemon -PversionNameSuffix=$VersionSuffix` 与产物路径 `app/build/outputs/apk/release/app-release.apk`。**改任何一条链的调用前先问：另一条链是不是这条命令**——但先确认两条链**本来就该同口径**：出包链与开发迭代链在构建变体上是**刻意不同**的（见下段），别把分工当漏改。

**构建链自身的三条行为判据（2026-11-05，issue #1613 / #1614 / #1616）**：这六条缺陷的共同形态是「该判红的地方永远绿」，故判据必须是**行为判据**而不是源码切片，且各自带一条「改回旧写法必须恢复缺陷行为」的反证。

- `.github/workflows/build-apk.yml` 的 `suffix` 走 `env:`（不是内插进 `run:`）：双引号不阻止命令替换，`suffix=$(curl …|sh)` 会以 job 身份执行；`$VAR` 形态又会被 shell 先展开。判据 `scripts/workflow-input-injection.test.mjs` 从真实 workflow 抽出该步骤，用敌意 suffix 真跑（node 换成记录实参的桩），要求 payload 不出现且实参逐字节等于输入。
- `build-release.ps1` 的宿主注入**先收退出码再判**（旧写法 `python … | Select-Object -Last 3` 丢弃退出码，只剩 `Test-Path`，半写 `.new` 会被 `Move-Item` 覆盖输入），并补 `tar -tf` 成员数对账（退出码 0 也可能是截断产物）。判据 `scripts/build-release-inject-guard.test.mjs` 从真实脚本抽出注入段真跑四种状态；两条判据各有「只有它能看见」的反证（退出码非 0 但产物完整 / 退出码 0 但产物截断）。
- `build-apk-013.ps1` 的快照导出段先判 `$producedAbis`（旧实现只看 `Test-Path $apkOut`，而 `$rejectedAbis` 的 exit 1 在导出段**之后**，被拒 ABI 的 `snapshot-<abi>.tar.xz` 会留在发布目录里）。判据 `scripts/snapshot-export-produced-guard.test.mjs` 用临时 out/ 与桩驱动「被拒 / 零产出 / 已产出」三态，并带一条「去掉守卫必须恢复落盘」的反证。

这三份行为测试仍可按上列脚本单独运行，但已不再是 `pr-gate.yml` 的「构建链行为判据」固定步骤，也未转移到另一个 required PR job；pwsh / bash / python 缺席的布局仍由各用例显式 skip 并打印原因（不静默当通过）。

**构建变体：出包走 release，开发迭代走 debug（0.14.11，issue #1118）**：三条正式链（本地 `build-apk-013.ps1`、云端 `build-apk.mjs`、发布 `build-release.ps1`）都经 `build-apk-engine.mjs` 的 `assembleApk()`，其 `buildType` **缺省 `release`**，因此 Gradle 任务是 `:app:assembleRelease`、产物是 `app/build/outputs/apk/release/app-release.apk`。**同一参数单点派生三样东西**——Gradle 任务、清理陈旧产物的目录、取产物的目录——所以三处不会各自漂移（此前是三个写死 `release` 的字面量，改变体要改三处，漏一处只表现为「清 A 目录却从 B 目录取」的假绿）。可选 `debug` 保留给受控负控与将来 `official` 之类的变体，命令行开关是 `--build-type`；未知值在 Gradle 之前就抛错。开发迭代脚本 `scripts/build-apk-dev-fast.mjs` **刻意**留在 `:app:assembleDebug`（它的产物就是 `application-debuggable`，会被 `check-apk-form.mjs` 判红，故禁作发布资产）——这是分工，不是漏改，脚本头注释已写明。为什么必须切：debug 与 release 在 `app/build.gradle.kts` 里**共用** `signingConfigs.repoDebug`，签名门禁对变体完全无感，0.14.9 的发布产物因此是「签名全绿但 debuggable」的 debug 变体；形态判据现由 `check-apk-form.mjs` 在最终产物关口把守（两条构建链都跑），而受控负控保证「构建类型被改回 debug」时它真的会红。

**云端调试包（dev）两条链：`.github/workflows/build-apk-debug-arm64.yml` / `build-apk-debug-x86_64.yml`（0.15.0）**：手动触发（`workflow_dispatch`），只产可直接装机的调试包，不进 Release（除非显式勾 `publish`）。版本号两条事实由 `scripts/build-apk-debug.mjs` 单点决定：`versionName = <当前树 gradle 的 versionName 基线>-<随机 8 位 [A-Za-z0-9]>-dev`（例 `0.15.0-x7K2mQ9z-dev`，随机段走 `crypto.randomInt`），`versionCode = 已发布 release 绑定的 versionCode + 1`（绑定值 = 该 release tag 那份 `app/build.gradle.kts` 的 `versionCode` 默认值；v0.14.11 绑 70 ⇒ 调试包 71）。**解析不到绑定值即硬失败**，绝不回落到当前树的默认值：静默回落会让调试包的号等于下一个正式版，装机表现为 `INSTALL_FAILED_VERSION_DOWNGRADE` 或反向覆盖，而日志全绿。Gradle 任务 `:app:assembleDebug`，`application-debuggable` 是**期望值**（`check-apk-form.mjs` 的判据在这里被反向断言：badging 必须含该行，且 versionName/versionCode/包名逐字相符；拿不到 badging 一律判红）。

- **为什么另起两条 workflow 而不给 `build-apk.yml` 加开关**：发布链的产物形态门禁要求「不得含 `application-debuggable`」，与调试包要的东西方向相反；塞进同一个 workflow 的同一组 `if` 里，最可能的结局是某次改动把发布链的形态门禁绕过去（0.14.9 的事故形态）。分成两条后发布链判据一行不用动。
- **共享实现（不复制）**：快照构建 `build-snapshot-013.mjs`、插件注入与注入后门禁 `build-apk.mjs --emit-snapshot`（`--emit-snapshot` 在「注入后门禁全部通过」与 Gradle 之间交出快照，故两条链的插件树是同一份装配路径）、终端组装 `build-apk-engine.mjs` 的 `assembleApk()`、签名门禁 `check-apk-signatures.mjs`。调试链自己只负责「变体 + 版本号 + 产物名」这三件发布链刻意不做的事。
- **ABI 不变量**：`elf-check.mjs` 判快照内 `usr/bin/node` 的 `e_machine` 与 `--abi` 一致；`-PnativeControlAbis` 由同一个 `--abi` 单点派生（arm64 → `arm64-v8a`），workflow yaml 不写第二份 ABI 表。rustc/NDK/rust target 版本一律经 `node scripts/build-apk-debug.mjs --abi <abi> --print-facts` 从 `native/phone-control-core/build-config.json` 读出（抄一份进 yaml 会表现为「runner 装了没人用的 target，真正要的那个缺席」）。
- **快照来源两档**：`snapshot_source=release`（**默认**）= 取已发布 release 的快照（`--from-release`，按 MANIFEST.txt 核对 sha256），**不做**覆盖对账也不重复注入——已发布快照必然早于当前树的登记面（实测 v0.14.11 快照缺 `@dsh-android/dsh-android-phone-control` 目录），先跑该门禁只会恒红，脚本会打印这条例外及其等价保障。
- **`snapshot_source=tree` 档当前不可用（既有门禁红，不是本链的问题）**：该档要跑发布链的 `build-apk.mjs --emit-snapshot` 拿到注入后的快照，而发布链门禁集里有 `check-gate-skips.mjs`，它要求 `check-script-tests.mjs` 结尾打印 `SKIP=n` 汇总 —— 而后者在 main 上**本来就有 23 个失败**（`失败数(23) != 已知失败清单长度(0)`，`KNOWN_FAIL` 为空）。两条既有红叠起来让 `tree` 档在注入阶段被判停。故默认档改成 `release`，`tree` 保留在选项里等那两条修好。判据一句话：**`tree` 档的健康度等于发布链门禁集的健康度**，它不该比发布链更宽松。
- **产物名**：`dsh-mobile-apk-v<versionName>-<abi>.apk`（例 `dsh-mobile-apk-v0.15.0-x7K2mQ9z-dev-arm64.apk`）。多出 `-<段>-dev` 一段，而 `UpdateChecker.assetNameCandidates` 产出的是 `dsh-mobile-apk-v<tag>-<abi>.apk` ⇒ 应用内更新**不会**把调试包当成正式版推给任何设备。
- **证据**：`node --test scripts/build-apk-debug.test.mjs`（25 例：随机段长度/字符集、versionCode +1 与「解析不到即抛」、versionName 组装与发布链同一套 `resolve-version-suffix`、产物名、ABI 交叉断言、产物形态正反控、MANIFEST 解析正反控、GITHUB_OUTPUT 形态）。云端实测两条 release 档全绿：arm64 `debug-apk-arm64-0.15.0-FNgFvi7K-dev`（168,971,063 B）、x86_64 `debug-apk-x86_64-0.15.0-3IQYBuUQ-dev`（165,518,639 B），均打印 `PASS 产物是 debuggable 变体，versionName=0.15.0-<8位>-dev versionCode=71`。本链**未做设备验证**（只产包不装设备）。

**快照构建入口已收敛为单一链（0.14.5，删除已死的并行 workflow）**：apk 仓原有的 `.github/workflows/build-snapshot.yml`
已删除，连同只服务它的 `docs/ci-snapshot-build.md` 与 `scripts/upload-snapshot-input.mjs`。四路证据：
① 它的输入是 draft release tag `snapshot-input` 的资产，由 `upload-snapshot-input.mjs` 上传，而**全仓没有任何 workflow 调用该上传脚本**（输入源在 CI 里无人维护）；
② 它的触发 `push: branches: ['release/*']` 指向 v0.12.4/v0.12.5 时代的分支——`release.yml` 只建 draft Release，**此后不再创建 `release/*` 分支**，该触发已死；
③ 功能被 `build-apk.yml` 覆盖且后者更完整——它只走 `inject-snapshot.py` 的**三包注入**，不做引擎 overlay / 引擎补丁 / 语法降级（EXECUTION-MAP 曾自记「仍带坑 63 语义」）；
④ 它**绕过**共享终端组装引擎 `build-apk-engine.mjs`，直接调 Gradle（当时的变体是 `:app:assembleDebug`；现出包链已由共用引擎统一为 `:app:assembleRelease`，见上段）。
⇒ 属 §14「测试和 Release 使用不同构建逻辑」「重复而没有新增信息的过度防御」。现在快照构建只有两条活链：
`build-apk.yml`（自包含，源重建）与 `release.yml`（发布，Build Once → 同 artifact 提升）。
**将来若需要快照专用产物，走这两条，不要再新建第三条。**
**LFS 底座按需拉取**：`build-apk.yml` 与 `release.yml` 的快照 job 使用 `lfs: false`，缓存未命中时只拉当前 ABI 的 `base-usr` 和共用 `base-dsh`；缓存键取当前 pointer 文件哈希。Release 的 APK job 消费上游 job 的 snapshot artifact，不拉底座。`require-lfs-materialized.mjs` 拒绝用 pointer 文本冒充归档。
旧版文档把 `lfs: true` 说成 `git lfs fetch --all` 并据历史对象估算下载量，此结论已于 2026-10-07 撤回：checkout v4 实际执行 `git lfs fetch origin <ref>`，普通 Git 的 `fetch-depth: 0` 不证明历史 LFS 全量下载。依据：[官方 command manager](https://github.com/actions/checkout/blob/v4/src/git-command-manager.ts#L352-L357)、[官方调用点](https://github.com/actions/checkout/blob/v4/src/git-source-provider.ts#L186-L193)。当前优化减少无用 ABI 与重复 job 的下载；实际流量收益应以 runner 日志核实。
**云端构建（0.13.0 起，宿主=本仓库，自包含）**：`.github/workflows/build-apk.yml`（`workflow_dispatch` 手动，matrix arm64/x86_64）托管整套构建链并只操作本仓库——快照从源重建（`base/` 底座归档为输入，Git LFS）、按统一清单准备并构建插件、注入/门禁/gradle 全部云端完成，仅 `upload-artifact` 供本地下载 debug，不出 Release；**不依赖协调库**（私库，GITHUB_TOKEN 无法签出）。`build-apk.mjs` 以 `DSH_APK_DIR=$GITHUB_WORKSPACE` 指向本仓库（gradle 在此）。本地仍在协调库根跑 `pwsh scripts\build-apk-013.ps1`（`scripts/` 前缀）。

**CI 权限与正式发布**：构建/PR workflow 的 `GITHUB_TOKEN` 明确只读，checkout 禁止持久化凭据；`release.yml` 的快照构建、APK 构建、测试和签名核验均在只读 job 完成并上传 `release-v<version>` artifact。独立 `publish` job 只下载同一 artifact 并创建 draft Release / 上传资产，写权限仅授予该 job。发布阶段不重新构建或重签资产。来源构建 workflow 的源码 Node 测试仍使用 `node --test scripts/source-build/*.test.mjs`，新增测试自动进入该测试集；本仓 PR static 不再运行来源链回归。

**APK 三方案签名核验**：最终 APK 必须通过 `scripts/check-apk-signatures.mjs`，并断言 JAR/v1、APK v2、APK v3 均为 true，且签名证书指纹匹配**独立锚** `scripts/fixtures/apk-expected-cert.sha256`（期望证书的唯一真源，与 keystore 解耦；脚本内另存同一摘要作不变量常量，二者不一致即判红并点名「期望证书锚被改动」）。实际 APK 验证必须传 `--keystore`，但它只参与**交叉核对**（keystore 与锚不一致同样判红），不再产生期望值；锚缺失或格式非法一律判红，不得退化成「无期望值」而放行。**keystore 的 alias 与口令没有任何内置默认值**（issue #1031 后半）：检查器要求显式 `--keystore-alias`/`--keystore-pass` 或环境变量 `DSH_APK_KEYSTORE_ALIAS`/`DSH_APK_KEYSTORE_PASS`，两者都缺席即判红并点名缺哪一项、用哪个开关补。此前的 `|| 'androiddebugkey'`/`|| 'android'` 只对仓库自带 debug keystore 成立，换成任何一把真实发布钥都会让合法签名假红（实测 exit 1，补上环境变量才 exit 0）。仓库那份 debug keystore 的公开凭据（`androiddebugkey`/`android`，与 `app/build.gradle.kts` 的 `signingConfigs.repoDebug` 同源）集中在 `build-apk-engine.mjs` 的 `REPO_DEBUG_KEYSTORE_CREDENTIALS`，由它显式传给检查器——配对关系写在一处可读见，不是散落的猜测；换钥调用方用 CLI 参数或环境变量覆盖，不必改代码。`build-apk-source.yml` 的 `expected_signing_certificate` 经 `--print-expected-cert` 读同一份夹具，消除第二份真源。共享 `build-apk-engine.mjs verify` 默认传仓库固定的 `keystore/debug.keystore`，本地、portable 与发布终端链因此共用同一身份判据；直接调用检查器的 workflow 显式传入该路径。核验命令显式传 `apksigner verify --min-sdk-version 18`：APK 的 `minSdk=26`，而默认核验会按 26 判断老系统兼容性，可能把只供旧系统使用的 v1 SHA-256 签名报告为 false；API 18 起支持此 v1 摘要算法。此参数只选择核验兼容性下限，不改 APK 内容或签名。仍要求 apksigner 返回码为 0，并保留原始输出、scheme 判定与退出码。

**APK 根目录传递约定**：云端 workflow 与本地来源链都显式传 `DSH_APK_DIR`；`check-runtime-assets.mjs` 必须优先使用该绝对根目录，默认根为本仓。`--require` 仍严格要求该根下 `app/src/main/assets/patched`、快照和 registry 在场；缺件不得 SKIP 或自动生成。 `build-apk-013.ps1` 同样保留前置布局自检测得到的 `$apkDir`，不得在版本解析后重新硬编码 `Root\dsh-mobile-apk`。 发布链临时文件也不得假设 `$env:TEMP` 在所有 PowerShell runner 上存在；跨平台脚本使用 `[IO.Path]::GetTempPath()`。

**来源审计构建（ARM64）**：固定官方Harness 639ed015397290b3745d163aafe02ffee4aa3f84 / 0.2.0-rc.2，workflow检查packageManager pnpm11.7.0及Node范围 ^22.19.0 || >=24.0.0（来源runner使用Node24）。不启用LFS、不读旧base快照；第一方产物由固定源码构建并记录manifest/commit/hash。Electron桌面bundle不属于Android CLI部署闭包，构建脚本临时排除并留provenance；Cordis依赖按本次官方源码，不回退旧版源码伪装新pin。Termux bootstrap固定SHA认证、官方InRelease验签与逐deb哈希仍执行；node-pty源码/NDK与上游原生二进制输入分别披露，不声称全部本地编译。固定debug签名与apksigner自证沿用，真实APK/hash/provenance待构建后记录；source后缀与artifact名不代表另一签名。

**同工作区复跑**：两处源码 clone 可复用，但固定 commit 的 fetch/detach/assert 仍执行；bootstrap 与 NDK 只在固定哈希命中时复用，损坏/半包重下，解包前校验不省略。Harness 阶段从本次 `GITHUB_SHA` 恢复权威 overlay，先复位专用源码 checkout（保留 ignored 依赖），deploy 只清理验证过的专用目标。`source-chain-rerun.test.mjs` 使用本 workflow 的实际守卫和本地假输入覆盖 cache-hit/miss、下载中断、坏字节拒绝解包、依赖保留与清理边界；CI 与本地预检均调用。来源链两次完整运行的证据不得由局部守卫测试代替。

**派发前必须本地预检**：`node scripts/source-build/preflight-source-chain.mjs`。远程 `build-apk-source` 一次 60-90 分钟，而近期判红的几类问题（市场补丁锚点失配、期望补丁集过期、与上游脱钩）**都能在本地提前复现**。预检覆盖五面：① 是否落后 `upstream/main`（合并会换掉链的输入，坑 204/204 都出在合并之后）② 登记表补丁对仓库镜像自洽（`apply-patches --check`）③ 市场插件链按 workflow 里钉的 URL+sha256 取发布产物、解包、打补丁，再与 `vendor/dshmarketplace-plugin/` 逐字节比对 ④ 来源链单测 ⑤ `check-code-map`。版本与哈希都从 workflow 读，不在脚本里重复钉。`--no-network` 可跳过取件与 `git fetch`（此时发布产物必须已在 `.deploy-tmp/component-sources/` 缓存里）。

来源流程的 marketplace 用**固定 npm 发布产物**：`curl` 拉 `dshmarketplace-plugin-0.1.7.tgz` → `sha256sum --check` 对照钉在 workflow 里的哈希 → 解包进 `vendor/dshmarketplace-plugin`（**不再从其 `src/` 重建**，也不参与插件源码构建循环）。理由：仓库镜像与全部 market-* 补丁都按发布字节定义（`vendor/dshmarketplace-plugin/PATCHES.md`），重建会用不同工具链产出不同字节并把补丁锚空（0.1.5 时代就是这样，见坑 205；此前靠适配器里一段源码构建专用改写兜着，已随 0.1.7 退役）。随后运行 `node scripts/source-build/apply-source-marketplace-patches.mjs vendor --apply`：这一步**不修改共享补丁器**，适配器只把生成副本的 `HERE` 指回 `scripts/patches`，然后按原参数执行；共享 runner、生成 runner、registry、适配器自身及补丁后产物的哈希写入 `marketplace-patch-adapter.json`。锚点整体失配不需要适配器兜底——共享执行器对「check 为假且 apply 零改动」本就判红并拒报 ALL OK。已登记的移动端补丁（包括 `/api/dshmarketplace/*` 鉴权）先施加到解包产物，随后 API 路由门禁才能检查最终注入文件。artifact 的 `marketplace-source-provenance.json` 记录发布 tarball URL 与哈希、包版本、补丁 registry/实现哈希及补丁后 lib 哈希。

Harness按固定0.2.0-rc.2源码完成全仓构建；prepare-harness-vendor-overrides保留来源登记接口但不再把五个旧Cordis源码覆盖新官方目标。reconcile-harness-vendor-lock只接受目标pin约束，不以旧importer规则掩盖依赖漂移；来源报告必须记录实际版本/lock。工作区链接仍禁止递归copytree跟随复制。

来源构建还会从本仓九个带 `package-lock.json` 的插件/组件目录执行 `npm ci`。`check-package-lock-roots.mjs` 在来源构建的早期步骤核对各目录 `package.json` 与锁文件根声明中的名称、版本及四类依赖，发现镜像后的旧声明就立即报错，避免完成 Harness 和 Termux 构建后才在插件安装阶段失败（坑 196）。锁文件更新后还应对受影响目录运行 `npm ci --dry-run --ignore-scripts --no-audit --no-fund`，因为根声明一致不能证明整份依赖图有效。

**锁条目不得越出包目录（0.15.0 实锤）**：`check-package-lock-roots.mjs` 另有一条判据——锁的 `packages` 键**不可能**以 `../` 开头，唯二合法的是 `file:`/`link:` 依赖（npm 把它们写成相对条目，如 `plugins/dsh-android-linux-env` 的 `../dsh-android-bridge`）。`15ac3f86` 把 `dsh-shell-termux/package-lock.json` 的 55 条键全写成 `../../apk/dsh-shell-termux/node_modules/...`、顶层 `version` 写成 `file:../../apk/dsh-shell-termux`，原因是在**协调仓**里跑了 npm 而 `apk/dsh-shell-termux` 在那边是指向本仓的符号链接。后果不是「不够快」而是**一个包都装不上**：在本包目录 `npm ci` 直接 `EUSAGE / Missing: @deepseek-ai/cordis@4.1.0 from lock file`。而当时的门禁只查根声明（`packages[""]`），顶层 `version` 是好的 `0.2.0`，于是全绿——直到云端 `build-apk.yml` 在插件安装步撞上 `install-project-dependencies.mjs` 的 lock 重写判据（issue #1615）才暴露，报的还是「提交的 lock 不完整（缺 resolved/integrity）」，与真因（目录布局错）相距很远。故判据补两条：顶层 `name`/`version` 与 `package.json` 一致 + 越界条目必须是 `file:`/`link:` 依赖，且报错里直接给出「在本包目录重跑 `npm install --package-lock-only --ignore-scripts`」的修法。

`check-android-native-runtime-packages.mjs` 对部署树中的 `.node` / `.node.wasm` 逐文件计数、取哈希，并只接受已审计包族。固定 Harness 当前依赖图还带入 trycua、ubjs、sherpa-onnx 与 node-addon-require-builtin 的 Linux GNU 原生文件；它们作为跨平台部署的外平台 payload 记录，不视为 Android 绑定。新增版本、不同架构路径或未知包族继续拒绝；匹配用例仍在来源构建入口运行，不再作为本仓 PR static 步骤（坑 197）。

快照构建器沿用boot-pending标签调用当前dsh-app-boot的auditStartupEntries回归，required pending/failed致命、optional第三方告警；该构建内置检查不是本轮外部验收。当前验收证据见协调仓重构台账；该内置检查不替代设备三层验收。

`check-dsh-source-snapshot.mjs` 的内置预设载体断言与权威门禁 `check-engine-overlay.mjs` 的 CARRIERS 同源，清单在 `scripts/source-build/preset-carriers.mjs`：载体是 `agent-preset/skills/` 与 `web-app/presets/`（0.1.7 把 `dsh-agent-presets` 拆成 agent-preset + agent-preset-registry 后的新形态），判据是目录在场且递归文件数 ≥ 1。`preset-carriers.test.mjs` 读权威源文本双向比对两侧载体集合——权威源重锚而本侧没跟上的话，可先单独运行这份回归尽早判红；本仓 PR static 不再自动运行它，来源构建入口仍保留该测试集（坑 200）。

来源链在构建期会把 `@deepseek-ai/*` 从 `scripts/snapshot-config/engine-overlay.json` 摘除（否则快照构建器会按登记表回拉上游发布版 tarball，整目录覆盖已注入的源码产物），摘除清单记进 `source-build-policy.json`；APK 步骤先由 `scripts/source-build/restore-overlay-pins.mjs` 把这份清单并回去，再跑门禁集——`check-contract.mjs` 第 7 节正是按它定运行时版本、并判 profile 里引擎包 insert 行是否与运行时同版（该门禁在拿不到 semver 时 SKIP，旧链因此从未真判过）。还原记录进策略 provenance，退出 trap 覆盖回原文件（坑 201）。

**设备验证链路**（真机 arm64 vivo V2425A；模拟器 MuMu x86_64 竖屏 `127.0.0.1:16416`、横屏 `127.0.0.1:16384`——横屏实例勿改回竖屏）：
- 安装：`adb -s <serial> install -r -t out\v<版本>\...apk`（同签名 debug.keystore；**指纹变更触发 refreshSnapshot 全量重解压（真机 ≈2-4 分钟、模拟器实测 ~8 分钟，勿在解压中杀进程——中途杀进程看门狗会拿半解压运行时拉引擎，见坑 37）**）。
- 引擎探活：`adb -s <serial> forward tcp:23080 tcp:<port>` → `http://127.0.0.1:23080/`；`<port>` 取 `run-as com.dsharnessmobile.shell cat files/.engine-endpoint.json`（默认 4145，端口被占时会回退，**不要写死 3080**）。
- WebView 调试：`adb shell "cat /proc/net/unix | grep webview_devtools"` → `forward tcp:29225 localabstract:webview_devtools_remote_<pid>`（**每次重启 pid 变**）→ CDP ws 连接后 Runtime.evaluate 驱动（例子脚本见 `.deploy-tmp/cdp-*.mjs`；断言注意 input placeholder 不在 innerText 里）。
- 远程 RPC（测试面）：POST `/api/<method>`，body 必须全信封 `{"type":"client-request","rpcId":"r1","method":"session.list","payload":{}}`；`session.prompt` 拒绝 live 会话（被 UI 打开的）——直接 API 测代理需先用 session.create 建全新会话。
- **构建前核对 ABI（见坑 18）**：无真机环境用模拟器（MuMu x86_64 竖屏 `127.0.0.1:16416` / 横屏 `127.0.0.1:16384`），有真机则安装 ABI 匹配的 APK——debug 包默认带 x86_64 快照，覆盖装到 arm64 真机会引擎崩溃。

### Android x86-64 guest glibc source

Use Linux with `gpgv`, `dpkg-source`, and `patch` to prepare Debian glibc `2.41-12+deb13u4` for the Android x86-64 Bionilux guest. Supply the `.dsc`, the original source archive, and the Debian patch archive together. The source preparer checks the pinned digests and Debian developer signature before extracting them and applying the compatibility profile.

```sh
python3 scripts/source-build/bionilux/prepare-glibc-source.py inputs keyrings/debian-keyring.gpg out/guest-glibc
```

Build glibc from the resulting source tree. The profile selects available Linux calls for descriptor duplication and filesystem operations, retains kernel permission decisions, and uses glibc's existing thread fallbacks. The guest launcher sets `GLIBC_TUNABLES=glibc.pthread.rseq=0` before starting glibc. Keep the loader, guest libc, and static `ldconfig` source provenance together.

For local verification with an x86-64 snapshot, pass the native build output to the debug assembler. The directory supplies `libbionilux-loader.so`, `libbionilux-ldconfig.so`, and their `SHA256SUMS` records. The assembler checks the input hashes and ELF architecture, then checks both embedded executables and the snapshot fingerprint before copying the APK.

```sh
node dsh-mobile-apk/scripts/build-apk-dev-fast.mjs --abi x86_64 --bionilux-native-dir out/guest-native
```

Prepare the Android x86-64 Linux guest's Node.js 24.22.0 source using the upstream archive, checksum list, detached signature, and trusted release keyring. The profile uses libuv's existing Android I/O implementation. In an x86-64 Debian trixie build environment with the C++ toolchain, Python 3 and Ninja, run `./configure --ninja --dest-os=linux --dest-cpu=x64 --without-npm` followed by `ninja -C out/Release node`. The Node executable and npm distribution are independent inputs to the runtime asset.

```sh
python3 scripts/source-build/bionilux/prepare-node-source.py inputs keyrings/node-release.gpg out/guest-node
```

`assemble-debug-workspace-assets.py` uses Python 3.11 or later, GNU `patch` and `mv` on Linux. It verifies the pinned Bionilux v0.10.7 manifest and x86-64 assets, then packages the lightweight rootfs, compatible libc, and guest Node with the Android adapters. The output directory is new and contains a local debug-fixture manifest for both Debian runtime IDs. The lightweight entry advertises the one-use rootfs handoff. On a debug host its manager records phase timings in `linux-environment/runtime/debug-install-profile.json`. The assets use the official AVD's debug-only loopback fixture transport. Keep binaries and fixture archives outside Git.

```sh
python3 scripts/source-build/bionilux/assemble-debug-workspace-assets.py \
  inputs/bionilux-v0.10.7 out/workspace-rootfs.tar.xz out/guest-native/libc.so.6 \
  out/guest-node/out/Release/node out/android-linux-fixture
```

For differential updates, build the optional planner with `cargo build --locked --release --manifest-path scripts/source-build/bionilux/rootfs-blocks/Cargo.toml` and pass its executable to the assembler with `--rootfs-block-planner`. It partitions the original tar with FastCDC (1 MiB minimum, 4 MiB target, 8 MiB maximum) and writes independent CRC64 XZ blocks. The assembler decodes the result and checks the original tar digest before publishing the fixture. Omitting the planner preserves the pinned solid archive.

With the planner enabled, `--compact-rootfs-blocks` groups nearby chunks using a content-based cut and a 16 MiB cap. It applies the x86 instruction filter and an 8 MiB LZMA2 dictionary. This reduces the full x86-64 download while increasing some differential transfers.

`--tar-aligned-rootfs-blocks` selects XZ boundaries from the verified tar itself. It separates installation namespaces and end padding, splits long runs at member names, and caps blocks at 16 MiB. The decoded tar bytes remain identical. This option works without an external planner.

For a smaller x86-64 guest Node asset, pass `--split-node-debug` with GNU binutils installed. The assembler verifies the pinned executable, preserves its build ID and adds a GNU debug link. Archive `symbols/node.debug` alongside the build for offline symbolization. Only the runtime executable belongs in the guest package.

For an experimental Bionilux launcher build, run `python3 scripts/source-build/bionilux/prepare-launcher-source.py <bionilux-checkout> <goblin-0.10.7.crate> <new-source-dir>`. The profile extracts the pinned Bionilux revision and verifies Goblin against its Cargo lockfile. Large ordinary ELF symbol-name tables are UTF-8 validated together and read on demand. Dynamic string tables keep their usual index. Build from the prepared directory with `cargo build --locked --release --target x86_64-linux-android` and the Android NDK linker.

Gradle packages the Linux rootfs verifier under the Android native library directory as `libdsh_rootfs_verify.so`. The builder's `--component linux-rootfs` mode verifies the pinned Rust/NDK toolchain, ELF architecture, page alignment and source-input manifest for each ABI before staging this executable.

### Harness 上游候选巡检

`巡检 Harness 上游候选` 每周、巡检或基线文件变更的 PR，以及手动触发时，将官方默认分支与
`scripts/contract.json` 固定的提交做树级比较。它使用临时裸仓，不检出或执行上游代码。
手动触发可指定完整的候选提交 SHA。
报告记录采集时间、两边提交与版本、按 NPM 包名归类的增删移动、依赖与导出等字段变化，
并标记 WebUI、插件加载和构建等风险面。附件含 JSON 报告与完整 Git 差异，保留 30 天。

本地复核：`node scripts/source-build/audit-harness-upstream.mjs --repo <包含两边提交的Git仓> --candidate <完整提交SHA>`。
加 `--require-pinned` 时，任何不同的候选 SHA 都返回 2；输入或基线校验错误返回 1。
`already-pinned` 只表示提交相同。`requires-validation` 也适用于根版本号未变化的提交。
风险标签用于确定验证范围；未命中标签的变更仍完整列入差异，不能据此判定兼容。
巡检不改合同、不升级基线、不部署。采用新提交仍须走单独 PR，并提交构建、功能和兼容性证据。

## 3. 环境无关的开发/维护流程（新人先读此节再动手）

> 本节命令从 APK 仓库根目录执行。插件目录、脚本与 Android 工程属于同一检出。

### 3.1 环境矩阵（先对号入座）

| 组合 | 快照构建（node scripts\build-snapshot-013.mjs） | 打包/门禁（pwsh scripts\build-apk-013.ps1） | 设备验证 |
|---|---|---|---|
| Windows + WSL | **必须在 WSL 跑**（Termux 源/依赖闭包需 Linux；见 3.4） | PowerShell 直跑 | ADB 真机 或 MuMu |
| Windows 无 WSL | **不可本地构建快照**（跳过 3.2 步 2，用已发布快照/CI 产物） | 可 | MuMu（debug 包默认 x86_64 快照可用） |
| Linux / macOS | 直接跑（无 WSL 层，路径用 `/`） | 直接跑 | ADB 真机（arm64 需匹配快照） |
| 无真机 | — | — | MuMu x86_64 竖屏 `127.0.0.1:16416` / 横屏 `127.0.0.1:16384`（装 x86_64 包） |
| 有真机 arm64 | — | — | vivo V2425A（**必须装 arm64 快照包**，坑 18） |

### 3.2 新环境起步流程（克隆 → 首包 → 装机验证）

The snapshot builder resolves the Termux dependency closure in breadth-first order. If the same package appears in several index stanzas, the last one wins, matching the signed repository preparation step. Up to four downloads run at once, starting with the mirror that supplied the index. The source build uses only its configured local repository of preverified packages.

Both cached and downloaded packages must match the index size and SHA-256. If every configured mirror fails to supply a package and at least one returns HTTP 404 or 410, the builder drains all active downloads and requests a fresh index once, preferring another configured mirror. It recomputes the entire closure and verifies the cache again. A concurrent integrity or other substantive failure prevents this refresh. A malformed index, missing required package or invalid response body stops the build.

Extraction starts only after the full set verifies, in the original breadth-first order. After successful extraction, `dpkg/status`, `status-old` and `available` describe only that final set. Run `node --test scripts/termux-packages.test.mjs` to check the cache, mirror selection, refresh and error paths.

1. **取代码**：检出 `kelai141/dsh-mobile-apk`，准备 Git LFS 基座与只读上游，按 `scripts/contract.json` 固定版本与提交。
2. **构建快照**（仅 Windows 需 WSL）：`node scripts\build-snapshot-013.mjs <arm64|x86_64>`——Termux 源装配 + TARGETS 预装 + pnpm + 权威 cordis patch 覆盖 + 瘦身 + 归档（产物 snapshot.tar.xz + snapshot.sha256）。
   第 8 步先撤回旧产物和指纹。压缩完成后，对 `snapshot.tar.xz.part` 一次流式解码，核对不少于 4 个标准许可文本、零条旧 Termux 前缀软链、唯一且非空的 `usr/.dsh-shebang-scripts.txt`，并读完 XZ 尾部。随后独立运行 `check-perf-instrumentation.mjs --require` 复核出厂配置。全部通过后流式计算 SHA-256，依次将归档与指纹改为正式文件名。失败时先查日志中的 `tar=`、`xz=` 和原始诊断。
3. **一键打包**：`pwsh -File scripts\build-apk-013.ps1 -Suffix ""` → `out\v<版本>\dsh-mobile-apk-v<ver>-<abi>.apk`；门禁失败会中断并提示（清单见第 2 节）。
4. **ABI 核对（坑 18）**：`aapt dump badging <apk>` 看 native-code，或解快照 tar 读 `usr/bin/node` 的 ELF e_machine（**62=x86_64，183=arm64**）——与目标设备一致再装。
5. **装机**：真机 `adb -s <serial> install -r -t out\v<版本>\...apk`（同签名 debug.keystore，坑 10）；模拟器 `adb -s 127.0.0.1:16416 install -r -t ...-x86_64.apk`。**首装/指纹变 → refreshSnapshot 全量重解压（真机 ≈2-4 分钟、模拟器 ~8 分钟），勿杀进程（坑 37）**。
6. **验证**：`adb -s <serial> forward tcp:23080 tcp:<port>`（端口从 `files/.engine-endpoint.json` 读，默认 4145）→ `http://127.0.0.1:23080/`；WebView CDP 与 RPC 信封写法见第 2 节。
7. **插件依赖（门禁真检的前提，2026-09-22 补）**：聚合门禁会**真加载**插件构建产物（`check-tool-output-schema` 动态 import 每个插件入口、`check-protocol-v2` 跑 manage 的 lib 产物），故这些目录本机必须有 `node_modules`：
   - `plugins/dsh-android-*/`（`manage` 的 `@deepseek-ai/dsh-tools` 同时是引擎校验器来源，缺席时该门禁整体 SKIP）；
   - `dsh-shell-termux/`（`plugins/dsh-android-linux-env/lib/index.js` → `@dsh-android/dsh-shell-termux` → 四个 peer 依赖 `@deepseek-ai/dsh-bash-local` / `dsh-shell` / `dsh-subprocess` / `dsh-sandbox`，具体版本以本包 `package.json` 为准。**这一个目录没装，聚合链会在第 6 条门禁处中止，后面 20 多条一条都不跑**）。
   装法（registry 已配 `registry.npmmirror.com`，各目录 `npm install` 即可）：

   ```powershell
   # 在本仓各插件目录安装构建依赖
   Get-ChildItem plugins -Directory | ForEach-Object { Push-Location $_.FullName; npm install; Pop-Location }
   Push-Location dsh-shell-termux; npm install; Pop-Location
   ```

   未装时的行为是**如实 SKIP 并计数**（`SKIP(#n) 宿主缺 peer 依赖：…`），`--require`（本地链/发布链）下判红——不允许用 SKIP 冒充绿。

### 3.3 改动流程规范（改哪个仓库、改完必做三件事）

| 改动面 | 落点 | 约束 |
|---|---|---|
| 壳层（桥/服务/看门狗/快照/权限） | 壳内 `app/src/main/java/com/dsharnessmobile/shell/` | 提交本仓 PR |
| 快照内容 / assets | 壳内 `app/src/main/assets/` | `snapshot.tar.xz` + `snapshot.sha256` **必须成对换**（坑 18） |
| 构建链 / 门禁 | 本仓 `scripts/` | 改后跑完整门禁；命令变更须同步本文档 |
| 安卓能力插件 | 本仓 `plugins/dsh-android-*` | `npm run build` 通过；重装配须「权威 patch 覆盖 + 冷启动」（坑 19） |
| UI 注入层 | 本仓 `dsh-client-ui-responsive/` | `npm test && npm run build` |
| 执行器 / 页面兼容 | `dsh-shell-termux/`、`dsh-host-web-compat/` | 装配进快照 |
| 上游引擎 | `scripts/contract.json` 中的只读上游 | **禁改**（只读参考）；一律以补丁/插件/壳侧适配（vendor/ + PATCHES.md） |

**每次改动关闭前必做三件事**：
1. **文档同步**：本文件描述失真处当场更新 + 文末「更新记录表」登记（时间/版本/内容/更新者）。
2. **GPL 合规**：新增依赖登记 `scripts/third-party-licenses.json` + `THIRD_PARTY_NOTICES.md`（80 组件矩阵）；copyleft 全文三形态在场（快照 `usr/share/LICENSES/`、仓库 `LICENSES/`、APK `assets/licenses/`）；`check-third-party.mjs` 不过即拒打包（第 7 节）。
3. **PR 规范**（pr-guidelines）：标题 `<type>: <描述>`（`fix:`/`feat:`/`docs:`/`chore:` 等，type 与主标签一致）；每个 PR 1-3 个标签；破坏性变更 type 后加 `!`。
- **禁用 emoji**：提交信息、PR 标题/描述、文档一律不使用 emoji（以文字描述代替，如「机密」而非锁形 Emoji）。存量文档中的 emoji 随触碰逐步清除。

### 3.4 环境差异点速查（踩坑对照）

| 差异点 | 现象 / 规则 | 出处 |
|---|---|---|
| WSL（Windows 特有） | 快照构建必须在 WSL（tar 解压/符号链接/relocate 需 Linux 语义）；Windows 直读 WSL 9p 文件 = EACCES，校验走 `wsl tar -tvf` 视图；wsl.exe 输出前有 localhost 代理噪音行，解析时过滤 | 坑 6 |
| ADB 真机特有步骤 | 同签名 debug.keystore 才能覆盖安装；配对走真实 `adb pair`、码值只进 argv（第 4 节 AdbState.kt）；CDP 每次重启 pid 变 | 坑 10/14、第 2/4 节 |
| run-as 限制 | run-as 裸环境无 termux-exec 钩子 → `not executable: 64-bit ELF` / `CANNOT LINK` 是**假错误**；验证快照内二进制须带全套引擎 env（`LD_PRELOAD` + `TERMUX_EXEC__*` + `LD_LIBRARY_PATH` + `OPENSSL_CONF`） | 坑 22 |
| PowerShell 转义 | 双引号内 `$var` 本地展开（引号地狱）；二进制经 `adb exec-out`/push 传输 | 坑 8 |
| ABI 匹配 | debug 包默认 x86_64 快照，装 arm64 真机必崩；构建/安装前核对（3.2 步 4） | 坑 18 |
| 工作树行尾噪声 | 先核对 `git diff --ignore-space-at-eol` 和 `.gitattributes`；不要改动有摘要约束的原始资产。 |

### 3.5 Windows + WSL 本地全链前置（2026-10-31 实测补齐）

> **一句话**：`build-apk-013.ps1` 在净检出上**跑不到底**。下面是一次从零开始的独立 worktree 上实测到的**五轮阻塞点**，以及让链往前走的**五条前置**。照这份清单准备，可以少烧 5 轮 × 1-6 分钟。

#### 五轮阻塞点（净检出 → 逐轮修复后）

| 轮 | 耗时 | 阻塞点 | 属于 |
|---|---|---|---|
| 1 | 29s | `dsh-shell-termux` 的 `tsc` 报 15 个 `TS2307 Cannot find module` | 缺 10 个包的 `node_modules` |
| 2 | 103s | `check-dead-tokens`：上游令牌定义面不在场 | 缺 `.deploy-tmp/deepseek-harness` |
| 3 | 105s | 上游树 `package.json` 是 `0.2.1-rc.2`，契约要求 `0.2.1-rc.3` | 复制错了源树 |
| 4 | 162s | 上游树 `describe` 读到 `v0.14.9-520-g5df44cdc`（套壳仓的 tag） | 复制时排除了 `.git` |
| 5 | **386s** | `check-gate-skips` 3 项 FAIL | 见下方「已知门禁倒挂」，**不是环境没配好** |

轮 5 已进入静态门禁尾段，未到注入/assemble，故**没有产物**。

#### 五条前置（按顺序做，每条都可复用）

**① 基座目录布局**
`build-snapshot-013.mjs` 要求 `.deploy-tmp/{arm64,x64}-base/base-usr.tar.xz`，而仓里给的是 `base/base-usr-<abi>.tar.xz`：
```powershell
foreach ($p in @(@('x86_64','x64-base','base-usr-x86_64.tar.xz'), @('arm64','arm64-base','base-usr-arm64.tar.xz'))) {
  $d = ".deploy-tmp\$($p[1])"; New-Item -ItemType Directory -Force -Path $d | Out-Null
  Copy-Item "base\$($p[2])" "$d\base-usr.tar.xz" -Force
  Copy-Item "base\base-dsh.tar.xz" "$d\base-dsh.tar.xz" -Force
}
```

**② `typescript@5.9.3`（不是 7.x）+ `esbuild`**
`check-browser-syntax-floor` 判据 1 要**真实 TS 解析器**，缺席即 `exit 2`（拒绝文本判据替代）。
代码从 `<dir>/lib/typescript.js` 加载——**`typescript@7.x` 没有这个文件**，装了也解析不到。必须 5.x：
```powershell
npm install --no-save --no-package-lock typescript@5 esbuild
node -e "console.log(typeof require('./node_modules/typescript/lib/typescript.js').createSourceFile)"
```

**PDF 预览的第二层脚本。** `@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.pdf.js`
内嵌了 PDF.js 6.3.289 的模块 Worker 源码字符串。外层 JS 通过语法检查，不代表这个字符串能在
WebView 里解析，页面本身的兼容脚本也不会进入 Worker。`scripts/lib/pdf-worker-compat.mjs` 仅在
该分片工厂内兼容 Map，并在打包期单独处理 Worker；不改页面全局原型，不切换到主线程解析。
原始和输出 Worker 均核对 SHA-256。更换 PDF.js 或构建器时，先对照实际包审查两处字体缓冲区、
Iterator 原型和所需内建方法，勿直接刷新摘要。两处字体缓冲区均是函数私有：旧环境按实际长度
返回，等长不复制，较短时只复制已写前缀，原缓冲区随后可回收；不在其他场合模拟转移语义。

复验：`node --test scripts/pdf-worker-compat.test.mjs`、语法下限自测及两版实际快照的
`--scan`。在隔离工作区放入带唯一英文标记的 PDF，经右侧「工作区文件」点击预览。分别核对
文字层能找到标记、画布实际有正文像素、关闭重开正常；只检查 Worker ready 或 canvas 尺寸会
放过“纸张可见、字没画出来”的失败。桌面 Chromium 对照不能替代 Android 包侧验收。

**③ 10 个包各自 `npm ci`**
`scripts/plugin-dirs.json` 里的 `dirs` 逐个装（`dsh-host-web-compat` 无 lock，跳过）：
```powershell
$dirs = (Get-Content scripts\plugin-dirs.json -Raw | ConvertFrom-Json).dirs
foreach ($d in $dirs) {
  if (-not (Test-Path (Join-Path $d 'package-lock.json'))) { continue }
  Push-Location $d; npm ci --no-audit --no-fund; Pop-Location
}
```
注意：第 138-149 行（3.2 步 7）写的是 `npm install`；有 lock 的包用 `npm ci` 更稳（不会改写 lock）。

**④ 上游引擎是独立输入**
以 `scripts/contract.json` 中的 `upstream.tag`、`upstream.commit` 和 `upstream.adaptationSourceRepo` 为准。源码适配须保留上游的 Git 元数据以核对版本；不要复制旧协调仓的工作树。

**⑤ 官方快照要校大小**
`gh release download` 会静默截断（实测首轮下到 4.4MB / 2.9MB）。必须核对字节数：
```powershell
gh release download v<ver> -R kelai141/dsh-mobile-apk -p "snapshot-*.tar.xz" -D .deploy-tmp\snapdl --clobber
# v0.14.10: arm64=157948528  x86_64=153914720
```
放到位：`.deploy-tmp/snapshot-013/<abi>/snapshot.tar.xz`。**这样跑的是「打包链 + 门禁」，不是「快照构建链」**——快照来源是已发布资产，报告里要写清这个边界。

#### 已知门禁倒挂（不是环境问题，别白折腾）

装齐环境后 `check-gate-skips` 会报 3 项 FAIL，而净检出只报 1 项——**环境越完整越多红**：

| FAIL | 真因 | 追踪 |
|---|---|---|
| `check-contract` 在 `--require` 下仍以 SKIP=1 结案 | 自包含树的合法缺席被门禁自己单方面豁免 | issue #1153 |
| `check-runtime-assets` / `check-mcp-client-deps` 审计基线未复现 | 依赖装齐后缺口不再复现，销账规则要求删 `AUDIT_BASELINE` 登记 | issue #1154 |
| `check-tool-output-schema` 有 SKIP 面却无判据行 | 净检出缺依赖走「校验器缺席」分支 | CI 有依赖即绿 |

**在 #1153 / #1154 修复前，本地全链到 `check-gate-skips` 必然停住**；这不是配置能绕过的，别为此去改 `AUDIT_BASELINE`（那是让本地污染规范基线）。

#### 跨平台完整性说明

`build-snapshot-013.mjs` 的 `termux-elf-cleaner` 步骤在 WSL/Linux 上**必然失败**（它是 Android ELF，interpreter `/system/bin/linker64`，宿主无此文件 → status 127，且该调用无跳过开关）。详见 issue #1147。故 Windows 上**本地重建快照**目前不可达，只能用已发布快照（本节的路径 ⑤）。

## 更新记录表

| 日期 | 版本 | 内容 | 更新者 |
|---|---|---|---|
| 2026-10-26 | 未发版 | manifest hardening 门禁按实际 FileProvider paths resource 识别宽映射，并锁定 URI 创建源码位置与引用数。 | Codex |
| 2026-10-05 | 0.14.5 | 标明当前重构真值入口和 APK 版本码；记录三签门禁与 release 版本后缀解析规则。 | Codex |
| 2026-10-05 | 0.14.5 | 补充冷启动预算日志的来源要求与 `loopP99Ms=-1` 哨兵判定；详见坑 251。 | Codex |


### engine 补丁变更后的快照重建（2026-10-06）

`build-apk.mjs --snapshot <tar>` 复用输入快照，后续插件注入不重新应用 engine 补丁。修改 engine 补丁后必须先运行 `build-snapshot-013.mjs <abi>`，再构建 APK。`check-perf-instrumentation.mjs --require --snapshot <tar> --abi <abi>` 现在读取归档实际 P1 模块并拒绝缺 phase 的旧版本。版本号、文件时间及 APK/设备快照指纹一致只能证明所用产物一致，不能证明它包含当前补丁。装机后仍需核对实际 phase 日志并重新执行真实冷启动门禁。

## Android SDK 许可资产

`third-party-licenses.json` 除 dpkg 矩阵还登记 Shizuku api/provider/aidl/shared 13.1.5（官方固定版本 POM 的 MIT 许可）。`check-third-party.mjs` 校验实际 Gradle 版本与固定 MIT 文本 SHA256；本地和 portable 构建门禁从实际快照生成 notices，再将 `LICENSES/*.txt` 和 notices 复制到 `assets/licenses/`。缺文本、改文本、未登记版本或无法核实依赖必须拒打包；可在本地运行 `check-third-party.test.mjs`；本仓 PR static 不再固定运行该回归。最终包另需检查两个 ABI 的实际 assets，源码门禁不替代它。

### WSL 调 Windows PowerShell 的可执行扩展名

本轮隔离开发链发现：WSL 派生的 PowerShell 可能继承只有 `.CPL` 的 PATHEXT，导致 node.exe 已在 PATH、`Get-Command node` 仍失败。先读取环境并保留日志；仅在该构建子进程中补上 `.COM;.EXE;.BAT;.CMD`，同时加入 Windows System32、Node 与 JDK 路径。不要修改用户全局环境或把此问题当成缺少 Node 依赖。

Telemetry import failures caused by inherited dependency versions: see docs/contrib/MCMR-JIM/2026-10-27-telemetry-runtime-closure.md for the consumer-local closure contract and archive-gate evidence. A package being present is insufficient when the consumer declares a different exact version.

## phone-control Rust 原生库

`node scripts/build-phone-control-native.mjs` 按 `native/phone-control-core/build-config.json`（rustc 1.99.0、NDK 27.0.12077973、API 26、16 KiB 页）编译 crate，输出 `app/build/generated/phone-control-jni/<abi>/libdsh_phone_control_core.so` 与 manifest。参数：`--abis arm64-v8a,x86_64`、`--out <dir>`、`--ndk <path>`、`--verify`（只校验）、`--self-test`。`--verify --jni-out <独立目录>` 校验 ELF、manifest 和当前输入哈希后，只复制选中 ABI 的 `.so`，拒绝 JNI 目录内的多余文件。单测 `node --test scripts/build-phone-control-native.test.mjs` 不触发 Android 构建。

Gradle 的 `buildPhoneControlNative` 增量构建默认双 ABI，开发可用 `-PnativeControlAbis=x86_64`；空值、未知或重复 ABI 拒绝。所有 `merge*JniLibFolders` / `merge*NativeLibs` 依赖 `verifyPhoneControlNative`，后者即使构建命中缓存也每次执行校验。main JNI 源集只读取 `app/build/generated/phone-control-jni-libs/<ABI集合>/`，manifest 不进入 AGP；切换单 ABI 不会携带旧架构。输入包含 crate 文件、Cargo.lock、build-config 与构建脚本，排除 target 缓存。不挂 preBuild 或 Kotlin/JVM 单测任务。

Windows 优先用 rustc 1.99.0 的 GNU host toolchain（默认 MSVC 常缺 `link.exe`），脚本只选版本匹配且已安装的工具链，不会自动下载编译器。NDK 默认取 `ANDROID_HOME`/`ANDROID_SDK_ROOT` 下的固定版本；两者不一致时直接报错，请对齐或用 `--ndk` 指明。缺 Android std 时脚本给出 `rustup target add` 命令，也可显式 `--install-targets`。Cargo 缓存放在 `native/phone-control-core/target-android`，与宿主产物隔离；任何非 64 位小端 ET_DYN、machine 不符或未按 16 KiB 对齐的 `.so` 都会被拒复制。

本机 GNU host toolchain 已通过 `rustup run stable-x86_64-pc-windows-gnu cargo test --locked --offline --manifest-path native/phone-control-core/Cargo.toml`（94 项）；GNU 宿主链接可用。Android 交叉编译和 Gradle 任务图验证由主线程在 Cargo 稳定后批量执行。

## WebView 浏览器脚本目标

`scripts/lib/browser-syntax-target.mjs` 同时供响应式入口及延迟分片、Android 桥接的浏览器包、语法下限门禁使用。
Node 侧编译目标与此无关。注入前上游目录通过不等于 APK 内的脚本可解析：本仓构建的插件随后才加入。
请对注入后的快照执行 `node scripts/check-browser-syntax-floor.mjs --scan <快照路径>`，
核对 web 和 headless 两套副本，并用目标内核验证入口及 `client.linux-environment.js` 都能注册。
单看 TypeScript 或确认静态块已经消失，会漏掉旧内核无法解析的逻辑赋值。

## 多文件运行时资产校验

`check-runtime-assets.mjs` 从同一快照一次提取主文件、registry声明的配套文件和所属包清单。正文检查仍以候选asset为主文件，不允许用快照副本覆盖候选。多文件补丁缺配套、身份不符或任一正文漂移均拒绝；`--self-test` 包含真实CLI正控和负控。启动旧资产覆盖现象及本轮证据见 `docs/contrib/kelai141/2026-11-01-image-preview-and-manual-reclaim.md`。

## 开发快照与 overlay 的一致性

`check-snapshot-packages.mjs` 校验 `app/src/main/assets/snapshot.tar.xz` 是否仍与 `scripts/snapshot-config/engine-overlay.json` 的引擎包清单、以及 `scripts/plugin-dirs.json` 登记的 `@dsh-android` 插件一致。

- 为什么需要：dev-fast 构建复用仓内快照、不重建不注入；资产一旦落后，设备上表现为「引擎起得来但服务永远 pending」——缺 `@deepseek-ai/dsh-fs-patch` 时 `fs-sandbox` 导入失败，`sessionController` 随之不可用，新建会话直接 `service-unavailable`，而打包阶段毫无提示。
- 用法：`node scripts/check-snapshot-packages.mjs`（默认查仓内资产）；`--snapshot <tar>` 查指定快照；`--json` 机器可读；`--self-test` 判别力自检（缺包与缺插件都必须判红）。退出码 0 通过 / 1 有缺失 / 2 前置缺失。
- 实测：仓内 2026-10-28 资产判红（缺 `dsh-fs-patch` 与 `linux-bootstrap` 等）；同版本 release 附带的 `snapshot-x86_64.tar.xz` 判绿（378 个引擎包、11 个登记插件齐全）。
- 接线状态（0.15.0 增补）：`build-apk-debug.mjs` 在**注入之后**对注入后的 tar 跑本门禁（`--snapshot <注入后快照>`）。顺序是硬约束：未注入的快照一个插件都没有，先跑必恒红，而红的是「还没轮到注入」这个事实。`snapshot_source=release` 档跳过本门禁（理由同上节）。
- 接线状态：`build-apk-dev-fast.mjs` 在重打包前调用本脚本并**硬阻断**：检测到缺失/不一致即构建失败，并打印缺失条目与修复步骤（下载当前 Release 的快照覆盖本地资产后重跑）。作用范围仅限 dev-fast 这条实际消费本地快照的路径；release/Fast/CI/静态检查不经过它。

**快照指纹门禁**：干净工作树缺少归档时，默认档打印具名 SKIP 和计数，严格档返回失败。有归档且三份指纹一致时，打印通过和 SKIP=0。覆盖了两档输出后，SKIP 审计不再为本门禁保留缺口登记。

Gradle 组装后，`build-apk-engine.mjs` 调用 `check-snapshot-fingerprint.mjs --apk` 流式读取 APK 内的快照。ZIP 的 CRC、快照字节的 SHA-256、内嵌指纹和 Hard 插件清单必须与本次构建输入一致。校验失败时终止交付。

#1947：资产树和最终 APK 均由 scripts/verify-factory-bundles.py 流式读取快照，只暂存清单候选包和 Web profile，不落地整份解压 tar。运行时拒绝缺失或为空的 factoryBundles，故生成器虽能记录已知空集，交付门禁也不能放行。核对嵌套 dsh.profile.bundles 的完整集合，拒绝重复项和冲突的旧键。先查安装目录，仅缺 package.json 时查 profile；拒绝链接路径，按声明顺序对路径和补丁内容做 DSHBNDL1 摘要并对账名称、版本及 patchSha256。

### Offline Debian workspace candidate

Run `node scripts/build-linux-workspace-rootfs.mjs <trusted-seed.tar.xz> <seed-sha256> <output.tar.xz>` with Node.js and a local Linux Docker engine. The seed is a trusted, flattened Debian trixie amd64 filesystem export containing Bash, Git, OpenSSH, CA certificates, APT, tar, and xz and the Debian deb822 source file. Pin its digest in the build inputs; the builder does not provision the initial seed from a mutable repository. Keep seed and output archives outside Git. Docker retains the imported untagged image and the command reports its ID.

The builder verifies the seed before importing, runs without network access, and keeps the APT database and signed HTTPS sources. It excludes host-generated networking files and serializes hardlinks as regular files without dereferencing symlinks; the Android asset extractor rejects hardlink entries. The output is a rootfs asset only, not an APK or a runtime release. Node and the Bionilux backend are independent assets. Android activation must be verified separately before adoption.

## Android / Termux 上的构建入口（#1962）

正式自建仍建议使用 Linux 或仓库 CI。Android 是目标平台，不能假定它具备完整的构建工具链。在 Termux 里排查脚本时，先把检出放在应用自己的可执行目录（优先用纯 ASCII 路径），不要从共享存储启动。若 Node 在加载脚本前就报路径解析错误，仓库内的脚本无法拦截。

```sh
export NODE_BIN="$(command -v node)"
node scripts/build-apk-debug.mjs --self-test
node scripts/build-apk.mjs --abi arm64 --dry-run
npm ci --prefix plugins/dsh-android-bridge --include=dev --include=optional
node scripts/check-browser-syntax-floor.mjs --self-test
```

复用本地快照的开发入口 `node scripts/build-apk-dev-fast.mjs` 仍要求提供有效快照，且不生成发布包。开发快打包、独立组装/验包入口 `build-apk-engine.mjs` 和快照重建入口 `build-snapshot-013.mjs` 都复用相同的 Node 路径修正。此修正不提供 Android 上缺失的 Bash、JDK、Gradle 或 SDK 构建工具，完整快照和 APK 构建仍未在 Termux 验证。

仅当 Node 把 Android 的 linker 当作自身路径时，构建入口才在本次进程树中修正 Node 路径，优先用显式的 NODE_BIN（须为可执行绝对路径），否则查 argv0 和 PATH。不要把 NODE_BIN 指向 linker。调试自检会真正运行隔离测试，dry-run 只核对编排参数。上面的 npm 命令用于准备语法门禁所需的 TypeScript 和 esbuild，不能替代其他插件的依赖安装。依赖缺失、平台不兼容仍会阻止构建。

浏览器语法门禁也复用上述 Node 路径修正。快照组装时的降级、目录和 tar 检查使用同一清单：前端 dist、`lib/client.js` 入口及 `lib/client.<name>.js` 浏览器分片（如终端、PDF）。按 DSH 的分片路由排除 `client.node.js` 和 `client.node.*`，不改写 Node 专用代码。Android 没有自动下载 esbuild 的平台映射，先用锁文件准备依赖；已有本平台安装时，可加 `--esbuild <路径>/node_modules/esbuild/lib/main.js`。显式路径相对于当前工作目录，也可使用绝对路径；自检的子进程沿用同一安装。版本须与脚本锁定值一致，平台探针必须在 30 秒内成功完成一次真实转换。依赖准备通过不等于整条 Android 构建链已验证。

WebView 83：快照与注入的最终 JS 以 `chrome83` 降级，保留原生可选链，去掉旧内核不能解析的逻辑赋值。Cordis 日志在没有 `WeakRef` 时只省略关联，不保留强引用。`dsh-host-web-compat` 单独兼容启动 HTML 的内联脚本和所缺浏览器 API；分段复用该内核的 ICU 接口。门禁通过不能代替用实际 WebView 冷启动、输入并打开终端和 PDF。

旧内核验收要同时核对真实 UA、主文档入口错误与界面。低于 Chromium 83 时仅凭版本号不会阻止启动。可用 Chromium 74 验证首页脚本解析失败且持续空白时出现中英文 WebView 更新提示，兼容设备仍应直接进入工作台。仅有 HTTP 成功或 `dsh-boot-ready` 不算工作台可用。现有 `syntax_floor_ok` 的 94 是历史诊断阈值。兼容性验收见 [AVD 冷启动检查](candidate-avd.md)。

`scripts/lib/browser-runtime-compat.mjs` 在降级副本中兼容 RC2 聊天锚点的隐藏祖先过滤、右栏的动画查询及订阅徽标的旧定位 hook。只改对应的调用点，不改 vendor 原件和全局 DOM 原型。升级时核对上游实际包和注入后的 `lib/client.js`，运行 `node --test scripts/browser-runtime-compat.test.mjs`，旧、新内核均需复查菜单、聊天上翻、徽标及右栏。

单次注入以非缓冲模式输出进度，默认总时限 30 分钟，超时按失败处理，不继续组装 APK。可用 DSH_APK_INJECT_TIMEOUT_MS 调整此步骤的总时限（正整数毫秒，最大 2147483647）；不影响其他步骤。

## 执行地图失败时定位源码与地图（#1960）

在 APK 仓运行 `node scripts/check-code-map.mjs --json > code-map.json`。通过返回 0，发现问题仍返回 1；默认日志展开完整清单。GitHub Actions 失败时在步骤摘要列出总数、锚点问题数和前十处位置。

JSON 的 `rawCount` 是合并别名前的失败数。`issues` 里 `path`、`line` 指向源码，`docLines` 是需核对的地图行号；`expected` 是前缀、基线候选或符号哈希，`actual` 是实际行内容数组，无对应值时用 null。按 `suggestedFix` 核对后再修改，不要把现有源码直接刷成基线。只有解析到同一文件且判据、结果相同的锚点才合并展示；不改变任何原始判据。

### Android Node 24.24.0 候选（非发布）

`build-apk.yml` 的 `node_candidate` 默认关闭。仅在手动构建中选择 `abi=both`、`node_candidate=true`、`source_audit=false`、`suffix=-node24-test`。保留当前生产 DSH、原始 LFS、原门禁和发布工作流；不改宿主 Node 或 Bionilux。候选 APK 与来源报告分别以 `node-candidate-apk-` 和 `node-candidate-proof-` 开头。两份报告和两个 APK 缺一不可；拿到单个文件不等于验收通过。

原始 24.18.0 的基座只有 ICU 78。24.24.0 需要 ICU 79，且老 libc++ 缺少 `__hash_memory`。候选脚本保留 78 和原有通用链接，另放 79 的 data、uc、i18n 三个 SONAME，并换用 libc++ 30。两个架构只共用已钉 SHA-256 的 Termux bootstrap 所带公钥；索引、deb 和 ELF 分架构校验。脚本通过 InRelease 签名核对索引，再检查 [输入锁](../../scripts/source-build/android-node-candidate.json) 的包版本、架构、包及七个运行文件的摘要。按包名、架构和完整包版本唯一定位。nodejs-lts 24.24.0-1 对应运行时 24.24.0。仅添加 OpenSSL 4 的 libcrypto.so.4 与 libssl.so.4，保留原有 OpenSSL 3 与通用链接。缺失、重复或相同版本重打均中止；不得直接重填摘要放行。

在 Linux（Python 3.11+、GnuPG、dpkg-deb、readelf）上可复测：

```bash
git lfs pull --include="base/base-usr-arm64.tar.xz,base/base-usr-x86_64.tar.xz"
mkdir -p .deploy-tmp/node-test
python3 scripts/source-build/test_android_node_candidate.py
for abi in arm64 x86_64; do
  python3 scripts/source-build/android_node_candidate.py "$abi" ".deploy-tmp/node-test/$abi.json" \
    --stage ".deploy-tmp/node-test/$abi.tar.xz"
done
```

离线复核可追加 `--cache <目录>`，存放 `bootstrap-aarch64.zip`、`InRelease`、`main+binary-<aarch64 或 x86_64>+Packages.gz` 与所列四个 deb（缓存文件名将版本中的冒号替换为下划线）；仍需验签。快照构建后用同一报告和 `--check-apk <APK>` 代替 `--stage`，从 APK 的 `assets/snapshot.tar.xz` 复核运行文件、目标架构、依赖及关键符号，不能拿中间 tar 当最终交付。构建机上的静态检查不能证明 Android linker 或原生扩展实际可用。

当前默认基座已使用这组输入。候选脚本先查基座摘要、成员字节和 ELF 的依赖闭包，匹配时直接使用原归档。正式采用还需在两种主架构上实测冷启动、Node 模块 ABI 137、Intl、PTY、Koffi、已有会话与回滚。

### 默认 Harness 与独立测试包

普通构建和未显式指定版本的候选脚本使用 `0.3.0-rc.2`。上游源码检出位置为 `.deploy-tmp/harness-030rc2`，提交与构建工具版本来自 `scripts/contract.json`。开发依赖按插件锁文件执行 `npm ci`。注入器只在内存中应用 `contract-pin-gaps.json` 明确登记的运行时 peer 差异，逐项核对来源、目标与安装包字节。上游仓和插件源码保持只读。

生成器按上游包名固定发布清单的顺序。默认 overlay 中的 `vendorByAbi` 与检查脚本共用 ABI 选择逻辑。检查自定义路径的快照时向 `check-engine-overlay.mjs` 传入 `--abi arm64` 或 `--abi x86_64`。Android API 28 是两个默认绑定的共同下限。

[采用门禁](../adapt/harness-evidence/README.md) 使用目标分支原样本计划。没有两种主 ABI、升级前后四份真实记录时，不得把源码检验视作采用完成。以下隔离测试包仍需显式选择，版本号和产物名独立。

**RC5 candidate** — Select only `harness_rc5=true` on `main` with code 87 and suffix `-test2`.
For local preparation and verification, set `DSH_CANDIDATE_VERSION=0.3.0-rc.5` and use a fresh
directory with `dsh-v0.3.0-rc.5` at `42235f1263a2e7bd2e07617d27f498dcbb77a261`.
The RC5 pin keeps the RC4 framework and Android Node bases. Both ABI inventories and the vendor
peer manifests are version-specific. Check the PowerShell tool and terminal card bundle against
the reviewed package bytes in the npm cache and the finished APK. On a test device, verify the
foreground-to-background status transition, workspace selection and provider submission.
The standard phone-control profile remains active. RC2 virtual display options are incompatible.

**RC4 candidate** — Dispatch on `main` with only `harness_rc4=true` and the test2 settings below.
For a local build, export `DSH_CANDIDATE_VERSION=0.3.0-rc.4` before preparation and verification.
Use `dsh-v0.3.0-rc.4` at `22a53e17f6b4c38096bfa655da76c46f2f9887b3` and a fresh output directory.
The RC4 lock overlays the shared Android inputs with Cordis 4.2.1, Schemastery 3.20.1,
Cosmokit 1.10.1 and the matching Cordis plugins. Candidate peer changes stay in the staged checkout.
Verify the chat preset, Bash tool and framework packages in the APK. Exercise a new session, workspace
selection and a Bash call on Android. Keep the standard phone controls. The optional Android CUA
driver and preview-2 packaging remain specific to RC2.

**官方 CUA 定向测试包（91）**：仅 `main`，ARM64、`0.15.0-preview-cua-test91`、固定自有虚拟屏 `virtual-1`；不授权真实屏幕、不改变日用配置、不创建 Release。专用 Actions “RC2 ARM64 官方 CUA 测试包 (91)” 在一次性请求文件首次合入时运行，核对实际检出的完整主干 SHA；如需手动重跑，填当前主干的 40 位 SHA。产物 `dsh-mobile-apk-arm64-cua-v91` 内有 APK、最终字节校验 `SHA256SUMS` 和含 CUA profile 校验值的 `rc1-proof.json`。包名、证书与日用包相同，**不要覆盖日用安装**；Android 多用户/工作资料也共享 APK 代码，请用没有安装日用包的备用设备或独立模拟器。测试包不证明真机行为已通过。

**RC2 入口**：从 main 手动选 `harness_rc2=true`，`harness_rc1=false`，其余 ABI、安装号、后缀与下方相同。
本地调用相同脚本前先 `export DSH_CANDIDATE_VERSION=0.3.0-rc.2`，上游改检出 `dsh-v0.3.0-rc.2`
（`3c8592f5417a5cb74e52832ac656260f3a3b58ee`）。未指定版本时同样选 RC2。不同版本使用独立缓存和报告。
`scripts/source-build/harness-rc2.json` 只登记 RC2 差异；`harness-candidate.mjs` 合并 RC1 的
Android Node 双 ABI 基座、Bionilux、Pi 补丁和运行时文件摘要，不另建一套基座。只在候选目录
同步本地插件精确 peer、lock 根及 file: 关联声明，不更新开发依赖。每个 ABI 对照 604 份 npm 归档的集合摘要。
为兼容 AVD 消费端仍用 `rc1-proof.json` 文件名；以报告中的 `version` 与 `commit` 配对并复核 APK 内版本，不能靠文件名识别。

未选择 CUA 变体的普通 RC2 构建用于升级验证，保留原 Android 手机控制。上游 web-app 的 `cua.patch.yml` 单独核对源码、发布包与成品；
桌面入口在 Android 上仍由官方平台条件关闭。剔除旧的 `dsh-cua-bundle`，不删改用户 profile。
上游 `plugins.item.control` 使槽位增至 130，主行面仍为 229。设备复测还应覆盖旧 `agent-loop.agents`
这些检查不能由静态合同代替。测试包开关仅控制独立的版本标识和预览装配。
这些检查不能由静态合同代替。本入口不实现新的 Android CUA 驱动，也不变更生产默认值。

**RC1 入口**：

从已合入的 main 手动运行 `build-apk`：选择目标 ABI、`harness_rc1=true`、`suffix=-test2`、`version_code=87`。
不要同时打开 Node-only 或来源审计。产物 `dsh-mobile-apk-<abi>-preview-test2` 只包含一份 APK 和
`rc1-proof.json`。重跑仍是 `0.15.0-preview-test2 (87)`，以 `source` 和 `apkSha256` 区分。
Android 9/API 28 适用于默认构建和独立候选。测试 RC1 时显式设置 `DSH_CANDIDATE_VERSION=0.3.0-rc.1`。
不签发正式版、不上传 Release、不切生产引擎。

1. 独立目录从 Git HEAD 创建。生产合同为 0.3.0-rc.2。精确验证官方 tag、commit、
   pnpm lock、Pi 1.9.0 补丁及两个 Android 基座。九个插件构建锁不重算；只允许登记的旧版开发依赖，
   运行时仍逐条核对 peer。市场和订阅只变两份已核对的 package.json，改前改后都检查 provenance。
2. `scripts/source-build/harness-rc1.json` 登记共享输入。生成器先核对默认行、槽位和组件版本，再核对所选版本的清单摘要。
   通过既有生成器从官方树和 npm 重新列出第一方包，保留 Android 覆盖项，其他行沿用上游默认启停。
   新 session 指向 session-store；两个执行入口改为 tool-registry；原本响应式行与 Android 行分开。
   Koffi 3.2.1 由已审查的 Android 同版配套包提供，不用桌面二进制；Sharp 0.35.5 配套 WASM。
   只在候选中裁掉两条已删除的设置行及 8 个已不可达的旧 AWS/Smithy 包，不加依赖缺失豁免。
3. `check-rc1-assets.py` 先检查每个 ABI 的整个归档集合摘要（按文件名排序，逐行
   `<filename> <sha256>\n` 再取 SHA-256）。核对实际发布包身份、base/web-app 与官方行面逐字节一致、
   第一方传递闭包、前端与共享 React 资产。清单、上游源码、签名源或归档改变时，必须重审来源，
   不能凭一次下载结果重写锁。准备完成只写 `.deploy-tmp/rc1-inputs.json`，不是 APK 成功证明。
4. 从正式 Bionilux v0.10.13 取双 ABI loader 与清单。按候选锁中的提交和五份资产摘要验源；
   通过 DSH_NATIVE_LINUX_LOADER_DIR 和 DSH_LINUX_PINNED_MANIFEST_DIR 注入，仅打入目标 ABI。
   最终 APK 必须有同架构的手机控制、XZ、rootfs 校验和 Bionilux loader 四库。复核 loader、清单
   与锁逐字节一致，四库及清单的摘要记入 rc1-proof.json 的 native。缺件、重复或混 ABI 不上传。
5. 继续原 Kotlin、插件、快照、合同、引擎与签名门禁。Koffi 做静态核验。最终从 APK 读取版本、
   Node 与库摘要、引擎身份、React 和前端实际资产；`engine` 为最终快照证据，
   `upstreamAssets` 为语法降级前的 npm 资产，二者不可混用。设备验证单列：至少确认旧 WebView
   是否能画出正文、插件是否实际启用、SQLite 与附件操作能否执行。编译通过不代表设备通过。

For each ABI, run `verify-rc1-apk.py` from the same build root that generated
`THIRD_PARTY_NOTICES.md`. The verifier compares each packaged notice and license
text against that file and `LICENSES/*.txt`, independent of the Gradle staging
directory. Missing, duplicate, empty or stale required assets block upload.
`licenseAssets` in `rc1-proof.json` records the SHA-256 digest of each checked entry.

本地复核（Linux，需要已物化两份 LFS 基座和 Git 仓库，`$work`、`$candidate` 均在仓外，后者不存在）：

```sh
set -eu
node --test scripts/source-build/prepare-harness-rc1.test.mjs
git clone --depth 1 --branch dsh-v0.3.0-rc.1 https://github.com/deepseek-ai/deepseek-harness.git "$work/upstream"
for abi in arm64 x86_64; do
  python3 scripts/source-build/android_node_candidate.py "$abi" "$work/$abi.json" --stage "$work/staged-$abi.tar.xz"
done
node scripts/source-build/prepare-harness-rc1.mjs --abi x86_64 --out "$candidate" --upstream "$work/upstream" --assets "$work/npm-x64" --bases "$work"
```

`--assets` 缺席目录时从官方 npm 获取，不接受不完整的既有目录。可选 `--publication-map` 只接受
登记摘要对应的生成器版本缓存。继续装配时按 workflow 将原始 base-dsh.tar.xz 放入候选，必须用
候选检出作为工作目录和 DSH_APK_DIR，不能在普通工作树里执行候选覆盖。

### RC2 ARM64 managed CUA code92 候选

仅在 main 通过专用 workflow 触发，首次添加 `ci/candidates/rc2-arm64-cua-v92.request`（固定内容 `rc2-arm64-managed-code92`）或提供实际完整 main SHA 手动重跑。code92 使用 `managed-rc2` 产品入口而非 code91 的隔离入口；保持旧版本构建路径与历史签名。产物门禁检查两个 profile、实际包入口与 RC2 官方依赖；这不代表真机升级/会话注册和交互已验收，需另测。仅上传候选 APK、证明和 SHA256SUMS，不发布。

Code92 首次构建 [51576492538](https://github.com/kelai141/dsh-mobile-apk/actions/runs/51576492538) 在完整插件单测门禁发现旧四方法断言未涵盖私有只读 `cuaStatus`，未生成 APK。修复并合入以后，独立恢复入口仅接受新增一次 `ci/candidates/rc2-arm64-cua-v92-recovery-51576492538.request`（内容 `rc2-arm64-managed-code92-recovery-51576492538`），要求首次请求已经存在、当前 main 的触发提交只新增这个请求，禁止原请求重放；其余出包验证、历史签名、ABI、安装号不变。

### RC2 ARM64 managed CUA code93 候选

仅在最终 main 首次单独新增 `ci/candidates/rc2-arm64-cua-v93.request`（固定一行 `rc2-arm64-managed-code93`）时触发。前置检查必须在 LFS 之前确认实际 checkout SHA、main 推送、前一提交为第一父提交、无历史请求、无其他文件改动，且仅 Actions 第一次运行（拒绝 rerun）；拒绝其他安装号/后缀/ABI/引擎或混用 code91/92 参数，也不开放手动重放。本次使用 `0.15.0-preview-cua-test93` / code93 / ARM64、RC2 managed 入口及历史 v1/v2/v3 签名；最终 APK 验证真实 Manifest typed bool、两个打包 profile、实际包入口与官方依赖。仅上传 APK、证明、SHA256SUMS；不发 Release。包内证明不等价于 ARM64 真机验收。 若首次工作流在上传前失败或被取消，原请求仍被消耗；不得 rerun、删后重加或挪用 code92 的恢复入口。如确需出包，另经审批新增绑定修复后精确主干的独立一次性恢复请求。

### APK 依赖裁剪

Gradle 的 release 构建通过 R8 移除不可达的依赖代码。使用 `proguard-android.txt` 并关闭混淆，`app/proguard-rules.pro` 保留整个壳包、Shizuku API 和 Binder 接口，避免 WebView 回调、反射、JNI 及独立进程入口被重命名或移除。新增通过字符串查找的库入口时要补齐保留规则，并在非 debuggable APK 上验证。debug 构建不裁剪。两种构建继续使用原有签名配置，最终按每个 APK 核验签名和真实证书。

### 快照裁剪边界

归档前只在构建暂存区操作。`scripts/snapshot-config/slim.json` 的 `treeDelete` 包括 CMake 4.4 离线帮助和两套 Termux 已安装的自测程序。保留 CMake 模块和模板，删完夹具再刷新 `usr/.dsh-shebang-scripts.txt`。

`reviewedPackages` 只覆盖引擎的指定直接依赖。对每个包，`scripts/lib/snapshot-slim.mjs` 按包内正斜线相对路径排序，依次对 UTF-8 路径、一个零字节、文件内容 SHA-256 的原始 32 字节计算整体 SHA-256。嵌套 `node_modules` 独立保留。任一文件变化或出现异常链接都会保留该包，在日志的 `retainedPackages` 中列出。升级时先复核入口、源码导出和运行时读取，再更新版本和摘要。

只有已核验的包会移除 `.d.mts`、`.d.cts`。OpenAI 和 Anthropic SDK 额外移除有对应编译件的 `src/**/*.ts`、`src/**/*.mts`，Zod 额外移除 `src/**/tests/*.test.ts`。保留上游 DSH 的 `./src/*`、CUA 的 Android 实现、SDK 入口、包清单和许可。最终注入时再根据已知路径和文件头同时判定，只排除 macOS、Windows CUA 的原生二进制和调试符号。

`scripts/snapshot_archive.py` 直接在 XZ 流之间复制，普通长 ASCII 文件名可无损拆分时使用标准 USTAR 前缀，其余扩展属性仍交给 PAX。读完输入 XZ 尾部、关闭输出后才以同目录临时文件原子替换目标。注入出错时不得继续消费上一轮产物。回归入口为 `node --test scripts/snapshot-storage.test.mjs scripts/check-snapshot-archive-exit-code.test.mjs`。发布前对最终快照运行 `node scripts/check-snapshot-decode.mjs --require --tar <文件>`。

## 本地构建带原生手机控制的 RC2 测试包

在 Linux 或 WSL 的普通 Git 检出根目录执行。先将本次源码提交到本地分支。准备 Node 24、Python 3.11+、JDK 17、Linux Android SDK（`ANDROID_HOME`、API 36、Build Tools）、`native/phone-control-core/build-config.json` 指定的 NDK、Rust 和两种 Android target，并拉取 `base/*.tar.xz` 的 LFS 实体。

```bash
bash scripts/source-build/build-managed-cua-local.sh --work-dir /tmp/dsh-cua --abi both
```

- `--abi` 也接受 `x86_64`、`arm64`。脚本从当前 HEAD 创建独立的 Linux 浅检出，每个 ABI 单独构建。工作目录放在仓外，路径避免空格与 shell 特殊字符，WSL 推荐使用 ext4。快照阶段在各自检出的 `.deploy-tmp/snapshot-013/<abi>/stage` 中执行，避免与同机其他构建共用解压目录。
- 默认在工作目录下复用 `upstream/` 的只读 Harness 检出、`inputs/` 的双 ABI Node 基座及报告、`npm/` 的包缓存、`loaders/` 的 Bionilux 文件。缺项从固定来源获取，Bionilux 首次获取需要 `gh`。可用 `--upstream`、`--bases`、`--assets`、`--loaders` 指定已有目录。仅当完整发布映射与 RC2 锁中摘要一致时才传 `--publication-map`。脚本复核基座、两种 ABI 各自的 npm 清单及 Bionilux 摘要。
- 专用测试身份为 `0.15.0-preview-cua-local94`、versionCode 94、minSdk 28。脚本显式设置 `DSH_RC2_CUA_LOCAL=true`，在插件编译前用 `stage.mjs --managed --screen virtual-1` 装配 managed-rc2，快照构建时接入工具捕获前的状态刷新，并将 Gradle 的 `phoneControlCua` 设为 true。虚屏初始配置不授予屏幕访问权限，实际使用仍需在手机控制中选择屏幕范围、启用相应通道并遵守会话权限。
- 产物位于本次 `managed-local94.*/out/<abi>/`，含 APK、`SHA256SUMS` 与 `rc1-proof.json`。沿用仓内测试签名和非 debuggable 的 release 构建类型。签名不同的已安装应用无法覆盖安装，验收请用隔离设备。验包会检查 Android 元数据、web/headless 两份配置、编译后的入口和本地依赖、官方运行时及其捕获顺序。设备验收需另行执行。此入口不上传产物，不改变普通构建或 GitHub 专用候选流程。

### Code94 安装后的可用条件

本地与 Actions 生成的托管包共用以下规则。Code91 的隔离测试配置 `virtual-rc2` 仍只面向指定虚拟屏。

1. 初装时打开「设置 → 手机控制」，开启「手机控制开关」，确认「屏幕访问范围」和通道连接。主开关默认关闭，范围默认「仅虚拟屏幕」。开关不会授权系统服务。普通会话无需更换 Agent 预设。
2. Android 11 及以上（API 30+）可开启「无障碍通道」，或在「Shizuku 授权」中连接已授权的 shell 服务（UID 2000）。「仅虚拟屏幕」允许首次发现时准备 `virtual-1`。「仅真实屏幕」只允许 `real`（display 0）。「全部开放」可分别申请两个屏幕，仅枚举时不会创建虚拟屏，明确选择 `virtual-1` 才能触发自动建屏。
3. Android 9 和 10（API 28/29）请选择「仅真实屏幕」并开启无障碍。「全部开放」保留设置，CUA 实际只提供真实屏。「仅虚拟屏幕」或只有 Shizuku 时不加载 CUA。这两个版本不支持 CUA 虚拟屏和截图。
4. 工具加载后仍需逐屏获得会话授权。读取、节点操作与截图以目标屏的实测能力为准。切换范围后重新选屏，关闭主开关或失去最后一个可用通道后，下一步应移除 `cua`。关闭开关保留屏幕范围及系统授权。
5. 覆盖升级时核对原屏幕范围和用户配置。已禁用的插件保持禁用，自定义挂载不自动转换。旧版残缺预设的备份和恢复条件见 [持久化说明](PERSISTENT-DATA.md)。逐项验收见 [托管 CUA 检查表](../../plugins/dsh-android-phone-control/cua-rc2/README.md#on-device-acceptance-checklist)。

## 手动生成双 ABI 原生 CUA 测试包

在主仓 `kelai141/dsh-mobile-apk` 合入后，进入 Actions → 原生 CUA 双 ABI 测试包（Code94）→ Run workflow。选 `main`，将当前主干提交的完整 40 位小写 SHA 填入 `expected_sha`。如主干已更新，核对新提交后重新手动触发。

- `.github/workflows/candidate-rc2-managed-cua94.yml` 仅接受主仓主干的手动请求。拉取 LFS 前核对检出版本、远端主干、工作流提交和输入 SHA。两个 ABI 并行复用上述脚本，使用专用 `DSH_RC2_CUA94` 开关。本地开关在 Actions 中仍被拒绝。Code91、92、93 的请求规则不变。
- 每个任务核验两份 Node 基座、当前 ABI 的锁定 npm 包和 Bionilux 文件，沿用仓内测试证书、安装号 94 和 `-cua-local94` 后缀。工作流仅有仓库读取权限，不推送、不发布 Release。
- 在成功运行的 Artifacts 中，普通 ARM64 手机下载 `dsh-mobile-apk-arm64-cua-v94`，x86_64 设备下载 `dsh-mobile-apk-x86_64-cua-v94`。压缩包保留 14 天。解压后用 `SHA256SUMS` 核对 APK，在 `rc1-proof.json` 检查 `source`、`abi` 和 `dispatch`。安装后在手机控制中选择屏幕范围和通道。产物校验不包含设备验收。
