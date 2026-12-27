// issue #1131：内嵌资产一致性检查要在脚本里算 sha256。必须走顶层 import ——
// 在 Kotlin DSL 里写全限定名 `java.security.MessageDigest` 会先解析到 Gradle 的 `java` 扩展，
// 报 "Unresolved reference: security"（实测踩到）。
import java.security.MessageDigest
import groovy.json.JsonSlurper

plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
}

// Only the public Code 95 package defaults to compiled support. Runtime
// permission still belongs to the user's disabled-by-default preference.
val requestedPhoneControlCua = providers.gradleProperty("phoneControlCua").orNull

fun managedCode95(suffix: String, name: String?, code: Int?): Boolean =
  code == 95 && when (suffix) {
    "" -> name == "0.15.0-preview-3"
    "-cua-local95" -> name == "0.15.0-preview-cua-local95"
    else -> false
  }

// The release workflow supplies the validated Bionilux manifest as an APK asset.
providers.environmentVariable("DSH_LINUX_PINNED_MANIFEST_DIR").orNull?.let { manifestDir ->
  require(file("$manifestDir/linux-release.json").isFile) { "Missing pinned Bionilux release manifest" }
  android.sourceSets.getByName("main").assets.srcDir(file(manifestDir))
}

// 仅原生库合并任务依赖 Rust；不挂 preBuild，Kotlin/JVM 单测保持独立。
val nativeControlConfigFile = rootProject.file("native/phone-control-core/build-config.json")
val nativeControlConfig = groovy.json.JsonSlurper().parse(nativeControlConfigFile) as Map<*, *>
val nativeControlSupportedAbis = (nativeControlConfig["abis"] as Map<*, *>).keys.map { it.toString() }
val nativeControlRequestedAbis = providers.gradleProperty("nativeControlAbis")
  .getOrElse(nativeControlSupportedAbis.joinToString(","))
  .split(',').map { it.trim() }
require(nativeControlRequestedAbis.isNotEmpty() && nativeControlRequestedAbis.all { it in nativeControlSupportedAbis }) {
  "nativeControlAbis 只接受 ${nativeControlSupportedAbis.joinToString(",")}，实际为 $nativeControlRequestedAbis"
}
require(nativeControlRequestedAbis.distinct().size == nativeControlRequestedAbis.size) {
  "nativeControlAbis 不允许重复 ABI"
}
val nativeControlAbis = nativeControlSupportedAbis.filter { it in nativeControlRequestedAbis }
val nativeControlScript = rootProject.file("scripts/build-phone-control-native.mjs")
fun registerRustJniLibrary(
  taskSuffix: String,
  cratePath: String,
  library: String,
  outputName: String,
  componentArgs: List<String> = emptyList(),
): Provider<Directory> {
  val crateInputs = fileTree(rootProject.file(cratePath)) {
    include("Cargo.toml", "Cargo.lock", "build-config.json", "build.rs", "src/**", "tests/**")
  }
  val output = layout.buildDirectory.dir("generated/$outputName")
  val jni = layout.buildDirectory.dir("generated/$outputName-libs/${nativeControlAbis.joinToString("_")}")
  val arguments = componentArgs + listOf("--abis", nativeControlAbis.joinToString(","), "--out", output.get().asFile.absolutePath)
  val buildLibrary = tasks.register<Exec>("build$taskSuffix") {
    group = "build"
    workingDir(rootProject.projectDir)
    inputs.files(crateInputs, nativeControlConfigFile, nativeControlScript)
      .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
    inputs.property("abis", nativeControlAbis)
    outputs.files(nativeControlAbis.flatMap { abi ->
      listOf("lib$library.so", "$library.json").map { name -> output.map { it.file("$abi/$name") } }
    })
    commandLine(listOf("node", nativeControlScript.absolutePath) + arguments)
  }
  val verifyLibrary = tasks.register<Exec>("verify$taskSuffix") {
    group = "verification"
    dependsOn(buildLibrary)
    workingDir(rootProject.projectDir)
    inputs.files(buildLibrary, crateInputs, nativeControlConfigFile, nativeControlScript)
      .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
    inputs.property("abis", nativeControlAbis)
    outputs.dir(jni)
    outputs.upToDateWhen { false }
    outputs.cacheIf { false }
    commandLine(listOf("node", nativeControlScript.absolutePath, "--verify") +
      arguments + listOf("--jni-out", jni.get().asFile.absolutePath))
  }
  tasks.configureEach {
    if (name.startsWith("merge") && (name.endsWith("JniLibFolders") || name.endsWith("NativeLibs"))) {
      dependsOn(verifyLibrary)
    }
  }
  return jni
}

