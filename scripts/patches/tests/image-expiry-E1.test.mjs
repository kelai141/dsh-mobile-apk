import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { versionedFixture } from './lib/fixture.mjs'
import { patchImageExpiry, EXPIRED_IMAGE_TEXT } from '../image-expiry-E1.mjs'
import { patchRequestPreview } from '../image-request-preview-P1.mjs'

function extract(source, name, injected = {}) {
  let start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, name)
  const end = source.indexOf('\n}', start)
  if (source.slice(start - 6, start) === 'async ') start -= 6
  return Function(...Object.keys(injected), source.slice(start, end + 2) + `; return ${name}`)(...Object.values(injected))
}
const packages = [['dsh-attachment-local', 'local'], ['dsh-llm-pi-ai', 'pi'], ['dsh-llm-deepseek', 'deepseek']]
const patched = new Map()
for (const [name, kind] of packages) patched.set(kind, patchImageExpiry(readFileSync(versionedFixture(name, 'lib/index.js'), 'utf8'), kind))

test('清理兼容补丁可重入，可与压缩补丁按两种顺序组合，三包语法正确', () => {
  for (const [name, kind] of packages) {
    const source = readFileSync(versionedFixture(name, 'lib/index.js'), 'utf8')
    const after = patched.get(kind)
    assert.equal(patchImageExpiry(after, kind), after)
    const windows = patchImageExpiry(source.replace(/\n/g, '\r\n'), kind)
    assert.equal(windows.replace(/\r\n/g, '\n'), after)
    assert.equal(patchImageExpiry(patchRequestPreview(source, kind), kind), patchRequestPreview(after, kind))
    const check = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: after, encoding: 'utf8' })
    assert.equal(check.status, 0, check.stderr)
  }
})

test('两种协议均将已清理图片替换为同一稳定占位，保留文字/当前图/已有淘汰记录且不改历史', () => {
  for (const kind of ['pi', 'deepseek']) {
    const project = extract(patched.get(kind), 'dshProjectMissingImages')
    const history = [{ role: 'user', content: [{ type: 'text', text: '继续' }, { type: 'image', attachment: { attachmentId: 'old' } }, { type: 'image', attachment: { attachmentId: 'current' } }, { type: 'image', offloaded: true, attachment: { attachmentId: 'offloaded' } }] }]
    const before = structuredClone(history), versions = new Map([['current', { bytes: 20 }]])
    const actual = project(history, versions)
    assert.deepEqual(history, before)
    assert.deepEqual(actual[0].content[1], { type: 'text', text: EXPIRED_IMAGE_TEXT })
    assert.deepEqual(actual[0].content[2], history[0].content[2])
    assert.deepEqual(actual[0].content[3], history[0].content[3])
    assert.deepEqual(project(history, versions), actual)
  }
})

function provider(kind, checkBudget) {
  const source = patched.get(kind)
  const imageRefs = content => content.filter(block => block.type === 'image').map(block => block.attachment)
  const shared = {
    dshProjectMissingImages: extract(source, 'dshProjectMissingImages'),
    uniqueRequestImageRefs: messages => messages.flatMap(message => imageRefs(message.content)),
    projectOffloadedImages: messages => messages,
  }
  if (kind === 'deepseek') {
    const prepare = extract(source, 'prepareImages', {
      ...shared, imageRefs, contentHasImage: content => imageRefs(content).length > 0,
      resolveRequestImageTarget: () => ({}), assertImagesFit: checkBudget,
    })
    const connection = { models: [{ id: 'vision', inputModalities: ['image'] }] }
    return (messages, attachments, signal) => prepare(messages, connection, 'vision', attachments, undefined, signal)
  }
  const requestImageTarget = () => ({})
  const prepareRequestImages = source.includes('function prepareRequestImages(')
    ? extract(source, 'prepareRequestImages', { collectImageRefs: extract(source, 'collectImageRefs'), requestImageTarget })
    : undefined
  const prepare = extract(source, 'toPiContextWithImages', {
    ...shared, requestImageTarget, prepareRequestImages,
    splitSystemPrompt: extract(source, 'splitSystemPrompt'),
    assertSupportedHistory() {},
    requiredImageOffload(messages, _budget, bytes) {
      checkBudget(messages)
      assert.equal(bytes(messages[0].content[1]), 3)
      return 0
    },
    requestImageBudgetFailure: checkBudget,
    appendSharedHistory: () => false,
    userContent: (content, versions) => ({ content, versions }),
    toolResultOf: (message, names, content) => content,
    piContext: (system, options, messages) => ({ messages, versions: messages[0].versions }),
  })
  return (messages, attachments, signal) => prepare({ messages, signal }, { attachments })
}

for (const kind of ['pi', 'deepseek']) {
  test(`${kind} projects missing files before budget checks and propagates other errors`, async () => {
    const history = [{ role: 'tool', content: ['old', 'current'].map(attachmentId => ({
      type: 'image', attachment: { attachmentId },
    })) }]
    const original = structuredClone(history)
    const expected = [{ type: 'text', text: EXPIRED_IMAGE_TEXT }, history[0].content[1]]
    const signal = new AbortController().signal
    let checks = 0
    const prepare = provider(kind, (messages, versions) => {
      checks++
      assert.deepEqual(messages[0].content, expected)
      if (versions) assert.deepEqual([...versions], [['current', { bytes: 3 }]])
    })
    const store = {
      async readImageRequest(ref, target, received) {
        assert.equal(received, signal)
        if (ref.attachmentId === 'old') throw Object.assign(new Error('gone'), { code: 'ATTACHMENT_NOT_FOUND' })
        return { bytes: 3 }
      },
    }
    const { messages, versions } = await prepare(history, store, signal)
    assert.deepEqual(messages[0].content, expected)
    assert.deepEqual([...versions], [['current', { bytes: 3 }]])
    for (const code of ['ATTACHMENT_CORRUPT', 'EACCES', 'ABORT_ERR']) {
      const error = Object.assign(new Error('read failed'), { code })
      await assert.rejects(prepare(history, { readImageRequest: async () => { throw error } }, signal), e => e === error)
    }
    assert.equal(checks, 1)
    assert.deepEqual(history, original)
  })
}
