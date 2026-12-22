import { expect, it } from 'vitest';
import { agentVersion, conditions, learningConditions, ProviderReader, coverage, profile, type Settings } from '../../src/local/provider-evidence.mts';

const endpoint = 'https://api.openai.com/v1/chat/completions';
const model = 'gpt-5.4-mini-2026-03-17';
const config: Settings = { agent: 'opencode', agentVersion:'2.5.1', model, provider: 'openai', endpoint, body: { reasoning_effort: 'none', tools: [] } };
const usage = { prompt_tokens: 1100, completion_tokens: 17, prompt_tokens_details: { cached_tokens: 1024 }, completion_tokens_details: { reasoning_tokens: 0 } };
const row = (fields: object) => 'data: ' + JSON.stringify({model,...fields}) + '\r\n\r\n';
const text = (content: string) => row({choices:[{delta:{content}}]});
const first = row({choices:[{delta:{role:'assistant',content:'',reasoning:'private-thought'}}]});
const last = row({usage, service_tier:'default', choices:[]}) + 'data: [DONE]\r\n\r\n';

it('does not pool parent, worker, auxiliary or older unscoped feedback under identical settings', () => {
  const actor = (role: Settings['role']) => learningConditions({ ...config, role });
  const keys = [learningConditions(config),actor('main'),actor('worker'),actor('title'),actor('side'),actor('compaction')];
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys.every(key=>key?.length===64)).toBe(true);
  expect(actor('worker')).toBe(actor('worker'));
});

it('retains counts and times through arbitrary SSE splits without recording content or confusing headers with output', () => {
  for (const size of [1,3,9,64,1024]) {
    let now = 1;
    const reader = new ProviderReader(true, () => now);
    reader.feed(first);
    now = 24;
    const tool = row({ choices:[{ delta:{ tool_calls:[{index:0,function:{name:'edit',arguments:'secret-file'}}] } }] });
    for(let i=0; i<tool.length; i+=size) reader.feed(tool.slice(i,i+size));
    now = 66;
    reader.feed(text('private-output') + last);
    reader.done();
    const result = profile(config,reader,'ok',83);
    expect(result).toMatchObject({via:'openai',upstream:'openai',visibility:'full',modelEvidence:'matched',
      cachedInputTokens:1024,reasoningTokens:0,firstOutput:'tool',firstOutputMs:24,lastOutputMs:66,effort:'none'});
    expect(JSON.stringify(result)).not.toMatch(/private|secret|api.openai|edit/);
  }
});

it('separates inference route, model, effort, tools, agent and version without exposing identifiers or message contents',()=>{
  const base=conditions(config);
  for(const change of [{agent:'codex' as const},{agentVersion:'2.1.0'},{model:'other'}, {provider:'gateway'},
    {endpoint:'https://other.example.com/chat'},{body:{reasoning_effort:'high'}},
    {body:{reasoning_effort:'minimal'}},{body:{tools:[{type:'function',function:{name:'private-tool'}}],reasoning_effort:'none'}}]) {
    expect(conditions({...config,...change})).not.toBe(base);
  }
  expect(conditions({...config,body:{...config.body,messages:['secret']}})).toBe(base);
  expect(conditions({...config,body:{reasoning_effort:'private'}})).toBeNull();
  const tools = ['read','edit'].map(name=>({type:'function',function:{name}}));
  expect(conditions({...config,body:{tools}})).toBe(conditions({...config,body:{tools:tools.toReversed()}}));
  expect(conditions({...config,body:{tools}})).not.toBe(conditions({...config,body:{tools:tools.map(t=>({
    ...t,function:{...t.function,parameters:{type:'object',required:['file']}},
  }))}}));
  expect(conditions({...config,body:{tools:[{}]}})).toBeNull();
  expect(conditions({...config,body:{reasoning:{effort:'low'}}})).toBe(conditions({...config,body:{reasoning_effort:'low'}}));
  expect(conditions({...config,body:{reasoning_effort:'low',reasoning:{effort:'high'}}})).toBeNull();
  expect(learningConditions(config)).toBe(base);
  expect(learningConditions({...config,agentVersion:undefined})).toBeNull();
  expect(learningConditions({...config,provider:'openrouter',endpoint:'https://openrouter.ai/api/v1/chat/completions'})).toBeNull();
  expect(agentVersion('opencode','opencode/2.5.1 private')).toBe('2.5.1');
  expect(agentVersion('opencode','opencode/latest/2.5.1')).toBe('2.5.1');
  expect(agentVersion('opencode','opencode/latest/2.5.1/cli')).toBe('2.5.1');
  expect(agentVersion('opencode','opencode/latest/2.5.1/private')).toBeUndefined();
  expect(agentVersion('claude','claude-cli/2.5.1/cli')).toBeUndefined();
  for (const header of ['opencode/private/2.5.1','opencode/latest/2.5.1secret','opencode/latest/2.5.1.2','opencode/latest/2.5.111111']) {
    expect(agentVersion('opencode',header)).toBeUndefined();
  }
  expect(agentVersion('codex','opencode/2.5.1')).toBeUndefined();
  expect(agentVersion('codex','codex_exec/0.179.0 (private platform)')).toBe('0.179.0');
  expect(agentVersion('codex','codex-tui/0.179.0 (private platform)')).toBe('0.179.0');
  expect(agentVersion('codex','codex-tui/0.179.0-extra')).toBeUndefined();
  expect(agentVersion('codex','codex-tui/0.179.0','0.180.0')).toBe('0.180.0');
  expect(agentVersion('codex','codex_exec/0.179.0-extra')).toBeUndefined();
  expect(agentVersion('codex','codex_exec/0.179.0','0.180.0')).toBe('0.180.0');
  expect(agentVersion('codex','codex_cli_rs/0.179.0')).toBe('0.179.0');
  expect(agentVersion('codex',null,'0.184.1')).toBe('0.184.1');
  expect(agentVersion('pi','pi/private')).toBeUndefined();
});

