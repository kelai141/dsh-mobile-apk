# Disposable Android CUA comparison · NEVER MERGE

Branch: experiment/android-cua-comparison-never-merge. No release, APK change,
production imports, main PR or cherry-picks. Start production separately from
main. Baseline 3463ed9763a636e60d138fab264a486a2659fe57.

## Reproduce (Node 24, from repository root)

    (cd plugins/dsh-android-phone-control && npm ci --ignore-scripts && npm run build)
    cd experiments/android-cua-comparison
    npm ci --ignore-scripts
    npm test

No Android device, grant, model, live app, shell endpoint, or desktop helper is
used. The legacy plugin is built with its own unchanged development lock, not
a simulation of the full RC2 APK dependency graph.

## Cloud result, Linux / Node 24.24.0: 4 passed

1. Real Cordis 4.2.0 Context, official RC2 apply and installCua, test registries
   for tools, prompt and computerUse. The official object API calls the registered
   cua tool and passes through its NativeClient to a private in-memory JSONL
   capabilities peer. No desktop platform identity. The peer refuses all other
   requests. In a fresh Context, even disabled configuration exposed a true
   cuaEnabled marker; the explicit settings.enabled.get() check rejects it.
2. Separately, after that handshake, compare object dispatch with legacy tools
   against one fixture implementation of the APK bridge. Both execute the real
   plugin registration and JPEG delivery, with fixture attachment storage. This
   is not raw cua tool execution for actions: app selection, window, focus and
   attachment path are test doubles, not an implementation of OS authorization.
   Per round: one 633-byte JPEG (844 base64 characters), one attachment save,
   two state observations, one tap, one text insertion and exact Unicode readback.
   No extra transcode in this object binding. This is not zero-copy: the existing
   base64 boundary and digest validation remain. Neither actual codec nor
   storage costs are measured.
3. Range, denial and ambiguous-write fixtures for both paths; wrong target,
   changed dimensions, epoch and generation reject old object references. No
   automatic replay. Synthetic leases do not prove native atomicity.
4. The real RC2 NativeScreenshotResult rejects the same JPEG on MIME alone:
   the native provider input requires PNG. Relabelling the bytes is invalid.

One sample of 100 sequential rounds after 10 warmups, excluding object binding:
legacy median/p95 0.274/3.337 ms; object 0.568/4.815 ms. Process RSS changed
by +23,977,984 and +217,088 bytes respectively across those batches, including
fixture setup. Shared process, fixed order, allocation and GC effects make
RSS deltas unsuitable for ranking. No device latency or memory claims.

## Production exit criteria (not satisfied here)

- Force the official plugin in the replacement variant. Test the actual applied
  setting, provider, service, tool, Android channel and authorized attachment and
  action round trip. Disabled, missing or stale must not expose a second writer.
- Bind the session and authorized app/window to native scope, epoch, generation
  and logical geometry; enforce them again at execution, including between
  observation and typing. Reject ambiguous focus and unrepresentable gestures.
  Native policy and OS consent remain authoritative, with no implicit fallback.
- Measure a single native PNG encode from the original capture versus an
  explicitly supported JPEG admission extension. Avoid JPEG-to-PNG transcoding
  and duplicate saves. Retain actual pixel-to-screen mapping after scaling.
- Run Android virtual-screen and physical test-app comparisons with real
  permission loss, lifecycle races, compressed image sizes, native/JS PSS,
  end-to-end latency and UI attachment visibility before retiring legacy tools.
