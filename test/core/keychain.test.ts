import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockSpawnSync } = vi.hoisted(() => ({
  mockSpawnSync: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  return {
    ...orig,
    spawnSync: mockSpawnSync,
    default: { ...orig, spawnSync: mockSpawnSync },
  };
});

import { keychain, keychainOn } from '../../src/core/secrets.mts';

describe('core/secrets (keychain CLI methods)', () => {
  beforeEach(() => {
    mockSpawnSync.mockReset();
  });

  it('keychain.get decodes base64 when security exits with status 0', () => {
    mockSpawnSync.mockReturnValue({
      status: 0,
      stdout: Buffer.from('my-secret-val').toString('base64') + '\n',
    });
    expect(keychain.get('id123')).toBe('my-secret-val');
    expect(mockSpawnSync).toHaveBeenCalledWith(
      '/usr/bin/security',
      expect.arrayContaining(['find-generic-password', '-a', 'id123']),
      expect.anything(),
    );
  });

  it('keychain.get returns null when security exits with non-zero status', () => {
    mockSpawnSync.mockReturnValue({ status: 1 });
    expect(keychain.get('id123')).toBeNull();
  });

  it('keychain.set pipes base64 command to security -i', () => {
    mockSpawnSync.mockReturnValue({ status: 0 });
    expect(keychain.set('id123', 'label', 'val')).toBe(true);
    expect(mockSpawnSync).toHaveBeenCalledWith(
      '/usr/bin/security',
      ['-i'],
      expect.objectContaining({ input: expect.stringContaining(Buffer.from('val').toString('base64')) }),
    );
  });

  it('keychain.set returns false on non-zero exit status', () => {
    mockSpawnSync.mockReturnValue({ status: 1 });
    expect(keychain.set('id123', 'label', 'val')).toBe(false);
  });

  it('keychain.delete counts a deleted item and a missing one as done, and any other exit status as failed', () => {
    for (const [status, done] of [[0, true], [44, true], [51, false], [null, false]] as const) {
      mockSpawnSync.mockReturnValue({ status });
      expect(keychain.delete('id123')).toBe(done);
    }
  });

  it('keychain.delete calls delete-generic-password', () => {
    mockSpawnSync.mockReturnValue({ status: 0 });
    keychain.delete('id123');
    expect(mockSpawnSync).toHaveBeenCalledWith(
      '/usr/bin/security',
      expect.arrayContaining(['delete-generic-password', '-a', 'id123']),
      expect.anything(),
    );
  });

  it('keychainOn checks env and platform', () => {
    expect(keychainOn({ PHANTOM_KEYCHAIN: '1' })).toBe(true);
    expect(keychainOn({ PHANTOM_KEYCHAIN: '0' })).toBe(false);
    expect(keychainOn({ PAI_KEYCHAIN: '1' })).toBe(true);
    expect(keychainOn({ PHANTOM_KEYCHAIN: '0', PAI_KEYCHAIN: '1' })).toBe(false);
    const saved = { phantom: process.env.PHANTOM_KEYCHAIN, pai: process.env.PAI_KEYCHAIN };
    try {
      delete process.env.PHANTOM_KEYCHAIN;
      process.env.PAI_KEYCHAIN = '1';
      expect(keychainOn({})).toBe(true);
    } finally {
      if (saved.phantom === undefined) delete process.env.PHANTOM_KEYCHAIN;
      else process.env.PHANTOM_KEYCHAIN = saved.phantom;
      if (saved.pai === undefined) delete process.env.PAI_KEYCHAIN;
      else process.env.PAI_KEYCHAIN = saved.pai;
    }
  });
});
