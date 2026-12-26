// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { countDomScans, settle } from './dom-scan-counter.ts'
import { MobileFormMarker } from '../src/client/mobile/form-marker.ts'
import { HeaderPopups } from '../src/client/mobile/header-popups.ts'
import { MainPanelBackMount } from '../src/client/mobile/main-panel-back.ts'
import { ReferenceMenuEnhancer } from '../src/client/mobile/reference-menu.ts'
import { MobileSettingsNav } from '../src/client/mobile/settings-nav.ts'

it('skips document scans for streaming rows but handles mixed commits and inline dialogs', async () => {
  document.body.innerHTML = '<div data-chat-flow>' + '<p>history</p>'.repeat(1200) + '</div>'
  const flow = document.body.firstElementChild!
  const controls = [new MobileFormMarker(), new HeaderPopups(), new MainPanelBackMount(() => {}),
    new ReferenceMenuEnhancer(), new MobileSettingsNav()]
  for (const control of controls) control.attach()
  await settle()
  const counter = countDomScans()
  try {
    for (let i = 0; i < 8; i++) {
      flow.append(document.createElement('span'))
      await settle()
    }
    expect(counter.stats.documentCalls).toBe(0)
    flow.append(document.createElement('span'))
    const dialog = document.createElement('section')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    await settle()
    expect(document.documentElement.hasAttribute('data-dsh-modal-open')).toBe(true)
    dialog.remove()
    await settle()
    expect(document.documentElement.hasAttribute('data-dsh-modal-open')).toBe(false)
    flow.append(dialog)
    await settle()
    expect(document.documentElement.hasAttribute('data-dsh-modal-open')).toBe(true)
  } finally {
    counter.restore()
    for (const control of controls) control.detach()
    document.body.replaceChildren()
  }
})

it('does not scan the conversation on editor text replacements and still detects a portal in that commit', async () => {
  document.body.innerHTML = '<div data-chat-flow>' + '<p>history</p>'.repeat(1200) +
    '</div><div data-composer-seat><div contenteditable="true"><p>draft</p></div></div>'
  const editor = document.querySelector('[contenteditable] p')!
  const controls = [new MobileFormMarker(), new HeaderPopups(), new MainPanelBackMount(() => {}),
    new ReferenceMenuEnhancer(), new MobileSettingsNav()]
  for (const control of controls) control.attach()
  await settle()
  const counter = countDomScans()
  try {
    for (let i = 0; i < 8; i++) {
      editor.textContent = 'draft ' + i
      await settle()
    }
    expect(counter.stats.documentCalls).toBe(0)
    editor.textContent = 'next draft'
    const dialog = document.createElement('aside')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    await settle()
    expect(document.documentElement.hasAttribute('data-dsh-modal-open')).toBe(true)
    expect(counter.stats.documentCalls).toBeGreaterThan(0)
    dialog.remove()
    await settle()
    expect(document.documentElement.hasAttribute('data-dsh-modal-open')).toBe(false)
  } finally {
    counter.restore()
    for (const control of controls) control.detach()
    document.body.replaceChildren()
  }
})
