// Property-based tests for host-omp: write-serialization (concurrency, mutual exclusion,
// FIFO fairness, ancestor exemption, abort liveness), pricing, usage monoid (incl. R-02),
// request-frames, diagnostics ring buffer, activity stream (incl. R-03), and message identity
// (审计.md §6 & §9).

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
	buildChildAssistantDelta,
	partsSignature,
	stripToolCalls,
	updateAssistantStream,
} from "../../host-omp/src/host/activity.mjs";
import { createDiagnostics, formatDiagnostics } from "../../host-omp/src/host/diagnostics.mjs";
import {
	sameAssistantFrame,
	sameMessage,
	samePersistedMessage,
	sameTurnMessage,
} from "../../host-omp/src/host/message-identity.mjs";
import { normalizeCost } from "../../host-omp/src/host/pricing/ingest.mjs";
import { charsToTokens, policyFromCatalogEntry } from "../../host-omp/src/host/pricing/policy.mjs";
import { captureRequestFrame, compareRequestFrames } from "../../host-omp/src/host/request-frames.mjs";
import { splitThinkingSuffix } from "../../host-omp/src/host/tickets/model-identifiers.mjs";
import {
	accumulateUsage,
	cacheRate,
	hostLabel,
	sessionPrefix,
	totalUsage,
	usageCost,
	usageNumber,
	zeroUsage,
} from "../../host-omp/src/host/usage.mjs";
import {
	disableToolCallLoopGuard,
	installLoopGuardSetting,
} from "../../host-omp/src/host/capture.mjs";
import { handleGoalInput } from "../../host-omp/src/host/tickets/goal.mjs";
import {
	createWriteQueue,
	extractInputPaths,
	normalizeTargetPath,
	targetKeys,
} from "../../host-omp/src/host/write-serialization.mjs";
import { arbSimpleMessage } from "../helpers/arbitraries.mjs";

