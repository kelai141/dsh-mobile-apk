import {randomBytes} from 'node:crypto'
import {spawn} from 'node:child_process'
import {writeFileSync, readFileSync} from 'node:fs'
import {once} from 'node:events'
import {modelFixture} from './provider.mjs'
import {admitOfficialPrompt} from './official-prompt.mjs'
import {grantQuestionStep} from './grant-question.mjs'
import {assertPlugins,command,coldUi,companionStatus,exercise,marker,reply,required,rpc,sendDraft,tapControl,point,waitFor} from '../candidate-avd/session.mjs'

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
const {server,state,begin} = modelFixture(marker,reply)
let socket, agent, firstPid, installed = false, liveEvaluate

let step = 'setup', result = '', uid, targetPid, targetUrl, debugPort

let exitDiagnosticPromise
async function exitDiagnostics(phase) {
  const reasons=['UNKNOWN','EXIT_SELF','SIGNALED','LOW_MEMORY','CRASH','CRASH_NATIVE','ANR','INITIALIZATION_FAILURE','PERMISSION_CHANGE','EXCESSIVE_RESOURCE_USAGE','USER_REQUESTED','USER_STOPPED','DEPENDENCY_DIED','OTHER','FREEZER','PACKAGE_STATE_CHANGE','PACKAGE_UPDATED']
  const [exitInfo,systemLog,crashLog,kernelLog,mem]=await Promise.all([
    shell('dumpsys','activity','exit-info',pkg).catch(()=>''),
    adb('logcat','-d','-b','system','-v','brief','ActivityManager:I','ActivityTaskManager:I','lowmemorykiller:V','lmkd:V','*:S').then(x=>x.toString()).catch(()=>''),
    adb('logcat','-d','-b','crash','-v','brief').then(x=>x.toString()).catch(()=>''),
    adb('logcat','-d','-b','main','-v','brief','libc:F','DEBUG:F','AndroidRuntime:E','dsh-cua-starter:V','*:S').then(x=>x.toString()).catch(()=>''),
    shell('cat','/proc/meminfo').catch(()=>'')
  ])
  // Record only enum values and bounded counts for the isolated target.
  const rows=exitInfo.split(/(?=ApplicationExitInfo\s*#?\d*\s*:|ApplicationExitInfo\{)/).filter(s=>s.includes(pkg)||new RegExp('pid='+targetPid+'\\b').test(s))
    .slice(0,10).map(s=>{const reason=s.match(/\breason=(\d+)\s*\(([^)]+)\)/i);return {
      reasonCode:reason?Number(reason[1]):null,reason:reason&&reasons.includes(reason[2])?reason[2]:null,
      pid:s.match(/\bpid=(\d+)/)?.[1]===targetPid?'target':'other',
      status:Number(s.match(/\bstatus=(\d+)/)?.[1]??-1),
      importance:Number(s.match(/\bimportance=(\d+)/)?.[1]??-1),
      pssKiB:Number(s.match(/\bpss=(\d+)/)?.[1]??-1),
      rssKiB:Number(s.match(/\brss=(\d+)/)?.[1]??-1)
    }})
  const own=l=>l.includes(pkg)||new RegExp('(?:\\bpid[=: ]+|\\b)'+targetPid+'\\b','i').test(l)
  const cats=['Killing','kill process','has died','force-stop','Force stopping','low memory','lowmemorykiller','lmkd','am_crash','am_kill','called by','instrumentation','SIGKILL','SIGSEGV','SIGABRT','Fatal signal','FATAL EXCEPTION','OutOfMemoryError','ANR','security violation']
  const lines=(systemLog+'\n'+crashLog+'\n'+kernelLog).split('\n')
  const count=Object.fromEntries(cats.map(x=>[x,lines.filter(l=>own(l)&&l.toLowerCase().includes(x.toLowerCase())).length]))
  const status={phase,step,exitInfoAvailable:!!exitInfo,reasonRows:rows,categories:count,
    availableKiB:Number(mem.match(/MemAvailable:\s*(\d+)\s*kB/)?.[1]??-1),
    targetProcessStillRunning:!!await shell('pidof',pkg).catch(()=>null),engineRunning:await engine(uid).catch(()=>false)}
  const file=out+'process-exit-'+phase+'.json';writeFileSync(file,JSON.stringify(status,null,2));note(JSON.stringify(status))
}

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
  const request = (method,params) => new Promise((resolve,reject) => {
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
      resolve(message.result)
    }
    if (socket.readyState !== WebSocket.OPEN) return lost()
    socket.addEventListener('message',receive)
    socket.addEventListener('close',lost)
    socket.addEventListener('error',lost)
    socket.send(JSON.stringify({id:key,method,params}))
  })
  const evaluate=(fn,args=null)=>request('Runtime.evaluate',{
    expression:'(' + fn.toString() + ')(' + JSON.stringify(args) + ')', awaitPromise:true, returnByValue:true
  }).then(value=>value.result.value)
  // Real browser touch event sequence, not a direct submit RPC. Never replay a
  // dispatched start/end on ambiguous response. No UIAutomator during A11y.
  evaluate.touch=async ({x,y})=>{
    await request('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]})
    await request('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
  }
  return evaluate
}

async function checkState(evaluate) {
  return evaluate(()=>{
    const bridge=window.androidBridge
    const settings=JSON.parse(bridge.getPhoneControlStatus())
    const a11y=JSON.parse(bridge.a11yStatus())
    const virtual=JSON.parse(bridge.vdisplayStatus())
    return {managed:settings.managed,enabled:settings.enabled,ready:settings.connectorReady,
      a11y:settings.accessibility,shell:settings.shell,serviceConnected:a11y.enabled,
      systemEnabled:a11y.systemEnabled,scope:bridge.getScreenScope(),displayState:virtual.state,
      displayId:virtual.displayId??null}
  })
}
async function persistEvidence(label,device,expected) {
  const actual=await waitFor(label,async()=>{
    const v=await checkState(device.evaluate)
    return Object.entries(expected).every(([k,x])=>v[k]===x) && v
  },30)
  if(!state.device)state.device=[]
  state.device.push({label,...actual})
  writeFileSync(out+'cua-integration.json',JSON.stringify({scenarios:state.evidence,observations:state.device},null,2))
  return actual
}
async function setA11y(device,on) {
  // Dedicated test emulator only, same Android settings method as native MuMu
  // harness. Real system service binding and independent bridge readback required.
  const value=await shell('settings','get','secure','enabled_accessibility_services')
  const component=pkg+'/'+pkg+'.DeviceControlService'
  if(!['','null',component,pkg+'/.DeviceControlService'].includes(value))throw Error('unexpected accessibility settings on isolated AVD')
  if(on){
    await shell('settings','put','secure','enabled_accessibility_services',component)
    await shell('settings','put','secure','accessibility_enabled','1')
  }else{
    await shell('settings','put','secure','enabled_accessibility_services',"''")
    await shell('settings','put','secure','accessibility_enabled','0')
  }
  await waitFor('actual accessibility service '+on,async()=>{
    const v=await checkState(device.evaluate)
    return v.serviceConnected===on && v.systemEnabled===on
  },35)
}
// UIAutomator dump may temporarily suppress real accessibility services.
// Once testing A11y, dispatch the official WebView DOM control's click through
// the signed companion's CDP renderer. The actual UI handler runs; no RPC or
// private setting is called for permissions/consent/send. Match exact visible
// control and same session/draft again within the same evaluation.
async function clickDom(device,role,label=null,sid=null,prompt=null) {
  return device.evaluate(({role,label,sid,prompt})=>{
    const card=document.querySelector('[data-composer-card]')
    if(role==='send' && (document.documentElement.getAttribute('data-dsh-session-id')!==sid ||
      !card || ![...card.querySelectorAll('[contenteditable=true],textarea')].some(e=>(e.value??e.innerText??'').trim()===prompt)))return false
    const root=role==='send'||role==='editor'?card:document
    if(!root)return false
    const selector=role==='editor'?'[contenteditable=true],textarea':'button,[role=button],[role=menuitem],[role=menuitemradio]'
    const controls=[...root.querySelectorAll(selector)].filter(e=>{
      if(e.disabled||e.getAttribute('aria-disabled')==='true')return false
      const name=(e.getAttribute('aria-label')||e.innerText||'').trim()
      if(role==='send'&&!['Send message','发送消息'].includes(name))return false
      if(role==='label'&&name!==label)return false
      const r=e.getBoundingClientRect()
      return r.width>0&&r.height>0&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
    })
    if(controls.length!==1)return false
    const el=controls[0]
    if(role==='editor')el.focus()
    el.click()
    return true
  },{role,label,sid,prompt})
}
async function selectPermission(device,mode,labels){
  // Choose using visible official controls, verify selected label; never edit
  // session stores or permissions directly.
  const label=await waitFor('official access-mode picker',()=>device.evaluate(()=>{
    const candidates=[...document.querySelectorAll('[data-composer-card] button[aria-label]')]
      .map(e=>e.getAttribute('aria-label')).filter(x=>/Access mode|访问模式|权限模式|权限/.test(x))
    return candidates.length===1?candidates[0]:null
  }))
  if(labels.some(x=>label.includes(x)))return
  if(!await clickDom(device,'label',label))throw Error('access-mode picker not clickable')
  await waitFor('visible permission choice '+mode,async()=>{
    for(const value of labels)if(await clickDom(device,'label',value))return true
    return false
  },15)
  await waitFor('official selected permission '+mode,()=>device.evaluate(labels=>{
    return [...document.querySelectorAll('[data-composer-card] button[aria-label]')]
      .map(e=>e.getAttribute('aria-label')).some(x=>/Access mode|访问模式|权限模式|权限/.test(x)&&labels.some(l=>x.includes(l)))
  },labels),15)
}
function saveProgress(){
  const sc=state.scenario
  if(!sc)return
  writeFileSync(out+'cua-progress.json',JSON.stringify({finished:state.evidence,
    active:{scenario:sc.label,expected:sc.expect,reader:sc.reader,declared:sc.declared??null,
      methods:(sc.ops??[]).map(o=>o.method),timings:(sc.ops??[]).filter(o=>Number.isSafeInteger(o.durationMs)).map(o=>({method:o.method,ms:o.durationMs})),pending:sc.pending?.method??null,
      capabilities:sc.capabilities??null,capabilityObservation:sc.capabilityObservation??null,
      appHandleObserved:typeof sc.appHandle==='string',windowIdObserved:typeof sc.windowId==='string',
      seedSeen:sc.seedSeen===true,choiceSelected:sc.choiceSelected===true,reviewed:sc.reviewed===true,
      denied:sc.denied===true,action:sc.actionResult??null,textResult:sc.textResult??null,screenshot:sc.screenshot??null,screenCapture:sc.screenCapture??null,finished:sc.finished===true}},null,2))
}
async function sendScenario(device,sid,label,expect,reader,action=null,permitDiagnosticFailure=false) {
  stage('cua-'+label)
  const prompt='cua'+randomBytes(8).toString('hex')
  const answer='reply'+randomBytes(8).toString('hex')
  const sc=begin(label,prompt,expect,reader,answer,action)
  const startedAt=Date.now()
  const diagnosticFailure=()=>permitDiagnosticFailure&&sc.error&&sc.declared===true&&sc.ops.length===1&&sc.pending?.method==='getCapabilities'
  // After first send, the official workspace chip is absent. The HTML session
  // marker is the same official ID used by exercise() durable history and the
  // guarded send click below. Do not navigate or fall back to another session.
  await waitFor('exact mounted official session',()=>device.evaluate(expected=>document.documentElement.getAttribute('data-dsh-session-id')===expected,sid),15)
  // Exact public RC2 Typert SessionController.prompt contract. The first
  // ordinary round has already passed actual UI input and native touch.
  // Isolate CUA from unrelated composer layout on subsequent rounds by using
  // the same authenticated same-origin session admission route as the UI.
  // Unique request UUID, no retry on ambiguous response, no policy edits.
  const requestId=await admitOfficialPrompt(device.evaluate,sid,prompt)
  note('Accepted exact session/prompt through official authenticated controller')
  await waitFor('real official CUA turn '+label,async()=>{
    saveProgress()
    if(sc.finished){if(sc.error&&!diagnosticFailure())throw Error(label+': '+sc.error);return true}
    if(sc.pending?.method==='getApp'&&!sc.reviewed){
      // The official visible form is two-stage: exact allowed option then
      // Submit in the same scoped virtual-display question card.
      const phase=sc.choiceSelected?'submit':'select'
      const hit=await device.evaluate(grantQuestionStep,{sid,prompt,phase})
      if(hit){
        if(phase==='select'){sc.choiceSelected=true;note('Selected exact scoped official app grant choice')}
        else{sc.reviewed=true;note('Submitted selected scoped official app grant')}
      }
    }
    if(sc.pending?.method==='invoke'&&sc.action==='deny'&&!sc.denied){
      const visible=await device.evaluate(()=>/Allow this one node click on the authorized Android virtual screen\? The session remains read-only\./.test(document.body.innerText))
      if(visible)for(const label of ['Deny','Reject','拒绝','不允许']){
        if(await clickDom(device,'label',label)){sc.denied=true;break}
      }
    }
    return false
  },110)
  await waitFor('durable scenario reply',async()=>{
    const page=await rpc(device.evaluate,'session/events',{request:{address:{kind:'session',sessionId:sid}}})
    const records=page.records?.filter(x=>x.type==='event').map(x=>x.event)??[]
    const users=records.filter(x=>x.type==='user/message'&&JSON.stringify(x.data).includes(prompt))
    const assistants=records.filter(x=>x.type==='assistant/message'&&JSON.stringify(x.data).includes(diagnosticFailure()?'AVD_FAILURE':answer))
    return users.length===1&&JSON.stringify(users[0].data).includes(requestId)&&assistants.length===1&&users[0].seq<assistants[0].seq&&records.some(x=>x.type==='turn/end'&&x.seq>assistants[0].seq&&x.data?.reason?.kind==='completed')
  },40)
  saveProgress()
  await capture('cua-'+label)
  writeFileSync(out+'cua-integration.json',JSON.stringify({scenarios:state.evidence,observations:state.device},null,2))
  return diagnosticFailure()?{error:sc.error,elapsedMs:Date.now()-startedAt}:null
}
function uiNode(xml,labels,expectedPkg){
  const nodes=[...xml.matchAll(/<node\b[^>]+>/g)].map(x=>x[0])
  const candidates=nodes.map(n=>({
    pkg:n.match(/package="([^"]+)"/)?.[1],
    label:n.match(/text="([^"]*)"/)?.[1],
    desc:n.match(/content-desc="([^"]*)"/)?.[1],
    bounds:n.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)?.slice(1).map(Number)
  })).filter(n=>n.pkg===expectedPkg&&n.bounds&&labels.some(l=>n.label===l||n.desc===l))
  if(candidates.length!==1)return null
  const [l,t,r,b]=candidates[0].bounds
  return r>l&&b>t?[Math.round((l+r)/2),Math.round((t+b)/2)]:null
}
async function launchShizuku(device){
  stage('shizuku-startup')
  // Official predownloaded immutable release. Device adb must remain shell UID
  // 2000 (not adb root). Launch the app normally, then documented ADB command.
  if(await shell('id','-u')!=='2000')throw Error('non-shell ADB environment')
  await adb('install',dir+'shizuku.apk')
  const manager='moe.shizuku.privileged.api'
  const component=(await shell('cmd','package','resolve-activity','--brief','-a','android.intent.action.MAIN','-c','android.intent.category.LAUNCHER','-p',manager)).split('\n').at(-1)
  if(!component?.startsWith(manager+'/'))throw Error('Shizuku manager launcher absent')
  await shell('am','start','-W','-n',component)
  const startup={version:'13.5.4',shellUid:2000,abi:'x86_64',method:'official-start.sh',scriptPresent:false}
  const saveStartup=()=>writeFileSync(out+'shizuku-startup.json',JSON.stringify(startup,null,2))
  saveStartup()
  // The immutable v13.5.4 release uses its own generated start.sh. The direct
  // libshizuku.so command was introduced only in v13.6.0. Never use su/root,
  // force a permission or substitute an undocumented execution path.
  const script='/sdcard/Android/data/'+manager+'/start.sh'
  await waitFor('official Shizuku generated start.sh',async()=>{
    const result=await shell('ls',script).catch(()=>null)
    return result?.endsWith('/start.sh')
  },30)
  startup.scriptPresent=true;saveStartup()
  const classify=text=>{
    if(/permission denied|access denied/i.test(text))return 'permission-denied'
    if(/no such file|inaccessible|not found/i.test(text))return 'missing-script-or-binary'
    if(/cannot link executable|exec format|wrong architecture/i.test(text))return 'binary-link-or-abi'
    if(/securityexception|not allowed/i.test(text))return 'android-security-refusal'
    if(/starter exit with 0|success/i.test(text))return 'starter-success-reported'
    return 'other'
  }
  try{
    const result=await shell('sh',script)
    startup.exit=0;startup.result=classify(result);saveStartup()
  }catch(error){
    startup.exit=Number.isSafeInteger(error.code)?error.code:null
    startup.result=classify(String(error.stdout??'')+' '+String(error.stderr??''))
    saveStartup()
    throw Error('official Shizuku start.sh failed: '+startup.result)
  }
  await shell('am','start','-W','-n',pkg+'/.MainActivity')
  await waitFor('Shizuku running',()=>device.evaluate(()=>{
    const v=JSON.parse(window.androidBridge.shizukuStatus())
    return v.installed===true&&v.running===true
  }),35)
  startup.managerRunning=true;saveStartup()
  await device.evaluate(()=>window.androidBridge.requestShizukuPermission())
  const grant=await waitFor('real Shizuku grant dialog',async()=>uiNode(await hierarchy(),
    ['Allow all the time','Allow','始终允许','允许'],manager),35)
  startup.realGrantDialog=true;saveStartup()
  await capture('shizuku-grant')
  await shell('input','tap',String(grant[0]),String(grant[1]))
  await waitFor('Shizuku authorized and bound',()=>device.evaluate(()=>{
    const v=JSON.parse(window.androidBridge.shizukuStatus())
    return v.granted===true&&v.bound===true
  }),45)
  startup.actualGrantedAndBound=true;saveStartup()
  await shell('am','start','-W','-n',pkg+'/.MainActivity')
}
async function diagnoseVirtualReader(suffix='') {
  if(!liveEvaluate)return
  const samples=[]
  // Read-only system metadata after actual CUA refusal. Never persist the
  // full dumpsys, text tree, pixels, app data or raw device identifiers.
  for(const label of ['immediate','after-2000ms']){
    if(label!=='immediate')await new Promise(r=>setTimeout(r,2000))
    const state=await checkState(liveEvaluate)
    const owned=await liveEvaluate(()=>{
      const v=JSON.parse(window.androidBridge.vdisplayStatus())
      const row=v.screens?.find(x=>x.alias==='virtual-1')
      return {state:v.state,displayId:Number.isSafeInteger(v.displayId)?v.displayId:null,
        generation:Number.isSafeInteger(v.generation)?v.generation:null,
        selected:v.selected==='virtual-1',aliases:Array.isArray(v.aliases)?v.aliases.filter(x=>x==='virtual-1'):[],
        row:row?{displayId:row.displayId,kind:row.kind,state:row.state,selectable:row.selectable,width:row.width,height:row.height}:null}
    })
    const [display,windows,a11y,logs,shellLogs]=await Promise.all([
      shell('dumpsys','display').catch(()=>''),shell('dumpsys','window','windows').catch(()=>''),
      shell('dumpsys','accessibility').catch(()=>''),adb('logcat','--pid='+targetPid,'-d','-v','brief','dsh-vdisplay:I','*:S').then(x=>x.toString()).catch(()=>'' ),
      adb('logcat','-d','-v','brief','dsh-shizuku-user:V','dsh-shizuku:V','dsh-cua-starter:V','dsh-cua-shell:V','UiAutomation:V','UiAutomationConnection:V','AccessibilityManagerService:V','*:S').then(x=>x.toString()).catch(()=>'')
    ])
    const id=owned.displayId??owned.row?.displayId
    const ownTitle=/DeepCode CUA owned starter|DeepCode virtual screen|DeepCode 虚拟屏/i
    const flags=['FLAG_PRIVATE','FLAG_PRESENTATION','FLAG_OWN_CONTENT_ONLY','OWN_CONTENT_ONLY','FLAG_TRUSTED','FLAG_PUBLIC','FLAG_SECURE']
    const drows=display.split('\n').filter(l=>/DeepCode|dsharnessmobile|virtual-1/i.test(l)&&/DisplayDeviceInfo|mDisplayId=|DisplayInfo|VirtualDisplay/i.test(l))
    const winBlocks=windows.split(/(?=^\s*Window #\d+)/m).filter(l=>ownTitle.test(l)||(/Window #\d+[^\n]*com\.dsharnessmobile\.shell/.test(l)&&id!=null&&new RegExp('mDisplayId='+id+'\\b').test(l)))
    const matchId=t=>id!=null&&new RegExp('(?:mDisplayId=|displayId[=: ]+|displayId: )'+id+'\\b','i').test(t)
    const winInfo=winBlocks.slice(0,10).map(b=>({
      ownedStarter:ownTitle.test(b),targetDisplay:matchId(b),
      type:b.match(/\bty=(APPLICATION|APPLICATION_PANEL|APPLICATION_ATTACHED_DIALOG|PRESENTATION|PRIVATE_PRESENTATION|SYSTEM_DIALOG|BASE_APPLICATION)\b/)?.[1]??null,
      hasSurface:/\bmHasSurface=true\b/.test(b),visible:/\bisVisible=true\b|\bmViewVisibility=0x0\b|\bmViewVisibility=0\b/.test(b)
    }))
    const alines=a11y.split('\n')
    const aix=alines.filter(l=>ownTitle.test(l))
    const ownA11y=aix.map(l=>({targetDisplay:matchId(l),active:/active=true|active: true/i.test(l),focused:/focused=true|focused: true/i.test(l),
      type:l.match(/TYPE_(APPLICATION|INPUT_METHOD|SYSTEM|ACCESSIBILITY_OVERLAY|SPLIT_SCREEN_DIVIDER|WINDOW_MAGNIFICATION_OVERLAY)/)?.[1]??null}))
    const create=logs.split('\n').map(l=>l.match(/created alias=virtual-1 displayId=(\d+) size=(\d+)x(\d+) dpi=(\d+) generation=(\d+)/)).filter(Boolean).map(m=>({displayId:Number(m[1]),width:Number(m[2]),height:Number(m[3]),density:Number(m[4]),generation:Number(m[5])}))
    // Report only known registration/connection markers, bounded exception
    // classes and counts. No raw system window titles or log messages.
    const automationLines=alines.filter(l=>/UiAutomation|UiAutomationManager|mUiAutomationService/i.test(l))
    const shellSummary={
      shellUserServiceCreated2000:/dsh-shizuku-user[^\n]*created[^\n]*uid=2000/.test(shellLogs),
      shellUserServiceCallback:/dsh-shizuku[^\n]*user service callback/.test(shellLogs),
      configureRejected:/configure rejected|configure not acknowledged/i.test(shellLogs),
      uiAutomationLogLines:shellLogs.split('\n').filter(l=>/UiAutomation|UiAutomationConnection/.test(l)).length,
      uiAutomationErrors:shellLogs.split('\n').filter(l=>/UiAutomation|UiAutomationConnection|AccessibilityManagerService/.test(l)&&/failed|error|exception|denied|timeout|not connected|already registered/i.test(l)).length,
      exceptionClasses:['SecurityException','IllegalStateException','RemoteException','TimeoutException','NoSuchMethodException','InvocationTargetException','NullPointerException','UnsupportedOperationException'].filter(x=>shellLogs.includes(x)),
      cuaShellDiagnosticLines:shellLogs.split('\n').filter(l=>/dsh-cua-shell/.test(l)).length,
      cuaShellFirstWindowReady:shellLogs.split('\n').some(l=>/dsh-cua-shell[^\n]*(?:first-window|first window)[^\n]*(?:ready=true|ready=yes)/i.test(l)),
      cuaShellOwnerAck:shellLogs.split('\n').some(l=>/dsh-cua-shell[^\n]*owner[^\n]*ack[^\n]*(?:true|yes|accepted)/i.test(l)),
      starterPhases:shellLogs.split('\n').filter(l=>/dsh-cua-starter[^\n]*phase=(?:handler|panel-built|entered|show-call|show-return) displayId=\d+ elapsedMs=\d+/.test(l)).map(l=>{const m=l.match(/phase=(handler|panel-built|entered|show-call|show-return) displayId=(\d+) elapsedMs=(\d+)/);return {phase:m[1],displayId:Number(m[2]),elapsedMs:Number(m[3])}}),
      starterWaitEnded:shellLogs.split('\n').filter(l=>/dsh-cua-starter[^\n]*wait-ended phase=\w+(?:-\w+)* elapsedMs=\d+ executed=(?:yes|no|unknown)/.test(l)).map(l=>{const m=l.match(/wait-ended phase=(\w+(?:-\w+)*) elapsedMs=(\d+) executed=(yes|no|unknown)/);return {phase:m[1],elapsedMs:Number(m[2]),executed:m[3]}}),
      starterAllocated:shellLogs.split('\n').filter(l=>/dsh-cua-starter[^\n]*allocated displayId=\d+ presentation=(?:true|false) private=(?:true|false)/.test(l)).map(l=>{const m=l.match(/allocated displayId=(\d+) presentation=(true|false) private=(true|false)/);return {displayId:Number(m[1]),presentation:m[2]==='true',private:m[3]==='true'}}),
      starterShown:shellLogs.split('\n').filter(l=>/dsh-cua-starter[^\n]*shown displayId=\d+ attached=(?:true|false)/.test(l)).map(l=>{const m=l.match(/shown displayId=(\d+) attached=(true|false)/);return {displayId:Number(m[1]),attached:m[2]==='true'}}),
      starterInvalidDisplay:shellLogs.split('\n').filter(l=>/dsh-cua-starter[^\n]*invalid-display/.test(l)).length,
      starterFailureClasses:['SecurityException','IllegalStateException','InvalidDisplayException','BadTokenException','NullPointerException','RuntimeException','IllegalArgumentException'].filter(c=>shellLogs.split('\n').some(l=>l.includes('dsh-cua-starter')&&l.includes('show-failed '+c))),
      starterAttached:/dsh-cua-starter[^\n]*(?:shown|attached)[^\n]*(?:true|displayId)/i.test(shellLogs),
      automationDumpLines:automationLines.length,
      automationRegistered:automationLines.some(l=>/mUiAutomationService\s*[:=]\s*(?!null\b)\S|UiAutomationService\{/.test(l)),
      automationExplicitNull:automationLines.some(l=>/mUiAutomationService\s*[:=]\s*null/.test(l)),
      automationExplicitFlags:automationLines.some(l=>/FLAG_RETRIEVE_INTERACTIVE_WINDOWS|CAN_RETRIEVE_WINDOW_CONTENT/.test(l))
    }
    samples.push({label,state,owned,shellSummary,display:{available:!!display,ownedMetadataRows:drows.length,flags:flags.filter(f=>drows.some(l=>l.includes(f)))},
      windows:{available:!!windows,ownedMatches:winInfo},accessibility:{available:!!a11y,serviceMention:a11y.includes(pkg+'.DeviceControlService'),
        retrieveInteractiveWindows:a11y.includes('FLAG_RETRIEVE_INTERACTIVE_WINDOWS'),canRetrieveContent:a11y.includes('CAPABILITY_CAN_RETRIEVE_WINDOW_CONTENT'),
        explicitTargetDisplayLines:alines.filter(l=>matchId(l)).length,ownedTitleMatches:ownA11y},create})
  }
  writeFileSync(out+'native-virtual-diagnostics'+(suffix?'-'+suffix:'')+'.json',JSON.stringify(samples,null,2))
  note('Saved bounded native display/accessibility metadata')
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
  },420)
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
  agent.on('close',code=>{note(JSON.stringify({step,exit:code,...companionStatus(result)}));if(code!==0&&!state.done)exitDiagnosticPromise=exitDiagnostics('immediate').catch(()=>note('immediate bounded exit metadata unavailable'))})
  const evaluate = await connect()
  liveEvaluate=evaluate
  stage('instrument-composer')
  await waitFor('engine and UI',async()=>await engine(uid) && evaluate(()=>!!document.querySelector('[data-composer-card]')),90)
  stage('plugin-inventory')
  const inventory = await rpc(evaluate,'pluginInventory/list',{})
  assertPlugins(inventory.entries)
  note('Active mobile plugins: ' + required.join(', '))
  const device = {shell,pkg,evaluate,hierarchy}
  // Set the actual owner toggle via the same trusted settings bridge, with
  // neither real connector enabled. No scope or native grants are fabricated.
  if(await evaluate(()=>window.androidBridge.setScreenScope('virtual-only'))!=='virtual-only')throw Error('scope setting failed')
  const setting=JSON.parse(await evaluate(()=>window.androidBridge.setPhoneControlStatus(true)))
  if(setting.managed!==true||setting.enabled!==true)throw Error('managed master switch unavailable')
  await persistEvidence('none-before-turn',device,{managed:true,enabled:true,ready:false,a11y:false,shell:false,scope:'virtual-only'})
  const session = await exercise({evaluate,capture,stage,
    path:'/data/data/' + pkg + '/files/home/MobileSmoke',
    tap: label => tapControl(device,label),
    send: sid => sendDraft(device,sid),
    type: value => shell('input','text',value)})
  const sid=session.sessionId
  if(state.scenario.error)throw Error(state.scenario.error)
  await selectPermission(device,'Workspace Write',['Workspace Write','工作区内修改'])
  let shizukuDiagnosticFailure=null
  if(process.env.CUA_STARTER_DIAGNOSTIC==='a11y'||process.env.CUA_STARTER_DIAGNOSTIC==='shizuku'){
    const reader=process.env.CUA_STARTER_DIAGNOSTIC
    if(reader==='a11y')await setA11y(device,true);else await launchShizuku(device)
    const beforeDiagnostic=await persistEvidence('starter-diagnostic-before',device,{enabled:true,ready:true,a11y:reader==='a11y',shell:reader==='shizuku'})
    if(beforeDiagnostic.displayState==='active')throw Error('unexpected precreated virtual display')
    const first=await sendScenario(device,sid,'starter-diagnostic-first','capabilities-only',reader,null,true)
    await diagnoseVirtualReader('starter-first')
    let fresh=null
    if(first?.error==='getCapabilities:ANDROID_VIRTUAL_STARTER_NOT_SHOWN'){
      // Known pre-show non-execution only: new observational request, never
      // replay any unknown result or prior invocation/operation ID.
      fresh=await sendScenario(device,sid,'starter-diagnostic-fresh','capabilities-only',reader,null,true)
      await diagnoseVirtualReader('starter-fresh')
    }
    writeFileSync(out+'starter-diagnostic-result.json',JSON.stringify({reader,first,fresh,retainedFirstFailure:!!first},null,2))
    if(first)shizukuDiagnosticFailure=first
  }else if(process.env.CUA_BOTH_FOCUS==='true'){
    await launchShizuku(device)
    await persistEvidence('shizuku-only-diagnostic-before-read',device,{enabled:true,ready:true,a11y:false,shell:true})
    // Reproduce the established read-only Shizuku failure, retain exact
    // evidence and wait for its one durable final turn; allow only this
    // first capability failure to continue to an *independent* both/off test.
    shizukuDiagnosticFailure=await sendScenario(device,sid,'shizuku-diagnostic','success','shizuku',null,true)
    await diagnoseVirtualReader('shizuku-initial')
    let late=null
    if(shizukuDiagnosticFailure){
      await new Promise(r=>setTimeout(r,12000))
      // Fresh observational call, not a repeat of any uncertain action.
      late=await sendScenario(device,sid,'shizuku-diagnostic-late','capabilities-only','shizuku',null,true)
      await diagnoseVirtualReader('late')
    }
    writeFileSync(out+'shizuku-diagnostic-result.json',JSON.stringify({failure:shizukuDiagnosticFailure,lateProbed:!!shizukuDiagnosticFailure,lateFailure:late},null,2))
    if((await checkState(evaluate)).displayState==='active'){
      await evaluate(()=>window.androidBridge.vdisplayDestroy())
      await waitFor('destroy diagnostic display',async()=>(await checkState(evaluate)).displayState!=='active',20)
    }
    await setA11y(device,true)
    const beforeBoth=await persistEvidence('both-connectors-before-lazy-create',device,{enabled:true,ready:true,a11y:true,shell:true})
    if(beforeBoth.displayState==='active')throw Error('unexpected virtual display before actual dual-channel CUA')
    await sendScenario(device,sid,'both','success','a11y')
  }else if(process.env.CUA_SHIZUKU_FOCUS==='true'){
    // The original same-APK A11y/read/write/deny/recreation scenarios already
    // passed independently. Focus this run on the other real connector and
    // dual-channel transitions, still requiring actual no-connector round.
    await launchShizuku(device)
    const beforeShell=await persistEvidence('shizuku-only-before-lazy-create',device,{enabled:true,ready:true,a11y:false,shell:true})
    if(beforeShell.displayState==='active')throw Error('unexpected virtual display before actual Shizuku CUA call')
    await sendScenario(device,sid,'shizuku-only','success','shizuku')
    await diagnoseVirtualReader('shizuku-cold-ready')
    {
      const requested=JSON.parse(await evaluate(()=>window.androidBridge.vdisplayReviewPage()))
      if(requested.requested!==true)throw Error('Shizuku review page request refused')
      await new Promise(r=>setTimeout(r,1000))
      await sendScenario(device,sid,'shizuku-click','success','shizuku','click')
      if(state.scenario.screenshot!=='image-returned'){
        await new Promise(r=>setTimeout(r,2000))
        await sendScenario(device,sid,'shizuku-screenshot','success','shizuku','capture')
      }
    }
    await setA11y(device,true)
    await persistEvidence('both-connectors',device,{a11y:true,shell:true,ready:true})
    await sendScenario(device,sid,'both','success','a11y')
  }else{
  await setA11y(device,true)
  const before=await persistEvidence('a11y-only-before-lazy-create',device,{enabled:true,ready:true,a11y:true,shell:false})
  if(before.displayState==='active')throw Error('virtual display unexpectedly created before actual CUA request')
  await sendScenario(device,sid,'a11y-only','success','a11y')
  await persistEvidence('lazy-created',device,{displayState:'active',a11y:true})
  await selectPermission(device,'Read Only',['Read Only','仅可查看'])
  await sendScenario(device,sid,'read-only','success','a11y')
  // The existing owner-facing review page has a harmless button/edit field.
  const requested=JSON.parse(await evaluate(()=>window.androidBridge.vdisplayReviewPage()))
  if(requested.requested!==true)throw Error('review page request refused')
  await new Promise(r=>setTimeout(r,1000))
  await sendScenario(device,sid,'read-only-deny','success','a11y','deny')
  await selectPermission(device,'Workspace Write',['Workspace Write','工作区内修改'])
  await sendScenario(device,sid,'workspace-click','success','a11y','click')
  if(state.scenario.screenshot!=='image-returned'){
    await new Promise(r=>setTimeout(r,2000))
    await sendScenario(device,sid,'a11y-screenshot','success','a11y','capture')
  }
  await evaluate(()=>window.androidBridge.vdisplayDestroy())
  await waitFor('destroyed owned display',async()=>(await checkState(evaluate)).displayState!=='active',20)
  await sendScenario(device,sid,'recreated','success','a11y')
  await persistEvidence('recreated-owned-display',device,{displayState:'active',a11y:true})
  await launchShizuku(device)
  await persistEvidence('both-connectors',device,{a11y:true,shell:true,ready:true})
  await sendScenario(device,sid,'both','success','a11y')
  await setA11y(device,false)
  await persistEvidence('shizuku-only',device,{a11y:false,shell:true,ready:true})
  await sendScenario(device,sid,'shizuku-only','success','shizuku')
  {
    const requested=JSON.parse(await evaluate(()=>window.androidBridge.vdisplayReviewPage()))
    if(requested.requested!==true)throw Error('Shizuku review page request refused')
    await new Promise(r=>setTimeout(r,1000))
    await sendScenario(device,sid,'shizuku-click','success','shizuku','click')
    if(state.scenario.screenshot!=='image-returned'){
      await new Promise(r=>setTimeout(r,2000))
      await sendScenario(device,sid,'shizuku-screenshot','success','shizuku','capture')
    }
  }
  }
  await evaluate(()=>window.androidBridge.setPhoneControlStatus(false))
  await sendScenario(device,sid,'master-off','absent',null)
  // connectorReady describes actual authorized system connectors and may
  // remain true with master off. The model absence and enabled=false are
  // the authoritative shutdown assertions; retain connector state as evidence.
  await persistEvidence('master-off',device,{enabled:false})
  if (!state.turns || !await engine(uid)) throw Error('missing local provider or engine')
  stage('companion-confirm')
  state.done = true
  const [code] = await completed
  if (code !== 0 || !result.includes('smoke=cold-log-and-session') || !result.includes('INSTRUMENTATION_CODE: -1')) {
    throw Error('test companion did not confirm engine evidence')
  }
  writeFileSync(out+'acceptance.json',JSON.stringify({identity, environment, uid, plugins:required, session,
    model:'local Messages fixture', requests:state.turns, cua:state.evidence, observations:state.device, result:shizukuDiagnosticFailure?'partial: Shizuku reader failed, independent dual/off completed':'x86_64 AVD only'},null,2))
  if(shizukuDiagnosticFailure){note('Independent dual/off evidence complete; diagnostic Shizuku reader still failed');process.exitCode=1}
  note('Verified original APK cold launch and completed local round-trip on x86_64 AVD')
}

try { await main() } catch (error) {
  if (installed) {
    try { await (exitDiagnosticPromise??Promise.resolve());await exitDiagnostics('final') } catch {}
    try { saveProgress() } catch {}
    try { await capture('failed') } catch {}
    if(step.startsWith('cua-')||step==='shizuku-startup')try{await diagnoseVirtualReader()}catch{note('bounded native display diagnostics unavailable')}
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
  writeFileSync(out+'cua-integration.json',JSON.stringify({scenarios:state.evidence,observations:state.device??[],failedAt:step},null,2))
  console.error(String(error.message).split('\n')[0].slice(0,180))
  process.exitCode = 1
} finally {
  socket?.close()
  agent?.kill()
  server.closeAllConnections()
  server.close()
}
