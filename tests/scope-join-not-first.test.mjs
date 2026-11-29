/**
 * Tests for scope_join first-call admission and per-turn probe projection
 * freezing (`turnProjection`).
 */

import { describe, test, expect } from "bun:test";
import { handleJoinCall } from "../src/station/join-controls.mjs";
import { createBracketLedger, markReady, registerFork } from "../src/scope/ledger-brackets.mjs";
import { SessionStation } from "../src/station/station.mjs";
import { projectCapabilities } from "../src/station/domain/capabilities.mjs";
import { executeJoin } from "../src/station/execute.mjs";
import { createProcessedLedger } from "../src/station/processed-ledger.mjs";
import { createForkWiring } from "../src/wiring/fork-wiring.mjs";
import { joinTicket } from "../src/tools/tickets.mjs";
import { jsTicket } from "../src/tools/js-ticket.mjs";

function ledgerWithReady(id, record = "child done") {
	const ledger = createBracketLedger();
	registerFork(ledger, {
		forkId: id,
		ownerId: "root",
		levelKey: "root|0|0",
		fsm: "work",
		depth: 0,
	});
	markReady(ledger, id, { ok: true, record });
	return ledger;
}

function stationFor(ledger, messages = []) {
	return {
		state: { relay: { generation: 0, fullFlow: false } },
		forkLedgerPort: () => ledger,
		forkIdentityPort: () => null,
		forkOwnerId: () => "root",
		contextMessages: () => messages,
		currentContextTokens: () => 0,
		tokensPerCharFor: () => 1,
		childOutcomePort: () => null,
		usage: { lastUsageModelKey: null },
		assistantForToolCall: (toolCallId) => {
			for (let index = 0; index < messages.length; index += 1) {
				const message = messages[index];
				if (message.role !== "assistant") continue;
				const calls = message.content?.filter((b) => b.type === "toolCall") ?? [];
				if (calls.some((c) => c.id === toolCallId)) {
					return { messages, index, message };
				}
			}
			return null;
		},
	};
}

function joinCall(id, frameId = null) {
	return { id, frameId, name: "scope_join", arguments: {} };
}

