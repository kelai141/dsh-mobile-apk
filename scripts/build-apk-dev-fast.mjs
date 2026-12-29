#!/usr/bin/env node
// Local-only APK repack for shell/UI iteration. This skips the full release gate
// chain but retains snapshot package coverage, ABI and fingerprint checks below.
// Never publish this artifact: it has not passed the full release validation.
//
// DELIBERATE DEBUG VARIANT — do not "fix" this into assembleRelease.
// This script runs `:app:assembleDebug` on purpose: it is the fast local iteration
// path, its output is `application-debuggable` by design, and that flag is exactly
// what `scripts/check-apk-form.mjs` rejects at the final-artifact checkpoint. The
// formal packaging chain (local build-apk-013.ps1, cloud build-apk.mjs, release
// build-release.ps1) routes through `scripts/build-apk-engine.mjs`, whose
// `assembleApk()` defaults to `buildType: 'release'` and drives `:app:assembleRelease`.
// So the split is: dev-fast = debug variant, everything that ships = release variant.
// If you change one of these two Gradle tasks, read the other one first: the two
// chains intentionally differ, so "the other chain says assembleDebug" is not by
// itself evidence that this one is wrong (or right).
import { spawnSync } from 'node:child_process'
import { execApkStage, spawnApkStage } from './lib/apk-node-runtime.cjs'
import { existsSync, mkdirSync, mkdtempSync, rmSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertBioniluxDebugApk, readBioniluxDebugNative } from './lib/bionilux-debug-native.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const apkDir = root
const snapshot = join(apkDir, 'app/src/main/assets/snapshot.tar.xz')
const localSdk = process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk')
  : null
if (!process.env.ANDROID_HOME && localSdk && existsSync(localSdk)) {
  process.env.ANDROID_HOME = localSdk
}

if (!existsSync(snapshot)) {
  throw new Error('missing ' + snapshot + ': obtain a verified snapshot asset first; dev repack must not invent one')
}

// Snapshot/overlay 一致性硬阻断（仅 dev-fast 这条实际消费本地快照的路径）。
//
// 为什么必须阻断：dev repack 复用 operator 自备的 app/src/main/assets/snapshot.tar.xz，资产落后于
// engine-overlay.json / 插件登记时，设备上只表现为服务 pending（缺 dsh-fs-patch 会让 sessionController
// 不可用，新建会话直接报 service-unavailable），而打包阶段毫无提示——表面成功的 APK、实际不可用的应用。
// 这里把「检测到不一致」变成构建失败，并让 check-snapshot-packages.mjs 打印缺失条目与修复步骤。
//
// 作用边界：只影响本脚本（开发自测通道）。release/Fast/CI/静态检查都不经过它，也不读本地快照。
// 退出码语义见 scripts/check-snapshot-packages.mjs（0 通过 / 1 有缺失 / 2 前置缺失）。
{
  const gate = spawnApkStage(process.execPath, [join(apkDir, 'scripts/check-snapshot-packages.mjs'), '--snapshot', snapshot], {
    encoding: 'utf8',
  })
  const detail = (gate.stdout || '') + (gate.stderr || '')
  if (gate.status === 2) {
    process.stderr.write(detail)
    throw new Error('snapshot package check could not run; fix the prerequisite above, then rebuild')
  }
  if (gate.status !== 0) {
    process.stderr.write(detail)
    throw new Error(
      'snapshot asset is out of sync with engine-overlay/plugin registry; replace app/src/main/assets/snapshot.tar.xz ' +
        'with a verified snapshot for this checkout and target ABI (see docs/AGENTS/build-and-env.md), then rebuild',
    )
  }
}

