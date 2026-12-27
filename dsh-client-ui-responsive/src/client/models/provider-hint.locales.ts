// pi-ai 优先使用内置目录，未收录的路由按当前协议查询端点。
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

export const NS = 'android-custom-provider-hint'

export const zh = {
  'hint.catalog': '内置目录已收录的提供商会优先显示目录中的模型。其他提供商可从端点获取模型，也可点“添加模型”手动填写模型 ID。',
}

export const en = {
  'hint.catalog': 'Providers in the built-in catalog show catalog models first. For other providers, fetch models from the endpoint or use “Add model” to enter a model ID manually.',
}

export type ProviderHintKey = keyof typeof zh
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'android-custom-provider-hint': ProviderHintKey }
}
