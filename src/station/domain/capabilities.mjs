// Capability projection: the single source of truth for what the model may
// call this turn.
//
// One pure function, `projectCapabilities`, computes the mode, the sorted
// tool-name list, the REPL `state` object, and the cache signature in a single
// pass. Pure functions only: no Station import, no host import, no mutation of
// inputs, no I/O.

import { createHash } from "node:crypto";
import {
	ROLE_CAPACITY,
	ROLE_INSPECTOR,
	ROLE_MANAGER,
	ROLE_REVIEWER,
	roleTools,
} from "../../scope/roles.mjs";
import { renderYamlView } from "../../format/yaml-view.mjs";
import { formatUnits as formatAmount } from "../../core/primitives.mjs";

// Free control-plane primitives every normal scope keeps.
export const BASE_TOOLS = Object.freeze([
	"scope_fork",
	"scope_join",
	"scope_return",
	"scope_abandon",
	"scope_broadcast",
	"wait",
]);

  // Host tools that never reach a subscope's `api`: `ask` is the root's own
  // user channel, `todo` is retired, `wait` is already a base tool, `js` is the
  // executor itself, and `goal` belongs to the root's goal fallback only.
  export const EXCLUDED_HOST_TOOLS = Object.freeze(
  	new Set(["ask", "todo", "wait", "js", "goal"]),
  );

