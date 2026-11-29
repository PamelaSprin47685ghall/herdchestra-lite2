// The js ticket: the one async coroutine behind the single `js` tool.
//
// What a consumer depends on:
//   - the two-line result shape (`> await AsyncFunction(...)` then the value),
//   - the poka-yoke guards: only projected methods exist, `scope_return` may
//     follow settled calls but never overlaps in-flight work, and nothing runs
//     after it — not even inside a `try/catch`,
//   - `details.innerCalls` for the artifact pane and `details.stopLoop` as the
//     machine channel the host reads to end the loop,
//   - reconciliation exactly once, whatever the script did.

import { describe, expect, test } from "bun:test";
import vm from "node:vm";

import {
	compileAsync,
	formatReplValue,
	jsTicket,
	REPL_ECHO,
} from "../src/tools/js-ticket.mjs";

const PROJECTION = {
	mode: "CHILD",
	tools: ["read", "bash", "scope_return"],
	state: { mode: "CHILD", scope: "/api", remaining: { read: "2/3" }, unreceived: 0, scopes: ["/", "/api"] },
	signature: "CHILD::bash,read,scope_return|stop=false",
};

/** A station stand-in: the projection in, the settled calls out. */
function station(projection = PROJECTION, overrides = {}) {
	const settled = [];
	return {
		settled,
		beginJsCall: () => projection,
		finishJsCall: (toolCallId, calls) => {
			settled.push({ toolCallId, calls });
		},
		...overrides,
	};
}

/** A host stand-in that answers each inner call from a table. */
function host(answers, seen = []) {
	return {
		seen,
		dispatchInnerTool: (name, id, args) => {
			seen.push({ name, id, args });
			const answer = answers[name];
			if (typeof answer === "function") return Promise.resolve(answer(args));
			if (answer === undefined) {
				return Promise.resolve({
					isError: true,
					content: [{ type: "text", text: `no tool ${name}` }],
				});
			}
			return Promise.resolve(answer);
		},
	};
}

const text = (value, details) => ({
	content: [{ type: "text", text: value }],
	...(details === undefined ? {} : { details }),
});

async function run(code, { answers = {}, inputs, projection, stationOverrides } = {}) {
	const fakeStation = station(projection, stationOverrides);
	const fakeHost = host(answers);
	const result = await jsTicket(fakeStation, "call-1", { code, inputs }, { agent: null }, null, fakeHost);
	return { result, fakeStation, fakeHost };
}

function body(result) {
	const text = result.content[0].text;
	return text.slice(text.indexOf("\n") + 1);
}

describe("the result shape", () => {
	test("is always the echo line plus the value", () => {
		expect(REPL_ECHO).toBe(
			"> await AsyncFunction('api', 'state', 'inputs', code)(api, state, inputs)",
		);
	});

	test("prints a bare expression without needing a return", async () => {
		const { result } = await run("1 + inputs.one", { inputs: { one: 1 } });
		expect(result.content[0].text.startsWith(`${REPL_ECHO}\n`)).toBe(true);
		expect(body(result)).toBe("2");
		expect(result.isError).toBeUndefined();
	});

	test("tolerates one trailing semicolon on an expression", async () => {
		const { result } = await run("1 + 1;");
		expect(body(result)).toBe("2");
	});

	test("runs a statement body with awaits", async () => {
		const { result } = await run("const x = await api.read({ path: 'a' });\nreturn x;", {
			answers: { read: text("hello") },
		});
		expect(body(result)).toBe("hello");
	});

	test("prints a multi-line string raw instead of escaping it", async () => {
		const source = "line one\nline two";
		const { result } = await run("await api.read({ path: 'a' })", {
			answers: { read: text(source) },
		});
		// No `return`, so the script's own call output is handed back verbatim.
		expect(body(result)).toBe(source);
	});

	test("reports an uncaught error with its name", async () => {
		const { result } = await run("throw new TypeError('nope')");
		expect(result.isError).toBe(true);
		expect(result.details.code).toBe("JS_UNCAUGHT");
		expect(body(result)).toBe("Uncaught TypeError: nope");
	});

	test("reports a syntax error instead of crashing the ticket", async () => {
		const { result, fakeStation } = await run("const = 1");
		expect(result.isError).toBe(true);
		expect(result.details.code).toBe("JS_UNCAUGHT");
		// Reconcile still ran, with an empty call list.
		expect(fakeStation.settled).toHaveLength(1);
		expect(fakeStation.settled[0].calls).toEqual([]);
	});
});

