// 仅面向可销毁的独立 Android Studio AVD。所有 ADB 命令均定向，不选择默认设备。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { selectEngineTarget } from './verify-state-sync.mjs'
import { pssKiB } from './verify-long-chat-040.metrics.mjs'
import { VERSION } from './verify-long-chat-040.seed.mjs'

const PKG = 'com.dsharnessmobile.shell'
const accepted = (condition, label) => { if (!condition) throw Error(label) }

export function validateSelection(serial, expected) {
  accepted(/^emulator-\d{4,5}$/.test(serial) && /^[A-Za-z0-9._-]{1,100}$/.test(expected), 'explicit-avd-required')
}

export function checkIdentity(serial, expected, observed, qemu) {
  validateSelection(serial, expected)
  accepted(qemu === '1' && observed.split(/\r?\n/)[0] === expected, 'avd-mismatch')
}

export function findRenderer(processes) {
  const rows = processes.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(([pid, name]) => /^\d+$/.test(pid) && (/webview.*:sandboxed_process/i.test(name) || name?.startsWith(PKG + ':sandboxed_process')))
  accepted(rows.length === 1, 'need-one-isolated-webview-renderer')
  return Number(rows[0][0])
}

export function pngInfo(data) {
  accepted(data.length > 1024 && data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    data.toString('ascii', 12, 16) === 'IHDR' && data.subarray(-12).toString('hex') === '0000000049454e44ae426082',
    'invalid-screencap')
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex') }
}

function execute(serial, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('adb', ['-s', serial, ...args], {
      windowsHide: true, encoding: 'buffer', maxBuffer: 24 * 1024 * 1024, timeout: input ? 240000 : 18000,
    }, (error, stdout) => {
      // 不把命令行、页面正文、原始 dumpsys、子进程环境或 stderr 收进报告。
      if (error) reject(Error('adb-' + args[0] + '-' + (error.killed ? 'timeout' : error.code)))
      else resolve(stdout)
    })
    child.stdin?.on('error', () => {}) // 管道早关由退出状态及输出结构双重校验。
    child.stdin?.end(input)
  })
}

export function apkProgram(id, rounds, nativeRoot) {
  const source = readFileSync(new URL('./verify-long-chat-040.seed.mjs', import.meta.url), 'utf8')
  const native = nativeRoot
    ? 'process.env.DSH_NATIVE_LIB_DIR=' + JSON.stringify(nativeRoot) + ' + (process.arch === "arm64" ? "/arm64" : "/x86_64")'
    : ''
  return source + '\n' + native + '\ntry { console.log("LC040 " + JSON.stringify(await seedApk(' +
    JSON.stringify(id) + ',' + JSON.stringify(rounds) + '))) } catch (e) {' +
    'console.log("LC040 " + JSON.stringify({error:/^[a-z0-9-]+$/i.test(e.message) ? e.message : e.code || e.name})) }\n'
}

// 用引擎自己的库路径和 linker64 启动，脚本经标准输入传入，不推文件，不取引擎进程环境。
const NODE = [
  'F="$PWD/files"', 'P="$F/usr"',
  'export LD_LIBRARY_PATH="$P/lib" LD_PRELOAD="$P/lib/libtermux-exec-ld-preload.so"',
  'export TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE=force TERMUX_EXEC__EXECVE_CALL__INTERCEPT=1',
  'export TERMUX__ROOTFS="$F" TERMUX__PREFIX="$P" TERMUX_APP__DATA_DIR="$PWD"',
  'export TERMUX_APP__LEGACY_DATA_DIR="/data/data/' + PKG + '"',
  'export HOME="$F/home" DSH_HOME="$F/home/.dsh" TMPDIR="$F/home/tmp" OPENSSL_CONF="$P/etc/tls/openssl.cnf"',
  'exec /system/bin/linker64 "$P/bin/node" --input-type=module -',
].join('; ')

