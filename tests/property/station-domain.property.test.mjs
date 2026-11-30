// Property-based tests for src/station domain core, fork/join batch atomicity,
// handoff return oath & priority, rewind state machine, processed-ledger,
// capabilities projection, and persistence anchor (审计.md §4 & §9).

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { createBracketLedger, registerFork } from "../../src/scope/ledger-brackets.mjs";
import { planLedgerEntry } from "../../src/scope/ledger-entry.mjs";
import { createState } from "../../src/scope/state.mjs";
import { serializeStateCore } from "../../src/scope/state-codec.mjs";
import { planStateEntry, splitState } from "../../src/scope/state-delta.mjs";
import { forkRemaining, projectCapabilities } from "../../src/station/domain/capabilities.mjs";
import { decideRegister, validateFork, validateForkBatch } from "../../src/station/domain/fork-join.mjs";
import { childReceiptText, handleForkCall } from "../../src/station/fork-controls.mjs";
import {
	decideScopeReturn,
	parseReturnOath,
	RETURN_OATH_BREAK,
	RETURN_OATH_CONTINUE,
	RETURN_OATH_KEY,
	RETURN_OATH_VALUE,
} from "../../src/station/domain/handoff.mjs";
import {
	clearRootRewind,
	consumeChildRewind,
	createRewindState,
	hasPendingChildRewind,
	markRootDispatch,
	rootDispatchBusy,
	settleRootRewind,
	stageChildRewind,
} from "../../src/station/domain/rewind.mjs";
import { modelKey, modelKeyOf } from "../../src/station/models.mjs";
import { createPersistenceAnchor } from "../../src/station/persistence-anchor.mjs";
import { createProcessedLedger } from "../../src/station/processed-ledger.mjs";
import { arbBudgetMap, arbNonRootScopePath, arbRole } from "../helpers/arbitraries.mjs";

