// Property-based tests (fast-check) for clean-break 50% Zeno CONTEXT_LIMIT
// management across 200k / 1M / arbitrary models, inheritor headroom,
// mid-conversation model switches, omp restarts, compactions, pending tool
// outputs, and corrupted telemetry.

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
	CONTEXT_HANDOFF_RATIO,
	DEFAULT_CONTEXT_WINDOW,
	contextMidpoint,
	contextNudgeArmed,
	evaluateContextLimit,
	validContextWindow,
	validOccupancy,
} from "../../src/scope/context-nudge.mjs";
import { createBracketLedger, markReady, registerFork } from "../../src/scope/ledger-brackets.mjs";
import { MAX_RETURN_NUDGES, returnNudgesOf } from "../../src/scope/return-nudge.mjs";
import { createState } from "../../src/scope/state.mjs";
import { deserializeState, serializeState } from "../../src/scope/state-codec.mjs";
import { createUsageLedger } from "../../src/scope/usage-ledger.mjs";
import { projectCapabilities } from "../../src/station/domain/capabilities.mjs";
import { extractModelWindow, resolveContextWindow } from "../../src/station/domain/context.mjs";
import { formatRebornPrompt, RETURN_OATH_KEY, RETURN_OATH_VALUE } from "../../src/station/domain/handoff.mjs";
import { modelKeyOf, observeActualModel } from "../../src/station/models.mjs";
import { nudgeDecision } from "../../src/station/nudge.mjs";
import { SessionStation } from "../../src/station/station.mjs";
import { createForkRegistry } from "../../src/scope/fork-registry.mjs";
import { spawnChildTicket } from "../../src/tools/spawn-ticket.mjs";
import { broadcastTicket } from "../../src/tools/tickets.mjs";
import { confiscateContext, createToolGateway } from "../../host-omp/src/host/tool-confiscation.mjs";
import { loadPricingCatalog } from "../../host-omp/src/host/pricing/ingest.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestStation } from "../helpers/station-ports.mjs";

const MODELS = {
	claude200k: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
	claude200kNoWin: { provider: "anthropic", id: "claude-sonnet-4-6" },
	gemini1M: { provider: "google", id: "gemini-2.5-pro", contextWindow: 1_000_000 },
	gemini1MNoWin: { provider: "google", id: "gemini-2.5-pro" },
	small128k: { provider: "openai", id: "gpt-4o", context_window: 128_000 },
	unknownProxy: { provider: "proxy", id: "custom-model-x" },
};

function makeCatalog() {
	const entries = [
		{ id: "claude-sonnet-4-6", fullId: "anthropic/claude-sonnet-4-6", contextWindow: 200_000 },
		{ id: "gemini-2.5-pro", fullId: "google/gemini-2.5-pro", contextWindow: 1_000_000 },
		{ id: "gpt-4o", fullId: "openai/gpt-4o", contextWindow: 128_000 },
	];
	return {
		byFullId: new Map(entries.map((e) => [e.fullId, e])),
		byId: new Map(entries.map((e) => [e.id, e])),
	};
}

// ---------------------------------------------------------------------------
// CL-1: Pure 50% Zeno midpoint arithmetic, inheritor headroom & monotonicity
// ---------------------------------------------------------------------------
describe("CL-1: 纯数学不变量 — 50% 芝诺公式、继承者空间、三元单调性与 200k 兜底", () => {
	test("继承者空间守恒：任意 baseline < window，出生瞬间永不触发，且恰好拥有 (window - baseline)/2 空间", () => {
		expect(CONTEXT_HANDOFF_RATIO).toBe(0.5);
		expect(DEFAULT_CONTEXT_WINDOW).toBe(200_000);
		// Concrete 200k inheritor example: born at 120k -> midpoint 160k (40k work + 40k handoff)
		expect(contextMidpoint({ baseline: 120_000, window: 200_000 })).toBe(160_000);
		expect(contextNudgeArmed({ occupancy: 120_000, baseline: 120_000, window: 200_000 })).toBe(false);
		expect(contextNudgeArmed({ occupancy: 160_000, baseline: 120_000, window: 200_000 })).toBe(false);
		expect(contextNudgeArmed({ occupancy: 160_001, baseline: 120_000, window: 200_000 })).toBe(true);
		// Concrete 1M example: born at 20k -> midpoint 510k
		expect(contextMidpoint({ baseline: 20_000, window: 1_000_000 })).toBe(510_000);

		fc.assert(
			fc.property(
				fc.oneof(
					fc.constant(200_000),
					fc.constant(1_000_000),
					fc.integer({ min: 4, max: 5_000_000 }),
				),
				fc.double({ min: 0, max: 0.999, noNaN: true }),
				(win, frac) => {
					const base = Math.floor(win * frac);
					fc.pre(base < win - 1);
					const mid = contextMidpoint({ baseline: base, window: win });
					expect(mid).toBe(base + (win - base) * 0.5);
					expect(mid).toBeGreaterThan(base);
					expect(mid).toBeLessThan(win);
					// Inheritor is NEVER dead on arrival at its birth occupancy
					expect(contextNudgeArmed({ occupancy: base, baseline: base, window: win })).toBe(false);
					// Exact midpoint is still within budget; +1 token triggers CONTEXT_LIMIT
					expect(contextNudgeArmed({ occupancy: mid, baseline: base, window: win })).toBe(false);
					expect(contextNudgeArmed({ occupancy: mid + 1, baseline: base, window: win })).toBe(true);
				},
			),
			{ numRuns: 500 },
		);
	});

	test("三元单调性：占用单调增、窗口单调减、基线单调减（含陈旧基线夹紧）", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 1_500_000 }),
				fc.integer({ min: 0, max: 1_500_000 }),
				fc.integer({ min: 0, max: 1_500_000 }),
				fc.integer({ min: 0, max: 1_500_000 }),
				fc.integer({ min: 1000, max: 1_500_000 }),
				fc.integer({ min: 1000, max: 1_500_000 }),
				(oA, oB, bA, bB, wA, wB) => {
					const occLo = Math.min(oA, oB);
					const occHi = Math.max(oA, oB);
					const baseLo = Math.min(bA, bB);
					const baseHi = Math.max(bA, bB);
					const winLo = Math.min(wA, wB);
					const winHi = Math.max(wA, wB);

					// 1. Occupancy monotonicity
					if (contextNudgeArmed({ occupancy: occLo, baseline: baseLo, window: winLo })) {
						expect(contextNudgeArmed({ occupancy: occHi, baseline: baseLo, window: winLo })).toBe(true);
					}
					// 2. Window anti-monotonicity (1M -> 200k can only arm or stay armed)
					if (contextNudgeArmed({ occupancy: occHi, baseline: baseLo, window: winHi })) {
						expect(contextNudgeArmed({ occupancy: occHi, baseline: baseLo, window: winLo })).toBe(true);
					}
					// 3. Baseline anti-monotonicity (unknown baseline=0 is always conservative)
					if (contextNudgeArmed({ occupancy: occHi, baseline: baseHi, window: winLo })) {
						expect(contextNudgeArmed({ occupancy: occHi, baseline: baseLo, window: winLo })).toBe(true);
					}
				},
			),
			{ numRuns: 500 },
		);
	});

	test("缺失/损坏基线回落 0，缺失/损坏窗口回落 200k，越界窗口立即触发，垃圾输入永不抛异常", () => {
		const garbageArb = fc.oneof(
			fc.constant(null),
			fc.constant(undefined),
			fc.constant(NaN),
			fc.constant(Infinity),
			fc.constant(-Infinity),
			fc.integer({ min: -1_000_000, max: -1 }),
			fc.string(),
			fc.boolean(),
			fc.constant({}),
			fc.constant([]),
		);

		// Missing baseline + missing window -> baseline=0, window=200k -> threshold=100k
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 500_000 }), garbageArb, garbageArb, (occ, badBase, badWin) => {
				const verdict = evaluateContextLimit({ occupancy: occ, baseline: badBase, window: badWin });
				expect(verdict.source).toBe("fallback");
				expect(verdict.window).toBe(DEFAULT_CONTEXT_WINDOW);
				expect(verdict.baseline).toBe(0);
				expect(verdict.threshold).toBe(100_000);
				expect(verdict.armed).toBe(occ > 100_000);
			}),
			{ numRuns: 300 },
		);

		// Born on 1M at 250k, switched to 200k -> effectiveBase >= window -> armed immediately!
		expect(evaluateContextLimit({ occupancy: 260_000, baseline: 250_000, window: 200_000 }).armed).toBe(true);
		expect(evaluateContextLimit({ occupancy: 200_000, baseline: 200_000, window: 200_000 }).armed).toBe(true);

		// Total function on arbitrary garbage occupancy
		fc.assert(
			fc.property(garbageArb, garbageArb, garbageArb, (badOcc, badBase, badWin) => {
				const verdict = evaluateContextLimit({ occupancy: badOcc, baseline: badBase, window: badWin });
				expect(typeof verdict.armed).toBe("boolean");
				if (validOccupancy(badOcc) === null) {
					expect(verdict.armed).toBe(false);
				}
				expect(validContextWindow(badWin)).toBeNull();
			}),
			{ numRuns: 300 },
		);
	});
});

