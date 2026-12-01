# 2026-12-01 自定义 provider 入口兜底 + 手动创建表单（Models 页）/ Custom-provider entry fallback + manual creation form (Models screen)

## 现象 / Symptom

「设置 → 模型」页能正常显示预置 provider 卡片，但添加自定义模型提供商（API 地址 / API 密钥 / 模型列表，兼容 OpenAI 协议的端点）的入口不可用：「添加模型提供商」按钮可能被禁用、添加卡打开后只剩目录页签，极端情况下按钮整个不渲染；全程没有解释文案，也没有恢复入口。（upstream issue #1899）

Settings → Models renders the preset provider cards, but the entry for adding a custom OpenAI-compatible provider (base URL / API key / model list with fetch) can be disabled, reduced to the catalog tab only, or missing entirely, with no explanation and no recovery path. (upstream issue #1899)

## 真因 / Root cause

上游把自定义添加路径押在描述视图的运行期**合取**上（`dsh-client-ui-settings-models` 的 ModelsSection / ProviderEditor / CustomProviderCard）：自定义设置命名空间在场、协议枚举非空、文档可写、数据就绪——任何一条缺席时 provider 卡片照常渲染而自定义入口整个消失。这是「入口存在性」问题，与 #960 已修的取数路径三缺陷不同族；历史事故（#304 settings.yaml 导入互踩、gotchas 37 快照刷新半态引擎剪掉自定义命名空间）都打在这个面上。

The custom add path is gated by a conjunction of runtime describe state (custom settings namespace present, protocol enumeration non-empty, document writable, data ready). Any missing leg keeps the provider cards visible while the custom path disappears silently. This is an entry-existence problem, distinct from the #960 fetch-path family; historical incidents (#304 settings.yaml import clobbering, gotchas item 37 snapshot refresh pruning the custom namespace) all land on this surface.

## 修法 / Fix

不改上游。在官方 `settings.models.footer` 座位挂观察者（`dsh-client-ui-responsive/src/client/models/provider-entry.tsx`）：

- healthy → 隐藏占位（上游流程健康时零足迹，不与上游按钮并存）；unknown → 锚点未命中，绝不误报；
- disabled / withheld / absent（稳定超过静置窗）→ 双语兜底卡片：说明 + 「重新检测」（入口恢复时替用户点开上游自己的添加卡，健康流程零重复）；
- 卡片内提供**手动创建表单**：供应商 ID / API 地址（Base URL）/ API 密钥 / 模型 ID，附「获取模型列表」（走上游同一发现通道，`custom-endpoint-discovery-960` 端点优先；加载 / 选择 / 空清单 / 失败四态文案中英齐备）；
- 写入走上游同一组 remote 操作：`settings.mutate`（profile 形状与上游 `createOnce` 逐字段一致）+ `credentials.set`（`deriveKeyRef` 派生凭据引用）；现有供应商清单（`remote.llm.listProviders`）拿不到或 ID 已存在时拒绝写入，不冒覆盖风险；冲突 / 拒绝 / 密钥失败各自有可执行的提示，原始报文不透传；
- 文案只出现领域词汇，不出现机器码、内部 key 与枚举值（命名空间与协议值只作写入目标，绝不上屏）。

No upstream change. An observer is registered on the official `settings.models.footer` seat: hidden placeholder while upstream is healthy; a bilingual fallback card (notice + "Check again" recovery + a manual creation form with Provider ID / Base URL / API Key / Model ID and model-list fetch) when the entry is truly unreachable. Writes go through the same upstream remote operations (`settings.mutate` + `credentials.set`); the route-collision list is fetched from `remote.llm.listProviders` and a missing list refuses the write; raw error payloads are never surfaced. No machine codes, internal keys or enum values appear in the UI.

## 复验证据 / Verification evidence

```
cd dsh-client-ui-responsive
npx tsc -p . --noEmit                 # 通过（exit 0）
npx vitest run                        # Test Files 107 passed (107) / Tests 1542 passed (1542)
                                      # 含新增 tests/provider-entry.spec.tsx（39 条判据）
node --test scripts/patches/tests/custom-provider-form-960.test.mjs   # pass 10 / fail 0
node scripts/check-code-map.mjs       # CHECK-CODE-MAP PASSED（覆盖条目 618 · 锚点 858）
node scripts/check-i18n-parity.mjs    # CHECK-I18N-PARITY PASSED
node scripts/check-state-registry.mjs # CHECK-STATE-REGISTRY PASSED（16 条登记全过）
node scripts/check-release-gates.mjs  # CHECK-RELEASE-GATES PASSED（声明门禁集 48 项；SKIP=1）
git diff --check                      # 干净
git status --short                    # 仅本 PR 涉及的 5 个文件
```

反向验证（判据自带负例，撤掉对应实现即红）：分类对隐藏面板按钮、未知语言、未知锚点一律 fail-soft；healthy 时零足迹；未连接远端操作面时表单缺席；现有清单拿不到 / ID 已存在 / 冲突 / 拒绝 / 密钥失败各自独立变红；双语键集不一致、机器码、emoji、座位缺 locale 登记各有专项判据。

设备验收状态见 PR（本环境无设备与模拟器，未做设备验证 / Device verification not performed）。
