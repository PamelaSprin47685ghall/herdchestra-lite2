// Tests for keeping native/MCP tools visible with `js` wrapper descriptions,
// failing closed on forced direct calls when `api.<name>` is unavailable, and
// allowing direct calls as a fallback when `api.<name>` is bound.

import { describe, expect, test } from "bun:test";

import {
	confiscateContext,
	createToolGateway,
	internalScheme,
	wrapperDescription,
} from "../../host-omp/src/host/tool-confiscation.mjs";
import { internalScheme as coreInternalScheme } from "../../src/scope/turns.mjs";

function makeFixture({
	tools: allowedTools = ["read", "scope_fork", "scope_join", "scope_return"],
	mode = "SUBSCOPE",
	role = null,
	terminated = false,
	stewardMode = null,
	readOnlySubagent = false,
	includeJs = true,
} = {}) {
	let rawReadCalls = 0;
	let rawBashCalls = 0;
	let rawWriteCalls = 0;
	const settledCalls = [];
	const recordedFrames = [];

	const readTool = {
		name: "read",
		description: "Original read description",
		parameters: { type: "object", properties: { path: { type: "string" } } },
		execute: async (_id, args) => {
			rawReadCalls += 1;
			return { content: [{ type: "text", text: `read:${args?.path ?? ""}` }] };
		},
	};
	const bashTool = {
		name: "bash",
		description: "Original bash description",
		parameters: { type: "object", properties: { command: { type: "string" } } },
		execute: async (_id, args) => {
			rawBashCalls += 1;
			return { content: [{ type: "text", text: `bash:${args?.command ?? ""}` }] };
		},
	};
	const writeTool = {
		name: "write",
		description: "Original write description",
		parameters: { type: "object", properties: { path: { type: "string" } } },
		execute: async (_id, args) => {
			rawWriteCalls += 1;
			return { content: [{ type: "text", text: `write:${args?.path ?? ""}` }] };
		},
	};
	const jsTool = {
		name: "js",
		description: "Run JS",
		parameters: { type: "object" },
		execute: async () => ({ content: [{ type: "text", text: "js" }] }),
	};

	const agent = {
		state: {
			tools: includeJs ? [jsTool, readTool, bashTool, writeTool] : [readTool, bashTool, writeTool],
		},
	};
	const ctx = { agent };

	const station = {
		isTurnTerminated: () => terminated,
		stewardMode: () => stewardMode,
		peekProjection: () => ({
			mode,
			tools: [...allowedTools],
			state: role ? { role } : {},
			signature: "sig",
		}),
		projectionFor: () => ({
			mode,
			tools: [...allowedTools],
			state: role ? { role } : {},
			signature: "sig",
		}),
		beginJsCall: (_ctx, callId) => {
			recordedFrames.push(callId);
			return { mode, tools: [...allowedTools], state: {}, signature: "sig" };
		},
		finishJsCall: (callId, calls) => {
			settledCalls.push({ callId, calls });
		},
	};

	const engine = {
		isReadOnlySubagent: () => readOnlySubagent,
		hasStation: () => true,
		peekStation: () => station,
		station: () => station,
	};

	return {
		ctx,
		agent,
		engine,
		readTool,
		bashTool,
		writeTool,
		jsTool,
		get rawReadCalls() {
			return rawReadCalls;
		},
		get rawBashCalls() {
			return rawBashCalls;
		},
		get rawWriteCalls() {
			return rawWriteCalls;
		},
		settledCalls,
		recordedFrames,
		setAllowed: (next) => {
			allowedTools = next;
		},
		setMode: (next) => {
			mode = next;
		},
		setTerminated: (next) => {
			terminated = next;
		},
	};
}

