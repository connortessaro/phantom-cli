import type { trackSession } from '../bridge/live.mts';
import { routingBlock } from '../bridge/mode.mts';
import { existsSync } from 'node:fs';
import { phantomKeySource, savedPhantomKey, type PhantomKeySource } from '../agents/phantom-key.mts';
import { loadCatalog, refreshCatalog, refreshCatalogInBackground, type Catalog } from '../catalog/catalog.mts';
import { currentSession, readSession } from '../chatgpt/session.mts';
import { chatgptCommand } from '../chatgpt/command.mts';
import { CliError, die } from '../core/errors.mts';
import { ROUTING_NOTICE } from '../core/claims.mts';
import { apiBase } from '../core/request.mts';
import { out, type CommandInput } from '../core/helpers.mts';
import type { Env } from '../core/state.mts';
import { CHATGPT_PLAN, NOTICES, chatCompletionsUrl, hostOf, providerLabel, type ConnectProblem } from './accounts.mts';
import { sessionProblem } from './chatgpt-plan.mts';
import { SENSITIVITIES, TIERS, accountsInUse, describeTier, formatTarget, isPlanAccount, localConfigPath, readLocalConfig, readLocalSettings, writeLocalConfig, type LocalConfig, type LocalSettings, type Sensitivity, type Target } from './config.mts';
import { MAX_MOVE_UP_TOKENS, askPhantomForTier, phantomPicker } from './decide.mts';
import { createProjectLearning } from './learning.mts';
import type { LearningScope } from './learning-store.mts';
import { replay, replayText } from './replay.mts';
import { keyRow, keyRowText, keysCommand, noKeyText, resolveKey } from './keys.mts';
import { shown } from './redact.mts';
import { imageReaderFor, imageReadersFor, listModels, type ModelList } from './models.mts';
import { SETTING_FLAGS, configFromFlags } from './tiers.mts';
import { parseSince, readRequestLog, reportText, summarize } from './report.mts';
import { requestLog, requestLogPaths, type RequestRecord } from './request-log.mts';
import { startLocalServer, type LocalServerOptions } from './server.mts';
import { doNotTrack, sharedTracesCommand, tracePermissionForRun } from './improve-ai-model.mts';
import { secretValuesToScrub, traceUploader, type TraceUploader } from './trace-upload.mts';
import { traceLog, tracesFolder, tracesSize } from './traces.mts';

const SETTINGS_WORDS = ['show', 'models', 'key', 'chatgpt', 'shared-traces'];

export async function settingsCommand(input: CommandInput): Promise<number> {
  const { subcommand, env, io } = input;
  if (subcommand === 'show') {
    const settings = readLocalSettings(env);
    out(statusOf(settings, env), input.table, (s) => statusText(s as Status), io.stdout);
    return 0;
  }
  if (subcommand === 'models') return modelsCommand(input);
  if (subcommand === 'key') return keysCommand(input);
  if (subcommand === 'chatgpt') return chatgptCommand(input);
  if (subcommand === 'shared-traces') return sharedTracesCommand(input);
  if (subcommand) die(`phantom settings takes ${SETTINGS_WORDS.join(', ')}, or the tier flags. See phantom settings --help.`, 'config_usage');
  if (SETTING_FLAGS.some((flag) => input.flags[flag] !== undefined)) return configFromFlags(input);
  return die('phantom settings opens its settings workspace at a terminal. In a script, set tiers with --standard <account>:<model> and --frontier <account>:<model>, or read what is set with phantom settings show. See phantom settings --help.', 'config_usage');
}

export async function reportCommand(input: CommandInput): Promise<number> {
  const since = input.flags['since'];
  if (since === true) die('--since needs a value, such as 1d or 2026-11-28.', 'local_report_since');
  const log = readRequestLog(input.env);
  if (log.unreadable) input.io.stderr(`${log.unreadable} ${log.unreadable === 1 ? 'line' : 'lines'} of the request log could not be read, so the report leaves ${log.unreadable === 1 ? 'it' : 'them'} out.\n`);
  const report = summarize(log.records, since === undefined ? null : parseSince(since, new Date()));
  const improveAiModel = { on: improveAiModelOn(input.env), traces_folder: tracesFolder(input.env), ...tracesSize(input.env) };
  out({ ...report, improve_ai_model: improveAiModel }, input.table, () => `${reportText(report)}\n${improveAiModelReportText(improveAiModel, doNotTrack(input.env))}`, input.io.stdout);
  return 0;
}

function improveAiModelOn(env: Env): boolean | null {
  if (!existsSync(localConfigPath(env))) return false;
  try {
    return readLocalSettings(env).improveAiModel;
  } catch {
    return null;
  }
}

