// A no-network provider fixture loaded only by the explicit smoke command.
// It emits real OMP message events, not HTTP or a production model request.
import { appendFileSync } from "node:fs";
let steps = 0;
const script = [
  ["todo", { mode: "sync", task: "Investigate the fake fixture." }],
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
      const isSteward = tools.includes("todo") && tools.includes("break") && tools.includes("continue");
      const next = isSteward ? script[steps++] : null;
      if (process.env.LITE2_FIXTURE_TRACE) appendFileSync(
        process.env.LITE2_FIXTURE_TRACE,
        JSON.stringify({ step: next?.[0] ?? null, tools, api: model.api,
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
