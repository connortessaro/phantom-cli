import { CLAIMS, ROUTING_NOTICE } from '../core/claims.mts';
import { DEFAULT_BASE_URL } from '../core/request.mts';
import { paint, type Paint } from '../core/style.mts';

export type EnvVar = {
  name: string;
  about: string;
};

export const ENV_VARS: readonly EnvVar[] = [
  { name: 'PHANTOM_BASE_URL', about: `PHANTOM's server, https:// only (default ${DEFAULT_BASE_URL})` },
  { name: 'PHANTOM_SWITCHES', about: '1 prints the first model and subsequent switches to stderr' },
  { name: 'PHANTOM_STATE_DIR', about: 'where phantom keeps local.json and keys (default ~/.config/phantom)' },
  { name: 'PHANTOM_CATALOG_URL', about: "where phantom fetches models.dev's model catalog, at most once a day (default https://models.dev); it must be an https:// address, and off fetches nothing and uses the saved copy or the one built in" },
  { name: 'PHANTOM_KEYCHAIN', about: '0 saves keys to files instead of the macOS Keychain; 1 uses the Keychain on any system, which fails where /usr/bin/security is missing' },
  { name: 'PAI_KEYCHAIN', about: 'the old name of PHANTOM_KEYCHAIN, read when PHANTOM_KEYCHAIN is unset' },
  { name: 'DO_NOT_TRACK', about: 'any value except empty or 0 blocks trace uploads and command telemetry. Hosted routing and local trace settings still apply.' },
];

type HelpRow = { command: string; about: string; aside?: string };

const HELP_GROUPS: Array<{ heading: string; rows: HelpRow[] }> = [
  {
    heading: 'START',
    rows: [
      { command: 'phantom', about: 'open the routing dashboard' },
      { command: 'phantom pi', about: 'start pi with routing' },
      { command: 'phantom claude', about: 'start Claude Code with routing' },
      { command: 'phantom codex', about: 'start Codex with routing' },
      { command: 'phantom opencode', about: 'start OpenCode with routing' },
      { command: 'phantom task', about: 'run and check one OpenCode task' },
    ],
  },
  {
    heading: 'SET UP',
    rows: [
      { command: 'phantom connect', about: 'detect providers or pair an agent here' },
      { command: 'phantom shell', about: 'print the Bash and Zsh integration' },
      { command: 'phantom on', about: 'turn routing on' },
      { command: 'phantom off', about: 'stop routing on this computer' },
      { command: 'phantom disconnect', about: 'unlink an agent here' },
      { command: 'phantom pause', about: 'pause routing' },
      { command: 'phantom resume', about: 'resume routing' },
      { command: 'phantom settings', about: 'accounts, tiers and agents' },
      { command: 'phantom settings key set <account>', about: 'save a key, in the Keychain on a Mac' },
    ],
  },
  {
    heading: 'CHECK',
    rows: [
      { command: 'phantom report', about: 'what routing did', aside: '--since 7d' },
      { command: 'phantom learning', about: 'review or correct local project learning' },
      { command: 'phantom replay', about: 'rerun traced requests through the router' },
      { command: 'phantom doctor', about: 'check this computer' },
      { command: 'phantom status --local', about: 'see routing mode and live sessions' },
      { command: 'phantom status', about: 'whether PHANTOM is up' },
    ],
  },
  {
    heading: 'MORE',
    rows: [
      { command: 'phantom bug', about: 'report a bug' },
      { command: 'phantom feedback', about: 'send anything else to the PHANTOM team' },
      { command: 'phantom docs', about: "open the CLI's documentation" },
    ],
  },
];

const COMMAND_WIDTH = 30;

export function helpText(p: Paint): string {
  const envWidth = Math.max(...ENV_VARS.map((v) => v.name.length)) + 2;
  return [
    `  ${p.bold('phantom')}  ${p.muted('routes your coding agents to your own accounts')}`,
    '',
    ...HELP_GROUPS.flatMap(({ heading, rows }) => [
      `  ${p.bold(p.muted(heading))}`,
      ...rows.map(({ command, about, aside }) => `    ${p.cyan(command)}${' '.repeat(Math.max(2, COMMAND_WIDTH - command.length))}${about}${aside ? ` ${p.muted(`· ${aside}`)}` : ''}`),
    ]),
    '',
    `  ${p.muted('--json, --table   output format    -h, --help   help    -v, --version')}`,
    `  ${p.muted('phantom <command> --help shows its usage and flags.')}`,
    '',
    `  ${p.bold(p.muted('SAVED ON THIS COMPUTER'))}  ${p.muted('in ~/.config/phantom/local, or PHANTOM_STATE_DIR/local')}`,
    '    requests.jsonl  a line per request: tiers, models, times, tokens, never text',
    '    traces/         full prompts and answers, your code included, only while',
    '                    Improve AI model is on (phantom settings --improve-ai-model',
    '                    on). --improve-ai-model off stops new traces and uploads.',
    '                    Existing copies remain. Uploads in progress may finish.',
    `  ${p.muted(`Improve AI model is ${CLAIMS.improveAiModel.defaultSetting} until phantom settings --improve-ai-model on.`)}`,
    `  ${p.muted('Then each request\'s prompt and answer, with keys and common token')}`,
    `  ${p.muted("patterns removed on this computer, and each command's name, this CLI's")}`,
    `  ${p.muted(`version and your system go to PHANTOM. Shared traces expire within ${CLAIMS.improveAiModel.retentionDays} days.`)}`,
    `  ${p.muted('DO_NOT_TRACK=1 blocks trace uploads and command telemetry. Local copies remain enabled when sharing is on.')}`,
    `  ${p.muted(ROUTING_NOTICE)}`,
    '',
    `  ${p.bold(p.muted('ENVIRONMENT'))}`,
    ...ENV_VARS.map((v) => `    ${v.name.padEnd(envWidth)}${v.about}`),
  ].join('\n');
}

export const HELP = helpText(paint({}, false));
