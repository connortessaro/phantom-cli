import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { taskCommand, type TaskSession } from '../../src/agents/task.mts';
import { checkpointChild } from '../../src/agents/task-checkpoint.mts';
import { cli, cleanDirs, tenv, tmp } from '../helpers/env.ts';
import { pricedRequest } from '../helpers/priced-request.ts';

afterEach(() => {
  vi.restoreAllMocks();
  cleanDirs();
});

const model = 'gpt-5.4-mini-2026-03-17';
function reserve(task: TaskSession) {
  const quote = task.quote!('openai',model,'https://api.openai.com/v1/chat/completions',
    { messages: [{ role:'user', content:'private goal' }] });
  return task.admit(quote);
}

function finish(task: TaskSession, sequence: number) {
  task.record(sequence,pricedRequest(model,1,2),'standard','Main','primary','openai',0,model);
}

function fixture() {
  const root=realpathSync(tmp());
  const env=tenv({PATH:process.env.PATH});
  const contract=join(root,'private-task.json');
  const check=join(root,'private-check.cjs');
  const edits=join(root,'private-result');
  const marker=join(root,'marker');
  writeFileSync(edits,'pending');
  writeFileSync(check,"const fs = require('node:fs'); fs.appendFileSync(process.argv[2], 'x'); process.exitCode=Number(fs.readFileSync(process.argv[3],'utf8')!=='pass')");
  writeFileSync(contract,JSON.stringify({version:1,goal:'private goal',files:[edits],protect:[check],
    checks:[{id:'works',criterion:'private criterion',command:[process.execPath,check,marker,edits]}]}));
  let id='';
  const file=()=>join(env.PHANTOM_STATE_DIR!,'checkpoints',id+'.json');
  const action=(verb:string,...args:string[])=>cli(['task','--'+verb,id,...args],env);
  const inspect=()=>action('status','--json');
  const recover=()=>action('recover','--contract',contract,'--json');
  async function run(launch:(task:TaskSession)=>Promise<number>|number,extra:string[]=[]) {
    let out='',err='';
    const code=await taskCommand({env,argv:['task','--contract',contract,'--checkpoint','--max-usd','2','--json',...extra],
      flags:{},table:false,subcommand:undefined,baseUrl:undefined,
      io:{stdout:s=>{out+=s;},stderr:s=>{err+=s;},onTaskStart:async taskId=>{
        id=taskId;
        expect(err).toContain(id);
        expect(existsSync(file())).toBe(true);
      }}},async ({task})=>launch(task!));
    const receipt=JSON.parse(out);
    id=receipt.taskId;
    return {code,out,err,receipt};
  }
  return {root,env,contract,check,edits,marker,file,action,inspect,recover,run};
}

it('records a hold before dispatch and keeps it after a crash and a passing recheck without repeating calls',async()=>{
  const f=fixture();
  await expect(f.run(async task=>{
    finish(task,reserve(task)!);
    expect(reserve(task)).toBe(2);
    const saved=(await f.inspect()).json();
    expect(saved).toMatchObject({state:'incomplete',dispatches:2,recorded:1,priced:1,knownMicroUsd:10,
      budget:{accountedMicroUsd:10,reservedMicroUsd:876000,remainingMicroUsd:1123990}});
    expect((await f.action('abandon')).error().code).toBe('checkpoint_unavailable');
    expect((await f.recover()).error().code).toBe('checkpoint_unavailable');
    expect(existsSync(f.marker)).toBe(false);
    writeFileSync(f.edits,'pass');
    throw Error('interrupted');
  })).rejects.toThrow('interrupted');
  const saved=readFileSync(f.file(),'utf8');
  expect(saved).not.toContain(f.root);
  expect(saved).not.toMatch(/private|gpt|openai|criterion|messages/);
  expect(statSync(f.file()).mode&0o777).toBe(0o600);
  const recovered=await f.recover();
  expect(recovered.code).toBe(0);
  expect(recovered.json()).toMatchObject({state:'rechecked',gradeAtRun:'unknown',recheckGrade:'pass',
    dispatches:2,recorded:1,knownMicroUsd:10,budget:{reservedMicroUsd:876000}});
  expect(recovered.out).not.toMatch(/private|verified/);
  expect((await f.recover()).out).toBe(recovered.out);
  expect(readFileSync(f.marker,'utf8')).toBe('x');
  expect(readFileSync(f.edits,'utf8')).toBe('pass');
  writeFileSync(f.edits,'changed after');
  expect((await f.recover()).error().code).toBe('checkpoint_stale');
  expect(readFileSync(f.marker,'utf8')).toBe('x');
});

