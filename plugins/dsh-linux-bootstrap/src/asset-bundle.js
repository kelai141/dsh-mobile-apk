import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, cp, mkdir, lstat, readFile, readdir, rename, rm, stat, writeFile, copyFile } from 'node:fs/promises'
import path from 'node:path'
import { parseGithubUrl } from './manifest.js'

const bytesValue = (value) => Buffer.isBuffer(value) || value instanceof Uint8Array

async function digestFile(filePath) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(filePath)) {
    size += chunk.length
    hash.update(chunk)
  }
  return { sha256: hash.digest('hex'), size }
}

const INTEGRITY_MARKER = '.dsh-asset-integrity.json'

/** 回滚失败留痕文件的文件名（放在 assets root 下，与 `.backup-*` 同级）。 */
export const ROLLBACK_FAILURE_LOG = '.rollback-failures.log'

/** `.backup-<token>` 目录的默认陈旧阈值：1 小时。 */
export const STALE_BACKUP_MS = 60 * 60 * 1000

/**
 * 回滚失败落盘（issue #1528）。
 *
 * 为什么必须落盘：`index.js` 只把错误塞进 `error.assetRollbackError`，既不 warn 也不写日志，
 * 于是「半态现场」（新包已 rm、旧包 rename 不回来）事后无迹可查。这里 best-effort 追加一行，
 * **绝不因为写日志失败而改变控制流**——调用方仍要拿到原始 rollback 错误。
 *
 * @param {string} root assets root（`.backup-*` 所在目录）
 * @param {string} token 本次发布的备份 token
 * @param {unknown} error 回滚抛出的错误
 * @param {number} [now] 注入时钟（判据用）
 */
export async function recordRollbackFailure(root, token, error, now = Date.now()) {
  const message = String((error && error.message) || error)
  const line = JSON.stringify({ at: new Date(now).toISOString(), token, backup: `.backup-${token}`, error: message })
  console.warn('[dsh-linux-bootstrap] rollback failed; previous copy may remain at ' + path.join(root, `.backup-${token}`) + ' (' + message + ')')
  try {
    await appendFile(path.join(root, ROLLBACK_FAILURE_LOG), line + '\n')
  } catch {
    /* 落盘失败不掩盖真错：控制流只由调用方决定 */
  }
}

/**
 * 清理陈旧的 `.backup-<token>` 目录（issue #1528）。
 *
 * 为什么需要：`deferCommit: true` 后进程若在 publish 与 commit 之间被杀，`.backup-*` 没有任何
 * 清理路径，会长期堆积。只在发布链路入口调用，只删本类目录、只删超过阈值的。
 *
 * @param {string} root assets root
 * @param {object} [options]
 * @param {number} [options.olderThanMs] 陈旧阈值（默认 [STALE_BACKUP_MS]）
 * @param {number} [options.now] 注入时钟（判据用）
 * @returns {Promise<string[]>} 被删除的目录名
 */
export async function pruneStaleBackups(root, { olderThanMs = STALE_BACKUP_MS, now = Date.now() } = {}) {
  const removed = []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return removed
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('.backup-')) continue
    const full = path.join(root, entry.name)
    try {
      const info = await stat(full)
      if (now - info.mtimeMs < olderThanMs) continue
      await rm(full, { recursive: true, force: true })
      removed.push(entry.name)
      console.warn('[dsh-linux-bootstrap] pruned stale backup: ' + entry.name)
    } catch {
      /* 单个删不掉不影响其它 */
    }
  }
  return removed
}

async function unpackedBytes(directory) {
  let total = 0
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name)
    const info = await lstat(child)
    if (info.isSymbolicLink()) throw new Error('Extracted plugin bundles may not contain symlinks')
    if (info.isDirectory()) total += await unpackedBytes(child)
    // Our own bookkeeping is not payload: the manifest's unpackedSize is measured
    // over the archive's contents, before this marker is written.
    else if (info.isFile() && entry.name !== INTEGRITY_MARKER) total += info.size
    else if (!info.isFile()) throw new Error('Unsupported filesystem entry in extracted plugin bundle')
  }
  return total
}

