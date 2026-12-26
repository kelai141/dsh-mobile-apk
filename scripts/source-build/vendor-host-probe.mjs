// Run only via prepare-vendor-peers.test.mjs in a disposable installation without user credentials.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { evaluatePluginCompatibility } from '@deepseek-ai/dsh-app-boot'
import * as marketplace from './vendor/dshmarketplace-plugin/lib/index.js'
import * as subscriptions from './vendor/dsh-plugin-subscriptions/lib/index.js'

const [version, production] = process.argv.slice(2)
assert.ok(production, 'missing production version')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const installed = name => read('./node_modules/' + name + '/package.json').version
assert.equal(installed('@deepseek-ai/dsh'), version)
const usesProjection = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.4', '0.3.0-rc.5'].includes(version)
for (const name of ['dshmarketplace-plugin', 'dsh-plugin-subscriptions']) {
  const path = './vendor/' + name + '/package.json'
  const manifest = read(path)
  // Only a staged conversion has a pre-conversion manifest to reject.
  if (version !== production) assert.equal(evaluatePluginCompatibility(read(path + '.before'), {}, version)?.exempted, false)
  assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
  for (const [peer, spec] of Object.entries(manifest.peerDependencies)) {
    if (peer.startsWith('@deepseek-ai/')) assert.equal(installed(peer), spec, peer)
  }
}

const ctx = new Context()
async function mount(plugin) {
  const mod = typeof plugin === 'string' ? await import('@deepseek-ai/dsh-' + plugin) : plugin
  const fork = ctx.plugin(mod.default ?? mod, {})
  await fork.await()
  return fork
}

try {
  // Register HTTP handlers without opening a port or making a real OAuth request.
  const routes = []
  ctx.provide('webServer', { register(route) { routes.push(route.path); return () => {} }, port: 18321, host: '127.0.0.1' })
  if (usesProjection) {
    await mount('session-data-persisted')
    await mount('session-projection')
  }
  for (const name of ['client-connection', 'system-prompt', 'tools', 'commands', 'skill', 'llm', 'web']) await mount(name)
  if (usesProjection) await mount('tool-registry-native')
  const market = await mount(marketplace)
  assert.deepEqual(await ctx.commands.find({}, 'store').handler({ rawInput: ' test ' }), { kind: 'success', query: 'test' })
  for (const action of ['search', 'install']) {
    const name = 'dshmarketplace_' + action
    assert.equal(ctx.tools.get(name)?.name, name)
    assert.ok(routes.includes('/api/dshmarketplace/' + action))
  }
  const subs = await mount(subscriptions)
  assert.deepEqual((await ctx.llm.listProviders()).map(p => p.id).sort(), ['claude', 'codex', 'copilot', 'grok'])
  assert.equal(ctx.tools.get('image_generate')?.name, 'image_generate')
  await subs.dispose()
  await market.dispose()
  assert.equal(ctx.tools.get('dshmarketplace_search'), undefined)
  assert.deepEqual(await ctx.llm.listProviders(), [])
} finally {
  await ctx.fiber.dispose()
}
