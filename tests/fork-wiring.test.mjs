import { describe, expect, test } from "bun:test";
import { createTestStation } from "./helpers/station-ports.mjs";
import { SessionStation } from "../src/station/station.mjs";

import {
  attachBaseForkPorts,
  bindHostForkPorts,
  createForkWiring,
} from "../src/wiring/fork-wiring.mjs";
import { attachForkPorts } from "./helpers/fork-attach.mjs";
import { spawnChildTicket } from "../src/tools/spawn-ticket.mjs";
import {
  adoptLedger,
  conversationKeyOf,
  ledgerFor,
  outcomeOf,
  setOutcome,
} from "../src/scope/fork-registry.mjs";
import { waitForReady } from "../src/tools/join-wait.mjs";
import { markReady, registerFork, RUNNING } from "../src/scope/ledger-brackets.mjs";
import { childReturnNudge } from "../src/scope/return-nudge.mjs";

function stationOf() {
  const station = Object.create(SessionStation.prototype);
  station.state = { features: { autopilot: "off" }, relay: { generation: 0, fullFlow: false } };
  station.manager = null;
  station.persist = () => {};
  return station;
}

function assistant(text) {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: 1 };
}

function specFor(forkId) {
  return {
    forkId,
    childDepth: 1,
    fsm: "probe",
    receipt: "You are now in the scope " + forkId,
    parentOwnerId: "root",
  };
}

function sessionOf(lines, options = {}) {
  const messages = [];
  return {
    messages,
    prompt: async () => {
      messages.push(assistant(lines));
      if (options.throwAfter) throw new Error(options.throwAfter);
      // A returning child closes its own bracket, exactly as scope_return
      // does. Omitting the identity models a natural stop instead.
      if (options.forkId !== undefined) {
        const record = options.record !== undefined ? options.record : lines;
        setOutcome(options.registry, options.forkId, { record, failed: false, reason: null });
        markReady(options.ledger, options.forkId, { ok: true, record });
      }
    },
    agent: { state: { messages, stopReason: options.stopReason ?? "stop" } },
  };
}

