# APK 发布流程

从本仓根目录操作。Android 工程、内置插件、快照配置、补丁和发布工作流都在这里；不需要再检出旧协调仓或三个历史插件仓。上游引擎仍按 `scripts/contract.json` 固定，Bionilux 的独立发布与摘要校验保留。

1. 核对 `app/build.gradle.kts` 的 versionName 与 versionCode，按[构建指南](../docs/AGENTS/build-and-env.md)准备依赖和两种 ABI 的 LFS 基座。测试包用 `pwsh -File scripts/build-apk-013.ps1 -Fast`，不要当成发布产物。
2. 从干净提交运行 `node scripts/check-release-gates.mjs --require`。这里只检查接线，不表示 APK 已打包。完整快照验证使用 `node scripts/check-release-gates.mjs --run --require --snapshot-dir snapshot`，目录下须有 `snapshot-arm64.tar.xz` 和 `snapshot-x86_64.tar.xz`。
3. 正式发布使用本仓 [release 工作流](../.github/workflows/release.yml)。输入与 Gradle 一致的版本号（不带 v）、发布说明、已经验收且正式发布的 Bionilux 标签（带 v）和对应 linux-release.json 的 SHA-256。缺资产、摘要不符或任一 ABI 验证失败都应停止。
4. 核对签名作业的双 ABI APK、内嵌快照和交付清单与所选提交一致，并检查安装、带数据升级、终端启动和关键设备回归。工作流只创建草稿，人工复核后再决定发布。

本地 `scripts/build-release.ps1` 是组装脚本，不是上传入口。它从本仓 `snapshot/` 读取输入，向 `release/v<版本>/` 输出，不替代受保护的签名作业。仅验证时用 `-GatesOnly`。独立的 diff viewer 不打入新快照；不改变已有用户安装。

## 0.15.0-preview-2 专用链

- 仅出候选：在 main 派发 build-apk.yml，选 both、后缀 -2、安装号 90、harness_rc2=true，其他开关关闭，虚拟屏留空。两份 preview-2-input-* 仅为签名前材料，不能直接分发。原有 -test2/87 保持不变。
- 正式链：从已审核提交的 v0.15.0-preview-2 tag 派发 release.yml，版本不带 v，正文使用核准的 notes.md。Bionilux 输入取 scripts/source-build/harness-rc1.json 的 bionilux（RC2 继承），两项 loader 摘要按 aarch64、x86_64 顺序空格分隔。每个 ABI 独立生成 RC2 合同和 Node 基座，维持现用手机控制；双包 Android 9+，版本为 Gradle 基值加后缀并覆盖安装号。pre-sign-*.json 记录签名前摘要，正式 APK 摘要以签名后的 MANIFEST.txt 为准。
- 发布前置：配置 apk-release-signing 并另行完成换证验证。历史公开密钥不能继续作为发布密钥。评估 v3 lineage 时按实际最低 API 28 核验轮换，另保留现有签名检查；用已公开版本在 API 28、32、33+ 及代表性 ROM 上带数据无卸载升级，核对签名历史、设置、工作区、会话、附件和 Linux 数据。无证据不转正，不能降级使用历史签名。
