import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { apkProgram, avd, checkIdentity, findRenderer, pngInfo } from './verify-long-chat-040.device.mjs'
import { assess, memorySeries, PLAN, pssKiB, timings } from './verify-long-chat-040.metrics.mjs'
import { optionsFor } from './verify-long-chat-040.mjs'
import { makeHistory, requireEmptyRoot, seed, verifyCorpus, VERSION } from './verify-long-chat-040.seed.mjs'

const id = 'lc040-' + 'a'.repeat(32)
const args = ['--serial', 'emulator-5554', '--avd', 'rc4-clean', '--out', '.deploy-tmp/long-chat-test']
function temporary(t) {
  const base = resolve(dirname(fileURLToPath(import.meta.url)), '../.deploy-tmp/rc4-1227')
  mkdirSync(base, { recursive: true })
  const path = mkdtempSync(join(base, 'lc040-test-'))
  t.after(() => {
    assert.ok(realpathSync(path).startsWith(realpathSync(base) + sep + 'lc040-test-'))
    rmSync(path, { recursive: true, force: true })
  })
  return path
}

test('只接受明确的新 AVD、两种规模和工作树内证据路径', () => {
  assert.equal(optionsFor(args).rounds, 1000)
  assert.equal(optionsFor([...args, '--rounds', '5000']).rounds, 5000)
  for (const invalid of [[], args.slice(2), [...args, '--rounds', '999'], [...args, '--ws', 'ws://localhost/'],
    [...args, '--serial', 'emulator-7777'], args.with(1, '127.0.0.1:16416'), args.with(1, 'physical-serial'),
    args.with(3, ''), args.with(5, '.deploy-tmp/../scripts')]) assert.throws(() => optionsFor(invalid))
  assert.doesNotThrow(() => checkIdentity('emulator-5554', 'rc4-clean', 'rc4-clean\r\nOK', '1'))
  assert.throws(() => checkIdentity('emulator-5554', 'rc4-clean', 'other\nOK', '1'))
  assert.throws(() => checkIdentity('emulator-5554', 'rc4-clean', 'rc4-clean', '0'))
})

test('模拟 ADB 身份不符时，不接触包或转发端口', async () => {
  const commands = []
  const driver = avd(optionsFor(args), async (serial, cmd) => {
    assert.equal(serial, 'emulator-5554')
    commands.push(cmd.join(' '))
    return Buffer.from(cmd[0] === 'emu' ? 'other\nOK' : '1')
  })
  await assert.rejects(driver.verify(), /avd-mismatch/)
  await driver.close()
  assert.deepEqual(commands, ['emu avd name', 'shell getprop ro.kernel.qemu'])
})

test('非空根拒绝执行，旧文件字节不变，错误不暴露文件名', async t => {
  const root = temporary(t)
  const old = join(root, 'sentinel')
  await requireEmptyRoot(root)
  writeFileSync(old, 'keep')
  await assert.rejects(seed({ id, rounds: 1000, engine: root, cwd: root, root }), /^Error: sessions-root-not-empty$/)
  await assert.rejects(requireEmptyRoot(old), /not-directory/)
  assert.equal(readFileSync(old, 'utf8'), 'keep')
  assert.match(apkProgram(id, 1000), /await seedApk\("lc040-a{32}",1000\)/)
})

test('两种规模的生成、序号和流式正文回读校验，含截断、重排、伪造负例', () => {
  class RawAccumulator {
    rows = []
    push(chunk) { this.rows.push(chunk) }
    snapshot() { return this.rows }
  }
  const hashes = [
    '4e49b6c5a0a3914413acb0e9ce8bdb12e54587f067297e8b7003a2364075b996',
    '0005d80ebd082f488d12fbb963c8eb2618730d10a9b72bf7268ff62650cf70ba',
  ]
  for (const [index, rounds] of [1000, 5000].entries()) {
    const events = makeHistory(rounds, RawAccumulator)
    const verify = () => verifyCorpus(events, rounds, stream => stream)
    const actual = verify()
    assert.equal(actual.messages, rounds * 2)
    assert.equal(actual.sha256, hashes[index])
    assert.equal(actual.code, rounds / 4)
    assert.equal(actual.mixed, Math.floor(rounds / 3))
    events[2].seq++
    assert.throws(verify, /corpus-record/)
    events[2].seq--
    events[4].data.stream[1].chunk.text = 'changed'
    assert.throws(verify, /corpus-stream/)
    events[4].data.stream[1].chunk.text = events[4].data.message.content[0].text.slice(0, 48)
    events.pop()
    assert.throws(verify, /corpus-record/)
  }
})

