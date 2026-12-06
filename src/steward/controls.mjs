import { errorResult, textResult } from "../tools/results.mjs";
import { stewardBudgetSchema, stewardBudgetTurns, stewardPath, stewardPathPattern } from "./budget.mjs";

export const stewardControls = Object.freeze({
  todo: {
    description: "Run an ordered Lite2 workflow stage (pipeline stages, not a task-type menu): 1) sync steward for thorough pre-branch reconnaissance until the full design, shared contracts, and disjoint files are ready to write; 2) async qa (report only) to author TDD RED tests alongside 3) sync devops executing GREEN; 4) sync devops to integrate once QA reports arrive.",
    parameters: {
      type: "object", additionalProperties: false, required: ["mode", "role", "task", "budget"],
      properties: {
        mode: { type: "string", enum: ["async", "sync"] },
        task: { type: "string", minLength: 1 },
        role: { type: "string", enum: ["steward", "qa", "devops"] },
        path: { type: "string", pattern: stewardPathPattern, maxLength: 240, description: "Sync Steward/DevOps: omit path entirely. Async QA: use a slash-prefixed job label like /parser/tests, not a filename (no .py or .go). Put test filenames in task." },
        budget: stewardBudgetSchema,
      },
    },
  },
  break: {
    description: "Exit the current scope. For QA, include a concise report (test paths, command, RED/pass status). From sync investigation, break only once the full design, contracts, and disjoint file map stand complete and ready to write—never push unfinished investigation into DevOps—then dispatch async QA TDD RED todo(s) before opening sync DevOps GREEN.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: { report: { type: "string" } },
    },
  },

});

export function isStewardControl(name) {
  return Object.hasOwn(stewardControls, name);
}

export function endsScopeTurn(name) {
  return name === "break" || name === "scope_return";
}

const noScope = () => errorResult("NO_SCOPE", "Enter a scope with todo first.");
const ticketError = error => errorResult("STEWARD_TICKET_FAILED", String(error?.message ?? error));

/** Same control flow for native tools and api.*. Only tickets await the host. */
export async function executeStewardControl(name, args, station, { dispatch, deliver }) {
  try {
    const role = station.role();
    const phase = station.status().phase;
    if (name === "todo") {
      if (role !== "steward" || phase !== "dispatch") {
        return errorResult("DISPATCH_OUTSIDE_ONLY", "Only the outer Steward may dispatch. Break out of this scope first.");
      }
      const task = typeof args?.task === "string" ? args.task.trim() : "";
      if (!task || !["sync", "async"].includes(args?.mode)) {
        return errorResult("INVALID_TODO", "Provide a task and choose async or sync.");
      }
      const turns = stewardBudgetTurns(args.budget);
      if (turns === undefined) return errorResult("INVALID_BUDGET", 'Use {kind:"turns",turns:N} or {kind:"unlimited"}.');
      if (args.mode === "sync") {
        if (!["steward", "devops"].includes(args.role) || args.path !== undefined) {
          return errorResult("INVALID_TODO", "For sync, use role steward or devops and delete the path key entirely. Do not retry with a different path.");
        }
        const phase = args.role === "devops" ? "develop" : "investigate";
        if (!station.investigate(phase)) return errorResult("SCOPE_BUSY", "Cannot start another scope.");
        station.setAllowance?.(turns);
        station.resetGuide?.();
        const text = phase === "develop"
          ? "Entered sync DevOps in this same session: every earlier read, grep, and tool result from Steward investigation above is STILL live in your context. Do NOT re-read unchanged files on turn 1 or repeat bare read calls; edit directly from the lines already in context, and read only specific omitted line ranges (path:start-end or :raw) when an earlier bare read folded a function body. Async QA reports wait until break."
          : "Entered sync Steward investigation in this same session (shared transcript prefix). Read target edit regions with explicit line ranges (path:start-end) or :raw—bare read on code files returns folded declarations only and leaves DevOps without exact edit anchors. Async reports wait until break.";
        return textResult(text, {
          result: { mode: "sync", role: args.role, sameSession: true },
        });
      }
      if (args.role !== "qa" || !stewardPath(args.path)) {
        return errorResult("INVALID_TODO", "For async QA, set path to a job label like /parser/tests, not a filename. Put the filename in task.");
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
      station.resetGuide?.();
      const report = typeof args?.report === "string" ? args.report.trim() : "";
      return textResult("Scope exited in this same session (all prior read/grep results remain in context). Open the next todo now.", {
        result: { mode: "dispatch", next: "Use todo for the next scope.", ...(report ? { report } : {}) },
      });
    }
    return errorResult("UNKNOWN_CONTROL", "Unknown Steward control.");
  } catch (error) {
    return ticketError(error);
  }
}
