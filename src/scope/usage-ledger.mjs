// Usage ledger: measured watermarks, birth baseline recovery, best-effort
// occupancy, cache rent, and 50% Zeno context-limit evaluation.
//
// A station owns scope and relay state. The measured usage facts are a
// different secret: the last provider payload, the live context watermark,
// and the per-model cache density. They change for different reasons and
// evolve on different evidence, so they live here instead of inside the
// station.
//
// This module is a plain synchronous domain object. It is not a station: no
// host event reaches it, it awaits nothing, and it holds no ticket table. The
// station owns one ledger and passes it the callbacks it cannot import
// without inverting a dependency.

import { modelCacheFor, touchModelCache } from "./state.mjs";
import { evaluateContextLimit, validBaseline, validContextWindow } from "./context-nudge.mjs";
import { messageChars, prefixChars, sliceChars } from "../transcript/index.mjs";
import { createHash } from "node:crypto";

const FALLBACK_TOKENS_PER_CHAR = 0.3;
const MIN_TOKENS_PER_CHAR = 0.15;
const MAX_TOKENS_PER_CHAR = 0.8;

const RESET_BOUNDARY_TYPES = new Set([
	"reset_boundary",
	"compaction",
	"branch_summary",
]);

function digestText(text) {
	return createHash("sha256").update(text).digest("hex");
}

// -- Message fingerprints -----------------------------------------------------

const MESSAGE_MEMO = new WeakMap();

function isMemoizableValue(value) {
	if (value === null || typeof value !== "object") return true;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null || proto === Array.prototype;
}

const MAX_SHAPE_DEPTH = 32;

function toJSONHazard(descriptor) {
	if (descriptor === undefined) return false;
	if (descriptor.get !== undefined || descriptor.set !== undefined) return true;
	return typeof descriptor.value === "function";
}

function inheritedToJSONHazard(value) {
	let proto = Object.getPrototypeOf(value);
	while (proto !== null) {
		if (toJSONHazard(Object.getOwnPropertyDescriptor(proto, "toJSON"))) return true;
		if (proto === Object.prototype) return false;
		proto = Object.getPrototypeOf(proto);
	}
	return false;
}

function buildShape(value, out, depth = 0) {
	if (value === null || typeof value !== "object") {
		out.push(value);
		return true;
	}
	if (depth > MAX_SHAPE_DEPTH) return false;
	if (!isMemoizableValue(value)) return false;
	const keys = Object.keys(value);
	const isArray = Array.isArray(value);
	for (let index = 0; index < keys.length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, keys[index]);
		if (descriptor === undefined) return false;
		if (descriptor.get !== undefined || descriptor.set !== undefined) return false;
	}
	if (toJSONHazard(Object.getOwnPropertyDescriptor(value, "toJSON"))) return false;
	if (inheritedToJSONHazard(value)) return false;
	out.push(value);
	if (isArray) {
		const ownCount = Object.getOwnPropertyNames(value).length;
		if (ownCount !== keys.length + 1) return false;
		out.push(value.length);
		out.push(ownCount);
	}
	out.push(keys);
	for (let index = 0; index < keys.length; index += 1) {
		if (!buildShape(value[keys[index]], out, depth + 1)) return false;
	}
	return true;
}

/** Walk `value` against a stored shape; -1 means the shape no longer holds. */
function matchShape(value, shape, cursor) {
	if (shape[cursor] !== value) return -1;
	cursor += 1;
	if (value === null || typeof value !== "object") return cursor;
	if (!isMemoizableValue(value)) return -1;
	if (inheritedToJSONHazard(value)) return -1;
	const isArray = Array.isArray(value);
	if (isArray) {
		if (value.length !== shape[cursor]) return -1;
		cursor += 1;
		if (Object.getOwnPropertyNames(value).length !== shape[cursor]) return -1;
		cursor += 1;
	} else if (Object.getOwnPropertyDescriptor(value, "toJSON") !== undefined) {
		return -1;
	}
	const keys = shape[cursor];
	cursor += 1;
	const own = Object.keys(value);
	if (own.length !== keys.length) return -1;
	for (let index = 0; index < own.length; index += 1) {
		if (own[index] !== keys[index]) return -1;
	}
	for (let index = 0; index < keys.length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, keys[index]);
		if (descriptor === undefined) return -1;
		if (descriptor.get !== undefined || descriptor.set !== undefined) return -1;
		cursor = matchShape(descriptor.value, shape, cursor);
		if (cursor < 0) return -1;
	}
	return cursor;
}

