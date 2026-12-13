import { replaceOnce } from '../lib/replace-once.mjs'

const SIGNATURE = 'async function localFileOperation(request, signal, hooks = {}) {'
const DELEGATE = [
  SIGNATURE,
  '\ttry {',
  '\t\treturn await fileOperation(request, {',
  '\t\t\tfs,',
  '\t\t\tpath,',
  '\t\t\tplatform: process.platform,',
  '\t\t\tcwd: process.cwd(),',
  '\t\t\thooks: {',
  '\t\t\t\ttempDirName: stagingDirectoryName,',
  '\t\t\t\ttempName: stagingFileName,',
  '\t\t\t\tcopyFileDacl: copyFileDaclWin32,',
  '\t\t\t\treplaceFile: replaceFileWin32,',
  '\t\t\t\t...hooks',
  '\t\t\t},',
  '\t\t\t...signal === void 0 ? {} : { signal }',
  '\t\t});',
  '\t} catch (error) {',
  '\t\tthrow fileOperationError(error);',
  '\t}',
  '}',
].join('\n')
const ROUTED_DELEGATE = DELEGATE.replace('...hooks', '...hooks,\n'
  + '\t\t\t\tlinkFile: (from, to) => dshMobilePublishExclusive(fs, hooks, from, to)')

// This function is embedded verbatim. The shared file-operation runner retains
// its normal collision classification, cancellation and staging cleanup.
async function dshMobilePublishExclusive(fs, hooks, from, to) {
  try {
    await (hooks.linkFile ?? fs.link)(from, to)
    return
  } catch (error) {
    // dsh-mobile link->rename fallback (F8)
    if (!(error instanceof Error && ['EACCES', 'EPERM', 'ENOTSUP', 'ENOSYS'].includes(error.code))) throw error
  }

  // dsh-mobile exclusive create (F8). Pin the inode until rename on Android.
  // Windows requires closing the destination before replacement.
  const claim = await fs.open(to, 'wx', 0o600)
  try {
    const owner = await claim.stat({ bigint: true })
    if (process.platform === 'win32') await claim.close()
    const ownsEmptyFile = async () => {
      const current = await fs.lstat(to, { bigint: true })
      return current.isFile() && current.dev === owner.dev && current.ino === owner.ino
        && current.birthtimeNs === owner.birthtimeNs && current.size === 0n
    }
    if (!await ownsEmptyFile()) throw Object.assign(new Error('File changed during creation'), { code: 'EEXIST' })
    try {
      await fs.rename(from, to)
    } catch (error) {
      if (await ownsEmptyFile().catch(() => false)) await fs.unlink(to).catch(() => {})
      throw error
    }
  } finally {
    // A close error cannot undo publication or replace the original failure.
    if (claim.fd !== -1) await claim.close().catch(() => {})
  }
}

const HELPER = dshMobilePublishExclusive.toString().replaceAll('\r\n', '\n')
const once = (text, part) => text.split(part).length === 2

export function usesSharedFileOperations(source) {
  return source.includes('@deepseek-ai/dsh-util-file-operations') || source.includes('function localFileOperation(')
}

function hasLocalDelegate(source) {
  return once(source, SIGNATURE) && once(source, 'import * as fs from "node:fs/promises";')
    && once(source, 'import { fileOperation, fileOperationError, fileOperations } from "@deepseek-ai/dsh-util-file-operations";')
    && once(source, 'return await fileOperation(request, {')
}

export function hasDelegatedLinkFallback(source) {
  return hasLocalDelegate(source) && once(source, ROUTED_DELEGATE) && once(source, HELPER)
    && source.split('dshMobilePublishExclusive(').length === 3
}

export function patchDelegatedLinkFallback(source) {
  if (hasDelegatedLinkFallback(source)) return source
  if (!hasLocalDelegate(source) || source.includes('dshMobilePublishExclusive') || source.includes('dsh-mobile link->rename fallback (F8)')) {
    throw new Error('F8: unexpected or partially patched local file operation')
  }
  const routed = replaceOnce(source, DELEGATE, ROUTED_DELEGATE, 'F8 local publication hooks')
  return routed + '\n' + HELPER + '\n'
}
