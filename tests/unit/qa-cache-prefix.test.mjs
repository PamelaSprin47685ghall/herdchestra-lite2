import { expect, test } from "bun:test";
import {
  applyQaToolPrefix, observeStewardToolPrefix, pinQaToolPrefix, stewardToolPrefix,
} from "../../host-omp/src/host/qa-cache-prefix.mjs";
import { SessionStation } from "../../src/station/station.mjs";

const model = { api: "openai-completions", provider: "fixture", id: "model", baseUrl: "http://localhost" };
const tool = (name, description = name, parameters = { type: "object" }) =>
  ({ type: "function", function: { name, description, parameters } });
const request = (tools, extra = {}) => ({ model: "model", tools, messages: [{ role: "user", content: "unchanged" }], ...extra });

test("QA keeps exact owner wire tools, without borrowing executors or mutating payloads", () => {
  const owner = {};
  const qa = {};
  const parent = request([tool("bash", "owner doc"), tool("todo"), tool("goal"), tool("break")]);
  observeStewardToolPrefix(owner, parent, model);
  observeStewardToolPrefix(owner, request([]), model); // side channel
  pinQaToolPrefix(qa, stewardToolPrefix(owner));
  const child = request([tool("todo"), tool("break"), tool("bash", "headless doc")], { reasoning_effort: "medium" });
  const result = applyQaToolPrefix(qa, child, model);
  expect(result.tools).toEqual(parent.tools);
  expect(result.messages).toBe(child.messages);
  expect(result.reasoning_effort).toBe("medium");
  expect(child.tools).toHaveLength(3);
  expect(result.tools).not.toBe(parent.tools);
  expect(applyQaToolPrefix({}, child, model)).toBeUndefined();
  parent.tools[0].function.description = "edited by later hook";
  expect(result.tools[0].function.description).toBe("owner doc");
});

test("never substitutes a roster across models, routes, or incompatible schemas", () => {
  const owner = {};
  const qa = {};
  const parent = request([tool("bash"), tool("todo"), tool("break")], { prompt_cache_key: "route" });
  observeStewardToolPrefix(owner, parent, model);
  pinQaToolPrefix(qa, stewardToolPrefix(owner));
  expect(applyQaToolPrefix(qa, { ...parent, prompt_cache_key: "different" }, model)).toBeUndefined();
  expect(applyQaToolPrefix(qa, parent, { ...model, baseUrl: "https://example.invalid" })).toBeUndefined();
  expect(applyQaToolPrefix(qa, { ...parent, tools: [...parent.tools, tool("write")] }, model)).toBeUndefined();
  const bad = tool("bash", "bash", { type: "object", properties: { description: { type: "string" } } });
  expect(applyQaToolPrefix(qa, { ...parent, tools: [bad, ...parent.tools.slice(1)] }, model)).toBeUndefined();
});

test("a QA scope cannot use Goal, even if it is advertised for cache parity", () => {
  const qa = { stewardMode: () => "worker" };
  for (const op of ["get", "create", "pause", "complete", "clear"]) {
    expect(SessionStation.prototype.checkGoalToolCall.call(qa, op).allowed).toBe(false);
  }
});