describe("attachForkPorts", () => {
  test("a child station uses the ledger carried by its identity", () => {
    const wiring = createForkWiring();
    const parentLedger = ledgerFor(wiring.registry, "session:parent");
    const station = stationOf();
    const attached = attachForkPorts(station, wiring, {
      // A different conversation key must not create a second ledger when the
      // child identity already names the fork's ledger.
      conversationKey: "session:some-other-context",
      identity: { forkId: "child-1", ledger: parentLedger },
    });
    expect(attached.ledger).toBe(parentLedger);
    expect(station.forkLedgerPort()).toBe(parentLedger);
    expect(station.forkOwnerId()).toBe("child-1");
  });

  test("exposes all four ports and a shared ledger", () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const attached = attachForkPorts(station, wiring, { conversationKey: "conversation" });
    expect(attached.ledger).toBe(ledgerFor(wiring.registry, "conversation"));
    expect(station.forkLedgerPort()).toBe(attached.ledger);
    expect(station.forkIdentityPort()).toBeNull();
    expect(station.childOutcomePort("ghost")).toBeNull();
    // No createSession, so no spawner: the handler reports the gap instead of
    // inventing one.
		expect(station.childSpawnPort()).toBeNull();
  });

  test("a child that finishes writes its record and wakes the join", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const attached = attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async () => ({
        ok: true,
        session: sessionOf("child did the work", {
          registry: wiring.registry,
          ledger: attached.ledger,
          forkId: "f1",
        }),
      }),
    });
    registerFork(attached.ledger, {
      forkId: "f1",
      ownerId: "root",
      levelKey: "L",
      fsm: "probe",
      depth: 0,
    });
    const waiting = waitForReady(wiring.registry, attached.ledger, {
      ownerId: "root",
      levelKey: "L",
    });
    station.childSpawnPort()(specFor("f1"));
    const taken = await waiting;
    expect(taken.fork.forkId).toBe("f1");
    const outcome = outcomeOf(wiring.registry, "f1");
    expect(outcome.failed).toBe(false);
    expect(outcome.record).toBe("child did the work");
  });

  test("a child that throws is recorded as failed and still wakes the join", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const attached = attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async () => ({
        ok: true,
        session: sessionOf("partial work", { throwAfter: "provider exploded" }),
      }),
    });
    registerFork(attached.ledger, {
      forkId: "f2",
      ownerId: "root",
      levelKey: "L",
      fsm: "probe",
      depth: 0,
    });
    const waiting = waitForReady(wiring.registry, attached.ledger, {
      ownerId: "root",
      levelKey: "L",
    });
    station.childSpawnPort()(specFor("f2"));
    const taken = await waiting;
    expect(taken.fork.forkId).toBe("f2");
    const outcome = outcomeOf(wiring.registry, "f2");
    expect(outcome.failed).toBe(true);
    expect(outcome.reason).toContain("provider exploded");
  });

  test("a frozen child record survives a spawn failure after the work", async () => {
    const wiring = createForkWiring();
    const station = Object.create(SessionStation.prototype);
    station.state = { features: { autopilot: "off" }, relay: { generation: 0, fullFlow: false } };
    station.manager = null;
    station.persist = () => {
      throw new Error("persist exploded");
    };
    const attached = attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async () => ({
        ok: true,
        session: {
          messages: [],
          prompt: async () => {},
          agent: { state: { messages: [], stopReason: "stop" } },
        },
      }),
    });
    registerFork(attached.ledger, {
      forkId: "f4",
      ownerId: "root",
      levelKey: "L",
      fsm: "probe",
      depth: 0,
    });
    // The child's own scope_return freezes a record before the spawn tail
    // runs. An empty failure written afterwards must not replace it.
    setOutcome(wiring.registry, "f4", { record: "frozen child work", failed: false });
    station.childSpawnPort()(specFor("f4"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const outcome = outcomeOf(wiring.registry, "f4");
    expect(outcome.record).toBe("frozen child work");
    expect(outcome.failed).toBe(false);
  });

  test("a session that cannot be created is recorded without throwing", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const attached = attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async () => ({
        ok: false,
        reason: "NO_TOOL_VIEW",
        detail: "The owner session exposes no tool view.",
      }),
    });
    registerFork(attached.ledger, {
      forkId: "f3",
      ownerId: "root",
      levelKey: "L",
      fsm: "probe",
      depth: 0,
    });
    const waiting = waitForReady(wiring.registry, attached.ledger, {
      ownerId: "root",
      levelKey: "L",
    });
    station.childSpawnPort()(specFor("f3"));
    await waiting;
    const outcome = outcomeOf(wiring.registry, "f3");
    expect(outcome.failed).toBe(true);
    // The parent must see why the child never started; a bare code is not a
    // message.
    expect(outcome.reason).toBe(
      "NO_TOOL_VIEW: The owner session exposes no tool view.",
    );
  });

  test("a non-clean stop reason counts as failed", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const attached = attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async () => ({
        ok: true,
        session: sessionOf("stopped early", { stopReason: "aborted" }),
      }),
    });
    registerFork(attached.ledger, {
      forkId: "f4",
      ownerId: "root",
      levelKey: "L",
      fsm: "probe",
      depth: 0,
    });
    const waiting = waitForReady(wiring.registry, attached.ledger, {
      ownerId: "root",
      levelKey: "L",
    });
    station.childSpawnPort()(specFor("f4"));
    await waiting;
    const outcome = outcomeOf(wiring.registry, "f4");
    expect(outcome.failed).toBe(true);
    expect(outcome.reason).toContain("aborted");
  });

  test("two children keep separate outcomes", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const attached = attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async (spec) => ({
        ok: true,
        session: sessionOf(`record ${spec.forkId}`, {
          registry: wiring.registry,
          ledger: attached.ledger,
          forkId: spec.forkId,
        }),
      }),
    });
    registerFork(attached.ledger, { forkId: "a", ownerId: "root", levelKey: "L", fsm: "a", depth: 0 });
    registerFork(attached.ledger, { forkId: "b", ownerId: "root", levelKey: "L", fsm: "b", depth: 0 });
    const spawn = station.childSpawnPort();
    spawn(specFor("a"));
    spawn(specFor("b"));
    const first = await waitForReady(wiring.registry, attached.ledger, {
      ownerId: "root",
      levelKey: "L",
    });
    const second = await waitForReady(wiring.registry, attached.ledger, {
      ownerId: "root",
      levelKey: "L",
    });
    expect([first.fork.forkId, second.fork.forkId].sort()).toEqual(["a", "b"]);
    expect(outcomeOf(wiring.registry, "a").record).toBe("record a");
    expect(outcomeOf(wiring.registry, "b").record).toBe("record b");
  });

  test("a child identity carries its fork facts and creates no second account", () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const identity = {
      forkId: "c9",
      parentOwnerId: "root",
      fsm: "read the parser",
      budget: { read: 2 },
      time: 90,
      targets: ["src/parser.mjs"],
    };
    attachForkPorts(station, wiring, { conversationKey: "c", identity });
    const readBack = station.forkIdentityPort();
    expect(readBack).toBe(identity);
    expect(readBack.forkId).toBe("c9");
    // The fork record owns the turns; reading identity twice creates nothing.
    expect(station.state.scopes).toBeUndefined();
  });

  test("derives ownership and depth from the child identity", () => {
    const wiring = createForkWiring();
    const child = stationOf();
    attachForkPorts(child, wiring, {
      conversationKey: "c",
      identity: { forkId: "child-1", parentOwnerId: "root", childDepth: 1 },
    });
    expect(child.forkOwnerId()).toBe("child-1");
    expect(child.forkDepthPort()).toBe(1);
    const root = stationOf();
    attachForkPorts(root, wiring, { conversationKey: "c" });
    expect(root.forkOwnerId()).toBeNull();
    expect(root.forkDepthPort()).toBe(0);
  });

  test("one session id yields one ledger across stations", () => {
    const wiring = createForkWiring();
    const first = stationOf();
    const second = stationOf();
    // Two managers, as a parent and a forked child have two manager objects,
    // but one shared session id.
    const a = attachForkPorts(first, wiring, {
      conversationKey: conversationKeyOf({ getSessionId: () => "s-1" }),
    });
    const b = attachForkPorts(second, wiring, {
      conversationKey: conversationKeyOf({ getSessionId: () => "s-1" }),
    });
    expect(a.ledger).toBe(b.ledger);
    expect(first.forkLedgerPort()).toBe(second.forkLedgerPort());
  });

  test("different sessions keep separate ledgers", () => {
    const wiring = createForkWiring();
    const first = stationOf();
    const second = stationOf();
    const a = attachForkPorts(first, wiring, {
      conversationKey: conversationKeyOf({ getSessionId: () => "s-1" }),
    });
    const b = attachForkPorts(second, wiring, {
      conversationKey: conversationKeyOf({ getSessionId: () => "s-2" }),
    });
    expect(a.ledger).not.toBe(b.ledger);
  });

  test("a spawned child binds its host agent id to the fork", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const messages = [];
    attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async () => ({
        ok: true,
        session: {
          prompt: async () => messages.push(assistant("done")),
          agent: {
            id: "agent-child-9",
            state: { messages, stopReason: "stop" },
          },
        },
      }),
    });
    registerFork(station.forkLedgerPort(), {
      forkId: "f9",
      ownerId: "root",
      levelKey: "L",
      fsm: "identity",
      depth: 0,
    });
    station.childSpawnPort()(specFor("f9"));
    // The ticket is not awaited by the spawner, so wait for the record.
    const taken = await waitForReady(wiring.registry, station.forkLedgerPort(), {
      ownerId: "root",
      levelKey: "L",
    });
    expect(taken.fork.forkId).toBe("f9");
    const { identityForAgent } = await import("../src/scope/fork-registry.mjs");
    const identity = identityForAgent(wiring.registry, "agent-child-9");
    expect(identity?.forkId).toBe("f9");
    expect(identity?.parentOwnerId).toBe("root");
  });

  test("a slow child leaves the join parked until it finishes", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    let release = null;
    const messages = [];
    const attached = attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async () => ({
        ok: true,
        session: {
          prompt: () =>
            new Promise((resolve) => {
              release = () => {
                messages.push(assistant("late"));
                // A returning child closes its bracket before its turn
                // resolves, as scope_return does in the live loop.
                setOutcome(wiring.registry, "slow", {
                  record: "late",
                  failed: false,
                  reason: null,
                });
                markReady(attached.ledger, "slow", { ok: true, record: "late" });
                resolve();
              };
            }),
          agent: { state: { messages, stopReason: "stop" } },
        },
      }),
    });
    registerFork(attached.ledger, {
      forkId: "slow",
      ownerId: "root",
      levelKey: "L",
      fsm: "slow",
      depth: 0,
    });
    const waiting = waitForReady(wiring.registry, attached.ledger, {
      ownerId: "root",
      levelKey: "L",
    });
    station.childSpawnPort()(specFor("slow"));
    const early = await Promise.race([
      waiting.then(() => "resolved"),
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 5)),
    ]);
    expect(early).toBe("waiting");
    release();
    const taken = await waiting;
    expect(taken.fork.forkId).toBe("slow");
    expect(outcomeOf(wiring.registry, "slow").record).toBe("late");
  });

  test("the identity port round-trips a child identity", () => {
    const wiring = createForkWiring();
    const station = stationOf();
    attachForkPorts(station, wiring, {
      conversationKey: "c",
      identity: { forkId: "f1", parentOwnerId: "root", ownScopeId: "scope-9" },
    });
    expect(station.forkIdentityPort()).toEqual({
      forkId: "f1",
      parentOwnerId: "root",
      ownScopeId: "scope-9",
    });
  });

  test("the ledger port is stable across repeated reads", () => {
    const wiring = createForkWiring();
    const station = stationOf();
    attachForkPorts(station, wiring, { conversationKey: "same" });
    expect(station.forkLedgerPort()).toBe(station.forkLedgerPort());
  });
});

