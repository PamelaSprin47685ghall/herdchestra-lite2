/**
 * Async tickets: the only place `await` is allowed.
 *
 * Each ticket carries one complete async flow and returns a Promise. Stations
 * (SessionStation) stay synchronous; they call these through the injected
 * `tickets` capability bundle or through the js runtime's core-tool table.
 * Tickets call station sync methods for every state transition and never hold
 * shared state of their own.
 */

import { errorResult, textResult } from "./results.mjs";
import { isSoftAbort } from "./beat.mjs";
import { admitJoin, levelKeyOf, ownerIdOf } from "../station/fork-reads.mjs";
import { loadDoc } from "../prompts/index.mjs";
import { notifyWaiters } from "../scope/fork-registry.mjs";
import { forkOf } from "../scope/ledger-charge.mjs";
import { openChildren } from "../scope/ledger-brackets.mjs";
import { waitForReady } from "./join-wait.mjs";
import { allowsReviewerWait, reviewerAsyncJoinResult } from "../station/join-controls.mjs";
import { forkRegistryOf } from "../station/ports-contract.mjs";
import { processedOf } from "../station/domain/tool-call-ledger.mjs";

const errors = loadDoc("errors");

export { TOOL_INTERRUPT_ABORT_REASON } from "./beat.mjs";

const broadcasts = new WeakMap();

export async function broadcastTicket(station, toolCallId, params, ctx, _signal = null, _host = {}, _frameId = null) {
	const processed = processedOf(station);
	const cached = processed?.handledFor(toolCallId);
	if (cached) return cached;
	const admission =
		typeof station?.admittedProjection === "function"
			? station.admittedProjection(ctx)
			: typeof station?.peekProjection === "function"
				? station.peekProjection(ctx)
				: null;
	if (admission && !admission.tools.includes("scope_broadcast")) {
		return errorResult("TOOL_UNAVAILABLE", "scope_broadcast is not available in this mode.");
	}
	if (station.isTurnTerminated?.()) return errorResult("TURN_TERMINATED", "Turn already terminated by scope_return.");
	const assumption = typeof params === "string" ? params : params?.assumption;
	if (typeof assumption !== "string" || assumption.trim() === "") {
		return errorResult("BROADCAST_INVALID", "A non-empty assumption is required.");
	}
	if (typeof station.forkBroadcaster !== "function") {
		return errorResult("BROADCAST_UNAVAILABLE", "Broadcast delivery is unavailable.");
	}
	let pending = broadcasts.get(station);
	if (!pending) { pending = new Map(); broadcasts.set(station, pending); }
	if (pending.has(toolCallId)) return pending.get(toolCallId);
	const ledger = station.forkLedgerPort?.();
	const ownerId = station.forkOwnerId?.();
	const sender = ownerId ? (forkOf(ledger, ownerId)?.path ?? "/") : "/";
	const work = Promise.resolve().then(() => station.forkBroadcaster(sender, `[broadcast from ${sender}] ${assumption}`))
		.then((result) => textResult("scope_broadcast processed.", { result }))
		.catch((error) => errorResult("BROADCAST_INTERNAL_ERROR", String(error?.message ?? error)))
		.then((result) => {
			processed?.setHandled(toolCallId, result);
			processed?.markCall(toolCallId);
			try { station.persist?.(); } catch (error) { station.noteError?.("persist", error); }
			return result;
		});
	pending.set(toolCallId, work);
	try { return await work; } finally { pending.delete(toolCallId); }
}

/**
 * Open one or more subscopes. The station finishes every state transition before
 * this ticket is called, so the caller's receipt is already correct when the
 * host persists it.
 */
export async function forkTicket(station, toolCallId, params, ctx, host = {}, frameId = null) {
	let result;
	try {
		result = station.executeFork(toolCallId, params, ctx, frameId);
	} catch (error) {
		host?.report?.record?.("fork", error, {
			phase: "fork",
			toolCallId,
			stack: error?.stack,
		});
		return errorResult("FORK_INTERNAL_ERROR", String(error?.message ?? error));
	}
	const applyPending = station?.tickets?.applyPendingModelSwitch;
	if (typeof applyPending !== "function") return result;
	return await applyPending(station, ctx, result);
}

