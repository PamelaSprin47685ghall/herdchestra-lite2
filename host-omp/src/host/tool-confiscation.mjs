// Tool wrapper & fallback surface: native and MCP tools stay visible in
// `agent.state.tools` alongside `js`, but their visible descriptions declare
// them as thin wrappers of `api.<name>` in the `js` runtime whose availability
// strictly mirrors the current turn's `js` REPL probe.
//
// Under the hood, `js` is the real wrapper:
//   - `listSpecs` feeds the static `.d.ts` compiler using each tool's saved
//     original description so the system prompt keeps full documentation.
//     Control-plane names (`scope_*`) are skipped there: `CONTROL_PLANE_BLOCK`
//     already declares them, and their native descriptions stay untouched.
//   - `gateway.execute` routes an `api.<name>()` call from inside the `js` vm
//     straight to the underlying tool (with write serialization).
//   - Direct calls to a native/MCP tool pass through one gate on every agent,
//     read-only included, that checks the current turn's `js` capability
//     projection (`station.peekProjection`, never staged): if `api.<name>` is
//     unavailable this turn, the call fails closed without running the tool;
//     if available, it executes as a fallback. The projection is the only
//     admission source, so an absent `api.bash` means a direct `bash` call
//     fails. Beat accounting stays with `jsTicket`: a direct call never begins
//     or settles a beat.
//
// Identity is the agent, not the session: a session can be rebound, an agent
// owns one tool list for its whole life.

import { sessionOf, jsonSchemaOf, cwdOf } from "./adapter.mjs";
import { abortedError, isWriteTool, serializeWrite } from "./write-serialization.mjs";
import { record } from "./diagnostics.mjs";
import { executeWrappedGoalTool } from "./tickets/goal.mjs";
import { stewardToolPolicy, withStewardWarning } from "./steward-tools.mjs";

const JS_TOOL_NAME = "js";

/** agent -> Map<toolName, { tool, original: { description, execute } }>. */
const CONFISCATED = new WeakMap();

/** Original `{ description, execute }` captured once per tool object before any mutation. */
const ORIGINALS = new WeakMap();

/** Tool objects whose `execute` has been wrapped with the write-serialization lock. */
const WRAPPED_WRITE_TOOLS = new WeakSet();

/** Tool objects whose `execute` has been wrapped with the direct-call availability gate. */
const WRAPPED_DIRECT_TOOLS = new WeakSet();

/** Tool objects whose `execute` has been wrapped with the control-plane availability gate. */
const WRAPPED_CONTROL_TOOLS = new WeakSet();

/** Wrapper functions created here, so a copied tool object is still recognized. */
const WRAPPED_EXECUTES = new WeakSet();

/**
 * Built-in protocol schemes a manager may read or write without a fork.
 *
 * This set mirrors `src/scope/turns.mjs` `INTERNAL_URI_SCHEMES`: resolving a
 * `skill://` or `history://` document is instruction reading, not project
 * work, so the root runs it free. `http(s)://` and `file:` stay out: they
 * fetch a live page or name a real file.
 */
const INTERNAL_URI_SCHEMES = new Set([
	"agent",
	"cfg",
	"help",
	"history",
	"issue",
	"local",
	"mcp",
	"omp",
	"pr",
	"proc",
	"skill",
	"ssh",
	"xd",
]);

/** The scheme of a built-in protocol URI, or null for any other path. */
export function internalScheme(path) {
	if (typeof path !== "string") return null;
	const end = path.indexOf("://");
	if (end <= 0) return null;
	const scheme = path.slice(0, end).toLowerCase();
	return INTERNAL_URI_SCHEMES.has(scheme) ? scheme : null;
}

/**
 * Admit one tool call against the projection.
 *
 * A manager holds no ordinary host tools, but it still reads and writes the
 * built-in protocol layer. For those two names the path decides: an internal
 * URI is free, a real path is denied. Every other name follows the projection
 * exactly, so an absent `api.bash` still fails a direct `bash` call.
 */
function admissionAllowed(name, args, projection) {
	const tools = Array.isArray(projection?.tools) ? projection.tools : null;
	if (projection?.state?.role === "manager" && (name === "read" || name === "write")) {
		// Same source as the api probe: the name must be bound this turn and the
		// path must be an internal URI. A projection without read keeps the
		// direct call denied, so `api.read` and a direct read never disagree.
		return tools !== null && tools.includes(name) && internalScheme(args?.path) !== null;
	}
	return tools !== null && tools.includes(name);
}

