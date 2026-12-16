---
name: phantom-ai
description: Run the phantom CLI to start a coding agent (pi, Codex, Claude Code) routed by phantom, or to set which account and model each tier uses, save or point at an account's key, sign in to the ChatGPT plan, and see what routing did. Use when the user asks for Phantom, phantom, routing their agent's requests to their own accounts, or a tier's model.
---

# Phantom

The Phantom CLI (`phantom`) starts coding agents and routes their requests to accounts the user already pays for: the Vercel AI Gateway, Z.ai's GLM Coding Plan or their ChatGPT plan, or on Phantom AI's free models after `phantom login`. phantom asks Phantom AI (phantom.codes) for each request's tier, Standard for most and Frontier for the hard ones, on the user's Phantom key, and sends the request to the account and model the user set for that tier. When you run phantom, its output goes through a pipe, so commands print JSON; add `--table` for the screen a person sees. phantom refuses flags it doesn't know, so check `phantom <command> --help` for the names.

## See what is set up

```bash
phantom settings show
phantom settings models gateway
phantom doctor
```

When something doesn't work, run `phantom doctor` first: one JSON entry per check (`ok`, `warn` or `fail`), each problem with the command that fixes it, and exit 1 on any `fail`. `phantom status` says whether Phantom AI itself is up.

`settings show` prints each tier's account and model, each key account with where its key comes from and whether it is found, the Phantom AI and ChatGPT sign-ins, and whether a Phantom key is there for tier picks. It never prints a key. `settings models [<account>]` lists the models an account offers.

## Use Phantom AI free models

Ask the user to open `phantom settings`, choose **Accounts**, then **Phantom AI**. They can create a Phantom.codes account or sign in in their browser, then choose **Use free models** in the CLI. That sets both tiers to `phantom:free`. Users can also sign in with `phantom login`.

## Change the tiers

```bash
phantom settings --standard zai:glm-5.4
phantom settings --frontier chatgpt:gpt-6.1-sol
```

A tier flag names the account, then the model. A model the account's list doesn't have is refused, and local.json stays as it was. The account and model on the tier phantom picks handle the request. A 429 or 5xx that asks for a wait of up to a minute in `Retry-After` gives that same account and model one more try. Any other 429 comes back as an error that names the tier and account at its limit and when it comes back, if the account said. phantom never moves a tier to another account, so the fix is to wait or to point the tier elsewhere with `phantom settings`.

## Keys

```bash
phantom settings key use-keychain zai --service <service> --keychain-account <account>
phantom settings key rm zai
```

Never ask the user to paste a key into chat, and never put one on a command line. To save a key in phantom, have the user run `phantom settings key set <account>` in their own terminal: it asks with hidden typing. A script can pipe a key in with `--stdin`, from a place the user named. `use-keychain` points an account at a macOS Keychain item the user already has, without copying it.

To use the ChatGPT plan, the user signs in in their browser: have them run `phantom settings chatgpt login` themselves.

## Start an agent

```bash
phantom pi -- -p "list the files in this folder"
phantom codex -- exec "review this repository"
phantom claude
```

phantom's own flags go before the agent's arguments, with `--` between them. `phantom pi`, `phantom opencode`, `phantom claude` and `phantom codex` route on this computer through phantom when local.json exists, and ask Phantom AI for each tier on the Phantom key; with no key they sign in first at a terminal, and in a script they pick Frontier for every request until the user runs `phantom login` themselves. With `--server`, or with no local.json and a key in `PHANTOM_API_KEY`, they go through Phantom's server on that key. With neither, phantom stops and says to run `phantom settings`.

## See what routing did

```bash
phantom report --since 1d --table
```

It sums up the saved requests: by tier, by account and model with tokens and times, the reasons, and failures. It also counts fallbacks from older logs. The log holds no message text and no key. phantom stores and shares message text only when the user turns on Improve AI model (`phantom settings --improve-ai-model on`, which needs `phantom login`, off by default): then every full prompt and answer, with secrets removed on the computer, is shared with Phantom AI for up to 90 days and saved on their computer in `local/traces/` beside `local.json`. Turn it on only when the user asks; `phantom settings --improve-ai-model off` stops sharing and saving from the next `phantom pi` (one already running keeps its setting until it ends), and `phantom settings shared-traces delete` deletes what they shared from Phantom's servers.

## Rules for running phantom

- Never print, log or repeat a key. No phantom command prints one; keep it that way.
- Change phantom's settings with `phantom settings`. Don't edit its files by hand unless the user asks.
- Ask before changing a tier the user didn't ask to change.
- If the user wants to keep using their agent's own subscription, do that. Route through phantom only when they ask for it.
