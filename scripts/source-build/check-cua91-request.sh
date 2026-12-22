#!/usr/bin/env bash
# Run before LFS. A normal merge/push is not a request to rebuild this APK.
set -euo pipefail
[[ "$GITHUB_REF" == refs/heads/main && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" && "$DSH_CUA91_EXPECTED_SHA" == "$GITHUB_SHA" ]]
case "$GITHUB_EVENT_NAME" in
  workflow_dispatch) ;; # explicit full SHA required by the manual wrapper
  push)
    request=ci/candidates/rc2-arm64-cua-v91.request
    [[ "$BEFORE" =~ ^[a-f0-9]{40}$ ]]
    git merge-base --is-ancestor "$BEFORE" "$GITHUB_SHA"
    # Reject changes, deletion, and re-adding the request after deletion.
    [[ -z "$(git log -1 --format=%H "$BEFORE" -- "$request")" ]]
    [[ "$(git diff --no-renames --diff-filter=A --name-only "$BEFORE" "$GITHUB_SHA" -- "$request")" == "$request" ]]
    git show "$GITHUB_SHA:$request" | cmp - <(printf '%s\n' rc2-arm64-virtual-1-code91)
    ;;
  *) exit 1 ;;
esac