function shortCircuitedJoinResult() {
	return textResult(errors["join-short-circuited"], {
		code: "JOIN_SHORT_CIRCUITED",
		shortCircuited: true,
	});
}

/**
 * Receive one returning subscope (FIFO). The station takes a ready record in one
 * synchronous beat; when none is ready this ticket parks until one is.
 */
export async function joinTicket(station, toolCallId, params, ctx, signal = null, host = {}, frameId = null) {
	try {
		if (signal?.aborted) {
			if (isSoftAbort(signal.reason)) return shortCircuitedJoinResult();
			return errorResult("JOIN_INTERRUPTED", "The join was interrupted; the forked scopes keep running.");
		}
		const wait = station.forkWaitPort?.() ?? null;
		const first = station.executeJoin(toolCallId, params, ctx, frameId);
		if (first?.details?.code !== "NO_READY_CHILD") {
			if (first?.details?.result && first?.details?.code !== "JOIN_REVIEWER_ASYNC" && wait) {
				notifyWaiters?.(wait.registry);
			}
			return first;
		}
		if (!wait) return first;
		if (first?.details?.active === 0) {
			return errorResult(
				"NO_UNRECEIVED_WORK",
				errors["no-unreceived-work"],
				{ ownerId: ownerIdOf(station) },
			);
		}
		const waited = await (async () => {
			station.noteRootWait?.(1);
			try {
				return await waitForReady(wait.registry, wait.ledger, {
					ownerId: ownerIdOf(station),
					levelKey: levelKeyOf(station),
					signal,
					allowReviewerWait: allowsReviewerWait(params),
					admit: (record) => admitJoin(station, record),
				});
			} finally {
				station.noteRootWait?.(-1);
			}
		})();
		if (!waited.ok && waited.code === "JOIN_REVIEWER_ASYNC") {
			const ownerId = ownerIdOf(station);
			const waiting = wait.ledger
				? openChildren(wait.ledger, ownerId).map((id) => forkOf(wait.ledger, id))
				: [];
			return reviewerAsyncJoinResult({ ledger: wait.ledger, ownerId, waiting });
		}
		if (!waited.ok && waited.code === "JOIN_INTERRUPTED" && isSoftAbort(signal?.reason)) {
			// A queued user message short-circuits the join: no error, no receipt,
			// and the forked scopes keep running. The beat yields one macrotask so
			// the host's steer finishes enqueueing before the next model request.
			return shortCircuitedJoinResult();
		}
		if (!waited.ok) {
			return errorResult(waited.code, waited.reason, {
				blocked: waited.blocked ?? [],
			});
		}
		const taken = station.finalizeJoin(toolCallId, waited.fork, ctx, frameId);
		if (taken?.details?.result) notifyWaiters?.(wait.registry);
		return taken;
	} catch (error) {
		host?.report?.record?.("fork", error, { phase: "join", toolCallId, stack: error?.stack });
		return errorResult("JOIN_INTERNAL_ERROR", String(error?.message ?? error));
	}
}

/**
 * Interrupt any running scope at exact path `target` and force its next turn
 * into `ABANDONED` mode (only `scope_return` bound).
 */
export async function abandonTicket(station, toolCallId, params, ctx, _host = {}) {
	try {
		if (typeof station.executeAbandon !== "function") {
			return errorResult("ABANDON_UNAVAILABLE", "This station cannot abandon a scope.");
		}
		return station.executeAbandon(toolCallId, params, ctx);
	} catch (error) {
		return errorResult("ABANDON_INTERNAL_ERROR", String(error?.message ?? error));
	}
}

export async function returnTicket(station, toolCallId, params, ctx, _signal = null, _host = {}, frameId = null) {
	try {
		const result = station.executeReturn(toolCallId, params, ctx, frameId);
		const registry = forkRegistryOf(station);
		if (registry) notifyWaiters(registry);
		return result;
	} catch (error) {
		return errorResult("RETURN_INTERNAL_ERROR", String(error?.message ?? error));
	}
}
