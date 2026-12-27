import assert from 'node:assert/strict'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { versionedFixture } from './lib/fixture.mjs'

const completions = 'dist/api/openai-completions.js'
const packageName = '@earendil-works/pi-ai'

// Import with an independent overlay so historical pins still run on every build.
async function planner(t, pin) {
  const scripts = mkdtempSync(join(tmpdir(), 'pi-streaming-'))
  t.after(() => rmSync(scripts, { recursive: true, force: true }))
  const patches = join(scripts, 'scripts', 'patches')
  mkdirSync(join(patches, 'upstream'), { recursive: true })
  mkdirSync(join(scripts, 'scripts', 'snapshot-config'))
  writeFileSync(join(scripts, 'scripts', 'contract.json'), '{}')
  writeFileSync(join(scripts, 'scripts', 'snapshot-config', 'engine-overlay.json'),
    JSON.stringify({ pins: { [packageName]: pin } }))
  for (const file of ['engine-versions.mjs', 'pi-upstream-streaming-020.mjs']) {
    copyFileSync(new URL('../' + file, import.meta.url), join(patches, file))
  }
  const patch = 'upstream/pi-ai-' + pin + '.patch'
  const path = join(patches, patch)
  if (['1.3.0', '1.9.0', '1.11.0'].includes(pin)) copyFileSync(new URL('../' + patch, import.meta.url), path)
  const module = await import(pathToFileURL(join(patches, 'pi-upstream-streaming-020.mjs')).href)
  return { plan: module.planPiStreaming, path, files: module.PI_STREAMING_FILES }
}

test('the current streaming patch stays idempotent on the captured pi-ai package', async t => {
  const read = file => readFileSync(versionedFixture('pi-ai', file), 'utf8')
  const pin = JSON.parse(read('package.json')).version
  const { plan, files } = await planner(t, pin)
  const applied = plan('', read)
  assert.equal(files.length, pin === '1.3.0' ? 6 : 1)
  assert.deepEqual(applied.map(item => item.file), files)
  assert.ok(applied.every(item => item.before !== item.after))
  const staged = new Map(applied.map(item => [item.file, item.after]))
  assert.ok(plan('', file => staged.get(file) ?? read(file)).every(item => item.before === item.after))
})

test('the six captured PI providers keep incremental argument parsing and completion events', () => {
  const providers = {
    'anthropic-messages': 'open.block.arguments = open.arguments.append(event.delta.partial_json);',
    'bedrock-converse-stream': 'block.arguments = open.arguments.append(delta.toolUse.input || "");',
    'mistral-conversations': 'output.content[open.contentIndex].arguments = open.arguments.append(argsDelta);',
    'openai-completions': 'block.arguments = input.arguments.append(delta);',
    'openai-responses-shared': 'slot.block.arguments = slot.input.arguments.append(event.delta);',
    'pi-messages': 'partial.content[event.contentIndex].arguments = args.append(event.delta);',
  }
  for (const [name, append] of Object.entries(providers)) {
    const bytes = readFileSync(versionedFixture('pi-ai', 'dist', 'api', name + '.js'), 'utf8')
    assert.equal(bytes.split(append).length, 2, name + ': expected one incremental argument parser')
    for (const event of ['toolcall_delta', 'toolcall_end']) assert.ok(bytes.includes('"' + event + '"'), name + ': ' + event)
  }
})

// Reconstruct the three disjoint input contexts without vendoring the full provider.
function contexts(patch) {
  const hunks = readFileSync(patch, 'utf8').split(/^@@ .*\n/m).slice(1)
  assert.equal(hunks.length, 3)
  return hunks.map(hunk => hunk.split('\n').filter(line => line.startsWith(' '))
    .map(line => line.slice(1) + '\n').join('')).join('\n')
}

function provider(source, version = '1.9.0') {
  return file => {
    if (file === 'package.json') return JSON.stringify({ name: packageName, version })
    assert.equal(file, completions)
    return source
  }
}

test('pi-ai 1.9.0 captures and replays Gemini signatures in one provider only', async t => {
  const { plan, files, path } = await planner(t, '1.9.0')
  assert.deepEqual(files, [completions])
  const input = contexts(path)
  const applied = plan('', provider(input))
  assert.equal(applied.length, 1)
  const [{ before, after }] = applied
  assert.equal(before, input)
  assert.match(after, /block\.thoughtSignature = geminiThoughtSignature;/)
  assert.match(after, /!decodeLegacyToolCallReasoningDetail\(tc\.thoughtSignature\)/)
  assert.match(after, /thought_signature: geminiThoughtSignature/)
  assert.deepEqual(plan('', provider(after)), [{ file: completions, before: after, after }])
})

test('a later tool-call guard cannot hide drift or duplicate signature contexts', async t => {
  const { plan, path } = await planner(t, '1.9.0')
  const source = contexts(path)
  const [{ after }] = plan('', provider(source))
  for (const input of [source.replace('state.input', 'other.input'), source + source, after + after,
    after.replace('thought_signature: geminiThoughtSignature', 'thought_signature: undefined')]) {
    assert.throws(() => plan('', provider(input + '\n// dsh-mobile tool_call guard (G2)\n')), /context drift/)
  }
})

test('the selected pin rejects a different manifest and modified upstream bytes', async t => {
  const { plan, path } = await planner(t, '1.9.0')
  const input = contexts(path)
  assert.throws(() => plan('', provider(input, '1.3.0')), /requires @earendil-works\/pi-ai@1\.9\.0/)
  appendFileSync(path, '\n')
  assert.throws(() => plan('', provider(input)), /SHA-256 mismatch/)
})

test('an unknown pin stops the planner before reading the package', async t => {
  const { plan } = await planner(t, '1.9.1')
  assert.throws(() => plan('', () => assert.fail('unexpected read')), /no official streaming patch registered/)
})
