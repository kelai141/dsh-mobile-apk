// #1588: use deferred synthetic reads, no real accounts, disk credentials or requests.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { TokenManager } from '../lib/providers/common.js'

// Exercise the inlined runtime classes too, without adding production exports.
const entry = new URL('../lib/index.js', import.meta.url).href
const hooks = registerHooks({
  load(url, context, next) {
    const result = next(url, context)
    if (url !== entry) return result
    return { ...result, source: result.source + '\nexport { TokenManager, AccountTokenManager };\n' }
  },
})
const bundled = await import(entry).finally(() => hooks.deregister())
const sample = tag => ({ accessToken: tag, refreshToken: tag, expiresAt: Date.now() + 30_000 })

for (const [kind, Manager] of [['module', TokenManager], ['runtime', bundled.TokenManager]]) {
  for (const pauseAt of [1, 2]) {
    test('#1588 ' + kind + ': logout during read ' + pauseAt + ' discards the pending session', async () => {
      const reading = Promise.withResolvers()
      const release = Promise.withResolvers()
      let count = 0
      let stored = sample('original')
      let refreshed = 0
      const manager = new Manager({
        displayName: 'fixture', preemptMs: 60_000, isPermanent: () => false,
        async load() {
          const snapshot = stored
          if (++count === pauseAt) {
            reading.resolve()
            await release.promise
          }
          return snapshot
        },
        async refresh() { refreshed++; return sample('late') },
        async save(value) { stored = value },
      })
      const pending = manager.session()
      await reading.promise
      manager.invalidate()
      stored = undefined
      release.resolve()
      const result = await pending.catch(error => error.code)
      assert.equal(stored, undefined, 'logout must not restore an account')
      assert.equal(result, 'MISSING_CREDENTIAL')
      assert.equal(refreshed, 0)
      stored = sample('new')
      assert.equal((await manager.session()).accessToken, 'late')
      assert.equal(refreshed, 1)
    })
  }

  test('#1588 ' + kind + ': stale transient failure cannot return a logged-out session', async () => {
    const refreshing = Promise.withResolvers()
    const release = Promise.withResolvers()
    const manager = new Manager({
      displayName: 'fixture', preemptMs: 60_000, isPermanent: () => false,
      load: async () => sample('original'),
      async refresh() { refreshing.resolve(); await release.promise; throw new Error('temporary') },
    })
    const pending = manager.session()
    await refreshing.promise
    manager.invalidate()
    release.resolve()
    await assert.rejects(pending, { code: 'MISSING_CREDENTIAL' })
  })
}

test('#1588 runtime: logging out A must not invalidate a refresh for B', async () => {
  const refreshing = Promise.withResolvers()
  const release = Promise.withResolvers()
  const accounts = new bundled.AccountTokenManager({
    provider: 'mock', displayName: 'fixture',
    io: {
      get: async key => sample(key), save: async () => {},
      resolve: async key => key === 'legacy' ? 'A' : key,
    },
    makeOptions: () => ({
      preemptMs: 60_000, isPermanent: () => false,
      async refresh() { refreshing.resolve(); await release.promise; return sample('B2') },
    }),
  })
  const current = accounts.tokensFor('A')
  const legacy = accounts.tokensFor('legacy')
  const pending = accounts.session('B')
  await refreshing.promise
  await accounts.invalidate('legacy')
  release.resolve()
  assert.equal((await pending).accessToken, 'B2')
  assert.equal(current.generation, 1)
  assert.equal(legacy.generation, 1)
})
