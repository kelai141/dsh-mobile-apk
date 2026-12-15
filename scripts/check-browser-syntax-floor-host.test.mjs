// 只测工具选择与失败语义，不用桩替代真实语法门禁的 --self-test。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const gate = 'check-browser-syntax-floor.mjs'
const bin = 'local tools/esbuild/lib/main.js'
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'syntax-floor-host-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, data) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data)
  }
  mkdirSync(join(root, 'scripts/lib'), { recursive: true })
  for (const file of [gate, 'lib/apk-node-runtime.cjs', 'lib/browser-runtime-compat.mjs', 'lib/pdf-worker-compat.mjs', 'lib/browser-syntax-target.mjs']) {
    copyFileSync(join(here, file), join(root, 'scripts', file))
  }
  // 无自动供应映射；在 Linux 模拟 linker，Windows 仅模拟无平台映射。
  put('host.cjs', "Object.defineProperty(process, 'platform', { value: 'android' })\n"
    + (process.platform === 'linux' ? "process.execPath = '/system/bin/linker64'\n" : ''))
  const run = (...args) => spawnSync(process.execPath,
    ['--require', './host.cjs', 'scripts/' + gate, '--scan', 'missing-stage', ...args], {
      cwd: root, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, NODE_BIN: process.execPath, NODE_OPTIONS: '' },
    })
  const typescript = () => {
    put('node_modules/typescript/package.json', '{"name":"typescript","version":"5.9.3"}')
    put('node_modules/typescript/lib/typescript.js', 'exports.createSourceFile = () => {}')
  }
  const esbuild = (version, body) => {
    put('local tools/esbuild/package.json', JSON.stringify({ name: 'esbuild', version }))
    put(bin, body)
  }
  return { root, run, typescript, esbuild }
}

test('缺少 TypeScript 时保留 exit 2，并列出实际的依赖安装入口', (t) => {
  const result = fixture(t).run()
  assert.equal(result.status, 2)
  assert.match(result.stderr, /npm ci --prefix plugins\/dsh-android-bridge/)
})

test('无自动供应映射时可显式指定相对路径，未指定仍拒绝，扫描本身不能跳过', (t) => {
  const { run, typescript, esbuild } = fixture(t)
  typescript()
  const missing = run()
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /无 esbuild 平台包映射/)
  esbuild('0.25.12', 'exports.version="0.25.12";exports.transformSync=()=>({code:"ok"});exports.transform=()=>{}')
  const explicit = run('--esbuild', bin)
  assert.equal(explicit.status, 2, explicit.stderr)
  assert.match(explicit.stdout, /esbuild@0\.25\.12/)
  assert.match(explicit.stderr, /--scan 输入不存在: missing-stage/)
})

test('工具版本不符时不执行，转换失败也不能降级通过', (t) => {
  const { root, run, typescript, esbuild } = fixture(t)
  typescript()
  esbuild('0.0.1', "require('node:fs').writeFileSync('ran', '')")
  const stale = run('--esbuild', bin)
  assert.equal(stale.status, 2)
  assert.match(stale.stderr, /版本漂移/)
  assert.equal(existsSync(join(root, 'ran')), false)
  esbuild('0.25.12', 'exports.version="0.25.12";exports.transformSync=()=>{throw Error("no binary")}')
  const broken = run('--esbuild', bin)
  assert.equal(broken.status, 2)
  assert.match(broken.stderr, /transform 失败/)
})
