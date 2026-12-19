import { afterEach, expect, it } from 'vitest';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cleanDirs, cli, tenv, tmp } from '../helpers/env.ts';

afterEach(cleanDirs);

it.each(['zsh', 'bash'])('adds and removes the %s helper twice, preserving the profile', async (shell) => {
  const env = tenv({ SHELL: '/bin/' + shell, ZDOTDIR: tmp() });
  const file = shell === 'zsh' ? path.join(env.ZDOTDIR!, '.zshrc') : path.join(env.HOME!, '.bashrc');
  const original = 'export EDITOR=vim';
  writeFileSync(file, original);
  for (let i = 0; i < 2; i++) expect((await cli(['shell', '--install'], env)).code).toBe(0);
  expect(readFileSync(file, 'utf8').split('$(phantom shell)')).toHaveLength(2);
  for (let i = 0; i < 2; i++) expect((await cli(['shell', '--remove'], env)).code).toBe(0);
  expect(readFileSync(file, 'utf8')).toBe(original);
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
