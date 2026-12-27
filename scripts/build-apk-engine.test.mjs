import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUILD_TYPES, assembleApk, normalizeLoaderAbi, parseArgs, verifyApks, resolveEngineKeystoreCredentials } from './build-apk-engine.mjs'
import { evaluateBadging } from './check-apk-form.mjs'

function fixture(t) {
  isolateEngineEnv(t)
  const root = mkdtempSync(join(tmpdir(), 'dsh-build-engine-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [apkDir, outputDir] = [join(root, 'apk'), join(root, 'out')]
  const snapshot = join(root, 'snapshot.tar.xz')
  mkdirSync(apkDir, { recursive: true })
  writeFileSync(snapshot, Buffer.from('test-snapshot-bytes'))
  return { root, apkDir, outputDir, snapshot }
}

test('shared terminal engine installs snapshot and fingerprint, builds, then copies the caller-named artifact', (t) => {
  const f = fixture(t)
  const oldIntermediates = join(f.apkDir, 'app', 'build', 'intermediates', 'assets', 'stale')
  const oldOutput = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'stale.apk')
  mkdirSync(join(oldIntermediates, '..'), { recursive: true })
  mkdirSync(join(oldOutput, '..'), { recursive: true })
  writeFileSync(oldIntermediates, 'stale')
  writeFileSync(oldOutput, 'stale')
  const calls = []
  const runner = (command, args, options) => {
    calls.push({ command, args, options })
    if (args[0]?.endsWith('check-snapshot-fingerprint.mjs')) return { status: 0 }
    if (args[0]?.endsWith('build-hard-manifest.mjs')) {
      const out = args[args.indexOf('--out') + 1]
      writeFileSync(out, JSON.stringify({ schema: 1, complete: true, fingerprint: 'fixture', entries: [{ id: 'factory', name: 'factory-plugin' }] }))
      return { status: 0 }
    }
    // issue #1077：终端阶段在拷贝进交付目录**之前**就对 Gradle 产物验签。
    // 这里断言它判的是 am build 的输出，而不是交付目录里那份尚未存在的拷贝。
    if (args[0]?.endsWith('check-apk-signatures.mjs')) {
      assert.equal(command, process.execPath)
      assert.ok(args.includes('--apk'), '签名段必须按文件验，不是按目录')
      assert.equal(args[args.indexOf('--apk') + 1], join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'))
      return { status: 0 }
    }
    // issue #1119：产物形态门禁（--self-test 与 --dir 两段）也在终端阶段里，同样要放行。
    if (args[0]?.endsWith('check-apk-form.mjs')) return { status: 0 }
    assert.equal(command, process.platform === 'win32' ? 'gradlew.bat' : './gradlew')
    // 发布资产从 release 变体产出（issue #1118）：debug 变体带 android:debuggable。
    assert.deepEqual(args, [':app:assembleRelease', '--no-daemon', '-PversionNameSuffix=-preview'])
    const built = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
    mkdirSync(join(built, '..'), { recursive: true })
    writeFileSync(built, Buffer.from('signed-test-apk'))
    return { status: 0 }
  }

  const result = assembleApk({
    snapshot: f.snapshot,
    apkDir: f.apkDir,
    outputDir: f.outputDir,
    artifactName: 'custom-name-x86_64.apk',
    suffix: '-preview',
    clean: true,
    fingerprintGate: '/tools/check-snapshot-fingerprint.mjs',
    log() {},
  }, runner)

  assert.equal(result, join(f.outputDir, 'custom-name-x86_64.apk'))
  assert.equal(readFileSync(join(f.apkDir, 'app', 'src', 'main', 'assets', 'snapshot.tar.xz')).toString(), 'test-snapshot-bytes')
  assert.equal(readFileSync(join(f.apkDir, 'app', 'src', 'main', 'assets', 'snapshot.sha256'), 'utf8'),
    createHash('sha256').update(readFileSync(f.snapshot)).digest('hex'))
  assert.equal(readFileSync(result).toString(), 'signed-test-apk')
  assert.ok(existsSync(join(f.apkDir, 'app', 'src', 'main', 'assets', 'plugin-hard-manifest.json')))
  assert.equal(existsSync(oldIntermediates), false)
  // 6 段：hard-manifest -> fingerprint -> Gradle -> APK 快照指纹 -> 验签 -> 产物形态
  // （#1077 把验签提到拷贝之前；#1119 在验签之后追加了产物形态一段。
  //  assembleApk 里 selfTest=false —— 调用方三路各自跑过 --self-test，这里不重复。）
  assert.equal(calls.length, 6)
  assert.equal(calls[0].args[0].endsWith('build-hard-manifest.mjs'), true)
  assert.equal(calls[0].args[calls[0].args.indexOf('--snapshot') + 1], join(f.apkDir, 'app', 'src', 'main', 'assets', 'snapshot.tar.xz'))
  assert.equal(calls[0].args.includes('--abi'), false)
  assert.equal(calls[0].args[calls[0].args.indexOf('--out') + 1], join(f.apkDir, 'app', 'src', 'main', 'assets', 'plugin-hard-manifest.json'))
  assert.equal(calls[0].options.cwd, resolve(fileURLToPath(new URL('.', import.meta.url))))
  assert.equal(calls[0].options.shell, false, 'Node build hooks execute directly on Windows')
  assert.deepEqual(calls[1].args.slice(-1), ['--require'])
  assert.equal(calls[1].options.cwd, resolve(fileURLToPath(new URL('.', import.meta.url))))
  assert.equal(calls[1].options.shell, false)
  assert.equal(calls[2].options.cwd, resolve(f.apkDir))
  assert.equal(calls[2].options.shell, process.platform === 'win32')
  assert.deepEqual(calls[3].args.slice(1), ['--apk', join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'),
    '--sha256', createHash('sha256').update(readFileSync(f.snapshot)).digest('hex')])
  assert.equal(calls[4].args[0].endsWith('check-apk-signatures.mjs'), true, '验签必须在拷贝之前')
  assert.equal(calls[5].args[0].endsWith('check-apk-form.mjs'), true, '产物形态（#1119）必须在拷贝之前')
  assert.equal(calls[5].options.cwd, resolve(fileURLToPath(new URL('.', import.meta.url))))
})

/**
 * issue #1705：给了 loader 源目录时，引擎必须
 *   ① 先用门禁把**单个 ABI** 的 loader 落到 stage 目录（不是把调用方目录直接交给 Gradle——
 *      本仓无 abiFilters/splits，直接给会让两个 APK 都带上两种 ABI 的 loader）；
 *   ② 把 stage 目录（而非源目录）作为 Gradle 属性；
 *   ③ 在**拷进交付目录之前**对产物断言一遍（与 #1077 的验签同一位置）。
 */
test('a native Linux loader source directory is staged per ABI and asserted on the artifact', (t) => {
  const f = fixture(t)
  const loaderDir = join(f.root, 'loader')
  mkdirSync(join(loaderDir, 'arm64-v8a'), { recursive: true })
  writeFileSync(join(loaderDir, 'arm64-v8a', 'libbionilux-loader.so'), Buffer.from('ELF-fixture'))
  let gradleArgs
  let stageCall
  let artifactCall
  const runner = (command, args) => {
    if (args[0]?.endsWith('check-apk-signatures.mjs') || args[0]?.endsWith('check-apk-form.mjs')) return { status: 0 }
    if (args[0]?.endsWith('check-native-linux-loader.mjs')) {
      assert.equal(command, process.execPath, 'loader 门禁按 Node 直接执行（Windows 上不能被 cmd 拆路径）')
      if (args.includes('--stage')) { stageCall = args; return { status: 0 } }
      artifactCall = args
      return { status: 0 }
    }
    if (command === 'gradlew.bat' || command === './gradlew') {
      gradleArgs = args
      const built = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
      mkdirSync(join(built, '..'), { recursive: true })
      writeFileSync(built, Buffer.from('signed-test-apk'))
    }
    return { status: 0 }
  }
  assembleApk({
    snapshot: f.snapshot,
    apkDir: f.apkDir,
    outputDir: f.outputDir,
    artifactName: 'with-loader.apk',
    fingerprintGate: '/tools/check-snapshot-fingerprint.mjs',
    nativeLinuxLoaderDir: loaderDir,
    abi: 'aarch64',
    log() {},
  }, runner)
  // ① stage 调用带来源目录与 stage 落点，且 stage 落在构建目录内（不会残留到源码树）。
  assert.ok(stageCall, '必须先经门禁分档再交给 Gradle')
  assert.equal(stageCall[stageCall.indexOf('--source') + 1], resolve(loaderDir))
  const staged = stageCall[stageCall.indexOf('--stage') + 1]
  assert.ok(staged.startsWith(join(f.apkDir, 'app', 'build')), 'stage 目录必须落在 app/build 下：' + staged)
  // ② 交给 Gradle 的是 stage 目录，不是调用方目录（否则两个 ABI 的 loader 会互相串味）。
  assert.ok(gradleArgs.includes(`-PnativeLinuxLoaderDir=${staged}`),
    'Gradle 属性必须是分档后的目录，实际: ' + gradleArgs.join(' '))
  assert.ok(gradleArgs.includes('-PnativeControlAbis=arm64-v8a'))
  assert.equal(stageCall[stageCall.indexOf('--abi') + 1], 'arm64')
  assert.equal(gradleArgs.some((arg) => arg.includes(loaderDir) && !arg.includes(staged)), false,
    '不得把未分档的源目录交给 Gradle')
  // ③ 产物断言用 --require（给了源目录就必须真的带上 loader），且排在签名的同一关口。
  assert.ok(artifactCall, '产物档 loader 断言必须在终端阶段执行')
  assert.ok(artifactCall.includes('--require'))
  assert.equal(artifactCall[artifactCall.indexOf('--apk') + 1],
    join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'),
    '产物断言必须判 Gradle 的输出，不是交付目录里那份拷贝')
})

test('an absent native Linux loader directory leaves the Gradle arguments unchanged', (t) => {
  const f = fixture(t)
  let gradleArgs
  let loaderGateCalls = 0
  const runner = (command, args) => {
    if (args[0]?.endsWith('check-apk-signatures.mjs') || args[0]?.endsWith('check-apk-form.mjs')) return { status: 0 }
    if (args[0]?.endsWith('check-native-linux-loader.mjs')) { loaderGateCalls += 1; return { status: 0 } }
    if (command === 'gradlew.bat' || command === './gradlew') {
      gradleArgs = args
      const built = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
      mkdirSync(join(built, '..'), { recursive: true })
      writeFileSync(built, Buffer.from('signed-test-apk'))
    }
    return { status: 0 }
  }
  assembleApk({
    snapshot: f.snapshot,
    apkDir: f.apkDir,
    outputDir: f.outputDir,
    artifactName: 'without-loader.apk',
    fingerprintGate: '/tools/check-snapshot-fingerprint.mjs',
    log() {},
  }, runner)
  // #1705 的兼容承诺：不设 loader 目录时，构建参数与产物和改动前**完全一致**。
  assert.equal(gradleArgs.some((arg) => arg.startsWith('-PnativeLinuxLoaderDir=')), false)
  assert.equal(loaderGateCalls, 0, '没有 loader 源目录时不得凭空跑 loader 门禁')
})

/**
 * issue #1705 的「两个命名维度」：本地链循环用 arm64 / x86_64，发布链用 arm64-v8a / x86_64，
 * bionilux 资产名用 aarch64 / x86_64。规范化必须三种写法都认，且拒绝未知拼写——
 * 猜错一个拼写的后果是**另一个 ABI 的 ELF 被装进本包**，只有设备上才炸。
 */
test('loader ABI spellings from all three chains normalize, unknown spellings are rejected', () => {
  assert.equal(normalizeLoaderAbi('arm64'), 'arm64')
  assert.equal(normalizeLoaderAbi('arm64-v8a'), 'arm64')
  assert.equal(normalizeLoaderAbi('aarch64'), 'arm64')
  assert.equal(normalizeLoaderAbi('x86_64'), 'x86_64')
  assert.equal(normalizeLoaderAbi('ARM64-V8A'), 'arm64', '大小写不应改变语义')
  assert.equal(normalizeLoaderAbi('arm'), null)
  assert.equal(normalizeLoaderAbi('armv7'), null)
  assert.equal(normalizeLoaderAbi(''), null)
  assert.equal(normalizeLoaderAbi(undefined), null)
})

test('an unknown loader ABI fails the build before Gradle instead of guessing', (t) => {
  const f = fixture(t)
  const loaderDir = join(f.root, 'loader')
  mkdirSync(join(loaderDir, 'arm64-v8a'), { recursive: true })
  writeFileSync(join(loaderDir, 'arm64-v8a', 'libbionilux-loader.so'), Buffer.from('ELF-fixture'))
  let gradleRan = false
  assert.throws(() => assembleApk({
    snapshot: f.snapshot,
    apkDir: f.apkDir,
    outputDir: f.outputDir,
    artifactName: 'bad-abi.apk',
    fingerprintGate: '/tools/check-snapshot-fingerprint.mjs',
    nativeLinuxLoaderDir: loaderDir,
    abi: 'armv7',
    log() {},
  }, (command, args) => {
    if (args[0]?.endsWith('check-snapshot-fingerprint.mjs') || args[0]?.endsWith('build-hard-manifest.mjs')) return { status: 0 }
    if (command === 'gradlew.bat' || command === './gradlew') { gradleRan = true; return { status: 0 } }
    return { status: 0 }
  }), /unknown ABI/)
  assert.equal(gradleRan, false, 'ABI 拼错必须在 Gradle 之前中止，不能先出一份错架构的包')
})

test('fingerprint rejection stops before Gradle and a Gradle failure does not copy an artifact', (t) => {
  const f = fixture(t)
  let gradleCalls = 0
  assert.throws(() => assembleApk({
    snapshot: f.snapshot, apkDir: f.apkDir, outputDir: f.outputDir,
    artifactName: 'failed.apk', fingerprintGate: '/tools/check-snapshot-fingerprint.mjs', log() {},
  }, (command, args) => {
    if (args[0]?.endsWith('check-snapshot-fingerprint.mjs')) return { status: 1 }
    if (args[0]?.endsWith('build-hard-manifest.mjs')) return { status: 0 }
    gradleCalls += 1
    return { status: 0 }
  }), /failed \(1\)/)
  assert.equal(gradleCalls, 0)

  assert.throws(() => assembleApk({
    snapshot: f.snapshot, apkDir: f.apkDir, outputDir: f.outputDir,
    artifactName: 'failed.apk', fingerprintGate: '/tools/check-snapshot-fingerprint.mjs', log() {},
  }, (command, args) => args[0]?.endsWith('check-snapshot-fingerprint.mjs') ? { status: 0 }
    : args[0]?.endsWith('build-hard-manifest.mjs') ? { status: 0 } : { status: 7 }), /failed \(7\)/)
  assert.equal(existsSync(join(f.outputDir, 'failed.apk')), false)
})

test('release mode preserves existing intermediates when clean is not requested', (t) => {
  const f = fixture(t)
  const marker = join(f.apkDir, 'app', 'build', 'intermediates', 'assets', 'preserve-me')
  mkdirSync(join(marker, '..'), { recursive: true })
  writeFileSync(marker, 'existing')
  assembleApk({
    snapshot: f.snapshot, apkDir: f.apkDir, outputDir: f.outputDir,
    artifactName: 'release-arm64-v8a.apk', suffix: '', gradleCommand: 'custom-gradle', log() {},
  }, (command, args) => {
    if (args[0]?.endsWith('check-snapshot-fingerprint.mjs')) return { status: 0 }
    if (args[0]?.endsWith('build-hard-manifest.mjs')) return { status: 0 }
    // #1077：终端阶段在拷贝前先验签，这一支不得被当成 gradle 调用。
    if (args[0]?.endsWith('check-apk-signatures.mjs')) return { status: 0 }
    // #1119：签名之后还有产物形态门禁，同样不是 gradle 调用。
    if (args[0]?.endsWith('check-apk-form.mjs')) return { status: 0 }
    assert.equal(command, 'custom-gradle')
    const built = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
    mkdirSync(join(built, '..'), { recursive: true })
    writeFileSync(built, 'release-apk')
    return { status: 0 }
  })
  assert.equal(readFileSync(marker, 'utf8'), 'existing')
})

test('every assemble removes stale APK output of the SELECTED variant before Gradle so a zero-work success cannot deliver it', (t) => {
  const f = fixture(t)
  const releaseOutput = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release')
  const debugOutput = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'debug')
  mkdirSync(releaseOutput, { recursive: true })
  mkdirSync(debugOutput, { recursive: true })
  writeFileSync(join(releaseOutput, 'app-release.apk'), 'stale-release-apk')
  // 另一个变体的陈旧产物：既不得被当成本次交付物，也不该被误清（清理范围 = 所选变体）。
  writeFileSync(join(debugOutput, 'app-debug.apk'), 'stale-debug-apk')
  assert.throws(() => assembleApk({
    snapshot: f.snapshot, apkDir: f.apkDir, outputDir: f.outputDir,
    artifactName: 'fresh.apk', fingerprintGate: '/tools/check-snapshot-fingerprint.mjs', log() {},
  }, (command, args) => args[0]?.endsWith('check-snapshot-fingerprint.mjs')
    ? { status: 0 }
    : { status: 0 }), /APK is missing/)
  assert.equal(existsSync(join(releaseOutput, 'app-release.apk')), false, '所选变体（release）的陈旧产物必须已被清掉')
  assert.equal(readFileSync(join(debugOutput, 'app-debug.apk'), 'utf8'), 'stale-debug-apk', '未选变体的目录不在清理范围内')
  assert.equal(existsSync(join(f.outputDir, 'fresh.apk')), false)
})

test('buildType selects both the Gradle task and the variant output directory', (t) => {
  const f = fixture(t)
  const seen = []
  assembleApk({
    snapshot: f.snapshot, apkDir: f.apkDir, outputDir: f.outputDir,
    artifactName: 'debug-variant.apk', buildType: 'debug',
    fingerprintGate: '/tools/check-snapshot-fingerprint.mjs', log() {},
  }, (command, args) => {
    if (args[0]?.endsWith('check-snapshot-fingerprint.mjs')) return { status: 0 }
    if (args[0]?.endsWith('build-hard-manifest.mjs')) return { status: 0 }
    seen.push(args)
    const built = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')
    mkdirSync(join(built, '..'), { recursive: true })
    writeFileSync(built, 'debug-variant-apk')
    return { status: 0 }
  })
  // 构建类型没有被写死成 release：这是「受控负控」与将来 official 变体可用的前提。
  assert.deepEqual(seen[0], [':app:assembleDebug', '--no-daemon', '-PversionNameSuffix='])
  assert.equal(readFileSync(join(f.outputDir, 'debug-variant.apk'), 'utf8'), 'debug-variant-apk')
})

test('an unknown buildType fails before Gradle runs instead of surfacing as a missing APK', (t) => {
  const f = fixture(t)
  let gradleCalls = 0
  assert.throws(() => assembleApk({
    snapshot: f.snapshot, apkDir: f.apkDir, outputDir: f.outputDir,
    artifactName: 'typo.apk', buildType: 'relese',
    fingerprintGate: '/tools/check-snapshot-fingerprint.mjs', log() {},
  }, (command, args) => {
    if (args[0]?.endsWith('check-snapshot-fingerprint.mjs')) return { status: 0 }
    if (args[0]?.endsWith('build-hard-manifest.mjs')) return { status: 0 }
    gradleCalls += 1
    return { status: 0 }
  }), /unsupported buildType "relese"/)
  assert.equal(gradleCalls, 0, '拼错构建类型时不得先跑一次全量 Gradle 再报「APK is missing」')
})

test('assemble --build-type is parsed into the option the engine reads', () => {
  assert.equal(parseArgs(['assemble', '--build-type', 'debug']).buildType, 'debug')
  assert.deepEqual(BUILD_TYPES, ['release', 'debug'])
})

test('shared final-artifact stage self-tests and verifies signatures then form of the caller-selected scope', (t) => {
  isolateEngineEnv(t)
  const calls = []
  verifyApks({
    directories: ['/release/apk'],
    signatureGate: '/tools/check-apk-signatures.mjs',
    formGate: '/tools/check-apk-form.mjs',
    keystore: '/release/debug.keystore',
    log() {},
  }, (command, args, options) => { calls.push({ command, args, options }); return { status: 0 } })
  // Both judgements are properties of the delivered bytes, so they share one checkpoint:
  // self-test + verify for the signature gate, then self-test + verify for the form gate.
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[0].args, ['/tools/check-apk-signatures.mjs', '--self-test'])
  // issue #1031：keystore 凭据必须显式传给检查器——门禁不再内置「猜一个默认值」的回落。
  assert.deepEqual(calls[1].args, ['/tools/check-apk-signatures.mjs', '--dir', resolve('/release/apk'), '--keystore', resolve('/release/debug.keystore'),
    '--keystore-alias', 'androiddebugkey', '--keystore-pass', 'android'])
  assert.deepEqual(calls[2].args, ['/tools/check-apk-form.mjs', '--self-test'])
  // --require: a build machine ships an SDK, so an unresolvable aapt2 must fail rather than skip.
  assert.deepEqual(calls[3].args, ['/tools/check-apk-form.mjs', '--dir', resolve('/release/apk'), '--require'])
  assert.equal(calls[0].command, process.execPath)
  assert.equal(calls[0].options.shell, false, 'signature gate must use Node directly on Windows')
  assert.equal(calls[1].options.shell, false, 'signature gate must use Node directly on Windows')
  assert.equal(calls[2].options.shell, false, 'form gate must use Node directly on Windows')
  assert.equal(calls[3].options.shell, false, 'form gate must use Node directly on Windows')
})

