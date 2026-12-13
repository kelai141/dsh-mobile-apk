/** Android destination for the original bytes selected by the upstream file menu. */
import type { Context } from '@deepseek-ai/cordis'

interface Source {
  name?: string
  mediaType?: string
  read?: (signal: AbortSignal) => Promise<Blob>
}
interface Actions {
  canSaveAs: boolean
  save(source: Source, mode: 'download' | 'saveAs'): Promise<{ status: string }>
}
export interface DownloadPort {
  postMessage(data: string): void
  onmessage: ((event: MessageEvent<string>) => void) | null
}

const chunkBytes = 48 * 1024
async function transfer(port: DownloadPort, signal: AbortSignal, blob: Blob, name: string, mime: string) {
  if (blob.size > 200 * 1024 * 1024) throw new Error('Attachment exceeds 200 MiB')
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('')
  let seq = 0
  // One outstanding message. Ignore late receipts from an older transfer or chunk.
  function send(op: string, fields: object = {}) {
    return new Promise<void>((resolve, reject) => {
      const key = id + ':' + seq
      const fail = () => { clear(); reject(new Error('Android download failed')) }
      const timer = setTimeout(fail, 30_000)
      function clear() {
        clearTimeout(timer)
        signal.removeEventListener('abort', fail)
        port.onmessage = null
      }
      if (signal.aborted) return fail()
      signal.addEventListener('abort', fail)
      port.onmessage = ({ data }) => {
        if (data === key + ':ok') { clear(); resolve() }
        else if (data === key + ':error') fail()
      }
      try { port.postMessage(JSON.stringify({ id, seq: seq++, op, ...fields })) }
      catch { fail() }
    })
  }
  try {
    await send('begin', { name, mime, size: blob.size })
    for (let offset = 0; offset < blob.size; offset += chunkBytes) {
      const bytes = new Uint8Array(await blob.slice(offset, offset + chunkBytes).arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 4096) binary += String.fromCharCode(...bytes.subarray(i, i + 4096))
      await send('write', { data: btoa(binary) })
    }
    await send('finish')
  } catch (error) {
    try { port.postMessage(JSON.stringify({ id, seq, op: 'abort' })) } catch { /* native idle expiry also rolls back */ }
    throw error
  }
}

export function installAttachmentDownload(actions: Actions, win = window): () => void {
  if (win.top !== win || actions.canSaveAs) return () => {}
  const previous = actions.save
  const lifetime = new AbortController()
  let pending = false
  const save: Actions['save'] = async function (this: Actions, source, mode) {
    const port = (win as Window & { dshAttachmentDownload?: DownloadPort }).dshAttachmentDownload
    if (mode !== 'download' || !source.read || (!port && !('androidBridge' in win))) {
      return previous.call(this, source, mode)
    }
    if (!port || pending || lifetime.signal.aborted) throw new Error('Android download unavailable')
    pending = true
    try {
      const blob = await source.read(lifetime.signal)
      await transfer(port, lifetime.signal, blob, source.name || 'attachment', blob.type || source.mediaType || '')
      // Upstream's "saved" outcome would offer a desktop-only Reveal action.
      return { status: 'requested' }
    } finally { pending = false }
  }
  actions.save = save
  return () => {
    lifetime.abort()
    if (actions.save === save) actions.save = previous
  }
}

// Menus close over this same instance. Use the plugin lifetime, not the menu's short-lived resolver.
export function registerAttachmentDownload(ctx: Context) {
  ctx.inject(['fileActions'], scope => {
    const actions = (scope as Context & { fileActions: Actions }).fileActions
    scope.effect(() => installAttachmentDownload(actions), 'ui-responsive: shared Download for original attachments')
  })
}
