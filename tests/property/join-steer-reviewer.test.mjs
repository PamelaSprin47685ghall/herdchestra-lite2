// Regression & contract tests for:
// 1. DRY & KISS first-call join short-circuit (`isFirstJoinInTurn` + Station frame tracking)
// 2. Steer short-circuit on `scope_join` without racing ahead of host steer enqueueing
// 3. Reviewer-only non-blocking `scope_join` (`JOIN_REVIEWER_ASYNC`)

import { describe, expect, test } from "bun:test";

import { loadDoc } from "../../src/prompts/index.mjs";
import { createForkRegistry, notifyWaiters } from "../../src/scope/fork-registry.mjs";
import {
	createBracketLedger,
	markReady,
	readyChildren,
	registerFork,
	takeReady,
} from "../../src/scope/ledger-brackets.mjs";
import { allReviewerRecords, isReviewerRecord } from "../../src/scope/roles.mjs";
import { isFirstJoinInTurn } from "../../src/station/domain/fork-join.mjs";
import { createToolCallLedger } from "../../src/station/domain/tool-call-ledger.mjs";
import { executeJoin } from "../../src/station/execute.mjs";
import { finalizeJoinRecord } from "../../src/station/join-controls.mjs";
import { TOOL_INTERRUPT_ABORT_REASON } from "../../src/tools/beat.mjs";
import { waitForReady } from "../../src/tools/join-wait.mjs";
import { jsTicket } from "../../src/tools/js-ticket.mjs";
import { textResult } from "../../src/tools/results.mjs";
import { joinTicket } from "../../src/tools/tickets.mjs";

const E = loadDoc("errors");

function makeJoinHarness({
	ownerId = "root",
	window = 100_000,
	baseTokens = 1_000,
	currentMessage = null,
} = {}) {
	const registry = createForkRegistry();
	const ledger = createBracketLedger();
	const toolCallLedger = createToolCallLedger();
	let rootWaits = 0;
	let turnFirstFrame = undefined;

	const station = {
		state: { epoch: 0, relay: { generation: 0 } },
		ownerId,
		toolCallLedger,
		forkLedgerPort: () => ledger,
		forkWaitPort: () => ({ registry, ledger }),
		forkOwnerId: () => (ownerId === "root" ? null : ownerId),
		forkIdentityPort: () => (ownerId === "root" ? null : { forkId: ownerId }),
		contextWindowTokens: () => window,
		contextMessages: () => [],
		currentContextTokens: () => baseTokens,
		tokensPerCharFor: () => 0.3,
		assistantForToolCall: () => (currentMessage ? { message: currentMessage } : null),
		persist: () => true,
		noteRootWait: (delta) => {
			rootWaits += delta;
		},
		armTurn: () => {
			turnFirstFrame = null;
		},
		resetTurn: () => {
			turnFirstFrame = undefined;
		},
		recordFirstToolFrame: (frameId, { authoritative = false } = {}) => {
			if (turnFirstFrame === undefined) return;
			if (typeof frameId !== "string" || frameId === "") return;
			if (authoritative || turnFirstFrame === null) turnFirstFrame = frameId;
		},
		firstToolFrame: () => (typeof turnFirstFrame === "string" ? turnFirstFrame : null),
		beginJsCall: (_ctx, toolCallId) => {
			station.recordFirstToolFrame(toolCallId);
			return {
				mode: "ROOT_MANUAL",
				tools: ["scope_join", "read"],
				state: {},
				signature: "sig",
			};
		},
		finishJsCall: () => {},
		executeJoin: (toolCallId, params, ctx, frameId) =>
			executeJoin(station, toolCallId, params, ctx, frameId),
		finalizeJoin: (toolCallId, record, _ctx, frameId) =>
			finalizeJoinRecord(station, toolCallId, record, frameId),
	};

	const addFork = (forkId, path, { role, ready = false, record = "done" } = {}) => {
		const name = path.split("/").filter(Boolean).at(-1);
		registerFork(ledger, {
			forkId,
			scopeId: name,
			ownerId,
			depth: 1,
			name,
			path,
			role,
			occam: "SEQ\n  work",
			invariant: "keep scope invariants",
			profession: "You are a worker.",
			budget: { read: 2 },
		});
		if (ready) markReady(ledger, forkId, { record });
	};

	return {
		station,
		registry,
		ledger,
		addFork,
		get rootWaits() {
			return rootWaits;
		},
	};
}

