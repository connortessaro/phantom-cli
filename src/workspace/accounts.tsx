// docs: The Accounts tab of the settings workspace: a one-line filter over the accounts table (each account, its state, where its key comes from, the tiers it is used for and its requests in the last 24 hours), and a box under the table for the focused account that says where its key comes from and the one address it goes to, with that account's buttons drawn unfilled until focus moves into the box: Save a key in Keychain, Use a Keychain item and Remove key for a key account (no Remove key for a key read from an environment variable, which the box says to unset in the shell instead), Sign in or Sign out for ChatGPT, and Sign in, Use free models and Sign out for Phantom AI. The key field shows one dot per character, up to 48. A ✓ state is good green; a missing key is yellow only when a tier uses that account, and muted otherwise
import { Box, Text, type Role } from './colors.tsx';
import { CHATGPT_PLAN, PHANTOM_AI } from '../local/accounts.mts';
import { TIER_NAME } from '../local/config.mts';
import { providerName, type Provider } from '../cli/accounts.mts';
import { Buttons, FilterLine, Table, TextBox, THIN_BORDER } from './parts.tsx';
import { accountActions, visibleAccounts, type AccountAction, type WorkspaceState } from './step.mts';

const actionLabel = (action: AccountAction, keychain: boolean): string => {
  switch (action) {
    case 'connect':
      return keychain ? 'Save a key in Keychain' : 'Save a key';
    case 'keychain':
      return 'Use a Keychain item';
    case 'remove':
      return 'Remove key';
    case 'sign-in':
      return 'Sign in';
    case 'sign-out':
      return 'Sign out';
    case 'use-free':
      return 'Use free models';
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
};

const used = (p: Provider) => p.usedBy.length > 0;

const signsIn = (p: Provider) => p.kind === CHATGPT_PLAN.provider || p.kind === PHANTOM_AI.provider;

export const stateCell = (p: Provider) => (p.state.ready ? `✓ ${p.state.word}` : !p.inFile && !signsIn(p) ? '– not connected' : p.inFile && used(p) ? `! ${p.state.word}` : `– ${p.state.word}`);

const stateColor = (p: Provider): Role => (p.state.ready ? 'good' : p.inFile && used(p) ? 'warn' : 'muted');

export function fromCell(p: Provider, keychain: boolean): string {
  if (signsIn(p)) return p.state.ready || p.from ? 'sign-in' : '';
  switch (p.source?.from) {
    case undefined:
      return '';
    case 'env':
      return 'env var';
    case 'saved':
      return keychain ? 'Keychain' : 'file';
    case 'keychain':
      return 'Keychain';
  }
}

export function usedForCell(p: Provider): string {
  const tiers = p.usedBy.map((tier) => TIER_NAME[tier]);
  const picking = p.kind === PHANTOM_AI.provider && p.state.ready ? ['picking tiers'] : [];
  const uses = [...picking, ...tiers];
  return uses.length ? uses.join(', ') : p.state.ready ? 'nothing' : '';
}

const hostName = (host: string) => host.replace(/^https?:\/\//, '');

const sentTo = (p: Provider) => (p.host ? `, sent only to ${hostName(p.host)}` : '');

export function accountDetail(p: Provider, keychain: boolean): string[] {
  if (p.kind === PHANTOM_AI.provider) {
    return p.state.ready ? ['Signed in. Phantom AI picks the tier for each step your agent takes.'] : ['Not signed in. Without it, every step goes to Frontier, your most expensive model.'];
  }
  if (p.kind === CHATGPT_PLAN.provider) {
    if (p.state.ready) return [`Signed in as ${p.from}. Calls are billed to your ChatGPT plan.`];
    if (p.from) return [`Signed in as ${p.from}, but ChatGPT plan use is not allowed.`, 'Sign out, then sign in again and allow plan use.'];
    return ['Not signed in. Sign in to use your ChatGPT plan in a tier.'];
  }
  const source = p.source;
  if (!source) return ['No key yet.'];
  if (!p.state.ready) return [`No key found: ${p.problem ?? 'no key is set up'}.`];
  switch (source.from) {
    case 'env':
      return [`Key from ${source.name}${sentTo(p)}.`, `Unset ${source.name} in your shell to stop using it.`];
    case 'saved':
      return [`Key saved in ${keychain ? 'the macOS Keychain' : 'a file only you can read'}${sentTo(p)}.`];
    case 'keychain':
      return [`Key from the Keychain item "${source.service}"${sentTo(p)}.`];
  }
}

const ROWS_AROUND_TABLE = 11;
const tableHeight = (rows: number) => rows - ROWS_AROUND_TABLE - (rows >= 20 ? 1 : 0) - (rows >= 24 ? 2 : 0);

export function AccountsTab({ state, width }: { state: WorkspaceState; width: number }) {
  const focus = state.focus;
  const rows = visibleAccounts(state);
  const all = state.data.providers;
  const keychain = state.data.keychain;
  const account = focus.at === 'row' ? focus.value : focus.at === 'action' || focus.at === 'textbox' ? focus.account : null;
  const provider = all.find((p) => p.name === account);
  return (
    <Box flexDirection="column">
      <FilterLine text={state.filter} focused={focus.at === 'filter'} placeholder="filter accounts" />
      <Box marginTop={state.size.rows >= 24 ? 1 : 0}>
        <Table
          width={width}
          height={tableHeight(state.size.rows)}
          rows={rows}
          keyOf={(p) => p.name}
          focused={account}
          columns={[
            { head: 'account', cell: (p) => providerName(p, all) },
            { head: 'state', cell: stateCell, color: stateColor },
            { head: 'from', cell: (p) => fromCell(p, keychain) },
            { head: 'used for', cell: usedForCell, color: (p) => (usedForCell(p) === 'nothing' ? 'muted' : undefined) },
            { head: 'reqs 24h', cell: (p) => (p.requests === null || !p.state.ready ? '' : String(p.requests)), right: true },
          ]}
        />
      </Box>
      {!rows.length ? <Text color="muted">    No account matches the filter.</Text> : null}
      {provider ? (
        <Box flexDirection="column" flexShrink={0} borderStyle={THIN_BORDER} borderColor={focus.at === 'action' || focus.at === 'textbox' ? 'accent' : 'line'} paddingX={1} marginLeft={2} marginRight={2}>
          <Text bold>{providerName(provider, all)}</Text>
          {accountDetail(provider, keychain).map((line, k) => (
            <Text key={k} color={k === 0 ? 'text' : 'muted'}>
              {line}
            </Text>
          ))}
          {focus.at === 'textbox' && provider.kind !== CHATGPT_PLAN.provider ? (
            <Box marginTop={state.size.rows >= 24 ? 1 : 0}>
              <TextBox label={focus.purpose === 'key' ? `${provider.label} key` : "Keychain item's service name"} text={focus.text} masked={focus.purpose === 'key'} />
            </Box>
          ) : (
            <Box marginTop={state.size.rows >= 24 ? 1 : 0}>
              <Buttons buttons={accountActions(provider).map((a) => ({ value: a, label: actionLabel(a, keychain) }))} focused={focus.at === 'action' ? focus.action : null} />
            </Box>
          )}
        </Box>
      ) : null}
    </Box>
  );
}
