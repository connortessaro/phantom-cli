import { afterEach, expect, it } from 'vitest';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cleanDirs, cli, tenv, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

it.each(['zsh', 'bash'])('adds and removes the %s helper twice, preserving the profile', async (shell) => {
  const env = tenv({ SHELL: '/bin/' + shell, ZDOTDIR: tmp() });
  const file = shell === 'zsh' ? path.join(env.ZDOTDIR!, '.zshrc') : path.join(env.HOME!, '.bashrc');
  const original = 'export EDITOR=vim';
  writeFileSync(file, original);
  const installs = [await cli(['shell', '--install'], env), await cli(['shell', '--install'], env)];
  expect(installs.map((run) => run.code)).toEqual([0, 0]);
  expect(installs[0].out).toContain('Enabled the PHANTOM helper');
  expect(installs[1].out).toContain('already in');
  expect(readFileSync(file, 'utf8').split('$(phantom shell)')).toHaveLength(2);
  const removals = [await cli(['shell', '--remove'], env), await cli(['shell', '--remove'], env)];
  expect(removals.map((run) => run.code)).toEqual([0, 0]);
  expect(removals[0].out).toContain('Removed the PHANTOM helper');
  expect(removals[1].out).toContain('Nothing to remove');
  expect(readFileSync(file, 'utf8')).toBe(original);
});

it('refuses to report a manual phantom shell line as removed', async () => {
  const env = tenv({ SHELL: 'zsh' });
  const manual = path.join(env.HOME!, '.zshrc');
  writeFileSync(manual, 'eval "$(phantom shell)"\n');
  const removal = await cli(['shell', '--remove'], env);
  expect(removal.error().code).toBe('shell_profile');
  expect(removal.out).not.toContain('Removed');
  expect(readFileSync(manual, 'utf8')).toBe('eval "$(phantom shell)"\n');
});

it('reports nothing to remove when the profile does not exist', async () => {
  const env = tenv({ SHELL: 'bash' });
  const removal = await cli(['shell', '--remove'], env);
  expect(removal.code).toBe(0);
  expect(removal.out).toContain('Nothing to remove');
  expect(existsSync(path.join(env.HOME!, '.bashrc'))).toBe(false);
});

it('creates a missing profile and leaves symlinks and manual setups alone', async () => {
  const env = tenv({ SHELL: 'zsh' });
  const args = ['shell', '--install'];
  expect((await cli(args, env)).code).toBe(0);
  const manual = path.join(env.HOME!, '.zshrc');
  writeFileSync(manual, 'eval "$(phantom shell)"');
  for (const extra of [{}, { SHELL: 'fish' }, { ZDOTDIR: 'relative' }]) {
    expect((await cli(args, { ...env, ...extra })).error().code).toBe('shell_profile');
  }
  const linked = tmp();
  symlinkSync(manual, path.join(linked, '.zshrc'));
  expect((await cli(args, { ...env, ZDOTDIR: linked })).error().code).toBe('shell_profile');
  expect(readFileSync(manual, 'utf8')).toBe('eval "$(phantom shell)"');
});
