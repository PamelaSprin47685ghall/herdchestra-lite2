// Pure context projection for the Station.
//
// The Station owns `state` and `usage`; this module owns the decision. It takes
// plain data and returns a plain patch. It never imports the Station class or a
// host module, and it never mutates its inputs.
//
// `projectContext(snapshot, ctx)`:
//   snapshot = {}                        (reserved for future pure inputs)
//   ctx      = { original, tree, needsRebase, ports, modelKey, header }
//
// Returns:
//   {
//     messages,                 // projected outbound list
//     rebase,                   // host tree tail still matches the outbound list
//     usage,                    // { key, messages, header, frontier } or null
//   }

import { rewriteVibeMessage } from "../../transcript/tail.mjs";
import { sameTail } from "../messages.mjs";
import { validContextWindow } from "../../scope/context-nudge.mjs";

const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/i;

/** The host tree may be replaced only when its tail is still the outbound tail. */
export function shouldRebase({ needsRebase, tree, outbound } = {}) {
	if (needsRebase !== true) return false;
	return sameTail(tree, outbound);
}

export function projectContext(_snapshot = {}, input = {}) {
	const original = Array.isArray(input.original) ? input.original : [];
	const ports = input.ports && typeof input.ports === "object" ? input.ports : {};
	const messages = original.map((message) => rewriteVibeMessage(message, ports));

	const rebase = shouldRebase({
		needsRebase: input.needsRebase === true,
		tree: input.tree,
		outbound: messages,
	});
	const usage = input.modelKey
		? {
				key: input.modelKey,
				messages,
				header: input.header ?? null,
				frontier: messages.length,
			}
		: null;

	return {
		messages,
		rebase,
		usage,
	};
}

/** Extract a positive finite context window from any model/catalog object shape. */
export function extractModelWindow(model) {
	if (!model || typeof model !== "object") return null;
	return (
		validContextWindow(model.contextWindow) ??
		validContextWindow(model.context_window) ??
		validContextWindow(model.maxContextTokens) ??
		validContextWindow(model.maxInputTokens) ??
		validContextWindow(model.limits?.context) ??
		null
	);
}

function modelIdentityKey(model) {
	if (!model || typeof model !== "object") return null;
	const id = model.id ?? model.model ?? model.modelId;
	if (typeof id !== "string" || id.trim() === "") return null;
	const trimmed = id.trim();
	const provider = typeof model.provider === "string" && model.provider.trim() !== ""
		? model.provider.trim()
		: null;
	return provider && !trimmed.startsWith(`${provider}/`) ? `${provider}/${trimmed}` : trimmed;
}

function stripThinking(key) {
	return key.replace(THINKING_SUFFIX, "");
}

function entryProvider(entry) {
	if (!entry || typeof entry !== "object") return null;
	if (typeof entry.provider === "string" && entry.provider.trim() !== "" && entry.provider !== "unknown") {
		return entry.provider.trim().toLowerCase();
	}
	if (typeof entry.fullId === "string") {
		const slash = entry.fullId.indexOf("/");
		if (slash > 0) return entry.fullId.slice(0, slash).trim().toLowerCase();
	}
	return null;
}

function lookupCatalogKey(catalog, rawKey, explicitProvider = null) {
	if (!catalog || typeof rawKey !== "string") return null;
	const key = rawKey.trim();
	if (key === "") return null;
	const normalizedExplicit =
		typeof explicitProvider === "string" && explicitProvider.trim() !== ""
			? explicitProvider.trim().toLowerCase()
			: null;
	const candidates = [key];
	const stripped = stripThinking(key);
	if (stripped !== key) candidates.push(stripped);
	for (const candidate of candidates) {
		const fullMatch = catalog.byFullId?.get?.(candidate) ?? null;
		const fullWin = extractModelWindow(fullMatch);
		if (fullWin !== null) return fullWin;

		const slash = candidate.indexOf("/");
		const candidateProvider =
			normalizedExplicit ??
			(slash > 0 && slash < candidate.length - 1
				? candidate.slice(0, slash).toLowerCase()
				: null);

		const idMatch = catalog.byId?.get?.(candidate) ?? null;
		if (idMatch) {
			const idProvider = entryProvider(idMatch);
			if (normalizedExplicit === null || idProvider === null || idProvider === normalizedExplicit) {
				const idWin = extractModelWindow(idMatch);
				if (idWin !== null) return idWin;
			}
		}

		if (slash > 0 && slash < candidate.length - 1) {
			const bare = candidate.slice(slash + 1);
			const bareEntry = catalog.byId?.get?.(bare) ?? null;
			const bareProvider = entryProvider(bareEntry);
			// Never borrow another provider's window (e.g. kw92 1M vs kw92lite 200k).
			if (bareEntry && (bareProvider === null || bareProvider === candidateProvider)) {
				const bareWin = extractModelWindow(bareEntry);
				if (bareWin !== null) return bareWin;
			}
		}
	}
	return null;
}

