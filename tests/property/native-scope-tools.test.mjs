import { describe, expect, test } from "bun:test";
import { createTools } from "../../src/tools/catalog.mjs";
import { renderCapabilitiesDts } from "../../src/tools/js-protocol.mjs";
import { textResult } from "../../src/tools/results.mjs";

const tools = createTools({ stationFor: () => null, tickets: {} });
const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

describe("native scope tools", () => {
	test("registers the js entry plus the four control primitives", () => {
		expect(tools.map((tool) => tool.name)).toEqual([
			"js",
			"scope_fork",
			"scope_join",
			"scope_return",
			"scope_abandon",
			"scope_broadcast",
		]);
	});

	test("scope_join is interruptible exactly like the js entry", () => {
		expect(byName.scope_join.interruptible).toBe(true);
		expect(byName.scope_join.handlesToolInterrupt).toBe(true);
	});

	test("each native control tool carries a JSON schema", () => {
		expect(byName.scope_fork.parameters.required).toEqual(["forks"]);
		expect(byName.scope_join.parameters.required ?? []).toEqual([]);
		expect(byName.scope_return.parameters.required).toEqual(["dafny"]);
		expect(byName.scope_abandon.parameters.required).toEqual(["target"]);
		expect(byName.scope_broadcast.parameters.required).toEqual(["assumption"]);
		for (const name of ["scope_fork", "scope_join", "scope_return", "scope_abandon", "scope_broadcast"]) {
			expect(byName[name].parameters.type).toBe("object");
		}
	});

	test("native control schemas describe dense scope contracts", () => {
		const fork = byName.scope_fork.parameters.properties.forks.items.properties;
		const dafny = byName.scope_return.parameters.properties.dafny.description;
		expect(fork.occam.description).toMatch(/dense/i);
		expect(fork.invariant.description).toMatch(/dense/i);
		expect(dafny).toMatch(/dense/i);
		expect(dafny).toMatch(/dafny/i);
		expect(dafny).toMatch(/pseudocode/i);
	});

	test("the generated dts declares the control plane exactly once", () => {
		const dts = renderCapabilitiesDts([
			{ name: "scope_fork", parameters: { type: "object" } },
			{ name: "scope_return", parameters: { type: "object" } },
			{ name: "scope_broadcast", parameters: { type: "object" } },
			{ name: "read", parameters: { type: "object" } },
		]);
		expect((dts.match(/interface ScopeForkArgs/g) ?? []).length).toBe(1);
		expect((dts.match(/interface ScopeReturnArgs/g) ?? []).length).toBe(1);
		expect((dts.match(/interface ScopeBroadcastArgs/g) ?? []).length).toBe(1);
		expect(dts).toContain('"scope_broadcast"(args: ScopeBroadcastArgs | string)');
		expect(dts).toContain("interface ReadArgs");
	});
});

// The control handlers answer with a constant `content` and put the payload in
// `details.result` for the js path to unwrap. The native path has no unwrapper,
// so `execute` must render that payload itself, or the model receives only the
// placeholder and a join's record is lost.
const PLACEHOLDERS = {
	scope_fork: () =>
		textResult("scope_fork processed.", {
			result: { started: [0], failed: [], unreceived: ["/inspector.x"] },
		}),
	scope_join: () =>
		textResult("scope_join processed.", {
			result: {
				scope: "/inspector.x",
				role: "inspector",
				failed: false,
				record: "RECORD-BODY",
				note: "history only",
				unreceived: [],
				persisted: true,
			},
		}),
	scope_return: () =>
		textResult("scope_return processed.", { result: { sealed: true }, stopLoop: true }),
	scope_abandon: () =>
		textResult("scope_abandon processed.", { result: { ok: true } }),
};

function fakeStation() {
	return {
		recordFirstToolFrame() {},
		executeFork: PLACEHOLDERS.scope_fork,
		executeJoin: PLACEHOLDERS.scope_join,
		executeReturn: PLACEHOLDERS.scope_return,
		executeAbandon: PLACEHOLDERS.scope_abandon,
	};
}

const nativeTools = Object.fromEntries(
	createTools({ stationFor: fakeStation, tickets: {} }).map((tool) => [tool.name, tool]),
);

function contentText(result) {
	return result.content.map((part) => part.text ?? "").join("\n");
}

describe("native control tool results", () => {
	test("scope_join returns the record body instead of the placeholder", async () => {
		const result = await nativeTools.scope_join.execute("tc-join", {}, null, undefined, {});
		const text = contentText(result);
		expect(text).toContain("RECORD-BODY");
		expect(text).toContain("/inspector.x");
		expect(text).not.toBe("scope_join processed.");
		expect(result.details.result.record).toBe("RECORD-BODY");
	});

	test("scope_fork returns the batch outcome", async () => {
		const result = await nativeTools.scope_fork.execute(
			"tc-fork",
			{ forks: [] },
			null,
			undefined,
			{},
		);
		const text = contentText(result);
		expect(text).toContain("started");
		expect(text).toContain("/inspector.x");
		expect(text).not.toBe("scope_fork processed.");
	});

	test("scope_return keeps stopLoop while rendering its payload", async () => {
		const result = await nativeTools.scope_return.execute(
			"tc-return",
			{ dafny: "done", signed_sealed_hands_off_nothing_left_on_the_table: "break" },
			null,
			undefined,
			{},
		);
		expect(contentText(result)).toContain("sealed");
		expect(result.details.stopLoop).toBe(true);
	});

	test("scope_abandon returns its outcome", async () => {
		const result = await nativeTools.scope_abandon.execute(
			"tc-abandon",
			{ target: "/inspector.x" },
			null,
			undefined,
			{},
		);
		expect(contentText(result)).toContain("ok");
		expect(contentText(result)).not.toBe("scope_abandon processed.");
	});

	test("native and js broadcast dispatch to the same ticket", async () => {
		const seen = [];
		const station = {
			recordFirstToolFrame() {},
			beginJsCall: () => ({ tools: ["scope_broadcast"], state: {} }),
			finishJsCall() {},
			forkOwnerId: () => null,
			forkBroadcaster: async (_sender, text) => { seen.push(text); return { delivered: ["/"] }; },
		};
		const entries = Object.fromEntries(createTools({ stationFor: () => station, tickets: {} }).map((tool) => [tool.name, tool]));
		await entries.scope_broadcast.execute("native", { assumption: "native fact" }, null, undefined, {});
		const result = await entries.js.execute("js", { code: "return await api.scope_broadcast(inputs.assumption)", inputs: { assumption: "js fact" } }, null, undefined, {});
		expect(result.isError).not.toBe(true);
		expect(seen).toEqual(["[broadcast from /] native fact", "[broadcast from /] js fact"]);
	});

	test("error results keep their message untouched", async () => {
		const station = fakeStation();
		station.executeJoin = () => ({
			isError: true,
			content: [{ type: "text", text: "NO_UNRECEIVED_WORK: nothing to join" }],
			details: { code: "NO_UNRECEIVED_WORK" },
		});
		const tool = createTools({ stationFor: () => station, tickets: {} }).find(
			(entry) => entry.name === "scope_join",
		);
		const result = await tool.execute("tc-error", {}, null, undefined, {});
		expect(contentText(result)).toBe("NO_UNRECEIVED_WORK: nothing to join");
	});
});
