// Property-based tests for src/scope syntax, roles, admission, registry, directory,
// state partitioning, abandon priority, and activity conservation (审计.md §2 & §9).

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { decideAbandonRequest } from "../../src/scope/abandon.mjs";
import { scopeActivity } from "../../src/scope/activity.mjs";
import { estimateJoinTokens, joinAdmission } from "../../src/scope/admission.mjs";
import {
	diffDirectory,
	formatContextK,
	formatDirModel,
	projectDirectory,
} from "../../src/scope/directory.mjs";
import {
	isLedgerEntry,
	isStateCheckpoint,
	normalizeStateEntry,
	STATE_ENTRY_VERSION,
} from "../../src/scope/entry-plan.mjs";
import {
	bindAgent,
	clearIdentity,
	clearOutcome,
	createForkRegistry,
	identityForAgent,
	identityOf,
	outcomeOf,
	setIdentity,
	setOutcome,
} from "../../src/scope/fork-registry.mjs";
import { availableModelIds, MAX_NAMED_MODELS, resolveModelSelector } from "../../src/scope/model-selector.mjs";
import {
	findScopeByPath,
	forkIdsUnderPath,
	normalizeScopePath,
	splitScopePath,
	subscopePath,
} from "../../src/scope/path.mjs";
import {
	canActOn,
	EXEC_TOOLS,
	filterRoleBudget,
	INSPECTOR_HOST_TOOLS,
	ROLE_RANK,
	roleOfSegment,
	roleTools,
	runningReviewer,
	validRoleSegment,
} from "../../src/scope/roles.mjs";
import { MAX_SCOPE_ID_LENGTH, publicScopeId, scopeTitle, validScopeId } from "../../src/scope/scope-id.mjs";
import { createFlowState, createState, touchModelCache } from "../../src/scope/state.mjs";
import { normalizeTargets, targetsText } from "../../src/scope/targets.mjs";
import {
	arbBudgetMap,
	arbNonRootScopePath,
	arbRole,
	arbRoleOrGarbage,
	arbToolName,
	arbValidScopePath,
	arbValidSegment,
	arbWeirdNumber,
	makeLedgerSnapshot,
} from "../helpers/arbitraries.mjs";

