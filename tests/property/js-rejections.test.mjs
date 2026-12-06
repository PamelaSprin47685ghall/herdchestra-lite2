import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import { createForkRegistry, notifyWaiters } from "../../src/scope/fork-registry.mjs";
import {
	createBracketLedger,
	markReady,
	readyChildren,
	registerFork,
} from "../../src/scope/ledger-brackets.mjs";
import { createToolCallLedger } from "../../src/station/domain/tool-call-ledger.mjs";
import { executeJoin } from "../../src/station/execute.mjs";
import { finalizeJoinRecord } from "../../src/station/join-controls.mjs";
import { jsTicket } from "../../src/tools/js-ticket.mjs";
import { joinTicket } from "../../src/tools/tickets.mjs";

const station = {
	beginJsCall: () => ({ tools: ["read"] }),
	finishJsCall() {},
};

test.each([
	["a direct tool promise", 'api.read({ path: "missing.ts" })'],
	["a chained .then() promise", 'api.read({ path: "missing.ts" }).then((x) => x)'],
	["an async IIFE promise", '(async () => await api.read({ path: "missing.ts" }))()'],
	["an async-map batch", 'Promise.all(inputs.paths.map(async (path) => await api.read({ path })))'],
])("keeps a dropped rejection from %s inside the js tool", async (_name, read) => {
	const { promise: pending, reject } = Promise.withResolvers();
	const host = { dispatchInnerTool: () => pending };
	const result = await jsTicket(station, "failed", {
		inputs: { paths: ["missing.ts"] },
		code: `await Promise.all([${read}, api.bash({ command: "git status" })])`,
	}, {}, null, host);

	expect(result.details.code).toBe("JS_UNCAUGHT");
	expect(result.content[0].text).toContain("api.bash is not a function");
	expect(result.details.innerCalls.map((call) => call.name)).toEqual(["read"]);

	reject(new Error("Path 'missing.ts' not found"));
	await setImmediate();
	const next = await jsTicket(station, "next", { code: "40 + 2" }, {}, null, host);
	expect(next.isError).not.toBe(true);
	expect(next.content[0].text).toContain("42");
});

test("keeps a dropped Promise.reject or .then throw inside the js tool", async () => {
	const result = await jsTicket(station, "vm-reject", {
		code: `
			Promise.reject(new Error("bare reject"));
			Promise.resolve(1).then(() => { throw new Error("microtask throw"); });
			return api.bash();
		`,
	}, {}, null, {});
	expect(result.details.code).toBe("JS_UNCAUGHT");
	await setImmediate();
});

test("still reports a rejection when the script awaits a batch", async () => {
	const host = {
		dispatchInnerTool: async () => {
			throw new Error("Path 'missing.ts' not found");
		},
	};
	const result = await jsTicket(station, "awaited", {
		code: 'await Promise.all([api.read({ path: "missing.ts" })])',
	}, {}, null, host);

	expect(result.details.code).toBe("JS_UNCAUGHT");
	expect(result.content[0].text).toContain("Path 'missing.ts' not found");
	expect(result.details.innerCalls[0]).toMatchObject({ name: "read", isError: true });
});

