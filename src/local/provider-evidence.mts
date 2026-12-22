import { createHash } from 'node:crypto';
import type { Agent } from '../agents/command.mts';
import { CHATGPT_PLAN, GATEWAY_HOST } from './accounts.mts';
import { isObject, type Json } from './chat-answer.mts';
import type { Outcome } from './request-log.mts';
import type { RequestOrigin } from './agent-headers.mts';

export type Settings = { agent?: Agent; agentVersion?: string; role?: RequestOrigin['role']; provider: string; model: string; endpoint: string; body: Json };
type Upstream = 'openai' | 'anthropic' | 'google' | 'azure' | 'deepseek' | 'zai' | 'mistral' | 'groq';
type Route = { via: Upstream | 'openrouter' | 'vercel' | 'chatgpt' | 'local' | 'other'; upstream: Upstream | null };

function route({ provider, endpoint }: Settings): Route {
  const origin = URL.parse(endpoint)?.origin;
  if (provider === 'openai' && origin === 'https://api.openai.com') return { via: 'openai', upstream: 'openai' };
  if (provider === 'openrouter' && origin === 'https://openrouter.ai') return { via: 'openrouter', upstream: null };
  if (provider === 'vercel' && origin === GATEWAY_HOST) return { via: 'vercel', upstream: null };
  if (provider === CHATGPT_PLAN.provider && endpoint === CHATGPT_PLAN.responsesUrl) return { via: 'chatgpt', upstream: 'openai' };
  if ((provider === 'zai' || provider === 'zai-coding-plan') && origin === 'https://api.z.ai') return { via: 'zai', upstream: 'zai' };
  if (provider === 'deepseek' && origin === 'https://api.deepseek.com') return { via: 'deepseek', upstream: 'deepseek' };
  if (provider === 'groq' && origin === 'https://api.groq.com') return { via: 'groq', upstream: 'groq' };
  if (provider === 'mistral' && origin === 'https://api.mistral.ai') return { via: 'mistral', upstream: 'mistral' };
  if (provider === 'google' && origin === 'https://generativelanguage.googleapis.com') return { via: 'google', upstream: 'google' };
  if (origin && /^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:\d+)?$/.test(origin)) return { via: 'local', upstream: null };
  return { via: 'other', upstream: null };
}

export function learningConditions(settings: Settings) {
  if (!settings.agentVersion) return null;
  const { via, upstream } = route(settings);
  return upstream || via === 'local' ? conditions(settings) : null;
}

export function agentVersion(agent: Agent | undefined, value: string | null, verifiedCodex?: string): string | undefined {
  if (agent === 'codex' && verifiedCodex && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(verifiedCodex)) return verifiedCodex;
  if (!value || !agent) return;
  const pattern = { opencode: 'opencode(?:/latest)?', claude: 'claude-cli', codex: 'codex(?:_cli_rs|_exec|-tui)', pi: 'pi' }[agent];
  const suffix = agent === 'opencode' ? '(?:/cli)?' : '';
  return new RegExp('^' + pattern + '/(\\d{1,5}\\.\\d{1,5}\\.\\d{1,5})' + suffix + '(?:\\s|$)', 'i').exec(value)?.[1];
}

function upstream(value: unknown): Upstream | null {
  switch (typeof value === 'string' ? value.trim().toLowerCase() : '') {
    case 'openai': return 'openai';
    case 'anthropic': return 'anthropic';
    case 'google': case 'google ai studio': case 'google vertex': return 'google';
    case 'azure': case 'azure openai': return 'azure';
    case 'deepseek': return 'deepseek';
    case 'z.ai': return 'zai';
    case 'mistral': return 'mistral';
    case 'groq': return 'groq';
    default: return null;
  }
}

function requestedEffort(body: Json) {
  const nested = isObject(body.reasoning) ? body.reasoning.effort : undefined;
  if (body.reasoning !== undefined && (nested === undefined || body.reasoning_effort !== undefined)) return 'unknown';
  const value = nested ?? body.reasoning_effort;
  switch (value) {
    case undefined: return 'default';
    case 'none': case 'minimal': case 'low': case 'medium': case 'high': case 'xhigh': return value;
    default: return 'unknown';
  }
}

