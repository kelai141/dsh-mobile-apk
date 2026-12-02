export const MARKER = 'dsh-mobile custom provider availability (#1899)'

const NOTICE = 'savedIdentity===void 0?null:(0,react_jsx_runtime.jsx)(`p`,{className:ModelsSection_module_css_default[`savedNotice`]'
const AVAILABILITY_NOTICE = [
  '/* ' + MARKER + ' */',
  'state.status===`ready`&&state.writable&&(!customOffered||!customEnabled)?',
  '(0,react_jsx_runtime.jsxs)(`div`,{className:ModelsSection_module_css_default[`addActions`],',
  'children:[(0,react_jsx_runtime.jsx)(`p`,{className:ModelsSection_module_css_default[`notice`],',
  'role:`status`,children:t(`dshCustomProviderUnavailable`)}),',
  '(0,react_jsx_runtime.jsx)(`button`,{type:`button`,className:ModelsSection_module_css_default[`secondaryButton`],',
  'onClick:()=>{controller.load()},children:t(`retry`)})]}):null,',
].join('')

const EN = 'readOnly:`The settings document is read-only in this deployment.`,'
const ZH = 'readOnly:`当前部署的设置文档为只读。`,'
const LOCALES = [
  [EN, 'dshCustomProviderUnavailable:`Custom model providers are temporarily unavailable. Reload the provider settings to try again.`,'],
  [ZH, 'dshCustomProviderUnavailable:`自定义模型供应商暂不可用，请重新加载供应商设置。`,'],
]

export function hasCustomProviderAvailability(source) {
  return source.includes(AVAILABILITY_NOTICE + NOTICE) &&
    LOCALES.every(([anchor, copy]) => source.includes(anchor + copy))
}

export function patchCustomProviderAvailability(source) {
  if (hasCustomProviderAvailability(source)) return source
  if (source.includes(MARKER) || source.includes('dshCustomProviderUnavailable')) {
    throw new Error('custom-provider-availability-1899: 已存在不完整补丁')
  }
  const changes = [[NOTICE, AVAILABILITY_NOTICE + NOTICE], ...LOCALES.map(([anchor, copy]) => [anchor, anchor + copy])]
  if (changes.some(([anchor]) => source.split(anchor).length !== 2)) {
    throw new Error('custom-provider-availability-1899: 上游设置页或语言锚点已变动')
  }
  return changes.reduce((result, [anchor, replacement]) => result.replace(anchor, () => replacement), source)
}