// ---------------------------------------------------------------------------
// CL-2: Live-first window resolution & anti-shadowing across model switches
// ---------------------------------------------------------------------------
describe("CL-2: resolveContextWindow — 实时优先、无旧模型遮蔽、支持多字段别名与思考后缀", () => {
	test("实时模型永远压过旧 forkWindowPort / 旧 baseModelKey，且不泄漏旧模型窗口", () => {
		const catalog = makeCatalog();

		const childSwitched = {
			pricingCatalog: catalog,
			state: { baseModelKey: "google/gemini-2.5-pro" },
			usage: { lastCtxModel: MODELS.gemini1M, lastUsageModelKey: "google/gemini-2.5-pro" },
			forkWindowPort: () => 1_000_000,
			branchRecord: () => ({ model: "google/gemini-2.5-pro" }),
			host: { model: { of: () => MODELS.claude200k } },
		};
		expect(resolveContextWindow(childSwitched, {})).toBe(200_000);

		const liveWithThinking = {
			pricingCatalog: catalog,
			state: { baseModelKey: "google/gemini-2.5-pro" },
			usage: { lastCtxModel: { provider: "anthropic", id: "claude-sonnet-4-6:high" } },
			forkWindowPort: () => 1_000_000,
		};
		expect(resolveContextWindow(liveWithThinking)).toBe(200_000);

		const switchedToUnknown = {
			pricingCatalog: catalog,
			state: { baseModelKey: "google/gemini-2.5-pro" },
			usage: { lastCtxModel: MODELS.unknownProxy, lastUsageModelKey: "google/gemini-2.5-pro" },
			forkWindowPort: () => 1_000_000,
			branchRecord: () => ({ model: "google/gemini-2.5-pro" }),
		};
		expect(resolveContextWindow(switchedToUnknown)).toBeNull();

		const coldRestart = {
			pricingCatalog: catalog,
			state: { baseModelKey: null },
			usage: { lastCtxModel: null, lastUsageModelKey: "anthropic/claude-sonnet-4-6" },
		};
		expect(resolveContextWindow(coldRestart)).toBe(200_000);
	});

	test("多字段别名提取与宿主异常隔离", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1024, max: 2_000_000 }),
				fc.constantFrom("contextWindow", "context_window", "maxContextTokens", "maxInputTokens", "limits"),
				(win, field) => {
					const model = field === "limits" ? { limits: { context: win } } : { [field]: win };
					expect(extractModelWindow(model)).toBe(win);
				},
			),
			{ numRuns: 200 },
		);

		const hostile = {
			host: { model: { of() { throw new Error("host dead"); } } },
			forkWindowPort() { throw new Error("port dead"); },
			branchRecord() { throw new Error("record dead"); },
			pricingCatalog: makeCatalog(),
			state: { baseModelKey: "anthropic/claude-sonnet-4-6" },
		};
		expect(resolveContextWindow(hostile, {})).toBe(200_000);
	});
});