describe("first-call join short-circuit (DRY & KISS)", () => {
	test("isFirstJoinInTurn enforces both inner and outer first-call rules", () => {
		expect(isFirstJoinInTurn({ frameId: "f1", callId: "f1#0" })).toBe(true);
		expect(isFirstJoinInTurn({ frameId: "f1", callId: "f1", callIndex: 0 })).toBe(true);
		expect(isFirstJoinInTurn({ frameId: "f1", callId: "f1#1" })).toBe(false);
		expect(isFirstJoinInTurn({ frameId: "f1", callId: "f1", callIndex: 1 })).toBe(false);
		expect(
			isFirstJoinInTurn({
				frameId: "f2",
				callId: "f2#0",
				messageFirstToolCallId: "f1",
			}),
		).toBe(false);
		expect(
			isFirstJoinInTurn({
				frameId: "f2",
				callId: "f2#0",
				recordedFirstFrameId: "f1",
			}),
		).toBe(false);
		// Authoritative message order overrides fallback frame.
		expect(
			isFirstJoinInTurn({
				frameId: "f1",
				callId: "f1#0",
				messageFirstToolCallId: "f1",
				recordedFirstFrameId: "f2",
			}),
		).toBe(true);
	});

	test("refuses a second inner join inside one js beat without consuming a ready child", async () => {
		const h = makeJoinHarness();
		h.addFork("e1", "/editor.one", { ready: true, record: "ok" });
		h.station.armTurn();

		const res = await jsTicket(
			h.station,
			"frame-1",
			{ code: "await api.read({}); return await api.scope_join();" },
			{},
			null,
			{
				dispatchInnerTool: (name, innerId, args, ctx, sig, frameId) => {
					if (name === "read") return Promise.resolve(textResult("file-content"));
					return joinTicket(h.station, innerId, args, ctx, sig, {}, frameId);
				},
			},
		);

		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain(E["join-not-first-call"]);
		expect(readyChildren(h.ledger, "root")).toEqual(["e1"]);
	});

	test("refuses a second outer js call in the same turn and re-arms on the next turn", async () => {
		const h = makeJoinHarness();
		h.addFork("e1", "/editor.one", { ready: true, record: "ok" });
		h.station.armTurn();

		// First outer call records frame-1.
		h.station.beginJsCall({}, "frame-1");
		const secondOuter = await joinTicket(h.station, "frame-2#0", {}, {}, null, {}, "frame-2");
		expect(secondOuter.isError).toBe(true);
		expect(secondOuter.details.code).toBe("JOIN_NOT_FIRST_CALL");
		expect(readyChildren(h.ledger, "root")).toEqual(["e1"]);

		// Next turn re-arms: join succeeds and consumes e1.
		h.station.armTurn();
		const nextTurn = await joinTicket(h.station, "frame-3#0", {}, {}, null, {}, "frame-3");
		expect(nextTurn.isError).not.toBe(true);
		expect(nextTurn.details.result.scope).toBe("/editor.one");
	});
});

