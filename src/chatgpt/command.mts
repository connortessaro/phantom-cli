import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { die } from '../core/errors.mts';
import { openUrl, out, type CommandInput } from '../core/helpers.mts';
import { OPENAI, PLAN_SCOPE, checkIdToken, hostId, readSaved, saveCredentials, signOut, tokenFields, type Credentials, type TokenAnswer } from './session.mts';

const APP_NAME = 'PHANTOM CLI';
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
/** The port OpenAI's guide uses for the first sign-in. Another free port works when it is taken: only the port may change. */
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = '/auth/callback';
const WAIT = 5 * 60_000;

const random = () => randomBytes(32).toString('base64url');

async function listenForCallback(signal?: AbortSignal): Promise<{ redirectUri: string; answer: Promise<URLSearchParams>; close(): void }> {
  let arrived!: (q: URLSearchParams) => void;
  let cancel!: (err: Error) => void;
  const answer = new Promise<URLSearchParams>((resolve, reject) => {
    arrived = resolve;
    cancel = reject;
    const timeout = setTimeout(() => reject(new Error('No answer from the browser within 5 minutes. Run phantom settings chatgpt login again.')), WAIT);
    timeout.unref();
    if (signal) {
      const onAbort = () => {
        clearTimeout(timeout);
        reject(new Error('Sign-in cancelled.'));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  void cancel;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('PHANTOM CLI got the answer from ChatGPT. You can close this tab and go back to the terminal.\n');
    arrived(url.searchParams);
  });
  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
  await listen(CALLBACK_PORT).catch(() => listen(0));
  const { port } = server.address() as AddressInfo;
  return { redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, answer, close: () => void server.close() };
}

async function login(input: CommandInput): Promise<number> {
  const { env, io, flags, table } = input;
  const host = hostId(env);
  const before = readSaved(env);
  const state = random();
  const nonce = random();
  const verifier = random();
  const callback = await listenForCallback(io.signal);
  const link = `${OPENAI.authorize}?${new URLSearchParams({
    client_id: before?.client_id ?? 'dynamic_agent_client',
    ...(before ? { login_hint: before.email } : { agent_name_hint: APP_NAME }),
    ext_agent_host_id: host,
    response_type: 'code',
    redirect_uri: callback.redirectUri,
    scope: SCOPES,
    resource: OPENAI.resource,
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })}`;
  io.stderr(`Continue with ChatGPT in your browser. If it doesn't open, visit:\n  ${link}\n`);
  if (!flags['no-browser']) openUrl(link);
  let back: URLSearchParams;
  try {
    back = await callback.answer;
  } finally {
    callback.close();
  }

  const stop = (why: string): never => die(`${why} Nothing was saved. Run phantom settings chatgpt login to try again.`, 'chatgpt_sign_in');
  if (back.get('state') !== state) stop("The browser's answer was not for this sign-in.");
  const error = back.get('error');
  if (error === 'access_denied') stop('You declined in the browser.');
  if (error) stop(`OpenAI stopped the sign-in (${error}).`);
  const returned = back.get('client_id');
  if (before && returned && returned !== before.client_id) stop('OpenAI answered for a different app registration than the one saved here.');
  const clientId = before?.client_id ?? returned;
  if (!clientId || clientId === 'dynamic_agent_client') stop('OpenAI did not finish registering PHANTOM CLI.');
  const code = back.get('code') ?? stop('The browser came back without a sign-in code.');

  const exchange = await fetch(OPENAI.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId!, code, code_verifier: verifier, redirect_uri: callback.redirectUri, resource: OPENAI.resource }),
    signal: io.signal ? AbortSignal.any([AbortSignal.timeout(30_000), io.signal]) : AbortSignal.timeout(30_000),
  });
  const tokens = (await exchange.json().catch(() => ({}))) as Partial<TokenAnswer> & { error?: string };
  if (!exchange.ok || !tokens.access_token || !tokens.refresh_token || !tokens.id_token) {
    stop(`OpenAI did not take the sign-in code (HTTP ${exchange.status}${tokens.error ? `, ${tokens.error}` : ''}).`);
  }
  const who = await checkIdToken(tokens.id_token!, { clientId: clientId!, nonce });
  if (before && before.subject !== who.sub) stop('That is a different ChatGPT account than the one this computer signed in with before.');

  const account: Credentials = { email: who.email, issuer: OPENAI.issuer, subject: who.sub, client_id: clientId!, ext_agent_host_id: host, id_token: tokens.id_token!, ...tokenFields(tokens as TokenAnswer) };
  saveCredentials(env, account);
  const planUsage = account.scopes.includes(PLAN_SCOPE);
  const sentence = planUsage
    ? `You're using your ChatGPT plan (${who.email}). A tier on the ChatGPT plan runs on it now, and phantom codex sends openai/ models to it. Manage usage: ${OPENAI.usage}`
    : `Signed in as ${who.email}, but ChatGPT plan use was not allowed, so nothing runs on the plan. Run phantom settings chatgpt login again and allow it.`;
  out({ signed_in: true, email: who.email, plan_usage: planUsage }, table, () => sentence, io.stdout);
  return 0;
}

async function logout(input: CommandInput): Promise<number> {
  const { revoked, wasSignedIn } = await signOut(input.env);
  if (!revoked) input.io.stderr('OpenAI did not confirm it ended the sign-in. The tokens are gone from this computer; to be sure, disconnect PHANTOM CLI in ChatGPT under Settings (https://chatgpt.com/settings).\n');
  const sentence = wasSignedIn ? 'Signed out of ChatGPT. Sign in again before using a tier on the ChatGPT plan.' : 'This computer was not signed in to ChatGPT, so there was nothing to sign out of.';
  out({ signed_in: false, revoked }, input.table, () => sentence, input.io.stdout);
  return 0;
}

export async function chatgptCommand(input: CommandInput): Promise<number> {
  const action = input.argv[2];
  if (action === 'login') return login(input);
  if (action === 'logout') return logout(input);
  return die('phantom settings chatgpt takes login or logout. phantom settings show says who is signed in.', 'config_usage');
}
