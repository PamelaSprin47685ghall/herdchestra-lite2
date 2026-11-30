// Role domain core: a scope's name is its privilege.
//
// Pure functions only: no I/O, no Station import, no host import. A scope path
// segment must be `<role>.<name>`; the role prefix decides which host tools the
// scope may call, and privilege narrows monotonically down the tree.

export const ROLE_MANAGER = "manager";
export const ROLE_REVIEWER = "reviewer";
export const ROLE_EDITOR = "editor";
export const ROLE_INSPECTOR = "inspector";

/** Highest privilege first. */
export const ROLES = Object.freeze([
	ROLE_MANAGER,
	ROLE_REVIEWER,
	ROLE_EDITOR,
	ROLE_INSPECTOR,
]);

/**
 * Counts the probe's idle-hands summary reports per role. Root counts as one
 * running manager. These are reporting numbers, not admission gates: a scope
 * beyond capacity is not refused, it is simply no longer counted as free.
 */
export const ROLE_CAPACITY = Object.freeze({
	[ROLE_MANAGER]: 3,
	[ROLE_REVIEWER]: 1,
	[ROLE_EDITOR]: 10,
	[ROLE_INSPECTOR]: 10,
});

/** Smaller rank means more privilege. */
export const ROLE_RANK = Object.freeze({
	[ROLE_MANAGER]: 0,
	[ROLE_REVIEWER]: 1,
	[ROLE_EDITOR]: 2,
	[ROLE_INSPECTOR]: 3,
});

/** One path segment: `<role>.<name>` where `name` is an existing scope id. */
// The role is the first capture group: `roleOfSegment` reads `match[1]`.
export const ROLE_SEGMENT_SOURCE =
	"(manager|reviewer|editor|inspector)\\.[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*";

export const ROLE_SEGMENT_PATTERN = `^${ROLE_SEGMENT_SOURCE}$`;

const segmentPattern = new RegExp(ROLE_SEGMENT_PATTERN);

/** Tools that run commands or spawn work: never available to `editor`. */
export const EXEC_TOOLS = Object.freeze(
	new Set(["bash", "shell", "eval", "python", "task", "manage_skill"]),
);

/**
 * Host tools a `manager` may hold: only the protocol readers. The host gate
 * admits them for built-in protocol URIs and rejects a real filesystem path.
 */
export const MANAGER_PROTOCOL_TOOLS = Object.freeze(new Set(["read", "write"]));

/** The complete host-tool surface of `inspector`; everything else is refused. */
export const INSPECTOR_HOST_TOOLS = Object.freeze(
	new Set([
		"read",
		"grep",
		"glob",
		"find",
		"ast_grep",
		"web_search",
		"web_fetch",
		"fetch",
		"recall",
		"reflect",
	]),
);

/** True when `name` is a well-formed `<role>.<name>` segment. */
export function validRoleSegment(name) {
	return typeof name === "string" && segmentPattern.test(name);
}

/** The role encoded by one path segment, or null when the segment names none. */
export function roleOfSegment(name) {
	if (typeof name !== "string") return null;
	const match = segmentPattern.exec(name);
	return match ? match[1] : null;
}

/**
 * The role of a full scope path. Root (`/`) is always `manager`; a path whose
 * last segment carries no role prefix has no role (null).
 */
export function roleOfPath(path) {
	if (typeof path !== "string" || path === "") return null;
	if (path === "/") return ROLE_MANAGER;
	const segments = path.split("/").filter((segment) => segment !== "");
	if (segments.length === 0) return ROLE_MANAGER;
	return roleOfSegment(segments[segments.length - 1]);
}

/** Rank of a role, or null when the value names no role. */
export function roleRank(role) {
	const rank = ROLE_RANK[role];
	return Number.isInteger(rank) ? rank : null;
}

/** True when `callerRole` may act on `targetRole` (equal or narrower only). */
export function canActOn(callerRole, targetRole) {
	const caller = roleRank(callerRole);
	const target = roleRank(targetRole);
	if (caller === null || target === null) return false;
	return target >= caller;
}

/**
 * The host tools a role may hold, filtered from the host's advertised names.
   * `manager` holds only the protocol readers: `read` and `write` reach
   * harness state through built-in URIs, and the host gate rejects real paths.
   */
  export function roleTools(role, hostToolNames) {
  	const names = Array.isArray(hostToolNames) ? hostToolNames : [];
  	if (role === ROLE_MANAGER) {
  		return names.filter(
  			(name) => typeof name === "string" && MANAGER_PROTOCOL_TOOLS.has(name),
  		);
  	}
	if (role === ROLE_INSPECTOR) {
		return names.filter(
			(name) => typeof name === "string" && INSPECTOR_HOST_TOOLS.has(name),
		);
	}
	if (role === ROLE_EDITOR) {
		return names.filter(
			(name) => typeof name === "string" && !EXEC_TOOLS.has(name),
		);
	}
	if (role === ROLE_REVIEWER) {
		// `reviewer` keeps every host tool the projection does not exclude.
		return names.filter((name) => typeof name === "string");
	}
	// No role means no host tool: an unnamed scope keeps only the control plane.
	return [];
}

/**
 * The budget keys a role may actually hold. The role rule is strict in the
 * model-facing copy only: funding a tool the role cannot hold buys nothing,
 * so the key is stripped here instead of rejecting the caller's whole batch.
 */
export function filterRoleBudget(role, budget) {
	if (!budget || typeof budget !== "object") return {};
	if (role === ROLE_MANAGER) return {};
	const out = {};
	for (const [tool, turns] of Object.entries(budget)) {
		if (role === ROLE_INSPECTOR && !INSPECTOR_HOST_TOOLS.has(tool)) continue;
		if (role === ROLE_EDITOR && EXEC_TOOLS.has(tool)) continue;
		out[tool] = turns;
	}
	return out;
}

/** True when a fork record carries the `reviewer` role. */
export function isReviewerRecord(record) {
	if (!record || typeof record !== "object") return false;
	return roleOfPath(record.path) === ROLE_REVIEWER || record.role === ROLE_REVIEWER;
}

/** True when `records` is non-empty and every entry is a `reviewer`. */
export function allReviewerRecords(records) {
	const list = Array.isArray(records) ? records.filter(Boolean) : [];
	return list.length > 0 && list.every(isReviewerRecord);
}

/** The one running `reviewer` in a fork list, or null. */
export function runningReviewer(forks) {
	for (const record of Array.isArray(forks) ? forks : []) {
		if (record?.status === "running" && isReviewerRecord(record)) return record;
	}
	return null;
}
