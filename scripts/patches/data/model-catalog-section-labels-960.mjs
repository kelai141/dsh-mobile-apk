import { replaceOnce } from '../lib/replace-once.mjs'

export const MARKER = 'dsh-mobile model catalog section labels (#960)'

const CATALOG_ATTRS = '"data-dsh-model-catalog":probe.provider===void 0?"custom":probe.provider,'
  + '"aria-label":t(`models`)+" · "+(probe.provider===void 0?t(`customTag`):probe.provider),'

// Keep the existing section and panel replacements byte-compatible with 0.2.2.
const SECTION = 'return(0,react_jsx_runtime.jsxs)(`section`,{className:ModelsSection_module_css_default[`modelCatalog`],'
const PANEL = 'className:ModelsSection_module_css_default[`addPanel`]'
const DIRECT = [
  SECTION + '"aria-label":t(`models`),',
  SECTION + '/* ' + MARKER + ': 每个目录区带上归属，读屏与按 label 定位都不再撞名。 */' + CATALOG_ATTRS,
]
const HIDE_PANEL = [
  'hidden:mode!==`catalog`,' + PANEL,
  '/* ' + MARKER + ': 隐藏面板不进无障碍树。 */hidden:mode!==`catalog`,"aria-hidden":mode!==`catalog`,' + PANEL,
]

// In 0.3 the same fold also renders unrelated preferences. Supply attributes
// only to the two catalog editors and keep the visible title and toggle intact.
const FOLD = 'function FoldSection(props){const body=(0,react.useId)();const shown=props.collapsible===false||props.open;'
  + 'return(0,react_jsx_runtime.jsxs)(`section`,{className:ModelsSection_module_css_default[`fold`],'
const EDITOR = 'return(0,react_jsx_runtime.jsxs)(FoldSection,{title:t(`models`),'
const DEEPSEEK = 'return(0,react_jsx_runtime.jsxs)(FoldSection,{title:props.t(`models`),'
const TOGGLE = 'open:rowState.listOpen,onToggle:rowState.setListOpen,'
const PROVIDER = 'family===`deepseek`?(0,react_jsx_runtime.jsx)(DeepSeekModelsEditor,{...catalogProps,'
const FOLDED = [
  [FOLD + '"aria-label":props.title,',
    '/* ' + MARKER + ' */function dshCatalogLabels(probe,t){return{' + CATALOG_ATTRS + '}}'
      + FOLD + '...(props.dshCatalog??{"aria-label":props.title}),'],
  [EDITOR + TOGGLE, EDITOR + 'dshCatalog:dshCatalogLabels(probe,t),' + TOGGLE],
  [PROVIDER + 'defaultContextWindow:', PROVIDER + 'dshCatalog:dshCatalogLabels({provider:props.provider},t),defaultContextWindow:'],
  [DEEPSEEK + TOGGLE, DEEPSEEK + 'dshCatalog:props.dshCatalog,' + TOGGLE],
]

function hasFoldedEditor(source) {
  return source.includes(FOLD) || source.includes(EDITOR) || source.includes(DEEPSEEK)
}

function layout(source) {
  const direct = DIRECT.some(anchor => source.includes(anchor))
  if (direct === hasFoldedEditor(source)) return undefined
  return direct ? [DIRECT, HIDE_PANEL] : [...FOLDED, HIDE_PANEL]
}

function applied(source, [before, after]) {
  const start = source.indexOf(after)
  return start >= 0 && start === source.lastIndexOf(after) && !source.includes(before)
}

export function hasModelCatalogSectionLabels(source) {
  const edits = layout(source)
  return edits !== undefined && source.split(MARKER).length - 1 === 2
    && edits.every(edit => applied(source, edit))
}

export function patchModelCatalogSectionLabels(source) {
  if (hasModelCatalogSectionLabels(source)) return source
  if (source.includes(MARKER) || source.includes('"data-dsh-model-catalog"') || source.includes('dshCatalog')) {
    throw new Error('model-catalog-section-labels-960: incomplete catalog patch')
  }
  const edits = layout(source)
  if (!edits) {
    if (hasFoldedEditor(source)) {
      throw new Error('model-catalog-section-labels-960: mixed catalog layouts')
    }
    throw new Error('model-catalog-section-labels-960: 目录区锚点未命中（期望 1 处，实际 0 处）——上游 ModelListEditor 已变，请人工核对')
  }
  let result = source
  for (const [before, after] of edits) {
    result = replaceOnce(result, before, after, 'model catalog: ' + before.slice(0, 90))
  }
  if (!hasModelCatalogSectionLabels(result)) throw new Error('model-catalog-section-labels-960: incomplete result')
  return result
}
