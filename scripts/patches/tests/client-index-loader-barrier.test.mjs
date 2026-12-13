import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { hasClientIndexLoaderBarrier, planClientIndexLoaderBarrier } from '../data/client-index-loader-barrier.mjs';
import { versionedFixture } from './lib/fixture.mjs';

const pristine = readFileSync(versionedFixture('dsh-host-frontend-static', 'lib', 'index.js'), 'utf8');

test('home HTML waits for host Loader and its previously registered client graph flush', async () => {
  const candidate = planClientIndexLoaderBarrier(pristine);
  assert.equal(hasClientIndexLoaderBarrier(candidate), true);
  assert.equal(planClientIndexLoaderBarrier(candidate), candidate);
  const scratch = mkdtempSync(join(tmpdir(), 'client-index-barrier-'));
  try {
    const deps = join(scratch, 'node_modules', '@deepseek-ai', 'schemastery');
    mkdirSync(deps, { recursive: true });
    writeFileSync(join(deps, 'package.json'), JSON.stringify({ name: '@deepseek-ai/schemastery', type: 'module', exports: './index.js' }));
    writeFileSync(join(deps, 'index.js'), 'const schema = { required() { return this; } }; export default { object: () => ({}), string: () => schema };');
    const modulePath = join(scratch, 'module.mjs');
    writeFileSync(modulePath, candidate);
    const { apply } = await import(pathToFileURL(modulePath));
    const dist = join(scratch, 'dist'); mkdirSync(dist);
    const index = join(dist, 'index.html'); writeFileSync(index, '<html><head></head><body></body></html>');
    const assets = join(dist, 'asset.js'); writeFileSync(assets, 'asset');
    let release;
    const pendingTasks = [new Promise((resolve) => { release = resolve; })];
    const loader = {
      getTasks() { return pendingTasks; },
      async await() {
        // Mirrors Cordis EntryTree.await() in dsh/vendor/loader/src/config/tree.ts:42-48.
        while (true) {
          const tasks = this.getTasks();
          if (!tasks.length) return;
          await Promise.allSettled(tasks);
        }
      },
    };
    const graph = [];
    const startupWait = loader.await();
    const flushDone = startupWait.then(() => { graph.push('initial'); graph.push('late-api-remotes'); });
    let fallback;
    let renders = 0;
    // 0.2.2-rc.1 的 host-frontend-static 换了三处调用形态：registerFallback 收 { resource } 对象、
    // renderIndex 收 (html, peer)、authorizeIndex 走 ctx.connection 且 peer 参与判定。
    // 测试按真实形态搭桩，否则测的是已经不存在的接口。
    const ctx = {
      loader,
      get(name) { return name === 'loader' ? loader : undefined; },
      webServer: {
        registerFallback(spec) { fallback = spec; },
        renderIndex(html) { renders++; return html + graph.join(','); },
      },
      connection: { browserPeer: undefined, authorizeIndex() { return true; } },
      effect(fn) { fn(); },
    };
    apply(ctx, { distIndex: index });
    // 0.2.2-rc.1 的 serveStatic 返回标准 Response（不是旧的三参 res），断言按真实返回类型写。
    const handler = fallback.resource;
    const peer = fallback.auth ? { signal: new AbortController().signal } : undefined;
    if (fallback.auth) {
      assert.equal(fallback.auth({ url: new URL('http://127.0.0.1/') }), 'required');
      assert.equal(fallback.auth({ url: new URL('http://127.0.0.1/asset.js') }), 'anonymous');
    }
    const firstDone = handler(new Request('http://127.0.0.1/'), peer);
    const concurrentDone = handler(new Request('http://127.0.0.1/index.html'), peer);
    await Promise.resolve();
    assert.equal(renders, 0, 'first concurrent home requests stay behind the loader barrier');
    release();
    pendingTasks.splice(0);
    const [first, concurrent] = await Promise.all([firstDone, concurrentDone, flushDone]);
    assert.match(await first.text(), /initial,late-api-remotes$/);
    assert.match(await concurrent.text(), /initial,late-api-remotes$/);
    assert.equal(renders, 2);

    let assetLoaderCalls = 0;
    ctx.loader.await = () => { assetLoaderCalls++; return new Promise(() => {}); };
    const assetResponse = await handler(new Request('http://127.0.0.1/asset.js'));
    assert.equal(await assetResponse.text(), 'asset');
    assert.equal(assetLoaderCalls, 0, 'non-home resources do not wait for Loader');

    ctx.loader.await = () => Promise.reject(new Error('host loader failed'));
    await assert.rejects(handler(new Request('http://127.0.0.1/'), peer), /host loader failed/);
    ctx.loader.await = () => Promise.resolve();
    ctx.webServer.renderIndex = () => { throw new Error('client graph composition failed'); };
    await assert.rejects(handler(new Request('http://127.0.0.1/'), peer), /client graph composition failed/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// Exercise the peer-aware callback even when the pinned fixture still
// authorizes inside serveStatic. The fixture above covers the full server.
const peerFallback = `
export function bind(ctx, serveStatic) {
  const distRoot = '/', distIndex = '/index.html';
  return {
    resource: (request, peer) => {
      request.signal.throwIfAborted();
      const target = new URL(request.url).pathname;
      if (target !== distRoot && target !== distIndex) return serveStatic(request, distRoot, distIndex);
      const pagePeer = peer;
      const render = (html) => ctx.webServer.renderIndex(html, pagePeer);
      return serveStatic(request, distRoot, distIndex, render);
    }
  };
}`;

test('the index keeps the admitted peer and checks both lifetimes after the wait', async () => {
  const candidate = planClientIndexLoaderBarrier(peerFallback);
  assert.equal(planClientIndexLoaderBarrier(candidate), candidate);
  const { bind } = await import('data:text/javascript,' + encodeURIComponent(candidate));
  const { promise, resolve } = Promise.withResolvers();
  const served = [];
  let waits = 0;
  const ctx = {
    get(name) {
      assert.equal(name, 'loader');
      return { await() { waits++; return promise; } };
    },
    webServer: { renderIndex: (_, peer) => peer },
  };
  const { resource } = bind(ctx, (request, root, index, render) => {
    served.push(request.url);
    return render ? render('index') : 'asset';
  });
  const peer = new AbortController();
  const revoked = new AbortController();
  const stopped = new AbortController();
  const home = 'http://127.0.0.1/';
  const first = resource(new Request(home), peer);
  const cancelled = resource(new Request(home, { signal: stopped.signal }), peer);
  const disconnected = resource(new Request(home + 'index.html'), revoked);
  assert.equal(await resource(new Request(home + 'static.js')), 'asset');
  assert.equal(waits, 3);
  assert.deepEqual(served, [home + 'static.js']);
  stopped.abort();
  revoked.abort();
  resolve();
  await Promise.all([
    first.then(value => assert.equal(value, peer)),
    assert.rejects(cancelled, { name: 'AbortError' }),
    assert.rejects(disconnected, { name: 'AbortError' }),
  ]);
  assert.deepEqual(served, [home + 'static.js', home]);
});

test('ambiguous or damaged peer routes fail closed', () => {
  const patched = planClientIndexLoaderBarrier(peerFallback);
  for (const source of [
    peerFallback.repeat(2),
    peerFallback.replace('return serveStatic(request, distRoot, distIndex);', 'return null;'),
    patched.replace('await loader.await();', ''),
    patched.replace('pagePeer.signal.throwIfAborted();', ''),
  ]) {
    assert.equal(hasClientIndexLoaderBarrier(source), false);
    assert.throws(() => planClientIndexLoaderBarrier(source), /anchor mismatch|unexpected peer|incomplete installation/);
  }
});
