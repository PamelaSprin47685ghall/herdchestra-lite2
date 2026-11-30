import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import { jsTicket } from "../../src/tools/js-ticket.mjs";

const station = {
	beginJsCall: () => ({ tools: ["read"] }),
	finishJsCall() {},
};

test.each([
	["a direct tool promise", 'api.read({ path: "missing.ts" })'],
	["an async-map batch", 'Promise.all(inputs.paths.map(async (path) => await api.read({ path })))'],
])("keeps a dropped rejection from %s inside the js tool", async (_name, read) => {
	const { promise: pending, reject } = Promise.withResolvers();
	const host = { dispatchInnerTool: () => pending };
	const result = await jsTicket(station, "failed", {
		inputs: { paths: ["missing.ts"] },
		code: `await Promise.all([${read}, api.bash({ command: "git status" })])`,
	}, {}, null, host);

	expect(result.details.code).toBe("JS_UNCAUGHT");
	expect(result.content[0].text).toContain("api.bash is not a function");
	expect(result.details.innerCalls.map((call) => call.name)).toEqual(["read"]);

	reject(new Error("Path 'missing.ts' not found"));
	await setImmediate();
	const next = await jsTicket(station, "next", { code: "40 + 2" }, {}, null, host);
	expect(next.isError).not.toBe(true);
	expect(next.content[0].text).toContain("42");
});

test("still reports a rejection when the script awaits a batch", async () => {
	const host = {
		dispatchInnerTool: async () => {
			throw new Error("Path 'missing.ts' not found");
		},
	};
	const result = await jsTicket(station, "awaited", {
		code: 'await Promise.all([api.read({ path: "missing.ts" })])',
	}, {}, null, host);

	expect(result.details.code).toBe("JS_UNCAUGHT");
	expect(result.content[0].text).toContain("Path 'missing.ts' not found");
	expect(result.details.innerCalls[0]).toMatchObject({ name: "read", isError: true });
});
