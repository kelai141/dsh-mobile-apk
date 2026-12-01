// Models 页自定义 provider 入口的兜底文案。
//
// 背景（真因见 docs/contrib/Dani-Devlop/2026-12-01-custom-provider-entry-models.md）：
// 上游 Models 页的自定义 provider 表单（API 地址 / API 密钥 / 模型列表）挂在
// `settings.models` 描述视图的运行期状态上——pi-ai 命名空间缺席、协议枚举为空、
// 文档不可写或数据未就绪时，添加入口会被禁用甚至整个不渲染，而 provider 卡片仍在。
// 页面此时没有任何可用的恢复路径。本文案只在上游入口**确实不可达**时随兜底卡片上屏。
//
// 措辞约束：不是错误样式（不用「失败 / 错误 / error / failed」），不出现机器码、
// 内部 key 与枚举值——用户看到的是「入口现在拿不到」，不是诊断报文。
export const NS = 'android-custom-provider-entry'

export const zh = {
  'entry.title': '自定义模型 API 入口暂不可用',
  'entry.body': '当前页面没有提供添加自定义模型提供商的入口。入口恢复后，这里可以填写 API 地址、API 密钥和模型列表来接入兼容 OpenAI 的服务。可先点下方按钮重新检测。',
  'entry.retry': '重新检测',
}

export const en = {
  'entry.title': 'Custom model API entry is unavailable right now',
  'entry.body': 'This page currently offers no way to add a custom model provider. Once the entry returns, you can enter the API address, API key and model list to connect an OpenAI-compatible service. Use the button below to check again.',
  'entry.retry': 'Check again',
}

export type ProviderEntryKey = keyof typeof zh
// 命名空间必须登记进 LocaleNamespaceMap，`locale.register(ns, { zh, en })` 的**有类型**
// 重载才接受它（同 provider-hint.locales.ts 的 #979 结论：未登记 ⇒ 引擎 translate 兜底
// 返回 key，卡片里出现字面量）。声明与字典同文件，键集由字典推导。
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'android-custom-provider-entry': ProviderEntryKey }
}