describe("two-phase attach", () => {
  test("base is idempotent and the host bind does not select a second ledger", () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const first = attachBaseForkPorts(station, wiring, { conversationKey: "phase" });
    expect(wiring.states.get(station).phase).toBe("base");
    const second = attachBaseForkPorts(station, wiring, { conversationKey: "other" });
    expect(second.ledger).toBe(first.ledger);
    expect(station.forkLedgerPort()).toBe(first.ledger);
    expect(wiring.states.get(station).phase).toBe("base");

    bindHostForkPorts(station, wiring, { display: null });
    expect(wiring.states.get(station).phase).toBe("host");
    expect(station.forkLedgerPort()).toBe(first.ledger);
    const display = { rootWait() {}, request() {}, attach() { return () => {}; }, activeTools: 0 };
    station.setDisplayPort(display);
    expect(station.displayPort()).toBe(display);

    // A later base call is a no-op, not a second ledger selection.
    attachBaseForkPorts(station, wiring, { conversationKey: "third" });
    expect(station.forkLedgerPort()).toBe(first.ledger);
  });

  test("a child identity survives the host bind and keeps its fork ledger", () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const parentLedger = ledgerFor(wiring.registry, "session:parent");
    const identity = { forkId: "child-phase", ledger: parentLedger, childDepth: 1 };
    attachBaseForkPorts(station, wiring, {
      conversationKey: "session:other-context",
      identity,
    });
    bindHostForkPorts(station, wiring, { identity, display: null });
    expect(station.forkIdentityPort()).toBe(identity);
    expect(station.forkOwnerId()).toBe("child-phase");
    expect(station.forkDepthPort()).toBe(1);
    expect(station.forkLedgerPort()).toBe(parentLedger);
  });
});

describe("termination hook binding", () => {
  test("prepareChildContext installs stopAfterScopeReturn on the child agent instead of forwarding via spawn ports", async () => {
    const { resolveStationBinding } = await import(
      "../host-omp/src/host/activation-binding.mjs"
    );
    const wiring = createForkWiring();
    const binding = resolveStationBinding(
      { forkIdentityPort: () => null },
      {},
      wiring,
      {},
    );
    expect(binding.stopAfterReturn).toBeUndefined();
    expect(typeof binding.prepareChild).toBe("function");
  });
});

