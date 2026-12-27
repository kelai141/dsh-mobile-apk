// Local only. Run from a full checkout after build-managed-cua-local.sh.
// node scripts/source-build/check-harness-adoption-collect.mjs --build-dir <run/out> [--device-dir <x86_64>] [--check]
// The input directory and raw device logs stay outside Git. --check replays
// collection against the same local artifacts without writing evidence.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { validateBundle } from '../verify-plugin-compat-evidence.mjs'
import { compareDevicePair } from './check-harness-adoption.mjs'
import { ABIS, BASE, EVIDENCE, NEXT, OLD, PLAN, apkName, checkDevices, checkProof, checkSource,
  hash, inputs, metadata, root, verifyBuilds } from './check-harness-adoption-code95.mjs'

// Re-read each APK locally. The PR verifier checks only the resulting metadata
// and pins; keep the binaries available for independent replay.
const inspectApk = String.raw`
from hashlib import file_digest
from pathlib import Path
from zipfile import ZipFile
import json, os, re, runpy, shutil, subprocess, sys, tarfile

scripts = Path("scripts/source-build")
sys.path.insert(0, str(scripts.resolve()))
verify = runpy.run_path(str(scripts / "verify-rc1-apk.py"))
require = verify["require"]
apk = Path(sys.argv[1])
proof = json.load(sys.stdin)
abi = proof["abi"]
pin = verify["candidate_lock"](proof["version"])
require(verify["digest"](apk) == proof["apkSha256"], "APK SHA-256 mismatch")
tools = Path(os.environ.get("ANDROID_HOME", "")) / "build-tools"
sdk = [p for p in tools.glob("*/aapt2.exe" if os.name == "nt" else "*/aapt2")
       if re.fullmatch(r"\d+\.\d+\.\d+", p.parent.name)]
aapt = max(sdk, key=lambda p: tuple(map(int, p.parent.name.split(".")))) if sdk else shutil.which("aapt2")
require(aapt, "set ANDROID_HOME or put aapt2 on PATH")
identity = verify["check_manifest"](subprocess.check_output([aapt, "dump", "badging", apk], text=True), local_cua=True)
require(identity == (proof["versionCode"], proof["versionName"]), "wrong local APK identity")
verify["check_managed_manifest"](subprocess.check_output(
    [aapt, "dump", "xmltree", "--file", "AndroidManifest.xml", apk], text=True))
with ZipFile(apk) as z:
    def unique(name):
        require(z.namelist().count(name) == 1, "missing/duplicate APK asset " + name)
        return z.getinfo(name)
    require(verify["check_native"](z, abi, pin["bionilux"]) == proof["native"], "native inventory differs")
    for name, expected in proof["licenseAssets"].items():
        with z.open(unique(name)) as stream:
            require(file_digest(stream, "sha256").hexdigest() == expected, "license drift " + name)
    for name, expected in pin["runtimeAssets"].items():
        with z.open(unique("assets/patched/" + name + "-index.js")) as stream:
            require(file_digest(stream, "sha256").hexdigest() == expected, "runtime drift " + name)
    snapshot = unique("assets/snapshot.tar.xz")
    with z.open(snapshot) as raw:
        digest = file_digest(raw, "sha256").hexdigest()
    hard = json.loads(z.read(unique("assets/plugin-hard-manifest.json")))
    require(hard["schema"] == 2 and hard["complete"] is True and hard["fingerprint"] == digest
            and z.read(unique("assets/snapshot.sha256")).decode().strip() == digest, "snapshot fingerprint drift")
    require(hard["harness"] == {key: pin[key] for key in ("version", "commit", "lockSha256", "packagesSha256")}
            and hard["androidNode"] == {"abi": abi, "sha256": proof["node"]["runtime"]["usr/bin/node"]},
            "unbound hard manifest")
    with z.open(snapshot) as raw, tarfile.open(fileobj=raw, mode="r|xz") as tar:
        expected = {path: row["replayed"] for path, row in proof["engineAssetReplay"].items()}
        engine = verify["check_engine"](tar, abi, pin["version"], expected, "virtual-1",
                                        False, True, proof["engine"]["androidCua"]["compiled"])
        require(engine == proof["engine"], "engine proof differs from embedded snapshot")
    node = runpy.run_path(str(scripts / "android_node_candidate.py"))
    measured = dict(proof["node"])
    with z.open(snapshot) as raw:
        node["verify"](raw, abi, measured)
    require(measured == proof["node"], "Node runtime proof drift")
print(json.dumps(dict(apkBytes=apk.stat().st_size, snapshotBytes=snapshot.file_size, snapshotSha256=digest)))
`

function evidenceRef(dir, name) {
  if (name.startsWith('sha256:')) return name
  const file = realpathSync(resolve(dir, name))
  const rel = relative(realpathSync(dir), file)
  assert(rel && !isAbsolute(rel) && !rel.startsWith('..' + sep) && statSync(file).isFile(), 'expected a local device record')
  const bytes = readFileSync(file)
  assert(bytes.length, 'empty device record')
  return 'sha256:' + hash(bytes)
}