export async function replayCommand(input: CommandInput): Promise<number> {
  const { flags } = input;
  if (flags['since'] === true) die('--since needs a value, such as 1d or 2026-11-28.', 'local_report_since');
  const sensitivity = flags['sensitivity'];
  if (sensitivity !== undefined && !SENSITIVITIES.includes(sensitivity as Sensitivity)) die('--sensitivity takes balanced, conservative or strict.', 'replay_usage');
  const limit = flags['max-move-up-tokens'];
  if (limit !== undefined && (typeof limit !== 'string' || !/^\d+$/.test(limit))) die('--max-move-up-tokens takes a whole number of tokens, such as 60000.', 'replay_usage');
  const warnings = new Set<string>();
  const report = await replay({
    env: input.env,
    since: typeof flags['since'] === 'string' ? parseSince(flags['since'], new Date()) : null,
    sensitivity: (sensitivity as Sensitivity | undefined) ?? null,
    maxMoveUpTokens: limit === undefined ? MAX_MOVE_UP_TOKENS : Number(limit),
    warn: (line) => warnings.add(line),
  });
  for (const line of warnings) input.io.stderr(line + '\n');
  out(report, input.table, () => replayText(report, input.env), input.io.stdout);
  return 0;
}

function improveAiModelReportText(t: { on: boolean | null; traces_folder: string; files: number; bytes: number }, uploadsBlocked: boolean): string {
  const size = t.bytes < 1024 ? `${t.bytes} bytes` : t.bytes < 1024 ** 2 ? `${Math.round(t.bytes / 1024)} KB` : `${(t.bytes / 1024 ** 2).toFixed(1)} MB`;
  const saved = t.files ? `${t.files} trace file${t.files === 1 ? '' : 's'}, ${size} in ${t.traces_folder}` : 'no trace files';
  const status = t.on === null ? 'Improve AI model status is unknown. Run phantom settings show to check local.json.'
    : improveAiModelStatusText({ on: t.on, traces_folder: t.traces_folder, do_not_track: uploadsBlocked });
  return `${status}\nLocal storage contains ${saved}.`;
}

type Status = ReturnType<typeof statusOf>;

function statusOf(config: LocalSettings, env: Env) {
  const session = readSession(env);
  return {
    file: localConfigPath(env),
    tiers: config.tiers,
    keys: Object.entries(config.accounts).flatMap(([account, entry]) => (isPlanAccount(entry) ? [] : [keyRow(env, account, entry)])),
    chatgpt: session.kind === 'signed-out' ? { signed_in: false as const } : { signed_in: true as const, email: session.account.email, plan_use: session.kind !== 'plan-off' },
    phantom_key: phantomKeyState(env),
    sensitivity: config.sensitivity,
    improve_ai_model: { on: config.improveAiModel, do_not_track: doNotTrack(env), traces_folder: tracesFolder(env) },
  };
}

export function phantomKeyState(env: Env): { saved: boolean; problem?: string } {
  try {
    return { saved: savedPhantomKey(env) !== null };
  } catch (err) {
    if (err instanceof CliError) return { saved: false, problem: err.message };
    throw err;
  }
}

function statusText(s: Status): string {
  const { tiers } = s;
  const chatgpt = s.chatgpt.signed_in ? `ChatGPT: signed in as ${s.chatgpt.email}, plan use ${s.chatgpt.plan_use ? 'on' : 'off'}` : 'ChatGPT: not signed in. Run phantom settings chatgpt login.';
  return [
    `Settings: ${s.file}`,
    ...(tiers ? TIERS.map((t) => `${t === 'standard' ? 'Standard' : 'Frontier'}: ${describeTier(tiers[t])}`) : ['Tiers: none yet. Run phantom settings to choose a model for Standard and Frontier.']),
    ...s.keys.map((k) => `Key for ${keyRowText(k)}`),
    chatgpt,
    phantomKeyText(s.phantom_key),
    `Sensitivity: ${s.sensitivity}`,
    improveAiModelStatusText(s.improve_ai_model),
    ROUTING_NOTICE,
  ].join('\n');
}

function phantomKeyText(key: Status['phantom_key']): string {
  if (key.problem) return `PHANTOM key: unreadable, so phantom can't ask PHANTOM for tiers until it can read it. ${key.problem}`;
  return key.saved ? 'PHANTOM key: saved. phantom asks PHANTOM for each tier with it' : 'PHANTOM key: none yet. phantom makes one, with no account, the first time it asks PHANTOM for a tier';
}

function improveAiModelStatusText(sharing: Status['improve_ai_model']): string {
  if (!sharing.on) return 'Improve AI model is off. The CLI skips trace recording and uploads.';
  const uploads = sharing.do_not_track
    ? 'DO_NOT_TRACK blocks trace uploads and command telemetry.'
    : 'The CLI filters keys and common token patterns from prompts and replies before upload. It also sends command names, CLI version and operating system.';
  return `Improve AI model is on. ${uploads} The CLI saves local copies in ${sharing.traces_folder}.`;
}

