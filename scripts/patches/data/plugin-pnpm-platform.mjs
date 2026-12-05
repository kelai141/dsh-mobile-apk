import { replaceOnce } from '../lib/replace-once.mjs'

export const APK_PNPM_PLATFORM_MARKER = 'dsh-mobile APK plugin install platform'
const entry = 'async function runProfilePnpm(context, args, options) {'
const platformFlag = '--config.supported-architectures=' + JSON.stringify({
  os: ['current'],
  cpu: ['current'],
  libc: ['current'],
})
const replacement = entry + `
	/* ${APK_PNPM_PLATFORM_MARKER} */
	if (process.platform === "android" && process.env.DSH_FILES_DIR && options.execution === "service" &&
		["add", "install", "update"].includes(args[0])) {
		args = [...args, ${JSON.stringify(platformFlag)}];
	}`

export function hasPluginPnpmPlatform(source) {
  return source.includes(replacement)
}

export function patchPluginPnpmPlatform(source) {
  if (hasPluginPnpmPlatform(source)) return source
  if (source.includes(APK_PNPM_PLATFORM_MARKER)) throw new Error('APK plugin platform policy is incomplete')
  return replaceOnce(source, entry, replacement, APK_PNPM_PLATFORM_MARKER)
}
