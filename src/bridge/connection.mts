import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { readSettings } from '../cli/accounts.mts';
import { learningScope, learningStore } from '../local/learning-store.mts';
import { projectRoot, projectConfig, projectApprovals } from './project.mts';
import { recommendedConfig } from './recommend.mts';
import { AGENTS, agentCommand, ROUTES_HERE, routeOnThisComputer, waitFor, type Agent } from '../agents/command.mts';
import { loadCatalog, type Catalog } from '../catalog/catalog.mts';
import { die } from '../core/errors.mts';
import { out, pickIo, type CommandInput } from '../core/helpers.mts';
import { choose } from '../core/pick.mts';
import { colorOn, paint } from '../core/style.mts';
import { apiBase } from '../core/request.mts';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { CHATGPT_PLAN, chatCompletionsUrl, howToConnect } from '../local/accounts.mts';
import { TIERS, formatTarget, hasTiers, isPlanAccount, readLocalConfig, savedOrNothing, writeLocalConfig, type LocalConfig } from '../local/config.mts';
import { updateShellProfile, type ShellProfileChange } from './shell-profile.mts';
import { startMenu } from './menu.mts';
import { checkCodex } from './codex-check.mts';
import { folderKey, label, trackSession } from './live.mts';
import { changeRoutingMode, routingBlock, routingMode, type RoutingMode } from './mode.mts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function approvalFile(env: Env, agent: Agent, project: string, shared = false) {
  return shared ? path.join(projectApprovals(env, project), agent) : path.join(stateDir(env), 'connections', folderKey(project) + '-' + agent);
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

function selectedAgent(input: CommandInput): Agent {
  const name = input.subcommand as Agent;
  if (!ROUTES_HERE.includes(name)) die('Choose codex, claude, opencode or pi.', 'connection_agent');
  return name;
}

function approvalFor(env: Env, agent: Agent, project: string) {
  const shared = approvalFile(env, agent, project, true);
  const approval = readApproval(shared);
  if (approval !== null) return { file: shared, approval: approval || null };
  const file = approvalFile(env, agent, realpathSync(process.cwd()));
  return { file, approval: readApproval(file) };
}

function workerMarker(agent: Agent) {
  return agent === 'codex' ? null : agent + '-workers-v1';
}

function reviewedWorkers(agent: Agent, approval: string) {
  const required = workerMarker(agent);
  const [, mode, marker] = approval.split(':');
  return (mode === 'adaptive-v1' || mode === 'workers-v1') && (!required || marker === required);
}

export function projectLearningContext(env: Env) {
  const root = projectRoot(env);
  const saved = savedOrNothing(env);
  const settings = hasTiers(saved) ? projectConfig(env, root, saved) : undefined;
  const fingerprint = settings ? policy(env, settings) : '';
  const store = learningStore(env, learningScope(root, fingerprint));
  const approved = settings ? ROUTES_HERE.filter(agent => {
    const { approval } = approvalFor(env, agent, root);
    return approval?.startsWith(fingerprint + ':adaptive-v1:');
  }) : [];
  const blocked = !settings ? 'Choose both models with phantom settings.'
    : env.PHANTOM_LEARNING === '0' ? 'PHANTOM_LEARNING=0 disables learning for this launch.'
    : !settings.log ? 'Usage logging is off.'
    : settings.sensitivity !== 'balanced' ? 'Learning requires the Balanced preset.'
    : !approved.length ? 'Review project learning with phantom connect --project.' : null;
  return { store, approved, blocked };
}