// ---------------------------------------------------------------------------
// CL-3 & CL-4: Occupancy estimation, earliest-baseline recovery & boundaries
// ---------------------------------------------------------------------------
describe("CL-3 & CL-4: usage-ledger — 边界截断、最早基线恢复、防棘轮抬升、防双计与字符回退", () => {
	test("restoreFromBranch 遇 compaction / branch_summary / reset_boundary 必截断并清除陈旧基线", () => {
		fc.assert(
			fc.property(
				fc.constantFrom("compaction", "branch_summary", "reset_boundary"),
				fc.integer({ min: 110_000, max: 195_000 }),
				fc.integer({ min: 0, max: 3 }),
				(boundaryType, preCompactTokens, zeroGateCount) => {
					const st = createState();
					st.contextBaselineTokens = 50_000; // stale pre-compaction baseline
					const branch = [
						{
							type: "message",
							message: {
								role: "assistant",
								provider: "anthropic",
								model: "claude-sonnet-4-6",
								usage: { input: preCompactTokens, output: 1000 },
								content: [{ type: "text", text: "old" }],
							},
						},
						{ type: boundaryType, id: "b1", summary: "compact summary" },
						...Array.from({ length: zeroGateCount }, () => ({
							type: "message",
							message: { role: "assistant", usage: { input: 0, output: 0 }, content: [] },
						})),
						{
							type: "message",
							message: { role: "user", content: [{ type: "text", text: "continue" }] },
						},
					];
					const liveMessages = [{ role: "user", content: [{ type: "text", text: "continue" }] }];
					const ledger = createUsageLedger({
						state: st,
						contextMessages: () => liveMessages,
						modelKeyOf,
						window: () => 200_000,
					});
					ledger.restoreFromBranch({ getBranch: () => branch });

					expect(ledger.lastTotalInput).toBeNull();
					expect(ledger.baselineTokens).toBeNull();
					expect(st.contextBaselineTokens).toBeNull();
					expect(ledger.isContextLimitArmed()).toBe(false);
				},
			),
			{ numRuns: 200 },
		);
	});

	test("state.contextBaselineTokens 丢失时，restoreFromBranch 从边界后最早有效消息恢复出生基线，重启无法逃逸 CONTEXT_LIMIT", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 10_000, max: 60_000 }),
				fc.integer({ min: 140_000, max: 190_000 }),
				fc.integer({ min: 0, max: 3 }),
				(birthInput, latestInput, trailingJunk) => {
					const junkUsages = [
						{ input: 0, output: 0 },
						{ input: NaN, output: Infinity },
						{ input: -500, output: -10 },
					];
					const msg1 = {
						role: "assistant",
						provider: "anthropic",
						model: "claude-sonnet-4-6",
						usage: { input: birthInput, output: 500 },
						content: [{ type: "text", text: "turn 1" }],
					};
					const msg2 = {
						role: "assistant",
						provider: "anthropic",
						model: "claude-sonnet-4-6",
						usage: { input: latestInput, output: 500 },
						content: [{ type: "text", text: "turn 2" }],
					};
					const branch = [
						{ type: "compaction", id: "c0", summary: "prior" },
						{ type: "message", message: msg1 },
						{ type: "message", message: msg2 },
						...Array.from({ length: trailingJunk }, (_, i) => ({
							type: "message",
							message: { role: "assistant", usage: junkUsages[i % junkUsages.length], content: [] },
						})),
					];
					// Simulate lost persisted baseline (state.contextBaselineTokens === null)
					const st = createState();
					const ledger = createUsageLedger({
						state: st,
						contextMessages: () => [msg1, msg2],
						modelKeyOf,
						window: () => 200_000,
					});
					ledger.restoreFromBranch({ getBranch: () => branch });

					expect(ledger.baselineTokens).toBe(birthInput);
					expect(st.contextBaselineTokens).toBe(birthInput);
					expect(ledger.lastTotalInput).toBe(latestInput);
					const mid = contextMidpoint({ baseline: birthInput, window: 200_000 });
					expect(ledger.isContextLimitArmed()).toBe(latestInput + 500 > mid);
				},
			),
			{ numRuns: 200 },
		);
	});

	test("无 usage 历史绝不双计，且全无遥测时按字符估算配合 baseline=0 兜底触发", () => {
		const msgsNoUsage = [
			{ role: "user", content: [{ type: "text", text: "a".repeat(100_000) }] },
			{ role: "assistant", content: [{ type: "text", text: "b".repeat(100_000) }] },
		];
		const ledger = createUsageLedger({
			state: createState(),
			contextMessages: () => msgsNoUsage,
			modelKeyOf,
			window: () => 200_000,
		});
		ledger.onMessage({ role: "assistant", usage: { input: 65_000, output: 0 } }, {});
		expect(ledger.estimateOccupancy()).toBe(65_000);
		expect(ledger.baselineTokens).toBe(65_000);
		expect(ledger.isContextLimitArmed()).toBe(false);

		const hugeMsgs = [
			{ role: "user", content: [{ type: "text", text: "x".repeat(360_000) }] },
		];
		const unmeasured200k = createUsageLedger({
			state: createState(),
			contextMessages: () => hugeMsgs,
			modelKeyOf,
			window: () => 200_000,
		});
		expect(unmeasured200k.isContextLimitArmed()).toBe(true);

		const unmeasured1M = createUsageLedger({
			state: createState(),
			contextMessages: () => hugeMsgs,
			modelKeyOf,
			window: () => 1_000_000,
		});
		expect(unmeasured1M.isContextLimitArmed()).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// CL-5: Stateful fc.commands model-checking across ALL unhappy paths
// ---------------------------------------------------------------------------
describe("CL-5 (皇冠级): fc.commands 状态机 — 任意交错换模型 / 重启 omp / 丢状态 / 压缩 / 超大输出 / 坏遥测", () => {
	test("任意事件序列下始终严格满足 50% 芝诺公式，永不崩溃、永不滞后、重启绝不抬高基线", () => {
		const catalog = makeCatalog();
		const modelPool = [
			{ tag: "200k-direct", model: MODELS.claude200k, expectedWin: 200_000 },
			{ tag: "200k-catalog", model: MODELS.claude200kNoWin, expectedWin: 200_000 },
			{ tag: "1M-direct", model: MODELS.gemini1M, expectedWin: 1_000_000 },
			{ tag: "1M-catalog", model: MODELS.gemini1MNoWin, expectedWin: 1_000_000 },
			{ tag: "128k-snake", model: MODELS.small128k, expectedWin: 128_000 },
			{ tag: "unknown-proxy", model: MODELS.unknownProxy, expectedWin: DEFAULT_CONTEXT_WINDOW },
		];

		function createHarness(initialModelEntry) {
			const harness = {
				branch: [],
				liveMessages: [],
				currentModel: initialModelEntry.model,
				expectedWin: initialModelEntry.expectedWin,
				state: createState(),
				station: null,
			};

			function mountStation() {
				const host = {
					model: {
						of: () => harness.currentModel,
						thinkingOf: () => null,
					},
				};
				const st = {
					state: harness.state,
					host,
					pricingCatalog: catalog,
					contextMessages: () => harness.liveMessages,
					persist: () => {},
					noteError: () => {},
					rewindState: () => ({ modelSwitch: null, modelSwitchInFlight: null }),
					contextWindowTokens(c = null) {
						return resolveContextWindow(this, c);
					},
					contextNudgeArmed(c = null) {
						return this.usage.isContextLimitArmed(c);
					},
				};
				st.usage = createUsageLedger({
					state: st.state,
					contextMessages: () => harness.liveMessages,
					persist: () => {},
					noteError: () => {},
					modelKeyOf,
					actualModelOf: (c) => host.model.of(c),
					window: (c) => st.contextWindowTokens(c),
				});
				st.usage.restoreFromBranch({ getBranch: () => harness.branch });
				observeActualModel(st, {});
				harness.station = st;
			}

			mountStation();
			return { harness, mountStation };
		}

		function assertInvariants(harness, ctx = {}) {
			const st = harness.station;
			const occ = st.usage.estimateOccupancy();
			expect(Number.isFinite(occ)).toBe(true);
			expect(occ).toBeGreaterThanOrEqual(0);

			const exactWin = st.contextWindowTokens(ctx);
			const effWin = exactWin ?? DEFAULT_CONTEXT_WINDOW;
			expect(effWin).toBe(harness.expectedWin);

			// Reference oracle: pure Zeno evaluateContextLimit
			const expected = evaluateContextLimit({
				occupancy: occ,
				baseline: st.usage.baselineTokens,
				window: exactWin,
			});
			expect(st.contextNudgeArmed(ctx)).toBe(expected.armed);

			// Baseline invariant: whenever measured, baseline <= lastTotalInput
			if (st.usage.lastTotalInput !== null && st.usage.baselineTokens !== null) {
				expect(st.usage.baselineTokens).toBeLessThanOrEqual(st.usage.lastTotalInput);
			}
		}

		class AssistantTurnCmd {
			constructor(inputTokens, outputTokens, corrupt) {
				this.inputTokens = inputTokens;
				this.outputTokens = outputTokens;
				this.corrupt = corrupt;
			}
			check() { return true; }
			run(_m, real) {
				const { harness } = real;
				const prevBaseline = harness.station.usage.baselineTokens;
				const usage = this.corrupt === "zero"
					? { input: 0, output: 0 }
					: this.corrupt === "nan"
						? { input: NaN, output: Infinity }
						: this.corrupt === "neg"
							? { input: -100, output: -50 }
							: { input: this.inputTokens, output: this.outputTokens };
				const msg = {
					role: "assistant",
					provider: harness.currentModel.provider,
					model: harness.currentModel.id,
					usage,
					content: [{ type: "text", text: "reply" }],
				};
				harness.branch.push({ type: "message", message: msg });
				harness.liveMessages.push(msg);
				harness.station.usage.onMessage(msg, {});
				// Baseline must NEVER ratchet upward on normal turns
				if (prevBaseline !== null && harness.station.usage.baselineTokens !== null) {
					expect(harness.station.usage.baselineTokens).toBeLessThanOrEqual(prevBaseline);
				}
				assertInvariants(harness, {});
			}
			toString() { return `AssistantTurn(${this.inputTokens},${this.outputTokens},${this.corrupt})`; }
		}

		class PendingToolOutputCmd {
			constructor(charLen) {
				this.charLen = charLen;
			}
			check() { return true; }
			run(_m, real) {
				const { harness } = real;
				const msg = {
					role: "toolResult",
					content: [{ type: "text", text: "t".repeat(this.charLen) }],
				};
				harness.branch.push({ type: "message", message: msg });
				harness.liveMessages.push(msg);
				assertInvariants(harness, {});
			}
			toString() { return `PendingToolOutput(${this.charLen})`; }
		}

		class SwitchModelCmd {
			constructor(modelEntry, callObserve) {
				this.modelEntry = modelEntry;
				this.callObserve = callObserve;
			}
			check() { return true; }
			run(_m, real) {
				const { harness } = real;
				harness.currentModel = this.modelEntry.model;
				harness.expectedWin = this.modelEntry.expectedWin;
				if (this.callObserve) {
					observeActualModel(harness.station, {});
				}
				assertInvariants(harness, {});
			}
			toString() { return `SwitchModel(${this.modelEntry.tag},obs=${this.callObserve})`; }
		}

		class CompactRewindCmd {
			constructor(boundaryType) {
				this.boundaryType = boundaryType;
			}
			check() { return true; }
			run(_m, real) {
				const { harness } = real;
				harness.branch.push({ type: this.boundaryType, id: `b-${harness.branch.length}`, summary: "reborn" });
				const rebornUser = { role: "user", content: [{ type: "text", text: "resume task" }] };
				harness.branch.push({ type: "message", message: rebornUser });
				harness.liveMessages = [rebornUser];
				harness.station.usage.resetWatermark();
				expect(harness.station.usage.baselineTokens).toBeNull();
				expect(harness.station.contextNudgeArmed({})).toBe(false);
				assertInvariants(harness, {});
			}
			toString() { return `CompactRewind(${this.boundaryType})`; }
		}

		class RestartOmpCmd {
			constructor(dropPersistedBaseline) {
				this.dropPersistedBaseline = dropPersistedBaseline;
			}
			check() { return true; }
			run(_m, real) {
				const { harness, mountStation } = real;
				const prevBaseline = harness.station.usage.baselineTokens;
				const wire = serializeState(harness.state);
				if (this.dropPersistedBaseline) {
					wire.contextBaselineTokens = null;
				}
				harness.state = deserializeState(wire);
				harness.branch = JSON.parse(JSON.stringify(harness.branch));
				const lastBoundaryIdx = harness.branch.findLastIndex((e) =>
					["compaction", "branch_summary", "reset_boundary"].includes(e.type),
				);
				harness.liveMessages = harness.branch
					.slice(lastBoundaryIdx + 1)
					.filter((e) => e.type === "message")
					.map((e) => e.message);
				mountStation();
				// Restart MUST NEVER ratchet baseline upward even when persisted state was dropped!
				if (prevBaseline !== null && harness.station.usage.baselineTokens !== null) {
					expect(harness.station.usage.baselineTokens).toBeLessThanOrEqual(prevBaseline);
				}
				assertInvariants(harness, {});
			}
			toString() { return `RestartOmp(dropBase=${this.dropPersistedBaseline})`; }
		}

		const cmdArb = fc.commands(
			[
				fc.record({
					input: fc.integer({ min: 1_000, max: 650_000 }),
					output: fc.integer({ min: 0, max: 20_000 }),
					corrupt: fc.constantFrom("ok", "ok", "ok", "zero", "nan", "neg"),
				}).map(({ input, output, corrupt }) => new AssistantTurnCmd(input, output, corrupt)),
				fc.integer({ min: 100, max: 250_000 }).map((n) => new PendingToolOutputCmd(n)),
				fc.record({
					entry: fc.constantFrom(...modelPool),
					obs: fc.boolean(),
				}).map(({ entry, obs }) => new SwitchModelCmd(entry, obs)),
				fc.constantFrom("compaction", "branch_summary", "reset_boundary").map(
					(t) => new CompactRewindCmd(t),
				),
				fc.boolean().map((drop) => new RestartOmpCmd(drop)),
			],
			{ maxCommands: 20 },
		);

		fc.assert(
			fc.property(fc.constantFrom(...modelPool), cmdArb, (initModel, cmds) => {
				const env = createHarness(initModel);
				fc.modelRun(() => ({ model: {}, real: env }), cmds);
			}),
			{ numRuns: 200 },
		);
	});
});

// ---------------------------------------------------------------------------
// CL-6: End-to-end SessionStation integration (Zeno inheritor + 200k/1M + restart)
// ---------------------------------------------------------------------------
describe("CL-6: SessionStation 端到端集成 — 200k 继承者空间、1M 切换、重启与能力坍缩", () => {
	test("200k 继承者 120k 出生在 160k 之前正常工作，超过 160k 坍缩为 CONTEXT_LIMIT，切 1M 立即解除，重启不逃逸，压缩后清零", () => {
		const catalog = makeCatalog();
		const branch = [];
		let liveMessages = [];
		let activeModel = MODELS.claude200k;

		const manager = {
			getBranch: () => branch,
			getLeafId: () => `leaf-${branch.length}`,
			buildSessionContext: () => ({ messages: liveMessages }),
			appendCustomEntry: () => {},
		};
		const host = {
			model: {
				of: () => activeModel,
				thinkingOf: () => null,
			},
			session: {
				branch: () => branch,
				agent: () => ({ kind: "main" }),
			},
			tools: {
				listSpecs: () => [{ name: "read" }, { name: "edit" }, { name: "bash" }],
			},
		};
		const ctx = {};
		const tickets = { steer: () => {}, prompt: () => {}, canSteer: true, canPrompt: true };

		const station = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		observeActualModel(station, ctx);

		// 1. Inherited scope born at 120k on 200k -> midpoint = 160k -> NOT dead on arrival!
		const msg1 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 120_000, output: 2_000 },
			content: [{ type: "text", text: "birth turn" }],
		};
		branch.push({ type: "message", message: msg1 });
		liveMessages = [msg1];
		station.onUsageMessage(msg1, ctx);
		expect(station.projectionFor(ctx).mode).toBe("ROOT_MANUAL");

		// 2. Grow past Zeno midpoint 160k (159k + 3k = 162k > 160k) -> CONTEXT_LIMIT (only scope_return)
		const msg2 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 159_000, output: 3_000 },
			content: [{ type: "text", text: "past midpoint" }],
		};
		branch.push({ type: "message", message: msg2 });
		liveMessages = [msg1, msg2];
		station.onUsageMessage(msg2, ctx);
		const limited = station.projectionFor(ctx);
		expect(limited.mode).toBe("CONTEXT_LIMIT");
		expect(limited.tools).toEqual(["scope_return"]);

		// 3. Mid-conversation switch to 1M model (midpoint = 560k, 162k <= 560k) -> lifts CONTEXT_LIMIT
		activeModel = MODELS.gemini1M;
		observeActualModel(station, ctx);
		expect(station.projectionFor(ctx).mode).toBe("ROOT_MANUAL");

		// 4. Switch back to 200k without calling observeActualModel -> live projection STILL catches it!
		activeModel = MODELS.claude200k;
		expect(station.projectionFor(ctx).mode).toBe("CONTEXT_LIMIT");

		// 5. Simulate omp restart (new SessionStation on same branch, even without persisted state)
		//    restoreFromBranch recovers baseline=120k, latest=159k+3k=162k > 160k -> still CONTEXT_LIMIT!
		const restarted = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		expect(restarted.usage.baselineTokens).toBe(120_000);
		expect(restarted.projectionFor(ctx).mode).toBe("CONTEXT_LIMIT");

		// 6. Compaction / rewind -> clears baseline & watermark and lifts CONTEXT_LIMIT
		branch.push({ type: "compaction", id: "c1", summary: "handed off" });
		liveMessages = [{ role: "user", content: [{ type: "text", text: "next phase" }] }];
		restarted.onSessionCompact(ctx);
		expect(restarted.usage.baselineTokens).toBeNull();
		expect(restarted.projectionFor(ctx).mode).toBe("ROOT_MANUAL");
	});
});

