// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { ComposerImeMotion } from '../src/client/composer-ime-motion.ts'

const TARGET = '--dsh-android-page-ime-target'
const DURATION = '--dsh-android-page-ime-duration'
const LAYOUT = '--dsh-page-ime-layout'
let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.documentElement.removeAttribute('style')
  document.body.replaceChildren()
})

function changeTarget(target: number): void {
  document.documentElement.style.setProperty(TARGET, `${target}px`)
  window.dispatchEvent(new Event('dsh-page-ime-change'))
}

function mount() {
  document.body.innerHTML = `
    <div data-conversation-content data-content-phase="active">
      <div data-conversation-scroll><div data-composer-seat></div></div>
    </div>`
  const scroll = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
  const seat = scroll.querySelector<HTMLElement>('[data-composer-seat]')!
  const style = document.documentElement.style
  const layout = () => Number.parseFloat(style.getPropertyValue(LAYOUT))
  let offset = 0
  vi.spyOn(seat, 'getClientRects').mockReturnValue([{ width: 300 }] as unknown as DOMRectList)
  vi.spyOn(seat, 'getBoundingClientRect').mockImplementation(() => ({ top: 600 - layout() + offset, bottom: 700 - layout() + offset }) as DOMRect)
  const animate = vi.fn(() => Object.assign(new EventTarget(), {
    pause: vi.fn(), currentTime: 0,
    cancel() { offset = 0 },
  }) as unknown as Animation)
  Object.assign(scroll, { animate })
  Object.assign(seat, { animate })
  style.setProperty(DURATION, '180ms')
  changeTarget(0)
  dispose = new ComposerImeMotion().attach()
  return { animate, layout, setOffset: (value: number) => { offset = value } }
}

it('moves the layer on open before committing layout, and expands once on close', () => {
  const { animate, layout } = mount()
  changeTarget(250)
  expect(layout()).toBe(0)
  expect(animate).toHaveBeenLastCalledWith([
    { transform: 'translate3d(0, 0px, 0)' }, { transform: 'translate3d(0, -250px, 0)' },
  ], expect.objectContaining({ duration: 180 }))
  // Intermediate Android samples use the same event, without a new target.
  window.dispatchEvent(new Event('dsh-page-ime-change'))
  expect(animate).toHaveBeenCalledTimes(1)
  animate.mock.results[0].value.dispatchEvent(new Event('finish'))
  expect(layout()).toBe(250)
  changeTarget(0)
  expect(layout()).toBe(0)
  expect(animate).toHaveBeenLastCalledWith([
    { transform: 'translate3d(0, -250px, 0)' }, { transform: 'translate3d(0, 0px, 0)' },
  ], expect.objectContaining({ duration: 180 }))
})

it('reverses from the painted position and ignores a canceled animation completion', () => {
  const { animate, layout, setOffset } = mount()
  changeTarget(250)
  setOffset(-90)
  changeTarget(0)
  expect(animate).toHaveBeenLastCalledWith([
    { transform: 'translate3d(0, -90px, 0)' }, { transform: 'translate3d(0, 0px, 0)' },
  ], expect.objectContaining({ duration: 180 }))
  animate.mock.results[0].value.dispatchEvent(new Event('finish'))
  expect(layout()).toBe(0)
})


function sample(target: number, overlap: number): void {
  document.documentElement.style.setProperty('--dsh-android-page-ime-overlap', overlap + 'px')
  changeTarget(target)
}

it('tracks native progress and settles on the last inset even when finish is delayed', () => {
  const { animate, layout } = mount()
  sample(300, 0)
  const opening = animate.mock.results[0].value
  expect(opening.pause).not.toHaveBeenCalled()
  opening.currentTime = 40
  sample(300, 60)
  expect(opening.currentTime).toBe(40)
  // Simulate a sample arriving well after the compositor has passed it.
  opening.currentTime = 90
  sample(300, 100)
  expect(opening.currentTime).toBe(90)
  // An inset ahead of the compositor can still pull it forward.
  sample(300, 200)
  expect(opening.currentTime).toBe(120)
  expect(layout()).toBe(0)
  sample(300, 300)
  expect(layout()).toBe(300)
  sample(0, 300)
  const closing = animate.mock.results[1].value
  expect(closing.pause).not.toHaveBeenCalled()
  sample(0, 75)
  expect(closing.currentTime).toBe(135)
  sample(0, 0)
  expect(document.querySelector('[data-dsh-ime-motion]')).toBeNull()
  expect(layout()).toBe(0)
})

it('skips a coalesced animation and settles if the bridge loses the end sample', () => {
  vi.useFakeTimers()
  try {
    const { animate, layout } = mount()
    sample(260, 260)
    expect(animate).not.toHaveBeenCalled()
    expect(layout()).toBe(260)
    sample(0, 260)
    vi.advanceTimersByTime(300)
    expect(document.querySelector('[data-dsh-ime-motion]')).toBeNull()
    expect(layout()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('anchors the first delivered sample to the bottom even when the seat grows on close', () => {
  const { animate, setOffset } = mount()
  sample(300, 80)
  expect(animate.mock.calls[0]).toEqual([
    [{ transform: 'translate3d(0, -80px, 0)' }, { transform: 'translate3d(0, -300px, 0)' }],
    expect.anything(),
  ])
  sample(300, 300)
  setOffset(20)
  sample(0, 201)
  expect(animate.mock.calls[1]).toEqual([
    [{ transform: 'translate3d(0, -201px, 0)' }, { transform: 'translate3d(0, 0px, 0)' }],
    expect.anything(),
  ])
})

it('starts a sampled reversal at the painted seat bottom, not the latest native inset', () => {
  const { animate, layout, setOffset } = mount()
  sample(300, 0)
  setOffset(-140)
  sample(0, 70)
  expect(animate).toHaveBeenLastCalledWith([
    { transform: 'translate3d(0, -140px, 0)' }, { transform: 'translate3d(0, 0px, 0)' },
  ], expect.anything())
  expect(layout()).toBe(0)
  sample(0, 0)
  expect(document.querySelector('[data-dsh-ime-motion]')).toBeNull()
})

it('returns smoothly if the keyboard reverses before any native progress is delivered', () => {
  const { animate, layout, setOffset } = mount()
  sample(300, 0)
  setOffset(-90)
  sample(0, 0)
  expect(animate).toHaveBeenLastCalledWith([
    { transform: 'translate3d(0, -90px, 0)' }, { transform: 'translate3d(0, 0px, 0)' },
  ], expect.anything())
  const returning = animate.mock.results[1].value
  sample(0, 0)
  expect(document.querySelector('[data-dsh-ime-motion]')).not.toBeNull()
  returning.dispatchEvent(new Event('finish'))
  expect(document.querySelector('[data-dsh-ime-motion]')).toBeNull()
  expect(layout()).toBe(0)
})
