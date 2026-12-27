import { replaceOnce } from '../lib/replace-once.mjs'

// Keep the upstream page, wire record, projection and follow contracts. The mobile
// client asks for a turn window and pages backwards from its first event's seq.
// Unwindowed Session API consumers retain the original message-only semantics.
const marker = 'dsh-mobile history page budget'
// The bundler can rename module locals without changing the paginate signature.
const bindings = [
  'const MESSAGE_TYPES = new Set(["user/message", "assistant/message"]);',
  'if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue;',
  'function entryFor(event) {',
]
const intact = source => bindings.every(site => source.split(site).length === 2)
const declaration = 'function paginate(events, beforeSeq, maxMessages, throughSeq, turnWindow) {'
const originalReturn = '\treturn {\n\t\tevents: events.slice(cut, end),\n\t\thasMore: cut > 0\n\t};'
const limitedReturn = '\tif (turnWindow !== void 0) cut = SessionLogOffset(dshMobileHistoryCut(events, cut, end, end === throughSeq + 1));\n' + originalReturn

// Walk backwards without slicing the entire upstream window. A candidate owns
// every source in its suffix, including transitive references and replacement
// ranges. Tools belong to their originating assistant message within a step.
// Prefer whole turns, then complete messages. If the newest group alone exceeds
// either limit, emit it intact so the older-page cursor still makes progress.
const helpers = String.raw`/* ${marker} */
function dshMobileHistoryCut(events, first, end, atHead) {
	const byteLimit = 512 * 1024;
	const recordLimit = 1024;
	// Only the pinned head can identify an open turn. A prepend may simply
	// end inside a closed turn. Keep its ordinary message cut in that case.
	let floor = end;
	if (atHead) {
		for (let i = end - 1; i >= first; i--) {
			if (events[i].type === "turn/end") break;
			if (events[i].type === "turn/start") {
				floor = i;
				break;
			}
		}
	}
	if (end - first > recordLimit) {
		first = dshMobileHistorySplit(events, first, end, recordLimit, 0, floor);
		if (end - first > recordLimit) return first;
	}
	// Nearly all ordinary windows fit even at the worst JSON escape expansion.
	// Bound the walk and avoid serializing those records twice.
	let remaining = byteLimit - 2;
	function charge(value, depth) {
		if (typeof value === "string") remaining -= 2 + 6 * value.length;
		else if (value === null || typeof value !== "object") remaining -= 25;
		else if (depth > 16) remaining = -1;
		else {
			remaining -= 2;
			for (const key in value) {
				remaining -= 4 + 6 * key.length;
				charge(value[key], depth + 1);
				if (remaining < 0) break;
			}
		}
	}
	for (let i = first; i < end; i++) {
		remaining -= 26;
		charge(events[i], 0);
		if (remaining < 0) return dshMobileHistorySplit(events, first, end, 0, byteLimit - 2, floor);
	}
	return first;
}
function dshMobileHistorySplit(events, first, end, recordLimit, bytesLeft, sourceFloor) {
	let turnCut;
	let messageCut;
	let oversized = false;
	const calls = new Set();
	const callKey = (data, id) => data.turn + ":" + data.step + ":" + id;
	for (let index = end - 1; index >= first; index--) {
		const event = events[index];
		if (!oversized) {
			if (recordLimit) oversized = end - index > recordLimit;
			else {
				bytesLeft -= Buffer.byteLength(JSON.stringify(entryFor(event)), "utf8") + (index === end - 1 ? 0 : 1);
				oversized = bytesLeft < 0;
			}
			if (oversized && (turnCut !== void 0 || messageCut !== void 0)) return turnCut ?? messageCut;
		}
		if (Array.isArray(event.sourceEventSeqs)) {
			for (const seq of event.sourceEventSeqs) if (Number.isSafeInteger(seq) && seq >= 0 && seq < sourceFloor) sourceFloor = seq;
		}
		if (event.surfaceOp?.op === "replace" && Number.isSafeInteger(event.surfaceOp.startSeq)) sourceFloor = Math.min(sourceFloor, event.surfaceOp.startSeq);
		const type = event.type;
		const data = event.data;
		if (type === "tool/call" || type === "tool/result") {
			const id = type === "tool/call" ? data?.callId : data?.message?.source?.callId;
			if (id !== void 0) calls.add(callKey(data, id));
		} else if (type === "assistant/message" && calls.size) {
			const content = data?.message?.content;
			if (Array.isArray(content)) for (const block of content) if (block.type === "tool-call") calls.delete(callKey(data, block.id));
		} else if (type === "step/start" || type === "turn/start") {
			calls.clear();
		}
		if (index > sourceFloor || calls.size) continue;
		if (type === "turn/start") turnCut = index;
		else if (MESSAGE_TYPES.has(type) && isAppendSurfaceEvent(event)) messageCut = index;
		else continue;
		if (oversized) {
			// Keep the leading structural markers with the only oversized group.
			while (index > first && (events[index - 1].type === "turn/start" || events[index - 1].type === "step/start")) index--;
			return index;
		}
	}
	return first;
}
`
const patchedDeclaration = helpers + declaration

export const historyPageBudget = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/index.js',
  scope: 'engine',
  check(source) {
    return intact(source) && [marker, declaration, patchedDeclaration, originalReturn, limitedReturn].every(site => source.split(site).length === 2)
  },
  apply(source) {
    if (historyPageBudget.check(source)) return source
    if (source.includes(marker) || source.includes('dshMobileHistoryCut')) {
      throw new Error('history-page-budget: partial patch')
    }
    if (!intact(source)) throw new Error('history-page-budget: pagination bindings drift')
    const withHelper = replaceOnce(source, declaration, patchedDeclaration)
    return replaceOnce(withHelper, originalReturn, limitedReturn)
  },
}