describe("user steer short-circuit on scope_join (no late-steer race)", () => {
	test("pre-aborted soft signal short-circuits joinTicket without consuming a ready child", async () => {
		const h = makeJoinHarness();
		h.addFork("e1", "/editor.one", { ready: true, record: "ok" });

		const ac = new AbortController();
		ac.abort(TOOL_INTERRUPT_ABORT_REASON);

		const res = await joinTicket(h.station, "tc-1#0", {}, {}, ac.signal, {}, "tc-1");
		expect(res.isError).not.toBe(true);
		expect(res.details.code).toBe("JOIN_SHORT_CIRCUITED");
		expect(res.details.shortCircuited).toBe(true);
		expect(readyChildren(h.ledger, "root")).toEqual(["e1"]);
	});

	test("soft steer during parked scope_join yields for async steer enqueueing and cleans up waits", async () => {
		const h = makeJoinHarness();
		h.addFork("e1", "/editor.one", { ready: false });
		h.station.armTurn();

		const ac = new AbortController();
		const steeringQueue = [];
		let parked = false;

		const run = jsTicket(
			h.station,
			"frame-steer",
			{ code: "return await api.scope_join();" },
			{},
			ac.signal,
			{
				dispatchInnerTool: (name, innerId, args, ctx, sig, frameId) => {
					parked = true;
					return joinTicket(h.station, innerId, args, ctx, sig, {}, frameId);
				},
			},
		);

		// Wait until scope_join is parked, then simulate host steer:
		// abort fires synchronously while the steer message lands in a microtask.
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(parked).toBe(true);
		expect(h.rootWaits).toBe(1);

		ac.abort(TOOL_INTERRUPT_ABORT_REASON);
		Promise.resolve().then(() => {
			steeringQueue.push({ role: "user", content: "change of plans" });
		});

		const res = await run;
		// By the time jsTicket returns to the host loop, the steer MUST already
		// be queued and rootWaits MUST be restored.
		expect(steeringQueue.length).toBe(1);
		expect(h.rootWaits).toBe(0);
		expect(res.isError).not.toBe(true);
		expect(res.details.code).toBe("JOIN_SHORT_CIRCUITED");
		expect(res.details.shortCircuited).toBe(true);
		expect(res.content[0].text).toContain(E["join-short-circuited"]);
	});

	test("explicit abort during parked scope_join still returns JS_INTERRUPTED", async () => {
		const h = makeJoinHarness();
		h.addFork("e1", "/editor.one", { ready: false });
		h.station.armTurn();

		const ac = new AbortController();
		const run = jsTicket(
			h.station,
			"frame-explicit",
			{ code: "return await api.scope_join();" },
			{},
			ac.signal,
			{
				dispatchInnerTool: (_name, innerId, args, ctx, sig, frameId) =>
					joinTicket(h.station, innerId, args, ctx, sig, {}, frameId),
			},
		);

		await new Promise((resolve) => setTimeout(resolve, 10));
		ac.abort(new Error("Interrupted by user"));

		const res = await run;
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("JS_INTERRUPTED");
	});
});

