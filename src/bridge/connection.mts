import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { AGENTS, ROUTES_HERE, routeOnThisComputer, waitFor, type Agent } from '../agents/command.mts';
import { loadCatalog, type Catalog } from '../catalog/catalog.mts';
import { die } from '../core/errors.mts';
import { out, pickIo, type CommandInput } from '../core/helpers.mts';
import { choose } from '../core/pick.mts';
import { colorOn, paint } from '../core/style.mts';
import { apiBase } from '../core/request.mts';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { CHATGPT_PLAN, chatCompletionsUrl, howToConnect } from '../local/accounts.mts';
import { TIERS, formatTarget, hasTiers, isPlanAccount, readLocalConfig, savedOrNothing, type LocalConfig } from '../local/config.mts';
import { startMenu } from './menu.mts';
import { checkCodex } from './codex-check.mts';
import { folderKey, label, trackSession } from './live.mts';
import { changeRoutingMode, routingBlock, routingMode, type RoutingMode } from './mode.mts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function approvalFile(env: Env, agent: Agent, project: string) {
  return path.join(stateDir(env), 'connections', folderKey(project) + '-' + agent);
}

function readApproval(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return die('Cannot read this folder’s PHANTOM connection. Check your state folder.', 'connection_unreadable');
  }
}

function policy(env: Env, config: LocalConfig, catalog = loadCatalog(env)): string {
  const accounts = TIERS.map((tier) => {
    const { account: name, model } = config.tiers[tier];
    const account = config.accounts[name];
    const endpoint = isPlanAccount(account) ? { url: CHATGPT_PLAN.responsesUrl } : chatCompletionsUrl(catalog, account.provider, model);
    return [name, account.provider, account.signIn, 'url' in endpoint ? endpoint.url : null];
  });
  return digest(JSON.stringify([apiBase(env.PHANTOM_BASE_URL), config.tiers, accounts, config.improveAiModel, config.sensitivity]));
}

function attemptLimit(value: unknown): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    return die('--frontier-limit needs a whole number starting at zero, or unlimited.', 'connection_limit');
  }
  return Number(value);
}

function selectedAgent(input: CommandInput): Agent {
  const name = input.subcommand as Agent;
  if (!ROUTES_HERE.includes(name)) die('Choose codex, claude, opencode or pi.', 'connection_agent');
  return name;
}

export function folderConnections(env: Env) {
  const project = realpathSync(process.cwd());
  const approvedHere: Agent[] = [];
  const needsReview: Agent[] = [];
  const saved = ROUTES_HERE.flatMap((agent) => {
    const approval = readApproval(approvalFile(env, agent, project));
    return approval ? [{ agent, approval }] : [];
  });
  if (saved.length) {
    const settings = savedOrNothing(env);
    const fingerprint = hasTiers(settings) ? policy(env, settings) + ':' : null;
    for (const { agent, approval } of saved) {
      (fingerprint && approval.startsWith(fingerprint) ? approvedHere : needsReview).push(agent);
    }
  }
  return { approvedHere, needsReview, projectName: label(path.basename(project) || project), projectKey: folderKey(project) };
}

export type ConnectionReview = {
  agent: Agent;
  project: string;
  fingerprint: string;
  standard: string;
  frontier: string;
  routingOrigin: string;
  sensitivity: LocalConfig['sensitivity'];
  improveAiModel: boolean;
  frontierLimit: number | null;
};

export function reviewConnection(env: Env, agent: Agent, frontierLimit?: number | null, defaultFrontierLimit: number | null = null): ConnectionReview {
  const project = realpathSync(process.cwd());
  const settings = savedOrNothing(env);
  if (!hasTiers(settings)) return die('Run phantom settings to choose both models first.', 'local_tiers_missing');
  if (frontierLimit === undefined) {
    const savedLimit = readApproval(approvalFile(env, agent, project))?.split(':')[1];
    frontierLimit = savedLimit === undefined ? defaultFrontierLimit : savedLimit === 'unlimited' ? null : attemptLimit(savedLimit);
  }
  return {
    agent,
    project,
    fingerprint: policy(env, settings),
    standard: label(formatTarget(settings.tiers.standard)),
    frontier: label(formatTarget(settings.tiers.frontier)),
    routingOrigin: new URL(apiBase(env.PHANTOM_BASE_URL)).origin,
    sensitivity: settings.sensitivity,
    improveAiModel: settings.improveAiModel,
    frontierLimit,
  };
}

