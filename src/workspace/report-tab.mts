import { orderedSessions } from './agent-tab.mts';
import { USAGE_DAYS, reportLines } from './data.mts';
import { reportRows, reportWidth } from './layout.mts';
import { NONE, isKey, isText, type KeyPress, type LiveFocus, type ReportFocus, type Shared, type Step, type TabLogic, type TabState } from './state.mts';

type ReportState = TabState<'report'>;

const at = (state: Shared, focus: ReportFocus): Step => ({ state: { ...state, tab: 'report', focus }, effect: NONE });

/** The report's lines for the chosen range, at the window's width. */
export const usageReport = (state: Shared) => reportLines(state.data.usage[state.usageDays], reportWidth(state.size));

/** The highest first line the report scrolls to; 0 when every line fits. */
function lastReportTop(state: Shared) {
  const count = usageReport(state).length;
  return Math.max(0, count - reportRows(state.size, count));
}

function onRange(state: ReportState, press: KeyPress): Step {
  if (isKey(press, 'up')) return at(state, { at: 'tab-bar' });
  const index = USAGE_DAYS.indexOf(state.usageDays);
  if (isKey(press, 'left')) return { state: { ...state, usageDays: USAGE_DAYS[(index + USAGE_DAYS.length - 1) % USAGE_DAYS.length] }, effect: NONE };
  if (isKey(press, 'right')) return { state: { ...state, usageDays: USAGE_DAYS[(index + 1) % USAGE_DAYS.length] }, effect: NONE };
  if (isKey(press, 'down') && lastReportTop(state) > 0) return at(state, { at: 'lines', top: 0 });
  return { state, effect: NONE };
}

export function sessionRows(state: Shared, focus: LiveFocus) {
  const sessions = orderedSessions(state.data.live);
  const rows = sessions.flatMap((session) => {
    const workers = session.workers ?? [];
    const tree = workers.some((worker) => worker.name !== 'Main');
    const children = tree && !focus.collapsed.includes(session.id) ? workers : [];
    return [{ session, tree, worker: undefined }, ...children.map((worker) => ({ session, tree, worker }))];
  });
  const index = rows.findIndex(({ session, worker }) => session.id === focus.sessionId && worker?.name === focus.worker);
  return { sessions, rows, index: Math.max(0, index) };
}

function onKey(state: ReportState, focus: ReportFocus, press: KeyPress): Step {
  if (isText(press, 's')) return at(state, firstFocus(state));
  switch (focus.at) {
    case 'live': {
      if (isText(press, 'h')) return at(state, { at: 'tab-bar' });
      const { rows, index } = sessionRows(state, focus);
      if (!rows.length && isKey(press, 'down', 'enter')) return at(state, { at: 'range' });
      const row = rows[index];
      if (row?.tree && isKey(press, 'enter')) {
        const sessionId = row.session.id;
        const collapsed = focus.collapsed.includes(sessionId) ? focus.collapsed.filter((id) => id !== sessionId) : [...focus.collapsed, sessionId];
        return at(state, { at: 'live', sessionId, collapsed });
      }
      const next = rows[index + (isKey(press, 'up') ? -1 : isKey(press, 'down') ? 1 : 0)];
      return next ? at(state, { ...focus, sessionId: next.session.id, worker: next.worker?.name }) : { state, effect: NONE };
    }
    case 'tab-bar':
      return isKey(press, 'down', 'enter') ? at(state, { at: 'range' }) : { state, effect: NONE };
    case 'range':
      return onRange(state, press);
    case 'lines':
      if (isKey(press, 'up')) return at(state, focus.top > 0 ? { at: 'lines', top: focus.top - 1 } : { at: 'range' });
      if (isKey(press, 'down')) return at(state, { at: 'lines', top: Math.min(lastReportTop(state), focus.top + 1) });
      return { state, effect: NONE };
    default: {
      const unhandled: never = focus;
      return unhandled;
    }
  }
}

function refit(state: ReportState, focus: ReportFocus): ReportFocus {
  if (focus.at === 'live') {
    const sessions = state.data.live.sessions;
    const selected = sessions.find((session) => session.id === focus.sessionId);
    if (!selected) return firstFocus(state);
    if (focus.worker && !selected.workers?.some((row) => row.name === focus.worker)) return { ...focus, worker: undefined };
    return focus;
  }
  if (focus.at !== 'lines') return focus;
  const last = lastReportTop(state);
  return last > 0 ? { at: 'lines', top: Math.min(focus.top, last) } : { at: 'range' };
}

function hint(state: ReportState, focus: ReportFocus): string {
  switch (focus.at) {
    case 'tab-bar':
      return 's sessions  ←→ tabs  ↓ range  ? help  q quit';
    case 'live':
      if (!state.data.live.sessions.length) return '↵ history  ←→ tabs  esc home  q quit';
      return '↑↓ select  ' + (sessionRows(state, focus).rows.some((row) => row.tree) ? '↵ toggle  ' : '') + 'h history  ←→ tabs  q quit';
    case 'range':
      return lastReportTop(state) > 0 ? '←→ range  ↑ tabs  ↓ report  ? help  q quit' : '←→ range  ↑ tabs  esc home  ? help  q quit';
    case 'lines':
      return '↑↓ scroll  ←→ tabs  esc back  ? help  q quit';
    default: {
      const unhandled: never = focus;
      return unhandled;
    }
  }
}

function firstFocus(state: Shared): ReportFocus {
  const session = orderedSessions(state.data.live)[0];
  return { at: 'live', sessionId: session?.id, collapsed: [] };
}

export const REPORT_TAB: TabLogic<'report'> = {
  firstFocus,
  refit,
  keyShare: (focus) => (focus.at === 'range' ? 'choices' : 'list'),
  onEscape: (state, focus) => (focus.at === 'lines' ? at(state, { at: 'range' }) : focus.at === 'tab-bar' ? at(state, firstFocus(state)) : null),
  onKey,
  hint,
};
