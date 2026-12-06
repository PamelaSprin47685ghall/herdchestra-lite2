import { test } from "node:test";
import assert from "node:assert/strict";
import { scopeAllowance, PANHANDLE_ADVICE } from "../../src/steward/allowance.mjs";

test("overage is soft; only a new scope resets its local allowance", () => {
  const a = scopeAllowance(2);
  assert.deepEqual(a.charge(1), { accepted: true, panhandle: false });
  assert.deepEqual(a.charge(2), { accepted: true, panhandle: true });
  assert.deepEqual(a.snapshot(), { remaining: 0, panhandled: 1 });
  assert.equal(a.stage, undefined);
  assert.equal(a.settle, undefined);
  assert.match(PANHANDLE_ADVICE, /use break/);
  assert.doesNotMatch(PANHANDLE_ADVICE, /continue/);
  a.reset(7);
  assert.deepEqual(a.snapshot(), { remaining: 7, panhandled: 0 });
});