function assertAsset(asset) {
  if (!asset || typeof asset.url !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256 ?? '') ||
      !Number.isSafeInteger(asset.size) || asset.size < 0 || !Number.isSafeInteger(asset.unpackedSize) || asset.unpackedSize < 0) {
    throw new TypeError('Asset requires url, SHA-256, size, and unpackedSize')
  }
  const url = parseGithubUrl(asset.url)
  const match = /^\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname)
  if (!match || url.search || url.hash) throw new TypeError('Asset must use a versioned HTTPS GitHub release URL')
  return url.href
}

export async function installVerifiedPluginBundle({
  asset,
  destinationRoot,
  hostStagingRoot,
  requireStagedBundle = false,
  downloadAsset,
  extractArchive,
  fetchImpl = globalThis.fetch,
  kind = 'plugin',
  packageName,
  entry = 'lib/index.js',
  // issue #1374：透传给 publishBundle。为 true 时返回结果里带 `assetHandle`（commit/rollback），
  // 让调用方能在「资产已发布、但 host 安装/激活失败」时把旧包换回来。
  deferCommit = false,
}) {
  const url = assertAsset(asset)
  if (typeof destinationRoot !== 'string' || !destinationRoot) throw new TypeError('destinationRoot is required')
  if (typeof downloadAsset !== 'function' || typeof extractArchive !== 'function') throw new TypeError('downloadAsset and safe extractArchive adapters are required')
  const root = path.resolve(destinationRoot)
  await mkdir(root, { recursive: true })
  // issue #1375：回收上次中断留下的 .backup-*（原先**无人清理**，磁盘只增不减）。
  // 保守：只清 10 分钟前的条目，避免删掉正在进行的发布所用的回滚源。清扫失败不影响安装。
  try { await sweepStaleBundleDirs(root) } catch { /* 清扫是尽力而为 */ }
  const finalDirectory = path.join(root, asset.sha256)
  const markerPath = path.join(finalDirectory, '.dsh-asset-integrity.json')
  try {
    const marker = JSON.parse(await readFile(markerPath, 'utf8'))
    const rootInfo = await lstat(finalDirectory)
    if (rootInfo.isDirectory() && !rootInfo.isSymbolicLink() && marker.sha256 === asset.sha256 && marker.size === asset.size && marker.unpackedSize === asset.unpackedSize) {
      // Our own marker is bookkeeping, not evidence. Re-measure the tree (which
      // also refuses symbolic links) and re-validate the package before calling
      // this reusable, so an altered or truncated slot is rebuilt rather than
      // activated. `reused: true` is a verification outcome, never an assumption.
      const measured = await unpackedBytes(finalDirectory)
      if (measured === asset.unpackedSize) {
        if (packageName) await validatePackage(finalDirectory, packageName, entry)
        return { path: finalDirectory, sha256: asset.sha256, size: asset.size, unpackedSize: asset.unpackedSize, reused: true }
      }
    }
  } catch { /* Rebuild missing or untrusted cached staging content. */ }

  // The host may already have fetched and safely unpacked the bundle (see
  // docs/DECISIONS.md D-015). Its staging is never trusted as such: the archive
  // is re-hashed against this manifest and the unpacked tree is re-measured
  // here, and only then is it published into our own content-addressed root.
  // A staged bundle that is present but wrong is an error, not a cache miss —
  // silently falling back to a download would hide tampering or corruption.
  if (hostStagingRoot) {
    const staged = await publishHostStagedBundle({
      hostStagingRoot, asset, root, finalDirectory, packageName, entry, deferCommit,
    })
    if (staged) return staged
    if (requireStagedBundle) {
      throw new Error('No host-staged bundle is available: the host must prepare this asset before it can be installed')
    }
  }

  const token = randomUUID()
  const archivePath = path.join(root, `.asset-${token}`)
  const staging = path.join(root, `.stage-${token}`)
  const resultDirectory = path.join(staging, 'package')
  await mkdir(staging, { recursive: true })
  try {
    const downloaded = await downloadAsset({ ...asset, url }, { destination: archivePath, fetchImpl })
    if (bytesValue(downloaded)) await writeFile(archivePath, downloaded)
    else if (typeof downloaded === 'string' && path.resolve(downloaded) !== archivePath) await copyFile(downloaded, archivePath)
    else if (bytesValue(downloaded?.data)) await writeFile(archivePath, downloaded.data)
    else if (downloaded?.path && path.resolve(downloaded.path) !== archivePath) await copyFile(downloaded.path, archivePath)
    const archiveInfo = await lstat(archivePath)
    if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink()) throw new Error('Asset downloader must produce a regular file')
    const digest = await digestFile(archivePath)
    if (digest.size !== asset.size || digest.sha256 !== asset.sha256) throw new Error('Plugin asset SHA-256 or size verification failed')
    await mkdir(resultDirectory, { recursive: true })
    await extractArchive(archivePath, resultDirectory, { kind, safe: true, stripComponents: 0 })
    const packageDirectory = await pickPackageDirectory(resultDirectory)
    const unpackedSize = await unpackedBytes(packageDirectory)
    if (unpackedSize !== asset.unpackedSize) throw new Error(`Unpacked size mismatch: expected ${asset.unpackedSize}, got ${unpackedSize}`)
    if (packageName) await validatePackage(packageDirectory, packageName, entry)
    const assetHandle = await publishBundle({ root, finalDirectory, packageDirectory, asset, unpackedSize, token, deferCommit })
    return { path: finalDirectory, sha256: asset.sha256, size: asset.size, unpackedSize, reused: false, assetHandle }
  } catch (error) {
    throw error
  } finally {
    await rm(archivePath, { force: true }).catch(() => {})
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Locate the package directory inside an unpacked bundle: some archives root the
 * package at `package/`, others are already rooted at it.
 */
async function pickPackageDirectory(rootDirectory) {
  const nested = path.join(rootDirectory, 'package')
  try {
    if ((await stat(path.join(nested, 'package.json'))).isFile()) return nested
  } catch { /* Archive is already rooted at the package directory. */ }
  return rootDirectory
}

/**
 * Publish a verified package directory as `<root>/<sha256>`, replacing any
 * previous copy atomically and rolling back if the swap fails.
 */
export async function publishBundle({ root, finalDirectory, packageDirectory, asset, unpackedSize, token, deferCommit = false }) {
  await writeFile(path.join(packageDirectory, '.dsh-asset-integrity.json'), `${JSON.stringify({ sha256: asset.sha256, size: asset.size, unpackedSize })}`)
  // issue #1528：进入发布链路先清陈旧 `.backup-*`——`deferCommit` 后进程被杀会留下永不清理的备份。
  await pruneStaleBackups(root)
  const backupDirectory = path.join(root, `.backup-${token}`)
  let hadPrevious = false
  try {
    await rename(finalDirectory, backupDirectory)
    hadPrevious = true
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  try {
    await rename(packageDirectory, finalDirectory)
  } catch (error) {
    // issue #1375：回滚失败**不得**被吞掉。旧实现是 rename(...).catch(() => {}) ——
    // 恢复失败既没有日志也没有上报，旧包永久留在 .backup-<uuid>，用户只看到「安装失败」
    // 而现场无从查起。这里把两个错误一起抛出，并在消息里点明旧包还在哪。
    if (hadPrevious) {
      try {
        await rename(backupDirectory, finalDirectory)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `Bundle publish failed and rollback failed; previous copy remains at ${backupDirectory}`,
        )
      }
    }
    throw error
  }
  // issue #1375（反向）：清理备份必须在**发布成功之后、且在 try 之外**。
  // 旧实现把它放在 try 里：rm 一抛（备份目录被占用等）就落进 catch，去把**刚刚发布成功**的
  // 目录再 rename 回备份（必然失败并被吞），然后 throw —— 安装其实成功却报失败。
  // 清理失败只告警：新包已就位，不影响可用性，但必须留痕。
  if (hadPrevious && !deferCommit) {
    try {
      await rm(backupDirectory, { recursive: true, force: true })
    } catch (error) {
      console.warn('[dsh-linux-bootstrap] backup cleanup deferred: ' + backupDirectory + ' (' + String(error && error.message ? error.message : error) + ')')
    }
  }
  // issue #1374: the caller still has to install the host plugin and activate it, and either step
  // can fail *after* publish. Default keeps the old semantics; a caller that needs a cross-stage
  // transaction passes deferCommit=true and gets { commit, rollback }, so a failed activation can
  // restore the previous copy instead of leaving disk=new / state=old / old-directory-gone.
  if (!deferCommit) return null
  return {
    // Commit drops the backup and never throws: the new bundle is already in place, so a failed
    // cleanup is a cleanup failure, not an install failure (see #1375).
    commit: async () => {
      if (!hadPrevious) return
      // issue #1375 口径：清理失败**必须留痕**，不得 `.catch(() => {})` 静默吞掉
      // （这条曾被 #1375 修过一次，加 deferCommit 时又被写回来——见 gotcha）。
      // 但仍不抛：新包已就位，清理失败只是磁盘占用，不该把一次成功的安装改判为失败。
      try {
        await rm(backupDirectory, { recursive: true, force: true })
      } catch (error) {
        console.warn('[dsh-linux-bootstrap] deferred backup cleanup failed: ' + backupDirectory + ' (' + String(error && error.message ? error.message : error) + ')')
      }
    },
    // Rollback moves the new copy out and the previous one back; it throws on failure so the
    // caller can record error.assetRollbackError instead of pretending the rollback worked.
    rollback: async () => {
      try {
        await rm(finalDirectory, { recursive: true, force: true })
        if (hadPrevious) await rename(backupDirectory, finalDirectory)
      } catch (rollbackError) {
        // issue #1528：回滚失败**必须留痕**（warn + 落盘），再原样抛出。
        await recordRollbackFailure(root, token, rollbackError)
        throw rollbackError
      }
    },
  }
}

/**
 * Re-verify a bundle the host staged at `<hostStagingRoot>/<sha256>/` and
 * publish it locally.
 *
 * Returns `null` when nothing is staged at all, so the caller can decide whether
 * that is a fallback or a failure. Anything staged but wrong throws: the host's
 * own marker is never a usability credential, and a mismatch is a corruption or
 * tampering signal that must not be papered over by a silent re-download.
 */
async function publishHostStagedBundle({ hostStagingRoot, asset, root, finalDirectory, packageName, entry, deferCommit = false }) {
  const stagedRoot = path.join(path.resolve(hostStagingRoot), asset.sha256)
  const archivePath = path.join(stagedRoot, 'asset.tar.xz')
  let archiveInfo
  try {
    archiveInfo = await lstat(archivePath)
  } catch {
    return null
  }
  if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink()) {
    throw new Error('Host-staged archive must be a regular file')
  }
  const digest = await digestFile(archivePath)
  if (digest.size !== asset.size || digest.sha256 !== asset.sha256) {
    throw new Error('Host-staged archive does not match the release manifest (SHA-256 or size)')
  }
  const unpackedRoot = path.join(stagedRoot, 'unpacked')
  const unpackedInfo = await lstat(unpackedRoot).catch(() => null)
  if (!unpackedInfo || !unpackedInfo.isDirectory() || unpackedInfo.isSymbolicLink()) {
    const error = new Error('Host-staged bundle is missing its unpacked tree')
    error.code = 'linux-asset-not-prepared'
    throw error
  }
  const packageDirectory = await pickPackageDirectory(unpackedRoot)
  const unpackedSize = await unpackedBytes(packageDirectory)
  if (unpackedSize !== asset.unpackedSize) {
    throw new Error(`Host-staged bundle unpacked size mismatch: expected ${asset.unpackedSize}, got ${unpackedSize}`)
  }
  if (packageName) await validatePackage(packageDirectory, packageName, entry)
  const token = randomUUID()
  const staging = path.join(root, `.stage-${token}`)
  const copied = path.join(staging, 'package')
  await mkdir(staging, { recursive: true })
  try {
    // Copy rather than move: the host's staging area stays intact and
    // re-verifiable, and our own copy is what gets published and re-used.
    await cp(packageDirectory, copied, { recursive: true })
    const assetHandle = await publishBundle({ root, finalDirectory, packageDirectory: copied, asset, unpackedSize, token, deferCommit })
    return { path: finalDirectory, sha256: asset.sha256, size: asset.size, unpackedSize, reused: false, hostStaged: true, assetHandle }
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 清扫上次中断留下的 `.backup-*` / `.stage-*`（issue #1375：`.backup-*` 原先**无人回收**）。
 *
 * 保守点：只删 mtime 超过 minAgeMs 的条目。发布过程中备份目录会短暂存在，
 * 直接全删会把正在进行的回滚源删掉。
 *
 * @param {string} root 插件包根目录。
 * @param {{ minAgeMs?: number, now?: number }} [options]
 * @returns {Promise<string[]>} 被删掉的目录名（便于调用方记日志与测试断言）。
 */
export async function sweepStaleBundleDirs(root, options = {}) {
  const minAgeMs = Number.isFinite(options.minAgeMs) ? options.minAgeMs : 10 * 60 * 1000
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const removed = []
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return removed }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!entry.name.startsWith('.backup-') && !entry.name.startsWith('.stage-')) continue
    const target = path.join(root, entry.name)
    try {
      const info = await stat(target)
      if (now - info.mtimeMs < minAgeMs) continue
      await rm(target, { recursive: true, force: true })
      removed.push(entry.name)
    } catch (error) {
      console.warn('[dsh-linux-bootstrap] stale bundle dir cleanup skipped: ' + target + ' (' + String(error && error.message ? error.message : error) + ')')
    }
  }
  return removed
}

