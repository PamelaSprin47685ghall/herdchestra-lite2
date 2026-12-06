#!/usr/bin/env bash
# No network: the additional fixture extension registers a purely in-process provider.
set -euo pipefail
repo=$(cd -- "$(dirname -- "$0")/.." && pwd)
if (($# == 0)); then echo 'Usage: smoke-steward-offline.sh /path/to/omp [cli.js]' >&2; exit 64; fi
home=$(mktemp -d)
trap 'rm -rf -- "$home"' EXIT
scenario=${LITE2_FIXTURE_CASE:-sync}
print_case=${LITE2_FIXTURE_PRINT:-0}
session=(--no-session)
if [[ "$scenario" == goal ]]; then session=(--session-dir "$home/sessions"); fi
if [[ "$print_case" == 1 && "$scenario" == async ]]; then
  startup=(--mode rpc)
elif [[ "$scenario" == goal ]]; then
  startup=(--mode rpc)
elif [[ "$print_case" == 1 ]]; then
  startup=(--print "Exercise Steward and DevOps using an offline fixture")
else
  startup=(--goal "Exercise Steward sync and native Goal")
fi
cat > "$home/models.yml" <<'JSON'
{"providers":{"steward-fixture":{"baseUrl":"http://127.0.0.1:1/v1","api":"openai-completions","apiKey":"fixture-not-a-credential","models":[{"id":"lite2-offline","name":"Lite2 offline fixture","reasoning":false,"input":["text"],"contextWindow":100000,"maxTokens":4096,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}]}}}
JSON
cd "$repo"
run_omp() {
unshare -Urn env -i HOME="$home" PATH="/usr/bin:/bin" TERM=xterm-256color \
  PI_CODING_AGENT_DIR="$home" LITE2_FIXTURE_TRACE="$home/trace" LITE2_FIXTURE_CASE="$scenario" LITE2_FIXTURE_PRINT="$print_case" LITE2_FIXTURE_WRITE="$home/must-not-write" LITE2_FIXTURE_DEVOPS="$home/devops-wrote" LITE2_FIXTURE_ARTIFACT_DIR="$home" \
  timeout --kill-after=2 14 "$@" --offline --provider steward-fixture --model lite2-offline \
  "${session[@]}" --no-extensions --approval-mode yolo --extension "$repo/scripts/steward-fixture-provider.mjs" \
  --extension "$repo/host-omp/src/main.mjs" "${startup[@]}" \
  > "$home/terminal" 2>&1
}
if [[ "$scenario" == goal ]]; then
  {
    printf '%s\n' '{"id":"goal-start","type":"goal","op":"create","objective":"Verify native Goal opt-in with the offline fixture"}'
    sleep 1
    printf '%s\n' '{"id":"fixture","type":"prompt","message":"Complete the current offline Goal"}'
    sleep 4
  } | run_omp "$@" || true
elif [[ "$print_case" == 1 && "$scenario" == async ]]; then
  {
    printf '%s\n' '{"id":"fixture","type":"prompt","message":"Exercise two asynchronous QA workers"}'
    sleep 10 # Keep RPC open for detached work and both report wakes.
  } | run_omp "$@" || true
else
  run_omp "$@" || true
fi
python3 - "$home" "$scenario" "$print_case" <<'PY'
import json, pathlib, re, sys
root = pathlib.Path(sys.argv[1])
print_case = sys.argv[3] == "1"
trace = [json.loads(l) for l in (root / "trace").read_text().splitlines()] if (root / "trace").exists() else []
steps = [o["step"] for o in trace if o.get("step")]
print("Fixture:", [o for o in trace if "startupApi" in o], "Steps:", steps)
terminal = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", (root / "terminal").read_text(errors="replace"))
if sys.argv[2] == "goal":
    assert steps == ["goal"], (steps, terminal[-1700:])
    assert next(r for r in trace if r.get("step") == "goal").get("stewardReceipt"), "user Goal did not opt into Lite2"
    assert any("Status: complete" in r.get("text", "") for o in trace for r in o.get("recent", [])), [(o.get("step"), o.get("recent")) for o in trace]
    print("Offline native Goal RPC: host-initiated goal opts in and completes.")
    raise SystemExit(0)
if sys.argv[2] == "native":
    assert steps == ["bash"], steps
    assert all(not r.get("stewardReceipt") for r in trace), "native ls received a Steward receipt"
    ls_results = [r for o in trace for r in o.get("recent", []) if r.get("name") == "bash"]
    assert any(not r.get("isError") and "CHANGELOG.md" in r.get("text", "") for r in ls_results)
    assert all(not r.get("warned") for r in ls_results)
    print("Offline native ls: one tool call, one normal reply, no dispatch or break.")
    raise SystemExit(0)
if sys.argv[2] == "async":
    workers = sorted({o["worker"] for o in trace if o.get("worker")})
    complete = any("Status: complete" in r.get("text", "") for o in trace for r in o.get("recent", []))
    reports = {r for o in trace if not o.get("sideChannel") for r in o.get("seenReports", [])}
    if workers != ["ALPHA", "BETA"] or reports != {"ALPHA", "BETA"} or (not print_case and not complete):
        print("Async trace:", [(o.get("step"), o.get("worker"), o.get("recent")) for o in trace if "tools" in o][:15])
        print(terminal[-2000:])
        raise SystemExit("fixture did not launch both async jobs and deliver their reports (plus close Goal in interactive mode)")
    if print_case:
        for marker in ("ALPHA", "BETA"):
            assert (root / f"qa-{marker}.mjs").is_file(), f"QA {marker} did not write the shared test"
            assert any(r.get("name") == "bash" and not r.get("isError") and
                       f"QA test executed: {marker}" in r.get("text", "")
                       for o in trace if not o.get("worker") for r in o.get("recent", [])), f"DevOps did not run QA {marker}'s test"
    print("Offline asynchronous Steward smoke passed.")
    raise SystemExit(0)
expected = ["todo", "break", "bash", "read", "grep", "todo", "write", "continue", "break", "todo", "write", "break"]
if not print_case:
    expected.append("goal")
if steps != expected:
    print(terminal[-2000:])
    raise SystemExit("fixture did not complete the control and permission calls")
if (root / "must-not-write").exists():
    raise SystemExit("Steward write reached the filesystem")
if not any(o.get("step") == "break" and o.get("localTurns") == 7 for o in trace):
    raise SystemExit("continue did not commit the requested allowance")
results = [r for o in trace for r in o.get("recent", [])]
if not any(r.get("name") == "bash" and not r.get("isError") and "fixture allowed bash" in r.get("text", "") and "outside a scope" in r.get("text", "") for r in results):
    print(results[:12])
    raise SystemExit("outside Bash did not return real output plus a warning")
if not any(r.get("name") == "write" and r.get("isError") for r in results):
    raise SystemExit("native write did not produce a denial")
for name in ("read", "grep"):
    if not any(r.get("name") == name and not r.get("isError") and "Herdchestra Lite2" in r.get("text", "") and r.get("warned") for r in results):
        raise SystemExit(f"Steward {name} did not return actual output plus its warning")
if (root / "devops-wrote").read_text() != "devops integration witness":
    raise SystemExit("DevOps could not write in its synchronous scope")
root_turns = [o for o in trace if "todo" in o.get("tools", []) and not o.get("sideChannel")]
if len(root_turns) > 15:
    print("Recent frames:", [o.get("recentFrames") for o in root_turns[-2:]])
    print("Recent tool results:", [o.get("recent") for o in root_turns[-2:]])
    raise SystemExit("fixture drove extra model turns after Goal completion")
if "Offline Steward smoke finished." not in terminal:
    print(terminal[-2000:])
    raise SystemExit("fixture did not finish")
print("Offline Steward smoke passed.")
PY
