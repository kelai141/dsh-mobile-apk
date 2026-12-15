# Android CUA screenshot acceptance

This is a host-side toolset, not an Android instrumented run or APK benchmark.
Run self-tests: `python3 -m unittest -v`.

## Timings from the real APK
Use a current candidate with a debug-only timing hook using Android's monotonic clock.
Use a consenting test device, synthetic fixture and authorized target display. Do not
keep real screenshots in logs. Use the same build, device, fixture, resolution and
capture backend across formats; partition by ABI, device and backend rather than pooling.
Include a dense text/form screen and a mixed-content screen in separate runs. Alternate
JPEG→PNG and PNG→JPEG, use at least 20 pairs per cold/warm category, define cold as
the first capture after a fresh app or session under the same conditions, and predefine
warm-up separately. Keep the first result, including refusal, timeout and abort.
Record APK SHA, commit, device, Android version, backend, dimensions, fixture and order
in accompanying lab metadata. Export one JSON object per trial:
```json
{"mode":"warm","pair":1,"format":"png","ok":true,"width":240,"height":480,"bytes":12345,"capture_ns":20000000,"encode_ns":5000000,"total_ns":32000000}
```
For failures include mode, pair, format, ok=false and a reason; no image bytes.
Timings must measure disjoint native capture/encode intervals and total across both.
Only compare same-size successful pairs; any negative result is still counted.
Analyze each fixture separately: `python3 screenshot_bench.py native-timing.jsonl`.
The script compares median pair delta, overall median, p90 and success counts;
a passing run is observed parity on that device/configuration only.
Measure user-visible delivery separately from these native Kotlin intervals.

On Android API 29+ the debug APK emits app-only trace slices, without screen data.
Capture one serial trial per trace, with no other screenshot operation running:
```bash
python3 record_android_trace -s "$SERIAL" -o trial.pftrace -t 15s -a com.dsharnessmobile.shell
# In parallel: dispatch exactly one screenshot using the authorized real APK test client.
trace_processor query trial.pftrace "SELECT name, ts, dur FROM slice WHERE name GLOB 'dsh-screenshot-*'" > slices.csv
python3 screenshot_trace_row.py receipt.json slices.csv >> native-timing.jsonl
```
Use [Perfetto's app-trace instructions](https://perfetto.dev/docs/getting-started/atrace)
and [command-line analysis guide](https://perfetto.dev/docs/getting-started/command-line-analysis).
The receipt records mode, pair, format, success, dimensions and size; the exporter
obtains timings and actual backend from validated, non-overlapping app slices. If the
real request failed, log that failure even if no trace is available. Treat a success
with no trace, overlapping requests or fallback between backends as missing comparable
timing evidence, not as a clean passing pair. Compare end-to-end tool delivery separately.

## Screenshot delivery
On a synthetic target, issue one real CUA screenshot through DSH. Correlate its native
capture event with the tool output, actual outgoing image content at a local test
model endpoint, and the original attachment displayed in the conversation (not its thumbnail).
Compare the final CUA tool payload after official image preparation, not the
raw PNG returned by the Android bridge. Log raw image dimensions and digest
separately if diagnosing official normalization. Export actual bytes observed
at each boundary, not three copies taken from the tool response.
Also test revoked authorization and protected content: no capture or image leakage.
```json
{
  "capture_count": 1,
  "capture_id": "fixture-capture-1",
  "tool":    {"capture_id":"fixture-capture-1","mime":"image/png","file":"tool.png"},
  "model":   {"capture_id":"fixture-capture-1","mime":"image/png","file":"model.png"},
  "preview": {"capture_id":"fixture-capture-1","mime":"image/png","file":"preview.png"}
}
```
Run `python3 verify_screenshot_delivery.py delivery.json`. It validates the PNG
container, dimensions and same bytes at all three boundaries. Also open the preview
and give the test model a readable synthetic screen marker; byte equality alone
does not prove decodability, content quality or actual display.