function sameModelIdentity(a, b) {
	if (typeof a !== "string" || typeof b !== "string") return false;
	const na = stripThinking(a.trim()).toLowerCase();
	const nb = stripThinking(b.trim()).toLowerCase();
	if (na === "" || nb === "") return false;
	if (na === nb) return true;
	// Allow a provider-qualified key to match a bare key (no slash) while keeping
	// two distinct provider-qualified keys (e.g. "kw92/openai-codex/foo" vs
	// "openai-codex/foo") strictly distinct.
	return (!nb.includes("/") && na.endsWith(`/${nb}`)) || (!na.includes("/") && nb.endsWith(`/${na}`));
}

function safeCall(fn) {
	if (typeof fn !== "function") return null;
	try {
		return fn();
	} catch {
		return null;
	}
}

/**
 * The active model's exact context window, or null when unknown.
 *
 * Resolution order (live-first, never letting a stale fork or pre-switch model
 * shadow a mid-conversation model switch):
 *   1. Live model from `ctx` (if supplied) or `station.usage.lastCtxModel`:
 *      a) direct window field (`contextWindow`, `context_window`, `maxContextTokens`,
 *         `maxInputTokens`, `limits.context`),
 *      b) `pricingCatalog` lookup by live model's canonical key or bare id.
 *   2. If no live model is known yet (e.g. immediately after an omp restart
 *      before `observeActualModel` runs), or if the live model has no identity:
 *      a) `pricingCatalog` lookup for `usage.lastUsageModelKey`,
 *      b) `pricingCatalog` lookup for `state.baseModelKey`,
 *      c) `station.forkWindowPort()` (birth window for a forked scope).
 *   3. If a live model IS known with a distinct identity whose window is absent
 *      from both the live object and the catalog, only consult `forkWindowPort()`
 *      when the live model still matches the fork's model — never return a stale
 *      1M window after switching to an uncataloged 200k model.
 *   4. Otherwise return `null` (display prints `?`, admission treats window as
 *      unknown, and `CONTEXT_LIMIT` falls back to `DEFAULT_CONTEXT_WINDOW` = 200k).
 */
export function resolveContextWindow(station, ctx = null) {
	if (!station || typeof station !== "object") return null;
	const catalog = station.pricingCatalog ?? null;

	// 1. Live model (prefer fresh `ctx` over cached `lastCtxModel`).
	const fromCtx = ctx ? safeCall(() => station.host?.model?.of?.(ctx)) : null;
	const live = fromCtx ?? station.usage?.lastCtxModel ?? null;
	const liveKey = modelIdentityKey(live);
	const liveProvider =
		typeof live?.provider === "string" && live.provider.trim() !== ""
			? live.provider.trim().toLowerCase()
			: null;
	if (live) {
		const direct = extractModelWindow(live);
		if (direct !== null) return direct;
		const fromCatalog = liveKey
			? lookupCatalogKey(catalog, liveKey, liveProvider)
			: lookupCatalogKey(catalog, live.id, liveProvider);
		if (fromCatalog !== null) return fromCatalog;
	}

	// 2. When a live model is identified, only accept persisted/fork fallbacks
	//    that belong to the SAME model — never leak a pre-switch model's window.
	if (liveKey) {
		const record = safeCall(() => station.branchRecord?.());
		const forkModelKey = record?.resolvedModel ?? record?.model ?? null;
		if (!forkModelKey || sameModelIdentity(liveKey, forkModelKey)) {
			const forkWin =
				validContextWindow(safeCall(() => station.forkWindowPort?.())) ??
				validContextWindow(record?.contextWindow);
			if (forkWin !== null) return forkWin;
		}
		if (sameModelIdentity(liveKey, station.usage?.lastUsageModelKey)) {
			const usageWin = lookupCatalogKey(catalog, station.usage?.lastUsageModelKey);
			if (usageWin !== null) return usageWin;
		}
		if (sameModelIdentity(liveKey, station.state?.baseModelKey)) {
			const baseWin = lookupCatalogKey(catalog, station.state?.baseModelKey);
			if (baseWin !== null) return baseWin;
		}
		return null;
	}

	// 3. No live model observed yet (e.g. cold restart before first hook):
	//    check the latest measured model on the branch, persisted base model,
	//    then the fork's recorded window.
	const usageWin = lookupCatalogKey(catalog, station.usage?.lastUsageModelKey);
	if (usageWin !== null) return usageWin;

	const baseWin = lookupCatalogKey(catalog, station.state?.baseModelKey);
	if (baseWin !== null) return baseWin;

	const forkWin =
		validContextWindow(safeCall(() => station.forkWindowPort?.())) ??
		validContextWindow(safeCall(() => station.branchRecord?.())?.contextWindow);
	if (forkWin !== null) return forkWin;

	return null;
}
