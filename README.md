# Phantom CLI

Route your coding agents to your own accounts. Phantom picks **Standard** or **Frontier** for each request and sends it to the model you chose.

![Phantom CLI walkthrough](docs/walkthrough.gif)

[Full video (MP4)](docs/walkthrough.mp4) · [Phantom](https://phantom.codes) · [phantom-mcp](https://github.com/connortessaro/phantom-mcp) · [Releases](https://github.com/connortessaro/phantom-cli/releases)

## Install

```sh
curl -fsSL https://phantom.codes/install | sh
```

## Walkthrough

The demo is recorded from the real CLI with a seeded local state (sample keys and request log), then composed with [Remotion](video/) from `tui-test` screenshots. Regenerate it with:

```sh
./docs/walkthrough/record-scenes.sh
cd video && pnpm install && pnpm render
```

### What you are looking at

- **Home — Standard and Frontier** are your two model slots. Phantom picks one per request: Standard for routine work, Frontier for harder tasks. In the demo, Standard is `glm-5.4` on Z.AI and Frontier is `anthropic/claude-sonnet-5.5` via Vercel AI Gateway. The figures are the last 24 hours from the local request log. **Tokens** are input + output; **On Frontier** is the share of requests sent to the hard-task model; **Latency** is the median total time.
- **Accounts — "key found"** means Phantom can see that account's key on this computer (in the demo it came from an environment variable). It is *not* a Phantom login. ChatGPT and Phantom AI say "not signed in" only because this setup does not use them; that is fine. Connect only what you use: your own keys, your ChatGPT plan, or Phantom AI for free models.
- **Routing — Save** writes `local.json`; nothing changes until you press Save. Standard and Frontier pick an account and model for each tier. **Sensitivity** controls how quickly a task moves up to Frontier. **Improve AI model** is opt-in sharing of full prompts and answers so Phantom can improve routing; it requires `phantom login` and is off by default.
- **Agents — "routes here"** means Phantom runs on this computer and starts the agent itself with `phantom pi`, `phantom opencode`, `phantom claude` or `phantom codex`. Your agent's own config files stay unchanged.
- **Usage — reason labels**: `router:auto` means Phantom's server chose the tier; `router:dimensions` means task signals (size, tools, images) moved it; `router:override` means you pinned it. **Median** is the middle request; **95th percentile** is the slow tail; **first byte** is time until the first streamed token.
- **`phantom report --since 1d --table`** gives the same figures without opening the workspace, for scripts and CI.
- **`phantom status`** checks Phantom AI and prints the live commit. Local-routed requests still go to your own accounts if Phantom AI is down.
- **`phantom mcp`** serves the dashboard to an agent over MCP; see [phantom-mcp](https://github.com/connortessaro/phantom-mcp).

### First run checklist

1. `phantom login` (optional: needed for Phantom AI free models and the MCP dashboard tools).
2. `phantom settings` → **Accounts**: connect your providers or own keys.
3. **Routing**: pick Standard and Frontier models, press **Ctrl+S** to save.
4. Start an agent with `phantom claude`, `phantom codex`, `phantom pi` or `phantom opencode`.
5. Check `phantom report` or the **Usage** tab to see what routing did.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Apache-2.0 licensed.
