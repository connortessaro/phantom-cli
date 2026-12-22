import type { CommandInput } from '../core/helpers.mts';
import { AGENTS, type Agent } from '../agents/command.mts';
import { taskCommand } from '../agents/task.mts';
import { CLAIMS } from '../core/claims.mts';
import { feedbackCommand } from './feedback.mts';
import { replayCommand, reportCommand, settingsCommand } from '../local/command.mts';
import { doctorCommand } from './doctor.mts';
import { docsCommand } from './docs.mts';
import { connectionCommand, launchAgent, routingModeCommand, shellCommand } from '../bridge/connection.mts';
import { statusCommand } from './status.mts';
import { learningCommand } from './learning.mts';

const { defaultSetting, retentionDays } = CLAIMS.improveAiModel;

/**
 * The flags a command takes. phantom refuses any other flag for a checked command, besides
 * --table, --json and --help, and passes everything after an agent's name to the agent.
 */
export type CommandFlags = { kind: 'checked'; names: readonly string[] } | { kind: 'passed-to-agent' };

export type CommandDefinition = {
  name: string;
  otherNames?: readonly string[];
  skipTelemetry?: boolean;
  handler: (input: CommandInput) => Promise<number>;
  help: string;
  flags: CommandFlags;
};

const AGENTS_IN_HELP: readonly Agent[] = ['pi', 'opencode', 'codex', 'claude'];

