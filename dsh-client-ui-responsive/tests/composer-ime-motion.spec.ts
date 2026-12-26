// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { visibleViewport } from '../src/client/composer-popup-guard.ts'
import { COMPOSER_INSETS_CSS } from '../src/client/composer-insets.css.ts'

afterEach(() => {
  document.documentElement.removeAttribute('style')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([
  [288, 288, 432], // open
  [0, 0, 720], // close or reversal
  [148, 148, 572], // resized window
  [280, 0, 440], // older hosts can deliver target before the final overlap
  [0, 280, 440],
  [undefined, 260, 460], // pre-Android 11
  [undefined, undefined, 720],
])('keeps a popup visible at target %s, overlap %s without reading chat geometry', (target, overlap, expected) => {
  vi.stubGlobal('innerHeight', 720)
  vi.stubGlobal('visualViewport', undefined)
  const style = document.documentElement.style
  if (target !== undefined) style.setProperty('--dsh-android-page-ime-target', target + 'px')
  if (overlap !== undefined) style.setProperty('--dsh-android-page-ime-overlap', overlap + 'px')
  const read = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
  expect(visibleViewport()).toEqual({ top: 0, height: expected })
  expect(read).not.toHaveBeenCalled()
})

it('uses the smaller visual viewport after a pan and never installs transition CSS', () => {
  vi.stubGlobal('innerHeight', 720)
  vi.stubGlobal('visualViewport', { height: 300, offsetTop: 40 })
  document.documentElement.style.setProperty('--dsh-android-page-ime-target', '288px')
  expect(visibleViewport()).toEqual({ top: 40, height: 300 })
  expect(COMPOSER_INSETS_CSS).not.toMatch(/(?:animation|transition|transform)\s*:/)
})
