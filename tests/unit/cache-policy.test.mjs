import { test } from "node:test";
import assert from "node:assert/strict";
import { compareBranchFrames, deriveBranchConfig } from "../../host-omp/src/host/branch-session.mjs";
import { pinAppendOnlyHistory } from "../../host-omp/src/host/cache-policy.mjs";

function ownerFixture(taskPromptCacheKey) {
  return {
    sessionId: "owner-session",
    agent: { state: { systemPrompt: ["stable"] } },
    model: { id: "m", provider: "p" },
    modelRegistry: { authStorage: {} },
    settings: {}, costGate: {}, asyncJobManager: {}, extensionPaths: ["plugin.mjs"],
    getEnabledToolNames: () => ["read"],
    getActiveToolNames: () => ["read"],
    getMountedToolCommandNames: () => [],
    sessionManager: {
      getCwd: () => "/project",
      getSessionId: () => "owner-session",
      getHeader: () => ({ taskPromptCacheKey }),
    },
  };
}

function derive(owner) {
  const result = deriveBranchConfig({
    session: owner, sessionManager: owner.sessionManager, flowId: "herd:qa",
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.config;
}

test("a QA branch inherits the effective owner route even before the header catches up", () => {
  const owner = ownerFixture(undefined);
  owner.getPromptCacheKeyForModel = model => {
    assert.equal(model, owner.model);
    return "in-memory-task-family";
  };
  const branch = derive(owner);
  assert.equal(branch.providerPromptCacheKey, "in-memory-task-family");
  assert.equal(compareBranchFrames(owner, branch).ok, true);
});

test("explicit route wins; a header alone does not override the host's model policy", () => {
  const owner = ownerFixture("old-task-family");
  owner.getPromptCacheKeyForModel = () => undefined;
  assert.equal(derive(owner).providerPromptCacheKey, "owner-session");
  owner.agent.promptCacheKey = "pinned";
  assert.equal(derive(owner).providerPromptCacheKey, "pinned");
  delete owner.agent.promptCacheKey;
  delete owner.getPromptCacheKeyForModel;
  const legacy = derive(owner);
  assert.equal(legacy.providerPromptCacheKey, undefined);
  assert.equal(legacy.taskPromptCacheKey, "old-task-family");
});

test("Lite2 pins only automatic result pruning, once per runtime settings instance", () => {
  const writes = [];
  const settings = { writeValue(setting, value, layer) {
    writes.push([setting.id, value, layer]);
  } };
  assert.equal(pinAppendOnlyHistory(undefined), false);
  assert.equal(pinAppendOnlyHistory(settings), true);
  assert.equal(pinAppendOnlyHistory(settings), true);
  assert.deepEqual(writes, [
    ["compaction.supersedeReads", false, "override"],
    ["compaction.dropUseless", false, "override"],
  ]);
});
