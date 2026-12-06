// The Steward's outer loop and synchronous investigation share one session.
// The bracket ledger alone owns running and ready work. This state only owns
// the Steward's phase and the one outstanding wake right.
export function stewardFlight() {
  let phase = "dispatch";
  let wakePending = false;

  return Object.freeze({
    status: () => ({ phase, wakePending }),

    investigate() {
      if (phase !== "dispatch") return false;
      phase = "investigate";
      return true;
    },

    breakInvestigation() {
      if (phase !== "investigate") return false;
      phase = "dispatch";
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

    stop({ completeGoal = false, goalActive = false, readyCount = 0, runningCount = 0 } = {}) {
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
