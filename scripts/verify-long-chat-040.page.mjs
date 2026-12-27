// CDP 持有这个闭包的 objectId。只操作本次绑定的会话，不装页面全局、不改原型、不生成聊天 DOM。
export function pageProbe({ id, rounds, frames, chunks, paceMs, text: expectedInput }) {
  const now = () => performance.now()
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const painted = async () => { await frame(); await frame() }
  const check = (ok, code) => { if (!ok) throw Error('LC040:' + code) }
  const rootSelector = '[data-conversation-session="' + id + '"]'
  const editorSelector = '[data-composer-input][contenteditable="true"]'
  const assistant = '[data-chat-flow-kind="assistant-step"]'
  const marker = 'LC040Z' + String(rounds).padStart(5, '0')
  let root, scroll, session, editor
  const abort = new AbortController()
  let hidden = false
  document.addEventListener('visibilitychange', () => { hidden ||= document.hidden }, { signal: abort.signal })
  function active() {
    check(!hidden && document.visibilityState === 'visible' && document.hasFocus(), 'background')
    check(!abort.signal.aborted, 'disposed')
    if (root) check(root.isConnected && root.matches(rootSelector) && scroll.isConnected, 'session-changed')
  }
  async function until(fn, code, timeout = 15000) {
    const start = now()
    do {
      active()
      const result = fn()
      if (result) return result
      await frame()
    } while (now() - start < timeout)
    check(false, code)
  }
  // 上游 ScopeBindingProvider 的 hooks.session 就是装配器消费的 Controller。
  // 只沿已核验的合成会话节点向上查找。私有布局变化时显式失败。
  function findSession(row) {
    const key = Object.keys(row).find(name => name.startsWith('__reactFiber$'))
    for (let fiber = row[key]; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps
      for (const binding of [props?.binding, props?.value]) {
        if (binding?.key !== id || binding.props?.sessionId !== id) continue
        const owner = binding.hooks?.session
        if (owner?.getSnapshot?.().sessionId === id && owner.eventSource) return owner
      }
    }
    check(false, 'session-binding-unavailable')
  }
  const visible = el => {
    if (!el || !el.getClientRects().length) return false
    const box = el.getBoundingClientRect()
    return box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth &&
      box.width > 0 && box.height > 0 && getComputedStyle(el).visibility === 'visible'
  }
  function snap() {
    active()
    check(!document.querySelector('#root[inert], [role="dialog"][aria-modal="true"]'), 'dialog-blocking')
    const entries = session.eventSource.getSnapshot().entries
    const turns = entries.filter(row => row.event.type === 'turn/start').map(row => row.event.data.turn)
    const dom = [...scroll.querySelectorAll('[data-chat-turn]')]
    const mounted = new Set(dom.map(node => Number(node.dataset.chatTurn)).filter(Number.isInteger))
    const replies = [...scroll.querySelectorAll(assistant)]
    const first = turns[0], last = turns.at(-1)
    const status = session.getSnapshot()
    check(status.sessionId === id && status.openState === 'open' && status.historyLoadStatus !== 'error', 'history-error')
    check(turns.every((turn, index) => turn === first + index), 'noncontiguous-window')
    return { first, last, loadedTurns: turns.length, loadedMessages: entries.filter(row =>
        ['user/message', 'assistant/message'].includes(row.event.type)).length,
      hasMore: status.hasMore, mountedTurns: mounted.size, rows: dom.length, replies: replies.length,
      elements: scroll.querySelectorAll('*').length, height: scroll.scrollHeight, viewport: scroll.clientHeight,
      top: scroll.scrollTop, code: scroll.querySelectorAll('pre').length,
      visibleReplies: replies.filter(visible).length, tail: replies.at(-1)?.textContent.includes(marker) === true }
  }
  async function open() {
    let start, attempts = 0
    const requested = now()
    await until(() => {
      if (document.querySelector(rootSelector)) return true
      if (attempts && now() - start < 250) return false
      start = now()
      attempts++
      return window.__dshOpenSession(id) === true
    }, 'open-route', 30000)
    await until(() => {
      const body = document.querySelector(rootSelector)
      const area = body?.querySelector('[data-conversation-scroll]')
      const reply = area?.querySelectorAll(assistant)
      return visible(area) && visible(body.querySelector(editorSelector)) &&
        reply.length && reply[reply.length - 1].textContent.includes(marker) && visible(reply[reply.length - 1])
    }, 'open-render', 60000)
    await painted()
    const end = now()
    root = document.querySelector(rootSelector)
    scroll = root.querySelector('[data-conversation-scroll]')
    session = findSession(scroll.querySelector(assistant))
    check(typeof session.acceptEventChange === 'function' && typeof session.handleRunning === 'function', 'session-api')
    const openedWindow = snap()
    return { firstOpenMs: end - start, includingReadinessMs: end - requested, attempts, window: openedWindow }
  }
  async function calibration() {
    const gaps = []
    let previous = await frame()
    while (gaps.length < 60) {
      active()
      const ts = await frame()
      gaps.push(ts - previous)
      previous = ts
    }
    return gaps
  }
  let gesture
  function touchStart() {
    active()
    const bounds = scroll.getBoundingClientRect()
    const bottom = Math.min(innerHeight, bounds.bottom, root.querySelector('[data-composer-seat]').getBoundingClientRect().top)
    const top = Math.max(0, bounds.top)
    const x = bounds.left + bounds.width * 0.42
    const y = top + (bottom - top) * 0.24
    check(bottom - top > 85 && scroll.contains(document.elementFromPoint(x, y)), 'chat-occluded')
    gesture = { before: scroll.scrollTop, trusted: false }
    scroll.addEventListener('touchstart', e => { gesture.trusted = e.isTrusted }, { passive: true, capture: true,
      once: true, signal: abort.signal })
    return { x, y, distance: (bottom - top) * 0.52 }
  }
  async function touchEnd() {
    await until(() => gesture.trusted && scroll.scrollTop < gesture.before - 15, 'touch-no-scroll', 4000)
    let previous, settled = 0
    await until(() => {
      settled = scroll.scrollTop === previous ? settled + 1 : 0
      previous = scroll.scrollTop
      return settled >= 4
    }, 'touch-unsettled', 5000)
    return { ...gesture, after: scroll.scrollTop }
  }
  // 沿真实滚动容器往返。每次写入都取相邻 rAF，含方向转折、长任务与最后一帧。
  async function sweep() {
    const gaps = []
    const distance = Math.min(scroll.clientHeight * 4, (scroll.scrollHeight - scroll.clientHeight) * 0.55)
    check(distance > scroll.clientHeight, 'no-scroll-range')
    scroll.scrollTop = scroll.scrollHeight
    await painted()
    const floor = scroll.scrollTop
    let ts = await frame(), previous = floor, up = 0, down = 0, moved = 0
    for (let i = 1; i <= frames; i++) {
      active()
      scroll.scrollTop = floor - distance * (1 - Math.abs(2 * i / frames - 1))
      const t = await frame()
      gaps.push(t - ts)
      ts = t
      const top = scroll.scrollTop
      if (previous !== top) moved++
      up += Math.max(0, previous - top)
      down += Math.max(0, top - previous)
      previous = top
    }
    return { gaps, up, down, moved, distance, window: snap() }
  }
  // 只靠近历史边缘，禁止手调 loadOlder/consumeOlder 冒充自动预加载。
  async function preload() {
    const before = snap()
    const edge = scroll.querySelector('[data-chat-history]')
    check(before.hasMore && edge, 'history-edge')
    const firstSeq = session.eventSource.getSnapshot().entries[0].event.seq
    const phases = []
    const started = now()
    const note = () => {
      const status = session.getSnapshot().historyLoadStatus
      if (phases.at(-1)?.status !== status) phases.push({ status, atMs: now() - started, top: scroll.scrollTop })
    }
    const stop = session.subscribe(note)
    try {
      note()
      const target = Math.max(1, scroll.clientHeight * 0.7)
      const from = scroll.scrollTop
      let crossedAt
      const gaps = []
      let ts = await frame()
      const recordFrame = async () => {
        const t = await frame()
        gaps.push(t - ts)
        ts = t
      }
      for (let i = 1; i <= 36; i++) {
        active()
        scroll.scrollTop = from + (target - from) * i / 36
        if (!crossedAt && edge.getBoundingClientRect().bottom >=
            scroll.getBoundingClientRect().top - 2 * scroll.clientHeight) crossedAt = now()
        await recordFrame()
        if (session.eventSource.getSnapshot().entries[0]?.event.seq < firstSeq) break
      }
      while (session.eventSource.getSnapshot().entries[0]?.event.seq >= firstSeq ||
          session.getSnapshot().historyLoadStatus !== 'idle') {
        active()
        check(session.getSnapshot().historyLoadStatus !== 'error', 'preload-error')
        check(now() - started < 15000, 'preload-no-prepend')
        await recordFrame()
      }
      await recordFrame()
      await recordFrame()
      const after = snap()
      const latency = now() - (crossedAt ?? started)
      const loaded = after.first < before.first
      const newlyMounted = [...scroll.querySelectorAll('[data-chat-turn]')].some(el =>
        Number(el.dataset.chatTurn) < before.first && /LC040[AU]\d{5}/.test(el.textContent))
      return { before, after, phases, gaps, elapsedMs: now() - started, preloadMs: latency,
        crossed: crossedAt !== undefined, loaded, newlyMounted }
    } finally { stop() }
  }

  async function returnTail() {
    active()
    const button = root.querySelector('button[aria-label="Back to bottom"],button[aria-label="回到底部"],button[class$="_toBottom"]')
    check(visible(button), 'back-to-bottom-missing')
    const start = now()
    button.click()
    await until(() => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 3 &&
      root.querySelector('[data-chat-following-tail]'), 'back-to-bottom-no-movement', 8000)
    await painted()
    return { elapsedMs: now() - start, window: snap() }
  }

  const inputs = []
  let live, done, failure
  const streamRow = () => scroll.querySelector('[data-chat-turn="' + (rounds + 1) + '"]' + assistant)
  function witnessInput(event) {
    const item = { trusted: event.isTrusted, focused: document.activeElement === editor,
      overlap: !!live && !live.finished && live.growth > 0,
      data: event.data === expectedInput[inputs.length] ? event.data : null,
      dispatchMs: now() - event.timeStamp }
    inputs.push(item)
    requestAnimationFrame(() => {
      item.nextRafMs = now() - event.timeStamp
      requestAnimationFrame(() => {
        item.paintMs = now() - event.timeStamp
        item.confirmed = !!item.data && editor.isConnected && visible(editor) && editor.textContent.includes(item.data)
      })
    })
  }
  async function focus() {
    active()
    scroll.scrollTop = scroll.scrollHeight
    editor = root.querySelector(editorSelector)
    check(visible(editor) && !editor.textContent.trim(), 'composer-not-empty-or-hidden')
    editor.focus({ preventScroll: true })
    await painted()
    scroll.scrollTop = scroll.scrollHeight
    await painted()
    check(document.activeElement === editor, 'composer-focus')
    editor.addEventListener('input', event => {
      const item = inputs.at(-1)
      if (item && item.data === event.data && item.paintMs === undefined) item.inputEvent = event.isTrusted
    }, { capture: true, signal: abort.signal })
    editor.addEventListener('beforeinput', witnessInput, { capture: true, signal: abort.signal })
  }
  // 在本次新建会话的 Client Controller 重放一轮，仅存在当前页面内存中。
  // 经过真实的 assistant-stream 折叠、Conversation assembler、Chat 和 Markdown。
  async function replay() {
    let seq = session.eventSource.getSnapshot().entries.at(-1).event.seq
    const turn = rounds + 1, step = 1, attemptId = id + '-live'
    const send = (type, data, surface = false) => session.acceptEventChange({ type: 'append',
      entry: { type: 'event', event: { type, seq: ++seq, time: Date.now(), data, ...(surface ? { surfaceOp: 'append' } : {}) } } })
    let revision = 0
    const publish = frame => session.acceptEventChange({ type: 'assistant-stream', frame: { attemptId, revision: ++revision, ...frame } })
    const stream = []
    const push = chunk => {
      const time = Date.now()
      publish({ type: 'chunk', index: stream.length, time, chunk })
      stream.push({ type: 'chunk', time, chunk })
    }
    session.handleRunning(true)
    send('turn/start', { turn })
    send('step/start', { turn, step })
    send('user/message', { role: 'user', id: id + '-prompt', source: { kind: 'user' },
      content: [{ type: 'text', text: 'LC040 live 请分批输出核对结果。' }] }, true)
    publish({ type: 'start', turn, step, startedAfterSeq: seq })
    push({ type: 'block-start', index: 0, blockType: 'text' })
    let text = ''
    for (let i = 0; i < chunks; i++) {
      active()
      const delta = (i === 0 ? 'LC040FIRST ' : '') + '记录 ' + i +
        '，核对增量。 Check page sequence and keep the latest position. ' +
        (i % 4 === 3 ? '\n\n' : '') + (i === chunks - 1 ? 'LC040DONE' : '')
      text += delta
      push({ type: 'text-delta', index: 0, text: delta })
      live.sent++
      await new Promise(resolve => setTimeout(resolve, paceMs))
    }
    const block = { type: 'text', text }
    const usage = { inputTokens: 160, outputTokens: 2048 }
    push({ type: 'block-end', index: 0, block })
    push({ type: 'usage', usage })
    push({ type: 'finish', reason: { kind: 'stop' } })
    send('assistant/message', { turn, step, usage, stream, message: { role: 'assistant', id: id + '-reply',
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' }, content: [block] } }, true)
    publish({ type: 'end', index: stream.length, outcome: { kind: 'committed', seq, eventType: 'assistant/message' } })
    send('step/end', { turn, step })
    send('turn/end', { turn, reason: { kind: 'completed' } })
    session.handleRunning(false)
    live.finished = true
    await until(() => streamRow()?.textContent.includes('LC040DONE'), 'stream-settlement')
    await painted()
    return text.length
  }
  async function streamStart() {
    const gaps = []
    live = { sent: 0, growth: 0, finished: false, gaps }
    const start = now()
    let ts = await frame(), length = 0
    const observe = t => {
      if (abort.signal.aborted || failure) return
      gaps.push(t - ts)
      ts = t
      if (live.finished) return
      if (gaps.length % 4 === 0) {
        const row = streamRow()
        const text = row?.textContent ?? ''
        if (visible(row) && text.includes('LC040FIRST') && !text.includes('LC040DONE') && text.length > length) {
          if (!live.growth) live.firstDeltaMs = now() - start
          live.growth++
          length = text.length
        }
      }
      requestAnimationFrame(observe)
    }
    requestAnimationFrame(observe)
    done = replay().then(chars => {
      live.chars = chars
      live.elapsedMs = now() - start
    }).catch(error => { failure = error })
    await until(() => { if (failure) throw failure; return live.growth > 0 }, 'stream-no-visible-progress')
  }
  async function streamEnd(expected) {
    await done
    if (failure) throw failure
    await painted()
    const text = streamRow()?.textContent ?? ''
    return { ...live, inputs, confirmedText: editor.textContent.includes(expected),
      settled: text.includes('LC040FIRST') && text.includes('LC040DONE') && visible(streamRow()),
      window: snap() }
  }
  function dispose() {
    abort.abort()
    editor?.blur()
  }
  return { open, calibration, touchStart, touchEnd, sweep, preload, returnTail, focus, streamStart, streamEnd, dispose }
}
