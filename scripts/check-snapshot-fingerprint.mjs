#!/usr/bin/env node
// check-snapshot-fingerprint.mjs — 快照指纹对账门禁（0.13.8-b 批 B2 / ST-04，溯源 F-ENV-01）
//
// 缺的同步路径：全仓没有任何 `sha256(assets/snapshot.tar.xz) == assets/snapshot.sha256` 断言。
// 三个构建脚本会重写声明值，走完整链是安全的；**但「手工替换 tar」这一动作没有机器校验**
// （壳侧 EngineManager.snapshotFresh() 只做字符串比较，陈旧即跳过重解压，运行期也发现不了）。
//
// 断言：assets/snapshot.tar.xz 的实际 sha256（小写十六进制）== assets/snapshot.sha256 的声明值（逐字节）。
// 两个 ABI 各自构建时各自声明值与各自 tar 一致——不得再出现「入库值是单一 ABI 构建的事实」。
//
// issue #993（判据失效模式：vacuous pass——「在场」当成「可用」）：
//   Hard 插件清单（`assets/plugin-hard-manifest.json`）此前只判 `existsSync`。于是
//   `{"entries":[]}`（12 B）与 0 字节文件都 PASS，而运行期 `PluginMounts.ensureHard` 对它们
//   一律 `return null` → `REFUSAL_HARD_BUNDLE_SELECTION`，用户只看到「快照指纹不可用」这类抽象文案。
//   修法 = 判据从「文件在」提到「文件可解析且不是空壳」：`schema`/`entries` 必须存在，
//   `entries` 必须是**非空**数组且每项带非空 `id`/`name`，`profileEntries` 同理且必须是 `entries` 的子集
//   （这是壳侧 `cacheHard` 的同款前置；门禁挡在前面，运行期就不会拒绝启动）。
//
// 用法：node scripts/check-snapshot-fingerprint.mjs [--require] [--root <树>]
//   --require  构建链/发布链用：tar 缺席即失败（不得 SKIP exit 0）。也可用 DSH_REQUIRE_SNAPSHOT_FINGERPRINT=1。
//   --root     仅用于反向验证或非标准布局；缺省自动探测「含 app/src/main 的树」。
//   --apk <file> [--sha256 <hash>]  核对最终 APK 中的三份快照资产。
//   --self-test 判别力自证（含 issue #993 的空壳清单负控）。
// 退出码：0 = 通过（或 CI 净检出下明确计数并打印的 SKIP）；1 = 不一致 / 声明缺席 / 树定位失败 / 清单不可用。
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { join, dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)

/**
 * Hard 插件清单的可核对性判据（纯函数，供 --self-test 直接钉住）。
 *
 * issue #993：这条判据的失效形态是「文件在、内容空」——`existsSync` 对它恒真。
 * 所以判定必须落在**解析后的结构**上，且每一条都有非空下限：
 *   - 不是合法 JSON ⇒ 红（运行期 JSONException 同样会拒绝）；
 *   - `schema` 必须是数字且 `entries` 必须是数组 ⇒ 红（结构缺失同上）；
 *   - `entries.length > 0` ⇒ 红（空数组 = 「没有可挂载的插件」= 引擎必拒启动）；
 *   - 每项 `id`/`name` 必须是非空字符串 ⇒ 红（壳侧 `cacheHard` 逐项校验同一组字段）；
 *   - `profileEntries` 非空且 ⊆ `entries` ⇒ 红（壳侧 `cacheHard` 的同款前置）。
 * issue #1131 更正：此前这里写着「fingerprint 只做弱校验，它与 snapshot.sha256 的强对账由主判据
 * 负责」——**那条理由是错的**。`build-hard-manifest.mjs:121` 是
 * `createHash('sha256').update(readFileSync(snapshot)).digest('hex')`，即 `fingerprint` **就是**
 * tar 字节的 sha256，与 `snapshot.sha256` 是同一个数；「两份可能来自不同 ABI 的同一 tar」恰恰
 * 说明它们**必须**相等（同一 tar 同一哈希，与 ABI 无关）。
 * 漏掉这条的后果是实测过的：陈旧清单能通过结构判据，运行期却以
 * `hard-bundle-selection-unverified` 拒绝启动引擎（界面正常、引擎不干活）。
 *
 * @param {string} text 清单文件原文。
 * @returns {{problems: string[], counts?: {entries: number, profileEntries: number}}}
 *          problems 为空 = 清单可用；counts 只在能解析出数组时给出。
 */
