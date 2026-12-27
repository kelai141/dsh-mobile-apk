#!/usr/bin/env node
// Read-only rehearsal for an unpacked test2 overlay. Never load Android code on the build host.
'use strict'
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { existsSync, readFileSync, readdirSync, realpathSync } = require('node:fs')
const { createRequire } = require('node:module')
const { join } = require('node:path')
const { parseArgs } = require('node:util')
const lock = require('./android-koffi-candidate.json')
const nodeLock = require('./android-node-candidate.json')
const pin = require('./harness-040rc1.json')
const contract = require('../contract.json')
const release = process.env.DSH_CANDIDATE_VERSION ?? contract.baseline
assert(release === pin.version && contract.baseline === release && contract.upstream.commit === pin.commit,
  'unsupported DSH candidate')
const version = '3.2.1'
const required = [
  'dsh-fs-local', 'dsh-host-directory-picker-native', 'dsh-sandbox-windows-acl',
  'dsh-session-persistence-jsonl', 'dsh-session-persistence-sqlite', 'dsh-subprocess-local', 'dsh-win32-process',
]
const json = path => JSON.parse(readFileSync(path, 'utf8'))

function digest(path, algorithm = 'sha256', encoding = 'hex') {
  assert.equal(realpathSync(path), path, 'unexpected link in candidate: ' + path)
  return createHash(algorithm).update(readFileSync(path)).digest(encoding)
}

function target(abi, api) {
  assert(['arm64', 'x86_64'].includes(abi), 'expected --abi arm64 or x86_64')
  // Both pinned bindings have a strong undefined getentropy@LIBC_P reference.
  assert(/^\d+$/.test(api) && Number.isSafeInteger(Number(api)) && Number(api) >= 28,
    'test2 Koffi requires --api 28 or later; do not change production minSdk')
  return abi === 'arm64' ? 'arm64' : 'x64'
}

function consumers(modules, loader) {
  const scope = join(modules, '@deepseek-ai')
  const seen = []
  for (const name of readdirSync(scope).sort()) {
    const path = join(scope, name, 'package.json')
    if (!existsSync(path)) continue
    const pkg = json(path)
    const pin = pkg.dependencies?.koffi ?? pkg.optionalDependencies?.koffi
    if (pin === undefined) continue
    assert.equal(realpathSync(path), path, 'linked consumer: ' + name)
    assert.equal(pkg.name, '@deepseek-ai/' + name)
    assert.equal(pin, '3.1.1', 'unreviewed Koffi request: ' + name)
    if (name === 'libreoffice-kit') assert.equal(pkg.version, '0.2.5')
    else {
      assert(required.includes(name), 'unreviewed Koffi consumer: ' + name)
      assert.equal(pkg.version, release)
      assert.equal(pkg.dependencies?.koffi, pin)
    }
    assert.equal(createRequire(path).resolve('koffi'), loader, 'shadowed Koffi: ' + name)
    seen.push(name)
  }
  for (const name of required) assert(seen.includes(name), 'missing Koffi consumer: ' + name)
  return seen
}

function check({ usr, abi, api, cache, native }) {
  const arch = target(abi, api)
  const root = realpathSync(usr)
  const node = join(root, 'bin/node')
  assert.equal(digest(node), nodeLock.runtime[abi]['usr/bin/node'], 'wrong Android Node candidate')
  const engine = join(root, 'lib/node_modules/@deepseek-ai/dsh')
  const host = json(join(engine, 'package.json'))
  assert.equal(host.name, '@deepseek-ai/dsh')
  assert.equal(host.version, release)
  const modules = join(engine, 'node_modules')
  const binding = '@koromix/koffi-android-' + arch
  const platform = join(modules, binding)
  const js = join(modules, 'koffi')
  const loader = join(js, 'index.cjs')
  const binary = join(platform, 'android_' + arch, 'koffi.node')
  for (const pkg of ['koffi', binding]) {
    const { files, integrity } = lock[pkg]
    if (cache) {
      const tar = pkg.replace('@', '').replace('/', '-') + '-' + version + '.tgz'
      assert.equal('sha512-' + digest(join(realpathSync(cache), tar), 'sha512', 'base64'), integrity, tar)
    }
    for (const [file, sha] of Object.entries(files)) {
      assert.equal(digest(join(modules, pkg, file)), sha, 'wrong ' + pkg + '/' + file)
    }
  }
  const manifest = json(join(js, 'package.json'))
  assert.equal(manifest.version, version)
  assert.equal(manifest.optionalDependencies[binding], version)
  assert(!existsSync(join(js, 'build/koffi')), 'stale native fallback from an older snapshot')
  assert.deepEqual(readdirSync(join(modules, '@koromix')).filter(x => x.startsWith('koffi-')),
    ['koffi-android-' + arch], 'unexpected Koffi platform package')
  assert.equal(createRequire(join(js, 'src/koffi/src/static.cjs')).resolve(binding), join(platform, 'index.js'))
  const checked = consumers(modules, loader)
  const result = { abi, api: Number(api), version, binding, checked, archiveChecked: Boolean(cache),
    static: 'pass', native: 'not run' }
  if (native) {
    assert.equal(process.platform, 'android', 'native probe requires Android')
    assert.equal(process.arch, arch)
    assert.equal(realpathSync(process.execPath), node)
    assert.equal(process.versions.node, nodeLock.packages['nodejs-lts'].version.split('-')[0])
    assert.equal(process.versions.modules, '137')
    assert(Number(process.versions.napi) >= manifest.cnoke.napi)
    const appId = process.getuid() % 100000
    assert(appId >= 10000 && appId <= 19999, 'expected application UID')
    const deviceApi = execFileSync('/system/bin/getprop', ['ro.build.version.sdk'], { encoding: 'utf8' }).trim()
    assert.equal(deviceApi, String(api), 'wrong device API')
    const koffi = require(loader)
    assert.equal(koffi.version, version)
    assert(require.cache[binary], 'unexpected loaded binding')
    const getpid = koffi.load('libc.so').func('getpid', 'int', [])
    assert.equal(getpid(), process.pid)
    result.native = 'pass'
  }
  return result
}

if (require.main === module) {
  const { values } = parseArgs({ options: {
    usr: { type: 'string' }, abi: { type: 'string' }, api: { type: 'string' },
    cache: { type: 'string' }, native: { type: 'boolean' },
  } })
  console.log(JSON.stringify(check(values), null, 2))
}
module.exports = { check, consumers, target }
