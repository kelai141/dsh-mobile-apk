// A Node launched by Android's dynamic linker can expose the linker itself
// as execPath. It cannot handle Node flags, including node:test's child argv.
const { accessSync, constants, realpathSync, statSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const { isAbsolute, join } = require('node:path')

const isLinker = (path) => /^\/(?:apex\/com\.android\.runtime|system)\/bin\/linker(?:64)?$/.test(path)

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
  const preload = '--require=' + JSON.stringify(__filename)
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