// ---------------------------------------------------------------------------
// 2.1 Path algebra (SC-PATH-1 .. SC-PATH-5, R-14)
// ---------------------------------------------------------------------------
describe("src/scope/path — 路径代数 (SC-PATH-1..5)", () => {
	test("SC-PATH-1: normalizeScopePath 成功输出满足规范形且幂等，.. 爬过根必拒", () => {
		const tokenArb = fc.oneof(
			arbValidSegment,
			fc.constantFrom(".", "..", "", "ROOT", "root", "*", "?", "[", "\\"),
		);
		fc.assert(
			fc.property(
				arbValidScopePath,
				fc.array(tokenArb, { minLength: 0, maxLength: 6 }),
				fc.boolean(),
				(cwd, parts, leadingSlash) => {
					const raw = (leadingSlash ? "/" : "") + parts.join("/");
					const res = normalizeScopePath(cwd, raw);
					if (res.ok) {
						expect(res.path.startsWith("/")).toBe(true);
						if (res.path !== "/") {
							expect(res.path.endsWith("/")).toBe(false);
							const segs = res.path.slice(1).split("/");
							for (const seg of segs) {
								expect(validScopeId(seg)).toBe(true);
								expect(seg.toLowerCase()).not.toBe("root");
								expect(seg).not.toBe(".");
								expect(seg).not.toBe("..");
							}
						}
						// Idempotence: normalizing an already-normalized path yields itself.
						const again = normalizeScopePath("/", res.path);
						expect(again).toEqual({ ok: true, path: res.path, isGlob: false });
					} else {
						expect(res.ok).toBe(false);
						expect(res.code).toBe("INVALID_PATH");
					}
				},
			),
			{ numRuns: 500 },
		);

		// Climbing above root must be rejected, never silently clamped to "/".
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 5 }), (extra) => {
				const up = Array.from({ length: extra }, () => "..").join("/");
				const res = normalizeScopePath("/", up);
				expect(res.ok).toBe(false);
				expect(res.code).toBe("INVALID_PATH");
			}),
			{ numRuns: 100 },
		);
	});

	test("SC-PATH-2: normalizeScopePath 拒绝面与总函数性（永不抛异常）", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ maxLength: 40 }),
					fc.constantFrom("", "/", "//", "a/", "/a//b", "editor.a*", "editor.a?", "editor.[a]"),
					fc.anything(),
				),
				fc.boolean(),
				(raw, allowRoot) => {
					const res = normalizeScopePath("/", raw, { allowRoot });
					expect(typeof res.ok).toBe("boolean");
					if (!res.ok) {
						expect(res.code).toBe("INVALID_PATH");
					}
					if (typeof raw === "string" && /[*?[]/.test(raw)) {
						expect(res.ok).toBe(false);
						expect(res.isGlob).toBe(true);
					}
					if (!allowRoot && res.ok) {
						expect(res.path).not.toBe("/");
					}
				},
			),
			{ numRuns: 500 },
		);
	});

	test("SC-PATH-3: splitScopePath 与 subscopePath 互逆，非法输入返回 null", () => {
		fc.assert(
			fc.property(arbNonRootScopePath, (p) => {
				const parts = splitScopePath(p);
				expect(parts).not.toBeNull();
				expect(subscopePath(parts.upscopePath, parts.name)).toBe(p);
			}),
			{ numRuns: 300 },
		);
		expect(splitScopePath("/")).toBeNull();
		expect(splitScopePath("")).toBeNull();
		expect(splitScopePath(null)).toBeNull();
	});

	test("SC-PATH-4: forkIdsUnderPath 完备且非祖先路径子树不相交", () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(arbNonRootScopePath, { minLength: 1, maxLength: 12 }),
				arbValidScopePath,
				arbValidScopePath,
				(paths, p1, p2) => {
					const records = paths.map((path, i) => ({ forkId: `f${i}`, path }));
					const ledger = makeLedgerSnapshot(records);
					const expected = records
						.filter((r) => (p1 === "/" ? true : r.path === p1 || r.path.startsWith(`${p1}/`)))
						.map((r) => r.forkId);
					expect(forkIdsUnderPath(ledger, p1)).toEqual(expected);

					const isAnc = (a, b) => a === "/" || a === b || b.startsWith(`${a}/`);
					if (!isAnc(p1, p2) && !isAnc(p2, p1)) {
						const s1 = new Set(forkIdsUnderPath(ledger, p1));
						const s2 = forkIdsUnderPath(ledger, p2);
						for (const id of s2) {
							expect(s1.has(id)).toBe(false);
						}
					}
				},
			),
			{ numRuns: 300 },
		);
	});

	test("SC-PATH-5 / R-14 (护栏): findScopeByPath 大小写不敏感而 forkIdsUnderPath 大小写敏感", () => {
		fc.assert(
			fc.property(
				arbRole,
				fc.stringMatching(/^[a-z]{2,8}$/),
				(role, lowerSuffix) => {
					const path = `/${role}.${lowerSuffix}`;
					const upperVariant = `/${role}.${lowerSuffix.toUpperCase()}`;
					const ledger = makeLedgerSnapshot([{ forkId: "f0", path }]);
					expect(findScopeByPath(ledger, upperVariant)?.forkId).toBe("f0");
					expect(forkIdsUnderPath(ledger, upperVariant)).toEqual([]);
				},
			),
			{ numRuns: 200 },
		);
	});
});

