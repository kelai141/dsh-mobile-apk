# DEPENDENCIES.md — 引用库权威登记

> 依赖以 [APK Gradle 声明](../../app/build.gradle.kts) 和 [引擎 overlay](../../scripts/snapshot-config/engine-overlay.json) 为准。生成区由 `node scripts/check-maintenance-docs.mjs --write` 更新，`node scripts/check-maintenance-docs.mjs` 检查；源码声明不证明产物版本、ABI、hash 或测试通过。

## 1. 工具链与构建声明

| 项 | 源码值 / 约束 |
|---|---|
| 工具链 | 声明见下方生成区；发布与开发使用项目 wrapper，不用系统 Gradle 替代。 |
| Android API / 应用版本 / 依赖声明 | 见下方 Gradle 生成区；任何新增 API 保持 minSdk 守卫。 |
| Termux基线 | 见下方生成区的 BuildConfig.TERMUX_VERSION 源声明。 |
| 签名 | repoDebug固定keystore，来源链与正常链使用同一证书；终包签名指纹由真实构建后补，不虚构。 |
| lint | checkReleaseBuilds=false / abortOnError=false，不等于功能或安全门禁通过。 |

## 2. Gradle依赖

<!-- generated:gradle-declarations:start -->
当前源码声明：versionName `0.15.0-preview` / versionCode `85`；suffix 来自 Gradle 属性。此处不证明 APK 产物或验收状态。

| 配置 | 声明 |
|---|---|
| AGP | 8.8.2 |
| Kotlin | 2.0.21 |
| Gradle wrapper | 8.11.1 |
| Java target | 17 |
| Termux | 0.118.3 |
| compileSdk | 36 |
| targetSdk | 34 |
| minSdk | 26 |

| Gradle 范围 | 依赖声明 |
|---|---|
| implementation | `dev.rikka.shizuku:api:13.1.5` |
| implementation | `dev.rikka.shizuku:provider:13.1.5` |
| implementation | `androidx.activity:activity-ktx:1.10.1` |
| implementation | `androidx.webkit:webkit:1.12.1` |
| implementation | `androidx.core:core-ktx:1.15.0` |
| implementation | `androidx.dynamicanimation:dynamicanimation:1.1.0` |
| implementation | `org.apache.commons:commons-compress:1.28.0` |
| implementation | `org.tukaani:xz:1.10` |
| testImplementation | `junit:junit:4.13.2` |
| androidTestImplementation | `androidx.test.ext:junit:1.2.1` |
| androidTestImplementation | `androidx.test:runner:1.6.2` |
| testImplementation | `org.json:json:20240303` |
| exclude | `**/node_modules/**` |
<!-- generated:gradle-declarations:end -->

| 依赖 | 当前用途 / 升级联动 |
|---|---|
| dev.rikka.shizuku:api/provider | 强类型UserService/API与bootstrap；ShizukuTransport/ShizukuUserService/VdisplayController。源码POM登记口径为MIT，不沿用旧文的Apache-2.0误记；aar notices仍须按实际分发核实。 |
| androidx.activity:activity-ktx | ComponentActivity、ActivityResult；同文件legacy ConfigTransfer未挂载，但DirectoryPickerController的SAF注册仍被MainActivity使用。 |
| androidx.webkit:webkit | BrowserHost document-start/UA-CH；0.14.3 BrowserHostProfile需要MULTI_PROFILE、set/getProfile、profile cookie/webStorage/geolocation/serviceWorker API。必须运行时feature gate并在load/settings前验证nonDefault，不能fallback Default。 |
| androidx.core:core-ktx | FileProvider、NotificationCompat、insets与WindowCompat等。 |
| androidx.dynamicanimation:dynamicanimation | 声明保留；贴边spring已退役，不能当现行悬浮球行为。 |
| org.apache.commons:commons-compress | 快照tar/xz流式解压、symlink/权限/xattr路径；noCompress xz保留原字节流。 |
| org.tukaani:xz | commons-compress的XZ算法后端。 |
| junit:junit | JVM策略/core/源码接线及process/capture settlement fixtures。 |
| org.json:json | JVM真实JSONObject/JSONArray，Android平台运行用系统实现。 |
| androidx.test.ext:junit / runner | VirtualDisplay instrumentation探针，不进产品工具面。 |

