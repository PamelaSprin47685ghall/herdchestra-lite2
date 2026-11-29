import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createScopes } from "../src/scope/scopes.mjs";
import { restoreState, SESSION_STATE_TYPE } from "../src/station/restore.mjs";
import { forkOf } from "../src/scope/ledger-charge.mjs";
import { createBracketLedger, registerFork } from "../src/scope/ledger-brackets.mjs";
import { createUsageLedger } from "../src/scope/usage-ledger.mjs";
import { wireExtension } from "../host-omp/src/activation/index.mjs";
import { resetProcessRegistry } from "../host-omp/src/host/process-registry.mjs";
import { rememberSession } from "../host-omp/src/host/capture.mjs";
import { createStatusRuntime } from "../host-omp/src/host/status.mjs";
import { createBranchManager, findBranchManager } from "../host-omp/src/host/branch-manager.mjs";
import { childDisplayFor, ACTIVE_TOOLS_WIDGET_KEY, bindScopeView, captureTranscriptSubscriptions } from "../host-omp/src/host/child-display.mjs";
import { reset as resetDiagnostics } from "../host-omp/src/host/diagnostics.mjs";

function makeMutableSessionManager(initialId = "sess-1") {
	let sessionId = initialId;
	let sessionName = null;
	let entries = [];
	let seq = 0;

	const findIndexById = (id) => entries.findIndex((entry) => entry.id === id);

	return {
		getSessionId: () => sessionId,
		getSessionName: () => sessionName,
		setSessionNameSync: (name) => { sessionName = name; },
		getBranch: (fromId) => {
			if (!fromId) return entries.slice();
			const idx = findIndexById(fromId);
			return idx >= 0 ? entries.slice(0, idx + 1) : [];
		},
		getBranchView: () => entries.slice(),
		getEntries: () => entries.slice(),
		getEntry: (id) => entries.find((entry) => entry.id === id),
		getLeafId: () => entries.at(-1)?.id ?? null,
		getLeafEntry: () => entries.at(-1) ?? undefined,
		branch: () => {},
		resetLeaf: () => {},
		seal: () => {},
		close: async () => {},
		appendMessage: (message) => {
			const id = `e-${++seq}`;
			entries.push({ id, parentId: entries.at(-1)?.id ?? null, type: "message", message });
			return id;
		},
		appendCustomEntry: (customType, data) => {
			const id = `e-${++seq}`;
			entries.push({ id, parentId: entries.at(-1)?.id ?? null, type: "custom", customType, data });
			return id;
		},
		appendResetBoundary: () => {
			const id = `e-${++seq}`;
			entries.push({ id, parentId: entries.at(-1)?.id ?? null, type: "reset_boundary" });
			return id;
		},
		buildSessionContext: () => ({
			messages: entries
				.filter((entry) => entry.type === "message")
				.map((entry) => entry.message),
		}),
		// Simulate omp SessionManager.newSession() / switchSession() mutating the same instance in place.
		switchTo(nextId, nextEntries = [], nextName = null) {
			sessionId = nextId;
			sessionName = nextName;
			entries = nextEntries.slice();
		},
	};
}

function makeFakePi() {
	const handlers = new Map();
	const tools = [];
	const commands = new Map();
	return {
		handlers,
		tools,
		commands,
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
		},
		registerTool(tool) {
			tools.push(tool);
		},
		registerCommand(name, spec) {
			commands.set(name, spec);
		},
		async emit(event, payload, ctx) {
			let last;
			for (const handler of handlers.get(event) ?? []) {
				last = await handler(payload, ctx);
			}
			return last;
		},
		sendUserMessage() {},
	};
}

function makeLiveSession(manager, agentId = "Main") {
	const listeners = new Set();
	const hooks = new Set();
	const session = {
		sessionManager: manager,
		isStreaming: false,
		isSessionTransitioning: false,
		getAgentId: () => agentId,
		getEnabledToolNames: () => ["js", "read"],
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		emit(event) {
			for (const listener of [...listeners]) listener(event);
		},
		agent: {
			id: agentId,
			state: {
				messages: [],
				systemPrompt: [],
				tools: [{ name: "js" }, { name: "read", parameters: { type: "object" } }],
			},
			abort() {},
			addBeforeModelCallHook(hook) {
				hooks.add(hook);
				return () => hooks.delete(hook);
			},
			hooks,
		},
	};
	rememberSession(session);
	return session;
}

