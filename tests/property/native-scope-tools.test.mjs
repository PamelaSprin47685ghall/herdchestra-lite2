import { describe, expect, test } from "bun:test";
import { createTools } from "../../src/tools/catalog.mjs";
import { renderCapabilitiesDts } from "../../src/tools/js-protocol.mjs";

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
		for (const name of ["scope_fork", "scope_join", "scope_return", "scope_abandon"]) {
			expect(byName[name].parameters.type).toBe("object");
		}
	});

	test("the generated dts declares the control plane exactly once", () => {
		const dts = renderCapabilitiesDts([
			{ name: "scope_fork", parameters: { type: "object" } },
			{ name: "scope_return", parameters: { type: "object" } },
			{ name: "read", parameters: { type: "object" } },
		]);
		expect((dts.match(/interface ScopeForkArgs/g) ?? []).length).toBe(1);
		expect((dts.match(/interface ScopeReturnArgs/g) ?? []).length).toBe(1);
		expect(dts).toContain("interface ReadArgs");
	});
});
