# gotchas.md — 关键实现细节与坑（全量）

324. **气泡导航代理必须跟随原生标签栏节点重建**：上游在活动 TabHost 下挂载 strip；同分栏切页会替换结构相同的原按钮。只比 outerHTML 会保留断连按钮闭包，导致全屏、收起和新标签无响应。代理缓存同时比较元素身份，并释放断连 strip 引用。长按后只抑制物理释放产生的标签点击，取消/失焦要清理；系统返回不能被吞，并须把焦点交还三点按钮。列表范围同时读取 visualViewport 与原生 IME inset；Android adjustNothing 下真实键盘出现时 visualViewport 仍可保持全高。真实设备复验入口：`scripts/verify-sidebar-bubbles.mjs`。

> grep 用法：`grep -n "<坑号>\." docs/AGENTS/gotchas.md` 或按关键词（如 `borrowSession`、`MANAGE_EXTERNAL_STORAGE`、`store-rehome`）定位。
> 维护约定：新坑追加到文末并递增编号；修复后保留条目（教训与历史归档）。

## 提交前必须 `git status --porcelain` 核一遍待提交清单（2026-10-30 实锤）

一次多文件 PR 里，我用 `git add -A` 收尾，把**三个本该分开的改动**连同三个 `_p*.md` 草稿
一起塞进了同一个提交 —— PR 描述只讲了一件事，diff 里却有 9 个文件：

```
_p1031.md                        <- 写 PR 描述用的草稿
_p1049.md
_p1051.md
scripts/check-apk-signatures-dir.test.mjs
scripts/check-apk-signatures.mjs
scripts/check-manifest-hardening.mjs
scripts/check-tool-surface-budget.mjs
scripts/check-tool-surface-budget.test.mjs
scripts/lib/tool-surface-plugins.mjs
```

后果不是「多几个文件」这么轻：拆分时要重建分支、从提交里逐文件取出，中间**丢过一次改动**（apksig 那处）
并重放了一遍才推上去。自己给自己制造噪音，代价是几轮 git 手术。

### 规矩

```powershell
git status --porcelain      # 提交前必看：待提交清单是不是我打算提交的那几个
git add <path1> <path2>     # 按 PR 分组逐个 add，不要 `-A`
git status --porcelain      # add 后再看一遍，确认没有 _p*.md / _tmp / 产物混入
```

**多文件 PR 尤其要看**：`-A` 会连草稿、临时脚本、构建产物一起收。
草稿文件写 PR 描述后就该删，不要留在工作区里等 `-A` 把它捡走。

## 量 `innerHeight` 必须同时记朝向，否则会被读成「CSS px != dp」（#864 实锤）

两个实例、同一份代码，数值看起来互相矛盾：

| 实例 | `wm size` | `wm density` | `dpr` | `innerHeight` | `innerHeight*dpr` | 朝向 |
|---|---|---|---|---|---|---|
| 5 | 900x1600 | 320 | 2 | **800** | 1600 = 高度 | 竖屏（`SurfaceOrientation: 0`） |
| 6 | 900x1600 | 240 | 1.5 | **600** | 900 = **宽度** | **横屏（`SurfaceOrientation: 1`）** |

实例 6 单看 `600*1.5=900` 会得出「对不上屏幕高 1600 ⇒ CSS px 不是 dp」的**错误结论**。
实际上它横过来了：物理变成 **1600x900**，`900/1.5 = 600` 正是 dp 高度。

**正确表述**：`innerHeight * dpr` = **当前朝向下**视口高度方向的物理像素数；`wm size` 报的是**未旋转**的尺寸，
所以它永远只对上其中一个方向。

判据：

```
adb shell dumpsys input | grep -i SurfaceOrientation    # 0=竖 1=90deg 2=180 3=270
```

**结论仍然成立**：`CSS px == dp`（`width=device-width` 下），Kotlin 侧 `px / density` 换到 CSS px 是对的 ——
但**只报 `innerHeight` 不报朝向**会让人（包括未来的自己）算错。

## 「看得见却留不下」：页面在打日志、诊断里一条没有（#864 实锤）

这类盲区比普通 bug 难查，因为**症状是「静默」而不是「报错」**：页面的 `console.log` 你
在 logcat 里看得见、用 `adb logcat | grep` 也能抓到，于是很容易认定「日志通了」——
但**诊断包里一条都没有**，事后复盘时那段现场等于不存在。

### 本次实例：`ConsoleActivity` 原本没有 `webChromeClient`

控制台页面（`assets/console.html`）跑在 `ConsoleActivity` 的 WebView 里，
而那个 Activity **没有装 `webChromeClient`**：

```
Select-String -Path app/src/main/java/com/dsharnessmobile/shell/ConsoleActivity.kt -Pattern 'webChromeClient|onConsoleMessage'
  （空）
```

于是：页面的 `console.log` → logcat（有）→ `boot-diag.log`（**没有**），中间缺的就是消费端。

对照：应用主 WebView 在 `MainActivity.onConsoleMessage` 里有完整的三前缀消费，
所以 `[dsh-boot-ready]` / `[dsh-boot-stall]` / `[dsh-boot-failed]` 能落盘 —— **只有控制台这条线是断的**。

### 怎么避免同类盲区

**判据不是「日志出现」，而是「日志能被导出」**。加任何页面侧上报前先确认三件事都在：

| 面 | 查法 |
|---|---|
| 生产者：页面真的发了吗 | `adb logcat -d | grep <前缀>` |
| 消费者：那个 WebView 有 `webChromeClient.onConsoleMessage` 吗 | 在**对应 Activity** 里 grep |
| 落局面：写出后文件真有这一行 | `adb shell run-as <pkg> cat files/boot-diag.log \| grep <source>` |

**三缺一就是「看得见却留不下」。** 只验第一条会得到假的「已接通」。

### 连带教训：`run-as ls assets/` 证明不了 APK 里有某个 asset

`assets/` 在 APK **内部**，`run-as` 看的是应用数据目录：

```
adb shell run-as com.dsharnessmobile.shell ls -l assets/console-metrics.js
  -> No such file or directory        （这不代表 APK 里没有）
```

同理 Windows 的 `tar` 是 GNU 版，**读不了 APK（zip）**，报 `does not look like a tar archive` 后
过滤得到的 0 条会被误读成「APK 里没这个条目」。要查 APK 内容只能用解压库（`[IO.Compression.ZipFile]`）。

## 真机/模拟器上「键盘弹起态」量不出来时的排查顺序（#864）

MuMu 常有**硬键盘连接**导致软键盘不弹，`mInputShown` 恒 `false`。按序试：

```
adb shell settings put secure show_ime_with_hard_keyboard 1
adb shell ime list -s                                        # 确认有可用 IME
adb shell dumpsys input_method | grep -E 'mInputShown|mCurMethodId'
```

仍为 `false` 就换实例或真机；都不行则把「键盘弹起态不可观测」记为**已知缺口**，
**不要拿弹起前的值去推双扣方向** —— 那等于用 A 面的数编 B 面的结论。

## WebView 远程调试（CDP）的两个坑：`force-stop` 后调试面为 0、以及**两个** devtools socket（#864）

### 坑 1：`am force-stop` 之后只起 `ConsoleDebugAlias`，`webview_devtools_remote_*` 根本不存在

`setWebContentsDebuggingEnabled(true)` 只在两处调用：

```
app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt:1180   if (debuggable) android.webkit.WebView.setWebContentsDebuggingEnabled(true)
app/src/main/java/com/dsharnessmobile/shell/BrowserProcessService.kt:116
```

所以「force-stop 清半开连接 → 直接起控制台别名」这条路**不会**有调试面：

```
adb shell cat /proc/net/unix | grep -c webview_devtools   ->  0
```

必须先起 `MainActivity` 再起别名，同一条命令才有值（实测 2）。

**判据**：`forward` 建好了但 `curl /json` 报 socket hang up / 空结果时，先查这一条，别急着怀疑 hostname 或 Origin。

### 坑 2：有两个 devtools socket，`/json` 会聚合、`adb forward` 只指向一个

```
webview_devtools_remote_2161   -> /json pages=0            （干扰项：0 个页面）
webview_devtools_remote_2046   -> /json pages=2，含 console.html   <- 应用主进程 pid
```

`localabstract:webview_devtools_remote_<pid>` 里的 `<pid>` 要用 `pidof` 取的应用主进程 pid；
`/proc/net/unix` 里出现的**另一个** socket 不要用。

**症状**：`/json` 返回 `[]` 或没有目标页 —— 不是页面没加载，是连错了 socket。

### 附带两条「查证方法本身错」的教训

- **`tar -tf` 在 Windows 上是 GNU tar，读不了 APK（zip）**：会报 `does not look like a tar archive`，
  但输出里仍可能有几行，`Where-Object` 过滤后得到 0 条 —— 看起来像「APK 里没有这个条目」，其实是**工具不认这个格式**。
  要查 APK 条目用 `[System.IO.Compression.ZipFile]::OpenRead()`。
- **`run-as <pkg> ls assets/...` 证明不了 APK 里有/没有某个 asset**：`assets/` 在 APK 内部，
  `run-as` 看的是应用数据目录。要查 APK 资产只能解 APK。

### 本机 CDP 的当前状态（供后续判断）

| 面 | 结果 |
|---|---|
| `curl http://localhost:9223/json/version` | HTTP 200，`Chrome/110.0.5481.154`、`Protocol-Version: 1.3` |
| `ws://localhost:9223/devtools/page/<id>` | **连 101 都收不到**（`upgrade` 事件从不触发，8s `handshakeTimeout` 也不报错） |

结论：本机属「HTTP 通 / WS 不通」，量测改走**页面 console → boot-diag** 通道（见下条）。

## 控制台布局量测：走页面 console + `boot-diag`，不走 CDP（#864）

`dsh-console-metrics.js` 只存在于 **`app/src/debug/assets/`**（debug 变体），
`ConsoleActivity.onPageFinished` 里在 `debuggable` 为真时把它 `evaluateJavascript` 注入；
页面每发一行 `[dsh-console-metrics] {json}`，`ConsoleActivity` 的 `webChromeClient.onConsoleMessage`
就把它写进 `boot-diag.log`（`source=console-metrics`）——复用既有诊断通道，不新开日志。

读法（无需 WebSocket）：

```
adb shell run-as com.dsharnessmobile.shell cat files/boot-diag.log | grep console-metrics
```

**两个坑（都踩过）**：

1. **`ConsoleActivity` 原先没有 `webChromeClient`** —— 控制台页面的 `console.log` 只进 logcat、进不了诊断。
   补消费端时别忘了这一半，否则「页面在打日志、诊断里一条没有」。
2. **前缀字符串不能写在 `src/main`** —— 否则 release 产物里也 grep 得到。
   放在 `src/debug/assets/` 的 JS 里，Kotlin 侧只按通用字段名（`imeOcclusion`）识别。
    注意：`src/debug` 与 `src/main` 放**同名同包 Kotlin 类**会 `Redeclaration` 编译失败（Java 资源可以覆盖，Kotlin 类不行）。

### 实测值（MuMu 实例 5，900x1600 @ density 320，WebView Chrome 110，debug 包）

```
tag=load  imeOcclusion=0px  insetBottom=0px  innerHeight=800  visualViewportHeight=800  compact=false  dpr=2
```

`innerHeight(800) * dpr(2) = 1600` = 屏幕物理高 ⇒ **CSS px == dp**（`width=device-width` 下），
所以 Kotlin 侧 `px / density` 换算到 CSS px 是对的，不存在单位错配。

（键盘弹起态在本实例量不出来：`dumpsys input_method` 的 `mInputShown` 恒 `false`，点击输入区也不弹键盘。）

## 引擎启动会把 `settings.yaml` 迁进 profile patch 并删掉原文件（#934）

**这不是缺陷，是既有迁移设计** —— 但它决定了一类故障现场的形态，所以必须知道。

引擎每次启动会把 `$DSH_HOME/settings.yaml` 并入 `profiles/web/cordis.patch.yml`，然后**删除** `settings.yaml`。

### 归属：不是壳侧删的

壳侧 `SnapshotUserData.prepareStagedSnapshot()` 只对**解压临时目录**（`stagedDsh`）做 discard：

```kotlin
// 调用点是 discard(File(stagedDsh, "settings.yaml"), ...) —— staged，不是 live
```

`app/src/main/java` 里搜不到任何删除 live `settings.yaml` 的代码。删除发生在引擎（node）侧的迁移逻辑。

### 为什么重要：两件事互斥

> **「有 `settings.yaml`」** 与 **「引擎跑过一次」** 是互斥的。

于是「配置搞坏、进不了安全模式」这类现场**只有一种可能形态**：

```
引擎没完成迁移就死了
  ⇒ settings.yaml 还在
  ⇒ profiles/web/cordis.patch.yml 缺失，或只含非模型键
```

这正是 #924 修的那个 bug 的场景：`RepairModelConfig` 曾用 `settings.yaml.imported` 这个 marker 当
「以后别读 settings.yaml」的开关，于是上述形态下**两边都不读**、候选数为 0，修复助手报「未读到可用模型」——
而它本来最该救这个场景。#924 之后 marker 只决定优先级，候选为 0 时回落读 `settings.yaml`（标 `fallback-used`）。

**再修（0.14.10）**：「只在候选为 0 时才回落」是同一个误判的弱化版 —— patch 层只要碰巧产出一条
用户根本没在用的路由，`settings.yaml` 里真正被选中的那条就又消失了（进修复助手看到的是别人的模型，
或者干脆没有）。所以现在 `settings.yaml` 是**无条件铺的底层候选源**：patch 按 id 深合并覆盖它，
marker 不参与「读不读」的判断，条件回落整段删除；`skipped-legacy` / `fallback-used` 随之不再产出。

**同轮补两条（用户 2026-11-01 明确要求）**：① 端点是**主源**读取的一部分，`RepairModelClient.endpointFor` 的准入从「https + 两个回环字面量」放开成「任意 http(s) 主机」——自部署模型（`http://192.168.x.x:8000/v1`、内网域名、显式端口）在引擎侧一直能用，只有修复助手拦着；仍拒绝非 http(s)、空 host、`user:pass@`。平台侧 `network_security_config` 的 base-config 早已 `cleartextTrafficPermitted="true"`，这是准入面与平台面对齐，不是新开口子。③ cordis patch 里**没有真实 key**：provider 的 `apiKey`（或 `apiKeyEnv`/`tokenEnv` 等同义字段）只是引用名，真值在 `.credentials.yaml` 的 `refs:` 里，按引用名 join。join 不上时该路由**必须仍被看见**并报「凭据引用未命中」（带引用名），不能 crash、不能静默丢掉——否则「配了但缺 key」与「没配」在界面上又是同一句话。形似密钥的值（`sk-`、≥40 字符）一律不当作引用名，密钥值与任何前缀不得进界面/日志/诊断包。

② patch 文档**两种扩展名都读**（`cordis.patch.yaml` 优先、其次 `.yml`；`.dsh` 根与 `profiles/web` 各一套），同目录两份都在时**只取一份并记 `conflict-skipped`**——静默双用会叠出用户没写过的合并结果。

### 对后续改动的约束

1. **修复助手不能假设 `settings.yaml` 长期存在。** 引擎跑过一轮它就没了；它作为底层候选源被无条件读到，但「引擎没跑完」的现场仍要靠它，不能把它当可忽略的历史文件。
2. **任何在引擎启动后读配置的逻辑，都要按「活动配置是 profile patch」来写。**
   `SnapshotUserData.configurationDocument()` 已把判据收敛到一处（有 marker 或 patch 存在 ⇒ patch 是活动配置），
   **新增读取方应复用它，不要各自判 marker**。
3. **诊断证据要能区分「文件不存在」与「文件被迁移」。** #924 引入的 `no-credential`（以及后来补的
   `root-missing`）就是为此；`skipped-legacy` / `fallback-used` 已随无条件铺底退役。新增状态时 UI 必须同步给出可判读的说明。

### 实测记录（MuMu `127.0.0.1:16544`，`0.14.9-DEV-FAST` / vcode 53，两次独立复现）

```
# 启动前
  files/home/.dsh/settings.yaml                      253 B
  files/home/.dsh/profiles/web/cordis.patch.yml       41 B   # 只有 persona
# 启动后
  files/home/.dsh/settings.yaml                      不存在
  files/home/.dsh/profiles/web/cordis.patch.yml    17173 B   # 引擎重建，含 provider
```
## 工具输出的「通道与类型」也会骗人（PowerShell 实锤）

**实锤（2026-10-30）：** 跑 `node scripts/check-code-map.mjs --refresh-anchor-baseline --force-drift` 想读拒绝原因，写成：

```powershell
node scripts/check-code-map.mjs ... 2>&1 | Select-Object -Last 8 | ForEach-Object { $_.Substring(0, 150) }
```

结果满屏 `InvalidOperation: ... does not contain a method named 'Substring'` —— 因为 node 的 stderr 被 `2>&1` 合流后是 **`ErrorRecord` 对象**，不是字符串。`Select-Object -Last` 也只对**行**有效，对对象流无效。

更坑的是：**过滤后一条目标行都没打出来**，看起来像「守卫没触发」，实际是我的读取方式把输出吞了。为此多花了两轮。

### 正确写法

```powershell
$o = (node script.mjs ... 2>&1 | Out-String)   # 先 Out-String 拍平成文本
$o -split [char]10 | Where-Object { $_ -match 'Refusing|allow' }
```

### 判据（三条）

1. 外部程序输出**先 `Out-String`**，再切分/正则；不要直接对管道结果调字符串方法。
2. `2>&1` 之后拿到的是 `ErrorRecord` 还是 `string`，**取决于有没有 `Out-String`** —— 别假设。
3. **「一条都没匹配到」永远先怀疑读取方式**，再怀疑程序没输出。这和「失败文案被兜底值吞掉」是同一族：真因被工具层的表示形式掩盖了。
## 禁止裸 `splice` 改代码（同一个错犯了三次，升级为硬规则）

### 实锤

| 次 | 场景 | 后果 |
|---|---|---|
| 1 | `NotifyStructureBatch8Test.kt` 冲突按行拼接 | KDoc 与函数体拼断，`SyntaxError` |
| 2 | `EngineManager.kt` 的 `if (hard == null) {` 块 splice 计数错**多留一行** | 花括号不平衡 → 报错出现在 `UpdateManager.kt` / `WatchdogV2.kt`（`Unresolved reference onlineUpdateActive`），极易误判成 main 坏了 |
| 3 | `console.html` 的 `__dshConsoleSetLang` 块实际 **5 行**只 splice 了 **3 行** | 留重复 `applyLang(); };` → 第二个 script 块 `SyntaxError` |

### 四条硬规则

1. **禁止裸 `splice` 改代码** —— 首选锚定**字符串**替换（`old` 含足够前后文保证唯一）；必须按行时，splice 前后**断言首尾行原文**（打印出来对一眼），`n` 从实际读出结果来，**不能凭印象**。
2. **splice 后必跑该语言的语法检查再谈功能验证** —— `node --check`（JS/MJS/内联 script）/ `tsc --noEmit`（TS）/ `:app:compileDebugKotlin`（Kotlin）/ `JSON.parse`。**顺序不能反**：语法都不通过，功能验证的结论没有任何意义。
3. **报错出现在「别的文件」时先怀疑自己刚改的那一块** —— 块界错位的典型形态是「真正出问题的文件一条错都不报，错误全落在下游受害者上」。排查顺序：`git diff` 看自己改的文件有无重复语句头 / 缺失右花括号 → 数括号配平 → **最后**才看别的文件。
4. **临时文件的「写→用→删」必须在同一次成功执行内闭合** —— 删除步骤不能跑在可能失败的使用步骤之后。这叫生命周期问题，不只是脚本问题：任何「生成产物 → 消费产物 → 清理产物」的流程都算（构建、测试夹具、迁移脚本）。

**规则 4 的实锤（同一次会话连栽三次）：**

- 上游那次调用自己先失败（JS 语法错），`_blk.txt` **根本没写出来**；
- 下一条命令是 `node _ins.mjs` 然后 `Remove-Item _blk.txt` —— 脚本因 ENOENT 失败，**但删除照样把原料抹了**；
- 于是下一轮又没有输入，重复失败三次。

做法：小内容直接**内嵌进执行脚本**（不落中间文件）；必须落文件时，`Remove-Item` 放在同一条命令的**最后**且仅在成功分支执行（先判退出码再删）。
## 改 Kotlin 控制流后：先看**本文件**括号平衡，再看别的文件报错

**实锤（2026-10-29，一次误判差点以为 main 坏了）。**

用脚本按行 `splice()` 改 `EngineManager.kt` 的 `if (hard == null) {` 块时，**边界算错多留了一行**，文件里出现两个连续的 `if (hard == null) {` → 花括号不平衡 → 类体提前闭合。

**报错却出现在完全无关的文件里**：

```
e: UpdateManager.kt:160  Unresolved reference 'onlineUpdateActive'
e: WatchdogV2.kt:334     Unresolved reference 'START_COOLDOWN_MS'
```

这些符号本是 `EngineManager` 的成员 —— 类体提前关闭后它们不存在了。**第一反应很容易是「main 编译坏了」，实际是我改的文件少了一个 `}`。**

### 判据（顺序不要反）

1. 先 `git diff origin/main -- <你改的那个文件>`，看有没有**重复的语句头**或**缺失的 `}`**；
2. 再数该文件 `{` / `}` 是否配平；
3. 最后才看别的文件的报错 —— 它们多半是**受害者**，不是病因。

### 顺带：Kotlin 不接受行首 `+`

多行字符串拼接的 `+` 必须写在**上一行行尾**。写成行首会报 `Syntax error: Expecting '->'`。

## 改「门禁自身判据」的 PR：合前必须报批（#826）

**硬规则。** 触及以下任一项即属此列：

- `scripts/check-*.mjs` 的**判据逻辑**（新增 / 放宽 / 收紧断言）；
- 门禁的**白名单 / allowlist**（放行一个原本会被拒的项 —— 白名单正是门禁被削弱的典型入口）；
- `scripts/*-baseline.json` 的**语义内容**。（纯行号重铺的 `*-anchor-baseline.json` 属构建产物，**不算**判据。）

### 合前必须满足两条

1. **负控能变红**：构造一个应被拒的输入，门禁必须 `FAIL`。只证明「加上去就绿了」不算。`--self-test` 要同时有**拒绝例**与**放行例** —— 只测拒绝无法排除「一律拒绝」这种空防线。
2. **描述写清**：修的是哪条假绿 / 修前怎么绿 / 修后怎么红。

### 为什么

门禁是唯一能拦住「看起来绿其实没验」的那层。放宽它而无人复核，等于把后面所有结论的可信度一起降级。

### 实例

- `#844`（`--force-drift`）：两条 DRIFT 自检（重复判红 / 未变不误报）+ 修前 exit 0 / 修后 exit 1 实测；
- `#898`（`#808`/`#810` 负控）：两条各自 revert 验红，且**只红自己那条**；
- `#899`：`FILE_PROVIDER_CALLER_ALLOWLIST` 放行一个调用点 → 所有者具名批准 + 三条条件（精确到 path 前缀 / 负控证明仍会拒 / PR 与发版 notes 写清权限面）。
## debug 包起不来引擎：assets 里三个 gitignored 构建产物必须同版本配对

**实锤（2026-10-29，查了十几轮）。** debug 包装到设备后引擎起不来，UI 只报泛化文案；真因分两层，都藏在 `.gitignore` 里。

### 坑 1：`snapshot.sha256` 与 `snapshot.tar.xz` 必须自洽

`EngineManager.kt:102-140` 的**启动前预检**比的是两个内嵌资产互相自洽（`assets/snapshot.sha256` 的声明值 vs `assets/snapshot.tar.xz` 的实际 sha256），**与 app 版本、引擎版本都无关**。失配时报 `[runtime-unavailable]`。

两者都是构建产物：`.gitignore:6`（tar.xz）与 `.gitignore:12`（sha256）。**不能只链接其中一个**，也不能链接不同版本的一对。

### 坑 2：`plugin-hard-manifest.json` 也必须一起带，且同版本

`.gitignore:14` 忽略它，但 `EngineManager.kt:1461` 的 `PluginMounts.ensureHard(context, PluginMounts.currentFingerprint(context))` **按运行时快照指纹**查这份清单。缺了或版本不符，报 `stage=hard-bundle-selection-unverified`：

```
detail=EngineManager.startEngine() 拒启（未拉起引擎进程）：当前版本 Hard 插件清单缺失或与运行时快照不匹配
```

实测三种配对**全部同一个错**：0.14.10 快照 + 缺清单 / v0.14.9 快照 + 0.14.10 清单 / 0.14.10 快照 + 0.14.10 清单。

### 结论

`installDebug` 出来的包在这套环境里很难过这两道校验。**要跑引擎相关 / UI 级验收，应该用发布链产出的包**（`build-apk-013.ps1 -Fast` 会同时生成快照与 Hard 清单，天然配对），而不是 debug 包。

### worktree 里手动起引擎的最小前提

```powershell
foreach ($f in @('snapshot.tar.xz','snapshot.sha256','plugin-hard-manifest.json')) {
  New-Item -ItemType HardLink -Path "app/src/main/assets/$f" -Target "<用户工作区>/app/src/main/assets/$f"
}
```

三者版本必须一致；混搭比缺失更难查（报错文案完全相同）。

## 合堆叠 PR：下层禁带 --delete-branch

**实锤（2026-10-29）：`#883` 就是这样丢的。**

`#883` 的 base 是 `#882` 的分支（堆叠 PR）。合 `#882` 时带了 `--delete-branch`，GitHub 立刻删掉该分支，**基于它的 `#883` 被连带自动关闭**。之后：

```
gh pr edit 883 --base main   -> Cannot change the base branch of a closed pull request
gh pr reopen 883            -> Could not open the pull request
```

**PR 不可恢复**：内容还在分支上，但该 PR 已成死链。

### 正确顺序

```
1. 合下层 PR（不带 --delete-branch）
2. 把上层 PR 的 base 改成 main（gh pr edit <N> --base main）
3. 等上层 CI 绿后合上层
4. 最后再删各分支
```

### 已经丢了怎么办

用**旧分支**开新 PR（base=main），描述里链回被关闭的原 PR，写清原因与「内容相同」。不要试图 reopen —— GitHub 对 base 分支已删除的 PR 拒绝 reopen。

### 判断能否带 --delete-branch

先查有没有别的开放 PR 以本 PR 的分支为 base（`gh pr list --json baseRefName` 过滤）；有就不能带。

## 解冲突：「保留双方」只对并列追加安全，同结构内部必须内联合并

**实锤两次（2026-10-29，同一个错犯了两遍）：**

| 场景 | 后果 |
|---|---|
| `NotifyStructureBatch8Test.kt`：两侧各加 `@Test`，但冲突块切在**函数体中间** | 「保留双方」把 KDoc 与函数体拼断，`SyntaxError: Expecting an element` |
| `scripts/patches/apply-patches.mjs`：两侧各往**同一个 `IMPLS` 对象**加一条实现 | 「保留双方」并列拼两段，缺收尾 `},`，`SyntaxError: Unexpected token 'const'`（报错落在文件很后面的 `const regIds`，与真正的错点无关） |

### 规则

1. **先判断冲突块在什么结构里**：同一 `{}` / 同一函数体 / 同一数组 / 同一表格 / 独立顶层声明。
2. **并列追加**（数组元素、列表项、表格行、彼此独立的 `@Test` 函数）→ 才能「保留双方」。
3. **同一对象字面量 / 同一语句列表 / 同一函数体内部** → **内联合并**：把两侧成员合进同一个结构的内部，收尾符号只留一份。
4. **解完必须跑结构级检查，不能只看门禁绿**：
   - `node --check` **全部** `.js`/`.mjs`（不是只查改动的那个）；
   - `JSON.parse` 每个改过的 JSON；
   - `tsc --noEmit`（TS 侧）；
   - Kotlin 编译（`:app:compileDebugUnitTestKotlin` 或 `:app:testDebugUnitTest`）；
   - 再跑 `check-code-map`。

**为什么门禁绿不够**：`check-code-map` 只查文档锚点与覆盖，不解析 JS 语法。上面两次都是 `check-code-map` 绿、`node --check` 才红——而且红的位置离真正的错点很远，靠读报错行号找不到根因。

### 附带教训：夹具哈希不要手改

`scripts/check-patch-fixtures.mjs:41` 拿 `manifest.capture.registrySha256` 与 `sha256(registry.json)` 比对。改 registry 后它必然失配——**手改哈希能让它绿，但那只是仪式**：`overlaySha256` / `discoveredTargets` 来自真实构建，新补丁没有对真实字节验证过。正确动作是重新捕获（需真实构建），否则就是假绿。
## 6. 关键实现细节与坑（每次踩坑必须登记）

1. **realpath 前缀混用（B7 运行时表现，已修）**：Android 上 `/data/user/0` 可能是 `/data/data` 的软链——只把「文件侧」realpath 后再与未 realpath 的 ws 比较必拒。修复：`safeResolveInside` **两侧都 realpath**（ws 侧失败按原样参与），symlink 目标按 `dirname(rel)` 解析（`../../LICENSES` 从 `doc/<pkg>/` 出发 = `share/LICENSES`）。**新路径校验代码一律双侧规范化。**
2. **会话 header meta 白名单**：`Session.create(meta)` 的 `origin` 只允许 `"subagent"`——自定义值报 `session header origin must be "subagent"`；只写白名单键（如 `cwd`）。
3. **surface 事件必须带 surfaceOp**：`user/message` 等 surface-eligible 事件 append 需第 3 参 `{surfaceOp:'append'}`，否则 `requires a surfaceOp marker`。
4. **pnpm 是市场安装的硬依赖（已固化进快照构建）**：`dsh plugin add` spawns `pnpm`（apps/cli plugin.ts）；快照缺 pnpm → `pnpm not found on PATH`；且**陈旧 pnpm 状态记录**（base-dsh 里的 `.modules.yaml`/`.pnpm-workspace-state`/`pnpm-lock`）指向旧 store → `ERR_PNPM_UNEXPECTED_STORE`——build-snapshot-013.mjs 已装配 pnpm 10.12.1 standalone（npm tgz + `usr/bin/pnpm` shim）并清理这三种记录。**市场目录里的部分插件（如 humanizer-ru）不在 npm，安装 404 属上游目录数据，不是本链路缺陷。**
5. **快照 node 需要 OPENSSL_CONF**：运行快照内 node 时务必与 UndoGate 同样注入（否则 OpenSSL config error 静默吞 CLI 输出）。
6. **Windows 侧读 WSL 9p 文件 = EACCES**：stage 文件不可直 stat/read；校验类代码走 `--tar`（wsl tar -tvf 带大小）视图；wsl.exe 输出前有 localhost 代理噪音行，解析时过滤。
7. **npm registry 元数据可能缺 dist.sha512**：pnpm tgz 完整性校验「在场则严格，缺席降级警告」。
8. **run-as 引号地狱 / adb 二进制传输**：PowerShell 双引号内 `$var` 本地展开；二进制经 `adb exec-out`/push 传输。
9. **template 字符串反斜杠**（页面注入）：`\n` 双写。
10. **签名一致性**：debug.keystore 固定，否则覆盖安装失败。
11. **CDP 断言注意**：input placeholder 不在 innerText（查 `[placeholder]`）；「live 会话禁止 API prompt」；`session.list` 的 stats 字段（turns/llmMs）判断代理是否真跑。
12. **引擎级 OPENSSL_CONF 曾有缺口（2026-08-24 真机实锤，已修）**：快照 node 编译期硬编码 OpenSSL 配置路径 `/data/data/com.termux/files/usr/etc/tls/openssl.cnf`（app 域不可读）——`shellEnv()` 未注入 OPENSSL_CONF 时，**任何 node/npm 子进程（agent 工具调用）启动即 OpenSSL configuration error 退出**；引擎本体侥幸存活（不触发该初始化的路径）。修复 = `shellEnv()` 加 `OPENSSL_CONF=<usr>/etc/tls/openssl.cnf`（与 UndoGate/AdbState 统一；坑 #5 是本坑在 CLI 面的显式版）。
13. **apt/dpkg 编译期路径（issue #80，2026-08-24 重写）**：apt/apt-get/dpkg 二进制内置 `/data/data/com.termux/files/usr` 编译期路径。`-o Dir::Etc=...` 参数覆盖不了 apt.conf.d 早期扫描（仍报 Permission denied）；**有效方案 = APT_CONFIG 主文件**（build-snapshot-013.mjs 7d 段生成 `usr/etc/apt/apt.conf`，wrapper 统一 `export APT_CONFIG`）——注意 `K='...$B...'` 单引号不展开曾令 wrapper 失效。**dpkg 的 SYSCONFDIR（dpkg.cfg.d 配置目录）无 env 可覆盖**（strings 证实无 DPKG_CONFIG_DIR 变量；`--admindir/--instdir` 不覆盖）→ apt 在线安装 dpkg 阶段受限；`scripts/check-prefix-residue.sh` 设备端自检验证。
14. **配对伪成功防御（2026-08-24 真机实锤）**：`nativeBridge()?.setAdbPair?.()` 可选链在桥缺失/方法缺失时返回 undefined → `ok === false` 恒 false → 前端误报「配对完成」——**显式检查 `typeof b.setAdbPair === 'function'` 且无函数即 throw**。设置页两端口输入框是必经项，用户嫌手动抄录——0.13.0 起端口发现用 **NSD/mDNS**（AdbState.discoverPorts：系统属性直读优先 → `_adb-tls-pairing._tcp`/`_adb-tls-connect._tcp` NSD 发现（5s 超时）→ 手动输入硬回退；盲扫 37000-45999 已剔除，Q17）。
15. **临时工作区面板不可见（issue #60，2026-08-24 已修）**：workspace registry 只从**既有会话 cwd** bootstrap——无会话时「临时工作区」不出现在工作区面板。修复：dsh-android-file-open apply 时 `workspaceRegistry.create(tmpWorkspace(), '临时工作区')`（幂等复用）。TTL 清理（7 天）壳侧 FileIncoming.sweepExpired（启动 + 每次入队前）。
16. **老内核 ES2022 polyfill（issue apk#81/#79）**：华为/荣耀/小米定制 WebView（Chromium<92）缺 `Object.hasOwn`/`Array.at`/`String.at` → 前端加载插件报 "Failed to load plugins"。polyfill 注入点 = `assets/patched/web-frontend-index.html` `<head>` 首个 script 之前（引擎 applyAssetPatch 用它替换内核 index.html）；**升级 dsh 后其模块脚本哈希（index-ClqxG24t.js）须同步更新**。
17. **错位目录（issue #80 P5）**：relocate-snapshot 曾把包内绝对路径 `/data/data/com.termux` 当相对路径搬进 usr 树（`usr/data/data/...`）——纯冗余；构建链 7e 无条件删除 `usr/data`。
18. **debug APK 默认 x86_64 快照（2026-08-24 本日重大事故）**：`app/build.gradle.kts` mergeDebugAssets 注释写死「从 GitHub Releases 下载 snapshot-x86_64.tar.xz 放 assets」→ `app-debug.apk` 内快照是 x86_64；**装到 arm64 真机覆盖终版后引擎崩**：`error: "/data/data/.../usr/bin/node" is for EM_X86_64 (62) instead of EM_AARCH64 (183)`。核对方法：解快照 tar 读 `usr/bin/node` 的 ELF e_machine（62=x86_64，183=arm64），或 `aapt dump badging <apk>` 看 native-code。修复/预防：构建/安装前核对设备 ABI 与快照 ABI；换 arm64 快照须**同时替换** `assets/snapshot.tar.xz` + `snapshot.sha256`（指纹变→refreshSnapshot 全量重解压 2-4 分钟，勿中断）。
19. **cordis.patch.yml 装配缺陷**：基座 cordis.patch.yml 只含 shell-termux/host-web-compat/ui-responsive——0.13.0 新增的 android-bridge/android-manage/android-linux-env/android-file-open/undo-savepoint/marketplace **从不进入快照装配** → 引擎不加载这些插件（`/api/android/file-incoming` 404、ADB 设置项缺失、通知事件桥无宿主）。修复：build-snapshot-013.mjs 7b2 用 `scripts/profile-web.cordis.patch.yml` **权威覆盖**快照内同名文件（缺失即 `process.exit` 拒发）。**注意**：真机热改 cordis.patch.yml 后必须**冷启动 app**（`am force-stop` + start）才重装配——watchdog 热重启引擎不重读 profile（只重跑 node）。
20. **EngineService 挂载缺失**：startEngineService 只在 startEngineFlow 首次轮询成功时调用——**引擎先跑、app 后启动（热启动/恢复）时服务从未启动 → watchdog 缺失 → 通知消费（task-done 标记）/自动回退/唤醒锁全链路失效**。修复：MainActivity `onResume` 幂等 `startEngineService()`。
21. **通知链路三缺（2026-08-24 用户实测「任务完成没通知」根因）**：① 引擎事件桥缺失（前端 showNotification 桥无调用方，F0.3 部分实现=以前未做）——补：dsh-android-bridge 监听 `ctx.on('session/event')` 捕获 `assistant/message` → 写 `files/home/.dsh/.task-done.ndjson` 标记；② WatchdogV2.consumeTaskDoneMarkers 消费标记 → `NotifyCenter.notify`（deepProbe 成功路径顺带；JSON 解析失败会丢通知——务必确保标记是 `JSON.stringify` 合法 JSON）；③ EngineService 必须挂载（见坑 20）。验证：`files/notify-debug.log` 落盘每步（诊断时开）；通知 id=`("dsh-"+category).hashCode() and 0x7fffffff` 稳定正数。
22. **免 hooks 环境 ELF 不可执行**：`adb shell run-as ... /usr/bin/<bin> | head` 会报 `not executable: 64-bit ELF file` / `CANNOT LINK ... library libandroid-support.so not found`——因为 run-as 裸环境无 termux-exec LD_PRELOAD 钩子与 LD_LIBRARY_PATH。**验证快照内二进制必须带全套引擎 env**（`LD_PRELOAD=libtermux-exec-ld-preload.so` + `TERMUX_EXEC__*` + `LD_LIBRARY_PATH` + `OPENSSL_CONF`）。这是「run-as 测出假错误」的常见来源（如 node/npm/adb）。
23. **通知 debug 落盘**：WatchdogV2.consumeTaskDoneMarkers 写了 `files/notify-debug.log`（诊断用，**保留**——是排查通知链路的关键工具）。
24. **adb client 冷启动 server 必败（2026-08-27 真机实锤，已修）**：termux-exec/Linker64 重路由环境下，`adb pair` 首次调用自动起 server（fork-server）时握手坏——client 打印 "* daemon started successfully" 后读不到应答，报 `error: protocol fault (couldn't read status message)`，**配对必失败（用户侧观感"光速报错"）**。对照实验证明：client 直连**已存在**的 server（`adb server nodaemon` 常驻）时 pair/connect 全部正常（同码同端口复刻 2/2 成功）。修复 = AdbState 壳内自管常驻 server（runAdb 前 `ensureAdbServer`：spawn `server nodaemon` + 5037 探测 + 日志落 `files/home/adb-server.log`）+ `retryRunAdb`（protocol fault 时毁 server 重建重试一次）；pair 失败首行错误文本入审计（不含码）。另：discoverPorts 同步 NSD 等待 5s 会卡配对页 UI（bridge 同步调用链）——超时压到 2s + 启动后台预取 + 15s TTL 缓存（`cachedPorts`），bridge 缓存优先。**补锤**：app 域直接 exec app-data ELF 恒 EACCES（error=13，server/client 双双中招，审计 error 字段实锤），spawn 一律走 `spawnAdb`（捕获 Permission denied 降级 `/system/bin/linker64` 加载——EngineManager.startWithArgs 同机制）。
25. **配对码窗口被自家冷启动链耗光（2026-08-27 复盘实锤，三探针 logcat/audit/adb-server 时间线定案，已修 F1+F2+F3+F4）**：系统「使用配对码配对」弹窗的端口仅在弹窗存活期监听；用户点「配对」后壳侧才冷启动（linker64 加载 ~3s + 回收配对后密钥删除触发全新 RSA keygen + 首轮 client 握手竞态必吃 protocol fault 再自愈重建），合计 7 秒以上，拨号时窗口已关 → 恒 `Connection refused`（pairing_client.cpp），用户在系统弹窗上点什么都不救得回来。修复四件套 = **F1 常驻预热**（`AdbState.prewarm`：getAdbState 轮询钩子/onResume 后台线程拉起，60s 节流；**密钥生成移出关键路径**——回收配对会删 `$HOME/.android/adbkey*`，下次任何连接都会重新生成）+ **F2 真实就绪判定**（5037 bind ≠ 可服务：`ensureAdbServer` 放行条件收紧为一次真实 `devices` 客户端往返通过，`serverReady` 标志贯穿 spawn/复用孤儿/self-heal 三路径）+ **F3 结构化配对结果**（`setAdbPair` 返回 JSON `{ok, reason, message}` 替代 Boolean，壳侧 `classifyFailure` 归因 window-closed/protocol-fault/server-not-ready/handshake-timeout 等）+ **F4 前端分流**（AdbAuthSection 轮询不再抹操作报错——双通道 pollError/actionError 且后者留存 15s；失败不清空输入框；文案按 reason 分流，refused 明示「窗口已关闭请重开弹窗」而非误导性「核对 6 位码」）。
26. **vivo SELinux 拒读无线调试属性（2026-08-27 logcat 实锤）**：untrusted_app 读 `service.adb.tls.pairing_port` / `service.adb.tls.port` 触发 `avc denied { read } adbd_prop`——AdbState.discoverPorts 的「系统属性直读」优先路径在 vivo OriginOS 上恒失效（异常路径静默吞掉无感知），实际全靠 NSD/mDNS 兜底。勿据此属性在 vivo 上做正确性假设；后续若在此设备上看到直读成功属 ROM 变更，需回归。
27. **引擎侧页面误调 openNativePath（2026-08-27 记录在案）**：logcat 出现 `dsh-image: openNativePath: not exists: 自动扫描系统无线调试的配对/连接端口…`——引擎 UI 包把按钮 title 文案当路径传给了桥调用。壳侧安全拒绝 no-op 无实害；根因在上游引擎页面包（非本仓库管辖），升级引擎时留意。
28. **dsh-shell run() 返回 CollectedOutput 结构体（2026-08-27 活体插桩实锤，已修）**：`shellFace.run()` 契约返回 `{stdout:{text,truncated,spillPath?}, stderr:{…}, exitCode,…}` 而非字符串（引擎内置 bash 工具经 `streamText(output).text` 同款读取）。插件历史代码 `String(r.stdout)` 直取 → 恒 `"​[object Object]"`：**进程真实执行（审计恒 ok）、模型转录全毁**，并连带 device_info 满屏 `?` 占位（拿乱码 grep MODEL= 零匹配）与 lossless 拒收（可选字段 undefined 成员被引擎整值拒绝）。修复 = `collectText()` 解包 + `pickText()` 类型闸 render（非 string 一律 JSON 转写，杜绝 [object Object] 再入转录）+ 可选成员空串兜底。**伴生雷**：NSD 抓的连接端口随无线调试重启轮换（37575 失联实锤）→ `resolveLivePort()` 配置端口失效即回退 5555。**排障方法论沉淀**：①疑似「改码不改行为」先杀引擎进程再验——`force-stop` 后可能有孤儿 `node -`（linker64 链）幸存占 5037/3080 继续用旧模块（/proc 扫 cmdline 对照注入 mtime）；②设备端插件注入用 base64 分块 `printf %s >> ` 通道（MSYS /tmp 不跨执行块存活，stdin 管道会截断）；③插桩指纹（状态消息缀 ⟪标记⟫）一次往返即可判定加载版本。
29. **引擎会话档位为事件溯源、按会话隔离（2026-08-27 澄清，非缺陷）**：UI 档位选择器写入会话日志 `sandbox/mode` 事件（`effectiveSandboxMode` fold，最后一条生效），重启经重放恢复、两会话互不可见；`session.list` projections.permissions.currentValue 为真值。状态端点显示的 `writeMode=workspace-write` 仅部署默认（装配 yml shell-termux config），工具实际放行以会话档位为准（gateFor→sandboxPolicy.resolve）。勿把部署默认当死锁。
30. **ps1 双 ABI 循环后 assets 停留 x86_64（2026-08-29 实锤，坑 18 现代版）**：build-apk-013.ps1 循环内按 ABI 覆盖 `assets/snapshot.tar.xz`，循环结束留在 x86_64——此后直接 `gradlew assembleDebug` 的 debug 包即 x86 树，装 arm64 真机报 EM_X86_64（本轮已踩）。铁律：真机安装只用 ps1 对应 ABI 命名产物；存疑时 `od -A d -j 18 -N 2 -t u1` 读 node ELF 机器码（183=arm64/62=x86_64）。
31. **force-stop 杀不死 linker64 回退子进程（2026-08-29 vivo 实锤，0.14 修复）**：升级后旧引擎孤儿存活 → 双引擎抢 3080（探活打到旧引擎、新引擎 bind 失败循环；两代 engine.log 交错误导排障）。真机找引擎 `ps -A | grep linker64`（进程名非 node，pidof node 必空）；处置：run-as kill 全部 linker64 → 看门狗 ~7s 自愈。`pkill -f bin.js` 在 vivo 疑似不生效（坑 28 排障方法论①的 /proc cmdline 扫描为可靠手段）。
32. **adb forward 静默失效（2026-08-29 实锤）**：APK 重装/USB 重枚举后宿主 forward 清空 → 宿主探活 000，但设备内正常（用户 WebView 秒起）——「引擎挂了」的判断必须先 `adb forward --list` 再重 forward，否则误诊。
33. **系统 HTTP 代理劫持壳侧本地探针（#118 根因1，2026-09-02 实锤）**：WiFi 配置系统代理时，`HttpURLConnection.openConnection()` 默认走 `ProxySelector` 下发的系统代理 → 把 `127.0.0.1:3080` 的本地请求发给代理网关（回不来本机）→ 探针恒 timeout；而 WebView（Chromium 对 loopback 豁免代理）与 curl（不读系统代理）直连正常 → 「网页能开、app 却判引擎没起来」的矛盾现场。修复 = **壳侧所有本地引擎端口调用一律 `openConnection(Proxy.NO_PROXY)`**（EngineProbe / file-incoming / session.export / session.cancel；UpdateManager 的远程下载**不走** NO_PROXY），且诊断包 probe 字段区分 timeout/refused。
34. **UndoGate.runCli 直接 exec app-data ELF 无 linker64 fallback（#118 根因2，2026-09-02 修）**：`runCli` 直接 `ProcessBuilder` exec `usr/bin/node`（对比 `EngineManager.startWithArgs` 有 `/system/bin/linker64` fallback）——Android 15+ 拒绝直接 exec app-data ELF → error=13 → auto-undo 从未真正执行。修复 = 与 startWithArgs 同款：捕获「Permission denied」降级 `linker64` 加载（`build` 复用 shellEnv/OPENSSL_CONF/redirectErrorStream）。
35. **requestLegacyExternalStorage 对 targetSdk≥30 应用无效（#120/MT 调研，2026-09-02 实锤）**：该 flag 仅对「targetSdk≤29 + 运行在 Android 10」生效；targetSdk≥30（含 34）应用即使运行在 Android 10 设备上 flag 也被忽略（SO 63365334 / cgeo #10386 / 小米适配指南多源实锤）→ Android 10 上 SAF 树授权不解锁 FUSE 原始路径、bash 走不了 ContentResolver → 非 root 下「读用户任意目录作工作区」不可达成。落地：SDK 26-28（无分区存储）运行时 READ/WRITE 权限放行；SDK 29 保留拒绝但显式 reason（`__dsh_pick_refused__:android-10`）而非伪装取消；SDK 30+ 维持 All Files Access。
36. **自包含内置子仓副本必须与协调仓同版（2026-09-02 实锤）**：本仓库是**云端自包含构建宿主**（`.github/workflows/build-apk.yml` 依赖 `$GITHUB_WORKSPACE`=本仓库，不签协调私库），仓库内自带整套子仓副本（`dsh-shell-termux`、`dsh-client-ui-responsive`、`dsh-host-web-compat`、`plugins/dsh-android-*`）。**协调仓改动这些子仓的源码或 bump 版本后，必须把产物同步进本仓库对应子目录（src + package.json + lib/），否则自包含链（云端构建 + `gradlew assembleDebug` 直打）注入的是旧副本**——设备上表现「悬浮球开关消失 / ADB 面板缺失 / #120 拒绝信号缺席 / 配置导入导出按钮消失」这类**功能性缺失但编译通过**的幽灵缺陷。0.13.2 实测：协调仓 ui-responsive 0.1.11 含悬浮球开关、apk 仓副本 0.1.9 无它（DevSection 少了 W7 悬浮球开关行 + 配置导入导出块）；host-web-compat 0.1.8 vs 0.1.6（#120 拒绝信号缺席）。**教训：凡协调仓动了这三个独立子仓/bridge/manage，发布前必须比对两个仓库的 package.json version + 抽验 apk 仓副本 lib/client.js 关键字符串（如「悬浮球」），不一致即用 robocopy 从协调仓同步**（`robocopy "<协调仓子仓>" "<本仓\<同名子目录>" /E /XD .git node_modules /XF *.tgz`，lib/ 必须一并拷入——自包含链不对这些子仓执行 npm build）。
37. **快照刷新中途杀进程 → 看门狗拿半解压运行时拉引擎 → 用户 settings 被剪（2026-09-05 三重实锤）**：① refreshSnapshot 全量解压在模拟器实测 **~8 分钟**（44805 文件；流式逐文件覆盖——「bridge mtime 已新」≠ 完成，**唯一完成标志 = `.snapshot-fingerprint` 翻转新值 + `.dsh-backup` 消失**，中途抽验必误判）；② 解压中 force-stop → 无闸门的看门狗 5s 一拍用「半新半旧运行时」spawn 引擎（12:45:26 补丁日志实证）→ 混合态引擎的 settings 归一化把 `llm-pi-ai.providers`（**用户自定义供应商 Hy3/opencode-go 挂此**）剪成出厂空模板，且后续刷新备份忠实保留损坏结果；③ 恢复通道 = `undo-snapshots/auto/<最后好版本>/home-settings.yaml` 拷回 `.dsh/settings.yaml` + 重启（.credentials.yaml 的 apiKeyEnv 引用未受损）。**修复**：`EngineManager.snapshotRefreshing` companion 级 @Volatile 闸门（MainActivity/EngineService 各持实例字段互不可见，同 STARTING CAS 道理），刷新期 startEngine 直接跳过、finally 清标志。**升级/排障铁律：装新包触发重解压期间，禁 force-stop、禁拔 USB、禁 adb reboot（协调仓雷点 1 同源）。**

38. **rc.2 锁定型运行时补丁在引擎升级时抹掉新引擎代码（0.13.3 模拟器实锤，prompt 链阻断）**：assets/patched 的 session-persistence-jsonl/attachment-local 等是 0.1.1-rc.2 原版整文件（无 delta），0.1.2-rc.1 引擎启动前 applyRuntimePatches 整文件覆盖 → 新代码被旧版回退（persistence.borrowSession is not a function → 一切会话写入/发送全断）。**修复/约定**：升级引擎时逐补丁核对上游是否原生覆盖（能退役则退役——fs-local/primitives 已退役）；重出 asset 必须从新版本包文件改起（RUNTIME-PATCHES.md §3-2）；本次重出 SPJ/ATT 的最小 delta = link(2) 失败 EACCES/EPERM/ENOTSUP → rename 回退（grep "rebuild-runtime-patches" 见协调仓 .tmp-upgrade 备忘）。grep `borrowSession`。
39. **rc.1 loader module table 不再应答 client-runtime require（store-rehome 落地）**：上游把 store 引擎迁到 @deepseek-ai/dsh-client-store（web dist 内联 + Module table 命名空间），ui-responsive 构建预设的 RUNTIME_STORE_EXEMPTION（require("@deepseek-ai/dsh-client-runtime/client") external）在新 loader 上必炸——"missed the module table — build-time externals drift"，boot 即 Failed to load plugins。**修复**：源码 import 迁到 client-store；构建预设 CLIENT_EXTERNALS 移除豁免、INLINE_SAFE 加 client-store（内联，官方 ui-layout 同款）；ClientContext 类型改用 cordis Context；自备 slots-augment.d.ts（SlotMap root / GlobalStandardProps.useSessions / Context.slots-sessions 增强抄自 runtime rc.2 types）。grep `store-rehome`。
40. **npm arborist 对复杂 peer 树 + 精确 pin 会崩（spec undefined）**：ui-responsive 升 cordis 4.0.2 + client-store rc.1 后，npm install 带包参数崩（Cannot read properties of undefined (reading 'spec')）；且半装 node_modules 会让 "up to date" 谎报。**处置**：删 node_modules + package-lock 全新 install --legacy-peer-deps；peer cordis 从精确 4.0.1 放宽到 ^4.0.2；装完必须回读 node_modules/<pkg>/package.json 验证版本（npm "up to date" 不代表真装）。grep `legacy-peer-deps`。
41. **overlay 登记表漏项（primitives 缺席 rc.1 升级）**：engine-overlay.json 生成以 research 的 196 包清单为主循环——@deepseek-ai/dsh-client-ui-primitives 在旧树但不在清单 → 未覆盖留在 rc.2。**修复/约定**：登记表必须与基座树全量对账（.tmp-upgrade/audit-manifest.mjs：base-nm-paths 逐包 vs manifest ∪ keepUnpublished，未覆盖即查 npm）；发现 npm 有新版即补登记+拉 tgz。grep `audit-manifest`。
42. **run-as 的权限视图不代表引擎运行时**（Android 15 模拟器实测）：appops MANAGE_EXTERNAL_STORAGE allow 后 run-as cat /storage/emulated/0 仍 Permission denied（run-as/FUSE 评估差异）——引擎进程（同 uid 真实运行）实测可读（AI 轮 read 工具逐字读回）。验证权限问题必须走引擎运行时（会话轮/工具），不能只信 run-as。grep `run-as`。
43. **AppFrame 白屏静默挂起：create 循环 + rc.1 session-scope 严格绑定（0.13.3，两轮定位，已修）**：
（原以「坑 43 修复记录」附录形态追加，2026-09-12 归位为编号条目，正文未改。）

**第二轮定位（原「43 续」）：白屏静默挂起的真因与修复**：

首轮定位到「create 循环静默挂起」后，用 **Runtime.enable + dist 插桩**（设备侧 python 给 index-Df-65__b.js 的 boot await 链插 console.log）拿到完整时序：**50 个 entries 全部 created、r5-pluginboot-done、mount-effect、r6-mounted 全部触达——boot 管线本身是通的**。真因在 mount 后的 **React 渲染错误**：`Error: strict session slot 'details' rendered without a scope binding`（console error，0.13.2 时代无此强制）。

**根因**：rc.1 对 session-scope 槽（details 等）加了**严格 scope binding 强制**——session-scope 槽必须包在框架注入的 `<SessionProvider>` 里渲染（官方 ui-layout AppFrame 的写法：`jsx(SessionProvider, { children: renderSlot("details", {}) })`，SessionProvider 从 AppFrameProps 解构）。我们 rc.2 时代的 AppFrame 直接裸渲染 `renderSlot('details')` → 渲染期 throw → React 卸载整树 → root 空、且 React 渲染错误不进 Runtime.consoleAPICalled（error boundary 前抛出）→ **零 console 静默白屏**。

**修复**：AppFrame.tsx 三处——① 解构加 `SessionProvider`；② 桌面形态 `DetailsColumn` 内包 `<SessionProvider>{renderSlot('details')}</SessionProvider>`；③ 移动形态 bottom sheet 同款。conversation 是 session-maybe scope（无需 binding）；sidebar 是 root scope。

**定位方法论（可复用）**：
1. `Runtime.consoleAPICalled` 事件**必须先发 `Runtime.enable`** 才投递——没 enable 时「零 console」是探针假象（本坑第一轮误判「静默」的根因之一）。
2. 设备侧 python 给 minified bundle 插桩（boot await 链插 console.log）+ push + run-as（带全套引擎 env，坑 22）+ 重启引擎（内存中的旧 bundle 不会自动换）→ CDP reload 读日志——黑盒时序一步到位。
3. 服务器内存 serve：combo bundle 从 flush 时内存 responses 出（非磁盘直读），**改 dist 文件后必须重启引擎**才生效。

**验证**：SessionProvider 修复 + 第 6 次装机解压后——rootLen=411682、零 error、composer（contenteditable）在场、截图实证完整 UI（Hy3 选择器/会话历史/悬浮球全部在场）、session/create+list+prompt 新 wire 全 PASS。

44. **WSL 9p 挂载 chmod 无效 → 归档权限归一化只能在重打包层做（2026-09-08 实测）**：`/mnt/d` 是 9p 挂载且未启用 metadata，`chmod 600` 后 `stat` 仍 777、`tar -tvf` 记录 777（实测探针目录）。因此「归档前 chmod 整棵树」在 Windows 侧是**无效步骤**（白走 6 万文件），快照 tar 的权限只能靠**流式重打包**修正——唯一权威落点 = `scripts/inject-all.py`（重写每个成员：ELF/shebang=0700、数据文件=0600、目录=0700），门禁 `scripts/check-snapshot-file-modes.mjs` 校验注入后快照（= APK 内嵌 + 发布资产同源）。`build-snapshot-013.mjs` 8a3 步已删除并注明原因；`build-apk-013.ps1` 的 `-SkipInject` dev 档跳过该门禁（警告不拒打包）。grep `check-snapshot-file-modes`。

45. **快照含绝对符号链接（9 个 applet 指向 `files/usr/...`）→ 暂存解压必须放行 runtimeRoot 内的绝对目标（2026-09-08 实测）**：final 快照 1989 个符号链接中 554 个是绝对目标——545 个 Termux 残留（`/data/data/com.termux/...`，应拒）与 **9 个指向本应用运行时根**（`/data/user/0/com.dsharnessmobile.shell/files/usr/bin/{editor,ex,nc,pager,vi,view,vim,vimdiff,vimtutor}` → `libexec/{busybox,vim}/*`、`bin/more`；设备实测这 9 条在场）。旧解压器只在 `dest`（当时 = filesDir）内放行，**暂存目录解压（`.snapshot-stage`）会把它们全部静默丢弃** → applet 缺失。修复：`SnapshotExtractor.extract(..., runtimeRoot = context.filesDir)`，绝对目标只要落在 runtimeRoot 内即放行（交换后正是正确路径）；相对链接仍须落在解压根内，Termux 残留与 `../` 逃逸照旧拒绝。在线更新路径（UpdateManager，dest=update-stage）同款受益——此前同样在静默丢链。回归验证：装机后 `run-as ... ls -l files/usr/bin/more` 应见绝对链接。grep `isLinkTargetAllowed`。
46. **无障碍通道的两条「僵尸」陷阱（2026-09-10 模拟器实测）**：① **prefs 僵尸 a11yEnabled**——`am force-stop` 杀进程时 `onDestroy/onUnbind` 不保证执行，`dsh-adb.xml` 里的 `a11yEnabled=true` 会留在原地，而系统已解绑服务；引擎若只读该标记就会把请求投进队列后无人取活（表现为工具 8s 超时）。修复：引擎侧 `a11yEnabled()` = prefs 标记 **且** 队列轮询心跳新鲜（`ControlQueue.pollAgeMs() < 20s`，壳侧长轮询每次调用即刷新 `lastTakeAt`）。② **重启后服务不解绑但也不重连**——force-stop + 重新 `am start` 后必须重新 `settings put secure enabled_accessibility_services ...`（实测 `settings get` 返回 null），否则 `dumpsys accessibility` 的 `Bound services:{}` 为空。排障顺序：`dumpsys accessibility | grep -A2 "Bound services"` → prefs → 队列 `lastTakeAt`。grep `pollAgeMs`。

47. **门禁顺序错位会让新通道永远不可达（用户当场指出的设计缺陷，2026-09-10）**：把无障碍后端接进工具层后，如果 `gateFor()` 仍然只认 ADB 三道人门，工具会先被 ADB 门拒绝——a11y 分支永远走不到（实测：AI 拿到的一律是「请在开发者选项 → 无线调试 配对」）。修复原则（PRD §3.3 B3）：**两条通道等价、无障碍优先**——`gateFor` = a11y 在线 **或** ADB 门齐备，`ControlPolicy.decideControl(op)` 再决定后端；会话档位 `danger-full-access` 对两者同等要求。设置页也必须同步（无障碍为主入口 + 官方 Intent 跳系统设置 + Android 13 受限设置一键解锁，ADB 折叠为高级/脚本面），否则「改了后端没改授权面」等于没改。grep `decideControl`。

48. **`settings.describe(options)` 的 options 被实现忽略（0.13.5 引擎侧踩坑，影响所有读其它命名空间的插件）**：`ctx.settings.describe({namespaces:['llm-pi-ai']})` **不会**按命名空间过滤，返回全部注册命名空间且顺序即注册顺序——取 `[0]` 很可能拿到 `llm-deepseek`，于是自定义路由永远查不到（表现为能力自动补全静默不写回）。正确写法：`.find(d => d.ns === 'llm-pi-ai')`。同族坑：未 `inject` 的服务直接读属性会抛 `cannot get property "credentials" without inject`——可选服务一律走 `ctx.get(name)`。grep `describe(options)`。

49. **inset 通道只做了一半：没有 top 通道 → 关闭沉浸式后顶栏/设置页头被状态栏压住（#135，2026-09-10 模拟器实证）**：`WindowCompat.setDecorFitsSystemWindows(window, false)` 让页面铺满全屏，但 `MainActivity` 的 insets 监听**只缓存 bottom/mandatoryGestures/ime 并推给页面**，`bars.top` 仅用于引导页 padding；同时 Android WebView 实测 `env(safe-area-inset-top) = 0`，于是状态栏可见时（沉浸式关闭）topbar 矩形 `y=0 h=61` 的顶部 16px 与设置面板 nav（`y=12`）都落在状态栏（48 物理 px = 24 CSS px）下面。修复：insets 监听补 `webSystemTopInset = pxToCssPx(max(bars.top, displayCutout.top))` → `pushWebInsets` 推 `--dsh-android-system-top`（状态栏隐藏时 `bars.top=0`，开关天然自洽）；注入层 `.mobileFrame` 定义 `--dsh-mobile-top-inset = max(env(safe-area-inset-top), var(--dsh-android-system-top))`，topbar/抽屉/设置面板/轨迹面板/开发者弹层消费。注意设置面板是被 fixed 遮罩**居中**的，改高度会把头部推回状态栏下——正确做法是 `box-sizing: border-box` + `padding-top`。grep `webSystemTopInset`。

50. **弹出面板几何：宽度上限打在内层滚动容器上 = 卡片留空条 + 滚动条悬空（#135，CDP 实测）**：斜杠菜单 DOM 是「卡片 `[class*=_menu]`（背景/圆角/阴影）> 滚动容器 `[role=listbox]`」，壳侧历史注入脚本的 `[role="listbox"],[role="menu"]{max-width:min(92vw,340px)!important}` 只命中内层 → 卡片仍 410px、内容 340px（实测 `x=16 w=410` vs `x=20 w=340`），右侧 70px 空条、滚动条落在离卡片右缘 70px 处。模型菜单另有 `right:0 + width:max-content`，以触发器为基准 → 360px 视口下左缘 -84px，模型名丢前缀。修复：注入层 `ComposerPopupGuard` 按**实测矩形**写 `--dsh-mobile-popup-max-width`（卡片与滚动容器同值）+ `--dsh-mobile-popup-shift`（水平钳制，`[data-dsh-popup]` 上 translateX）+ 高度上限；按 `data-*` 锚点与测量工作，上游 CSS Module 改名不回归。grep `ComposerPopupGuard`。

51. **无障碍截屏落应用私有目录 → 引擎 read_image 打不开；且多花一轮（#127，2026-09-10）**：`DeviceControlService.handleScreenshot` 原写 `filesDir/control-shots/`，该目录不在引擎可读根内（引擎侧报 `EACCES: open '/data/user/0'`）。修复：改写 `files/home/tmp/dsh-tmp/`（= `EngineManager` 给引擎的 `TMPDIR`，与管理插件 ADB 截图落地同源）+ 目录 LRU 兜底保留 8 份；工具层 `android_screenshot` 读字节 → `attachments.saveImage` → **结果内联图像块 → 立即删除临时文件**（模型不再需要额外一轮 `read_image`，零残留）；路由不支持图像/附件缺失/超上限时回退返回路径。grep `inlineShot`。

52. **点击无生效校验（#129）→ 新增便宜 `state` op**：`AccessibilityService` 的窗口/内容/滚动事件已维护 `invalidated` 标记与快照代次 `generation`，但只在 dump 时暴露。修复：新增 `state` op 返回 `{gen, invalidated, enabled}`（**不建树**），`android_ui_click` 点后 260ms 读一次并回报「已生效/未观察到变化」；同时把 `ACTION_CLICK` 的节点中心 / 手势落点回填到 `x/y`（此前 a11y 归一化路径恒返回 0）。新增 op 必须同时进引擎侧 `ControlOp` 与 `A11Y_OPS`（坑 47 同族）。grep `handleState`。

53. **悬浮球完成态脱节（#133）**：`api-session/status running=false` 只重置 `sessionBusy/toolCount`，**不清该会话的待答/待审批项** → `pendingKind` 仍派生为 question/approval，球停在琥珀「等待你的回答…」且面板不收。修复：完成事件调用 `OverlayPanel.dropPendingFor(agentId)` 丢弃该会话 pending，并按 `overlay_display/auto_collapse_on_done`（默认开）自动收起面板——**有未提交草稿时不收**。grep `dropPendingFor`。

54. **目录同名模型跨厂商方言不一致 → 写入 reasoningEfforts 会让请求被网关拒（#134，独立排查）**：`dsh-model-capability` 从引擎目录按模型 id 取 `thinkingLevelMap` 写 `reasoningEfforts`，但**不写配套的 `compat.thinkingFormat`**；pi-ai 便按探测默认方言（未知 baseURL → `openai`）发送 `reasoning_effort`，真实厂商方言（如 zai）不同的网关可能直接 400，且档位持久化在 `agent-default-model` 被新会话继承。修复（0.2.1）：方言键改用**严格口径**——只要有目录声明了而另一些没声明即视为「方言不明」→ 跳过 `reasoningEfforts` 写入并记冲突；统一时连同 `compat.thinkingFormat/supportsReasoningEffort/maxTokensField` 一起写。grep `pickDialect`。

55. **历史编号保留（内容不可还原）**：该编号由 0.13.5/0.13.6 的更新记录行引用（"新增坑 55-57"），但正文从未落到本文件；`docs/AGENTS/changelog-archive.md` 现存最早条目仅到 0.13.2-preview（2026-08-31），无法还原。按"不重编号"纪律保留该号占位；
如需补正文，从 0.13.6 的认证台账 `docs/AGENTS/0.13.6-CERTIFICATION.md` 与当期 PR 描述回溯（登记义务：找到即回填本条）。
56. **历史编号保留（内容不可还原）**：同坑 55——0.13.5/0.13.6 更新记录行引用的编号，正文不在库内、archive 无对应版本行。保留占位，勿重编号。
57. **历史编号保留（内容不可还原）**：同坑 55——0.13.5/0.13.6 更新记录行引用的编号，正文不在库内、archive 无对应版本行。保留占位，勿重编号。
58. **0.1.5 起 ui-layout 不能禁用（2026-09-10，追上游）**：上游把 `ui-layout` 变成布局服务中枢（`ctx.layout` 五方法、键控 `main` 槽、`provideRoot({hooks:{panelInfo}})`、`layoutInfo` 八字段）。profile patch 若仍 `- id: ui-layout / disabled: true`（0.1.2 时代为换自研 AppFrame 而设），`ui-conversation` 注册不进 `main`、`ui-sidebar-right` 注入不到 `rightbar`、`SidebarRoot` 读不到 `usePanelInfo` → **会话与左栏一起消失**。修复：删除该 disabled 条目，注入层改「移动适配层」（0.2.0 起不再注册 root 槽、也不再 `provide('layout')`——重复 provide 会整链失败，同 directory-picker 事故）。

59. **手机形态不能再锚 `[data-mobile]`（注入层 0.2.0）**：旧 AppFrame fork 自带 `[data-mobile]`/`[data-mobile-topbar]`；去 fork 后这些属性不复存在，样式会静默失效（弹出面板越界、设置页窄条、轨迹详情被遮）。现由 `mobile/form-marker.ts` 发布 `html[data-dsh-mobile-form]`（镜像 `(max-width:767px)`）、`[data-dsh-frame]`（由上游 `[data-rightbar-col]` 反查）、`html[data-dsh-modal-open]`、`[data-dsh-settings-dialog]`；顶栏为 `[data-dsh-mobile-topbar]`。改动样式前先 grep 这五个锚点。

60. **原生「打开方式」两条出口与白名单（0.13.7）**：`PathOpen.openChooser` 与 `FileIncoming.openWithExternalReader` 共用 `FileIncoming.isReaderAllowed`（file_paths.xml 同一映射面）；目录主候选固定 `ACTION_OPEN_DOCUMENT_TREE`（FileProvider 目录 URI 多数文件管理器不可枚举），MT 管理器等按包名进「初始意图」——装了才出现，未装不臆造。返回 `{"ok",reason?}`，页面按 reason 分流文案，绝不静默（`no-handler` 弹提示）。

61. **polyfill 片段共用一个 `<script>`：一个片段语法错误 = 整块 polyfill 静默全灭（0.13.7 模拟器实锤，排查花掉一整轮）**：`dsh-host-web-compat` 的 `POLYFILLS` 数组原来用 `join('')` 拼进同一个 script 元素——Set 集合方法片段以表达式 `})()` 结尾（**没有分号**），紧接着的下一段以 `if (` 开头，两段贴成 `})()if(` → 解析器拒绝**整个 script 元素**（`Unexpected token 'if'`）→ 页面上 `typeof Iterator === 'undefined'`、`Promise.withResolvers` 也没了，上游 0.1.5 客户端包 import 期直接 `Iterator is not defined`（表现为 "Failed to load plugins"，截图见 `.deploy-tmp/0137/now-01.png`）；而**服务出去的 HTML 里片段文本一个不少**，所以 `grep` 类检查全绿，检查脚本用的「`ES2024/2025 builtins`」标记还只是插件源码里的 JS 注释（根本不会出现在页面），假绿 + 假红线同时误导。**防线（三层）**：① 装配规则 `POLYFILL_SCRIPT_BODY` 对每段补 `;` 并用换行分隔；② `apply()` 装载期对装配结果逐段 `new Function` 解析断言，失败直接抛（`host-web-compat: polyfill injection does not parse: …`）；③ 门禁 `node dsh-host-web-compat/scripts/smoke-injections.mjs`（桩 cordis 真装配 + 逐段解析 + 页面标记）+ 设备侧 `scripts/verify-webview-015.mjs` 的「全部内联脚本可解析 / polyfill 活性」断言。**教训：注入类缺陷只能按「装配后能不能解析/能不能用」判，不能按文本在场判。** grep `POLYFILL_SCRIPT_BODY`。

62. **孤儿写锁会让引擎永久起不来（Android 没有 operator）→ F4 引擎树补丁（0.13.7）**：`dsh-atomic-write.withFileLock` 用 `wx` 建 `<file>.lock`（内容 = 持有者 pid），只在 `finally` 里 `rm`。进程被硬杀（用户划掉应用 / 系统 OOM / `am force-stop` / 看门狗重启）时 finally 不执行 → 锁永久残留 → 之后每次写该文件都等到 deadline 抛 `atomic-write: timed out waiting for the writer lock at …/.credentials.yaml.lock`，**引擎 boot 直接失败**（实测现场：重复引擎进程被清掉后仍起不来，只因这一颗残留锁）。上游注释明写「contender never removes an existing lock … orphan recovery is an operator action」——桌面/服务器有位运维能删锁，Android 应用私有目录（`/data/data/<pkg>/…`）用户无任何可达手段。补丁 `atomic-stale-lock-F4`（scope=engine）在超时点做**一次**受控回收：锁记录的 pid 已消失（`process.kill(pid,0)` 得 ESRCH；EPERM 视为存活）且锁内容二次核验一致才删；读数失败/非 pid/不一致/任何异常一律不动锁（退回上游等待-超时语义）。行为回归 `node scripts/patches/tests/atomic-stale-lock.test.mjs`。排障配套：**同一时刻只许一个引擎进程**（重复进程既制造锁争用也污染 `dsh web:` banner 判读），现场先 `ps -A | grep -E 'linker|node'` 清干净再起。grep `recoverStaleLock`。

63. **`inject-snapshot.py` 只替换快照内已存在的成员——给已有插件包「加新文件」不会进快照（幽灵缺陷温床）**：注入器按 tar 成员逐个判定（`member.isfile() and is_injectable(...)` → 用本地内容替换），只有**整包都不在快照里**时才走 `need_add` 全量新增（`scripts/inject-snapshot.py` 第 90-121 行）。因此「在 `dsh-host-web-compat/lib/` 里新加一个模块文件」这类改动，release 快照里**不会出现该文件**（本地跑得通、设备上 `Cannot find module`；0.13.7 处理 polyfill 缺陷时刻意把修复留在 `lib/index.js` 内就是为了避开这条）。需要新增文件时：要么确认该包整包走 add 路径，要么改注入器补「本地有、tar 内无 → 追加成员」的分支，并**在设备上 `ls` 该文件复核**。grep `need_add`。

61 续（同日第二层，同一入口）：**Iterator 垫片必须长成构造器形状，否则 pdfjs 把整树打挂**。清掉「Iterator is not defined」之后，`ui-sidebar-documentpreview` 的 combo 包仍在 import 期抛 `Cannot read properties of undefined (reading 'join')`。定位方式（可复用）：CDP `Debugger.setPauseOnExceptions: all` 暂停在抛点 + `Debugger.getScriptSource` 取源码行——出错行是 pdfjs 的 `if (typeof Iterator.prototype.join !== "function") Iterator.prototype.join = ...`：真 `Iterator` 是构造器且 `.prototype === %IteratorPrototype%`，而第一版垫片是裸对象 `{from}`（`Iterator.prototype` 为 undefined）→ 守卫行即抛，loader 记 `failed to import loader entry ...` → 整树 Failed to load plugins。修复：垫片改成 `function Iterator(){throw new TypeError(...)}` + `from` + `Object.defineProperty(ctor,'prototype',{value:proto})`（proto 仍是打过助手的 %IteratorPrototype%）；同时 `box()` 包装器必须 `Object.create(proto)` 而不是裸对象，否则链式助手 `iter.map(f).toArray()` 全断（真机断言当时报 `toArray is not a function`）。两道回归都进了 `dsh-host-web-compat/scripts/smoke-injections.mjs`：在 `node:vm` 里先删掉 Iterator 全局**和**原生助手方法（如实模拟 Chromium 110）再跑垫片，然后执行 pdfjs 的守卫行与 `Iterator.from([1,2]).map(...).toArray()`。**教训：垫片要按「真实现的结构」补（构造器 + prototype + 继承链），只补名字不够。**

64. **运行时补丁不得引用引擎构建产物（bundle hash）**：`adaptIndexHashes` 用 `-([A-Za-z0-9]{8})\.(js|css)` 抓引擎
    `dist/index.html` 的 bundle 名，而 npm 现包的 hash 已经是 `index-Df-65__b.js` 这种（带 `-`、9 字符）——正则匹配不上就
    「原样返回」，patched 模板的旧引用被整文件写回 → 页面引到不存在的 bundle（白屏）。结论：这类补丁的生命周期跟着上游构建走，
    要么不写，要么写就得随每次引擎升级核对（0.13.7fx-1 直接退役 `web-frontend-index.html`，见 RUNTIME-PATCHES §8）。

65. **Android 应用进程的 cwd 是 `/`，而引擎拿它当默认值**：`SessionCommandController(ctx, agents, process.cwd())` 把
    `process.cwd()` 当「未指定工作区」会话的 cwd；`file-reference-local` 在会话无 cwd 时也回退到同一个进程目录。
    壳侧不设工作目录 → 新会话 cwd=`/` → `@` 菜单列的是设备根目录（acct/apex/cache…），用户看到「@文件功能无法使用」
    （apk #150/#144）。修复：`ProcessBuilder.directory(应用工作区根)`（0.13.7fx-1，EngineManager.workspaceRootDir）。
    同一族的坑：任何「上游拿 process.cwd() 兜底」的地方在 Android 上都会落到 `/`。

66. **Android 应用域禁 `link(2)`：补丁必须清点目标文件的全部 link 站点，不能只补历史锚点**：
    0.13.7 追上游 0.1.5 后，运行期 asset `session-persistence-jsonl-index.js` 只给 `materialize` 路径
    （`lib/index.js:2973`）补了 `EACCES → rename` 回退，漏了 `publishCurrentExclusive()`（:2021/:2032）——
    而后者正是 `v0→v3` 会话迁移的必经路径，结果是**升级前写入的会话全部打不开**（apk #154，贡献者定位）。
    修复：asset 从 0.1.5 包重出（两处都补）、新增构建期补丁 `spj-migration-link-F5`、门禁断言「两处标记都在」、
    并加行为回归 `scripts/patches/tests/spj-migration-link-f5.test.mjs`（桩 fs 让 link 抛 EACCES → 断言 rename 生效）。
    回退必须用**模块顶层导入的 `rename`**：`internals.fs`（defaultFileSystem）只暴露 open/readFile/readdir/stat/lstat/link/rm，
    `internals.fs.rename` 会 `TypeError`（贡献者在 PR #156 里实测记录）。同类站点清点义务适用于所有 fs 原语回退补丁。

67. **文件名净化把 `..` 当「非法字符」处理是无效防线（#177 实锤，0.13.8 修复）**：`sanitizeName`
    旧版只替换 `?*|:"<>` 与控制符，字符类无 `/`、无 `\`、无点——而 `..` 不是非法字符而是**路径语义
    token**：外部 ContentProvider 完全可控 DISPLAY_NAME（`../../../../pwn.txt`），净化后原样落
    `File(dir, name)`，上溯 5 级 = 应用私有数据目录根（任意新建，已存在文件因 uniqueName 的
    exists() 检查不被覆盖）。根因 = validate() 守 URI、sanitizeName() 守字符集，**拼好的最终
    落点无人校验**。修复 = ① sanitizeName 白名单化（`/` `\` → `_`、`\.{2,}` 折叠、百分号解码
    先行、去首尾点）；② copyIn 落点走 safeTarget canonical 归属断言（写前+写后，双侧
    canonical 化——Android 把 `/data/user/0` 解析为 `/data/data`，只做一侧会永远拒绝），fail-closed。
    铁律：凡「外部字符串 → 落盘路径」一律过 safeTarget 同型守门，新增出口先查本坑。

68. **部署默认写面档位不是能力门（#172 实锤，0.13.8 修复）**：`dsh-android-bridge` 的
    `gateFor/gateFacts/controlDecision` 三处曾叠 `&& st.tier !== 'T0'`——出厂装配
    `writeMode: workspace-write`（`scripts/profile-web.cordis.patch.yml` 的 `shell-termux.config` 段）使 `tier` 恒 T0，
    ADB 通道**恒判未就绪**（`android_adb_shell_exec` 永不返回 via:'adb'），且设置页显示
    「未授权（T0）」——坑 29「勿把部署默认当死锁」的活体复刻。修复 = 三处删 tier 条件，
    能力门 = 引擎级三道门 + 会话档位实时 resolve；`tier` 降级为部署视图字段
    （AdbAuthSection 的「已授权」改按三道门，linux-env 的 adbTier 文案标注「档位视图」）。
    铁律：门禁判定只允许「设备全局事实 + 会话实时档位」，任何部署常量进判定即缺陷。

69. **往 profile patch 挂「上游已挂」的包 = 整棵插件树加载失败（0.13.8 批 F/P2-14 实锤）**：
    按设计文档把 `@deepseek-ai/dsh-spill-local` + `dsh-spill-policy` 以 `- insert:` 挂进
    `scripts/profile-web.cordis.patch.yml` 后，设备上引擎起不来，日志真因：
    `dsh: plugin tree failed to load: failed to apply loader entry include (cordis:include):
    duplicate loader entry id: spill-local`。即**上游 host 组合默认已经挂了 spill 子系统**
    （所以「已装未挂」的推断是错的——overlay manifest 只说明包在快照里，不代表没挂）。
    代价是整棵树加载失败，不是单插件降级。铁律：新增 `- insert:` 前先确认 row id 在上游
    组合/预置里不存在；挂载失败先看 duplicate id，再谈配置。
70. **profile patch 的合并语义是「按 id 只增不删」——错误的 row 会永久留在设备上（0.13.8 实锤）**：
    坑 69 的 spill 行写进 `home/.dsh/profiles/web/cordis.patch.yml` 后，**改回代码 + 重装 APK
    + 重解压快照都没能删掉它**（实测：重装后该文件仍是旧的含 spill 版本，引擎持续起不来）。
    根因是快照事务的 profiles 分区合并对 `cordis.patch.yml` 按 id 合并（0.13.8 B345 批
    `SnapshotTransaction.mergePatchYamlById`），设计目的是保住用户手改，代价是**我们自己也删不掉
    已注入的行**。恢复路径（已实测）：`adb shell` 删/改
    `<files>/home/.dsh/profiles/web/cordis.patch.yml`（注意不要留 root 属主备份文件，见坑 71），
    或清应用数据。**发布含义**：0.13.8 之后若需要下线某条已注入 row，老设备上删不掉——
    必须在合并语义上给「上游注入行以 staged 为准」留口子（已登记 known-gaps）。
71. **profiles 目录里放 root 属主文件 → 引擎 watcher EACCES 崩溃（0.13.8 调试时踩到）**：
    用 `adb shell cp`（root）在 `home/.dsh/profiles/web/` 下留了 `cordis.patch.yml.bak-spill`，
    引擎对 profiles 目录做 `watch`，读不到该文件 → `syscall: 'watch', code: 'EACCES'` 直接崩，
    表现为「引擎启动失败」而日志里没有任何插件错误。铁律：调试期在 profiles 目录里造文件
    必须 `chown u0_a53:u0_a53` 或立刻删除（应用 uid 见 `dumpsys package`）。

72. **工具返回面聚合体不得含 `undefined` 成员（0.13.8 批 B0/B1 实锤）**：工具体对返回值做 lossless JSON 判定，
    含 `undefined` 成员的整值被拒收（不是丢字段，是整条结果失败）。铁律：可选键缺省**整键不发**，
    源头（构造对象处）与出口（序列化前）双修；新增/修改返回字段必须在**同一次改动**里进 `output.schema`。
    锚点：`plugins/dsh-android-manage/src/lossless-json.ts` + `plugins/dsh-android-manage/test/privilege-status.test.mjs`。
73. **`defineTool` 之后必须确认进了 `tools()` 的 return 数组**：不进注册数组就是死代码，而提示文案还在引导
    模型去调它（表现为「工具明明写了却 always unknown tool」）。注册完整性**不得**用硬编码名单比对——
    要源码级抽取 `defineTool` 名集合与注册名集合求差集（本轮 T2 门禁 `check-tool-output-schema.mjs`）。
    锚点：`plugins/dsh-android-manage/src/index.ts` 的 `tools()` 数组 + `scripts/check-tool-output-schema.mjs`。
74. **跨语言/跨模块等价门禁只锁「同一输入同一输出」不够，还要锁「输出能被另一端正确解释」**：V2 行句柄口径即此例

143. **对虚拟屏截图拿到的是真实屏画面：ADB 回落路径完全忽略 `screenId`（0.14.0 模拟器实锤）**：
    现象：设备内 agent 把「设置」成功拉到虚拟屏（`dumpsys activity` 确认在 Display #10），
    但 `android_screenshot { screenId: "virtual-1" }` 返回的画面是 **DSH 聊天界面**；
    它据此判定「设置没开在虚拟屏上」，整轮往错误方向排查。

    真因：`android_screenshot` 有两条路，**只有无障碍那条认 screenId**。
    无障碍离线时回落到的 ADB 路径写死了：
      `adb shell screencap -p <remote> && adb pull ...`
    无参 `screencap` 只抓默认屏（display 0），`screenId` 从始至终没被读过一次。
    这是一个**静默错误答案**：工具返回成功、图也真实，只是拍错了屏——比直接报错更有害。

    修法：ADB 路径也解析目标屏（`screenAccessResolved` → `vdInfo`）并落到 `screencap -d <displayId>`
    （该通道 uid=2000，具备此权限）；同时**把分辨率锚点换成目标屏自己的像素**——
    锚点若仍是真实屏尺寸，模型按归一化坐标点击会整体错位。
    未指定 screenId 时不注入 `-d`，保持真实屏默认语义不变。

    通用教训：**同一工具的多条通道必须共享同一份参数语义。**
    这条缺陷的本质不是「截图坏了」，而是「两条路的 screenId 支持度不一致」——
    加通道时只测了主路，回落路径的参数就跟主路脱钩了。
    回归：`a11y-routing.test.mjs` 两条（带 screenId 必须 `-d <id>` + 锚点是虚拟屏像素；不带则不得注入 `-d`）。

144. **「探针值恒为 -1」不一定是解析 bug：先证明产出面在场（0.14.1 块F P0 实锤）**：
    现象：`files/boot-segments.log` 的 `t_compose_total` 在设备上 42/42 样本恒为 `-1`，
    而 `scripts/check-perf-instrumentation.mjs`（P-AC-04）一直判绿——因为它只查「三字段在场」。

    真因（两条，缺一不可）：
    ① **产出面根本不在**：`[perf] TOTAL calls=… totalMs=…` 只有测量用 preload
       `scripts/perf/count-compose.mjs` 会打印（`--import` 注入引擎命令行 + `process.on('exit')` 汇总）。
       该脚本**没有任何发行路径**：不在快照 stage、不在 `engine-overlay.json`、不被 `inject-all.py` 注入，
       出厂 argv 与 env 也都不含它。⇒ 正则/解析器没错，**上游从未产出那一行**。
    ② **解析链挂在默认关闭的开关上**：`maybeEmitComposeTotal` 只被 `tick()` 调用，而 `tick()`
       由调试日志采集器驱动、**采集器默认关闭**。即便探针在场，默认设备上也永远落不出真值。

    修法：口径解析改为**与采集器解耦的有界 tail**（`startProbeTail`，独立读偏移、90s 上限、daemon），
    且**探针缺席时显式落 `note=probe-absent`** + 判据行带 `t_compose_source`，
    使「探针没装」与「采样为 0」从此可区分（`none` vs 真实值）。

    通用教训：**指标恒为缺省值时必须先证产出面**——「解析器存在」不等于「数据源存在」。
    同理：**不得用近似量冒充**（A3 缓存行只有 entries/hits、A5 只有 singles，都不含耗时，
    拿它们填 `t_compose_total` 就是新的假绿）。回归：`EngineBootInstrumentationTest`
    的 `composeSourceDistinguishesAbsentProbeFromZeroSample`（含「A3/A5 在场也不得产出 totalMs」反向断言）。

145. **门禁断言「安全姿态」时，改姿态必须同批改断言，且新断言要守住**真正要守的东西**（0.14.1 块K 实锤）**：
    现象：issue #232 的用户裁定是「撑开 NSC 支持明文 http」（准入面一直放行 http，而平台 NSC
    只白名单回环 ⇒「准入说行、平台必炸」）。撑开后 `check-manifest-hardening.mjs` 立即必红——
    它把 `base-config cleartextTrafficPermitted="false"` 锁死了。

    修法要点（不是把 false 改成 true 了事）：
    - 断言改为**显式声明**：`cleartextTrafficPermitted` 漏写即平台默认 false（=静默收紧）→ 判红；
    - **回环保留面逐字比对**（127.0.0.1 / localhost / 10.0.2.2，多一个少一个都判红）——
      防止「放开全域时顺手把可信回环定义放宽」；
    - 拒绝 `<domain-config cleartextTrafficPermitted="true">` 不带 `<domain>`（=全域明文口子）；
    - **跨层同向**下沉为 JVM 测试 `BrowserHostCleartextConsistencyTest`（真实调用准入面函数 +
      解析 NSC 本体），门禁只断言「该测试仍被接线」——单层门禁发现不了「准入面另开口子」。

    #183「壳侧明文收敛」影响（**必须书面记录**）：原目标「默认禁明文、仅放行回环」对隔离浏览器
    **不再成立**——隔离 WebView 可访问任意明文站点，明文流量回到不受平台默认保护的状态。
    这是用户明确拍板接受的取舍；影响面仅限 BrowserHost（无桥、无 addJavascriptInterface），
    引擎子进程（不受 NSC 约束）、APK 自更新（HTTPS）、主 WebView（回环）三条均零变化。

    通用教训：**门禁锁的应是「要守的性质」，不是「当时的取值」**；姿态变更时若只翻转字面量，
    门禁就变成一句永远为真的废话。

146. **「抑制」类开关默认值翻转必须配存量升级策略，且不得静默改写用户显式选择（0.14.1 块J 实锤）**：
    现象：`NotifyCenter.suppressForeground()` 缺键返回 `true`，导致**前台工作时整条工作汇报被永久丢弃**
    （命中即 `return Result.SUPPRESSED_FOREGROUND`，无入队、无补投；而消费侧已推进字节偏移）
    ⇒ 用户体感「必须划到后台才推送」。用户裁定默认值改为 `false`（前台也真发）。

    存量升级的关键事实：**旧抑制是默认值造出来的，不是 prefs 写出来的**——
    全仓 `setSuppressForeground` 零调用、0.14.0-preview 起从未接线，**没有任何发行版写过该键**。
    ⇒ 改默认值即修好存量用户，**无需改他们任何一个 prefs 字节**。

    因此迁移形态是「**不动 prefs**」：缺键 → 走新默认值（被修好）；**显式存在的值原样保留**
    （那只能是用户/自动化写入的真实意志，静默改写它属于「代理信号当真实状态」的反面错误），
    只备份到 `suppressForegroundLegacy` + 探针留痕；`suppressForegroundSchema` 代次保证只跑一次。

    同批补的另一半：抑制从「丢弃」改为「**延后**」（待投队列 + TTL + 覆盖式去重 + 有界），
    且 `listener` 从「全仓零赋值的空操作」补上真实实现（复用既有 `flashStatus`）——
    否则用户既无系统通知、也无应用内提示，是「一切正常与彻底失败不可区分」的静默失败形态。

    通用教训：**改语义默认值前先查「旧行为是默认值造的，还是被显式写出来的」**——两者迁移策略相反。
    回归：`NotifySuppressQueueTest`（TTL/覆盖/有界/最新优先）+ `NotificationContractTest` 六条。

155. **悬浮窗完成位必须挂在服务级字段：自动收起是默认路径，「完成后用户还没看到面板」才是常态**：
    现象（需求侧）：用户要求「对话完成且首次打开悬浮窗时」显示「已完成，长按查看汇报」。
    若把完成位放进 `unitView` 的视图状态或某次 `setText`，自动收起（`autoCollapseOnDone` 默认 true，
    完成后 900ms 收面板）会 `removeView(unitView)`，完成位随之丢失 → 用户点球重开时**永远看不到**该文案。

    真因：`hidePanel()` 会 `unitView.visibility = GONE` 并 `removeView`，视图状态不是跨展开期的载体。

    修法：完成位放 `OverlayService` 服务级字段（`internal val completion = CompletionNotice()`，
    与 `sessionBusy`/`toolCount` 同族），置位与消费分离——`applyAgentStatus` 的 `running=false` 分支置位，
    `showPanel()` 消费。**且必须覆盖「置位时面板已展开」路径**（autoCollapseOnDone 关闭时）：
    该路径不走 `showPanel`，若不显式消费则展开态永远不显示。

    通用教训：**任何「跨收起/再打开」的用户可见状态，都不能存在会被 remove 的视图里。**

    回归：`OverlayCompletionNoticeTest`（无 pending 的普通完成必须显示、收起再打开回常态、两轮不残留）。

148. **`flashStatus("已完成")` 的真实触发条件不是「工作完成」，而是「有 pending 被丢弃」**：
    现象：既有实现里「已完成」只在 `dropPendingFor` 返回 true 时闪现，故**普通完成（无待答/待审批）
    根本不显示**；且它是 2.5s 瞬时闪现、只在展开态可见。

    真因：两处 `flashStatus("已完成")` 调用都在 `if (dropped)` 之内，`dropped` 来自
    `panel.dropPendingFor(agentId)`。这正是旧认知与本需求的分歧点——先读源码再改，
    不要沿用「完成就会显示已完成」的错误前提。

    另注：自动收起分支里的那次 `flashStatus` 是**死调用**（同点先 `hidePanel()` 同步置
    `expanded=false`，而 `flashStatus` 内有 `if (expanded)` 守卫 → 必不显示）。

    修法：新完成态是**独立常驻状态位**（`CompletionNotice`），触发取自权威信号
    `api-session/status running=false`，与 `dropped` 无关——这样无 pending 的普通完成也能显示。

149. **`as? GradientDrawable ?: return@post` 式取层是静默失败源：drawable 改形态后门禁全绿但功能不动**：
    现象（本轮实锤形态）：`setHalo` 原为
    `val g = hv.background as? GradientDrawable ?: return@post`。把 `newHaloDrawable` 改成
    `LayerDrawable`（glow+ring 两层）后，该 `as?` **恒为 null**，于是每一次状态改色请求都被
    无声吞掉——不抛错、不日志、编译过、门禁绿，表现只是「球不变色」。

    真因：`?: return@post` 把「类型不匹配」这种**结构性错误**降级成了正常控制流。

    修法：显式取层 + 失败留痕（`LogCollector.log`），并让「背景必须是 LayerDrawable」成为
    源码契约断言的一部分（`CallSiteContractTest`：不得再出现 `background as? GradientDrawable`）。

    通用判据（同坑 61）：**任何 `as?` + `?: return` 组合，若其失败分支等价于「功能静默失效」，
    就必须改为显式诊断**——否则它是一道永远发现不了缺陷的防线。

150. **`Color.argb(...)` 在 `unitTests.isReturnDefaultValues = true` 下恒返回 0：颜色类单测会假绿**：
    现象：`Halo` 枚举若用 `android.graphics.Color.argb(...)` 在枚举初始化时求值，JVM 单测里
    `Color.argb` 被打桩返回 **0** → `Halo.values()` 全部取值为 0 → 任何
    `assertEquals(ringColor, Halo.PENDING.color)` 一类的断言**恒真**。
    这类测试看起来在防漂移，实际是「永远不会失败的防线」。

    真因：`app/build.gradle.kts` 的 `unitTests.isReturnDefaultValues = true` 把 android 图形类
    统一打桩成默认值（0/null），纯 JVM 测试拿不到真实图形 API。

    修法：状态色改用**纯 Kotlin ARGB 十六进制字面量**（`0xCDEBBE3C.toInt()` 等，换算口径
    `(a shl 24) or (r shl 16) or (g shl 8) or b`，逐字节等价），枚举即可在 JVM 上求真实值；
    并补一条「四态取值互不相同」的反证——把实现改回 `Color.argb` 时它会立刻变红。

    **连带坑（本轮实际踩到，比坑本身更值得记）**：人工转写十六进制极易**把 g/b 两个字节写反**
    ——`argb(205,235,190,60)` 的正确拆解是 `a=CD r=EB g=BE b=3C → 0xCDEBBE3C`，本轮误写成
    `0xCDEBBC3C`（`BE3C` 错位成 `BC3C`）。更要命的是**设计详档 §4.3 的换算表里写的就是错值**，
    照做即错（已就地更正 `docs/0.14.1-preview-HALO-FREE-MOVE-AND-RING.md:277-278` 与本条）。
    教训：**转写类改动的唯一可靠验收是「逐字节等价断言」，不是肉眼比对**——本轮正是
    `argbLiteralsEqualThePreviousColorArgbValues` 把它抓出来的。
    另注意：契约测试若拿**具体字面量**当「在场」判据（如原文的 `code.contains("0xCDEBBC3C")`），
    会把错值一起钉死 → 修源码后测试反而判红。正确写法 = 断言 8 个**正确**字面量在场
    **且**显式禁止已知错值形态（见 `CallSiteContractTest.haloEnumUsesPlainKotlinArgbLiterals`）。

    回归：`OverlayHaloInvariantTest`（四态互不相同 + 字面量逐字节等价 + 通道语义方向）。

151. **构建器「跑到一半就正常退出」= 打包链静默复用陈旧快照（0.14.0 实锤，本轮修复）**：
    现象（本轮取证）：`scripts/build-snapshot-013.mjs` 跑完打印「瘦身完成」后 **exit 0**，但
    `.deploy-tmp/snapshot-013/<abi>/snapshot.tar.xz` 的 mtime 停在 9/15，而同级 `stage/` 已更新到 9/19
    —— **「stage 是新的、产物是旧的」**。整条打包链零报错：`build-apk-013.ps1` 只判「该 tar 是否存在」，
    存在就继续注入/打包，于是**发布产物里嵌的是上一次的快照**。

    真因：提交 `0849579`（0.14.0 正式轮）对 `build-snapshot-013.mjs` 做了**纯尾部删除**（父提交
    866 行 → 823 行），删掉的正是 `── 8. 归档` 整段：`tar -c --mtime=@… | xz -T0 -6` 产出 tar、写
    `snapshot.sha256`、归档内 LICENSES 自检、A1 出厂声明值对账。该提交的 message **完全没提**这件事。

    **第一手信号（最快判据）**：`scripts/snapshot-config/slim.json` 出现**死键**——
    `reflinkGlobs` / `orphanGlobalNodePackages` 在构建器里已无任何消费者（被删的还有依赖它们的
    两步瘦身）。**判据：配置文件的每个键都必须在消费它的构建器里被引用；死键 = 某步被删/被绕过的
    确定性证据**（比「事后去读 diff」快，且不依赖有人记得查历史）。

    修法：从 `0849579~1` 恢复尾块（**+99 行 / 0 删除**的纯新增；尾块与删除前逐行一致、`node --check`
    通过），重跑构建器实测产出 162.7 MB tar 并打通归档后自检；并新增常驻门禁
    `scripts/check-snapshot-builder-output.mjs`：① 产出面构造在场（tar 打包 / sha256 落盘 / 归档后
    LICENSES 自检 / A1 对账 / 两步瘦身，且**纯注释行不计入**，防「只剩注释提到」的假绿）；②
    slim.json 键消费者闭合（死键即红）；③ 与打包链**路径同源**（构建器写 A、打包链读 B 亦属同类
    静默假绿）；④ 两树同版。该门禁自带 `--self-test`（含「尾部删掉归档段必须判红」「纯注释不计入」
    等反向对照），并已用**真实回归版本**实测判红 9 项。

    当前第 8 步由 `scripts/lib/snapshot-archive.mjs` 执行。#1074 要求 tar 失败时，即使 xz
    成功也必须中止。管道之后第一条指令保存整个 Bash `PIPESTATUS` 数组，插入日志命令会覆盖它。
    #1185 要求预删旧指纹和成品，仅在两段成功、压缩文件自检和出厂配置核验都通过后换名。
    运行 `node --test scripts/check-snapshot-archive-exit-code.test.mjs` 可复验缺件、压缩失败、
    尾部截断和新旧归档逐字节一致性。结构门禁同时检查第 8 步调用和辅助模块，删除任一处都会失败。

    通用判据：**任何「产物生成器」与「产物消费者」分居两处时，必须有一条断言锁住「产出面还在」**
    —— 只判「产物文件存在」是假防线：文件可能是上一次的。

147. **`screencap -d <Android displayId>` 对虚拟屏必然失败：必须用 SurfaceFlinger 的长整型 display token（0.14.1 块G F6 设备实测）**：
    现象（MuMu x86_64 模拟器，Android 15 / API 35）：已建虚拟屏 `virtual-1`
    （Android `displayId=2`、1200x675、`mHasContent=true`、屏上有前台应用）时：
      `screencap -d 2 -p out.png`  → `Failed to take screenshot. Status: -2`（无文件）
      `screencap -d 0 -p out.png`  → 同样 Status -2
      `screencap -d 4619827820427265280 -p out.png`（真实屏的 SF token）→ 成功 256479 B
      `screencap -d 11529215049621561620 -p out.png`（**虚拟屏的 SF token**）→ 成功 93785 B
        （PNG 1200x675 RGBA，解出 984 种不同 RGB、非全黑；uid=2000 shell 亦成功）
    真因：`screencap -d` 吃的是 **SurfaceFlinger 的 display token**（`dumpsys SurfaceFlinger` 里的
    `Display <长整型>`，虚拟屏那份形如 `11529215049621561620` = `0xa0000000d3c7e114`），
    **不是** `DisplayManager` 的 `displayId`（后者是 `dumpsys display` 的 `mDisplayId=2`）。
    两者在所有现有文档与代码注释里都被当作同一个数——这就是「-d 传对了也不出图」的真因。
    另注：`Status: -2` 与「display id 合法但 SF 认不出」同形，故错误码本身不区分这两种输入。

    影响面（**已交叉核对，非仅 F6**）：`plugins/dsh-android-manage/src/index.ts:549-552` 的截图回落
    路径就是 `adb shell screencap -p -d <screenAccessResolved().displayId>`，即传的是
    DisplayManager 的 `displayId` ⇒ **该回落路径对虚拟屏截图在当前实现下必然失败**
    （0.13.8 修的是「忽略 screenId」，本轮暴露的是「传了 screenId 但 id 空间错」）。
    而 `VdisplayController` 的 `ImageReader` 通道注释明写 "not a pixel transport"（只排空帧）。

    已确证的落地形态（F6 收口，见 152）：壳侧按 SF 的 `name="DSH <alias>"` 反查 token，
    再 `screencap -d <token>`。反查命令用**收窄**形式（输出只 ~25 B）：
      `dumpsys SurfaceFlinger | grep -E '^(Virtual Display |    name=)'`
    实测输出（逐字）：
      `    name="mumuscreen000"` / `Virtual Display 11529215047793762666` / `    name="DSH virtual-1"`
    注意**不要用全量 `dumpsys SurfaceFlinger`**：本机全量 31,590 B，而虚拟屏段落在第 ~9,500 字节之后，
    超出壳侧 capture 路径的 8 KiB inline 回传窗口 ⇒ 全量取回必然拿不到目标行、反查恒空。
    另注意 token **每世代都变**（同一会话内实测出现过 `...46816944610`、`...49621561620`、
    `...47793762666`），**不得缓存**，必须每次现查。
    （本节此前写「token 数值未在公开 API 暴露、反查未跑通」——已被 F6 的设备实测推翻，就地更正。）

    通用教训：**两个同名不同值域的 id 不可互换**——`-d` 的参数空间必须在代码与文档里写清是
    「SF token」还是「DisplayManager displayId」；本仓此前三处（manage 截图、F2 正则、F5 副本）
    都默认它是 displayId。F2/F5 的放行判据本身不受影响（它们只比对「是否是已注册虚拟屏的
    displayId」，用于范围判定而非透传），但**透传面**必须转成 token。

152. **无障碍通道对虚拟屏**取树/截屏**曾被范围门误拒**（screen-blind；F1 已修，见条末更正）：`android_screenshot {screenId:"virtual-1"}`
     必须走 ADB 回落，SF token 反查因此是**承重路径**而非兜底（0.14.1 块G F6 设备实测）：
     现象（MuMu x86_64 模拟器 / Android 15 / API 35，装机版 0.14.0，a11y 服务已确认 bound）：
       `android_screenshot {screenId:"virtual-1"}` → 返回**真实屏命令词拒绝文案**
       `android_ui_dump {screenId:"virtual-1"}`     → `无障碍取树失败：screen-out-of-scope:
         用户当前开放屏幕范围为 virtual-only，不允许读取或操作真实屏幕`
     真因：a11y 通道在**虚拟屏目标**上被范围门按 `real` 判定而拒（与 F1/F2 同族的 screen-blind 判定：
     门只认「调用点是否把 screenId 传进门」，a11y 分支不解析别名 → 落到 real → virtual-only 下必拒）。
     这同时解释了「模型反复改用 `android_shell_exec` 试 screencap」的行为：它拿到的是一条与真实
     判据不符的拒绝（T3 修过的「文案撒谎」同族），于是整轮在错误前提下排查。
     结论：**ADB 回落是承重路径**，故 F6 的 SF token 修法是必需的，不是锦上添花。
     关于 a11y 侧的 screen-blind 判定——**该结论已过期，就地更正（2026-09-19 收口轮）**：
     当时记「本轮未修，属独立遗留缺陷」已被 F1 修正取代。`bridge/index.ts:832-838` 现在**读
     `args.screenId` 并经 `screenAccessResolved` 按目标屏判定**（不再按 op 名一刀切），
     故 virtual-only 下指虚拟屏的 a11y op **不再被门拒**；上引「无障碍取树失败：screen-out-of-scope」
     是 F1 修好**之前**的现场报文。
     能力面另有新证据（同日实测，MuMu x86_64 / API 35）：虚拟屏 active 时
     `dumpsys window windows` 出现 `WindowsForAccessibilityObserver{mDisplayId=10, mInitialized=true}`，
     且 `uiautomator dump --display 10` 能出 1916 B 真实节点表 → **a11y 通道对虚拟屏可达**，
     原先「对虚拟屏不可用」的推断不成立（真因是范围门，不是能力缺失）。
     **仍未确证**：`takeScreenshot(displayId≠0)` 对**应用自建 private display** 是否成功
     （详档 §6 U5），需引擎工具面端到端调用方可定性；`android_screenshot` 的 ADB 回落
     仍然是已验证可用的那条路。

     复验方式（本轮实际用的，可复用）：页面内 RPC 驱动一次真实模型工具调用——
     `adb forward tcp:29225 localabstract:<webview_devtools sock>` → CDP
     `Runtime.evaluate` 发 `fetch('/api/commands/execute', {agentId,line:'/permission danger-full-access',
     submittedAttachments:[]})` 先提档（否则工具面被 `workspace-write` 门拒绝，会误判成 a11y 失败），
     再 `fetch('/api/session/prompt', {request:{requestId,sessionId,mode:'queue',content:[{type:'text',text}]}})`，
     最后拉 `files/home/.dsh/sessions/<dir>/session.v3.jsonl.zstd` 解出工具结果。
     **两个必踩的坑**：① RPC `payload.args` 的字段名逐方法不同（`session/list` 是 `_request`、
     `session/prompt` 是 `request`、`commands/execute` 是 `agentId/line/submittedAttachments`），
     字段错会得 `gateway/arguments-invalid` 而不是静默失败；② 会话日志是**多帧 zstd 拼接**
     （本机 31 帧），Node 的 `zstdDecompressSync` 只解第一帧（得 243 B），必须按 `28 b5 2f fd`
     魔术字切帧后逐帧解；③ **WebView 在后台会挂起 fetch**（表现是 evaluate 永不返回）——
     必须先把 App 拉到前台（`monkey -p com.dsharnessmobile.shell -c android.intent.category.LAUNCHER 1`）。

153. **看门狗熔断的「永久锁存」与启动预算互斥：半死引擎下自动 undo 与自动重启双双永久失效**
     （存量缺陷，0.14.1 修复；用户口径「引擎崩溃时自动 undo 并重启是不是失效了」的直接真因）：

     现象（审计结论，非设备复现）：`WatchdogV2.planTick` 中 `tripped()` 一旦为真即返回**永久**
     `HOLD`，只有 HEALTHY 探活或 `EngineStartFlow` 里**唯一一处** `WatchdogV2.reset()` 能解。
     而熔断在 `effectiveFailureCount >= MAX_CONSEC_FAILURES`(12) 时打开，看门狗 5s/拍 ⇒ **60s**；
     托管子进程的启动预算 `START_COOLDOWN_MS` 却是 **90s**。

     真因：`tripped()` 的判定原本排在 boot-window 与 `undoReady()` **之前**。于是当引擎
     **进程存活但 HTTP 永远不健康**（半死 / 插件树挂住 / 端口可连但 serve 不响应）时：
     ① 计数器先撞满 12 拍打开熔断（60s）；② 熔断早退使 `undoReady()` **此后永不被求值**；
     ③ undo 的两阶段闸门（`OnProbeFailure` 需先 arm、再过 `WATCH_MS`=15s 才放行）连第一步都
     走不到。结果 = **自动 undo 与自动重启同时永久失效**，且没有任何日志（见下条观测盲区）。
     对照：真·反复死亡（进程不存活）路径正常——第 9 拍(45s) 就在熔断(60s) 之前触发 undo，
     故该缺陷**只在「半死」形态下显现**，这也解释了为什么它长期未被发现。

     修法（两处，正交）：
     ① `planTick` 把 `undoReady()` 提到 `tripped()` **之前** —— 配置回滚与「禁止盲目重启」是
        两种正交恢复手段，不应互斥。熔断继续守它该守的「undo 不可用时不得盲目反复重启」；
     ② undo 成功路径（`EngineService` 的 UNDO 分支 + `EngineStartFlow.maybeAutoUndo`）补
        `WatchdogV2.reset()` —— undo 成功正是「引擎应当重新可用」的时点，不复位会让恢复后的
        世代被上一次的失败计数白白锁住。
     附带同族修复：`EngineStartFlow.kt:256` 原先传 `WatchdogV2.consecutiveFailures`（该计数在
     DEGRADED_HTTP 下恒被清零）→ 改为 `effectiveFailureCount()`，与看门狗侧同口径；
     DEAD 下两者相等，故真死亡路径时序不变。

     不可回退的两条不变量（已写成断言）：① `DEAD` 路径第 9 拍触发 undo 的时序不得回退；
     ② 熔断对「undo 不可用 + 真·反复死亡」的保护不得被削掉——反向对照
     `circuitBreakerStillBlocksBlindRestartWhenUndoIsUnavailable` 与
     `bootWindowStillGuardsALiveChildFromUndo` 锁住这两条。

     防线（本缺陷能存活至今的根因是「恢复判据无防线」）：`WatchdogLadderTest` 原先**全部**
     `undoReady = { false }`、且**没有任何用例断言 `TickAction.UNDO`**；`UndoGate` 本身零测试。
     本轮补：`WatchdogLadderTest` 四个新用例（正向 undo、真实半死场景、熔断保护反向对照、boot
     预算保护）+ 新增 `UndoGateDecisionTest`（把闸门四态判定抽成纯函数 `UndoGate.decide` 后直测，
     含 WATCH/RETRY 两个窗口的边界值）。判红证据：修复前正向用例得到 `HOLD(circuit-open)`、
     半死用例 `undoReady` 求值 **0** 次。

     教训：**「防抖/熔断」类锁存与其要保护的「恢复动作」若共享同一拍决策链，必须显式排定顺序
     并各写一条断言**——否则「保护」会静默吞掉「恢复」，而且吞掉时既不报错也不留日志。

154. **默认配置下「自动 undo 是否跑过」零观测面：`LogCollector.log` 受 DevLogPrefs 闸门**：
     `LogCollector.log` 在 `appContext == null` 时**直接 return**，而 `appContext` 仅在
     `LogCollector.start` 内设置，后者受 `DevLogPrefs.isEnabled` 闸门且**默认 false**
     （`MainActivity.kt` 的 `dev_log_enabled` 缺键即 false；`EngineService.onCreate` 亦按此判）。
     后果：默认设备上 `auto-undo trigger` / `auto-undo not executed` / `restart requested` 这类
     **看门狗叙述行全部落空**，用户无法判断自动回撤到底跑没跑——这正是「感觉自动 undo 失效了」
     的直接来源（机制其实正常，缺的是证据面）。

     修法：`UndoGate` 自带独立判据落盘 `files/undo-gate.log`（前缀 `dsh-undo-gate`，
     **不经 DevLogPrefs 闸门**，64 KiB 轮转一代），在 arm / trigger / suppress / execute 成功
     / execute 失败 / 各 abort 分支（CLI 缺席、list 超时、无快照）逐点留痕；同时仍双写
     `LogCollector.log`（采集器打开时两处都有）。
     单条取证：`adb shell run-as <pkg> cat files/undo-gate.log`。

     通用判据：**「关键恢复动作是否执行」不得只依赖可开关的调试日志面**——必须有默认在产的
     判据文件或 marker（`.undo-auto-done` 即此范式）；否则用户与排障者都只能靠「感觉」。
156. **`java.util.stream.Stream.toList()` 是 API 34 才有的方法：minSdk 26 下真机必崩且 catch(Exception) 抓不住**：
    现象（真机实锤，华为 NOH-AN00 / **Android 31** / 出厂 0.14.0 vc39，反馈目录
    `报错反馈/0.14.0/20260919-125714-engine-died-during-boot/`）：`engine-died-during-boot` exit=1，
    logcat 里 12:55/12:56/12:57 三时点、主线程与工作线程**反复**同一条硬崩溃：
    `java.lang.NoSuchMethodError: No interface method toList()Ljava/util/List; in class Ljava/util/stream/Stream;`
    → `at com.dsharnessmobile.shell.SnapshotFs.deletePath(SnapshotFs.kt:50)`
    → `SnapshotTransaction.finish` → `EngineManager.applyRecovery` → `recoverInterruptedRefresh` → `EngineService.ensureEngine`。

    真因：`Files.list(dir).use { it.toList() }` 里的 `toList()` 是 **Java `Stream.toList()`**
    （Java 16 引入，`api-versions.xml` 实测 **since=34**），不是 Kotlin 的 stdlib 扩展。项目 `minSdk = 26`
    → API < 34 设备上该接口方法不存在，抛 `NoSuchMethodError`。

    **为什么比普通崩溃更严重（后果链）**：① `NoSuchMethodError` 是 **`Error` 而非 `Exception`**，
    `deletePath` 的 `catch (e: Exception)` **根本抓不住** → 直接打穿整条恢复链；
    ② 恢复流程**永远无法完成**，marker 保留（`recovery marker retained`）→ **快照刷新/恢复在
    Android < 34 上永久卡死**，用户装了新 APK 也可能拿不到新基线（正是「更新后无需操作即得最新基线」
    这一用户诉求被打破的根因之一）。

    修法：改用 `Files.newDirectoryStream(dir).use { it.toList() }` —— `DirectoryStream<Path>` 是
    `Iterable` + `Closeable`，Kotlin 的 `toList()` 是 **stdlib 扩展**（无 API 级别依赖），
    `use` 保证关闭；语义等价（只列直接子项、不跟随符号链接、项读取失败记 onFailure 并跳过）。

    **为什么既有测试拦不住（关键教训）**：JVM 单测跑在 **JDK 17** 上，`Stream.toList()` 在那儿存在
    → 单测恒绿、设备必崩。这是「宿主机 JDK 面 ⊃ 设备 API 面」的**系统性盲区**，只能靠静态 API 守卫补。
    新增 `ApiLevelGuardTest`（禁用清单 + 词法扫描器，已带反证：回退该行即判红）。

    **同类自查（本轮全仓扫描 115 个 .kt 的结论）**：命中 1 处（即本坑），已修；其余疑点均判安全——
    `SnapshotUserData.kt:106` 用的是 `Stream.forEach`（since=24，安全）；`SnapshotTransaction.kt:240` 的
    `File.listFiles()` 是老 API（安全，未混入 Stream）；全仓 23 处 `.toList()` 里其余 22 处接收者均为
    Kotlin 集合/Sequence/FileTreeWalk（stdlib 扩展，安全）。**注意区分两类 `.toList()`**——
    用 grep 全仓搜 `.toList()` 会命中大量安全用法，不可据此改动。

    **扫描器自身的坑（本轮自伤一次，值得记）**：写静态守卫时，若用「本行是否含块注释起始符」判注释，
    会被 `ConfigTransfer.kt` 的 MIME 字面量（图片通配、任意类型通配）**误入块注释态**，静默丢掉
    3273 行代码（占全仓 18%，EngineManager/BrowserHost/NotifyCenter 成片漏扫）→ 防线大面积假绿。
    正确做法是**真正的词法扫描**：先剥字符串、再剥注释（顺序不可颠倒），并断言扫描面覆盖量防止回归。

157. **公开仓泄漏面：设备序列号以「测试注释/夹具」形态随**新文件**混入（0.14.1 P0-c 实锤）**：
    现象：`app/src/test/.../ShellOpsScopeTargetTest.kt` 的注释里写了「设备实测夹具（`emulator-<4 位端口号>` /
    Android 15 / API 35）」，而该文件是**本轮新增的 untracked 文件**（`git show HEAD:<path>` 不存在），
    会随 PR 进公开仓 `kelai141/dsh-mobile-apk`。用户硬要求：设备拓扑（serial / boot_id / 本机路径）
    **只能进协调仓 `docs/`，绝不进公开仓**（`docs/DEVICE-TOPOLOGY-PRIVATE.md` 首段为权威口径）。

    真因：序列号写在「设备实测夹具」这类**注释**里，形态上像技术细节、评审时极易放过；而它在
    **HEAD 中零出现**——「HEAD 零命中」不是安全证据，因为**新增即引入**：
    泄漏判据必须是「会不会进提交面」，不是「历史里有没有」。

    修法：统一写**仓内既有惯例的抽象表述**「MuMu x86_64 模拟器 / Android 15 / API 35」；
    端口 `127.0.0.1:16384` / `:16416` 是既存公开约定（`shell-ops.test.mjs` 等已在用），可保留；
    `emulator-55xx` 形态的 serial、boot_id、本机绝对路径一律不写。
    **本文自己就是反例**（本条初稿把 serial 逐字写进了公开仓，自查时才发现）——记述这类缺陷时
    必须用占位式（`emulator-<端口号>`）而不是逐字复述，否则「讲泄漏」的文档本身成为泄漏源。

    复验（只扫**会进提交的面**，别扫本地产物）：
      `git ls-files`（已跟踪）∪ untracked 且**未被 gitignore**（`git check-ignore` 不命中），
      再 grep 该 serial 形态。**不要**对全树 `Get-ChildItem -Recurse`：`.kotlin/errors/`、
      `.deploy-tmp/`、`build/` 这类本地产物会淹出数十处噪声（本轮实测 87 处），把真泄漏埋掉。

    配套铁律 5：**逐字节镜像（robocopy）前先确认源侧已脱敏**——镜像会把源侧的序列号原样搬进公开仓。
    本轮 `plugins/dsh-android-manage/**` 的镜像就曾把 coord 侧的 serial 带进 apk 工作树
    （3 文件，其中 `test/a11y-routing.test.mjs` 是 TRACKED），故正确顺序是「先脱敏源侧 → 再镜像 →
    再校验双仓逐字节一致且公开仓 serial 命中为 0」。
    gitignore 的 `plugins/*/lib/` 会覆盖 `lib/*.revbak` 等未跟踪产物，那类不入库、无需处理。

158. **补偿动作（catch 里的回滚/清理）会掩盖真因：`deletePath` 逐项容错 → move 到非空目录 → 次生异常取代原始异常（0.14.1 升级路径 P0 实测）**：
    现象（16384 覆盖安装 0.14.0 → 0.14.1）：`.snapshot-transaction` 永久停在 `phase=SWAPPING`（27 分钟不收敛，
    AGENTS 窗口 8–12 分钟），残留 `.snapshot-previous` 922MB + `.snapshot-stage` 160MB，**live 插件树只剩 1/10**
    （`@dsh-android/` 仅 `dsh-android-browser`）→ `dsh-host-web-compat` 缺席 → polyfill 未注入 →
    页面 `Failed to load plugins: … Iterator is not defined`。引擎活着、页面能开，**但插件面整体不可用**——
    比「全旧」或「全新」都糟，因为没有任何用户可见的「升级失败」提示。
    真因（栈已定位到行）：`SnapshotTransaction.mergeProfiles` 的 catch 块旧实现是裸三行
    `deletePath(liveProfiles); move(previousProfiles, liveProfiles); throw t`。而 **`SnapshotFs.deletePath`
    是逐项容错的**（删不掉的子项记 `onFailure` 后继续遍历）→ 它可能**正常返回而目录仍非空** →
    紧接着 `move` 到非空目标抛 `FileSystemException: … Directory not empty`。该次生异常**取代了 `throw t`**，
    于是**原始异常（真因 + 栈）被彻底掩盖**：logcat / 日志里只剩 `Directory not empty`，排障者拿不到真正的失败原因。
    连带：`EngineManager.refreshSnapshot` 的 rollback 走同一路径也失败 → 走
    「rollback failed; recovery marker retained」→ marker 永久留存、**每次启动重试、每次同样失败**（实测重启 3 次仍 SWAPPING）。
    修法：① **补偿一律不得取代真因**——补偿用 `try/catch` 包住，次生错误 `addSuppressed` 到原异常上、
    始终返回/抛出原异常；② **删除失败必须有兜底**——目标仍非空时不再 move 到非空目录，改为把目标
    **改名挪开**（改名只动父目录项、不递归子项，是文件系统层面最后可用的手段）。
    复验：行为级单测 `mergeCompensationNeverMasksTheOriginalFailureAndRecoversTheBackup`（构造 previous 缺席
    使补偿必然失败 → 断言交回的是**原始异常**且次生错误进 suppressed）；反证把 `addSuppressed` 换成
    `throw compensation` → 判红并打印
    `expected same:<IllegalStateException> was not:<NoSuchFileException …>`。
    **为何极易漏测**：全新安装（`uninstall` → `install`）**不触发**该路径，只有**覆盖安装**才走 `swap + mergeProfiles`——
    必须专门跑升级路径。
    配套教训（诊断面）：`refreshSnapshot` 只回布尔值，调用方只能写「返回 false」，导致 `boot-fail.log` 出现
    `error=none(boolean-failure-path)` 这种**不可排障**的形态（用户反馈一「日志与事实不符」的同形复发）。
    故「布尔返回值」的失败 API 必须另设**真因出口**（本例 `EngineManager.lastRefreshFailure`），否则等于没日志。
159. **「修了但没修」：两处写同一个裸字符 = 恒等替换，而单测类路径上的另一份 org.json 让断言假绿（0.14.1 执行地图排查实锤）**：`jsString` 号称把 U+2028/U+2029 转成 `\uXXXX` 文本，实际 `AndroidBridge.kt:420-422` 的 `.replace(<裸 U+2028 字符>, "\u2028")` 在 Kotlin 里两侧编译成同一个裸字符 → 返回原串；而 JVM 单测类路径上有 `org.json:json`（其 `quote()` 自己会转义行分隔符），断言「结果里没有裸字符」依然通过 → **生产没修、单测绿**。真因：① 源码里 `\\u2028` 与 `\u2028` 只差一个反斜杠，写文件时反斜杠被折叠过多次（本仓有前科）；② 断言测的是「结果形态」而不是「替换发生了」，两种实现都能满足。修法：方向定型为「裸字符 → 转义文本」，抽纯函数 `escapeLineSeparators(quoted)`；单测直接判形态（`assertNotEquals(raw, escaped)` + 期望 `a\u2028b` 的转义文本形态）再叠加端到端断言。复验：`./gradlew :app:testDebugUnitTest --tests "com.dsharnessmobile.shell.BrowserHostNavigationPolicyTest"` 9 例 0 失败。**教训：被测函数依赖第三方实现时，只有纯函数面的形态断言才是真判据。** grep `escapeLineSeparators`。
160. **JS 字符串字面量里的 `\w`/`\d` 有被吞风险：正则静默失效，门禁「在跑」其实什么都没查（0.14.1 建执行地图门禁时实锤）**：`new RegExp('([\w.@-]+\.(?:kt)):(\d+)')` 落盘后反斜杠消失，正则变成要求字面 `w` → 锚点一个都匹配不到，而 `--self-test` 反而更容易全绿（「没有命中」被当成「没有违规」）。修法：**字符串里完全不写反斜杠**——`\w` 用 `A-Za-z0-9_`、`\d` 用 `[0-9]`、`\.` 用 `[.]`；自检必须带「正例必须命中、反例必须不命中」的判别样例。复验：`node scripts/check-code-map.mjs --self-test`（8 例全绿）。grep `PATH_GROUP`。
161. **把「尚未探测」渲染成「未就绪」= 让模型放弃一个可用能力（0.14.1 设备实测，缺陷 A1）**：用户会话里状态区显示「Shizuku 特权通道：已授权」且虚拟屏已建成，而同一时刻工具面 `android_capabilities` 报「Shizuku 特权通道：未就绪（**虚拟屏建屏需要它**）」。模型的下一步推理逐字是「Shizuku isn't ready, which means I can't create a virtual display」——**它据此绕开了当时完全可用的路径**。
    真因：工具面读 `svc.shizukuReady()` → `controlQueue.stats().caps.shizuku`，而 `caps` 只随**执行过的控制 op 的回执信封**抵达（`ControlQueue.noteShell` 的唯一调用点在 `POST /api/android/ui/result`）；`android_capabilities` 自己不入队 ⇒ 会话首次询问它时 caps 必然缺席，旧实现把这个「缺席」折成 `false` 并渲染成「未就绪」。壳侧真值一直是活的（`VdisplayController.status → ShizukuTransport.status` 每次重探）。
    修法：**三态**（`true` 就绪 / `false` 已实测未就绪 / `undefined` 尚未探测到）+ caps 缺席时引擎补探一次（`AndroidPrivilegeService.shizukuChannelProbed()`：TTL 内只打一发、探测失败保持 undefined、绝不降级成 false；补探用 `vdInfo`——它**不在** `TIER_REQUIRED_OPS` 内，注释明写「读面/管理面不纳入」，故无需会话档位）。三分文案里「未知」必须给出**可执行动作**（直接试建屏），不得劝阻。
    复验：`node --test plugins/dsh-android-bridge/test/{capability-gate,shizuku-caps-probe}.test.mjs`；反证是「探测失败必须仍为 undefined」与「三态必须是三条不同文案」。grep `shizukuChannelProbed`。
162. **两份「会读设备屏的 op」清单漂移 → 缺省范围下大面积工具不可用，而两侧都自认正常（0.14.1，缺陷 B4/B6）**：引擎 `screen-scope.ts` 的 `REAL_SCREEN_CONTROL_OPS`（8 条）与壳侧 `DeviceControlService.REAL_SCREEN_OPS`（**11** 条）不一致，多出的 `state`/`webSnapshot`/`webAction` 是 `control-policy.ts` 的 `A11Y_OPS`（**后端能力**清单）的陈旧拷贝，与「是否读设备屏」无关：`state`（`handleState`）只回内存快照代次/失效标记且**签名不收 args**，`web*` 的目标是壳自有 WebView。
    后果链：这三条都不带 `screenId` ⇒ 壳侧范围门取默认 `real` ⇒ `virtual-only`（**缺省即此**，fail-closed）下恒拒。于是 `android_web_dump`、`android_ui_click`/`android_ui_input` 的 WebView ref 路径、以及点击**生效校验**（`verifyClick` 读 `state`）在缺省范围下一律报 `screen-out-of-scope`——用户看到的「点击成功但校验被阻止」「virtual-only 和不存在一样」有一半出自这里。
    修法：**壳侧收敛到 8 条**（不是把引擎扩到 11——那只会把过度拦截搬进引擎层），并新增 `scripts/check-op-registry-parity.mjs` 把两份清单锁成逐条相同（跨语言契约，不是实现细节）。复验：`node scripts/check-op-registry-parity.mjs`（自证含「壳侧多 3 条」这个原形反例）。grep `REAL_SCREEN_OPS`。
163. **工具声明了它执行不了的参数：`android_act_input` 的 `screenId` 永远无法兑现（0.14.1，缺陷 B1）**：该工具在参数表里声明 `screenId`（并因此进 `SCREEN_ACTIONS` 被范围门裁决），执行面却是 `input <verb> <args>`——`/system/bin/input` **没有屏幕维度**；范围门对这条命令在 `bridge/index.ts` 直接早退（命令里没有任何目标屏 token，无从核对注册表）恒判拒绝。模型于是反复重试一个不可能成功的参数。
    同族第二种形态：`android_ui_tree` 收 `screenId` 但只有 `uiautomator dump` 一条路，而 `uiautomator` 家族的目标屏参数被判为「无」⇒ 恒拒（本仓设备读数曾把 `uiautomator dump --display 10` 当成功证据，见坑 165）。
    修法：act_input 目标为虚拟屏时改走既有 `vdInput`（`input -d <displayId>`，argv 原生构造，text 作单个 argv 元素直传故不受 ASCII 白名单限制）；`ui_tree` **删掉** `screenId` 参数（它本就只能读默认屏），范围门据 `requested=undefined` 判 real，virtual-only 下给出「当前范围不含真实屏 + 改用 android_ui_dump」的可执行文案。
    复验：`node --test plugins/dsh-android-manage/test/a11y-routing.test.mjs`（含「虚拟屏路径不得再拼真实屏 input 命令」「不带 screenId 的原路径不得被改坏」「壳侧拒绝不得谎报成功」）。**判据：工具声明的每个参数都必须有一条能兑现它的执行路径。**
164. **`am` 退出码 0 ≠ 落在目标屏；且 16 KiB stdout 上限会把虚拟屏那一段吃掉（0.14.1，缺陷 C1）**：跨屏拉起修复前只判 `result.optBoolean("ok")`（=走 Shizuku UserService 的 `Process.exitValue()==0`）就报「已拉起到 virtual-N；真实屏前台不变」。设备实测（MuMu x86_64/API 35）：目标包已在真实屏有 task 时，`am start --display 2 -n <comp>` **仍回 0**，只多打印一行 `Warning: Activity not started, intent has been delivered to currently running top-most instance.`——这句话在成功分支被丢弃（只读 `ok`，不读 `stdout`）⇒ **假成功**。
    第二个坑在取证手段本身：回读要用 `dumpsys activity activities`（42 KB），而 `ShizukuUserService.exec` 的 `OUTPUT_LIMIT = 16 * 1024` 且**读到上限就 break**；display 段按号**递增**排列 ⇒ 截断掉的恰好是虚拟屏那一段，回读会得出**反向错误结论**。修法：服务端先过滤（固定字面量 `dumpsys activity activities | grep -E '^ *Display #|ActivityRecord'`，实测 1,969 B），再按 `Display #<n>` 分组 + `ActivityRecord{` 行 + `包名/` 精确前缀解析（**不得**用 Task 行的 `A=…:pkg` affinity 判落点）。
    三态如实回报：包在目标屏 → `vd-launched`；只在别的屏 → **`ok=false` + `vd-launch-denied`**（带 `landedDisplayIds`）；读不到 → `vd-launched-unverified`（明写「不构成落点证明」）。复验：`./gradlew :app:testDebugUnitTest --tests "com.dsharnessmobile.shell.VdisplayLaunchLandingTest"`（6 例，样本取自真实设备输出）。grep `displaysRunning`。
165. **`uiautomator dump --display <n>` 会被收下但不生效：本仓曾把真实屏的树当虚拟屏证据（0.14.1 判定性实测）**：`known-gaps.md` 曾记「`uiautomator dump --display 10` → 1916 B 真实节点表」并据此讨论 a11y 可达性。2026-09-19 判定性实测（虚拟屏 `virtual-1` displayId=2、其上已放 Settings 且 `dumpsys` 确认 task 在 display 2）：无参 dump / `--display 2` / `--display 0` 三者输出**逐字节相同**（7799 B、19 节点、全是真实屏上的应用），即 `--display` 对 uiautomator **无效**——它恒 dump 默认屏。
    结论：`screen-scope.ts` 把 `uiautomator` 家族的目标屏参数判为「无」**实质正确**，不得放开；要修的是上层工具面（见坑 163）。**教训：把「命令没报错」当成「参数生效」是同一类误读——判定性实测必须让两个取值产生可区分的输出**（彼时虚拟屏是空的，空 vs 满本可区分，却没有做这一比）。
166. **从 Git Bash 跑构建链会触发「假红」：子进程 `tar` 变成 MSYS 版，把 `D:\…` 当远端主机（2026-09-19 两次打包实锤）**：在 Git Bash 里 `pwsh -File scripts/build-apk-013.ps1 -Fast`，PATH 里 `/usr/bin` 在前的 `tar` 被注入完整性门禁继承，于是 `tar -tf D:\coding\...\snap-final2.tar.xz` 被 GNU tar 解析成「主机 `D`」，报 `tar: Cannot connect to D: resolve failed` → 门禁判「注入产物成员不完整」并拒绝打包。**这不是缺陷，是环境**：同一棵树在 PowerShell 里跑全链是绿的。
    修法（二选一）：① 把构建链放在 **PowerShell** 里跑（推荐）；② 必须在 Git Bash 里跑时，显式把 Windows 目录提前：`PATH="/c/Windows/System32:/c/Windows:$PATH" pwsh -File scripts/build-apk-013.ps1 -Fast`（这样 `tar` 解析到 Windows bsdtar）。
    同族陷阱（同一轮踩过，一起记）：`robocopy` 的参数 `/MIR /XD` 会被 MSYS 路径转换吃掉（报 `ERROR 2 ... plugins$p\`，rc=16 一文件未拷）→ 加 `MSYS_NO_PATHCONV=1` 且**用正斜杠**写源/目标（`robocopy "plugins/$p" "dsh-mobile-apk/plugins/$p" /MIR /XD node_modules`）。**判据：打包失败先看报错是不是「路径/工具被解释错」，再怀疑代码——本轮两次都不是代码问题。**
167. **渐进披露的解锁前置对模型不可见：模型如实报「工具不存在」，用户看到的是「工具全不可用」（2026-09-19 设备实测，用户第三问的另一半真因）**：`capability gate` 在 `agent/created` 时把 `DEVICE_TOOLS` 全部掩蔽，只有模型**主动调用 `android_capabilities { group }`** 才逐组解锁；而组锁存在内存里 ⇒ **引擎每次重启（重装/崩溃重启/换版本）都重置**。实测现场（MuMu x86_64 / MiMo 2.5 / 新装包）：用户（与套件）说「把应用拉到虚拟屏上」，模型的回答逐字是
      - 「DONE — `android_app_launch` **不在当前可用工具列表中**，无法执行。」
      - 「DONE — but the required tool (`android_shell_exec` or `android_ui_click`) **is not available in my current environment**, so the click could not actually be executed.」
      **它没说谎**：那一刻工具列表里确实没有 `android_*`。用户看到的现象因此是「各种工具在 virtual-only 状态和不存在一样完全不可用」——与范围门、通道状态都无关，纯粹是**解锁前置没有被工具面暴露出来**。弱模型（本项目专用测试模型 MiMo 2.5）不会自己去读 skill 目录猜出这一步；强模型可能靠 `android_capabilities` 的存在硬撑过去——这正说明「拿强模型验收」会掩盖该缺陷。
      当前处置（不改设计、先让验收可跑）：设备套件在任务文案里显式写明「先调 android_capabilities 解锁 phone 与 virtual-display 组」这个**环境前置**（`verify-screen-scope-matrix.mjs` 的 `UNLOCK_PRECONDITION`）。
      **未修的真缺口**：解锁应有**可发现性**——候选修法：① facade 工具的描述里直写「设备工具默认掩蔽，先调我」；② 首次 `agent/created` 时不掩蔽、改为按首次调用自动解锁；③ 在工具列表里保留一个不可调用的占位说明。三条都要另做取舍（涉及 wire 预算与「模型第一眼看不到设备工具」的原设计意图），故本轮只登记，不擅自改。
168. **「只有 ADB / 纯 Shizuku」下控件树曾经只有一条烂路：`android_ui_tree` 只回 XML 文件路径（2026-09-19 用户实报 + 本轮实修）**：用户口径「猜像素就是折磨」，要求 `android_ui_tree` 做到**与无障碍同等体验**。修前实测该工具的成功返回只有 `treeXmlPath`（一个本地文件路径）+ 一句「控件树已导出」，**既不产出 ref、也不写 `uiCache`**，因此模型拿到它之后**无法用 `android_ui_click/scroll/input` 按 ref 操作**，只能自己读 XML 或猜像素——而它的描述又写着「【ADB 专属 / 兜底】……日常优先 android_ui_dump」，在纯 Shizuku（无障碍关）下 `android_ui_dump` 恒不可用，等于把模型支去撞墙。
    真因是**接线缺失，不是能力缺失**：uiautomator XML 的解析器与剪枝/落明细/写缓存管线**早就存在**（`plugins/dsh-android-manage/src/ui-tree.ts` 的 `parseUiTreeXml`/`checkUiTreeParse`/`pruneNodes`），只是 `android_ui_dump` 的 ADB 回退在用、`ui_tree` 没用。
    修法（单一来源，禁止两份实现）：把那条管线抽成 `uiautomatorTree()`，**两个工具共用**；schema 抽成 `TREE_SCHEMA`、行渲染抽成 `nodeListLines()`，`treeOutput()` 两处共用——「同等体验」因此是**构造上成立**的，不靠两份代码保持同步。描述改为「ADB / 纯 Shizuku **主路**」，明写「无障碍未开启时这就是控件树的唯一来源」与「只读默认屏（虚拟屏走别的路）」。
    判据（可判红，`plugins/dsh-android-manage/test/ui-tree-parity.test.mjs`）：① **同形**——两工具的 `output.schema` 逐字段深度相等（漂移即回归）；② **可用**——无障碍关时 `ui_tree` 返回节点数组、`count===nodes.length`、带 `detailHandle` 与每节点中心坐标；③ **可操作**——清单里的 ref 经 `android_ui_click` 必须恰好注入一次 `input tap <cx> <cy>`（模型只报 ref，**像素由引擎算**）。
    实现坑（同轮踩过）：共享 output 一旦把 schema 根放宽为 `json`，`render` 的参数就会被上下文推断取代——**独立 const 的 render 拿不到上下文类型会退化成隐式 any**，参数显式写成 `unknown` 才逆变兼容；另外 `schema` 抽取时别把外层的 `schema:` 包装一起套进去（运行时会报 `UNSUPPORTED_SCHEMA`，而 TS 因为 `as unknown as` 完全不报）。
169. **通知消费只靠一次文件事件：事件一丢就永久停摆，而「另一个消费者还活着」把现场伪装成正常（0.14.1 真机实报 + 本轮实修）**：真机（V2425A / arm64 / SDK 36）上用户报「消息有但不弹横幅；必须划到后台才收到」「悬浮球长按查看汇报没有内容」。取证三份文件给出**同一个**形状：`files/home/.dsh/.notify.ndjson` 从 8810 长到 9402 B（引擎确实写出了 `kind=report` 行），`shared_prefs/dsh-notify.xml` 的 `notify.offset` **冻在 8810**，`files/notify-responder.log` 里没有任何 `kind=report` 的投递记录。即「文件在长、指针不动、一条也不投」——而同一时刻 `WatchdogV2` 的 `notify-debug.log` 还在按时更新，于是「通知面整体是活的」这个假象成立。
    **真因（结构性）**：`NotifyStore.drain` 的触发点只有两个——`FileObserver` 的事件回调与进程启动时那一次；`NotifyStore` 内**没有任何 Timer/Handler/协程**。一次事件丢失（watcher 构造失败被吞、落盘方式换成「临时文件 + rename」而位集只有 `MODIFY|CREATE`、目录 inode 被换掉导致 inotify 监视静默失效——快照重解包就会重建 `files/home/.dsh`）即**永久停摆**；而 poll 驱动的 `WatchdogV2.consumeTaskDoneMarkers` 照常工作，正好解释「旧信道还活着、新信道死了」的不对称。
    **可控复现（无需等真机复发，MuMu x86_64 实测）**：给同一个 inode 建第二个目录项，从那个名字追加——事件名不是 `.notify.ndjson`，白名单直接忽略，而文件长度确实在长：
    ```bash
    S=127.0.0.1:16416
    adb -s $S shell "run-as com.dsharnessmobile.shell ln files/home/.dsh/.notify.ndjson files/home/.dsh/.notify-inject"
    printf '%s\n' '<一条真实的 report 行>' | adb -s $S shell "run-as com.dsharnessmobile.shell sh -c 'cat >> files/home/.dsh/.notify-inject'"
    # 20 s 后：文件 8733 -> 9064 B，而 notify.offset 仍是 8733，探针零 dispatch  ← 复现成功
    ```
    修法（三条互补，缺一条都不够）：① **兜底驱动**——`NotifyStore.drainTick` 挂到**既有看门狗 tick**（`EngineService` 每 5 s 一拍、持唤醒锁，且是现场唯一被证实还活着的消费者），不自起 Handler（多一处生命周期 = 多一处和事件一起死的东西）；② **监听位扩到 `MODIFY|CREATE|CLOSE_WRITE|MOVED_TO|DELETE|MOVED_FROM`** + 白名单命中 `FILE_NAME`/`ROTATED_NAME`/`path==null`；③ **`drain` 加锁 + 先投递再推进偏移**（三个驱动者并发跑同一份 offset 会重复投递——现场实测同 id 80 ms 内被投 5 次；先推进再投递则会静默丢）。
    取证面同时补齐：每行消费记 `notify drain trigger=<start|tick|watch:名字> … offset a->b len=n`，tick 每 5 分钟记一行 `notify tick alive ticks= lag= watchEvents= watchEventAgeMs=`——**「文件在长但 watchEventAgeMs 一直很大」就是 watcher 失聪**，这一对读数把下次复发的定位从「三份文件对表」压到一行。
    判据（可判红，`NotifyConsumptionStallTest.kt` 五例 + `NotificationContractTest.消费必须有事件之外的兜底驱动`）：①监听位必须含 `MOVED_TO`/`CLOSE_WRITE`（旧位集必红）②`drainStep`/`advanceOffset` 的 Skip/Rotated/Read 与单调性③同 id 同内容窗口内判重复、内容变/窗口外/换 id 不判④尾部倒读只取最后一条 report 行且丢弃被截断的首行；**外加源码级断言「兜底入口写了必须真被 tick 调用」**——防「兜底写了没人调」这类新型假绿。
170. **`seedPhoneControlPreset` 对缺席文件直接 `readText()`：phone-control 预设在任何**干净安装**上恒「加载失败」，且每次启动重试都不自愈（0.14.1 真机实锤，本轮实修）**：预设页「自定义」下 `phone-control` 恒挂红标「加载失败」，文案逐字为 `the composition file agent.cordis.yml is missing — the directory still occupies the id; delete it or restore the file`。
    取证三份事实**互相排除**：① `logcat` 有 `W dsh-engine: phone-control preset seeding failed` + `java.io.FileNotFoundException: …/.agent-presets/phone-control/skills/phone-control/SKILL.md: open failed: ENOENT (No such file or directory)` + `at com.dsharnessmobile.shell.EngineManager.seedPhoneControlPreset(EngineManager.kt:475)`，且**每次引擎启动都在同一行重炸**（实测某次启动的 9 ms 内连发 4 轮）；② `.agent-presets/phone-control/` 四个层级目录的 mtime **精确到纳秒完全相同**（= 一次 `mkdirs()` 的产物）、目录内**文件数为 0**；③ 以**同一 uid** 手工向同一路径写文件**成功**，`/data/user/0/…` 与 `/data/data/…` 两种写法均可 ⇒ **不是权限、不是属主、不是路径解析**。
    真因：`if (skillFile.readText().trim() != PHONE_CONTROL_SKILL.trim())` —— `File.readText()` 在文件缺席时**抛 `FileNotFoundException`**（不是返回空串，Kotlin 没有「读不到给默认值」的语义）。该异常被本函数外层的 `catch (t: Throwable)` 吞掉，函数**当场返回**，于是它后面的三步**一步都没跑**：`customSkillDirs` 注入、`agent.cordis.yml` 从内置 `standard` 预设拷贝、`preset.yml` 写入。而函数末尾的幂等早退判据正是 `if (File(dir, "preset.yml").exists()) return` ⇒ `preset.yml` 永远写不出来 ⇒ 每次启动都从同一行重炸，**永不自愈**（这是确定性死锁，不是偶发）。
    回归出处：#141「fix: phone-control 预设 SKILL 每次启动刷新」把播种语义从「**只在缺失时**播种」改成「**每次启动刷新**」，顺手假设了文件一定在场——而它的验证写的是「**设备侧已热修验证**（`SKILL.md` 含 `android_ui_global`，grep=1）」，热修的前提恰恰是**那台设备已经有这个文件**（#138 播过种）⇒ **干净安装路径从未被测**。#190 在同一段之后追加 frontmatter 与 `customSkillDirs` 注入，验证括号同样明写「存量升级路径验证」，也够不着这条路。**教训：把「刷新」从「缺失才做」改出来时，必须专门验一次「目标不存在」的初态；热修验证天然带着已存在的现场，不能当干净安装的证据。**
    修法：先判在场再读，缺席视同「需要刷新」——`val existingSkill = if (skillFile.isFile) skillFile.readText() else null`，随后 `if (existingSkill?.trim() != PHONE_CONTROL_SKILL.trim())`。
    判据（可判红，`CallSiteContractTest.phoneControlSeedingToleratesAnAbsentSkillFile`）：① 真源表达式 `if (skillFile.isFile) skillFile.readText() else null` 必须在场；② 裸读形态 `skillFile.readText().trim() != PHONE_CONTROL_SKILL` 必须消失——**撤掉守卫即红**。为何用源码契约而非行为测试：`seedPhoneControlPreset` 依赖 `Context`（`context.filesDir` / `context.assets`），纯 JVM 拿不到，与 `CallSiteContractTest` 头部自述的适用面一致；判据一律走 `memberBody` 取函数体（整文件正则跨进相邻成员会误报，见该类教训）。
    设备复验（真机实测，0.14.1）：补一份在场 `SKILL.md` 后重启引擎——`logcat` **首次出现**成功路径的两条日志 `phone-control preset seeded -> …` 与 `phone-control preset: customSkillDirs injected into skill-filesystem row`（修复前从未出现过），`agent.cordis.yml`（13054 B）与 `preset.yml`（187 B）落盘；`agent.cordis.yml` 与内置 `standard` 逐字 `diff` **只差注入的那 3 行（+126 B）**，故与能正常加载的 `standard` 同源，加载性有保障。**注意（勿写错）**：`customSkillDirs` 注入与播种在**同一次启动内**先后完成（19:51:22.825 播种 → .835 注入，间隔 10 ms），因为 `shellEnv()` 在启动路径上会被调用多次 ⇒ 函数第二轮即走到注入分支；不要写成「要下一次启动才生效」（初稿曾如此断言，实测推翻）。
171. **文件写工具在 Android 上建不了新文件：`createIfAbsent` 的 link(2) 没有回退，而退役记录以为上游早就覆盖了它（0.14.1 真机实测 + 本轮实修）**：真机上 `write` 工具报 `EACCES: permission denied, link '<目录>/.<文件名>.<pid>.<uuid>.tmpdir/<文件名>.tmp' -> '<绝对路径>'`，**而覆盖已存在的文件完全正常**——症状是「只能改，不能建」，很容易被当成偶发。
    **真因（结构性，三段链路）**：① `dsh-fs-observation-policy` 对「未观察过／确认不存在」的路径判写意图 `createIfAbsent`；② `dsh-fs-local` 把它透传进 `writeFileAtomic`；③ 该分支**只能**用 `link(2)` 做 no-replace 发布，`catch` 里直接 `throwGuardedCreateFailure` 抛出、**没有任何回退**（对照：覆盖路径走 `rename`，Android 上正常）。Android 应用域 SELinux 拒绝 hardlink（`EACCES`，denial 被 dontaudit 静默）——与坑位 #77 同一 sepolicy 限制的第 4 个站点。
    **判定性实测（三连 + 反证）**：`write` 新建失败 / `write` 覆盖成功 / `edit` 修改成功；同域内 `ln a b` 直接 `Permission denied`（排除 DSH 自身因素）。
    **退役记录为什么没接住**：RUNTIME-PATCHES §「已退役资产」写的是「`fs-local-index.js` 0.13.3 批退役——link(2) 回退族**改由构建期补丁承担**」，但 §7.1 构建期补丁表里**没有 `dsh-fs-local` 行**，且当前快照内 `dsh-fs-local/lib/index.js` grep 不到既有约定的回退标记 `dsh-mobile link->rename fallback`（0 次）。EngineManager 注释同轮的判断「fs-local（rename fallback is upstream-native）」对 0.1.5-rc.1 也不成立：上游把 `rename` 用在**替换**路径上（那是它的正常路径，不是回退），而后来新增的**独占创建**路径又裸用了 `link(2)`。
    **教训**：退役理由「上游已原生覆盖」必须**逐站点**核对，不能按文件整体判定——上游会往同一个文件里继续加新的 `link(2)` 站点。
    **修法**：`EACCES`/`EPERM`/`ENOTSUP` 时改用 **O_EXCL 占位 + rename** 等价实现 no-replace（**不得裸用 rename**：那会静默覆盖并发创建者的文件，把 `link` 的 `EEXIST` 语义变成死代码——这正是坑位 #170（补丁 `publish-exclusive-F7`）修过的形状）；`rename` 失败必须回收占位，否则留下 0 字节目标让之后每次创建都输掉占位竞争。构建期 `fs-local-link-F8` + 运行时 asset `fs-local-index.js` 双路同源。
    **判据（可判红，`scripts/patches/tests/fs-local-link-f8.test.mjs` 19 项）**：① 锚点与接线（权限错误才回退、非权限错误仍走原拒绝路径、`internals` 透传）② 行为三路——占位成功即 `rename` 发布且不回收、占位 `EEXIST` 走原拒绝路径且不 `rename`/不回收（独占语义保住）、`rename` 失败回收占位（带 `force`）并原样抛出；撤掉回退或改成裸 `rename` 即红。该测试支持 `--asset` 由 `check-runtime-assets.mjs` 直测资产本体。
172. **启动页 APK 自更新在 arm64 设备上恒失败：`assetName` 按开发脚本口径拼 `arm64`，而 GitHub Release 资产是 `arm64-v8a`（0.14.1 真机实锤 + 本轮实修）**：arm64 真机点「检查更新」不出现「下载并安装 vX.Y.Z」，而是失败文案 `检查失败：latest release v0.14.1 无 arm64 资产（dsh-mobile-apk-v0.14.1-arm64.apk）`；同一版本在 MuMu（x86_64）上完全正常。
     真因（两套 ABI 命名口径混用）：本仓 ABI 命名有两条互不相通的链——`scripts/build-apk-013.ps1`（本地/开发产物）出 `dsh-mobile-apk-v<版本>-arm64.apk`，`scripts/build-release.ps1`（GitHub Release 资产，按 `docs/RELEASE.md` 第 6 节约定 `abi = arm64-v8a | x86_64`）出 `dsh-mobile-apk-v<版本>-arm64-v8a.apk`。`UpdateChecker.assetName()` 的旧注释逐字写着「须与 scripts/build-apk-013.ps1 的 Copy-Item 命名逐字一致」，即按**开发口径**拼接，却在 `checkLatest()` 里拿它去匹配 **Release 资产名**；同一处注释还自称 `abi ∈ {arm64, x86_64}`，与发布约定直接矛盾。发布侧第 166 行的 ABI 表（`n='arm64-v8a'`）与测试 `assetNameMatchesBuildScriptProductName` 的断言（`…-arm64.apk`）把这个错误期望**固化了两遍**，两边各自自洽，静态门禁拦不住。
     **为什么开发循环看不见**：`x86_64` 在两条链上**同名**，只有 arm64 分叉；而 §2.1 的三层验收主跑 MuMu **x86_64**，真机只在发布前补充门禁 ⇒ arm64 这条分支**从未被走过**。`abiFrom()` 那条「带 ARM 翻译层的 x86 设备必须以首选 ABI 为准」的判据反而成了掩护——它保证 MuMu 走到 x86_64，恰好是唯一不踩坑的分支。
     回归出处（**本条已按实测更正**）：`arm64-v8a` 口径**不是** `c7600f5d` 引入的——该 commit 对 `scripts/build-release.ps1` 的 diff 里 `arm64-v8a` **零命中**（实测 `git show c7600f5d -- scripts/build-release.ps1 | grep -c arm64-v8a` = 0）。`git log -G"n='arm64-v8a'" -- scripts/build-release.ps1` 只命中 `cf05fe6`（2026-08-27，`feat: 云端构建自包含（从源重建快照，去除协调库依赖）(#93)`）与 `6a86590`，且 `git show v0.14.0:scripts/build-release.ps1` **已经是** `n='arm64-v8a'`。真正的偏差成因是**装配链换用**：`build-release.ps1` 的发布口径早在 2026-08-27 就存在，但 v0.14.0 的 Release 资产实测是 `-arm64.apk`（未用该脚本装配），**v0.14.1 才改用 `build-release.ps1` 组装 Release**（`release/v0.14.1/notes.md` 明写双 ABI `arm64-v8a` + `x86_64`），偏差因此在 0.14.1 暴露。三天后 `fix(0.14.1): 批 6 引导页/权限/更新` 又动了 `UpdateChecker.kt`，两处命名始终未对齐。**该归因更正不影响代码修复的正确性，但会误导后人定位，故一并改。**
     修法：`assetName()` 归一到**发布口径**——`val releaseAbi = if (abi == "arm64") "arm64-v8a" else abi`；同时把 `abiFrom()` 与 `assetName()` 的注释改成各自真实职责（前者是**设备 ABI 家族名**，后者才是**发布资产名**），消除「开发口径即资产口径」的暗示。`abiFrom()` 的逻辑与既有断言**一律不动**（其翻译层判据仍然成立，改动面越小越好）。
     判据（可判红，`UpdateCheckerTest.assetNameMatchesReleaseProductName`）：① `assetName("v0.14.1","arm64")` 必须等于真实发布资产名 `dsh-mobile-apk-v0.14.1-arm64-v8a.apk`，且无 v 前缀的 `"0.14.1"` 归一到同一名；② `x86_64` 两侧同名，不受影响；**撤掉映射即红**（回到 `…-arm64.apk`）。该测试是纯 JVM 逻辑，不需要设备即可跑。
     替代验证（本轮无法构建/跑 Gradle，如实记真因）：把 `abiFrom`/`assetName`/`isNewer` 的纯逻辑等比移植到 Node 逐例复算——既有 16 条 `isNewer`/后缀断言 + 4 条 `abiFrom` 断言 + 新增资产名断言共 **23 例全绿**；并以真实 v0.14.1 资产名做命中对照，复现「arm64 未命中 / x86_64 命中」，修后 arm64 转命中。**构建与三层验收（CDP + ADB 真机）仍需在开发机补跑**——本条只完成了代码层。
173. **快照内 git 的编译期 SHELL_PATH 等长重定位：落点必须晚于 7d（git.real 是那一步才诞生的），且白名单内绝大多数是符号链接（apk#247，0.14.1 真机复现 + 本轮落到产出链）**：git 的 `credential.helper`、`!` 前缀 alias、hook、`rebase --exec` 一律经 run-command 走 shell，而 shell 取的是**编译期写死**的 `SHELL_PATH=/data/data/com.termux/files/usr/bin/sh`（38 B，应用域不存在）⇒ 它们全部 `fatal: cannot exec ... No such file or directory`。真机上 `git --version` 正常，症状只在用到 helper 时才现，故长期被「git 存在且能跑」掩盖。
     真因（三类编译期路径里唯一没有运行时覆盖点的那个）：`--exec-path` 有 `GIT_EXEC_PATH`（0.13.0 的 `usr/bin/git` wrapper 已覆盖，issue apk#80/#87）、CA 有 `GIT_SSL_CAINFO`，而 shell 路径**没有任何环境变量可改**；`run-command` 对凭据助手一律 `use_shell=1`，取的就是 `SHELL_PATH`。
     **落点（本轮修正的关键）**：必须放在 `build-snapshot-013.mjs` 的**第 7d 步之后**。`usr/bin/git.real` 是 7d 里由基座 `usr/bin/git` 改名而来（此前不存在，且会被 7d 的 `rmSync` + `rename` 覆盖），所以本步**不能**与 `fix-shebang.py`（第 6 步）同阶段——放那里会被 7d 抹掉。本轮新增第 **7d2** 步，实现为 `scripts/lib/git-shell-path.mjs`。
     **白名单内 152 个符号链接 + 1 个目录 = 153 个非实体条目（本轮实锤，措辞已按实测精确化）**：`libexec/git-core` 共 181 个条目、其中 **152 个是符号链接**（另有 1 个目录 `mergetools`、28 个实体文件）；模块统计的 `skippedLinks: 153` 把该目录也计入了「非实体条目」——**判定行为无误，只有措辞需要精确**。含旧串的 12 个里 5 个是链接，且 `git-shell -> ../../bin/git-shell`、`scalar -> ../../bin/scalar` **指向白名单之外**。枚举时必须用 `lstat` 只认实体文件——用 `stat` 会跟随链接，等于借白名单越权改写 `usr/bin/` 下的文件。实际命中实体 **8 个**（`bin/git.real` + 7 个 git-core 实体）。
     修法：**等长**原地替换——38 B 旧串换成 `/system/bin/sh`（14 B）+ 24 个 NUL 填充。文件长度与 ELF 节表/偏移全不变，故不违反 `relocate-snapshot.py` 头部那条「ELF 不做变长重写」的禁令。用白名单而非「所有含旧串的 ELF」：快照内另有 node / dash / make / tar.real 等二十余个 ELF 含同一字面量（多为 help 文本），不在本 issue 的因果链上，一律维持原状。
     判据（可判红）：① 模块级自证 12 项——白名单命中数、等长、幂等、尾部标记未破坏、非白名单原样保留、**符号链接被跳过且不被写成实体**；把 `lstat` 换回 `stat` 即红。② 设备端 `check-prefix-residue.sh` 新增 **P4b**（静态：`git.real` 内不得残留旧串）与 **P4c**（功能：`credential.helper` 真能被 shell 拉起）——原 P4 只判「git 存在 / `--version` 能跑」，而旧串在场时这两条一样是绿的，自检因此长期假绿。**P4c 必须带 `-c core.askPass=`**：否则 helper 执行失败时 git 会回退到 askpass，可能取到环境里真实存在的凭据，使断言假绿**且会把凭据打印出来**。
     **真机对照（本轮拿真品 git.real 做修前/修后）**：修前 `fatal: cannot exec 'f(){ ... }; f get': No such file or directory`；修后同一命令返回 `username=u`。8 个实体文件修后逐文件字节数与原文**完全相同**（`bin/git.real` 3,562,128 B、`git-remote-http` 2,010,824 B、`git-daemon` 1,950,560 B 等）。
     残留（勿当成已清）：① `pkg upgrade git` 会带回旧串（配方在 Termux 侧，快照侧改不了）——P4b 的静态断言正是为这种复发准备；② `/system/bin/sh` 是 Android 的 mksh 而非快照内 dash，`-c` 与 `!` alias 语义与 Termux 下略有差异，实测可用但不宜假设等价；③ 本轮只完成代码层（无 WSL 构建环境），构建 + 三层验收（CDP + ADB 真机）需在开发机补跑。

174. **上游 peer 门禁与 npm 解析用的是两套 semver 判据，caret 地板留在旧代会在安装期就炸（2026-09-24 追 0.1.7-rc.1 实锤）**：上游 `app-boot/src/plugin-compatibility.ts:77` 判兼容用 `semver.satisfies(runtime, range, { includePrerelease: true })`，而 **npm 自己解析 peer 时不带 `includePrerelease`** ⇒ 同一个 `^0.1.1-rc.2` 在运行时门禁里放行 0.1.7-rc.1、在 `npm install` 里却判不满足。叠上冻结载体就更狠：`@deepseek-ai/dsh-client-runtime` 只发到 **0.1.1-rc.2**（引擎主版本线从来不含它），它自带 16 条 `^0.1.1-rc.2` peer，把它拽进来的仓装 rc.1 时直接 `ERESOLVE`（实测 `plugins/dsh-android-vdisplay`），错误文案指向的却是「dsh-tools 的 peer dsh-agent」——真因在传递图上，不在被点名的那条边。
    **修法（两件，都不许留）**：① 追版时 caret **地板随版抬**（`scripts/bump-plugin-pins.mjs` 按 `contract.json` 一次性抬，形态保留），别只改精确钉；② 只为拿一个类型而依赖冻结载体 = 把一个时代的引擎图拽进安装面 —— 客户端类型按上游自身写法拿：`import type { Context as ClientContext } from '@deepseek-ai/cordis'`（见 `dsh/packages/client/locale/src/client/index.ts:7`），本仓 `dsh-client-ui-responsive` 一直就是这么写的，只有 bridge/vdisplay 两个入口当年抄了 `dsh-client-runtime/client`。
    **判据**：`scripts/check-contract.mjs` §7 拿**设备侧同一个 semver 库**在构建前复刻上游判定（`--runtime <不可满足版本>` 是它的反证档），§6 的 `contract-pin-gaps.json` 让「钉未对齐」必须显式声明、一旦对齐不删条目即红。教训半条：**写死版本号的反例会在抬版后静默失效**——本轮 `--self-test` 就有 2 例这么失效（§7 反例从「装成 0.1.7-rc.1」改成「装成 0.0.1-rc.1」，§9 反例改从 `contract.baseline` 取值），反证必须与进度无关才可重跑。

175. **面板宽度有两份公式而其中一份是死代码，转屏又没人重算——横屏体验与「窗口比内容宽」两类假象同源（2026-09-24）**
    **现象**：横屏（1600x900）上面板看起来「没用上多出来的宽度」；反过来在竖屏打开面板再转横屏，面板保持竖屏宽度；
    而代码里 `OverlayPanel.buildUnit()` 开头明明也算了一次 `width`（屏宽 - 64dp - 32dp，封顶 400dp）。
    **真因**：① 那个 `val width` 在 `buildUnit()` 全文**无人消费**（实测：`buildUnit` 作用域内 `width` 只出现在声明行），
    面板宽的唯一生效口径是 `OverlayService.showPanel()` 里给窗口的 `panelW`——两份公式（还互不相同）只有一份生效，
    留着会让后来人以为改它能改面板宽；② 两个 Activity 都声明 `configChanges="orientation|screenSize|screenLayout"`
    （不重建），`OverlayService.onConfigurationChanged()` 只重刷主题 + 球坐标 + `positionPanel()`，
    **从不重算窗口宽度**（`panelW` 是 `showPanel()` 的一次性局部量），`hidePanel()` 也不清 `unitView`，
    所以没有任何路径会在转屏后替它换宽——不是概率问题，是结构性无人负责。
    **修法**：① 删掉 `buildUnit()` 里的死 `val width`，宽度口径收敛到 `OverlayService.panelWindowWidth()` 单一函数；
    ② `onConfigurationChanged()` 在面板展开时按新屏幕重算 `pp.width` 并 `updateViewLayout` + 重定位。
    **同类（本条只修了汇报栏，会话选择器**未**改——见下面判据）**：抽屉/浮层窗口高度若只按
    `heightPixels` 取比例，横屏会被压没。`OverlayReport` 的 `maxH = sh * 0.40f` 已加 300dp 地板，
    并用「屏高 - 24dp」封顶（地板永不会把抽屉顶出可用屏幕）。
    同形态还在 `OverlayPanel` 的会话选择器：`maxH = screenH * 0.45f`（横屏 405px=270dp，约 6 行），
    但它是 **ScrollView 内的窗口高度**（列表可滚，不构成「条目够不到」），
    ⇒ 本轮**不动它**，等设备层量出「横屏可见行数 / 用户是否需要多次翻页」再决定，不凭比例猜。
    **设备几何实测（校准基准，勿沿用旧值）**：16416 `user_rotation=0`，natural `900x1600 @320dpi`
    ⇒ 可用 900x1600、density 2.0、450x800dp；16384 `user_rotation=1`，natural 同为 `900x1600`
    但 `@240dpi` ⇒ 可用 **1600x900**、density 1.5、1066x600dp。
    注意 `wm size` 报的是 **natural** 尺寸（两台都显示 900x1600），横屏只能从 `user_rotation` 与
    `dumpsys window` 的当前 frame 判读——照 `wm size` 判断方向会得出「两台都是竖屏」的错结论。
    **判据**：几何类改动必须过竖屏 16416 与横屏 16384 两个方向的 tap 级实测（AGENTS §2.1.6）——
    DOM/CDP 断言看不见这类缺陷（§2.1.4）。

176. **退役 combo-lazy-A4：它的收益声明是 0.1.5 时代的量级，上游 0.1.7 惰性化之后结构性无对象；撤它时又牵出 C5 的两条门禁缺陷（2026-09-25）**
    **现象**：`combo-lazy-A4`（engine 补丁：把 `compose()` 推迟到首个图读者、启动期 flush 只标脏）账面收益是
    「9-14 次全表重算（单次 1.8-3.1s，占 LISTEN 墙钟 88%）收敛为 1 次」，看起来是启动性能支柱。实测却不成立。
    **真因（三支）**：
    ① **收益的量级属于旧代上游**。0.1.7 已把 combo 载荷原生惰性化（`dsh/packages/client/modules/README.md`
    「creates combo descriptors without building response bodies」；`src/index.ts:384 lazyBody`），单次
    compose 只剩个位数 ms（设备真值 5-9ms），「2.8s × 9-14 次」的对象不存在。
    ② **裸树只 compose 2 次，不是 9-14 次**（同基线 0.1.7-rc.1 离线 A/B，双臂零 failures）：构造函数先空表
    `this.composed = this.compose()`（records=0，2.27ms），随后 flush 带真记录再 compose（records=67，3.97ms）。
    A4 省掉的是**空表那次**，并把带真记录那次从构造期挪到**首个图读者**（= 首个页面请求路径）。
    A4 臂 1 次 5.79ms ⇒ 总量与裸树同量级，**位置反而更靠近 TTFB**（实测 HTTP−LISTEN 竖屏 557ms / 横屏 1472ms），
    属「位置为负」。
    ③ **撤它时发现 C5 门禁本身是空的**（两条独立缺陷）：(a) `parseProbe` 的
    `/\[perf\] boot singles=(\d+|n\/a)/` **缺 `-1` 分支**，而 P1 在计数缺席时故意打 `singles=-1`（绝不省字段）
    ⇒ 解析返回 `undefined`，C5 对设备真值**恒不可判定**；(b) C5 的正向对照只认
    `globalThis.__dshMobileComboLazyStats.singleBuilds`——那是**已撤销的 A5** 装的计数器，A5 退役后它
    **没有任何生产者** ⇒ 对照永远「没跑起来」，于是「boot singles 恒 0」这条断言在任何环境下都不构成证据。
    **修法**：① registry 31 → 30 条，`apply-patches.mjs` IMPLS 移除 A4 全符号（`ensureComposed` / `composeDirty`），
    `combo-probe-P1` 的 `requires` 清空（P1 保留：C2/C4/C6 仍消费它）；② C5 解析补 `-1` 分支；③ 正向对照改落
    **上游自己的惰性契约**——离线直驱打过 P1 的引擎树，断言单条 URL 命中 200 + 载荷含该 id + `body()` 两次
    调用返回**同一 promise**（`lazyBody` 的 memoize 契约）；④ C5 判据改三态（`0` → 惰性成立；`> 0` → 判红；
    `-1`/缺读数 → 由正向对照裁定，对照真跑通过即等价成立，跑不起来如实 SKIP），**既不恒绿也不恒红**；
    ⑤ C3「compose ≤ 2」**不放宽**（裸树正是 2 次，阈值仍可满足，注释改写明裸树事实）。
    **判据（可证伪）**：① `node scripts/check-boot-budget.mjs --self-test` 必须全绿，且其中 5 条新用例钉住
    C5 四态——「`-1` + 对照跑过但失败 → 判红」证明判别力没因三态丢失；② 真数据跑
    `node scripts/check-boot-budget.mjs --segments … --probe …`：设备真值 `singles=-1` 时 C5 由 SKIP 转 PASS
    （SKIP 1 → 0）；③ 回归测试 `combo-lazy-a4.test.mjs` 已改写成「撤销不变量守卫」，把 A4 id 塞回 registry 即
    判红（实测 2 项失败），还原即绿。
    **为什么记进坑位**：「补丁的收益声明会随上游版本过期，但补丁自身不会自动消失」——退役判据必须落在
    **同基线 A/B 实测**上，而不是补丁注释里那句当年成立的数字；连带发现的门禁缺陷还说明「门禁的正向对照
    依赖一个会退役的补丁符号」本身就是漂移源。

177. **热推脚本（hot-push.mjs）长期「自称可用、实际每个落点必失败」：adb push 建的 stage 目录对 run-as 身份不可列目录（2026-09-26）**
    **现象**：`node scripts/hot-push.mjs --serial 127.0.0.1:16416 --plugin plugins/dsh-android-vdisplay` 恒失败，
    两个 profile 落点都报 `cp: /data/local/tmp/dsh-hot-push/lib/.: Permission denied`，退出码 1。
    脚本头注释与实际用法都宣称它可用，而它**从来没有成功过**——因为没人真跑过它（此前开发循环一律走全链打包）。
    **真因**：`adb push` 在 `/data/local/tmp` 下新建的目录权限是 **`0771`**（`drwxrwx--x shell shell`）——
    others 位只有「可穿越」（`--x`）**没有「可读」**。而脚本用 `cp -r <stage>/lib/. <target>/` 复制，`cp` 递归时
    **必须列目录内容**才对，于是以 `run-as`（`u0_aXX`，属 others）身份读 stage 恒得 EACCES。
    **注意这不是「stage 里文件权限不对」**：文件本身是 `-rw-rw-rw-`（可读），失败的是**目录列举**这一步。
    **修法**：`adb push` 之后加一步 `adb shell chmod -R 755 <stage>`（只读拷贝源，放开 others 读+穿越即可，
    不需要写权限给 run-as）。`scripts/hot-push.mjs` 已实修。
    **判据（可证伪）**：① A/B 实测——不 chmod 时 `cp: …/lib/.: Permission denied`；chmod 755 后同一命令
    输出 `OK` 并列出 5 个条目；② 修复后脚本自身输出 `HOT-PUSH OK（6 文件 × 2 profile）`、exit 0。
    **绕法（不推荐，仅作诊断）**：手工逐个 `cp -f <file> <target>/` 能成功（不列目录 ⇒ 不受权限影响），
    这正是「为什么当初偶发手动热推看起来能行、而脚本从来不行」的原因。**遇到 Permission denied 先查本条，不要手工绕。**
    **为什么记进坑位**：这条同时暴露了**第三条**「文档承诺 ≠ 可执行面」——`dsh-mobile-apk/AGENTS.md` §2 一直教这条命令，
    而 `scripts/hot-push.mjs` **只存在于协调仓**，apk 自包含树里那条文档指向一个不存在的文件。
    故同批把它登记进 `check-patch-mirror.mjs` 的 `MIRROR_TOP`（单边演进即判红），并同步镜像脚本本体。

178. **「App 重启无效」= 根因在 Shizuku 侧的 UserService 实例，只清进程内标志位永远不会好；必须 `remove = true` 强制移除（2026-09-26，P1）**
    **现象**：Shizuku 已授权、通道一度「可创建」，随后跳成「需要准备」；**重新授权与重启 App 均无效**，设置页刷新多少次都停在坏态。
    **真因**：**「App 重启无效」本身就是决定性证据**——进程内任何脏标志位都会被重启清掉，既然重启没用，坏态就不在我们这一侧。
    它指向 **Shizuku 侧那个 UserService 实例已经僵尸化**：绑定请求发出后既不回调也不抛。此时就算我们把 `service = null`、把绑定标志位清零，
    下一次 `bind` 仍会打回**同一个坏实例**，于是表现成「按钮点了毫无反应」。
    **修法（`ShizukuTransport.resetConnection`）**：三件事缺一不可 ——
    ① **承重墙**：调 `Shizuku.unbindUserService(args(app), connection, remove = true)`。该 API 在 AAR 里的实现是
    `IShizukuService.removeUserService(conn, forRemove = true)`（本仓对 AAR 实测 disassemble 确认），即让 Shizuku 管理器**移除**这个 UserService，
    下次绑定才会重建一个干净的。**这一步失败也不许中断重置**（`runCatching` 吞掉 + `Log.w`）——否则 Shizuku 侧已死时连「清空我们这一侧」都做不到。
    ② 清我们这一侧的记账：`service = null` / `connectedAt = 0` / **`bindLatch?.countDown()` 并置 null**（留着僵尸闩会让下一次 `ensureBound` 复用一个永不 countDown 的 latch，
    重置后仍只是「等满预算再报正在建立」= 按钮看起来没反应）；`ShizukuBindState.onReset()` 令 `bindingFlag = false` 使下一次 `beginAttempt` 必然放行。
    ③ **`ControlCarrier.invalidateShizukuCache()`**：caps 的 5s TTL 缓存必须立即失效，否则重置后最多 5 秒内界面仍报旧值，用户会认定按钮没用。
    **纪律**：本方法在设置页每次点击上**同步**执行（UI 高频路径），**绝不 await 新绑定**（与 `kickBind` 同纪律）；重置后的收敛交给既有 2s 轮询 + `kickBind`。
    返回的是**写后回读的 `status()`**，据此如实展示，**不承诺「已修好」**——能否恢复取决于 Shizuku 服务本身是否还在运行。
    **判据（可证伪）**：① 重置后 `bindAttempts` **递增**（证明确实又发起了绑定，而不是只把界面刷了一遍）；
    ② 反证：重置前人为造出「binding 在飞」的态，重置后断言 `binding = false` 且下一步能再次发起；
    ③ `caps.shizuku` 在重置后 5 秒内即反映新态（证明缓存真的失效了，而不是等 TTL 自然过期）。
    **为什么记进坑位**：按「重启无效」直觉去查代码是**方向相反**的排查——重启无效恰恰说明要往**进程外**找。这条坑把「症状→该查哪一侧」的映射钉住。

179. **出厂默认值 = 凭空造事实；未知必须保持未知（含「`reasoning === true` 推不出档位集」）（2026-09-26，P2）**
    **现象**：自定义供应商的路由在引擎目录里查不到对应模型时，思考档位/上下文长度/模态一律缺失，界面无可渲染。
    **错误做法（初版曾想这么干）**：给一个**出厂默认档位集**或默认上下文长度，让界面「先有东西可显示」。
    这等于**凭空造事实**——用户会看到一个我们其实并不知晓的能力声明，且它会被当成已确证的元数据继续流向模型与设置。
    **修法（来源梯，逐级只认显式声明，六级都不中就是「未知」）**：
    `S1 endpoint-descriptor`（问端点自己返回什么）→ `S2 vendor-descriptor`（按响应形状解析厂商 schema）→
    **`S3 models.dev`（新，跨厂商长尾；见 `src/models-dev.ts`）** → `S4 engine-catalog`（pi-ai 随包目录的精确 id 命中）→
    **`S5 user-fallback`（新，只在用户显式配了 `fallbacks` 时存在，出厂无默认值）** → `S6 active-probe`（需显式批准，因它发真实补全请求）。
    不变量（`capability-probe.ts` 文件头明载）：**没有任何一级报出的能力保持缺失（绝不猜测）**；**每个报出的能力都带 `source`**；
    `S3` 与 `S4` 同时描述同一 id 时**逐字段仲裁**——**分歧字段记为冲突且不写入**（「没有任何来源声明的事实保持缺席，而不是变成掷硬币」）。
    **特别提醒（本题最易犯）**：**`reasoning === true` 推不出档位集**。models.dev 的 `reasoning_options[]` 实测有**四种条目形态**
    （仅 `type` / `type`+`values` / `type`+`min`+`max` / `type`+`min`），只有 **`effort` 变体**才点名档位；裸 `type: 'toggle'` 或 `budget_tokens` **一个档位名都不给**。
    因此拿不到 `effort` 档位时**保持未知**，**不回退出厂档位集**（Lead 裁决）。
    **规模与纪律**：models.dev 实测 **223 provider / 8181 模型 / 压缩后约 1.3 MiB**；只保留上列字段（其余全丢），落盘前先量尺寸，超 `MODELS_DEV_MAX_BYTES`（8 MiB）拒写。
    **网络只在 `ensureModelsDev` 一处**：tick 路径传 `allowNetwork = false` 走**纯缓存读**（`$DSH_HOME/models-dev.json`），**0 次网络**；
    证据 = E-P2-4 单测（自动补给路径 fetch 计数为空 + 反证证明该计数面确实能观测 fetch + tick 的 describe 次数不因 S3/S5 合流增加，上界仍为 2）。
    **合流不是替换**：[0.14.2-preview-SHIZUKU-RESET-AND-MODEL-FILL.md](../../../docs/0.14.2-preview-SHIZUKU-RESET-AND-MODEL-FILL.md) §1 的对比结论是
    **两个实现合流**（S3/S5 作为新增两级插进既有四级），不是用一个替换另一个。
    **为什么记进坑位**：这类缺陷的形态是「界面看起来对、数据是编的」——最坏的一种，因为没有任何断言会红。

180. **快照指纹相同 ≠ 插件内容相同：设备验收必须逐文件核 sha256（2026-09-26，task-56 实证）**
    **现象（本轮实测）**：16384 横屏在**同一 APK、同一快照指纹**下，跑的仍是**修复前的旧 `client.js`**（`33072 B / e6da3471`），
    而仓库权威产物是 `33441 B / 1dc4feeb`。后果是横屏九键 keyCode 全为 0——**看起来装了新包，实际验的是旧插件**。
    **真因**：`.`snapshot-fingerprint` 只标识**快照包的身份**，不标识**设备上插件树当前的内容**。
    两者之间还隔着：热推/镜像是否真的落到该设备、profile 是否冷启动重装配、以及**该设备是否从来就没被更新过**。
    指纹一致只能证明「装的是同一个快照包」，**不能证明「树里的文件是同一份」**。
    **修法（验收纪律，不是代码修复）**：装机/热推后，对**每个受影响的插件文件**取设备侧 sha256 与仓库产物逐一比对——
    至少覆盖 `@dsh-android/*/lib/client.js`、`lib/index.js`、`dsh-model-capability/lib/*.js`；**两者必须逐文件一致**才谈验收结论。
    **判据**：本条是 E-B-2 的依据。任一片不等 ⇒ 该设备的验收结论**作废**（不是「差异可以解释」）。
    **为什么记进坑位**：它直接否掉了「指纹对上了就放心了」这个看似稳妥的惯例；且该缺陷**只会以「功能不生效」的形态出现**，不会报错。

181. **`robocopy /MIR` 镜像会把对端**正确**的 lockfile 覆盖成旧版；镜像前先核盘（2026-09-26，本轮实证）**
    **现象**：做 P1 插件镜像时执行 `robocopy plugins/dsh-android-vdisplay dsh-mobile-apk/plugins/dsh-android-vdisplay /MIR`，
    之后 `check-patch-mirror` 判红 `package-lock.json`。追查发现**被覆盖的 apk 侧才是对的**：
    apk 侧 lockfile 钉 `0.1.7-rc.2`（正确的），而**协调仓侧钉的是 `0.1.7-rc.1`（旧的）** —— `/MIR` 把旧的盖到了新的上。
    **真因（两层）**：
    ① `/MIR` 是**双向抹平**：它不判断谁新谁对，只让两边一致，于是**错的一侧可以污染对的一侧**；
    ② 更根本的一层：协调仓 5 个插件目录（bridge / manage / model-capability / vdisplay / shell-termux）的
    **`package.json` 声明 `0.1.7-rc.2`，而同目录 `package-lock.json` 仍钉 `0.1.7-rc.1`** —— 两文件自相矛盾，
    `npm ci --ignore-scripts` 在 5 个目录**全部 ERESOLVE 失败**（实测 exit=1）。apk 侧的 `ed78f5a` 批次修过这个问题，协调仓当时**漏修**。
    **修法**：① 镜像这类**生成物/锁文件**前，先对两侧取 `package.json` 声明的版本与 lockfile 内实际版本做一次核对，
    确认「哪一侧是权威」再决定覆盖方向；② 权威源修在协调仓（把 apk 侧正确的 lockfile 复制过来），
    而不是反过来让镜像把错误固化成「两侧一致」。
    **判据**：`check-patch-mirror` 对 `package-lock.json` 是**逐字节**比对（`MIRROR_TOP` 目录级），
    所以「两侧一致但都错」也能过门禁 —— **门禁只保一致，不保正确**。锁文件的一致性判据必须额外包含
    「lockfile 内版本 == 同目录 package.json 声明版本」。
    **为什么记进坑位**：`/MIR` 是文档反复推荐的镜像手法，而它在**对端更新**时是**破坏性**的；
    本例中它把一个真缺陷（协调仓 lockfile 陈旧）掩盖成了一次「镜像漂移」。

182. **只跑目标单测文件 ≠ 跑过该插件单测：改动跨模块时必跑聚合门禁（2026-09-26，本轮实证）**
    **现象**：改 `keybar/layout.ts` 与 `keybar/mount.ts` 后，只跑 `node --test test/keybar-layout.test.mjs`（10/10 绿）就宣称
    「单测全绿」。随后 `check-plugin-tests` 判红：`keybar-mount.test.mjs:433` 断言「留白变量写在**键条**上」，
    而本次改动正是把它移到了**终端根节点**上 —— 该断言按设计必须红。
    **真因**：`node --test <单个文件>` 只覆盖被点名的文件；同一插件的**其它测试文件**同样消费被改的模块，
    单文件绿**不能**推出插件绿。聚合门禁（`check-plugin-tests`）跑的是整目录，因此会红。
    **后果**：这是**自己给自己发假绿**——若聚合门禁没被跑，这个回归会随 PR 进主干。
    **修法**：改动落在某个插件的 `src/**` 时，收口一律跑聚合门禁（`node scripts/check-plugin-tests.mjs`），
    或至少跑该插件 test 目录**全量**（`node --test test/*.mjs`）；单文件只用于**开发中的快循环**，不得作为收口证据。
    **判据**：插件单测的收口证据必须是聚合门禁的整行输出（含文件数与项数），不得是单文件退出码。
    **为什么记进坑位**：单文件快循环是很自然的工作方式，而它与「验证充分」之间隔着一整类**跨文件断言漂移**，
    后者恰好是本项目测试里最常见的一类（断言写在 A 文件、被改的实现被 B 文件消费）。

183. **`build-release.ps1` 的快照输入必须是**注入后**产物，不是 pre-injection 快照（2026-09-26，本轮实证）**
    **现象**：把 `.deploy-tmp/snapshot-013/<abi>/snapshot.tar.xz`（引擎已 rc.2、但**尚未注入插件**）
    放进 `dsh-mobile-apk/snapshot/` 后跑发布链，在**第 0b 步**就被拒：
    `CHECK-API-ROUTE-AUTH FAILED (16): post-injection marker: web/dsh-undo-savepoint/lib/index.js; …`，
    16 条全是「marker 不在归档里」，随后 `CHECK-RELEASE-GATES FAILED -> 中止组装`。
    **真因**：发布链**先门禁、后注入**，而该门禁验的是**注入后**形态：
      - 第 60 行 `check-release-gates --run --require --snapshot-dir dsh-mobile-apk/snapshot` —— 在注入**之前**；
      - 第 114 行才 `python inject-snapshot.py` 做宿主注入；
      - 第 143-148 行的注释自述：0b 验的是「**输入**快照」，2f 才在注入后产物上复跑。
    ⇒ 即「输入」这个词的真实口径是**已经注入过的那份**（历史流程里它来自设备侧 make-snapshot.sh 的产出树），
    不是「未经注入的裸快照」。判据要求 marker 在场，而 marker 只可能来自注入。
    **修法**：把**注入后**快照喂进去 —— 本地链对应 `.deploy-tmp/build-/13-<abi>/snap-final2.tar.xz`
    （由 `build-apk-013.ps1` 产出，含 undo-savepoint / marketplace / @dsh-android 全套）。
    实测该份含 `dsh-undo-savepoint/lib/index.js` ×2（web+headless）、`dshmarketplace-plugin` ×2、
    `@dsh-android/dsh-android-bridge/lib/index.js` ×2，且引擎 = 0.1.7-rc.2。
    **判据**：`tar -tJf <快照> | grep dsh-undo-savepoint/lib/index.js` **非空** 才可作发布输入。
    **为什么记进坑位**：错误方向的直觉（「pre-injection 才是干净输入、让发布链自己注入」）看起来更合理，
    而实际口径相反；喂错方向的表现是 16 条 marker 缺失，很容易被误读成「补丁没进快照」而去查补丁。

184. **发布输入快照会随插件改动一起过期：`dsh-mobile-apk/snapshot/` 必须重出（2026-09-26，本轮实证）**
    **现象**：`dsh-mobile-apk/snapshot/` 里躺着 9/23 旧快照（引擎 `0.1.5-rc.1`，且不含本轮任何插件改动）。
    若直接跑发布链，会打出**引擎回退到 0.1.5-rc.1、且不含本轮修复**的包 —— 与本地全链验过的两个 APK
    完全不是同一个东西。同族于坑 180（指纹相同 ≠ 内容相同）：**输入源认错，验收全白做**。
    **修法**：插件改动后必须重跑 `build-apk-013.ps1`，再把 **snap-final2** 放进 `dsh-mobile-apk/snapshot/`。
    逐文件判据（不能只看指纹）：从待发布输入里抽出 `@dsh-android/<pkg>/lib/client.js`，
    与仓库产物取 sha256 **逐文件相等**。
    **顺带实测**：`.deploy-tmp/build-/13-x86_64/snap-final2.tar.xz` 在只重建 arm64 后会**仍是旧内容**
    （其内的 vdisplay client.js = `1dc4feeb…`，而仓库已是 `1c48647d…`）——即**「建过这个 ABI」不等于
    「这份快照是最新的」**，双 ABI 发布必须两个 ABI 都重出。

185. **页面「自然底边」与「可视底边」的差是真源；壳侧 IME 变量是已生效过的同一高度（2026-09-27，0.14.2-fx-1 实证）**
    **现象**：用户报「九个终端控制键仍旧会额外上抬，上抬距离还恰好是比键盘高一个键盘」。
    **真因**：壳侧 edge-to-edge 对**同一个** IME 做了两件事（`MainActivity.kt:254-279`）：
    ① 把 IME inset 施加到 WebView 自身的**布局尺寸**（`webView.setPadding(0, 0, 0, ime)`，注释自述是 #197 机制①的根治——
    让布局视口真的变短，浏览器就没有可平移的余地）；② **同时**把同一个高度推成 CSS 变量 `--dsh-android-ime-bottom`。
    插件侧旧 `computeBottomInset` 用「布局视口高 − 视觉视口高」当键盘高度，再与壳侧变量取 max ——
    吸收态下两者都等于同一个键盘高，但布局视口**已经**因此变短了，键条的自然底边早已到键盘顶，再加一份留白就是多抬一个键盘。
    CDP 实测（360 CSS 宽，键盘 300，键条高 53）：基线 `innerH=800 vvH=800 ime=0` → 键条 top 747；
    吸收态 `innerH=500 vvH=500 ime=300px` → 键条 top **147**（应 447）；抬升 600 = **两个**键盘高。
    **修法**：判据换成**自足量** `shortfall = max(0, 布局视口高 − (视觉视口高 + 视觉视口偏移))` ——
    不猜键盘多高，只描述「还差多少没让开」；视觉视口可用时壳侧 IME 变量**不参与**，只留作「视觉视口整个读不到」的兜底。
    修后同一组读数键条 top = **447**，抬升恰为 300（一个键盘高）。
    **两个必须记住的边界**（各有单测守着）：
    ① 视觉视口不可用（`height` 为 0）时**不得**算 shortfall —— `layout − 0` 会退化成「整个布局视口高」，
    那不是留白而是把内容顶到屏幕外；该分支一律交给壳侧兜底。（这一条是第一版实现漏掉的，被自己写的测试判红 `800 !== 300` 抓出。）
    ② `visualViewport.offsetTop` 必须一起读——漏掉它会在「布局视口没缩但浏览器平移了内容」的内核上留一条空白带。
    **为什么记进坑位**：两处「让开键盘」的实现分居 Kotlin 与 JS、各自看着都对，
    缺陷只在**同一个量被两侧各算一次**时出现；而症状（上抬量恰好多一个键盘）极易被误读成「留白算大了」而去调系数，
    实际是**通道重复计数**。同类形态（一个事实两条通道各自生效）值得当成一族来查。

186. **上游声明的运行期依赖没随 overlay 走：设备 boot 期 `ERR_MODULE_NOT_FOUND` 硬崩，而本地门禁结构性全绿**（2026-09-27，H-1）
    **现象**：设备 boot 期引擎硬崩，报 `ERR_MODULE_NOT_FOUND`，被依赖的模块是 `@modelcontextprotocol/client`；
    而本地全部门禁绿、打包正常 —— 缺陷只在**设备运行期**出现。
    **真因**：上游 `dsh-mcp-client` 的运行期依赖从 `@modelcontextprotocol/sdk` 换成了 `@modelcontextprotocol/client@2.0.0`（改名/拆包），
    而我们的 overlay 生成器 `scripts/gen-engine-overlay.mjs:66-90` 的 `collectPackages()` 只收 `@deepseek-ai/*`（`:90` 的 filter），
    **第三方运行期依赖根本不在它的收集面内**；`vendorTop` 在生成器里**没有任何写入点**（全文只在旧表保留逻辑里被读），
    靠人工补登 ⇒ 人工没跟上。**三条既有门禁结构性看不见**：`check-engine-overlay` 的正向闭包只对三份 `cordis.patch.yml` 的**行面**问责，
    而 `dsh-mcp-client` 正是「不在我们装配行面上」的那类宿主。
    **修法**：① `scripts/snapshot-config/engine-overlay.json` 的 `vendorTop` 补两条
    `"@modelcontextprotocol/client": "2.0.0"` / `"@modelcontextprotocol/core": "2.0.0"`（36 → 38）；
    实测该闭包 13 个包里 11 个已在快照内，只缺这两个 ⇒ 最小修法成立。
    ② 新增门禁 `scripts/check-mcp-client-deps.mjs`：判据 = `@deepseek-ai/dsh-mcp-client` 的**运行期依赖闭包**在快照内全部可解析
    （逐级读快照内 package.json，缺失即列出**引用者**）；已接进 `check-release-gates.mjs` 声明集（32 → 33）、本地链 `build-apk-013.ps1`、
    云端链 `build-apk.mjs`（两链门禁集差集实测为 0）与 `check-patch-mirror.mjs` 的 `MIRROR_TOP`。
    **为什么不动生成器**：`vendorTop` 是「构建期人工裁决」面（哪些第三方要随引擎顶层走，取决于 Node 解析面），把 npm 闭包全量自动化会引入
    几百条传递依赖的登记抖动；先补缺口 + 用门禁把「再漏」挡住。
    **复验证据**：正证（闭包完整的最小 tar）`CHECK-MCP-CLIENT-DEPS PASSED` exit=0；反证（同一 tar 删掉 `@modelcontextprotocol/client`）
    `FAILED：… 闭包在快照内不可解析 1 条: [@modelcontextprotocol/client]` exit=1；修复前现状快照同判红并逐条列出 `MISS … <- @deepseek-ai/dsh-mcp-client`。
    **同型提醒**：凡「上游改了依赖名/拆了包，而我们的清单/overlay 是人工维护的」，都要问一句「这条依赖有没有进收集面」；
    行面门禁看不见非行面宿主。

187. **「判据常态为 null」被写成否决条件 ⇒ 守卫恒触发 / 恒不触发**（2026-09-27，task-78）
    **现象**：为修 issue #274 ①（探活超时即破坏性自愈），第一版判据写成「日志里没有强证据 → HOLD」。
    跑既有回归时 `degradedHttpLadderEscalatesToRestartOnTheSixthTick` 判红：第 6 拍不再 RESTART，
    连带 `halfDeadEngineStillReachesUndoAfterTheBootWindowExpires` 的 `undoProbed` 恒为 0。
    **真因**：`WatchdogV2` 的 `logSignature` 只在日志尾部匹配到已知签名（`plugin tree failed to load` /
    `uncaught`）时才非空，**其常态就是 null**（生产亦然，不是测试注入口径）。把「缺少证据」当否决条件 ⇒
    这条守卫在**绝大多数正常路径**上都成立，等于把既有的、必需的阶梯语义整条掐死。
    **修法**：判据只认**正向证据**（指认「是慢、不是死」：本次探活 `error=timeout`；或端口非本进程持有），
    且证据是**放行**的理由而不是**前置条件**（`strongEvidenceForDestructiveRecovery` 命中时**解除**「慢」的否决）；
    对「慢」这类单次观测无法与真卡死区分的形态必须有**有界宽限**：`DEGRADED_SLOW_GRACE_TICKS`（3 倍阶梯 ≈ 90s），
    宽限用尽仍无改善即视为真卡死放行 —— 否则会制造「引擎卡死且永不重试」的死局。
    **复验证据**：既有 4 条回归全绿；新增 5 条断言（慢→HOLD / 端口他进程→HOLD / **宽限用尽→放行** /
    `refused`≠慢→放行 / 子进程已死时第 6 拍 RESTART 仍成立）。
    **同型提醒**：任何「观测到 X 就否决」的守卫，先查 X 在**正常路径上的取值分布**；常态为 null/false 的 X
    会让守卫恒触发或恒不触发，与「定义在但没接线」同族。

188. **`treeStats` 把 root 自身计入 ⇒「空目录 = 0 条目」判据永不触发，整条防线作废**（2026-09-27，task-78）
    **现象**：为 issue #273 ① 写「回滚前体检备份，空备份一律拒绝」的 `verifyPreviousForRollback`，
    并在单测里造了一份空备份期望被拒 —— 实测**判红**（没被拒）。
    **真因**：`SnapshotFs.treeStats` 的文档写「不含 root 自身」，实现却从 root 开始 `walk` ⇒ root 被计 1 条；
    于是空目录报告 `entries=1` 而非 0，`if (stats.entries == 0L)` 恒不成立，
    **「拒绝半份备份」整条判据全部作废**。这是本仓反复出现的「判据存在但无判别力」形态。
    **修法**：`treeStats` 只遍历 `dir.listFiles()`（不含 root），并单独处理「root 本身是符号链接」。
    **复验证据（判别力反证）**：把 `verifyPreviousForRollback` 的返回值硬置 null ⇒
    `rollbackRefusesAnEmptyBackupInsteadOfWipingLive` **判红**；还原后复绿。
    **同型提醒**：写「= 0 / 为空」判据时**先证明它造得出来**；造不出来或造出来判据不响，就是边界条件写错了。

189. **测试里的静默 `return` 会伪装成 PASS —— 撤掉修法照样绿（假绿）**（2026-09-27，task-78）
    **现象**：`backupKeepsSymbolicLinksAndRollbackRestoresThem` 需要建符号链接，本机（Windows，无
    `SeCreateSymbolicLinkPrivilege`）建不出来，第一版写成「建不出来就 `return`」⇒ 它显示 **PASS**。
    做判别力反证时（撤掉 A 的修法）**它照样绿**，正是这一点暴露了它：这个用例从来没验过任何东西。
    **真因**：JUnit 里「无法构造前置条件」只能报 **SKIP**，不能静默返回 —— 静默返回与「断言通过」在报告上无法区分。
    **修法**：改用 `org.junit.Assume.assumeTrue(...)`（无权限时如实进 SKIP 计数）。
    **更深一层**：环境受限的能力**不能只靠 e2e** —— 本仓既有范式是把「可能失败/不可观测的一步」做成**可注入原语**
    （`swap` 的 `move` / `delete` / `ownerProbe` / `spaceCheck`）。符号链接三动作（判链接 / 读目标 / 建链接）
    同样抽成可注入接缝后，本机即可拿到真判红：正例断言 `createLink` 被调用且目标名逐字相同；
    反例把它换成「一律当普通文件」判红；反例让 `createLink` 抛 IOException ⇒ 必须**向上冒错**而非静默跳过。
    **接缝要抽到「做判断的那一步」**：只抽下游动作、分支仍读 `attrs.isSymbolicLink`，注入的替身就**永远不会被问到**
    ⇒ 又变成「有接缝但无判别力」（本轮实测踩到并自查出）。
    **复验证据**：SKIP 如实计数（全量实跑 skip=2，含本条与另一条同型 e2e）；
    可注入判据的红/绿对照见 `SnapshotTransactionTest`（CP-A1b / CP-A1c 两条反证实测判红）。
    **同型提醒**：`return` / `if (envOk)` 这类「环境不满足就跳过」的写法，与本仓「判据无判别力」是同一件事。

190. **Kotlin 行首 `+` 是一元加号、不是续行 ⇒ 静态自审全绿但编译炸**（2026-09-27，task-78）
    **现象**：`SnapshotTransaction.kt` 里两处多行字符串拼接写成
    ```kotlin
    notes += name + "…" + relink.restored + "/" + relink.expected
      + " 条（备份缺链接，按 staged 工厂权威补回）"   // 行首 `+`
    ```
    编译报 `Unresolved reference 'unaryPlus' for operator '+'`（String 没有 `unaryPlus`）。
    **真因**：Kotlin 的续行规则是「**上一行以运算符结尾**」，不是「下一行以运算符开头」。行首 `+` 被解析成**一元加号**。
    只有**圆括号/方括号内部**的换行才无条件合法（`Log.w(...)` 那种调用实参里的行首 `+` 因此没事 —— 它在括号内）。
    **修法**：把 `+` 挪到上一行行尾，或用括号包住整个多行表达式（本次采用后者，保留可读缩进）。
    **为什么静态自审抓不到（本条的重点）**：同批改动跑过括号平衡（depth=0）、hash 核对、自写机械核对脚本 28 条全绿
    —— **没有一条能发现编译错误**。括号平衡只数括号（行首 `+` 不改变括号计数），机械核对只匹配写下的模式串。
    **静态 ≠ 编译 ≠ 运行**，三者是三个不同的证据等级。
    **复验证据**：修前编译 `Unresolved reference 'unaryPlus'`（实测）；修后用「行首 `+`/`-` 且处于圆括号/方括号深度 0」的扫描
    确认**全文件 0 处**（其余行首 `+` 全部合法地位于括号/实参内部，逐个看过上下文）。
    **同型提醒**：任何「我用脚本查过所以没问题」的结论，都必须先问「这个脚本能不能看见我要防的那类错误」。

191. **`stage/` 目录与 `snapshot.tar.xz` 不同步：门禁读了阶段树而非产物，得出与实际相反的结论**（2026-09-28，task-78）
    **现象**：`node scripts/check-boot-budget.mjs --pull <serial>` 真检里 C5 的正向对照判 SKIP，理由原文：
    `引擎树存在但未打过 P1 补丁（无 compose 探针面）：…/snapshot-013/x86_64/stage/root/…/dsh-client-modules/lib/index.js`
    同一时刻另两条事实与它矛盾：
      · `snapshot.tar.xz`（同目录，2026-09-28 01:30 重建）**tar 内该文件有 P1 marker**（47,466 B）；
      · **设备引擎树里 P1 marker 命中 4 处**（设备实际跑的就是含 P1 的树）。
    **真因**：该 stage 目录 mtime = **2026-09-08 18:21:32**，即**停留在两个月前的树**；
    而 C5 的输入面读的是 **stage 树** —— 既不是 tar、也不是设备树。重建快照只刷新了 tar，**没有回写 stage**。
    ⇒ 门禁拿到的是一个既不等于产物、也不等于运行时的第三方副本，于是结论与实际完全相反。
    **这是同一根因的第二次现身**：第一次表现为 `-Fast` 静默复用陈旧 stage 树 + boot-budget「有设备产物就真检」
    ⇒ 拿旧读数判红；这一次表现为 C5 正向对照读旧 stage 树 ⇒ 误判「无 P1」。
    **修法建议（未实施）**：① C5 的输入面改读 **tar 或设备树**（二者至少有一个是真相），不再读 stage；
    或 ② 构建链在重建快照后**同步刷新 stage**，并给 stage 树加一条「与 tar 同代」的自检（mtime/内容 hash 二选一）。
    在没有修法之前，读 stage 的正向对照**一律不可信**——它是「第三份副本」，谁都不会去核它。
    **复验证据（实测）**：
      · stage 树文件 mtime = 2026-09-08 18:21:32、P1 marker 命中 **0**；
      · 同目录 tar（01:30 重建）解出该文件 = 47,466 B、P1 marker 命中 **true**；
      · 设备 `run-as grep -c` 该文件 = **4**；
      · `grep -E 'SnapshotTransaction|SnapshotFs|UndoGate|WatchdogV2|EngineService' scripts/check-boot-budget.mjs` = **零命中**（该门禁不读壳侧 Kotlin，故三条红与 task-78 无关）。
    **同型提醒**：凡「门禁/工具读一个中间副本（stage / cache / 中间产物）而不读产物本体或运行时」，
    都要问一句「这个副本由谁负责刷新、有没有人核它」。**三份副本 = 没有真源。**

192. **自愈只挂在「快照刷新」那条链上 ⇒ 指纹已 fresh 的设备永远拿不到修复**（2026-09-28，task-78）
    **现象**：0.14.2-fx-2 的「旧单点写法归一」挂在 `FactoryProfilePatch.merge()` 入口，
    单测全绿、包里也确有该代码（dex 搜到 `normalizeLegacyAgentDefaultModel`），
    但**两台真机**装上含它的包后，冷启动**两次** `live patch` 的 md5 **一个字节都没变**，
    旧形态（`- id: agent-default-model / disabled: true` + 换 id 的 `-mobile` 块）原样保留。
    **真因**：本仓对 profile patch 有**两条**修复通道，各自有独立的门：
      · `merge()`（归一挂的这条）：只在**快照刷新**时跑（`mergePatchYamlById`），门是 `if (snapshotFresh()) return true` ⇒ 现场**已 fresh，早退**；
      · `repairProfilePatch()`：每次 `startEngine` 前的启动前置，门是 per-VERSION_NAME 标记 ⇒ 现场标记已存在，早退。`
    本仓**早已**为同类缺陷写过这条教训（`EngineManager.kt:1443-1444`，apk #214）：
    原文：「这类设备不一定再触发快照刷新（指纹未变则 merge 不跑），所以自愈必须在引擎读 profile 之前做一次，不能只依赖 refreshSnapshot。」
    新写归一代码时**只挂了 merge**，等于重蹈这个坑。
    **修法**：① 归一**同时**挂到 `repairProfilePatch` 的启动前置通道；
    ② 用**独立**幂等标记 `.profile-patch-normalize-<version>`，**不复用**退役行那个标记 ——
    复用会让「已装过同版本」的设备永远补不上这次新修复（现标记语义是「本版本已修退役行」）。
    **复验证据**：修前实测两台 cold start x2 后 md5 均不变（`a7014fab…` / `904788b5…`）；
    设备 fp == APK `assets/snapshot.sha256`（`b2c7244d…`）⇒ merge 早退成立；
    `.profile-patch-repair-<version>` 标记在场 ⇒ repair 早退成立。
    **同型提醒**：凡新增自愈/迁移代码，先问「**它依赖的那条链在这台设备上会不会跑**」。
    判据是「设备的触发条件是否已满足」，不是「代码在不在包里」——本条的假绿形态正是「包里有、跑不到」。

193. **cordis 重启 fiber 的顺序是「先跑新实例、后释放旧 effect」⇒ 单槽注册表上的 effect 每次重启即永久死亡**（2026-09-28，竖屏模拟器 5556 实锤）
    **现象**：在设置里换一次默认模型（或任何改写 `agent-default-model` 条目 config 的动作）之后：
      · `内置插件` 面板从 `196 个 0 失败` 变成 `196 个 1 个失败`，点名 `api-session-controller`；
      · 此后任何控制面动作（新建会话 / 切模型 / 会话控制流）恒得
        `typert gateway: session/create|session/control: active Service "sessionController" is unavailable`；
      · **engine.log 零痕迹**：`dsh web` 的启动审计 warn 出口是空函数（上游 `dsh-bundle-web-app/lib/index.js` 里
        `auditStartupEntries(connectionCtx.root, "dsh web", () => {})`），fiber 失败只在面板上体现，日志里一个字都没有。
    **真因**：两层叠加。
      ① 触发链：config-editor 改写 `agent-default-model` 条目 config ⇒ 该 fiber 重启 ⇒ 依赖 `agentDefaultModel` 的
         session-controller 跟着重启（cordis 的服务实现变更会刷新依赖方）。
      ② 死亡机制：`Fiber._reload()` 的顺序是 `await this._execute(runner)`（跑新实例 body）→ `_updateState()` → `_unload()`（释放旧 effect）。
         于是新 `SessionController` 构造里的 `ctx.effect(() => ctx.fileUploads.registerAgentResolver(...))` 执行时
         **旧注册还在槽里**；上游 `registerAgentResolver` 对已占用槽直接
         `throw new Error("file-upload: Agent resolver is already registered")` ⇒ 新 fiber 判 FAILED，随后旧 fiber 释放
         ⇒ 服务永久缺席（**不是 pending**，所以启动审计不拦、也不自动重试）。
    **定位手段（可复用；本次即由此拿到原始栈）**：插件失败默认无声时，把 cordis 的失败点接出来——
      `cordis/lib/index.js` 的 `_reload()` catch 里，在 `this.ctx.logger.error(reason)` 前插一行 `process.stderr.write(...)`，重启即见栈。
    **修法**：`file-upload-restart-R1`（`scripts/patches/registry.json`，scope=engine）——`registerAgentResolver` 去掉
      already-registered 守卫、改为**同槽覆盖**；disposer 保留身份判据（`if (this.agentResolver === resolve)`），
      旧 fiber 的 disposer 因此不会清掉新注册；仍只有一个槽。不选「改 session-controller 侧」的理由：单槽语义下
      替换与上游意图等价，且全文只有它一个调用方，不依赖 cordis 内部顺序。
    **复验证据（模拟器 5556，同一份运行树）**：补丁前 = 切一次模型即 `1 个失败` + 恒报 service unavailable；
      补丁后 = 冷启动 → 连切 3 次模型 → 面板 `0 失败`、控制台 0 条报错、切完模型真能改。
    **同型提醒**：凡「在插件构造函数里占住某个单槽注册表 / 全局登记处，且靠 effect 释放」的写法，在 cordis 里都经不起
      一次 fiber 重启。**判据**：问「这个注册被重复执行会怎样」——会 throw 的，重启即死。
194. **来源审计构建在 pnpm 安装后备份整个 vendor 包目录，会沿工作区符号链接递归（2026-09-27，远程 run 36261389579）**：
    **现象**：`build-apk-source` 第 9 步在 `prepare-harness-vendor-overrides.py:172` 的 `shutil.copytree(target, backup, symlinks=False)` 抛出异常；日志在 `raise Error(errors)` 后约 5 小时没有新输出，最终碰到 GitHub Actions 6 小时上限而取消，APK 步骤均未执行。此前的 Corepack 下载重试已生效，不能把本轮 6 小时归因于下载；下载完成与 Python 脚本开始之间缺少时间戳，前段耗时不能拆分。
    **真因**：冻结安装先于旧版 Cordis 源码替换，pnpm 已在 `vendor/*/node_modules` 建立工作区链接。锁文件存在 `group → cordis → loader → cordis` 的回环；`symlinks=False` 会跟随链接复制其目标，整个包目录备份因此进入循环依赖图。仅改为 `symlinks=True` 也不够：旧实现随后 `rmtree(target)` 会删掉构建仍需的 `node_modules`。
    **修法**：包根目录保持原位，只把非 `node_modules` 条目移到临时备份，再复制固定提交的源码条目；任一包失败时倒序清理新源码并移回原条目。拒绝固定源码归档顶层携带 `node_modules`。PR 与来源构建入口先跑包含循环链接和跨包回滚的单测。
    **复验证据**：本地非链接用例与回滚用例通过；新远程 run 36288879471 的 Linux 用例通过，五个旧版包在约 1 秒内替换完成，越过原 6 小时卡点。完整来源构建随后遇到锁文件声明漂移（坑 195）。

195. **固定旧版 vendor 清单替换后，构建入口会用冻结锁文件复检声明（2026-09-27，远程 run 36288879471）**：
    **现象**：旧版 Cordis 包已成功替换，但 `pnpm run build` 立即报 `ERR_PNPM_OUTDATED_LOCKFILE`，例如 `vendor/include` 的 `@deepseek-ai/cordis` 与 loader 从锁文件 `workspace:~` 变为旧清单 `workspace:^`；构建在此正常判红。
    **真因**：上游固定 Harness 提交的锁文件与其当代 vendor 清单一致，旧版源码替换也带入了旧版 `package.json`；运行 build 前的 pnpm 依赖状态检查要求 importer 的 specifier 与现有清单相同。另 `pnpm-workspace.yaml` 对 `cosmokit`、`schemastery` 强制 `link:vendor/*`，有效 importer 声明是相对 `link:../*`，不能机械写成旧清单原文 `workspace:^`（远程 run 36289257326 二次判红实锤）。
    **修法**：`reconcile-harness-vendor-lock.mjs` 只对来源报告列出的五个 importer 按工作区覆盖后的有效声明改写 specifier、移除旧清单已无的依赖条目；任何旧清单新增而锁文件没有的依赖直接拒绝，不向 registry 重新解析。原锁文件、改动清单、调整前后哈希进入来源 artifact 与策略报告。旧版源码及打包清单保持固定提交原样。
    **复验证据**：纯函数单测覆盖声明更新、`link:` 覆盖、已锁解析保留、缺失解析拒绝；完整来源构建须由后续远程 run 验证。

196. **当前 Harness 全仓类型检查不能与旧版 Cordis loader 源码混跑（2026-09-27，远程 run 36289546067）**：
    **现象**：旧版源码替换及有效锁文件对齐都完成后，`pnpm run build` 进入 TypeScript 阶段，`speech-to-text`、`llm-deepseek` 等当前包引用的 `loader/volatile-update` 事件在旧版 loader 的 `Events` 中不存在；当前测试还引用旧版 loader 没有的 `src/config/diff.ts`，全仓 `tsc -b tsconfig.host.json` 必红。
    **真因**：来源链把 0.1.7-rc.2 的其余源码与 overlay 固定的较早 Cordis 源码放进同一次全仓类型检查。两者发布时序不同，旧版包的 API 无法满足当前源码的静态检查；这不是缺失依赖或 TypeScript 缓存问题。
    **修法**：先按固定 0.1.7-rc.2 提交完成全仓与 Web UI 构建，再替换五个旧版 Cordis 包、对齐它们的锁文件 importer，单独用各包 tsconfig 和 tsdown filter 编译旧版包。打包时五个旧版 manifest 与源码仍等于固定旧提交，当前其余包来自固定 Harness 提交，不改上游源码。
    **复验证据**：远程 run 36289546067 证明锁文件复检已通过、进入全仓 TypeScript 并在上述不兼容处失败；run 36291011371 的 Harness 全仓与旧版包构建通过。

197. **插件镜像的 package-lock 根声明过期，会让来源构建在昂贵前段完成后才失败（2026-09-27，远程 run 36289938732）**：
    **现象**：Harness 源码构建与 Termux bootstrap 验证均通过后，`Build project plugins and marketplace from source` 在 `dsh-android-linux-env` 的 `npm ci` 报清单与锁文件不同；同类漂移还存在于 browser 与 file-open。
    **真因**：三个插件的 `package.json` 已钉 Harness 0.1.7-rc.2 和 Cordis 4.0.4，镜像里的 `package-lock.json` 根声明仍是 0.1.1-rc.2 / Cordis 4.0.1；旧锁文件未随清单同步。此处与工作区 pnpm 锁文件调整是两套独立依赖图。
    **修法**：按各插件现有清单重算其 npm 锁文件；在 PR 与来源构建的早期步骤运行 `check-package-lock-roots.mjs`，逐个对照所有带锁文件的插件/组件根声明，及早拒绝旧镜像。
    **复验证据**：九份锁文件根声明核对通过，九个目录的 `npm ci --dry-run --ignore-scripts --no-audit --no-fund` 通过，三个修复插件的实际 `npm ci` 与 `npm run build` 通过；远程 run 36291011371 的插件构建步骤通过。

198. **来源部署闭包中的 Linux GNU 原生文件必须逐包审计（2026-09-27，远程 run 36291011371）**：
    **现象**：Harness 与插件构建通过后，`node-pty` Android ARM64 绑定已成功交叉编译，但原生模块审计发现 trycua、ubjs、sherpa-onnx 和 node-addon-require-builtin 的 Linux ARM64/x64 `.node` 文件，报 `unreviewed native module families` 而中止。
    **真因**：`pnpm deploy` 从固定 Harness 的当前依赖图带入跨平台 Linux GNU 包；审计器只认识先前登记的 Sharp、Koffi 等包族，且把 node-addon-require-builtin 限在旧版 0.1.4，实际部署解析到 0.1.6。这些文件名和包名指向 Linux，不是 Android 绑定，不能把审计报错当作 node-pty 编译失败。
    **修法**：按实际锁定版本、包路径、文件名和架构对应关系增加四个包族的严格匹配；将外平台 payload 与原因记入审计报告，未知版本、架构错配和未知原生包继续拒绝。入口增加正反用例。
    **复验证据**：远程日志确认 node-pty Android ARM64 绑定已产出并给出 SHA-256；本地包族正反用例通过，远程 run 36291780773 的交叉编译及原生模块审计步骤通过。

199. **快照行为测试调用已删除的 boot 导出，会把上游接口更新误报成功能失败（2026-09-27，远程 run 36291780773）**：
    **现象**：Termux 基座组装完成后，快照构建器执行 `boot-pending.test.mjs`，五个用例全因 `assertEntriesActivated is not a function` 失败；这些断言均未真正进入待测启动逻辑。
    **真因**：固定 Harness 0.1.7-rc.2 的 `dsh-app-boot` 已改为导出 `auditStartupEntries`，按全局必需 entry id 判定致命错误，可选条目的 pending/failed 只告警。仓库测试仍调用旧导出，并沿用「任何 FAILED 都致命」的旧口径；旧版测试在裸 clone 上因找不到目标而跳过，未及时暴露漂移。
    **修法**：保持快照构建器的镜像脚本不动，改它调用的测试文件：直接注入 Loader 条目调用当前导出，用必需 id `webserver`、可选第三方、pending/failed 和混合状态验证当前契约；目标存在时先断言导出函数存在。
    **复验证据**：使用仓库固定的 0.1.7-rc.2 app-boot 产物夹具及已安装依赖，本地五个真实行为用例全绿；完整来源构建须由下一次远程 run 验证。

200. **来源审计链的检查器停在上一代引擎事实：预设载体断言在 pin 抬到 0.1.7-rc.2 后必然判红（2026-09-27，远程 run 36293117340）**：
    **现象**：快照成功产出（492.2 MB，sha256=e36b77b8…），pnpm 物化、运行时依赖链接、原生模块审计三个后续检查全过，紧接着 `check-dsh-source-snapshot.mjs` 抛 `source snapshot has no built-in dsh-agent-presets entries`，签名与 APK 步骤未执行。
    **真因**：该检查器是权威门禁 `check-engine-overlay.mjs` 的等价实现，而权威源在 0.14.2 追版时已把预设载体从 `@deepseek-ai/dsh-agent-presets/presets/` 重锚为 `agent-preset/skills/` + `web-app/presets/`（0.1.7 把该包拆成 agent-preset + agent-preset-registry）；等价实现没跟上。旧断言此前能通过，是因为上一版 pin 是 0.1.5-rc.1（那一代确有 `agent-presets/presets`，实测 4 项），本链把 pin 抬到 0.1.7-rc.2 后旧载体已不存在——**同一条链在换代后判红，指向的是门禁自身过期，不是产物缺失**。
    **修法**：载体清单抽成 `scripts/source-build/preset-carriers.mjs`（与权威源同口径：目录在场且递归**文件**数 ≥ 1；只断「包在场」是冗余，overlay 已覆盖包版本），检查器改为调用它并把逐载体计数记入报告；新增 `preset-carriers.test.mjs` 双向漂移守卫——它读权威源文本里的 CARRIERS 数组，比对两侧载体路径集合，权威源重锚即判红。测试接进 PR 与来源构建两处入口的早期步骤。
    **复验证据**：本地 6 例全绿；判别力反证两轮（把权威源载体路径改名 / 删掉 CARRIERS 结构）守卫均判红，还原后复绿；pin 侧实测：`packages/preset/agent-preset/skills` 15 个文件、`packages/bundle/web-app/presets` 4 个 `.patch.yml`，两者都在各自 package.json 的 `files` 里，故产物面应非空。完整来源构建须由下一次远程 run 验证。

201. **来源链摘除第一方 overlay 钉，与「按这份清单判定」的 check-contract §7 相撞（2026-09-27，远程 run 36294910834）**：
    **现象**：快照、预设载体检查与签名证书都通过后，APK 步骤的第一批门禁里 `check-contract.mjs` 第 7 节判红 `engine-overlay.json 里没有 @deepseek-ai/dsh-app-boot 钉 —— 运行时版本无从确定`，其余门禁与打包均未执行。
    **真因**：来源链要让快照构建器**不可**按登记表回拉上游发布版 tarball 覆盖已注入的源码产物（`build-snapshot-013.mjs` 的 `overlayExtract` 是整目录替换），故构建期把 `@deepseek-ai/*` 全部摘出 `engine-overlay.json`；而 §7 的运行时版本、以及「profile patch 里 `@deepseek-ai/*` 的 insert 行是否与运行时同版」都按这份清单判——后者还决定哪些挂载行会被上游 boot 期**静默禁用**。这条链此前没暴露，是因为该门禁在**拿不到 semver 时 SKIP**，而旧链的产物树恰好提供不了；本次源码产物树能提供（`dsh-shell-termux/node_modules/semver`），门禁随即真判。教训：门禁的 SKIP 分支会掩盖「判据输入本身已经不存在」这类问题，SKIP 期间被放过的东西不构成「验过」。
    **修法**：新增 `scripts/source-build/restore-overlay-pins.mjs`，在 APK 步骤按 `source-build-policy.json` 记下的摘除清单把钉并回 `engine-overlay.json`（同名不同版判红、清单缺席判红、幂等），还原事实写进 policy provenance；workflow 既有退出 trap 仍把原 overlay 覆盖回去。**不能改为在快照构建期保留**——那正是上面要防的回拉路径。
    **复验证据**：本地端到端复现——按来源链摘掉 315 个钉后 `check-contract.mjs` 复现出与 CI 逐字相同的判红；跑还原脚本后第 7 节转绿（14 条 insert 全过、0 条会被禁用，含两条按 overlay 判同版的引擎包 insert 行），工作树随后还原干净。

202. **来源链现场生成一次性签名证书，等于重新引入 e65818a 修掉的缺陷（2026-09-27，签名专项核查）**：
    **现象**：来源审计构建的 APK 签名证书与仓库内置 `keystore/debug.keystore` 不同（实测 `64:FA:4B:7E…` vs `1D:DE:9D:98…`），且两次来源构建的证书互不相同（上一版 0.1.5-rc.1 的产物是 `4642e0dc…`）。后果：产物既不能 `install -r` 覆盖已有安装（必须先卸载，卸载清数据又触发快照全量重解压），两个版本的来源包之间也互相覆盖不了。
    **真因**：workflow 的签名步骤先 `rm -f keystore/debug.keystore` 再用 keytool 现场生成一张 `CN=DSH Source Build,OU=Ephemeral` 的证书，`repoDebug` signingConfig 于是签的是这张一次性证书。而项目规范恰恰相反且是有来历的——commit `e65818a`（2026-08-20，在 upstream/main 上）：「ci: 内置 debug.keystore 固定签名（否则每次构建新密钥，用户无法覆盖安装升级）」；`gotchas` 坑 10 / `DEPENDENCIES.md` / `design.md` 三处都写着「debug.keystore 固定，否则覆盖安装失败」；（历史）当时的独立快照 workflow `build-snapshot.yml` 就是把仓库 keystore 拷进 `ANDROID_USER_HOME` 以保证 CI 与历史发布同签名；该 workflow 已于 0.14.5 删除（快照构建入口收敛为 `build-apk.yml` / `release.yml`），但这条规范本身不变。**用一次性证书区分「审计产物 ≠ 发布」这个目的，已由 `-source` 版本后缀与独立 artifact 名达成，用换签名来达成的代价是产物直接不可用。**
    **修法**：删除该步骤的 `rm` + `keytool -genkeypair`，直接使用入库的 keystore；新增产出侧断言——构建后用 apksigner 读 APK 的 `Signer #1 certificate SHA-256 digest`，必须等于固定指纹 `1dde9d980f62b715f29c20b421063f1d3d796085adf7de7e9907dd16d845bcbd`，否则拒出包并把该指纹写入 provenance。**判据放在产出侧而不是输入侧**：只有产出能证伪「keystore 文件在、构建却用了别的密钥」，同时也挡回「再现场生成一次性证书」那种改法。
    **顺带排除的陷阱**：`keytool -list -v` 的输出**不可作为机器判据**——它随 JVM 语言变化（本机 JDK 24 直接输出德语），且在这份 keystore 上会抛 `IllegalFormatConversionException: d != java.lang.String`（`printX509Cert`/`withWeakConstraint`）。故输入侧只查文件在场，指纹一律从 apksigner 读（输出稳定、不本地化）。
    **复验证据**：正证——用入库 keystore 签出的 APK 经 apksigner 读到的指纹 `1dde9d98…45bcbd` 与断言常量逐字相等；反证——本次 run 36296811274 的产物（一次性证书 `64fa4b7e…`）与旧版产物（`4642e0dc…`）代入同一断言均判红。

203. **签名判据锚定 apksigner 的行标签：新版把它从 `Signer #1` 改成 `V3.0 Signer:`，解析取空后静默判死（2026-09-27，远程 run 36303902361）**：
    **现象**：run 36303902361 在 gradle `BUILD SUCCESSFUL`、APK 已产出之后，于 APK 步骤**静默退出 1**——日志里 `APK=` 之后一行输出都没有，分不清是清单为空、还是工具没解析到。前一轮（36300505103）同样症状。
    **真因**：签名断言用行首锚定的 `sed -n 's/^Signer #1 certificate SHA-256 digest: //p'` 取指纹，而 runner 上的 build-tools `37.0.0` 把签名者标签改成了**按签名方案版本编号**的形式：
    ```
    V3.0 Signer: certificate DN: C=US, O=Android, CN=Android Debug
    V3.0 Signer: certificate SHA-256 digest: 1dde9d98…
    ```
    标签不再是 `#1`，锚定式 sed 恒不命中 ⇒ 取到空串；空串又被 `test -n` / 字符串比较静默吃掉，于是「判据没生效」表现为「命令莫名退出 1」。探针实测定性（run 36311334613 的 PROBE A/B/C）：`--print-certs` 本身就打印 `V3.0 Signer:`，与是否加 `--verbose` 无关——**问题在标签措辞，不在输出流向**。
    **修法**：判据不再依赖任何行的前缀与措辞——抓 stdout+stderr、加 `--verbose`、去掉冒号并转小写后，只要求**期望指纹出现在输出里**；不出现就把 apksigner 原始输出整段打进日志再判红。另加构建前**自证**：用同一把 keystore 签一个探针包再读回来，验证「这条判据本身可用」，使工具/keystore 的问题在 2 分钟内暴露，而不是等 30 分钟打包跑完才在末尾判红（那两轮各烧掉约一小时，且产物被丢弃）。
    **复验证据**：探针 run 36311334613 打出 `V3.0 Signer: certificate SHA-256 digest: 1dde9d98…`（PROBE A/B/C 三种取法）；修后 run 36307651694 全链通过，日志 `签名检查 out/v0.14.2/…apk -> 1dde9d980f62b715f29c20b421063f1d3d796085adf7de7e9907dd16d845bcbd`；本地用**另一个版本**的 apksigner 独立复核同一 APK，证书 DN `C=US, O=Android, CN=Android Debug`、指纹同为 `1dde9d98…`。

204. **上游退役补丁后，来源链的期望补丁集与适配器锚点没跟上（2026-09-27，远程 run 36311846352）**：
    **现象**：合并上游 0.1.7-rc.2-fx-1（#269）后重跑来源构建，第 14 步 `Apply project patches to the source-built marketplace` 抛 `shared patch runner changed; review the source-build marketplace adapter before updating it`，构建在约 10 分钟处终止。
    **真因**：#269 让 `market-A`、`market-C` 两个市场补丁退役（上游 0.1.7 自己修好了 A 的 waterfall 崩溃；C 的置灰对象被上游 `installCheck` 过滤掉，客户端拿不到不可安装的行），共享执行器 `scripts/patches/apply-patches.mjs` 里 A 的锚点整段消失。来源链适配器 `apply-source-marketplace-patches.mjs` 仍按旧锚点做「源码构建产物专用改写」，锚点断言失败即判红——**这是守卫按设计工作**：它要求人工复核适配器，而不是静默生成一份错的执行器。同一处 workflow 的期望集 `expectedPatches` 也还写着 A、C（适配器过了下一步照样判红）。
    **修法**：按守卫要求复核后——适配器删掉已成死代码的 A 改写，只保留「把生成副本的 HERE 指回 `scripts/patches`」那一处（锚点整体失配不需要适配器兜底：共享执行器对「check 为假且 apply 零改动」本就判红并拒报 ALL OK）；workflow 期望集去掉 A/C，并**加反向断言**「退役补丁不得悄悄回到注册表」，重启退役补丁必须人工复核来源链。
    **为什么记进坑位**：来源链与主链共用同一份补丁执行器，**上游每退役一个补丁都可能同时打断两条链**——主链会自动跟随注册表，来源链却带着自己的期望集与锚点改写，属于「同一事实两处登记」的典型漂移面。
    **复验证据**：本地以 `vendor` 跑适配器（check 档）→ `apply-patches: ALL OK（13/13，changed=0）`、vendor 树零改动；期望集/退役集断言按注册表实跑通过；完整来源构建须由下一次远程 run 验证。

205. **镜像追到上游发布字节后，来源链还在重建旧源码树：市场补丁锚点必然失配（2026-09-27，远程 run 36312684359）**：
    **现象**：修掉期望集之后重跑，第 14 步改为 `[fail] market-D-server: D 插入锚点未命中——apply 函数与 export 绑定都不在场`，构建再次在约 10 分钟处终止。本地以镜像跑 check 档却全绿——**本地验的是镜像，CI 验的是源码重建产物**，两者不是同一个输入。
    **真因**：`vendor/dshmarketplace-plugin/PATCHES.md` 写得很清楚：镜像来自 **npm 发布的 `dshmarketplace-plugin-0.1.7.tgz`**（用户报障「市场从 UI 里消失」，本轮把上游字节整体追到 0.1.7），全部 market-* 补丁也随之按**发布字节**重定锚。而来源链仍钉着组件源码树 `8354d9a0…`（0.1.5），并且还会对该目录跑一次 `npm ci && npm run build` —— 用不同工具链重建出的 minified 字节与发布字节不同，补丁的 check/apply 锚点在它上面全部落空。此前没暴露，是因为适配器里有一段「源码构建专用改写」把 A 的闭合形态差异兜住了；0.1.7 退役 A 时那段改写一并消失，兜底随之失效。
    **修法**：来源链改用**固定 npm 发布产物**作为该组件的输入——`curl` 拉 0.1.7.tgz、`sha256sum --check` 对照钉在 workflow 里的哈希、解包进 `vendor/dshmarketplace-plugin`；**把它从插件源码构建循环里移除**（发布产物自带打包好的 `lib/`，重建只会换掉字节）；provenance 从「上游 commit/tree + 源码文件哈希」改为「发布 tarball URL + 哈希 + 包版本」。这条输入与 Koffi/Sharp/Canvas/Termux 同类：**可信二进制输入，显式披露并钉哈希**，不声称本地源码编译。
    **复验证据**：本地端到端复刻该流程（拉 tarball → `sha256sum --check` OK → 解包 → 按 CI 同一命令打补丁）后，`lib/index.js` 与 `lib/client.js` 与仓库镜像**逐字节一致**（LF 归一后同哈希）；这同时证明了「发布产物 + 注册表补丁 = 镜像」这条等式成立。完整来源构建须由下一次远程 run 验证。

206. **pnpm 布局下引擎补丁只打顶层副本，store 那份未打补丁 ⇒ 引擎 boot 硬崩（2026-09-27，真机 HUAWEI SGT-AL10 实测）**：
    **现象**：来源审计 APK 装机后引擎起不来，`engine.log` 首行 `dsh: host preparation failed: No usable native binding found for node-addon-require-builtin-android-arm64 (auto)`，三种候选（optional 包 / `build/nodeabi/node-v137-android-arm64` / `build/napi/napi-v9-android-arm64`）全落空，`info.txt` 记 `engine_exit: exit=1`。
    **真因**：`node-addon-require-builtin` 上游**不发布 Android 产物**，项目对策是引擎树补丁 `narb-android-N1`（把 `createEntryApi()` 包进 try/catch，回落 `require(moduleId)`，靠壳侧 `--expose-internals` 生效）。但来源链的引擎树是 **pnpm 布局**：同一包在顶层物化目录与 `node_modules/.pnpm/**` store 各有一份**物理文件**，而补丁只按登记表的顶层 target 写入 ⇒ store 副本保持原始字节；运行时按依赖查找解析到的正是 **store 那份**（设备栈路径即 `.pnpm/node-addon-require-builtin@0.1.6/...`）⇒ 加载未打补丁代码 ⇒ boot 硬崩。同批实测 **`pi-toolcall-G2`** 的 store 副本同样未打上——该补丁在设备上等于从未生效（静默功能缺失）。正常（LFS）链没有这个问题：它的引擎树是扁平 npm 布局，不存在 `.pnpm` 副本。
    **为什么 CI 全绿却发得出去**：快照检查器抽验 marker 时只看**顶层 target 那个文件**（恰好是打过补丁的那份），「同一目标的其它物理副本是否也带 marker」这条判据根本不存在。
    **修法**：新增 `scripts/source-build/reconcile-engine-patch-copies.mjs`——构建期把已打补丁那份的字节写全到「同包 + 同包内相对路径」的其余副本；目标找不到、或所有副本都缺 marker 一律判红。接进快照步骤（重打包之前），报告随 artifact 附出。同时给检查器加**副本面判据**「任何物理副本都不得缺 marker」，并在两个 workflow 的早期步骤跑新单测。
    **踩到的两个坑中坑**（都已固化成用例）：① 判据若用「路径结尾相同」匹配，`lib/bin.js` 这类短后缀会把**别的包**的同名文件误判成副本（实测把 `dsh-experimental-webworker-packer/lib/bin.js` 报成未打补丁）；引擎根包自身的文件必须**精确相等**。② 匹配器的「根」在两个调用点必须同一约定（引擎根 = `@deepseek-ai/dsh` 目录本身）——一度出现检查器传引擎根、收敛脚本传 stage root 的错位，导致精确匹配恒落空。
    **复验证据**：以真实快照的引擎树为靶——收敛前核对报 2 个目标各 1 份未打补丁副本（N1 的 872 B store 副本、G2 的 64152 B store 副本），跑收敛脚本后为 **0**，改写副本与已打补丁那份 sha256 逐字节一致；新单测 5 例全绿（含短后缀误报反证、幂等、全缺 marker 判红、目标缺失判红）。

207. **来源审计链的专有门禁不在任何清单里：新增第三条链时漏了「谁跑哪些门禁」这一步（2026-09-27）**：
    **现象**：来源链的 5 个专有门禁——`check-package-lock-roots` / `check-dsh-runtime-dependencies` / `check-android-native-runtime-packages` / `check-dsh-source-snapshot` / `check-dsh-source-snapshot-gate`——既不在 `check-release-gates.mjs` 的声明集合（32 项）、也不在 `build-apk.mjs` 的 `GATE_SCRIPTS`、也不在 `check-gate-skips.mjs` 的链枚举里；全仓只被自己那条 workflow 与 docs 引用。实跑 `node scripts/check-gate-skips.mjs` **仍然 PASSED**——盲区是隐形的。其中 `check-package-lock-roots.mjs` 最脆：单测只 import 纯函数 `checkPackageLockRoot`、不走 CLI 主块，两个 workflow 里的调用点删掉后脚本与单测都还在、三条链全绿，而门禁**从未真跑**。
    **真因**：新增一条构建链时，没把它的门禁登记进「谁跑哪些门禁」这条纪律。而 `check-gate-skips.mjs:78` 的 `CHAINS` **不能简单加第三条**：`executionSites`（:67-77）只认 `.mjs` 的 `gate('x.mjs')` 与 pwsh 的 `node … scripts\check-x.mjs` 两种形态，**没有 YAML 分支**；强行加入会让「声明集合每一项都被本链调用」这条断言对来源链必然判红（它只间接经 `build-apk.mjs` 跑）。同族的两处非递归扫描：`node --check`（`check-release-gates.mjs:251`）只列 `scripts/` 与 `scripts/lib` 两层，`scripts/source-build/` 等 5 个子目录共 **47 个 `.mjs` 从未被解析过**；SKIP 审计（`check-gate-skips.mjs:102`）的 `readdirSync` 同样非递归。
    **修法**：① `check-release-gates.mjs` 新增独立常量 `SOURCE_GATES` 与第三条链位置 `source-chain`（沿用 `ci-apk` 的 `needsApkTree` 模式；**刻意不进 `GATES`**——`ALL_GATES = GATES.map(...)`，进册会要求本地链与云端链也调用它们）；② 同文件 `node --check` 扫描面改为**递归**遍历 `scripts/` 全树；③ `check-gate-skips.mjs` 的 SKIP 审计同样改递归。
    **复验证据**：`PASS source-chain 门禁集 ⊇ 声明集合（5 项）`。判别力反证——把 workflow 里 5 个调用点全删 → 5 个全报；只删 1 个 → 精确报那一个。扫描面 75 → **122 个**、SKIP 审计 37 → **44 个**，两门禁仍 PASSED。
    **未闭合**：`CHAINS` 的反向断言（声明项必须有真实执行点）对第三条链仍无对应实现——本轮用 `source-chain` 位置覆盖了「声明了却没接线」这个主方向，其余待后续把 `executionSites` 扩到 YAML 形态。

208. **判据「空过」：空集恒真、静默 continue、地板值远低于现实（2026-09-27）**：
    **现象**：四处新判据在「输入为空」时恒真，即**因为什么都没找到而判绿**。
    ① `check-package-lock-roots.mjs` 的受检集合是**发现式**的（只收存在 `package-lock.json` 的目录），旧实现无空集守卫：删掉/改名任一锁文件它就静默退 0，打印「一致: N 个目录」。而 `build-apk-source.yml` 的插件循环按 `if [ -f package-lock.json ]` 决定 `npm ci` 还是 `npm install`——**锁一缺就从「严格按锁文件」降级成「重新解析版本区间」，产出不再可复现而全链绿**。（对照：同一 workflow 的 pnpm 侧用的是 `--frozen-lockfile`，锁不符即失败。）
    ② `check-dsh-source-snapshot.mjs` 对 engine 补丁 `if (!marker) continue`：删掉 `marker` 字段、或写成全角括号注释（`replace(/（.*$/, '')` 后为空），该补丁就**同时退出**本判据与 `reconcile-engine-patch-copies.mjs` 的副本收敛（同一过滤条件）——两条路径一起静默跳过，而原注释承诺的「新增补丁自动纳入，无需再手改本文件」随之落空。
    ③ `check-android-native-runtime-packages.mjs` 的 `unreviewed.length` 在清单为空时恒为 0；采集根只有 `node_modules/.pnpm` 一处，且 `filesUnder` 显式跳过符号链接，布局一变（物化后第一方载荷挪到顶层）就会收不到东西。
    ④ `check-dsh-runtime-dependencies.mjs` 的地板值 `packageCount < 200`——实测 316/317，**静默少掉一百多个包也照样判绿**；同一条链上 `materialize-dsh-pnpm-packages.mjs:21` 用的是 `>= 266`。
    **修法**：① 加具名目录断言（`dsh-client-ui-responsive` / `dsh-shell-termux` 不靠发现、是写死在 `packageDirectories` 里的）与空集判红；② 加 markerless 计数并在核验前判红——要么补 `marker`，要么在 registry 显式登记 `overlayCheck:false` 走豁免（豁免有留档，与「忘了写 marker」不是一回事）；③ 加 `nativeInventory.length === 0` 守卫；④ 地板抬到 **266**，与同链 `materialize` 同源。
    **复验证据**：加守卫前先实测确认现状不会误伤（9 个受检目录全有锁、13 个 engine 补丁 marker 全非空、两处原生清单均为 27 项、实际包数 317）。① 正例「一致: 9 个目录」退 0 不变；反证——空集时逐条指名并退 1。全部 6 个 `source-build` 单测保持 PASS。

209. **来源链在解压校验处写 `xz -T0`，违照明文的并行上限铁律而门禁看不见（2026-09-27）**：
    **现象**：`scripts/source-build/check-dsh-source-snapshot.mjs:74` 解压快照做校验时用 `spawn('xz', ['-d', '-T0', '-c', snapshot])`——`-T0` = 吃满全部逻辑核。
    **真因**：`check-build-parallel-cap.mjs` 的受约束清单 `CONSTRAINED` 只有 5 个既有脚本，**来源链一个都不在**；且它的第 1 节只抓 `-T0` 字面量，第 3 节的「写死数字」判据只覆盖 `build-snapshot-013.mjs` 与 `build-apk-013.ps1` 两个文件。于是这条明文铁律（「模拟器优先」，其立项理由正是『构建链原先在压缩/解压处用 `xz -T0`』）在来源链上完全不受约束。本地跑 `run-local-source-chain.mjs`（文档化入口）时会与 MuMu 抢满 16 逻辑核；CI runner 只 4 核，云端反而无害。
    **修法**：改为消费单一常量 `-T${XZ_THREADS}`（从 `scripts/lib/shell.mjs` 导入），并把该文件列入 `CONSTRAINED` 锁住回归。
    **复验证据**：`PASS scripts/source-build/check-dsh-source-snapshot.mjs 无吃满型线程参数（-T0）`；判别力反证——`-T0` 字面量判红、`-T${XZ_THREADS}` 通过；`PARALLEL-CAP SELF-TEST PASSED`。
    **未闭合**：来源链另有两处**有界**的写死线程数（`prepare-termux-bootstrap.py:168` 的 `-T4`、`build-apk-source.yml:673` 的 `-T8`）——不吃满核，但要完全符合「并行度来自单一常量」须改构建命令本身，本轮未动，已在 `CONSTRAINED` 处登记。

210. **来源链不是逐字节可复现：两个独立根因，且「哈希恒漂」会让完整性判据整个失效（2026-09-28，两次远程 run 实测）**：
    **现象**：`3ec3b68` 与 `45bf047` 两次构建——两者**只差 8 个判据文件、一个都不写快照内容**——产出的 APK sha256 却不同（`7aff2320…` vs `99f64ede…`，artifact 相差 459 B）。
    **逐层定位**（这层比"哈希不同"本身重要，因为定位方法要能复用）：229 个 APK 条目 **SHA-256 级比对 → 227 个完全相同**，只有快照本体与其 `.sha256` 随从文件不同；再把两个 `assets/snapshot.tar.xz` 解包、对 35053 个常规文件逐个 sha256 → **264 个不同**。按目录归类后发现 264 里有 **259 个是 `@deepseek-ai/*/package.json`**，且**只差对象键序**（`{"include":…,"loader":…}` 与 `{"loader":…,"include":…}`），内容逐字相同。再往上追：316 个引擎包中 **260 个的 tarball 哈希本身就不同，而 version 全部相同**。
    **两个根因**：
    **① `pnpm pack` 产出的 manifest 键序不稳定**（主因，260/316 个包）。打包点是 `export-dsh-engine.mjs:74`，而该处注释写的意图恰恰是「packed manifests stay exactly as their source commits」——**意图是确定性，结果不是**。键序不确定的具体来源（pnpm 自身还是 harness 构建阶段）未定位到，故修法取「不管根因、在产出侧钉死」。
    **② `dpkg/available` 直接写入整份活上游索引**（次因，1 个文件）。`build-snapshot-013.mjs:586` 把 `indexText`（3000+ 条）整份倒进快照，而 `status`/`status-old` 只写 `needed`（本链实际装的 79 个包）——同一个函数里唯独这一个文件例外。索引由 `prepare-termux-signed-repo.py:84` **活取**（`:87` 只做「与签名 Release 比对」，证明索引是真的，却没证明它是钉版时那一份）。实测两次运行相隔 90 分钟，索引 sha256 已从 `795749e0…` 变为 `2bf37bba…`，连签名的 Release 都换了（`0707fca9…` → `4ec8dc46…`）——上游掉了 `codon`、`ecl` 两个**与本链毫无关系**的包。
    **为什么这条比"哈希不同"严重**：本链的核心主张是可来源审计、可外部复核，而验证闭环是「重跑 → 得到同一哈希 → 于是相信产物来自那份源码」。哈希恒漂 ⇒ 闭环不成立；更隐蔽的是**它把信号也一起淹没**——「两次构建哈希不同」从此不再是信号，那么真正该被发现的问题（比如某次构建静默少了个包，见坑 207-208 同族）就失去了最廉价、最强的兜底判据。**恒亮的警报灯等于没有警报灯。**
    **修法（三段，各自独立可用）**：
    **① 语义归一化**——新增 `scripts/source-build/normalize-snapshot.mjs`：把**表示层**差异（JSON/YAML 映射键序、pnpm 的时间戳字段 `prunedAt` / `lastValidatedTimestamp`）从摘要里剔除，给出稳定的 `normalizedManifestSha256`。三条设计约束缺一不可：**规则封闭**（每条写清"为什么这个差异不可能影响行为"）、**可无依赖复算**（外部人拿产物+脚本即可重算，不引第三方包，故 YAML 自带受限块映射归一化器）、**响亮失败**（遇到不认识的形态一律 throw）。关键边界：`dpkg/available` 那类**真**差异（包数 3003 vs 3001）**刻意不归一化**——把它和键序归入同一句"反正不影响"，就是给静默失败开后门。接入 `check-dsh-source-snapshot.mjs`（并把解包从"只解引擎前缀+canvas"改为全量，与外部复核方看同一份输入）。
    **② `pnpm pack` 之后就地规范化 tarball**（`export-dsh-engine.mjs`，落在 `packed.push` 记录哈希**之前**）：解包 → `canonicalJson` 重排 → 重打包。放在这里而不是产物末端，是因为此处上游尚无任何哈希被记录、也没有签名，规范化后的字节**就是**构建产物本身，此后所有 provenance 描述的都是真正发货的东西；放到末端则要重做 tar/xz、重打 zip、**重新签名**，反而引入三个新的不确定性来源。重打包自身确定用**可移植**手段（不依赖 GNU 专有开关——本机是 bsdtar，用它就要等一小时 CI 才知道对不对）：显式递归排序的条目清单定顺序、`utimesSync` 钉 mtime、不指定属主、gzip 经管道不写名字与时间戳。
    **③ `dpkg/available` 改由 `needed` 生成**（`build-snapshot-013.mjs`）：解析索引时留「包名→原始块」映射，输出 `[...needed].sort()` 的块。按名排序是必须的——索引自身的块顺序不保证稳定，不排序等于把不确定性从"包集合"挪到"块顺序"；`status` 本来就是 `[...needed].sort()`，两者口径遂一致。
    **复验证据（A+B 之前）**：归一化器在两个真实快照上跑——**归一化后仍不同的条目数 = 1，且正是 `usr/var/lib/dpkg/available`**（即设计上刻意不归一化的那条），证明规则清单既够用（263 个表示差异确实都是表示层的）也没越界。11 个单测全绿，含**四条反证**：YAML 序列不得被排序（判红）、时间戳字段缺席不得放过（判红）、**真差异绝不能被归一化吞掉**（多一条依赖/改取值/多一个文件/非 JSON 内容变，四个变体都必须使摘要不同）、**tarball 里的真差异不得被重打包抹平**。
    **复验证据（A+B 之后，同提交 `a0d1534` 并行两次构建）**：逐文件差异从 **264 个降到 3 个**——259 个 `package.json` 键序差异全部消失（B 生效），`dpkg/available` 不再是差异（A 生效）。剩余 3 个是 **pnpm 自己在 deploy 阶段生成的状态文件**（`node_modules/.modules.yaml` 的 `prunedAt`、`node_modules/.pnpm-workspace-state-v1.json` 的 `lastValidatedTimestamp`、引擎根的 `pnpm-workspace.yaml` 键序）——它们不在 B 的射程内（B 规范化的是 `pnpm pack` 产出的 tarball，而这 3 个在其后生成），但**全部已被归一化规则覆盖**。两个 run 各自记录的归一化摘要**逐字相同**（`ca8c7b69ea471824…`），我从两个 APK 各取出快照独立跑归一化器也得到同一值（`6899f4ed3f8ff3ae…`，两次相同）⇒ **语义可复现成立**。未继续追「原始 sha256 相同」：剩下那 3 个是 pnpm 的内部状态文件，运行时 pnpm 可能读它们，改写状态文件的风险大于它买到的收益。
    **⚠️ 同批踩到的坑中坑（坑 183 同型复发，已修）**：归一化最初放在**检查器**里，而检查器看到的是 `.deploy-tmp/.../snapshot.tar.xz`——**注入前**的那份；APK 装的却是 `build-apk.mjs` 经 `inject-all.py` 生成的 `snap-final2.tar.xz`（**注入后**）。两者条目数都不同（CI 记 42443，从 APK 实测 42839，差 396）。后果是**公布的摘要描述的不是发货产物**，外部复核方（只有 APK）根本复算不出来——而「可被外部独立复核」正是这条链的核心主张。`build-apk.mjs:304-320` 那一串既有门禁**全都跑在 `snapIn`（注入后）上**，只有新加的这一处跑在注入前。**修法**：从检查器移除，改由 workflow 新步骤「Snapshot semantic normalization digest」在 `build-apk.mjs` **之后**执行——直接 `unzip -p <APK> assets/snapshot.tar.xz`、解包、归一化，即**与复核方做完全同一件事**，产出 `snapshot-normalization.json` 随 artifact 附出。教训与坑 183 一致：**凡是「公布给外部的产出侧数字」，都必须取自最终产物本身，而不是取自它之前的中途文件。**
    **未闭合（B 的确定性与剩余风险）**：A+B 是否真能让两次构建的**原始** sha256 相同，须由「同一提交并行两次构建」实测；若仍不同，则还有第四类不确定性（例如 `pnpm pack` 之外的时间戳或 harness 构建阶段）。另：`preinstall.json` 的 `targets` 仍只有包名、不带版本，`.deb` 的版本与哈希同样来自活索引——上游抬版本时会静默换包，尚未钉。

211. **来源链 APK 比正常链大 3.1 倍：完整 pnpm deploy 按 Linux 宿主平台拉进了 1.2 GB 的 Linux 原生载荷（2026-09-28）**：
    **现象**：来源审计链产出的 APK **489 MB**，而正常链的正式发布包只有 **158 MB**——同样跑 `assembleDebug`、同一把 keystore、同一个引擎版本，体积差 3.1 倍。
    **逐层定位**（这个方法可复用）：把两边的 `assets/snapshot.tar.xz` 分别取出来、`tar -tvJ` 列清单、**按目录聚合体积**——比总数差分更能指向真凶：
    ```
                         他们        我们
    解压后总计        700.1 MB   2016.8 MB
    usr/lib/node_modules  189.0 MB  1629.4 MB   ← 差异全在这里
    usr/lib/perl5          53.0 MB    53.0 MB   ✓ 逐字节相同
    usr/bin/node           43.2 MB    43.2 MB   ✓
    libicudata.so.78.3     31.6 MB    31.6 MB   ✓
    usr/lib/ruby           29.5 MB    29.6 MB   ✓
    usr/share/vim          25.6 MB    25.4 MB   ✓
    ```
    条目数我们**更少**却**体积更大** ⇒ 差异必在少数巨型文件。再对 `node_modules` 单独聚合，前几名是：`@openai/codex` 的两个 Linux musl 二进制（246.7 + 212.3 MB，另有 `codex-code-mode-host` 66.2 + 60.4 MB）、`claude-agent-sdk-linux-{x64,arm64}`（205.7 + 205.2 MB）、`cua-driver-linux-*-gnu`、`sherpa-onnx-linux-*`、`sharp-libvips-linux-*`……
    **真因**：来源链做的是**完整 `pnpm deploy`**，而 CI 跑在 **Linux** 上 ⇒ pnpm 按**宿主平台**解析 `optionalDependencies`，把 `linux-x64` / `linux-arm64` 的原生载荷一并装进引擎树；**Android 是 bionic**，这些 glibc/musl 二进制在设备上永不加载。正常链没有这个问题：它从**设备基座**出发，基座上本就没有这些 Linux 载荷——所以「正常链有没有」是一条**已被设备验证过**的可靠判据（实测这批包在正常链快照里**一个都没有**）。
    **为什么之前没被发现**：`check-android-native-runtime-packages.mjs` 早就**看见**了它们，但定性是「跨平台部署的**外平台 payload**，不视为 Android 绑定」——**只记录不拦截**；而「快照内每个包都要有来源」这条反向面判据（`check-engine-overlay.mjs` 里有）**在来源链换门禁时没有对应实现**（见坑 200 的未闭合项），于是没有任何判据要求它们离开。**记账 ≠ 防线。**
    **修法**：`snapshot-config/slim.json` 新增 `platformDeadPackages`（21 条，逐条带平台与理由），`build-snapshot-013.mjs` 在 `engineStalePackages` 之后施加。删除面覆盖 pnpm 布局下实测在场的三处：`.pnpm/<enc>@<ver>*`（实体与大文件）、`.pnpm/node_modules/<pkg>`（提升副本）、顶层物化副本。守卫沿用 `engineStalePackages` 的形态：**命中的包若已在 overlay 登记表内即中止**（防把真依赖删掉）。
    **判据的两次修正（本节最该带走的东西）**：本条的判据先后错过两次，都记在这里以免重蹈。
    **第一版：按名字。**「包名里有 `linux` 就删」——错。`@openai/codex` 与 `@vscode/ripgrep-linux-*` 是 **`-musl` 目标的静态 ELF**（实测：无 `PT_INTERP`、`GLIBC_2.*` 与 `libc.so.6` 符号各 0 命中），**Android 内核就是 Linux，静态二进制能跑**；而 `claude`、`libcua_driver_sdk.so`、`libonnxruntime.so`、`libvips-cpp.so`、`koffi.node` 才是有 `INTERP=/lib/ld-linux-aarch64.so.1` / GLIBC 符号的 glibc 件，**确实死**。判据应为**实测 ELF 的 `PT_INTERP` + GLIBC 符号**，不是名字。
    **第二版：按「与作者发布保持一致」。** 也错——**他的发布里同时含退役件与个人插件**：`dsh-attachment-formats`（PDF/Office/OCR 过渡插件，**0.13.7 用户已拍板退役**，注释原话「包体仍在基座快照内，不再装载即等于退役」）连同其 80 个依赖（mammoth/exceljs/pdfjs-dist/tesseract.js/jszip…）躺在基座里；另有 `dsh-code-diff-viewer`、`dsh-find-plugin`（他从市场装的私人插件，见 profile 的 `.package-map.json`）。**「他有我无」不构成缺口，「他有」也不构成依据。**
    **第三版（最终）：判据是「不对称」的，两个方向不能互推。**
    - **删掉「他的发布里也没有」的 ⇒ 安全。** 他的发布是**设备验证过的运行配置**：「没有这些也能跑」是实测结论，比任何静态分析都直接。本条剔除的平台件正属于这一类。ELF 实测（第一版）回答的是「**能不能跑**」，回答不了「**该不该有**」——`@openai/codex` 确实能跑（静态），但删它仍然安全，因为**他的发布里同样没有它而应用照跑**。
    - **补上「他的发布里有」的 ⇒ 不成立。** 他的基座里混着**退役件**与**个人插件**（见第二版），「他有」不构成「我们该有」的依据。
    我此前正是用后一个方向的证据去否定前一个方向，才来回翻。**结论：按「他也没有」做减法是对的（本条全 21 条照删）；按「他有」做加法是错的（那 83 个包不补）。**
    另注：profile 的 `node_modules` 本就是**给后来安装的树外插件**准备的（上游 `profile.ts`：「the hoisted linker gives **out-of-tree plugins** a flat node_modules」；`pnpm-workspace.yaml` 里 `nodeLinker: hoisted`）——故「镜像里没带、用户后续自己装」是**设计内的路径**，不是能力缺失。
    **权威清单仍是最终依据**：某条该不该删，先看 `profile-web.cordis.patch.yml` / `engine-overlay.json` 的装配行与 `slim.json` 的退役记录；产物对比只是线索。本键**分设两处**：`libreoffice-kit-wasm`（145 MB）体积可观但是 **WASM、平台无关**，必须保留；平台件另立 `platformDeadPackages`、逐条写明平台与理由。
    **方法教训（本轮付了两次假警报的代价）**：拿两份产物做「他有我无」对比时，**基座的偶然内容会一直污染结论**——退役件、个人插件、安装残留都在里面。必须先查权威清单再下结论。三次对比里**只有一次是真命中**（`usr/lib/node_modules` 我们 1614 MB vs 他 189 MB）；另两次（`home/.dsh/profiles` 我们小 101 MB、83 个包「只在他们有」）**全是上面那两类**。
    **复验证据（静态）**：用真实快照清单模拟匹配——715 个 store 目录中命中 23 个，**21/21 个包全覆盖**（另两处删除面亦确认在场）。量化：将剔除 **1210.2 MB**（未压缩），快照 2017 MB → 约 807 MB（降 60%）。
    **复验证据（远程 run 36363497221 / 36363504676 实测）**：**精简完全生效**——`归档 snapshot.tar.xz (158.3 MB)`，即 **483.5 MB → 158.3 MB**，与正常链的 153 MB 同量级；快照步骤耗时 **9.8 分钟 → 约 2.3 分钟**。
    **⚠️ 同批被安全网拦下（这正是它该有的行为）**：两条 run 都在 `Build runtime snapshot` 判红 ——
    `@deepseek-ai/dsh-subagent-codex -> @openai/codex: no installed package.json in the deploy tree`。
    定位时**已经看到**这条依赖（「被依赖 1 处，来自 `@deepseek-ai/dsh-subagent-codex`」），但当时判断「它是 musl ELF、Android 上本来就 exec 不了，删与不删功能等价」——**功能判断对，声明仍在**，所以 `check-dsh-runtime-dependencies.mjs` 判红有理。注意它与此前那几个不同：`@openai/codex` 的**包名是中性的**（不像 `-linux-x64` 那样带平台后缀），只是**内容**是 Linux 二进制。
    **修法**：让检查器认识「刻意缺席」——读同一个 `slim.json` 的 `platformDeadPackages`，命中的缺依赖**不计 failure 而单独计数**（`deliberatelyAbsentCount` / `deliberatelyAbsent[]` 进报告）。三条理由：① 该二进制在设备上本来就 exec 不了，删与不删功能等价；② **正常链的设备验证快照里同样没有它**，而正常链跑得好好的；③ 清单与判据自洽——**谁把某条从 `platformDeadPackages` 删掉，这里立刻恢复判红**。「放过不等于静默」：刻意缺席单独计数列进报告，外部复核方看得到。
    **未闭合**：`@deepseek-ai/libreoffice-kit-wasm`（145 MB）**刻意保留**——它是 WASM，「正常链没有」不足以定它的死（正常链的基座是 0.12.5-fx-1 时代抓的，该包可能只是当时还不存在）。要动它必须先做一次真机文档转换验证。另：本批未做真机启动验证，`@openai/codex` 的缺席对 `dsh-subagent-codex` 子智能体的实际表现（报错形态是否可接受）须由设备确认。

212. **来源链漏了聚合门禁的前置：调 `build-apk.mjs` 却不跑 Kotlin 单测，必然死在那条门禁上（2026-09-28，run 36365082160）**：
    **现象**：平台死重剔除修好后，来源链**第一次走到 APK 步**（此前都在快照步骤就断了，正是这一点掩盖了本条），随即判红：
    ```
    CHECK-KOTLIN-TEST-COUNT FAILED：缺 Kotlin 单测结果 …/app/build/test-results/testDebugUnitTest
      先跑 ./gradlew :app:testDebugUnitTest；无 gradle 的环境用 --allow-missing 显式 SKIP。
    ```
    **真因**：`build-apk.mjs` 是各链共用的编排器，会执行聚合门禁集，其中 `check-kotlin-test-count.mjs` **按设计**在没有 gradle 结果时判红（拒绝「一个用例都没跑」冒充通过）。上游 0.14.2-fx-2 的 G.0 ⑤ 修掉了这条结构性脱节——**去掉了 `--allow-missing`**，改为「**调用方必须先产出结果**」。本地链与发布链（`release.yml:193`）都已在 APK 步之前跑 `./gradlew :app:testDebugUnitTest`，**唯独来源链漏了这一步**。
    **为什么此前从未暴露**：来源链的失败点一直停在更早的步骤（凭据、锁文件、市场补丁锚点、平台死重…），**从没走到 APK 步**——**一个晚出现的门禁会被早出现的失败长期遮住**。而这与坑 200 同源：**新链必须逐条满足它所调用的共用编排器的全部前置，而这件事没有任何判据在守**（`check-release-gates` 只断言「声明集合被调用」，不断言「调用的前置已满足」）。
    **修法**：`build-apk-source.yml` 在 APK 步之前补「单元测试门禁前置（`:app:testDebugUnitTest` 全量）」步，与 `release.yml` 同做法；结果目录 `app/build/test-results/testDebugUnitTest` 由后续门禁就地读取并比对基线。
    **复验证据**：同一次 run 里它前面的门禁（`check-snapshot-builder-output`、`check-build-parallel-cap`）均 PASS，说明链路其余部分健康；本步补上后须由下一次远程 run 验证能否走完 APK 步。

213. **归一化摘要要求在**大小写敏感**的文件系统上复算——macOS 上会得到另一个值（2026-09-28）**：
    **现象**：来源链记的归一化摘要（`61687a40…`）与我拿同一个 APK 在 macOS 上复算的值（`0ba6a36c…`）不同，而**文件数（42783）、四条规则的命中数、跳过数（36）三项全部逐项相等**——计数全等、只有摘要不同，指向「某些条目的内容或路径串不同」。
    **排除过程**（留作方法）：① 先确认双方看的是同一份快照——APK 内 `assets/snapshot.sha256` 与我实算一致（`f8b70523…`）；② 换一个解包器（bsdtar → Python `tarfile`）得到**同一个**值，说明不是解包器差异；③ 查 tar 里有无**仅大小写不同**的路径——`tr A-Z a-z | sort | uniq -d` 命中 `usr/share/licenses/` vs `usr/share/LICENSES/`、`usr/lib/perl5/5.42.2/pod/` vs `Pod/`。
    **真因**：**macOS 的 APFS 默认大小写不敏感** ⇒ 上述两组目录在本地被**合并成一个** ⇒ 落在 `LICENSES/` 下的文件被 walk 成 `licenses/…` ⇒ manifest 里的**路径字符串**与 Linux 侧不同 ⇒ 摘要不同。**文件数不变**（合并的是目录、且无文件名冲突），这正是「三项计数全等却摘要不同」的来源。
    **结论与影响**：**链是对的，本地复算是错的**。公布的归一化摘要**确实可被外部复核**，但复算者必须在**大小写敏感的文件系统**上解包——Linux 天然满足；macOS 需挂在大小写敏感的卷上（或直接以容器/Linux 环境复算）。**同一个坑在本会话里咬了两次**（最早那次链侧 vs 我侧的摘要差异也是它）。
    **建议的复算姿势**：在 Linux（或 `--case-sensitive` 卷）上 `unzip -p <APK> assets/snapshot.tar.xz | tar -xJ`，再跑 `normalize-snapshot.mjs`；本仓的 workflow 步骤「Snapshot semantic normalization digest」即为该过程的可执行版本。
214. **两条链的 gradle 调用口径不同 ⇒ 「本地发布链」组装必失败，而开发链全绿**（2026-09-28，本机 + 5556 实测）
    **现象**：`pwsh scripts/build-release.ps1` 走到 APK 步抛 `APK build failed (arm64-v8a)`，而**日志里没有 gradle 报错**
    （该行 `2>$null | Out-Null` 把输出整个丢掉，只剩 exit code）。同一棵工作树、同一份快照，
    `pwsh scripts/build-apk-013.ps1 -Suffix ""` 两个 ABI 都 BUILD SUCCESSFUL。
    **真因**：两条链调用口径不同——
      · 开发链：项目 wrapper、**不带** `--offline`（`.\gradlew :app:assembleDebug --no-daemon -PversionNameSuffix=…`）；
      · 发布链：**系统 gradle**（`D:\tools\gradle-8.10.2`）+ `--offline --rerun-tasks`。
      系统 gradle 的依赖缓存里没有本工程的 AndroidX 产物，离线档下直接判死：
      `No cached version of androidx.webkit:webkit:1.12.1 available for offline mode`（22s 失败；core-ktx / dynamicanimation 等同因，共 7 条）。
    **定位手段（记下来）**：把 gradle 输出丢进 `$null` 的脚本，只能得到「失败」两个字。手动复跑同一条命令并保留输出才拿到真因：
      `cd dsh-mobile-apk; gradle assembleDebug --offline --no-daemon --rerun-tasks`。
    **修法**：`build-release.ps1` 与开发链同口径——`$Gradle` 缺省时改用 `.\gradlew.bat`，命令改为
      `:app:assembleDebug --no-daemon -PversionNameSuffix="$Version"`（去掉 `--offline` 与 `--rerun-tasks`）。
    **复验**：同机 `.\gradlew.bat :app:assembleDebug --no-daemon -PversionNameSuffix=""` → BUILD SUCCESSFUL in 37s；
      随后整条 `build-release.ps1` 组装通过（APK 双 ABI + 快照/插件/清单齐备）。
    **同型提醒**：凡「两条链各写一份调用」的地方，都要问「是不是同一条命令、同一份缓存口径」。
      **开发链绿 ≠ 发布链绿**——这里的差别只有一个 `--offline`。

215. **HTTP 状态不是引擎所有权证明（issue #295）**：本地 3080 上任意服务都可以返回 200、303、401 或 403；若壳侧只看状态码，会在 force/restart/update 路径把外部监听器当成自己的引擎，进而盲杀或反复 spawn。**真因**是健康探测与所有权证明混用。**修法**：`EngineProbe.check().running` 保留健康语义，但破坏性启动/停止/认证恢复必须只接受本壳托管子进程，或当前 generation 的 `engine.log` token 行；旋转日志、未知 generation、精确 origin 之外一律 fail closed。停止后及 spawn 前必须再次确认端口已释放；TOCTOU 抢占只记录一次 `PORT_FOREIGN`，不得用 `pkill -f bin.js` 兜底。

216. **启动轮询的 401 也不能绕过所有权门禁（issue #295）**：WebView 的 main-frame 401 之外，启动线程直接探测到的 401 同样可能来自外部监听器；若直接调用 `EngineAuth.handleUnauthorized`，会清理/刷新壳侧 cookie 并把非本引擎当成认证失败。**修法**：启动轮询复用精确本地 origin + owned-process/current-generation proof + main-frame policy helper，未证明归属时只记录拒绝，不触发认证恢复。

217. **自包含 release checkout 的 runtime asset 门禁不能靠目录猜测（2026-09-29，release run 36589913818）**：**现象**：release workflow 的 checkout 确实包含 `app/src/main/assets/patched/*.js`，快照双 ABI 也构建成功，但严格门禁报告 `/home/runner/work/dsh-mobile-apk/dsh-mobile-apk/dsh-mobile-apk/app/src/main/assets/patched` 不存在，双 ABI 均被拒，因而没有创建 draft Release。**真因**：`check-runtime-assets.mjs` 只用 `ROOT/dsh-mobile-apk` 是否存在来猜协调仓布局；自包含 checkout/本地来源链已通过 `DSH_APK_DIR` 明确传入 APK 根，却被忽略，布局探测把门禁指向 phantom nested path。**修法**：`DSH_APK_DIR` 存在时优先 `resolve()` 使用它，目录猜测只作兼容回退；不放宽 `--require`，不自动生成或绕过 `assets/patched`。**复验证据**：APK 仓 `node scripts/check-runtime-assets.mjs x86_64 --snapshot app/src/main/assets/snapshot.tar.xz --require` 通过（3 资产逐字节同源、2 行为回归）；协调仓 `check-patch-mirror.mjs` 通过。发布链修复后必须重新触发 workflow 并核验 draft Release 资产面。

218. **自包含 release checkout 的 APK 打包路径不能在版本解析后重新硬编码（2026-09-29，release run 36596312313）**：**现象**：修复 `DSH_APK_DIR` 后，`CHECK-RUNTIME-ASSETS PASSED（abi=arm64，核对组合 3，SKIP=0）`，但随后构建阶段把快照写到被覆盖的 nested `$apkDir`；指纹门禁仍在正确 APK 根检查，报告 `SNAPSHOT-FINGERPRINT CHECK FAILED：快照 tar 不在场（app/src/main/assets/snapshot.tar.xz）`，整链在 `build-apk-013.ps1:455` 拒绝。**真因**：脚本开头已按布局把 `$apkDir` 正确解析为协调仓的 `Root\dsh-mobile-apk` 或自包含仓的 `Root`，但版本读取和输出目录计算后又无条件赋值 `$apkDir = Join-Path $Root "dsh-mobile-apk"`；同一脚本同时支持两种布局，却在中段丢弃了前置自检测结果。**修法**：删除覆盖，保留前置解析结果；不改变协调仓布局行为。**复验证据**：`check-patch-mirror.mjs` 与 `check-build-chain-abort.mjs --self-test` 均通过；失败日志中 runtime asset 门禁已通过，下一次 release workflow 必须验证双 ABI 继续通过。

219. **跨平台发布链不能假设 PowerShell 的 `$env:TEMP` 存在（2026-09-29，release run 36599977147）**：**现象**：两处 self-contained APK 根目录修复后，arm64 与 x86_64 均完成 runtime asset 门禁、快照指纹门禁和 `assembleDebug`；导出注入后快照时，`check-snapshot-asset.ps1` 在 `build-apk-013.ps1:485` 报 `Cannot bind argument to parameter 'Path' because it is null`，双 ABI 资产未归集，因而没有创建 draft Release。**真因**：Linux GitHub Actions 的 PowerShell 运行环境未提供 `$env:TEMP`，`Join-Path $env:TEMP ...` 生成 null 临时路径；Windows 本地环境有 TEMP，因此问题此前未暴露。**修法**：用 `[IO.Path]::GetTempPath()` 获取平台运行时临时目录；不降低 APK 内嵌快照与发布快照的一致性门禁。**复验证据**：失败日志显示两 ABI 的 `SNAPSHOT-FINGERPRINT CHECK PASSED` 与 `BUILD SUCCESSFUL`，仅 snapshot asset checker 在临时路径绑定处失败；修复后必须重新触发 workflow 并核验双 ABI 资产、MANIFEST 和 draft Release。

220. **来源链的两处 `git clone` 没有「已存在则复用」守卫，本地复跑必撞（2026-09-29，本地链实测）**：
    **现象**：同一工作区第二次跑 `scripts/source-build/run-local-source-chain.mjs` 时，第 3 步直接报 `fatal: destination path '.deploy-tmp/deepseek-harness' already exists and is not an empty directory`，链在开头就停。
    **真因**：CI 每轮全新检出，`.deploy-tmp/` 恒为空，故 `git clone` 从不失败；而本地复跑时目录还在。**同一类不可重入**此前已修过两处（`bootstrap-extracted` 解包目录、NDK 的 `unzip` 无 `-o`），但 clone 这两处漏了——它们与那两处的区别只是「失败得早且直白」。
    **修法**：两处 clone 加 `if [ ! -d <dir>/.git ]; then ... fi`；保留显式 commit 的 `git fetch --depth=1`、`checkout --detach`、`rev-parse` 断言；detach 前先复位该专用源码树，避免上一轮改过的 tracked 输入提前阻断 checkout。CI 上是无操作。
    **为什么记进坑位**：有了本地链运行器（`run-local-source-chain.mjs`）之后，「链的幂等性」从 CI 的隐含前提变成**本地可观测的判据**；每加一处 `clone`/`unzip`/`tar -x` 到已有目录都要想一遍。判据不是「CI 绿」，而是「同一工作区连跑两次都绿」。

221. **两处大件下载没有「已存在则跳过」守卫：本地每轮白下 ~735 MB（2026-09-29，本地链实测）**：
    **现象**：本地链复跑时，NDK R30 Linux 归档（**704 MB**）与 Termux bootstrap（31 MB）即便已躺在 `.deploy-tmp/source-build/` 里，也每轮重新下载——两条 `curl --output` 无条件覆盖。
    **真因**：与坑 220 同源（CI 每轮全新工作区，下载步骤从未被要求幂等），属「本地跑同一条链」暴露的第二类隐含前提。
    **修法**：两处加「验哈希后跳过」守卫——NDK 先按钉死的 sha1 `--status` 校验，过则跳过下载；bootstrap 从 `prepare-termux-bootstrap.py` 的唯一 SHA-256 常量读取 cache-hit 判据，只有哈希命中才跳过，半包/坏缓存重新下载；该 Python 准备器仍在解包前无条件核验。**跳过不等于放行**：原有的哈希校验无论下载与否都照跑。
    **为什么用「验哈希」而不是「看文件在不在」**：这两个输入都钉了哈希，验过再跳过才既不重下也不放过坏文件；对没有独立校验的下载（如 17 KB 的市场产物）另说。
    **量化**：本地每轮省 ~735 MB；CI 侧无操作。Gradle 侧的一次性成本另计（发行版 + Maven 依赖，之后长期复用）。

222. **Harness 构建步不复位固定 checkout：中途被杀后复跑会在全仓类型检查处假红（2026-09-29，本地链实测）**：
    **现象**：本地链复跑时 Harness 构建步报 `packages/llm/llm-deepseek/src/host.ts(41,10): error TS2345: ... '"loader/volatile-update"' ...`（`llm-pi-ai` 同型），看着像上游源码不兼容。
    **真因**：该步的顺序是「先全仓 `tsc -b tsconfig.host.json` → 再替换五个旧版 Cordis 源码 → 再单独编译旧版包」（坑 187 定的口径）。上一轮若在**替换之后**被杀，工作区就停在替换态；这一轮的全仓检查于是拿**当前**源码去配**旧版** loader，`loader/volatile-update` 之类事件自然不在旧版 `Events` 里 ⇒ 假红。CI 每轮全新检出，所以从未暴露。
    **修法**：取源 detach 前与构建步首都复位专用 checkout（`git checkout -- .` + `git clean -fdq`，不带 `-x`，保留忽略依赖缓存）；构建步同时从本次 `GITHUB_SHA` 恢复权威 overlay 输入，避免上轮停在第一方 pin 已摘除的阶段而无法续跑。清理前验证 realpath 未脱离专用工作区。
    **为什么记进坑位**：与坑 220/221 同族——**「可被杀」是本地跑链的常态**（关机、换盘、手停），因此每个「先改后还原」的步骤都要自带复位；判据仍是「同一工作区连跑两次都绿」。此坑尤其阴：报错文本指向源码不兼容，容易误导人去查上游。

223. **`pnpm deploy` 目标目录非空，本地复跑必判红（2026-09-29，本地链实测）**：
    **现象**：Harness 构建步报 `ERR_PNPM_DEPLOY_DIR_NOT_EMPTY`，指向 `.deploy-tmp/engine-deploy`。
    **真因**：`pnpm deploy --prod <dir>` 要求目标目录为空或不存在；CI 每轮全新工作区故从不暴露，本地复跑时上一轮的部署树还在。
    **修法**：deploy 前验证非空 workspace 与 `.deploy-tmp` 的 realpath，再仅清理引号内的绝对 `engine-deploy` 目标（不清理源码、缓存或 provenance 兄弟目录）。语义上这里需要全新部署树，CI 侧为无操作。
    **同族**：坑 220（clone 无守卫）、221（大件重下）、222（构建步不复位）。四处都是同一个前提——**「工作区干净」是 CI 的隐含条件，不是链的语义**；本地跑链把这四条一次性暴露出来。判据统一为「同一工作区连跑两次都绿」。

224. **本地自组快照但漏 snapshot.sha256 ⇒ 升级装上了、运行时却永远不刷新（2026-09-30，9c2a0c45 实测）**：
    **现象**：换快照重打 APK（vc 43→44）覆盖安装并启动，引擎正常 boot、无任何报错，但
      files/.snapshot-fingerprint 停在旧值、live profile 里该更新的包原样不动——**刷新从未发生**。
    **真因**：EngineManager.bundledFingerprint() 读的是 assets/snapshot.sha256（发布链
      build-release.ps1 生成）；本地 assembleDebug 只校验 snapshot.tar.xz **在场**（缺失才报错），
      不校验 sha256 文件。文件缺席 ⇒ bundledFingerprint() 返回空串 ⇒ snapshotFresh() 走
      「legacy build：不强制重抽取」分支 ⇒ 永远判 fresh。**静默路径**：装机成功 + 引擎正常 = 无任何信号。
    **修法**（本地链）：放快照后必须同步写 app/src/main/assets/snapshot.sha256（内容＝快照
      tar.xz 的 sha256 十六进制小写、无文件名后缀）。写完重打，装机启动即见
      .snapshot-fingerprint 翻转 + 事务跑完（本机 arm64 全程 <3 分钟）。
    **复验**：补 sha256（182e7ec6…）重打 vc44 装机 → 指纹翻转、两份 profile 的
      dsh-client-ui-responsive/lib/client.js 均更新为新产物（316,708B、含 rootGrantState）。
    **上游可报**：assembleDebug 对「有 tar 无 sha256」应显式报错而不是当 legacy 放行——
      这是一条「升级了但升级内容永不生效」的静默失败路径（issue 候选）。

225. **写后回读的回包缺 `ok` ＋ 拒收码不进 CALL_REASON ⇒ 已成功的动作被渲染成「失败：原因未在本版登记」（2026-09-30，用户实测撤销同意）**：
    **现象**：设置页取消勾选「已阅读」提示「撤销同意失败：调用失败原因未在本版登记」——实际状态**已生效**（重查状态可见 consentValid=false、granted=false）。
    **真因**：①`RootGrant.setConsent` 回包只带 state 字段、**没有 `ok:true`**，而页面结算 `settleLinkCall` 只认 `answer?.ok === true`，缺字段一律走失败支；②`setGranted` 的拒收回包只有 `code/guidance`，人话翻译 `describeCallReason` 只读 `reason`，两个码（consent-required / not-root-channel）又不在 `user-copy.ts` 的 `CALL_REASON` 唯一真源里 ⇒ 落 `UNKNOWN_CALL_REASON` 兜底文案。
    **修法**：①`setConsent` 显式 `put("ok", true)`（SharedPreferences.apply 同步写，无失败支）；②`setGranted` 拒收分支同时带 `reason`（= code，code 留给 data-code/grep）；③两码登记进 CALL_REASON 表。回归钉三处：TSX「结算只认 ok===true」「拒收翻译不落兜底」+ Kotlin 源码契约（setConsent 体必须含 put("ok", true)、setGranted 体必须含 put("reason")）。
    **通则**：**凡页面用 settleLinkCall 结算的桥方法，成功回包必须显式带 ok:true；凡可能失败的 reason 码必须同步登记 CALL_REASON**——缺一样就是「静默成功 + 吓人报错」或「未登记兜底」，两者用户都读不出真相。

226. **JavaBridge 线程里创建 WebView/弹窗 ⇒ bridge 回包还能带回异常，但进程随后原生崩溃（闪退）（2026-09-30，用户实测「点免责声明闪退」）**：
    **现象**：设置页点《AI root 权限免责声明》，应用直接闪退（不是弹窗失败，是进程消失）。
    **真因**：`@JavascriptInterface` 方法在 **JavaBridge 线程**被调用；`LocalDocs.open` 在该线程直接 `WebView(activity)` + `AlertDialog.show()`。bridge 回包能带回 `IllegalStateException`（被函数内 catch 抓到、如实回 ok:false），**但 WebView 已在错误线程上被创建**，随后渲染启动 → 原生层崩溃、进程消失（CDP 复现：pid before 有值 → 调 openRootDisclaimer() 回 {"ok":false,"reason":"IllegalStateException"} → 3 秒后 pid 消失）。
    **修法**：整段 UI 组装 marshal 到主线程（`activity.runOnUiThread`），用**短闩（1.5s）**等真实结果——超时回 `ui-thread-timeout`、组装抛错回异常类名，**绝不谎报已打开**；catch 用 `Throwable`（Error 也要拦住，否则又是进程级闪退）；弹窗关闭即 `view.destroy()`（WebView 重量级，不销毁会泄漏）；静态文档 `javaScriptEnabled = false`。
    **判据（源码契约）**：`open()` 体内必须出现 `runOnUiThread`，且 `WebView(activity)` / `AlertDialog.Builder` 的构造**出现在它之后**（LocalDocsTest 钉死）。
    **通则**：**凡从 `@JavascriptInterface` 里碰 UI（WebView/对话框/View/Toast 的创建），先问「这段代码跑在哪个线程」**——`startActivity` 类调用是线程无关的，UI 对象的创建不是。同类桥方法（ExternalLinks 只做 startActivity）不受影响。

227. **root 通道写盘把文件属主变成 root:root ⇒ 应用自己读不回来（2026-09-30，主人点名「Root 属主这种 bug 也得找一找修一修」）**：
    **现象**：root 身份（Shizuku 以 root 启动的 UserService / su）写进应用数据目录的文件与 mkdirs 出的目录，属主是 `0:0`；应用侧对它的写入直接 `Permission denied`（0644 尚可读，可写面全死）⇒ watcher / 插件更新 / 引擎读写连带失败。
    **真因**：全仓**零 chown 处理**（grep 实证）——`ShizukuUserService.writeChunk` 以 uid 0 落盘、su 命令写盘同理，谁都没把属主修回来。
    **修法（两条路径都做）**：①**su 直连（主路，不依赖 Shizuku）**：`RootAccess.repairOwnership`（路径限应用数据目录内 + `find -not -user <uid> -exec chown <uid>:<uid> {} +` + restorecon）+ `execRoot` 原语 + `ShellOps` 在**通道级失败**时回退 su（命令自身 exit≠0 不重跑）；②**Shizuku 通道（AIDL v3）**：`configure(appUid, appDataDir)` 回填身份 + `writeChunk` 写后自愈（含 mkdirs 父目录）+ `repairOwnership` 有界遍历（`lchown` 不跟随符号链接、只归一到已配置的应用 uid、越界拒绝）。③启动期热点路径顶层抽查 + 页面「修复文件属主」按钮；**逐项失败必须计数暴露**（旧版只在成功时累加 ⇒ 全失败也报 ok:true 的静默形态）。
    **复验**：root 种文件/目录（属主 0:0）→ 应用侧写入 Permission denied → 跑修复 → `healed=4`、属主翻回 10241、应用侧写入 OK。
    **Kotlin 坑**：拼 shell 脚本时 `"$P"` 会被当 Kotlin 变量插值（编译期 Unresolved reference）——shell 变量必须写 `\$P`。

228. **UserService 跨应用重启存活 ⇒ 新加的 AIDL 方法「装上了却调不到」（2026-09-30 实测）**：
    **现象**：新版本 APK 装了、代码在、`repairOwnership` 却恒返回 unsupported（configure 静默失败），属主一个没修。
    **真因**：Shizuku 的 UserService 进程**由 Shizuku 管理器持有、跨应用重启存活**；`UserServiceArgs.version(...)` 取自 `BuildConfig.VERSION_CODE`，**versionCode 不变时 Shizuku 不会重建服务** ⇒ 跑的还是旧版 dex，v3 的 transaction 根本不存在。
    **修法**：①加 AIDL 面就**同时 bump versionCode**（让 Shizuku 自动重建）；②已有的出口是设置页「重置链接」（`unbindUserService(remove=true)` 强制移除后重建）；③代码侧一律 `runCatching` + 结构化 `*-unsupported` 回报，**不假装成功**。
    **复验**：vc 44→45 重装后 `configure` 生效、`repairOwnership` 返回真实计数。

229. **原 root 策略只认 su 授权/旧开关，且派发后异常回退会重复命令（0.14.3 源码修订）**：
    **真因**：应用获得 root 与授权 AI 使用 root 是两件事；原始 granted bit 在升级后仍可能为真，当前版本 consent 已失效。将所有 shizuku/root/shell 错误归为可回退又混淆派发前不可用与派发后结果不明。
    **修法**：最后执行点使用有效 RootGrant；新 consent 不复活旧开关；root Shizuku/su 为替代通道。ShellOps 仅精确派发前不可用白名单回退一次，不重跑 root-policy refusal、非零 exit、超时或 Binder 结果不明。v4 configure 加完整 UID/anchor 回读确认，绑定 version 同时编码 protocol，旧服务拒绝派发。
    **证据**：源码与 pure decision/dispatch-count 需求已补；当前维护者新 head 的构建与外部三层验收仍待收口，不沿用作者旧 head。

230. **path 型 chown 与事后 cap 不能界定维护副作用，顶层抽查漏深层启动污染（0.14.3 源码修订）**：
    **真因**：canonical/lstat 与后续路径变更之间存在替换窗口；find 先执行再数结果不能限制已发生变更；uid 归一不证明 SELinux 标签正确。
    **修法**：固定签名 APK helper 与共享 held-FD Android adapter；O_PATH/O_NOFOLLOW pin、访问前预算、深度/deadline、fstat/fchown/fstat 对照、hardlink/foreign/device/special-node 拒绝。protected_hardlinks 不明拒绝，root-origin 可被其它主体写入的 regular 拒绝。维护与本应用受控特权执行用读写栅栏，结果含失败/截断/未验证计数；明确不做 SELinux relabel，不能锁住外部特权 namespace。
    **证据**：fake walker/参数解析夹具已写但未运行；描述符策略与非原子 root 竞态限制见 ROOT-MAINTENANCE.md，待外部验证。

231. **维护放在事务恢复之后/主线程等待，既来不及自愈又可能冻结 UI（0.14.3 源码修订）**：
    **真因**：污染的 marker/stage 可能在 fresh 判定前的恢复期已被读取；同步修复回包把提交任务误报成完成。Service onStartCommand 不适合等待 root/Binder。
    **修法**：Activity/Service 的后台 startup worker 在事务恢复前进入共享 single flight，近同时启动复用5s内结算；caller 最多30s，未知结果仍保持 worker/fence，不重放。UI 请求立即返回，既有 root 状态轮询结算；仅完整计数/flags/remaining 合法才显示完成，部分/未知明确提示。
    **证据**：源码与异步 UI fixtures 已补、尚未执行；外部需验证 Binder 卡住、前后台/关闭、并发栅栏和三层实际体验。

232. **su/Binder本地超时或杀客户端不是特权后代结算，应用重启也不能清UNKNOWN（0.14.3源码修订）**：
    **真因**：root helper/远端RPC可能已写盘，destroyForcibly、pipe close、reader join只描述本地进程/管道；同boot进程重建丢内存标志会重新派发并与旧helper并行。裸读tryLock还可插队公平写者。
    **修法**：UID0真正派发前RootMaintenanceLease同步commit；Context栅栏锁前/锁内读lease，公平零毫秒timed读锁；helper只有完整JSON+确定exit0/2可finish，已确认部分信封仍ok=false。exit/drain/read/cleanup/Binder未知持续隔离新派发、维护、startup；同boot app restart/recreate不清，只有同boot-id/boot-count方案的真boot变化清。无手工清除。
    **证据**：当前源码与RPC wiring fixture在场，未执行；真实boot/late ack/commit失败与副作用反证见 [外部测试需求](<docs/0.14.3-TEST-REQUIREMENTS.md>)。不沿用旧head或声称已测安全。

233. **cleanup也能阻塞waiter；不完整capture不可当ready文件（0.14.3源码修订）**：
    **真因**：直接destroy/close可能永久等待，晚到drainer继续写让“已返回partial”变化；发布仍被writer占用的spool会把半文件交后续pull。
    **修法**：ProcIo每个kill/stream-close独立daemon、同一cleanup预算join，短内存锁仅copy immutable partial；ShizukuCaptureIo private .part只在writer/flush/close已终止且全flags完整后rename，失败spoolReady=false/路径空。transfer每chunk在RPC紧前重读实际UID/有效consent，offset仅acknowledged-bytes，unknown不重放。
    **证据**：ProcIoSettlementFixtureTest/ShizukuCaptureSettlementFixtureTest/ShizukuRpcLeaseWiringFixtureTest已写未跑；要补真实后代持管道与部分写入，不把daemon线程或本地kill当远端证明。

234. **陈旧startup finally/Service teardown会抢新flow与wake锁；后台renderer重载可循环（0.14.3源码修订）**：
    **真因**：running/generation分离、等待后不复核、全局wake句柄让旧caller取消新owner；后台冻结不是前台无响应，destroyed WebView不可能靠reload重生。
    **修法**：StartupFlowOwnership单份CAS token/generation；ServiceEpoch每次等待后复查并按owner获取/释放wake锁；销毁只中断caller不杀共享root worker，pending六次[2,4,8,16,30,30]秒后停步。ForegroundPageRecoveryPolicy后台合并、前台一次quiet retry/recreate，holder新Activity重绑，重复崩溃停native error、保留userClosed/userShutdown。
    **证据**：StartupLifecycleOwnershipTest与Foreground政策/接线fixtures在场未运行；需外验晚到副作用、关闭后不复活、后台真实任务不被中断。

235. **迁移后的settings缺席不等于缺用户配置；factory reseed与旧导出路径会抹provider（0.14.3，#304/#305）**：
    **真因**：官方import将legacy YAML改名.imported，活配置在web profile patch；旧升级把缺YAML补空factory seed，旧桥还导出这个假真源。缺/非法内嵌SHA旧legacy fallback又可能把错误包当fresh。
    **修法**：stage保留import marker并抑factory seed；SnapshotUserData选活patch、同格式原子导入/备份、导出共享key警告，只隔离已知旧blank模板。MainActivity接EngineManager，legacy ConfigTransfer不挂；SnapshotFingerprintPolicy严格64hex拒缺/坏metadata，无legacy/degraded旁路。
    **证据**：SnapshotMigrationPolicyTest/SnapshotFingerprintPolicyTest在场未跑；双ABI包与连续升级/rollback假配置外验待交接，不填造产物hash。

236. **浏览器无bridge不代表storage隔离；UI focus不是模型Session/tab（0.14.3源码修订）**：
    **真因**：cookie不按端口隔离，Default共享jar让换loopback端口也可携主cookie；currentWorkspace/activeTab异步漂移会把工具写到邻会话。raw npm pi overlay也会丢官方pnpm补丁，PTC只改host环境仍让child失败。
    **修法**：BrowserHostProfile在load/settings前验证per-session nonDefault并自有worker策略，不支持即拒不回Default；控制捕获Session/tab/modelTab与UI舞台分开，refs/identity/viewport/error均per-tab；官方MIT UI私有复用、真实tab-menu扩展。PTC A1 host/child双文件与pi streaming020六provider exact SHA/context及副本同步入runner；普通snapshot post-apply已统一runner --check复核全部companion/exact verifier，不再只搜主target marker。
    **证据**：源码/fixtures/patch登记在场，未构建/未执行；HTTP/loopback storage隔离、UA/UA-CH、模型跨会话、PTC授权不downgrade待外验。旧资产尺寸/hash不当新测量。

237. **闸门A拒启与闸门B自愈互锁：只有能spawn才会写engine.log，而拒启恰恰不spawn（0.14.3，#309）**：
    **真因**：`liveRuntimeComplete()`在spawn前拒启（且先于force/可用性判定⇒看门狗force也绕不过），而自愈判据`snapshotLinkFailure`读的是**当拍engine.log尾部**——不spawn就永不产生该文件⇒自愈条件恒为假。全仓`refreshSnapshot`调用点只有冷启动一处，拒启路径为零；UI「重试」只`clearRefreshLedger`不删指纹，指纹新鲜时是no-op。于是「live树缺一条条目」这种可自愈状态把用户永久挡在错误页（issue实测36次/47分钟零恢复）。
    **修法**：拒启时先**取证**（缺失项+确诊分级+每项size/mtime，写进boot-fail与诊断包）再**删指纹**，借既有的`if (!snapshotFresh()) refreshSnapshot(...)`冷启动分支走完整重抽取——不新增调用点。触发条件是**双闸门**：预算复用`runtimeTreeHealedThisRun`（每次运行一次，避免重抽取→再失败→再重抽取），且缺失项里至少有一条是「快照自身条目」（`START_RECOVERY_CONFIRMED_ENTRIES`）。
    **为什么`REQUIRED_LIBS`成员刻意不触发自动恢复**：issue原文明确告诫「不要贸然补全该表」——该表只列`usr/bin/node`的8条`DT_NEEDED`，**不含传递依赖**，因此它的命中可能是假阴性（真缺的可能是`libicudata.so.78`那类传递依赖）。自动放宽的代价是每次启动白付一次8-12分钟全量抽取并抹掉现场，比不修更坏；故低置信度条目只记录，用户可在错误页主按钮**显式**重做一次（放行分级、不放行预算）。
    **证据**：`Issue309StartRecoveryTest`13例本轮exit 0（含反证：只有低置信度条目时必须拒绝；注入两处变异后实测2 failed已还原）。真机/模拟器删件冷启动与「只删一个库符号链接」两条外验未做。不改闸门A判据本身，带病的树仍不被spawn。

238. **属主维护「结算过严」把启动挂成「等待属主维护」直到整机重启（2026-10-01 真机截图实锤）**：
    **现象**：已授权 Shizuku（服务端 root）的设备升级 0.14.3 后，每次启动都停在「正在等待属主维护完成…维护结果尚未结算」；重启设备只清一次，下次开机又复现。AI root 开关无关（应用维护不走 AI 门）。
    **真因**：三层叠加——①`ShizukuTransport.repairOwnership` 把 `lease.complete(definitive = verified)` 写死：拿到**完整信封**的部分修复/超预算回执（DSH files 树超 20s 预算很常见）也被判「结果不明」⇒ `markUnknown` 耐久租约；②UNKNOWN 租约无产品出口，仅整机重启（boot-id 变化）可清；③`RootAccess` 的 granted 缓存只升不降，su 已拉不起来时启动自愈仍按旧缓存判「有 root 路」反复撞隔离。
    **修法**：①信封完整（ok 布尔 + checked/healed/failures/unverifiedMutations 非负 + remaining∈{-1,0} + truncated/deadlineExceeded 布尔）⇒ 一律 `finish` 租约，部分修复如实回 `repair-incomplete`/ok=false（对齐 ROOT-MAINTENANCE.md §2 原有承诺）；②`su-exec-failed`（spawn 即失败、零副作用）按「未派发」finish 而非 markUnknown，并在 `execPrivileged` catch 里把 granted 缓存降级 denied；③`autoHealOwnershipDirect` 改用与入口**同源的三态判据**（不可用/探测不完备都不做维护，如实回 `no-root-path` / `root-channel-unknown`），**worker 内不再清算**；④**真机补的第五处（只放 worker 里不够）**：清算必须发生在 `RootOwnershipJobs.start()` **咨询租约之前**、且在**同一临界区内**（`clearWhenNoRootChannel(context, guard)`，guard＝在飞维护复核）——`start()` 的 `outstanding` 短路会绕过 worker 内的任何清算，启动照样挂死。
    **复验**：`OwnershipLeaseSettlementFixtureTest`（21 条源码契约：信封结算/未派发结算/缓存降级/worker 同源判据/入口清算前提/租约锁内 guard/入口临界区/唯一非 owner 出口/派发证据接线/切片边界反证等）＋ `RootChannelDecisionTest`（判据真值表 12 条）。**真机 A/B（小米 14 Pro，vc45 本地变体）**：注入「同 boot 残留租约」+ 撤 root 路（Shizuku 未运行、su 缓存 denied）后重启——修前 345s 无任何 boot-start、引擎 HTTP 000、租约原封不动；修后 **15s HTTP 401、租约被清空**；恢复 root 路（su granted）再启亦 15s 起、租约建完即结算。

239. **契约测试的成员边界取错 ⇒ 防线被删掉仍然绿（2026-10-02 review 指出）**：
    **现象**：新增的 `OwnershipLeaseSettlementFixtureTest` 用 `substringAfter(签名).substringBefore("\n  /**")` 切成员体，断言全绿；review 指出这个右边界是**下一个文档注释**而不是下一个成员声明 ⇒ 切片会跨进隔壁函数（实测 `body("RootAccess","fun execRoot(")` 长 3393，把 `execPrivileged` 的 `fail("su-exec-failed")` 也切了进来）⇒ 把 execRoot 自己新增的拒绝集项删掉，断言照样绿（命中的是隔壁函数里的同名片段）。
    **真因**：`/**` 不是成员边界——**没有文档注释的相邻成员会被整段吞进切片**，而「同名片段在别处也有」正是这类假绿的温床。
    **修法**：先用**扫描器**剔注释（字符串字面量整体保留、行尾 `//` 与块注释剔除），再取**下一个顶层成员声明**作右边界——边界正则覆盖前置注解与修饰符（`public/private/internal/override/suspend/inline/…`）以及 `fun|val|var|object|class|interface|enum class|companion object`（与 `RootGrantTest.kt:128` 同口径）；断言只钉代码，避免文档措辞与隔壁成员把契约测试洗绿。
    **复验**：收紧后同一断言在删除真防线时判红（本 PR 的 `suSpawnFailureIsNeverDispatchedAndSettlesLeaseInsteadOfQuarantine` 用例）。
    **通则**：凡「grep 源码片段」的契约测试，先自问**切片右边界是什么**——按字符数（`{0,900}`）、按文档注释、按空行都是错的；**只认结构**（成员声明 / 花括号配对 / 缩进）。本 PR 最终版已把边界正则扩到注解/修饰符(`suspend`/`inline`/…)与 `fun|val|var|object|class|interface|enum class`，并用**扫描器**剔注释（字符串字面量保留、行尾 `//` 与块注释剔除），另加 `memberBoundaryDoesNotCrossIntoTheNextMember` 反证用例。

240. **Shizuku 服务端 v13.6：`checkSelfPermission()` 恒 denied、`getUid()` 撤权后仍返回 0 ⇒ 用 API **分不清**「已授权」与「授权被撤」（2026-10-02 真机两轮实测）**：
    **现象**：同一台机（Shizuku 服务端在跑、uid 0）做对照——①本应用授权 granted：自检报 **false**（假阴性）；②`pm revoke` 撤权后：`getUid()` 仍返回 **0**（服务端不按该权限校验）。⇒ 依赖单一信号的判据必然在某一侧误判：以自检为准会在**已授权**时误判为「不可用」并清掉隔离租约；以 uid 为准则在**撤权**后仍判「可用」而保留租约（那个场景不会被消掉）。
    **修法（本机取舍；已被坑 241 取代，本节保留为当时的取舍记录）**：判据**保守优先**——uid 读得到就按 uid 判（服务端 root ⇒ AVAILABLE、保留租约）；只有「uid 读不到 + 自检明确未授权」才判 ABSENT；通道**确定消失**（未安装 / 服务端没跑 / 非 root / su 也撤）才清算。要真正区分需要一个**决定性**授权探测（真正尝试 bind/configure 并读回权限码），列为后续项。
    **复验**：`RootChannelDecisionTest` 真值表（含 `readableRootUidIsAvailableEvenWhenSelfCheckSaysDenied`）；真机两轮对照：授权 granted ⇒ 租约保留 ✓；撤权 ⇒ 租约同样保留（限制如实记录，不粉饰）。

241. **通道判据的权限面假阴性被当成「通道不存在」⇒ 误清隔离；且「通道不可用」不等于「旧特权任务已结束」（2026-10-02 review 复审第 1、2 点）**：
    **现象**：两件事一起出现——①本机（Shizuku 服务端 v13.6、服务端以 uid 0 在跑）上，真实存在的 root 通道被判成「不存在」，残留维护租约随之被**自动清掉**，隔离失效；②反向也被判错：租约明明已把特权工作派发出去，只要此刻通道看起来不可用，就被当成「那条工作已经结束」放行清除。
    **真因**：①旧判据把客户端权限面当成通道证据——`status.granted == false` 时**根本没尝试绑定**就直接返回「通道不存在」；而该机 `checkSelfPermission()` 有假阴性、`getUid()` 撤权后仍返回 0（坑 240 已实测），所以这条信号在两侧都会错，结论却是**肯定式**的 ABSENT ⇒ 不可逆处置做在了不可信信号上。②`RootMaintenanceLease` 的 `synchronized` 只覆盖**本进程**，它证明不了外部 su 子进程或 Shizuku UserService 已退出；「通道不可用」判的是**当下**，不能推出「已派发的那次工作已结束」。
    **修法**：①判据改为**真绑定实证**：唯一入口 `ShizukuTransport.probeRootChannel`（原始信号经可注入的 `RootProbeEnv`，生产实现 `SystemRootProbeEnv`）——su 已授权 ⇒ AVAILABLE；ping 明确 false ⇒ 服务端不在；ping 抛异常 ⇒ 不判断；其余**真去绑定 UserService**（`ensureBound(..., requestPermission = false, ignoreGranted = true)`，不弹框、绕过不可靠的客户端权限预检）。纯函数 `decideNoRootChannel` **只认三类证明**（绑上且非 root uid / 未装 Shizuku 且无 su 二进制 / 服务端明确不在或协议明确不支持）⇒ ABSENT；**权限面被拒（`BindOutcome.DENIED`）只算 UNKNOWN**，其余也一律 UNKNOWN 保留隔离。②租约新增**派发证据**：`markDispatched(context, transport)` 与 `dispatched(context)`——su 在 `RootAccess.execPrivileged` 派发前写 `"su"`，Shizuku 在 `RpcLease.beforeRpc` 拿到租约后写 `"shizuku"`（写不进即置结果不明）。自动清算走纯函数 `autoClearAllowed`，四条件缺一不可（通道 ABSENT **且** `dispatched=false` **且** `unknown=false`（租约结果可信）**且** 无在飞维护）——「没有派发证据」≠「证明没有派发」（`markDispatched` 落盘失败只置 `unknown`、`restore()` 恢复别的进程留下的租约也一律置 `unknown`，此时 `dispatched=false` 可能正意味着「证据没落盘」⇒ 一律不清）；同理 `markDispatched` 落盘失败时**两条派发路径都拒绝派发**（`root-lease-evidence-unavailable`）。锁内再复核对 `!RootMaintenanceLease.dispatched(app)` 与 `!RootMaintenanceLease.unknown(app)`；已派发**或状态不可信**的一律只能由用户在明示「终止无法证明」后走 `forceClearMaintenanceLease` 清除（锁外先给话术、**锁内**再复核 `!RootExecutionFence.maintenanceActive`，`guard` 无默认值，不带复核的调用编译期就不可能；清除后如实回 `terminationUnproven = dispatched || leaseUnknown` 并写审计）——**用户确认不等于终止证明**。③审计留痕 `files/lease-clear-probe.log`（有界 8 KiB）每次判定记 `state/serverUid/decisive/forced/dispatched/leaseUnknown/allowed/detail`，`detail` 是原始信号（`installed=… suBinary=… ping=… bind=NOT_ATTEMPTED|BOUND|DENIED|… uid=…`），让「压根没尝试绑定」一眼可见。
    **复验**：`RootChannelDecisionTest` 真值表（含权限面被拒/绑定未发生一律 UNKNOWN 的反证）与 `RootProbeEnv` 注入式离线用例；`OwnershipLeaseSettlementFixtureTest` 覆盖清算前提与派发证据接线。真机/模拟器上「已授权但自检报 denied」的机器不得再清租约、「已派发」租约不得被自动清算，两条外验待补。

242. **入口临界区里做「真绑定探测」会把状态查询挡住最长 15s（2026-10-03，issue #319；#314 复审 D 项；方案与用例来自 PR #322 @Ni-ShuWu）**：
    **现象**：存在残留租约时，`RootOwnershipJobs.start()` 的入口清算（`clearLeaseWhenNoRootChannel` → `probeRootChannel`，真绑定预算 `BIND_TOTAL_MS = 15_000`）会让同一把锁上的 `RootOwnershipJobs.state()`（被 `AndroidBridge.rootAccessState()` / `RootGrant.state()` 频繁轮询）**被挡最长约 15 秒** ⇒ 前台 root 状态查询假死（真机观测到的「t = 15s」）。
    **真因**：锁职能混用——`lock` 同时守「状态字段」与「入口清算（含 binder 往返）」✗ ⇒ 一次 binder 交互把读路径一起堵死。
    **修法（拆锁，且不削弱原子性）**：状态锁 `lock` 只守字段（`state()` 只取它）；新增 `entryLock` 串行化「清算探测 → 复核 → 置 `running`」；`running` 的置位/复位仍落在状态锁内（可见性不丢）；**清算的原子性仍由租约锁内的 `guard` 保证**（探测在哪个锁外执行不影响那一条）。
    **复验**：`OwnershipLeaseSettlementFixtureTest.rootStatusReadIsNotBlockedByTheEntryProbe`（逐块扫描：探测不得落在任何 `synchronized(lock)` 区间内，且 `state()` 不得出现 `entryLock`）＋既有入口临界区顺序用例；全量 Kotlin **999** 例通过。

243. **快照面板修复把布局树当成 DOM 树，测试又省略同一层包装节点（2026-10-03，issue #288）**：
    **现象**：华为 SGT-AL10 的会话顶部灰圆入口打开快照管理，0.14.2/0.14.3 均被会话代码块盖住；0.14.3 已包含抬升补丁仍不生效。
    **真因**：公开 0.14.3 ARM64 APK 的 renderer 给每个 `renderSlot` 常驻包 `div[data-slot]`、`display:contents`。该样式只消除布局盒，**不消除 DOM 节点**；旧 observer 却要求 header 的直接父节点是 `div[data-phase]`，配套 CSS 又用 `div[data-phase] > header`，两处均不匹配。单测手写 header 直接插根节点，省略真实包装层，故同一个错误假设能全绿通过。面板还直接挂在 header actions 内；旧内核的 `container-type:inline-size` 隐含 layout containment，标题行成为 fixed 包含块和堆叠上下文，单纯抬 z-index 仍会留下只有标题行高度的遮罩。
    **修法**：`SnapshotPanelsObserver` 严格认领 `conversation.header` / `conversation.session.header` / `conversation.session.header.actions` 三层插槽，抬升真实 header；仅给承载该面板的直接 titleRow 租赁解除包含的 class（`container-type:normal; contain:none`）。两个 class 按元素共享租约，关闭、移除、重分类和模块重载均释放本实例所有权；不搬 React 节点，不改正文 query container。测试 fixture 使用完整 renderer 包装链，并覆盖重分类、titleRow 替换、diff 与租约恢复。
    **复验证据**：公开 APK 解包确认补丁确实入包；修前真实 wrapper + 旧包含约束模拟下，窄/宽两方向 9/9 控件被盖，正常坐标点击计数 0，直接 DOM `.click()` 却计数 1。修后隔离浏览器六组（现代/旧包含约束模拟/无 container-type × 窄/宽）均验证面板和 diff 可点击、四角遮罩属于面板、完整视口尺寸、缩短视口模拟键盘及关闭后恢复；UI 全量 457 例（其中 snapshot 26 例）、typecheck/build 通过。判别力反证：同一探针在公开 0.14.3 的**原样**入包 bundle 上判红（旧包只有 header 抬升，既无 `dsh-mobile-snapshot-title-row-uncontained`，也没有带 `data-slot` 的代码级选择器），说明「补丁在包里」不能只看 `dsh-mobile-snapshot-header-raised` 这个名字。临时证据在 `.deploy-tmp/issue-288-investigation/`。本轮用户明确选择交付 APK 与离线证据，**没有设备三层验收结论**；旧包含约束模拟不冒充华为内核实测。

244. **模板字面量里的「未知转义」会吞掉反斜杠 ⇒ 页面侧 failedIds 恒空（2026-10-05 真机实锤，已修）**：
    **现象**：客户端插件装配失败后，真机 boot-diag 里的契约行恒为 `failedIds=- / failedCount=0`——页面明明渲染了失败条目 `@dsh-android/dsh-client-bad-probe`，壳侧却点不出任何 id，外科拔除因此永远走不到（只剩整份回滚或如实拒绝）。
    **真因**：`BOOT_WATCHDOG_SCRIPT` 是**模板字面量**；模板体内的单反斜杠 `\s` 属于 JS 的**未知转义**，求值时反斜杠被**丢掉**，页面实收的是 `/s+/g` 与 `/^[@A-Za-z0-9][@A-Za-z0-9._/-]*$/` 这类退化正则。于是 id 归一化变成「把 s 折叠成空格」，判定形状变成「不许出现字母 s」——`@dsh-android/dsh-client-bad-probe` 被改写成 `@dh-android/dh-client-bad-probe`，`ID_SHAPE` 全不匹配，候选集空 ⇒ `failedIds=-`。**这一族还有前科**：同一模板里单反斜杠 `\n` 曾在模块求值时变成真换行，把字符串字面量劈成两行、注入脚本整块 SyntaxError（`dsh-host-web-compat/lib/index.js:113-116` 已记）。
    **更关键的一层（为什么单测全绿而真机红）**：原有 `watchdogBody()` 用手写的解码表把源码文本「解一层转义」，而手写表对**未知转义**的处理是**保留**反斜杠，JS 模板求值却是**丢掉**——即测试复现的字节比页面实际收到的更宽容，测的根本不是页面拿到的那份脚本。任何靠手写表复现模板求值的测试都有同一个盲区。
    **修法**：① 源码内一律写双反斜杠（`\\s` 等），让求值后页面拿到 `\s`；② 测试改用 `new Function(模板串片段 + '; return BOOT_WATCHDOG_SCRIPT')` 让**引擎自己的语义**求值取页面真实字节（`dsh-host-web-compat/scripts/boot-watchdog.test.mjs:25-37`），不再维护手写解码表。
    **复验证据**：真机 boot-diag 行 `failedIds=@dsh-android/dsh-client-bad-probe / failedCount=1`（修前为 `-` / `0`）；页面侧回归用例 `dsh-host-web-compat/scripts/boot-watchdog.test.mjs:845-863`（从 DOM 读出真实 id，取到空数组即转义退化）；负向对照：把任一处改回单反斜杠 ⇒ 3 条测试判红。设备侧三层判据见 `scripts/verify-client-plugin-fail-recovery.mjs` 判据 1、5。

245. **publishReady 旧判据把「失败页」当「已就绪」⇒ stall 诊断永不触发 + 重试预算被每拍清零（2026-10-05 设备实测，已修）**：
    **现象**：客户端插件失败后页面停在上游 "Failed to load plugins"，而壳侧同时看到两条互相矛盾的证据——① 块L 的 shell-stall 诊断（页面 40s 未就绪）**从不出现**；② 页面的 `[dsh-boot-ready]` 早在约 500ms 就发了。设备实测（`boot-diag.log`）：`page-ready` 的 `waitedMs` 仅 **1122~1371ms**，而真首帧远晚于此。
    **真因**：上游 `BootPage` **构造即在 `#root` 下挂 `[data-dsh-boot]`**，而旧的 `rendered()` 只判「`#root` 有子节点」（`dsh-host-web-compat/lib/index.js:146-155`）⇒ 启动页/失败页都满足。于是 `publishReady()` 在启动页在场时就发了就绪行。两个连带后果：① 壳侧 L-1 把该 epoch 标成「已就绪」并**停止** stall 计时 ⇒ 40s 浮层诊断实际永不触发（双重静音）；② `pageRecovery.pageReady()` 每次被调用都**清零 `loadErrorRetryUsed`** ⇒ 重试预算形同不存在。
    **修法**：就绪判据改为 `rendered() && !bootPagePresent()`，其中 `bootPagePresent()` = `#root` 内仍有 `[data-dsh-boot]`（`dsh-host-web-compat/lib/index.js:286-292`，调用点 `:335`）。`pendingBoot()` 保留（`if(rendered())return false` 仍成立），所以失败页**刻意不**触发 40s 浮层——失败页有自己的出口：契约行 → 壳侧回引导页。
    **副作用（壳侧据此复核 stall 计时窗口）**：健康启动的 ready 时间点从约 500ms **后移**到真首帧之后，壳侧 stall 计时窗口不再被过早的 ready 提前终止。
    **壳侧配套约束（同一个真因的直接推论）**：正因为旧 ready 会被反复发出并**清零重试预算**，壳侧**不得复用 `enginePageFailed` + `claimLoadErrorRetry()`** 来处理这条失败（两者叠加会形成重载环：失败页 → 重试预算被清零 → 又能自动重载 → 又失败）。故客户端插件失败走**独立的 `clientPluginTreeFailed` latch**（`EngineStartFlow.kt:301`、`:317`），并在 `showWeb()`（`MainActivity.kt:252`）、`engineMonitorRunnable`（`EngineStartFlow.kt:52`）、`freezeRunnable`（`EngineStartFlow.kt:118`）三处让路——坏页面不再被前台监控或冻结看门狗弹回。
    **复验证据**：页面侧正反用例（失败页发 fail 行且不发 ready / 健康渲染发 ready 且不发 fail / 失败页不得被判 pending）在 `dsh-host-web-compat/scripts/boot-watchdog.test.mjs:552-790`；设备侧判据 3、4、6 见 `scripts/verify-client-plugin-fail-recovery.mjs`（引导页可见 dump + 文档导航次数 == 1 的有界性反证 + 健康启动回归）。

246. **`gh workflow run -f` 不展开 @file ⇒ 发布说明资产变成字面路径（2026-10-05 发 0.14.4 实锤）**：
    **现象**：用 `gh workflow run release -R kelai141/dsh-mobile-apk -f version=0.14.4 -f notes=@release/v0.14.4/notes.md` 派发 0.14.4 发布，**发布链成功、12 件资产齐全、CI 全绿**，但产出的 notes.md 资产与 Release body 的内容是 **26 字节的字面字符串** `@release/v0.14.4/notes.md`，而不是 **7767 字节**的发布说明正文。对照 v0.14.3 的 notes 正文以 `# v0.14.3 发布说明 …` 开头，可知**不是历史惯例，是本轮引入的回归**。
    **真因**：`gh` 的 `-f/--raw-field` 与 `-F/--field` **语义不同**——`-F` 会展开 `@file`（gh 的 @ 语法），`-f` 是 **raw**，把值**原样当字符串**传递、**不展开** `@`。`gh workflow run --help` 明文写着这一条（`-F, --field … respecting @ syntax` vs `-f, --raw-field …`；gh 版本 2.101.0），但按既有命令字面照抄就会踩中。**为什么危险**：所有自动门禁全绿——发布链 exit 0、资产数量与大小正常、签名断言通过、MANIFEST 生成成功、双 ABI 快照与 APK 都在——**没有任何一条门禁校验「notes 资产的内容是否像一份发布说明」**，属「门禁全绿但产物是坏的」形态，只能靠发布后人工核对资产内容发现。
    **修法**：改用 `gh workflow run … -F notes=@release/v<版本>/notes.md`（`-F` 才展开 @file）；并在发布后**下载 notes.md 资产核对首行**是否为 `# v<版本> 发布说明`。**建议（只登记，未开 issue）**：① 把「下载 notes.md 资产并核对首行」列入**发布后动作清单**——发布链自身不校验 notes 内容，这是当前唯一防线；② 可另立 issue 提出「发布链加一条 notes 非空/首行断言」的门禁改进（开不开由 Lead/用户决定）。
    **复验证据**：已**删除坏 draft**，改用 `-F` 重派（run **37281961398**），核对 notes 资产为 **7767 字节正文**（Lead 已执行）；本条待核结论以该次 run 的资产首行为准。

247. **WebView provider 包版本不等于 Chromium 版本，语法门诊断会假报不兼容（2026-10-05 源码核实，#312 关联）**：
    **现象**：华为 `com.huawei.webview` 的 provider `versionName` 可为 `14.0.0.370`，旧诊断直接解析首段 `14` 并与 Chromium 94 比较，于是 `syntax_floor_ok=false`；这个字段没有测到实际 JS 引擎版本，升级后「重新连接中」消失也不能证明厂商版本 15 就等于 Chromium 115。
    **修法**：provider 包名/版本单独记录；Chromium 版本从实际 WebView User-Agent 的 `Chrome/<四段版本>` 读取。读不到时 `syntax_floor_ok=unknown`，不要把 provider 版本当 Chromium 版本。UA-CH 元数据也不得用 vendor package version 伪造。
    **回归判据**：`WebViewShimTest.chromiumVersionComesFromTheEngineUserAgentNotVendorPackageVersion` 覆盖 Huawei 风格 provider 版本、实际 Chrome token 与 94 以下/以上/未知三态；还需在 MuMu 与报告设备验证 UA 版本和真实渲染表现，测试未跑前不宣称 #312 已解决。

248. **snapshot 工厂清单以外的未知 DSH_HOME 同名项会被事务替换（2026-10-05 源码核实）**：
    **现象**：`SnapshotTransaction.swap()` 虽然按 `preservedNames` 保护已知数据、对 `profiles` 做专门合并，但其它 staged `.dsh/<name>` 一律进入 `replaceEntry()`。未来工厂快照新增一个与用户未知项同名的文件/目录，就会覆盖用户数据；live-only 未碰巧冲突的未知项则自然幸存，旧测试因此没覆盖此形态。
    **修法**：对已存在且不在当前工厂直系项清单内的路径采用保留语义；stage 有而 live 无仍 seed-if-absent。工厂资产新增直系项须核实归属并同步 `SnapshotUserData.factorySnapshotNames`，不能通过扩大通用覆盖面实现升级。
    **回归判据**：`SnapshotTransactionTest.preservesUnknownDshDataOnFactoryCollisionAndSeedsMissingEntries` 同时构造未知同名冲突与缺项 seed；还需跑事务全套 Kotlin 用例与覆盖升级设备验收。
249. **`android_vdisplay_input` 回执 schema 必须覆盖 `callVdOp` 成功字段（0.14.4 本地用户反馈）**：
    **现象**：tap 等输入动作已由设备执行，工具结果却因 `additionalProperties: false` 拒绝；失败样本在 `issue存图/阅后即焚.txt`，属于本地反馈回归，不据此声称存在对应 GitHub issue。
    **真因**：`android_vdisplay_create`、`android_vdisplay_destroy` 与 `android_vdisplay_input` 共用 `callVdOp`，它成功时始终附加 `state`；输入工具 schema 漏声明 `state`。壳侧 `vdInput` 正常回执同时有 `verb`、`screenId`、`displayId`，都必须在严格 schema 中逐一声明，不能开放额外属性。
    **修法与回归**：schema 保持 `additionalProperties: false`，逐字段覆盖正常和失败形态；工具测试检查正常回执的 `state/verb/screenId/displayId` 与 schema 一致，并检查本地拒绝及控制通道异常也通过各自 schema。检查 web/headless profile 注入共用镜像插件 lib，避免旧副本掩盖修复。

250. **启动期逐批 activation 让 cold-boot compose 次数超过预算（0.14.4 MuMu 实测，0.14.5 修复待设备复验）**：
    **现象**：`check-boot-budget.mjs --require-real` 测到 C3 `compose calls=8`，真实 `[perf] compose` 行的 records 从 0 逐批增至 68；不是探针重复计数，也不是多实例。
    **真因**：同一个 `ClientModuleRegistry` 在 loader 逐批 activation 后多次 `flush.changed → compose`。上游 `dsh/` 是只读 checkout，不能直接改。
    **修法**：engine `combo-probe-P1` 在现有 `loader.await()` settle 屏障前暂存启动期 dirty Fiber，保留构造期同 shape/rev 的空 graph，并在 Web connection ready continuation 前发布完整 graph；启动期最多两次 compose（既有 rows 的同步 flush + settle flush），settle 后 add/remove/HMR 保持即时语义。TOTAL 每次 compose 同步输出同一监视器的累计值；phase 诊断用四阶段 allowlist Map 聚合，首条 phase 记录后固定 250ms 收口，分别报告 wall time、observations 与 forwarded callbacks；壳 `LogCollector` 暂存 LISTEN 前真实 TOTAL，LISTEN 行关联该值，未知仍为 -1。
    **回归**：`scripts/patches/tests/combo-probe-p1.test.mjs` 覆盖空图、构造期 0 次 compose、settle 前多批合并、ready 顺序、settle 后运行期与 HMR；需在集成 0.14.5 APK 上再跑 C1-C6 真机门禁，不能把夹具通过写作设备通过。

251. **冷启动门禁读取过早的 event-loop 快照（2026-10-05 实机日志核对，解析器已改为取末条）**：
    **现象**：MuMu 0.14.5 的真实日志先输出 `loopP99Ms=-1 loopSamples=0`，后续 debounce 收口再输出 `245.1/20`；解析器分开用 `.exec()` 取首个值，于是 C4 误判成探针零样本，漏掉真实的超预算读数。更早的解析器还曾因拒绝负数而把首条哨兵误报为字段缺失。
    **修法**：只从完整 `[perf] TOTAL` 行中成对读取 `loopP99Ms` 与 `loopSamples`，并使用最后一条；负哨兵仍要明确判 FAIL，末条 `245.1/20` 则因 p99 超过 100ms 预算而判 FAIL。不得改预算或把结果降级为 SKIP。
    **回归**：`node scripts/check-boot-budget.mjs --self-test` 覆盖首条 `-1/0`、末条 `245.1/20`、末条仍为 `-1/0` 三种情况。补丁改变后从当前 registry 重建对应 ABI 快照，再构建 APK、覆盖安装并重新采集日志；旧设备日志和旧 snapshot stage 不能证明新快照行为。

252. **Safe Mode 将备份路径与 realpath 后的 autoDir 作词法比较，导致 symlink 仓库无法恢复（2026-10-05 回归修复）**：
    **现象**：`autoDir`/`DSH_UNDO_ROOT` 指向目录 symlink 时，Safe Mode `on` 能创建状态和备份，但 `off` 将保存的 symlink 路径目录与 realpath 后的根目录直接比较，恢复被拒绝。
    **修法**：先 realpath 备份的父目录，与 autoDir 的 realpath 比较；要求叶文件是普通文件且不是 symlink，再返回根目录下规范化后的文件路径。父目录别名可用，备份本身的 symlink 与越界目录仍拒绝。
    **复验证据**：`node --test vendor/dsh-undo-savepoint/test/safe-mode-transaction.test.mjs` 与 `node --test scripts/patches/tests/safe-mode-transaction.test.mjs` 各覆盖 symlink on→off 恢复和伪造越界备份拒绝；两份源码、测试和补丁模板需保持 APK 子仓逐字节镜像。

253. **复用旧 snapshot 会让 APK 缺少当前 engine 探针，源码门禁通过仍不能证明产物新鲜（2026-10-06 独立产物核验）**：
    **现象**：0.14.5 菜单修复 APK 与设备指纹一致，但解包和设备中的 `dsh-client-modules/lib/index.js` 均没有新 phase 探针；C4 仍为 308.3ms/22 samples，FAIL。
    **真因**：`build-apk.mjs --snapshot` 复用原始快照，只执行后续 vendor 补丁与插件注入，不重新应用 engine 补丁；旧门禁检查当前源码和 profile，漏检归档中的实际模块。
    **修法**：engine 补丁变更后重新执行 `build-snapshot-013.mjs`。度量门禁读取快照实际模块并检查 phase allowlist、Map、固定窗口、记录函数和输出字段；旧 P1、缺目标、坏 tar 与缺输出均拒绝。
    **复验证据**：双仓微型 tar CLI 回归通过；旧原始快照严格检查 exit 1，当前源重建快照严格检查 exit 0。最终 APK 和设备的新探针验收仍须独立完成，mtime、版本号与快照指纹一致不能替代探针内容检查。

254. **Android 模型菜单未登记返回层，系统 Back 会结束 Activity（2026-10-06 模拟器复现）**：
    **现象**：模型选择菜单已不透明，但竖屏 MuMu 16416 用真实 `KEYCODE_BACK` 后直接回到 Launcher；WebView target 同时销毁。
    **真因**：上游 ModelSelect 的菜单通过 React portal 挂在 body，既无 slash/@ 菜单的 `data-trigger-menu`，也不是附件菜单。原 BackStackSignal 漏掉这一层，壳侧在无其他返回层时结束 Activity。复用普通菜单的 pointerdown 关闭路径也不成立：ModelSelect 使用 mousedown 外部关闭及自己的 Escape 分层逻辑。
    **修法**：只识别 ComposerPopupGuard 为展开且 aria-controls 关联的 Android ModelSelect 加的 `data-dsh-android-model-menu`，登记 `model-menu`。返回时向真实 portal 发送可取消并冒泡的 Escape，让上游先退模型子列表、再关根菜单并恢复焦点。上游 preventDefault 会让 dispatchEvent 返回 false，这表示事件已处理，不能解释为返回未消费。
    **复验证据**：新增单测覆盖标记晚到、preventDefault 仍消费、子列表逐级返回、宽屏不依赖窄屏标记、其他菜单不误认领。responsive 全量 463/463、tsc/build 通过；src/tests/lib 已 robocopy 镜像，双仓镜像门禁 SKIP=0。MuMu 16416 热推后真实 ADB tap/Back 验证根菜单关闭、子列表先退一级再关闭、MainActivity 保持前台、模型未变；CDP 确认层信号与不透明背景及关闭后的标记清理，整页 39/39 通过。证据 `.deploy-tmp/refactor/0.14.5-phase-device/portrait-back-menu-*.json/.png` 和 `verify-webview-menu-back-portrait.log`。横屏返回测试及最终入包验收仍待完成；热推不代表修复已进入当前 APK。

255. **把 compose 时长当作 C4 根因会漏掉 Loader 扫描和自动补给投影（2026-10-06 MuMu 实测）**：
    **现象**：compose仅数毫秒，C3已收敛为2，但真实C4仍反复超过100ms。
    **真因**：client/typert每个dirty名称重新遍历Loader；nearestPackage与resolveMeta复读同一manifest；本方模型能力初次投影、离线目录解析和最终fresh签名在同一事件循环turn堆叠。constructor首TOTAL样本为0，deferred末尾同步TOTAL尚未采到该flush阻塞，故phase wall time本身不是C4 p99。
    **修法与证据**：同步flush临时索引、当前manifest复用及自动pass分段yield；同步错误回调后重建索引、异步typert完成后live复验、CAS与最新签名重读保留。定量计时、五轮真预算和最终APK边界统一见 `RUNTIME-PATCHES.md` §7.6，不把SKIP或诊断profile当作绿。
256. **不能把 `actions/checkout@v4` 的 LFS 下载推断成历史全量，也不能用对象清单估算 runner 流量（2026-10-07 复核官方实现）**：
    **旧结论撤回**：`lfs: true` 并不等价于 `git lfs fetch --all`。checkout v4 的 `git-source-provider.ts` 调用 `lfsFetch(checkoutInfo.startPoint || ref)`；`git-command-manager.ts` 执行 `git lfs fetch origin <ref>`。`fetch-depth: 0` 扩展普通 Git 历史，不会把此命令改成拉取全部历史 LFS 对象。`git lfs ls-files --all` 可列出历史 pointer，但不能证明 CI 实际下载了对应对象或其流量。
    **修法**：CI checkout 使用 `lfs: false`，快照 job 只按 ABI `git lfs pull --include="base/base-usr-<abi>.tar.xz,base/base-dsh.tar.xz"`，并以 pointer 文件哈希为缓存键；不消费底座归档的 release job 不拉 LFS。这样减少的是无用 ABI 与重复 job 的下载次数；具体节省量以 runner 网络日志核实，不能沿用旧文档按历史对象大小估算的数字。
    **证据**：[checkout v4 git-command-manager.ts](https://github.com/actions/checkout/blob/v4/src/git-command-manager.ts#L352-L357)、[git-source-provider.ts](https://github.com/actions/checkout/blob/v4/src/git-source-provider.ts#L186-L193)。
    **验证边界**：本地 workflow/YAML 与本地守卫测试不等于 GitHub runner 流量测量；真实 runner 下载量尚未以日志量化。

257. **自动失败恢复必须隔离插件，不能从用户 patch 物理摘除原块（0.14.5 SafeMode D4）**：
    **真因**：`PluginMounts.pull` 过去删除命中条目的整个 insert 子块，会丢掉用户配置和未知字段；恢复能力把“本次不加载”误做成“永久删除配置”。
    **修法**：自动路径唯一命中后保留原块和所有字段，在顶层追加同 id/name 的 Cordis `disabled: true` override；歧义、无 id 或非 insert 命中一律不写。既有重启流程负责应用状态，用户可通过恢复 patch/编辑禁用位重新启用。
    **判红证据**：`PluginMountsTest` 覆盖原文前缀/自定义字段保留、追加禁用、重复调用幂等、顶层覆盖与重复 id 拒绝；需要 APK fresh JVM suite 验证。
258. **Safe Mode 不能用 publisher namespace 或包名代替本版本装配身份（0.14.5 D5）**：
    **真因**：用户可以自行装配 `@deepseek-ai/*` 官方包，甚至创建与产品同名但不同 loader id 的条目。仅按前缀/名字保护，会把用户条目误判成 Hard；Kotlin、vendor core、generated engine snippets 与 emergency CLI 也曾出现策略漂移。
    **修法**：构建期 `build-hard-manifest.mjs` 从最终注入 snapshot tar 抽取 schema 2 exact `{id,name}` identities，并单独记录来自打包 profile 的 `profileEntries` 子集；APK asset 的 fingerprint 绑定该 tar SHA-256，避免把 manifest 自身计入 tar 形成 hash 循环。online sidecar 由验证过的 stage `usr` 中 dsh-base/web-app patch 加当前 APK `profileEntries` 生成；完整归档出现 `home/` 时必须有可解析的 factory profile，并将其 exact identities 合并，home 整体缺席才允许 usr-only fallback。Stage HOME 仅作为经过 archive SHA 验证的 factory 输入，永不替换 live HOME；live HOME、live patch 与 prior sidecar profile identities 都不建立新归属。marker/.online-snapshot 必须授权 archive/base 双 fingerprint；SafeMode、UndoGate、vendor、CLI 都只按 exact pair 判断。缺失、损坏、未知/不兼容 marker、swap 中断或 fingerprint 不匹配时回执归属无法核实，不修改用户数据。
    **判红证据**：`build-hard-manifest.test.mjs` 覆盖 exact identity、profile source subset 与缺 id 判红；`safe-mode-policy.yml` golden fixture 区分同名不同 id；Node transaction fixture 检查缺 manifest 时 patch 原文不变；S1 门禁 fixture 先构造带旧宽松谓词的 marker，再断言 `--check` 红、`--apply` 修到 exact pair 后转绿。
259. **Soft mount digest 不能由单次探活或 Service 重入确认 Stable（0.14.5 Soft lifecycle）**：
    **真因**：一次 HTTP 200、watchdog healthy 或 service epoch 都不等于插件组合跨冷启动可用；直接写 last-healthy 会把一次启动观察误当回归基线。
    **修法**：Soft manifest 先记 Candidate；同一 patch digest 必须在两次 `EngineManager.startEngine` 实际 spawn（`lastStartAttemptAt` 只在成功 spawn 后赋值）上分别通过 authenticated `pluginInventory/list`、每个 Hard identity 在 inventory 中存在、当前 enabled 主 Loader 与 enabled preset fibers 为 `active`、`session/list` 与 `session/modelCatalog` 结构检查，且两次在 30 秒至 7 天窗口内，才写 Stable。合法 disabled Hard row 只要求可见，不要求 active。探活限制每次 spawn 一次、失败后至少 60 秒再试。`modelCatalog` 仅证明 API 和目录结构可读；不发真实模型请求，不能据此声称每个 provider 已完成执行验证。缺少 roster/能力证据时保持 Candidate。
    **判红证据**：`PluginMountsTest` 固定同 spawn 不得 promote、两次不同 spawn 才 promote、digest/window 改变重置候选；`EngineProbeTest` 固定缺失 Hard identity、pending enabled preset、session 或 modelCatalog 缺失/异常时不通过，并接受合法 disabled Hard row。此前执行记录为 fresh JVM 1104 tests / 0 failures / 2 skips（2026-10-07 11:16+08:00）；本轮新增/改动尚未由该旧结果验证，需由 update agent 统一 fresh rerun。

260. **交付前的"夹具随版"门禁会因 registry 文本变化而变红——它比对的是全文 SHA，不是语义（0.14.5）**：
    **现象**：`node scripts/check-release-gates.mjs --run` 在 `check-patch-fixtures.mjs` 中止组装，报
    「夹具捕获登记身份/补丁集与当前合同不符：必须从本代真实构建产物重新捕获」；但 `engine`、`sourceCommit`、
    `overlaySha256`、34 个夹具目录与 18 个 provenance tarball 的哈希**全部对得上真实产物**。
    **真因**：`fixtures/manifest.json` 的 `capture.registrySha256` 记录的是 `scripts/patches/registry.json`
    的**整文件 SHA-256**。本轮把 S1/S2 两条补丁的 `summary` 与 `marker` 从"前缀白名单"口径改成"exact
    {id,name} 权属"口径，registry 文本一变，摘要就与记录不符。而 `registry.json` 同时是**镜像面**文件
    （`check-patch-mirror.mjs` 的 MIRROR_FILES 逐字节比对），两仓必须同步改文本 ⇒ 两侧摘要一起过期。
    **为什么不是"重新捕获夹具"**：该报错文案会把人引向重跑一次捕获，但夹具本身是**上游包原样文件**
    （`inputKind: published-tarball`，34 个目录没有一个与 S1/S2 的 vendor 补丁相关）。真正过期的只有这一枚
    摘要。重跑捕获反而会在没有新上游产物时制造不可复核的夹具。
    **修法**：先逐项复核其余捕获字段确实是新的（`sourceCommit` 对齐 `contract.baseline` 0.2.0-rc.2、
    `overlaySha256` 等于当前 `scripts/snapshot-config/engine-overlay.json`、18 个 tarball 的 SHA-256
    逐个等于 `.deploy-tmp/engine-overlay/<name>.tgz` 实算值），**确认夹具文件本身没动**之后，才把
    `capture.registrySha256` 重写为当前 `registry.json` 的实算 SHA；两仓 manifest 逐字节同步。
    **判红证据**：改前 `check-patch-fixtures.mjs` exit 1；改后两仓均 `PATCH-FIXTURES CHECK PASSED
    （夹具代 0.2.0-rc.2）`，且 `check-patch-mirror.mjs` 仍 SKIP=0。**不要把这一步当成"改门禁放行"**——
    摘要不是判据放宽，是记录刷新；一旦有夹具**文件**真变了，`meta.fileSha256` 会独立判红。

261. **补丁镜像门禁把两份"整文件比字节"的补丁测试也镜像了——里面的相对路径必须布局无关（0.14.5）**：
    **现象**：`check-release-gates.mjs --run` 报 `CHECK-PATCH-TEST-MANIFEST FAILED：出现未声明的补丁回归失败（1 项）`，点名
    `scripts/patches/tests/safe-mode-policy.test.mjs`；协调仓跑同一文件 6/6 全绿，APK 仓跑却是 `tests 1 / pass 0 / fail 1`。
    **真因**：该文件是**双仓逐字节镜像**（`check-patch-mirror.mjs` 按递归 tests/ 比对），但它用写死的三段相对路径同时指两仓：
    `join(HERE, '../../../dsh-mobile-apk/vendor/...')` 与 `join(HERE, '../../../vendor/...')`。协调仓两处都在 ⇒ `length === 2`；
    APK 仓只有后者在（它自己就是 APK 仓，上面没有第二个 `dsh-mobile-apk/`）⇒ `length === 1` ⇒ 加载期 `throw`。
    **后果比"少一个断言"更糟**：模块顶层抛出会让**整个文件**被判失败，于是 APK 侧那一份 vendor 实现**一条都没跑**——
    镜像门禁看得见文件在、看得见字节一致，唯独看不见它其实什么都没验证。
    **修法**：改成从 `HERE` **向上逐层探测**（6 层内找 `vendor/...` 与 `dsh-mobile-apk/vendor/...`，去重），
    找不到任何实现在场才判红；找到两份时额外比对**内容一致**（把"两仓必须同源"变成可判红断言，而不是假设）。
    S1 陈旧 marker 用例里的同款写死路径也一并改为用探测到的 `vendorCores[0]`。
    **判红证据**：修前 APK 侧 `fail 1`、协调仓 `pass 6`；修后**两仓均 `pass 6 / fail 0`**，且镜像仍逐字节一致。
    **通用教训**：双仓镜像的测试里，凡是 `../../../` 这种**依赖自己在第几层**的路径都是定时炸弹——
    写测试时先问"同一份文件放到另一个仓的同一相对位置，这条路径还指得对吗"。

262. **GitHub Actions 残余清理：artifact 是「按 run 分桶 + 有保留期」，cache 是「按 key 分代」，两者判据完全不同（0.14.5）**：
    **实测存量**（清理前）：50 个 artifacts / 13.52 GB；62 个 caches / 1344 MB；42 个 release / 19.6 GB assets。
    **判据（不要混用）**：
    - **artifact**：与**某一次 workflow run** 绑定。同一个 run 里各 job 的产物天然同寿；
      重新发布同一版本会再产一份 ⇒ 判据是「这个 run 的结论有没有被同版本的后一次成功 run 取代」，不是「文件多老」。
      保留期由仓库设置决定（本仓 `actions_retention_days` 为 null ⇒ 用 GitHub 默认；实测三个月前的 0.12.x
      artifacts **仍是 `expired=false`**，所以「等它自己过期」在这个仓不成立）。
    - **cache**：与 **key** 绑定，不是与 run 绑定。Gradle 的 `setup-gradle@v4` 会为每个 commit 生成一组
      `gradle-transforms-v1-<hash>` / `gradle-home-v1|...|<sha>` 键；**同一个 key 只有一份**，新 run 命中即复用。
      但 **content-keyed 的三种 key 必须留下**：`gradle-wrapper-zips-v1-<hash>`、
      `gradle-generated-gradle-jars-v1-<hash>`、`gradle-dependencies-v1-<hash>` —— 它们的 hash 来自**文件内容**
      而非 commit，跨 commit 长期复用，删掉等于让下一次 CI 重新下载（本仓实测这三条共 **336 MB**）。
    **删除动作**：`gh api --method DELETE repos/<owner>/<repo>/actions/artifacts/<id>`、
    `gh cache delete <id> -R <repo>`、`gh api --method DELETE repos/<owner>/<repo>/releases/<id>`。
    实测有约 5% 的请求瞬时失败（`DEL FAIL`），**必须重试收口**，不要当成"已被引用/不可删"。
    **workflow 本身删不掉**：REST 的 `DELETE /repos/{o}/{r}/actions/workflows/{id}` **不存在**（实测 404）。
    线上残留已删文件的 workflow 只能 `gh workflow disable`（状态变 `disabled_manually`）；
    **要真正从 Actions 列表消失，必须删掉该 workflow 文件本身那次 commit 之前的版本**——
    换句话说：workflow 条目由**默认分支上是否还有该文件**决定，本地 `git rm` 只有 push 后才生效。
    ⇒ 本轮 `build-snapshot.yml` 已本地删除但未推送，线上 `Snapshot Build` 仍在列表里，只能先 disable。
    **判红/证据**：清理前后 raw JSON 快照（`.deploy-tmp/actions-cleanup/*.json`）；
    终态 13 artifacts / 1.74 GB（-87%）、2 caches / 4.84 MB、42 releases（0 draft）；
    删除全程未触碰任何 release asset（`v0.14.4` 仍 12 assets / 586 MB）。

263. **同一个 PowerShell 脚本里，`ConvertFrom-Json` 的字段是 DateTime，`[string]` 一转就变成美式格式——判据和动作会对不上（0.14.5，本轮自伤）**：
    **现象**：清 cache 时我先用**计划脚本**算出「保留 13 个 / 删除 49 个」，再用**执行脚本**动手；
    执行完打印 `DELETE 62 caches / 1,344 MB`，与计划的 49 个不符，我却在当时当成"计划过时"没深究。
    **真因**：两个脚本用了**不同的比较方式**：
    - 计划脚本：`$_.createdAt -ge '2026-10-04'`（`$_.createdAt` 仍是 **DateTime**，PS 把右侧字符串强转成 DateTime ⇒ 比较正确）；
    - 执行脚本：`$created = [string]$x.createdAt; if ($created -lt '2026-10-04')` ——
      `[string]` 把 DateTime 渲染成 `10/05/2026 09:12:27`（**美式 M/d/yyyy**），
      再与 `'2026-10-04'` 做**字符串**比较 ⇒ `'1' -lt '2'` 恒真 ⇒ **62 个全部判为"太老"**。
    **结果**：计划保留的 13 个（约 223 MB）被实际删掉，只剩 2 个删除请求恰好失败的（4.84 MB）。
    **影响**：Gradle cache 是**构建脚手架**，不含任何仓库内容；下次 CI 重新拉取即可自愈（代价是一次构建变慢）。
    所有 release / artifact / 源码**未受影响**（`v0.14.4` 仍 12 assets / 586 MB，42 个 release 完好）。
    **通用教训（比这次损失值钱）**：
    ① **同一批操作的计划与实际必须共用同一个比较函数**，不要一个用对象比较、一个用字符串比较；
    ② `ConvertFrom-Json` 的日期字段**默认就是 DateTime**，要字符串比较就显式 `.ToString('yyyy-MM-dd')`；
    ③ **执行输出与计划不一致时必须当场停手查**——我这次看到了 `62 ≠ 49` 却继续，这正是本仓反复出现的
       「输出看起来正常，但它证明的事情是假的」同一形态，只不过这次是我自己造的。

264. **#341：bounds 去重必须与覆盖层 TTL 租约配对（0.14.5-fx-1）**：旧客户端静止时不发相同bounds，原生4000ms后主动INVISIBLE，DOM/加载仍正常。可见挂载每1000ms续租，隐藏/卸载即停止；普通Mutation去重不能重置续租截止时间。不能删TTL，否则幽灵覆盖层回归；也不能把Surface日志当单一根因。回归新增客户端9例与原生TTL/前台契约，真实绘制留第三阶段。

265. **#340：宽屏顶部避让的高度盒必须一起修**：上游frame是height:100%与grid-template-rows:100%；只加top padding会使底部溢出。宽屏frame用border-box/minmax(0,1fr)消费动态inset一次；absolute fullscreen面板在rightbarCol内，不能再加第二层top padding。手机#135消费位置保留。

266. **#342：端口错误不能被恢复流程抢走**：PORT_FOREIGN必须带拒绝码到屏上，禁止自动undo/retry/属主提示和外部HTTP探活顶掉诊断页；显式重试的新启动owner期间监控也不得抢呈现。私有目录诊断需errno及私有目录访问拒绝双证据，公共文件授权和exec拒绝不能据此误报。

267. **fx2 来源链只构建 committed HEAD**：隔离目录不是当前 dirty 工作树的备份，也不包含未提交修改。输出保留供复查，不复制回原仓；续跑必须验证相同 source/commit，不能复用未知非空目录。独立浅检出可能保留 LFS pointer，必须走 sources 链重建，不能拿它冒充本地现成 base 构建。

268. **fx2 通知延后必须先提交后消费**：入队/清结失败都不能清掉耐久条目，来源偏移提交失败保留重放。pending 八条/五分钟、结算哈希三十二条/五分钟是有界语义，不是全局 exactly-once。未知/损坏 journal 不自动清空，须保留证据并排查格式或存储失败。

269. **WSL 启动 Windows Gradle 必须确认真实进程**：本次 PowerShell 调 gradlew.bat 曾空返回但后台 runner 未结束，重复启动导致同一 app/build 编译竞争。用命令行、父 PID 和创建时间核实归属，只处理本任务 runner；单一 Java wrapper、非增量、in-process 编译完成自检。禁止把锁竞争误判为源码缺陷，禁止批量终止用户既有进程或清缓存。

270. **#0.14.6-A7：插件内的兜底轮询要整体移除，不是改成只读**：旧实现每 120s 写一行 `tick: signature=`（设备实测 2400 行 / 380 KB，同期 `runAutoPass: routes=[]` 零产出）。只把写改只读仍保留常驻定时路径与唤醒。修法：删除全部 `setTimeout` / `setInterval`，改纯事件驱动（`settings/document-updated`）+ 启动期一次性首读基线。判据须两层：源码断言（可执行代码无周期/延迟定时器；排除注释，`setImmediate` 的合法单次用途要白名单）+ 运行期断言（观察窗内周期 tick **增量**为零）。日志不随快照重置，**不能判总量为零**；零增长必须附**存活证明**（进程在 + 同期日志仍在写），否则「进程死了所以没写」会被误判为通过。

271. **#0.14.6-A6：`ctx.get(name)` 是 strict 语义，可选依赖必须用 `ctx.inject`**：装配顺序上本插件行早于 `webserver` 行，`apply()` 里裸读 `ctx.get('webServer')` 只返回已激活（state 2）的实现，恒为 undefined，手动补齐路由在 **web profile** 上也从未注册（设备实测 6 次「webServer 缺席」）。两种相反错误都要避开：写进静态 `inject` 会让 `apply()` 整个被挡（headless 无 webServer，插件全失效）；apply 时裸读又读太早。正解 `ctx.inject(['webServer'], cb)`（可选、依赖到位才跑），静态 `inject` 只留真实必需项。**夹具必须忠实实现 cordis 语义**（服务表 + strict get + 延迟回调），且 provide 与 apply 的**顺序要与真实拓扑一致**（apply 先、provide 后）——夹具若让 get 恒返回假对象或顺序反了，「永不注册」这类缺陷恒不可见（本轮 E2E 假绿即此因）。

272. **#0.14.6-D1：快照门禁的前向闭包必须递归，并加「判据是否空转」元防线**：got 14.6.6 本体在场、12 个传递依赖全缺，旧门禁只查一层，414 条断言全绿而设备 ERR_MODULE_NOT_FOUND（dsh-otel failed to import、session-telemetry-otel pending）。改递归 BFS 并输出完整引用链：改造前 PASSED 但设备正崩 / 改造后 FAILED 13 / 补全后缺口 0、传递可达 433。**元防线**：传递可达数必须大于挂载点数量，否则判「判据疑似空转」——空转比判红更危险。补闭包不要用注册表粗解析推断，要用真实 npm install --package-lock-only 取准（@types/* 也可能是 normal dependency）。

273. **#0.14.6-C：发布资产命名历史翻转过，识别层必须是候选清单**：`-arm64-v8a`（v0.14.1 至 v0.14.2-fx-2）与 `-arm64`（v0.14.0、v0.14.2-fx-3 起含当前 latest）两个口径都真实存在。只认其一会使 arm64 设备对当前 latest **恒判「没有 arm64 资产」**，而包就在那里。修法：候选清单按发布链口径优先 + 兼容历史口径；失败原因按类别如实区分（真实缺失 / 限流 / 网络 / 解析 / ABI 识别 / 镜像数据异常），不再把任何失败都说成「没有 arm64 版本」。**测试必须绑定发布链产物名**（读 .github/workflows/release.yml 与脚本 --artifact-name）——旧测试注释写着脚本名、断言却写 -arm64-v8a，把错误约定锁死，是长期未发现的直接原因。

274. **#0.14.6-交付身份：版本号不升会让更新链恒判 UpToDate**：候选若沿用上一个已发布 tag 作 versionName（本轮 0.14.5-fx-2 / vc49 与线上同名同码），isNewer(tag, currentVersion()) 对任何设备恒 false，**应用内更新永远送不出去**，即「修好更新检测却发不出去」。发版候选必须 versionName/versionCode 双升。连带坑：门禁测试里硬编码的「反例版本号」（如用 0.14.6 断言不等）会在版本抬到该值后**静默失效**（期望抛错却相等通过，本轮被全链门禁正确拦下）——反例版本须用恒不可能相等的值（如 9.9.9）。

275. **#0.14.6-验收：升级安装会触发内嵌快照刷新，装机后首次启动不能立即验收**：install -r 替换 assets/snapshot.tar.xz 后新指纹不等于旧指纹，冷启动走 refreshSnapshot 触发 8-12 分钟重抽取，期间引导页停在 Extracting/Updating 相位，**任何设备套件都会假失败**（本轮 D3 第一轮因此如实记 INCONCLUSIVE）。收敛判据三条同时成立：.snapshot-transaction 消失 + .snapshot-fingerprint 翻转 + 引擎进程出现；**只看「stage 不再增长」不算**（可能只是卡住）。**装了包但从未冷启动**同样表现为「指纹未翻转、依赖仍缺」（本轮 emulator-5558），不要误判成「刷新失败」或「修复失效」；查 boot-fail.log 的 vcode= 可区分历史与本次。状态文件在 files/ 下，不在 files/home/.dsh/（后者是引擎 DSH_HOME）。

276. **#0.14.6-取证：验证手法本身会制造假结果（本轮四例）**：① input swipe 起点落在 ScrollView bounds 之外，根本没滚动，得到「控件不存在」的**假 FAIL**（先读 bounds）；② 用 topResumedActivity 判 chooser 得**假 FAIL**（resolver 是 translucent，须用 logcat 的 ChooserActivity START + Displayed）；③ 整页扫「已就绪」把常驻状态芯片（运行时已就绪 / 存储已授权，任何相位都在）当成相位文案，是**假红**，须只扫相位文案区；④ 按正则取「第一个含按钮文案的节点」会取到同名描述性 TextView（真按钮在文档顺序后面），点击落空却记 PASS，是**假绿**（假绿比假红危险）。只接受 clickable=true 且 enabled=true 的节点，取不到即 INCONCLUSIVE、绝不猜坐标；属性正则要加词边界（否则 clickable 会命中 long-clickable 里的子串）。tap 前必须重新 dump 取界，不得沿用上次坐标。

277. **#0.14.6-安全：验收手法本身也受被验主张约束**：声明「诊断包必须脱敏、凭据不得落盘到包外」时，为做对照把设备上含真 token 的原文拉进工作区**就违反了同一主张**。正确口径：**在设备内比对**（设备端算出「源是否含真值」「包内是否含真值」两个布尔），只把布尔与 sha256 拉回本地，明文从不离开设备。测「脱敏生效」的**决定性对照**不是「扫不到敏感词」（那可能本来就没有），而是「源有真值 + 包内被打码」的同行同字段对照（本轮实测：设备 ?token=P2CQF0Wx 与包内 ?token=***）。另：跨设备对照只能证明「脱敏生效」，要证「同一份源到同一份包」必须同设备闭环。

278. **#0.14.6-D2：客户端插件按 combo 整批物化，一个成员取不到会连累全批**：buildCombo 把一批 rows 合成一个 plugins/??id1/client.js,id2/client.js,...&rev= URL，rev 由**全部成员**一起算；arrive() 里 combo 是整批物化的最小单位，整批取不到则整批 fiber 为 undefined，全部记 failed，启动页把**全部同批成员**渲染成 failedItem。于是被点名的条目往往**不是坏的**，只是与真凶同批（本轮点名的 job/terminal-controller 即如此，实测同批 57-58 条、成员含二者、**不含 otel**）。两类失败要分开：**传输/取得失败**（整批连带）与**工厂执行抛错**（只有自己）。诊断性缺陷（D5 候选）：失败面丢掉了「同批」这一事实，会把 57 个受害者并列报成「装配失败」，下一位开发者逐条排查这些插件**方向完全错**。

279. **#0.14.6-取证：`uiautomator dump` 在引导页必失败，且 `dump; cat` 的失败是静默的（会读到旧文件）**：现象——`uiautomator dump <file>; cat <file>` 在 dump 失败时**不报错**，`cat` 读到**上一次的旧文件**，产出「看似正常但过期」的读数；本轮实例的铁证是 XML mtime = 12:56 而读取时刻 = 15:12（**陈旧 2 小时 16 分**），且该 XML 的 `text` 属性**全为空串**（本来就是个无效文件），据此曾报出 PASS=7。实测判据（同脚本同写法）：**WebView 健康态 `FILE_GENERATED size=64528`（可 dump）；引导页任意相位（busy 与非 busy 均由截图确认）`dump_exit=139 / [ERROR: could not get idle state.] / FILE_NOT_GENERATED`（不可 dump）**。
    **已核实范围（可写结论）**：① 「WebView 健康态可 dump / 引导页不可 dump」有实测支撑；② 该失败**与相位无关**（非 busy 的 Closed 相位同样 `FILE_NOT_GENERATED`，判别实验在 `rm -f` 后执行，**排除了陈旧文件伪影**）；③ 与「`guideView` 可见」**强相关**。
    **真因未定位（显式标注，不得臆造）**：`progressBar.isIndeterminate = true` 虽为**无条件**设置（`GuidePageRenderer.kt:459`；`:631` 另一处同），但它在**非 busy 相位下 `visibility = View.GONE`**（`:455`），且 `setStatusPulse` 的无限脉冲（`repeatCount = ValueAnimator.INFINITE`，`:671`）受 `:471 setStatusPulse(busy)` **门控**、非 busy 时被 `cancel()`（`:677`）——**故「无限动画 ⇒ dump 失败」只覆盖 busy 相位，解释不了非 busy 也失败**。此归因曾被提出（Lead）并在两轮复核中被否证，**不得写入当真因**。已排查排除的候选：`ShimmerTextView`（自带 `INFINITE`，但**全仓零引用**）、`OverlayPanel.kt:644`、`OverlayHalo.kt:163`（均受 `animationsOn()`/`DsUi.animationsEnabled` 门控且在别的窗口）、`GuideChrome.kt`（**无任何 Animator**，仅两处 `stateListAnimator = null`）、`DsUi` 按压缩放（仅触摸时启动）、`OverlayService` 悬浮窗（非默认在场）。仍未排除的候选：Activity 级 Handler **持续自我重投**（`EngineStartFlow.kt:56`/`:70`/`:108` 每 3s、`:521` 每 5s、`:546` 每 10s）——但它**在 WebView 健康态同样在跑**，故**单独不能解释两态差异**。
    **修法（两条，适用范围不同，勿混写）**：① **安全读取＝普适硬规范**——任何 `dump; cat` 型读数都必须：先 `rm -f` 目标文件 → `uiautomator dump` → **校验目标文件已新生**（mtime ≥ 调用开始时间）→ 任一不满足即**抛错**，**绝不返回可能陈旧的内容**（tester 已实现 `lib-safe-dump.mjs`，含「未生成/陈旧/为空」三条反例锁）；② **引导页一律改用 `screencap` 截图 + 真实 `input tap` 取证**——这是**保守选择**，**不是**「已证引导页全不可 dump」的真因结论（真因仍未定位）。
    **为什么不能用 exit code 判断（务必记）**：两侧 exit code **同为 139**（WebView 成功侧 `FILE_GENERATED` 也是 139：其 segfault 发生在**文件写完之后的退出阶段**）⇒ **exit code 完全没有判别力**。「按 exit code 判成败」是本坑最隐蔽的陷阱。
    **附带**：`dumpsys activity top` **不可替代** —— 实测读不到控件文案。污染面可精确定位：**凡能在 WebView 拿到非空内容的读数，本身就证明 dump 成功** ，故污染面**精确落在「引导页」读数上**（A9/A6/entry-healthy/SSOT 设置页侧不受影响）。

280. **#0.14.6-方法论：结论的量词必须与证据的覆盖面相等（本轮两次同族失误的判据化）**：规则两条并列——① **引用行号正确 ≠ 结论正确；采信结论前必须独立走一遍推理链**；② **结论的量词必须与证据的覆盖面相等**（自查问句：**「我的证据能支撑到这个量词吗？」**）。规则②是规则①的可操作自检点：它指出要检查什么，而不只是要做一件事。**两个真实例证（均属量词越界，而非「没复核」）**：① 把「`startUpdateCheck` 无任何**调用点**」（证据只覆盖调用点）写成「**全仓零引用**」（结论声称覆盖全部引用）——实际定义仍在 `EngineStartFlow.kt:549`、另有 2 处注释与 3 处测试按该签名切片，误写会诱使后人删掉它并连带判红两个测试；② 把「某相位无动画」（证据只覆盖 busy 门控的 `:459`/`:671` 两处）当成「**该界面无动画**」（见坑 279）。**写法要求**：给结论前先明确证据的覆盖面，再选量词；覆盖面不足以支撑全称时，**如实标注「范围」或「未定位」**——坑位宁可有已知空白，也不能写一个错真因。

281. **#0.14.6-证据保全：删除前必须确认目标「类型与归属」，破坏性操作不得静默指向他人证据目录**：现象——对 `final-acceptance/round2/B-16512` 与 `final-acceptance/round3/B-16512` 执行了 `Remove-Item`，把**他人（dev-share）的证据目录**误当「杂散 1 字节文件」（实测该目录 23 / 31 个文件）。**结果：目录完好**（`IsDir=True`、`files=23/31`、`zeroByte=0`）。**真因（已确证，见下「归因的两次自我推翻」）**：该次删除命令**漏了 `-Recurse`** => 非空目录进入**确认提示** => 执行环境**非交互** => **删除从未执行**。**纯属侥幸**，与目录名含 `-` **无关**（普通名对照同样失败，已排除），**不是任何防护机制起作用**。=> 记法只能是**侥幸未造成损失，不得记为「有防护生效」**。
    **删除卫生（三条）**：① **删除前先确认目标类型与归属** —— `Get-Item -Force` 看 `Attributes` 是否 `Directory`、内容是否属于他人（当事自评：「我这次连它是不是文件都没验，比『没验绝对路径』还低一级」）；② **`final-acceptance/` 下他人前缀目录（`B-*` / `A-*` / `dev-*`）一律不得删**；③ **破坏性操作必须可回滚或先备份**，且 **「我确认过了」不是防护** —— 确认可能基于错误前提。
    **为什么（同族关系）**：本会话已发生过一次**真实的证据损毁** —— 在共享 `app/build/test-results/` 上跑 `--tests` 定向单测**清空了结果目录**，导致全链构建在最后一条门禁**假失败**（`有结果=1` vs `源测试类=112`）。两者同族：**取证实物与构建产物是不可再生资源，任何「清理」动作都可能摧毁证据链，而损坏往往是静默的**（构建只是判红，没人知道是谁清的）。
    **归因的两次自我推翻（本条的元教训）**：① 当事最初归因「命令报错救了它」—— 独立复现**不成立**（同样含 `-` 的目录名上 `Remove-Item -Recurse -Force -ErrorAction Stop` 是**删成功**的）；② 中途还曾猜「是不是目录名含 `-` 导致参数解析异常」—— 也被普通名对照**排除**；③ 最终用**变量隔离实测**才确证「漏 `-Recurse` + 非交互 => 从未执行」。=> **听起来合理的因果，在验证前不能写进结论**；且同一条归因被推翻两次，说明「可解释」远不等于「已证实」。
    **同族第二例（更严重：声明跑在证据前面）**：另一次当事声称「已清理 `deltest*`」，但**该命令实际从未执行**。**决定反证**：`deltest` 是**空**目录却仍然存在 —— 空目录**不需要 `-Recurse` 也能删**，故它必然没被下过命令。=> 这是「**未执行却声明已执行**」，比「删错目标」更严重：**完成态是假的，下游会基于它继续推进**（注：该目录在本文归档时已不在场，我无法再复核，故此处以当事的决定反证为准）。
    **修法升级为三步（覆盖上面两例）**：**执行 → 读回 → 再声明**。读回不通过（目标仍在、状态不符、文件未新生）就**不得写完成态**。这与坑 279 的「`dump; cat` 必须校验目标文件是否新生」、坑 281 自身的「删前先验类型」是同一族：**没有读回的动作，等于没有证据**。
    **归档效力（本条价值不在「差点出事」）**：① 它暴露了「目录 vs 文件」这一级的基本确认被跳过；② 它示范了**归因必须被验证** —— 当事的「命令报错救了我」与「目录名含 `-`」两条归因**先后被推翻**，最终靠变量隔离实测才确证是「漏 `-Recurse` + 非交互 = 从未执行」；**未经验证的因果不能当结论**（本轮规范第 1 条），而「可解释」尤其不等于「已证实」**未经验证的因果不能当结论**（本轮规范第 1 条）。

283. **#0.14.7-注入脚本模板串：`$'` 会同时毁掉「外层 String.replace」与「内层模板求值」——症状是整段脚本静默不执行**：
现象——在 `dsh-host-web-compat/lib/index.js` 的 `PICKER_SCRIPT` 模板串里新增判据 `if(k.indexOf('__reactProps$')!==0)continue;`，本意只是写一个字符串字面量；
聚合门禁 `smoke-injections.mjs` 立刻报 **`script #4 parses (9476 bytes) -> Invalid or unexpected token`**。

**真因是两层叠加，缺一不可**：
① 模板串里的插值起始是 `${`，而 **`$'` 本身不是**，故这一步不算插值——但该脚本体最终要经 `String.replace(seed, body)` 注入 HTML，
   而 **`String.replace` 的替换串里 `$'` 是特殊模式（插入「匹配位置之后的全部文本」）**，于是 `'__reactProps$'` 被替换成 `'__reactProps<body></body></html>'`，
   **字符串引号被提前闭合**；
② 报错点因此出现在**离真凶很远**的位置（实测报在解析产物的第 55 行，真凶在源码 596 行附近的语义），
   且**整段脚本（含全部 polyfill）一起失效**——本仓注释已记录过同型事故（`join('')` 时期 `Unexpected token 'if'` 静默杀死整个元素）。

**修法**：
- 模板串里**任何** `$` 都要按「会被当作替换模式/插值」对待；判据字符串**不要以 `$` 紧接引号收尾**（本轮改为 `k.indexOf('__reactProps')!==0`，语义等价、零转义）；
- 确需保留 `$` 时用 `\u0024` 或重新组织字符串拼接。

**复验证据**：修后 `script #4 parses (9457 bytes)`，compat `npm test` exit 0，新增 `scripts/file-click-defer.test.mjs` 7/7 全绿。
**为什么值得记**：这类缺陷**编译期不报、运行时整段静默跳过**，只有「逐段 new Function 解析」的注入门禁能挡住；
这也说明该门禁有**真实判别力**——它当场抓到了实现者自己的错误，**不得绕过门禁去改门禁**（同族见坑 305「门禁自身也是防线」）。

284. **#0.14.7-`visualViewport` 判空只写 `=== null` 会漏掉 `undefined`，并在触摸/键盘路径上抛出「整条适配链静默断掉」的 TypeError**：
现象——设备控制台反复出现 `TypeError: Cannot read properties of undefined (reading 'height')`，栈顶指向 `KeyboardBoundary.apply`（`@dsh-android/dsh-client-ui-responsive`），
而该异常**不断打断 `onViewportChange` 与其后的 settle 复算**；页面其余部分看起来正常，属「界面显示正常、用起来不对」那一类。
真因——`keyboard-boundary.ts` 原写作 `const vv = window.visualViewport` 后 `vv === null ? 0 : Math.round(vv.height)`。
**`window.visualViewport` 在部分宿主上求值为 `undefined`（不是 `null`）**，`=== null` 不拦，直接读 `.height` 即抛。
最小复现（CDP 内验证）：`(()=>{const vv=undefined; return vv===null?0:Math.round(vv.height)})()` -> `THREW: Cannot read properties of undefined (reading 'height')`。
修法——统一用 `window.visualViewport ?? null` 归一化后再判空（同包 `composer-popup-guard.ts`、`top-bar-fold.ts` 早已是双判，**同一仓内三种写法并存本身就是漂移源**）。
复验——新增 2 条用例（`undefined` / `null` 各一：不抛错且不误设 frame 高度），**并做反证**：退回单判 `as VisualViewport | null` 时新用例确定性判红（1 failed | 9 passed），恢复后 10/10 绿。
为什么值得记——① 这属**跨特性副作用**：`KeyboardBoundary` 与手势/弹层钳制共处一条 effect 链，一个未捕获异常会连带影响同链逻辑，排查时极易误判成别的功能坏了；
② **`null` 与 `undefined` 在 JS 里是两个值**，凡按「缺席」判空就必须 `?? null`（或 `== null`）；本仓已有同型正确写法，照抄即可，不要另创第四种。

285. **#0.14.7-「摘要自洽」不等于「能解压」：快照门禁只要不解压，坏资产就能一路进包，直到设备上以解码器异常爆出**：
现象——用户真机（华为 SCA-AL00）在 0.14.5-fx-2 与 0.14.6 上**都**启动失败，logcat 唯一真因是
`org.tukaani.xz.CorruptedInputException: Compressed data is corrupt`（栈：`XZCompressorInputStream.read` -> `TarArchiveInputStream.read` -> `SnapshotExtractor.extract`），
而落盘诊断只有 `boot-fail.log` 的 `error=none(boolean-failure-path) stack=none`——真因只存在于易失的 logcat。
真因（两条互补，缺一都会复发）——
① **运行期没有真因出口**：`EngineManager.extractSnapshotTo` 的 `catch` 只写 `Log.e` 就 `return false`，
异常对象从不挂到 `lastRefreshFailure`；`refreshSnapshotInternal` 里另外两条 `return false`（残留目录挪不开、解压后校验未过）同样只留布尔值。
调用方 `EngineStartFlow` 只能拿到 null ⇒ `boot-fail.log` 落成 `error=none(boolean-failure-path)`。
② **构建期没有解压门禁**：`check-snapshot-fingerprint.mjs` 断言的是 `sha256(assets/snapshot.tar.xz) == assets/snapshot.sha256`，
而**声明值由同一条构建步骤自己写**（`build-apk-engine.mjs` 的 `copyFileSync` + `writeFileSync`），属自证；
`check-snapshot-asset.ps1` 只比对 APK 内嵌与传入的 xz —— **两条都不解压**。于是「摘要自洽但字节流解不开」的资产可以一路进包。
顺带两处同族缺陷：`EngineManager` 为取 `fd.length` 打开 `AssetFileDescriptor` 从不 close（真机 logcat 的 `A resource failed to call close.` 即它）；
`SnapshotExtractor.extract` 的 `tar.close()` 无 try/finally，异常路径上 tar/xz 都不关（而这条正是真机走的那条）。
修法——① 失败路径的真因全部挂 `lastRefreshFailure`（+ 稳定 code：`snapshot-extract-failed` / `snapshot-stage-incomplete` / `snapshot-stage-residue`），
复用既有通道，不另造机制；② **解码之前**加一次流式 SHA-256 预检（`SnapshotBundledAsset.digest`，固定 64KB 缓冲、不整读入内存、不解码），
不一致即 `snapshot-bundled-asset-corrupt` 且 detail 带 `expected=/actual=/bytes=`；③ `use{}` 关 fd、try/finally 关 tar/xz（close 异常走 addSuppressed，不得顶掉真因）；
④ 新增构建期门禁 `scripts/check-snapshot-decode.mjs`：用**与设备同一套** streaming 解码器（`org.tukaani:xz` + `commons-compress`）完整解压一遍，
判据 = 无异常 + 条目数 > 0 + 实读字节数 == 条目声明 size 之和（**结尾完整**）；两条链在 `assemble` 之后、per-ABI 段里真跑，失败即 `Deny-Abi`。
反证（实测，非推断）——把 `assets/snapshot.tar.xz` 复制一份、翻转偏移 97309312 处一个字节，
`node scripts/check-snapshot-decode.mjs --tar <坏文件>` 判红 exit 1 并打出 `CorruptedInputException: Compressed data is corrupt`；
同一脚本对真实资产 exit 0（`entries=49521 bytes=710586232`，38s）。**两条链的接线由 `check-gate-skips.mjs` 的反向断言锁住**（声明了却没人跑即判红）。
为什么值得记——① **门禁的输入必须真正被解码**：只比摘要等于「验证了写摘要的人写的是对的」，对「字节能不能解」零判别力；
② 诊断缺口与门禁缺口是**同形复发**——「只留一个布尔值」让真因不可归因，而这类缺口在真机上一次都复现不了（用户没有 logcat 可用）；
③ 「与设备同一套解码器」是这条门禁的全部价值，版本对不上就是在证明别的解码器，属结构性假绿（脚本对账 `build.gradle.kts` 的声明版本，不一致即判红）。

286. **#0.14.7-拖动侧边栏时「内容不完整」：被平移的是收起态的导轨，不是抽屉 —— 上游只按 `data-sidebar-collapsed` 决定渲染内容还是导轨**：
现象——用户截图：把抽屉往右拖到一半时，屏幕上只出现部分内容（不是完整抽屉），松手后才完整展开。
真因（真机实测，非推断）——上游 `AppFrame` 用 `sidebarCollapsed` 决定侧栏渲染，而 `SidebarRoot` 只在 `!collapsed` 时挂载宽版内容
（收起态只渲染导轨，且 `SidebarRoot` 的 `everWide` / `wide` 还会让内容在收起后卸载）。跟手预览层平移的元素**在拖动期间仍是收起态**，
它平移的是一个**里面没有内容**的盒子 ⇒ 用户看到的就是「拖到一半内容不完整」。
真机读数（emulator-5562 / Android 15 / 600 CSS px，CDP `Input.dispatchTouchEvent` 合成真实触摸）：
收起态 `buttons=6 elems=58 innerHTML=11209B`；旧实现拖动中途（`dragging=true`，`inline=translateX(-58.43%)`，rect `left=-169`）**仍是 6/58/11209**（导轨）；
松手后才变 `19/202/40035`。修复后在同样中途位置直接是 `19/202/40035`。
修法——**同一帧内的顺序**：确认开合意图后 `beginDrag()`（先关 200ms 过渡）→ `ensureOpen()`（提交展开，让上游立刻挂载完整内容）→ 才写内联位移。
顺序反了（先写位移后提交）会先闪一下导轨。回退必须用**真正的收起动作**（新增 `closeLeft`）；
**不要拿 `returnToConversation` 当收起用**——它会顺带 `selectPanel(null)`，语义不同会误伤当前面板选择。
右栏存在**完全同型**的问题：收起态上游 dockkit 的 `renderTab` 因 `visible=false` 根本不执行，实测右栏仅 31 元素 / 3307B，一并按同一顺序修好。
连带必修（不改就会自毁）——提交展开后 `resolveAction` 会把**同一次手势**重判成 `return`（因为 `leftOpen()` 已为真），于是自己把刚提交的展开又收回去；
故 `start.action` 必须在首次确认后**锁定**。
同批修的两处事件守卫——`preventDefault()` 前必须查 `event.cancelable`：真机曾反复刷
`Ignored attempt to cancel a touchmove event with cancelable=false`（17 次 touchmove + 1 次 touchend），
说明原生滚动已接管该次触摸，此时既拦不住也不该拦，必须整条手势作废并**回退已提交的状态**（守卫要排在提交之前，否则会「先提交再复位」）。
反证与验收——单测抽掉 `ensureOpen` → 16 条判红；只看掉 cancelable 守卫 → 2 条判红；两次均还原复跑全绿。
真机三档实测：小幅右拖 80px 松手 → 回收起；大幅右拖 220px 松手 → 保持打开；关闭方向拖动中内容不提前消失。
**中栏不重排的判据**：`grid-template-columns` 计算值全程恒为 `0px 600px 0px`（`mobile-form.css.ts` 用 `!important` 钉死 + 抽屉是 `position:fixed`），
所以「提前提交展开」不会动中栏布局 —— 这条要测**计算值本身**，只测 `getBoundingClientRect` 不足以证明 `!important` 生效。
为什么值得记——① 「跟手动画不对」的直觉答案（去调百分比/缓动）在这里是错的：几何完全正确，**错的是被移动的元素里没有内容**；
② 这类缺陷 DOM 断言看不出来（元素在、坐标也对），只有**按内容形态断言**（元素数 / 内容长度）才能咬住；
③ 把「提交状态」与「画位移」分成两件事并在同一帧内定序，是这类跟手效果的正确形状，任何一侧单独做都会退化成用户看得见的错。

287. **#0.14.7-「同意与 APK versionCode 绑定」= 每次升级静默清掉用户同意（用户反馈「root 免责声明每次更新怎么都会掉」）**：
现象——用户群内反馈：每次更新后 root 免责声明都要重新确认（截图实证「还有root免责声明每次更新怎么都会掉」）。
真因——`RootGrant` 把「已阅读」同意存为 `consentVersionCode`，判据是**必须等于当前 `BuildConfig.VERSION_CODE`**；
于是版本号 +1 必然让 `consentValid()` 变 false，并连带把开关关掉。更糟的是这条被当成**有意设计**写进了类注释
（「同意与 versionCode 绑定 ⇒ 升级后 consentValid() 自然为 false，无需迁移逻辑」）——注释的「无需迁移」正是缺陷本身。
修法——同意改绑**免责声明内容版本** `DISCLAIMER_REVISION`，与 APK 版本号解绑：新键 `consentRevision`，旧键 `consentVersionCode` 降为**只读迁移**。
迁移刻意只用「旧值 > 0」这一个与版本号无关的事实（老用户同意过的事实必须保住，否则「修这个 bug」本身又会清一次同意）。
安全属性**一条都不放松**：未同意仍开不了（fail-closed）；取消勾选仍立即撤销同意并同时关闭开关。
迁移纯逻辑提成 `internal fun migratedConsentRevision(stored, legacy, current)`，JVM 可真值驱动。
复验——真值驱动用例（旧键 {1,42,100,999,MAX} → 等于当前 revision；旧键 {-1,0} → 0；新键不被旧键覆盖；`(0,0)` → 0 即撤销后不复活）；
**变异反证**：把纯函数里 `legacyVersionCode > 0` 的返回改成 0 → 该用例判红（1 failed / BUILD FAILED），回滚后全绿。
**写用例的教训**——初版这条用例写成 `for (legacy in listOf(1,42,100,999)) { assertTrue(legacy > 0) }`，
断言的是**字面量**、从未调用迁移逻辑，是恒真断言，却顶着一个「keeps any consenting user」的名字。独立验收者当场指出。
此类断言比没有用例更危险：它制造「已覆盖」的错觉。**凡用例名声称某行为，就必须真的驱动那段代码**；
提取纯函数是让 Android 依赖重的逻辑可被真值驱动的最省做法。
另一条固化下来的判据——清洁面：`decision`/`isGranted`/`state` 的源码里**不得再出现 `BuildConfig.VERSION_CODE`**（静态契约用例钉死），
否则等价于把旧缺陷改回来。
为什么值得记——① 「绑定版本号」看起来是安全加固（升级后重新确认），实际是**把安全门做成了用户可感知的骚扰**，
结果用户学会无脑点同意，安全意图反被稀释；② 持久化键的语义变更必须同时处理**老数据的迁移方向**，
而迁移的职责是「保住既有的合法状态」，不是「用新规则重判历史」；③ 注释里写「无需迁移」往往是缺陷的自我确认。

288. **#0.14.7-浏览器 controller 同步 require gateway 缺模块：host 激活条件不能代替 browser 依赖供给条件**：
现场在同指纹且无快照事务的冷启动中记录 `require("@deepseek-ai/dsh-api-gateway/client") missed the module table`，
两个 controller 未激活。交接中「web-app 没有 gateway 行，所以补 insert」的推断不成立：web-app 继承 base，base 已有唯一 typert-gateway。
Registry 只读取 fiber 存在的行；构造供给方 fiber 未构造而消费者已构造的时序，真实 Registry fixture 的图确实漏掉 gateway，combo factory 同步 require 失败。
修法：既有 client-registry-scan-C4 增补 G1，仅对未 disabled 的 gateway 及其 typert-registry / client-connection 三个 Loader 行解除 browser 元数据扫描的 host fiber 前提。
保留四个 controller、唯一 host 行、gateway browser 的 inject 依赖，其它 pending 包继续不进图；disabled/移除仍从实时 Loader 集合消失。
反证：gateway-client-source-g1.test.mjs 旧图 factory require 失败、新图四个 controller factory 成功，并验证排序、禁用/恢复和 C4 旧树增量升级幂等。
产物门禁保留C4主marker，并另强制requiredMarkers中的G1；单因素去掉G1注释后整个旧字节产物检查只出现这一项红。build-apk只注入插件，改引擎补丁必须先重建build-snapshot，不能沿用缓存快照。
该机制反证已通过；具体真机哪条 host 激活分支触发漏项仍未证明。最终源码 APK 的升级与冷启动三层验收由版本收口记录承载。

289. **#0.14.7-模型列表高度反馈导致白条与双态抖动**：
用户实操取证884条样本证实：键盘展开后max-height归零、绘制高度只剩8px；视口/触发按钮位置不变时菜单仍在258/284px限高之间交替。
真因：guard把已平移、已限高的菜单bottom重新用于高度上限，同时将topShift加入visibleBottom，混用坐标系；上游scroll定位又读取变化后的offsetHeight。
修法：body portal以aria-controls关联的触发按钮top减8px作锚点，高度直接由锚点、顶栏与真实可视区决定；写限高后测实际高度，再算相对上游位置的绝对平移；可视区不可测仍跳过纵向钳制。
源码反证：恢复“用菜单bottom作锚点”后新用例判红；覆盖现场二周期、白条恢复、IME视口过程及高内容重复测量。设备及最终APK结论见版本收口记录，不以单测冒充通过。
完整AVD补充：模型超过4个才出现二级搜索框，必须点菜单内搜索框唤起真实底部键盘。81模型/inset299px时，SN-1-14内部滚动后上游inline top从325改为88，旧shift=-237未同步重算，最终top=-149。只监听scroll/resize不足：仅对controlled模型portal监听上游top/left/width/height，在MutationObserver微任务中重新定位，忽略自身CSS变量，关闭/卸载取消观察。撤掉定位调用的反证精确重现-149，菜单37用例通过；SN-1-15在AVD同81模型/299px键盘下，内部列表及页面上下原生滚动、搜索清空、重新展开全部通过，连续帧无越界。证据见协调仓final-acceptance/0.14.7/evidence/model-SN15-final/。
只读dsh checkout的旧ModelSelect没有搜索框，不能代替当前APK安装模块；安装产物代码与用户真实操作为该问题的现状证据。

290. **#0.14.7-touchstart才设置touch-action不能挽救当前手势**：
旧task11在touchstart改触点style，浏览器已经决定该序列的默认手势，不能靠随后样式修改取消原生滚动。祖先的touch-action也参与交集，旧“不继承所以祖先无效”解释错误。
修法：手机frame预先生效pan-y pinch-zoom，实际横向溢出容器标记为auto例外，保留代码块/横表原生横滚；纵向达到8px后本序列退出，快甩结算不能绕过方向门控。
手势之外更新横向溢出标记，预览style更新不触发全树尺寸扫描。单测与变异反证见版本收口记录；真实触摸跟手、斜向、原生纵横滚动仍需最终APK三层验收。
依据：W3C Pointer Events 2 touch-action规范（https://www.w3.org/TR/pointerevents2/#the-touch-action-css-property）。

291. **0.14.7追加交互：横滚扫描与菜单边界透传**：SN15语义开合/菜单几何通过不能证明时序与边界。真机22触摸发现列表到边界后背景/IME变化；MuMu独立CPU采样约9秒中全frame refreshSurfaces约2.8秒。只收集变化子树，触点活动期间不量尺寸，释放后增量更新，并先过滤overflow再读宽度；对实际模型.scrollable设置overscroll-behavior-y:none。后台任务绝对定位ul会被折叠顶栏overflow裁切，需按真实aria-label提升fixed并保留React树。会话切换需在capture阶段识别data-row-key/aria-selected，先拦自动focus再等待真正选中后收起；只在bubble阶段处理会漏掉React同步提交。候选707单测通过，设备及新APK结果见协调仓followup证据，未验不写PASS。

292. **团队重启反馈与前台服务ANR**：用户报告启用团队重启失败，AVD记录boot-budget-exceeded与独立的ForegroundService未及时提升/输入分发ANR；系统旧ANR弹窗可以遮住已健康的WebView，因此CDPframe=true不能当真人可用。EngineService.onCreate应先startForeground再偏好/manager初始化，启动请求排队在当前Activity生命周期回调结束后发出，重复请求合并并重查关闭/销毁状态；不改90秒预算来隐藏错误。真实团队任务在MuMu生成2成员/1共享任务/1后台任务并交叉核验1468，证明该场景工具与UI可用，不能覆盖arm64重启失败。候选Kotlin与新包冷启动尚待收口。

293. **0.14.7 启动 CAS 等待者被误判为进程死亡**：SN16 AVD 单独运行第2次冷启动最终页面69条、团队入口与前台服务健康且无应用ANR，却新增process-died-during-boot，t_boot_start/listen均为-1，日志头是正常native fallback。
EngineManager的Process已为companion共享，CAS也只允许一个winner spawn；缺陷是loser在STARTING被占时直接返回true，Activity随即拿进程句柄尚未发布的窗口当DEAD并写失败、触发恢复。STARTING持有期间的pre-spawn修复/环境准备可放大该窗口；不是两manager各持有一个不同Process。
最小修法给Activity独立engineBootMayContinue观察，按STARTING→process→STARTING→process顺序读取，覆盖winner发布Process再释放CAS及一次读取期间完整的CAS acquire/publish/release。watchdog/归属仍用原engineProcessAlive，STARTING不能冒充进程所有权。
两处Activity死亡判据使用新观察；90s预算、真实退出、失败释放及预算终态落盘保留，预算文案同时覆盖尚在准备的请求。
EngineBootContinuationTest用latch驱动真实观察函数：winner持CAS但无进程时loser等待，发布后继续，真实退出或失败释放后停止；另精确冻结第一次process旧读，迫使winner在中间完成publish/clear，再验证最后重读不会误判。单测与最终SN17 APK三层证据由统一收口记录承载，不把最终页面恢复健康改写为原失败通过。

294. **`node --test <目录>` 在 Node 24 上按 CJS 解析并失败：门禁写对了、命令写错了（0.14.7 webpages PR #360 合并后 CI 实锤）**：新增的 `pages` 工作流在「资产名与 URL 拼接门禁」一步直接红，报 `Error: Cannot find module '/home/runner/work/dsh-mobile-apk/dsh-mobile-apk/webpages/tests'` + `code: MODULE_NOT_FOUND`，25 个用例一个都没跑。
   **为什么本地没发现**：开发期在本地跑的是**显式文件路径** `node --test webpages/tests/release-url.test.mjs`（25 项全绿），而提交进工作流的是**目录** `node --test webpages/tests/`。两条命令不同形，本地绿证明不了 CI 绿——**门禁的调用形态本身没有被测过**。
   **真因**：`node --test` 的路径参数在 Node 24 上不展开目录；传目录时该参数被当成 CJS 模块说明符去解析，于是报「找不到模块」而不是「没有测试」。加不加结尾斜杠都一样失败（实测两者 `ℹ fail 1`）。
   **修法**：给 glob 并加引号，让 node 自己展开——`node --test "webpages/tests/*.test.mjs"`。不要把展开交给 shell（`sh` 与 `pwsh` 行为不同，且无匹配时字面量透传会再次变成「找不到模块」）。
   **判据（可判红，两条都实测过）**：① 新形态 `node --test "webpages/tests/*.test.mjs"` 必须 `ℹ tests 25 / pass 25 / fail 0`、exit 0；② 反证——旧形态 `node --test webpages/tests` 必须仍然 `ℹ fail 1`、exit 1。只验 ① 不验 ② 就无法区分「修好了」与「这条断言本来就跑不到」。

295. **发布页架构识别在真机上判"未能识别"、PC 上却正常：只取 architecture 不取 bitness 的浏览器把信号丢光了（0.14.7 webpages 线上反馈 + 本轮实修）**
    **现象**：Android 16 上用夸克浏览器与 H 浏览器打开发布页，均提示"未能识别设备架构"；同一页面在 PC 上能正常识别为 x86_64。
    **真因（两处，都会把真机推给"未知"）**：① 这些 Chromium 系内核的 `navigator.userAgentData.getHighEntropyValues(["architecture","bitness"])` 常**只返回 architecture，bitness 为空**，而旧实现用 `arch === "arm" && bitness === "64"` 才算数，空 bitness 一路落到"无线索"；② reduced UA 不含架构 token 且 `platform` 只有 `"Linux"` 时，旧实现同样判 unknown。PC 端因为 arch=x86 + bitness=64 齐全而正常——**"PC 能认、手机不能认"正是该缺陷的可识别特征**。
    **修法**：① architecture 有值但 bitness 缺失时不再丢弃信号，`arm` -> arm64(`likely`)、`x86` -> x86_64(`likely`)，保留用户的"换另一个架构"出口；② `platform="Linux"` 且无架构线索时按主流机型兜底 arm64(`likely`)（Windows/macOS 不会是 `Linux`，真 Linux 桌面几乎必带 x86_64/aarch64）；③ 补零号规则——**桌面系统一律判 unknown**，见下条。
    **判据（可判红）**：① `{architecture:"arm",bitness:""}` 必须为 arm64/`likely`，而 `{architecture:"arm",bitness:"32"}` 必须仍为 `unsupported`（兜底不得放宽确定性结论）；② `{platform:"Linux",ua:"...Android 16..."}` 必须 arm64/`likely`；③ 反证：`{platform:"FreeBSD",ua:"...(X11; FreeBSD)"}` 仍须 unknown，证明兜底不外溢。

296. **同一发布页把 Windows 访客判成 x86_64 并推模拟器专用包：PC 访客要装的是手机，手机的架构在 PC 上无从得知（0.14.7 本轮发现，与 295 同源）**
    **现象**：Windows Chrome 打开发布页显示"已识别设备架构：x86_64"并给出 x86_64 安装包——而 x86_64 包是给 **MuMu 等模拟器**用的，真机是 arm64。
    **真因**：Windows Chrome 的 UA 含 `Win64; x64`，命中字符串探测的 x86_64 规则。判定逻辑默认"访问者就是要在这台设备上装"，而 PC 访客要装的是**另一台设备（手机）**。
    **修法**：新增零号规则，`platform`/`ua` 命中 `windows nt|win32|win64|macintosh|mac os x|macintel|cros` 一律判 `unknown`，界面改为"请选择设备架构"+两个选项。**关键细节**：MuMu 等模拟器**内部浏览器**是 Android UA，不走这一支，其架构由 `userAgentData` 的 `architecture=x86` 决定 —— 故结构化字段必须**优先于** UA 兜底，否则模拟器会被兜底成 arm64（错）。
    **判据（可判红）**：① `{platform:"Win32",ua:"...Win64; x64..."}` 必须 abi=null/`unknown`；② 即使 `{architecture:"x86",bitness:"64",platform:"Win32"}` 也必须 unknown（那是 PC 的架构，不是手机的）；③ 反证：`{architecture:"x86",bitness:"",platform:"Linux",ua:"...Android..."}` 必须 x86_64（证明模拟器路径未被桌面规则误伤）。

297. **发布页 robots.txt 声明了一个从不存在的 sitemap.xml：站点自己给自己制造坏信号（0.14.7 本轮 SEO 核查发现）**
    **现象**：`/dsh-mobile-apk/robots.txt` 返回 200 且含 `Sitemap: https://kelai141.github.io/dsh-mobile-apk/sitemap.xml`，但该 sitemap 请求 **404**——`build.mjs` 只生成 robots.txt，从未生成 sitemap.xml。
    **真因**：robots 与 sitemap 由两处分别维护（前者硬编码在构建脚本里，后者根本不存在），缺少"声明即产出"的约束。
    **修法**：同一次构建同时产出两者，并加门禁守住"robots 声明的 sitemap 必须由构建产出"。另补 JSON-LD / canonical / OG / robots meta 与四段不依赖 JS 的静态正文。
    **判据**：构建产物必须同时含 `robots.txt` 与 `sitemap.xml`；门禁用例断言 build.mjs 里出现 sitemap 产出与 `Sitemap:` 声明。**注意自证陷阱**：JSON-LD 的 `downloadUrl` 只声明**确有其资产**的 URL——声明一个 404 比不声明更糟（与坑 172 同源的"名字对不对"问题）。
    **宿主限制（如实记，非缺陷）**：`kelai141.github.io/robots.txt` 不存在，项目站**无法**从上层目录声明 sitemap；这是 GitHub Pages 项目站的固有形态，不影响站点自身 robots/sitemap 可访问。
   **教训**：门禁脚本改完，必须**用工作流里逐字一致的那条命令**本地复验一次，而不是用等价的手工命令。这个坑与「门禁必须被门禁测试」同源。

298. **Release-page data must retain its schema across refresh and offline builds (#364-#366).** The API exposes tag_name/published_at, while the persisted seed uses tag/publishedAt and ABI-indexed checksums. Re-normalizing a seed as an API response broke offline builds, and rendering the checksum map as a scalar displayed [object Object]. The build now validates each source representation and preserves valid seed checksums; the app selects the current ABI digest and reports missing values. Publication uses release/published and checks out the default branch, because completion of the APK workflow only creates a draft. Regression coverage executes offline and refresh round-trips, the actual app with ABI switching/missing hashes, and the workflow contract. Node 24: 35 tests passed; a live Chromium session confirmed both real release digests.

299. **TAR EOF does not certify XZ stream integrity (#359).** The decoder probe stopped at TAR end markers, so a long padded archive could hide a corrupt or truncated XZ footer beyond the bytes requested by the TAR reader. Closing either stream does not drain it. The production probe now reads the remaining XZ stream to EOF before reporting success. Runtime self-tests cover valid padding and both footer failures (14 checks); an installed APK's 150,009,840-byte snapshot also decoded successfully with the declared decoder versions. Device WebView regression passed in portrait and landscape; no APK or runtime extraction behavior is changed by this build-time gate correction.

300. **Touch reorder cancellation must settle the upstream owner (#357/#358).** A second finger or touchcancel previously cleared only local flags; an unmatched touchend could still drop on the previous target. Because upstream dragend commits its last hover, cancellation now flushes a source-row drop through upstream's no-op path before dragend. Synthetic phases use ReactDOM flushSync, DataTransfer types satisfy the global file-drop handler, and competing trusted Android HTML drag/context-menu defaults are suppressed while this adapter owns the row. Real AVD testing exposed both global transfer metadata and native drag competition after the initial React tests passed. Regression: 713 UI tests, successful build, real catalog cancellation with unchanged order, a subsequent successful reorder, persisted order after reload, and native ADB reorder. The browser-stage lease handle is typed as a numeric window timer so Node ambient timer declarations do not break compilation. Evidence applies to the hot-pushed runtime, not a final release APK.

301. **线路探针把 403 当成"最快线路"：no-cors 拿到的是不透明响应，读不到状态码（0.14.7 发布页线上故障，本轮实修）**
    **现象**：发布页自动选中 `gh-proxy.com` 作为默认线路并显示最快，但用户点"下载"拿到的是错误页而非 APK。该镜像对 MANIFEST 与 APK **均返回 403**（连测三次稳定复现），其余三条线路 302/200 正常。
    **真因**：探针用 `fetch(url, {mode:'no-cors'})`，而 **no-cors 返回的是不透明响应（`type:'opaque'`、`status:0`），读不到状态码**——403 与 200 在探针眼里完全等价。雪上加霜的是 **403 比 200 回得更快**（实测 284ms vs 605ms），于是死线不仅没被判死，还每次都被排成第一名。探针只测了"有没有响应"，没测"响应是不是可用"。
    **修法**：**判活与测速分离**。判活改用 `<script>` 标签——它对 HTTP 错误状态可靠触发 `onerror`、对 2xx 触发 `onload`，且不受 CORS 限制（CORS 模式实测只有 gh-proxy.com 有 `Access-Control-Allow-Origin`，等于只有死线可读，方向完全相反）。测速仍用 no-cors 但打**真实资产** URL，到响应头即 `abort`。死线按钮置 `disabled` 并显示"不可用"，当前线路被判死时自动换走。
    **判据（可判红）**：① 实测四条线路，`<script>` 对 gh-proxy.com 必须 `error`、其余三条 `loaded`；② **反证**：对不存在的版本（`v0.0.0-nope`）必须**四条全 `error`**，证明判据不是恒判活；③ 受控负控：把判活改回 `no-cors fetch` 必须判红。
    **注意**：`<script>` 判活**会真正加载响应体**，所以靶必须是小文件（MANIFEST 约 1.4 KB）；换成 APK 就是 150 MB。

302. **`redirect:'manual'` 在 `fetch` 下全线抛 TypeError，不能当作探测手段（0.14.7 本轮实测）**
    **现象**：想用 `fetch(url,{mode:'no-cors',redirect:'manual'})` 借 `type:'opaqueredirect'` 区分重定向与 403，结果四条线路**全部立即抛 `TypeError`**（0ms）。
    **真因**：`redirect:'manual'` 与 `no-cors`/`cors` 的组合在 Chromium 下不产出可用的 `opaqueredirect` 响应（本站四条线路均走重定向）。`cors+manual`、`cors+follow` 同理。
    **修法**：不依赖该组合；判活走 `<script>`（见 301）。
    **判据**：同一次实测里 `redirect:'manual'` 的四条线路必须全为 `TypeError`，而 `<script>` 判活能得到"三活一死"的**区分性**结果——这才是可用判据。

303. **`ms=0` 被当成"最快"：未测到速度的线路排序第一（0.14.7 本轮自引入并自测出）**
    **现象**：加了"测速失败回退 `ms:0`"后，未测到速度的线路会被排到所有有效测量**之前**。
    **真因**：排序直接写 `sort((a,b)=>a.ms-b.ms)`，而 `0` 是最小的合法数值，语义上却表示"没有数据"。**另有隐藏的第二处**：`runProbe` 内部写缓存时也在按 raw ms 排序，同样中招。
    **修法**：集中到 `rankBySpeed()`，`ms<=0` 一律映射为 `Number.POSITIVE_INFINITY` 排到最后；调用点（3 处）全部改走它。
    **判据（可判红）**：受控负控——只把**其中一处**改回 raw sort，必须判红。**这条负控抓到过真实的判据缺口**：最初的门禁只断言 `rankBySpeed` 存在，改回 raw sort 后仍全绿；补上"调用点必须走 rankBySpeed"与"全文不得出现 raw ms 排序"才判红。

304. **门禁在带注释的源码上做全文正则匹配，会把自己的说明文字判红（0.14.7 本轮踩中）**
    **现象**：新加的判据断言 `app.js` 里不得出现 `mode:'no-cors'` 的健康检查，结果**永远判红**——因为源码注释里为解释"为什么不用 no-cors"必然写了这个写法。
    **真因**：正则跑在**含注释的全文**上，把文档当代码。
    **修法**：先剥离注释再断言（块注释与行注释），并把断言范围收窄到目标函数体（`probeMirror`）而非全文。
    **判据**：同一条测试里补一条**受控正控**——`measureSpeed` 里**确实应存在** `fetch(`，证明"剥离注释 + 收窄函数体"的匹配逻辑真的能命中代码而不是恒不命中。

305. **极简 DOM 环境会把全部线路误判为不可用：把"未探测"当成"探测失败"（外部 PR #372 的门禁暴露）**
    **现象**：新增的 `<script>` 判活让外部 PR #372 的 DOM shim 用例失败——`document.head` 为 `undefined`，`appendChild` 抛 `TypeError`，四条线路全部被判死。
    **真因**：判活函数假定 `document.head` 存在；失败与"没有探测能力"没有区分，统一落到 `null`（=不可用）。
    **修法**：加 `canProbe()` 能力自检；无能力时返回 `{unprobed:true}`，`runProbe` 见"全部未探测"则**不标死线、不排序、不写缓存**，并让点击兜底直接放行。
    **判据（可判红）**：无 `document.head` 的环境下必须得到 `dead:[]`（而不是四条全死）；受控负控——去掉 `unprobed` 分支必须判红。
    **教训**：探测类代码必须显式区分**三种**状态——可达 / 明确不可达 / **无法判定**。把第三种混进第二种，会把"我不知道"升级成"它坏了"，进而把全部选项禁用。

306. **用 read 的分页结果做整文件重写会静默截断文件（本轮真实事故）**
    **现象**：对 343 KB / 1511 行的 `gotchas.md` 追加条目时，用 `read` 取回的内容拼回整文件再 `write`，文件被截成 51 KB / 144 行，**1570 行历史条目丢失**（`git diff --stat` 显示 1570 deletions）。
    **真因**：`read` 对长文件**分页返回**（默认上限），把当页内容当作全文写回 = 用部分覆盖整体。
    **修法**：长文件一律用**定向编辑**追加（以文末唯一片段作锚点），不要 `read` 全文再 `write`；发现截断立即 `git checkout -- <file>` 复原再重做。
    **判据**：写后必须核对 `git diff --stat` 的删除行数与文件字节数，删除数异常大即已截断。

307. **子仓镜像用 robocopy /MIR 打到有未提交改动的主工作树 = 真实丢数据风险（本次无损失，但属侥幸）**：

现象：改 `dsh-client-ui-responsive` 要镜像到 `dsh-mobile-apk/<同名目录>`（铁律 5）。我直接对 apk 主工作树跑
`robocopy <干净worktree>\src <apk主树>\src /MIR`，而该主工作树有 97 项未提交改动，且我的 worktree 基于 `origin/main`、
**不含**用户那些未跟踪的在途文件。`/MIR` 的语义是「让目标与源完全一致」，会删除目标端独有文件。

真因：`/MIR` 不带「只增不删」语义，而镜像源（干净 worktree）是目标（在途工作树）的**子集**。
本次未丢数据只是因为在途工作此前已同步进 apk 主树、两边内容恰好一致，`/MIR` 成了空操作。

取证（判定「有没有丢」的正确方法，不能只看 mtime）：
- `git -C apk status --porcelain -- <子仓>` 数删除条目（本次 0）；
- 逐个 `git hash-object` 比对「coord 子仓未跟踪文件」与「apk 主树同名文件」（本次 12/12 存在且同内容）；
- 单看 mtime 会误判：robocopy 对内容相同的文件也刷新时间戳（`sidebar-reorder.ts` 即此情形，字节与 `origin/main` 一致）。

正确做法：镜像前先 `git -C apk status --porcelain` 确认目标干净；不干净时改用**只复制改动文件的显式清单**
（本次子仓恰好 5 个文件），或先把目标在途工作提交/存档再 `/MIR`。

308. **不要用 read 得到的文本回写大文件（截断即毁档）**：

现象：为给 `docs/AGENTS/gotchas.md`（当时 1721 行 / 340 KB）追加一条坑，我用 `read` 读全文再 `write` 回写，
结果文件变成 202 行——`read` 的返回有行数与字节上限，超出部分被静默截断，回写等于用截断内容覆盖原档。

真因：`read` 是**有界视图**（offset/limit + 输出上限），不是无损取全文的手段；`write` 则是**全量替换**。
把二者配合使用，等于把「有界读」当成了「无损读」。

正确做法：
- 追加一段文本用 `Add-Content`（不读全文、不回写）；
- 需要精确字节时用 `git cat-file blob <rev>:<path>` 取权威内容，再按目标行尾（本仓该文件是 LF）拼接；
- 大文件改动一律避免「read 全文 → write 全文」这一组合。

本次恢复来源：`origin/main` 的该文件（1792 行，比被毁版本更完整），307/308 条按 LF 追加。

309. **已合入源仓的剪贴板修复必须同步 APK 镜像（2026-10-15）**：host-web-compat #18 已修复 WebView 异步剪贴板拒绝后静默退出的问题，但 APK 镜像仍是 0.1.13，云端会继续注入旧实现。独立同步 0392ef0 的五个文件及 0.1.14 版本，保留原生 writeText → Android 桥 → execCommand 的回落链；三条均失败时给回执。新增 smoke 同时覆盖旧行为负控、精确文本、无桥回落和全部失败。主题归属变更另外交付，避免混入本镜像 PR。

311. **宽表格只在 hover 后启用横向滚动，会让手机首触点被侧栏接管（2026-10-15）**：

现象：四列以上 Markdown 表格的说明被挤成高行，横滑时误开右栏。上游 `.md-table-wide` 静止态为 `overflow-x:hidden`，侧栏仲裁只识别 `auto/scroll`，触屏没有鼠标 hover；同时单元格 `30vw` 上限过窄。移动端适配以稳定 hook 常驻 `overflow-x:auto`，表格及其后代预设 `touch-action:auto`，按内容分配列宽，保留 100px 最小内容宽和不超过 240px 的内容上限，不缩字号。普通小表格与桌面宽屏鼠标模式保留上游行为。

验证：`tests/sidebar-gestures.spec.ts` 覆盖旧样式负控、流式插入后首触点不抢手势、表格外侧栏仍能展开。jsdom 不证明原生滚动与布局，必须另附 WebView/CDP、ADB 两方向证据。开发期热推不能代替发版 APK 的最终验收。
312. **0.14.8 安全模式重启「点了没反应、过几分钟又能跑」= 刷新窗口内的启动请求被静默丢弃（本轮实修，L2）**：

定位报告 §2.3/§2.5 确证缺陷**不在**安全模式本身（SafeMode 零碰指纹），而在刷新窗口内启动请求的**零回执**。三条真因缺一条都解释不全：

① `EngineStartFlow.start()` 抢世代所有权失败时直接 `val token = flowOwnership.begin() ?: return` —— 而工厂刷新在**同一个世代里同步跑**、`finish(token)` 只在启动线程 finally 执行 ⇒ 刷新期间 `begin()` 恒返回 null ⇒ 任何再次进入的启动请求不 spawn、不改相位、不落盘。且 `begin()` 返回 null 的**两种原因**（destroyed / running）被并成同一个 return，「被并发让行」与「生命周期终结」分不清，`destroyed` 时还会白等。

② `refreshSnapshotInternal` 把「另一条事务在飞」记成**自己的失败**（`lastRefreshFailure = IllegalStateException(...)` + 失败账本），而同一堵墙上另两处早已是对的：`startEngine` 返回 true 让行、`invalidateSnapshotFreshness` 返回 false 让行。全仓只此一处口径不一致。后果不止日志难看：纯并发争用会喂出「同一份快照连续失败达阈」，让 `shouldDegradeRefresh` 此后**永久跳过刷新**。

③ 成功面只写 `LogCollector.log`，而采集器受 `DevLogPrefs` 门控、默认关闭 ⇒ 用户诊断包里 0 条安全模式痕迹的直接原因。

修法：`start()`/`restart()` 拿到 null 时按 `destroyed`（不启动、不留痕）/ `running`（`writeBootFail` **进 boot-fail.log** + 有界等待后自动续跑）**分开**处置；`performSafeModeRestart` 在**停旧引擎之前**先判事务——先停会让用户白等 8-12 分钟没有引擎，那正是社区现象本身；事务在场则如实相位 + 等收口（`snapshot-transaction-wait`），收口后再先停后启。成功面补 `stage=safe-mode-restart-started`，与既有四个失败 stage 组成两面对照。`refreshSnapshotInternal` 新增 `lastRefreshDeferred` 与失败语义分开，被让行不进账本。

**判据选择（关键）**：跨进程真源用**事务 journal 文件**（`SnapshotTransaction.readMarker(filesDir) != null`）而不是本 Activity 实例的内存态——MainActivity 未声明 `launchMode`，新实例会绕过 `flowOwnership.running`。

**两处易漏的推论**：① 续跑必须**同时**等「事务收口」与「世代所有权空出来」——只等事务会在所有权还没释放时续跑一次，又撞回同一行，等于把静默丢弃换成忙等；② 等待必须有界，否则刷新卡死时把用户无限挂在中间态。

文案：新增 `snapshotTransactionWaitText` 纯函数，**刻意不属于** `safeModeRestartHint` 取值域（后者是 `SafeModeRestartDecision` 四值枚举的穷尽 when，扩枚举等于把修并发缺陷与改既有判定契约混进一个改动）；放行面旧文案「旧引擎已停」改为不预设（事务在场时旧引擎确实还没停）。D3 判据点名的「已就绪/启动完成」类词一个都不出现。

313. **subagent/循环里做「3 路合并」前，先确认工作树的分叉基线：过期工作树会把已合入的上游改动整体回退（本轮实修踩到）**：

现象：`git diff 5fdcf62 -- <仅两个源文件>` 显示的工作树内容比 `origin/main` **旧**——工作树缺 PR #373 的自适应探针、#387 的剪贴板镜像。若直接 `git add` 这两个文件提交，PR 会静默**删掉** main 上已经落地的 195 行改动（`git diff --stat origin/main` 显示 `EngineManager.kt | 112 +++----`，其中 80 行是删除），而本地门禁此时还会**假红**（`check-code-map` 报 `react-dom.d.ts` 未被覆盖——该文件在 main 上已被覆盖，只是陈旧工作树里的执行地图还没有对应查点）。

判断与修法：
- 先跑 `git diff --stat <怀疑的基线> origin/main -- <你要改的文件>`：非空即说明工作树落后，**不要**基于它提交。
- 正确姿势是**新开一个 `origin/main` 的 worktree**（`git worktree add <dir> -b <branch> origin/main`），把本次改动作为补丁**3 路合并**过去：`git diff <陈旧基线> -- <我的文件> > my.patch` 然后 `git apply -3 my.patch`。3 路合并会以上游为底、只叠加我的 hunk，冲突时显式停下而不是静默回退。
- 合并后必须自查两条：`git diff <baseline> origin/main` 里的上游特征串仍在场（本次是 `nextListenProbeDelayMs`）；`git diff origin/main -U0` 的删除行**只应**是你有意改的（本次恰好 8 行，逐行可读）。
- 同理：陈旧工作树上的门禁红/绿都不可信，必须在 `origin/main` 的 worktree 上重跑才能作为证据。
- **同一坑的第二次显形（文档侧）**：表格类文档按「第 N 行的位置」插入新行时，锚点若取自陈旧工作树，行会插到目标基线里完全不同的位置。本轮把症状索引的新条目插到了 `3.` 与 `4.` 之间却写着编号 `7.`（序列变成 `1,2,3,7,4,5,6`）。**规则：按位置插入的锚点必须取自目标基线**（用 `git show origin/main:<path>` 或干净 worktree 的读取结果），插入后自查该组序号连续无重号 —— `check-code-map.mjs` 不校验这种编号，门禁绿替代不了自查。

310. **WebView 算法深色会把手动浅色再次压黑，偏好按钮却仍正确**：

系统深色下选择浅色，CDP 显示 `color-scheme: light`、body 无 `data-ds-dark-theme`、computed background 为白色，但设备截图仍是黑底。原因是 baseline 对引擎 UI 开启了 `algorithmicDarkeningAllowed=true`（旧 provider 为 `FORCE_DARK_AUTO`），与上游主题服务形成二次配色。不能把截图发黑直接归因于设置持久化回滚。引擎页声明 `appOwnsTheme=true`，新旧 provider 都关闭算法改色；系统深浅仍由 ThemeBridge 交给上游主题服务。隔离浏览器保留既有策略。验收要同时比对选中偏好、DOM 状态与真实截图。

同轮还发现 early bridge 在 UI 挂载后继续写 html 的 color-scheme，系统切换会让手动偏好与 UA scheme 分裂。桥现在只在空 root 启动期写底色，挂载后只报告 MQL，由 presenter 独占配色；删除守卫的双模式反证必须判红。

314. **主题里的 navigationBarColor 就是「底部栏没有沉浸」的那条色带（issue #392，本轮实修）**：

现象：屏幕最底部有一条色带，与应用底栏不衔接，用户报「没有做 edge-to-edge」。

真因：壳侧其实**已经**做了 `WindowCompat.setDecorFitsSystemWindows(false)`（内容确实铺到了物理底边），
但四份 `res/values*/themes.xml` 把 `android:navigationBarColor` 钉成 `@color/ds_bg`——夜色下是纯黑
`#000000`，而页面画布是 `#151517`。系统于是在最底那段涂自己的颜色。

**判据口径（本条踩过坑，务必照后面写）**：截图本身**不足以定案**。主题里
`android:windowBackground` 也是 `@color/ds_bg`，夜色同为 `#000000`，所以「最底一段纯黑且竖直
恒定」在两种假设下都成立：①系统导航条涂色；②页面没画到那一段、露出窗口底色。
本轮一度直接用截图推出「⇒ 是系统涂的条」，属过度推断，且把「截图 54px」与「模拟器 inset 63px」
并列却没给截图设备与 density，不可复算——该判据已作废。

**定案只能靠设备层 A/B（同设备、同入口，只换 APK）**。本轮实测（模拟器 Medium_Phone，
1080x2400，**420dpi**，**手势条**形态即 `navigation_mode=0` 且 overlay 为 `navbar.gestural`，
导航条 inset `frame=[0,2337][1080,2400]` 高 63px，夜色模式）：

- 改前：y2337-2399（恰为 inset 区间）三列采样恒 `(0,0,0)`；其上 y2336 是 `(10,10,11)`。
- 改后：同一区间变为 `(10,10,11)`，与页面画布一致。

这条 A/B 顺带解掉了上面的二义性：若页面本就没画到该段，改透明后那里只会露出窗口底色
`(0,0,0)`；实际变成页面画布色 `(10,10,11)` ⇒ 页面本就铺到物理底边，原色带确系系统涂的。

修法：导航条透明（`@android:color/transparent`）+ Android 10+ 关 `window.isNavigationBarContrastEnforced`
（不关的话手势条背后仍会被系统叠一层 scrim，透出来的仍不是页面色）。避让仍由壳侧下发的
`--dsh-android-system-bottom` 承担，两者互不替代。

验证口径：改四份主题任一份回 `@color/ds_bg`，`ImmersiveBottomBarContractTest` 必红（阴性对照）。
**不要**只改 values-night——四份变体（values / values-v27 / values-night / values-night-v27）都要改，
少一份就会在对应 ROM 上照旧露色带。

CDP 层交叉读数（同设备）：页面 `visualViewport.height=914.29`、`innerHeight=914`，
而 2400 / 2.625 = 914.3 ⇒ 布局视口已铺满到物理底边；`--dsh-android-system-bottom=32px`
仍正常下发。这三条与设备层像素读数互证：页面铺到底，且壳侧仍在给避让量。

315. **把「官方管理器包名」当成 Shizuku 能力的唯一事实 = 把分支实现（Stellar 等）判成「未检测到」（源码实证 + 用户报告）**：

现象：用户装的是 Shizuku 的深度定制分支 Stellar（管理器包 `roro.stellar.manager`，内置 Shizuku 兼容层），
Stellar 在跑、兼容层正常，本应用却在设置页与工具面一律报 `shizuku-absent`「未检测到 Shizuku」，
虚拟屏与特权 shell 全不可用；换成官方 Shizuku 立刻可用。用户口径：「只认 Shizuku，不认分支」。

真因：`ShizukuTransport.installed()` 用 `getPackageInfo("moe.shizuku.privileged.api")` 当事实判定，
且 `status()` 在 `installed == false` 时**先短路返回** `shizuku-absent`——同一函数第 196 行已经算出来的
`Shizuku.pingBinder()`（唯一能证明服务真的在跑的面）根本没机会被读到；`kickBind()`/`ensureBound()` 的守卫
同样按 `installed` 早退，连后台补绑都不会发生。而 Shizuku 分支实现经兼容层提供同一套 API
（pingBinder/getVersion/getUid/checkSelfPermission/requestPermission/addUserService），只是**不安装那个包名的 APK**；
`Shizuku.requestPermission()` 走 binder（api 13.1.5 `Shizuku.java`），binder 由服务端经
`moe.shizuku.api.action.BINDER_RECEIVED` 投递给客户端的 `ShizukuProvider`——两步都不依赖官方包名。

修法（0.14.8）：**能力门只看 `Shizuku.pingBinder()`（binder 连上即可用）**，包名彻底退出判据；
包名表（`ExternalLinks.SHIZUKU_MANAGER_PACKAGES`：官方 + `roro.stellar.manager`）只剩两个用途——
「把用户送到哪个管理器」（`openShizukuManager` 逐包尝试拉起）与「没连上时分流
`shizuku-absent` / `shizuku-not-running` 文案」。`ShizukuProbe` 同源。

判据（可判红）：`ExternalLinksTest.installedProbeUsesTheSharedManagerTableAndBinder`——
把判据改回官方包名裸查询、或删掉 binder 面，用例必红。

教训：**「某个包名装没装」是引导事实，不是能力事实**。能力判据要落在协议面（binder / 兼容 API 可达）上，
否则每来一个兼容实现或分支都要在代码里再登记一次，而登记永远滞后于分支的出现。

316. **Cordis 动态插件「拿到 fiber」不等于插件已经启用，失败的部分服务必须回收（Linux 宿主反证）**：

现象：只执行 `ctx.plugin(module, config)` 就报告 runtime 安装成功，会把等待依赖的 PENDING fiber 或异步初始化失败的 fiber 当成可用环境；初始化中途提供的服务也可能残留。

真因：Cordis `plugin()` 返回可等待的 fiber，调用本身只创建生命周期实例。`.await()`/thenable 完成后仍须确认 `FiberState.ACTIVE`，稳定的 PENDING 不代表已经执行插件。Context 本身也没有 `dispose()`，清理入口是所属 fiber 的 disposer。

修法：Linux pluginHost 等待真实 fiber 激活，拒绝非 ACTIVE；失败时 dispose 已创建的 fiber，显式卸载及宿主卸载同样等待 disposer。目录以 `DSH_FILES_DIR` 为根做 realpath 校验，不把外部发行资产或 `$HOME/.dsh` 当作在场事实。bootstrap/runtime 是我们自己的实验性内部插件，随应用放入内置（hard）插件目录但**默认不启用（存在 ≠ 启用）**；未启用（无 `linuxBootstrap` 服务）时 API 503 且设置入口不注册。

**0.15.0 追加（同一个坑的第二形态：把 fiber 包成普通对象会丢可等待性）**：`install` 要交出 bootstrap 要求的 `{manager}`，就得读激活作用域里的 `linuxRuntimeManager`，于是宿主把 fiber 适配成 `{state, dispose, get}` 的普通对象——普通对象**不可 await**，`await activation` 立刻返回，`state` 还在 PENDING，健康的异步 `apply()` 被误判成「did not become active」。修法：适配器保留 `ready`（承载 fiber 自身的 thenable 结算）并在 ACTIVE 判定前 await；`state` 用 getter 保持实时。适配器 `cordisScope` 由模块导出，`src/index.ts` 与单测共用同一份，避免「宿主能读到服务、测试读不到」的两侧漂移。

复验证据：`plugins/dsh-android-linux-env/test/linux-environment.test.mjs` 用真实 Cordis 跑异步服务提供/卸载，另注入启动异常和缺依赖反证，断言失败不能留下部分服务；在场用例覆盖平铺/版本化布局、越级目录名、外逃符号链接，以及「先激活 → 手工移除 → 在场转 false 且 install 失败关闭、运行中 scope 不被写回」这条不复活链。`install` 无 manager 时报 bootstrap 原文错误、`rollback` 释放作用域、以及「只有 install/uninstall 齐全才算 manager」各有用例。`settings.section` 的归属反证：`dsh-client-ui-slots` 对 list 槽重复 id 抛错，故壳侧同名分区已于 0.15.0 撤回（见 modules.md），未启用时无入口。

317. **引擎侧（Node/Cordis）没有反向通道调用壳侧 Kotlin —— 「让宿主提供原语」必须走客户端或新队列（Linux 资产 IO 实证）**：

现象：设计「引擎侧 bootstrap 需要宿主做下载/解包」时，直觉是「插件直接调 Kotlin 桥方法」。实际结构不支持这个方向：壳侧是**客户端**，长轮询引擎的 `/api/android/ui/pending`（`ControlPoller.kt:48` `BASE = http://127.0.0.1:3080`、`:101-113` 取 `{reqId,op,args}` 执行、`:138` 回投 `/api/android/ui/result`），路由由引擎侧 `registerControlRoutes` 注册（`plugins/dsh-android-bridge/src/control-queue.ts:345-369`）。`app/src/main` 全树**没有** `ServerSocket`/`HttpServer`，唯一直连是 WebView 的 `@JavascriptInterface`。

真因：那条队列**就是设备控制队列**，其策略要求 `danger-full-access`（`control-policy.ts:68`，`:84-87` 以「会话档位为 X，设备控制面要求 danger-full-access」拒绝）。把 Linux 资产下载挂上去 = 「装 Linux 必须先开设备控制档」，与用户「Linux 不是沙箱、不要只靠 danger-full-access」的要求相悖；而 `dsh-android-bridge` 对外只 `provide('androidPrivilege')`（`index.ts:1608`），没有任何「入队」可给第三方插件用。

修法：字节获取走**客户端触发**（页面 `@JavascriptInterface` → 宿主下载/校验/解包），不新增引擎→壳能力、不动镜像面的 `ControlProtocolV2.SUPPORTED_OPS` / `ControlOp`。另一条路（新增一条**非门禁**的资产队列）会引入一个「任何能访问引擎 localhost 的东西都可调用」的新特权原语，得不偿失。

复验证据：`app/src/test/java/com/dsharnessmobile/shell/LinuxAssetIOTest.kt`、`LinuxAssetPrepareTest.kt`（16 例）：来源面（http/非白名单主机/跨仓/latest 非版本化/带 query/多一段路径全部判红）、落点面（绝对路径/`..`/NUL）、摘要与字节数各自的负控、穿越与符号链接逃逸的「不得落地」断言、解压炸弹（条目数/单文件）判红、以及环境不在场/来源不合规时**在起线程之前**拒绝（连网络都不触达）。

318. **会话标题跑马灯的 scroll 会误取消长按拖动**：

现象：长标题会话长按后没有蓝色侧开接收区，短标题却能触发。CDP 事件轨迹显示，手指静止时标题后代连续发送 scroll，400ms 长按尚未达成就被清掉。

真因：侧栏拖动在 document capture 上把所有 scroll 都当成列表滚动。标题 hover 跑马灯也会横向滚动，其事件经同一路径到达，造成误取消。

修法：只在源行祖先容器实际滚动时取消待激活长按；忽略源行及后代的标题滚动。侧开落点先捕获会话身份，再结算排序，避免排序收尾重建节点后丢失打开动作。退出及卸载清除蓝区和动效计时器。

复验证据：`dsh-client-ui-responsive/tests/conversation-dock.spec.ts` 同时覆盖标题滚动不取消、祖先滚动取消、排序收尾移除源节点仍准确打开、提前删除源节点不打开。设备轨迹与热推结论见本轮 PR。

319. **旧 WebView 将自定义协议 URL 当作无 host 路径，子代理原生侧开被拒**：

现象：`new URL('dsh-resource://subagentchat/session/<child>?parent=<parent>&mode=continuable')` 在设备上给出空 hostname，pathname 带 `//subagentchat/`；原生 `subagentchat` 类型据此拒绝有效地址。模拟器上的普通侧开按钮也可复现。

修法：新增对话拖动入口使用自身的 conversation 资源格式，以明确前缀、编码后的路径和 URLSearchParams 解析直接父子地址，不依赖自定义协议的 hostname。子代理身份来自运行时目录，完整核对弹窗行序、层级和标签；身份不一致则不打开。保留原生子代理提供方，避免修改全局 URL 或服务方法。

触摸还须在长按前对会话与子代理行禁止原生文字选择及 HTML drag，否则 WebView 先发 touchcancel，JS 的 dragstart 拦截会来不及。只在 coarse pointer 下禁用这些原生行为，桌面鼠标原有排序不受影响。

复验证据：`dsh-client-ui-responsive/tests/conversation-dock.spec.ts` 覆盖同名条目、目录漂移、父子路由与引用隔离；设备证据与运行树哈希见本轮 PR。

320. **原生管理页不可把配置脱敏结果当完整替换文档**：`settings/describe` 会省略敏感值；把这份 user 对象交给 `settings/replace` 会重建可编辑配置并丢失未回填字段。原生页面改用 `settings/mutate` 按字段合并保存，携带 `expectedRevision`；密码框留空不提交。插件启停的 `ChangeResult.application=failed` 也不保证磁盘未变，必须重新读取状态。停用前后比较完整运行清单，发现其他 active 插件失活则补偿目标状态并核验恢复。测试见 `PluginManagementRepositoryTest.kt`，设备范围见本轮开发报告。

321. **插件库存 ID 与 Hard 清单 ID 不在同一层**：真实 `pluginManager/listPlugins` 返回 `include:<profile id>`，受保护条目可能没有 `patchId`；Hard manifest 保存配置 ID。直接比较库存 entryId 会漏掉过滤。本轮设备返回 197 个条目，按当前清单映射后命中 192 个 Hard 条目。仓储按 exact moduleName 加 profile ID（可信 patchId 或根 include 路径）匹配，启停入口也独立复核；禁止只在 UI 按名称或目录过滤。回归测试包含没有 patchId 的真实树前缀反证。

322. **齿轮点击矩形波纹与切页端点跳位**：通用 `DsUi.ripple` 只复制 cornerRadius，传 oval 时 mask 仍是矩形；原生管理齿轮改用独立 oval mask，并只旋转 RotateDrawable。原切页按目的页交换两个加权内容区，动画端点又根据进度隐藏目标内容区，导致同一帧无 View 占满剩余高度，底部操作区跳到顶部。两页改为单个稳定加权 FrameLayout 内切换，操作区不参与内容切换测量。构建与回归证据见 `.deploy-tmp/management-ui/gradle-gear-fix.log` 及同目录 `gear-fix-*.png`。
323. **引擎的 V8 堆此前无人管理：没人设过上限，它只由设备物理内存推导——小内存设备可能推出连 boot 都撑不住的值（本轮实修，L3）**：

现象：社区反馈「因为 Node 进程的 JavaScript 堆太小而导致引擎启动失败」。反馈者未提供诊断包（自行修完后才说），故**没有第一手现场**。

真因（源码级确证，非猜测）：全链路**没有任何一处为引擎设定 V8 老生代上限**——
① 引擎 argv（`EngineManager.startWithArgs` 的 `val args = arrayOf(nodeBin…, "--expose-internals", dshBin…, "web", …)`）没有堆标志；
② `shellEnv()` 注入的 20 余个变量里没有 `NODE_OPTIONS`；
③ profile（`scripts/profile-web.cordis.patch.yml`）也没有。
于是 `heap_size_limit` 完全由 V8 按物理内存推导。**实测口径**（逐档回读 `v8.getHeapStatistics().heap_size_limit`）：
6GB 设备 1120MB / 4GB 设备 1075MB / 3GB 设备 844MB；设 `--max-old-space-size=N` 则恒为 **N+96MB**（512 到 608、256 到 352、2048 到 2144）；
**引擎最小可用堆约 70MB**（64MB 起步在约 21s 内 `FATAL ERROR: Reached heap limit`）。树里那个 `512` 是 **PTC 子进程专用**（patch A1/L1 走 `NODE_OPTIONS`），与引擎本体无关——这正是「看起来有人管、其实没人管」的误导来源。
**未证实**（如实登记）：到底**是谁**在反馈那台设备上把堆压小的，仍无直接证据；候选是未知的显式注入 / 用户自起引擎 / 小内存推导。本修法不依赖该答案——它把「没人管」变成「有下限兜住」。

修法（两个注入点，必须是同一个 clamp 区间 `clamp(总内存/2, 512, 1024)MB`）：
① **壳侧**：`shellEnv()` 注入 `NODE_OPTIONS=--max-old-space-size=<engineHeapMb(deviceTotalRamMb())>`。用 `NODE_OPTIONS` 而不是 argv，因为**argv 会覆盖 NODE_OPTIONS**（实测 argv 2048 + env 512 得 2240），二者表达同一件事必冲突；
② **快照内启动器**：`usr/libexec/dsh-node`（C1 wrapper）在 `NODE_OPTIONS` **未设置**时按设备 `/proc/meminfo` 自适应填同一个区间。为什么必须双源：有些调用方给子进程的是**过滤后的 env**（PTC 只放 6 个名字），壳侧注入到不了那条路径。启动器必须**不覆盖**调用方显式给的值（PTC 的 `maxOldGenerationSizeMb` / 用户自定义优先）。

**诊断面的同型缺陷（本次一并修）**：`describeEngineLogState()` 此前只报 `firstLine`（首个非空行），而真实的堆 FATAL **不是首行**——本轮设备实测捕获的输出里它是**第 6 行**（前面是 4 行 GC 统计 + 空行）。
后果：一次堆 OOM 在 `boot-fail.log` 里显示成一句无害的开场白，真因彻底不可见（与「兜底码丢真因」同族）。现新增独立 `heapOom=` 字段（与 `firstLine` **并存**，仅在真出现时写）。
判据按「FATAL 级 + 堆语义」而非逐条枚举原句——枚举会随 V8 版本过时：本轮测试**当场抓到**漏了 `MarkCompactCollector: young object promotion failed` 一族（该行不含 `heap` 字样）。
另在 boot-segments 的 `note=boot-start` 行追加 `engineHeapMb=`，让「这次到底给了多大堆」第一次成为可核对事实（此前任何诊断面都取不到）。

判据与门禁：`scripts/check-engine-heap-floor.mjs`（已进 `check-release-gates.mjs` 声明集合，本地链 / 云端链 / apk CI 三处接线，静态接线断言核过）。
它断言：壳侧两常量在场且为正、取值走 clamp 而非裸除法、读不到内存退回下限、启动器真读 meminfo 且除数为 2048（KB 转一半 MB）、**双源上下限逐值相等**、启动器不覆盖已设值、argv 不含堆标志。
`--self-test` = 1 正样本 + **8 条受控负控**（删下限 / 去 clamp / 去自适应 / 上下限分叉 / 除数改坏 / 无条件覆盖 / argv 混标志 / 上限分叉），逐条证明仍会判红。
JVM 边界测试在 `EngineBootInstrumentationTest`（取值与 clamp 边界、退化输入不得逃出下限、标志格式可被 parseInt）；源码扫描接线在 `W3ShellContractTest`（函数写得对但没接进 `shellEnv()` 即判红，防「能力在、入口无」）。

**设备实测证据（本轮）**：模拟器 Android 16 上真实复现并捕获堆 OOM 原文（`--max-old-space-size=64`），该真实多行输出已固化为回归用例 `heapExhaustionIsDetectedOnRealCapturedV8OutputWhereFatalIsNotTheFirstLine`——覆盖「真实 FATAL 不在首行」这一关键形态，而不是只测构造的简写。
启动器算术在设备上用合成 MemTotal 逐档对照 Kotlin 口径，12 档（256MB 到 16GB）**逐值一致、0 处不符**；显式预设 `NODE_OPTIONS` 时启动器确实不覆盖。
**未覆盖（不记通过）**：未在真机（arm64 / Enforcing）验证；未验证「堆下限真的让某台小内存设备从起不来变成起得来」（手头模拟器均 ≥3GB，自然推导值本就高于下限）——该因果只能由反馈设备的复现来确认，本轮给出的是「下限已被显式兜住」与「诊断面能看见堆 OOM」两条。

**为什么不把堆调到多 GB（本轮已修正的下限）**：老生代上限是**天花板而非预分配**，V8 只在真需要时增长，`lmkd` 按真实 RSS 回收、与这个标志无关——原先「开大就被杀」的顾虑不成立，真正的风险是**上限太低让引擎 FATAL**。见坑 326。

326. **堆「自适应下限」形同虚设：上限 1024 恰好等于 V8 自然推导档，把所有真机的 `totalRam/2` 分支都截断了（2026-10-18，L3，社区反馈复现）**：
现象：0.14.8 修完坑 323 后，反馈用户仍报同一件事，且描述精确——**「JavaScript 堆自适应下限好像没用，只能提上限」**。
**根因（本轮实测定量）**：`engineHeapMb = clamp(totalRamMb/2, 512, 1024)` 的上限 **1024 正是「重现 V8 自然上限」所需的标志值**——实测 `--max-old-space-size=N ⇒ heap_size_limit = N + 96MB`，而 V8 自身上限恒为 1120MB，故 N=1024 时标志的**效果与完全不上限完全相同**（本机实测两者都是 1120MB，逐字节相同）。于是：
- 所有 ≥2GB 设备 `totalRam/2 ≥ 1024` ⇒ 恒被截成 1024 ⇒ 标志退化成常量，**自适应分支在真机上一次都没生效**；
- 下限 512 只在 `totalRam < 1024MB` 时可达，而这类设备根本跑不动 DSH ⇒ **下限分支恒不可达**；
- 净效果 = 0.14.8 那次「自适应下限」对真实设备**没有任何改变**（仍恰等于 V8 默认值），用户只有改常量一条路。这解释了反馈为何说「没用」——不是修法写错了，是**上限把修法抵消了**。
**修法**：上限 512/1024 → **512/4096**，让 `totalRam/2` 在 4GB→2048、6GB→3072、≥8GB→4096 真正生效；双源（壳侧 `ENGINE_HEAP_CAP_MB` + 快照启动器 `-gt 4096`）同改。新增 `ENGINE_HEAP_NATURAL_MAX_FLAG_MB = 1024` 作为「上限不得向下覆盖 V8 自然推导」的**唯一真源**。
**门禁（本坑真正的防线）**：判据不能只写 `CAP > FLOOR`——1024 > 512 会**放过**这个缺陷。`check-engine-heap-floor.mjs` 新增判据 **F**：① `CAP > ENGINE_HEAP_NATURAL_MAX_FLAG_MB`（严格大于）、② 区间宽度 ≥1024MB（否则自适应必然被端点吃掉）；自检加 3 条受控负控（F1 双源一致但都=1024 = 原缺陷形态 / F2 cap == N / F3 区间过窄）。JVM 侧新增 `engineHeapCapDoesNotFlattenTheHalfOfRamBranchOnRealDevices`，直接对 1/2/3/4/6GB 真实档断言「不得恒等于上限」。
**教训**：`clamp(x, lo, hi)` 的上限若与该量的**自然推导值**相等，就等于「显式覆盖回默认值」——看起来有自适应，实际是常量。判据必须对**真实输入域**断言「结果落在区间内部」，而不是只断言 clamp 的**形态**存在。
**同轮踩到的两个既存问题（都不是本次改动引入，一并如实登记）**：
① `ptc-node-wrapper-c1.test.mjs` 的「带可执行位」判据把 `writeFileSync(...)` 与 `{ mode: 0o755 }` 之间的窗口写死为 400 字符——wrapper 内容一长（本次加了堆下限段）就**假红**。已把窗口放宽到 2000 并补三条锁新行为的判据（未设时才填、自适应 clamp、落在 `exec` 之前）。教训：这类「窗口长度」是恒定量，本质是在断言「实现必须短」，与真正要守的语义（同一个 `writeFileSync` 落了 755）无关。
② `combo-probe-p1.test.mjs` 的「重复 phase 记录聚合到固定阶段行」判据把行数上界**写死成常量 `<= 2`**，实际是在断言「这段洪水必须在 2 个窗口（500ms）内跑完」——而窗口本身是 250ms（`dshMobileComboProbePhaseWindowMs`），16 轮 × 25ms 的 sleep 加上每轮构造的真实开销必然落在多个窗口里（本机实测稳定 3 行：窗口起点 531.6 / 798.4 / 1086.4ms，共约 1.1s）。机器一慢或构造一变重就假红；且**纯净 `origin/main` 上同样判红**（用 detached worktree 复现确认），是 `check-patch-test-manifest.mjs` 的未声明失败来源，会随机卡住本地全链构建。
   修法：断言的应是**被守着的不变量，不是这台机器的速度**。改为按实测耗时算窗口上界（`ceil(elapsedMs/250)+1`）并要求 `行数 < 轮数`——后者才是「聚合」的判据（退化成事件级 push 时 16 轮会产出 16 行）。受控负控已验证：把窗口改成 1ms（等价于每事件一行）时新判据判红（`constructorRows=16 rounds=16`），证明它没有变成恒绿。修后连跑 5 次全部通过（修前 5 次红 3 次）。

325. **Shizuku 的 remove=true 不会清 SDK 连接缓存，超时只清本地记账会反复卡在建链中（2026-10-17）**：授权后一直显示建立通道，重置也可能被旧回调打回未连接。固定依赖 API 13.1.5 的实际字节确认：`unbindUserService(remove=true)` 仅移除远端服务；只有 `remove=false` 才清理应用内的连接集合与缓存。旧实现复用一个 ServiceConnection，后台注册又与主线程回调并发，超时也没有移除远端坏实例。修法：SDK 生命周期统一排入主线程；先注销缓存，再按需移除远端；每次绑定独立回调、latch 与 generation，重置/超时后的迟到回调无效。状态机回归覆盖旧连接、旧断连、旧异常与重复回调；设备与 CI 证据随本次 PR 记录。

326. **移动端分屏的透明缝隙会露出底层主会话（2026-10-18）**：覆盖层里两个正文均有底色，但分隔区域若只绘制细线，剩余透明区域会露出下方主会话文字。CDP 的双窗格几何正确仍发现不了阅读干扰。工作区网格使用已有 sidebar-fill 底色，独立20px分隔轨道保持透明并铺满跨轴，细线只作交互提示；ADB 截图同时检查边界，不把几何断言当视觉验收。药丸列表另需 border-box，100%宽度叠加边框会造成水平溢出。主题Token需声明在面板共同祖先，避免入口按钮和握柄读不到背景或前景变量。证据见本轮多任务验收报告。

327. **插件管理此前只有「先起引擎」一条路，而引擎起不来时唯一要管的正是导致起不来的那个插件（2026-10-18）**：

现象：`PluginManagementPage` 在线列表的唯一数据源是运行中引擎的 `pluginManager` RPC；引擎未启动时页面只给「启动引擎」空态。装了会导致引擎起不来的 soft 插件时，用户必须先起引擎才能关掉它，形成死循环。

真因：可管理的插件清单被绑在在线数据源上，而装配真源（live `cordis.patch.yml`）本来就在壳侧磁盘上，不依赖引擎活着。

修法：给引擎未启动的形态加第二条数据源——离线页直接读写 live 装配清单（模块边界与折叠语义见 `modules.md` 的「原生管理入口」），写入走纯函数定位、原子替换与写后回读校验，定位不到或无需改动一律拒绝落盘。`PluginManagementPage` 在引擎未启动或启动失败时路由到该页，启动中仍显示等待态，在线路径不变。

同一处另有一个 YAML 坑：以 `@` 开头的标量（`@scope/pkg` 这类包名）裸写是非法 YAML（`@` 与反引号被 YAML 保留给未来版本），写覆盖条目时必须加引号。判据要看**首字符**——只排除名字中间出现的 `@` 会漏，而注入集里最常见的包名正是 `@scope/pkg` 形态。

复验证据：`PluginPatchOfflineTest` 11 例覆盖只列 insert 子条目、Hard 排除、条目与顶层覆盖两处折叠、`name` 断言不匹配不生效、就地改写保留行尾注释、无改动返回 null、空身份或定位不到一律拒绝、空清单追加覆盖仍是合法 YAML 序列、写出的覆盖必须能被自己的读取口径读回同名。

模拟器三层验收又逮到同一处的三个真缺陷（纯单测看不见，必须真机点一遍）：

1. 写侧引号借用了 JSON 序列化器，`/` 被写成 `\/`（JSON 合法），而读侧 `name` 断言按字面比较——自己写出的覆盖被自己判成「name 不匹配、不生效」，界面点了「停用」纹丝不动。修法：写侧只转义 YAML 自己要的反斜杠与双引号，读侧成对还原。教训：读写的转义必须成对，不要为省事借用另一种格式的序列化器。
2. 写入失败时调用方先 `showError()` 再 `reload()`，而 `reload()` 开头无条件清错误条——真因被自己抹掉，用户只看到「没变化」，一个字的解释都没有。修法：`reload(keepError)`，失败路径先重绘再把真因写进错误条。教训：任何「刷新即清状态」的函数都要问一句，调用方是不是刚写了状态。
3. 横屏（720 高视口）下离线页的标题与说明做固定头部，加上底部计数把视口占满：插件行被裁成半行、计数贴着断口，既看不全也点不准。修法：标题、说明、列表、计数同处一个滚动区，错误条仍固定顶部。教训：纵向堆叠的页面必须横竖两个方向各截一次图，单侧通过不算过。

328. **「看不见」不等于「不在」：把 overlay 窗口 alpha=0 / GONE 当隐藏，等于在屏上留一个隐形触摸黑洞（2026-10-18，悬浮球隐藏态设计期确证）**
    现象（历史同形，0.13.2 实锤）：悬浮球最初把光环与球放在同一个大矩形窗口里，球周围约 2940dp² 的空白与四角**看不见却照吃触摸**，下层 WebView 的手势被吞——「互吞」这个缺陷名的来源。
    真因：`TYPE_APPLICATION_OVERLAY` 窗口的**命中矩形 = 窗口矩形**，与「画不画得出来」无关：`alpha = 0f` 与 `visibility = View.GONE` 都只是不绘制，窗口与命中区仍在；加 `FLAG_NOT_TOUCHABLE` 能解决命中，但要改球窗的 flags，而「球窗尺寸/标志全程不变」是 F8 的硬约束（旧 64dp 窗贴边越界被 WMS 整窗平移回屏，请求 x=-14 → frame x=0，正是「吸边后球/光环不同心」的根因）。
    修法：隐藏 = `wm.removeView()`；召回 = 按先光环后球的顺序重新 `addView`（z 序见 F8）。召回条另建第四个窗口，且**窗口尺寸 = 可视尺寸（8x44dp）**，不留「窗口比图形大」的边——同一个坑的第二种形态。
    复验证据：`CallSiteContractTest.hidingRemovesBothWindowsInsteadOfFadingThem`（断言 `removeWindow(rootView)`/`removeWindow(haloView)` 在场，且 hideBall 体内**不得**出现 `alpha = 0f` / `visibility = View.GONE`）与 `theRecallStripIsBuiltLazilyAndNeverStealsFocus`（条窗懒建 + NOT_FOCUSABLE）；撤掉任一条即红。
    同型提醒：凡「让某个悬浮面消失」，先问「它的**命中矩形**现在在哪」——判据是窗口在不在 WindowManager 里，不是像素还画不画。

329. **工具结果条数、调用 id 配对和连接中断必须分开归因，否则会把传输问题修成协议问题**：2026-10-18 的新修复会话包含 20 个连续工具批次，`assistant(tool_calls)` 与后续 `tool` 的 id 全部一一配对；把同一份历史原样回放给 D1 得到 HTTP 200。真正可复现的致命点是停止或销毁 Activity 时，工作线程被中断，`FutureTask.get()` 随后在 `removePendingActivity()` 的清理路径里再次抛 `InterruptedException`，从 `catch` 中逃逸并绕过 `finally` 的会话保存。修法：UI 同步改为等待主线程执行完闭锁，等待期间暂存并恢复中断标记；停止、取消和 `Socket closed` 统一走停止提示；仅在结构化历史确已完成配对时发送原生 tool 序列，兼容投影每次只合并成一个 user 观察并省略空 assistant。只对可证明未完成的传输错误重发字节完全相同的请求，HTTP 协议错误一律直接报告。回归必须覆盖空工具批次投影、连续多批次顺序，以及“协议 400 不得重试”。

330. **停止恰好落在半批工具调用之间，会让下一轮 400；必须先闭合末批再发请求**：2026-10-18 的真实停包会话在最后一次回复中发出 `call_00_GrXMGDJPnVNzOYxJpmty0195`，用户按下停止时该调用尚未执行，磁盘历史因此缺少对应的 `tool` 结果。再次打开同一会话并继续发送，网关会以 `tool calls and tool results do not match` 拒绝；这不是旧会话串线。修法：只在尾部确有不完整批次时，为缺少结果的调用追加固定、如实的取消结果；已有 assistant 文本、reasoning 与工具结果逐字保留，并在发送前再次闭合残留半批。回归须覆盖“尾部完整但前面的旧批次”不得误补，以及补完后配对集合与顺序正确。

331. **targetSdk 26+ 的 manifest 接收器收不到隐式广播：`am broadcast` 打印 result=0，但一个接收者都没有（#413，2026-10-18 两台真机实测）**
    现象：`android_ui_input` 走 ADBKeyboard 广播注入中文时链路全绿（`dumpsys input_method` 的 `mCurId`/`mBoundToMethod`/`mInputShown`/`mServedInputConnection` 全部指向目标 EditText），`am broadcast -a ADB_INPUT_TEXT --es msg '…'` 回 `Broadcast completed: result=0`，输入框却毫无变化；无障碍未开启时连回读断言都没有，工具照样报成功。
    真因（两处叠加）：① 广播是**隐式**的（只有 action，没有 package/component），而本应用 `targetSdk=34` —— Android 8（API 26）起，targetSdk 26+ 应用的 manifest 接收器**不接收隐式广播**；系统日志只有 `Enqueued broadcast … : 0`（0 个接收者），没有任何报错。经典 ADBKeyboard 之所以还能用，是它的 targetSdk 停在 26 以前。② 来源校验反射了 `Intent.getSentFromUid()` —— AOSP 的 Intent **没有**这个方法（正确位置是 `BroadcastReceiver.getSentFromUid()`，API 34 起），反射恒抛 → uid 白名单恒不生效 → adb shell 直发（不带 nonce）的广播即使被点名投递也判「untrusted sender」。
    修法：① 引擎侧广播点名组件 `-n com.dsharnessmobile.shell/.AdbKeyboardReceiver`；② 经典隐式协议由 IME 在 `onCreate` 里**运行期注册**同一接收器承接、`onDestroy` 注销（targetSdk 34 必须传 `Context.RECEIVER_EXPORTED`）——运行期接收器不受隐式限制，且只在 IME 活跃期存在，正好等于唯一能提交的时间窗；③ 两个接收器实例按**投递方式互补**（`shouldHandle`）：纯隐式只进运行期实例，点名组件/点名包只进 manifest 实例——即使平台某天把隐式广播重新投给 manifest 接收器，也不会提交两遍；④ 接收器把处理结果写回广播结果码（1 已提交 / 2 IME 未就绪 / 3 来源被拒 / 4 请求不合法 / 5 无输入连接），引擎解析 `Broadcast completed: result=N`，遇 2/5 等一个绑定周期重试一次，不再把「发送完成」当「已提交」。
    复验证据：`AdbKeyboardContractTest`（静态判据：`-n` 在场、`getSentFromUid()` 在场、`Intent::class.java.getMethod` 不在场、两接收器形态互补（`shouldHandle` 四参数：纯隐式 ↔ 点名组件/点名包））＋ `plugins/dsh-android-manage/test/ime-broadcast.test.mjs`（命令构造/单引号转义/结果码解析与兼容判定/nonce 读取共 9 例）。设备侧投递差异在 Android 16 与 17 各一台实测：隐式广播 `Enqueued broadcast … : 0`，`-p` 与 `-n` 均投递到接收器、无 auth 时回「broadcast rejected」。
    同型提醒：任何「广播发出去没报错」的链路都要追问「接收者到底解析到几个」——判据是接收器有没有真的跑（logcat / 结果码），不是 `am broadcast` 的退出码或 `result=0`。

337. **更新链的"能力在、入口无"有两种形态，不要只修视图不修状态**：APK 自更新的入口与渲染一度分离在两处——`GuidePageRenderer` 注册 `renderApkUpdate` 到 `ApkUpdateController.observe`，随后 `GuideManagementController.build()` 又注册了一个 lambda，而 `observe` 当时是**单槽赋值**（`observer = render`），后注册者直接把前者顶掉。后果不是"文案不刷新"这么轻：用户点第一次（状态 idle→checking→available）界面毫无变化，**再点一次** `onButtonPressed` 走 `state == available -> start()`，在没有任何提示的情况下开始下载 169MB。识别形态：`grep -n "observe {" 壳侧`，若同一个控制器上有两处注册而实现是单槽，即为缺陷。修法是把登记面改成**多播**（注册返回取消句柄，`release()` 清空），并在 `buildGuideView` 末尾补一次渲染——因为首次回调发生在视图建好之前（`if (!::chrome.isInitialized) return` 会空跑）。复发防线：`ApkUpdateObserverTest` 逐条钉住"两个观察者都被回调 / 取消句柄生效 / release 后不再回调"。

338. **`*.apk.sha256` 资产从未被发布过：壳侧的 sha256 校验长期形同虚设**：`UpdateChecker` 原先按 `byName["<apk>.sha256"]` 找一个**附属资产**来取摘要，而发布链（`release.yml` 的资产列举 + `build-apk-013.ps1` 只给快照写 `.sha256`）从来不产这类文件。于是 `sha256Url` 恒 null、`verifyApkArtifact` 的摘要分支恒跳过，实际只剩体积比对——中间人只要保持字节数一致就能过。真实摘要一直都在 `MANIFEST.txt` 里（三列 `sha256  相对路径  字节数`，`release.yml` 生成、随 Release 一起上传）。修法：确认版本号时就把摘要带回来（MANIFEST 的 `apk/<name>` 行 / 下载站 `releases.json` 的按 ABI 摘要），`Available.sha256` 存**摘要本身**而不是 URL。识别形态：单测跑得很绿但全是用**合成 JSON** 造的 `.sha256` 资产（自证用例）——判据必须有一条对着**真实发布物清单**断言"摘要非空"。

339. **同一份镜像前缀表存在两处副本，且没有任何一层为不一致负责**：壳侧 `UpdateChecker.MIRROR_PREFIXES`（APK 下载与版本号确认的回退顺序）与下载站 `webpages/src/assets/release.js` 的 `MIRROR_TEMPLATES`（浏览器选线路）各自维护，曾经漂移成 3 条 vs 4 条（壳侧缺 `ghproxy.net`），后果是同一台设备在"应用内下载"与"浏览器下载"上走不同的线路集合。**顺序本身就是语义**（第一档 8s、末位 30s，把慢档提前就是让用户干等半分钟），所以判据不能排序。防线：`scripts/check-mirror-parity.mjs`（两侧逐条同序；`--self-test` 9 例含"条数相同但顺序不同"这一反向形态），已进 `check-release-gates.mjs` 聚合清单与两条构建链。

340. **`releases/latest` 是"最新正式版"，但排的是 `created_at` 不是发布时间；且各镜像对它的响应形态不同**：GitHub 官方口径为 "most recent non-prerelease, non-draft release, sorted by the `created_at` attribute"（`created_at` 是**发布所用 commit 的日期**）。补发旧 commit 的 Release 可能被认成 latest，所以 App 侧必须用版本号比较（`isNewer`）判新旧，不能信任"latest 就是最新"。另外实测：`github.com/.../releases/latest` 返回 302 且 `Location` 直接带 tag（可作交叉验证），但 **gh-proxy.com 对该路径返回 403**（同一镜像对 `.../latest/download/MANIFEST.txt` 却是 200）——所以不能拿 302 当主判据。同源事实：`releases/latest/download/<file>` 会跟随最新正式版，草稿与预发布不计入。

341. **把 APK 更新入口从"开发者选项"提级时必须同时补导航短说明与图标**：`settings-nav.ts` 有两张按 `index.ts` 里注册的 **label 字面量**为键的表——`OWN_SECTION_DESCRIPTIONS`（一级行短说明，zh/en 各一份）与 `OWN_SECTION_ICONS`（内联 SVG 几何，取自上游 artwork）。新增一个 `settings.section` 注册项若只改 `index.ts`：`settings-nav.spec` 中"我方自有分区必须拿到短说明"的用例当场变红；图标则**不会红**（它的"图标互不相同"用例只构造三行，新分区不在其中），表现为新分区悄悄退回上游通用齿轮。修法：三处同改（注册 + 两张表），且图标几何必须逐字取自上游（`ui-primitives/src/icons/index.tsx` 的 `*OutlineArtwork`，viewBox 与 stroke 宽度同一档），不许自造。另注意该模块的 `sectionIcon()` 只支持"**首段**填充、其余描边"，目标图标的填充段不在首位时要么换图标、要么在注释里写明为什么表达不了。

342. **多 agent 并行改同一个 Gradle 工程时，单测必须串行**：多个构建同时写 `app/build` 时，`bundleDebugClassesToRuntimeJar` 会在 `intermediates/runtime_app_classes_jar/.../classes.jar` 上撞文件锁，报 `FileSystemException: 另一个程序正在使用此文件`。这个形态**看起来像构建失败**（编译阶段是绿的），极易被误判成自己的代码有问题，从而去改本来没坏的源码。同样地，上一轮测试留下的 Kotlin/Java 守护进程会占着 `build/test-results/.../binary/output.bin`，让 **下一轮**在任何代码改动前就以 `Unable to delete directory` 失败。纪律：① 并行开发时由一人统一串行跑单测，其他人只做静态自查并如实写"未跑 Gradle"；② 复跑前先清 `build/test-results/testDebugUnitTest`，并确认没有上一轮的守护进程在跑；③ 归因前先看结果 XML 的 mtime 是不是本轮——拿旧 XML 当新结果会得出完全错误的结论。

343. **每帧触摸路径上的同步 Binder：一次滑动 20 余次往返，把主进程主线程挂到 ANR 边缘（issue #540，2026-10-25）**

现象：tier-2（`process-suffix`）浏览器档里滑一次网页，主进程主线程整段停顿，偶发 `ANR in com.dsharnessmobile.shell`；渲染进程主线程被占满时必卡（issue 复现者在 MuMu 上实测单事件约 180ms，一次滑动约 4s）。

真因：`IBrowserRenderer.forwardMotion` 声明成同步 `boolean`，主进程宿主 SurfaceView 的 `onTouchListener` 在 UI 线程同步调用它；渲染侧实现走 `onMain{}`（`FutureTask.get(10s)` 排队等渲染进程主线程）。一次滑动约 22 条事件 = 22 次同步 Binder 往返，把「渲染进程忙」原样传导成「调用方主线程阻塞」。返回值本身没人真正需要：触摸回调只关心「要不要继续收后续 MOVE」——回 false 会被系统当成手势结束。

修法（维护者在 issue 评论里拍板的最小改法）：
1. `forwardMotion` 改 `oneway void`，投递即返回；主进程触摸回调恒按「已消费」返回。`dispatchTap`/`dispatchKey` 保持同步 `boolean`：一次性工具调用、返回值要如实报给模型，不在每帧路径上。
2. 渲染侧新增纯 Kotlin `MotionCoalescer` 与按 tab 的 `TabMotionQueues`：DOWN/UP/CANCEL 保序保留、连续 MOVE 只留最后一条、上限 64 且溢出优先丢最老的 MOVE；binder 线程只入队，主线程 drain 时逐条 `obtain`/`dispatchTouchEvent`/`recycle`，取不到 live tab 整批丢弃；destroyTab / destroyAll / onRenderProcessGone 即 `forget`。

复验证据：
- 代码层：`MotionCoalescerTest` 8 例全绿；**负控**把合帧判据改成「新 MOVE 追加」后 3 例立刻变红（`consecutiveMovesCollapseToTheSingleLastOne` / `downMoveMoveUpKeepsOrderAndCoalescesTheMoves` / `tabsAreIsolatedFromEachOther`）；`check-bridge-symmetry` / `check-code-map` / `check-kotlin-test-count` 均 PASS。
- 设备层（MuMu `127.0.0.1:16416`，SDK 35，WebView 110.0.5481.154）：tier-2 确已激活（`isolationTier=process-suffix`、`multiProfileSupported=false`、`:browser` 进程在场）。真实 `adb shell input swipe` 经 oneway 路径把中文维基百科页滚到底（`scrollY` 0 → 2118，6 次滑动），宿主进程主线程 `delayacct_blkio_ticks` 增量 **0**，5 次滑动期间 utime 仅 0.19s；页面 JS 忙等 9s 期间连发 3 次滑动，主线程仍 0 阻塞、`logcat` 无任何 ANR / `Input dispatching timed out` 行。
- 同机代价对照：单次同步 AIDL 往返实测 **24.4ms/次**（`tabState` 20 次均摊）；与旧实现同一条 `onMain{FutureTask.get(10s)}` 通道的 `dispatchTap` 在「页面 JS 忙等」窗口内阻塞 81.9ms 才返回（该通道确实排在渲染进程主线程后面）。按一次滑动 22 条事件算，旧实现的同步代价下界约 0.54s，忙时按 issue 的 180ms/次约 4s。
- 未量到（如实登记）：没能在本机把 `:browser` 主线程占满到 9s 级复现「必 ANR」档——JS 忙等占住的是 sandboxed renderer 进程，不是 `:browser` 主线程；「改动前」同机对照包未单独构建，改动前的量化取自本机同步往返实测与 issue 复现者数据。
- 既存限制（不在本 PR 范围）：生产布局里 `BrowserHost` 把宿主 SurfaceView 加到 root 的 index 0，引擎 WebView 全屏压在上面；`browserHostShow` + 手动 stage 下投影既不可见、也收不到 `input swipe`（本轮实测远端 `scrollY` 不动）。设备层触摸测量因此在 debug 源集的 `BrowserRendererHostActivity`（SurfaceView 在最上层、同一条 forwardMotion 路径）上完成，临时取证钩子未提交。

345. **XML source spelling is not the Android attribute value (#590).** The FileProvider gate classified raw attribute text, so `path="&#46;"` appeared narrow although Android resolves it to the broad `.` mapping. A complete fixture with an unregistered URI caller rejected the literal form but accepted its encoded equivalent. Attributes are now decoded exactly once before classification. Eight full-gate regression cases cover decimal and hexadecimal roots, parent traversal, registered callers, narrow directories and escaped literal ampersands; restoring the old raw-attribute assignment makes five cases fail. The gate self-test and the real source-tree check also pass.

346. **A time comparison on the next input frame is not a flush deadline (#591).** The PTY reader checked elapsed time only when another frame arrived, so a short tail or prompt could remain buffered while the process waited for input. ConsoleOutputBatcher now schedules a one-shot deadline for the first pending text, serializes timer and size-triggered emission, and drains on close. Four behavioral regressions cover idle delivery, threshold ordering, one-time final drain and deadline cancellation; disabling scheduling makes the two deadline-sensitive cases fail. The session keeps its generation guard when forwarding emitted text.

347. **A directory target does not reliably make rename fail (#593).** The journal write-failure regression assumed File.renameTo could never replace an empty directory; that assumption depends on the file system. A full regression run accepted that unexpected target instead of rejecting it. SnapshotTransaction.writeMarker now checks existing target types without following links and rejects non-regular files through its structured snapshot-marker-write failure path. The existing empty-directory negative and a populated-directory preservation test cover this contract, while normal marker publication retains its existing replacement behavior.

348. **A generation check after download does not isolate its file writes (#592).** An invalidated worker still wrote the shared `<apk>.tmp` until download returned, racing a retry's writes, publication and cleanup. Downloads now use unique per-attempt staging, check cancellation during transfer and publish only through an owner-supplied generation gate serialized with invalidation. Cleanup owns only the attempt's temporary file and closes its connection. Five behavioral cases cover overlap, stale publication, failed reads, successful bytes and cancellation before connection. Restoring the fixed temporary filename makes the concurrent isolation case fail.

351. **A volatile ready flag does not serialize input admission (#599).** The old writer checked readiness before taking the queue lock. A ready handler could drain the queue before that writer appended, stranding its input; publishing readiness before replay also allowed later input to overtake the queue. Admission, replay, readiness and protocol writes now share one critical section, and stale relay handshakes are rejected. Five production-method regressions cover the concurrent boundary, ordering, fallback bytes and failed/stale handshakes. The original race was reproduced on Android 15 with a blocked producer and a completed ready drain. Restoring the old admission method makes two of the five new regressions fail; the final focused set of 16 tests passes.

352. **Keyboard padding can consume the entire console output area (#602).** In landscape, fixed headers and controls plus a full IME-sized dock padding exceeded the available height. The input fell below the keyboard edge and the output collapsed to zero. Native code now measures only the IME overlap remaining inside the WebView; the page reserves navigation and keyboard space once and uses a compact control row when height is short. Six native geometry tests and eight layout-state tests pass. Raw-inset and old-layout controls fail four and five cases respectively. Five Chromium viewport scenarios retain visible editing and nonzero output; the original asset reproduces the occlusion.

353. **A generation guard must include the mutation it authorizes (#605).** A callback could pass its epoch check, block at the state lock, and overwrite a newer result after invalidation. Check-result publication, failure and progress now share the epoch publication lock with admission, invalidation and installer handoff. Rejected-artifact deletion rechecks ownership under that lock; network transfer and digest calculation remain outside it. Production-method interleaving tests stop at the actual state-lock boundary, avoiding transient reflection initialization as a false synchronization signal. The original failure callback changed a newer available result back to failed.

354. **EOF is not proof that an exit event was delivered (#606).** The PTY reader unconditionally marked exit as delivered after a normal read loop, suppressing fallback notification when the relay died without an exit frame. Only an actual exit frame now suppresses the fallback; every current reader completion clears PTY readiness, and initial startup status is sent before the reader can report a terminal result. Production-reader tests cover abrupt EOF, buffered tail ordering, explicit exit deduplication, read failure, stale generations and non-PTY fallback. Android fault injection reproduced the original stale-ready UI after terminating only the console relay.

355. **老内核缺 ES2023 内建 `toSorted` 时，客户端插件是「render 里抛错 → slot 错误边界吞成空渲染」，症状是入口凭空消失而不是报错（2026-10-26 用户报障「模型选择不可用」）**：Android 应用内 WebView（内核 < Chrome 110）上，输入框控件行的模型胶囊不显示，点开 /model 只有「搜索模型…」+ 红字 `groups.toSorted is not a function`，没有任何模型行。真因：`toSorted` / `toReversed` / `toSpliced` / `Array.prototype.with` 随 V8 11.0（Chrome/WebView 110）才发布，而上游客户端包**在 render 里直接调**它们（ui-model-selection 的模型分组排序、ui-settings-models 的设置→模型行排序、ui-schedule 的定时任务排序）；旧内核上这四个是 `undefined`，render 抛错被 slot 错误边界接住，于是渲染成空——「入口被下掉」只是表象。**为什么语法门禁抓不到**：`check-browser-syntax-floor.mjs` 判的是**语法**（esbuild 的降级面），内建缺失属**运行时**，两者正交；唯一挡得住的是能力存在性判断，所以补在注入层（`dsh-host-web-compat` 的 POLYFILLS，`</head>` 前注入），补一次覆盖全部调用点与后续同名新增（逐个补上游 minified 产物要按版本重锚，漏一处就再崩一次，也挡不住第三方 bundle）。判据与反证：`dsh-host-web-compat/scripts/array-copy-polyfills.test.mjs` 在**删掉四个原生方法的 realm**里跑页面实际收到的脚本字节，逐例与原生实现对照（稀疏洞物化 / 原数组不被改写 / 比较器非法抛 TypeError / `with` 越界 RangeError），并保留「补丁装上之前该 realm 真的没有这些方法」这条反证。**复现老内核的坑**：模拟器 WebView 恰是 110，原生在场，`typeof [].toSorted === 'function'` 恒真——要看真实症状必须用 CDP `Page.addScriptToEvaluateOnNewDocument` 在页面任何脚本之前 `delete Array.prototype.toSorted/toReversed/toSpliced/with` 再 reload，否则验的是原生不是补丁。**同批审计的额外发现（别混成本次归因）**：`Array.prototype.findLast/findLastIndex`（Chrome 97）也在旧内核缺位，且在售快照的 `client.js` 里实测命中 ui-chat 6 / ui-conversation 3 / ui-trajectory 1 / inspector 1 处 `findLast` 与 ui-chat、ui-trajectory 各 1 处 `findLastIndex`，全在 render 路径（设备负控臂另拍到 client-store 的 `LegacySliceBuilder.rebuildPartial` 报 `findLast is not a function`，表现为 subscriber failed），故同批补上。附带的口径修正：产物里的 `??=`/`||=` 把实际可解析下限抬到 **Chromium 85**（`check-browser-syntax-floor` 的 chrome87 是语法降级目标，不是内建下限），`at`/`hasOwn`/`structuredClone` 这些更低的项只在 >=85 的设备上起保险作用。

356. **注入层补原型内建若用赋值安装，属性就是可枚举的——`for...in` 会把方法名当成数组元素（#621）**：0.14.9 的六个 ES2022/ES2023 数组方法（`toSorted/toReversed/toSpliced/with/findLast/findLastIndex`）以 `Array.prototype.x = function ...` 补进 POLYFILLS，于是**装过补丁的旧内核**上普通数组的 `for...in` 额外返回六个方法名（`0,1,toSorted,toReversed,toSpliced,with,findLast,findLastIndex`），`Object.keys(Array.prototype)` 也不再为空；原生内建全部不可枚举，所以桌面 Chrome 永远复现不了，只在旧内核上把函数当数据读。同一条缺口还伏在更早的 `Array.prototype.at` 与 `String.prototype.replaceAll` 上（同一个写法）。修法：原型内建一律 `Object.defineProperty(proto,'name',{value,writable:true,configurable:true,enumerable:false})`，判缺守卫与语义实现不动，原生在场时仍一个字节都不改。判据落在 `dsh-host-web-compat/scripts/polyfill-property-descriptors.test.mjs`：在删掉原生方法的 realm 里跑页面实际收到的脚本字节，读描述符并与**原生读数**对齐、断言 `for...in` 只见到 `0,1`、`Object.keys(Array.prototype)` 为空，外加一条「POLYFILLS 内不得再出现赋值式安装」的源码契约。负控：把 `lib/index.js` 换回修前版本，同一份回归 2 例判红、`smoke-injections` 7 条送达标记判红。**别只测「是函数」**——可枚举性只有描述符与遍历读数抓得住。
357. **APK 三方案全真仍不能证明签名者身份 (#678)**：原签名门禁在 `expectedCertificateSha256` 缺省时把证书判据当作恒真；共享组装器又没有把固定 keystore 传给本地和 portable 验证入口，所以替换密钥后的 APK 仍可能只凭 v1/v2/v3 都为真而被接受。修法：APK 验证必须提供 keystore，证书指纹无效、缺失或任一签名者不匹配均判红；共享组装器默认传入仓库固定的 `keystore/debug.keystore`，直接调用的 workflow 继续显式传入。`check-apk-signatures.test.mjs` 覆盖缺预期身份、缺证书、错误证书与多签名者，并以真实 CLI 负控证明不带 `--keystore` 在运行 `apksigner` 前失败；`build-apk-engine.test.mjs` 锁定共享终端默认值与显式覆盖参数。复验：`node --test scripts/check-apk-signatures.test.mjs scripts/build-apk-engine.test.mjs`、签名门禁 `--self-test` 与 `check-patch-mirror.mjs --self-test`。

358. **判定了「引号内的命令替换」还不够——`eval` 与 shell 注释是同一张网上的两个洞（2026-10-28 自查，issue #674 同类）。** `eval "screencap -p /sdcard/real.png"` 会被执行，但 `stripQuotedText` 把引号内容抹成空白 ⇒ 命令词面里没有 `screencap` ⇒ 只认 `sh/su -c` 时它**一路放行**（安全侧漏拦）；反过来 `echo hi # screencap -p /sdcard/x.png` 里的注释文本会被当命令词面 ⇒ **误拦合法命令**（可用性侧过度拦截）。修法：把 `eval` 当作与 `sh -c` 并列的「载荷会被再解释一遍」入口（`EVAL_PAYLOAD`，分界符要含 `;`/`&&`/`||`/`|`/`(`），并在切段时按 shell 规则剥掉**词首** `#` 到行尾。两侧（TS/Kotlin）必须同改，fixture `S-5a..c` 与 `S-6a` 锁死。**教训：判定语义的新增分支要双向测——既测「原来漏的现在拦住」，也测「原来误拦的现在放行」，只测一侧就会把 fail-closed 写成 fail-broken。**

359. **门禁报「目标文件缺失」时，先查 registry 与实现的 scope 是否不同步，不要先怀疑目录没生成（2026-10-30 实锤，issue #888 / PR #939）。** Fast 与 release 链在「vendor 补丁校验/施加失败」处拒打包，报错是 `[fail] terminal-shell-candidates-T1: 目标文件缺失 usr/lib/node_modules/...`，路径里带着 **`vendor/`** 前缀。直觉反应是「`vendor/usr` 没生成」，于是去补目录——**方向完全错了**：那个路径本就不该存在。

    真因是 `registry.json` 里 `zsh-fpath-A1` 与 `terminal-shell-candidates-T1` 两条**漏了 `scope` 字段**。`apply-patches.mjs` 用 registry 做 scope 过滤，空值落到默认 `vendor`，于是拿仓库根的 `vendor/` 当根去拼 `usr/lib/...`，必然 ENOENT。而实现侧（`apply-patches.mjs` 的 `IMPLS`）这两条**本来就写着 `scope: 'engine'`**——是 registry 与实现不同步。

    **判别方法**：报错路径含 `vendor/usr/` 这类不该存在的组合时，直接 `grep` 该补丁 id 在 `registry.json` 与 `IMPLS` 里的 `scope`，两边比对；不要先动文件系统。

    **为什么能潜伏这么久**：两道门禁之间漏了一格——① registry ↔ IMPLS 的 id 集合校验只比 **id**，不比 `scope`；② `check-patch-fixtures.mjs` 的 B 段按 `patch.scope ?? 'vendor'` 过滤，缺 scope 的 engine 补丁被**静默当成 vendor 跳过**，于是「每个 engine 补丁目标必须恰有一份当前代真夹具」这条判据对它们根本不执行（实测这两条夹具数都是 0 而 CI 全绿）。已补 D 段（PR #943）：registry 缺 scope 而实现声明 engine → 直接判红。

    **附带教训**：修完后 `RUNTIME-PATCHES.md` 的生成块会判红，diff 里 scope 列原为 `undefined`——**那个 `undefined` 就是缺 scope 的可见症状**，跑 `node scripts/check-maintenance-docs.mjs --write` 重新生成即可；夹具台账也要 `probe-engine-anchors.mjs --fixtures` 重捕（`capture.registrySha256` 必然失配）。

360. **夹具与真实 DOM 同错时，再多测试也只能证明「内部自洽」（2026-10-30 实锤，#941 / #949 / #950 三次同源）。** 一天内撞了三次同一形态的错：**选择器按猜的结构写，夹具又照着猜的结构造，于是测试全绿而真机全废。**

    **① 「+」映射行恒 0（#941）。** 上游整条链是自洽的：按钮 `aria-haspopup="listbox"` → 弹层 `role="listbox"`（`MenuView.tsx:132`）→ 每项 `role="option"`。插件却写 `[role="menu"]`——上游根本没有这个角色。夹具更配合：假菜单先造一层 `role="menu"` 再套 `role="listbox"`，于是 24 条测试全绿。实机同一次点击：`[role="menu"]` 为 null，`[role="option"]` 有 **9 项**。

    **②③ 文件卡片胶囊不挂（#949 单文件 / #950 多文件）。** 上游把按钮包在 `FileOpenAnchor` 里，真实 DOM 是 `div[data-single] > span > button` 和 `ul > li > span > button`；插件写 `:scope > button` 与 `li > button`（都假设按钮是直接子级），两条分支都匹配不到。夹具同样少了那一层 span（`card.append(header, hidden)`），30 条测试全绿。

    **共同点不是「选择器写错」这个表面现象，而是判断依据的来源**：结构是**猜的**，夹具又按猜的结论造，于是两边同错、互相印证。

    **判别方法**：凡按 DOM 结构做增强，先取一次真实结构再写选择器——
    - 用 CDP 在真机上打印 `el.outerHTML` 或逐层 `tagName + role + className`；
    - **优先用语义属性**（`aria-haspopup`、`role`、`aria-describedby`、`data-*`），别用「几层父子」这种脆结构；
    - 夹具必须照抄真实 DOM 层级，**多一层少一层都不行**——夹具的作用是复现真机，不是复现想象。

    **最省的证伪手段**：写完选择器先在真机跑一次 `document.querySelector(选择器)`，返回 null 就是结构猜错了。这一步 10 秒，能省掉一轮完整构建（本轮每次构建 + 装机约 20 分钟）。

    **附带的判定原则**：测试通过只证明「代码与夹具一致」，不证明「代码与产品一致」。夹具是**真机的代理**，代理失真时测试越绿越危险。

361. **一轮只读复核的「判定干净」清单（2026-10-28，附判据；省得后人把这些当新发现重挖）**：以下八处各自被怀疑过、逐条验完认为当前实现正确，**不要**因为"看起来像那类经典缺陷"就动它——
    ① `CoordBasisPolicy.resolve`（#258 整屏/窗口基准）：优先级 `maximumWindowMetrics`(API 30+) → `Display.getRealMetrics()` → currentWindow 兜底；全取不到返回 `(0,0)` + `WIRE_WINDOW_CURRENT`（fail-closed，绝不虚报整屏）；click/longClick/snapshot 的 screen 字段/scroll 兜底四条路径共用同一个 `resolve`，不存在"漏改一条就换个入口复发"。
    ② `parseSfDisplayTokens`(Kotlin) 与 `screenTokensFromSfDump`(TS) **实质等价**：`lines()` vs `split(/\r?\n/)`、`matchEntire(trim())` 自带锚点 vs 显式 `^…$`、`trimEnd()` vs split 已吃掉 `\r` ⇒ 不是漂移，勿按"双份实现必漂移"的直觉去改。
    ③ `ConsoleKeyCodec.decode` 的**未知转义丢弃引导反斜杠**（`\q` → `q`、`\xZZ` → `xZZ`）是**有意契约**，两条用例钉住（`unknownEscapeDropsTheBackslashAndKeepsTheCharacter`、`badHexFallsBackToTheEscapedCharacter`）；文件头那句"不吞字符"才是笔误（已在 `cb5edc1d` 改注释对齐）。**改了实现那两条会红**，且真实输入走不到那一支（页面侧把 `\` 编码成 `\\`）。
    ④ `ConsoleOutputBatcher`：`@Synchronized` 可重入不死锁；`deadline.cancel(false)` 之后**已排队**的任务进去会因 `pending.isEmpty()` 直接返回（无害）；`close()` 先置 `closed` 再 flush、`finally` shutdown ⇒ 关停后 `append` 早退不撞 `RejectedExecutionException`。
    ⑤ `GuidePageRenderer`（1083 行）**没有 HTML 字符串拼接**，全部走 `TextView`/`LinearLayout` ⇒ 不存在"未转义值进模板"那一面。
    ⑥ `EngineAuth.redact` 与 `LogSanitizer` 是**分工**不是重复：前者只管引擎 URL 的 `[?&]token=`（`{40,}` 长度下限的 `TOKEN_RE` 只用于**提取**，不得拿去脱敏），JSON `"token":`/键值对形态由后者的 `SENSITIVE_KV` 兜 ⇒ 叠加后覆盖完整。
    ⑦ 路径包含判据**四处都对**：`RepairActivity:1112`、`ShizukuTransport:1056`、`ShizukuUserService:110` 都补了 `File.separator` / `"/"`；`PluginMounts:921/1033/1046` 用 `java.nio.file.Path.startsWith`（**按路径段**比较，`/a/b-evil` 不命中 `/a/b`）。**看到 `X.startsWith(Y)` 先回类型声明确认 receiver**——`String.startsWith` 才是字符前缀那个洞。
    ⑧ `BrowserHost` 的 `remoteId` 解析（`val slash = remoteId.indexOf('/'); if (slash <= 0) return`）用 `<= 0` 同时挡住 `-1` 与首字符命中 ⇒ 后面两处 `substring` 不会越界；同文件里 `tab.view!!`/`remote!!` 都有前置非空分支或在 `runCatching` 内。

    ⑨ **`plugins/dsh-android-manage/src/protocol-v2.ts` 里两处 `subtreeEnd` 不是重复实现**（2026-10-28 复核）：`:160` 那份在 `decodeV2` 里（顺手重建 `parentId`，因为 V2 不传父 id），`:293` 那份在 `encodeV2` 里（判叶子用）。两处循环**算法一致**（单调栈 + 同深或更浅即出栈），编码侧不需要 parentId 所以少一行赋值。看到"同一个文件里两份同名算法"先确认是不是**解码/编码两个方向**，别急着合并。
    ⑩ **TS 侧叶子去重 key 与 Kotlin 侧实质等价**：TS `[text, desc, cls, x + Math.floor(w/2), y + Math.floor(h/2)].join('\u0000')` vs Kotlin `text + "\u0000" + desc + … + (x + w/2) + …` —— `Math.floor(w/2)` 与 Kotlin 的 `Int` 除法对正数逐位相同，join 与字符串拼接都得同一串。**唯一理论差异**：`join` 的分隔符与文本里出现 `\u0000` 时会歧义，Kotlin 侧同样有此问题 ⇒ 两侧同病，不构成漂移。
    ⑪ **`plugins/dsh-android-bridge/src/route-auth.ts` 的端口判据正确**：`enginePortFromEnv` 对 `undefined` 给文档默认 4145、对非 `^[0-9]+$`（含空白/符号/十六进制）给 `null`、对 `Number.isSafeInteger` 之外与 `1024..65535` 之外给 `null`（`0` 自然被区间挡掉）；`loopbackAuthorities` 在端口不可用时返回**空数组** ⇒ 所有调用方 fail-closed。注释里那条「绝不能在模块作用域缓存」是真实约束（engine 模块在 `server.listen()` 之前就被 import，缓存会把 pre-bind 默认值冻住）。
    ⑫ 以上 TS 面**都有测试覆盖**（`route-auth.test.mjs` / `engine-port-auth.test.mjs` / `screen-scope.test.mjs` 47 例 / `protocol-negotiation.test.mjs`），不存在"判干净但没人测"的情况。

    ⑬ **`plugins/dsh-android-file-open` 的 `purgeStaleUnclaimed` 里 `join(queueDir(), item.file)` 不构成路径逃逸**（2026-10-28 复核，我差点报它）：`item.file` 看着像"清单 JSON 里的字段"，实际是 `readItems()` 里 `readdirSync(dir)` 的目录项名（`file: f`）—— readdir 只返回 basename，**不含 `../`**。判据：**先看那个字段的唯一赋值处，再判它是不是外部可控**。同文件的 `enqueueSession` 有 "ws+sep 边界 + realpath 规范化"（H3 修复），两处删除操作的安全模型不同是因为**入参来源不同**（一个是外部路径、一个是目录项名），不是口径不一致。
    ⑭ **`canonicalPath` 对不存在路径回落词法 `resolve` 在 `ownedInsideWorkspace` 里无害**：回落会让"指向不存在目标的符号链接"通过 `real === wsReal` 与 `startsWith(wsReal + sep)` 两道判据，但调用方是 `rmSync(target, { recursive: true, force: true })` —— `rm` 遇符号链接**删链接本身、不跟进目标**（`rm -r` 同理）。⇒ 结论安全。**别**照搬"canonical 回落 = 悬空链接漏洞"这条直觉（它在"写入"场景成立、在"删除链接"场景不成立）：判据取决于**下一步动作是否会跟随链接**。

    ⑮ **`MALFORMED_DISPLAY_OPTION` 这条判据当前没有「独家覆盖」——删掉它测试仍然全绿**（2026-10-28 变异验证实测，别当成缺陷去删或者去补）：
    `MALFORMED_DISPLAY_OPTION = /(?:^|[ \t])-d(?:[ \t]*=[ \t]*\S|(?![0-9\s])\S)/` 拦「形似 display 选项但取值不是纯数字」（`-d=7`、`-dx`）。把它变异成 `false` 后 `screen-scope.test.mjs` **47/47 全绿** —— 原因不是没覆盖，而是**判据重叠**：`-d=7` 已有一条 fixture（`S-9b`），它走的是另一条路——`displayOptionsIn` 认不出 `-d=7` ⇒ 该段无 option ⇒ `family.targetFlags.length === 0` ⇒ 同样 `deny-uncertified-target`。
    **因为每个需要目标屏的命令家族都要求 `targetFlags` 非空**，所以「认不出 option」与「option 畸形」在当前命令集下**必然同样落进 deny**，MALFORMED 成了双重保险。
    ⇒ 处置：**保留**（fail-closed 的方向、成本为零），但别误以为它有独立用例守着。**真要动它之前**，先确认「有没有哪个家族的 `targetFlags` 可以为空却仍然 allow」——有的话 MALFORMED 就是那条路的唯一门槛，删了会开洞。
    ⇒ 顺带记同一轮的有效覆盖（同一 63 条 fixture 上变异实测）：`family.targetFlags.length===0` **红 4**、`owned.length===0` **红 5**、`!owned.every(isOwnedTarget)` **红 15**、首个 `deny-unparsed` **红 1**、`interpreterPayloadUnparsed(bare)` **红 1**、`TRAP_PAYLOAD` 正则（`trap`→`trapZ`）**红 1**。

    ⑯ **`PublicRepoProvision` 的 `status|trigger|nowMs|detail` 落盘格式：`trigger` 不转义 `|` 当前安全，但别给它传带 `|` 的值**（2026-10-28 复核）：
    `encode()` 用 `|` 拼四段，`fold()` **只折叠换行**（CRLF→空格、CR/LF→空格、trim），**不转义 `|`**。
    `parseStatus` 只取 `parts[0]` 且要求 `parts.size >= 4`（半截文件判 UNKNOWN，方向正确）；`parseDetail` 用 `parts.drop(3).joinToString("|")` **能正确还原含 `|` 的 detail**。
    唯一脆弱点在第 2 段：若 `trigger` 含 `|`，`parseTrigger` 会截断、`parseDetail` 会把 `nowMs` 也当成 detail 的一部分。
    **当前所有实参都是 `PublicRepoProvision.TRIGGER_*` 常量**（`EngineManager` 五处全是 `TRIGGER_ENGINE_START`），所以不构成缺陷 ⇒ **不要改 `fold()` 去转义 `|`**（会改变落盘格式、老文件读不对，收益为零）。真要加带 `|` 的 trigger 时，先给 trigger 单独做一层折叠。

    ⑰ **用不变量跑 fuzz 量 `screen-scope` 的覆盖面：`eval`/`trap` 这两族一度只在 batch3 分支被堵住**（2026-10-28 实测；**该差异已于同日随 #717 合并进 main 而消失**——`3e676a5c` 把 `EVAL_PAYLOAD`/`TRAP_PAYLOAD`/`interpreterPayloadUnparsed` 全部带进 main，本条保留作判据来源与变异覆盖记录）：
    方法＝不变量 fuzz（不读代码、主动找洞）：固定 8 条真实屏命令词（`screencap -p` / `screenrecord` / `input tap` / `input keyevent` / `wm size` / `uiautomator dump` / `dumpsys window` / `am start`）× 20 种包装（裸写、`sh -c "…"`、`sh -c '…'`、`eval "…"`、`eval '…'`、`trap '…' EXIT`、`trap "…" INT`、`;`/`&&`/`|` 拼接、`(…)`、`{ …; }`、反引号、`$(…)`、`echo 'x' # …`、尾随换行、前后空格、`X=1 …`、`if…fi`、`while…done`），`isOwnedTarget` 恒 `false`（空注册表＝最严），**凡是 allow 就是洞**。
    **结果**：
    - `fix/self-audit-…`（基于 main）与 `main`：**160 例里 32 例放行** —— 全部是 `eval` / `trap` 两族（`eval "screencap -p …"`、`eval '…'`、`trap '…' EXIT`、`trap "…" INT` × 8 条命令）。
    - `fix/issue-batch3-…`：**降到 8 例**，且这 8 例全是 `echo 'x' # screencap …` —— **`#` 后面 shell 本来就不执行，放行是对的**（batch3 加了词首注释剥离）。⇒ **batch3 这 160 例实际 0 真洞**。
    ⇒ **纪律**：①`eval` / `trap` 的展开修复**只在 #717（batch3）里**；`#719`（batch4）与 `#733`（self-audit）都基于 main，**这两个合并了也不会带上它** —— 如果作者先合 #719/#733 再合 #717，中间窗口里 `eval "screencap …"` 是放行的。真要拆成两个不重叠的批次，得把 `EVAL_PAYLOAD`/`TRAP_PAYLOAD` 那两段单独摘出来。
    ②写这类 fuzz 时**注释形态要单独分类**（我的不变量一开始把 `echo 'x' # cmd` 也算泄漏，属假阳）——判断"该不该拦"要看**shell 会不会执行**，而不是"命令词有没有出现"。

    ⑱ **`screen-scope.ts` 的引擎侧判据：`#717`（batch3）比 main 多 4 个，其中 3 个在 main/batch4/#733 上仍缺**（2026-10-28 用 diff + 探针逐条坐实）：
    batch3 相对 main 新增的四条判据（`git diff origin/main fix/issue-batch3 -- plugins/dsh-android-bridge/src/screen-scope.ts`）：
    ① `MALFORMED_DISPLAY_OPTION`（`-d=7` / `-dx` 形态）—— **其根因已由 #733 的 `2bbb5049` 修掉**（`displayOptionsIn` 短选项不再吃 `=`），所以 main 上这条路已经堵住，batch3 那条成了第二层保险。
    ② `EVAL_PAYLOAD`（`eval "<cmd>"` 载荷展开）
    ③ `TRAP_PAYLOAD`（`trap '<cmd>' EXIT` 载荷展开）
    ④ `interpreterPayloadUnparsed`（含 `SHELL_C_PAYLOAD` 与**裸解释器段** `BARE_SHELL_SEGMENT`）
    ⇒ **②③④ 当时在 main / batch4 / #733 上仍然缺；现随 #717 合入 main（`3e676a5c`）而补齐**。以下探针结果是**合并前**的对照数据，保留用于复验判据：（`isOwnedTarget` 恒 false，即空注册表最严）：
    ```
    "echo 'screencap -p /x.png' | sh"   → main: allow   batch3: deny-unparsed
    "eval "screencap -p /x.png""       → main: allow   batch3: deny-unparsed
    "trap 'screencap -p /x.png' EXIT"   → main: allow   batch3: deny-unparsed
    "sh" / "/system/bin/sh" / "busybox sh" → main: allow   batch3: deny-unparsed
    ```
    **为什么 `| sh` 那类特别危险**：`echo '<真实屏命令>' | sh` 里，喂入段被 `stripQuotedText` 抹成空、接收段是裸 `sh`（同样无命令词）⇒ 引擎侧两条都不进屏幕命令词面 ⇒ **allow**，而执行时 `sh` 从 stdin 读到命令照跑。**壳侧 `ShellOps.decideScreenCommand` 的 `BARE_SHELL_SEGMENT` 会 DENY_UNPARSED 兜住**（所以执行点安全），但引擎侧先告诉模型"可以做" ⇒ **误导性错误**（模型收到允许、到壳侧才被拒）。
    ⇒ **纪律**：①这 3 条判据的修复归属是 `#717`，**不要**在 #733/#719 里重复写（会与 batch3 冲突且重复）；②若作者按 #719 → #733 → #717 的顺序合，中间窗口里这三个形态在引擎侧是放行的（执行点仍安全）；③`ShellOps.kt` 里 `BARE_SHELL_SEGMENT` 的注释声称「与引擎侧 `screen-scope.ts` 的同构判据同批演进」—— **这句话在 main/batch4/#733 上不成立**，只在 batch3 成立；④查这类漂移最快的办法是**同一批探针在两侧各跑一次**（跨语言 fixture 只覆盖已登记的用例，覆盖不到就看不出来）。

    ⑲ **`parseUiTreeXml` + `pruneNodes` 已用「结构不变量 fuzz」验证过（400 例零违反）—— 别再怀疑栈机/裁剪的结构自洽性**（2026-10-28）：
    方法：随机拼 1~6 个片段（合法开标签 / 自闭合 / 含 `|` 的文本 / 多余 `</node>` / 裸 `<node>`）成 400 条 XML，逐条检查四条不变量：
    ①`pruneNodes` 输出的 `id` **唯一**（`n0/n1/…` 不重号）；
    ②`byId.size === nodes.length`（索引与节点一一对应）；
    ③每个 `parentId` 要么为空、**要么指向存在的 public id**（不悬空）；
    ④`checkUiTreeParse` 拒收时给出的理由必须属于已知的三类（节点数不一致 / 缺 bounds / 根 id 非 0），不得出现意料外的理由。
    结果：**400 例 0 违反**，`parse` / `prune` 均未抛异常。
    ⇒ 这三处此前各修过一个真缺陷（`>` 截断属性区、`|` 分隔符碰撞、自检漏属性丢光），修完之后结构面已经结实；**再往这个方向找只能找到边角**，优先换靶。
    ⇒ **顺带记一次我自己的误判**：看到 `const { pkg, waitMs = 2500, screenId } = args`（`app_launch`）与 `const { action } = args`（`ui_global`）**没有 `?? {}` 兜底**，就怀疑「模型无参调用会 TypeError」。查签名才发现这两处的字段是**必填**（`pkg: string` / `action: string`），框架会校验并传对象；而另外四处写了 `?? {}` 的，字段是**全可选**（`ref?` / `root?`）。⇒ **「有没有兜底」不能只看写法，要看签名字段是否可选** —— 这是"按形式下结论"的又一次（同 `0mvrty8b` 家族）。

    ⑳ **`splitCommandSegments` / `stripQuotedText` 会把「嵌套体」与「引号内容」替换成**一个空格**——别拿「段必须是原文子串」当不变量**（2026-10-28 我因此误报 44 例）：
    `screen-scope.ts:257` / `:263` 里反引号与 `$()` 的嵌套体被 `buf += ' '` 占位，`:319` 的 `stripQuotedText` 同理，顶层分隔符（`;` / `\n` / `\r`）由 `flush()` 直接切掉。所以：
    ```
    "`\n`$"    → 段 " $"      // 原文里没有 " $" —— 换行被占位成空格，属预期
    "&;||(`(`"  → 段 " ( "     // 同上
    ```
    ⇒ **写不变量/断言时正确的做法**：比「段长度 ≤ 原文长度 + 常数」（用来抓死循环/膨胀）、比「`unparsed` 的段不得被判 ALLOW」，**不要**比「段是原文子串」——占位符会稳定制造假阳。
    ⇒ 这条与「注释形态假阳」（⑰）同族：**fuzz 的不变量必须建立在实现契约上，而不是建立在对"应该长什么样"的直觉上**。写不变量前先问一句「实现会不会为了可判定性而改写输入？」——会，就别用「等于原文」类断言。
    ⇒ 顺带记：`splitCommandSegments` 的四条不变量（分隔符只在引号外切段、嵌套执行体再切一层、引号不闭合判拒、`MAX_NESTING = 4`）在 TS 与 Kotlin 两侧**逐条一致**（`MAX_NESTING` 都是 4、`\` 处理都是取两字符、单引号都是找下一个 `'`）；3000 例 fuzz 无死循环、无段长度膨胀。

362. **锚点要锚「符号 + 目标行内容」，不要锚绝对行号；行号锚只在确实无符号可指时用，且必须写明理由（2026-10-30 实锤，#791 计划 B 的模板）。**

现象：`EXECUTION-MAP.md` 里 `scripts/check-bounded-io.mjs:239` 这种行号锚，**只要在它上面插一行代码就判红**——不管插的那行跟被锚定的内容有没有关系。我自己就踩过一次：加三行声明 -> `check-code-map` 报 `anchor-content-drift`，最后是靠把新增代码挪到锚点**之后**绕过去的。那是治标：下一个在这个文件里加代码的人会再踩一次。

真因：`path:line` 里的 line 是**绝对行号**，漂移判据比的是「这个行号上的内容变没变」。任何上方插入/删除都会让同一条锚点指向别处，于是它报的不是「你改坏了什么」，而是「你动了这个文件」——**判据表达的东西错了一位**。

修法：改成 `path#Symbol@<hash>`，hash 是**目标行内容**的哈希（不是符号定义行的）。判据变成「该符号体内是否还含这一行内容」，于是：插行不红（内容还在），改内容才红（内容消失）。本仓模板见 `EXECUTION-MAP.md` K06 行 -> `scripts/check-bounded-io.mjs#scanSource@0bc35a00`；早先同形的例子是 `check-contract.mjs#collectConsumedSlots@2c28ea38`（原先也是 `:165` 行号锚，同样害过一次）。

推导方式：用门禁自己的推导器，**不要手工猜**——

```
node -e "import('file:///'+process.cwd()+'/scripts/check-code-map.mjs').then(m=>{const fs=require('fs');const src=fs.readFileSync('scripts/x.mjs','utf8').split('\n');console.log(JSON.stringify(m.deriveAnchorFor(src,123)))})"
```

返回 `kind:'symbol'` 就直接用；返回 `kind:'content'`（`symbol:null`）说明该行不在任何具名符号体内（常见于顶层 `if` 自检块、匿名箭头函数里的行），此时才允许保留行号锚，**并在同一条目里写一行理由**，说明为什么指不到符号。

纪律：**不要为了省事跑全量 `--derive-anchors`**。它会一次性把整份 `EXECUTION-MAP.md` 的锚点全改形（实测 1392 条、696+/696-），把一个单点改动变成无法评审的巨型 diff，还容易连带改错语义。只改你**确实需要改**的那几条。迁移 917 条是独立计划，不是顺手做的事。

⇒ 同族判据：任何「按位置定位内容」的校验，位置一变判据就失真。锚点要绑**内容**或**符号**，不能绑**坐标**。

363. **改锚点别手工算行号差，用 `--only <path>`：它只刷你列出的文件，其余一字不动（2026-10-30，`--only` 落地时补记）。**

现象：`--derive-anchors` 会一次性改写整份执行地图的**所有** legacy 锚点（实测 1392 条、696+/696-）。而实际最常见的场景是「这次只动了三个文件，只想刷这三个文件」。此前只能手工算行号差再逐条改坐标——非常脆，`#1075` 那批就因此返工过一次（还顺手把两处语义早已错位的锚点改错了）。

修法：`node scripts/check-code-map.mjs --only <path>[,<path>...] [--refresh-anchor-baseline]`。四条判据，每条都能判红：

- **越界即错**：路径不在执行地图里、或该文件在文档中没有任何锚点 -> exit 2，不静默跳过。静默跳过 = 「我以为刷了，其实没刷」。
- **只动 listed**：未列出的文件在文档里一字不改（有负控守着，见下）。
- **推不出锚点仍硬失败**：exit 1，绝不回退成行号锚（那正是要淘汰的形态）。
- **与 `--refresh-anchor-baseline` 联用**：先改写文档锚点、再用**改后的新内容**重新解析并重铺基线。顺序反了会把刚生成的符号锚当成「新引用」而判红。

三条负控（都要能判红，缺一即这道门禁没在盯）：

1. listed 文件坐标陈旧 -> 被修正（旧行号锚剩余 0/N，且产生 `#Symbol@hash` 形态）；
2. **未 listed 的文件同时陈旧 -> 必须保持原样**（这条才是「真的只动 listed」的证明，前一条单独存在时，即使实现改成了全量刷也会绿）；
3. 传不存在的路径 -> exit 非 0。

幂等：同一 `--only` 连跑两次，第二次 `改写 0 处引用`，基线与文档 SHA-256 都不变。

⇒ 注意 `--only` 只解决**作用域**，不解决**推导**：它复用 `deriveAnchorFor` / `deriveSymbolAnchor`，与 `--derive-anchors` 同一套逻辑（两套推导必然漂移，而漂移正是锚点要解决的问题）。所以内容在符号体内不唯一时它照样硬失败——那时该做的是换一行锚、或给 `#expect`，不是绕过门禁。
364. **会整体改写受版本控制文件的工具，默认行为必须是「不改动」——`--derive-anchors` 曾默认落盘（2026-10-30 实修）。**

现象：`node scripts/check-code-map.mjs --derive-anchors` 一条命令就把整份 `EXECUTION-MAP.md` 改写掉：实测 1169 处引用、693+/693-。它本来是个「锚点形态迁移工具」，却和**校验路径共用同一个入口**，而且**默认就 writeFileSync**。

真因：把「危险动作」写成了默认值。这个脚本日常被这样调用——

```
node scripts/check-code-map.mjs            # 校验，天天跑
node scripts/check-code-map.mjs --self-test
```

手指记住的是 `--derive-` 前缀，`--derive-anchors` 与 `--derive-dry-run` 只差一个词。误跑前者 = 整份文档被改写，而且从 diff 里根本看不出「你只想试一下」。我自己就这么踩过一次，靠 `git checkout` 才恢复。

修法：**默认 dry-run**，只打印将改动的条数与前后 sha256；必须显式 `--write` 才落盘。

```
$ node scripts/check-code-map.mjs --derive-anchors
DRY-RUN（未落盘）：
  将改写 1169 处引用 -> docs/AGENTS/EXECUTION-MAP.md
  sha256 docs/AGENTS/EXECUTION-MAP.md: 5a11e5ebc8257613 -> 2908c39a5d139d13
  文件字节未改动。
  确认无误后加上 --write 落盘
EXIT=0

$ node scripts/check-code-map.mjs --derive-anchors --write
已落盘（--write）：
  改写 1169 处引用 -> ...
```

两条负控（缺一即这个保护没在盯）：①**不加 `--write` -> 文件字节 SHA-256 不变且 exit 0**，并打印「dry-run / 未落盘」字样；②加 `--write` -> 文件真的被写入。只测②会漏掉「默认仍然是写」这种回归。

usage 首行写死了这条：`--derive-anchors 与 --only 默认 dry-run 不落盘，必须显式加 --write`。

⇒ 同族判据：凡「一条命令能大范围改写受版本控制文件」的工具，问一句「默认值是哪边」。默认可写 + 与常用入口共用一个前缀，是误操作的标准配方。反过来，默认不可写 + 显式开关，误跑最多得到一段报告。

365. **「刷新锚点」是两步，不是一步：改文档坐标（doc）与登记基线条目（baseline）必须同批，否则中间态一定是红的（2026-10-31，`--only` 首次实战撞出）。**

现象：另一个会话按「先跑一次看看」跑了 `--only`，两件事同时出问题：

1. **它以为在 dry-run，实际已经写盘**——`改写 7 处引用` 是真的落到了文件上，第二次跑变 `改写 0 处`；
2. **改完立刻红**：`check-code-map` 报 2 项 `symbol-unbaselined`，只能再跑一次 `--refresh-anchor-baseline` 收尾，而那条路正是被限制的（它做全集重写）。

真因（两条都不是笔误，是设计缺口）：

- 第 1 条：`--only` 与 `--derive-anchors` 是同一类「改写受版本控制文件」的动作，却只有后者有 dry-run 保护。**同类工具必须同口径**，否则用户按上一个工具的习惯用下一个，就会误写。
- 第 2 条：锚点数据实际存在**两处**——文档里的 `path#Symbol@hash` 与基线里的 `symbolHashes[path#Symbol@hash]`。改一处不改另一处，`check` 必然判 `symbol-unbaselined`。工具只改了自己「看得见」的那一半，把收尾推给用户，而收尾工具恰好是受限的那个。

修法：

- 默认 dry-run，`--write` 才落盘，并打印「将改写 N 处」+「将新增 M 条 symbolHashes 基线条目」+ 前后 sha256；
- `--write` 时**同批**写两处：文档坐标 + 该批锚点对应的 `symbolHashes` 条目，同时**退休**被替换掉的 `sourceLines` 键（只动 listed 文件相关的键，其余一个不碰）；
- 落盘后就地打印「下一步：node scripts/check-code-map.mjs —— 这一次就应该是 PASSED」。

三条负控（缺任一条都证明不了「同批」）：

1. 不带 `--write` -> 文档与基线**字节都不变**，且打印将改数；
2. 带 `--write` -> 文档真写**且基线同批更新**，随后**一次** `check-code-map` 就 `PASSED`（不需要任何额外命令）；
3. **只写文档不写基线 -> 必须复现 `symbol-unbaselined` 并 exit 1**。这条是核心：它证明「同批写基线」不是冗余步骤，而是那条缺失的环。前两条单独存在时，一个只改文档的实现也能全绿（只要你事后手工补基线）。

⇒ 同族判据：**凡「一处数据有两份表示」，改一份的工具必须同时改另一份，或者明确拒绝执行。** 把一致性推给用户的下一步操作，等于把红推给用户；而用户的下一个动作通常是「再跑一次别的工具」，那正是最容易做错的时刻。

343. **同一判据在两个平台给出不同结论：`tar -tf` 在 Windows 上输出 CRLF，成员名带尾随 `\r`**：修 `check-combo-cache` 的单文件缓存漏检（#1195）时，构造了一份只含 `home/.dsh/profiles/web/.combo-cache`（无尾斜杠）的 tar 验证判据，Windows 工作树上却判绿、Linux 上判红。真因是判定用路径**分段**比较 `name.split('/').includes('.combo-cache')`，而 Windows 上 `tar -tf` 的输出行尾是 CRLF，分段拿到的是 `'.combo-cache\r'`，与 `'.combo-cache'` 不等——判据静默失效，不报错、不 SKIP、不崩，计数与输出全都「看起来正常」。这类缺陷最容易漏的原因是开发机 Windows / CI Linux：本地绿而 CI 红会被误读成环境问题，反之亦然。修法是**在读入处立即归一化**（`split('\n').map(l => l.replace(/\r/g, '').trim())`），不要指望每条判据各自处理。识别形态：凡是解析外部命令文本输出（`tar -tf`、`git status --porcelain`、`adb shell ls`）再按路径/字段比较的门禁，都该把成员名 `JSON.stringify` 打出来看有没有 `\r`——比读代码快。个人记录见 `docs/contrib/kelai141/2026-10-31-crlf-tar-members.md`。

344. **改了被引用文件的行号，`check-code-map` 会红——而它看起来像"门禁自己坏了"**（2026-10-31 两次实锤）。

现象：一个**纯文档** PR（只往 `gotchas.md` 插了 31 行）+ 一个**纯 CI 配置** PR（往 `pr-gate.yml` 插了 8 行），各自挂掉两条看起来毫不相关的门禁：
`顶层脚本测试门禁`（报的是 `check-code-map-anchors.test.mjs` 的"对照组必须通过"失败）与 `制度性门禁`（报 `anchor-content-drift`）。

真因：执行地图的锚点是 **`文件:行号` + 期望内容前缀**。被引用文件一插行，同一批锚点全部指向错误的行；对照组拿真实仓库跑 `check-code-map` 自然失败，所以最先喊疼的往往是**测试门禁**，不是地图门禁。

修法（按工具设计，不放宽断言）：
- 受影响锚点改到实测新行号，**并补 `#expect=<该行去缩进后的 URL 编码前缀>`**——只改行号不补 `#expect`，会继续报 `missing-anchor-expectation`；
- 跨多行的**范围引用**（`:113-148`）不适合当锚点，改成按名称引用（"`pr-gate.yml` 的 `compile` 作业"），下次位移不再误报；
- 表格里的裸锚点要加反引号，否则 ` |` 会被算进期望前缀。

防呆：改动前先想一句——**我要动的文件，有没有被 `EXECUTION-MAP.md` 按行号引用？** 有就先准备好重钉；本地跑一次 `node scripts/check-code-map.mjs` 比等 CI 七分钟便宜。

## 同一个概念（注入集）在两处实现，改一处只会在下一道门禁才报

**现象**：`v0.15.x` 接入 `dsh-plugin-subscriptions`（vendored，`plugin-dirs.json.externals` 已登记、`profile-web.cordis.patch.yml` 已挂载、`vendor/` 里 `lib/` 已构建），全链却卡在：

```
== 挂载集校验（arm64）==
权威 patch 挂载了注入面之外的包（反向差集）: dsh-plugin-subscriptions
拒绝打包（arm64）：patch 挂载集校验失败
```

**真因**：「注入集」这一个概念在两条链里各有**两处**实现，且都硬编码了 `dshmarketplace-plugin`：

| 用途 | 本地链 `build-apk-013.ps1` | 云端链 `build-apk.mjs` |
|---|---|---|
| ① 注入源 | `$market = $externByName['dshmarketplace-plugin']`（L297-323） | `const market = externalNamed('dshmarketplace-plugin')` |
| ② 挂载门禁入参 | `... @pluginDirs $market`（L428） | `...pluginDirs, market`（L373） |

只改 ① → 包确实进了快照，但 `check-patch-mounts.mjs` 的注入集是**命令行传进去的**（不读 `plugin-dirs.json`），仍只收到 marketplace 一个 → 依旧判红。必须两处一起改：注入源遍历 `externals` 全部，挂载门禁也传 `externals` 全部。

**为什么容易只改一半**：两处相隔一百多行、函数形态不同（一处拼参数、一处拼 splat 数组），且 `check-patch-mounts` 的入参看起来像「调试用的额外目录」，看不出它是「注入集」这个概念的第二个定义点。

**判据（下次怎么避免）**：
- 见到 `<概念>` 被写进两个不同位置（尤其是「配置读取」与「门禁入参」各写一次），先问「这俩是不是同一个集合的两个副本」；
- 修「往集合里加一项」这类问题后，**先跑下游门禁再跑全链**——本坑用一个 `node scripts/check-patch-mounts.mjs <patch> <dirs...>` 就能秒验，不必等 20 分钟全链；
- 定理化表述：**局部正交 ≠ 全局成立**。改动在局部看是对的（包确实注入了），但全局语义（挂载集必须 ⊆ 注入集）要由另一处的同一概念共同满足。

**同族（今晚三条都是这个形态）**：
- 改被引用文件的行号 → 顶偏执行地图锚点（漂移检查只在行移动时报警，救不了「本来就指错」）；
- 测试读了未声明的输入 + CI 允许 build cache → 任务 FROM-CACHE，断言失效被缓存掩盖（「测试通过」局部成立，「测的确实是当前代码」全局不成立）。
- **名字→集合：每扩一处，都要搜一遍所有「按名字取」的地方**。同一形态今晚出现四次，每一次都是「把某个概念从单个名字扩成集合时，另一处按名字取的地方没跟着扩」：
  1. **注入源**：`$externByName['dshmarketplace-plugin']` → 新登记 external 不进快照；
  2. **挂载门禁入参**：`... @pluginDirs $market` → 门禁的「注入集」定义仍只有一个名字，包注入了却判「注入面之外」；
  3. **降级写回**：降级循环只降 marketplace、只回写它的降级副本 → 其它 external 造出降级副本却仍以原始源注入（未降级 ES2022 进产物，浏览器语法下限门禁判红）；
  4. **`$marketDeg` 覆盖**：扩完循环后残留的 `$externStaged['dshmarketplace-plugin'] = $marketDeg` 把结果改回原始源——**改了循环却漏了那行覆盖**。
  判据（下次怎么避免）：扩集合时用一条命令把按名字取的地方全找出来，例如 `grep -n "\$externByName\['" scripts/build-apk-013.ps1` 与 `grep -n 'market\b' scripts/build-apk*.{ps1,mjs}`；改完先跑下游门禁（`check-inject-completeness`）再跑全链。
- **幂等的观测点在建链逻辑，不在构建层**：`build-snapshot-013.mjs` 每次构建先 `rm -rf stage`（L106），所以「连跑两次构建看 `kept=1`」永远看不到——第二次跑时链已被删、必然重建。要验幂等必须把那段 farm 逻辑拎出来单项测（见 `scripts/farm-link-idempotency.test.mjs` 三断言：① `made=1/kept=0` 且 `readlink === want`；② 第二次 `made=0/kept=1`；③ 反证——建链写回宿主绝对路径则 `kept` 恒 0）。**判据的输入物变了，判据没跟着变——而且要先用数据定口径（字面目标 vs realpath），否则会把「换实现」写成「改判据」。**
- 变异测试直接改仓内文件且**没有复原钩子** → 被 Ctrl-C / 超时杀死后仓库停在变异态（实测 `scripts/check-code-map.mjs` 停在 `if (t === '') continue`），下一个 PR 可能把变异当自己的改动提交。「测试跑完会复原」局部成立，「被中断时也会复原」全局不成立。

## PS1 的 `//` 是合法裸词：语法检查全绿也会在运行时才炸

**现象**：`build-apk-013.ps1` 里写了 `else { $externStaged[$nm] = $dst }   // 降级成功`，三条检查全绿，真跑链却炸：

```
//: build-apk-013.ps1:396
The term '//' is not recognized as a name of a cmdlet, function, script file, or executable program.
```

**为什么三道都没拦住**：

1. `[System.Management.Automation.Language.Parser]::ParseFile(...)` → `语法错误 = 0`。PowerShell 里 `//` 是**合法的裸词（bareword）**，语法层面完全通过，只在**求值**时要找一个叫 `//` 的命令。
2. `check-code-map.mjs` 只看锚点行的**内容前缀**，不看这一行是否可执行。
3. 只有真跑一次链才暴露。

**判据**：**语法合法 ≠ 可运行**。改 `.ps1` 后不能只报「语法错误 = 0」当证据——必须真跑一次（哪怕是 `-Fast`/`-OnlyAbi` 的一小段），或至少执行到含该行的分支。同理适用于其它语言里「语法合法但求值才失败」的写法（如 shell 里未加引号的裸词）。

366. **判据看拼写，危害看效果：闸/净化器的判据必须建立在解析求值后的结果上，不是输入的字面形状**（2026-11-01，同一晚两处独立实例）

    形态：判据拿**输入的字面形状**做判断，而真正的危害取决于**解析/求值后的结果**。两者一旦不是同一个集合，判据就会在错误的一侧放行、在正确的一侧拒绝——守护变成改规矩。

    实例一（#1204② → #1287③，`scripts/lib/symlink-sanitize.mjs`）：净化器判 `relSegments.includes('..')`，只看链接目标**字面量里有没有 `..`**，从不看**解析后是否仍在 stage 树内**。于是 `usr/bin/../bin/bzdiff`（拼写含 `..`、解析后 = `stage/usr/bin/bzdiff`、完全在树内、旧实现能算成 `relLink="bzdiff"`）被当成越界链**删掉**；而危害本来只发生在解析结果跑出树外时（如 `../../../../outside/passwd`）。修法：按字面量 `resolve()`，再判结果是否仍在 `stageRoot` 内——越界判据还在，且更准（该修在 PR #1298，合入后代码侧即与本条一致；在此之前 main 上仍是"看段"的那一版）。

    实例二（#1210 → #1286，`plugins/dsh-android-manage/src/ui-tree.ts`）：bounds 形状闸写成**锚定**的 `^\[-?\d+,…\]\[…\]$`，而同文件两个解析器用**不锚定**的 `exec`。三份口径两份宽、一份严，严格的那份恰好是失败代价最大的那份——闸判红是**整树级**（`android_ui_tree` 直接返回错误、零节点），解析器判负只丢一个节点。于是尾随一个空格的 `"[0,0][1080,2400] "` 从「丢一个节点」升级成「整棵树不可用」。修法：抽出单一 `BOUNDS_RE`，闸与解析器共用，两侧接受同一集合（已由 #1297 落地）。

    为什么这两个是同一形态：`..` 与锚定 `^…$` 都是**在文本上判断"看起来危不危险"**，而 `resolve()` 后的路径、`exec()` 能不能取到数字，才是**实际会怎样**。同一份语义存在两份判据时（净化器 vs 解析器、闸 vs 解析器），只要它们接受不同集合，"守护"就变成了"另一条规矩"。

    正确做法：
    ① 判据建立在**解析/求值后的结果**上（`resolve()` 后的路径在不在树内、`exec()` 取不取得到坐标），不是输入的字面形状；
    ② 同一语义**只留一份**判据（抽出共用常量/函数），让闸与它守护的解析器**接受同一个集合**——「闸绿 ⇔ 每个节点都能被该解析器处理」，否则闸的失败不再是被守护操作失败的证据；
    ③ 收敛方向由**失败模式**决定，不由口味决定：两侧都要动时，选让"局部降级"而不是"全局拒绝"的那一侧（实例二因此收敛到宽的那一版，并在注释里写明为什么）。

    识别信号（最有用的一条）：**当闸的失败代价大于它所守护的操作时，先去核对两侧判据是不是同一集合。** 具体表现：闸判红导致整体不可用、而它守护的解析器只会丢一条；或者「改前能用、改后整块不可用」而输入只差空白/前缀这类无关字符。核对方法是把两侧对同一批输入的结论逐条比对——实例二的测试就是这么写的（不举例，直接断言「闸的结论 == 解析器能否取到数字」），任一侧被改回去都会立刻红。

    同型提醒：判据里凡出现 `includes` / `startsWith` / 锚定正则 / 白名单字面量，先问一句——**我判的是它的拼写，还是它求值后的效果？** 拼写判据天然比效果判据更严，而"更严"落在守护位置上，等于"更容易把可用状态判成不可用"。

367. **vendored 插件用裸 tag + `:has()` 注入全局 CSS，靠特异性抢赢宿主；宿主样式改动必须验计算值**（2026-11-01，issue #1288 第 2/5/8 条实锤）

    现象：手机竖屏设置页**一级列表正常、二级页标题只剩半截**（顶部条被 Android 状态栏遮住）。这个「一级好二级坏」的对照非常容易被误判成「全局头部容器有问题」或「壳侧没推 insets」。

    真因：vendored 的 `dsh-plugin-subscriptions` 在 `apply()` 里往 `document.head` 注入了一条**裸 tag 选择器**的全局规则（注释自称 "settings panel breathing room"；**定位不要写行号**——每加一句注释就漂，用 `document.querySelector('style[data-plugin="dsh-plugin-subscriptions"]')`）：
    `div[role="dialog"][aria-modal="true"]:has(> nav) { padding-top: 14px; }`
    它本意是给**宿主**设置面板加一点顶部留白，实际效果是：特异性 `div`+`[role]`+`[aria-modal]`+`:has(>nav)` = **(0,2,2)**，压过宿主 `dsh-client-ui-responsive` 手机形态的面板规则 `html[data-dsh-mobile-form] [data-dsh-settings-dialog]` = **(0,2,1)**，把面板 `padding-top` 从真实顶部 inset（实测 **24px**）压成 **14px**。宿主的地方**根本没有内联样式**、也没有 `!important`，所以从「我自己写的 CSS」这一侧怎么读都读不出问题。

    为什么用户报的是「一级好、二级坏」：**那是 0972fc24 及更早版本的形状**——当时一级页顶部条是 `position:absolute; top:var(--dsh-mobile-top-inset)`，绝对定位**不吃面板 padding**；二级页顶部条在正常流里，就站在那 14px 上，状态栏一盖标题上半截没了。`issue #1288` 里已把两级统一成正常流（`position:relative`），所以**从那一版起两级都吃面板 padding**：这条优先级对两级同时成立，不再只影响二级页。写这条时别把旧版本的现象当现行事实。

    识别法（不靠猜）：
    1. `getComputedStyle(el).paddingTop` 与**期望值**不符（本例 14px vs 24px）——**先怀疑有外来规则，而不是自己写错**；
    2. 遍历 `document.styleSheets`，对每个 `rules[i].selectorText` 做 `el.matches(sel)`，把命中且含该属性的规则按顺序列出来：本例列出两条，一条是插件的 `(0,2,2)`、一条是自己的 `(0,2,1)`，胜负立刻可见；
    3. 看 `el.getAttribute('style')`：本例是空，可**直接排除内联样式**，把范围锁定在样式表；
    4. 查注入来源：`document.querySelector('style[data-plugin]')` 一眼看出是哪个插件干的（该插件给自己打了 `data-plugin="dsh-plugin-subscriptions"`）。

    正确做法（两层，缺一不可）：
    - **根因侧**：在 vendor 里把规则收窄到它该管的形态 —— `html:not([data-dsh-mobile-form]) div[role=dialog][aria-modal=true]:has(> nav)`。手机形态的顶部留白本来就该由宿主按真实 inset 负责，插件不该插一手；桌面行为不变。两份打包副本（`lib/client.js` + `lib/client/index.js`）必须同步改，并登记 `PROVENANCE` 差异表。
    - **防守侧**：宿主把选择器特异性提到 (0,4,1)（加 `[role='dialog'][aria-modal='true']`），插件若再回归也压不回去。注释里写明「这条是在和 vendored 插件抢优先级」并指向对方行号，否则会被当成冗余选择器删掉。
    - **不用 `!important`、不用 `:has()` 在自己的包里**（本包要在老内核上生效）。

    判据：**宿主样式改动后必须验 `getComputedStyle` 的计算值，不能只看自己写的 CSS**。本例实测 `panelPaddingTop 24px / bar.top 24 / 标题 top 38` 才算过；负控把面板 padding 打回 14px 并按用户机型把状态栏模拟成 38dp，标题被遮 **10px** 才算红。

    同型提醒：`document.head` 里的全局规则是**跨插件共享面**。凡是「按 tag + 属性 + `:has()` 猜宿主结构」的注入，都在赌宿主结构不变、且赌自己不是最后一个写入者。判据要落在**计算值**上，别落在「我写了什么」上。

368. **门禁里“这里不测”的注释比漏测判据更危险：它把缺口写成了决定**（2026-11-04，issue #1131 实锤）

    现象：`check-snapshot-fingerprint.mjs` 已经断言 `sha256(assets/snapshot.tar.xz) == assets/snapshot.sha256`，
    也校验 `plugin-hard-manifest.json` 的**结构**，但**不比对**它的 `fingerprint` 字段。而这个字段是
    `build-hard-manifest.mjs:121` 用 `createHash('sha256').update(readFileSync(snapshot))` 写进去的
    ——**就是 tar 字节的 sha256**。于是「陈旧清单 + 新 tar」能一路绿灯通过门禁，装到设备上才以
    `hard-bundle-selection-unverified` 拒绝启动引擎（界面正常、引擎不干活）。

    真因不是「忘了写判据」，而是门禁里有一段注释**主动论证不该写**：

    > `fingerprint` 只做「存在且形如 sha256」的弱校验：它与 `snapshot.sha256` 的强对账由上面的主判据负责，
    > 清单里那份是构建期冗余记录（两份可能来自不同 ABI 的同一 tar，不在这里比字节）。

    这条理由是**错的**：同一 tar 同一哈希，与 ABI 无关；「可能来自不同 ABI」恰恰说明它们必须相等。
    但它的**形态**很有说服力——引用了真实字段、给了听起来合理的技术理由、还暗示「上面已经测了」。
    后来人读到会当成已决策事项跳过，而不是当成缺口。**漏测判据会被 review 抓到；写成理由的豁免不会。**

    识别法（可机械执行）：
    1. 在门禁/校验器源码里搜这组措辞：`不必`、`无需`、`不用`、`不在这里`、`只做`、`弱校验`、`由上面负责`、`冗余记录`；
    2. 每条逐字问三问：**这个理由今天还成立吗**（当时的限制是否已被上游改掉）？**它说的「上面已经测了」是真测了还是也豁免了**？**如果不豁免，代价落在谁身上**（构建期红 vs 用户装完才发现）；
    3. 对答案里出现「可能」「大概」「通常」的，一律当成**待验证假设**，用一次临时探针算一遍再决定。

    本例的机械验证只花一分钟：读 `build-hard-manifest.mjs` 那一行，确认 `fingerprint` 的字面来源。

    正确做法：把豁免改写成**判据 + 保留原文**。即删掉错误理由、写下更正与为什么错（本例保留了
    「此前写着…那条理由是错的」），再补上判据：三者必须相等
    `sha256(tar) == snapshot.sha256 == plugin-hard-manifest.json.fingerprint`，并在 Gradle 的
    `merge*Assets` 前置检查里也判一次（让「直接 gradle」当场红，而不是交出坏包）。

    判据与负控：门禁 `--self-test` 增两条——清单 fingerprint 换成别的代必须红、同代必须绿；
    Gradle 侧用临时夹具跑真任务（tar 换掉不改声明 → FAILED；三者改对 → BUILD SUCCESSFUL）。
    资产缺席时必须打印 `SKIP assets-absent` 并计入 SKIP，**静默跳过**会让以后分不清「没资产」与「判据失效」。

    同型提醒：**判据的注释也是判据的一部分**。凡在门禁里写「这里不测 X」，必须同时写清「那 X 由谁守」并
    附上可点的行号；写不出「由谁守」，写的就是缺口本身。

369. **顶层 `@Test fun` 在 Kotlin 里能编译通过但**永不运行**——唯一的信号是测试数对不上**（2026-11-04，issue #1345 实锤）

    现象：给 `ForegroundPageRecoveryPolicyTest` 追加了 3 条用例，`gradlew testDebugUnitTest` **BUILD SUCCESSFUL**，
    但测试报告里 `tests=9`，而源码里明明有 12 个 `@Test`。

    真因：文件末尾的**类闭合花括号之后**追加了 `@Test fun`。Kotlin 允许顶层函数，所以语法完全合法、
    编译通过；但 JUnit4 只收集**类内**方法，顶层函数不是测试。于是「加了测试」这件事没有任何编译期
    或运行期反馈——**测试数才是唯一的外部信号**。

    为什么这条比锚点更坑人：
    - 锚点漂移会**红**（门禁拦住）；这条**全绿**；
    - 它正好会让你误判「判据不灵」：写负控（故意改坏源码看用例红不红）时，用例压根没跑，
      于是变异之后仍然 green —— 看起来像「这条判据守不住东西」，实际是**判据根本没执行**。
      本次第一轮负控「没红」就是这个原因，差点把一条有效的判据当成无效。

    识别法（三秒）：
    1. 看 `app/build/test-results/**/TEST-*.xml` 里 `tests=` 计数；
    2. 与源码里 `grep -c '@Test'` 的条数对比，**不相等就是有东西没进收集器**；
    3. 若不等，看文件末尾的类闭合花括号之后还有没有 `@Test`（最常见就是追加在文件尾）。

    守卫建议（**未落地**）：在 `check-kotlin-test-count.mjs` 里加一条「每个测试类：XML `tests=`
    必须 >= 源码里该类块内的 `@Test` 条数」，不等即红。这个方向比源码解析稳——它天然对齐
    「实际跑了多少条」这个事实。

    我试过另一条更早的守卫（逐文件扫 `@Test` 所在位置的大括号深度，深度 0 即判红），**没有采纳**：
    Kotlin 的字符串字面量里到处是 `{}`（本仓测试里有大量 `"{0}"`、JSON 片段），不处理字符串就
    会大面积假红；而完整处理原始字符串 `"""`、转义与模板 `${...}` 的成本，已经超过它对一条
    低频陷阱的收益。**宁可留一个诚实的建议，不发布一条吵人的门禁。**

    同型提醒：任何「测试没跑」的形态都比「测试跑了但失败」危险一个量级——失败会吵，没跑不会。
    所以搬运/追加测试后，**先对齐测试数再谈判据灵不灵**。

370. **同一条代码线第二次修改时，最容易把上一次刚堵的静默兜回去**（2026-11-04，issue #1374 实锤，第三次同类）

    形态：`#1375` 刚把 `publishBundle` 里的 `rename(...).catch(() => {})` 改成显式 `AggregateError`，
    并加了源码契约测试守着。几个提交之后做 `#1374`（同一函数的 deferred commit 分支），
    我在新增的 `commit()` 里写了 `await rm(...).catch(() => {})` —— **同一个洞，同一段代码，原地挖回去**。
    CI 红在 `#1375` 留下的那条契约测试上，我自己新写的用例全绿，所以本地一点问题都看不出来。

    为什么总会这样：
    - 修改者（我）心里想的是「这次是新分支/新语义」，下意识把新代码当**绿地**写，而 `.catch(() => {})`
      又是清理类代码的肌肉记忆；
    - 自己新写的判据只会覆盖**新语义**，天然不会去守旧约束；
    - 旧契约测试在同一个文件里，但**不在我要跑的那条命令里**。

    识别法（一条，成本极低）：**改完之后，先跑「被改文件已有的契约测试」，再跑自己新写的用例。**
    命令通常短得可以直接抄：
    ```
    node --test scripts/asset-bundle-publish.test.mjs      # 该文件的历史契约
    node --test plugins/<plugin>/test/<自己新写的>.test.mjs
    ```
    顺序很关键：先跑老的能立刻暴露「我把旧约束改坏了」，先把老的跑绿，再谈新的。

    加固法（防复发）：新用例里**主动抄一条老约束**。本例在 `#1374` 的套件里也断言了
    「`publishBundle` 内不得出现 `.catch(() => {})`」，于是这条洞被**两套**判据同时守着——
    老的那套万一被谁改松，新的这套仍然会红。

    同型清单（本仓已有三次）：
    - `#1300`：把「未触发」误判成「已通过」；
    - `#1439`：括号/转义改坏了自己刚加的分支；
    - `#1374`：把 `#1375` 刚堵的静默 catch 写回去。

    一句话：**静默 catch 是肌肉记忆，契约测试是免疫系统；肌肉记忆每次都在，免疫系统只有你记得去跑时才在。**

371. **构建顺序错位会长得像真缺陷：先怀疑环境，再怀疑代码**（2026-11-04，issue #1374 实锤）

    现象（一模一样的两次）：本地跑 `check-plugin-tests`，`dsh-android-linux-env` 报 4 个测试文件全红，
    `ℹ pass 46 · fail 4`，失败信息是 `test failed`、看不出原因。第一反应是「我改的门禁把别人的东西搞坏了」。

    真因：**它的构建先失败**，测试根本没跑起来。构建日志里只有两行：

    ```
    src/index.ts(30,78): error TS2307: Cannot find module '@dsh-android/dsh-shell-termux'
    src/index.ts(127,34): error TS7006: Parameter 'pkg' implicitly has an 'any' type
    ```

    第一条是真因（缺依赖包的类型），第二条是它的**连带**（类型解析失败让 `pkg` 退化成 `any`）。
    而依赖包 `dsh-shell-termux` 就在仓库根目录、源码也在——**它只是没构建**，没有 `lib/*.d.ts`，
    于是 `tsc` 找不到声明。

    为什么难认：测试门禁只报「测试失败」，不报「测试压根没跑起来」。而 node:test 对
    「import 失败」的表现就是每个文件一条 `test failed`，与真的断言失败长得一样。

    识别法（顺序很重要）：
    1. 看到**整个文件**都红、且失败信息只有 `test failed`（没有断言/期望值）⇒ 先怀疑**加载失败**，
       不是断言失败；
    2. 直接单独跑该插件的 `npm run build`，看它是 exit 0 还是非 0——这一步能立刻分开两类；
    3. 构建失败里如果出现 `TS2307 Cannot find module '<兄弟包>'`，去看那个兄弟包有没有 `lib/`；
       没有就先构建它（本仓的依赖图是有序的：`dsh-shell-termux` → `dsh-android-linux-env`）；
    4. 修完兄弟包再回头跑，`TS7006` 之类的连带错误通常自己就消失了——**不要逐条去改那些连带错误**，
       它们的根因是第一条。

    一句话：**「整个文件红 + 无断言细节」= 环境/加载问题；有具体期望值与实际值才是代码问题。**
    先分清这两类，能省掉一整轮改代码的时间。

    同轮的相关教训：这也是 `check-plugin-tests` 后来加「缺产物 → 按需构建，三态可 grep」的动机之一
    （`built-on-demand` / `build-failed` / `lib-absent-after-build`）——把「环境没就绪」与
    「代码有缺陷」在输出上分开，别让人再去猜。

372. **`check-runs` 为 0 不是「还没起跑」，而是「从未入队」；PR 记录还会永久卡死**（2026-11-04，`#1494`/`#1503` 实锤）

    现象：`gh pr checks` 报 `no checks reported on the ... branch`，反复重推也起不来，而同一时刻别的分支正常起跑。
    真因两条：① 平台停摆窗口内发出的 `pull_request` 事件被丢弃；② 该 PR 记录已坏——**后续 `synchronize` 也不被接收**。
    判据：只看 `gh api repos/<o>/<r>/commits/<sha>/check-runs --jq .total_count`（0 = 没入队），不要用 `gh pr checks` 的措辞去猜。
    修法：**从同一个提交新开分支 + 新 PR**（`#1494→#1497`、`#1503→#1532→#1534`），旧 PR 留一句「被 X 取代」。
    反例（都吃过亏）：推空提交想触发 `synchronize`——新 sha 的 `workflow_runs` 仍是 0；关掉再开——会撞「branch was force-pushed」而无法重开。

373. **执行地图的锚点重钉不产生任何用户价值，能零位移就不要重钉**（2026-11-04，`#1495`/`#1485`/`#1534` 实锤）

    现象：一次改动吃掉整轮时间在锚点上，交付物却毫无变化；重钉还会连环撞上基线键与 prose。
    优先顺序：① 新文件（不制造位移）；② **同行替换**；③ 才轮到重钉。
    判据：`git diff --numstat` 左右相等（如 `5 5`）= 零位移，地图一行都不用动。
    实例：`#1495` 原先 8 行插入位移 20+ 锚点、改一次没驯服，改写成一行的 `pingOutstanding = false; freezeReloaded = false` 后 `1 1`；
    `#1485` 把锁声明并进既有常量行、签名改 `= synchronized(lock) {`，`3 3`；`#1534` 五处全同行替换，`5 5`。

374. **「文件存在但读不出来」不等于「文件不存在」：退避状态必须区分 Corrupt 与 Missing**（2026-11-04，`#1496`/`#1508`/`#1530` 同族）

    两种反向错误都实锤过：把截断/空文件当「没有记录」⇒ 退避被静默重置；把一次 IO 抖动的读失败当「损坏」并删文件 ⇒ 观察窗被重置。
    正确形态是三态：`Missing` / `Recorded(atMs)` / `Corrupt`，且 **Corrupt 按「刚刚发生过」处理并保留文件**；删除只发生在内容缺陷可自愈的那一支，且要留时间戳给退避用。
    判据要打在「0 字节的标记仍然退避」上，不是「多了一个解析函数」。

375. **执行地图的两类锚点错误修法相反，脚本只修一类就会把另一类顶回来**（2026-11-04，一夜之间踩三次）

    `[moved-anchor]`（信息形如 `baseline count 0, current count 1`）= **同一坐标被引用次数增加** → 修法是补 `#expect`；
    `[anchor-content-drift]` = **基线钉住的坐标内容变了** → 修法是改锚点号**并同步 `check-code-map-anchor-baseline.json` 的键**；
    `[bad-anchor-content]` = 行号不对 → 必须按内容重钉，不会自己好。
    只做补 `#expect` 的脚本会让 drift 一直在；只做改号+改基线键的又会让 moved 冒出来——看起来像「修好又坏」，实际是三条独立判据在互相顶。
    **先读错误类别再动手，不要一个脚本打天下。**

376. **位移脚本按「基名」认文件会跨目录一次改掉上百个锚点；prose 里的锚点不许脚本碰**（2026-11-04，`#1207` 实锤移动 135 个）

    `index.ts:NNN` 这类锚点在仓里有几十个同名文件，按基名匹配就把一个插件的行号增量套到了**所有插件**的 `index.ts` 上。
    硬闸：**只处理含 `/` 的完整路径锚点**；基名锚点一律拒绝自动位移并打印清单，逐个确认归属。
    同一族的第二个陷阱：prose 里写成 `` `path:NNN` `` 的锚点后面紧跟正文，脚本直接插 `#expect=` 会把正文**吞进值里**（门禁报 `bad-anchor-content`，内容看起来被拼歪）。只改反引号内的锚点。
    附带发现：有些锚点原本就指向**空行**——它从来没有守过任何东西。按内容重钉到真正的守卫行不是「掩饰」，是修好了一个假锚点。

377. **静默失败的诊断不能只去 logcat 抓已知特征，否则「什么都没抓到」就什么都不报**（2026-11-04，`#1476` 实锤）

    现象：`shizukuBind` 的启动失败诊断只捞 logcat 里的崩溃特征（联发科 `makeApplicationInner` NPE 那类），而「`bindUserService` 根本没有回调」在 logcat 里没有任何特征行 ⇒ 诊断为空，用户只看到「未就绪」。
    修法：**兜底也要自证**——抓不到特征时写结构化诊断（`无回调超时（attempts=N, age=Xms, 无 logcat 特征）`），并让状态面同时暴露「最近一次失败」（`lastShellFailure{code,at,elapsedMs,message}`）。
    判据：断言「空摘录 → 诊断非空且含 `attempts=`」，否则这条永远修不掉。

378. **判据不区分守卫时，负控不会红——「负控没打红」等于「这条判据是假的」**（2026-11-04，`#1234` 实锤）

    现象：给 `/data/user/<N>` 与 `/data/data` 的等价改写加「同用户」守卫后写了一条例据，把守卫删掉负控**仍然绿**——因为那条分支只处理 `user 0`，删了守卫结论也一样。
    补一条真正区分它的用例（base 写成 `user/0`、而当前进程在 `user 10`）之后，删守卫立刻红。
    纪律：**负控不红不是「实现已经正确」，而是「这条判据没有判别力」**——当场补用例，不能放过。

379. **插件退役了，构建/发布入口的引用不会自己消失——而"少一个包"没有任何判据会红**（2026-11-04，0.2.2-rc.1 适配勘测）

    现象：`plugins/dsh-model-capability` 在 0.14.8 就整体退役（本仓连目录都没有），但 8 个月后仍有
    5 处构建/发布入口在引用它：`build-apk-source.yml` 的插件 `sha256sum` 循环、`release.yml` 里
    "从本次快照恢复模型能力目录"整步（`gen-model-catalog.mjs --out plugins/dsh-model-capability/lib/catalog-snapshot.json`）、
    `build-snapshot-013.mjs` 的 0g 生成块、`plugin-dirs.json` 的说明文字、以及 `build-apk-013.ps1` 里
    "少一个包且无任何门禁能发现"那句自陈注释——**注释本身就在描述这个缺陷，却没人把它变成判据**。

    真因：这些入口对"插件是否存在"全是**静默容错**。
    ① `for d in <列表>` 里缺失的目录只会让 `sha256sum` 报个错再 `|| true` 吞掉；
    ② `build-snapshot-013.mjs` 的生成块整个包在 `if (existsSync(join(pluginDir,'package.json')))` 里，
       目录不在就静默跳过；
    ③ `release.yml` 那步会自己 `mkdir` 出目标目录再写文件，**把已退役插件的路径重新造出来**；
    ④ `plugin-dirs.json` 只在 `$comment` 里提到它，没人读注释做判据。
    于是"退役"只发生在源码树里，入口清单仍是旧世界的副本，谁也不会红。

    修法：
    - 清引用：两份 workflow（删整步 / 从循环移除）、`build-snapshot-013.mjs`（删 0g 块）、
      `plugin-dirs.json` 说明、两处自陈注释；`gen-model-catalog.mjs` **撤掉默认 `--out`**，
      不显式指定就 `exit 2`，杜绝"一跑就把退役插件目录树造回来"。
    - 加门禁：`scripts/check-retired-plugins.mjs` 扫 7 个构建/发布入口，
      可执行引用命中即红、**注释里的历史说明放行**（否则逼人删掉理由），并单独断言
      `plugin-dirs.json` 的 dirs/externals/retiredExternals 与 `profile-web.cordis.patch.yml` 的装配行里没有它；
      自检用临时样本做正/负控，**不依赖仓库当前是否干净**（依赖现状的自检会在清理完成后变假绿）。
    - 判据边界：`docs/`、`release/`、`AGENTS.md` 属历史记录，**刻意不扫**——把历史也判红，等于逼人删证据。

    复验：`node scripts/check-retired-plugins.mjs`（0）与 `--self-test`（正/负控都符合预期）；
    反证做法 = 往 `plugin-dirs.json` 的 dirs 里塞回该包，门禁必须红。
380. **`git rebase` 会静默丢掉执行地图的改动——地图必须在重基后按内容重做，delta 重铺不可重放**（2026-11-04，`#1548` 实锤）

    现象：本地 `check-code-map` 绿；rebase 到新 main 之后同一个分支突然 30 项 `bad-anchor-content`，而且不是差一行——**指到了另一行**。
    真因两层：① rebase 重放提交时，`docs/AGENTS/EXECUTION-MAP.md` 的冲突块取了 upstream（main）侧，我原先算好的锚点位移被**静默丢弃**，
    工作区只剩「部分更新」的地图；② 我随后的修复又是按 delta 推的，而 delta 是相对**旧基**算的，基一变全错。
    纪律：任何 rebase 之后，**地图一律按内容重钉**（找出该内容当前所在行），不要复用重基前算出的位移量；
    判据是 `check-code-map` + `check-code-map-anchors.test.mjs` 双绿，不是只看前者。

381. **CI 验的是 PR 的 merge commit，不是分支 head——「本地全绿、CI 全红」的必然来源**（2026-11-04，`#1548`/`#1537` 实锤）

    现象：分支 head 上 `check-code-map` PASSED，CI 却红；`check-code-map-anchors.test.mjs` 的四条变异反证全部以 `-> exit=1` 失败。
    读法：那个自测把仓库（含地图与基线）拷进临时副本再跑门禁；`-> exit=1` 表示**副本里门禁本来就已经红**，不是「变异没被抓到」。
    真因：GitHub 在 `refs/pull/<n>/merge` 上跑 CI，即 **main 与分支的合并结果**。分支落后 main 时，合并会把 main 的地图与我的地图拼在一起，
    产生 head 上没有、合并后才有的一堆 `bad-anchor-content` / `uncovered`。
    纪律：推之前本地必须 `git merge origin/main`（或等价地用合并结果）再跑门禁；只验 head 等于没验。
    复现方式：`git worktree add /tmp/m --detach origin/main && cd /tmp/m && git merge <branch> && node scripts/check-code-map.mjs`。

382. **脚本往 `#expect` 里写值时，正则必须一直吃到反引号为止，不能停在空格**（2026-11-04，`#1548` 实锤，与 376 同族）

    现象：重钉后门禁报 ``Expected "…9#expect=+ warn + webHint + detail.hint," ``——期望值尾部粘着别的 token。
    真因：`#expect` 值是百分号编码的（本不含空格），但历史上有手工写成裸文本的条目；脚本用 `[^` ]*`（排除空格）匹配，
    遇到裸文本就只吃掉第一段，剩下的被当成内容的一部分。
    修法：匹配用 `#expect=[^`]*`（到反引号为止），替换时整段重建；写回的值一律 `encodeURIComponent`。

383. **基名锚点与全路径锚点是两条独立记录——批量重钉当同一条处理，一次会破坏十几个**（2026-11-05，`#1548`/`#1556`/`#783` 实锤，与 376 同族）

    现象：写了个「按内容找新行号再替换」的重钉脚本，对一条漂移跑完之后，门禁从 1 项变成 13 项，报的全是别的文件/别的行。
    真因：地图里同一个文件常有**两种写法**——`scripts/build-apk-013.ps1:141`（全路径）与 `build-apk-013.ps1:229`（基名）。
    它们是**两条独立锚点**，各自在 `check-code-map-anchor-baseline.json` 的 `sourceLines` 里占一个键。脚本用
    `(^|[^/\\w-])<基名>:(\\d+)` 这类正则一次把**该基名下所有行号**都重指到同一个新行，于是那些本来指向别处的锚点全被改错；
    更糟的是替换串里拼进了行号，`#expect` 值被污染成 `padding-bottom: max(-17`、`…readBounded-144` 这种叠加形态，
    下一轮门禁报的是 `Expected "…-17#expect=…"`，看起来像另一种错误，很容易误判。
    纪律：① 重钉只改**报错里那一条坐标**，正则锚定到 `rel:line` 全串、不做基名泛化；
    ② 基名锚点先用 `git ls-files '*/<基名>' <基名>` 解析出唯一全路径，解析结果不是恰好 1 个就**拒绝动手**；
    ③ 替换时**整段重建** `#expect`（到反引号为止），不要拼字符串；
    ④ 跑完必须 `git diff --numstat` 看一眼改动规模——只该动你算出来的那几行。

    复验：`node scripts/check-code-map.mjs` 从 13 项回到 0，且 `git diff` 只含预期的那几条锚点行。

384. **夹具靠替换真实配置造场景时，被替换的那段一旦删除，`replace` 会静默不注入、判据全部落空**（2026-11-05，`#1571` 实锤）

    现象：`check-manifest-hardening.test.mjs` 的 8 条用例一直绿；`#1571` 把 `file_paths.xml` 里的 `path="."`（外部存储根映射）
    删掉之后，这 8 条**不是变红，而是全部失去意义**——首轮 CI 红在一个与改动无关的位置，查下去才发现夹具根本没注入。
    真因：夹具的造场景方式是「读真实 `file_paths.xml`，把里面那条宽映射 `replace` 成合成映射」。
    `String.prototype.replace` 找不到目标时**返回原串、不抛错**，于是夹具拿到的仍是「窄映射」的真实文件，
    而用例断言的是「宽映射被拒绝」——真实文件里根本没有宽映射，断言自然恒真（假绿）。
    这类缺陷比普通红更危险：**改动把判据的输入抽走了，判据不会报错，只会不再检验任何东西**。
    修法：夹具不要依赖「真实文件里恰好有某段文本」——改成**显式注入**（在 `</paths>` 前插入合成宽映射），
    并对注入结果做一次断言（注入后必须能找到合成标记），注入失败即判红而不是静默继续。
    纪律：任何「读真实文件 + replace 造场景」的夹具，都要把「替换是否命中」变成一条断言；
    删配置的改动必须同时扫一遍依赖该配置文本的夹具（`grep` 被删的字面量）。

    复验：`node --test scripts/check-manifest-hardening.test.mjs` 8 例全绿，且把 `</paths>` 注入点改坏后能红。

385. **手势热区不是遮挡物——把它当遮挡高度，屏幕上一条系统栏都没有时也会凭空留出一条纯背景带**（2026-11-05，`#783` 复查实锤）

    现象：荣耀 CRT-AN00（Android 14 / 手势导航 / density 3.0）上，左侧抽屉底部与输入卡下方各有一条 46 CSS px 的纯黑带，
    可视区域变小、重心偏上；`env(safe-area-inset-bottom)` 实测恒为 0px，所以不是安全区算错。
    真因：壳侧只发布一条底部通道 `--dsh-android-system-bottom = max(navigationBars.bottom, mandatorySystemGestures.bottom)`。
    后者是**手势热区**（AOSP 手势导航可触摸的那条 48dp 带子），不是遮挡物——导航条窗口是 `FLAG_NOT_TOUCHABLE | FLAG_NOT_FOCUSABLE`
    且合成在 `Z=-1`，永不遮挡页面。于是手势模式下 navigationBars.bottom = 0、mandatorySystemGestures.bottom = 138 物理 px，
    页面被要求让出 46 CSS px，而屏幕上根本没有东西盖住它。
    修法：拆两条通道——`--dsh-android-system-bottom` 保留保守值（贴底但不与系统栏争抢的表面：底部 sheet 的 peek、气泡弹层上限、
    市场滚动内边距），新增 `--dsh-android-navbar-bottom` 只算 navigationBars，给「不得被系统盖住」的交互面（输入卡、抽屉）。
    判据在 `BottomInsetPolicy`（JVM 单测，纯函数）：手势导航下 navBar = 0 而 system = 46；三键导航下两条相等。
    纪律：区分「热区（hot-zone）」与「遮挡（occluder）」——前者只用于手势排除，后者才进 padding。

    复验：把手势热区重新并进 navBar 通道，`BottomInsetPolicyTest` 的「手势导航下交互面通道必须归零」立刻变红（实测 1 条红，恢复即绿）。

386. **Android WebView 114 的 ResizeObserver 只改被观察元素自身的 padding 时不投递——「预留写在谁身上」决定变量会不会停在旧值**（2026-11-05，`#783` 缺陷 B 实锤）

    现象：向上滑动查看历史时，「回到底部」浮层压住最后一行正文，且按钮比预期低一个 inset 的高度（实测净空 -30px，设计值 +16px）。
    真因两层：① 上游把 `--dsh-composer-height` 设为 `seat.offsetHeight` 并在 seat 上挂 ResizeObserver（默认 content-box）；
    ② 本插件把底部预留写在 `[data-composer-seat]` 自己身上——**只改被观察元素自身的 padding-bottom 时该 RO 不投递**
    （隔离实验：seat 128px→174px 而回调 0 次；改 height 或改子元素高度则正常投递），于是变量停在旧值 128px 而 seat 已是 174px。
    依赖该变量的浮层 `bottom: calc(var(--dsh-composer-height) + 16px)` 因此比真实 seat 顶低 46px。
    修法：把预留移到 seat **内部**的真实盒子（`[class*='composerStack']`），seat 的高度变化于是由子元素引起，RO 正常投递。
    判据要打在几何上而不是源码上：真机 CDP 逐次重载的 A/B/A/B——缺陷态 `clearance = -30`、修复态 `+16`，且 `varMatchesSeat` 由 false 变 true。
    纪律：任何「给元素加 padding 改变它的高度」的适配，先问这个元素上有没有别人的 ResizeObserver；有就加在内层。

    复验：把选择器改回 `[data-composer-seat]`，`composer-insets-seat-height.spec.ts` 的反证用例变红；恢复即绿。

387. **并集合并后「同一条判据的两份等价实现」会互相拆台：取 A 的实现 + B 的夹具，锚字符串与注入缝同时失效**（2026-11-05，`#1643` 实锤）

现象：三支并行修同一片门禁（`#1632` / `#1636` / `#1637`）合成一支后，`lock-rewrite-guard.test.mjs` 的 7 条里 4 条红，
其中反证报「反证前提不成立：找不到判定调用点」。本地第一次跑这个文件就复现——**但它不在我「改过的那几个」清单里**，
所以此前三轮「本地绿」根本没覆盖它。

真因有三层，都是合并特有的：
1. **夹具锚死整句话**。反证要「把判定调用点换成永远放行」，写法是
   `source.replace("const rewriteProblem = lockRewriteProblem({ inputLockSha256, resolvedLockSha256 })", "const rewriteProblem = null")`。
   合并取的是 `#1637` 侧实现，调用点变成多行、变量名 `lockRewrite`、参数 `inputSha256/resolvedSha256` ——
   `String.replace` 静默不注入，反证前提落空（与坑 384 同型，但这次的受害者是**反证**而不是正控）。
2. **注入缝被连带删掉**。`#1637` 的安装器有 `DSH_NPM_TEST_STUB` 缝（让测试注入假 npm，从而把「判红必须在 ci 之前」
   变成可断言的调用序列）；我删「旧顶层块」时把它一起删了，于是三条安装器层用例直接 `spawnSync npm.cmd` 失败。
3. **同一判据两种语言**。`#1636` 的文案是中文「就地重写了 package-lock.json」，`#1637` 是英文
   `rewrote the committed package-lock.json`；测试按中文匹配、实现给英文。

修法（按优先级）：
- 夹具**按结构定位**：用 `<name> = lockRewriteProblem(` 正则找到调用点，再**同时配平 `()` 与 `{}`** 找到闭合，
  整块替换。只配平圆括号会在对象字面量的 `}` 处切半截（实测 `SyntaxError: Unexpected identifier`）。
- 每一步定不到就 `assert` fail-fast，并给出「实现可能又变了，需同步本夹具」的处置提示；**绝不静默降级**。
- 删 import 的同时必须删对应的 `export { … }` re-export，否则模块 `SyntaxError: Export not defined`，
  反证变成「把模块改崩」，证不了判据承重。
- 反证文件写在临时目录时，相对 import 会按临时目录解析；必须换成绝对 `file://` URL。
- 文案取**中文首句点题 + 英文正文细节**，只保留一份实现，不为适配某一边的夹具去改判据。

验证面教训（同一轮踩到）：改了 `#1613/#1615` 的实现后，只跑 `install-project-dependencies.test.mjs` 是不够的——
`lock-rewrite-guard.test.mjs` 也测同一片。**交 PR 前在 WSL 里跑整个 `scripts/**/*.test.mjs` 与 `source-build/*.test.mjs`**，
不要用 CI 当本地测试。
