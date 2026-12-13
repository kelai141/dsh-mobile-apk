// fs-local-digest-guard-b.test.mjs — 缺陷 B 补丁回归：锚点命中 + 站点接线 + 摘要 CAS 行为正确。
//
// 背景（0.14.2 用户报障）：模型读文件后，只要第三方对**共享存储**里的同一文件做一次
// touch/chmod/同字节改名（用户工作区在 /storage/emulated/0，任何别的 App 都能合法碰它），
// 版本 token（dev:ino:size:mtimeNs:ctimeNs）就变，而内容一个字节没改 ⇒ edit 恒判
// FS_STALE_VERSION ⇒ 模型陷入「读→编辑失败→读」死循环。
// 修法：版本不一致时**先比内容摘要**——相同则放行，不同则照旧抛（CAS 不变），无记录亦抛。
//
// 本测试做两件事：
//  ① 用同版本只读 fixture 跑 apply-patches，断言锚点命中、站点接线、标记在场、幂等；
//  ② 把补丁**实际写进产物的**判据代码抽出来跑行为断言——三条正证（元数据噪声必须放行）
//     与三条反证（真实改动/同尺寸改一字节/无摘要记录必须仍判 stale）。
// 第 ② 步是必需的：只断言「标记在场」证明不了放行/拒绝的分界是否正确，而这正是本补丁的全部意义。
//
// 用法：node scripts/patches/tests/fs-local-digest-guard-b.test.mjs
import { createReadStream, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { hasDelegatedDigestGuard, patchDelegatedDigestGuard, usesDelegatedTextOperations } from '../data/fs-local-digest-guard-B.mjs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { versionedFixture } from './lib/fixture.mjs'

/** Node on Android is entered through the dynamic linker, so process.execPath reports the linker;
 *  argv0 carries the real binary there and is the bare name on desktop POSIX. */
const NODE = process.argv0 && isAbsolute(process.argv0) ? process.argv0 : process.execPath
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..')
const TARGET = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-fs-local/lib/index.js'
const FIXTURE = versionedFixture('dsh-fs-local', 'lib', 'index.js')

const failures = []
/** Assert one condition, recording the failure instead of throwing so every check reports. */
function check(label, ok, detail) {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (ok || detail === undefined ? '' : ' -> ' + detail))
  if (!ok) failures.push(label)
}

/** Extract one function's source verbatim by brace matching. The parameter list is consumed first:
 *  a default value such as `internals = {}` carries braces a naive scan would read as the body. */
