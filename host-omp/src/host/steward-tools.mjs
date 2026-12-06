const DIRECT_WRITES = new Set(["write", "edit", "apply_patch", "ast_edit", "manage_skill", "memory_edit"]);
const SOFT_OUTSIDE = new Set(["read", "bash"]);
const NUDGE = "You are outside a scope. Investigate inside a synchronous todo; delegate edits with an asynchronous todo.";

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
    return null;
  }
  if (SOFT_OUTSIDE.has(name)) return { denied: false, warning: phase === "dispatch" ? NUDGE : null };
  return null;
}

export function withStewardWarning(result, policy) {
  if (!policy?.warning) return result;
  return { ...result, content: [...(result?.content ?? []), { type: "text", text: policy.warning }] };
}