const SHA256_DIR = /^[a-f0-9]{64}$/
const STAGING_PART_DIR = /^staging-([a-f0-9]{64})\.part$/

function isPathWithin(parent, child) {
  const rel = path.relative(parent, child)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

/**
 * Collect all 64-char SHA-256 asset digests pinned by a release manifest.
 *
 * When `runtimeId` is provided, only that runtime's assets (plus top-level
 * plugins) are kept so assets for unused runtimes/releases are pruned.
 *
 * @param {object|null|undefined} manifest
 * @param {string|null|undefined} [runtimeId]
 * @returns {Set<string>}
 */
export function collectManifestAssetDigests(manifest, runtimeId) {
  const digests = new Set()
  if (!manifest || typeof manifest !== 'object') return digests
  for (const asset of [manifest.plugins?.runtime, manifest.plugins?.bootstrap]) {
    if (typeof asset?.sha256 === 'string' && SHA256_DIR.test(asset.sha256)) {
      digests.add(asset.sha256)
    }
  }
  const runtimes = Array.isArray(manifest.runtimes) ? manifest.runtimes : []
  const selected = runtimeId ? runtimes.filter((runtime) => runtime?.id === runtimeId) : runtimes
  const targets = selected.length > 0 ? selected : runtimes
  for (const runtime of targets) {
    for (const field of ['backendAsset', 'rootfsAsset', 'nodeAsset']) {
      const sha = runtime?.[field]?.sha256
      if (typeof sha === 'string' && SHA256_DIR.test(sha)) digests.add(sha)
    }
  }
  return digests
}

/**
 * Prune retired `<pluginRoot>/<sha256>` runtime-plugin slots after commit or uninstall.
 *
 * Best-effort: never throws so a locked directory cannot turn an already-committed
 * install/uninstall into a failure. Never touches `keepDirectory` or non-slot entries.
 */
export async function pruneOldPluginSlots(pluginRoot, { keepDirectory = null, removeTempArtifacts = false } = {}) {
  const removed = []
  const failed = []
  if (typeof pluginRoot !== 'string' || !pluginRoot) return { removed, failed }
  const root = path.resolve(pluginRoot)
  const keepResolved = typeof keepDirectory === 'string' && keepDirectory !== '' ? path.resolve(keepDirectory) : null
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { removed, failed }
    console.warn('[dsh-linux-bootstrap] plugin slot scan failed: ' + root + ' (' + String(error?.message ?? error) + ')')
    return { removed, failed }
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const target = path.join(root, entry.name)
    if (!isPathWithin(root, target)) continue
    const isShaSlot = entry.isDirectory() && SHA256_DIR.test(entry.name)
    const isTemp = removeTempArtifacts && (
      (entry.isDirectory() && (entry.name.startsWith('.backup-') || entry.name.startsWith('.stage-'))) ||
      (entry.isFile() && entry.name.startsWith('.asset-'))
    )
    if (!isShaSlot && !isTemp) continue
    if (isShaSlot && keepResolved !== null && path.resolve(target) === keepResolved) continue
    try {
      await rm(target, { recursive: true, force: true })
      removed.push(entry.name)
    } catch (error) {
      failed.push(entry.name)
      console.warn('[dsh-linux-bootstrap] old plugin slot cleanup skipped: ' + target + ' (' + String(error?.message ?? error) + ')')
    }
  }
  return { removed, failed }
}

