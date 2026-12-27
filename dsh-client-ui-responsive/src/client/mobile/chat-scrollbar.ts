/**
 * Chat owns scrollTop (including history prepends and fold room). Only read
 * its scrollport, and paint in a sibling of it, outside the measured tree.
 */
const SCROLL = '[data-conversation-scroll][data-conversation-overscroll="none"]'
const MAIN = '[data-conversation-variant="main"][data-content-phase="active"]'
const IDLE_MS = 850

/** Sticky seat covers the same area in both the scrollport and its content. */
export function chatThumb(viewport: number, content: number, seat: number, scrollTop: number) {
  const visible = viewport - seat
  const range = content - viewport
  const track = visible - 8
  if (range <= 1 || track < 32) return null
  // Keep shrinking even in multi-megapixel transcripts, while leaving a
  // legible floor. Map position to the remaining travel, including overshoot.
  const length = 20 + (track - 20) * visible / (visible + range)
  const progress = Math.min(1, Math.max(0, scrollTop / range))
  return { length, center: 4 + length / 2 + progress * (track - length) }
}

function bindScrollbar(content: HTMLElement, scroll: HTMLElement, list: HTMLElement, seat: HTMLElement) {
  const track = document.createElement('div')
  track.setAttribute('data-dsh-chat-track', '')
  track.setAttribute('aria-hidden', 'true')
  const thumb = document.createElement('div')
  track.append(thumb)
  content.append(track)
  scroll.setAttribute('data-dsh-chat-scroll', '')

  let frame: number | undefined
  let idle: number | undefined
  let scrolled = false
  let previous: ReturnType<typeof chatThumb> = null
  const hide = () => {
    idle = undefined
    track.removeAttribute('data-visible')
  }
  const paint = () => {
    frame = undefined
    const moved = scrolled && !scroll.hasAttribute('data-conversation-scroll-anchor')
    scrolled = false
    if (!moved && idle === undefined) return
    const next = chatThumb(scroll.clientHeight, scroll.scrollHeight, seat.offsetHeight, scroll.scrollTop)
    if (!next) {
      window.clearTimeout(idle)
      hide()
      previous = null
      return
    }
    // Translate about the centre, independently of the height transition.
    // A prepend corrects the scroll offset and changes the range together.
    const resizing = previous !== null && previous.length !== next.length
    if (previous?.center !== next.center || resizing) {
      track.toggleAttribute('data-resizing', resizing && idle !== undefined)
      thumb.style.transform = 'translate3d(0,' + next.center + 'px,0) translateY(-50%)'
    }
    if (previous?.length !== next.length) thumb.style.height = next.length + 'px'
    previous = next
    // Resize alone (streaming, image decode, IME) must not keep waking the bar.
    if (moved) {
      if (idle === undefined) track.setAttribute('data-visible', '')
      else window.clearTimeout(idle)
      idle = window.setTimeout(hide, IDLE_MS)
    }
  }
  const queue = () => {
    if (frame === undefined) frame = requestAnimationFrame(paint)
  }
  const onScroll = () => {
    scrolled = true
    queue()
  }
  // While idle the next genuine scroll will read fresh geometry. Tail
  // following, draft growth and image decodes need no hidden writes.
  const resize = new ResizeObserver(() => { if (idle !== undefined) queue() })
  for (const box of [scroll, list, seat]) resize.observe(box)
  scroll.addEventListener('scroll', onScroll, { passive: true })
  return () => {
    scroll.removeEventListener('scroll', onScroll)
    resize.disconnect()
    if (frame !== undefined) cancelAnimationFrame(frame)
    window.clearTimeout(idle)
    scroll.removeAttribute('data-dsh-chat-scroll')
    track.remove()
  }
}

/**
 * useChatScroll sets/clears data-conversation-overscroll in a layout effect.
 * Watch that lifetime, not the rows or the frequently toggled tail marker.
 */
export function installChatScrollbar(): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}
  const root = document.documentElement
  const contrast = window.matchMedia?.('(forced-colors: active)')
  let dispose: (() => void) | undefined
  const sync = () => {
    dispose?.()
    dispose = undefined
    if (!root.getAttribute('data-dsh-device-form')?.startsWith('phone-') || contrast?.matches) return
    const content = document.querySelector<HTMLElement>(MAIN)
    const scroll = content?.querySelector<HTMLElement>(SCROLL)
    if (!content || !scroll || scroll.closest('[data-conversation-content]') !== content) return
    // The outer ChatView list also includes the fold spacer. Process groups
    // have nested data-chat-flow columns with no scroll ownership.
    const list = scroll.querySelector<HTMLElement>('[data-chat-aside] + div > div[tabindex="-1"]')
    const seat = scroll.lastElementChild
    if (!list || !(seat instanceof HTMLElement) || !seat.matches('[data-composer-seat]')) return
    const release = bindScrollbar(content, scroll, list, seat)
    // A containing frame can be removed without React running a view cleanup.
    // Direct children only, never observe streamed mutations below the list.
    const removal = new MutationObserver(() => {
      if (!list.isConnected || !seat.isConnected) sync()
    })
    for (let parent = list.parentElement; parent; parent = parent.parentElement) {
      removal.observe(parent, { childList: true })
    }
    dispose = () => { removal.disconnect(); release() }
  }
  const lifecycle = new MutationObserver(records => {
    // Embedded sidebar conversations have independent scroll and view lifetimes.
    if (records.some(({ target }) => target === root || (target instanceof Element &&
        target.closest('[data-conversation-variant]')?.getAttribute('data-conversation-variant') === 'main'))) sync()
  })
  lifecycle.observe(root, { attributes: true, subtree: true, attributeFilter: [
    'data-dsh-device-form', 'data-conversation-overscroll', 'data-content-phase', 'data-conversation-session',
  ] })
  contrast?.addEventListener?.('change', sync)
  sync()
  return () => {
    lifecycle.disconnect()
    contrast?.removeEventListener?.('change', sync)
    dispose?.()
  }
}