/** Join present role phrases as "3+ managers, 10+ editors and 1 reviewer". */
function joinRoleList(parts) {
	if (parts.length === 1) return parts[0];
	return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/**
 * The idle-hands conclusion printed beside a manager's directory delta.
 *
 * Capacity is fixed per role; `runningByRole` counts the scopes now running,
 * root included. A role at or over capacity is dropped, and the whole line
	 * disappears when every role is full. `+` marks a count as a lower bound;
	 * `reviewer` is a single slot and takes no `+`. The projection mints the line
	 * only for a manager whose active `scope` feature is `hard`.
	 */
function idleHandsSummary(runningByRole) {
	if (!runningByRole || typeof runningByRole !== "object") return null;
	const roles = [
		{ key: ROLE_MANAGER, label: "managers", plus: true },
		{ key: "inspector", label: "inspectors", plus: true },
		{ key: "editor", label: "editors", plus: true },
		{ key: ROLE_REVIEWER, label: "reviewer", plus: false },
	];
	const present = [];
	let hands = 0;
	for (const { key, label, plus } of roles) {
		const capacity = ROLE_CAPACITY[key];
		const running = Number.isInteger(runningByRole[key]) ? runningByRole[key] : 0;
		const idle = Math.max(0, capacity - running);
		if (idle === 0) continue;
		present.push({ label, idle, text: plus ? `${idle}+ ${label}` : `${idle} ${label}` });
		hands += idle;
	}
	if (present.length === 0) return null;
	const list = joinRoleList(present.map((role) => role.text));
	const verb =
		present.length === 1 && present[0].label === "reviewer" && present[0].idle === 1
			? "is"
			: "are";
	return `${list} ${verb} on the clock with nothing to do. ${hands}+ paid-for hands sit idle while you work alone; parallel capacity burns, and nobody will assign them work for you. You are the bottleneck; every hour you serialize is a choice. Give them the next slices now, before your successor inherits a roster of spectators.`;
}

/**
 * Project the current capability set from persisted session state.
 *
 * Mode priority (highest first):
 * - Read-only subagent (`readOnly === true`): not a scope; binds only the host's
 *   inspector read tier and is exempt from scope terminal/limit modes.
 * - FINAL_ANSWER: root sealed (`canStop === true`); no tools at all, the model
 *   can only write the final answer (outranks CONTEXT_LIMIT so sealing past the
 *   50% midpoint still reaches FINAL_ANSWER). A new user message resets `canStop`.
 * - ABANDONED: another scope abandoned this scope; only `scope_return` is bound
 *   (outranks CONTEXT_LIMIT and unreceived so the scope returns immediately).
 * - CONTEXT_LIMIT: context is over half the window; only `scope_return` remains.
 * - Normal family (`SUBSCOPE` / `ROOT_MANUAL` / `ROOT_AUTOPILOT`): full set.
 *   `ROOT_AUTOPILOT` names an active goal session (`/herd-goal`): no `ask`,
 *   and root cannot stop before `scope_return`. The name is kept for the
 *   projection's stability; there is no user-facing toggle. Root also keeps
 *   `goal` in every non-terminal phase: the tool is declared statically and the
 *   wrapped `api.goal` enforces the phase, so the system prompt never changes
 *   when official goal mode enters or exits. `goalFallback` stays accepted for
 *   callers that still pass it; the surface no longer depends on it.
 *
 * Returns a frozen `{ mode, tools, state, signature }`.
 */
export function projectCapabilities({
	isChild = false,
	stewardMode = null,
	stewardAllowance = null,
	stewardRunning = 0,
	stewardPanhandle = false,
	readOnly = false,
	role = null,
  	autopilot = false,
  	goalFallback = false,
  	unreceived = 0,
	canStop = false,
	contextOverHalf = false,
	abandoned = null,
	remaining = null,
	selfPath = "/",
	scopesDelta = null,
	runningByRole = null,
	featureScope = "hard",
	hostToolNames = [],
	chinese = "on",
} = {}) {
	let mode;
	let tools;
	const abandonedInfo =
		isChild && abandoned && typeof abandoned === "object"
			? {
					by: typeof abandoned.by === "string" && abandoned.by !== "" ? abandoned.by : "/",
					...(typeof abandoned.reason === "string" && abandoned.reason !== ""
						? { reason: abandoned.reason }
						: {}),
				}
			: null;

	if (stewardMode === "native" && readOnly !== true) {
		mode = "NATIVE";
		tools = [...new Set(["todo", ...hostToolNames.filter(name =>
			name !== "js" && !name.startsWith("scope_") && !["break", "continue"].includes(name))])].sort();
	} else if (stewardMode !== null && readOnly !== true) {
		mode = ({ worker: "QA", investigate: "INVESTIGATE", develop: "DEVOPS" })[stewardMode] ?? "STEWARD";
		const set = new Set(mode === "STEWARD" ? ["todo", "ask", "goal"] : ["break"]);
		for (const name of hostToolNames) {
			if (EXCLUDED_HOST_TOOLS.has(name) || name.startsWith("scope_") || name === "task" || name === "continue") continue;
			if (["STEWARD", "INVESTIGATE"].includes(mode) && !["read", "bash", "grep", "glob", "find", "ast_grep", "lsp"].includes(name)) continue;
			set.add(name);
		}
		tools = [...set].sort();
	} else if (readOnly === true) {
		// A read-only subagent is not a scope: its api is exactly the host's
		// read tier, so `api.bash` cannot exist and a direct call cannot pass.
		mode = "SUBSCOPE";
		const set = new Set();
		for (const name of roleTools(ROLE_INSPECTOR, hostToolNames)) {
			if (typeof name !== "string" || name === "") continue;
			if (EXCLUDED_HOST_TOOLS.has(name)) continue;
			set.add(name);
		}
		tools = [...set].sort();
	} else if (!isChild && canStop === true) {
		mode = "FINAL_ANSWER";
		tools = [];
	} else if (abandonedInfo) {
		mode = "ABANDONED";
		tools = ["scope_return"];
	} else if (contextOverHalf) {
		mode = "CONTEXT_LIMIT";
		tools = ["scope_return"];
	} else {
		mode = isChild ? "SUBSCOPE" : autopilot ? "ROOT_AUTOPILOT" : "ROOT_MANUAL";
  		const set = new Set(BASE_TOOLS);
  		if (!isChild && autopilot !== true) set.add("ask");
    		// Root keeps `api.goal` in every non-terminal phase. The tool is declared
    		// statically in the `.d.ts` block, so binding it here never changes the
    		// system prompt when official goal mode enters or exits. The wrapped
    		// `api.goal` enforces Phase 1 vs Phase 2 semantics, and a child never
    		// receives it because `goal` is in EXCLUDED_HOST_TOOLS.
    		if (!isChild) set.add("goal");
    		if (isChild || role === ROLE_MANAGER) {
  			// The role decides which host tools exist at all; the projection only
  			// removes the executor and the root's own channels. A root manager
  			// receives only the protocol readers.
			for (const name of roleTools(role, hostToolNames)) {
				if (typeof name !== "string" || name === "") continue;
				if (EXCLUDED_HOST_TOOLS.has(name)) continue;
				set.add(name);
			}
		}
		tools = [...set].sort();
	}

	const hasDelta =
		scopesDelta && typeof scopesDelta === "object" && Object.keys(scopesDelta).length > 0;
	const idle = Math.max(0, 10 - stewardRunning);
	const summary = stewardMode !== null
		? mode === "STEWARD" && idle > 0
			? idle + " of 10 suggested async slots are idle (not a cap). Paid-for hands sit idle while you work alone; parallel capacity burns, and nobody will assign them work for you. You are the bottleneck; every hour you serialize is a choice. Give them the next slices now, before your successor inherits a roster of spectators."
			: null
		: hasDelta && role === ROLE_MANAGER && featureScope === "hard"
			? idleHandsSummary(runningByRole)
			: null;

	const state = {
		mode,
		...(stewardMode !== null ? { stewardMode, ...(!["STEWARD", "NATIVE"].includes(mode) ? { localTurns: stewardAllowance } : {}),
			...(!["STEWARD", "NATIVE"].includes(mode) && stewardPanhandle ? { panhandle: true } : {}) } : {}),
		...(stewardMode !== null ? (mode === "NATIVE" ? {} : { role: mode === "QA" ? "qa" : mode === "DEVOPS" ? "devops" : "steward" })
			: typeof role === "string" && role !== "" ? { role } : {}),
		scope: isChild || readOnly ? selfPath : "/",
		...(abandonedInfo ? { abandoned: abandonedInfo } : {}),
		...(stewardMode !== null ? {} : isChild || readOnly
			? { remaining: remaining && typeof remaining === "object" ? remaining : {} }
			: { autopilot: autopilot === true, canStop: canStop === true }),
		unreceived: Number.isInteger(unreceived) ? unreceived : 0,
		...(hasDelta ? { scopes_delta: { ...scopesDelta } } : {}),
		...(summary ? { scopes_summary: summary } : {}),
	};

	const projected = JSON.stringify({ api: tools, ...state, chinese });
	const signature = createHash("sha256").update(projected).digest("hex");

	return Object.freeze({
		mode,
		tools: Object.freeze(tools),
		state: Object.freeze(state),
		signature,
	});
}

export function forkRemaining(record) {
	const out = {};
	if (!record || typeof record !== "object") return out;
	const remaining = record.remaining;
	if (remaining && typeof remaining === "object") {
		for (const tool of Object.keys(remaining).sort()) {
			const budget = record.budget?.[tool];
			if (!Number.isFinite(budget)) continue;
			const left = Number.isFinite(remaining[tool]) ? remaining[tool] : 0;
			out[tool] = `${formatAmount(left)}/${formatAmount(budget)}`;
		}
	}
	const panhandled = Number.isInteger(record.panhandleTotal)
		? record.panhandleTotal
		: Array.isArray(record.panhandles)
			? record.panhandles.length
			: 0;
	if (panhandled > 0) out.panhandled = panhandled;
	return out;
}

const PROBE_COMMAND = "> ({ api: Object.keys(api), ...state })";
const CHINESE_REMINDER_LINE =
	"# System Requirement: 强制以简体中文思考，以简体中文词开头，简体中文回答。";

export function renderConsoleReceipt(
	projection,
	{ removedKeys = [], chinese = "on" } = {},
) {
	const lines = [];
	for (const key of Array.isArray(removedKeys) ? removedKeys : []) {
		if (typeof key !== "string" || key === "") continue;
		lines.push(`> delete api.${key}`, "true");
	}
	const view = { api: projection?.tools ?? [], ...(projection?.state ?? {}) };
	lines.push(PROBE_COMMAND, renderYamlView(view, { depth: 3 }));
	if (chinese !== "off") {
		lines.push(CHINESE_REMINDER_LINE);
	}
	return lines.join("\n");
}