describe("the api surface is exactly the projection", () => {
	test("an absent method does not exist at runtime", async () => {
		const { result } = await run("typeof api.todo");
		expect(body(result)).toBe("undefined");
	});

	test("state is the projection's read-only snapshot", async () => {
		const { result } = await run("[state.scope, state.remaining.read, state.mode]");
		expect(body(result)).toBe("- /api\n- 2/3\n- CHILD");
	});

	test("every api key is the real tool name, one to one", async () => {
		const { result } = await run("Object.keys(api).sort().join(',')");
		expect(body(result)).toBe("bash,read,scope_return");
	});
});

describe("scope_return ordering", () => {
	test("allows scope_return after a completed sequential call in the same script", async () => {
		const { result, fakeHost } = await run(
			"await api.read({ path: 'a' });\nawait api.scope_return({ dafny: 'x' });",
			{ answers: { read: text("hello"), scope_return: text("sealed", { stopLoop: true }) } },
		);
		expect(result.isError).toBeUndefined();
		expect(fakeHost.seen.map((call) => call.name)).toEqual(["read", "scope_return"]);
		expect(result.details.stopLoop).toBe(true);
	});

	test("a failed return does not poison a retry", async () => {
		const { result, fakeHost } = await run(
			"try { await api.scope_return({ dafny: '' }); } catch {}\nawait api.scope_return({ dafny: 'x' });",
			{
				answers: {
					scope_return: (args) =>
						args.dafny === ""
							? { isError: true, content: [{ type: "text", text: "missing dafny" }] }
							: text("sealed", { stopLoop: true, result: { ok: true } }),
				},
			},
		);
		// A validation failure never trips the latch, so the retry is allowed through.
		expect(fakeHost.seen.map((call) => call.name)).toEqual(["scope_return", "scope_return"]);
		expect(result.isError).toBeUndefined();
	});

	test("rejects scope_return while another call is in flight and allows a retry", async () => {
		const { result, fakeHost } = await run(
			[
				"const [readCall, firstReturn] = await Promise.allSettled([",
				"  api.read({ path: 'a' }),",
				"  api.scope_return({ dafny: 'first' }),",
				"]);",
				"const retry = await api.scope_return({ dafny: 'second' });",
				"return JSON.stringify({",
				"  read: readCall.status,",
				"  first: firstReturn.status,",
				"  message: firstReturn.reason?.message ?? '',",
				"  retry,",
				"});",
			].join("\n"),
			{
				answers: {
					read: () => new Promise((resolve) => setTimeout(() => resolve(text("hello")), 5)),
					scope_return: (args) =>
						text("sealed", {
							stopLoop: true,
							result: { ok: true, dafny: args.dafny },
						}),
				},
			},
		);
		const printed = JSON.parse(body(result));
		expect(printed.read).toBe("fulfilled");
		expect(printed.first).toBe("rejected");
		expect(printed.message).toContain("still in flight");
		expect(printed.retry).toEqual({ ok: true, dafny: "second" });
		expect(fakeHost.seen.map((call) => call.name)).toEqual(["read", "scope_return"]);
	});
});

describe("the station turn latch", () => {
	test("rejects a sibling api call after scope_return lands stopLoop in the same script", async () => {
		let terminated = false;
		const overrides = {
			noteTurnTerminated: () => {
				terminated = true;
			},
			isTurnTerminated: () => terminated,
		};
		const { result, fakeHost } = await run(
			[
				"const [returnCall, readCall] = await Promise.allSettled([",
				"  api.scope_return({ dafny: 'x' }),",
				"  api.read({ path: 'a' }),",
				"]);",
				"return JSON.stringify({",
				"  returnStatus: returnCall.status,",
				"  readStatus: readCall.status,",
				"  readError: readCall.reason?.message ?? '',",
				"});",
			].join("\n"),
			{
				stationOverrides: overrides,
				answers: {
					read: text("hello"),
					scope_return: () => {
						overrides.noteTurnTerminated();
						return text("sealed", { stopLoop: true, result: { ok: true } });
					},
				},
			},
		);
		expect(fakeHost.seen.map((call) => call.name)).toEqual(["scope_return"]);
		expect(JSON.parse(body(result))).toEqual({
			returnStatus: "fulfilled",
			readStatus: "rejected",
			readError: "Turn already terminated by scope_return: api.read is no longer available.",
		});
	});

	test("blocks api calls in a concurrent js beat sharing the station", async () => {
		let terminated = false;
		const fakeStation = station(PROJECTION, {
			noteTurnTerminated: () => {
				terminated = true;
			},
			isTurnTerminated: () => terminated,
		});
		const seen = [];
		const fakeHost = {
			dispatchInnerTool: (name, id, args) => {
				seen.push({ name, id, args });
				if (name === "scope_return") {
					fakeStation.noteTurnTerminated();
					return Promise.resolve(text("sealed", { stopLoop: true, result: { ok: true } }));
				}
				return Promise.resolve(text("hello"));
			},
		};
		const returningBeat = jsTicket(
			fakeStation,
			"call-return",
			{ code: "await api.scope_return({ dafny: 'x' });" },
			{ agent: null },
			null,
			fakeHost,
		);
		const readingBeat = jsTicket(
			fakeStation,
			"call-read",
			{ code: "await api.read({ path: 'a' });" },
			{ agent: null },
			null,
			fakeHost,
		);
		const [returned, readResult] = await Promise.all([returningBeat, readingBeat]);
		expect(seen.map((call) => call.name)).toEqual(["scope_return"]);
		expect(returned.isError).toBeUndefined();
		expect(readResult.isError).toBe(true);
		expect(readResult.content[0].text).toContain("Turn already terminated by scope_return");
	});
});

