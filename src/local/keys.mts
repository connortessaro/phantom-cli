// docs: Where phantom on this computer gets each key account's key, and `phantom settings key`, which makes an account for any provider in models.dev's catalog that takes a key, refusing the rest as the relay does: `resolveKey` is the one place every caller (the server, `settings models`, the tier settings, `settings show`) reads a key from phantom's saved store, an environment variable or a macOS Keychain item, getting the key or a reason it is missing. A new account keeps the address models.dev gives for its provider (`host`), the only place its key goes. The command saves a key with hidden typing, or with --stdin from stdin or from the input text the settings workspace hands it (`key set`), points an account at a Keychain item phantom didn't write (`key use-keychain`), forgets one (`key rm`), and moves an account's key to a new address models.dev gives for its provider (`key trust`). No output holds a key
import path from 'node:path';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { die } from '../core/errors.mts';
import { out, pickIo, type CommandInput } from '../core/helpers.mts';
import { Cancelled, keyboard, type PickIo } from '../core/pick.mts';
import { keychainOn, readSecret, removeSecret, writeSecret } from '../core/secrets.mts';
import { stateDir, type Env } from '../core/state.mts';
import { colorOn, paint } from '../core/style.mts';
import { loadCatalog } from '../catalog/catalog.mts';
import { PHANTOM_AI, hostOf, howToConnect, notYetProblem, providerHost, providerHosts, providerLabel, providerNamed } from './accounts.mts';
import { isAccountName, isPlanAccount, readLocalSettings, savedOrNothing, writeLocalConfig, type KeyAccount, type KeySource, type LocalSettings } from './config.mts';

export function savedKeyPath(env: Env, name: string): string {
  return path.join(stateDir(env), 'local', 'keys', name);
}

function readKeychainItem(service: string, account?: string): string | null {
  const args = ['find-generic-password', '-s', service, ...(account ? ['-a', account] : []), '-w'];
  const r = spawnSync('/usr/bin/security', args, { encoding: 'utf-8' });
  const value = r.status === 0 ? r.stdout.trim() : '';
  return value || null;
}

type KeyMissing = 'no-source' | 'env-unset' | 'saved-gone' | 'saved-unreadable' | 'keychain-unreadable' | 'keychain-not-macos';

type KeyNotFound = { found: false; missing: KeyMissing; reason?: string };

type KeyLookup = { found: true; key: string } | KeyNotFound;

export function resolveKey(env: Env, name: string, account: KeyAccount): KeyLookup {
  const source = account.signIn;
  const missing = (why: KeyMissing): KeyLookup => ({ found: false, missing: why });
  if (!source) return missing('no-source');
  switch (source.from) {
    case 'env': {
      const key = env[source.name]?.trim();
      return key ? { found: true, key } : missing('env-unset');
    }
    case 'saved': {
      const file = savedKeyPath(env, name);
      if (!existsSync(file)) return missing('saved-gone');
      try {
        const key = readSecret(env, file).trim();
        return key ? { found: true, key } : missing('saved-gone');
      } catch (err) {
        return { found: false, missing: 'saved-unreadable', reason: err instanceof Error ? err.message : String(err) };
      }
    }
    case 'keychain': {
      if (process.platform !== 'darwin') return missing('keychain-not-macos');
      const key = readKeychainItem(source.service, source.account);
      return key ? { found: true, key } : missing('keychain-unreadable');
    }
  }
}

export function describeSource(source: KeySource | null): string {
  if (!source) return 'no key source';
  if (source.from === 'saved') return 'saved in phantom';
  if (source.from === 'env') return `environment variable ${source.name}`;
  return keychainItemName(source);
}

const keychainItemName = (item: { service: string; account?: string }) => `Keychain item "${shown(item.service)}"${item.account ? ` (account ${shown(item.account)})` : ''}`;