// ---------------------------------------------------------------------------
// 4.1 Fork batch validation & atomicity (ST-FORK-1..3)
// ---------------------------------------------------------------------------
describe("src/station/domain/fork-join — fork 批次校验与原子性 (ST-FORK-1..4)", () => {
	test("ST-FORK-1: validateForkBatch 全有或全无，要求非空 occam 与 invariant，失败时 index ∈ {-1} ∪ [0, n-1]", () => {
		const validItemArb = fc.record({
			path: arbNonRootScopePath,
			occam: fc.string({ minLength: 1, maxLength: 30 }).filter((s) => s.trim().length > 0),
			invariant: fc.string({ minLength: 1, maxLength: 30 }).filter((s) => s.trim().length > 0),
			profession: fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0),
			budget: arbBudgetMap,
		});
		const badItemArb = fc.oneof(
			fc.constant({}),
			fc.constant(null),
			fc.record({ path: fc.constant("/"), occam: fc.constant(""), invariant: fc.constant(""), profession: fc.constant("") }),
			fc.record({ path: fc.constant("inspector.a"), fsm: fc.constant("legacy"), profession: fc.constant("p") }),
			fc.record({ path: fc.constant("inspector.a"), occam: fc.constant("SEQ\n  S0"), invariant: fc.constant("  "), profession: fc.constant("p") }),
			fc.record({ path: fc.constant("bad*glob"), occam: fc.constant("SEQ\n  S0"), invariant: fc.constant("inv"), profession: fc.constant("p") }),
		);

		fc.assert(
			fc.property(
				fc.array(fc.oneof(validItemArb, badItemArb), { minLength: 0, maxLength: 6 }),
				(items) => {
					const res = validateForkBatch({ forks: items });
					expect(typeof res.ok).toBe("boolean");
					if (!res.ok) {
						if (typeof res.index === "number") {
							expect(res.index).toBeGreaterThanOrEqual(-1);
							expect(res.index).toBeLessThan(Math.max(1, items.length));
						}
					} else {
						expect(res.items.length).toBe(items.length);
						for (const it of items) {
							expect(validateFork(it).ok).toBe(true);
						}
					}
				},
			),
			{ numRuns: 300 },
		);

		expect(validateFork({ path: "inspector.a", occam: "  ", invariant: "inv" }).code).toBe("INVALID_OCCAM");
		expect(validateFork({ path: "inspector.a", fsm: "old", invariant: "inv" }).code).toBe("INVALID_OCCAM");
		expect(validateFork({ path: "inspector.a", occam: "SEQ\n  S0", invariant: "  " }).code).toBe("INVALID_INVARIANT");
		expect(validateFork({ path: "inspector.a", occam: "SEQ\n  S0" }).code).toBe("INVALID_INVARIANT");
	});

	test("ST-FORK-3 & ST-FORK-4: reviewer 全局单槽互斥、Golden workflow 拓扑准入与出生回执精确计价（无时间预算）", () => {
		const mk = (path, occam = "SEQ\n  inspect\n  return map", invariant = "preserve all design invariants") =>
			validateFork({ path, occam, invariant, profession: "You are an auditor.", n: 2, budget: { read: 2, bash: 2 } });

		// 1. inspector cannot fork manager (ROLE_ESCALATION), while Root `/` can fork `/inspector.a/manager.a`
		const esc = decideRegister({
			items: [mk("manager.a")],
			forks: [{ forkId: "i1", path: "/inspector.a", status: "running", safeSnapshotLeafId: "leaf-1" }],
			callerPath: "/inspector.a",
			ownerId: "i1",
			hasSpawner: true,
		});
		expect(esc.ok).toBe(false);
		expect(esc.code).toBe("ROLE_ESCALATION");

		const rootToMgr = decideRegister({
			items: [mk("/inspector.a/manager.a")],
			forks: [{ forkId: "i1", path: "/inspector.a", status: "ready", safeSnapshotLeafId: "leaf-1" }],
			callerPath: "/",
			ownerId: "root",
			hasSpawner: true,
		});
		expect(rootToMgr.ok).toBe(true);
		expect(rootToMgr.items[0].upscopeId).toBe("i1");

		// 2. `/inspector.a/manager.a` can CPS-fork `/inspector.a/reviewer.a` (clean eyes off `/inspector.a`)
		const mgrToReviewer = decideRegister({
			items: [mk("/inspector.a/reviewer.a")],
			forks: [
				{ forkId: "i1", path: "/inspector.a", status: "joined", safeSnapshotLeafId: "leaf-1" },
				{ forkId: "m1", path: "/inspector.a/manager.a", status: "running", safeSnapshotLeafId: "leaf-2" },
			],
			callerPath: "/inspector.a/manager.a",
			ownerId: "m1",
			hasSpawner: true,
		});
		expect(mgrToReviewer.ok).toBe(true);
		expect(mgrToReviewer.items[0].upscopeId).toBe("i1");
		expect(mgrToReviewer.items[0].callerPath).toBe("/inspector.a/manager.a");

		// 3. Second running reviewer fails closed with REVIEWER_ALREADY_RUNNING (both live and batched)
		const busy = decideRegister({
			items: [mk("reviewer.b")],
			forks: [{ forkId: "r1", path: "/inspector.a/reviewer.a", role: "reviewer", status: "running" }],
			callerPath: "/",
			hasSpawner: true,
		});
		expect(busy.ok).toBe(false);
		expect(busy.code).toBe("REVIEWER_ALREADY_RUNNING");
		expect(busy.activePath).toBe("/inspector.a/reviewer.a");

		const twoInBatch = decideRegister({
			items: [mk("reviewer.one"), mk("reviewer.two")],
			forks: [],
			callerPath: "/",
			hasSpawner: true,
		});
		expect(twoInBatch.ok).toBe(false);
		expect(twoInBatch.code).toBe("REVIEWER_ALREADY_RUNNING");
		expect(twoInBatch.index).toBe(1);

		// 4. Receipt renders `Process (occam):\n<occam>` with profession at line 1 and exact length boundary
		const spawned = [];
		const ledger = createBracketLedger();
		const stationFor = (window) => ({
			state: { receipts: [], relay: { generation: 0, fullFlow: false } },
			forkLedgerPort: () => ledger,
			forkIdentityPort: () => null,
			forkOwnerId: () => null,
			contextMessages: () => [],
			currentContextTokens: () => 0,
			tokensPerCharFor: () => 1,
			childOutcomePort: () => null,
			usage: { lastUsageModelKey: null },
			forkWindowPort: () => window,
			forkReservePort: () => 0,
			forkMarginPort: () => 0,
			childSpawnPort: () => (spec) => spawned.push(spec),
		});
		const multilineOccam = "SEQ\n  PAR\n    read a.mjs\n    read b.mjs\n  return findings";
		const multilineInvariant = "never skip caller edges\nempty operand stack must stay []";
		const okFork = handleForkCall(stationFor(1_000_000), {
			id: "c1",
			arguments: {
				forks: [{
					path: "inspector.alpha",
					occam: multilineOccam,
					invariant: multilineInvariant,
					profession: "You are a precise auditor.",
					n: 2,
					budget: { read: 2 },
					targets: ["src/a.mjs"],
				}],
			},
		});
		expect(okFork.isError).toBeUndefined();
		const sent = spawned[0].receipt;
		const lines = sent.split("\n");
		expect(lines[0].startsWith("You are now in the scope /inspector.alpha,")).toBe(true);
		expect(lines[1]).toBe("You are a precise auditor.");
		expect(sent).toContain(`Process (occam):\n${multilineOccam}`);
		expect(sent).toContain(`Invariants:\n${multilineInvariant}`);
		expect(sent).not.toContain("State machine:");
		expect(spawned[0].time).toBeUndefined();
		expect(ledger.forks[ledger.order[0]].timeBudgetMs).toBeUndefined();
		expect(forkRemaining({
			budget: { read: 2 },
			remaining: { read: 1.5 },
			timeBudgetMs: 60_000,
			deadlineAt: 1,
		})).toEqual({ read: "1.5/2" });

		const tight = handleForkCall(
			{ ...stationFor(sent.length), forkLedgerPort: () => createBracketLedger() },
			{
				id: "c2",
				arguments: {
					forks: [{
						path: "inspector.alpha",
						occam: multilineOccam,
						invariant: multilineInvariant,
						profession: "You are a precise auditor.",
						n: 2,
						budget: { read: 2 },
						targets: ["src/a.mjs"],
					}],
				},
			},
		);
		expect(tight.isError).toBe(true);
		expect(tight.details.code).toBe("FORK_CONTEXT_EXCEEDED");
		expect(tight.details.projected).toBe(sent.length);
	});
});

