// docs: `phantom doctor`: checks this computer's setup and prints one line per check, ✓, ! (a warning) or ✗, with what it means for routing ("used by Frontier", "every step goes to Frontier"), the command that fixes a problem on its own line under it, and a count of problems and warnings; --json keeps each check's id, state and full sentence. The checks: the Node version (core/node-trust.mts), that the state folder and everything in it is private to the user, that local.json reads, that each key account's key resolves (local/keys.mts, never printed), the ChatGPT sign-in when an account uses the plan, the `phantom login` sign-in when an account is on Phantom AI (PHANTOM_API_KEY picks tiers but does not sign one in), which agents are installed, whether there is a Phantom key, and whether Phantom AI answers (status.mts; offline is a warning). Exits 1 when any check is ✗
import path from 'node:path';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { out, type CommandInput } from '../core/helpers.mts';
import { nodeTrustWarning } from '../core/node-trust.mts';
import { stateDir, type Env } from '../core/state.mts';
import { colorOn, paint, type Paint } from '../core/style.mts';
import { loadCatalog } from '../catalog/catalog.mts';
import { AGENTS, ROUTES_HERE, onPath } from '../agents/command.mts';
import { phantomProviderCredential } from '../agents/phantom-key.mts';
import { readSession } from '../chatgpt/session.mts';
import { sessionProblem } from '../local/chatgpt-plan.mts';
import { phantomKeyState } from '../local/command.mts';
import { CHATGPT_PLAN, PHANTOM_AI, accountLabel } from '../local/accounts.mts';
import { MOVE_ASIDE, TIERS, TIER_NAME, hasTiers, isPlanAccount, localConfigPath, readLocalSettings, type LocalConfig } from '../local/config.mts';
import { describeSource, keyRow, keyRowText, shown } from '../local/keys.mts';
import { checkService, shortCommit, type ServiceState } from './status.mts';

const SERVER_TIMEOUT_MS = 5_000;

const OLDEST_NODE = 24;

type CheckState = 'ok' | 'warn' | 'fail';

export type Check = { id: string; state: CheckState; message: string; name: string; line: string; fix?: string };

type Shown = { name: string; line: string; fix?: string };

const ok = (id: string, message: string, shown: Shown): Check => ({ id, state: 'ok', message, ...shown });
const warn = (id: string, message: string, shown: Shown): Check => ({ id, state: 'warn', message, ...shown });
const fail = (id: string, message: string, shown: Shown): Check => ({ id, state: 'fail', message, ...shown });

const system = `${process.platform}-${process.arch}`;

export function nodeCheck(versions: { node: string; bun?: string }): Check {
  if (versions.bun) return ok('runtime', `Runs on Bun ${versions.bun}.`, { name: 'Runtime', line: `Bun ${versions.bun} on ${system}` });
  const major = Number(versions.node.split('.')[0]);
  if (major < OLDEST_NODE) {
    return fail('runtime', `Node ${versions.node} is older than phantom needs (${OLDEST_NODE} or newer). Update Node (nvm install ${OLDEST_NODE}), or reinstall with curl -fsSL https://phantom.codes/install | sh, which brings its own.`, {
      name: 'Runtime',
      line: `Node ${versions.node} is older than phantom needs (${OLDEST_NODE} or newer)`,
      fix: 'curl -fsSL https://phantom.codes/install | sh',
    });
  }
  const unsafe = nodeTrustWarning(versions.node);
  if (unsafe) {
    const message = unsafe.replace(/^phantom: /, '').trim();
    return warn('runtime', message, { name: 'Runtime', line: message });
  }
  return ok('runtime', `Node ${versions.node}.`, { name: 'Runtime', line: `Node ${versions.node} on ${system}` });
}

type LooseEntry = { name: string; mode: number };