describe("session isolation across /new, /resume, /fork, /branch, and /clear", () => {
	beforeEach(() => {
		resetProcessRegistry();
		resetDiagnostics();
	});

	afterEach(() => {
		bindScopeView(null);
		resetProcessRegistry();
		resetDiagnostics();
	});

	test("/new on the same SessionManager isolates station, brackets, relay, and cancels prior children without polluting the new journal", async () => {
		const pi = makeFakePi();
		const manager = makeMutableSessionManager("sess-1");
		const session = makeLiveSession(manager);
		const workingCallbacks = [];
		const ui = {
			notify() {},
			setWorkingMessage: (fn) => workingCallbacks.push(fn),
			setWidget() {},
		};
		const ctx = { hasUI: true, ui, session, sessionManager: manager, agent: session.agent };

		const { engine } = wireExtension(pi, null, null, {});
		await pi.emit("session_start", { type: "session_start" }, ctx);

		// Session 1: start goal mode, toggle feature, fork a child scope.
		const station1 = engine.station(ctx);
		const abortedChildren = [];
		station1.bindForkPorts({
			abortChildrenPort: (_running, _abandoned, live) => abortedChildren.push(...live),
		});
		station1.onHerdCommand("chinese off");
		station1.onGoalCommand("finish mission 1", ctx);

		const fork1 = station1.executeFork(
			"call-fork-1",
			{
				forks: [
					{
						path: "/inspector.worker",
						fsm: "inspect session 1",
						profession: "You are a worker.",
						n: 1,
						budget: { read: 2 },
						targets: ["src/a.mjs"],
					},
				],
			},
			ctx,
		);
		expect(fork1.isError).toBeUndefined();
		const ledger1 = station1.forkLedgerPort();
		const forkId1 = ledger1.order[0];
		expect(forkOf(ledger1, forkId1).status).toBe("running");
		expect(station1.liveState(ctx).unreceived).toBe(1);
		expect(station1.state.relay.goal).toBe(true);

		// Mutate the same SessionManager in place (as omp AgentSession.newSession does) and emit session_switch(reason: "new").
		manager.switchTo("sess-2", []);
		session.agent.state.messages = [];

		// Before hooks run, peekStation/hasStation must already refuse to leak Session 1's station.
		expect(engine.hasStation(ctx)).toBe(false);
		expect(engine.peekStation(ctx)).toBeNull();

		await pi.emit(
			"session_switch",
			{ type: "session_switch", reason: "new", previousSessionFile: "/tmp/sess-1.jsonl" },
			ctx,
		);

		// Session 1's running child was cancelled & retired station cannot write to Session 2's journal.
		expect(station1.retired).toBe(true);
		expect(abortedChildren).toEqual([forkId1]);
		expect(forkOf(ledger1, forkId1).status).toBe("failed");
		expect(station1.persist()).toBe(false);

		const sess2ScopeEntries = manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === SESSION_STATE_TYPE);
		expect(sess2ScopeEntries).toEqual([]);

		// Session 2 has completely clean isolated state.
		const station2 = engine.station(ctx);
		expect(station2).not.toBe(station1);
		expect(station2.retired).toBe(false);
		expect(station2.forkLedgerPort()).not.toBe(ledger1);
		expect(station2.forkLedgerPort().order).toEqual([]);
		expect(station2.liveState(ctx).unreceived).toBe(0);
		expect(station2.state.relay.goal).toBe(false);
		expect(station2.state.features.chinese).toBe("on");

		// Forking the exact same scope path in Session 2 succeeds (no DUPLICATE_SCOPE_PATH leak).
		const fork2 = station2.executeFork(
			"call-fork-2",
			{
				forks: [
					{
						path: "/inspector.worker",
						fsm: "inspect session 2",
						profession: "You are a worker.",
						n: 1,
						budget: { read: 2 },
						targets: ["src/b.mjs"],
					},
				],
			},
			ctx,
		);
		expect(fork2.isError).toBeUndefined();
		expect(station2.forkLedgerPort().order).toHaveLength(1);

		// Context preparation hook now points at station2, not station1.
		expect(session.agent.hooks.size).toBe(1);
		const [prepHook] = [...session.agent.hooks];
		const context = { messages: [] };
		await prepHook(undefined, context);
		expect(context.messages.at(-1)?.herdSkill).toBe(true);
		// Session 1's retired ledger was never written to Session 2.
		const restoredSess2 = restoreState(manager);
		expect(Object.keys(restoredSess2.brackets.forks)).toHaveLength(1);
		expect(Object.values(restoredSess2.brackets.forks)[0].fsm).toBe("inspect session 2");
	});

	test("session_branch isolates the branched session and updates preparation binding", async () => {
		const pi = makeFakePi();
		const manager = makeMutableSessionManager("sess-a");
		const session = makeLiveSession(manager);
		const ctx = { session, sessionManager: manager, agent: session.agent };
		const { engine } = wireExtension(pi, null, null, {});

		await pi.emit("session_start", { type: "session_start" }, ctx);
		const stationA = engine.station(ctx);
		const forkA = stationA.executeFork(
			"fork-a",
			{
				forks: [
					{
						path: "/inspector.a",
						fsm: "work a",
						profession: "You are a worker.",
						n: 1,
						budget: { read: 1 },
						targets: ["a.mjs"],
					},
				],
			},
			ctx,
		);
		expect(forkA.isError).toBeUndefined();
		expect(stationA.liveState(ctx).unreceived).toBe(1);

		// Simulate omp /branch creating a new branched session id with empty/branched entries.
		manager.switchTo("sess-b", []);
		await pi.emit(
			"session_branch",
			{ type: "session_branch", reason: "branch", previousSessionFile: "/tmp/a.jsonl" },
			ctx,
		);

		const stationB = engine.station(ctx);
		expect(stationB).not.toBe(stationA);
		expect(stationA.retired).toBe(true);
		expect(stationB.liveState(ctx).unreceived).toBe(0);
		expect(stationB.forkLedgerPort().order).toEqual([]);

		// Context preparation hook now points at stationB, not stationA.
		expect(session.agent.hooks.size).toBe(1);
		const [prepHook] = [...session.agent.hooks];
		const context = { messages: [] };
		await prepHook(undefined, context);
		expect(context.messages.at(-1)?.herdSkill).toBe(true);
		expect(restoreState(manager).brackets.order).toEqual([]);
	});

	test("resuming a previously retired session id restores cleanly from disk instead of reusing a cancelled in-memory ledger", async () => {
		const pi = makeFakePi();
		const manager = makeMutableSessionManager("sess-1");
		const session = makeLiveSession(manager);
		const ctx = { session, sessionManager: manager, agent: session.agent };
		const { engine } = wireExtension(pi, null, null, {});

		await pi.emit("session_start", { type: "session_start" }, ctx);
		const station1 = engine.station(ctx);
		station1.executeFork(
			"fork-1",
			{
				forks: [
					{
						path: "/inspector.persisted",
						fsm: "persisted work",
						profession: "You are a worker.",
						n: 1,
						budget: { read: 1 },
						targets: ["a.mjs"],
					},
				],
			},
			ctx,
		);
		station1.persist();
		const savedSess1Entries = manager.getBranch();

		// /new -> sess-2
		manager.switchTo("sess-2", []);
		await pi.emit("session_switch", { type: "session_switch", reason: "new" }, ctx);
		expect(engine.station(ctx).forkLedgerPort().order).toEqual([]);

		// Later /resume back to sess-1 from disk entries.
		manager.switchTo("sess-1", savedSess1Entries);
		await pi.emit("session_switch", { type: "session_switch", reason: "resume" }, ctx);
		const resumed = engine.station(ctx);
		expect(resumed).not.toBe(station1);
		const restoredLedger = resumed.forkLedgerPort();
		expect(restoredLedger.order).toHaveLength(1);
		const rec = forkOf(restoredLedger, restoredLedger.order[0]);
		// Restored from disk as failed-on-restart rather than returning station1's "cancelled by session switched" object.
		expect(rec.status).toBe("ready");
		expect(rec.reason).toContain("restart");
	});

	test("/clear (session_clear + reset_boundary) isolates live scopes and prevents restoring pre-clear state", async () => {
		const pi = makeFakePi();
		const manager = makeMutableSessionManager("sess-clear");
		const session = makeLiveSession(manager);
		const ctx = { session, sessionManager: manager, agent: session.agent };
		const { engine } = wireExtension(pi, null, null, {});

		await pi.emit("session_start", { type: "session_start" }, ctx);
		const before = engine.station(ctx);
		before.executeFork(
			"fork-before-clear",
			{
				forks: [
					{
						path: "/inspector.old",
						fsm: "old work",
						profession: "You are a worker.",
						n: 1,
						budget: { read: 1 },
						targets: ["old.mjs"],
					},
				],
			},
			ctx,
		);
		before.persist();

		// /clear appends reset_boundary and fires session_clear without changing sessionId.
		manager.appendResetBoundary();
		await pi.emit("session_clear", { type: "session_clear" }, ctx);

		const after = engine.station(ctx);
		expect(after).not.toBe(before);
		expect(before.retired).toBe(true);
		expect(after.forkLedgerPort().order).toEqual([]);
		expect(after.liveState(ctx).unreceived).toBe(0);
		expect(restoreState(manager).brackets.order).toEqual([]);

		const usage = createUsageLedger({ state: after.state });
		manager.appendMessage({
			role: "assistant",
			content: [],
			usage: { input: 9000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 9100 },
		});
		// Only entries after reset_boundary are visible; verify pre-clear usage does not leak when no usage follows boundary.
		const cleanManager = makeMutableSessionManager("sess-clear-usage");
		cleanManager.appendMessage({
			role: "assistant",
			content: [],
			usage: { input: 50000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 50500 },
		});
		cleanManager.appendResetBoundary();
		usage.restoreFromBranch(cleanManager);
		expect(usage.lastTotalInput).toBeNull();
	});

	test("status runtime resets Δ, Σ, and session prefix on /new and session_branch, and ignores superseded flow proxies", async () => {
		const pi = makeFakePi();
		createStatusRuntime().install(pi);
		const widgets = new Map();
		const ui = {
			setWidget(key, content, options) {
				widgets.set(key, { content, options });
			},
		};
		const manager = makeMutableSessionManager("status-1");
		manager.setSessionNameSync("Herd 1: old mission");
		const ctx = { hasUI: true, ui, sessionManager: manager };

		await pi.emit("session_start", {}, ctx);
		await pi.emit(
			"message_end",
			{
				message: {
					role: "assistant",
					usage: { input_tokens: 4000, output_tokens: 500, total_cost: 0.45 },
				},
			},
			ctx,
		);
		expect(widgets.get("herd").content[0]).toContain("Σ: 4.0k × 0.0% → 0.5k [¥𝟬.𝟰𝟱𝟬];");
		expect(widgets.get("herd").content[0]).toContain("Herd 1");

		// Create a flow proxy under status-1 before /new.
		const staleProxy = createBranchManager(manager, { flowId: "fork-1", label: "/inspector.worker" });
		const staleFlowCtx = {
			hasUI: false,
			sessionManager: staleProxy,
			agent: { kind: "main", id: "fork-1" },
		};

		// /new switches the same manager to status-2 with empty history and no session name.
		manager.switchTo("status-2", [], null);
		await pi.emit("session_switch", { type: "session_switch", reason: "new" }, ctx);

		const lineAfterNew = widgets.get("herd").content[0];
		expect(lineAfterNew).toContain("Δ: 0.0k × 0.0% → 0.0k [¥𝟬.𝟬𝟬𝟬];");
		expect(lineAfterNew).toContain("Σ: 0.0k × 0.0% → 0.0k [¥𝟬.𝟬𝟬𝟬];");
		expect(lineAfterNew).not.toContain("Herd 1");

		// A late message_end from session 1's stale flow proxy cannot pollute session 2's status line.
		await pi.emit(
			"message_end",
			{
				message: {
					role: "assistant",
					usage: { input_tokens: 9000, output_tokens: 900, total_cost: 0.99 },
				},
			},
			staleFlowCtx,
		);
		expect(widgets.get("herd").content[0]).toContain("Σ: 0.0k × 0.0% → 0.0k [¥𝟬.𝟬𝟬𝟬];");
	});

	test("BranchManager pins its owner sessionId, rejects writes after session switch, and isolates flowProxies per session", () => {
		const shared = makeMutableSessionManager("s1");
		const tip1 = shared.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }] });

		const proxy1 = createBranchManager(shared, {
			flowId: "fork-1",
			label: "/inspector.worker",
			tail: tip1,
		});
		expect(proxy1.getSessionId()).toBe("s1");
		expect(findBranchManager(shared, "/inspector.worker")).toBe(proxy1);

		// /new switches shared to s2.
		shared.switchTo("s2", []);
		expect(proxy1.getSessionId()).toBe("s1");
		expect(findBranchManager(shared, "/inspector.worker")).toBeNull();
		expect(() => proxy1.appendMessage({ role: "assistant", content: [] })).toThrow(
			/switched to another session/,
		);

		// Session 2 can reuse the same scope label without colliding with Session 1's proxy.
		const tip2 = shared.appendMessage({ role: "user", content: [{ type: "text", text: "new" }] });
		const proxy2 = createBranchManager(shared, {
			flowId: "fork-2",
			label: "/inspector.worker",
			tail: tip2,
		});
		expect(proxy2.getSessionId()).toBe("s2");
		expect(findBranchManager(shared, "/inspector.worker")).toBe(proxy2);
	});

	test("childDisplayFor reads the passed session ledger and clears any mounted tool tray on session switch", () => {
		const ledger1 = createBracketLedger();
		registerFork(ledger1, { forkId: "f1", ownerId: "root", path: "/inspector.s1", fsm: "s1", depth: 0 });
		const ledger2 = createBracketLedger();
		registerFork(ledger2, { forkId: "f2", ownerId: "root", path: "/inspector.s2", fsm: "s2", depth: 0 });
		registerFork(ledger2, { forkId: "f3", ownerId: "f2", path: "/inspector.s2/inspector.sub", fsm: "sub", depth: 1 });

		const manager = makeMutableSessionManager("disp-1");
		class DisplaySession {
			#listeners = new Set();
			constructor() {
				this.sessionManager = manager;
				this.isStreaming = true;
				this.isSessionTransitioning = false;
			}
			subscribe(listener) {
				this.#listeners.add(listener);
				return () => this.#listeners.delete(listener);
			}
			emit(event) {
				for (const listener of [...this.#listeners]) listener(event);
			}
		}
		captureTranscriptSubscriptions(DisplaySession.prototype);
		const root = new DisplaySession();
		root.subscribe(() => {});

		let workingFn = null;
		const widgets = new Map();
		const ui = {
			setWorkingMessage: (fn) => { workingFn = fn; },
			setWidget: (key, content) => {
				if (content === undefined) widgets.delete(key);
				else widgets.set(key, content);
			},
		};
		const tui = {
			signal: (v) => Object.assign(() => v, { set: (n) => { v = n; } }),
			jsx: (kind, props = {}) => ({ kind, props }),
		};

		// Even if forkWiring.ledger points to ledger1, passing ledger2 to request() renders ledger2.
		bindScopeView(createScopes({ forkWiring: { ledger: ledger1 } }));
		const display1 = childDisplayFor(root, ui, { tui });
		display1.request(ledger2, "f3");
		expect(workingFn()).toBe("[Busy: 3, Idle: 0] /inspector.s2 > /inspector.s2/inspector.sub");

		// Mount an active tool in Session 1's tray, then switch to disp-2.
		root.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.mjs" } });
		expect(widgets.has(ACTIVE_TOOLS_WIDGET_KEY)).toBe(true);

		manager.switchTo("disp-2", []);
		childDisplayFor(root, ui, { tui });
		expect(widgets.has(ACTIVE_TOOLS_WIDGET_KEY)).toBe(false);
	});
});