it('preserves missing details as unknown, keeps a reported zero and requires an intact stream for attribution',()=>{
  const reader=new ProviderReader(true,()=>25);
  reader.feed(text('answer')+row({usage:{...usage,prompt_tokens_details:undefined}}));
  reader.done();
  expect(profile(config,reader,'ok',26)).toMatchObject({visibility:'insufficient',completion:'incomplete',cachedInputTokens:null});
  const whole=new ProviderReader(false,()=>26);
  whole.feed(JSON.stringify({model,usage:{...usage,prompt_tokens_details:undefined},choices:[{message:{content:'answer'}}]}));
  whole.done();
  const observed=profile(config,whole,'ok',26);
  expect(observed).toMatchObject({visibility:'partial',cachedInputTokens:null,reasoningTokens:0,firstOutputMs:null,firstOutput:null});
  expect(coverage([{execution:observed},{},{}],4)).toMatchObject({attempts:4,observed:1,matched:1,cached:0,reasoning:1,streamed:0,firstOutput:0});
});

it('requires a known harness version and service class for full visibility',()=>{
  const r=new ProviderReader(false,()=>0);
  r.observe({model,usage});
  expect(profile(config,r,'ok',10).visibility).toBe('partial');
  r.observe({service_tier:'default'});
  expect(profile({...config,agentVersion:undefined},r,'ok',10).visibility).toBe('partial');
  expect(profile(config,r,'ok',10).visibility).toBe('full');
});

it('a conflict stays conflicting after another matching frame and cannot earn cost or learning credit',()=>{
  for (const extra of [{model:'different-private-model'},{provider:'Azure'},{provider:'private-other'},{usage:{...usage,completion_tokens:21}},
    {usage:{...usage,prompt_tokens_details:{cached_tokens:2000}}},{usage:{...usage,completion_tokens_details:{reasoning_tokens:1}}}]) {
    const reader=new ProviderReader(true,()=>4);
    reader.feed(row({usage})+row(extra)+last);
    reader.done();
    const obs=profile(config,reader,'ok',10);
    expect(obs.visibility).toBe('insufficient');
    expect(obs.completion).toBe('conflicting');
    expect(obs.cachedInputTokens).toBeNull();
    expect(JSON.stringify(obs)).not.toContain('different-private-model');
  }
});

it('distinguishes reported gateway identity from a direct endpoint and never trusts arbitrary provider strings',()=>{
  const gateway={...config,provider:'openrouter',endpoint:'https://openrouter.ai/api/v1/chat/completions'};
  for(const [provider,expected] of [['OpenAI','openai'],[undefined,null],['private-provider-key',null]]) {
    const r=new ProviderReader(true,()=>10);
    r.feed(row({provider})+text('hi')+last);
    r.done();
    const result=profile(gateway,r,'ok',50);
    expect(result).toMatchObject({via:'openrouter',upstream:expected,visibility:expected?'full':'partial'});
    expect(JSON.stringify(result)).not.toContain('private');
    expect(profile({...config,endpoint:'https://api.openai.com.other.invalid'},r,'ok',50).upstream).toBeNull();
  }
});
