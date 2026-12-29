# Android phone control provider · Harness 0.4.0-rc.1

The engine target is **dsh-v0.4.0-rc.1** (commit `a27af8b2726eccfcbdbffc1c79b5100248bb81bc`). Use the matching 0.4.0-rc.1 releases of `@deepseek-ai/dsh-agent-loop`, `@deepseek-ai/dsh-computer-use` and `@deepseek-ai/dsh-cua`. Keep the configuration values `managed-rc2` and `virtual-rc2` and the `cua-rc2` directory name. These identify profiles and paths independently of the engine version.

## Managed Android profile

The production entry `lib/android-cua-production.mjs` replaces the legacy model-tool entry. Its supervisor reads the private, content-free `cuaStatus` frame. With phone control enabled and a usable connector, it registers the official provider and prompt on the normal agent registry. Otherwise it releases both. Existing chats need no preset changes.

Verify the version-specific lifecycle refresh before the agent loop captures each tool step in the packaged build. A later hook cannot change an already captured declaration. Unavailable status must fail closed with ordinary chat tools intact. Concurrent captures share one outstanding status read and never cache a positive authorization. After transport failure only the idle observer retries, with bounded 1.5/3/5-second backoff. The initial check has an 1100 ms budget. While Cordis drains an admitted action, the old lease is inactive and the stale CUA declaration is masked. Cleanup completes before another provider registers. Unloading cannot cancel input already accepted by Android. Never replay it.

### Enable phone control

Open Settings → Phone control (设置 → 手机控制). On a fresh install, turn on Phone control (手机控制开关), choose Screen access (屏幕访问范围) and connect an authorized channel. The switch starts off. It preserves Android grants and the selected scope when turned off. The packaged `virtual-1` selector names the default virtual screen. It never overrides the user's scope.

On **Android 11 and later (API 30+)**, connect Accessibility or an authorized, verified Shizuku shell (UID 2000). An authorized Shizuku service can reconnect with bounded backoff.

| Screen access | Permitted selector | When CUA can prepare a missing virtual display |
| --- | --- | --- |
| Virtual only · 仅虚拟屏幕 (`virtual-only`, default) | `virtual-1` | Initial discovery or explicit selection |
| Real only · 仅真实屏幕 (`real-only`) | `real` (display 0) | Never |
| All screens · 全部开放 (`all`) | `virtual-1` and `real` separately | Explicit selection of `virtual-1` |

On **Android 9 and 10 (API 28/29)**, select Real only and enable Accessibility. All screens keeps the saved preference while CUA exposes only `real`. Virtual only or a Shizuku connection alone leaves CUA unavailable. Neither virtual displays nor screenshots are available through CUA on these releases.

Discovery grants no screen access. Each selector requires separate session consent, covering all visible apps on that screen. Re-select after changing target, scope, allocation, reader or connector. A tree is required for node actions. Without a usable tree, check screenshot and coordinate support independently. Node click, text replacement and PNG capture require their own measured capabilities on that same display. A shell coordinate or focused-text operation never proves node access. Read-only sessions require a new official one-time approval for each external action. Never replay a refused or unconfirmed action.

Read `android.scope` and `android.screens` from the raw `cua` tool's `getCapabilities` result. The official convenience API reports only cross-platform fields.

### Focused text on the selected screen

Check `android.typeText` and `android.paste` on the selected screen. Both insert plain text at the current cursor or replace the selection. The editor contents after insertion must fit in 8192 UTF-8 bytes. Line breaks stay literal. Android paste uses the supplied text directly and never reads, stores or changes the system clipboard. HTML is unsupported. Use `setValue` with a fresh node to replace an entire field.

Accessibility and compatible Shizuku shell services verify the focused application window, editor, original value and selection immediately before writing. A screenshot alone, an unfocused field, a password or an inaccessible custom editor cannot establish this evidence. After a refusal check focus on the same screen. An unknown receipt may mean text changed. Inspect the result without repeating the edit.

Virtual screens require API 30+ and a verified Shizuku shell. Without it, only Real only is shown. A saved virtual-only grant never widens to real. Initial preparation may show an app-owned sample window. It never starts an external app. The shell refreshes only capability metadata for the same allocation for up to 3.5 seconds after showing the window. The provider may wait up to 4 seconds for fresh facts on that initial preparation. Ordinary calls and existing empty displays skip the wait.