test('PSS 只取指定进程，排除 RSS、其他进程、缺值及歧义渲染器', () => {
  assert.equal(pssKiB('** MEMINFO in pid 100 [app] **\n TOTAL PSS: 12345  TOTAL RSS: 99999', 100), 12345)
  assert.equal(pssKiB('MEMINFO in pid 101 [renderer]\n   TOTAL   6000   10000', 101), 6000)
  assert.throws(() => pssKiB('MEMINFO in pid 100\nTOTAL PSS: 1', 123))
  assert.throws(() => pssKiB('MEMINFO in pid 100\nTOTAL RSS: 999', 100))
  assert.throws(() => pssKiB('MEMINFO in pid 100\nTOTAL PSS: 0', 100))
  const line = '105 com.google.android.webview:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0'
  assert.equal(findRenderer('  PID NAME\n100 com.dsharnessmobile.shell\n' + line), 105)
  assert.throws(() => findRenderer('105 unrelated:sandboxed_process0'))
  assert.throws(() => findRenderer(line + '\n' + line))
  assert.throws(() => pngInfo(Buffer.alloc(4096)))
})

test('按线性插值，50 ms 不计为慢帧，异常和空样本拒绝汇总', () => {
  const result = timings([1, 2, 3, 50, 51])
  assert.equal(result.p50, 3)
  assert.equal(result.p95, 50.8)
  assert.equal(result.p99, 50.96)
  assert.equal(result.over50Fraction, 0.2)
  for (const invalid of [[], [0], [-1], [NaN], [Infinity], [undefined]]) assert.throws(() => timings(invalid))
})

// 门禁夹具仅用于纯函数负控，禁止把这组构造数据当作设备样本。
function control() {
  const rounds = 1000
  const window = (count, last = rounds) => ({ first: last - count + 1, last, loadedTurns: count,
    loadedMessages: 2 * count, hasMore: true, mountedTurns: Math.min(count, 48), rows: 180, elements: 2190,
    visibleReplies: 2, viewport: 700, height: 19000, top: 18300, code: 7, tail: true })
  const stages = ['baseline', 'open', ...Array.from({ length: PLAN.pages }, (_, i) => 'preload-' + (i + 1)),
    'cycle-1', 'cycle-2', 'cycle-3',
    'cycle-4', 'cycle-5', 'stream', 'settled']
  const gaps = count => Array(count).fill(16.7)
  return { kind: 'android-webview-avd', rounds, id, device: { verified: true, foregroundAtEnd: true,
    fingerprint: '1'.repeat(64), finalFingerprint: '1'.repeat(64) },
    fixture: { engine: VERSION, id, rounds, users: 1000, assistants: 1000, events: 6001, messages: 2000,
      format: 4, code: 250, mixed: 333, deltas: 8067, bytes: 656508, sha256: '4e49b6c5a0a3914413acb0e9ce8bdb12e54587f067297e8b7003a2364075b996' },
    calibration: gaps(60), open: { firstOpenMs: 550, window: window(25) },
    gestures: Array.from({ length: PLAN.pages }, () => ({ trusted: true, before: 18300, after: 17900 })),
    pages: Array.from({ length: PLAN.pages }, (_, i) => ({
      before: window(25 * (i + 1)), after: { ...window(25 * (i + 2)), top: 5400 },
      back: { window: window(25 * (i + 2)) }, phases: [{ status: 'loading' }, { status: 'idle' }],
      gaps: gaps(40), preloadMs: 150, loaded: true, crossed: true, newlyMounted: true,
    })),
    sweeps: Array.from({ length: PLAN.cycles }, () => ({ gaps: gaps(PLAN.frames), moved: PLAN.frames,
      up: 2800, down: 2800, distance: 2800, window: window(175) })),
    stream: { gaps: gaps(360), sent: PLAN.chunks, elapsedMs: 6900, firstDeltaMs: 150, growth: 90,
      chars: 10070, settled: true, window: window(176, rounds + 1), confirmedText: true,
      inputs: [...PLAN.text].map(data => ({ data, trusted: true, focused: true, confirmed: true,
        overlap: true, dispatchMs: 1, nextRafMs: 12, paintMs: 21 })) },
    memory: stages.map(stage => ({ stage, mainKiB: 90000, rendererKiB: 190000, heapBytes: 60000000 })),
    screenshots: ['open', 'preload', 'settled'].map((stage, index) => ({
      stage, width: 1080, height: 1920, bytes: 2048, sha256: String(index).repeat(64),
    })),
  }
}

