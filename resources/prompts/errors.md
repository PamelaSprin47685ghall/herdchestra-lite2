## invalid-path

Every scope path segment must be `<role>.<name>` with `<role>` one of `manager`, `reviewer`, `editor`, or `inspector` (e.g. `"editor.eve"`, `"../inspector.peter/editor.eve"`, or `"/inspector.peter/reviewer.alice"`). No empty segments, trailing slash, wildcards, `..` past `/`, bare names without a role, or `root` segment.

## duplicate-scope-path

Path `{{path}}` already exists (`{{status}}`). Every fork path must be unique; choose a fresh path instead.

## unknown-upscope

Upscope `{{upscopePath}}` does not exist. Fork only under `/` or an existing scope path shown in the directory (never under a scope created in the same batch).

## upscope-not-ready

Upscope `{{upscopePath}}` has no ready context snapshot yet (still initializing or failed before producing a turn). Retry once it has a snapshot, or fork under another upscope.

## cannot-abandon-root

Root (`/`) cannot be abandoned.

## cannot-abandon-self

A scope cannot abandon itself. Call `scope_return` directly instead.

## scope-already-done

Scope `{{target}}` is already `done` and cannot be abandoned.

## abandon-unknown-target

No scope exists at `{{target}}`. Use an exact `running` scope path from the directory.

## not-a-subscope

This scope is Root (`/`), not a forked subscope, so that lifecycle call has nothing to act on.

## invalid-occam

Give the new scope a non-empty `occam` plan.

## invalid-invariant

Give the new scope a non-empty `invariant` field stating all tricky edge cases, hard constraints, and design invariants.

## invalid-budget

`budget` maps tool names to non-negative integer turns. Free tools need no entry; neither does a `read` or `write` of a built-in protocol URI, which spends no turn at any level.

## invalid-argument

`model` is a string or null.

## invalid-targets

`targets` must be an array of strings. They are a declaration, not an audit boundary: a file path, a behavior, a finding, or an open-ended goal, e.g. `["src/foo.mjs"]` or `["the parts of the source that involve caching"]`.

## role-escalation

Role `{{callerRole}}` cannot open or abandon role `{{targetRole}}` (`{{path}}`). Privilege narrows monotonically: `manager > reviewer > editor > inspector`; use your own role or a narrower one.

## reviewer-already-running

Only one `reviewer` scope may be `running` at a time (`{{activePath}}` is still running). Wait for it to turn `done`, or abandon it and wait for `done`, before forking another `reviewer`.

## fork-ledger-unavailable

No bracket ledger is attached; fork/join is unavailable in this session. Continue in the current scope, or report the configuration.

## missing-occam

A new scope needs a non-empty `occam` plan.

## missing-invariant

A new scope needs a non-empty `invariant` field listing tricky edge cases, hard constraints, and design invariants.

## missing-dafny

A return needs non-empty `dafny`. Carry forward the evidence and unresolved work that the next context or the caller would otherwise lose.

## child-spawner-unavailable

No scope spawner is attached; this session cannot start new scopes. Continue in the current scope, or report the configuration.

## fork-context-exceeded

forks[{{index}}]: {{reason}}
The batch did not start. Reduce the upscope's context or use a model with a larger window, then fork again.

## no-ready-subscope

No forked subscope has returned yet. Keep working, or wait for one with `scope_join`.

## join-context-exceeded

{{detail}}
The record stays ready; use a model with a larger window or shorten the record, then join again.

## invalid-return-oath

Pass `signed_sealed_hands_off_nothing_left_on_the_table` as one of three values: `seal` to seal (take ONLY as a ferocious, audacious master would—when every requirement is verified end-to-end, nothing is left on the table, hands off, and nothing remains worth changing), `continue` to rewind and continue, or `break` to leave early (a subscope publishes with a candid shortfall report; root rewinds under a dissatisfaction notice and cannot end its work). A missing or other value is refused.

## mixed-return

`scope_return` may follow calls that already completed in the same script: they took effect and were billed, and a rewind does not undo them. It may not start while another `api.*` call in the same script is still in flight — await them first. Once it commits, the turn is over for this scope, and every later `api.*` call fails, here and in any concurrent `js` beat of the same message.

## return-unreceived

Root still owns {{count}} unreceived subscope(s). Receive them with `scope_join` before sealing.

## return-rewind-unavailable

The rewind is unavailable. The current record is unchanged.

## unknown-fork

This scope is not registered. Use the path from the fork receipt, or fork a new scope.

## fork-not-running

Subscope `{{path}}` is already `done` ({{status}}). Use `scope_join` for an unreceived record; otherwise continue or fork a new subscope.

## orphans-without-receiver

No live receiving scope owns this subscope. Join the subscopes it forked first.

## root-has-no-budget

The root is outside all scopes and has no ordinary tool budget. Delegate the work with `scope_fork`; control tools stay available, and so does every `read` or `write` of a built-in protocol URI (`skill://`, `local://`, `ssh://`, `agent://`, `xd://`…), which costs no turn at any level.

## no-branch-budget

Scope `{{ownerId}}` has no fork record, so it has no budget. Return with `scope_return` or fork the work.

## no-unreceived-work

This scope owns no unreceived work. This call created no receipt. Fork a new scope, or continue your own.

## model-unknown

forks[{{index}}]: model `{{selector}}` is not available. Available: {{available}}. Omit `model` to inherit the upscope's model.

## fork-register-failed

The fork could not be registered ({{code}}). Retry the fork; if it fails again, report the code.

## join-not-first-call

The tool scope_join does nothing when it is not the first tool call in a turn.

## join-short-circuited

scope_join short-circuited: a user message arrived. The forked scopes keep running; join again later.

## join-reviewer-async

Reviewers are designed for long-running asynchronous work, so we will not block waiting for them. To stay efficient, do not poll frequently; while a reviewer is working, prioritize scheduling ample work that does not depend on an idle machine—such as static error checking, hunting for design or implementation flaws, or mathematically proving correctness. If you feel there is nothing left to do, that is a lack of craftsmanship. `scope_join` accepts an optional `craftsmanship` parameter: supplying it at all, `true` or `false`, disables this reviewer-only short circuit so the join may block; leave it out unless nothing else can move without the record.
