import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { taskCommand } from '../../src/agents/task.mts';
import { cleanDirs, cli, tenv, tmp } from '../helpers/env.ts';
import { requestRecord } from '../helpers/request-record.ts';

afterEach(() => {
  vi.restoreAllMocks();
  cleanDirs();
});

const question = 'Should an expedited delivery cost the same on weekends?';

function fixture(initial = '1') {
  const root = tmp();
  const file = join(root, 'private-contract.json');
  const result = join(root, 'private-result');
  const verifier = join(root, 'private-verifier.cjs');
  const attempts = join(root, 'attempts');
  const env = tenv({ PATH: process.env.PATH, PRIVATE_TOKEN: 'private-token' });
  writeFileSync(result, initial);
  writeFileSync(verifier, `
    const fs = require('node:fs');
    if(process.env.PRIVATE_TOKEN) process.exit(98);
    console.log('private-check-output');
    const [result, counter] = process.argv.slice(2);
    const value = fs.readFileSync(result, 'utf8');
    fs.appendFileSync(counter, 'x');
    if(value === 'flaky') process.exit(fs.readFileSync(counter, 'utf8').length === 1 ? 1 : 0);
    if(value === 'edit') fs.appendFileSync(result, 'x');
    if(value === 'slow') setTimeout(() => process.exit(0), 5000);
    else process.exit(value === 'edit' ? 0 : Number(value));
  `);
  const check = { id:'rates', criterion:'private-criterion', command:[process.execPath, verifier, result, attempts] };
  const save = (extra = {}) => writeFileSync(file, JSON.stringify({
    version:1, goal:'private goal', files:[result], protect:[verifier], checks:[{...check, ...extra}],
  }));
  save();
  const args = (...flags: string[]) => ['task', '--contract', file, ...flags];
  const execute = async (flags: string[], after?: string) => {
    let output = '';
    const started = vi.fn();
    const launch = vi.fn(async (input: Parameters<typeof taskCommand>[0]) => {
      expect(started).toHaveBeenCalledOnce();
      expect(input.argv.at(-1)).not.toContain(question);
      const session = input.task!;
      session.record(session.admit()!, requestRecord(), 'standard', 'Main', 'primary', 'zai', 0);
      if (after !== undefined) writeFileSync(result, after);
      if (session.recovery) {
        session.recovery.observe('ses_0123456789abcdef');
        const resume = await session.recovery.next(0, async () => {});
        expect(resume).toBeNull();
      }
      return 0;
    });
    const code = await taskCommand({ argv: args(...flags), env, flags:{}, table:false, baseUrl:undefined, subcommand:undefined,
      io:{ stdout: line => { output += line; }, stderr: () => {}, onTaskStart: started } }, launch);
    expect(output).not.toContain(root);
    expect(output).not.toContain('private');
    return { code, started, launch, output, report: flags.includes('--json') ? JSON.parse(output) : undefined };
  };
  return { save, env, args, execute, attempts, result, check };
}