/**
 * 清单 `fingerprint` 与 tar 实际哈希的强对账（issue #1131）。
 *
 * 绑定关系已坐实（不是推断）：`build-hard-manifest.mjs:121` 把 `sha256(tar 字节)` 直接写进
 * `fingerprint`。所以三者必须相等：
 *
 *     sha256(assets/snapshot.tar.xz) == assets/snapshot.sha256 == plugin-hard-manifest.json.fingerprint
 *
 * @param {unknown} manifestFingerprint 清单里的 fingerprint 字段。
 * @param {string} actualSha tar 的实际 sha256（小写十六进制）。
 * @returns {string|null} 问题描述；null = 一致。
 */
export const fingerprintProblem = (manifestFingerprint, actualSha) => {
  const got = typeof manifestFingerprint === 'string' ? manifestFingerprint.trim().toLowerCase() : ''
  if (got === '') return 'Hard 插件清单缺 fingerprint 字段（结构判据能过，但无法与快照对账）'
  if (!/^[0-9a-f]{64}$/.test(got)) return 'Hard 插件清单的 fingerprint 不是 64 位十六进制：' + JSON.stringify(manifestFingerprint)
  const want = String(actualSha).toLowerCase()
  if (got !== want) return 'Hard 插件清单与快照**不同代**：fingerprint=' + got + '，tar 实际=' + want
  return null
}

export const hardManifestProblem = (text) => {
  const problems = []
  let json = null
  try {
    json = JSON.parse(text)
  } catch (error) {
    return { problems: ['Hard 插件清单不是合法 JSON：' + String(error?.message ?? error)] }
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return { problems: ['Hard 插件清单的顶层不是对象（JSON=' + JSON.stringify(json).slice(0, 60) + '）'] }
  }
  if (typeof json.schema !== 'number') problems.push('Hard 插件清单缺 schema（壳侧 PluginMounts 按 schema=2 解析）')
  const entries = json.entries
  if (!Array.isArray(entries)) {
    problems.push('Hard 插件清单缺 entries 数组（运行期 ensureHard 直接返回 null）')
  } else if (entries.length === 0) {
    // 这正是 issue #993 的复现形态：文件在、12 B、PASS，而运行期拒绝启动引擎。
    problems.push('Hard 插件清单 entries 为空数组 —— 「文件在」不等于「可用」：运行期 ensureHard 返回 null，'
      + '引擎以 hard-bundle-selection-unverified 拒绝启动')
  } else {
    const badRows = entries.filter((entry) => entry === null || typeof entry !== 'object'
      || typeof entry.id !== 'string' || entry.id.trim() === ''
      || typeof entry.name !== 'string' || entry.name.trim() === '')
    if (badRows.length > 0) {
      problems.push('Hard 插件清单有 ' + badRows.length + ' 条 entry 缺非空 id/name（壳侧 cacheHard 会拒绝整份清单）')
    }
  }
  const profileEntries = json.profileEntries
  if (!Array.isArray(profileEntries)) {
    problems.push('Hard 插件清单缺 profileEntries 数组（壳侧 ensureHard 要求在场）')
  } else if (profileEntries.length === 0) {
    problems.push('Hard 插件清单 profileEntries 为空数组（壳侧 cacheHard 要求非空）')
  } else if (Array.isArray(entries)) {
    const keys = new Set(entries.map((entry) => JSON.stringify([entry?.id ?? null, entry?.name ?? null])))
    const outside = profileEntries.filter((entry) => !keys.has(JSON.stringify([entry?.id ?? null, entry?.name ?? null])))
    if (outside.length > 0) {
      problems.push('Hard 插件清单有 ' + outside.length + ' 条 profileEntry 不在 entries 里（壳侧 cacheHard 会拒绝）')
    }
  }
  const factoryBundles = json.factoryBundles
  if (factoryBundles !== undefined) {
    if (!Array.isArray(factoryBundles)) {
      problems.push('Hard 插件清单 factoryBundles 不是数组')
    } else {
      const badBundles = factoryBundles.filter((bundle) => bundle === null || typeof bundle !== 'object'
        || typeof bundle.name !== 'string' || bundle.name.trim() === ''
        || typeof bundle.version !== 'string' || bundle.version.trim() === ''
        || typeof bundle.patchSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(bundle.patchSha256.trim().toLowerCase()))
      if (badBundles.length > 0) {
        problems.push('Hard 插件清单有 ' + badBundles.length + ' 条 factoryBundles 缺合法 name/version/patchSha256')
      }
    }
  }
  const counts = {
    entries: Array.isArray(entries) ? entries.length : 0,
    profileEntries: Array.isArray(profileEntries) ? profileEntries.length : 0,
    factoryBundles: Array.isArray(factoryBundles) ? factoryBundles.length : 0,
  }
  return { problems, counts }
}

