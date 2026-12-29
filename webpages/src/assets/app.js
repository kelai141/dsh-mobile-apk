/** Static release data only. Probes select a route, never a version. */
import {
  LATEST_RELEASE_URL, MIRROR_TEMPLATES, SUPPORTED_ABIS,
  assetUrl, classifyAbi, formatBytes, manifestUrl, pickAsset, probeUrl,
} from './release.js';
import { t, translatePage, toggleLocale } from './locales.js';
import { selectRoute } from './routing.js';
import { classifyProbe } from './probe.js';
import { apkDigestFromManifest, classifySeedDigest, digestStateKey, seedConsistency } from './digest.js';

const PROBE_TIMEOUT_MS = 2500;
const state = { digestState: undefined, data: null, classification: null, mode: 'auto', current: MIRROR_TEMPLATES[0], results: [], checked: false };
const body = document.getElementById('dl-body');
const esc = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

async function deviceSignals() {
  const signals = { platform: navigator.platform || '', ua: navigator.userAgent || '' };
  try {
    const uad = navigator.userAgentData;
    if (uad?.getHighEntropyValues) {
      Object.assign(signals, await Promise.race([
        uad.getHighEntropyValues(['architecture', 'bitness']),
        new Promise(resolve => setTimeout(() => resolve({}), 500)),
      ]));
    }
  } catch { /* Reduced device signals are sufficient for a recommendation. */ }
  return signals;
}

function measureSpeed(url) {
  return new Promise((resolve) => {
    if (!canProbe() || typeof fetch !== 'function') { resolve(null); return; }
    const ctrl = new AbortController();
    const started = performance.now();
    const timer = setTimeout(() => { ctrl.abort(); resolve(null); }, PROBE_TIMEOUT_MS);
    fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal })
      .then(() => {
        const ms = Math.round(performance.now() - started);
        clearTimeout(timer);
        ctrl.abort();
        resolve(ms);
      })
      .catch(() => { clearTimeout(timer); resolve(null); });
  });
}

function canProbe() {
  return typeof document !== 'undefined'
    && !!document.head
    && typeof document.createElement === 'function';
}

/**
 * 判活（issue #1393）：**不得**再往页面里插 `<script src>`。
 *
 * 旧实现把镜像的 MANIFEST.txt 当脚本加载。任一镜像返回可执行 JS（被投毒 / 反代把错误页换成
 * JS / 302 到第三方）就会在**本页 origin 内执行**，而本页是 APK 分发口——执行后可改写所有
 * 下载链接指向任意 APK。
 *
 * 现在只用 fetch（无执行面），并按证据强度分三态（判据在 ./probe.js，纯函数可离线测）：
 *   ok          → 读到正文且确实是 MANIFEST（可参与排序）
 *   unknown     → opaque / 4xx-5xx / 超时：连得上但证不了（不参与排序）
 *   unreachable → 网络层失败（DNS/拒连）
 */
async function probeAlive(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    // 先试 cors：能读正文才可能「确认可达」。
    const res = await fetch(url, { mode: 'cors', cache: 'no-store', signal: ctrl.signal });
    let text = null;
    if (res.ok) {
      try { text = await res.text(); } catch { text = null; }
    }
    return classifyProbe({ ok: res.ok, status: res.status, text });
  } catch (e) {
    if (ctrl.signal.aborted) return classifyProbe({ aborted: true });
    // cors 被拒（镜像没发 ACAO）是常态：退回 no-cors 再试一次，能连上就记「无法判定」。
    try {
      const res2 = await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal });
      return classifyProbe({ ok: false, status: res2.type === 'opaque' ? 0 : res2.status, text: null });
    } catch (e2) {
      return classifyProbe({ error: String(e2 && e2.message ? e2.message : e2) });
    }
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

async function probeMirror(template, speedUrlFor) {
  // 环境不支持 fetch：返回 unprobed，表示"未探测"而非"探测失败"，
  // 调用方据此不标死线（否则会把全部线路误标为不可用）。
  if (!canProbe()) return { id: template.id, ms: 0, unprobed: true };

  // 加时间戳绕过缓存：命中的缓存会掩盖"这条线路现在坏了"的事实
  const alive = await probeAlive(probeUrl(template) + '?dsh=' + Date.now());

  // 健康检查不过就是死线，不测速——死线的 403 反而回得最快，测了只会误导排序
  if (alive === 'unknown') return { id: template.id, ms: 0, unprobed: true };
  if (alive !== 'ok') return null;

  const speedUrl = typeof speedUrlFor === 'function' ? speedUrlFor(template) : null;
  if (!speedUrl) return { id: template.id, ms: 0 };
  const ms = await measureSpeed(speedUrl);
  // 速度测不到（超时/被 abort）时退化为"可达但无数据"，0 表示不参与"谁最快"的比较
  return { id: template.id, ms: ms == null ? 0 : ms };
}


