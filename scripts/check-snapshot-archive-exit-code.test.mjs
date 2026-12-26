#!/usr/bin/env node
// check-snapshot-archive-exit-code.test.mjs — 归档段的退出码判据（issue #1074）。
//
// 【为什么必须存在（实锤）】
// 构建器归档段旧写法是 `tar -c … 2>/dev/null | xz -T8 -6 > snapshot.tar.xz`。没开 pipefail
// 时管道状态 = **最后一段**（xz）的状态；xz 对「读到的残缺流」照样 exit 0。于是 tar 层面的
// 失败（成员缺失 / 文件不可读 / 读到一半被改）全部不可见：残缺归档被算 sha256、写进
// snapshot.sha256，再作为构建输入发布出去，全链零报错。
//
// 【判据分三层，缺一层就留假绿余地】
//   ① 纯函数层：换行归一化不得吃掉续行反斜杠；pipefail 默认加且幂等、可显式退出。
//   ② 真实执行生产归档函数，覆盖 tar / xz 独立失败、产物复核失败与新旧字节对照。
//   ③ 结构断言保证管道后立即读取 PIPESTATUS，避免只看最终退出码。
//
// ② 需要 bash + tar + xz：Linux 原生跑；Windows 经 WSL 跑（与构建器 sh() 同一路径）。
// 拿不到 shell 时**显式 skip 并打印原因**，不得静默当通过。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shStatus, toOneLine, withPipefail, wslPath, XZ_THREADS } from './lib/shell.mjs'
import { inspectSnapshotArchive, writeSnapshotArchive } from './lib/snapshot-archive.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BUILDER = join(ROOT, 'scripts', 'build-snapshot-013.mjs')
// 反斜杠刻意不写字面量：本文件要断言的正是「续行反斜杠没被吃掉」，而多层转义在
// 模板串 / JSON 往返里极易被吞（仓内已有实锤）。用字符码构造，读起来也不歧义。
const BS = String.fromCharCode(92)

// ── ① 纯函数层 ─────────────────────────────────────────────────────────
test('toOneLine keeps continuation backslashes and only joins blank-line-separated commands', () => {
  // 真因：旧实现把「反斜杠 + 换行」一起替换成空格，模板串的续行符被孤立成 '&& \ ; '，
  // bash 把孤立反斜杠当空命令——实测每调用一次吐一句 "bash: line 1:  : command not found"。
  const multi = 'cd /x && ' + BS + '\n  tar -c usr > out.tar && ' + BS + '\n  ls -lh out.tar'
  const one = toOneLine(multi)
  assert.equal(one.includes('&& ' + BS + ' '), false, '续行反斜杠不得被孤立');
  assert.equal(one.includes('&& ' + BS + ' ; '), false, '续行反斜杠后不得插进 " ; "');
  assert.match(one, /^cd \/x &&\s+tar -c usr > out\.tar &&\s+ls -lh out\.tar$/);
  // 真正的「两行独立命令」仍要按 ' ; ' 保序连成一行（Windows CreateProcess 不接受裸换行）
  assert.equal(toOneLine('echo a\n\necho b'), 'echo a ; echo b');
})

test('withPipefail is default-on, idempotent, and can be opted out explicitly', () => {
  assert.equal(withPipefail('tar -c . | xz > a'), 'set -o pipefail; tar -c . | xz > a');
  // 幂等：已带前缀的命令不得再叠一层（否则调用点写法被掩盖，也读不出「谁加的」）
  const already = 'set -o pipefail; tar -c . | xz > a';
  assert.equal(withPipefail(already), already);
  // 知情退出：只有显式 false 才不加（少数调用点确实只看最后一段）
  assert.equal(withPipefail('find . | wc -l', false), 'find . | wc -l');
})

// ── ② 真实 shell 层 ────────────────────────────────────────────────────
const shellAvailable = (() => {
  const probe = 'command -v tar >/dev/null && command -v xz >/dev/null && echo ok'
  const r = process.platform === 'win32'
    ? spawnSync('wsl.exe', ['-e', 'bash', '-lc', probe], { encoding: 'utf8' })
    : spawnSync('/bin/bash', ['-c', probe], { encoding: 'utf8' })
  return String(r.stdout ?? '').includes('ok')
})()
const needsShell = { skip: shellAvailable ? false : '本机没有 bash + tar + xz，该层无法取证（不得当通过）' }