// ---------------------------------------------------------------------------
// 2.2 Role partial order & capability narrowing (SC-ROLE-1 .. SC-ROLE-5)
// ---------------------------------------------------------------------------
describe("src/scope/roles — 角色偏序与能力收窄 (SC-ROLE-1..5)", () => {
	test("SC-ROLE-1: canActOn 与 rank 偏序等价、自反、传递且未知角色 fail-closed", () => {
		fc.assert(
			fc.property(arbRoleOrGarbage, arbRoleOrGarbage, arbRoleOrGarbage, (a, b, c) => {
				const ra = typeof a === "string" && Object.hasOwn(ROLE_RANK, a) ? ROLE_RANK[a] : undefined;
				const rb = typeof b === "string" && Object.hasOwn(ROLE_RANK, b) ? ROLE_RANK[b] : undefined;
				const expected = ra !== undefined && rb !== undefined && rb >= ra;
				expect(canActOn(a, b)).toBe(expected);
				if (ra !== undefined) {
					expect(canActOn(a, a)).toBe(true);
				} else {
					expect(canActOn(a, b)).toBe(false);
				}
				if (canActOn(a, b) && canActOn(b, c)) {
					expect(canActOn(a, c)).toBe(true);
				}
			}),
			{ numRuns: 500 },
		);
	});

	test("SC-ROLE-2: roleTools 满足 inspector ⊆ editor ⊆ reviewer、manager 仅协议读写、devops 为空", () => {
		fc.assert(
			fc.property(fc.array(arbToolName, { maxLength: 15 }), (hostTools) => {
				const mgr = roleTools("manager", hostTools);
				const reviewer = new Set(roleTools("reviewer", hostTools));
				const editor = new Set(roleTools("editor", hostTools));
				const inspector = new Set(roleTools("inspector", hostTools));

				expect(new Set(mgr)).toEqual(
					new Set(hostTools.filter((t) => t === "read" || t === "write")),
				);
				expect(roleTools("unknown", hostTools)).toEqual([]);
				expect(roleTools("devops", hostTools)).toEqual([]);
				for (const t of inspector) {
					expect(editor.has(t)).toBe(true);
					expect(INSPECTOR_HOST_TOOLS.has(t)).toBe(true);
				}
				for (const t of editor) {
					expect(reviewer.has(t)).toBe(true);
					expect(EXEC_TOOLS.has(t)).toBe(false);
				}
			}),
			{ numRuns: 300 },
		);
	});

	test("SC-ROLE-3: filterRoleBudget 严格过滤且满足嵌套链", () => {
		fc.assert(
			fc.property(arbBudgetMap, (budget) => {
				const mgr = filterRoleBudget("manager", budget);
				const insp = filterRoleBudget("inspector", budget);
				const ed = filterRoleBudget("editor", budget);
				const rev = filterRoleBudget("reviewer", budget);

				expect(Object.keys(mgr)).toEqual([]);
				for (const k of Object.keys(insp)) {
					expect(INSPECTOR_HOST_TOOLS.has(k)).toBe(true);
					expect(k in ed).toBe(true);
				}
				for (const k of Object.keys(ed)) {
					expect(EXEC_TOOLS.has(k)).toBe(false);
					expect(k in rev).toBe(true);
				}
				expect(filterRoleBudget("reviewer", null)).toEqual({});
			}),
			{ numRuns: 300 },
		);
	});

	test("SC-ROLE-4: validRoleSegment ⟺ roleOfSegment !== null，拒绝退役 devops 段", () => {
		fc.assert(
			fc.property(fc.oneof(arbValidSegment, fc.string({ maxLength: 30 }), fc.anything()), (s) => {
				expect(validRoleSegment(s)).toBe(roleOfSegment(s) !== null);
			}),
			{ numRuns: 400 },
		);
		expect(validRoleSegment("reviewer.alice")).toBe(true);
		expect(validRoleSegment("devops.alice")).toBe(false);
	});

	test("SC-ROLE-5: runningReviewer 只返回 running 的 reviewer 记录", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						forkId: fc.stringMatching(/^f[0-9]{1,3}$/),
						role: arbRole,
						status: fc.constantFrom("running", "ready", "joined", "failed"),
					}),
					{ maxLength: 10 },
				),
				(records) => {
					const found = runningReviewer(records);
					const allRunningReviewers = records.filter(
						(r) => r.status === "running" && r.role === "reviewer",
					);
					if (allRunningReviewers.length === 0) {
						expect(found).toBeNull();
					} else {
						expect(found).toBe(allRunningReviewers[0]);
					}
				},
			),
			{ numRuns: 300 },
		);
	});
});

