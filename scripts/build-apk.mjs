// build-apk.mjs — 跨平台 APK 编排（复用已平台化的 gate 脚本；Windows 走 WSL、Linux 原生）
//
// 对应本地 scripts/build-apk-013.ps1（PowerShell + wsl，仅 Windows）。本脚本是「可移植版」：
// 在云端的 GHA ubuntu（原生 Linux）跑，也可在本地 Windows 跑（gate 脚本自带平台感知）。
// Local and cloud builds consume the same checkout and plugin manifest.
//
// 0.13.8-b ST-06 / F-ENV-04 真源化（此前是本链的三处陈旧字面量）：
//   ① 版本 = app/build.gradle.kts 的 versionName（此前写死 0.13.0 → 产物名与输出目录恒错）；
//   ② 注入集 = scripts/plugin-dirs.json（与本地链同一常量；此前 pluginDirs 少一个权威 patch
//      已挂载的插件——该插件 dsh-model-capability 已于 0.14.8 退役，现由 check-retired-plugins.mjs
//      守「退役插件不得再被构建/发布入口引用」，且门禁集与本地链一致）；
//   ③ 门禁集与 build-apk-013.ps1 逐项对齐（补 engine-overlay / snapshot-file-modes，机密门禁统一
//      check-snapshot-secrets.mjs 单实现），check-release-gates.mjs 断言两份编排器差集 = 0；
//   ④ `--dry-run` 只解析真源并打印产物名/注入集/门禁集，不写任何文件（验收 ① 的机器可读入口）。
//
// 用法：node scripts/build-apk.mjs --abi arm64|x86_64 [--suffix "-v3"] [--snapshot <snap.tar.xz>] [--skip-inject] [--dry-run]
//       [--emit-snapshot <out.tar.xz>]   # 跑完全部门禁后只交出「已注入 + 已过门禁」的快照，不打 APK
//
// --emit-snapshot 的用途（0.15.0 调试包链）：调试包与发布包**必须共用同一份注入实现**，
// 否则「调试包里的插件树」与「发布包里的插件树」是两条各自演进的路径，而设备上只表现为
// 某个插件行为不一致。于是本脚本仍是唯一的注入方与门禁方，调试链只接管「变体 + 版本号 + 产物名」
// 这三件发布链刻意不做的事（见 scripts/build-apk-debug.mjs 文件头）。
// 依赖：node、python（Windows）/python3（Linux/WSL）在 PATH；插件/vendor 在 ROOT（apk 仓自包含布局下 ROOT 即 apk 仓根）；
//       scripts/plugin-dirs.json 与 scripts/profile-web.cordis.patch.yml 在场。
import { execFileSync, spawnSync } from 'node:child_process'
import { emitVerifiedSnapshot } from './source-build/emit-snapshot.mjs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { mkdirSync, existsSync, rmSync, copyFileSync, cpSync, readFileSync, readdirSync } from 'node:fs'
import { configureBionilux } from './source-build/prepare-bionilux.mjs'
import { shellIdentity } from './source-build/shell-identity.mjs'
import { assembleApk, verifyApks } from './build-apk-engine.mjs'
import { BROWSER_TARGET } from './lib/browser-syntax-target.mjs'
import './lib/apk-node-runtime.cjs'
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PYTHON = process.platform === 'win32' ? 'python' : 'python3'
const apkDir = process.env.DSH_APK_DIR || ROOT

// ---- 真源 ①：版本（app/build.gradle.kts 的 versionName；与本地链 `build-apk-013.ps1` 同源）----
const VER_SRC = join(apkDir, 'app', 'build.gradle.kts')
const gradleConfig = readFileSync(VER_SRC, 'utf8')
const { versionName: VER } = shellIdentity('', '', gradleConfig)
const SUFFIX_DEFAULT = '-ci'

// Suffix and code must be resolved together. Keep test and release output
// directories separate so a per-ABI cleanup cannot remove another profile.
function resolveBuildIdentity(suffix) {
  const code = process.env.ORG_GRADLE_PROJECT_versionCode
  const identity = shellIdentity(suffix, code, gradleConfig)
  if (process.env.DSH_PREVIEW_3 === 'true' && identity.versionName !== VER) {
    throw new Error('正式预览版不允许追加测试后缀')
  }
  return identity
}

// ---- 真源 ②：注入集（scripts/plugin-dirs.json；与本地链 build-apk-013.ps1 共用同一常量）----
const manifestPath = join(ROOT, 'scripts', 'plugin-dirs.json')
if (!existsSync(manifestPath)) { console.error('注入集真源缺失：' + manifestPath); process.exit(2) }
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const pluginDirs = manifest.dirs.map((d) => join(ROOT, d))
const externalDirs = manifest.externals.map((d) => join(ROOT, d))
const externalNamed = (name) => externalDirs.find((p) => p.replace(/\\/g, '/').endsWith('/' + name))
// 0.14.8：dsh-undo-savepoint 已从新快照装配面退役。plugin-dirs.json 的 retiredExternals 保留历史条目供升级迁移与
// 手动急救，但它不再进入注入集或 patch 挂载集。
const market = externalNamed('dshmarketplace-plugin')