function fingerprintMessage(message) {
	const memo = message !== null && typeof message === "object"
		? MESSAGE_MEMO.get(message)
		: undefined;
	if (memo && matchShape(message, memo.shape, 0) === memo.shape.length) {
		return memo;
	}
	const shape = [];
	const memoizable = isMemoizableValue(message) && buildShape(message, shape);
	const entry = {
		hash: digestText(JSON.stringify(message) ?? "null"),
		shape: memoizable ? shape : null,
	};
	if (memoizable) MESSAGE_MEMO.set(message, entry);
	else if (message !== null && typeof message === "object") MESSAGE_MEMO.delete(message);
	return entry;
}

function headerSummary(header) {
	if (!header || !Array.isArray(header.tools) || header.systemPrompt === undefined) {
		return null;
	}
	const text = JSON.stringify(header);
	return { key: digestText(text), bytes: Buffer.byteLength(text, "utf8") };
}

function extendsMessages(previous, next) {
	if (!Array.isArray(previous) || !Array.isArray(next) || next.length < previous.length) return false;
	return previous.every((hash, index) => hash === next[index]);
}

function nonNegativeFinite(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function positiveFinite(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function userMessageText(message) {
	if (!message || message.role !== "user") return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const block of content) {
		if (block && block.type === "text") {
			out += `${out ? "\n" : ""}${String(block.text ?? "")}`;
		}
	}
	return out;
}

function isInContextPending(message) {
	if (!message || typeof message !== "object") return false;
	if (message.excludeFromContext === true) return false;
	if (
		message.role === "custom" &&
		message.customType !== "herd-relay-handoff" &&
		message.customType !== "fission.broadcast"
	) {
		return false;
	}
	return true;
}

function contextChars(messages) {
	let chars = 0;
	for (const message of Array.isArray(messages) ? messages : []) {
		if (!message || typeof message !== "object") continue;
		if (message.excludeFromContext === true) continue;
		chars += messageChars(message);
	}
	return chars;
}

function findChildOwnStart(branch, { originEntryId = null, scopeMarkers = [] } = {}) {
	let originAfter = -1;
	if (typeof originEntryId === "string" && originEntryId !== "") {
		for (let index = branch.length - 1; index >= 0; index -= 1) {
			if (branch[index]?.id === originEntryId) {
				originAfter = index + 1;
				break;
			}
		}
	}
	if (Array.isArray(scopeMarkers) && scopeMarkers.length > 0) {
		const floor = originAfter >= 0 ? originAfter : 0;
		for (let index = branch.length - 1; index >= floor; index -= 1) {
			const msg = branch[index]?.type === "message" ? branch[index].message : null;
			if (!msg || msg.role !== "user") continue;
			const text = userMessageText(msg).trimStart();
			if (scopeMarkers.some((marker) => text.startsWith(marker))) {
				return index;
			}
		}
	}
	return originAfter >= 0 ? originAfter : branch.length;
}

/**
 * Build one ledger.
 *
 * @param {object} options
 * @param {object} options.state Shared scope state.
 * @param {() => object[]} options.contextMessages Current transcript messages.
 * @param {() => void} options.persist Record the new state in the session.
 * @param {(domain: string, error: unknown) => void} options.noteError
 * @param {(message: object) => string|null} options.modelKeyOf
 * @param {(ctx: object) => object|null} options.actualModelOf
 */
export function createUsageLedger(options = {}) {
	const {
		state = {},
		contextMessages = () => [],
		persist = () => {},
		noteError = () => {},
		modelKeyOf = () => null,
		actualModelOf = () => null,
		usage,
		pricing,
		window: windowCapability,
	} = options;

	const entryUsage = usage?.entryUsage ?? ((entry) => {
		const msg = entry?.type === "message" ? entry.message : entry;
		return msg?.role === "assistant" && msg?.usage ? msg.usage : null;
	});
	const totalInput =
		usage?.totalInput ??
		((snap) =>
			nonNegativeFinite(snap?.input) +
			nonNegativeFinite(snap?.cacheRead) +
			nonNegativeFinite(snap?.cacheWrite));
	const usageSnapshot =
		usage?.usageSnapshot ??
		((raw) => ({
			input: nonNegativeFinite(raw?.input ?? raw?.input_tokens ?? raw?.inputTokens ?? raw?.prompt_tokens ?? raw?.promptTokens),
			cacheRead: nonNegativeFinite(raw?.cacheRead ?? raw?.cache_read_input_tokens),
			cacheWrite: nonNegativeFinite(raw?.cacheWrite ?? raw?.cache_creation_input_tokens),
			output: nonNegativeFinite(raw?.output ?? raw?.output_tokens ?? raw?.outputTokens ?? raw?.completion_tokens ?? raw?.completionTokens),
			cost: nonNegativeFinite(raw?.cost),
		}));
	const charsToTokens =
		pricing?.charsToTokens ?? ((chars, ratio) => Math.ceil(chars * ratio));

	const resolveWindow =
		typeof windowCapability === "function" ? windowCapability : () => null;

	function safeContextMessages() {
		try {
			const list = contextMessages();
			return Array.isArray(list) ? list : [];
		} catch {
			return [];
		}
	}

	function contextWindowOf(ctx = null) {
		try {
			return validContextWindow(resolveWindow(ctx));
		} catch {
			return null;
		}
	}

	function measuredInputOf(rawUsage) {
		if (!rawUsage || typeof rawUsage !== "object") return null;
		try {
			const snap = usageSnapshot(rawUsage);
			return positiveFinite(totalInput(snap));
		} catch {
			return null;
		}
	}

	const outputOnlyReceived = new WeakSet();

	const ledger = {
		// Measured usage watermark. Populated from live messages and restored
		// from the post-boundary branch tail so a session reload (-r) keeps it.
		lastTotalInput: null,
		lastOutputTokens: 0,
		lastMeasuredMessage: null,
		lastCtxModel: null,
		lastUsageModelKey: null,
		received: new WeakSet(),
		sentContext: null,
		contextRevision: 0,
		lastHeader: null,
		fixedHeaderKeys: new Map(),
		lastSample: null,
		slopeKeys: new Set(),
		// Birth occupancy for the 50% Zeno midpoint `(window - baseline) / 2 + baseline`.
		// Mirrors `state.contextBaselineTokens` so restarts cannot ratchet the
		// midpoint up; when absent on reload, `restoreFromBranch` recovers it
		// from the earliest valid post-boundary measurement on the branch.
		baselineTokens: validBaseline(state?.contextBaselineTokens),
		// True when `baselineTokens` is a tentative birth seed (for a freshly
		// forked or rewound child scope before its first provider-measured reply).
		// Replaced once by the scope's first real measured `tIn`, then locked.
		baselineSeeded: false,
		// Cached view of the latest context-limit verdict (kept in sync on
		// mutations; `isContextLimitArmed(ctx)` always evaluates live).
		contextNudge: false,
	};

	function setBaseline(value) {
		const valid = validBaseline(value);
		ledger.baselineTokens = valid;
		if (state && typeof state === "object") {
			state.contextBaselineTokens = valid;
		}
	}

	/** Observed token density, clamped to a safe band. */
	function tokensPerChar(messages) {
		const key = ledger.lastUsageModelKey;
		const cached = key ? modelCacheFor(state, key)?.tokensPerChar : null;
		if (Number.isFinite(cached) && cached > 0) return cached;
		const sample = ledger.lastSample;
		if (sample && Number.isFinite(sample.chars) && sample.chars > 0 && Number.isFinite(sample.totalInput) && sample.totalInput > 0) {
			const rate = sample.totalInput / sample.chars;
			if (Number.isFinite(rate) && rate > 0) {
				return Math.min(
					MAX_TOKENS_PER_CHAR,
					Math.max(MIN_TOKENS_PER_CHAR, rate),
				);
			}
		}
		void messages;
		return FALLBACK_TOKENS_PER_CHAR;
	}

	function tokensPerCharFor(key) {
		const cached = key ? modelCacheFor(state, key)?.tokensPerChar : null;
		if (Number.isFinite(cached) && cached > 0) return cached;
		return tokensPerChar();
	}

	function charEstimate(source, key = ledger.lastUsageModelKey) {
		const chars = contextChars(source);
		const tpc = tokensPerCharFor(key);
		const dialogueTokens = chars > 0 ? nonNegativeFinite(charsToTokens(chars, tpc)) : 0;
		const cached = modelCacheFor(state, key);
		const header = ledger.lastHeader;
		let fixed = 0;
		if (
			Number.isFinite(cached?.fixedOverheadTokens) &&
			cached.fixedOverheadTokens >= 0 &&
			(!header || ledger.fixedHeaderKeys.get(key) === header.key)
		) {
			fixed = cached.fixedOverheadTokens;
		} else if (header && Number.isFinite(header.bytes) && header.bytes > 0) {
			fixed = Math.ceil(header.bytes * FALLBACK_TOKENS_PER_CHAR);
		}
		return dialogueTokens > 0 ? fixed + dialogueTokens : 0;
	}

	/**
	 * Best-effort live occupancy of the current context window.
	 *
	 * - When a measured response exists (`lastTotalInput > 0`), starts from
	 *   `lastTotalInput + lastOutputTokens` and adds only genuinely pending
	 *   messages that arrived *after* that measured assistant message (never
	 *   double-counting the whole transcript when `.usage` is absent on `source`).
	 * - When `source` lacks `.usage` markers, takes `max(measured, charEstimate)`
	 *   so neither double-counting nor blind under-counting can happen.
	 * - When no measured response exists (e.g. cold restart with stripped usage,
	 *   freshly compacted session, or huge first user prompt), falls back to
	 *   character-based estimation from `source` (`0` for an empty transcript).
	 */
	function estimateOccupancy(messages, key = ledger.lastUsageModelKey) {
		const source = Array.isArray(messages) ? messages : safeContextMessages();
		const tpc = tokensPerCharFor(key);
		const baseInput = positiveFinite(ledger.lastTotalInput);

		if (baseInput !== null) {
			const measured = baseInput + nonNegativeFinite(ledger.lastOutputTokens);
			let usageIndex = -1;
			let exactRefMatch = false;
			for (let index = 0; index < source.length; index += 1) {
				const item = source[index];
				if (ledger.lastMeasuredMessage !== null && item === ledger.lastMeasuredMessage) {
					usageIndex = index;
					exactRefMatch = true;
				} else if (!exactRefMatch && item?.role === "assistant" && measuredInputOf(item.usage) !== null) {
					usageIndex = index;
				}
			}

			if (usageIndex >= 0) {
				const matchedInput = exactRefMatch
					? baseInput
					: measuredInputOf(source[usageIndex]?.usage);
				if (exactRefMatch || (matchedInput !== null && matchedInput >= baseInput)) {
					let pendingChars = 0;
					for (let index = usageIndex + 1; index < source.length; index += 1) {
						if (!isInContextPending(source[index])) continue;
						pendingChars += messageChars(source[index]);
					}
					return measured + nonNegativeFinite(charsToTokens(pendingChars, tpc));
				}
				return measured;
			}

			return Math.max(measured, charEstimate(source, key));
		}

		return charEstimate(source, key);
	}

	/**
	 * Live context-limit status against the 50% Zeno midpoint between this
	 * scope's birth baseline and the active model's window.
	 *
	 * Always recomputed live — never trapped by a stale cached boolean after a
	 * model switch or restart.
	 */
	function contextStatus(ctx = null, messages = null) {
		const occupancy = estimateOccupancy(messages, ledger.lastUsageModelKey);
		const verdict = evaluateContextLimit({
			occupancy,
			baseline: ledger.baselineTokens,
			window: contextWindowOf(ctx),
		});
		ledger.contextNudge = verdict.armed;
		return verdict;
	}

	function isContextLimitArmed(ctx = null, messages = null) {
		return contextStatus(ctx, messages).armed;
	}

	function refreshContextNudge(ctx = null) {
		return isContextLimitArmed(ctx);
	}

	/** Record one prepared request without retaining its message bodies. */
	function noteSentContext(input) {
		ledger.sentContext = null;
		ledger.lastHeader = null;
		const payload = Array.isArray(input) ? { messages: input } : (input ?? {});
		const { key = null, messages, frontier, header } = payload;
		const source = Array.isArray(messages) ? messages : [];
		const head = headerSummary(header);
		ledger.lastHeader = head;
		const chars = sliceChars(source);
		const messageHashes = source.map((message) => fingerprintMessage(message).hash);
		ledger.sentContext = {
			key,
			chars,
			frontier: Number.isInteger(frontier) ? frontier : source.length,
			revision: ledger.contextRevision,
			epoch: state.epoch ?? 0,
			headerKey: head?.key ?? null,
			messageHashes,
		};
	}

	/**
	 * Recover both the latest watermark and the birth baseline from the
	 * persisted branch segment after the most recent context-reset boundary.
	 *
	 * - Stops at `reset_boundary`, `compaction`, and `branch_summary` so
	 *   pre-compaction usage never leaks into a reborn session on restart.
	 * - Skips zero-usage and corrupted usage entries.
	 * - Recovers `baselineTokens` from persisted `state.contextBaselineTokens`,
	 *   or (when missing/corrupted) from the *earliest* valid post-boundary
	 *   measurement on the branch, and clamps it to `<= latest.tIn` so a stale
	 *   pre-compaction baseline can never ratchet the midpoint above reality.
	 */
	function restoreFromBranch(manager) {
		try {
			const branch = manager?.getBranch?.();
			if (!Array.isArray(branch)) return;
			let latest = null;
			let minInput = null;
			for (let index = branch.length - 1; index >= 0; index -= 1) {
				const entry = branch[index];
				if (RESET_BOUNDARY_TYPES.has(entry?.type)) break;
				const rawUsage = entryUsage(entry);
				if (!rawUsage) continue;
				const snap = usageSnapshot(rawUsage);
				const tIn = positiveFinite(totalInput(snap));
				if (tIn === null) continue;
				if (latest === null) {
					latest = { entry, snap, tIn };
				}
				minInput = minInput === null ? tIn : Math.min(minInput, tIn);
			}
			if (latest === null) {
				// No post-boundary measurement exists: clear any stale baseline from
				// before a compaction/reset so a reborn session starts fresh.
				setBaseline(null);
				refreshContextNudge();
				return;
			}
			ledger.lastTotalInput = latest.tIn;
			ledger.lastUsageModelKey = modelKeyOf(latest.entry?.message ?? latest.entry) || null;
			ledger.lastOutputTokens = nonNegativeFinite(latest.snap.output);
			ledger.lastMeasuredMessage = latest.entry?.message ?? null;

			const persisted = validBaseline(ledger.baselineTokens) ?? validBaseline(state?.contextBaselineTokens);
			// Take the minimum of persisted baseline and post-boundary minimum
			// input so restarts can never ratchet the midpoint up (even across
			// tokenizer shifts or lost state) and a stale baseline is self-healed.
			const recovered =
				persisted !== null && minInput !== null
					? Math.min(persisted, minInput)
					: (persisted !== null
							? Math.min(persisted, latest.tIn)
							: minInput);
			setBaseline(recovered);
			refreshContextNudge();
		} catch (error) {
			noteError("usage", error);
		}
	}

	/**
	 * Restore or seed a child subscope's usage watermark and Zeno birth baseline
	 * strictly from the child's own boundary (`originEntryId` / birth receipt),
	 * never inheriting an upscope's earlier turn-1 baseline.
	 *
	 * - If the child already has measured turns of its own after the fork
	 *   boundary (post-compaction), recovers `lastTotalInput` and `baselineTokens`
	 *   solely from the child's own turns.
	 * - Otherwise (brand-new child at birth or freshly rewound child back to
	 *   `originEntryId`), seeds `baselineTokens` tentatively from the inherited
	 *   context occupancy (`birthContextTokens` / inherited prefix) and anchors
	 *   the watermark at the inherited prefix so Turn 0 uses the true Zeno
	 *   midpoint instead of degrading to `baseline = 0` or upscope turn-1.
	 */
	function restoreChildBranch(
		manager,
		{ originEntryId = null, scopeMarkers = [], birthContextTokens = null } = {},
	) {
		try {
			const explicitBirth = validBaseline(birthContextTokens);
			const branch = manager?.getBranch?.();
			if (!Array.isArray(branch)) {
				ledger.lastTotalInput = explicitBirth !== null && explicitBirth > 0 ? explicitBirth : null;
				ledger.lastOutputTokens = 0;
				ledger.lastMeasuredMessage = null;
				ledger.baselineSeeded = explicitBirth !== null;
				setBaseline(explicitBirth);
				refreshContextNudge();
				return;
			}

			const ownStart = findChildOwnStart(branch, { originEntryId, scopeMarkers });

			// 1. Scan only the child's own segment after the fork boundary.
			let ownLatest = null;
			let ownMinInput = null;
			let hitOwnBoundary = false;
			for (let index = branch.length - 1; index >= ownStart; index -= 1) {
				const entry = branch[index];
				if (RESET_BOUNDARY_TYPES.has(entry?.type)) {
					hitOwnBoundary = true;
					break;
				}
				const rawUsage = entryUsage(entry);
				if (!rawUsage) continue;
				const snap = usageSnapshot(rawUsage);
				const tIn = positiveFinite(totalInput(snap));
				if (tIn === null) continue;
				if (ownLatest === null) {
					ownLatest = { entry, snap, tIn };
				}
				ownMinInput = ownMinInput === null ? tIn : Math.min(ownMinInput, tIn);
			}

			if (ownLatest !== null) {
				ledger.lastTotalInput = ownLatest.tIn;
				ledger.lastUsageModelKey = modelKeyOf(ownLatest.entry?.message ?? ownLatest.entry) || null;
				ledger.lastOutputTokens = nonNegativeFinite(ownLatest.snap.output);
				ledger.lastMeasuredMessage = ownLatest.entry?.message ?? null;
				ledger.baselineSeeded = false;
				setBaseline(ownMinInput);
				refreshContextNudge();
				return;
			}

			if (hitOwnBoundary) {
				ledger.lastTotalInput = null;
				ledger.lastOutputTokens = 0;
				ledger.lastMeasuredMessage = null;
				ledger.baselineSeeded = false;
				setBaseline(null);
				refreshContextNudge();
				return;
			}

			// 2. Child has no own measured turns yet (Turn 0 at birth or after rewind):
			//    anchor watermark and tentative birth baseline at the inherited prefix.
			let inheritedLatest = null;
			let inheritedBoundaryIdx = -1;
			for (let index = ownStart - 1; index >= 0; index -= 1) {
				const entry = branch[index];
				if (RESET_BOUNDARY_TYPES.has(entry?.type)) {
					inheritedBoundaryIdx = index;
					break;
				}
				if (inheritedLatest === null) {
					const rawUsage = entryUsage(entry);
					if (rawUsage) {
						const snap = usageSnapshot(rawUsage);
						const tIn = positiveFinite(totalInput(snap));
						if (tIn !== null) {
							inheritedLatest = { index, entry, snap, tIn };
						}
					}
				}
			}

			if (inheritedLatest !== null) {
				const inheritedKey =
					modelKeyOf(inheritedLatest.entry?.message ?? inheritedLatest.entry) || null;
				const inheritedOut = nonNegativeFinite(inheritedLatest.snap.output);
				ledger.lastTotalInput = inheritedLatest.tIn;
				ledger.lastUsageModelKey = inheritedKey;
				ledger.lastOutputTokens = inheritedOut;
				ledger.lastMeasuredMessage = inheritedLatest.entry?.message ?? null;
				let inheritedPendingChars = 0;
				for (let index = inheritedLatest.index + 1; index < ownStart; index += 1) {
					const msg = branch[index]?.type === "message" ? branch[index].message : null;
					if (!isInContextPending(msg)) continue;
					inheritedPendingChars += messageChars(msg);
				}
				const inheritedOccupancy =
					inheritedLatest.tIn +
					inheritedOut +
					nonNegativeFinite(
						charsToTokens(inheritedPendingChars, tokensPerCharFor(inheritedKey)),
					);
				const seedBase =
					explicitBirth !== null
						? Math.max(explicitBirth, inheritedOccupancy)
						: inheritedOccupancy;
				ledger.baselineSeeded = true;
				setBaseline(seedBase);
				refreshContextNudge();
				return;
			}

			// Inherited prefix has no measured assistant replies (e.g. unmeasured
			// upscope, empty prefix, or a rewound child whose inherited prefix was
			// dropped via resetLeaf so ownStart === 0).
			ledger.lastTotalInput = null;
			ledger.lastOutputTokens = 0;
			ledger.lastMeasuredMessage = null;
			if (ownStart === 0) {
				ledger.baselineSeeded = false;
				setBaseline(null);
				refreshContextNudge();
				return;
			}
			const inheritedMessages = [];
			for (let index = inheritedBoundaryIdx + 1; index < ownStart; index += 1) {
				const entry = branch[index];
				if (entry?.type === "message" && entry.message) {
					inheritedMessages.push(entry.message);
				}
			}
			const estimatedInherited =
				inheritedMessages.length > 0 ? charEstimate(inheritedMessages) : null;
			const seedBase =
				explicitBirth !== null
					? (estimatedInherited !== null
							? Math.max(explicitBirth, estimatedInherited)
							: explicitBirth)
					: estimatedInherited;
			ledger.baselineSeeded = seedBase !== null;
			setBaseline(seedBase);
			refreshContextNudge();
		} catch (error) {
			noteError("usage", error);
		}
	}

	/**
	 * Fold one assistant usage payload into the live watermark. Idempotent per
	 * message object.
	 */
	function onMessage(message, ctx) {
		if (!message || message.role !== "assistant") return;
		try {
			if (!message.usage || ledger.received.has(message)) return;
			const snap = usageSnapshot(message.usage);
			const tIn = positiveFinite(totalInput(snap));
			const liveFromCtx = actualModelOf(ctx);
			if (liveFromCtx) {
				ledger.lastCtxModel = liveFromCtx;
			}
			if (tIn === null) {
				ledger.sentContext = null;
				ledger.lastSample = null;
				const out = nonNegativeFinite(snap.output);
				if (out > 0 && !outputOnlyReceived.has(message)) {
					outputOnlyReceived.add(message);
					ledger.lastOutputTokens = nonNegativeFinite(ledger.lastOutputTokens) + out;
				}
				refreshContextNudge(ctx);
				return;
			}
			ledger.received.add(message);
			const live = liveFromCtx ?? ledger.lastCtxModel;
			const key = message.provider
				? modelKeyOf(message)
				: (modelKeyOf(live) ?? modelKeyOf(message));
			ledger.lastUsageModelKey = key || null;
			ledger.lastTotalInput = tIn;
			ledger.lastOutputTokens = nonNegativeFinite(snap.output);
			ledger.lastMeasuredMessage = message;
			// Record birth baseline on first measured request (replacing any
			// tentative inherited seed once), and self-heal downward if context
			// genuinely shrank below a stale baseline. Never ratchet upward.
			if (
				ledger.baselineTokens === null ||
				ledger.baselineSeeded === true ||
				tIn < ledger.baselineTokens
			) {
				setBaseline(tIn);
				ledger.baselineSeeded = false;
			}
			refreshContextNudge(ctx);
			if (key) {
				const messages = safeContextMessages();
				const index = messages.findLastIndex(
					(item) =>
						item === message ||
						(item?.role === "assistant" &&
							message.timestamp != null &&
							item.timestamp === message.timestamp &&
							(modelKeyOf(item) ?? key) === key),
				);
				const sent = ledger.sentContext;
				const aligned = sent?.key === key &&
					(sent.revision === undefined || sent.revision === ledger.contextRevision) &&
					(sent.epoch === undefined || sent.epoch === (state.epoch ?? 0));
				const measured = aligned && Number.isFinite(sent.chars) ? sent.chars : null;
				const chars =
					measured ??
					prefixChars(messages, index < 0 ? messages.length : index);
				ledger.sentContext = null;
				const previous = modelCacheFor(state, key);
				const prior = ledger.lastSample;
				let density = previous?.tokensPerChar;
				if (
					prior &&
					prior.key === key &&
					prior.sent === true &&
					measured !== null &&
					typeof sent.headerKey === "string" &&
					prior.headerKey === sent.headerKey &&
					prior.revision === sent.revision &&
					prior.epoch === sent.epoch &&
					extendsMessages(prior.messageHashes, sent.messageHashes) &&
					measured > prior.chars &&
					tIn > prior.totalInput
				) {
					const slope =
						(tIn - prior.totalInput) / (measured - prior.chars);
					if (Number.isFinite(slope) && slope > 0) {
						const sample = Math.min(
							MAX_TOKENS_PER_CHAR,
							Math.max(MIN_TOKENS_PER_CHAR, slope),
						);
						if (ledger.slopeKeys.has(key)) {
							density =
								Number.isFinite(density) && density > 0
									? density * 0.5 + sample * 0.5
									: sample;
						} else {
							density = sample;
							ledger.slopeKeys.add(key);
						}
					}
				}
				if (!Number.isFinite(density) || density <= 0) {
					density =
						chars > 0 && tIn > 0
							? Math.min(
									MAX_TOKENS_PER_CHAR,
									Math.max(MIN_TOKENS_PER_CHAR, tIn / chars),
								)
							: FALLBACK_TOKENS_PER_CHAR;
				}
				ledger.lastSample = {
					key,
					chars,
					totalInput: tIn,
					sent: measured !== null,
					headerKey: sent?.headerKey ?? null,
					revision: sent?.revision,
					epoch: sent?.epoch,
					messageHashes: sent?.messageHashes,
				};
				if (measured !== null && sent.headerKey) {
					ledger.fixedHeaderKeys.set(key, sent.headerKey);
				}
				touchModelCache(state, key, {
					lastUsedAt: Date.now(),
					tokensPerChar: density,
					fixedOverheadTokens:
						measured !== null && chars > 0 && tIn > 0
							? Math.max(0, tIn - chars * density)
							: (previous?.fixedOverheadTokens ?? null),
				});
			}
			persist();
		} catch (error) {
			noteError("usage", error);
		}
	}

	/** Estimate a complete projection without using a pre-rewrite watermark. */
	function projectContextTokens(messages, key = ledger.lastUsageModelKey) {
		const source = Array.isArray(messages) ? messages : safeContextMessages();
		return charEstimate(source, key);
	}

	/** Live outbound watermark from the last usage plus pending messages. */
	function currentContextTokens(messages, key = ledger.lastUsageModelKey) {
		return estimateOccupancy(messages, key);
	}

	/** True when a message already carries the usage that closes a scope. */
	function usageArrivedFor(message) {
		return Boolean(message?.usage) || ledger.received.has(message);
	}

	function resetWatermark() {
		ledger.lastTotalInput = null;
		ledger.lastOutputTokens = 0;
		ledger.lastMeasuredMessage = null;
		ledger.baselineSeeded = false;
		setBaseline(null);
		ledger.contextNudge = false;
		ledger.contextRevision += 1;
		ledger.sentContext = null;
		ledger.lastSample = null;
	}

	return Object.assign(ledger, {
		noteSentContext,
		restoreFromBranch,
		restoreChildBranch,
		onMessage,
		tokensPerChar,
		tokensPerCharFor,
		estimateOccupancy,
		contextStatus,
		isContextLimitArmed,
		currentContextTokens,
		projectContextTokens,
		usageArrivedFor,
		resetWatermark,
		refreshContextNudge,
	});
}
