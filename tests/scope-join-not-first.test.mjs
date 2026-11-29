/**
 * Tests for scope_join accepting any position in a turn or js script once a
 * ready child exists, and for per-turn probe projection freezing (`turnProjection`).
 */

import { describe, test, expect } from "bun:test";
import { handleJoinCall } from "../src/station/join-controls.mjs";
import { createBracketLedger, markReady, registerFork } from "../src/scope/ledger-brackets.mjs";
import { SessionStation } from "../src/station/station.mjs";
import { projectCapabilities } from "../src/station/domain/capabilities.mjs";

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

describe("scope_join has no positional restriction", () => {
	test("join as first tool call succeeds", () => {
		const ledger = ledgerWithReady("child1");
		const messages = [
			{ role: "assistant", content: [{ type: "toolCall", id: "call1", name: "scope_join", arguments: {} }] },
		];
		const station = stationFor(ledger, messages);
		const result = handleJoinCall(station, joinCall("call1", "call1"));
		expect(result.isError).not.toBe(true);
	});

	test("join after an earlier call in the same js script succeeds", () => {
		const ledger = ledgerWithReady("child1");
		const messages = [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "js1", name: "js", arguments: { code: "await api.read(...); await api.scope_join()" } }],
			},
		];
		const station = stationFor(ledger, messages);
		const result = handleJoinCall(station, joinCall("js1#1", "js1"));
		expect(result.isError).not.toBe(true);
		expect(result.details?.result?.record).toBe("child done");
	});

	test("join in a second concurrent js beat of the same assistant message succeeds", () => {
		const ledger = ledgerWithReady("child1");
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "js1", name: "js", arguments: { code: "await api.read(...)" } },
					{ type: "toolCall", id: "js2", name: "js", arguments: { code: "await api.scope_join()" } },
				],
			},
		];
		const station = stationFor(ledger, messages);
		const result = handleJoinCall(station, joinCall("js2#0", "js2"));
		expect(result.isError).not.toBe(true);
		expect(result.details?.result?.record).toBe("child done");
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
