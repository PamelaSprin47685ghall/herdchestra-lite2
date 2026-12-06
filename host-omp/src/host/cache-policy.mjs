/** Disable silent rewrites of sent tool results, not explicit context compaction. */
const historySettings = [
  "compaction.supersedeReads",
  "compaction.dropUseless",
].map(id => ({
  id,
  segments: id.split("."),
  definition: { id, type: "boolean", default: true, pathScoped: false },
  type: "boolean",
  default: true,
  assertWritable() {},
  get(settings) { return settings.rawValue?.(this) ?? true; },
}));

const pinned = new WeakSet();

/**
 * Keep this runtime-only for the lifetime of the session settings. Re-enabling
 * pruning on exit from Steward could rewrite the very prefix just preserved.
 */
export function pinAppendOnlyHistory(settings) {
  if (typeof settings?.writeValue !== "function") return false;
  if (pinned.has(settings)) return true;
  try {
    for (const setting of historySettings) settings.writeValue(setting, false, "override");
    pinned.add(settings);
    return true;
  } catch {
    return false;
  }
}
