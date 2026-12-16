// docs: The setting flags of `phantom settings`: each tier's account and model (a name not in local.json makes an account of that provider, reading its key from the first variable in the catalog's keyEnv list unless another account reads it; a provider or model phantom can't reach is refused, as the relay would), the router's sensitivity, and Improve AI model on or off, written to local.json with no keys (its log and accounts kept). --standard and --frontier take <account>:<model> (for Phantom AI, `phantom`, `phantom:free` or `phantom:zdr` alone is enough, and saves the router's id), --sensitivity balanced|conservative|strict and --improve-ai-model on|off (`configFromFlags`). Before any tiers are saved, --standard and --frontier come together, and the other flags write local.json without tiers; scripts type them, and Save on the settings workspace's Routing tab runs the same command with only the rows that changed, and Tab on the setup wizard's Tiers step runs it with both tiers (workspace/step.mts, workspace/setup-step.mts). --improve-ai-model on stops before writing when there is no Phantom key (phantom login), records the moment sharing starts and prints what is shared, where, for how long, and how to turn it off and delete it; off removes that moment (improve-ai-model.mts)
import { loadCatalog, type Catalog } from '../catalog/catalog.mts';
import { readSession } from '../chatgpt/session.mts';
import { phantomProviderCredential, resolveApiKey } from '../agents/phantom-key.mts';
import { die } from '../core/errors.mts';
import { out, type CommandInput } from '../core/helpers.mts';
import type { Env } from '../core/state.mts';
import { PHANTOM_AI, chatCompletionsUrl, howToConnect, modelProblem, notYetProblem, phantomModelAfterAccount, providerHost, providerLabel, providerNamed, splitTarget } from './accounts.mts';
import { SENSITIVITIES, TIERS, TIER_NAME, accountsInUse, describeTier, hasTiers, isPlanAccount, savedOrNothing, writeLocalConfig, type Account, type LocalConfig, type LocalSettings, type Sensitivity, type Target, type Tier } from './config.mts';
import { fixCommand, missingText, resolveKey, shown } from './keys.mts';
import { listModels, type ModelList } from './models.mts';
import { NEEDS_PHANTOM_SIGN_IN, doNotTrack, forgetSharingStarted, improveAiModelText, readSharingStartedAt, recordSharingStarted } from './improve-ai-model.mts';
import { tracesFolder } from './traces.mts';

export const SETTING_FLAGS = [...TIERS, 'sensitivity', 'improve-ai-model'];

const readsVariable = (accounts: LocalConfig['accounts'], name: string) => Object.values(accounts).some((a) => !isPlanAccount(a) && a.signIn?.from === 'env' && a.signIn.name === name);

function newAccount(catalog: Catalog, accounts: LocalConfig['accounts'], provider: string): Account {
  const how = howToConnect(catalog, provider);
  switch (how.by) {
    case 'chatgpt-sign-in':
      return { provider, signIn: { plan: 'chatgpt' } };
    case 'phantom-sign-in':
      return { provider, signIn: { plan: 'phantom' } };
    case 'key':
      return { provider, signIn: how.defaultEnv && !readsVariable(accounts, how.defaultEnv) ? { from: 'env', name: how.defaultEnv } : null, host: providerHost(catalog, provider) };
    case 'nothing-yet': {
      if (how.why === 'not-in-catalog') return { provider, signIn: null, host: null };
      const problem = notYetProblem(catalog, provider, how.why);
      return die(`${problem.why}. local.json is unchanged.`, problem.code);
    }
    default: {
      const unhandled: never = how;
      return unhandled;
    }
  }
}

