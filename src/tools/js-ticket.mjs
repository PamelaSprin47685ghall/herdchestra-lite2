/**
 * The js ticket: the async coroutine behind the `js` tool.
 *
 * `js` is the primary entry. The four scope primitives are also registered
 * natively and reach the same handlers; every other capability is an async
 * method on a frozen `api` object that this ticket builds once per execution
 * from the station's capability projection. The projection is the single
 * source of truth: the same one drives the per-turn REPL probe and the cache
 * signature, so the keys the model sees in the probe are exactly the keys
 * this object carries. No aliasing, no remapping: `api.read` is the host's
 * `read`, `api.scope_fork` is the core's `scope_fork`, one to one.
 *
 * Execution is sandboxed by hygiene, not by adversarial threat model: each
 * run gets a fresh `vm` context built on a null-prototype object so the host's
 * process-wide `globalThis` slots never leak into user code, and script-local
 * variables never persist across turns — a fork, a rewind, or a session reload
 * rebuilds the identical `api` from durable station state.
 *
 * Interrupts are owned by `beat.mjs`, not by the host signal. Every inner call
 * gets its own AbortController; the host signal only drives the beat's one
 * decision. A soft interrupt steers when work is in flight; an explicit one
 * interrupts. The script races `beat.closing`, so a bare Promise that never
 * settles cannot hold the tool call hostage.
 *
 * Injected contracts (implemented outside this module, do not implement here):
 *
 * - `station.beginJsCall(ctx)` — synchronous pre-check. Returns the frozen
 *   capability projection `{ mode, tools: string[], state, signature }` for
 *   this beat. `tools` is the sorted list of method names `api` carries;
 *   `state` is the read-only snapshot handed to the script as `state`.
 * - `station.finishJsCall(toolCallId, calls, ctx)` — synchronous reconcile,
 *   invoked exactly once in `finally` with every inner call this execution
 *   attempted (`{ id, name, args, resultText?, isError? }`). Settles the
 *   beat's accounting (beatShares + chargeBranch + panhandle + persist) in
 *   one atomic beat. Must never throw; guarded here as a courtesy.
 * - `host.dispatchInnerTool(name, callId, args, ctx, signal, frameId)` — the
 *   host-side funnel. `callId` is synthetic (`<frameId>#<index>`) so one script
 *   can call the same control twice; `frameId` is the assistant tool call the
 *   journal knows. Returns a Promise of the standard tool-result shape
 *   `{ content: [{ type: "text", text }], isError?, details? }`. `scope_*`
 *   names route to the core's control implementations, everything else to
 *   the confiscated host tool of the same name. The live `ctx` is passed
 *   through untouched so the host's UI fences (approval dialogs, web/TUI
 *   racing) keep working.
 */

import { endsScopeTurn, isStewardControl } from "../steward/controls.mjs";
import vm from "node:vm";
import { renderYamlView } from "../format/yaml-view.mjs";
import { coerceComplex } from "../core/primitives.mjs";
import { errorResult, textResult } from "./results.mjs";
import { JS_INTERRUPTED, JS_STEERED, createBeat } from "./beat.mjs";

/**
 * The fixed echo line at the top of every js result. The code itself is
 * already in the tool call's arguments; echoing it again would burn the
 * tokens twice, so the echo is a constant — the same bytes every time, which
 * also keeps the prefix-cache picture identical across beats.
 */
export const REPL_ECHO =
	"> await AsyncFunction('api', 'state', 'inputs', code)(api, state, inputs)";

// Observe every Promise chain and combinator inside the sandbox so an orphaned
// rejection (e.g. `.then()` or `async` helper when a sibling throws
// synchronously) never leaks an unhandledRejection into the host process, while
// awaiting callers still receive the original rejection untouched.
const observeSandboxBatches = new vm.Script(`(() => {
	const NativePromise = Promise;
	const origThen = NativePromise.prototype.then;
	const origReject = NativePromise.reject;
	const ignore = () => {};
	NativePromise.prototype.then = function (onFulfilled, onRejected) {
		const derived = origThen.call(this, onFulfilled, onRejected);
		origThen.call(derived, undefined, ignore);
		return derived;
	};
	NativePromise.reject = function (reason) {
		const rejected = origReject.call(this, reason);
		if (this === NativePromise) origThen.call(rejected, undefined, ignore);
		return rejected;
	};
	for (const name of ["all", "allSettled", "any", "race"]) {
		const combine = NativePromise[name];
		NativePromise[name] = {
			[name](values) {
				const batch = Reflect.apply(combine, this, [values]);
				if (this === NativePromise) origThen.call(batch, undefined, ignore);
				return batch;
			},
		}[name];
	}
	return NativePromise;
})()`);

