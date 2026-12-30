import { replaceOnce } from '../lib/replace-once.mjs'

// Keep handles by exact Agent identity. Another owner can publish a new Agent
// under the same session id. Never detach its session or release its lock.
const controller = 'var ApiSessionAgentController = class {'
const fields = `${controller}
	/* dsh-mobile session stop handles */
	dshMobileHandles = new WeakMap();
	dshMobileRemember(handle) {
		this.dshMobileHandles.set(handle.agent, handle);
		return handle;
	}`
const lookup = 'ctx.typert.lookups.configure("agent", async (sessionId) => {'
const listener = `ctx.on("workspace/session-stop", async ({ sessionIds }) => {
			await Promise.all(sessionIds.map(async (id) => {
				const agent = ctx.agents.get(id);
				const handle = this.dshMobileHandles.get(agent);
				if (!handle || agent.status !== "idle") return;
				try {
					await handle.dispose();
				} catch (error) {
					ctx.logger.warn("session-controller: idle Agent disposal failed", error);
				}
			}));
		});
		${lookup}`
const fork = 'await agents.createFromData(child, {'
const forkEnd = 'await chosen.afterPresetMount?.(agentCtx, agent);\n\t\t\t\t\t}\n\t\t\t\t});'
const sites = [
  [controller, fields],
  [lookup, listener],
  [fork, 'const dshMobileChild = ' + fork],
  [forkEnd, forkEnd + '\n\t\t\t\tthis.agents.dshMobileRemember(dshMobileChild);'],
]

// One ordinary resume, one blank-session reuse, and one fresh creation.
const calls = /return \(await this\.ctx\.agents\.(resume|create)\(\{[^;]+?\}\)\)\.agent;/g
const retained = /return this\.dshMobileRemember\(await this\.ctx\.agents\.(resume|create)\(\{[^;]+?\}\)\)\.agent;/g
const complete = (source, pattern) =>
  Array.from(source.matchAll(pattern), match => match[1]).join(',') === 'resume,resume,create'

export const sessionStopHandles = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/index.js',
  scope: 'engine',
  check(source) {
    return sites.every(([, after]) => source.split(after).length === 2) &&
      complete(source, retained) && !source.match(calls)
  },
  apply(source) {
    if (sessionStopHandles.check(source)) return source
    if (source.includes('dshMobileRemember') || source.includes('dshMobileHandles') || !complete(source, calls)) {
      throw new Error('session-stop-handles: partial patch or Agent factory drift')
    }
    for (const [before, after] of sites) source = replaceOnce(source, before, after)
    return source.replace(calls, call => call.replace('return (await', 'return this.dshMobileRemember(await'))
  },
}
