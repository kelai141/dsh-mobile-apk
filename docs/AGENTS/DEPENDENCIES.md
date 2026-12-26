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
| minSdk | 28 |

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

当前引擎为官方 `dsh-v0.3.0-rc.2`，提交 `3c8592f5417a5cb74e52832ac656260f3a3b58ee`。默认快照使用 Node 24.24.0、Cordis 4.2.0、Schemastery 3.20.0、Pi AI 与 Telemetry 1.9.0。插件按原开发锁编译。运行时按 [合同](../../scripts/contract.json) 和 [装配清单](../../scripts/snapshot-config/engine-overlay.json) 核对，两个 ABI 分别选择 Koffi 3.2.1 的同架构绑定。Android 8.0 和 8.1 缺少该绑定要求的 `getentropy@LIBC_P`。

npm 归档没有自动应用上游 pnpm 补丁。构建使用 `scripts/patches/upstream/pi-ai-1.9.0.patch`，SHA-256 为 `ea28b0076c337ea67a1d01770a0b0721856143f595eb6ce3db9ea5699bb899da`。Android PTC 仍需同步 host、child 和副本。详见[运行时补丁台账](RUNTIME-PATCHES.md)。

官方浏览器UI仅私有MIT复用BrowserBody/Title/controller契约，保留SOURCE清单/LICENSE，不导入官方feature插件运行时公开API或Electron/Iframe实现；Sidebar指南与tab框架通过注册消费。组件源码/manifest的目标依赖不等于lib已重建或镜像已完成。GPL/第三方notice按快照dpkg与aar/npm各自范围核实，dpkg门禁不覆盖aar；合规状态必须核对当前候选的最终 license artifact。

### Android 响应式插件与两版宿主

- 上游 `ui-responsive` 在 Harness 0.3 提供 `uiResponsive` 服务。Android 层用 `android-ui-responsive` 挂载。快照刷新时，`FactoryProfilePatch.merge` 仅迁移包名匹配 `@dsh-android/dsh-client-ui-responsive` 的旧行。保留上游、其他插件和用户配置；若新旧挂载并存，旧行还带独立设置，拒绝覆盖，先核对两份设置。旧行消失还需通过 `SnapshotTransaction` 的写前校验。
- 扩展支持范围前，分别用目标宿主的真实类型与 Web 服务验证导出、槽位、共享模块和服务注入。右栏会话由 `uiWorkspace.openWorkspace` 同步接管草稿，取消或失败不能挪走草稿；浏览器只能从带 `url` 的标签参数中读取地址。核对新装和迁移后 Android 挂载各一次、聊天输入、反馈及手机/平板的模型菜单位置。
- 仅将已验证版本的并集写入对应 `peerDependencies` 和锁文件根节点。若偏离生产基线，在 `scripts/contract-pin-gaps.json` 按仓库、字段、包名及完整范围逐条登记并注明理由。不要改开发依赖来伪造兼容，不要关闭版本检查。运行 `node scripts/check-contract.mjs --require`、`--self-test` 和 `--runtime 0.3.0-rc.1` 分别核对基线、反例和候选；单项通过不等于整包可升级。

## 5. 升级回归与证据

版本变更需同步来源pin、lock根声明、同源补丁/资产、夹具和许可来源。运行时资产从目标版本原始产物完整重建，不叠旧资产；逐字节一致与全部补丁marker/精确verifier都要成立。三条资产的基准字节数和摘要见[运行时补丁台账](RUNTIME-PATCHES.md) 第 2 节。webKit升级重点验证profile首次赋值、worker/cookie/storage隔离、不支持provider失败、UA-CH与Activity重建holder；Shizuku重点验证旧AIDL服务、工作资料UID、chunk撤consent与耐久UNKNOWN。快照/SAF/Files/通知/控制台/引擎流式任务按 [外部测试需求](<docs/0.14.3-TEST-REQUIREMENTS.md>) 执行。

当前候选的自检、构建与三层验收状态见对应版本的阶段交接记录；本文件只登记依赖与升级联动，不独立宣称发布批准。0.14.3 外部测试需求属于历史版本证据，不能代替当前候选验收。

### Linux asset XZ decoder

The Android installer statically links liblzma 5.8.4 through the locked liblzma and liblzma-sys 0.4.9 crates. The runtime library is built for arm64-v8a and x86_64 with the same pinned NDK, Rust toolchain and 16 KiB ELF checks as the Android control library. The decoder runs in one thread and uses a 64 MiB native memory limit. Its license texts ship in the APK under licenses/Linux-asset-codec.txt.

## 候选引擎的市场与订阅插件复核

市场 0.1.7 与订阅 0.9.12 的精确 peer 跟随 RC2，原包与许可沿用既有来源。独立检出的 `prepareVendorPeers` 只在选择其他已登记版本时改写这两份清单。重复运行须保持内容不变，遇到未知来源或混合版本则拒绝。仍须运行 `prepare-marketplace-metadata.mjs --check` 和来源核对。

在生产树使用符合引擎要求的 Node 版本和三个隔离安装目录复核宿主，不使用账号。默认 RC2 直接读取已提交的 peer，只有转换到 RC1 和 RC4 时才核对转换前的声明是否被拒绝。宿主对框架使用补丁范围，独立安装要显式指定对应的 Cordis 和 Schemastery，避免 npm 自动选用更新补丁而偏离快照。

```sh
base=$(mktemp -d)
candidate=$(mktemp -d)
rc4=$(mktemp -d)
npm install --prefix "$base" --ignore-scripts --save-exact @deepseek-ai/dsh@0.3.0-rc.2 @deepseek-ai/cordis@4.2.0 @deepseek-ai/schemastery@3.20.0
npm install --prefix "$candidate" --ignore-scripts --save-exact @deepseek-ai/dsh@0.3.0-rc.1 @deepseek-ai/cordis@4.2.0 @deepseek-ai/schemastery@3.20.0
npm install --prefix "$rc4" --ignore-scripts --save-exact @deepseek-ai/dsh@0.3.0-rc.4 @deepseek-ai/cordis@4.2.1 @deepseek-ai/schemastery@3.20.1
DSH_VENDOR_BASE="$base" DSH_VENDOR_CANDIDATE="$candidate" DSH_VENDOR_RC4="$rc4" \
  node --test scripts/source-build/prepare-vendor-peers.test.mjs
```

每个真实宿主测试在缺少对应安装目录时单独跳过。检查范围是启动兼容判定、插件挂载、命令、工具、路由和 provider 注册及卸载；HTTP 入口只记录注册，不代表已验证联网安装、OAuth 登录或 Android 界面。
