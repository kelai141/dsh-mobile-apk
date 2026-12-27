#!/usr/bin/env node
// 扫描快照中的引擎、内置插件和原生依赖，核对版本、许可、补丁及运行时依赖。
// 按安装路径检查每个 DSH 副本，包括嵌套依赖和别名。退役包由 slim.json 逐项反查。
// 用法：node scripts/check-engine-overlay.mjs <snapshot.tar.xz> [--abi arm64|x86_64] [--manifest scripts/snapshot-config/engine-overlay.json]
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { overlayForAbi } from './lib/overlay-abi.mjs'
import { basename, join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'
import { resolveEnginePatchTarget } from './patches/resolve-engine-patch-target.mjs'
import { planPiStreaming } from './patches/pi-upstream-streaming-020.mjs'
import { planPatch as planPtcAndroid } from './patches/ptc-android-native-A1.mjs'
import { planMimoThinking } from './patches/mimo-thinking-toggle-056.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const snap = process.argv[2]
let manArg = null
{
  const i = process.argv.indexOf('--manifest')
  if (i > 0) manArg = resolve(process.argv[i + 1])
}
const manifestPath = manArg ?? join(HERE, 'snapshot-config', 'engine-overlay.json')
if (!snap) { console.error('用法: node scripts/check-engine-overlay.mjs <snapshot.tar.xz> [--abi arm64|x86_64] [--manifest <engine-overlay.json>]'); process.exit(2) }
const abiArg = process.argv.indexOf('--abi')
const M = overlayForAbi(JSON.parse(readFileSync(manifestPath, 'utf8')),
  abiArg < 0 ? basename(dirname(snap)) : process.argv[abiArg + 1])
// vendor、pin 和 nested 依赖的许可证须与登记一致。
const LICENSES = JSON.parse(readFileSync(join(HERE, 'snapshot-config', 'engine-overlay-licenses.json'), 'utf8')).licenses
// 引擎树补丁和精确校验器的登记表。
const PATCH_REGISTRY = JSON.parse(readFileSync(join(HERE, 'patches', 'registry.json'), 'utf8'))

const NM = 'usr/lib/node_modules/@deepseek-ai/dsh/'
const want = new Map() // tarPath -> { kind, name, version, host }
const put = (rel, kind, name, version) => want.set(NM + rel, { kind, name, version })
put('package.json', 'root', '@deepseek-ai/dsh', M.engineVersion)
for (const [n, v] of Object.entries(M.packages)) put(`node_modules/${n}/package.json`, 'pkg', n, v)
for (const [n, v] of Object.entries(M.vendorTop ?? {})) put(`node_modules/${n}/package.json`, 'vendor', n, v)
for (const [n, v] of Object.entries(M.pins ?? {})) put(`node_modules/${n}/package.json`, 'pin', n, v)
for (const [h, children] of Object.entries(M.nested ?? {})) {
  for (const [n, v] of Object.entries(children)) put(`node_modules/${h}/node_modules/${n}/package.json`, 'nested', n, v)
}
for (const entry of M.keepUnpublished ?? []) {
  const match = /^(\S+) \(([^()\s]+)\)$/.exec(entry)
  if (!match) throw Error('未登记原生依赖的精确版本: ' + entry)
  put(`node_modules/${match[1]}/package.json`, 'keep', match[1], match[2])
}
// 只验证 package.json 会漏掉发布物缺少内置技能或预设文件的情况。
const CARRIERS = [
  { label: 'agent-preset skills/', prefix: NM + 'node_modules/@deepseek-ai/dsh-agent-preset/skills/' },
  { label: 'web-app presets/', prefix: NM + 'node_modules/@deepseek-ai/dsh-web-app/presets/' },
]
// 从快照读取基础、Web、桌面 CUA 和 Android profile 层。条件行保守纳入依赖检查。
const ROW_FILES = [
  NM + 'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml',
  NM + 'node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml',
  NM + 'node_modules/@deepseek-ai/dsh-web-app/cua.patch.yml',
  'home/.dsh/profiles/web/cordis.patch.yml',
]
// 按 YAML 序列项收集引用的包，忽略注释。导出子路径由所属包提供。
function mountedRowNames(text) {
  const out = new Set()
  const finish = (item) => {
    if (item === null || item.name === null) return
    // 条件表达式取决于设备环境，只有字面 true 能静态排除。
    if (item.disabled === true) return
    out.add(item.name.split('/').slice(0, item.name.startsWith('@') ? 2 : 1).join('/'))
  }
  let item = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim()
    if (line.length === 0) continue
    if (/^- /.test(line) || line === '-') {
      finish(item)
      item = { name: null, disabled: null }
      const rest = line === '-' ? '' : line.slice(2).trim()
      if (rest.length > 0) {
        const m = /^name:\s*['"]?([^'"]+?)['"]?$/.exec(rest)
        if (m) item.name = m[1].trim()
      }
      continue
    }
    if (item === null) continue
    const mName = /^name:\s*['"]?([^'"]+?)['"]?$/.exec(line)
    if (mName) { item.name = mName[1].trim(); continue }
    const mDis = /^disabled:\s*(.+)$/.exec(line)
    if (mDis) {
      const v = mDis[1].trim()
      item.disabled = (v === 'true') ? true : null
    }
  }
  finish(item)
  return out
}
/* 正向闭包豁免仅限指定引用方。web-app 挂载的 dsh-office-kit 在需要使用 Kit 时才
 * 通过 import.meta.resolve 加载转换器或编辑器，缺失时报告 unavailable。
 * Android 快照不包含 LibreOffice Kit，其他包新增对它的依赖仍须审查。 */
