import { percentile } from './verify-frame-timing.mjs'
import { VERSION, SCALES } from './verify-long-chat-040.seed.mjs'

export const PLAN = Object.freeze({
  pages: 6, cycles: 5, frames: 120, chunks: 160, paceMs: 40, inputPaceMs: 70,
  text: 'abcdefghijklmnopqrstuvwxyz0123456789',
})
export const LIMITS = Object.freeze({
  frameP95Ms: 34, over50Fraction: 0.05, inputP95Ms: 100,
  mountedTurns: 128, rows: 768, sustainedGrowthKiB: 32768,
})

const RECEIPTS = {
  1000: { bytes: 656508, deltas: 8067, sha256: '4e49b6c5a0a3914413acb0e9ce8bdb12e54587f067297e8b7003a2364075b996' },
  5000: { bytes: 3301792, deltas: 40733, sha256: '0005d80ebd082f488d12fbb963c8eb2618730d10a9b72bf7268ff62650cf70ba' },
}

export function timings(values) {
  if (!values.length || values.some(value => !Number.isFinite(value) || value <= 0)) {
    throw Error('missing-or-invalid-timings')
  }
  const over50 = values.filter(ms => ms > 50).length
  return { count: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95),
    p99: percentile(values, 0.99), max: Math.max(...values), over50, over50Fraction: over50 / values.length }
}

export function pssKiB(output, pid) {
  const matches = [...output.matchAll(/MEMINFO in pid (\d+)/g)]
  const total = output.match(/\bTOTAL PSS:\s*(\d+)\b/) ?? output.match(/^\s*TOTAL\s+(\d+)\b/m)
  if (matches.length !== 1 || Number(matches[0][1]) !== pid || !(Number(total?.[1]) > 0)) throw Error('invalid-meminfo')
  return Number(total[1])
}

export function memorySeries(samples, key) {
  const values = samples.map(sample => sample[key])
  const baseline = samples.find(s => s.stage === 'baseline')?.[key]
  const steady = samples.filter(sample => /^cycle-[2-5]$/.test(sample.stage))
  if (!baseline || values.some(value => !Number.isSafeInteger(value) || value <= 0) ||
      steady.map(sample => sample.stage).join() !== 'cycle-2,cycle-3,cycle-4,cycle-5') throw Error('incomplete-memory')
  const deltas = steady.slice(1).map((sample, i) => sample[key] - steady[i][key])
  const steadyGrowth = steady.at(-1)[key] - steady[0][key]
  return { baseline, peak: Math.max(...values), end: values.at(-1),
    change: values.at(-1) - baseline, steadyDeltas: deltas, steadyGrowth,
    increasing: deltas.every(delta => delta > 0) }
}

