// Station gatekeepers: synchronous external-event entries. Each function
// translates one host event into state transitions and, at the tail, a ticket
// call through the station's injected capability bundle.

import {
	forkOf,
	RUNNING,
	truncateForHostBoundary,
} from "../scope/index.mjs";
import { childReturnNudge, takeReturnNudge } from "../scope/return-nudge.mjs";
import { abandonDescendants } from "../scope/ledger-brackets.mjs";
import { notifyWaiters } from "../scope/fork-registry.mjs";
import { injectSystemPrompt } from "../prompts/inject.mjs";
import { mergeFeatures, parseGoalCommand, parseHerdCommand } from "../features/herd/features.mjs";
import { READ_ONLY_SUBAGENT } from "../core/policy.mjs";
import { blockFeedback, continueFeedback } from "../tools/results.mjs";
import { forkRegistryOf } from "./ports-contract.mjs";
import {
	clearPendingRootRewind,
	pendingRootRewindPlan,
	syncRootUserPrompts,
} from "./handoff-state.mjs";
import { insideScopeNudge, rootReturnNudge, stopNudge } from "./texts.mjs";
import { toolCalls } from "../transcript/index.mjs";
import { nativeStewardBoundary } from "../steward/transcript.mjs";

/** The branch's own fork id, or null at the root. */
function ownerIdOf(station) {
	return station.forkOwnerId?.() ?? null;
}

/**
 * Record one gate failure in the diagnostics ring.
 *
 * A real station owns `noteError`; a host double or a test stub may expose only
 * `lastError`. Both must land in the ring, because a swallowed message-event
 * failure is exactly the silence `herd-diag` exists to break.
 */
function noteFailure(station, error) {
	if (typeof station?.noteError === "function") {
		station.noteError("gates", error);
		return;
	}
	if (station) station.lastError = String(error?.message ?? error);
	(station?.host?.report?.record ?? station?.host?.record)?.("gates", error);
}

function onAssistantMessage(station, message, ctx) {
	if (station.policy(ctx) === READ_ONLY_SUBAGENT) return undefined;
	try {
		// An idle scope must still offer its latest closed turn to a fork, so
		// the leaf advances at boundary events instead of waiting for the next
		// prepareRequest. `closedLeafId` skips pending tool frames; a half-open
		// turn is never exposed.
		station.noteSnapshotLeaf?.(ctx);
		station.recordFirstToolFrame?.(toolCalls(message)[0]?.id, { authoritative: true });
		station.onUsageMessage(message, ctx);
		// A js call carries its own accounting in `finishJsCall`; the message
		// event only updates usage and asks whether this turn ended without
		// the move the current mode requires.
		station.maybeNudge(message, ctx);
	} catch (error) {
		noteFailure(station, error);
	}
	return undefined;
}

function onMessageEnd(station, event, ctx) {
	if (event?.message?.role !== "assistant") return undefined;
	if (station.policy(ctx) === READ_ONLY_SUBAGENT) return undefined;
	try {
		station.noteSnapshotLeaf?.(ctx);
		station.recordFirstToolFrame?.(toolCalls(event.message)[0]?.id, { authoritative: true });
		station.onUsageMessage(event.message, ctx);
		station.maybeNudge(event.message, ctx);
	} catch (error) {
		noteFailure(station, error);
	}
	return undefined;
}

function managesRequest(station, ctx) {
	return station.policy(ctx) !== READ_ONLY_SUBAGENT;
}

/**
 * A committed receipt is still current when its `capSig` matches the
 * projection this request would print. The signature hashes the mode, the
 * queued request id, the tool names and the whole printed `state`, so it
 * changes whenever a probe byte would change — `remaining` included.
 */
function receiptMatches(station, message, ctx, options = null) {
	if (message?.herdSkill !== true) return false;
	if (typeof message.capSig !== "string" || message.capSig === "") return false;
	return message.capSig === station.capSignature(ctx, options);
}

