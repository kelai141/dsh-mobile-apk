// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { MOBILE_TABLE_CSS } from '../src/client/mobile/mobile-table.css.ts'

describe('MOBILE_TABLE_CSS WebView 83 compatibility', () => {
  it('styles wide table cells without :is() or :has() selectors', () => {
    const declarations = MOBILE_TABLE_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(declarations).not.toContain(':is(')
    expect(declarations).not.toContain(':has(')
    expect(declarations).toMatch(/\[data-dsh-frame\] \.md-table-wide th,\s*\[data-dsh-frame\] \.md-table-wide td\s*\{[^}]*min-width:\s*100px;/)
  })
})
