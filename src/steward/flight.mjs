// The Steward's outer loop and synchronous investigation share one session.
// This station is synchronous; its caller owns host I/O, compaction and wakeup.
export function stewardFlight() {
  let phase = "dispatch";
  let allowance = null;
  let wakePending = false;
  const running = new Set();
  const ready = [];

  const take = () => ready.splice(0);

  return Object.freeze({
    status: () => ({ phase, allowance, running: running.size, ready: ready.length, wakePending }),

    start(id) {
      if (phase !== "dispatch" || !id || running.has(id) || ready.some(item => item.id === id)) return false;
      running.add(id);
      return true;
    },

    investigate() {
      if (phase !== "dispatch") return false;
      phase = "investigate";
      return true;
    },

    complete(id, report) {
      if (!running.delete(id)) return { wake: false, accepted: false };
      ready.push({ id, report });
      if (phase !== "parked" || wakePending) return { wake: false, accepted: true };
      wakePending = true;
      return { wake: true, accepted: true };
    },

    harvest() {
      if (phase === "investigate") return [];
      wakePending = false;
      phase = "dispatch";
      return take();
    },

    breakInvestigation() {
      if (phase !== "investigate") return false;
      phase = "dispatch";
      return true;
    },

    // Caller compacts the actual session first; a failed compaction must not
    // grant an allowance. Neither completion nor cumulative spend is touched.
    renewed(turns) {
      if (phase !== "investigate" || !Number.isSafeInteger(turns) || turns <= 0) return false;
      allowance = turns;
      return true;
    },

    claimWake(hasReady) {
      if (!hasReady || phase !== "parked" || wakePending) return false;
      wakePending = true;
      return true;
    },

    resumeDispatch() {
      if (phase === "investigate") return false;
      phase = "dispatch";
      wakePending = false;
      return true;
    },

    stop({ completeGoal = false, goalActive = false, readyCount = ready.length, runningCount = running.size } = {}) {
      if (phase === "investigate") return { action: "nudge", reason: "Use break or continue inside this scope." };
      if (readyCount) return { action: "drain" };
      if (runningCount) {
        phase = "parked";
        return { action: "park", forwardGoalCompletion: false };
      }
      if (completeGoal) return { action: "complete-goal", forwardGoalCompletion: true };
      if (goalActive) return { action: "nudge", reason: "No async job can wake you. Keep working or complete the Goal." };
      return { action: "stop" };
    },
  });
}
