# 0.4.0-rc.1 移动聊天与长会话

适配目标为 `dsh-v0.4.0-rc.1`，上游提交 `a27af8b2726eccfcbdbffc1c79b5100248bb81bc`。以下路径分别相对上游 `packages/client/` 和本仓 `dsh-client-ui-responsive/src/client/`。本插件通过 `index.ts` 装配样式和观察器，沿用引擎的滚动、折叠和历史加载策略。

## 滚动与布局契约

| 上游位置 | 实际结构和对应操作 |
| --- | --- |
| `ui-conversation/src/client/skeleton/ConversationContent.tsx` | 活动主视图带 `data-conversation-variant="main"` 与 `data-content-phase="active"`。滚动容器末尾的 `[data-composer-seat]` 是吸底输入栏。输入高度和视口高度由上游发布。 |
| `ui-chat/src/client/chat/ChatView.tsx`、`ChatFlow.tsx` | `[data-chat-aside] + div > div[tabindex="-1"]` 同时包含正文列和折叠占位。正文按已加载条目渲染，组内还有嵌套的 `[data-chat-flow]`。修改间距时只命中外层列表和指定类型的行。 |
| `ui-chat/src/client/chat/use-chat-scroll.ts`、`flow-motion.ts` | 挂载时写入 `data-conversation-overscroll="none"`，跟随末尾时写入 `data-conversation-scroll-anchor="none"`。保留原有的前插锚点补偿、折叠占位及减弱动态效果策略。 |
| `ui-chat/src/client/chat/TurnNavigator.tsx` | 轮次导航使用 TanStack Virtual，导航标记会被复用。正文没有相同的虚拟化边界，不能按导航节点数估算会话长度。 |
| `ui-trajectory` 的 `TrajectoryTable.tsx` | 轨迹表有独立的 `[data-trajectory-scroll]`、虚拟行和上下占位。详情为相邻的 `aside[aria-label]`，内层标签页也可能同名。用相邻结构识别详情并同时抬升 ledger 和外层堆叠上下文。 |
| `ui-input-trigger/src/client/MenuView.tsx` | `@` 和 `/` 共享 `[data-trigger-menu]`，滚动区域是内部 listbox。选项按来源和索引复用，名称与所在目录可能原位变化。 |

手机主会话左右留白各 16 CSS px，输入卡两侧各 10 CSS px。保留上游正文字号、行距、空行折叠、待发送消息预留和工具栏自动切换图标的逻辑。加载历史、回底、常用输入控件及引用选择按至少 44 CSS px 高度验收。短横屏有附件时把附件栏放到编辑器旁边，剩余高度不足时回底按钮也移到侧边。退出短视口后还原。

## 旧 WebView 与选区交互

- `mobile/sidebar-gestures.ts` 在起手、移动和松手时检查非折叠选区。最后一次移动后才出现的选区也会触发侧栏预览回滚，不再为这次侧滑拦截引用按钮点击。单独的插入光标仍允许侧滑。
- `mobile/session-panel.ts` 只接管缺少锚点定位时、由已展开的环境按钮通过 `aria-controls` 指向的菜单。对应样式用四条物理边定位，向上和向下切换时重置另一边，保留上游其他菜单。
- `scripts/lib/browser-runtime-compat.mjs` 仅在 rc.1 primitives 的内联 HoverCard 聚焦处理器检查 `:focus-visible` 支持。旧内核跳过聚焦自动展开，按钮的点击、键盘激活和原有指针行为仍归上游处理。支持时直接使用原生选择器，匹配异常继续上抛。
- `mobile/mobile-chat.css.ts` 在缺少 `cqh`、布局视口宽度至少 480 px、横屏手机主聊天打开键盘时，按上游发布的会话可见高度居中回底按钮。键盘打开期间给按钮预留 50 px，附件轨道最多占输入卡宽度的 32%，无附件时该列收为零。键盘收起后撤销此布局。支持容器单位的浏览器仍按 190 px、260 px 的实际容器高度分别切换。
- `dsh-host-web-compat/lib/index.js` 在缺少 `AbortSignal.abort` 且有控制器时补齐静态方法，供 Cordis 在实例停止后读取中止信号。旧控制器忽略原因参数时，只在返回的信号上保留取消原因。

## 长会话与交互

