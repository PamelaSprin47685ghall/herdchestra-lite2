import { RETURN_OATH_KEY, RETURN_OATH_VALUE, RETURN_OATH_CONTINUE } from "../station/domain/handoff.mjs";
import { executeStewardControl } from "./controls.mjs";
import { stewardFlight } from "./flight.mjs";
import { forkTicket, returnTicket } from "../tools/tickets.mjs";
import { errorResult } from "../tools/results.mjs";

/** Reuse the host's fork and rewind tickets without exposing its old protocol. */
export function stewardControlTicket(station, name, args, { callId, ctx, signal, frameId }) {
  const flight = station.stewardFlight ??= stewardFlight();
  const worker = station.forkOwnerId() !== null;
  const facade = { ...flight, role: () => (worker ? "worker" : "steward") };
  if (!worker && name === "todo") {
    const reports = station.stewardDrain();
    if (reports) return { content: [{ type: "text", text: reports }], details: { result: { ready: true, reports } } };
  }
  return executeStewardControl(name, args, facade, {
    dispatch: async ({ task, name: label, targets }) => {
      const ledger = station.forkLedgerPort();
      if (!ledger) return errorResult("FORK_LEDGER_UNAVAILABLE", "Cannot start a worker without a ledger.");
      const base = (typeof label === "string" ? label : "job").replace(/[^a-zA-Z0-9]/g, "").slice(0, 27);
      const path = `/reviewer.job${base}-${ledger.seq + 1}`;
      const reply = await forkTicket(station, callId, { forks: [{
        path, occam: task, invariant: "Return concise evidence; do not delegate.",
        profession: "You are a worker. Finish the assigned task and report the result.",
        targets, n: 8,
        budget: { read: 8, write: 8, edit: 8, bash: 8 },
      }] }, ctx, {}, frameId);
      // Avoid copying internal path information to the next dispatch.
      const result = reply?.details?.result;
      if (!result || !Array.isArray(result.started)) return reply;
      if (result.started.length === 0) {
        return errorResult("DISPATCH_FAILED", result.failed?.[0]?.error ?? "No worker started.");
      }
      return { ...reply, details: { ...reply.details, result: { started: true } } };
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
