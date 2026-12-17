# Phantom CLI

`phantom` starts your coding agent (pi, OpenCode, Claude Code or Codex) and routes each of its requests to one of two models you choose: **Standard** for routine work, **Frontier** for harder tasks. The requests go to your own accounts: your provider keys, your ChatGPT plan, or Phantom AI.

![Phantom CLI walkthrough](docs/walkthrough.gif)

[Phantom](https://phantom.codes) · [phantom-mcp](https://github.com/connortessaro/phantom-mcp) · [Releases](https://github.com/connortessaro/phantom-cli/releases)

## Install

```sh
curl -fsSL https://phantom.codes/install | sh
```

[`install.sh`](install.sh) installs one file, `phantom`, in `~/.local/bin` on macOS or Linux (arm64 or x64), after checking it against the release's SHA-256 checksum. Set `PHANTOM_INSTALL_DIR` to install somewhere else, or `PHANTOM_VERSION` to pin a release.

## Quick start

1. Run `phantom`. Under **PROVIDERS**, connect the accounts you want to use: a key for a provider such as Z.AI or the Vercel AI Gateway, your ChatGPT plan, or Phantom AI. `phantom login` signs in to Phantom AI.
2. Under **SETTINGS**, pick a model for Standard and one for Frontier.
3. Under **AGENT**, pick an agent and press Enter. Or start one with `phantom pi`, `phantom opencode`, `phantom claude` or `phantom codex`.
4. Under **REPORT**, or with `phantom report`, see which tier each request went to and what it cost in tokens and time.

`phantom doctor` checks the setup and says how to fix each problem it finds.

## The workspace

`phantom` opens a workspace with four tabs. Move between them with ← and →; press `?` for help and `q` to quit.

- **AGENT**: start an agent, and see both tiers and the last 24 hours of requests.
- **PROVIDERS**: connect and remove accounts. `✓` means Phantom found that account's key on this computer.
- **SETTINGS**: the model for each tier, **Sensitivity** (how soon a task moves up to Frontier: balanced, conservative or strict), the local request log, and Improve AI model.
- **REPORT**: requests per hour, the split between tiers, and tokens and latency for each model, over 24 hours, 7 days or 30 days.

`phantom settings` opens the workspace on SETTINGS.

## Routing

`phantom claude`, `codex`, `pi` and `opencode` start the agent with a token for a proxy that runs on your computer. For each request, Phantom asks Phantom AI which tier to use, then sends the request to that tier's account and model. The agent never holds your keys, and its own config files stay unchanged.

Add `--server` to send requests through Phantom's server instead, on your Phantom AI key. Pass arguments to the agent after `--`:

```sh
phantom claude -- -p "explain this repo"
```

## Commands

| Command | What it does |
| --- | --- |
| `phantom` | Open the workspace on AGENT |
| `phantom pi`, `opencode`, `claude`, `codex` | Start that agent with routing |
| `phantom settings` | Open the workspace on SETTINGS |
| `phantom settings --standard <account>:<model>` | Set a tier from a script, for example `--standard zai:glm-5.4`. `--frontier` sets the other tier |
| `phantom settings key set <account>` | Save an account's key |
| `phantom settings show` | Print the tiers, where each key comes from and whether it was found. Never prints a key |
| `phantom settings models [<account>]` | List the models an account offers |
| `phantom login`, `phantom logout` | Sign in to or out of Phantom AI |
| `phantom report [--since 1h\|1d\|7d\|<date>]` | Sum up the saved requests by tier, model and reason |
| `phantom replay` | Run saved traces through the tier decision again, to see how other settings would route them |
| `phantom doctor` | Check this computer's setup |
| `phantom status` | Check whether Phantom AI is up |
| `phantom mcp` | Let an agent manage your Phantom keys and billing over MCP. See [phantom-mcp](https://github.com/connortessaro/phantom-mcp) |
| `phantom bug`, `phantom feedback` | Report a bug, or send anything else to the Phantom team |
| `phantom docs` | Open the documentation |

`--json` and `--table` choose the output format. `phantom <command> --help` shows a command's flags.

## Where your keys and data go

- **Keys.** On a Mac, a saved key goes in the login Keychain. Elsewhere, or with `PHANTOM_KEYCHAIN=0`, Phantom writes it to a file under `~/.config/phantom` that only you can read. No command prints a key.
- **Request log.** `~/.config/phantom/local/requests.jsonl` gets one line per request: tier, model, times and token counts, never prompt or answer text. REPORT reads it. `phantom settings --log off` turns it off.
- **Improve AI model** is off by default and needs `phantom login`. When you turn it on, each request's full prompt and answer, with keys and common token patterns removed on your computer, go to Phantom AI with each command's name, the CLI version and your system. Phantom AI keeps them for 90 days to improve routing. Phantom also saves copies in `~/.config/phantom/local/traces/`. It shares nothing for `phantom:zdr` or other zero-data-retention models. `phantom settings shared-traces delete` deletes what you shared, and `DO_NOT_TRACK=1` stops all sharing.

## Environment variables

| Variable | Effect |
| --- | --- |
| `PHANTOM_API_KEY` | A Phantom AI key to use instead of the one `phantom login` saved |
| `PHANTOM_STATE_DIR` | Where Phantom keeps `local.json`, keys and logs (default `~/.config/phantom`) |
| `PHANTOM_KEYCHAIN` | `0` saves keys in files instead of the macOS Keychain |
| `PHANTOM_BASE_URL` | Phantom's server, `https://` only (default `https://phantom.codes/v1`) |
| `PHANTOM_CATALOG_URL` | Where the models.dev catalog comes from; `off` uses the saved or built-in copy |
| `DO_NOT_TRACK` | Any value but empty or `0` stops all sharing |

`phantom --help` lists them all.

## Development

Use Node 24 or newer and the Bun version in `binary/bun-version.txt`.

```sh
pnpm install
pnpm dev          # run the CLI from source with Bun
pnpm typecheck
pnpm test
pnpm build
```

`pnpm tui:browser` serves the workspace in a browser with a throwaway home folder, for checking screen changes. `./docs/walkthrough/record-gif.sh` re-records the GIF above from seeded sample data. `./docs/walkthrough/record-vhs.sh <output-base>` records a full-color MP4 and GIF of the four tabs with [VHS](https://github.com/charmbracelet/vhs), from the same data, with your shell's variables left out. [AGENTS.md](AGENTS.md) has the security rules and release steps.

Apache-2.0 licensed.
