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
		options = { ...options, env: { ...options.env, DSH_PNPM_PLUGIN_SERVICE: "1" } };
	}`

export function hasPluginPnpmPlatform(source) {
  return source.includes(replacement)
}

export function patchPluginPnpmPlatform(source) {
  if (hasPluginPnpmPlatform(source)) return source
  if (source.includes(APK_PNPM_PLATFORM_MARKER)) throw new Error('APK plugin platform policy is incomplete')
  return replaceOnce(source, entry, replacement, APK_PNPM_PLATFORM_MARKER)
}

// pnpm 10.12.1 hoists the previous lockfile with force:true. This graph
// supplies only directory keys for removal, but missing packages (including
// foreign optional binaries) would otherwise be fetched back into the store.
// Keep the graph intact. Use pnpm's own no-fetch path only for that graph.
const previous = 'prevGraph = (await _lockfileToHoistedDepGraph(currentLockfile, {\n          ...opts,'
const previousPatched = previous + '\n          dshPreviousGraph: process.env.DSH_PNPM_PLUGIN_SERVICE === "1",'
const skip = 'const skipFetch = opts.currentHoistedLocations?.[depPath]?.includes(depLocation) &&'
const skipPatched = skip.replace('= opts.', '= opts.dshPreviousGraph || opts.')

export function patchPnpmPreviousGraph(source) {
  if (source.includes(previousPatched) && source.includes(skipPatched)) return source
  if (source.includes('dshPreviousGraph')) throw new Error('Incomplete pnpm previous graph patch')
  const marked = replaceOnce(source, previous, previousPatched, 'pnpm previous hoisted graph')
  return replaceOnce(marked, skip, skipPatched, 'pnpm hoisted fetch')
}
