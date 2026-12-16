// docs: The commands of phantom on this computer. `phantom settings` for scripts: the tier flags (tiers.mts), `show` (what is set up, naming where each key comes from but never printing it, whether ChatGPT is signed in, and whether a Phantom key is there to ask Phantom AI for tiers), `models` (each account's models, with Phantom AI's ZDR and free ones tagged, first fetching models.dev's catalog when the saved copy is over a day old, up to 10 seconds), `key` (keys.mts), `chatgpt` (chatgpt/command.mts) and `shared-traces delete` (improve-ai-model.mts); at a terminal with nothing else, cli/run.mts opens the settings workspace (workspace/workspace.tsx) instead. `phantom report` sums up the saved requests and says whether Improve AI model is on and how many traces are saved. `phantom replay` runs the saved traces through the tier decision again (replay.mts). `startRouter` starts phantom on 127.0.0.1 for `phantom pi`, `opencode`, `claude` and `codex`, first finding each key target's Chat Completions URL in models.dev's catalog and each key (a target it can't reach, one whose address is not the account's `host`, or a missing key, stops it; an account with no `host` yet keeps the one it reaches now, saying so), asking Phantom AI for each tier on the Phantom key (Frontier, with a notice, when there is none), saving one line per request unless local.json turns the log off, and while Improve AI model is on saving each request's trace and, unless DO_NOT_TRACK is set or there is no Phantom key, uploading it in the background (trace-upload.mts, with every key it resolved scrubbed), and refreshing models.dev's catalog in the background until it closes
import { existsSync } from 'node:fs';
import { phantomKeyNotice, phantomProviderCredential, resolveApiKey, type PhantomKey } from '../agents/phantom-key.mts';
import { loadCatalog, refreshCatalog, refreshCatalogInBackground, type Catalog } from '../catalog/catalog.mts';
import { currentSession, readSession } from '../chatgpt/session.mts';
import { chatgptCommand } from '../chatgpt/command.mts';
import { CliError, die } from '../core/errors.mts';
import { apiBase } from '../core/request.mts';
import { out, type CommandInput } from '../core/helpers.mts';
import type { Env } from '../core/state.mts';
import { CHATGPT_PLAN, NOTICES, PHANTOM_AI, chatCompletionsUrl, hostOf, providerLabel, providerNamed, type ConnectProblem } from './accounts.mts';
import { sessionProblem } from './chatgpt-plan.mts';
import { SENSITIVITIES, TIERS, accountsInUse, describeTier, isPlanAccount, localConfigPath, readLocalConfig, readLocalSettings, savedOrNothing, writeLocalConfig, type Account, type LocalConfig, type LocalSettings, type Sensitivity, type Target } from './config.mts';
import { MAX_MOVE_UP_TOKENS, askPhantomForTier, phantomPicker } from './decide.mts';
import { replay, replayText } from './replay.mts';
import { keyRow, keyRowText, keysCommand, noKeyText, resolveKey, shown } from './keys.mts';
import { imageReaderFor, imageReadersFor, listModels, type ModelEntry, type ModelList } from './models.mts';
import { SETTING_FLAGS, configFromFlags } from './tiers.mts';
import { parseSince, readRequestLog, reportText, summarize } from './report.mts';
import { requestLog, requestLogPaths, type RequestRecord } from './request-log.mts';
import { endpointKey, startLocalServer } from './server.mts';
import { doNotTrack, readSharingStartedAt, recordSharingStarted, sharedTracesCommand } from './improve-ai-model.mts';
import { secretValuesToScrub, shareableTraceCheck, traceUploader, type TraceUploader } from './trace-upload.mts';
import { traceLog, tracesFolder, tracesSize } from './traces.mts';

const SETTINGS_WORDS = ['show', 'models', 'key', 'chatgpt', 'shared-traces'];

