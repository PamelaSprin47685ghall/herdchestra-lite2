import { test } from "node:test";
import assert from "node:assert/strict";
import { activate } from "../../host-omp/src/main.mjs";
import { createBracketLedger, markReady, registerFork } from "../../src/scope/ledger-brackets.mjs";
import { executeWrappedGoalTool } from "../../host-omp/src/host/tickets/goal.mjs";

function wireFakeHost() {
  const handlers = new Map(), tools = new Map(), commands = new Set(), wakes = [];
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name) { commands.add(name); },
    sendUserMessage(text) { wakes.push(text); return Promise.resolve(); },
    getSession() { return null; },
  };
  return { pi, tools, commands, wakes };
}

function context() {
  const entries = [];
  const manager = {
    getSessionId: () => "v14-fake",
    getLeafId: () => null,
    getBranch: () => entries,
    buildSessionContext: () => ({ messages: [] }),
    appendCustomEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
      return null;
    },
  };
  return { sessionManager: manager, agentMessages: [], abort() {} };
}

test("actual host activation for the preview drives one native/JS Steward session", async () => {
  const host = wireFakeHost(), ctx = context();
  const { engine } = await activate(host.pi, {});
  assert.deepEqual([...host.tools.keys()], ["js", "todo", "break"]);
  assert.equal(host.commands.has("herd-goal"), false);
  const station = engine.station(ctx);
  assert.equal(station.stewardMode(), "native");
  assert.equal(station.prepareRequest(ctx, null, { prefix: [], pending: [] }), null);
  assert.equal(station.onSessionStop(ctx), undefined);
  const invoke = (name, id, args) => host.tools.get(name).execute(id, args, null, null, ctx);
  const invalid = await invoke("todo", "invalid", { mode: "sync", role: "steward", task: "missing budget" });
  assert.equal(invalid.isError, true);
  assert.equal(station.stewardMode(), "native");
  assert.equal((await invoke("break", "not-in-scope", {})).details.code, "NO_SCOPE");
  const call = await invoke("todo", "one", { mode: "sync", role: "steward", task: "inspect", budget: { kind: "turns", turns: 5 } });
  assert.equal(call.details.result.mode, "sync");
  assert.equal(station.stewardMode(), "investigate");
  assert.equal(station.stewardAllowance.snapshot().remaining, 5);
  station.noteScopeRequest();
  assert.equal(station.stewardAllowance.snapshot().remaining, 4);
  assert.match(station.onSessionStop(ctx)?.additionalContext ?? "", /Use break to exit/);
  assert.ok(!station.projectionFor(ctx).tools.includes("continue"));
  const finish = await invoke("js", "two", { code: "await api.break({})" });
  assert.equal(finish.isError, undefined);
  assert.equal(station.stewardMode(), "dispatch");
  assert.equal(station.onSessionStop(ctx), undefined);
  assert.equal(station.stewardMode(), "native");
});

test("preview Goal waits for a real root ledger completion without completing the host Goal", async () => {
  const host = wireFakeHost(), ctx = context();
  const { engine } = await activate(host.pi, { HERD_STEWARD_14: "1" });
  const station = engine.station(ctx);
  const ledger = createBracketLedger();
  station.forkLedgerPort = () => ledger;
  assert.equal(registerFork(ledger, {
    forkId: "test", scopeId: "test", path: "/reviewer.test", ownerId: "root",
    levelKey: "level", occam: "job", invariant: "contract", budget: {}, depth: 0,
  }).ok, true);
  station.onOfficialGoalUpdated({ id: "goal", status: "active" }, { enabled: true });
  assert.equal(station.stewardMode(), "dispatch");
  let completions = 0;
  const native = { execute() { completions++; return { content: [] }; } };
  const stopped = await executeWrappedGoalTool({ op: "complete" }, ctx, station, native);
  assert.equal(stopped.details.stewardPark, true);
  assert.equal(completions, 0);
  markReady(ledger, "test", { ok: true, record: "actual report" });
  await Promise.resolve();
  assert.equal(host.wakes.length, 1);
  assert.match(host.wakes[0], /actual report/);
  await executeWrappedGoalTool({ op: "complete" }, ctx, station, native);
  assert.equal(completions, 1);
});

