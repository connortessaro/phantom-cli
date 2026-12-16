// docs: The proxy on 127.0.0.1 between an agent started with --server and Phantom's server: it serves only the run's token (core/loopback.mts), takes a body of up to 32 MB, puts the Phantom key on each request, and for `phantom codex` sends openai/ models to the ChatGPT plan first, telling the user at once (`onPlanSkipped`) each time it skips the plan and Phantom credit pays instead
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OVER_BODY_CAP, loopbackRefusal, readCappedBody, type LoopbackRefusal } from '../core/loopback.mts';
import { explainNetworkError } from '../core/request.mts';
import { OPENAI, type Session } from '../chatgpt/session.mts';

export type ProxyAuth = {
  kind: 'key';
  apiKey: string;
};

export type ChatgptPlan = () => Promise<Session>;

export type AgentProxy = {
  url: string;
  rejected: number;
  forwarded: number;
  direct: number;
  close(): Promise<void>;
};

const HOP = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding', 'authorization', 'x-api-key', 'te', 'trailer']);
// x-models-etag names the version of OpenAI's model catalog. Codex fetches its catalog
// again whenever that differs from the one it holds, but here its catalog always comes
// from the proxy's /v1/models, so passing the header on would make Codex fetch it after
// every plan answer.
const HOP_BACK = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length', 'x-models-etag']);

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function refuseOutsider(res: ServerResponse, refusal: LoopbackRefusal): void {
  switch (refusal) {
    case 'not-loopback':
      return sendJson(res, 403, { error: { type: 'forbidden', message: 'phantom\'s proxy serves only requests addressed to 127.0.0.1.' } });
    case 'from-web-page':
      return sendJson(res, 403, { error: { type: 'forbidden', message: 'phantom\'s proxy refuses requests from web pages.' } });
    case 'no-token':
      return sendJson(res, 401, { error: { type: 'authentication_error', message: 'phantom\'s proxy serves only the agent phantom started with it.' } });
    default: {
      const unhandled: never = refusal;
      return unhandled;
    }
  }
}

async function pipeBack(answer: Response, res: ServerResponse, editEvent?: (event: string) => string) {
  const back: Record<string, string> = {};
  answer.headers.forEach((v, k) => {
    if (!HOP_BACK.has(k.toLowerCase())) back[k] = v;
  });
  res.writeHead(answer.status, back);
  if (answer.body) {
    const chunks = answer.body as unknown as AsyncIterable<Uint8Array>;
    if (!editEvent) {
      for await (const chunk of chunks) res.write(chunk);
    } else {
      const decoder = new TextDecoder();
      let pending = '';
      for await (const chunk of chunks) {
        pending += decoder.decode(chunk, { stream: true });
        let end = pending.indexOf('\n\n');
        while (end >= 0) {
          res.write(editEvent(pending.slice(0, end + 2)));
          pending = pending.slice(end + 2);
          end = pending.indexOf('\n\n');
        }
      }
      res.write(pending + decoder.decode());
    }
  }
  res.end();
}

/** Responses fields the ChatGPT plan refuses: https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations */
export const PLAN_REFUSES = ['background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation', 'user', 'previous_response_id'];

/**
 * The ChatGPT plan takes function and custom tools only inside a namespace
 * (same page as {@link PLAN_REFUSES}). Codex sends most of its tools loose, so
 * the proxy moves those into one namespace of its own:
 *
 *   Codex sends  tools: [exec_command, apply_patch, namespace multi_agent_v1 [...], web_search]
 *   plan gets    tools: [namespace codex [exec_command, apply_patch], namespace multi_agent_v1 [...], web_search]
 *
 * The model then calls `exec_command` with `namespace: "codex"`. Codex looks a
 * call up by its namespace and name together, so it would not find that tool.
 * The proxy takes `namespace: "codex"` off those calls on the way back to Codex
 * ({@link withCodexNames}), and puts it on again when Codex sends them back in
 * `input` as history.
 */
const CODEX_NAMESPACE = 'codex';
const CODEX_TOOLS = { name: CODEX_NAMESPACE, description: 'Codex\'s own tools: shell commands, file edits and the rest of its workspace tools.' };

type MovedTools = Set<string>;

type PlanRequest = { request: Record<string, unknown>; moved: MovedTools };

export type Tool = { type?: unknown; name?: unknown };
type InputItem = { type?: unknown; role?: unknown; name?: unknown; namespace?: unknown };