describe("reviewer-only non-blocking scope_join (JOIN_REVIEWER_ASYNC)", () => {
	test("role helpers accurately classify reviewer records", () => {
		expect(isReviewerRecord({ path: "/reviewer.alice" })).toBe(true);
		expect(isReviewerRecord({ path: "/inspector.a/reviewer.b" })).toBe(true);
		expect(isReviewerRecord({ role: "reviewer" })).toBe(true);
		expect(isReviewerRecord({ path: "/editor.eve" })).toBe(false);
		expect(allReviewerRecords([])).toBe(false);
		expect(allReviewerRecords([{ path: "/reviewer.alice" }])).toBe(true);
		expect(allReviewerRecords([{ path: "/reviewer.alice" }, { path: "/editor.eve" }])).toBe(false);
	});

	test("returns immediately with craftsmanship English copy when waiting only on running reviewer(s)", async () => {
		const h = makeJoinHarness();
		h.addFork("r1", "/reviewer.alice", { ready: false });
		h.station.armTurn();

		const res = await joinTicket(h.station, "tc-r1#0", {}, {}, null, {}, "tc-r1");
		expect(res.isError).not.toBe(true);
		expect(res.details.code).toBe("JOIN_REVIEWER_ASYNC");
		expect(res.details.reviewerOnly).toBe(true);
		expect(res.details.result).toEqual({
			scope: "/reviewer.alice",
			role: "reviewer",
			failed: false,
			reason: null,
			record: E["join-reviewer-async"],
			note: "JOIN_REVIEWER_ASYNC: reviewer still running; no record was joined.",
			unreceived: ["/reviewer.alice"],
			persisted: false,
		});
		expect(res.content[0].text).toBe(E["join-reviewer-async"]);
		expect(res.content[0].text).toContain("asynchronous");
		expect(res.content[0].text).toContain("lack of craftsmanship");
		// Never entered the parked wait path.
		expect(h.rootWaits).toBe(0);
	});

	test("api.scope_join inside js receives a ScopeJoinResult object on JOIN_REVIEWER_ASYNC", async () => {
		const h = makeJoinHarness();
		h.addFork("r1", "/inspector.ecs/reviewer.verify", { ready: false });
		h.station.armTurn();

		const res = await jsTicket(
			h.station,
			"frame-r1",
			{ code: "const r = await api.scope_join({}); return { scope: r.scope, record: r.record };" },
			{},
			null,
			{
				dispatchInnerTool: (_name, innerId, args, ctx, sig, frameId) =>
					joinTicket(h.station, innerId, args, ctx, sig, {}, frameId),
			},
		);

		expect(res.isError).not.toBe(true);
		expect(res.details.code).toBe("JOIN_REVIEWER_ASYNC");
		expect(res.details.reviewerOnly).toBe(true);
		expect(res.details.result.scope).toBe("/inspector.ecs/reviewer.verify");
		expect(res.details.result.record).toBe(E["join-reviewer-async"]);
		expect(res.content[0].text).toContain("/inspector.ecs/reviewer.verify");
		expect(res.content[0].text).toContain("lack of craftsmanship");
		expect(res.content[0].text).not.toEndWith("\n{}");
	});

	test("joinTicket still returns ScopeJoinResult when waitForReady exits with JOIN_REVIEWER_ASYNC", async () => {
		const h = makeJoinHarness();
		h.addFork("r1", "/reviewer.alice", { ready: false });
		h.addFork("e1", "/editor.bob", { ready: false });
		h.station.armTurn();

		const run = joinTicket(h.station, "tc-wait-r#0", {}, {}, null, {}, "tc-wait-r");
		expect(h.rootWaits).toBe(1);

		// Simulate editor finishing and being consumed while the waiter wakes up
		// with only the running reviewer left open.
		markReady(h.ledger, "e1", { record: "edit done" });
		const taken = takeReady(h.ledger, { ownerId: "root" });
		expect(taken.ok).toBe(true);
		expect(taken.fork.forkId).toBe("e1");
		notifyWaiters(h.registry);

		const res = await run;
		expect(res.isError).not.toBe(true);
		expect(res.details.code).toBe("JOIN_REVIEWER_ASYNC");
		expect(res.details.reviewerOnly).toBe(true);
		expect(res.details.result).toEqual({
			scope: "/reviewer.alice",
			role: "reviewer",
			failed: false,
			reason: null,
			record: E["join-reviewer-async"],
			note: "JOIN_REVIEWER_ASYNC: reviewer still running; no record was joined.",
			unreceived: ["/reviewer.alice"],
			persisted: false,
		});
		expect(h.rootWaits).toBe(0);
	});

	test("still returns the reviewer record immediately when the reviewer is already ready", async () => {
		const h = makeJoinHarness();
		h.addFork("r1", "/reviewer.alice", { role: "reviewer", ready: true, record: "all checks passed" });
		h.station.armTurn();

		const res = await joinTicket(h.station, "tc-r2#0", {}, {}, null, {}, "tc-r2");
		expect(res.isError).not.toBe(true);
		expect(res.details.result.scope).toBe("/reviewer.alice");
		expect(res.details.result.role).toBe("reviewer");
		expect(res.details.result.record).toBe("all checks passed");
	});

	test("still returns JOIN_CONTEXT_EXCEEDED when a ready reviewer cannot fit the window", async () => {
		const h = makeJoinHarness({ window: 100, baseTokens: 99 });
		h.addFork("r1", "/reviewer.alice", { ready: true, record: "x".repeat(500) });
		h.station.armTurn();

		const res = await joinTicket(h.station, "tc-r3#0", {}, {}, null, {}, "tc-r3");
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("JOIN_CONTEXT_EXCEEDED");
	});

	test("craftsmanship: undefined behaves exactly as absent", async () => {
		const h = makeJoinHarness();
		h.addFork("r1", "/reviewer.alice", { ready: false });
		h.station.armTurn();

		const res = await joinTicket(
			h.station,
			"tc-flag-undefined",
			{ craftsmanship: undefined },
			{},
			null,
			{},
			"tc-flag-undefined",
		);
		expect(res.isError).not.toBe(true);
		expect(res.details.code).toBe("JOIN_REVIEWER_ASYNC");
		expect(res.details.reviewerOnly).toBe(true);
		expect(h.rootWaits).toBe(0);
	});

	for (const craftsmanship of [false, true]) {
		test(`craftsmanship: ${craftsmanship} opts into blocking for a reviewer`, async () => {
			const h = makeJoinHarness();
			h.addFork("r1", "/reviewer.alice", { ready: false, record: "all checks passed" });
			h.station.armTurn();

			const run = joinTicket(
				h.station,
				`tc-flag-${craftsmanship}`,
				{ craftsmanship },
				{},
				null,
				{},
				`tc-flag-${craftsmanship}`,
			);
			expect(h.rootWaits).toBe(1);

			markReady(h.ledger, "r1", { record: "all checks passed" });
			notifyWaiters(h.registry);

			const res = await run;
			expect(res.isError).not.toBe(true);
			expect(res.details.code).toBeUndefined();
			expect(res.details.result.role).toBe("reviewer");
			expect(res.details.result.record).toBe("all checks passed");
			expect(h.rootWaits).toBe(0);
		});
	}

	test("still parks normally when a non-reviewer sibling is also running, and exits with JOIN_REVIEWER_ASYNC if only reviewer remains", async () => {
		const h = makeJoinHarness();
		h.addFork("r1", "/reviewer.alice", { ready: false });
		h.addFork("e1", "/editor.bob", { ready: false });

		const w1 = waitForReady(h.registry, h.ledger, { ownerId: "root" });
		const w2 = waitForReady(h.registry, h.ledger, { ownerId: "root" });

		markReady(h.ledger, "e1", { record: "edit done" });
		notifyWaiters(h.registry);

		const [r1, r2] = await Promise.all([w1, w2]);
		const okRes = [r1, r2].find((r) => r.ok);
		const reviewerRes = [r1, r2].find((r) => !r.ok);
		expect(okRes.fork.forkId).toBe("e1");
		expect(reviewerRes.code).toBe("JOIN_REVIEWER_ASYNC");
	});

	test("returns NO_UNRECEIVED_WORK (not JOIN_REVIEWER_ASYNC) when no children exist", async () => {
		const h = makeJoinHarness();
		h.station.armTurn();

		const res = await joinTicket(h.station, "tc-empty#0", {}, {}, null, {}, "tc-empty");
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("NO_UNRECEIVED_WORK");
	});
});

