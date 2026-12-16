// docs: The management session phantom login saves for phantom mcp (src/agents/management-session.mts): it round-trips, goes only to the site that issued it, says to sign in again when it is missing, unreadable or incomplete, and is removed by forgetting it
import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  forgetManagementSession,
  managementSessionPath,
  readManagementSession,
  saveManagementSession,
} from '../../src/agents/management-session.mts';
import { BASE } from '../helpers/fetch.ts';
import { cleanDirs, tenv } from '../helpers/env.ts';

afterEach(cleanDirs);

const session = { workspaceId: 'ws_1', managementToken: 'token-secret' };

describe('management session', () => {
  it('saves a session and reads it back for the site that issued it', () => {
    const env = tenv();
    saveManagementSession(env, BASE, session);
    expect(readManagementSession(env, BASE)).toEqual({ site: BASE, ...session });
  });

  it('refuses to send it to another site, and says how to sign in to that one', () => {
    const env = tenv();
    saveManagementSession(env, BASE, session);
    expect(() => readManagementSession(env, 'https://other.example/v1')).toThrow(/issued by https:\/\/test\.local.*phantom logout, then phantom login/);
  });

  it('says to run phantom logout and phantom login when there is none', () => {
    expect(() => readManagementSession(tenv(), BASE)).toThrow('No management sign-in is saved on this computer. Run phantom logout, then phantom login');
  });

  it('says so when the saved session is unreadable or incomplete', () => {
    const env = tenv({ PHANTOM_KEYCHAIN: '0' });
    saveManagementSession(env, BASE, session);
    writeFileSync(managementSessionPath(env), 'not json');
    expect(() => readManagementSession(env, BASE)).toThrow('unreadable');
    writeFileSync(managementSessionPath(env), 'null');
    expect(() => readManagementSession(env, BASE)).toThrow('incomplete');
    writeFileSync(managementSessionPath(env), JSON.stringify({ site: BASE, workspaceId: 'ws_1' }));
    expect(() => readManagementSession(env, BASE)).toThrow('incomplete');
  });

  it('forgets a saved session, and says when there was none', () => {
    const env = tenv();
    saveManagementSession(env, BASE, session);
    expect(forgetManagementSession(env)).toBe(true);
    expect(forgetManagementSession(env)).toBe(false);
    expect(() => readManagementSession(env, BASE)).toThrow('No management sign-in');
  });
});