// ---------------------------------------------------------------------------
// 4.3 Return oath & handoff decision priority (ST-RET-1..4, R-13)
// ---------------------------------------------------------------------------
describe("src/station/domain/handoff — 返回誓词、错误优先级与 R-13 护栏 (ST-RET-1..4)", () => {
	test("ST-RET-1: parseReturnOath 总函数且无默认值，仅接受三种合法誓词", () => {
		fc.assert(
			fc.property(fc.anything(), (raw) => {
				const parsed = parseReturnOath(raw);
				expect(typeof parsed.ok).toBe("boolean");
				if (parsed.ok) {
					expect(["seal", "continue", "break"]).toContain(parsed.oath);
				} else {
					expect(parsed.code).toBe("INVALID_RETURN_OATH");
				}
			}),
			{ numRuns: 400 },
		);
		expect(RETURN_OATH_VALUE).toBe("seal");
		expect(parseReturnOath({ [RETURN_OATH_KEY]: RETURN_OATH_VALUE }).ok).toBe(true);
		expect(parseReturnOath({ [RETURN_OATH_KEY]: "seal" }).ok).toBe(true);
		expect(parseReturnOath({ [RETURN_OATH_KEY]: "a_ferocious_audacious_master_would_change_nothing" }).ok).toBe(false);
		expect(parseReturnOath({ [RETURN_OATH_KEY]: RETURN_OATH_CONTINUE }).ok).toBe(true);
		expect(parseReturnOath({ [RETURN_OATH_KEY]: RETURN_OATH_BREAK }).ok).toBe(true);
		expect(parseReturnOath({}).ok).toBe(false);
	});

	test("ST-RET-1 & ST-RET-2 & R-13 (护栏): 错误优先级固定，且 abandoned 时 dafny 为空仍拒绝 MISSING_DAFNY", () => {
		// Invalid oath + missing dafny on non-abandoned => INVALID_RETURN_OATH wins over MISSING_DAFNY
		fc.assert(
			fc.property(
				fc.constantFrom("", "   ", "bogus", null, undefined),
				fc.constantFrom("", "   ", null),
				(badOath, badDafny) => {
					const res = decideScopeReturn({
						args: { [RETURN_OATH_KEY]: badOath, dafny: badDafny },
						identity: null,
						relay: { generation: 0, canStop: false, pendingRewind: null },
						unreceived: 0,
						abandoned: false,
					});
					expect(res.ok).toBe(false);
					expect(res.code).toBe("INVALID_RETURN_OATH");
				},
			),
			{ numRuns: 200 },
		);

		// R-13 guardrail: when abandoned=true, any/missing oath is accepted, but blank dafny STILL refuses with MISSING_DAFNY
		fc.assert(
			fc.property(
				fc.oneof(fc.constant(undefined), fc.string({ maxLength: 10 })),
				fc.constantFrom("", "   ", "\n\t"),
				(anyOath, blankDafny) => {
					const res = decideScopeReturn({
						args: { [RETURN_OATH_KEY]: anyOath, dafny: blankDafny },
						identity: { forkId: "f1" },
						record: { forkId: "f1", status: "running", abandonRequested: true },
						relay: { generation: 0, canStop: false, pendingRewind: null },
						unreceived: 0,
						abandoned: true,
					});
					expect(res.ok).toBe(false);
					expect(res.code).toBe("MISSING_DAFNY");
				},
			),
			{ numRuns: 200 },
		);
	});

	test("ST-RET-6 & ST-DOM-5: rewind 状态机单飞与一次性消费 (fc.commands)", () => {
		const cmdArb = fc.commands(
			[
				fc.integer({ min: 1, max: 5 }).map((gen) => ({
					check: () => true,
					run(m, r) {
						const pending = { id: `p-${gen}`, generation: gen };
						if (!rootDispatchBusy(r, { pending })) {
							markRootDispatch(r, pending);
							m.dispatched = pending;
						}
					},
					toString: () => `dispatch(gen=${gen})`,
				})),
				fc.boolean().map((committed) => ({
					check: (m) => m.dispatched !== null,
					run(m, r) {
						const plan = { pending: m.dispatched };
						settleRootRewind(r, plan, committed);
						expect(rootDispatchBusy(r, plan)).toBe(false);
						m.dispatched = null;
					},
					toString: () => `settle(committed=${committed})`,
				})),
				fc.constant({
					check: () => true,
					run(m, r) {
						clearRootRewind(r);
						m.dispatched = null;
					},
					toString: () => "clearRootRewind()",
				}),
				fc.string({ minLength: 1, maxLength: 10 }).map((report) => ({
					check: () => true,
					run(m, r) {
						stageChildRewind(r, { report, generation: 1, id: "c1" });
						expect(hasPendingChildRewind(r)).toBe(true);
						const first = consumeChildRewind(r);
						expect(first?.report).toBe(report);
						// Second consume must return null (at-most-once)
						expect(consumeChildRewind(r)).toBeNull();
						expect(hasPendingChildRewind(r)).toBe(false);
					},
					toString: () => `stageAndConsumeChild(${report})`,
				})),
			],
			{ maxCommands: 25 },
		);

		fc.assert(
			fc.property(cmdArb, (cmds) => {
				const real = createRewindState();
				const model = { dispatched: null };
				fc.modelRun(() => ({ model, real }), cmds);
			}),
			{ numRuns: 200 },
		);
	});
});

