# Android virtual display provider · RC2 integration candidate

Stacked on #2054. Not wired into a shipping profile or install manifest.
The package must be staged next to the compiled phone-control lib, not installed
as a standalone npm package. The current APK and legacy registrations stay as-is.
Do not enable both entrypoints. This branch has no benchmark implementation.

## Contract for the future isolated profile

Load this composite entrypoint with an explicitly selected existing virtual-N.
It requires the exact official dsh-cua RC2 package and activates its own official
configuration with enabled=true and blockSystemInput=true. No independent
desktop provider, helper, legacy phone tools or automatic consent. An existing
CUA registration or an invalid screen stops setup. A marker alone is not
proof: the live settings and service must be present and getCapabilities must
succeed through the registered tool before selecting a target. Real APK profile
selection, forced-load packaging and startup failure UI remain to be integrated.

Only virtual-only policy and an accessible display advertising all three native
operations qualify. The approval names the entire virtual display, not a
particular application. No persisted grant is requested. The host's trusted
session and full-access checks, OS grants and Rust policy remain authoritative.
A selection is bound to the display epoch, generation, geometry and rotation.
getState reads complete compact native trees; invoke and string setValue use
one-shot native references. No raw coordinates, screenshot, keyboard injection,
shell, process launch, real-screen access, or retry on uncertainty.

## Repeatable checks

From plugins/dsh-android-phone-control on Node 24:

    npm ci --ignore-scripts
    npm run build
    cd cua-rc2
    npm ci --ignore-scripts
    npm test

Five tests passed on cloud Linux. The rebuild after workspace reset compiled
the bridge and client subset of the pinned source. Real Cordis waterfall,
official tool, authorization, NativeClient and APK JS bridge; registries,
answers, and socket client are fixtures. The device, real profile loader,
Rust execution, WebView, APK build and grant dialogs have not been verified.

## Screenshot decision still open

RC2 NativeScreenshotResult only admits image/png. Existing Rust vision emits a
bounded JPEG, and its cache, receipt and TS delivery assume that actual MIME.
No image conversion or schema change is included here. Options for review:

1. An Android-only, version-pinned RC2 native ingress change accepting genuine
   JPEG after validating bytes, digest, MIME, dimensions, window and lease.
   Gate on the trusted host-selected provider, never a model-supplied platform.
   Keep macOS and Windows PNG-only. Require a single attachment and check the
   exact delivered model image against its capture and coordinate transform. Pass the original bytes to
   official image admission once, not through the legacy attachment save
   first. Check both bundled runtime and schema/type copies, and measure
   actual model-request resizing, encoding and attachment writes.
2. A negotiated native PNG output from the same original RGB buffer, never
   JPEG-to-PNG. Requires an explicit typed receipt/cache path and bounded
   encoding with refusal or deliberate scaling plus coordinate checks if
   over budget. Not an alias or MIME-only substitution.

Illustrative CPU sample only: cloud Pillow 13.0.0, RGB 720x1280, one warmup,
median of five fresh BytesIO encodes. For horizontal bands (RGB 18,39,42 for
the first six rows of each 72, otherwise 40,39,42), JPEG quality 80 was
23,406 bytes / 1.74 ms vs PNG 5,621 / 13.05 ms. For Random(42).randbytes
RGB, JPEG was 615,911 / 4.48 ms vs PNG 2,769,995 / 103.99 ms. These extremes
illustrate content dependence and the 1 MiB risk, not Android performance.
Repeat with Rust on authorized test screens before deciding.
