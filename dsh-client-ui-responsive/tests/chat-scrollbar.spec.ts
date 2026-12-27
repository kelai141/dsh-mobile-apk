// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatThumb, installChatScrollbar } from '../src/client/mobile/chat-scrollbar.ts'
import { countDomScans } from './dom-scan-counter.ts'

describe('the visible reading band, excluding the sticky footer', () => {
  it('clamps elastic scroll at both ends and shrinks around a stationary midpoint', () => {
    const start = chatThumb(600, 1200, 100, -30)!
    const end = chatThumb(600, 1200, 100, 700)!
    expect(start.center - start.length / 2).toBeCloseTo(4)
    expect(end.center + end.length / 2).toBeCloseTo(496)
    const lengths = [1200, 2300, 60_000, 2_500_000].map(total => {
      const thumb = chatThumb(600, total, 100, (total - 600) / 2)!
      expect(thumb.center).toBeCloseTo(250)
      expect(thumb.length).toBeGreaterThanOrEqual(20)
      return thumb.length
    })
    for (let i = 1; i < lengths.length; i++) expect(lengths[i]).toBeLessThan(lengths[i - 1])
    expect(chatThumb(600, 1800, 300, 0)!.length).toBeLessThan(start.length)
    expect(chatThumb(600, 600, 100, 0)).toBeNull()
    expect(chatThumb(600, 1200, 580, 0)).toBeNull()
  })
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.documentElement.removeAttribute('data-dsh-device-form')
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function setup() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const frames = new Map<number, FrameRequestCallback>()
  let ticket = 0
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(++ticket, cb)
    return ticket
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const paint = () => {
    const batch = [...frames.values()]
    frames.clear()
    batch.forEach(cb => cb(0))
  }
  const observed = new Set<Element>()
  let resize: () => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) { resize = cb }
    observe(box: Element) { observed.add(box) }
    disconnect() { observed.clear() }
  })
  document.documentElement.setAttribute('data-dsh-device-form', 'phone-portrait')
  document.body.innerHTML = `
    <div data-conversation-content data-conversation-variant="main" data-content-phase="active">
      <div data-slot="conversation.hero.frame">
        <main data-conversation-scroll data-conversation-overscroll="none">
          <div data-slot="conversation.session"><div data-slot="conversation.view">
            <div class="hash_frame"><div data-chat-aside></div><div class="hash_root">
              <div tabindex="-1"><div data-chat-flow><div data-chat-flow></div></div>
                <div data-chat-turn-spacer></div></div>
            </div></div>
          </div></div>
          <div data-composer-seat></div>
        </main>
      </div>
    </div>`
  const scroll = document.querySelector('main')!
  const list = document.querySelector('[tabindex]')!
  const seat = scroll.lastElementChild!
  const state = { viewport: 640, height: 1480, top: 420, footer: 120 }
  const read = vi.fn(() => state.height)
  const write = vi.fn()
  Object.defineProperties(scroll, {
    clientHeight: { get: () => state.viewport },
    scrollHeight: { get: read },
    scrollTop: { get: () => state.top, set: write },
  })
  Object.defineProperty(seat, 'offsetHeight', { get: () => state.footer })
  const move = () => scroll.dispatchEvent(new Event('scroll'))
  const track = () => document.querySelector<HTMLElement>('[data-dsh-chat-track]')
  dispose = installChatScrollbar()
  paint()
  return { frames, observed, scroll, list, seat, state, read, write, paint, move, track, resize: () => resize() }
}

