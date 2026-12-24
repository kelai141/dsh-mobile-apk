#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_REF" == refs/heads/native/cua93-avd-validation && "$GITHUB_EVENT_NAME" == push && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" && "$DSH_CUA_AVD_EXPECTED_SHA" == "$GITHUB_SHA" ]]
request=ci/candidates/rc2-x86-managed-avd.request
[[ "$BEFORE" =~ ^[a-f0-9]{40}$ ]]
git merge-base --is-ancestor "$BEFORE" "$GITHUB_SHA"
[[ -z "$(git log --first-parent -1 --format=%H "$BEFORE" -- "$request")" ]]
[[ "$(git diff --no-renames --name-only "$BEFORE" "$GITHUB_SHA")" == "$request" ]]
[[ "$(git diff --no-renames --diff-filter=A --name-only "$BEFORE" "$GITHUB_SHA" -- "$request")" == "$request" ]]
git show "$GITHUB_SHA:$request" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93)
