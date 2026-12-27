import { replaceOnce } from '../lib/replace-once.mjs'

const root = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/'
const hostMarker = 'dsh-mobile incoming workspace host'
const menuMarker = 'dsh-mobile incoming workspace menu'

// The shell supplies its FileIncoming path without touching disk. Older registry
// entries can use a different private prefix (e.g. /data/user/0 vs /data/data)
// while retaining the fixed suffix. New registrations use the resolved path,
// which need not have that suffix when the incoming directory is itself a link.
const changes = [
  ['function workspaceView(workspace, environments) {', `/* ${hostMarker} */
import { realpathSync as dshMobileRealpathSync } from "node:fs";
function dshMobileIsIncomingWorkspace(path) {
	const protectedPath = process.env.DSH_MOBILE_INCOMING_WORKSPACE;
	if (typeof protectedPath !== "string" || !protectedPath.startsWith("/") || typeof path !== "string") return false;
	if (path === protectedPath) return true;
	if (!path.startsWith("/")) return false;
	try {
		const target = dshMobileRealpathSync.native(protectedPath);
		if (path === target) return true;
		// Only probe a registered path for the legacy private spelling. A matching
		// name or suffix is never itself proof, and ordinary paths are never opened.
		const suffix = "/home/.dsh/workspaces/incoming";
		return path.endsWith(suffix) && protectedPath.endsWith(suffix) && dshMobileRealpathSync.native(path) === target;
	} catch {
		// A missing or unreadable path is not evidence of an alias. The exact
		// shell-owned spelling is still protected above, without filesystem I/O.
		return false;
	}
}
function dshMobileWorkspacePath(path) {
	return dshMobileIsIncomingWorkspace(path) ? { path, dshMobileKeepWorkspace: true } : { path };
}
function workspaceView(workspace, environments) {`],
  ...['workspace', 'record'].map(name => {
    const path = 'environments.mainDirectory(' + name + '.defaultEnvironmentId)'
    return ['path: ' + path + ',', '...dshMobileWorkspacePath(' + path + '),']
  }),
  // At the actual serialized user command, so old clients and stale/open dialogs
  // cannot unregister the row. Do not wrap registry.delete: it also repairs old
  // noncanonical records during incoming-workspace registration.
  ['if (!await this.ctx.workspaceRegistry.delete(', `const workspace = this.requireWorkspace(request.workspaceId);
			if (dshMobileIsIncomingWorkspace(this.ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId))) {
				throw new RemoteError("gateway/bad-request", "临时工作区不可删除 / The temporary workspace cannot be removed.", {});
			}
			if (!await this.ctx.workspaceRegistry.delete(`],
]
const provider = 'id:`workspace.delete`,target:`workspace`,order:300,resolve:({workspaceId,displayTitle})=>'
const menu = [[provider + 'ctx.remoteAccess.source', provider + '/* ' + menuMarker + ' */!workspaces.list.getSnapshot().items.some(w=>w.workspaceId===workspaceId&&w.dshMobileKeepWorkspace===true)&&ctx.remoteAccess.source']]

function makePatch(file, marker, edits) {
  const check = source => edits.every(([before, after]) => source.split(after).length === 2 && source.split(before).length === after.split(before).length)
  return {
    file: root + file, scope: 'engine', check,
    apply(source) {
      if (check(source)) return source
      if (source.includes(marker)) throw new Error(marker + ': partial patch')
      return edits.reduce((text, [before, after]) => replaceOnce(text, before, after, marker), source)
    },
  }
}

export const incomingWorkspaceHost = makePatch('dsh-api-workspace-controller/lib/index.js', hostMarker, changes)
export const incomingWorkspaceMenu = makePatch('dsh-client-ui-workspace/lib/client.js', menuMarker, menu)