export function folderConnections(env: Env) {
  const project = projectRoot(env);
  const enabledHere: Agent[] = [];
  const approvedHere: Agent[] = [];
  const needsReview: Agent[] = [];
  const saved = ROUTES_HERE.flatMap((agent) => {
    const { approval } = approvalFor(env, agent, project);
    return approval ? [{ agent, approval }] : [];
  });
  if (saved.length) {
    const settings = savedOrNothing(env);
    const fingerprint = hasTiers(settings) ? policy(env, projectConfig(env, project, settings)) + ':' : null;
    for (const { agent, approval } of saved) {
      const enabled = fingerprint && approval.startsWith(fingerprint);
      if (enabled) enabledHere.push(agent);
      (enabled && reviewedWorkers(agent, approval) ? approvedHere : needsReview).push(agent);
    }
  }
  return { enabledHere, approvedHere, needsReview, projectName: label(path.basename(project) || project), projectKey: folderKey(project) };
}

export type ConnectionReview = {
  agent: Agent;
  project: string;
  shared: boolean;
  recommended: boolean;
  fingerprint: string;
  standard: string;
  frontier: string;
  routingOrigin: string;
  sensitivity: LocalConfig['sensitivity'];
  improveAiModel: boolean;
  adaptiveChecks?: boolean;
};

function prepareReview(env: Env, agent: Agent, shared: boolean) {
  const root = projectRoot(env);
  const saved = savedOrNothing(env);
  const recommendation = shared && !hasTiers(saved) ? recommendedConfig(env, readSettings(env)) : null;
  const config = recommendation ?? saved;
  if (!hasTiers(config)) return die('Run phantom settings to choose both models first.', 'local_tiers_missing');
  const settings = projectConfig(env, root, config);
  const fingerprint = policy(env, settings);
  const review: ConnectionReview = {
    agent,
    shared,
    recommended: Boolean(recommendation),
    project: shared ? root : realpathSync(process.cwd()),
    fingerprint,
    standard: label(formatTarget(settings.tiers.standard)),
    frontier: label(formatTarget(settings.tiers.frontier)),
    routingOrigin: new URL(apiBase(env.PHANTOM_BASE_URL)).origin,
    sensitivity: settings.sensitivity,
    improveAiModel: settings.improveAiModel,
    adaptiveChecks: settings.log && settings.sensitivity === 'balanced' && env.PHANTOM_LEARNING !== '0'
      && learningStore(env, learningScope(root, fingerprint)).enabled(),
  };
  return { review, recommendation };
}

export function reviewConnection(env: Env, agent: Agent, shared = false): ConnectionReview {
  return prepareReview(env, agent, shared).review;
}

