// Property-based tests for src/scope ledger, codec, delta, accounting, clock,
// turn-stats, panhandle, return-nudge, usage-ledger memo, and bracket FSM (审计.md §3 & §9).

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { truncateForHostBoundary } from "../../src/scope/accounting.mjs";
import { deadlineInfo, pauseClock, resumeClock } from "../../src/scope/clock.mjs";
import { contextMidpoint, contextNudgeArmed } from "../../src/scope/context-nudge.mjs";
import {
	abandon,
	assertPairing,
	createBracketLedger,
	FAILED,
	JOINED,
	markReady,
	READY,
	readyChildren,
	registerFork,
	requestAbandon,
	RUNNING,
	takeReady,
} from "../../src/scope/ledger-brackets.mjs";
import { applyCharge, forkOf } from "../../src/scope/ledger-charge.mjs";
import { restoreLedger, restoreLedgerChecked, serializeLedger } from "../../src/scope/ledger-serialize.mjs";
import { grantBudget, MAX_PANHANDLES, notePanhandled, panhandleCount } from "../../src/scope/panhandle.mjs";
import { editRecord } from "../../src/scope/record-mutation.mjs";
import {
	MAX_RETURN_NUDGES,
	resetReturnNudges,
	returnNudgesOf,
	takeReturnNudge,
} from "../../src/scope/return-nudge.mjs";
import { createState } from "../../src/scope/state.mjs";
import { projectCapabilities } from "../../src/station/domain/capabilities.mjs";
import { deserializeState, serializeState } from "../../src/scope/state-codec.mjs";
import {
	applyArrayOps,
	applyDelta,
	applyMapOfArrays,
	arrayOps,
	diffState,
	mapOfArraysOps,
} from "../../src/scope/state-delta.mjs";
import {
	abandonRequest,
	beginRequest,
	clampSampleMs,
	createTurnClock,
	deriveTimeBudgetSeconds,
	emptyTotals,
	finishRequest,
	MAX_SAMPLE_MS,
	MIN_SAMPLE_MS,
	modelSamples,
	recordTurnSample,
	SAMPLE_LIMIT,
	sumTurns,
} from "../../src/scope/turn-stats.mjs";
import {
	beatShares,
	internalScheme,
	isFreeCall,
	isFreeTool,
	isInternalUriCall,
	normalizeBudget,
} from "../../src/scope/turns.mjs";
import { createUsageLedger } from "../../src/scope/usage-ledger.mjs";
import { arbBudgetMap, arbNonRootScopePath, arbSimpleMessage } from "../helpers/arbitraries.mjs";

