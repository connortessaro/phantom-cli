import { describe, it, expect, afterEach } from 'vitest';
import fc from 'fast-check';
import path from 'node:path';
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tenv, cleanDirs } from '../helpers/env.ts';
import { CliError } from '../../src/core/errors.mts';
import { accountsInUse, formatTarget, isAccountName, localConfigPath, parseLocalConfig, parseTarget, readLocalConfig, savedOrNothing, writeLocalConfig } from '../../src/local/config.mts';
import { STARTER } from '../helpers/fixtures.ts';

const valid = {
  accounts: {
    gw: { kind: 'gateway', keyEnv: 'AI_GATEWAY_API_KEY' },
    zai: { kind: 'zai-coding-plan', keyEnv: 'ZAI_API_KEY' },
  },
  tiers: {
    standard: { account: 'zai', model: 'glm-5.4' },
    frontier: { account: 'gw', model: 'anthropic/claude-sonnet-5.5' },
  },
};

function refusal(config: unknown): CliError | null {
  try {
    parseLocalConfig(typeof config === 'string' ? config : JSON.stringify(config));
    return null;
  } catch (err) {
    return err as CliError;
  }
}

const withAccount = (account: object) => ({ ...valid, accounts: { ...valid.accounts, gw: account } });

afterEach(cleanDirs);

describe('account:model', () => {
  const colonFreeName = fc.string({ unit: 'binary', minLength: 1 }).filter((name) => !name.includes(':'));
  const anyText = fc.oneof(fc.string({ unit: 'binary' }), fc.string({ unit: fc.constantFrom(':', 'zai', '/', 'glm-5.4', '') }));

  it('splits at the first colon, so a model id may hold colons; no colon or no account is no target, and the model may be empty', () => {
    expect(parseTarget('zai:glm-5.4')).toEqual({ account: 'zai', model: 'glm-5.4' });
    expect(parseTarget('gateway:openai/gpt-5.5:thinking')).toEqual({ account: 'gateway', model: 'openai/gpt-5.5:thinking' });
    expect(parseTarget('zai:')).toEqual({ account: 'zai', model: '' });
    expect(parseTarget('zai')).toBeNull();
    expect(parseTarget(':glm-5.4')).toBeNull();
    expect(parseTarget('')).toBeNull();
    expect(formatTarget({ account: 'zai', model: 'glm-5.4' })).toBe('zai:glm-5.4');
  });

  it('an account name never holds a colon, so every saved target reads back from its text', () => {
    expect(isAccountName('zai')).toBe(true);
    expect(isAccountName('zai:2')).toBe(false);
    fc.assert(
      fc.property(colonFreeName, fc.string({ unit: 'binary' }), (account, model) => {
        expect(parseTarget(formatTarget({ account, model }))).toEqual({ account, model });
      }),
    );
  });

  it('any text that reads as a target writes back as the same text, and text with no colon or no account reads as none', () => {
    fc.assert(
      fc.property(anyText, (text) => {
        const target = parseTarget(text);
        if (target) expect(formatTarget(target)).toBe(text);
        expect(target === null).toBe(!text.includes(':') || text.startsWith(':'));
      }),
    );
  });
});

