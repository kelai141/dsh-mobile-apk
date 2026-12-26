import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { prepareTermuxPackages, prepareTermuxRepository } from './lib/termux-packages.mjs'

const current = Buffer.from('current')
const stale = Buffer.from('earlier')
const entry = {
  version: '1.0',
  filename: 'pool/example_1.0_all.deb',
  size: current.length,
  sha256: createHash('sha256').update(current).digest('hex'),
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'termux-deb-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'example.deb')
  const index = new Map([['example', entry]])
  const prepare = download => prepareTermuxPackages(dir, index.keys(), index, download)
  return { dir, file, index, prepare }
}

test('verified bytes survive a cold fetch and a subsequent offline hit', async t => {
  const { dir, file, prepare } = fixture(t)
  const paths = await prepare(async path => {
    assert.equal(path, entry.filename)
    return current
  })
  assert.equal(paths.get('example'), file)
  assert.deepEqual(readFileSync(file), current)
  assert.deepEqual(await prepare(assert.fail), paths)
  assert.deepEqual(readdirSync(dir), ['example.deb'])
})

test('both same-length changes and truncated files require a verified replacement', async t => {
  const { file, prepare } = fixture(t)
  for (const previous of [stale, current.subarray(0, 2)]) {
    writeFileSync(file, previous)
    let requests = 0
    const paths = await prepare(async () => {
      requests++
      assert.deepEqual(readFileSync(file), previous)
      return current
    })
    assert.equal(requests, 1)
    assert.deepEqual(readFileSync(paths.get('example')), current)
  }
})

test('a failed refresh cannot admit an old file or publish the rejected bytes', async t => {
  const { dir, file, prepare } = fixture(t)
  const previous = Buffer.from('old')
  writeFileSync(file, previous)
  const offline = new Error('offline')
  await assert.rejects(prepare(async () => { throw offline }), {
    message: /Failed to download Termux package example/,
    cause: offline,
  })
  for (const response of [stale, Buffer.alloc(0)]) {
    await assert.rejects(prepare(async () => response), /SHA-256 mismatch for example/)
  }
  assert.deepEqual(readFileSync(file), previous)
  assert.deepEqual(readdirSync(dir), ['example.deb'])
})

test('incorrect length is rejected even when the digest matches', async t => {
  const { index, prepare } = fixture(t)
  index.set('example', { ...entry, size: entry.size + 1 })
  await assert.rejects(prepare(async () => current), /size or SHA-256 mismatch/)
})

test('the set is unavailable if any required index entry is incomplete', async t => {
  const { index, prepare } = fixture(t)
  for (const gap of [{ sha256: '' }, { sha256: 'x'.repeat(64) }, { size: 0 }, { size: NaN }, { filename: '' }, { version: '' }]) {
    index.set('second', { ...entry, ...gap })
    await assert.rejects(prepare(async () => current), /Invalid Termux index entry for second/)
  }
})

test('a cache directory in place of a package is never used or replaced', async t => {
  const { file, prepare } = fixture(t)
  mkdirSync(file)
  await assert.rejects(prepare(assert.fail), /regular Termux cache file/)
  assert.deepEqual(readdirSync(file), [])
})

test('an invalid package name cannot escape the cache directory', async t => {
  const { dir, index, prepare } = fixture(t)
  index.clear()
  index.set('../other', entry)
  await assert.rejects(prepare(assert.fail), /Invalid Termux index entry/)
  assert.deepEqual(readdirSync(dir), [])
})

const mirrors = ['https://first.example/repo', 'https://second.example/repo']
const indexPath = '/dists/stable/main/binary-x86_64/Packages.gz'
const httpError = status => new Response(null, { status })
const indexResponse = text => new Response(gzipSync(text))
const run = (directory, request, options = {}) =>
  prepareTermuxRepository({ directory, mirrors, targets: ['app'], arch: 'x86_64', request, ...options })
function stanza(name, version = '1', depends = '', bytes = current) {
  return [
    'Package: ' + name, 'Version: ' + version, 'Architecture: all', 'Depends: ' + depends,
    `Filename: pool/${name}_${version}.deb`, 'Size: ' + bytes.length,
    'SHA256: ' + createHash('sha256').update(bytes).digest('hex'), 'Description: test',
  ].join('\n')
}

test('four workers prefer the index source, with BFS order independent of completion', async t => {
  const { dir } = fixture(t)
  const index = [stanza('app', '1', 'foo, bar,\n baz, xyz'), stanza('foo', '1', 'leaf (>= 1)'),
    stanza('bar'), stanza('baz'), stanza('xyz'), stanza('leaf', '1', 'app')].join('\n\n')
  const calls = []
  let active = 0, peak = 0
  const result = await run(dir, async url => {
    calls.push(url)
    if (url === mirrors[0] + indexPath) return httpError(503)
    if (url === mirrors[1] + indexPath) return indexResponse(index)
    if (url === mirrors[1] + '/pool/xyz_1.deb') return httpError(404)
    peak = Math.max(peak, ++active)
    if (url.endsWith('app_1.deb')) await nextTurn()
    await nextTurn()
    active--
    return new Response(current)
  })
  assert.equal(peak, 4)
  assert.deepEqual([...result.verifiedDebs.keys()], ['app', 'foo', 'bar', 'baz', 'xyz', 'leaf'])
  assert.deepEqual(calls.filter(url => url.startsWith(mirrors[0])), [mirrors[0] + indexPath, mirrors[0] + '/pool/xyz_1.deb'])
  assert.equal(calls.length, 9)
})