// Android owns this checkpoint. Never infer its contents from the active manifest:
// a paused queue may already refer to a different release. null means defer the sweep.
export async function pendingStagingDigests(dataDir, committed) {
  try {
    const job = JSON.parse(await readFile(path.join(dataDir, 'install-job.json'), 'utf8'))
    if (job?.state === 'done') return new Set()
    if (!Array.isArray(job?.assets) || !job.assets.length ||
        !job.assets.every((a) => typeof a?.sha256 === 'string' && SHA256_DIR.test(a.sha256))) return null
    const digests = new Set(job.assets.map((a) => a.sha256))
    // The host marks its own job done only after this install call returns.
    if (committed && job.state === 'installing' && job.runtimeId === committed.runtimeId &&
        job.version === committed.version && job.assets.every((a) => committed.keepShas.has(a.sha256))) {
      return new Set()
    }
    return digests
  } catch (error) {
    return error?.code === 'ENOENT' ? new Set() : null
  }
}

/**
 * Prune retired `<hostStagingRoot>/<sha256>` directories and stale `staging-<sha256>.part`
 * leftovers after commit or uninstall.
 *
 * Best-effort: never deletes digests in `keepShas` (unless `pruneAll` is true) and never
 * deletes state files, user data, or non-matching directories. When
 * `pruneUnpackedForKeepShas` is true, active digests keep their retained `asset.tar.xz`
 * (plus `kind`) for offline reinstall while releasing their derived `unpacked/` trees.
 */