describe("late identity binding", () => {
  test("a base attach made without identity upgrades in place when identity arrives", () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const first = attachBaseForkPorts(station, wiring, { conversationKey: "c" });
    expect(station.forkOwnerId()).toBeNull();
    const identity = { forkId: "child-late", ledger: first.ledger, childDepth: 1 };
    const second = attachBaseForkPorts(station, wiring, { conversationKey: "c", identity });
    // The same attach record is reused; only the identity is upgraded.
    expect(second).toBe(first);
    expect(station.forkIdentityPort()).toBe(identity);
    expect(station.forkOwnerId()).toBe("child-late");
    expect(station.forkDepthPort()).toBe(1);
  });

  test("the host bind upgrades a missing identity instead of keeping the child a root", () => {
    const wiring = createForkWiring();
    const station = stationOf();
    attachBaseForkPorts(station, wiring, { conversationKey: "c" });
    expect(station.forkOwnerId()).toBeNull();
    const identity = {
      forkId: "child-host",
      ledger: ledgerFor(wiring.registry, "c"),
      childDepth: 1,
    };
    bindHostForkPorts(station, wiring, { identity, display: null });
    expect(station.forkIdentityPort()).toBe(identity);
    expect(station.forkOwnerId()).toBe("child-host");
  });

  test("an existing identity is never overwritten by a later attach", () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const original = { forkId: "child-first", ledger: null, childDepth: 1 };
    attachBaseForkPorts(station, wiring, { conversationKey: "c", identity: original });
    const intruder = { forkId: "child-second", ledger: null, childDepth: 2 };
    attachBaseForkPorts(station, wiring, { conversationKey: "c", identity: intruder });
    bindHostForkPorts(station, wiring, { identity: intruder, display: null });
    expect(station.forkOwnerId()).toBe("child-first");
  });

  test("prepareChildContext refuses a station that stays identity-less after refresh", async () => {
    const { prepareChildContext } = await import("../host-omp/src/host/branch-context.mjs");
    const session = {
      agent: { id: "child-x", addBeforeModelCallHook: () => () => {} },
      extensionRunner: { createContext: () => ({ agent: { id: "child-x" } }) },
    };
    const station = { prepareRequest: () => null, forkOwnerId: () => null };
    const result = prepareChildContext(session, () => station, { refresh: () => {} });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("NO_IDENTITY");
  });

  test("spawnChildTicket fails fast when the child cannot bind fork identity", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "no-identity");
    registerFork(ledger, { forkId: "ni", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const result = await spawnChildTicket(specFor("ni"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => ({ ok: true, session: sessionOf("must never run") }),
      prepareChild: () => ({
        ok: false,
        code: "NO_IDENTITY",
        error: new Error("Child station could not bind fork identity after refresh."),
      }),
    });
    expect(result.failed).toBe(true);
    const outcome = outcomeOf(wiring.registry, "ni");
    expect(outcome.failed).toBe(true);
    expect(outcome.reason).toContain("identity");
    expect(outcome.record).toBe("");
  });

  test("the spawner seeds the child capability baseline from the newest inherited probe", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "capkeys-seed");
    registerFork(ledger, { forkId: "sk", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const seeded = [];
    const childStation = {
      manager: null,
      prepareRequest: () => null,
      adoptChildBranch: () => {},
      seedCapKeys: (keys) => seeded.push(keys),
    };
    const session = sessionOf("done", { registry: wiring.registry, ledger, forkId: "sk" });
    // Inherited context ends with the upscope's probe; an older probe without
    // capKeys must not win over the newest one.
    session.messages.push(
      { role: "user", content: "inherited work" },
      { herdSkill: true, content: "older probe without metadata" },
      { herdSkill: true, capKeys: ["read", "edit", "bash"], content: "upscope probe" },
    );
    await spawnChildTicket(specFor("sk"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => ({ ok: true, session }),
      prepareChild: () => ({ ok: true, station: childStation }),
    });
    expect(seeded).toEqual([["read", "edit", "bash"]]);
  });

  test("a newest probe without capKeys stops the scan instead of reaching older probes", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "capkeys-stop");
    registerFork(ledger, { forkId: "sk2", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const seeded = [];
    const childStation = {
      manager: null,
      prepareRequest: () => null,
      adoptChildBranch: () => {},
      seedCapKeys: (keys) => seeded.push(keys),
    };
    const session = sessionOf("done", { registry: wiring.registry, ledger, forkId: "sk2" });
    session.messages.push(
      { herdSkill: true, capKeys: ["ancient"], content: "ancient probe" },
      { herdSkill: true, content: "newest probe, no metadata" },
    );
    await spawnChildTicket(specFor("sk2"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => ({ ok: true, session }),
      prepareChild: () => ({ ok: true, station: childStation }),
    });
    expect(seeded).toEqual([]);
  });
});

