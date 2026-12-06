import { test } from "node:test";
import assert from "node:assert/strict";
import { stewardFlight } from "../../src/steward/flight.mjs";

test("one Steward, same sync mode through continue, no report injection", () => {
  const s = stewardFlight();
  assert.equal(s.start("implementation"), true);
  assert.equal(s.start("tests"), true);
  assert.equal(s.investigate(), true);
  assert.equal(s.start("nested"), false);
  assert.equal(s.stop().action, "nudge");
  assert.equal(s.stop({ completeGoal: true }).action, "nudge");
  assert.deepEqual(s.complete("tests", "done"), { wake: false, accepted: true });
  assert.deepEqual(s.harvest(), []);
  assert.equal(s.renewed(5), true);
  assert.equal(s.status().allowance, 5);
  assert.equal(s.renewed(0), false);
  assert.equal(s.status().phase, "investigate");
  assert.equal(s.breakInvestigation(), true);
  assert.deepEqual(s.harvest(), [{ id: "tests", report: "done" }]);
  assert.equal(s.status().running, 1);
});

test("completion before park is ready work, not a lost wake or a Goal completion", () => {
  const s = stewardFlight();
  s.start("tests");
  s.complete("tests", "red reproducer");
  assert.deepEqual(s.stop({ completeGoal: true }), { action: "drain" });
  assert.equal(s.harvest().length, 1);
  assert.deepEqual(s.stop({ completeGoal: true }), {
    action: "complete-goal", forwardGoalCompletion: true,
  });
});

test("completion after park wakes once; duplicate delivery is ignored", () => {
  const s = stewardFlight();
  s.start("a");
  s.start("b");
  assert.deepEqual(s.stop({ completeGoal: true, goalActive: true }), {
    action: "park", forwardGoalCompletion: false,
  });
  assert.equal(s.complete("b", "first").wake, true);
  assert.equal(s.complete("a", "second").wake, false);
  assert.equal(s.complete("a", "duplicate").accepted, false);
  assert.deepEqual(s.harvest().map(({ id }) => id), ["b", "a"]);
  assert.equal(s.status().wakePending, false);
  assert.equal(s.stop({ goalActive: true }).action, "nudge");
  assert.equal(s.stop().action, "stop");
});

test("after a wake Steward can park again and the next completion wakes it", () => {
  const s = stewardFlight();
  s.start("a");
  s.start("b");
  assert.equal(s.stop({ goalActive: true }).action, "park");
  assert.equal(s.complete("a", "ready").wake, true);
  assert.equal(s.harvest().length, 1);
  assert.equal(s.stop({ goalActive: true }).action, "park");
  assert.equal(s.complete("b", "ready").wake, true);
});
