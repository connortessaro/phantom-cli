#!/bin/sh
# Records docs/walkthrough.gif with tui-test from a seeded local state (no real keys, no network).
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/phantom-walkthrough.XXXXXX")"
SESSION="${TUI_TEST_SESSION:-phantom-walkthrough}"
cleanup() {
  tui-test close --session "$SESSION" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
mkdir -p "$WORK/bin" "$WORK/home" "$WORK/state/local"
cat > "$WORK/bin/phantom" <<SCRIPT
#!/bin/sh
exec bun "$ROOT/src/phantom.mts" "\$@"
SCRIPT
chmod +x "$WORK/bin/phantom"
sh "$ROOT/docs/walkthrough/seed-state.sh" "$WORK/state"
tui-test close --session "$SESSION" >/dev/null 2>&1 || true
tui-test open --session "$SESSION" --cols 100 --rows 28 --cwd "$ROOT" \
  --env PHANTOM_STATE_DIR="$WORK/state" --env HOME="$WORK/home" --env PHANTOM_KEYCHAIN=0 \
  --env NO_COLOR=1 --env PHANTOM_CATALOG_URL=off \
  --env ZAI_API_KEY=sk-demo-zai --env AI_GATEWAY_API_KEY=sk-demo-gateway >/dev/null
sleep 1
tui-test submit "export PATH=$WORK/bin:\$PATH" --session "$SESSION"
sleep 0.4
tui-test submit "clear" --session "$SESSION"
sleep 0.4
tui-test record start "$ROOT/docs/walkthrough.gif" --session "$SESSION" --fps 10 --idle-time-limit 1 --speed 1.25 >/dev/null 2>&1
tui-test submit "phantom" --session "$SESSION"
sleep 1.8
tui-test key press --session "$SESSION" Right; sleep 1.2
tui-test key press --session "$SESSION" Right; sleep 1.2
tui-test key press --session "$SESSION" Right; sleep 1.5
tui-test key press --session "$SESSION" q
sleep 0.5
tui-test submit "phantom report --since 1d --table" --session "$SESSION"
sleep 1.5
tui-test submit "phantom status" --session "$SESSION"
sleep 4
tui-test record stop --session "$SESSION" >/dev/null 2>&1
echo "wrote $ROOT/docs/walkthrough.gif"