function containsObjectReference(root, target, seen = new Set()) {
	if (root === target) return true;
	if (!root || typeof root !== "object") return false;
	if (seen.has(root)) return false;
	seen.add(root);
	if (Array.isArray(root)) {
		return root.some((item) => containsObjectReference(item, target, seen));
	}
	for (const key of Object.keys(root)) {
		if (containsObjectReference(root[key], target, seen)) return true;
	}
	return false;
}

function textContainsAllLines(haystack, needle) {
	if (typeof haystack !== "string" || typeof needle !== "string") return false;
	if (haystack.includes(needle)) return true;
	try {
		if (haystack.includes(JSON.stringify(needle))) return true;
	} catch {
		// Non-serializable text falls back to line matching.
	}
	const lines = needle
		.trim()
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "");
	if (lines.length === 0) return true;
	let cursor = 0;
	for (const line of lines) {
		const idx = haystack.indexOf(line, cursor);
		if (idx < 0) return false;
		cursor = idx + line.length;
	}
	return true;
}

function isJoinResultPreserved(body, joinResult, { value, outputs, succeeded }) {
	if (!succeeded) return false;
	if (value !== undefined && containsObjectReference(value, joinResult)) return true;
	if (value === undefined && containsObjectReference(outputs, joinResult)) return true;
	if (typeof body !== "string" || body === "") return false;
	if (typeof joinResult.scope === "string" && joinResult.scope !== "" && !body.includes(joinResult.scope)) {
		return false;
	}
	if (typeof joinResult.record === "string" && joinResult.record.trim() !== "") {
		if (!textContainsAllLines(body, joinResult.record)) return false;
	}
	if (joinResult.failed === true && typeof joinResult.reason === "string" && joinResult.reason.trim() !== "") {
		if (!textContainsAllLines(body, joinResult.reason)) return false;
	}
	if (
		joinResult.abandoned === true &&
		typeof joinResult.abandonReason === "string" &&
		joinResult.abandonReason.trim() !== ""
	) {
		if (!textContainsAllLines(body, joinResult.abandonReason)) return false;
	}
	return true;
}

