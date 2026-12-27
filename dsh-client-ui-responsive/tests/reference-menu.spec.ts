// @vitest-environment jsdom
// ReferenceMenuEnhancer (apk #163): checkbox multi-select, folder-body drill, file-body pass-through.
// fixture 使用上游真实行 id（optionId(source, index)），因为增强层按源名判别触发源。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { ReferenceMenuEnhancer } from '../src/client/mobile/reference-menu.ts'
import { countDomScans } from './dom-scan-counter.ts'

let enhancer: ReferenceMenuEnhancer
let menu: HTMLElement
let editable: HTMLElement

/** Build the upstream menu shape: a listbox with one directory row and one file row. */
function buildMenu(): void {
  menu = document.createElement('div')
  menu.setAttribute('data-trigger-menu', '')
  const list = document.createElement('div')
  list.setAttribute('role', 'listbox')
  for (const [index, [label, directory]] of ([['sub/', true], ['alpha.txt', false]] as const).entries()) {
    const row = document.createElement('button')
    row.setAttribute('role', 'option')
    // 上游 MenuView 的行 id = optionId(source, index)；引用源名是 'reference'。
    // 本增强层按该 id 判别触发源（见 reference-menu.ts sourceOfRow），fixture 必须与上游同形。
    row.id = 'dsh-slash-option-reference-' + String(index)
    const name = document.createElement('span')
    name.className = 'x_itemName'
    name.textContent = label
    row.appendChild(name)
    if (directory) {
      const drill = document.createElement('span')
      drill.setAttribute('role', 'button')
      row.appendChild(drill)
    }
    list.appendChild(row)
  }
  menu.appendChild(list)
  document.body.appendChild(menu)
}

/** Let the enhancer's rAF pass run. */
function flush(): Promise<void> {
  return new Promise((resolve) => { requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) }) })
}

beforeEach(async () => {
  // 本增强层是**移动形态专用**（#169-4 要求加门）：测试必须站在移动形态里，
  // 否则注入被门拦掉——这正是门生效的证明。
  document.documentElement.setAttribute('data-dsh-mobile-form', '')
  const card = document.createElement('div')
  card.setAttribute('data-composer-card', '')
  editable = document.createElement('div')
  editable.setAttribute('contenteditable', 'true')
  card.appendChild(editable)
  document.body.appendChild(card)
  buildMenu()
  enhancer = new ReferenceMenuEnhancer()
  enhancer.attach()
  await flush()
})

