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

1. Run `phantom` in your project and pick an agent on **Home**. If PHANTOM finds a supported key, you can review a suggested pair of models. Otherwise, open **Providers** to connect an account.
2. Check the models, billing account and routing destination. Press `m` to change the models or choose **Approve & start** to save the suggested defaults and approve this project for all four agents.
3. Open **Sessions** in another terminal to see live requests. Press `h` for history or run `phantom report`.

`phantom doctor` checks the setup and says how to fix each problem it finds.

### See a switch

Run `PHANTOM_SWITCHES=1 phantom pi` to print the first model and each change to stderr. After the run, open **Sessions** or run `phantom report --since 1h`. The report counts only tokens your providers reported. It marks partial totals and shows “usage unavailable” when none were measured.

Here’s the [synthetic build demo](https://github.com/connortessaro/phantom/blob/main/examples/routing.mjs) on Balanced. Run `pnpm demo` in the router checkout to step through it without making model calls.

```text
Start the build task | standard | fall_open | hold 0
Build runs out of memory | frontier | critical_error | hold 2
Read the build settings | frontier | capable_hold | hold 1
Reduce parallelism | frontier | capable_hold | hold 0
Build succeeds | standard | dimensions | hold 0
```

## The workspace

`phantom` opens on **Home**. Tab and Shift+Tab change tabs. Press `?` for help or `q` to quit.

- **Home** shows your project, agents, models and live sessions. Press `s` to inspect a session or `d` to review a one-time launch with the agent’s own account. The macOS binary also opens a menu bar monitor.
- **Sessions** lists live runs and their workers. Use ↑ and ↓ to see why PHANTOM chose a model. Press Enter to expand or collapse a run, `h` for usage history and `s` to return.
- **Providers** shows connected accounts. A check mark means PHANTOM found credentials. A provider can still reject them.
- **Settings** controls default models, Frontier use, the local request log and sharing. Balanced, More and Most correspond to the CLI presets `balanced`, `conservative` and `strict`.

## Use your usual agent command

Run `phantom shell --install` to add the helper to your Zsh or Bash startup file, then open a new terminal. To try it in one terminal, run `eval "$(phantom shell)"`. Existing aliases and functions take precedence. Run `phantom shell --remove` to remove the installed line.

In an approved project, `codex` with the helper uses the same routing as `phantom codex` and Home. Outside approved projects the helper starts agents directly. Explicit agent commands in scripts or with arguments retain one-time routing through your saved defaults when there is no approval.

Use `phantom connect --project` to review a project from the CLI. PHANTOM uses the nearest Git root, directory with `.agents/phantom.toml`, or previously approved project. With none of these, approval starts at the current directory. Subfolders inherit it until another project boundary. Existing single-agent approvals and `phantom connect codex` cover only that agent in that directory.

For optional defaults, use `~/.agents/phantom.toml`. A project can override individual defaults in `.agents/phantom.toml`. Only these three fields are supported. Use account names you’ve already configured.

```toml
standard = "openai:gpt-5.4-mini"
frontier = "openai:gpt-5.4"
sensitivity = "balanced"
```

PHANTOM keeps credentials and approvals outside the project. A change to the effective routing settings requires review before the next connected launch.

Press `o` on Home or run `phantom off` to block new routed requests across all projects. Model calls already underway can finish. New shell launches go directly to the agent. Run `phantom on` to restore routing. Use `phantom disconnect` to revoke project approval or `phantom disconnect codex` for one agent.

## Workers and project learning

When you approve worker routing, Claude Code, Codex, OpenCode and Pi workers can use either model. PHANTOM sends their message history and tool results to the same routing service as the parent. Each worker keeps its own routing history. Parallel calls can increase usage on your accounts.

PHANTOM recognizes up to 64 workers per run. It groups other identified helpers under **Helpers** and starts them on Standard.

| Agent tested | How PHANTOM distinguishes workers |
| --- | --- |
| Claude Code 2.1.353 | The session and worker IDs on delegated requests |
| Codex CLI 0.179.0 | The child thread ID and matching parent and session metadata |
| OpenCode 2.5.1 | Distinct parent and child session IDs |
| Pi 1.7.0 | A separate Pi process that inherits the launch environment and loads the same PHANTOM provider extension |

Claude Code, Codex and Pi need the listed versions for independent worker routing. Pi requests without a process label go to **Helpers**. Other clients that omit all worker metadata look like ordinary requests. A Pi extension that calls a separate provider directly sends no request to PHANTOM.

Run `phantom status --local` to see which connections need a worker review. Older approvals keep routing the main conversation. Review the project with `phantom connect --project` to enable the new workers.

Run `phantom report` to see how many requests came from the main conversation, workers, helpers and background jobs. A retry adds another provider attempt to the same request. **Unknown** means the log lacks a usable role. A routing history can belong to a worker, so its count cannot tell you how many tasks a person finished.

In the Codex 0.179.0 terminal, `/btw` starts a separate routing history for each side chat. In OpenCode 2.5.1, `/btw` appears under **Generation**. Titles in both clients start on Standard. PHANTOM also recognizes compaction in these clients and in Pi 1.7.0. It routes identified side questions and compaction separately from the main task and excludes them from project learning.

**Main** includes requests the client sends on the main channel without a separate role marker. In Claude Code 2.1.353 that can include side questions and compaction. In Pi 1.7.0 without extra extensions, `/btw` reached the model as ordinary prompt text.

With **Balanced** and local logging on, an approved project can favor Frontier sooner after repeated failed checks. PHANTOM looks for the same test, build, type check or lint command before and after Standard responds. For this signal it counts exit 0 as a pass and exit 1 as a failure. It skips other exits, missing client versions and results it cannot match to a call. A failed command can have many causes. It tells you little about who caused the failure.

PHANTOM keeps one result per kind of check per run. It compares up to eight recent retries over 30 days under matching conditions, including the client, version, model and available tools. If at least three retries failed and they account for at least 60% of those observations, PHANTOM requests **More** for that kind of failure. Your saved preset stays the same. Older records without a client label remain visible and inactive.

Run `phantom learning` to inspect each group. The local file keeps up to 128 results per project, including the agent, check category, time, result, correction status, local ID and settings fingerprints. It omits commands and their output. Use `phantom learning off` to pause learning for this project or set `PHANTOM_LEARNING=0` for a single launch. Turning off the local request log also disables learning on subsequent launches.

## Review an OpenCode result

Use `--review-file` when you want to judge the result yourself. Repeat it for each file, up to 32. Choose regular files under the folder where you start the task.

```sh
phantom task "Clarify the first setup step" --review-file README.md
```

Read the changes, then run the command from the receipt in the same folder. Replace `TASK_ID` with the ID it printed.

```sh
phantom task --review TASK_ID
phantom task --review TASK_ID accept
```

Use `reject` if the result needs work. PHANTOM keeps your decision separate from the automated grade. Without a check, that grade stays **unknown** and the original task exits with code 2. A change to a reviewed file or its metadata can make the decision **stale**. Start a new task to review a new revision.

The review command runs locally without a model call. PHANTOM keeps the relative filenames, a fingerprint of the files and your decision under `reviews/` in its state directory. Run `phantom task --review TASK_ID withdraw` to remove those details. The task ID, folder fingerprint, original grade and withdrawn status remain so a repeated command cannot restore the decision. Reviews do not affect routing. Anyone with write access to your local state can change them.

## Check an interrupted OpenCode task

Add `--checkpoint` when you start a task with a trusted contract. PHANTOM prints a task ID before the first check or model call.

```sh
phantom task --contract task.json --checkpoint
```

If you lose the terminal, open the same folder and run `phantom task --status`. It lists unfinished tasks, including any still running. Inspect a task with its ID.

```sh
phantom task --status TASK_ID
phantom task --recover TASK_ID --contract task.json --timeout-seconds 60
```

After the original command and its child process stop, `--recover` runs the checks on the **current files**. Use checks you trust and can safely repeat. They run with your permissions. PHANTOM refuses a changed contract or protected checker. PHANTOM makes no model calls during recovery. The original grade stays unknown, even if the recheck passes. A second recovery returns the saved grade if the result files still match. If a check times out or gives an unknown result, you can retry it.

Run `phantom task --abandon TASK_ID` to close an unfinished checkpoint permanently. This keeps your edits and any unresolved cost reservations. A new task has its own limits. Check pending charges before you start one.

PHANTOM stores counts, cost estimates, reservations, grades and fingerprints under `checkpoints/` in its local state directory. It omits the conversation, file contents and commands. You need your original files to recover a task. Anyone who can write to your local state can change a checkpoint.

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
| `phantom` | Open the agent list for this folder |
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
- **Request log.** `~/.config/phantom/local/requests.jsonl` records the role, tier, model, timing and reported usage for each request. PHANTOM assigns workers numbers within a run. The log excludes original worker IDs, prompts and answers. Use `phantom settings --log off` to disable logging.
- **Hosted routing** sends messages and tool results to PHANTOM to choose a tier, even when **Improve AI model** is off or `DO_NOT_TRACK=1` is set.
- **Improve AI model** is off by default. When you turn it on, the next agent session saves full prompts and answers, including code and tool output, in `~/.config/phantom/local/traces/`. The CLI filters keys and common token patterns before uploading traces to PHANTOM. It also sends command names, the CLI version and your operating system. PHANTOM keeps shared traces for up to 90 days to improve routing and models.
- **Turn off sharing** with `phantom settings --improve-ai-model off`. This stops new traces and uploads. Uploads in progress may finish. Run `phantom settings shared-traces delete` to delete all shared traces in your PHANTOM key's workspace. Existing local copies remain. Deleting shared traces leaves the setting unchanged.

## Environment variables

| Variable | Effect |
| --- | --- |
| `PHANTOM_STATE_DIR` | Where PHANTOM keeps `local.json`, keys and logs (default `~/.config/phantom`) |
| `PHANTOM_KEYCHAIN` | `0` saves keys in files instead of the macOS Keychain |
| `PHANTOM_BASE_URL` | PHANTOM's server, `https://` only (default `https://phantom.codes/v1`) |
| `PHANTOM_CATALOG_URL` | Where the models.dev catalog comes from; `off` uses the saved or built-in copy |
| `DO_NOT_TRACK` | Any value except empty or `0` blocks trace uploads and command telemetry. Hosted routing continues. With **Improve AI model** on, the CLI still saves local copies. |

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