it('can abandon an interrupted task twice without losing outstanding charges or touching edits',async()=>{
  const f=fixture();
  await expect(f.run(task=>{reserve(task);throw Error('interrupted');})).rejects.toThrow('interrupted');
  const result=await f.action('abandon','--json');
  expect(result.json()).toMatchObject({state:'abandoned',gradeAtRun:'unknown',budget:{reservedMicroUsd:876000}});
  expect((await f.action('abandon','--json')).out).toBe(result.out);
  expect((await f.recover()).error().code).toBe('checkpoint_closed');
  expect(existsSync(f.marker)).toBe(false);
  expect(readFileSync(f.edits,'utf8')).toBe('pending');
});

it('preserves an unresolved reservation across a hard process exit before a provider report',async()=>{
  const f=fixture();
  const script=[
    "import { taskCommand } from './src/agents/task.mts';",
    "const env=process.env; const model='gpt-5.4-mini-2026-03-17';",
    "await taskCommand({env,argv:['task','--contract',process.argv[1],'--checkpoint','--max-usd','1'],",
    "io:{stdout:()=>{},stderr:()=>{},onTaskStart:async id=>process.stdout.write(id)}},async({task})=>{",
    "const quote=task.quote('openai',model,'https://api.openai.com/v1/chat/completions',{messages:[{role:'user',content:'synthetic'}]});",
    "if(task.admit(quote)!==1)throw Error('No reservation');",
    "process.kill(process.pid,'SIGKILL');return 1;});",
  ].join('\n');
  const child=spawnSync(process.execPath,['--input-type=module','-e',script,f.contract],{env:f.env,encoding:'utf8',timeout:10000});
  expect(child.signal,child.stderr).toBe('SIGKILL');
  const id=child.stdout.trim();
  const act=(...args:string[])=>cli(['task','--recover',id,'--contract',f.contract,...args],f.env);
  const result=await act('--json');
  expect(result.code).toBe(1);
  expect(result.json()).toMatchObject({state:'rechecked',gradeAtRun:'unknown',recheckGrade:'fail',dispatches:1,recorded:0,
    budget:{reservedMicroUsd:876000,accountedMicroUsd:0,remainingMicroUsd:124000}});
  expect((await act('--json')).out).toBe(result.out);
  expect(readFileSync(f.marker,'utf8')).toBe('x');
});

it('refuses a changed verifier, a different project or a record with invalid costs',async()=>{
  const f=fixture();
  await expect(f.run(task=>{reserve(task);throw Error('stop');})).rejects.toThrow('stop');
  writeFileSync(f.check,'process.exit(0)');
  expect((await f.recover()).error().code).toBe('checkpoint_stale');
  expect(existsSync(f.marker)).toBe(false);
  vi.spyOn(process,'cwd').mockReturnValue(realpathSync(tmp()));
  expect((await f.inspect()).error().code).toBe('checkpoint_unavailable');
  vi.restoreAllMocks();
  const row=JSON.parse(readFileSync(f.file(),'utf8'));
  for (const invalid of [
    {version:2},{state:'bad'},{verifier:'?'},{dispatches:0},{knownMicroUsd:1},{priced:1},{gradeAtRun:'pass'},{extra:'untrusted'},
    {state:'finished'},{state:'rechecked',recheckGrade:'pass'},
    {budget:{...row.budget,accountedMicroUsd:3}},{budget:{...row.budget,remainingMicroUsd:1}},
    {budget:{...row.budget,extra:'private'}},
  ]) {
    writeFileSync(f.file(),JSON.stringify({...row,...invalid}));
    const bad=await f.inspect();
    expect(bad.error().code).toBe('checkpoint_unavailable');
    expect(bad.err).not.toMatch(/private|untrusted/);
  }
});

