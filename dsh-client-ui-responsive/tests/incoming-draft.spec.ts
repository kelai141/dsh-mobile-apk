// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IncomingDraftConsumer, isTerminalRefreshFailure, isTerminalStatus, runBounded, type IncomingDraftFetch } from '../src/client/mobile/incoming-draft.ts'

function json(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    blob: async () => new Blob(['payload'], { type: 'image/png' }),
  }
}

describe('incoming request deadlines', () => {
  const item = { entryId: 'timeout-entry', targetSessionId: 'session-aaaaaaaa-1', requestId: 'timeout-request', origin: 'camera', state: 'received', name: 'a.txt', bytes: 1 }
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
  }
  function harness(fetchImpl: IncomingDraftFetch) {
    const attach = vi.fn(() => true), create = vi.fn(), release = vi.fn()
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => {}, retainSession: async () => release,
      createSession: create, openSession: vi.fn(), sessionScope: () => ({}),
      attachGenericFile: attach, notify: vi.fn(),
    })
    return { consumer, attach, create, release }
  }
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it.each(['fetch', 'json'] as const)('releases the busy latch after unresolved list %s and retries on the next tick', async stage => {
    const late = deferred<ReturnType<typeof json>>()
    const body = deferred<unknown>()
    const fetchImpl = vi.fn<IncomingDraftFetch>()
      .mockImplementationOnce(() => late.promise)
      .mockResolvedValue(json({ items: [] }))
    const { consumer, attach, create } = harness(fetchImpl)
    const first = consumer.poll()
    await vi.advanceTimersByTimeAsync(stage === 'json' ? 3000 : 3999)
    if (stage === 'json') {
      late.resolve({ ...json({}), json: () => body.promise })
      await vi.advanceTimersByTimeAsync(999)
    }
    await consumer.poll() // Still in flight: do not overlap list requests.
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await first
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await consumer.poll()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store' })
    late.resolve(json({ items: [item] })); body.resolve({ items: [item] })
    await vi.advanceTimersByTimeAsync(0)
    expect(attach).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['claim-fetch', 'claim-json', 'content-fetch', 'content-blob'] as const)('retains the original %s beyond four seconds without replaying claim or marking content removed', async stage => {
    const late = deferred<ReturnType<typeof json>>()
    const body = deferred<unknown>()
    const blob = deferred<Blob>()
    let blocked = false
    const fetchImpl = vi.fn<IncomingDraftFetch>(async path => {
      if (path.endsWith('/claim')) {
        if (stage.startsWith('claim') && !blocked) {
          blocked = true
          return late.promise
        }
        return json({ ok: true, ticket: 'timeout-ticket', name: 'a.txt' })
      }
      if (path.includes('/content?')) {
        if (stage.startsWith('content') && !blocked) { blocked = true; return late.promise }
        return json({})
      }
      if (path.endsWith('/complete')) return json({ ok: true })
      return json({ items: [item, item] })
    })
    const { consumer, attach, create, release } = harness(fetchImpl)
    const first = consumer.poll()
    await vi.advanceTimersByTimeAsync(0)
    const blockedCall = fetchImpl.mock.calls.at(-1)!
    if (stage.startsWith('content')) expect(blockedCall[1]?.signal?.aborted).toBe(false)
    else expect(blockedCall[1]?.signal).toBeUndefined()
    if (stage.endsWith('json') || stage.endsWith('blob')) {
      await vi.advanceTimersByTimeAsync(3000)
      late.resolve({ ...json({}), json: () => body.promise, blob: () => blob.promise })
      await vi.advanceTimersByTimeAsync(999)
    } else await vi.advanceTimersByTimeAsync(3999)
    expect(attach).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await consumer.poll()
    expect(release).not.toHaveBeenCalled()
    expect(attach).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls.filter(([path]) => path.endsWith('/claim'))).toHaveLength(1)
    expect(fetchImpl.mock.calls.filter(([path]) => path.endsWith('/complete'))).toHaveLength(0)
    late.resolve(json({ ok: true, ticket: 'late-ticket', name: 'a.txt' }))
    body.resolve({ ok: true, ticket: 'late-ticket', name: 'a.txt' }); blob.resolve(new Blob(['late']))
    await vi.advanceTimersByTimeAsync(0)
    await first
    expect(attach).toHaveBeenCalledOnce(); expect(release).toHaveBeenCalledOnce()
    await consumer.poll()
    expect(attach).toHaveBeenCalledOnce(); expect(create).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['fetch', 'json'] as const)('admits a later batch while an earlier claim %s is pending, without replay', async stage => {
    const slow = deferred<void>()
    const later = { ...item, entryId: 'later', requestId: 'request-later', targetSessionId: 'session-bbbbbbbb-2' }
    const claims: string[] = [], completions: string[] = []
    let items = [item]
    const { consumer, attach, release } = harness(async (path, init) => {
      if (path.endsWith('/claim')) {
        const { entryId } = JSON.parse(String(init?.body))
        claims.push(entryId)
        const body = { ok: true, ticket: entryId, name: entryId + '.txt' }
        if (entryId === item.entryId) {
          if (stage === 'json') return { ...json({}), json: async () => { await slow.promise; return body } }
          await slow.promise
        }
        return json(body)
      }
      if (path.endsWith('/complete')) completions.push(JSON.parse(String(init?.body)).ticket)
      return path.endsWith('/file-incoming') ? json({ items }) : json({})
    })
    const first = consumer.poll()
    await vi.advanceTimersByTimeAsync(4000)
    items = [item, later]
    await consumer.poll()
    expect(claims).toEqual([item.entryId, later.entryId])
    expect(completions).toEqual([later.entryId])
    expect(attach).toHaveBeenCalledWith(later.targetSessionId, expect.any(File))
    expect(release).toHaveBeenCalledOnce()

    slow.resolve()
    await first
    await consumer.poll()
    expect(claims).toHaveLength(2)
    expect(completions).toEqual([later.entryId, item.entryId])
    expect(attach).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenCalledTimes(2)
  })

  it('shares the four hydration slots across polls and never overlaps a completion for the same ticket', async () => {
    const gate = deferred<void>()
    const claims: string[] = [], completions: string[] = []
    let count = 1
    const { consumer, attach } = harness(async (path, init) => {
      if (path.endsWith('/file-incoming')) {
        return json({ items: Array.from({ length: count }, (_, i) => ({ ...item, entryId: 'id-' + i, requestId: 'request-' + i })) })
      }
      if (path.endsWith('/claim')) {
        const { entryId } = JSON.parse(String(init?.body))
        claims.push(entryId)
        return json({ ok: true, ticket: entryId, name: 'a.txt' })
      }
      if (path.endsWith('/complete')) {
        completions.push(JSON.parse(String(init?.body)).ticket)
        await gate.promise
      }
      return json({})
    })
    const first = consumer.poll()
    await vi.advanceTimersByTimeAsync(0)
    count = 6
    const second = consumer.poll()
    await vi.advanceTimersByTimeAsync(0)
    expect(claims).toEqual(['id-0', 'id-1', 'id-2', 'id-3'])
    expect(completions).toEqual(claims)
    gate.resolve()
    await Promise.all([first, second])
    expect(attach).toHaveBeenCalledTimes(6)
    expect(new Set(claims).size).toBe(6)
    expect(completions).toHaveLength(6)
  })

  it('settles an unrelated fifth ticket after four old confirmations time out even if their transports ignore abort', async () => {
    const old = deferred<void>()
    const claims: string[] = [], completions: string[] = [], settled: string[] = []
    let count = 4
    const { consumer, attach } = harness(async (path, init) => {
      if (path.endsWith('/file-incoming')) return json({
        items: Array.from({ length: count }, (_, i) => ({ ...item, entryId: 'ack-' + i, requestId: 'request-' + i })),
      })
      if (path.endsWith('/claim')) {
        const { entryId } = JSON.parse(String(init?.body))
        claims.push(entryId)
        return json({ ok: true, ticket: entryId, name: 'a.txt' })
      }
      if (path.endsWith('/complete')) {
        const { ticket } = JSON.parse(String(init?.body))
        completions.push(ticket)
        if (ticket !== 'ack-4') await old.promise
        settled.push(ticket)
      }
      return json({})
    })
    try {
      const initial = consumer.poll()
      await vi.advanceTimersByTimeAsync(4000)
      await initial
      expect(completions).toEqual(['ack-0', 'ack-1', 'ack-2', 'ack-3'])
      expect(settled).toEqual([])
      count = 5
      await consumer.poll()
      expect(attach).toHaveBeenCalledTimes(5)
      expect(settled).toEqual(['ack-4'])
      await consumer.poll()
      expect(claims).toHaveLength(5)
      expect(completions).toEqual(claims)
    } finally {
      old.resolve()
      await vi.advanceTimersByTimeAsync(0)
    }
  })

  it('retains a legacy camera session before claim and through a competing share that retires the old main scope', async () => {
    const claimBarrier = deferred<void>()
    const A = 'session-aaaaaaaa-1', B = 'session-bbbbbbbb-2'
    const camera = { entryId: 'legacy-photo', sessionId: A, origin: 'camera', state: 'session-created', name: 'photo.jpg', bytes: 4 }
    const external = { entryId: 'external-share', origin: 'external', state: 'received', name: 'other.txt', bytes: 1 }
    let main = A, share = false, retainedA = 0
    const attached: string[][] = [], finishes: string[][] = [], open: string[] = [], release = vi.fn()
    const scope = (id: string) => id === main || (id === A && retainedA > 0) ? {} : undefined
    const consumer = new IncomingDraftConsumer(async (path, init) => {
      if (path.endsWith('/file-incoming')) return json({ items: share ? [camera, external] : [camera] })
      if (path.endsWith('/claim')) {
        const { sessionId, entryId } = JSON.parse(String(init?.body))
        expect(sessionId).toBe(entryId === camera.entryId ? A : B)
        if (entryId === camera.entryId) await claimBarrier.promise
        return json({ ok: true, ticket: entryId, name: entryId })
      }
      if (path.endsWith('/complete')) {
        const { ticket, outcome } = JSON.parse(String(init?.body))
        finishes.push([ticket, outcome])
      }
      return json({})
    }, {
      refreshSessions: async () => {},
      retainSession: async (id) => {
        expect(id).toBe(A)
        retainedA++
        return () => { retainedA--; release() }
      },
      createSession: async () => B,
      openSession: id => { main = id; open.push(id); document.documentElement.setAttribute('data-dsh-session-id', id) },
      sessionScope: scope,
      attachGenericFile: (id, file) => { if (!scope(id)) return false; attached.push([id, file.name]); return true },
      notify: vi.fn(),
    })
    document.documentElement.setAttribute('data-dsh-session-id', A)
    ;(window as any).androidBridge = { incomingWorkspacePath: () => '/temp' }
    try {
      const first = consumer.poll()
      await vi.advanceTimersByTimeAsync(0)
      share = true
      await consumer.poll()
      expect(open).toEqual([B])
      expect(attached).toEqual([[B, external.entryId]])
      claimBarrier.resolve()
      await first
      expect(attached).toEqual([[B, external.entryId], [A, camera.entryId]])
      expect(finishes).toEqual([[external.entryId, 'draft-ready'], [camera.entryId, 'draft-ready']])
      expect(release).toHaveBeenCalledOnce()
      expect(retainedA).toBe(0)
    } finally {
      claimBarrier.resolve()
      document.documentElement.removeAttribute('data-dsh-session-id')
      delete (window as any).androidBridge
    }
  })

  it.each(['abort-aware', 'ignores-abort'])('does not overlap a slow completion (%s)', async transport => {
    const late = deferred<ReturnType<typeof json>>()
    let confirmations = 0
    const fetchImpl = vi.fn<IncomingDraftFetch>(async (path, init) => {
      if (path.endsWith('/claim')) return json({ ok: true, ticket: 'ack-timeout-ticket', name: 'a.txt' })
      if (path.includes('/content?')) return json({})
      if (path.endsWith('/complete') && ++confirmations === 1) {
        if (transport === 'ignores-abort') return late.promise
        return new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => reject(Error('aborted')), { once: true }))
      }
      return json({ items: [item] })
    })
    const { consumer, attach } = harness(fetchImpl)
    const first = consumer.poll()
    await vi.advanceTimersByTimeAsync(4000); await first
    await consumer.poll()
    expect(confirmations).toBe(transport === 'ignores-abort' ? 1 : 2)
    late.resolve(json({ ok: true })); await vi.advanceTimersByTimeAsync(0)
    await consumer.poll()
    expect(confirmations).toBe(transport === 'ignores-abort' ? 1 : 2)
    expect(attach).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls.filter(([path]) => path.endsWith('/claim'))).toHaveLength(1)
  })

  it('camera A still receives its own photo after external share opens B during a slow claim', async () => {
    const body = deferred<void>()
    const A = 'session-aaaaaaaa-1', B = 'session-bbbbbbbb-2'
    const camera = { ...item, targetSessionId: A, requestId: 'capture-A', mediaType: 'image/jpeg' }
    const external = { entryId: 'external', origin: 'external', state: 'received', bytes: 3, name: 'other.txt' }
    let shared = false
    const opens: string[] = [], attached: string[][] = [], claims: string[][] = []
    const consumer = new IncomingDraftConsumer(async (path, init) => {
      if (path.endsWith('/file-incoming')) return json({ items: shared ? [camera, external] : [camera] })
      if (path.endsWith('/claim')) {
        const { sessionId, entryId } = JSON.parse(String(init?.body))
        claims.push([sessionId, entryId])
        return { ...json({}), json: async () => {
          if (entryId === camera.entryId) await body.promise
          return { ok: true, ticket: entryId, name: entryId + '.bin' }
        } }
      }
      return json({})
    }, { refreshSessions: async () => {}, retainSession: async () => () => {}, createSession: async () => B,
      openSession: id => { opens.push(id); document.documentElement.setAttribute('data-dsh-session-id', id) },
      sessionScope: () => ({}), attachGenericFile: (id, file) => { attached.push([id, file.name]); return true }, notify: vi.fn() })
    document.documentElement.setAttribute('data-dsh-session-id', A)
    ;(window as any).androidBridge = { incomingWorkspacePath: () => '/temp' }
    try {
      const first = consumer.poll(); await vi.advanceTimersByTimeAsync(0)
      shared = true; await consumer.poll()
      expect(attached).toEqual([[B, 'external.bin']])
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1)
      body.resolve(); await first; await consumer.poll()
      expect(attached).toEqual([[B, 'external.bin'], [A, camera.entryId + '.bin']])
      expect(claims).toEqual([[A, camera.entryId], [B, 'external']]); expect(opens).toEqual([B])
    } finally { document.documentElement.removeAttribute('data-dsh-session-id'); delete (window as any).androidBridge }
  })

})

