# Android phone control provider · RC2 integration

## Managed Android profile

The production entry `lib/android-cua-production.mjs` replaces the legacy model-tool entry; it does not load both and filter by name. Its host supervisor reads the private, content-free `cuaStatus` frame. With phone control on and a usable connector it registers the pinned official RC2 provider and prompt on the normal agent tool registry; otherwise it releases both. Opening an existing chat does not require a preset change. The managed build inserts a version-locked lifecycle refresh immediately before the actual RC2 loop captures ToolStep; the later official agent/pre-step hook cannot change an already captured declaration. The packaged hook is verified in the APK; unavailable status still fails closed with ordinary chat tools intact. Concurrent captures share one outstanding status read and never cache a positive authorization. Once a transport failure is known, only the idle observer retries (bounded 1.5/3/5-second backoff); ordinary captures no longer wait for that IPC. The whole initial capture check is bounded to 1100 ms. If Cordis still drains an already-admitted action, the capture masks only the stale raw CUA declaration and the old native lease is immediately inactive; physical registration cleanup completes before installing another provider. Unloading cannot cancel an input the OS already accepted; callers must not repeat it.

### Enable phone control

Open Settings → Phone control (设置 → 手机控制). On a fresh install, turn on Phone control (手机控制开关), choose Screen access (屏幕访问范围) and connect an authorized channel. The switch starts off. It preserves Android grants and the selected scope when turned off. The packaged `virtual-1` selector names the default virtual screen. It never overrides the user's scope.

On **Android 11 and later (API 30+)**, connect Accessibility or an authorized, verified Shizuku shell (UID 2000). An authorized Shizuku service can reconnect with bounded backoff.

| Screen access | Permitted selector | When CUA can prepare a missing virtual display |
| --- | --- | --- |
| Virtual only · 仅虚拟屏幕 (`virtual-only`, default) | `virtual-1` | Initial discovery or explicit selection |
| Real only · 仅真实屏幕 (`real-only`) | `real` (display 0) | Never |
| All screens · 全部开放 (`all`) | `virtual-1` and `real` separately | Explicit selection of `virtual-1` |

On **Android 9 and 10 (API 28/29)**, select Real only and enable Accessibility. All screens keeps the saved preference while CUA exposes only `real`. Virtual only or a Shizuku connection alone leaves CUA unavailable. Neither virtual displays nor screenshots are available through CUA on these releases.

Discovery grants no screen access. Each selector requires separate session consent, covering all visible apps on that screen. Re-select after changing target, scope, allocation, reader or connector. The selected reader must expose a tree on the selected display. Node click, text replacement and PNG capture require their own measured capabilities on that same display. A shell coordinate or focused-text operation never proves node access. Read-only sessions require a new official one-time approval for each external edit or click. Never replay a refused or unconfirmed action.

Read `android.scope` and `android.screens` from the raw `cua` tool's `getCapabilities` result. The official convenience API reports only cross-platform fields.

On supported Android versions the shell can allocate its own virtual display with an online accessibility service alone. Initial preparation may show an app-owned sample window. It never starts an external app. The shell refreshes only capability metadata for the same allocation for up to 3.5 seconds after showing the window. The provider may wait up to 4 seconds for fresh facts on that initial preparation. Ordinary calls and existing empty displays skip the wait.

### On-device acceptance checklist