function makeJoinFixture({ ready = true, record = "line1\nline2 findings" } = {}) {
	const registry = createForkRegistry();
	const ledger = createBracketLedger();
	const toolCallLedger = createToolCallLedger();
	let turnFirstFrame = null;
	registerFork(ledger, {
		forkId: "child-1",
		scopeId: "inspector.stack",
		ownerId: "root",
		depth: 1,
		path: "/inspector.stack",
		role: "inspector",
		occam: "SEQ\n  read stack",
		invariant: "preserve stack findings",
		profession: "You are a stack inspector.",
		budget: { read: 4 },
	});
	if (ready) markReady(ledger, "child-1", { record });
	const joinStation = {
		state: { epoch: 0, relay: { generation: 0 } },
		toolCallLedger,
		forkLedgerPort: () => ledger,
		forkWaitPort: () => ({ registry, ledger }),
		forkOwnerId: () => null,
		forkIdentityPort: () => null,
		contextWindowTokens: () => 200_000,
		contextMessages: () => [],
		currentContextTokens: () => 1_000,
		tokensPerCharFor: () => 0.3,
		assistantForToolCall: () => null,
		persist: () => true,
		recordFirstToolFrame: (frameId, { authoritative = false } = {}) => {
			if (turnFirstFrame === undefined) return;
			if (typeof frameId !== "string" || frameId === "") return;
			if (authoritative || turnFirstFrame === null) turnFirstFrame = frameId;
		},
		firstToolFrame: () => (typeof turnFirstFrame === "string" ? turnFirstFrame : null),
		beginJsCall: (_ctx, callId) => {
			joinStation.recordFirstToolFrame(callId);
			return {
				mode: "ROOT_MANUAL",
				tools: ["scope_join", "scope_fork", "read"],
				state: {},
				signature: "sig",
			};
		},
		finishJsCall: () => {},
		executeJoin: (toolCallId, params, ctx, frameId) =>
			executeJoin(joinStation, toolCallId, params, ctx, frameId),
		finalizeJoin: (toolCallId, rec, _ctx, frameId) =>
			finalizeJoinRecord(joinStation, toolCallId, rec, frameId),
	};
	const host = {
		dispatchInnerTool: (name, innerId, args, ctx, sig, frameId) => {
			if (name === "scope_join") {
				return joinTicket(joinStation, innerId, args, ctx, sig, {}, frameId);
			}
			return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
		},
	};
	return { registry, ledger, joinStation, host };
}

describe("scope_join non-drop safeguard (Option A)", () => {
	test("auto-preserves full record when script projects only scope/role metadata", async () => {
		const { ledger, host, joinStation } = makeJoinFixture({
			ready: true,
			record: "CRITICAL STACK INVARIANT:\nFrame.start + len_stack_slots",
		});
		const res = await jsTicket(
			joinStation,
			"frame-proj",
			{
				code: "const rec = await api.scope_join(); return { scope: rec.scope, role: rec.role };",
			},
			{},
			null,
			host,
		);
		expect(res.isError).not.toBe(true);
		expect(readyChildren(ledger, "root")).toEqual([]);
		expect(res.content[0].text).toContain("AUTO-PRESERVED scope_join RESULT");
		expect(res.content[0].text).toContain("CRITICAL STACK INVARIANT:");
		expect(res.content[0].text).toContain("Frame.start + len_stack_slots");
	});

	test("auto-preserves full record when a later error aborts the script", async () => {
		const { ledger, host, joinStation } = makeJoinFixture({
			ready: true,
			record: "Must not vanish on error",
		});
		const res = await jsTicket(
			joinStation,
			"frame-err",
			{
				code: "const rec = await api.scope_join(); api.bash({ command: 'pwd' }); return rec;",
			},
			{},
			null,
			host,
		);
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("JS_UNCAUGHT");
		expect(readyChildren(ledger, "root")).toEqual([]);
		expect(res.content[0].text).toContain("AUTO-PRESERVED scope_join RESULT");
		expect(res.content[0].text).toContain("Must not vanish on error");
	});

	test("auto-preserves synchronously taken ready record even if caller omitted await", async () => {
		const { ledger, host, joinStation } = makeJoinFixture({
			ready: true,
			record: "Unawaited join record",
		});
		const res = await jsTicket(
			joinStation,
			"frame-unawaited-ready",
			{ code: 'api.scope_join(); return "ok";' },
			{},
			null,
			host,
		);
		expect(res.isError).not.toBe(true);
		expect(readyChildren(ledger, "root")).toEqual([]);
		expect(res.content[0].text).toContain("AUTO-PRESERVED scope_join RESULT");
		expect(res.content[0].text).toContain("Unawaited join record");
	});

	test("aborts parked scope_join when script exits early so late child completion cannot be stolen", async () => {
		const { registry, ledger, host, joinStation } = makeJoinFixture({
			ready: false,
			record: "Must stay READY for next join",
		});
		const res = await jsTicket(
			joinStation,
			"frame-unawaited-running",
			{ code: 'api.scope_join(); return "moved on";' },
			{},
			null,
			host,
		);
		expect(res.isError).not.toBe(true);
		expect(res.content[0].text).toContain("moved on");
		expect(res.content[0].text).not.toContain("AUTO-PRESERVED");

		markReady(ledger, "child-1", { record: "Must stay READY for next join" });
		notifyWaiters(registry);
		await setImmediate();
		// Child must remain READY and unconsumed because the zombie waiter was aborted.
		expect(readyChildren(ledger, "root")).toEqual(["child-1"]);
	});

	test("does not duplicate when script returns the multiline scope_join result intact", async () => {
		const { host, joinStation } = makeJoinFixture({
			ready: true,
			record: "line1\nline2\nline3",
		});
		const res = await jsTicket(
			joinStation,
			"frame-ok",
			{ code: "const rec = await api.scope_join(); return rec;" },
			{},
			null,
			host,
		);
		expect(res.isError).not.toBe(true);
		expect(res.content[0].text).not.toContain("AUTO-PRESERVED");
		expect(res.content[0].text).toContain("line1");
		expect(res.content[0].text).toContain("line3");
	});
});

