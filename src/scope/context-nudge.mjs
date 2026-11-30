// Context-limit handoff decision: 50% Zeno midpoint between birth baseline and
// the active model's context window.
//
// Pure arithmetic, no I/O, no state.
//
// Why the Zeno midpoint `(window - baseline) / 2 + baseline` instead of flat
// `window * 0.5`:
//   A forked subscope inherits its upscope's KV prefix (`baseline`). On a 200k
//   model an upscope at 120k forks a child at `baseline = 120k`: a flat 50%
//   cutoff (100k) would kill the child on turn 0, whereas the Zeno midpoint
//   `120k + (200k - 120k) / 2 = 160k` guarantees the inheritor half of the
//   remaining headroom while still reserving the other half for handoff.
//
// Best-effort unhappy-path guarantees:
//   - Unknown/corrupted `baseline` degrades conservatively to `0` (i.e. flat 50%
//     of `window`) rather than silently disabling `CONTEXT_LIMIT`.
//   - Unknown/corrupted `window` degrades conservatively to `DEFAULT_CONTEXT_WINDOW`
//     (200k — the smaller of the standard 200k / 1M tiers) so 200k sessions
//     never silently miss handoff.
//   - A stale baseline larger than current `occupancy` is clamped to `occupancy`
//     so an unhooked compaction/truncation cannot ratchet the threshold up.
//   - When `effectiveBaseline >= effectiveWindow` (e.g. mid-conversation switch
//     from 1M -> 200k while already >= 200k), no headroom exists -> arms at once.

export const CONTEXT_HANDOFF_RATIO = 0.5;
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** Positive finite token window, or null when missing/corrupted. */
export function validContextWindow(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: null;
}

/** Non-negative finite token count (occupancy or baseline), or null. */
export function validTokenCount(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;
}

export const validOccupancy = validTokenCount;
export const validBaseline = validTokenCount;

/**
 * The 50% Zeno midpoint between `baseline` and `window`:
 *   `baseline + (window - baseline) * 0.5`
 *
 * - Missing/corrupted `baseline` defaults to `0` (`window * 0.5`).
 * - Returns `null` when `window` is invalid or `baseline >= window`
 *   (no remaining headroom to halve).
 */
export function contextMidpoint({ baseline = 0, window: windowTokens } = {}) {
	const win = validContextWindow(windowTokens);
	if (win === null) return null;
	const base = validBaseline(baseline) ?? 0;
	if (base >= win) return null;
	return base + (win - base) * CONTEXT_HANDOFF_RATIO;
}

/**
 * Evaluate whether the next request must enter `CONTEXT_LIMIT`.
 *
 * Total function: never throws on any input shape, including `null`,
 * `undefined`, `NaN`, `Infinity`, or negative numbers.
 *
 * Mathematical properties (verified by fast-check):
 *   - Strict boundary: `occupancy <= threshold` -> `armed: false`,
 *     `occupancy > threshold` -> `armed: true`.
 *   - Monotone in `occupancy`: `o1 <= o2 && armed(o1) => armed(o2)`.
 *   - Anti-monotone in `window`: `w1 <= w2 && armed(w2) => armed(w1)`.
 *   - Anti-monotone in `baseline`: `b1 <= b2 && armed(b2) => armed(b1)`.
 */
export function evaluateContextLimit({
	occupancy,
	baseline = 0,
	window: windowTokens,
	fallbackWindow = DEFAULT_CONTEXT_WINDOW,
} = {}) {
	const occ = validOccupancy(occupancy);
	const exactWin = validContextWindow(windowTokens);
	const effectiveWin = exactWin ?? validContextWindow(fallbackWindow);
	const source = exactWin !== null ? "exact" : effectiveWin !== null ? "fallback" : "unknown";
	if (occ === null || effectiveWin === null) {
		return {
			armed: false,
			occupancy: occ,
			baseline: validBaseline(baseline),
			window: effectiveWin,
			threshold: null,
			ratio: null,
			source,
		};
	}
	const rawBase = validBaseline(baseline) ?? 0;
	const effectiveBase = Math.min(rawBase, occ);
	const threshold = contextMidpoint({ baseline: effectiveBase, window: effectiveWin });
	const armed = threshold === null ? true : occ > threshold;
	return {
		armed,
		occupancy: occ,
		baseline: effectiveBase,
		window: effectiveWin,
		threshold,
		ratio: occ / effectiveWin,
		source,
	};
}

/** Boolean convenience wrapper over `evaluateContextLimit`. */
export function contextNudgeArmed(input = {}) {
	return evaluateContextLimit(input).armed;
}