// 门禁集（唯一声明处；check-release-gates.mjs 断言与 build-apk-013.ps1 的差集 = 0）
const GATE_SCRIPTS = [
  'check-patch-registry.mjs',
  // 0.14.2 T6：补丁测试夹具必须与 contract.baseline 同代（夹具停在上一代 = 补丁回归结构性假绿）。
  'check-patch-fixtures.mjs',
  // The manifest runs the regression suite and accounts for documented exceptions.
  'check-patch-test-manifest.mjs',
  // 0.14.2 D3 / B6：死 token 防漂移（我们 CSS 引用的 --dsw-* 对账上游现存令牌集合；上游树缺席即 SKIP 计数）。
  'check-dead-tokens.mjs',
  // review C6：适配层契约（bundle 行/构建产物/版本钉）。上游 dsh/ 与基线 node_modules 是本机只读
  // 产物（gitignore）——本链（云端自包含）对应小节 SKIP 计数；发布链以 --require 强制齐全。
  'check-contract.mjs',
  'check-snapshot-fingerprint.mjs',
  // 内嵌快照「真的能解压」门禁（0.14.7 / task-9 D-4）：指纹只自证「声明值与 tar 同批写出」，不解压。
  'check-snapshot-decode.mjs',
  // Delivery gate: every final APK must verify with v1, v2, and v3 before leaving out/.
  'check-apk-signatures.mjs',
  // Delivery gate: the final APK must not be a debuggable variant (badging has no
  // `application-debuggable`). Signature correctness says nothing about the variant:
  // the whole chain runs :app:assembleDebug and debug/release share signingConfigs.repoDebug,
  // so the 0.14.9 release artifacts were debuggable while passing the signature gate.
  'check-apk-form.mjs',
  // 注入源真源（2026-11-01）：降级副本被造出来、注入时却用原始源——历史形态（PR #1272）。
  // --scan 判的是产物内容是否合规；原始源恰好也合规时两份字节都能过，选错看不出来。
  // 这条判「注入的是哪一份字节」：tar 内成员 sha256 == 降级副本 且 != 原始源（只读字节，不解析日志）。
  // 登记进 GATE_SCRIPTS 是硬要求：check-release-gates 断言两份编排器门禁集差集 = 0。
  'check-degrade-source-of-truth.mjs',
  'check-manifest-hardening.mjs', 'check-input-config-changes.mjs',
  // vendored 字节绑定（issue #1285）：vendor/dsh-plugin-subscriptions 的逐文件 sha256 必须与
  // scripts/vendor-provenance.json 相符。此前没有任何门禁消费 PROVENANCE 的哈希，手改 lib/*.js 也能出厂。
  'check-vendor-provenance.mjs',
  // 退役插件残留引用（0.14.8 起 dsh-model-capability 退役）：构建/发布入口里不得再有可执行引用。
  // 缺它的话「注入集多一条指向不存在目录的项」一路静默到设备上才暴露。
  'check-retired-plugins.mjs',
  // 0.14.8 堆下限：壳侧 shellEnv() 与快照内启动器必须给出同一 clamp 区间（单边漂移 = 部分路径仍 OOM）。
  'check-engine-heap-floor.mjs',
  'check-bounded-io.mjs',
  'check-api-route-auth.mjs',
  'check-protocol-v2.mjs', 'check-snapshot-node-floor.mjs',
  'check-tool-output-schema.mjs',
  'check-control-ops.mjs',
  'check-op-registry-parity.mjs',
  'check-mirror-parity.mjs',
  'check-tool-name-promises.mjs',
  'check-state-registry.mjs',
  'check-bridge-symmetry.mjs',
  'check-gate-skips.mjs',
  'check-workflow-input-injection.mjs',
  'check-engine-overlay.mjs',
  'check-patch-mounts.mjs',
  // profile 层共享依赖解析（0.15.x）：vendored 订阅插件把 undici 声明为 peer，靠 profile 共享农场的
  // 相对链解析到引擎树。与本地链同一份实现，差集必须为 0。
  'check-profile-undici-resolution.mjs',
  'check-inject-completeness.mjs',
  'check-combo-cache.mjs',
  'check-strip-noop.mjs',
  'check-kotlin-comments.mjs',
  'check-i18n-parity.mjs',
  'check-build-chain-abort.mjs',
  'check-snapshot-file-modes.mjs',
  // 快照内 node 入口 shim（真机实证 2026-10-31）：usr/bin/npm 必须是普通文件、两个 shim 必须自定位
  // 且不含构建期前缀 /data/user/<n>/（多用户设备前缀随 user 变化 ⇒ pnpm exit 127）。
  'check-snapshot-node-shims.mjs',
  // 首启脚本清单落点（#1716 回归面）：壳侧只在 usr/.dsh-shebang-scripts.txt 存在时走清单路径，
  // 否则回落全树遍历（慢设备实测 527 秒）。清单写错落点或写错名字时归档里根本没有它，
  // 而构建日志照样打印「清单已生成」——判据必须落在产物成员上。
  'check-shebang-manifest.mjs',
  'check-third-party.mjs',
  'check-snapshot-secrets.mjs',
  'elf-check.mjs',
  'check-runtime-assets.mjs',
  // H-1（0.14.2-fx-2）：MCP client 运行期依赖闭包必须在快照内可解析（用户自挂入口的面，
  // 正向闭包看不见它）。与本地链同一份实现，差集必须为 0（check-release-gates 断言）。
  'check-mcp-client-deps.mjs',
  'check-perf-instrumentation.mjs',
  // 模型面工具 wire 预算（0.14.0 §4.1 渐进披露）：注册集 + 初始可见集双口径（与本地链同一份实现）。
  'check-tool-surface-budget.mjs',
  // 插件单测（0.14.1 §1.1b 决策 1 / §2.4 前置项 1）：脚本自 0.14.0 起存在却从未被任何路径调用。
  // 与本地链同一份实现，差集必须为 0（check-release-gates 断言）——只加一侧即判红。
  'check-plugin-tests.mjs',
  // 冷启动预算（0.14.1 块F P0-2）：与本地链同一份实现（差集必须为 0）。
  'check-boot-budget.mjs',
  // 快照构建器产出面（0.14.1 P0 反回归）：与本地链同一份实现（差集必须为 0）。
  'check-snapshot-builder-output.mjs',
  // 浏览器语法下限（0.14.1 块C G-1）：与本地链同一份实现（差集必须为 0）。
  'check-browser-syntax-floor.mjs',
  'check-browser-parse-floor.mjs',
  // 构建并发上限（0.14.1 系统级约束）：不得吃满全部逻辑核（MuMu 模拟器/系统稳定）。
  'check-build-parallel-cap.mjs',
  // Kotlin 单测数量反回归（0.14.1 P0）：CI 不跑 Kotlin 单测 + 只按退出码判 = 防线删失仍绿。
  'check-kotlin-test-count.mjs',
  // 执行地图覆盖与锚点（0.14.2 D7）：输入在 apk 仓（app/src、plugins、EXECUTION-MAP.md）。
  'check-code-map.mjs',
]