test('正控和阈值边界，最高内存取同一时刻合计', () => {
  const r = control()
  r.sweeps[0].gaps.fill(34)
  for (const item of r.stream.inputs) item.paintMs = 100
  r.memory[0].mainKiB += 1234
  r.memory[2].rendererKiB += 5000
  const result = assess(r)
  assert.deepEqual(result.failures, [])
  assert.equal(result.pss.combinedKiB.peak, 285000)
  assert.equal(result.dom.pressureReached, true)
  assert.equal(result.dom.mountedBelowLoadedObserved, true)
})

test('防假绿：模拟、缺量、空滚、假预加载、输入丢失、换页、超限、伪造截图、持续增长', () => {
  const cases = [
    ['device', r => { r.kind = 'desktop-simulation' }],
    ['device', r => { r.device.finalFingerprint = '0'.repeat(64) }],
    ['corpus', r => { r.fixture.messages-- }],
    ['corpus', r => { r.fixture.sha256 = '0'.repeat(64) }],
    ['memory-stages', r => { r.memory.splice(3, 1) }],
    ['corpus', r => { r.fixture.engine = 'wrong' }],
    ['60Hz-calibration', r => { r.calibration.fill(8.33) }],
    ['first-open', r => { r.open.window.tail = false }],
    ['trusted-touch', r => { r.gestures[0].trusted = false }],
    ['active-scroll', r => { r.sweeps[2].moved = 0 }],
    ['preload-1', r => { r.pages[0].newlyMounted = false }],
    ['preload-1', r => { r.pages[0].after.first = r.pages[0].before.first }],
    ['dom-window', r => { r.stream.window.mountedTurns = 176 }],
    ['live-render', r => { r.stream.growth = 1 }],
    ['live-render', r => { r.stream.sent-- }],
    ['input-witness', r => { r.stream.inputs.shift() }],
    ['input-witness', r => { r.stream.inputs[0].overlap = false }],
    ['input-witness', r => { r.stream.inputs[0].confirmed = false }],
    ['input-p95', r => { for (const item of r.stream.inputs) item.paintMs = 101 }],
    ['preload-p95', r => { r.pages[1].gaps.fill(35) }],
    ['stream-over50', r => { r.stream.gaps.fill(51, 0, 19) }],
    ['active-p95', r => { r.sweeps[0].gaps.fill(40) }],
    ['screenshots', r => { r.screenshots[1] = { ...r.screenshots[0], stage: 'preload' } }],
    ['pss-growth-rendererKiB', r => { r.memory.forEach((m, i) => { m.rendererKiB += i * 13000 }) }],
  ]
  for (const [label, change] of cases) {
    const r = control()
    change(r)
    assert.ok(assess(r).failures.includes(label), label)
  }
  assert.throws(() => memorySeries(control().memory.slice(6), 'rendererKiB'), /incomplete-memory/)
})

test('可选实包自测：原版引擎在独立空目录生成、持久化和回读两种规模', {
  skip: !process.env.LC040_TEST_ENGINE && '指定 LC040_TEST_ENGINE 为本地 0.4.0-rc.1 包目录后运行',
}, async t => {
  const cwd = temporary(t)
  for (const rounds of [1000, 5000]) {
    const fixture = await seed({ engine: resolve(process.env.LC040_TEST_ENGINE), root: join(cwd, String(rounds)),
      cwd, rounds, id })
    assert.equal(fixture.engine, VERSION)
    assert.equal(fixture.messages, rounds * 2)
    assert.equal(fixture.events, rounds * 6 + 1)
    assert.equal(fixture.deltas, rounds === 1000 ? 8067 : 40733)
    console.log(JSON.stringify({ kind: 'desktop-node-fixture', fixture }))
  }
})

