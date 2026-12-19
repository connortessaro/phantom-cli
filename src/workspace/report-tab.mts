import { orderedSessions } from './agent-tab.mts';
import { USAGE_DAYS, reportLines } from './data.mts';
import { reportRows, reportWidth } from './layout.mts';
import { NONE, isKey, isText, type KeyPress, type ReportFocus, type Shared, type Step, type TabLogic, type TabState } from './state.mts';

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

function onKey(state: ReportState, focus: ReportFocus, press: KeyPress): Step {
  const sessions = orderedSessions(state.data.live);
  if (isText(press, 's') && sessions.length) return at(state, { at: 'live', sessionId: sessions[0].id });
  switch (focus.at) {
    case 'live': {
      if (isText(press, 'h')) return at(state, { at: 'tab-bar' });
      const index = sessions.findIndex(({ id }) => id === focus.sessionId);
      const next = sessions[index + (isKey(press, 'up') ? -1 : isKey(press, 'down') ? 1 : 0)];
      return next ? at(state, { at: 'live', sessionId: next.id }) : { state, effect: NONE };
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
  if (focus.at === 'live' && !state.data.live.sessions.some((session) => session.id === focus.sessionId)) return firstFocus(state);
  if (focus.at !== 'lines') return focus;
  const last = lastReportTop(state);
  return last > 0 ? { at: 'lines', top: Math.min(focus.top, last) } : { at: 'range' };
}

function hint(state: ReportState, focus: ReportFocus): string {
  switch (focus.at) {
    case 'tab-bar':
      return (state.data.live.sessions.length ? 's live  ' : '') + '←→ tabs  ↓ range  ? help  q quit';
    case 'live':
      return '↑↓ session  h history  ←→ tabs  esc home  q quit';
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
  return session ? { at: 'live', sessionId: session.id } : { at: 'tab-bar' };
}

export const REPORT_TAB: TabLogic<'report'> = {
  firstFocus,
  refit,
  keyShare: (focus) => (focus.at === 'range' ? 'choices' : 'list'),
  onEscape: (state, focus) => (focus.at === 'lines' ? at(state, { at: 'range' }) : null),
  onKey,
  hint,
};