- `mobile/chat-scrollbar.ts` 在滚动盒的外侧绘制只读指示条，观察滚动盒、列表和输入栏三个尺寸。读取可阅读高度、滚动范围和当前位置，每帧最多测一次。历史前插后按实际高度变化重算长度，围绕中心缩放，再映射到新的阅读位置。到顶和到底各留 4 px。普通滚动直接跟手，尺寸变化过渡 180 ms，停止滚动 850 ms 后淡出。
- 指示条设置 `aria-hidden` 和 `pointer-events: none`，不写 `scrollTop`，不接管滚动手势。减弱动态效果时关闭过渡。强制色彩模式、缺少尺寸观察能力和非目标视图保留原生行为。空闲时，单独的尺寸变化及自动追尾无需唤醒指示条。
- `shell-mutations.ts` 区分流式行、轨迹虚拟行、轮次导航、回底操作、编辑器纯文本更新与真正的壳层变化。混合提交中的弹窗仍会更新返回栈。手势按新增子树和真实横向布局变更复查，对同一批行高、透明度及平移更新合并判定。首次挂载和视口调整仍需分批识别横向滚动区域。
- `mobile/dialogs.ts` 按变更维护弹窗集合，触摸开始前消费尚未派发的记录。旧内核继续使用既有导出结果判据。壳层尚未接管错误时，上游错误弹窗必须可见。
- `mobile/reference-menu.ts` 在菜单内监听候选变化，以名称、位置和同名序号区分行。多选按原编辑器逐项投递，只有菜单关闭才继续下一项。目录下钻由引擎的 `reference-drill-F6` 负责。没有收到落定信号时保留选择并显示中英文结果。菜单打开期间仅放开所属输入栏的裁剪，关闭时恢复。
- 模型弹层由 `index.ts` 调用 `installModelMenu()`，具体行为见 [模型列表适配](model-list-040.md)。

## 可复跑验证

在仓库根目录执行。先使用集成版本的锁文件安装插件依赖，浏览器夹具的额外依赖只放临时目录。

```powershell
$pkg = 'dsh-client-ui-responsive'
npm ci --prefix $pkg
npm --prefix $pkg run build
npm --prefix $pkg test -- --minWorkers=1 --maxWorkers=3 --testTimeout=45000 chat- mobile-chat-layout sidebar-gestures reference-menu composer- scroll-frame dom-scan back-stack top-bar-fold to-bottom-gutter session-log-dialog session-panel
node --test scripts/browser-runtime-compat.test.mjs
npm --prefix dsh-host-web-compat test

$round = '.deploy-tmp/rc4-1227'
$deps = "$round/browser-deps"
New-Item -ItemType Directory -Path $deps -Force | Out-Null
$modules = 'theme','conversation','chat','model-selection','trajectory','attachment','permission-presets','plan','input-trigger','primitives'
$rc = $modules | ForEach-Object { "@deepseek-ai/dsh-client-ui-$_@0.4.0-rc.1" }
npm install --prefix $deps --save-exact --legacy-peer-deps --no-audit --no-fund esbuild@0.21.5 playwright-core@1.61.1 @rc
node "$pkg/tests/mobile-chat-040.browser.mjs" $deps "$round/chromium" $env:CHROMIUM_PATH
```

`CHROMIUM_PATH` 指向本机 Chromium 可执行文件。已有对应版本的 Playwright 浏览器缓存时可省略最后一个参数。脚本检查 npm 包版本，从发布包读取实际 CSS 模块与工具栏测量逻辑，在复现的 RC DOM 上执行布局、点击命中和滚动测试。输出为 `browser.json` 及各场景截图。横屏用例在 Chromium 中禁用样式表的容器查询、`cqh` 能力判断及 `:has()`、`:where()`、`:is()`，以验证 812 和 480 px 宽度下的回底按钮命中、明暗背景、附件清空和键盘收起。该模拟只覆盖所列 CSS 分支，实际 WebView 83 仍需独立验收。

| 验证层 | 可观察判据 |
| --- | --- |
| 单元与 DOM | 2000 条历史下混合流式更新的文档查询及历史容器查询为零。真实弹窗插入仍触发导航。100 次滚动和尺寸通知在同帧只读一次。 |
| Chromium 夹具 | 360 × 800 下比较原始和适配后正文宽度。48 轮扩至 168 轮后指示条缩短、两端可达，静止后消失。覆盖 320 px 大字、横屏附件、键盘、导航栏、深浅色引用菜单、轨迹详情及桌面回退。 |
| Android 集成验收 | 用真实 WebView CDP 核查加载历史、折叠和图片解码时的可见消息锚点。用 ADB 实际操作补验纵横屏切换、键盘开合、横向表格、侧滑返回、焦点朗读和目录下钻。还需在旧内核和 arm64 真机复核。 |

浏览器夹具的几何值用于回归比较。设备流畅度、帧时和长会话内存需单独实测。
