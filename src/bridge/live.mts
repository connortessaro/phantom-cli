import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { paint } from '../core/style.mts';
import type { Agent } from '../agents/command.mts';
import { whyInWords } from '../local/status-line.mts';
import { TIER_NAME, type Tier } from '../local/config.mts';
import { shown } from '../local/redact.mts';
import type { WorkerName } from '../local/agent-headers.mts';
import type { RequestRecord } from '../local/request-log.mts';

import { routingBlock, routingMode } from './mode.mts';

export const folderKey = (project: string) => createHash('sha256').update(project).digest('hex');

const folder = (env: Env) => path.join(stateDir(env), 'live');
export const label = (name: string) => shown(name).replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 100);

type LastRequest = {
  at: number;
  outcome: RequestRecord['outcome'];
  account: string;
  model: string;
  reason: string;
  explanation?: string;
  tier: string;
};

type WorkerActivity = {
  name: WorkerName;
  pending: number;
  last: LastRequest | null;
  target?: { tier: string; model: string; account: string };
  stopped?: boolean;
  adjustment?: string;
  previousTier?: string;
};

type Session = {
  workers?: WorkerActivity[];
  id: string;
  pid: number;
  agent: Agent;
  version?: string;
  project: string;
  projectKey?: string;
  updated: number;
  pending: number;
  completed: number;
  failed: number;
  last: LastRequest | null;
  lastBlocked?: string;
  disconnected: boolean;
};

function explainRoute(record: RequestRecord, actualTier: Tier): string | undefined {
  const selected = TIER_NAME[record.picked];
  if (actualTier !== record.picked) {
    return `The ${selected} provider refused its key, so PHANTOM tried ${TIER_NAME[actualTier]}.`;
  }
  switch (record.reason) {
    case 'retry-choice':
      return `You chose ${selected} for the retry after a failed check.`;
    case 'router:dimensions':
      return `Chat and tool activity favored ${selected}.`;
    case 'router:fall_open':
      return 'No strong signal. Used the Standard default.';
    case 'router:capable_hold':
      return 'Kept Frontier for continuity with the last step.';
    case 'router:override':
      return 'A recovery rule selected Frontier.';
    case 'said-failed':
      return 'You reported a failed attempt.';
    case 'agent-failed':
      return 'The agent reported a failed attempt.';
    case 'router:unavailable':
      return `Router unavailable. Used ${selected} as a fallback.`;
    case 'too-large':
      return 'Too much context to move up to Frontier.';
    case 'helper':
      return 'This helper uses Standard by default.';
    case 'image':
      return `Selected ${selected} to read an image.`;
    default:
      return undefined;
  }
}