// ---------------------------------------------------------------------------
// CL-7: Child birth baseline isolation & child rewind (Defects 1 & 2)
// ---------------------------------------------------------------------------
describe("CL-7: 子 scope 出生基线隔离与 child rewind 防死循环", () => {
	test("子 scope 不继承 Root 首轮基线，Turn 0 不误死，首轮实测后按芝诺中点触发，rewind 后恢复出生基线不死循环", () => {
		const catalog = makeCatalog();
		const rootState = createState();
		rootState.contextBaselineTokens = 10_000;

		const rootMsg1 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 10_000, output: 1_000 },
			content: [{ type: "text", text: "root turn 1" }],
		};
		const rootMsg2 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 118_000, output: 2_000 },
			content: [{ type: "text", text: "root turn 2" }],
		};
		const originEntryId = "e-root-2";
		let branch = [
			{ type: "message", id: "e-root-1", message: rootMsg1 },
			{
				type: "custom",
				id: "e-state-1",
				customType: "scope.state",
				data: { version: 3, kind: "checkpoint", state: serializeState(rootState) },
			},
			{ type: "message", id: originEntryId, message: rootMsg2 },
		];
		let leafId = originEntryId;

		const manager = {
			getBranch: () => branch,
			getLeafId: () => leafId,
			branch: (id) => {
				const idx = branch.findIndex((entry) => entry.id === id);
				if (idx < 0) throw new Error(`missing ${id}`);
				branch = branch.slice(0, idx + 1);
				leafId = id;
			},
			resetLeaf: () => {
				branch = [];
				leafId = null;
			},
			buildSessionContext: () => ({
				messages: branch.filter((e) => e.type === "message").map((e) => e.message),
			}),
			appendMessage: (message) => {
				const id = `e-msg-${branch.length}`;
				branch.push({ type: "message", id, message });
				leafId = id;
				return id;
			},
			appendCustomEntry: (customType, data) => {
				const id = `e-custom-${branch.length}`;
				branch.push({ type: "custom", id, customType, data });
				leafId = id;
				return id;
			},
		};

		const ledger = createBracketLedger();
		registerFork(ledger, {
			forkId: "f-child",
			scopeId: "editor.a",
			path: "/editor.a",
			ownerId: "root",
			depth: 0,
			occam: "SEQ\n  edit",
			invariant: "keep tests green",
			budget: { read: 5, edit: 5 },
			birthContextTokens: 120_000,
			contextWindow: 200_000,
			resolvedModel: "anthropic/claude-sonnet-4-6",
		});

		let activeModel = MODELS.claude200k;
		const host = {
			model: { of: () => activeModel, thinkingOf: () => null },
			session: {
				branch: () => branch,
				agent: () => ({ kind: "subagent", id: "fork-agent-1" }),
				setMessages: () => true,
			},
			tools: { listSpecs: () => [{ name: "read" }, { name: "edit" }] },
		};
		const ctx = {};
		const tickets = { steer: () => {}, prompt: () => {}, canSteer: true, canPrompt: true };

		// 1. Construct child station on inherited branch (constructor runs before identity bind)
		const child = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		// Attach child fork identity (just like StationRegistry.attachStationPorts does)
		child.bindForkPorts({
			ledger,
			identity: { forkId: "f-child", path: "/editor.a", childDepth: 1, ledger },
		});
		child.adoptChildBranch(manager, true, originEntryId);
		observeActualModel(child, ctx);

		// Child must NOT inherit Root's 10k baseline! Must seed at 120k (Zeno midpoint 160k).
		expect(child.usage.baselineTokens).toBe(120_000);
		expect(child.usage.baselineSeeded).toBe(true);

		// 2. Append child birth receipt (~6k chars ≈ 1.8k tokens -> occupancy ~121.8k <= 160k)
		const birthMsg = {
			role: "user",
			content: [{ type: "text", text: `You are now in the scope /editor.a, role editor.\n${"x".repeat(6000)}` }],
		};
		branch.push({ type: "message", id: "e-child-birth", message: birthMsg });
		leafId = "e-child-birth";
		child.clearContextCache();

		// Turn 0 MUST NOT be DOA in CONTEXT_LIMIT!
		const turn0 = child.projectionFor(ctx);
		expect(turn0.mode).toBe("SUBSCOPE");
		expect(turn0.tools).toContain("edit");

		// 3. Child Turn 1 provider reply arrives at 123k -> replaces tentative seed once & locks
		const childMsg1 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 123_000, output: 1_000 },
			content: [{ type: "text", text: "turn 1" }],
		};
		branch.push({ type: "message", id: "e-child-1", message: childMsg1 });
		leafId = "e-child-1";
		child.clearContextCache();
		child.onUsageMessage(childMsg1, ctx);
		expect(child.usage.baselineTokens).toBe(123_000);
		expect(child.usage.baselineSeeded).toBe(false);
		expect(child.projectionFor(ctx).mode).toBe("SUBSCOPE");

		// 4. Child Turn 2 crosses Zeno midpoint (123k + (200k-123k)/2 = 161.5k) -> CONTEXT_LIMIT
		const childMsg2 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 160_000, output: 2_000 },
			content: [{ type: "text", text: "turn 2" }],
		};
		branch.push({ type: "message", id: "e-child-2", message: childMsg2 });
		leafId = "e-child-2";
		child.clearContextCache();
		child.onUsageMessage(childMsg2, ctx);
		expect(child.usage.baselineTokens).toBe(123_000); // never ratchets up
		expect(child.projectionFor(ctx).mode).toBe("CONTEXT_LIMIT");
		expect(child.projectionFor(ctx).tools).toEqual(["scope_return"]);

		// 5. Child rewinds via scope_return(continue) -> drops ALL inherited upscope prefix,
		//    retaining ONLY the exact birth message (report follows as the next prompt).
		const birthText = birthMsg.content[0].text;
		const rewound = child.commitChildRewind(ctx, { birth: birthText });
		expect(rewound.rebuilt).toHaveLength(1);
		expect(rewound.rebuilt[0].role).toBe("user");
		expect(rewound.rebuilt[0].content[0].text).toBe(birthText);
		// Inherited upscope messages are completely gone and watermark/baseline are cleared.
		expect(branch.filter((e) => e.type === "message")).toHaveLength(1);
		expect(child.usage.baselineTokens).toBeNull();
		expect(child.usage.lastTotalInput).toBeNull();
		expect(child.usage.baselineSeeded).toBe(false);

		// Reloading a freshly rewound child (ownStart === 0) must NOT resurrect pre-rewind 120k baseline
		const reloadedFreshRewound = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		reloadedFreshRewound.bindForkPorts({
			ledger,
			identity: { forkId: "f-child", path: "/editor.a", childDepth: 1, ledger },
		});
		expect(reloadedFreshRewound.usage.baselineTokens).toBeNull();
		expect(reloadedFreshRewound.projectionFor(ctx).mode).toBe("SUBSCOPE");

		// Gen 2 Turn 0 appends ONLY the returned report message after the exact birth message
		const reportMsg = {
			role: "user",
			content: [{ type: "text", text: formatRebornPrompt({ report: "gen1 findings" }) }],
		};
		manager.appendMessage(reportMsg);
		child.clearContextCache();
		expect(manager.buildSessionContext().messages).toHaveLength(2);
		expect(child.projectionFor(ctx).mode).toBe("SUBSCOPE");

		// Gen 2 Turn 1 real measurement (4k on clean context!) locks Gen 2 baseline to 4k (midpoint 102k)
		const gen2Msg1 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 4_000, output: 1_000 },
			content: [{ type: "text", text: "gen2 turn 1" }],
		};
		manager.appendMessage(gen2Msg1);
		child.clearContextCache();
		child.onUsageMessage(gen2Msg1, ctx);
		expect(child.usage.baselineTokens).toBe(4_000);
		expect(child.usage.baselineSeeded).toBe(false);
		expect(child.projectionFor(ctx).mode).toBe("SUBSCOPE");

		// 6. Reload child branch with child's own Gen 2 turns -> recovers 4k, NEVER Root's 10k or old 120k
		const reloadedChild = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		reloadedChild.bindForkPorts({
			ledger,
			identity: { forkId: "f-child", path: "/editor.a", childDepth: 1, ledger },
		});
		expect(reloadedChild.usage.baselineTokens).toBe(4_000);
		expect(reloadedChild.usage.baselineSeeded).toBe(false);
	});

	test("spawnChildTicket rewind 后仅保留精确出生消息 + 回传报告消息，彻底丢弃继承前缀", async () => {
		const catalog = makeCatalog();
		const ledger = createBracketLedger();
		const registry = createForkRegistry();
		registerFork(ledger, {
			forkId: "f-spawn-rw",
			scopeId: "editor.rw",
			path: "/editor.rw",
			ownerId: "root",
			depth: 0,
			occam: "SEQ\n  work",
			invariant: "clean rewind",
			birthContextTokens: 120_000,
			contextWindow: 200_000,
		});

		const inherited1 = { role: "user", content: [{ type: "text", text: "huge upscope history 1" }] };
		const inherited2 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 118_000, output: 2_000 },
			content: [{ type: "text", text: "huge upscope history 2" }],
		};
		let branch = [
			{ type: "message", id: "u0", message: inherited1 },
			{ type: "message", id: "a0", message: inherited2 },
		];
		let leafId = "a0";
		const manager = {
			getBranch: () => branch,
			getLeafId: () => leafId,
			branch: (id) => {
				const idx = branch.findIndex((e) => e.id === id);
				branch = branch.slice(0, idx + 1);
				leafId = id;
			},
			resetLeaf: () => {
				branch = [];
				leafId = null;
			},
			appendMessage: (message) => {
				const id = `m-${branch.length}`;
				branch.push({ type: "message", id, message });
				leafId = id;
				return id;
			},
			appendCustomEntry: (customType, data) => {
				const id = `c-${branch.length}`;
				branch.push({ type: "custom", id, customType, data });
				leafId = id;
				return id;
			},
			buildSessionContext: () => ({
				messages: branch.filter((e) => e.type === "message").map((e) => e.message),
			}),
		};

		const host = {
			model: { of: () => MODELS.claude200k, thinkingOf: () => null },
			session: {
				branch: () => branch,
				agent: () => ({ kind: "subagent" }),
				setMessages: (_ctx, msgs) => {
					session.agent.state.messages = msgs.slice();
					return true;
				},
			},
			tools: { listSpecs: () => [{ name: "read" }] },
		};
		const tickets = { steer: () => {}, prompt: () => {}, canSteer: true, canPrompt: true };
		const childStation = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		childStation.bindForkPorts({
			registry,
			ledger,
			identity: { forkId: "f-spawn-rw", path: "/editor.rw", childDepth: 1, ledger },
		});

		const birthReceipt = "You are now in the scope /editor.rw, role editor.\nProcess (occam):\nSEQ\n  work";
		let gen2MessagesAtPrompt = null;
		let turnCount = 0;
		const session = {
			agent: {
				id: "agent-rw",
				state: { messages: [inherited1, inherited2], stopReason: "stop" },
			},
			settleInFlightMessagePersistence: async () => {},
			prompt: async (text) => {
				turnCount += 1;
				const userMsg = { role: "user", content: [{ type: "text", text }] };
				manager.appendMessage(userMsg);
				session.agent.state.messages.push(userMsg);
				if (turnCount === 1) {
					// Gen 1 triggers child rewind (`continue`)
					const reply = { role: "assistant", content: [{ type: "text", text: "gen1 partial work" }] };
					manager.appendMessage(reply);
					session.agent.state.messages.push(reply);
					childStation.stageChildRewind({ report: "gen1 partial work\n\nensures step1", generation: 1, id: "ret-1" });
				} else if (turnCount === 2) {
					// Capture exact live messages entering Gen 2!
					gen2MessagesAtPrompt = session.agent.state.messages.map((m) => ({
						role: m.role,
						text: m.content[0].text,
					}));
					const reply = { role: "assistant", content: [{ type: "text", text: "gen2 final work" }] };
					manager.appendMessage(reply);
					session.agent.state.messages.push(reply);
					markReady(ledger, "f-spawn-rw", { ok: true, record: "gen2 final work" });
				}
			},
		};

		const result = await spawnChildTicket(
			{ forkId: "f-spawn-rw", path: "/editor.rw", receipt: birthReceipt },
			{
				registry,
				ledger,
				createSession: async () => ({ ok: true, session, originEntryId: "a0" }),
				prepareChild: () => ({ ok: true, station: childStation, ctx: {} }),
			},
		);

		expect(result.failed).toBe(false);
		expect(turnCount).toBe(2);
		// Gen 2 MUST contain ONLY: (1) exact birth message, (2) returned report message — ZERO inherited upscope messages!
		expect(gen2MessagesAtPrompt).toHaveLength(2);
		expect(gen2MessagesAtPrompt[0]).toEqual({ role: "user", text: birthReceipt });
		expect(gen2MessagesAtPrompt[1].role).toBe("user");
		expect(gen2MessagesAtPrompt[1].text).toContain("gen1 partial work");
		expect(gen2MessagesAtPrompt[1].text).toContain("ensures step1");
		// Birth receipt is NOT duplicated inside the report message
		expect(gen2MessagesAtPrompt[1].text).not.toContain("You are now in the scope /editor.rw");
	});

	test("1M upscope 在 250k fork 出 200k 子 scope 时无剩余空间，立即触发 CONTEXT_LIMIT", () => {
		const catalog = makeCatalog();
		const rootMsg = {
			role: "assistant",
			provider: "google",
			model: "gemini-2.5-pro",
			usage: { input: 248_000, output: 2_000 },
			content: [{ type: "text", text: "1M turn" }],
		};
		const branch = [{ type: "message", id: "e1", message: rootMsg }];
		const manager = {
			getBranch: () => branch,
			getLeafId: () => "e1",
			buildSessionContext: () => ({ messages: [rootMsg] }),
			appendCustomEntry: () => {},
		};
		const ledger = createBracketLedger();
		registerFork(ledger, {
			forkId: "f-over",
			scopeId: "editor.over",
			path: "/editor.over",
			ownerId: "root",
			depth: 0,
			occam: "SEQ\n  work",
			invariant: "strict",
			birthContextTokens: 250_000,
			contextWindow: 200_000,
			resolvedModel: "anthropic/claude-sonnet-4-6",
		});
		const host = {
			model: { of: () => MODELS.claude200k, thinkingOf: () => null },
			session: { branch: () => branch, agent: () => ({ kind: "subagent" }) },
			tools: { listSpecs: () => [{ name: "read" }] },
		};
		const tickets = { steer: () => {}, prompt: () => {}, canSteer: true, canPrompt: true };
		const child = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		child.bindForkPorts({
			ledger,
			identity: { forkId: "f-over", path: "/editor.over", childDepth: 1, ledger },
		});
		expect(child.projectionFor({}).mode).toBe("CONTEXT_LIMIT");
	});
});