In the managed profile, choosing a package with getApp("real:com.example.app") or getApp("virtual-1:com.example.app") requests one launch through RC1 after authorization. A bare package requires a single permitted display. Access covers the selected screen. Virtual launches require a verified user launcher and reject tasks present on other displays. After launch, verify the foreground before taking action. Android Back targets the selected display. Home and Recents are for display 0 only. Use click, hold, scroll and drag (swipe) in the official tool. The host converts screenshot pixels or normalized coordinates to logical positions once.

### User-initiated recovery and diagnostics / 手动恢复与诊断

Open **Settings → Phone control → Virtual screen settings → Windows and apps** (设置 → 手机控制 → 虚拟屏设置 → 窗口与应用). A trusted page can request the native menu. It cannot pass a package, a display ID or an action. The Android dialog pins the existing managed allocation and access revision. No new model method or session authorization is created.

- **Restore starter / 恢复起始页** opens an owned presentation on that same allocation after a confirmed dismissal. An active, in-flight or indeterminate show cannot be repeated. **Open test page / 打开测试页** is the separate local text and click sample.
- **Choose an app / 选择应用** requires a connected, already authorized Shizuku shell (UID 2000). Only enabled, installed, non-system launchers for the same user with exported, unrestricted MAIN/LAUNCHER activities are eligible. The shell app and Shizuku manager are excluded. Confirm the component on the device. Existing sessions with permission for this display may see or control it. The shell rechecks the selected component, grant, scope and allocation, refuses an existing task on any other display, and sends one explicit display launch. A successful command exit alone does not confirm placement. The selected user's resumed task must be observed on the target, with no other display reporting that package. Only then may the local starter and test page close. A missing receipt or ambiguous placement blocks another launch of that package on this allocation. Check the screen manually. There is no move, force-stop, real-screen fallback or automatic retry.
- **Check tree and screenshots / 检查读树与截图** checks the selected display without taking a screenshot. Shizuku observation age is measured from the sample. No verified tree means its capture probe can be skipped. For missing capture support, check executable access, the unique SurfaceFlinger display token and the rate-limited DshCuaCapture stages (including timeout and shared memory). A fresh metadata check cannot reconstruct a previous failure. Accessibility capture requires service screenshot capability. Android may still reject secure windows or rate-limit a request. A false screenRecording flag alone never establishes missing screen-recording consent.
- Refresh capabilities and explicitly reselect `virtual-1` for a fresh handle. Verify the expected window before interacting. Only ANDROID_VIRTUAL_WINDOW_LIST_EMPTY confirms an empty accessibility-window list at read time, after the allocation was checked again. This receipt invalidates the old handle immediately. It says nothing about pixels. A missing root, ambiguous window, read timeout, unavailable channel, expired handle or revoked session grant supplies no such evidence.

**Channel health / 通道健康**. In the visible phone control panel, Shizuku status refreshes every 2 seconds and Accessibility every 3 seconds. The managed native display observer normally waits 10 seconds between checks. The system switch, `a11y.online` and `shizuku.bound` are independent observations. Capability operations are policy candidates at observation time. Always check the exact reader, display, current permission and actual call receipt.

Open **Accessibility channel → Accessibility settings and diagnostics → Check channel health** (无障碍通道 → 无障碍设置与诊断 → 检查通道状态). With phone control enabled and an existing authorized shell, this explicitly checks the current user's exact service in Android's Crashed services list. A matching observation can be shown for 30 seconds while switch and binding stay consistent. The last positive observation time is retained locally. The OS app process exit reason, when available, is separate evidence and cannot identify the failing service. An unreadable list or missing teardown record leaves the cause unknown. A restricted settings denial requires independent app-op evidence. Use the system settings shortcut to review the service manually. Diagnostic checks never change Android grants, flip switches or force a rebind.

### On-device acceptance checklist

