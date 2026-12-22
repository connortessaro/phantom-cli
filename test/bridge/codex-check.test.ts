import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkCodex } from '../../src/bridge/codex-check.mts';
import { cleanDirs, tenv, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

describe('Codex compatibility', () => {
  it('probes new versions with an isolated home and a one-run token, caching only verified replies', async () => {
    const bin = tmp();
    const env = tenv({ PATH: bin + ':' + path.dirname(process.execPath), SECRET: 'private' });
    const notices: string[] = [];
    const check = () => checkCodex(env, (message) => notices.push(message));
    const fixture = (version: string, token = 'process.env.PHANTOM_AGENT_TOKEN') => {
      writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
if (process.env.SECRET || process.env.HOME === ${JSON.stringify(env.HOME)}) process.exit(1);
if (process.argv.includes('--version')) {
  console.log('codex-cli ${version}');
  process.exit(0);
}
async function reply() {
  const answer = await fetch(process.env.OPENAI_BASE_URL + '/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + ${token} },
    body: JSON.stringify({ model: 'phantom', stream: true, tools: [{ type: 'function', name: 'fixture' }] }),
  });
  if (!answer.ok) process.exit(2);
  const event = (await answer.text()).split('\\n').find(line => line.startsWith('data: ') && line.includes('response.output_text.delta'));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.parse(event.slice(6)).delta } }));
}
reply();
`, { mode: 0o700 });
    };
    fixture('0.179.0');
    expect(await check()).toBe('0.179.0');
    expect(await check()).toBe('0.179.0');
    expect(notices).toHaveLength(1);
    fixture('0.180.0', '"wrong-token"');
    await expect(check()).rejects.toMatchObject({ code: 'codex_incompatible' });
    expect(readFileSync(path.join(env.PHANTOM_STATE_DIR!, 'codex-check'), 'utf8')).toContain('0.179.0');
    fixture('0.180.0');
    expect(await check()).toBe('0.180.0');
    expect(notices).toHaveLength(3);
    fixture('unexpected');
    await expect(check()).rejects.toMatchObject({ code: 'codex_incompatible' });
  });
});
