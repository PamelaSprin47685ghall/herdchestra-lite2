import { test } from "node:test";
import assert from "node:assert/strict";
import { stewardFlight } from "../../src/steward/flight.mjs";
import { executeStewardControl as call, endsScopeTurn, isStewardControl } from "../../src/steward/controls.mjs";

const own = () => ({ ...stewardFlight(), role: () => "steward" });
const child = () => ({ role: () => "worker", status: () => ({ phase: "worker" }) });

test("todo sync and break transition the same Steward without invoking a ticket", async () => {
  const s = own();
  assert.equal((await call("todo", { mode: "sync", task: "inspect" }, s, {})).details.result.mode, "sync");
  assert.equal(s.status().phase, "investigate");
  assert.equal((await call("todo", { mode: "async", task: "nested" }, s, {})).details.code, "DISPATCH_OUTSIDE_ONLY");
  assert.equal((await call("break", {}, s, {})).details.result.mode, "dispatch");
  assert.equal(s.status().phase, "dispatch");
});

test("continue forwards requested budget to compaction, not to an advance grant", async () => {
  const s = own();
  s.investigate();
  const compact = ({ report, turns }) => {
    assert.equal(s.status().allowance, null);
    assert.deepEqual({ report, turns }, { report: "what matters", turns: 23 });
    throw new Error("could not compact");
  };
  assert.equal((await call("continue", { report: "what matters", turns: 23 }, s, { compact })).isError, true);
  assert.equal(s.status().allowance, null);
  assert.equal(s.status().phase, "investigate");
  assert.equal((await call("continue", { report: "what matters", turns: 0 }, s, { compact })).details.code, "INVALID_CONTINUE");
});

test("async todo goes to dispatch and worker break only delivers its report", async () => {
  const calls = [];
  const tickets = {
    dispatch: opts => { calls.push(["dispatch", opts]); return { started: true }; },
    deliver: text => { calls.push(["deliver", text]); return { completed: true }; },
  };
  const args = { mode: "async", task: "tests", name: "test" };
  assert.deepEqual(await call("todo", args, own(), tickets), { started: true });
  assert.equal((await call("todo", args, child(), tickets)).details.code, "DISPATCH_OUTSIDE_ONLY");
  assert.deepEqual(await call("break", { report: "passed" }, child(), tickets), { completed: true });
  assert.deepEqual(calls, [["dispatch", args], ["deliver", "passed"]]);
  assert.equal(endsScopeTurn("break"), true);
  assert.equal(endsScopeTurn("continue"), true);
  assert.equal(endsScopeTurn("todo"), false);
  assert.equal(isStewardControl("todo"), true);
  assert.equal(isStewardControl("scope_join"), false);
});

test("the 14.0 native catalog has one todo, no checklist or legacy scope tools", async () => {
  const { createTools } = await import("../../src/tools/catalog.mjs");
  const station = own();
  const receipts = [];
  const tools = createTools({
    stationFor: () => station,
    stewardControl: (s, name, args, frame) => {
      receipts.push(frame);
      return call(name, args, s, {});
    },
  });
  assert.deepEqual(tools.map(t => t.name), ["js", "todo", "break", "continue"]);
  const todo = tools.find(t => t.name === "todo");
  assert.deepEqual(todo.parameters.required, ["mode", "task"]);
  assert.deepEqual((await todo.execute("turn-1", { mode: "sync", task: "inspect" })).details.result,
    { mode: "sync", task: "inspect" });
  assert.equal(receipts[0].callId, "turn-1");
});
