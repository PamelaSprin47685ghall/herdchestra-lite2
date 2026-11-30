---
name: scope-orchestration
description: Design record for herdchestra-lite2 scope orchestration. Load before changing fork, join, return, request, panhandle, or scope identity behavior, or when explaining why a scope is sized, split, or closed as it is.
---

# Scope Orchestration

The user-facing account is `README.md`; the code is authoritative for every number. This page owns the boundaries and the reasons they hold.

## Official `/goal` handoff

`api.goal` is static. `GoalArgs` and `"goal"(args: GoalArgs)` live in `CONTROL_PLANE_BLOCK`, and `renderCapabilitiesDts` filters a host `goal` spec out of the dynamic block, so the managed prompt is byte-identical whether or not omp lists the tool. `session_start` preloads `"goal"` into `enabledTools` through `setActiveToolsByName` before the first request, then re-confiscates the agent's tool list to `js`; omp's `#goalToolAddedByMode` therefore never flips, and entering goal mode cannot change the tool list or the prompt prefix.

`/goal` is the primary command and `/herd-goal` is its alias. In a TUI (`ctx.sessionModes` present) `handleGoalInput` passes native `/goal` through unchanged and rewrites `/herd-goal set <text>` to `/goal set <text>`; a paused official goal is dropped first. Outside a TUI there is no official command, so the same handler drives `session.goalRuntime` (`create`, `replace`, `drop`, `pause`, `resume`, `budget`) and commits the herd session only after it accepts. Print mode has no `input` hook: `before_agent_start` recognizes `/goal set ...` in the first prompt, arms the runtime, and does not re-prompt.

Herd runs first. Phase 1 keeps `relay.goal` on, withholds `ask`, and nudges a natural stop to `scope_return`; `decideGoalToolCall` blocks `api.goal({ op: "complete" })` in Phase 1 and whenever `unreceived > 0`. The wrapped `api.goal` delegates every allowed op straight to `GoalRuntime`, never to `sessionModes.set`, because a mode transition refuses `busy` while a turn streams.

Phase 2 starts at the sealed delivery. `enterGoalFallback` sets `relay.goalFallback`, clears `canStop`, and keeps `relay.goal` on; the official goal continues with the ordinary tool set and root alone may complete it. A TUI uses omp's own continuation; a non-interactive host blocks `session_stop` with `{ decision: "block", reason: <continuation prompt> }` and releases the session when the slice after its message cursor has no new tool activity or repeats the previous digest. A new user message returns to Phase 1 (`clearGoalFallbackOnUserMessage`); `goal_updated`/`mode_changed` re-arms on a new goal id, keeps Phase 1 alive on `paused`, and ends herd on `dropped`/`complete` or any inactive report in Phase 2. A bare `/herd-goal` drops the official goal and ends the herd session.

The invariant: two owners, one phase at a time. Phase 1 never lets the official goal act; Phase 2 never lets herd demand `scope_return`.

## Boundaries

