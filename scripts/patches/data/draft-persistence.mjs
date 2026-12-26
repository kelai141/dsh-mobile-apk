// The packaged WebView entry owns the actual Zustand persistence subscriber.
// Keep hydration, actions, selectors, JSON encoding and storage errors in that entry.
export const DRAFT_PERSISTENCE_MARKER = 'dsh-mobile draft persistence'
export const DRAFT_PERSISTENCE_LIFECYCLE_MARKER = 'dsh-mobile draft lifecycle'

// One coordinator per WebView realm. Owners contain no store, UI, snapshot or timer.
// A pending entry holds only the latest immutable state until its first fixed deadline.
function createDraftWrites() {
  const owners = new Map()
  const dirty = new Map()
  // A shell can remount with the same store. Only explicit deletion retires
  // it synchronously. A discarded store's writer is otherwise reachable
  // through its subscription or a pending job, never through the owner token.
  const discarded = typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry(({ name, owner }) => {
      if (owners.get(name) === owner) owners.delete(name)
    })
    : undefined
  function cancel(name) {
    const job = dirty.get(name)
    if (job) {
      dirty.delete(name)
      clearTimeout(job.timer)
    }
    return job
  }
  function flush(name) {
    const job = cancel(name)
    if (job && owners.get(name) === job.owner) job.write(job.state)
  }
  function flushAll() {
    for (const name of Array.from(dirty.keys())) flush(name)
  }
  function hidden() {
    return typeof document !== 'undefined' && (document.hidden || document.visibilityState === 'hidden')
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', flushAll)
    window.addEventListener('dsh-mobile:flush-conversation-draft', flushAll)
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => { if (hidden()) flushAll() })
    document.addEventListener('freeze', flushAll)
  }
  function draftOnly(state, before) {
    if (!state || !before || state.draft === before.draft || hidden()) return false
    const text = typeof state.draft === 'string' ? state.draft : state.draft?.text
    if (typeof text !== 'string' || text.length === 0) return false
    const keys = Object.keys(state)
    return keys.length === Object.keys(before).length &&
      keys.every(key => key === 'draft' || (Object.hasOwn(before, key) && Object.is(state[key], before[key])))
  }
  return {
    open(name) {
      if (typeof name !== 'string' || !(name === 'dsh.conversation' || name.startsWith('dsh.conversation.'))) return
      // Reopening the same session must hydrate the last edit before superseding its writer.
      flush(name)
      const previous = owners.get(name)
      if (previous) discarded?.unregister(previous)
      const owner = {}
      owners.set(name, owner)
      return owner
    },
    listen(name, owner, write) {
      if (!owner) return write
      discarded?.register(write, { name, owner }, owner)
      return (state, before) => {
        if (owners.get(name) !== owner) return
        // A clear, a send or any view change writes the complete latest state synchronously.
        if (!draftOnly(state, before)) {
          cancel(name)
          write(state)
          return
        }
        const pending = dirty.get(name)
        if (pending) {
          pending.state = state
          return
        }
        const job = { owner, write, state }
        dirty.set(name, job)
        job.timer = setTimeout(() => {
          if (dirty.get(name) === job) flush(name)
        }, 200)
      }
    },
    guardClear(name, remove) {
      const owner = owners.get(name)
      if (!owner) return remove
      return () => {
        if (owners.get(name) !== owner) return
        cancel(name)
        owners.delete(name)
        discarded?.unregister(owner)
        remove()
      }
    },
  }
}

const INSTALL = '/* ' + DRAFT_PERSISTENCE_MARKER + ' */const dshMobileDraftWrites=(' + createDraftWrites.toString().replace(/\r\n/g, '\n') + ')();'
const STORE = 'id:"@deepseek-ai/dsh-client-store"'
const OWNER = 'const dshMobileDraftOwner=dshMobileDraftWrites.open('
const LISTEN = 'dshMobileDraftWrites.listen('
const CLEAR = 'dshMobileDraftWrites.guardClear('

// Vite changes chunk and identifier names. Match the complete owned subscriber,
// including the previous-state-capable Zustand listener, and reject partial drift.
const ATTACH = /(function [\w$]+\(([\w$]+),([\w$]+)\)\{if\(!\(typeof localStorage>"u"\)\)\{)(try\{const ([\w$]+)=localStorage\.getItem\(\3\);\5!==null&&\2\.setState\(JSON\.parse\(\5\),!0\)\}catch\([\w$]+\)\{console\.error\([^)]{1,100}rehydration failed:[^)]{1,30}\)\})(\2\.subscribe\()(([\w$]+)=>\{try\{localStorage\.setItem\(\3,JSON\.stringify\(\8\)\)\}catch\([\w$]+\)\{console\.error\([^)]{1,100}persistence failed:[^)]{1,30}\)\}\})(\)\}\})/g
const REMOVE = /(store:[\w$]+,clearPersisted:)(\(\)=>\{if\(!\(([\w$]+)===void 0\|\|typeof localStorage>"u"\)\)try\{localStorage\.removeItem\(\3\)\}catch\{\}\})/g