test('sh() defaults to pipefail so a failing first pipe segment is not masked by the last one', needsShell, () => {
  // 这是 #1074 的**最底层**判据：管道里第一段失败必须冒出来。
  // 单独证明通用 shell 的默认值没被改回 false，归档还会检查每段退出码。
  const failingFirstSegment = 'tar -c --mtime=@1 /nonexistent-member-dsh-1074 2>/dev/null | xz -T2 -6 > /dev/null'
  assert.notEqual(shStatus(failingFirstSegment).status, 0,
    '默认档必须带 pipefail：否则 tar 失败被 xz 的 0 掩盖（缺陷本体）')
  // 知情退出仍是合法写法（少数调用点确实只看最后一段）——但必须显式写出来
  assert.equal(shStatus(failingFirstSegment, { pipefail: false }).status, 0,
    '显式 pipefail:false 仍应保留「只看最后一段」的旧语义，供确实需要它的调用点使用')
  // 放行例：健康管道在默认档下照样 0（防「一律拒」）
  assert.equal(shStatus('echo hi | cat').status, 0, '健康管道不得因 pipefail 默认值被误判')
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'archive space-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stage = join(root, 'stage', 'root')
  const archive = join(root, 'snapshot.tar.xz')
  const sidecar = join(root, 'snapshot.sha256')
  const paths = [archive, archive + '.part', sidecar, sidecar + '.part', join(root, 'snapshot.tar')]
  // 上一轮残件必须随本轮开工失效。失败也不能把旧指纹恢复给打包链。
  for (const path of paths) writeFileSync(path, 'stale')
  mkdirSync(join(stage, 'usr', 'share', 'LICENSES'), { recursive: true })
  mkdirSync(join(stage, 'home', '.dsh'), { recursive: true })
  for (const n of ['A', 'B', 'C', 'D']) writeFileSync(join(stage, 'usr/share/LICENSES', n + '.txt'), n)
  writeFileSync(join(stage, 'home/.dsh/settings.yaml'), 'settings\n')
  writeFileSync(join(stage, 'home/.gitconfig'), '[safe]\n\tdirectory = *\n')
  writeFileSync(join(stage, 'usr/.dsh-shebang-scripts.txt'), 'bin/a\nbin/b')
  const clean = () => assert.deepEqual(paths.filter(path => existsSync(path)), [])
  const build = (check = () => assert.fail('前置校验失败时不得继续核对出厂配置')) =>
    writeSnapshotArchive(stage, archive, check, () => {})
  return { root, stage, archive, sidecar, clean, build }
}

test('缺成员时精确报告 tar 状态和成员名，即使 xz 成功也不得发布', needsShell, async t => {
  const f = fixture(t)
  rmSync(join(f.stage, 'home/.gitconfig'))
  await assert.rejects(f.build(), error => {
    assert.match(error.message, /gitconfig/)
    assert.match(error.message, /tar=2 xz=0/)
    return true
  })
  f.clean()
  const legacyCmd = 'cd "' + wslPath(f.stage) + '" && tar -c --mtime=@1704067200 usr home/.dsh home/.gitconfig 2>/dev/null | xz -T2 -6 > /dev/null'
  assert.equal(shStatus(legacyCmd, { pipefail: false }).status, 0, '同一缺件用旧写法误报成功')
})

test('xz 自身出错时保留原始诊断和两段退出码，清除临时输出', needsShell, async t => {
  const f = fixture(t)
  const previous = { XZ_OPT: process.env.XZ_OPT, WSLENV: process.env.WSLENV }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value == null) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.XZ_OPT = '--dsh-invalid-xz-option'
  if (process.platform === 'win32') process.env.WSLENV = 'XZ_OPT:' + (previous.WSLENV ?? '')
  await assert.rejects(f.build(), error => {
    assert.match(error.message, /dsh-invalid-xz-option/)
    assert.match(error.message, /tar=\d+ xz=1/)
    return true
  })
  f.clean()
})

test('完整归档与分段产物逐字节相同，核对时尚未公布成品和指纹', needsShell, async t => {
  const f = fixture(t)
  const tar = wslPath(join(f.root, 'previous.tar'))
  const old = join(f.root, 'previous.tar.xz')
  const previous = process.env.SOURCE_DATE_EPOCH
  t.after(() => {
    if (previous == null) delete process.env.SOURCE_DATE_EPOCH
    else process.env.SOURCE_DATE_EPOCH = previous
  })
  const epoch = '1723456789'
  process.env.SOURCE_DATE_EPOCH = epoch
  const before = shStatus(`cd "${wslPath(f.stage)}" && tar -c --mtime=@${epoch} --sort=name usr home/.dsh home/.gitconfig > "${tar}"`)
  assert.equal(before.status, 0, before.stderr)
  const compress = shStatus(`xz -T${XZ_THREADS} -6 -c "${tar}" > "${wslPath(old)}"`)
  assert.equal(compress.status, 0, compress.stderr)
  let checks = 0
  const sha = await f.build(part => {
    checks++
    assert.equal(part, f.archive + '.part')
    assert.ok(existsSync(part))
    assert.match(shStatus('tar -xOf "' + wslPath(part) + '" home/.gitconfig').stdout, /\[safe\]/)
    for (const path of [f.archive, f.sidecar, join(f.root, 'snapshot.tar')]) assert.ok(!existsSync(path))
  })
  assert.equal(checks, 1)
  assert.deepEqual(readFileSync(f.archive), readFileSync(old))
  assert.equal(sha, createHash('sha256').update(readFileSync(old)).digest('hex'))
  assert.equal(readFileSync(f.sidecar, 'utf8'), sha)
  for (const path of [f.archive, f.sidecar]) assert.ok(!existsSync(path + '.part'))
  const list = shStatus('tar -tf "' + wslPath(f.archive) + '"')
  assert.equal(list.status, 0)
  assert.match(list.stdout, /home\/\.gitconfig/)
  assert.match(list.stdout, /usr\/share\/LICENSES\/A\.txt/)
})

