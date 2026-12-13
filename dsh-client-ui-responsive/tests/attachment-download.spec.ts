import { describe, expect, it, vi } from 'vitest'
import { installAttachmentDownload, type DownloadPort } from '../src/client/mobile/attachment-download.ts'

function setup(hold = '') {
  const sent: Array<Record<string, string>> = []
  let acknowledge = (_ok = true) => {}
  const port: DownloadPort = {
    onmessage: null,
    postMessage(text) {
      const msg = JSON.parse(text)
      sent.push(msg)
      const reply = (ok = true) => port.onmessage?.({
        data: [msg.id, msg.seq, ok ? 'ok' : 'error'].join(':'),
      } as MessageEvent<string>)
      if (msg.op === hold) acknowledge = reply
      else reply()
    },
  }
  const win = { androidBridge: {}, dshAttachmentDownload: port } as unknown as Window
  Object.assign(win, { top: win })
  const previous = vi.fn(async () => ({ status: 'prior' }))
  const actions = { canSaveAs: false, save: previous as Parameters<typeof installAttachmentDownload>[0]['save'] }
  return { actions, previous, port, win, sent, ack: (ok = true) => acknowledge(ok) }
}

describe('official file menu → shared Download', () => {
  it('uses the authorized original, not a preview URL, and waits for publication', async () => {
    const { actions, previous, win, sent, ack } = setup('finish')
    const dispose = installAttachmentDownload(actions, win)
    const original = Uint8Array.from({ length: 49155 }, (_, i) => i % 256)
    const read = vi.fn(async () => new Blob([original], { type: 'image/jpeg' }))
    const source = { read, name: '原图.jpg', url: 'blob:preview' }
    const complete = vi.fn()
    const save = actions.save(source, 'download').then(complete)
    await vi.waitFor(() => expect(sent.map(m => m.op)).toEqual(['begin', 'write', 'write', 'finish']))
    expect(complete).not.toHaveBeenCalled()
    expect(sent[0]).toMatchObject({ name: '原图.jpg', mime: 'image/jpeg', size: original.length })
    expect(JSON.stringify(sent)).not.toContain(source.url)
    expect(sent.filter(m => m.op === 'write').map(m => atob(m.data)).join(''))
      .toBe(Array.from(original, n => String.fromCharCode(n)).join(''))
    await expect(actions.save(source, 'download')).rejects.toThrow()
    expect(read).toHaveBeenCalledTimes(1)
    ack()
    await save
    expect(complete).toHaveBeenCalledWith({ status: 'requested' })
    expect(previous).not.toHaveBeenCalled()
    dispose()
    expect(actions.save).toBe(previous)
  })

  it('does not claim success on failed commit or plugin unload', async () => {
    for (const cancel of [false, true]) {
      const { actions, win, sent, ack } = setup('finish')
      const dispose = installAttachmentDownload(actions, win)
      const result = actions.save({ read: async () => new Blob() }, 'download')
      await vi.waitFor(() => expect(sent.at(-1)?.op).toBe('finish'))
      if (cancel) dispose()
      else ack(false)
      await expect(result).rejects.toThrow()
      expect(sent.at(-1)?.op).toBe('abort')
      dispose()
    }
  })

  it('fails closed on unsupported Android WebView, denied reads, or oversized originals', async () => {
    const { actions, win, sent, port } = setup()
    const dispose = installAttachmentDownload(actions, win)
    const read = vi.fn(async () => { throw new Error('denied') })
    Object.assign(win, { dshAttachmentDownload: undefined })
    await expect(actions.save({ read }, 'download')).rejects.toThrow('unavailable')
    expect(read).not.toHaveBeenCalled()
    Object.assign(win, { dshAttachmentDownload: port })
    await expect(actions.save({ read }, 'download')).rejects.toThrow('denied')
    await expect(actions.save({ read: async () => ({ size: 209715201 }) as Blob }, 'download')).rejects.toThrow('200 MiB')
    expect(sent).toEqual([])
    dispose()
  })

  it('leaves desktop, browser, subframes, saveAs and URL-only sources alone', async () => {
    const { actions, win, previous, sent } = setup()
    const source = { read: async () => new Blob() }
    for (const other of [{ ...win, top: win }, { top: undefined }]) {
      if (!other.top) Object.assign(other, { top: other })
      const dispose = installAttachmentDownload(actions, other as Window)
      await actions.save(source, 'download')
      dispose()
    }
    actions.canSaveAs = true
    installAttachmentDownload(actions, win)
    await actions.save(source, 'download')
    actions.canSaveAs = false
    const dispose = installAttachmentDownload(actions, win)
    await actions.save(source, 'saveAs')
    await actions.save({}, 'download')
    dispose()
    expect(previous).toHaveBeenCalledTimes(5)
    expect(sent).toEqual([])
  })
})
