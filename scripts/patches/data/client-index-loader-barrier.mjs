import { replaceOnce } from '../lib/replace-once.mjs'

export const CLIENT_INDEX_LOADER_BARRIER_MARKER = 'dsh-mobile client index Loader barrier (G2)'

const PEER_RESOURCE = 'resource: (request, peer) => {'
const ASYNC_PEER_RESOURCE = 'resource: async (request, peer) => {'
const ASSET_RETURN = 'if (target !== distRoot && target !== distIndex) return serveStatic(request, distRoot, distIndex);'
const PEER = 'const pagePeer = peer;'
const INDEX_RETURN = 'return serveStatic(request, distRoot, distIndex, render);'
const WAIT = 'if (loader !== void 0) await loader.await();'
const PEER_BARRIER = [
	'/* ' + CLIENT_INDEX_LOADER_BARRIER_MARKER + ': publish the settled graph for this peer. */',
	'const loader = ctx.get("loader");',
	WAIT,
	'request.signal.throwIfAborted();',
	'pagePeer.signal.throwIfAborted();',
	INDEX_RETURN,
].join('\n\t\t\t')

export function hasClientIndexLoaderBarrier(source) {
	if (source.split(CLIENT_INDEX_LOADER_BARRIER_MARKER).length !== 2) return false
	if (source.includes(INDEX_RETURN)) {
		const resource = source.indexOf(ASYNC_PEER_RESOURCE)
		const assets = source.indexOf(ASSET_RETURN)
		const peer = source.indexOf(PEER)
		return resource >= 0 && assets > resource && peer > assets && source.indexOf(PEER_BARRIER) > peer
			&& source.split(INDEX_RETURN).length === 2
	}
	return source.includes('authorizeIndex, renderIndex, loader) {')
		&& source.includes(WAIT + '\n\t\t\tbody = renderIndex(await readFile(distIndex, "utf8"));')
		&& source.includes('const dshMobileLoader = ctx.get("loader");')
		&& source.includes('dshMobileLoader) }), "frontend-static: fallback seat");')
}

export function planClientIndexLoaderBarrier(source) {
	if (hasClientIndexLoaderBarrier(source)) return source
	if (source.includes(CLIENT_INDEX_LOADER_BARRIER_MARKER)) {
		throw new Error('client-index Loader barrier: incomplete installation')
	}
	// The peer-aware fallback already separates index authorization from static
	// reads. Wait outside the filesystem error handler and keep the admitted peer.
	if (source.includes(INDEX_RETURN)) {
		const resource = replaceOnce(source, PEER_RESOURCE, ASYNC_PEER_RESOURCE, 'peer resource')
		const patched = replaceOnce(resource, INDEX_RETURN, PEER_BARRIER, 'peer index response')
		if (!hasClientIndexLoaderBarrier(patched)) {
			throw new Error('client-index Loader barrier: unexpected peer or asset route')
		}
		return patched
	}

	// The earlier fallback authorizes inside serveStatic and receives the
	// loader as its last argument. Leave the generated output byte-compatible.
	const SIG_OLD = 'async function serveStatic(request, distRoot, distIndex, authorizeIndex, renderIndex) {'
	const SIG_NEW = 'async function serveStatic(request, distRoot, distIndex, authorizeIndex, renderIndex, loader) {'
	const BODY_OLD = '\t\t\tbody = renderIndex(await readFile(distIndex, "utf8"));'
	const BODY_NEW = [
		'\t\t\t/* ' + CLIENT_INDEX_LOADER_BARRIER_MARKER + ': clientModules defers its startup flush',
		' * onto this same Loader settle continuation. Await it here, before the index render, so',
		' * that flush finishes before renderIndex snapshots the client graph. Static assets take',
		' * the other branch and do not wait. */',
		'\t\t\tif (loader !== void 0) await loader.await();',
		BODY_OLD,
	].join('\n')
	for (const [before, label] of [[SIG_OLD, 'serveStatic signature'], [BODY_OLD, 'renderIndex call']]) {
		if (source.split(before).length !== 2) throw new Error('client-index Loader barrier anchor mismatch: ' + label)
	}
	let out = source.replace(SIG_OLD, SIG_NEW).replace(BODY_OLD, BODY_NEW)
	// 注册处把 loader 传进去（apply 作用域里有 ctx）
	const REG_OLD = 'ctx.effect(() => ctx.webServer.registerFallback('
	const REG_NEW = [
		'const dshMobileLoader = ctx.get("loader");',
		'ctx.effect(() => ctx.webServer.registerFallback('
	].join('\n')
	if (out.split(REG_OLD).length !== 2) throw new Error('client-index Loader barrier anchor mismatch: registerFallback')
	out = out.replace(REG_OLD, REG_NEW)
	const TAIL_OLD = '${open}<base href="./">`)) }), "frontend-static: fallback seat");'
	const TAIL_NEW = '${open}<base href="./">`), dshMobileLoader) }), "frontend-static: fallback seat");'
	if (out.split(TAIL_OLD).length !== 2) throw new Error('client-index Loader barrier anchor mismatch: fallback seat tail')
	out = out.replace(TAIL_OLD, TAIL_NEW)
	return out
}
