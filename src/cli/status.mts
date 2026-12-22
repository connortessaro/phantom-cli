import { CliError } from '../core/errors.mts';
import { out, type CommandInput } from '../core/helpers.mts';
import { apiBase, apiError, explainNetworkError, fetchAnswer, type Answer } from '../core/request.mts';
import { colorOn, paint } from '../core/style.mts';
import { activityText, localActivity } from '../bridge/live.mts';
import { folderConnections } from '../bridge/connection.mts';

const STATUS_TIMEOUT_MS = 10_000;

export type ServiceState = { up: true; url: string; commit: string | null } | { up: false; url: string; reason: string };

export async function checkService(baseUrl: string | undefined, timeoutMs: number): Promise<ServiceState> {
  const url = new URL(apiBase(baseUrl)).origin;
  try {
    const [health, version] = await Promise.all([
      fetchAnswer(`${url}/api/health`, {}, 'GET /api/health', timeoutMs),
      fetchAnswer(`${url}/api/version`, {}, 'GET /api/version', timeoutMs).catch(() => null),
    ]);
    if (!health.res.ok) return { up: false, url, reason: downReason(health.res.status, health.answer, url) };
    return { up: true, url, commit: version?.res.ok ? commitIn(version.answer) : null };
  } catch (err) {
    return { up: false, url, reason: unreachableReason(err, new URL(url).host) };
  }
}

function downReason(status: number, answer: Answer, url: string): string {
  if (status === 404) {
    return `PHANTOM did not answer at ${url}/api/health (HTTP 404). Check PHANTOM_BASE_URL.`;
  }
  const said = answer.kind === 'json' ? apiError(status, answer.json).message : '';
  const detail = said && said !== `HTTP ${status}` ? `: ${said}` : '.';
  return `PHANTOM is down (HTTP ${status})${detail} Wait a few minutes and try again.`;
}

function unreachableReason(err: unknown, host: string): string {
  if (err instanceof CliError) return err.message;
  return explainNetworkError(err, host) ?? `phantom could not reach ${host} (${err instanceof Error ? err.message : String(err)}). Check that you are online, then try again.`;
}

function commitIn(answer: Answer): string | null {
  const commit = (answer.json as { commit?: unknown }).commit;
  return typeof commit === 'string' && commit ? commit : null;
}

export const shortCommit = (commit: string) => commit.slice(0, 7);

export async function statusCommand(input: CommandInput): Promise<number> {
  if (input.flags.local) {
    const activity = localActivity(input.env);
    const { enabledHere, needsReview } = folderConnections(input.env);
    const workers = needsReview.filter(agent => enabledHere.includes(agent));
    const changed = needsReview.filter(agent => !enabledHere.includes(agent));
    const scope = 'Enabled here · ' + (enabledHere.join(', ') || 'none');
    const review = (changed.length ? '\n  Review again · ' + changed.join(', ') : '')
      + (workers.length ? '\n  Review worker routing · ' + workers.join(', ') + ' · phantom connect --project' : '');
    const p = paint(input.env, colorOn(input.env, input.io.stdoutIsTTY));
    out({ ...activity, enabled_here: enabledHere, needs_review_here: needsReview, worker_review_here: workers }, input.table,
      () => activityText(activity, p) + '\n  ' + scope + review, input.io.stdout);
    return 0;
  }
  const service = await checkService(input.baseUrl, STATUS_TIMEOUT_MS);
  const line = service.up ? `PHANTOM is up${service.commit ? ` (commit ${shortCommit(service.commit)})` : ''}` : service.reason;
  out(service, input.table, () => line, input.io.stdout);
  return service.up ? 0 : 1;
}
