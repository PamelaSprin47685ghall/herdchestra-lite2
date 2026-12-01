import { describe, expect, test } from "bun:test";
import { createTools } from "../../src/tools/catalog.mjs";
import { createForkWiring } from "../../src/wiring/fork-wiring.mjs";
import { createBracketLedger, registerFork, markReady, requestAbandon } from "../../src/scope/ledger-brackets.mjs";
import { createToolCallLedger } from "../../src/station/domain/tool-call-ledger.mjs";
import { deliverAgentSteer } from "../../host-omp/src/host/tickets/steer.mjs";

function setup({ send = async (session, text) => session.push(text) } = {}) {
	const ledger = createBracketLedger();
	const root = [];
	const ports = {};
	const station = {
		state: { brackets: ledger },
		toolCallLedger: createToolCallLedger(),
		bindForkPorts(next) { Object.assign(ports, next); },
		forkLedgerPort: () => ledger,
		forkOwnerId: () => null,
		forkBroadcaster: (sender, text) => ports.broadcastPort(sender, text),
		persist: () => true,
	};
	const wiring = createForkWiring({}, { spawn: async (spec, childPorts) => { station.children.set(spec.forkId, childPorts); } });
	station.children = new Map();
	wiring.bind(station, { ownerSession: root, sendSteer: send, createSession() {} });
	const tool = createTools({ stationFor: () => station, tickets: {} }).find((item) => item.name === "scope_broadcast");
	const fork = (id, path) => {
		expect(registerFork(ledger, { forkId: id, ownerId: "root", depth: 0, path, occam: "work", invariant: "keep broadcast isolated", profession: "tester", budget: {} }).ok).toBe(true);
		ports.childSpawnPort()({ forkId: id, path });
		return station.children.get(id);
	};
	return { ledger, root, station, tool, fork };
}

const call = (env, id, assumption) => env.tool.execute(id, { assumption }, null, undefined, {});