- **Root** is outside all scopes. It plans, forks, joins, and answers. It has no budget or clock, so ordinary tools run in a forked scope.
- **A rewind is a context rebase, not a refund.** `finishRewind` resets the context baseline, the directory baseline, and the usage watermark; no path writes a fork record's `remaining`, `spent`, `deadlineAt`, or `panhandled`. `continue`, and `break` at root, replay context only — a scope that plans to refill budget by rewinding fails.
- **Station** owns state and stays synchronous; **Ticket** owns waiting and is the only place `await` runs. Fork, join, and return follow the same split.
- **Role is the privilege, and the name carries it.** Every path segment is `<role>.<name>` (`manager`, `reviewer`, `editor`, `inspector`); Root `/` is a `manager`. Privilege narrows monotonically, and a scope may fork or abandon only its own role or a narrower one, so a low-privilege `inspector` cannot borrow a higher path to escalate. `src/scope/roles.mjs` owns the ranks, the per-role host-tool sets, `filterRoleBudget` (which strips budget keys a role cannot hold instead of rejecting the fork), and the `reviewer` single-`running` mutex (`runningReviewer`); `fork-join.mjs`, `capabilities.mjs`, and `abandon.mjs` consume it and never import each other.
- **Identity is a unique path, fail-closed.** `scope_fork` items require `path`, `occam`, `profession`, and `n`; `budget` and `targets` are optional, and their validation is optimistic: the model-facing docs keep the strong requirements (a `profession` starts with `You are `, an `editor` names concrete files, a budget funds only tools the role holds), but the runtime normalizes instead of rejecting — `filterRoleBudget` strips disallowed keys, an `editor` without concrete file targets is admitted, and a `profession` without the prefix is accepted as trimmed text. Structural failures (a non-array `targets`, a negative or fractional turn count) still fail closed. Duplicate paths (running or done, case-insensitive) fail closed with `DUPLICATE_SCOPE_PATH` — no automatic `-2`/`-3` suffix renaming. A control call carries two ids: `call.id` is the call's own (unique in the ledger and the processed-call cache, synthetic inside `js` as `<frame>#<index>`), and `call.frameId` is the assistant tool call the journal knows.
- **Orthogonal upscope (context) and caller (ownership).** Root is `/` and is outside every scope. A subscope's `upscope` is its path parent (`upscopePath` / `upscopeId`), whose last closed turn snapshot (`safeSnapshotLeafId`) it inherits, and whose `resolvedModel` + `resolvedThinking` it inherits when `model` is omitted. Its `caller` (`ownerId` / `callerPath`) is the scope that called `scope_fork`, which receives its `scope_return` via `scope_join`. Because `ownerId` is a strict creation-order tree, `scope_join` cannot deadlock.
- **Directory delta.** Every turn's REPL probe carries `state.scopes_delta` (when changed since the previous turn) with overwrite semantics per path (`running | <model> | <base>+ / <window>` or `done | <model> | <ctx> / <window>`, including Root `/`). Running scopes do not emit per-turn token deltas; baselines reset on Turn 1, rewind, compaction, and resume.
- **Idle hands.** A `manager` probe that prints a directory delta also carries `state.scopes_summary`: `ROLE_CAPACITY` in `src/scope/roles.mjs` (3 managers, 1 reviewer, 10 editors, 10 inspectors) minus the scopes now `running`, per role. Root counts as one running manager, zero-idle roles are omitted, `+` marks a lower bound, and the numbers are reporting only, never admission. `projectCapabilities` owns the sentence; `runningCountsByRole` in `src/station/station.mjs` owns the count.
- **Records are frozen in the ledger.** Only the oath of a started scope seals a record; there is no generation suffix and no older or newer view of the same path.
- **A result carries only new facts, once.** A control result never echoes the caller's own request: `scope_fork` omits `occam`, `path`, and `upscope`, `scope_abandon` omits `target`, and any field the caller supplied is dropped rather than repeated. A successful control result keeps its facts only in `details.result`; the content text is a constant, and the machine channel keeps only the fields the host reads (`stopLoop`, and root `scope`/`rewind`). No fact appears in two channels.
- **One word for the fork contract: `occam`.** `validateFork`, `record.occam`, `identity.occam`, the spawn spec, and the receipt render key all use it; the ledger snapshot version is `BRACKET_LEDGER_VERSION` (4, in `src/scope/ledger-brackets.mjs`; `ledgerShapeOk` accepts 4 only), an older snapshot is refused rather than migrated, and `STATE_VERSION` (2) / `STATE_ENTRY_VERSION` (3) are different numbers for different artifacts. The text describes the execution plan as dense, minimal occam-style pseudocode (`SEQ`, `PAR`, `ALT`, `IF`, `WHILE`) matching Herdchestra's CSP structure; `invariant` densely states the edge cases, constraints, and conditions the scope must uphold. Paired with the dense Dafny-style pseudocode in `scope_return`, entry and exit carry precise specifications rather than verbose prose.
- **`n` is a declared estimate, not an engine input.** Every fork item requires `n`, the estimate of the ideal turns of work in hand. It travels with the tool call and into the transcript for a later audit; `validateFork` drops it, and no turns, clock, or admission reads it. `resources/prompts/system.md` owns the split rule that gives it meaning; `fork-join.md` owns the field's wording.
- **The return contract is `dafny` and a required oath.** A non-empty, dense Dafny-style pseudocode report is required: it states what holds, including relevant conditions, invariants, cases, evidence, and unresolved work; it is a specification, not an executable module. `scope_return` may follow completed `await api.*()` calls in the same script — earlier calls take effect and are billed normally, and a rewind never undoes them — but it may not start while another call in the same script is still in flight, and once `stopLoop` lands the station-wide `terminatedTurn` latch refuses every later `api.*` across all beats of the turn until `finishRewind`, `onBeforeAgentStart`, `onSessionSwitch`, or `onSessionCompact` resets it. `continue` rewinds and retains the latest report; in a forked scope it also retains the birth instructions. A fresh report replaces the previous one, so it carries forward evidence that still matters. `break` is the degraded exit: a forked scope publishes exactly as the seal value does, on the extra duty that `dafny` states why the work fell short of standard seal quality, what stays unresolved, and what the caller must handle or redo; at root `break` cannot end the work, so it rewinds like `continue` and marks the reborn context with the predecessor's degraded delivery and the user's dissatisfaction. The seal value ends the scope's work: at root it flips `canStop` and leaves no tool bound on the next turn, so root writes the final answer; in a forked scope it publishes the record to the caller with the trimmed report appended and preserves orphan adoption. `occam` is the task contract of the scope that starts the work, not the report of the scope that does it. `fork-join.md` owns the exact oath and report wording.

