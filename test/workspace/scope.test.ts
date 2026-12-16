import { describe, it, expect } from 'vitest';
import type { Option } from '../../src/workspace/data.mts';
import { FIRST_SCOPE, SCOPES, hasScopes, highlightedIn, inScope, neighbor, scopeBar } from '../../src/workspace/scope.mts';

const router: Option = { value: 'phantom:phantom', label: 'phantom', phantomAi: { zdr: false, free: false } };
const free: Option = { value: 'phantom:quiverai/arrow-2.5', label: 'quiverai/arrow-2.5', phantomAi: { zdr: false, free: true } };
const zdr: Option = { value: 'phantom:meta/muse-ember-1.1', label: 'meta/muse-ember-1.1', phantomAi: { zdr: true, free: false } };
const other: Option = { value: 'zai:glm-5.4', label: 'glm-5.4' };
const ALL = [router, free, zdr, other];

describe('the Phantom AI scopes of a model list', () => {
  it('are phantom, phantom:free and phantom:zdr, and the list starts on phantom', () => {
    expect(SCOPES).toEqual(['phantom', 'phantom:free', 'phantom:zdr']);
    expect(FIRST_SCOPE).toBe('phantom');
  });

  it('phantom shows every option, phantom:free only the free Phantom AI ones and phantom:zdr only the ZDR ones', () => {
    expect(ALL.filter((o) => inScope(o, 'phantom'))).toEqual(ALL);
    expect(ALL.filter((o) => inScope(o, 'phantom:free'))).toEqual([free]);
    expect(ALL.filter((o) => inScope(o, 'phantom:zdr'))).toEqual([zdr]);
  });

  it('exist only while the list holds a Phantom AI model', () => {
    expect(hasScopes(ALL)).toBe(true);
    expect(hasScopes([other])).toBe(false);
    expect(hasScopes([])).toBe(false);
    expect(scopeBar([other], 'phantom')).toBeUndefined();
  });

  it('neighbor walks them in order and wraps at both ends', () => {
    expect(neighbor('phantom', 1)).toBe('phantom:free');
    expect(neighbor('phantom:free', 1)).toBe('phantom:zdr');
    expect(neighbor('phantom:zdr', 1)).toBe('phantom');
    expect(neighbor('phantom', -1)).toBe('phantom:zdr');
  });

  it('the bar names every scope, marks the active one, and counts what it shows', () => {
    expect(scopeBar(ALL, 'phantom')).toEqual({ names: SCOPES, active: 'phantom', note: '4 models from your accounts' });
    expect(scopeBar(ALL, 'phantom:free')).toEqual({ names: SCOPES, active: 'phantom:free', note: '1 free model' });
    expect(scopeBar(ALL, 'phantom:zdr')?.note).toBe('1 ZDR model: the provider keeps no prompts or answers');
  });

  it('highlightedIn keeps the highlighted option while it is listed, and takes the first otherwise', () => {
    expect(highlightedIn([router, free], free.value)).toBe(free.value);
    expect(highlightedIn([router, free], zdr.value)).toBe(router.value);
    expect(highlightedIn([], zdr.value)).toBeNull();
    expect(highlightedIn([router], null)).toBe(router.value);
  });
});
