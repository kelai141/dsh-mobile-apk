// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { transform } from 'lightningcss'
import { COMPOSER_ROW_CSS } from '../src/client/composer-row.css.ts'
import { COMPOSER_INSETS_CSS } from '../src/client/composer-insets.css.ts'
import { MOBILE_CHAT_CSS } from '../src/client/mobile/mobile-chat.css.ts'
import { CHAT_SCROLLBAR_CSS } from '../src/client/mobile/chat-scrollbar.css.ts'
import { TO_BOTTOM_GUTTER_CSS } from '../src/client/to-bottom-gutter.css.ts'
import { TRAJECTORY_DETAILS_CSS } from '../src/client/trajectory-details.css.ts'

afterEach(() => {
  document.head.replaceChildren()
  document.body.replaceChildren()
  document.documentElement.removeAttribute('data-dsh-device-form')
})

const css = [COMPOSER_ROW_CSS, COMPOSER_INSETS_CSS, MOBILE_CHAT_CSS, CHAT_SCROLLBAR_CSS,
  TO_BOTTOM_GUTTER_CSS, TRAJECTORY_DETAILS_CSS].join('\n')

it('parses the injected sheets, including container queries, at the Chrome 83 build target', () => {
  const result = transform({ filename: 'chat.css', code: Buffer.from(css), targets: { chrome: 83 << 16 } })
  expect(result.warnings).toEqual([])
  expect(result.code.length).toBeGreaterThan(0)
})

it('uses the RC list, toolbar and history control without styling a nested scrollport or a portal', () => {
  // jsdom does not evaluate container queries. Parse the full sheets above,
  // and exercise only unconditional CSS here against the RC slot boundaries.
  const style = document.createElement('style')
  style.textContent = `
    [data-chat-flow] { font-size: 19px; line-height: 29px }
    .test_scroll { padding: 16px 32px }
    .test_card, .test_row { gap: 12px }
    button { min-height: 28px; min-width: 28px }
    ${MOBILE_CHAT_CSS.split('@container')[0]}
    ${COMPOSER_ROW_CSS.split('@media')[0]}
    ${CHAT_SCROLLBAR_CSS}
    ${TO_BOTTOM_GUTTER_CSS}`
  document.head.append(style)
  document.body.innerHTML = `
    <div data-conversation-content data-conversation-variant="main">
      <div data-conversation-scroll data-dsh-chat-scroll>
        <div data-chat-aside></div>
        <div><div tabindex="-1" class="test_scroll">
          <div data-chat-flow>
            <div data-chat-history="idle"><button id="older">More</button></div>
            <div data-slot="conversation.chat.flow">
              <div data-chat-flow-kind="turn-process"></div>
              <div data-chat-flow-key="answer"><div class="test_scroll" tabindex="-1" id="code"></div></div>
              <div data-chat-flow-kind="turn-process" hidden></div>
              <div data-chat-flow-key="queued" data-chat-steering-batch="start"></div>
            </div>
          </div>
          <div data-chat-turn-spacer></div>
        </div></div>
        <div class="test_toBottomSlot"><button aria-label="Back to bottom"></button></div>
        <div data-composer-seat><div class="test_card" data-composer-card>
          <div data-input-scroll></div><div class="test_row">
            <button class="test_add">+</button>
            <div data-slot="conversation.input.permission"><button class="test_trigger">Mode</button></div>
            <div data-slot="conversation.input.model"><button aria-haspopup="menu" aria-label="機種"></button></div>
            <button class="test_primary">Send</button>
          </div>
        </div></div>
      </div>
      <div data-dsh-chat-track aria-hidden="true"><div></div></div>
    </div>
    <button aria-haspopup="menu" aria-label="选择模型" id="outside"></button>`
  const computed = (selector: string) => getComputedStyle(document.querySelector(selector)!)
  for (const form of ['phone-portrait', 'phone-landscape']) {
    document.documentElement.setAttribute('data-dsh-device-form', form)
    expect(computed('.test_scroll').paddingLeft).toBe('16px')
    expect(computed('#code').paddingLeft).toBe('32px')
    expect(computed('[data-chat-flow]').fontSize).toBe('19px')
    expect(computed('[data-chat-flow]').lineHeight).toBe('29px')
    expect(computed('[data-chat-flow-key="answer"]').getPropertyValue('--dsh-chat-flow-gap')).toBe('10px')
    expect(computed('[data-chat-steering-batch]').getPropertyValue('--dsh-chat-flow-gap')).toBe('')
    expect(computed('.test_card').gap).toBe('4px')
    expect(computed('.test_row').gap).toBe('4px')
    expect(computed('#older').minHeight).toBe('44px')
    for (const button of document.querySelectorAll('.test_row button')) {
      const actual = getComputedStyle(button)
      expect([actual.minWidth, actual.minHeight]).toEqual(['44px', '44px'])
    }
    expect(computed('#outside').minHeight).toBe('28px')
    expect(computed('.test_toBottomSlot').position).toBe('sticky')
    expect(computed('[data-dsh-chat-track]').pointerEvents).toBe('none')
  }
  document.querySelector('[data-conversation-content]')!.setAttribute('data-conversation-variant', 'embedded')
  expect(computed('.test_scroll').paddingLeft).toBe('32px')
  document.documentElement.setAttribute('data-dsh-device-form', 'desktop-landscape')
  expect(computed('.test_card').gap).toBe('12px')
  expect(computed('.test_add').minHeight).toBe('28px')
})
