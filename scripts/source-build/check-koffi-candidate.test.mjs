import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import gate from './check-koffi-candidate.cjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-koffi-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const modules = join(dir, 'node_modules')
  const write = (path, value) => {
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify(value))
  }
  function consumer(name, requested = '3.1.1') {
    const path = join(modules, '@deepseek-ai', name)
    write(path, { name: '@deepseek-ai/' + name, version: '0.3.0-rc.1', dependencies: { koffi: requested } })
    return path
  }
  const loader = join(modules, 'koffi', 'index.cjs')
  write(join(modules, 'koffi'), { main: './index.cjs' })
  writeFileSync(loader, 'throw new Error("the host must never execute the staged loader")')
  for (const name of [
    'dsh-fs-local', 'dsh-host-directory-picker-native', 'dsh-sandbox-windows-acl',
    'dsh-session-persistence-jsonl', 'dsh-session-persistence-sqlite', 'dsh-subprocess-local', 'dsh-win32-process',
  ]) consumer(name)
  return { consumer, write, modules, loader, verify: () => gate.consumers(modules, loader) }
}

test('only Android ABIs and API 28+ are candidates', () => {
  assert.equal(gate.target('arm64', '28'), 'arm64')
  assert.equal(gate.target('x86_64', '35'), 'x64')
  assert.throws(() => gate.target('x64', '35'), /--abi/)
  for (const api of ['26', '27', '28-wrong', undefined]) {
    assert.throws(() => gate.target('arm64', api), /--api/)
  }
})

test('all seven declared edges resolve the override without evaluating native code', t => {
  const f = fixture(t)
  assert.equal(f.verify().length, 7)
  f.write(join(f.modules, '@deepseek-ai/libreoffice-kit'), {
    name: '@deepseek-ai/libreoffice-kit', version: '0.2.5', optionalDependencies: { koffi: '3.1.1' },
  })
  assert.equal(f.verify().length, 8)
})

test('a stale private copy cannot shadow the verified binding', t => {
  const f = fixture(t)
  const nested = join(f.consumer('dsh-session-persistence-jsonl'), 'node_modules/koffi')
  f.write(nested, { main: 'index.js' })
  writeFileSync(join(nested, 'index.js'), '')
  assert.throws(f.verify, /shadowed Koffi/)
})

test('do not rewrite the upstream requirement to make it look compatible', t => {
  const f = fixture(t)
  f.consumer('dsh-fs-local', '3.2.1')
  assert.throws(f.verify, /unreviewed Koffi request/)
})

test('missing and new consumers require explicit review', t => {
  const f = fixture(t)
  rmSync(f.consumer('dsh-subprocess-local'), { recursive: true })
  assert.throws(f.verify, /missing Koffi consumer/)
  f.consumer('dsh-subprocess-local')
  f.consumer('unexpected')
  assert.throws(f.verify, /unreviewed Koffi consumer/)
})
