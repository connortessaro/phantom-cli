import { Box, Text, type Role } from './colors.tsx';
import { CHATGPT_PLAN } from '../local/accounts.mts';
import { TIER_NAME } from '../local/config.mts';
import { ACCOUNT_STATE_WORD, providerName, type Provider } from '../cli/accounts.mts';
import { cut } from '../core/style.mts';
import { Buttons, Dropdown, FilterLine, LEFT_BAR, Notice, ProblemNotice, Rule, Table, TextBox, windowAround } from './parts.tsx';
import { providerOfTarget, targetLabel } from './data.mts';
import { spareRow } from './layout.mts';
import { accountActions, connectableOptions, visibleAccounts } from './providers-tab.mts';
import { rowValue } from './settings-tab.mts';
import type { AccountAction, TabState } from './state.mts';

const actionLabel = (action: AccountAction, keychain: boolean): string => {
  switch (action) {
    case 'connect':
      return keychain ? 'Save key (c)' : 'Save key (c)';
    case 'keychain':
      return 'Keychain (k)';
    case 'remove':
      return 'Remove (x)';
    case 'sign-in':
      return 'Sign in (c)';
    case 'sign-out':
      return 'Sign out (x)';
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
};

const ROOMY_PROVIDER_ROWS = 34;
const MAX_AVAILABLE_TO_ADD = 10;

const used = (p: Provider) => p.usedBy.length > 0;
const signsIn = (p: Provider) => p.kind === CHATGPT_PLAN.provider;

export const stateCell = (p: Provider) => {
  const word = ACCOUNT_STATE_WORD[p.state.kind];
  return p.state.ready ? `✓ ${word}` : !p.inFile && !signsIn(p) ? '– not connected' : p.inFile && used(p) ? `! ${word}` : `– ${word}`;
};

const stateColor = (p: Provider): Role => (p.state.ready ? 'good' : p.inFile && used(p) ? 'warn' : 'muted');

export function fromCell(p: Provider, keychain: boolean): string {
  if (signsIn(p)) return p.state.ready || p.from ? 'sign-in' : '';
  if (!p.state.ready) return '';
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
  return tiers.length ? tiers.join(', ') : p.state.ready ? 'nothing' : '';
}

const hostName = (host: string) => host.replace(/^https?:\/\//, '');
const sentTo = (p: Provider) => (p.host ? `, sent only to ${hostName(p.host)}` : '');

export function accountDetail(p: Provider, keychain: boolean): string[] {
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

const shortUseBadge = (p: Provider): string => {
  if (p.usedBy.includes('standard') && p.usedBy.includes('frontier')) return 'Std, Frt';
  if (p.usedBy.includes('standard')) return 'Standard';
  if (p.usedBy.includes('frontier')) return 'Frontier';
  return p.state.ready ? 'ready' : '';
};

export function AccountsTab({ state, width }: { state: TabState<'providers'>; width: number }) {
  const { focus, activity } = state;
  const rows = visibleAccounts(state);
  const all = state.data.providers;
  const keychain = state.data.keychain;

  if (state.data.problem) return <ProblemNotice problem={state.data.problem} />;

  if (activity.kind === 'signing-in') {
    return (
      <Notice title={`Sign in with ${activity.label}`} color="accent">
        <Text>Waiting for your browser approval…</Text>
        {activity.code ? (
          <Text>
            Code: <Text bold color="accent">{activity.code}</Text>
          </Text>
        ) : null}
        {activity.url ? <Text color="muted">{cut(activity.url, width - 8)}</Text> : null}
        <Box marginTop={1}>
          <Text color="muted">Press esc to cancel sign-in and return to Providers.</Text>
        </Box>
      </Notice>
    );
  }

  if (focus.at === 'add-provider') {
    return (
      <Box flexDirection="column">
        <Box marginLeft={2} marginBottom={spareRow(state.size)}>
          <Text>
          <Text color="accent">▌</Text>
          <Text bold color="accent"> ADD A MODEL PROVIDER</Text>
          <Text color="muted">  sign in or paste an API key</Text>
        </Text>
        </Box>
        <Dropdown
          options={connectableOptions(state, focus.filter)}
          chosen={focus.option}
          filter={focus.filter}
          problems={[]}
          loading={false}
          height={Math.max(5, state.size.rows - 10)}
          placeholder="type to filter providers (e.g. anthropic, gateway, chatgpt)"
          emptyText="no matching provider in models.dev catalog"
        />
      </Box>
    );
  }

  if (focus.at === 'confirm-account') {
    const target = all.find((p) => p.name === focus.account);
    const name = target ? providerName(target, all) : focus.account;
    const source = target?.source;
    const removing = focus.action === 'remove';
    return (
      <Notice title={removing ? `REMOVE THE KEY FOR ${name.toUpperCase()}?` : `SIGN OUT OF ${name.toUpperCase()}?`} color="warn">
        <Text>
          {!removing
            ? 'Your plan stops being used until you sign in again.'
            : source?.from === 'keychain'
              ? `PHANTOM stops using the Keychain item "${source.service}". The item itself stays in your Keychain.`
              : `PHANTOM deletes the key it saved${target?.usedBy.length ? `, and ${target.usedBy.map((tier) => TIER_NAME[tier]).join(' and ')} stops working` : ''}. To use this provider again you paste the key again.`}
        </Text>
        <Box marginTop={1}>
          <Buttons
            buttons={[
              { value: 'cancel', label: removing ? 'Keep key' : 'Stay signed in' },
              { value: 'confirm', label: removing ? 'Remove key' : 'Sign out' },
            ]}
            focused={focus.highlighted}
          />
        </Box>
      </Notice>
    );
  }

  if (focus.at === 'pick-tier') {
    const source = all.find((provider) => provider.name === focus.account)?.source;
    const keyOrigin = !source ? '' : source.from === 'saved' ? 'Key saved.' : source.from === 'env' ? `Key from ${source.name}.` : 'Key from the Keychain.';
    return (
      <Notice title={focus.label.toUpperCase()} color="good">
        <Text>Standard handles everyday work. Frontier handles harder tasks.</Text>
        {keyOrigin ? <Text color="muted">{`${keyOrigin} Access has not been verified.`}</Text> : null}
        <Box marginTop={1}>
          <Buttons
            buttons={[
              { value: 'standard', label: 'Set Standard' },
              { value: 'frontier', label: 'Set Frontier' },
              { value: 'done', label: 'Done' },
            ]}
            focused={focus.choice}
          />
        </Box>
      </Notice>
    );
  }

  if (focus.at === 'key-entry' && focus.origin.from === 'catalog') {
    const pending = focus.origin.provider;
    const hostNote = pending.host ? `, sent only to ${hostName(pending.host)}` : '';
    return (
      <Notice title={pending.label} color="accent">
        <Text color="text">{`Connect with an API key${hostNote}.`}</Text>
        <Box marginTop={1}>
          <TextBox label={focus.purpose === 'key' ? `${pending.label} key` : "Keychain item's service name"} text={focus.text} masked={focus.purpose === 'key'} />
        </Box>
        <Box marginTop={1}>
          <Text color="muted">Press ctrl+k to switch between pasting a key and using a Keychain item.</Text>
        </Box>
      </Notice>
    );
  }

  const account = focus.at === 'provider' || focus.at === 'action' || focus.at === 'key-entry' ? focus.account : null;
  const provider = all.find((p) => p.name === account) ?? rows[0];

  if (width >= 76) {
    const leftWidth = Math.min(34, Math.max(26, Math.floor(width * 0.36)));
    const rightWidth = Math.max(30, width - leftWidth - 7);
    const roomy = state.size.rows >= ROOMY_PROVIDER_ROWS;
    const listHeight = Math.max(4, Math.floor((state.size.rows - 9) / (roomy ? 3 : 1)));
    const focusedIdx = Math.max(0, rows.findIndex((p) => p.name === account));
    const win = windowAround(rows, focusedIdx, listHeight);
    const dividerRows = roomy ? Math.max(win.shown.length * 3 + 4, 22) : Math.max(win.shown.length + 3 + (win.above > 0 ? 1 : 0) + (win.below > 0 ? 1 : 0), 10);

    return (
      <Box flexDirection="column">
        <FilterLine text={state.providerFilter} focused={focus.at === 'filter'} placeholder="search providers" />
        <Box marginTop={1} paddingLeft={2} flexDirection="row">
          <Box flexDirection="column" width={leftWidth} flexShrink={0}>
            <Text>
              <Text color="accent">▌</Text>
              <Text bold color="accent">{' PROVIDERS'}</Text>
            </Text>
            {win.above > 0 ? <Text color="muted">{`  ↑ ${win.above} more`}</Text> : null}
            {!rows.length ? <Text color="muted">  No matching provider.</Text> : null}
            {win.shown.map((p) => {
              const on = p.name === account;
              const badge = shortUseBadge(p);
              const mark = p.state.ready ? '✓' : p.inFile && used(p) ? '!' : '·';
              const markColor: Role = p.state.ready ? 'good' : p.inFile && used(p) ? 'warn' : 'muted';
              const nameRoom = Math.max(8, leftWidth - 6 - (badge ? badge.length + 1 : 0));
              const line = (
                <Text key={p.name} backgroundColor={on ? 'selected' : undefined}>
                  <Text bold color="accent">
                    {on ? '▸ ' : '  '}
                  </Text>
                  <Text color={markColor}>{`${mark} `}</Text>
                  <Text bold={on}>{cut(providerName(p, all), nameRoom).padEnd(nameRoom)}</Text>
                  {badge ? <Text color="muted">{` ${badge}`}</Text> : null}
                </Text>
              );
              if (!roomy) return line;
              return (
                <Box key={p.name} flexDirection="column" marginBottom={1}>
                  {line}
                  <Text backgroundColor={on ? 'selected' : undefined} color={markColor}>
                    {`    ${cut(stateCell(p), leftWidth - 6)}`.padEnd(leftWidth)}
                  </Text>
                </Box>
              );
            })}
            {win.below > 0 ? <Text color="muted">{`  ↓ ${win.below} more`}</Text> : null}
            <Box marginTop={win.shown.length ? 1 : 0}>
              <Text backgroundColor={focus.at === 'add-button' ? 'selected' : undefined} color={focus.at === 'add-button' ? 'accent' : 'muted'} bold={focus.at === 'add-button'}>
                {focus.at === 'add-button' ? '▸ + Add provider (a)' : '  + Add provider (a)'}
              </Text>
            </Box>
          </Box>
          <Box flexDirection="column" width={3} flexShrink={0}>
            {Array.from({ length: dividerRows }, (_, k) => (
              <Text key={k} color="hairline">
                {' │ '}
              </Text>
            ))}
          </Box>
          <Box flexDirection="column" width={rightWidth} flexShrink={0}>
            {provider ? (
              <Box
                flexDirection="column"
                backgroundColor="surface"
                borderStyle={LEFT_BAR}
                borderLeft
                borderTop={false}
                borderRight={false}
                borderBottom={false}
                borderColor={focus.at === 'action' || focus.at === 'key-entry' ? 'accentBright' : provider.state.ready ? 'accent' : 'line'}
                paddingX={1}
                minHeight={dividerRows}
              >
                <Box justifyContent="space-between">
                  <Text bold color="accentBright">{providerName(provider, all)}</Text>
                  <Text bold color={stateColor(provider)}>{stateCell(provider)}</Text>
                </Box>
                <Box marginTop={1} flexDirection="column">
                  <Text>
                    <Text bold color="accentDim">{'FROM   '}</Text>
                    <Text>{fromCell(provider, keychain) || 'none'}</Text>
                  </Text>
                  {provider.host ? (
                    <Text>
                      <Text bold color="accentDim">{'HOST   '}</Text>
                      <Text>{cut(hostName(provider.host), Math.max(10, rightWidth - 11))}</Text>
                    </Text>
                  ) : null}
                  <Text>
                    <Text bold color="accentDim">{'TIERS  '}</Text>
                    <Text>{usedForCell(provider) || 'none'}</Text>
                    {provider.requests !== null && provider.state.ready ? <Text color="muted">{` · ${provider.requests} reqs 24h`}</Text> : null}
                  </Text>
                </Box>
                <Box marginTop={1} flexDirection="column">
                  {accountDetail(provider, keychain).map((line, k) => (
                    <Text key={k} color={k === 0 ? 'text' : 'muted'}>
                      {line}
                    </Text>
                  ))}
                </Box>
                {focus.at === 'key-entry' && provider.kind !== CHATGPT_PLAN.provider ? (
                  <Box marginTop={1} flexDirection="column">
                    <TextBox label={focus.purpose === 'key' ? `${provider.label} key` : "Keychain item's service name"} text={focus.text} masked={focus.purpose === 'key'} />
                    <Text color="muted">ctrl+k switches key / Keychain</Text>
                  </Box>
                ) : (
                  <Box marginTop={1} flexDirection="column">
                    <Buttons buttons={accountActions(provider).map((a) => ({ value: a, label: actionLabel(a, keychain) }))} focused={focus.at === 'action' ? focus.action : null} />
                    {provider.state.ready ? (
                      <Text color="muted">Press m to choose models for {provider.label}.</Text>
                    ) : null}
                  </Box>
                )}
                {roomy && focus.at !== 'key-entry' ? (
                  <Box marginTop={2} flexDirection="column">
                    <Rule width={rightWidth - 4} label="ROUTING NOW" indent={0} />
                    {(['standard', 'frontier'] as const).map((tier) => {
                      const target = rowValue(state, tier);
                      const thisProvider = providerOfTarget(target, state.data.providers)?.name === provider.name;
                      return (
                        <Text key={tier}>
                          <Text bold color={thisProvider ? 'accentBright' : 'accentDim'}>{`${tier === 'standard' ? 'STANDARD ' : 'FRONTIER '} `}</Text>
                          <Text color={thisProvider ? undefined : 'muted'}>{cut(targetLabel(target, state.data.providers), rightWidth - 16)}</Text>
                          {thisProvider ? <Text color="accent">{'  ◀ this provider'}</Text> : null}
                        </Text>
                      );
                    })}
                  </Box>
                ) : null}
                {roomy && focus.at !== 'key-entry' ? (
                  <Box marginTop={2} flexDirection="column">
                    <Rule width={rightWidth - 4} label="AVAILABLE TO ADD" indent={0} />
                    {connectableOptions(state)
                      .filter((option) => !state.data.providers.some((p) => p.name === option.value))
                      .slice(0, MAX_AVAILABLE_TO_ADD)
                      .map((option) => (
                        <Text key={option.value}>
                          <Text>{cut(option.label, 28).padEnd(30)}</Text>
                          <Text color="muted">{option.hint?.split(' · ').slice(1).join(' · ')}</Text>
                        </Text>
                      ))}
                    <Text color="muted">Press a to add one.</Text>
                  </Box>
                ) : null}
              </Box>
            ) : (
              <Box flexDirection="column" backgroundColor="surface" paddingX={1}>
                <Text color="muted">Press Enter or a to connect a provider.</Text>
              </Box>
            )}
          </Box>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <FilterLine text={state.providerFilter} focused={focus.at === 'filter'} placeholder="filter providers" />
      <Box marginTop={1}>
        <Table
          width={width}
          height={Math.max(3, state.size.rows - 14)}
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
        <Notice title={providerName(provider, all)} color={focus.at === 'action' || focus.at === 'key-entry' ? 'accent' : 'line'}>
          {accountDetail(provider, keychain).map((line, k) => (
            <Text key={k} color={k === 0 ? 'text' : 'muted'}>
              {line}
            </Text>
          ))}
          {focus.at === 'key-entry' && provider.kind !== CHATGPT_PLAN.provider ? (
            <TextBox label={focus.purpose === 'key' ? `${provider.label} key` : "Keychain item's service name"} text={focus.text} masked={focus.purpose === 'key'} />
          ) : (
            <Buttons buttons={accountActions(provider).map((a) => ({ value: a, label: actionLabel(a, keychain) }))} focused={focus.at === 'action' ? focus.action : null} />
          )}
        </Notice>
      ) : null}
      <Box flexShrink={0} marginLeft={2} marginTop={1}>
        <Buttons buttons={[{ value: 'add', label: '+ Add provider' }]} focused={focus.at === 'add-button' ? 'add' : null} />
      </Box>
    </Box>
  );
}
