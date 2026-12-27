// Match the complete set of static notice translations before editing any of
// them. Keep the acknowledgement key, actions and surrounding copy upstream.
const notices = new Map([
  ['Preview Notice', {
    product: 'DeepSeek Harness for Android',
    desktop: 'The new desktop app now targets a broad range of users, while developer-related advanced features can be enabled in the settings',
    settings: 'You can enable advanced developer features in settings',
  }],
  ['预览版说明', {
    original: 'DeepSeek Harness 目前的版本',
    product: 'DeepSeek Harness Android 版',
    desktop: '现在，新的桌面端面向广泛用户，开发者相关的进阶功能可在配置中开启使用',
    settings: '你可以在设置中开启面向开发者的进阶功能',
  }],
  ['プレビューに関するお知らせ', {
    product: 'Android 版 DeepSeek Harness',
    desktop: '新しいデスクトップアプリは幅広いユーザーを対象としていますが、開発者向けの高度な機能は設定で有効にできます',
    settings: '開発者向けの高度な機能は設定で有効にできます',
  }],
  ['Aviso previo', {
    product: 'DeepSeek Harness para Android',
    desktop: 'La nueva aplicación de escritorio ahora está dirigida a una amplia gama de usuarios, mientras que las funciones avanzadas relacionadas con los desarrolladores se pueden habilitar en la configuración',
    settings: 'Puedes activar las funciones avanzadas para desarrolladores en la configuración',
  }],
  ["Avis d'aperçu", {
    product: 'DeepSeek Harness pour Android',
    desktop: "La nouvelle application de bureau cible désormais un large éventail d'utilisateurs, tandis que les fonctionnalités avancées liées aux développeurs peuvent être activées dans les paramètres",
    settings: 'Vous pouvez activer les fonctionnalités avancées pour les développeurs dans les paramètres',
  }],
  ['Vorschauhinweis', {
    product: 'DeepSeek Harness für Android',
    desktop: 'Die neue Desktop-App richtet sich nun an ein breites Nutzerspektrum, während entwicklerbezogene erweiterte Funktionen in den Einstellungen aktiviert werden können',
    settings: 'Erweiterte Entwicklerfunktionen können in den Einstellungen aktiviert werden',
  }],
  ['Уведомление о предварительной версии', {
    product: 'DeepSeek Harness для Android',
    desktop: 'Новое настольное приложение теперь ориентировано на широкий круг пользователей, а расширенные функции для разработчиков можно включить в настройках',
    settings: 'В настройках можно включить расширенные функции для разработчиков',
  }],
  ['Aviso de visualização', {
    product: 'DeepSeek Harness para Android',
    desktop: 'O novo aplicativo de desktop agora é direcionado a uma ampla gama de usuários, enquanto recursos avançados relacionados ao desenvolvedor podem ser habilitados nas configurações',
    settings: 'Você pode ativar recursos avançados para desenvolvedores nas configurações',
  }],
])

const bodyKey = /(?:\bwelcomeBody|"welcomeBody")\s*:/g
const entry = /((?:\bwelcomeTitle|"welcomeTitle"):`([^`$]+)`,(?:welcomeBody|"welcomeBody"):`)([^`$]+)`/g

function matches(source, patched) {
  if (source.match(bodyKey)?.length !== notices.size) return false
  const remaining = new Map(notices)
  for (const [, , title, body] of source.matchAll(entry)) {
    const notice = remaining.get(title)
    if (!notice) return false
    remaining.delete(title)
    const { original = 'DeepSeek Harness', product, desktop, settings } = notice
    if (/^DeepSeek Harness (?:目前的 )?\d+\.\d+/.test(body)) return false
    if (patched) {
      if (!body.startsWith(product) || body.includes(desktop) || body.split(settings).length !== 2) return false
    } else if (!body.startsWith(original) || body.startsWith(product) || body.split(desktop).length !== 2 || body.replace(desktop, '').includes(settings)) {
      return false
    }
  }
  return remaining.size === 0
}

/** Check every localized body, including the quoted keys in the Japanese bundle. */
export function hasMobilePreviewNotice(source) {
  return matches(source, true)
}

/** Replace only the platform and settings clauses in the welcome step. */
export function patchMobilePreviewNotice(source) {
  if (hasMobilePreviewNotice(source)) return source
  if (!matches(source, false)) throw new Error('mobile-preview-notice: unexpected or partially patched translations')
  const result = source.replace(entry, (_, prefix, title, body) => {
    const { original = 'DeepSeek Harness', product, desktop, settings } = notices.get(title)
    return prefix + product + body.slice(original.length).replace(desktop, settings) + '`'
  })
  if (!hasMobilePreviewNotice(result)) throw new Error('mobile-preview-notice: incomplete result')
  return result
}