- **`scope_join` must be the first tool call in the turn.** This includes calls within a `js` script and tool calls in the assistant message. A later join returns `JOIN_NOT_FIRST_CALL` before it takes a record or waits; retry in a new turn. The rule applies even when a child is already ready.

## State machine

`running -> ready -> joined` on the normal path, and `failed` is terminal. A forked scope owes its record: an assistant turn that ends without a tool call earns the return nudge as a steer, and the session-stop gate asks again when the host drops that steer. Both legs spend one allowance, `record.returnNudges` against `MAX_RETURN_NUDGES` in `src/scope/return-nudge.mjs`, so a forked scope cannot be asked more times than the bound however the paths interleave. After a process restart a running forked scope comes back as a failed ready result, so the scope above can still take it.
A forked scope that ends a turn without sealing is closed as failed once `MAX_RETURN_NUDGES` is spent. A join has no deadline — a bound would waste a slow scope's work — so a user message ends a parked join without a record and leaves that scope running; `scope_abandon({ target })` closes that scope from the scope above: the bracket becomes ready-with-failure so the parked join takes `failed: true`, its agent stops, its unreceived subscopes transfer to its caller, and its `done` record stays joinable.

At root, `continue` rewinds through compaction; the compacted root keeps verbatim user messages and the latest report. `break` at root rewinds the same way and stamps that context with the degraded-delivery notice, so root cannot leave the work by taking the degraded exit. The seal value ends the work exactly as it does in a subscope: `canStop` flips on, the next turn binds no tools (`FINAL_ANSWER`), and root writes the final answer. There is no review round and no oath streak; opening a new root fork or receiving a new user message clears `canStop`. Root must join every scope it forked before sealing. In manual mode it may stop naturally; in autopilot it gets a return nudge unless the join nudge takes precedence.

## Sizing

There is no table, and no constant in `src/scope/turns.mjs` holds one. `resources/prompts/system.md` §Run scopes gives the two split rules — about `sqrt(n)` scopes for an `n`-turn estimate, and forking stops two levels below you — and that text sits in every worker's prefix, so this page points at it instead of repeating it. The engine caps nothing: not a scope's turns, not the items in one call, not the depth of the tree. Those rules are guidance, not admission; the over-budget and over-fanout warnings went out with the constants that fed them.