describe('IncomingDraftConsumer', () => {
  it('retries a lost completion acknowledgement without a second attachment admission', async () => {
    const item = { entryId: 'ack-entry', targetSessionId: 'session-aaaaaaaa-1', requestId: 'ack-request-1', origin: 'camera', state: 'received', name: 'a.txt', bytes: 1 }
    const attach = vi.fn(() => true)
    let completed = 0
    const fetchImpl = vi.fn<IncomingDraftFetch>(async path => {
      if (path.endsWith('/claim')) return json({ ok: true, ticket: 'ack-ticket', name: 'a.txt' })
      if (path.includes('/content?')) return json({})
      if (path.endsWith('/complete')) { completed++; if (completed === 1) throw new Error('receipt lost'); return json({ ok: true }) }
      return json({ items: [item] })
    })
    const consumer = new IncomingDraftConsumer(fetchImpl, { refreshSessions: async () => {}, createSession: vi.fn(), openSession: vi.fn(), sessionScope: () => ({}), attachGenericFile: attach, notify: vi.fn() })
    await consumer.poll()
    await consumer.poll()
    expect(completed).toBe(2)
    expect(attach).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls.filter(call => call[0].endsWith('/claim'))).toHaveLength(1)
  })
  it('hidden consumer keeps exact overlay target A after navigation to B and ignores external entries', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.documentElement.setAttribute('data-dsh-session-id', 'session-bbbbbbbb-2')
    const attach = vi.fn((_id: string, _file: File) => true), open = vi.fn(), create = vi.fn(), release = vi.fn()
    const fetchImpl = vi.fn<IncomingDraftFetch>()
      .mockResolvedValueOnce(json({ items: [
        { entryId: 'target', targetSessionId: 'session-aaaaaaaa-1', requestId: 'request-1234', origin: 'camera', mediaType: 'image/png', state: 'received', name: 'image.png', bytes: 7 },
        { entryId: 'external', origin: 'external', state: 'received', name: 'other.txt', bytes: 4 },
      ] }))
      .mockResolvedValueOnce(json({ ok: true, ticket: 'ticket', name: 'image.png' }))
      .mockResolvedValueOnce(json({})).mockResolvedValueOnce(json({ ok: true }))
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => {}, createSession: create, openSession: open,
      retainSession: async () => release, sessionScope: id => id === 'session-aaaaaaaa-1' ? {} : undefined,
      attachGenericFile: attach, notify: vi.fn(),
    })
    try {
      await consumer.poll()
      expect(attach).toHaveBeenCalledWith('session-aaaaaaaa-1', expect.any(File))
      expect(attach.mock.calls[0]?.[1].type).toBe('image/png')
      expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body)).sessionId).toBe('session-aaaaaaaa-1')
      expect(open).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled(); expect(release).toHaveBeenCalledOnce()
    } finally { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }) }
  })

  it('notifies visible users once about valid uncertain camera holds, never claims or navigates for them', async () => {
    const valid = { requestId: 'camera-held-001', name: 'original.jpg', targetSessionId: 'session-aaaaaaaa-1' }
    const noTarget = { requestId: 'camera-held-002', name: 'welcome.jpg' }
    let holds: unknown[] = [
      valid, valid, null, { requestId: 'short', name: 'other.jpg' }, { ...valid, requestId: 'camera-held-invalid', name: '/private/secret.jpg' },
      { ...valid, requestId: 'camera-held-invalid-id', targetSessionId: 1 },
    ]
    const fetchImpl = vi.fn<IncomingDraftFetch>(async () => json({ items: [], cameraHolds: holds }))
    const create = vi.fn(), open = vi.fn(), attach = vi.fn(), retain = vi.fn()
    const events: CustomEvent[] = []
    const listener = (event: Event) => events.push(event as CustomEvent)
    const language = document.documentElement.lang
    document.documentElement.lang = 'zh-CN'
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    window.addEventListener('dsh:export-result', listener)
    try {
      const consumer = new IncomingDraftConsumer(fetchImpl, { refreshSessions: async () => {}, createSession: create, openSession: open,
        retainSession: retain, sessionScope: () => ({}), attachGenericFile: attach, notify: vi.fn() })
      await consumer.poll()
      expect(events).toHaveLength(0)
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      await consumer.poll()
      await consumer.poll()
      expect(events).toHaveLength(1)
      expect(events[0].detail).toMatchObject({ ok: false })
      expect(events[0].detail.detail).toContain('original.jpg')
      expect(events[0].detail.detail).toContain('.camera-v2')
      expect(events[0].detail.detail).not.toContain('secret.jpg')
      expect(events[0].detail.detail).not.toContain(valid.targetSessionId)
      holds = [valid, noTarget]
      document.documentElement.lang = 'en'
      await consumer.poll()
      expect(events).toHaveLength(2)
      expect(events[1].detail.detail).toContain('welcome.jpg')
      expect(events[1].detail.detail).not.toContain('original.jpg')
      expect(events[1].detail.detail).toContain('check')
      expect(create).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled()
      expect(attach).not.toHaveBeenCalled(); expect(retain).not.toHaveBeenCalled()
      expect(fetchImpl.mock.calls.every(([path]) => path === '/api/android/file-incoming')).toBe(true)
    } finally {
      window.removeEventListener('dsh:export-result', listener)
      document.documentElement.lang = language
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    }
  })

  it('missing fixed target never falls back to current or new session', async () => {
    const create = vi.fn(), attach = vi.fn()
    const fetchImpl = vi.fn<IncomingDraftFetch>().mockResolvedValue(json({ items: [
      { entryId: 'target', targetSessionId: 'session-aaaaaaaa-1', requestId: 'request-1234', origin: 'camera', state: 'received', name: 'a.txt', bytes: 1 },
    ] }))
    const consumer = new IncomingDraftConsumer(fetchImpl, { refreshSessions: async () => {}, createSession: create, openSession: vi.fn(), sessionScope: () => undefined, attachGenericFile: attach, notify: vi.fn() })
    await consumer.poll()
    expect(create).not.toHaveBeenCalled(); expect(attach).not.toHaveBeenCalled(); expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
  it('hydrates one server-created blank session with a generic file draft and no text prompt', async () => {
    const scope = {}
    const events: string[] = []
    const fetchImpl = vi.fn<IncomingDraftFetch>()
      .mockResolvedValueOnce(json({ items: [{
        entryId: 'opaque-entry', sessionId: 'session-abcdef12-1', state: 'session-created', name: 'picture.png', bytes: 7,
      }] }))
      .mockResolvedValueOnce(json({ ok: true, ticket: 'ticket-1', name: 'picture.png' }))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ ok: true, state: 'draft-ready' }))
    const attachGenericFile = vi.fn(() => true)
    const notify = vi.fn()
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => { events.push('refresh') },
      createSession: async () => 'session-created-unused',
      openSession: (sessionId) => { events.push('open:' + sessionId) },
      sessionScope: () => scope,
      attachGenericFile,
      notify,
    })

    await consumer.poll()

    expect(events).toEqual(['refresh', 'open:session-abcdef12-1'])
    expect(fetchImpl.mock.calls[1]?.[0]).toBe('/api/android/file-incoming/claim')
    expect(String(fetchImpl.mock.calls[1]?.[1]?.body)).toContain('opaque-entry')
    expect(String(fetchImpl.mock.calls[1]?.[1]?.body)).not.toContain('path')
    expect(fetchImpl.mock.calls[2]?.[0]).toBe('/api/android/file-incoming/content?ticket=ticket-1')
    expect(attachGenericFile).toHaveBeenCalledTimes(1)
    const file = attachGenericFile.mock.calls[0]?.[1]
    expect(file?.name).toBe('picture.png')
    expect(file?.type).toBe('application/octet-stream')
    expect(String(fetchImpl.mock.calls[3]?.[1]?.body)).toContain('draft-ready')
    expect(notify).not.toHaveBeenCalled()
  })

  it('作用域未绑定时不原地自旋：条目延到下一轮 poll，且不建新会话（issue #1413）', async () => {
    const scope = {}
    let scopeReads = 0
    const oneItem = { items: [{
      entryId: 'opaque-entry', sessionId: 'session-abcdef12-2', state: 'session-created', name: 'notes.txt', bytes: 3,
    }] }
    const fetchImpl = vi.fn<IncomingDraftFetch>()
      .mockResolvedValueOnce(json(oneItem))          // 第一轮：只有列表
      .mockResolvedValueOnce(json(oneItem))          // 第二轮：列表
      .mockResolvedValueOnce(json({ ok: true, ticket: 'ticket-2', name: 'notes.txt' }))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ ok: true, state: 'draft-ready' }))
    const openSession = vi.fn()
    const attachGenericFile = vi.fn(() => true)
    const createSession = vi.fn(async () => 'session-created-unused')
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => {},
      createSession,
      openSession,
      sessionScope: () => (++scopeReads > 1 ? scope : undefined),
      attachGenericFile,
      notify: vi.fn(),
    })

    await consumer.poll()
    // 第一轮：读到作用域缺失就返回 —— 不再自旋 100 次（旧实现最多 10s，期间整队列停摆）
    expect(scopeReads).toBe(1)
    expect(attachGenericFile).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls.some((c) => String(c[0]).includes('claim'))).toBe(false)
    // 也不得因为「作用域没绑」就去新建会话（那是 #1412 的空会话来源）
    expect(createSession).not.toHaveBeenCalled()

    // 第二轮：作用域就绪，条目照常完成
    await consumer.poll()
    expect(attachGenericFile).toHaveBeenCalledWith('session-abcdef12-2', expect.any(File))
  })

  it('uses the trusted incoming-workspace bridge to create a locally addressable blank Session', async () => {
    const previous = window.androidBridge
    window.androidBridge = { incomingWorkspacePath: () => '/data/user/0/example/incoming' }
    try {
      const scope = {}
      const fetchImpl = vi.fn<IncomingDraftFetch>()
        .mockResolvedValueOnce(json({ items: [{ entryId: 'received', state: 'received', name: 'report.pdf', bytes: 2 }] }))
        .mockResolvedValueOnce(json({ ok: true, ticket: 'ticket-received', name: 'report.pdf' }))
        .mockResolvedValueOnce(json({}))
        .mockResolvedValueOnce(json({ ok: true, state: 'draft-ready' }))
      const createSession = vi.fn(async () => 'session-created-0004')
      const refreshSessions = vi.fn(async () => {})
      const consumer = new IncomingDraftConsumer(fetchImpl, {
        refreshSessions,
        createSession,
        openSession: () => { throw new Error('navigation projection not ready') },
        sessionScope: () => scope,
        attachGenericFile: () => true,
        notify: vi.fn(),
      })

      await consumer.poll()

      expect(createSession).toHaveBeenCalledWith('/data/user/0/example/incoming')
      expect(refreshSessions).not.toHaveBeenCalled()
      expect(String(fetchImpl.mock.calls[1]?.[1]?.body)).toContain('session-created-0004')
    } finally {
      window.androidBridge = previous
    }
  })

  it('releases the ticket as removed when the composer refuses the draft', async () => {
    const scope = {}
    const fetchImpl = vi.fn<IncomingDraftFetch>()
      .mockResolvedValueOnce(json({ items: [{
        entryId: 'opaque-entry', sessionId: 'session-abcdef12-3', state: 'session-created', name: 'notes.txt', bytes: 3,
      }] }))
      .mockResolvedValueOnce(json({ ok: true, ticket: 'ticket-3', name: 'notes.txt' }))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ ok: true, state: 'removed' }))
    const notify = vi.fn()
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => {},
      createSession: async () => 'session-created-unused',
      openSession: vi.fn(),
      sessionScope: () => scope,
      attachGenericFile: () => false,
      notify,
    })

    await consumer.poll()

    expect(String(fetchImpl.mock.calls[3]?.[1]?.body)).toContain('removed')
    expect(notify).toHaveBeenCalledTimes(1)
  })

  // review C10：无 sessionId 的补建必须有限次——旧实现每次轮询都重试，claim 持续失败时会
  // 反复新建 workspace/session。封顶后停止自动补建，并通过已建会话的 scope 提示一次。
  it('caps repeated hydration attempts and notifies once instead of looping forever', async () => {
    const previous = window.androidBridge
    window.androidBridge = { incomingWorkspacePath: () => '/data/user/0/example/incoming' }
    try {
      const scope = {}
      const fetchImpl = vi.fn<IncomingDraftFetch>(async (input: string) => {
        if (input === '/api/android/file-incoming') {
          return json({ items: [{ entryId: 'stuck', state: 'received', name: 'stuck.bin', bytes: 1 }] })
        }
        // claim/content/complete 永远失败：会话已建但草稿拿不到。
        return json({ ok: false, error: 'incoming entry not found' }, 404)
      })
      const createSession = vi.fn(async () => 'session-created-9999')
      const notify = vi.fn()
      const consumer = new IncomingDraftConsumer(fetchImpl, {
        refreshSessions: async () => {},
        createSession,
        openSession: vi.fn(),
        sessionScope: () => scope,
        attachGenericFile: () => true,
        notify,
      })

      for (let i = 0; i < 8; i += 1) await consumer.poll()

      expect(createSession).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify.mock.calls[0]?.[1]).toContain('停止自动重试')
      expect(document.documentElement.getAttribute('data-dsh-incoming-draft-poll')).toBe('exhausted')
    } finally {
      window.androidBridge = previous
    }
  })
})