test('许可、脚本清单或独立出厂配置核验失败都撤销整组产物', needsShell, async t => {
  const f = fixture(t)
  const license = join(f.stage, 'usr/share/LICENSES/D.txt')
  rmSync(license)
  await assert.rejects(f.build(), /LICENSES.*3/)
  f.clean()
  writeFileSync(license, 'D')
  writeFileSync(join(f.stage, 'usr/.dsh-shebang-scripts.txt'), '')
  await assert.rejects(f.build(), /shebang-scripts/)
  f.clean()
  writeFileSync(join(f.stage, 'usr/.dsh-shebang-scripts.txt'), 'bin/a\n')
  await assert.rejects(f.build(async () => { throw new Error('A1 failed') }), /A1 failed/)
  f.clean()
})

test('指纹改名遇到同名目录时保留报错，撤回已改名的归档和剩余临时文件', needsShell, async t => {
  const f = fixture(t)
  await assert.rejects(f.build(() => mkdirSync(f.sidecar)), error => {
    assert.equal(error.cause?.syscall, 'rename')
    assert.equal(error.cause.dest, f.sidecar)
    return true
  })
  rmSync(f.sidecar, { recursive: true })
  f.clean()
})

test('直接复核压缩产物时拒绝旧 Termux 软链、非唯一清单与截断的 XZ 尾部', t => {
  const { root } = fixture(t)
  const generate = String.raw`
import io, lzma, os, sys, tarfile
for kind in ['link', 'duplicate', 'truncated']:
    path = os.path.join(sys.argv[1], kind)
    with lzma.open(path, 'wb', preset=1) as output:
        with tarfile.open(fileobj=output, mode='w|') as archive:
            paths = ['usr/share/LICENSES/' + n + '.txt' for n in 'ABCD']
            paths += ['usr/.dsh-shebang-scripts.txt'] * (2 if kind == 'duplicate' else 1)
            for name in paths:
                member = tarfile.TarInfo(name)
                member.size = 1
                archive.addfile(member, io.BytesIO(b'x'))
            if kind == 'link':
                member = tarfile.TarInfo('usr/bin/old-tool')
                member.type = tarfile.SYMTYPE
                member.linkname = '/data/data/com.termux/files/usr/bin/bash'
                archive.addfile(member)
        output.write(bytes(512 * 1024))
    if kind == 'truncated':
        os.truncate(path, os.path.getsize(path) - 2)
`
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', generate, root], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const check = name => inspectSnapshotArchive(join(root, name), () => {})
  assert.throws(() => check('link'), /Termux.*\nusr\/bin\/old-tool/)
  assert.throws(() => check('duplicate'), /shebang-scripts/)
  assert.throws(() => check('truncated'), /EOFError|LZMAError/)
})

// ── ③ 接线与执行顺序 ─────────────────────────────────────────────────────
test('构建器必须调用实际归档函数并从同一条管道立即取得两段状态', () => {
  const builder = readFileSync(BUILDER, 'utf8')
  const code = readFileSync(join(ROOT, 'scripts/lib/snapshot-archive.mjs'), 'utf8')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n')
  assert.match(builder, /^const sha = await writeSnapshotArchive\(join\(STAGE, 'root'\), archive,/m)
  assert.match(builder, /'check-perf-instrumentation\.mjs'\), '--require', '--snapshot', part/)
  assert.match(code, /tar -c --mtime=@[^\n]*--sort=name usr home\/\.dsh home\/\.gitconfig 2>&3 \| xz -T\$\{XZ_THREADS\} -6 -c > "\$3"[^\n]*\n\s*'codes=\("\$\{PIPESTATUS\[@\]\}"\)/)
  assert.match(code, /codes\[0\] != 0 \|\| codes\[1\] != 0/)
  assert.match(code, /if \(result\.status !== 0\) throw/)
  assert.equal(code.match(/tarfile\.open\(/g)?.length, 1)
  assert.match(code, /createReadStream\(part\)/)
  const sourceBuild = readFileSync(join(ROOT, '.github', 'workflows', 'build-apk-source.yml'), 'utf8')
  assert.match(sourceBuild, /^\s*tar\s+-c[^\n]*--sort=name usr home\/\.dsh home\/\.gitconfig/m,
    '源码构建补齐 pnpm 后重新打包时也必须固定目录顺序')
})