// ---------------------------------------------------------------------------
// 2.3 Scope ID & Targets (SC-ID-1, SC-ID-2, SC-TGT-1)
// ---------------------------------------------------------------------------
describe("src/scope/scope-id & targets (SC-ID-1..2, SC-TGT-1)", () => {
	test("SC-ID-1: validScopeId 严格校验长度上界 48（含 47/48/49 边界）", () => {
		fc.assert(
			fc.property(
				arbRole,
				fc.integer({ min: 35, max: 56 }),
				(role, totalLen) => {
					const prefix = `${role}.`;
					const suffixLen = Math.max(1, totalLen - prefix.length);
					const id = prefix + "a".repeat(suffixLen);
					expect(validScopeId(id)).toBe(id.length <= MAX_SCOPE_ID_LENGTH);
				},
			),
			{ numRuns: 200 },
		);
	});

	test("SC-ID-2: publicScopeId 回退链与 scopeTitle 恒等性", () => {
		fc.assert(
			fc.property(
				fc.record({
					path: fc.option(arbNonRootScopePath, { nil: undefined }),
					scopeId: fc.option(arbValidSegment, { nil: undefined }),
					openSeq: fc.option(fc.integer({ min: 1, max: 1000 }), { nil: undefined }),
				}),
				(rec) => {
					const pub = publicScopeId(rec);
					if (rec.path) expect(pub).toBe(rec.path);
					else if (rec.scopeId) expect(pub).toBe(`/${rec.scopeId}`);
					else if (rec.openSeq !== undefined) expect(pub).toBe(`/scope-${rec.openSeq}`);
					else expect(pub).toBe("/scope");
				},
			),
			{ numRuns: 300 },
		);
		fc.assert(
			fc.property(fc.oneof(arbValidSegment, arbNonRootScopePath), (s) => {
				expect(scopeTitle(s)).toBe(s);
			}),
			{ numRuns: 200 },
		);
	});

	test("SC-TGT-1: normalizeTargets 幂等、保序、全非空 trim，空输出 targetsText 回退 unspecified", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.array(fc.oneof(fc.string({ maxLength: 20 }), fc.constantFrom("", "  ", null, 42)), {
						maxLength: 8,
					}),
					fc.anything(),
				),
				(raw) => {
					const once = normalizeTargets(raw);
					const twice = normalizeTargets(once);
					expect(twice).toEqual(once);
					expect(once.every((t) => typeof t === "string" && t.length > 0 && t === t.trim())).toBe(
						true,
					);
					if (once.length === 0) {
						expect(targetsText(raw)).toBe("unspecified");
					} else {
						expect(targetsText(raw)).toBe(once.join(", "));
					}
				},
			),
			{ numRuns: 500 },
		);
	});
});

// ---------------------------------------------------------------------------
// 2.4 Join admission conservative arithmetic (SC-ADM-1, SC-ADM-2)
// ---------------------------------------------------------------------------
describe("src/scope/admission — join 准入保守算术 (SC-ADM-1..2)", () => {
	test("SC-ADM-1: joinAdmission 对 projected 单调、相等即拒、unknown 永不拒", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1000, max: 200_000 }),
				fc.integer({ min: 0, max: 50_000 }),
				fc.integer({ min: 1, max: 20_000 }),
				fc.integer({ min: 0, max: 5_000 }),
				fc.integer({ min: 0, max: 5_000 }),
				(window, p, delta, reserve, margin) => {
					const a = joinAdmission({ window, projected: p, reserve, margin });
					const b = joinAdmission({ window, projected: p + delta, reserve, margin });
					if (b.ok) expect(a.ok).toBe(true);
					if (!a.ok) expect(b.ok).toBe(false);

					const exactProjected = window - reserve - margin;
					if (exactProjected >= 0) {
						const eq = joinAdmission({ window, projected: exactProjected, reserve, margin });
						expect(eq.ok).toBe(false);
						expect(eq.overBy).toBe(0);
					}
				},
			),
			{ numRuns: 500 },
		);

		fc.assert(
			fc.property(
				fc.constantFrom(null, undefined, 0, -1, NaN, Infinity),
				arbWeirdNumber,
				(badWin, proj) => {
					const r1 = joinAdmission({ window: badWin, projected: proj });
					expect(r1.ok).toBe(true);
					expect(r1.source).toBe("unknown-window");
				},
			),
			{ numRuns: 200 },
		);

		fc.assert(
			fc.property(
				fc.integer({ min: 1000, max: 100_000 }),
				fc.constantFrom(null, undefined, NaN, Infinity, -1),
				(win, badProj) => {
					const r2 = joinAdmission({ window: win, projected: badProj });
					expect(r2.ok).toBe(true);
					expect(r2.source).toBe("unknown-request");
				},
			),
			{ numRuns: 200 },
		);
	});

	test("SC-ADM-2: estimateJoinTokens 单调不减、非有限 base 返回 Infinity", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 100_000 }),
				fc.integer({ min: 0, max: 100_000 }),
				fc.integer({ min: 0, max: 50_000 }),
				fc.double({ min: 0.05, max: 2.0, noNaN: true }),
				(baseTokens, chars, extraChars, tokensPerChar) => {
					const e1 = estimateJoinTokens({ baseTokens, recordChars: chars, tokensPerChar });
					const e2 = estimateJoinTokens({
						baseTokens,
						recordChars: chars + extraChars,
						tokensPerChar,
					});
					expect(e1).toBeGreaterThanOrEqual(baseTokens);
					expect(e2).toBeGreaterThanOrEqual(e1);
				},
			),
			{ numRuns: 400 },
		);
		expect(estimateJoinTokens({ baseTokens: NaN, recordChars: 100 })).toBe(Infinity);
		expect(estimateJoinTokens({ baseTokens: Infinity, recordChars: 100 })).toBe(Infinity);
	});
});

