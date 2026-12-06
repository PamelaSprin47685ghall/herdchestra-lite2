// Built-in protocol URI classification, independent of work limits.

const INTERNAL_URI_SCHEMES = new Set([
  "agent",
  "cfg",
  "help",
  "history",
  "issue",
  "local",
  "mcp",
  "omp",
  "pr",
  "proc",
  "skill",
  "ssh",
  "xd",
]);

/** The scheme of a built-in protocol URI, or null for any other path. */
export function internalScheme(path) {
  if (typeof path !== "string") return null;
  const end = path.indexOf("://");
  if (end <= 0) return null;
  const scheme = path.slice(0, end).toLowerCase();
  return INTERNAL_URI_SCHEMES.has(scheme) ? scheme : null;
}

/**
 * A read or write on a built-in protocol URI spends no turn.
 *
 * Resolving a staged ast_edit preview belongs here as well: the harness refuses
 * to run any other tool until it lands, so charging it would deadlock a scope
 * with no turn for `write` on its own proposal.
 */
export function isInternalUriCall(toolName, input) {
  if (toolName !== "read" && toolName !== "write") return false;
  return (
    input !== null &&
    typeof input === "object" &&
    internalScheme(input.path) !== null
  );
}