const args = process.argv.slice(2)
function opt(name, def) {
  const i = args.indexOf('--' + name)
  if (i === -1) return def
  const value = args[i + 1]
  if (args.lastIndexOf('--' + name) !== i || value === undefined || value.startsWith('--')
    || (!value && name !== 'suffix')) throw new Error('--' + name + ' 需要唯一有效值')
  return value
}
const ABI = opt('abi', 'arm64')
const SUFFIX = opt('suffix', SUFFIX_DEFAULT)
const { versionName, versionCode } = resolveBuildIdentity(SUFFIX)
const OUT = join(ROOT, 'out', 'v' + versionName)
const SKIP_INJECT = args.includes('--skip-inject')
const DRY_RUN = args.includes('--dry-run')
const SNAP = opt('snapshot', '')
const EMIT_SNAPSHOT = opt('emit-snapshot', '')

if (!['arm64', 'x86_64'].includes(ABI)) { console.error(`未知 ABI: ${ABI}`); process.exit(2) }

const work = join(ROOT, '.deploy-tmp', `build-${ABI}`)
const snapSrc = SNAP || join(ROOT, '.deploy-tmp', 'snapshot-013', ABI, 'snapshot.tar.xz')

function log(m) { console.log(`[build-apk/${ABI}] ${m}`) }
function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd === 'node' ? process.execPath : cmd, argv, { cwd: ROOT, encoding: 'utf8', stdio: 'inherit', ...opts })
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(' ')} 失败 (${r.error?.message ?? r.signal ?? r.status})`)
  return r
}
function requires(name, p) { if (!existsSync(p)) { console.error(`缺 ${name}: ${p}`); process.exit(2) } }
const gate = (file) => join(ROOT, 'scripts', file)

// ---- 0. dry-run：只解析真源（不写文件、不跑 gradle）----
if (DRY_RUN) {
  log('版本真源: ' + VER_SRC + ' -> versionName=' + VER)
  log('输出目录: ' + OUT)
  log('产物名: dsh-mobile-apk-v' + versionName + '-' + ABI + '.apk')
  log('注入 dirs(' + pluginDirs.length + '): ' + manifest.dirs.join(', '))
  log('注入 externals(' + externalDirs.length + '): ' + manifest.externals.join(', '))
  log('门禁集(' + GATE_SCRIPTS.length + '): ' + GATE_SCRIPTS.join(' -> '))
  console.log('DRY_RUN OK version=' + versionName + ' versionCode=' + versionCode + ' apk=dsh-mobile-apk-v' + versionName + '-' + ABI + '.apk')
  process.exit(0)
}

try {
  const approvedNoTests = process.env.DSH_PREVIEW3_NO_TESTS === 'true'
  if (approvedNoTests) {
    const { checkReleaseSource } = await import('./source-build/shell-identity.mjs')
    const signedTarget = checkReleaseSource(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: ROOT, encoding:'utf8'}).trim())
    if (versionName !== '0.15.0-preview-3' || versionName !== signedTarget.versionName ||
        process.env.DSH_PREVIEW_3 !== 'true' || SKIP_INJECT || EMIT_SNAPSHOT) throw Error('invalid preview-3 dispatch')
    log('preview-3 本次免测，不执行单测、回归、测试统计及文档与测试覆盖审计。保留 APK 和快照校验。')
  }
  if (!approvedNoTests) log('APK scheme and version suffix regression tests…')
  if (!approvedNoTests) run(process.execPath, ['--test', gate('check-apk-signatures.test.mjs'), gate('resolve-version-suffix.test.mjs'), gate('build-apk-engine.test.mjs'), gate('build-hard-manifest.test.mjs'), gate('check-perf-instrumentation.test.mjs')])
  if (!EMIT_SNAPSHOT) mkdirSync(OUT, { recursive: true })
  mkdirSync(work, { recursive: true })
  // 仅清理同一验证身份和目标 ABI 的旧产物，避免失败后残留上一轮 APK。
  // 旧实现无条件删掉 OUT 下所有 *.apk。本脚本每次只产一个 ABI（--abi，默认 arm64），
  // 所以 portable 链跑 x86_64 时会把 arm64 已验签的产物一并删掉：两条 ABI 分别用本脚本
  // 出包时，后跑的那次总是把前一次的产物清空，交付目录永远只剩一个 ABI。
  // 而收尾的 ABI 齐全性检查看的是「本次 produced 与 rejected」，察觉不到「上一次的产物没了」。
  //
  // 口径与本地链 build-apk-013.ps1 的 $abisThisRun 一致（#1078）：只清本次产出的 ABI，
  // 其它 ABI 的既有产物保留。
  //
  // 仍只删 *.apk：out/ 里还有 snapshot-*.tar.xz 等发布资产，按目录清空会误伤。
  // 匹配用产物名尾部的 `-<ABI>.apk`，而不是子串包含 —— 避免 x86_64 被 arm64 之类的串味。
  // 独立导出只写入快照目标位置，不能清理上次打包的 APK。
  if (!EMIT_SNAPSHOT) {
    const staleSuffix = '-' + ABI + '.apk'
    for (const name of readdirSync(OUT)) {
      if (name.toLowerCase().endsWith(staleSuffix.toLowerCase())) rmSync(join(OUT, name), { force: true })
    }
  }

  // ---- 1. 前置：基座/插件/vendor 在场 ----
  requires('snapshot 源', snapSrc)
  pluginDirs.forEach((p) => requires('插件', p))
  requires('vendor market', join(market, 'package.json'))

  // ---- 2. 门禁（注入前；与 build-apk-013.ps1 同一份门禁集，0.13.8-b ST-06）----
  log('门禁：补丁登记与实现一致性…')
  run('node', [gate('check-patch-registry.mjs')])
  log('门禁：补丁测试夹具随版（夹具代 == contract.baseline）…')
  run('node', [gate('check-patch-fixtures.mjs')])
  // The manifest reports the file count after discovery.
  if (!approvedNoTests) log('门禁：串行执行补丁回归清单中的全部测试文件…')
  if (!approvedNoTests) run('node', [gate('check-patch-test-manifest.mjs')])
  // 0.14.2 D3 / B6：死 token 防漂移（我们 CSS 引用的 --dsw-* 对账上游现存令牌集合；上游树缺席即 SKIP 计数）。
  // 本轮实修：此前只登记进 GATE_SCRIPTS 声明数组、从未在此处调用——云端自包含链上这道门禁根本不跑。
  log('门禁：死 token 引用对账（--dsw-* vs 上游现存令牌）…')
  run('node', [gate('check-dead-tokens.mjs')])
  // review C6：适配层契约（上游 bundle 行引用 / 注入包 lib 产物 / 客户端槽位 / 版本钉台账）。
  log('门禁：适配层契约（bundle/构建产物/版本钉）…')
  run('node', [gate('check-contract.mjs')])
  log('门禁：快照指纹对账（预检）…')
  run('node', [gate('check-snapshot-fingerprint.mjs')])
  log('门禁：manifest 加固语义…')
  run('node', [gate('check-manifest-hardening.mjs')]); run('node', [gate('check-input-config-changes.mjs')])
  // vendored 字节绑定（issue #1285）：只读仓库里的 vendor/ 与 scripts/vendor-provenance.json，
  // 与 ABI、快照都无关，所以放在 ABI 循环外跑一次。缺它的话改一个 lib/*.js 也能照常出厂。
  log('门禁：vendored 目录字节绑定…')
  run('node', [gate('check-vendor-provenance.mjs')])
  // 退役插件残留引用：同样只读仓库文件，放 ABI 循环外跑一次；必须在打包前，避免静默到设备。
  log('门禁：退役插件残留引用…')
  run('node', [gate('check-retired-plugins.mjs')])
  // 0.14.8 堆下限：壳侧 shellEnv() 与快照内启动器必须给出同一 clamp 区间（单边漂移 = 部分路径仍 OOM）。
  log('门禁：引擎堆下限双源一致性…')
  run('node', [gate('check-engine-heap-floor.mjs')])
  log('门禁：Kotlin 注释嵌套…')
  run('node', [gate('check-kotlin-comments.mjs')])
  log('门禁：中英文案一致性…')
  run('node', [gate('check-i18n-parity.mjs')])
  log('门禁：构建链中止语义（任一 ABI 被拒 = 非 0）…')
  run('node', [gate('check-build-chain-abort.mjs')])
  log('门禁：子进程有界读…')
  run('node', [gate('check-bounded-io.mjs')])
  log('门禁：/api 路由鉴权清单…')
  run('node', [gate('check-api-route-auth.mjs')])
  log('门禁：协议 V2 往返与体积…')
  run('node', [gate('check-protocol-v2.mjs')])
  log('门禁：工具输出 schema 契约…')
  run('node', [gate('check-tool-output-schema.mjs')])
  log('门禁：控制 op 六处登记链…')
  run('node', [gate('check-control-ops.mjs')])
  // 跨语言 op 清单对等（0.14.1）：引擎 REAL_SCREEN_CONTROL_OPS 与壳侧 REAL_SCREEN_OPS 必须逐条相同。
  // 漂移即「virtual-only 下点击生效校验/WebView ref 路径全不可用」（坑 162）。离线可跑。
  log('门禁：op 清单跨语言对等…')
  run('node', [gate('check-op-registry-parity.mjs')])
  // 镜像前缀表双真源（本轮）：壳侧 MIRROR_PREFIXES 与下载站 MIRROR_TEMPLATES 逐条同序。
  // 两条表曾漂移成 3 条 vs 4 条，后果是「应用内下载」与「浏览器下载」走不同线路集合。离线可跑。
  log('门禁：镜像前缀表一致性…')
  run('node', [gate('check-mirror-parity.mjs')])
  // 工具名「承诺 vs 实现」（0.14.1）：指引里提到的 android_* 工具名必须真有声明位（坑 163 同族预防）。
  log('门禁：工具名承诺 vs 实现…')
  run('node', [gate('check-tool-name-promises.mjs')])
  // 插件单测门禁（0.14.1 §1.1b 决策 1 / §2.4 前置项 1）：脚本自 0.14.0 起存在却从未被调用。
  // 判据：有 test/*.test.mjs 必须真跑通且有效通过数 > 0（全 skip = 假绿）。需 plugins/*/lib 产物。
  if (!approvedNoTests) log('门禁：插件单测（真跑，全 skip 即假绿）…')
  if (!approvedNoTests) run('node', [gate('check-plugin-tests.mjs')])
  // 冷启动预算（0.14.1 块F P0-2；【0.14.1 P0-a 修复】原来写死 --self-test，使真检被结构性绕开——
  // 门禁对设备真产物会判红，但调用点只跑自证 → 判据真会红却永不执行。改为默认档：有真产物则真检
  // （超预算 exit 1 拒打包），无产物则 SKIP(real-data) 并退 --self-test。无产物不等于绿。）
  if (!approvedNoTests) log('门禁：冷启动预算（有真产物则真检，否则退自证）…')
  if (!approvedNoTests) run('node', [gate('check-boot-budget.mjs')])
  // 快照构建器产出面（0.14.1 P0 反回归）：锁「归档段是否还在」——被删会导致静默复用陈旧快照。
  log('门禁：快照构建器产出面（归档段 + 配置键闭合 + 路径同源）…')
  run('node', [gate('check-snapshot-builder-output.mjs')])
  // 构建并发上限（0.14.1 用户拍板系统级约束）：不得吃满全部逻辑核（MuMu 模拟器/系统稳定）。
  log('门禁：构建并发上限（固定 8 线程，不得吃满全部核心）…')
  run('node', [gate('check-build-parallel-cap.mjs')])
  // Kotlin 单测数量反回归（0.14.1 P0 / 0.14.2-fx-2 G.0 ⑤ 实修）：CI 从不跑 Kotlin 单测时，
  // 「只按退出码判」分不清「全绿」与「一个用例都没跑」；本门禁逐类比对基线 + 断言无缺席 + 结果新鲜。
  // **本轮去掉 --allow-missing**：它让「结果目录不存在」变成 SKIP⇒绿，正是 G.0 ⑤ 那条结构性脱节
  // （类被删/漏编译时 exit 仍 0）。真检点已挂到 apk CI 的 testDebugUnitTest **之后**（那里结果必在），
  // 云端 build-apk.yml 不产测试结果、不跑本门禁 ⇒ 该路径不再有「用 SKIP 冒充通过」的余地。
  if (!approvedNoTests) log('门禁：Kotlin 单测数量反回归（逐类基线只许升 + 无缺席 + 结果新鲜）…')
  if (!approvedNoTests) run('node', [gate('check-kotlin-test-count.mjs')])
  // 执行地图覆盖与锚点门禁（0.14.2 D7）：输入在 apk 仓，与本地链/发布链同一份实现。
  // 声明集合差集必须为 0 —— 只加一侧即被 check-release-gates 判红。
  if (!approvedNoTests) log('门禁：执行地图覆盖与锚点（覆盖完整 + 锚点有效 + 编号一致）…')
  if (!approvedNoTests) run('node', [gate('check-code-map.mjs')])
  // 制度性门禁（0.13.8-b B2 ST-25/26/31）：与本地链同一份集合（差集 = 0 由 check-release-gates 断言）
  log('门禁：状态登记制（PR 模板四栏 + 登记表 evidence）…')
  run('node', [gate('check-state-registry.mjs')])
  log('门禁：桥面对称性（新增不对称即拒）…')
  run('node', [gate('check-bridge-symmetry.mjs')])
  log('门禁：门禁覆盖清单与 SKIP 纪律…')
  if (!approvedNoTests) run('node', [gate('check-gate-skips.mjs')])
  run('node', [gate('check-workflow-input-injection.mjs')])
  log('门禁：引擎 overlay 抽验…')
  run('node', [gate('check-engine-overlay.mjs'), snapSrc, '--abi', ABI])
  // 快照 node 下限（0.2.2-rc.1 适配）：引擎首次声明 engines.node>=24.9.0，而快照 node 由 Termux
  // nodejs-lts 决定、仓内不钉版本 ⇒ 必须把「声明下限 vs 快照实测」绑成判据，否则回退到 24.8 以下
  // 在上设备前不会红。只读仓库文件（contract + 取证 JSON + base 归档字节数），与 ABI/快照产物无关。
  log('门禁：快照 node 版本下限（声明 engines vs 快照实测）…')
  run('node', [gate('check-snapshot-node-floor.mjs')])

  // ---- 3. 插件注入链（python，跨平台）----
  let snapIn
  // 注入段产出、下游门禁段消费：原始注入源 -> 降级副本 的配对（跨块可见）。
  let degradePairsForGate = []
  if (!SKIP_INJECT) {
    // 统一补丁门禁（Phase 2a）：engine + vendor 补丁幂等施加与校验（registry.json）
    run('node', [join(ROOT, 'scripts', 'patches', 'apply-patches.mjs'), join(ROOT, 'vendor')])
    // 浏览器语法下限：注入段降级（0.14.1 块C G-1，与本地链 build-apk-013.ps1:219-255 等价）
    //
    // 真因：注入进快照的 lib/client.js 若携带 Chromium 87 之后的语法（`?.` 等），老内核
    // （Android 10 / WebView 87，唯一在案的实测老内核 = 87.0.4280.101）解析期即失败 → 整个模块
    // 不执行。本链此前只有**注入后**的 `--scan`（下方第 4 段），却没有任何步骤把产物降到合规形态
    // → 云端自包含构建必判红（实测 `--scan vendor/dshmarketplace-plugin` 差分 1/1）。
    //
    // **为什么必须走暂存副本、禁止原地**：
    //   · `vendor/**/lib/` 是**入库跟踪**的（.gitignore 显式 `!vendor/...` 例外）→ 原地降级会写脏
    //     工作树，绊停发布链自身的 dirty 门禁，并让「产物可追溯到已提交源码」失效；
    //   · `plugins/*/lib/` 在 .gitignore 内，但原地降级会改写 lib/ 与包内 node_modules 副本 →
    //     使后续构建误用临时降级结果。
    // 故：需要产物级降级的 vendor 三源先复制到 work 下的**暂存副本**再降级，并把暂存路径交给
    // combo 预计算与 inject-all（两处必须同一份，否则 combo 键与注入内容不一致）。
    // 内置 client bundle 使用各自构建脚本中与门禁共享的浏览器目标（tsdown.client.ts / build-client.mjs），
    // 不在此处重复降级（重复降级会制造镜像漂移，且无收益）。
    //
    // **顺序硬约束**：必须在 combo 预计算之前——combo 缓存键 = sha256(client.js)，实测同一棵树
    // 「先算 combo」与「降级后再算」的键集合仅 49/62 重叠（13 条键随降级改变）；顺序反了这 13 条
    // 必然 miss（fail-open 静默回退，启动收益归零）。
    // **权威判据仍在下游**：注入完成后的 `--scan <注入后 tar>` 才是判红点，本步只负责把产物改成合规形态。
    log(`浏览器语法下限：注入段降级（暂存副本，${BROWSER_TARGET}）…`)
    const degradeStaged = join(work, 'degrade-src')
    mkdirSync(degradeStaged, { recursive: true })
    // 默认指向**原源目录**（表示「不降级」）；只有真的降级成功才改指向暂存副本。
    // 无 lib/client.js 的源不复制、保持原路径。
    // 根级注入源 = plugin-dirs.json.externals **全部**（不再只取 marketplace）。
    // 历史：只硬编码 dshmarketplace-plugin → 新登记的 external 包不进快照，而权威 patch 已挂它，
    // 于是 check-patch-mounts 判红「挂载了注入面之外的包」。dsh-plugin-subscriptions 即此。
    const externName = (p) => p.replace(/\\/g, '/').split('/').pop()
    const degraded = new Map()
    for (const dir of externalDirs) degraded.set(externName(dir), dir)
    const externMissing = [...degraded.keys()].filter((n) => !existsSync(join(degraded.get(n), 'package.json')))
    if (externMissing.length > 0) throw new Error('缺根级注入源：' + externMissing.join(', '))
    for (const [name, src] of degraded) {
      if (!existsSync(join(src, 'lib', 'client.js'))) {
        log(`  跳过降级（无 lib/client.js）：${src}`)
        continue
      }
      const dst = join(degradeStaged, name + '-degraded')
      rmSync(dst, { recursive: true, force: true })
      // cpSync recursive 等价于本地链的 `robocopy /MIR`（整树复制；排除 .git 以免把版本库带进暂存树）
      cpSync(src, dst, { recursive: true, filter: (s) => !s.split(/[\\/]/).includes('.git') })
      run('node', [gate('check-browser-syntax-floor.mjs'), '--degrade', '--stage', dst])
      degraded.set(name, dst)
      log(`  暂存降级就位：${src} -> ${dst}`)
    }
    const externalArgs = []
    for (const name of [...degraded.keys()].sort()) {
      externalArgs.push('--external', degraded.get(name))
      log(`  [inject] ${name} -> ${degraded.get(name)}`)
    }
    const marketDeg = degraded.get('dshmarketplace-plugin')
    const timeout = Number(process.env.DSH_APK_INJECT_TIMEOUT_MS ?? 30 * 60 * 1000)
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) {
      throw new Error('DSH_APK_INJECT_TIMEOUT_MS 必须为 1 到 2147483647 之间的整数毫秒数')
    }
    log(`单 pass 注入（@dsh-android + market + 权威 patch，全部装配 profile；超时 ${timeout} ms）…`)
    // ST-05：--all-profiles = 权威 patch 写给全部真实装配 profile（web+headless，负控 profile 除外）
    run(PYTHON, [
      join(ROOT, 'scripts', 'inject-all.py'), snapSrc, join(work, 'snap-final2.tar.xz'),
      join(ROOT, 'scripts', 'profile-web.cordis.patch.yml'),
      '--dsh-android', ...pluginDirs,
      ...externalArgs,
      '--all-profiles',
    ], { timeout, killSignal: 'SIGKILL', env: { ...process.env, PYTHONUNBUFFERED: '1' } })
    snapIn = join(work, 'snap-final2.tar.xz')
    // 注入源真源门禁的配对（含降级失败的源——那时 degraded.get(name) 仍指向原始源，
    // 配对左右相等，判据会如实走「没被改写」的 SKIP 分支，而不是假装通过）。
    for (const name of [...degraded.keys()].sort()) {
      const origSrc = externalDirs.find((d) => externName(d) === name)
      if (origSrc === undefined) continue
      if (!existsSync(join(origSrc, 'lib', 'client.js'))) continue
      degradePairsForGate.push('--pair', origSrc + '=' + degraded.get(name))
    }
  } else {
    snapIn = snapSrc
    log('--skip-inject：直接用输入快照（dev 档；权限归一化只在注入链发生，禁止用于发布资产）')
  }

  // ---- 4. 门禁（注入后；与 build-apk-013.ps1 同一份门禁集）----
  log('门禁：patch 挂载集校验（双向差集）…')
  run('node', [gate('check-patch-mounts.mjs'), join(ROOT, 'scripts', 'profile-web.cordis.patch.yml'), ...pluginDirs, ...externalDirs])
  // profile 层共享依赖解析（0.15.x）：判据作用于构建 stage 树（软链已就位、尚未归档）。
  // --require + 负控：移走农场链后子进程复检必须判红，证明判据真在守链而不是被残留洗绿。
  log('门禁：profile 共享依赖解析（undici -> 引擎树）…')
  run('node', [gate('check-profile-undici-resolution.mjs'), '--require', '--negative-control'])
  // 注入面成员完整性（P0）：包内新增文件必须随注入进 tar，且相对导入不得悬空
  log('门禁：注入成员完整性（成员集合 + 相对导入可解析）…')
  run('node', [gate('check-inject-completeness.mjs'), snapIn])
  // combo 死缓存回流防护（0.14.2 撤销 A3 后反向）：产物里不得再出现 .combo-cache，构建链不得再调
  // combo-precompute——上游 rc.1 已把 combo 载荷改懒构造，5 MiB 预计算清单反而更慢（实测见补丁头注）。
  log('门禁：combo 死缓存不得回流产物…')
  run('node', [gate('check-combo-cache.mjs'), snapIn])
  // 浏览器语法下限（0.14.1 块C G-1）：入口 chunk 带 `static{}` 会让老内核（WebView <94）整模块不执行
  // → 纯白无字。判据 = 真实解析器 AST + esbuild 双 arm 逐字节差分（禁 grep），扫全清单。
  log('门禁：浏览器语法下限（AST + 双 arm 差分）…')
  run('node', [gate('check-browser-syntax-floor.mjs'), '--scan', snapIn])
  // 同一条产物的第二个方向的证据（0.2.2-rc.1 适配补）：上面那门的判据 2 只证明「不低于 esbuild 的
  // 口径」，不能代替对实际输出的语法检查。这里用真解析器按 ES2021
  // 档位逐文件 parse——解析失败即老内核解析期抛 SyntaxError、整模块一行不执行。
  log('门禁：浏览器 ES2021 可解析…')
  run('node', [gate('check-browser-parse-floor.mjs'), '--scan', snapIn])
  // 快照包名一致性（2026-10-27，issue #154 / apk #480 第 1 条）：注入进各装配 profile 的
  // cordis.patch.yml 里，shell 路径（bashPath/prefix/home/cwd）必须与 app/build.gradle.kts 的
  // applicationId 同源。改包名时漏改 patch，APK 装得上但引擎起不来（路径指向不存在的
  // /data/user/0/<旧包名>）。历史缺口：该门禁自存在起**从未被任何链调用**（apk #480 实测），
  // 只能在 CI 工作流里手动跑。
  //
  // 为什么是 python 而非 node：它是纯标准库的 tar 流式扫描（ELF 架构 + 机密 + 插件哈希 +
  // 逐 profile patch 比对），与 CI 的 ci-verify-snapshot.py 是**同一份实现**；PYTHON 常量已在
  // :26 定义（win32 → python，其余 → python3），与 build-snapshot-013.mjs 口径一致。
  //
  // 为什么**不**登记进 GATE_SCRIPTS（:64）：那个数组只收 .mjs，check-gate-skips.mjs:40 的正则
  // 也只解析 .mjs 形态的条目——把 .py 塞进去既不会被解析到，还会污染 :163 的「门禁集(N)」计数。
  // 「是否真的接线」改由 check-build-chain-abort.mjs 的静态断言守（断言本调用点必须在场）。
  log('门禁：快照包名一致性（applicationId vs 各 profile patch）…')
  run(PYTHON, [gate('ci-verify-snapshot.py'), snapIn, ABI, ...pluginDirs])
  // 模型面工具 wire 预算（0.14.0 §4.1）：注册集（解锁后上限）+ 初始可见集（模型第一眼）双口径。
  // 前置于本步的插件 npm build 已产出 plugins/*/lib，门禁真跑各插件 apply() 采集工具定义。
  // 注入源真源（2026-11-01）：降级副本被造出来了、注入时却用原始源——历史形态（PR #1272）。
  // --scan 判的是「产物内容是否合规」；原始源恰好也合规时两份字节都能过，选错看不出来。
  // 这里判「注入的是哪一份字节」：tar 内成员 sha256 必须等于降级副本且不等于原始源。
  // 输入只用字节（tar + 两份源目录），不解析日志。--skip-inject 档没有降级段，不判。
  // 上面注入段的降级表只在 if (!SKIP_INJECT) 块内存在，跨块引用会 ReferenceError——
  // 故这里由注入段把「原始源 -> 降级副本」的配对留在外层可见的变量里。
  if (degradePairsForGate.length === 0) {
    // 与本地链同口径：一个可判对象都没有时显式说出来，不静默略过。
    log('SKIP(#1)  注入源真源门禁：本轮没有任何带 lib/client.js 的 external，无可判对象')
  } else {
    log('门禁：注入源真源（tar 字节 == 降级副本，!= 原始源）…')
    run('node', [gate('check-degrade-source-of-truth.mjs'), '--snapshot', snapIn, ...degradePairsForGate, '--require'])
  }
  log('门禁：模型面工具 wire 预算（注册集 + 初始可见集）…')
  run('node', [gate('check-tool-surface-budget.mjs')])
  log('门禁：注入后 /api 路由鉴权 marker…')
  run('node', [gate('check-api-route-auth.mjs'), '--snapshot', snapIn])
  log('门禁：剥离清单后置断言（清单项必须不存在）…')
  run('node', [gate('check-strip-noop.mjs'), snapIn])
  log('门禁：快照权限模式…')
  const modes = spawnSync(process.execPath, [gate('check-snapshot-file-modes.mjs'), snapIn], { cwd: ROOT, encoding: 'utf8', stdio: 'inherit' })
  if (modes.status !== 0) {
    if (SKIP_INJECT) log('警告：--skip-inject 档快照未做权限归一化（dev 专档，禁止发布）')
    else throw new Error('快照权限模式校验失败')
  }
  // 快照内 node 入口 shim（真机实证 2026-10-31）：pnpm shim 烧死构建期前缀 /data/user/0/<包名>，
  // 而多用户设备（user 10）的运行前缀是 /data/user/10/... ⇒ 设备上 pnpm exit 127；usr/bin/npm 是
  // symlink ⇒ pnpm 的 passThruToNpm spawnSync('npm') 落地 ENOENT。与本地链同一份实现（差集必须为 0）。
  log('门禁：快照 node 入口 shim（自定位 + npm 普通文件）…')
  run('node', [gate('check-snapshot-node-shims.mjs'), snapIn])
  log('门禁：首启脚本清单落点（清单缺席即回落全树遍历）…')
  run('node', [gate('check-shebang-manifest.mjs'), snapIn])
  log('门禁：第三方许可…')
  run('node', [gate('check-third-party.mjs'), 'x', '--tar', snapIn, '--write-notices', join(ROOT, 'THIRD_PARTY_NOTICES.md')])
  log('门禁：机密（严格：归档不可读/成员为空即失败）…')
  run('node', [gate('check-snapshot-secrets.mjs'), snapIn, '--require'])
  log('门禁：ELF 架构…')
  run('node', [gate('elf-check.mjs'), snapIn, ABI])
  log('门禁：运行时补丁资产（严格，快照缺席即失败）…')
  run('node', [gate('check-runtime-assets.mjs'), ABI, '--require', '--snapshot', snapIn])
  // H-1（0.14.2-fx-2）：MCP client 运行期依赖闭包（该宿主不在我们装配的行面上，
  // check-engine-overlay 的正向闭包结构性看不见它——设备实测 boot 硬崩的正是这条）。
  log('门禁：MCP client 运行期依赖闭包（严格）…')
  run('node', [gate('check-mcp-client-deps.mjs'), ABI, '--require', '--snapshot', snapIn])
  // 严格产物检查：实际 P1 phase 探针、A1 profile 清单及退役 patchReload 不回流。
  log('门禁：实际 P1 phase 探针与 A1 profile 清单（严格）…')
  run('node', [gate('check-perf-instrumentation.mjs'), '--require', '--snapshot', snapIn, '--abi', ABI])

  // ---- 5. 许可资产（LICENSES + notices -> APK assets/licenses）----
  const licAssets = join(apkDir, 'app', 'src', 'main', 'assets', 'licenses')
  mkdirSync(licAssets, { recursive: true })
  for (const f of readdirSync(join(ROOT, 'LICENSES'))) if (f.endsWith('.txt')) copyFileSync(join(ROOT, 'LICENSES', f), join(licAssets, f))
  copyFileSync(join(ROOT, 'THIRD_PARTY_NOTICES.md'), join(licAssets, 'THIRD_PARTY_NOTICES.md'))
  log('许可资产就位')

  // ---- 5b. 只交快照（调试链入口，见文件头 --emit-snapshot）----
  //
  // 位置是判据的一部分：**必须**在全部注入后门禁通过之后、Gradle 之前。放前面 = 交出一份
  // 没验过的快照；放后面 = 要跑一遍 gradle 才拿得到（调试链会再跑一次，白烧十几分钟）。
  if (EMIT_SNAPSHOT) {
    const emitPath = resolve(EMIT_SNAPSHOT)
    const emitSha = emitVerifiedSnapshot(snapIn, emitPath, ABI)
    console.log('EMIT_SNAPSHOT OK abi=' + ABI + ' snapshot=' + emitPath + ' sha256=' + emitSha
      + ' injected=' + (!SKIP_INJECT))
    process.exit(0)
  }

  // ---- 6-8. Shared terminal stage: snapshot/fingerprint + Gradle + copy ----
  const name = `dsh-mobile-apk-v${versionName}-${ABI}.apk`
  log('构建 APK…')
  // The terminal stage only exposes the selected ABI to Gradle.
  const { loaderDir: nativeLinuxLoaderDir } = configureBionilux()
  run(process.execPath, [gate('check-native-linux-loader.mjs'), '--source', nativeLinuxLoaderDir, '--abi', ABI])
  const finalApk = assembleApk({
    snapshot: snapIn,
    apkDir,
    outputDir: OUT,
    artifactName: name,
    suffix: SUFFIX,
    versionCode,
    clean: true,
    abi: ABI,
    nativeLinuxLoaderDir,
    fingerprintGate: gate('check-snapshot-fingerprint.mjs'),
    log,
  }, (cmd, argv, opts) => spawnSync(cmd, argv, { cwd: ROOT, encoding: 'utf8', stdio: 'inherit', ...opts }))
  run(PYTHON, [gate('source-build/check-snapshot-pin.py'), '--abi', ABI, '--apk', finalApk])
  // 内嵌快照「真的能解压」门禁（0.14.7 / task-9 D-4）：必须紧跟 assembleApk —— 那时
  // assets/snapshot.tar.xz 正是本次被复制进 APK 的字节。判据与本地链同源（同一份脚本）。
  log('门禁：内嵌快照可解压（设备同源 streaming 解码器全量解压）…')
  run('node', [gate('check-snapshot-decode.mjs'), '--tar', join(apkDir, 'app', 'src', 'main', 'assets', 'snapshot.tar.xz'), '--require'])
  run(process.execPath, [gate('check-apk-signatures.mjs'), '--self-test'])
  // 产物形态门禁（与签名同一「最终产物」关口）：签名全绿不区分 debug/release 变体——
  // 0.14.9 发布产物就是 debug 变体（全链 :app:assembleDebug + debug/release 共用 signingConfigs.repoDebug），
  // badging 带 application-debuggable，而签名门禁对此完全无感。--require：刚打出 APK 的机器必有 SDK。
  run(process.execPath, [gate('check-apk-form.mjs'), '--self-test'])
  verifyApks({ signatureGate: gate('check-apk-signatures.mjs'), formGate: gate('check-apk-form.mjs'), directories: [OUT], selfTest: false, log },
    (cmd, argv, opts) => spawnSync(cmd, argv, { cwd: ROOT, encoding: 'utf8', stdio: 'inherit', ...opts }))
  console.log(`=== 完成（${ABI} ${SUFFIX}）===\nAPK=${join(OUT, name)}`)
} catch (e) {
  console.error(`[build-apk/${ABI}] ${e.message}`)
  process.exit(1)
}
