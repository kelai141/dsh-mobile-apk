#!/usr/bin/env node
// Android 打包 WebView 设备基准。无设备的代码自测见 verify-long-chat-040.test.mjs。
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { avd, connect, pageReady, pngInfo, validateSelection } from './verify-long-chat-040.device.mjs'
import { assess, PLAN, LIMITS } from './verify-long-chat-040.metrics.mjs'
import { pageProbe } from './verify-long-chat-040.page.mjs'
import { SCALES } from './verify-long-chat-040.seed.mjs'

const USAGE = 'node scripts/verify-long-chat-040.mjs --serial emulator-5554 --avd <全新独立AVD名> --rounds 1000|5000 --out .deploy-tmp/<轮次>/<新目录>'
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export function optionsFor(args) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: { serial: { type: 'string' },
    avd: { type: 'string' }, rounds: { type: 'string', default: '1000' }, out: { type: 'string' } } })
  if (new Set(tokens.map(t => t.name)).size !== tokens.length) throw Error('duplicate-option')
  const { serial, avd, out } = values
  if (!serial || !avd || !out || !SCALES.map(String).includes(values.rounds)) throw Error('invalid-options')
  validateSelection(serial, avd)
  const dest = resolve(ROOT, out)
  const rel = relative(ROOT, dest).split(sep)
  if (rel[0] !== '.deploy-tmp' || rel.length < 2 || rel.includes('..')) throw Error('unsafe-output')
  return { serial, avd, rounds: Number(values.rounds), out: dest }
}

function prepareDirectory(out) {
  const parent = dirname(out)
  mkdirSync(parent, { recursive: true })
  const parts = relative(realpathSync(ROOT), realpathSync(parent)).split(sep)
  if (parts[0] !== '.deploy-tmp' || parts.includes('..')) throw Error('redirected-output')
  mkdirSync(out) // 拒绝复用目录，绝不把上次的截图拼进本次证据。
}

async function touch(cdp, call) {
  const { x, y, distance } = await call('touchStart')
  const event = (type, dy) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: dy === undefined ? [] : [{ x, y: y + dy }],
  })
  await event('touchStart', 0)
  try {
    for (let i = 1; i <= 14; i++) {
      await cdp.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
      await event('touchMove', distance * i / 14)
    }
  } finally { await event('touchEnd') }
  return call('touchEnd')
}

// 这里与离线桌面联调共用测量过程。只有设备入口能生成设备报告。
export async function workload(cdp, report, { stage, sample, capture }) {
  const spec = { ...PLAN, rounds: report.rounds, id: report.id }
  const { result } = await cdp.send('Runtime.evaluate', {
    expression: '(' + pageProbe.toString() + ')(' + JSON.stringify(spec) + ')', objectGroup: 'lc040',
  })
  if (!result.objectId) throw Error('probe-not-installed')
  const call = async (method, arg) => (await cdp.send('Runtime.callFunctionOn', {
    objectId: result.objectId, functionDeclaration: 'function(method, arg) { return this[method](arg) }',
    arguments: [{ value: method }, { value: arg ?? null }], returnByValue: true, awaitPromise: true,
  }, method === 'open' ? 95000 : 45000)).result.value
  try {
    stage('calibration')
    report.calibration = await call('calibration')
    await sample('baseline')
    stage('open')
    report.open = await call('open')
    await sample('open')
    await capture('open')
    report.gestures = []
    report.pages = []
    for (let i = 1; i <= PLAN.pages; i++) {
      stage('preload-' + i)
      report.gestures.push(await touch(cdp, call))
      const page = await call('preload')
      report.pages.push(page)
      await sample('preload-' + i)
      if (i === PLAN.pages) await capture('preload')
      page.back = await call('returnTail')
    }
    report.sweeps = []
    for (let i = 1; i <= PLAN.cycles; i++) {
      stage('cycle-' + i)
      report.sweeps.push(await call('sweep'))
      await sample('cycle-' + i)
    }
    stage('stream')
    await call('focus')
    await call('streamStart')
    const inputs = async () => {
      for (const text of PLAN.text) {
        await cdp.send('Input.insertText', { text })
        await delay(PLAN.inputPaceMs)
      }
    }
    // PSS 子进程不能阻塞键入。等待两条路径结束再释放页面对象。
    const results = await Promise.allSettled([inputs(), sample('stream')])
    for (const task of results) if (task.status === 'rejected') throw task.reason
    report.stream = await call('streamEnd', PLAN.text)
    stage('settled')
    await sample('settled')
    await capture('settled')
  } finally {
    try { await call('dispose') } finally { await cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'lc040' }) }
  }
}

