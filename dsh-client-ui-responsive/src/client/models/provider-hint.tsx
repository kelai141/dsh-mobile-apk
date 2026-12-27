// settings.models.provider-card 按服务适配器 adapterNs 分发。目录卡片和已保存的
// pi-ai 路由都能命中，未保存的自定义草稿还没有目录行，不会触发这个槽。
import type { ReactElement } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

// 与 ui-settings-models 的 provider-card 槽同形，仅在编译期声明。
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'settings.models.provider-card': {
      kind: 'keyed'
      scope: 'root'
      owner: { provider: unknown; configured: boolean; keyConfigured: boolean }
    }
  }
}

import { zh, en, NS } from './provider-hint.locales.ts'

/** 提供模型服务的适配器命名空间。 */
export const CUSTOM_PROVIDER_NS = 'llm-pi-ai'

export { NS as LOCALE_NS, zh, en }

/** 组件 props：只用到框架注入的 `t`。 */
export interface ProviderHintProps {
  t: (key: 'hint.catalog') => string
}

/** 目录优先，未收录的路由可查询端点或手动填写。 */
export function CustomProviderHint(props: ProviderHintProps): ReactElement {
  const t = props.t
  return (
    <div
      data-dsh-custom-provider-hint=''
      style={{
        margin: '8px 0 0',
        padding: '6px 8px',
        borderRadius: '6px',
        background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))',
        color: 'var(--dsw-alias-label-secondary, inherit)',
        fontSize: '12px',
        lineHeight: '1.5',
      }}
    >
      <div>{t('hint.catalog')}</div>
    </div>
  )
}