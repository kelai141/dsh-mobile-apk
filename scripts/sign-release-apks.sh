#!/usr/bin/env bash
set -euo pipefail

dir=${1:?APK directory required}
version=${2:?release version required}
apksigner=${3:?apksigner path required}
legacy=$(awk '/^[0-9a-f]{64}$/ { print }' "$(dirname "$0")/fixtures/apk-expected-cert.sha256")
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
for abi in arm64 x86_64; do
  name="dsh-mobile-apk-v${version}-${abi}.apk"
  "$apksigner" sign --ks "$temp/signing.jks" --ks-key-alias "$APK_RELEASE_KEY_ALIAS" \
    --ks-pass env:APK_RELEASE_STORE_PASSWORD --key-pass env:APK_RELEASE_KEY_PASSWORD \
    --min-sdk-version 23 \
    --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true \
    --v4-signing-enabled false --out "$temp/$name" "$dir/$name"
  output=$("$apksigner" verify --verbose --print-certs --min-sdk-version 23 "$temp/$name")
  for scheme in v1 v2 v3; do
    if ! grep -Eq "^Verified using $scheme scheme .*: true$" <<< "$output"; then
      printf '%s\n' "$output" >&2
      echo "Missing required $scheme signature for $abi" >&2
      exit 1
    fi
  done
  actual=$(awk '/^Signer #[0-9]+ certificate SHA-256 digest:/ { print tolower($NF) }' <<< "$output")
  [[ $actual == "$APK_RELEASE_CERT_SHA256" ]] || {
    echo "Signing certificate differs from the configured release certificate for $abi" >&2
    exit 1
  }
  printf '%s certificate verified: %s\n' "$name" "$actual"
done
for abi in arm64 x86_64; do
  name="dsh-mobile-apk-v${version}-${abi}.apk"
  mv -- "$temp/$name" "$dir/$name"
done