// ---------------------------------------------------------------------------
// 2.5 Model selector (SC-MODEL-1, SC-MODEL-2)
// ---------------------------------------------------------------------------
describe("src/scope/model-selector — 模型选择器 (SC-MODEL-1..2)", () => {
	test("SC-MODEL-1: 精确匹配带冒号的 model identity 时 thinkingLevel 必为 null，available 封顶 40", () => {
		const thinkingLevels = ["minimal", "low", "medium", "high", "xhigh", "max"];
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z0-9]{2,8}$/),
				fc.constantFrom(...thinkingLevels),
				(base, suffix) => {
					const id = `${base}:${suffix}`;
					const exactColonId = `prov/${id}`;
					const query = {
						list: () => [{ provider: "prov", id }],
						resolve: (s) => (s === exactColonId ? { provider: "prov", id } : null),
					};
					const res = resolveModelSelector(query, exactColonId);
					expect(res.ok).toBe(true);
					expect(res.thinkingLevel).toBeNull();
				},
			),
			{ numRuns: 200 },
		);

		const manyModels = Array.from({ length: 60 }, (_, i) => ({
			provider: "p",
			id: `m${String(i).padStart(2, "0")}`,
		}));
		const bigQuery = { list: () => manyModels, resolve: () => null };
		const denied = resolveModelSelector(bigQuery, "");
		expect(denied.ok).toBe(false);
		expect(denied.code).toBe("MODEL_UNKNOWN");
		expect(denied.available.length).toBeLessThanOrEqual(MAX_NAMED_MODELS);
		expect(denied.availableTotal).toBe(60);
	});

	test("SC-MODEL-2: availableModelIds 排序去重幂等，垃圾 list() 返回 []", () => {
		const modelObjArb = fc.record({
			provider: fc.stringMatching(/^[a-z]{1,6}$/),
			id: fc.stringMatching(/^[a-z0-9-]{1,8}$/),
		});
		fc.assert(
			fc.property(fc.array(fc.oneof(modelObjArb, fc.anything()), { maxLength: 20 }), (raw) => {
				const out = availableModelIds({ list: () => raw });
				expect(out.every((x) => typeof x === "string" && x.length > 0)).toBe(true);
				expect(new Set(out).size).toBe(out.length);
				expect([...out].sort()).toEqual(out);
			}),
			{ numRuns: 300 },
		);
		expect(availableModelIds({ list: () => "not-an-array" })).toEqual([]);
		expect(availableModelIds(null)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// 2.6 Entry plan version compatibility (SC-EP-1)
// ---------------------------------------------------------------------------
describe("src/scope/entry-plan — 状态信封版本兼容 (SC-EP-1)", () => {
	test("SC-EP-1: normalizeStateEntry 幂等，legacy 默认视为 checkpoint，写版本为 3", () => {
		expect(STATE_ENTRY_VERSION).toBe(3);
		fc.assert(
			fc.property(
				fc.oneof(
					fc.record({
						version: fc.constantFrom(2, 3),
						kind: fc.constantFrom("checkpoint", "delta", "ledger", "amends"),
						state: fc.dictionary(fc.string({ maxLength: 6 }), fc.integer()),
					}),
					fc.record({ arbitrary: fc.integer() }),
				),
				(entry) => {
					const once = normalizeStateEntry(entry);
					const twice = normalizeStateEntry(once);
					expect(twice).toEqual(once);
					if (once && once.kind === "ledger") {
						expect(isLedgerEntry(once)).toBe(true);
						expect(isStateCheckpoint(once)).toBe(false);
					}
					if (!entry.kind) {
						expect(isStateCheckpoint(entry)).toBe(true);
					}
				},
			),
			{ numRuns: 300 },
		);
	});
});

// ---------------------------------------------------------------------------
// 2.7 Fork registry invariants (SC-REG-1 .. SC-REG-3)
// ---------------------------------------------------------------------------
describe("src/scope/fork-registry — 注册表结构不变量 (SC-REG-1..3)", () => {
	test("SC-REG-1: setOutcome/outcomeOf 规范化六字段并剥离垃圾，非法 forkId 拒绝", () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^f[0-9]{1,3}$/),
				fc.anything(),
				(forkId, raw) => {
					const reg = createForkRegistry();
					setOutcome(reg, forkId, raw);
					const out = outcomeOf(reg, forkId);
					expect(out).not.toBeNull();
					expect(Object.keys(out).sort()).toEqual([
						"abandonReason",
						"abandoned",
						"abandonedBy",
						"failed",
						"reason",
						"record",
					]);
					expect(typeof out.record).toBe("string");
					expect(typeof out.failed).toBe("boolean");
					expect(typeof out.abandoned).toBe("boolean");
					clearOutcome(reg, forkId);
					expect(outcomeOf(reg, forkId)).toBeNull();
				},
			),
			{ numRuns: 300 },
		);

		const reg = createForkRegistry();
		expect(setOutcome(reg, "", { record: "x" })).toBe(false);
		expect(setOutcome(reg, null, { record: "x" })).toBe(false);
	});

	test("SC-REG-2 & SC-REG-3: identities 与 agentForks 双向一致（fc.commands）且 budget 隔离", () => {
		const forkIdArb = fc.constantFrom("f1", "f2", "f3", "f4");
		const agentIdArb = fc.constantFrom("a1", "a2", "a3", "a4");

		const commands = fc.commands(
			[
				fc.tuple(forkIdArb, arbBudgetMap).map(([fid, budget]) => ({
					check: () => true,
					run(m, r) {
						const copy = { ...budget };
						const ok = setIdentity(r, fid, {
							forkId: fid,
							budget: copy,
							displayHolder: { current: null },
						});
						expect(ok).toBe(true);
						// Mutating caller's budget must not leak into registry (SC-REG-3)
						copy.read = 99999;
						expect(identityOf(r, fid).budget.read).not.toBe(99999);
						m.identities.add(fid);
					},
					toString: () => `setIdentity(${fid})`,
				})),
				fc.tuple(forkIdArb, agentIdArb).map(([fid, aid]) => ({
					check: () => true,
					run(m, r) {
						const ok = bindAgent(r, fid, aid);
						expect(ok).toBe(true);
						m.identities.add(fid);
						m.agentToFork.set(aid, fid);
					},
					toString: () => `bindAgent(${fid}, ${aid})`,
				})),
				forkIdArb.map((fid) => ({
					check: () => true,
					run(m, r) {
						clearIdentity(r, fid);
						m.identities.delete(fid);
						for (const [aid, mapped] of [...m.agentToFork.entries()]) {
							if (mapped === fid) m.agentToFork.delete(aid);
						}
					},
					toString: () => `clearIdentity(${fid})`,
				})),
			],
			{ maxCommands: 30 },
		);

		fc.assert(
			fc.property(commands, (cmds) => {
				const reg = createForkRegistry();
				const model = { identities: new Set(), agentToFork: new Map() };
				fc.modelRun(() => ({ model, real: reg }), cmds);
				for (const [aid, fid] of model.agentToFork.entries()) {
					if (model.identities.has(fid)) {
						expect(identityForAgent(reg, aid)?.forkId).toBe(fid);
					} else {
						expect(identityForAgent(reg, aid)).toBeNull();
					}
				}
				for (const fid of ["f1", "f2", "f3", "f4"]) {
					expect(identityOf(reg, fid) !== null).toBe(model.identities.has(fid));
				}
			}),
			{ numRuns: 200 },
		);
	});
});