export function approveConnection(env: Env, reviewed: ConnectionReview): void {
  const { review: current, recommendation } = prepareReview(env, reviewed.agent, reviewed.shared);
  if (current.project !== reviewed.project || current.fingerprint !== reviewed.fingerprint || current.recommended !== reviewed.recommended || current.adaptiveChecks !== reviewed.adaptiveChecks) {
    die('Routing settings changed. Review this connection again.', 'connection_changed');
  }
  if (!current.shared) {
    const shared = readApproval(approvalFile(env, current.agent, projectRoot(env), true));
    if (shared && (!shared.startsWith(current.fingerprint + ':') || !reviewedWorkers(current.agent, shared))) {
      die('Review the changed project with phantom connect --project.', 'connection_changed');
    }
  }
  if (recommendation) {
    if (current.standard !== formatTarget(recommendation.tiers.standard) || current.frontier !== formatTarget(recommendation.tiers.frontier)) {
      die('Choose default models in Settings before applying project overrides.', 'project_defaults');
    }
    writeLocalConfig(env, recommendation);
  }
  for (const agent of current.shared ? ROUTES_HERE : [current.agent]) {
    const file = approvalFile(env, agent, current.project, current.shared);
    const marker = workerMarker(agent);
    const approval = current.fingerprint + (current.adaptiveChecks ? ':adaptive-v1:' : ':workers-v1:') + (marker ? marker + ':' : '');
    if (!readApproval(file)?.startsWith(approval)) writePrivate(env, file, approval + randomUUID());
    if (!current.shared) {
      const shared = approvalFile(env, agent, projectRoot(env), true);
      if (readApproval(shared) === '') rmSync(shared, { force: true });
    }
  }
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
  const shared = flags.project === true || (argv[0] === 'disconnect' && commandArgs.length === 1);
  const project = shared ? projectRoot(env) : realpathSync(process.cwd());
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
  if ((flags.confirm !== undefined && flags.confirm !== true) || commandArgs.slice(shared ? 1 : 2).some((arg) => arg !== '--confirm' && arg !== '--project')) {
    die('Use phantom connect --project or phantom connect <agent> [--confirm].', 'connection_usage');
  }
  const agent = shared ? 'codex' : selectedAgent(input);
  if (commandArgs[0] === 'disconnect') {
    for (const name of shared ? ROUTES_HERE : [agent]) {
      const file = approvalFile(env, name, projectRoot(env), true);
      if (readApproval(file)) writePrivate(env, file, '');
      rmSync(approvalFile(env, name, realpathSync(process.cwd())), { force: true });
    }
    out({ agent: shared ? null : agent, folder: label(project), approved: false }, table,
      () => 'Disconnected ' + (shared ? 'all agents' : agent) + ' here. Relaunch to use native settings.', io.stdout);
    return 0;
  }
  const connection = reviewConnection(env, agent, shared);
  const subject = shared ? 'All agents' : AGENTS[agent].name;
  if (table) io.stdout([
    '',
    '  ' + p.bold('PHANTOM') + '  ' + subject + '  ·  ' + connection.sensitivity,
    '  ' + p.muted('Folder     ') + label(project),
    '  ' + p.muted('Standard   ') + connection.standard,
    '  ' + p.muted('Frontier   ') + connection.frontier,
    '',
    shared ? '  All agents in this project and its subfolders. Nested projects stay separate.' : '  Only launches from this folder use this connection.',
    ...(connection.recommended ? ['  Save these models as your defaults.'] : []),
    '  PHANTOM sends message history and tool results, including workers, to',
    '  ' + connection.routingOrigin + ' for routing. Both tiers may incur charges.',
    '  ' + (shared ? 'Claude Code, Codex, OpenCode and Pi' : subject) + ' workers can use either tier. Parallel calls can cost more.',
    ...(connection.adaptiveChecks ? ['  Balanced learns locally from failed checks and may use Frontier sooner.'] : []),
    '  ' + (connection.improveAiModel ? p.yellow('Improve AI model is on. Check trace sharing in phantom settings.') : 'Improve AI model is off.'),
    '',
  ].join('\n') + '\n');
  const pick = table && io.stdoutIsTTY && !flags.confirm ? pickIo(input) : null;
  const approved = pick ? await choose(pick, 'Connect ' + subject + ' here?', [
    { label: 'Connect this folder', value: true },
    { label: 'Cancel', value: false },
  ]) === true : flags.confirm === true;
  if (approved) approveConnection(env, connection);
  if (!table) {
    io.stdout(JSON.stringify({
      agent: shared ? null : agent,
      ...(shared && { agents: ROUTES_HERE }),
      folder: label(project),
      approved,
      standard: connection.standard,
      frontier: connection.frontier,
      routing_origin: connection.routingOrigin,
      route_codex_workers: shared || agent === 'codex',
      route_claude_workers: shared || agent === 'claude',
      route_opencode_workers: shared || agent === 'opencode',
      route_pi_workers: shared || agent === 'pi',
      adaptive_checks: connection.adaptiveChecks,
      sensitivity: connection.sensitivity,
      improve_ai_model: connection.improveAiModel,
    }, null, 2) + '\n');
    return 0;
  }
  if (approved) io.stdout([
    '  ' + p.lime('✓') + ' Enabled here. Run once in each Bash or Zsh terminal',
    '    ' + p.cyan('eval "$(phantom shell)"'),
    '',
    '  Start with ' + p.cyan(shared ? 'phantom' : agent) + '  ·  Check with ' + p.cyan('phantom status --local'),
  ].join('\n') + '\n');
  else if (!pick) {
    io.stdout('To enable this connection, run phantom connect ' + (shared ? '--project' : agent) + ' --confirm.\n');
  }
  return 0;
}

