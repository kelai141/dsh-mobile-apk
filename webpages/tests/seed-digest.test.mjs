// issue #1394：离线 seed 的 sha256 从不与 MANIFEST 交叉校验，却以「校验值」身份渲染。
//
// 修法三态：verified / unverified(旧 seed 无 manifestSha256、拉不到 MANIFEST、seed 不自洽) /
// mismatch(能证明不一致)。核心指控是「未验证却当已校验展示」，所以判据必须能区分这三态。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  apkDigestFromManifest, classifySeedDigest, digestStateKey, seedConsistency,
} from '../src/assets/digest.js'

const D1 = 'a'.repeat(64)
const D2 = 'b'.repeat(64)
const MANIFEST = [
  D1 + '  apk/app-arm64.apk  1000',
  D2 + '  apk/app-x86_64.apk  2000',
  '',
].join('\n')

/** 一份正常的 seed：摘要与 manifest 一致，且带 manifestSha256。 */
function goodSeed(over = {}) {
  return {
    tag: 'v1',
    publishedAt: '2026-01-01T00:00:00Z',
    generatedAt: '2026-01-01T01:00:00Z',
    assets: [{ name: 'app-arm64.apk', size: 1000 }, { name: 'app-x86_64.apk', size: 2000 }],
    sha256: { arm64: D1, x86_64: D2 },
    manifestSha256: 'c'.repeat(64),
    ...over,
  }
}

const pickApk = (tag, abi, assets) => {
  const want = abi === 'arm64' ? 'app-arm64.apk' : 'app-x86_64.apk'
  return assets.some((a) => a.name === want) ? want : null
}

test('#1394 正常：manifest 摘要与逐条摘要都对上 -> verified', () => {
  const seed = goodSeed()
  const state = classifySeedDigest({
    manifestSha256: seed.manifestSha256,
    computedManifestSha256: seed.manifestSha256,
    seedDigest: seed.sha256.arm64,
    manifestDigest: apkDigestFromManifest(MANIFEST, 'app-arm64.apk'),
    consistency: seedConsistency(seed, pickApk),
  })
  assert.equal(state, 'verified')
})

test('#1394 删掉 manifestSha256（旧 seed）-> unverified，不得判失败也不得算已校验', () => {
  const seed = goodSeed({ manifestSha256: undefined })
  const state = classifySeedDigest({
    manifestSha256: seed.manifestSha256,
    computedManifestSha256: 'c'.repeat(64),
    seedDigest: seed.sha256.arm64,
    manifestDigest: apkDigestFromManifest(MANIFEST, 'app-arm64.apk'),
    consistency: seedConsistency(seed, pickApk),
  })
  assert.equal(state, 'unverified', '旧 seed 缺字段必须落到「未验证」，不是失败')
})

test('#1394 手改一条摘要 -> mismatch（manifest 没变，seed 的 sha256 被改过）', () => {
  const seed = goodSeed({ sha256: { arm64: 'd'.repeat(64), x86_64: D2 } })
  const state = classifySeedDigest({
    manifestSha256: seed.manifestSha256,
    computedManifestSha256: seed.manifestSha256,
    seedDigest: seed.sha256.arm64,
    manifestDigest: apkDigestFromManifest(MANIFEST, 'app-arm64.apk'),
    consistency: seedConsistency(seed, pickApk),
  })
  assert.equal(state, 'mismatch')
})

test('#1394 manifest 本身被换掉（摘要对不上）-> mismatch', () => {
  const state = classifySeedDigest({
    manifestSha256: 'c'.repeat(64),
    computedManifestSha256: 'e'.repeat(64),
    seedDigest: D1,
    manifestDigest: D1,
    consistency: [],
  })
  assert.equal(state, 'mismatch')
})

test('#1394 拉不到 MANIFEST / 环境无 subtle -> unverified（不是 mismatch）', () => {
  const seed = goodSeed()
  assert.equal(classifySeedDigest({
    manifestSha256: seed.manifestSha256,
    computedManifestSha256: '',
    seedDigest: D1,
    manifestDigest: null,
    consistency: [],
  }), 'unverified')
})

test('#1394 辅修：摘要指向不存在的资产 / 发布时间晚于生成时间 -> 压到 unverified', () => {
  const orphan = goodSeed({ assets: [{ name: 'app-x86_64.apk', size: 2000 }] })
  assert.deepEqual(seedConsistency(orphan, pickApk), ['digest-without-asset:arm64'])
  assert.equal(classifySeedDigest({
    manifestSha256: 'c'.repeat(64),
    computedManifestSha256: 'c'.repeat(64),
    seedDigest: D1,
    manifestDigest: D1,
    consistency: seedConsistency(orphan, pickApk),
  }), 'unverified', 'seed 自身矛盾时不得判成 verified')

  const skewed = goodSeed({ publishedAt: '2026-01-02T00:00:00Z', generatedAt: '2026-01-01T00:00:00Z' })
  assert.deepEqual(seedConsistency(skewed, pickApk), ['published-after-generated'])
})