describe("scope_join first-tool-call restriction", () => {
	function message(...calls) {
		return [{ role: "assistant", content: calls.map(([id, name]) => ({ type: "toolCall", id, name, arguments: {} })) }];
	}

	function rejected(ledger, result) {
		expect(result.isError).toBe(true);
		expect(result.details?.code).toBe("JOIN_NOT_FIRST_CALL");
		expect(result.content[0].text).toContain("The tool scope_join does nothing when it is not the first tool call in a turn.");
		expect(ledger.forks.child1.status).toBe("ready");
	}

	test("a native first call receives the child", () => {
		const ledger = ledgerWithReady("child1");
		const result = handleJoinCall(stationFor(ledger, message(["call1", "scope_join"])), joinCall("call1", "call1"));
		expect(result.details?.result?.record).toBe("child done");
	});

	test("a native second call is rejected without taking the child", () => {
		const ledger = ledgerWithReady("child1");
		const station = stationFor(ledger, message(["call1", "scope_join"], ["call2", "scope_join"]));
		rejected(ledger, handleJoinCall(station, joinCall("call2", "call2")));
	});

	test("the first inner call of the first js tool receives the child", () => {
		const ledger = ledgerWithReady("child1");
		const station = stationFor(ledger, message(["js1", "js"]));
		expect(handleJoinCall(station, joinCall("js1#0", "js1")).details?.result?.record).toBe("child done");
	});

	test("a later inner call is rejected without taking the child", () => {
		const ledger = ledgerWithReady("child1");
		const station = stationFor(ledger, message(["js1", "js"]));
		rejected(ledger, handleJoinCall(station, joinCall("js1#1", "js1")));
	});

	test("a join in the second concurrent js tool is rejected", () => {
		const ledger = ledgerWithReady("child1");
		const station = stationFor(ledger, message(["js1", "js"], ["js2", "js"]));
		rejected(ledger, handleJoinCall(station, joinCall("js2#0", "js2")));
	});

	test("a native join after another tool is rejected", () => {
		const ledger = ledgerWithReady("child1");
		const station = stationFor(ledger, message(["read1", "read"], ["join1", "scope_join"]));
		rejected(ledger, handleJoinCall(station, joinCall("join1", "join1")));
	});

	test("a later inner call is rejected even if the assistant message is missing", () => {
		const ledger = ledgerWithReady("child1");
		rejected(ledger, handleJoinCall(stationFor(ledger), joinCall("js1#1", "js1")));
	});

	test("later outer frames are rejected when the assistant message is missing", () => {
		const ledger = ledgerWithReady("child1");
		const station = stationFor(ledger);
		station.projectionFor = () => ({ mode: "SUBSCOPE", tools: ["scope_join"], signature: "test", state: {} });
		station.noteOuterToolFrame = SessionStation.prototype.noteOuterToolFrame;
		station.isNonFirstOuterToolFrame = SessionStation.prototype.isNonFirstOuterToolFrame;
		SessionStation.prototype.freezeTurnProjection.call(station, station.projectionFor());
		SessionStation.prototype.beginJsCall.call(station, {}, "js1");
		SessionStation.prototype.beginJsCall.call(station, {}, "js2");
		rejected(ledger, handleJoinCall(station, joinCall("js2#0", "js2")));
	});

	test("a new request resets the first frame without allowing a later join", () => {
		const ledger = ledgerWithReady("child1");
		const station = stationFor(ledger);
		station.projectionFor = () => ({ mode: "SUBSCOPE", tools: ["scope_join"], signature: "test", state: {} });
		station.noteOuterToolFrame = SessionStation.prototype.noteOuterToolFrame;
		station.isNonFirstOuterToolFrame = SessionStation.prototype.isNonFirstOuterToolFrame;
		SessionStation.prototype.freezeTurnProjection.call(station, station.projectionFor());
		SessionStation.prototype.beginJsCall.call(station, {}, "req1_fork");
		SessionStation.prototype.freezeTurnProjection.call(station, station.projectionFor());
		SessionStation.prototype.beginJsCall.call(station, {}, "req2_join");
		SessionStation.prototype.beginJsCall.call(station, {}, "req2_js2");
		rejected(ledger, handleJoinCall(station, joinCall("req2_js2#0", "req2_js2")));
		expect(handleJoinCall(station, joinCall("req2_join#0", "req2_join")).details?.result?.record).toBe("child done");
	});

	test("two consecutive awaits do not park on the second child", async () => {
		const ledger = ledgerWithReady("child1");
		registerFork(ledger, { forkId: "child2", ownerId: "root", levelKey: "root|0|0", fsm: "work", depth: 0 });
		const station = stationFor(ledger, message(["js1", "js"]));
		const wiring = createForkWiring();
		station.processed = createProcessedLedger();
		station.forkWaitPort = () => ({ registry: wiring.registry, ledger });
		station.persist = () => true;
		station.executeJoin = (id, params, ctx, frameId) => executeJoin(station, id, params, ctx, frameId);
		station.beginJsCall = () => ({ tools: ["scope_join"], state: {} });
		station.finishJsCall = () => {};
		const host = { dispatchInnerTool: (_name, id, args, ctx, signal, frameId) => joinTicket(station, id, args, ctx, signal, {}, frameId) };
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 500);
		try {
			const result = await jsTicket(station, "js1", { code: "await api.scope_join(); try { await api.scope_join(); } catch (error) { return error.code; }" }, {}, controller.signal, host);
			expect(result.isError).not.toBe(true);
			expect(result.content[0].text).toContain("JOIN_NOT_FIRST_CALL");
			expect(ledger.forks.child1.status).toBe("joined");
			expect(ledger.forks.child2.status).toBe("running");
		} finally {
			clearTimeout(timer);
		}
	});
});

