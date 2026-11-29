/**
 * Host status widget, ported from ../HerdchestraLite/src/herd/main.cljs.
 *
 * The native working line is never touched. Usage, the session prefix, and the
 * host label share one widget line above the editor:
 *   <usage> · <session prefix> · <user@short-host>
 *
 * Every write is driven by a real host event. There is no polling timer and no
 * deferred merge: an identical line is simply not written twice.
 */

import os from "node:os";
import {
	accumulateUsage,
	entryUsage,
	hostLabel,
	sessionPrefix,
	usageLine,
	usageSnapshot,
	zeroUsage,
} from "./usage.mjs";
import { record } from "./diagnostics.mjs";
import { startsNewLedger, totalUsage } from "./usage-ledger.mjs";
import { findBranchManager, isBranchManager } from "./branch-manager.mjs";

function freshSession() {
	return {
		totals: zeroUsage(),
		last: zeroUsage(),
		usageText: "",
		prefix: "",
		host: "",
		widgetLine: null,
	};
}

/**
 * The branch proxy a context writes through, or null.
 *
 * A forked child owns its own proxy over the shared manager, and the host may
 * expose either the proxy it was handed or only the raw manager. Both forms
 * are resolved here by the agent identity.
 */
function branchProxyFor(ctx) {
	const declared = ctx?.sessionManager ?? null;
	if (!declared) return null;
	if (isBranchManager(declared)) return declared;
	const agent = ctx?.agent;
	const identities = [
		agent?.id,
		agent?.agentId,
		ctx?.agentId,
		ctx?.flowId,
		agent?.label,
		agent?.displayName,
		ctx?.label,
	];
	for (const identity of identities) {
		const proxy = findBranchManager(declared, identity);
		if (proxy) return proxy;
	}
	return null;
}

function isSubagent(ctx) {
	const agent = ctx?.agent;
	if (!agent) return false;
	// A forked child is a parallel worker of this session, not a sub agent.
	// The host marks it from `parentAgentId`, which is exactly the mark that
	// would silence the status line; the proxy is what says otherwise.
	if (branchProxyFor(ctx)) return false;
	if (agent.kind === "sub" || agent.kind === "subagent") return true;
	return typeof agent.depth === "number" && agent.depth > 0;
}

function anyPositive(snapshot) {
	return (
		snapshot.input > 0 ||
		snapshot.cacheRead > 0 ||
		snapshot.cacheWrite > 0 ||
		snapshot.output > 0 ||
		snapshot.cost > 0
	);
}

function hostLabelFromProcess() {
	try {
		return hostLabel(os.userInfo().username, os.hostname());
	} catch {
		return null;
	}
}

import { getProcessRegistry } from "./process-registry.mjs";

/**
 * One ledger per process, not one per extension instance.
 *
 * Every fork branch builds its own extension instance, and therefore its own
 * status runtime. A runtime-local ledger would split the session's totals once
 * per flow and leave the owner's widget blind to every request a flow made: the
 * line would sit at 0.0k while the flows spent real tokens. The key is still the
 * shared manager, so one session keeps one record.
 *
 * `displayHost` lives here too. Flow contexts run with `hasUI: false`, so only
 * the owner can write the widget; a flow that records usage hands the line to
 * the last host that could draw it.
 *
 * The registry owns the slot and its lifetime; this module only decides what a
 * fresh ledger holds, so a second extension instance adopts the same records
 * instead of splitting the session's totals.
 */
function sharedState() {
	return getProcessRegistry().statusState(() => ({
		sessions: new WeakMap(),
		totals: new Map(),
		orphanKey: {},
		activeUsageKey: null,
		displayHost: null,
	}));
}

