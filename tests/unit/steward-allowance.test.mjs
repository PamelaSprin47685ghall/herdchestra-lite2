import { test } from "node:test";
import assert from "node:assert/strict";
import { scopeAllowance, PANHANDLE_ADVICE } from "../../src/steward/allowance.mjs";

test("panhandle permits the call, and only successful compaction grants the requested refill", () => {
  const a = scopeAllowance(2);
  assert.deepEqual(a.charge(1), { accepted: true, panhandle: false });
  assert.deepEqual(a.charge(2), { accepted: true, panhandle: true });
  assert.deepEqual(a.snapshot(), { remaining: 0, panhandled: 1 });
  assert.equal(a.stage("frame1", 8), true);
  assert.equal(a.stage("frame2", 7), false);
  assert.equal(a.settle("unrelated", true), false);
  assert.equal(a.settle("frame1", false), false);
  assert.deepEqual(a.snapshot(), { remaining: 0, panhandled: 1 });
  assert.equal(a.stage("frame2", 7), true);
  assert.equal(a.settle("frame2", true), true);
  assert.deepEqual(a.snapshot(), { remaining: 7, panhandled: 1 });
  assert.match(PANHANDLE_ADVICE, /done, break; otherwise continue/);
});
