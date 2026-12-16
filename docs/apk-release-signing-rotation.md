# DeepCode APK 正式签名轮换

上一版公开 APK（`v0.15.0-preview`）的证书与仓库构建用证书相同。其私钥已经公开，不能再用来签正式 APK。现有指纹文件只标识旧 APK 和构建输入，不替换为新指纹。

`0.15.0-preview-2` 的发布签名采用 Android 9+ 的 [APK v3 签名轮换](https://developer.android.com/tools/apksigner#sign-rotate)。旧证书只出现在迁移证明里，保留覆盖安装所需的 installed-data 权限，不保留回滚、共享 UID、签名权限或鉴权能力。两个 ABI 的有效签名都是同一把新密钥；没有旧证书签名的 v1/v2 备用路径。Android 8 不在本轮包的支持范围内。

## 仓库所有者：一次性配置

1. 在自己的电脑上、**仓库目录之外**运行：
   `keytool -genkeypair -keystore deepcode-release.p12 -storetype PKCS12 -alias deepcode-release -keyalg RSA -keysize 3072 -validity 10000`。
   按提示设密码。离线备份密钥库及密码，别把私钥、Base64 或密码发到聊天里、日志里或提交进 Git。
2. GitHub 仓库 Settings → Environments → 新建 `apk-release-signing`。限制允许部署的 ref 为经过核对的发布 tag，不把签名密钥配置成普通仓库 Secrets。操作前核对待发布 tag 与已审查的发布提交一致。
3. 在此环境下添加 Secrets：`APK_RELEASE_KEYSTORE_BASE64`（密钥库文件原始字节的 Base64）、`APK_RELEASE_STORE_PASSWORD`、`APK_RELEASE_KEY_ALIAS`（本例为 deepcode-release）、`APK_RELEASE_KEY_PASSWORD`（按上述 PKCS12 命令生成时与库密码相同）。添加环境 Variable `APK_RELEASE_CERT_SHA256`：从 `keytool -list -v -keystore deepcode-release.p12 -alias deepcode-release` 读取证书 SHA-256，去掉冒号，转成小写。
4. 如用 Windows PowerShell 并且 `gh` 已登录仓库所有者账号，可直接把 Base64 交给 GitHub CLI，不输出到屏幕：
   `[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path './deepcode-release.p12').Path)) | gh secret set APK_RELEASE_KEYSTORE_BASE64 --repo kelai141/dsh-mobile-apk --env apk-release-signing`。
   其余值在 GitHub 环境设置中填写。

## 发布验收

- 可先用 `bash scripts/test-release-apk-rotation.sh /path/to/build-tools/36.0.0 /path/to/platforms/android-36/android.jar` 验证真实签包工具和临时测试证书。不需要正式密钥。此测试不证明设备升级成功。
- 草稿签名产物出来后，在隔离设备或可回滚的测试环境分别覆盖安装：Android 9（API 28）、12L（32）、13+（33+），再加一台目标国产 ROM；ARM64 和 x86_64 各验对应包。先从上一版公开包创建测试会话和设置，再用新包升级，不卸载不清数据；核对版本、会话、设置和应用内更新入口。另验新装。任何覆盖安装失败都阻止公开发布，不提示用户卸载。
- 后续版本继续使用同一把正式密钥，并沿用同一轮换历史供隔版升级。当前脚本只对这次 API 28 的发布开启轮换；后续发布需显式把该路径纳入各自验收，不能让仍依赖旧证书的用户直接走无迁移证明的发布包。
