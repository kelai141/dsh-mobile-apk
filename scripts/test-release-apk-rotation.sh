#!/usr/bin/env bash
# Offline smoke test: real Build Tools, synthetic APKs, ephemeral replacement key.
set -euo pipefail
tools_dir=$(realpath "${1:?Android build-tools 36.0.0 directory required}")
android_jar=$(realpath "${2:?Android SDK platform android.jar required}")
sign_script="$(realpath "$(dirname -- "${BASH_SOURCE[0]}")")/sign-release-apks.sh"
umask 077
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
cd "$temp"
export APK_RELEASE_STORE_PASSWORD=fixture-only APK_RELEASE_KEY_PASSWORD=fixture-only
export APK_RELEASE_KEY_ALIAS=signing-fixture
keytool -genkeypair -keystore fixture.p12 -storetype PKCS12 \
  -storepass:env APK_RELEASE_STORE_PASSWORD -alias "$APK_RELEASE_KEY_ALIAS" \
  -keyalg RSA -keysize 2048 -validity 30 -dname 'CN=Temporary rotation test' >/dev/null
APK_RELEASE_KEYSTORE_BASE64=$(base64 -w0 fixture.p12)
APK_RELEASE_CERT_SHA256=$(keytool -exportcert -keystore fixture.p12 \
  -storepass:env APK_RELEASE_STORE_PASSWORD -alias "$APK_RELEASE_KEY_ALIAS" | sha256sum | cut -d' ' -f1)
export APK_RELEASE_KEYSTORE_BASE64 APK_RELEASE_CERT_SHA256
build() {
  local sdk=$1 code=$2
  cat > AndroidManifest.xml <<MANIFEST
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
          package="org.example.dshtest" android:versionCode="$code">
  <uses-sdk android:minSdkVersion="$sdk" android:targetSdkVersion="34"/>
  <application android:hasCode="false"/>
</manifest>
MANIFEST
  "$tools_dir/aapt2" link -I "$android_jar" --manifest AndroidManifest.xml -o "sdk$sdk.apk"
}
build 28 90
build 27 90
legacy_keystore="$(dirname -- "$sign_script")/../keystore/debug.keystore"
# The real build inputs are already signed with the build key.
"$tools_dir/apksigner" sign --ks "$legacy_keystore" --ks-key-alias androiddebugkey \
  --ks-pass pass:android --key-pass pass:android --out legacy.apk sdk28.apk
mkdir valid missing bad-fingerprint bad-sdk ordinary
for abi in arm64 x86_64; do
  n="dsh-mobile-apk-v0.15.0-preview-2-$abi.apk"
  for target in valid missing bad-fingerprint bad-sdk; do
    cp legacy.apk "$target/$n"
  done
  cp sdk27.apk "ordinary/dsh-mobile-apk-vtest-ordinary-$abi.apk"
done
# Bad second ABI must not replace the first with partially verified output.
cp sdk27.apk bad-sdk/dsh-mobile-apk-v0.15.0-preview-2-x86_64.apk
(cd bad-sdk && sha256sum ./*.apk > before.sha)
expect_failure() {
  local expected=$1
  shift
  if "$@" > error.log 2>&1; then
    echo 'Unexpected signing success' >&2
    exit 1
  fi
  grep -Fq "$expected" error.log || { cat error.log >&2; exit 1; }
}
sign=(bash "$sign_script")
args=(0.15.0-preview-2 "$tools_dir/apksigner")
expect_failure 'APK release-signing keystore is missing' env -u APK_RELEASE_KEYSTORE_BASE64 "${sign[@]}" missing "${args[@]}"
expect_failure 'Embedded lineage does not link' env APK_RELEASE_CERT_SHA256="$(printf '%064d' 0)" "${sign[@]}" bad-fingerprint "${args[@]}"
expect_failure 'Expected manifest minSdk 28' "${sign[@]}" bad-sdk "${args[@]}"
(cd bad-sdk && sha256sum --check --strict before.sha)
"${sign[@]}" valid "${args[@]}"
"${sign[@]}" ordinary test-ordinary "$tools_dir/apksigner"
echo 'PASS: rotated both ABIs, checked API 28/32/33, rejected missing key/wrong fingerprint/minSdk downgrade and verified unchanged ordinary path'
