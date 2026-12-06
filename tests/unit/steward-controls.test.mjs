import { test } from "node:test";
import assert from "node:assert/strict";
import { stewardFlight } from "../../src/steward/flight.mjs";
import { executeStewardControl as call, endsScopeTurn, isStewardControl } from "../../src/steward/controls.mjs";

const unlimited = { kind: "unlimited" };
const own = () => ({ ...stewardFlight(), role: () => "steward" });
const child = () => ({ role: () => "worker", status: () => ({ phase: "worker" }) });

test("todo sync and break transition the same Steward without invoking a ticket", async () => {
  const s = own();
  assert.equal((await call("todo", { mode: "sync", role: "steward", task: "inspect", budget: unlimited }, s, {})).details.result.mode, "sync");
  assert.equal(s.status().phase, "investigate");
  assert.equal((await call("todo", { mode: "async", task: "nested" }, s, {})).details.code, "DISPATCH_OUTSIDE_ONLY");
  const done = await call("break", { report: "ready for implementation" }, s, {});
  assert.equal(done.details.result.mode, "dispatch");
  assert.equal(done.details.result.report, "ready for implementation");
  assert.equal(s.status().phase, "dispatch");
});

test("async todo goes to dispatch and worker break only delivers its report", async () => {
  const calls = [];
  const tickets = {
    dispatch: opts => { calls.push(["dispatch", opts]); return { started: true }; },
    deliver: text => { calls.push(["deliver", text]); return { completed: true }; },
  };
  const args = { mode: "async", role: "qa", path: "/feature/test", task: "tests", budget: { kind: "turns", turns: 19 } };
  assert.deepEqual(await call("todo", args, own(), tickets), { started: true });
  assert.equal((await call("todo", args, child(), tickets)).details.code, "DISPATCH_OUTSIDE_ONLY");
  assert.deepEqual(await call("break", { report: "passed" }, child(), tickets), { completed: true });
  assert.deepEqual(calls, [["dispatch", { task: "tests", path: "/feature/test", turns: 19 }], ["deliver", "passed"]]);
  assert.equal(endsScopeTurn("break"), true);
  assert.equal(endsScopeTurn("continue"), false);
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
  assert.deepEqual(tools.map(t => t.name), ["js", "todo", "break"]);
  const todo = tools.find(t => t.name === "todo");
  const brk = tools.find(t => t.name === "break");
  assert.match(todo.description, /pipeline stages, not a task-type menu[\s\S]*1\) sync steward for thorough pre-branch reconnaissance[\s\S]*2\) async qa[\s\S]*3\) sync devops/);
  assert.match(brk.description, /never push unfinished investigation into DevOps[\s\S]*dispatch async QA TDD RED todo\(s\) before opening sync DevOps GREEN/);
  assert.deepEqual(todo.parameters.required, ["mode", "role", "task", "budget"]);
  assert.match(todo.parameters.properties.path.description, /Ignored for sync.*Required for async QA:.*\/parser\/tests.*not a filename/);
  assert.equal(todo.parameters.properties.path.pattern, undefined);
  assert.equal(todo.parameters.properties.path.maxLength, undefined);
  const devopsCall = await todo.execute("turn-1", { mode: "sync", role: "devops", task: "inspect parser/parser.go", budget: unlimited });
  assert.deepEqual(devopsCall.details.result, { mode: "sync", role: "devops", sameSession: true });
  assert.match(devopsCall.content[0].text, /Entered sync DevOps in this same session[\s\S]*Do NOT re-read unchanged files/);
  assert.doesNotMatch(devopsCall.content[0].text, /inspect parser\/parser\.go/);
  assert.equal(receipts[0].callId, "turn-1");
  const breakCall = await brk.execute("turn-2", { report: "long handoff summary" });
  assert.match(breakCall.content[0].text, /Scope exited in this same session/);
  assert.doesNotMatch(breakCall.content[0].text, /long handoff summary/);
});

test("plain paths and typed allowances are enforced, while DevOps is synchronous", async () => {
  const seen = [];
  const s = { ...own(), setAllowance: value => seen.push(value) };
  const async = { mode: "async", role: "qa", task: "test", path: "/parser/tests", budget: unlimited };
  const syncError = await call("todo", { mode: "sync", role: "qa", task: "inspect", path: "/parser/recon", budget: unlimited }, s, {});
  assert.equal(syncError.details.code, "INVALID_TODO");
  assert.match(syncError.content[0].text, /use role steward or devops/);
  for (const path of [undefined, "/root", "/reviewer.test", "/parser//tests", "/parser/../tests", "parser/tests", "/parser/test_parser.py", "/parser".repeat(36)]) {
    const result = await call("todo", { ...async, path }, s, {});
    assert.equal(result.details.code, "INVALID_TODO");
    assert.match(result.content[0].text, /job label like \/parser\/tests, not a filename/);
  }
  assert.equal((await call("todo", { ...async, budget: { kind: "turns", turns: -1 } }, s, {})).details.code, "INVALID_BUDGET");
  assert.equal((await call("todo", { mode: "sync", role: "devops", task: "implement", path: "parser/parser.go", budget: { kind: "turns", turns: 21 } }, s, {})).isError, undefined);
  assert.equal(s.status().phase, "develop");
  assert.deepEqual(seen, [21]);
  assert.equal(s.stop({ completeGoal: true }).action, "nudge");
  assert.equal((await call("break", {}, s, {})).details.result.mode, "dispatch");
});

test("a stale continue attempt cannot exit or replenish a scope", async () => {
  const s = own();
  s.investigate();
  assert.equal(isStewardControl("continue"), false);
  assert.equal((await call("continue", { report: "old call", turns: 200 }, s, {})).details.code, "UNKNOWN_CONTROL");
  assert.equal(s.status().phase, "investigate");
});
