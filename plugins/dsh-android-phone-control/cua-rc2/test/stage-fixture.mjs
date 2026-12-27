import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { parse } from 'yaml'
import { stage, commit, version } from '../stage.mjs'

export const here = resolve(import.meta.dirname, '..')
const phone = resolve(here, '..')
const sourceProfile = resolve(phone, '../../scripts/profile-web.cordis.patch.yml')
const read = file => readFileSync(file, 'utf8')

export function temporary(t, parent) {
  const path = mkdtempSync(join(parent, '.virtual-cua-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

export function build(t, traceTimings = false, managed = false) {
  const root = temporary(t, here)
  const plugin = join(root, 'plugins/dsh-android-phone-control')
  for (const path of ['scripts', '.deploy-tmp', 'plugins/dsh-android-phone-control/src', 'plugins/dsh-android-phone-control/cua-rc2']) {
    mkdirSync(join(root, path), { recursive: true })
  }
  const legacy = read(join(phone, 'src/index.ts'))
  for (const p of ['package.json', 'tsconfig.json', 'src/index.ts', 'src/native-bridge.ts', 'src/native-client.ts',
    'src/native-image-delivery.ts', 'src/status-diagnostics.ts',
    'cua-rc2/index.mjs', 'cua-rc2/virtual.mjs', 'cua-rc2/production.mjs']) copyFileSync(join(phone, p), join(plugin, p))
  const profile = join(root, 'scripts/profile-web.cordis.patch.yml')
  copyFileSync(sourceProfile, profile)
  writeFileSync(join(root, 'scripts/contract.json'), JSON.stringify({ baseline: version, upstream: { commit } }))
  const inputs = join(root, '.deploy-tmp/rc1-inputs.json')
  for (const rejected of [{ version: '0.3.0-rc.2', commit }, { version: '0.4.0', commit }, { version, commit: '0'.repeat(40) }]) {
    writeFileSync(inputs, JSON.stringify({ stage: 'inputs-only', ...rejected }))
    assert.throws(() => stage(root, 'virtual-1'), /wrong Harness stage/)
  }
  assert.equal(read(profile), read(sourceProfile))
  writeFileSync(inputs, JSON.stringify({ stage: 'inputs-only', version, commit }))
  assert.throws(() => stage(root, 'real'), /virtual-N/)
  stage(root, 'virtual-1', traceTimings, managed)
  assert.throws(() => stage(root, 'virtual-1'), /already staged/)
  const patches = parse(read(profile))
  for (const id of ['ui-cua', 'cua-runtime']) assert.equal(patches.find(p => p.id === id).disabled, true)
  const rows = patches.flatMap(p => p.insert ?? []).filter(p => p.id === 'android-phone-control')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, JSON.parse(read(join(plugin, 'package.json'))).name)
  execFileSync(process.execPath, [join(phone, 'node_modules/typescript/bin/tsc'), '-p', plugin], { stdio: 'inherit' })
  assert.equal(read(join(plugin, 'src/index.ts')), legacy)
  const pkg = JSON.parse(read(join(plugin, 'package.json')))
  const entry = createRequire(join(plugin, 'package.json')).resolve(pkg.name)
  assert.equal(entry, join(plugin, 'lib', managed ? 'android-cua-production.mjs' : 'android-cua.mjs'))
  assert.equal(join(plugin, pkg.main), entry)
  assert.equal(rows[0].config.androidCuaProfile, managed ? 'managed-rc2' : 'virtual-rc2')
  return { config: rows[0].config, lib: join(plugin, 'lib'), entry }
}