export function conditions({ agent, agentVersion, role, provider, endpoint, model, body }: Settings): string | null {
  const effort = requestedEffort(body);
  if (effort === 'unknown' || !agent) return null;
  const tools: string[] = [];
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return null;
    for (const tool of body.tools) {
      if (!isObject(tool) || tool.type !== 'function' || !isObject(tool.function) || typeof tool.function.name !== 'string') return null;
      try {
        tools.push(JSON.stringify([tool.function.name, tool.function.parameters, tool.function.strict]));
      } catch { return null; }
    }
  }
  const settings = [body.service_tier, body.max_completion_tokens, body.max_tokens, body.temperature, body.top_p];
  if (settings.some(value => value != null && typeof value !== 'string' && typeof value !== 'number')) return null;
  return createHash('sha256').update(JSON.stringify([agent, agentVersion, role, provider, endpoint, model, effort,
    body.service_tier, body.max_completion_tokens ?? body.max_tokens, body.temperature, body.top_p, tools.sort()])).digest('hex');
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const text = (v: unknown) => typeof v === 'string' && v.length > 0;

export class ProviderReader {
  private pending = '';
  private whole: string[] = [];
  private size = 0;
  private readonly elapsed: () => number;
  readonly stream: boolean;
  usage: { in: number; out: number } | null = null;
  observedModel?: string | null;
  reportedUpstream?: Upstream | null;
  cached: number | null = null;
  reasoning: number | null = null;
  firstOutput: 'text' | 'tool' | null = null;
  firstOutputMs: number | null = null;
  lastOutputMs: number | null = null;
  sawDone = false;
  inconsistent = false;
  incomplete = false;
  unpricedService = false;
  service: 'default' | 'other' | null = null;

  constructor(stream: boolean, elapsed: () => number) {
    this.stream = stream;
    this.elapsed = elapsed;
  }

  feed(text: string): void {
    if (!this.stream) {
      this.size += text.length;
      if (this.size <= 4_000_000) this.whole.push(text);
      else this.incomplete = true;
      return;
    }
    const lines = (this.pending + text).split('\n');
    this.pending = lines.pop() ?? '';
    if (this.pending.length > 4_000_000) {
      this.incomplete = true;
      this.pending = '';
    }
    for (const line of lines) this.read(line);
  }

  done(): void {
    if (this.stream) this.read(this.pending);
    else if (!this.incomplete) this.read(this.whole.join(''));
    this.pending = '';
    this.whole = [];
  }

  private read(line: string): void {
    if (this.stream && !line.startsWith('data:')) return;
    const data = (this.stream ? line.slice(5) : line).trim();
    if (data === '[DONE]') { this.sawDone = true; return; }
    if (!data) return;
    if (this.sawDone) this.inconsistent = true;
    try { this.observe(JSON.parse(data)); } catch { this.incomplete = true; }
  }

  identify(model: unknown): void {
    if (model == null) return;
    if (typeof model !== 'string' || !model || model.length > 256) {
      this.incomplete = true;
      return;
    }
    if (this.observedModel !== undefined && this.observedModel !== model) {
      this.inconsistent = true;
      this.observedModel = null;
    } else this.observedModel = model;
  }

  observe(raw: unknown, translatedPlan = false): void {
    if (!isObject(raw)) { this.incomplete = true; return; }
    if (!translatedPlan) this.identify(raw.model);
    if (raw.error) this.incomplete = true;
    if (raw.service_tier != null) {
      const service = raw.service_tier === 'default' ? 'default' : 'other';
      if (this.service && service !== this.service) this.inconsistent = true;
      this.service = service;
      if (service === 'other') this.unpricedService = true;
    }
    if (raw.provider != null) {
      const current = upstream(raw.provider);
      if (this.reportedUpstream !== undefined && this.reportedUpstream !== current) {
        this.inconsistent = true;
        this.reportedUpstream = null;
      } else this.reportedUpstream = current;
    }
    if (raw.usage != null) this.readUsage(raw.usage);
    if (!this.stream || !Array.isArray(raw.choices)) return;
    for (const choice of raw.choices) {
      if (!isObject(choice) || !isObject(choice.delta)) continue;
      const { content, tool_calls: calls } = choice.delta;
      const tool = Array.isArray(calls) && calls.some(c => isObject(c) && isObject(c.function)
        && (text(c.function.name) || text(c.function.arguments)));
      if (!text(content) && !tool) continue;
      this.firstOutput ??= text(content) ? 'text' : 'tool';
      this.lastOutputMs = this.elapsed();
      this.firstOutputMs ??= this.lastOutputMs;
    }
  }