1. On a fresh install, verify that the master switch is off and Virtual only is selected. Enable phone control and connect an eligible channel. In an ordinary session, check for one official `cua` registration and no legacy phone tools.
2. On API 30+, select `virtual-1` in Virtual only. Use Virtual screen settings → Windows and apps → Open test page (虚拟屏设置 → 窗口与应用 → 打开测试页) if needed. In Real only, select `real` and verify that no virtual display is allocated. In All screens, verify that discovery alone does not create a missing display. Select each target in turn. Refusing one screen must leave the other screen's permission unchanged.
3. Check the selected screen's tree, click a harmless test button once and read the result. Replace text once and verify it. Where capture is available, check the model image and preview from the same call. On API 30+, repeat with Accessibility alone, Shizuku alone and both connectors. Expect refusal for unsupported operations.
4. On API 28/29, verify that Virtual only stays unavailable. With Accessibility connected, test Real only and All screens. Both must expose only `real`. Check that virtual preparation and screenshot capture stay unavailable and that Shizuku alone cannot keep the tool loaded.
5. In the same conversation, change scope, revoke a connector or disable the master. Old handles must become unusable. With the last eligible connector gone or the master off, the next step must omit `cua` without restarting the engine. Reconnect and re-select before another call. Check again after a minute outside settings.
6. Upgrade a stock code93 installation and verify the existing scope and ordinary session. Check that an explicitly disabled phone plugin remains disabled and a custom mount stays intact. See the [profile and preset migration rules](../../../docs/AGENTS/PERSISTENT-DATA.md).
7. With Shizuku alone in Virtual only, confirm the starter has no close button. Launch a user app and check that the starter closes only after confirmed placement. Exit the app and refresh. Check the exact empty-list receipt separately from an unverified reader. Use native Restore starter, refresh and reselect. Confirm an eligible app and check its window with a new handle. Try an unsupported app, an app running on another display and a stale choice after replacing the display. Verify no redispatch or automatic screen switch.
8. Use different harmless content on each screen. Verify the same call's preview and model image show only the selected virtual display. Check loss and recovery of capture capability. Test both orientations, both UI languages, a disconnected service, and available versus unavailable crash evidence. Record hardware results independently of fixtures.

## Isolated diagnostic profile

The earlier code 91 rehearsal used a detached input tree. Keep any isolated staging work in a disposable tree with the exact current engine target and a clean test profile. Run the staging script only on prepared inputs before plugin compilation. Do not use this diagnostic tree for release. Select the explicit `virtual-rc2` profile, disable inherited desktop registrations and verify that only one official provider owns the registry. Existing phone plugin profiles are preserved during snapshot refresh.

Load this composite entrypoint with an explicitly selected existing virtual-N.
It requires the official dsh-cua 0.4.0-rc.1 package and activates its own official
configuration with enabled=true and blockSystemInput=true. No independent
desktop provider, helper, legacy phone tools or automatic consent. An existing
CUA registration or an invalid screen stops setup. A marker alone is not
proof: the live settings and service must be present and getCapabilities must
succeed through the registered tool before selecting a target. The handshake is lazy: before a trusted session exists there is no native
operation or grant prompt. Backend mismatch refuses tool use. Full upstream
bundle composition, boot diagnostics UI and on-device assembly remain untested.

Only virtual-only policy and an actual tree reader on the selected display
qualify. An online A11y tree can expose only the node actions it supports;
the returned element flags, not the protocol method list, say whether
invoke and setValue are usable. With A11y explicitly offline/disabled,
Shizuku can **read the tree only** when it reports installed, running,
granted, bound, functional, shell uid 2000, and snapshot capability for
this specific display as well as globally. Coordinates, focused-editor
input, other displays' capabilities and generic action names are not proof
of semantic node actions. Shell-only screenshots/actions are not exposed.
If both readers are absent or their facts are unknown, the handshake fails
before approval or execution. This isolated profile still registers the
official tool globally. A trusted host
lifecycle signal with reliable registration disposal is still needed before
considering default integration; do not bypass the trusted-session check to
poll capabilities. The approval names the entire virtual display, not a
particular application. No persisted grant is requested. The host's trusted
session and full-access checks, OS grants and Rust policy remain authoritative.
A selection is bound to the display epoch, generation, geometry, rotation,
reader and native policy revision. Observed loss drops the selection; after
reconnection re-handshake and select a fresh handle via official CUA. A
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

Use the engine's supported Node range (^24.22.3 or >=26.13.1). From plugins/dsh-android-phone-control run

    npm ci --ignore-scripts
    npm run build
    cd cua-rc2
    npm ci --ignore-scripts
    npm test

The stage fixture loads the mobile YAML
patch, verifies its selected row and compiles that isolated plugin, then
mounts the module in real Cordis with the official CUA registry. It checks
two start/stop cycles, missing dependencies, a misleading service marker,
wrong backend, and Android handshake. The private client's v1 framing runs
against a test Duplex instead of a real Android socket. The action tests
use a fixture socket client and human-answer stand-ins. No APK, real
device, live full DSH loader or OS consent dialog is exercised by these tests.

## Android PNG contract

The isolated provider supports the official screenshot method when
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
legacy attachment. If the model needs a smaller image, CUA may store a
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