export const COMMANDS: readonly CommandDefinition[] = [
  { name: 'learning', handler: learningCommand, skipTelemetry: true, flags: { kind: 'checked', names: ['confirm'] },
    help: `  phantom learning [--json]         show this project's local check history
  phantom learning off              stop learning here while keeping history
  phantom learning on               resume for approved agents on their next launch
  phantom learning correct ID pass|fail --confirm
                                    correct one repeated check
  phantom learning forget ID --confirm
                                    remove one observation
  phantom learning reset --confirm  clear this project's history across model settings

  Balanced can favor Frontier after a check fails again following Standard.
  Each category uses up to eight results from the past 30 days. At least three
  must have failed again, accounting for 60% or more of the results.
  These observations describe repeated checks. Task completion is separate.` },
  { name: 'connect', handler: connectionCommand, skipTelemetry: true, flags: { kind: 'checked', names: ['confirm', 'project'] },
    help: `  connect                           detect provider variables without sending keys
  connect --project [--confirm]      enable all agents in this project
  connect <agent> [--confirm]
                                    review the launch folder, models and sharing
                                    settings. --confirm enables this folder.
                                    Run eval "$(phantom shell)" in Bash or Zsh.
                                    Launch from this folder to use PHANTOM.
                                    This does not restrict files the agent can read.` },
  { name: 'disconnect', handler: connectionCommand, skipTelemetry: true, flags: { kind: 'checked', names: [] },
    help: '  disconnect [agent]                disconnect a project or a single agent' },
  { name: 'shell', handler: shellCommand, skipTelemetry: true, flags: { kind: 'checked', names: ['require-connection', 'direct', 'install', 'remove'] },
    help: `  shell --install                   enable approved projects in new Bash or Zsh terminals
  shell --remove                    remove the helper from your shell profile
  shell <agent> --direct --         launch once without PHANTOM
  eval "$(phantom shell)"            enable connected agents in Bash or Zsh.
                                    Add that line to your shell profile to keep it.
                                    Existing aliases and functions take precedence.
                                    Use command codex for a direct launch.
  shell <agent> --require-connection -- [<agent arguments>]
                                    start through an approved connection.` },
  { name: 'on', handler: routingModeCommand, skipTelemetry: true, flags: { kind: 'checked', names: [] },
    help: '  on                                turn PHANTOM routing on' },
  { name: 'off', handler: routingModeCommand, skipTelemetry: true, flags: { kind: 'checked', names: [] },
    help: '  off                               stop new routed requests and launch shell agents directly' },
  { name: 'pause', handler: routingModeCommand, skipTelemetry: true, flags: { kind: 'checked', names: [] },
    help: '  pause                             temporarily block new routed requests' },
  { name: 'resume', handler: routingModeCommand, skipTelemetry: true, flags: { kind: 'checked', names: [] },
    help: '  resume                            resume paused routing' },
  {
    name: 'task', handler: input => taskCommand(input, launchAgent), skipTelemetry: true,
    flags: { kind: 'checked', names: ['max-usd', 'max-requests', 'timeout-seconds', 'protect-check', 'contract', 'retry-on-failure', 'check-only', 'check-first', 'review-file', 'review', 'checkpoint', 'status', 'recover', 'abandon'] },
    help: `  phantom task "<goal>" [--max-usd AMOUNT] [--max-requests N] [--timeout-seconds N] [--json]
    [--review-file FILE] [--protect-check FILE] [-- program args...]
  phantom task --review TASK_ID [accept|reject|withdraw] [--json]
  phantom task --contract FILE --check-only [--timeout-seconds N] [--json]
  phantom task --contract FILE [--check-first] [--retry-on-failure] [--max-usd AMOUNT]
    [--max-requests N] [--timeout-seconds N] [--review-file FILE] [--checkpoint] [--json]
  phantom task --status [TASK_ID] [--json]
  phantom task --recover TASK_ID --contract FILE [--timeout-seconds N] [--json]
  phantom task --abandon TASK_ID [--json]
  Use --checkpoint to save local counts and cost reservations as you work.
  Use --status by itself to find unfinished tasks in this folder.
  After an interruption, --recover runs your trusted checks on the current
  files without calling a model. Unknown charges stay reserved. Use --abandon
  to close an unfinished checkpoint permanently and keep the files as they are.
  Add --review-file for each result you want to judge after OpenCode exits.
  Run --review from this folder. Check the named files before you decide.
  Your decision stays local and leaves the automated grade unchanged.
  Withdraw to clear the decision, relative filenames and file fingerprint.
  Use --check-only to run trusted checks without starting a model.
  Use --check-first for repairs to existing files. OpenCode starts only
  after a confirmed failure with no unknown results. It sees which criteria
  passed and failed. Checks share the deadline. A pass on current files
  earns no model credit.
  Use --max-usd 10 to cap routed model calls at published list prices.
  Supports direct OpenAI text calls to GPT-5.4 mini (2026-03-17) and
  GPT-5.4 (2026-03-05). With a cap, PHANTOM uses those snapshots and
  reserves the full context and output allowance before each call.
  Missing usage keeps the reserve. Unsupported requests stop the task.
  This excludes external tools, taxes and account-specific fees.
  Add --retry-on-failure to give OpenCode one more attempt in the same session.
  Use --retry-on-failure=frontier or --retry-on-failure=standard to choose
  the tier for the main agent during that retry. Helpers route as usual.
  If that tier is unavailable, PHANTOM stops the main request.
  PHANTOM sends the failed criteria and rechecks all results. Both attempts
  share your limits. A retry can cost more. Unknown checks stop the retry.
  Supply a trusted JSON file to verify several criteria in this folder.
  {"version":1,"goal":"Fix rates","files":["rates.ts"],"protect":["rates.test.mjs"],
   "checks":[{"id":"rates","criterion":"Preserve other rates",
   "command":["node","--test","rates.test.mjs"]}]}
  The agent receives the goal and criteria. Commands run from this folder.
  Protect every trusted checker and input. PHANTOM checks the named result
  files for changes during verification. This does not sandbox the commands.
  Exit 0 passes a check. Exit 1 fails it unless you specify failExitCodes.
  An optional field on a check can supply a hint for a specific failure.
  Example   "failureHints":{"1":"Check whether express shipping stayed paid."}
  Only the matching hint goes to the model on retry. Keep hints free of
  secrets. PHANTOM leaves check output out of the retry prompt.
  Other exits are unknown. You can name blockers on a check with
  "blockers":{"2":"dependency","3":{"question":"Should delivery be free?"}}
  Choose dependency, permission, flaky, output-limit, unavailable or a
  short question. Questions appear locally. JSON includes only the reason.
  Keep check IDs short and non-sensitive.
  Run one OpenCode task in this folder, then run your optional trusted check.
  The check runs directly with your permissions on the edited files.
  Add --protect-check FILE before -- for each file you expect to stay unchanged.
  PHANTOM compares those files before and after the check. A change or missing
  file leaves the result unknown. Review any other code the check runs.
  Example   phantom task "Fix rates" --protect-check rates.test.mjs -- node --test rates.test.mjs
  The request limit includes workers and retries. Provider charges still apply.
  The timeout covers agent work and verification. Without a check, the result
  is unknown. Exit 0 means verified work, 1 a failure, 2 unverified.
  The receipt compares Git-visible changes during the agent run. Concurrent
  edits can appear. One path can have both staged and unstaged changes.
  If the Git base changes, the comparison is unavailable.
  Use --json for a local receipt without prompts, file names or tool output.`,
  },
  ...AGENTS_IN_HELP.map((agent): CommandDefinition => ({ name: agent, handler: launchAgent, help: AGENTS[agent].help, flags: { kind: 'passed-to-agent' } })),
  {
    name: 'settings', otherNames: ['config'], handler: settingsCommand,
    flags: { kind: 'checked', names: ['standard', 'frontier', 'sensitivity', 'log', 'improve-ai-model', 'stdin', 'service', 'keychain-account', 'no-browser'] },
    help: `  settings                          the workspace, at a terminal, open on
                                    Settings (each tier's model, sensitivity,
                                    the request log and Improve AI model); its
                                    other tabs are Home, Sessions
                                    and Providers. Each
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
                                    your system with PHANTOM, which keeps
                                    shared traces for up to ${retentionDays} days to improve
                                    routing and models (${defaultSetting} by default).
                                    DO_NOT_TRACK=1 blocks trace uploads and
                                    command telemetry. With this setting on,
                                    local copies still go to local/traces.
                                    Hosted routing sends messages and tool
                                    results to PHANTOM even with sharing off.
  settings shared-traces delete     delete all shared traces in this PHANTOM
                                    key's workspace. Local copies and your
                                    sharing setting stay unchanged
  settings show                     the tiers, where each key comes from and
                                    whether it is found (never the key), the
                                    ChatGPT sign-in and the PHANTOM key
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
    flags: { kind: 'checked', names: ['since'] },
    help: `  report [--since <when>]           sum up the saved requests: tiers, each account
                                    and model's tokens and times, reasons,
                                    tasks and failures. <when>
                                    is 1h, 1d, 7d or a date such as 2026-11-28`,
  },
  {
    name: 'replay', handler: replayCommand,
    flags: { kind: 'checked', names: ['since', 'sensitivity', 'max-move-up-tokens'] },
    help: `  replay [--since <when>] [--sensitivity balanced|conservative|strict]
         [--max-move-up-tokens <n>]
                                    run the saved traces (phantom settings
                                    --improve-ai-model on) through phantom's
                                    tier decision again,
                                    with no model calls: first with the settings
                                    each was recorded with (a self-check), then
                                    with the ones given. Prints the requests that
                                    change tier and the Frontier share before and
                                    after. Each replayed request asks PHANTOM
                                    for its tier once per pass, so two calls per
                                    traced request, sending its messages, which
                                    PHANTOM doesn't keep`,
  },
  {
    name: 'feedback', handler: feedbackCommand,
    flags: { kind: 'checked', names: ['type', 'message', 'email', 'include-system', 'yes'] },
    help: `  feedback [--type bug|feature|general] [--message <text>]
           [--email <address>] [--include-system] [--yes]
                                    send private feedback to the PHANTOM team. At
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
    flags: { kind: 'checked', names: ['message', 'email', 'include-system', 'yes'] },
    help: `  bug [--message <text>] [--email <address>] [--include-system] [--yes]
                                    phantom feedback with Report a bug already
                                    picked`,
  },
  {
    name: 'doctor', handler: doctorCommand,
    flags: { kind: 'checked', names: [] },
    help: `  doctor                            check this computer's setup, one line each:
                                    Node, that the state folder is private to
                                    you, local.json, each account's key (never
                                    shown), the ChatGPT sign-in, the agents
                                    installed, the PHANTOM key, and whether
                                    PHANTOM answers. ✓ is fine, ! a warning,
                                    ✗ a problem; each problem says how to fix it.
                                    Exits 1 when any line is ✗. The only call it
                                    makes is the one phantom status makes`,
  },
  {
    name: 'status', handler: statusCommand,
    flags: { kind: 'checked', names: ['local'] },
    help: `  status --local                    show routing mode and sessions on this computer
  status                            ask PHANTOM whether it is up, with no key,
                                    and print one line: up with its commit, or
                                    why not. Exits 1 when it is down or can't
                                    be reached`,
  },
  {
    name: 'docs', handler: docsCommand,
    flags: { kind: 'checked', names: [] },
    help: `  docs                              open the CLI's documentation at
                                    phantom.codes/start in the browser. Without
                                    a terminal it only prints the link`,
  },
];

export function findCommand(name: string): CommandDefinition | undefined {
  return COMMANDS.find((entry) => entry.name === name || entry.otherNames?.includes(name));
}
