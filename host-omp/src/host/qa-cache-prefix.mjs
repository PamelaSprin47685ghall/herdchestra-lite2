import { isDeepStrictEqual } from "node:util";

// The flat QA worker runs in a new host AgentSession. OMP can rebuild the
// *advertised* tool descriptions differently in headless mode, and omit Goal.
// Keep the dispatch request's wire definitions, not the owner's executors.
const ownerFrames = new WeakMap();
const qaFrames = new WeakMap();

function route(payload, model) {
  if (model?.api !== "openai-completions" || !Array.isArray(payload?.tools) ||
      !Array.isArray(payload.messages) || typeof payload.model !== "string") return null;
  return JSON.stringify([model.provider, model.id, model.baseUrl, payload.model,
    payload.prompt_cache_key ?? null, payload.session_id ?? null]);
}

function indexTools(tools) {
  const result = new Map();
  for (const tool of tools) {
    const name = tool?.function?.name;
    if (tool?.type !== "function" || typeof name !== "string" || result.has(name)) return null;
    result.set(name, tool);
  }
  return result;
}

// Descriptions describe the same contract differently in a headless session.
// Do not copy a declaration whose argument schema or flags actually differ.
function sameContract(owner, worker) {
  const ownerFunction = { ...owner.function };
  const workerFunction = { ...worker.function };
  delete ownerFunction.description;
  delete workerFunction.description;
  return isDeepStrictEqual({ ...owner, function: ownerFunction }, { ...worker, function: workerFunction });
}

export function observeStewardToolPrefix(session, payload, model) {
  const key = route(payload, model);
  const tools = key ? indexTools(payload.tools) : null;
  // Title/composer side requests do not carry the dispatch controls.
  if (!tools?.has("todo") || !tools.has("break")) return;
  ownerFrames.set(session, { key, tools: structuredClone(payload.tools) });
}

// Capture the source before the owner can issue another turn and replace it.
export function stewardToolPrefix(owner) {
  return ownerFrames.get(owner) ?? null;
}

export function pinQaToolPrefix(session, frame) {
  if (frame) qaFrames.set(session, frame);
}

export function applyQaToolPrefix(session, payload, model) {
  const frame = qaFrames.get(session);
  if (!frame || route(payload, model) !== frame.key) return undefined;
  const worker = indexTools(payload.tools);
  if (!worker) return undefined;
  for (const parent of frame.tools) {
    const name = parent.function.name;
    const local = worker.get(name);
    // Goal is advertised for cache parity only; a worker cannot run it.
    if (!local && name === "goal") continue;
    if (!local || !sameContract(parent, local)) return undefined;
    worker.delete(name);
  }
  if (worker.size > 0) return undefined;
  if (JSON.stringify(payload.tools) === JSON.stringify(frame.tools)) return undefined;
  return { ...payload, tools: structuredClone(frame.tools) };
}
