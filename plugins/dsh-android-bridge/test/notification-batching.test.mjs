import test from 'node:test'
import assert from 'node:assert/strict'
import { createAppendBatcher } from '../lib/shared-notifications.js'

function fixture(options = {}) {
  let writable = false
  let timer
  const writes = []
  const delays = []
  const warnings = []
  const batch = createAppendBatcher('mock', {
    setTimer(fn, ms) {
      assert.equal(timer, undefined)
      delays.push(ms)
      timer = fn
      return fn
    },
    clearTimer(handle) {
      assert.equal(timer, handle)
      timer = undefined
    },
    append(_, text) {
      writes.push(text)
      if (!writable) throw Error('disk full')
    },
    warn: msg => warnings.push(msg),
    ...options,
  })
  return {
    batch, writes, delays, warnings,
    tick() { const fn = timer; timer = undefined; fn() },
    allow() { writable = true },
    timer() { return timer },
  }
}

test('a lone failed final report retries without any new session event', () => {
  const f = fixture()
  f.batch.push('last', true)
  f.tick()
  assert.equal(f.batch.pending(), true)
  assert.deepEqual(f.delays, [100, 500])
  f.allow()
  f.tick()
  assert.deepEqual(f.writes, ['last\n', 'last\n'])
  assert.equal(f.batch.pending(), false)
  assert.equal(f.timer(), undefined)
})

test('burst during disk failure is bounded and uses UTF-8 byte sizes for batching', () => {
  const f = fixture()
  for (let i = 0; i < 256; i++) f.batch.push('X'.repeat(1023))
  assert.equal(f.writes.length, 1)
  for (let i = 0; i < 8; i++) f.tick()
  assert.equal(f.writes.length, 9)
  assert.equal(f.delays.at(-1), 30000)
  f.allow()
  f.batch.flush()
  assert.equal(f.writes.slice(9).join('').length, 256 * 1024)
  assert.equal(f.batch.pending(), false)
  f.batch.push('汉'.repeat(24000))
  assert.equal(Buffer.byteLength(f.writes.at(-1)), 72001)
  assert.equal(f.timer(), undefined)
})

test('progress cannot evict a final report and dispose stops retries', () => {
  const f = fixture({ maxBytes: 5, maxPendingBytes: 10 })
  f.batch.push('done', true)
  f.batch.push('old')
  f.batch.push('new')
  f.batch.push('end', true)
  f.batch.push('lost')
  f.allow()
  f.tick()
  assert.equal(f.writes.slice(1).join(''), 'done\nend\n')
  assert.ok(f.warnings.some(w => w.includes('dropped=')))
  f.batch.push('x')
  f.batch.dispose()
  assert.equal(f.timer(), undefined)
  assert.equal(f.batch.pending(), false)
})

test('an append callback cannot recursively flush the active records', () => {
  const calls = []
  const f = fixture({ maxBytes: 1, append(_, text) {
    calls.push(text)
    if (calls.length === 1) f.batch.push('two')
  } })
  f.batch.push('one')
  f.tick()
  assert.deepEqual(calls, ['one\n', 'two\n'])
})