describe("child identity table", () => {
  test("an identity written before the spawn is visible by fork id", async () => {
    const {
      createForkRegistry,
      identityForAgent,
      identityOf,
      setIdentity,
    } = await import("../src/scope/fork-registry.mjs");
    const registry = createForkRegistry();
    expect(setIdentity(registry, "f1", {
      parentOwnerId: "root",
      ownScopeId: "scope-7",
      agentId: "agent-7",
    })).toBe(true);
    expect(identityOf(registry, "f1")).toMatchObject({
      forkId: "f1",
      parentOwnerId: "root",
      ownScopeId: "scope-7",
    });
    expect(identityForAgent(registry, "agent-7")).toEqual(identityOf(registry, "f1"));
    expect(identityForAgent(registry, "unknown")).toBeNull();
  });

  test("two forks never overwrite each other's identity", async () => {
    const { createForkRegistry, identityOf, setIdentity } = await import(
      "../src/scope/fork-registry.mjs"
    );
    const registry = createForkRegistry();
    setIdentity(registry, "a", { parentOwnerId: "root", agentId: "agent-a" });
    setIdentity(registry, "b", { parentOwnerId: "root", agentId: "agent-b" });
    expect(identityOf(registry, "a").forkId).toBe("a");
    expect(identityOf(registry, "b").forkId).toBe("b");
    expect(identityOf(registry, "ghost")).toBeNull();
  });

  test("clearing one identity leaves the others alone", async () => {
    const {
      clearIdentity,
      createForkRegistry,
      identityForAgent,
      setIdentity,
    } = await import("../src/scope/fork-registry.mjs");
    const registry = createForkRegistry();
    setIdentity(registry, "a", { parentOwnerId: "root", agentId: "agent-a" });
    setIdentity(registry, "b", { parentOwnerId: "root", agentId: "agent-b" });
    expect(clearIdentity(registry, "a")).toBe(true);
    expect(identityForAgent(registry, "agent-a")).toBeNull();
    expect(identityForAgent(registry, "agent-b").forkId).toBe("b");
    expect(clearIdentity(registry, "a")).toBe(false);
  });

  test("the spawner records identity before the session exists", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    const seen = [];
    // The recorder runs inside createSession, so it needs the reader here
    // rather than in an enclosing scope.
    const { identityOf } = await import("../src/scope/fork-registry.mjs");
    const attached = attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async (spec) => {
        seen.push(identityOf(wiring.registry, spec.forkId));
        return { ok: true, session: sessionOf("done") };
      },
    });
    registerFork(attached.ledger, {
      forkId: "f-ident",
      ownerId: "root",
      levelKey: "L",
      fsm: "x",
      depth: 0,
    });
    station.childSpawnPort()({
      ...specFor("f-ident"),
      ownScopeId: "scope-3",
      agentId: "agent-3",
    });
    await waitForReady(wiring.registry, attached.ledger, { ownerId: "root", levelKey: "L" });
    expect(seen[0]).toMatchObject({
      forkId: "f-ident",
      parentOwnerId: "root",
      ownScopeId: "scope-3",
    });
  });

  test("a child station assembled during createSession already resolves its identity", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    let seenAtAssembly = null;
    const { identityForAgent } = await import("../src/scope/fork-registry.mjs");
    attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async (spec) => {
        seenAtAssembly = identityForAgent(wiring.registry, spec.agentId);
        expect(spec.agentId).toMatch(/^fork-[a-f0-9-]+$/);
        return { ok: true, session: sessionOf("done") };
      },
    });
    const providerId = "call_42497d4f7b854b0581fdc0625ef1bdb5|fc_0f4ee638e46ccacf016b018e1f629487d29f4b7a0f3cd5e6d1";
    registerFork(station.forkLedgerPort(), {
      forkId: providerId,
      ownerId: "root",
      levelKey: "L",
      fsm: "early identity",
      depth: 0,
    });
    station.childSpawnPort()(specFor(providerId));
    await waitForReady(wiring.registry, station.forkLedgerPort(), {
      ownerId: "root",
      levelKey: "L",
    });
    expect(seenAtAssembly).not.toBeNull();
    expect(seenAtAssembly.forkId).toBe(providerId);
    expect(seenAtAssembly.parentOwnerId).toBe("root");
  });
});

describe("ledger sharing across stations", () => {
  const pi = { on() {}, registerTool() {}, registerCommand() {} };
  const tickets = { steer: () => {}, canSteer: false, activateTools: () => undefined };

  test("two stations of one conversation share one ledger", async () => {
    const { SessionStation } = await import("../src/station/station.mjs");
    const { createForkWiring } = await import("../src/wiring/fork-wiring.mjs");
    const wiring = createForkWiring();
    const registry = {
      forkWiring: () => wiring,
      ports: () => ({}),
      host: () => ({
        session: { conversationKey: conversationKeyOf },
        fork: { ledgerFor, adoptLedger },
      }),
    };
    const manager = { getSessionId: () => "conversation-1" };
    const first = createTestStation(SessionStation, manager, pi, tickets, registry, null);
    const second = createTestStation(SessionStation, manager, pi, tickets, registry, null);
    expect(first.brackets).toBe(second.brackets);
    // The key is the shared session id, not the manager object: a forked child
    // holds a different manager proxy and must still land on this ledger.
    expect(first.brackets).toBe(
      ledgerFor(wiring.registry, conversationKeyOf(manager)),
    );
  });

  test("two conversations never share a ledger", async () => {
    const { SessionStation } = await import("../src/station/station.mjs");
    const { createForkWiring } = await import("../src/wiring/fork-wiring.mjs");
    const wiring = createForkWiring();
    const registry = { forkWiring: () => wiring, ports: () => ({}) };
    const one = { getSessionId: () => "conversation-1" };
    const two = { getSessionId: () => "conversation-2" };
    const a = createTestStation(SessionStation, one, pi, tickets, registry, null);
    const b = createTestStation(SessionStation, two, pi, tickets, registry, null);
    expect(a.brackets).not.toBe(b.brackets);
  });

  test("a station without a fork wiring keeps its own ledger", async () => {
    const { SessionStation } = await import("../src/station/station.mjs");
    const manager = { getSessionId: () => "solo" };
    const plain = createTestStation(SessionStation, manager, pi, tickets, null, null);
    const other = createTestStation(SessionStation, manager, pi, tickets, null, null);
    expect(plain.brackets).not.toBe(other.brackets);
  });

  test("a shared ledger carries a fork registered by one station to the other", async () => {
    const { SessionStation } = await import("../src/station/station.mjs");
    const { createForkWiring } = await import("../src/wiring/fork-wiring.mjs");
    const wiring = createForkWiring();
    const registry = {
      forkWiring: () => wiring,
      ports: () => ({}),
      host: () => ({
        session: { conversationKey: conversationKeyOf },
        fork: { ledgerFor, adoptLedger },
      }),
    };
    const manager = { getSessionId: () => "conversation-3" };
    const parent = createTestStation(SessionStation, manager, pi, tickets, registry, null);
    const child = createTestStation(SessionStation, manager, pi, tickets, registry, null);
    registerFork(parent.brackets, {
      forkId: "f-shared",
      ownerId: "root",
      levelKey: "L",
      fsm: "shared",
      depth: 0,
    });
    expect(child.brackets.forks["f-shared"]).toBeDefined();
    expect(child.brackets.queues.root ?? []).toEqual([]);
    expect(child.brackets.forks["f-shared"].status).toBe("running");
  });
});