export function avd(options, run = execute, request = fetch) {
  const { serial, avd: name } = options
  validateSelection(serial, name)
  let port, pid, rendererPid, nativeRoot, verifiedFingerprint
  const raw = (args, input) => run(serial, args, input)
  const text = async (...args) => (await raw(args)).toString('utf8').trim()
  const shell = (...args) => text('shell', ...args)
  const asApp = (...args) => shell('run-as', PKG, ...args)
  const fingerprint = async () => {
    await asApp('sh', '-c', "'test ! -e files/.snapshot-transaction'").catch(() => { throw Error('snapshot-refresh-or-run-as') })
    const value = await asApp('cat', 'files/.snapshot-fingerprint')
    accepted(/^[a-f0-9]{64}$/i.test(value), 'snapshot-fingerprint')
    return value
  }
  async function foreground() {
    const line = (await shell('dumpsys', 'window', 'windows')).split(/\r?\n/).find(row => row.includes('mCurrentFocus='))
      ?? (await shell('dumpsys', 'window')).split(/\r?\n/).find(row => row.includes('mCurrentFocus='))
    accepted(line?.includes(PKG + '/') && line.includes('MainActivity'), 'main-activity-not-focused')
  }
  const renderer = async () => findRenderer(await shell('ps', '-A', '-o', 'PID,NAME'))
  async function verify() {
    checkIdentity(serial, name, await text('emu', 'avd', 'name'), await shell('getprop', 'ro.kernel.qemu') || await shell('getprop', 'ro.boot.qemu'))
    await foreground()
    const fingerprintValue = await fingerprint()
    const pkg = JSON.parse(await asApp('cat', 'files/usr/lib/node_modules/@deepseek-ai/dsh/package.json'))
    accepted(pkg.name === '@deepseek-ai/dsh' && pkg.version === VERSION, 'wrong-engine')
    const endpoint = JSON.parse(await asApp('cat', 'files/.engine-endpoint.json'))
    accepted(endpoint.schema === 1 && Number.isInteger(endpoint.port) && endpoint.port >= 1024 && endpoint.port <= 65535, 'endpoint')
    pid = Number(await shell('pidof', PKG))
    accepted(Number.isSafeInteger(pid) && pid > 0, 'main-pid')
    rendererPid = await renderer()
    const socket = 'webview_devtools_remote_' + pid
    accepted((await shell('cat', '/proc/net/unix')).split(/\r?\n/).some(line => line.trim().endsWith('@' + socket)), 'debug-webview-socket')
    const app = await shell('dumpsys', 'package', PKG)
    const shellVersion = app.match(/\bversionName=([^\s]+)/)?.[1]
    accepted(shellVersion, 'shell-version')
    const baseApk = (await shell('pm', 'path', PKG)).split(/\r?\n/).find(line => line.endsWith('/base.apk'))
    accepted(baseApk?.startsWith('package:/data/app/'), 'apk-location')
    nativeRoot = baseApk.slice('package:'.length, -'base.apk'.length) + 'lib'
    const abi = await shell('getprop', 'ro.product.cpu.abilist')
    const api = Number(await shell('getprop', 'ro.build.version.sdk'))
    const origin = 'http://127.0.0.1:' + endpoint.port
    port = Number(await text('forward', 'tcp:0', 'localabstract:' + socket))
    accepted(Number.isInteger(port) && port > 0 && port <= 65535, 'forward')
    const response = await request('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(5000), redirect: 'error' })
    accepted(response.ok, 'debug-target-list')
    const ws = new URL(selectEngineTarget(await response.json(), origin))
    accepted(ws.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(ws.hostname) &&
      Number(ws.port) === port && /^\/devtools\/page\/[\w.-]+$/.test(ws.pathname) &&
      !ws.search && !ws.hash && !ws.username && !ws.password, 'debug-target-address')
    ws.hostname = '127.0.0.1'
    verifiedFingerprint = fingerprintValue
    return { ws: ws.href, device: { serial, avd: name, abi, api, pid, rendererPid, shellVersion,
      engine: pkg.version, origin, fingerprint: fingerprintValue } }
  }
  async function seed(id) {
    accepted(verifiedFingerprint && verifiedFingerprint === await fingerprint(), 'snapshot-changed-before-seed')
    await foreground()
    const out = await raw(['shell', '-T', 'run-as ' + PKG + " sh -c '" + NODE + "'"], apkProgram(id, options.rounds, nativeRoot))
    const lines = out.toString('utf8').split(/\r?\n/).filter(line => line.startsWith('LC040 '))
    accepted(lines.length === 1, 'seed-no-receipt')
    const receipt = JSON.parse(lines[0].slice(6))
    if (receipt.error) throw Error('seed-' + String(receipt.error).slice(0, 80))
    accepted(receipt.id === id && receipt.rounds === options.rounds && receipt.engine === VERSION, 'seed-mismatch')
    return receipt
  }
  async function memory() {
    const read = async id => pssKiB(await shell('dumpsys', 'meminfo', '-s', String(id)), id)
    const [mainKiB, rendererKiB] = await Promise.all([read(pid), read(rendererPid)])
    return { mainKiB, rendererKiB }
  }
  async function capture() {
    await foreground()
    return raw(['exec-out', 'screencap', '-p'])
  }
  async function finish() {
    await foreground()
    accepted(Number(await shell('pidof', PKG)) === pid && await renderer() === rendererPid, 'process-changed')
    return fingerprint()
  }
  return { verify, seed, memory, capture, finish, async close() {
    if (Number.isInteger(port) && port > 0) await text('forward', '--remove', 'tcp:' + port)
  } }
}

export async function connect(url) {
  const socket = new WebSocket(url)
  let lastId = 0
  const pending = new Map()
  const fail = () => {
    for (const { reject } of pending.values()) reject(Error('cdp-disconnected'))
    pending.clear()
  }
  socket.onerror = socket.onclose = fail
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    const { error, result } = message
    if (error) request.reject(Error('cdp-' + request.method + '-' + error.code))
    else if (result?.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? ''
      request.reject(Error(detail.match(/LC040:[a-z0-9-]+/i)?.[0] ?? 'cdp-page-exception-' + request.method))
    } else request.resolve(result)
  }
  const wait = (id, method, timeout) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(Error('cdp-timeout-' + method))
    }, timeout)
    pending.set(id, { method, resolve(value) { clearTimeout(timer); resolve(value) },
      reject(error) { clearTimeout(timer); reject(error) } })
  })
  socket.onopen = () => { pending.get(0)?.resolve(); pending.delete(0) }
  try { await wait(0, 'connect', 8000) } catch (error) { socket.close(); throw error }
  function send(method, params = {}, timeout = 20000) {
    accepted(socket.readyState === WebSocket.OPEN, 'cdp-closed')
    const id = ++lastId
    const response = wait(id, method, timeout)
    socket.send(JSON.stringify({ method, params, id }))
    return response
  }
  const evaluate = async expression => (await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  })).result.value
  return { send, evaluate, close: () => socket.close() }
}

