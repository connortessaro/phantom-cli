#!/bin/sh
# Records a clip of the workspace with VHS (demo.tape) from seeded sample data.
# No real keys, no Keychain, no network, none of your shell's variables.
# Usage: record-vhs.sh [output-base]   writes <output-base>.mp4 and <output-base>.gif
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:-$ROOT/docs/walkthrough-vhs}"
for tool in vhs ttyd ffmpeg bun; do
  command -v "$tool" >/dev/null || { echo "record-vhs.sh: $tool not found (brew install $tool)" >&2; exit 1; }
done
WORK="$(mktemp -d "${TMPDIR:-/tmp}/phantom-vhs.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/home"
cat > "$WORK/bin/phantom" <<SCRIPT
#!/bin/sh
exec bun "$ROOT/src/phantom.mts" "\$@"
SCRIPT
chmod +x "$WORK/bin/phantom"
# Stand-ins so the agent list reads the same on every machine. The clip never starts an agent.
for agent in pi opencode claude codex; do
  printf '#!/bin/sh\necho "demo stand-in for %s" >&2\nexit 1\n' "$agent" > "$WORK/bin/$agent"
  chmod +x "$WORK/bin/$agent"
done
sh "$ROOT/docs/walkthrough/seed-state.sh" "$WORK/state"
TOOL_PATH="$(dirname "$(command -v vhs)"):$(dirname "$(command -v ttyd)"):$(dirname "$(command -v ffmpeg)"):$(dirname "$(command -v bun)")"
env -i \
  PATH="$WORK/bin:$TOOL_PATH:/usr/bin:/bin" HOME="$WORK/home" TERM=xterm-256color LANG=en_US.UTF-8 \
  PHANTOM_STATE_DIR="$WORK/state" PHANTOM_KEYCHAIN=0 PHANTOM_CATALOG_URL=off \
  ZAI_API_KEY=sk-demo-zai AI_GATEWAY_API_KEY=sk-demo-gateway \
  vhs -o "$OUT.mp4" -o "$OUT.gif" "$ROOT/docs/walkthrough/demo.tape"
echo "wrote $OUT.mp4 and $OUT.gif"