describe("host-omp tool wrapper & fallback surface", () => {
	test("Steward host gate is identical in native and JS dispatch", async () => {
		const f = makeFixture({ tools: ["write"], stewardMode: "dispatch" });
		confiscateContext(() => f.engine, f.ctx);
		const gateway = createToolGateway(() => f.engine);
		const nativeRead = await f.readTool.execute("native-read", { path: "README.md" }, null, undefined, f.ctx);
		const innerBash = await gateway.execute("bash", "inner-bash", { command: "pwd" }, null, undefined, f.ctx);
		expect(nativeRead.content[0].text).toBe("read:README.md");
		expect(innerBash.content[0].text).toBe("bash:pwd");
		expect(nativeRead.content[1].text).toContain("outside a scope");
		expect(innerBash.content[1].text).toContain("outside a scope");
		const nativeDenied = await f.writeTool.execute("native-write", { path: "unused.txt" }, null, undefined, f.ctx);
		expect(nativeDenied.isError).toBe(true);
		await expect(async () =>
			gateway.execute("write", "inner-write", { path: "unused.txt" }, null, undefined, f.ctx),
		).toThrow();
		expect(f.rawWriteCalls).toBe(0);
	});
	test("ordinary mode preserves native tool descriptions and avoids Steward gates", async () => {
		const f = makeFixture({ tools: [], stewardMode: "native" });
		f.engine.steward14 = true;
		confiscateContext(() => f.engine, f.ctx);
		const result = await f.readTool.execute("native-read", { path: "README.md" }, null, undefined, f.ctx);
		expect(f.readTool.description).toBe("Original read description");
		expect(result.content.map(part => part.text)).toEqual(["read:README.md"]);
		expect((await f.writeTool.execute("native-write", { path: "fixture.txt" }, null, undefined, f.ctx)).isError).toBeUndefined();
	});
	test("DevOps native writes and JS writes pass the same gate", async () => {
		const f = makeFixture({ tools: ["write"], stewardMode: "develop", mode: "DEVOPS", role: "devops" });
		confiscateContext(() => f.engine, f.ctx);
		const gateway = createToolGateway(() => f.engine);
		const args = { path: "fixture.txt", content: "fixture" };
		expect((await f.writeTool.execute("native", args, null, undefined, f.ctx)).isError).toBeUndefined();
		expect((await gateway.execute("write", "inner", args, null, undefined, f.ctx)).isError).toBeUndefined();
		expect(f.rawWriteCalls).toBe(2);
	});
	test("keeps tools visible, rewrites visible description to js wrapper, and preserves original docs in listSpecs", () => {
		const f = makeFixture();
		const gateway = createToolGateway(() => f.engine);

		confiscateContext(() => f.engine, f.ctx);
		// Second call must stay idempotent and never overwrite saved original descriptions.
		confiscateContext(() => f.engine, f.ctx);

		expect(f.agent.state.tools.map((t) => t.name)).toEqual(["js", "read", "bash", "write"]);
		expect(f.readTool.description).toBe(wrapperDescription("read"));
		expect(f.bashTool.description).toBe(wrapperDescription("bash"));
		expect(f.jsTool.description).toBe("Run JS");

		const specs = gateway.listSpecs(f.ctx);
		expect(specs.map((s) => [s.name, s.description])).toEqual([
			["bash", "Original bash description"],
			["read", "Original read description"],
			["write", "Original write description"],
		]);
	});

	test("fails closed on forced direct call when api.<name> is unavailable this turn", async () => {
		const f = makeFixture({
			tools: ["read", "scope_return"],
			mode: "SUBSCOPE",
		});
		confiscateContext(() => f.engine, f.ctx);

		const res = await f.bashTool.execute("tc-1", { command: "rm -rf /" }, null, undefined, f.ctx);
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("TOOL_UNAVAILABLE");
		expect(res.content[0].text).toContain("api.bash");
		expect(f.rawBashCalls).toBe(0);
		expect(f.settledCalls).toEqual([]);
	});

	test("fails closed on direct call after turn termination (scope_return)", async () => {
		const f = makeFixture({
			tools: ["read"],
			terminated: true,
		});
		confiscateContext(() => f.engine, f.ctx);

		const res = await f.readTool.execute("tc-2", { path: "a.mjs" }, null, undefined, f.ctx);
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("TURN_TERMINATED");
		expect(f.rawReadCalls).toBe(0);
		expect(f.settledCalls).toEqual([]);
	});

	test("allows direct call as fallback when api.<name> is bound without recording a beat", async () => {
		const f = makeFixture({
			tools: ["read", "write", "scope_return"],
			mode: "SUBSCOPE",
		});
		confiscateContext(() => f.engine, f.ctx);

		const readRes = await f.readTool.execute("tc-3", { path: "src/index.mjs" }, null, undefined, f.ctx);
		expect(readRes.isError).not.toBe(true);
		expect(readRes.content[0].text).toBe("read:src/index.mjs");
		expect(f.rawReadCalls).toBe(1);
		// Beat accounting belongs to jsTicket; a direct call must never begin or settle one.
		expect(f.recordedFrames).toEqual([]);
		expect(f.settledCalls).toEqual([]);

		const writeRes = await f.writeTool.execute("tc-4", { path: "a.txt" }, null, undefined, f.ctx);
		expect(writeRes.isError).not.toBe(true);
		expect(writeRes.content[0].text).toBe("write:a.txt");
		expect(f.rawWriteCalls).toBe(1);
	});

	test("js gateway executes the underlying tool directly without double-gating or double-charging", async () => {
		const f = makeFixture({
			tools: ["read"],
			mode: "SUBSCOPE",
		});
		const gateway = createToolGateway(() => f.engine);
		confiscateContext(() => f.engine, f.ctx);

		const res = await gateway.execute("read", "tc-js#0", { path: "x.mjs" }, null, undefined, f.ctx);
		expect(res.content[0].text).toBe("read:x.mjs");
		expect(f.rawReadCalls).toBe(1);
		// Accounting for js calls belongs to jsTicket, never double-settled by the gateway.
		expect(f.settledCalls).toEqual([]);
	});

	test("denies bash and write directly on read-only subagents while keeping read available", async () => {
		const f = makeFixture({ readOnlySubagent: true });
		confiscateContext(() => f.engine, f.ctx);

		expect(f.readTool.description).toBe(wrapperDescription("read"));
		expect(f.bashTool.description).toBe(wrapperDescription("bash"));

		const bash = await f.bashTool.execute("tc-ro", { command: "echo hi" }, null, undefined, f.ctx);
		expect(bash.isError).toBe(true);
		expect(bash.details.code).toBe("TOOL_UNAVAILABLE");
		expect(f.rawBashCalls).toBe(0);

		const write = await f.writeTool.execute("tc-ro-w", { path: "a.txt" }, null, undefined, f.ctx);
		expect(write.isError).toBe(true);
		expect(write.details.code).toBe("TOOL_UNAVAILABLE");
		expect(f.rawWriteCalls).toBe(0);

		const read = await f.readTool.execute("tc-ro-r", { path: "a.mjs" }, null, undefined, f.ctx);
		expect(read.content[0].text).toBe("read:a.mjs");
		expect(f.rawReadCalls).toBe(1);
	});

	test("denies eval and task directly on read-only subagents", async () => {
		const f = makeFixture({ readOnlySubagent: true });
		let evalCalls = 0;
		let taskCalls = 0;
		const evalTool = {
			name: "eval",
			description: "Original eval description",
			execute: async () => {
				evalCalls += 1;
				return { content: [{ type: "text", text: "eval" }] };
			},
		};
		const taskTool = {
			name: "task",
			description: "Original task description",
			execute: async () => {
				taskCalls += 1;
				return { content: [{ type: "text", text: "task" }] };
			},
		};
		f.agent.state.tools.push(evalTool, taskTool);
		confiscateContext(() => f.engine, f.ctx);

		const evalRes = await evalTool.execute("tc-ro-e", {}, null, undefined, f.ctx);
		expect(evalRes.isError).toBe(true);
		expect(evalRes.details.code).toBe("TOOL_UNAVAILABLE");
		expect(evalCalls).toBe(0);

		const taskRes = await taskTool.execute("tc-ro-t", {}, null, undefined, f.ctx);
		expect(taskRes.isError).toBe(true);
		expect(taskRes.details.code).toBe("TOOL_UNAVAILABLE");
		expect(taskCalls).toBe(0);
	});

	test("fails closed when no station is bound to the context", async () => {
		const f = makeFixture();
		f.engine.hasStation = () => false;
		f.engine.peekStation = () => null;
		f.engine.station = () => null;
		confiscateContext(() => f.engine, f.ctx);

		const res = await f.readTool.execute("tc-ns", { path: "a.mjs" }, null, undefined, f.ctx);
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("TOOL_UNAVAILABLE");
		expect(f.rawReadCalls).toBe(0);
	});

	test("admits a manager read or write only on built-in protocol URIs", async () => {
		const f = makeFixture({ tools: ["read", "write"], role: "manager", mode: "ROOT_MANUAL" });
		confiscateContext(() => f.engine, f.ctx);

		const history = await f.readTool.execute(
			"tc-m1",
			{ path: "history://inspector.x" },
			null,
			undefined,
			f.ctx,
		);
		expect(history.isError).not.toBe(true);
		expect(history.content[0].text).toBe("read:history://inspector.x");
		expect(f.rawReadCalls).toBe(1);

		const real = await f.readTool.execute("tc-m2", { path: "/etc/passwd" }, null, undefined, f.ctx);
		expect(real.isError).toBe(true);
		expect(real.details.code).toBe("TOOL_UNAVAILABLE");
		expect(real.content[0].text).toContain("built-in protocol URIs");
		expect(f.rawReadCalls).toBe(1);

		const local = await f.writeTool.execute(
			"tc-m3",
			{ path: "local://notes.md" },
			null,
			undefined,
			f.ctx,
		);
		expect(local.isError).not.toBe(true);
		expect(f.rawWriteCalls).toBe(1);

		const realWrite = await f.writeTool.execute(
			"tc-m4",
			{ path: "notes.md" },
			null,
			undefined,
			f.ctx,
		);
		expect(realWrite.isError).toBe(true);
		expect(realWrite.details.code).toBe("TOOL_UNAVAILABLE");
		expect(f.rawWriteCalls).toBe(1);
	});

	test("denies a manager protocol read when the projection omits read", async () => {
		const f = makeFixture({ tools: [], role: "manager", mode: "ROOT_MANUAL" });
		confiscateContext(() => f.engine, f.ctx);

		const res = await f.readTool.execute(
			"tc-m5",
			{ path: "history://inspector.x" },
			null,
			undefined,
			f.ctx,
		);
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe("TOOL_UNAVAILABLE");
		expect(res.content[0].text).toContain("not bound");
		expect(f.rawReadCalls).toBe(0);
	});

	test("keeps real-file reads for other roles and applies the same rule on the js gateway", async () => {
		const editorFixture = makeFixture({ tools: ["read"], role: "editor" });
		confiscateContext(() => editorFixture.engine, editorFixture.ctx);
		const editorRead = await editorFixture.readTool.execute(
			"tc-e1",
			{ path: "/etc/passwd" },
			null,
			undefined,
			editorFixture.ctx,
		);
		expect(editorRead.content[0].text).toBe("read:/etc/passwd");
		expect(editorFixture.rawReadCalls).toBe(1);

		const managerFixture = makeFixture({
			tools: ["read", "write"],
			role: "manager",
			mode: "ROOT_MANUAL",
		});
		const gateway = createToolGateway(() => managerFixture.engine);
		confiscateContext(() => managerFixture.engine, managerFixture.ctx);

		const history = await gateway.execute(
			"read",
			"tc-g1",
			{ path: "history://x" },
			null,
			undefined,
			managerFixture.ctx,
		);
		expect(history.content[0].text).toBe("read:history://x");
		expect(managerFixture.rawReadCalls).toBe(1);

		expect(() =>
			gateway.execute("read", "tc-g2", { path: "/etc/passwd" }, null, undefined, managerFixture.ctx),
		).toThrow(/built-in protocol URI/);
		expect(managerFixture.rawReadCalls).toBe(1);
	});

	test("keeps the protocol scheme set identical to the core accounting layer", () => {
		const schemes = [
			"agent",
			"cfg",
			"help",
			"history",
			"issue",
			"local",
			"mcp",
			"omp",
			"pr",
			"proc",
			"skill",
			"ssh",
			"xd",
			"file",
			"http",
			"https",
		];
		for (const scheme of schemes) {
			const uri = `${scheme}://x`;
			expect(internalScheme(uri)).toBe(coreInternalScheme(uri));
		}
		expect(internalScheme("plain/path")).toBe(coreInternalScheme("plain/path"));
	});
});
