export function stewardReceiptGuide(mode) {
  switch (mode) {
    case "STEWARD":
      return "Drain ready reports, then dispatch useful independent QA tests while DevOps implements synchronously. Steward can investigate in a read-only sync scope first. DevOps integrates and runs tests. No scope is open here: do not call break. Finish ordinary work with a reply, or finish an active Goal with the native goal tool. If QA is still running and nothing useful remains, reply normally; the host parks and wakes on a report. Never create tasks just to fill capacity.";
    case "INVESTIGATE":
      return "Investigate read-only in this session. QA reports wait outside. To exit, use break. To switch to implementation, break first, then open a DevOps todo.";
    case "DEVOPS":
      return "Implement, test or integrate here using host-approved tools. QA reports wait outside. To exit or switch scopes, use break and report any outstanding work.";
    case "QA":
      return "Write or run the assigned tests; do not dispatch. Break returns only your report. If leaving unfinished work, say so in the break report.";
    default:
      return "";
  }
}
