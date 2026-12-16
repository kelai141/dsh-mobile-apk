#!/usr/bin/env bash
set -euo pipefail

dir=${1:?APK directory required}
version=${2:?release version required}
apksigner=${3:?apksigner path required}
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
legacy=$(awk '/^[0-9a-f]{64}$/ { print }' "$script_dir/fixtures/apk-expected-cert.sha256")
[[ $legacy =~ ^[0-9a-f]{64}$ ]] || { echo 'Legacy certificate fixture is invalid' >&2; exit 1; }
: "${APK_RELEASE_KEYSTORE_BASE64:?APK release-signing keystore is missing}"
: "${APK_RELEASE_STORE_PASSWORD:?APK release-signing store password is missing}"
: "${APK_RELEASE_KEY_ALIAS:?APK release-signing key alias is missing}"
: "${APK_RELEASE_KEY_PASSWORD:?APK release-signing key password is missing}"
: "${APK_RELEASE_CERT_SHA256:?APK release certificate SHA-256 is missing}"
if [[ ! $APK_RELEASE_CERT_SHA256 =~ ^[0-9a-f]{64}$ || $APK_RELEASE_CERT_SHA256 == "$legacy" ]]; then
  echo 'Release certificate SHA-256 must be valid and different from the legacy certificate' >&2
  exit 1
fi

umask 077
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
printf '%s' "$APK_RELEASE_KEYSTORE_BASE64" | base64 --decode > "$temp/signing.jks"
release_signer=(--ks "$temp/signing.jks" --ks-key-alias "$APK_RELEASE_KEY_ALIAS"
  --ks-pass env:APK_RELEASE_STORE_PASSWORD --key-pass env:APK_RELEASE_KEY_PASSWORD)
sign_args=(--min-sdk-version 23 --v1-signing-enabled true --v2-signing-enabled true
  --v3-signing-enabled true --v4-signing-enabled false)
rotate=false
cert_digests() {
  awk '/^Signer #[0-9]+ certificate SHA-256 digest:/ { print tolower($NF) }'
}
die() { printf '%s\n' "$*" >&2; exit 1; }

if [[ $version == 0.15.0-preview-2 ]]; then
  rotate=true
  aapt2="$(dirname -- "$apksigner")/aapt2"
  [[ -x $aapt2 ]] || die 'aapt2 from the same Android SDK build-tools is required'
  for abi in arm64 x86_64; do
    apk="$dir/dsh-mobile-apk-v${version}-${abi}.apk"
    badging=$("$aapt2" dump badging "$apk")
    grep -Fxq "minSdkVersion:'28'" <<< "$badging" ||
      die "Expected manifest minSdk 28 before rotation: $abi"
  done

  # The public build key may authorize lineage, never sign the rotated APK.
  # API 28+ can use v3 directly; no historical key in a lower-scheme fallback.
  "$apksigner" rotate --out "$temp/release.lineage" --old-signer \
    --ks "$script_dir/../keystore/debug.keystore" --ks-key-alias androiddebugkey \
    --ks-pass pass:android --key-pass pass:android \
    --set-installed-data true --set-shared-uid false --set-permission false \
    --set-rollback false --set-auth false \
    --new-signer "${release_signer[@]}"
  sign_args=(--min-sdk-version 28 --rotation-min-sdk-version 28
    --lineage "$temp/release.lineage" --v1-signing-enabled false
    --v2-signing-enabled false --v3-signing-enabled true --v4-signing-enabled false)
fi

for abi in arm64 x86_64; do
  name="dsh-mobile-apk-v${version}-${abi}.apk"
  signed="$temp/$name"
  "$apksigner" sign "${release_signer[@]}" "${sign_args[@]}" --out "$signed" "$dir/$name"
  if $rotate; then
    # Verify the full manifest SDK range, then pin the effective signer on representative APIs.
    output=$("$apksigner" verify -Werr --verbose --print-certs "$signed")
    grep -Eq '^Verified using v3 scheme .*: true$' <<< "$output" ||
      die "Missing v3 signature for $abi"
    for scheme in v1 v2 'v3[.]1'; do
      grep -Eq "^Verified using $scheme scheme .*: false$" <<< "$output" ||
        die "Unexpected alternate signing scheme $scheme for $abi"
    done
    lineage=$("$apksigner" lineage --in "$signed" --print-certs)
    [[ $(awk '/^Signer #[0-9]+ in lineage certificate SHA-256 digest:/ { print tolower($NF) }' <<< "$lineage") == "$legacy"$'\n'"$APK_RELEASE_CERT_SHA256" ]] ||
      die "Embedded lineage does not link the pinned previous signer to the release signer for $abi"
    # Build Tools 36 prints capability lines in signer order. Keep only the old signer's
    # installed-data capability (needed for upgrade), not rollback or signature permissions.
    old_caps=$(awk '/^Signer #2 in lineage/ { exit } /^Has / { print $NF }' <<< "$lineage")
    [[ $old_caps == $'true\nfalse\nfalse\nfalse\nfalse' ]] ||
      die "Unexpected legacy signer capabilities for $abi"
    for sdk in 28 32 33; do
      sdk_output=$("$apksigner" verify -Werr --print-certs --min-sdk-version "$sdk" --max-sdk-version "$sdk" "$signed")
      [[ $(cert_digests <<< "$sdk_output") == "$APK_RELEASE_CERT_SHA256" ]] ||
        die "Wrong effective release signer on API $sdk for $abi"
    done
  else
    output=$("$apksigner" verify --verbose --print-certs --min-sdk-version 23 "$signed")
    for scheme in v1 v2 v3; do
      grep -Eq "^Verified using $scheme scheme .*: true$" <<< "$output" ||
        die "Missing required $scheme signature for $abi"
    done
  fi
  [[ $(cert_digests <<< "$output") == "$APK_RELEASE_CERT_SHA256" ]] ||
    die "Signing certificate differs from the configured release certificate for $abi"
  printf '%s certificate verified: %s\n' "$name" "$APK_RELEASE_CERT_SHA256"
done
for abi in arm64 x86_64; do
  name="dsh-mobile-apk-v${version}-${abi}.apk"
  mv -- "$temp/$name" "$dir/$name"
done
