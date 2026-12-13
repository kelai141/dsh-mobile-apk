# 在 APK 仓更新引擎包登记表

只在跟进上游版本时运行。日常构建和正式发布继续读已审查的 `scripts/snapshot-config/engine-overlay.json`，不需要临时重新查 npm，也不需要另一个维护仓的工作树。

1. 核实 `scripts/contract.json` 的 `baseline`、`upstreamRepo`、`upstream.commit`、`upstream.describe` 和根包版本。上游只读 checkout 需要包含指向该提交的标签。生成器只读 Git 提交里的包清单，忽略工作目录内未提交的实验修改。
2. 在 APK 仓根运行预览，检查新增、改版、删除和未发布项。以下为当前版本示例，追版时换成合同中的精确版本。

   ```sh
   node scripts/gen-engine-overlay.mjs --engine 0.2.2-rc.3
   node scripts/gen-engine-overlay.mjs --engine 0.2.2-rc.3 --offline --write
   git diff -- scripts/snapshot-config/engine-overlay.json
   ```

   首条命令按预装配置中的 npm 源核实每个上游候选包，精确版本的有效发布记录优先。只有 npm 官方明确回复不存在或缺少该版本、且所有镜像均没有有效发布记录时才认定未发布。官方不可用且镜像仅报缺失时整次失败。只有全部查完才保存本地缓存 `.deploy-tmp/engine-overlay-versions.json`。第二条回放刚刚检查过的结果，缺少任一精确版本记录时失败，不访问网络。缓存不随仓发布，不要把旧缓存当作新发布的证据。省略 `--write` 永不改登记表。

3. 生成器只负责 `engineVersion`、`rootPackage`、`packages`、`keepUnpublished` 和 `generatedBy`。它排除六个测试包以及未被运行时引用的私有 SSH helper，按合同设置 Cordis 和 Schemastery，按引擎版本设置 web-frontend。旧的 DSH 包若已在上游移除但仍有运行时引用，会中止写入。新出现的未发布包必须核对基座是否确实持有可保留的版本。不能通过放宽校验或新增豁免来解决缺包。
4. 人工复核第三方版本、上游补丁、嵌套依赖、装配清单与来源说明，参考 [rc.3 对账记录](022rc3-overlay.md)。历史对账记录中的生成器散列只描述当时的生成工具；本仓入口不改历史来源。跑专项回归：

   ```sh
   node --test scripts/gen-engine-overlay.test.mjs scripts/check-engine-overlay.test.mjs scripts/probe-engine-anchors.test.mjs
   ```

生成成功不等于快照合格。按正式流程构建插件后执行 `node scripts/check-contract.mjs --require`，重建双 ABI 快照并运行原有 overlay、补丁与发布门禁。发布入口仍是本仓 `.github/workflows/release.yml`，不能用这个脚本代替构建、签名或设备验收。
