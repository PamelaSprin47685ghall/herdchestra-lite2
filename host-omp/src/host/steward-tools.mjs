const DIRECT_WRITES = new Set(["write", "edit", "apply_patch", "ast_edit", "manage_skill", "memory_edit"]);
const SOFT_OUTSIDE = new Set(["read", "bash", "grep", "glob", "find", "ast_grep"]);
const NUDGE =
  "You are outside a scope: a directory or file peek here is not reconnaissance, and Steward/QA/DevOps are sequential stages rather than a task-type menu. Even for an implementation task, do not jump straight to a monolithic DevOps todo—open a read-only sync Steward todo first and investigate thoroughly until the full design, shared contracts, and disjoint file ownership stand ready to write (never defer real investigation to DevOps), break, then dispatch async QA TDD RED todo(s) before opening sync DevOps GREEN.";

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
