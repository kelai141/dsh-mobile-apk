import { setTimeout as delay } from 'node:timers/promises'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// The model and the companion's /done heartbeat run on this event loop.
// Even a single uiautomator dump can outlast the companion's 2s read timeout.
const run = promisify(execFile)
export async function command(binary, args) {
  return (await run(binary, args, {encoding:'buffer',timeout:60000,maxBuffer:12000000})).stdout
}

export function companionStatus(text) {
  const failed = text.match(/^INSTRUMENTATION_RESULT: failed=(\w+)/m)?.[1]
  const known = ['SocketTimeoutException','ConnectException','SocketException','IOException',
    'IllegalStateException','FileAlreadyExistsException','SecurityException','RuntimeException']
  return {
    code: text.match(/^INSTRUMENTATION_CODE: (-?\d+)/m)?.[1] ?? null,
    failure: failed ? (known.includes(failed) ? failed : 'other') : null,
    processCrashed: /Process crashed|INSTRUMENTATION_FAILED/.test(text)
  }
}

export function coldUi(tree) {
  return {
    extracting: /Extracting the runtime|正在解压运行时/.test(tree),
    starting: /Starting the engine|正在启动引擎/.test(tree),
    failed: /Runtime update failed|运行时更新失败/.test(tree),
    webview: tree.includes('android.webkit.WebView'),
    workbench: /Choose workspace|Preview Notice|New session|选择工作区|新建会话/.test(tree)
  }
}


export const required = ['shell-termux','host-web-compat','client-ui-responsive','android-bridge','android-phone-control','android-linux-env','android-browser','android-file-open','session-delete']
  .map(name => '@dsh-android/dsh-' + name)

export function assertPlugins(rows) {
  if (!Array.isArray(rows)) throw Error('plugin inventory unavailable')
  for (const name of required) {
    const found = rows.filter(row => row.moduleName === name)
    if (found.length !== 1 || found[0].enabled !== true || found[0].fiberPhase !== 'active') {
      throw Error('plugin unavailable: ' + name)
    }
  }
  if (!rows.some(r => r.moduleName === '@deepseek-ai/dsh-client-ui-responsive' && r.enabled && r.fiberPhase === 'active')) {
    throw Error('missing upstream responsive service')
  }
}

export function hasRound(records, marker, reply) {
  if (!Array.isArray(records)) return false
  const events = records.filter(r => r.type === 'event').map(r => r.event)
  const matching = (type, text) => events.filter(e => e.type === type && JSON.stringify(e.data).includes(text))
  const users = matching('user/message', marker)
  const answers = matching('assistant/message', reply)
  return users.length === 1 && answers.length === 1 && users[0].seq < answers[0].seq &&
    events.some(e => e.type === 'turn/end' && e.seq > answers[0].seq && e.data?.reason?.kind === 'completed')
}

export async function waitFor(description, probe, seconds = 40) {
  const end = Date.now() + seconds * 1000
  while (Date.now() < end) {
    const value = await probe()
    if (value) return value
    await delay(500)
  }
  throw Error('timed out: ' + description)
}

export const marker = 'avd' + randomBytes(6).toString('hex')
export const reply = 'reply' + randomBytes(6).toString('hex')

export function rpc(evaluate, method, args) {
  return evaluate(async ({method,args,rpcId}) => {
    const response = await fetch('/api/' + method, {
      method:'POST', credentials:'same-origin', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({type:'client-request',rpcId,method,payload:{args}})
    })
    if (!response.ok) throw Error('RPC failed')
    return (await response.json()).result.value
  }, {method,args,rpcId:randomBytes(12).toString('hex')})
}

function point(target) {
  const items = [...document.querySelectorAll(target === 'editor'
    ? '[data-composer-card] [contenteditable=true], [data-composer-card] textarea'
    : 'button,[role=button],[role=menuitem],[role=option]')]
  for (const el of items) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue
    const label = (el.getAttribute('aria-label') || el.innerText || '').trim()
    if (target !== 'editor' && label !== target) continue
    const r = el.getBoundingClientRect()
    const x = r.x + r.width / 2, y = r.y + r.height / 2
    if (r.width && r.height && el.contains(document.elementFromPoint(x,y))) return {x,y,dpr:devicePixelRatio}
  }
  return null
}

// Use the installed engine for workspace setup. Never create/fill/send through a mocked UI.
export async function exercise({evaluate, tap, type, capture, path, stage}) {
  const click = async label => {
    stage('tap-' + label)
    const p = await evaluate(point,label)
    if (!p) return false
    await tap(p)
    await delay(650)
    return true
  }
  stage('composer-ready')
  await waitFor('WebView ready', () => evaluate(() => document.readyState !== 'loading' && document.querySelector('[data-composer-card]') != null), 90)
  stage('workspace-create')
  const ws = await rpc(evaluate, 'workspace/create', {request:{path}})
  if (!ws.workspace?.workspaceId || !ws.workspace.path.endsWith('/MobileSmoke')) throw Error('workspace mismatch')
  await delay(1000)
  for (const label of ['Continue','Close']) await click(label)
  stage('workspace-prompt')
  if (!await evaluate(point,'editor') || await evaluate(() => document.body.innerText.includes('Choose a workspace to start'))) {
    await click('Choose workspace')
    await click('MobileSmoke')
    await click('Open')
    await click('Close')
  }
  stage('workspace-selected')
  await waitFor('selected workspace', () => evaluate(() => document.body.innerText.includes('MobileSmoke') &&
    !!document.documentElement.getAttribute('data-dsh-session-id')))
  const sid = await evaluate(() => document.documentElement.getAttribute('data-dsh-session-id'))
  await waitFor('composer', () => click('editor'))
  stage('type-draft')
  await type(marker)
  await waitFor('draft', () => evaluate(m => [...document.querySelectorAll('[data-composer-card] [contenteditable=true], [data-composer-card] textarea')].some(e=>(e.value || e.innerText || '').includes(m)),marker))
  stage('capture-draft')
  await capture('draft')
  await waitFor('send', () => click('Send message'))
  stage('visible-answer')
  await waitFor('visible answer', () => evaluate(({sid,marker,reply}) => {
    const text = [...document.querySelectorAll('[data-chat-turn],[data-message-bubble],[data-chat-history]')]
      .filter(e => e.offsetHeight > 0).map(e => e.innerText).join('\n')
    const visible = el => {
      const rect = el.getBoundingClientRect()
      const h = window.visualViewport?.height || innerHeight
      return rect.width > 0 && rect.height > 0 && rect.top < h && rect.bottom > 0
    }
    const answer = [...document.querySelectorAll('[data-message-bubble], [data-chat-turn]')]
      .some(el => el.innerText.includes(reply) && visible(el))
    const editor = [...document.querySelectorAll('[data-composer-card] [contenteditable=true], [data-composer-card] textarea')].some(visible)
    return document.documentElement.getAttribute('data-dsh-session-id') === sid && text.includes(marker) && text.includes(reply) && answer && editor
  }, {sid,marker,reply}))
  stage('capture-roundtrip')
  await capture('roundtrip')
  stage('session-list')
  const {items} = await rpc(evaluate,'session/list',{_request:{}})
  if (!items.some(row => row.sessionId === sid)) throw Error('session not listed')
  stage('session-events')
  const {records} = await rpc(evaluate,'session/events',{request:{address:{kind:'session',sessionId:sid}}})
  if (!hasRound(records,marker,reply)) throw Error('no completed durable turn in the same session')
  return {sessionId:sid, workspaceId:ws.workspace.workspaceId, records:records.length}
}
