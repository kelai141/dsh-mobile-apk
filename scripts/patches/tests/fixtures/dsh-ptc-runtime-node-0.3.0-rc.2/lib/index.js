import { resolvePersistentExecution } from "./configuration.js";
import { stripTypeScriptTypes } from "node:module";
import { PtcImage, PtcInspectableValue, PtcRuntime, PtcRuntimeError, RESERVED_BINDING_GLOBALS, RESERVED_BINDING_WORDS, RESERVED_ERROR_MEMBERS } from "@deepseek-ai/dsh-ptc-runtime";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertNever } from "@deepseek-ai/dsh-util-values";
import z from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS, clampTimeout } from "@deepseek-ai/dsh-timeout";
import "acorn";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { SandboxUnavailableError, classifyRunnerFailure, isRunnerSpawnFailure } from "@deepseek-ai/dsh-sandbox";
import { Buffer as Buffer$1 } from "node:buffer";
import { createBirpc } from "birpc";
//#region lib/types/launch.js
/** Select source or built bootstrap assets in the mounted execution world. */
/**
* Resolve the local carrier default or validate an explicit execution-world invocation.
* @param config - explicit remote or local worker configuration; omitted selects this carrier.
* @returns the worker invocation without guessing from the execution world's paths.
*/
function resolveLaunch(config) {
	const launch = config ?? {
		kind: "pkg" in process ? "embedded" : "node-script",
		executable: process.execPath
	};
	if (launch.executable.length === 0) throw new Error("ptc-runtime-node: launch.executable must be non-empty");
	if (launch.kind === "node-script" && launch.bootstrapPath !== void 0 && !isAbsolute(launch.bootstrapPath)) throw new Error("ptc-runtime-node: launch.bootstrapPath must be absolute");
	return launch;
}
/**
* Select explicit arguments without inheriting host loader or inspector flags.
* @param fs - Filesystem mapping host bootstrap assets into the process world.
* @param config - resolved worker invocation.
* @param maxMessageBytes - Validated frame and queued-write limit.
* @returns Arguments following the resolved Node executable.
*/
function bootstrapArgs(fs, config, maxMessageBytes) {
	switch (config.kind) {
		case "embedded": return [String(maxMessageBytes)];
		case "node-script": return ["--experimental-vm-modules", ...scriptBootstrapArgs(fs, config.bootstrapPath, maxMessageBytes)];
		/* v8 ignore next -- Callers supply the resolved, closed LaunchConfig union. */
		default: return assertNever(config);
	}
}
function scriptBootstrapArgs(fs, bootstrapPath, maxMessageBytes) {
	if (bootstrapPath !== void 0) return [bootstrapPath, String(maxMessageBytes)];
	const mapped = (path) => {
		const result = fs.processPathFromHostPath(path);
		if (result === void 0) throw new Error(`PTC runtime bootstrap is unavailable in the subprocess execution world: ${path}`);
		return result;
	};
	/* v8 ignore next 3 -- built-lib.e2e.ts executes the bundled provider and sibling process.js under plain Node. */
	if (!new URL(import.meta.url).pathname.endsWith(".ts")) return [mapped(fileURLToPath(new URL("./process.js", import.meta.url))), String(maxMessageBytes)];
	const entry = mapped(fileURLToPath(new URL("./process.ts", import.meta.url)));
	const helper = mapped(resolve(dirname(fileURLToPath(import.meta.resolve("@deepseek-ai/dsh-subprocess/package.json"))), "src/control.ts"));
	return [
		"--input-type=module",
		"--eval",
		`const {openInheritedControlChannel}=await import(${JSON.stringify(pathToFileURL(helper).href)});const {runNodeMain}=await import(${JSON.stringify(pathToFileURL(entry).href)});await runNodeMain(openInheritedControlChannel(),${maxMessageBytes},process);`
	];
}
//#endregion
//#region lib/types/config.js
/** Execution mode and resource limits for the Node PTC provider. */
/** Loader defaults for the Node PTC provider. */
const NodeConfig = z.object({
	executionMode: z.union([
		z.const("per-call"),
		z.const("persistent-in-memory"),
		z.const("vm-script")
	]).default("persistent-in-memory"),
	scriptPersistence: z.boolean().default(false),
	replScoped: z.boolean(),
	disableNodeApi: z.boolean().default(false),
	timeoutMs: z.number().default(12e4),
	maxTimeoutMs: z.number().default(6e5),
	maxOutputBytes: z.number().default(67108864),
	maxOldGenerationSizeMb: z.number().default(512),
	maxMessageBytes: z.number().default(134217728),
	maxPendingCalls: z.number().default(128),
	stopGraceMs: z.number().default(3e3),
	graceMs: z.number().default(3e3),
	launch: z.union([z.object({
		kind: z.const("node-script").required(),
		executable: z.string().required(),
		bootstrapPath: z.string()
	}), z.object({
		kind: z.const("embedded").required(),
		executable: z.string().required()
	})])
});
/**
* Select the scoped REPL setting for the configured execution mode.
* @param config - Loader-defaulted fields whose `replScoped` may be omitted.
* @returns The explicit setting; when omitted, the setting that `resolvePersistentExecution` writes for function bodies with
* `persistent-in-memory`, and false in other modes.
*/
function resolveReplScoped(config) {
	return config.replScoped ?? (config.executionMode === "persistent-in-memory" && resolvePersistentExecution().replScoped);
}
/**
* Validate resolved Node limits and paths.
* @param config - Loader-defaulted fields with the selected executable.
*/
function validateConfig(config) {
	if (config.scriptPersistence && config.executionMode !== "vm-script") throw new Error("ptc-runtime-node: scriptPersistence requires executionMode: vm-script");
	if (config.replScoped && config.executionMode !== "persistent-in-memory") throw new Error("ptc-runtime-node: replScoped requires executionMode: persistent-in-memory");
	if (config.disableNodeApi && config.executionMode === "per-call") throw new Error("ptc-runtime-node: disableNodeApi is not supported with executionMode: per-call");
	for (const [key, value] of Object.entries(config)) if (typeof value === "number" && (!Number.isFinite(value) || value <= 0)) throw new Error(`ptc-runtime-node: ${key} must be positive and finite`);
	for (const key of [
		"timeoutMs",
		"maxTimeoutMs",
		"graceMs",
		"stopGraceMs"
	]) if (config[key] > MAX_TIMER_DELAY_MS) throw new Error(`ptc-runtime-node: ${key} exceeds the supported timer range`);
	if (!Number.isSafeInteger(config.maxOutputBytes) || config.maxOutputBytes < 4) throw new Error("ptc-runtime-node: maxOutputBytes must be an integer of at least 4");
	if (!Number.isSafeInteger(config.maxMessageBytes)) throw new Error("ptc-runtime-node: maxMessageBytes must be an integer");
	if (!Number.isSafeInteger(config.maxPendingCalls)) throw new Error("ptc-runtime-node: maxPendingCalls must be an integer");
	if (!Number.isSafeInteger(config.maxOldGenerationSizeMb)) throw new Error("ptc-runtime-node: maxOldGenerationSizeMb must be an integer");
}
//#endregion
//#region lib/types/json-wire.js
/**
* Lossless-JSON snapshots shared by the host and the source bootstrap closure.
* @module @deepseek-ai/dsh-ptc-runtime-node/json-wire
*/
const intrinsicFunctionToString = Reflect.get(Function.prototype, "toString");
const intrinsicReflectApply$1 = Reflect.get(Reflect, "apply");
const IntrinsicError = Error;
const IntrinsicSet = Set;
const intrinsicArrayIsArray$1 = Array.isArray;
const intrinsicArrayPrototype = Array.prototype;
const intrinsicNumberIsFinite = Number.isFinite;
const intrinsicNumberIsSafeInteger = Number.isSafeInteger;
const intrinsicObjectCreate$1 = Object.create;
const intrinsicObjectDefineProperty$1 = Object.defineProperty;
const intrinsicObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const intrinsicObjectGetPrototypeOf = Object.getPrototypeOf;
const intrinsicObjectHasOwn = Object.hasOwn;
const intrinsicObjectIs = Object.is;
const intrinsicObjectKeys$1 = Object.keys;
const intrinsicObjectPrototype = Object.prototype;
const intrinsicObjectPropertyIsEnumerable = Reflect.get(intrinsicObjectPrototype, "propertyIsEnumerable");
const intrinsicReflectOwnKeys = Reflect.ownKeys;
const intrinsicSetAdd = Reflect.get(Set.prototype, "add");
const intrinsicSetDelete = Reflect.get(Set.prototype, "delete");
const intrinsicSetHas = Reflect.get(Set.prototype, "has");
/** Build a data descriptor that cannot inherit model-defined accessor fields. */
function dataDescriptor$1(value) {
	const descriptor = intrinsicObjectCreate$1(null);
	descriptor.value = value;
	return descriptor;
}
/** Define an ordinary enumerable data slot without a prototype-bearing descriptor. */
function defineEnumerableDataProperty$1(target, key, value) {
	const descriptor = dataDescriptor$1(value);
	descriptor.enumerable = true;
	descriptor.configurable = true;
	descriptor.writable = true;
	intrinsicObjectDefineProperty$1(target, key, descriptor);
}
/** Append without consulting a model-mutated `Array.prototype`. */
function append$1(target, value) {
	defineEnumerableDataProperty$1(target, target.length, value);
}
/** Pop without consulting a model-mutated `Array.prototype`. */
function takeLast$1(target) {
	if (target.length === 0) return void 0;
	const index = target.length - 1;
	const value = target[index];
	intrinsicObjectDefineProperty$1(target, "length", dataDescriptor$1(index));
	return value;
}
/** Whether one captured-intrinsic Set contains a value. */
function setHas(target, value) {
	return intrinsicReflectApply$1(intrinsicSetHas, target, [value]);
}
/** Add to one captured-intrinsic Set. */
function setAdd(target, value) {
	intrinsicReflectApply$1(intrinsicSetAdd, target, [value]);
}
/** Delete from one captured-intrinsic Set. */
function setDelete(target, value) {
	intrinsicReflectApply$1(intrinsicSetDelete, target, [value]);
}
/** Whether a realm-owned intrinsic prototype is backed by its native constructor. */
function hasIntrinsicConstructor(prototype, name) {
	const constructor = intrinsicObjectGetOwnPropertyDescriptor(prototype, "constructor")?.value;
	if (typeof constructor !== "function") return false;
	try {
		return constructor.name === name && constructor.prototype === prototype && intrinsicReflectApply$1(intrinsicFunctionToString, constructor, []) === `function ${name}() { [native code] }`;
	} catch {
		return false;
	}
}
/** Whether a candidate is a foreign realm's intrinsic `Object.prototype`. */
function isForeignIntrinsicObjectPrototype(value) {
	return intrinsicObjectGetPrototypeOf(value) === null && hasIntrinsicConstructor(value, "Object");
}
/** Whether an array uses one realm's intrinsic `Array.prototype`, not a subclass or forged prototype. */
function hasPlainArrayPrototype(value) {
	const prototype = intrinsicObjectGetPrototypeOf(value);
	if (prototype === intrinsicArrayPrototype) return true;
	if (!intrinsicArrayIsArray$1(prototype) || !hasIntrinsicConstructor(prototype, "Array")) return false;
	const objectPrototype = intrinsicObjectGetPrototypeOf(prototype);
	return typeof objectPrototype === "object" && objectPrototype !== null && isForeignIntrinsicObjectPrototype(objectPrototype);
}
/** Whether an object is a plain or null-prototype record from any JavaScript realm. */
function hasPlainObjectPrototype(value) {
	const prototype = intrinsicObjectGetPrototypeOf(value);
	return prototype === null || prototype === intrinsicObjectPrototype || typeof prototype === "object" && isForeignIntrinsicObjectPrototype(prototype);
}
/** Return every JSON-visible object key, or reject own data JSON would discard. */
function enumerableStringKeys(value) {
	const keys = intrinsicReflectOwnKeys(value);
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index];
		if (typeof key !== "string" || !intrinsicReflectApply$1(intrinsicObjectPropertyIsEnumerable, value, [key])) return void 0;
	}
	return keys;
}
/**
* Validate and detach one process-boundary value without loading another
* workspace package at runtime. This mirrors the session-owned canonical
* JSON boundary while remaining safe to import from the unbuilt bootstrap.
* Its iterative traversal adds no JavaScript call-stack depth limit.
*
* @param value - the candidate completion value.
* @param isImage - Optional recognition of host-issued binding images.
* @returns a detached lossless-JSON snapshot, or `undefined` when invalid.
*/
function snapshotPtcJsonValue(value, isImage) {
	const active = new IntrinsicSet();
	let root;
	const assign = (destination, item) => {
		if (destination.kind === "root") root = item;
		else if (destination.kind === "array") defineEnumerableDataProperty$1(destination.target, destination.index, item);
		else defineEnumerableDataProperty$1(destination.target, destination.key, item);
	};
	const tasks = [{
		kind: "visit",
		value,
		destination: { kind: "root" }
	}];
	for (let task = takeLast$1(tasks); task !== void 0; task = takeLast$1(tasks)) {
		if (task.kind === "leave") {
			setDelete(active, task.source);
			continue;
		}
		if (task.kind === "array-item") {
			if (!intrinsicObjectHasOwn(task.source, task.index)) return void 0;
			append$1(tasks, {
				kind: "visit",
				value: task.source[task.index],
				destination: {
					kind: "array",
					target: task.target,
					index: task.index
				}
			});
			continue;
		}
		if (task.kind === "object-property") {
			append$1(tasks, {
				kind: "visit",
				value: task.source[task.key],
				destination: {
					kind: "object",
					target: task.target,
					key: task.key
				}
			});
			continue;
		}
		const candidate = task.value;
		if (candidate === null) {
			assign(task.destination, null);
			continue;
		}
		if (typeof candidate === "boolean" || typeof candidate === "string") {
			assign(task.destination, candidate);
			continue;
		}
		if (typeof candidate === "number") {
			if (!intrinsicNumberIsFinite(candidate) || intrinsicObjectIs(candidate, -0)) return void 0;
			assign(task.destination, candidate);
			continue;
		}
		if (typeof candidate !== "object") return void 0;
		if (isImage?.(candidate)) {
			assign(task.destination, candidate);
			continue;
		}
		if (setHas(active, candidate)) return void 0;
		if (intrinsicArrayIsArray$1(candidate)) {
			if (!hasPlainArrayPrototype(candidate)) return void 0;
			const length = candidate.length;
			if (intrinsicReflectOwnKeys(candidate).length !== length + 1) return void 0;
			const target = [];
			assign(task.destination, target);
			setAdd(active, candidate);
			append$1(tasks, {
				kind: "leave",
				source: candidate
			});
			for (let index = length - 1; index >= 0; index--) append$1(tasks, {
				kind: "array-item",
				source: candidate,
				index,
				target
			});
			continue;
		}
		if (!hasPlainObjectPrototype(candidate)) return void 0;
		const keys = enumerableStringKeys(candidate);
		if (keys === void 0) return void 0;
		const target = {};
		assign(task.destination, target);
		setAdd(active, candidate);
		append$1(tasks, {
			kind: "leave",
			source: candidate
		});
		for (let index = keys.length - 1; index >= 0; index--) {
			const key = keys[index];
			/* v8 ignore next -- the loop is bounded by the captured key count. */
			if (key === void 0) return void 0;
			append$1(tasks, {
				kind: "object-property",
				source: candidate,
				key,
				target
			});
		}
	}
	return root;
}
/**
* Flatten one validated JSON value for the process control channel.
* @param value - the lossless JSON value to transport.
* @param image - Optional encoder for registered binding images.
* @returns a pre-order token stream whose own nesting is bounded.
*/
function encodePtcJsonWire(value, image) {
	const wire = [];
	const pending = [value];
	for (let current = takeLast$1(pending); current !== void 0; current = takeLast$1(pending)) {
		const imageToken = current !== null && typeof current === "object" ? image?.(current) : void 0;
		if (imageToken !== void 0) {
			append$1(wire, imageToken);
			continue;
		}
		if (current === null || typeof current === "boolean" || typeof current === "number" || typeof current === "string") {
			append$1(wire, current);
			continue;
		}
		if (intrinsicArrayIsArray$1(current)) {
			append$1(wire, {
				kind: "array",
				length: current.length
			});
			for (let index = current.length - 1; index >= 0; index--) {
				const item = current[index];
				if (item === void 0) throw new IntrinsicError("cannot encode a sparse JSON array");
				append$1(pending, item);
			}
			continue;
		}
		const keys = intrinsicObjectKeys$1(current);
		append$1(wire, {
			kind: "object",
			keys
		});
		for (let index = keys.length - 1; index >= 0; index--) {
			const key = keys[index];
			/* v8 ignore next -- the loop is bounded by the captured key count. */
			if (key === void 0) throw new IntrinsicError("cannot encode a missing JSON object key");
			const item = current[key];
			if (item === void 0) throw new IntrinsicError("cannot encode an undefined JSON object property");
			append$1(pending, item);
		}
	}
	return wire;
}
/** Whether an array contains exactly its dense indexed slots and `length`. */
function isDenseArray(value) {
	if (!hasPlainArrayPrototype(value) || intrinsicReflectOwnKeys(value).length !== value.length + 1) return false;
	for (let index = 0; index < value.length; index++) if (!intrinsicObjectHasOwn(value, index)) return false;
	return true;
}
/** Whether one exact string-key list contains a key, without consulting its prototype. */
function keysContain(keys, expected) {
	for (let index = 0; index < keys.length; index++) if (keys[index] === expected) return true;
	return false;
}
/** Parse one array, object, or image token, rejecting extra or missing fields. */
function parseWireToken(value) {
	if (intrinsicArrayIsArray$1(value) || !hasPlainObjectPrototype(value)) return void 0;
	const keys = enumerableStringKeys(value);
	if (keys === void 0) return void 0;
	const token = value;
	if (token.kind === "array") {
		if (keys.length !== 2 || !keysContain(keys, "kind") || !keysContain(keys, "length")) return void 0;
		const length = token.length;
		return typeof length === "number" && intrinsicNumberIsSafeInteger(length) && length >= 0 ? {
			kind: "array",
			length
		} : void 0;
	}
	if (token.kind === "object") {
		if (keys.length !== 2 || !keysContain(keys, "kind") || !keysContain(keys, "keys")) return void 0;
		const objectKeys = token.keys;
		if (!intrinsicArrayIsArray$1(objectKeys) || !isDenseArray(objectKeys)) return void 0;
		const unique = new IntrinsicSet();
		const normalizedKeys = [];
		const objectKeyValues = objectKeys;
		for (let index = 0; index < objectKeyValues.length; index++) {
			const key = objectKeyValues[index];
			if (typeof key !== "string" || setHas(unique, key)) return void 0;
			setAdd(unique, key);
			append$1(normalizedKeys, key);
		}
		return {
			kind: "object",
			keys: normalizedKeys
		};
	}
	if (token.kind === "image") {
		if (keys.length !== 6 || !keysContain(keys, "kind") || !keysContain(keys, "id") || !keysContain(keys, "path") || !keysContain(keys, "attachmentId") || !keysContain(keys, "width") || !keysContain(keys, "height")) return void 0;
		if (typeof token.id !== "string" || token.id.length === 0 || typeof token.attachmentId !== "string" || token.attachmentId.length === 0 || typeof token.path !== "string" || token.path.length === 0 || typeof token.width !== "number" || !intrinsicNumberIsSafeInteger(token.width) || token.width <= 0 || typeof token.height !== "number" || !intrinsicNumberIsSafeInteger(token.height) || token.height <= 0) return void 0;
		return {
			kind: "image",
			id: token.id,
			attachmentId: token.attachmentId,
			path: token.path,
			width: token.width,
			height: token.height
		};
	}
}
/**
* Rebuild one lossless JSON value from the flat process wire format.
* Malformed or incomplete traffic returns `undefined`; traversal is iterative
* and therefore independent of the transported value's application depth.
* @param input - untrusted message-port payload.
* @param image - Optional decoder for registered binding images.
* @returns the detached JSON value, or `undefined` when the wire is invalid.
*/
function decodePtcJsonWire(input, image) {
	try {
		if (!intrinsicArrayIsArray$1(input) || !isDenseArray(input) || input.length === 0) return void 0;
		const wire = input;
		const frames = [];
		let root;
		let rootAssigned = false;
		const attach = (value) => {
			const parent = frames[frames.length - 1];
			if (!parent) {
				if (rootAssigned) return false;
				root = value;
				rootAssigned = true;
				return true;
			}
			/* v8 ignore next -- completed frames are popped before another token can attach. */
			if (parent.index >= (parent.kind === "array" ? parent.length : parent.keys.length)) return false;
			if (parent.kind === "array") append$1(parent.target, value);
			else {
				const key = parent.keys[parent.index];
				/* v8 ignore next -- object frames are built from validated keys and their exact length. */
				if (key === void 0) return false;
				defineEnumerableDataProperty$1(parent.target, key, value);
			}
			parent.index += 1;
			return true;
		};
		for (let tokenIndex = 0; tokenIndex < wire.length; tokenIndex++) {
			const token = wire[tokenIndex];
			let value;
			let frame;
			if (token === null || typeof token === "boolean" || typeof token === "string") value = token;
			else if (typeof token === "number") {
				if (!intrinsicNumberIsFinite(token) || intrinsicObjectIs(token, -0)) return void 0;
				value = token;
			} else {
				if (typeof token !== "object") return void 0;
				const marker = parseWireToken(token);
				if (!marker) return void 0;
				const remainingTokens = wire.length - tokenIndex - 1;
				if (marker.kind === "array") {
					if (marker.length > remainingTokens) return void 0;
					const target = [];
					value = target;
					if (marker.length > 0) frame = {
						kind: "array",
						target,
						length: marker.length,
						index: 0
					};
				} else if (marker.kind === "object") {
					if (marker.keys.length > remainingTokens) return void 0;
					const target = {};
					value = target;
					if (marker.keys.length > 0) frame = {
						kind: "object",
						target,
						keys: marker.keys,
						index: 0
					};
				} else {
					if (image === void 0) return void 0;
					value = image(marker);
				}
			}
			if (!attach(value)) return void 0;
			if (frame) append$1(frames, frame);
			while (frames.length > 0) {
				const current = frames[frames.length - 1];
				/* v8 ignore next -- the loop condition guarantees a final frame. */
				if (current === void 0) break;
				if (current.index < (current.kind === "array" ? current.length : current.keys.length)) break;
				takeLast$1(frames);
			}
		}
		return frames.length === 0 ? root : void 0;
	} catch {
		return;
	}
}
//#endregion
//#region lib/types/bindings.js
/** Validate and capture the binding names available to one program. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/**
* Reject unusable namespaces before starting a process.
* @param request - Host-owned binding declarations.
* @param programFormat - Evaluator syntax whose internal identifiers must remain reserved.
* @returns Namespaces keyed by their declared global.
*/
function validateBindings(request, programFormat) {
	const bindings = /* @__PURE__ */ new Map();
	for (const namespace of request.bindings) {
		if (!IDENTIFIER.test(namespace.global) || RESERVED_BINDING_WORDS.has(namespace.global) || programFormat === "scoped-repl" && namespace.global.includes("__$binding_")) throw new PtcRuntimeError(`dsh-ptc-runtime-node: binding global ${JSON.stringify(namespace.global)} is not a usable identifier`, "PTC_RUNTIME_INVALID_ARGUMENT");
		if (RESERVED_BINDING_GLOBALS.has(namespace.global)) throw new PtcRuntimeError(`dsh-ptc-runtime-node: reserved binding global ${JSON.stringify(namespace.global)}`, "PTC_RUNTIME_INVALID_ARGUMENT");
		if (bindings.has(namespace.global)) throw new PtcRuntimeError(`dsh-ptc-runtime-node: duplicate binding global ${JSON.stringify(namespace.global)}`, "PTC_RUNTIME_INVALID_ARGUMENT");
		bindings.set(namespace.global, namespace);
	}
	const errorClassNames = /* @__PURE__ */ new Set();
	for (const namespace of request.bindings) {
		const descriptor = namespace.errorClass;
		if (!descriptor) continue;
		if (!IDENTIFIER.test(descriptor.name) || RESERVED_BINDING_WORDS.has(descriptor.name) || programFormat === "scoped-repl" && descriptor.name.includes("__$binding_")) throw new PtcRuntimeError(`dsh-ptc-runtime-node: binding error class ${JSON.stringify(descriptor.name)} is not a usable identifier`, "PTC_RUNTIME_INVALID_ARGUMENT");
		if (RESERVED_BINDING_GLOBALS.has(descriptor.name)) throw new PtcRuntimeError(`dsh-ptc-runtime-node: reserved binding global ${JSON.stringify(descriptor.name)}`, "PTC_RUNTIME_INVALID_ARGUMENT");
		if (bindings.has(descriptor.name) || errorClassNames.has(descriptor.name)) throw new PtcRuntimeError(`dsh-ptc-runtime-node: duplicate injected global ${JSON.stringify(descriptor.name)}`, "PTC_RUNTIME_INVALID_ARGUMENT");
		const member = descriptor.memberNameProperty;
		if (member.length === 0 || RESERVED_ERROR_MEMBERS.has(member)) throw new PtcRuntimeError(`dsh-ptc-runtime-node: binding error member property ${JSON.stringify(descriptor.memberNameProperty)} is not usable`, "PTC_RUNTIME_INVALID_ARGUMENT");
		errorClassNames.add(descriptor.name);
	}
	return bindings;
}
/**
* Invoke a host binding and encode its lossless result.
* @param binding - Current evaluation's function, absent if it was removed.
* @param args - Validated JSON arguments detached from the program.
* @param signal - Evaluation-scoped signal aborted when the evaluation is interrupted or settled.
* @param image - Registers host-issued images with the owning process.
* @returns Flat binding data; unavailable bindings and invalid results reject.
*/
async function invokeBinding(binding, args, signal, image) {
	if (!binding) throw new Error("binding is unavailable in this evaluation; reacquire the current tool");
	const resolved = await binding(args, signal);
	const inspection = resolved instanceof PtcInspectableValue ? resolved.text : void 0;
	const value = snapshotPtcJsonValue(resolved instanceof PtcInspectableValue ? resolved.value : resolved, (value) => image !== void 0 && value instanceof PtcImage);
	if (value === void 0) throw new Error("binding resolution must be lossless JSON");
	return {
		value: encodePtcJsonWire(value, (candidate) => candidate instanceof PtcImage ? image?.(candidate) : void 0),
		...inspection === void 0 ? {} : { inspection }
	};
}
//#endregion
//#region lib/types/rpc.js
/** birpc over newline-delimited JSON on the bounded private process channel. */
const stringify = JSON.stringify;
const parse = JSON.parse;
const messageOf$1 = (error) => error instanceof Error ? error.message : String(error);
/**
* Connect typed methods over one control endpoint; execution owns all deadlines.
* @param stream - Owned control endpoint; `$close()` destroys it and rejects outstanding remote calls.
* @param maxMessageBytes - Maximum incoming JSON line and queued outgoing bytes.
* @param functions - Only these own methods may be called by the peer.
* @param eventNames - Remote methods sent as notifications without a response.
* @param failure - Receives the first I/O error, peer closure or malformed-message failure after the endpoint closes.
* @returns Typed remote calls and birpc lifetime controls.
*/
function createProcessRpc(stream, maxMessageBytes, functions, eventNames, failure) {
	const fail = (error, kind) => {
		if (rpc.$closed) return;
		rpc.$close();
		failure(error, kind);
	};
	let receive;
	const rpc = createBirpc(functions, {
		timeout: -1,
		eventNames,
		on: (listener) => {
			receive = listener;
		},
		off: () => {
			receive = void 0;
			stream.destroy();
		},
		serialize: (message) => `${stringify(message.e === void 0 ? message : {
			...message,
			e: { message: messageOf$1(message.e) }
		})}\n`,
		post: (line) => {
			if (rpc.$closed) return;
			if (stream.writableLength + Buffer$1.byteLength(line) > maxMessageBytes) fail(/* @__PURE__ */ new Error(`control output exceeds ${maxMessageBytes} queued bytes`), "protocol");
			else stream.write(line);
		},
		deserialize: (line) => {
			const message = parse(line);
			if (message.e) message.e = new Error(String(message.e.message));
			return message;
		},
		resolver: (name, fn) => Object.hasOwn(functions, name) ? (...args) => rpc.$closed ? void 0 : fn.apply(functions, args) : void 0
	});
	let parts = [];
	let size = 0;
	const buffer = (part) => {
		if (size === 0 && part.length > 0 && part[0] !== 123) throw new Error("control message is not a JSON object; the Node bootstrap may be from another release");
		size += part.length;
		if (size > maxMessageBytes) throw new Error(`RPC message exceeds ${maxMessageBytes} bytes`);
		parts.push(part);
	};
	stream.on("data", (chunk) => {
		try {
			let start = 0;
			for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
				buffer(chunk.subarray(start, end));
				const line = Buffer$1.concat(parts, size).toString("utf8");
				parts = [];
				size = 0;
				start = end + 1;
				Promise.resolve(receive?.(line)).catch((error) => {
					fail(error, "protocol");
				});
			}
			buffer(chunk.subarray(start));
		} catch (error) {
			fail(error, "protocol");
		}
	});
	stream.on("end", () => {
		if (size === 0) fail(/* @__PURE__ */ new Error("control channel ended before the program settled"), "closed");
		else fail(/* @__PURE__ */ new Error("incomplete RPC message"), "protocol");
	});
	stream.on("error", (error) => {
		fail(error, "io");
	});
	stream.on("close", () => {
		fail(/* @__PURE__ */ new Error("control channel closed"), "closed");
	});
	return rpc;
}
//#endregion
//#region lib/types/environment.js
/** Native executable search, Windows system paths, and sandbox temporary paths retained in the OS environment. */
const STARTUP_ENVIRONMENT_NAMES = new Set([
	"PATH",
	"PATHEXT",
	"SYSTEMROOT",
	"WINDIR",
	"TEMP",
	"TMP"
]);
/** Warnings that the runtime's own use of experimental Node features emits once per process. */
const RUNTIME_WARNINGS = new Set(["vm.USE_MAIN_CONTEXT_DEFAULT_LOADER is an experimental feature and might change at any time", "stripTypeScriptTypes is an experimental feature and might change at any time"]);
function withoutRuntimeWarning(emitWarning) {
	return function(warning, ...rest) {
		const message = typeof warning === "string" ? warning : warning instanceof Error ? warning.message : void 0;
		if (message !== void 0 && RUNTIME_WARNINGS.has(message)) return;
		Reflect.apply(emitWarning, this, [warning, ...rest]);
	};
}
/**
* Run a synchronous host call without printing the runtime's own experimental-feature warnings.
* @param call - Synchronous work, such as type stripping, that may emit such a warning on first use.
* @returns The call's result; `process.emitWarning` is restored before returning or rethrowing.
*/
function quietRuntimeCall(call) {
	const emitWarning = process.emitWarning;
	process.emitWarning = withoutRuntimeWarning(emitWarning);
	try {
		return call();
	} finally {
		process.emitWarning = emitWarning;
	}
}
//#endregion
//#region lib/types/output-json.js
/** JSON string-prefix accounting for the outer-output ledger. @module @deepseek-ai/dsh-ptc-runtime-node/output-json */
const intrinsicReflectApply = Reflect.apply;
const intrinsicArrayIsArray = Array.isArray;
const IntrinsicBuffer = Buffer;
const intrinsicBufferByteLength = Reflect.get(Buffer, "byteLength");
const intrinsicObjectCreate = Object.create;
const intrinsicObjectDefineProperty = Object.defineProperty;
const intrinsicObjectKeys = Object.keys;
const intrinsicString = String;
const intrinsicStringCharCodeAt = Reflect.get(String.prototype, "charCodeAt");
const intrinsicStringCodePointAt = Reflect.get(String.prototype, "codePointAt");
const intrinsicStringSlice = Reflect.get(String.prototype, "slice");
/** Build a data descriptor that cannot inherit model-defined accessor fields. */
function dataDescriptor(value) {
	const descriptor = intrinsicObjectCreate(null);
	descriptor.value = value;
	return descriptor;
}
/** Define an ordinary enumerable data slot without a prototype-bearing descriptor. */
function defineEnumerableDataProperty(target, key, value) {
	const descriptor = dataDescriptor(value);
	descriptor.enumerable = true;
	descriptor.configurable = true;
	descriptor.writable = true;
	intrinsicObjectDefineProperty(target, key, descriptor);
}
/** UTF-8 byte length through the module-captured Node intrinsic. */
function byteLength(text) {
	return intrinsicReflectApply(intrinsicBufferByteLength, IntrinsicBuffer, [text, "utf8"]);
}
/** Append without consulting a model-mutated `Array.prototype`. */
function append(target, value) {
	defineEnumerableDataProperty(target, target.length, value);
}
/** Pop without consulting a model-mutated `Array.prototype`. */
function takeLast(target) {
	if (target.length === 0) return void 0;
	const index = target.length - 1;
	const value = target[index];
	intrinsicObjectDefineProperty(target, "length", dataDescriptor(index));
	return value;
}
/** One code-point-aligned character from a string. */
function characterAt(text, index) {
	return intrinsicReflectApply(intrinsicStringSlice, text, [index, index + (intrinsicReflectApply(intrinsicStringCodePointAt, text, [index]) > 65535 ? 2 : 1)]);
}
/** Serialized bytes contributed by one complete Unicode code point inside JSON quotes. */
function serializedCharacterBytes(character) {
	if (character.length === 2) return 4;
	if (character === "\"" || character === "\\") return 2;
	const code = intrinsicReflectApply(intrinsicStringCharCodeAt, character, [0]);
	if (code >= 55296 && code <= 57343) return 6;
	if (code < 32) return code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
	return byteLength(character);
}
/**
* Measure one JSON string without materializing its complete escaped form.
* @param text - the candidate string.
* @param maxBytes - largest serialized size the caller can admit.
* @returns Exact serialized bytes, or `undefined` as soon as the cap is crossed.
*/
function jsonStringBytesUpTo(text, maxBytes) {
	if (maxBytes < 2) return void 0;
	let bytes = 2;
	for (let index = 0; index < text.length;) {
		const character = characterAt(text, index);
		bytes += serializedCharacterBytes(character);
		if (bytes > maxBytes) return void 0;
		index += character.length;
	}
	return bytes;
}
/**
* Measure one lossless JSON value without allocating its serialized form.
* @param value - already validated lossless JSON.
* @param maxBytes - largest serialized size the caller can admit.
* @returns Exact serialized bytes, or `undefined` as soon as the cap is crossed.
*/
function jsonValueBytesUpTo(value, maxBytes) {
	let bytes = 0;
	const add = (cost) => {
		bytes += cost;
		return bytes <= maxBytes;
	};
	const tasks = [{
		kind: "value",
		value
	}];
	for (let task = takeLast(tasks); task !== void 0; task = takeLast(tasks)) {
		if (task.kind === "value") {
			const current = task.value;
			if (current === null) {
				if (!add(4)) return void 0;
			} else if (typeof current === "string") {
				const stringBytes = jsonStringBytesUpTo(current, maxBytes - bytes);
				if (stringBytes === void 0) return void 0;
				bytes += stringBytes;
			} else if (typeof current === "number") {
				if (!add(byteLength(intrinsicString(current)))) return void 0;
			} else if (typeof current === "boolean") {
				if (!add(current ? 4 : 5)) return void 0;
			} else if (intrinsicArrayIsArray(current)) {
				if (!add(2)) return void 0;
				if (current.length > 0) append(tasks, {
					kind: "array",
					value: current,
					index: 0
				});
			} else {
				if (!add(2)) return void 0;
				const keys = intrinsicObjectKeys(current);
				if (keys.length > 0) append(tasks, {
					kind: "object",
					value: current,
					keys,
					index: 0
				});
			}
			continue;
		}
		if (task.index > 0 && !add(1)) return void 0;
		if (task.kind === "array") {
			const item = task.value[task.index];
			if (item === void 0) return void 0;
			if (task.index + 1 < task.value.length) append(tasks, {
				...task,
				index: task.index + 1
			});
			append(tasks, {
				kind: "value",
				value: item
			});
			continue;
		}
		const key = task.keys[task.index];
		/* v8 ignore next -- an object frame is created and advanced only for an existing Object.keys entry. */
		if (key === void 0) return void 0;
		const keyBytes = jsonStringBytesUpTo(key, maxBytes - bytes);
		if (keyBytes === void 0) return void 0;
		if (!add(keyBytes + 1)) return void 0;
		const item = task.value[key];
		if (item === void 0) return void 0;
		if (task.index + 1 < task.keys.length) append(tasks, {
			...task,
			index: task.index + 1
		});
		append(tasks, {
			kind: "value",
			value: item
		});
	}
	return bytes;
}
/**
* Return the longest code-point-aligned prefix whose JSON string encoding,
* including its surrounding quotes, fits `maxBytes`.
*
* @param text - the candidate string.
* @param maxBytes - serialized JSON-string bytes available.
* @returns the fitting prefix, or an empty string when even useful content cannot fit.
*/
function truncateJsonStringBytes(text, maxBytes) {
	if (maxBytes < 2) return "";
	let bytes = 2;
	let end = 0;
	for (let index = 0; index < text.length;) {
		const character = characterAt(text, index);
		const cost = serializedCharacterBytes(character);
		if (bytes + cost > maxBytes) break;
		bytes += cost;
		end += character.length;
		index += character.length;
	}
	return end === text.length ? text : intrinsicReflectApply(intrinsicStringSlice, text, [0, end]);
}
//#endregion
//#region lib/types/output-ledger.js
/** Measure a text entry or an image descriptor against the remaining JSON-byte budget. */
function entryBytes(entry, available) {
	return entry.type === "text" ? jsonStringBytesUpTo(entry.text, available) : jsonValueBytesUpTo({
		...entry,
		attachment: { ...entry.attachment }
	}, available);
}
/** One run's combined outer-output ledger; binding values never enter it. */
var OutputLedger = class OutputLedger {
	maxBytes;
	bytes = 2;
	entries = 0;
	truncated = false;
	constructor(maxBytes) {
		this.maxBytes = maxBytes;
	}
	/** Admit one ordered text or image entry against the combined output budget. */
	admit(entry, sink) {
		if (this.truncated) return false;
		const separatorBytes = this.entries > 0 ? 1 : 0;
		const remaining = this.maxBytes - this.bytes - separatorBytes;
		const bytes = entryBytes(entry, remaining);
		if (bytes === void 0) {
			this.truncated = true;
			if (entry.type === "text") {
				const prefix = truncateJsonStringBytes(entry.text, remaining);
				if (prefix.length > 0) sink.push({
					type: "text",
					text: prefix
				});
			}
			return false;
		}
		this.bytes += bytes + separatorBytes;
		this.entries += 1;
		sink.push(entry);
		return true;
	}
	/** Finalize a successful absent-or-JSON completion against the combined cap. */
	success(output, value) {
		const valueBytes = value === void 0 ? 0 : jsonValueBytesUpTo(value, this.maxBytes - 2);
		if (valueBytes === void 0) return this.failure(output, {
			kind: "output-limit",
			message: `completion value exceeded ${this.maxBytes} bytes`
		});
		return {
			...this.retain(output, valueBytes),
			...value !== void 0 ? { value } : {}
		};
	}
	/** Prioritize the terminal diagnostic without changing its failure kind. */
	failure(output, error) {
		const message = truncateJsonStringBytes(error.message, this.maxBytes - 2);
		if (message !== error.message) this.truncated = true;
		return {
			...this.retain(output, Buffer.byteLength(JSON.stringify(message))),
			error: {
				...error,
				message
			}
		};
	}
	/** Keep an ordered prefix after reserving bytes for the completion or diagnostic. */
	retain(output, terminalBytes) {
		const retained = [];
		const ledger = new OutputLedger(this.maxBytes - terminalBytes);
		for (const entry of output) if (!ledger.admit(entry, retained)) break;
		this.truncated ||= ledger.truncated;
		return {
			output: retained,
			...this.truncated ? { outputTruncated: true } : {}
		};
	}
};
//#endregion
//#region lib/types/output-stream.js
/**
* Wait for queued bytes without letting an inherited descriptor retain a run forever.
* @param stream - Caller-owned raw process output, when provided.
* @param graceMs - Maximum wait after managed process termination.
* @returns Whether the complete stream ended without a transport error.
*/
function drainOutput(stream, graceMs) {
	if (stream === void 0 || stream.readableEnded) return Promise.resolve(true);
	if (stream.destroyed) return Promise.resolve(false);
	return new Promise((resolve) => {
		const finish = (complete) => {
			clearTimeout(timer);
			stream.off("end", onEnd);
			stream.off("close", onClose);
			stream.off("error", onError);
			resolve(complete);
		};
		const onEnd = () => {
			finish(true);
		};
		const onClose = () => {
			finish(false);
		};
		const onError = () => {
			finish(false);
		};
		const timer = setTimeout(() => {
			finish(false);
		}, graceMs);
		stream.once("end", onEnd);
		stream.once("close", onClose);
		stream.once("error", onError);
	});
}
/**
* Terminate a managed process and drain its pipes, including failures before output listeners attach.
* @param handle - Process and streams owned by the runtime.
* @param graceMs - Maximum pipe-drain wait after managed exit.
* @returns Whether both output streams ended cleanly.
*/
async function terminateProcess(handle, graceMs) {
	try {
		handle.terminate();
		handle.stdout?.resume();
		handle.stderr?.resume();
		await Promise.all([handle.done.catch(() => {}), handle.waitForExit()]);
		return !(await Promise.all([drainOutput(handle.stdout, graceMs), drainOutput(handle.stderr, graceMs)])).includes(false);
	} finally {
		handle.stdout?.destroy();
		handle.stderr?.destroy();
	}
}
//#endregion
//#region lib/types/protocol.js
const record = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/**
* Decode a remote run result without trusting model-written control traffic.
* @param result - Untrusted result returned by the program process.
* @returns Decoded completion or failure; malformed envelopes throw a protocol error.
*/
function readProgramResult(result) {
	if (!record(result) || result.outputTruncated !== void 0 && typeof result.outputTruncated !== "boolean") throw new Error("invalid program result");
	const truncation = result.outputTruncated ? { outputTruncated: true } : {};
	if (result.error !== void 0) {
		const error = result.error;
		if (!record(error) || typeof error.message !== "string" || error.kind !== "exception" && error.kind !== "invalid-output" && error.kind !== "output-limit") throw new Error("invalid terminal error");
		return {
			...truncation,
			error: {
				kind: error.kind,
				message: error.message
			}
		};
	}
	if (result.value === void 0) return truncation;
	const value = decodePtcJsonWire(result.value);
	return value === void 0 ? {
		...truncation,
		error: {
			kind: "invalid-output",
			message: "program completion must be lossless JSON"
		}
	} : {
		...truncation,
		value
	};
}
//#endregion
//#region lib/types/worker.js
/** Managed Node process shared by temporary and owner-retained evaluations. */
const messageOf = (error) => error instanceof Error ? error.message : String(error);
/** One managed process; all mutable program state belongs to this process alone. */
var ProgramWorker = class {
	ctx;
	config;
	policy;
	mode;
	stateLost;
	pendingInitialization;
	unregister;
	confined;
	handle;
	channel;
	active;
	/** Admission remains reserved until the result includes completed process cleanup. */
	running = false;
	cleanupPending = false;
	ready = false;
	stderr = "";
	controlFailure;
	termination;
	starting;
	exitOutcome;
	images = /* @__PURE__ */ new Map();
	controller = new AbortController();
	closed = false;
	/** Whether termination succeeded and this process no longer needs cleanup retries. */
	get cleanupComplete() {
		return this.closed && !this.cleanupPending;
	}
	/**
	* Own one process under a fixed file policy.
	* @param ctx - Provider execution services.
	* @param config - Validated resource limits and launch selection.
	* @param policy - Authority retained for the lifetime of this process.
	* @param processes - Session policy invalidation and cleanup coordination.
	* @param mode - Evaluator syntax and TypeScript erasure.
	* @param stateLost - Report invalidation to the retained owner. Temporary processes have no owner.
	* @param pendingInitialization - Type-erased setup source, or undefined when no initialization is required.
	*/
	constructor(ctx, config, policy, processes, mode, stateLost, pendingInitialization) {
		this.ctx = ctx;
		this.config = config;
		this.policy = policy;
		this.mode = mode;
		this.stateLost = stateLost;
		this.pendingInitialization = pendingInitialization;
		this.unregister = processes.register(policy, () => this.dispose());
	}
	get retainsState() {
		return this.stateLost !== void 0;
	}
	/** Reject reuse until the previous evaluation and required cleanup settle. */
	assertIdle() {
		if (this.running) throw new PtcRuntimeError("persistent PTC does not accept concurrent runs for one state owner", "PTC_RUNTIME_CONFLICT");
		if (this.cleanupPending) throw new PtcRuntimeError("persistent PTC environment cleanup is incomplete; release the owner before running another program", "PTC_RUNTIME_UNAVAILABLE");
	}
	/**
	* Evaluate a program, retaining this process only for an enabled state owner.
	* @param spec - Resolved program inputs and cancellation.
	* @param bindings - Current host binding implementations.
	* @returns Output after any required process cleanup.
	*/
	async run(spec, bindings) {
		this.running = true;
		const sandbox = {
			mode: this.policy.mode,
			denied: false
		};
		try {
			const result = await this.evaluate(spec, bindings);
			if (this.confined !== void 0) {
				sandbox.enforcement = this.confined.enforcement;
				sandbox.denied ||= result.error?.kind !== "sandbox-unavailable" && this.confined.denialSignatures.some((signature) => result.error?.message.toLowerCase().includes(signature.toLowerCase()));
			}
			return {
				...result,
				sandbox
			};
		} finally {
			this.running = false;
		}
	}
	message(message) {
		return this.retainsState ? `${message}; retained variables were cleared` : message;
	}
	async evaluate(spec, bindings) {
		const ledger = new OutputLedger(this.config.maxOutputBytes);
		if (this.exitOutcome !== void 0) {
			const failure = spec.signal?.aborted ? {
				kind: "abort",
				message: this.message("execution canceled")
			} : {
				kind: "worker-exit",
				message: this.message(this.exitMessage(this.exitOutcome))
			};
			try {
				await this.terminate();
			} catch (error) {
				return ledger.failure([], {
					kind: "worker-exit",
					message: `managed process cleanup failed: ${messageOf(error)}`
				});
			}
			return ledger.failure([], failure);
		}
		this.stderr = "";
		const output = [];
		const result = Promise.withResolvers();
		const timer = spec.timeoutMs === null ? void 0 : setTimeout(() => {
			const message = `execution timed out ${evaluation.completion !== void 0 ? "during execution" : "before code started"} (${spec.timeoutMs}ms)`;
			evaluation.finish({
				kind: "timeout",
				message
			}, void 0, evaluation.completion === void 0);
		}, spec.timeoutMs);
		const onAbort = () => {
			evaluation.finish({
				kind: "abort",
				message: this.retainsState ? "execution canceled" : messageOf(spec.signal?.reason)
			}, void 0, evaluation.completion === void 0);
		};
		const evaluation = {
			settled: false,
			controller: new AbortController(),
			completion: void 0,
			data: {
				code: "",
				programFormat: this.mode.format,
				retainsState: this.retainsState,
				...this.pendingInitialization === void 0 ? {} : { initialization: this.pendingInitialization },
				maxOutputBytes: this.config.maxOutputBytes,
				discardCompletion: spec.discardCompletion === true,
				...this.config.disableNodeApi ? { disableNodeApi: true } : {},
				namespaces: [...bindings.values()].map((binding) => ({
					global: binding.global,
					names: Object.keys(binding.functions),
					...binding.errorClass ? { errorClass: binding.errorClass } : {}
				}))
			},
			spec,
			bindings,
			pending: 0,
			pendingBytes: 0,
			invoke: AsyncLocalStorage.bind((binding, args, signal) => invokeBinding(binding, args, signal, (image) => this.registerImage(image))),
			truncateOutput: () => {
				ledger.truncated = true;
				const channel = this.channel;
				if (evaluation.settled || this.closed || !channel || channel.$closed) return;
				channel.discardOutput().catch((error) => {
					if (this.active !== evaluation || evaluation.settled || this.closed || channel.$closed) return;
					this.fail("protocol", `failed to send output-discard notification: ${messageOf(error)}`);
				});
			},
			admit: (entry) => {
				if (ledger.truncated) return;
				if (!ledger.admit(entry, output)) evaluation.truncateOutput();
			},
			finish: (error, value, discard = false) => {
				if (evaluation.settled) return;
				evaluation.settled = true;
				clearTimeout(timer);
				spec.signal?.removeEventListener("abort", onAbort);
				evaluation.controller.abort(error?.message ?? "evaluation settled");
				const initializationIncomplete = this.pendingInitialization !== void 0;
				if (initializationIncomplete && error?.kind === "exception") error = {
					...error,
					message: this.message(error.message)
				};
				const cleanup = async () => {
					const interrupted = error?.kind === "timeout" || error?.kind === "abort";
					let preserved = this.retainsState && !initializationIncomplete && !discard;
					if (preserved && interrupted) preserved = await this.interruptEvaluation(evaluation);
					let drained = true;
					if (!preserved) drained = await this.terminate();
					if (interrupted && this.retainsState && error) error = {
						...error,
						message: `${error.message}; retained variables were ${preserved ? "preserved" : "cleared"}`
					};
					const completed = error ? ledger.failure(output, error) : ledger.success(output, value);
					return drained ? completed : ledger.failure(output, {
						kind: "worker-exit",
						message: "managed process exited but its output did not drain cleanly"
					});
				};
				cleanup().then((completed) => {
					this.active = void 0;
					result.resolve(completed);
				}, (failure) => {
					this.active = void 0;
					result.resolve(ledger.failure(output, {
						kind: "worker-exit",
						message: `managed process cleanup failed: ${messageOf(failure)}`
					}));
				});
			}
		};
		this.active = evaluation;
		spec.signal?.addEventListener("abort", onAbort, { once: true });
		if (spec.signal?.aborted) onAbort();
		else {
			try {
				evaluation.data.code = this.mode.stripTypes(spec.program);
			} catch (error) {
				evaluation.finish({
					kind: "exception",
					message: messageOf(error)
				}, void 0, !this.ready);
				return await result.promise;
			}
			if (this.ready) this.dispatch(evaluation);
			else {
				this.starting = this.start(spec.cwd);
				this.starting.catch((error) => {
					this.fail(error instanceof SandboxUnavailableError || this.confined !== void 0 && isRunnerSpawnFailure(error, this.confined.argv[0], spec.cwd) ? "sandbox-unavailable" : "worker-exit", messageOf(error));
				});
			}
		}
		return await result.promise;
	}
	/** True confirms evaluation settlement with the process still available for reuse. */
	async interruptEvaluation(evaluation) {
		const completion = evaluation.completion;
		if (!this.channel || this.channel.$closed || this.closed || !completion) return false;
		const deadline = Promise.withResolvers();
		const timer = setTimeout(() => {
			deadline.reject(/* @__PURE__ */ new Error(`execution did not settle within ${this.config.stopGraceMs}ms`));
		}, this.config.stopGraceMs);
		const abort = () => {
			deadline.reject(/* @__PURE__ */ new Error("environment disposed during interruption"));
		};
		this.controller.signal.addEventListener("abort", abort, { once: true });
		try {
			await Promise.race([this.channel.revoke().then(() => completion), deadline.promise]);
			this.controller.signal.throwIfAborted();
			return true;
		} catch (_error) {
			return false;
		} finally {
			clearTimeout(timer);
			this.controller.signal.removeEventListener("abort", abort);
		}
	}
	/** Cancel active work and await managed process termination and output drainage. */
	async dispose() {
		this.active?.finish({
			kind: "abort",
			message: "PTC environment disposed"
		}, void 0, true);
		await this.terminate();
	}
	/** Terminate the process; resolve to whether its output pipes drained cleanly. */
	terminate() {
		if (this.termination) return this.termination;
		const notify = !this.closed && this.ready && this.pendingInitialization === void 0 ? this.stateLost : void 0;
		this.closed = true;
		this.images.clear();
		this.cleanupPending = true;
		this.controller.abort();
		this.channel?.$close();
		this.termination = (async () => {
			await this.starting?.catch((_error) => {});
			const handle = this.handle;
			return handle === void 0 || await terminateProcess(handle, this.config.graceMs);
		})().then((drained) => {
			this.unregister?.();
			this.cleanupPending = false;
			if (!drained) this.ctx.logger.warn("Node process exited but its output did not drain cleanly");
			return drained;
		}, (error) => {
			this.termination = void 0;
			throw error;
		});
		notify?.();
		return this.termination;
	}
	fail(kind, message) {
		if (this.active) this.active.finish({
			kind,
			message: this.message(message)
		}, void 0, true);
		else {
			if (!this.closed) this.ctx.logger.warn(message);
			this.dispose().catch((error) => {
				this.ctx.logger.warn(messageOf(error));
			});
		}
	}
	dispatch(evaluation) {
		const completion = this.channel?.run(evaluation.spec.cwd, evaluation.data).then(readProgramResult);
		evaluation.completion = completion;
		completion?.then(({ error, value, outputTruncated }) => {
			if (evaluation.settled) return;
			if (this.pendingInitialization !== void 0 && error === void 0) {
				this.fail("protocol", "environment initialization completed without Host acceptance");
				return;
			}
			if (outputTruncated) evaluation.truncateOutput();
			setImmediate(() => {
				evaluation.finish(error, value);
			});
		}).catch((error) => {
			if (this.active === evaluation && !evaluation.settled && !this.channel?.$closed) this.fail("protocol", messageOf(error));
		});
	}
	withControlFailure(message) {
		return this.controlFailure === void 0 ? message : `${message}; control channel failed: ${this.controlFailure}`;
	}
	exitMessage(outcome) {
		return this.withControlFailure(`Node process exited (${String(outcome.exitCode)}, signal ${String(outcome.signal)})${this.stderr ? `: ${this.stderr}` : ""}`);
	}
	registerImage(image) {
		const id = randomUUID();
		this.images.set(id, image.attachment);
		return {
			kind: "image",
			id,
			attachmentId: image.attachment.attachmentId,
			path: image.path,
			width: image.attachment.width,
			height: image.attachment.height
		};
	}
	async start(cwd) {
		const executable = await this.ctx.subprocess.resolveExecutable(this.config.launch.executable, void 0, this.controller.signal);
		if (this.closed) return;
		const packaged = this.config.launch.kind === "embedded";
		const heapFlag = `--max-old-space-size=${this.config.maxOldGenerationSizeMb}`;
		const argv = [
			executable,
			...packaged ? [] : [heapFlag],
			...bootstrapArgs(this.ctx.fs, this.config.launch, this.config.maxMessageBytes)
		];
		const policy = this.policy;
		this.confined = policy.mode === "danger-full-access" ? void 0 : await this.ctx.sandbox.confine(argv, {
			...policy,
			mode: policy.mode
		}, this.controller.signal);
		if (this.closed) return;
		const env = Object.fromEntries(Object.keys(process.env).filter((key) => !STARTUP_ENVIRONMENT_NAMES.has(key.toUpperCase()) && key.toUpperCase() !== "ELECTRON_RUN_AS_NODE").map((key) => [key, void 0]));
		if (packaged) {
			env.DSH_PTC_RUNTIME_NODE = "1";
			env.NODE_OPTIONS = `${heapFlag} --experimental-vm-modules`;
		}
		const handle = this.ctx.subprocess.spawn({
			argv: this.confined?.argv ?? argv,
			cwd,
			env,
			stdio: {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				control: "pipe"
			},
			graceMs: this.config.graceMs
		});
		this.handle = handle;
		if (!handle.control || !handle.stdout || !handle.stderr) throw new Error("subprocess provider did not supply the requested control and output pipes");
		for (const stream of [handle.stdout, handle.stderr]) {
			stream.setEncoding("utf8");
			stream.on("data", (text) => {
				if (stream === handle.stderr) this.stderr = (this.stderr + text).slice(-this.config.maxOutputBytes);
				this.active?.admit({
					type: "text",
					text
				});
			});
			stream.on("error", (error) => {
				this.fail("worker-exit", error.message);
			});
		}
		const refuse = (message) => {
			this.fail("protocol", message);
			throw new Error(message);
		};
		this.channel = createProcessRpc(handle.control, this.config.maxMessageBytes, {
			ready: (version) => {
				if (version !== 6) {
					this.fail("protocol", "bootstrap protocol mismatch; upgrade launch.bootstrapPath with the host");
					return;
				}
				if (this.ready || !this.active) {
					this.fail("protocol", "duplicate program readiness");
					return;
				}
				this.ready = true;
				this.dispatch(this.active);
			},
			initialized: () => {
				const evaluation = this.active;
				if (!this.ready || !evaluation || this.pendingInitialization === void 0) return refuse("unexpected environment initialization acknowledgement");
				if (evaluation.settled || evaluation.spec.signal?.aborted) throw new Error("PTC evaluation ended before initialization completed");
				this.pendingInitialization = void 0;
				return Promise.resolve();
			},
			log: (text) => {
				if (!this.ready || !this.active || typeof text !== "string") {
					this.fail("protocol", "invalid program log");
					return;
				}
				if (!this.active.settled) this.active.admit({
					type: "text",
					text
				});
			},
			image: (id) => {
				const image = typeof id === "string" ? this.images.get(id) : void 0;
				if (!this.ready || !this.active || image === void 0) {
					this.fail("protocol", "invalid program image");
					return;
				}
				if (!this.active.settled) this.active.admit({
					type: "image",
					attachment: image
				});
			},
			outputLimit: () => {
				if (!this.ready || !this.active) {
					this.fail("protocol", "idle PTC output limit");
					return;
				}
				this.active.truncateOutput();
			},
			invoke: async (global, name, wire) => {
				const evaluation = this.active;
				if (!this.ready || !evaluation) return refuse("binding call arrived without an active PTC evaluation");
				if (evaluation.settled) throw new Error("PTC evaluation ended before the binding completed");
				const functions = evaluation.bindings.get(global)?.functions;
				const fn = functions !== void 0 && Object.hasOwn(functions, name) ? functions[name] : void 0;
				if (!this.mode.retainsState && typeof fn !== "function") return refuse("program requested an undeclared binding");
				const args = decodePtcJsonWire(wire);
				if (args === void 0) return refuse("binding arguments must be lossless JSON");
				const bytes = Buffer.byteLength(JSON.stringify(wire));
				if (evaluation.pending >= this.config.maxPendingCalls || evaluation.pendingBytes + bytes > this.config.maxMessageBytes) return refuse("pending binding calls exceed configured limits");
				evaluation.pending += 1;
				evaluation.pendingBytes += bytes;
				let value;
				try {
					value = await evaluation.invoke(fn, args, evaluation.controller.signal);
				} catch (error) {
					if (evaluation.settled) throw new Error("PTC evaluation ended before the binding completed");
					throw error;
				} finally {
					evaluation.pending -= 1;
					evaluation.pendingBytes -= bytes;
				}
				if (evaluation.settled) throw new Error("PTC evaluation ended before the binding completed");
				return value;
			}
		}, ["revoke", "discardOutput"], (error, kind) => {
			if (kind === "protocol") this.fail("protocol", error.message);
			else {
				if (kind === "io") this.controlFailure = error.message;
				setImmediate(() => {
					if (!this.closed && this.exitOutcome === void 0) handle.terminate();
				});
			}
		});
		handle.done.then(async (outcome) => {
			this.exitOutcome = outcome;
			await Promise.all([drainOutput(handle.stdout, this.config.graceMs), drainOutput(handle.stderr, this.config.graceMs)]);
			setImmediate(() => {
				if (!this.closed) this.fail(this.confined !== void 0 && classifyRunnerFailure(outcome.exitCode, this.stderr, this.confined.runnerFailureRules) !== void 0 ? "sandbox-unavailable" : "worker-exit", this.exitMessage(outcome));
			});
		}, (error) => {
			this.fail(this.confined !== void 0 && isRunnerSpawnFailure(error, this.confined.argv[0], cwd) ? "sandbox-unavailable" : "worker-exit", this.withControlFailure(messageOf(error)));
		});
	}
};
//#endregion
//#region lib/types/execution.js
/** Select program syntax and own temporary or retained Node processes. */
/**
* Select program semantics and create their shared process owner.
* @param ctx - Provider lifecycle and execution services.
* @param config - Validated configuration with loader defaults.
* @param processes - Policy invalidation and process cleanup coordination.
* @param stateLost - Report an invalidated retained environment to its consumer.
* @returns Mode selection and temporary or retained execution through one process implementation.
*/
function createExecution(ctx, config, processes, stateLost) {
	return new NodeExecution(ctx, config, processes, resolveMode(config), stateLost);
}
/** Temporary processes and optional object-owned reuse share one process implementation. */
var NodeExecution = class {
	ctx;
	config;
	processes;
	mode;
	stateLost;
	owners = /* @__PURE__ */ new WeakMap();
	workers = /* @__PURE__ */ new Set();
	/**
	* Own process instances and optional owner lookup for one provider.
	* @param ctx - Provider lifecycle and execution services.
	* @param config - Validated limits and selected executable.
	* @param processes - Provider-owned policy invalidation and cleanup.
	* @param mode - Program syntax and TypeScript erasure.
	* @param stateLost - Report an invalidated retained environment to its consumer.
	*/
	constructor(ctx, config, processes, mode, stateLost) {
		this.ctx = ctx;
		this.config = config;
		this.processes = processes;
		this.mode = mode;
		this.stateLost = stateLost;
	}
	/** Stop every owned process, retaining failed cleanup for a later retry. */
	async dispose() {
		const failed = (await Promise.allSettled([...this.workers].map(async (worker) => {
			await worker.dispose();
			this.workers.delete(worker);
		}))).find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
	}
	/**
	* Resolve the common file policy, directory and deadline defaults.
	* @param request - Program, bindings, owner, directory and elapsed budget.
	* @returns Resolved inputs with the selected file policy.
	*/
	resolve(request) {
		const sandboxPolicy = request.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve();
		const cwd = request.cwd ?? sandboxPolicy.workspaceRoot;
		if (!isAbsolute(cwd)) throw new PtcRuntimeError(`${this.mode.retainsState ? "persistent PTC" : "ptc-runtime-node"}: cwd must be absolute`, "PTC_RUNTIME_INVALID_ARGUMENT");
		return {
			...request,
			sandboxPolicy,
			cwd,
			timeoutMs: request.timeoutMs === null ? null : clampTimeout(request.timeoutMs, this.config.timeoutMs, this.config.maxTimeoutMs, this.mode.retainsState ? "persistent PTC timeoutMs" : "ptc-runtime-node: timeoutMs")
		};
	}
	/**
	* Evaluate in a temporary process or reuse an enabled state owner's process.
	* @param spec - Resolved request; concurrent calls for one owner are rejected.
	* @param initialization - Type-erased source for new environments, or undefined when none is registered.
	* @returns Captured logs, JSON completion, or a structured execution failure.
	*/
	async run(spec, initialization) {
		if (spec.sandboxPolicy === void 0) throw new PtcRuntimeError("ptc-runtime-node: run requires a resolved sandbox policy", "PTC_RUNTIME_INVALID_ARGUMENT");
		if (!isAbsolute(spec.cwd) || spec.timeoutMs !== null && (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0 || spec.timeoutMs > this.config.maxTimeoutMs)) throw new PtcRuntimeError("ptc-runtime-node: run requires resolved cwd and timeout", "PTC_RUNTIME_INVALID_ARGUMENT");
		const bindings = validateBindings(spec, this.mode.format);
		const owner = this.mode.retainsState ? spec.stateOwner : void 0;
		let worker = owner === void 0 ? void 0 : this.owners.get(owner);
		worker?.assertIdle();
		if (worker && !worker.closed) {
			if (worker.policy.sessionId !== spec.sandboxPolicy.sessionId) throw new PtcRuntimeError("persistent PTC: release the retained environment before reusing it from another Session", "PTC_RUNTIME_CONFLICT");
			if (worker.policy.mode !== spec.sandboxPolicy.mode || worker.policy.workspaceRoot !== spec.sandboxPolicy.workspaceRoot) await worker.dispose();
		}
		if (!worker || worker.closed) {
			if (worker) this.workers.delete(worker);
			worker = new ProgramWorker(this.ctx, this.config, {
				...spec.sandboxPolicy,
				...spec.sandboxPolicy.additionalWritableRoots === void 0 ? {} : { additionalWritableRoots: [...spec.sandboxPolicy.additionalWritableRoots] }
			}, this.processes, this.mode, owner === void 0 ? void 0 : () => {
				this.stateLost(owner);
			}, initialization);
			this.workers.add(worker);
			if (owner !== void 0) this.owners.set(owner, worker);
		}
		try {
			return await worker.run(spec, bindings);
		} finally {
			if (worker.cleanupComplete) this.workers.delete(worker);
		}
	}
	/**
	* Release retained state and await its process cleanup.
	* @param owner - Exact object supplied to run.
	* @returns Completion after the owned process and output streams stop.
	*/
	async release(owner) {
		const worker = this.owners.get(owner);
		if (!worker) return;
		await worker.dispose();
		if (this.owners.get(owner) === worker) this.owners.delete(owner);
		this.workers.delete(worker);
	}
};
/** Erase TypeScript syntax without printing Node's warning for the experimental stripping API, which the host itself uses. */
function stripTypeScript(source) {
	return quietRuntimeCall(() => stripTypeScriptTypes(source));
}
const STRIP_PREFIX = "async function __dsh_program__() {\n";
const STRIP_SUFFIX = "\n}";
const RETAINED_STATE_INSTRUCTIONS = "Timeout and cancellation results say whether retained variables were preserved or cleared. Restart, sandbox changes, or process failure clears them. Recreate missing variables and resources; conversation history does not restore state. Earlier mutations and tool effects are not rolled back. Approved sandbox escalations use a fresh environment and discard its variables afterward. Do not redeclare existing let, const, or class names; reuse mutable bindings or choose new names. Await tools and cleanup before the program ends; unfinished tools reject. After completion, timeout, or cancellation, new tool calls are rejected and captured output is discarded; background work may still change state. Await child-process completion before the program ends; raw output belongs to the active evaluation.";
/** Scoped REPL guidance; its output sentence is shared with the other modes. */
function scopedReplMode(outputInstructions, disableNodeApi) {
	const environmentGuidance = disableNodeApi ? "Module loading (import, require, and module), WebAssembly, Web/network APIs (including fetch), and Node APIs (including process and Buffer) are unavailable." : "Use await import(...) for modules; require and module are unavailable. Relative import specifiers resolve from the working directory of this environment's first program, while process.cwd() and relative file paths follow each program's working directory. Direct filesystem access follows the environment's launch-time sandbox policy; process.env starts empty.";
	return {
		format: "scoped-repl",
		retainsState: true,
		executionInstructions: "The program contains TypeScript REPL statements; only erasable syntax is accepted, with no enum or namespaces. Type annotations are advisory. Top-level declarations and await are supported; top-level return is not supported. " + outputInstructions + " The program runs in strict mode: assigning an undeclared name throws, so use globalThis for intentional globals; eval and new Function are unavailable. Variables, functions, and imported modules remain in memory for this Agent across calls. Each call runs one program in its own top-level scope. Its top-level let, const, var, class, and function declarations, and the names it received from earlier programs, are copied into the top-level scope of later programs: later programs receive copies of these variables, not references to them, so an object they hold is still shared. In one program, either use a copied name or declare it again; do not declare a name and also use its copied value. Assigning to a copied name, even one declared with const, changes only this program's copy, which later programs receive. Do not declare var inside blocks; a block-level var changes which value later programs copy. Functions and still-running code from earlier programs keep the values they captured, and assignments they make later are not copied; keep shared mutable state in objects. If a program fails before a declaration of an existing name finishes, later programs keep that name's earlier value. " + environmentGuidance + " Timeout and cancellation results say whether retained variables were preserved or cleared. Restart, sandbox changes, or process failure clears them. Recreate missing variables and resources; conversation history does not restore state. Earlier mutations and tool effects are not rolled back. Approved sandbox escalations use a fresh environment and discard its variables afterward. Await tools and cleanup before the program ends; unfinished tools reject. After completion, timeout, or cancellation, new tool calls are rejected and captured output is discarded; background work may still change state. Await child-process completion before the program ends; raw output belongs to the active evaluation.",
		stripTypes: stripTypeScript
	};
}
function resolveMode(config) {
	const outputInstructions = "Use inspect(...values) to display output. Do not use console. Use the raw form of a template literal only for short text whose backslashes must stay exactly as written, such as a regular expression; write other text, in particular file contents and commands, as ordinary strings. Write file contents as an array of quoted strings, one line each, joined with newlines; never as one template literal.";
	const disableNodeApi = config.disableNodeApi;
	switch (config.executionMode) {
		case "per-call": return {
			format: "function-body",
			retainsState: false,
			executionInstructions: "The program is the body of an async TypeScript function; only erasable syntax is accepted, with no enum or namespaces. Type annotations are advisory. Top-level await and return are supported. Use inspect(...values) to display output. Do not use console. Use the raw form of a template literal only for short text whose backslashes must stay exactly as written, such as a regular expression; write other text, in particular file contents and commands, as ordinary strings. Write file contents as an array of quoted strings, one line each, joined with newlines; never as one template literal. Each call runs in a fresh Node process. Node APIs are available through await import(...). Relative paths use the supplied working directory; process.env starts empty. Direct filesystem access follows this execution's sandbox policy.",
			stripTypes(program) {
				const stripped = stripTypeScript(STRIP_PREFIX + program + STRIP_SUFFIX);
				return stripped.slice(35, stripped.length - 2);
			}
		};
		case "persistent-in-memory":
			if (config.replScoped) return scopedReplMode(outputInstructions, disableNodeApi);
			return {
				format: "repl",
				retainsState: true,
				executionInstructions: "The program contains TypeScript REPL statements; only erasable syntax is accepted, with no enum or namespaces. Type annotations are advisory. Top-level declarations and await are supported; top-level return is not supported. Use inspect(...values) to display output. Do not use console. Use the raw form of a template literal only for short text whose backslashes must stay exactly as written, such as a regular expression; write other text, in particular file contents and commands, as ordinary strings. Write file contents as an array of quoted strings, one line each, joined with newlines; never as one template literal. Variables, functions, and imported modules remain in memory for this Agent across calls. " + (disableNodeApi ? "Module loading (import, require, and module), Web/network APIs (including fetch), and Node APIs (including process and Buffer) are unavailable. " : "Use await import(...) for modules. Direct filesystem access follows the environment's launch-time sandbox policy; process.env starts empty. ") + RETAINED_STATE_INSTRUCTIONS,
				stripTypes: stripTypeScript
			};
		case "vm-script": {
			let lifetime = "Each call runs in a fresh Node process.";
			if (config.scriptPersistence) lifetime = "Variables, functions, and imported modules remain in memory for this Agent across calls.";
			else if (disableNodeApi) lifetime = "Each call runs in a fresh JavaScript environment.";
			let environmentGuidance;
			if (disableNodeApi) environmentGuidance = "Module loading (import, require, and module), eval, new Function, WebAssembly, Web/network APIs (including fetch), and Node APIs (including process and Buffer) are unavailable.";
			else environmentGuidance = "Use await import(...) for modules. Relative paths use the supplied working directory. " + (config.scriptPersistence ? "Direct filesystem access follows the environment's launch-time sandbox policy; process.env starts empty." : "Direct filesystem access follows this execution's sandbox policy; process.env starts empty.");
			const recovery = config.scriptPersistence ? " Timeout and cancellation results say whether retained variables were preserved or cleared. Restart, sandbox changes, or process failure clears them. Recreate missing variables and resources; conversation history does not restore state. Earlier mutations and tool effects are not rolled back. Approved sandbox escalations use a fresh environment and discard its variables afterward. Do not redeclare existing let, const, or class names; reuse mutable bindings or choose new names. Await tools and cleanup before the program ends; unfinished tools reject. After completion, timeout, or cancellation, new tool calls are rejected and captured output is discarded; background work may still change state. Await child-process completion before the program ends; raw output belongs to the active evaluation. If a native top-level let, const, or class initializer throws, its name may remain permanently uninitialized; use a new name or restart the environment." : "";
			return {
				format: "script",
				retainsState: config.scriptPersistence,
				executionInstructions: "The program contains TypeScript script statements; only erasable syntax is accepted, with no enum or namespaces. Type annotations are advisory. Top-level declarations and await are supported; top-level return is not supported. Use inspect(...values) to display output. Do not use console. Use the raw form of a template literal only for short text whose backslashes must stay exactly as written, such as a regular expression; write other text, in particular file contents and commands, as ordinary strings. Write file contents as an array of quoted strings, one line each, joined with newlines; never as one template literal. The final expression is awaited if it is a Promise. " + lifetime + " " + environmentGuidance + " Await asynchronous work: uncaught async errors fail the call. Values from bindings and imports can belong to another realm; use Array.isArray for arrays and the supplied binding error classes for failures, because instanceof Array or Error may be false." + recovery,
				stripTypes: stripTypeScript
			};
		}
		/* v8 ignore next -- Loader validates the closed execution-mode union before selection. */
		default: return assertNever(config.executionMode);
	}
}
//#endregion
//#region lib/types/policy-processes.js
/** Owns asynchronous process cleanup without delaying permission setters. */
var PolicyProcesses = class {
	ctx;
	processes = /* @__PURE__ */ new Set();
	/**
	* Begin cleanup on policy changes, even when no subsequent program runs.
	* @param ctx - Node provider lifecycle and Session services.
	*/
	constructor(ctx) {
		this.ctx = ctx;
		ctx.on("session/event", (session, event) => {
			if (event.type !== "sandbox/mode") return;
			for (const process of this.processes) {
				if (process.sessionId !== session.id || process.mode === event.data.mode) continue;
				process.invalidated = true;
				this.release(process).catch((error) => {
					ctx.logger.warn(error);
				});
			}
		}, { global: true });
		ctx.effect(() => async () => {
			await this.settle([...this.processes]);
		}, "Node PTC policy cleanup");
	}
	/**
	* Track an admitted call or retained process until its owner confirms cleanup.
	* @param policy - Resolved process policy, including an optional Session identity.
	* @param release - Idempotent cancellation and awaited cleanup.
	* @returns Removal after successful process cleanup.
	*/
	register(policy, release) {
		if (policy.sessionId === void 0) return () => {};
		const session = this.ctx.get("sessions")?.get(policy.sessionId);
		const process = {
			sessionId: policy.sessionId,
			mode: session === void 0 ? policy.mode : this.ctx.sandboxPolicy.resolve({ session }).mode,
			release,
			invalidated: false
		};
		this.processes.add(process);
		return () => {
			this.processes.delete(process);
		};
	}
	/**
	* Wait for invalidated processes before admitting another program.
	* @param sessionId - Session carried by the resolved policy.
	* @returns Completion after prior cleanup; a failure rejects and remains retryable.
	*/
	async wait(sessionId) {
		await this.settle([...this.processes].filter((process) => process.sessionId === sessionId && process.invalidated));
	}
	release(process) {
		if (process.cleanup !== void 0) return process.cleanup;
		process.cleanup = process.release().then(() => {
			this.processes.delete(process);
		}, (error) => {
			delete process.cleanup;
			throw error;
		});
		return process.cleanup;
	}
	async settle(processes) {
		const failed = (await Promise.allSettled(processes.map((process) => this.release(process)))).find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
	}
};
//#endregion
//#region lib/types/index.js
/** Node execution under file policy, with optional owner-scoped retained memory. */
var NodePtcRuntime = class extends PtcRuntime {
	static inject = [
		"fs",
		"subprocess",
		"sandbox",
		"sandboxPolicy"
	];
	static Config = NodeConfig;
	language = "typescript";
	isolation = "process";
	execution;
	processes;
	get programFormat() {
		return this.execution.mode.format;
	}
	get retainsState() {
		return this.execution.mode.retainsState;
	}
	get executionInstructions() {
		return this.execution.mode.executionInstructions;
	}
	config;
	live = /* @__PURE__ */ new Set();
	disposed = false;
	admitted = false;
	initializer;
	constructor(ctx, config) {
		super(ctx);
		this.config = {
			...config,
			replScoped: resolveReplScoped(config),
			launch: resolveLaunch(config.launch)
		};
		validateConfig(this.config);
		this.processes = new PolicyProcesses(ctx);
		this.execution = createExecution(ctx, this.config, this.processes, this.reportStateLoss);
		ctx.effect(() => async () => {
			this.disposed = true;
			await this.drain("runtime disposed");
		}, "Node ptc-runtime cleanup");
	}
	async drain(reason) {
		const active = [...this.live];
		for (const run of active) run.controller.abort(reason);
		const failed = (await Promise.allSettled([this.execution.dispose(), ...active.map((run) => run.finished)])).find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
	}
	registerEnvironmentInitializer(program) {
		if (this.disposed) throw new Error("ptc-runtime-node: initialization registration after disposal");
		if (this.config.executionMode !== "persistent-in-memory") throw new Error("ptc-runtime-node: initialization requires persistent-in-memory execution");
		if (this.initializer !== void 0) throw new Error("ptc-runtime-node: environment initializer is already registered");
		if (this.admitted) throw new Error("ptc-runtime-node: register initialization before the first run");
		const registration = {
			program: this.execution.mode.stripTypes(program),
			removing: false
		};
		this.initializer = registration;
		return () => {
			if (this.initializer !== registration) return Promise.resolve();
			registration.removing = true;
			if (registration.cleanup !== void 0) return registration.cleanup;
			const completion = Promise.withResolvers();
			registration.cleanup = completion.promise;
			this.drain("environment initializer removed").then(() => {
				this.initializer = void 0;
				completion.resolve();
			}, (error) => {
				delete registration.cleanup;
				completion.reject(error);
			});
			return completion.promise;
		};
	}
	get sandboxMode() {
		return this.ctx.sandboxPolicy.defaultMode;
	}
	release(owner) {
		return this.execution.release(owner);
	}
	get timeout() {
		return {
			defaultMs: Math.min(this.config.timeoutMs, this.config.maxTimeoutMs),
			maxMs: this.config.maxTimeoutMs
		};
	}
	/**
	* Resolve directory, deadline and file policy for the selected execution mode.
	* @param request - Program, bindings, cwd/deadline, and resolved authority.
	* @returns Complete execution inputs with a capped numeric budget or an explicit null deadline.
	* @throws When an execution choice is invalid or the provider is disposed.
	*/
	resolve(request) {
		if (this.disposed) throw new PtcRuntimeError(`${this.retainsState ? "persistent PTC" : "ptc-runtime-node"}: resolve after disposal`, "PTC_RUNTIME_UNAVAILABLE");
		return this.execution.resolve(request);
	}
	/**
	* Run a resolved program under the configured execution mode.
	* Session mode changes cancel admitted calls before process launch as well as active programs.
	* @param spec - Inputs returned by resolve for the configured mode.
	* @returns Logs, JSON completion or failure; retained processes remain until release or invalidation.
	*/
	async run(spec) {
		if (this.disposed) throw new PtcRuntimeError("ptc-runtime-node: run after disposal", "PTC_RUNTIME_UNAVAILABLE");
		if (this.initializer?.removing) throw new PtcRuntimeError("ptc-runtime-node: environment initialization cleanup is incomplete", "PTC_RUNTIME_UNAVAILABLE");
		this.admitted = true;
		const initialization = this.initializer?.program;
		const controller = new AbortController();
		const completion = Promise.withResolvers();
		const unregister = spec.sandboxPolicy === void 0 ? void 0 : this.processes.register(spec.sandboxPolicy, async () => {
			controller.abort(/* @__PURE__ */ new Error("sandbox mode changed"));
			await completion.promise;
		});
		const live = {
			controller,
			finished: completion.promise
		};
		this.live.add(live);
		try {
			await this.processes.wait(spec.sandboxPolicy?.sessionId);
			if (this.disposed) throw new PtcRuntimeError(`${this.retainsState ? "persistent PTC" : "ptc-runtime-node"}: run after disposal`, "PTC_RUNTIME_UNAVAILABLE");
			const signal = spec.signal === void 0 ? controller.signal : AbortSignal.any([spec.signal, controller.signal]);
			return await this.execution.run({
				...spec,
				signal
			}, initialization);
		} finally {
			unregister?.();
			this.live.delete(live);
			completion.resolve();
		}
	}
};
//#endregion
export { NodePtcRuntime, NodePtcRuntime as default };
