import { RETURN_OATH_KEY, RETURN_OATH_VALUE, RETURN_OATH_CONTINUE } from "../station/domain/handoff.mjs";
import { executeStewardControl } from "./controls.mjs";
import { stewardFlight } from "./flight.mjs";
import { forkTicket, returnTicket } from "../tools/tickets.mjs";
import { errorResult } from "../tools/results.mjs";

/** Reuse the host's fork and rewind tickets without exposing its old protocol. */
export function stewardControlTicket(station, name, args, { callId, ctx, signal, frameId }) {
  if (name !== "todo" && station.stewardMode?.() === "native") {
    return errorResult("NO_SCOPE", "No Lite2 scope is active. Reply normally; only use todo if you need to opt in.");
  }
  const flight = station.stewardFlight ??= stewardFlight();
  const worker = station.forkOwnerId() !== null;
  const facade = {
    ...flight, role: () => (worker ? "worker" : "steward"),
    setAllowance(turns) {
      station.stewardAllowance.reset(turns);
      station.stewardPanhandle = false;
    },
  };
  if (!worker && name === "todo") {
    const reports = station.stewardDrain();
    if (reports) return { content: [{ type: "text", text: reports }], details: { result: { ready: true, reports } } };
  }
  return executeStewardControl(name, args, facade, {
    dispatch: async ({ task, path, turns }) => {
      const reply = await forkTicket(station, callId, { forks: [{
        path, occam: task, invariant: "Return concise evidence; do not delegate.",
        stewardTurns: turns,
      }] }, ctx, {}, frameId);
      // Return the public job label, not internal ledger ids or legacy receipts.
      const result = reply?.details?.result;
      if (!result || !Array.isArray(result.started)) return reply;
      if (result.started.length === 0) {
        return errorResult("DISPATCH_FAILED", result.failed?.[0]?.error ?? "No worker started.");
      }
      return { content: [{ type: "text", text: "QA started asynchronously: " + path }],
        details: { result: { started: true, path } } };
    },
    deliver: (report) => returnTicket(station, callId, {
      [RETURN_OATH_KEY]: RETURN_OATH_VALUE, dafny: report || "Work completed without a separate report.",
    }, ctx, signal, {}, frameId),
    compact: async ({ report, turns }) => {
      if (!station.stewardAllowance.stage(callId, turns)) {
        return errorResult("CONTINUE_PENDING", "A context compaction is already pending.");
      }
      const result = await returnTicket(station, callId, { [RETURN_OATH_KEY]: RETURN_OATH_CONTINUE, dafny: report }, ctx, signal, {}, frameId);
      if (result?.isError || result?.details?.stopLoop !== true) station.stewardAllowance.settle(callId, false);
      return result;
    },
  }).then(result => {
    if (!worker && name === "todo" && !result?.isError) station.stewardOptedIn = true;
    if (!worker && name === "break" && !result?.isError) {
      const reports = station.stewardDrain();
      if (reports) return {
        ...result, content: [...result.content, { type: "text", text: reports }],
        details: { ...result.details, result: { ...result.details?.result, reports } },
      };
    }
    return result;
  });
}