describe("the live state view", () => {
	test("reflects station state updates after a control call in the same script", async () => {
		let live = { ...PROJECTION.state };
		const projection = { ...PROJECTION, tools: ["read", "scope_fork", "scope_return"] };
		const { result } = await run(
			[
				"const before = state.unreceived;",
				"await api.scope_fork({ forks: [] });",
				"return JSON.stringify({",
				"  before,",
				"  after: state.unreceived,",
				"  has: 'unreceived' in state,",
				"  keys: Object.keys(state).includes('unreceived'),",
				"  spread: { ...state }.unreceived,",
				"  json: JSON.parse(JSON.stringify(state)).unreceived,",
				"});",
			].join("\n"),
			{
				projection,
				stationOverrides: { liveState: () => live },
				answers: {
					scope_fork: () => {
						live = { ...live, unreceived: 1 };
						return text("forked", { result: { started: [] } });
					},
				},
			},
		);
		expect(JSON.parse(body(result))).toEqual({
			before: 0,
			after: 1,
			has: true,
			keys: true,
			spread: 1,
			json: 1,
		});
	});
});

describe("nothing runs after a successful return", () => {
	const ANSWERS = {
		read: text("hello"),
		scope_return: text("sealed", { stopLoop: true, result: { ok: true, kind: "seal" } }),
	};

	test("a later call throws and never reaches the host", async () => {
		const { result, fakeHost } = await run(
			"await api.scope_return({ dafny: 'x' });\nawait api.read({ path: 'a' });",
			{ answers: ANSWERS },
		);
		expect(fakeHost.seen.map((call) => call.name)).toEqual(["scope_return"]);
		// The trailing guard error is expected fallout, not a failed turn.
		expect(result.isError).toBeUndefined();
		expect(result.details.stopLoop).toBe(true);
	});

	test("catching the refusal cannot resurrect the turn", async () => {
		const { result, fakeHost } = await run(
			"await api.scope_return({ dafny: 'x' });\ntry { await api.read({ path: 'a' }); } catch {}\nawait api.read({ path: 'b' });",
			{ answers: ANSWERS },
		);
		expect(fakeHost.seen.map((call) => call.name)).toEqual(["scope_return"]);
		expect(result.isError).toBeUndefined();
	});
});

describe("details carry what the host and the artifact pane need", () => {
	test("innerCalls records every attempted call with its id and args", async () => {
		const { result } = await run(
			"await api.read({ path: 'a' });\nawait api.bash({ command: 'ls' });\nreturn 1;",
			{ answers: { read: text("hello"), bash: text("ok") } },
		);
		expect(result.details.innerCalls).toHaveLength(2);
		expect(result.details.innerCalls[0]).toMatchObject({
			id: "call-1#0",
			name: "read",
			args: { path: "a" },
			resultText: "hello",
			isError: false,
		});
		expect(result.details.innerCalls[1]).toMatchObject({ id: "call-1#1", name: "bash" });
	});

	test("a failing inner call is marked and its error surfaces", async () => {
		const { result } = await run("await api.read({ path: 'a' })", {
			answers: { read: { isError: true, content: [{ type: "text", text: "ENOENT" }] } },
		});
		expect(result.isError).toBe(true);
		expect(body(result)).toContain("ENOENT");
		expect(result.details.innerCalls[0].isError).toBe(true);
	});

	test("a control result is surfaced on the js details as well", async () => {
		const { result } = await run("await api.scope_return({ dafny: 'x' })", {
			answers: {
				scope_return: text("sealed", {
					stopLoop: true,
					promoted: false,
					result: { ok: true, kind: "seal" },
				}),
			},
		});
		expect(result.details.stopLoop).toBe(true);
		expect(result.details.promoted).toBe(false);
		expect(result.details.result).toEqual({ ok: true, kind: "seal" });
	});
});

