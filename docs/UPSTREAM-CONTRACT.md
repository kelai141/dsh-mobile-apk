# APK 与上游引擎的兼容约定

本文是维护说明，**非权威源**。权威源是 [scripts/contract.json](../scripts/contract.json)，当前引擎基线为 **0.4.0-rc.1**。

## 核对升级输入

- 只读检出契约指定的标签，核对提交、工作区根包、CLI、Web 前端和工具链。引擎版本与壳版本独立。
- 运行 `node scripts/gen-engine-overlay.mjs --engine 0.4.0-rc.1` 核对发布状态。审阅新增、删除和未发布项，再用同一命令加 `--offline --write` 回放本次查询。另核对 CLI、Web 前端、Cordis 系列及第三方包的精确发布版本。
- 对照上游锁文件和双 ABI 基座核对运行依赖，包含嵌套副本和发布 JS 实际导入的依赖。Android 的 Koffi 使用有对应 ABI 二进制包的精确版本。pi-ai、pi-schema、pi-telemetry 与上游锁一致，官方补丁按提交、路径和文件摘要核实。
- 退役包先核查新版本引用和基座残留，再移入 `slim.engineStalePackages`。所有安装位置的 DSH 包必须与引擎同版。`keepUnpublished` 仅保留独立的原生依赖。

## 核对插件与装配

- 内置插件和 CUA 子包的 DSH、Cordis、Schemastery 直接依赖、开发依赖和 peer 使用精确版本。提交配套 npm 锁文件，装配时不改写 peer。同步更新两个外部插件的声明和来源摘要。
- 上游优先检查 `engines.dsh`，缺省时检查每个 DSH peer，预发布版本参与匹配。客户端还要核对符号、槽位和实际入口。上游允许带版本的 Web 配置启用产品遥测，Android 配置仍显式关闭产品遥测和分析。
- 基础行清单与 Web 独立的 `cua.patch.yml` 分开核对。检查 Web 包注册、`ui-cua` 和 `cua-runtime` 的目标与分组。启用 Android CUA 的配置还须同时禁用这两条桌面行。
- 按各包脚本安装、构建并测试后，运行 `node scripts/check-contract.mjs --require` 和 `node scripts/check-contract.mjs --self-test`。核对缺失输入与未执行用例。正式快照还要分别通过两个 ABI 的 overlay 检查、补丁门禁和设备验收。
