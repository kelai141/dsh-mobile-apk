# 0.3.0-rc.1 测试包的云端冷启动检查

入口是手动工作流 [RC1 candidate AVD smoke](../../.github/workflows/candidate-avd.yml)。它只装现成的 APK，不重编壳、不发布、不接实体设备。验证的是 x86_64 模拟器，不是 arm64 真机或用户账号。

1. 同一 main 提交上先成功运行 `build-apk.yml`，取 `dsh-mobile-apk-x86_64-preview-test2` 的运行 ID、产物 ID 和其中 APK 文件的 SHA-256。工作流输入依次是 `build_id`、`artifact_id`、`apk_sha256`。不同提交、其他来源、仅有 Node 候选、缺少 `rc1-proof.json` 或摘要、签名、内嵌运行时不符都会失败。若 main 已前进，须按新提交重新构建。
2. 默认 `image=modern` 使用官方 Android 35 AOSP x86_64（WebView 110 及以上）。另开一次同产物的 `webview83` 验证 Android 30 AOSP x86_64 r11，运行时须实际加载 `com.android.webview 83.0.4103.120`。SDK、KVM、镜像或提供方不可用时不降级，不把未跑算通过。
3. 临时 AVD 首次启动未经修改的 87 / 0.15.0-preview-test2，检查应用 UID 的 DSH 引擎、主 WebView、可见工作台及启动日志。强停后才安装同签名测试伴侣，仅读取上一轮自有引擎启动证据，在全新隔离目录内写合成密钥、仅本地模型地址和工作区。仅在仪器进程里打开 WebView 调试；不修改生产 APK 的调试标志。
4. 第二次启动核对九个 Android 插件与上游响应式服务实际为 active；从当前 WebView 通过引擎 API 登记测试工作区，真实 ADB 点按、输入随机标记、发送。仅模型输出由本地 Messages 服务生成。要求当前聊天正文和输入框同屏、同一会话可列出，并从 `session/events` 回读按序的用户消息、助手回复和完成事件。标题、草稿、仅 HTTP 成功不算通过。

查看 `rc1-x86_64-avd-*` 的截图、版本、摘要、冷启动 WebView 提供方和首条解析/加载错误摘要。仅完整成功时有 `acceptance.json`；失败时可能只有部分证据。不会上传 APK、测试伴侣、模型请求、原始引擎日志或登录 URL。两个镜像的结果分开看，不替代 arm64、全量设备矩阵或正式发版验收。

### RC2 Android directory picker

The RC2 native picker registers the directory.browser.native factory. The Android host keeps directory-picker-auto disabled to avoid registering a second backend. During RC2 staging, prepare-harness-rc1.mjs wires the responsive client to forward the conversation, sidebar and workspace picker outlets to that native factory while directoryPicker/pick access is available. Older profiles use their original native UI registration. Verify a fresh launch and a ready session separately. Cancel the system picker, retry and confirm the selected path in the workspace.