  private readUsage(value: unknown): void {
    if (!isObject(value) || !count(value.prompt_tokens) || !count(value.completion_tokens)) {
      this.incomplete = true;
      return;
    }
    const { prompt_tokens: input, completion_tokens: output, prompt_tokens_details: prompt, completion_tokens_details: generated } = value;
    if (this.usage && (this.usage.in !== input || this.usage.out !== output)) this.inconsistent = true;
    this.usage = { in: input, out: output };
    const detail = (prior: number | null, observed: unknown, bound: number) => {
      if (observed == null) return prior;
      if (!count(observed) || observed > bound || (prior !== null && prior !== observed)) {
        this.inconsistent = true;
        return null;
      }
      return observed;
    };
    this.cached = detail(this.cached, isObject(prompt) ? prompt.cached_tokens : null, input);
    this.reasoning = detail(this.reasoning, isObject(generated) ? generated.reasoning_tokens : null, output);
  }
}

export type ModelEvidence = 'matched' | 'unknown' | 'different' | 'conflicting';

export function identifyModel(model: string, observed?: string | null): ModelEvidence {
  return observed === null ? 'conflicting' : observed === undefined ? 'unknown' : observed === model ? 'matched' : 'different';
}

export type Execution = {
  version: 1;
  agent: Agent | null;
  agentVersion: string | null;
  service: ProviderReader['service'];
  via: Route['via'];
  upstream: Upstream | null;
  effort: ReturnType<typeof requestedEffort>;
  modelEvidence: ModelEvidence;
  completion: 'complete' | 'incomplete' | 'conflicting' | 'error';
  visibility: 'full' | 'partial' | 'insufficient';
  stream: boolean | null;
  durationMs: number;
  firstOutput: ProviderReader['firstOutput'];
  firstOutputMs: number | null;
  lastOutputMs: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  generationTokensPerSecond: number | null;
  usageReported: boolean;
  conditions: string | null;
};

const knownProviders: readonly string[] = ['openai', 'anthropic', 'google', 'azure', 'deepseek', 'zai', 'mistral', 'groq'];
const routes = [...knownProviders, 'openrouter', 'vercel', 'chatgpt', 'local', 'other'];

function visibility(e: Omit<Execution, 'visibility'>): Execution['visibility'] {
  if (e.completion !== 'complete' || e.modelEvidence !== 'matched' || !e.conditions || e.service === 'other') return 'insufficient';
  return e.agentVersion && e.upstream && e.service === 'default' && e.cachedInputTokens !== null && e.reasoningTokens !== null && (!e.stream || e.firstOutput !== null)
    ? 'full' : 'partial';
}

