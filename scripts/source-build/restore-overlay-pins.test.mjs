#!/usr/bin/env node
// restore-overlay-pins 的判别力用例（坑 201）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mergeFirstPartyPins, verifySourceOverlay } from './restore-overlay-pins.mjs'

const omitted = [
  { name: '@deepseek-ai/dsh-app-boot', version: '0.1.7-rc.2' },
  { name: '@deepseek-ai/dsh-agent-default-model', version: '0.1.7-rc.2' },
]

test('摘除的钉并回 packages，其余字段原样保留', () => {
  const overlay = {
    engineVersion: '0.1.7-rc.2',
    packages: { '@deepseek-ai/dsh-web-app': '0.1.7-rc.2' },
    vendorTop: { 'partial-json': '0.1.7' },
    pins: { semver: '7.6.0' },
  }
  const merged = mergeFirstPartyPins(overlay, omitted)
  assert.equal(merged.packages['@deepseek-ai/dsh-app-boot'], '0.1.7-rc.2')
  assert.equal(merged.packages['@deepseek-ai/dsh-agent-default-model'], '0.1.7-rc.2')
  assert.equal(merged.packages['@deepseek-ai/dsh-web-app'], '0.1.7-rc.2')
  assert.equal(merged.engineVersion, '0.1.7-rc.2')
  assert.deepEqual(merged.vendorTop, { 'partial-json': '0.1.7' })
  assert.deepEqual(merged.pins, { semver: '7.6.0' })
})

test('不改动入参（纯函数）', () => {
  const overlay = { packages: {} }
  mergeFirstPartyPins(overlay, omitted)
  assert.deepEqual(overlay.packages, {})
})

test('重复归还同一版本幂等', () => {
  const once = mergeFirstPartyPins({ packages: {} }, omitted)
  const twice = mergeFirstPartyPins(once, omitted)
  assert.deepEqual(twice, once)
})

test('同名不同版判红（登记表内部不自洽不得静默择一）', () => {
  const overlay = { packages: { '@deepseek-ai/dsh-app-boot': '0.1.6' } }
  assert.throws(() => mergeFirstPartyPins(overlay, omitted), /第一方 overlay 钉冲突/)
})

test('摘除清单缺席或为空判红（不得在缺钉状态下静默放行）', () => {
  assert.throws(() => mergeFirstPartyPins({ packages: {} }, undefined), /未记录被摘除的第一方 overlay 钉/)
  assert.throws(() => mergeFirstPartyPins({ packages: {} }, []), /未记录被摘除的第一方 overlay 钉/)
})

test('钉形态不合法判红', () => {
  assert.throws(() => mergeFirstPartyPins({ packages: {} }, [{ name: '@deepseek-ai/x' }]), /形态不合法/)
})

function sourceFixture() {
  const original = readFileSync(join(import.meta.dirname, '../snapshot-config/engine-overlay.json'))
  const effective = JSON.parse(original)
  const omitted = Object.entries(effective.packages).filter(([key]) => key.startsWith('@deepseek-ai/'))
    .map(([name, version]) => ({ name, version }))
  const policy = {
    omittedFirstPartyPackageOverlays: omitted,
    firstPartySourceInjection: { packageCount: omitted.length },
    sourceOnlyVendorTop: {
      baseOverlaySha256: createHash('sha256').update(original).digest('hex'),
      packages: { 'partial-json': '0.1.7' },
    },
    omittedLegacyKeepUnpublished: effective.keepUnpublished,
  }
  for (const { name } of omitted) delete effective.packages[name]
  Object.assign(effective.vendorTop, policy.sourceOnlyVendorTop.packages)
  effective.keepUnpublished = []
  return { original, effective, policy }
}

test('源码装配前后拒绝未登记的差异和不完整的注入证据', () => {
  for (const change of [
    (_, p) => p.omittedFirstPartyPackageOverlays.pop(),
    (_, p) => { p.firstPartySourceInjection.packageCount-- },
    (_, p) => { p.sourceOnlyVendorTop.baseOverlaySha256 = '0'.repeat(64) },
    m => { m.packages['@deepseek-ai/dsh-app-boot'] = m.engineVersion },
    m => { m.vendorTop['partial-json'] = '0.1.6' },
    m => { m.keepUnpublished.push('unknown') },
    m => { m.engineVersion = '0.4.0' },
    m => { m.nested.extra = { unwanted: '1.0.0' } },
  ]) {
    const { original, effective, policy } = sourceFixture()
    change(effective, policy)
    assert.throws(() => verifySourceOverlay(original, effective, policy), assert.AssertionError)
  }
})

test('CLI 预检不改写输入，归还时逐字节恢复原始清单并记录其摘要', t => {
  const dir = mkdtempSync(join(tmpdir(), 'restore-pins-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { original, effective, policy } = sourceFixture()
  const files = ['overlay.json', 'policy.json', 'original.json'].map(f => join(dir, f))
  const inputs = [JSON.stringify(effective), JSON.stringify(policy), original]
  for (const [i, file] of files.entries()) writeFileSync(file, inputs[i])
  const run = (...args) => execFileSync(process.execPath,
    [join(import.meta.dirname, 'restore-overlay-pins.mjs'), ...files, ...args], { encoding: 'utf8' })
  run('--check')
  for (const [i, file] of files.entries()) assert.deepEqual(readFileSync(file), Buffer.from(inputs[i]))
  assert.match(run(), /restored 450 first-party overlay pins/)
  assert.deepEqual(readFileSync(files[0]), original)
  const restored = JSON.parse(readFileSync(files[1])).contractOverlayRestoration
  assert.equal(restored.sha256, policy.sourceOnlyVendorTop.baseOverlaySha256)
  assert.deepEqual(restored.packagesRestored, policy.omittedFirstPartyPackageOverlays.map(x => x.name + '@' + x.version))
})