async function nativeGoalCall(station, name, args, execute) {
	if (name !== "goal" || args?.op !== "create" || typeof station?.beginNativeModelGoal !== "function") {
		return await execute();
	}
	const marker = station.beginNativeModelGoal();
	let accepted = false;
	try {
		const result = await execute();
		accepted = !result?.isError;
		return result;
	} finally {
		station.endNativeModelGoalAttempt(marker, accepted);
	}
}

function stewardPhase(station, projection) {
	// Only the new loop opts in. A legacy session can finish without adopting
	// new authority midway through its existing scope hierarchy.
	return station?.stewardMode?.() ?? projection?.state?.stewardMode ?? null;
}

function isAdmitted(name, args, projection, policy) {
	if (policy?.denied) return false;
	if (policy?.denied === false) return true;
	return admissionAllowed(name, args, projection);
}

/** A precise denial for a manager read/write that named a real path. */
function managerDenialText(name, args, projection) {
	if (projection?.state?.role !== "manager") return null;
	if (name !== "read" && name !== "write") return null;
	const path = typeof args?.path === "string" ? args.path : "";
	// An internal URI that failed admission means the name is not bound this
	// turn; the generic "not bound" text is the accurate one there.
	if (internalScheme(path) !== null) return null;
	return (
		`Tool "${name}" from a manager is limited to built-in protocol URIs ` +
		`(skill://, history://, local://, ...); "${path}" is a real path.`
	);
}

/** Visible description shown on a native/MCP tool in any agent with a `js` tool. */
export function wrapperDescription(name) {
	return (
		`Wrapper of \`api.${name}\` in the \`js\` runtime (fallback for a single direct call; prefer \`js\` for multi-step or batched work). ` +
		`Availability strictly follows the current turn's \`js\` REPL probe: if \`api.${name}\` is unavailable this turn, this tool is unavailable too and calling it will fail.`
	);
}

function errorToolResult(code, text, extra = {}) {
	return {
		isError: true,
		content: [{ type: "text", text }],
		details: { code, ...extra },
	};
}

function toolsOf(agent) {
	const tools = agent?.state?.tools;
	return Array.isArray(tools) ? tools : null;
}

function agentOf(ctx) {
	try {
		return sessionOf(ctx)?.agent ?? ctx?.agent ?? null;
	} catch {
		return null;
	}
}

/** The working directory a tool carries on itself, for a context that has none. */
function toolCwdOf(tool) {
	try {
		const fromManager = tool?.session?.sessionManager?.getCwd?.();
		if (typeof fromManager === "string" && fromManager !== "") return fromManager;
	} catch {
		// A manager that throws is treated as absent.
	}
	try {
		const cwd = tool?.session?.cwd;
		if (typeof cwd === "string" && cwd !== "") return cwd;
	} catch {
		// A session that throws is treated as absent.
	}
	return null;
}

function captureOriginal(tool) {
	let original = ORIGINALS.get(tool);
	if (!original) {
		original = {
			description: typeof tool?.description === "string" ? tool.description : "",
			execute: tool?.execute,
		};
		ORIGINALS.set(tool, original);
	}
	return original;
}

function runUnderlying(name, tool, rawExecute, callId, args, signal, onUpdate, ctx) {
	const run = () => {
		if (signal?.aborted) throw abortedError(signal);
		return rawExecute.call(tool, callId, args, signal, onUpdate, ctx);
	};
	if (!isWriteTool(name)) return run();
	const cwd = cwdOf(ctx) ?? toolCwdOf(tool);
	return serializeWrite(name, args, cwd, run, signal);
}

/**
 * Wrap one write tool's `execute` so a direct host call takes the file queue
 * (used only when an agent carries no `js` tool to gate its roster).
 */
function wrapWriteTool(tool) {
	if (!tool || typeof tool !== "object") return false;
	if (WRAPPED_WRITE_TOOLS.has(tool) || WRAPPED_DIRECT_TOOLS.has(tool)) return false;
	const name = tool.name;
	if (!isWriteTool(name)) return false;
	const original = captureOriginal(tool);
	const rawExecute = original.execute;
	if (typeof rawExecute !== "function" || WRAPPED_EXECUTES.has(rawExecute)) return false;
	const wrapped = function execute(callId, args, signal, onUpdate, ctx) {
		return runUnderlying(name, this, rawExecute, callId, args, signal, onUpdate, ctx);
	};
	WRAPPED_EXECUTES.add(wrapped);
	try {
		tool.execute = wrapped;
	} catch {
		return false;
	}
	if (tool.execute !== wrapped) return false;
	WRAPPED_WRITE_TOOLS.add(tool);
	return true;
}

