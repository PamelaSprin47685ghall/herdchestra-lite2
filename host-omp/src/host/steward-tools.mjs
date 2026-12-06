const DIRECT_WRITES = new Set(["write", "edit", "apply_patch", "ast_edit", "manage_skill", "memory_edit"]);
const SOFT_OUTSIDE = new Set(["read", "bash", "grep", "glob", "find", "ast_grep"]);
const NUDGE = "You are outside a scope. Investigate inside a synchronous todo; enter a synchronous DevOps todo to implement, or dispatch an asynchronous QA todo for tests.";

export function stewardToolPolicy(name, args, phase) {
  if (phase !== "dispatch" && phase !== "investigate") return null;
  if (DIRECT_WRITES.has(name)) return { denied: true };
  if (name === "lsp") {
    const { action, apply } = args ?? {};
    if (
      ((action === "rename" || action === "rename_file") && apply !== false) ||
      (action === "code_actions" && apply === true) ||
      action === "request"
    ) return { denied: true };
    return { denied: false };
  }
  if (SOFT_OUTSIDE.has(name)) return { denied: false, warning: phase === "dispatch" ? NUDGE : null };
  return null;
}

export function withStewardWarning(result, policy) {
  if (!policy?.warning) return result;
  return { ...result, content: [...(result?.content ?? []), { type: "text", text: policy.warning }] };
}