function shellProfileMessage(change: ShellProfileChange, profile: string) {
  switch (change) {
    case 'added':
      return 'Enabled the PHANTOM helper in ' + profile + '. Open a new terminal.';
    case 'already_added':
      return 'The PHANTOM helper is already in ' + profile + '.';
    case 'removed':
      return 'Removed the PHANTOM helper from ' + profile + '. Open a new terminal.';
    case 'already_removed':
      return 'The PHANTOM helper is not in ' + profile + '. Nothing to remove.';
    default: {
      const unhandled: never = change;
      return unhandled;
    }
  }
}

export async function shellCommand(input: CommandInput): Promise<number> {
  const { argv, env, io } = input;
  if (argv.length === 2 && (argv[1] === '--install' || argv[1] === '--remove')) {
    const { file, change } = updateShellProfile(env, argv[1] === '--install');
    io.stdout(shellProfileMessage(change, label(file)) + '\n');
    return 0;
  }
  if (argv.length === 1) {
    for (const agent of ROUTES_HERE) {
      io.stdout('if ! alias ' + agent + ' >/dev/null 2>&1 && ! typeset -f ' + agent + ' >/dev/null 2>&1; then\n' +
        '  function ' + agent + ' { if command -v phantom >/dev/null; then command phantom shell ' + agent + ' -- "$@"; else command ' + agent + ' "$@"; fi; }\nfi\n');
    }
    return 0;
  }
  const agent = selectedAgent(input);
  if (argv[2] === '--direct' && argv[3] === '--') return waitFor(AGENTS[agent], argv.slice(4), env);
  const required = argv[2] === '--require-connection';
  const boundary = required ? 3 : 2;
  if (argv[boundary] !== '--') die('Run eval "$(phantom shell)" to enable your shell.', 'connection_usage');
  const args = argv.slice(boundary + 1);
  const native = ['--help', '-h', '--version', '-V', '-v'].includes(args[0])
    || (agent === 'codex' && ['help', 'login', 'logout', 'mcp', 'plugin', 'doctor', 'completion', 'update'].includes(args[0]))
    || (agent === 'opencode' && ['auth', 'mcp', 'plugin', 'update', 'upgrade'].includes(args[0]));
  if (!required && (native || routingMode(env) === 'off')) return waitFor(AGENTS[agent], args, env);
  const project = projectRoot(env);
  const { file, approval } = approvalFor(env, agent, project);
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
  const verify = (saved: LocalConfig, catalog?: Catalog) => {
    const config = projectConfig(env, project, saved);
    if (!approval.startsWith(policy(env, config, catalog) + ':')) die('Routing settings changed. Run phantom to review this project.', 'connection_changed');
    return config;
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
  }, (line) => io.stderr(line + '\n'), version);
  try {
    if (io.isTTY) startMenu(env, io.stderr);
    const mode = approval.split(':')[1];
    const adaptive = mode === 'adaptive-v1';
    const workers = reviewedWorkers(agent, approval);
    return await routeOnThisComputer(agent, args, input, session, {
      ...session, project: realpathSync(process.cwd()), verify,
      codexVersion: version,
      independent: workers,
      adaptiveScope: adaptive ? learningScope(project, approval.split(':')[0]) : undefined,
    });
  } finally {
    session.close();
  }
}

export async function launchAgent(input: CommandInput): Promise<number> {
  const agent = input.argv[0] as Agent;
  const { approval } = approvalFor(input.env, agent, projectRoot(input.env));
  if (!approval) return agentCommand(input);
  const args = input.argv.slice(input.argv[1] === '--' ? 2 : 1);
  return shellCommand({ ...input, subcommand: agent, argv: ['shell', agent, '--require-connection', '--', ...args] });
}