## Context pressure

A scope's outbound request carries one extra `skill` when the scope has
outgrown the midpoint between its own birth context and the model's input
limit: `(window - baseline) / 2 + baseline`. The decision is arithmetic, so it
lives in `src/scope/context-nudge.mjs`; the measured facts live on the usage
ledger in `src/scope/usage-ledger.mjs`; the text is the `context.nudge` section
of `resources/prompts/receipts/scope.md`.

The owner of each input is fixed:

- **Baseline** — the input the provider reported for the scope's first measured
  request. A fork's first request is the first request of its own session, so
  this is the birth context without an estimate. `resetWatermark()` clears it,
  which is why a rewind or a reborn scope re-baselines; a fold (`rebase`) keeps
  it, because a fold changes the context, not the birth. A process restart or a
  session resume keeps it too: it persists as `state.contextBaselineTokens` and
  is restored with the branch, so killing the process cannot ratchet the
  midpoint up and let a scope escape `CONTEXT_LIMIT` by restarting.
- **Occupancy** — `lastTotalInput + lastOutputTokens`: where the last response
  ended. Pending messages are excluded on purpose; the contract arms on what
  the last request returned.
- **Window** — `Station.contextWindowTokens()`, the single resolution order:
  the fork window port, then the live model object the host resolved, then the
  catalog entry for the persisted base key. The resolution itself lives in
  `resolveContextWindow` (`src/station/domain/context.mjs`); `src/station/fork-reads.mjs`
  reads the same method, so admission and pressure cannot disagree about the limit.

Three states refuse to arm: an unmeasured baseline, an unmeasured occupancy,
and an unknown window. An unknown never produces a nudge, and it never reaches
the division. A window at or below the baseline arms at once: the scope has no
room left, and no midpoint exists to cross. The comparison is strict — equality
means continuing still pays.

The signal is a hard mode, not a paragraph. `Station.contextNudgeArmed()` is
the projection's `contextOverHalf` input, so an armed scope collapses to
`CONTEXT_LIMIT` and the probe prints `scope_return` as the only key in `api`
— the ordinary tool set disappears, with no text to read and nothing to
weigh. Disarming prints the ordinary set again. Both states keep the prefix
byte-identical, so arming and disarming cost the provider nothing: the steer
is a per-turn receipt, never prompt text, and `tests/property/scope-ledger.property.test.mjs`
asserts the collapse and the untouched prefix. The flag is refreshed
synchronously by `observeActualModel`, `onMessage`, `resetWatermark` and
`rebase`, so the projection always describes the last measured response.

## Probe timing and prefix cache

**Goal.** A newly forked or rewound scope never reads another scope's tools as its own: the REPL probe (`> ({ api: Object.keys(api), ...state })`) it acts on is always the fresh one printed for its own turn.

**Rejected default: ephemeral-only probes.** Dropping historical probes from the journal looks cleaner, but every assistant tool-call frame `a_N` was generated under the prefix `[..., probe_N]`; removing `probe_N` breaks KV prefix cache on every later tool-call request, including the forked child's inherited prefix. Historical probes stay byte-identical in the journal.

**Selected design.**

