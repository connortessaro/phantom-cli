import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { die } from '../core/errors.mts';
import { openUrl, out, pickIo, type CommandInput } from '../core/helpers.mts';
import { confirm, type PickIo } from '../core/pick.mts';
import type { Env } from '../core/state.mts';
import { colorOn, paint, type Paint } from '../core/style.mts';
import { localConfigPath } from '../local/config.mts';
import { wordWrap } from '../core/wrap.mts';
import { doNotTrack, improveAiModelAsk } from '../local/improve-ai-model.mts';
import { tracesFolder } from '../local/traces.mts';
import { configFromFlags } from '../local/tiers.mts';
import { answerError, apiBase, fetchAnswer, request } from '../core/request.mts';
import { forgetManagementSession, managementSessionPath, readManagementSession, saveManagementSession } from './management-session.mts';
import { forgetPhantomSignIn, keyPath, PHANTOM_KEY_PREFIX, phantomProviderCredential, savePhantomSignIn } from './phantom-key.mts';

const MIN_WAIT_SECONDS = 1;
const SLOW_DOWN_SECONDS = 5;

type Started = {
  device_code: string;
  user_code: string;
  verification_uri_complete: string;
  interval: number;
  expires_in: number;
};

function wait(seconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Sign-in cancelled.'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, seconds * 1000);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Sign-in cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function siteOrigin(baseUrl: string | undefined): string {
  return new URL(apiBase(baseUrl)).origin;
}