val nativeControlJni = registerRustJniLibrary(
  "PhoneControlNative", "native/phone-control-core", nativeControlConfig["library"].toString(), "phone-control-jni",
)
val linuxXzJni = registerRustJniLibrary(
  "LinuxXzNative", "native/linux-asset-codec", "dsh_linux_xz", "linux-xz-jni", listOf("--component", "linux-xz"),
)

val linuxRootfsVerifier = registerRustJniLibrary(
  "LinuxRootfsVerifier", "native/linux-rootfs-verifier", "dsh_rootfs_verify", "linux-rootfs-jni", listOf("--component", "linux-rootfs"),
)

android {
  namespace = "com.dsharnessmobile.shell"
  compileSdk = 36

  sourceSets.getByName("main").jniLibs.srcDirs(nativeControlJni, linuxXzJni, linuxRootfsVerifier)

  defaultConfig {
    applicationId = "com.dsharnessmobile.shell"
    // Koffi 3.2.1 requires getentropy@LIBC_P on both supported ABIs.
    minSdk = 28
    // Android 15+ blocks app-data ELF execution for targetSdk 35+. Keep 34 so
    // the engine, bash and child commands can run without linker64 wrappers.
    targetSdk = 34
    // 公开版本完整写在这里，正式构建无需再传预览序号。
    val snapshotSuffix = providers.gradleProperty("versionNameSuffix").getOrElse("")
    versionCode = providers.gradleProperty("versionCode").getOrElse("95").toInt()
    versionName = "0.15.0-preview-3" + snapshotSuffix
    val fixedName = verificationVersion(snapshotSuffix, requireNotNull(versionCode))
    if (fixedName != null) versionName = fixedName
    else if (snapshotSuffix.isNotEmpty() && !providers.gradleProperty("versionCode").isPresent)
      versionCode = requireNotNull(versionCode) + 1
    val publicCua = snapshotSuffix.isEmpty() && managedCode95(snapshotSuffix, versionName, versionCode)
    val phoneControlCua = (requestedPhoneControlCua?.let { it == "true" } ?: publicCua).toString()
    buildConfigField("boolean", "PHONE_CONTROL_CUA", phoneControlCua)
    manifestPlaceholders["phoneControlCua"] = phoneControlCua
    buildConfigField("String", "TERMUX_VERSION", "\"0.118.3\"")
    // 0.14.0-preview：虚拟屏 P0 建屏矩阵走仪器测试入口（app UID 下运行 = P0-6 要测的调用者身份），
    // 不新增任何产品面（Activity/Bridge/Manifest 均不动）。见 .deploy-tmp/iter-0140/vdisplay-p0.md §8.8。
    testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
  }

  buildFeatures {
    buildConfig = true
    // 0.14.0-preview：ShizukuUserService.aidl 生成 Stub（虚拟屏线 S5 的 bindUserService 需要）。
    // 惰性：当前无 Kotlin 引用该 aidl 时也不会产生额外产物。
    aidl = true
  }

  androidResources {
    // snapshot.tar.xz is already xz-compressed; double-compressing it breaks openFd.
    noCompress += "xz"
  }

  signingConfigs {
    // Fixed debug signing from the repo keystore: CI and local builds must produce
    // byte-compatible signatures, otherwise users cannot install over previous
    // releases (INSTALL_FAILED_UPDATE_INCOMPATIBLE). AGP's default debug keystore
    // lookup (~/.android/debug.keystore) is unreliable on CI runners, so pin it.
    create("repoDebug") {
      storeFile = rootProject.file("keystore/debug.keystore")
      storePassword = "android"
      keyAlias = "androiddebugkey"
      keyPassword = "android"
      // Keep the project signing policy explicit; the final-artifact gate verifies these schemes in every APK.
      enableV1Signing = true
      enableV2Signing = true
      enableV3Signing = true
    }
  }

  buildTypes {
    release {
      // Strip unused library code. Keep shell, bridge, Binder and JNI names stable.
      isMinifyEnabled = true
      proguardFiles(getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro")
      signingConfig = signingConfigs.getByName("repoDebug")
    }
    debug {
      signingConfig = signingConfigs.getByName("repoDebug")
    }
  }

  lint {
    // Offline environments lack the lint-gradle dependency cache (CN networks); lint is not on the release-critical path.
    checkReleaseBuilds = false
    abortOnError = false
  }

  testOptions {
    // Snapshot extraction/tests touch android.util.Log; default stubs keep the JVM
    // unit tests runnable without Robolectric.
    unitTests.isReturnDefaultValues = true
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  kotlinOptions {
    jvmTarget = "17"
  }
}

// The generated snapshot and hard manifest must correspond to the active runtime pin.
tasks.whenTaskAdded {
  if (name == "mergeDebugAssets" || name == "mergeReleaseAssets") {
    // A previously self-consistent set of ignored assets is still stale after a rebase.
    val harnessPin = rootProject.file("scripts/source-build/harness-040rc1.json")
    val harnessContract = rootProject.file("scripts/contract.json")
    inputs.files(harnessPin, harnessContract)
    doFirst {
      val snap = file("src/main/assets/snapshot.tar.xz")
      if (!snap.exists()) {
        throw GradleException(
          "缺少运行时快照 assets/snapshot.tar.xz —— " +
            "请从当前提交生成目标 ABI 的快照和硬清单，见 release/README.md。",
        )
      }
      // issue #1131：只判「存在」不够 —— 三份内嵌资产必须**同代**。
      // 它们都被 .gitignore（git status 看不见、没有 review 会审到），走完整构建链会被自愈，
      // 直接用 gradle 则不会：会**成功出包**，装到设备上才发现「界面正常、引擎拒启」
      // （运行期 EngineManager 以 hard-bundle-selection-unverified 拒绝启动）。
      // 失败形态与操作者直觉相反，所以在这里当场判死，不把坏包交给装机环节。
      val actualHex = MessageDigest.getInstance("SHA-256").let { md ->
        snap.inputStream().use { input ->
          val buf = ByteArray(1 shl 16)
          while (true) {
            val n = input.read(buf)
            if (n < 0) break
            md.update(buf, 0, n)
          }
        }
        md.digest().joinToString("") { b: Byte -> String.format("%02x", b) }
      }
      val howToFix =
        "修复：先跑 scripts/build-apk-013.ps1 重建（拷贝 tar 后会一并重写 snapshot.sha256 与 " +
          "plugin-hard-manifest.json），或删掉 app/src/main/assets/ 下这三份陈旧产物后重跑构建链。"
      val shaFile = file("src/main/assets/snapshot.sha256")
      if (!shaFile.isFile) throw GradleException("缺少快照摘要。\n" + howToFix)
      run {
        val declaredHex = shaFile.readText().trim().lowercase()
        if (declaredHex != actualHex) {
          throw GradleException(
            "内嵌快照资产不同代：assets/snapshot.sha256 声明 " + declaredHex +
              "，但 snapshot.tar.xz 实际是 " + actualHex + "。\n" +
              "这三份（snapshot.tar.xz / snapshot.sha256 / plugin-hard-manifest.json）都被 .gitignore，" +
              "直接跑 gradle 会打出一个「界面正常、引擎拒启」的包。\n" + howToFix,
          )
        }
      }
      val hardFile = file("src/main/assets/plugin-hard-manifest.json")
      if (!hardFile.isFile) throw GradleException("缺少快照硬清单。\n" + howToFix)
      run {
        val manifest = JsonSlurper().parse(hardFile) as Map<*, *>
        val identity = manifest["harness"] as? Map<*, *>
        val pin = JsonSlurper().parse(harnessPin) as Map<*, *>
        val contract = JsonSlurper().parse(harnessContract) as Map<*, *>
        val upstream = contract["upstream"] as Map<*, *>
        val fields = listOf("version", "commit", "lockSha256", "packagesSha256")
        if (identity == null || fields.any { pin[it] !is String || identity[it] != pin[it] } ||
          contract["baseline"] != pin["version"] || upstream["commit"] != pin["commit"]) {
          throw GradleException("快照的 Harness 版本、提交或依赖锁与当前源码不一致。\n" + howToFix)
        }
        val fingerprint = (manifest["fingerprint"] as? String)?.lowercase()
        if (fingerprint != actualHex) {
          throw GradleException(
            "内嵌 Hard 插件清单与快照不同代：plugin-hard-manifest.json 的 fingerprint=" + fingerprint +
              "，但 snapshot.tar.xz 实际是 " + actualHex + "。\n" +
              "这是「陈旧残留」的典型形态：清单是上一次构建的，tar 是新的。\n" + howToFix,
          )
        }
      }
    }
  }
}

dependencies {
  // Shizuku 特权通道（0.14.0-preview 虚拟屏线 P0-0）：Maven Central 13.1.5（2023-09-21；上游
  // App 仍更新但库停更，只按 13.1.5 API 面写代码）。许可 MIT（aar POM <licenses> 实测），
  // minSdk 28 >= aar 的 24/23，无需 desugaring；settings.gradle.kts 已有 mavenCentral()。
  implementation("dev.rikka.shizuku:api:13.1.5")
  implementation("dev.rikka.shizuku:provider:13.1.5")
  implementation("androidx.activity:activity-ktx:1.10.1")
  // 隔离浏览器身份面（0.14.0 正式轮）：document-start 脚本注入（platform/触摸/屏幕，无竞态）
  // 与 UA-CH（WebView >= 116 能力门）。无该库时只能用 onPageStarted 注入（有竞态）。
  implementation("androidx.webkit:webkit:1.12.1")
  // androidx.core: FileProvider (external-reader open, issue #52); ViewCompat/
  // WindowInsetsCompat were previously satisfied transitively via activity-ktx.
  implementation("androidx.core:core-ktx:1.15.0")
  // 悬浮球 v2 动效（PRD-overlay-v2 §3.5）：Material 3 Expressive spring 物理（Android 16 原生适配）
  implementation("androidx.dynamicanimation:dynamicanimation:1.1.0")
  implementation("org.apache.commons:commons-compress:1.28.0")
  implementation("org.tukaani:xz:1.10")
  testImplementation("junit:junit:4.13.2")
  // 仪器测试（虚拟屏建屏矩阵）：只用于 P0 探针，不进产品面。
  androidTestImplementation("androidx.test.ext:junit:1.2.1")
  androidTestImplementation("androidx.test:runner:1.6.2")
  // 本地单测用真实 org.json（android.jar 桩在 JVM 里抛 Stub!）——快照 profiles 合并（#167）测试需要
  testImplementation("org.json:json:20240303")
}

// 这些单测在运行期**直接读仓内文件**（Kotlin 源、res、scripts 脚本、plugins 源码），而 Gradle 默认
// 只把编译产物算作 Test 任务的输入 —— 被读的源文件不算。于是改了被读文件，Test 任务的 cache key
// 不变，:app:testDebugUnitTest 会 FROM-CACHE 拿旧结果。
//
// 实锤：#1244 把 scripts/profile-web.cordis.patch.yml 的顶层条目从 21 加到 22，
// FactoryProfilePatchTest 的断言（22 块）因此失效；但 CI 日志是
//   > Task :app:testDebugUnitTest FROM-CACHE
//   BUILD SUCCESSFUL in 19s
// 任务根本没重跑 → 假绿。红的那条被缓存掩盖，直到本地全链才暴露。
// 因此把「测试运行期真正读取的仓内目录」显式声明为输入（目录级，覆盖同类文件）。
val repoRootDir: File = rootProject.projectDir
tasks.withType<Test>().configureEach {
    inputs.dir(File(repoRootDir, "scripts"))
        .withPropertyName("repoScripts")
        .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
    inputs.files(fileTree(File(repoRootDir, "plugins")) {
        // npm 生成的依赖不属于测试读取的仓内输入。Windows 无法快照 WSL 创建的 .bin 链接。
        exclude("**/node_modules/**")
    })
        .withPropertyName("repoPlugins")
        .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
    inputs.dir(File(repoRootDir, "dsh-host-web-compat"))
        .withPropertyName("repoHostWebCompat")
        .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
    inputs.dir(File(repoRootDir, ".github/workflows"))
        .withPropertyName("repoWorkflows")
        .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
    inputs.dir(File(projectDir, "src/main"))
        .withPropertyName("appMainSources")
        .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
    inputs.file(File(projectDir, "build.gradle.kts"))
        .withPropertyName("appBuildScript")
        .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
}

// The optional console relay is an executable PIE stored under lib/<abi>.
// Only debug builds receive it; installed nativeLibraryDir must expose a real file.
providers.gradleProperty("nativeConsoleRelayDir").orNull?.let { relayDir ->
  android {
    sourceSets.getByName("debug").jniLibs.srcDir(file(relayDir))
    packaging.jniLibs.useLegacyPackaging = true
  }
}

// Pair the debug-only APK library with the opt-in snapshot loader.
providers.gradleProperty("nativeSessionFlockDir").orNull?.let { flockDir ->
  android {
    sourceSets.getByName("debug").jniLibs.srcDir(file(flockDir))
    packaging.jniLibs.useLegacyPackaging = true
  }
}

// The Android guest compatibility build supplies executable native files for local debugging.
providers.gradleProperty("nativeLinuxCompatibilityDir").orNull?.let { compatibilityDir ->
  android {
    sourceSets.getByName("debug").jniLibs.srcDir(file(compatibilityDir))
    packaging.jniLibs.useLegacyPackaging = true
    packaging.jniLibs.keepDebugSymbols.addAll(listOf("**/libbionilux-loader.so", "**/libbionilux-ldconfig.so"))
  }
}

// The Linux runtime needs an executable glibc loader, and an app process on
// targetSdk >= 29 may only execve apk_data_file. The loader therefore ships as
// lib/<abi>/libbionilux-loader.so and is installed into nativeLibraryDir, which
// is the only directory SELinux lets us execute. Every build type receives it:
// without it the Linux environment cannot start on those devices at all.
providers.gradleProperty("nativeLinuxLoaderDir").orNull?.let { loaderDir ->
  android {
    sourceSets.getByName("main").jniLibs.srcDir(file(loaderDir))
    packaging.jniLibs.useLegacyPackaging = true
    // Keep the release asset byte-for-byte so its published digest covers the APK entry.
    packaging.jniLibs.keepDebugSymbols.add("**/libbionilux-loader.so")
  }
}

// Isolated validation packages keep their original names when the public preview advances.
fun verificationVersion(suffix: String, code: Int): String? {
  require(suffix !in listOf("-2", "-3") && code != 90) { "Retired or repeated preview identity" }
  val profiles = JsonSlurper().parse(rootProject.file("scripts/source-build/shell-test-profiles.json")) as Map<*, *>
  val profile = profiles[suffix] as? Map<*, *> ?: return null
  require(profile["versionCode"] == code) { "Wrong versionCode for $suffix" }
  return profile["versionName"] as String
}

// Inspect the same staged bytes even for a direct Gradle invocation. This runs
// only when packaging assets, so JVM tests do not need a snapshot or loader.
val runtimeChecksDir = rootProject.file("scripts/source-build")
val compatibilityLoader = providers.gradleProperty("nativeLinuxCompatibilityDir").isPresent
val shellSuffix = providers.gradleProperty("versionNameSuffix").getOrElse("")
val configuredLoader = providers.gradleProperty("nativeLinuxLoaderDir").orNull?.let { file(it) }
val configuredManifest = providers.environmentVariable("DSH_LINUX_PINNED_MANIFEST_DIR").orNull?.let { file(it) }
val snapshotAbi = when (nativeControlAbis.singleOrNull()) {
  "arm64-v8a" -> "arm64"
  "x86_64" -> "x86_64"
  else -> null
}

// The local DEV-FAST entry calls Gradle directly. Resolve its ordinary runtime
// lazily, without downloading anything for sync, help, tests or other channels.
val devFastStage = if (shellSuffix == "-DEV-FAST" && !compatibilityLoader && configuredLoader == null) {
  layout.buildDirectory.dir("generated/dev-fast-bionilux/$snapshotAbi").get().asFile
} else null
val stagedLoader = configuredLoader ?: devFastStage?.resolve("jni")
val stagedManifest = configuredManifest ?: devFastStage?.resolve("assets")
if (devFastStage != null) {
  val stage = requireNotNull(devFastStage)
  val prepareDevFast = tasks.register("prepareDevFastBionilux") {
    inputs.files(runtimeChecksDir.resolve("harness-040rc1.json"), runtimeChecksDir.resolve("prepare-bionilux.mjs"),
      rootProject.file("scripts/check-native-linux-loader.mjs"))
    providers.environmentVariable("DSH_NATIVE_LINUX_LOADER_DIR").orNull?.let { inputs.dir(it) }
    outputs.dir(stage)
    doLast {
      val abi = requireNotNull(snapshotAbi) { "Select one DEV-FAST ABI" }
      val response = providers.exec {
        workingDir(rootProject.projectDir)
        commandLine("node", runtimeChecksDir.resolve("prepare-bionilux.mjs"), "--abi", abi)
      }.standardOutput.asText.get()
      val result = JsonSlurper().parseText(response) as Map<*, *>
      val loader = nativeControlAbis.single() + "/libbionilux-loader.so"
      File(result["stageDir"] as String, loader).copyTo(stage.resolve("jni/$loader"), overwrite = true)
      if (configuredManifest == null) {
        File(result["manifestDir"] as String, "linux-release.json")
          .copyTo(stage.resolve("assets/linux-release.json"), overwrite = true)
      }
    }
  }
  android {
    sourceSets.getByName("debug").jniLibs.srcDir(stage.resolve("jni"))
    if (configuredManifest == null) sourceSets.getByName("debug").assets.srcDir(stage.resolve("assets"))
    packaging.jniLibs.useLegacyPackaging = true
    packaging.jniLibs.keepDebugSymbols.add("**/libbionilux-loader.so")
  }
  tasks.matching { it.name == "preDebugBuild" }.configureEach { dependsOn(prepareDevFast) }
}

val requiresManagedCua = managedCode95(shellSuffix, android.defaultConfig.versionName, android.defaultConfig.versionCode)
if (requiresManagedCua) {
  // Read both final variant values, including any build-type overrides. Delay
  // rejection until packaging so IDE sync, help and JVM tests stay asset-free.
  androidComponents.onVariants { variant ->
    val mergeTask = "merge" + variant.name.replaceFirstChar { it.uppercase() } + "Assets"
    val compiledCua = variant.buildConfigFields.map { fields ->
      val field = fields["PHONE_CONTROL_CUA"]
      field?.type == "boolean" && field.value.toString() == "true"
    }
    val manifestCua = variant.manifestPlaceholders.map { it["phoneControlCua"] == "true" }
    tasks.matching { it.name == mergeTask }.configureEach {
      inputs.property("managedCuaRequested", requestedPhoneControlCua ?: "")
      inputs.property("managedCuaCompiled", compiledCua)
      inputs.property("managedCuaManifest", manifestCua)
      inputs.property("managedCuaVersion", requireNotNull(android.defaultConfig.versionName))
      inputs.files(runtimeChecksDir.resolve("managed_snapshot.py"), runtimeChecksDir.resolve("verify-rc1-apk.py"),
        rootProject.file("scripts/profile-web.cordis.patch.yml"),
        rootProject.file("plugins/dsh-android-phone-control/package.json"))
      doFirst {
        require(requestedPhoneControlCua == "true" || (shellSuffix.isEmpty() && requestedPhoneControlCua == null)) {
          "Code 95 requires managed CUA. Set -PphoneControlCua=true (required for -cua-local95)."
        }
        require(compiledCua.get() && manifestCua.get()) {
          "Code 95 requires PHONE_CONTROL_CUA=true in both BuildConfig and the Android manifest"
        }
      }
    }
  }
}

tasks.matching { it.name == "mergeReleaseAssets" || it.name == "mergeDebugAssets" }.configureEach {
  inputs.files(listOf("check-snapshot-pin.py", "harness_pin.py", "apk_native.py", "android-node-candidate.json",
    "shell-identity.mjs", "shell-test-profiles.json").map { runtimeChecksDir.resolve(it) })
  inputs.files(listOfNotNull(stagedLoader, stagedManifest))
  inputs.property("snapshotAbis", nativeControlAbis)
  inputs.property("compatibilityLoader", compatibilityLoader)
  inputs.property("shellSuffix", shellSuffix)
  inputs.property("shellCode", requireNotNull(android.defaultConfig.versionCode))
  doFirst {
    val abi = requireNotNull(snapshotAbi) { "Select one snapshot ABI with -PnativeControlAbis" }
    require(devFastStage == null || name == "mergeDebugAssets") { "DEV-FAST stage is debug-only" }
    val checker = runtimeChecksDir.resolve("check-snapshot-pin.py")
    val python = if (File.separatorChar == '\\') "python" else "python3"
    val command = mutableListOf(python, checker.absolutePath, "--abi", abi, "--snapshot",
      file("src/main/assets/snapshot.tar.xz").absolutePath)
    if (requiresManagedCua) command.add("--managed-cua")
    if (compatibilityLoader) {
      require(name == "mergeDebugAssets" && shellSuffix == "-DEV-FAST" && abi == "x86_64" && stagedLoader == null) {
        "Experimental Linux compatibility assets are restricted to the x86_64 dev debug build"
      }
    } else {
      command.addAll(listOf("--loader-dir", requireNotNull(stagedLoader) { "Missing pinned loader stage" }.absolutePath,
        "--manifest-dir", requireNotNull(stagedManifest) { "Missing pinned manifest stage" }.absolutePath))
    }
    val identity = listOf("node", runtimeChecksDir.resolve("shell-identity.mjs").absolutePath,
      "--suffix=$shellSuffix", "--code=" + android.defaultConfig.versionCode)
    for (args in listOf(identity, command)) {
      check(ProcessBuilder(args).directory(rootProject.projectDir).inheritIO().start().waitFor() == 0) {
        "APK input verification failed: " + args[1]
      }
    }
  }
}
