import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { hasAccountFeedbackEntry, patchAccountFeedbackEntry } from '../data/settings-account-feedback-entry.mjs'
import { FIXTURE_ENGINE, versionedFixture } from './lib/fixture.mjs'

const pkg = 'dsh-client-ui-settings-account'
const source = readFileSync(versionedFixture(pkg, 'lib', 'client.js'), 'utf8')
const item = source.match(/\{id:`contact`,label:t\(`contactUs`\),icon:[^}]+}\)\},/)?.[0]
const desktop = 'if(desktop){const controller=new DesktopOnboardingController('

function section(bundle, start, end) {
  const first = bundle.indexOf(start)
  const last = bundle.indexOf(end, first + start.length)
  assert.ok(first >= 0 && last > first, 'Missing bundle section starting at ' + start)
  return bundle.slice(first, last)
}

test('account feedback removes only the contact entry and keeps the surrounding menu intact', () => {
  assert.ok(item)
  assert.equal(hasAccountFeedbackEntry(source), false)
  const patched = patchAccountFeedbackEntry(source)
  assert.equal(hasAccountFeedbackEntry(patched), true)
  assert.equal(patchAccountFeedbackEntry(patched), patched)
  const menu = bundle => section(bundle, 'items:[{id:`settings`', '...signedIn?')
  assert.equal(menu(patched), menu(source).replace(item, ''))
  const hook = section(patched, 'if(typeof globalThis!==`undefined`){globalThis.__dshContactUs=', desktop)
  assert.equal(patched.replace(hook, ''), source.replace(item, ''))
})

test('the bridge opens the original form once with the current account and display context', () => {
  const patched = patchAccountFeedbackEntry(source)
  const open = []
  const profile = { status: 'ready', value: { id: 'sample' } }
  const context = {
    URL,
    config: { contactFormUrl: 'https://example.invalid/feedback', contactSource: 'test' },
    snapshot: { details: { profile } },
    nativePlatform: undefined,
    refreshAccount: assert.fail,
    navigator: { userAgent: 'Test Browser' },
    window: {
      screen: { width: 540, height: 960 },
      devicePixelRatio: 2,
      open: (...args) => open.push(args),
    },
  }
  const urlBuilder = section(patched, 'function contactUrl(', 'function authorizeUrlWithTheme(')
  const operations = section(patched, 'const operations={', desktop)
  runInNewContext(urlBuilder + operations, context, { timeout: 1000 })
  assert.equal(open.length, 0)
  context.__dshContactUs()
  assert.equal(open.length, 1)
  const [url, ...options] = open[0]
  assert.deepEqual(options, ['_blank', 'noopener,noreferrer'])
  const fields = new URL(url).searchParams
  assert.equal(fields.get('prefill_uid'), 'sample')
  assert.equal(fields.get('prefill_harness_version'), FIXTURE_ENGINE)
  assert.equal(fields.get('prefill_device_info'), 'Test Browser; screen_resolution=1080x1920')
  profile.status = 'signedOut'
  context.__dshContactUs()
  assert.equal(open.length, 2)
  assert.equal(new URL(open[1][0]).searchParams.has('prefill_uid'), false)
})

test('unknown, mixed and duplicate contact anchors are rejected', () => {
  assert.ok(item)
  for (const input of [
    source.replace(item, ''),
    source.replace('IconPaperPlaneOutline', 'IconUnknown'),
    source.replace(item, item + item),
    source.replace(item, item + '{id:`contact`,icon:other},'),
    source.replace(desktop, ''),
    source.replace(desktop, desktop + desktop),
    source.replace('contactUs(){', 'other(){'),
    source.replace('const operations={', 'const other={'),
  ]) {
    assert.equal(hasAccountFeedbackEntry(input), false)
    assert.throws(() => patchAccountFeedbackEntry(input))
  }
})

test('a partial bridge cannot pass as an applied patch', () => {
  const patched = patchAccountFeedbackEntry(source)
  for (const input of [
    source + '/* __dshContactUs */',
    patched + item,
    patched + 'globalThis.__dshContactUs=null',
    patched.replace('operations.contactUs()', 'operations.other()'),
    patched.replace('contactUs(){', 'other(){'),
  ]) {
    assert.equal(hasAccountFeedbackEntry(input), false)
    assert.throws(() => patchAccountFeedbackEntry(input))
  }
})

test('engine runner checks the installed bridge and refuses a damaged one without overwriting it', t => {
  const stage = mkdtempSync(join(tmpdir(), 'account-feedback-'))
  t.after(() => rmSync(stage, { recursive: true, force: true }))
  const file = join(stage, 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai', pkg, 'lib/client.js')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, source)
  const runner = fileURLToPath(new URL('../apply-patches.mjs', import.meta.url))
  const run = (mode, expected) => {
    const result = spawnSync(process.execPath, [
      runner, stage, mode, '--only', 'settings-account-feedback-entry', '--scope', 'engine',
    ], { encoding: 'utf8' })
    assert.equal(result.status, expected, result.stderr + result.stdout)
  }
  run('--check', 1)
  run('--apply', 0)
  run('--check', 0)
  run('--apply', 0)
  const patched = patchAccountFeedbackEntry(source)
  assert.equal(readFileSync(file, 'utf8'), patched)
  const damaged = patched.replace('operations.contactUs()', 'operations.other()')
  writeFileSync(file, damaged)
  run('--check', 1)
  run('--apply', 1)
  assert.equal(readFileSync(file, 'utf8'), damaged)
})