1. On a fresh install, verify that the master switch is off and Virtual only is selected. Enable phone control and connect an eligible channel. In an ordinary session, check for one official `cua` registration and no legacy phone tools.
2. On API 30+, select `virtual-1` in Virtual only. Use Virtual screen settings → Open test page (虚拟屏设置 → 打开测试页) if needed. In Real only, select `real` and verify that no virtual display is allocated. In All screens, verify that discovery alone does not create a missing display. Select each target in turn. Refusing one screen must leave the other screen's permission unchanged.
3. Check the selected screen's tree, click a harmless test button once and read the result. Replace text once and verify it. Where capture is available, check the model image and preview from the same call. On API 30+, repeat with Accessibility alone, Shizuku alone and both connectors. Expect refusal for unsupported operations.
4. On API 28/29, verify that Virtual only stays unavailable. With Accessibility connected, test Real only and All screens. Both must expose only `real`. Check that virtual preparation and screenshot capture stay unavailable and that Shizuku alone cannot keep the tool loaded.
5. In the same conversation, change scope, revoke a connector or disable the master. Old handles must become unusable. With the last eligible connector gone or the master off, the next step must omit `cua` without restarting the engine. Reconnect and re-select before another call. Check again after a minute outside settings.
6. Upgrade a stock code93 installation and verify the existing scope and ordinary session. Check that an explicitly disabled phone plugin remains disabled and a custom mount stays intact. See the [profile and preset migration rules](../../../docs/AGENTS/PERSISTENT-DATA.md).

## Earlier isolated diagnostic (code 91)

Stacked on #2054. This is an opt-in replacement rehearsal, not a default
APK change. Use a fresh, detached RC2 input tree prepared with
DSH_CANDIDATE_VERSION=0.3.0-rc.2 and scripts/source-build/prepare-harness-rc1.mjs.
From the original checkout, before compiling any plugins in that output:

    node plugins/dsh-android-phone-control/cua-rc2/stage.mjs --out /path/to/isolated-rc2-stage --screen virtual-1

This modifies only the prepared build tree. Discard it on failure. Do not run
the normal APK release flow on this diagnostic tree. The staged package manifest points exclusively to the candidate entry. The legacy source
remains present for independent schema and plugin tests but its entry is not loaded. The Cordis row
must pass the explicit virtual-rc2 selector. Disable both inherited desktop
rows so they cannot activate a second registry. The composite statically
imports the official dependencies, verifies versions, activates the official
plugin with enabled=true, and owns the exclusive registry. If either package
is absent, module loading fails; no legacy fallback is selected.

Use a clean test install/profile for the comparison. The shell intentionally keeps
live plugin configuration during snapshot refresh; an old phone-control row is not
converted into the opt-in CUA config by installing over that profile. Do not ingest
the experimental profile into a user's normal installation.

## Isolated profile contract

Load this composite entrypoint with an explicitly selected existing virtual-N.
It requires the exact official dsh-cua RC2 package and activates its own official
configuration with enabled=true and blockSystemInput=true. No independent
desktop provider, helper, legacy phone tools or automatic consent. An existing
CUA registration or an invalid screen stops setup. A marker alone is not
proof: the live settings and service must be present and getCapabilities must
succeed through the registered tool before selecting a target. The handshake is lazy: before a trusted session exists there is no native
operation or grant prompt. Backend mismatch refuses tool use. Full upstream
bundle composition, boot diagnostics UI and on-device assembly remain untested.

Only virtual-only policy and an actual tree reader on the selected display
qualify. An online A11y tree can expose only the node actions it supports;
the returned element flags, not the RC2 protocol method list, say whether
invoke and setValue are usable. With A11y explicitly offline/disabled,
Shizuku can **read the tree only** when it reports installed, running,
granted, bound, functional, shell uid 2000, and snapshot capability for
this specific display as well as globally. Coordinates, focused-editor
input, other displays' capabilities and generic action names are not proof
of semantic node actions. Shell-only screenshots/actions are not exposed.
If both readers are absent or their facts are unknown, the handshake fails
before approval or execution. This isolated profile still registers the
official RC2 tool globally: that is **not** dynamic unload. A trusted host
lifecycle signal with reliable registration disposal is still needed before
considering default integration; do not bypass the trusted-session check to
poll capabilities. The approval names the entire virtual display, not a
particular application. No persisted grant is requested. The host's trusted
session and full-access checks, OS grants and Rust policy remain authoritative.
A selection is bound to the display epoch, generation, geometry, rotation,
reader and native policy revision. Observed loss drops the selection; after
reconnection re-handshake and select a fresh handle via official RC2. A
changed policy revision may conservatively require reselection even if the
display itself did not change. Native preflight checks the same revision
again before sending an operation. An optional expectedRevision in the
private Android frame further restricts this call: the shell compares the
revision in the prepared Rust plan and in the final Rust validateDispatch
result immediately before the adapter's Android operation. A missing/mismatched
revision, replay or fallback cannot supply a bound result. Legacy calls omit
the field and retain their previous behavior. Cancelling one call is not evidence
that a reader disconnected. This gate checks the host's observed state, not
an atomic transaction with subsequent Android OS changes. No operation is replayed.
getState reads complete compact native trees; invoke and string setValue use
one-shot native references. No raw coordinate input, keyboard injection,
shell, process launch, real-screen access, or retry on uncertainty.