export async function settingsCommand(input: CommandInput): Promise<number> {
  const { subcommand, env, io } = input;
  if (subcommand === 'show') {
    const settings = readLocalSettings(env);
    out(statusOf(settings, env), input.table, (s) => statusText(s as Status, settings.accounts), io.stdout);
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
  out({ ...report, improve_ai_model: improveAiModel }, input.table, () => `${reportText(report)}\n${improveAiModelReportText(improveAiModel)}`, input.io.stdout);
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

function improveAiModelReportText(t: { on: boolean | null; traces_folder: string; files: number; bytes: number }): string {
  const size = t.bytes < 1024 ? `${t.bytes} bytes` : t.bytes < 1024 ** 2 ? `${Math.round(t.bytes / 1024)} KB` : `${(t.bytes / 1024 ** 2).toFixed(1)} MB`;
  const saved = t.files ? `${t.files} trace file${t.files === 1 ? '' : 's'}, ${size} in ${t.traces_folder}` : 'no traces saved';
  const on = t.on === null ? "unknown, since local.json can't be read (phantom settings show says why)" : t.on ? 'on' : 'off';
  return `Improve AI model (shares full prompts and answers): ${on}; ${saved}.`;
}

type Status = ReturnType<typeof statusOf>;

function statusOf(config: LocalSettings, env: Env) {
  const session = readSession(env);
  const phantomKey = phantomKeyState(env);
  return {
    file: localConfigPath(env),
    tiers: config.tiers,
    keys: Object.entries(config.accounts).flatMap(([account, entry]) => (isPlanAccount(entry) ? [] : [keyRow(env, account, entry)])),
    chatgpt: session.kind === 'signed-out' ? { signed_in: false as const } : { signed_in: true as const, email: session.account.email, plan_use: session.kind !== 'plan-off' },
    phantom_key: phantomKey.found,
    ...(phantomKey.problem && { phantom_key_problem: phantomKey.problem }),
    phantom: { signed_in: phantomProviderCredential(env) !== null },
    sensitivity: config.sensitivity,
    improve_ai_model: { on: config.improveAiModel, do_not_track: doNotTrack(env), traces_folder: tracesFolder(env) },
  };
}

export function phantomKeyState(env: Env): { found: boolean; problem?: string } {
  try {
    return { found: resolveApiKey(env) !== null };
  } catch (err) {
    if (err instanceof CliError) return { found: false, problem: err.message };
    throw err;
  }
}

function statusText(s: Status, accounts: LocalSettings['accounts']): string {
  const { tiers } = s;
  const chatgpt = s.chatgpt.signed_in ? `ChatGPT: signed in as ${s.chatgpt.email}, plan use ${s.chatgpt.plan_use ? 'on' : 'off'}` : 'ChatGPT: not signed in. Run phantom settings chatgpt login.';
  return [
    `Settings: ${s.file}`,
    ...(tiers ? TIERS.map((t) => `${t === 'standard' ? 'Standard' : 'Frontier'}: ${describeTier(tiers[t], accounts)}`) : ['Tiers: none yet. Run phantom settings to choose a model for Standard and Frontier.']),
    ...s.keys.map((k) => `Key for ${keyRowText(k)}`),
    chatgpt,
    s.phantom.signed_in ? 'Phantom AI: signed in.' : 'Phantom AI: run phantom login to sign in.',
    s.phantom_key ? 'Tiers: phantom asks Phantom AI for each tier, on your Phantom key' : `Tiers: no Phantom key, so phantom picks Frontier. ${s.phantom_key_problem ?? 'Run phantom login, or set PHANTOM_API_KEY.'}`,
    `Sensitivity: ${s.sensitivity}`,
    improveAiModelStatusText(s.improve_ai_model),
  ].join('\n');
}

function improveAiModelStatusText(sharing: Status['improve_ai_model']): string {
  if (!sharing.on) return 'Improve AI model: off (nothing is shared, and no prompts or answers are saved)';
  if (sharing.do_not_track) return `Improve AI model: on, but DO_NOT_TRACK is set, so nothing is shared. Traces are saved in ${sharing.traces_folder}`;
  return `Improve AI model: on, sharing each request's prompt and answer (secrets removed) and each command's name with Phantom AI. Traces are saved in ${sharing.traces_folder}`;
}

async function modelsCommand(input: CommandInput): Promise<number> {
  const only = input.argv[2] !== undefined && !input.argv[2].startsWith('--') ? input.argv[2] : undefined;
  const accountsByName: Record<string, Account> = only && providerNamed(loadCatalog(input.env), only) === PHANTOM_AI.provider
    ? { [only]: { provider: PHANTOM_AI.provider, signIn: { plan: 'phantom' } }, ...savedOrNothing(input.env).accounts }
    : readLocalSettings(input.env).accounts;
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
  const tags = (m: ModelEntry) => [...(m.zdr ? ['ZDR'] : []), ...(m.free ? ['free'] : [])].join(' ');
  return [`${head}: ${list.models.length} models${from}`, ...list.models.map((m) => `  ${m.id.padEnd(width)}${[m.name, tags(m)].filter(Boolean).join('  ')}`.trimEnd())].join('\n');
}

type Router = {
  url: string;
  config: LocalConfig;
  logFile: string | null;
  tracesFolder: string | null;
  close(): Promise<void>;
};

export async function startRouter(opts: {
  env: Env;
  token: string;
  notify: (line: string) => void;
  warn: (line: string) => void;
  warnAfterRun: (line: string) => void;
  onRequest?: (record: RequestRecord) => void;
}): Promise<Router> {
  const { env, notify, warn } = opts;
  const config = readLocalConfig(env);
  const inUse = accountsInUse(config);
  const endpoints = keyTargetEndpoints(env, config, loadCatalog(env), notify);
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
  if (inUse.some((a) => config.accounts[a].provider === PHANTOM_AI.provider) && !phantomProviderCredential(env)) {
    notify('Run phantom login before using Phantom AI. Until then, a tier on Phantom AI answers 503.');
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
  const phantomKey = resolveApiKey(env);
  if (!phantomKey) notify('No Phantom key, so phantom picks Frontier instead of asking Phantom AI for each tier. Run phantom login, or set PHANTOM_API_KEY.');
  const notice = phantomKeyNotice(env, phantomKey);
  if (notice) notify(notice);
  const askForTier = phantomKey ? askPhantomForTier(phantomKey.key, apiBase(env.PHANTOM_BASE_URL)) : null;
  const readImages = imageReaderFor(config.accounts, env);
  const requests = config.log ? requestLog({ env, warn: warnSave }) : null;
  const uploader = sharingUploader(env, config, { phantomKey, accountKeys: keys, relayToken: opts.token, notify, warn: opts.warnAfterRun });
  const traces = config.improveAiModel ? traceLog({ env, warn: warnSave, onWritten: uploader?.add }) : null;
  const record = (r: RequestRecord) => {
    requests?.write(r);
    opts.onRequest?.(r);
  };
  const stopCatalogRefresh = refreshCatalogInBackground(env);
  let server;
  try {
    server = await startLocalServer({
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
      phantom: { baseUrl: env.PHANTOM_BASE_URL, key: () => phantomProviderCredential(env) },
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
      await requests?.idle();
      await traces?.idle();
      await uploader?.close();
    },
  };
}

const PHANTOM_AI_ACCOUNT: Account = { provider: PHANTOM_AI.provider, signIn: { plan: 'phantom' } };

function sharingUploader(env: Env, config: LocalConfig, opts: { phantomKey: PhantomKey | null; accountKeys: Record<string, string>; relayToken: string; notify: (line: string) => void; warn: (line: string) => void }): TraceUploader | null {
  if (!config.improveAiModel) return null;
  if (doNotTrack(env)) {
    opts.notify('DO_NOT_TRACK is set, so Improve AI model shares nothing this run. Traces are still saved on this computer.');
    return null;
  }
  if (!opts.phantomKey) {
    opts.notify('Improve AI model is on, but there is no Phantom key, so nothing is shared this run. Run phantom login.');
    return null;
  }
  if (readSharingStartedAt(env) === null) recordSharingStarted(env);
  return traceUploader({
    env,
    phantomKey: opts.phantomKey.key,
    secretValues: secretValuesToScrub(env, config, opts.accountKeys, opts.relayToken),
    shareable: shareableTraceCheck(config.accounts, async () => {
      const list = await listModels(PHANTOM_AI.provider, PHANTOM_AI_ACCOUNT, env);
      return 'models' in list ? list.models : null;
    }),
    warn: opts.warn,
  });
}

function keyTargetEndpoints(env: Env, config: LocalConfig, catalog: Catalog, notify: (line: string) => void): Record<string, string> {
  const targets = [...new Map(TIERS.map((t): [string, Target] => [endpointKey(config.tiers[t]), config.tiers[t]])).values()];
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
    endpoints[endpointKey(target)] = found.url;
  }
  if (problems.length) die(problems.map((p) => p.why).join('.\n') + '.', problems[0].code);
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
