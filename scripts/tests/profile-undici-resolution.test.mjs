import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditArchiveListing, checkResolution } from '../check-profile-undici-resolution.mjs'

const GATE_PATH = fileURLToPath(new URL('../check-profile-undici-resolution.mjs', import.meta.url))
const REPO_ROOT = dirname(dirname(GATE_PATH))
const ENGINE_UNDICI = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/undici'
const FARM_LINK = 'home/.dsh/profiles/node_modules/undici'
const LINK_TARGET = '../../../../' + ENGINE_UNDICI
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

test('auditArchiveListing catches non-engine undici leak in Windows bsdtar CRLF output', () => {
  const listing = [
    `lrwxrwxrwx  0 0 0 0 Jan  1 00:00 ${FARM_LINK} -> ${LINK_TARGET}`,
    `-rw-r--r--  0 0 0 120 Jan  1 00:00 ${ENGINE_UNDICI}/package.json`,
    `-rw-r--r--  0 0 0 120 Jan  1 00:00 node_modules/undici/package.json`,
  ].join('\r\n') + '\r\n'
  const res = auditArchiveListing(listing, () => JSON.stringify({ version: '8.11.2' }))
  assert.equal(res.pass, false)
  assert.ok(res.reasons.some((r) => /非引擎树/.test(r)), `expected non-engine leak reason, got: ${JSON.stringify(res.reasons)}`)
})

test('auditArchiveListing passes valid CRLF tar listing with engine undici >= 8.11.2', () => {
  const listing = [
    `lrwxrwxrwx  0 0 0 0 Jan  1 00:00 ${FARM_LINK} -> ${LINK_TARGET}`,
    `-rw-r--r--  0 0 0 120 Jan  1 00:00 ${ENGINE_UNDICI}/package.json`,
  ].join('\r\n') + '\r\n'
  const res = auditArchiveListing(listing, () => JSON.stringify({ version: '8.11.2' }))
  assert.equal(res.pass, true, `unexpected failures: ${JSON.stringify(res.reasons)}`)
  assert.equal(res.detail.version, '8.11.2')
})

test('checkResolution puts out-of-tree escape first even when ancestor undici is < 8.11.2', (t) => {
  const host = mkdtempSync(join(tmpdir(), 'undici-ancestor-'))
  t.after(() => rmSync(host, { recursive: true, force: true }))
  const ancestorPkg = join(host, 'node_modules', 'undici')
  mkdirSync(ancestorPkg, { recursive: true })
  writeFileSync(join(ancestorPkg, 'package.json'), JSON.stringify({ name: 'undici', version: '6.0.0', main: 'index.js' }))
  writeFileSync(join(ancestorPkg, 'index.js'), 'module.exports = {}\n')

  const stageRoot = join(host, 'nested', 'stage', 'root')
  mkdirSync(join(stageRoot, 'home', '.dsh', 'profiles', 'web'), { recursive: true })
  writeFileSync(join(stageRoot, 'home', '.dsh', 'profiles', 'web', 'package.json'), '{"name":"probe","private":true}\n')

  const res = checkResolution(stageRoot)
  assert.equal(res.pass, false)
  assert.match(res.reasons[0] ?? '', /解析结果落在快照树外/)
  assert.match(res.reasons[0] ?? '', /共享农场缺链/)
})

test('checkResolution passes on a valid stage tree reached via a symlink/junction root', (t) => {
  const host = mkdtempSync(join(tmpdir(), 'undici-stage-alias-'))
  t.after(() => rmSync(host, { recursive: true, force: true }))
  const realStage = join(host, 'real-stage')
  const engineUndici = join(realStage, ...ENGINE_UNDICI.split('/'))
  const farmDir = join(realStage, 'home', '.dsh', 'profiles', 'node_modules')
  mkdirSync(join(realStage, 'home', '.dsh', 'profiles', 'web'), { recursive: true })
  mkdirSync(engineUndici, { recursive: true })
  mkdirSync(farmDir, { recursive: true })
  writeFileSync(join(realStage, 'home', '.dsh', 'profiles', 'web', 'package.json'), '{"name":"probe","private":true}\n')
  writeFileSync(join(engineUndici, 'package.json'), JSON.stringify({ name: 'undici', version: '8.11.2', main: 'index.js' }))
  writeFileSync(join(engineUndici, 'index.js'), 'module.exports = {}\n')
  symlinkSync(engineUndici, join(farmDir, 'undici'), DIR_LINK_TYPE)

  const aliasStage = join(host, 'alias-stage')
  symlinkSync(realStage, aliasStage, DIR_LINK_TYPE)

  const res = checkResolution(aliasStage)
  assert.equal(res.pass, true, `expected junction/symlink stage root to pass, got: ${JSON.stringify(res.reasons)}`)
  assert.equal(res.detail.version, '8.11.2')
})

test('--self-test and --require execute when invoked directly or via a symlink/junction path', (t) => {
  const direct = spawnSync(process.execPath, [GATE_PATH, '--self-test'], { encoding: 'utf8' })
  assert.equal(direct.status, 0, direct.stdout + direct.stderr)
  assert.match(direct.stdout, /UNDICI-RESOLUTION SELF-TEST PASSED/)

  const host = mkdtempSync(join(tmpdir(), 'undici-cli-alias-'))
  t.after(() => rmSync(host, { recursive: true, force: true }))
  const aliasRepo = join(host, 'repo-alias')
  symlinkSync(REPO_ROOT, aliasRepo, DIR_LINK_TYPE)
  const aliasGate = join(aliasRepo, 'scripts', 'check-profile-undici-resolution.mjs')

  const viaAliasSelfTest = spawnSync(process.execPath, [aliasGate, '--self-test'], { encoding: 'utf8' })
  assert.equal(viaAliasSelfTest.status, 0, viaAliasSelfTest.stdout + viaAliasSelfTest.stderr)
  assert.match(viaAliasSelfTest.stdout, /UNDICI-RESOLUTION SELF-TEST PASSED/)

  const viaAliasRequire = spawnSync(process.execPath, [aliasGate, '--require'], { encoding: 'utf8' })
  assert.equal(viaAliasRequire.status, 1, `expected --require with no stage to exit 1, got ${viaAliasRequire.status}: ${viaAliasRequire.stdout}${viaAliasRequire.stderr}`)
  assert.match(viaAliasRequire.stderr, /--require/)
})