function wrapWriteTools(agent) {
	const tools = toolsOf(agent);
	if (!tools) return;
	for (const tool of tools) wrapWriteTool(tool);
}

function projectionForAdmission(station, ctx) {
	if (typeof station.admittedProjection === "function") {
		return station.admittedProjection(ctx);
	}
	if (typeof station.peekProjection === "function") {
		return station.peekProjection(ctx);
	}
	if (typeof station.projectionFor === "function") {
		return station.projectionFor(ctx);
	}
	return null;
}

function resolveStation(getEngine, ctx) {
	try {
		const engine = getEngine?.();
		if (!engine) return null;
		if (typeof engine.hasStation === "function" && !engine.hasStation(ctx)) {
			return null;
		}
		if (typeof engine.peekStation === "function") {
			return engine.peekStation(ctx) ?? null;
		}
		if (typeof engine.station === "function") {
			return engine.station(ctx) ?? null;
		}
	} catch {
		// A host without a station yet is treated as unguided, not as foreign.
	}
	return null;
}

/**
 * Wrap one managed tool's `execute` with the direct-call fallback gate.
 *
 * When invoked directly by the model (outside `js`), the gate checks the
 * current turn's `js` capability projection (`peekProjection`, no staging):
 * - if `api.<name>` is unavailable this turn (or the turn terminated), fail closed;
 * - if `api.<name>` is available, run the underlying tool (with write locking
 *   or goal wrapping). Beat accounting stays with `jsTicket`.
 */
function wrapDirectTool(tool, getEngine) {
	if (!tool || typeof tool !== "object") return false;
	const name = tool.name;
	if (typeof name !== "string" || name === "" || name === JS_TOOL_NAME) return false;
	const original = captureOriginal(tool);
	try {
		tool.description = getEngine?.()?.steward14 ? original.description : wrapperDescription(name);
	} catch {
		// A frozen tool object keeps its description; execution gating still applies if writable.
	}
	if (WRAPPED_DIRECT_TOOLS.has(tool)) return true;
	if (WRAPPED_WRITE_TOOLS.has(tool)) {
		// An earlier write-serialization pass installed the queue. Restore the
		// raw execute so this gate's `runUnderlying` applies that queue itself
		// instead of nesting two locks around one call.
		try {
			tool.execute = original.execute;
		} catch {
			return false;
		}
		WRAPPED_WRITE_TOOLS.delete(tool);
	}
	const rawExecute = original.execute;
	if (typeof rawExecute !== "function") return false;

	const wrapped = async function execute(callId, args, signal, onUpdate, ctx) {
		const station = resolveStation(getEngine, ctx);
		if (!station) {
			return errorToolResult(
				"TOOL_UNAVAILABLE",
				`Tool "${name}" is unavailable: no station is bound to this context.`,
				{ tool: name },
			);
		}
		if (station.stewardMode?.() === "native") {
			// Unmanaged requests keep the native host's tool behavior and approval.
			return await nativeGoalCall(station, name, args, () => rawExecute.call(this, callId, args, signal, onUpdate, ctx));
		}
		if (station.isTurnTerminated?.()) {
			return errorToolResult(
				"TURN_TERMINATED",
				`Turn already terminated by scope_return: "${name}" is no longer available.`,
				{ tool: name },
			);
		}
		const projection = projectionForAdmission(station, ctx);
		const policy = stewardToolPolicy(name, args, stewardPhase(station, projection));
		const allowed = isAdmitted(name, args, projection, policy);
		if (!allowed) {
			return errorToolResult(
				"TOOL_UNAVAILABLE",
				(name === "todo" && ["investigate", "develop"].includes(stewardPhase(station, projection))
					? "A synchronous scope is already open. Use break first, then dispatch the next todo as Steward."
					: managerDenialText(name, args, projection)) ??
					`Tool "${name}" is unavailable in this turn because \`api.${name}\` is not bound in the \`js\` runtime (mode: ${projection?.mode ?? "unknown"}).`,
				{ tool: name, mode: projection?.mode ?? null },
			);
		}
		// Beat accounting belongs to `jsTicket` alone. A direct call must never
		// begin or settle a beat, or N direct calls would bill N turns.
		if (name === "goal") {
			return await executeWrappedGoalTool(
				args,
				ctx,
				station,
				{ execute: (...rest) => rawExecute.apply(this, rest) },
				{ callId, signal, onUpdate },
			);
		}
		const result = await runUnderlying(name, this, rawExecute, callId, args, signal, onUpdate, ctx);
		const advice = station.stewardAdvice?.();
		const warning = [policy?.warning, advice].filter(Boolean).join("\n");
		return withStewardWarning(result, warning ? { warning } : null);
	};

	WRAPPED_EXECUTES.add(wrapped);
	try {
		tool.execute = wrapped;
	} catch {
		return false;
	}
	if (tool.execute !== wrapped) return false;
	WRAPPED_DIRECT_TOOLS.add(tool);
	return true;
}

