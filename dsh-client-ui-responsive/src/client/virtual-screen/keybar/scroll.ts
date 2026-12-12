/**
 * The sidebar owns its xterm instance. Drive its existing wheel handler on
 * custom scrollbars, and the native viewport on older xterm builds.
 */
export function attachTerminalScroll(root: HTMLElement): () => void {
  const view = root.ownerDocument.defaultView!
  let target: HTMLElement | null = null
  let startX = 0, startY = 0, lastY = 0, time = 0, speed = 0
  let dragging = false
  let frame = 0
  let lineHeight = 16

  function stop() {
    if (frame) view.cancelAnimationFrame(frame)
    frame = 0
    target = null
    dragging = false
    speed = 0
  }

  function scroll(delta: number) {
    if (!target || !root.contains(target) || target.classList.contains('enable-mouse-events')) {
      stop()
      return
    }
    const viewport = target.querySelector<HTMLElement>('.xterm-viewport')
    if (viewport && !target.querySelector('.xterm-scrollable-element')) {
      viewport.scrollTop += delta
    } else {
      const screen = target.querySelector('.xterm-screen') ?? target
      // Android WebView gives constructed WheelEvents a legacy wheelDeltaY
      // with the same sign as deltaY. xterm 6 reads that field first and
      // treats 120 units as three lines, with positive values scrolling up.
      const wheel = new view.WheelEvent('wheel', { deltaY: delta, bubbles: true, cancelable: true })
      Object.defineProperty(wheel, 'wheelDeltaY', { value: -delta * 40 / lineHeight })
      screen.dispatchEvent(wheel)
    }
  }

  function start(event: TouchEvent) {
    stop()
    if (event.touches.length !== 1) return
    const el = event.target as Element
    if (el.closest('.scrollbar, .xterm-scrollbar')) return
    target = el.closest<HTMLElement>('.xterm:not(.enable-mouse-events)')
    lineHeight = target?.querySelector('.xterm-rows > div')?.getBoundingClientRect().height || 16
    startX = event.touches[0].clientX
    startY = lastY = event.touches[0].clientY
    time = event.timeStamp
  }

  function move(event: TouchEvent) {
    if (!target || event.touches.length !== 1) return stop()
    const touch = event.touches[0]
    const dy = lastY - touch.clientY
    if (!dragging) {
      const dx = Math.abs(startX - touch.clientX)
      if (Math.max(dx, Math.abs(dy)) < 5) return
      if (dx >= Math.abs(dy)) return stop()
      dragging = true
    }
    if (event.cancelable) event.preventDefault()
    event.stopPropagation() // avoid applying the same move again in xterm 5
    speed = dy / Math.max(8, event.timeStamp - time)
    lastY = touch.clientY
    time = event.timeStamp
    scroll(dy)
  }

  function end(event: TouchEvent) {
    if (!dragging || event.timeStamp - time > 80) return stop()
    time = view.performance.now()
    function coast(now: number) {
      const dt = Math.min(40, Math.max(0, now - time))
      time = now
      speed *= Math.exp(-dt / 180)
      if (Math.abs(speed) < 0.06) return stop()
      scroll(dt * speed)
      if (target) frame = view.requestAnimationFrame(coast)
    }
    frame = view.requestAnimationFrame(coast)
  }

  root.addEventListener('touchstart', start, { capture: true, passive: true })
  root.addEventListener('touchmove', move, { capture: true, passive: false })
  root.addEventListener('touchend', end, true)
  root.addEventListener('touchcancel', stop, true)
  root.addEventListener('keydown', stop, true)
  return () => {
    stop()
    root.removeEventListener('touchstart', start, true)
    root.removeEventListener('touchmove', move, true)
    root.removeEventListener('touchend', end, true)
    root.removeEventListener('touchcancel', stop, true)
    root.removeEventListener('keydown', stop, true)
  }
}