// 所有门禁均由原始记录推导。采样不足、换页未发生、输入未落字、版本不符都不允许空集通过。
export function assess(report) {
  const { fixture, rounds, open, gestures, pages, sweeps, stream, memory, screenshots } = report
  const failures = []
  const require = (ok, label) => { if (!ok) failures.push(label) }
  require(report.kind === 'android-webview-avd' && report.device?.verified === true &&
    report.device?.foregroundAtEnd === true && /^[0-9a-f]{64}$/i.test(report.device?.fingerprint) &&
    report.device?.fingerprint === report.device?.finalFingerprint, 'device')
  require(SCALES.includes(rounds) && fixture.id === report.id && fixture.engine === VERSION && fixture.format === 4 &&
    fixture.rounds === rounds && fixture.events === rounds * 6 + 1 && fixture.users === rounds &&
    fixture.assistants === rounds && fixture.messages === rounds * 2 && fixture.code === rounds / 4 &&
    fixture.mixed === Math.floor(rounds / 3) && fixture.deltas === RECEIPTS[rounds].deltas &&
    fixture.bytes === RECEIPTS[rounds].bytes && fixture.sha256 === RECEIPTS[rounds].sha256, 'corpus')
  const calibration = timings(report.calibration)
  require(calibration.count === 60 && calibration.p50 >= 14.5 && calibration.p50 <= 19, '60Hz-calibration')
  require(open.firstOpenMs > 0 && Number.isFinite(open.firstOpenMs) && open.window.last === rounds &&
    open.window.tail && open.window.code > 0 && open.window.hasMore && open.window.loadedTurns < rounds, 'first-open')
  require(gestures.length === PLAN.pages && gestures.every(g => g.trusted && g.before - g.after > 15), 'trusted-touch')
  require(pages.length === PLAN.pages, 'preload-count')
  const windows = [open.window]
  for (const [i, page] of pages.entries()) {
    const { before, after, back, phases } = page
    require(before.first === windows.at(-1).first && after.first < before.first &&
      after.last === rounds && page.loaded && page.crossed && page.newlyMounted && page.preloadMs > 0 &&
      phases.some(p => p.status === 'loading') && phases.at(-1)?.status === 'idle' &&
      back.window.tail && back.window.top > after.top && back.window.first === after.first, 'preload-' + (i + 1))
    windows.push(before, after, back.window)
  }
  const preloadMs = timings(pages.map(page => page.preloadMs))
  require(sweeps.length === PLAN.cycles && sweeps.every(s => s.gaps.length === PLAN.frames &&
    s.moved >= PLAN.frames * 0.9 && s.distance > s.window.viewport && s.up >= s.distance * 0.85 &&
    s.down >= s.distance * 0.85 && s.window.first === windows.at(-1).first), 'active-scroll')
  windows.push(...sweeps.map(s => s.window), stream.window)
  const dom = { maxMountedTurns: Math.max(...windows.map(w => w.mountedTurns)),
    maxRows: Math.max(...windows.map(w => w.rows)), maxElements: Math.max(...windows.map(w => w.elements)),
    maxLoadedTurns: Math.max(...windows.map(w => w.loadedTurns)),
    mountedBelowLoadedObserved: windows.some(w => w.mountedTurns < w.loadedTurns),
    firstTurnByPage: [open.window.first, ...pages.map(p => p.after.first)],
    mountedTurnsByPage: [open.window.mountedTurns, ...pages.map(p => p.after.mountedTurns)] }
  dom.withinBudget = dom.maxMountedTurns <= LIMITS.mountedTurns && dom.maxRows <= LIMITS.rows
  dom.pressureReached = rounds - windows.at(-1).first + 1 > LIMITS.mountedTurns
  require(windows.every(w => w.first > 0 && w.last >= rounds && w.last <= rounds + 1 &&
    w.loadedTurns === w.last - w.first + 1 && w.loadedMessages === w.loadedTurns * 2 &&
    w.mountedTurns > 0 && w.rows >= w.mountedTurns && w.elements > w.rows && w.visibleReplies > 0 &&
    w.viewport > 0 && w.height > w.viewport), 'rendered-window')
  require(dom.withinBudget, 'dom-window')
  require(dom.pressureReached, 'dom-pressure')
  require(stream.sent === PLAN.chunks && stream.elapsedMs >= PLAN.chunks * PLAN.paceMs * 0.95 &&
    stream.growth >= 10 && stream.chars > 8192 && stream.settled && stream.window.last === rounds + 1 &&
    stream.gaps.length >= 100 && stream.firstDeltaMs > 0, 'live-render')
  require(stream.confirmedText && stream.inputs.length === PLAN.text.length &&
    stream.inputs.every((item, index) => item.data === PLAN.text[index] && item.trusted && item.focused &&
      item.confirmed && item.overlap && item.dispatchMs >= 0 && item.nextRafMs >= item.dispatchMs &&
      item.paintMs >= item.nextRafMs), 'input-witness')
  const nextRafMs = timings(stream.inputs.map(input => input.nextRafMs))
  const inputPaintMs = timings(stream.inputs.map(input => input.paintMs))
  require(inputPaintMs.p95 <= LIMITS.inputP95Ms, 'input-p95')
  const scroll = sweeps.flatMap(s => s.gaps), preload = pages.flatMap(p => p.gaps)
  require(pages.every(page => page.gaps.length >= 15), 'preload-frames')
  const frames = { scroll: timings(scroll), preload: timings(preload), stream: timings(stream.gaps),
    active: timings([...scroll, ...preload, ...stream.gaps]) }
  for (const [phase, stats] of Object.entries(frames)) {
    require(stats.p95 <= LIMITS.frameP95Ms, phase + '-p95')
    require(stats.over50Fraction <= LIMITS.over50Fraction, phase + '-over50')
  }
  const required = ['baseline', 'open', ...pages.map((_, i) => 'preload-' + (i + 1)), 'cycle-1', 'stream', 'settled']
  require(required.every(stage =>
    memory.some(sample => sample.stage === stage)), 'memory-stages')
  const pss = { mainKiB: memorySeries(memory, 'mainKiB'), rendererKiB: memorySeries(memory, 'rendererKiB'),
    combinedKiB: memorySeries(memory.map(sample => ({ ...sample, total: sample.mainKiB + sample.rendererKiB })), 'total') }
  const heapBytes = memorySeries(memory, 'heapBytes')
  for (const [process, series] of Object.entries(pss)) {
    require(!series.increasing || series.steadyGrowth <= LIMITS.sustainedGrowthKiB, 'pss-growth-' + process)
  }
  require(screenshots.length === 3 && screenshots.map(s => s.stage).join() === 'open,preload,settled' &&
    screenshots.every(s => s.bytes > 1024 && s.width > 0 && s.height > 0 && /^[0-9a-f]{64}$/.test(s.sha256)) &&
    new Set(screenshots.map(s => s.sha256)).size === 3, 'screenshots')
  return { failures, frames, nextRafMs, inputPaintMs, preloadMs, dom, calibration, pss, heapBytes }
}
