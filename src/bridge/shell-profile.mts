import { appendFileSync, existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { die } from '../core/errors.mts';
import type { Env } from '../core/state.mts';

const hook = '\ncommand -v phantom >/dev/null 2>&1 && eval "$(phantom shell)"\n';

export type ShellProfileChange = 'added' | 'already_added' | 'removed' | 'already_removed';

export function updateShellProfile(env: Env, install: boolean): { file: string; change: ShellProfileChange } {
  const shell = path.basename(env.SHELL ?? '');
  if (!env.HOME || !path.isAbsolute(env.HOME) || (shell !== 'bash' && shell !== 'zsh')) {
    return die('Run this command from Bash or Zsh with HOME set.', 'shell_profile');
  }
  const dir = shell === 'zsh' && env.ZDOTDIR ? env.ZDOTDIR : env.HOME;
  if (!path.isAbsolute(dir)) return die('ZDOTDIR must be an absolute path.', 'shell_profile');
  const file = path.join(dir, shell === 'zsh' ? '.zshrc' : '.bashrc');
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && !info.isFile()) return die('Add eval "$(phantom shell)" to your shell profile manually. PHANTOM only edits regular files.', 'shell_profile');
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const hasAddedLine = current.includes(hook);
  const hasManualLine = !hasAddedLine && current.includes('$(phantom shell)');
  if (install) {
    if (hasAddedLine) return { file, change: 'already_added' };
    if (hasManualLine) return die('Your profile already mentions phantom shell. Check the existing line.', 'shell_profile');
    appendFileSync(file, hook, { mode: 0o600 });
    return { file, change: 'added' };
  }
  if (hasManualLine) {
    return die('Remove the phantom shell line from ' + path.basename(file) + ' yourself. PHANTOM only removes the line it added.', 'shell_profile');
  }
  if (!info || !hasAddedLine) return { file, change: 'already_removed' };
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, current.replace(hook, ''), { mode: info.mode & 0o777, flag: 'wx' });
  renameSync(temp, file);
  return { file, change: 'removed' };
}
