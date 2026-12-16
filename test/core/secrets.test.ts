import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { keychain, removeSecret, writeSecret } from '../../src/core/secrets.mts';
import { keyPath, resolveApiKey } from '../../src/agents/phantom-key.mts';
import { saveOldKey } from '../helpers/old-keys.ts';

describe('core/secrets (keychain)', () => {
  let items: Map<string, string>;
  let setOk: boolean;

  beforeEach(() => {
    items = new Map();
    setOk = true;
    vi.spyOn(keychain, 'get').mockImplementation((id) => items.get(id) ?? null);
    vi.spyOn(keychain, 'set').mockImplementation((id, _label, value) => {
      if (setOk) items.set(id, value);
      return setOk;
    });
    vi.spyOn(keychain, 'delete').mockImplementation((id) => items.delete(id) || true);
  });

  afterEach(() => vi.restoreAllMocks());

  const env = () => ({
    PHANTOM_KEYCHAIN: '1',
    PHANTOM_STATE_DIR: mkdtempSync(path.join(tmpdir(), 'pai-keychain-')),
  });

  it('saves the key in the Keychain and leaves only a pointer in the file', () => {
    const e = env();
    const saved = saveOldKey(e, 'sk-phantom-secret');
    expect(readFileSync(saved, 'utf-8')).toMatch(/^pai-keychain:[0-9a-f]+\n$/);
    expect(resolveApiKey(e)?.key).toBe('sk-phantom-secret');
    removeSecret(keyPath(e));
    expect(items.size).toBe(0);
  });

  it('moves a secret file written before into the Keychain on first read', () => {
    const e = env();
    writeFileSync(path.join(e.PHANTOM_STATE_DIR, 'key'), 'sk-phantom-old\n');
    expect(resolveApiKey(e)?.key).toBe('sk-phantom-old');
    expect(readFileSync(path.join(e.PHANTOM_STATE_DIR, 'key'), 'utf-8')).toMatch(/^pai-keychain:/);
    expect([...items.values()]).toEqual(['sk-phantom-old\n']);
  });

  it('leaves the file alone when the Keychain will not take it', () => {
    const e = env();
    setOk = false;
    writeFileSync(path.join(e.PHANTOM_STATE_DIR, 'key'), 'sk-phantom-old\n');
    expect(resolveApiKey(e)?.key).toBe('sk-phantom-old');
    expect(readFileSync(path.join(e.PHANTOM_STATE_DIR, 'key'), 'utf-8')).toBe('sk-phantom-old\n');
  });

  it('refuses to save when the Keychain is locked, rather than falling back to a file', () => {
    const e = env();
    setOk = false;
    expect(() => saveOldKey(e, 'sk-phantom-secret')).toThrow(/Keychain/);
    expect(existsSync(path.join(e.PHANTOM_STATE_DIR, 'key'))).toBe(false);
  });

  it('keeps the pointer file and says how to unlock when the Keychain will not delete the item, so nothing is left orphaned', () => {
    const e = env();
    const saved = saveOldKey(e, 'sk-phantom-secret');
    vi.spyOn(keychain, 'delete').mockReturnValue(false);
    expect(() => removeSecret(saved)).toThrow(/Could not delete the macOS Keychain item .* points to, so phantom kept that file\. .*security unlock-keychain/);
    expect(existsSync(saved)).toBe(true);
    expect(items.size).toBe(1);
  });

  it('deletes the new Keychain item when the pointer file cannot be written, and leaves no half-written file', () => {
    const e = env();
    const file = path.join(e.PHANTOM_STATE_DIR, 'keys', 'work');
    mkdirSync(`${file}.${process.pid}.tmp`, { recursive: true });
    expect(() => writeSecret(e, file, 'sk-phantom-secret')).toThrow(/EISDIR/);
    expect(vi.mocked(keychain.set)).toHaveBeenCalledTimes(1);
    expect(items.size).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it('says so when a pointer leads nowhere', () => {
    const e = env();
    writeFileSync(path.join(e.PHANTOM_STATE_DIR, 'key'), 'pai-keychain:gone\n');
    expect(() => resolveApiKey(e)).toThrow(/could not be read/);
  });

  it('deletes the keychain entry if reading back does not match', () => {
    const e = env();
    const deleteSpy = vi.spyOn(keychain, 'delete');
    vi.spyOn(keychain, 'get').mockReturnValue('mismatch');
    writeFileSync(path.join(e.PHANTOM_STATE_DIR, 'key'), 'sk-phantom-old\n');
    expect(resolveApiKey(e)?.key).toBe('sk-phantom-old');
    expect(deleteSpy).toHaveBeenCalled();
  });
});

