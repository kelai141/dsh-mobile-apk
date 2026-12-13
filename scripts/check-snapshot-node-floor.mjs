#!/usr/bin/env node
// check-snapshot-node-floor.mjs — 快照 node 版本下限门禁（0.2.2-rc.1 适配引入）。
//
// ── 为什么这条门存在 ────────────────────────────────────────────────────────
// @deepseek-ai/dsh@0.2.2-rc.1 是**首个在 package.json 声明 engines.node 的引擎版本**
// （0.2.1-rc.3 无该字段），声明值 ">=24.9.0"。而本仓快照里的 node 来自 Termux 签名仓库的
// nodejs-lts，**没有在仓内钉版本号**——引擎要 24.9，快照里实际是 24.18.0 这件事，
// 在此之前只存在于人读的文档里。于是下一次 Termux 侧回退到 24.8 以下（或有人把
// enginesNode 悄悄改小），整套适配在上设备前都不会红：单元测试跑在宿主 node 上，
// 快照构建成功也不代表快照内 node 达标。
//
// 这条门把两个数字绑起来：**contract.upstream.enginesNode（声明下限） vs 快照实测版本**。
// 快照实测值不是「读当前运行进程的 node」——那是宿主版本，与快照无关；它来自
// scripts/snapshot-config/snapshot-runtime.json 的取证记录（从 base/base-usr-*.tar.xz 里
// 取 usr/bin/node 读内嵌版本串与 node_module_version 得出的），并同时校验那两个基座归档
// 的存在与字节数（默认档）/ sha256（--full），防止「换了基座但没人更新取证」。
//
// ── 判据 ───────────────────────────────────────────────────────────────────
//   1. Accept >=X.Y.Z and ^X.Y.Z || >=A.B.C (positive caret major only).
//      Reject unsupported syntax in the entire declaration before testing either branch.
//   2. Match the recorded release against the allowed versions, including the gap between majors.
//   3. 每个基座归档必须存在且字节数与记录一致；--full 追加 sha256 流式校验。
//   4. 任一字段缺失/类型不对 => exit 2（布局不可解析），不静默放过。
//
// ── 修法 ───────────────────────────────────────────────────────────────────
//   · 快照真的升级了 node：重取两个 ABI 的基座，更新 snapshot-runtime.json 的
//     nodeVersion / nodeModuleVersion / sha256 / bytes，并在 docs/adapt/ 记录取证命令。
//   · 引擎声明变了：先改 contract.upstream.enginesNode（它同时被 build-apk-source.yml 与
//     release.yml 拿去和上游 package.json 逐字比对），再确认快照仍然达标。
//   **不要**为了过门把 nodeVersion 写成没实测过的值：这道门判的就是「这个数字是不是真的」。
//
// 用法：node scripts/check-snapshot-node-floor.mjs            # 版本下限 + 字节数（便宜）
//       node scripts/check-snapshot-node-floor.mjs --full     # 追加 sha256（发布链用）
//       node scripts/check-snapshot-node-floor.mjs --self-test
// 退出码：0 通过；1 判定失败；2 布局/形态不可解析
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const argv = process.argv.slice(2)

export const CONTRACT_REL = 'scripts/contract.json'
export const EVIDENCE_REL = 'scripts/snapshot-config/snapshot-runtime.json'

/** Parse one inclusive lower bound without accepting a partial version. */
export function parseFloor(range) {
  if (typeof range !== 'string') return null
  const match = /^>=\s*([\d.]+)$/.exec(range.trim())
  return match ? parseVersion(match[1]) : null
}

/** Measured releases may carry Node's leading v, but no prerelease suffix. */
export function parseVersion(v) {
  if (typeof v !== 'string') return null
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(v.trim())
  if (!match) return null
  const [major, minor, patch] = match.slice(1).map(Number)
  if (![major, minor, patch].every(Number.isSafeInteger)) return null
  return { major, minor, patch }
}