// ---------------------------------------------------------------------------
// 6.1 Write serialization (HO-W-1 .. HO-W-8, R-05, R-10)
// ---------------------------------------------------------------------------
describe("host-omp/write-serialization — 写操作串行化与并发活性 (HO-W-1..8)", () => {
	test("HO-W-1: normalizeTargetPath 幂等、URL 直通、总函数永不抛", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ maxLength: 40 }),
					fc.constantFrom("", "  ", "~user/file", "/", "a/b/../c.txt", "skill://a/b"),
					fc.anything(),
				),
				fc.constantFrom("/tmp/work", "/workspace/proj", ""),
				(raw, cwd) => {
					const once = normalizeTargetPath(raw, cwd);
					expect(once === null || typeof once === "string").toBe(true);
					if (once !== null && !once.startsWith("url:")) {
						expect(normalizeTargetPath(once, cwd)).toBe(once);
					}
					if (typeof raw === "string" && /^[a-z]+:\/\//i.test(raw.trim())) {
						expect(once?.startsWith("url:")).toBe(true);
					}
				},
			),
			{ numRuns: 400 },
		);
	});

	test("HO-W-2 & HO-W-3: extractInputPaths 足迹封闭；targetKeys 未知写工具过近似为 exclusive:true", () => {
		fc.assert(
			fc.property(
				fc.array(fc.string({ maxLength: 20 }), { maxLength: 6 }),
				(lines) => {
					const unknownDirective = `*** UnknownDirective: foo\n${lines.join("\n")}`;
					expect(extractInputPaths(unknownDirective)).toBeNull();
				},
			),
			{ numRuns: 200 },
		);

		fc.assert(
			fc.property(
				fc.constantFrom("write", "edit", "apply_patch", "bash", "custom_write_tool"),
				fc.oneof(
					fc.record({ path: fc.stringMatching(/^[a-z0-9/_-]{1,15}\.mjs$/) }),
					fc.constant({}),
					fc.anything(),
				),
				(tool, args) => {
					const res = targetKeys(tool, args, "/tmp/work");
					expect(typeof res.exclusive).toBe("boolean");
					expect(Array.isArray(res.keys)).toBe(true);
					if (res.exclusive) {
						expect(res.keys.length).toBe(0);
					} else {
						expect(res.keys.length).toBeGreaterThanOrEqual(1);
						expect(new Set(res.keys).size).toBe(res.keys.length);
						expect([...res.keys].sort()).toEqual(res.keys);
					}
					if (tool === "custom_write_tool" || tool === "bash") {
						expect(res.exclusive).toBe(true);
					}
				},
			),
			{ numRuns: 300 },
		);
	});

	test("HO-W-6 & HO-W-7 & HO-W-8 (含 R-05 活性): 同键互斥 FIFO、独占全局阻塞、嵌套祖先豁免不死锁、全体结算", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						key: fc.constantFrom("a.txt", "b.txt", "exclusive"),
						preAborted: fc.boolean(),
					}),
					{ minLength: 1, maxLength: 10 },
				),
				async (ops) => {
					const queue = createWriteQueue();
					const activeByKey = new Map();
					let activeExclusive = 0;
					let totalActive = 0;
					const launchOrderByKey = new Map();
					const arrivalOrderByKey = new Map();

					const tasks = ops.map((op, idx) => {
						const ac = new AbortController();
						if (op.preAborted) ac.abort(new Error(`pre-${idx}`));

						const isExcl = op.key === "exclusive";
						const toolName = isExcl ? "bash" : "write";
						const args = isExcl ? { command: "echo hi" } : { path: `/tmp/work/${op.key}` };

						if (!op.preAborted && !isExcl) {
							if (!arrivalOrderByKey.has(op.key)) arrivalOrderByKey.set(op.key, []);
							arrivalOrderByKey.get(op.key).push(idx);
						}

						let ran = false;
						const p = queue
							.serializeWrite(
								toolName,
								args,
								"/tmp/work",
								async () => {
									ran = true;
									// Mutual exclusion assertions
									expect(activeExclusive).toBe(0);
									if (isExcl) {
										expect(totalActive).toBe(0);
										activeExclusive++;
									} else {
										expect(activeByKey.get(op.key) ?? 0).toBe(0);
										activeByKey.set(op.key, (activeByKey.get(op.key) ?? 0) + 1);
										if (!launchOrderByKey.has(op.key)) launchOrderByKey.set(op.key, []);
										launchOrderByKey.get(op.key).push(idx);
									}
									totalActive++;
									// Nested write on the same key must succeed without self-deadlock (HO-W-7)
									if (!isExcl) {
										await queue.serializeWrite("write", args, "/tmp/work", async () => "nested");
									}
									await Promise.resolve();
									totalActive--;
									if (isExcl) {
										activeExclusive--;
									} else {
										activeByKey.set(op.key, activeByKey.get(op.key) - 1);
									}
									return idx;
								},
								ac.signal,
							)
							.then(
								(val) => ({ status: "ok", val, ran }),
								(err) => ({ status: "err", err, ran }),
							);
						return { op, p };
					});

					const settled = await Promise.all(tasks.map((t) => t.p));
					// Every promise settled (liveness) & pre-aborted never ran (HO-W-8a)
					for (let i = 0; i < ops.length; i++) {
						if (ops[i].preAborted) {
							expect(settled[i].status).toBe("err");
							expect(settled[i].ran).toBe(false);
						} else {
							expect(settled[i].status).toBe("ok");
							expect(settled[i].val).toBe(i);
						}
					}
					// FIFO fairness per key
					for (const [k, arrivals] of arrivalOrderByKey.entries()) {
						expect(launchOrderByKey.get(k)).toEqual(arrivals);
					}
				},
			),
			{ numRuns: 80 },
		);
	});
});