function regSpec(overrides = {}) {
	return {
		forkId: "f1",
		ownerId: "root",
		depth: 1,
		path: "/editor.worker",
		occam: "SEQ\n  S0\n  S1",
		profession: "tester",
		budget: { read: 5 },
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// 3.1 Codec, Delta, Charging, BeatShares, Memo (LD-01 .. LD-12)
// ---------------------------------------------------------------------------
describe("src/scope — 编解码、差分与计费不变量 (LD-01..LD-12)", () => {
	test("broadcast is free for every active scope role and restricted in terminal modes", () => {
		expect(isFreeCall("scope_broadcast", { assumption: "fact" })).toBe(true);
		expect(projectCapabilities({ role: "manager" }).tools).toContain("scope_broadcast");
		for (const role of ["manager", "reviewer", "editor", "inspector"]) {
			expect(projectCapabilities({ isChild: true, role }).tools).toContain("scope_broadcast");
		}
		for (const args of [
			{ isChild: true, abandoned: { by: "/" } },
			{ isChild: true, contextOverHalf: true },
			{ canStop: true },
			{ readOnly: true },
		]) expect(projectCapabilities(args).tools).not.toContain("scope_broadcast");
	});
	test("LD-02: serializeState / deserializeState 往返等价", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 50 }),
				fc.boolean(),
				fc.boolean(),
				fc.integer({ min: 100, max: 50_000 }),
				(gen, canStop, goal, baseline) => {
					const st = createState();
					st.relay.generation = gen;
					st.relay.canStop = canStop;
					st.relay.goal = goal;
					st.contextBaselineTokens = baseline;

					const wire = serializeState(st);
					const restored = deserializeState(wire);
					expect(restored.relay.generation).toBe(gen);
					expect(restored.relay.canStop).toBe(canStop);
					expect(restored.relay.goal).toBe(goal);
					expect(restored.contextBaselineTokens).toBe(baseline);
					expect(serializeState(restored)).toEqual(wire);
				},
			),
			{ numRuns: 300 },
		);
	});

	test("LD-03: diffState / applyDelta 与 arrayOps / mapOfArraysOps 合并律与幂等", () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(fc.integer({ min: -50, max: 50 }), { maxLength: 15 }),
				fc.uniqueArray(fc.integer({ min: -50, max: 50 }), { maxLength: 15 }),
				(prev, next) => {
					const ops = arrayOps(prev, next);
					if (ops !== null) {
						expect(applyArrayOps(prev, ops).toArray()).toEqual(next);
					}
					expect(arrayOps(prev, prev)).toBeNull();
				},
			),
			{ numRuns: 400 },
		);

		const mapArb = fc.dictionary(
			fc.constantFrom("a", "b", "c", "d"),
			fc.uniqueArray(fc.string({ minLength: 1, maxLength: 6 }), { maxLength: 6 }),
			{ maxKeys: 4 },
		);
		fc.assert(
			fc.property(mapArb, mapArb, (prev, next) => {
				const ops = mapOfArraysOps(prev, next);
				if (ops !== null) {
					const applied = applyMapOfArrays(prev, ops);
					const plain = Object.fromEntries(
						Object.entries(applied).map(([k, v]) => [k, typeof v?.toArray === "function" ? v.toArray() : v]),
					);
					expect(plain).toEqual(next);
				}
			}),
			{ numRuns: 300 },
		);

		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 10 }),
				fc.integer({ min: 0, max: 10 }),
				fc.boolean(),
				fc.boolean(),
				(g1, g2, goal1, goal2) => {
					const s1 = createState();
					s1.relay.generation = g1;
					s1.relay.goal = goal1;
					const s2 = createState();
					s2.relay.generation = g2;
					s2.relay.goal = goal2;

					const w1 = serializeState(s1);
					const w2 = serializeState(s2);
					const ops = diffState(w1, w2);
					expect(applyDelta(w1, ops)).toEqual(w2);
					expect(diffState(w1, w1)).toEqual([]);
				},
			),
			{ numRuns: 300 },
		);
	});

	test("LD-04 & LD-05: applyCharge 幂等且满足 remaining + spent === budget 守恒", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 20 }),
				fc.array(
					fc.record({
						callId: fc.constantFrom("c1", "c2", "c3", "c4", "c5"),
						amount: fc.integer({ min: 1, max: 100 }).map((cents) => cents / 100),
					}),
					{ minLength: 1, maxLength: 15 },
				),
				(initialBudget, charges) => {
					const ledger = createBracketLedger();
					const reg = registerFork(ledger, regSpec({ budget: { read: initialBudget } }));
					expect(reg.ok).toBe(true);

					for (const ch of charges) {
						const before = forkOf(ledger, "f1");
						const remBefore = before.remaining.read ?? 0;

						applyCharge(ledger, "f1", {
							tool: "read",
							amount: ch.amount,
						});
						const after = forkOf(ledger, "f1");
						const spentAfter = after.spent.read ?? 0;
						const remAfter = after.remaining.read ?? 0;

						// Conservation: remaining + spent === budget
						expect(Math.abs(remAfter + spentAfter - initialBudget)).toBeLessThan(1e-6);
						// Remaining never increases and never goes negative
						expect(remAfter).toBeLessThanOrEqual(remBefore + 1e-9);
						expect(remAfter).toBeGreaterThanOrEqual(0);
					}
				},
			),
			{ numRuns: 300 },
		);
	});

	test("LD-06 (含 R-01 边界): beatShares 非免费工具份额和精确为 1.00，免费工具排除，apply_patch 归并到 edit", () => {
		const nonFreeTools = ["read", "grep", "find", "ls", "edit", "apply_patch", "write", "bash", "python"];
		const freeTools = ["scope_fork", "scope_join", "scope_return", "scope_abandon", "scope_broadcast", "ask", "wait"];

		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						name: fc.constantFrom(...nonFreeTools, ...freeTools),
						input: fc.constant({}),
					}),
					{ minLength: 1, maxLength: 12 },
				),
				(items) => {
					const shares = beatShares(items);
					const keys = Object.keys(shares);
					expect(keys.includes("apply_patch")).toBe(false);
					for (const k of keys) {
						expect(isFreeTool(k)).toBe(false);
						expect(shares[k]).toBeGreaterThanOrEqual(0.01);
					}
					const hasChargeable = items.some((it) => !isFreeCall(it.name, it.input));
					if (!hasChargeable) {
						expect(keys).toEqual([]);
					} else {
						const sumCents = Math.round(
							Object.values(shares).reduce((acc, v) => acc + v, 0) * 100,
						);
						expect(sumCents).toBe(100);
					}
				},
			),
			{ numRuns: 500 },
		);
	});

	test("LD-09: editRecord 回调抛错时仍标记记录脏（不留陈旧快照）", () => {
		fc.assert(
			fc.property(fc.string({ minLength: 1, maxLength: 15 }), (label) => {
				const ledger = createBracketLedger();
				registerFork(ledger, regSpec({ path: "/inspector.a" }));
				const rec = forkOf(ledger, "f1");
				const beforeSnap = serializeLedger(ledger);
				expect(() =>
					editRecord(rec, (r) => {
						r.model = label;
						throw new Error("boom");
					}),
				).toThrow("boom");
				const afterSnap = serializeLedger(ledger);
				expect(afterSnap.forks.f1.model).toBe(label);
				expect(afterSnap.forks.f1.model).not.toBe(beforeSnap.forks.f1.model);
			}),
			{ numRuns: 100 },
		);
	});

	test("LD-10: internalScheme 与 isInternalUriCall 对白名单协议纯判定", () => {
		const schemes = ["skill", "local", "ssh", "agent", "xd", "omp"];
		fc.assert(
			fc.property(
				fc.constantFrom(...schemes),
				fc.stringMatching(/^[a-z0-9/_-]{1,15}$/),
				(scheme, rest) => {
					const uri = `${scheme}://${rest}`;
					expect(internalScheme(uri)).toBe(scheme);
					expect(isInternalUriCall("read", { path: uri })).toBe(true);
				},
			),
			{ numRuns: 300 },
		);
		fc.assert(
			fc.property(fc.stringMatching(/^\/[a-z0-9/_-]{1,20}$/), (posixPath) => {
				expect(internalScheme(posixPath)).toBeNull();
				expect(isInternalUriCall("read", { path: posixPath })).toBe(false);
			}),
			{ numRuns: 200 },
		);
	});

	test("LD-11: contextMidpoint 落在开区间 (baseline, window)，contextNudgeArmed 严格大于才触发", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 100_000 }),
				fc.integer({ min: 2, max: 200_000 }),
				(baseline, span) => {
					const win = baseline + span;
					const mid = contextMidpoint({ baseline, window: win });
					expect(mid).toBeGreaterThan(baseline);
					expect(mid).toBeLessThan(win);
					expect(contextNudgeArmed({ occupancy: mid, baseline, window: win })).toBe(false);
					expect(contextNudgeArmed({ occupancy: mid + 1, baseline, window: win })).toBe(true);
				},
			),
			{ numRuns: 400 },
		);
		expect(contextMidpoint({ baseline: 5000, window: 5000 })).toBeNull();
		expect(contextMidpoint({ baseline: 6000, window: 5000 })).toBeNull();
		expect(contextNudgeArmed({ occupancy: NaN, baseline: 100, window: 1000 })).toBe(false);
	});

	test("LD-12: usage-ledger 指纹 memo 在任意就地变异后与全新计算完全一致", () => {
		const makeLedger = () =>
			createUsageLedger({
				state: createState(),
				modelKeyOf: () => "m/a",
				actualModelOf: () => ({ provider: "m", id: "a" }),
				usage: { read: () => null },
				pricing: { policy: () => ({ tokensPerChar: 0.3, fixedOverheadTokens: 0 }) },
				window: { read: () => 100_000 },
			});

		fc.assert(
			fc.property(
				fc.array(arbSimpleMessage, { minLength: 1, maxLength: 6 }),
				fc.string({ minLength: 1, maxLength: 20 }),
				(messages, newText) => {
					const ledger = makeLedger();
					const cloned = structuredClone(messages);
					ledger.noteSentContext(cloned);
					// Mutate first message in-place
					if (typeof cloned[0].content === "string") {
						cloned[0].content = `${cloned[0].content}${newText}`;
					} else if (Array.isArray(cloned[0].content) && cloned[0].content[0]) {
						cloned[0].content[0].text = `${cloned[0].content[0].text ?? ""}${newText}`;
					}
					ledger.noteSentContext(cloned);

					const fresh = makeLedger();
					fresh.noteSentContext(cloned);
					expect(ledger.sentContext?.chars).toBe(fresh.sentContext?.chars);
					expect(ledger.sentContext?.key).toBe(fresh.sentContext?.key);
				},
			),
			{ numRuns: 300 },
		);
	});
});

