# Lite2 Steward protocol (15.0)

Default OMP protocol for Lite2 15.0.

- The root is a Steward. There are no worker-owned descendants, path addressing,
  upscope/caller separation, inherited worker snapshot refs, peer messages,
  `scope_request/reply`, broadcasts, or a checklist.
- Expose the familiar OMP `todo` tool as the only dispatch tool. Each dispatch
  chooses async QA (from the current root prefix, report-only on completion)
  or sync Steward investigation / DevOps implementation in the same session.
  An async path such as /parser/tests is a plain job label, not an authority or a tree.
  Only root dispatches. Running async jobs keep working during investigation;
  completions queue, but never interrupt or enter its context.
- Golden workflow: dispatch and investigate as Steward, write tests asynchronously
  as QA alongside synchronous DevOps implementation, then integrate as DevOps.
  Drain ready reports before dispatch. Ten async slots are a suggestion, not a cap.
  Choose a budget of {kind:"turns",turns:N} or {kind:"unlimited"} per todo. No `scope_join`, poll or empty model
  turn while idle. Arm park only with a running async job, atomically against
  the ready queue. First result after park wakes once. Suppress further wakes
  until that wake consumes reports. User pause/abort must outrank auto-wake.
- `break` is normal: deliver the async report exactly once or exit sync mode
  and continue root dispatch. `continue` means unfinished: compact in place,
  preserve the same session and mode, request a positive local turn allowance,
  then reset that allowance only after compaction succeeded. Do not send a
  ready report or reset lifetime tokens, total spend or provider Goal cap.
  A `panhandle` call remains soft auto-approved, executed and accounted.
  Its advice says to `break` if essentially done; otherwise use `continue`.
- Inside a scope a natural stop or Goal completion isn't terminal. Nudge to
  `break` or `continue`. Outside, native Goal owns completion. If async work
  is in flight, a model completion attempt becomes a natural park without
  marking Goal done. New model context sees ready work, not the suppressed
  completion attempt; keep any transcript tool pairs structurally valid.
  No `/herd-goal`; keep standard `/goal`.
- Advertise root tool guidance separately from execution. Host-hard-deny edit,
  write, apply_patch aliases, ast_edit, manage_skill, and file-mutating LSP
  actions for Steward. Memory edits are direct persistent writes too. Apply
  through native, JS and built-in wrapper routes. DevOps can write normally.
  Otherwise permitted read/grep/bash
  outside scope run normally and append a correction; ordinary Bash is
  intentionally not audited as a filesystem sandbox. Preserve host approvals.
- Keep host system/tool schemas stable; mode/ready data go in the changing tail.
  Test actual cache counters rather than asserting a provider cache hit.

## Implementation verification

1. Tool schema: exactly one native todo, with scope arguments rather than OMP
   checklist phases. Native and JS route to the same handlers. Classify control
   behaviour by semantics rather than the old `scope_` string prefix.
2. Model-free host fixtures: natural stop with work in flight, result before
   park, result after park, result during sync, break/continue lifecycle,
   compact-failure allowance, Goal completion while work is running, explicit
   stop/pause, hard-denied direct edits and real read/bash results with correction.
   Retain the prior discarded-JS-promise regression.
3. Full repository checks and actual OMP smoke first. Consider a separate
   cattrs comparison only after authorization; no paid run needed for this work.

## Verified checkout

- The flat protocol is the default in the OMP extension; use `HERD_STEWARD_14=0` to finish
  a 13.x session on its own protocol.
- Repository unit, property, architecture checks and lint pass.
- OMP 19.4.5 offline fixtures use a clean profile, an in-process response
  fixture, and no credentials or outbound network. Print mode covers Steward
  read/grep/Bash, a denied Steward write, compaction, and a real DevOps write.
  RPC keeps the session alive for two real QA workers and their report wakes.
  The host tests also cover native Goal parking and completion.
- Provider-specific cache hit rates and a paid benchmark have not been tested.
