// docs: The management session phantom login saves beside the Phantom key: the workspace id and the management token the server returns, with the site that issued them. phantom mcp reads it to manage the workspace the way the dashboard does. It is saved where the key is (the macOS Keychain behind a pointer file, or a mode 600 file) and goes only to the site that issued it. A sign-in from before phantom mcp existed saved none, so it asks for phantom logout and phantom login again
import path from 'node:path';
import { existsSync } from 'node:fs';
import { die } from '../core/errors.mts';
import { apiBase } from '../core/request.mts';
import { readSecret, removeSecret, writeSecret } from '../core/secrets.mts';
import { stateDir, type Env } from '../core/state.mts';

export type ManagementSession = {
  site: string;
  workspaceId: string;
  managementToken: string;
};

const SIGN_IN_AGAIN = 'Run phantom logout, then phantom login, so this computer can manage your Phantom workspace.';

const siteOf = (baseUrl: string | undefined) => new URL(apiBase(baseUrl)).origin;

export function managementSessionPath(env: Env): string {
  return path.join(stateDir(env), 'management');
}

export function saveManagementSession(env: Env, baseUrl: string | undefined, session: Omit<ManagementSession, 'site'>): void {
  const saved: ManagementSession = { site: siteOf(baseUrl), ...session };
  writeSecret(env, managementSessionPath(env), JSON.stringify(saved));
}

export function readManagementSession(env: Env, baseUrl: string | undefined): ManagementSession {
  const file = managementSessionPath(env);
  if (!existsSync(file)) die(`No management sign-in is saved on this computer. ${SIGN_IN_AGAIN}`, 'no_management_session');
  let saved: unknown;
  try {
    saved = JSON.parse(readSecret(env, file));
  } catch {
    return die(`The saved management sign-in is unreadable. ${SIGN_IN_AGAIN}`, 'bad_management_session');
  }
  const session = saved as Partial<ManagementSession> | null;
  if (!session || typeof session !== 'object' || typeof session.site !== 'string' || typeof session.workspaceId !== 'string' || typeof session.managementToken !== 'string') {
    die(`The saved management sign-in is incomplete. ${SIGN_IN_AGAIN}`, 'bad_management_session');
  }
  const site = siteOf(baseUrl);
  if (session.site !== site) {
    die(`The management sign-in phantom login saved was issued by ${session.site}, and PHANTOM_BASE_URL points at ${site}, so phantom won't send it there. Run phantom logout, then phantom login, to sign in to ${site}.`, 'management_origin_mismatch');
  }
  return { site: session.site, workspaceId: session.workspaceId, managementToken: session.managementToken };
}

export function forgetManagementSession(env: Env): boolean {
  const file = managementSessionPath(env);
  if (!existsSync(file)) return false;
  removeSecret(file);
  return true;
}
