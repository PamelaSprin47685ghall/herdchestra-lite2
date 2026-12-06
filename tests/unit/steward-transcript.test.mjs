import { test } from "node:test";
import assert from "node:assert/strict";
import { withoutParkedGoal } from "../../src/steward/transcript.mjs";

test("parked goal attempt is absent from the model while audit messages stay unchanged", () => {
  const history = [
    { role: "user", content: "do the work" },
    { role: "assistant", content: [
      { type: "toolCall", id: "read", name: "read" },
      { type: "toolCall", id: "park", name: "goal" },
    ] },
    { role: "toolResult", toolCallId: "read", content: "real read" },
    { role: "toolResult", toolCallId: "park", details: { stewardPark: true } },
  ];
  const filtered = withoutParkedGoal(history);
  assert.equal(filtered.length, 3);
  assert.equal(history[1].content.length, 2);
  assert.deepEqual(filtered[1].content.map(t => t.id), ["read"]);
  assert.equal(filtered[2].toolCallId, "read");
});

test("hidden JS-only Goal park disappears as a complete tool frame", () => {
  const history = [
    { role: "assistant", content: [{ type: "thinking", thinking: "done?" }, { type: "toolCall", id: "park", name: "js" }] },
    { role: "toolResult", toolCallId: "park", content: "parked" },
  ];
  assert.deepEqual(withoutParkedGoal(history, new Set(["park"])), []);
});
