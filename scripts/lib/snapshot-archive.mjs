// 归档与自检只读 stage。所有核对都通过后才把同目录临时文件提交给打包链。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { IS_WSL_HOST, wslPath, XZ_THREADS } from './shell.mjs'

// #1074：xz 可能成功压完残缺输入。管道后第一条指令必须保存整组状态。
// fd 3 把 tar 的诊断单独送到父进程 stdout，xz 诊断和退出码走 stderr。
// 参数经 argv 传递，避免路径或 SOURCE_DATE_EPOCH 被当作 shell 语法解析。
function compress(stageRoot, part) {
  const command = [
    'set +e; set -o pipefail; cd -- "$1" || exit 1; exec 3>&1 || exit 1',
    `tar -c --mtime=@"$2" --sort=name usr home/.dsh home/.gitconfig 2>&3 | xz -T${XZ_THREADS} -6 -c > "$3"`,
    'codes=("${PIPESTATUS[@]}")',
    'if (( ${#codes[@]} != 2 || codes[0] != 0 || codes[1] != 0 )); then',
    'printf "tar=%s xz=%s\\n" "${codes[0]}" "${codes[1]}" >&2; exit 1; fi',
  ].join('\n')
  const args = ['-c', command, 'snapshot', wslPath(stageRoot),
    process.env.SOURCE_DATE_EPOCH ?? '1704067200', wslPath(part)]
  const result = IS_WSL_HOST
    ? spawnSync('wsl.exe', ['-e', 'bash', ...args], { encoding: 'utf8' })
    : spawnSync('/bin/bash', args, { encoding: 'utf8' })
  const diagnostics = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n').trim()
  if (result.status !== 0) throw new Error(`归档失败（${result.signal ?? result.status}）\n${diagnostics}`)
  if (diagnostics) console.warn(diagnostics)
}

// 检查压缩后的真实成员。流式 tar 仍会缓存成员元数据，检查完一项就释放。
// TAR 的结束标记早于 XZ 校验和和索引，必须把解码器读到 EOF。
const inspect = String.raw`
import json, lzma, sys, tarfile
licenses = links = manifests = lines = 0
samples = []
with lzma.open(sys.argv[1], 'rb') as decoded:
    with tarfile.open(fileobj=decoded, mode='r|', bufsize=128*1024) as tar:
        while (member := tar.next()) is not None:
            tar.members.clear()
            name = member.name
            if member.isfile() and name.startswith('usr/share/LICENSES/') and name.endswith('.txt'):
                licenses += 1
            if member.issym() and member.linkname.startswith('/data/data/com.termux'):
                links += 1
                if len(samples) < 5:
                    samples.append(name)
            if name == 'usr/.dsh-shebang-scripts.txt':
                manifests += 1
                if member.isfile():
                    with tar.extractfile(member) as scripts:
                        partial = False
                        while chunk := scripts.read(65536):
                            lines += chunk.count(b'\n')
                            partial = not chunk.endswith(b'\n')
                        lines += partial
    while decoded.read(128*1024):
        pass
print(json.dumps([licenses, links, samples, manifests, lines]))
`

export function inspectSnapshotArchive(part, log) {
  const run = spawnSync(IS_WSL_HOST ? 'python' : 'python3', ['-c', inspect, part], { encoding: 'utf8' })
  if (run.status !== 0) throw new Error('归档自检执行失败\n' + (run.error || run.stderr || run.signal))
  const [licenses, links, samples, manifests, lines] = JSON.parse(run.stdout)
  if (!(licenses >= 4)) throw new Error(`归档内缺 GNU 标准许可文本（LICENSES/*.txt 仅 ${licenses} 个）`)
  if (links !== 0) throw new Error(`归档内仍有 ${links} 条旧 Termux 前缀软链\n${samples.join('\n')}`)
  if (manifests !== 1 || !(lines > 0)) throw new Error('归档内 usr/.dsh-shebang-scripts.txt 缺失、重复或为空')
  log(`归档自检通过（LICENSES ${licenses} 个，旧 Termux 软链 0 条，脚本清单 ${lines} 条）`)
}

export async function writeSnapshotArchive(stageRoot, archive, checkProfiles, log) {
  const part = archive + '.part'
  const sidecar = join(dirname(archive), 'snapshot.sha256')
  const sidecarPart = sidecar + '.part'
  const clear = (cause) => {
    const failures = []
    for (const file of [sidecar, archive, part, sidecarPart, join(dirname(archive), 'snapshot.tar')]) {
      try { rmSync(file, { force: true }) } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, '归档输出清理失败', { cause })
  }
  // #1185：先撤回上轮指纹与产物。校验、写入或改名失败也不得留下可误用的输出。
  clear()
  try {
    compress(stageRoot, part)
    inspectSnapshotArchive(part, log)
    await checkProfiles(part)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(part)) hash.update(chunk)
    const sha = hash.digest('hex')
    writeFileSync(sidecarPart, sha)
    renameSync(part, archive)
    renameSync(sidecarPart, sidecar)
    return sha
  } catch (error) {
    clear(error)
    throw error
  }
}
