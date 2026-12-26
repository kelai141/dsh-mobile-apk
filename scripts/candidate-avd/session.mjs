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

// Serialized into the WebView by run.mjs. Do not capture module state here.
export function point(request) {
  // One synchronous CDP read binds the final send hit to its session and composer.
  const guard = request?.target === 'send' ? request : null
  const target = guard ? 'send' : request
  if (guard && document.documentElement.getAttribute('data-dsh-session-id') !== guard.sid) return null
  const chip = 'button[aria-haspopup=menu][aria-label="Choose workspace"],button[aria-haspopup=menu][aria-label="选择工作区"]'
  const model = '[data-provider-id="deepseek-official"][data-model-id="deepseek-flash"]'
  const selectors = {
    workspace: chip,
    selected: chip,
    MobileSmoke: 'button[role=menuitem]',
    model: '[data-composer-card] button[aria-haspopup=menu]',
    flash: 'button[role=menuitemradio]',
    editor: '[data-composer-card] [contenteditable=true], [data-composer-card] textarea',
    send: '[data-composer-card] button'
  }
  const items = document.querySelectorAll(selectors[target] || 'button,[role=button]')
  for (const el of items) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue
    const label = (el.getAttribute('aria-label') || el.innerText || '').trim()
    if (!selectors[target] && label !== target) continue
    if (target === 'send' && !['Send message','发送消息'].includes(label)) continue
    if (guard) {
      const card = el.closest('[data-composer-card]')
      const editors = card?.querySelectorAll('[contenteditable=true], textarea')
      if (!editors || ![...editors].some(e => (e.value ?? e.innerText ?? '').trim() === guard.marker)) continue
    }
    if ((target === 'selected' || target === 'MobileSmoke') && el.innerText.trim() !== 'MobileSmoke') continue
    if ((target === 'selected' || target === 'workspace') && el.getAttribute('aria-expanded') !== 'false') continue
    if (target === 'flash' && !el.querySelector(model)) continue
    const unset = label === 'Select model' || label === '请选择模型'
    if (target === 'model' && ((!unset && !el.querySelector('[data-provider-id="deepseek-official"][data-model-id]')) ||
        el.getAttribute('aria-busy') === 'true' || el.getAttribute('aria-expanded') !== 'false')) continue
    const r = el.getBoundingClientRect()
    if (!(r.width > 0 && r.height > 0)) continue
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2
    let x = cx, y = cy
    if (window.visualViewport) {
      const view = window.visualViewport
      const ox = view.offsetLeft ?? 0, oy = view.offsetTop ?? 0
      if (cx < ox || cy < oy || cx >= ox + view.width || cy >= oy + view.height) continue
      const scale = view.scale || 1
      x = (cx - ox) * scale
      y = (cy - oy) * scale
    }
    if (!el.contains(document.elementFromPoint(cx,cy))) continue
    const p = {x,y,dpr:devicePixelRatio}
    if (target === 'selected') return document.documentElement.getAttribute('data-dsh-session-id')
    return target === 'model' ? {...p,unset} : p
  }
  return null
}

function webViewBounds(xml) {
  let first = null
  for (const node of xml.match(/<node\b[^>]*>/g) ?? []) {
    if (!/\bclass="android\.webkit\.WebView"/.test(node)) continue
    const bounds = node.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
    if (!bounds) continue
    const rect = bounds.slice(1).map(Number)
    first ??= rect
    if (rect[2] > rect[0] && rect[3] > rect[1]) return rect
  }
  if (first) return first
  const rect = xml.match(/class="android\.webkit\.WebView"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
  return rect ? rect.slice(1).map(Number) : null
}

export async function tapWebView(shell, xml, {x,y,dpr}) {
  const rect = webViewBounds(xml)
  if (!rect) throw Error('WebView bounds unavailable')
  const [left,top,right,bottom] = rect
  const px = left + Math.round(x*dpr), py = top + Math.round(y*dpr)
  if (!(dpr > 0 && px >= left && px < right && py >= top && py < bottom)) {
    throw Error('Tap outside native WebView bounds')
  }
  await shell('input','tap',String(px),String(py))
}

async function assertForegroundFocus(shell, pkg) {
  const windows = await shell('dumpsys','window')
  const focus = windows.match(/\bmCurrentFocus=Window\{[^}\n]*?\s([^\s/]+)\/([^\s}]+)/)
  if (focus?.[1] !== pkg || !['.MainActivity',pkg + '.MainActivity'].includes(focus[2])) {
    throw Error('Composer lost foreground focus')
  }
}

// A native suggestion strip can cover a button that still passes DOM hit testing.
async function keyboardShown(shell, pkg) {
  const ime = await shell('dumpsys','input_method')
  const shown = [...ime.matchAll(/\bmInputShown=(true|false)\b/g)]
  if (shown.length !== 1) throw Error('Keyboard state unavailable')
  await assertForegroundFocus(shell,pkg)
  return shown[0][1] === 'true'
}

