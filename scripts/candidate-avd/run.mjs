import {spawn} from 'node:child_process'
import {writeFileSync, readFileSync} from 'node:fs'
import {once} from 'node:events'
import {modelFixture} from './provider.mjs'
import {assertPlugins,command,coldUi,companionStatus,exercise,marker,reply,required,rpc,waitFor} from './session.mjs'

const pkg = 'com.dsharnessmobile.shell'
const dir = '.deploy-tmp/avd/'
const out = dir + 'evidence/'
const adb = (...args) => command('adb', ['-s','emulator-5554',...args])
const shell = async (...args) => (await adb('shell',...args)).toString().trim()
const capture = async label => writeFileSync(out + label + '.png', await adb('exec-out','screencap','-p'))
async function hierarchy() {
  const path = '/sdcard/avd-only-' + Date.now() + '.xml'
  await shell('uiautomator','dump',path)
  return shell('cat',path)
}
const note = message => console.log('[avd] ' + message)
const identity = JSON.parse(readFileSync(out + 'identity.json'))
const legacy = process.env.IMAGE === 'webview83'
const {server,state} = modelFixture(marker,reply)
let socket, agent, firstPid, installed = false

let step = 'setup', result = '', uid, targetPid, targetUrl, debugPort
function stage(name) {
  if (step !== name) note('Step: ' + name)
  step = name
}
const started = Date.now()
const timeline = []
async function snapshot(pid, running, ui) {
  // Store only counters and known categories, never the hierarchy, URLs or raw logs.
  const current = await shell('pidof',pkg).catch(()=>null)
  const focus = (await shell('dumpsys','window').catch(()=>''))
    .split('\n').find(line=>line.includes('mCurrentFocus='))
  const free = (await shell('df','-k','/data').catch(()=>'')).split('\n').at(-1).split(/\s+/)[3]
  const raw = pid ? (await adb('logcat','--pid='+pid,'-d','-v','brief','dsh-engine:I','AndroidRuntime:E','libc:F','*:S')
    .catch(()=>'')).toString() : ''
  const row = {
    seconds:Math.round((Date.now()-started)/1000),step,
    samePid:!!pid && current === pid, engine:running, ui,
    foreground: !focus ? 'unknown' : focus.includes(pkg) ? (focus.includes('MainActivity') ? 'main' : 'app')
      : /launcher/i.test(focus) ? 'launcher' : 'other',
    freeKiB:/^\d+$/.test(free) ? Number(free) : null,
    refreshed: raw.includes('snapshot refreshed'),
    extractionFailed:/snapshot (?:refresh (?:refused|aborted|failed|handling failed)|extract failed)|staged runtime incomplete/.test(raw),
    startFailed:/engine start (?:failed|refused)|CANNOT LINK EXECUTABLE/.test(raw),
    crash:raw.match(/FATAL EXCEPTION|Fatal signal (?:\d+)|OutOfMemoryError|No space left on device/)?.[0] ?? null
  }
  timeline.push(row)
  writeFileSync(out+'stages.json',JSON.stringify(timeline,null,2))
  note(JSON.stringify(row))
}