// ── 0.14.1 批 9（§3.3 S3-21）：拿不到临时工作区时不得静默丢弃 ──────────────────
describe('来件草稿的工作区不可用回执（S3-21）', () => {
  it('拿不到工作区路径时给出用户可见回执，且只给一次', async () => {
    const events: CustomEvent[] = []
    const listener = (e: Event): void => { events.push(e as CustomEvent) }
    window.addEventListener('dsh:export-result', listener)
    window.androidBridge = { incomingWorkspacePath: () => '' } as never
    const fetchImpl = vi.fn<IncomingDraftFetch>().mockResolvedValue(json({ items: [{
      entryId: 'opaque-entry', state: 'received', name: 'photo.jpg', bytes: 11,
    }] }))
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => {},
      createSession: async () => 'unused',
      openSession: () => {},
      sessionScope: () => ({}),
      attachGenericFile: () => true,
      notify: () => {},
    })

    await consumer.poll()
    // 旧实现：`if (cwd === '') return` —— 用户的分享就此消失，屏上什么都没有。
    expect(events.length, '必须给出一次可见回执').toBe(1)
    expect(String(events[0].detail.title)).toContain('分享进来的文件')
    expect(String(events[0].detail.detail)).toContain('重新分享')
    // 再轮询一次不得刷屏（同一 entryId 只提示一次）。
    await consumer.poll()
    expect(events.length, '同一文件只提示一次').toBe(1)
    window.removeEventListener('dsh:export-result', listener)
  })
})

