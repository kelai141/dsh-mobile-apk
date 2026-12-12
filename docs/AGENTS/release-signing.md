# APK 发布签名与换证迁移

正式发布工作流从已经存在的版本 tag 构建。构建、签名和草稿上传分别解析远端 tag，要求解引用后的提交与 `GITHUB_SHA` 一致。`provenance/apk-source.json` 记录实际检出的提交。维护者提升草稿前再次核对 tag、提交、清单和两件 APK 的证书摘要。

管理员配置受保护的 `apk-release-signing` Environment，限制可执行的受保护 tag 和审核人员，并将签名材料仅放在此 Environment。签名作业需要以下项目。

| 项目 | 用途 |
| --- | --- |
| Secret `APK_RELEASE_KEYSTORE_BASE64` | 新发布 keystore 的 Base64 数据 |
| Secret `APK_RELEASE_STORE_PASSWORD` | keystore 口令 |
| Secret `APK_RELEASE_KEY_ALIAS` | 签名别名 |
| Secret `APK_RELEASE_KEY_PASSWORD` | 私钥口令 |
| Variable `APK_RELEASE_CERT_SHA256` | 通过独立渠道核实的新证书 SHA-256，小写十六进制 |

签名作业复核两种 ABI 的 v1、v2、v3 及证书摘要，再写出最终 APK 的 `MANIFEST.txt`。缺少配置、证书和信任锚不符、或信任锚等于历史证书均会中止。构建输入的历史测试签名只用于构建链校验。待发布产物使用受保护作业生成的签名。

历史证书的签名材料已公开。管理员应明确选择迁移策略并验证后再开正式发布。测试用证书 lineage 可以验证 Android 的覆盖机制，官方工作流当前只为新证书签名，独立的新证书会被旧安装拒绝。卸载之前应先完成并核验数据导出。现有设置导出只覆盖当前配置，工作区、会话、附件、私有凭据与 Linux guest 数据需要各自可验证的迁移路径。数据迁移范围见 [持久数据与恢复来源](PERSISTENT-DATA.md)。旧安装的数据尚无完整恢复证明时，保留旧安装。