/** Build one isolated status runtime. Production installs one per extension. */
export function createStatusRuntime(options = {}) {
	const diagnostics = options.diagnostics ?? null;
	const shared = sharedState();
	const sessions = shared.sessions;

	// Flows run with `hasUI: false`, so their own context cannot host the
	// widget even though they drive the one session record. Remember the last
	// context that could and write the line there.
	function rememberDisplayHost(ctx) {
		if (canUseWidget(ctx)) shared.displayHost = ctx;
	}

	function sessionIdOf(manager) {
		try {
			const id = manager?.getSessionId?.();
			return typeof id === "string" && id !== "" ? id : null;
		} catch {
			return null;
		}
	}

	function isSupersededFlow(ctx) {
		const proxy = branchProxyFor(ctx);
		if (!proxy || !proxy.shared) return false;
		const flowSessionId = sessionIdOf(proxy);
		const sharedSessionId = sessionIdOf(proxy.shared);
		return flowSessionId !== null && sharedSessionId !== null && flowSessionId !== sharedSessionId;
	}

	function keyFor(ctx) {
		// One record per session, not per flow. Every fork branch writes
		// through its own proxy, but all of them share one manager and one
		// journal; keying on the proxy would split the accumulated totals N
		// ways and give every flow a private `last`.
		const proxy = branchProxyFor(ctx);
		const key = proxy?.shared ?? ctx?.sessionManager ?? ctx;
		return key && (typeof key === "object" || typeof key === "function") ? key : shared.orphanKey;
	}

	function readBranchUsage(manager, session) {
		try {
			const branch = manager?.getBranchView?.() ?? manager?.getBranch?.() ?? [];
			for (const entry of Array.isArray(branch) ? branch : []) {
				const usage = entryUsage(entry);
				if (usage) accumulateUsage(session.totals, usageSnapshot(usage));
			}
		} catch (error) {
			// A branch that cannot be read starts from zero usage. Record it:
			// every later number on this line is then measured from zero, and
			// nothing on screen would say why.
			record("status", error, { stage: "branch-usage" });
		}
	}

	function initSessionUsage(ctx, sessionId = sessionIdOf(keyFor(ctx))) {
		const key = keyFor(ctx);
		const session = freshSession();
		sessions.set(key, { sessionId, session });
		shared.totals.set(key, session.totals);
		readBranchUsage(key, session);
		return session;
	}

	function ensureInitialized(ctx) {
		rememberDisplayHost(ctx);
		const key = keyFor(ctx);
		const currentId = sessionIdOf(key);
		const existing = sessions.get(key);
		if (existing && existing.sessionId === currentId) {
			return { key, session: existing.session, created: false };
		}
		const isSessionSwitch = Boolean(existing && existing.sessionId !== currentId);
		const session = initSessionUsage(ctx, currentId);
		if (isSessionSwitch && !ctx?.agent?.parentId) {
			shared.totals.clear();
			shared.totals.set(key, session.totals);
			shared.activeUsageKey = null;
		}
		return { key, session, created: true };
	}

	function canUseWidget(ctx) {
		return Boolean(
			ctx?.ui &&
				typeof ctx.ui.setWidget === "function" &&
				ctx.hasUI !== false,
		);
	}

	function writeWidget(ctx, line) {
		if (!canUseWidget(ctx)) return false;
		try {
			ctx.ui.setWidget("herd", [line], { placement: "aboveEditor" });
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * The whole session tree's running total.
	 *
	 * Σ is not one manager's spend: a root session, its fork branches, and any
	 * child session that shares the tree all draw on the same budget, so the
	 * line reports what the tree spent. A genuinely new root session starts a
	 * fresh ledger and clears this map, so nothing older leaks in.
	 */
	function totalOfAllSessions() {
		return totalUsage(shared.totals);
	}

	function usageCurrentText(session, key) {
		const activeKey = shared.activeUsageKey;
		const active = activeKey && activeKey === key ? sessions.get(activeKey)?.session?.last : null;
		const current = active && anyPositive(active) ? active : session.last;
		return usageLine(current, totalOfAllSessions());
	}

	function stylePart(ctx, role, text) {
		const theme = ctx?.ui?.theme;
		if (!theme || typeof theme.fg !== "function") return text;
		return theme.fg(role, text);
	}

	function styleUsage(ctx, text) {
		return text
			.split(/(\[¥[^\]\s;]*\])/g)
			.filter((part) => part.length > 0)
			.map((part) => stylePart(ctx, part.startsWith("[¥") ? "accent" : "dim", part))
			.join("");
	}

	function flushWidget(ctx, session) {
		const host = canUseWidget(ctx) ? ctx : shared.displayHost;
		if (!host) return;
		const parts = [];
		if (session.host) parts.push(stylePart(host, "accent", session.host));
		if (session.usageText) parts.push(styleUsage(host, session.usageText));
		if (session.prefix) parts.push(stylePart(host, "dim", session.prefix));
		const issues = diagnostics ? diagnostics.total() : 0;
		if (issues > 0) parts.push(stylePart(host, "dim", `⚠ ${issues}`));
		if (parts.length === 0) return;
		const line = parts.join(stylePart(host, "dim", "  ---  "));
		if (line === session.widgetLine) return;
		if (writeWidget(host, line)) session.widgetLine = line;
	}

	function flushUsage(ctx, session) {
		session.usageText = usageCurrentText(session, keyFor(ctx));
		flushWidget(ctx, session);
	}

	function showUsage(ctx) {
		if (isSubagent(ctx) || isSupersededFlow(ctx)) return;
		const { session } = ensureInitialized(ctx);
		flushUsage(ctx, session);
	}

	function showSessionPrefix(ctx) {
		if (isSubagent(ctx) || isSupersededFlow(ctx)) return;
		const { session } = ensureInitialized(ctx);
		let name;
		try {
			name = ctx?.sessionManager?.getSessionName?.();
		} catch {
			name = undefined;
		}
		const prefix = sessionPrefix(name);
		if (prefix === null) return;
		session.prefix = prefix;
		flushWidget(ctx, session);
	}

	function showHost(ctx) {
		if (isSubagent(ctx) || isSupersededFlow(ctx)) return;
		const { session } = ensureInitialized(ctx);
		const label = hostLabelFromProcess();
		if (!label) return;
		session.host = label;
		flushWidget(ctx, session);
	}

	function bootstrap(ctx) {
		return ensureInitialized(ctx).session;
	}

	function messageEnd(message, ctx) {
		if (isSupersededFlow(ctx)) return;
		const session = bootstrap(ctx);
		if (message?.role === "assistant") {
			const usage = message.usage;
			if (usage) {
				const snapshot = usageSnapshot(usage);
				accumulateUsage(session.totals, snapshot);
				session.last = snapshot;
				// Single-value fields show the most recent writer, whichever
				// flow or side request it was. Recording the writer only for
				// sub agents froze the line on the last sub agent's numbers.
				shared.activeUsageKey = keyFor(ctx);
			}
		}
		showSessionPrefix(ctx);
		showHost(ctx);
		showUsage(ctx);
	}

	function safe(handler) {
		return (...args) => {
			try {
				return handler(...args);
			} catch (error) {
				// A throwing handler must not take the other displays down, but
				// swallowing it outright hides every rendering bug.
				record("status", error);
				return undefined;
			}
		};
	}

	function install(pi) {
		const on = (event, handler) => {
			try {
				pi?.on?.(event, handler);
			} catch {
				// Hosts without that hook keep the remaining displays.
			}
		};

		on(
			"session_start",
			safe((_event, ctx) => {
				// A second start on the same manager must not erase the
				// accumulated totals: the session, not the flow, owns them.
				const { key, session, created } = ensureInitialized(ctx);
				// A genuinely new session starts a new ledger: the old
				// manager's totals and its last writer must not leak into
				// this line.
				if (startsNewLedger(created, ctx)) {
					shared.totals.clear();
					shared.totals.set(key, session.totals);
					shared.activeUsageKey = null;
				}
				showSessionPrefix(ctx);
				showHost(ctx);
				showUsage(ctx);
			}),
		);
		const handleSessionReset = (event, ctx) => {
			const reason = event?.reason ?? event?.handoffReason;
			if (event?.type === "session_switch" && (reason === "handoff" || event?.handoff === true)) {
				showUsage(ctx);
				return;
			}
			if (!ctx?.agent?.parentId) {
				rememberDisplayHost(ctx);
				const key = keyFor(ctx);
				const session = initSessionUsage(ctx);
				shared.totals.clear();
				shared.totals.set(key, session.totals);
				shared.activeUsageKey = null;
			}
			showSessionPrefix(ctx);
			showHost(ctx);
			showUsage(ctx);
		};
		on("session_switch", safe(handleSessionReset));
		on("session_branch", safe(handleSessionReset));
		on(
			"message_end",
			safe((event, ctx) => messageEnd(event?.message, ctx)),
		);
		on(
			"message_update",
			safe((_event, ctx) => showUsage(ctx)),
		);
		on(
			"message_start",
			safe((_event, ctx) => showUsage(ctx)),
		);
		on(
			"before_agent_start",
			safe((_event, ctx) => showUsage(ctx)),
		);
		on(
			"tool_execution_start",
			safe((_event, ctx) => {
				showUsage(ctx);
				queueMicrotask(() => showUsage(ctx));
			}),
		);
		on(
			"tool_execution_update",
			safe((_event, ctx) => showUsage(ctx)),
		);
		on(
			"tool_execution_end",
			safe((_event, ctx) => showUsage(ctx)),
		);
	}

	return {
		install,
		initSessionUsage,
		messageEnd,
		showUsage,
		showSessionPrefix,
		showHost,
		stateFor: (ctx) => ensureInitialized(ctx).session,
	};
}

/**
 * Register the one-line status widget on a host.
 *
 * `status=off` means the host footer stays native: no event is bound, so no
 * line is ever written. The runtime itself is not built, which also keeps a
 * disabled status from accumulating per-session totals nobody reads.
 */
export function installStatus(pi, options = {}) {
	if (options.ports?.status === "off") return { installed: false };
	return { installed: true, ...createStatusRuntime(options).install(pi) };
}
