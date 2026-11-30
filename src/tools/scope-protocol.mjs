// JSON Schemas for the five scope control-plane tools.
//
// These schemas are the single source for native tool registration. The
// TypeScript declaration block in js-protocol.mjs is the only prose copy;
// a parameter is never described twice with two different shapes.

export const scopeForkParameters = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["forks"],
	properties: {
		forks: {
			type: "array",
			minItems: 1,
			description:
				"One or more subscopes to start; order carries no dependency, and one invalid item rejects the whole batch.",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["path", "occam", "invariant", "profession", "n"],
				properties: {
					path: {
						type: "string",
						description:
							"New subscope path ending in <role>.<name>. A bare name is relative to this scope; a relative or absolute path may place the child under any existing upscope whose last-turn snapshot it inherits.",
					},
					occam: {
						type: "string",
						minLength: 1,
						description:
							"Dense, minimal occam-style pseudocode, indented two spaces: SEQ, PAR, ALT, IF, WHILE with concrete leaf actions. No prose padding, CHAN OF, SKIP, or STOP; density over length.",
					},
					invariant: {
						type: "string",
						minLength: 1,
						description:
							"Dense, terse line-by-line assertions of tricky edge cases, hard constraints, failure modes, cross-layer contracts, and forbidden shortcuts. Prefer density over length; no prose paragraphs.",
					},
					profession: {
						type: "string",
						description:
							"Identity of the model in the child; starts with 'You are ' and names a role or a person to emulate.",
					},
					n: {
						type: "number",
						description: "Estimated ideal turns of work in hand.",
					},
					budget: {
						type: "object",
						additionalProperties: { type: "number" },
						description:
							"Allowed tool turn budgets for the target role. Omit or use an empty object for a manager or a pure-reasoning inspector.",
					},
					targets: {
						type: "array",
						items: { type: "string" },
						description:
							"Required concrete file paths for an editor; descriptive targets or open-ended exploration for other roles.",
					},
					model: {
						type: ["string", "null"],
						description:
							"Optional model override; omit or null to inherit the upscope model and thinking level.",
					},
				},
			},
		},
	},
});

export const scopeJoinParameters = Object.freeze({
	type: "object",
	additionalProperties: false,
	properties: {
		craftsmanship: {
			type: "boolean",
			description:
				"Omit unless nothing else can move without the reviewer's record. Supplying it at all disables the reviewer-only short circuit, so the call may block.",
		},
	},
});

export const scopeReturnParameters = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["dafny"],
	properties: {
		dafny: {
			type: "string",
			minLength: 1,
			description:
				"Fresh, dense Dafny-style pseudocode report: method, lemma, or predicate with requires, ensures, invariant, and assert as applicable; state deductions, verification evidence, unresolved items, and facts the caller cannot recover. Pseudocode, not a compilable module; density over length, not prose summary.",
		},
		signed_sealed_hands_off_nothing_left_on_the_table: {
			type: "string",
			enum: ["seal", "continue", "break"],
			description:
				'Required in normal mode. "seal": take ONLY as a ferocious, audacious master would—when every requirement is verified end-to-end, nothing is left on the table, hands off, and nothing remains worth changing (at root, every forked subscope must be joined first). "continue": rewind and continue with fresh dafny replacing the record (never restores spent turns or budget). "break": degraded early exit—a subscope publishes to its caller and dafny MUST confess what fell short, what stays unresolved, and what the caller must redo; at root "break" rewinds under a dissatisfaction notice instead of finishing. In ABANDONED mode any value publishes immediately.',
		},
	},
});

export const scopeBroadcastParameters = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["assumption"],
	properties: {
		assumption: {
			type: "string",
			minLength: 1,
			description: "High-value, counter-intuitive intermediate conclusion or high-confidence inference to broadcast as a steer to all active scopes.",
		},
	},
});

export const scopeAbandonParameters = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["target"],
	properties: {
		target: {
			type: "string",
			description:
				"Exact path of one running scope. Never /, never this scope, never a wider role than this one.",
		},
		reason: {
			type: "string",
			description:
				"Shown to the target to guide its final report and to its caller on join.",
		},
	},
});
