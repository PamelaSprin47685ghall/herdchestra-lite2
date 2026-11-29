// Activation ticket bundle: bind host API capabilities for station injection.

import {
	applyPendingModelSwitch,
	goalSessionTicket,
	rewindRootTicket,
	restoreScopedModelTicket,
	sendSteerTicket,
	sendUserMessageTicket,
} from "../host/host-tickets.mjs";
import { record } from "../host/diagnostics.mjs";
import { sessionFor } from "../host/capture.mjs";

/**
 * Detach a fire-and-forget ticket at the dispatch boundary. The tickets also
 * catch internally; this keeps a future ticket that forgets from becoming an
 * unhandled rejection.
 */
function detach(start) {
	try {
		const result = start();
		if (result && typeof result.catch === "function") {
			result.catch((error) => record("tickets", error));
		}
		return result;
	} catch (error) {
		record("tickets", error);
		return undefined;
	}
}

export function buildTickets(pi, stationOf = null) {
	const stationFor = typeof stationOf === "function" ? stationOf : () => null;
	return Object.freeze({
		steer: (text, ctx, isChild) => {
			const session = sessionFor(ctx);
			const target = typeof session?.sendUserMessage === "function" ? session : isChild ? null : pi;
			if (typeof target?.sendUserMessage !== "function") return false;
			detach(() => sendSteerTicket(target, text));
			return true;
		},
		canSteer: typeof pi?.sendUserMessage === "function",
		prompt: (text) => detach(() => sendUserMessageTicket(pi, text)),
		canPrompt: typeof pi?.sendUserMessage === "function",
		// Returned, not detached: `onGoalCommand` hands this promise back to the
		// command handler, which awaits the official goal's verdict.
		goalSession: (ctx, spec) => goalSessionTicket(pi, ctx, spec, stationFor(ctx)),
		restoreScopedModel: restoreScopedModelTicket,
		rewindRoot: (station, ctx, plan) => rewindRootTicket(pi, station, ctx, plan),
		applyPendingModelSwitch: (station, ctx, result) =>
			applyPendingModelSwitch(pi, station, ctx, result),
	});
}
