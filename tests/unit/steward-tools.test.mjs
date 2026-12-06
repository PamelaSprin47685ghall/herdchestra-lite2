import { test } from "node:test";
import assert from "node:assert/strict";
import { stewardToolPolicy, withStewardWarning } from "../../host-omp/src/host/steward-tools.mjs";

test("Steward write tools and LSP mutators stay hard-denied in both modes", () => {
  for (const phase of ["dispatch", "investigate"]) {
    for (const name of ["write", "edit", "apply_patch", "ast_edit", "manage_skill", "memory_edit"]) {
      assert.equal(stewardToolPolicy(name, {}, phase).denied, true);
    }
    for (const action of ["rename", "rename_file", "request"]) {
      assert.equal(stewardToolPolicy("lsp", { action }, phase).denied, true);
    }
    assert.equal(stewardToolPolicy("lsp", { action: "code_actions", apply: true }, phase).denied, true);
    assert.equal(stewardToolPolicy("lsp", { action: "rename", apply: false }, phase).denied, false);
    assert.equal(stewardToolPolicy("lsp", { action: "definition" }, phase).denied, false);
  }
  assert.equal(stewardToolPolicy("write", {}, "worker"), null);
});

test("out-of-scope read or bash preserves the real result and adds a correction", () => {
  const result = { content: [{ type: "text", text: "real error" }], isError: true, details: { exitCode: 2 } };
  for (const name of ["read", "bash", "grep", "glob", "find", "ast_grep"]) {
    const policy = stewardToolPolicy(name, {}, "dispatch");
    assert.equal(policy.denied, false);
    const warned = withStewardWarning(result, policy);
    assert.equal(warned.content[0], result.content[0]);
    assert.match(warned.content[1].text, /outside a scope/);
    assert.match(warned.content[1].text, /sequential stages rather than a task-type menu[\s\S]*do not jump straight to a monolithic DevOps todo[\s\S]*open a read-only sync Steward todo first[\s\S]*never defer real investigation to DevOps[\s\S]*dispatch async QA TDD RED todo\(s\) before opening sync DevOps GREEN/);
    assert.equal(warned.details, result.details);
    assert.equal(warned.isError, true);
    assert.equal(withStewardWarning(result, stewardToolPolicy(name, {}, "investigate")), result);
  }
});