- Persistent probes plus disambiguation at the boundary: `skillReceipt` attaches non-text `capKeys` metadata (the projection's tool list) to each receipt object; `src/tools/spawn-ticket.mjs` scans the inherited branch backward for the last `herdSkill` receipt and seeds the child station's `lastCapKeys` from its `capKeys` (`seedCapKeys`), so the child's first probe prints the `> delete api.<x>` lines for every tool its role does not hold — a visible diff against the upscope's probes instead of a silent swap. The `fork.subscope-probe` line in the birth receipt states that earlier probes belong to the upscope and are superseded.
- `tolerateCommitFailure` in `host-omp/src/host/context-preparation.mjs` falls back to an ephemeral wire-only probe: when `commitSkillReceipt` refuses a diverged journal tail, the fresh probe is still appended to the outgoing request and never written to the journal, so the scope never acts on a stale probe.
- `noteSnapshotLeaf` in `src/station/gates.mjs` advances at turn-closure boundaries (`onAssistantMessage`, `onMessageEnd`, `onAgentEnd`, `onSessionStop`) instead of only in `prepareRequest`, so a fork created while the upscope sits idle inherits the latest closed turn.
- `attachBaseForkPorts` / `bindHostForkPorts` in `src/wiring/fork-wiring.mjs` allow a one-time identity upgrade (`identity: null` to the child identity), and `prepareChildContext` in `host-omp/src/host/branch-context.mjs` fails fast with `NO_IDENTITY` when `forkOwnerId()` is still null after the refresh — a child never runs with root tools.
- The `state` binding inside `js` is a live `Proxy` refreshed from `station.liveState(ctx)` after each op, so `state.unreceived`, `state.scopes_delta`, and `state.remaining` observed after an in-script `scope_fork` or `scope_join` are current rather than the beat-entry snapshot.
- The turn's mode and tools are frozen at the probe. `skillReceipt` records `{ mode, tools, signature }` into `station.turnProjection`; `beginJsCall` returns that frozen triple and keeps the live `state`. A tool the probe promised therefore never disappears mid-turn: an assistant frame that itself pushes the context past the midpoint arms `CONTEXT_LIMIT` only for the next `prepareRequest`, where the probe prints `scope_return` alone and the model still has a full turn to close. `ABANDONED` is the one override — an external interrupt must take effect at once or the scope cannot return. Without the freeze the two snapshots diverge in the other direction, and the execution binding is newer and narrower than the probe the model just read (the `/editor.design_skills` `api.edit is not a function` defect).

**Fatal assumptions.**

- `capKeys` is metadata outside the receipt text: it must never enter `capSignature` or `renderConsoleReceipt`, or prefix cache and pricing both break.
- `liveState(ctx)` is side-effect-free: it must not call `stageDirMeta`, or a `state` read inside a script corrupts the directory-baseline timing.
- `terminatedTurn` is transient station state, never persisted; a rewind path that fails to reset it bricks the reborn scope.

**Falsified if** a child scope's first probe omits the `> delete api.<x>` diff for tools its role cannot hold; if a commit-failure turn reaches the model with only an upscope probe at the tail; or if `state` inside a single script stays stale after a control call.

**Non-goals.** No rewriting of historical probes, no probe-free requests, no per-turn probe compaction — each costs prefix cache for zero behavioral gain.

**Residuals.** `scopes_delta` and `remaining` inside `state` reflect the projection at the last op boundary, not mid-op; a `Promise.all` batch observes one coherent post-batch state. `turnProjection` is transient and resets with `terminatedTurn` on the same four boundaries; a path that forgets it serves one turn of the previous mode. 审计.md §2.2 — an untracked fast-check proposal — still records `roleBudgetAllowed`, `validEditorTargets`, and `isConcreteFilePath` as live invariants (its SC-ROLE-3/4); the runtime is optimistic now, so those two properties must be rewritten before that document becomes executable.

## Terms

Two names, two senses, orthogonal:

- **turn** (plural **turns**) — the countable unit: one assistant message spends at most one turn, split among its calls by count.
- **budget** — the allocation of turns to a tool or a scope, and the arithmetic over it: grant, increment, remaining, overdraw, validation.

They can share a sentence: the persisted field is named `budget` and it holds turns, a mapping stated where the reader types the field (`## fork.budget`); a tool with no budget left still runs on a panhandled turn. Only third names are retired: `allowance` and `balance` become budget (or "turns left"), `tally` becomes count, `points` becomes turns. `panhandle`/`panhandled` stays the overdraw event; the wall clock and a host `tokenBudget` are neither name; `point` keeps its other senses — position, argument, quality score.

## Cadence

Two movements are left, and both pay at the moment they are used:

- **`scope_return` closes the beat.** The fresh `dafny` is the only thing a later turn inherits, so what still matters has to be inside it; a report that omits a finding loses it.
- **`fork` hands the waiting away.** The calling scope keeps the critical path and pays nothing for the split; Tradeoffs owns the accounting.

The test is the same for both: can the next action reach what it needs from here? What it cannot reach belongs in the `dafny` report, and what does not depend on it is forked off.

Owners, so no fact is written twice:

- `resources/prompts/tools/fork-join.md` — every field of `fork`, `join`, `return`, and `abandon`, with the wording the model reads at the call site. `inject.mjs` compiles the placeholder-free sections into the managed block, because `js` is the only registered tool and no JSON schema carries these four controls.
- `CONTROL_TOOLS` in `src/scope/state.mjs` is the live control surface: `scope_fork`, `scope_join`, `scope_return`, `scope_abandon`, and `wait`. A tool outside it is a host tool, and a host tool spends budget.
- `resources/prompts/system.md` §Run scopes — the sizing rule that gives `n` meaning.
- This page — the reasons, and nothing the model reads as an instruction.

## Tradeoffs

- **Fork is free.** A forked scope mints its own budget and clock; the calling scope's budget never funds it. A larger job becomes more scopes, not a fatter one.
- **Join and return pause the caller's clock.** Waiting costs no wall time.
- **Spent turns are a receipt, not a fence.** A non-root call whose budget is gone still runs, clamps its charge at zero, and lands in the scope's panhandle count, which the caller reads on the record. The root is refused because it is outside every scope; join admission is the other refusal.
- **The root has no budget.** Reading a file at the root requires a forked scope; that fixed cost buys a calling context that is never polluted.
- **Panhandling is discredit, not rescue.** There is no tool that asks for more. A scope that overruns has published that it sized itself wrong, and the panhandle count stays on the record beside it.
- **The wall clock is derived from LLM request duration, not tool time.** An I/O-heavy scope can reach its deadline before spending its turns; past the deadline a call still returns its result and the overrun lands in the panhandle count, so the deadline is a receipt, not a fence. Size the turns for the time the work needs. See `fork.time`.
- **Depth is guidance, not admission.** Each extra layer compresses the record to prose and carries another prefix; the two-level rule keeps that cost bounded.

## Known gaps

- `README.md` is the user-facing account; `resources/prompts/**` is the model-facing account. This page owns the internal boundaries and the reasons they hold.
- Module layout: shared value helpers live in `src/core/primitives.mjs` (one `isPlainObject`, one `failure` family, one set of amount formatters); `shapeHost`/`mergeHost` live in `src/core/host-shape.mjs` and accept the grouped host shape only. The two former facades (`forkjoin.mjs`, `persistence.mjs`) are deleted: every caller imports the leaves — `src/scope/ledger-brackets.mjs`, `src/scope/ledger-charge.mjs`, `src/scope/ledger-serialize.mjs`, `src/scope/ledger-cache.mjs`, `src/scope/state-codec.mjs`, `src/scope/entry-plan.mjs`, `src/scope/state-delta.mjs`, `src/scope/ledger-entry.mjs`. The synchronous half of the fork registry stays in `src/scope/fork-registry.mjs`; its parking half (`park`, `waitForReady`) is a ticket in `src/tools/join-wait.mjs`, so `src/scope/**` carries no `async`/`await` at all. `src/station/fork-controls.mjs` is the facade over `fork-reads.mjs`, `join-controls.mjs`, `return-controls.mjs`, `abandon-controls.mjs`. Process-wide fork state is one `ForkProcess` object owned by the wiring (`createForkProcess` in `src/station/domain/fork-context.mjs`, no `Symbol.for` carrier and no module-level table), and each station receives one immutable `ForkContext` (`createForkContext`) at construction; the wiring in `src/wiring/fork-wiring.mjs` binds them and decides nothing.
