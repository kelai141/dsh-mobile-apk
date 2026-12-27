#!/usr/bin/env node
// 只在组装快照时摘除已注入的第一方源码包，防止 npm tarball 覆盖源码产物。
// 校验暂用清单与原件之间的全部差异，随后按原字节还原，保留包顺序和摘要。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { checkOverlay } from './check-build-pin.mjs'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 还原冲突（同名不同版）——登记表内部不自洽时必须判红，不得静默择一。 */
export class OverlayPinConflictError extends Error {}

/**
 * 把 omitted（`[{ name, version }]`）并回 overlay.packages。返回新对象，不改动入参。
 * omitted 为空即判红：那是「摘除清单没被记录下来」的形态，静默放行会让门禁在缺钉状态下跑。
 */
export function mergeFirstPartyPins(overlay, omitted) {
  if (!Array.isArray(omitted) || omitted.length === 0) {
    throw new Error('source-build-policy.json 未记录被摘除的第一方 overlay 钉（omittedFirstPartyPackageOverlays）')
  }
  const packages = { ...(overlay.packages ?? {}) }
  for (const entry of omitted) {
    const name = entry?.name
    const version = entry?.version
    if (typeof name !== 'string' || name.length === 0 || typeof version !== 'string' || version.length === 0) {
      throw new Error(`被摘除的 overlay 钉形态不合法: ${JSON.stringify(entry)}`)
    }
    const existing = packages[name]
    if (existing !== undefined && existing !== version) {
      throw new OverlayPinConflictError(`第一方 overlay 钉冲突: ${name} 既有 ${existing}，摘除清单说 ${version}`)
    }
    packages[name] = version
  }
  return { ...overlay, packages }
}

export function verifySourceOverlay(originalBytes, effective, policy) {
  const original = JSON.parse(originalBytes)
  checkOverlay(original, 'arm64')
  const baseHash = createHash('sha256').update(originalBytes).digest('hex')
  assert.equal(policy.sourceOnlyVendorTop.baseOverlaySha256, baseHash, 'wrong original overlay')
  const extras = { 'partial-json': '0.1.7' }
  assert.deepEqual(policy.sourceOnlyVendorTop.packages, extras, 'unexpected source-only dependency')
  assert.deepEqual(policy.omittedLegacyKeepUnpublished, original.keepUnpublished, 'unexpected legacy exclusions')
  const omitted = Object.entries(original.packages)
    .filter(([name]) => name.startsWith('@deepseek-ai/'))
    .map(([name, version]) => ({ name, version }))
  assert.deepEqual(policy.omittedFirstPartyPackageOverlays, omitted, 'incomplete first-party source evidence')
  assert.equal(policy.firstPartySourceInjection.packageCount, omitted.length, 'wrong injection count')
  assert(!Object.keys(effective.packages).some(key => key.startsWith('@deepseek-ai/')),
    'source packages must not be replaced by npm tarballs')
  const restored = mergeFirstPartyPins(effective, omitted)
  assert.deepEqual(restored, { ...original, vendorTop: { ...original.vendorTop, ...extras }, keepUnpublished: [] },
    'unexpected effective source overlay')
  return baseHash
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [overlayArg, policyArg, originalArg, option] = process.argv.slice(2)
  if (!overlayArg || !policyArg || !originalArg || (option && option !== '--check')) {
    console.error('usage: node restore-overlay-pins.mjs <effective.json> <source-build-policy.json> <original.json> [--check]')
    process.exit(2)
  }
  const policy = JSON.parse(readFileSync(policyArg))
  const original = readFileSync(originalArg)
  const digest = verifySourceOverlay(original, JSON.parse(readFileSync(overlayArg)), policy)
  if (!option) {
    const omitted = policy.omittedFirstPartyPackageOverlays
    writeFileSync(overlayArg, original)
    policy.contractOverlayRestoration = {
      file: overlayArg.replaceAll('\\', '/'),
      packages: omitted.length,
      packagesRestored: omitted.map(({ name, version }) => name + '@' + version),
      sha256: digest,
      source: 'engine-overlay.original.json',
      reason: '源码包装配完成，按原始字节恢复双 ABI 清单，供合同和硬清单核验。',
    }
    writeFileSync(policyArg, JSON.stringify(policy, null, 2) + '\n')
    console.log('restored ' + omitted.length + ' first-party overlay pins, sha256=' + digest)
  }
}