export function approveConnection(env: Env, reviewed: ConnectionReview): void {
  const current = reviewConnection(env, reviewed.agent, reviewed.frontierLimit);
  if (current.project !== reviewed.project || current.fingerprint !== reviewed.fingerprint) {
    die('Routing settings changed. Review this connection again.', 'connection_changed');
  }
  const file = approvalFile(env, reviewed.agent, reviewed.project);
  const approval = current.fingerprint + ':' + (reviewed.frontierLimit ?? 'unlimited') + ':';
  if (!readApproval(file)?.startsWith(approval)) writePrivate(env, file, approval + randomUUID());
}

const modeMessages: Record<RoutingMode, string> = {
  on: 'PHANTOM is on.',
  paused: 'PHANTOM paused. In-flight model calls can finish.',
  off: 'PHANTOM is off. New shell launches run directly. In-flight model calls can finish.',
};

export async function routingModeCommand(input: CommandInput): Promise<number> {
  const { argv, env, io } = input;
  const action = argv[0];
  if (action !== 'on' && action !== 'off' && action !== 'pause' && action !== 'resume') {
    return die('Use phantom on, off, pause or resume.', 'connection_usage');
  }
  if (input.subcommand) die('Routing controls apply to all local sessions.', 'connection_usage');
  const mode = changeRoutingMode(env, action);
  out({ mode }, input.table, () => modeMessages[mode], io.stdout);
  return 0;
}

export async function connectionCommand(input: CommandInput): Promise<number> {
  const { argv, env, flags, io } = input;
  const commandArgs = argv.filter((arg) => !/^--(?:json|table)(?:=|$)/.test(arg));
  const table = input.table || !flags.json;
  const project = realpathSync(process.cwd());
  const p = paint(env, colorOn(env, io.stdoutIsTTY));
  if (commandArgs.length === 1 && commandArgs[0] === 'connect') {
    const providers = [];
    const catalog = loadCatalog(env);
    for (const [id, provider] of Object.entries(catalog)) {
      if (provider.keyEnv.some((key) => env[key]?.trim()) && howToConnect(catalog, id).by === 'key') providers.push(label(provider.name));
    }
    const detectedProviders = [...new Set(providers)].sort();
    out({ detected_providers: detectedProviders }, table, () => [
      detectedProviders.length ? 'Detected provider variables for ' + detectedProviders.join(', ') + '.' : 'No supported provider variables detected.',
      'Review your accounts with phantom settings. Preview a connection with phantom connect codex.',
    ].join('\n'), io.stdout);
    return 0;
  }
  const agent = selectedAgent(input);
  const file = approvalFile(env, agent, project);
  const limitOption = flags['frontier-limit'];
  const requestedLimit = limitOption === undefined ? undefined : limitOption === 'unlimited' ? null : attemptLimit(limitOption);
  const extra = commandArgs.slice(2).filter((arg) => arg !== '--confirm');
  const expected = limitOption === undefined ? [] : ['--frontier-limit', String(limitOption)];
  if ((flags.confirm !== undefined && flags.confirm !== true) || (extra.join(' ') !== expected.join(' ') && extra.join(' ') !== expected.join('='))) {
    die('Use phantom connect <agent> [--frontier-limit N] [--confirm] or phantom disconnect <agent>.', 'connection_usage');
  }
  if (commandArgs[0] === 'disconnect') {
    rmSync(file, { force: true });
    out({ agent, folder: label(project), approved: false }, table,
      () => 'Disconnected ' + agent + ' here. Relaunch it to use its own settings.', io.stdout);
    return 0;
  }
  const connection = reviewConnection(env, agent, requestedLimit);
  const { frontierLimit: limit } = connection;
  if (table) io.stdout([
    '',
    '  ' + p.bold('PHANTOM') + '  ' + AGENTS[agent].name + '  ·  ' + connection.sensitivity,
    '  ' + p.muted('Folder     ') + label(project),
    '  ' + p.muted('Standard   ') + connection.standard,
    '  ' + p.muted('Frontier   ') + connection.frontier,
    '  ' + p.muted('Limit      ') + (limit === null ? 'No Frontier limit' : limit + ' Frontier attempts per launch, including retries'),
    '',
    '  Only launches from this folder use this connection.',
    '  PHANTOM sends message history and tool results to',
    '  ' + connection.routingOrigin + ' for routing. Both tiers may incur charges.',
    '  ' + (connection.improveAiModel ? p.yellow('Improve AI model is on. Check trace sharing in phantom settings.') : 'Improve AI model is off.'),
    '',
  ].join('\n') + '\n');
  const pick = table && io.stdoutIsTTY && !flags.confirm ? pickIo(input) : null;
  const approved = pick ? await choose(pick, 'Connect ' + AGENTS[agent].name + ' here?', [
    { label: 'Connect this folder', value: true },
    { label: 'Cancel', value: false },
  ]) === true : flags.confirm === true;
  if (approved) approveConnection(env, connection);
  if (!table) {
    io.stdout(JSON.stringify({
      agent,
      folder: label(project),
      approved,
      standard: connection.standard,
      frontier: connection.frontier,
      frontier_limit: limit,
      routing_origin: connection.routingOrigin,
      sensitivity: connection.sensitivity,
      improve_ai_model: connection.improveAiModel,
    }, null, 2) + '\n');
    return 0;
  }
  if (approved) io.stdout([
    '  ' + p.lime('✓') + ' Enabled here. Run once in each Bash or Zsh terminal',
    '    ' + p.cyan('eval "$(phantom shell)"'),
    '',
    '  Start with ' + p.cyan(agent) + '  ·  Check with ' + p.cyan('phantom status --local'),
  ].join('\n') + '\n');
  else if (!pick) {
    io.stdout('To enable this connection, run phantom connect ' + agent + (limitOption === undefined ? '' : ' --frontier-limit ' + limitOption) + ' --confirm.\n');
  }
  return 0;
}

