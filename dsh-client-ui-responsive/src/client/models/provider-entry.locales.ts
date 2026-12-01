// Models 页自定义 provider 入口的兜底文案（含手动创建表单）。
//
// 背景（真因见 docs/contrib/Dani-Devlop/2026-12-01-custom-provider-fallback-models.md）：
// 上游 Models 页的自定义 provider 表单（API 地址 / API 密钥 / 模型列表）挂在
// `settings.models` 描述视图的运行期状态上——自定义命名空间缺席、协议枚举为空、
// 文档不可写或数据未就绪时，添加入口会被禁用甚至整个不渲染，而 provider 卡片仍在，
// 页面没有任何可用的恢复路径。本文件文案只在上游入口**确实不可达**时随兜底卡片上屏。
//
// 措辞约束：说明文案不是错误样式（不用「失败 / 错误 / error / failed」）；表单的
// 取数与创建反馈如实描述结果，但不出现机器码、内部 key、枚举值或原始诊断报文——
// 用户看到的是「下一步该做什么」，不是内部实现。
export const NS = 'android-custom-provider-entry'

export const zh = {
  'entry.title': '自定义模型 API 入口暂不可用',
  'entry.body': '当前页面没有提供添加自定义模型提供商的入口。可以在下方手动创建一个兼容 OpenAI 的提供商，或点「重新检测」，等入口恢复后再使用页面自带的添加流程。',
  'entry.retry': '重新检测',

  'form.title': '手动创建兼容 OpenAI 的提供商',
  'form.route.label': '供应商 ID',
  'form.route.placeholder': 'my-gateway',
  'form.route.hint': '以小写字母开头，可使用小写字母、数字和短横线；它将作为该提供商的唯一标识。',
  'form.route.invalid': '需以小写字母开头，之后可使用小写字母、数字和短横线。',
  'form.route.taken': '已有提供商使用了这个 ID，请换一个。',
  'form.baseUrl.label': 'API 地址（Base URL）',
  'form.baseUrl.placeholder': 'https://api.example.com/v1',
  'form.baseUrl.invalid': '请输入以 http:// 或 https:// 开头的完整地址。',
  'form.apiKey.label': 'API 密钥（可选）',
  'form.apiKey.hint': '留空表示该端点无需密钥。',
  'form.modelId.label': '模型 ID',
  'form.modelId.placeholder': 'model-a',
  'form.modelId.duplicate': '这个模型已经在列表里。',
  'form.modelId.add': '添加',

  'fetch.action': '获取模型列表',
  'fetch.loading': '正在获取模型列表…',
  'fetch.empty': '端点没有返回任何模型。',
  'fetch.failed': '获取失败。请检查 API 地址与密钥后重试。',
  'fetch.hint': '从端点获取后勾选需要的模型，或直接填写模型 ID 后点「添加」。',
  'fetch.adopt': '使用选中的模型',

  'models.title': '已选模型',
  'models.remove': '移除',
  'models.keepOne': '至少保留一个模型才能创建。',

  'create.action': '创建提供商',
  'create.loading': '正在创建…',
  'create.done': '提供商已创建。重新打开「设置 → 模型」即可看到它的卡片。',
  'create.conflict': '设置刚刚被其他操作更新，请重试。',
  'create.failed': '当前无法写入提供商设置，请稍后重试。',
  'create.keyFailed': '提供商已保存，但密钥写入失败。之后可在该提供商卡片上重新填写密钥。',
}

export const en = {
  'entry.title': 'Custom model API entry is unavailable right now',
  'entry.body': 'This page currently offers no way to add a custom model provider. You can create an OpenAI-compatible provider manually below, or press "Check again" and use the built-in add flow once the entry is back.',
  'entry.retry': 'Check again',

  'form.title': 'Create an OpenAI-compatible provider manually',
  'form.route.label': 'Provider ID',
  'form.route.placeholder': 'my-gateway',
  'form.route.hint': 'Starts with a lowercase letter; lowercase letters, digits and hyphens are allowed. It uniquely identifies this provider.',
  'form.route.invalid': 'Start with a lowercase letter, then use lowercase letters, digits and hyphens.',
  'form.route.taken': 'A provider with this ID already exists. Pick another one.',
  'form.baseUrl.label': 'API address (Base URL)',
  'form.baseUrl.placeholder': 'https://api.example.com/v1',
  'form.baseUrl.invalid': 'Enter a full address starting with http:// or https://.',
  'form.apiKey.label': 'API key (optional)',
  'form.apiKey.hint': 'Leave empty if this endpoint needs no key.',
  'form.modelId.label': 'Model ID',
  'form.modelId.placeholder': 'model-a',
  'form.modelId.duplicate': 'This model is already in the list.',
  'form.modelId.add': 'Add',

  'fetch.action': 'Fetch model list',
  'fetch.loading': 'Fetching the model list…',
  'fetch.empty': 'The endpoint returned no models.',
  'fetch.failed': 'Fetch failed. Check the base URL and the API key, then try again.',
  'fetch.hint': 'Fetch from the endpoint and tick the models you need, or type a model ID and press "Add".',
  'fetch.adopt': 'Use selected models',

  'models.title': 'Selected models',
  'models.remove': 'Remove',
  'models.keepOne': 'Keep at least one model to create.',

  'create.action': 'Create provider',
  'create.loading': 'Creating…',
  'create.done': 'Provider created. Reopen Settings → Models to see its card.',
  'create.conflict': 'The settings were just changed elsewhere. Please retry.',
  'create.failed': 'Provider settings cannot be written right now. Please try again later.',
  'create.keyFailed': 'Provider saved, but storing the key failed. Re-enter the key on the provider card later.',
}

export type ProviderEntryKey = keyof typeof zh
// 命名空间必须登记进 LocaleNamespaceMap，`locale.register(ns, { zh, en })` 的**有类型**
// 重载才接受它（同 provider-hint.locales.ts 的 #979 结论：未登记 ⇒ 引擎 translate 兜底
// 返回 key，卡片里出现字面量）。声明与字典同文件，键集由字典推导。
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'android-custom-provider-entry': ProviderEntryKey }
}
