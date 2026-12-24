#!/usr/bin/env bash
# Run before LFS. A normal merge/push is not a request to rebuild this APK.
set -euo pipefail
[[ "$GITHUB_REF" == refs/heads/main && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" && "$DSH_CUA92_EXPECTED_SHA" == "$GITHUB_SHA" ]]
case "$GITHUB_EVENT_NAME" in
  workflow_dispatch) ;; # explicit full SHA required by the manual wrapper
  push)
    original=ci/candidates/rc2-arm64-cua-v92.request
    recovery=ci/candidates/rc2-arm64-cua-v92-recovery-51576492538.request
    [[ "$BEFORE" =~ ^[a-f0-9]{40}$ ]]
    git merge-base --is-ancestor "$BEFORE" "$GITHUB_SHA"
    # Recovery is a new exact one-shot request after the failed full test gate
    # (run 51576492538). Never rerun the old failing source or allow two requests.
    request=$(git diff --no-renames --diff-filter=A --name-only "$BEFORE" "$GITHUB_SHA" -- "$original" "$recovery")
    [[ "$request" == "$original" || "$request" == "$recovery" ]]
    # All other files, including the original request during a recovery, must
    # already be on main. The triggering merge adds only the request.
    [[ "$(git diff --no-renames --name-only "$BEFORE" "$GITHUB_SHA")" == "$request" ]]
    [[ -z "$(git log --first-parent -1 --format=%H "$BEFORE" -- "$request")" ]]
    if [[ "$request" == "$recovery" ]]; then
      git show "$BEFORE:$original" | cmp - <(printf '%s\n' rc2-arm64-managed-code92)
      git show "$GITHUB_SHA:$request" | cmp - <(printf '%s\n' rc2-arm64-managed-code92-recovery-51576492538)
    else
      git show "$GITHUB_SHA:$request" | cmp - <(printf '%s\n' rc2-arm64-managed-code92)
    fi
    ;;
  *) exit 1 ;;
esac
