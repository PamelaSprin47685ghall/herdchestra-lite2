#!/usr/bin/env bash
# No network: the additional fixture extension registers a purely in-process provider.
set -euo pipefail
repo=$(cd -- "$(dirname -- "$0")/.." && pwd)
if (($# == 0)); then echo 'Usage: smoke-steward-offline.sh /path/to/omp [cli.js]' >&2; exit 64; fi
home=$(mktemp -d)
trap 'rm -rf -- "$home"' EXIT
scenario=${LITE2_FIXTURE_CASE:-sync}
cat > "$home/models.yml" <<'JSON'
{"providers":{"steward-fixture":{"baseUrl":"http://127.0.0.1:1/v1","api":"openai-completions","apiKey":"fixture-not-a-credential","models":[{"id":"lite2-offline","name":"Lite2 offline fixture","reasoning":false,"input":["text"],"contextWindow":100000,"maxTokens":4096,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}]}}}
JSON
cd "$repo"
unshare -Urn env -i HOME="$home" PATH="/usr/bin:/bin" TERM=xterm-256color \
  PI_CODING_AGENT_DIR="$home" LITE2_FIXTURE_TRACE="$home/trace" LITE2_FIXTURE_CASE="$scenario" LITE2_FIXTURE_WRITE="$home/must-not-write" \
  timeout 14 "$@" --offline --provider steward-fixture --model lite2-offline \
  --no-session --no-extensions --approval-mode yolo --extension "$repo/scripts/steward-fixture-provider.mjs" \
  --extension "$repo/host-omp/src/main.mjs" --goal "Exercise Steward sync and native Goal" \
  > "$home/terminal" 2>&1 || true
python3 - "$home" "$scenario" <<'PY'
import json, pathlib, re, sys
root = pathlib.Path(sys.argv[1])
trace = [json.loads(l) for l in (root / "trace").read_text().splitlines()] if (root / "trace").exists() else []
steps = [o["step"] for o in trace if o.get("step")]
print("Fixture:", [o for o in trace if "startupApi" in o], "Steps:", steps)
terminal = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", (root / "terminal").read_text(errors="replace"))
if sys.argv[2] == "async":
    workers = sorted({o["worker"] for o in trace if o.get("worker")})
    complete = any("Status: complete" in r.get("text", "") for o in trace for r in o.get("recent", []))
    reports = {r for o in trace if not o.get("sideChannel") for r in o.get("seenReports", [])}
    if workers != ["ALPHA", "BETA"] or reports != {"ALPHA", "BETA"} or not complete:
        print("Async trace:", [(o.get("step"), o.get("worker"), o.get("recent")) for o in trace if "tools" in o][:15])
        print(terminal[-2000:])
        raise SystemExit("fixture did not launch both async jobs and close Goal")
    print("Offline asynchronous Steward smoke passed.")
    raise SystemExit(0)
if steps[:6] != ["bash", "todo", "write", "continue", "break", "goal"]:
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
root_turns = [o for o in trace if "todo" in o.get("tools", []) and not o.get("sideChannel")]
if len(root_turns) > 8:
    print("Recent frames:", [o.get("recentFrames") for o in root_turns[-2:]])
    print("Recent tool results:", [o.get("recent") for o in root_turns[-2:]])
    raise SystemExit("fixture drove extra model turns after Goal completion")
if "Offline Steward smoke finished." not in terminal:
    print(terminal[-2000:])
    raise SystemExit("fixture did not finish")
print("Offline Steward smoke passed.")
PY