export async function benchmark(options) {
  const { out, rounds } = options
  prepareDirectory(out)
  const target = avd(options)
  const report = { schema: 1, kind: 'android-webview-avd', verdict: 'NOT_RUN', rounds,
    id: 'lc040-' + randomUUID().replaceAll('-', ''), startedAt: new Date().toISOString(),
    command: ['node', 'scripts/verify-long-chat-040.mjs', '--serial', options.serial, '--avd', options.avd,
      '--rounds', String(rounds), '--out', relative(ROOT, out)],
    plan: PLAN, limits: LIMITS, memory: [], screenshots: [], errors: [] }
  const save = () => writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  function stage(name) {
    report.stage = name
    save()
    console.log('[lc040] ' + name)
  }
  const started = performance.now()
  let cdp, timer, sampling, sampleError, measuring = false
  async function sample(stage) {
    if (sampling) await sampling
    if (sampleError) throw sampleError
    const atMs = performance.now() - started
    sampling = Promise.all([target.memory(), cdp.send('Runtime.getHeapUsage')])
      .then(([pss, heap]) => report.memory.push({ stage, atMs, durationMs: performance.now() - started - atMs,
        ...pss, heapBytes: heap.usedSize }))
      .catch(error => { sampleError = error })
      .finally(() => { sampling = undefined })
    await sampling
    if (sampleError) throw sampleError
  }
  async function capture(stage) {
    const png = await target.capture()
    const file = stage + '.png'
    const info = pngInfo(png)
    writeFileSync(join(out, file), png, { flag: 'wx' })
    report.screenshots.push({ stage, file, ...info })
  }
  const record = error => {
    const message = /^[A-Za-z0-9:._-]+$/.test(error.message) ? error.message : error.code ?? error.name
    report.errors.push({ stage: report.stage, message })
    report.verdict = measuring ? 'FAIL' : 'NOT_RUN'
  }
  try {
    stage('device')
    const { ws, device } = await target.verify()
    report.device = device
    cdp = await connect(ws)
    const initial = await pageReady(cdp, device.origin)
    stage('seed')
    const seedStart = performance.now()
    report.fixture = await target.seed(report.id)
    report.seedMs = performance.now() - seedStart
    measuring = true
    report.verdict = 'FAIL'
    stage('refresh-catalog')
    const refreshStart = performance.now()
    await cdp.send('Page.reload')
    report.page = await pageReady(cdp, device.origin, initial.timeOrigin)
    report.refreshMs = performance.now() - refreshStart
    report.device.verified = true
    timer = setInterval(() => {
      if (!sampling && !sampleError) sample('during-' + report.stage).catch(error => { sampleError = error })
    }, 1500)
    await workload(cdp, report, { stage, sample, capture })
    clearInterval(timer)
    await sampling
    if (sampleError) throw sampleError
    stage('check')
    device.finalFingerprint = await target.finish()
    device.foregroundAtEnd = true
    report.summary = assess(report)
    report.verdict = report.summary.failures.length ? 'FAIL' : 'PASS'
  } catch (error) { record(error) } finally {
    clearInterval(timer)
    await sampling
    cdp?.close()
    try { await target.close() } catch (error) { record(error) }
    report.endedAt = new Date().toISOString()
    save()
  }
  return report
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(USAGE); return }
  try {
    const options = optionsFor(args)
    const report = await benchmark(options)
    const { verdict, errors, summary } = report
    console.log(JSON.stringify({ verdict, errors, failures: summary?.failures, frames: summary?.frames.active,
      inputPaintMs: summary?.inputPaintMs, file: join(options.out, 'report.json') }, null, 2))
    process.exitCode = verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2
  } catch (error) {
    console.error('NOT_RUN ' + (error.code || error.message) + '\n' + USAGE)
    process.exitCode = 2
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main(process.argv.slice(2))
