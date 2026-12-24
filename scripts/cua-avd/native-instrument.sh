#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$RUNNER_ENVIRONMENT" == github-hosted ]]
[[ -c /dev/kvm ]]
sudo chgrp "$(id -gn)" /dev/kvm
sudo chmod g+rw /dev/kvm
emulator -accel-check
dest=.deploy-tmp/avd
test "$(cat "$dest/native-input/source.txt")" = "${DSH_NATIVE_TEST_SOURCE:-$GITHUB_SHA}"
[[ "$(find "$dest/native-input" -maxdepth 1 -type f -printf '%f\n' | sort | tr '\n' ' ')" == 'SHA256SUMS source.txt test.apk ' ]]
(cd "$dest/native-input" && sha256sum --check --strict SHA256SUMS)
node scripts/check-apk-signatures.mjs --apk "$dest/candidate.apk" --keystore keystore/debug.keystore --keystore-alias androiddebugkey --keystore-pass android
node scripts/check-apk-signatures.mjs --apk "$dest/native-input/test.apk" --keystore keystore/debug.keystore --keystore-alias androiddebugkey --keystore-pass android
python3 scripts/cua-avd/check-native-test-manifest.py "$dest/native-input/test.apk"
image='system-images;android-35;default;x86_64'
sdkmanager "$image"
export ANDROID_AVD_HOME="$RUNNER_TEMP/cua-native-avd"
mkdir "$ANDROID_AVD_HOME"
echo no | avdmanager create avd -n native-smoke -k "$image" -d pixel_5
adb start-server
emulator -avd native-smoke -port 5554 -accel on -no-window -no-audio -no-boot-anim \
  -wipe-data -no-snapshot -gpu swiftshader_indirect -memory 3072 -partition-size 6144 \
  >"$dest/native-emulator.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
export ANDROID_SERIAL=emulator-5554
timeout 210s bash -c 'until [[ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d "\r")" == 1 ]]; do sleep 3; done'
[[ "$(adb shell id -u | tr -d '\r')" == 2000 ]]
[[ "$(adb shell getprop ro.build.version.sdk | tr -d '\r')" == 35 ]]
[[ "$(adb shell getprop ro.product.cpu.abi | tr -d '\r')" == x86_64 ]]
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell svc data disable
adb shell svc wifi disable
adb logcat -c
pkg=com.dsharnessmobile.shell
adb install "$dest/candidate.apk"
adb install -t "$dest/native-input/test.apk"
adb shell pm list instrumentation | grep -F 'com.dsharnessmobile.shell.test/androidx.test.runner.AndroidJUnitRunner'
# Dedicated isolated test emulator: actual Android settings and real A11y
# service binding, not grant fabrication or root.
adb shell settings put secure enabled_accessibility_services "$pkg/$pkg.DeviceControlService"
adb shell settings put secure accessibility_enabled 1
test "$(adb shell settings get secure enabled_accessibility_services | tr -d '\r')" = "$pkg/$pkg.DeviceControlService"
class="$pkg.nativecontrol.NativeVirtualDisplayDeviceTest"
set +e
timeout 300s adb shell am instrument -w -r \
  -e managedCuaTest yes -e managedCuaChannel a11y \
  -e class "$class#oldManagedFlagsCannotHostPresentationOnApi35,$class#managedColdStartUsesRealOwnDisplayAllocationAndRejectsStaleLease" \
  "$pkg.test/androidx.test.runner.AndroidJUnitRunner" 2>&1 | tr -d '\r' | tee "$dest/evidence/native-instrument.txt"
rc=${PIPESTATUS[0]}
set -e
adb logcat -d -v brief 'dsh-cua-starter:I' '*:S' >"$dest/evidence/native-starter.log" || true
[[ "$rc" == 0 ]]
grep -F 'test=oldManagedFlagsCannotHostPresentationOnApi35' "$dest/evidence/native-instrument.txt"
grep -F 'test=managedColdStartUsesRealOwnDisplayAllocationAndRejectsStaleLease' "$dest/evidence/native-instrument.txt"
[[ "$(grep -c 'INSTRUMENTATION_STATUS_CODE: 0$' "$dest/evidence/native-instrument.txt")" == 2 ]]
! grep -Eq 'INSTRUMENTATION_STATUS_CODE: -[1234]' "$dest/evidence/native-instrument.txt"
grep -F 'OK (2 tests)' "$dest/evidence/native-instrument.txt"
grep -F 'INSTRUMENTATION_CODE: -1' "$dest/evidence/native-instrument.txt"
