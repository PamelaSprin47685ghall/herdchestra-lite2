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
import { createState } from "../../src/scope/state.mjs";
import { deserializeState, serializeState } from "../../src/scope/state-codec.mjs";
import { createUsageLedger } from "../../src/scope/usage-ledger.mjs";
import { extractModelWindow, resolveContextWindow } from "../../src/station/domain/context.mjs";
import { modelKeyOf, observeActualModel } from "../../src/station/models.mjs";
import { SessionStation } from "../../src/station/station.mjs";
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
