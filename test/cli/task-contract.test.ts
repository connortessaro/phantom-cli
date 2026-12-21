import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { taskCommand, type TaskSession } from '../../src/agents/task.mts';
import { requestRecord } from '../helpers/request-record.ts';
import { cleanDirs, cli, tenv, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

it('rejects hints for undeclared failures, blank values or invalid keys before launch',async()=>{
  for (const failureHints of [null,[],{}, {2:'Undeclared.'},{'01':'Invalid.'},{1:''},{1:true},{constructor:'Invalid.'}]) {
    const {file,contract} = fixture();
    Object.assign(contract.checks[0],{failureHints});
    writeFileSync(file,JSON.stringify(contract));
    expect((await cli(['task','--contract',file],tenv())).error().code).toBe('task_contract');
  }
});

function fixture() {
  const root = tmp();
  const file = join(root, 'contract.json');
  const script = join(root, 'private-script.cjs');
  const subject = join(root, 'private-subject.ts');
  const marker = join(root, 'ran');
  const goal = 'private objective';
  const criterion = 'private acceptance criterion';
  writeFileSync(script, 'require("fs").writeFileSync(process.argv[2], "1"); process.exit(0)');
  writeFileSync(subject, 'before');
  const contract = {
    version: 1, goal, files: [subject], protect: [script],
    checks: [
      { id: 'types', criterion, command: [process.execPath, script, marker] },
      { id: 'behavior', criterion: 'Other prices stay the same.', command: [process.execPath, '-e', 'process.exit(0)'] },
    ],
  };
  const save = () => writeFileSync(file, JSON.stringify(contract));
  save();
  async function execute(edit?: (task: TaskSession) => void, flags = ['--json']) {
    let out = '';
    let started = false;
    const code = await taskCommand({
      env: tenv({ PATH: process.env.PATH }), argv: ['task','--contract',file,...flags],
      flags: {}, subcommand: undefined, table: false, baseUrl: undefined,
      io: { stdout: line => { out += line; }, stderr: () => {}, onTaskStart: async () => { started = true; } },
    }, async input => {
      expect(started).toBe(true);
      expect(input.argv.at(-1)).toContain(goal);
      expect(input.argv.at(-1)).toContain(criterion);
      expect(input.argv.at(-1)).not.toContain(script);
      const session = input.task!;
      session.record(session.admit()!, requestRecord(), 'standard', 'Main', 'primary', 'zai', 0);
      edit?.(session);
      return 0;
    });
    expect(out).not.toContain(goal);
    expect(out).not.toContain(criterion);
    expect(out).not.toContain(root);
    return { code, out, receipt: flags.includes('--json') ? JSON.parse(out) : undefined };
  }
  return { file, contract, execute, save, script, subject, marker };
}

it('sends acceptance criteria, grades the final revision and exposes only safe receipt fields', async () => {
  const f = fixture();
  const { receipt, code } = await f.execute(() => writeFileSync(f.subject, 'after'));
  expect(code).toBe(0);
  expect(receipt).toMatchObject({ version: 3, verdict: 'verified', grade: 'pass', unresolved: [],
    checks: [{id:'types', grade:'pass'}, {id:'behavior', grade:'pass'}],
    protectedCheck: { files: 2, status: 'unchanged' }, resultRevision: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const again = await f.execute();
  expect(again.receipt.resultRevision).toBe(receipt.resultRevision);
  expect(again.receipt.protectedCheck.revision).toBe(receipt.protectedCheck.revision);
  expect((await f.execute(undefined, [])).out).toContain('behavior');
});

it('runs all checks, distinguishes missing programs and rejects a partial fix', async () => {
  const f = fixture();
  f.contract.checks[0].command = [process.execPath, '-e', 'process.exit(1)'];
  f.contract.checks[1].command = ['missing-phantom-check-program'];
  f.save();
  const result = await f.execute();
  expect(result.code).toBe(1);
  expect(result.receipt).toMatchObject({ verdict:'failed', checks:[{grade:'fail',exit:1},{grade:'unknown',exit:null}], unresolved:['types','behavior'] });
  f.contract.checks[0].command = [process.execPath, '-e', 'process.exit(127)'];
  f.save();
  expect((await f.execute()).code).toBe(2);
});

it('invalidates the whole grade when the contract, a verifier or its inputs change', async () => {
  for (const what of ['script','file','subject'] as const) {
    const f = fixture();
    if (what === 'subject') writeFileSync(f.script, 'require("fs").writeFileSync(' + JSON.stringify(f.subject) + ', "changed")');
    const { code, receipt } = await f.execute(() => {
      if (what !== 'subject') writeFileSync(f[what], 'changed');
    });
    expect(code).toBe(2);
    expect(receipt).toMatchObject({grade:'unknown',verdict:'unknown',resultRevision:null,
      checks:[{grade:'unknown'},{grade:'unknown'}],unresolved:['types','behavior']});
    expect(existsSync(f.marker)).toBe(false);
  }
});

it('rejects unsafe or ambiguous contracts and does not launch with missing evidence', async () => {
  const f = fixture();
  const item = f.contract.checks[0];
  for (const patch of [{version:2},{goal:'--flag'},{files:[]},{protect:[]},{checks:[]},{ignored:true},
    {files:[f.script]}, {checks:[item,item]}, {checks:[{...item,command:'npm test'}]},
    {checks:[{...item,id:'private label'}]}, {checks:[{...item,criterion:''}]},
    {checks:[{...item,extra:true}]}]) {
    writeFileSync(f.file, JSON.stringify({...f.contract,...patch}));
    await expect(f.execute()).rejects.toMatchObject({code:'task_contract'});
  }
  writeFileSync(f.file, '{');
  expect((await cli(['task','--contract', f.file, '--json'],tenv())).error().code).toBe('task_contract');
  f.save();
  for (const flags of [['--','other'], ['--protect-check', f.file], ['--contract', f.file]]) {
    await expect(f.execute(undefined, flags)).rejects.toMatchObject({code:'task_usage'});
  }
  f.contract.protect = [join(tmp(),'missing')];
  f.save();
  await expect(f.execute()).rejects.toMatchObject({code:'task_check_unavailable'});
});

it('does not verify missing output or run a checker past a shared task limit', async () => {
  const f = fixture();
  f.contract.files = [join(tmp(), 'missing.ts')];
  f.save();
  expect((await f.execute()).receipt).toMatchObject({
    issue:'result-files-changed-or-missing', verdict:'unknown', unresolved:['types','behavior'],
  });
  expect(existsSync(f.marker)).toBe(false);
  const other = fixture();
  const limited = await other.execute(session => expect(session.admit()).toBeNull(), ['--max-requests=1', '--json']);
  expect(limited.receipt).toMatchObject({limit:'request',grade:'unknown',issue:'stopped'});
  expect(existsSync(other.marker)).toBe(false);
});

it('keeps verifier exit conventions explicit and reports unresolved checks in the terminal', async () => {
  const f = fixture();
  writeFileSync(f.script, 'process.exit(2)');
  expect((await f.execute()).code).toBe(2);
  Object.assign(f.contract.checks[0], {failExitCodes:[1,2]});
  f.save();
  const result = await f.execute(undefined, []);
  expect(result.code).toBe(1);
  expect(result.out).toContain('Unresolved  types');
  expect(result.out).toContain('exit 2');
});
