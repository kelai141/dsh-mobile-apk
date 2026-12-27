// This function is embedded in the published chat module. The Conversation
// store and the slot still receive the whole ordered list. Only the built-in
// flow replaces off-screen runs of settled turns with measured space.
function mobileChatWindow(React, ReactDOM, turnOf) {
  const TAIL = 4 // keep follow, pending echoes, running status and next-input folds together
  const KEEP = 10 // recent turns, including the tail. Never evict a visible or selected row.
  const ESTIMATE = 480 // unvisited turn, CSS px. Replaced on the first eviction.

  // Read the grouping owner's snapshot. A reasoning part and its answer
  // may have different render keys but must enter and leave together.
  function index(entries, nodes, groups) {
    const turns = []
    const byTurn = new Map()
    const byKey = new Map()
    const runs = []
    const pinned = new Set()
    for (const entry of entries) {
      const group = entry.kind === 'group' ? groups?.groupSource(entry.key).getSnapshot() : null
      const node = entry.kind === 'node' ? nodes.get(entry.key) : undefined
      const turn = group ? group.data.turn : turnOf(node)
      if (!Number.isSafeInteger(turn)) {
        runs.push({ entries: [entry] })
        continue
      }
      let run = runs.at(-1)
      if (run?.turn !== turn) {
        // Keep fragmented turns (e.g. interrupted by a session-wide row)
        // in place. One height cannot describe two nonadjacent runs.
        if (byTurn.has(turn)) pinned.add(turn)
        else {
          byTurn.set(turn, turns.length)
          turns.push(turn)
        }
        run = { turn, entries: [] }
        runs.push(run)
      }
      run.entries.push(entry)
      if (node?.location.turn?.status === 'open') pinned.add(turn)
      byKey.set(entry.key, turn)
      if (group) {
        byKey.set('group:' + entry.key, turn)
        for (const member of group.members) byKey.set(member.key, turn)
      }
    }
    return { turns, byTurn, byKey, runs, pinned }
  }

  // Adjacent skipped turns share one spacer. Never add a parent around
  // actual seats: upstream measures direct siblings and styles their gaps.
  function project(model, keep, heights) {
    const rows = []
    const gaps = []
    for (const run of model.runs) {
      if (run.turn === undefined || keep.has(run.turn)) {
        for (const entry of run.entries) rows.push(entry)
      } else {
        let gap = rows.at(-1)
        if (gap?.kind !== 'dsh-gap') {
          gap = { kind: 'dsh-gap', key: run.turn, height: 0, turns: [] }
          rows.push(gap)
          gaps.push(gap)
        }
        gap.height += heights.get(run.turn) ?? ESTIMATE
        gap.turns.push({ turn: run.turn, end: gap.height })
      }
    }
    return { keep, rows, gaps }
  }

  function savedTurn(model, store) {
    const key = store.read()?.anchorKey
    if (key === undefined) return
    if (model.byKey.has(key)) return model.byKey.get(key)
    // Split Node positions use JSON.stringify([node.key, groupPart]).
    if (key.startsWith('[')) {
      try { return model.byKey.get(JSON.parse(key)[0]) } catch { return }
    }
  }

  function include(keep, model, turn, radius = 2) {
    const at = model.byTurn.get(turn)
    if (at === undefined) return
    for (let i = Math.max(0, at - radius); i < Math.min(model.turns.length, at + radius + 1); i++) keep.add(model.turns[i])
  }

  function useWindow(entries, nodes, options) {
    const { groups, busyTurn, columnRef, host, store, initialized } = options
    const model = React.useMemo(() => index(entries, nodes, groups), [entries, nodes, groups])
    const [state] = React.useState(() => ({ heights: new Map(), keep: new Set() }))
    const [version, update] = React.useReducer(n => n + 1, 0)
    const view = React.useMemo(() => {
      const { turns, byTurn } = model
      if (turns.length <= KEEP) return { keep: new Set(turns), rows: entries, gaps: [] }
      const keep = new Set([...state.keep].filter(turn => byTurn.has(turn)))
      for (const turn of model.pinned) keep.add(turn)
      for (const turn of turns.slice(-TAIL)) keep.add(turn)
      // Mount the seam in the same commit that consumes a page. The parent's
      // layout effect can then align its retained paging row or jump target.
      if (state.head !== turns[0]) include(keep, model, state.head, 1)
      if (busyTurn !== null) include(keep, model, byTurn.has(busyTurn) ? busyTurn : turns.find(t => t >= busyTurn))
      if (state.head === undefined || !initialized) include(keep, model, savedTurn(model, store))
      return project(model, keep, state.heights)
    }, [model, entries, busyTurn, state, version, store, initialized])

    React.useLayoutEffect(() => {
      state.keep = view.keep
      state.head = model.turns[0]
      const changed = state.previous !== model
      if (changed) {
        state.previous = model
        for (const turn of state.heights.keys()) if (!model.byTurn.has(turn)) state.heights.delete(turn)
      }
      const column = columnRef.current
      if (!column || model.turns.length <= KEEP) return
      const owner = column.closest('[data-conversation-scroll]') ?? column.parentElement
      const flow = column.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? column
      const doc = column.ownerDocument
      const composer = owner.querySelector?.('[data-composer-seat]')
      function viewport() {
        const area = owner.getBoundingClientRect()
        const below = composer?.getBoundingClientRect().top
        if (below > area.top && below < area.bottom) return { top: area.top, bottom: below, height: below - area.top }
        return area
      }
      const { turns, byTurn } = model
      let frame
      function range() {
        const selection = doc.getSelection()
        return selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null
      }

      function change(want, area) {
        const keep = new Set(view.keep)
        const bounds = new Map()
        const selected = range()
        const prune = keep.size + want.size > KEEP
        let anchor
        for (const row of flow.children) {
          if (!row.hasAttribute('data-chat-turn') || row.hidden) continue
          const turn = Number(row.dataset.chatTurn)
          if (!prune && anchor) break
          if (selected?.intersectsNode(row)) want.add(turn)
          const box = row.getBoundingClientRect()
          if (!box.height) continue
          let span = bounds.get(turn)
          if (!span) {
            span = { top: box.top, row }
            bounds.set(turn, span)
          }
          span.bottom = box.bottom
          if (box.bottom > area.top && box.top < area.bottom) {
            want.add(turn)
            anchor ??= { row, top: box.top }
          }
        }
        if (prune) {
          const active = doc.activeElement?.closest?.('[data-chat-turn]')
          if (active && column.contains(active)) want.add(Number(active.dataset.chatTurn))
          for (const control of flow.querySelectorAll('[data-chat-motion],[aria-expanded="true"],[data-expanded]')) {
            const row = control.closest('[data-chat-turn]')
            if (row) want.add(Number(row.dataset.chatTurn))
          }
        }
        for (const turn of want) {
          keep.delete(turn)
          keep.add(turn)
        }
        for (const turn of keep) {
          if (keep.size <= KEEP) break
          if (want.has(turn) || byTurn.get(turn) >= turns.length - TAIL || model.pinned.has(turn) || turn === busyTurn) continue
          const box = bounds.get(turn)
          if (box) state.heights.set(turn, box.bottom - box.top + (parseFloat(getComputedStyle(box.row).marginTop) || 0))
          keep.delete(turn)
        }
        if (keep.size === view.keep.size && [...keep].every(t => view.keep.has(t))) return
        state.keep = keep
        // Scroll and rail input arrive outside React's commit. Materialize
        // before the reader samples. Compensate only residual movement after
        // native scroll anchoring, never a measured change to the whole list.
        ReactDOM.flushSync(update)
        if (anchor?.row.isConnected) {
          const delta = anchor.row.getBoundingClientRect().top - anchor.top
          if (Math.abs(delta) > 0.5) owner.scrollTop += delta
        }
      }

      host.show = turn => {
        if (!byTurn.has(turn) || view.keep.has(turn)) return
        const want = new Set()
        include(want, model, turn)
        change(want, viewport())
      }
      function check() {
        // Materialize in the scroll event, before the next paint or a
        // same-frame load-earlier click can observe the spacer.
        const area = viewport()
        const want = new Set()
        const top = owner.scrollTop
        const speed = Math.abs(top - state.lastTop)
        state.lastTop = top
        const pad = speed > area.height * 0.5 ? 0 : area.height * 0.25
        const selected = range()
        const fling = !selected && speed > area.height && top > area.height
        let primary
        let coverage = 0
        const gaps = flow.querySelectorAll(':scope > [data-dsh-gap]')
        for (const [i, element] of gaps.entries()) {
          const gap = view.gaps[i]
          const box = element.getBoundingClientRect()
          const intersects = selected?.intersectsNode(element)
          if (!intersects && (box.bottom < area.top - pad || box.top > area.bottom + pad)) continue
          let top = box.top
          for (const item of gap.turns) {
            if (!intersects && top > area.bottom + pad) break
            const start = top
            top = box.top + item.end
            if (fling) {
              const overlap = Math.min(top, area.bottom) - Math.max(start, area.top)
              if (overlap > coverage) {
                primary = item.turn
                coverage = overlap
              }
            }
            if (intersects || top >= area.top - pad) want.add(item.turn)
          }
        }
        // On a fling exceeding an entire viewport in one frame, commit
        // the dominant turn first. Fill the edges on the next animation
        // frame unless the reader has already moved to another viewport.
        // Keep selections, the paging edge and ordinary scrolling atomic.
        state.resume = primary !== undefined && want.size > 1 && coverage >= area.height * 0.35
        if (state.resume) change(new Set([primary]), area)
        else if (want.size || view.keep.size > KEEP) change(want, area)
      }
      function request() {
        if (frame === undefined) frame = requestAnimationFrame(() => { frame = undefined; check() })
      }
      owner.addEventListener('scroll', check, { passive: true })
      doc.addEventListener('selectionchange', request)
      const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(records => {
        for (const record of records) {
          const size = record.contentRect
          const key = record.target === owner ? 'port' : 'content'
          if (state[key]?.width !== size.width || state[key]?.height < size.height && key === 'port') request()
          else if (key === 'content' && state[key]?.height > size.height && state.lastTop === owner.scrollTop) request()
          state[key] = size
        }
      })
      if (changed || view.keep.size > KEEP) request()
      else if (state.resume) frame = requestAnimationFrame(() => {
        frame = undefined
        if (owner.scrollTop === state.lastTop) check()
      })
      observer?.observe(owner)
      observer?.observe(column)
      return () => {
        host.show = undefined
        if (frame !== undefined) cancelAnimationFrame(frame)
        observer?.disconnect()
        owner.removeEventListener('scroll', check)
        doc.removeEventListener('selectionchange', request)
      }
    }, [model, view, columnRef, state, busyTurn, host])
    return view.rows
  }
  return useWindow
}