describe("child identities", () => {
  test("an identity is visible before the spawn and keyed by fork", async () => {
    const { createForkRegistry, identityOf, identityForAgent, setIdentity } = await import(
      "../src/scope/fork-registry.mjs"
    );
    const registry = createForkRegistry();
    setIdentity(registry, "f1", {
      parentOwnerId: "root",
      ownScopeId: "scope-1",
      agentId: "agent-child-1",
    });
    expect(identityOf(registry, "f1")).toMatchObject({
      forkId: "f1",
      parentOwnerId: "root",
      ownScopeId: "scope-1",
    });
    expect(identityForAgent(registry, "agent-child-1").forkId).toBe("f1");
    expect(identityForAgent(registry, "someone-else")).toBeNull();
    expect(identityOf(registry, "ghost")).toBeNull();
  });

  test("two children keep separate identities", async () => {
    const { createForkRegistry, identityForAgent, identityOf, setIdentity } = await import(
      "../src/scope/fork-registry.mjs"
    );
    const registry = createForkRegistry();
    setIdentity(registry, "a", { parentOwnerId: "root", ownScopeId: "s-a", agentId: "ag-a" });
    setIdentity(registry, "b", { parentOwnerId: "root", ownScopeId: "s-b", agentId: "ag-b" });
    expect(identityOf(registry, "a").ownScopeId).toBe("s-a");
    expect(identityOf(registry, "b").ownScopeId).toBe("s-b");
    expect(identityForAgent(registry, "ag-a").forkId).toBe("a");
    expect(identityForAgent(registry, "ag-b").forkId).toBe("b");
  });

  test("clearing an identity also clears its agent handle", async () => {
    const { clearIdentity, createForkRegistry, identityForAgent, setIdentity } = await import(
      "../src/scope/fork-registry.mjs"
    );
    const registry = createForkRegistry();
    setIdentity(registry, "f9", { parentOwnerId: "root", ownScopeId: "s", agentId: "ag-9" });
    expect(clearIdentity(registry, "f9")).toBe(true);
    expect(identityForAgent(registry, "ag-9")).toBeNull();
    expect(clearIdentity(registry, "f9")).toBe(false);
  });

  test("a spawn records the identity before calling createSession", async () => {
    const wiring = createForkWiring();
    const station = stationOf();
    let seenAtAssembly = null;
    const { identityOf } = await import("../src/scope/fork-registry.mjs");
    attachForkPorts(station, wiring, {
      conversationKey: "c",
      createSession: async (spec) => {
        seenAtAssembly = identityOf(wiring.registry, spec.forkId);
        return {
          ok: true,
          session: sessionOf("done", {
            registry: wiring.registry,
            ledger: station.forkLedgerPort(),
            forkId: spec.forkId,
          }),
        };
      },
    });
    registerFork(station.forkLedgerPort(), {
      forkId: "pre",
      ownerId: "root",
      levelKey: "L",
      fsm: "x",
      depth: 0,
    });
    station.childSpawnPort()({ ...specFor("pre"), parentOwnerId: "root" });
    await waitForReady(wiring.registry, station.forkLedgerPort(), {
      ownerId: "root",
      levelKey: "L",
    });
    expect(seenAtAssembly).not.toBeNull();
    expect(seenAtAssembly.forkId).toBe("pre");
    expect(seenAtAssembly.parentOwnerId).toBe("root");
  });
});