// ---------------------------------------------------------------------------
// CL-8: Mode priority FINAL_ANSWER > ABANDONED > CONTEXT_LIMIT & readOnly
// ---------------------------------------------------------------------------
describe("CL-8: 模式优先级 — FINAL_ANSWER 压过 CONTEXT_LIMIT，readOnly 不受 CONTEXT_LIMIT 坍缩", () => {
	test("属性测试：严格遵守 readOnly > FINAL_ANSWER > ABANDONED > CONTEXT_LIMIT > normal", () => {
		fc.assert(
			fc.property(
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				(isChild, readOnly, canStop, abandoned, contextOverHalf, autopilot) => {
					const proj = projectCapabilities({
						isChild,
						readOnly,
						canStop,
						abandoned: abandoned ? { by: "/" } : null,
						contextOverHalf,
						autopilot,
						role: isChild ? "editor" : "manager",
						selfPath: isChild ? "/editor.a" : "/",
						hostToolNames: ["read", "grep", "edit", "bash"],
					});
					if (readOnly) {
						expect(proj.mode).toBe("SUBSCOPE");
						expect(proj.tools).toContain("read");
						expect(proj.tools).not.toContain("scope_return");
					} else if (!isChild && canStop) {
						expect(proj.mode).toBe("FINAL_ANSWER");
						expect(proj.tools).toEqual([]);
					} else if (isChild && abandoned) {
						expect(proj.mode).toBe("ABANDONED");
						expect(proj.tools).toEqual(["scope_return"]);
					} else if (contextOverHalf) {
						expect(proj.mode).toBe("CONTEXT_LIMIT");
						expect(proj.tools).toEqual(["scope_return"]);
					} else {
						expect(proj.mode).toBe(isChild ? "SUBSCOPE" : autopilot ? "ROOT_AUTOPILOT" : "ROOT_MANUAL");
					}
				},
			),
			{ numRuns: 300 },
		);
	});

	test("Root 在 CONTEXT_LIMIT 下 scope_return(seal) 后立即进入 FINAL_ANSWER 且可自然结束", () => {
		const catalog = makeCatalog();
		const msg0 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 10_000, output: 500 },
			content: [{ type: "text", text: "birth" }],
		};
		const msg = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 150_000, output: 5_000 },
			content: [{ type: "text", text: "over half" }],
		};
		const branch = [
			{ type: "message", id: "m0", message: msg0 },
			{ type: "message", id: "m1", message: msg },
		];
		const manager = {
			getBranch: () => branch,
			getLeafId: () => "m1",
			buildSessionContext: () => ({ messages: [msg0, msg] }),
			appendCustomEntry: () => {},
		};
		const host = {
			model: { of: () => MODELS.claude200k, thinkingOf: () => null },
			session: { branch: () => branch, agent: () => ({ kind: "main" }) },
			tools: { listSpecs: () => [{ name: "read" }] },
		};
		const tickets = { steer: () => {}, prompt: () => {}, canSteer: true, canPrompt: true };
		const ctx = {};
		const root = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		root.onUsageMessage(msg0, ctx);
		root.onUsageMessage(msg, ctx);
		expect(root.projectionFor(ctx).mode).toBe("CONTEXT_LIMIT");

		const sealed = root.executeReturn(
			"rc-1",
			{ dafny: "ensures done", [RETURN_OATH_KEY]: RETURN_OATH_VALUE },
			ctx,
		);
		expect(sealed.isError).not.toBe(true);
		expect(root.projectionFor(ctx).mode).toBe("FINAL_ANSWER");
		expect(root.projectionFor(ctx).tools).toEqual([]);
		expect(root.onSessionStop(ctx)).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// CL-9: Mid-turn turnProjection freeze across tool-confiscation & broadcast