export async function configFromFlags(input: CommandInput): Promise<number> {
  const { env, io, flags } = input;
  const catalog = loadCatalog(env);
  const { config: checked, chosen } = withFlags(savedOrNothing(env), flags, catalog);

  const lists = new Map<string, Promise<ModelList>>();
  for (const { account, model } of chosen) {
    if (!lists.has(account)) lists.set(account, listModels(account, checked.accounts[account], env));
    const list = await lists.get(account)!;
    if ('error' in list) io.stderr(`Could not check ${shown(model)} on ${shown(account)}: ${list.error}\n`);
    else if (!list.models.some((m) => m.id === model)) {
      if (list.source === 'live') die(`${shown(account)} has no model "${shown(model)}". phantom settings models ${shown(account)} lists them.`, 'local_setup_model');
      io.stderr(`${shown(model)} is not in models.dev's list for the ${providerLabel(catalog, list.kind)}; it is written as typed.\n`);
    }
  }

  const saved = savedOrNothing(env);
  const { config } = withFlags(saved, flags, catalog);
  const turningSharingOn = config.improveAiModel && !saved.improveAiModel;
  if (turningSharingOn && !resolveApiKey(env)) die(`${NEEDS_PHANTOM_SIGN_IN} local.json is unchanged.`, 'improve_ai_model_needs_sign_in');
  if (hasTiers(config)) for (const line of readiness(env, config)) io.stderr(line + '\n');
  const written = writeLocalConfig(env, config);
  if (!config.improveAiModel) forgetSharingStarted(env);
  else if (turningSharingOn || readSharingStartedAt(env) === null) recordSharingStarted(env);
  const { tiers } = config;
  const folder = tracesFolder(env);
  const sharingFlagGiven = flags['improve-ai-model'] !== undefined;
  const lines = [
    `Wrote ${written}.`,
    ...(tiers ? TIERS.map((t) => `${TIER_NAME[t]}: ${describeTier(tiers[t], config.accounts)}`) : ['No tiers yet: set them with --standard <account>:<model> --frontier <account>:<model>.']),
    ...(flags['sensitivity'] !== undefined ? [`Sensitivity: ${config.sensitivity}, from the next phantom pi (one already running keeps its setting).`] : []),
    ...(sharingFlagGiven ? ['', improveAiModelText(config.improveAiModel, folder)] : []),
    ...(sharingFlagGiven && config.improveAiModel && doNotTrack(env) ? ['DO_NOT_TRACK is set in this shell, so nothing is shared while it is.'] : []),
  ];
  out({ file: written, tiers: config.tiers, sensitivity: config.sensitivity, improve_ai_model: config.improveAiModel, traces_folder: folder }, input.table, () => lines.join('\n'), io.stdout);
  return 0;
}

function withFlags(base: LocalSettings, flags: CommandInput['flags'], catalog: Catalog): { config: LocalSettings; chosen: Target[] } {
  const config = structuredClone(base);
  const { accounts } = config;
  const picked: Partial<Record<Tier, Target>> = {};
  const chosen: Target[] = [];
  const improveAiModel = flags['improve-ai-model'];
  if (improveAiModel !== undefined) {
    if (improveAiModel !== 'on' && improveAiModel !== 'off') die('--improve-ai-model takes on or off.', 'local_setup_usage');
    config.improveAiModel = improveAiModel === 'on';
  }
  const sensitivity = flags['sensitivity'];
  if (sensitivity !== undefined) {
    if (!SENSITIVITIES.includes(sensitivity as Sensitivity)) die('--sensitivity takes balanced, conservative or strict.', 'local_setup_usage');
    config.sensitivity = sensitivity as Sensitivity;
  }
  for (const tier of TIERS) {
    const value = flags[tier];
    if (value === undefined) continue;
    const split = typeof value === 'string' ? splitTarget(value) : null;
    const named = split && (Object.hasOwn(accounts, split.name) ? accounts[split.name].provider : providerNamed(catalog, split.name));
    if (!split || (!split.model && named !== PHANTOM_AI.provider)) die(`--${tier} needs an account and a model, such as zai:glm-5.4.`, 'local_setup_usage');
    const { name } = split;
    if (!Object.hasOwn(accounts, name)) {
      if (!named) die(`--${tier} names account "${shown(name)}". Use an account in local.json, gateway, zai, zai-api, chatgpt, phantom or a provider id from models.dev's catalog, such as deepseek.`, 'local_setup_usage');
      accounts[name] = newAccount(catalog, accounts, named);
    }
    const model = accounts[name].provider === PHANTOM_AI.provider ? phantomModelAfterAccount(split.model) : split.model;
    const problem = modelProblem(accounts[name].provider, model);
    if (problem) die(`--${tier}: ${problem}.`, 'local_setup_usage');
    const account = accounts[name];
    if (!isPlanAccount(account)) {
      const found = chatCompletionsUrl(catalog, account.provider, model);
      if ('code' in found && found.code !== 'local_provider_unknown') die(`--${tier}: ${found.why}. local.json is unchanged.`, found.code);
    }
    const target = { account: name, model };
    picked[tier] = target;
    chosen.push(target);
  }
  if (chosen.length) {
    const standard = picked.standard ?? config.tiers?.standard;
    const frontier = picked.frontier ?? config.tiers?.frontier;
    if (!standard || !frontier) die('No tiers are saved yet, so give --standard and --frontier together. local.json is unchanged.', 'local_setup_usage');
    config.tiers = { standard, frontier };
  }
  return { config, chosen };
}

function readiness(env: Env, config: LocalConfig): string[] {
  const lines: string[] = [];
  for (const name of accountsInUse(config)) {
    const account = config.accounts[name];
    if (account.provider === PHANTOM_AI.provider) {
      if (!phantomProviderCredential(env)) lines.push(`${shown(name)}: run phantom login before using this tier.`);
      continue;
    }
    if (isPlanAccount(account)) {
      if (readSession(env).kind !== 'signed-in') lines.push(`${shown(name)}: run phantom settings chatgpt login before using this tier.`);
      continue;
    }
    const lookup = resolveKey(env, name, account);
    if (!lookup.found) lines.push(`${shown(name)}: ${missingText(account, lookup)}. Run ${fixCommand(name)} first.`);
  }
  return lines;
}
