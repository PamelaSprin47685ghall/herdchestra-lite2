const units = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

export const stewardBudgetSchema = {
  anyOf: [
    { type: "object", additionalProperties: false, required: ["kind", "turns"],
      properties: { kind: { const: "turns", type: "string" }, turns: units } },
    { type: "object", additionalProperties: false, required: ["kind"],
      properties: { kind: { const: "unlimited", type: "string" } } },
  ],
};

// undefined is invalid; null is explicitly unlimited.
export function stewardBudgetTurns(budget) {
  if (budget?.kind === "unlimited" && Object.keys(budget).length === 1) return null;
  if (budget?.kind === "turns" && Object.keys(budget).length === 2
      && Number.isSafeInteger(budget.turns) && budget.turns > 0) return budget.turns;
  return undefined;
}

export const stewardPathPattern = "^(/[A-Za-z][A-Za-z0-9_-]{0,47})+$";
const pathPattern = new RegExp(stewardPathPattern);
export function stewardPath(value) {
  return typeof value === "string" && value.length <= 240 && pathPattern.test(value)
    && !value.split("/").some(part => part.toLowerCase() === "root")
    ? value : null;
}
