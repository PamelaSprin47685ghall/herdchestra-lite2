export function stewardReceiptGuide(mode) {
  switch (mode) {
    case "STEWARD":
      return "Drain ready reports, then dispatch useful independent QA tests while DevOps implements synchronously. Steward can investigate in a read-only sync scope first. DevOps integrates and runs tests. No scope is open here: never call break or continue. Finish ordinary work with a reply, or finish an active Goal with the native goal tool. If QA is still running and nothing useful remains, reply normally; the host parks and wakes on a report. Never create tasks just to fill capacity.";
    case "INVESTIGATE":
      return "Investigate read-only in this session. QA reports wait outside. Exit with break, or continue with a compact handoff and a positive next turn allowance.";
    case "DEVOPS":
      return "Implement, test or integrate here using host-approved tools. QA reports wait outside. Exit with break, or continue with a compact handoff and a positive next turn allowance.";
    case "QA":
      return "Write or run the assigned tests; do not dispatch. Break returns only your report. If work remains, continue with a compact handoff and a positive next turn allowance.";
    default:
      return "";
  }
}
