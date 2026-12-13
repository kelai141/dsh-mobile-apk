// Ubuntu Actions only. Set up the same toolchain Gradle's Node subprocess will select.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { nativeControlAbiFor } from '../build-apk-debug.mjs'
import { ensureTargets, loadBuildConfig, ndkTools, resolveNdk, runCommand, selectToolchain } from '../build-phone-control-native.mjs'

const { ANDROID_HOME: sdk, GITHUB_ENV: envFile } = process.env
if (!sdk || !envFile) throw new Error('ANDROID_HOME and GITHUB_ENV are required')
const abi = nativeControlAbiFor(process.argv[2])
const config = loadBuildConfig()
const target = config.abis[abi].rustTarget
const ndkHome = join(sdk, 'ndk', config.ndkVersion)
if (!existsSync(join(ndkHome, 'source.properties'))) {
  execFileSync('sudo', [join(sdk, 'cmdline-tools/latest/bin/sdkmanager'), 'ndk;' + config.ndkVersion], { stdio: 'inherit' })
}

// A hosted runner may export a different NDK even after sdkmanager installs the pin.
// Validate the effective environment without --ndk, just like Gradle's Exec tasks.
process.env.ANDROID_NDK_HOME = ndkHome
const ndk = resolveNdk({ config })
ndkTools(ndk, config, abi)

execFileSync('rustup', ['toolchain', 'install', config.rustcVersion, '--profile', 'minimal'], { stdio: 'inherit' })
// A preinstalled stable can also match the pin; add std to the toolchain actually selected.
const toolchain = await selectToolchain({ config, run: runCommand })
await ensureTargets({ targets: [target], toolchain, run: runCommand, installTargets: true })
appendFileSync(envFile, `ANDROID_NDK_HOME=${ndk.root}\n`)
console.log(`Android native: ${abi}, NDK ${ndk.version}, rustc ${config.rustcVersion} (${toolchain}), ${target}`)