/**
 * Wrap one native control-plane tool (`scope_*`) with the same availability
 * gate as `wrapDirectTool`, but never rewrite its description: a control tool
 * documents the real primitive, not a wrapper.
 *
 * The native `execute` already runs the authoritative core ticket, so the gate
 * only decides whether the name is bound in this turn's `js` projection. It
 * also refuses before running anything once `scope_return` terminated the
 * turn. Beat accounting is untouched: `jsTicket` remains the only owner.
 */
function wrapControlTool(tool, getEngine) {
	if (!tool || typeof tool !== "object") return false;
	const name = tool.name;
	if (typeof name !== "string" || !name.startsWith("scope_")) return false;
	const original = captureOriginal(tool);
	if (WRAPPED_CONTROL_TOOLS.has(tool)) return true;
	if (WRAPPED_DIRECT_TOOLS.has(tool)) {
		// An earlier direct-call pass installed a description-rewriting gate.
		// This gate replaces it and leaves the native description alone.
		WRAPPED_DIRECT_TOOLS.delete(tool);
	}
	if (WRAPPED_WRITE_TOOLS.has(tool)) {
		WRAPPED_WRITE_TOOLS.delete(tool);
	}
	const rawExecute = original.execute;
	if (typeof rawExecute !== "function") return false;

	const wrapped = async function execute(callId, args, signal, onUpdate, ctx) {
		const station = resolveStation(getEngine, ctx);
		if (!station) {
			return errorToolResult(
				"TOOL_UNAVAILABLE",
				`Tool "${name}" is unavailable: no station is bound to this context.`,
				{ tool: name },
			);
		}
		if (station.isTurnTerminated?.()) {
			return errorToolResult(
				"TURN_TERMINATED",
				`Turn already terminated by scope_return: "${name}" is no longer available.`,
				{ tool: name },
			);
		}
		const projection = projectionForAdmission(station, ctx);
		const policy = stewardToolPolicy(name, args, stewardPhase(station, projection));
		const allowed = isAdmitted(name, args, projection, policy);
		if (!allowed) {
			return errorToolResult(
				"TOOL_UNAVAILABLE",
				managerDenialText(name, args, projection) ??
					`Tool "${name}" is unavailable in this turn because \`api.${name}\` is not bound in the \`js\` runtime (mode: ${projection?.mode ?? "unknown"}).`,
				{ tool: name, mode: projection?.mode ?? null },
			);
		}
		return await rawExecute.call(this, callId, args, signal, onUpdate, ctx);
	};

	WRAPPED_EXECUTES.add(wrapped);
	try {
		tool.execute = wrapped;
	} catch {
		return false;
	}
	if (tool.execute !== wrapped) return false;
	WRAPPED_CONTROL_TOOLS.add(tool);
	return true;
}

/**
 * Snapshot every non-`js` tool on any agent, rewrite its visible
 * description to point to `api.<name>`, and install the direct-call gate
 * while keeping all tools visible in `agent.state.tools`.
 */
function confiscate(agent, getEngine) {
	if (!agent) return null;
	const tools = toolsOf(agent);
	if (!tools) return null;
	const jsTool = tools.find((tool) => tool?.name === JS_TOOL_NAME);
	if (!jsTool) return null;
	let snapshot = CONFISCATED.get(agent);
	if (!snapshot) {
		snapshot = new Map();
		CONFISCATED.set(agent, snapshot);
	}
	const visible = new Set();
	for (const tool of tools) {
		if (tool === jsTool || typeof tool?.name !== "string" || tool.name === "") continue;
		visible.add(tool.name);
		const original = captureOriginal(tool);
		if (tool.name.startsWith("scope_")) {
			wrapControlTool(tool, getEngine);
		} else {
			wrapDirectTool(tool, getEngine);
		}
		snapshot.set(tool.name, { tool, original });
	}
	for (const name of [...snapshot.keys()]) {
		if (!visible.has(name)) snapshot.delete(name);
	}
	return snapshot;
}

