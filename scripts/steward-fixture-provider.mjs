// A no-network provider fixture loaded only by the explicit smoke command.
// It emits real OMP message events, not HTTP or a production model request.
import { appendFileSync } from "node:fs";
let steps = 0;
const asyncFixture = process.env.LITE2_FIXTURE_CASE === "async";
const script = asyncFixture ? [
  ["todo", { mode: "async", name: "implementation", task: "Produce worker report ALPHA." }],
  ["todo", { mode: "async", name: "verification", task: "Produce worker report BETA." }],
  ["goal", { op: "complete" }],
] : [
  ["bash", { command: "printf 'fixture allowed bash'" }],
  ["todo", { mode: "sync", task: "Investigate the fake fixture." }],
  ["write", { path: process.env.LITE2_FIXTURE_WRITE ?? "/tmp/lite2-fixture-should-not-write", content: "must not run" }],
  ["continue", { report: "Done with the first fixture pass; break next.", turns: 7 }],
  ["break", {}],
  ["goal", { op: "complete" }],
];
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
        (/Profession|Scope|Process/.test(t) || /You are a worker/.test(t)));
      const marker = workerTask?.match(/Produce worker report (ALPHA|BETA)\./)?.[1];
      const isWorker = asyncFixture && !sideChannel && Boolean(marker);
      const next = isWorker ? ["break", { report: `fixture settled ${marker}` }]
        : isSteward ? script[steps++] ?? (
          asyncFixture && latest.includes("Async work settled.") &&
          !latest.includes("Status: complete") ? ["goal", { op: "complete" }] : null
        ) : null;
      if (process.env.LITE2_FIXTURE_TRACE) appendFileSync(
        process.env.LITE2_FIXTURE_TRACE,
        JSON.stringify({ step: next?.[0] ?? null, worker: isWorker ? marker : null, sideChannel, tools, api: model.api,
          localTurns: Number(latest.match(/localTurns:\s*(\d+)/)?.[1] ?? -1),
          seenReports: ["ALPHA", "BETA"].filter(id => texts.some(t => t.includes(`fixture settled ${id}`)) && !isWorker),
          recentFrames: (context?.messages ?? []).slice(-5).map(m => ({
            role: m.role, text: typeof m.content === "string" ? m.content.slice(0, 150)
              : m.content?.map(b => b.text ?? b.name ?? "").join("").slice(0, 150),
          })),
          recent: (context?.messages ?? []).filter(m => m.role === "toolResult").slice(-4)
            .map(m => ({ name: m.toolName, isError: m.isError, text: m.content?.map(b => b.text ?? "").join("").slice(0, 360) })) }) + "\n",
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
          if (isWorker) await new Promise(resolve => setTimeout(resolve, marker === "ALPHA" ? 1500 : 2100));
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