async function post(path: string, body: unknown, baseUrl: string | undefined, signal?: AbortSignal) {
  return fetchAnswer(
    `${apiBase(baseUrl)}${path}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...(signal && { signal }) },
    `POST ${path}`,
  );
}

async function startLogin(baseUrl: string | undefined): Promise<Started> {
  const { res, answer } = await post('/auth/device', { client_name: `phantom on ${hostname()}` }, baseUrl);
  if (!res.ok) throw answerError(res.status, answer);
  const started = answer.json as Partial<Started>;
  if (typeof started.device_code !== 'string' || typeof started.user_code !== 'string' || typeof started.verification_uri_complete !== 'string') {
    die('Phantom AI answered the sign-in request without a code. Try again in a minute.', 'login_bad_answer');
  }
  let link: URL;
  try {
    link = new URL(started.verification_uri_complete);
  } catch {
    return die('The approval link is not a web address, so phantom did not open it.', 'device_origin');
  }
  if (link.origin !== siteOrigin(baseUrl)) die('The approval link belongs to another site, so phantom did not open it.', 'device_origin');
  return {
    device_code: started.device_code,
    user_code: started.user_code,
    verification_uri_complete: link.href,
    interval: typeof started.interval === 'number' ? started.interval : MIN_WAIT_SECONDS,
    expires_in: typeof started.expires_in === 'number' ? started.expires_in : 600,
  };
}

type ApprovedLogin = {
  key: string;
  workspaceId: string;
  managementToken: string;
};

async function waitForApproval(started: Started, baseUrl: string | undefined, signal?: AbortSignal): Promise<ApprovedLogin> {
  let interval = Math.max(MIN_WAIT_SECONDS, started.interval);
  for (let waited = 0; waited <= started.expires_in; waited += interval) {
    await wait(interval, signal);
    const { res, answer } = await post('/auth/device/token', { device_code: started.device_code }, baseUrl, signal);
    if (res.ok) {
      const approved = answer.json as { api_key?: unknown; workspace_id?: unknown; management_token?: unknown };
      if (typeof approved.api_key !== 'string' || !approved.api_key.startsWith(PHANTOM_KEY_PREFIX)) die('Phantom AI answered without a usable key. Nothing was saved.', 'login_bad_answer');
      if (typeof approved.workspace_id !== 'string' || typeof approved.management_token !== 'string') die('Phantom AI answered without a workspace sign-in. Nothing was saved.', 'login_bad_answer');
      return { key: approved.api_key, workspaceId: approved.workspace_id, managementToken: approved.management_token };
    }
    const error = (answer.json as { error?: unknown }).error;
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down') {
      interval += SLOW_DOWN_SECONDS;
      continue;
    }
    if (error === 'access_denied') die('You declined in the browser. Nothing was saved.', 'login_denied');
    if (error === 'expired_token') break;
    throw answerError(res.status, answer);
  }
  return die('The code expired before it was approved. Run phantom login to try again. Nothing was saved.', 'login_expired');
}

const CODE_BOX_WIDTH = 20;

function codeBox(p: Paint, code: string): string[] {
  const left = Math.floor((CODE_BOX_WIDTH - code.length) / 2);
  const middle = `${' '.repeat(left)}${p.bold(p.lime(code))}${' '.repeat(Math.max(0, CODE_BOX_WIDTH - left - code.length))}`;
  const side = p.lime('│');
  const blank = `  ${side}${' '.repeat(CODE_BOX_WIDTH)}${side}`;
  return [`  ${p.lime(`╭${'─'.repeat(CODE_BOX_WIDTH)}╮`)}`, blank, `  ${side}${middle}${side}`, blank, `  ${p.lime(`╰${'─'.repeat(CODE_BOX_WIDTH)}╯`)}`];
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function waitingLine(p: Paint, write: (s: string) => void, animate: boolean): () => void {
  const words = `Waiting for you to approve…   ${p.bold(p.white('ctrl+c'))} ${p.muted('cancel')}`;
  if (!animate) {
    write(`  ${words}\n`);
    return () => {};
  }
  let frame = 0;
  const draw = () => write(`\r\x1b[2K  ${p.lime(SPINNER[frame++ % SPINNER.length])} ${words}`);
  draw();
  const timer = setInterval(draw, 80);
  return () => {
    clearInterval(timer);
    write('\r\x1b[2K');
  };
}

const FREE_MODEL = 'phantom:phantom:free';

export async function loginCommand(input: CommandInput): Promise<number> {
  const { env, io, flags, table, baseUrl } = input;
  if (phantomProviderCredential(env, baseUrl)) {
    const managesWorkspace = existsSync(managementSessionPath(env));
    out(
      { signed_in: true, already: true, management_session: managesWorkspace },
      table,
      () => (managesWorkspace ? 'Already signed in on this computer. phantom logout signs out.' : 'Already signed in, but this sign-in cannot manage your workspace with phantom mcp. Run phantom logout, then phantom login.'),
      io.stdout,
    );
    return 0;
  }
  if (existsSync(keyPath(env))) die('Run phantom logout to clear the saved key, then sign in again.', 'login_saved_key_unavailable');
  const started = await startLogin(baseUrl);
  if (io.signal?.aborted) return 1;
  const p = paint(env, colorOn(env, io.isTTY));
  const browser = !flags['no-browser'];
  const link = started.verification_uri_complete;
  io.stderr(
    [
      '',
      `  ${p.bold('Sign in or create a Phantom AI account.')}`,
      '',
      ...codeBox(p, started.user_code),
      ...(browser ? ['  Check that the browser page shows this code.', `  ${p.muted('No browser? Visit')} ${link}`] : [`  Visit ${link} and check that the page shows this code.`]),
      '',
      '',
    ].join('\n'),
  );
  if (browser) openUrl(link);
  const stopWaiting = waitingLine(p, io.stderr, Boolean(io.isTTY && !io.fromMenu));
  let approved: ApprovedLogin;
  try {
    approved = await waitForApproval(started, baseUrl, io.signal);
  } finally {
    stopWaiting();
  }
  const { key } = approved;
  savePhantomSignIn(env, key, baseUrl);
  saveManagementSession(env, baseUrl, { workspaceId: approved.workspaceId, managementToken: approved.managementToken });

  const balance = await request<{ credit_balance_usd: number; billing_active?: boolean }>('GET', '/key/balance', key, undefined, baseUrl).catch(() => null);
  const credit = balance ? balance.credit_balance_usd : null;
  const billingActive = balance ? balance.billing_active === true : null;
  const pick = input.argv[0] === 'login' && !io.fromMenu && table && !existsSync(localConfigPath(env)) ? pickIo(input) : null;
  const tp = paint(env, colorOn(env, io.stdoutIsTTY));
  out({ signed_in: true, credit_usd: credit, billing_active: billingActive }, table, () => signedInText(tp, credit, billingActive, siteOrigin(baseUrl), pick !== null), io.stdout);
  if (!pick) return 0;
  const useFreeModels = await confirm(pick, 'Use free models now?', 'yes', 'later');
  const shareTraces = !doNotTrack(env) && (await askToImproveAiModel(pick, env));
  if (!useFreeModels && !shareTraces) return 0;
  return configFromFlags({
    ...input,
    flags: { ...(useFreeModels && { standard: FREE_MODEL, frontier: FREE_MODEL }), ...(shareTraces && { 'improve-ai-model': 'on' }) },
  });
}

async function askToImproveAiModel(pick: PickIo, env: Env): Promise<boolean> {
  const width = Math.min(pick.columns ?? 80, 80) - 4;
  const paragraphs = improveAiModelAsk(tracesFolder(env)).flatMap((paragraph) => [...wordWrap(paragraph, width).map((line) => `  ${line}`), '']);
  pick.write(['', ...paragraphs].join('\n') + '\n');
  return confirm(pick, 'Turn on Improve AI model?', 'turn on', 'not now');
}

function signedInText(p: Paint, credit: number | null, billingActive: boolean | null, site: string, offering: boolean): string {
  const billing =
    credit === null ? [] : billingActive ? ['Billing is set up, so paid models work too.'] : credit > 0 ? [`Credit left: $${credit.toFixed(2)}.`] : [`Paid models need billing: add a card once at ${site}/checkout, and Stripe bills what your keys spend, monthly.`];
  const choose = offering ? [] : ['Choose Phantom AI in phantom settings to use them.'];
  return [`  ${p.green('✓')} ${p.bold('Signed in.')} Free models are ready.`, ...[...billing, ...choose].map((line) => `  ${p.muted(line)}`)].join('\n');
}

export async function logoutCommand(input: CommandInput): Promise<number> {
  const { env, io, table, baseUrl } = input;
  try {
    const session = readManagementSession(env, baseUrl);
    await request('POST', `/workspaces/${encodeURIComponent(session.workspaceId)}/logout`, session.managementToken, undefined, baseUrl, {}, 3_000).catch(() => {});
  } catch {
  }
  const removed = forgetPhantomSignIn(env);
  forgetManagementSession(env);
  out(
    { signed_in: false, removed },
    table,
    () => (removed ? `Signed out. The key is gone from this computer. It still works until you revoke it at ${siteOrigin(baseUrl)}/keys.` : 'No saved key on this computer.'),
    io.stdout,
  );
  return 0;
}