test('受控负控：把构建类型改回 debug 后，最终产物形态门禁必须判红并中止交付（release 同一路径判绿）', (t) => {
  // 双向受控负控：同一个 assemble + verify 终端段，只改 buildType 一个输入。
  // 判红不是「模拟一个失败」，而是把该变体真实的 badging 交给 check-apk-form.mjs 的**同一个判定函数**
  // （evaluateBadging）算出的结论 —— 判据与生产同源，不是测试自己另写一份。
  const releaseBadging = [
    "package: name='com.dsharnessmobile.shell' versionCode='53' versionName='0.14.9'",
    "minSdkVersion:'26'",
    "targetSdkVersion:'34'",
    "launchable-activity: name='com.dsharnessmobile.shell.MainActivity'  label='' icon=''",
  ].join('\n')
  const debugBadging = releaseBadging.replace('launchable-activity:', 'application-debuggable\nlaunchable-activity:')
  const releaseVerdict = evaluateBadging({ exitCode: 0, output: releaseBadging })
  const debugVerdict = evaluateBadging({ exitCode: 0, output: debugBadging })
  assert.equal(releaseVerdict.ok, true)
  assert.equal(debugVerdict.ok, false)

  const run = (buildType, verdict) => {
    const f = fixture(t)
    const delivered = assembleApk({
      snapshot: f.snapshot, apkDir: f.apkDir, outputDir: f.outputDir,
      artifactName: buildType + '.apk', buildType,
      fingerprintGate: '/tools/check-snapshot-fingerprint.mjs', log() {},
    }, (command, args) => {
      if (args[0]?.endsWith('check-snapshot-fingerprint.mjs')) return { status: 0 }
      if (args[0]?.endsWith('build-hard-manifest.mjs')) return { status: 0 }
      // issue #1077：终端阶段在拷贝前先跑签名与形态两段门禁，它们不是 Gradle 调用。
      if (args[0]?.endsWith('check-apk-signatures.mjs')) return { status: 0 }
      if (args[0]?.endsWith('check-apk-form.mjs')) return { status: 0 }
      // Gradle 任务必须跟着 buildType 走：debug 档不得被 release 任务悄悄顶替。
      assert.equal(args[0], buildType === 'debug' ? ':app:assembleDebug' : ':app:assembleRelease')
      const built = join(f.apkDir, 'app', 'build', 'outputs', 'apk', buildType, 'app-' + buildType + '.apk')
      mkdirSync(join(built, '..'), { recursive: true })
      writeFileSync(built, buildType + '-variant')
      return { status: 0 }
    })
    const calls = []
    const verify = () => verifyApks({
      files: [delivered],
      signatureGate: '/tools/check-apk-signatures.mjs',
      formGate: '/tools/check-apk-form.mjs',
      keystore: '/release/debug.keystore',
      log() {},
    }, (command, args) => {
      calls.push(args)
      if (args[0] === '/tools/check-apk-form.mjs' && args.includes('--require')) return { status: verdict.ok ? 0 : 1 }
      return { status: 0 }
    })
    return { verify, calls, delivered }
  }

  // release 档：形态判绿，终端段正常返回，形态段确实以 --require 调过。
  const release = run('release', releaseVerdict)
  assert.doesNotThrow(release.verify)
  assert.deepEqual(release.calls.at(-1), ['/tools/check-apk-form.mjs', '--apk', resolve(release.delivered), '--require'])

  // debug 档：同一段必须判红中止 —— 否则「构建类型回退」会静默交付 debuggable 产物。
  const debug = run('debug', debugVerdict)
  assert.throws(debug.verify, /failed \(1\)/)
  assert.deepEqual(debug.calls.at(-1), ['/tools/check-apk-form.mjs', '--apk', resolve(debug.delivered), '--require'])
})