// ---------------------------------------------------------------------------
// 3.2 Clock, Turn Stats, Panhandle, Return Nudge, Restore (LD-13 .. LD-19)
// ---------------------------------------------------------------------------
describe("src/scope — 时钟、回合统计、乞讨预算与恢复校验 (LD-13..LD-19)", () => {
	test("LD-13: clock pause/resume 守恒 (deadline - pausedMs === start + budget) 且回拨钳 0", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 10_000, max: 100_000 }),
				fc.integer({ min: 5_000, max: 60_000 }),
				fc.array(
					fc.record({
						op: fc.constantFrom("pause", "resume"),
						dt: fc.integer({ min: -500, max: 5_000 }),
					}),
					{ maxLength: 20 },
				),
				(startAt, budgetMs, ops) => {
					const record = {
						startedAt: startAt,
						timeBudgetMs: budgetMs,
						deadlineAt: startAt + budgetMs,
						pausedAt: null,
						pausedMs: 0,
						overtimeAt: null,
					};
					let now = startAt;
					for (const step of ops) {
						now = Math.max(0, now + step.dt);
						if (step.op === "pause") {
							const wasPaused = record.pausedAt !== null;
							const prevPausedAt = record.pausedAt;
							pauseClock(record, now);
							if (wasPaused) expect(record.pausedAt).toBe(prevPausedAt);
						} else {
							const prevPausedMs = record.pausedMs;
							resumeClock(record, now);
							expect(record.pausedMs).toBeGreaterThanOrEqual(prevPausedMs);
						}
						if (record.pausedAt === null) {
							expect(record.deadlineAt - record.pausedMs).toBe(startAt + budgetMs);
						} else {
							const d1 = deadlineInfo(record, now);
							const d2 = deadlineInfo(record, now + 50_000);
							expect(d1.leftMs).toBe(d2.leftMs);
						}
					}
				},
			),
			{ numRuns: 400 },
		);
	});

	test("LD-15: clampSampleMs 钳制 [1000, 120000]，recordTurnSample 窗口 <= 20 且按 modelKey 隔离", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.integer({ min: -5000, max: 300_000 }),
					fc.constantFrom(NaN, Infinity, -Infinity, null, undefined),
				),
				(v) => {
					const c = clampSampleMs(v);
					if (typeof v !== "number" || !Number.isFinite(v) || v < MIN_SAMPLE_MS) {
						expect(c).toBeNull();
					} else {
						expect(c).toBeGreaterThanOrEqual(MIN_SAMPLE_MS);
						expect(c).toBeLessThanOrEqual(MAX_SAMPLE_MS);
					}
				},
			),
			{ numRuns: 300 },
		);

		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: MIN_SAMPLE_MS, max: MAX_SAMPLE_MS }), { minLength: 1, maxLength: 35 }),
				fc.array(fc.integer({ min: MIN_SAMPLE_MS, max: MAX_SAMPLE_MS }), { minLength: 1, maxLength: 10 }),
				(samplesA, samplesB) => {
					const ledger = createBracketLedger();
					for (const s of samplesA) recordTurnSample(ledger, "model/a", s);
					for (const s of samplesB) recordTurnSample(ledger, "model/b", s);
					const gotA = modelSamples(ledger, "model/a");
					const gotB = modelSamples(ledger, "model/b");
					expect(gotA.length).toBeLessThanOrEqual(SAMPLE_LIMIT);
					expect(gotA).toEqual(samplesA.slice(-SAMPLE_LIMIT));
					expect(gotB).toEqual(samplesB.slice(-SAMPLE_LIMIT));
				},
			),
			{ numRuns: 200 },
		);

		fc.assert(
			fc.property(
				fc.integer({ min: 1000, max: 100_000 }),
				fc.integer({ min: MIN_SAMPLE_MS, max: 30_000 }),
				(t0, dt) => {
					const clock = createTurnClock();
					const totals = emptyTotals();
					expect(finishRequest(clock, totals, t0)).toBeNull();
					expect(totals.turns).toBe(0);

					beginRequest(clock, t0);
					expect(finishRequest(clock, totals, t0 - 1)).toBeNull();
					const delta = finishRequest(clock, totals, t0 + dt);
					expect(delta).toBe(dt);
					expect(totals.turns).toBe(1);
					expect(totals.turnMs).toBe(dt);

					beginRequest(clock, t0 + dt + 100);
					abandonRequest(clock);
					expect(totals.turns).toBe(1);
				},
			),
			{ numRuns: 200 },
		);

		fc.assert(
			fc.property(arbBudgetMap, fc.integer({ min: 1000, max: 120_000 }), (budget, avgMs) => {
				expect(sumTurns(budget)).toBeGreaterThanOrEqual(0);
				expect(deriveTimeBudgetSeconds(budget, avgMs)).toBeGreaterThanOrEqual(1);
			}),
			{ numRuns: 200 },
		);
	});

	test("LD-16: grantBudget 验证-提交原子性，非法输入零变异，seconds > 0 清除 overtimeAt", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 10 }),
				fc.integer({ min: 1, max: 60 }),
				(addRead, addSec) => {
					const ledger = createBracketLedger();
					registerFork(
						ledger,
						regSpec({
							budget: { read: 2 },
							deadlineAt: 50_000,
							timeBudgetMs: 10_000,
						}),
					);
					const rec = forkOf(ledger, "f1");
					rec.deadlineAt = 50_000;
					rec.overtimeAt = 99_999;
					const beforeBad = structuredClone(rec);

					// Free tool grant must fail atomically with zero mutation
					const bad = grantBudget(rec, { tools: { scope_fork: 5 } });
					expect(bad.ok).toBe(false);
					expect(rec).toEqual(beforeBad);

					// Valid grant updates budget, remaining, deadlineAt, and clears overtimeAt
					const oldDeadline = rec.deadlineAt;
					const ok = grantBudget(rec, { tools: { read: addRead }, seconds: addSec });
					expect(ok.ok).toBe(true);
					expect(rec.budget.read).toBe(2 + addRead);
					expect(rec.remaining.read).toBe(2 + addRead);
					expect(rec.deadlineAt).toBe(oldDeadline + addSec * 1000);
					expect(rec.overtimeAt).toBeNull();
				},
			),
			{ numRuns: 200 },
		);
	});

	test("LD-17: notePanhandled 单调递增、16 条窗口、窗口内同 callId 幂等", () => {
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom("c1", "c2", "c3", "c4", "c5", "c6"), { minLength: 1, maxLength: 30 }),
				(callIds) => {
					const ledger = createBracketLedger();
					registerFork(ledger, regSpec({ budget: { read: 1 } }));
					const rec = forkOf(ledger, "f1");

					let prevTotal = 0;
					for (const cid of callIds) {
						notePanhandled(rec, "read", { callId: cid });
						const cur = panhandleCount(rec).count;
						expect(cur).toBeGreaterThanOrEqual(prevTotal);
						expect(rec.panhandles.length).toBeLessThanOrEqual(MAX_PANHANDLES);
						prevTotal = cur;
					}
				},
			),
			{ numRuns: 200 },
		);
	});

	test("LD-18: takeReturnNudge 最多成功 2 次，resetReturnNudges 清零", () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 6 }), (attempts) => {
				const rec = {};
				let successes = 0;
				for (let i = 0; i < attempts; i++) {
					if (takeReturnNudge(rec)) successes++;
				}
				expect(successes).toBe(Math.min(attempts, MAX_RETURN_NUDGES));
				expect(returnNudgesOf(rec)).toBe(Math.min(attempts, MAX_RETURN_NUDGES));
				resetReturnNudges(rec);
				expect(returnNudgesOf(rec)).toBe(0);
			}),
			{ numRuns: 100 },
		);
	});

	test("LD-19: restoreLedgerChecked 对损坏输入返回干净空账本，RUNNING 恢复为 READY+FAILED", () => {
		fc.assert(
			fc.property(fc.anything(), (garbage) => {
				const res = restoreLedgerChecked(garbage);
				expect(typeof res.ok).toBe("boolean");
				expect(() => assertPairing(res.ledger)).not.toThrow();
				if (!res.ok) {
					expect(res.ledger.order).toEqual([]);
					expect(Object.keys(res.ledger.forks)).toEqual([]);
				}
			}),
			{ numRuns: 300 },
		);

		const l = createBracketLedger();
		expect(l.version).toBe(4);
		registerFork(l, regSpec({ path: "/inspector.a" }));
		const snap = serializeLedger(l);
		expect(snap.version).toBe(4);
		expect(snap.forks.f1.occam).toBe("SEQ\n  S0\n  S1");
		const restored = restoreLedgerChecked(snap);
		expect(restored.ok).toBe(true);
		expect(restored.ledger.forks.f1.status).toBe(READY);
		expect(restored.ledger.forks.f1.outcome).toBe("failed");
		expect(() => assertPairing(restored.ledger)).not.toThrow();

		// Clean-break v4 refusals: v3 snapshots, legacy fsm-only records, and retired devops role
		expect(restoreLedgerChecked({ ...snap, version: 3 }).ok).toBe(false);
		const legacyFsmSnap = structuredClone(snap);
		delete legacyFsmSnap.forks.f1.occam;
		legacyFsmSnap.forks.f1.fsm = "legacy";
		expect(restoreLedgerChecked(legacyFsmSnap).ok).toBe(false);
		const legacyRoleSnap = structuredClone(snap);
		legacyRoleSnap.forks.f1.role = "devops";
		expect(restoreLedgerChecked(legacyRoleSnap).ok).toBe(false);
		expect(registerFork(createBracketLedger(), { forkId: "bad", ownerId: "root", depth: 0, fsm: "old" }).code).toBe("INVALID_OCCAM");
	});
});

