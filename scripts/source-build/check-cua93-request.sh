#!/usr/bin/env bash
# Candidate only: main push must add one new exact request on the first parent.
set -euo pipefail
[[ "${GITHUB_RUN_ATTEMPT:-}" == 1 && "$GITHUB_REF" == refs/heads/main && "$GITHUB_EVENT_NAME" == push && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" && "$DSH_CUA93_EXPECTED_SHA" == "$GITHUB_SHA" ]]
[[ "$BEFORE" =~ ^[a-f0-9]{40}$ && "$(git rev-parse "$GITHUB_SHA^")" == "$BEFORE" ]]
request=ci/candidates/rc2-arm64-cua-v93.request
[[ "$(git diff --no-renames --name-only "$BEFORE" "$GITHUB_SHA")" == "$request" ]]
[[ "$(git diff --no-renames --diff-filter=A --name-only "$BEFORE" "$GITHUB_SHA" -- "$request")" == "$request" ]]
[[ -z "$(git log --first-parent -1 --format=%H "$BEFORE" -- "$request")" ]]
git show "$GITHUB_SHA:$request" | cmp - <(printf '%s\n' rc2-arm64-managed-code93)
