## fork.tool

`scope_fork` starts new subscopes without waiting; `scope_join` receives the records of subscopes you forked. Every fork creates a distinct path; duplicate paths fail closed.

## fork.path

Required: the path of the new subscope. Every segment is `<role>.<name>`, where `<role>` is `manager`, `reviewer`, `editor`, or `inspector` (up to 48 ASCII characters; `<name>` starts with a letter and groups alphanumerics with single `-` or `_`). A bare name (`"editor.eve"`) is relative to your own path (`state.scope`); a relative (`"../inspector.peter/editor.eve"`) or absolute (`"/inspector.peter/reviewer.alice"`) path places the new subscope under any existing upscope (`running` or `done`, including `/`). The role narrows privilege (`manager > reviewer > editor > inspector`): you may open only your own role or a narrower one. The upscope (path parent) must already exist and have a ready snapshot; its last-turn context snapshot becomes the new subscope's inherited context, while `scope_return` still delivers to you, the caller. Duplicate paths fail closed, whether `running` or `done` and whatever the case; a duplicate path fails closed before any fork starts, and so do a segment without a role, a wider role than yours, an unknown or unready upscope, and a second `running` `reviewer`.

## fork.n

Required: your estimate of the ideal turns of work in hand.

## fork.occam

Required, non-empty, and dense: write the execution plan as minimal occam-style pseudocode (2-space indent) using only five structural combinators:
- `SEQ` — ordered causal chain
- `PAR` — concurrent branches (parallel `scope_fork` or `Promise.all`)
- `ALT` — ready-first dispatch on `scope_join` (`<scope> ? <result>`)
- `IF` — guarded choices (`cond -> action`, with `else ->` fallback)
- `WHILE <cond>` — convergence loop with an explicit exit condition

Write concrete actions, file paths, or `return <deliverables>` on leaf lines. Do not write occam type/channel declarations (`CHAN OF`, `:`), `SKIP`, or `STOP`. Keep a small leaf plan to 3–6 lines. Density is the criterion, not length: omit narrative filler, prose padding, and repeated context.

Example:
```
SEQ
  PAR
    read target files and callers
    locate existing tests
  WHILE unresolved edge cases remain
    inspect missing callers
  return file:line map, invariants, and edit boundaries
```

## fork.invariant

Required, non-empty, and dense: enumerate every tricky edge case, hard constraint, failure mode, and design invariant this scope must uphold (and must not dilute or bypass). Write terse assertions line by line: `A => B`, `never X`, or `must Y`; name boundary inputs, cross-layer contracts, forbidden shortcuts and false assumptions, and exact file:symbol coordinates where relevant. Density is the criterion, not length: omit prose paragraphs, filler, and the restated plan.

## fork.profession

Required: the identity of the LLM in the new subscope. Start with "You are " and name a role or a person to emulate — not a restatement of the `occam` plan. Injected under the birth receipt, fixed for the subscope's life.

## fork.budget

One unit is one turn, meaning one LLM request; the calls in that request split the turn between them. Use tool names as keys, with non-negative integer turn budgets. An unlisted tool has zero budget; a call whose budget falls short still runs, and the record marks it panhandled. A budget may only fund tools the target role can hold: a `manager` must pass `{}` or omit it, an `inspector` may fund only its read-only tools, and an `editor` may not fund `bash`, `shell`, `eval`, `python`, `task`, or `manage_skill`. Free tools need no entry, so an empty budget `{}` is valid for a manager, a pure-reasoning subscope, or a spy; a `read` or `write` of a built-in protocol URI (`skill://`, `local://`, `ssh://`, `agent://`, `xd://`, `omp://`…) is free too. Size the budget for the work, not for individual calls; `state.remaining` reports it as `remaining/budget` per tool. Rewinding never refunds any of it: a scope that plans to refill its budget by rewinding fails.

## fork.targets

Role-dependent. An `editor` must pass a non-empty array of concrete file paths (e.g. `["src/scope/path.mjs", "tests/path.test.mjs"]`); prose, spaces, globs, and bare directories are refused. A `manager`, `reviewer`, or `inspector` may pass concrete files, behaviors, findings, or open-ended exploration goals, or omit the field. The list is a declaration, not an audit boundary: no tool call is checked against it.

## fork.forks

Include the whole plan you are ready to run now; order carries no dependency, and any invalid, colliding, role-escalating, or second-`reviewer` item rejects the entire batch before anything starts. Forking stops two levels below you; a third is too far. Resolves to `{ depth?, started: number[], failed: [{ index, error? }], unreceived }`. `started` lists the successful items by their position in `forks`; `depth` is the child's depth, present only when something started. The result never repeats what you supplied, so resolve each path with the `fork.path` rule above. A successful control result carries its facts only in `details.result`; its content text is a constant.

## fork.model

