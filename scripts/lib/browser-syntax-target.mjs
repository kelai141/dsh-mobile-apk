// Shared browser-only target. The Node bundles use the engine runtime, not WebView.
export const BROWSER_TARGET = 'chrome83'

// One inventory for lowering and validating both loose files and archives.
export const classifyBrowserAsset = (rel) => {
  if (/(^|\/)dsh-web-frontend\/dist\/.*\.js$/.test(rel)) return 'frontend-dist'
  if (/(^|\/)lib\/client\.js$/.test(rel)) return 'client-bundle'
  // 对齐 @deepseek-ai/dsh-client-modules 的 CLIENT_CHUNK_FILE 与 Host 路由：
  // 排除 client.node.js / client.node.*，但 client.nodejs-*.js 仍是合法浏览器分片。
  if (/(^|\/)lib\/client\.(?!node\.)[A-Za-z0-9][A-Za-z0-9._-]*\.js$/.test(rel)) return 'client-chunk'
  return null
}
