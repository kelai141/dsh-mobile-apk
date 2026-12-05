#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --self-test ]]; then
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  git init -q "$tmp"
  git -C "$tmp" -c user.name=Test -c user.email=test@example.test commit --allow-empty -qm first
  first=$(git -C "$tmp" rev-parse HEAD)
  git -C "$tmp" tag v1.0.0
  git -C "$tmp" -c user.name=Test -c user.email=test@example.test tag -am annotated v1.0.1
  git -C "$tmp" -c user.name=Test -c user.email=test@example.test commit --allow-empty -qm second
  second=$(git -C "$tmp" rev-parse HEAD)
  bash "$0" "$tmp" v1.0.0 "$first"
  bash "$0" "$tmp" v1.0.1 "$first"
  if bash "$0" "$tmp" v1.0.1 "$second" || bash "$0" "$tmp" v1.0.2 "$first"; then
    echo 'Unexpectedly accepted a mismatched or missing release tag' >&2
    exit 1
  fi
  exit 0
fi

remote=${1:?repository URL required}
tag=${2:?release tag required}
expected=${3:?build commit SHA required}
git check-ref-format "refs/tags/$tag"
[[ $expected =~ ^[0-9a-f]{40}$ ]]
ref="refs/tags/$tag"
refs=$(git ls-remote --exit-code "$remote" "$ref" "$ref^{}") || {
  echo "Could not resolve release tag $tag on the remote" >&2
  exit 1
}
target=$(awk -v ref="$ref" '$2 == ref { base=$1 } $2 == ref "^{}" { peeled=$1 }
  END { print peeled ? peeled : base }' <<< "$refs")
if [[ $target != "$expected" ]]; then
  echo "Release tag $tag resolves to $target, build commit is $expected" >&2
  exit 1
fi
printf 'Release tag %s verified at %s\n' "$tag" "$expected"