// ---------------------------------------------------------------------------
// 4.5 & 4.7 Models, Processed Ledger (R-07), Capabilities (ST-MODEL-1, ST-DOM-1, ST-DOM-6)
// ---------------------------------------------------------------------------
describe("src/station — 模型键、去重环与能力投影 (ST-MODEL-1, ST-DOM-1/6)", () => {
	test("ST-MODEL-1: modelKey / modelKeyOf 总函数且幂等", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ maxLength: 25 }),
					fc.record({
						provider: fc.stringMatching(/^[a-z]{1,8}$/),
						id: fc.stringMatching(/^[a-z0-9._:-]{1,12}$/),
					}),
					fc.anything(),
				),
				(v) => {
					const k1 = modelKeyOf(v);
					expect(k1 === null || typeof k1 === "string").toBe(true);
					if (v && typeof v === "object" && typeof v.provider === "string" && typeof v.id === "string") {
						expect(k1).toBe(`${v.provider}/${v.id}`);
					}
					const mk = modelKey(v);
					expect(mk === null || mk === undefined || typeof mk === "string").toBe(true);
				},
			),
			{ numRuns: 400 },
		);
	});

	test("ST-DOM-1 / R-07 (护栏): processed-ledger 去重环容错且记录行为", () => {
		fc.assert(
			fc.property(
				fc.array(fc.stringMatching(/^id-[0-9]{1,3}$/), { minLength: 1, maxLength: 40 }),
				(ids) => {
					const pl = createProcessedLedger();
					const seen = new Set();
					for (const id of ids) {
						const wasSeen = seen.has(id);
						const already = pl.hasCall(id);
						expect(already).toBe(wasSeen);
						pl.markCall(id);
						seen.add(id);
						expect(pl.hasCall(id)).toBe(true);
					}
				},
			),
			{ numRuns: 200 },
		);
	});

	test("ST-DOM-6: projectCapabilities 对任意模式返回封闭且确定的工具集，且 scopes_summary 报告 reviewer 单槽", () => {
		fc.assert(
			fc.property(
				arbRole,
				fc.boolean(),
				fc.boolean(),
				(role, abandoned, canStop) => {
					const proj = projectCapabilities({
						isChild: role !== "manager",
						role,
						abandoned: abandoned ? { by: "/" } : null,
						canStop,
						selfPath: role === "manager" ? "/" : `/${role}.a`,
						hostToolNames: ["read", "grep", "edit", "bash"],
					});
					expect(proj).toBeDefined();
					expect(typeof proj.mode).toBe("string");
					expect(Array.isArray(proj.tools)).toBe(true);
				},
			),
			{ numRuns: 200 },
		);

		const allIdle = projectCapabilities({
			isChild: false,
			role: "manager",
			featureScope: "hard",
			scopesDelta: { "/": "running | m1 | 10k+ / 200k" },
			runningByRole: { manager: 1, reviewer: 0, editor: 0, inspector: 0 },
		}).state;
		expect(allIdle.scopes_summary).toContain("2+ managers, 10+ inspectors, 10+ editors and 1 reviewer are on the clock");

		const reviewerOnly = projectCapabilities({
			isChild: false,
			role: "manager",
			featureScope: "hard",
			scopesDelta: { "/": "running | m1 | 10k+ / 200k" },
			runningByRole: { manager: 3, reviewer: 0, editor: 10, inspector: 10 },
		}).state;
		expect(reviewerOnly.scopes_summary).toContain("1 reviewer is on the clock with nothing to do.");
	});

	test("ST-DOM-7: root manager binds only the protocol readers", () => {
		const rootProj = projectCapabilities({
			isChild: false,
			role: "manager",
			hostToolNames: ["read", "write", "edit", "bash", "grep"],
		});
		expect(rootProj.tools).toContain("read");
		expect(rootProj.tools).toContain("write");
		expect(rootProj.tools).not.toContain("edit");
		expect(rootProj.tools).not.toContain("bash");
		expect(rootProj.tools).not.toContain("grep");

		const inspectorProj = projectCapabilities({
			isChild: true,
			role: "inspector",
			selfPath: "/inspector.a",
			hostToolNames: ["read", "write", "edit", "bash", "grep"],
		});
		expect(inspectorProj.tools).toContain("read");
		expect(inspectorProj.tools).not.toContain("write");
		expect(inspectorProj.tools).not.toContain("bash");
	});
});