/** Snapshot this agent's tools, preparing wrappers if that has not happened. */
function snapshotFor(getEngine, ctx) {
	const agent = agentOf(ctx);
	if (!agent) return null;
	const existing = CONFISCATED.get(agent);
	if (existing) return existing;
	return confiscate(agent, getEngine);
}

/**
 * Prepare tool wrappers on every request boundary.
 *
 * `before_agent_start` and `context` both fire after the host has rebuilt its
 * tool list for the turn. Re-running here keeps the snapshot, descriptions,
 * and direct-call gates aligned with the live roster.
 */
export function confiscateContext(getEngine, ctx) {
	try {
		const agent = agentOf(ctx);
		const snapshot = confiscate(agent, getEngine);
		if (!snapshot) wrapWriteTools(agent);
		return snapshot;
	} catch (error) {
		record("activation", error, { phase: "tool-confiscation" });
		return null;
	}
}

export function installToolConfiscation(pi, getEngine = () => null) {
	const apply = (_event, ctx) => {
		confiscateContext(getEngine, ctx);
		return undefined;
	};
	for (const event of ["session_start", "before_agent_start", "context"]) {
		try {
			pi.on(event, apply);
		} catch {
			// A host that refuses one event still prepares wrappers on the others.
		}
	}
}

/**
 * The host-side tool surface the core sees.
 *
 * `listSpecs` and `execute` are the two contract entries
 * (`HOST_CONTRACT.tools`). `listSpecs` reports each tool's saved original
 * description for the static `.d.ts` block, and `execute` invokes the
 * underlying tool directly for `js` (`api.<name>()`).
 */
export function createToolGateway(getEngine = () => null) {
	function entryFor(ctx, name) {
		const snapshot = snapshotFor(getEngine, ctx);
		const fromSnapshot = snapshot?.get(name);
		if (fromSnapshot) return fromSnapshot;
		const tools = toolsOf(agentOf(ctx));
		const tool = tools?.find((item) => item?.name === name) ?? null;
		if (!tool) return null;
		return { tool, original: captureOriginal(tool) };
	}

	function listSpecs(ctx) {
		const snapshot = snapshotFor(getEngine, ctx);
		const specs = [];
		if (!snapshot) return specs;
		for (const [name, entry] of snapshot) {
			// Control-plane names are declared once in CONTROL_PLANE_BLOCK;
			// re-emitting them here would duplicate every interface.
			if (name.startsWith("scope_")) continue;
			specs.push({
				name,
				description: entry?.original?.description ?? "",
				parameters: jsonSchemaOf(entry?.tool) ?? { type: "object" },
			});
		}
		// Sorted here as well as in the compiler: a stable list keeps the
		// compiled declaration block byte-identical across turns.
		specs.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
		return specs;
	}

	function execute(name, callId, args, signal, onUpdate, ctx) {
		if (typeof name !== "string" || name === "") {
			throw new Error("Tool dispatch requires a tool name.");
		}
		const engine = getEngine?.() ?? null;
		const entry = entryFor(ctx, name);
		const tool = entry?.tool ?? null;
		const rawExecute = entry?.original?.execute ?? tool?.execute;
		if (name === "goal") {
			const station = engine?.peekStation?.(ctx) ?? null;
			if (station?.stewardMode?.() === "native" && typeof rawExecute === "function") {
				return nativeGoalCall(station, name, args, () => rawExecute.call(tool, callId, args, signal, onUpdate, ctx));
			}
			return executeWrappedGoalTool(
				args,
				ctx,
				station,
				typeof rawExecute === "function"
					? { execute: (...rest) => rawExecute.apply(tool, rest) }
					: null,
				{ callId, signal, onUpdate },
			);
		}
		if (!tool || typeof rawExecute !== "function") {
			throw new Error(`Tool "${name}" is not available in this turn.`);
		}
		// The js channel obeys the same admission rule as a direct call: a
		// manager may read or write only built-in protocol URIs, and every
		// other name must be bound in the projection.
		const station = resolveStation(getEngine, ctx);
		let policy = null;
		if (station) {
			const projection = projectionForAdmission(station, ctx);
			policy = stewardToolPolicy(name, args, stewardPhase(station, projection));
			if (!isAdmitted(name, args, projection, policy)) {
				throw new Error(
					managerDenialText(name, args, projection) ??
						`Tool "${name}" is not admitted in this turn.`,
				);
			}
		}
		return Promise.resolve(runUnderlying(name, tool, rawExecute, callId, args, signal, onUpdate, ctx))
			.then(result => withStewardWarning(result, policy));
	}

	return { listSpecs, execute };
}