function looseEntries(folder: string): LooseEntry[] {
  const loose: LooseEntry[] = [];
  const visit = (entry: string) => {
    const info = lstatSync(entry);
    if (info.isSymbolicLink()) return;
    if ((info.mode & 0o077) !== 0) loose.push({ name: path.relative(folder, entry) || '.', mode: info.mode & 0o777 });
    if (info.isDirectory()) for (const name of readdirSync(entry)) visit(path.join(entry, name));
  };
  visit(folder);
  return loose;
}

function stateFolderCheck(env: Env): Check {
  const folder = stateDir(env);
  if (!existsSync(folder)) return ok('state-folder', `${folder} doesn't exist yet. phantom makes it private to you when it first saves something.`, { name: 'Folder', line: `${folder} is made private when phantom first saves` });
  const loose = looseEntries(folder);
  if (loose.length === 0) return ok('state-folder', `${folder} and everything in it is private to you.`, { name: 'Folder', line: `${folder} is private to you` });
  const named = loose.slice(0, 3).map((entry) => `${entry.name} (${entry.mode.toString(8)})`);
  const more = loose.length > 3 ? ` and ${loose.length - 3} more` : '';
  const entries = loose.length === 1 ? 'one entry' : `${loose.length} entries`;
  return fail('state-folder', `Other users on this computer can open ${entries} in ${folder}: ${named.join(', ')}${more}. Run chmod -R go-rwx "${folder}".`, {
    name: 'Folder',
    line: `other users can open ${entries}: ${named.join(', ')}${more}`,
    fix: `chmod -R go-rwx "${folder}"`,
  });
}

function localConfigCheck(env: Env): { check: Check; config: LocalConfig | null } {
  const file = localConfigPath(env);
  const notSetUp = (why: string) => ({ check: warn('local-json', `${why}, so phantom pi, opencode, claude and codex can't route on this computer. Run phantom settings.`, { name: 'Routing', line: "not set up, so agents can't start", fix: 'phantom settings' }), config: null });
  if (!existsSync(file)) return notSetUp(`No ${file} yet`);
  try {
    const settings = readLocalSettings(env);
    if (!hasTiers(settings)) return notSetUp(`${file} has no tiers yet`);
    return { check: ok('local-json', `${file} reads.`, { name: 'Routing', line: 'set up in local.json' }), config: settings };
  } catch (err) {
    const why = (err as Error).message;
    const message = why.endsWith(MOVE_ASIDE) ? why : `${why} Fix ${file} by hand, or move it aside and run phantom settings to start again.`;
    return { check: fail('local-json', message, { name: 'Routing', line: `${why.replace(` ${MOVE_ASIDE}`, '').replace(/\.$/, '')} · fix it by hand, or move it aside and start again`, fix: 'phantom settings' }), config: null };
  }
}

function tiersUsing(config: LocalConfig, name: string): string {
  const tiers = TIERS.filter((tier) => config.tiers[tier].account === name).map((tier) => TIER_NAME[tier]);
  return tiers.length ? `used by ${tiers.join(' and ')}` : 'not used by a tier';
}

function keyChecks(env: Env, config: LocalConfig): Check[] {
  const catalog = loadCatalog(env);
  return Object.entries(config.accounts).flatMap(([name, account]) => {
    if (isPlanAccount(account)) return [];
    const row = keyRow(env, name, account);
    const id = `key:${shown(name)}`;
    const message = `Key for ${keyRowText(row)}.`;
    const used = tiersUsing(config, name);
    const label = accountLabel(catalog, config.accounts, name);
    if (row.found) return [ok(id, message, { name: label, line: `key found, ${describeSource(row.source)} · ${used}` })];
    const shownCheck = { name: label, line: `no key: ${row.problem} · ${used}`, fix: row.fix };
    return [used.startsWith('used') ? fail(id, message, shownCheck) : warn(id, message, shownCheck)];
  });
}

