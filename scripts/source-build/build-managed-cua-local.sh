#!/usr/bin/env bash
# Linux/WSL or the dedicated CUA95 dispatch. Build only committed shell HEAD.
set -euo pipefail

usage() {
  cat <<'USAGE'
bash scripts/source-build/build-managed-cua-local.sh --work-dir PATH [--abi both|arm64|x86_64]
    [--upstream PATH] [--bases PATH] [--assets PATH] [--loaders PATH] [--publication-map FILE]
The work directory must be outside the source checkout. Defaults under PATH:
upstream/ (read-only Harness checkout), inputs/ (both staged Node bases),
npm/ (verified tarballs), loaders/ (five pinned Bionilux files).
Requires the local Android SDK/NDK and Rust toolchain. Never publishes.
USAGE
}
die() { printf 'managed CUA: %s\n' "$*" >&2; exit 2; }
work='' abi=both upstream='' bases='' assets='' loaders='' map=''
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --abi) abi=${2:?missing ABI} ;;
    --work-dir) work=$(realpath -m -- "${2:?missing work directory}") ;;
    --upstream) upstream=${2:?missing upstream} ;;
    --bases) bases=${2:?missing bases} ;;
    --assets) assets=${2:?missing assets} ;;
    --loaders) loaders=${2:?missing loader directory} ;;
    --publication-map) map=$(realpath -e -- "${2:?missing publication map}") ;;
    *) die "unknown option $1" ;;
  esac
  shift 2
done
case "$abi" in
  both) targets=(x86_64 arm64) ;;
  arm64|x86_64) targets=("$abi") ;;
  *) die "unknown ABI $abi" ;;
esac
root=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
[[ -n "$work" && "$work" != / && "$work/" != "$root/"* ]] || die "select an external --work-dir"
# The snapshot builder interpolates its own working paths in shell pipelines.
[[ "$work" =~ ^[-[:alnum:]_./]+$ ]] || die 'use a work directory without spaces or shell metacharacters'
upstream=$(realpath -m -- "${upstream:-$work/upstream}")
bases=$(realpath -m -- "${bases:-$work/inputs}")
assets=$(realpath -m -- "${assets:-$work/npm}")
loaders=$(realpath -m -- "${loaders:-$work/loaders}")
[[ -e "$upstream" || "$upstream/" != "$root/"* ]] || die 'cannot clone the upstream inside the source checkout'
for path in "$work" "$bases" "$assets" "$loaders"; do
  [[ "$path/" != "$root/"* ]] || die "input cache inside source checkout: $path"
  [[ "$path/" != "$upstream/"* ]] || die "write path inside read-only Harness checkout: $path"
done
for flag in DSH_RC2_PREVIEW_2 DSH_RC2_CUA91 DSH_RC2_CUA92 DSH_RC2_CUA93 DSH_RC2_CUA94; do
  [[ ${!flag:-} != true ]] || die "cannot mix local CUA with $flag"
done

cd "$root"
source_sha=$(git rev-parse HEAD)
if [[ ${GITHUB_ACTIONS:-} == true || ${DSH_RC2_CUA95:-} == true ]]; then
  node scripts/source-build/check-cua95-dispatch.mjs "$abi" "$source_sha"
  [[ -z "$map" && ! -e "$assets" && -d "$loaders" ]] || die 'expected fresh CUA95 inputs and pre-fetched loaders'
else
  export DSH_RC2_CUA_LOCAL=true
fi
DSH_CANDIDATE_VERSION=$(node scripts/source-build/check-build-pin.mjs --version)
export DSH_CANDIDATE_VERSION
export DSH_CUA_EXPECTED_SCREEN=virtual-1 DSH_CUA_EXPECTED_TIMINGS=false
export ORG_GRADLE_PROJECT_phoneControlCua=true ORG_GRADLE_PROJECT_versionCode=95
: "${ANDROID_HOME:?set ANDROID_HOME to the Linux Android SDK}"
node scripts/require-lfs-materialized.mjs base/base-dsh.tar.xz
mkdir -p "$work"
run=$(mktemp -d "$work/managed-local95.XXXXXXXX")
echo "Managed CUA source $source_sha, work $run"

