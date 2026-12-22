// @vitest-environment jsdom
// LightboxZoom unit tests: the gesture belongs to the picture, never to the page.
//
// The bug this guards: a pinch inside the preview used to be served by Chromium's page-level
// zoom, so the visual viewport scaled and the whole UI (header, conversation, composer) grew
// with the image. The contract these cases pin down is therefore "only the <img> moves":
//  - the transform lands on the lightbox image and on nothing else;
//  - a gesture that starts on the mask (the documented close path) never zooms;
//  - every close path drops the transform, so it cannot leak into the next message;
//  - a second, different image starts from 1x instead of inheriting the previous zoom.
//
// jsdom ships no layout, so getBoundingClientRect is stubbed per image: the module only uses
// it to turn a pointer position into a transform-origin fraction.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { LightboxZoom, lightboxImage, ZOOM_TARGET_ATTR } from '../src/client/mobile/lightbox-zoom.ts'

/** Build one preview dialog shaped like the upstream lightbox: backdrop > stage > mask + img. */
function mountPreview(): { dialog: HTMLElement; stage: HTMLElement; img: HTMLImageElement; mask: HTMLElement } {
  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  const stage = document.createElement('div')
  const mask = document.createElement('div')
  mask.setAttribute('aria-hidden', 'true')
  const img = document.createElement('img')
  img.setAttribute(ZOOM_TARGET_ATTR, '')
  stage.append(mask, img)
  dialog.append(stage)
  document.body.append(dialog)
  return { dialog, stage, img, mask }
}

/** Give an element a layout box; jsdom reports zeros otherwise. */
function box(el: Element, left: number, top: number, width: number, height: number): void {
  ;(el as HTMLElement).getBoundingClientRect = () => ({
    x: left, y: top, left, top, width, height, right: left + width, bottom: top + height,
    toJSON: () => ({}),
  }) as DOMRect
}

/** One pointer event; jsdom has no PointerEvent constructor, so a MouseEvent carries the fields. */
function pointer(type: string, target: EventTarget, id: number, x: number, y: number): Event {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })
  Object.defineProperty(event, 'pointerId', { value: id })
  Object.defineProperty(event, 'timeStamp', { value: Date.now() })
  target.dispatchEvent(event)
  return event
}

describe('lightboxImage', () => {
  it('resolves the picture inside a preview dialog', () => {
    const { dialog, img } = mountPreview()
    expect(lightboxImage(dialog)).toBe(img)
  })

  it('resolves a flat preview whose image is a direct child', () => {
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    const mask = document.createElement('div')
    mask.setAttribute('aria-hidden', 'true')
    const img = document.createElement('img')
    dialog.append(mask, img)
    expect(lightboxImage(dialog)).toBe(img)
  })

  it('returns null for a dialog that draws no picture', () => {
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.append(document.createElement('div'))
    expect(lightboxImage(dialog)).toBeNull()
  })
})