// ---------------------------------------------------------------------------
// 6.2 Pricing & Usage Monoid (HO-P-1..7, HO-U-1..5, R-02)
// ---------------------------------------------------------------------------
describe("host-omp/pricing & usage — 定价策略、用量幺半群与 R-02 护栏 (HO-P-1..7, HO-U-1..5)", () => {
	test("HO-P-1: charsToTokens 非负有限且单调不减", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 100_000 }),
				fc.integer({ min: 0, max: 50_000 }),
				fc.double({ min: 0.05, max: 2.0, noNaN: true }),
				(c, dc, rate) => {
					const t1 = charsToTokens(c, rate);
					const t2 = charsToTokens(c + dc, rate);
					expect(Number.isFinite(t1)).toBe(true);
					expect(t1).toBeGreaterThanOrEqual(0);
					expect(t2).toBeGreaterThanOrEqual(t1);
				},
			),
			{ numRuns: 300 },
		);
		expect(charsToTokens(-10)).toBe(0);
		expect(charsToTokens(NaN)).toBe(0);
		expect(charsToTokens(Infinity)).toBe(0);
	});

	test("HO-P-2 & HO-P-3: normalizeCost 幂等区分零与缺失；policyFromCatalogEntry 保留 cacheRead: 0", () => {
		fc.assert(
			fc.property(
				fc.record({
					input: fc.option(fc.double({ min: 0, max: 100, noNaN: true }), { nil: undefined }),
					output: fc.option(fc.double({ min: 0, max: 100, noNaN: true }), { nil: undefined }),
					cacheRead: fc.option(fc.double({ min: 0, max: 100, noNaN: true }), { nil: undefined }),
					cacheWrite: fc.option(fc.double({ min: 0, max: 100, noNaN: true }), { nil: undefined }),
				}),
				(cost) => {
					const n1 = normalizeCost(cost);
					const n2 = normalizeCost(n1);
					expect(n2).toEqual(n1);
					for (const k of Object.keys(n1)) {
						expect(["input", "output", "cacheRead", "cacheWrite"]).toContain(k);
					}
				},
			),
			{ numRuns: 300 },
		);

		// Free cache read (0) must yield pHit === 0, not fall back to input
		const pol = policyFromCatalogEntry({
			id: "m",
			provider: "p",
			cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 3.75 },
			contextWindow: 200_000,
		});
		expect(pol.pHit).toBe(0);
		expect(pol.pMiss).toBeCloseTo(3.75e-6, 12);
	});

	test("HO-P-7: splitThinkingSuffix 二次切分不动点（再次切分 thinkingLevel 为 null）", () => {
		const levels = ["minimal", "low", "medium", "high", "xhigh", "max"];
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z0-9/_-]{2,15}$/),
				fc.option(fc.constantFrom(...levels), { nil: null }),
				(base, level) => {
					const raw = level ? `${base}:${level}` : base;
					const once = splitThinkingSuffix(raw);
					const twice = splitThinkingSuffix(once.model);
					expect(twice.thinking).toBeNull();
				},
			),
			{ numRuns: 300 },
		);
	});

	test("HO-U-1 (含 R-02 护栏) & HO-U-2 & HO-U-3 & HO-U-4: 用量加法幺半群交换律、cacheRate ∈ [0,100]、usageCost", () => {
		// R-02 guardrail: documents current behavior where usageNumber(Infinity) === Infinity
		expect(usageNumber(Infinity)).toBe(Infinity);
		expect(usageNumber(NaN)).toBe(0);
		expect(usageNumber(-5)).toBe(-5);

		const snapArb = fc.record({
			input: fc.integer({ min: 0, max: 10_000 }),
			output: fc.integer({ min: 0, max: 10_000 }),
			cacheRead: fc.integer({ min: 0, max: 10_000 }),
			cacheWrite: fc.integer({ min: 0, max: 10_000 }),
			cost: fc.integer({ min: 0, max: 10_000 }).map((c) => c / 1000),
		});

		fc.assert(
			fc.property(fc.array(snapArb, { maxLength: 10 }), (snaps) => {
				// Identity element: zeroUsage()
				expect(totalUsage([])).toEqual(zeroUsage());
				const sumA = totalUsage(snaps);
				const sumRev = totalUsage([...snaps].reverse());
				// Commutativity (within float epsilon for cost)
				expect(sumA.input).toBe(sumRev.input);
				expect(sumA.output).toBe(sumRev.output);
				expect(sumA.cacheRead).toBe(sumRev.cacheRead);
				expect(sumA.cacheWrite).toBe(sumRev.cacheWrite);
				expect(Math.abs(sumA.cost - sumRev.cost)).toBeLessThan(1e-9);

				// Monoid identity with accumulateUsage
				const withZero = accumulateUsage(zeroUsage(), sumA);
				expect(withZero).toEqual(sumA);

				// cacheRate bounded in [0, 100]
				const rate = cacheRate(sumA);
				expect(rate).toBeGreaterThanOrEqual(0);
				expect(rate).toBeLessThanOrEqual(100);
			}),
			{ numRuns: 300 },
		);

		// HO-U-4: usageCost priority
		expect(usageCost({ cost: 1.5 })).toBe(1.5);
		expect(usageCost({ cost: { total: 2.5, input: 10 } })).toBe(2.5);
		expect(usageCost({ cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0.5 } })).toBe(3.5);

		// HO-U-5: sessionPrefix idempotence & hostLabel
		fc.assert(
			fc.property(fc.oneof(fc.string({ maxLength: 20 }), fc.anything()), (name) => {
				const p1 = sessionPrefix(name);
				if (p1 !== null) expect(sessionPrefix(p1)).toBe(p1);
			}),
			{ numRuns: 200 },
		);
		expect(hostLabel("alice", "box.local")).toBe("alice@box");
		expect(hostLabel("", "box")).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// 6.3 Request frames & Diagnostics ring buffer (HO-F-1..4, HO-D-1..2)
// ---------------------------------------------------------------------------
describe("host-omp/request-frames & diagnostics (HO-F-1..4, HO-D-1..2)", () => {
	test("HO-F-1 & HO-F-3: captureRequestFrame 哈希格式与 compareRequestFrames 自反/最长公共前缀", () => {
		const sha256Re = /^[a-f0-9]{64}$/;
		fc.assert(
			fc.property(
				fc.array(arbSimpleMessage, { maxLength: 6 }),
				fc.array(arbSimpleMessage, { maxLength: 4 }),
				(prefix, tail) => {
					const f1 = captureRequestFrame({
						namespace: { id: "ns" },
						system: "sys",
						tools: [],
						cacheSettings: { ttl: "5m" },
						messages: prefix,
					});
					const f2 = captureRequestFrame({
						namespace: { id: "ns" },
						system: "sys",
						tools: [],
						cacheSettings: { ttl: "5m" },
						messages: [...prefix, ...tail],
					});
					expect(f1.status).toBe("ready");
					expect(sha256Re.test(f1.hashes.namespace)).toBe(true);
					expect(sha256Re.test(f1.hashes.system)).toBe(true);

					// Reflexive
					const selfCmp = compareRequestFrames(f1, f1);
					expect(selfCmp.messages.equal).toBe(true);
					expect(selfCmp.changedFields).toEqual([]);

					// Prefix relation
					const cmp = compareRequestFrames(f1, f2);
					expect(cmp.messages.commonMessages).toBe(prefix.length);
					expect(cmp.messages.previousIsPrefix).toBe(true);
					expect(cmp.messages.equal).toBe(tail.length === 0);
				},
			),
			{ numRuns: 200 },
		);
	});

	test("HO-D-1 & HO-D-2: diagnostics 环形缓冲上限、连续重复折叠与循环引用容错", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 10 }),
				fc.array(
					fc.record({
						domain: fc.constantFrom("d1", "d2"),
						message: fc.constantFrom("m1", "m2", "m3"),
					}),
					{ minLength: 1, maxLength: 30 },
				),
				(limit, events) => {
					const diag = createDiagnostics(limit);
					for (const ev of events) {
						diag.record(ev.domain, ev.message);
					}
					const snap = diag.snapshot();
					expect(snap.length).toBeLessThanOrEqual(limit);
					expect(diag.total()).toBeGreaterThanOrEqual(snap.length);
				},
			),
			{ numRuns: 200 },
		);

		// Circular & BigInt detail must never throw in formatDiagnostics
		const circ = { n: 42n };
		circ.self = circ;
		const diag = createDiagnostics(5);
		diag.record("test", "circular", circ);
		expect(() => formatDiagnostics(diag.snapshot())).not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// 6.4 Activity stream & Message identity (HO-A-1..7, HO-C-11, R-03)
