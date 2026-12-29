// A Node launched by Android's dynamic linker can expose the linker itself
// as execPath. It cannot handle Node flags, including node:test's child argv.
const { accessSync, constants, realpathSync, statSync } = require('node:fs')
const { spawnSync, execFileSync } = require('node:child_process')
const { basename, isAbsolute, join } = require('node:path')

const isLinker = (path) => /^\/(?:apex\/com\.android\.runtime|system)\/bin\/linker(?:64)?$/.test(path)
const android = process.platform === 'android' || isLinker(process.execPath)
const preload = '--require=' + JSON.stringify(__filename)

if (android && !process.env.NODE_OPTIONS?.includes(preload) &&
    [process.cwd(), __filename].some(path => /[^\x00-\x7f]/.test(path))) {
  console.error('Android / Termux 的 Node 可能无法解析非 ASCII 工作路径。请把仓库移动到应用私有目录下的纯 ASCII 路径，例如 $HOME/dsh-mobile-apk。')
}

function resolveNode() {
  const requested = process.env.NODE_BIN
  const candidates = requested ? [requested] : [
    process.argv0,
    ...(process.env.PATH ?? '').split(':').filter(isAbsolute).map(dir => join(dir, 'node')),
  ]
  for (const path of candidates) {
    if (!isAbsolute(path) || isLinker(path)) continue
    try {
      if (!statSync(path).isFile() || isLinker(realpathSync(path))) continue
      accessSync(path, constants.X_OK)
      return path
    } catch { /* A removed or inaccessible PATH entry is not a usable host. */ }
  }
  throw new Error('Android linker 不是 Node。请设置 NODE_BIN 为可执行的 Node 或启动器绝对路径，或改用 Linux / CI 构建。')
}

if (isLinker(process.execPath)) {
  const node = resolveNode()
  // Fix the current build and its Node descendants (including the test runner
  // and its workers). Preserve unrelated options and avoid recursive growth.
  process.execPath = node
  process.env.NODE_BIN = node
  const options = process.env.NODE_OPTIONS ?? ''
  if (!options.includes(preload)) {
    // A wrapper that exits successfully without running Node would silently
    // green-light every gate. Ask it to report the actual runtime first.
    const probe = spawnSync(node, ['-p', 'process.release.name'], {
      encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL',
    })
    if (probe.status !== 0 || probe.stdout.trim() !== 'node') {
      throw new Error('NODE_BIN 不能运行 Node，请指定可用的 Node 绝对路径：' + node)
    }
    process.env.NODE_OPTIONS = [options, preload].filter(Boolean).join(' ')
  }
}

// Bound direct APK subprocesses on Android without changing CI or desktop builds.
// Never print the full argv: verification and Gradle can receive signing options.
function stage(runner, cmd, args, options = {}) {
  if (!android) return runner(cmd, args, options)
  const timeout = Number(options.timeout ?? process.env.DSH_APK_STAGE_TIMEOUT_MS ?? 2 * 60 * 60 * 1000)
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) {
    throw new Error('DSH_APK_STAGE_TIMEOUT_MS 必须是 1 到 2147483647 之间的整数毫秒')
  }
  const script = args[0] === '--test' ? '--test' : args[0]?.match(/\.(?:m?js|py)$/) ? basename(args[0]) : ''
  const label = [basename(cmd), script].filter(Boolean).join(' ')
  console.error('[apk] ' + label + '，超时 ' + timeout + ' ms')
  try {
    const result = runner(cmd, args, { killSignal: 'SIGKILL', ...options, timeout })
    if (result?.error?.code === 'ETIMEDOUT') throw result.error
    return result
  } catch (error) {
    if (error.code !== 'ETIMEDOUT') throw error
    throw new Error('[apk] ' + label + ' 在 ' + timeout + ' ms 后超时，已终止本阶段')
  }
}

exports.spawnApkStage = (cmd, args, options) => stage(spawnSync, cmd, args, options)
exports.execApkStage = (cmd, args, options) => stage(execFileSync, cmd, args, options)
