import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'

/** V2 describes an ordinary native capture, not an ephemeral overlay request. An old
 * engine cannot enqueue the V2 envelope or open its records (it only consumes .json). */
type Receipt = 'queued' | 'claimed' | 'draft-ready'
const ends: Record<Receipt,string> = { queued: '.camera-pending-v2', claimed: '.camera-held-v2', 'draft-ready': '.camera-done-v2' }
const idPattern = /^[a-zA-Z0-9_-]{8,100}$/
const targetPattern = /^session-[0-9a-f]{8}-[a-zA-Z0-9_-]{1,160}$/
export interface CameraItem {
  id: string; ts: string; origin: 'camera'; forcedNewSession: true; state: 'received'
  path: string; name: string; bytes: number; requestId: string; targetSessionId?: string
  mediaType: 'image/jpeg'; file: string; cameraHandoffV2: true
}
const syncDir = (dir: string) => { const fd = openSync(dir, 'r'); try { fsyncSync(fd) } finally { closeSync(fd) } }
const fileName = (id: string, state: Receipt) => 'capture-' + id + ends[state]
export const cameraFingerprintFile = (f: string) => f.endsWith(ends.queued) || f.endsWith(ends.claimed)
function read(dir: string, ws: string, file: string, state: Receipt): CameraItem {
  const requestId = file.slice('capture-'.length, -ends[state].length)
  if (!idPattern.test(requestId) || file !== fileName(requestId, state)) throw Error('invalid camera id')
  const f = join(dir, file)
  if (!lstatSync(f).isFile()) throw Error('invalid camera receipt')
  const record = JSON.parse(readFileSync(f, 'utf8'))
  if (record.requestId !== requestId || typeof record.id !== 'string' || !idPattern.test(record.id) || typeof record.path !== 'string' ||
      record.sessionId !== undefined ||
      dirname(record.path) !== join(realpathSync(ws), '.camera-v2') || record.name !== basename(record.path) ||
      !Number.isSafeInteger(record.bytes) || record.bytes < 0 || !Number.isFinite(Date.parse(record.ts)) ||
      !(record.targetSessionId === undefined || (typeof record.targetSessionId === 'string' && targetPattern.test(record.targetSessionId)))) throw Error('invalid camera record')
  return {
    id: record.id, ts: record.ts, path: record.path, name: record.name, bytes: record.bytes, requestId,
    ...(record.targetSessionId === undefined ? {} : { targetSessionId: record.targetSessionId }),
    origin: 'camera', forcedNewSession: true, state: 'received', mediaType: 'image/jpeg', cameraHandoffV2: true, file,
  }
}
export function listedCameraFiles(dir: string, ws: string, state: 'queued' | 'claimed', names?: string[]): CameraItem[] {
  const result: CameraItem[] = []
  for (const f of names ?? readdirSync(dir)) {
    if (!f.endsWith(ends[state])) continue
    try { result.push(read(dir, ws, f, state)) } catch { /* Never reinterpret a damaged camera record as an external file. */ }
  }
  return result
}
function existing(dir: string, ws: string, id: string) {
  for (const state of ['draft-ready', 'claimed', 'queued'] as const) {
    const f = fileName(id,state)
    if (existsSync(join(dir,f))) return {state,item:read(dir,ws,f,state)}
  }
  return undefined
}
/** Synchronously publish a fully written immutable record. fsync includes the containing
 * directory: a positive native receipt transfers responsibility for the pending capture. */
export function admitCamera(dir: string, ws: string, requestId: unknown, envelope: unknown, recordOwnedSource: (path: string) => void) {
  if (typeof requestId !== 'string' || !idPattern.test(requestId) || !envelope || typeof envelope !== 'object') throw Error('invalid camera request')
  const {path, targetSessionId} = envelope as {path?: unknown; targetSessionId?: unknown}
  if (typeof path !== 'string' || !(targetSessionId === null || (typeof targetSessionId === 'string' && targetPattern.test(targetSessionId)))) throw Error('invalid camera target')
  const wsReal = realpathSync(ws), sourceDir = join(wsReal, '.camera-v2')
  // Only the shell-owned direct regular file. Do not follow a symlink under the capture directory.
  if (dirname(resolve(path)) !== join(resolve(ws), '.camera-v2') && dirname(resolve(path)) !== sourceDir) throw Error('invalid camera source')
  const canonicalSource = join(sourceDir, basename(path))
  const old = existing(dir, ws, requestId)
  if (old) {
    if (old.item.path !== canonicalSource || (old.item.targetSessionId ?? null) !== targetSessionId) throw Error('camera request identity mismatch')
    let state = old.state
    if (state === 'queued' && !cameraSourceIsRegular(ws, canonicalSource)) {
      // Explicit cleanup or storage loss cannot masquerade as a positive acceptance.
      moveCamera(dir, requestId, 'queued', 'claimed')
      state = 'claimed'
    } else {
      syncDir(dir)
    }
    return { ok: state !== 'claimed', cameraReceipt: { requestId, state }, entryId: old.item.id }
  }
  if (!cameraSourceIsRegular(ws, canonicalSource)) throw Error('invalid camera source')
  const entryId = randomUUID()
  const data = {id:entryId, requestId, ts:new Date().toISOString(), path:canonicalSource, name:basename(canonicalSource), bytes:statSync(canonicalSource).size, ...(targetSessionId === null ? {} : {targetSessionId})}
  const temp = join(dir, '.' + randomUUID() + '.tmp'), fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeFileSync(fd,JSON.stringify(data)); fsyncSync(fd) } finally { closeSync(fd) }
    linkSync(temp, join(dir,fileName(requestId,'queued')))
    syncDir(dir)
    recordOwnedSource(canonicalSource)
  } finally { unlinkSync(temp) }
  return { ok:true, cameraReceipt:{requestId,state:'queued'},entryId }
}
/** Claiming removes the record from the public pending list BEFORE a ticket can escape.
 * A restarted host never guesses whether JS already attached it. Held records remain
 * available for manual recovery; only an actual draft-ready receipt marks them done. */
export function moveCamera(dir: string, requestId: string, from: 'queued'|'claimed', to: 'claimed'|'draft-ready') {
  if (!idPattern.test(requestId)) throw Error('invalid camera request')
  renameSync(join(dir,fileName(requestId,from)), join(dir,fileName(requestId,to)))
  syncDir(dir)
}

/** Recheck the shell's private source directory and leaf at admission, claim and read. */
export function cameraSourceIsRegular(ws: string, source: string) {
  try {
    const dir = join(realpathSync(ws), '.camera-v2')
    return dirname(source) === dir && realpathSync(dir) === dir && lstatSync(source).isFile() && realpathSync(source) === source
  } catch { return false }
}
/** A successful receipt outlives its source so a late native retry cannot reopen it.
 * Only a receipt older than the retention window whose source is now absent can
 * be collected. An absent source cannot be re-admitted as a fresh capture. Old/legacy records are untouched. */
export function reapDoneCameras(dir: string, ws: string) {
  const cutoff = Date.now() - 30 * 86400_000
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(ends['draft-ready'])) continue
    try {
      const item = read(dir, ws, f, 'draft-ready')
      if (statSync(join(dir,f)).ctimeMs < cutoff && !existsSync(item.path)) unlinkSync(join(dir,f))
    } catch { /* An uncertain receipt is never replayed or garbage-collected. */ }
  }
}