describe('local/config', () => {
  it('reads accounts and tiers', () => {
    const config = parseLocalConfig(JSON.stringify(valid));
    expect(config.tiers.standard).toEqual(valid.tiers.standard);
    expect(config.accounts.zai).toEqual({ provider: 'zai-coding-plan', signIn: { from: 'env', name: 'ZAI_API_KEY' }, host: null });
    expect(accountsInUse(config)).toEqual(['zai', 'gw']);
  });

  it('refuses a tier fallback an older phantom wrote, naming the field to delete, instead of dropping it unseen', () => {
    const env = tenv();
    const file = localConfigPath(env);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...valid, tiers: { ...valid.tiers, standard: { ...valid.tiers.standard, fallback: { account: 'deleted-provider', model: 'old-model' } } } }));
    expect(() => readLocalConfig(env)).toThrow('local.json: tiers.standard.fallback is no longer used, since phantom never moves a tier to another account. Delete it from the file.');
  });

  it('reads a file an older phantom wrote with "mode": "route" or "shadow", and leaves the mode out', () => {
    for (const mode of ['route', 'shadow']) {
      expect(parseLocalConfig(JSON.stringify({ ...valid, mode }))).toEqual(parseLocalConfig(JSON.stringify(valid)));
    }
    const env = tenv();
    writeLocalConfig(env, parseLocalConfig(JSON.stringify({ ...valid, mode: 'shadow' })));
    expect(JSON.parse(readFileSync(localConfigPath(env), 'utf8'))).not.toHaveProperty('mode');
  });

  it('reads a file a newer phantom wrote, passing over top-level fields it does not know, and keeps them when it saves', () => {
    const newer = { ...valid, compare: 0.1, someday: { on: true } };
    expect(parseLocalConfig(JSON.stringify(newer))).toEqual(parseLocalConfig(JSON.stringify(valid)));
    const env = tenv();
    mkdirSync(path.dirname(localConfigPath(env)), { recursive: true });
    writeFileSync(localConfigPath(env), JSON.stringify({ ...newer, mode: 'route' }));
    writeLocalConfig(env, { ...readLocalConfig(env), improveAiModel: true });
    const saved = JSON.parse(readFileSync(localConfigPath(env), 'utf8'));
    expect(saved).toMatchObject({ compare: 0.1, someday: { on: true }, improveAiModel: true });
    expect(saved).not.toHaveProperty('mode');
  });

  it('inside accounts and tiers, a field it does not know is still refused', () => {
    expect(refusal(withAccount({ kind: 'gateway', key: null, color: 'red' }))!.message).toMatch(/accounts\.gw has a field phantom doesn't know: "color"/);
    expect(refusal({ ...valid, tiers: { ...valid.tiers, frontier: { ...valid.tiers.frontier, speed: 'fast' } } })!.message).toMatch(/tiers\.frontier has a field phantom doesn't know: "speed"/);
  });

  it('saves the request log unless "log" is false', () => {
    expect(parseLocalConfig(JSON.stringify(valid)).log).toBe(true);
    expect(parseLocalConfig(JSON.stringify({ ...valid, log: false })).log).toBe(false);
    expect(parseLocalConfig(JSON.stringify({ ...valid, log: true })).log).toBe(true);
    expect(refusal({ ...valid, log: 'no' })!.message).toMatch(/log must be true or false/);
  });

  it('The router sensitivity is balanced unless set, and only balanced, conservative or strict', () => {
    expect(parseLocalConfig(JSON.stringify(valid)).sensitivity).toBe('balanced');
    expect(parseLocalConfig(JSON.stringify({ ...valid, sensitivity: 'strict' })).sensitivity).toBe('strict');
    expect(refusal({ ...valid, sensitivity: 'paranoid' })!.message).toMatch(/sensitivity must be balanced, conservative or strict/);
  });

  it('reads a file an older phantom wrote with "trial": true, and leaves the trial out when it saves', () => {
    expect(parseLocalConfig(JSON.stringify({ ...valid, trial: true }))).toEqual(parseLocalConfig(JSON.stringify(valid)));
    const env = tenv();
    mkdirSync(path.dirname(localConfigPath(env)), { recursive: true });
    writeFileSync(localConfigPath(env), JSON.stringify({ ...valid, trial: true }));
    writeLocalConfig(env, { ...readLocalConfig(env), improveAiModel: true });
    const saved = JSON.parse(readFileSync(localConfigPath(env), 'utf8'));
    expect(saved).toMatchObject({ improveAiModel: true });
    expect(saved).not.toHaveProperty('trial');
  });

  it('ignores a retired "traces" or "telemetry" field, never turns sharing on from them, and drops them on the next save', () => {
    expect(parseLocalConfig(JSON.stringify({ ...valid, traces: true, telemetry: true }))).toEqual(parseLocalConfig(JSON.stringify(valid)));
    const env = tenv();
    mkdirSync(path.dirname(localConfigPath(env)), { recursive: true });
    writeFileSync(localConfigPath(env), JSON.stringify({ ...valid, traces: true, telemetry: true }));
    expect(readLocalConfig(env).improveAiModel).toBe(false);
    writeLocalConfig(env, { ...readLocalConfig(env), log: false });
    const saved = JSON.parse(readFileSync(localConfigPath(env), 'utf8'));
    expect(saved).not.toHaveProperty('traces');
    expect(saved).not.toHaveProperty('telemetry');
    expect(saved.improveAiModel).toBe(false);
  });

  it('still reads a local.json that routed through PHANTOM: its kind "phantom" account is a key account with no key, and its tiers stay as saved', () => {
    const tiers = { standard: { account: 'phantom', model: 'phantom:zdr' }, frontier: { account: 'phantom', model: 'phantom' } };
    const config = parseLocalConfig(JSON.stringify({ ...valid, accounts: { ...valid.accounts, phantom: { kind: 'phantom' } }, tiers }));
    expect(config.accounts.phantom).toEqual({ provider: 'phantom', signIn: null, host: null });
    expect(config.tiers).toEqual(tiers);
  });

  it('Improve AI model is off unless "improveAiModel" is true', () => {
    expect(parseLocalConfig(JSON.stringify(valid)).improveAiModel).toBe(false);
    expect(parseLocalConfig(JSON.stringify({ ...valid, improveAiModel: true })).improveAiModel).toBe(true);
    expect(refusal({ ...valid, improveAiModel: 'on' })!.message).toMatch(/improveAiModel must be true or false/);
  });

  it('refuses a key pasted into keyEnv, without repeating it', () => {
    for (const pasted of ['vck_live_4f9a0c1b2d3e4f5a6b7c8d9e', 'sk-proj-abc123', 'a8f3c2d1e0b9.Zq7']) {
      const err = refusal(withAccount({ kind: 'gateway', keyEnv: pasted }));
      expect(err).toBeInstanceOf(CliError);
      expect(err!.code).toBe('local_config_invalid');
      expect(err!.message).toMatch(/accounts\.gw\.keyEnv must be the name of an environment variable/);
      expect(err!.message).not.toContain(pasted);
    }
  });

  it('reads any provider id as an account kind, and the kind names CLI 1.8.0 wrote as their provider ids', () => {
    expect(parseLocalConfig(JSON.stringify(withAccount({ kind: 'deepseek', key: { from: 'saved' } }))).accounts.gw).toEqual({ provider: 'deepseek', signIn: { from: 'saved' }, host: null });
    expect(parseLocalConfig(JSON.stringify(withAccount({ kind: 'not-in-any-catalog', key: null }))).accounts.gw).toEqual({ provider: 'not-in-any-catalog', signIn: null, host: null });
    expect(parseLocalConfig(JSON.stringify(withAccount({ kind: 'gateway', key: null }))).accounts.gw.provider).toBe('vercel');
    expect(parseLocalConfig(JSON.stringify(withAccount({ kind: 'zai-coding-plan', key: null }))).accounts.gw.provider).toBe('zai-coding-plan');
  });

  it('refuses a kind that is no provider id', () => {
    for (const kind of [3, '', '../x', 'a b']) {
      expect(refusal(withAccount({ kind, keyEnv: 'X' }))!.message).toMatch(/accounts\.gw\.kind must be a provider id/);
    }
  });

  it('a chatgpt-plan account takes no keyEnv: its token comes from phantom settings chatgpt login', () => {
    const plan = { ...valid, accounts: { ...valid.accounts, chatgpt: { kind: 'chatgpt-plan' } }, tiers: { ...valid.tiers, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } } };
    const config = parseLocalConfig(JSON.stringify(plan));
    expect(config.accounts.chatgpt).toEqual({ provider: 'openai-chatgpt', signIn: { plan: 'chatgpt' } });
    expect(config.tiers.frontier).toEqual(plan.tiers.frontier);
    expect(accountsInUse(config)).toEqual(['zai', 'chatgpt']);

    const withKey = refusal({ ...plan, accounts: { ...plan.accounts, chatgpt: { kind: 'chatgpt-plan', keyEnv: 'OPENAI_API_KEY' } } });
    expect(withKey!.message).toMatch(/accounts\.chatgpt takes no keyEnv: .*phantom settings chatgpt login/);
    expect(refusal({ ...plan, accounts: { ...plan.accounts, chatgpt: { kind: 'chatgpt-plan', key: { from: 'saved' } } } })!.message).toMatch(/accounts\.chatgpt takes no key: .*phantom settings chatgpt login/);
  });

  it('refuses a key pasted where a model goes, for every kind, without repeating it', () => {
    const pasted = 'sk-proj-planted0placeholder0openai9';
    const plan = { ...valid, accounts: { ...valid.accounts, chatgpt: { kind: 'chatgpt-plan' } } };
    for (const target of [
      { account: 'chatgpt', model: pasted },
      { account: 'zai', model: `glm-${pasted}` },
      { account: 'gw', model: `openai/${pasted}` },
    ]) {
      const err = refusal({ ...plan, tiers: { ...plan.tiers, frontier: target } })!;
      expect(err.message).toMatch(/tiers\.frontier\.model: .*key/);
      expect(err.message).not.toContain(pasted);
    }
  });

  it('refuses what would fail later: a typo, a missing account, a missing model, bad JSON', () => {
    expect(refusal({ accounts: valid.accounts, teirs: valid.tiers })!.message).toMatch(/it has no tiers/);
    expect(refusal({ ...valid, tiers: { ...valid.tiers, frontier: { account: 'nope', model: 'a/b' } } })!.message).toMatch(/tiers\.frontier\.account must name one of the accounts/);
    expect(refusal({ ...valid, tiers: { standard: valid.tiers.standard } })!.message).toMatch(/tiers\.frontier must be an object/);
    expect(refusal({ ...valid, tiers: { ...valid.tiers, frontier: { account: 'gw' } } })!.message).toMatch(/model must be a model id/);
    expect(refusal('{ not json')!.message).toMatch(/not valid JSON/);
    const env = tenv();
    writeFileSync(localConfigPath(env), '{ not json');
    expect(() => readLocalConfig(env)).toThrow(`${localConfigPath(env)} is not valid JSON. Move it aside, then run phantom settings.`);
    expect(refusal([])!.message).toMatch(/the file must be an object/);
  });

  describe('key sources: each key account names one, or none until it is set', () => {
    const keyOf = (account: object) => parseLocalConfig(JSON.stringify(withAccount(account))).accounts.gw;

    it('reads a saved key, an environment variable, and a Keychain item with or without an account', () => {
      expect(keyOf({ kind: 'gateway', key: { from: 'saved' } })).toEqual({ provider: 'vercel', signIn: { from: 'saved' }, host: null });
      expect(keyOf({ kind: 'gateway', key: { from: 'env', name: 'MY_GATEWAY_KEY' } })).toEqual({ provider: 'vercel', signIn: { from: 'env', name: 'MY_GATEWAY_KEY' }, host: null });
      expect(keyOf({ kind: 'gateway', key: { from: 'keychain', service: 'strix-llm-api-key', account: 'tessaro' } })).toEqual({
        provider: 'vercel',
        signIn: { from: 'keychain', service: 'strix-llm-api-key', account: 'tessaro' },
        host: null,
      });
      expect(keyOf({ kind: 'gateway', key: { from: 'keychain', service: 'strix-llm-api-key' } })).toEqual({ provider: 'vercel', signIn: { from: 'keychain', service: 'strix-llm-api-key' }, host: null });
    });

    it('an account with no key source reads as null, so phantom can say how to set one', () => {
      expect(keyOf({ kind: 'gateway' })).toEqual({ provider: 'vercel', signIn: null, host: null });
      expect(keyOf({ kind: 'gateway', key: null })).toEqual({ provider: 'vercel', signIn: null, host: null });
    });

    it('refuses two sources at once, or a key object that names none', () => {
      expect(refusal(withAccount({ kind: 'gateway', keyEnv: 'AI_GATEWAY_API_KEY', key: { from: 'saved' } }))!.message).toMatch(/accounts\.gw has both keyEnv and key/);
      expect(refusal(withAccount({ kind: 'gateway', key: { from: 'env', name: 'X_KEY', service: 'strix' } }))!.message).toMatch(/accounts\.gw\.key has a field phantom doesn't know: "service"/);
      expect(refusal(withAccount({ kind: 'gateway', key: { from: 'saved', name: 'X_KEY' } }))!.message).toMatch(/doesn't know: "name"/);
      expect(refusal(withAccount({ kind: 'gateway', key: { from: 'keychain', service: 'strix', label: 'x' } }))!.message).toMatch(/accounts\.gw\.key has a field phantom doesn't know: "label"/);
      expect(refusal(withAccount({ kind: 'gateway', key: {} }))!.message).toMatch(/accounts\.gw\.key\.from must be saved, env or keychain/);
      expect(refusal(withAccount({ kind: 'gateway', key: { from: 'file' } }))!.message).toMatch(/key\.from must be saved, env or keychain/);
      expect(refusal(withAccount({ kind: 'gateway', key: 'AI_GATEWAY_API_KEY' }))!.message).toMatch(/accounts\.gw\.key must be an object/);
    });

    it('refuses a source that could not be read, without repeating a key pasted into it', () => {
      const pasted = 'vck_live_4f9a0c1b2d3e4f5a6b7c8d9e';
      const env = refusal(withAccount({ kind: 'gateway', key: { from: 'env', name: pasted } }))!;
      expect(env.message).toMatch(/accounts\.gw\.key\.name must be the name of an environment variable/);
      expect(env.message).not.toContain(pasted);
      expect(refusal(withAccount({ kind: 'gateway', key: { from: 'keychain' } }))!.message).toMatch(/accounts\.gw\.key\.service must name a Keychain item's service/);
      expect(refusal(withAccount({ kind: 'gateway', key: { from: 'keychain', service: '' } }))!.message).toMatch(/key\.service must name/);
      expect(refusal(withAccount({ kind: 'gateway', key: { from: 'keychain', service: 's', account: 3 } }))!.message).toMatch(/accounts\.gw\.key\.account must be a Keychain account name/);
    });

    it("every account's name can be a saved key's file name, whatever its key source", () => {
      for (const key of [{ from: 'saved' }, { from: 'env', name: 'X_KEY' }, null]) {
        const named = (name: string) => ({ ...valid, accounts: { ...valid.accounts, [name]: { kind: 'gateway', key } } });
        expect(refusal(named('my-gateway_2'))).toBeNull();
        expect(refusal(named('wafer.ai'))).toBeNull();
        for (const name of ['../key', '../../../victim', 'a/b', '.hidden', '..', '', '__proto__']) {
          expect(refusal(named(name))!.message).toMatch(/can't be an account's name/);
        }
      }
    });

    it('migrates an old keyEnv on read: the next write uses the key shape', () => {
      const env = tenv();
      writeLocalConfig(env, parseLocalConfig(JSON.stringify(valid)));
      const text = readFileSync(localConfigPath(env), 'utf8');
      expect(text).not.toContain('keyEnv');
      expect(JSON.parse(text).accounts.gw).toEqual({ kind: 'vercel', key: { from: 'env', name: 'AI_GATEWAY_API_KEY' } });
    });
  });

  it('a local.json CLI 1.8.0 wrote loads unchanged, and the next write saves the provider ids', () => {
    const env = tenv();
    const old = {
      accounts: {
        gateway: { kind: 'gateway', key: { from: 'env', name: 'AI_GATEWAY_API_KEY' } },
        zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' } },
        chatgpt: { kind: 'chatgpt-plan' },
      },
      tiers: { standard: { account: 'zai', model: 'glm-5.4' }, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } },
    };
    const config = parseLocalConfig(JSON.stringify(old));
    expect(config.tiers).toEqual({ standard: old.tiers.standard, frontier: { account: 'chatgpt', model: 'gpt-6.1-sol' } });
    writeLocalConfig(env, config);
    expect(JSON.parse(readFileSync(localConfigPath(env), 'utf8')).accounts).toEqual({
      gateway: { kind: 'vercel', key: { from: 'env', name: 'AI_GATEWAY_API_KEY' } },
      zai: { kind: 'zai-coding-plan', key: { from: 'env', name: 'ZAI_API_KEY' } },
      chatgpt: { kind: 'openai-chatgpt' },
    });
    expect(readLocalConfig(env)).toEqual(config);
  });

  it('a write replaces the whole file, private to this user even when the old one was not', () => {
    const env = tenv();
    const file = writeLocalConfig(env, STARTER);
    chmodSync(file, 0o644);
    writeLocalConfig(env, { ...STARTER, log: false });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readLocalConfig(env).log).toBe(false);
    expect(readdirSync(path.dirname(file))).toEqual(['local.json']);
  });

  it('writes the starter with no key, private to this user; a missing file names phantom settings', () => {
    const env = tenv();
    const file = writeLocalConfig(env, STARTER);
    expect(file).toBe(localConfigPath(env));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readLocalConfig(env)).toEqual(STARTER);
    expect(readFileSync(file, 'utf8')).not.toMatch(/vck_|sk-/);
    expect(() => readLocalConfig(tenv())).toThrow(/phantom settings/);
  });

  it('refuses to save over a change another phantom command made since this one read the file', () => {
    const env = tenv();
    const file = writeLocalConfig(env, STARTER);
    const mine = readLocalConfig(env);
    const theirs = JSON.parse(readFileSync(file, 'utf8'));
    theirs.log = false;
    writeFileSync(file, JSON.stringify(theirs));
    expect(() => writeLocalConfig(env, { ...mine, improveAiModel: true })).toThrow(expect.objectContaining({ code: 'local_config_changed' }));
    expect(JSON.parse(readFileSync(file, 'utf8')).log).toBe(false);
    const again = readLocalConfig(env);
    writeLocalConfig(env, { ...again, improveAiModel: true });
    expect(readLocalConfig(env)).toMatchObject({ log: false, improveAiModel: true });
  });

  it('refuses to save when another command created the file after this one found none', () => {
    const env = tenv();
    savedOrNothing(env);
    mkdirSync(path.dirname(localConfigPath(env)), { recursive: true });
    writeFileSync(localConfigPath(env), JSON.stringify(valid));
    expect(() => writeLocalConfig(env, STARTER)).toThrow(/changed after phantom read it/);
  });
});
