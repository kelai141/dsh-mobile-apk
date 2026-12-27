// 同一模块可在本地临时目录自测，也可由主脚本经 stdin 交给 APK 自带的 Node。
// 只接收脚本生成的会话 ID。已存在的数据根只做空目录检查，不打开其中任何旧记录。
import { createHash } from 'node:crypto'
import { lstat, opendir, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const VERSION = '0.4.0-rc.1'
export const SCALES = [1000, 5000]

export async function requireEmptyRoot(root) {
  const info = await lstat(root).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('sessions-root-not-directory')
  const dir = await opendir(root)
  try {
    if (await dir.read()) throw Error('sessions-root-not-empty')
  } finally {
    await dir.close()
  }
}

export function sample(turn) {
  const suffix = String(turn).padStart(5, '0')
  const question = 'LC040U' + suffix + ' 请检查这组分页记录，说明如何保持顺序及处理边界。 Compare page ' + turn + '.'
  const fence = String.fromCharCode(96).repeat(3)
  const code = turn % 4 === 0
    ? '\n\n' + fence + 'ts\n' + Array.from({ length: 12 }, (_, i) =>
      'const page' + i + ' = ' + turn + ' + ' + i + ' // 条目偏移').join('\n') + '\n' + fence
    : ''
  const mixed = turn % 3 === 0
    ? '\n\n**核对表**\n\n| 项目 | Count |\n| --- | ---: |\n| 分页 | ' + turn + ' |\n| 排序 | 2 |\n\n- 读取缓存\n- 校验上一页\n\n> 保留锚点。'
    : ''
  const answer = 'LC040A' + suffix + ' 依次检查起点、终点和跨页记录。' +
    '先取连续序号，再合并文本块。 Check ordering before advancing the cursor. '.repeat(2 + turn % 4) +
    code + mixed + '\n\nLC040Z' + suffix
  return { question, answer }
}

// 与上游 benchmarks/long-session-browser 同一事件语义。将每条回复分成多个真实 stream record。
export function makeHistory(rounds, Accumulator) {
  const events = []
  let time = 1700000000000
  function append(type, data, surface = false) {
    events.push({ type, seq: events.length, time: time++, data, ...(surface ? { surfaceOp: 'append' } : {}) })
  }
  for (let turn = 1; turn <= rounds; turn++) {
    const { question, answer } = sample(turn)
    const step = { turn, step: 1 }
    append('turn/start', { turn })
    append('step/start', step)
    append('user/message', { id: 'lc-user-' + turn, role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: question }] }, true)
    if (turn === 1) append('session/title', {
      title: 'LC040 Synthetic ' + rounds, messageSeqs: [events.length - 1], source: { kind: 'fallback' },
    })
    const stream = new Accumulator()
    const push = chunk => stream.push({ time: time++, chunk })
    const block = { type: 'text', text: answer }
    push({ type: 'block-start', blockType: 'text', index: 0 })
    for (let i = 0; i < answer.length; i += 48) push({ type: 'text-delta', text: answer.slice(i, i + 48), index: 0 })
    push({ type: 'block-end', block, index: 0 })
    const usage = { inputTokens: 160, outputTokens: 240 }
    push({ type: 'usage', usage })
    push({ type: 'finish', reason: { kind: 'stop' } })
    append('assistant/message', { ...step, stream: [...stream.snapshot()], usage,
      message: { id: 'lc-assistant-' + turn, role: 'assistant', content: [block],
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' } } }, true)
    append('step/end', step)
    append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return events
}

// 计数、摘要和流式块校验一律来自关闭写句柄、重开只读句柄后的事件。
export function verifyCorpus(events, rounds, expand) {
  let users = 0, assistants = 0, code = 0, mixed = 0, deltas = 0, bytes = 0
  const digest = createHash('sha256')
  let index = 0
  function next(type) {
    const event = events[index++]
    if (event?.type !== type || event.seq !== index - 1) throw Error('corpus-record-' + index)
    return event.data
  }
  for (let turn = 1; turn <= rounds; turn++) {
    const { question, answer } = sample(turn)
    if (next('turn/start').turn !== turn || next('step/start').turn !== turn) throw Error('corpus-start')
    const user = next('user/message')
    if (turn === 1) next('session/title')
    const reply = next('assistant/message')
    const prompt = user.content[0].text
    const text = reply.message.content[0].text
    if (user.role !== 'user' || reply.message.role !== 'assistant' || reply.turn !== turn ||
        prompt !== question || text !== answer) throw Error('corpus-body-' + turn)
    const parts = expand(reply.stream).filter(({ chunk }) => chunk.type === 'text-delta')
    if (parts.length < 2 || parts.map(({ chunk }) => chunk.text).join('') !== text) throw Error('corpus-stream-' + turn)
    if (next('step/end').turn !== turn || next('turn/end').turn !== turn) throw Error('corpus-end')
    users++
    assistants++
    if (text.includes(String.fromCharCode(96).repeat(3) + 'ts')) code++
    if (text.includes('**核对表**')) mixed++
    deltas += parts.length
    const pair = JSON.stringify([prompt, text]) + '\n'
    bytes += Buffer.byteLength(pair)
    digest.update(pair)
  }
  if (events.length !== index) throw Error('corpus-extra-records')
  return { rounds: assistants, users, assistants, messages: users + assistants, code, mixed, deltas,
    events: events.length, bytes, sha256: digest.digest('hex') }
}

export async function seed({ engine, root, cwd, id, rounds }) {
  if (!SCALES.includes(rounds) || !/^lc040-[a-f0-9]{32}$/.test(id)) throw Error('invalid-fixture')
  await requireEmptyRoot(root)
  const manifest = join(engine, 'package.json')
  const resolve = createRequire(manifest).resolve
  const load = name => import(pathToFileURL(resolve('@deepseek-ai/' + name)).href)
  for (const name of ['dsh', 'dsh-session', 'dsh-llm', 'dsh-session-persistence-jsonl',
    'dsh-api-session-controller', 'dsh-client-ui-chat', 'dsh-client-ui-conversation']) {
    const file = name === 'dsh' ? manifest : resolve('@deepseek-ai/' + name + '/package.json')
    const pkg = JSON.parse(await readFile(file, 'utf8'))
    if (pkg.name !== '@deepseek-ai/' + name || pkg.version !== VERSION) throw Error('version-mismatch-' + name)
  }
  const { Context } = await load('cordis')
  const persistence = await load('dsh-session-persistence-jsonl')
  const { SESSION_FORMAT_VERSION } = await load('dsh-session')
  const { validateSessionLog } = await load('dsh-session-store')
  const { AssistantStreamAccumulator, expandAssistantStream } = await load('dsh-llm/assistant-stream')
  const header = { version: SESSION_FORMAT_VERSION, id, createdAt: 1700000000000,
    cwd, isSeeded: false, delegationDepth: 0 }
  const ctx = new Context()
  try {
    const events = makeHistory(rounds, AssistantStreamAccumulator)
    validateSessionLog(header, events)
    await requireEmptyRoot(root)
    await ctx.plugin(persistence, { root })
    const writer = await ctx.sessionPersistence.create(header)
    try { await writer.append(events) } finally { await writer.close() }
    const reader = await ctx.sessionPersistence.open(id, 'read')
    try {
      const stored = await reader.read()
      if (reader.header.id !== id || reader.header.cwd !== cwd) throw Error('corpus-header')
      return { id, engine: VERSION, format: SESSION_FORMAT_VERSION, node: process.version,
        ...verifyCorpus(stored.events, rounds, expandAssistantStream) }
    } finally { await reader.close() }
  } finally { await ctx.fiber.dispose() }
}

// run-as 从应用数据根启动。即使离开宿主命令也不能选择另一个数据目录。
export async function seedApk(id, rounds) {
  const files = await realpath('files')
  const home = join(files, 'home', '.dsh')
  if (await realpath(home) !== home) throw Error('redirected-home')
  await lstat(join(files, '.snapshot-transaction')).then(() => { throw Error('snapshot-refresh') }, err => {
    if (err.code !== 'ENOENT') throw err
  })
  return seed({ engine: join(files, 'usr/lib/node_modules/@deepseek-ai/dsh'),
    root: join(home, 'sessions'), cwd: join(home, 'workspaces'), id, rounds })
}
