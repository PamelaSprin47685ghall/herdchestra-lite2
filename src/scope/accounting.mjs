/**
 * A host compaction or handoff rewrote history. Advance the epoch so no elder
 * record from before the boundary can pair with anything after it.
 */
export function truncateForHostBoundary(state) {
  if (!state || typeof state !== "object") return false;
  const current =
    Number.isInteger(state.epoch) && state.epoch >= 0 ? state.epoch : 0;
  state.epoch = current + 1;
  return true;
}