test('verifyForm=false 只跳过发布链的形态门禁：签名照跑，且默认仍是严格档', (t) => {
  isolateEngineEnv(t)
  // 为什么需要这条缝：调试包（buildType=debug）的「含 application-debuggable」是**期望值**，
  // 发布链的形态判据对那个变体恒红。把所有 debug 构建的形态判据一律删掉是错的 ——
  // 0.14.9 的事故形态（构建类型被静默改回 debug）只有那条判据能抓。故做成显式开关：
  // 只有 debug 链显式声明 verifyForm=false，release 路径一行不变。
  //
  // 本用例断言三件事，缺任一条这个开关就会退化成「顺手关掉门禁」：
  //   ① skipForm 时签名门禁**仍然**以 --keystore/--keystore-alias/--keystore-pass 被调用；
  //   ② skipForm 时形态门禁一次都不被调用（含它的 --self-test）；
  //   ③ 默认（不给该参数）时形态门禁**仍然**以 --require 被调用 —— 也就是「忘记传」= 保持严格。
  const calls = []
  const verify = (extra) => verifyApks({
    files: ['/out/x.apk'],
    signatureGate: '/tools/check-apk-signatures.mjs',
    formGate: '/tools/check-apk-form.mjs',
    keystore: '/release/debug.keystore',
    log() {},
    ...extra,
  }, (command, args) => { calls.push(args); return { status: 0 } })

  calls.length = 0
  verify({ skipForm: true })
  const signatureCall = calls.find((a) => a[0] === '/tools/check-apk-signatures.mjs' && a.includes('--apk'))
  assert.ok(signatureCall, 'skipForm 时签名门禁必须照跑')
  // 只断言凭据确实被显式传了，不逐字比整条 argv：路径要过 resolve()，在 Windows 上会带盘符，
  // 逐字比对实际验证的是平台路径拼接，不是我们要守的判据。
  assert.equal(signatureCall[signatureCall.indexOf('--keystore-alias') + 1], 'androiddebugkey')
  assert.equal(signatureCall[signatureCall.indexOf('--keystore-pass') + 1], 'android')
  assert.equal(calls.some((a) => a[0] === '/tools/check-apk-form.mjs'), false,
    'skipForm 时不得再调形态门禁（含 --self-test）')

  calls.length = 0
  verify({})
  assert.ok(calls.some((a) => a[0] === '/tools/check-apk-form.mjs' && a.includes('--require')),
    '默认必须仍跑形态门禁（忘记传参数 = 保持严格）')
})
test('a debuggable form rejection aborts the terminal stage just like a bad signature', (t) => {
  isolateEngineEnv(t)
  // 签名全绿 + 形态判红：这正是 0.14.9 发布产物的真实形态（debug 变体但签名完全正确），
  // 故形态门禁判红必须与签名判红一样中止交付，而不是被前一步的绿掩盖。
  assert.throws(() => verifyApks({
    directories: ['/release/apk'],
    signatureGate: '/tools/check-apk-signatures.mjs',
    formGate: '/tools/check-apk-form.mjs',
    keystore: '/release/debug.keystore',
    log() {},
  }, (command, args) => (args[0] === '/tools/check-apk-form.mjs' ? { status: 1 } : { status: 0 })), /failed \(1\)/)
})

