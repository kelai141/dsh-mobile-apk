import { replaceOnce } from '../lib/replace-once.mjs'

// Both client bundles use the account plugin's own contact handler. Only
// the icon import, weight and size differ between the two menu entries.
const CONTACT_ID = 'id:`contact`'
const ITEMS = [
  '_deepseek_ai_dsh_client_ui_primitives.IconPaperPlaneOutlineMedium,{size:16}',
  '_deepseek_ai_dsh_client_ui_primitives_client.IconPaperPlaneOutlineRegular,{size:14}',
].map(icon => '{id:`contact`,label:t(`contactUs`),icon:(0,react_jsx_runtime.jsx)(' + icon + ')},')

const OPERATIONS = 'const operations={'
const METHOD = 'contactUs(){'
const END = 'throw result.error}};'
const DESKTOP = 'if(desktop){const controller=new DesktopOnboardingController('
const HOOK = 'if(typeof globalThis!==`undefined`){globalThis.__dshContactUs=()=>{try{operations.contactUs()}catch(_error){}}}'

function uniqueIndex(source, token) {
  const index = source.indexOf(token)
  return index === source.lastIndexOf(token) ? index : -1
}

function hasContactOperation(source) {
  const start = uniqueIndex(source, OPERATIONS)
  const method = uniqueIndex(source, METHOD)
  const end = uniqueIndex(source, DESKTOP)
  return start >= 0 && start < method && method < end
}

export function hasAccountFeedbackEntry(source) {
  return !source.includes(CONTACT_ID)
    && uniqueIndex(source, 'globalThis.__dshContactUs') >= 0
    && source.includes(HOOK + DESKTOP)
    && hasContactOperation(source)
}

export function patchAccountFeedbackEntry(source) {
  if (hasAccountFeedbackEntry(source)) return source
  if (source.includes('__dshContactUs') || !hasContactOperation(source)) {
    throw new Error('Incomplete account feedback bridge or missing contact operation')
  }
  const item = ITEMS.find(candidate => source.includes(candidate))
  if (!item || uniqueIndex(source, CONTACT_ID) < 0) {
    throw new Error('Expected one supported account feedback menu item')
  }
  const menu = replaceOnce(source, item, '', 'account feedback menu item')
  return replaceOnce(menu, END + DESKTOP, END + HOOK + DESKTOP, 'account operations tail')
}
