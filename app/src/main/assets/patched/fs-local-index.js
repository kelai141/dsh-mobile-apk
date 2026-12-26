import { constants } from "node:buffer";
import { once } from "node:events";
import { watch } from "chokidar";
import * as path from "node:path";
import { basename, dirname, isAbsolute, relative, resolve, sep, toNamespacedPath } from "node:path";
import { pathToFileURL } from "node:url";
import z from "@deepseek-ai/schemastery";
import { FileSystem, FsError, fsErrorFromErrno } from "@deepseek-ai/dsh-fs";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { fileOperation, fileOperationError, fileOperations } from "@deepseek-ai/dsh-util-file-operations";
//#region lib/types/win32.js
/**
* Windows security-descriptor helpers for atomic local-file replacement. Koffi loads lazily so
* non-Windows processes never open Win32 libraries.
* @module @deepseek-ai/dsh-fs-local/win32
*/
const DACL_SECURITY_INFORMATION = 4;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_ACCESS_DENIED = 5;
let bindings;
async function win32() {
	if (bindings !== void 0) return bindings;
	const koffi = (await import("koffi")).default;
	const advapi32 = koffi.load("advapi32.dll");
	const kernel32 = koffi.load("kernel32.dll");
	bindings = {
		getFileSecurityW: advapi32.func("int __stdcall GetFileSecurityW(const char16_t *path, uint32_t requested, void *descriptor, uint32_t length, _Out_ uint32_t *needed)"),
		setFileSecurityW: advapi32.func("int __stdcall SetFileSecurityW(const char16_t *path, uint32_t information, const void *descriptor)"),
		replaceFileW: kernel32.func("int __stdcall ReplaceFileW(const char16_t *replaced, const char16_t *replacement, const char16_t *backup, uint32_t flags, void *exclude, void *reserved)"),
		getLastError: kernel32.func("uint32_t __stdcall GetLastError()")
	};
	return bindings;
}
function errnoCode(win32Code) {
	switch (win32Code) {
		case ERROR_FILE_NOT_FOUND:
		case ERROR_PATH_NOT_FOUND: return "ENOENT";
		case ERROR_ACCESS_DENIED: return "EACCES";
		default: return "EIO";
	}
}
function win32Error(syscall, win32Code, path) {
	const code = errnoCode(win32Code);
	const error = /* @__PURE__ */ new Error(`${syscall} ${code} (Win32 ${win32Code}): ${path}`);
	error.code = code;
	error.errno = win32Code;
	error.syscall = syscall;
	error.path = path;
	error.win32Code = win32Code;
	return error;
}
/**
* Read a file's self-relative DACL security descriptor.
* @param path - existing file whose DACL is read.
* @returns a descriptor buffer accepted by `SetFileSecurityW`.
*/
async function readFileDaclWin32(path) {
	const api = await win32();
	const nativePath = toNamespacedPath(path);
	const needed = [0];
	api.getFileSecurityW(nativePath, DACL_SECURITY_INFORMATION, null, 0, needed);
	if (needed[0] === 0) throw win32Error("GetFileSecurityW", api.getLastError(), path);
	const descriptor = Buffer.alloc(needed[0]);
	if (api.getFileSecurityW(nativePath, DACL_SECURITY_INFORMATION, descriptor, descriptor.length, needed) === 0) throw win32Error("GetFileSecurityW", api.getLastError(), path);
	return descriptor.subarray(0, needed[0]);
}
/**
* Copy an existing file's DACL onto another file and protect it from staging-parent inheritance.
* The destination must still be empty when confidentiality depends on this call.
* @param source - existing file whose DACL is copied.
* @param destination - existing file that receives the protected DACL.
*/
async function copyFileDaclWin32(source, destination) {
	const descriptor = await readFileDaclWin32(source);
	const api = await win32();
	if (api.setFileSecurityW(toNamespacedPath(destination), 2147483652, descriptor) === 0) throw win32Error("SetFileSecurityW", api.getLastError(), destination);
}
/**
* Replace a Windows file while preserving the replaced file's ACL and other replace metadata.
* @param replaced - existing destination file.
* @param replacement - closed staging file on the same volume.
*/
async function replaceFileWin32(replaced, replacement) {
	const api = await win32();
	if (api.replaceFileW(toNamespacedPath(replaced), toNamespacedPath(replacement), null, 0, null, null) === 0) throw win32Error("ReplaceFileW", api.getLastError(), replaced);
}
//#endregion
//#region lib/types/fsio.js
/**
* The shared file operations run on this machine with its native publication hooks, plus the local-only windowed and
* streamed reads. Streams decode incrementally, so they apply the text rules of {@link fileOperation} chunk by chunk.
* @module @deepseek-ai/dsh-fs-local/fsio
*/
/**
* The private staging directory of one publication: this process and a fresh UUID, so two writers of the same target
* never stage into one directory.
* @param path - the publication target.
* @returns the directory name, relative to the target's directory.
*/
function stagingDirectoryName(path) {
	return `.${basename(path)}.${process.pid}.${randomUUID()}.tmpdir`;
}
/**
* The staged file inside {@link stagingDirectoryName}.
* @param path - the publication target.
* @returns the file name, relative to the staging directory.
*/
function stagingFileName(path) {
	return `${basename(path)}.tmp`;
}
/**
* Run one shared file operation on this machine. Win32 security-preserving replacement and this process's staging
* names are the local defaults; `hooks` override them and supply test hooks.
* @param request - the operation.
* @param signal - cancels the operation at its checkpoints (`FS_ABORTED`).
* @param hooks - native publication steps and test hooks.
* @returns the operation's result.
* @throws FsError for every filesystem failure; defects reject unchanged.
*/
async function localFileOperation(request, signal, hooks = {}) {
	try {
		return await fileOperation(request, {
			fs,
			path,
			platform: process.platform,
			cwd: process.cwd(),
			hooks: {
				tempDirName: stagingDirectoryName,
				tempName: stagingFileName,
				copyFileDacl: copyFileDaclWin32,
				replaceFile: replaceFileWin32,
				...hooks,
				linkFile: (from, to) => dshMobilePublishExclusive(fs, hooks, from, to)
			},
			...signal === void 0 ? {} : { signal }
		});
	} catch (error) {
		throw fileOperationError(error);
	}
}
/**
* Replace a leading `~` with the host user's home directory in a caller-supplied path.
* `~/` is recognized on every platform and `~\` only on Windows; `~user` and later `~`
* segments stay literal. The rest of the spelling is kept so parent traversal still resolves physically.
* @param requested - requested path from a model, plugin, or other caller; never a directory entry name.
* @returns the path with its home prefix replaced, or `requested` unchanged.
*/
function expandHomePrefix(requested) {
	/* v8 ignore next -- Native Windows tests cover the `~\` prefix; POSIX keeps it literal. */
	if (requested === "~" || requested.startsWith("~/") || process.platform === "win32" && requested.startsWith("~\\")) return `${homedir()}${requested.slice(1)}`;
	return requested;
}
function throwIfAborted(signal, verb) {
	if (signal?.aborted) throw new FsError(`${verb} aborted`, "FS_ABORTED");
}
function isAbortError(error) {
	return error instanceof Error && error.name === "AbortError";
}
async function statRegularFile(target, signal) {
	throwIfAborted(signal, "read");
	let info;
	try {
		info = await fs.stat(target.targetKey);
	} catch (error) {
		throw fsErrorFromErrno("read", target.displayPath, error);
	}
	if (!info.isFile()) throw new FsError(`cannot read "${target.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
}
/**
* Read the bytes at `[offset, offset + length)` of a regular file with no
* decoding or binary rejection. The window is the bound: the stream opens at
* `offset` and closes after `length` bytes, so no more than the window is ever
* buffered whatever the file's size; a window at or past the end is empty.
* @param target - the resolved file to read.
* @param range - `offset`, the 0-based first byte, and `length`, the largest byte count.
* @param signal - aborts the read (`FS_ABORTED`).
* @returns the window's bytes, at most `length` long.
*/
async function readByteWindow(target, range, signal) {
	await statRegularFile(target, signal);
	if (range.length === 0) return new Uint8Array(0);
	const stream = createReadStream(target.targetKey, {
		start: range.offset,
		end: range.offset + range.length - 1,
		...signal ? { signal } : {}
	});
	const chunks = [];
	let bytes = 0;
	try {
		for await (const chunk of stream) {
			chunks.push(chunk);
			bytes += chunk.length;
		}
	} catch (error) {
		/* v8 ignore next -- a mid-stream abort needs cancellation racing an active read; pre-abort is deterministic. */
		if (isAbortError(error)) throw new FsError("read aborted", "FS_ABORTED");
		/* v8 ignore next -- needs a permission fault after a successful stat; Windows chmod cannot deny reads, POSIX covers it. */
		throw fsErrorFromErrno("read", target.displayPath, error);
	}
	return Buffer.concat(chunks, bytes);
}
/**
* Stream a whole regular UTF-8 text file as decoded text chunks: the text rules of a whole-file read (regular-file
* check, NUL rejection in the leading sample, UTF-8 validation) applied across chunks by the shared text operation,
* never holding the whole file.
* @param target - the resolved file to stream.
* @param signal - aborts the stream, including between chunks (`FS_ABORTED`).
* @returns decoded text chunks in file order; chunk boundaries carry no meaning.
*/
async function* streamWholeText(target, signal) {
	await statRegularFile(target, signal);
	const stream = createReadStream(target.targetKey, signal ? { signal } : {});
	let tail = new Uint8Array(0);
	let offset = 0;
	try {
		for await (const chunk of stream) {
			const step = await localFileOperation({
				op: "text",
				bytes: chunk,
				tail,
				offset,
				final: false,
				display: target.displayPath
			});
			tail = step.tail;
			offset += chunk.length;
			yield step.text;
		}
		yield (await localFileOperation({
			op: "text",
			bytes: new Uint8Array(0),
			tail,
			offset,
			final: true,
			display: target.displayPath
		})).text;
	} catch (error) {
		/* v8 ignore next -- a mid-stream abort needs cancellation racing an active read; pre-abort is caught by throwIfAborted. */
		if (isAbortError(error)) throw new FsError("read aborted", "FS_ABORTED");
		/* v8 ignore next -- needs a permission fault after a successful stat; Windows chmod cannot deny reads, POSIX covers it. */
		throw fsErrorFromErrno("read", target.displayPath, error);
	}
}
//#endregion
//#region lib/types/index.js
/**
* Host-filesystem implementation of `ctx.fs`. Realpath-derived target identity makes aliases
* share stale guards, and writes through a symlink update its target without replacing the link.
* @module @deepseek-ai/dsh-fs-local
*/
const DEFAULT_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024;
const MAX_DIFF_BASIS_BYTES = Math.min(constants.MAX_LENGTH, constants.MAX_STRING_LENGTH);
/**
* The host-filesystem backend. Reads resolve relative paths from {@link Config.cwd}
* (a resolution default, NOT a containment boundary — see the filesystem
* capability-seam Agent Note); enforce
* containment with a stricter backend or a `tools/execute` permission plugin.
*/
var LocalFileSystem = class extends FileSystem {
	async watch(target, changed, signal) {
		signal.throwIfAborted();
		const path = resolve(this.processPath(target));
		const directory = (await this.stat(target, signal))?.type === "directory";
		signal.throwIfAborted();
		const root = directory ? path : dirname(path);
		const watcher = watch(root, {
			ignoreInitial: true,
			depth: 0,
			ignored: (entry) => !directory && resolve(entry) !== root && resolve(entry) !== path
		});
		watcher.on("all", (_event, entry) => {
			if (directory || resolve(entry) === path) changed();
		});
		watcher.on("error", (error) => {
			changed(error instanceof Error ? error : new Error(String(error)));
		});
		try {
			await once(watcher, "ready", { signal });
			return () => watcher.close();
		} catch (error) {
			await watcher.close();
			throw error;
		}
	}
	static Config = z.object({
		cwd: z.string().default(process.cwd()),
		diffBasisMaxBytes: z.number().default(DEFAULT_DIFF_BASIS_MAX_BYTES)
	});
	/** Validated config (schemastery applied the defaults before construction). */
	config;
	/** Native publication steps and test hooks passed to every file operation. */
	internals = {};
	/** Per-targetKey tail promise: serializes mutating ops so the read→guard→write
	* window can't interleave, making concurrent writes/edits deterministically
	* ordered (one wins, the rest see the new version and reject as stale). */
	locks = /* @__PURE__ */ new Map();
	/** The shared file operations on this machine. */
	files;
	constructor(ctx, config) {
		super(ctx);
		const resolved = config;
		if (!Number.isSafeInteger(resolved.diffBasisMaxBytes) || resolved.diffBasisMaxBytes <= 0 || resolved.diffBasisMaxBytes > MAX_DIFF_BASIS_BYTES) throw new Error(`fs-local: diffBasisMaxBytes must be a positive safe integer no greater than ${MAX_DIFF_BASIS_BYTES}`);
		this.config = resolved;
		this.files = fileOperations(dshMobileGuardTextVersions(localFileOperation, () => this.internals), {
			keyOf: (real) => real,
			pathOf: (target) => target.targetKey,
			cwd: resolved.cwd,
			expandPath: expandHomePrefix,
			basisMaxBytes: resolved.diffBasisMaxBytes
		});
	}
	/** Run one mutation under the same lock ordering as multi-target operations. */
	withLock(targetKey, op) {
		return this.withLocks([targetKey], op);
	}
	/** Acquire distinct keys in lexical order and release inner locks before outer locks. */
	withLocks(keys, op) {
		const ordered = [...new Set(keys)].sort();
		const acquire = async (index) => {
			const key = ordered[index];
			if (key === void 0) return op();
			const run = (this.locks.get(key) ?? Promise.resolve()).then(() => acquire(index + 1));
			const tail = run.then(() => void 0, () => void 0);
			this.locks.set(key, tail);
			try {
				return await run;
			} finally {
				if (this.locks.get(key) === tail) this.locks.delete(key);
			}
		};
		return acquire(0);
	}
	resolve(path, opts) {
		return this.files.resolve(path, opts);
	}
	processPath(target) {
		return String(target.targetKey);
	}
	processPathFromHostPath(hostPath) {
		return isAbsolute(hostPath) ? resolve(hostPath) : void 0;
	}
	fileUrl(target) {
		return pathToFileURL(this.processPath(target)).href;
	}
	contains(parent, child) {
		const path = relative(this.processPath(parent), this.processPath(child));
		return path === "" || path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
	}
	stat(target, signal) {
		return this.files.stat(target, signal);
	}
	lstat(path, opts, signal) {
		return this.files.lstat(path, opts, signal);
	}
	readText(target, signal) {
		return this.files.readText(target, signal);
	}
	streamText(target, signal) {
		return Promise.resolve(streamWholeText({
			displayPath: target.displayPath,
			targetKey: target.targetKey
		}, signal));
	}
	readBytes(target, signal, maxBytes) {
		return this.files.readBytes(target, signal, maxBytes);
	}
	async readByteRange(target, range, signal) {
		return readByteWindow({
			displayPath: target.displayPath,
			targetKey: target.targetKey
		}, range, signal);
	}
	listDir(target, signal) {
		return this.files.listDir(target, signal);
	}
	writeText(target, content, expected, signal) {
		return this.withLock(target.targetKey, () => this.files.writeText(target, content, expected, signal));
	}
	writeBytes(target, data, expected, signal) {
		return this.withLock(target.targetKey, () => this.files.writeBytes(target, data, expected, signal));
	}
	editText(target, edit, expected, signal) {
		return this.withLock(target.targetKey, () => this.files.editText(target, edit, expected, signal));
	}
	patchText(target, hunks, expected, signal) {
		return this.withLock(target.targetKey, () => this.files.patchText(target, hunks, expected, signal));
	}
	deleteFile(target, expected, signal) {
		return this.withLock(target.targetKey, () => this.files.deleteFile(target, expected, signal));
	}
	async moveFile(source, destination, options, signal) {
		if (source.targetKey === destination.targetKey) throw new FsError(`cannot move "${source.displayPath}" to itself`, "FS_SAME_TARGET");
		return this.withLocks([source.targetKey, destination.targetKey], () => this.files.moveFile(source, destination, options, signal));
	}
};
//#endregion
export { LocalFileSystem, LocalFileSystem as default };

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
