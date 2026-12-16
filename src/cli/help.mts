// docs: `phantom --help`: what phantom is for, every command grouped under START, SET UP, CHECK and MORE (cyan at a terminal), the flags, what it saves on this computer (the request log, and traces only while Improve AI model is on), what Improve AI model shares then, and phantom's own environment variables and DO_NOT_TRACK (ENV_VARS). Each command's own usage is in commands.mts
import { DEFAULT_BASE_URL } from '../core/request.mts';
import { paint, type Paint } from '../core/style.mts';

export type EnvVar = {
  name: string;
  about: string;
  secret?: boolean;
};

export const ENV_VARS: readonly EnvVar[] = [
  { name: 'PHANTOM_API_KEY', about: "a Phantom AI key: phantom on this computer asks Phantom AI for each tier with it, and an agent started with --server runs on Phantom's server with it", secret: true },
  { name: 'PHANTOM_KEY_NAME', about: 'use a key an older phantom saved by name; wins over PHANTOM_API_KEY' },
  { name: 'PHANTOM_BASE_URL', about: `Phantom's server, https:// only (default ${DEFAULT_BASE_URL})` },
  { name: 'PHANTOM_STATE_DIR', about: 'where phantom keeps local.json and keys (default ~/.config/phantom)' },
  { name: 'PHANTOM_CATALOG_URL', about: "where phantom fetches models.dev's model catalog, at most once a day (default https://models.dev); it must be an https:// address, and off fetches nothing and uses the saved copy or the one built in" },
  { name: 'PHANTOM_KEYCHAIN', about: '0 saves keys to files instead of the macOS Keychain; 1 uses the Keychain on any system, which fails where /usr/bin/security is missing' },
  { name: 'PAI_KEYCHAIN', about: 'the old name of PHANTOM_KEYCHAIN, read when PHANTOM_KEYCHAIN is unset' },
  { name: 'DO_NOT_TRACK', about: 'any value but empty or 0 stops all sharing, whatever phantom settings --improve-ai-model says' },
];

type HelpRow = { command: string; about: string; aside?: string };

const HELP_GROUPS: Array<{ heading: string; rows: HelpRow[] }> = [
  {
    heading: 'START',
    rows: [
      { command: 'phantom', about: 'pick an agent' },
      { command: 'phantom pi', about: 'start pi with routing' },
      { command: 'phantom claude', about: 'start Claude Code with routing' },
      { command: 'phantom codex', about: 'start Codex with routing' },
      { command: 'phantom opencode', about: 'start OpenCode with routing' },
    ],
  },
  {
    heading: 'SET UP',
    rows: [
      { command: 'phantom settings', about: 'accounts, tiers and agents' },
      { command: 'phantom settings key set <account>', about: 'save a key, in the Keychain on a Mac' },
      { command: 'phantom login', about: 'sign in to Phantom AI' },
      { command: 'phantom logout', about: 'sign out of Phantom AI' },
      { command: 'phantom mcp', about: 'let an agent manage your keys and billing' },
    ],
  },
  {
    heading: 'CHECK',
    rows: [
      { command: 'phantom report', about: 'what routing did', aside: '--since 7d' },
      { command: 'phantom replay', about: 'rerun traced requests through the router' },
      { command: 'phantom doctor', about: 'check this computer' },
      { command: 'phantom status', about: 'whether Phantom AI is up' },
    ],
  },
  {
    heading: 'MORE',
    rows: [
      { command: 'phantom bug', about: 'report a bug' },
      { command: 'phantom feedback', about: 'send anything else to the Phantom team' },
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
    '                    on). --improve-ai-model off stops saving and sharing from',
    '                    the next agent you start. rm -r the folder deletes them.',
    `  ${p.muted('Improve AI model is off until phantom settings --improve-ai-model on.')}`,
    `  ${p.muted('Then each request\'s prompt and answer, with secrets removed on this')}`,
    `  ${p.muted("computer, and each command's name, this CLI's version and your system go to")}`,
    `  ${p.muted('Phantom AI, which keeps them 90 days. Never shared for phantom:zdr')}`,
    `  ${p.muted('or ZDR models. DO_NOT_TRACK stops all sharing.')}`,
    '',
    `  ${p.bold(p.muted('ENVIRONMENT'))}`,
    ...ENV_VARS.map((v) => `    ${v.name.padEnd(envWidth)}${v.about}`),
  ].join('\n');
}

export const HELP = helpText(paint({}, false));
