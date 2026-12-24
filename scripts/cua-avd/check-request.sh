#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_REF" == refs/heads/native/cua93-avd-validation && "$GITHUB_EVENT_NAME" == push && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" && "$DSH_CUA_AVD_EXPECTED_SHA" == "$GITHUB_SHA" ]]
[[ "$BEFORE" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git rev-parse "$GITHUB_SHA^")" == "$BEFORE" ]]
first=ci/candidates/rc2-x86-managed-avd.request
retry=ci/candidates/rc2-x86-managed-avd-recovery1.request
retry2=ci/candidates/rc2-x86-managed-avd-recovery2.request
request=$(git diff --no-renames --name-only "$BEFORE" "$GITHUB_SHA")
case "$request" in
  "$first") value=rc2-x86_64-managed-avd93 ;;
  "$retry")
    # Original run 51590527811 stopped at full Kotlin gate; this recovery
    # requires its first marker and a separately integrated corrected source.
    origin=$(git log --first-parent -1 --format=%H "$BEFORE" -- "$first")
    [[ -n "$origin" && "$origin" != "$BEFORE" ]]
    git show "$BEFORE:$first" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93)
    value=rc2-x86_64-managed-avd93-recovery1
    ;;
  "$retry2")
    # Original candidate had real ANDROID_TREE_UNAVAILABLE (run 51604706261).
    # Preserve evidence history and require separate source integration before
    # a new full build. Never rebuild the same consumed marker/source tree.
    origin=$(git log --first-parent -1 --format=%H "$BEFORE" -- "$retry")
    [[ -n "$origin" && "$origin" != "$BEFORE" ]]
    git show "$BEFORE:$first" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93)
    git show "$BEFORE:$retry" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery1)
    value=rc2-x86_64-managed-avd93-recovery2
    ;;
  *) exit 1 ;;
esac
[[ -z "$(git log --first-parent -1 --format=%H "$BEFORE" -- "$request")" ]]
[[ "$(git diff --no-renames --diff-filter=A --name-only "$BEFORE" "$GITHUB_SHA" -- "$request")" == "$request" ]]
git show "$GITHUB_SHA:$request" | cmp - <(printf '%s\n' "$value")