function prepareRequest(station, ctx, previous, history) {
	if (!managesRequest(station, ctx)) return null;
	if (station.stewardEnabled && !station.stewardEngaged()) {
		return nativeStewardBoundary(history?.prefix ?? station.contextMessages());
	}
	// Commit every transition before dispatching. `restoreScopedModel` detaches
	// a ticket, and its synchronous prefix must observe a fully prepared
	// request, not a half-updated state.
	const contextMessages = station.contextMessages();
	station.noteHostBoundary(contextMessages);
	const hasPending = Array.isArray(history?.pending) && history.pending.length > 0;
	const live = history
		? [...(history.prefix ?? []), ...(history.pending ?? [])]
		: contextMessages;
	if (ownerIdOf(station) === null) {
		syncRootUserPrompts(station, live);
	}
	const projectionOptions = hasPending ? { messages: live } : null;
	station.observeActualModel(ctx);
	station.noteSnapshotLeaf?.(ctx);
	const restore = station.tickets?.restoreScopedModel;
	const req = restore && station.state.modelRecovery && station.takePendingModelSwitch(ctx);
	const receipt = (message) => {
		if (receiptMatches(station, message, ctx, projectionOptions)) {
			station.freezeTurnProjection?.(station.projectionFor(ctx, projectionOptions));
			return message;
		}
		return station.skillReceipt(ctx, projectionOptions);
	};
	// `skillReceipt` builds the receipt synchronously before dispatch; when a
	// committed receipt still matches, freeze the current projection as well so
	// `beginJsCall` keeps the exact `{ mode, tools, signature }` the probe shows.
	const next = req
		? null
		: receiptMatches(station, previous, ctx, projectionOptions)
			? (station.freezeTurnProjection?.(station.projectionFor(ctx, projectionOptions)), previous)
			: station.skillReceipt(ctx, projectionOptions);
	// Tail position: the restore ticket.
	if (req) return restore(station, ctx, req, previous, receipt);
	return next;
}

function onContext(station, messages, ctx) {
	const original = Array.isArray(messages) ? messages : [];
	// The host applies whatever this handler returns as the outbound list. A
	// thrown error is swallowed by the extension runner, so both a refusal and
	// a failed projection return the original list unchanged instead of an
	// undefined outbound request.
	try {
		if (!managesRequest(station, ctx)) return { messages: original };
		if (station.stewardEnabled && !station.stewardEngaged()) {
			return { messages: station.nativeStewardContext(original) };
		}
		return station.transformContext(original, ctx);
	} catch (error) {
		station.noteError("context", error);
		return { messages: original };
	}
}

/**
 * Cancel open descendants from one owner down.
 *
 * Esc ends the whole branch, not only the station that saw it. The ledger
 * closes each descendant before the live agent is stopped, so the reason the
 * parent reads is the cancellation and not a prompt that resolved with
 * "aborted". Running ids go to the host through the abort port because only
 * the wiring holds a session handle; the ledger stays the source of truth.
 */
const CANCELLED_BY_PARENT = "cancelled by the parent scope";

export function cancelDescendants(station, reason = CANCELLED_BY_PARENT) {
	return cancelTree(station, ownerIdOf(station) ?? "root", reason);
}

/**
 * Cancel the conversation's whole open fork tree, independent of which
 * station received the user's abort. USER_ABORT is a decision about the
 * branch, not about the agent whose host happened to observe it.
 */
export function cancelTree(station, rootOwnerId = "root", reason = CANCELLED_BY_PARENT) {
	const ledger =
		station.forkLedgerPort?.() ?? null;
	if (!ledger || typeof ledger !== "object") {
		return { abandonedIds: [], runningIds: [] };
	}
	const { abandonedIds, runningIds, liveIds } = abandonDescendants(ledger, rootOwnerId, reason);
	if (abandonedIds.length === 0 && runningIds.length === 0 && liveIds.length === 0) {
		return { abandonedIds, runningIds };
	}
	const registry = forkRegistryOf(station);
	if (registry) {
		// A join parked anywhere in this tree wakes now: its child is gone, so
		// waiting for a return that will never come is a deadlock.
		notifyWaiters(registry);
	}
	// `persistLedger` is the station's own seam: a child's identity points it
	// at the root branch, and a bare station falls back to its own persist.
	if (typeof station.persistLedger === "function") station.persistLedger();
	else if (typeof station.persist === "function") station.persist();
	// Tail position: every state commit above lands before the agents stop.
	// The first two lists describe what the ledger did; the third names every
	// descendant that may still own a live agent — running, returned, or
	// joined — because Esc stops the branch, not only the closed records.
	if (liveIds.length > 0 && typeof station.abortChildrenPort === "function") {
		station.abortChildrenPort(runningIds, abandonedIds, liveIds);
	}
	return { abandonedIds, runningIds };
}

/**
 * Post-loop gate for Root rewinds.
 *
 * When Root called `scope_return` and scheduled a rewind (`pendingRewind`),
 * `stopAfterScopeReturn` ended the loop cleanly via `TERMINAL_RESULT`. Here at
 * `agent_end`, the loop is idle, so the station commits nothing destructive
 * itself and tail-dispatches the host `rewindRoot` ticket (which settles
 * persistence, calls `station.commitRootRewind(ctx, plan)` synchronously, and
 * prompts the reborn Root).
 *
 * USER_ABORT never enters here: Esc enters only through `onUserAbort`.
 */
