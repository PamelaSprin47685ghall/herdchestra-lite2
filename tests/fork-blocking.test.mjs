// The two right brackets must block, and the block belongs to the ticket.
//
// A station is synchronous by contract, so these tests drive the real
// execute/ticket pair over a minimal station surface: the same code path the
// host calls, with the host replaced by plain data.

import { describe, expect, test } from "bun:test";

import { executeJoin, executeReturn } from "../src/station/execute.mjs";
import { renderJoinResult } from "../src/station/fork-controls.mjs";
import { createProcessedLedger } from "../src/station/processed-ledger.mjs";
import { joinTicket, returnTicket } from "../src/tools/tickets.mjs";
import { RETURN_OATH_KEY, RETURN_OATH_VALUE } from "../src/station/domain/handoff.mjs";

const OATH = { [RETURN_OATH_KEY]: RETURN_OATH_VALUE };
import { createForkWiring } from "../src/wiring/fork-wiring.mjs";
import { SessionStation } from "../src/station/station.mjs";
import { bindStationPorts } from "./helpers/station-ports.mjs";
import { attachForkPorts } from "./helpers/fork-attach.mjs";
import { registerFork, takeReady } from "../src/scope/ledger-brackets.mjs";
import { pulse } from "../src/scope/fork-registry.mjs";

function stateOf() {
  return {
    scopes: [],
    features: { autopilot: "off" },
    epoch: 0,
    relay: { generation: 0, fullFlow: false },
  };
}

function stationOf(registry, ledger, identity = null) {
  const station = {
    state: stateOf(),
    processed: createProcessedLedger(),
    ownerId: null,
    forkIdentityPort: () => identity,
    forkLedgerPort: () => ledger,
    forkWaitPort: () => ({ registry, ledger }),
    childOutcomePort: (forkId) => registry.outcomes.get(forkId) ?? null,
    assistantForToolCall: () => null,
    messageForToolCall: () => null,
    persist: () => {},
  };
  // The fixture is not a SessionStation instance, but it honours the same
  // station contract: the production binder supplies the fork ports once.
  station.bindForkPorts = SessionStation.prototype.bindForkPorts;
  station.ports = bindStationPorts(station.state);
  station.executeJoin = (toolCallId, params, ctx) =>
    executeJoin(station, toolCallId, params, ctx);
  station.executeReturn = (toolCallId, params, ctx) =>
    executeReturn(station, toolCallId, params, ctx);
  // The class method does this; the fixture must match the surface the
  // ticket calls after waitForReady has already taken the child.
  station.finalizeJoin = (toolCallId, record) => {
    const result = renderJoinResult(station, record);
    station.processed.setHandled(toolCallId, result);
    station.processed.markCall(toolCallId);
    return result;
  };
  return station;
}

function opened(ledger, forkId, ownerId = "root") {
  const result = registerFork(ledger, {
    forkId,
    ownerId,
    levelKey: "root|0|0",
    fsm: `task ${forkId}`,
    depth: 0,
  });
  expect(result.ok).toBe(true);
  return result.fork;
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

describe("scope_join as a ticket", () => {
  test("parks until the child returns, then carries its record", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring);
    const station = stationOf(wiring.registry, ledger);
    opened(ledger, "j1");

    let settled = false;
    const pending = joinTicket(station, "call-j1", {}, {}).then((result) => {
      settled = true;
      return result;
    });
    await tick();
    expect(settled).toBe(false);

    wiring.registry.outcomes.set("j1", {
      record: "the child read the parser",
      failed: false,
      reason: null,
    });
    // The host's completion path marks ready and wakes the parked parent.
    pulse(wiring.registry, ledger, "j1", { failed: false, reason: null });

    const result = await pending;
    expect(result.isError).toBeUndefined();
    expect(result.details.result.record).toContain("the child read the parser");
    expect(ledger.forks.j1.status).toBe("joined");
  });

  test("a cancelled wait keeps the child running", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring);
    const station = stationOf(wiring.registry, ledger);
    opened(ledger, "j2");

    const controller = new AbortController();
    const pending = joinTicket(station, "call-j2", {}, {}, controller.signal);
    await tick();
    controller.abort();

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.details.code).toBe("JOIN_INTERRUPTED");
    expect(ledger.forks.j2.status).toBe("running");
  });
});

describe("scope_join soft interrupt", () => {
  test("a user message short-circuits the join without consuming the child", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring);
    const station = stationOf(wiring.registry, ledger);
    opened(ledger, "j3");

    const controller = new AbortController();
    const pending = joinTicket(station, "call-j3", {}, {}, controller.signal);
    await tick();
    controller.abort(Symbol.for("pi-agent-core.tool-interrupt"));

    const result = await pending;
    expect(result.isError).toBeUndefined();
    expect(result.details.code).toBe("JOIN_SHORT_CIRCUITED");
    expect(ledger.forks.j3.status).toBe("running");
  });
});

describe("scope_return as a ticket", () => {
  test("answers accepted in the same beat it seals the record", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring);
    const station = stationOf(wiring.registry, ledger, {
      forkId: "c1",
      parentOwnerId: "root",
    });
    opened(ledger, "c1", "root");

    // Nothing parks: the ticket returns the accepted receipt at once, and the
    // record waits in the parent's queue for whatever join comes later.
    const result = await returnTicket(station, "call-r1", { dafny: "the child returns its record", ...OATH }, {});
    expect(result.isError).toBeUndefined();
    expect(result.details.result.receiver).toBe("Root");
    expect(result.details.result.sealed).toBe(true);
    expect(result.details.awaitingReceipt).toBeUndefined();
    expect(ledger.forks.c1.status).toBe("ready");

    const taken = takeReady(ledger, { ownerId: "root" });
    expect(taken.ok).toBe(true);
  });

  test("a cancelled wait changes nothing, because there is no wait", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring);
    const station = stationOf(wiring.registry, ledger, {
      forkId: "c2",
      parentOwnerId: "root",
    });
    opened(ledger, "c2", "root");

    const controller = new AbortController();
    const pending = returnTicket(station, "call-r2", { dafny: "the child returns before the wait is cancelled", ...OATH }, {}, controller.signal);
    await tick();
    controller.abort();

    // An abort that lands after the answer cannot retract it: the bracket is
    // sealed before any signal could matter.
    const result = await pending;
    expect(result.isError).toBeUndefined();
    expect(result.details.result.sealed).toBe(true);
    expect(ledger.forks.c2.status).toBe("ready");
  });
});

function ledgerFor(wiring) {
  return ledgerForKey(wiring, "blocking");
}

function ledgerForKey(wiring, key) {
  const station = stationOf(wiring.registry, null);
  const attached = attachForkPorts(station, wiring, { conversationKey: key });
  return attached.ledger;
}