describe("spawnChildTicket directly", () => {
  test("attaches the child display before the first prompt and detaches at the end", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "display");
    registerFork(ledger, { forkId: "disp", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const calls = [];
    const display = {
      attach(flowId, source) {
        calls.push(`attach:${flowId}:${typeof source.prompt}`);
        return () => calls.push(`detach:${flowId}`);
      },
    };
    const result = await spawnChildTicket(specFor("disp"), {
      registry: wiring.registry,
      ledger,
      display,
      createSession: async () => ({
        ok: true,
        session: sessionOf("done", {
          registry: wiring.registry,
          ledger,
          forkId: "disp",
        }),
      }),
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(["attach:/disp:function", "detach:/disp"]);
  });

  test("reads a host that keeps the child messages on the session", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "shape");
    registerFork(ledger, { forkId: "shape", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const messages = [];
    const session = {
      messages,
      prompt: async () => {
        messages.push(assistant("session-shaped"));
        setOutcome(wiring.registry, "shape", {
          record: "session-shaped",
          failed: false,
          reason: null,
        });
        markReady(ledger, "shape", { ok: true, record: "session-shaped" });
      },
    };
    const result = await spawnChildTicket(specFor("shape"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => ({ ok: true, session }),
    });
    expect(result.ok).toBe(true);
    expect(result.failed).toBe(false);
    expect(outcomeOf(wiring.registry, "shape").record).toContain("session-shaped");
  });

  test("an empty child turn is reported as a failure, not a blank success", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "empty");
    registerFork(ledger, { forkId: "empty", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const result = await spawnChildTicket(specFor("empty"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => ({
        ok: true,
        session: {
          // The child returned with nothing to show. scope_return still
          // freezes the empty record and closes the bracket.
          prompt: async () => {
            setOutcome(wiring.registry, "empty", { record: "", failed: false, reason: null });
            markReady(ledger, "empty", { ok: true, record: "" });
          },
          agent: { state: { messages: [] } },
        },
      }),
    });
    expect(result.ok).toBe(true);
    expect(result.failed).toBe(true);
    expect(result.reason).toContain("produced no messages");
    expect(outcomeOf(wiring.registry, "empty").failed).toBe(true);
  });

  test("a display attach failure does not fail the child", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "display-fail");
    registerFork(ledger, { forkId: "display-fail", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const display = {
      attach() {
        throw new Error("no subscribe");
      },
    };
    const result = await spawnChildTicket(specFor("display-fail"), {
      registry: wiring.registry,
      ledger,
      display,
      createSession: async () => ({
        ok: true,
        session: sessionOf("still done", {
          registry: wiring.registry,
          ledger,
          forkId: "display-fail",
        }),
      }),
    });
    expect(result.ok).toBe(true);
    expect(result.failed).toBe(false);
    expect(outcomeOf(wiring.registry, "display-fail").record).toContain("still done");
  });

  test("prepares the child context before the first prompt", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "prepare");
    registerFork(ledger, { forkId: "prepare", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const calls = [];
    const session = {
      prompt: async () => {
        calls.push("prompt");
        setOutcome(wiring.registry, "prepare", {
          record: "prepared",
          failed: false,
          reason: null,
        });
        markReady(ledger, "prepare", { ok: true, record: "prepared" });
      },
      agent: { state: { messages: [] } },
    };
    const result = await spawnChildTicket(specFor("prepare"), {
      registry: wiring.registry,
      ledger,
      prepareChild: () => {
        calls.push("prepare");
        return { ok: true };
      },
      createSession: async () => ({ ok: true, session }),
    });

    expect(result.ok).toBe(true);
    expect(calls).toEqual(["prepare", "prompt"]);
  });

  test("a child context preparation refusal does not fail the child", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "prepare-fail");
    registerFork(ledger, { forkId: "prepare-fail", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const result = await spawnChildTicket(specFor("prepare-fail"), {
      registry: wiring.registry,
      ledger,
      prepareChild: () => ({ ok: false, code: "NO_CONTEXT" }),
      createSession: async () => ({
        ok: true,
        session: sessionOf("prepared anyway", {
          registry: wiring.registry,
          ledger,
          forkId: "prepare-fail",
        }),
      }),
    });

    expect(result.ok).toBe(true);
    expect(result.failed).toBe(false);
    expect(outcomeOf(wiring.registry, "prepare-fail").record).toContain("prepared anyway");
  });

  test("returns ok with the failed flag instead of throwing", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "direct");
    registerFork(ledger, { forkId: "d1", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const result = await spawnChildTicket(specFor("d1"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => {
        throw new Error("assembly failed");
      },
    });
    expect(result.ok).toBe(true);
    expect(result.failed).toBe(true);
    expect(result.reason).toContain("assembly failed");
    expect(outcomeOf(wiring.registry, "d1").failed).toBe(true);
  });

  test("leaves the fork running until the parent takes it", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "direct2");
    registerFork(ledger, { forkId: "d2", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    await spawnChildTicket(specFor("d2"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => ({
        ok: true,
        session: sessionOf("done", {
          registry: wiring.registry,
          ledger,
          forkId: "d2",
        }),
      }),
    });
    // The child returned: ready, not joined. Only the parent closes it.
    expect(outcomeOf(wiring.registry, "d2").record).toBe("done");
    expect(ledger.forks.d2.status).not.toBe(RUNNING);
    const taken = await waitForReady(wiring.registry, ledger, { ownerId: "root", levelKey: "L" });
    expect(taken.fork.forkId).toBe("d2");
  });

  test("a record frozen by scope_return is never overwritten by the spawner", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "direct3");
    registerFork(ledger, { forkId: "d3", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    // The child returned first and wrote its own record.
    const { setOutcome } = await import("../src/scope/fork-registry.mjs");
    setOutcome(wiring.registry, "d3", {
      record: "the child's own record",
      failed: false,
      reason: null,
    });
    markReady(ledger, "d3", { ok: true, record: "the child's own record" });
    await spawnChildTicket(specFor("d3"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => ({ ok: true, session: sessionOf("the spawner's later copy") }),
    });
    // The parent must read what the child froze, not a different rendering.
    expect(outcomeOf(wiring.registry, "d3").record).toBe("the child's own record");
  });

	test("a natural stop is not a return: the child is told to return, then published", async () => {
		const wiring = createForkWiring();
		const ledger = ledgerFor(wiring.registry, "natural-stop");
		registerFork(ledger, { forkId: "n1", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
		const messages = [];
		const prompts = [];
		const session = {
			messages,
			prompt: async (text) => {
				prompts.push(text);
				messages.push(assistant(prompts.length === 1 ? "did the work" : "returning"));
				if (prompts.length === 2) {
					expect(ledger.forks.n1.status).toBe(RUNNING);
					expect(outcomeOf(wiring.registry, "n1")).toBeNull();
					setOutcome(wiring.registry, "n1", {
						record: "the child's own record",
						failed: false,
						reason: null,
					});
					markReady(ledger, "n1", { ok: true, record: "the child's own record" });
				}
			},
			agent: { state: { messages, stopReason: "stop" } },
		};
		const result = await spawnChildTicket(specFor("n1"), {
			registry: wiring.registry,
			ledger,
			createSession: async () => ({ ok: true, session }),
		});
		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toBe(specFor("n1").receipt);
		expect(prompts[1]).toBe(childReturnNudge());
		expect(prompts[1]).toContain("scope_return");
		expect(prompts[1]).toContain("still unpublished");
		expect(result.failed).toBe(false);
		expect(ledger.forks.n1.status).toBe("ready");
		expect(outcomeOf(wiring.registry, "n1").record).toBe("the child's own record");
		const taken = await waitForReady(wiring.registry, ledger, { ownerId: "root", levelKey: "L" });
		expect(taken.fork.forkId).toBe("n1");
	});

  test("two natural stops are scolded, and the third turn returns once", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "natural-stop-twice");
    registerFork(ledger, { forkId: "n2", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const messages = [];
    const prompts = [];
    let joined = false;
    const parent = waitForReady(wiring.registry, ledger, { ownerId: "root", levelKey: "L" });
    parent.then(() => {
      joined = true;
    });
    const session = {
      messages,
      prompt: async (text) => {
        prompts.push(text);
        messages.push(assistant(`turn ${prompts.length}`));
        // A record published by a natural stop would wake the parked parent
        // here. Every stop before the third must leave it asleep.
        await Promise.resolve();
        await Promise.resolve();
        expect(joined).toBe(false);
        expect(outcomeOf(wiring.registry, "n2")).toBeNull();
        expect(ledger.forks.n2.status).toBe(RUNNING);
        if (prompts.length === 3) {
          setOutcome(wiring.registry, "n2", {
            record: "the child's own record",
            failed: false,
            reason: null,
          });
          markReady(ledger, "n2", { ok: true, record: "the child's own record" });
        }
      },
      agent: { state: { messages, stopReason: "stop" } },
    };
    const result = await spawnChildTicket(specFor("n2"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => ({ ok: true, session }),
    });
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toBe(specFor("n2").receipt);
    expect(prompts.slice(1).every((text) => text === childReturnNudge())).toBe(true);
    expect(result.failed).toBe(false);
    expect(outcomeOf(wiring.registry, "n2").record).toBe("the child's own record");
    const taken = await parent;
    expect(taken.ok).toBe(true);
    expect(taken.fork.forkId).toBe("n2");
  });

  test("repeated natural stops end as a failed record, never as a transcript", async () => {
    const wiring = createForkWiring();
    const ledger = ledgerFor(wiring.registry, "never-returns");
    registerFork(ledger, { forkId: "nr", ownerId: "root", levelKey: "L", fsm: "x", depth: 0 });
    const prompts = [];
    const session = {
      prompt: async (text) => {
        prompts.push(text);
      },
      agent: { state: { messages: [], stopReason: "stop" } },
    };
    const result = await spawnChildTicket(specFor("nr"), {
      registry: wiring.registry,
      ledger,
      createSession: async () => ({ ok: true, session }),
    });
    // One receipt and the bounded scold; the child never returns.
    expect(prompts[0]).toBe(specFor("nr").receipt);
    expect(prompts.length).toBe(3);
    expect(prompts.slice(1).every((text) => text === childReturnNudge())).toBe(true);
    expect(result.failed).toBe(true);
    const outcome = outcomeOf(wiring.registry, "nr");
    expect(outcome.failed).toBe(true);
    // Nothing the child wrote is handed over as a result.
    expect(outcome.record).toBe("");
    expect(ledger.forks.nr.outcome).toBe("failed");
  });
});

describe("bracket ledger sharing", () => {
  function registryWith(wiring) {
    return {
      forkWiring: () => wiring,
      ports: () => ({}),
      host: () => ({
        session: { conversationKey: conversationKeyOf },
        fork: { ledgerFor, adoptLedger },
      }),
    };
  }

  function managerOf(id) {
    return { getSessionId: () => id };
  }

  async function station(manager, registry) {
    const { SessionStation } = await import("../src/station/station.mjs");
    return createTestStation(SessionStation, manager, {}, {}, registry, null);
  }

  test("two stations of one conversation share the ledger", async () => {
    const wiring = createForkWiring();
    const registry = registryWith(wiring);
    const manager = managerOf("A");
    const first = await station(manager, registry);
    const second = await station(manager, registry);
    expect(first.brackets).toBe(second.brackets);
  });

  test("the station ledger is the registry ledger for that manager", async () => {
    const wiring = createForkWiring();
    const registry = registryWith(wiring);
    const manager = managerOf("A");
    const built = await station(manager, registry);
    expect(built.brackets).toBe(
      ledgerFor(wiring.registry, conversationKeyOf(manager)),
    );
  });

  test("two conversations keep separate ledgers", async () => {
    const wiring = createForkWiring();
    const registry = registryWith(wiring);
    const a = await station(managerOf("A"), registry);
    const b = await station(managerOf("B"), registry);
    expect(a.brackets).not.toBe(b.brackets);
  });

  test("a station with no registry falls back to its own ledger", async () => {
    const manager = managerOf("Z");
    const first = await station(manager, null);
    const second = await station(manager, null);
    expect(first.brackets).not.toBe(second.brackets);
  });

  test("the ledger survives a fresh station of the same conversation", async () => {
    const wiring = createForkWiring();
    const registry = registryWith(wiring);
    const manager = managerOf("A");
    const first = await station(manager, registry);
    first.brackets.forks.f1 = { forkId: "f1" };
    const rebuilt = await station(manager, registry);
    expect(rebuilt.brackets.forks.f1).toEqual({ forkId: "f1" });
  });
});