export function validExecution(e: Execution | undefined, tokens: { in: number; out: number } | null): e is Execution {
  if (!e || e.version !== 1 || !routes.includes(e.via) || (e.upstream !== null && !knownProviders.includes(e.upstream))) return false;
  if (e.agent !== null && !['claude','codex','opencode','pi'].includes(e.agent)) return false;
  if (e.agentVersion !== null && (typeof e.agentVersion !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(e.agentVersion))) return false;
  if (e.conditions !== null && (typeof e.conditions !== 'string' || !/^[a-f0-9]{64}$/.test(e.conditions))) return false;
  if (e.service !== null && e.service !== 'default' && e.service !== 'other') return false;
  if (!['default','unknown','none','minimal','low','medium','high','xhigh'].includes(e.effort) ||
      !['matched','unknown','different','conflicting'].includes(e.modelEvidence) ||
      !['complete','incomplete','conflicting','error'].includes(e.completion) ||
      !['full','partial','insufficient'].includes(e.visibility)) return false;
  if (!count(e.durationMs) || (e.stream !== null && typeof e.stream !== 'boolean') || typeof e.usageReported !== 'boolean') return false;
  if (e.firstOutput === null) {
    if (e.firstOutputMs !== null || e.lastOutputMs !== null) return false;
  } else if (!e.stream || !['text','tool'].includes(e.firstOutput) || !count(e.firstOutputMs) || !count(e.lastOutputMs) ||
      e.firstOutputMs > e.lastOutputMs || e.lastOutputMs > e.durationMs) return false;
  if (e.usageReported && (!tokens || !count(tokens.in) || !count(tokens.out) || e.completion !== 'complete')) return false;
  if (e.cachedInputTokens !== null && (!tokens || !e.usageReported || !count(e.cachedInputTokens) || e.cachedInputTokens > tokens.in)) return false;
  if (e.reasoningTokens !== null && (!tokens || !e.usageReported || !count(e.reasoningTokens) || e.reasoningTokens > tokens.out)) return false;
  if (e.generationTokensPerSecond !== null && (!count(e.generationTokensPerSecond) || e.firstOutputMs === null ||
      e.lastOutputMs === null || e.lastOutputMs <= e.firstOutputMs || e.reasoningTokens === null)) return false;
  return e.visibility === visibility(e);
}

export function profile(settings: Settings, evidence: ProviderReader | undefined, outcome: Outcome, durationMs: number): Execution {
  const { via, upstream: direct } = route(settings);
  const reported = evidence?.reportedUpstream;
  const upstream = direct ?? (via === 'openrouter' ? reported ?? null : null);
  const modelEvidence = identifyModel(settings.model, evidence?.observedModel);
  const conflict = evidence?.inconsistent || (direct && reported !== undefined && direct !== reported);
  const completion = conflict ? 'conflicting' : outcome !== 'ok' ? 'error' :
    !evidence || evidence.incomplete || (evidence.stream && !evidence.sawDone) ? 'incomplete' : 'complete';
  const usage = completion === 'complete' ? evidence?.usage : null;
  const cached = usage ? evidence?.cached ?? null : null;
  const reasoning = usage ? evidence?.reasoning ?? null : null;
  const first = evidence?.firstOutputMs ?? null;
  const last = evidence?.lastOutputMs ?? null;
  const generation = usage && reasoning !== null && first !== null && last !== null && last > first
    ? Math.round((usage.out - reasoning) * 1000 / (last - first)) : null;
  const key = conditions(settings);
  const result: Omit<Execution, 'visibility'> = {
    version: 1, agent: settings.agent ?? null, agentVersion: settings.agentVersion ?? null,
    service: evidence?.service ?? null, via, upstream: conflict ? null : upstream, modelEvidence,
    effort: requestedEffort(settings.body), completion,
    stream: evidence?.stream ?? null, durationMs, firstOutput: evidence?.firstOutput ?? null, firstOutputMs: first, lastOutputMs: last,
    cachedInputTokens: cached, reasoningTokens: reasoning, generationTokensPerSecond: generation, usageReported: Boolean(usage),
    conditions: key,
  };
  return { ...result, visibility: visibility(result) };
}

export function coverage(steps: readonly { execution?: Execution }[], attempts: number) {
  const reports = steps.flatMap(step => step.execution ?? []);
  const count = (include: (e: Execution) => boolean) => reports.filter(include).length;
  return {
    attempts, observed: reports.length, full: count(e => e.visibility === 'full'), partial: count(e => e.visibility === 'partial'),
    insufficient: count(e => e.visibility === 'insufficient'), missing: attempts - reports.length,
    conflicting: count(e => e.completion === 'conflicting'), incomplete: count(e => e.completion === 'incomplete'),
    failed: count(e => e.completion === 'error'), matched: count(e => e.modelEvidence === 'matched'),
    different: count(e => e.modelEvidence === 'different'), service: count(e => e.service !== null),
    agentVersion: count(e => e.agentVersion !== null),
    upstream: count(e => e.upstream !== null), tokens: count(e => e.usageReported), cached: count(e => e.cachedInputTokens !== null),
    reasoning: count(e => e.reasoningTokens !== null), streamed: count(e => e.stream === true),
    firstOutput: count(e => e.firstOutputMs !== null), generation: count(e => e.generationTokensPerSecond !== null),
  };
}