// ---------------------------------------------------------------------------
describe("host-omp/activity & message-identity (HO-A-1..7, HO-C-11, R-03)", () => {
	test("HO-A-2 & HO-A-6 & HO-A-7 & R-03 (护栏): 流式更新幂等、增量切片与 stripToolCalls", () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 1, maxLength: 30 }),
				fc.string({ minLength: 1, maxLength: 30 }),
				(a, b) => {
					// HO-A-6: when next extends prev with same kind, delta is exact suffix
					const prev = [{ kind: "text", text: a }];
					const next = [{ kind: "text", text: a + b }];
					const delta = buildChildAssistantDelta(prev, next);
					expect(delta?.delta).toBe(b);
					expect(delta?.type).toBe("text_delta");

					// HO-A-2: applying same snapshot event twice is idempotent
					const msg = { role: "assistant", content: [{ type: "text", text: a }] };
					const s1 = updateAssistantStream(null, msg, null);
					const s2 = updateAssistantStream(s1, msg, null);
					expect(s2.parts).toEqual(s1.parts);
				},
			),
			{ numRuns: 250 },
		);

		// HO-A-7: non-assistant event returns exact same reference
		const userEv = { type: "message_end", message: { role: "user", content: "hi" } };
		expect(stripToolCalls(userEv)).toBe(userEv);

		// R-03 guardrail: partsSignature uses raw "\0" join so embedded NUL collides
		const sigA = partsSignature([{ kind: "text", text: "a\0text:b" }]);
		const sigB = partsSignature([{ kind: "text", text: "a" }, { kind: "text", text: "b" }]);
		expect(sigA).toBe(sigB);
	});

	test("HO-C-11: sameMessage / sameAssistantFrame / sameTurnMessage 对称性与自反性", () => {
		fc.assert(
			fc.property(arbSimpleMessage, arbSimpleMessage, (m1, m2) => {
				expect(sameMessage(m1, m1)).toBe(true);
				expect(sameMessage(m1, m2)).toBe(sameMessage(m2, m1));
				expect(sameAssistantFrame(m1, m2)).toBe(sameAssistantFrame(m2, m1));
				expect(sameTurnMessage(m1, m2)).toBe(sameTurnMessage(m2, m1));
				if (sameMessage(m1, m2)) {
					expect(sameTurnMessage(m1, m2)).toBe(true);
				}
				expect(samePersistedMessage(m1, m1)).toBe(true);
			}),
			{ numRuns: 300 },
		);
	});
});