export async function shellCommand(input: CommandInput): Promise<number> {
  const { argv, env, io } = input;
  if (argv.length === 1) {
    for (const agent of ROUTES_HERE) {
      io.stdout('if ! alias ' + agent + ' >/dev/null 2>&1 && ! typeset -f ' + agent + ' >/dev/null 2>&1; then\n' +
        '  function ' + agent + ' { if command -v phantom >/dev/null; then command phantom shell ' + agent + ' -- "$@"; else command ' + agent + ' "$@"; fi; }\nfi\n');
    }
    return 0;
  }
  const agent = selectedAgent(input);
  const required = argv[2] === '--require-connection';
  const boundary = required ? 3 : 2;
  if (argv[boundary] !== '--') die('Run eval "$(phantom shell)" to enable your shell.', 'connection_usage');
  const args = argv.slice(boundary + 1);
  const native = ['--help', '-h', '--version', '-V', '-v'].includes(args[0])
    || (agent === 'codex' && ['help', 'login', 'logout', 'mcp', 'plugin', 'doctor', 'completion', 'update'].includes(args[0]))
    || (agent === 'opencode' && ['auth', 'mcp', 'plugin', 'update', 'upgrade'].includes(args[0]));
  if (!required && (native || routingMode(env) === 'off')) return waitFor(AGENTS[agent], args, env);
  const project = realpathSync(process.cwd());
  const file = approvalFile(env, agent, project);
  const approval = readApproval(file);
  if (!approval) {
    if (required) die('Approve this folder in PHANTOM before starting the agent.', 'connection_required');
    return waitFor(AGENTS[agent], args, env);
  }
  const block = routingBlock(env);
  if (block) die(block + ' Use command ' + agent + ' to launch directly.', 'routing_blocked');
  if (args.some((arg) => /^(?:-C|--(?:cd|cwd|dir|add-dir|project|project-dir)(?:=|$))/.test(arg))) die('Launch from the intended folder. Directory overrides are disabled for connected sessions.', 'connection_folder');
  if (agent === 'codex' && args.some((arg) => /^(?:-c|-p|--(?:config|profile|oss|local-provider|remote|cloud|env|worktree)(?:=|$))/.test(arg))) die('Codex connection overrides can bypass PHANTOM. Remove the override or run command codex directly.', 'connection_override');
  if (agent === 'opencode' && args.some((arg) => /^--server(?:=|$)/.test(arg))) die('OpenCode needs its local PHANTOM connection. Remove --server or run command opencode directly.', 'connection_override');
  if (agent === 'opencode' && args.some((arg) => arg === '--continue' || arg === '-c')) die('Use --session to continue an OpenCode session in this folder, or run command opencode directly.', 'connection_folder');
  const [, savedLimit] = approval.split(':');
  const limit = savedLimit === 'unlimited' ? null : attemptLimit(savedLimit ?? '');
  const verify = (config: LocalConfig, catalog?: Catalog) => {
    if (!approval.startsWith(policy(env, config, catalog) + ':')) die('Routing settings changed. Review phantom connect ' + agent + ' again.', 'connection_changed');
  };
  verify(readLocalConfig(env));
  const version = agent === 'codex' ? await checkCodex(env, io.stderr) : undefined;
  if (version && !args.includes('--no-daemon')) args.unshift('--no-daemon');
  const session = trackSession(env, agent, project, () => {
    try {
      return readApproval(file) === approval;
    } catch {
      return false;
    }
  }, (line) => io.stderr(line + '\n'), version, limit);
  try {
    if (io.isTTY) startMenu(env, io.stderr);
    return await routeOnThisComputer(agent, args, input, session, { ...session, project, verify });
  } finally {
    session.close();
  }
}
