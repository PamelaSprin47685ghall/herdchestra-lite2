// Fork ledger mutation and lookup helpers.

import { isNonEmptyString, put } from "../core/primitives.mjs";
import { markLedgerStructDirty } from "./ledger-cache.mjs";

export { isNonEmptyString, put };

const listeners = Symbol("ledger listeners");

export function subscribeLedger(ledger, listener) {
	if (!ledger[listeners]) Object.defineProperty(ledger, listeners, { value: new Set() });
	ledger[listeners].add(listener);
}

// Every caller of `changed` has just moved a counter, a queue, a level list,
// or a record. A record-only change may reach here too; the serializer then
// rebuilds the small top-level arrays and still reuses every untouched record.
export function changed(ledger) {
	markLedgerStructDirty(ledger);
	for (const listener of ledger[listeners] ?? []) listener();
}

/**
 * A refused charge. `details` spreads into the result, so a refusal can carry
 * its tool name and the numbers beside the code.
 */
export function failure(code, reason, details) {
	return details && typeof details === "object"
		? { ok: false, code, reason, ...details }
		: { ok: false, code, reason };
}

export function isDepth(value) {
	return Number.isInteger(value) && value >= 0;
}

export function forkOf(ledger, forkId) {
	if (!ledger || typeof ledger !== "object") return null;
	if (typeof forkId !== "string" || forkId === "") return null;
	const record = ledger.forks?.[forkId];
	return record && typeof record === "object" ? record : null;
}