describe("reconciliation", () => {
	test("finishJsCall runs exactly once with the attempted calls", async () => {
		const { fakeStation } = await run("await api.read({ path: 'a' })", {
			answers: { read: text("hello") },
		});
		expect(fakeStation.settled).toHaveLength(1);
		expect(fakeStation.settled[0].toolCallId).toBe("call-1");
		expect(fakeStation.settled[0].calls.map((call) => call.name)).toEqual(["read"]);
	});

	test("an accounting failure does not replace the script's own outcome", async () => {
		const { result } = await run("1 + 1", {
			stationOverrides: {
				finishJsCall: () => {
					throw new Error("ledger exploded");
				},
			},
		});
		expect(result.isError).toBeUndefined();
		expect(body(result)).toBe("2");
	});

	test("a broken pre-check is reported as a begin failure, not a crash", async () => {
		const fakeStation = station(PROJECTION, {
			beginJsCall: () => {
				throw new Error("no projection");
			},
		});
		const result = await jsTicket(fakeStation, "call-1", { code: "1" }, {}, null, host({}));
		expect(result.isError).toBe(true);
		expect(result.details.code).toBe("JS_BEGIN_INTERNAL_ERROR");
		expect(fakeStation.settled).toEqual([]);
	});

	test("a missing host funnel is an error the model can read", async () => {
		const fakeStation = station();
		const result = await jsTicket(fakeStation, "call-1", { code: "await api.read()" }, {}, null, {});
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("dispatchInnerTool is missing");
	});
});

describe("long strings are never truncated", () => {
	test("a 120k object field is printed whole", async () => {
		const long = "x".repeat(120_000);
		const { result } = await run("return { record: inputs.long }", { inputs: { long } });
		expect(body(result)).toContain(long);
		expect(result.content[0].text).not.toContain("truncated");
	});

	test("innerCalls keeps a 120k nested result whole", async () => {
		const long = "x".repeat(120_000);
		const projection = { ...PROJECTION, tools: ["scope_join"] };
		const { result } = await run("return await api.scope_join()", {
			projection,
			answers: { scope_join: text("joined", { result: { record: long } }) },
		});
		expect(result.details.innerCalls[0].resultText).toBe(`record: ${long}`);
		expect(result.details.innerCalls[0].resultText).not.toContain("truncated");
	});
});

describe("helpers", () => {
	test("compileAsync accepts an expression and a statement body", () => {
		const sandbox = vm.createContext(Object.create(null));
		const expression = compileAsync(sandbox, "1 + 2");
		const statement = compileAsync(sandbox, "const x = 4;\nreturn x + 1;");
		expect(expression.constructor.name).toBe("AsyncFunction");
		expect(statement.constructor.name).toBe("AsyncFunction");
	});

	test("formatReplValue hands back the call outputs when nothing was returned", () => {
		expect(formatReplValue(undefined, ["a", "b"])).toBe("a\n\nb");
		expect(formatReplValue(undefined, [])).toBe("undefined");
		// An empty string is a real answer, not a missing one.
		expect(formatReplValue("", ["ignored"])).toBe("");
	});
});

describe("complex inputs are coerced once", () => {
	test("a JSON-string object arrives as an object", async () => {
		const type = await run("return typeof inputs", { inputs: '{"one":1}' });
		expect(body(type.result)).toBe("object");
		const value = await run("return inputs.one", { inputs: '{"one":1}' });
		expect(body(value.result)).toBe("1");
	});

	test("a JSON-string array arrives as an array", async () => {
		const array = await run("return Array.isArray(inputs)", { inputs: "[1,2]" });
		expect(body(array.result)).toBe("true");
		const first = await run("return inputs[0]", { inputs: "[1,2]" });
		expect(body(first.result)).toBe("1");
	});

	test("a bare string stays a string", async () => {
		const type = await run("return typeof inputs", { inputs: "not json" });
		expect(body(type.result)).toBe("string");
		const value = await run("return inputs", { inputs: "not json" });
		expect(body(value.result)).toBe("not json");
	});

	test("a JS array stays an array", async () => {
		const array = await run("return Array.isArray(inputs)", { inputs: [1, 2] });
		expect(body(array.result)).toBe("true");
		const first = await run("return inputs[0]", { inputs: [1, 2] });
		expect(body(first.result)).toBe("1");
	});

	test("a nested JSON-looking string stays a string", async () => {
		const type = await run("return typeof inputs.body", { inputs: { body: '{"x":1}' } });
		expect(body(type.result)).toBe("string");
		const value = await run("return inputs.body", { inputs: { body: '{"x":1}' } });
		expect(body(value.result)).toBe('{"x":1}');
	});
});