export function shown(name: string): string {
  const masked = name.replace(/sk-phantom-[A-Za-z0-9_-]+/g, 'sk-phantom-****').replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-****');
  const randomLooking = (part: string) => part.length >= 12 && /[0-9]/.test(part) && /[A-Za-z]/.test(part);
  return masked.replace(/[A-Za-z0-9._-]{24,}/g, (word) => (word.split(/[-.]/).some(randomLooking) ? `${word.slice(0, 4)}****` : word));
}

export function missingText(account: KeyAccount, lookup: KeyNotFound): string {
  const source = account.signIn;
  const why = lookup.missing;
  switch (why) {
    case 'no-source':
      return 'no key is set up';
    case 'env-unset':
      return `${source?.from === 'env' ? source.name : 'its variable'} is not set in this shell`;
    case 'saved-gone':
      return 'the saved key is gone';
    case 'saved-unreadable':
      return `the saved key could not be read: ${lookup.reason}`;
    case 'keychain-unreadable':
      return `the ${source?.from === 'keychain' ? keychainItemName(source) : 'Keychain item'} could not be read: it isn't there, or the Keychain is locked`;
    case 'keychain-not-macos':
      return 'a Keychain item is read only on macOS';
    default: {
      const unhandled: never = why;
      return unhandled;
    }
  }
}

export const fixCommand = (name: string) => `phantom settings key set ${shown(name)}`;

type KeyRow = { account: string; kind: string; label: string; source: KeySource | null; host: string | null; found: boolean; problem?: string; fix?: string };

export function keyRow(env: Env, name: string, account: KeyAccount): KeyRow {
  const lookup = resolveKey(env, name, account);
  const row = { account: name, kind: account.provider, label: providerLabel(loadCatalog(env), account.provider), source: account.signIn, host: account.host };
  return lookup.found ? { ...row, found: true } : { ...row, found: false, problem: missingText(account, lookup), fix: fixCommand(name) };
}

export function keyRowText(row: KeyRow): string {
  const head = `${shown(row.account)} (${row.label}): `;
  const sentTo = row.host ? `, sent only to ${row.host}` : '';
  if (row.found) return `${head}${describeSource(row.source)}, found${sentTo}`;
  return `${head}${row.source ? `${describeSource(row.source)}, ` : ''}not found, ${row.problem}. Run ${row.fix}`;
}

export function noKeyText(name: string, account: KeyAccount, lookup: KeyNotFound): string {
  return `No key for ${shown(name)}: ${missingText(account, lookup)}. Run ${fixCommand(name)}`;
}

const MOVE_KEYS = new Set(['up', 'down', 'left', 'right', 'tab', 'shift-tab', 'home', 'pageup', 'pagedown', 'insert']);

export async function askKey(io: PickIo, question: string): Promise<string | null> {
  const p = paint(io.env, colorOn(io.env, true));
  const keys = (io.keys ?? keyboard)();
  let text = '';
  const draw = (note = 'paste or type · enter go on · esc back') => {
    const width = (io.columns ?? 80) - 1;
    const head = `  ? ${question} `;
    const fits = width - head.length - note.length - 2 >= 8;
    const room = width - head.length - (fits ? note.length + 2 : 0);
    const dots = '•'.repeat(Math.max(0, Math.min(text.length, 48, room)));
    io.write(`\r\x1b[J  ${p.lime('?')} ${p.bold(question)} ${dots}${fits ? `  ${p.dim(note)}` : ''}`);
  };
  try {
    draw();
    for (;;) {
      const key = await keys.next();
      if (key === 'return') {
        if (text.trim()) return text.trim();
        draw('nothing typed yet');
      } else if (key === 'escape' || key === 'end') return null;
      else if (key === 'ctrl-c') throw new Cancelled();
      else {
        if (key === 'backspace' || key === 'delete') text = text.slice(0, -1);
        else if (key === 'space') text += ' ';
        else if (!MOVE_KEYS.has(key)) text += key;
        draw();
      }
    }
  } finally {
    io.write('\r\x1b[J');
    keys.close();
  }
}

