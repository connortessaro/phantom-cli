#!/bin/sh
# Writes fake sample data into a Phantom state folder: two accounts whose keys come from
# env vars (never stored), and five logged requests. Used by record-gif.sh and record-vhs.sh.
set -eu
STATE="${1:?usage: seed-state.sh <state-dir>}"
mkdir -p "$STATE/local"
cat > "$STATE/local.json" <<'JSON'
{
  "log": true,
  "sensitivity": "balanced",
  "improveAiModel": false,
  "accounts": {
    "zai": { "kind": "zai-coding-plan", "key": { "from": "env", "name": "ZAI_API_KEY" }, "host": "https://api.z.ai" },
    "gateway": { "kind": "vercel", "key": { "from": "env", "name": "AI_GATEWAY_API_KEY" }, "host": "https://ai-gateway.vercel.sh" }
  },
  "tiers": {
    "standard": { "account": "zai", "model": "glm-5.4" },
    "frontier": { "account": "gateway", "model": "anthropic/claude-sonnet-5.5" }
  }
}
JSON
python3 - "$STATE/local/requests.jsonl" <<'PY'
import json, datetime, sys
now = datetime.datetime.now(datetime.timezone.utc)
rows = [
    ("r_demo001", "standard", "router:dimensions", "zai", "glm-5.4", 1000, 120, 32),
    ("r_demo002", "frontier", "router:dimensions", "gateway", "anthropic/claude-sonnet-5.5", 3400, 420, 64),
    ("r_demo003", "standard", "router:auto", "zai", "glm-5.4", 900, 90, 28),
    ("r_demo004", "frontier", "router:override", "gateway", "anthropic/claude-sonnet-5.5", 4200, 610, 96),
    ("r_demo005", "standard", "router:auto", "zai", "glm-5.4", 1200, 140, 36),
]
with open(sys.argv[1], "w") as f:
    for i, (rid, tier, reason, acct, model, ms, tin, tout) in enumerate(rows):
        at = (now - datetime.timedelta(minutes=5 + i * 12)).isoformat().replace("+00:00", "Z")
        f.write(json.dumps({
            "v": 2, "at": at, "id": rid, "run": "run_demo0001", "phantom": "1.11.0",
            "sensitivity": "balanced", "conversation": f"c_demo{i // 2}", "messages": 2 + i,
            "stream": True, "picked": tier, "reason": reason, "account": acct, "model": model,
            "fallback": False, "status": 200, "outcome": "ok",
            "ms": {"decide": 4, "first_byte": ms // 10, "total": ms},
            "tokens": {"in": tin * 100, "out": tout * 10},
            "signals": {"messages": 2 + i, "user_turns": 1, "tool_calls": i, "tool_errors_last_turn": 0, "images": 0, "tokens_est": tin * 100},
        }) + "\n")
PY
