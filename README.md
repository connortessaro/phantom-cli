# PHANTOM CLI

`phantom` starts your coding agent (pi, OpenCode, Claude Code or Codex) and routes each of its requests to one of two models you choose: **Standard** for routine work, **Frontier** for harder tasks. The requests go to your own accounts: your provider keys or your ChatGPT plan.

![PHANTOM CLI walkthrough](docs/walkthrough.gif)

[PHANTOM](https://phantom.codes) · [Releases](https://github.com/connortessaro/phantom-cli/releases)

## Install

```sh
curl -fsSL https://phantom.codes/install | sh
```

[`install.sh`](install.sh) installs one file, `phantom`, in `~/.local/bin` on macOS or Linux (arm64 or x64), after checking it against the release's SHA-256 checksum. Set `PHANTOM_INSTALL_DIR` to install somewhere else, or `PHANTOM_VERSION` to pin a release.

## Quick start

For each routing decision the CLI sends message history, including tool results, to the hosted PHANTOM tier API. This happens even with **Improve AI model** off. That setting controls sharing for training. Your provider handles the model request.

1. Run `phantom`. Under **PROVIDERS**, connect the accounts you want to use: a key for a provider such as Z.AI or the Vercel AI Gateway, or your ChatGPT plan.
2. Under **SETTINGS**, pick a model for Standard and one for Frontier.
3. Under **AGENT**, pick an agent and press Enter. Or start one with `phantom pi`, `phantom opencode`, `phantom claude` or `phantom codex`.
4. Under **REPORT**, or with `phantom report`, see which tier each request went to and what it cost in tokens and time.

`phantom doctor` checks the setup and says how to fix each problem it finds.

### See a switch

Run `PHANTOM_SWITCHES=1 phantom pi` to print the first model and each change to stderr. After the run, open **REPORT** or run `phantom report --since 1h`. The report counts only tokens your providers reported. It marks partial totals and shows “usage unavailable” when none were measured.

Here’s the [synthetic build demo](https://github.com/connortessaro/phantom/blob/main/examples/routing.mjs) on Balanced. Run `pnpm demo` in the router checkout to step through it without making model calls.

```text
Start the build task | standard | fall_open | hold 0
Build runs out of memory | frontier | critical_error | hold 2
Read the build settings | frontier | capable_hold | hold 1
Reduce parallelism | frontier | capable_hold | hold 0
Build succeeds | standard | dimensions | hold 0
```

## The workspace

`phantom` opens on **OVERVIEW**. Use Tab or the arrow keys to change tabs. Press `?` for help and `q` to quit.

- **OVERVIEW** displays routing status and active sessions. Press Enter to review a folder connection or `o` to turn routing on or off. The macOS binary also opens a menu bar monitor.
- **AGENT**: start an agent, and see both tiers and the last 24 hours of requests.
- **PROVIDERS**: connect and remove accounts. `✓` means PHANTOM found that account's key on this computer.
- **SETTINGS**: the model for each tier, **Sensitivity** (how soon a task moves up to Frontier: balanced, conservative or strict), the local request log, and Improve AI model.
- **REPORT**: requests per hour over 24 hours, or per day over 7 or 30 days, with the split between tiers and the tokens and latency for each model.

`phantom settings` opens the workspace on SETTINGS.

## Use your usual agent command

From the folder you want to connect, run `phantom` and press Enter on **OVERVIEW**, or run `phantom connect codex`. Review the folder, both models, and where PHANTOM sends requests.

After approving, run `eval "$(phantom shell)"` in your Bash or Zsh terminal. Then launch your agent from that folder as usual. The shell helper leaves existing aliases and functions in place. Run `phantom status --local --json` to check whether PHANTOM has observed any requests.

Use `phantom connect codex --frontier-limit 0` to block Frontier model calls for that connection. Set a whole number for a per-launch attempt cap. The cap counts retries. Omit the option to keep a saved cap, or choose `unlimited` to remove it.

`phantom off` blocks new routed requests and lets model calls already underway finish. New shell launches go directly to the agent. Run `phantom on` to restore your approved connections, or `phantom disconnect codex` to remove approval for Codex in the current folder.

## Routing

`phantom claude`, `codex`, `pi` and `opencode` start the agent with a token for a router that runs on your computer. For each request, the router asks PHANTOM which tier to use, then sends the request to that tier's account and model. The agent never holds your keys, and its own config files stay unchanged.

PHANTOM answers on a PHANTOM key. The first time phantom asks for a tier, it gets a key for this computer from phantom.codes and saves it, so you don't need an account. When PHANTOM can't answer, each task keeps its tier or uses Standard.

Pass arguments to the agent after `--`:

```sh
phantom claude -- -p "explain this repo"
```

## Commands

| Command | What it does |
| --- | --- |
| `phantom` | Open the workspace on OVERVIEW |
| `phantom pi`, `opencode`, `claude`, `codex` | Start that agent with routing |
| `phantom settings` | Open the workspace on SETTINGS |
| `phantom settings --standard <account>:<model>` | Set a tier from a script, for example `--standard zai:glm-5.4`. `--frontier` sets the other tier |
| `phantom settings key set <account>` | Save an account's key |
| `phantom settings show` | Print the tiers, where each key comes from and whether it was found. Never prints a key |
| `phantom settings models [<account>]` | List the models an account offers |
| `phantom report [--since 1h\|1d\|7d\|<date>]` | Sum up the saved requests by tier, model and reason |
| `phantom replay` | Run saved traces through the tier decision again, to see how other settings would route them |
| `phantom doctor` | Check this computer's setup |
| `phantom status` | Check whether the hosted PHANTOM service is up |
| `phantom status --local` | Show routing mode, sessions and this folder's approvals |
| `phantom bug`, `phantom feedback` | Report a bug, or send anything else to the PHANTOM team |
| `phantom docs` | Open the documentation |

`--json` and `--table` choose the output format. `phantom <command> --help` shows a command's flags.

## Where your keys and data go

- **Keys.** On a Mac, phantom saves keys, the PHANTOM key included, in the login Keychain. Elsewhere, or with `PHANTOM_KEYCHAIN=0`, phantom writes each to a file under `~/.config/phantom` that only you can read. No command prints a key.
- **Request log.** `~/.config/phantom/local/requests.jsonl` gets one line per request: tier, model, times and token counts, never prompt or answer text. REPORT reads it. `phantom settings --log off` turns it off.
- **Improve AI model** is off by default. When you turn it on, phantom removes keys and common token patterns from each request's full prompt and answer on your computer, then sends them to PHANTOM on this computer's PHANTOM key, with each command's name, the CLI version and your system. PHANTOM keeps them for 90 days to improve its routing and models. PHANTOM also saves copies in `~/.config/phantom/local/traces/`. `phantom settings shared-traces delete` deletes what you shared, and `DO_NOT_TRACK=1` stops all sharing.

## Environment variables

| Variable | Effect |
| --- | --- |
| `PHANTOM_STATE_DIR` | Where PHANTOM keeps `local.json`, keys and logs (default `~/.config/phantom`) |
| `PHANTOM_KEYCHAIN` | `0` saves keys in files instead of the macOS Keychain |
| `PHANTOM_BASE_URL` | PHANTOM's server, `https://` only (default `https://phantom.codes/v1`) |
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

`pnpm tui:browser` serves the workspace in a browser with a throwaway home folder, for checking screen changes. [AGENTS.md](AGENTS.md) has the security rules and release steps.

Apache-2.0 licensed.