新core/lease/issue政策类未添加Gradle生产依赖；同文件ShizukuCaptureIo与EpochResourceOwner也复用java/Android基础能力。Profile.dispose只停自己的worker并flush自己的cookie；limited clear不承诺清空IndexedDB/CacheStorage/worker registration，不能调用全局singleton实现隔离。

## 3. 平台内置与探活

org.json、ProcessBuilder、HttpURLConnection、java.nio.file、java.util.concurrent是平台/标准库；Root维护使用android.system.Os的held-FD/no-follow操作，不引重复JNI依赖。ProcIo独立cleanup workers不阻塞waiter，返回不可变partial；耐久lease用Context私有SharedPreferences commit与boot-id/BOOT_COUNT，未知epoch拒绝。手写MuxClient WebSocket握手/帧协议依赖Socket、SHA-1、Base64，不因浏览器迁移另引网络库。

ShizukuSupport/ShizukuProbe仍反射探活，授权只能由用户在Shizuku中授予；原生应用su授权与AI root consent是独立门。多用户采用完整UID。UserService协议v4与应用版本绑定，升级/存活服务需要确认configuration，旧服务不能冒充已配置。

## 4. 引擎、npm与许可的第二依赖面

当前源码适配目标为官方 dsh-v0.2.2-rc.3 / commit 38a6a5c965aa99ab525161efb7cc5cf1fe62fced（预发布，不称stable；上一代 rc.1 为 `66491b05`）。overlay root/第一方包 0.2.2-rc.3、pi-ai1.3.0（上游 pnpm-lock 精确值，配套 pi-telemetry1.3.0、typebox1.3.27 保留）、Cordis4.1.0（loader/include1.1.0、timer1.2.0、group1.1.0）、schemastery3.19.0、node-addon-require-builtin0.1.9、js-yaml4.3.2 是源码输入；官方 Lexical 0.49.0 家族**已随本版退役**（新树 0 个包声明 lexical，编辑器并入宿主 bundle）；APK内实际版本待终包核实。自包含来源链和协调仓共同管理快照npm/Termux闭包，不是“APK仓不管理”。旧Cordis回退源码逻辑不能继续套在新目标上。

raw npm overlay不会自动保留官方pnpm patch。六provider pi-upstream-streaming-020需固定官方patch SHA并精确上下文（本代文件 = `scripts/patches/upstream/pi-ai-1.1.0.patch`，sha256 66eaf960054f10441b93ac3857114e96c1901f6d183713e2f21437b007111644）；Android PTC A1需host/child双目标和副本同步。具体补丁、目标与构建钩子状态见 [运行时补丁台账](RUNTIME-PATCHES.md)。

官方浏览器UI仅私有MIT复用BrowserBody/Title/controller契约，保留SOURCE清单/LICENSE，不导入官方feature插件运行时公开API或Electron/Iframe实现；Sidebar指南与tab框架通过注册消费。组件源码/manifest的目标依赖不等于lib已重建或镜像已完成。GPL/第三方notice按快照dpkg与aar/npm各自范围核实，dpkg门禁不覆盖aar；合规状态必须核对当前候选的最终 license artifact。

### Android 响应式插件与两版宿主

