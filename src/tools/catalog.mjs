// The tool catalog: the tools this extension registers, fully bound.
//
// The model's primary entry is `js`. Host and MCP tools stay visible as thin
// wrappers gated by the same js capability projection. The scope control plane
// is both a plain function table and five native host tools: a direct call and
// `api.scope_*` reach the same ticket, and both answer to the same projection.

import {
	jsParameters,
	scopeAbandonParameters,
	scopeBroadcastParameters,
	scopeForkParameters,
	scopeJoinParameters,
	scopeReturnParameters,
} from "./js-protocol.mjs";
import { jsTicket } from "./js-ticket.mjs";
import {
	abandonTicket,
	broadcastTicket,
	forkTicket,
	joinTicket,
	returnTicket,
} from "./tickets.mjs";
import { errorResult } from "./results.mjs";
import { stewardControls } from "../steward/controls.mjs";
import { renderYamlView } from "../format/yaml-view.mjs";

const ESSENTIAL = "essential";

/**
 * Native control results put their payload in `details.result`; the host shows
 * only `content`. Render the payload where the model can read it, and keep
 * `details` intact: hooks read `stopLoop`/`rewind` from it, and the js path
 * still unwraps `details.result`.
 */
function renderControlContent(result) {
	const value = result?.details?.result;
	if (value === undefined) return result;
	const text =
		typeof value === "string"
			? value
			: renderYamlView(value, {
					depth: Number.POSITIVE_INFINITY,
					maxStringLength: Number.POSITIVE_INFINITY,
				});
	return { ...result, content: [{ type: "text", text }] };
}

/** The primary tool's name. */
export const JS_TOOL_NAME = "js";

const JS_DESCRIPTION =
	"Run one async JavaScript program against the live `api` object (`api`, `state`, `inputs` in scope; bare expression returns implicitly, statement body needs `return`; always `await` api calls).\n" +
	"\n" +
	"HARD RULE — TWO FIELDS, TWO JOBS: `inputs` is the payload bay; `code` is SHORT glue ONLY. Write `inputs` FIRST, then reference `inputs.<key>` in `code`:\n" +
	"  BAD:  { code: \"await api.write({ path: 'a.txt', content: 'line1\\\\nline2...' })\" }\n" +
	"  GOOD: { inputs: { body: \"line1\\nline2...\" }, code: \"await api.write({ path: 'a.txt', content: inputs.body })\" }\n" +
	"\n" +
	"WHY MODELS STILL BLOW THIS UP: Every model tells itself \"I will escape this one carefully — it's faster than adding `inputs`.\" Then it fails. Text inlined into `code` must survive TWO escape layers (your JS string literal, then the JSON `code` string) and JS parsing. One unescaped backtick, `${`, quote, newline, or lone backslash detonates a `SyntaxError` before a single api call executes. Nothing runs, the wasted turn stays on the ledger forever, and you pay a second turn to re-emit the whole payload anyway. I used to inline patches and reports into `code` and paid that exact tax repeatedly. Doing it after reading this is not bad luck — it is classic amateur self-sabotage.\n" +
	"\n" +
	"STOP-TRIGGER (CHECK BEFORE SENDING): The instant you type a multiline string, `\\n`, a backtick, `${`, an escaped quote, or any payload for `write` (`content`), `edit` (`old_string`/`new_string`), `scope_return` (`dafny`), `scope_fork` (`occam`, `invariant`), `ask` (`html`), patch, or heredoc inside `code` — STOP. Move it to `inputs.<key>`. `inputs` crosses one JSON layer only: never JS-parsed, never double-escaped. Always pass an object (an array only for a genuine list); never pass a bare string, which is ambiguous between a literal and serialized JSON. Wrap a string payload in an object, e.g. { text: '...' }.\n" +
	"\n" +
	"The set of methods actually bound this turn is printed in the trailing REPL probe; a method absent there does not exist at runtime.";

