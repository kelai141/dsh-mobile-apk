#!/usr/bin/env bash
set -euo pipefail
test "$GITHUB_ACTIONS" = true && test "$RUNNER_ENVIRONMENT" = github-hosted || exit 1
test -c /dev/kvm || { echo "KVM is required"; exit 1; }
sudo chgrp "$(id -gn)" /dev/kvm
sudo chmod g+rw /dev/kvm
test "$(command -v adb)" = "$ANDROID_HOME/platform-tools/adb" || { echo "Missing SDK platform-tools/adb"; exit 1; }
adb version
emulator -accel-check
case "$IMAGE" in
  modern) api=35 ;;
  webview83) api=30 ;;
  *) exit 1 ;;
esac
dest=.deploy-tmp/avd
src=scripts/candidate-avd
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
if [ "$api" = 30 ]; then
  # The official AOSP r11 archive still says Pkg.Revision=10 inside.
  # Pin the actual archive, not that stale property. run.mjs separately
  # checks the active, installed and loaded WebView 83.0.4103.120.
  legacy="$ANDROID_HOME/system-images/android-30/default"
  archive="$RUNNER_TEMP/x86_64-30_r11.zip"
  test ! -e "$legacy/x86_64" || { echo "Expected a clean API 30 system image directory"; exit 1; }
  curl --fail --location --proto '=https' --retry 3 --output "$archive" \
    https://dl.google.com/android/repository/sys-img/android/x86_64-30_r11.zip
  sha=8d591034a4244a920d7a3ec274bb1734dd6474a3d8c11d0fce902010db3a13aa
  echo "$sha  $archive" | sha256sum --check -
  mkdir -p "$legacy"
  unzip -q "$archive" -d "$legacy"
  echo "$sha  x86_64-30_r11.zip" > "$dest/evidence/image.sha256"
else
  sdkmanager "$image"
fi
export ANDROID_AVD_HOME="$RUNNER_TEMP/rc1-avd"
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
timeout 10m node "$src/run.mjs"
