import type { ReactNode } from 'react';
import { AccountsTab } from './accounts.tsx';
import { AGENT_TAB } from './agent-tab.mts';
import { AgentsTab } from './agents.tsx';
import { OVERVIEW_TAB, OverviewTab } from './overview.tsx';
import { PROVIDERS_TAB } from './providers-tab.mts';
import { REPORT_TAB } from './report-tab.mts';
import { RoutingTab } from './routing.tsx';
import { SETTINGS_TAB } from './settings-tab.mts';
import type { Tab, TabLogic, TabState } from './state.mts';
import { UsageTab } from './usage.tsx';

/** A tab: its name on the tab bar, how it takes keys, and how it draws. */
export type TabDefinition<T extends Tab> = TabLogic<T> & {
  label: string;
  View: (props: { state: TabState<T>; width: number }) => ReactNode;
};

export const TABS: { [T in Tab]: TabDefinition<T> } = {
  overview: { ...OVERVIEW_TAB, label: 'OVERVIEW', View: OverviewTab },
  agent: { ...AGENT_TAB, label: 'AGENT', View: AgentsTab },
  providers: { ...PROVIDERS_TAB, label: 'PROVIDERS', View: AccountsTab },
  settings: { ...SETTINGS_TAB, label: 'SETTINGS', View: RoutingTab },
  report: { ...REPORT_TAB, label: 'REPORT', View: UsageTab },
};
