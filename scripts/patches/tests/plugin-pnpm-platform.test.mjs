import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { hasPluginPnpmPlatform, patchPluginPnpmPlatform } from '../data/plugin-pnpm-platform.mjs'

const original = 'async function runProfilePnpm(context, args, options) { return args }'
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

test('an absent, repeated or partially patched upstream anchor fails closed', () => {
  assert.equal(patchPluginPnpmPlatform(patched), patched)
  assert.throws(() => patchPluginPnpmPlatform(original.replace('async ', '')), /anchor mismatch/)
  assert.throws(() => patchPluginPnpmPlatform(original.repeat(2)), /anchor mismatch/)
  assert.throws(() => patchPluginPnpmPlatform(patched.replace('options.execution', 'null')), /incomplete/)
})