function routeMarkup() {
  return '<details class="route-picker"><summary><span id="route-status" role="status"></span><span>' + t('switch') + '</span></summary>' +
    '<label for="source-mode">' + t('source') + '</label><select id="source-mode">' +
    [['auto', 'automatic'], ['official', 'official'], ['mirror', 'mirror']].map(([value, key]) =>
      '<option value="' + value + '"' + (state.mode === value ? ' selected' : '') + '>' + t(key) + '</option>').join('') +
    '</select><p class="small muted" id="route-note"></p></details>';
}

function updateRoute(forceDigestRetry = false) {
  state.current = selectRoute(state.mode, state.current, state.results);
  for (const link of body.querySelectorAll('a[data-abi]')) {
    const asset = pickAsset(state.data.tag, link.dataset.abi, state.data.assets);
    if (asset) link.href = assetUrl(state.current, state.data.tag, asset.name);
  }
  const status = document.getElementById('route-status');
  if (status) {
    status.textContent = (state.mode === 'auto' ? t('auto') + ' · ' : '') + t(state.current.kind);
    // The provider is still inspectable without adding domain-name buttons.
    status.title = state.current.label;
  }
  const confirmed = state.results.some(hit => hit.id === state.current.id && !hit.unprobed && !hit.failed);
  const note = document.getElementById('route-note');
  if (note) {
    note.textContent = !state.checked ? t('checking') : confirmed ? t('sourceNote') : t('uncertain');
  }
  if (state.classification?.abi && state.digestState !== 'verified' && state.current.id !== verifiedRouteId && (confirmed || forceDigestRetry)) {
    verifySeedDigest();
  }
}

let verifySeq = 0;
let verifiedRouteId = null;

function selectAbi(classification) {
  state.classification = classification;
  state.digestState = undefined;
  verifiedRouteId = null;
  verifySeq += 1;
  render();
  if (verifiedRouteId !== state.current.id) verifySeedDigest();
}