// ---------------------------------------------------------------------------
// 2.8 Directory projection & formatting (SC-DIR-1 .. SC-DIR-3, R-16)
// ---------------------------------------------------------------------------
describe("src/scope/directory — 目录投影与格式化 (SC-DIR-1..3, R-16)", () => {
	test("SC-DIR-1 & SC-DIR-2 (含 R-16 护栏): projectDirectory 含 / 且确定性排序；diffDirectory 幂等且不表达删除", () => {
		const rowLineRe = /^(running|done) \| .+ \| .+\+? \/ .+$/;
		fc.assert(
			fc.property(
				fc.uniqueArray(arbNonRootScopePath, { maxLength: 6 }),
				fc.array(fc.constantFrom("running", "ready", "joined", "failed"), { minLength: 6, maxLength: 6 }),
				(paths, statuses) => {
					const records = paths.map((path, i) => ({
						forkId: `f${i}`,
						path,
						status: statuses[i],
						model: "anthropic/claude",
						contextTokens: 1200,
						contextWindow: 100000,
					}));
					const ledger = makeLedgerSnapshot(records);
					const dir = projectDirectory(ledger);
					expect(dir instanceof Map).toBe(true);
					expect(dir.has("/")).toBe(true);
					expect(dir.get("/").startsWith("running |")).toBe(true);

					const keys = [...dir.keys()].filter((k) => k !== "/");
					expect(keys).toEqual([...keys].sort());
					for (const line of dir.values()) {
						expect(rowLineRe.test(line)).toBe(true);
					}
					// No phantom delta on identical input
					expect(diffDirectory(dir, dir)).toBeNull();

					// R-16 guardrail: diffDirectory only expresses additions/updates, never deletions
					if (keys.length > 0) {
						const smaller = new Map(dir);
						smaller.delete(keys[0]);
						expect(diffDirectory(dir, smaller)).toBeNull();
					}
				},
			),
			{ numRuns: 300 },
		);
	});

	test("SC-DIR-3: formatContextK 格式与边界，formatDirModel 幂等", () => {
		const fmtRe = /^(\d+(\.\d+)?[kM]?|\?)$/;
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom(-1, 0, 999, 1000, 999_999, 1_000_000, NaN, Infinity, null),
					fc.integer({ min: 0, max: 5_000_000 }),
				),
				(n) => {
					const out = formatContextK(n);
					expect(fmtRe.test(out)).toBe(true);
					if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
						expect(out).toBe("?");
					}
				},
			),
			{ numRuns: 300 },
		);

		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z0-9/_-]{2,15}$/),
				fc.constantFrom("low", "medium", "high", "max"),
				(model, level) => {
					const once = formatDirModel(model, level);
					const twice = formatDirModel(once, level);
					expect(twice).toBe(once);
				},
			),
			{ numRuns: 200 },
		);
	});
});