async function modelsCommand(input: CommandInput): Promise<number> {
  const only = input.argv[2] !== undefined && !input.argv[2].startsWith('--') ? input.argv[2] : undefined;
  const accountsByName = readLocalSettings(input.env).accounts;
  const names = Object.keys(accountsByName);
  if (only !== undefined && !names.includes(only)) die(`No account "${only}" in local.json. It has ${names.join(', ')}.`, 'local_account_unknown');
  const refreshed = await refreshCatalog(input.env);
  if ('failed' in refreshed) input.io.stderr(`Could not fetch models.dev's catalog (${refreshed.failed}), so these lists come from the copy phantom already had.\n`);
  const lists = await Promise.all((only ? [only] : names).map((name) => listModels(name, accountsByName[name], input.env)));
  const accounts = lists.map((list) => ('models' in list ? { ...list, models: list.models.filter((m) => !m.hidden) } : list));
  const catalog = loadCatalog(input.env);
  out({ accounts }, input.table, () => accounts.map((list) => modelsText(list, catalog)).join('\n\n'), input.io.stdout);
  return 0;
}

function modelsText(list: ModelList, catalog: Catalog): string {
  const head = `${list.account} (${providerLabel(catalog, list.kind)})`;
  if ('error' in list) return `${head}: ${list.error}`;
  const width = Math.max(0, ...list.models.map((m) => m.id.length)) + 2;
  const from = list.source === 'catalog' ? ', from models.dev; other ids may work' : '';
  return [`${head}: ${list.models.length} models${from}`, ...list.models.map((m) => `  ${m.id.padEnd(width)}${m.name ?? ''}`.trimEnd())].join('\n');
}

type Router = {
  url: string;
  config: LocalConfig;
  logFile: string | null;
  tracesFolder: string | null;
  close(): Promise<void>;
};

export type ConnectedSession = {
  codexVersion?: string;
  independent?: boolean;
  adaptiveScope?: LearningScope;
  blocked(): string | null;
  project: string;
  verify(config: LocalConfig, catalog: Catalog): LocalConfig;
};

export async function startRouter(opts: {
  agent?: LocalServerOptions['agent'];
  task?: LocalServerOptions['task'];
  connected?: ConnectedSession;
  opencode?: LocalServerOptions['opencode'];
  activity?: ReturnType<typeof trackSession>;
  env: Env;
  token: string;
  notify: (line: string) => void;
  warn: (line: string) => void;
  warnAfterRun: (line: string) => void;
  onRequest?: (record: RequestRecord) => void;
}): Promise<Router> {
  const { env, notify, warn } = opts;
  const saved = readLocalConfig(env);
  const catalog = loadCatalog(env);
  const config = opts.connected?.verify(saved, catalog) ?? saved;
  const inUse = accountsInUse(config);
  const endpoints = keyTargetEndpoints(env, config, catalog, notify);
  const keys: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of inUse) {
    const entry = config.accounts[name];
    if (isPlanAccount(entry)) continue;
    const lookup = resolveKey(env, name, entry);
    if (lookup.found) keys[name] = lookup.key;
    else missing.push(noKeyText(name, entry, lookup));
  }
  if (missing.length) die(missing.join('.\n') + '.', 'local_key_missing');
  for (const notice of new Set(inUse.map((a) => NOTICES[config.accounts[a].provider]))) {
    if (notice) notify(notice);
  }
  const session = readSession(env);
  const usable = session.kind === 'signed-in' || session.kind === 'expired';
  if (inUse.some((a) => config.accounts[a].provider === CHATGPT_PLAN.provider) && !usable) {
    notify(`${sessionProblem(session)} Until then, a tier on the ChatGPT plan answers 503.`);
  }
  const saveProblems = new Set<string>();
  const warnSave = (line: string) => {
    opts.warnAfterRun(line);
    saveProblems.add(line);
  };
  const takeSaveProblems = () => {
    const lines = [...saveProblems];
    saveProblems.clear();
    return lines;
  };
  const phantomKey = phantomKeySource(env);
  const blocked = () => opts.connected?.blocked() ?? routingBlock(env);
  const askForTier = askPhantomForTier(phantomKey, apiBase(env.PHANTOM_BASE_URL), blocked);
  const readImages = imageReaderFor(config.accounts, env);
  const learning = opts.connected?.adaptiveScope && config.log && config.sensitivity === 'balanced' && env.PHANTOM_LEARNING !== '0'
    ? createProjectLearning(env, opts.connected.adaptiveScope, warnSave) : undefined;
  const requests = config.log ? requestLog({ env, warn: warnSave }) : null;
  const uploader = sharingUploader(env, config, { phantomKey, accountKeys: keys, relayToken: opts.token, notify, warn: opts.warnAfterRun });
  const traces = config.improveAiModel
    ? traceLog({ env, warn: warnSave, onWritten: uploader?.add, canSave: tracePermissionForRun(env) }) : null;
  const record: NonNullable<LocalServerOptions['record']> = (r) => {
    requests?.write(r);
    opts.onRequest?.(r);
  };
  const stopCatalogRefresh = refreshCatalogInBackground(env);
  let server;
  try {
    server = await startLocalServer({
      agent: opts.agent,
      task: opts.task,
      connected: Boolean(opts.connected),
      codexVersion: opts.connected?.codexVersion,
      opencode: opts.opencode,
      independent: opts.connected?.independent,
      begin: opts.activity?.begin,
      learning,
      blocked,
      pendingChanged: opts.activity?.pending,
      policyDenied: opts.activity?.deny,
      config,
      keys,
      endpoints,
      token: opts.token,
      picker: phantomPicker({ askForTier, warn, sensitivity: config.sensitivity, imageReaders: imageReadersFor(config, env, readImages) }),
      targetReadsImages: readImages,
      warn,
      takeSaveProblems,
      record,
      trace: traces?.write,
      chatgpt: () => currentSession(env),
    });
  } catch (err) {
    stopCatalogRefresh();
    if (err instanceof CliError) throw err;
    die(`phantom could not listen on 127.0.0.1 (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}).`);
  }
  return {
    url: server.url,
    config,
    logFile: requests ? requestLogPaths(env).current : null,
    tracesFolder: traces ? tracesFolder(env) : null,
    close: async () => {
      stopCatalogRefresh();
      await server.close();
      learning?.save();
      await requests?.idle();
      await traces?.idle();
      await uploader?.close();
    },
  };
}

