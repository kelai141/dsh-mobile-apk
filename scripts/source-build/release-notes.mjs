import { resolve } from 'node:path'

// Both assembly jobs produce a draft. Preserve supplied Markdown verbatim.
export function releaseNotes(version, body) {
  if (!version?.trim()) throw new Error('缺少已验证的发布版本')
  if (body?.trim()) return body
  return '# v' + version + ' 发布说明\n\n## 更新内容\n\n待填写\n\n## 已知限制\n\n待填写\n'
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  process.stdout.write(releaseNotes(process.argv[2], process.env.RELEASE_NOTES))
}
