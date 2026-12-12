import { replaceOnce } from '../lib/replace-once.mjs'

const DRIVER = 'this.files = fileOperations((request, signal) => localFileOperation(request, signal, this.internals), {'
const GUARDED = 'this.files = fileOperations(dshMobileGuardTextVersions(localFileOperation, () => this.internals), {'
const CRYPTO = 'import { randomUUID } from "node:crypto";'
const HASH = 'import { createHash, randomUUID } from "node:crypto";'
const STREAM = 'import { createReadStream } from "node:fs";'
const FILES = 'import * as fs from "node:fs/promises";'
const OPERATIONS = 'import { fileOperation, fileOperationError, fileOperations } from "@deepseek-ai/dsh-util-file-operations";'

// Embedded in the local provider only. The shared runner is also serialized for
// execution on remote hosts and cannot depend on provider-local state.
function dshMobileGuardTextVersions(run, getHooks) {
  // dsh-mobile digest CAS fallback (B)
  const observations = new Map()
  const limit = 256
  const fingerprint = (text) => ({
    size: Buffer.byteLength(text),
    hash: createHash('sha256').update(text).digest('hex'),
  })

  async function fingerprintFile(path, signal, expectedSize) {
    try {
      const info = await fs.lstat(path)
      if (!info.isFile() || (expectedSize !== undefined && expectedSize !== info.size)) return
      let size = 0
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path, { signal })) {
        size += chunk.length
        if (size > info.size) return
        hash.update(chunk)
      }
      if (size === info.size) return { size, hash: hash.digest('hex') }
    } catch {
      // Missing or unreadable evidence leaves the original version guard intact.
    }
  }

  function remember(path, version, bytes) {
    observations.delete(path)
    if (!bytes || typeof version !== 'string') return
    observations.set(path, { version, ...bytes })
    if (observations.size > limit) observations.delete(observations.keys().next().value)
  }

  // Use the runner's opaque version. An optional observation must never make a
  // normal operation fail or authorize a mutation without a matching read.
  const inspect = (path, signal) => run({ op: 'stat', path }, signal, getHooks()).catch(() => null)

  async function observe(path, info, text, signal) {
    if (info?.type !== 'file' || signal?.aborted) return
    // A strict UTF-8 decode preserves CRLF and can strip one leading BOM.
    // Never assume a normalized string has the same digest as the file.
    let bytes = fingerprint(text)
    if (bytes.size + 3 === info.size) {
      const raw = await fingerprintFile(path, signal, info.size)
      if (raw?.hash !== fingerprint('\uFEFF' + text).hash) return
      bytes = raw
    }
    if (bytes.size !== info.size) return
    const after = await inspect(path, signal)
    if (after?.version === info.version && !signal?.aborted) remember(path, info.version, bytes)
  }

  async function revalidate(request, signal) {
    const entry = observations.get(request.path)
    const expected = request.op === 'edit' ? request.expected
      : request.expected?.kind === 'replaceIfVersion' ? request.expected.version : undefined
    if (!entry || expected !== entry.version || signal?.aborted) return request

    const current = await inspect(request.path, signal)
    if (current?.type !== 'file' || current.version === expected || current.size !== entry.size
      || typeof current.version !== 'string' || signal?.aborted) return request
    const bytes = await fingerprintFile(request.path, signal, entry.size)
    if (signal?.aborted || bytes?.hash !== entry.hash) return request

    // Retain the shared runner's own version check under the provider lock.
    // A concurrent change after the digest read still invalidates this token.
    const refreshed = request.op === 'edit' ? current.version : { ...request.expected, version: current.version }
    return { ...request, expected: refreshed }
  }

  return async (request, signal) => {
    const hooks = getHooks()
    const { op, path } = request
    if (op === 'read') {
      const info = await inspect(path, signal)
      const text = await run(request, signal, hooks)
      await observe(path, info, text, signal)
      return text
    }
    if (op === 'readRegular') {
      const result = await run(request, signal, hooks)
      if (result.status === 'file') await observe(result.real, result.info, result.content, signal)
      return result
    }
    if (op === 'write' && typeof request.content === 'string') {
      const result = await run(await revalidate(request, signal), signal, hooks)
      remember(path, result.version, fingerprint(request.content))
      return result
    }
    if (op === 'edit') {
      // Edits restore the source newline style before publication. Hash the
      // staged bytes, never the normalized diff or an unrelated later write.
      let staged
      const result = await run(await revalidate(request, signal), signal, {
        ...hooks,
        async inspectTemp(stage) {
          await hooks.inspectTemp?.(stage)
          staged = await fingerprintFile(stage.tempPath, signal)
        },
      })
      remember(path, result.version, staged)
      return result
    }
    return run(request, signal, hooks)
  }
}

const GUARD = dshMobileGuardTextVersions.toString().replaceAll('\r\n', '\n')
const once = (text, part) => text.split(part).length === 2

export function usesDelegatedTextOperations(source) {
  return source.includes('@deepseek-ai/dsh-util-file-operations') || source.includes('function localFileOperation(')
}

function hasLocalImports(source) {
  return once(source, OPERATIONS) && once(source, STREAM) && once(source, FILES)
}

export function hasDelegatedDigestGuard(source) {
  return hasLocalImports(source) && once(source, HASH) && once(source, GUARDED)
    && once(source, GUARD) && !source.includes(DRIVER)
}

export function patchDelegatedDigestGuard(source) {
  if (hasDelegatedDigestGuard(source)) return source
  if (!hasLocalImports(source) || source.includes('dshMobileGuardTextVersions')
    || source.includes('dsh-mobile digest CAS fallback (B)')) {
    throw new Error('B: unexpected or partially patched local text guard')
  }
  const withHash = replaceOnce(source, CRYPTO, HASH, 'B digest import')
  return replaceOnce(withHash, DRIVER, GUARDED, 'B local file operations') + '\n' + GUARD + '\n'
}

// Select both operations by provider shape. Each implementation owns its
// structural checks and may evolve without changing the other's anchors.
export function withDelegatedDigestGuard(inline) {
  return {
    ...inline,
    check: source => usesDelegatedTextOperations(source) ? hasDelegatedDigestGuard(source) : inline.check(source),
    apply: source => usesDelegatedTextOperations(source) ? patchDelegatedDigestGuard(source) : inline.apply(source),
  }
}