// ---------------------------------------------------------------------------
describe("CL-9: 轮内 turnProjection 冻结 — 本轮越过中点不撤销已承诺工具，ABANDONED 立即覆写", () => {
	test("assistant_message 越过 50% 后，本轮 js gateway / direct wrapper / control wrapper / scope_broadcast 仍放行，下一轮才坍缩", async () => {
		const catalog = makeCatalog();
		const msg1 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 20_000, output: 1_000 },
			content: [{ type: "text", text: "birth" }],
		};
		const branch = [{ type: "message", id: "m1", message: msg1 }];
		let leafId = "m1";
		const manager = {
			getBranch: () => branch,
			getLeafId: () => leafId,
			buildSessionContext: () => ({ messages: branch.map((e) => e.message) }),
			appendCustomEntry: () => {},
		};
		const ledger = createBracketLedger();
		registerFork(ledger, {
			forkId: "f-ed",
			scopeId: "editor.x",
			path: "/editor.x",
			ownerId: "root",
			depth: 0,
			occam: "SEQ\n  edit",
			invariant: "atomic",
			budget: { edit: 5 },
			birthContextTokens: 20_000,
			contextWindow: 200_000,
		});

		let editCalls = 0;
		let forkCalls = 0;
		const editTool = {
			name: "edit",
			description: "Edit file",
			parameters: { type: "object" },
			execute: async () => {
				editCalls += 1;
				return { content: [{ type: "text", text: "edited" }] };
			},
		};
		const forkTool = {
			name: "scope_fork",
			description: "Fork",
			parameters: { type: "object" },
			execute: async () => {
				forkCalls += 1;
				return { content: [{ type: "text", text: "forked" }] };
			},
		};
		const jsTool = { name: "js", description: "JS", parameters: { type: "object" }, execute: async () => ({}) };
		const agent = { state: { tools: [jsTool, editTool, forkTool] } };
		const ctx = { agent };

		const host = {
			model: { of: () => MODELS.claude200k, thinkingOf: () => null },
			session: { branch: () => branch, agent: () => ({ kind: "subagent" }) },
			tools: { listSpecs: () => [{ name: "edit" }] },
		};
		const tickets = { steer: () => {}, prompt: () => {}, canSteer: true, canPrompt: true };
		const station = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		station.bindForkPorts({
			ledger,
			identity: { forkId: "f-ed", path: "/editor.x", childDepth: 1, ledger },
			broadcastPort: () => Promise.resolve({ delivered: ["/"], queued: [], failed: [] }),
		});
		station.onUsageMessage(msg1, ctx);

		const engine = { hasStation: () => true, peekStation: () => station, station: () => station };
		const gateway = createToolGateway(() => engine);
		confiscateContext(() => engine, ctx);

		// 1. Prepare Turn 2 below midpoint (21k <= 110k) -> freezes SUBSCOPE tools
		const probe = station.prepareRequest(ctx, null);
		expect(probe.capKeys).toContain("edit");
		expect(probe.capKeys).toContain("scope_fork");
		expect(probe.capKeys).toContain("scope_broadcast");

		// 2. Assistant frame pushes occupancy past 110k midpoint BEFORE tool execution
		const msg2 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 109_000, output: 5_000 },
			content: [{ type: "toolCall", id: "tc-1", name: "js", arguments: {} }],
		};
		branch.push({ type: "message", id: "m2", message: msg2 });
		leafId = "m2";
		station.clearContextCache();
		station.onAssistantMessage(msg2, ctx);

		// Live peekProjection already sees CONTEXT_LIMIT (for next turn's capSignature)...
		expect(station.peekProjection(ctx).mode).toBe("CONTEXT_LIMIT");
		// ...but admittedProjection honors the frozen turnProjection!
		expect(station.admittedProjection(ctx).mode).toBe("SUBSCOPE");
		expect(station.admittedProjection(ctx).tools).toContain("edit");

		// All four admission surfaces allow the promised tools in this turn:
		const gwRes = await gateway.execute("edit", "tc-1#0", { path: "a.mjs" }, null, undefined, ctx);
		expect(gwRes.content[0].text).toBe("edited");
		const directRes = await editTool.execute("tc-2", { path: "a.mjs" }, null, undefined, ctx);
		expect(directRes.isError).not.toBe(true);
		const controlRes = await forkTool.execute("tc-3", {}, null, undefined, ctx);
		expect(controlRes.isError).not.toBe(true);
		const bcastRes = await broadcastTicket(station, "tc-4", { assumption: "fact" }, ctx);
		expect(bcastRes.isError).not.toBe(true);
		expect(editCalls).toBe(2);
		expect(forkCalls).toBe(1);

		// 3. External ABANDONED mid-turn overrides freeze immediately
		ledger.forks["f-ed"].abandonRequested = true;
		ledger.forks["f-ed"].abandonedBy = "/";
		expect(station.admittedProjection(ctx).mode).toBe("ABANDONED");
		expect(() => gateway.execute("edit", "tc-5", { path: "a.mjs" }, null, undefined, ctx)).toThrow(
			/not admitted/,
		);

		// 4. Lift ABANDONED and advance to next prepareRequest -> now freezes CONTEXT_LIMIT
		ledger.forks["f-ed"].abandonRequested = false;
		const nextProbe = station.prepareRequest(ctx, probe);
		expect(nextProbe.capKeys).toEqual(["scope_return"]);
		expect(station.admittedProjection(ctx).mode).toBe("CONTEXT_LIMIT");
		const denied = await editTool.execute("tc-6", { path: "a.mjs" }, null, undefined, ctx);
		expect(denied.isError).toBe(true);
		expect(denied.details.code).toBe("TOOL_UNAVAILABLE");
	});
});

