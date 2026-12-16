// docs: The three Phantom AI scopes of a model list in the settings workspace's Routing tab and the setup wizard's Tiers step: phantom (every model), phantom:free (only free models) and phantom:zdr (only ZDR models, whose providers keep no prompts or answers). Left and Right switch between them while the list holds a Phantom AI model (`hasScopes`); `inScope` says whether an option shows in a scope, `neighbor` is the next scope, wrapping, `scopeBar` is what the dropdown draws above its filter (the names, the active one and a line saying what it shows), and `highlightedIn` keeps the highlighted option when it is still listed and takes the first otherwise
import type { Option } from './data.mts';

export const SCOPES = ['phantom', 'phantom:free', 'phantom:zdr'] as const;
export type Scope = (typeof SCOPES)[number];

export const FIRST_SCOPE: Scope = SCOPES[0];

export const SCOPE_BAR_ROWS = 2;

export type ScopeBar = { names: readonly Scope[]; active: Scope; note: string };

export const hasScopes = (options: Option[]): boolean => options.some((option) => option.phantomAi !== undefined);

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

function noteFor(scope: Scope, count: number): string {
  const models = count === 1 ? 'model' : 'models';
  switch (scope) {
    case 'phantom':
      return `${count} ${models} from your accounts`;
    case 'phantom:free':
      return `${count} free ${models}`;
    case 'phantom:zdr':
      return `${count} ZDR ${models}: the provider keeps no prompts or answers`;
    default: {
      const unhandled: never = scope;
      return unhandled;
    }
  }
}

export function scopeBar(options: Option[], active: Scope): ScopeBar | undefined {
  if (!hasScopes(options)) return undefined;
  return { names: SCOPES, active, note: noteFor(active, options.filter((option) => inScope(option, active)).length) };
}

export const highlightedIn = (options: Option[], highlighted: string | null): string | null => (options.some((option) => option.value === highlighted) ? highlighted : (options[0]?.value ?? null));
