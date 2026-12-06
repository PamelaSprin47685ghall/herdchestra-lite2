// Scope-local turn accounting. The provider and lifetime usage ledger are not
// reset by this value. A fresh todo supplies the next scope allowance.
export function scopeAllowance(initial = null) {
  let remaining = initial;
  let overs = 0;
  return Object.freeze({
    snapshot: () => ({ remaining, panhandled: overs }),
    reset(turns) {
      remaining = turns;
      overs = 0;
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
  "This overage ran and was charged. Finish any essential work, then use break. To switch scopes, break first and dispatch a new todo.";
