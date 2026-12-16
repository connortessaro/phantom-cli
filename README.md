# Phantom CLI

`phantom` starts pi, OpenCode, Codex and Claude Code. For each, phantom picks Standard or Frontier and sends each request to the provider you chose for that tier. Use your own provider keys, your ChatGPT plan, or Phantom AI.

[Phantom](https://phantom.codes)

## Install and start

You need the coding agent itself. The installer needs no Node. It puts `phantom` in `~/.local/bin`, adds that folder to your PATH, and checks the download against its published checksum. It runs on macOS, and on Linux with glibc 2.34 or newer:

```bash
curl -fsSL https://phantom.codes/install | sh
phantom
```

`phantom` shows three kinds of row: the agents that route on your own accounts (pi, OpenCode, Claude Code and Codex, each when it is installed), Settings and Report. Enter on an agent starts it; Report shows what routing did in the last day (`phantom report --since 1d`). Above the list, one line says where each tier goes and what still needs doing, for example:

```
Standard glm-5.4 on zai · Frontier gpt-6.1-sol on chatgpt · ! chatgpt needs sign-in
```

Setup has three steps. **Accounts** lists the accounts already signed in or with a key found on this computer, and takes a key for another account: type or paste it on that account's row and press Enter, and it is saved at once. **Phantom AI** offers its sign-in, or Skip. Without it, every step goes to Frontier. **Tiers** picks a model for Standard and for Frontier from the connected accounts, and Tab saves both. Shift+Tab goes back a step, and Esc leaves.

- **Use your own key.** In **Accounts**, choose **Vercel AI Gateway** or **Z.ai**, then **Save a key in Keychain**. Pick a model for Standard and Frontier. This works without a Phantom account.
- **Use free models.** In **Accounts**, choose **Phantom AI**, then **Sign in**. Create an account or sign in at Phantom.codes and approve the matching code. Back in the CLI, choose **Use free models** to set both tiers to `phantom:free`.

| Command | What it does |
| --- | --- |
| `phantom` | the installed agents, Settings and Report |
| `phantom pi`, `phantom opencode`, `phantom codex`, `phantom claude` | starts that agent without asking |
| `phantom settings` | the settings workspace: accounts, routing, agents and usage |
| `phantom login`, `phantom logout` | sign in to Phantom and save your key (free models in Settings, billing for `--server` runs), or remove it from this computer (see [Sign in and set up billing](#sign-in-and-set-up-billing)) |
| `phantom mcp` | lets an agent manage your Phantom keys, spend and billing, as the dashboard does (see [Manage your account from an agent](#manage-your-account-from-an-agent)) |
| `phantom report` | what routing did |
| `phantom replay` | other routing settings tried on saved traces (see [Improve AI model](#improve-ai-model-off-by-default)) |
| `phantom feedback`, `phantom bug` | send private feedback or a bug report to the Phantom team (see [Send feedback](#send-feedback)) |

Without a terminal (in a script or a pipe), `phantom` prints these as three lines and starts nothing.

## Settings

`phantom settings` at a terminal opens the settings workspace: a full-screen view with five tabs. Its older name, `phantom config`, still runs it and every form below. When you leave, the terminal shows what it showed before.

```
  phantom settings   Home   Accounts   Routing   Agents   Usage                        v1.10.0
                     ━━━━

   Standard                            │  Frontier                            │  Requests
   glm-5.4                             │  gpt-6.1-sol                         │  252
   Z.ai                                │  ChatGPT                             │  last 24 hours
```

- **Home** shows the Standard and Frontier models, and the last 24 hours' requests, tokens, share on Frontier and median latency, from the request log.
- **Accounts** lists ChatGPT, Z.ai, the Vercel AI Gateway, Phantom AI, any other account in `local.json`, and Anthropic, OpenAI, OpenRouter, DeepSeek or Z.ai's API when its provider's key variable is set in your shell. Each row shows whether its key is found or the account is signed in, where the key comes from, the tiers it is used for and its requests in the last day. Type in the filter to narrow the list, or press `/` on a row to go to it. The box under the table says where the focused account's key comes from and the one address it is sent to. Enter moves into the box's buttons. **Save a key in Keychain** asks for the key in a field that shows one dot per character, **Use a Keychain item** asks for the name of an item already in the macOS Keychain, and **Remove key** forgets a saved key. A key read from an environment variable has no **Remove key**: unset the variable in your shell to stop using it. On ChatGPT and Phantom AI, **Sign in** hands the terminal to the browser sign-in and comes back when it ends, and **Sign out** forgets the sign-in. Once signed in, Phantom AI's **Use free models** sets both tiers to `phantom:free`.
- **Routing** has Standard, Frontier and sensitivity under ROUTING, and the Improve AI model checkbox under DATA. The line under them explains the focused row. Enter opens a list. For a model, it holds every model your connected accounts offer, each beside its account; type to narrow it, or type `account:model`. With Phantom AI connected, a bar above the list names `phantom`, `phantom:free` and `phantom:zdr`, and the left and right arrows move between them. `phantom` lists every model, `phantom:free` only the free ones, and `phantom:zdr` only the ZDR ones, whose provider keeps no prompts or answers. The first three rows of the `phantom` list are the three routers themselves. An account is connected when its key is found, or when you are signed in to ChatGPT or Phantom AI. A row that differs from what is saved says "changed". **Save** and **Discard** come on once a row differs, beside how many changes are not saved, and Ctrl+S saves too. Save sends only the rows that changed. Space ticks the Improve AI model checkbox; it needs a Phantom sign-in, and turning it on shows what it shares and asks once more. Leaving the tab with changes not saved asks first.
- **Agents** shows whether pi, OpenCode, Claude Code and Codex are installed, and whether each routes on this computer or through Phantom's server. Enter on an installed one closes the workspace and starts it.
- **Usage** shows `phantom report` for the last day, 7 days or 30 days.

The arrow keys move between tabs and rows, Enter chooses, and Esc goes back one step: out of a list, then to the tab bar, then to Home, then out of the workspace. `r` reads the files again. Ctrl+C leaves with exit code 130. Below 60 columns or 16 rows, the workspace asks for a bigger window.

Each choice runs the same command a script would, and shows what the command printed in a box. The script forms are in `phantom settings --help`:

```bash
phantom settings --standard zai:glm-5.4 --frontier chatgpt:gpt-6.1-sol
phantom settings --standard phantom:free --frontier phantom:zdr
pbpaste | phantom settings key set gateway --stdin
phantom settings key use-keychain zai --service zai-api-key --keychain-account you
phantom settings key rm zai
phantom settings chatgpt login
phantom settings models gateway
phantom settings show
```

An account can be any provider in [models.dev](https://models.dev)'s catalog that takes an API key. Name it by its provider id, such as `deepseek`, and `key set` or a tier flag adds it to `local.json`:

```bash
echo "$DEEPSEEK_KEY" | phantom settings key set deepseek --stdin
phantom settings --standard deepseek:deepseek-v4-flash
```

Five names stand for a provider: `gateway` is the Vercel AI Gateway (`vercel`), `zai` is Z.ai's GLM Coding Plan (`zai-coding-plan`), `zai-api` is Z.ai's pay-as-you-go API (`zai`), `chatgpt` is the ChatGPT plan (`openai-chatgpt`), and `phantom` is Phantom AI, which signs in with `phantom login`, not a key. Phantom AI also names its three routers, `phantom`, `phantom:free` and `phantom:private`, and `phantom:zdr` is another name for `phantom:private`, which sends only to providers that keep no data and don't train on your prompts. `--standard phantom:zdr` and `--standard phantom:phantom:private` are the same flag, and `local.json` keeps the id, as it does for a file an older phantom wrote with `phantom-1`, `phantom-1:free` or `phantom-1:private`. Z.ai bills a coding plan key to the plan and a standard key to your balance, so each has its own account. A new account reads its key from the first variable models.dev lists for the provider, such as `DEEPSEEK_API_KEY`, unless another account already reads it; `key set` and `key use-keychain` pick another source. phantom sends each request to the Chat Completions URL models.dev lists for the model, with the key as `Authorization: Bearer`, and only to an `https://` URL or one on this computer. Each key account also keeps one address, `host` in `local.json`: the one models.dev gave when the account was made, or, for an account an older phantom made, the one it reaches the first time it runs (phantom says so once). When models.dev later names another address for the provider, phantom won't send the key there and stops before the agent starts; once you've checked the provider really moved, `phantom settings key trust <account> <address>` moves the key to the new address. phantom refuses a provider it can't reach yet, and says why: one that signs in with a plan (GitHub Copilot, GitLab, the Codex plan), one whose models don't speak Chat Completions, and one whose URL holds a value you fill in, such as Azure's resource name.

A tier flag names the account first, then the model. A model the account's own list doesn't have is refused; when the list can't be read (or comes from models.dev, as for every provider but the Gateway and the ChatGPT plan), phantom warns and writes it anyway. A model that doesn't speak Chat Completions is refused. `phantom settings show` prints the tiers, where each key comes from and whether it is found, and the Phantom AI and ChatGPT sign-ins, never a key.

Each provider's model list (the Gateway's and the ChatGPT plan's come from the provider), each model's Chat Completions URL, and which models read images come from [models.dev](https://models.dev)'s catalog, the one opencode reads. phantom saves a copy in `catalog/models-dev.json` in its settings folder and fetches a new one at most once a day. `phantom settings models` waits up to 10 seconds for it; `phantom pi`, `phantom opencode` and the settings workspace fetch it in the background; other commands never fetch. With no saved copy, phantom uses the one built into this version. The fetch sends no key and nothing about you, and `PHANTOM_CATALOG_URL=off` turns it off. `PHANTOM_CATALOG_URL` takes only an `https://` address, since the catalog says where keys go.

### Where the keys come from

Each key account reads its key from one place:

- **Saved in phantom.** `phantom settings key set <account>` asks for the key with hidden typing, or reads it from stdin with `--stdin`. On a Mac it goes in the login Keychain, and `local/keys/<account>` beside `local.json` holds only a pointer to it. Elsewhere that file holds the key, readable by you only. A key on the command line is refused, because shell history keeps it.
- **A Keychain item you already have** (macOS). `phantom settings key use-keychain zai --service <service> --keychain-account <account>` points the account at it without copying it. It is read with `security find-generic-password -s <service> -a <account> -w`, and it has to be readable when you run the command.
- **An environment variable.** Name it in `local.json` (`"key": { "from": "env", "name": "ZAI_API_KEY" }`). A tier flag that adds the account (`--standard zai:glm-5.4`) names the kind's usual variable, `ZAI_API_KEY` or `AI_GATEWAY_API_KEY`.

`phantom settings key rm <account>` forgets an account's key: a saved key is removed, and a Keychain item you made stays where it is. An agent won't start while a tier's account has no key, and phantom says which command fixes it.

### local.json

The settings live in `local.json`, beside your saved keys (`~/.config/phantom/`, or `PHANTOM_STATE_DIR`). Older versions used `~/.config/phantom-key/`: the first phantom command after an update moves that folder to `~/.config/phantom/` and leaves a link at the old name, so saved keys, the ChatGPT sign-in and the request log carry over. When moving isn't plainly safe (either name is a link you made, or `~/.config/phantom/` already holds other files), phantom keeps using `~/.config/phantom-key/` and says once why and how to finish. local.json holds names, never a key:

```json
{
  "accounts": {
    "gateway": { "kind": "vercel", "key": { "from": "saved" } },
    "zai": { "kind": "zai-coding-plan", "key": { "from": "keychain", "service": "zai-api-key", "account": "you" } },
    "chatgpt": { "kind": "openai-chatgpt" }
  },
  "tiers": {
    "standard": { "account": "zai", "model": "glm-5.4" },
    "frontier": { "account": "chatgpt", "model": "gpt-6.1-sol" }
  }
}
```

- `kind` is the account's provider id in [models.dev](https://models.dev)'s catalog: `vercel` (Vercel AI Gateway), `zai-coding-plan` (Z.ai's GLM Coding Plan), `openai-chatgpt` (your ChatGPT plan), `phantom` (Phantom AI, which signs in with `phantom login`), or another provider such as `deepseek`. phantom sends a key account's requests to the Chat Completions URL the catalog lists for the model, with the key as `Authorization: Bearer`, and stops at startup when the catalog gives no usable URL. A file an older phantom wrote says `gateway` or `chatgpt-plan`; those still work, and the next change phantom writes saves `vercel` and `openai-chatgpt`. Z.ai allows the plan only in the tools it supports, and phantom isn't one of them, so it says so at startup.
- `key` says where a key account's key comes from: `{ "from": "saved" }`, `{ "from": "env", "name": "..." }` or `{ "from": "keychain", "service": "...", "account": "..." }` (`account` is optional), and `null` until one is set. It holds a name, never a key. A file written before key sources existed says `"keyEnv": "ZAI_API_KEY"`; that still works, and the next change phantom writes turns it into `{ "from": "env", "name": "ZAI_API_KEY" }`.
- An `openai-chatgpt` account has no `key`: it uses the ChatGPT sign-in (`phantom settings chatgpt login`), refreshed as it nears its end. phantom translates each request to the plan's Responses API and the answer back, streamed or not.
- A `phantom` account uses the saved `phantom login` sign-in. While signed out, that tier returns a 503 with sign-in instructions.
- Each tier names one account and model. Phantom ignores `mode` and tier `fallback` fields in older files and drops them the next time it saves the settings.
- Without a usable ChatGPT sign-in, a ChatGPT plan tier returns a 503 that says to run `phantom settings chatgpt login`. If the plan refuses the sign-in, phantom returns the error and says on stderr whether signing in again will help.
- When the account answers 429 or 5xx with a valid `Retry-After` asking for a wait of up to a minute, phantom waits and tries the same account and model once more. The elapsed wait appears in `waited=` on the request's stderr line.
- When an account answers 429 and phantom doesn't wait, the agent gets a 429 whose message names the tier and the account, says when the account comes back if it said so, and says to wait or pick another account with `phantom settings`. The reset time comes from Z.ai's message, or from `Retry-After`. The ChatGPT plan gives none, so the message links https://chatgpt.com/settings/usage. Another provider's own words are quoted. The provider's error code and `Retry-After` stay on the answer. phantom never moves the tier to another account. A Phantom AI account's 429 or 402 reaches the agent as Phantom sent it, already in plain words. In `phantom pi`, the footer shows the same message.
- Each answer carries `x-phantom-local-tier`, `x-phantom-local-reason` and `x-phantom-local-request-id`, and each request prints one line to stderr with the tiers, account, model, status, tokens and total time, with no message text and no key.

### Improve AI model, off by default

phantom shares nothing about how you use it until you turn Improve AI model on:

```sh
phantom settings --improve-ai-model on    # share new requests and command runs
phantom settings --improve-ai-model off   # stop sharing
phantom settings shared-traces delete     # delete what this account shared
```

It needs a Phantom sign-in (`phantom login`), and turning it on prints what it shares, where it goes and how to turn it off and delete it. While it is on, each command you type sends phantom.codes its name (`pi`, `settings`, and `picker` for `phantom` alone), this CLI's version and your system, such as `darwin-arm64`; that run is counted in Vercel Web Analytics and nothing else. Each finished request also shares its full prompt and answer with Phantom AI after secrets are removed on your computer: the exact values of every key the CLI can resolve and common token patterns (provider keys, GitHub, Slack, AWS and Google credentials, JWTs, PEM private keys, Bearer tokens, URL userinfo and `NAME_KEY=value` assignments). Requests on `phantom:zdr`, or on a Phantom AI model the model list marks zero data retention, are never shared. Phantom keeps shared traces on its servers for 90 days and uses them to improve its routing and models; a daily job deletes older ones. Nothing written before you turned the setting on is shared. `DO_NOT_TRACK=1` (or any value but `0`) stops all sharing and telemetry whatever the setting says. A command the picker or the settings workspace runs for you isn't counted again, and the telemetry send waits at most 1.5 seconds and never stops a command or prints an error. `phantom settings show` says whether it is on.

## Start an agent

`phantom pi` starts pi with phantom running inside the same process, on a free port on 127.0.0.1, and points pi at it with the model `phantom`:

```bash
phantom pi -- -p "list the files in this folder"
# phantom: pi routes on this computer: Standard glm-5.4 on zai, Frontier gpt-6.1-sol on chatgpt (local.json)
# phantom: pi made 7 requests: 5 Standard (zai), 2 Frontier (chatgpt); log: ~/.config/phantom/local/requests.jsonl
```

Each request goes straight from your computer to the account its tier names. To pick the tier, phantom also sends the request's messages to phantom.codes on your Phantom key, which answers Standard or Frontier and keeps neither the messages nor the answer. A helper agent's request (such as Claude Code's Explore agent) stays on Standard without that call. With no Phantom key, `phantom pi` runs `phantom login` first at a terminal; in a script it says so once and picks Frontier for every request. When phantom.codes doesn't answer within 5 seconds, or refuses the key, that request goes to Frontier and pi warns once. pi holds no account key: the router reads them, and pi's environment leaves out the variables `local.json` reads keys from. pi gets only a token for this run, and the router refuses requests without it. If a tier's key is missing or `local.json` is broken, phantom stops before pi starts, and says which key is missing and the command that sets it.

A task with an image (a screenshot you attach, or an image a tool read) goes to a tier whose model reads images, for every step until your next message. Some don't, and drop the image without an error. phantom knows which from models.dev's catalog, and a Gateway model the catalog doesn't list from the Gateway's `vision` tag; a model neither one knows counts as able. A model that can't read images is told the image was left out, so its answer starts by saying it couldn't look at the image because your models don't have vision, then goes on from your text.

While pi runs, its footer shows who answered the last request and why, such as `phantom: Frontier, gpt-6.1-sol on chatgpt, a hard step`. When something goes wrong, pi shows a warning once: an account answered with an error or couldn't be reached, the ChatGPT sign-in isn't usable or was refused, phantom.codes gave no tier, or the request log or a trace couldn't be saved. The same warning shows again after 10 minutes if it's still happening. Switching pi to a model that isn't phantom's clears the footer line.

For the run, `phantom/phantom` joins the models you scoped in pi (your own `--models`, or `enabledModels` in pi's settings: the project's `.pi/settings.json` when pi trusts the project, else `settings.json` in pi's agent folder), so Ctrl+P and `/scoped-models` offer it next to them and you can switch back to it. phantom only reads pi's settings. With no scope, pi already offers every model, phantom included. phantom leaves pi's scope as it is, without phantom, in three cases: the scope already has a `phantom/` model; the project has its own scope and pi hasn't been told whether to trust the project yet (answer pi's question once, and the next run adds phantom); or a pattern has a comma, such as `claude-{sonnet,opus}*`, which `--models` can't carry (phantom says so when pi starts).

Pressing Ctrl+S in `/scoped-models` during a `phantom pi` run saves the scope pi shows, `phantom/phantom` included, into `enabledModels` in pi's agent `settings.json`. pi has no way to save it without that. Plain `pi` then has a pattern that matches no model. Later `phantom pi` runs see the saved `phantom/` model and add no second one. To remove it, delete `"phantom/phantom"` from `enabledModels` in pi's `settings.json` (`~/.pi/agent/settings.json`, unless `--agent-dir` or `PI_CODING_AGENT_DIR` moves it).

`phantom opencode` does the same for [OpenCode](https://opencode.ai):

```bash
phantom opencode                                   # OpenCode's own screen
phantom opencode -- run "list the files in this folder"
# phantom: opencode routes on this computer: Standard glm-5.4 on zai, Frontier gpt-6.1-sol on chatgpt (local.json)
# phantom: opencode made 3 requests: 2 Standard (zai), 1 Frontier (chatgpt); log: ~/.config/phantom-key/local/requests.jsonl
```

OpenCode gets a provider for this run only, in the `OPENCODE_CONFIG_CONTENT` variable, with the model `phantom-relay-3f9a/phantom`. The four letters after `phantom-relay-` are new for each run, so no setting in your own config can name that provider and change where it sends calls. OpenCode lays the run's config over your own `~/.config/opencode/opencode.jsonc`, which phantom never changes. Every other provider is turned off for the run, your own `phantom` provider included, so OpenCode's own jobs (session titles, summaries) go through phantom too. OpenCode runs on a server of its own for the run (`--standalone`), because its shared background server wouldn't see this run's provider. Its subagents' requests stay on Standard, as Claude Code's helper agents do.

Before each run phantom asks OpenCode, with the run's settings, which models it could use (`opencode models`) and which config files it read (`opencode debug config`). It does this in the folder OpenCode starts in, in a folder you name in the arguments, and, for a session you name with `-s` or `--session`, in the folder that session was started in, since OpenCode continues a session with that folder's settings. phantom stops before starting OpenCode, names the files and says what to remove, when:

- a model outside the run's provider is offered;
- a config file turns another provider on with `enabled_providers` or an `allow` rule in `policies`, even one with no key yet, because `/connect` in OpenCode's screen could add a key during the run;
- a config file changes the run's provider (an address, a model, a package);
- OpenCode can't say where a session named with `-s` lives, or doesn't answer within 30 seconds.

An agent or `small_model` that names another provider's model doesn't stop the run: OpenCode doesn't offer that model, so the agent runs on phantom. `phantom opencode -- -c` continues the last session of the folder phantom already checked.

What the check doesn't cover:

- **OpenCode plugins** run their own code inside OpenCode, and one can make its own network calls. phantom doesn't read or limit them.
- **Changes during a run.** phantom checks once, before OpenCode starts. If you edit an OpenCode config file during the run and OpenCode picks it up (`opencode reload`, for example), the new settings aren't checked.

A session saved during a run records the run's provider, which no longer exists after the run. If you later continue it with plain `opencode -c`, outside phantom, OpenCode continues it on your own default model. If that model is on a `phantom` provider that points at Phantom's server, the rest of that session is paid from your Phantom key, not routed on your accounts. Use `phantom opencode -- -c` to keep it routed here.

`phantom claude` and `phantom codex` route on this computer the same way:

```bash
phantom claude -- -p "list the files in this folder"
# phantom: claude routes on this computer: Standard glm-5.4 on zai, Frontier gpt-6.1-sol on chatgpt (local.json)
# phantom: claude made 4 requests: 3 Standard (zai), 1 Frontier (chatgpt); log: ~/.config/phantom/local/requests.jsonl
phantom codex -- exec "list the files in this folder"
```

Claude Code sends Anthropic Messages requests and Codex sends Responses requests. phantom turns each one into a Chat Completions request for the account its tier names, then turns the answer back into the agent's own format, streamed or whole, tool calls included. Claude Code gets the router's address in `--settings` and the run's token through `apiKeyHelper`, with the model `claude-code/phantom`. It runs on the accounts in `local.json`, not on a Claude Pro or Max sign-in. Tool search is off for the run, so Claude Code sends every tool with each request. Codex gets a provider for this run only, `phantom_run`, with the model `phantom`; Codex says it has no details for that model and uses its defaults. Requests from Claude Code's helper agents and from Codex's review and spawned agents stay on Standard.

Some parts of a request have no place in Chat Completions, so phantom leaves them out: thinking and reasoning, prompt-cache markers, server tools such as web search, and Codex's custom (freeform) tools. Images reach the model.

`--server` sends any of the four agents through Phantom's server instead, on your Phantom key (from `phantom login`, or `PHANTOM_API_KEY`), and phantom prints what the run cost when the agent exits. There, with a ChatGPT sign-in, Codex's `openai/` models run on your ChatGPT plan. With no `local.json` and a Phantom key, the agents go that way too. With no key, `--server` starts the sign-in at a terminal, and in a script it stops and says to run `phantom login`. With no routing and no key, no agent starts, and phantom says in one line to run `phantom settings`.

## Sign in and set up billing

Routing on your own accounts needs no Phantom account. `phantom login` is for Phantom's server: `--server` runs, billed monthly by Stripe for what your keys spend.

`phantom login` prints a link and a code, opens your browser, and waits. Check that the page shows the same code, sign in to your account, and approve. phantom saves the key on this computer (the macOS Keychain on a Mac) and never prints it. If the account has no billing set up, phantom says where to add a card: https://phantom.codes/keys#billing. `--no-browser` only prints the link, to open on another device.

Phantom AI offers `phantom:free` without prepaid credit. To set both tiers to it from a script, finish signing in and run:

```bash
phantom settings --standard phantom:free --frontier phantom:free
```

`phantom login` also saves a management token for your workspace, in the same place as the key, and never prints it. `phantom mcp` uses it. `phantom logout` removes the saved key and the token from this computer; the key still works until you revoke it on `/keys`.

## Manage your account from an agent

`phantom mcp` serves your Phantom dashboard to an agent over the Model Context Protocol (stdio), so you can ask the agent for what you would click in the dashboard at phantom.codes/keys. Run `phantom login` first. If you signed in before `phantom mcp` existed, run `phantom logout` and `phantom login` again, so this computer holds a management token.

In Claude Code, install the plugin: `/plugin marketplace add connortessaro/phantom-mcp`, then `/plugin install phantom@phantom`. In another agent, add a stdio MCP server with the command `phantom` and the argument `mcp`, or run the standalone `phantom-mcp` from [phantom-mcp](https://github.com/connortessaro/phantom-mcp).

The agent can read your balance, keys, spend by key, model and day, and recent requests. It can create, rename, limit, rotate and revoke keys, get the Stripe link to add a card or manage billing, list and revoke the computers and browsers that manage your workspace, and delete the workspace. Creating or rotating a key returns the new key to the agent, once, so the agent can store it where you ask. Tools that destroy something are marked destructive, so an agent that supports it asks before it runs them. Deleting is refused while the workspace bills, holds credit or has a request in flight.

phantom's own flags go before the agent's arguments, with `--` between them: `phantom codex -- exec "review this repository"`.

## See what routing did

Each request also adds one line of JSON to `requests.jsonl` in the `local` folder beside `local.json`. The line holds no message text, key or header:

```json
{"v":2,"at":"2026-11-28T10:00:00.000Z","id":"r_3f9a0c1b","run":"run_51c0e2aa","phantom":"1.6.3","sensitivity":"balanced","conversation":"c_8d2e41f0","messages":12,"stream":true,"picked":"standard","reason":"router:dimensions","account":"zai","model":"glm-5.4","fallback":false,"status":200,"outcome":"ok","ms":{"decide":4,"first_byte":310,"total":2840},"tokens":{"in":18210,"out":412},"signals":{"messages":12,"user_turns":1,"tool_calls":5,"tool_errors_last_turn":1,"images":0,"tokens_est":19020}}
```

- `picked` is the tier phantom chose, and the request went to it. Lines an older phantom wrote also hold `"sent"` or `"mode"`; `phantom report` reads them and ignores those fields.
- `v` is the line's shape (2). `run` is the same on every request one `phantom pi` made. `phantom` is the CLI's version, and `sensitivity` the setting phantom sent with each tier request.
- `reason` is why: `helper`, or what phantom.codes answered (`said-failed`, `agent-failed`, or `router:<source>`, where `source` is `dimensions`, `fall_open`, `override`, `capable_hold` or `unavailable`), or a rule phantom applied on top (`image` or `too-large`). `router:unavailable` means phantom.codes gave no tier, so the request went to Frontier. `signals` are counts read from the messages, never their text.
- Lines an older phantom saved also hold `router_version` and `router` (what the router said when it ran on this computer), and lines saved before that say `switchyard_sha`, `switchyard` and `switchyard:<source>`. `phantom report` and `phantom replay` read them all.
- `id` matches the answer's `x-phantom-local-request-id` header, so an error your agent shows can be found in the file.
- `conversation` groups one task's requests. It is a hash that means nothing outside the run that wrote it, and `null` when the request has no user message.
- `outcome` is `ok`, `upstream-error` (the account answered with an error status), `stream-failed` (the account's connection broke mid-answer), `client-closed` (your agent hung up first), `unreachable` (no account answered) or `not-signed-in` (a ChatGPT plan or Phantom AI tier without a usable sign-in). `status` is the account's status, or `null` when none answered.
- New lines record `"fallback": false`. For older lines with `"fallback": true`, `because` says why the first account failed, such as `zai:429`. `code` is the ChatGPT plan's error code when its answer was an error, or the network's reason (`ENOTFOUND`, `ECONNRESET`, `ETIMEDOUT`) when no account answered.
- `ms.decide` is the time phantom took to pick. `ms.first_byte` counts from the request's arrival to the account's first answer, and `ms.total` to the end of the answer. These three times are the whole trace: there is no OpenTelemetry and nothing is sent anywhere.
- Past 10 MB the file becomes `requests.1.jsonl`, replacing the older one, and a new file starts.
- `"log": false` in `local.json` turns the file off.

`phantom report` reads both files and prints the requests by tier, by account and model (tokens, median and 95th percentile total time, median first byte), the reasons, how many tasks (one per message you typed) ran on Frontier from the start, moved up to it partway or came back down, and failures. It also counts fallbacks from older logs. `--since 1h`, `1d`, `7d` or a UTC date such as `2026-11-28` narrows it, and `--json` prints it as JSON.

### Traces saved on this computer

While Improve AI model is on, phantom also saves the whole of every request and answer on this computer: the request body pi sent (system prompt, every message with its tool output and images, tools and the other fields) and the answer pi received (its text, the model's reasoning when the account sends it, every tool call with its arguments, the finish reason and usage). One file per day and `phantom pi` run in `local/traces/` beside `local.json` (mode 600, folder 700), up to 2 GB, past which the oldest files are deleted. pi sends the whole chat with every request, so a request that only adds to an earlier one in the same file is saved as its new messages and a pointer to that earlier request; `phantom replay` puts each request back together. No header, key or token goes in. `phantom settings --improve-ai-model off` stops both saving and sharing from the next agent you start (one already running keeps its setting until it ends), and what you shared can be deleted with `phantom settings shared-traces delete`. Saved files stay until removed with `rm -r ~/.config/phantom/local/traces`. `phantom pi`, `phantom report` and `phantom settings show` say whether it is on and where traces are saved.

`phantom replay` runs the saved traces through phantom's tier decision again, with no model call: once with the settings they were recorded with, as a check that the replay matches what happened, then with what you pass (`--sensitivity balanced|conservative|strict`, `--max-move-up-tokens <n>`, `--since`). It prints the requests that would change tier and the share on Frontier before and after. It needs a Phantom key, because each replayed request asks phantom.codes for its tier again, once in each of the two passes, with the trace's messages, which phantom.codes doesn't keep; a helper agent's request isn't sent. It stops at the first request phantom.codes doesn't answer. A run that started before `--since` is replayed from its start, so its holds are as they were live, and only its requests from then on are counted.

`phantom settings --sensitivity balanced|conservative|strict` sets how soon Phantom's router moves a task up to Frontier and how long it keeps it there (`"sensitivity"` in `local.json`, `balanced` unless set), from the next `phantom pi`.

phantom gets each tier from phantom.codes, which checks the failure words and then asks Phantom's router. The router runs only on Phantom's server: the CLI holds no copy of it, from the one-file download or a repo checkout.

## Check your setup

```bash
phantom doctor   # one line per check, and how to fix each problem
phantom status   # whether Phantom AI is up
phantom docs     # open this README in your browser
```

`phantom doctor` checks this computer: the Node version, that phantom's folder (`~/.config/phantom`, or `PHANTOM_STATE_DIR`) and every file in it are private to you, that `local.json` reads, that each account's key is where `local.json` says (it never prints the key), the ChatGPT sign-in when an account uses the plan, which agents are installed, whether there is a Phantom key, and whether Phantom AI answers. Each line starts with `✓`, `!` (a warning) or `✗`, and each problem ends with what to run. It exits 1 when any line is `✗`. Being offline is a warning.

`phantom status` asks phantom.codes (or `PHANTOM_BASE_URL`) whether it is up, and prints one line such as `Phantom AI is up (commit abc1234)`. It exits 1 when Phantom AI is down or can't be reached.

Neither sends a key or anything about your computer: the only calls are `GET /api/health` and `GET /api/version`. `--json` prints either as JSON. `phantom docs` opens the Phantom getting-started page; without a terminal it only prints the link.

## Send feedback

`phantom feedback` sends a bug report, a feature request or general feedback straight to the Phantom team. It goes to phantom.codes by email, not to a public issue. `phantom bug` is the same with Report a bug already picked.

```
$ phantom feedback
  ? What's on your mind? Report a bug
    An empty line ends the message.
  ? Message: phantom report shows nothing after an update

  ? Email (optional): Only used if you'd like a reply.
  ? Include your CLI version and system (such as darwin-arm64)? (y/N)

  This is everything phantom will send to the Phantom team:

    Type     Report a bug
    Message  phantom report shows nothing after an update

  ? Send feedback? (y/N) y
  Sent. Thank you for the feedback.
```

A message can be several lines, so a pasted error fits; an empty line ends it. The email and the CLI version and system go along only when you give them, and the default for both questions is no. phantom sends what the preview shows and nothing else: no key, no settings and no conversation. A key pasted into the message goes out masked, as `sk-phantom-****`. phantom.codes emails it to the team and keeps no copy.

In a script, give the answers as flags and `--yes` to send without asking: `phantom feedback --type bug|feature|general --message <text> [--email <address>] [--include-system] --yes`. Without a terminal and without `--yes`, phantom sends nothing.

## Output and exit codes

At a terminal, the screens are pickers (arrow keys, Enter, Esc to go back). Through a pipe, scripts and agents get JSON on stdout and errors on stderr. `--json` prints JSON at a terminal, and `--table` draws the screen in a pipe. phantom refuses a flag it doesn't know; `phantom <command> --help` lists each command's flags.

Exit codes: 0 for success (and for Esc), 1 for an error, 130 for Ctrl+C. An agent run returns the agent's exit code.

<details>
<summary><strong>Development and contributing</strong></summary>

This repo is the CLI source. It uses pnpm:

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm test --coverage
```

Tagged releases build the one-file binaries and attach them to GitHub Releases, which is where `https://phantom.codes/install` downloads them from.

Report a security problem privately to security@phantom.codes, not in a public issue.

</details>

phantom is free software under the [Apache License 2.0](LICENSE).