test('verify --skip-self-test is parsed as a boolean and skips the second self-test', (t) => {
  isolateEngineEnv(t)
  const options = parseArgs(['verify', '--dir', '/release/apk', '--skip-self-test'])
  assert.equal(options.skipSelfTest, true)
  const calls = []
  verifyApks({ directories: [options.dir], selfTest: !options.skipSelfTest, log() {} },
    (command, args) => { calls.push(args); return { status: 0 } })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], [
    fileURLToPath(new URL('./check-apk-signatures.mjs', import.meta.url)),
    '--dir', resolve('/release/apk'), '--keystore',
    fileURLToPath(new URL('../keystore/debug.keystore', import.meta.url)),
    // 仓库那份 debug keystore 的公开凭据（与 app/build.gradle.kts 的 repoDebug 同源）。
    '--keystore-alias', 'androiddebugkey', '--keystore-pass', 'android',
  ])
  assert.equal(calls[0].includes('--self-test'), false)
  // --skip-self-test 同时关掉两道门禁的自证，但两道门禁本身都必须真跑。
  assert.deepEqual(calls[1], [
    fileURLToPath(new URL('./check-apk-form.mjs', import.meta.url)),
    '--dir', resolve('/release/apk'), '--require',
  ])
  assert.equal(calls[1].includes('--self-test'), false)
})