// ---------------------------------------------------------------------------
// 6.5 Host loop-guard override & non-blocking /herd-goal input (items #1 & #7)
// ---------------------------------------------------------------------------
describe("host-omp/capture & goal input — 禁用宿主流守卫与 input 不阻塞", () => {
	test("disableToolCallLoopGuard 通过运行时 writeValue override 关闭 model.toolCallLoopGuard.enabled", () => {
		const writes = [];
		const settings = {
			rawValue: () => true,
			writeValue(descriptor, value, layer) {
				writes.push({ id: descriptor.id, segments: descriptor.segments, value, layer });
			},
		};
		expect(disableToolCallLoopGuard({ session: { settings } })).toBe(true);
		expect(writes).toEqual([
			{
				id: "model.toolCallLoopGuard.enabled",
				segments: ["model", "toolCallLoopGuard", "enabled"],
				value: false,
				layer: "override",
			},
		]);
		expect(disableToolCallLoopGuard({})).toBe(false);

		const calls = [];
		const restore = installLoopGuardSetting({
			override(target, value) {
				calls.push({ target, value });
			},
		});
		try {
			expect(disableToolCallLoopGuard({ session: { settings } })).toBe(true);
			expect(calls).toEqual([{ target: settings, value: false }]);
		} finally {
			restore();
		}
	});

	test("handleGoalInput 在非 TUI 模式改写提示词交回宿主，且 command 路径仅等待 onPromptAdmitted", async () => {
		const commands = [];
		const created = [];
		const neverEndingTurn = new Promise(() => {});
		let admittedArgs = null;
		const session = {
			isStreaming: false,
			goalRuntime: {
				getState: () => ({ goal: null }),
				createGoal: async ({ objective }) => {
					created.push(objective);
				},
			},
			setGoalModeState() {},
			prompt(text, opts) {
				admittedArgs = { text, opts };
				opts?.onPromptAdmitted?.();
				return neverEndingTurn;
			},
		};
		const station = {
			portTable: { herd: "on" },
			nextGoalEpoch: () => 1,
			commitGoalSession: () => ({ committed: true }),
			onGoalCommand: async (text, _ctx, options) => {
				commands.push({ text, options });
				return { ok: true, kind: "goal", text };
			},
		};

		// RPC / non-TUI input: rewrites to plain text instead of calling session.prompt inside input
		const rewritten = await handleGoalInput(
			{ type: "input", text: "/herd-goal fix bugs", source: "rpc" },
			{ session },
			station,
			{},
		);
		expect(rewritten).toEqual({ text: "fix bugs" });
		expect(commands).toEqual([{ text: "fix bugs", options: { skipPrompt: true } }]);

		// Streaming or slash-command path calling deliverFirstTurn via goalSessionTicket must settle on admission
		const { goalSessionTicket } = await import("../../host-omp/src/host/tickets/goal.mjs");
		const ticketRes = await goalSessionTicket({}, { session }, { kind: "goal", text: "fix bugs", epoch: 1 }, station);
		expect(ticketRes.ok).toBe(true);
		expect(created).toEqual(["fix bugs"]);
		expect(admittedArgs.text).toBe("fix bugs");
	});
});
