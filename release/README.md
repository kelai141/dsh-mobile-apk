# APK 发布流程

本树的公开预览版本为 **0.15.0-preview-3**，安装号 **95**。完整版本名和安装号取自 [app/build.gradle.kts](../app/build.gradle.kts)，发布时后缀为空。专用测试包 `0.15.0-preview-cua-local95` 共用安装号 95。按完整版本名、工作流、签名和来源提交区分两个包。保留此前的公开标签、签名和附件，禁止把新构建写入历史发布。

引擎只使用 [harness-040rc1.json](../scripts/source-build/harness-040rc1.json) 锁定的 DSH 0.4.0-rc.1，提交为 `a27af8b2726eccfcbdbffc1c79b5100248bb81bc`。两种 ABI 使用 Android Node 24.24.0 和 Bionilux v0.10.13。壳版本、引擎版本和 Android 安装号分别核对。

## 准备和验证

1. 从干净的审核提交按[构建指南](../docs/AGENTS/build-and-env.md)准备依赖及两种 ABI 的 LFS 基座，运行 `node scripts/source-build/check-build-pin.mjs` 和 `node scripts/check-release-gates.mjs --require`。后者只检查门禁接线。完整快照检查运行 `node scripts/check-release-gates.mjs --run --require --snapshot-dir snapshot`，目录中需要 `snapshot-arm64.tar.xz` 和 `snapshot-x86_64.tar.xz`。
2. 构建器校验 Bionilux 正式发布的 `BUILD_INFO.json`、`SHA256SUMS`、`linux-release.json` 和两个 loader。离线时将 `DSH_NATIVE_LINUX_LOADER_DIR` 指向这五个原始文件所在的目录。未指定时通过 `gh` 获取锁定发布。只把当前 ABI 的 loader 和独立的 `linux-release.json` 打入 APK。
3. 运行 `node scripts/source-build/shell-identity.mjs` 核对公开身份。下列命令按工作流字段顺序打印 Bionilux 标签、清单摘要和两个 loader 摘要。提交派发前，逐项与已验收的发布材料比对。

```sh
node -e "const b=require('./scripts/source-build/harness-040rc1.json').bionilux; console.log(b.tag); console.log(b.sha256['linux-release.json']); console.log(b.sha256['bionilux-loader-aarch64.so'], b.sha256['bionilux-loader-x86_64.so'])"
```

## 正式预览链

发布前运行 `bash scripts/source-build/check-release-adoption.sh`。工作流的 `identity` 作业使用迁移前主干的原始契约和样本计划，核对两个官方上游提交。要求在 `docs/adapt/harness-evidence/<上游提交>/arm64/` 和 `x86_64/` 分别提供对应主 ABI 模拟器的 `baseline.json` 与 `candidate.json`，每侧实测 11 个插件、49 个用例。任一侧缺失、回归或结论不明都会阻断发布。Code 95 集成阶段使用的双 ABI 构建记录不能代替 ARM64 实测，真机补验另行记录。

从本仓已审核提交的 `v0.15.0-preview-3` 标签派发 [release.yml](../.github/workflows/release.yml)。版本填 `0.15.0-preview-3`，附上述三项 Bionilux 输入。两条归集路径均原样保留非空的 Markdown 说明。说明留空或仅有空白时，草稿附带当前版本的待填写模板，公开前补齐并审核内容。工作流校验远端标签、工作流及实际提交，再调用 [build-apk.yml](../.github/workflows/build-apk.yml) 的双 ABI 入口。后缀与安装号覆盖均留空。禁止启用 CUA 实验选项、源码审计或 Node 候选开关。

两个 ABI 都在隔离目录中装配与 Code 95 测试包相同的托管 CUA。精确预览标签决定是否编入，外部实验参数保持为空。首次安装时手机控制默认关闭。用户需要自行开启、选择屏幕范围并授权对应通道。默认目标为 `virtual-1`，不启用计时跟踪。

两份 `preview-3-input-*` 仅为签名前材料。每个 ABI 均复核 APK 中的运行时、硬清单、原生库和快照摘要，同时核对应用级 CUA 标记、托管插件编译文件、web 与 headless 配置和工具捕获前的状态刷新。受保护的 `apk-release-signing` 作业负责签名，按[签名说明](../docs/AGENTS/release-signing.md)核对证书。`pre-sign-*.json` 记录签名前摘要，正式 APK 摘要以签名后的 `MANIFEST.txt` 为准。工作流只创建草稿。公开前复核双 ABI 交付物，并完成安装、从上一公开版本带数据升级、冷启动和关键设备回归。

本地 `scripts/build-release.ps1` 读取 `snapshot/`，输出到 `release/v<版本>/`。使用 `-GatesOnly` 只运行门禁。本地组装不上传文件，也不能代替受保护的签名作业。

## 隔离验证

- 标准验证入口在 main 上派发 `build-apk.yml`，选 `harness_040rc1=true`、`-test2` 和安装号 87。标准 AVD 只接受对应的 x86_64 产物。托管 CUA 专用测试包的固定身份为 `0.15.0-preview-cua-local95` 和 95。两者均不追加公开预览序号。
- 两条 debug 工作流默认从当前提交生成快照。显式选择 release 时，版本和快照绑定同一标签，旧引擎或旧 Node 会被拒绝。调试安装号默认高于本树公开号与已核实的发布号，当前为 97。这类包只作为 Actions 产物供测试，安装后不能指望用较低安装号直接覆盖。
- `pwsh -File scripts/build-apk-013.ps1 -Fast` 生成单 ABI 测试包。固定测试身份、调试产物和实验分支结果都不能充当发布证据。
