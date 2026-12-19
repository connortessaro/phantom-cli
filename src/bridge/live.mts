import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { stateDir, writePrivate, type Env } from '../core/state.mts';
import { paint } from '../core/style.mts';
import type { Agent } from '../agents/command.mts';
import { whyInWords } from '../local/status-line.mts';
import { TIER_NAME, type Tier } from '../local/config.mts';
import { shown } from '../local/redact.mts';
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

type Session = {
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
  frontierLimit: number | null;
  frontierAttempts: number;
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
    case 'router:dimensions':
      return `The router scored recent conversation and tool activity in favor of ${selected}.`;
    case 'router:fall_open':
      return 'The router found no strong routing signal and used the Standard default.';
    case 'router:capable_hold':
      return 'An earlier request moved up to Frontier. PHANTOM kept this request there for continuity.';
    case 'router:override':
      return 'An override moved this request to Frontier. Critical errors, repeated failures, or context compaction can trigger an override.';
    case 'said-failed':
      return 'You reported a failed attempt, so PHANTOM moved this request to Frontier.';
    case 'agent-failed':
      return 'The agent reported a failed attempt, so PHANTOM moved this request to Frontier.';
    case 'router:unavailable':
      return `The router did not return a tier, so PHANTOM used ${selected} as a fallback.`;
    case 'too-large':
      return 'The conversation exceeded the size limit for moving up to Frontier, so PHANTOM used Standard.';
    case 'helper':
      return 'PHANTOM uses Standard for requests from this kind of helper agent.';
    case 'image':
      return `This request included an image. PHANTOM picked ${selected} for image support.`;
    default:
      return undefined;
  }
}

export function trackSession(env: Env, agent: Agent, project: string, connected: () => boolean, warn: (message: string) => void, version?: string, frontierLimit: number | null = null) {
  const id = randomBytes(8).toString('hex');
  const file = path.join(folder(env), id + '.json');
  const session: Session = { id, pid: process.pid, agent, version, project: label(path.basename(project)), projectKey: folderKey(project), updated: Date.now(), pending: 0, completed: 0, failed: 0, frontierLimit, frontierAttempts: 0, last: null, disconnected: false };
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
  publish();
  const heartbeat = setInterval(publish, 3000);
  heartbeat.unref();
  return {
    blocked(): string | null {
      if (!connected()) return 'PHANTOM disconnected. Close this session and launch the agent again.';
      return routingBlock(env);
    },
    reserveFrontier(): boolean {
      if (frontierLimit !== null && session.frontierAttempts >= frontierLimit) return false;
      session.frontierAttempts++;
      publish();
      return true;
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
      const { outcome, model, account, reason } = record;
      if (outcome === 'ok') session.completed++;
      else session.failed++;
      delete session.lastBlocked;
      session.last = {
        at: Date.now(),
        outcome,
        model: label(model),
        account: label(account),
        reason: actualTier === record.picked ? whyInWords({ tier: record.picked, reason }, 'router decision') : 'provider key refused',
        explanation: explainRoute(record, actualTier),
        tier: TIER_NAME[actualTier],
      };
      publish();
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
  const rows = activity.sessions.flatMap(({ agent, version, id, project, pending, last, lastBlocked, completed, failed, disconnected, frontierLimit, frontierAttempts }) => {
    const state = disconnected ? p.yellow('Disconnected') : pending ? p.lime(activity.mode === 'on' ? 'Routing' : 'Finishing') : activity.mode === 'off' ? p.yellow('Off') : activity.paused ? p.yellow('Paused') : lastBlocked ? p.yellow('Request blocked') : !last ? 'Waiting for first request' : last.outcome === 'ok' ? 'Idle' : p.yellow('Request failed');
    const detail = last ? [`    Last · ${last.tier} · ${last.model} on ${last.account} · ${last.reason} · ${new Date(last.at).toLocaleTimeString()}`] : [];
    const budget = frontierLimit === null ? '' : ` · Frontier attempts ${frontierAttempts}/${frontierLimit}`;
    const name = agent + (version ? ' ' + version : '');
    return [
      `  ${p.bold(name)} · ${project} · ${p.muted(id.slice(0, 6))}   ${state}`,
      ...(lastBlocked ? ['    ' + lastBlocked] : []),
      ...detail,
      `    ${completed} completed, ${failed} failed${budget}`,
    ];
  });
  return ['  ' + p.bold('PHANTOM') + ' · ' + title, ...rows].join('\n');
}
