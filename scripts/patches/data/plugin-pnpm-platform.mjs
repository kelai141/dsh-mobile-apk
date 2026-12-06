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
const updateRemovals = [
  ['const removal = await settled("remove", name, this.removeBundle(name));',
    'const removal = await settled("remove", name, this.removeBundle(name, true));'],
  ['if (result.stage === "enable") await settled("remove", name, this.removeBundle(name));',
    'if (result.stage === "enable") await settled("remove", name, this.removeBundle(name, true));'],
  ['\t\tremoveBundle(name) {', '\t\tremoveBundle(name, forUpdate = false) {'],
  ['\t\t\t\t\t"remove",\n\t\t\t\t\tname,',
    `\t\t\t\t\t"remove",\n\t\t\t\t\tname,
					...forUpdate && process.platform === "android" && process.env.DSH_FILES_DIR ? [${JSON.stringify(platformFlag)}] : [],`],
]

export function hasPluginPnpmPlatform(source) {
  return source.includes(replacement) && updateRemovals.every(([, updated]) => source.includes(updated))
}

export function patchPluginPnpmPlatform(source) {
  if (hasPluginPnpmPlatform(source)) return source
  if (!source.includes(replacement)) {
    if (source.includes(APK_PNPM_PLATFORM_MARKER)) throw new Error('APK plugin platform policy is incomplete')
    source = replaceOnce(source, entry, replacement, APK_PNPM_PLATFORM_MARKER)
  }
  return updateRemovals.reduce((updated, [before, after]) =>
    replaceOnce(updated, before, after), source)
}