function checkedKey(raw: string): string {
  const key = raw.trim();
  if (!key) die('No key was given, so nothing was saved.', 'local_key_empty');
  if (/\s/.test(key)) die('A key is one line with no spaces. Nothing was saved.', 'local_key_invalid');
  return key;
}

function configWith(env: Env, name: string): { config: LocalSettings; account: KeyAccount } {
  const config = structuredClone(savedOrNothing(env));
  const there = Object.hasOwn(config.accounts, name) ? config.accounts[name] : undefined;
  if (there && isPlanAccount(there)) {
    if (there.provider === PHANTOM_AI.provider) die('Run phantom login to sign in to Phantom AI.', 'local_account_no_key');
    die(`${shown(name)} is a ChatGPT plan account: it uses the sign-in from phantom settings chatgpt login, not a key.`, 'local_account_no_key');
  }
  if (there) return { config, account: there };
  const catalog = loadCatalog(env);
  const provider = providerNamed(catalog, name);
  if (!provider) {
    const keyAccounts = Object.keys(config.accounts).filter((a) => !isPlanAccount(config.accounts[a]));
    die(`No key account "${shown(name)}" in local.json, and no provider by that name. It has ${keyAccounts.map(shown).join(', ') || 'none'}; gateway, zai, zai-api or any provider id in models.dev's catalog, such as deepseek, can be added.`, 'local_account_unknown');
  }
  const how = howToConnect(catalog, provider);
  switch (how.by) {
    case 'key':
      break;
    case 'chatgpt-sign-in':
      return die(`${shown(name)} signs in with ChatGPT, not a key: run phantom settings chatgpt login.`, 'local_account_no_key');
    case 'phantom-sign-in':
      return die('Run phantom login to sign in to Phantom AI.', 'local_account_no_key');
    case 'nothing-yet': {
      if (how.why === 'not-in-catalog') break;
      const problem = notYetProblem(catalog, provider, how.why);
      return die(`${problem.why}. local.json is unchanged.`, problem.code);
    }
    default: {
      const unhandled: never = how;
      return unhandled;
    }
  }
  const account: KeyAccount = { provider, signIn: null, host: providerHost(catalog, provider) };
  config.accounts[name] = account;
  return { config, account };
}

function pointAt(env: Env, config: LocalSettings, name: string, key: KeySource | null): KeyAccount {
  const account = config.accounts[name] as KeyAccount;
  account.signIn = key;
  const file = savedKeyPath(env, name);
  if (key?.from !== 'saved' && existsSync(file)) removeSecret(file);
  writeLocalConfig(env, config);
  return account;
}

function saveKey(env: Env, config: LocalSettings, name: string, key: string): KeyAccount {
  const file = savedKeyPath(env, name);
  const pointedBefore = (config.accounts[name] as KeyAccount).signIn?.from === 'saved';
  writeSecret(env, file, key);
  try {
    return pointAt(env, config, name, { from: 'saved' });
  } catch (err) {
    if (!pointedBefore) removeSecret(file);
    throw err;
  }
}