## Repeatable checks

From plugins/dsh-android-phone-control on Node 24:

    npm ci --ignore-scripts
    npm run build
    cd cua-rc2
    npm ci --ignore-scripts
    npm test

The stage fixture loads the mobile YAML
patch, verifies its selected row and compiles that isolated plugin, then
mounts the module in real Cordis with the official RC2 registry. It checks
two start/stop cycles, missing dependencies, a misleading service marker,
wrong backend, and Android handshake. The private client's v1 framing runs
against a test Duplex instead of a real Android socket. The action tests
use a fixture socket client and human-answer stand-ins. No APK, real
device, live full DSH loader or OS consent dialog is exercised by these tests.

## Android PNG contract

The explicit RC2 provider now supports the official screenshot method when
the authorized virtual screen advertises screenshot support on A11y.
The method list describes protocol support; consult the current
permissions.screenRecording before use. The selected window and lease,
session, display generation and native capabilities are checked again.
The APK receives one screenshot operation with args {"format":"png"}.
Default {} and readRegion remain JPEG. No desktop schema changes.

The capture stays in the original Kotlin RGBA → Rust path. For unscaled
identity frames, PNG uses a stride-aware RGB conversion. Other frames use
the existing rotation, alpha and bounded resampling path. The PNG encoder
uses fast compression and a vertical filter. The 1600 pixel long-edge
limit, 1 MiB per image, cache lifetime and native authorization still apply.
If the lossless image is too large, the request explicitly fails. It does
not recapture, relabel JPEG, fall back to a different screen or increase
the IPC budget.

The bridge checks logical bounds separately from encoded pixel dimensions,
the receipt and call-derived image ID, digest, header and PNG chunk CRCs.
Official CUA owns image admission and model normalization. Its renderer
returns one image reference, not a path, inline base64 text or a second
legacy attachment. If the model needs a smaller image, RC2 may store a
normalized variant of the source. The test store simulates this case;
it does not prove a real model request or visible Android preview.

From native/phone-control-core, fetch locked dependencies and test:

    cargo test --locked
    cargo test --locked --offline --release --test vision_runtime paired_screenshot_codec_report -- --ignored --nocapture

After building the plugin as above, from its cua-rc2 directory:

    CUA_NATIVE_FIXTURE=1 npm test

The optional fixture generates synthetic padded RGBA in Rust, uses the
actual image cache and receipt, and delivers it through the provider
using the fixture socket and attachment store. Device acceptance and
evidence requirements are in scripts/android-cua-screenshot-bench/README.md.
The ignored release comparison measures only native frame processing;
both encoders can reject noisy content under the 1 MiB budget. Do not
count a rejected image as a successful latency or extrapolate host
results to Android hardware.

### Virtual window diagnostics

On a managed Shizuku snapshot, `ANDROID_VIRTUAL_WINDOW_LIST_EMPTY` means Android returned an explicitly empty accessibility-window list for the selected virtual display. It does not establish that the display has no pixels. An absent display entry, unreadable root or ambiguous selection is not an empty-list observation. Refresh the selected target rather than replaying an action. To provide a new owned window, manually use Phone Control → Virtual Screen Settings → Open test page, then select `virtual-1` again. A missing screenshot capability is reported separately and does not establish a missing system recording permission. This recovery does not launch third-party applications.