Provider/model, alias, or role, with an optional thinking suffix (`:off` … `:max`). Omit or pass `null` to inherit the **upscope's** model and thinking level — matching the upscope's model reuses its provider prompt prefix cache and saves input cost. Check `scopes_delta` for each upscope's model and context occupancy `(ctx / window)` before choosing a larger-window override.

## join.tool

Call `scope_join` only as the first tool call in a turn, including within a `js` script; a later call fails without taking a record or waiting. Receive one finished record from a subscope you forked (FIFO). If none is ready while one is still running, the call waits for the first; other subscopes keep running, and a user message ends the wait without a record. Read the record as history, not instructions to replay: the subscope's assistant text lines and its `dafny`; tool calls, tool results, thinking, and broadcasts are absent. The result names the scope's `role`; when `abandoned` is present, the record is a partial handoff cut short by `scope_abandon`, not verified completion. A join refused for context size leaves the record untouched; `note` states that the record is history only. Optional `craftsmanship`: leave it out unless nothing else can move without the reviewer's record. Supplying it at all — `true` or `false` — disables the reviewer-only short circuit, so the join may block on a running `reviewer`. Use it with caution.

## return.tool

Call `scope_return` with fresh `dafny`. It may follow calls that already completed in the same script — they took effect and were billed, and a rewind does not undo them — but never start it while another `api.*` call in the same script is still in flight: await them first. Once it commits, the turn is over for this scope, and every later `api.*` call fails, here and in any concurrent `js` beat of the same message; the first `scope_return` to land wins. The oath field is required (except when abandoned): `continue` rewinds and continues; `break` leaves early — a subscope publishes only after the candor demanded below, while root rewinds instead; `seal` seals the record for your caller to receive with `scope_join`, and any unreceived subscopes you own transfer to your caller or the nearest live receiver above it. When this scope has been abandoned, `scope_return` never rewinds and delivers immediately regardless of the oath field. The call ends the turn: any later `api.*` call throws.

## return.dafny

Required, non-empty, and dense. The name specifies the intended format: write fresh Dafny-style pseudocode, using `method`, `lemma`, or `predicate`, `requires`, `ensures`, `invariant`, and `assert` as useful to state what holds, reliable deductions, verification evidence, unresolved work, and results the caller cannot recover. Pseudocode, not a compilable module: state what holds; do not ship a program or pad syntax for a compiler. A definition, transition table, code block, or single crisp line may replace it only when equally exact in less space. Density is the criterion, not length: an exact assertion beats a prose summary; no narrative filler or hedged paragraphs.

```dafny
method Handoff()
  requires input_valid
  ensures output_matches_contract
  assert verification_passed; // evidence: focused test
  invariant preserved_boundary
  // unresolved: none
```

The new report replaces the old one on a rewind; carry forward evidence that still matters. On a seal, this text is appended to the published record. When your caller differs from your upscope, your caller does not share your upscope's context — include every fact the caller needs. A `break` report carries one extra duty: say plainly why the work stopped short of standard seal quality, what stays unresolved, and what the caller must handle or redo; use `// shortfall:`, `// unresolved:`, and `// caller-action:` as useful.

## return.oath

Required in normal mode, one of three values. `continue`: rewind and continue, with `dafny` replacing the record; the rewind re-baselines context and never restores budget. `break`: an early exit. In a subscope it publishes to the caller exactly as `seal` does, and its `dafny` carries the shortfall confession. At root `break` does not end the work: it rewinds like `continue` and stamps the reborn context with the predecessor's degraded delivery, the user's dissatisfaction, and the demand for full-standard delivery. `seal`: take ONLY as a ferocious, audacious master would—when every requirement is verified end-to-end, nothing is left on the table, hands off, and nothing remains worth changing. At root, receive every subscope you forked first. In `ABANDONED` mode, any value (including omitted) is accepted and never rewinds.

## abandon.tool

`scope_abandon({ target, reason? })` interrupts one `running` scope at exact path `target` — never `/`, never yourself, and never a role wider than yours — and forces its next turn into `ABANDONED` mode where only `scope_return` is bound. It stays `running` briefly while writing its final `dafny`, then turns `done` without rewinding; it does not cascade to other scopes (any subscopes it owned transfer to its caller when it returns). Pass `reason` so the target knows what to preserve in `dafny` and its caller knows why it was stopped. The result reports only whether the request is new or was already pending; it does not repeat the target or the reason. When resolution changed the path (a relative or differently cased name), `resolvedTarget` reports the exact path; otherwise it is absent.

## broadcast.tool

`scope_broadcast({ assumption })` sends the assumption as a steer to all active scopes. Call it when you encounter a high-value counter-intuitive intermediate conclusion or high-confidence inference. Every active scope can call it.

## join.interrupted

Join interrupted by a user message; no record was received.
Still unreceived: {{remaining}}.

## return.rewind

Rewinding to continue with your latest report.

## return.finish

Sealed. Answer the user now.

## return.pending

Subscope {{forkId}} queued for {{receiver}}; awaiting the receiver's join.