async function dismissKeyboard(shell, pkg) {
  if (await keyboardShown(shell,pkg)) {
    await shell('input','keyevent','KEYCODE_BACK')
    await waitFor('keyboard dismissal', async () => !await keyboardShown(shell,pkg), 8)
  }
}

// The search field and the list are siblings in the workspace popup. The
// keyboard can cover the whole list without changing WebView 83's viewport.
function workspaceSearchFocused() {
  const field = document.activeElement
  if (!field?.matches('input[role=searchbox]')) return false
  const popup = field.closest('[data-menu-popup]')
  return !!popup && [...popup.querySelectorAll('button[role=menuitem]')]
    .some(row => row.innerText.trim() === 'MobileSmoke')
}

// A hierarchy dump can span a keyboard resize or an entire popup transition.
// Only the second DOM hit may supply coordinates for native input.
export async function tapControl({shell, pkg, evaluate, hierarchy}, target) {
  const trigger = target === 'workspace' || target === 'model'
  const menuItem = target === 'MobileSmoke' || target === 'flash'
  if (trigger || (target === 'MobileSmoke' && await evaluate(workspaceSearchFocused))) {
    await dismissKeyboard(shell,pkg)
  }
  const initial = await evaluate(point,target)
  if (!initial || (target === 'model' && !initial.unset)) return false
  const xml = await hierarchy()
  if (trigger || menuItem) {
    if (await keyboardShown(shell,pkg)) throw Error('Keyboard reopened during menu selection')
  } else {
    await assertForegroundFocus(shell,pkg)
  }
  const hit = await evaluate(point,target)
  if (!hit || (target === 'model' && !hit.unset)) return false
  await tapWebView(shell,xml,hit)
  return true
}

export async function sendDraft({shell, pkg, evaluate, hierarchy}, sid) {
  await dismissKeyboard(shell,pkg)
  await waitFor('send', () => evaluate(point,'send'))
  // The native hierarchy read can outlast a WebView resize. Recompute the
  // target after it and never retry a dispatched tap.
  const xml = await hierarchy()
  if (await keyboardShown(shell,pkg)) throw Error('Keyboard reopened before send')
  const button = await evaluate(point,{target:'send',sid,marker})
  if (!button) throw Error('Session or draft changed, or send button no longer visible')
  await tapWebView(shell,xml,button)
}

// Use the installed engine for workspace setup. Never create/fill/send through a mocked UI.
export async function exercise({evaluate, tap, type, capture, path, stage, send}) {
  const click = async label => {
    stage('tap-' + label)
    if (!await tap(label)) return false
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
  // The file-open plugin preselects 临时工作区. Its editor can already be
  // editable. Conversely, a missing editor may just mean the model is unset.
  if (!await evaluate(point,'selected')) {
    await waitFor('workspace button', () => click('workspace'))
    await waitFor('MobileSmoke menu row', () => click('MobileSmoke'))
  }
  stage('workspace-selected')
  // RC1 updates the chip optimistically. Check the registry before trusting
  // the session marker; workspace/create resolves an existing path idempotently.
  const sid = await waitFor('mounted MobileSmoke session', async () => {
    const current = await evaluate(point,'selected')
    if (!current) return false
    const {workspace} = await rpc(evaluate, 'workspace/create', {request:{path}})
    return workspace.workspaceId === ws.workspace.workspaceId && workspace.sessionIds.includes(current) && current
  })
  stage('model-ready')
  const trigger = await waitFor('local model selector', () => evaluate(point,'model'))
  if (trigger.unset) {
    stage('tap-model')
    if (!await tap('model')) throw Error('Model selector changed before tap')
    await waitFor('local Flash model', () => click('flash'))
    stage('model-selected')
    await waitFor('selected Flash model', async () => (await evaluate(point,'model'))?.unset === false)
  }
  if (await evaluate(point,'selected') !== sid) throw Error('workspace changed before typing')
  await waitFor('composer', () => click('editor'))
  stage('type-draft')
  await type(marker)
  await waitFor('draft', () => evaluate(m => [...document.querySelectorAll('[data-composer-card] [contenteditable=true], [data-composer-card] textarea')].some(e=>(e.value ?? e.innerText ?? '').includes(m)),marker))
  stage('capture-draft')
  await capture('draft')
  stage('tap-send')
  await send(sid)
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
  // The final text can paint before turn/end reaches durable history.
  const records = await waitFor('completed durable turn in the same session', async () => {
    const page = await rpc(evaluate,'session/events',{request:{address:{kind:'session',sessionId:sid}}})
    return hasRound(page.records,marker,reply) && page.records
  })
  return {sessionId:sid, workspaceId:ws.workspace.workspaceId, records:records.length}
}
