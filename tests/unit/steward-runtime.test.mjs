import { test } from "node:test";
import assert from "node:assert/strict";
import { activate } from "../../host-omp/src/main.mjs";
import { createBracketLedger, markReady, registerFork } from "../../src/scope/ledger-brackets.mjs";
import { stewardCompactGuide, stewardReceiptGuide } from "../../src/steward/guidance.mjs";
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
  const seeded = station.onBeforeAgentStart({ systemPrompt: "Host." }, ctx);
  assert.match(seeded?.systemPrompt ?? "", /### Anti-Goodhart/);
  assert.match(seeded?.systemPrompt ?? "", /### Candor, uncertainty, and blame/);
  assert.match(seeded?.systemPrompt ?? "", /### The critical path/);
  assert.match(seeded?.systemPrompt ?? "", /### Verification economy/);
  assert.doesNotMatch(seeded?.systemPrompt ?? "", /scope_fork|Golden workflow|ROOT_AUTOPILOT/);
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
  const answer = { role: "assistant", content: [{ type: "text", text: "Done." }] };
  const native = { role: "user", content: "ls" };
  const history = [receipt, answer];
  const boundary = station.prepareRequest(ctx, answer, { prefix: history, pending: [native] });
  assert.match(boundary.content[0].text, /^mode: NATIVE/);
  const outbound = [...history, boundary, native];
  assert.deepEqual(station.onContext(outbound, ctx).messages, outbound);
  assert.equal(station.prepareRequest(ctx, native, { prefix: outbound, pending: [] }), null);
  station.onOfficialModeChanged(null, { id: "another-goal", status: "active" });
  assert.match(station.prepareRequest(ctx, native, { prefix: outbound, pending: [] }).content[0].text, /^mode: STEWARD/m);
  assert.deepEqual(station.onContext(outbound, ctx).messages, outbound);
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

test("Golden Workflow receipts guide ordered high-concurrency TDD waves without changing the protocol", async () => {
  assert.equal(stewardReceiptGuide("NATIVE"), "");
  assert.equal(stewardReceiptGuide("UNKNOWN"), "");

  const host = wireFakeHost(), ctx = context();
  const { engine } = await activate(host.pi, {});
  const station = engine.station(ctx);
  const ledger = createBracketLedger();
  const launched = [];
  station.forkLedgerPort = () => ledger;
  station.childSpawnPort = () => spec => launched.push(spec);
  station.forkWindowPort = () => 200000;
  station.forkMeasuredBasePort = () => 1000;
  const invoke = (name, id, args) => host.tools.get(name).execute(id, args, null, null, ctx);

  // Ordinary requests stay native; break is rejected outside a scope.
  assert.equal(station.stewardMode(), "native");
  assert.equal(station.prepareRequest(ctx, null, { prefix: [], pending: [] }), null);
  assert.equal((await invoke("break", "outside-0", {})).details.code, "NO_SCOPE");

  // User /goal opts into outer Steward and renders the ordered 5-step workflow + decision rule.
  station.noteUserGoalInput("/goal set Ship parser contract");
  station.onOfficialGoalUpdated({ id: "goal-gw", status: "active" }, { enabled: true });
  assert.equal(station.stewardMode(), "dispatch");
  const stewardText = station.prepareRequest(ctx, null, { prefix: [], pending: [] }).content[0].text;
  const anchors = [
    "Always look to the far horizon of the task graph: keep the topological critical path in your own synchronous session, and dispatch every off-critical-path branch asynchronously",
    "The Golden Workflow is this philosophy in action—Steward/QA/DevOps are sequential stages of one task, never a task-type menu",
    "Drain ready QA reports first",
    "1. Split & reconnoiter thoroughly before branching (dedicated stage):",
    "reconnoitering before branching beats branching before reconnoitering",
    "itching to make the first edit—only then call break to fork",
    "2. Fan out TDD RED + implement GREEN together:",
    "3. Break after GREEN & pipeline or park outside:",
    "4. Integrate in DevOps:",
    "5. Close in outer Steward:",
    "Decision rule:",
  ];
  let cursor = -1;
  for (const anchor of anchors) {
    const next = stewardText.indexOf(anchor);
    assert.ok(next > cursor, `missing or out-of-order anchor: ${anchor}`);
    cursor = next;
  }
  assert.match(stewardText, /never map an implementation task straight to a monolithic DevOps todo, and an outer file or directory peek is not reconnaissance/);
  assert.match(stewardText, /skimping here to investigate later inside DevOps starves QA of context[\s\S]*invalidate QA's contract/);
  assert.match(stewardText, /TDD RED[\s\S]*never polite happy-path checks or just re-running old suites/);
  assert.match(stewardText, /neither QA-vs-DevOps nor QA-vs-QA edits the same file/);
  assert.match(stewardText, /Shard QA horizontally/);
  assert.match(stewardText, /independently testable contract exists, test authoring is off the implementation critical path—do not wait for implementation to finish before dispatching async QA, and never open a sync DevOps implementation todo with zero async QA in flight unless you explicitly state concrete proof why no contract can be separated from the code/);
  assert.match(stewardText, /No scope is open here: do not call break/);
  assert.doesNotMatch(stewardText, /\bcontinue\b|scope_join|scope_return|canStop|autopilot/);

  // Step 1: Steward opens read-only sync investigation, then hands off with break.
  const invStart = await invoke("todo", "inv-1", {
    mode: "sync", role: "steward", task: "Pin contracts and disjoint files", budget: { kind: "turns", turns: 4 },
  });
  assert.equal(invStart.details.result.role, "steward");
  assert.match(invStart.content[0].text, /Entered sync Steward investigation in this same session[\s\S]*bare read on code files returns folded declarations only/);
  const investigateText = station.prepareRequest(ctx, null, { prefix: [], pending: [] }).content[0].text;
  assert.match(investigateText, /mode: INVESTIGATE/);
  assert.match(investigateText, /Investigate read-only[\s\S]*fork point that feeds both QA and DevOps through the shared prefix[\s\S]*never do a token skim here and push real investigation into DevOps[\s\S]*bare read\(\{ path \}\) on code files folds function bodies[\s\S]*only the first edit remains \(itching to write\)[\s\S]*async QA RED todos alongside sync DevOps GREEN/);
  // Subsequent turns inside the same INVESTIGATE scope emit the compact 1-line anchor instead of repeating the full guide wall.
  station.onAssistantMessage({ role: "assistant", stopReason: "toolUse", content: [] }, ctx);
  station.noteScopeRequest();
  const investigateTurn2 = station.prepareRequest(ctx, null, { prefix: [], pending: [] }).content[0].text;
  assert.ok(investigateTurn2.includes(stewardCompactGuide("INVESTIGATE")));
  assert.ok(!investigateTurn2.includes(stewardReceiptGuide("INVESTIGATE")));
  const invBreak = await invoke("break", "inv-done", { report: "parseExpr(src) -> AST; QA owns tests/*, DevOps owns src/*" });
  assert.equal(invBreak.details.result.mode, "dispatch");
  assert.match(invBreak.content[0].text, /Scope exited in this same session/);
  assert.doesNotMatch(invBreak.content[0].text, /parseExpr\(src\) -> AST/);

  // Step 2: Same-turn horizontal async QA RED fan-out followed immediately by sync DevOps GREEN.
  assert.equal((await invoke("todo", "qa-core", {
    mode: "async", role: "qa", path: "/parser/core-red", task: "TDD RED core cases in tests/parser-core.test.mjs", budget: { kind: "turns", turns: 8 },
  })).details.result.started, true);
  assert.equal((await invoke("todo", "qa-edge", {
    mode: "async", role: "qa", path: "/parser/edge-red", task: "TDD RED error cases in tests/parser-edge.test.mjs", budget: { kind: "turns", turns: 8 },
  })).details.result.started, true);
  const devStart = await invoke("todo", "dev-green", {
    mode: "sync", role: "devops", task: "Implement GREEN in src/parser.mjs", budget: { kind: "turns", turns: 10 },
  });
  assert.equal(devStart.details.result.role, "devops");
  assert.match(devStart.content[0].text, /Entered sync DevOps in this same session[\s\S]*Do NOT re-read unchanged files on turn 1 or repeat bare read calls/);
  assert.doesNotMatch(devStart.content[0].text, /Implement GREEN in src\/parser\.mjs/);
  assert.equal(launched.length, 2);
  assert.equal((await invoke("todo", "nested-blocked", {
    mode: "async", role: "qa", path: "/parser/late", task: "blocked inside sync", budget: { kind: "turns", turns: 3 },
  })).details.code, "DISPATCH_OUTSIDE_ONLY");

  const devopsText = station.prepareRequest(ctx, null, { prefix: [], pending: [] }).content[0].text;
  assert.match(devopsText, /mode: DEVOPS/);
  assert.match(devopsText, /EXACT SAME session and transcript prefix as Steward investigation[\s\S]*never re-read unchanged files on turn 1 or repeat a bare read already in context/);
  assert.match(devopsText, /DevOps is for decisive execution, not deferred reconnaissance[\s\S]*entered after a shallow skim[\s\S]*call break now/);
  assert.match(devopsText, /never files owned by running QA[\s\S]*do not wait or poll for QA inside a sync scope/);
  assert.match(devopsText, /run the QA-authored tests and necessary regressions/);
  station.onAssistantMessage({ role: "assistant", stopReason: "toolUse", content: [] }, ctx);
  station.noteScopeRequest();
  const devopsTurn2 = station.prepareRequest(ctx, null, { prefix: [], pending: [] }).content[0].text;
  assert.ok(devopsTurn2.includes(stewardCompactGuide("DEVOPS")));
  assert.ok(!devopsTurn2.includes(stewardReceiptGuide("DEVOPS")));

  const qaGuide = stewardReceiptGuide("QA");
  assert.match(qaGuide, /as an adversary, not DevOps's cheerleader[\s\S]*inherited the root prefix from Steward reconnaissance[\s\S]*catching lazy or sloppy code red-handed[\s\S]*exploit DevOps's predictable blind spots[\s\S]*embarrassed immediately at integration/);
  assert.match(qaGuide, /ferocious, audacious craftsmanship—leave nothing on the table until nothing remains worth changing/);
  assert.match(qaGuide, /Method \(Constrained Combinatorial Testing \+ compact table-driven signatures\): first compress the raw requirement text into an ordered list of size N[\s\S]*physically meaningful subsets of its 2\^N power set[\s\S]*prioritizing the highest-risk subsets first[\s\S]*Keep tests anti-spaghetti and DRY: drive those subsets through a clean parameterized table\/harness where each row maps a requirement subset to a compact observable outcome signature/);
  assert.match(qaGuide, /Be ferocious \(assertion rigor[\s\S]*idempotency[\s\S]*round-trip invertibility[\s\S]*differential checks[\s\S]*zero-leak cleanup\/rollback/);
  for (const axis of [
    "- Cardinality & boundaries:",
    "- Types, shapes & encoding:",
    "- State, ordering & lifecycle:",
    "- Concurrency, timing & async:",
    "- Errors, fault injection & partial failure:",
    "- Anti-cheat & anti-shortcut traps:",
  ]) {
    assert.ok(qaGuide.includes(axis), `missing QA attack taxonomy axis: ${axis}`);
  }
  assert.match(qaGuide, /only your assigned test file\(s\)[\s\S]*never just re-run existing suites/);
  assert.match(qaGuide, /Use break to return only your report: exact test file path\(s\), runnable command, covered requirement subsets & attack classes/);
  assert.match(stewardCompactGuide("QA"), /ferocious, audacious adversary via Constrained Combinatorial Testing \(ordered list N -> meaningful 2\^N subsets, error-prone first\) \+ full attack-taxonomy sweep[\s\S]*compact table-driven outcome signatures \(no spaghetti\)/);
  assert.match(launched[0].receipt, /adversarial asynchronous worker[\s\S]*exploiting lazy DevOps blind spots with ferocious, audacious craftsmanship[\s\S]*inherited the root prefix from Steward reconnaissance/);
  assert.ok(!/scope_join|reviewer|invariant/.test(launched[0].receipt));

  // Step 3: DevOps breaks after GREEN; outer Steward parks while QA is still running, then wakes on report.
  assert.equal((await invoke("break", "dev-green-done", { report: "GREEN written in src/parser.mjs" })).details.result.mode, "dispatch");
  let hostGoalCompletions = 0;
  const nativeGoal = { execute() { hostGoalCompletions++; return { content: [] }; } };
  const parked = await executeWrappedGoalTool({ op: "complete" }, ctx, station, nativeGoal);
  assert.equal(parked.details.stewardPark, true);
  assert.equal(hostGoalCompletions, 0);

  markReady(ledger, launched[0].forkId, { ok: true, record: "tests/parser-core.test.mjs RED ready" });
  markReady(ledger, launched[1].forkId, { ok: true, record: "tests/parser-edge.test.mjs RED ready" });
  await Promise.resolve();
  assert.equal(host.wakes.length, 1);
  assert.match(host.wakes[0], /tests\/parser-core\.test\.mjs RED ready[\s\S]*tests\/parser-edge\.test\.mjs RED ready/);

  // Step 4 & 5: DevOps integrates QA tests and breaks; outer Steward completes /goal and returns to native.
  assert.equal((await invoke("todo", "dev-integrate", {
    mode: "sync", role: "devops", task: "Run QA tests and regressions", budget: { kind: "turns", turns: 6 },
  })).details.result.role, "devops");
  assert.equal((await invoke("break", "dev-integrate-done", { report: "Both QA suites + regressions green" })).details.result.mode, "dispatch");
  assert.equal((await invoke("break", "outer-no-scope", {})).details.code, "NO_SCOPE");
  await executeWrappedGoalTool({ op: "complete" }, ctx, station, nativeGoal);
  assert.equal(hostGoalCompletions, 1);
  station.onOfficialGoalUpdated({ id: "goal-gw", status: "completed" }, { enabled: false });
  assert.equal(station.onSessionStop(ctx), undefined);
  assert.equal(station.stewardMode(), "native");
});
