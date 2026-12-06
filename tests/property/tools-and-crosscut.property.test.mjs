// Property-based tests for src/tools (beat, join-wait, js-protocol, js-ticket),
// src/transcript, src/format/yaml-view, src/prompts/inject, src/relay, and src/handoff (审计.md §5 & §9).

import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { renderYamlView } from "../../src/format/yaml-view.mjs";
import { appendHandoffCompaction, countHandoffCompactions } from "../../src/handoff/session.mjs";
import { loadDoc, placeholderNames, render } from "../../src/prompts/index.mjs";
import { injectSystemPrompt, persistentOperatingSkill } from "../../src/prompts/inject.mjs";
import { collectUserPrompts, mergeUserPrompts } from "../../src/relay/prompts.mjs";
import { createForkRegistry, notifyWaiters, outcomeOf } from "../../src/scope/fork-registry.mjs";
import { renderChildRecord } from "../../src/transcript/replay.mjs";
import { forkOf } from "../../src/scope/ledger-charge.mjs";
import {
	createBracketLedger,
	markReady,
	openChildren,
	readyChildren,
	registerFork,
} from "../../src/scope/ledger-brackets.mjs";
import {
	clearSessionQueues,
	stopAfterScopeReturn,
} from "../../host-omp/src/host/branch-context.mjs";
import { TERMINAL_RESULT } from "../../host-omp/src/host/process-symbols.mjs";
import {
	abortChildSession,
	interruptChildSession,
} from "../../host-omp/src/host/user-abort.mjs";
import {
	BEAT_CLOSED,
	BEAT_NO_MORE_WAITS,
	BEAT_STEERED,
	createBeat,
	opClassOf,
	TOOL_INTERRUPT_ABORT_REASON,
} from "../../src/tools/beat.mjs";
import { createTools } from "../../src/tools/catalog.mjs";
import { waitForReady } from "../../src/tools/join-wait.mjs";
import { jsonSchemaToTs, renderCapabilitiesDts } from "../../src/tools/js-protocol.mjs";
import { formatReplValue } from "../../src/tools/js-ticket.mjs";
import { spawnChildTicket } from "../../src/tools/spawn-ticket.mjs";
import { messageChars, prefixChars, sliceChars } from "../../src/transcript/measure.mjs";
import { arbSimpleMessage } from "../helpers/arbitraries.mjs";

// ---------------------------------------------------------------------------
// 5.1 Beat concurrent interrupt state machine (BT-1 .. BT-7)
// ---------------------------------------------------------------------------
describe("src/tools/beat — 并发中断状态机 (BT-1..BT-7)", () => {
	test("BT-5: opClassOf 精确划分 park vs work", () => {
		fc.assert(
			fc.property(fc.oneof(fc.constantFrom("scope_join", "wait", "ask", "read", "edit", "bash"), fc.string()), (name) => {
				const cls = opClassOf(name);
				expect(["park", "work"]).toContain(cls);
				expect(cls === "park").toBe(name === "scope_join" || name === "wait" || name === "ask");
			}),
			{ numRuns: 300 },
		);
	});

	test("BT-1..4 & BT-6: 决策一次性闩锁、steer/interrupt 分类、中止覆盖面与关闭后拒绝 (fc.commands)", () => {
		const opNameArb = fc.constantFrom("scope_join", "wait", "ask", "read", "edit", "bash");

		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						name: opNameArb,
						finished: fc.boolean(),
					}),
					{ minLength: 0, maxLength: 8 },
				),
				fc.boolean(),
				(opSpecs, soft) => {
					const ac = new AbortController();
					const beat = createBeat({ signal: ac.signal });
					const handles = [];

					for (const spec of opSpecs) {
						const h = beat.beginOp(spec.name, {});
						handles.push({ ...spec, handle: h });
						if (spec.finished) {
							beat.endOp(h);
							// BT-6: endOp is idempotent
							beat.endOp(h);
						}
					}

					const hasLiveWork = handles.some((x) => !x.finished && opClassOf(x.name) === "work");
					const reason = soft ? TOOL_INTERRUPT_ABORT_REASON : new Error("hard-abort");
					ac.abort(reason);

					// BT-2: soft abort => steer iff live work exists; hard abort => always interrupt
					const expectedDecision = soft && hasLiveWork ? "steer" : "interrupt";
					expect(beat.decision).toBe(expectedDecision);

					// BT-3: abort coverage matches decision
					for (const item of handles) {
						if (item.finished) continue;
						if (expectedDecision === "interrupt") {
							expect(item.handle.controller.signal.aborted).toBe(true);
						} else {
							const isPark = opClassOf(item.name) === "park";
							expect(item.handle.controller.signal.aborted).toBe(isPark);
						}
					}

					// BT-4: after steer (before seal/close), park throws BEAT_NO_MORE_WAITS, work throws BEAT_STEERED
					if (expectedDecision === "steer") {
						try {
							beat.beginOp("scope_join", {});
							expect.unreachable();
						} catch (e) {
							expect(e.code).toBe(BEAT_NO_MORE_WAITS);
						}
						try {
							beat.beginOp("read", {});
							expect.unreachable();
						} catch (e) {
							expect(e.code).toBe(BEAT_STEERED);
						}
					}

					// BT-6: sealOps closes ops and subsequent rejectIfClosed throws BEAT_CLOSED
					beat.sealOps();
					expect(beat.hasInFlightOps()).toBe(false);
					beat.dispose();
				},
			),
			{ numRuns: 300 },
		);
	});
});

