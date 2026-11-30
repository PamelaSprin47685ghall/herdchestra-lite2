// Steer delivery: the one ticket whose whole body is a host call.

import { record } from "../diagnostics.mjs";

/** Send one agent steer and report host errors to the caller. */
export async function deliverAgentSteer(pi, text) {
	if (typeof pi?.sendUserMessage !== "function") throw new Error("Steer delivery is unavailable.");
	await pi.sendUserMessage(text, { deliverAs: "steer", attribution: "agent" });
}

export async function sendSteerTicket(pi, text) {
	if (!text) return;
	try {
		await pi?.sendUserMessage?.(text, { deliverAs: "steer", attribution: "agent" });
	} catch (error) {
		// Steer delivery stays best-effort: it never escapes as an unhandled
		// rejection. But a nudge the model never receives looks exactly like an
		// idle model, so the failure must leave a trace.
		record("tickets", error, { kind: "steer", chars: text.length });
	}
}