async function coldDiagnostics() {
  // Reduce to a provider identity and the first error class/location. Never retain a URL or log line.
  if (!firstPid) return {}
  const raw = (await adb('logcat','--pid='+firstPid,'-d','-v','brief','WebViewFactory:I','chromium:V','*:S')).toString()
  const loaded = raw.match(/WebViewFactory.*Loading ([\w.]+) version ([0-9.]+)/)
  const errors = raw.split('\n').filter(line => /chromium|CONSOLE/i.test(line)
    && /Error|failed to (?:load|fetch)|unexpected (?:token|identifier)/i.test(line))
  const first = errors.find(line=>/SyntaxError|ReferenceError|TypeError|RangeError|failed to (?:load|fetch)/i.test(line)) ?? errors[0]
  const evidence = {
    provider:loaded?.[1],version:loaded?.[2],
    firstError:first ? {
      kind:first.match(/SyntaxError|ReferenceError|TypeError|RangeError|failed to (?:load|fetch)/i)?.[0] || 'unclassified Chromium error',
      token:first.match(/Unexpected token ['"]([?<>:;&|=.+*!()-]{1,4})['"]/)?.[1],
      consoleLine:first.match(/CONSOLE\((\d+)\)/)?.[1],
      asset:first.match(/\/([a-zA-Z0-9_.-]{1,90}\.m?js)\b/)?.[1]
    } : null
  }
  writeFileSync(out+'cold-webview.json',JSON.stringify(evidence,null,2))
  return evidence
}

// A screenshot or HTTP 200 alone cannot prove an app-owned engine.
async function engine(uid) {
  return (await shell('ps','-A','-w','-o','UID,PID,ARGS')).split('\n').some(line =>
    line.trim().split(/\s+/)[0] === uid && line.includes('/@deepseek-ai/dsh/lib/bin.js'))
}

async function hasTarget() {
  if (!debugPort) return null
  try {
    const targets = await fetch('http://127.0.0.1:' + debugPort + '/json/list',
      {signal:AbortSignal.timeout(3000)}).then(r=>r.json())
    return targets.find(t => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url)
      && (!targetUrl || t.webSocketDebuggerUrl === targetUrl)) || null
  } catch { return null }
}

async function connect() {
  targetPid = await waitFor('instrumented app pid',async()=>{
    try { return (await shell('pidof',pkg)).match(/^\d+$/)?.[0] } catch { return null }
  })
  debugPort = (await adb('forward','tcp:0','localabstract:webview_devtools_remote_' + targetPid)).toString().trim()
  const page = await waitFor('app-owned loopback target',hasTarget,100)
  targetUrl = page.webSocketDebuggerUrl
  const path = new URL(targetUrl).pathname
  socket = new WebSocket('ws://127.0.0.1:' + debugPort + path)
  await once(socket,'open',{signal:AbortSignal.timeout(10000)})
  let id = 0
  return (fn,args=null) => new Promise((resolve,reject) => {
    const key = ++id
    const timeout = setTimeout(()=>fail('CDP timeout'),15000)
    function clear() {
      clearTimeout(timeout)
      socket.removeEventListener('message',receive)
      socket.removeEventListener('close',lost)
      socket.removeEventListener('error',lost)
    }
    function fail(reason) {
      clear()
      reject(Error(reason + ' at ' + step + ' #' + key))
    }
    function lost() { fail('CDP disconnected') }
    function receive(event) {
      const message = JSON.parse(event.data)
      if (message.id !== key) return
      if (message.error || message.result?.exceptionDetails) return fail('WebView evaluation failed')
      clear()
      resolve(message.result.result.value)
    }
    if (socket.readyState !== WebSocket.OPEN) return lost()
    socket.addEventListener('message',receive)
    socket.addEventListener('close',lost)
    socket.addEventListener('error',lost)
    socket.send(JSON.stringify({id:key, method:'Runtime.evaluate', params:{
      expression:'(' + fn.toString() + ')(' + JSON.stringify(args) + ')', awaitPromise:true, returnByValue:true
    }}))
  })
}

async function main() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || ![await shell('getprop','ro.kernel.qemu'),await shell('getprop','ro.boot.qemu')].includes('1')
      || await shell('getprop','ro.product.cpu.abi') !== 'x86_64'
      || await shell('getprop','ro.build.version.sdk') !== (legacy ? '30' : '35')
      || (await shell('pm','list','packages',pkg)).includes(pkg)) throw Error('require clean matching AVD')
  const provider = (await shell('dumpsys','webviewupdate')).match(/Current WebView package \(name, version\): \(([\w.]+), ([0-9.]+)\)/)
  if (!provider || (legacy ? provider[1] !== 'com.android.webview' || provider[2] !== '83.0.4103.120'
    : Number(provider[2].split('.')[0]) < 110)) throw Error('wrong or absent WebView provider')
  const installedVersion = (await shell('dumpsys','package',provider[1])).match(/versionName=([0-9.]+)/)?.[1]
  if (installedVersion !== provider[2]) throw Error('WebView package identity mismatch')
  const environment = {api:legacy?30:35,webview:provider[1],version:provider[2],kind:'emulator'}
  writeFileSync(out+'avd.json',JSON.stringify(environment))
  note(JSON.stringify(environment))
  await adb('install',dir+'candidate.apk')
  installed = true
  uid = (await shell('pm','list','packages','-U',pkg)).match(/\buid:(\d+)/)?.[1]
  if (!(Number(uid) >= 10000)) throw Error('not an app UID')
  note('First launch: unmodified candidate; no instrumentation installed')
  await shell('am','start','-W','-n',pkg+'/.MainActivity')
  firstPid = await shell('pidof',pkg)
  if (!/^\d+$/.test(firstPid)) throw Error('missing launcher process')
  stage('cold-engine')
  let nextSample = 0
  await waitFor('first engine, foreground workbench and visible WebView',async()=>{
    const running = await engine(uid)
    const sample = Date.now() >= nextSample
    if (!running && !sample) return false
    const tree = await hierarchy().catch(()=>null)
    const ui = tree ? coldUi(tree) : null
    const ready = running && ui?.webview && ui.workbench
    stage(!running ? 'cold-engine' : !ui?.webview ? 'cold-webview' : !ui.workbench ? 'cold-workbench' : 'cold-ready')
    if (sample || ready) {
      await snapshot(firstPid,running,ui)
      nextSample = Date.now() + 15000
    }
    return ready
  },200)
  await capture('cold')
  const loaded = await coldDiagnostics()
  if (loaded.provider !== provider[1] || loaded.version !== provider[2]) throw Error('cold WebViewFactory identity mismatch')
  await shell('am','force-stop',pkg)
  await waitFor('previous engine stopped',async()=>!await engine(uid))
  await adb('install','-t',dir+'instrument.apk')
  await new Promise(resolve=>server.listen(18651,'127.0.0.1',resolve))
  await adb('reverse','tcp:18651','tcp:18651')
  note('Second launch: test-only localhost model, WebView and input checks')
  agent = spawn('adb',['-s','emulator-5554','shell','am','instrument','-w','-r','org.dsh.avdsmoke/.Smoke'])
  stage('instrument-connect')
  agent.stdout.on('data',d=>{ result += d })
  agent.stderr.resume()
  const completed = once(agent,'close').catch(()=>[null])
  agent.on('close',code=>note(JSON.stringify({step,exit:code,...companionStatus(result)})))
  const evaluate = await connect()
  stage('instrument-composer')
  await waitFor('engine and UI',async()=>await engine(uid) && evaluate(()=>!!document.querySelector('[data-composer-card]')),90)
  stage('plugin-inventory')
  const inventory = await rpc(evaluate,'pluginInventory/list',{})
  assertPlugins(inventory.entries)
  note('Active mobile plugins: ' + required.join(', '))
  const session = await exercise({evaluate,capture,stage,
    path:'/data/data/' + pkg + '/files/home/MobileSmoke',
    async tap({x,y,dpr}) {
      const xml = await hierarchy()
      const rect = xml.match(/class="android\.webkit\.WebView"[^>]*bounds="\[(\d+),(\d+)\]/)
      if (!rect) throw Error('WebView bounds unavailable')
      await shell('input','tap',String(Math.round(x*dpr+Number(rect[1]))),String(Math.round(y*dpr+Number(rect[2]))))
    },
    type: value => shell('input','text',value)})
  if (!state.turns || !await engine(uid)) throw Error('missing local provider or engine')
  stage('companion-confirm')
  state.done = true
  const [code] = await completed
  if (code !== 0 || !result.includes('smoke=cold-log-and-session') || !result.includes('INSTRUMENTATION_CODE: -1')) {
    throw Error('test companion did not confirm engine evidence')
  }
  writeFileSync(out+'acceptance.json',JSON.stringify({identity, environment, uid, plugins:required, session,
    model:'local Messages fixture', requests:state.turns, result:'x86_64 AVD only'},null,2))
  note('Verified original APK cold launch and completed local round-trip on x86_64 AVD')
}

try { await main() } catch (error) {
  if (installed) {
    try { await capture('failed') } catch {}
    if (!agent) {
      try { await coldDiagnostics() } catch {}
    }
    try {
      await snapshot(agent ? targetPid : firstPid, await engine(uid))
      if (agent) {
        const status = {step, exit:agent.exitCode, ...companionStatus(result),
          targetAlive:!!await hasTarget(),socketState:socket?.readyState ?? null}
        note(JSON.stringify(status))
        writeFileSync(out+'companion.json',JSON.stringify(status,null,2))
      }
    } catch { note('device diagnostics unavailable') }
  }
  console.error(String(error.message).split('\n')[0].slice(0,180))
  process.exitCode = 1
} finally {
  socket?.close()
  agent?.kill()
  server.closeAllConnections()
  server.close()
}
