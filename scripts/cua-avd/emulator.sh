#!/usr/bin/env bash
set -euo pipefail
test "$GITHUB_ACTIONS" = true && test "$RUNNER_ENVIRONMENT" = github-hosted || exit 1
test -c /dev/kvm || { echo "KVM is required"; exit 1; }
sudo chgrp "$(id -gn)" /dev/kvm
sudo chmod g+rw /dev/kvm
test "$(command -v adb)" = "$ANDROID_HOME/platform-tools/adb" || { echo "Missing SDK platform-tools/adb"; exit 1; }
adb version
emulator -accel-check
test "$IMAGE" = modern
api=35
dest=.deploy-tmp/avd
src=scripts/cua-avd
platform="$ANDROID_HOME/platforms/android-35/android.jar"
node scripts/check-apk-signatures.mjs --apk "$dest/candidate.apk" --keystore keystore/debug.keystore \
  --keystore-alias androiddebugkey --keystore-pass android

# No Gradle rebuild of the product. The same-signed test companion is never uploaded.
mkdir "$dest/classes"
javac -source 8 -target 8 -classpath "$platform" -d "$dest/classes" "$src/Smoke.java"
d8 --lib "$platform" --min-api 28 --output "$dest" "$dest"/classes/org/dsh/avdsmoke/*.class
aapt2 link -I "$platform" --manifest "$src/AndroidManifest.xml" -o "$dest/test.apk"
(cd "$dest" && zip -q test.apk classes.dex)
zipalign -f 4 "$dest/test.apk" "$dest/instrument.apk"
apksigner sign --ks keystore/debug.keystore --ks-key-alias androiddebugkey --ks-pass pass:android "$dest/instrument.apk"

image="system-images;android-$api;default;x86_64"
sdkmanager "$image"
curl --fail --location --proto '=https' --retry 3 --output "$dest/shizuku.apk"   https://github.com/RikkaApps/Shizuku/releases/download/v13.5.4/shizuku-v13.5.4.r1049.0e53409-release.apk
echo "a05832ce3716afb1fcccf46f348006d2a296ca777e1ff3d223797dc74d06b31f  $dest/shizuku.apk" | sha256sum --check -
apksigner verify "$dest/shizuku.apk"
export ANDROID_AVD_HOME="$RUNNER_TEMP/cua-avd"
mkdir "$ANDROID_AVD_HOME"
echo no | avdmanager create avd -n smoke -k "$image" -d pixel_5
adb start-server
emulator -avd smoke -port 5554 -accel on -no-window -no-audio -no-boot-anim \
  -wipe-data -no-snapshot -gpu swiftshader_indirect -memory 3072 -partition-size 6144 \
  >"$dest/emulator.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
export ANDROID_SERIAL=emulator-5554
timeout 210s bash -c 'until [[ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d "\r")" == 1 ]]; do sleep 3; done'
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell svc data disable
adb shell svc wifi disable
adb logcat -c
timeout 30m node "$src/run.mjs"
