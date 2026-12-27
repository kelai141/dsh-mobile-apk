# 0.4.0-rc.1 移动端模型列表

对应上游 `dsh-v0.4.0-rc.1`，提交 `a27af8b2726eccfcbdbffc1c79b5100248bb81bc`。本适配只改变移动端列表的显示和提示，使用上游的目录、搜索、选择和写入接口。

## 接入

在响应式插件 `src/client/index.ts` 导入 `./models/model-menu.ts` 的 `installModelMenu`，在 `apply` 里与 `ComposerPopupGuard` 一起注册。保留原有的菜单样式、弹层守卫、返回处理和提供商提示槽。

```ts
ctx.effect(() => installModelMenu(), 'ui-responsive: model menu')
```

## 入口和复现

| 入口 | 上游路径（相对 `packages/client/`） | 操作与判据 |
| --- | --- | --- |
| 输入栏模型按钮 | `ui-model-selection/src/client/ModelSelect.tsx` | 已选模型时先显示根菜单，再进入模型列表。无选中项时直接进入列表。超过 4 项才显示搜索，手机上打开时不自动聚焦搜索。返回一级再关闭，重开恢复当前项。 |
| `/model` | `ui-model-selection/src/client/index.ts`、`ui-commands/src/client/PopupSelectView.tsx` | 命令浮层在输入栏内，加载结束后才有 `listbox`。模拟输入法缩小可见区后，搜索框与当前行仍可见。取消重开时旧请求不能覆盖新选项。 |
| 设置中的模型目录 | `ui-settings-models/src/client/{ProviderEditor,CustomProviderCard,ModelListEditor}.tsx` | 首行可编辑，未填 ID 时不能写入。获取空结果可重试，候选去重、搜索、取消重开和按可见项批量选择后，采纳会移除空占位。创建仍携带打开时的配置修订号。 |
| 辅助模型、插件任务模型 | `ui-settings-models/src/client/{AuxiliaryModels,PluginModels}.tsx` | 两处均使用通用 `Menu`。打开、滚动、选择后检查写回的提供商与模型。 |
| 子代理默认模型 | `ui-settings-subagent/src/client/SubagentModelSelectionFields.tsx` | 默认路由使用通用 `Menu`，允许列表由独立复选框编辑。切换默认项不改变授权。 |

设置中的通用菜单由现有 `installPluginMenuPosition` 处理。提供商扩展槽 `settings.models.provider-card` 按 `adapterNs` 分发。手填的新草稿尚无目录行，不触发该槽。上游 `packages/llm/llm-pi-ai/src/discovery.ts` 优先使用已收录路由的内置目录，其他路由按协议查询端点。中英文提示据此区分两种来源。

## 显示和延迟

- 上游通过 `createDocumentPortal` 挂载 `[data-model-menu]`。旧内核不支持 `position-area`，首轮布局可能落在视口外。给固定定位提供可见的初始边距，后续仍由守卫根据 `aria-controls` 对应的触发器和可见区计算平移。
- 原限高只在窄屏生效。横屏 820 × 390、模拟键盘占用 184px 时，守卫已算出 134px，Chromium 110 实际仍绘制 294px。适配后 110 和 161 均绘制 134px，选中行底边为 194px，可见区底边为 206px。
- 触发器接近顶栏时，上方可用高度可能是 0，导致只剩 8px 内边距。为搜索、分组标题和至少一个选项留出空间，多个失败提示由外层滚动承载。`/model` 从列表可用高度中扣除搜索与内边距，按命令包和命令词限定作用域。
- 列表使用稳定宽度。对未高亮、未选中的屏外行启用 `content-visibility: auto`，按上游 34px 行高预留内容尺寸。旧内核不支持时保留普通布局。所有选项均保留 DOM、事件及可访问性语义。
- 只观察 body 直属的弹层挂载和已打开卡片的尺寸变化。缩小时按 `aria-activedescendant`、高亮或选中标记调整内部滚动量。正常滚动不重新定位选中项，不请求目录，不改焦点。移除和卸载时释放观察。

## 复跑

将 scripts/contract.json 的 baseline、settings-models 原始夹具、primitives 和 store 对齐到 `0.4.0-rc.1` 后，从仓库根目录运行以下测试。#960 测试直接加载同版本控件的分块工厂，缺包、版本错误和未知依赖会失败。

```powershell
npm --prefix dsh-client-ui-responsive run test -- model-menu-040 custom-provider-form-960 provider-hint model-page-no-injected-ui composer-popup-guard composer-menu-opacity plugin-menu-position
```

浏览器脚本单独使用隔离目录。下面的命令只在该目录安装测试依赖。第二个参数是本机 Chromium 可执行文件路径。使用 Chromium 110 时，加 `--legacy` 选择配套的 Playwright 驱动。

```powershell
$deps = '.deploy-tmp/model-list-040'
New-Item -ItemType Directory -Force $deps | Out-Null
npm install --prefix $deps --save-exact --ignore-scripts --no-audit --no-fund esbuild@0.25.12 react@19.3.1 react-dom@19.3.1 zustand@4.5.7 immer@10.2.0 playwright-core@1.66.1 'pw110@npm:playwright-core@1.30.0' '@deepseek-ai/dsh-client-ui-primitives@0.4.0-rc.1' '@deepseek-ai/dsh-client-ui-model-selection@0.4.0-rc.1' '@deepseek-ai/dsh-client-ui-renderer@0.4.0-rc.1' '@deepseek-ai/dsh-client-store@0.4.0-rc.1'
node dsh-client-ui-responsive/tests/model-list-040.browser.mjs $deps $env:CHROMIUM_EXE
node dsh-client-ui-responsive/tests/model-list-040.browser.mjs $deps $env:CHROMIUM_110_EXE --legacy
```

## 回归结果

每档预热 2 次，记录 7 次。对照组保留现有弹层守卫，仅关闭本次模块。计时从点击根菜单中的模型项开始，到 React 提交后首次读取选中行布局为止。使用本地目录数据，耗时不含端点请求和实际屏幕呈现时间。脚本逐次检查几何，记录耗时分布。

| Chromium | 视口 | 81 行中位数，毫秒 | 500 行中位数，毫秒 |
| --- | --- | ---: | ---: |
| 110.0.5481.38 | 390 × 820 | 52.0 → 29.8 | 273.5 → 93.4 |
| 110.0.5481.38 | 820 × 390 | 60.5 → 26.0 | 229.5 → 104.3 |
| 161.0.8219.4 | 390 × 820 | 16.1 → 10.3 | 74.1 → 38.6 |
| 161.0.8219.4 | 820 × 390 | 16.9 → 10.9 | 68.7 → 37.1 |

首次测量时，卡片与选中行同时可见的次数从 14/56 提升到 56/56。两个动画帧后从 42/56 提升到 56/56。两种内核均通过模拟键盘、搜索及选择校验。

补充检查使用发布包的真实视图与模拟宿主。输入栏与命令浮层共 19 个场景，覆盖两种内核和两个方向。三个设置入口分别验证打开、滚动、选择和关闭。两个会话、命令与设置并发读取共用一次目录请求。逆序返回、关闭重开和连接重置均未复用失效数据。

以上是桌面 Chromium 移动视口和模拟输入法结果。集成后仍需用最终 APK 做 Android WebView CDP、ADB 竖横屏操作及 arm64 真机验收。