function onAgentEnd(station, ctx, event = null) {
	// The loop is idle at agent_end: every committed frame is closed, so this
	// is the last chance to advance the snapshot leaf before the scope parks.
	// Child stations return early below, but their leaf matters the most.
	try {
		station.noteSnapshotLeaf?.(ctx);
	} catch (error) {
		noteFailure(station, error);
	}
	// Ignore pauses where the host itself is continuing the turn (retry,
	// compaction continuation, session_stop). When the host paused only because
	// async work is pending (`awaitingAsyncWork: true` — including our rewind
	// run-hold job or live forked children during a small rewind), the old turn
	// has yielded and the root rewind handoff must proceed.
	if (event?.willContinue === true && event?.awaitingAsyncWork !== true) return undefined;
	if (ownerIdOf(station) !== null) return undefined;
  	const plan = pendingRootRewindPlan(station);
  	if (!plan) {
  		// No rewind owns this beat: record the official fallback's activity so a
  		// silent continuation releases the herd session instead of parking it.
  		if (
  			event?.aborted !== true &&
  			(event?.willContinue !== true || event?.awaitingAsyncWork === true)
  		) {
  			station.noteFallbackAgentEnd?.(event?.messages);
  		}
  		return undefined;
  	}
	// Prevent double-dispatch if two agent_end notifications arrive before the
	// ticket commits and clears `pendingRewind`.
	if (station.isRootRewindBusy(plan)) return undefined;
	// The host ticket is a required capability: a station without it was not built
	// by the composition root, so there is no synchronous second path to keep in
	// step. A miss is a wiring bug and is recorded, not papered over.
	const rewindRoot = station.tickets?.rewindRoot;
	if (typeof rewindRoot !== "function") {
		station.noteFailure?.("handoff", new Error("rewindRoot ticket unavailable"), {
			phase: "rewind-dispatch",
		});
		return undefined;
	}
	station.armRootRewind(plan);
	// Tail position: detach the async rewind ticket with catch-all diagnostics.
	station.dispatchFireAndForget("handoff", () => rewindRoot(station, ctx, plan));
	return undefined;
}