const RUNTIME_MISSING_OK = new Map([
  ['@deepseek-ai/libreoffice-kit', '@deepseek-ai/dsh-office-kit'],
])
// 每个启用的 engine 补丁都须提供 marker 或精确校验器。
for (const patch of PATCH_REGISTRY.patches.filter((p) => p.scope === 'engine' && p.overlayCheck !== false)) {
  for (const path of [patch.target, ...(patch.additionalTargets ?? [])]) {
    const marker = String(patch.targetMarkers?.[path] ?? patch.marker ?? '').replace(/（.*$/, '').trim()
    if (!marker && !patch.verifier) throw new Error('engine patch missing verification: ' + patch.id)
    const previous = want.get(path)
    const requiredMarkers = [...(previous?.requiredMarkers ?? []), ...(path === patch.target ? patch.requiredMarkers ?? [] : [])]
    // Multiple patches can own the same artifact. Exact verifiers run per patch below.
    if (previous?.marker && !previous.verifier) requiredMarkers.push(previous.marker)
    if (requiredMarkers.some(marker => typeof marker !== 'string' || !marker.trim())) throw new Error('engine patch invalid requiredMarkers: ' + patch.id)
    want.set(path, { kind: 'patch-marker', name: patch.id, version: null, marker, requiredMarkers: [...new Set(requiredMarkers)],
      verifier: patch.verifier, discovery: (path === patch.target ? patch.targetDiscovery : undefined) ?? previous?.discovery })
  }
  if (patch.verifier) {
    // 取包根 = 目标路径里**最靠后**的 /lib/ 或 /dist/ 之前那段。不能写成「有 /lib/ 就用 /lib/」：
// 引擎树里所有路径都以 `usr/lib/node_modules/...` 开头，那个 /lib/ 在索引 3，会让 packageBase 退化成 `usr`
// （实测：pi-ai 的 dist/api/*.js 被判「usr/package.json 缺失」的假红）。
const libIdx = patch.target.lastIndexOf('/lib/')
const distIdx = patch.target.lastIndexOf('/dist/')
const packageBase = patch.target.slice(0, Math.max(libIdx, distIdx))
    if (!want.has(packageBase + '/package.json')) want.set(packageBase + '/package.json', { kind: 'verifier-identity', name: patch.id, version: null })
  }
}