// Keep only the documented identity and comparison fields. Never serialize
// screenshots, log content, raw device paths or arbitrary adapter details.
export function sanitizeDevice(dir, side) {
  const bundle = JSON.parse(readFileSync(join(dir, side + '.json')))
  assert.deepEqual(validateBundle(bundle, side), [], 'invalid ' + side + ' device evidence')
  const { apk, upstream, environment: env } = bundle
  assert(!bundle.skipped && !bundle.samples.some(sample => sample.skipped), 'skipped device sample')
  assert.equal(bundle.side, side)
  assert.equal(upstream.commit, side === 'baseline' ? OLD : NEXT)
  assert.equal(env.testPlanSha256, PLAN)
  const clean = {
    schema: bundle.schema, side, label: 'x86_64 ' + side,
    upstream: { repo: upstream.repo, commit: upstream.commit, baseline: upstream.baseline },
    apk: { abi: apk.abi, versionName: apk.versionName, versionCode: apk.versionCode,
      apkSha256: apk.apkSha256, snapshotFingerprint: apk.snapshotFingerprint },
    environment: { androidApi: env.androidApi, webviewVersion: env.webviewVersion, emulator: env.emulator,
      deviceModel: env.deviceModel, androidBuild: env.androidBuild, devicePrimaryAbi: env.devicePrimaryAbi,
      testPlanSha256: env.testPlanSha256 },
    samples: bundle.samples.map(({ id, plugin, config, cases }) => ({
      id, plugin: { name: plugin.name, version: plugin.version, artifactSha256: plugin.artifactSha256 },
      config: { patchSha256: config.patchSha256, settingsSha256: config.settingsSha256 },
      cases: cases.map(item => {
        assert(!item.skipped && ['pass', 'fail'].includes(item.status), 'not measured: ' + item.id)
        return { id: item.id, kind: item.kind, status: item.status,
          ...(item.status === 'fail' ? { failureKey: item.failureKey } : {}),
          evidence: item.evidence.map(name => evidenceRef(dir, name)) }
      }),
    })),
  }
  assert(!/(?:[A-Za-z]:[\\/]|\/(?:Users|home|mnt|tmp|root)\/|PRIVATE KEY)/i.test(JSON.stringify(clean)),
    'private path or key in device evidence')
  return clean
}

function main() {
  const { values } = parseArgs({ options: {
    'build-dir': { type: 'string' }, 'device-dir': { type: 'string' }, 'evidence-root': { type: 'string' },
    check: { type: 'boolean' },
  } })
  assert(values['build-dir'], 'pass --build-dir <managed-local95.../out> [--device-dir <x86_64>] [--check]')
  const dest = resolve(values['evidence-root'] ?? join(root, EVIDENCE), NEXT)
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const ctx = inputs(head)
  const files = new Map()
  for (const abi of ABIS) {
    const dir = resolve(values['build-dir'], abi)
    const proof = JSON.parse(readFileSync(join(dir, 'rc1-proof.json')))
    checkProof(proof, abi, ctx)
    checkSource(proof.source, head)
    assert.equal(readFileSync(join(dir, 'SHA256SUMS'), 'utf8').trimEnd(), proof.apkSha256 + '  ' + apkName(abi),
      'wrong ' + abi + ' producer SHA256SUMS')
    const measured = JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3',
      ['-B', '-c', inspectApk, join(dir, apkName(abi))],
      { cwd: root, input: JSON.stringify(proof), stdio: ['pipe', 'pipe', 'inherit'] }))
    for (const [name, bytes] of Object.entries(metadata(proof, measured, ctx))) files.set(abi + '/apk-proof/' + name, bytes)
  }
  const builds = verifyBuilds(name => files.get(name), ctx)
  if (values['device-dir']) {
    const pair = ['baseline', 'candidate'].map(side => sanitizeDevice(values['device-dir'], side))
    const plan = execFileSync('git', ['show', BASE + ':scripts/plugin-test-samples.json'], { cwd: root })
    assert.equal(hash(plan), PLAN)
    compareDevicePair('x86_64', pair, JSON.parse(plan), PLAN, {
      schemaVersion: 1, decision: 'requires-validation',
      baseline: { commit: OLD, version: '0.3.0-rc.2' }, candidate: { commit: NEXT, version: '0.4.0-rc.1' },
    })
    checkDevices(pair, builds)
    for (const bundle of pair) files.set('x86_64/' + bundle.side + '.json', Buffer.from(JSON.stringify(bundle, null, 2) + '\n'))
  }
  for (const [name, bytes] of files) {
    const path = join(dest, name)
    if (values.check || existsSync(path)) assert(readFileSync(path).equals(bytes), 'evidence differs: ' + name)
  }
  if (!values.check) for (const [name, bytes] of files) {
    const path = join(dest, name)
    mkdirSync(dirname(path), { recursive: true })
    if (!existsSync(path)) writeFileSync(path, bytes, { flag: 'wx' })
  }
  console.log(JSON.stringify({ builds, metadata: [...files.keys()], devices: values['device-dir'] ? 'x86_64' : 'not collected' }, null, 2))
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) main()
