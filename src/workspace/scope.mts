import type { Option } from './data.mts';

export const SCOPES = ['phantom', 'phantom:free', 'phantom:zdr'] as const;
export type Scope = (typeof SCOPES)[number];

export const FIRST_SCOPE: Scope = SCOPES[0];

export function inScope(option: Option, scope: Scope): boolean {
  switch (scope) {
    case 'phantom':
      return true;
    case 'phantom:free':
      return option.phantomAi?.free === true;
    case 'phantom:zdr':
      return option.phantomAi?.zdr === true;
    default: {
      const unhandled: never = scope;
      return unhandled;
    }
  }
}

export function neighbor(scope: Scope, by: -1 | 1): Scope {
  return SCOPES[(SCOPES.indexOf(scope) + by + SCOPES.length) % SCOPES.length];
}

export const highlightedIn = (options: Option[], highlighted: string | null): string | null => (options.some((option) => option.value === highlighted) ? highlighted : (options[0]?.value ?? null));