describe("scope broadcast", () => {
	test("discards a queued broadcast when child session creation fails", async () => {
		const ledger = createBracketLedger();
		const root = [];
		const ports = {};
		let rejectCreation;
		const creation = new Promise((_resolve, reject) => { rejectCreation = reject; });
		let completed;
		const done = new Promise((resolve) => { completed = resolve; });
		const station = {
			state: { brackets: ledger },
			toolCallLedger: createToolCallLedger(),
			bindForkPorts(next) { Object.assign(ports, next); },
			forkLedgerPort: () => ledger,
			forkOwnerId: () => null,
			forkBroadcaster: (sender, text) => ports.broadcastPort(sender, text),
			persist: () => { completed(); return true; },
		};
		const wiring = createForkWiring();
		wiring.bind(station, { ownerSession: root, createSession: () => creation, sendSteer: async (session, text) => session.push(text) });
		expect(registerFork(ledger, { forkId: "failed", ownerId: "root", depth: 0, path: "/inspector.failed", occam: "work", invariant: "keep order", profession: "tester", budget: {} }).ok).toBe(true);
		ports.childSpawnPort()({ forkId: "failed", path: "/inspector.failed", receipt: "birth" });
		const broadcast = ports.broadcastPort("/", "first");
		const first = await broadcast;
		expect(first.queued).toEqual(["/inspector.failed"]);
		rejectCreation(new Error("creation failed"));
		await done;
		const second = await ports.broadcastPort("/", "second");
		expect(second.queued).toEqual([]);
		expect(second.delivered).toEqual(["/"]);
		expect(root).toEqual(["first", "second"]);
	});

	test("queues broadcasts until the child birth prompt starts", async () => {
		const ledger = createBracketLedger();
		const root = [];
		const ports = {};
		let create;
		const creation = new Promise((resolve) => { create = resolve; });
		let received;
		const receipt = new Promise((resolve) => { received = resolve; });
		let finish;
		const finished = new Promise((resolve) => { finish = resolve; });
		const events = [];
		const station = {
			state: { brackets: ledger },
			toolCallLedger: createToolCallLedger(),
			bindForkPorts(next) { Object.assign(ports, next); },
			forkLedgerPort: () => ledger,
			forkOwnerId: () => null,
			forkBroadcaster: (sender, text) => ports.broadcastPort(sender, text),
			persist: () => true,
		};
		const wiring = createForkWiring();
		wiring.bind(station, {
			ownerSession: root,
			createSession: () => creation,
			sendSteer: async (session, text) => {
				if (session !== root) { events.push(text); received(); }
			},
		});
		expect(registerFork(ledger, { forkId: "f", ownerId: "root", depth: 0, path: "/inspector.child", occam: "work", invariant: "keep order", profession: "tester", budget: {} }).ok).toBe(true);
		ports.childSpawnPort()({ forkId: "f", path: "/inspector.child", receipt: "birth" });
		const tool = createTools({ stationFor: () => station, tickets: {} }).find((item) => item.name === "scope_broadcast");
		const result = await tool.execute("before-birth", { assumption: "insight" }, null, undefined, {});
		expect(result.details.result.queued).toEqual(["/inspector.child"]);
		create({ ok: true, session: { prompt(text) { events.push(text); return finished; } } });
		await receipt;
		expect(events).toEqual(["birth", "[broadcast from /] insight"]);
		markReady(ledger, "f", { ok: true, record: "done" });
		finish();
	});

	test("host sends agent-attributed steers", async () => {
		const calls = [];
		await deliverAgentSteer({ sendUserMessage: (...args) => calls.push(args) }, "finding");
		expect(calls).toEqual([["finding", { deliverAs: "steer", attribution: "agent" }]]);
	});

	test("rejects a direct call when the capability is absent", async () => {
		const env = setup();
		env.station.peekProjection = () => ({ tools: ["scope_return"] });
		const result = await call(env, "denied", "finding");
		expect(result.isError).toBe(true);
		expect(result.details.code).toBe("TOOL_UNAVAILABLE");
		expect(env.root).toEqual([]);
	});

	test("waits for other recipients before steering the sender", async () => {
		let release;
		let started;
		const blocker = new Promise((resolve) => { release = resolve; });
		const begun = new Promise((resolve) => { started = resolve; });
		const order = [];
		const env = setup({ send: async (session, text) => {
			if (session !== env.root) { started(); await blocker; }
			order.push(session === env.root ? "root" : "child");
			session.push(text);
		} });
		env.fork("a", "/inspector.a").activateBroadcast([]);
		const delivery = call(env, "ordering", "fact");
		await begun;
		expect(order).toEqual([]);
		release();
		await delivery;
		expect(order).toEqual(["child", "root"]);
	});
	test("delivers to root and running children, excludes finished scopes, and isolates conversations", async () => {
		const a = setup();
		const b = setup();
		const child = [];
		const finished = [];
		a.fork("a", "/inspector.a").activateBroadcast(child);
		a.fork("done", "/editor.done").activateBroadcast(finished);
		markReady(a.ledger, "done", { ok: true, record: "done" });
		const result = await call(a, "one", "important finding");
		expect(a.root).toEqual(["[broadcast from /] important finding"]);
		expect(child).toEqual(a.root);
		expect(finished).toEqual([]);
		expect(b.root).toEqual([]);
		expect(result.details.result.delivered.sort()).toEqual(["/", "/inspector.a"]);
	});

	test("queues for children that are starting, and drains in FIFO order", async () => {
		const env = setup();
		const child = env.fork("a", "/inspector.a");
		const first = await call(env, "one", "first");
		const second = await call(env, "two", "second");
		expect(first.details.result.queued).toEqual(["/inspector.a"]);
		expect(second.details.result.queued).toEqual(["/inspector.a"]);
		const delivered = [];
		let finish;
		const drained = new Promise((resolve) => { finish = resolve; });
		const receiver = { push(text) { delivered.push(text); if (delivered.length === 2) finish(); } };
		child.activateBroadcast(receiver);
		await drained;
		expect(delivered).toEqual(["[broadcast from /] first", "[broadcast from /] second"]);
	});

	test("rejects empty assumptions and concurrent retries do not duplicate delivery", async () => {
		const env = setup();
		const bad = await call(env, "bad", "   ");
		expect(bad.isError).toBe(true);
		const [one, two] = await Promise.all([call(env, "same", "fact"), call(env, "same", "fact")]);
		expect(one.details.result).toEqual(two.details.result);
		expect(env.root).toEqual(["[broadcast from /] fact"]);
	});

	test("reports individual delivery failures without dropping other recipients", async () => {
		const root = [];
		const env = setup({ send: async (session, text) => {
			if (session === root) throw new Error("blocked");
			session.push(text);
		} });
		env.fork("a", "/inspector.a").activateBroadcast(root);
		const result = await call(env, "failure", "fact");
		expect(env.root).toEqual(["[broadcast from /] fact"]);
		expect(result.details.result.failed).toEqual([{ scope: "/inspector.a", error: "blocked" }]);
	});

	test("excludes abandoning scopes, blocks late chained delivery after markReady, and clears child queues on close", async () => {
		const ledger = createBracketLedger();
		const root = [];
		const cleared = [];
		const ports = {};
		let releaseFirst;
		const firstBlocked = new Promise((resolve) => { releaseFirst = resolve; });
		let firstEntered;
		const entered = new Promise((resolve) => { firstEntered = resolve; });
		const received = { active: [], abandoning: [] };
		const station = {
			state: { brackets: ledger },
			toolCallLedger: createToolCallLedger(),
			bindForkPorts(next) { Object.assign(ports, next); },
			forkLedgerPort: () => ledger,
			forkOwnerId: () => null,
			forkBroadcaster: (sender, text) => ports.broadcastPort(sender, text),
			persist: () => true,
		};
		const children = new Map();
		const wiring = createForkWiring({}, {
			spawn: async (spec, childPorts) => { children.set(spec.forkId, childPorts); },
		});
		wiring.bind(station, {
			ownerSession: root,
			createSession() {},
			clearChildQueues: (session) => cleared.push(session),
			sendSteer: async (session, text) => {
				if (session === root) { root.push(text); return; }
				if (session === received.active) {
					if (received.active.length === 0) {
						received.active.push(text);
						firstEntered();
						await firstBlocked;
						return;
					}
					received.active.push(text);
					return;
				}
				session.push(text);
			},
		});
		registerFork(ledger, { forkId: "active", ownerId: "root", depth: 0, path: "/editor.active", occam: "work", invariant: "no zombie steer", profession: "tester", budget: {} });
		registerFork(ledger, { forkId: "dying", ownerId: "root", depth: 0, path: "/editor.dying", occam: "work", invariant: "no steer when abandoning", profession: "tester", budget: {} });
		ports.childSpawnPort()({ forkId: "active", path: "/editor.active" });
		ports.childSpawnPort()({ forkId: "dying", path: "/editor.dying" });
		children.get("active").activateBroadcast(received.active);
		children.get("dying").activateBroadcast(received.abandoning);
		requestAbandon(ledger, "dying", { by: "/", reason: "superseded" });

		const first = ports.broadcastPort("/", "msg-1");
		await entered;
		// Queue a second broadcast while the first is still in flight on `active`,
		// then mark `active` ready BEFORE releasing the first delivery.
		const second = ports.broadcastPort("/", "msg-2");
		markReady(ledger, "active", { ok: true, record: "done" });
		releaseFirst();

		const [res1, res2] = await Promise.all([first, second]);
		// Abandoning scope is skipped from broadcast targets completely.
		expect(received.abandoning).toEqual([]);
		expect(res1.delivered).not.toContain("/editor.dying");
		// Second chained broadcast must not be delivered after markReady.
		expect(received.active).toEqual(["msg-1"]);
		expect(res2.failed).toContainEqual({ scope: "/editor.active", error: "Scope closed before delivery." });

		// Closing the mailbox clears any stranded host queues on that child session.
		children.get("active").closeBroadcast();
		expect(cleared).toEqual([received.active]);
	});
});