// ---------------------------------------------------------------------------
// 2.9 State three-partition semantics (SC-STATE-1, SC-STATE-2, R-15)
// ---------------------------------------------------------------------------
describe("src/scope/state — 状态三分区语义 (SC-STATE-1..2)", () => {
	test("SC-STATE-1: createFlowState 精确区分活绑定、缺席键与深拷贝键", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 1000 }),
				fc.string({ minLength: 1, maxLength: 12 }),
				(n, tag) => {
					const base = createState();
					base.receipts = [{ id: tag }];
					base.contextBaselineTokens = n;
					base.hostBoundaryKey = `hb-${tag}`;
					base.modelCache = { [tag]: { tokensPerChar: 0.3, lastUsedAt: n } };

					const flow = createFlowState(base);

					// 1. Live bindings
					expect(flow.features).toBe(base.features);
					expect(flow.relay).toBe(base.relay);
					expect(flow.brackets).toBe(base.brackets);
					flow.relay.generation = n;
					expect(base.relay.generation).toBe(n);

					// 2. Absent keys
					expect(flow.receipts).not.toBe(base.receipts);
					expect(flow.contextBaselineTokens).toBeNull();
					expect(flow.hostBoundaryKey).toBeNull();

					// 3. Deep-copied keys
					flow.modelCache[tag].tokensPerChar = 0.99;
					expect(base.modelCache[tag].tokensPerChar).toBe(0.3);
				},
			),
			{ numRuns: 200 },
		);
	});

	test("SC-STATE-2 (含 R-15): touchModelCache 字段优先级与无效字段不覆写现值", () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z0-9/]{3,12}$/),
				fc.double({ min: 0.1, max: 1.5, noNaN: true }),
				fc.integer({ min: 1000, max: 5000 }),
				(key, rate, t1) => {
					const state = createState();
					const entry1 = touchModelCache(state, key, { tokensPerChar: rate }, { at: t1 });
					expect(entry1.tokensPerChar).toBe(rate);
					expect(entry1.lastUsedAt).toBe(t1);

					const entry2 = touchModelCache(state, key, { tokensPerChar: NaN }, { at: t1 + 10 });
					expect(entry2.tokensPerChar).toBe(rate);

					expect(touchModelCache(state, "", { tokensPerChar: 0.5 })).toBeNull();
				},
			),
			{ numRuns: 200 },
		);
	});
});