const isLoose = (tool: Tool) => tool?.type === 'function' || tool?.type === 'custom';
const isToolCall = (item: InputItem) => item?.type === 'function_call' || item?.type === 'custom_tool_call';

export function groupLooseTools(tools: Tool[], namespace: { name: string; description: string }): { tools: Tool[]; moved: MovedTools } {
  const loose = tools.filter(isLoose);
  const moved: MovedTools = new Set(loose.map((tool) => String(tool.name)));
  if (!loose.length) return { tools, moved };
  return { tools: [{ type: 'namespace', ...namespace, tools: loose } as Tool, ...tools.filter((tool) => !isLoose(tool))], moved };
}

function forChatgptPlan(body: Buffer): PlanRequest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf-8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const request = { ...(parsed as Record<string, unknown>) };
  if (typeof request.model !== 'string' || !request.model.startsWith('openai/')) return null;
  for (const field of PLAN_REFUSES) delete request[field];

  const grouped = groupLooseTools(Array.isArray(request.tools) ? request.tools : [], CODEX_TOOLS);
  const moved = grouped.moved;
  if (moved.size) request.tools = grouped.tools;

  if (Array.isArray(request.input)) {
    request.input = request.input.map((item: InputItem) => {
      if (item?.role === 'system') return { ...item, role: 'developer' };
      if (isToolCall(item) && item.namespace === undefined && moved.has(String(item.name))) return { ...item, namespace: CODEX_NAMESPACE };
      return item;
    });
  }
  return { request: { ...request, model: request.model.slice('openai/'.length), stream: true, store: false }, moved };
}

function withCodexNames(event: string, moved: MovedTools): string {
  const data = /^data: (.*)$/m.exec(event);
  if (!data) return event;
  let parsed: { item?: InputItem; response?: { output?: unknown } };
  try {
    parsed = JSON.parse(data[1]);
  } catch {
    return event;
  }
  const output = Array.isArray(parsed?.response?.output) ? (parsed.response.output as InputItem[]) : [];
  let changed = false;
  for (const item of [parsed?.item, ...output]) {
    if (item && isToolCall(item) && item.namespace === CODEX_NAMESPACE && moved.has(String(item.name))) {
      delete item.namespace;
      changed = true;
    }
  }
  return changed ? event.replace(data[0], () => `data: ${JSON.stringify(parsed)}`) : event;
}

type CatalogEntry = Record<string, unknown> & { slug: string };

/**
 * The ChatGPT plan's models as Codex catalog entries named `openai/<slug>`, the
 * names this proxy sends to the plan, or null when the plan's list can't be read.
 *
 * GET /v1/models answers a plan token in Codex's own catalog format, with each
 * model's context window, reasoning levels and prompt
 * (https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference),
 * so each entry is kept whole. Four fields change, as Codex changes them itself
 * when it runs OpenAI's models on another provider (`bedrock_model` in openai/codex
 * `codex-rs/model-provider/src/amazon_bedrock/catalog.rs`): Responses Lite and
 * code mode go off, so Codex sends the requests {@link forChatgptPlan} converts,
 * and the upgrade and availability notices go, since they name models without `openai/`.
 */
async function planCatalog(accessToken: string): Promise<CatalogEntry[] | null> {
  try {
    const answer = await fetch(`${OPENAI.resource}/models`, { headers: { authorization: `Bearer ${accessToken}` } });
    const body = answer.ok ? ((await answer.json()) as { models?: unknown }) : null;
    if (!Array.isArray(body?.models)) return null;
    return body.models
      .filter((m): m is CatalogEntry => typeof m?.slug === 'string')
      .map((m) => ({ ...m, slug: `openai/${m.slug}`, use_responses_lite: false, tool_mode: null, upgrade: null, availability_nux: null }));
  } catch {
    return null;
  }
}

/**
 * OpenAI refusals that rest the plan for the rest of the run: the sign-in was
 * not accepted (401), a policy or eligibility block (403), or a usage limit
 * (429). Any other refusal skips the plan for that request only.
 * https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
 */
const RESTS_THE_PLAN = new Set([401, 403, 429]);

async function refusal(answer: Response): Promise<string> {
  const body = (await answer.json().catch(() => ({}))) as { error?: { code?: unknown } };
  const code = typeof body.error?.code === 'string' ? ` ${body.error.code}` : '';
  const id = answer.headers.get('x-request-id');
  return `OpenAI answered ${answer.status}${code}${id ? ` (request ${id})` : ''}${answer.status === 429 ? `; manage usage at ${OPENAI.usage}` : ''}`;
}

