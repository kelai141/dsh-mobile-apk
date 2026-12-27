import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { hasMobilePreviewNotice, patchMobilePreviewNotice } from '../data/mobile-preview-notice.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const original = readFileSync(versionedFixture('dsh-client-ui-settings-models', 'lib', 'client.js'), 'utf8')
const desktop = /0\.2|桌面端|desktop|デスクトップ|escritorio|de bureau|настольное/iu

// Evaluate only the static translations, with the same paragraph break as the modal.
function paragraphs(source) {
  const entries = source.matchAll(/(?:\bwelcomeBody|"welcomeBody"):(`[^`$]*`)/g)
  return Array.from(entries, ([, literal]) => new Script(literal).runInNewContext().split('\n\n'))
}

test('all preview notices describe Android and preserve the community paragraph', () => {
  const before = paragraphs(original)
  const after = paragraphs(patchMobilePreviewNotice(original))
  assert.equal(before.length, 8)
  assert.equal(after.length, before.length)
  assert.equal(hasMobilePreviewNotice(original), false)
  for (const [index, [intro]] of after.entries()) {
    assert.match(before[index][0], desktop)
    assert.match(intro, /Android/)
    assert.doesNotMatch(intro, desktop)
    assert.match(intro, /API/)
    // German keeps both topics in one paragraph. Preserve everything from the
    // API notice onward, including the original paragraph boundaries.
    const originalIntro = before[index][0]
    assert.match(originalIntro, /API/)
    assert.equal(intro.slice(intro.indexOf('API')), originalIntro.slice(originalIntro.indexOf('API')))
    assert.deepEqual(after[index].slice(1), before[index].slice(1))
  }
  assert.ok(after.some(([intro]) => /preview.*feedback.*developer features in settings/.test(intro)))
  assert.ok(after.some(([intro]) => /预览阶段.*反馈.*设置中开启面向开发者的进阶功能/.test(intro)))
})

test('the patch is idempotent and leaves the welcome controller and unrelated strings alone', () => {
  const source = original + '\nconst example = "DeepSeek Harness 0.2 is still in preview"'
  const patched = patchMobilePreviewNotice(source)
  const omitCopy = text => text.replace(/(welcomeBody"?):`[^`]*`/g, '$1')
  assert.equal(omitCopy(patched), omitCopy(source))
  assert.ok(hasMobilePreviewNotice(patched))
  assert.equal(patchMobilePreviewNotice(patched), patched)
})

test('rejects missing, duplicate, changed and partially patched translations', () => {
  const patched = patchMobilePreviewNotice(original)
  for (const drift of [
    original.replace('"welcomeBody":', '"renamedBody":'),
    original.replace('Aviso previo', 'Vorschauhinweis'),
    original.replace('DeepSeek Harness is still', 'DeepSeek Harness 0.2 is still'),
    original.replace('DeepSeek Harness is still', 'DeepSeek Harness 1.0 is still'),
    original.replace('DeepSeek Harness is still', 'DeepSeek Harness for Android is still'),
    original.replace('新的桌面端', '更新后的桌面端'),
    patched.replace('DeepSeek Harness para Android', 'DeepSeek Harness 0.2'),
    patched.replace('advanced developer features in settings', 'desktop features'),
  ]) {
    assert.equal(hasMobilePreviewNotice(drift), false)
    assert.throws(() => patchMobilePreviewNotice(drift), /unexpected or partially patched translations/)
  }
})