// The snapshot gate runs before dependency installation. Handle only the two
// upstream forms, failing closed on any additional comparator or alternative.
function parseEngineRange(range) {
  if (typeof range !== 'string') return null
  const parts = range.split('||')
  const floor = parseFloor(parts.at(-1))
  if (!floor) return null
  if (parts.length === 1) return { floor, caret: null }
  if (parts.length !== 2) return null
  const match = /^\^([\d.]+)$/.exec(parts[0].trim())
  const caret = match && parseVersion(match[1])
  if (!caret || caret.major === 0) return null
  return { floor, caret }
}

function satisfiesEngineRange(actual, { floor, caret }) {
  if (gte(actual, floor)) return true
  return caret !== null && actual.major === caret.major && gte(actual, caret)
}

/** 数值比较：a >= b。 */
export function gte(a, b) {
  if (a.major !== b.major) return a.major > b.major
  if (a.minor !== b.minor) return a.minor > b.minor
  return a.patch >= b.patch
}

export function fmt(v) {
  return v ? v.major + '.' + v.minor + '.' + v.patch : '(unparseable)'
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/**
 * 纯判定：吃「已读入的数据」，不碰磁盘（自检与真检共用）。
 *
 * @param {{enginesNode: string, evidence: object, statOf: (rel: string) => {exists: boolean, bytes: number}, hashOf?: (rel: string) => string, full: boolean}} input
 * @returns {{problems: string[], failures: string[], infos: string[]}}
 */
export function evaluate(input) {
  const problems = []
  const failures = []
  const infos = []
  // skips：本轮没有可判输入（如基座归档是 Git LFS 指针）。按本仓 SKIP 纪律：
  // 计数、可见、结尾打印 SKIP=<n>，且 --require 档不接受（见下方 LFS 分支）。
  const skips = []

  const range = parseEngineRange(input.enginesNode)
  if (!range) {
    problems.push('contract.upstream.enginesNode 声明不受支持：' + JSON.stringify(input.enginesNode))
    return { problems, failures, infos, skips }
  }
  infos.push('声明范围 enginesNode=' + input.enginesNode)

  const ev = input.evidence || {}
  const actual = parseVersion(ev.nodeVersion)
  if (!actual) {
    problems.push('snapshot-runtime.json 的 nodeVersion 缺失或不可解析：' + JSON.stringify(ev.nodeVersion))
  } else if (!satisfiesEngineRange(actual, range)) {
    failures.push('快照 node ' + fmt(actual) + ' 不在引擎声明范围 ' + input.enginesNode + ' 内')
  } else {
    infos.push('快照 node ' + fmt(actual) + ' 满足引擎声明范围 ' + input.enginesNode)
  }

  if (ev.nodeModuleVersion !== undefined && !Number.isInteger(ev.nodeModuleVersion)) {
    problems.push('nodeModuleVersion 必须是整数：' + JSON.stringify(ev.nodeModuleVersion))
  }

  const tars = ev.baseTarballs
  if (!tars || typeof tars !== 'object' || Object.keys(tars).length === 0) {
    problems.push('snapshot-runtime.json 缺 baseTarballs')
  } else {
    for (const [abi, rec] of Object.entries(tars)) {
      if (!rec || typeof rec.file !== 'string' || !rec.file) { problems.push(abi + ': 缺 file'); continue }
      if (!Number.isInteger(rec.bytes) || rec.bytes <= 0) { problems.push(abi + ': bytes 必须是正整数'); continue }
      const st = input.statOf(rec.file)
      if (!st.exists) { problems.push(abi + ': 基座归档不存在 ' + rec.file); continue }
      // Git LFS 指针不是基座归档：裸 clone / CI 没拉 LFS 时，base/*.tar.xz 只有一百多字节的
      // 文本指针。这既不是「字节数与记录不一致」（判据不成立，exit 1），也不是「布局不可解析」
      // （exit 2）——它是**本轮没有可判的输入**。三种情形修法完全不同：
      //   字节漂移 -> 重新取证；布局坏 -> 修 snapshot-runtime.json；LFS 指针 -> 把归档拉下来。
      // 混成任何一种都会让 CI 永远红且指错方向。按本仓 SKIP 纪律处理：计数、可见、可被 --require 拦。
      if (st.bytes > 0 && st.bytes < 1024) {
        const head = input.peekOf ? input.peekOf(rec.file, 200) : ''
        if (/^version https:\/\/git-lfs\.github\.com\/spec\/v1/m.test(head)) {
          const why = abi + ': ' + rec.file + ' 是 Git LFS 指针（' + st.bytes + ' B），不是基座归档'
            + '——先 `git lfs pull --include=base/` 或改走带 LFS 的检出；本门本轮未做任何版本判定'
          // --require 档（发布链）不接受 SKIP：要么归档在场并逐字节核过，要么不发版。
          if (input.require) failures.push(why + '（--require 档不得 SKIP）')
          else skips.push(why)
          continue
        }
      }
      if (st.bytes !== rec.bytes) {
        failures.push(abi + ': ' + rec.file + ' 字节数 ' + st.bytes + ' 与记录 ' + rec.bytes + ' 不一致（换了基座却没更新取证？）')
        continue
      }
      if (input.full) {
        if (typeof rec.sha256 !== 'string' || rec.sha256.length !== 64) { problems.push(abi + ': --full 需要记录 sha256'); continue }
        const got = input.hashOf(rec.file)
        if (got !== rec.sha256) failures.push(abi + ': ' + rec.file + ' sha256 ' + got + ' 与记录 ' + rec.sha256 + ' 不一致')
        else infos.push(abi + ': sha256 与记录一致')
      } else {
        infos.push(abi + ': 字节数一致（默认档不校验 sha256，发布链用 --full）')
      }
    }
  }
  return { problems, failures, infos, skips }
}

export function exitCodeOf(result) {
  return result.problems.length > 0 ? 2 : result.failures.length > 0 ? 1 : 0
}

function report(root, full) {
  const contractPath = join(root, CONTRACT_REL)
  const evidencePath = join(root, EVIDENCE_REL)
  if (!existsSync(contractPath) || !existsSync(evidencePath)) {
    console.error('CHECK-SNAPSHOT-NODE-FLOOR FAILED（布局不可解析）：缺 ' + (existsSync(contractPath) ? evidencePath : contractPath))
    return 2
  }
  const contract = JSON.parse(readFileSync(contractPath, 'utf8'))
  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'))
  const result = evaluate({
    enginesNode: contract?.upstream?.enginesNode,
    evidence,
    full,
    // --require（发布链）不接受 SKIP：基座归档必须是真归档并逐字节核过。
    require: process.argv.includes('--require'),
    statOf: (rel) => {
      const p = join(root, rel)
      return existsSync(p) ? { exists: true, bytes: statSync(p).size } : { exists: false, bytes: 0 }
    },
    hashOf: (rel) => sha256File(join(root, rel)),
    // 只读前 n 字节：够判 LFS 指针头，不必把可能的几十 MB 归档整个读进来。
    peekOf: (rel, n) => {
      const p = join(root, rel)
      if (!existsSync(p)) return ''
      const fd = openSync(p, 'r')
      try { const buf = Buffer.alloc(n); const read = readSync(fd, buf, 0, n, 0); return buf.subarray(0, read).toString('utf8') }
      finally { closeSync(fd) }
    },
  })
  for (const i of result.infos) console.log('INFO  ' + i)
  for (const s of result.skips) console.log('SKIP(#' + result.skips.length + ')  ' + s)
  for (const f of result.failures) console.error('FAIL  ' + f)
  for (const p of result.problems) console.error('PROBLEM ' + p)
  if (result.skips.length > 0) console.log('SKIP=' + result.skips.length)
  const code = exitCodeOf(result)
  if (code === 2) {
    console.error('CHECK-SNAPSHOT-NODE-FLOOR FAILED（布局/形态不可解析）')
    console.error('  支持 ">=X.Y.Z" 或 "^X.Y.Z || >=A.B.C"（^ 后的主版本必须大于 0），取证记录需包含 nodeVersion/baseTarballs(file,bytes[,sha256])。')
  } else if (code === 1) {
    console.error('CHECK-SNAPSHOT-NODE-FLOOR FAILED（快照 node 或基座归档不符合要求）')
    console.error('  修法：从 base/base-usr-*.tar.xz 取 usr/bin/node 复测版本，按实测更新 snapshot-runtime.json 并在 docs/adapt/ 记录命令；')
    console.error('  不要为了过门写没实测过的数字——这道门判的就是这个数字是不是真的。')
  } else if (result.skips.length > 0) {
    // 有 SKIP 且无失败：判据本轮未执行，不能报 PASSED（那是假绿）。
    console.log('CHECK-SNAPSHOT-NODE-FLOOR PASSED（SKIP=' + result.skips.length
      + '：基座归档未拉到，版本下限本轮未判定；发布链 --require 档不接受此状态）')
  } else {
    console.log('CHECK-SNAPSHOT-NODE-FLOOR PASSED（快照 node 满足引擎声明范围' + (full ? '，含 sha256' : '') + '）')
  }
  return code
}

function selfTest() {
  const base = mkdtempSync(join(tmpdir(), 'node-floor-'))
  const fails = []
  let count = 0
  const t = (label, ok) => { count += 1; if (!ok) fails.push(label); else console.log('PASS  [self-test] ' + label) }
  const ev = (v, extra) => ({
    nodeVersion: v, nodeModuleVersion: 137,
    baseTarballs: { x86_64: { file: 'a.tar.xz', bytes: 3 }, arm64: { file: 'b.tar.xz', bytes: 3 } },
    ...(extra || {}),
  })
  const fixed = { 'a.tar.xz': { exists: true, bytes: 3 }, 'b.tar.xz': { exists: true, bytes: 3 } }
  const run = (enginesNode, evidence, opts) => evaluate({
    enginesNode, evidence, full: !!(opts && opts.full), require: !!(opts && opts.require),
    statOf: (rel) => (opts && opts.statOf ? opts.statOf(rel) : fixed[rel] || { exists: false, bytes: 0 }),
    hashOf: () => 'f'.repeat(64),
    peekOf: (opts && opts.peekOf) ? opts.peekOf : () => '',
  })
  try {
    t('正控：24.18.0 >= 24.9.0 -> exit 0', exitCodeOf(run('>=24.9.0', ev('24.18.0'))) === 0)
    t('负控：24.8.0 < 24.9.0 -> exit 1', exitCodeOf(run('>=24.9.0', ev('24.8.0'))) === 1)
    t('负控：篡改版本串（24.18.0 -> 24.4.0）必须转红', exitCodeOf(run('>=24.9.0', ev('24.4.0'))) === 1)
    t('负控：主版本跨线（23.9.0 < 24.9.0）判红', exitCodeOf(run('>=24.9.0', ev('23.9.0'))) === 1)
    t('负控：下限被调高（>=25.0.0）后原版本判红', exitCodeOf(run('>=25.0.0', ev('24.18.0'))) === 1)
    t('正控：版本带 v 前缀可解析', exitCodeOf(run('>=24.9.0', ev('v24.18.0'))) === 0)
    const range = '^24.22.3 || >=26.13.1'
    for (const [version, expected] of [
      ['24.18.0', 1], ['24.22.2', 1], ['24.22.3', 0], ['v24.23.0', 0],
      ['25.0.0', 1], ['25.99.99', 1], ['26.13.0', 1], ['26.13.1', 0], ['27.0.0', 0],
    ]) {
      t(`${version} against ${range} -> exit ${expected}`, exitCodeOf(run(range, ev(version))) === expected)
    }
    t('previous two-line declaration is evaluated numerically',
      exitCodeOf(run('^22.19.0 || >=24.0.0', ev('24.18.0'))) === 0)
    t('a valid first alternative must not hide an invalid second alternative',
      exitCodeOf(run('^24.22.3 || >=26', ev('24.22.3'))) === 2)
    for (const invalid of ['>=22.19 || >=24', '^24.22.3 ||', '>=24.9.0 || *', '^0.1.2 || >=26.13.1',
      '^24.22.3 || >=26.13.1 || *', '>=024.9.0', '>=9007199254740992.0.0', ['>=24.9.0']]) {
      t(`unsupported declaration ${JSON.stringify(invalid)} -> exit 2`,
        exitCodeOf(run(invalid, ev('24.22.3'))) === 2)
    }
    for (const invalid of ['24.22.3-rc.1', '24.022.3', '26.13.9007199254740992', ['24.22.3']]) {
      t(`invalid evidence ${JSON.stringify(invalid)} -> exit 2`,
        exitCodeOf(run(range, ev(invalid))) === 2)
    }
    t('形态：nodeVersion 缺失 -> exit 2', exitCodeOf(run('>=24.9.0', ev(undefined))) === 2)
    t('布局：baseTarballs 缺失 -> exit 2', exitCodeOf(run('>=24.9.0', { nodeVersion: '24.18.0' })) === 2)
    t('布局：基座归档缺失 -> exit 2', exitCodeOf(run('>=24.9.0', ev('24.18.0'), { statOf: () => ({ exists: false, bytes: 0 }) })) === 2)
    t('负控：基座字节数变化 -> exit 1', exitCodeOf(run('>=24.9.0', ev('24.18.0'), { statOf: () => ({ exists: true, bytes: 999 }) })) === 1)
    // LFS 指针 = 本轮没有可判输入（裸 clone / 未拉 LFS 时 base/*.tar.xz 只有指针）。
    // 三种情形修法完全不同，不能混：字节漂移 -> 重新取证；布局坏 -> 修 snapshot-runtime.json；
    // LFS 指针 -> 把归档拉下来。按 SKIP 纪律处理（计数、可见、exit 0），
    // 但 --require 档（发布链）必须判红：要么归档在场并核过，要么不发版。
    t('形态：基座是 Git LFS 指针 -> 记 SKIP 且 exit 0（本轮未判定，不冒充字节漂移）',
      exitCodeOf(run('>=24.9.0', ev('24.18.0'), {
        statOf: () => ({ exists: true, bytes: 133 }),
        peekOf: () => 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 80933336\n',
      })) === 0)
    t('负控：--require 档遇到 LFS 指针 -> exit 1（发布链不得 SKIP）',
      exitCodeOf(run('>=24.9.0', ev('24.18.0'), {
        require: true,
        statOf: () => ({ exists: true, bytes: 133 }),
        peekOf: () => 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 80933336\n',
      })) === 1)
    t('正控：LFS 指针只计 SKIP、不进 failures（否则会被当判据不成立）',
      (() => { const r = run('>=24.9.0', ev('24.18.0'), {
        statOf: () => ({ exists: true, bytes: 133 }),
        peekOf: () => 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 80933336\n',
      }); return r.skips.length === 2 && r.failures.length === 0 && r.problems.length === 0 })())
    t('正控：小文件但不是 LFS 指针 -> 仍按字节漂移判 exit 1',
      exitCodeOf(run('>=24.9.0', ev('24.18.0'), {
        statOf: () => ({ exists: true, bytes: 133 }),
        peekOf: () => 'not an lfs pointer, just a small file',
      })) === 1)
    t('--full：sha256 不一致 -> exit 1', exitCodeOf(run('>=24.9.0', ev('24.18.0', { baseTarballs: { x86_64: { file: 'a.tar.xz', bytes: 3, sha256: 'e'.repeat(64) } } }), { full: true })) === 1)
    t('--full：sha256 一致 -> exit 0', exitCodeOf(run('>=24.9.0', ev('24.18.0', { baseTarballs: { x86_64: { file: 'a.tar.xz', bytes: 3, sha256: 'f'.repeat(64) } } }), { full: true })) === 0)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
  if (fails.length > 0) {
    console.error('CHECK-SNAPSHOT-NODE-FLOOR SELF-TEST FAILED（' + fails.length + ' / ' + count + ' 项）：' + fails.join('；'))
    return 1
  }
  console.log('CHECK-SNAPSHOT-NODE-FLOOR SELF-TEST PASSED（' + count + ' 项判别力断言：正控放行 / 低于下限 / 篡改版本串 / 跨主版本 / 下限抬高 / v 前缀 / 区间不可解析 / 缺字段 / 归档缺失 / 字节漂移 / LFS 指针转 SKIP 且 --require 档仍红 / sha256 一致与不一致）')
  return 0
}

if (argv.includes('--self-test')) process.exit(selfTest())
process.exit(report(ROOT, argv.includes('--full')))
