import { chmod, copyFile, link, lstat, mkdir, readdir, readFile, readlink, realpath, symlink, unlink, utimes } from 'node:fs/promises'
import { join, sep, relative as relativePath } from 'node:path'

interface Paths { rootfs: string; backend: string; node: string; launcher: string; preload: string; nativeLibDir?: string }
interface Runtime {
  dataDir: string
  nativeLibDir?: string
  status(): { paths?: Paths }
  _preserveGuestHome?(previous: string, next: string): Promise<void>
  _nodePath(key: string): string
  _prepareAndroidRootfs(instance: { backend: string; rootfs: string }, signal?: AbortSignal): Promise<void>
  _executionEnvironment(paths: Paths, options: { guestCwd: string; hostPaths: string[] }): Record<string, string>
  _sessionLaunch(paths: Paths): { file: string; args: string[] }
  _runManaged(spec: { file: string; args: string[]; cwd: string; env: Record<string, string>; timeout: number; signal?: AbortSignal }):
    Promise<{ exitCode?: number | null; stderr?: string | Buffer }>
}

async function packages(root: string): Promise<Set<string>> {
  const status = await readFile(await inside(root, 'var/lib/dpkg/status'), 'utf8')
  return new Set(status.split(/\r?\n\r?\n/).flatMap(record => {
    const name = /^Package: ([a-z0-9][a-z0-9+.-]{0,79})$/m.exec(record)?.[1]
    return name && /^Status: \S+ ok installed$/m.test(record) ? [name] : []
  }))
}

async function inside(root: string, relative: string): Promise<string> {
  const canonical = await realpath(root)
  const path = await realpath(join(root, relative))
  if (!path.startsWith(canonical + sep)) throw new Error('Linux preservation path escapes the root filesystem')
  return path
}

async function inspect(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// Never follow a destination symlink or overwrite an existing hard link in place.
// The active root is read-only. Any failed merge aborts before activation.
async function mergeTree(previous: string, next: string, relative: string,
  links: Map<string, string>, copied: boolean, signal?: AbortSignal) {
  const parent = relative.includes('/') ? relative.split('/')[0] : undefined
  if (parent) {
    const src = await inspect(join(previous, parent))
    if (!src) return
    if (!src.isDirectory() || !(await inspect(join(next, parent)))?.isDirectory()) {
      throw new Error('Unsafe Linux migration parent: ' + parent)
    }
  }
  const visit = async (name: string): Promise<void> => {
    signal?.throwIfAborted()
    const from = join(previous, name)
    const to = join(next, name)
    const info = await inspect(from)
    if (!info || info.isSocket()) return
    const target = await inspect(to)
    if (info.isDirectory()) {
      if (target && !target.isDirectory()) throw new Error('Linux directory conflict: ' + name)
      if (!target) await mkdir(to)
      for (const child of await readdir(from)) await visit(join(name, child))
      if (!copied || !target) await chmod(to, Number(info.mode & 0o7777n))
      await utimes(to, info.atime, info.mtime)
      return
    }
    if (target?.isDirectory()) throw new Error('Linux file conflict: ' + name)
    if (info.isSymbolicLink()) {
      const raw = await readlink(from)
      // Rewrite only host-absolute references into the retired instance.
      const text = raw === previous || raw.startsWith(previous + sep)
        ? join(next, relativePath(previous, raw)) : raw
      if (target?.isSymbolicLink() && await readlink(to) === text) return
      if (target) await unlink(to)
      await symlink(text, to)
      return
    }
    if (!info.isFile()) {
      if (copied) return // Bionilux owns its special-file policy for home and root.
      throw new Error('Unsupported Linux migration entry: ' + name)
    }
    const key = info.dev + ':' + info.ino
    const first = links.get(key)
    if (info.nlink > 1n && !first) links.set(key, to)
    if (!first && copied && target?.isFile()) return
    if (target) await unlink(to)
    if (first) await link(first, to)
    else {
      await copyFile(from, to)
      await chmod(to, Number(info.mode & 0o7777n))
      await utimes(to, info.atime, info.mtime)
    }
  }
  if ((await inspect(join(previous, relative)))?.isDirectory()) await visit(relative)
}

/** Replay guest additions into the staged instance before Bionilux probes or changes its active record. */
export function prepareRuntimeInstallation(value: unknown, manifest: { runtimes?: Array<{ id: string; nodeAsset?: { sha256: string } }> }, runtimeId: string) {
  const manager = value as Partial<Runtime>
  const previous = manager.status?.().paths?.rootfs
  if (!previous) return () => {}
  if (!manager._prepareAndroidRootfs || !manager._runManaged || !manager._nodePath || !manager._executionEnvironment ||
    !manager._sessionLaunch || !manager.dataDir) throw new Error('This Linux runtime cannot preserve its installed packages during upgrade')
  const digest = manifest.runtimes?.find(runtime => runtime.id === runtimeId)?.nodeAsset?.sha256
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) throw new Error('The replacement Linux runtime has no verified Node asset')
  const runtime = manager as Runtime
  const prepare = runtime._prepareAndroidRootfs
  const preserve = runtime._preserveGuestHome
  let preserved = false
  if (preserve) runtime._preserveGuestHome = async (source, target) => {
    await preserve.call(runtime, source, target)
    // Bionilux promotes the staging directory before the Android preparation hook.
    preserved = source === previous
  }
  runtime._prepareAndroidRootfs = async (instance, signal) => {
    const before = await packages(previous)
    const links = new Map<string, string>()
    for (const relative of ['home', 'root', 'opt', 'usr/local', 'etc/apt']) {
      await mergeTree(previous, instance.rootfs, relative, links,
        preserved && (relative === 'home' || relative === 'root'), signal)
    }
    await prepare.call(runtime, instance, signal)
    const after = await packages(instance.rootfs)
    const missing = [...before].filter(name => !after.has(name))
    if (missing.length === 0) return
    const paths = {
      ...instance,
      node: runtime._nodePath('sha256-' + digest),
      launcher: join(instance.backend, 'bin', 'bionilux'),
      preload: join(instance.backend, 'lib', 'libbionilux_preload.so'),
      nativeLibDir: runtime.nativeLibDir,
    }
    const launch = runtime._sessionLaunch(paths)
    if (launch.args.at(-1) !== '-s') throw new Error('Unsupported Bionilux launch contract')
    const command = 'apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove -- ' + missing.join(' ')
    const result = await runtime._runManaged({
      file: launch.file, args: [...launch.args.slice(0, -1), '-c', command],
      cwd: runtime.dataDir, env: runtime._executionEnvironment(paths, { guestCwd: '/', hostPaths: [] }),
      timeout: 20 * 60_000, signal,
    })
    if (result.exitCode !== 0) throw new Error('Could not restore installed Linux packages: ' + (result.stderr?.toString().trim().slice(-1500) ?? ''))
  }
  return () => {
    runtime._prepareAndroidRootfs = prepare
    if (preserve) runtime._preserveGuestHome = preserve
  }
}