export async function pageReady(cdp, origin, oldTimeOrigin) {
  const deadline = Date.now() + (oldTimeOrigin ? 90000 : 8000)
  do {
    try {
      const status = await cdp.evaluate('(' + (() => ({
        origin: location.origin, timeOrigin: performance.timeOrigin, width: innerWidth, height: innerHeight,
        dpr: devicePixelRatio, userAgent: navigator.userAgent, visible: !document.hidden && document.hasFocus(),
        ready: window.top === window && typeof window.androidBridge?.getImmersiveMode === 'function' &&
          typeof window.__dshOpenSession === 'function' && document.readyState === 'complete',
        occupied: !!document.querySelector('[data-chat-flow-kind]'),
        blocked: !!document.querySelector('#root[inert], [role="dialog"][aria-modal="true"]'),
      })).toString() + ')()')
      if (status.origin === origin && status.ready && status.visible && status.timeOrigin !== oldTimeOrigin) {
        accepted(!status.occupied, 'existing-chat-visible')
        accepted(!status.blocked, 'close-initial-dialogs')
        return status
      }
    } catch (error) {
      if (!oldTimeOrigin || error.message !== 'cdp-Runtime.evaluate--32000') throw error
    }
    await delay(200)
  } while (Date.now() < deadline)
  throw Error('main-webview-not-ready')
}