// ---------------------------------------------------------------------------
// CL-10: CONTEXT_LIMIT nudge bound & status / non-rewindable Root guards
// ---------------------------------------------------------------------------
describe("CL-10: CONTEXT_LIMIT 遵守 MAX_RETURN_NUDGES 上限与状态/不可 rewind 防护", () => {
	test("子 scope 在 CONTEXT_LIMIT 下最多 nudge MAX_RETURN_NUDGES 次，已结束子 scope 与不可 rewind Root 不死循环", () => {
		const ledger = createBracketLedger();
		const reg = registerFork(ledger, {
			forkId: "f-sub",
			scopeId: "editor.s",
			path: "/editor.s",
			ownerId: "root",
			depth: 0,
			occam: "SEQ\n  work",
			invariant: "bounded",
		});
		const record = reg.fork;

		// nudgeDecision charges "return" while under MAX_RETURN_NUDGES
		expect(
			nudgeDecision({ hasToolCalls: false, ledger, ownerId: "f-sub", mode: "CONTEXT_LIMIT" }),
		).toMatchObject({ kind: "steer", charge: "return" });

		// SessionStation.onSessionStop spends allowance up to MAX_RETURN_NUDGES then yields undefined
		const msg0 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 10_000, output: 500 },
			content: [{ type: "text", text: "birth" }],
		};
		const msg = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 150_000, output: 5_000 },
			content: [{ type: "text", text: "stopped" }],
		};
		const branch = [
			{ type: "message", id: "m0", message: msg0 },
			{ type: "message", id: "m1", message: msg },
		];
		const manager = {
			getBranch: () => branch,
			getLeafId: () => "m1",
			buildSessionContext: () => ({ messages: [msg0, msg] }),
			appendCustomEntry: () => {},
		};
		const host = {
			model: { of: () => MODELS.claude200k, thinkingOf: () => null },
			session: { branch: () => branch, agent: () => ({ kind: "subagent" }) },
			tools: { listSpecs: () => [{ name: "read" }] },
		};
		const tickets = { steer: () => {}, prompt: () => {}, canSteer: true, canPrompt: true };
		const child = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, makeCatalog());
		child.bindForkPorts({
			ledger,
			identity: { forkId: "f-sub", path: "/editor.s", childDepth: 1, ledger },
		});
		child.onUsageMessage(msg0, {});
		child.onUsageMessage(msg, {});

		for (let i = 0; i < MAX_RETURN_NUDGES; i += 1) {
			expect(child.onSessionStop({})).toBeDefined();
		}
		expect(returnNudgesOf(record)).toBe(MAX_RETURN_NUDGES);
		expect(child.onSessionStop({})).toBeUndefined();
		expect(
			nudgeDecision({ hasToolCalls: false, ledger, ownerId: "f-sub", mode: "CONTEXT_LIMIT" }),
		).toEqual({ kind: "none" });

		// Closed (READY) child never gets nudged under CONTEXT_LIMIT
		record.returnNudges = 0;
		markReady(ledger, "f-sub", { ok: true });
		expect(
			nudgeDecision({ hasToolCalls: false, ledger, ownerId: "f-sub", mode: "CONTEXT_LIMIT" }),
		).toEqual({ kind: "none" });
		expect(child.onSessionStop({})).toBeUndefined();

		// Non-rewindable Root with unreceived children must not loop infinitely
		expect(
			nudgeDecision({
				hasToolCalls: false,
				ledger,
				ownerId: null,
				mode: "CONTEXT_LIMIT",
				unreceived: 1,
				canRewindRoot: false,
			}),
		).toEqual({ kind: "none" });

		const rootHost = {
			model: { of: () => MODELS.claude200k, thinkingOf: () => null },
			session: {
				branch: () => branch,
				agent: () => ({ kind: "main" }),
				canRewindRoot: () => false,
			},
			tools: { listSpecs: () => [] },
		};
		const root = createTestStation(SessionStation, manager, rootHost, tickets, { host: () => rootHost }, makeCatalog());
		root.bindForkPorts({ ledger });
		root.onUsageMessage(msg0, {});
		root.onUsageMessage(msg, {});
		expect(root.projectionFor({}).mode).toBe("CONTEXT_LIMIT");
		expect(root.onSessionStop({})).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// CL-11: Multi-provider slash model IDs & record.contextWindow fallback
