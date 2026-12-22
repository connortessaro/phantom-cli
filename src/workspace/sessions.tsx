import { AGENTS } from '../agents/command.mts';
import { cut, cutMiddle } from '../core/style.mts';
import { sessionStatus } from './agents.tsx';
import { Box, Text } from './colors.tsx';
import { Rule } from './parts.tsx';
import { sessionRows } from './report-tab.mts';
import { percentOf } from './report-table.mts';
import type { LiveFocus, TabState } from './state.mts';

type Row = ReturnType<typeof sessionRows>['rows'][number];

function workerStatus(worker: NonNullable<Row['worker']>) {
  if (worker.pending) return worker.target ? 'Sending' : 'Deciding';
  if (worker.stopped || worker.last?.outcome === 'client-closed') return 'Stopped';
  return worker.last?.outcome === 'ok' ? 'Idle' : 'Failed';
}

function requestFor({ session, worker, tree }: Row) {
  if (worker) return worker;
  if (!tree && session.workers?.length) return session.workers[0];
  return { last: tree ? null : session.last, target: undefined, adjustment: undefined, previousTier: undefined, stopped: false, pending: session.pending };
}

export function Sessions({ state, focus }: { state: TabState<'report'>; focus: LiveFocus }) {
  const { sessions, rows, index } = sessionRows(state, focus);
  const selected = rows[index];
  const width = Math.min(96, state.size.columns - 4);
  const spacious = state.size.rows >= 24;
  const capacity = Math.max(2, state.size.rows - (spacious ? 18 : 12));
  const start = Math.max(0, Math.min(index - Math.floor(capacity / 2), rows.length - capacity));
  const report = state.data.usage['1'];
  const summary = selected ? requestFor(selected) : null;
  const last = summary?.last;
  const target = summary?.target;
  const shown = target ?? (summary?.pending || summary?.stopped ? undefined : last);
  const blocked = selected?.session.lastBlocked;
  const run = selected?.tree && !selected.worker ? selected.session : undefined;
  const switchLabel = shown && summary?.previousTier && summary.previousTier !== shown.tier ? summary.previousTier + ' → ' + shown.tier : '';
  const reason = blocked ?? (run ? `${run.completed} completed   ·   ${run.failed} failed   ·   ${run.pending} in flight` : target ? 'Sending request' : summary?.pending ? 'Choosing a model' : summary?.stopped ? 'Request stopped' : last?.explanation ?? last?.reason);
  const title = start > 0 && selected.worker ? AGENTS[selected.session.agent].name + ' · ' + cutMiddle(selected.session.project, width - 20) : sessions.length > 1 ? `Session ${sessions.indexOf(selected.session) + 1} of ${sessions.length}` : 'Active';
  const labelWidth = Math.floor(width * 0.36);
  const statusWidth = width >= 74 ? 22 : 12;
  const modelWidth = width - labelWidth - statusWidth - 12;
  const failures = report.failures.reduce((sum, entry) => sum + entry.requests, 0);
  return (
    <Box flexDirection="column" marginX={2} width={width}>
      <Rule label={title} width={width} indent={0} />
      <Box flexDirection="column" marginTop={spacious ? 1 : 0}>
        {!selected ? <Text color="muted">No active sessions</Text> : null}
        {rows.slice(start, start + capacity).map((row) => {
          const { session, tree, worker } = row;
          const active = selected === row;
          const detail = requestFor(row);
          const current = detail.target ?? (detail.pending || detail.stopped ? null : detail.last);
          const status = worker ? workerStatus(worker) : sessionStatus(session, state.data.live.mode);
          const warning = /failed|blocked|disconnected/i.test(status);
          const marker = tree ? focus.collapsed.includes(session.id) ? '▸ ' : '▾ ' : '';
          const name = worker ? '   ' + worker.name : marker + AGENTS[session.agent].name + ' · ' + session.project;
          return (
            <Text key={session.id + worker?.name} backgroundColor={active ? 'selected' : undefined} wrap="truncate">
              <Text color="accent">{active ? '› ' : '  '}</Text>
              <Text bold={!worker || active}>{cutMiddle(name, labelWidth - 1).padEnd(labelWidth)}</Text>
              <Text color={active ? 'text' : 'muted'}>{cutMiddle(current?.model ?? '', modelWidth - 1).padEnd(modelWidth)}</Text>
              <Text color={current?.tier === 'Frontier' ? 'accentBright' : 'muted'}>{(current?.tier ?? '').padEnd(10)}</Text>
              <Text color={warning ? 'warn' : detail.pending ? 'accent' : 'muted'}>{cut(status.replace('Waiting for first request', 'Waiting').replace(/Routing (\d+) requests?$/, 'Routing $1'), statusWidth).padStart(statusWidth)}</Text>
            </Text>
          );
        })}
      </Box>
      {selected ? (
        <Box flexDirection="column" marginTop={spacious ? 1 : 0}>
          {shown ? (
            <Text wrap="truncate">
              {switchLabel ? <Text color="accent">{switchLabel + '   '}</Text> : null}
              <Text bold>{cutMiddle(shown.model, width - (switchLabel ? 38 : 20))}</Text>
              <Text color="muted">{' · ' + shown.account}</Text>
            </Text>
          ) : null}
          <Text color={blocked ? 'warn' : 'text'}>{cut(reason ?? 'Waiting for first request', width)}</Text>
          {summary?.adjustment ? <Text color="accent">{cut(summary.adjustment, width)}</Text> : null}
        </Box>
      ) : null}
      <Box flexDirection="column" marginTop={spacious ? 2 : 1}>
        <Rule label="Last 24 hours" width={width} indent={0} />
        <Text>
          {report.requests ? (
            <>
              <Text bold>{report.requests.toLocaleString('en-US')}</Text> requests
              <Text color="muted">{'   ·   '}</Text>
              <Text color="accent">{percentOf(report.tiers.frontier, report.requests)} Frontier</Text>
              {failures ? <Text color="warn">{`   ·   ${failures} failed`}</Text> : null}
            </>
          ) : <Text color="muted">{state.data.localLog ? 'No requests recorded' : 'Local request log off'}</Text>}
        </Text>
        <Box marginTop={spacious ? 1 : 0}><Text color="accent">[ h  Usage history ]</Text></Box>
      </Box>
    </Box>
  );
}