function onSessionStop(station, ctx, evidence = null) {
	// A stopped scope may never prepare another request; advance the snapshot
	// leaf here or a fork under it inherits a stale, one-turn-old context.
	try {
		station.noteSnapshotLeaf?.(ctx);
	} catch (error) {
		noteFailure(station, error);
	}
	// Host stop evidence never proves USER_ABORT. An errored turn and an
	// aborted turn leave children alive and bypass stop nudges.
	if (evidence?.signal?.aborted || evidence?.reason === "error" || evidence?.reason === "aborted") {
		return undefined;
	}
	// A Root rewind just finished or is in flight on this turn: do not nudge
	// against the turn that is being replaced.
	if (station.consumeRewoundTurn()) return undefined;
	if (ownerIdOf(station) === null && station.state?.relay?.pendingRewind) {
		return undefined;
	}
  	const projection = station.projectionFor(ctx);
  	const unreceived = projection.state?.unreceived ?? 0;
  	// The host may report the official goal's own facts with the stop; otherwise
  	// the mirror this station keeps is the answer.
  	const officialActive =
  		typeof evidence?.officialGoalActive === "boolean"
  			? evidence.officialGoalActive
  			: station.officialGoalActive === true;
  	const continuationPrompt =
  		typeof evidence?.officialContinuationPrompt === "string" &&
  		evidence.officialContinuationPrompt.trim() !== ""
  			? evidence.officialContinuationPrompt
  			: null;
	const ledger = station.forkLedgerPort?.() ?? null;
	const ownerId = ownerIdOf(station);
	// A hard mode has exactly one legal move. Stopping without it is a missed
	// turn, so the steer names that move and nothing else.
	if (projection.mode === "ABANDONED") {
		if (ownerId !== null && ledger) {
			const self = forkOf(ledger, ownerId);
			if (!self || self.status !== RUNNING || !takeReturnNudge(self)) {
				return undefined;
			}
		}
		return continueFeedback(
			stopNudge("ABANDONED", {
				abandoned: projection.state?.abandoned,
			}),
		);
	}
	if (projection.mode === "CONTEXT_LIMIT") {
		if (ownerId !== null && ledger) {
			const self = forkOf(ledger, ownerId);
			if (!self || self.status !== RUNNING || !takeReturnNudge(self)) {
				return undefined;
			}
		} else if (
			ownerId === null &&
			unreceived > 0 &&
			typeof station.host?.session?.canRewindRoot === "function" &&
			station.host.session.canRewindRoot(ctx) === false
		) {
			return undefined;
		}
		return continueFeedback(
			stopNudge(projection.mode, { unreceived }),
		);
	}
  	if (projection.mode === "FINAL_ANSWER") {
  		// The herd seal ended. When the official goal is still active, hand the
  		// work to it instead of parking a tool-less FINAL_ANSWER turn: herd clears
  		// `canStop` and stops steering until the official goal finishes.
  		if (station.state?.relay?.goal === true && officialActive === true) {
  			if (continuationPrompt !== null) {
  				const cursor = Array.isArray(evidence?.messages)
  					? evidence.messages.length
  					: 0;
  				station.enterGoalFallback({ selfDriven: true, messageCursor: cursor });
  				return blockFeedback(continuationPrompt);
  			}
  			station.enterGoalFallback({ selfDriven: false });
  			return undefined;
  		}
  		station.endGoalSession?.();
  		return undefined;
  	}
	// Unreceived subscopes (running or ready) outrank every other stop rule,
	// for both Root (even outside a goal session) and subscope scopes.
	if (unreceived > 0) {
		return continueFeedback(insideScopeNudge(unreceived));
	}
	// Subscope natural stop backstop: nudge to call `scope_return` while
	// the bracket is still RUNNING and its shared allowance remains.
	if (ownerId !== null && ledger) {
		const self = forkOf(ledger, ownerId);
		if (self && self.status === RUNNING && takeReturnNudge(self)) {
			return continueFeedback(childReturnNudge());
		}
		return undefined;
	}
	// Root natural stop: allowed outside a goal session, or after a sealed
	// `scope_return` (`canStop === true`). Otherwise nudge to call
	// `scope_return`.
  	if (station.state?.relay?.goal !== true) return undefined;
  	// Phase 2 belongs to the official goal: the herd return nudge would pull a
  	// goal continuation into `scope_return` and fight the fallback engine.
  	if (station.state?.relay?.goalFallback === true) {
  		// A self-driven fallback blocks the stop itself, extending the work past
  		// omp's own continuation cap; an empty or repeated beat releases the
  		// session inside `stepSelfDrivenFallbackStop`.
  		if (station.selfDrivenFallback === true) {
  			const nextPrompt = station.stepSelfDrivenFallbackStop({
  				officialGoalActive: officialActive,
  				continuationPrompt,
  				messages: evidence?.messages,
  			});
  			return nextPrompt ? blockFeedback(nextPrompt) : undefined;
  		}
  		return undefined;
  	}
  	if (station.state?.relay?.canStop === true) return undefined;
  	return continueFeedback(rootReturnNudge());
}

  function onSessionSwitch(station, event, ctx) {
  	if (station.policy(ctx) === READ_ONLY_SUBAGENT) return;
    	clearPendingRootRewind(station);
    	station.resetTurnTerminated?.();
    	station.resetTurnProjection?.();
	station.resetStewardGuide?.();
    	// The destination session restores its own modes; this process's mirror is
  	// stale until the host reports the new state.
  	station.resetGoalFallbackState?.();
  	station.syncOfficialGoalState(null, false);
	const reason = event?.reason ?? event?.handoffReason;
	if (reason !== "handoff" && event?.handoff !== true) return;
	truncateForHostBoundary(station.state);
	station.resetDirectoryBaseline?.();
	station.resetUsageWatermark();
	station.persist();
}

function onSessionCompact(station, ctx) {
	if (station.policy(ctx) === READ_ONLY_SUBAGENT) return;
  	clearPendingRootRewind(station);
  	station.resetTurnTerminated?.();
  	station.resetTurnProjection?.();
	station.resetStewardGuide?.();
  	truncateForHostBoundary(station.state);
	station.markHostBoundaryCurrent(station.contextMessages());
	station.resetDirectoryBaseline?.();
	station.resetUsageWatermark();
	station.persist();
	const restore = station.tickets?.restoreScopedModel;
	const req = restore && station.state.modelRecovery && station.takePendingModelSwitch(ctx);
	if (req) return restore(station, ctx, req);
}