afterEach(() => {
  enhancer.detach()
  document.documentElement.removeAttribute('data-dsh-mobile-form')
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('ReferenceMenuEnhancer', () => {
  it('unclips only the owning seat, including command menus and detach while open', async () => {
    menu.remove()
    const seat = document.createElement('div')
    seat.setAttribute('data-composer-seat', '')
    seat.innerHTML = '<div data-composer-card><div data-composer-overlay></div></div>'
    document.body.append(seat)
    const command = document.createElement('div')
    command.setAttribute('data-trigger-menu', '')
    command.innerHTML = '<div role="listbox"><button id="dsh-slash-option-command-0" role="option"></button></div>'
    seat.querySelector('[data-composer-overlay]')!.append(command)
    await flush()
    expect(seat.hasAttribute('data-dsh-trigger-open')).toBe(true)
    expect(command.querySelector('[data-dsh-ref-check]')).toBeNull()
    enhancer.detach()
    expect(seat.hasAttribute('data-dsh-trigger-open')).toBe(false)
    enhancer.attach()
    expect(seat.hasAttribute('data-dsh-trigger-open')).toBe(true)
    command.remove()
    await flush()
    expect(seat.hasAttribute('data-dsh-trigger-open')).toBe(false)
  })

  it('lets a selected toolbar go idle and keeps queries inside the open menu', async () => {
    const check = menu.querySelector<HTMLElement>('[data-dsh-ref-check]')!
    check.click()
    await flush()
    const mutations = vi.fn()
    const observer = new MutationObserver(mutations)
    observer.observe(menu, { childList: true, subtree: true })
    const scans = countDomScans()
    try {
      await flush()
      expect(mutations).not.toHaveBeenCalled()
      const frame = document.createElement('section')
      document.body.append(frame)
      const flow = document.createElement('div')
      flow.setAttribute('data-chat-flow', '')
      frame.append(flow)
      flow.append(document.createElement('p'))
      await flush()
      expect(scans.stats.documentCalls).toBe(0)
      expect(mutations).not.toHaveBeenCalled()
    } finally {
      scans.restore()
      observer.disconnect()
    }
  })

  it('tracks the candidate on RC index reuse, including its location and accessible label', async () => {
    const row = menu.querySelectorAll<HTMLElement>('[role="option"]')[1]
    const name = row.querySelector('.x_itemName')!
    const description = document.createElement('span')
    description.className = 'hash_itemDescription'
    description.textContent = 'one'
    row.append(description)
    await flush()
    const box = row.querySelector<HTMLElement>('[data-dsh-ref-check]')!
    box.click()
    expect(box.getAttribute('aria-checked')).toBe('true')
    description.firstChild!.nodeValue = 'two'
    await flush()
    expect(row.hasAttribute('data-dsh-ref-on')).toBe(false)
    expect(box.getAttribute('aria-checked')).toBe('false')
    name.firstChild!.nodeValue = 'beta.txt'
    await flush()
    expect(box.getAttribute('aria-label')).toContain('beta.txt')
    name.firstChild!.nodeValue = 'alpha.txt'
    description.firstChild!.nodeValue = 'one'
    await flush()
    expect(box.getAttribute('aria-checked')).toBe('true')
  })

  it('updates language and removes all enhancements on leaving the mobile form', async () => {
    document.documentElement.lang = 'en'
    try {
      menu.querySelector<HTMLElement>('[data-dsh-ref-check]')!.click()
      await flush()
      expect(menu.querySelector('[data-dsh-ref-add]')?.textContent).toContain('Add 1')
      document.documentElement.lang = 'zh-CN'
      await flush()
      expect(menu.querySelector('[data-dsh-ref-add]')?.textContent).toContain('添加 1 项')
      document.documentElement.removeAttribute('data-dsh-mobile-form')
      await flush()
      expect(menu.querySelector('[data-dsh-ref-check], [data-dsh-ref-bar]')).toBeNull()
    } finally { document.documentElement.removeAttribute('lang') }
  })

  it('reopens the originating composer once per settled pick without polling the document', async () => {
    // Keep a different composer earlier in DOM order, as in a docked session.
    const other = document.createElement('div')
    other.setAttribute('data-composer-card', '')
    other.innerHTML = '<textarea></textarea>'
    document.body.prepend(other)
    const card = editable.parentElement!
    card.append(menu)
    const focus = vi.spyOn(editable, 'focus')
    const picks: string[] = []
    const listen = () => menu.addEventListener('mousedown', event => {
      const row = (event.target as HTMLElement).closest('[role="option"]')
      if (!row) return
      picks.push(row.querySelector('.x_itemName')!.textContent!)
      menu.remove()
    })
    const original = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const reopen = vi.fn(() => {
      buildMenu()
      card.append(menu)
      listen()
      return true
    })
    Object.defineProperty(document, 'execCommand', { value: reopen, configurable: true })
    listen()
    for (const checkbox of menu.querySelectorAll<HTMLElement>('[data-dsh-ref-check]')) checkbox.click()
    const add = menu.querySelector<HTMLElement>('[data-dsh-ref-add]')!
    const scans = countDomScans()
    try {
      add.click()
      await flush()
      await flush()
      expect(picks).toEqual(['sub/', 'alpha.txt'])
      expect(reopen).toHaveBeenCalledTimes(1)
      expect(reopen).toHaveBeenCalledWith('insertText', false, '@')
      expect(focus).toHaveBeenCalledTimes(2)
      expect(scans.stats.documentCalls).toBe(0)
    } finally {
      scans.restore()
      focus.mockRestore()
      if (original) Object.defineProperty(document, 'execCommand', original)
      else Reflect.deleteProperty(document, 'execCommand')
    }
  })

  it('forgets a batch cancelled between two menus, before the next candidates arrive', async () => {
    const original = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const reopen = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', { value: reopen, configurable: true })
    try {
      for (const checkbox of menu.querySelectorAll<HTMLElement>('[data-dsh-ref-check]')) checkbox.click()
      menu.addEventListener('mousedown', () => menu.remove(), { once: true })
      menu.querySelector<HTMLElement>('[data-dsh-ref-add]')!.click()
      await flush()
      expect(reopen).toHaveBeenCalledTimes(1)
      expect(menu.isConnected).toBe(false)
      enhancer.detach()
      enhancer.attach()
      buildMenu()
      await flush()
      expect(menu.querySelector('[data-dsh-ref-on], [data-dsh-ref-bar]')).toBeNull()
    } finally {
      if (original) Object.defineProperty(document, 'execCommand', original)
      else Reflect.deleteProperty(document, 'execCommand')
    }
  })

  it('does not report an in-place directory drill as a completed reference', async () => {
    const row = menu.querySelector<HTMLElement>('[role="option"]')!
    row.querySelector<HTMLElement>('[data-dsh-ref-check]')!.click()
    row.addEventListener('mousedown', () => { row.querySelector('.x_itemName')!.textContent = 'child.txt' })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const add = menu.querySelector<HTMLButtonElement>('[data-dsh-ref-add]')!
      add.click()
      expect(add.disabled).toBe(true)
      await flush()
      await vi.advanceTimersByTimeAsync(601)
      expect(add.disabled).toBe(false)
      expect(menu.querySelector('[data-dsh-ref-bar-count]')?.textContent).toContain('已插入 0 项')
      expect(row.hasAttribute('data-dsh-ref-on')).toBe(false)
    } finally { vi.useRealTimers() }
  })

  it('adds a leading checkbox to every row', () => {
    expect(document.querySelectorAll('[data-dsh-ref-check]')).toHaveLength(2)
  })

  it('toggling the checkbox renders the multi-select action bar', () => {
    const box = document.querySelector('[data-dsh-ref-check]') as HTMLInputElement
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    box.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(document.querySelector('[data-dsh-ref-bar]')?.textContent).toContain('已选 1 项')
  })

  it('claims the checkbox gesture before upstream settle-pick', () => {
    const upstream = vi.fn()
    document.querySelector('[role="listbox"]')!.addEventListener('mousedown', upstream)
    const box = document.querySelector('[data-dsh-ref-check]')!
    box.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    expect(upstream).not.toHaveBeenCalled()
  })

  it('leaves a directory row body to upstream (the F6 engine patch owns drilling)', () => {
    const dirRow = document.querySelectorAll('[role="option"]')[0]!
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    dirRow.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  })

  it('leaves a file row body to upstream', () => {
    const fileRow = document.querySelectorAll('[role="option"]')[1]!
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    fileRow.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  })

  it('detach removes the injected chrome', () => {
    const box = document.querySelector('[data-dsh-ref-check]') as HTMLInputElement
    box.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    enhancer.detach()
    expect(document.querySelector('[data-dsh-ref-bar]')).toBeNull()
    const row = document.querySelectorAll('[role="option"]')[0]!
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    row.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  })
})