// ABI guard (issue #668). Everything above can only prove that snapshot.sha256 *describes*
// snapshot.tar.xz. None of it can prove the archive was built for the device we are about to
// install on, and dev repack is exactly where a foreign-ABI archive slips through: it reuses
// whatever asset is lying in the tree and recomputes the fingerprint from it, so the fingerprint
// gate必过 by construction. The resulting package installs, starts its Activity and reports
// "Status: ok" from `am start -W`, then never starts the engine:
//   CANNOT LINK EXECUTABLE "/system/bin/houdini64": ".../libtermux-exec-ld-preload.so"
//     is for EM_AARCH64 (183) instead of EM_X86_64 (62)
// boot-start stays 0 and engine.log never appears. Any measurement taken on such a package
// (startup budget, a11y channel, bridge) is worthless, so refuse to build it instead.
const { normalizeLoaderAbi } = await import('./build-apk-engine.mjs')
const { readHardManifest, writeHardManifest } = await import('./build-hard-manifest.mjs')
const abiFlag = process.argv.indexOf('--abi')
const abiOnly = process.argv.includes('--abi-only')
const target = abiFlag !== -1 ? process.argv[abiFlag + 1] : (process.env.DSH_DEV_ABI || process.env.DSH_TARGET_ABI)
const requestedAbi = normalizeLoaderAbi(target)
if ((abiFlag !== -1 || target) && (!requestedAbi || process.argv.lastIndexOf('--abi') !== abiFlag)) {
  throw new Error('expected one valid --abi (x86_64 or aarch64)')
}
const wantedAbi = requestedAbi === 'arm64' ? 'aarch64' : requestedAbi
// Even --abi-only checks the actual executable digest and duplicate entries.
const manifest = readHardManifest(snapshot, requestedAbi)
const snapshotAbi = manifest.androidNode.abi === 'arm64' ? 'aarch64' : manifest.androidNode.abi
console.log('DEV-FAST snapshot ABI = ' + snapshotAbi)
// When the caller did not say which ABI they are targeting, ask the device they are about to
// install on instead of quietly skipping the check. Inferring here is what turns the guard from
// advisory into a real requirement on the common path: the whole failure mode is "I did not think
// about ABI", so a guard that only fires when you remember to pass --abi guards nothing.
//
// Inference must never break a build: no adb, no device or several devices all mean "cannot tell",
// which falls back to the advisory message rather than throwing.
function abiFromConnectedDevice() {
  const serial = process.env.ANDROID_SERIAL || process.env.ADB_SERIAL || null
  const list = spawnSync('adb', ['devices'], { encoding: 'utf8', timeout: 5000 })
  if (list.status !== 0 || !list.stdout) return { abi: null, why: 'adb unavailable' }
  const ready = list.stdout.split('\n').slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols[1] === 'device')
    .map((cols) => cols[0])
  if (ready.length === 0) return { abi: null, why: 'no device' }
  // abilist[0] is the preferred ABI. Some x86_64 emulators also advertise arm64-v8a through houdini
  // translation, but translated binaries still cannot exec when their own machine type is wrong
  // (that is the houdini64 CANNOT LINK failure), so only the primary ABI counts.
  const primary = (devices) => devices.map((device) => {
    const prop = spawnSync('adb', ['-s', device, 'shell', 'getprop', 'ro.product.cpu.abilist'],
      { encoding: 'utf8', timeout: 5000 })
    const first = (prop.stdout || '').trim().split(',')[0].trim()
    if (prop.status !== 0 || !first) return null
    if (first === 'x86_64') return 'x86_64'
    if (first === 'arm64-v8a' || first === 'arm64') return 'aarch64'
    return null
  })
  if (serial) {
    const [abi] = primary([serial])
    return abi
      ? { abi, why: serial }
      : { abi: null, why: 'cannot read a supported primary ABI from ' + serial }
  }
  // Several devices are normal here (a dev box with a few emulators). They almost always share one
  // ABI, and refusing to infer in that case would silently disable the guard on exactly the machines
  // that need it. Only a genuine mix is ambiguous.
  const abis = primary(ready)
  if (abis.some((abi) => !abi)) return { abi: null, why: 'cannot read a supported primary ABI from ' + ready.join(', ') }
  const distinct = [...new Set(abis)]
  if (distinct.length > 1) return { abi: null, why: ready.length + ' devices disagree (' + distinct.join(' vs ') + '), set ANDROID_SERIAL' }
  return { abi: distinct[0], why: ready.join(', ') }
}
let effectiveAbi = wantedAbi
if (!effectiveAbi) {
  const inferred = abiFromConnectedDevice()
  if (inferred.abi) {
    effectiveAbi = inferred.abi
    console.log('DEV-FAST: no --abi given; inferred ' + inferred.abi + ' from connected device ' + inferred.why)
  } else {
    console.log('DEV-FAST: no --abi given and no target inferred (' + inferred.why + '), so the ABI above is NOT checked; pass --abi <x86_64|aarch64> to make it a hard requirement')
  }
}
if (effectiveAbi && effectiveAbi !== snapshotAbi) {
  throw new Error('snapshot ABI is ' + snapshotAbi + ' but the target is ' + effectiveAbi
    + (wantedAbi ? ' (from --abi)' : ' (inferred from the connected device)')
    + ': installing a ' + snapshotAbi + ' snapshot on a ' + effectiveAbi
    + ' device dies at exec with "CANNOT LINK EXECUTABLE houdini64", and the package still looks fine to "am start -W". Rebuild or fetch a ' + effectiveAbi + ' snapshot, or pass the matching --abi if you really mean it')
}
if (abiOnly) {
  console.log('DEV-FAST: --abi-only, stopping before Gradle')
  process.exit(0)
}
const nativeFlag = process.argv.indexOf('--bionilux-native-dir')
const nativeDir = nativeFlag === -1 ? undefined : process.argv[nativeFlag + 1]
if (nativeFlag !== -1 && (!nativeDir || nativeDir.startsWith('--'))) {
  throw new Error('--bionilux-native-dir requires a path to the verified native build output')
}
const nativeAssets = nativeDir ? readBioniluxDebugNative(resolve(nativeDir), snapshotAbi) : null
const artifact = nativeAssets ? 'dsh-mobile-apk-dev-fast-bionilux.apk' : 'dsh-mobile-apk-dev-fast.apk'
const output = join(root, '.deploy-tmp', 'dev-fast', artifact)
// The bundle fingerprint is the OTHER half of the same gate, and it was missing here.
//
// EngineManager.snapshotFingerprintProblem() runs BEFORE the Hard manifest check, so a package
// without snapshot.sha256 is refused at the earlier gate (stage=snapshot-bundled-sha-missing) and
// never even reaches ensureHard. Symptom is nasty: am start -W still reports Status: ok with a
// plausible TotalTime, because it measures the Activity, not the engine — while boot-start stays 0
// and engine.log never appears. Anyone measuring a startup budget on such a package concludes
// "startup is fine", which is the opposite of the truth.
//
// build-apk-engine.mjs already writes this file for the release/Fast paths; dev repack simply
// forgot the step. Derive it from the same archive we are about to embed, never invent a value.
const fingerprint = join(apkDir, 'app/src/main/assets/snapshot.sha256')
const digest = manifest.fingerprint
// A declared fingerprint that disagrees with the archive sitting next to it is the ONLY cheap
// evidence that somebody swapped the archive without regenerating the declaration (issue #668).
// The write below erases that evidence, so report it first instead of silently adopting the value.
if (existsSync(fingerprint)) {
  const declared = readFileSync(fingerprint, 'ascii').trim()
  if (declared && declared !== digest) {
    console.warn('WARN: snapshot.sha256 declares ' + declared)
    console.warn('WARN: the archive actually hashes to ' + digest)
    console.warn('WARN: declaration and archive disagree, so this asset was swapped without regenerating it; confirm the ABI reported above matches your device before trusting any measurement taken on this package')
  }
}
writeFileSync(fingerprint, digest, 'ascii')
console.log('snapshot.sha256 = ' + digest)
mkdirSync(dirname(output), { recursive: true })
// EngineManager refuses to launch when its product ownership manifest is absent.
// Generate it from the exact embedded archive before Gradle packages assets.
//
// ORDER IS LOAD-BEARING (issue #1241): this must run BEFORE the fingerprint gate below. The gate
// runs with --require and now also demands a *usable* manifest (non-empty entries/profileEntries),
// so on a clean checkout — where plugin-hard-manifest.json is gitignored and therefore absent —
// checking first turns every first run of this script into a hard red
// ("SNAPSHOT-FINGERPRINT CHECK FAILED: Hard 插件清单缺席") even though the very next step was going
// to create exactly that file. Generating first also makes the gate meaningful: it now validates the
// manifest derived from THIS archive instead of whatever a previous build left behind.
const hardManifest = join(apkDir, 'app/src/main/assets/plugin-hard-manifest.json')
writeHardManifest(hardManifest, manifest)
if (!existsSync(hardManifest) || readFileSync(hardManifest).length === 0) {
  throw new Error('missing or empty ' + hardManifest + ': engine would refuse to start')
}
// Fail loudly if either gate asset is absent or inconsistent. Without this, a regression in the
// two generation steps above would silently produce a package whose engine never starts.
execApkStage(process.execPath, [join(root, 'scripts', 'check-snapshot-fingerprint.mjs'), '--require'],
  { cwd: root, stdio: 'inherit' })
