import type { CommandInput } from '../core/helpers.mts';
import { agentCommand } from '../agents/command.mts';
import { CLAIMS } from '../core/claims.mts';
import { feedbackCommand } from './feedback.mts';
import { replayCommand, reportCommand, settingsCommand } from '../local/command.mts';
import { doctorCommand } from './doctor.mts';
import { docsCommand } from './docs.mts';
import { statusCommand } from './status.mts';

const { defaultSetting, retentionDays } = CLAIMS.improveAiModel;

export type CommandDefinition = {
  name: string;
  otherNames?: readonly string[];
  handler: (input: CommandInput) => Promise<number>;
  help: string;
};

export const COMMANDS: readonly CommandDefinition[] = [
  {
    name: 'pi', handler: agentCommand,
    help: `  pi [-- <pi arguments>]
                                    start pi. With routing set up (phantom
                                    settings), phantom on this computer asks
                                    Phantom AI for each request's tier, with this
                                    computer's Phantom key (made the first time,
                                    with no account), and sends the request to
                                    the account and model local.json names for
                                    that tier. phantom/phantom joins your pi model
                                    scope for the run. Ctrl+S in /scoped-models
                                    saves it into pi's settings.json; remove it
                                    there for plain pi`,
  },
  {
    name: 'opencode', handler: agentCommand,
    help: `  opencode [-- <opencode arguments>]
                                    start OpenCode, the same way phantom pi starts
                                    pi: with routing set up (phantom settings),
                                    phantom on this computer sends each request to
                                    the account and model local.json names for its
                                    tier. OpenCode gets a provider for this run
                                    only, and your OpenCode config file is left as
                                    it is. phantom stops before starting it when
                                    your OpenCode settings (in this folder, a
                                    folder you name, or the folder of a session
                                    named with -s) would let it call another
                                    provider, even one with no key yet, or would
                                    change the run's provider. Not covered:
                                    OpenCode plugins run their own code and can
                                    make their own calls, and config you change
                                    during the run (opencode reload) isn't
                                    checked. A later plain opencode -c, outside
                                    phantom, continues on your own default model.
                                    For one answer:
                                    phantom opencode -- run "<prompt>"`,
  },
  {
    name: 'codex', handler: agentCommand,
    help: `  codex [-- <codex arguments>]
                                    start Codex, the same way phantom pi starts
                                    pi: with routing set up (phantom settings),
                                    phantom on this computer answers Codex's
                                    Responses requests from the account and model
                                    local.json names for each tier. Codex gets a
                                    provider for this run only. For one answer:
                                    phantom codex -- exec "<prompt>"`,
  },
  {
    name: 'claude', handler: agentCommand,
    help: `  claude [-- <claude arguments>]
                                    start Claude Code, the same way phantom pi
                                    starts pi: with routing set up (phantom
                                    settings), phantom on this computer answers
                                    Claude Code's Anthropic Messages requests from
                                    the account and model local.json names for
                                    each tier, not from a Claude Pro or Max
                                    sign-in. For one answer:
                                    phantom claude -- -p "<prompt>"`,
  },
  {
    name: 'settings', otherNames: ['config'], handler: settingsCommand,
    help: `  settings                          the workspace, at a terminal, open on
                                    Settings (each tier's model, sensitivity,
                                    the request log and Improve AI model); its
                                    other tabs are Agent, Providers (a key or
                                    the ChatGPT sign-in) and Report. Each
                                    choice runs one of the commands below

  For scripts and agents:
  settings --standard <account>:<model> [--frontier <account>:<model>]
                                    set each tier's account and model, such as
                                    --standard zai:glm-5.4; the model is checked
                                    against the account's list. A name not in
                                    local.json adds that account: gateway, zai
                                    (the coding plan), zai-api, chatgpt, or a
                                    provider id from models.dev, such as deepseek
  settings --sensitivity balanced|conservative|strict
                                    how soon the router moves a task up to
                                    Frontier and how long it stays (default
                                    balanced; strict moves up soonest), from
                                    the next phantom pi
  settings --log on|off             save each request in local/requests.jsonl
                                    on this computer (on by default; Report
                                    reads it)
  settings --improve-ai-model on|off
                                    share the full prompt and answer of every
                                    request, with keys and common token
                                    patterns removed on this computer, and
                                    each command's name, this CLI's version and
                                    your system with Phantom AI, which keeps
                                    them for ${retentionDays} days to improve its routing and
                                    models (${defaultSetting} by default). Traces are also
                                    saved in local/traces beside local.json.
                                    DO_NOT_TRACK=1 stops all sharing whatever
                                    this says
  settings shared-traces delete     delete everything this computer shared with
                                    Improve AI model from Phantom's servers
  settings show                     the tiers, where each key comes from and
                                    whether it is found (never the key), the
                                    ChatGPT sign-in and the Phantom key
  settings models [<account>]       the models each account offers
  settings key set <account> [--stdin]
                                    save an account's key in phantom (the macOS
                                    Keychain on a Mac): asks with hidden typing,
                                    or reads it from stdin with --stdin. Adds the
                                    account when local.json lacks it
  settings key use-keychain <account> --service <name> [--keychain-account <name>]
                                    read the key from a Keychain item you already
                                    have, without copying it (macOS)
  settings key rm <account>         forget the account's key; a Keychain item stays
  settings key trust <account> <address>
                                    send the account's key to the new address
                                    models.dev gives for its provider. phantom
                                    sends a key only to the address it first
                                    used, and asks for this when it changes
  settings chatgpt login [--no-browser] | logout
                                    sign in with ChatGPT in the browser, so a tier
                                    can run on your ChatGPT plan (--no-browser
                                    prints the link), or sign out`,
  },
  {
    name: 'report', handler: reportCommand,
    help: `  report [--since <when>]           sum up the saved requests: tiers, each account
                                    and model's tokens and times, reasons,
                                    tasks and failures. <when>
                                    is 1h, 1d, 7d or a date such as 2026-11-28`,
  },
  {
    name: 'replay', handler: replayCommand,
    help: `  replay [--since <when>] [--sensitivity balanced|conservative|strict]
         [--max-move-up-tokens <n>]
                                    run the saved traces (phantom settings
                                    --improve-ai-model on) through phantom's
                                    tier decision again,
                                    with no model calls: first with the settings
                                    each was recorded with (a self-check), then
                                    with the ones given. Prints the requests that
                                    change tier and the Frontier share before and
                                    after. Each replayed request asks Phantom AI
                                    for its tier once per pass, so two calls per
                                    traced request, sending its messages, which
                                    Phantom AI doesn't keep`,
  },
  {
    name: 'feedback', handler: feedbackCommand,
    help: `  feedback [--type bug|feature|general] [--message <text>]
           [--email <address>] [--include-system] [--yes]
                                    send private feedback to the Phantom team. At
                                    a terminal it asks what kind, your message, an
                                    email for a reply (optional) and whether to add
                                    your CLI version and system, then shows all of
                                    it and sends only when you say yes. It sends no
                                    keys, settings or conversations, and masks a key
                                    pasted into the message. In a script, give
                                    --type and --message, and --yes to send`,
  },
  {
    name: 'bug', handler: feedbackCommand,
    help: `  bug [--message <text>] [--email <address>] [--include-system] [--yes]
                                    phantom feedback with Report a bug already
                                    picked`,
  },
  {
    name: 'doctor', handler: doctorCommand,
    help: `  doctor                            check this computer's setup, one line each:
                                    Node, that the state folder is private to
                                    you, local.json, each account's key (never
                                    shown), the ChatGPT sign-in, the agents
                                    installed, the Phantom key, and whether
                                    Phantom AI answers. ✓ is fine, ! a warning,
                                    ✗ a problem; each problem says how to fix it.
                                    Exits 1 when any line is ✗. The only call it
                                    makes is the one phantom status makes`,
  },
  {
    name: 'status', handler: statusCommand,
    help: `  status                            ask Phantom AI whether it is up, with no key,
                                    and print one line: up with its commit, or
                                    why not. Exits 1 when it is down or can't
                                    be reached`,
  },
  {
    name: 'docs', handler: docsCommand,
    help: `  docs                              open the CLI's documentation (its README on
                                    npm) in the browser. Without a terminal it
                                    only prints the link`,
  },
];

export function findCommand(name: string): CommandDefinition | undefined {
  return COMMANDS.find((entry) => entry.name === name || entry.otherNames?.includes(name));
}