/** 计算一段文本的 sha256（hex）。环境没有 subtle 时返回空串 => 状态落到「未验证」。 */
async function sha256HexOf(text) {
  try {
    if (!globalThis.crypto || !globalThis.crypto.subtle) return '';
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch { return ''; }
}

/**
 * 校验 seed 摘要（issue #1394）：重新拉当前线路的 MANIFEST，比对 seed 登记的 manifestSha256，
 * 并逐条核对 APK 摘要。三态见 digest.js；拉不到/旧 seed 缺字段一律「未验证」，绝不当已校验。
 */
async function verifySeedDigest() {
  const { data, classification: c } = state;
  if (!data || !data.tag || !c || !c.abi) return;
  const asset = pickAsset(data.tag, c.abi, data.assets);
  if (!asset) return;
  const seq = ++verifySeq;
  const abi = c.abi;
  verifiedRouteId = state.current.id;
  const consistency = seedConsistency(data, (tag, abi) => {
    const hit = pickAsset(tag, abi, data.assets);
    return hit ? hit.name : null;
  });
  let computed = '';
  let manifestDigest = null;
  try {
    // 必须按 data.tag 取 MANIFEST：seed 的 manifestSha256 也是按 data.tag 算的（不是 latest）。
    const res = await fetch(manifestUrl(state.current, data.tag) + '?dsh=' + Date.now(), { cache: 'no-store' });
    if (res.ok) {
      const text = await res.text();
      computed = await sha256HexOf(text);
      manifestDigest = apkDigestFromManifest(text, asset.name);
    }
  } catch { /* 拉不到 => unverified */ }
  if (seq !== verifySeq || state.classification?.abi !== abi) return;
  const previousKey = digestStateKey(state.digestState);
  state.digestState = classifySeedDigest({
    manifestSha256: data.manifestSha256,
    computedManifestSha256: computed,
    seedDigest: data.sha256 ? data.sha256[abi] : '',
    manifestDigest,
    consistency,
  });
  if (digestStateKey(state.digestState) !== previousKey) render();
}
function render() {
  const { data, classification: c } = state;
  if (!data?.tag) { body.innerHTML = '<p>' + t('error') + '</p><a class="btn2" href="' + LATEST_RELEASE_URL + '">' + t('history') + '</a>'; return; }
  const asset = c.abi && pickAsset(data.tag, c.abi, data.assets);
  if (c.confidence === 'unsupported') {
    // issue #1606：明确不支持的设备给「全部版本」出口，但**绝不**给改架构入口。
    // 改架构那条路（下面 switch-abi 的 !c.abi 分支）会把架构硬写成 arm64/likely 并重绘成
    // 下载分支，用户于是下到 160MB 装不上的包（INSTALL_FAILED_NO_MATCHING_ABIS）。
    body.innerHTML = '<h3>' + t('unsupported') + '</h3><p class="dev">' + t('unsupportedHelp') + '</p>' +
      '<a class="btn2" href="' + LATEST_RELEASE_URL + '">' + t('history') + '</a>';
  } else if (!c.abi) {
    body.innerHTML = '<p class="dev">' + t('chooseAbi') + '</p>' + SUPPORTED_ABIS.filter(abi => pickAsset(data.tag, abi, data.assets)).map(abi =>
      '<a class="' + (abi === 'arm64' ? 'btn' : 'btn2') + '" data-abi="' + abi + '" href="' + esc(assetUrl(state.current, data.tag, pickAsset(data.tag, abi, data.assets).name)) + '">' +
      t(abi === 'arm64' ? 'arm' : 'x86') + '</a>').join('');
    if (!body.innerHTML.includes('data-abi')) body.innerHTML += '<p>' + t('noAsset') + '</p>';
  } else if (!asset) {
    body.innerHTML = '<p>' + t('noAsset') + '</p><a class="btn2" href="' + LATEST_RELEASE_URL + '">' + t('history') + '</a>';
  } else {
    const digest = data.sha256?.[c.abi];
    const hasDigest = /^[0-9a-f]{64}$/i.test(digest || '');
    body.innerHTML = '<a class="btn" id="dl-main" data-abi="' + c.abi + '" href="' + esc(assetUrl(state.current, data.tag, asset.name)) + '">' +
      t('download') + '<span class="btn-sub">' + esc(data.tag) + ' · ' + c.abi + ' · ' + esc(formatBytes(asset.size)) + '</span></a>' +
      '<p class="dev device-note">' + t(c.abi === 'arm64' ? 'phone' : 'emulator') + '</p>';
    body.innerHTML += routeMarkup() +
      '<div class="architecture"><span>' + t(c.manual ? 'selected' : c.confidence === 'certain' ? 'detected' : 'inferred') + ' · ' + c.abi + '</span>' +
      '<button type="button" id="switch-abi">' + t('changeAbi') + '</button></div>' +
      '<details class="verify"><summary>' + t('verification') + '</summary><p>' + t('installHelp') + '</p>' +
      '<p class="small">' + t('file') + '</p><code class="filename">' + esc(asset.name) + '</code>' +
      (hasDigest ? '<p class="small">SHA-256 · ' + t(digestStateKey(state.digestState)) + '</p><code class="hash">' + esc(digest) + '</code><button class="text-button" id="copy-hash" type="button">' + t('copy') + '</button>' : '<p class="small muted">' + t('missingHash') + '</p>') + '</details>';
    document.getElementById('copy-hash')?.addEventListener('click', async event => {
      try { await navigator.clipboard.writeText(digest); event.target.textContent = t('copied'); }
      catch { event.target.textContent = t('copyFailed'); }
    });
  }
  // issue #1606：这条追加原先在 if/else 链**之外**，于是「明确不支持」的设备也照样拿到
  // 来源选择与「更换架构」按钮 —— 点一下就把架构硬写成 arm64/likely 并重绘成下载分支。
  // 不支持态既没有可下的资产，也没有可切换的架构，必须整块不渲染。
  if (!asset && c.confidence !== 'unsupported') {
    body.innerHTML += routeMarkup() + '<div class="architecture"><button id="switch-abi" type="button">' + t('changeAbi') + '</button></div>';
  }
  document.getElementById('source-mode')?.addEventListener('change', event => { state.mode = event.target.value; updateRoute(true); });
  document.getElementById('switch-abi')?.addEventListener('click', () => {
    // 兜底：即使有别的路径把按钮送进 DOM，也不允许从不支持态被拉回下载分支。
    if (c.confidence === 'unsupported') return;
    if (!c.abi) {
      selectAbi({ abi: 'arm64', confidence: 'likely', manual: true });
    } else {
      selectAbi({ abi: SUPPORTED_ABIS.find(abi => abi !== c.abi), confidence: 'certain', manual: true });
    }
  });
  // Selecting an architecture on desktop opens verification details on the same page.
  if (!c.abi) for (const link of body.querySelectorAll('a[data-abi]')) link.addEventListener('click', event => {
    event.preventDefault();
    selectAbi({ abi: link.dataset.abi, confidence: 'certain', manual: true });
  });
  updateRoute();
}

async function main() {
  translatePage();
  document.getElementById('language')?.addEventListener('click', () => { toggleLocale(); render(); });
  try { state.data = JSON.parse(document.getElementById('release-data').textContent); } catch { /* Same-deployment static fallback below. */ }
  if (!state.data?.tag) {
    try {
      const response = await fetch('data/releases.json', { cache: 'no-cache' });
      if (response.ok) state.data = await response.json();
    } catch { /* Render the direct release-page fallback. */ }
  }
  state.classification = classifyAbi(await deviceSignals());
  render();
  verifySeedDigest();
  if (!state.data?.tag) return;
  // Start in parallel; downloading never waits for probes. No persisted stale route.
  await Promise.all(MIRROR_TEMPLATES.map(async template => {
    const asset = pickAsset(state.data.tag, state.classification.abi || 'arm64', state.data.assets);
    const hit = await probeMirror(template, asset ? tpl => assetUrl(tpl, state.data.tag, asset.name) : null);
    state.results.push(hit || { id: template.id, ms: 0, failed: true });
    updateRoute();
  }));
  state.checked = true;
  updateRoute();
}
main();