describe('LightboxZoom', () => {
  let zoom: LightboxZoom

  beforeEach(() => { zoom = new LightboxZoom(); zoom.attach() })
  afterEach(() => { zoom.detach(); document.body.replaceChildren() })

  it('scales the picture on a two-finger spread and leaves every ancestor untouched', () => {
    const { dialog, stage, img } = mountPreview()
    box(img, 40, 100, 300, 200)
    pointer('pointerdown', img, 1, 100, 200)
    pointer('pointerdown', img, 2, 200, 200)
    pointer('pointermove', img, 2, 300, 200)
    expect(img.style.transform).toMatch(/^scale\(2\./)
    // The promise to the user: the surroundings do not move.
    expect(stage.style.transform).toBe('')
    expect(dialog.style.transform).toBe('')
    expect(zoom.currentZoom()).toBeGreaterThan(1)
  })

  it('never zooms when the gesture starts on the mask', () => {
    const { img, mask } = mountPreview()
    box(img, 0, 0, 300, 200)
    pointer('pointerdown', mask, 1, 100, 100)
    pointer('pointerdown', mask, 2, 200, 100)
    pointer('pointermove', mask, 2, 400, 100)
    expect(img.style.transform).toBe('')
    expect(zoom.currentZoom()).toBe(1)
  })

  it('clamps the pinch to the documented bounds', () => {
    const { img } = mountPreview()
    box(img, 0, 0, 300, 200)
    pointer('pointerdown', img, 1, 100, 100)
    pointer('pointerdown', img, 2, 200, 100)
    pointer('pointermove', img, 2, 9000, 100)
    expect(zoom.currentZoom()).toBe(5)
  })

  it('toggles between fitted and reading scale on a double tap', () => {
    const { img } = mountPreview()
    box(img, 0, 0, 300, 200)
    pointer('pointerdown', img, 1, 150, 100)
    pointer('pointerup', img, 1, 150, 100)
    pointer('pointerdown', img, 2, 150, 100)
    pointer('pointerup', img, 2, 150, 100)
    expect(zoom.currentZoom()).toBe(2.5)
    pointer('pointerdown', img, 3, 150, 100)
    pointer('pointerup', img, 3, 150, 100)
    pointer('pointerdown', img, 4, 150, 100)
    pointer('pointerup', img, 4, 150, 100)
    expect(zoom.currentZoom()).toBe(1)
  })

  it.each([[400, 600], [600, 400]])('keeps an off-centre point under the fingers on a second pinch (%i × %i)', (width, height) => {
    const { img } = mountPreview()
    const left = 20, top = 40
    const cx = left + width / 2, cy = top + height / 2
    box(img, left, top, width, height)
    for (const id of [1, 2]) {
      pointer('pointerdown', img, id, cx, cy)
      pointer('pointerup', img, id, cx, cy)
    }
    // The browser now reports the transformed rectangle. Pinch away from the double tap.
    const start = zoom.currentZoom()
    expect(start).toBe(2.5)
    box(img, cx - width * start / 2, cy - height * start / 2, width * start, height * start)
    const x = cx - 100, y = cy + 100
    pointer('pointerdown', img, 3, x - 60, y)
    pointer('pointerdown', img, 4, x + 60, y)
    pointer('pointermove', img, 4, x + 61, y)

    // Project the same point of the source image through the new CSS transform.
    const scale = Number(img.style.transform.match(/scale\((.+)\)/)?.[1])
    const [ox, oy] = img.style.transformOrigin.split(' ').map(value => parseFloat(value) / 100)
    expect(scale).toBeCloseTo(start * 121 / 120, 3)
    const movedX = left + ox * width * (1 - scale) + (width / 2 - 100 / start) * scale
    const movedY = top + oy * height * (1 - scale) + (height / 2 + 100 / start) * scale
    expect(Math.abs(movedX - (x + 0.5))).toBeLessThan(0.2)
    expect(Math.abs(movedY - y)).toBeLessThan(0.2)
    pointer('pointermove', img, 4, x - 50, y)
    expect(zoom.currentZoom()).toBe(1)
    expect(img.style.transform).toBe('')
  })


  it.each(['viewport', 'fit box'])('reanchors a live pinch when the %s resizes', source => {
    const { img } = mountPreview()
    let onFit: ((entries: unknown[]) => void) | undefined
    const disconnect = vi.fn()
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: (entries: unknown[]) => void) { onFit = cb }
      observe() {}
      disconnect = disconnect
    })
    try {
      box(img, 40, 250, 320, 160)
      for (const id of [1, 2]) {
        pointer('pointerdown', img, id, 200, 330)
        pointer('pointerup', img, id, 200, 330)
      }
      expect(zoom.currentZoom()).toBe(2.5)
      box(img, -200, 130, 800, 400)
      pointer('pointerdown', img, 3, 200, 265)
      pointer('pointerdown', img, 4, 280, 265)

      // Fit changes from 320x160 to 620x310. Both original fingers stay down.
      const w = 620, h = 310, l = 40, t = 45, z = 2.5
      const x0 = l + w * (1 - z) / 2, y0 = t + h * (1 - z) / 2
      box(img, x0, y0, w * z, h * z)
      if (source === 'viewport') window.dispatchEvent(new Event('resize'))
      else onFit?.([{target: img, contentRect: {width: w, height: h}}])

      pointer('pointermove', img, 3, 232, 273)
      pointer('pointermove', img, 4, 312, 273)
      // The content at (240,265) immediately after layout should track the 32x8 move.
      const [ox, oy] = img.style.transformOrigin.split(' ').map(v => parseFloat(v) / 100)
      expect(zoom.currentZoom()).toBe(2.5)
      expect(Math.abs(l + ox * w * (1 - z) + (240 - x0) - 272)).toBeLessThan(0.2)
      expect(Math.abs(t + oy * h * (1 - z) + (265 - y0) - 273)).toBeLessThan(0.2)
      pointer('pointerup', img, 3, 232, 273)
      expect(disconnect).toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('does not treat a drag as a double tap', () => {
    const { img } = mountPreview()
    box(img, 0, 0, 300, 200)
    pointer('pointerdown', img, 1, 100, 100)
    pointer('pointermove', img, 1, 160, 100)
    pointer('pointerup', img, 1, 160, 100)
    pointer('pointerdown', img, 2, 100, 100)
    pointer('pointermove', img, 2, 160, 100)
    pointer('pointerup', img, 2, 160, 100)
    expect(zoom.currentZoom()).toBe(1)
  })

  it('drops the transform when the preview closes with Escape', () => {
    const { img } = mountPreview()
    box(img, 0, 0, 300, 200)
    pointer('pointerdown', img, 1, 100, 100)
    pointer('pointerdown', img, 2, 200, 100)
    pointer('pointermove', img, 2, 300, 100)
    expect(img.style.transform).not.toBe('')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(img.style.transform).toBe('')
    expect(zoom.currentZoom()).toBe(1)
  })

  it('starts a different picture at 1x instead of inheriting the zoom', () => {
    const first = mountPreview()
    box(first.img, 0, 0, 300, 200)
    pointer('pointerdown', first.img, 1, 100, 100)
    pointer('pointerdown', first.img, 2, 200, 100)
    pointer('pointermove', first.img, 2, 300, 100)
    expect(zoom.currentZoom()).toBeGreaterThan(1)

    document.body.replaceChildren()
    const second = mountPreview()
    box(second.img, 0, 0, 300, 200)
    pointer('pointerdown', second.img, 3, 100, 100)
    expect(second.img.style.transform).toBe('')
    expect(zoom.currentZoom()).toBe(1)
  })

  it('leaves no transform behind after reset', () => {
    const { img } = mountPreview()
    box(img, 0, 0, 300, 200)
    pointer('pointerdown', img, 1, 100, 100)
    pointer('pointerdown', img, 2, 200, 100)
    pointer('pointermove', img, 2, 300, 100)
    zoom.reset()
    expect(img.style.transform).toBe('')
    expect(img.style.transformOrigin).toBe('')
  })
})