# Use LF bytes from Git even when called from a Windows checkout under WSL.
# Keep the LFS files outside the clone. The candidate preparer verifies each
# staged Node base against the known whole-archive hashes for both ABIs.
git init -q "$run/source"
git -C "$run/source" fetch -q --depth=1 --no-tags "$root" "$source_sha"
GIT_LFS_SKIP_SMUDGE=1 git -C "$run/source" -c core.autocrlf=false checkout -q --detach "$source_sha"
cd "$run/source"
base_sha=$(git show HEAD:base/base-dsh.tar.xz | sed -n 's/^oid sha256://p')
[[ "$base_sha" =~ ^[0-9a-f]{64}$ ]] || die 'missing committed base-dsh digest'
printf '%s  %s\n' "$base_sha" "$root/base/base-dsh.tar.xz" | sha256sum --check --strict -
RUSTUP_TOOLCHAIN=$(node -p 'require("./native/phone-control-core/build-config.json").compiler.rustc')
export RUSTUP_TOOLCHAIN
ndk=$(node -p 'require("./native/phone-control-core/build-config.json").ndk.version')
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/$ndk"
[[ -s "$ANDROID_NDK_HOME/source.properties" ]] || die "missing Android NDK $ndk"
rustc -V
node --test scripts/source-build/prepare-harness-*.test.mjs
python3 -B scripts/source-build/test_verify_rc1_apk.py
if [[ ! -e "$upstream" ]]; then
  git clone --single-branch --depth=1 --branch "dsh-v$DSH_CANDIDATE_VERSION" \
    https://github.com/deepseek-ai/deepseek-harness.git "$upstream"
fi
mkdir -p "$bases"
for target in arm64 x86_64; do
  if [[ ! -e "$bases/$target.json" && ! -e "$bases/staged-$target.tar.xz" ]]; then
    original="$root/base/base-usr-$target.tar.xz"
    node scripts/require-lfs-materialized.mjs "$original"
    python3 scripts/source-build/android_node_candidate.py "$target" "$bases/$target.json" \
      --base "$original" --stage "$bases/staged-$target.tar.xz"
  fi
  [[ -s "$bases/$target.json" && -s "$bases/staged-$target.tar.xz" ]] || die "incomplete $target inputs"
done

# Use the same locked Bionilux release as the hosted candidate. Only its
# manifest belongs in assets; the APK builder selects one matching loader.
if [[ ! -e "$loaders" ]]; then
  tag=$(node -p 'require("./scripts/source-build/harness-040rc1.json").bionilux.tag')
  gh release download "$tag" --repo kelai141/dsh-bionilux --dir "$loaders" \
    --pattern bionilux-loader-aarch64.so --pattern bionilux-loader-x86_64.so \
    --pattern SHA256SUMS --pattern BUILD_INFO.json --pattern linux-release.json
fi
export DSH_NATIVE_LINUX_LOADER_DIR="$loaders" DSH_LINUX_PINNED_MANIFEST_DIR="$run/manifest"
node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { candidateLock } from './scripts/source-build/harness-candidate.mjs'
const pin = candidateLock(process.env.DSH_CANDIDATE_VERSION).bionilux
const dir = process.env.DSH_NATIVE_LINUX_LOADER_DIR
const manifest = process.env.DSH_LINUX_PINNED_MANIFEST_DIR
const read = name => readFileSync(join(dir, name))
for (const [name, expected] of Object.entries(pin.sha256)) {
  assert.equal(createHash('sha256').update(read(name)).digest('hex'), expected, 'wrong Bionilux asset: ' + name)
  if (name.endsWith('.so')) {
    const rows = read('SHA256SUMS').toString().split(/\r?\n/).map(line => line.trim().split(/\s+/))
    assert.deepEqual(rows.filter(row => row[1] === name), [[expected, name]], 'wrong Bionilux checksum: ' + name)
  }
}
const info = JSON.parse(read('BUILD_INFO.json'))
assert.deepEqual([info.tag, info.source_sha, info.mode], [pin.tag, pin.source, 'release'])
const release = JSON.parse(read('linux-release.json'))
assert.equal(release.version, pin.tag.slice(1))
assert.deepEqual([...new Set(release.runtimes.map(r => r.architecture))].sort(), ['arm64', 'x64'])
mkdirSync(manifest)
copyFileSync(join(dir, 'linux-release.json'), join(manifest, 'linux-release.json'))
NODE
for target in arm64 x86_64; do
  node scripts/check-native-linux-loader.mjs --source "$loaders" --abi "$target"
done

