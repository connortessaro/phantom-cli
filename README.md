# Phantom CLI

Route your coding agents to your own accounts. Phantom picks Standard or Frontier for every request and sends it to the provider you chose.

![Phantom CLI walkthrough](docs/walkthrough.gif)

[Phantom](https://phantom.codes) · [phantom-mcp](https://github.com/connortessaro/phantom-mcp) · [Releases](https://github.com/connortessaro/phantom-cli/releases)

## Install

```sh
curl -fsSL https://phantom.codes/install | sh
```

## Walkthrough

Recorded with `tui-test` in a fresh state folder:

```text
$ phantom --help
$ phantom settings
```

1. `phantom --help` shows every command, the settings saved on this computer, and the environment variables.
2. `phantom settings` opens the full-screen workspace: Home, Accounts, Routing, Agents and Usage.
3. In Accounts, sign in to Phantom AI or connect your own keys (Vercel AI Gateway, Z.ai, ChatGPT plan, or any models.dev provider).
4. In Routing, pick the Standard and Frontier models and press Ctrl+S to save.
5. In Agents, start pi, OpenCode, Claude Code or Codex with phantom routing.
6. `phantom login` signs in to Phantom AI for free models and the dashboard. `phantom report` shows what routing did. `phantom mcp` serves your dashboard over MCP to an agent.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Apache-2.0 licensed.