test("flat todo sends two independent async jobs to the real fork ticket", async () => {
  const host = wireFakeHost(), ctx = context();
  const { engine } = await activate(host.pi, { HERD_STEWARD_14: "1" });
  const station = engine.station(ctx);
  const ledger = createBracketLedger();
  const launched = [];
  station.forkLedgerPort = () => ledger;
  station.childSpawnPort = () => spec => launched.push(spec);
  station.forkWindowPort = () => 200000;
  station.forkMeasuredBasePort = () => 1000;
  const todo = host.tools.get("todo");
  const a = await todo.execute("async-a", { mode: "async", role: "qa", path: "/parser/one", task: "test one", budget: { kind: "turns", turns: 13 } }, null, null, ctx);
  const b = await todo.execute("async-b", { mode: "async", role: "qa", path: "/parser/two", task: "test two", budget: { kind: "unlimited" } }, null, null, ctx);
  assert.equal(a.details.result?.started, true, JSON.stringify(a));
  assert.equal(b.details.result?.started, true, JSON.stringify(b));
  assert.equal(launched.length, 2);
  assert.deepEqual(launched.map(job => job.path), ["/parser/one", "/parser/two"]);
  assert.deepEqual(launched.map(job => ledger.forks[job.forkId].stewardTurns), [13, null]);
  assert.ok(launched.every(job => !/scope_join|reviewer|invariant/.test(job.receipt)));
  assert.match(launched[0].receipt, /Local turns: 13/);
  for (let i = 2; i < 11; ++i) {
    const next = await todo.execute("qa-" + i, { mode: "async", role: "qa", path: "/parser/qa" + i,
      task: "additional independent test", budget: { kind: "turns", turns: i } }, null, null, ctx);
    assert.equal(next.details.result?.started, true, JSON.stringify(next));
  }
  assert.equal(launched.length, 11);
  assert.ok(launched.every(job => job.callerId === "root" && job.childDepth === 1));
});

test("native Goal activation supplies a Steward receipt, then completion returns to native", async () => {
  const host = wireFakeHost(), ctx = context();
  const { engine } = await activate(host.pi, {});
  const station = engine.station(ctx);
  assert.equal(station.stewardMode(), "native");
  assert.equal(station.onSessionStop(ctx), undefined);
  station.onOfficialModeChanged(null, { id: "objective", status: "active" });
  assert.equal(station.stewardMode(), "dispatch");
  const receipt = station.prepareRequest(ctx, null, { prefix: [], pending: [] });
  assert.match(receipt.content[0].text, /No scope is open here/);
  assert.doesNotMatch(receipt.content[0].text, /canStop|autopilot/);
  station.onOfficialGoalUpdated({ id: "objective", status: "completed" }, { enabled: false });
  assert.equal(station.stewardMode(), "native");
  const native = { role: "user", content: "ls" };
  assert.deepEqual(station.onContext([receipt, native], ctx).messages, [native]);
});

test("a model-created native Goal does not opt into Lite2", async () => {
  const host = wireFakeHost(), ctx = context();
  const { engine } = await activate(host.pi, {});
  const station = engine.station(ctx);
  const marker = station.beginNativeModelGoal();
  station.onOfficialGoalUpdated({ id: "model-goal", status: "active" }, { enabled: true });
  station.endNativeModelGoalAttempt(marker, true);
  assert.equal(station.stewardMode(), "native");
  assert.equal(station.onSessionStop(ctx, { officialGoalActive: true }), undefined);
  station.noteUserGoalInput("/goal resume");
  assert.equal(station.stewardMode(), "dispatch");
});
