import { errorResult, textResult } from "../tools/results.mjs";

export const stewardControls = Object.freeze({
  todo: {
    description: "Dispatch work. Async starts a worker; sync enters investigation in this same Steward session.",
    parameters: {
      type: "object", additionalProperties: false, required: ["mode", "task"],
      properties: {
        mode: { type: "string", enum: ["async", "sync"] },
        task: { type: "string", minLength: 1 },
        name: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,47}$" },
        targets: { type: "array", items: { type: "string" } },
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
      if (args.mode === "sync") {
        if (!station.investigate()) return errorResult("SCOPE_BUSY", "Cannot start another scope.");
        return textResult("Investigate in this session. Async reports wait until break.", {
          result: { mode: "sync", task },
        });
      }
      // The ticket must register before launching. The registration owns the
      // park race; there is no await between allocating the slot and launch.
      return await dispatch({ ...args, task });
    }

    if (role === "steward" && phase !== "investigate") return noScope();
    if (name === "break") {
      if (role === "worker") {
        const report = typeof args?.report === "string" ? args.report.trim() : "";
        return await deliver(report);
      }
      if (!station.breakInvestigation()) return noScope();
      return textResult("Investigation finished. Resume dispatch.", { result: { mode: "dispatch" } });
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
