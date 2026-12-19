import { replaceOnce } from '../lib/replace-once.mjs'

const root = 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/'
const hostMarker = 'dsh-mobile incoming workspace host'
const menuMarker = 'dsh-mobile incoming workspace menu'

// Workspace paths in the registry are canonical. The shell supplies the canonical
// path of its own FileIncoming directory at launch, not a translated display title.
const changes = [
  ['function workspaceView(workspace) {', `/* ${hostMarker} */
function dshMobileIsIncomingWorkspace(path) {
	return typeof path === "string" && path !== "" && path === process.env.DSH_MOBILE_INCOMING_WORKSPACE;
}
function workspaceView(workspace) {`],
  ...['workspace', 'record'].map(name => {
    const path = 'path: ' + name + '.path,'
    return [path, path + '\n		...(dshMobileIsIncomingWorkspace(' + name + '.path) ? { dshMobileKeepWorkspace: true } : {}),']
  }),
  // At the actual serialized user command, so old clients and stale/open dialogs
  // cannot unregister the row. Do not wrap registry.delete: it also repairs old
  // noncanonical records during incoming-workspace registration.
  ['if (!await this.ctx.workspaceRegistry.delete(', `if (dshMobileIsIncomingWorkspace(this.requireWorkspace(request.workspaceId).path)) {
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