export async function startProxy(opts: { upstream: string; auth: ProxyAuth; token: string; chatgpt?: ChatgptPlan; onPlanSkipped?: (why: string) => void }): Promise<AgentProxy> {
  const upstream = opts.upstream.replace(/\/+$/, '');
  const token = Buffer.from(opts.token);
  const state = { forwarded: 0, rejected: 0, direct: 0 };
  const skipped = new Set<string>();
  const planSkipped = (why: string) => {
    if (skipped.has(why)) return;
    skipped.add(why);
    opts.onPlanSkipped?.(why);
  };
  let planRests = false;
  let planModels: Promise<CatalogEntry[] | null> | undefined;
  let port = 0;

  async function withPlanModels(answer: Response): Promise<Response> {
    if (!opts.chatgpt || !answer.ok) return answer;
    const session = await opts.chatgpt();
    if (session.kind !== 'signed-in') return answer;
    planModels ??= planCatalog(session.account.access_token).then((models) => {
      if (!models) planModels = undefined;
      return models;
    });
    const plan = await planModels;
    if (!plan) return answer;
    const text = await answer.text();
    let catalog: { models?: unknown } | null = null;
    try {
      catalog = JSON.parse(text);
    } catch {
    }
    const body = Array.isArray(catalog?.models) ? JSON.stringify({ ...catalog, models: [...catalog.models, ...plan] }) : text;
    return new Response(body, { status: answer.status, headers: answer.headers });
  }

  async function servedByPlan({ request, moved }: PlanRequest, res: ServerResponse, signal: AbortSignal): Promise<boolean> {
    if (!opts.chatgpt || planRests) return false;
    const session = await opts.chatgpt();
    if (session.kind === 'refresh-failed') planSkipped(session.reason);
    if (session.kind !== 'signed-in') return false;
    let answer: Response;
    try {
      answer = await fetch(OPENAI.responses, {
        method: 'POST',
        headers: { authorization: `Bearer ${session.account.access_token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(request),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      planSkipped('could not reach api.openai.com');
      return false;
    }
    if (!answer.ok) {
      planSkipped(await refusal(answer));
      if (RESTS_THE_PLAN.has(answer.status)) planRests = true;
      return false;
    }
    state.direct++;
    await pipeBack(answer, res, moved.size ? (event) => withCodexNames(event, moved) : undefined);
    return true;
  }

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const refusal = loopbackRefusal(req, port, token);
    if (refusal) {
      state.rejected++;
      refuseOutsider(res, refusal);
      return;
    }
    const target = new URL(req.url ?? '/', 'http://127.0.0.1');
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP.has(k.toLowerCase())) continue;
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    if (/\/v1\/messages(\/|$)/.test(target.pathname)) headers['x-api-key'] = opts.auth.apiKey;
    else headers.authorization = `Bearer ${opts.auth.apiKey}`;
    const aborter = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) aborter.abort();
    });
    try {
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readCappedBody(req);
      if (body === OVER_BODY_CAP) {
        sendJson(res, 413, { error: { type: 'request_too_large', message: 'phantom\'s proxy takes a request body of up to 32 MB.' } });
        return;
      }
      const planRequest = opts.chatgpt && body && method === 'POST' && /\/v1\/responses$/.test(target.pathname) ? forChatgptPlan(body) : null;
      if (planRequest && (await servedByPlan(planRequest, res, aborter.signal))) return;
      state.forwarded++;
      const answer = await fetch(`${upstream}${target.pathname}${target.search}`, {
        method,
        headers,
        ...(body && body.length ? { body: new Uint8Array(body) } : {}),
        signal: aborter.signal,
      });
      await pipeBack(method === 'GET' && /\/v1\/models$/.test(target.pathname) ? await withPlanModels(answer) : answer, res);
    } catch (err) {
      if (aborter.signal.aborted) return;
      const offline = explainNetworkError(err, new URL(upstream).host);
      const message = offline ?? `phantom could not get this from Phantom AI: ${err instanceof Error ? err.message : String(err)}`;
      if (!res.headersSent) sendJson(res, 502, { error: { type: 'proxy_error', message } });
      else res.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    get rejected() {
      return state.rejected;
    },
    get forwarded() {
      return state.forwarded;
    },
    get direct() {
      return state.direct;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