function chatgptChecks(env: Env, config: LocalConfig): Check[] {
  const planAccounts = Object.entries(config.accounts).filter(([, account]) => account.provider === CHATGPT_PLAN.provider).map(([name]) => name);
  if (planAccounts.length === 0) return [];
  const used = planAccounts.map((name) => tiersUsing(config, name)).find((text) => text.startsWith('used')) ?? 'not used by a tier';
  const problem = used.startsWith('used') ? fail : warn;
  const name = CHATGPT_PLAN.label;
  const fix = 'phantom settings chatgpt login';
  let session: ReturnType<typeof readSession>;
  try {
    session = readSession(env);
  } catch {
    return [problem('chatgpt', "The saved ChatGPT sign-in can't be read. Run phantom settings chatgpt login.", { name, line: `the saved sign-in can't be read · ${used}`, fix })];
  }
  switch (session.kind) {
    case 'signed-in':
      return [ok('chatgpt', `Signed in with ChatGPT as ${session.account.email}, with plan use.`, { name, line: `signed in as ${session.account.email} · ${used}` })];
    case 'expired':
      return [ok('chatgpt', `Signed in with ChatGPT as ${session.account.email}, with plan use. The sign-in renews itself on the next request.`, { name, line: `signed in as ${session.account.email}, renews on the next request · ${used}` })];
    case 'signed-out':
      return [problem('chatgpt', sessionProblem(session), { name, line: `not signed in · ${used}`, fix })];
    case 'plan-off':
      return [problem('chatgpt', sessionProblem(session), { name, line: `signed in without plan use, allow it when you sign in · ${used}`, fix })];
    default: {
      const unknown: never = session;
      return unknown;
    }
  }
}

function phantomAiChecks(env: Env, config: LocalConfig): Check[] {
  const phantomAccounts = Object.entries(config.accounts).filter(([, account]) => account.provider === PHANTOM_AI.provider).map(([name]) => name);
  if (phantomAccounts.length === 0) return [];
  const used = phantomAccounts.map((name) => tiersUsing(config, name)).find((text) => text.startsWith('used')) ?? 'not used by a tier';
  const name = PHANTOM_AI.label;
  if (phantomProviderCredential(env)) return [ok('phantom-ai', 'Signed in to Phantom AI with phantom login.', { name, line: `signed in with phantom login · ${used}` })];
  const problem = used.startsWith('used') ? fail : warn;
  const keyInEnv = env.PHANTOM_API_KEY ? 'PHANTOM_API_KEY' : env.PHANTOM_KEY_NAME ? 'PHANTOM_KEY_NAME' : null;
  if (keyInEnv) {
    return [problem('phantom-ai', `A tier on Phantom AI answers 503 until you run phantom login: the key in ${keyInEnv} picks tiers but does not sign in this account.`, { name, line: `not signed in: ${keyInEnv} picks tiers but does not sign in this account · ${used}`, fix: 'phantom login' })];
  }
  return [problem('phantom-ai', 'A tier on Phantom AI answers 503 until you run phantom login.', { name, line: `not signed in · ${used}`, fix: 'phantom login' })];
}

function agentsCheck(installed: (bin: string) => boolean): Check {
  const rows = ROUTES_HERE.map((agent) => ({ name: AGENTS[agent].name, installed: installed(AGENTS[agent].bin) }));
  const found = rows.filter((row) => row.installed).map((row) => row.name);
  const missing = rows.filter((row) => !row.installed).map((row) => row.name);
  if (found.length === 0) {
    return warn('agents', `No coding agent found: ${missing.join(', ')} aren't on your PATH. Install one, then run phantom again.`, { name: 'Agents', line: `none found: install ${missing.slice(0, -1).join(', ')} or ${missing.at(-1)}` });
  }
  return ok('agents', `Agents found: ${found.join(', ')}.${missing.length ? ` Not found: ${missing.join(', ')}.` : ''}`, { name: 'Agents', line: `${found.join(', ')}${missing.length ? ` · ${missing.join(', ')} not found` : ''}` });
}

