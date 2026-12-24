#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_REF" == refs/heads/native/cua93-avd-validation && "$GITHUB_EVENT_NAME" == push && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" && "$DSH_CUA_AVD_EXPECTED_SHA" == "$GITHUB_SHA" ]]
[[ "$BEFORE" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git rev-parse "$GITHUB_SHA^")" == "$BEFORE" ]]
first=ci/candidates/rc2-x86-managed-avd.request
retry=ci/candidates/rc2-x86-managed-avd-recovery1.request
retry2=ci/candidates/rc2-x86-managed-avd-recovery2.request
retry3=ci/candidates/rc2-x86-managed-avd-recovery3.request
retry4=ci/candidates/rc2-x86-managed-avd-recovery4.request
retry5=ci/candidates/rc2-x86-managed-avd-recovery5.request
retry6=ci/candidates/rc2-x86-managed-avd-recovery6.request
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
  "$retry3")
    # Run 51607349251 built product but failed before upload because the test
    # task defaulted to two Rust ABIs. Only a new harness revision may recover.
    origin=$(git log --first-parent -1 --format=%H "$BEFORE" -- "$retry2")
    [[ -n "$origin" && "$origin" != "$BEFORE" ]]
    git show "$BEFORE:$first" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93)
    git show "$BEFORE:$retry" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery1)
    git show "$BEFORE:$retry2" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery2)
    value=rc2-x86_64-managed-avd93-recovery3
    ;;
  "$retry4")
    # New product fix after actual same-APK Shizuku cold reader failure;
    # earlier product artifact and independent diagnostics remain immutable.
    origin=$(git log --first-parent -1 --format=%H "$BEFORE" -- "$retry3")
    [[ -n "$origin" && "$origin" != "$BEFORE" ]]
    git show "$BEFORE:$first" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93)
    git show "$BEFORE:$retry" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery1)
    git show "$BEFORE:$retry2" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery2)
    git show "$BEFORE:$retry3" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery3)
    value=rc2-x86_64-managed-avd93-recovery4
    ;;
  "$retry5")
    # Run 51625493291 stopped in full Kotlin gate with two owner-ack
    # contract failures. Require a separate product correction, not a replay.
    origin=$(git log --first-parent -1 --format=%H "$BEFORE" -- "$retry4")
    [[ -n "$origin" && "$origin" != "$BEFORE" ]]
    git show "$BEFORE:$first" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93)
    git show "$BEFORE:$retry" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery1)
    git show "$BEFORE:$retry2" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery2)
    git show "$BEFORE:$retry3" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery3)
    git show "$BEFORE:$retry4" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery4)
    value=rc2-x86_64-managed-avd93-recovery5
    ;;
  "$retry6")
    # Actual Android run 51627633118 and immutable same-APK diagnostic
    # 51633650743 proved shared first starter UNKNOWN after allocation.
    # New product correction, strict first-call success, never replay old input.
    origin=$(git log --first-parent -1 --format=%H "$BEFORE" -- "$retry5")
    [[ -n "$origin" && "$origin" != "$BEFORE" ]]
    git show "$BEFORE:$first" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93)
    git show "$BEFORE:$retry" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery1)
    git show "$BEFORE:$retry2" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery2)
    git show "$BEFORE:$retry3" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery3)
    git show "$BEFORE:$retry4" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery4)
    git show "$BEFORE:$retry5" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-recovery5)
    git show "$BEFORE:ci/candidates/rc2-x86-managed-avd-starter-diagnostic.request" | cmp - <(printf '%s\n' rc2-x86_64-managed-avd93-starter-diagnostic)
    value=rc2-x86_64-managed-avd93-recovery6
    ;;
  *) exit 1 ;;
esac
[[ -z "$(git log --first-parent -1 --format=%H "$BEFORE" -- "$request")" ]]
[[ "$(git diff --no-renames --diff-filter=A --name-only "$BEFORE" "$GITHUB_SHA" -- "$request")" == "$request" ]]
git show "$GITHUB_SHA:$request" | cmp - <(printf '%s\n' "$value")
