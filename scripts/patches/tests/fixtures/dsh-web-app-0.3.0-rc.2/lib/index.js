import { t as parsePublicUrl } from "./public-url-D_dMK-yI.js";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { auditStartupEntries } from "@deepseek-ai/dsh-app-boot";
import * as FrontendStatic from "@deepseek-ai/dsh-host-frontend-static";
import { bindUrlHost, isLoopbackHost } from "@deepseek-ai/dsh-host-webserver";
import { launchEnvironmentOf, launchedThroughSsh } from "@deepseek-ai/dsh-launch-environment";
import { scrubbedParentEnv } from "@deepseek-ai/dsh-subprocess";
//#region lib/types/index.js
/**
* @deepseek-ai/dsh-web-app — the browser-surface bundle's runtime glue plugin
* plus the bundle patch (`cordis.patch.yml`, declared by the `dsh.bundle.patch`
* manifest field). The plugin owns the browser-surface glue: it resolves
* the built frontend dist (workspace knowledge of this bundle, never user
* config), mounts the `frontend-static` fallback owner over it, registers the
* bash-visible web runtime variable, the entry URL lines, and the
* default-browser handoff, and provides the `webApp` service. An advertised
* `publicUrl` replaces the published bind-address URL. Non-loopback
* HTTP binds trigger an exposure warning. App command-line values arrive
* through the `webStartup` service expressions in the bundle patch.
* @module @deepseek-ai/dsh-web-app
*/
/** Stable Cordis plugin name. */
const name = "web-app";
const ANNOUNCED_ROOTS = /* @__PURE__ */ new WeakSet();
/** Services required before the web runtime can mount. */
const inject = ["webServer"];
const Config = z.object({
	openBrowser: z.boolean().default(true),
	printUrl: z.boolean().default(true),
	surfaceContext: z.boolean().default(true),
	publicUrl: z.transform(z.string(), (value) => parsePublicUrl(value).href)
});
/** Environment variable naming the advertised URL of this Web GUI. */
const DSH_WEB_URL = "DSH_WEB_URL";
const BROWSER_OPENER_MODULE = import.meta.resolve("open");
const BROWSER_OPENER_PROGRAM = `
try {
  const { default: open } = await import(${JSON.stringify(BROWSER_OPENER_MODULE)})
  const launcher = await open(process.argv[1])
  if (process.platform === 'win32') {
    // open resolves at PowerShell spawn; keep it referenced until that launcher hands the URL to Windows.
    const code = launcher.exitCode ?? await new Promise((resolve, reject) => {
      function onError(error) {
        launcher.off('close', onClose)
        reject(error)
      }
      function onClose(code) {
        launcher.off('error', onError)
        resolve(code)
      }
      launcher.ref()
      launcher.once('error', onError)
      launcher.once('close', onClose)
    })
    if (code !== 0) throw new Error('browser operating-system launcher exited with code ' + String(code))
  }
  process.exitCode = 0
} catch (error) {
  // The parent turns this exit into the manual-URL warning.
  console.error(error)
  process.exitCode = 1
}
`;
/**
* Dist location is workspace knowledge of this bundle: anchored on the
* frontend package manifest, not configured. Existence is a request-time
* concern — the fallback owner reads files per request, so a composition
* whose page never reaches the fallback seat (the static worker preview
* ships its own page and carries no dist) boots without one.
*/
function resolveDistIndex() {
	const require = createRequire(import.meta.url);
	try {
		return join(dirname(require.resolve("@deepseek-ai/dsh-web-frontend/package.json")), "dist", "index.html");
	} catch {
		/* v8 ignore next 2 -- reachable only when the frontend package is absent from the checkout */
		throw new Error("web-app: @deepseek-ai/dsh-web-frontend is not resolvable from this composition");
	}
}
/** Start the maintained platform opener without forwarding Harness credentials. */
function spawnBrowserLauncher(url) {
	return spawn(process.execPath, [
		"--input-type=module",
		"--eval",
		BROWSER_OPENER_PROGRAM,
		"--",
		url
	], {
		env: scrubbedParentEnv(),
		stdio: [
			"ignore",
			"inherit",
			"pipe"
		]
	});
}
/** Hand one URL to the operating system's default browser. */
async function openBrowser(url, signal) {
	signal?.throwIfAborted();
	const launcher = spawnBrowserLauncher(url);
	let launcherStderr = "";
	launcher.stderr?.setEncoding("utf8");
	launcher.stderr?.on("data", (chunk) => {
		launcherStderr += chunk;
	});
	await new Promise((resolve, reject) => {
		const abort = () => {
			launcher.kill();
		};
		function onError(error) {
			launcher.off("close", onClose);
			signal?.removeEventListener("abort", abort);
			reject(error);
		}
		function onClose(code) {
			launcher.off("error", onError);
			signal?.removeEventListener("abort", abort);
			if (signal?.aborted) {
				reject(signal.reason instanceof Error ? signal.reason : new Error("Browser handoff cancelled", { cause: signal.reason }));
				return;
			}
			if (code !== 0) {
				const firstLine = launcherStderr.trim().split(/\r?\n/u)[0];
				const reason = firstLine === void 0 || firstLine === "" ? `browser launcher exited with code ${String(code)}` : firstLine.replace(/^(?:[A-Za-z]*Error):\s*/u, "");
				reject(new Error(reason));
				return;
			}
			if (launcherStderr !== "") process.stderr.write(launcherStderr);
			resolve();
		}
		launcher.once("error", onError);
		launcher.once("close", onClose);
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
	});
}
/** Test hooks for the built dist and native browser handoff; production never mutates them. */
const internals = {
	resolveDistIndex,
	openBrowser
};
/**
* Mount the Web runtime: dist serving, the bash runtime variable, entry URL
* publication, and the default-browser handoff.
* @param ctx - plugin context carrying the webServer service.
* @param config - validated {@link Config}.
*/
function apply(ctx, config) {
	const publicUrl = config.publicUrl ?? void 0;
	const boundHost = ctx.webServer.host;
	if (publicUrl === void 0 && bindUrlHost(boundHost) === void 0) throw new Error(`web-app: bind address ${JSON.stringify(boundHost)} carries an interface zone id, which no URL can express; pass --public-url with the root browsers actually reach it through`);
	if (ctx.webServer.protocol === "http:" && !isLoopbackHost(boundHost)) console.warn(`dsh web: listening on ${boundHost} over plain HTTP; restrict this port to a trusted proxy or network`);
	const handoffBrowser = config.openBrowser && !launchedThroughSsh(launchEnvironmentOf(ctx));
	/** The advertised root: the canonical `publicUrl`, or the listener's own origin. */
	const appRootUrl = () => publicUrl ?? ctx.webServer.getOrigin();
	ctx.provide("webApp", { getAdvertisedUrl: appRootUrl });
	ctx.plugin(FrontendStatic, { distIndex: internals.resolveDistIndex() });
	if (config.surfaceContext) ctx.inject(["shellEnv"], (runtimeCtx) => {
		runtimeCtx.shellEnv.register({
			name: "web-runtime",
			variables: { [DSH_WEB_URL]: { description: "Advertised URL of the DeepSeek Harness Web GUI serving this session." } },
			resolve: () => ({ [DSH_WEB_URL]: appRootUrl() })
		});
	});
	if (config.printUrl || handoffBrowser) {
		const lifetime = new AbortController();
		let opening;
		ctx.effect(() => async () => {
			lifetime.abort();
			await opening;
		}, "web-app: startup handoff");
		const announceReady = () => {
			if (lifetime.signal.aborted || ctx.get("webServer") === void 0 || ANNOUNCED_ROOTS.has(ctx[Context.root])) return;
			const entries = [];
			ctx.emit(ctx.webServer, "webserver/entry-url", appRootUrl(), entries);
			ANNOUNCED_ROOTS.add(ctx[Context.root]);
			if (config.printUrl) for (const entry of entries) console.log(`${entry.label}: ${entry.url}`);
			const entry = entries.find((entry) => entry.open);
			if (handoffBrowser && entry !== void 0) {
				console.log("dsh web: opening the default browser; pass --no-open to disable");
				opening = internals.openBrowser(entry.url, lifetime.signal).catch((error) => {
					if (lifetime.signal.aborted) return;
					const reason = (error instanceof Error ? error.message : String(error)).replaceAll(entry.url, "[login URL]");
					console.error(`web-app: could not open the default browser because ${reason}; use the dsh web URL printed at startup`);
				});
			}
		};
		const settled = ctx.get("loader")?.await();
		if (settled === void 0) announceReady();
		else settled.then(async () => {
			if (lifetime.signal.aborted) return;
			await auditStartupEntries(ctx[Context.root], "dsh web", () => {});
			announceReady();
		}).catch(() => {});
	}
}
//#endregion
export { Config, apply, inject, internals, name };