function phantomKeyCheck(env: Env): Check {
  const state = phantomKeyState(env);
  if (state.found) return ok('phantom-key', 'A Phantom key is set (it is never shown).', { name: 'Sign-in', line: 'Phantom AI key set, never shown' });
  if (state.problem) return warn('phantom-key', state.problem, { name: 'Sign-in', line: state.problem.replace(/\.$/, '') });
  return warn('phantom-key', 'No Phantom key, so phantom on this computer picks Frontier for every request, and an agent started with --server asks you to sign in first. Run phantom login, or set PHANTOM_API_KEY.', {
    name: 'Sign-in',
    line: 'not signed in to Phantom AI, so every step goes to Frontier',
    fix: 'phantom login',
  });
}

async function serverCheck(baseUrl: string | undefined): Promise<Check> {
  let service: ServiceState;
  try {
    service = await checkService(baseUrl, SERVER_TIMEOUT_MS);
  } catch (err) {
    const message = (err as Error).message;
    return fail('server', message, { name: 'Server', line: message.replace(/\.$/, '') });
  }
  if (!service.up) return warn('server', service.reason, { name: 'Server', line: 'unreachable, so every step goes to Frontier', fix: 'phantom status' });
  const at = `${new URL(service.url).host}${service.commit ? ` (commit ${shortCommit(service.commit)})` : ''}`;
  return ok('server', `Phantom AI answers at ${at}.`, { name: 'Server', line: `answers at ${at}` });
}

async function runChecks(env: Env, baseUrl: string | undefined, versions: { node: string; bun?: string }, installed: (bin: string) => boolean): Promise<Check[]> {
  const local = localConfigCheck(env);
  return [
    nodeCheck(versions),
    stateFolderCheck(env),
    local.check,
    ...(local.config ? [...keyChecks(env, local.config), ...chatgptChecks(env, local.config), ...phantomAiChecks(env, local.config)] : []),
    agentsCheck(installed),
    phantomKeyCheck(env),
    await serverCheck(baseUrl),
  ];
}

function mark(state: CheckState, p: Paint): string {
  switch (state) {
    case 'ok':
      return p.green('✓');
    case 'warn':
      return p.yellow('!');
    case 'fail':
      return p.red('✗');
    default: {
      const unknown: never = state;
      return unknown;
    }
  }
}

const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function doctorText(checks: Check[], p: Paint): string {
  const width = Math.max(15, ...checks.map((check) => check.name.length + 2));
  const failed = checks.filter((check) => check.state === 'fail').length;
  const warned = checks.filter((check) => check.state === 'warn').length;
  const lines = checks.flatMap((check) => {
    const [text, consequence] = check.line.split(' · ');
    const line = `  ${mark(check.state, p)} ${check.name.padEnd(width)}${text}${consequence ? ` ${p.muted(`· ${consequence}`)}` : ''}`;
    return check.fix ? [line, `    ${' '.repeat(width)}${p.cyan(check.fix)}`] : [line];
  });
  const total = failed || warned ? [failed ? counted(failed, 'problem', 'problems') : '', warned ? counted(warned, 'warning', 'warnings') : ''].filter(Boolean).join(', ') : 'No problems';
  return [...lines, '', `  ${p.bold(`${total}.`)}`].join('\n');
}

export async function doctorCommand(input: CommandInput): Promise<number> {
  const { env, io, table, baseUrl } = input;
  const checks = await runChecks(env, baseUrl, process.versions, onPath);
  const failed = checks.some((check) => check.state === 'fail');
  const p = paint(env, colorOn(env, io.stdoutIsTTY));
  out({ ok: !failed, checks: checks.map(({ id, state, message }) => ({ id, state, message })) }, table, () => doctorText(checks, p), io.stdout);
  return failed ? 1 : 0;
}