it('coalesces scroll + resize, leaves the anchor alone, and never wakes for token edits', async () => {
  const h = setup()
  expect(h.observed).toEqual(new Set([h.scroll, h.list, h.seat]))
  const track = h.track()!
  expect(track.getAttribute('aria-hidden')).toBe('true')
  expect(h.scroll.contains(track)).toBe(false)
  expect(track.hasAttribute('data-visible')).toBe(false)
  const thumb = track.firstElementChild as HTMLElement
  h.move()
  h.paint()
  const before = parseFloat(thumb.style.height)
  const counter = countDomScans()
  h.read.mockClear()
  try {
    for (let i = 0; i < 100; i++) {
      h.list.firstElementChild!.append(document.createElement('span'))
      h.move()
      h.resize()
    }
    await Promise.resolve()
    expect(h.frames.size).toBe(1)
    expect(h.read).not.toHaveBeenCalled()
    h.paint()
    expect(h.read).toHaveBeenCalledTimes(1)
    expect(track.hasAttribute('data-visible')).toBe(true)
    h.state.height += 1200
    h.state.top += 1200 // upstream has restored the same logical anchor
    h.resize()
    h.move()
    h.paint()
    expect(parseFloat(thumb.style.height)).toBeLessThan(before)
    expect(track.hasAttribute('data-resizing')).toBe(true)
    h.state.top -= 15
    h.move()
    h.paint()
    expect(track.hasAttribute('data-resizing')).toBe(false)
    expect(h.write).not.toHaveBeenCalled()
    vi.advanceTimersByTime(600)
    h.move()
    h.paint()
    vi.advanceTimersByTime(600)
    expect(track.hasAttribute('data-visible')).toBe(true)
    h.state.footer = 240
    h.state.viewport = 380
    h.resize()
    h.paint()
    vi.advanceTimersByTime(400)
    expect(track.hasAttribute('data-visible')).toBe(false)
    h.list.firstElementChild!.textContent = 'stream'
    await Promise.resolve()
    expect(h.frames.size).toBe(0)
    h.read.mockClear()
    h.scroll.setAttribute('data-conversation-scroll-anchor', 'none')
    h.resize()
    h.move()
    h.paint()
    expect(h.read).not.toHaveBeenCalled()
    expect(track.hasAttribute('data-visible')).toBe(false)
    expect(counter.stats.documentCalls).toBe(0)
    expect(counter.stats.elementCalls).toBe(0)
  } finally { counter.restore() }
})

it('releases old views, ignores nested scrolls, and restores the native scrollbar on detach', async () => {
  const h = setup()
  h.seat.dispatchEvent(new Event('scroll'))
  expect(h.frames.size).toBe(0)
  h.move()
  h.scroll.removeAttribute('data-conversation-overscroll')
  await Promise.resolve()
  expect(h.frames.size).toBe(0)
  expect(h.track()).toBeNull()
  expect(h.observed.size).toBe(0)
  expect(h.scroll.hasAttribute('data-dsh-chat-scroll')).toBe(false)
  h.scroll.setAttribute('data-conversation-overscroll', 'none')
  await Promise.resolve()
  h.paint()
  const old = h.track()!
  expect(old).toBeTruthy()
  document.documentElement.setAttribute('data-dsh-device-form', 'desktop-landscape')
  await Promise.resolve()
  expect(old.isConnected).toBe(false)
  document.documentElement.setAttribute('data-dsh-device-form', 'phone-landscape')
  await Promise.resolve()
  h.paint()
  h.move()
  h.paint()
  expect(h.track()?.hasAttribute('data-visible')).toBe(true)
  h.state.height = h.state.viewport
  h.resize()
  h.paint()
  expect(h.track()?.hasAttribute('data-visible')).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  h.scroll.remove()
  await Promise.resolve()
  expect(h.track()).toBeNull()
  expect(h.observed.size).toBe(0)
  h.move()
  expect(h.frames.size).toBe(0)
})

it('keeps native behavior for forced colors, embedded conversations, and missing observers', () => {
  const h = setup()
  dispose!()
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  dispose = installChatScrollbar()
  expect(h.track()).toBeNull()
  dispose()
  vi.stubGlobal('matchMedia', undefined)
  h.scroll.closest('[data-conversation-content]')!.setAttribute('data-conversation-variant', 'embedded')
  dispose = installChatScrollbar()
  expect(h.track()).toBeNull()
  dispose()
  h.scroll.closest('[data-conversation-content]')!.setAttribute('data-conversation-variant', 'main')
  vi.stubGlobal('ResizeObserver', undefined)
  dispose = installChatScrollbar()
  expect(h.track()).toBeNull()
})