/** Resolve exact telemetry requirements using the consumer's actual nested lookup order. */
function exactRuntimeDependencyGaps(present, roots) {
  const gaps = []
  const seen = new Set()
  const queue = [...roots]
  const resolvePackage = (consumer, dependency) => {
    let directory = consumer.slice(0, consumer.lastIndexOf('/'))
    while (directory) {
      const candidate = directory + '/node_modules/' + dependency + '/package.json'
      if (!directory.endsWith('/node_modules') && directory !== 'node_modules'
        && present[candidate]?.name === dependency) return candidate
      directory = directory.slice(0, Math.max(0, directory.lastIndexOf('/')))
    }
    return null
  }
  while (queue.length) {
    const consumer = queue.shift()
    if (seen.has(consumer)) continue
    seen.add(consumer)
    const metadata = present[consumer]
    if (!metadata) continue
    for (const [dependency, required] of Object.entries(metadata.runtimeRequirements ?? {})) {
      const resolved = resolvePackage(consumer, dependency)
      if (!resolved) {
        gaps.push({ consumer, dependency, required, actual: null, resolved: null })
        continue
      }
      const actual = present[resolved].version
      if (/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(required) && actual !== required) {
        gaps.push({ consumer, dependency, required, actual, resolved })
      }
      queue.push(resolved)
    }
  }
  return gaps
}
// Exact dependency resolution ends.

const py = `
import tarfile, json, sys, re
want = set(json.loads(open(sys.argv[2], 'r', encoding='utf-8').read()))
discoveries = json.loads(open(sys.argv[6], 'r', encoding='utf-8').read())  # 发现式目标（目录 + 文件名前缀）
nm = sys.argv[3]
prefixes = json.loads(open(sys.argv[4], 'r', encoding='utf-8').read())   # 内置预设载体目录，见 CARRIERS
mounts = set(json.loads(open(sys.argv[5], 'r', encoding='utf-8').read())) # 行面来源文件（bundle/profile patch）
hits = {}
present = {}
rowFiles = {}
carriers = [0] * len(prefixes)
looked_non_pkg = 0
with tarfile.open(sys.argv[1], 'r|xz') as t:
    for m in t:
        n = m.name
        if m.isfile():
            for idx, pre in enumerate(prefixes):
                if n.startswith(pre):
                    carriers[idx] += 1
        if not m.isfile():
            continue
        # 行面（谁真的被挂载）：bundle/profile 的 cordis.patch.yml 原样取回，供正向闭包定范围
        if n in mounts:
            rowFiles[n] = t.extractfile(m).read().decode('utf-8', 'replace')
            continue
        # 同时读取清单、补丁目标和根据文件名前缀定位的构建产物。
        need_hit = n in want or any(
            n.startswith(d['directory'] + '/')
            and '/' not in n[len(d['directory']) + 1:]
            and n.rsplit('/', 1)[-1].startswith(d['filenamePrefix']) and n.endswith('.js')
            for d in discoveries)
        # 也读取引擎目录外的安装包元数据，避免别名掩盖旧 DSH 副本。
        need_present = n.endswith('/package.json') and (
            n.startswith(nm) or re.search(r'(?:^|/)node_modules/(?:@[^/]+/)?[^/]+/package[.]json$', n))
        if not (need_hit or need_present):
            continue
        txt = t.extractfile(m).read().decode('utf-8', 'replace')
        if need_hit:
            hits[n] = txt
        if not need_present:
            looked_non_pkg += 1
            continue
        # 反向面：快照内每个包的 (version, deps) —— 供依赖闭包判定「未登记且无来源」
        try:
            j = json.loads(txt)
        except (ValueError, TypeError):
            j = {}
        if not isinstance(j, dict):
            j = {}
        if not n.startswith(nm) and '/node_modules/@deepseek-ai/dsh' not in '/' + n and not str(j.get('name')).startswith('@deepseek-ai/dsh'):
            continue
        present[n] = {'name': j.get('name'), 'version': j.get('version'), 'dir': nm,
                      'deps': list((j.get('dependencies') or {}).keys())
                              + list((j.get('optionalDependencies') or {}).keys())
                              + list((j.get('peerDependencies') or {}).keys()),
                      'runtimeDeps': list((j.get('dependencies') or {}).keys()),
                      'runtimeRequirements': j.get('dependencies') or {}}
print(json.dumps({'hits': hits, 'carriers': carriers, 'present': present, 'rowFiles': rowFiles, 'lookedNonPkg': looked_non_pkg}))
`
let res
try {
  // python 脚本与 want 清单都经临时文件传递（cmd.exe 对多行 -c 参数/超长 argv 直接碎裂）
  const tmpPy = join(dirname(snap), `.engine-overlay-scan-${process.pid}.py`)
  const wantFile = join(dirname(snap), `.engine-overlay-want-${process.pid}.json`)
  const carrierFile = join(dirname(snap), `.engine-overlay-carriers-${process.pid}.json`)
  const mountFile = join(dirname(snap), `.engine-overlay-mounts-${process.pid}.json`)
  const discoveryFile = join(dirname(snap), `.engine-overlay-discovery-${process.pid}.json`)
  writeFileSync(tmpPy, py)
  writeFileSync(wantFile, JSON.stringify([...want.keys(), ...CARRIERS.map(c => c.prefix)]))
  writeFileSync(discoveryFile, JSON.stringify([...want.values()]
    .map((m) => m.discovery)
    .filter((d) => d !== undefined)))
  writeFileSync(carrierFile, JSON.stringify(CARRIERS.map(c => c.prefix)))
  writeFileSync(mountFile, JSON.stringify(ROW_FILES))
  try {
    const snapWin = snap.replace(/\\/g, '/')
    res = JSON.parse(execSync(`${process.platform === 'win32' ? 'python' : 'python3'} ${JSON.stringify(tmpPy)} ${JSON.stringify(snapWin)} ${JSON.stringify(wantFile)} ${JSON.stringify(NM)} ${JSON.stringify(carrierFile)} ${JSON.stringify(mountFile)} ${JSON.stringify(discoveryFile)}`, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }))
  } finally {
    rmSync(tmpPy, { force: true })
    rmSync(wantFile, { force: true })
    rmSync(carrierFile, { force: true })
    rmSync(mountFile, { force: true })
    rmSync(discoveryFile, { force: true })
  }
} catch (e) {
  console.error(`ENGINE-OVERLAY CHECK FAILED（扫描执行失败）: ${String(e).slice(0, 400)}`)
  process.exit(1)
}