it('checks current files without an agent, network, credentials or model credit and skips work already passing', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('Unexpected network use'));
  const f = fixture('0');
  for (const flag of ['--check-only', '--check-first']) {
    const r = await cli(f.args(flag, '--json', '--max-usd', '0.01'), f.env);
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ version:4, agent:null, agentExit:null, routed:false, verdict:'passed',
      dispatches:0, steps:[], listPriceMicroUsd:0, budget:{accountedMicroUsd:0,remainingMicroUsd:10000},
      checks:[{id:'rates',grade:'pass'}], grade:'pass', resultRevision:expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(r.out).not.toMatch(/private|verified/);
    const second = await f.execute([flag]);
    expect(second.started).not.toHaveBeenCalled();
    expect(second.launch).not.toHaveBeenCalled();
    expect(second.output).toContain('0 model calls');
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('launches only after a known failure and preserves evidence for both revisions', async () => {
  const f = fixture();
  const refused = await f.execute(['--check-only', '--json']);
  expect(refused.code).toBe(1);
  expect(refused.report).toMatchObject({grade:'fail',verdict:'failed',agent:null});
  const fixed = await f.execute(['--check-first', '--json'], '0');
  expect(fixed.code).toBe(0);
  expect(fixed.launch).toHaveBeenCalledOnce();
  expect(fixed.report).toMatchObject({version:4,verdict:'verified',routed:true,dispatches:1,
    initialCheck:{grade:'fail',resultRevision:refused.report.resultRevision}, checks:[{id:'rates',grade:'pass'}]});
  expect(fixed.report.resultRevision).not.toBe(fixed.report.initialCheck.resultRevision);
  expect(readFileSync(f.attempts,'utf8')).toBe('xxx');
  const second = await f.execute(['--check-first','--json']);
  expect(second.report.dispatches).toBe(0);
});

it('withholds credit and retries when the same files produce contradictory grades', async () => {
  const f = fixture('flaky');
  const r = await f.execute(['--check-first','--retry-on-failure','--json']);
  expect(r.report.recovery).toMatchObject({status:'skipped',reason:'unverified'});
  expect(r.code).toBe(2);
  expect(r.report).toMatchObject({ grade:'unknown', verdict:'unknown', issue:'inconsistent-check',
    initialCheck:{grade:'fail'}, checks:[{id:'rates',grade:'unknown'}] });
});

it('stops before dispatch on an unavailable check, edited result or exhausted deadline', async () => {
  for (const state of ['missing','edit','slow']) {
    const f = fixture(state);
    if (state === 'missing') f.save({ command:['no-such-phantom-tool'] });
    const r = await f.execute(['--check-first','--json','--timeout-seconds','1']);
    expect(r.launch).not.toHaveBeenCalled();
    expect(r.code).toBe(2);
    expect(r.report).toMatchObject({ grade:'unknown', verdict:'unknown', dispatches:0 });
    if (state === 'slow') expect(r.report.limit).toBe('time');
    if (state === 'edit') expect(r.report.issue).toBe('result-files-changed-or-missing');
    if (state === 'missing') expect(r.report.checks[0].blocker).toBe('unavailable');
  }
});

it('asks a declared question locally and never puts it in model input, raw check output or JSON', async () => {
  const f = fixture('2');
  f.save({ blockers:{2:{ question }} });
  const before = await f.execute(['--check-first','--json','--retry-on-failure=frontier']);
  expect(before.code).toBe(2);
  expect(before.launch).not.toHaveBeenCalled();
  expect(before.report.checks[0]).toMatchObject({grade:'unknown',exit:2,blocker:'decision'});
  expect(before.output).not.toContain(question);
  expect((await f.execute(['--check-first'])).output).toContain(question);
  const after = await f.execute(['--json']);
  expect(after.code).toBe(2);
  expect(after.launch).toHaveBeenCalledOnce();
  expect(after.report.checks[0].blocker).toBe('decision');
  expect(after.output).not.toContain(question);
});

it('requires an unambiguous safe mapping for blockers and check flags', async () => {
  const f = fixture('2');
  for (const blockers of [null,{},[],{1:'dependency'},{0:'permission'},{2:'invented'},{'02':'flaky'},
    {2:{question:'bad\nline?'}},{2:{question:'unspecified'}},{2:{question,more:true}},{256:'permission'}]) {
    f.save({blockers});
    expect((await cli(f.args('--check-only'),f.env)).error().code).toBe('task_contract');
  }
  f.save();
  for (const args of [f.args('--check-first','--check-only'), f.args('--check-only=1'), f.args('--check-first','--check-first'),
    f.args('--check-only','--retry-on-failure'), ['task','something','--check-only']]) {
    expect((await cli(args,f.env)).error().code).toBe('task_usage');
  }
  expect(existsSync(f.attempts)).toBe(false);
});

it('never sends a verifier blocker to a costlier continuation', async () => {
  for (const kind of ['dependency','permission','flaky','output-limit','unavailable']) {
    const f = fixture();
    f.save({ blockers:{2:kind} });
    const after = await f.execute(['--check-first','--retry-on-failure=frontier','--json'], '2');
    expect(after.code).toBe(2);
    expect(after.report).toMatchObject({ dispatches:1, grade:'unknown', verdict:'unknown',
      initialCheck:{grade:'fail'}, checks:[{blocker:kind, exit:2}], recovery:{status:'skipped',reason:'unverified'} });
    const before = await f.execute(['--check-first','--json']);
    expect(before.launch).not.toHaveBeenCalled();
    expect(before.report.checks[0].blocker).toBe(kind);
    expect((await f.execute(['--check-only'])).output).toContain('0 model calls');
  }
});

it('a known failure plus an unanswered question cannot trigger work', async () => {
  const f = fixture();
  const contract = JSON.parse(readFileSync(f.args()[2], 'utf8'));
  contract.checks.push({ id:'delivery', criterion:'delivery policy', command:[process.execPath,'-e','process.exit(2)'], blockers:{2:{question}} });
  writeFileSync(f.args()[2], JSON.stringify(contract));
  const stopped = await f.execute(['--check-first','--json']);
  expect(stopped.code).toBe(2);
  expect(stopped.report).toMatchObject({agent:null,dispatches:0,verdict:'unknown',grade:'fail',checks:[
    {grade:'fail'},{grade:'unknown',blocker:'decision'}]});
  expect(stopped.launch).not.toHaveBeenCalled();
  expect(stopped.output).not.toContain(question);
});

it('shows the model which trusted criteria failed before work without sending command text, checker output or future hints', async () => {
  const f = fixture();
  const file = f.args()[2];
  const contract = JSON.parse(readFileSync(file, 'utf8'));
  contract.checks[0].failureHints = { 1:'reserved for recovery' };
  contract.checks.push({ id:'other', criterion:'Preserve other rates.', command:[process.execPath,'-e','process.exit(0)'] });
  writeFileSync(file, JSON.stringify(contract));
  const { launch } = await f.execute(['--json','--check-first'],'0');
  const message = launch.mock.calls[0][0].argv.at(-1)!;
  expect(message).toContain('[failed] private-criterion');
  expect(message).toContain('[passed] Preserve other rates.');
  expect(message).not.toMatch(/private-verifier|private-check-output|reserved for recovery/);
});