// ---------------------------------------------------------------------------
describe("CL-11: 多 provider 含 `/` 模型 ID 窗口隔离与 record.contextWindow 回落", () => {
	test("ingest 为不同 provider 的同名含 `/` 模型保留独立 fullId 与窗口，不互相覆盖也不跨 provider 借窗", async () => {
		const dir = mkdtempSync(join(tmpdir(), "herd-cl11-"));
		const prevOmp = process.env.OMP_CODING_AGENT_DIR;
		const prevPi = process.env.PI_CODING_AGENT_DIR;
		try {
			writeFileSync(
				join(dir, "models.json"),
				JSON.stringify({
					providers: {
						kw92: {
							models: [
								{ id: "openai-codex/gpt-6.2-sol", contextWindow: 1_000_000 },
							],
						},
						kw92lite: {
							models: [
								{ id: "openai-codex/gpt-6.2-sol", contextWindow: 200_000 },
							],
						},
					},
				}),
			);
			process.env.OMP_CODING_AGENT_DIR = dir;
			process.env.PI_CODING_AGENT_DIR = dir;
			const catalog = await loadPricingCatalog();

			expect(catalog.byFullId.get("kw92/openai-codex/gpt-6.2-sol")?.contextWindow).toBe(1_000_000);
			expect(catalog.byFullId.get("kw92lite/openai-codex/gpt-6.2-sol")?.contextWindow).toBe(200_000);

			const stL = {
				pricingCatalog: catalog,
				usage: { lastCtxModel: { provider: "kw92", id: "openai-codex/gpt-6.2-sol" } },
			};
			const stM = {
				pricingCatalog: catalog,
				usage: { lastCtxModel: { provider: "kw92lite", id: "openai-codex/gpt-6.2-sol" } },
			};
			expect(resolveContextWindow(stL)).toBe(1_000_000);
			expect(resolveContextWindow(stM)).toBe(200_000);

			// Uncataloged third provider sharing the same slash id must NOT borrow kw92's 1M or kw92lite's 200k
			const stOther = {
				pricingCatalog: catalog,
				usage: {
					lastCtxModel: { provider: "other-proxy", id: "openai-codex/gpt-6.2-sol" },
					lastUsageModelKey: "kw92/openai-codex/gpt-6.2-sol",
				},
				state: { baseModelKey: "kw92/openai-codex/gpt-6.2-sol" },
				branchRecord: () => ({
					resolvedModel: "kw92/openai-codex/gpt-6.2-sol",
					contextWindow: 1_000_000,
				}),
				forkWindowPort: () => 1_000_000,
			};
			expect(resolveContextWindow(stOther)).toBeNull();

			// Direct provider `{ provider: "openai-codex", id: "gpt-6.2-sol" }` whose
			// qualified key matches kw92's bare slash id must NOT borrow kw92/kw92lite's window.
			const stDirectOpenAI = {
				pricingCatalog: catalog,
				usage: {
					lastCtxModel: { provider: "openai-codex", id: "gpt-6.2-sol" },
					lastUsageModelKey: "kw92/openai-codex/gpt-6.2-sol",
				},
				state: { baseModelKey: "kw92/openai-codex/gpt-6.2-sol" },
				branchRecord: () => ({
					resolvedModel: "kw92/openai-codex/gpt-6.2-sol",
					contextWindow: 1_000_000,
				}),
				forkWindowPort: () => 1_000_000,
			};
			expect(resolveContextWindow(stDirectOpenAI)).toBeNull();

			// Matching fork record.contextWindow works as fallback when forkWindowPort is absent
			const stForkFallback = {
				pricingCatalog: null,
				usage: { lastCtxModel: { provider: "kw92lite", id: "openai-codex/gpt-6.2-sol" } },
				branchRecord: () => ({
					resolvedModel: "kw92lite/openai-codex/gpt-6.2-sol",
					contextWindow: 200_000,
				}),
			};
			expect(resolveContextWindow(stForkFallback)).toBe(200_000);
		} finally {
			if (prevOmp === undefined) delete process.env.OMP_CODING_AGENT_DIR;
			else process.env.OMP_CODING_AGENT_DIR = prevOmp;
			if (prevPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevPi;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// CL-12: Telemetry edge cases (zero-init usage, pending input, excludeFromContext)
// ---------------------------------------------------------------------------
describe("CL-12: 遥测边界 — 零 usage 占位不吞掉后续实测、pending 大输入即时生效、excludeFromContext 不虚高", () => {
	test("assistant_message 先带零 usage 占位时，message_end 在同对象补全真实 usage 仍被正确吸收", () => {
		const st = createState();
		const msg = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			content: [{ type: "text", text: "streaming" }],
		};
		const ledger = createUsageLedger({
			state: st,
			contextMessages: () => [msg],
			modelKeyOf,
			window: () => 200_000,
		});

		// assistant_message fires with zero-initialized usage
		ledger.onMessage(msg, {});
		expect(ledger.lastTotalInput).toBeNull();
		expect(ledger.isContextLimitArmed()).toBe(false);

		// message_end populates real usage on the SAME message object
		msg.usage = { input: 165_000, output: 3_000 };
		ledger.onMessage(msg, {});
		expect(ledger.lastTotalInput).toBe(165_000);
		expect(ledger.baselineTokens).toBe(165_000);

		// Subsequent turn on same ledger still tracks properly
		const msg2 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 185_000, output: 2_000 },
			content: [{ type: "text", text: "turn 2" }],
		};
		ledger.onMessage(msg2, {});
		// midpoint(165k, 200k) = 182.5k; 187k > 182.5k -> armed!
		expect(ledger.isContextLimitArmed()).toBe(true);
	});

	test("prepareRequest 计入未持久化的 history.pending 大输入，且 excludeFromContext 自定义消息不虚高占用", () => {
		const catalog = makeCatalog();
		const msg1 = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			usage: { input: 10_000, output: 500 },
			content: [{ type: "text", text: "turn 1" }],
		};
		const uiCard = {
			role: "custom",
			customType: "herd.fork-activity",
			excludeFromContext: true,
			content: "u".repeat(500_000),
		};
		const branch = [
			{ type: "message", id: "m1", message: msg1 },
			{ type: "message", id: "m2", message: uiCard },
		];
		const manager = {
			getBranch: () => branch,
			getLeafId: () => "m2",
			buildSessionContext: () => ({ messages: [msg1, uiCard] }),
			appendCustomEntry: () => {},
		};
		const host = {
			model: { of: () => MODELS.claude200k, thinkingOf: () => null },
			session: { branch: () => branch, agent: () => ({ kind: "main" }) },
			tools: { listSpecs: () => [{ name: "read" }] },
		};
		const tickets = { steer: () => {}, prompt: () => {}, canSteer: true, canPrompt: true };
		const ctx = {};
		const station = createTestStation(SessionStation, manager, host, tickets, { host: () => host }, catalog);
		station.onUsageMessage(msg1, ctx);

		// excludeFromContext UI card (500k chars) must NOT inflate occupancy
		expect(station.projectionFor(ctx).mode).toBe("ROOT_MANUAL");
		// Unmeasured charEstimate also ignores excludeFromContext
		const coldLedger = createUsageLedger({
			state: createState(),
			contextMessages: () => [uiCard],
			modelKeyOf,
			window: () => 200_000,
		});
		expect(coldLedger.estimateOccupancy()).toBe(0);
		expect(coldLedger.isContextLimitArmed()).toBe(false);

		// Huge unpersisted pending user input in prepareRequest immediately triggers CONTEXT_LIMIT
		const hugePending = { role: "user", content: [{ type: "text", text: "p".repeat(400_000) }] };
		const receipt = station.prepareRequest(ctx, null, {
			prefix: [msg1],
			pending: [hugePending],
		});
		expect(receipt.capKeys).toEqual(["scope_return"]);
	});

	test("commitChildRewind 与 commitRootRewind 同步清空共享账本中的旧高水位占用并更新 Root 快照叶", () => {
		const catalog = makeCatalog();
		const ledger = createBracketLedger();
		const rootEntries = [
			{ type: "message", id: "r1", parentId: null, message: { role: "user", content: [{ type: "text", text: "goal" }] } },
		];
		let rootLeaf = "r1";
		const rootManager = {
			getSessionId: () => "rewind-snap-test",
			getLeafId: () => rootLeaf,
			getBranch: () => rootEntries.slice(),
			appendMessage(message) {
				const id = `r${rootEntries.length + 1}`;
				rootEntries.push({ type: "message", id, parentId: rootLeaf, message });
				rootLeaf = id;
				return id;
			},
			appendCompaction(summary, _s, firstKeptEntryId, tokensBefore, details) {
				const id = `c${rootEntries.length + 1}`;
				rootEntries.push({ type: "compaction", id, parentId: rootLeaf, summary, firstKeptEntryId, tokensBefore, details });
				rootLeaf = id;
				return id;
			},
			appendCustomEntry(customType, data) {
				const id = `x${rootEntries.length + 1}`;
				rootEntries.push({ type: "custom", id, parentId: rootLeaf, customType, data });
				rootLeaf = id;
				return id;
			},
			buildSessionContext: () => ({
				messages: rootEntries.filter((e) => e.type === "message").map((e) => e.message),
			}),
		};
		const rootHost = {
			model: { of: () => MODELS.claude200k, thinkingOf: () => null },
			session: {
				branch: () => rootEntries.slice(),
				agent: () => ({ kind: "main" }),
				setMessages: () => true,
			},
			tools: { listSpecs: () => [{ name: "read" }] },
		};
		const tickets = { steer: () => {}, prompt: () => {}, canSteer: true, canPrompt: true };
		const rootStation = createTestStation(SessionStation, rootManager, rootHost, tickets, { host: () => rootHost }, catalog);
		rootStation.bindForkPorts({ ledger, identity: null });
		rootStation.noteSnapshotMeta("r1", 185_000);
		expect(ledger.root.contextTokens).toBe(185_000);
		expect(ledger.root.safeSnapshotLeafId).toBe("r1");

		rootStation.state.relay.pendingRewind = { generation: 1, report: "handoff", id: "ret-1" };
		expect(rootStation.commitRootRewind({}, { pending: rootStation.state.relay.pendingRewind, generation: 1, id: "ret-1" })).toBe(true);
		expect(ledger.root.contextTokens).toBeNull();
		expect(ledger.root.safeSnapshotLeafId).not.toBe("r1");

		// Child rewind clears stale record.snapshotContextTokens too.
		registerFork(ledger, {
			forkId: "f-rw",
			ownerId: "root",
			depth: 0,
			path: "/editor.rw",
			occam: "SEQ\n  edit",
			invariant: "clear occupancy after rewind",
			profession: "You are an editor.",
			budget: { edit: 2 },
			safeSnapshotLeafId: "old-leaf",
			snapshotContextTokens: 190_000,
		});
		const childEntries = [];
		let childLeaf = null;
		const childManager = {
			getSessionId: () => "rewind-snap-test",
			getLeafId: () => childLeaf,
			getBranch: () => childEntries.slice(),
			resetLeaf() { childEntries.length = 0; childLeaf = null; },
			branch(id) { childLeaf = id; },
			appendMessage(message) {
				const id = `m${childEntries.length + 1}`;
				childEntries.push({ type: "message", id, parentId: childLeaf, message });
				childLeaf = id;
				return id;
			},
			appendCustomEntry(customType, data) {
				const id = `k${childEntries.length + 1}`;
				childEntries.push({ type: "custom", id, parentId: childLeaf, customType, data });
				childLeaf = id;
				return id;
			},
			buildSessionContext: () => ({
				messages: childEntries.filter((e) => e.type === "message").map((e) => e.message),
			}),
		};
		const childHost = {
			model: { of: () => MODELS.claude200k, thinkingOf: () => null },
			session: {
				branch: () => childEntries.slice(),
				agent: () => ({ kind: "sub", id: "fork-rw" }),
				setMessages: () => true,
			},
			tools: { listSpecs: () => [{ name: "edit" }] },
		};
		const childStation = createTestStation(SessionStation, childManager, childHost, tickets, { host: () => childHost }, catalog);
		childStation.bindForkPorts({ ledger, identity: { forkId: "f-rw", path: "/editor.rw", childDepth: 1 } });
		expect(ledger.forks["f-rw"].snapshotContextTokens).toBe(190_000);

		childStation.commitChildRewind({}, { birth: "You are now in the scope /editor.rw," });
		expect(ledger.forks["f-rw"].snapshotContextTokens).toBeNull();
		expect(ledger.forks["f-rw"].safeSnapshotLeafId).not.toBe("old-leaf");
		expect(childEntries.some((entry) => entry.id === ledger.forks["f-rw"].safeSnapshotLeafId)).toBe(true);
	});
});
