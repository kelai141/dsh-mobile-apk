#!/usr/bin/env node
// Seed only the shipped profile templates from the pinned DSH TypeScript source.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readHarnessIdentity } from './harness-identity.mjs'
import { pathToFileURL } from 'node:url'
import { resolve, join } from 'node:path'

const [sourceRootArg, dshHomeArg] = process.argv.slice(2)
if (!sourceRootArg || !dshHomeArg) {
  console.error('usage: seed-dsh-profiles.mjs <deepseek-harness-source-root> <dsh-home>')
  process.exit(2)
}
const sourceRoot = resolve(sourceRootArg)
const dshHome = resolve(dshHomeArg)
const { version } = readHarnessIdentity()
const read = path => JSON.parse(readFileSync(path, 'utf8'))
async function loadSource(dir, name, entry) {
  const pkg = read(join(sourceRoot, dir, 'package.json'))
  assert.equal(pkg.name, '@deepseek-ai/dsh-' + name)
  assert.equal(pkg.version, version, 'mixed profile source: ' + name)
  return import(pathToFileURL(join(sourceRoot, dir, 'src', entry)).href)
}

const { initProfile } = await loadSource('packages/boot/app-boot', 'app-boot', 'profile.ts')
const { PROFILE_TEMPLATES } = await loadSource('packages/util/official-bundles', 'official-bundles', 'bundles.ts')
for (const [name, app] of [['web', 'web-app'], ['headless', 'headless']]) {
  const expected = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-' + app]
  const template = PROFILE_TEMPLATES[name]
  assert.deepEqual(template?.bundles, expected, 'unreviewed ' + name + ' profile')
  const dir = join(dshHome, 'profiles', name)
  initProfile(dir, template.bundles)
  const manifest = read(join(dir, 'package.json'))
  assert.equal(manifest.name, 'dsh-profile-' + name)
  assert.deepEqual(manifest.dsh?.profile?.bundles, expected, 'stale ' + name + ' profile')
}
console.log('profile manifests generated from pinned DeepSeek Harness source: web, headless')