const FACTORY_BUNDLE_EXTRACT_PY = String.raw`import hashlib,json,lzma,posixpath,shutil,sys,tarfile,tempfile
from contextlib import ExitStack
def extract_bundles(compressed_stream):
  with ExitStack() as stack:
    raw=stack.enter_context(tempfile.TemporaryFile())
    shutil.copyfileobj(compressed_stream,raw,length=1024*1024)
    raw.seek(0)
    tf=stack.enter_context(tarfile.open(fileobj=raw,mode='r:'))
    all_members={m.name.lstrip('./'):m for m in tf.getmembers()}
    members={p:m for p,m in all_members.items() if m.isfile()}
    pkg_path='home/.dsh/profiles/web/package.json'
    if pkg_path not in members: raise SystemExit('tar 缺少 '+pkg_path)
    profile=json.loads(tf.extractfile(members[pkg_path]).read().decode('utf-8'))
    selected=profile.get('dsh',{}).get('profile',{}).get('bundles')
    if not isinstance(selected,list): raise SystemExit('web profile 缺少 dsh.profile.bundles')
    install='usr/lib/node_modules/@deepseek-ai/dsh/node_modules'
    profile_modules='home/.dsh/profiles/web/node_modules'
    bundles=[]
    for name in selected:
      package_path=None
      for root in (install,profile_modules):
        candidate=posixpath.join(root,name)
        mp=posixpath.join(candidate,'package.json')
        if mp in members: package_path=mp; break
      if package_path is None: raise SystemExit('tar 缺少 factory bundle: '+name)
      pkg=json.loads(tf.extractfile(members[package_path]).read().decode('utf-8'))
      declared=pkg.get('dsh',{}).get('bundle',{}).get('patch')
      patch_files=[declared] if isinstance(declared,str) else declared
      if not isinstance(patch_files,list) or not patch_files: raise SystemExit('tar bundle 缺少 dsh.bundle.patch: '+name)
      digest=hashlib.sha256(); digest.update(b'DSHBNDL1')
      for rel_patch in patch_files:
        pp=posixpath.normpath(posixpath.join(posixpath.dirname(package_path),rel_patch))
        if pp not in members: raise SystemExit('tar 缺少 bundle 补丁: '+name+':'+rel_patch)
        pb=rel_patch.encode('utf-8'); data=tf.extractfile(members[pp]).read()
        digest.update(len(pb).to_bytes(4,'big')); digest.update(pb)
        digest.update(len(data).to_bytes(8,'big')); digest.update(data)
      bundles.append({'name':name,'version':pkg.get('version'),'patchSha256':digest.hexdigest()})
    return sorted(bundles,key=lambda x:x['name'])`

export const compareFactoryBundles = (declaredBundles, actualBundles) => {
  const problems = []
  const want = [...declaredBundles].sort((a, b) => a.name.localeCompare(b.name))
  const got = [...actualBundles].sort((a, b) => a.name.localeCompare(b.name))
  const wantByName = new Map(want.map((b) => [b.name, b]))
  const gotByName = new Map(got.map((b) => [b.name, b]))
  for (const [name, w] of wantByName) {
    const g = gotByName.get(name)
    if (!g) {
      problems.push(`factoryBundles 声明了 ${name}，但 tar 中不存在`)
      continue
    }
    if (g.version !== w.version) {
      problems.push(`factoryBundles ${name} version 不一致：清单=${w.version}，tar 实际=${g.version}`)
    }
    if (String(g.patchSha256).toLowerCase() !== String(w.patchSha256).toLowerCase()) {
      problems.push(`factoryBundles ${name} patchSha256 不一致（identity drift）：清单=${w.patchSha256}，tar 实际=${g.patchSha256}`)
    }
  }
  for (const name of gotByName.keys()) {
    if (!wantByName.has(name)) {
      problems.push(`tar 中的 factory bundle ${name} 未在清单 factoryBundles 中登记`)
    }
  }
  return problems
}

export const verifyFactoryBundlesInTar = (tarPath, manifestObj) => {
  const declared = manifestObj?.factoryBundles
  if (!Array.isArray(declared) || declared.length === 0) return []
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const script = `${FACTORY_BUNDLE_EXTRACT_PY}\nwith lzma.open(sys.argv[1],'rb') as s:\n  print(json.dumps(extract_bundles(s),separators=(',',':')))`
  const res = spawnSync(python, ['-c', script, resolve(tarPath)], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || res.error?.message || 'factoryBundles tar 校验失败').trim()
    return [detail]
  }
  return compareFactoryBundles(declared, JSON.parse(res.stdout))
}

