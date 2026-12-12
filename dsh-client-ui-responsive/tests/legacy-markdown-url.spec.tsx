// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { MarkdownText, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'

it('#1923 renders the real markdown body when both URL statics and document-start are absent', () => {
  const source = readFileSync(resolve('../dsh-host-web-compat/lib/index.js'), 'utf8')
  const script = source.match(/<script data-dsh-url-statics>([\s\S]*?)<\/script>/)![1]
  const NativeURL = window.URL
  class LegacyURL extends NativeURL {}
  for (const name of ['canParse', 'parse']) {
    Object.defineProperty(LegacyURL, name, { value: undefined, configurable: true })
  }
  const render = (body: string) => renderToStaticMarkup(
    <MarkdownText text={'Assistant body ' + body} labels={{ code: {}, footnotes: 'Notes' } as MarkdownLabels} />,
  )
  try {
    window.URL = LegacyURL
    const link = '[manual](https://example.org/docs)'
    const image = '![figure](https://example.org/img.png)'
    expect(() => render(link)).toThrow(/canParse/)
    expect(() => render(image)).toThrow(/canParse/)
    new Function('window', script)(window)
    expect(render(link)).toContain('https://example.org/docs')
    expect(render(image)).toContain('Assistant body')
    expect(render(link + ' ' + image)).toContain('figure')
  } finally {
    window.URL = NativeURL
  }
})
