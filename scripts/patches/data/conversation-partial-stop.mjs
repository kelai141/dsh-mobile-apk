import { replaceOnce } from '../lib/replace-once.mjs'

// The first history page has a hard cap of 500 messages. The in-progress turn
// can fill it on its own, with its start just outside the window. Use the same
// turn id when a subsequent prepend restores the start. Never re-page the log.
const marker = 'dsh-mobile partial turn stop'
const anchor = 'return turn?.status===`open`&&turn.start!==void 0?turn.turn:void 0'
const fallback = '/* ' + marker + ' */' +
  'if(turn?.status===`unknown`&&this.hasMore&&this.inputs.size>=500&&snapshot.turnOrder.length===1' +
  '&&turn.start===void 0&&turn.end===void 0&&Number.isSafeInteger(turn.turn)&&turn.turn>0&&turn.steps.length>0)return turn.turn;'
const guard = 'if(!session.running||session.removed||session.subagent!==null&&session.subagent.address.mode!==`continuable`' +
  '||uiSession.pendingInteractions.getSnapshot().get(sessionId)!==void 0)return void 0;return turnSource.getSnapshot()'
const once = (text, needle) => text.split(needle).length === 2
const intact = source => [anchor, guard, 'this.hasMore=hasMore;const sorted=[...entries]', 'for(const entry of sorted)this.inputs.set(entry.event.seq,entry);this.locationIndex.rebuild(sorted)']
  .every(needle => once(source, needle))

export const conversationPartialStop = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js',
  scope: 'engine',
  check(source) {
    return intact(source) && once(source, marker) && once(source, fallback + anchor)
  },
  apply(source) {
    if (conversationPartialStop.check(source)) return source
    if (!intact(source) || source.includes(marker) || source.includes('this.inputs.size>=500')) {
      throw new Error('conversation-partial-stop: conversation window or stop guard drift')
    }
    return replaceOnce(source, anchor, fallback + anchor)
  },
}
