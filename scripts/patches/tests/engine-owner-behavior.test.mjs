import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { fixturePath, versionedFixture } from './lib/fixture.mjs'

// Run the production transformer twice, then exercise functions from the resulting
// npm files. Only platform bindings, DOM state and filesystem operations are doubles.
function patchOwners() {
  const ids = ['flock-android-F3', 'attach-durable-F2', 'reference-drill-F6', 'terminal-inspector-android-D1']
  const runner = fileURLToPath(new URL('../apply-patches.mjs', import.meta.url))
  const { fixtures, capture } = JSON.parse(readFileSync(fixturePath('manifest.json'), 'utf8'))
  const root = mkdtempSync(join(tmpdir(), 'engine-owners-'))
  try {
    const paths = {}
    for (const meta of Object.values(fixtures)) {
      if (meta.source !== 'engine-tgz' || !meta.patchIds.some(id => ids.includes(id))) continue
      const name = meta.package.split('/')[1].split('@')[0]
      for (const [file, target] of Object.entries(meta.targets)) {
        const path = join(root, target)
        mkdirSync(dirname(path), { recursive: true })
        copyFileSync(versionedFixture(name, file), path)
        if (name === 'dsh-subprocess-local' ? capture.discoveredTargets['terminal-inspector-android-D1'].includes(target) : file.endsWith('.js')) paths[name] = path
      }
    }
    function run(mode) {
      const result = spawnSync(process.execPath, [runner, root, '--scope', 'engine', mode, '--only', ids.join(',')], { encoding: 'utf8' })
      assert.equal(result.status, 0, result.stdout + result.stderr)
      return Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, readFileSync(path, 'utf8')]))
    }
    const applied = run('--apply')
    assert.deepEqual(run('--apply'), applied)
    assert.deepEqual(run('--check'), applied)
    return applied
  } finally { rmSync(root, { recursive: true, force: true }) }
}

const owners = patchOwners()
function between(text, start, stop) {
  const begin = text.indexOf(start)
  const end = text.indexOf(stop, begin)
  assert.ok(begin >= 0 && end > begin, start)
  return text.slice(begin, end)
}

test('D1 uses the Linux inspector on Android with the original architecture and internals', () => {
  const source = between(owners['dsh-subprocess-local'], 'function createProcessInspector(', '\n}')
  class LinuxProcessInspector { constructor(arch, internals) { Object.assign(this, { arch, internals }) } }
  const create = runInNewContext(source + '\n}\ncreateProcessInspector', { LinuxProcessInspector })
  const internals = {}
  for (const arch of ['arm64', 'x64']) {
    const inspector = create('android', arch, internals)
    assert.deepEqual(inspector, create('linux', arch, internals))
    assert.equal(inspector.arch, arch)
    assert.equal(inspector.internals, internals)
  }
  assert.throws(() => create('unknown', 'arm64', internals), /unsupported on platform unknown/)
})

test('F3 logs the Android fallback once and keeps native Linux binding failures visible', async () => {
  const source = between(owners['node-addon-system'], 'let binding;', 'const require = createRequire(')
  const warnings = []
  const binding = platform => runInNewContext(source + 'throw Error("native"); } loadBinding', {
    process: { platform, arch: 'arm64', report: { getReport: () => ({ header: {} }) } },
    join: posix.join, console: { warn: value => warnings.push(value) },
  })
  const load = binding('android')
  for (const fd of [1, 2]) assert.equal(await new Promise(done => load().tryLock(fd, done)), 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /android-arm64/)
  for (const platform of ['linux', 'darwin']) assert.throws(binding(platform), /native/)
})

test('F6 tapping a mobile directory drills, while desktop picks and phone files insert a reference', () => {
  const pick = between(owners['dsh-client-ui-reference'], 'onPick({candidate,session,action})', ',openReference(')
  const choose = (mobile, fileKind, action) => {
    const onPick = runInNewContext('({' + pick + '}).onPick', {
      parseCandidate: value => value, sessions: { binding: () => undefined }, localDirectory: () => '/',
      absoluteMention: value => value, mentionPath: value => value, presence: { confirm() {} },
      document: { documentElement: { hasAttribute: key => key === 'data-dsh-mobile-form' && mobile } },
    })
    return onPick({ candidate: { value: { kind: 'file', mention: 'src', label: 'src', fileKind } }, session: {}, action })
  }
  assert.equal(choose(true, 'directory').continue, true)
  assert.equal(choose(true, 'directory').text, 'src')
  assert.equal(choose(false, 'directory', 'drill').continue, true)
  assert.equal(choose(false, 'directory').insert.appearance, 'folder')
  assert.equal(choose(true, 'file').insert.appearance, 'file')
})

function attachment(overrides) {
  const methods = ['ensureDurableDirectory', 'publishImmutableAlias', 'publishStagedObject']
  const source = methods.map(name => between(owners['dsh-attachment-local'], 'async function ' + name + '(', '\n}') + '\n}').join('\n')
  return runInNewContext(source + '\n({' + methods.join(',') + '})', {
    Error, dirname: posix.dirname, resolve: posix.resolve, async mkdir() {}, async chmod() {}, async syncDirectory() {},
    ensureDurableHome: async path => path, randomUUID: () => 'test', async removeTemporary() {},
    AttachmentError: class extends Error { constructor(message, code, options) { super(message, options); this.code = code } },
    ...overrides,
  })
}
const fail = code => async () => { throw Object.assign(new Error(code), { code }) }

test('F2 stops syncing unreadable ancestors but propagates storage failures', async () => {
  const visited = []
  const path = '/data/user/0/app/files'
  const store = attachment({ async syncDirectory(dir) { visited.push(dir); if (dir === '/data/user/0') await fail('EACCES')() } })
  await store.ensureDurableDirectory(path, '/')
  assert.deepEqual(visited, ['/data/user/0/app', '/data/user/0'])
  await assert.rejects(attachment({ syncDirectory: fail('EIO') }).ensureDurableDirectory(path, '/'), { code: 'EIO' })
})

test('F2 moves only staged objects, preserves canonical image bytes and writes read-only alias metadata', async () => {
  const writes = []
  const store = attachment({
    link: fail('EPERM'), unlink: fail('ENOENT'),
    async rename(from, to) { writes.push(['move', from, to]) },
    async writeFile(path, body, options) { writes.push(['metadata', path, JSON.parse(body), options.mode]) },
  })
  const target = '/home/app/store/objects/hash'
  const alias = '/home/app/store/files/photo.png'
  const staged = { path: '/staging/photo.png', boundary: '/home', sha256: 'hash' }
  await store.publishStagedObject('/home/app/store', target, staged)
  await store.publishImmutableAlias('/home/app/store', target, alias, staged.sha256)
  const meta = alias + '.dsh-alias.json'
  assert.deepEqual(writes, [
    ['move', staged.path, target], ['metadata', meta + '.test.tmp', { sha256: 'hash' }, 0o400], ['move', meta + '.test.tmp', meta],
  ])
  const broken = attachment({ link: fail('EIO') })
  await assert.rejects(broken.publishStagedObject('/home/app/store', target, staged), error => error.code === 'ATTACHMENT_WRITE_FAILED' && error.cause?.code === 'EIO')
  await assert.rejects(broken.publishImmutableAlias('/home/app/store', target, alias, 'hash'), error => error.code === 'ATTACHMENT_WRITE_FAILED' && error.cause?.code === 'EIO')
})
