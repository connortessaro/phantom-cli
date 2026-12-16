#!/bin/sh
# Captures the terminal scenes used by the Remotion walkthrough in video/public/scenes.
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/phantom-walkthrough.XXXXXX")"
SESSION="${TUI_TEST_SESSION:-phantom-walkthrough}"
cleanup() {
  tui-test close --session "$SESSION" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
mkdir -p "$WORK/bin" "$WORK/home" "$WORK/state/local" "$ROOT/video/public/scenes"
cat > "$WORK/bin/phantom" <<SCRIPT
#!/bin/sh
exec bun "$ROOT/src/phantom.mts" "\$@"
SCRIPT
chmod +x "$WORK/bin/phantom"
cat > "$WORK/state/local.json" <<'JSON'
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
python3 - "$WORK/state/local/requests.jsonl" <<'PY'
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
tui-test close --session "$SESSION" >/dev/null 2>&1 || true
tui-test open --session "$SESSION" --cols 100 --rows 28 --cwd "$ROOT" \
  --env PHANTOM_STATE_DIR="$WORK/state" --env HOME="$WORK/home" --env PHANTOM_KEYCHAIN=0 \
  --env NO_COLOR=1 --env PHANTOM_CATALOG_URL=off \
  --env ZAI_API_KEY=sk-demo-zai --env AI_GATEWAY_API_KEY=sk-demo-gateway >/dev/null
sleep 1
tui-test submit "export PATH=$WORK/bin:\$PATH" --session "$SESSION"
sleep 0.4
tui-test submit "phantom settings" --session "$SESSION"
sleep 2
tui-test screenshot --session "$SESSION" "$ROOT/video/public/scenes/home.png" >/dev/null
tui-test key press --session "$SESSION" Right; sleep 0.8
tui-test screenshot --session "$SESSION" "$ROOT/video/public/scenes/accounts.png" >/dev/null
tui-test key press --session "$SESSION" Right; sleep 0.8
tui-test screenshot --session "$SESSION" "$ROOT/video/public/scenes/routing.png" >/dev/null
tui-test key press --session "$SESSION" Right; sleep 0.8
tui-test screenshot --session "$SESSION" "$ROOT/video/public/scenes/agents.png" >/dev/null
tui-test key press --session "$SESSION" Right; sleep 0.8
tui-test screenshot --session "$SESSION" "$ROOT/video/public/scenes/usage.png" >/dev/null
tui-test key press --session "$SESSION" Escape Escape Escape Escape Escape 2>/dev/null || true
sleep 0.5
tui-test submit "clear" --session "$SESSION"
sleep 0.3
tui-test submit "phantom report --since 1d --table" --session "$SESSION"
sleep 1.5
tui-test screenshot --session "$SESSION" "$ROOT/video/public/scenes/report.png" >/dev/null
tui-test submit "clear" --session "$SESSION"
sleep 0.3
tui-test submit "phantom status" --session "$SESSION"
sleep 5
tui-test screenshot --session "$SESSION" "$ROOT/video/public/scenes/status.png" >/dev/null
echo "captured scenes in $ROOT/video/public/scenes"