export async function pruneOldHostStaging(hostStagingRoot, {
  keepShas = null,
  pendingShas = new Set(),
  pruneAll = false,
  pruneUnpackedForKeepShas = false,
  keepPartShas = false,
} = {}) {
  const removed = []
  const failed = []
  if (typeof hostStagingRoot !== 'string' || !hostStagingRoot) return { removed, failed }
  const stagingRoot = path.resolve(hostStagingRoot)
  const keepSet = pruneAll ? new Set() : (keepShas instanceof Set ? keepShas : new Set(keepShas ?? []))
  // Startup passes true (keep all parts); after commit protect only the current
  // manifest and outstanding queue. Explicit uninstall remains a full sweep.
  const protectPart = (sha) => !pruneAll && (keepPartShas === true || pendingShas.has(sha) ||
    (keepPartShas instanceof Set && keepPartShas.has(sha)))
  const activePartShas = new Set()

  const collectActiveParts = async (dir) => {
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        const match = STAGING_PART_DIR.exec(entry.name)
        if (match && protectPart(match[1])) activePartShas.add(match[1])
      }
      return true
    } catch (error) { return error?.code === 'ENOENT' }
  }

  if (pruneUnpackedForKeepShas && keepPartShas) {
    if (!await collectActiveParts(stagingRoot)) return { removed, failed: [stagingRoot] }
    if (path.basename(stagingRoot) === 'staging' && !await collectActiveParts(path.dirname(stagingRoot))) {
      return { removed, failed: [path.dirname(stagingRoot)] }
    }
  }

  const removeTarget = async (target) => {
    try {
      await rm(target, { recursive: true, force: true })
      removed.push(target)
    } catch (error) {
      failed.push(target)
      console.warn('[dsh-linux-bootstrap] old staging cleanup skipped: ' + target + ' (' + String(error?.message ?? error) + ')')
    }
  }

  const sweepDir = async (dir, { pruneShaSlots = false } = {}) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return
      console.warn('[dsh-linux-bootstrap] staging scan failed: ' + dir + ' (' + String(error?.message ?? error) + ')')
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      const target = path.join(dir, entry.name)
      if (!isPathWithin(dir, target)) continue
      const isShaDir = pruneShaSlots && SHA256_DIR.test(entry.name)
      if (isShaDir) {
        if (!pruneAll && (pendingShas.has(entry.name) || activePartShas.has(entry.name))) continue
        if (pruneAll || !keepSet.has(entry.name)) {
          await removeTarget(target)
          continue
        }
        if (pruneUnpackedForKeepShas) {
          const unpacked = path.join(target, 'unpacked')
          const archive = path.join(target, 'asset.tar.xz')
          if (!isPathWithin(target, unpacked)) continue
          const [archiveStat, unpackedStat] = await Promise.all([
            lstat(archive).catch(() => null),
            lstat(unpacked).catch(() => null),
          ])
          if (archiveStat && !archiveStat.isSymbolicLink() && archiveStat.isFile() &&
              unpackedStat && !unpackedStat.isSymbolicLink() && unpackedStat.isDirectory()) {
            await removeTarget(unpacked)
          }
        }
        continue
      }
      const part = STAGING_PART_DIR.exec(entry.name)
      if (part && !protectPart(part[1])) {
        await removeTarget(target)
      }
    }
  }

  await sweepDir(stagingRoot, { pruneShaSlots: true })
  if (path.basename(stagingRoot) === 'staging') {
    await sweepDir(path.dirname(stagingRoot), { pruneShaSlots: false })
  }
  return { removed, failed }
}

async function validatePackage(directory, packageName, entry) {
  const metadataPath = path.join(directory, 'package.json')
  const metadataStat = await lstat(metadataPath)
  if (!metadataStat.isFile() || metadataStat.isSymbolicLink()) throw new Error('Verified plugin archive is missing a regular package.json')
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
  if (metadata.name !== packageName) throw new Error(`Expected plugin package ${packageName}`)
  const entryPath = path.resolve(directory, entry)
  const relative = path.relative(directory, entryPath)
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Plugin entry escapes package directory')
  const entryStat = await lstat(entryPath)
  if (!entryStat.isFile() || entryStat.isSymbolicLink()) throw new Error(`Plugin entry ${entry} is missing or unsafe`)
}
