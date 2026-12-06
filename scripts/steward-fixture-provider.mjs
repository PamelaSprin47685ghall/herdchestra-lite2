// A no-network provider fixture loaded only by the explicit smoke command.
// It emits real OMP message events, not HTTP or a production model request.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
let steps = 0;
let integration = 0;
const written = new Set();
const printFixture = process.env.LITE2_FIXTURE_PRINT === "1";
const asyncFixture = process.env.LITE2_FIXTURE_CASE === "async";
const goalFixture = process.env.LITE2_FIXTURE_CASE === "goal";
const nativeFixture = process.env.LITE2_FIXTURE_CASE === "native";
const script = goalFixture ? [["goal", { op: "complete" }]] : nativeFixture ? [["bash", { command: "ls" }]] : asyncFixture ? [
  ["todo", { mode: "async", role: "qa", path: "/parser/alpha", task: "Produce worker report ALPHA.", budget: { kind: "turns", turns: 16 } }],
  ["todo", { mode: "async", role: "qa", path: "/parser/beta", task: "Produce worker report BETA.", budget: { kind: "unlimited" } }],
  ["goal", { op: "complete" }],
] : [
  ["todo", { mode: "sync", role: "steward", task: "Opt in to the Steward test.", budget: { kind: "turns", turns: 12 } }],
  ["break", {}],
  ["bash", { command: "printf 'fixture allowed bash'" }],
  ["read", { path: "README.md", limit: 6 }],
  ["grep", { pattern: "Herdchestra Lite2", path: "README.md" }],
  ["todo", { mode: "sync", role: "steward", task: "Investigate the fake fixture.", budget: { kind: "turns", turns: 12 } }],
  ["write", { path: process.env.LITE2_FIXTURE_WRITE ?? "/tmp/lite2-fixture-should-not-write", content: "must not run" }],
  ["continue", { report: "Done with the first fixture pass; break next.", turns: 7 }],
  ["break", {}],
  ["todo", { mode: "sync", role: "devops", task: "Write the disposable integration witness.", budget: { kind: "turns", turns: 9 } }],
  ["write", { path: process.env.LITE2_FIXTURE_DEVOPS, content: "devops integration witness" }],
  ["break", {}],
  ["goal", { op: "complete" }],
];
if (printFixture && !nativeFixture && !goalFixture) script.pop(); // The native Goal entry is interactive-only.
export default function activate(pi) {
  pi.on("session_start", async (_event, ctx) => {
    const model = ctx.modelRegistry.find("steward-fixture", "lite2-offline");
    if (model) await pi.setModel(model);
    if (process.env.LITE2_FIXTURE_TRACE) appendFileSync(process.env.LITE2_FIXTURE_TRACE,
      JSON.stringify({ startupApi: model?.api ?? null }) + "\n");
  });
  pi.registerProvider("steward-fixture", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "fixture-not-a-credential",
    api: "lite2-offline-stream",
    models: [{
      id: "lite2-offline", name: "Lite2 offline fixture", reasoning: false,
      input: ["text"], contextWindow: 100000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
    streamSimple(model, context) {
      const tools = (context?.tools ?? []).map(tool => tool.name);
      const texts = (context?.messages ?? []).map(m =>
        typeof m.content === "string" ? m.content : (m.content ?? []).map(b => b.text ?? "").join(" "),
      );
      const latest = texts.slice(-6).join("\n");
      const sideChannel = latest.includes("Ephemeral side-channel turn") ||
        /<title-request>|<composer-prediction>/.test(latest);
      const isSteward = !sideChannel && tools.includes("todo") && tools.includes("break") && tools.includes("continue");
      const workerTask = texts.findLast(t => /Produce worker report (ALPHA|BETA)\./.test(t) &&
        (/You are QA/.test(t)));
      const marker = workerTask?.match(/Produce worker report (ALPHA|BETA)\./)?.[1];
      const isWorker = asyncFixture && !sideChannel && Boolean(marker);
      const seen = ["ALPHA", "BETA"].filter(id => texts.some(t => t.includes(`fixture settled ${id}`)) && !isWorker);
      const artifactDir = process.env.LITE2_FIXTURE_ARTIFACT_DIR;
      const artifact = id => join(artifactDir ?? "/tmp", `qa-${id}.mjs`);
      const integrationSteps = [
        ["todo", { mode: "sync", role: "devops", task: "Integrate the actual QA tests.", budget: { kind: "turns", turns: 11 } }],
        ["bash", { command: `node "${artifact("ALPHA")}" && node "${artifact("BETA")}"` }],
        ["break", {}],
      ];
      let next = null;
      if (isWorker) {
        if (!written.has(marker)) {
          written.add(marker);
          next = ["write", { path: artifact(marker), content:
            'import assert from "node:assert/strict"; assert.equal(2 + 2, 4); console.log("QA test executed: ' + marker + '");' }];
        } else {
          next = ["break", { report: `fixture settled ${marker}` }];
        }
      } else if (isSteward) {
        next = script[steps++] ?? (
          printFixture && asyncFixture && seen.length === 2 ? integrationSteps[integration++] ?? null
          : !printFixture && asyncFixture && latest.includes("Async work settled.") &&
            !latest.includes("Status: complete") ? ["goal", { op: "complete" }] : null
        );
      }
      if (process.env.LITE2_FIXTURE_TRACE) appendFileSync(
        process.env.LITE2_FIXTURE_TRACE,
        JSON.stringify({ step: next?.[0] ?? null,
          stewardReceipt: texts.some(t => /mode: (STEWARD|INVESTIGATE|DEVOPS|QA)\b/.test(t)),
          worker: isWorker ? marker : null, sideChannel, tools, api: model.api,
          localTurns: Number(latest.match(/localTurns:\s*(\d+)/)?.[1] ?? -1),
          seenReports: seen,
          recentFrames: (context?.messages ?? []).slice(-5).map(m => ({
            role: m.role, text: typeof m.content === "string" ? m.content.slice(0, 150)
              : m.content?.map(b => b.text ?? b.name ?? "").join("").slice(0, 150),
          })),
          recent: (context?.messages ?? []).filter(m => m.role === "toolResult").slice(-4)
            .map(m => ({ name: m.toolName, isError: m.isError, warned: m.content?.some(b => b.text?.includes("outside a scope")), text: m.content?.map(b => b.text ?? "").join("").slice(0, 360) })) }) + "\n",
      );
      const content = next
        ? { type: "toolCall", id: `fixture-${steps}`, name: next[0], arguments: next[1] }
        : { type: "text", text: isSteward ? "Offline Steward smoke finished." : "Steward smoke fixture" };
      const message = {
        role: "assistant", content: [content], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: next ? "toolUse" : "stop", timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          if (isWorker) await new Promise(resolve => setTimeout(resolve, marker === "ALPHA" ? 650 : 950));
          yield { type: "start", partial: { ...message, content: [] } };
          if (next) yield { type: "toolcall_end", contentIndex: 0, toolCall: content, partial: message };
          else yield { type: "text_end", contentIndex: 0, content: content.text, partial: message };
          yield { type: "done", reason: message.stopReason, message };
        },
        result: () => Promise.resolve(message),
      };
    },
  });
}
