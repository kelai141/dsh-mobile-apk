import {execFileSync, spawn} from 'node:child_process'
import {writeFileSync, readFileSync} from 'node:fs'
import {once} from 'node:events'
import {modelFixture} from './provider.mjs'
import {assertPlugins,exercise,marker,reply,required,rpc,waitFor} from './session.mjs'

const pkg = 'com.dsharnessmobile.shell'
const dir = '.deploy-tmp/avd/'
const out = dir + 'evidence/'
const adb = (...args) => execFileSync('adb', ['-s','emulator-5554',...args], {timeout:60000, maxBuffer:12000000})
const shell = (...args) => adb('shell',...args).toString().trim()
const capture = label => writeFileSync(out + label + '.png', adb('exec-out','screencap','-p'))
function hierarchy() {
  const path = '/sdcard/avd-only-' + Date.now() + '.xml'
  shell('uiautomator','dump',path)
  return shell('cat',path)
}
const note = message => console.log('[avd] ' + message)
const identity = JSON.parse(readFileSync(out + 'identity.json'))
const legacy = process.env.IMAGE === 'webview83'
const {server,state} = modelFixture(marker,reply)
let socket, agent, firstPid, installed = false

function coldDiagnostics() {
  // Reduce to a provider identity and the first error class/location. Never retain a URL or log line.
  if (!firstPid) return {}
  const raw = adb('logcat','--pid='+firstPid,'-d','-v','brief','WebViewFactory:I','chromium:V','*:S').toString()
  const loaded = raw.match(/WebViewFactory.*Loading ([\w.]+) version ([0-9.]+)/)
  const first = raw.split('\n').find(line => /chromium|CONSOLE/i.test(line)
    && /Error|failed to (?:load|fetch)|unexpected (?:token|identifier)/i.test(line))
  const evidence = {
    provider:loaded?.[1],version:loaded?.[2],
    firstError:first ? {
      kind:first.match(/SyntaxError|ReferenceError|TypeError|RangeError|failed to (?:load|fetch)/i)?.[0] || 'load or parse error',
      token:first.match(/Unexpected token ['"]([?<>:;&|=.+*!()-]{1,4})['"]/)?.[1],
      consoleLine:first.match(/CONSOLE\((\d+)\)/)?.[1],
      asset:first.match(/\/([a-zA-Z0-9_.-]{1,90}\.m?js)\b/)?.[1]
    } : null
  }
  writeFileSync(out+'cold-webview.json',JSON.stringify(evidence,null,2))
  return evidence
}

// A screenshot or HTTP 200 alone cannot prove an app-owned engine.
function engine(uid) {
  return shell('ps','-A','-w','-o','UID,PID,ARGS').split('\n').some(line =>
    line.trim().split(/\s+/)[0] === uid && line.includes('/@deepseek-ai/dsh/lib/bin.js'))
}

async function connect() {
  const pid = await waitFor('instrumented app pid',()=>{
    try { return shell('pidof',pkg).match(/^\d+$/)?.[0] } catch { return null }
  })
  const port = adb('forward','tcp:0','localabstract:webview_devtools_remote_' + pid).toString().trim()
  const page = await waitFor('app-owned loopback target',async()=>{
    try {
      const targets = await fetch('http://127.0.0.1:' + port + '/json/list',{signal:AbortSignal.timeout(3000)}).then(r=>r.json())
      return targets.find(t => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url))
    } catch { return null }
  },100)
  const path = new URL(page.webSocketDebuggerUrl).pathname
  socket = new WebSocket('ws://127.0.0.1:' + port + path)
  await once(socket,'open',{signal:AbortSignal.timeout(10000)})
  let id = 0
  return (fn,args=null) => new Promise((resolve,reject) => {
    const key = ++id
    const timeout = setTimeout(()=>reject(Error('CDP timeout')),15000)
    function receive(event) {
      const message = JSON.parse(event.data)
      if (message.id !== key) return
      socket.removeEventListener('message',receive)
      clearTimeout(timeout)
      if (message.error || message.result?.exceptionDetails) reject(Error('WebView evaluation failed at step ' + key))
      else resolve(message.result.result.value)
    }
    socket.addEventListener('message',receive)
    socket.send(JSON.stringify({id:key, method:'Runtime.evaluate', params:{
      expression:'(' + fn.toString() + ')(' + JSON.stringify(args) + ')', awaitPromise:true, returnByValue:true
    }}))
  })
}

async function main() {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || ![shell('getprop','ro.kernel.qemu'),shell('getprop','ro.boot.qemu')].includes('1')
      || shell('getprop','ro.product.cpu.abi') !== 'x86_64'
      || shell('getprop','ro.build.version.sdk') !== (legacy ? '30' : '35')
      || shell('pm','list','packages',pkg).includes(pkg)) throw Error('require clean matching AVD')
  const provider = shell('dumpsys','webviewupdate').match(/Current WebView package \(name, version\): \(([\w.]+), ([0-9.]+)\)/)
  if (!provider || (legacy ? provider[1] !== 'com.android.webview' || provider[2] !== '83.0.4103.120'
    : Number(provider[2].split('.')[0]) < 110)) throw Error('wrong or absent WebView provider')
  const installedVersion = shell('dumpsys','package',provider[1]).match(/versionName=([0-9.]+)/)?.[1]
  if (installedVersion !== provider[2]) throw Error('WebView package identity mismatch')
  const environment = {api:legacy?30:35,webview:provider[1],version:provider[2],kind:'emulator'}
  writeFileSync(out+'avd.json',JSON.stringify(environment))
  note(JSON.stringify(environment))
  adb('install',dir+'candidate.apk')
  installed = true
  const uid = shell('pm','list','packages','-U',pkg).match(/\buid:(\d+)/)?.[1]
  if (!(Number(uid) >= 10000)) throw Error('not an app UID')
  note('First launch: unmodified candidate; no instrumentation installed')
  shell('am','start','-W','-n',pkg+'/.MainActivity')
  firstPid = shell('pidof',pkg)
  if (!/^\d+$/.test(firstPid)) throw Error('missing launcher process')
  await waitFor('first engine, foreground workbench and visible WebView',()=>{
    if (!engine(uid)) return false
    try {
      const tree = hierarchy()
      return tree.includes('android.webkit.WebView') && /Choose workspace|Preview Notice|New session|选择工作区|新建会话/.test(tree)
    } catch { return false }
  },200)
  capture('cold')
  const loaded = coldDiagnostics()
  if (loaded.provider !== provider[1] || loaded.version !== provider[2]) throw Error('cold WebViewFactory identity mismatch')
  shell('am','force-stop',pkg)
  await waitFor('previous engine stopped',()=>!engine(uid))
  adb('install','-t',dir+'instrument.apk')
  await new Promise(resolve=>server.listen(18651,'127.0.0.1',resolve))
  adb('reverse','tcp:18651','tcp:18651')
  note('Second launch: test-only localhost model, WebView and input checks')
  agent = spawn('adb',['-s','emulator-5554','shell','am','instrument','-w','-r','org.dsh.avdsmoke/.Smoke'])
  let result = ''
  agent.stdout.on('data',d=>{ result += d })
  const completed = once(agent,'exit')
  const evaluate = await connect()
  await waitFor('engine and UI',()=>engine(uid) && evaluate(()=>!!document.querySelector('[data-composer-card]')),90)
  const inventory = await rpc(evaluate,'pluginInventory/list',{})
  assertPlugins(inventory.entries)
  note('Active mobile plugins: ' + required.join(', '))
  const session = await exercise({evaluate,capture,
    path:'/data/data/' + pkg + '/files/home/MobileSmoke',
    tap({x,y,dpr}) {
      const xml = hierarchy()
      const rect = xml.match(/class="android\.webkit\.WebView"[^>]*bounds="\[(\d+),(\d+)\]/)
      if (!rect) throw Error('WebView bounds unavailable')
      shell('input','tap',String(Math.round(x*dpr+Number(rect[1]))),String(Math.round(y*dpr+Number(rect[2]))))
    },
    type: value => shell('input','text',value)})
  if (!state.turns || !engine(uid)) throw Error('missing local provider or engine')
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
    try { capture('failed') } catch {}
    try { coldDiagnostics() } catch {}
  }
  console.error(String(error.message).split('\n')[0].slice(0,180))
  process.exitCode = 1
} finally {
  socket?.close()
  agent?.kill()
  server.closeAllConnections()
  server.close()
}
