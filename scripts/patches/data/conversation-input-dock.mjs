// ConversationContent only uses the complete input snapshot for the dock.
// Keep the exact slot payload and selector, but subscribe at its one consumer.
const marker = 'dsh-mobile conversation input dock'
const begin = 'function ConversationContent(props){'
const end = 'function ConversationPanel('
const subscribe = 'const inputState=useInput(s=>s);'
const zone = 'const zone=session===void 0||inputState===void 0?void 0:{session,input:inputState};'
const dock = 'zone!==void 0&&renderSlot(`conversation.input.dock`,zone)'
const component = '/* ' + marker + ' */function DshMobileInputDock({session,useInput,renderSlot}){' +
  subscribe + zone + 'return ' + dock + '}'
const child = '(0,react_jsx_runtime.jsx)(DshMobileInputDock,{session,useInput,renderSlot})'
const once = (s, value) => s.includes(value) && s.indexOf(value) === s.lastIndexOf(value)
const intact = s => once(s, begin) && once(s, end) && s.indexOf(begin) < s.indexOf(end)
const content = s => s.slice(s.indexOf(begin), s.indexOf(end))
const check = s => intact(s) && once(s, marker) && once(s, component + begin) &&
  once(content(s), child) && !/\b(?:zone|inputState)\b/.test(content(s))

export const conversationInputDock = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js',
  scope: 'engine',
  check,
  apply(source) {
    if (check(source)) return source
    const parent = content(source)
    if (!intact(source) || source.includes('DshMobileInputDock') || source.includes(marker) ||
        ![subscribe, zone, dock].every(s => once(parent, s))) {
      throw new Error('conversation-input-dock: unexpected conversation subscription')
    }
    const next = parent.replace(subscribe, '').replace(zone, '').replace(dock, child)
    const result = source.replace(parent, () => component + next)
    if (!check(result)) throw new Error('conversation-input-dock: input has other consumers')
    return result
  },
}
