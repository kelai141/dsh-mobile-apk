// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installModelMenu } from '../src/client/models/model-menu.ts'

let dispose: () => void
let resized: (element: HTMLElement) => void
const observed = new Set<Element>()

beforeEach(() => {
  vi.stubGlobal('androidBridge', {})
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) {
      resized = target => callback([{
        target, contentRect: target.getBoundingClientRect(),
        borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [],
      }], this)
    }
    observe(target: Element) { observed.add(target) }
    unobserve(target: Element) { observed.delete(target) }
    disconnect() { observed.clear() }
  })
  dispose = installModelMenu()
})

afterEach(() => {
  dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

// Mirrors createDocumentPortal + ModelSelect, including the detached wrapper
// that React can empty before the body removal notification arrives.
function open(id: string, count = 81) {
  const layer = document.createElement('div')
  layer.setAttribute('data-document-portal', '')
  layer.innerHTML = `<div role="group" data-menu-material="translucent" data-model-menu>
    <div aria-hidden="true"></div>
    <input role="searchbox" aria-activedescendant="${id}-active">
    <div class="scrollable" role="menu">
      <section data-menu-group role="group">
        <div data-menu-group-heading></div>
        ${'<button role="menuitemradio" aria-checked="false"></button>'.repeat(count - 2)}
        <button role="menuitemradio" aria-checked="true"></button>
        <button role="menuitemradio" data-highlighted id="${id}-active"></button>
      </section>
    </div>
  </div>`
  const menu = layer.firstElementChild as HTMLElement
  const search = menu.querySelector('input')!
  const list = menu.querySelector<HTMLElement>('.scrollable')!
  const row = menu.querySelector<HTMLElement>('[data-highlighted]')!
  const heading = menu.querySelector<HTMLElement>('[data-menu-group-heading]')!
  Object.defineProperty(list, 'clientHeight', { value: 93 })
  Object.defineProperty(heading, 'offsetHeight', { value: 22 })
  vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 101, 332, 93))
  const measure = vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 266, 332, 34))
  document.body.append(layer)
  return { layer, menu, search, list, row, measure }
}

describe('0.4 ModelSelect Android portal', () => {
  it('keeps the highlighted row above the IME without moving the page or stealing search focus', async () => {
    const { menu, search, list, measure } = open('landscape')
    await Promise.resolve()
    search.focus()
    resized(menu)
    expect(list.scrollTop).toBe(106)
    expect(document.activeElement).toBe(search)
    expect(document.documentElement.scrollTop).toBe(0)
    measure.mockReturnValue(new DOMRect(12, 160, 332, 34))
    resized(menu)
    expect(list.scrollTop).toBe(106)
    // With no search input (four or fewer choices), avoid the sticky heading too.
    search.remove()
    measure.mockReturnValue(new DOMRect(12, 101, 332, 34))
    resized(menu)
    expect(list.scrollTop).toBe(84)
  })

  it('isolates concurrent menus, hidden results, late data and an unrelated settings portal', async () => {
    const a = open('a')
    const b = open('b')
    const settings = document.createElement('div')
    settings.setAttribute('data-document-portal', '')
    settings.innerHTML = '<div role="menu" data-menu-material="translucent"></div>'
    document.body.append(settings)
    await Promise.resolve()
    expect(observed).toEqual(new Set([a.menu, b.menu]))
    a.list.hidden = true
    resized(a.menu)
    expect(a.measure).not.toHaveBeenCalled()
    a.list.hidden = false
    a.search.setAttribute('aria-activedescendant', b.row.id)
    resized(a.menu)
    expect(b.measure).not.toHaveBeenCalled()
    a.search.setAttribute('aria-activedescendant', a.row.id)
    resized(a.menu)
    expect(a.list.scrollTop).toBe(106)
    expect(b.list.scrollTop).toBe(0)
    a.layer.remove()
    a.layer.replaceChildren()
    await Promise.resolve()
    expect(observed).toEqual(new Set([b.menu]))
    resized(a.menu)
    expect(a.measure).toHaveBeenCalledTimes(1)
    const c = open('a')
    await Promise.resolve()
    resized(c.menu)
    expect(c.list.scrollTop).toBe(106)
    expect(a.list.scrollTop).toBe(106)
    dispose()
    resized(c.menu)
    expect(c.measure).toHaveBeenCalledTimes(1)
    expect(observed.size).toBe(0)
    expect(document.querySelector('style[data-plugin="android-model-menu"]')).toBeNull()
  })

  it('handles concurrent /model overlays, ignoring other commands and duplicate backing insertions', async () => {
    const card = document.createElement('div')
    card.setAttribute('data-composer-card', '')
    card.innerHTML = `<div data-plugin="@deepseek-ai/dsh-client-ui-commands">
      <div data-menu-material="translucent" aria-label="Options /model"></div>
      <div data-menu-material="translucent" aria-label="/model-Optionen"></div>
      <div data-menu-material="translucent" aria-label="/models options"></div>
    </div>`
    const backing = document.createElement('div')
    backing.setAttribute('data-menu-backing', '')
    const scan = vi.spyOn(document, 'querySelectorAll')
    document.body.append(card, backing)
    document.body.append(backing)
    await Promise.resolve()
    const [first, second] = card.querySelectorAll<HTMLElement>('[data-menu-material]')
    expect(observed).toEqual(new Set([first, second]))
    expect(scan).toHaveBeenCalledTimes(1)
    first.innerHTML = '<div role="listbox"><div role="option" aria-selected="true"></div></div>'
    const list = first.firstElementChild as HTMLElement
    Object.defineProperty(list, 'clientHeight', { value: 92 })
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 102, 300, 92))
    vi.spyOn(list.firstElementChild!, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 267, 300, 24))
    resized(first)
    expect(list.scrollTop).toBe(97)
    card.remove()
    backing.remove()
    await Promise.resolve()
    expect(observed.size).toBe(0)
  })

  it('observes one surface for 500 choices, with no global queries or scroll-frame work after opening', async () => {
    const { menu, list, measure } = open('large', 500)
    const backing = document.createElement('div')
    backing.setAttribute('data-menu-backing', '')
    document.body.append(backing)
    const docQuery = vi.spyOn(document, 'querySelectorAll')
    const frame = vi.spyOn(window, 'requestAnimationFrame')
    await Promise.resolve()
    expect(observed.size).toBe(1)
    expect(docQuery).toHaveBeenCalledTimes(1)
    docQuery.mockClear()
    resized(menu)
    for (let i = 0; i < 100; i++) {
      list.scrollTop = i
      list.dispatchEvent(new Event('scroll'))
    }
    list.querySelector('[data-menu-group]')?.append(document.createElement('button'))
    await Promise.resolve()
    expect(measure).toHaveBeenCalledTimes(1)
    expect(list.scrollTop).toBe(99)
    expect(docQuery).not.toHaveBeenCalled()
    expect(frame).not.toHaveBeenCalled()
    expect(observed.size).toBe(1)
  })
})
