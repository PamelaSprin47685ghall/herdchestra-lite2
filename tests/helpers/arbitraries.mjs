// Shared fast-check arbitraries and helpers for the herdchestra-lite2 property suite.
// Keep generators reusable, small, and shrink-friendly so counterexamples stay readable.

import fc from "fast-check";
import { ROLES } from "../../src/scope/roles.mjs";

export const ROLE_NAMES = [...ROLES];

export const arbRole = fc.constantFrom(...ROLE_NAMES);

export const arbRoleOrGarbage = fc.oneof(
	arbRole,
	fc.constantFrom("", "root", "admin", "MANAGER", "unknown", null, undefined, 42),
	fc.string({ maxLength: 16 }),
);

/** Valid suffix after `<role>.` matching ROLE_SEGMENT_SOURCE (total segment length <= 48). */
export const arbScopeSuffix = fc.stringMatching(/^[a-z][a-z0-9]{0,5}(?:[-_][a-z0-9]{1,4}){0,2}$/);

/** Valid `<role>.<name>` segment satisfying `validScopeId`. */
export const arbValidSegment = fc
	.tuple(arbRole, arbScopeSuffix)
	.map(([role, suffix]) => `${role}.${suffix}`);

/** Valid normalized scope path (`/` or `/<seg1>/<seg2>/...`). */
export const arbValidScopePath = fc
	.array(arbValidSegment, { minLength: 0, maxLength: 4 })
	.map((segs) => (segs.length === 0 ? "/" : `/${segs.join("/")}`));

/** Non-root valid normalized scope path (`/<seg1>/...`). */
export const arbNonRootScopePath = fc
	.array(arbValidSegment, { minLength: 1, maxLength: 4 })
	.map((segs) => `/${segs.join("/")}`);

/** Tool names mixing host exec tools, inspector tools, free tools, and aliases. */
export const arbToolName = fc.oneof(
	fc.constantFrom(
		"read",
		"grep",
		"find",
		"ls",
		"edit",
		"apply_patch",
		"write",
		"bash",
		"python",
		"ask",
		"wait",
		"scope_fork",
		"scope_join",
		"scope_return",
		"scope_abandon",
	),
	fc.string({ minLength: 1, maxLength: 12 }).filter((s) => s.trim().length > 0),
);

/** Non-negative integer tool budget map. */
export const arbBudgetMap = fc.dictionary(
	fc.constantFrom("read", "grep", "find", "ls", "edit", "apply_patch", "write", "bash", "python"),
	fc.integer({ min: 0, max: 20 }),
	{ maxKeys: 6 },
);

/** Adversarial numeric value (finite, zero, negative, NaN, +/-Infinity, non-number). */
export const arbWeirdNumber = fc.oneof(
	fc.double({ min: -1e6, max: 1e6, noNaN: false, noDefaultInfinity: false }),
	fc.integer({ min: -100, max: 1_000_000 }),
	fc.constantFrom(0, -0, NaN, Infinity, -Infinity, null, undefined, "123", {}),
);

/** Simple plain-object chat messages for transcript & fingerprint tests. */
export const arbSimpleMessage = fc.oneof(
	fc.record({
		role: fc.constant("user"),
		content: fc.string({ maxLength: 80 }),
		timestamp: fc.integer({ min: 1, max: 1_000_000 }),
	}),
	fc.record({
		role: fc.constant("assistant"),
		content: fc.array(
			fc.oneof(
				fc.record({ type: fc.constant("text"), text: fc.string({ maxLength: 60 }) }),
				fc.record({ type: fc.constant("thinking"), thinking: fc.string({ maxLength: 40 }) }),
			),
			{ minLength: 1, maxLength: 3 },
		),
		timestamp: fc.integer({ min: 1, max: 1_000_000 }),
	}),
);

/** Build a deterministic ledger snapshot from an array of partial fork records. */
export function makeLedgerSnapshot(records) {
	const forks = {};
	const order = [];
	for (const rec of records) {
		forks[rec.forkId] = {
			generation: 1,
			status: "running",
			woken: false,
			upscopeId: null,
			...rec,
		};
		order.push(rec.forkId);
	}
	return { forks, order };
}
