import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { hasPluginPnpmPlatform, patchPluginPnpmPlatform } from '../data/plugin-pnpm-platform.mjs'

const { baseline } = JSON.parse(readFileSync(new URL('../../contract.json', import.meta.url)))
const artifact = new URL(`fixtures/dsh-plugin-manager-${baseline}/lib/index.js`, import.meta.url)
const original = readFileSync(artifact, 'utf8')
const patched = patchPluginPnpmPlatform(original)

test('platform filter patches the actual current plugin-manager artifact', () => {
  assert.equal(hasPluginPnpmPlatform(original), false)
  assert.equal(hasPluginPnpmPlatform(patched), true)
  assert.equal(patchPluginPnpmPlatform(patched), patched)
  assert.equal(patched.match(/this\.removeBundle\(name, true\)/g).length, 2)
})

test('only APK Android service installation commands restrict optional packages', async () => {
  const guardStart = patched.indexOf('async function runProfilePnpm(context, args, options) {')
  const guardEnd = patched.indexOf('\n\tconst env_1', guardStart)
  const runProfilePnpm = patched.slice(guardStart, guardEnd) + '\nreturn args; }'
  for (const [platform, appDirectory, execution, command, restricted] of [
    ['android', '/apk/files', 'service', 'add', true],
    ['android', '/apk/files', 'service', 'install', true],
    ['android', '/apk/files', 'service', 'update', true],
    ['android', '/apk/files', 'service', 'view', false],
    ['android', '/apk/files', 'service', 'remove', false],
    ['android', '/apk/files', 'cli', 'install', false],
    ['android', '', 'service', 'install', false],
    ['linux', '/apk/files', 'service', 'install', false],
  ]) {
    const run = vm.runInNewContext('(' + runProfilePnpm + ')', {
      process: { platform, env: { DSH_FILES_DIR: appDirectory } },
    })
    const args = [command, 'fixture']
    const result = await run({}, args, { execution })
    assert.deepEqual(Array.from(result).slice(0, 2), args)
    assert.equal(result.length, restricted ? 3 : 2)
    if (restricted) {
      const [prefix, json] = result[2].split('=')
      assert.equal(prefix, '--config.supported-architectures')
      assert.deepEqual(JSON.parse(json), { os: ['current'], cpu: ['current'], libc: ['current'] })
    }
  }
})

test('only the removal step of an APK plugin update applies the platform filter', async () => {
  const start = patched.indexOf('\n\t\tremoveBundle(name, forUpdate = false) {')
  const end = patched.indexOf('\n\t\t/** The rows', start)
  const removeBundle = patched.slice(start, end)
  for (const [platform, appDirectory, updating, restricted] of [
    ['android', '/apk/files', true, true],
    ['android', '/apk/files', undefined, false],
    ['android', '', true, false],
    ['linux', '/apk/files', true, false],
  ]) {
    const { removeBundle: remove } = vm.runInNewContext(`({${removeBundle}})`, {
      process: { platform, env: { DSH_FILES_DIR: appDirectory } },
    })
    const context = {
      change: action => action({}),
      configure: async () => true,
      installedFrom: new Map(),
      configuredRegistries: {},
      runPnpm: async args => {
        assert.deepEqual(Array.from(args).slice(0, 2), ['remove', 'fixture'])
        assert.equal(args.length, restricted ? 3 : 2)
        if (restricted) {
          const [prefix, json] = args[2].split('=')
          assert.equal(prefix, '--config.supported-architectures')
          assert.deepEqual(JSON.parse(json), { os: ['current'], cpu: ['current'], libc: ['current'] })
        }
        return { exitCode: 0 }
      },
    }
    await remove.call(context, 'fixture', updating)
  }
})

test('an absent, repeated or partially patched upstream anchor fails closed', () => {
  assert.equal(patchPluginPnpmPlatform(patched), patched)
  assert.throws(() => patchPluginPnpmPlatform(original.replace('async function runProfilePnpm', 'function runProfilePnpm')), /anchor mismatch/)
  assert.throws(() => patchPluginPnpmPlatform(original.repeat(2)), /anchor mismatch/)
  assert.throws(() => patchPluginPnpmPlatform(patched.replace('options.execution === "service"', 'false')), /incomplete/)
  assert.throws(() => patchPluginPnpmPlatform(patched.replace('removeBundle(name, forUpdate = false)', 'removeBundle(name, unexpected)')), /anchor mismatch/)
})