// Check each installed copy before the reverse closure deduplicates names.
// Package exports and source fixtures can also have a package.json. Only a
// node_modules installation (including a package alias) is a runtime copy.
function engineVersionIssues(present, manifest) {
  const problems = []
  const dsh = /^@deepseek-ai\/dsh(?:-|$)/
  for (const spec of manifest.keepUnpublished ?? []) {
    if (dsh.test(spec.split(' ')[0])) problems.push('[engine] 不得沿用旧版 DSH 包: ' + spec)
  }
  for (const [path, pkg] of Object.entries(present)) {
    const dir = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(path)?.[1]
    if (!dir) continue
    if (dsh.test(dir) && pkg.name !== dir) {
      problems.push('[engine] 包名与安装目录不符: ' + path + ' -> ' + pkg.name)
    } else if (dsh.test(pkg.name) && pkg.version !== manifest.engineVersion) {
      problems.push('[engine] ' + path + ' 期望 ' + manifest.engineVersion + ' 实得 ' + pkg.version)
    }
  }
  return problems
}

const fails = engineVersionIssues(res.present, M)
let checked = 0
for (const patch of PATCH_REGISTRY.patches.filter(p => p.scope === 'engine' && p.overlayCheck !== false)) {
  try {
    if (patch.targetDiscovery) {
      const target = resolveEnginePatchTarget(patch, Object.entries(res.hits))
      const meta = want.get(patch.target)
      want.delete(patch.target)
      want.set(target, meta)
    }
    if (patch.verifier) {
      const isPi = patch.id === 'pi-upstream-streaming-020' && patch.verifier === patch.id
      const isPtc = patch.id === 'ptc-android-native-A1' && patch.verifier === patch.id
      const isMimo = patch.id === 'mimo-thinking-toggle-056' && patch.verifier === patch.id
      if (!isPi && !isPtc && !isMimo) throw new Error('unknown exact verifier: ' + patch.id)
      const base = isPi ? NM + 'node_modules/@earendil-works/pi-ai' : NM + 'node_modules/@deepseek-ai/dsh-ptc-runtime-node'
      const read = file => {
        const text = res.hits[base + '/' + file]
        if (typeof text !== 'string') throw new Error('missing exact-verifier target: ' + file)
        return text
      }
      const plan = isPi
        ? planPiStreaming('', read)
        : isPtc
          ? planPtcAndroid('', false, read)
          : planMimoThinking(file => res.hits[file])
      if (plan.some(file => file.before !== file.after)) throw new Error('incomplete exact multi-file patch: ' + patch.id)
    }
  } catch (error) { fails.push('[exact-patch] ' + patch.id + ': ' + error.message) }
}
// 非清单目标必须被扫描器读到，否则无法验证补丁。
{
  const nonPkgWant = [...want.keys()].filter((p) => !p.endsWith('/package.json')).length
  const looked = res.lookedNonPkg ?? 0
  if (nonPkgWant > 0 && looked === 0) {
    fails.push('扫描器口径失效：want 含 ' + nonPkgWant + ' 个非 package.json 目标（patch-marker 等），但一个都没取回')
  }
}
for (const [path, meta] of want) {
  const content = res.hits[path]
  if (!content) {
    if (meta.kind === 'keep') fails.push(`keep 包缺失: ${meta.name}`)
    else fails.push(`[${meta.kind}] 缺失: ${meta.name} (${path})`)
    continue
  }
  if (meta.version) {
    let pkg
    try { pkg = JSON.parse(content) } catch { /* 下面按缺失字段拒绝 */ }
    if (pkg?.name !== meta.name) fails.push('[' + meta.kind + '] 包名不符: ' + meta.name + ' 实得 ' + pkg?.name)
    const ver = pkg?.version
    if (ver !== meta.version) fails.push(`[${meta.kind}] 版本不符: ${meta.name} 期望 ${meta.version} 实得 ${ver}`)
    if (['vendor', 'nested', 'pin'].includes(meta.kind)) {
      const expected = LICENSES[meta.name]
      if (!expected || pkg?.license !== expected) {
        fails.push('[license] ' + meta.name + ' 登记 ' + expected + ' 实得 ' + pkg?.license + '，需复核许可声明')
      }
    }
    checked++
  } else if (meta.kind === 'patch-marker') {
    if (!meta.verifier && !content.includes(meta.marker)) fails.push(`[patch-marker] ${meta.name} 标记「${meta.marker}」缺席（快照早于本代码集的补丁集，或补丁未施加；engine 补丁在构建快照时施加，官方 release 快照只含它发布那一刻的补丁集 —— 请用 node scripts/build-snapshot-013.mjs <abi> 按当前代码集重建快照后再打包）`)
    for (const marker of meta.requiredMarkers ?? []) {
      if (!content.includes(marker)) fails.push(`[patch-marker] ${meta.name} 必需标记「${marker}」缺席（快照来自旧补丁集）`)
    }
    checked++
  } else checked++
}
// 顶层安装的包必须经过登记或能从登记项的声明依赖到达。
{
  const present = res.present ?? {}
  const declared = new Set()
  for (const name of Object.keys(M.packages ?? {})) declared.add(name)
  for (const name of Object.keys(M.vendorTop ?? {})) declared.add(name)
  for (const name of Object.keys(M.pins ?? {})) declared.add(name)
  for (const entry of M.keepUnpublished ?? []) declared.add(entry.replace(/ \(.+$/, '').trim())
  for (const name of M.extraPresent ?? []) declared.add(name)
  // name -> tarPath（同名多副本时取第一个：闭包判定只需可达性）
  // 只统计「顶层包目录」：路径 = <NM>node_modules/<pkg|@scope/pkg>/package.json。
  // 更深层的 package.json 是嵌套副本；name 与目录名不一致的是 exports 子路径等非包目录（跳过）。
  const byName = new Map()
  for (const [path, meta] of Object.entries(present)) {
    if (!meta?.name || !path.startsWith(NM + 'node_modules/')) continue
    const rel = path.slice(NM.length + 'node_modules/'.length)
    const parts = rel.split('/')
    const dirName = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
    const depth = parts[0].startsWith('@') ? 3 : 2
    if (parts.length !== depth) continue          // 嵌套副本
    if (meta.name !== dirName) continue           // exports 子路径/别名目录
    if (byName.has(meta.name)) continue
    byName.set(meta.name, meta)
  }
  const reached = new Set()
  const queue = [...declared].filter((n) => byName.has(n))
  for (const n of queue) reached.add(n)
  while (queue.length > 0) {
    const cur = byName.get(queue.shift())
    for (const dep of cur?.deps ?? []) {
      if (reached.has(dep)) continue
      reached.add(dep)
      if (byName.has(dep)) queue.push(dep)
    }
  }
  const unaccounted = [...byName.keys()].filter((n) => !declared.has(n) && !reached.has(n)).sort()

  // 从配置中的挂载点出发，沿 dependencies 检查传递依赖。
  const mounted = new Set()
  const rowSources = res.rowFiles ?? {}
  let mountFilesRead = 0
  for (const path of ROW_FILES) {
    const text = rowSources[path]
    if (typeof text !== 'string') continue
    mountFilesRead++
    for (const n of mountedRowNames(text)) mounted.add(n)
  }
  // 行面必须都读到（缺文件 = 判据空转，比判红更危险）
  if (mountFilesRead !== ROW_FILES.length) {
    fails.push('行面文件未全部取到（' + mountFilesRead + '/' + ROW_FILES.length + '）——正向闭包判据会空转')
  }
  // 遥测 SDK 额外检查精确版本与嵌套解析顺序。
  const telemetryRoots = ['@deepseek-ai/dsh-otel', '@deepseek-ai/dsh-session-telemetry-otel']
    .filter(name => mounted.has(name))
    .map(name => NM + 'node_modules/' + name + '/package.json')
  for (const gap of exactRuntimeDependencyGaps(present, telemetryRoots)) {
    fails.push('[telemetry-runtime] ' + gap.consumer + ' requires ' + gap.dependency + '@' + gap.required
      + ', resolved ' + (gap.actual ?? 'missing') + ' at ' + (gap.resolved ?? 'no package'))
  }
  const runtimeGaps = new Map()
  const closureReached = new Set()
  {
    const queue = []
    for (const name of mounted) {
      if (closureReached.has(name)) continue
      closureReached.add(name)
      if (byName.has(name)) queue.push({ name, chain: [name] })
    }
    while (queue.length > 0) {
      const { name, chain } = queue.shift()
      for (const dep of byName.get(name)?.runtimeDeps ?? []) {
        const next = chain.concat(dep)
        if (byName.has(dep)) {
          if (closureReached.has(dep)) continue
          closureReached.add(dep)
          queue.push({ name: dep, chain: next })
          continue
        }
        if (RUNTIME_MISSING_OK.get(dep) === name) continue
        if (!runtimeGaps.has(dep)) runtimeGaps.set(dep, [])
        // 每条链都记下来（同一条缺席依赖可能由多条行面路径引入）；显示面有界，故封顶 4 条。
        const chains = runtimeGaps.get(dep)
        if (chains.length < 4) chains.push(next.join(' -> '))
      }
    }
  }
  console.log('  正向闭包：行面 ' + mountFilesRead + ' 文件 / 挂载点 ' + mounted.size + ' 个'
    + ' / 传递可达 ' + closureReached.size + ' / 运行时依赖缺口 ' + runtimeGaps.size)
  // 若没有访问任何传递依赖，检查行解析和快照清单是否完整。
  if (closureReached.size <= mounted.size) {
    fails.push('正向闭包判据疑似空转：传递可达 ' + closureReached.size + ' 不大于挂载点 ' + mounted.size
      + '——快照包元数据（runtimeDeps）或行面解析已退化，本判据没有真正走传递层')
  }
  if (runtimeGaps.size > 0) {
    for (const [dep, chains] of [...runtimeGaps.entries()].sort()) {
      console.log('    ' + dep + '  <- ' + chains.slice(0, 3).join('  |  ') + (chains.length > 3 ? ' 等 ' + chains.length + ' 条链' : ''))
    }
    fails.push('行面（会被挂载的包）的**传递**运行时依赖在快照内不可解析 ' + runtimeGaps.size + ' 条（见上方引用链）'
      + '——登记进 engine-overlay.json 的 packages/vendorTop（含全部传递依赖），'
      + '仅经核实的平台例外可在 RUNTIME_MISSING_OK 里按引用包登记。')
  }
  console.log('  反向面：快照内 ' + byName.size + ' 包 / 登记 ' + declared.size + ' / 依赖闭包可达 ' + reached.size
    + ' / 无来源 ' + unaccounted.length)
  // 根安装集断言（防「删登记项靠闭包兜住」）：dsh 根 package.json 的每个直接依赖都必须**逐条登记**
  // （版本钉面）或在 extraPresent 里显式声明——从 overlay 表删一个根依赖即红。
  const rootMeta = present[NM + 'package.json']
  const rootDeps = rootMeta?.deps ?? []
  // 声明但不安装的直接依赖（每条都带上游依据）。**两向判定**：
  //   ① 未登记且不在此表 ⇒ 判红（版本钉缺失，本条原有语义不变）；
  //   ② 在此表但快照里**真的存在** ⇒ 也判红（install 面已变，豁免过期，必须删条目而不是留着洗绿）。
  const uninstalled = new Map((M.uninstalledRootDeps ?? []).map((e) => [e.name, e]))
  const rootUnpinned = rootDeps.filter((n) => !declared.has(n) && !uninstalled.has(n)).sort()
  console.log('  根安装集：直接依赖 ' + rootDeps.length + ' 条 / 未登记 ' + rootUnpinned.length
    + ' / 声明但不安装 ' + uninstalled.size)
  if (rootUnpinned.length > 0) {
    fails.push('dsh 根直接依赖未登记（版本钉缺失）' + rootUnpinned.length + ' 个: [' + rootUnpinned.slice(0, 8).join(', ') + ']')
  }
  for (const [name, entry] of uninstalled) {
    if (rootDeps.includes(name) === false) {
      fails.push('uninstalledRootDeps 条目 "' + name + '" 已不是 dsh 根直接依赖——上游已改，请删掉该条目')
      continue
    }
    if (byName.has(name)) {
      fails.push('uninstalledRootDeps 条目 "' + name + '" 在快照里**确实存在**——声明与实况矛盾，'
        + '该包已进安装面：请改为登记进 packages 并删除本条豁免')
      continue
    }
    console.log('    [未安装] ' + name + '（上游依据：' + String(entry.reason).slice(0, 40) + '…）')
  }
  if (unaccounted.length > 0) {
    fails.push('未登记且依赖闭包不可达的包 ' + unaccounted.length + ' 个: [' + unaccounted.slice(0, 5).join(', ') + ']'
      + '——若为上游新增依赖请登记进 engine-overlay.json，若是被塞入的包请移除')
  }
}
CARRIERS.forEach((c, idx) => {
  const count = res.carriers?.[idx] ?? 0
  if (count < 1) fails.push(`内置预设载体为空：${c.label} 命中 ${count} 项（包在但内容没发布 = 上游 files 漏项，产品面「没有可用预设」）`)
  else console.log(`  预设载体 ${c.label}: ${count} 项`)
})

// 在构建后的安装树中反查 slim.json 登记的每个退役包。
{
  const stale = (JSON.parse(readFileSync(join(HERE, 'snapshot-config', 'slim.json'), 'utf8')).engineStalePackages ?? [])
  const present = res.present ?? {}
  const names = new Set(Object.values(present).map((m) => m?.name).filter(Boolean))
  for (const entry of stale) {
    if (names.has(entry.name)) {
      fails.push(`基座残留未剔除: ${entry.name}——slim.json 声明要删，快照里却还在（剔除步未生效或基座换代）`)
    }
  }
  if (stale.length) console.log(`  基座残留反向断言：${stale.length} 条声明已逐条核验（在树即红）`)
}

if (fails.length) {
  console.error(`ENGINE-OVERLAY CHECK FAILED（${fails.length} 项）:`)
  for (const f of fails) console.error('  - ' + f)
  process.exit(1)
}
console.log(`ENGINE-OVERLAY CHECK PASSED（${checked} 包版本断言 + presets 在场；引擎 ${M.engineVersion}）`)
