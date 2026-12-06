import { test } from "node:test";
import assert from "node:assert/strict";
import { stewardFlight } from "../../src/steward/flight.mjs";

test("one Steward session, no ready report or Goal completion can interrupt investigation", () => {
  const s = stewardFlight();
  assert.equal(s.investigate(), true);
  assert.equal(s.investigate(), false);
  assert.equal(s.stop().action, "nudge");
  assert.equal(s.stop({ completeGoal: true, readyCount: 1 }).action, "nudge");
  assert.equal(s.claimWake(true), false);
  assert.equal(s.resumeDispatch(), false);
  assert.equal(s.breakInvestigation(), true);
  assert.equal(s.stop({ readyCount: 1 }).action, "drain");
});

test("completion before park is ready work, not a lost wake or a Goal completion", () => {
  const s = stewardFlight();
  assert.deepEqual(s.stop({ completeGoal: true, readyCount: 1 }), { action: "drain" });
  assert.deepEqual(s.stop({ completeGoal: true }), {
    action: "complete-goal", forwardGoalCompletion: true,
  });
});

test("completion after park wakes once", () => {
  const s = stewardFlight();
  assert.deepEqual(s.stop({ completeGoal: true, goalActive: true, runningCount: 2 }), {
    action: "park", forwardGoalCompletion: false,
  });
  assert.equal(s.claimWake(false), false);
  assert.equal(s.claimWake(true), true);
  assert.equal(s.claimWake(true), false);
  assert.equal(s.resumeDispatch(), true);
  assert.equal(s.status().wakePending, false);
  assert.equal(s.stop({ goalActive: true }).action, "nudge");
  assert.equal(s.stop().action, "stop");
});

test("after a wake Steward can park again and the next completion wakes it", () => {
  const s = stewardFlight();
  assert.equal(s.stop({ goalActive: true, runningCount: 2 }).action, "park");
  assert.equal(s.claimWake(true), true);
  assert.equal(s.resumeDispatch(), true);
  assert.equal(s.stop({ goalActive: true, runningCount: 1 }).action, "park");
  assert.equal(s.claimWake(true), true);
});