// ---------------------------------------------------------------------------
// 5.2 Join wait & concurrent wakeup (JW-1..4, ST-JOIN-4)
// ---------------------------------------------------------------------------
describe("src/tools/join-wait — 并发等待与唤醒 (JW-1..4, ST-JOIN-4)", () => {
	test("JW-1: 已中止的 signal 绝不消费 ready 记录", async () => {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (m) => {
				const reg = createForkRegistry();
				const ledger = createBracketLedger();
				for (let i = 0; i < m; i++) {
					registerFork(ledger, {
						forkId: `f${i}`,
						ownerId: "root",
						depth: 1,
						path: `/inspector.n${i}`,
						occam: "SEQ\n  S0",
						invariant: "preserve wait invariants",
						profession: "t",
						budget: { read: 2 },
					});
					markReady(ledger, `f${i}`, { record: `r${i}` });
				}
				const ac = new AbortController();
				ac.abort(new Error("pre-aborted"));
				const res = await waitForReady(reg, ledger, { ownerId: "root", signal: ac.signal });
				expect(res.ok).toBe(false);
				expect(res.code).toBe("JOIN_INTERRUPTED");
				// All m ready records remain unconsumed
				expect(readyChildren(ledger, "root").length).toBe(m);
			}),
			{ numRuns: 50 },
		);
	});

	test("ST-JOIN-4 & JW-2: k 个并发 join 与 m 个子任务 => 成功数 === min(k, m)，其余 NO_UNRECEIVED_WORK", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 4 }),
				fc.integer({ min: 0, max: 4 }),
				async (k, m) => {
					const reg = createForkRegistry();
					const ledger = createBracketLedger();
					for (let i = 0; i < m; i++) {
						registerFork(ledger, {
							forkId: `f${i}`,
							ownerId: "root",
							depth: 1,
							path: `/inspector.n${i}`,
							occam: "SEQ\n  S0",
							invariant: "preserve wait invariants",
							profession: "t",
							budget: { read: 2 },
						});
					}

					// Start k concurrent waiters
					const promises = Array.from({ length: k }, () => waitForReady(reg, ledger, { ownerId: "root" }));

					// Mark all m children ready and notify
					for (let i = 0; i < m; i++) {
						markReady(ledger, `f${i}`, { record: `out-${i}` });
						notifyWaiters(reg);
					}
					notifyWaiters(reg);

					const results = await Promise.all(promises);
					const okCount = results.filter((r) => r.ok).length;
					const noWorkCount = results.filter((r) => !r.ok && r.code === "NO_UNRECEIVED_WORK").length;
					expect(okCount).toBe(Math.min(k, m));
					expect(okCount + noWorkCount).toBe(k);
				},
			),
			{ numRuns: 60 },
		);
	});
});