# The isolated provider tests need the compiled parent. Stage production
# separately in each fresh candidate tree, before compiling that parent.
plugin=plugins/dsh-android-phone-control
mkdir "$run/tests" "$run/out"
cp -R --parents "$plugin" native/phone-control-core scripts/profile-web.cordis.patch.yml "$run/tests"
(
  cd "$run/tests"
  node "$run/source/scripts/source-build/install-project-dependencies.mjs" "$plugin" "$run/test-install.json"
  npm --prefix "$plugin" run build
  node --test "$plugin"/test/*.test.mjs
  cargo fetch --locked --manifest-path native/phone-control-core/Cargo.toml --target "$(rustc -vV | sed -n 's/^host: //p')"
  cd "$plugin/cua-rc2"
  npm ci --ignore-scripts
  CUA_NATIVE_FIXTURE=1 npm test
)

options=()
if [[ -n "$map" ]]; then options+=(--publication-map "$map"); fi
for target in "${targets[@]}"; do (
  export DSH_APK_DIR="$run/project-$target"
  node scripts/source-build/prepare-harness-rc1.mjs --abi "$target" --out "$DSH_APK_DIR" \
    --upstream "$upstream" --bases "$bases" --assets "$assets" "${options[@]}"
  cd "$DSH_APK_DIR"
  [[ $(git rev-parse HEAD) == "$source_sha" ]] || die "candidate source changed"
  if [[ "$target" == arm64 ]]; then base=arm64-base; else base=x64-base; fi
  cp "$root/base/base-dsh.tar.xz" ".deploy-tmp/$base/base-dsh.tar.xz"
  node scripts/check-dead-tokens.mjs --require
  node "$run/source/$plugin/cua-rc2/stage.mjs" --out "$PWD" --screen virtual-1 --managed
  chmod +x gradlew
  ./gradlew :app:testDebugUnitTest --no-daemon --console=plain
  build_dirs=$(node -e 'for (const dir of require("./scripts/plugin-dirs.json").dirs) if (require("./" + dir + "/package.json").scripts?.build) console.log(dir)')
  [[ -n "$build_dirs" ]] || die 'no plugin build list'
  mapfile -t dirs <<< "$build_dirs"
  for dir in "${dirs[@]}"; do
    node scripts/source-build/install-project-dependencies.mjs "$dir" .deploy-tmp/source-build/plugin-lock-resolution-build.json
    npm --prefix "$dir" run build
  done
  # The isolated Linux checkout owns its stage. WSL's normal shared stage is
  # outside it and would also be invisible to sync-rc1-runtime and Koffi.
  env -u WSL_DISTRO_NAME -u DSH_SNAPSHOT_STAGE node scripts/build-snapshot-013.mjs "$target"
  node scripts/source-build/sync-rc1-runtime.mjs "$target"
  node scripts/check-patch-fixtures.mjs
  node scripts/check-contract.mjs --require
  node scripts/source-build/check-koffi-candidate.cjs \
    --usr ".deploy-tmp/snapshot-013/$target/stage/root/usr" --abi "$target" --api 28 --cache .deploy-tmp/engine-overlay
  node scripts/build-apk.mjs --abi "$target" --suffix -cua-local95
  mapfile -d '' apks < <(find out -type f -name '*.apk' -print0)
  [[ ${#apks[@]} == 1 ]] || die 'expected one APK per build tree'
  apk=${apks[0]}
  if [[ ${DSH_RC2_CUA95:-} == true ]]; then
    node scripts/check-apk-signatures.mjs --apk "$apk" --keystore keystore/debug.keystore \
      --keystore-alias androiddebugkey --keystore-pass android
  fi
  python3 scripts/source-build/android_node_candidate.py "$target" ".deploy-tmp/$base/node-candidate.json" --check-apk "$apk"
  node scripts/check-native-linux-loader.mjs --apk "$apk" --abi "$target" --require
  python3 scripts/source-build/verify-rc1-apk.py "$apk" "$target" "$source_sha" "$run/out/$target"
  (cd "$run/out/$target" && sha256sum --check --strict SHA256SUMS)
); done
if [[ ${DSH_RC2_CUA95:-} == true ]]; then
  printf 'directory=%s\n' "$run/out/$abi" >> "$GITHUB_OUTPUT"
fi
printf 'Verified local managed CUA APKs and proofs in %s/out\n' "$run"
