import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { hasPluginPnpmPlatform, patchPluginPnpmPlatform, patchPnpmPreviousGraph } from '../data/plugin-pnpm-platform.mjs'

const original = 'async function runProfilePnpm(context, args, options) { return { args, env: options.env } }'
const patched = patchPluginPnpmPlatform(original)

test('platform filter patches the actual current plugin-manager artifact', () => {
  const { baseline } = JSON.parse(readFileSync(new URL('../../contract.json', import.meta.url)))
  const artifact = new URL(`fixtures/dsh-plugin-manager-${baseline}/lib/index.js`, import.meta.url)
  const source = readFileSync(artifact, 'utf8')
  assert.equal(hasPluginPnpmPlatform(source), false)
  const updated = patchPluginPnpmPlatform(source)
  assert.equal(hasPluginPnpmPlatform(updated), true)
  assert.equal(patchPluginPnpmPlatform(updated), updated)
})

test('only APK Android service installation commands restrict optional packages', async () => {
  for (const [platform, appDirectory, execution, command, restricted] of [
    ['android', '/apk/files', 'service', 'add', true],
    ['android', '/apk/files', 'service', 'install', true],
    ['android', '/apk/files', 'service', 'update', true],
    ['android', '/apk/files', 'service', 'view', false],
    ['android', '/apk/files', 'cli', 'install', false],
    ['android', '', 'service', 'install', false],
    ['linux', '/apk/files', 'service', 'install', false],
  ]) {
    const run = vm.runInNewContext('(' + patched + ')', {
      process: { platform, env: { DSH_FILES_DIR: appDirectory } },
    })
    const args = [command, 'fixture']
    const parent = { execution, env: { KEEP: 'yes' } }
    const { args: result, env } = await run({}, args, parent)
    assert.equal(env.KEEP, 'yes')
    assert.equal(env.DSH_PNPM_PLUGIN_SERVICE, restricted ? '1' : undefined)
    assert.deepEqual(parent.env, { KEEP: 'yes' })
    assert.deepEqual(Array.from(result).slice(0, 2), args)
    assert.equal(result.length, restricted ? 3 : 2)
    if (restricted) {
      const [prefix, json] = result[2].split('=')
      assert.equal(prefix, '--config.supported-architectures')
      assert.deepEqual(JSON.parse(json), { os: ['current'], cpu: ['current'], libc: ['current'] })
    }
  }
})

test('hoisted updates retain removal keys without fetching the old graph in the plugin service', async () => {
  const fixture = `async (currentLockfile, lockfile, opts) => {
    async function _lockfileToHoistedDepGraph(deps, opts) {
      const graph = {}
      for (const depPath of deps) {
        const depLocation = depPath
        const skipFetch = opts.currentHoistedLocations?.[depPath]?.includes(depLocation) && true
        if (!skipFetch) fetchPackage(depPath)
        graph[depPath] = {}
      }
      return { graph }
    }
    let prevGraph
    prevGraph = (await _lockfileToHoistedDepGraph(currentLockfile, {
          ...opts,
          force: true,
    })).graph
    const { graph } = await _lockfileToHoistedDepGraph(lockfile, opts)
    return Object.keys(prevGraph).filter(dir => !(dir in graph))
  }`
  const bundle = patchPnpmPreviousGraph(fixture)
  assert.equal(patchPnpmPreviousGraph(bundle), bundle)
  for (const service of [true, false]) {
    const fetched = []
    const run = vm.runInNewContext(bundle, {
      process: { env: service ? { DSH_PNPM_PLUGIN_SERVICE: '1' } : {} },
      fetchPackage: name => fetched.push(name),
    })
    const removed = await run(['old', 'foreign'], ['new', 'native'], {})
    assert.deepEqual(Array.from(removed), ['old', 'foreign'])
    assert.deepEqual(fetched, service ? ['new', 'native'] : ['old', 'foreign', 'new', 'native'])
  }
  assert.throws(() => patchPnpmPreviousGraph(fixture.repeat(2)), /anchor mismatch/)
  assert.throws(() => patchPnpmPreviousGraph(fixture.replace('skipFetch', 'unknown')), /anchor mismatch/)
  assert.throws(() => patchPnpmPreviousGraph(bundle.replace('opts.dshPreviousGraph', 'false')), /Incomplete/)
})

test('an absent, repeated or partially patched upstream anchor fails closed', () => {
  assert.equal(patchPluginPnpmPlatform(patched), patched)
  assert.throws(() => patchPluginPnpmPlatform(original.replace('async ', '')), /anchor mismatch/)
  assert.throws(() => patchPluginPnpmPlatform(original.repeat(2)), /anchor mismatch/)
  assert.throws(() => patchPluginPnpmPlatform(patched.replace('options.execution', 'null')), /incomplete/)
})