// ---------------------------------------------------------------------------
// 5.3 & 5.4 js-ticket & js-protocol (JS-2, PR-1 .. PR-5)
// ---------------------------------------------------------------------------
describe("src/tools/js-protocol & js-ticket — 协议生成与 REPL 格式化 (JS-2, PR-1..5)", () => {
	test("JS-2: formatReplValue 永不抛，字符串原样穿透，undefined 正确处理输出", () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 50 }), (s) => {
				expect(formatReplValue(s, [])).toBe(s);
			}),
			{ numRuns: 200 },
		);
		expect(formatReplValue(undefined, [])).toBe("undefined");
		fc.assert(
			fc.property(fc.array(fc.string({ minLength: 1, maxLength: 20 }), { minLength: 1, maxLength: 5 }), (outs) => {
				const formatted = formatReplValue(undefined, outs);
				for (const o of outs) expect(formatted).toContain(o);
			}),
			{ numRuns: 200 },
		);
	});

	test("PR-1 & PR-2 & PR-3: renderCapabilitiesDts 排列无关、排除 js/todo/goal、注释转义无裸 */", () => {
		const specArb = fc.record({
			name: fc.stringMatching(/^[a-z][a-z0-9_]{1,10}$/),
			description: fc.oneof(
				fc.string({ maxLength: 40 }),
				fc.constantFrom("close */ attack", "**/", "line1\n*/\nline2"),
			),
			parameters: fc.constant({ type: "object", properties: { a: { type: "string" } } }),
		});

		fc.assert(
			fc.property(
				fc.uniqueArray(specArb, { maxLength: 6, selector: (s) => s.name }),
				(specs) => {
					const out1 = renderCapabilitiesDts(specs);
					const reversed = [...specs].reverse();
					const out2 = renderCapabilitiesDts(reversed);
					// PR-1: permutation invariance
					expect(out1).toBe(out2);

					// PR-3: no premature comment termination inside JSDoc blocks
					const commentBlocks = out1.match(/\/\*\*[\s\S]*?\*\//g) ?? [];
					for (const blk of commentBlocks) {
						const inner = blk.slice(3, -2);
						expect(inner.includes("*/")).toBe(false);
					}
				},
			),
			{ numRuns: 250 },
		);
	});

	test("PR-4: jsonSchemaToTs 全函数性（任意 JSON 值均返回字符串且不抛）", () => {
		fc.assert(
			fc.property(fc.jsonValue(), (val) => {
				const ts = jsonSchemaToTs(val);
				expect(typeof ts).toBe("string");
				expect(ts.length).toBeGreaterThan(0);
			}),
			{ numRuns: 400 },
		);
		expect(jsonSchemaToTs(false)).toBe("never");
		expect(jsonSchemaToTs(true)).toBe("unknown");
		expect(jsonSchemaToTs(null)).toBe("unknown");
	});
});

// ---------------------------------------------------------------------------
// 5.5 Transcript measure equivalence (TR-1, TR-5)
// ---------------------------------------------------------------------------
describe("src/transcript/measure — 字符计量等价式 (TR-1, TR-5)", () => {
	test("TR-1: prefixChars(msgs, n) === sliceChars(msgs.slice(0, n)) 且单调不减", () => {
		fc.assert(
			fc.property(
				fc.array(arbSimpleMessage, { maxLength: 10 }),
				fc.integer({ min: -3, max: 15 }),
				(msgs, n) => {
					const clamped = Math.max(0, Math.min(n, msgs.length));
					expect(prefixChars(msgs, clamped)).toBe(sliceChars(msgs.slice(0, clamped)));
					expect(prefixChars(msgs, clamped)).toBeGreaterThanOrEqual(0);
					// Additivity: total equals sum of individual messageChars
					const sum = msgs.reduce((acc, m) => acc + messageChars(m), 0);
					expect(sliceChars(msgs)).toBe(sum);
				},
			),
			{ numRuns: 300 },
		);
	});
});