export function trackSession(env: Env, agent: Agent, project: string, connected: () => boolean, warn: (message: string) => void, version?: string) {
  const id = randomBytes(8).toString('hex');
  const file = path.join(folder(env), id + '.json');
  const session: Session = { id, pid: process.pid, agent, version, project: label(path.basename(project)), projectKey: folderKey(project), updated: Date.now(), pending: 0, completed: 0, failed: 0, last: null, disconnected: false };
  let closed = false;
  let warned = false;
  let denied = 0;
  function publish() {
    if (closed) return;
    session.updated = Date.now();
    session.disconnected = !connected();
    try {
      writePrivate(env, file, JSON.stringify(session));
    } catch {
      if (!warned) warn('Cannot update PHANTOM live status. Check the state folder permissions.');
      warned = true;
    }
  }
  function recordResult(record: RequestRecord, actualTier: Tier = record.picked) {
    const { outcome, model, account, reason } = record;
    if (outcome === 'ok') session.completed++;
    else session.failed++;
    delete session.lastBlocked;
    const last = {
      at: Date.now(),
      outcome,
      model: label(model),
      account: label(account),
      reason: actualTier === record.picked ? whyInWords({ tier: record.picked, reason }, 'router decision') : 'provider key refused',
      explanation: explainRoute(record, actualTier),
      tier: TIER_NAME[actualTier],
    };
    return last;
  }
  let latest = 0;
  const latestByWorker = new Map<WorkerName, number>();
  publish();
  const heartbeat = setInterval(publish, 3000);
  heartbeat.unref();
  return {
    blocked(): string | null {
      if (!connected()) return 'PHANTOM disconnected. Close this session and launch the agent again.';
      return routingBlock(env);
    },
    pending(count: number) {
      session.pending = count;
      publish();
    },
    deny(message: string) {
      denied++;
      session.failed++;
      session.lastBlocked = label(message);
      publish();
    },
    denials: () => denied,
    record(record: RequestRecord, actualTier: Tier = record.picked) {
      session.last = recordResult(record, actualTier);
      publish();
    },
    begin(name: WorkerName, adjustment?: string) {
      const rows = session.workers ??= [];
      let current = rows.find((entry) => entry.name === name);
      if (!current) {
        current = { name, pending: 0, last: null };
        rows.push(current);
      }
      const row = current;
      const order = ++latest;
      latestByWorker.set(name, order);
      row.pending++;
      row.previousTier = row.last?.tier;
      row.stopped = false;
      row.adjustment = adjustment;
      delete row.target;
      publish();
      let ended = false;
      function end(result?: LastRequest) {
        ended = true;
        row.pending--;
        if (latestByWorker.get(name) === order) {
          delete row.target;
          row.stopped = !result;
          if (result) row.last = result;
        }
        if (result && order === latest) session.last = result;
        publish();
      }
      return {
        selected(tier: Tier, model: string, account: string) {
          if (ended || latestByWorker.get(name) !== order) return;
          row.target = { tier: TIER_NAME[tier], model: label(model), account: label(account) };
          publish();
        },
        finish(record: RequestRecord, tier: Tier) {
          if (!ended) end(recordResult(record, tier));
        },
        cancel() {
          if (!ended) end();
        },
      };
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      try {
        rmSync(file, { force: true });
      } catch {
        if (!warned) warn('Cannot clear PHANTOM live status. Check the state folder permissions.');
      }
    },
  };
}

export type Activity = ReturnType<typeof localActivity>;

export function localActivity(env: Env, now = Date.now()) {
  const sessions: Session[] = [];
  const dir = folder(env);
  for (const entry of existsSync(dir) ? readdirSync(dir) : []) {
    if (!/^[a-f0-9]{16}\.json$/.test(entry)) continue;
    try {
      const session: Session = JSON.parse(readFileSync(path.join(dir, entry), 'utf8'));
      if (session.id + '.json' !== entry || !(session.updated <= now && now - session.updated < 10000) || !(session.pid > 0)) continue;
      process.kill(session.pid, 0);
      sessions.push(session);
    } catch {
      continue;
    }
  }
  const mode = routingMode(env);
  return { mode, paused: mode === 'paused', sessions: sessions.sort((a, b) => a.id.localeCompare(b.id)) };
}

export function activityText(activity: Activity, p = paint({}, false)): string {
  const title = activity.mode === 'off' ? p.yellow('Off') : activity.paused ? p.yellow('Paused') : activity.sessions.length ? 'Connected' : 'No connected sessions';
  const rows = activity.sessions.flatMap(({ agent, version, id, project, pending, last, lastBlocked, completed, failed, disconnected }) => {
    const state = disconnected ? p.yellow('Disconnected') : pending ? p.lime(activity.mode === 'on' ? 'Routing' : 'Finishing') : activity.mode === 'off' ? p.yellow('Off') : activity.paused ? p.yellow('Paused') : lastBlocked ? p.yellow('Request blocked') : !last ? 'Waiting for first request' : last.outcome === 'ok' ? 'Idle' : p.yellow('Request failed');
    const detail = last ? [`    Last · ${last.tier} · ${last.model} on ${last.account} · ${last.reason} · ${new Date(last.at).toLocaleTimeString()}`] : [];
    const name = agent + (version ? ' ' + version : '');
    return [
      `  ${p.bold(name)} · ${project} · ${p.muted(id.slice(0, 6))}   ${state}`,
      ...(lastBlocked ? ['    ' + lastBlocked] : []),
      ...detail,
      `    ${completed} completed, ${failed} failed`,
    ];
  });
  return ['  ' + p.bold('PHANTOM') + ' · ' + title, ...rows].join('\n');
}
