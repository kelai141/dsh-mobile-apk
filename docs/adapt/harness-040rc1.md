# Harness 0.4.0-rc.1 迁移核对表

本轮从 `dsh-v0.3.0-rc.2`（`3c8592f5417a5cb74e52832ac656260f3a3b58ee`）升级到 [dsh-v0.4.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1)。Android 版本名、安装号和引擎版本分别核验。历史版本仅用于版本比较、升级输入、回归样本或拒绝旧包的反例。

## 可构建输入

| 输入 | 目标 |
| --- | --- |
| 引擎 | `@deepseek-ai/dsh@0.4.0-rc.1`，提交 `a27af8b2726eccfcbdbffc1c79b5100248bb81bc` |
| 上游锁 | pnpm 11.28.5，`pnpm-lock.yaml` 的 SHA-256 为 `88b40220178458517c960c51cecaa731983d906430e1f2ea82c61036cf7425e0` |
| Android Node | 24.24.0，模块 ABI 137。两个基座逐个按 [snapshot-runtime.json](../../scripts/snapshot-config/snapshot-runtime.json) 核对 |
| 框架 | Cordis 4.3.0、Schemastery 3.21.0、Pi AI 1.11.0、Koffi 3.2.1、Sharp 0.35.5 |
| 装配 | [渠道锁](../../scripts/source-build/harness-040rc1.json)、[契约](../../scripts/contract.json)和 [overlay](../../scripts/snapshot-config/engine-overlay.json) 联合校验。包括 236 个组合条目、140 个槽位、两个 ABI 的依赖与平台绑定、npm 发布清单、上游补丁和市场插件声明 |

上游目录为只读输入。构建渠道、版本开关及成包核验见[构建指南](../AGENTS/build-and-env.md)。旧工作流保留的 CUA 配置名只标识已有安装模式。改变测试后缀、复用缓存或显式指定候选都不能选择另一版引擎。运行时还要校验快照中实际安装的首方包及其嵌套副本。

## 差异覆盖

在含有两端历史的上游仓库复核。下列命令分别列出两端之间可达的提交、最终文件差异和中文指南。上游合并提交与对应分支提交均计入第一项。

```bash
base=dsh-v0.3.0-rc.2
target=dsh-v0.4.0-rc.1
git rev-list --count "$base..$target"
git diff --name-status --find-renames "$base" "$target"
git diff --name-status "$base" "$target" -- 'docs/upgrade-guide/**/guide.zh.md'
```

共 1,234 个提交，6,930 项文件差异。其中 packages 4,516 项，snapshots 922 项，apps 494 项，docs 409 项，其余 589 项。变更核对覆盖上游包、组合顺序、导出、运行时补丁及平台边界。桌面、SSH 等特有能力由所属宿主提供，Android 不引入额外授权。

以下列出新增的 56 份中文升级指南和移除的 1 份。每项链接指向对应版本的源文件。各项记录应用范围与核验方法，设备实测需另外记录。