// Pin every dependency that could silently change which seats a saved anchor
// or navigation target resolves to. Partial and duplicated edits fail closed.
const marker = 'dsh-mobile chat flow window'
const helper = '/* ' + marker + ' */\n' + mobileChatWindow.toString().replaceAll('\r\n', '\n') +
  '\nconst useMobileChatWindow=mobileChatWindow(react,react_dom,turnOf$1);\n'
const guards = [
  'let react_dom=require("react-dom");',
  'function turnOf$1(node){const location=node?.location;return location?.kind===`turn`||location?.kind===`step`?location.turn.turn:void 0}',
  'const groupedEntries=useConversation(snapshot=>snapshot.views.grouped(`chat`)?.entries);',
  'const tail=entries.at(-1);',
  'const landing=this.viewport.scrollToTurn(item.turn);',
  'function chatRenderKey(entry){switch(entry.kind){case`node`:return JSON.stringify([`node`,entry.key,entry.groupPart??null]);',
  'this.onBusyTurn(jump.turn);this.request(jump)',
]
const edits = [
  ['for(const element of document.elementsFromPoint(left+Math.max(0,right-left)/2,viewport.top+1)){',
    'const px=left+Math.max(0,right-left)/2,py=viewport.top+1,hit=document.elementFromPoint?.(px,py)?.closest(`[data-chat-anchor-key]`);' +
    'for(const element of hit&&hit.dataset.chatFlowKind!=="turn-process"&&list.contains(hit)?[hit]:document.elementsFromPoint(px,py)){'],
  ['const ChatFlow=(0,react.memo)(function ChatFlow({entries,pendingInputs,',
    helper + 'const ChatFlow=(0,react.memo)(function ChatFlow({entries,dshViewport,pendingInputs,'],
  ['const{listRef}=scroll;const focusTranscript=',
    'const [dshHost]=react.useState(()=>({}));const dshGroups=useConversation(s=>s.views.grouped(`chat`));' +
    'const dshWindow=react.useMemo(()=>({groups:dshGroups,columnRef:scroll.columnRef,host:dshHost,store:chatScroll,busyTurn:scroll.busyTurn,initialized:scroll.initialized}),' +
    '[dshGroups,scroll.columnRef,dshHost,chatScroll,scroll.busyTurn,scroll.initialized]);' +
    'const dshJump=react.useCallback(item=>{if(item.anchor.kind==="loaded")dshHost.show?.(item.turn);scroll.navigateToTurn(item)},[dshHost,scroll.navigateToTurn]);' +
    'const{listRef}=scroll;const focusTranscript='],
  ['onNavigate:scroll.navigateToTurn,onHiddenBlur:focusTranscript', 'onNavigate:dshJump,onHiddenBlur:focusTranscript'],
  ['renderSlot(`conversation.chat.flow`,{entries,pendingInputs,',
    'renderSlot(`conversation.chat.flow`,{entries,dshViewport:dshWindow,pendingInputs,'],
  ['const rows=entries.map(entry=>{switch(entry.kind){case`node`:',
    'const dshList=useMobileChatWindow(entries,nodeStore,dshViewport);const rows=dshList.map(entry=>{switch(entry.kind){case "dsh-gap":return react.createElement("div",{' +
    'key:"dsh-gap:"+entry.key,"data-dsh-gap":"","aria-hidden":true,style:{height:entry.height,margin:0,flex:"none",overflowAnchor:"none"}});case`node`:'],
]
const once = (source, anchor) => source.includes(anchor) && source.indexOf(anchor) === source.lastIndexOf(anchor)
const intact = source => guards.every(site => once(source, site))
const check = source => intact(source) && once(source, marker) && edits.every(([, after]) => once(source, after))

export const chatFlowWindow = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js',
  scope: 'engine',
  check,
  apply(source) {
    if (check(source)) return source
    if (!intact(source) || source.includes(marker) || source.includes('mobileChatWindow') ||
        source.includes('dshViewport') || !edits.every(([before]) => once(source, before))) {
      throw new Error('chat-flow-window: unsupported or partial flow')
    }
    const result = edits.reduce((text, [before, after]) => text.replace(before, () => after), source)
    if (!check(result)) throw new Error('chat-flow-window: incomplete patch')
    return result
  },
}