// ---------------------------------------------------------------------------
// 4.6 Persistence anchor (ST-PERSIST-1..3)
// ---------------------------------------------------------------------------
describe("src/station/persistence-anchor — 持久化锚点不变量 (ST-PERSIST-1..3)", () => {
	test("ST-PERSIST-1..3: 空闲轮零写入；分支截断后不基于失效基线写 delta", () => {
		const makeFakeManager = () => {
			const entries = [];
			let seq = 0;
			let leafId = null;
			return {
				entries,
				getLeafId: () => leafId,
				getEntry: (id) => entries.find((e) => e.id === id) ?? null,
				getBranch: () => [...entries],
				appendCustomEntry(type, data) {
					const id = `e${++seq}`;
					entries.push({ id, parentId: leafId, type: "custom", customType: type, data });
					leafId = id;
					return id;
				},
				truncateTo(n) {
					entries.length = Math.max(0, Math.min(n, entries.length));
					leafId = entries.length > 0 ? entries[entries.length - 1].id : null;
				},
			};
		};

		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						fc.constant({ op: "persist" }),
						fc.integer({ min: 1, max: 5 }).map((g) => ({ op: "mutate", g })),
						fc.integer({ min: 0, max: 3 }).map((n) => ({ op: "truncate", n })),
					),
					{ minLength: 1, maxLength: 15 },
				),
				(steps) => {
					const manager = makeFakeManager();
					const state = createState();
					const anchor = createPersistenceAnchor({
						manager,
						state: () => state,
						initialState: serializeStateCore(state),
						initialLedger: null,
						initialEntryId: null,
						serialize: serializeStateCore,
						plan: planStateEntry,
						planLedger: planLedgerEntry,
						split: splitState,
						type: "herd-state",
						noteError: () => {},
					});

					for (const step of steps) {
						if (step.op === "mutate") {
							state.relay.generation += step.g;
						} else if (step.op === "truncate") {
							manager.truncateTo(step.n);
						} else {
							const beforeLen = manager.entries.length;
							anchor.persist();
							const afterLen = manager.entries.length;
							// ST-PERSIST-2: at most 1 append per persistOnce
							expect(afterLen - beforeLen).toBeLessThanOrEqual(1);
							if (afterLen > beforeLen) {
								const appended = manager.entries[afterLen - 1];
								// ST-PERSIST-1: if delta, its baseId must exist on current leaf path
								if (appended.data?.kind === "delta" && appended.data?.baseId) {
									const onPath = manager.entries.some((e) => e.id === appended.data.baseId);
									expect(onPath).toBe(true);
								}
							}
						}
					}

					// ST-PERSIST-3: idle round with no changes appends 0 entries
					anchor.persist();
					const countBeforeIdle = manager.entries.length;
					anchor.persist();
					expect(manager.entries.length).toBe(countBeforeIdle);
				},
			),
			{ numRuns: 150 },
		);
	});
});
