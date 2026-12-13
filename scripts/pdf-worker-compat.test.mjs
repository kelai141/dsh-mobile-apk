import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { finishFont, installWorkerBuiltins, lowerPdfPreview, pdfMap } from './lib/pdf-worker-compat.mjs'

test('only the official document preview chunk is eligible', async () => {
  for (const rel of ['another/lib/client.pdf.js', '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.js']) {
    assert.equal(await lowerPdfPreview(rel, 'other'), 'other')
  }
})

test('legacy Worker helpers run without the page and do not overwrite native methods', async () => {
  const context = {}
  runInNewContext('delete Promise.try; delete Promise.withResolvers; delete Uint8Array.prototype.toHex; delete Array.prototype.at; delete String.prototype.replaceAll', context)
  const run = script => runInNewContext(script, context)
  const bootstrap = '(' + installWorkerBuiltins + ')()'
  run(bootstrap)
  assert.equal(run('new Uint8Array([0, 4, 31, 255]).toHex()'), '00041fff')
  assert.equal(run('[1, 2, 3].at(-1)'), 3)
  assert.equal(run('[1, 2, 3].at(-Infinity)'), undefined)
  assert.equal(run('"A,B_C".replaceAll(/[,_]/g, "-")'), 'A-B-C')
  assert.equal(run('"A.B.C".replaceAll(".", () => "!")'), 'A!B!C')
  assert.equal(run('"ab".replaceAll("", "-")'), '-a-b-')
  assert.throws(() => run('"abc".replaceAll(/a/, "")'), /global/)
  assert.equal(await run('Promise.try((x,y) => x+y, 12, 5)'), 17)
  await assert.rejects(run('Promise.try(() => { throw new Error("broken") })'), /broken/)
  assert.equal(await run('const cap = Promise.withResolvers(); cap.resolve(22); cap.promise'), 22)
  run('const originals = [Promise.try, Promise.withResolvers, Array.prototype.at, Uint8Array.prototype.toHex, String.prototype.replaceAll]')
  run(bootstrap)
  assert.equal(run('[Promise.try, Promise.withResolvers, Array.prototype.at, Uint8Array.prototype.toHex, String.prototype.replaceAll].every((fn,i) => fn===originals[i])'), true)
})

test('preview map is local and stored values, including undefined, do not trigger recomputation', () => {
  class Legacy extends Map {}
  Object.defineProperty(Legacy.prototype, 'getOrInsertComputed', { value: undefined })
  const Local = pdfMap(Legacy)
  const cache = new Local()
  assert.equal(cache.getOrInsertComputed('font', () => undefined), undefined)
  assert.equal(cache.getOrInsertComputed('font', () => assert.fail('recomputed')), undefined)
  assert.equal(cache.getOrInsertComputed('other', key => key), 'other')
  assert.equal(Legacy.prototype.getOrInsertComputed, undefined)
  assert.equal(pdfMap(Local), Local)
})

test('only private font outputs use the bounded fallback; exact length avoids copying', () => {
  const buffer = Uint8Array.of(1, 2, 3, 4).buffer
  Object.defineProperty(buffer, 'transferToFixedLength', { value: undefined })
  assert.equal(finishFont(buffer, 4), buffer)
  assert.deepEqual([...new Uint8Array(finishFont(buffer, 2))], [1, 2])
  assert.throws(() => finishFont(buffer, 5), RangeError)
  assert.throws(() => finishFont(buffer, -1), RangeError)
  assert.equal(finishFont({ transferToFixedLength: n => 'native:' + n }, 3), 'native:3')
  const real = new ArrayBuffer(8)
  if (typeof real.transferToFixedLength === 'function') {
    assert.equal(finishFont(real, 6).byteLength, 6)
    assert.equal(real.byteLength, 0)
  }
})