test('#1394 apkDigestFromManifest：只认唯一且格式合法的条目', () => {
  assert.equal(apkDigestFromManifest(MANIFEST, 'app-arm64.apk'), D1)
  assert.equal(apkDigestFromManifest(MANIFEST, 'apk/app-arm64.apk'), D1)
  assert.equal(apkDigestFromManifest(MANIFEST, 'missing.apk'), null)
  // 重复条目必须拒绝（不唯一就没有确定值）
  assert.equal(apkDigestFromManifest(MANIFEST + D2 + '  apk/app-arm64.apk  1000\n', 'app-arm64.apk'), null)
  assert.equal(apkDigestFromManifest('', 'app-arm64.apk'), null)
})

test('#1394 页面不得把未验证说成已校验：文案键必须分三态', () => {
  assert.equal(digestStateKey('verified'), 'digestVerified')
  assert.equal(digestStateKey('mismatch'), 'digestMismatch')
  assert.equal(digestStateKey('unverified'), 'digestUnverified')
  assert.equal(digestStateKey(undefined), 'digestUnverified', '未知状态必须按未验证处理')
  assert.notEqual(digestStateKey('unverified'), digestStateKey('verified'))
})

test('#1394 页面渲染与校验真的接上了（源码契约）', () => {
  const app = readFileSync(new URL('../src/assets/app.js', import.meta.url), 'utf8')
  assert.match(app, /digestStateKey\(state\.digestState\)/, 'SHA-256 行必须带三态标签')
  assert.match(app, /async function verifySeedDigest\(\)/, '必须有校验函数')
  assert.match(app, /classifySeedDigest\(\{/, '必须走 classifySeedDigest 判据')
  assert.match(app, /manifestUrl\(state\.current, data\.tag\)/, '必须按 data.tag 拉当前线路的 MANIFEST（与 seed 同口径）')
  assert.doesNotMatch(app, /probeUrl\(state\.current\)\s*\+\s*'\?dsh/, '不得用 latest 的 MANIFEST 核 tag 的摘要')
})

function runAppScenario(scriptBody) {
  const scratch = mkdtempSync(join(tmpdir(), 'pages-digest-'))
  try {
    const runner = join(scratch, 'scenario.mjs')
    const appUrl = pathToFileURL(fileURLToPath(new URL('../src/assets/app.js', import.meta.url))).href
    const manifestText = [
      `${D1}  apk/dsh-mobile-apk-v1.0.0-arm64.apk  1000`,
      `${D2}  apk/dsh-mobile-apk-v1.0.0-x86_64.apk  2000`,
      '',
    ].join('\n')
    const manifestSha256 = createHash('sha256').update(manifestText, 'utf8').digest('hex')
    writeFileSync(runner, `
import assert from 'node:assert/strict';
const APP_URL = ${JSON.stringify(appUrl)};
const D1 = ${JSON.stringify(D1)};
const D2 = ${JSON.stringify(D2)};
const MANIFEST_TEXT = ${JSON.stringify(manifestText)};
const MANIFEST_SHA256 = ${JSON.stringify(manifestSha256)};
const ASSETS = [
  { name: 'dsh-mobile-apk-v1.0.0-arm64.apk', size: 1000 },
  { name: 'dsh-mobile-apk-v1.0.0-x86_64.apk', size: 2000 },
];
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 10)); };
function setupDom(release, nav) {
  const nodes = new Map();
  let abiLinks = [];
  const makeNode = () => ({
    textContent: '', _html: '', dataset: {}, children: [],
    get innerHTML() { return this._html; },
    set innerHTML(v) {
      this._html = v;
      abiLinks = [...v.matchAll(/<a[^>]*data-abi="([^"]+)"[^>]*>/g)].map(m => ({
        dataset: { abi: m[1] }, href: '',
        addEventListener(type, cb) { this[type] = cb; },
      }));
    },
    setAttribute(name, value) { this[name] = value; },
    appendChild(child) { this.children.push(child); },
    querySelectorAll(sel) { return sel === 'a[data-abi]' ? abiLinks : []; },
    querySelector() { return null; },
    addEventListener(type, cb) { this[type] = cb; },
  });
  const get = id => { if (!nodes.has(id)) nodes.set(id, makeNode()); return nodes.get(id); };
  get('release-data').textContent = JSON.stringify(release);
  globalThis.document = {
    head: {},
    documentElement: {},
    querySelectorAll: () => [],
    getElementById: get,
    createElement: makeNode,
  };
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN', ...nav }, configurable: true });
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  return { get, abiLinks: () => abiLinks, html: () => get('dl-body').innerHTML };
}
${scriptBody}
`)
    const result = spawnSync(process.execPath, [runner], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stdout + result.stderr)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

test('switching ABI re-verifies digest instead of carrying verified status onto a tampered ABI', () => {
  runAppScenario(`
const tamperedX86 = 'f'.repeat(64);
const env = setupDom({
  tag: 'v1.0.0', assets: ASSETS, manifestSha256: MANIFEST_SHA256,
  sha256: { arm64: D1, x86_64: tamperedX86 },
}, { platform: 'Linux armv8l', userAgent: 'Mozilla/5.0 (Linux; Android 14)' });
let tagManifestCalls = 0;
globalThis.fetch = async url => {
  const s = String(url);
  if (s.includes('/v1.0.0/MANIFEST.txt')) {
    tagManifestCalls += 1;
    return { ok: true, status: 200, text: async () => MANIFEST_TEXT };
  }
  // Confirm official route via probe so render()->updateRoute() sees confirmed=true.
  if (s.startsWith('https://github.com/') && s.includes('/latest/download/MANIFEST.txt')) {
    return { ok: true, status: 200, text: async () => MANIFEST_TEXT };
  }
  if (s.startsWith('https://github.com/')) return { ok: true, status: 200, type: 'opaque' };
  throw new Error('offline mirror');
};
await import(APP_URL);
await flush();
assert.ok(env.html().includes('已验证（与官方 MANIFEST 一致）'), 'initial arm64 should verify');
const beforeSwitch = tagManifestCalls;
env.get('switch-abi').click();
// Immediately after switch, before async verify resolves, must NOT show stale verified label.
assert.ok(!env.html().includes('已验证（与官方 MANIFEST 一致）'), 'stale verified state must be cleared on ABI switch');
await flush();
assert.equal(tagManifestCalls - beforeSwitch, 1, 'confirmed-route ABI switch must issue exactly 1 tag MANIFEST fetch');
assert.ok(env.html().includes('校验失败：与官方 MANIFEST 不一致'), 'tampered x86_64 must report mismatch');
`)
})

test('desktop ABI selection triggers seed digest verification instead of staying unverified', () => {
  runAppScenario(`
const env = setupDom({
  tag: 'v1.0.0', assets: ASSETS, manifestSha256: MANIFEST_SHA256,
  sha256: { arm64: D1, x86_64: D2 },
}, { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
globalThis.fetch = async url => {
  if (String(url).includes('/v1.0.0/MANIFEST.txt')) return { ok: true, status: 200, text: async () => MANIFEST_TEXT };
  throw new Error('offline probe');
};
await import(APP_URL);
await flush();
const armLink = env.abiLinks().find(a => a.dataset.abi === 'arm64');
assert.ok(armLink, 'desktop should render ABI links');
armLink.click({ preventDefault() {} });
await flush();
assert.ok(env.html().includes('已验证（与官方 MANIFEST 一致）'), 'desktop ABI click must verify against MANIFEST');
`)
})

test('route failover from unreachable official source retries digest verification on working mirror', () => {
  runAppScenario(`
const env = setupDom({
  tag: 'v1.0.0', assets: ASSETS, manifestSha256: MANIFEST_SHA256,
  sha256: { arm64: D1, x86_64: D2 },
}, { platform: 'Linux armv8l', userAgent: 'Mozilla/5.0 (Linux; Android 14)' });
globalThis.fetch = async url => {
  const s = String(url);
  if (s.startsWith('https://github.com/')) throw new Error('blocked official');
  // Delay the first mirror slightly so official fails first and selectRoute already pre-selects it before confirmation.
  if (s.includes('ghfast.top')) {
    await new Promise(r => setTimeout(r, 15));
    if (s.includes('MANIFEST.txt')) return { ok: true, status: 200, text: async () => MANIFEST_TEXT };
    return { ok: true, status: 200, type: 'opaque' };
  }
  throw new Error('other mirrors offline');
};
await import(APP_URL);
await flush(12);
assert.ok(env.html().includes('已验证（与官方 MANIFEST 一致）'), 'working mirror route must re-run digest verification');
`)
})

test('stale verification response from previous ABI cannot overwrite current ABI state', () => {
  runAppScenario(`
const tamperedX86 = 'e'.repeat(64);
const env = setupDom({
  tag: 'v1.0.0', assets: ASSETS, manifestSha256: MANIFEST_SHA256,
  sha256: { arm64: D1, x86_64: tamperedX86 },
}, { platform: 'Linux armv8l', userAgent: 'Mozilla/5.0 (Linux; Android 14)' });
let releaseFirst;
let manifestCalls = 0;
globalThis.fetch = async url => {
  const s = String(url);
  if (s.includes('/v1.0.0/MANIFEST.txt')) {
    manifestCalls += 1;
    if (manifestCalls === 1) {
      await new Promise(resolve => { releaseFirst = resolve; });
      return { ok: true, status: 200, text: async () => MANIFEST_TEXT };
    }
    return { ok: true, status: 200, text: async () => MANIFEST_TEXT };
  }
  throw new Error('offline probe');
};
await import(APP_URL);
await flush(2);
assert.equal(manifestCalls, 1);
env.get('switch-abi').click();
await flush();
assert.ok(env.html().includes('校验失败：与官方 MANIFEST 不一致'), 'x86_64 mismatch settled first');
releaseFirst();
await flush();
assert.ok(env.html().includes('校验失败：与官方 MANIFEST 不一致'), 'late arm64 verify must not overwrite x86_64 mismatch');
assert.ok(!env.html().includes('已验证（与官方 MANIFEST 一致）'));
`)
})
