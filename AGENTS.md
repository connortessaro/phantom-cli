# Working on the Phantom CLI

The Phantom CLI (`phantom`) is the Apache-2.0 command line for Phantom AI
([LICENSE](LICENSE)). It starts coding agents and routes their requests to the
user's own accounts with phantom: `phantom` (pi, OpenCode, Settings and Report),
`phantom pi|opencode|codex|claude`, `phantom login`, `phantom logout`,
`phantom settings`, `phantom report`, `phantom doctor`, `phantom status`,
`phantom docs`, `phantom mcp` (served by the separate public
`phantom-mcp` repository), and `phantom feedback` and `phantom bug`.
Its old name was pai.
Read the security rules below before changing code.

## Setup and checks

Use Node 24 or newer, and Bun at the version in `binary/bun-version.txt`. Run
`pnpm install` once at the repo root. The checkout runs on Bun
(`bun src/phantom.mts`, or `pnpm dev`), because the screens are JSX in `.tsx`
files and Node refuses JSX. `pnpm typecheck`, `pnpm test` and
`pnpm test --coverage` (thresholds in `vitest.config.mts`) run the checks.

To show a TUI change to a person, run `pnpm tui:browser` and give them the
`TUI_IN_BROWSER=` address it prints. It serves the TUI in a browser through `ttyd`
(`brew install ttyd`), on loopback only, with a temporary `HOME` and state folder,
the Keychain off and no variables from your shell. `--seed-state-dir <folder>` starts
from a copy of a state folder (a `local.json`, a `local/requests.jsonl`); `--port <n>`
changes the port. Use it whenever a screen changed.

Tests use stubbed fetch, a temporary `HOME` and state folder, and a stand-in for
the macOS Keychain. They never use saved user keys, the real Keychain, the
real `~/.claude` or another agent's config, or paid inference.

## Versions and the one-file binary

There is no npm release. When the catalog changes, run
`node scripts/update-catalog.mjs`; set the version in `src/core/version.mts` and
`package.json` by hand in the same PR.

`bun build --compile` turns `binary/entry.mts` into one file (`pnpm build:binary`, then `pnpm smoke:binary`). Phantom's router must never ship in it: phantom asks Phantom's server for each tier (`askPhantomForTier` in `src/local/decide.mts`), and `smoke-binary.mjs` fails when the file holds the router. Keep Bun's `.env` and `bunfig.toml` loading off in `scripts/build-binary.mjs`.

`install.sh` is the installer behind `curl -fsSL https://phantom.codes/install | sh`. The release workflow attaches it to each release, and phantom.codes redirects to the copy on the latest release, so a change reaches people with the next release. `test/install.test.ts` runs it against a fake releases server.

## Security rules

These are the places a bug counts as a vulnerability:

- **Saved secrets.** `phantom settings key set` saves an account's key,
  `phantom login` saves the Phantom key, and
  `phantom settings chatgpt login` saves the ChatGPT sign-in. On macOS a saved key
  goes in the login Keychain, and the file under `~/.config/phantom/` (or
  `PHANTOM_STATE_DIR`) holds only a pointer to the Keychain item. Elsewhere, or
  with `PHANTOM_KEYCHAIN=0`, the file holds the secret. Files are mode 600 and
  folders mode 700. local.json holds where a key comes from, never the key. A
  secret written with looser permissions, written elsewhere, or printed is a
  vulnerability. `phantom login` also saves the workspace id and a management
  token (`src/agents/management-session.mts`) the same way, and `phantom mcp`
  reads it.
- **The agent never holds the real key.** `phantom claude`, `codex`, `pi` and `opencode` start
  the agent with a one-run token for the local proxy or router, and the environment
  they pass on has no `PHANTOM_API_KEY`, no `PHANTOM_KEY`, no `PHANTOM_KEY_NAME`, and none of the
  variables local.json reads account keys from, nor any name in models.dev's `keyEnv` list
  for an account's provider. A change that puts a key in the
  agent's environment, arguments or files is a vulnerability. `phantom mcp` is
  the one exception, by design: a key its create and rotate tools make goes to
  the agent in the tool's answer, shown once. It never hands over the saved
  Phantom key or the management token.
- **Keys in output.** No command prints a key: not `settings show`, not the
  screens, not the routing line, not the hidden prompt (dots only). A name the
  person typed goes through `shown` in `src/local/keys.mts`, which masks a key
  pasted where a name belongs. A command that prints a key has a bug.