describe('issue #1413 有界并发与队列积压', () => {
  it('runBounded 的并发不超过上限，且单条失败不影响同批其它条目', async () => {
    let inFlight = 0
    let peak = 0
    const done: number[] = []
    await runBounded([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 1))
      inFlight -= 1
      if (n === 2) throw new Error('single item failed')
      done.push(n)
    })
    expect(peak).toBeLessThanOrEqual(3)
    expect(peak).toBeGreaterThan(1)
    // 失败的那一条不吞掉其它条目
    expect(done).toEqual([1, 3, 4, 5, 6, 7, 8])
  })

  it('队列积压时新条目仍能投递：慢条目不阻塞同批的其它条目', async () => {
    const scope = {}
    let releaseSlow: () => void = () => {}
    const slowGate = new Promise<void>((r) => { releaseSlow = r })
    const attached: string[] = []
    const fetchImpl = vi.fn<IncomingDraftFetch>(async (url, init) => {
      const target = String(url)
      if (target === '/api/android/file-incoming') {
        return json({ items: [
          { entryId: 'slow', sessionId: 'session-slow-0001', state: 'session-created', name: 'slow.bin', bytes: 1 },
          { entryId: 'fast', sessionId: 'session-fast-0002', state: 'session-created', name: 'fast.bin', bytes: 1 },
        ] })
      }
      if (target === '/api/android/file-incoming/claim') {
        const body = String(init?.body ?? '')
        if (body.includes('slow')) { await slowGate; return json({ ok: true, ticket: 't-slow', name: 'slow.bin' }) }
        return json({ ok: true, ticket: 't-fast', name: 'fast.bin' })
      }
      if (target.startsWith('/api/android/file-incoming/content')) return json({})
      return json({ ok: true, state: 'draft-ready' })
    })
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => {},
      createSession: async () => 'session-created-unused',
      openSession: () => {},
      sessionScope: () => scope,
      attachGenericFile: (_sessionId, file) => { attached.push(file.name); return true },
      notify: vi.fn(),
    })

    const polled = consumer.poll()
    // 慢条目还卡在 claim 上时，快条目必须已经投递完成
    await vi.waitFor(() => { expect(attached).toContain('fast.bin') }, { timeout: 2000 })
    expect(attached).not.toContain('slow.bin')
    releaseSlow()
    await polled
    expect(attached).toContain('slow.bin')
  })
})