function extractFunction(source, signature) {
  const start = source.indexOf(signature)
  if (start < 0) throw new Error('function not found: ' + signature)
  let parens = 0
  let bodyStart = -1
  for (let i = source.indexOf('(', start); i < source.length; i += 1) {
    if (source[i] === '(') parens += 1
    else if (source[i] === ')') {
      parens -= 1
      if (parens === 0) { bodyStart = source.indexOf('{', i); break }
    }
  }
  if (bodyStart < 0) throw new Error('body not found for ' + signature)
  let depth = 0
  for (let i = bodyStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error('unbalanced braces for ' + signature)
}

async function testDelegatedGuard(asset, root) {
  const fixture = [
    'import { randomUUID } from "node:crypto";',
    'import { createReadStream } from "node:fs";',
    'import * as fs from "node:fs/promises";',
    'import { fileOperation, fileOperationError, fileOperations } from "@deepseek-ai/dsh-util-file-operations";',
    'this.files = fileOperations((request, signal) => localFileOperation(request, signal, this.internals), {',
    '});',
  ].join('\n')
  assert.throws(() => patchDelegatedDigestGuard(fixture.replace('this.internals', 'options')), /anchor mismatch/)
  assert.throws(() => patchDelegatedDigestGuard(fixture + fixture), /unexpected/)
  const candidate = usesDelegatedTextOperations(asset) ? asset : patchDelegatedDigestGuard(fixture)
  assert.ok(hasDelegatedDigestGuard(candidate))
  assert.equal(patchDelegatedDigestGuard(candidate), candidate)
  for (const part of ['dshMobileGuardTextVersions(localFileOperation', 'expected !== entry.version', 'bytes?.hash !== entry.hash']) {
    const damaged = candidate.replace(part, '')
    assert.equal(hasDelegatedDigestGuard(damaged), false)
    assert.throws(() => patchDelegatedDigestGuard(damaged), /partially patched/)
  }

  // Exercise the emitted closure with opaque versions. The runner verifies the
  // version it receives, including a change after the digest comparison.
  const emitted = extractFunction(candidate, 'function dshMobileGuardTextVersions(')
  const guard = new Function('fs', 'createHash', 'createReadStream', emitted + '\nreturn dshMobileGuardTextVersions')(fs, createHash, createReadStream)
  const path = join(root, 'document')
  const staged = join(root, 'edit')
  let version = 0
  let beforeMutation
  let inspectCalls = 0
  const current = () => 'revision-' + version
  const metadata = async () => ({ type: 'file', size: (await fs.stat(path)).size, version: current() })
  const hooks = { inspectTemp: () => { inspectCalls++ } }
  const run = async (request, signal, internals) => {
    if (request.op === 'stat') return metadata()
    if (request.op === 'read') return new TextDecoder().decode(await fs.readFile(path))
    if (request.op === 'readRegular') return { status: 'file', info: await metadata(), real: path, content: await fs.readFile(path, 'utf8') }
    if (beforeMutation) await beforeMutation()
    const expected = request.op === 'write' ? request.expected?.version : request.expected
    if (expected !== current()) throw Object.assign(new Error('stale'), { code: 'FS_STALE_VERSION' })
    if (request.op === 'edit') {
      await fs.writeFile(staged, 'updated\r\n')
      await internals.inspectTemp({ tempPath: staged })
      await fs.rename(staged, path)
    } else {
      assert.equal(request.op, 'write')
      await fs.writeFile(path, request.content)
    }
    version++
    return { version: current() }
  }
  const fresh = () => guard(run, () => hooks)
  const invoke = fresh()
  const write = (version, content = 'new') => ({ op: 'write', path, content, expected: { kind: 'replaceIfVersion', version } })
  const stale = (op) => assert.rejects(op, { code: 'FS_STALE_VERSION' })
  await fs.writeFile(path, '\uFEFFfirst\r\n')
  await invoke({ op: 'read', path })
  const initial = current()
  version++
  await stale(fresh()(write(initial)))
  const edit = await invoke({ op: 'edit', path, expected: initial })
  assert.equal(inspectCalls, 1)
  assert.equal(await fs.readFile(path, 'utf8'), 'updated\r\n')
  version++
  const written = await invoke(write(edit.version))
  version++
  await stale(invoke(write(written.version, Buffer.from('binary'))))
  await stale(invoke({ op: 'delete', path, expected: written.version }))
  const latest = await invoke(write(written.version, 'end'))
  check('text mutations retain raw newline and BOM evidence across metadata changes', await fs.readFile(path, 'utf8') === 'end')

  await fs.writeFile(path, 'END')
  version++
  await stale(invoke(write(latest.version)))
  const observed = await invoke({ op: 'readRegular', path })
  version++
  await stale(invoke(write(latest.version)))
  check('a newer reader cannot authorize an older write', await fs.readFile(path, 'utf8') === 'END')

  beforeMutation = async () => {
    beforeMutation = undefined
    await fs.writeFile(path, 'won')
    version++
  }
  await stale(invoke(write(observed.info.version)))
  check('the runner checks the refreshed token before mutation', await fs.readFile(path, 'utf8') === 'won')

  await invoke({ op: 'read', path })
  const evicted = current()
  for (let i = 0; i < 256; i++) await invoke({ op: 'read', path: 'other-' + i })
  version++
  await stale(invoke(write(evicted)))
  check('evicted observations cannot authorize stale requests', await fs.readFile(path, 'utf8') === 'won')
}

const scratch = mkdtempSync(join(tmpdir(), 'fx2-b-test-'))
let patched
try {
  const target = join(scratch, TARGET)
  mkdirSync(dirname(target), { recursive: true })
  // fixture 索引 LF 而工作树在 core.autocrlf=true 下是 CRLF——按 LF 归一后写夹具，
  // 否则多行锚点（带 \n）恒失配 → 本回归「本机必红」且失去信号。
  writeFileSync(target, readFileSync(FIXTURE, 'utf8').replace(/\r\n/g, '\n'))
  const FIRST = readFileSync(target, 'utf8')

  const ids = process.argv.includes('--asset') ? 'fs-local-link-F8,fs-local-digest-guard-B' : 'fs-local-digest-guard-B'
  const applied = spawnSync(NODE, [join(repoRoot, 'scripts', 'patches', 'apply-patches.mjs'), scratch, '--apply', '--scope', 'engine', '--only', ids], { encoding: 'utf8' })
  check('apply-patches exits 0', applied.status === 0, (applied.stderr || '').trim().split('\n').slice(-2).join(' '))
  patched = readFileSync(target, 'utf8')

  // 幂等：再施加一次必须零改动（apply-patches 对已应用补丁走 [skip] 分支）。
  const again = spawnSync(NODE, [join(repoRoot, 'scripts', 'patches', 'apply-patches.mjs'), scratch, '--apply', '--scope', 'engine', '--only', ids], { encoding: 'utf8' })
  check('重复 apply 幂等（第二次不改字节）', again.status === 0 && readFileSync(target, 'utf8') === patched)

  // 反证：未打补丁的 fixture 上 check() 必须为假（否则本补丁是 no-op）。
  check('未打补丁的 fixture 不含 marker', !FIRST.includes('dsh-mobile digest CAS fallback (B)'))

  const assetIndex = process.argv.indexOf('--asset')
  if (assetIndex >= 0) {
    const asset = readFileSync(process.argv[assetIndex + 1], 'utf8').replace(/\r\n/g, '\n')
    check('packaged provider matches both applied patches', asset === patched)
    patched = asset
  }

  check('摘要函数带 B 标记', patched.includes('dsh-mobile digest CAS fallback (B)'))
  await testDelegatedGuard(patched, scratch)
  if (!usesDelegatedTextOperations(patched)) await testInlineGuard(patched)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

async function testInlineGuard(patched) {
  check('摘要表有界（上限常量在场）', patched.includes('DSH_MOBILE_DIGEST_LIMIT'))
  const comparison = 'this.dshMobileContentUnchanged(target.targetKey, expected.version, existing.version)'
  check('both version guards use the requested and observed tokens', patched.split(comparison).length === 3)
  check('edit checks the expected version', patched.includes('if (expected && existing.version !== expected.version\n\t\t\t\t&& !(await ' + comparison + ')) {'))
  check('replacement checks the expected version', patched.includes('if (existing.version !== expected.version\n\t\t\t\t\t&& !(await ' + comparison + ')) {'))
  check('read binds stable metadata to raw bytes', patched.includes('before.version === after?.version')
    && patched.includes('this.rememberReadDigest(target.targetKey, before.version, dshMobileDigestOf(raw));'))
  check('both writes remember the post-publication token', patched.split('this.rememberReadDigest(target.targetKey, after?.version, dshMobileDigestOf(Buffer.from(content, "utf8")));').length === 3)
  check('raw bytes determine equality', patched.includes('dshMobileDigestOf(current) === remembered.digest'))
  check('missing or unrelated versions refuse the fallback', patched.includes('remembered === void 0 || remembered.version !== expectedVersion'))

  // Execute the emitted methods. Keep only file I/O and the metadata clock
  // outside the artifact, so a change in either guard changes these outcomes.
  const digestFn = extractFunction(patched, 'function dshMobileDigestOf(')
  const rememberFn = extractFunction(patched, 'rememberReadDigest(targetKey, version, digest) {')
  const unchangedFn = extractFunction(patched, 'async dshMobileContentUnchanged(')
  const readFn = extractFunction(patched, 'async readText(target, signal) {')
  const LIMIT = Number(/const DSH_MOBILE_DIGEST_LIMIT = (\d+);/.exec(patched)[1])
  const buildHelpers = new Function('createHash', 'readFileAbortable', 'probe', 'DSH_MOBILE_DIGEST_LIMIT', [
    digestFn,
    'const BINARY_SAMPLE_BYTES = 8192',
    'const throwIfAborted = signal => signal?.throwIfAborted()',
    'const decodeUtf8 = raw => new TextDecoder("utf8", { fatal: true }).decode(raw)',
    'return () => ({ readDigests: new Map(),',
    [rememberFn, unchangedFn, readFn].join(',\n'),
    '})',
  ].join('\n'))

  const stage = join(scratch, 'io')
  mkdirSync(stage)
  const file = join(stage, 'note.txt')
  const BASE = 'x = 1\ny = 2\n'
  const write = (text) => writeFileSync(file, text)
  write(BASE)
  let observed = 'v0'
  let duringRead
  const makeReceiver = buildHelpers(createHash, async path => {
    const bytes = readFileSync(path)
    duringRead?.()
    return bytes
  }, async () => ({ type: 'file', version: observed }), LIMIT)
  const receiver = makeReceiver()
  const seed = async (version = 'v0') => {
    observed = version
    await receiver.readText({ targetKey: file }, undefined)
  }

  const guard = async (versionChanged, expectedVersion, existingVersion) => {
    if (!(versionChanged && existingVersion !== expectedVersion)) return 'ALLOWED'
    observed = existingVersion
    return (await receiver.dshMobileContentUnchanged(file, expectedVersion, existingVersion)) ? 'ALLOWED' : 'FS_STALE_VERSION'
  }

  await seed()
  write('x = 4\ny = 2\n')
  await seed('v1')
  check('an intervening read cannot authorize an older writer', await guard(true, 'v0', 'v1') === 'FS_STALE_VERSION')
  check('the new reader can still save after a touch', await guard(true, 'v1', 'v2') === 'ALLOWED')
  duringRead = () => { observed = 'concurrent' }
  check('version drift during revalidation refuses the write', await guard(true, 'v1', 'v2') === 'FS_STALE_VERSION')
  await seed()
  check('version drift during the original read cannot seed evidence', !receiver.readDigests.has(file))
  duringRead = undefined
  write(BASE)
  // ②-a 正证：元数据噪声（版本变、内容不变）必须放行
  await seed()
  check('正证1 第三方 touch（字节不变）放行', await guard(true, 'v0', 'v1') === 'ALLOWED')
  await seed()
  check('正证2 第三方 chmod（字节不变）放行', await guard(true, 'v0', 'v1') === 'ALLOWED')
  await seed()
  check('正证3 同字节 temp+rename 放行', await guard(true, 'v0', 'v1') === 'ALLOWED')

  // ②-b 反证：真实改动必须仍判 stale（CAS 语义不许被削弱）
  await seed()
  write('x = 7\ny = 2\n')
  check('反证1 真实改内容仍判 FS_STALE_VERSION', await guard(true, 'v0', 'v1') === 'FS_STALE_VERSION')
  await seed()
  write('x = 5\ny = 2\n')
  check('反证2 同尺寸改一字节仍判 FS_STALE_VERSION', await guard(true, 'v0', 'v1') === 'FS_STALE_VERSION')

  // ②-c 反证：无摘要记录（引擎重启/换实例/被淘汰）必须仍判 stale，绝不放行
  receiver.readDigests.clear()
  check('反证3 无摘要记录仍判 FS_STALE_VERSION（安全回落）', await guard(true, 'v0', 'v1') === 'FS_STALE_VERSION')

  // ②-d 快路径：版本相同根本不进摘要分支（零额外 IO）
  await seed()
  write('x = 9\ny = 2\n')
  check('快路径 版本相同直接放行且不读内容', await guard(false, 'v0', 'v0') === 'ALLOWED')

  // ②-e 有界性：超过上限后最旧的记录被淘汰，且表大小不超上限
  const bounded = makeReceiver()
  for (let i = 0; i < LIMIT + 50; i += 1) bounded.rememberReadDigest('k' + i, 'v' + i, 'd' + i)
  check('有界 LRU 不超上限', bounded.readDigests.size === LIMIT, 'size=' + bounded.readDigests.size)
  check('有界 LRU 淘汰最旧', !bounded.readDigests.has('k0') && bounded.readDigests.has('k' + (LIMIT + 49)))
  bounded.rememberReadDigest('k' + LIMIT, 'v3', 'dx')
  check('命中即刷新访问序（重插到尾部）', bounded.readDigests.keys().next().value !== 'k' + LIMIT)

  rmSync(stage, { recursive: true, force: true })
}

console.log(failures.length === 0 ? '\nALL PASS' : '\nFAILED ' + failures.length + ': ' + failures.join('; '))
process.exit(failures.length === 0 ? 0 : 1)