test('a missing last-version deb refreshes the complete closure and both dpkg records once', async t => {
  const { dir } = fixture(t)
  const old = [stanza('app', '1', 'vim, keep, gone, slow', stale), stanza('vim', '9.2.1600'),
    stanza('vim', '9.2.1550'), stanza('keep'), stanza('gone'), stanza('slow', '1', '', stale)].join('\n\n')
  const fresh = [stanza('app', '2', 'vim, added, keep, slow'), stanza('vim', '9.2.1600'),
    stanza('added'), stanza('keep'), stanza('slow', '2')].join('\n\n')
  writeFileSync(join(dir, 'app.deb'), stale) // Same size, different digest on pass two.
  writeFileSync(join(dir, 'keep.deb'), current)
  const calls = []
  let drained = false
  const result = await run(dir, async (url, options) => {
    calls.push(url)
    if (url === mirrors[0] + indexPath) return indexResponse(old)
    if (url.startsWith(mirrors[1] + indexPath + '?refresh=')) {
      assert.equal(drained, true)
      assert.equal(options.cache, 'no-store')
      assert.equal(options.headers['Cache-Control'], 'no-cache')
      return indexResponse(fresh)
    }
    if (url.endsWith('vim_9.2.1550.deb')) {
      if (url.startsWith(mirrors[0])) throw new TypeError('fetch failed')
      return httpError(404)
    }
    if (url.endsWith('slow_1.deb')) {
      await nextTurn()
      drained = true
      return new Response(stale)
    }
    return new Response(current)
  })
  assert.equal(calls.filter(url => url.includes('Packages.gz')).length, 2)
  assert.equal(calls.filter(url => url.endsWith('vim_9.2.1550.deb')).length, 2)
  assert.ok(calls.includes(mirrors[1] + '/pool/vim_9.2.1600.deb'))
  assert.ok(!calls.some(url => url.includes('/keep_')))
  assert.equal(result.indexText, fresh)
  assert.deepEqual([...result.verifiedDebs.keys()], ['app', 'vim', 'added', 'keep', 'slow'])
  for (const file of result.verifiedDebs.values()) assert.deepEqual(readFileSync(file), current)
  assert.equal(result.available, fresh.split('\n\n').sort().join('\n\n') + '\n')
  assert.deepEqual([...result.status.matchAll(/^Package: (.+)\nVersion: (.+)$/gm)].map(m => m.slice(1)),
    [['added', '1'], ['app', '2'], ['keep', '1'], ['slow', '2'], ['vim', '9.2.1600']])
})

test('a signed local repository stays local and a second missing deb stops the build', async t => {
  const { dir } = fixture(t)
  const calls = []
  const local = 'http://127.0.0.1:8787'
  await assert.rejects(run(dir, async (url, options) => {
    calls.push([url, options.redirect])
    return url.includes('Packages.gz') ? indexResponse(stanza('app')) : httpError(410)
  }, { mirrors: [local] }), /Failed to download Termux package app/)
  assert.equal(calls.length, 4)
  assert.ok(calls.every(([url, redirect]) => url.startsWith(local + '/') && redirect === 'error'))
  assert.deepEqual(readdirSync(dir), [])
})

test('concurrent integrity and transport errors outrank an earlier missing package', async t => {
  for (const fail of [() => new Response(stale), () => httpError(503)]) {
    const { dir } = fixture(t)
    let indexes = 0
    await assert.rejects(run(dir, async url => {
      if (url.includes('Packages.gz')) {
        indexes++
        return indexResponse(stanza('app', '1', 'late') + '\n\n' + stanza('late'))
      }
      if (url.includes('/app_')) return httpError(404)
      await nextTurn()
      return fail()
    }), /SHA-256 mismatch for late|Failed to download Termux package late/)
    assert.equal(indexes, 1)
  }
})

test('a corrupt response, transport failure or server error cannot refresh the index', async t => {
  for (const [attempts, response] of [[1, () => new Response(stale)], [1, () => new Response(current.subarray(0, 2))],
    [2, () => httpError(502)], [2, () => { throw new TypeError('message containing 404') }]]) {
    const { dir } = fixture(t)
    const calls = []
    await assert.rejects(run(dir, async url => {
      calls.push(url)
      return url.includes('Packages.gz') ? indexResponse(stanza('app')) : response()
    }), /SHA-256 mismatch|Failed to download/)
    assert.equal(calls.filter(url => url.includes('Packages.gz')).length, 1)
    assert.equal(calls.length, 1 + attempts)
    assert.deepEqual(readdirSync(dir), [])
  }
})

test('a missing file followed by corrupt bytes is an integrity error, not an expired index', async t => {
  const { dir } = fixture(t)
  const calls = []
  await assert.rejects(run(dir, async url => {
    calls.push(url)
    if (url.includes('Packages.gz')) return indexResponse(stanza('app'))
    return url.startsWith(mirrors[0]) ? httpError(410) : new Response(stale)
  }), /SHA-256 mismatch for app/)
  assert.equal(calls.length, 3)
  assert.deepEqual(readdirSync(dir), [])
})

test('bad gzip, malformed entries and missing required packages fail before any package request', async t => {
  const pkg = stanza('app')
  for (const text of [null, '', 'not a stanza', pkg + '\nSize: 2', pkg.replace('all', 'aarch64'),
    pkg.replace('pool/', '../'), pkg.replace('SHA256:', 'other:'), stanza('different'), stanza('app', '1', 'absent')]) {
    let requests = 0
    await assert.rejects(run(fixture(t).dir, async () => {
      requests++
      return text === null ? new Response('not gzip') : indexResponse(text)
    }))
    assert.equal(requests, 1)
  }
})