function once(source, token) {
  return source.split(token).length === 2
}

function transformStore(source) {
  const [attach, duplicate] = source.matchAll(ATTACH)
  const [clear, duplicateClear] = source.matchAll(REMOVE)
  const end = source.indexOf(STORE)
  if (!once(source, STORE) || !attach || duplicate || !clear || duplicateClear ||
      attach.index >= clear.index || clear.index >= end || end - attach.index > 2000) {
    throw new Error('draft-persistence: expected the complete WebView client-store subscriber and clear path')
  }
  const [, header, , key, hydrate, , subscribe, writer, , tail] = attach
  return source.replace(attach[0], () =>
    INSTALL + header + OWNER + key + ');' + hydrate + subscribe + LISTEN + key +
    ',dshMobileDraftOwner,' + writer + ')' + tail)
    .replace(clear[0], () => clear[1] + CLEAR + clear[3] + ',' + clear[2] + ')')
}

export function hasDraftPersistence(source) {
  if (![INSTALL, OWNER, LISTEN, CLEAR, DRAFT_PERSISTENCE_MARKER].every(token => once(source, token))) return false
  const original = source.replace(INSTALL, '')
    .replace(/const dshMobileDraftOwner=dshMobileDraftWrites\.open\([\w$]+\);/, '')
    .replace(/dshMobileDraftWrites\.listen\([\w$]+,dshMobileDraftOwner,([^\n]{1,320}?\}\})\)\)/, '$1)')
    .replace(/dshMobileDraftWrites\.guardClear\([\w$]+,([^\n]{1,180}?\}\})\)/, '$1')
  try { return transformStore(original) === source } catch { return false }
}

export function patchDraftPersistence(source) {
  if (hasDraftPersistence(source)) return source
  if (source.includes(DRAFT_PERSISTENCE_MARKER) || source.includes('dshMobileDraftWrites')) {
    throw new Error('draft-persistence: partial or duplicate patch')
  }
  return transformStore(source)
}

// The conversation bundle owns input/session lifecycle. These synchronous signals
// flush already submitted immutable snapshots only. They never publish a new draft.
const SIGNAL = 'dshMobileFlushConversationDraft();'
const LIFECYCLE = '/* ' + DRAFT_PERSISTENCE_LIFECYCLE_MARKER + ' */' +
  'function dshMobileFlushConversationDraft(){if(typeof window!=="undefined"&&typeof window.dispatchEvent==="function")window.dispatchEvent(new Event("dsh-mobile:flush-conversation-draft"))}'
const SEAMS = [
  ['function readConversationDraft(sessionId){', LIFECYCLE + 'function readConversationDraft(sessionId){' + SIGNAL],
  ['if(this.disposed)return;const timestamp=Date.now();let state;if(this.snapshot.phase===',
    'if(this.disposed)return;' + SIGNAL + 'const timestamp=Date.now();let state;if(this.snapshot.phase==='],
  ['if(this.persistDraft===write)this.persistDraft=void 0',
    'if(this.persistDraft===write){this.persistDraft=void 0;' + SIGNAL + '}'],
  ['const drafts=shell.dispose();this.shells.delete(binding);',
    'const drafts=shell.dispose();' + SIGNAL + 'this.shells.delete(binding);'],
]

export function hasDraftPersistenceLifecycle(source) {
  return once(source, DRAFT_PERSISTENCE_LIFECYCLE_MARKER) && SEAMS.every(([, after]) => once(source, after))
}

export function patchDraftPersistenceLifecycle(source) {
  if (hasDraftPersistenceLifecycle(source)) return source
  if (source.includes('dshMobileFlushConversationDraft') || source.includes(DRAFT_PERSISTENCE_LIFECYCLE_MARKER) ||
      !once(source, 'bindDraftPersistence(actions.setDraft);inputActions.persistDraft()') ||
      !SEAMS.every(([before]) => once(source, before))) {
    throw new Error('draft-persistence-lifecycle: expected the intact conversation lifecycle')
  }
  return SEAMS.reduce((text, [before, after]) => text.replace(before, () => after), source)
}