describe("api.read non-drop safeguard in jsTicket", () => {
	const readStation = {
		beginJsCall: () => ({ tools: ["read", "break"] }),
		finishJsCall() {},
	};
	const files = {
		"parser/parser.go": "package parser\nfunc ParseExpr() {}\n",
		"parser/token.go": "package parser\ntype Token int\n",
	};
	const readHost = {
		dispatchInnerTool: (name, _id, args) => {
			if (name === "read") {
				const body = files[args?.path];
				if (!body) return Promise.resolve({ isError: true, content: [{ type: "text", text: "ENOENT" }] });
				return Promise.resolve({ content: [{ type: "text", text: body }] });
			}
			if (name === "break") {
				return Promise.resolve({
					content: [{ type: "text", text: "Scope exited." }],
					details: { result: { mode: "dispatch" } },
				});
			}
			return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
		},
	};

	test("auto-preserves api.read content when script ends with return await api.break(...)", async () => {
		const res = await jsTicket(
			readStation,
			"read-then-break",
			{ code: 'await api.read({ path: "parser/parser.go" }); return await api.break({ report: "ready" });' },
			{},
			null,
			readHost,
		);
		expect(res.isError).not.toBe(true);
		expect(res.content[0].text).toContain("AUTO-PRESERVED read RESULT (parser/parser.go)");
		expect(res.content[0].text).toContain("func ParseExpr() {}");
	});

	test("auto-preserves earlier api.read when script returns only the last read or a summary", async () => {
		const res = await jsTicket(
			readStation,
			"two-reads-one-return",
			{ code: 'await api.read({ path: "parser/parser.go" }); return await api.read({ path: "parser/token.go" });' },
			{},
			null,
			readHost,
		);
		expect(res.isError).not.toBe(true);
		expect(res.content[0].text).toContain("type Token int");
		expect(res.content[0].text).toContain("AUTO-PRESERVED read RESULT (parser/parser.go)");
		expect(res.content[0].text).not.toContain("AUTO-PRESERVED read RESULT (parser/token.go)");
	});

	test("auto-preserves settled api.read when a subsequent call in the same script throws", async () => {
		const res = await jsTicket(
			readStation,
			"read-then-throw",
			{ code: 'await api.read({ path: "parser/parser.go" }); await api.read({ path: "missing.go" });' },
			{},
			null,
			readHost,
		);
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("AUTO-PRESERVED read RESULT (parser/parser.go)");
		expect(res.content[0].text).toContain("func ParseExpr() {}");
	});

	test("labels implicit multi-read outputs by path without duplicating as AUTO-PRESERVED", async () => {
		const res = await jsTicket(
			readStation,
			"implicit-multi-read",
			{ code: 'await api.read({ path: "parser/parser.go" }); await api.read({ path: "parser/token.go" });' },
			{},
			null,
			readHost,
		);
		expect(res.isError).not.toBe(true);
		expect(res.content[0].text).toContain("[read parser/parser.go]");
		expect(res.content[0].text).toContain("[read parser/token.go]");
		expect(res.content[0].text).not.toContain("AUTO-PRESERVED");
	});
});