const FORK_DESCRIPTION =
	"Fork one or more subscopes in a single call. Each path ends in <role>.<name>; a bare name is relative to this scope, and a relative or absolute path may place the child under any existing upscope whose last-turn snapshot it inherits. Each fork requires dense `occam` (minimal occam CSP pseudocode) and dense `invariant` (terse assertions of edge cases and constraints, not prose). Privilege narrows monotonically (manager > reviewer > editor > inspector); an editor needs concrete targets, and a second running reviewer fails closed. Forking costs no caller budget. Nothing waits: receive records with scope_join.";

const JOIN_DESCRIPTION =
	"Receive one finished subscope record that this scope forked, FIFO. Call it as the first tool call of a turn. It waits while a child is still running; other subscopes keep running and a user message ends the wait. The record is history only: do not re-execute it. craftsmanship disables the reviewer-only async short circuit and may block.";

const RETURN_DESCRIPTION =
	'Seal or continue this scope with fresh, dense Dafny-style pseudocode in dafny: assertions, not prose. dafny is required. Oath: "seal" finishes only as a ferocious, audacious master leaving nothing on the table—when nothing remains worth changing; "continue" rewinds with the new report; "break" is a degraded early exit that must confess the shortfall. In ABANDONED mode it publishes immediately regardless of oath.';

const BROADCAST_DESCRIPTION =
	"If you encounter a high-value counter-intuitive intermediate conclusion or high-confidence inference, call scope_broadcast to share it as a steer with all active scopes. Available to all active scopes.";

const ABANDON_DESCRIPTION =
	"Interrupt one running scope at the exact target path. Never /, never this scope, never a wider role. Its next turn binds only scope_return; it does not cascade to scopes it owns. reason is shown to the target and to its caller on join.";

/**
 * The scope control plane as plain async functions.
 *
 * Signature: `(station, toolCallId, args, ctx, signal, frameId) ->
 * Promise<ToolResult>`. The same table backs both routes: the js runtime calls
 * it through `host.dispatchInnerTool`, and the five native host tools call it
 * directly, so one ticket answers both.
 */
export function createCoreTools({ tickets = {} } = {}) {
	return Object.freeze({
		scope_fork: (station, toolCallId, args, ctx, _signal, frameId) =>
			forkTicket(station, toolCallId, args, ctx, tickets, frameId),
		scope_join: (station, toolCallId, args, ctx, signal, frameId) =>
			joinTicket(station, toolCallId, args, ctx, signal, tickets, frameId),
		scope_return: (station, toolCallId, args, ctx, signal, frameId) =>
			returnTicket(station, toolCallId, args, ctx, signal, tickets, frameId),
		scope_abandon: (station, toolCallId, args, ctx) =>
			abandonTicket(station, toolCallId, args, ctx, tickets),
		scope_broadcast: (station, toolCallId, args, ctx) =>
			broadcastTicket(station, toolCallId, args, ctx),
	});
}

/**
 * Build the registered tools.
 *
 * Its `execute` builds the host funnel the ticket expects: control-plane names
 * go to the core table, every other name to the host's confiscated-tool
 * snapshot (`host.tools.execute`), with the live `ctx` passed through
 * untouched so the host's approval and dialog fences keep working.
 */