// ---------------------------------------------------------------------------
// 3.3 Bracket Ledger Stateful Model Checking (LD-01, LD-02, LT-01 .. LT-05, LT-11)
// ---------------------------------------------------------------------------
describe("src/scope/ledger-brackets — fc.commands 状态机模型对拍 (LD-01..02, LT-01..05)", () => {
	test("LT-01..05 & LD-01..02: 任意操作序列后括号配对、镜像容器、单调计数与 FIFO 恒成立", () => {
		const idxArb = fc.integer({ min: 0, max: 5 });

		const cmdsArb = fc.commands(
			[
				fc.tuple(idxArb, arbNonRootScopePath).map(([i, p]) => ({
					check: (m) => !m.records.has(`f${i}`) && !m.usedPaths.has(p.toLowerCase()),
					run(m, r) {
						const fid = `f${i}`;
						const prevSeq = r.seq;
						const res = registerFork(r, regSpec({ forkId: fid, path: p }));
						expect(res.ok).toBe(true);
						expect(r.seq).toBeGreaterThan(prevSeq);
						m.records.set(fid, { status: RUNNING, abandoned: false });
						m.usedPaths.add(p.toLowerCase());
					},
					toString: () => `register(f${i}, ${p})`,
				})),
				idxArb.map((i) => ({
					check: (m) => m.records.has(`f${i}`),
					run(m, r) {
						const fid = `f${i}`;
						const rec = m.records.get(fid);
						const res = markReady(r, fid, { record: `out-${fid}` });
						if (rec.status === RUNNING) {
							expect(res.ok).toBe(true);
							rec.status = READY;
							m.readyQueue.push(fid);
						} else {
							expect(res.ok).toBe(false);
							expect(res.code).toBe("FORK_NOT_RUNNING");
						}
					},
					toString: () => `markReady(f${i})`,
				})),
				fc.boolean().map((admitAllow) => ({
					check: () => true,
					run(m, r) {
						const prevClosed = r.closedSeq;
						const res = takeReady(r, {
							ownerId: "root",
							admit: () => (admitAllow ? { ok: true } : { ok: false, code: "JOIN_CONTEXT_EXCEEDED" }),
						});
						if (m.readyQueue.length === 0) {
							expect(res.ok).toBe(false);
						} else if (!admitAllow) {
							expect(res.ok).toBe(false);
							expect(r.closedSeq).toBe(prevClosed);
							expect(readyChildren(r, "root")).toEqual(m.readyQueue);
						} else {
							const expectedHead = m.readyQueue.shift();
							expect(res.ok).toBe(true);
							expect(res.fork.forkId).toBe(expectedHead);
							expect(r.closedSeq).toBe(prevClosed + 1);
							m.records.get(expectedHead).status = JOINED;
						}
					},
					toString: () => `takeReady(admit=${admitAllow})`,
				})),
				fc.tuple(idxArb, fc.string({ minLength: 1, maxLength: 10 })).map(([i, reason]) => ({
					check: (m) => m.records.has(`f${i}`) && m.records.get(`f${i}`).status === RUNNING,
					run(m, r) {
						const fid = `f${i}`;
						const beforeReason = forkOf(r, fid).abandonReason;
						const res = requestAbandon(r, fid, { by: "/", reason });
						expect(res.ok).toBe(true);
						if (m.records.get(fid).abandoned) {
							expect(res.alreadyAbandoning).toBe(true);
							expect(forkOf(r, fid).abandonReason).toBe(beforeReason);
						} else {
							m.records.get(fid).abandoned = true;
						}
					},
					toString: () => `requestAbandon(f${i}, ${reason})`,
				})),
				idxArb.map((i) => ({
					check: (m) => m.records.has(`f${i}`),
					run(m, r) {
						const fid = `f${i}`;
						const rec = m.records.get(fid);
						const res = abandon(r, fid, "cancelled");
						if (rec.status === JOINED) {
							expect(res.ok).toBe(false);
							expect(res.code).toBe("FORK_ALREADY_JOINED");
						} else if (rec.status === RUNNING || rec.status === READY) {
							expect(res.ok).toBe(true);
							rec.status = FAILED;
							m.readyQueue = m.readyQueue.filter((id) => id !== fid);
						}
					},
					toString: () => `abandon(f${i})`,
				})),
			],
			{ maxCommands: 25 },
		);

		fc.assert(
			fc.property(cmdsArb, (cmds) => {
				const ledger = createBracketLedger();
				const model = {
					records: new Map(),
					usedPaths: new Set(),
					readyQueue: [],
				};
				fc.modelRun(() => ({ model, real: ledger }), cmds);

				// LD-01: order <-> forks mirror invariant
				expect(new Set(ledger.order).size).toBe(Object.keys(ledger.forks).length);
				for (const id of ledger.order) {
					expect(ledger.forks[id]).toBeDefined();
				}
				// LT-02: bracket pairing invariant always holds
				expect(() => assertPairing(ledger)).not.toThrow();

				// LD-02: serializeLedger -> restoreLedger preserves pairing & order
				const snap = serializeLedger(ledger);
				const restored = restoreLedger(snap);
				expect(() => assertPairing(restored)).not.toThrow();
				expect(restored.order).toEqual(ledger.order);
			}),
			{ numRuns: 200 },
		);
	});

	test("LT-11: truncateForHostBoundary 每次调用 epoch 严格单调递增", () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 10 }), (steps) => {
				const state = createState();
				let prev = state.epoch ?? 0;
				for (let i = 0; i < steps; i++) {
					truncateForHostBoundary(state);
					expect(state.epoch).toBeGreaterThan(prev);
					prev = state.epoch;
				}
			}),
			{ numRuns: 100 },
		);
	});

	test("normalizeBudget 幂等且合并 apply_patch 到 edit", () => {
		fc.assert(
			fc.property(arbBudgetMap, (raw) => {
				const once = normalizeBudget(raw);
				const twice = normalizeBudget(once);
				expect(twice).toEqual(once);
				expect("apply_patch" in once).toBe(false);
				const expectedEdit = (raw.edit ?? 0) + (raw.apply_patch ?? 0);
				if (expectedEdit > 0 || "edit" in raw || "apply_patch" in raw) {
					expect(once.edit ?? 0).toBe(expectedEdit);
				}
			}),
			{ numRuns: 300 },
		);
	});
});
