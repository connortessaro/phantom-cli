# Phantom CLI

Route your coding agents to your own accounts. Phantom picks Standard or Frontier for every request and sends it to the provider you chose.

![Phantom CLI walkthrough](docs/walkthrough.gif)

[Phantom](https://phantom.codes) · [phantom-mcp](https://github.com/connortessaro/phantom-mcp) · [Releases](https://github.com/connortessaro/phantom-cli/releases)

## Install

```sh
curl -fsSL https://phantom.codes/install | sh
```

## Walkthrough

Recorded with `tui-test` in a seeded state folder:

1. `phantom settings` opens the workspace on Home: the Standard and Frontier models, request count, tokens, Frontier share, latency and the hourly chart.
2. → walks through Accounts, Routing, Agents and Usage.
3. `phantom report --since 1d --table` prints the routing report.
4. `phantom status` checks Phantom AI.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Apache-2.0 licensed.
