// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { attachTerminalScroll } from '../src/client/virtual-screen/keybar/scroll.ts'

it('routes only vertical drags to the active xterm and stops on disposal', () => {
  const root = document.createElement('div')
  root.innerHTML = '<div class="xterm"><div class="xterm-screen"></div></div><button>Tab</button>'
  const screen = root.querySelector('.xterm-screen')!
  const wheel = vi.fn()
  screen.addEventListener('wheel', wheel)
  const dispose = attachTerminalScroll(root)
  function drag(x: number, y: number, target = screen) {
    for (const [name, dx, dy] of [['touchstart', 0, 0], ['touchmove', x, y]] as const) {
      const event = new Event(name, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'touches', { value: [{ clientX: dx, clientY: dy }] })
      target.dispatchEvent(event)
    }
  }
  drag(50, 3)
  drag(0, 90, root.querySelector('button')!)
  expect(wheel).not.toHaveBeenCalled()
  drag(2, 80)
  expect(wheel.mock.calls[0][0].deltaY).toBe(-80)
  expect(wheel.mock.calls[0][0].wheelDeltaY).toBe(200)
  screen.parentElement!.classList.add('enable-mouse-events')
  drag(2, -75)
  screen.parentElement!.classList.remove('enable-mouse-events')
  dispose()
  drag(2, 42)
  expect(wheel).toHaveBeenCalledTimes(1)
})
