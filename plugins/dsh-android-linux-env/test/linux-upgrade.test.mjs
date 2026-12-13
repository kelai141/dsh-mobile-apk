import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, link, readlink, symlink, stat, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareRuntimeInstallation } from '../lib/linux-upgrade.js'

for (const preserved of [true, false]) test('upgrade preserves links, avoids sockets and leaves preset files, manager copy=' + preserved,
  { skip: process.platform === 'win32' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'linux-up-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const old = join(dir, 'old'), next = join(dir, 'new')
    for (const root of [old, next]) {
      for (const path of ['home', 'opt', 'var/lib/dpkg']) await mkdir(join(root, path), { recursive: true })
      await writeFile(join(root, 'var/lib/dpkg/status'), '')
    }
    await writeFile(join(old, 'home/file'), 'user')
    await link(join(old, 'home/file'), join(old, 'home/link'))
    await symlink('missing', join(old, 'home/lock'))
    await symlink(join(old, 'home/file'), join(old, 'opt/internal'))
    await symlink('/sdk', join(old, 'opt/sdk'))
    await writeFile(join(next, 'home/preset'), 'new')
    const server = createServer().listen(join(old, 'home/socket'))
    await once(server, 'listening')
    t.after(() => server.close())
    const noop = () => {}
    const manager = { status: () => ({ paths: { rootfs: old } }), dataDir: dir, _nodePath: noop,
      _executionEnvironment: noop, _sessionLaunch: noop, _runManaged: noop, _prepareAndroidRootfs: noop,
      async _preserveGuestHome() {
        await writeFile(join(next, 'home/file'), 'first copy')
        await symlink('missing', join(next, 'home/lock'))
      } }
    const original = manager._preserveGuestHome
    const restore = prepareRuntimeInstallation(manager, { runtimes: [{ id: 'r', nodeAsset: { sha256: 'b'.repeat(64) } }] }, 'r')
    if (preserved) await manager._preserveGuestHome(old, next)
    await manager._prepareAndroidRootfs({ rootfs: next })
    restore()
    assert.equal(manager._preserveGuestHome, original)
    assert.equal(await readFile(join(next, 'home/file'), 'utf8'), preserved ? 'first copy' : 'user')
    assert.equal((await stat(join(next, 'home/link'))).ino, (await stat(join(next, 'home/file'))).ino)
    assert.equal(await readlink(join(next, 'home/lock')), 'missing')
    assert.equal(await readlink(join(next, 'opt/internal')), join(next, 'home/file'))
    assert.equal(await readlink(join(next, 'opt/sdk')), '/sdk')
    assert.equal(await readFile(join(next, 'home/preset'), 'utf8'), 'new')
    await assert.rejects(stat(join(next, 'home/socket')), { code: 'ENOENT' })
  })