export function createTools({ stationFor, tickets, stewardControl = null }) {
	const steward14 = typeof stewardControl === "function";
	const core = steward14
		? Object.fromEntries(Object.keys(stewardControls).map(name => [
			name, (station, callId, args, ctx, signal, frameId) =>
				stewardControl(station, name, args, { callId, ctx, signal, frameId }),
		]))
		: createCoreTools({ tickets });
	const jsTool = {
		name: JS_TOOL_NAME,
		label: "JS",
		description: steward14
			? "Run short async JavaScript against the current api and state. Pass long tool arguments through inputs rather than embedding them in code. If a scope is open, break is its only exit."
			: JS_DESCRIPTION,
		parameters: steward14 ? {
			...jsParameters,
			properties: {
				inputs: { ...jsParameters.properties.inputs, description: "Data for tool calls: pass long text and file contents here." },
				code: { ...jsParameters.properties.code, description: "Short JavaScript calling the current api. Await each tool call." },
			},
		} : jsParameters,
		loadMode: ESSENTIAL,
		// `scope_join` parks; a queued user message must be
		// able to take the turn back exactly as the native join allowed.
		interruptible: true,
		handlesToolInterrupt: true,
		execute: (toolCallId, params, signal, _onUpdate, ctx) => {
			const station = stationFor(ctx);
			const host = {
				dispatchInnerTool: (name, innerId, args, innerCtx, innerSignal, frameId) => {
					const handle = core[name];
					if (typeof handle === "function") {
						return handle(
							station,
							innerId,
							args,
							innerCtx ?? ctx,
							innerSignal ?? signal ?? null,
							frameId ?? toolCallId,
						);
					}
					const execute = station?.host?.tools?.execute;
					if (typeof execute === "function") {
						// The host's extension wrapper resolves the approval mode from
						// `context.settings`. An extension context carries none, so a
						// context passed as-is resolves to always-ask: the root would
						// prompt, and a child — which has no interactive UI — would
						// throw instead of running the tool. Attach the session's own
						// settings so `tools.approvalMode` decides, exactly as it does
						// for the host's native tool loop.
						const baseCtx = innerCtx ?? ctx;
						const settings =
							typeof station?.host?.session?.settingsOf === "function"
								? station.host.session.settingsOf(baseCtx)
								: null;
						const callCtx =
							settings && baseCtx
								? Object.assign(Object.create(baseCtx), { settings })
								: baseCtx;
						return execute(
							name,
							innerId,
							args,
							innerSignal ?? signal ?? null,
							undefined,
							callCtx,
						);
					}
					return Promise.resolve(
						errorResult(
							"TOOL_UNAVAILABLE",
							`No tool named "${name}" is bound this turn.`,
						),
					);
				},
				report: station?.host?.report,
			};
			return jsTicket(station, toolCallId, params, ctx, signal, host);
		},
	};
	const controlTool = (name, description, parameters, extra = {}) => ({
		name,
		label: name,
		description,
		parameters,
		loadMode: ESSENTIAL,
		...extra,
		execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
			const station = stationFor(ctx);
			// The js ticket records the first frame on its own path; a native
			// control call must record the same frame or scope_join's
			// "first tool call" rule would depend on host dispatch order.
			station?.recordFirstToolFrame?.(toolCallId);
			const result = await core[name](
				station,
				toolCallId,
				params,
				ctx,
				signal ?? null,
				toolCallId,
			);
			const rendered = steward14 ? result : renderControlContent(result);
			const advice = steward14 && name === "todo" ? station.stewardAdvice?.() : null;
			return advice ? { ...rendered, content: [...rendered.content, { type: "text", text: advice }] } : rendered;
		},
	});
	if (steward14) {
		return Object.freeze([
			jsTool,
			...Object.entries(stewardControls).map(([name, spec]) =>
				controlTool(name, spec.description, spec.parameters)),
		]);
	}
	return Object.freeze([
		jsTool,
		controlTool("scope_fork", FORK_DESCRIPTION, scopeForkParameters),
		controlTool("scope_join", JOIN_DESCRIPTION, scopeJoinParameters, {
			// A parked join must be interruptible exactly like the js entry.
			interruptible: true,
			handlesToolInterrupt: true,
		}),
		controlTool("scope_return", RETURN_DESCRIPTION, scopeReturnParameters),
		controlTool("scope_abandon", ABANDON_DESCRIPTION, scopeAbandonParameters),
		controlTool("scope_broadcast", BROADCAST_DESCRIPTION, scopeBroadcastParameters),
	]);
}

/**
 * Bind a catalog to a host's `registerTool`. The composition root calls this
 * once; a test that owns a fake registry can call it too.
 */
export function wireTools(pi, target, tickets = {}) {
	const stationFor =
		typeof target === "function" ? target : (ctx) => target.stationFor(ctx);
	for (const tool of createTools({ stationFor, tickets })) pi.registerTool(tool);
}