| 指南 | 范围 | Android 处置与核验 |
| --- | --- | --- |
| [exec-host-ssh-node-runtime](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-ssh-node-runtime/guide.zh.md) | 移除旧指南 | SSH 执行主机已脱离旧 Node 配置。Android 内置终端不读取该配置。 |
| [agent-testing-register](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/agent-testing-register/guide.zh.md) | 测试 | 插件测试使用真实已发布模块和当前工具注册入口，无需将测试用的注册方法带入运行时。 |
| [chat-session-stats](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/chat-session-stats/guide.zh.md) | 聊天 | 会话面板沿用官方卡片和活动计数，不读取 ChatSnapshot.legacy。统计未到达时保留工作台。 |
| [chat-tools](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/chat-tools/guide.zh.md) | 预设 | 保留上游聊天工具集合。手机控制的注册由显式开关、屏幕范围与实际能力决定。 |
| [computer-use-skill](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/computer-use-skill/guide.zh.md) | CUA | 内置技能由官方提供方管理，不在安卓壳重复注册同名技能。 |
| [cua-default-enabled](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/cua-default-enabled/guide.zh.md) | CUA | 桌面默认启用规则不改变 Android 主开关。初装和无有效通道时不得向模型提供手机控制。 |
| [pi-ai-1-10-model-catalog](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/pi-ai-1-10-model-catalog/guide.zh.md) | 模型 | 消费最终版本的模型目录，不把中间版本删除的 ID 加回默认列表。测试已选值缺席及目录晚到。 |
| [pi-image-dimensions](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/pi-image-dimensions/guide.zh.md) | 附件 | 图片大小由当前模型能力与上游缺省值约束。核对图片处理补丁、Sharp WASM 和资源闭包。 |
| [session-fork-origin-removed](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/session-fork-origin-removed/guide.zh.md) | 会话 | 无旧 origin 入参调用。侧会话来源按持久化数据读取，删除时以注册表确认的实际后代为准。 |
| [session-fork-stored-cut](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/session-fork-stored-cut/guide.zh.md) | 会话 | 不自行拼接崩溃会话的虚拟结束事件。历史读取和分叉边界交给引擎。 |
| [session-persistence-fork-continuation](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.2/session-persistence-fork-continuation/guide.zh.md) | 会话 | 持久化实现使用已锁定的 JSONL 包。插件不直接构造旧 fork 数据。 |
| [exec-host-allowed-hosts](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.3/exec-host-allowed-hosts/guide.zh.md) | 执行主机 | 不放宽主机集合。Android 本地目录选择不赋予远程主机权限。 |
| [exec-host-policy-rename](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.3/exec-host-policy-rename/guide.zh.md) | 执行主机 | 核对装配行与 overlay，不再引入旧 tool-exec-host 插件。 |
| [exec-host-workspaces](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.3/exec-host-workspaces/guide.zh.md) | 执行主机 | 目录选择交回各自工作区所有者。保留执行主机对环境和目录的解释。 |
| [session-history-events](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.3/session-history-events/guide.zh.md) | 历史读取 | 原生 OverlayService 与移动 overlay-host 都使用 session/events，验收还要核对同一会话的完整轮次。 |
| [workflow-ralph-removal](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.3/workflow-ralph-removal/guide.zh.md) | 工作流 | 装配清单和可用工具以当前引擎为准，不恢复已删除的工作流或 Ralph 入口。 |
| [agent-factory-start](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/agent-factory-start/guide.zh.md) | Agent | 使用官方工厂。Android 插件不提供自定义工厂，也不对旧 create 入口注入会话数据。 |
| [agent-request-finish-event](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/agent-request-finish-event/guide.zh.md) | Agent | 壳侧没有依赖旧 request-error 的状态监听。采集完整轮次时由引擎的结束事件确认。 |
| [compaction-basic-retain-keys](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/compaction-basic-retain-keys/guide.zh.md) | 压缩 | 默认配置由当前 compaction-basic 提供，不注入已被拒绝的保留键。 |
| [compaction-summary-output-room](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/compaction-summary-output-room/guide.zh.md) | 压缩 | 沿用上游摘要模型输出预留逻辑，聊天布局不改动 token 预算。 |
| [credentials-required-at-startup](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/credentials-required-at-startup/guide.zh.md) | 凭据 | 核对 credentials-local 行、profile 与依赖闭包，冷启动时核验真实引擎和工作台均已就绪。 |
| [cua-normalized-coordinates](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/cua-normalized-coordinates/guide.zh.md) | CUA | 手机端以实测的目标屏、元素和句柄执行，不生成旧 relative 坐标选项。 |
| [cua-system-input-requests](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/cua-system-input-requests/guide.zh.md) | CUA | 系统输入仍由 Android 用户授权、会话确认和通道能力控制。不会自动选择实体屏幕。 |
| [forge-worktree-split](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/forge-worktree-split/guide.zh.md) | Forge | 手机端只接管原生目录选择。不直接调用已迁移的 forgePanel 方法。 |
| [session-directory-readers](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/session-directory-readers/guide.zh.md) | 客户端 | 会话读取走现行控制器和客户端服务，不引入移除的 client/directory 子路径。 |
| [session-persistence-deletion-members](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/session-persistence-deletion-members/guide.zh.md) | 会话删除 | 通过工作区注册表执行永久删除并处理返回的会话集合。应用只收尾已确认删除的副本与投影。 |
| [ssh-connect-timeout](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/ssh-connect-timeout/guide.zh.md) | SSH | 使用官方连接超时，Android 壳不替换 SSH 提供方的超时策略。 |
| [subagent-results](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/subagent-results/guide.zh.md) | 子代理 | 不传旧 outputSchema。显示上游输出，任务结果的内容校验仍由调用方决定。 |
| [tool-registry-selector](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.3.0-rc.4/tool-registry-selector/guide.zh.md) | 工具注册 | 使用当前提供方声明。检查工具捕获前的可用性刷新与不可用时的卸载。 |
| [agent-carrier](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/agent-carrier/guide.zh.md) | Agent | 未直接导入 agentCarrier。插件的 Cordis 生命周期由当前框架维护。 |
| [auxiliary-models](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/auxiliary-models/guide.zh.md) | 模型 | 保留官方辅助模型设置。移动菜单只处理显示、定位和交互，不自行合并模型选择。 |
| [compaction-pressure-trigger](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/compaction-pressure-trigger/guide.zh.md) | 压缩 | 阈值计算交给上游。长对话测量关注实际渲染、加载和输入时延。 |
| [cordis-associate-colon](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/cordis-associate-colon/guide.zh.md) | Cordis | 锁定 4.3.0，检查关联键与客户端共享服务，不新增点号形式的关联键。 |
| [cordis-event-options](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/cordis-event-options/guide.zh.md) | Cordis | 监听注册使用当前签名。移动插件的回归加载 npm 客户端模块，另核对真实插件激活。 |
| [job-registry-detach](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/job-registry-detach/guide.zh.md) | 任务 | 没有自定义 JobRegistry 实现。任务面板沿用官方任务生命周期。 |
| [new-file-preview-removal](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/new-file-preview-removal/guide.zh.md) | 文档预览 | 原生文件打开通过工作区和现行侧栏入口，不依赖 newFilePreview 选项。 |
| [pi-ai-1-11-model-catalog](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/pi-ai-1-11-model-catalog/guide.zh.md) | 模型 | 锁定 Pi AI、Schema 和 Telemetry 1.11.0，逐字节核验上游补丁。用当前目录复核空列表、搜索和已选模型。 |
| [subagent-parent-options](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/subagent-parent-options/guide.zh.md) | 子代理 | 不导入旧 parentAgentOptionsForDelegation，父子会话关系由持久化层提供。 |
| [workspace-client-environments](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/workspace-client-environments/guide.zh.md) | 工作区 | 跟随当前环境对象，WorkspaceView 的展示路径仍用于选择器。新增 workspace.dialogs.directoryFlow 槽位。 |
| [workspace-environment](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.zh.md) | 工作区 | V3 使用默认环境和主目录定位。文件打开插件用 findByMainDirectory，按工作区 ID 跟踪已创建对象。 |
| [workspace-identity-by-id](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.1/workspace-identity-by-id/guide.zh.md) | 任务与钩子 | 未覆盖官方计划或 webhook 请求。以 workspaceId 确认会话归属，避免用显示路径充当身份。 |
| [agent-loop-create](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/agent-loop-create/guide.zh.md) | Agent | 不再依赖 agentLoop.create。托管 CUA 补丁匹配新循环捕获工具的位置，并核验最终快照。 |
| [client-commands](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/client-commands/guide.zh.md) | 客户端命令 | 核对 web-app 中 client-commands 在 ui-commands 之前。保留上游顺序，移动侧消费已挂载服务。 |
| [conversation-scroll-marks](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/conversation-scroll-marks/guide.zh.md) | 滚动 | 读取实际 data-conversation-scroll 容器，保留官方滚动锚点与前插补偿。移除对旧输入浮层标记的依赖。 |
| [cordis-std-timer](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/cordis-std-timer/guide.zh.md) | Cordis | 检查 std:timer 与用户插件依赖。Android 自有定时器由各自卸载函数释放。 |
| [cua-helper-build](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/cua-helper-build/guide.zh.md) | CUA | Android 使用目标 ABI 的原生控制库，不安装 macOS 或 Windows 辅助程序。 |
| [explicit-hostid-workspace-files](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/explicit-hostid-workspace-files/guide.zh.md) | 工作区文件 | 没有手写旧的六种文件请求。原生文件交接与远程工作区操作分开，保留主机标识。 |
| [forge-service-domains](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/forge-service-domains/guide.zh.md) | Forge | 未在 Android 定义 ForgeProvider 或调用已改名的变更请求方法。由上游组合提供服务。 |
| [input-trigger](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/input-trigger/guide.zh.md) | 输入 | 确认 input-trigger 独立于菜单挂载。移动命令入口通过 inputTriggers.sessionOf 查找当前输入会话。 |
| [ptc-remove-execution-mode](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/ptc-remove-execution-mode/guide.zh.md) | PTC | 不配置过期 executionMode。对 host、child 和随包副本应用当前版本的 Android 适配。 |
| [session-search-remote-stream](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/session-search-remote-stream/guide.zh.md) | 搜索 | 不调用移除的 session/search 单次返回接口。使用官方客户端的流式搜索。 |
| [session-search-service](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/session-search-service/guide.zh.md) | 搜索 | 保留 session-search-sqlite 服务和 SQLite 原生依赖。无自建的整库全文扫描。 |
| [subagent-fork-step](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/subagent-fork-step/guide.zh.md) | 子代理 | 沿用引擎的 fork 边界。移动侧不接管第一轮事件的裁切或预设锁定。 |
| [team-menu-default](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/team-menu-default/guide.zh.md) | 团队 | 沿用官方团队菜单和根会话默认值。用户自定义预设不被手机控制预设覆盖。 |
| [transcript-width-variables](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/transcript-width-variables/guide.zh.md) | 正文宽度 | 正文列按真实可用宽度排版，避免依赖已取消继承的宽度变量。横竖屏检查输入区、气泡和侧栏。 |
| [workspace-session-stop-session-ids](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.2/workspace-session-stop-session-ids/guide.zh.md) | 会话停止 | 不生成旧格式的 workspace/session-stop 请求。删除与停止保持独立，执行中的会话仍拒绝删除。 |
| [llm-type-map-declarations](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/docs/upgrade-guide/v0.4.0-alpha.3/llm-type-map-declarations/guide.zh.md) | 类型 | 按当前 LLM 导出构建。插件无需在旧模块路径做消息类型扩充。 |

## 回归入口

- 先运行 `node scripts/source-build/check-build-pin.mjs --upstream .deploy-tmp/harness-040rc1`，再运行 `node scripts/check-contract.mjs --require`、`node scripts/check-engine-overlay.mjs` 与 `node scripts/check-api-route-auth.mjs --require`。
- 运行补丁注册、真实夹具、各插件测试和[发布门禁](../../scripts/check-release-gates.mjs)。关注目录挂载、真实注册表删除、CUA 首次授权、终端互斥、旧 WebView 和客户端模型服务。
- 用最终成包验证[模型列表](model-list-040.md)、[移动聊天](mobile-chat-040.md)和[长会话基准](long-chat-benchmark.md)。冷启动和性能压测使用互相隔离的数据，记录包摘要、设备与 WebView 版本、工作集、原始计时及内存范围。