export async function keysCommand(input: CommandInput): Promise<number> {
  const { env, io, argv, flags, table } = input;
  const action = argv[2] !== undefined && !argv[2].startsWith('--') ? argv[2] : undefined;
  const name = argv[3] !== undefined && !argv[3].startsWith('--') ? argv[3] : undefined;
  const show = (row: KeyRow, line: string) => out(row, table, () => line, io.stdout);

  if (!action || !['set', 'use-keychain', 'rm', 'trust'].includes(action)) die('phantom settings key takes set, use-keychain, rm or trust, then an account. phantom settings show lists each key account. See phantom settings --help.', 'local_keys_usage');
  if (!name) die(`Name the account: phantom settings key ${action} <account>, such as gateway, zai or deepseek.`, 'local_keys_usage');
  if (!isAccountName(name)) die(`"${shown(name)}" is not an account name: a name is letters, digits, ., - and _, starting with a letter or digit.`, 'local_keys_usage');

  if (action === 'set') {
    if (argv[4] !== undefined && !argv[4].startsWith('--')) die(`Don't type the key on the command line, where shell history keeps it. Run ${fixCommand(name)} and paste it when asked, or pipe it in with --stdin.`, 'local_keys_usage');
    const { account } = configWith(env, name);
    let raw: string | null;
    if (flags['stdin'] !== undefined) raw = io.input ?? (await readStdin());
    else {
      const pick = pickIo(input);
      if (!pick) die(`${fixCommand(name)} asks for the key at a terminal. In a script, pipe it in: ... | ${fixCommand(name)} --stdin`, 'local_keys_usage');
      raw = await askKey(pick, `Paste the ${providerLabel(loadCatalog(env), account.provider)} key`);
      if (raw === null) die('Nothing was saved.', 'local_keys_cancelled');
    }
    const key = checkedKey(raw);
    const { config } = configWith(env, name);
    show(
      keyRow(env, name, saveKey(env, config, name, key)),
      `Saved the key for ${shown(name)} in ${keychainOn(env) ? 'the macOS Keychain' : 'a file only you can read'}. phantom reads it from there.`,
    );
    return 0;
  }

  if (action === 'use-keychain') {
    const service = flags['service'];
    const itemAccount = flags['keychain-account'];
    if (typeof service !== 'string' || !service) die(`Name the item: phantom settings key use-keychain ${shown(name)} --service <name> [--keychain-account <name>].`, 'local_keys_usage');
    if (itemAccount === true || itemAccount === '') die('--keychain-account needs a name.', 'local_keys_usage');
    if (process.platform !== 'darwin') die(`A Keychain item can be used only on macOS. Save the key in phantom instead: ${fixCommand(name)}`, 'local_keychain_macos_only');
    const item: KeySource = itemAccount === undefined ? { from: 'keychain', service } : { from: 'keychain', service, account: itemAccount };
    const { config } = configWith(env, name);
    if (readKeychainItem(service, itemAccount) === null) {
      die(`Could not read the ${keychainItemName(item)}: it isn't there, or the Keychain is locked. Check it with: security find-generic-password -s ${shown(service)}${itemAccount ? ` -a ${shown(itemAccount)}` : ''}. local.json is unchanged.`, 'local_keychain_unreadable');
    }
    const account = pointAt(env, config, name, item);
    show(keyRow(env, name, account), `${shown(name)} reads its key from the ${keychainItemName(item)}. It can be read. phantom keeps no copy.`);
    return 0;
  }

  const config = readLocalSettings(env);
  const there = Object.hasOwn(config.accounts, name) ? config.accounts[name] : undefined;
  if (!there || isPlanAccount(there)) die(`No key account "${shown(name)}" in local.json.`, 'local_account_unknown');

  if (action === 'trust') {
    const typed = argv[4];
    if (typed === undefined || typed.startsWith('--')) die(`Name the address: phantom settings key trust ${shown(name)} <address>, as the message that sent you here gives it.`, 'local_keys_usage');
    const catalog = loadCatalog(env);
    const offered = providerHosts(catalog, there.provider);
    const host = URL.canParse(typed) ? hostOf(typed) : null;
    if (host === null || !offered.includes(host)) {
      die(`models.dev doesn't give ${shown(typed)} for ${providerLabel(catalog, there.provider)}; it gives ${offered.join(', ') || 'no address phantom can send a key to'}. local.json is unchanged.`, 'local_host_unknown');
    }
    const pinnedBefore = there.host;
    there.host = host;
    writeLocalConfig(env, config);
    show(keyRow(env, name, there), `phantom now sends ${shown(name)}'s key only to ${host}${pinnedBefore && pinnedBefore !== host ? `, no longer to ${pinnedBefore}` : ''}.`);
    return 0;
  }

  const before = there.signIn;
  const account = pointAt(env, config, name, null);
  const kept = before?.from === 'keychain' ? ` The ${keychainItemName(before)} stays; phantom no longer reads it.` : '';
  show(keyRow(env, name, account), `${shown(name)} has no key now.${kept} ${fixCommand(name)} gives it one.`);
  return 0;
}

async function readStdin(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
}
