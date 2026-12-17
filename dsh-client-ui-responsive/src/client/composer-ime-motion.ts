const NATIVE_TARGET = '--dsh-android-page-ime-target'
const NATIVE_OVERLAP = '--dsh-android-page-ime-overlap'
const NATIVE_DURATION = '--dsh-android-page-ime-duration'
const LAYOUT_OVERLAP = '--dsh-page-ime-layout'
const CLIP_ATTR = 'data-dsh-ime-motion'
const INSET_EVENT = 'dsh-page-ime-change'

/** Animate the visible conversation surface without laying out the frame on every tick. */
export class ComposerImeMotion {
  private target: number | undefined
  private layout = 0
  private flight: { animation: Animation; clip: Element; start: number; duration: number; timeout?: number } | null = null

  attach(): () => void {
    window.addEventListener(INSET_EVENT, this.sync)
    window.addEventListener('resize', this.onResize)
    this.sync()
    return () => {
      window.removeEventListener(INSET_EVENT, this.sync)
      window.removeEventListener('resize', this.onResize)
      this.clearMotion()
      document.documentElement.style.removeProperty(LAYOUT_OVERLAP)
    }
  }

  private setLayout(overlap: number): void {
    this.layout = overlap
    document.documentElement.style.setProperty(LAYOUT_OVERLAP, `${overlap}px`)
  }

  private clearMotion(): void {
    const flight = this.flight
    this.flight = null
    if (!flight) return
    window.clearTimeout(flight.timeout)
    flight.animation.cancel()
    flight.clip.removeAttribute(CLIP_ATTR)
  }

  private readonly onResize = (): void => {
    this.clearMotion()
    if (this.target !== undefined) this.setLayout(this.target)
  }

  private readonly sync = (): void => {
    const style = document.documentElement.style
    const target = Number.parseFloat(style.getPropertyValue(NATIVE_TARGET))
    if (!Number.isFinite(target)) return
    const overlap = Number.parseFloat(style.getPropertyValue(NATIVE_OVERLAP))
    const flight = this.flight
    if (target === this.target) {
      if (flight && flight.start !== target && Number.isFinite(overlap)) {
        if (overlap === target) {
          // The WebView may have missed every intermediate frame.
          this.setLayout(target)
          this.clearMotion()
        } else if (flight.timeout !== undefined) {
          const progress = (overlap - flight.start) / (target - flight.start)
          const expected = flight.duration * Math.max(0, Math.min(1, progress))
          // Bridge delivery can lag by several display frames. A stale sample
          // must not reverse an already painted motion. The final sample (or
          // timeout) still commits the exact native inset.
          if (Number(flight.animation.currentTime) < expected) flight.animation.currentTime = expected
        }
      }
      return
    }
    const previous = this.target
    this.target = target
    const duration = Number.parseFloat(style.getPropertyValue(NATIVE_DURATION))
    if (target === overlap && !flight) {
      this.clearMotion()
      this.setLayout(target)
      return
    }
    const scroll = document.querySelector<HTMLElement>('[data-conversation-content] [data-conversation-scroll]')
    const clip = scroll?.closest('[data-conversation-content]')
    const seat = scroll?.querySelector<HTMLElement>('[data-composer-seat]')
    if (previous === undefined || !(duration > 0) || !clip || !scroll || !seat?.getClientRects().length ||
        typeof seat.animate !== 'function' || document.hidden ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      this.clearMotion()
      this.setLayout(target)
      return
    }

    // Use the taller layout for both directions so the translation never exposes an empty strip above the messages.
    const hero = clip.getAttribute('data-content-phase') === 'hero'
    const atBottom = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 4
    const layer = hero || atBottom ? scroll : seat
    const nativeOverlap = Number.isFinite(overlap)
    // A reversal can arrive before any intermediate inset, with the native
    // overlap already matching the new target. Still ease out the old visual
    // movement, but do not seek with a zero-length native range.
    const sampled = nativeOverlap && target !== overlap
    // The active seat is bottom-anchored. Its height can change when a short
    // landscape viewport expands, so a top delta would include that change.
    const trackBottom = nativeOverlap && !hero
    const measureStart = this.flight?.clip === clip || (!trackBottom && target < this.layout)
    const edge = trackBottom ? 'bottom' : 'top'
    // If the target changes mid-flight, the latest native sample may be
    // behind the compositor. Start at the visible edge rather than jumping
    // back to that sample. Only measure on a target change, never per sample.
    const before = measureStart ? seat.getBoundingClientRect()[edge] : 0
    this.clearMotion()
    if (target < this.layout) this.setLayout(target)
    const from = measureStart ? before - seat.getBoundingClientRect()[edge]
      : trackBottom ? this.layout - overlap : 0
    const to = (this.layout - target) * (hero ? 0.5 : 1)
    if (Math.abs(to - from) < 1) {
      this.setLayout(target)
      return
    }

    clip.setAttribute(CLIP_ATTR, '')
    const animation = layer.animate([
      { transform: `translate3d(0, ${from}px, 0)` },
      { transform: `translate3d(0, ${to}px, 0)` },
    ], {
      duration,
      fill: 'both',
      easing: 'linear',
    })
    const settle = (): void => {
      if (this.flight?.animation !== animation) return
      this.setLayout(target)
      this.clearMotion()
    }
    this.flight = { animation, clip, start: overlap, duration }
    if (sampled) {
      // Native insets carry the IME easing. Correct only the running transform,
      // never the layout. A dropped last event must not leave the seat raised.
      animation.currentTime = 0
      this.flight.timeout = window.setTimeout(settle, duration + 100)
    } else {
      animation.addEventListener('finish', settle, { once: true })
    }
  }
}