- 上游 `ui-responsive` 在 Harness 0.3 提供 `uiResponsive` 服务。Android 层用 `android-ui-responsive` 挂载。快照刷新时，`FactoryProfilePatch.merge` 仅迁移包名匹配 `@dsh-android/dsh-client-ui-responsive` 的旧行。保留上游、其他插件和用户配置；若新旧挂载并存，旧行还带独立设置，拒绝覆盖，先核对两份设置。旧行消失还需通过 `SnapshotTransaction` 的写前校验。
- 扩展支持范围前，分别用目标宿主的真实类型与 Web 服务验证导出、槽位、共享模块和服务注入。右栏会话由 `uiWorkspace.openWorkspace` 同步接管草稿，取消或失败不能挪走草稿；浏览器只能从带 `url` 的标签参数中读取地址。核对新装和迁移后 Android 挂载各一次、聊天输入、反馈及手机/平板的模型菜单位置。
- 仅将已验证版本的并集写入对应 `peerDependencies` 和锁文件根节点。若偏离生产基线，在 `scripts/contract-pin-gaps.json` 按仓库、字段、包名及完整范围逐条登记并注明理由。不要改开发依赖来伪造兼容，不要关闭版本检查。运行 `node scripts/check-contract.mjs --require`、`--self-test` 和 `--runtime 0.3.0-rc.1` 分别核对基线、反例和候选；单项通过不等于整包可升级。

## 5. 升级回归与证据

版本变更需同步来源pin、lock根声明、同源补丁/资产、夹具和许可来源。运行时资产从目标版本原始产物完整重建，不叠旧资产；逐字节一致与全部补丁marker/精确verifier都要成立。三条资产的当前实测状态（两条与 0.2.1-rc.2 夹具逐字节一致、一条待新快照重出）见 [运行时补丁台账](RUNTIME-PATCHES.md) §7.7。webKit升级重点验证profile首次赋值、worker/cookie/storage隔离、不支持provider失败、UA-CH与Activity重建holder；Shizuku重点验证旧AIDL服务、工作资料UID、chunk撤consent与耐久UNKNOWN。快照/SAF/Files/通知/控制台/引擎流式任务按 [外部测试需求](<docs/0.14.3-TEST-REQUIREMENTS.md>) 执行。

当前候选的自检、构建与三层验收状态见对应版本的阶段交接记录；本文件只登记依赖与升级联动，不独立宣称发布批准。0.14.3 外部测试需求属于历史版本证据，不能代替当前候选验收。

### Linux asset XZ decoder

The Android installer statically links liblzma 5.8.4 through the locked liblzma and liblzma-sys 0.4.9 crates. The runtime library is built for arm64-v8a and x86_64 with the same pinned NDK, Rust toolchain and 16 KiB ELF checks as the Android control library. The decoder runs in one thread and uses a 64 MiB native memory limit. Its license texts ship in the APK under licenses/Linux-asset-codec.txt.

## 候选引擎的市场与订阅插件复核

生产声明仍按 `scripts/contract.json`，不放宽 peer 范围。仅在已生成 0.3.0-rc.1 合同和市场元数据差异的独立候选目录中，由生成器调用 `scripts/source-build/prepare-vendor-peers.mjs` 的 `prepareVendorPeers(candidateRoot)`。它只对市场 0.1.7 和订阅 0.9.12 改写精确 peer，不替换插件实现、移除移动端补丁或改变 undici 范围。市场 npm 原包和差异仍须过 `prepare-marketplace-metadata.mjs --check`。

从生产树复核两个实际宿主（Node 24，两个空安装目录，不使用账号）：

```sh
base=$(mktemp -d); candidate=$(mktemp -d)
npm install --prefix "$base" --ignore-scripts @deepseek-ai/dsh@0.2.2-rc.3
npm install --prefix "$candidate" --ignore-scripts @deepseek-ai/dsh@0.3.0-rc.1
DSH_VENDOR_BASE="$base" DSH_VENDOR_CANDIDATE="$candidate" node --test scripts/source-build/prepare-vendor-peers.test.mjs
```

两项真实宿主测试缺安装目录时会跳过。检查范围是启动兼容判定、插件挂载、命令、工具、路由和 provider 注册及卸载；HTTP 入口只记录注册，不代表已验证联网安装、OAuth 登录或 Android 界面。
