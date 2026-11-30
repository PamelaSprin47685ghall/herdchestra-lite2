import { describe, expect, test } from "bun:test";
import { createTools } from "../../src/tools/catalog.mjs";
import { createForkWiring } from "../../src/wiring/fork-wiring.mjs";
import { createBracketLedger, registerFork, markReady } from "../../src/scope/ledger-brackets.mjs";
import { createToolCallLedger } from "../../src/station/domain/tool-call-ledger.mjs";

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
		expect(registerFork(ledger, { forkId: id, ownerId: "root", depth: 0, path, occam: "work", profession: "tester", budget: {} }).ok).toBe(true);
		ports.childSpawnPort()({ forkId: id, path });
		return station.children.get(id);
	};
	return { ledger, root, station, tool, fork };
}

const call = (env, id, assumption) => env.tool.execute(id, { assumption }, null, undefined, {});

describe("scope broadcast", () => {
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
		child.activateBroadcast(delivered);
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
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
});
