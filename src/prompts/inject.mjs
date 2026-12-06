// Prompt text and prompt injection. Text comes from resources/prompts/.
//
// This module is pure: it reads resources and returns the next prompt. The
// host layer re-exports it so the Station can inject the managed block without
// depending on the host adapter.

import { loadDoc, placeholderNames } from "./index.mjs";
import { metaSkillsSection } from "./skills.mjs";
import { featureSections, META_SKILLS_SENTINEL } from "../features/herd/features.mjs";
import { renderCapabilitiesDts } from "../tools/js-protocol.mjs";

const system = loadDoc("system");
const featuresDoc = loadDoc("features");
const forkJoin = loadDoc("tools/fork-join");

const systemPromptStart = "<!-- herdchestra-lite2:system-prompt v1 -->";
const systemPromptEnd = "<!-- /herdchestra-lite2:system-prompt -->";

export const persistentOperatingSkill = system["persistent-rules"];

// The scope and relay section is one fixed text for every request. A forked
// scope inherits the owner's prompt prefix, and the host clears the inherited
// provider cache key whenever the system prompt changes, so a per-request
// section would make every child's first request re-prefill the whole prompt.
// The section states both duties instead of swapping them; the current mode
// reaches the model through the receipt, never through this block.
const scopeRules = system["scope-rules"];

/**
 * The control plane's own contract. `js` is the only registered tool, so the
 * scope methods have no JSON schema to carry a description; this text is the
 * carrier, compiled next to the declarations it constrains. A section that
 * declares a placeholder is a receipt rendered elsewhere, not prose, and a raw
 * template must never enter the prompt: those are skipped.
 */
function controlPlaneSkill() {
	const sections = Object.keys(forkJoin)
		.filter((key) => placeholderNames(forkJoin[key]).length === 0)
		.map((key) => `### ${key}\n\n${forkJoin[key]}`);
	if (sections.length === 0) return "";
	return `<skill version="1.0" enforced>\n${sections.join("\n\n")}\n</skill>`;
}

/**
 * The enabled policy sections, in FEATURES declaration order. The sentinel
 * expands to the meta-skill block, so workspace=full carries the three writing
 * skills and every other profile carries none of them.
 */
function featureBlocks(options = {}) {
	const blocks = [];
	for (const key of featureSections(options.features)) {
		if (key === META_SKILLS_SENTINEL) {
			blocks.push(metaSkillsSection);
			continue;
		}
		const text = featuresDoc[key];
		if (text === undefined) throw new Error(`Missing feature prompt section: ${key}`);
		blocks.push(text);
	}
	return blocks;
}

// The tool declarations are compiled from the confiscated tools' own JSON
// schemas. One cache per tool-name set: a host that adds or drops a tool
// changes the names, which is the only event that can change the compiled
// text, and the prefix stays byte-identical for every request in between.
let cachedToolKey = "";
let cachedToolDts = "";

function capabilitiesSection(options = {}) {
	const specs = Array.isArray(options.toolSpecs) ? options.toolSpecs : [];
	const key = specs
		.map((spec) => String(spec?.name ?? ""))
		.sort()
		.join("|");
	// The control-plane methods live in the block itself, so it is always
	// emitted: an empty roster and a roster holding only the statically
	// declared `goal` must produce the same bytes. Only the host-derived
	// methods follow the roster.
	if (key !== cachedToolKey || cachedToolDts === "") {
		cachedToolDts = renderCapabilitiesDts(specs);
		cachedToolKey = key;
	}
	return cachedToolDts;
}

/**
 * Build the managed block: persistent rules, the enabled policy sections, the
 * one scope-and-relay section, then the tool declarations. Nothing in the block
 * depends on the request, so an owner and a forked scope share the same bytes.
 * The block is replaced between its markers on every injection, so a second
 * call returns the same string instead of appending.
 */
const stewardProtocol = `You are in the Lite2 flat Steward protocol. Read the changing state receipt for your mode.
STEWARD: take ready async reports first, then use todo to dispatch async work or enter one synchronous investigation. Do not edit or write. Do not use read or bash here unless necessary. When async work is still running and you have no useful work, end the turn normally; a report wakes you. The native Goal stays active.
INVESTIGATE: this is the same Steward session. Use read-only investigation. Async reports wait outside. Use break to return to dispatch, or continue with a concise report and the next required whole turn allowance. Do not end the turn or complete Goal from inside this mode.
SUBSCOPE: do only the assigned work; do not dispatch. Use break with a concise assistant report to finish. Use continue with a concise report and the next required whole turn allowance if more work remains. A panhandle call is already charged. If essentially done, break; otherwise continue.
Use api.todo({mode:"async"|"sync",task,...}), api.break({report?}), api.continue({report,turns}). Native calls have the same schema. The JS tool accepts async glue and input payloads. Scope authority never changes the host approval or sandbox.`;

function managedBlock(options = {}) {
	if (options.steward14 === true) return `${systemPromptStart}
${stewardProtocol}
${systemPromptEnd}`;
	const capabilities = capabilitiesSection(options);
	return `${systemPromptStart}\n${[
		persistentOperatingSkill,
		...featureBlocks(options),
		scopeRules,
		controlPlaneSkill(),
		capabilities,
	]
		.filter((part) => part !== "")
		.join("\n\n")}\n${systemPromptEnd}`;
}

function replaceManaged(text, options = {}) {
	const start = text.indexOf(systemPromptStart);
	if (start < 0) return text;
	const end = text.indexOf(systemPromptEnd, start + systemPromptStart.length);
	if (end < 0) return text;
	return (
		text.slice(0, start) +
		managedBlock(options) +
		text.slice(end + systemPromptEnd.length)
	);
}

function injectIntoString(text, options = {}) {
	if (text.includes(systemPromptStart)) return replaceManaged(text, options);
	return `${managedBlock(options)}\n\n${text}`;
}

function injectIntoArray(prompt, options = {}) {
	const markerIndex = prompt.findIndex(
		(block) => typeof block === "string" && block.includes(systemPromptStart),
	);
	if (markerIndex >= 0) {
		const old = prompt[markerIndex];
		const next = replaceManaged(old, options);
		if (next === old) return prompt;
		const copy = prompt.slice();
		copy[markerIndex] = next;
		return copy;
	}
	return [managedBlock(options), ...prompt];
}

export function injectSystemPrompt(prompt, options = {}) {
	if (typeof prompt === "string") return injectIntoString(prompt, options);
	if (Array.isArray(prompt)) return injectIntoArray(prompt, options);
	return prompt;
}
