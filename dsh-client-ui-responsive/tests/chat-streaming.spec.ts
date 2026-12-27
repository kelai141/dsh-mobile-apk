// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { attachBootObservers, installResizeObserverStub } from './dom-scan-fixtures.ts'
import { countDomScans, settle } from './dom-scan-counter.ts'
import { TrajectoryPanelsObserver } from '../src/client/trajectory-panels-observer.ts'
import { MobileDialogs } from '../src/client/mobile/dialogs.ts'
import { SESSION_LOG_DIALOG_HIDE_CLASS, SHELL_OUTCOME_ATTR } from '../src/client/session-log-dialog.css.ts'

afterEach(() => {
  document.body.replaceChildren()
  document.documentElement.removeAttribute(SHELL_OUTCOME_ATTR)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('keeps boot observers off the document and existing history during RC streaming, recycling and tail changes', async () => {
  installResizeObserverStub()
  vi.stubGlobal('innerWidth', 360)
  vi.stubGlobal('innerHeight', 800)
  document.body.innerHTML = `
    <div data-dsh-frame data-sidebar-collapsed><div data-rightbar-col></div>
      <div data-conversation-content data-conversation-variant="main" data-content-phase="active">
        <main data-conversation-scroll data-conversation-overscroll="none">
          <div class="hash_frame">
            <div class="hash_slot"><nav aria-label="Turns"><div><div class="hash_marks"></div></div></nav></div>
            <div data-chat-aside></div>
            <div class="hash_root"><div tabindex="-1"><div data-chat-flow>
              <div data-slot="conversation.chat.flow">${'<p data-chat-flow-key>history</p>'.repeat(2000)}</div>
            </div><div data-chat-turn-spacer></div></div></div>
          </div>
          <div data-composer-seat><div data-composer-card><div contenteditable="true"><p>draft</p></div></div></div>
        </main>
      </div>
    </div>`
  const dispose = await attachBootObservers()
  await settle()
  await settle()
  const scroll = document.querySelector('main')!
  const marks = document.querySelector('.hash_marks')!
  const chat = document.querySelector('.hash_frame')!
  const history = document.querySelector('[data-slot]')!
  const editor = document.querySelector('[contenteditable] p')!
  const action = document.createElement('div')
  action.className = 'hash_toBottomSlot'
  action.innerHTML = '<button aria-label="Back to bottom">↓</button>'
  const mark = document.createElement('button')
  mark.setAttribute('data-index', '50')
  const reads = [scroll, chat, history, history.parentElement!].flatMap(node =>
    [vi.spyOn(node, 'querySelector'), vi.spyOn(node, 'querySelectorAll')])
  const counter = countDomScans()
  try {
    expect(scroll.hasAttribute('data-dsh-chat-scroll')).toBe(true)
    for (let i = 0; i < 6; i++) {
      const row = document.createElement('div')
      row.setAttribute('data-chat-flow-key', String(i))
      row.innerHTML = '<span>token</span>'
      history.append(row)
      editor.textContent = String(i)
      if (i % 2) action.remove()
      else chat.append(action)
      marks.replaceChildren(mark)
      mark.setAttribute('aria-label', 'Turn ' + i)
      scroll.dispatchEvent(new Event('scroll'))
      await settle()
    }
    expect(counter.stats.documentCalls).toBe(0)
    expect(reads.flatMap(read => read.mock.calls)).toEqual([])

    // A real inline modal in the same commit must still reach both observers.
    marks.replaceChildren()
    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    history.lastElementChild!.append(modal)
    await settle()
    expect(document.documentElement.hasAttribute('data-dsh-modal-open')).toBe(true)
    expect(window.__dshBackKinds).toContain('dialog')
    expect(counter.stats.documentCalls).toBeGreaterThan(0)
    modal.remove()
    await settle()
    expect(document.documentElement.hasAttribute('data-dsh-modal-open')).toBe(false)
  } finally {
    counter.restore()
    dispose()
  }
})

it('reflects dialogs before the first gesture and keeps legacy errors visible until the shell takes over', async () => {
  vi.stubGlobal('CSS', { supports: () => false })
  const dialogs = new MobileDialogs()
  dialogs.attach()
  try {
    const wrapper = document.createElement('div')
    wrapper.setAttribute('role', 'presentation')
    wrapper.innerHTML = '<div role="dialog" aria-modal="true" aria-label="Exporting Session"></div>'
    document.body.append(wrapper)
    const dialog = wrapper.firstElementChild!
    // The touch event can beat the mutation observer callback.
    expect(dialogs.current().has(dialog)).toBe(true)
    expect(wrapper.classList.contains(SESSION_LOG_DIALOG_HIDE_CLASS)).toBe(true)
    dialog.setAttribute('aria-label', 'Session export failed')
    await Promise.resolve()
    expect(wrapper.classList.contains(SESSION_LOG_DIALOG_HIDE_CLASS)).toBe(false)
    document.documentElement.setAttribute(SHELL_OUTCOME_ATTR, '')
    await Promise.resolve()
    expect(wrapper.classList.contains(SESSION_LOG_DIALOG_HIDE_CLASS)).toBe(true)
    dialog.removeAttribute('role')
    expect(dialogs.current().size).toBe(0)
    expect(wrapper.classList.contains(SESSION_LOG_DIALOG_HIDE_CLASS)).toBe(false)
    dialog.setAttribute('role', 'dialog')
    expect(dialogs.current().has(dialog)).toBe(true)
    wrapper.remove()
    expect(dialogs.current().size).toBe(0)
    expect(wrapper.classList.contains(SESSION_LOG_DIALOG_HIDE_CLASS)).toBe(false)
    document.body.append(wrapper)
    await Promise.resolve()
    expect(wrapper.classList.contains(SESSION_LOG_DIALOG_HIDE_CLASS)).toBe(true)
    dialogs.detach()
    expect(wrapper.classList.contains(SESSION_LOG_DIALOG_HIDE_CLASS)).toBe(false)
    expect(dialogs.current().size).toBe(0)
  } finally { dialogs.detach() }
})

it('discovers late localized trajectory details, ignores virtual row churn, and releases replaced ledgers', async () => {
  const observer = new TrajectoryPanelsObserver()
  observer.attach()
  const mount = async () => {
    const root = document.createElement('div')
    root.innerHTML = '<div class="hash_ledger"><div class="hash_split">' +
      '<div data-trajectory-scroll><table><tbody><tr data-virtual-spacer="top"></tr></tbody></table></div>' +
      '<aside aria-label="事件详情"><div role="tablist" aria-label="事件详情"></div></aside></div></div>'
    document.body.replaceChildren(root)
    await Promise.resolve()
    return root
  }
  try {
    const root = await mount()
    const ledger = root.firstElementChild!
    const raised = 'data-dsh-trajectory-details'
    expect(root.hasAttribute(raised)).toBe(true)
    expect(ledger.hasAttribute(raised)).toBe(true)
    const body = root.querySelector('tbody')!
    const pane = root.querySelector('[data-trajectory-scroll]')!
    const aside = root.querySelector('aside')!
    const counter = countDomScans()
    try {
      for (let i = 0; i < 100; i++) body.insertRow().setAttribute('data-virtual-position', String(i))
      await Promise.resolve()
      expect(counter.stats).toEqual({ documentCalls: 0, elementCalls: 0, scanned: 0 })
    } finally { counter.restore() }
    aside.remove()
    await Promise.resolve()
    expect(ledger.hasAttribute(raised)).toBe(false)
    aside.setAttribute('aria-label', 'Event details')
    pane.after(aside)
    await Promise.resolve()
    expect(ledger.hasAttribute(raised)).toBe(true)
    ledger.remove()
    await Promise.resolve()
    expect(root.hasAttribute(raised)).toBe(false)
    expect(ledger.hasAttribute(raised)).toBe(false)
    root.append(ledger)
    await Promise.resolve()
    expect(root.hasAttribute(raised)).toBe(true)
    const replacement = await mount()
    expect(root.hasAttribute(raised)).toBe(false)
    expect(ledger.hasAttribute(raised)).toBe(false)
    expect(replacement.hasAttribute(raised)).toBe(true)
    observer.detach()
    expect(replacement.hasAttribute(raised)).toBe(false)
  } finally { observer.detach() }
})