describe("accepted scope_return vs concurrent steer race in jsTicket", () => {
	test("soft steer racing an already-accepted scope_return(stopLoop) does not flip isError to true", async () => {
		const h = makeJoinHarness();
		h.station.beginJsCall = () => ({ tools: ["scope_return"], state: {} });
		const ac = new AbortController();

		const res = await jsTicket(
			h.station,
			"frame-ret-race",
			{ code: 'const r = await api.scope_return({ dafny: "assert ok;" }); await new Promise(() => {}); return r;' },
			{},
			ac.signal,
			{
				dispatchInnerTool: () => {
					// Simulate a broadcast soft steer arriving right as scope_return settles.
					setTimeout(() => ac.abort(TOOL_INTERRUPT_ABORT_REASON), 0);
					return Promise.resolve(
						textResult("scope_return processed.", {
							stopLoop: true,
							result: { sealed: true, scope: "/editor.one" },
						}),
					);
				},
			},
		);

		expect(res.isError).not.toBe(true);
		expect(res.details.stopLoop).toBe(true);
		expect(res.details.result).toEqual({ sealed: true, scope: "/editor.one" });
	});

	test("explicit user abort after scope_return still surfaces JS_INTERRUPTED", async () => {
		const h = makeJoinHarness();
		h.station.beginJsCall = () => ({ tools: ["scope_return"], state: {} });
		const ac = new AbortController();

		const res = await jsTicket(
			h.station,
			"frame-ret-explicit",
			{ code: 'const r = await api.scope_return({ dafny: "assert ok;" }); await new Promise(() => {}); return r;' },
			{},
			ac.signal,
			{
				dispatchInnerTool: () => {
					setTimeout(() => ac.abort(new Error("Interrupted by user")), 0);
					return Promise.resolve(
						textResult("scope_return processed.", {
							stopLoop: true,
							result: { sealed: true, scope: "/editor.one" },
						}),
					);
				},
			},
		);

		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("JS_INTERRUPTED");
	});
});
