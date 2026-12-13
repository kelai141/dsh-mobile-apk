# APK 发布流程

从本仓根目录操作。Android 工程、内置插件、快照配置、补丁和发布工作流都在这里；不需要再检出旧协调仓或三个历史插件仓。上游引擎仍按 `scripts/contract.json` 固定，Bionilux 的独立发布与摘要校验保留。

1. 核对 `app/build.gradle.kts` 的 versionName 与 versionCode，按[构建指南](../docs/AGENTS/build-and-env.md)准备依赖和两种 ABI 的 LFS 基座。测试包用 `pwsh -File scripts/build-apk-013.ps1 -Fast`，不要当成发布产物。
2. 从干净提交运行 `node scripts/check-release-gates.mjs --require`。这里只检查接线，不表示 APK 已打包。完整快照验证使用 `node scripts/check-release-gates.mjs --run --require --snapshot-dir snapshot`，目录下须有 `snapshot-arm64.tar.xz` 和 `snapshot-x86_64.tar.xz`。
3. 正式发布使用本仓 [release 工作流](../.github/workflows/release.yml)。输入与 Gradle 一致的版本号（不带 v）、发布说明、已经验收且正式发布的 Bionilux 标签（带 v）和对应 linux-release.json 的 SHA-256。缺资产、摘要不符或任一 ABI 验证失败都应停止。
4. 核对签名作业的双 ABI APK、内嵌快照和交付清单与所选提交一致，并检查安装、带数据升级、终端启动和关键设备回归。工作流只创建草稿，人工复核后再决定发布。

本地 `scripts/build-release.ps1` 是组装脚本，不是上传入口。它从本仓 `snapshot/` 读取输入，向 `release/v<版本>/` 输出，不替代受保护的签名作业。仅验证时用 `-GatesOnly`。独立的 diff viewer 不打入新快照；不改变已有用户安装。