function onBeforeAgentStart(station, event, ctx) {
	const policy = station.policy(ctx);
	// No mode or scope argument: the managed block is the same bytes for an
	// owner and a forked scope, so an inherited prompt comes back untouched and
	// the host keeps the provider cache key it handed to the branch.
	//
	// The tool declarations are compiled once from the confiscated tools' own
	// JSON schemas and cached by name set inside `injectSystemPrompt`, so a
	// long session does not rebuild them and the prefix stays byte-identical.
	const specs =
		typeof station.host?.tools?.listSpecs === "function"
			? station.host.tools.listSpecs(ctx) ?? []
			: [];
	const prompt = injectSystemPrompt(event?.systemPrompt, {
		toolSpecs: specs,
		steward14: station.stewardEnabled === true,
	});
	const promptChanged = prompt !== event?.systemPrompt;
	const result = promptChanged ? { systemPrompt: prompt } : undefined;
	if (policy === READ_ONLY_SUBAGENT) return result;
	station.consumeRewoundTurn?.();
	station.resetTurnTerminated?.();
	station.resetTurnProjection?.();
	const contextMessages = station.contextMessages();
	// The host selects the provider model before it calls the context hook.
	station.noteHostBoundary(contextMessages);
	if (ownerIdOf(station) === null) {
		syncRootUserPrompts(station, contextMessages);
	}
	station.observeActualModel(ctx);
	const restore = station.tickets?.restoreScopedModel;
	const req = restore && station.state.modelRecovery && station.takePendingModelSwitch(ctx);
	// Tail position: every state commit above lands before the restore dispatch.
	if (req) return restore(station, ctx, req, result);
	return result;
}

function onHerdCommand(station, args) {
	if (station.portTable?.herd !== "on") {
		return { ok: false, code: "HERD_UNAVAILABLE", message: "/herd is disabled by HERD_HERD=off" };
	}
	if (!station.state.features) station.state.features = mergeFeatures({}, {});
	const parsed = parseHerdCommand(args, station.state.features);
	if (parsed.kind === "refuse") return { ok: false, ...parsed };
	if (parsed.kind === "set") {
		station.state.features[parsed.feature] = parsed.state;
		station.persist();
		if (parsed.text) station.deliverUserMessage(parsed.text);
	}
	return { ok: true, ...parsed };
}

/**
 * `/herd-goal <instruction>`: open one goal session and immediately run it.
 *
 * A goal session is a Shift, not Caps Lock: the flag lives in `relay.goal`,
 * stays on across interrupted turns, and is released by a bare `/herd-goal` or
 * by the sealed delivery. Every state change lands before the tail dispatch, so
 * the ticket's synchronous prefix never sees a half-updated relay.
 */
  function onGoalCommand(station, args, ctx = null, options = {}) {
  	if (station.portTable?.herd !== "on") {
  		return {
  			ok: false,
  			code: "HERD_UNAVAILABLE",
  			message: "/herd-goal is disabled by HERD_HERD=off",
  		};
  	}
  	const parsed = parseGoalCommand(args);
  	if (parsed.kind === "off") {
  		const relay = station.state?.relay;
  		const open = relay?.goal === true || relay?.goalFallback === true;
  		if (!open) {
  			return { ok: true, kind: "off", goal: false, message: "goal mode is already off" };
  		}
  		const epoch = station.nextGoalEpoch();
  		station.syncOfficialGoalState(null, false);
  		station.endGoalSession();
		// Tail position: the host ticket drops the official goal, if it exists.
		const offTicket = station.goalSessionTicketOrNull?.() ?? null;
		if (offTicket) return offTicket(ctx, { kind: "off", epoch });
		return { ok: true, kind: "off", goal: false, message: "goal mode off" };
  	}
	const goalTicket = station.goalSessionTicketOrNull?.() ?? null;
	if (goalTicket) {
		// Nothing is committed until the official `/goal` accepted the objective.
		// The ticket calls `commitGoalSession` with the epoch handed out here.
		const epoch = station.nextGoalEpoch();
		return goalTicket(ctx, {
			kind: "goal",
			text: parsed.text,
			epoch,
			...(options?.skipPrompt === true ? { skipPrompt: true } : {}),
		});
	}
  	// A harness without the host ticket keeps the historical plain-message path.
  	station.syncOfficialGoalState(null, false);
  	const relay = station.ensureGoalRelay();
  	relay.goal = true;
  	relay.canStop = false;
  	relay.goalFallback = false;
  	station.persist();
  	station.deliverUserMessage(parsed.text);
  	return {
  		ok: true,
  		kind: "goal",
  		text: parsed.text,
  		message: "goal started (auto-exits on delivery)",
  	};
  }

export {
	onAssistantMessage,
	onMessageEnd,
	onHerdCommand,
	onGoalCommand,
	prepareRequest,
	onContext,
	onAgentEnd,
	onSessionStop,
	onSessionSwitch,
	onSessionCompact,
	onBeforeAgentStart,
};