// ── --self-test：判别力自证（2026-10-29 补；此前这条门禁零判别力面）──────────────────
//
// 这条门禁守的是「assets/snapshot.tar.xz 的 sha256 == snapshot.sha256 声明值」—— 手工替换 tar
// 的唯一机器校验。它本身支持 --root，所以自证可以造多棵临时树，把每个判据分支全打一遍：
// 匹配 / 不匹配 / 声明缺席 / 声明格式非法 / tar 缺席（SKIP）/ tar 缺席 + --require（硬失败）
// / Hard 清单缺席 / Hard 清单空壳（issue #993）。
if (process.argv.includes('--self-test')) {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { createHash: hashOf } = await import('node:crypto')
  const { tmpdir } = await import('node:os')

  const selfPath = fileURLToPath(import.meta.url)
  const runGate = (treeArgs) => {
    try {
      const out = execFileSync(process.execPath, [selfPath, ...treeArgs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { code: 0, out }
    } catch (error) {
      return { code: error.status ?? 1, out: String(error.stdout ?? '') + String(error.stderr ?? '') }
    }
  }
  /**
   * #920 / #993：清单的默认夹具必须是**可用**形态（非空 entries + 子集 profileEntries），
   * 否则「缺清单」以外的用例会被清单判据连带判红，反证结论就不可信了。
   */
  // issue #1131：默认夹具的 fingerprint 必须**是这份 tar 的哈希**，否则「一致 → PASSED」这条
  // 会被新的第三条腿判红（第一版就是这样自己把自己打红的）。
  // 陈旧清单场景由 opts.fingerprint 显式覆盖。
  const goodManifest = (fingerprint) => JSON.stringify({
    schema: 2,
    complete: true,
    fingerprint,
    entries: [{ id: 'a@1.0.0', name: '@dsh-android/a' }],
    profileEntries: [{ id: 'a@1.0.0', name: '@dsh-android/a' }],
    factoryBundles: [],
    names: ['@dsh-android/a'],
  })
  const buildTree = (tag, opts) => {
    const dir = mkdtempSync(join(tmpdir(), 'snapfp-' + tag + '-'))
    mkdirSync(join(dir, 'app', 'src', 'main', 'assets'), { recursive: true })
    const bytes = opts.bytes ?? 'snapshot-bytes'
    if (opts.tar !== false) writeFileSync(join(dir, 'app', 'src', 'main', 'assets', 'snapshot.tar.xz'), bytes)
    if (opts.sha === 'auto') {
      writeFileSync(join(dir, 'app', 'src', 'main', 'assets', 'snapshot.sha256'), hashOf('sha256').update(bytes).digest('hex') + '\n')
    } else if (typeof opts.sha === 'string') {
      writeFileSync(join(dir, 'app', 'src', 'main', 'assets', 'snapshot.sha256'), opts.sha)
    }
    // #920：Hard 插件清单也是内嵌构建产物（.gitignore 忽略）。默认给可用形态，
    // 缺席场景由 noManifest 树覆盖，#993 的空壳场景由各自专门的树覆盖。
    if (opts.manifest !== false) {
      writeFileSync(join(dir, 'app', 'src', 'main', 'assets', 'plugin-hard-manifest.json'),
        opts.manifest === undefined
          ? goodManifest(opts.fingerprint ?? hashOf('sha256').update(bytes).digest('hex'))
          : opts.manifest)
    }
    return dir
  }

  const match = buildTree('match', { sha: 'auto' })
  // issue #1131 负控夹具：tar 与 .sha256 都自洽，只有清单的 fingerprint 是**别的代**。
  // 这正是「走完整链时被自愈、直接 gradle 时被漏掉」的那种残留。
  const staleManifest = buildTree('stalemanifest', { sha: 'auto', fingerprint: 'b'.repeat(64) })
  const mismatch = buildTree('mismatch', { sha: 'f'.repeat(64) })
  const noSha = buildTree('nosha', {})
  const badSha = buildTree('badsha', { sha: 'NOT-A-SHA' })
  const noTar = buildTree('notar', { tar: false, sha: 'auto' })
  const noManifest = buildTree('nomanifest', { sha: 'auto', manifest: false })
  // issue #993：四种「文件在但不可用」的形态。
  const emptyEntries = buildTree('emptyentries', { sha: 'auto', manifest: '{"entries":[]}' })
  const zeroBytes = buildTree('zerobytes', { sha: 'auto', manifest: '' })
  const badJson = buildTree('badjson', { sha: 'auto', manifest: '{"entries":[' })
  const emptyProfile = buildTree('emptyprofile', {
    sha: 'auto',
    manifest: JSON.stringify({ schema: 2, entries: [{ id: 'a@1', name: '@dsh-android/a' }], profileEntries: [] }),
  })
  const profileOutside = buildTree('profileoutside', {
    sha: 'auto',
    manifest: JSON.stringify({
      schema: 2,
      entries: [{ id: 'a@1', name: '@dsh-android/a' }],
      profileEntries: [{ id: 'b@1', name: '@dsh-android/b' }],
    }),
  })
  const makeBundleTarTree = (tag, overridePatchSha) => {
    const dir = mkdtempSync(join(tmpdir(), 'snapfp-' + tag + '-'))
    const assetsDir = join(dir, 'app', 'src', 'main', 'assets')
    mkdirSync(assetsDir, { recursive: true })
    const tarPath = join(assetsDir, 'snapshot.tar.xz')
    const pyGen = String.raw`import hashlib,io,json,lzma,sys,tarfile
out=sys.argv[1]
patch_bytes=b'// patch\nconsole.log("ok")\n'
pkg=json.dumps({'name':'@dsh-android/sample','version':'1.0.0','dsh':{'bundle':{'patch':'patch.js'}}}).encode()
profile=json.dumps({'dsh':{'profile':{'bundles':['@dsh-android/sample']}}}).encode()
files={
  'home/.dsh/profiles/web/package.json': profile,
  'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@dsh-android/sample/package.json': pkg,
  'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@dsh-android/sample/patch.js': patch_bytes,
}
with lzma.open(out,'wb') as xz:
  with tarfile.open(fileobj=xz,mode='w:') as tf:
    for name,data in files.items():
      info=tarfile.TarInfo(name); info.size=len(data)
      tf.addfile(info,io.BytesIO(data))
d=hashlib.sha256(); d.update(b'DSHBNDL1')
rel=b'patch.js'; d.update(len(rel).to_bytes(4,'big')); d.update(rel)
d.update(len(patch_bytes).to_bytes(8,'big')); d.update(patch_bytes)
print(d.hexdigest())`
    const python = process.platform === 'win32' ? 'python' : 'python3'
    const res = execFileSync(python, ['-c', pyGen, tarPath], { encoding: 'utf8' }).trim()
    const tarSha = hashOf('sha256').update(readFileSync(tarPath)).digest('hex')
    writeFileSync(join(assetsDir, 'snapshot.sha256'), tarSha + '\n')
    writeFileSync(join(assetsDir, 'plugin-hard-manifest.json'), JSON.stringify({
      schema: 2,
      complete: true,
      fingerprint: tarSha,
      entries: [{ id: 'a@1.0.0', name: '@dsh-android/a' }],
      profileEntries: [{ id: 'a@1.0.0', name: '@dsh-android/a' }],
      factoryBundles: [{ name: '@dsh-android/sample', version: '1.0.0', patchSha256: overridePatchSha ?? res }],
      names: ['@dsh-android/a'],
    }))
    return dir
  }
  const bundleMatch = makeBundleTarTree('bundlematch', null)
  const bundleMismatch = makeBundleTarTree('bundlemismatch', 'd'.repeat(64))

  const checks = [
    // #920：清单缺席 + --require 必须硬失败并点名文件（不能只证明「加上去就绿了」）
    ['Hard 插件清单缺席 + --require → FAILED 且点名 plugin-hard-manifest.json',
      runGate(['--root', noManifest, '--require']),
      (r) => r.code === 1 && r.out.includes('plugin-hard-manifest.json')],
    // #920：CI 净检出（无 tar，连带无清单）→ 仍 SKIP 且计数可见，不得静默绿
    ['净检出（无 tar）→ SKIP 且 SKIP=1 计数可见，不因清单缺席而 red',
      runGate(['--root', noTar]),
      (r) => r.code === 0 && r.out.includes('CHECK-SNAPSHOT-FINGERPRINT SKIPPED（快照缺席；SKIP=1）')],
    ['tar 与声明一致 → PASSED 且 exit 0', runGate(['--root', match]), (r) => r.code === 0 && r.out.includes('SNAPSHOT-FINGERPRINT CHECK PASSED（SKIP=0）')],
    ['声明与 tar 不一致 → FAILED 且指出「手工替换」', runGate(['--root', mismatch]), (r) => r.code === 1 && r.out.includes('指纹与快照不一致') && r.out.includes('手工替换')],
    ['声明缺席 → FAILED（无法对账）', runGate(['--root', noSha]), (r) => r.code === 1 && r.out.includes('指纹声明缺席')],
    ['声明格式非法 → FAILED（不是 64 位小写十六进制）', runGate(['--root', badSha]), (r) => r.code === 1 && r.out.includes('指纹声明格式非法')],
    ['tar 缺席（非 --require）→ SKIP 且 exit 0、带 SKIP=1', runGate(['--root', noTar]), (r) => r.code === 0 && r.out.includes('SKIP=1')],
    ['tar 缺席 + --require → 硬失败 exit 1', runGate(['--root', noTar, '--require']), (r) => r.code === 1 && r.out.includes('快照 tar 不在场')],
    // ── issue #993：空壳清单必须判红（旧实现这四条全 PASS）─────────────────────
    ['#993 entries 为空数组 → FAILED（文件在 ≠ 可用）', runGate(['--root', emptyEntries]), (r) => r.code === 1 && r.out.includes('entries 为空数组')],
    ['#993 0 字节清单 → FAILED（不是合法 JSON）', runGate(['--root', zeroBytes]), (r) => r.code === 1 && r.out.includes('不是合法 JSON')],
    ['#993 截断 JSON → FAILED', runGate(['--root', badJson]), (r) => r.code === 1 && r.out.includes('不是合法 JSON')],
    ['#993 profileEntries 为空 → FAILED', runGate(['--root', emptyProfile]), (r) => r.code === 1 && r.out.includes('profileEntries 为空数组')],
    ['#993 profileEntry 不在 entries 里 → FAILED', runGate(['--root', profileOutside]), (r) => r.code === 1 && r.out.includes('不在 entries 里')],
    // ── issue #1131：清单 fingerprint 必须与 tar 同代（第三条腿）──────────────
    // 负控形态：tar 与 .sha256 都自洽，只有清单是别的代 —— 走完整链会被自愈，直接 gradle 则不会。
    ['#1131 清单 fingerprint 与 tar 不同代 → FAILED 且点名「不同代」', runGate(['--root', staleManifest]), (r) => r.code === 1 && r.out.includes('不同代')],
    ['#1131 清单 fingerprint 与 tar 同代 → PASSED（判据不得恒红）', runGate(['--root', match]), (r) => r.code === 0 && r.out.includes('fingerprint == tar sha256')],
    // ── issue #1947：factoryBundles[].patchSha256 必须与 tar 内 bundle 补丁匹配 ──
    ['#1947 factoryBundles patchSha256 与 tar 内包一致 → PASSED', runGate(['--root', bundleMatch]), (r) => r.code === 0 && r.out.includes('SNAPSHOT-FINGERPRINT CHECK PASSED')],
    ['#1947 factoryBundles patchSha256 漂移 → FAILED 且指出 patchSha256', runGate(['--root', bundleMismatch]), (r) => r.code === 1 && r.out.includes('patchSha256')],
  ]
  let bad = 0
  for (const [label, result, verify] of checks) {
    const ok = verify(result)
    console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (ok ? '' : '  -> exit=' + result.code + ' out=' + result.out.trim().slice(0, 200)))
    if (!ok) bad += 1
  }
  for (const dir of [match, staleManifest, mismatch, noSha, badSha, noTar, noManifest,
    emptyEntries, zeroBytes, badJson, emptyProfile, profileOutside, bundleMatch, bundleMismatch]) {
    rmSync(dir, { recursive: true, force: true })
  }
  console.log(bad === 0
    ? 'SNAPSHOT_FP_SELF_TEST_PASSED（' + checks.length + ' 项）'
    : 'SNAPSHOT_FP_SELF_TEST_FAILED（' + bad + ' 项）')
  process.exit(bad === 0 ? 0 : 1)
}

const argv = process.argv.slice(2)
if (argv.includes('--apk')) {
  const apk = argv[argv.indexOf('--apk') + 1]
  const expected = argv.includes('--sha256') ? argv[argv.indexOf('--sha256') + 1] : ''
  if (!apk || apk.startsWith('--') || (argv.includes('--sha256') && !/^[0-9a-f]{64}$/.test(expected))) {
    console.error('usage: check-snapshot-fingerprint.mjs --apk <file> [--sha256 <hash>]')
    process.exit(2)
  }
  // zipfile 在读取时校验 CRC。快照按块读取，内存开销与 APK 体积无关。
  const probe = FACTORY_BUNDLE_EXTRACT_PY + '\n' + String.raw`import zipfile
names = ('assets/snapshot.tar.xz', 'assets/snapshot.sha256', 'assets/plugin-hard-manifest.json')
with zipfile.ZipFile(sys.argv[1]) as apk:
    entries = apk.namelist()
    for name in names:
        if entries.count(name) != 1:
            raise ValueError('expected exactly one APK entry: ' + name)
    if apk.getinfo(names[0]).compress_type != zipfile.ZIP_STORED:
        raise ValueError('snapshot entry must be stored for Android AssetManager.openFd')
    digest = hashlib.sha256()
    with apk.open(names[0]) as snapshot:
        for chunk in iter(lambda: snapshot.read(1024 * 1024), b''):
            digest.update(chunk)
    hard_text = apk.read(names[2]).decode('utf-8')
    actual_bundles = None
    try:
        if json.loads(hard_text).get('factoryBundles'):
            with apk.open(names[0]) as snapshot_raw:
                with lzma.open(snapshot_raw, 'rb') as xz_stream:
                    actual_bundles = extract_bundles(xz_stream)
    except Exception:
        actual_bundles = None
    print(json.dumps([digest.hexdigest(), apk.read(names[1]).decode('ascii').strip(), hard_text, actual_bundles]))`
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const result = spawnSync(python, ['-c', probe, resolve(apk)], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  if (result.status !== 0) {
    const detail = result.error?.message ?? result.stderr.trim().split(/\r?\n/).at(-1)
    console.error('SNAPSHOT-FINGERPRINT APK FAILED: ' + (detail || 'ZIP 校验未完成'))
    process.exit(1)
  }
  const [actual, declared, hardText, actualBundles] = JSON.parse(result.stdout)
  const hard = hardManifestProblem(hardText)
  const hardObj = hard.problems.length === 0 ? JSON.parse(hardText) : null
  const manifest = hardObj ? fingerprintProblem(hardObj.fingerprint, actual) : null
  const bundleProblems = hardObj && Array.isArray(hardObj.factoryBundles) && hardObj.factoryBundles.length > 0
    ? (actualBundles ? compareFactoryBundles(hardObj.factoryBundles, actualBundles) : ['APK 内的 snapshot.tar.xz factoryBundles 提取失败'])
    : []
  if (actual !== declared || (expected && actual !== expected) || hard.problems.length || manifest || bundleProblems.length) {
    console.error('SNAPSHOT-FINGERPRINT APK FAILED: ' + [
      'actual=' + actual + ' declared=' + declared + (expected ? ' expected=' + expected : ''),
      ...hard.problems, ...(manifest ? [manifest] : []), ...bundleProblems,
    ].join('\n'))
    process.exit(1)
  }
  console.log('SNAPSHOT-FINGERPRINT APK PASSED（sha256=' + actual + '，SKIP=0）')
  process.exit(0)
}
const rootIdx = argv.indexOf('--root')
const OVERRIDE = rootIdx >= 0 ? argv[rootIdx + 1] : process.env.DSH_APK_ROOT
const REQUIRE = argv.includes('--require') || process.env.DSH_REQUIRE_SNAPSHOT_FINGERPRINT === '1'

const fail = (msg) => {
  console.error('SNAPSHOT-FINGERPRINT CHECK FAILED：' + msg)
  process.exit(1)
}
const skip = (msg) => {
  console.log('SKIP(#1)  ' + msg)
  console.log('CHECK-SNAPSHOT-FINGERPRINT SKIPPED（快照缺席；SKIP=1）')
  process.exit(0)
}

const hasAssets = (dir) => existsSync(join(dir, 'app', 'src', 'main', 'assets'))
const CANDIDATES = OVERRIDE
  ? [resolve(OVERRIDE)]
  : [ROOT, join(ROOT, 'dsh-mobile-apk'), resolve(join(ROOT, '..'))]
const APK_ROOT = CANDIDATES.find(hasAssets)
if (!APK_ROOT) {
  fail('找不到含 app/src/main/assets 的树（协调仓布局应为 <根>/dsh-mobile-apk，apk 仓自包含布局应为 <根> 本身）\n'
    + '  候选：' + CANDIDATES.join('、'))
}
const ASSETS = join(APK_ROOT, 'app', 'src', 'main', 'assets')
const TAR = join(ASSETS, 'snapshot.tar.xz')
const SHA_FILE = join(ASSETS, 'snapshot.sha256')
const rel = (p) => relative(ROOT, p).replace(/\\/g, '/')

console.log('APK 树: ' + (relative(ROOT, APK_ROOT) || APK_ROOT))
if (!existsSync(TAR)) {
  // issue #1131：SKIP 必须**留痕**且可 grep。静默跳过会让以后分不清「没资产」与「判据失效」
  // ——后者正是这条门禁最该避免的失效形态。
  const msg = 'SKIP assets-absent 快照 tar 不在场（' + rel(TAR) + '）——净检出/CI 下 tar 被 .gitignore 忽略；' +
    '此时无从被判，属明确跳过而非通过'
  if (REQUIRE) fail(msg + '\n  构建链要求在场：先跑 scripts/build-snapshot-013.mjs <abi>（或注入链），再跑本门禁')
  skip(msg)
}
if (!existsSync(SHA_FILE)) {
  fail('指纹声明缺席（' + rel(SHA_FILE) + '）——tar 在场却没有声明值，无法对账；'
    + '构建链会在拷贝 tar 后写入该文件（build-apk-013.ps1 / build-apk.mjs）')
}
const declared = readFileSync(SHA_FILE, 'utf8').trim().toLowerCase()
if (!/^[0-9a-f]{64}$/.test(declared)) {
  fail('指纹声明格式非法（' + rel(SHA_FILE) + '）：期望 64 位小写十六进制，实际 ' + JSON.stringify(declared.slice(0, 80)))
}
const actual = await new Promise((ok, bad) => {
  const h = createHash('sha256')
  createReadStream(TAR).on('data', (c) => h.update(c)).on('error', bad).on('end', () => ok(h.digest('hex')))
})
if (actual !== declared) {
  fail('指纹与快照不一致（手工替换 tar 的典型形态）\n'
    + '  ' + rel(TAR) + ' 实际 = ' + actual + '（' + statSync(TAR).size + ' B）\n'
    + '  ' + rel(SHA_FILE) + ' 声明 = ' + declared + '\n'
    + '  修复：重跑构建链（拷贝 tar 后自动重写声明值），勿手工编辑声明值')
}
console.log('PASS  ' + rel(TAR) + ' == ' + rel(SHA_FILE) + '（sha256=' + actual + '）')
// #920：同一族另一份内嵌资产。tar 在场即要求清单也在场 —— 缺失时运行期 EngineManager
// 会以 hard-bundle-selection-unverified 拒绝启动引擎，而用户只看到抽象文案（#908/#920）。
// #993：「在场」不够，还要**可用** —— 空 entries / 0 字节 / 结构缺失都在这里判红。
const HARD = join(ASSETS, 'plugin-hard-manifest.json')
if (!existsSync(HARD)) {
  fail('Hard 插件清单缺席（' + rel(HARD) + '）——tar 在场却没有该构建产物；运行期会以 hard-bundle-selection-unverified 拒绝启动引擎（#908/#920）；构建链会在拷贝 tar 后一并产出该文件（build-apk-013.ps1 / build-apk.mjs）')
}
const hardText = readFileSync(HARD, 'utf8')
const hard = hardManifestProblem(hardText)
if (hard.problems.length > 0) {
  fail('Hard 插件清单不可用（' + rel(HARD) + '，' + statSync(HARD).size + ' B）——'
    + '「文件存在」不等于「可用」，运行期会以 hard-bundle-selection-unverified 拒绝启动引擎（#908/#920/#993）：\n'
    + hard.problems.map((p) => '  - ' + p).join('\n'))
}
console.log('PASS  ' + rel(HARD) + ' 可用（Hard 插件清单，' + statSync(HARD).size + ' B；entries='
  + hard.counts.entries + ' profileEntries=' + hard.counts.profileEntries + '）')
// issue #1131：第三条腿。清单的 fingerprint 必须与同一份 tar 的哈希相等。
// 少了这条，陈旧清单能过上面的结构判据，运行期才以 hard-bundle-selection-unverified 拒启引擎
// ——失败形态是「界面正常、引擎不干活」，最容易被当成别的问题。
let manifestFingerprint
try { manifestFingerprint = JSON.parse(hardText).fingerprint } catch { manifestFingerprint = undefined }
const staleFingerprint = fingerprintProblem(manifestFingerprint, actual)
if (staleFingerprint !== null) {
  fail(staleFingerprint + '\n'
    + '  ' + rel(HARD) + ' 是**陈旧残留**（这三份都被 .gitignore，git status 看不见，没有 review 会审到）。\n'
    + '  修复：重跑 scripts/build-apk-013.ps1（拷贝 tar 后会一并重生成该清单）；\n'
    + '        或删掉 assets 下三份陈旧产物（snapshot.tar.xz / snapshot.sha256 / plugin-hard-manifest.json）后重跑构建链。')
}
console.log('PASS  ' + rel(HARD) + ' fingerprint == tar sha256（' + String(actual).slice(0, 12) + '…）')
const hardObj = JSON.parse(hardText)
const bundleProblems = verifyFactoryBundlesInTar(TAR, hardObj)
if (bundleProblems.length > 0) {
  fail('factoryBundles 与 tar 内置包不一致（identity drift，#1947）：\n' + bundleProblems.map((p) => '  - ' + p).join('\n'))
}
if (Array.isArray(hardObj.factoryBundles) && hardObj.factoryBundles.length > 0) {
  console.log('PASS  ' + rel(HARD) + ' factoryBundles == tar（' + hardObj.factoryBundles.length + ' 项）')
}
console.log('SNAPSHOT-FINGERPRINT CHECK PASSED（SKIP=0）')
