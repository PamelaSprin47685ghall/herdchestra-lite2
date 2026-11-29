/**
 * Tests for scope_join refusing to run when it is not the first tool call in
 * a turn.
 */

import { describe, test, expect } from "bun:test";
import { handleJoinCall } from "../src/station/join-controls.mjs";
import { createBracketLedger, markReady, registerFork } from "../src/scope/ledger-brackets.mjs";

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

describe("scope_join ordering check", () => {
	test("join as first tool call succeeds", () => {
		const ledger = ledgerWithReady("child1");
		const messages = [
			{ role: "assistant", content: [{ type: "toolCall", id: "call1", name: "scope_join", arguments: {} }] },
		];
		const station = stationFor(ledger, messages);
		const result = handleJoinCall(station, joinCall("call1", "call1"));
		expect(result.isError).not.toBe(true);
	});

	test("join as second tool call in same message fails", () => {
		const ledger = ledgerWithReady("child1");
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call1", name: "bash", arguments: { command: "echo hi" } },
					{ type: "toolCall", id: "call2", name: "scope_join", arguments: {} },
				],
			},
		];
		const station = stationFor(ledger, messages);
		const result = handleJoinCall(station, joinCall("call2", "call2"));
		expect(result.isError).toBe(true);
		expect(result.details?.code).toBe("JOIN_NOT_FIRST_CALL");
		const text = result.content?.[0]?.text ?? "";
		expect(text).toContain("does nothing when it is not the first tool call");
	});

	test("join via js as first inner call in first tool succeeds", () => {
		const ledger = ledgerWithReady("child1");
		const messages = [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "js1", name: "js", arguments: { code: "api.scope_join()" } }],
			},
		];
		const station = stationFor(ledger, messages);
		const result = handleJoinCall(station, joinCall("js1#0", "js1"));
		expect(result.isError).not.toBe(true);
	});

	test("join via js as second inner call in first tool fails", () => {
		const ledger = ledgerWithReady("child1");
		const messages = [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "js1", name: "js", arguments: { code: "api.read(...); api.scope_join()" } }],
			},
		];
		const station = stationFor(ledger, messages);
		const result = handleJoinCall(station, joinCall("js1#1", "js1"));
		expect(result.isError).toBe(true);
		expect(result.details?.code).toBe("JOIN_NOT_FIRST_CALL");
	});

	test("join in second js tool fails", () => {
		const ledger = ledgerWithReady("child1");
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "js1", name: "js", arguments: { code: "api.read(...)" } },
					{ type: "toolCall", id: "js2", name: "js", arguments: { code: "api.scope_join()" } },
				],
			},
		];
		const station = stationFor(ledger, messages);
		const result = handleJoinCall(station, joinCall("js2#0", "js2"));
		expect(result.isError).toBe(true);
		expect(result.details?.code).toBe("JOIN_NOT_FIRST_CALL");
	});

	test("join as first after a first tool that is not join still fails", () => {
		const ledger = ledgerWithReady("child1");
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "js1", name: "js", arguments: { code: "api.read(...)" } },
					{ type: "toolCall", id: "join1", name: "scope_join", arguments: {} },
				],
			},
		];
		const station = stationFor(ledger, messages);
		const result = handleJoinCall(station, joinCall("join1", "join1"));
		expect(result.isError).toBe(true);
		expect(result.details?.code).toBe("JOIN_NOT_FIRST_CALL");
	});
});
