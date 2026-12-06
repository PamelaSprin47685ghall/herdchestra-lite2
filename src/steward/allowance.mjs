// Scope-local turn accounting. The provider and lifetime usage ledger are not
// reset by this value. Grant only upon a matching, successful compaction.
export function scopeAllowance(initial = null) {
  let remaining = initial;
  let next = null;
  let overs = 0;
  return Object.freeze({
    snapshot: () => ({ remaining, panhandled: overs }),
    reset(turns) {
      remaining = turns;
      next = null;
      overs = 0;
    },
    stage(id, turns) {
      if (next !== null || !id || !Number.isSafeInteger(turns) || turns <= 0) return false;
      next = { id, turns };
      return true;
    },
    settle(id, compacted) {
      if (next === null || next.id !== id) return false;
      if (compacted === true) remaining = next.turns;
      next = null;
      return compacted === true;
    },
    charge(turns) {
      if (!Number.isFinite(turns) || turns < 0) return { accepted: false };
      if (remaining === null) return { accepted: true, panhandle: false };
      const panhandle = turns > remaining;
      remaining = Math.max(0, remaining - turns);
      if (panhandle) overs += 1;
      return { accepted: true, panhandle };
    },
  });
}

export const PANHANDLE_ADVICE =
  "This overage ran and was charged. If essentially done, break; otherwise continue with a compact handoff and the next required allowance.";
