export const stewardPathPattern = "^(/[A-Za-z][A-Za-z0-9_-]{0,47})+$";
const pathPattern = new RegExp(stewardPathPattern);
export function stewardPath(value) {
  return typeof value === "string" && value.length <= 240 && pathPattern.test(value)
    && !value.split("/").some(part => part.toLowerCase() === "root")
    ? value : null;
}