describe("beginJsCall honors the turn's probe projection", () => {
	function makeProjectionStub(initialSnapshot) {
		let snap = initialSnapshot;
		const stub = {
			turnProjection: null,
			projection: { lastCapKeys: [], lastDirMeta: null },
			baseline: {
				lastSeenDir: new Map(),
				pendingDirSeen: null,
				lastDirSeq: -1,
				lastPendingDirSeq: -1,
			},
			state: { features: { chinese: "on" }, relay: { canStop: false, goal: false } },
			capabilitySnapshot: () => snap,
			setSnapshot: (next) => {
				snap = next;
			},
			projectionState() {
				return this.projection;
			},
			baselineState() {
				return this.baseline;
			},
			forkOwnerId: () => "child-1",
			projectionFor(ctx) {
				return SessionStation.prototype.projectionFor.call(this, ctx);
			},
			freezeTurnProjection(projection) {
				return SessionStation.prototype.freezeTurnProjection.call(this, projection);
			},
			resetTurnProjection() {
				return SessionStation.prototype.resetTurnProjection.call(this);
			},
			skillReceipt(ctx) {
				return SessionStation.prototype.skillReceipt.call(this, ctx);
			},
			beginJsCall(ctx) {
				return SessionStation.prototype.beginJsCall.call(this, ctx);
			},
		};
		return stub;
	}

	test("keeps promised tools like edit when the assistant frame pushes context over midpoint mid-turn, while keeping state live", () => {
		const stub = makeProjectionStub({
			isChild: true,
			role: "editor",
			selfPath: "/editor.worker",
			hostToolNames: ["read", "edit"],
			remaining: { edit: "5/5", read: "4/4" },
			unreceived: 0,
			contextOverHalf: false,
			abandoned: null,
			_currentDir: {},
			_dirSeq: 0,
		});

		// 1. Probe generated at prepareRequest: contextOverHalf is false -> edit is promised.
		const receipt = stub.skillReceipt({});
		expect(receipt.capKeys).toContain("edit");

		// 2. Assistant frame lands with a large payload -> contextOverHalf flips true, and unreceived changes.
		stub.setSnapshot({
			isChild: true,
			role: "editor",
			selfPath: "/editor.worker",
			hostToolNames: ["read", "edit"],
			remaining: { edit: "5/5", read: "4/4" },
			unreceived: 2,
			contextOverHalf: true,
			abandoned: null,
			_currentDir: {},
			_dirSeq: 0,
		});

		// 3. beginJsCall still binds `edit` (honoring this turn's probe), while `state.unreceived` is live!
		const bound = stub.beginJsCall({});
		expect(bound.mode).toBe("SUBSCOPE");
		expect(bound.tools).toContain("edit");
		expect(bound.state.unreceived).toBe(2);

		// 4. Next turn's skillReceipt re-projects with contextOverHalf=true and freezes CONTEXT_LIMIT.
		const nextReceipt = stub.skillReceipt({});
		expect(nextReceipt.capKeys).toEqual(["scope_return"]);
		expect(stub.beginJsCall({}).mode).toBe("CONTEXT_LIMIT");
	});

	test("ABANDONED external interrupt overrides the frozen turn projection immediately", () => {
		const stub = makeProjectionStub({
			isChild: true,
			role: "editor",
			selfPath: "/editor.worker",
			hostToolNames: ["read", "edit"],
			remaining: { edit: "5/5" },
			unreceived: 0,
			contextOverHalf: false,
			abandoned: null,
			_currentDir: {},
			_dirSeq: 0,
		});
		stub.skillReceipt({});
		stub.setSnapshot({
			isChild: true,
			role: "editor",
			selfPath: "/editor.worker",
			hostToolNames: ["read", "edit"],
			remaining: { edit: "5/5" },
			unreceived: 0,
			contextOverHalf: false,
			abandoned: { by: "/", reason: "cancelled" },
			_currentDir: {},
			_dirSeq: 0,
		});
		const bound = stub.beginJsCall({});
		expect(bound.mode).toBe("ABANDONED");
		expect(bound.tools).toEqual(["scope_return"]);
	});
});