it('does not dispatch when the checkpoint is replaced and releases only the unsent hold',async()=>{
  const f=fixture();
  const {receipt,code}=await f.run(task=>{
    finish(task,reserve(task)!);
    renameSync(f.file(),f.file()+'.saved');
    symlinkSync(f.edits,f.file());
    expect(reserve(task)).toBeNull();
    expect(task.mayRoute()).toBe(false);
    return 0;
  });
  expect(code).toBe(2);
  expect(receipt).toMatchObject({checkpoint:'unavailable',limit:'checkpoint',dispatches:1,
    budget:{reservedMicroUsd:0,accountedMicroUsd:10}});
  expect(readFileSync(f.edits,'utf8')).toBe('pending');
  expect(JSON.parse(readFileSync(f.file()+'.saved','utf8')).recorded).toBe(1);
});

it('does not silently re-run finished work or reopen a closed result',async()=>{
  const f=fixture();
  const {receipt}=await f.run(task=>{
    finish(task,reserve(task)!);
    writeFileSync(f.edits,'pass');
    return 0;
  });
  expect(receipt).toMatchObject({checkpoint:'finished',verdict:'verified'});
  const first=await f.inspect();
  expect(first.json()).toMatchObject({state:'finished',gradeAtRun:'pass',budget:{accountedMicroUsd:10,reservedMicroUsd:0}});
  expect((await f.recover()).out).toBe(first.out);
  expect((await f.action('abandon')).error().code).toBe('checkpoint_closed');
  expect((await f.action('status','--table')).out).toContain('Known list price $0.000010');
  expect(readFileSync(f.marker,'utf8')).toBe('x');
});

it('coalesces duplicate reports without charging twice or concealing an unfinished sibling',async()=>{
  const f=fixture();
  await expect(f.run(async task=>{
    const first=reserve(task)!;
    const second=reserve(task)!;
    finish(task,second);
    finish(task,second);
    finish(task,3);
    expect((await f.inspect()).json()).toMatchObject({dispatches:2,recorded:1,priced:1,knownMicroUsd:10,
      budget:{accountedMicroUsd:10,reservedMicroUsd:876000}});
    finish(task,first);
    expect((await f.inspect()).json()).toMatchObject({dispatches:2,recorded:2,priced:2,knownMicroUsd:20,
      budget:{accountedMicroUsd:20,reservedMicroUsd:0}});
    throw Error('stop');
  })).rejects.toThrow('stop');
});

it('saves a zero-call preflight and reuses it only while its files still match',async()=>{
  const f=fixture();
  writeFileSync(f.edits,'pass');
  const {receipt,err}=await f.run(()=>{throw Error('unexpected call');},['--check-first']);
  expect(receipt).toMatchObject({checkpoint:'finished',verdict:'passed',dispatches:0,grade:'pass'});
  expect(err).toContain(receipt.taskId);
  const result=await f.recover();
  expect(result.json()).toMatchObject({dispatches:0,recorded:0,state:'finished',gradeAtRun:'pass'});
  expect(readFileSync(f.marker,'utf8')).toBe('x');
  writeFileSync(f.edits,'no');
  expect((await f.recover()).error().code).toBe('checkpoint_stale');
});

it('retains the full hold on missing usage and lets a timed-out check be tried again',async()=>{
  const f=fixture();
  writeFileSync(f.check,"const fs=require('node:fs'); if(!fs.existsSync(process.argv[2])){fs.writeFileSync(process.argv[2],'x'); setTimeout(()=>{},10000)}");
  await expect(f.run(task=>{
    const first=reserve(task)!;
    task.record(first,{...pricedRequest(model,1,2),tokens:null},'standard','Main','primary','openai',0,model);
    throw Error('stop');
  })).rejects.toThrow('stop');
  expect((await f.action('status')).out).toContain('Cost unknown');
  const result=await f.action('recover','--contract',f.contract,'--timeout-seconds','1','--json');
  expect(result.code).toBe(2);
  expect(result.json()).toMatchObject({state:'incomplete',recorded:1,priced:0,gradeAtRun:'unknown',budget:{reservedMicroUsd:876000}});
  expect((await f.recover()).json()).toMatchObject({state:'rechecked',recheckGrade:'pass',budget:{reservedMicroUsd:876000}});
});

