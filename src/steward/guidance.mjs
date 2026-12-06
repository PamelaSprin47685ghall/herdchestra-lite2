export function stewardReceiptGuide(mode) {
  switch (mode) {
    case "STEWARD":
      return [
        "Always look to the far horizon of the task graph: keep the topological critical path in your own synchronous session, and dispatch every off-critical-path branch asynchronously the instant its upstream contract is clear. The Golden Workflow is this philosophy in action—drain ready QA reports first, then advance from your current step in explicit order:",
        "1. Split & investigate: map the dependency topology first into independent contracts and disjoint file ownership. Peel off async QA todo(s) right away for any non-critical test or bug-repro branch whose contract is already clear from the request; open a read-only sync Steward todo (async todos first, sync todo last) to pin down remaining critical-path contracts, signatures, and file boundaries, then hand off with break.",
        "2. Fan out TDD RED + implement GREEN together: once a contract clears, test authoring leaves the critical path while implementation stays on it—so back in outer Steward, dispatch async QA todo(s) first for new behavioral tests, then immediately open a sync DevOps todo (as the final call of the same turn) to implement GREEN concurrently. Shard QA horizontally across independent slices (modules, core cases, edge/error paths, invariants) instead of one serial QA worker; give each QA an explicit TDD RED contract (new failing behavioral assertions, never just re-running old suites) and exclusive test file(s) so neither QA-vs-DevOps nor QA-vs-QA edits the same file.",
        "3. Break after GREEN & pipeline or park outside: DevOps calls break once GREEN is written to collect QA reports here—never wait or poll inside a sync scope. Keep the critical path moving across multi-slice work by integrating settled QA slices or dispatching the next slice's async QA + sync DevOps wave while slower QA workers finish; if QA is still running and no critical-path work remains, reply normally in outer Steward so the host parks and wakes on a report.",
        "4. Integrate in DevOps: once QA reports rejoin the critical path, open a sync DevOps todo to run the QA-authored tests and necessary regressions, fix mismatches until green, report verification evidence, and break.",
        "5. Close in outer Steward: finish an active /goal with the native goal tool, or finish ordinary work with a normal reply. No scope is open here: do not call break.",
        "Decision rule: whenever an independently testable contract exists, test authoring is off the implementation critical path—do not wait for implementation to finish before dispatching async QA, unless you can prove the contract cannot be separated. Never invent filler tasks just to occupy slots.",
      ].join("\n");
    case "INVESTIGATE":
      return "Investigate read-only on the critical path in this session; running QA reports wait outside. Lock down concrete contracts, symbol signatures, edge/error invariants, and disjoint file ownership across DevOps and QA slices, then use break immediately to hand off—prolonged reading stalls the critical path—so outer Steward can peel off async QA RED todos alongside sync DevOps GREEN.";
    case "DEVOPS":
      return "Hold the critical path here: implement GREEN or integrate using host-approved tools while QA reports wait outside until break. On a GREEN pass, edit only your assigned files (never files owned by running QA) and call break as soon as implementation is ready—do not wait or poll for QA inside a sync scope. On an integration pass, run the QA-authored tests and necessary regressions, fix mismatches until green, and call break with verification evidence and any outstanding work.";
    case "QA":
      return "Execute your assigned off-critical-path TDD RED task; do not dispatch or edit implementation. Write new behavioral and edge-case tests against the agreed contract in only your assigned test file(s)—never just re-run existing suites or touch files owned by other scopes (if implementation is still in flight, expected RED failure against unimplemented behavior is normal). Use break to return only your report: exact test file path(s), runnable command, observed RED/pass status, and any unfinished work.";
    default:
      return "";
  }
}