describe('issue #1412 刷新失败不得丢掉 sessionId', () => {
  it('isTerminalStatus：只有 4xx（除 408/429）算终态，5xx/缺省算可重试', () => {
    expect(isTerminalStatus(403)).toBe(true)
    expect(isTerminalStatus(404)).toBe(true)
    expect(isTerminalStatus(400)).toBe(true)
    expect(isTerminalStatus(401)).toBe(true)
    expect(isTerminalStatus(408)).toBe(false)
    expect(isTerminalStatus(429)).toBe(false)
    expect(isTerminalStatus(500)).toBe(false)
    expect(isTerminalStatus(503)).toBe(false)
    expect(isTerminalStatus(undefined)).toBe(false)
  })

  it('isTerminalRefreshFailure：网络失败与超时都可重试，只有带 4xx 的错误才判死', () => {
    expect(isTerminalRefreshFailure(new Error('Failed to fetch'))).toBe(false)
    expect(isTerminalRefreshFailure(new TypeError('network'))).toBe(false)
    expect(isTerminalRefreshFailure({ status: 503 })).toBe(false)
    expect(isTerminalRefreshFailure({ statusCode: 403 })).toBe(true)
  })

  it('网络失败时保留条目自带的 sessionId，且**不**新建会话（一次分享不得产生空会话）', async () => {
    const scope = {}
    const oneItem = { items: [{
      entryId: 'e1', sessionId: 'session-original-01', state: 'session-created', name: 'a.txt', bytes: 1,
    }] }
    const fetchImpl = vi.fn<IncomingDraftFetch>()
      .mockResolvedValueOnce(json(oneItem))
      .mockResolvedValueOnce(json(oneItem))
      .mockResolvedValueOnce(json({ ok: true, ticket: 't1', name: 'a.txt' }))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ ok: true, state: 'draft-ready' }))
    let refreshCalls = 0
    const createSession = vi.fn(async () => 'session-created-unused')
    const attached: string[] = []
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => { refreshCalls += 1; if (refreshCalls === 1) throw new Error('Failed to fetch') },
      createSession,
      openSession: () => {},
      sessionScope: () => scope,
      attachGenericFile: (sessionId) => { attached.push(String(sessionId)); return true },
      notify: vi.fn(),
    })

    await consumer.poll()
    // 第一轮：刷新网络失败 → 保留原 id、直接延后，不建新会话
    expect(createSession).not.toHaveBeenCalled()
    expect(attached).toEqual([])

    await consumer.poll()
    // 第二轮：刷新成功 → 用**原 id** 投递，仍不建新会话
    expect(createSession).not.toHaveBeenCalled()
    expect(attached).toEqual(['session-original-01'])
  })

  it('服务端明确拒绝（403）时才算 id 已死，走新建会话分支', async () => {
    const previous = window.androidBridge
    window.androidBridge = { incomingWorkspacePath: () => '/data/user/0/example/incoming' }
    try {
      const scope = {}
      const fetchImpl = vi.fn<IncomingDraftFetch>()
        .mockResolvedValueOnce(json({ items: [{
          entryId: 'e2', sessionId: 'session-dead-0002', state: 'session-created', name: 'b.txt', bytes: 1,
        }] }))
        .mockResolvedValueOnce(json({ ok: true, ticket: 't2', name: 'b.txt' }))
        .mockResolvedValueOnce(json({}))
        .mockResolvedValueOnce(json({ ok: true, state: 'draft-ready' }))
      const createSession = vi.fn(async () => 'session-created-0003')
      const consumer = new IncomingDraftConsumer(fetchImpl, {
        refreshSessions: async () => { throw Object.assign(new Error('forbidden'), { status: 403 }) },
        createSession,
        openSession: () => {},
        sessionScope: () => scope,
        attachGenericFile: () => true,
        notify: vi.fn(),
      })

      await consumer.poll()
      expect(createSession).toHaveBeenCalledTimes(1)
    } finally {
      window.androidBridge = previous
    }
  })
})
// issue #1570：`exhaustedFor()` 原先在 hydrate **最开头**无条件 +1，而 hydrate 有三条
// **非失败**出口（session-refresh-deferred / scope-deferred / createSession 暂不可用）。
// 冷启动时 sessionScope 前几拍常是 undefined，于是 5 拍 x 4000ms = 20s 就把条目判死，
// 第 6 拍起直接 return 永不再试 —— 用户分享的文件在冷启动第 21 秒后彻底消失。
// 判据：只有**真正发起 createSession / claim 并失败**才消耗预算；scope 未就绪不算。
describe('issue #1570 冷启动 scope 未就绪不得消耗重试预算', () => {
  const item = { entryId: 'scope-late', sessionId: 'session-cold-0001', state: 'session-created', name: 'a.txt', bytes: 1 }

  it('sessionScope 连续 8 拍 undefined：不得判 exhausted，且 scope 就绪后仍能投递', async () => {
    let scopeReady = false
    const attach = vi.fn(() => true)
    const fetchImpl = vi.fn<IncomingDraftFetch>(async (path: string) => {
      if (path === '/api/android/file-incoming') return json({ items: [item] })
      if (path.endsWith('/claim')) return json({ ok: true, ticket: 't-late', name: 'a.txt' })
      if (path.includes('/content?')) return json({})
      return json({ ok: true, state: 'draft-ready' })
    })
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => {},
      createSession: async () => 'unused',
      openSession: () => {},
      // 冷启动：前 8 拍作用域还没绑上（旧实现到第 5 拍就判死）。
      sessionScope: id => (scopeReady && id === 'session-cold-0001' ? {} : undefined),
      attachGenericFile: attach,
      notify: vi.fn(),
    })

    for (let i = 0; i < 8; i += 1) {
      await consumer.poll()
      expect(document.documentElement.getAttribute('data-dsh-incoming-draft-poll'), '第 ' + String(i + 1) + ' 拍不得判死')
        .not.toBe('exhausted')
    }
    expect(attach).not.toHaveBeenCalled()

    // 第 9 拍作用域绑定完成：条目必须仍能投递（预算没被 scope-deferred 吃掉）。
    scopeReady = true
    await consumer.poll()
    expect(attach).toHaveBeenCalledWith('session-cold-0001', expect.any(File))
  })

  it('负控（必须红）：真正 claim 且持续失败时仍必须耗尽预算并停手', async () => {
    const attach = vi.fn(() => true)
    const createSession = vi.fn(async () => 'session-created-9999')
    const fetchImpl = vi.fn<IncomingDraftFetch>(async (path: string) => {
      if (path === '/api/android/file-incoming') {
        return json({ items: [{ entryId: 'claim-stuck', sessionId: 'session-cold-0002', state: 'session-created', name: 'b.txt', bytes: 1 }] })
      }
      return json({ ok: false, error: 'incoming entry not found' }, 404)
    })
    const consumer = new IncomingDraftConsumer(fetchImpl, {
      refreshSessions: async () => {},
      createSession,
      openSession: () => {},
      sessionScope: () => ({}),
      attachGenericFile: attach,
      notify: vi.fn(),
    })

    for (let i = 0; i < 8; i += 1) await consumer.poll()

    const claims = fetchImpl.mock.calls.filter(call => String(call[0]).endsWith('/claim'))
    expect(claims.length, '封顶后不得再无休止 claim').toBeLessThanOrEqual(5)
    expect(claims.length).toBeGreaterThan(0)
    expect(document.documentElement.getAttribute('data-dsh-incoming-draft-poll')).toBe('exhausted')
  })

  it('没有会话可挂时「已停止重试」仍必须可见（不得因为 scope 缺失就静默）', async () => {
    const events: CustomEvent[] = []
    const listener = (e: Event): void => { events.push(e as CustomEvent) }
    window.addEventListener('dsh:export-result', listener)
    try {
      const fetchImpl = vi.fn<IncomingDraftFetch>(async (path: string) => {
        if (path === '/api/android/file-incoming') {
          return json({ items: [{ entryId: 'no-scope', sessionId: 'session-gone-0003', state: 'session-created', name: 'c.txt', bytes: 1 }] })
        }
        return json({ ok: false, error: 'gone' }, 404)
      })
      const notify = vi.fn()
      const consumer = new IncomingDraftConsumer(fetchImpl, {
        refreshSessions: async () => {},
        createSession: async () => 'unused',
        openSession: () => {},
        // 会话级通知挂不上去（scope 永远拿不到）。
        sessionScope: () => undefined,
        attachGenericFile: () => true,
        notify,
      })
      // 作用域有独立上限（MAX_SCOPE_DEFERRALS = 30 拍）；打到该上限才会收敛并提示。
      for (let i = 0; i < 40; i += 1) await consumer.poll()
      expect(notify, '会话挂不上时不得假装已经提示过（通知打给了不存在的 scope）').not.toHaveBeenCalled()
      expect(events.length, '没有 scope 时必须走全局可见结果通道').toBe(1)
      expect(String(events[0]?.detail?.detail ?? ''), '必须说清已停止自动重试').toContain('停止自动重试')
    } finally {
      window.removeEventListener('dsh:export-result', listener)
    }
  })
})