test('模拟设备链路只命中主进程和回环端点，事务及指纹变化在写入前阻断', async () => {
  const pkg = 'com.dsharnessmobile.shell'
  const origin = 'http://127.0.0.1:40555'
  const ws = 'ws://127.0.0.1:32101/devtools/page/main'
  const commands = []
  let refresh = true, fingerprint = 'c'.repeat(64)
  const driver = avd(optionsFor(args), async (serial, command, input) => {
    assert.equal(serial, 'emulator-5554')
    const cmd = command.join(' ')
    commands.push(cmd)
    const outputs = {
      'emu avd name': 'rc4-clean\nOK',
      'shell getprop ro.kernel.qemu': '1',
      'shell dumpsys window windows': 'mCurrentFocus=Window{abc u0 ' + pkg + '/.MainActivity}',
      ['shell run-as ' + pkg + ' cat files/.snapshot-fingerprint']: fingerprint,
      ['shell run-as ' + pkg + ' cat files/usr/lib/node_modules/@deepseek-ai/dsh/package.json']:
        JSON.stringify({ name: '@deepseek-ai/dsh', version: VERSION }),
      ['shell run-as ' + pkg + ' cat files/.engine-endpoint.json']: '{"schema":1,"port":40555}',
      ['shell pidof ' + pkg]: '300',
      'shell ps -A -o PID,NAME': ' 301 com.android.webview:sandboxed_process0',
      'shell cat /proc/net/unix': '00000 ... @webview_devtools_remote_300',
      ['shell dumpsys package ' + pkg]: 'versionName=unchanged',
      ['shell pm path ' + pkg]: 'package:/data/app/shell/base.apk',
      'shell getprop ro.product.cpu.abilist': 'x86_64,x86',
      'shell getprop ro.build.version.sdk': '35',
      'forward tcp:0 localabstract:webview_devtools_remote_300': '32101',
      'forward --remove tcp:32101': '',
      'shell dumpsys meminfo -s 300': 'MEMINFO in pid 300\nTOTAL PSS: 2000',
      'shell dumpsys meminfo -s 301': 'MEMINFO in pid 301\nTOTAL PSS: 3000',
    }
    if (cmd.includes('test ! -e files/.snapshot-transaction')) {
      if (refresh) throw Error('refresh')
      return Buffer.alloc(0)
    }
    if (input) {
      assert.ok(cmd.includes('shell -T run-as ' + pkg + ' sh -c'))
      assert.ok(cmd.includes('/system/bin/linker64'))
      assert.match(input, /DSH_NATIVE_LIB_DIR/)
      const syntax = spawnSync(process.execPath, ['--input-type=module', '--check', '-'], { input, encoding: 'utf8' })
      assert.equal(syntax.status, 0, syntax.stderr)
      return Buffer.from('LC040 ' + JSON.stringify({ id, engine: VERSION, rounds: 1000 }))
    }
    assert.ok(Object.hasOwn(outputs, cmd), cmd)
    return Buffer.from(outputs[cmd])
  }, async url => {
    assert.equal(url, 'http://127.0.0.1:32101/json/list')
    return { ok: true, json: async () => [
      { type: 'page', url: origin + '/', webSocketDebuggerUrl: ws },
      { type: 'page', url: 'http://127.0.0.1:40556/', webSocketDebuggerUrl: ws + 'other' },
    ] }
  })
  await assert.rejects(driver.seed(id), /snapshot-changed/)
  await assert.rejects(driver.verify(), /snapshot-refresh/)
  assert.equal(commands.some(cmd => cmd.includes('forward')), false)
  refresh = false
  const verified = await driver.verify()
  assert.equal(verified.ws, ws)
  assert.equal(verified.device.shellVersion, 'unchanged')
  fingerprint = 'd'.repeat(64)
  await assert.rejects(driver.seed(id), /snapshot-changed/)
  assert.equal(commands.some(cmd => cmd.includes('linker64')), false)
  fingerprint = 'c'.repeat(64)
  assert.equal((await driver.seed(id)).id, id)
  assert.deepEqual(await driver.memory(), { mainKiB: 2000, rendererKiB: 3000 })
  assert.equal(await driver.finish(), fingerprint)
  await driver.close()
  assert.equal(commands.at(-1), 'forward --remove tcp:32101')
})
