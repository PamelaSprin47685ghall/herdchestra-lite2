import { errorResult, textResult } from "../tools/results.mjs";
import { stewardBudgetSchema, stewardBudgetTurns, stewardPath, stewardPathPattern } from "./budget.mjs";

export const stewardControls = Object.freeze({
  todo: {
    description: "Dispatch QA asynchronously (report only), or switch this session to synchronous Steward investigation or DevOps implementation/integration.",
    parameters: {
      type: "object", additionalProperties: false, required: ["mode", "role", "task", "budget"],
      properties: {
        mode: { type: "string", enum: ["async", "sync"] },
        task: { type: "string", minLength: 1 },
        role: { type: "string", enum: ["steward", "qa", "devops"] },
        path: { type: "string", pattern: stewardPathPattern, maxLength: 240, description: "Required for async QA; plain job label such as /parser/tests, not a privilege or parent scope." },
        budget: stewardBudgetSchema,
      },
    },
  },
  break: {
    description: "Finish the current scope normally. Include the concise report for async jobs.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: { report: { type: "string" } },
    },
  },
  continue: {
    description: "Still working: compact the current context and request the next local turn allowance.",
    parameters: {
      type: "object", additionalProperties: false, required: ["report", "turns"],
      properties: { report: { type: "string", minLength: 1 }, turns: { type: "integer", minimum: 1 } },
    },
  },
});

export function isStewardControl(name) {
  return Object.hasOwn(stewardControls, name);
}

export function endsScopeTurn(name) {
  return name === "break" || name === "continue" || name === "scope_return";
}

const noScope = () => errorResult("NO_SCOPE", "Enter a scope with todo first.");
const ticketError = error => errorResult("STEWARD_TICKET_FAILED", String(error?.message ?? error));

/** Same control flow for native tools and api.*. Only tickets await the host. */
export async function executeStewardControl(name, args, station, { dispatch, deliver, compact }) {
  try {
    const role = station.role();
    const phase = station.status().phase;
    if (name === "todo") {
      if (role !== "steward" || phase !== "dispatch") {
        return errorResult("DISPATCH_OUTSIDE_ONLY", "Only the outer Steward may dispatch.");
      }
      const task = typeof args?.task === "string" ? args.task.trim() : "";
      if (!task || !["sync", "async"].includes(args?.mode)) {
        return errorResult("INVALID_TODO", "Provide a task and choose async or sync.");
      }
      const turns = stewardBudgetTurns(args.budget);
      if (turns === undefined) return errorResult("INVALID_BUDGET", 'Use {kind:"turns",turns:N} or {kind:"unlimited"}.');
      if (args.mode === "sync") {
        if (!["steward", "devops"].includes(args.role) || args.path !== undefined) {
          return errorResult("INVALID_TODO", "Sync requires steward or devops, without a job path.");
        }
        const phase = args.role === "devops" ? "develop" : "investigate";
        if (!station.investigate(phase)) return errorResult("SCOPE_BUSY", "Cannot start another scope.");
        station.setAllowance?.(turns);
        const verb = phase === "develop" ? "Implement or integrate with host-approved edit tools" : "Investigate read-only";
        return textResult(verb + " in this same session. Async reports wait until break.", {
          result: { mode: "sync", role: args.role, task },
        });
      }
      if (args.role !== "qa" || !stewardPath(args.path)) {
        return errorResult("INVALID_TODO", "Async requires QA and a plain absolute job path such as /parser/tests.");
      }
      // The ticket must register before launching. The registration owns the
      // park race; there is no await between allocating the slot and launch.
      return await dispatch({ task, path: args.path, turns });
    }

    if (role === "steward" && !["investigate", "develop"].includes(phase)) return noScope();
    if (name === "break") {
      if (role === "worker") {
        const report = typeof args?.report === "string" ? args.report.trim() : "";
        return await deliver(report);
      }
      if (!station.breakInvestigation()) return noScope();
      return textResult("Synchronous work finished. Resume Steward dispatch.", { result: { mode: "dispatch" } });
    }
    if (name === "continue") {
      const report = typeof args?.report === "string" ? args.report.trim() : "";
      const turns = args?.turns;
      if (!report || !Number.isSafeInteger(turns) || turns <= 0) {
        return errorResult("INVALID_CONTINUE", "Provide a handoff report and a positive whole number of turns.");
      }
      // The host ticket commits the allowance only after compaction lands.
      // An accepted plan is not a successful compaction.
      return await compact({ report, turns });
    }
    return errorResult("UNKNOWN_CONTROL", "Unknown Steward control.");
  } catch (error) {
    return ticketError(error);
  }
}