test('local, portable, and release entry points all route their terminal stage through the shared engine', () => {
  const local = readFileSync(new URL('./build-apk-013.ps1', import.meta.url), 'utf8')
  const portable = readFileSync(new URL('./build-apk.mjs', import.meta.url), 'utf8')
  const release = readFileSync(new URL('./build-release.ps1', import.meta.url), 'utf8')
  const localArgsBlock = local.match(/\$engineArgs = @\([\s\S]*?\n\s*\)/)?.[0] ?? ''
  const releaseArgsBlock = release.match(/\$engineArgs = @\([\s\S]*?\n\s*\)/)?.[0] ?? ''
  assert.match(local, /build-apk-engine\.mjs[\s\S]*?"assemble"/)
  assert.match(local, /if \(-not \[string\]::IsNullOrEmpty\(\$Suffix\)\) \{ \$engineArgs \+= @\("--suffix", \$Suffix\) \}/)
  assert.doesNotMatch(localArgsBlock, /"--suffix", \$Suffix/)
  /* issue #1078：本地链的预清理**不再**无条件递归删 $Out 下所有 APK —— 那会删掉另一个 ABI
   * 已验签的产物（完整构建后再跑 -OnlyAbi/-Fast，发布目录只剩 1/2 ABI 而 exit 0）。
   * 现在按本次产出 ABI 过滤。此断言从「必须有旧写法」改为「必须没有旧写法，且有新写法」。 */
  assert.doesNotMatch(local, /Get-ChildItem \$Out -Filter '\*\.apk' -File -Recurse \| Remove-Item -Force/)
  assert.match(local, /\$abisThisRun = @\(/)
  assert.match(local, /build-apk-engine\.mjs"\) verify --dir \$Out/)
  assert.match(portable, /import \{ assembleApk, verifyApks \} from '\.\/build-apk-engine\.mjs'/)
  assert.match(portable, /const finalApk = assembleApk\(/)
  assert.match(release, /build-apk-engine\.mjs[\s\S]*?"assemble"/)
  assert.match(release, /if \(-not \[string\]::IsNullOrEmpty\(\$VersionSuffix\)\) \{ \$engineArgs \+= @\("--suffix", \$VersionSuffix\) \}/)
  assert.doesNotMatch(releaseArgsBlock, /"--suffix", \$VersionSuffix/)
  assert.match(release, /Get-ChildItem \$apkDir -Filter '\*\.apk' -File -Recurse \| Remove-Item -Force/)
  assert.match(release, /build-apk-engine\.mjs"\) verify --dir \$apkDir/)
  assert.match(release, /--artifact-name[\s\S]*?dsh-mobile-apk-v[\s\S]*?\$abi\.n/)
  assert.doesNotMatch(release, /Copy-Item\s+\$abi\.f\s+\$assets/)
  assert.match(release, /"--snapshot", \$abi\.f/)
})

test('portable inject-all uses the host Python command just like the snapshot builder', () => {
  const portable = readFileSync(new URL('./build-apk.mjs', import.meta.url), 'utf8')
  assert.match(portable, /const PYTHON = process\.platform === 'win32' \? 'python' : 'python3'/)
  assert.match(portable, /run\(PYTHON,\s*\[\s*join\(ROOT, 'scripts', 'inject-all\.py'/)
  assert.doesNotMatch(portable, /run\('python',\s*\[\s*join\(ROOT, 'scripts', 'inject-all\.py'/)
})

// ─── issue #1031（后半）：keystore 凭据的优先级与「不改代码换钥」两条路 ────────────────
// 门禁本身零默认值；引擎是唯一同时选定 keystore 路径与凭据的地方。这三条钉住优先级，
// 因为「引擎恒传显式 flag」曾把调用方的环境变量压掉 —— 那条路会静默只剩 CLI 一条。

test('引擎凭据优先级：显式参数 > 环境变量 > 仓库 debug keystore 的公开凭据', () => {
  assert.deepEqual(resolveEngineKeystoreCredentials({ env: {} }), { alias: 'androiddebugkey', pass: 'android' })
  assert.deepEqual(
    resolveEngineKeystoreCredentials({ env: { DSH_APK_KEYSTORE_ALIAS: 'releasekey', DSH_APK_KEYSTORE_PASS: 'S3cret-Release' } }),
    { alias: 'releasekey', pass: 'S3cret-Release' })
  assert.deepEqual(
    resolveEngineKeystoreCredentials({ keystoreAlias: 'clikey', keystorePass: 'clipass',
      env: { DSH_APK_KEYSTORE_ALIAS: 'releasekey', DSH_APK_KEYSTORE_PASS: 'S3cret-Release' } }),
    { alias: 'clikey', pass: 'clipass' })
})

test('引擎把解析后的凭据逐字传给检查器（环境变量必须能穿透）', (t) => {
  isolateEngineEnv(t)
  const calls = []
  verifyApks({ directories: ['/release/apk'], signatureGate: '/tools/check-apk-signatures.mjs',
    formGate: '/tools/check-apk-form.mjs', keystore: '/release/debug.keystore', selfTest: false, log() {} },
  (command, args) => { calls.push(args); return { status: 0 } })
  const verify = calls.find((args) => args.includes('--keystore'))
  // 检查器拿到的必须是显式凭据：它自己不再有任何默认值可回落。
  assert.ok(verify.includes('--keystore-alias') && verify.includes('--keystore-pass'))
  assert.equal(verify[verify.indexOf('--keystore-alias') + 1], 'androiddebugkey')
  assert.equal(verify[verify.indexOf('--keystore-pass') + 1], 'android')
})

test('引擎显式凭据覆盖：换发布钥的调用方不必改代码', (t) => {
  isolateEngineEnv(t)
  const calls = []
  verifyApks({ directories: ['/release/apk'], signatureGate: '/tools/check-apk-signatures.mjs',
    formGate: '/tools/check-apk-form.mjs', keystore: '/release/release.keystore',
    keystoreAlias: 'releasekey', keystorePass: 'S3cret-Release', selfTest: false, log() {} },
  (command, args) => { calls.push(args); return { status: 0 } })
  const verify = calls.find((args) => args.includes('--keystore'))
  assert.equal(verify[verify.indexOf('--keystore-alias') + 1], 'releasekey')
  assert.equal(verify[verify.indexOf('--keystore-pass') + 1], 'S3cret-Release')
})

// versionCode 覆盖：同一版本线连出多个测试包时，后出的包必须能覆盖安装前一个，
// 而 Gradle 的默认 versionCode 只跟版本线走。缺省不给必须与改动前逐字节同参数，
// 给了则必须原样进 Gradle 命令行。
test('versionCode 覆盖值原样进 Gradle 参数，缺省时不出现', (t) => {
  const runOnce = (versionCode) => {
    const f = fixture(t)
    let gradleArgs
    const runner = (command, args) => {
      if (args[0]?.endsWith('check-snapshot-fingerprint.mjs')) return { status: 0 }
      if (args[0]?.endsWith('build-hard-manifest.mjs')) {
        const out = args[args.indexOf('--out') + 1]
        writeFileSync(out, JSON.stringify({ schema: 1, complete: true, fingerprint: 'fixture', entries: [{ id: 'factory', name: 'factory-plugin' }] }))
        return { status: 0 }
      }
      if (args[0]?.endsWith('check-apk-signatures.mjs')) return { status: 0 }
      if (args[0]?.endsWith('check-apk-form.mjs')) return { status: 0 }
      gradleArgs = args
      const built = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
      mkdirSync(join(built, '..'), { recursive: true })
      writeFileSync(built, Buffer.from('signed-test-apk'))
      return { status: 0 }
    }
    assembleApk({
      snapshot: f.snapshot,
      apkDir: f.apkDir,
      outputDir: f.outputDir,
      artifactName: 'vc-x86_64.apk',
      suffix: '-dev-pre-1',
      ...(versionCode === undefined ? {} : { versionCode }),
      fingerprintGate: '/tools/check-snapshot-fingerprint.mjs',
      log() {},
    }, runner)
    return gradleArgs
  }

  // 缺省：参数里不能出现 -PversionCode=，与改动前完全一致。
  const withoutCode = runOnce(undefined)
  assert.ok(!withoutCode.some((a) => a.startsWith('-PversionCode=')), '不给 versionCode 时不得凭空注入')
  assert.deepEqual(withoutCode, [':app:assembleRelease', '--no-daemon', '-PversionNameSuffix=-dev-pre-1'])

  // 给了：原样透传。
  const withCode = runOnce('81')
  assert.ok(withCode.includes('-PversionCode=81'), 'versionCode 必须原样进 Gradle 参数')
  assert.deepEqual(withCode, [':app:assembleRelease', '--no-daemon', '-PversionNameSuffix=-dev-pre-1', '-PversionCode=81'])
})

// 这个值会被拼进 Gradle 的 -P 命令行，非法输入必须在拼参数之前挡住，
// 不能落进 Gradle 的解析。反证：每一条都必须在调用 Gradle 之前就抛。
test('非法 versionCode 在调用 Gradle 之前被拒', (t) => {
  const reject = (bad) => {
    const f = fixture(t)
    let gradleCalled = false
    const runner = (command, args) => {
      if (args[0]?.endsWith('check-snapshot-fingerprint.mjs')) return { status: 0 }
      if (args[0]?.endsWith('build-hard-manifest.mjs')) {
        const out = args[args.indexOf('--out') + 1]
        writeFileSync(out, JSON.stringify({ schema: 1, complete: true, fingerprint: 'fixture', entries: [{ id: 'factory', name: 'factory-plugin' }] }))
        return { status: 0 }
      }
      gradleCalled = true
      return { status: 0 }
    }
    assert.throws(() => assembleApk({
      snapshot: f.snapshot,
      apkDir: f.apkDir,
      outputDir: f.outputDir,
      artifactName: 'bad-vc-x86_64.apk',
      versionCode: bad,
      fingerprintGate: '/tools/check-snapshot-fingerprint.mjs',
      log() {},
    }, runner), /versionCode must be a positive decimal integer/)
    assert.equal(gradleCalled, false, `非法值 ${JSON.stringify(bad)} 不得走到 Gradle`)
  }
  for (const bad of ['0', '-1', '81abc', '8 1', '81; rm -rf /', ''] ) {
    if (bad === '') continue // 空串按「未给」处理，走缺省分支，不在此判据范围
    reject(bad)
  }
})

function isolateEngineEnv(t) {
  const keys = [
    'DSH_NATIVE_LINUX_LOADER_DIR',
    'DSH_TARGET_ABI',
    'DSH_APK_KEYSTORE_ALIAS',
    'DSH_APK_KEYSTORE_PASS',
  ]
  const saved = new Map(keys.map((key) => [
    key,
    Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined,
  ]))
  for (const key of keys) delete process.env[key]
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

test('inherited DSH_NATIVE_LINUX_LOADER_DIR and DSH_TARGET_ABI do not leak into default fixture runs', async (t) => {
  const keys = ['DSH_NATIVE_LINUX_LOADER_DIR', 'DSH_TARGET_ABI', 'DSH_APK_KEYSTORE_ALIAS', 'DSH_APK_KEYSTORE_PASS']
  const prev = new Map(keys.map((k) => [k, Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined]))
  try {
    process.env.DSH_NATIVE_LINUX_LOADER_DIR = '/inherited/nonexistent-loader'
    process.env.DSH_TARGET_ABI = 'arm64'
    process.env.DSH_APK_KEYSTORE_ALIAS = 'inherited-alias'
    process.env.DSH_APK_KEYSTORE_PASS = 'inherited-pass'

    await t.test('fixture clears inherited DSH_* engine env vars and restores them after subtest', (st) => {
      const f = fixture(st)
      for (const k of keys) assert.equal(process.env[k], undefined, `${k} must be cleared inside fixture`)
      const seenCommands = []
      let gradleArgs
      assembleApk({
        snapshot: f.snapshot,
        apkDir: f.apkDir,
        outputDir: f.outputDir,
        artifactName: 'isolated-default.apk',
        fingerprintGate: '/tools/check-snapshot-fingerprint.mjs',
        log() {},
      }, (command, args) => {
        seenCommands.push({ command, args })
        if (args[0]?.endsWith('check-snapshot-fingerprint.mjs')) return { status: 0 }
        if (args[0]?.endsWith('build-hard-manifest.mjs')) return { status: 0 }
        if (args[0]?.endsWith('check-apk-signatures.mjs')) {
          assert.equal(args[args.indexOf('--keystore-alias') + 1], 'androiddebugkey')
          assert.equal(args[args.indexOf('--keystore-pass') + 1], 'android')
          return { status: 0 }
        }
        if (args[0]?.endsWith('check-apk-form.mjs')) return { status: 0 }
        gradleArgs = args
        const built = join(f.apkDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
        mkdirSync(join(built, '..'), { recursive: true })
        writeFileSync(built, Buffer.from('isolated-apk'))
        return { status: 0 }
      })
      assert.equal(seenCommands.some((c) => c.args[0]?.endsWith('check-native-linux-loader.mjs')), false)
      assert.equal(gradleArgs.some((a) => a.startsWith('-PnativeLinuxLoaderDir=')), false)
    })

    assert.equal(process.env.DSH_NATIVE_LINUX_LOADER_DIR, '/inherited/nonexistent-loader')
    assert.equal(process.env.DSH_TARGET_ABI, 'arm64')
    assert.equal(process.env.DSH_APK_KEYSTORE_ALIAS, 'inherited-alias')
    assert.equal(process.env.DSH_APK_KEYSTORE_PASS, 'inherited-pass')
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('terminal engine binds the embedded snapshot to the selected ABI before Gradle for both variants', t => {
  const f = fixture(t)
  process.env.DSH_TARGET_ABI = 'x64'
  for (const [abi, buildType, expected] of [
    ['arm64-v8a', 'release', 'arm64'], ['aarch64', 'debug', 'arm64'], [undefined, 'debug', 'x86_64'],
  ]) {
    const calls = []
    assert.throws(() => assembleApk({ ...f, abi, buildType, artifactName: 'fixture.apk', log() {} },
      (command, args) => {
        calls.push(args)
        return { status: 1 }
      }), /build-hard-manifest.*failed/)
    assert.equal(calls.length, 1)
    const args = calls[0]
    assert.deepEqual(args.slice(-2), ['--abi', expected])
    assert.equal(args[args.indexOf('--snapshot') + 1], join(f.apkDir, 'app', 'src', 'main', 'assets', 'snapshot.tar.xz'))
  }
  for (const args of [['--abi'], ['--abi', 'constructor'], ['--abi', 'arm64', '--abi', 'x86_64']]) {
    assert.throws(() => parseArgs(['assemble', ...args]), /one valid --abi/)
  }
})