function attachPreservedReads(text, calls, { body, succeeded }) {
	const missing = [];
	const seen = new Set();
	for (const call of calls) {
		if (!call || call.name !== "read" || call.isError !== false) continue;
		const content = typeof call.resultText === "string" ? call.resultText : "";
		if (content.trim() === "") continue;
		const path = typeof call.args?.path === "string" && call.args.path.trim() !== ""
			? call.args.path.trim()
			: "read";
		const key = `${path}\0${content}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (!succeeded || typeof body !== "string" || !body.includes(content)) {
			missing.push({ path, content });
		}
	}
	if (missing.length === 0) return text;
	const blocks = missing.map(
		({ path, content }) =>
			`[AUTO-PRESERVED read RESULT (${path}) — script returned another value or failed after reading]\n${content}`,
	);
	return `${text}\n\n${blocks.join("\n\n")}`;
}

function attachPreservedJoins(text, joinCalls, checkOptions) {
	const missing = [];
	const seen = new Set();
	for (const call of joinCalls) {
		const record = call?.entry?.joinResult;
		if (!record || seen.has(record)) continue;
		seen.add(record);
		if (!isJoinResultPreserved(checkOptions.body, record, checkOptions)) {
			missing.push(record);
		}
	}
	if (missing.length === 0) return text;
	const blocks = missing.map(
		(record) =>
			`[AUTO-PRESERVED scope_join RESULT — script omitted or failed after receiving ${record.scope ?? "subscope"}]\n` +
			renderYamlView(record, {
				depth: Number.POSITIVE_INFINITY,
				maxStringLength: Number.POSITIVE_INFINITY,
			}),
	);
	return `${text}\n\n${blocks.join("\n\n")}`;
}

/**
 * Compile user code into an async function with `(api, state, inputs)` in
 * scope. Two shapes are accepted so the model never has to think about the
 * distinction:
 *
 * 1. A single expression (`"1 + inputs.one"`, `"await api.read('x')"`): the
 *    expression's value becomes the result without needing `return`.
 * 2. A statement body (`"const x = await api.read('x'); return x;"`): run
 *    as the body of the async function.
 *
 * The expression form is tried first. A bare trailing semicolon is the one
 * ambiguity (`"1 + 1;"` is a valid statement but not a valid expression), so
 * after the plain expression parse fails the compile retries once with a
 * single trailing semicolon stripped before falling back to the statement
 * body. Whatever parses first wins; if nothing parses, the statement-body
 * error is thrown — its line numbers are the closest to what the model wrote.
 *
 * The newline placement keeps user code starting at its own line in every
 * form, so syntax-error line numbers never shift by more than the fixed
 * one-line header.
 */
export function compileAsync(sandbox, code) {
	const source = String(code ?? "");
	const attempts = [
		`(async function(api, state, inputs) { return (\n${source}\n); })`,
		`(async function(api, state, inputs) { return (\n${source.replace(/;\s*$/, "")}\n); })`,
		`(async function(api, state, inputs) {\n${source}\n})`,
	];
	let bodyError = null;
	for (const attempt of attempts) {
		try {
			return vm.runInContext(attempt, sandbox);
		} catch (error) {
			bodyError = error;
		}
	}
	throw bodyError;
}

/**
 * Render one value the way a REPL would print it. Strings pass through raw —
 * a file read or a patch stays readable source instead of an escaped blob —
 * everything else becomes block YAML through `renderYamlView`.
 */
function formatOne(value) {
	if (typeof value === "string") return value;
	return renderYamlView(value, {
		depth: Number.POSITIVE_INFINITY,
		maxStringLength: Number.POSITIVE_INFINITY,
	});
}

/**
 * The second line of the js result.
 *
 * A script that ends without returning anything (`undefined`) but did call
 * `api.*` almost certainly forgot its `return`: rather than burning the whole
 * turn on `undefined`, hand back the outputs of everything it called, in
 * call order. A script that returned something real — even an empty string —
 * gets exactly that.
 */
export function formatReplValue(value, outputs) {
	if (value === undefined) {
		if (Array.isArray(outputs) && outputs.length > 0) {
			return outputs.map(formatOne).join("\n\n");
		}
		return "undefined";
	}
	return formatOne(value);
}

/**
 * Unwrap one inner tool result into the value the script receives.
 *
 * Control tools (`scope_fork`, `scope_join`, `scope_abandon`, …) hand their
 * info-rich object back through `details.result`; everything else unwraps to
 * the concatenated text of the result content. An `isError` result throws —
 * inside the script that is a plain exception the model can catch or let
 * surface as the turn's error line.
 */
function unwrapResult(res) {
	const text = (res?.content ?? []).map((part) => part?.text ?? "").join("\n");
	if (res?.isError) {
		const error = new Error(text || "Tool call failed");
		error.code = res?.details?.code;
		throw error;
	}
	if (res?.details && Object.hasOwn(res.details, "result")) return res.details.result;
	return text;
}

/**
 * Execute one `js` tool call.
 *
 * Sandwich shape per the Ticket Station Method: the synchronous pre-check
 * (`station.beginJsCall`) and the synchronous reconcile
 * (`station.finishJsCall` in `finally`) bracket the only async region — the
 * vm execution and the beat's interrupt race. The station never awaits; this
 * ticket never holds station state of its own.
 *
 * Poka-yoke inventory:
 *
 * - `halted`: once `scope_return` lands a stopLoop result the turn is over.
 *   Every later `api.*` call throws, even inside a `try/catch` the model
 *   wrote around the return — catching the refusal cannot resurrect the turn.
 * - `scope_return` in-flight exclusion: it may follow calls that already
 *   settled in the same execution, but it throws while any other api call is
 *   still in flight. A failed validation does not poison retries.
 * - station turn latch: when any concurrent beat lands a stopLoop return,
 *   the station blocks every later api call for the rest of the turn.
 * - `beat.closed`: after an interrupt, every later `api.*` throws
 *   `BEAT_CLOSED` without dispatch, charge, or an inner-call entry.
 * - `beat.parksAllowed`: after a steer, a new park throws
 *   `BEAT_NO_MORE_WAITS`; the script cannot re-block the turn it just gave up.
 * - Errors after a successful halt are expected fallout (the halted guard
 *   throwing inside user code) and do not mark the result as failed.
 */
export async function jsTicket(
	station,
	toolCallId,
	params,
	ctx,
	signal = null,
	host = {},
) {
	let projection;
	try {
		projection = station.beginJsCall(ctx, toolCallId);
	} catch (error) {
		host?.report?.record?.("tickets", error, { kind: "js", phase: "begin", toolCallId });
		return errorResult("JS_BEGIN_INTERNAL_ERROR", String(error?.message ?? error));
	}

	const toolNames = Array.isArray(projection?.tools) ? projection.tools : [];
	let currentState = projection?.state ?? {};

	const refreshState = () => {
		if (typeof station.liveState !== "function") return;
		try {
			currentState = station.liveState(ctx) ?? currentState;
		} catch {
			// A live-state failure must never break the script's own control flow.
		}
	};

	// The projection snapshot is the initial state, but scope calls mutate the
	// station synchronously inside one script. The Proxy reads the latest
	// side-effect-free snapshot on every access while keeping the state object
	// read-only to user code.
	const state = new Proxy(Object.create(null), {
		get(_target, property) {
			return Reflect.get(currentState, property);
		},
		has(_target, property) {
			return Reflect.has(currentState, property);
		},
		ownKeys() {
			return Reflect.ownKeys(currentState);
		},
		getOwnPropertyDescriptor(_target, property) {
			const descriptor = Reflect.getOwnPropertyDescriptor(currentState, property);
			if (!descriptor) return undefined;
			return { ...descriptor, configurable: true };
		},
		getPrototypeOf() {
			return null;
		},
		set() {
			return false;
		},
		defineProperty() {
			return false;
		},
		deleteProperty() {
			return false;
		},
	});
	const dispatch = host?.dispatchInnerTool;
	const beat = createBeat({ signal });

	const calls = [];
	const joinCalls = [];
	const outputs = [];
	let halted = false;
	let terminalDetails = null;
	let controlDetails = null;
	let scriptSettled = false;

	const sandbox = vm.createContext(Object.create(null));
	const SandboxPromise = observeSandboxBatches.runInContext(sandbox);

	const api = Object.create(null);
	for (const name of toolNames) {
		if (typeof name !== "string" || name === "") continue;
		const invoke = async (args = {}) => {
			// The beat owns the interrupt verdict, so it answers before the
			// termination checks: an aborted turn's stable error is BEAT_CLOSED,
			// and the refusal is counted even if scope_return landed first.
			beat.rejectIfClosed(name);
			if (halted || station.isTurnTerminated?.()) {
				throw new Error(
					`Turn already terminated by scope_return: api.${name} is no longer available.`,
				);
			}
			if (endsScopeTurn(name) && beat.hasInFlightOps?.()) {
				throw new Error(
					"MIXED_RETURN_TOOL_CALLS: cannot call scope_return while other api calls in this script are still in flight; await them first.",
				);
			}
			if (typeof dispatch !== "function") {
				throw new Error("js runtime is not wired: host.dispatchInnerTool is missing.");
			}
			// The beat refuses a late call before it can reach the host or the
			// accounting: no dispatch, no charge, no inner-call row.
			const op = beat.beginOp(name);
			const innerId = `${toolCallId}#${calls.length}`;
			const entry = { id: innerId, name, args };
			calls.push(entry);
			let raw;
			try {
				// Every op carries its own controller. The host's signal stops at
				// the beat: forwarding it here would let one soft steer kill bash.
				const rawPromise = dispatch(
					name,
					innerId,
					args,
					ctx,
					op.controller.signal,
					toolCallId,
				);
				if (name === "scope_join") {
					const observed = Promise.resolve(rawPromise).then(
						(res) => {
							if (res?.details?.result) {
								entry.joinResult = res.details.result;
								if (entry.isError === undefined) {
									entry.isError = false;
									entry.resultText = renderYamlView(res.details.result, {
										depth: Number.POSITIVE_INFINITY,
										maxStringLength: Number.POSITIVE_INFINITY,
									});
								}
							}
						},
						() => {},
					);
					joinCalls.push({ entry, promise: observed });
				}
				raw = await beat.attach(op, rawPromise, entry);
			} catch (error) {
				entry.isError = true;
				entry.resultText = String(error?.message ?? error);
				beat.endOp(op);
				refreshState();
				throw error;
			}
			beat.endOp(op);
			refreshState();
			// Control tools answer with the info-rich object the model reads, and
			// that same object is the machine channel: `scope_return` reports the
			// rewind, the seal, or the promotion there, and the host reads
			// `details.stopLoop` to decide whether the loop ends. Surface those
			// fields on the js result as well, so a caller sees the decision
			// without reopening the inner result.
			if ((name.startsWith("scope_") || isStewardControl(name)) && raw?.details && typeof raw.details === "object") {
				controlDetails = { ...(controlDetails ?? {}), ...raw.details };
			}
			if (raw?.details?.stopLoop === true) {
				halted = true;
				terminalDetails = raw.details;
				if (raw.details.stewardPark === true) station.noteStewardPark?.(toolCallId);
			}
			let value;
			try {
				value = unwrapResult(raw);
			} catch (error) {
				entry.isError = true;
				entry.resultText = String(error?.message ?? error);
				throw error;
			}
			entry.isError = false;
			entry.resultText =
				typeof value === "string"
					? value
					: renderYamlView(value, {
							depth: Number.POSITIVE_INFINITY,
							maxStringLength: Number.POSITIVE_INFINITY,
						});
			const outputValue =
				name === "read" &&
				typeof value === "string" &&
				typeof args?.path === "string" &&
				args.path.trim() !== ""
					? `[read ${args.path.trim()}]\n${value}`
					: value;
			outputs.push(outputValue);
			return value;
		};
		const fn = (args) => {
			const result = invoke(args);
			// A direct call may be dropped before it ever reaches a combinator.
			void result.catch(() => {});
			if (typeof SandboxPromise !== "function") return result;
			return new SandboxPromise((resolve, reject) => {
				result.then(
					(value) => {
						if (!scriptSettled) resolve(value);
					},
					(error) => {
						if (!scriptSettled) reject(error);
					},
				);
			});
		};
		Object.defineProperty(fn, "name", { value: name });
		api[name] = fn;
	}
	Object.freeze(api);

	const script = (async () => {
		try {
			const compiled = compileAsync(sandbox, params?.code);
			const inputs = coerceComplex(params?.inputs ?? {});
			const value = await compiled(api, state, inputs);
			return { ok: true, value };
		} catch (error) {
			return { ok: false, error };
		}
	})();

	let outcome = null;
	let interrupted = false;
	let steered = false;
	try {
		if (beat.decision === "interrupt") {
			if (beat.details.reason === "soft") await beat.closing;
			interrupted = true;
		} else {
			const raced = await Promise.race([
				script,
				beat.closing.then(() => ({ interrupted: true })),
				// A steer releases the call only after every surviving work op
				// settled and the script had one macrotask to finish. A script
				// that wins the race keeps its value; one still parked on a bare
				// Promise is released as JS_STEERED instead of hanging.
				beat.steerClosing.then(() => ({ steered: true })),
			]);
			if (raced?.interrupted) interrupted = true;
			else if (raced?.steered) steered = true;
			else outcome = raced;
		}
		if (!interrupted && !steered && beat.decision === "interrupt") {
			if (beat.details.reason === "soft") {
				// Let the macrotask tick flush so the host's steer is queued before
				// the next model request fires. A script that settled cleanly (e.g.
				// short-circuited `scope_join`) keeps its clean result; an error
				// (e.g. `BEAT_CLOSED`) surfaces as interrupted.
				await beat.closing;
				if (outcome?.ok !== true) interrupted = true;
			} else {
				// A script that finished in the same microtask as an explicit abort
				// still honors the abort: the host asked for the turn back.
				interrupted = true;
			}
		}
		scriptSettled = true;
		beat.abortParks?.();
		if (joinCalls.length > 0) {
			await Promise.race([
				Promise.allSettled(joinCalls.map((item) => item.promise)),
				new Promise((resolve) => setTimeout(resolve, 0)),
			]);
		}
		if (interrupted || steered) {
			beat.sealOps();
		} else if (beat.decision === "steer") {
			// The script finished first; wait for surviving work and the steer
			// macrotask tick so the user's steer is queued before the next turn.
			await beat.waitForWork();
			await beat.steerClosing;
		}
	} finally {
		scriptSettled = true;
		beat.abortParks?.();
		beat.dispose();
		// Reconcile exactly once, whatever happened above. The station owns the
		// accounting; an accounting failure is a bug in the station, not in the
		// model's script, so it is reported sideways instead of masking the
		// script's own outcome.
		try {
			station.finishJsCall(toolCallId, calls, ctx);
		} catch (settleError) {
			host?.report?.record?.("tickets", settleError, {
				kind: "js",
				phase: "settle",
				toolCallId,
			});
		}
	}

	const details = {
		...(controlDetails ?? {}),
		...(terminalDetails ?? {}),
		innerCalls: calls.map(({ id, name, args, resultText, isError }) => ({
			id,
			name,
			args,
			...(resultText !== undefined ? { resultText } : {}),
			...(isError !== undefined ? { isError } : {}),
		})),
		beat: beat.details,
	};

	// Once `scope_return` already landed `stopLoop: true`, a concurrent soft
	// steer (e.g. a sibling `scope_broadcast`) must not overwrite the accepted
	// return with `isError: true`, which would block `stopAfterScopeReturn`
	// while leaving `terminatedTurn` latched and durable state already mutated.
	// An explicit abort still wins.
	const softSteerAfterHalt = halted && beat.details.reason === "soft";

	if (interrupted && !softSteerAfterHalt) {
		const reason = beat.details.reason ?? "explicit";
		const base = attachPreservedJoins(
			`${REPL_ECHO}\nbeat interrupted (${reason}) before the script finished.`,
			joinCalls,
			{ body: "", value: undefined, outputs, succeeded: false },
		);
		const text = attachPreservedReads(base, calls, { body: "", succeeded: false });
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: JS_INTERRUPTED },
		};
	}

	if (steered && !softSteerAfterHalt) {
		const reason = beat.details.reason ?? "soft";
		const base = attachPreservedJoins(
			`${REPL_ECHO}\nbeat steered (${reason}); its work settled, but the script did not finish.`,
			joinCalls,
			{ body: "", value: undefined, outputs, succeeded: false },
		);
		const text = attachPreservedReads(base, calls, { body: "", succeeded: false });
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: JS_STEERED },
		};
	}

	const failed = outcome?.ok === false && !halted;
	if (failed && beat.decision === "steer") {
		const error = outcome.error;
		const body = `Uncaught ${error?.name ?? "Error"}: ${error?.message ?? String(error)}`;
		const base = attachPreservedJoins(`${REPL_ECHO}\n${body}`, joinCalls, {
			body,
			value: undefined,
			outputs,
			succeeded: false,
		});
		const text = attachPreservedReads(base, calls, { body, succeeded: false });
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: JS_STEERED },
		};
	}

	const value = outcome?.ok === true ? outcome.value : undefined;
	const body = failed
		? `Uncaught ${outcome.error?.name ?? "Error"}: ${outcome.error?.message ?? String(outcome.error)}`
		: formatReplValue(value, outputs);
	const withJoins = attachPreservedJoins(`${REPL_ECHO}\n${body}`, joinCalls, {
		body,
		value,
		outputs,
		succeeded: !failed,
	});
	const text = attachPreservedReads(withJoins, calls, {
		body,
		succeeded: !failed,
	});
	if (failed) {
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: "JS_UNCAUGHT" },
		};
	}
	const advice = station.stewardAdvice?.();
	return textResult(advice ? `${text}

[panhandle] ${advice}` : text, details);
}
