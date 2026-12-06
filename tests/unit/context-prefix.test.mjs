import { test } from "node:test";
import assert from "node:assert/strict";
import { commitSkillReceipt } from "../../host-omp/src/host/hack-context.mjs";
import { installContextPreparation, splitRequestHistory } from "../../host-omp/src/host/context-preparation.mjs";

const user = { role: "user", content: "work", timestamp: 1 };

function probe(mode, timestamp) {
  return {
    role: "user", timestamp, herdSkill: true, capSig: mode,
    content: [{ type: "text", text: "mode: " + mode }],
  };
}

test("same-turn mode changes append receipts without rewriting previous requests", () => {
  const journal = [{ type: "message", message: user }];
  const manager = {
    getBranch: () => journal,
    appendMessage: message => journal.push({ type: "message", message }),
  };
  const live = [user];
  const session = { sessionManager: manager, agent: {
    state: { messages: live },
    addBeforeModelCallHook: () => () => {},
  } };
  const dispose = installContextPreparation(session, {
    station: { prepareRequest: () => null }, ctx: { sessionManager: manager },
  });

  let last = [];
  for (const [i, mode] of ["INVESTIGATE", "STEWARD", "DEVOPS", "NATIVE", "STEWARD"].entries()) {
    const next = commitSkillReceipt(manager, [...live, probe(mode, i + 2)], session);
    assert.deepEqual(next.slice(0, last.length), last);
    assert.equal(next.length, i + 2);
    assert.deepEqual(next, live);
    assert.deepEqual(next, journal.map(entry => entry.message));
    const retry = commitSkillReceipt(manager, [...live, probe(mode, i + 20)], session);
    assert.deepEqual(retry, next, "same-mode retry should reuse the exact receipt");
    last = next;
  }
  dispose();
});

test("a valid live tool frame not yet mirrored in Agent history defers the context rewrite", () => {
  const call = {
    role: "assistant", stopReason: "toolUse", timestamp: 2,
    content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "f.go" } }],
  };
  const result = {
    role: "toolResult", toolCallId: "read-1", toolName: "read", timestamp: 3,
    content: [{ type: "text", text: "source witness" }],
  };
  const live = [user, call, result];
  assert.equal(splitRequestHistory(live, [user]).frameInFlight, true);
  assert.equal(splitRequestHistory(live, [user, call]).frameInFlight, true);
  assert.deepEqual(splitRequestHistory(live, live).prefix, live);

  for (const stopReason of ["aborted", "error"]) {
    const dead = [{ ...call, stopReason }, result];
    const split = splitRequestHistory([user, ...dead], [user]);
    assert.equal(split.frameInFlight, false);
    assert.deepEqual(split.recovered, dead);
  }
});