// ---------------------------------------------------------------------------
// 2.10 Abandon decision priority & totality (SC-AB-1, SC-AB-2)
// ---------------------------------------------------------------------------
describe("src/scope/abandon — abandon 决策优先级与全函数性 (SC-AB-1..2)", () => {
	test("SC-AB-1: 拒绝优先级固定，多重违规时高优先级码恒赢，对垃圾输入永不抛", () => {
		fc.assert(
			fc.property(arbRoleOrGarbage, fc.anything(), (callerRole, record) => {
				const res = decideAbandonRequest({
					callerRole,
					callerPath: "/editor.self",
					targetPath: "/",
					record: record && typeof record === "object" ? record : null,
				});
				expect(res.ok).toBe(false);
				expect(res.code).toBe("CANNOT_ABANDON_ROOT");
			}),
			{ numRuns: 200 },
		);

		fc.assert(
			fc.property(arbRole, arbNonRootScopePath, (callerRole, targetPath) => {
				const res = decideAbandonRequest({
					callerRole,
					callerPath: "/inspector.a",
					targetPath,
					record: null,
				});
				expect(res.ok).toBe(false);
				expect(res.code).toBe("ABANDON_UNKNOWN_TARGET");
			}),
			{ numRuns: 200 },
		);

		fc.assert(
			fc.property(arbNonRootScopePath, (targetPath) => {
				const res = decideAbandonRequest({
					callerRole: "manager",
					callerPath: "/",
					targetPath,
					record: { status: "running", role: "inspector", abandonRequested: true },
				});
				expect(res.ok).toBe(true);
				expect(res.alreadyAbandoning).toBe(true);
			}),
			{ numRuns: 200 },
		);

		fc.assert(
			fc.property(fc.anything(), fc.anything(), fc.anything(), (a, b, c) => {
				const res = decideAbandonRequest({ callerRole: a, callerPath: b, targetPath: c });
				expect(typeof res.ok).toBe("boolean");
			}),
			{ numRuns: 300 },
		);
	});
});

// ---------------------------------------------------------------------------
// 2.11 Scope activity conservation & cycle termination (SC-ACT-1)
// ---------------------------------------------------------------------------
describe("src/scope/activity — 活动计数守恒与成环终止 (SC-ACT-1)", () => {
	test("SC-ACT-1: busy + idle === 1 + #(running|ready)，成环 owner 链必终止不抛", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						status: fc.constantFrom("running", "ready", "joined", "failed"),
						paused: fc.boolean(),
						ownerIdx: fc.integer({ min: -1, max: 4 }),
					}),
					{ maxLength: 8 },
				),
				fc.boolean(),
				(specs, rootBusy) => {
					const records = specs.map((s, i) => ({
						forkId: `f${i}`,
						path: `/inspector.n${i}`,
						status: s.status,
						ownerId: s.ownerIdx >= 0 && s.ownerIdx < specs.length ? `f${s.ownerIdx}` : null,
						clock: s.paused ? { pausedAt: 1000, deadlineAt: 9000 } : null,
					}));
					const ledger = makeLedgerSnapshot(records);
					const line = scopeActivity(ledger, records[0]?.forkId ?? null, rootBusy);
					const m = /\[Busy: (\d+), Idle: (\d+)\]/.exec(line);
					expect(m).not.toBeNull();
					const busy = Number(m[1]);
					const idle = Number(m[2]);

					const activeCount = records.filter((r) => r.status === "running" || r.status === "ready").length;
					expect(busy + idle).toBe(1 + activeCount);
				},
			),
			{ numRuns: 400 },
		);
	});
});