function sharingUploader(env: Env, config: LocalConfig, opts: { phantomKey: PhantomKeySource; accountKeys: Record<string, string>; relayToken: string; notify: (line: string) => void; warn: (line: string) => void }): TraceUploader | null {
  if (!config.improveAiModel) return null;
  if (doNotTrack(env)) {
    opts.notify(`DO_NOT_TRACK blocks trace uploads and command telemetry. The CLI still saves local traces. ${ROUTING_NOTICE}`);
    return null;
  }
  return traceUploader({
    env,
    phantomKey: opts.phantomKey,
    secretValues: secretValuesToScrub(env, config, opts.accountKeys, opts.relayToken),
    warn: opts.warn,
  });
}

function keyTargetEndpoints(env: Env, config: LocalConfig, catalog: Catalog, notify: (line: string) => void): Record<string, string> {
  const targets = [...new Map(TIERS.map((t): [string, Target] => [formatTarget(config.tiers[t]), config.tiers[t]])).values()];
  const endpoints: Record<string, string> = {};
  const problems: { code: ConnectProblem['code'] | 'local_provider_host_changed'; why: string }[] = [];
  const newPins: Record<string, string> = {};
  for (const target of targets) {
    const account = config.accounts[target.account];
    if (isPlanAccount(account)) continue;
    const found = chatCompletionsUrl(catalog, account.provider, target.model);
    if (!('url' in found)) {
      problems.push({ ...found, why: `${shown(target.account)}:${shown(target.model)}: ${found.why}` });
      continue;
    }
    const host = hostOf(found.url);
    const pinned = account.host ?? newPins[target.account] ?? null;
    if (pinned === null) newPins[target.account] = host;
    else if (pinned !== host) {
      problems.push({ code: 'local_provider_host_changed', why: hostChangedText(target, providerLabel(catalog, account.provider), pinned, host) });
      continue;
    }
    endpoints[formatTarget(target)] = found.url;
  }
  if (problems.length) {
    const howToFix = problems.some((p) => p.code !== 'local_provider_host_changed') ? '\nRun phantom settings to choose another account or model for that tier.' : '';
    die(problems.map((p) => p.why).join('.\n') + '.' + howToFix, problems[0].code);
  }
  if (Object.keys(newPins).length) {
    const saved = readLocalConfig(env);
    for (const [name, host] of Object.entries(newPins)) {
      const account = saved.accounts[name];
      if (!isPlanAccount(account)) account.host = host;
    }
    writeLocalConfig(env, saved);
    for (const [name, host] of Object.entries(newPins)) notify(`phantom now sends ${shown(name)}'s key only to ${host}, the address models.dev gives for it today. If models.dev names another address later, phantom asks you first.`);
  }
  return endpoints;
}

function hostChangedText(target: Target, label: string, pinned: string, host: string): string {
  const name = shown(target.account);
  return `${name}:${shown(target.model)}: models.dev now says ${label} answers at ${host}, but ${name}'s key goes only to ${pinned}, so phantom won't send it there. If ${label} did move, run phantom settings key trust ${name} ${host}`;
}