it('stops after a dispatched call if persistence fails and keeps the last durable reservation',async()=>{
  const f=fixture();
  const {receipt,code}=await f.run(task=>{
    const first=reserve(task)!;
    renameSync(f.file(),f.file()+'.before');
    finish(task,first);
    expect(task.mayRoute()).toBe(false);
    expect(reserve(task)).toBeNull();
    return 0;
  });
  expect(code).toBe(2);
  expect(receipt).toMatchObject({checkpoint:'unavailable',limit:'checkpoint',dispatches:1});
  expect(JSON.parse(readFileSync(f.file()+'.before','utf8'))).toMatchObject({recorded:0,budget:{reservedMicroUsd:876000}});
});

it('prevents a second check while a child of the stopped command is still running',async()=>{
  const f=fixture();
  await expect(f.run(()=>{throw Error('stop');})).rejects.toThrow('stop');
  const {taskId}=JSON.parse(readFileSync(f.file(),'utf8'));
  expect(()=>checkpointChild(f.env,taskId,0)).toThrow();
  expect(()=>checkpointChild(f.env,'bad',process.pid)).toThrow();
  const done=checkpointChild(f.env,taskId,process.pid);
  try {
    expect((await f.recover()).error().code).toBe('checkpoint_unavailable');
    expect((await f.action('abandon')).error().code).toBe('checkpoint_unavailable');
    expect((await f.inspect()).json().state).toBe('incomplete');
    expect(existsSync(f.marker)).toBe(false);
  } finally {
    done();
  }
  expect((await f.recover()).json().recheckGrade).toBe('fail');
  expect(readFileSync(f.marker,'utf8')).toBe('x');
});

it('finds only unfinished local tasks when the original terminal and ID were lost',async()=>{
  const f=fixture();
  const all=(...args:string[])=>cli(['task','--status',...args],f.env);
  expect((await all('--json')).json()).toEqual({unfinished:[]});
  await expect(f.run(task=>{reserve(task);throw Error('stop');})).rejects.toThrow('stop');
  const {taskId}=JSON.parse(readFileSync(f.file(),'utf8'));
  const original=await all('--json');
  expect(original.json()).toEqual({unfinished:[{taskId,dispatches:1,priced:0,knownMicroUsd:0,reservedMicroUsd:876000}]});
  expect((await all('--table')).out).toContain('phantom task --status '+taskId);
  expect((await all()).out).toContain('$0.876000');
  expect(original.out).not.toContain(f.root);
  vi.spyOn(process,'cwd').mockReturnValue(realpathSync(tmp()));
  expect((await all('--json')).json()).toEqual({unfinished:[]});
  vi.restoreAllMocks();
  const finished=await f.run(task=>{finish(task,reserve(task)!);return 0;});
  expect(finished.receipt.checkpoint).toBe('finished');
  expect((await all('--json')).out).toBe(original.out);
  await cli(['task','--abandon',taskId],f.env);
  expect((await all('--json')).json()).toEqual({unfinished:[]});
  expect((await cli(['task','--status'],{...f.env,PHANTOM_AGENT_TOKEN:'test'})).error().code).toBe('checkpoint_agent');
});

it('refuses invalid combinations without starting an agent or running a check',async()=>{
  const f=fixture();
  const id='49a1cfda-09cf-4916-b11e-253bebb903ab';
  for(const args of [
    ['fix','--checkpoint'],['--contract',f.contract,'--checkpoint','--check-only'],['--status','../bad'],
    ['--status',id,'--json','--table'],['--status','--json','--table'],['--abandon',id,'unexpected'],['--recover',id],
    ['--recover',id,'--contract',f.contract,'--retry-on-failure'],['--recover','bad','--contract',f.contract],
    ['--recover',id,'--contract',f.contract,'--','echo','private'],
  ]) expect((await cli(['task',...args],f.env)).error().code).toBe('task_usage');
  expect((await cli(['task','--status',id],{...f.env,PHANTOM_AGENT_TOKEN:'test'})).error().code).toBe('checkpoint_agent');
  expect((await cli(['task','--contract',f.contract,'--checkpoint','--check-first'],{...f.env,PHANTOM_AGENT_TOKEN:'test'})).error().code).toBe('checkpoint_agent');
  expect(existsSync(f.marker)).toBe(false);
});
