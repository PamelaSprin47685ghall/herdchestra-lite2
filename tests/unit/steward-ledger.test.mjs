import { test } from "node:test";
import assert from "node:assert/strict";
import { createBracketLedger, markReady, registerFork } from "../../src/scope/ledger-brackets.mjs";
import { rootWork, takeReports, formatReports } from "../../src/steward/ledger.mjs";

test("Steward drains the durable root ledger in completion order without replaying records", () => {
  const ledger = createBracketLedger();
  for (const id of ["a", "b"]) {
    const fork = registerFork(ledger, {
      forkId: id, scopeId: id, path: `/reviewer.${id}`, ownerId: "root",
      levelKey: "level", occam: "job", invariant: "contract", budget: {}, depth: 0,
    });
    assert.equal(fork.ok, true, fork.reason);
  }
  assert.deepEqual(rootWork(ledger), { readyCount: 0, runningCount: 2 });
  markReady(ledger, "b", { ok: true, record: "first report" });
  markReady(ledger, "a", { ok: false, reason: "worker ended" });
  assert.deepEqual(rootWork(ledger), { readyCount: 2, runningCount: 0 });
  const reports = takeReports(ledger);
  assert.match(formatReports(reports), /first report[\s\S]*worker ended/);
  assert.deepEqual(takeReports(ledger), []);
  assert.equal(ledger.forks.b.record, undefined);
});
