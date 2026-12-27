#!/usr/bin/env bash
# 发布用双 ABI 原始设备证据。不得复用 pull_request 的临时候选选项。
set -euo pipefail
cd "$(dirname "$0")/../.."
# 此次迁移开始前的壳主干。升级时同时复核旧版的原始计划和契约。
previous=5912e91d7366981874942e4d0bf0599a3b02e689
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
git merge-base --is-ancestor "$previous" HEAD
git show "$previous:scripts/contract.json" > "$tmp/base.json"
git show "$previous:scripts/plugin-test-samples.json" > "$tmp/plan.json"
identity() {
  node --input-type=module -e '
    import { readHarnessIdentity } from "./scripts/source-build/harness-identity.mjs"
    console.log(readHarnessIdentity(process.argv[1]).commit)
  ' "$@"
}
old=$(identity "$tmp/base.json")
head=$(identity)
if [[ "$old" == "$head" ]]; then
  echo '发布对照缺少独立的上一基线' >&2
  exit 1
fi
root=docs/adapt/harness-evidence
for abi in arm64 x86_64; do
  for side in baseline candidate; do
    path="$root/$head/$abi/$side.json"
    if [[ ! -s "$path" || -L "$path" ]]; then
      echo "发布缺少 $abi 主 ABI 模拟器的 $side 插件实测证据 $path" >&2
      exit 1
    fi
  done
done
git init --bare -q "$tmp/upstream.git"
git -C "$tmp/upstream.git" fetch --depth=1 --no-tags \
  https://github.com/deepseek-ai/deepseek-harness.git \
  "$old:refs/audit/baseline" "$head:refs/audit/candidate"
node scripts/source-build/check-harness-adoption.mjs \
  --base-contract "$tmp/base.json" --head-contract scripts/contract.json \
  --repo "$tmp/upstream.git" --plan "$tmp/plan.json" --evidence-root "$root" \
  | tee "$tmp/result.json"
node --input-type=module -e '
  import { readFileSync } from "node:fs"
  import assert from "node:assert/strict"
  const {state, results} = JSON.parse(readFileSync(process.argv[1]))
  assert.equal(state, "validated")
  assert.deepEqual(results.map(row => row.abi).sort(), ["arm64", "x86_64"])
' "$tmp/result.json"