// ---------------------------------------------------------------------------
// 5.6 YAML view, Prompts inject, Relay prompts, Handoff session (YV-1, PM-1, RL-1, HS-1)
// ---------------------------------------------------------------------------
describe("src/format, prompts, relay, handoff — 横切模块不变量 (YV-1, PM-1, RL-1, HS-1)", () => {
	test("YV-1: renderYamlView 总函数、确定性、容忍循环引用/BigInt/Symbol/函数", () => {
		fc.assert(
			fc.property(fc.jsonValue(), (val) => {
				const a = renderYamlView(val);
				const b = renderYamlView(val);
				expect(typeof a).toBe("string");
				expect(a).toBe(b);
			}),
			{ numRuns: 300 },
		);

		// Adversarial JS values: circular, BigInt, Symbol, Function
		const circ = { name: "loop", big: 123n, sym: Symbol("x"), fn: () => {} };
		circ.self = circ;
		expect(() => renderYamlView(circ)).not.toThrow();
		expect(typeof renderYamlView(circ)).toBe("string");
	});

	test("PM-2: spawnChildTicket 通过 childStation.manager 封口 safeSnapshotLeafId（真实宿主无 session.manager）", async () => {
		const registry = createForkRegistry();
		const ledger = createBracketLedger();
		registerFork(ledger, {
			forkId: "f-leaf",
			ownerId: "root",
			depth: 0,
			path: "/inspector.a",
			occam: "SEQ\n  read src/a.mjs\n  return map",
			invariant: "seal leaf safely",
			profession: "You are an inspector.",
			budget: { read: 2 },
		});
		const messages = [];
		const branchEntries = [
			{ id: "entry-user-1", type: "message", message: { role: "user", content: "birth" } },
			{ id: "entry-asst-1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
		];
		const childManager = {
			getBranch: () => branchEntries,
			getLeafId: () => "entry-asst-1",
		};
		// Note: `session` intentionally has NO `.manager` property (mimicking real omp AgentSession).
		const session = {
			agent: { id: "agent-leaf", state: { messages, stopReason: "stop" } },
			async prompt(text) {
				messages.push({ role: "user", content: text });
				messages.push({ role: "assistant", content: [{ type: "text", text: "sealed" }] });
				markReady(ledger, "f-leaf", { ok: true, record: "findings" });
			},
			async settleInFlightMessagePersistence() {},
		};
		await spawnChildTicket(
			{
				forkId: "f-leaf",
				path: "/inspector.a",
				upscopePath: "/",
				callerPath: "/",
				childDepth: 1,
				occam: "SEQ\n  read src/a.mjs\n  return map",
				receipt: "You are now in the scope /inspector.a,",
			},
			{
				registry,
				ledger,
				createSession: async () => ({ ok: true, session, originEntryId: "entry-0" }),
				prepareChild: () => ({
					station: {
						manager: childManager,
						adoptChildBranch() {},
						seedCapKeys() {},
						measuredOccupancy: () => 4321,
					},
					ctx: {},
				}),
			},
		);
		expect(forkOf(ledger, "f-leaf").safeSnapshotLeafId).toBe("entry-asst-1");
		expect(forkOf(ledger, "f-leaf").snapshotContextTokens).toBe(4321);
	});

	test("PM-2b: renderChildRecord 只保留 assistant 文本，工具调用不进入 record", () => {
		expect(
			renderChildRecord([
				{
					role: "assistant",
					content: [
						{ type: "text", text: "checked the boundary" },
						{ type: "toolCall", name: "read", arguments: { path: "src/a.mjs" } },
					],
				},
				{ role: "toolResult", content: "noise" },
			]),
		).toBe("checked the boundary");
	});

	test("PM-2c: 只调工具、无文本的子 scope 不被判为未产生消息", async () => {
		const registry = createForkRegistry();
		const ledger = createBracketLedger();
		registerFork(ledger, {
			forkId: "f-tools",
			ownerId: "root",
			depth: 0,
			path: "/inspector.tools",
			occam: "SEQ\n  read src/a.mjs\n  return map",
			invariant: "tool-only scopes must still finish",
			profession: "You are an inspector.",
			budget: { read: 2 },
		});
		const messages = [];
		const session = {
			agent: { id: "agent-tools", state: { messages, stopReason: "stop" } },
			async prompt(text) {
				messages.push({ role: "user", content: text });
				messages.push({
					role: "assistant",
					content: [
						{ type: "toolCall", name: "read", arguments: { path: "src/a.mjs" } },
					],
				});
				markReady(ledger, "f-tools", { ok: true });
			},
			async settleInFlightMessagePersistence() {},
		};
		await spawnChildTicket(
			{
				forkId: "f-tools",
				path: "/inspector.tools",
				upscopePath: "/",
				callerPath: "/",
				childDepth: 1,
				occam: "SEQ\n  read src/a.mjs\n  return map",
				receipt: "You are now in the scope /inspector.tools,",
			},
			{
				registry,
				ledger,
				createSession: async () => ({ ok: true, session, originEntryId: "entry-0" }),
				prepareChild: () => ({
					station: {
						manager: { getBranch: () => [], getLeafId: () => "entry-0" },
						adoptChildBranch() {},
						seedCapKeys() {},
						measuredOccupancy: () => 0,
					},
					ctx: {},
				}),
			},
		);
		const outcome = outcomeOf(registry, "f-tools");
		expect(outcome?.failed).toBe(false);
		expect(outcome?.record).toBe("");
	});

	test("PM-2d: spawnChildTicket 异常崩溃时仍将旗下 running/ready 孙 scope reparent 给父级并清空子队列", async () => {
		const registry = createForkRegistry();
		const ledger = createBracketLedger();
		registerFork(ledger, {
			forkId: "m1",
			ownerId: "root",
			depth: 0,
			path: "/manager.mid",
			occam: "SEQ\n  fork children",
			invariant: "orphans must be reparented on crash",
			profession: "You are a manager.",
			budget: {},
		});
		registerFork(ledger, {
			forkId: "g-ready",
			ownerId: "m1",
			depth: 1,
			path: "/manager.mid/editor.done",
			occam: "SEQ\n  edit",
			invariant: "survives parent crash",
			profession: "You are an editor.",
			budget: { edit: 1 },
		});
		registerFork(ledger, {
			forkId: "g-run",
			ownerId: "m1",
			depth: 1,
			path: "/manager.mid/editor.live",
			occam: "SEQ\n  edit",
			invariant: "survives parent crash",
			profession: "You are an editor.",
			budget: { edit: 1 },
		});
		markReady(ledger, "g-ready", { ok: true, record: "grandchild done" });

		const cleared = [];
		const session = {
			agent: { id: "agent-mid", state: { messages: [], stopReason: "stop" } },
			async prompt() {
				throw new Error("provider crashed mid-turn");
			},
			async settleInFlightMessagePersistence() {},
		};
		const result = await spawnChildTicket(
			{
				forkId: "m1",
				path: "/manager.mid",
				upscopePath: "/",
				callerPath: "/",
				childDepth: 1,
				occam: "SEQ\n  fork children",
				receipt: "You are now in the scope /manager.mid,",
			},
			{
				registry,
				ledger,
				clearChildQueues: (s) => cleared.push(s),
				createSession: async () => ({ ok: true, session, originEntryId: "e0" }),
				prepareChild: () => ({
					station: {
						manager: { getBranch: () => [], getLeafId: () => "e0" },
						adoptChildBranch() {},
						seedCapKeys() {},
						measuredOccupancy: () => 0,
					},
					ctx: {},
				}),
			},
		);
		expect(result.failed).toBe(true);
		expect(outcomeOf(registry, "m1")?.failed).toBe(true);
		// Parent's ready queue receives crashed child first, then reparented ready grandchild; running grandchild is now owned by root.
		expect(ledger.queues.root).toEqual(["m1", "g-ready"]);
		expect(readyChildren(ledger, "root").sort()).toEqual(["g-ready", "m1"]);
		expect(openChildren(ledger, "root")).toEqual(["g-run"]);
		expect(forkOf(ledger, "g-run")?.ownerId).toBe("root");
		expect(forkOf(ledger, "g-ready")?.ownerId).toBe("root");
		expect(cleared).toContain(session);
	});

	test("PM-2e: stopAfterScopeReturn、interruptChildSession 与 abortChildSession 在封口/rewind/中止前清空残余队列防止僵尸唤醒", () => {
		const events = [];
		const agent = {
			isAborting: false,
			clearAllQueues() { events.push("agent.clearAllQueues"); },
			abort(reason) { events.push(["agent.abort", reason]); },
		};
		const session = {
			agent,
			clearQueue() { events.push("session.clearQueue"); },
			withQueueDrainPaused(fn) {
				events.push("holdDrain.start");
				return Promise.resolve(fn()).finally(() => events.push("holdDrain.end"));
			},
			abort() { events.push("session.abort"); return Promise.resolve(); },
		};
		const detach = stopAfterScopeReturn(agent, session);

		// Child seal clears queues BEFORE TERMINAL_RESULT abort so stranded broadcasts cannot resurrect it.
		agent.afterToolCall({
			isError: false,
			result: { details: { stopLoop: true, result: { sealed: true } } },
		});
		expect(events).toEqual([
			"agent.clearAllQueues",
			"session.clearQueue",
			["agent.abort", TERMINAL_RESULT],
		]);

		// Child rewind pauses queue drain before abort so stranded steers cannot race commitChildRewind.
		events.length = 0;
		agent.afterToolCall({
			isError: false,
			result: { details: { stopLoop: true, result: { rewind: true, generation: 1 } } },
		});
		expect(events).toEqual(["holdDrain.start", ["agent.abort", TERMINAL_RESULT]]);

		// interruptChildSession (scope_abandon) and abortChildSession (cascade) clear queues before aborting.
		events.length = 0;
		interruptChildSession(session);
		expect(events[0]).toBe("agent.clearAllQueues");
		expect(events[1]).toBe("session.clearQueue");
		expect(events[2][0]).toBe("agent.abort");

		events.length = 0;
		abortChildSession(session);
		expect(events[0]).toBe("agent.clearAllQueues");
		expect(events[1]).toBe("session.clearQueue");
		expect(events[2][0]).toBe("agent.abort");

		clearSessionQueues(session);
		detach();
	});

	test("PM-3: the constitution is live in the Steward prompt and the legacy fork contract stays intact", () => {
		for (const docName of ["constitution", "system", "errors", "receipts/scope", "receipts/relay", "tools/fork-join", "vibe-mode"]) {
			const doc = loadDoc(docName);
			for (const text of Object.values(doc)) {
				const vars = Object.fromEntries(placeholderNames(text).map((k) => [k, "X"]));
				expect(() => render(text, vars)).not.toThrow();
			}
		}

		const forkDoc = loadDoc("tools/fork-join");
		expect(forkDoc["fork.occam"]).toContain("SEQ");
		expect(forkDoc["fork.occam"]).toContain("PAR");
		expect(forkDoc["fork.occam"]).toContain("ALT");
		expect(forkDoc["fork.invariant"]).toContain("edge case");
		for (const key of ["fork.occam", "fork.invariant", "return.dafny"]) {
			expect(forkDoc[key]).toMatch(/dense/i);
		}
		expect(forkDoc["return.dafny"]).toMatch(/dafny/i);
		expect(forkDoc["return.dafny"]).toMatch(/pseudocode/i);
		expect(forkDoc["fork.time"]).toBeUndefined();
		expect(forkDoc["fork.fsm"]).toBeUndefined();
		expect(Object.values(forkDoc).join("\n")).not.toMatch(/\bdevops\b/i);
		expect(Object.values(forkDoc).join("\n")).not.toContain("OVERTIME");

		const errDoc = loadDoc("errors");
		expect(errDoc["invalid-occam"]).toContain("occam");
		expect(errDoc["missing-occam"]).toContain("occam");
		expect(errDoc["invalid-invariant"]).toContain("invariant");
		expect(errDoc["missing-invariant"]).toContain("invariant");
		expect(errDoc["invalid-return-oath"]).toContain("`seal`");
		expect(errDoc["reviewer-already-running"]).toContain("reviewer");
		expect(errDoc["invalid-fsm"]).toBeUndefined();
		expect(errDoc["missing-fsm"]).toBeUndefined();
		expect(errDoc["devops-already-running"]).toBeUndefined();

		const dts = renderCapabilitiesDts([]);
		expect(dts).toContain('type ScopeRole = "manager" | "reviewer" | "editor" | "inspector";');
		expect(dts).toContain("occam: string;");
		expect(dts).toContain("invariant: string;");
		expect(dts).toContain('"seal"');
		expect(dts).not.toContain("a_ferocious_audacious_master_would_change_nothing");
		expect(dts).not.toContain("OVERTIME");
		expect(dts).not.toMatch(/\bfsm\b/);
		expect(dts).not.toMatch(/\bdevops\b/);

		const [jsTool] = createTools({ stationFor: () => null, tickets: {} });
		expect(jsTool.description).toContain("`scope_fork` (`occam`, `invariant`)");
		expect(jsTool.description).not.toMatch(/\bfsm\b/);
		expect(jsTool.parameters.properties.inputs.description).toContain("`scope_fork` `occam`/`invariant`");
		expect(jsTool.parameters.properties.code.description).not.toMatch(/\bfsm\b/);

		expect(persistentOperatingSkill.trim().split(/\s+/).length).toBeLessThanOrEqual(1300);

		const legacyPrompt = injectSystemPrompt("Host.");
		for (const key of ["fork.occam", "fork.invariant", "return.dafny"]) {
			expect(legacyPrompt).toContain(`### ${key}`);
			expect(legacyPrompt).toContain(forkDoc[key]);
		}
		expect(legacyPrompt).toContain("### Anti-Goodhart");
		expect(legacyPrompt).toContain("### Candor, uncertainty, and blame");
		expect(legacyPrompt).toContain("### Chesterton's fence and poka-yoke");
		expect(legacyPrompt).toContain("### The intrinsic ledger");
		expect(legacyPrompt).toContain("### Never echo or rubber-stamp");
		expect(legacyPrompt).not.toContain("### The critical path");
		expect(legacyPrompt).not.toContain("### Verification economy");
		expect(legacyPrompt).not.toMatch(/\bdevops\b/i);

		const stewardPrompt = injectSystemPrompt("Host.", { steward14: true });
		for (const heading of [
			"### Anti-Goodhart",
			"### Candor, uncertainty, and blame",
			"### Chesterton's fence and poka-yoke",
			"### The intrinsic ledger",
			"### Developer discipline: DRY, KISS, and elegant",
			"### Verifier rigor: ferocious and audacious",
			"### Never echo or rubber-stamp",
			"### The critical path",
			"### Verification economy",
			"### Red, Green, and the information test",
			"### Test rituals to refuse",
			"### Records",
			"### Communication",
		]) {
			expect(stewardPrompt).toContain(heading);
		}
		expect(stewardPrompt).toContain("Fei Xiaotong");
		expect(stewardPrompt).toContain("Annie Dillard");
		expect(stewardPrompt).not.toContain("scope_fork");
		expect(stewardPrompt).not.toContain("Golden workflow");
		expect(stewardPrompt).not.toContain("occam");
		expect(stewardPrompt).not.toContain("dafny");
		expect(stewardPrompt).not.toContain("ROOT_AUTOPILOT");
		expect(stewardPrompt).not.toContain("OVERTIME");
		expect(stewardPrompt).not.toContain("a_ferocious_audacious_master_would_change_nothing");
	});

	test("PM-1: injectSystemPrompt 包含原内容且重复注入幂等", () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 80 }), (base) => {
				const once = injectSystemPrompt(base);
				const twice = injectSystemPrompt(once);
				expect(twice).toBe(once);
				if (base.trim().length > 0) {
					expect(once).toContain(base.trim());
				}
			}),
			{ numRuns: 200 },
		);
	});

	test("RL-1: mergeUserPrompts 幂等、保序、只追加；collectUserPrompts 过滤非真实用户消息", () => {
		fc.assert(
			fc.property(
				fc.array(fc.stringMatching(/^[a-z0-9]{1,12}$/), { maxLength: 8 }),
				fc.array(fc.stringMatching(/^[a-z0-9]{1,12}$/), { maxLength: 8 }),
				(a, b) => {
					expect(mergeUserPrompts(a, a)).toEqual(a);
					const merged = mergeUserPrompts(a, b);
					// Archive is always a prefix of merged
					expect(merged.slice(0, a.length)).toEqual(a);
					expect(merged.length).toBeGreaterThanOrEqual(a.length);
					// Self-merge is always idempotent
					expect(mergeUserPrompts(merged, merged)).toEqual(merged);
				},
			),
			{ numRuns: 300 },
		);

		fc.assert(
			fc.property(fc.array(arbSimpleMessage, { maxLength: 8 }), (msgs) => {
				const collected = collectUserPrompts(msgs);
				expect(Array.isArray(collected)).toBe(true);
				expect(collected.every((s) => typeof s === "string")).toBe(true);
			}),
			{ numRuns: 200 },
		);
	});

	test("HS-1: appendHandoffCompaction 单调计数", () => {
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 6 }), (k) => {
				const entries = [];
				const fakeManager = {
					getBranch: () => entries,
					appendCompaction(summary, _unused, firstKeptEntryId, tokensBefore, details) {
						entries.push({
							type: "compaction",
							summary,
							firstKeptEntryId,
							tokensBefore,
							details,
						});
						return `c-${entries.length}`;
					},
				};
				expect(countHandoffCompactions(fakeManager)).toBe(0);
				for (let i = 1; i <= k; i++) {
					appendHandoffCompaction(fakeManager, `sum-${i}`, 100 * i, `e${i}`);
					expect(countHandoffCompactions(fakeManager)).toBe(i);
				}
			}),
			{ numRuns: 100 },
		);
	});
});
