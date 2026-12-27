#!/usr/bin/env bash
# Linux/WSL test packages, a local preview or the dedicated CUA95 dispatch. Build only committed shell HEAD.
set -euo pipefail

usage() {
  cat <<'USAGE'
bash scripts/source-build/build-managed-cua-local.sh --work-dir PATH [--abi both|arm64|x86_64]
    [--upstream PATH] [--bases PATH] [--assets PATH] [--loaders PATH] [--publication-map FILE]
    [--local-preview true --result-file /absolute/new-file]
Local preview requires clean local HEAD and writes one absolute run/out path on success.
Without that pair this builds the existing -cua-local95 test profile.
The work directory must be outside the source checkout. Defaults under PATH:
upstream/ (read-only Harness checkout), inputs/ (both staged Node bases),
npm/ (verified tarballs), loaders/ (five pinned Bionilux files).
Requires the local Android SDK/NDK and Rust toolchain. Never publishes.
USAGE
}
die() { printf 'managed CUA: %s\n' "$*" >&2; exit 2; }
work='' abi=both upstream='' bases='' assets='' loaders='' map=''
local_preview=false result_file=''
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --local-preview)
      [[ "$local_preview" == false && ${2:-} == true ]] || die 'expected --local-preview true once'
      local_preview=true ;;
    --result-file)
      [[ -z "$result_file" ]] || die 'duplicate --result-file'
      result_file=${2:?missing result path} ;;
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
if [[ "$local_preview" == true ]]; then
  [[ "$result_file" == /* && "$result_file" != */ && "$result_file" != *$'\n'* && "$result_file" != *$'\r'* ]] ||
    die 'local preview requires an absolute --result-file'
  [[ ! -e "$result_file" && ! -L "$result_file" ]] || die 'result file already exists'
  [[ ${GITHUB_ACTIONS:-} != true && -z ${GITHUB_WORKFLOW_REF:-} && -z ${GITHUB_RUN_ID:-} && -z ${GITHUB_SHA:-} ]] ||
    die 'local preview is unavailable in Actions'
  for flag in "${!DSH_RC2_@}" DSH_PREVIEW_3 "${!DSH_CUA9@}" ORG_GRADLE_PROJECT_versionCode ORG_GRADLE_PROJECT_versionNameSuffix; do
    [[ -z ${!flag:-} ]] || die "cannot mix local preview with $flag"
  done
  [[ ${DSH_LOCAL_PREVIEW_3-true} == true && ${DSH_CUA_EXPECTED_SCREEN-virtual-1} == virtual-1 &&
     ${DSH_CUA_EXPECTED_TIMINGS-false} == false && ${ORG_GRADLE_PROJECT_phoneControlCua-true} == true ]] ||
    die 'conflicting local preview configuration'
else
  [[ -z "$result_file" && ${DSH_LOCAL_PREVIEW_3:-} != true ]] || die 'use --local-preview true with --result-file'
fi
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
for flag in DSH_RC2_PREVIEW_2 DSH_PREVIEW_3 DSH_RC2_CUA91 DSH_RC2_CUA92 DSH_RC2_CUA93 DSH_RC2_CUA94; do
  [[ ${!flag:-} != true ]] || die "cannot mix local CUA with $flag"
done

cd "$root"
source_sha=$(git rev-parse HEAD)
suffix=-cua-local95
run_prefix=managed-local95
if [[ "$local_preview" == true ]]; then
  changes=$(git --no-optional-locks status --porcelain=v1 --untracked-files=normal --ignore-submodules=none)
  [[ -z "$changes" ]] || die 'local preview requires a clean committed source checkout'
  result_parent=$(realpath -m -- "$(dirname -- "$result_file")")
  [[ "$result_parent/" != "$upstream/"* ]] || die 'result file inside read-only Harness checkout'
  suffix=''
  run_prefix=managed-preview-3
elif [[ ${GITHUB_ACTIONS:-} == true || ${DSH_RC2_CUA95:-} == true ]]; then
  node scripts/source-build/check-cua95-dispatch.mjs "$abi" "$source_sha"
  [[ -z "$map" && ! -e "$assets" && -d "$loaders" ]] || die 'expected fresh CUA95 inputs and pre-fetched loaders'
else
  export DSH_RC2_CUA_LOCAL=true
fi
pinned_version=$(node scripts/source-build/check-build-pin.mjs --version)
if [[ "$local_preview" == true && ${DSH_CANDIDATE_VERSION-$pinned_version} != "$pinned_version" ]]; then
  die 'conflicting preview engine version'
fi
DSH_CANDIDATE_VERSION=$pinned_version
export DSH_CANDIDATE_VERSION
export DSH_CUA_EXPECTED_SCREEN=virtual-1 DSH_CUA_EXPECTED_TIMINGS=false
export ORG_GRADLE_PROJECT_phoneControlCua=true
: "${ANDROID_HOME:?set ANDROID_HOME to the Linux Android SDK}"
node scripts/require-lfs-materialized.mjs base/base-dsh.tar.xz
mkdir -p "$work"
if [[ "$local_preview" == true ]]; then
  [[ -d "$result_parent" && -w "$result_parent" ]] || die 'result parent must exist and be writable'
fi
run=$(mktemp -d "$work/$run_prefix.XXXXXXXX")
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
if [[ "$local_preview" == true ]]; then
  node --test scripts/source-build/local-preview.test.mjs scripts/source-build/preview-cua-stage.test.mjs
  python3 -B scripts/source-build/test_local_preview.py
fi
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
export DSH_NATIVE_LINUX_LOADER_DIR="$loaders"
DSH_LINUX_PINNED_MANIFEST_DIR=$(node scripts/source-build/prepare-bionilux.mjs --work "$run" | node -p 'JSON.parse(require("fs").readFileSync(0)).manifestDir')
export DSH_LINUX_PINNED_MANIFEST_DIR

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
  if [[ "$local_preview" == true ]]; then export DSH_LOCAL_PREVIEW_3=true; fi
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
  node scripts/build-apk.mjs --abi "$target" --suffix "$suffix"
  mapfile -d '' apks < <(find out -type f -name '*.apk' -print0)
  [[ ${#apks[@]} == 1 ]] || die 'expected one APK per build tree'
  apk=${apks[0]}
  if [[ "$local_preview" == true || ${DSH_RC2_CUA95:-} == true ]]; then
    node scripts/check-apk-signatures.mjs --apk "$apk" --keystore keystore/debug.keystore \
      --keystore-alias androiddebugkey --keystore-pass android
  fi
  python3 scripts/source-build/android_node_candidate.py "$target" ".deploy-tmp/$base/node-candidate.json" --check-apk "$apk"
  node scripts/check-native-linux-loader.mjs --apk "$apk" --abi "$target" --require
  python3 scripts/source-build/verify-rc1-apk.py "$apk" "$target" "$source_sha" "$run/out/$target"
  (cd "$run/out/$target" && sha256sum --check --strict SHA256SUMS)
); done
if [[ "$local_preview" == true ]]; then
  # Never truncate or follow an existing destination, including a racing symlink.
  python3 - "$result_file" "$run/out" <<'PY'
import sys
with open(sys.argv[1], "x", encoding="utf-8") as result:
    result.write(sys.argv[2] + "\n")
PY
elif [[ ${DSH_RC2_CUA95:-} == true ]]; then
  printf 'directory=%s\n' "$run/out/$abi" >> "$GITHUB_OUTPUT"
fi
printf 'Verified local managed CUA APKs and proofs in %s/out\n' "$run"
