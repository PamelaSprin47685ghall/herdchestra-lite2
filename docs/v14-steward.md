# Lite2 14.0 Steward protocol

Working spec for the `lite2-14.0` branch. Baseline `50fcc7b`, pinned DeerFlow `53e6042`. This branch is not a release until the host smoke passes.

- The root is a Steward. There are no worker-owned descendants, path addressing,
  upscope/caller separation, inherited worker snapshot refs, peer messages,
  `scope_request/reply`, broadcasts, or a checklist.
- Expose the familiar OMP `todo` tool as the only dispatch tool. Each dispatch
  chooses async (from the current root prefix, report-only on completion) or sync
  (enter investigation on the exact same root session, no child session).
  Only root dispatches. Running async jobs keep working during investigation;
  completions queue, but never interrupt or enter its context.
- Outer loop: consume all ready reports, issue ready async jobs, optionally
  enter one focused sync investigation. No `scope_join`, poll or empty model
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
  through native, JS and built-in wrapper routes. Otherwise permitted read/bash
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

## Current branch checkpoint

Initial small synchronous loop and policy tests pass under Node. The policy is
wired into the existing native/JS host admission routes behind the new Steward
mode seam; the station must still attach and drive that mode. Native tools,
compaction, ready-report wake and Goal wiring are not complete yet. Don't expose
this as a finished 14.0. Preserve the desktop checkout; work here only.