// Wipe the variant output before Gradle runs (issue #1241, third defect). The debug APK path is
// reused across runs, and incremental packaging rewrote the new snapshot into the OLD file without
// truncating: the stale tail stayed on disk, the central directory referenced only the last segment,
// and the artifact ballooned from 206,532,103 B to 407,510,549 B (3309 local file headers vs 241
// central-directory entries; ~201 MB unreferenced hole). Installing that file doubles the transfer
// and it cannot be used as verification evidence. Same rule as build-apk-engine.mjs:102 and the
// local chain (build-apk-013.ps1 clears this run per ABI): the terminal APK is always freshly built.
rmSync(join(apkDir, 'app', 'build', 'outputs', 'apk', 'debug'), { recursive: true, force: true })
const gradle = process.platform === 'win32' ? 'gradlew.bat' : './gradlew'
const args = [':app:assembleDebug', '--no-daemon', '--console=plain', '-PversionNameSuffix=-DEV-FAST',
  '-PnativeControlAbis=' + (snapshotAbi === 'aarch64' ? 'arm64-v8a' : snapshotAbi)]
console.log('DEV-FAST: all release gates skipped; artifact is for local verification only')
let nativeStage
try {
  if (nativeAssets) {
    const build = join(apkDir, 'app', 'build')
    mkdirSync(build, { recursive: true })
    nativeStage = mkdtempSync(join(build, 'bionilux-debug-'))
    const jni = join(nativeStage, 'x86_64')
    mkdirSync(jni)
    for (const { name, bytes } of nativeAssets) writeFileSync(join(jni, name), bytes)
    args.push(`-PnativeLinuxCompatibilityDir=build/${basename(nativeStage)}`)
  }
  execApkStage(gradle, args, { cwd: apkDir, stdio: 'inherit', shell: process.platform === 'win32' })
  const built = join(apkDir, 'app/build/outputs/apk/debug/app-debug.apk')
  if (!existsSync(built)) throw new Error('gradle finished without ' + built)
  if (nativeAssets) {
    assertBioniluxDebugApk(built, nativeAssets)
    console.log('Bionilux debug APK contains the verified x86_64 loader and ldconfig')
  }
  execApkStage(process.execPath, [join(apkDir, 'scripts/check-snapshot-fingerprint.mjs'),
    '--apk', built, '--sha256', digest], { cwd: root, stdio: 'inherit' })
  copyFileSync(built, output)
} finally {
  if (nativeStage) rmSync(nativeStage, { recursive: true, force: true })
}
console.log('DEV-FAST artifact: ' + output)
console.log('Install with adb install -r -t; do not attach this package to a release.')
